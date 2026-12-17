export interface ToySafeAreaInsets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

export interface ToyViewportSize {
  width: number;
  height: number;
}

export interface ToyContainerState {
  deviceType?: 'phone' | 'tablet' | 'desktop' | 'unknown' | string;
  viewport?: Partial<ToyViewportSize>;
  safeArea?: Partial<ToySafeAreaInsets>;
  orientation?: 'portrait' | 'landscape' | string;
  immersive?: boolean;
  changedFields?: string[];
}

export interface ToyContainerSdkApi {
  isSupport?: (ability: string) => Promise<boolean>;
  getContainerState?: () => Promise<ToyContainerState>;
  onContainerChange?: (listener: (state: ToyContainerState) => void) => () => void;
}

export interface CssPropertyTarget {
  style: {
    setProperty(name: string, value: string): void;
  };
  dataset?: Record<string, string | undefined>;
}

export interface WindowEventTargetLike {
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
}

export interface ToySafeAreaController {
  sync(): Promise<boolean>;
  destroy(): void;
}

export interface InitToySafeAreaOptions {
  toyApi?: ToyContainerSdkApi | null;
  root?: CssPropertyTarget | null;
  win?: WindowEventTargetLike | null;
}

function sanitizePx(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.round(value * 100) / 100);
}

/**
 * 将 B站 Toy SDK 返回的容器安全区与视口尺寸写入根元素 CSS 变量。
 *
 * 按官方 SDK 规范：
 * - safeArea 单位为 CSS px，包含 top/right/bottom/left，且已计入顶部状态栏与胶囊按钮；
 * - 非沉浸态下 safeArea 通常为 0（容器已让开），直接按返回值写入即可。
 */
export function applyToyContainerStateToRoot(
  state: ToyContainerState | null | undefined,
  root?: CssPropertyTarget | null
): boolean {
  const target = root ?? (typeof document !== 'undefined' ? document.documentElement : null);
  if (!target || !state || typeof state !== 'object') {
    return false;
  }

  let applied = false;

  if (state.safeArea && typeof state.safeArea === 'object') {
    const top = sanitizePx(state.safeArea.top) ?? 0;
    const right = sanitizePx(state.safeArea.right) ?? 0;
    const bottom = sanitizePx(state.safeArea.bottom) ?? 0;
    const left = sanitizePx(state.safeArea.left) ?? 0;

    target.style.setProperty('--safe-top', `${top}px`);
    target.style.setProperty('--safe-right', `${right}px`);
    target.style.setProperty('--safe-bottom', `${bottom}px`);
    target.style.setProperty('--safe-left', `${left}px`);
    if (target.dataset) {
      target.dataset.toySafeArea = 'sdk';
    }
    applied = true;
  }

  if (state.viewport && typeof state.viewport === 'object') {
    const width = sanitizePx(state.viewport.width);
    const height = sanitizePx(state.viewport.height);
    if (width !== null && width > 0) {
      target.style.setProperty('--app-vw', `${width}px`);
      applied = true;
    }
    if (height !== null && height > 0) {
      target.style.setProperty('--app-vh', `${height}px`);
      applied = true;
    }
  }

  return applied;
}

async function isAbilitySupported(
  toy: ToyContainerSdkApi,
  ability: 'onContainerChange' | 'getContainerState'
): Promise<boolean> {
  if (typeof toy[ability] !== 'function') {
    return false;
  }
  if (typeof toy.isSupport !== 'function') {
    return true;
  }
  try {
    return Boolean(await toy.isSupport(ability));
  } catch {
    return false;
  }
}

function resolveToyApi(explicit?: ToyContainerSdkApi | null): ToyContainerSdkApi | null {
  if (explicit !== undefined) {
    return explicit;
  }
  if (typeof window === 'undefined' || !window.toy || typeof window.toy !== 'object') {
    return null;
  }
  return window.toy as unknown as ToyContainerSdkApi;
}

/**
 * 初始化并持续同步 B站 Toy App 容器安全区与视口尺寸。
 * - 支持在首屏与 window load 时重复调用 sync()，内部保证只订阅一次 onContainerChange。
 * - Web 端 isSupport 返回 false 时静默降级，不覆写 CSS 中的 env(safe-area-inset-*) 默认值。
 */
export function initToySafeArea(options: InitToySafeAreaOptions = {}): ToySafeAreaController {
  let offContainerChange: (() => void) | null = null;
  let resizeFallbackBound = false;
  let destroyed = false;

  const getRoot = (): CssPropertyTarget | null =>
    options.root !== undefined
      ? options.root
      : typeof document !== 'undefined'
        ? document.documentElement
        : null;

  const getWindowTarget = (): WindowEventTargetLike | null =>
    options.win !== undefined ? options.win : typeof window !== 'undefined' ? window : null;

  const queryCurrentState = async (toy: ToyContainerSdkApi): Promise<boolean> => {
    if (destroyed || typeof toy.getContainerState !== 'function') {
      return false;
    }
    try {
      const state = await toy.getContainerState();
      if (destroyed) return false;
      return applyToyContainerStateToRoot(state, getRoot());
    } catch {
      return false;
    }
  };

  const handleViewportChangeFallback = () => {
    const toy = resolveToyApi(options.toyApi);
    if (!toy || destroyed) return;
    void queryCurrentState(toy);
  };

  const bindResizeFallback = () => {
    if (resizeFallbackBound || destroyed) return;
    const win = getWindowTarget();
    if (!win) return;
    win.addEventListener('resize', handleViewportChangeFallback);
    win.addEventListener('orientationchange', handleViewportChangeFallback);
    resizeFallbackBound = true;
  };

  const unbindResizeFallback = () => {
    if (!resizeFallbackBound) return;
    const win = getWindowTarget();
    if (win) {
      win.removeEventListener('resize', handleViewportChangeFallback);
      win.removeEventListener('orientationchange', handleViewportChangeFallback);
    }
    resizeFallbackBound = false;
  };

  const sync = async (): Promise<boolean> => {
    if (destroyed) return false;
    const toy = resolveToyApi(options.toyApi);
    if (!toy) return false;

    let applied = false;

    const [canListen, canQuery] = await Promise.all([
      isAbilitySupported(toy, 'onContainerChange'),
      isAbilitySupported(toy, 'getContainerState'),
    ]);

    if (destroyed) return false;

    if (canListen && !offContainerChange && typeof toy.onContainerChange === 'function') {
      try {
        const off = toy.onContainerChange((state) => {
          if (destroyed) return;
          applyToyContainerStateToRoot(state, getRoot());
        });
        if (typeof off === 'function') {
          offContainerChange = off;
          unbindResizeFallback();
        }
      } catch {
        // 忽略旧端或非 App 环境异常
      }
    }

    if (canQuery) {
      applied = (await queryCurrentState(toy)) || applied;
      if (!offContainerChange) {
        bindResizeFallback();
      }
    }

    return applied || offContainerChange !== null;
  };

  const destroy = () => {
    if (destroyed) return;
    destroyed = true;
    if (offContainerChange) {
      try {
        offContainerChange();
      } catch {
        // ignore unsubscribe errors
      }
      offContainerChange = null;
    }
    unbindResizeFallback();
  };

  return { sync, destroy };
}
