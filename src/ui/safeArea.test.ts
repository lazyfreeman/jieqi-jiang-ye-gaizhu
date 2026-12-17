import { describe, expect, it, vi } from 'vitest';
import {
  applyToyContainerStateToRoot,
  initToySafeArea,
  type CssPropertyTarget,
  type ToyContainerSdkApi,
  type ToyContainerState,
  type WindowEventTargetLike,
} from './safeArea';

function createMockRoot(): {
  root: CssPropertyTarget;
  vars: Record<string, string>;
} {
  const vars: Record<string, string> = {};
  const dataset: Record<string, string | undefined> = {};
  return {
    vars,
    root: {
      style: {
        setProperty(name: string, value: string) {
          vars[name] = value;
        },
      },
      dataset,
    },
  };
}

function createMockWindow(): {
  win: WindowEventTargetLike;
  emit: (event: string) => void;
  listenerCount: (event: string) => number;
} {
  const listeners = new Map<string, Set<() => void>>();
  return {
    win: {
      addEventListener(type: string, listener: () => void) {
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(listener);
      },
      removeEventListener(type: string, listener: () => void) {
        listeners.get(type)?.delete(listener);
      },
    },
    emit(event: string) {
      for (const fn of listeners.get(event) ?? []) {
        fn();
      }
    },
    listenerCount(event: string) {
      return listeners.get(event)?.size ?? 0;
    },
  };
}

describe('Toy 安全区适配 (safeArea)', () => {
  it('applyToyContainerStateToRoot 正确写入安全区与视口 CSS 变量', () => {
    const { root, vars } = createMockRoot();

    const applied = applyToyContainerStateToRoot(
      {
        deviceType: 'phone',
        orientation: 'portrait',
        immersive: true,
        viewport: { width: 390, height: 844 },
        safeArea: { top: 88, right: 0, bottom: 34, left: 0 },
      },
      root
    );

    expect(applied).toBe(true);
    expect(vars['--safe-top']).toBe('88px');
    expect(vars['--safe-right']).toBe('0px');
    expect(vars['--safe-bottom']).toBe('34px');
    expect(vars['--safe-left']).toBe('0px');
    expect(vars['--app-vw']).toBe('390px');
    expect(vars['--app-vh']).toBe('844px');
    expect(root.dataset?.toySafeArea).toBe('sdk');
  });

  it('applyToyContainerStateToRoot 过滤负值与非法数值', () => {
    const { root, vars } = createMockRoot();

    applyToyContainerStateToRoot(
      {
        viewport: { width: -10, height: Number.NaN },
        safeArea: { top: -12, right: 16.256, bottom: Number.NaN, left: 8 },
      },
      root
    );

    expect(vars['--safe-top']).toBe('0px');
    expect(vars['--safe-right']).toBe('16.26px');
    expect(vars['--safe-bottom']).toBe('0px');
    expect(vars['--safe-left']).toBe('8px');
    expect(vars['--app-vw']).toBeUndefined();
    expect(vars['--app-vh']).toBeUndefined();
  });

  it('在支持 onContainerChange 的 App 环境中订阅并在后续状态变化时持续更新', async () => {
    const { root, vars } = createMockRoot();
    const { win, listenerCount } = createMockWindow();
    const off = vi.fn();
    const listeners: Array<(state: ToyContainerState) => void> = [];

    const toyApi: ToyContainerSdkApi = {
      isSupport: vi.fn(async (ability: string) =>
        ability === 'onContainerChange' || ability === 'getContainerState'
      ),
      getContainerState: vi.fn(async () => ({
        viewport: { width: 390, height: 844 },
        safeArea: { top: 92, right: 0, bottom: 34, left: 0 },
      })),
      onContainerChange: vi.fn((listener) => {
        listeners.push(listener);
        listener({
          viewport: { width: 390, height: 844 },
          safeArea: { top: 92, right: 0, bottom: 34, left: 0 },
        });
        return off;
      }),
    };

    const controller = initToySafeArea({ toyApi, root, win });
    const ok1 = await controller.sync();
    const ok2 = await controller.sync();

    expect(ok1).toBe(true);
    expect(ok2).toBe(true);
    // 重复 sync 不会重复注册监听
    expect(toyApi.onContainerChange).toHaveBeenCalledTimes(1);
    expect(listenerCount('resize')).toBe(0);
    expect(vars['--safe-top']).toBe('92px');

    // 模拟横屏旋转或安全区变化推送
    listeners[0]?.({
      orientation: 'landscape',
      viewport: { width: 844, height: 390 },
      safeArea: { top: 44, right: 44, bottom: 21, left: 44 },
      changedFields: ['orientation', 'viewport', 'safeArea'],
    });

    expect(vars['--safe-top']).toBe('44px');
    expect(vars['--safe-right']).toBe('44px');
    expect(vars['--safe-bottom']).toBe('21px');
    expect(vars['--safe-left']).toBe('44px');
    expect(vars['--app-vw']).toBe('844px');
    expect(vars['--app-vh']).toBe('390px');

    controller.destroy();
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('在仅支持 getContainerState 的环境中通过 resize/orientationchange 兜底刷新', async () => {
    const { root, vars } = createMockRoot();
    const { win, emit, listenerCount } = createMockWindow();
    let currentTop = 84;

    const toyApi: ToyContainerSdkApi = {
      isSupport: vi.fn(async (ability: string) => ability === 'getContainerState'),
      getContainerState: vi.fn(async () => ({
        viewport: { width: 393, height: 852 },
        safeArea: { top: currentTop, right: 0, bottom: 20, left: 0 },
      })),
    };

    const controller = initToySafeArea({ toyApi, root, win });
    expect(await controller.sync()).toBe(true);
    expect(vars['--safe-top']).toBe('84px');
    expect(listenerCount('resize')).toBe(1);
    expect(listenerCount('orientationchange')).toBe(1);

    currentTop = 52;
    emit('orientationchange');
    await Promise.resolve();
    await Promise.resolve();

    expect(vars['--safe-top']).toBe('52px');

    controller.destroy();
    expect(listenerCount('resize')).toBe(0);
    expect(listenerCount('orientationchange')).toBe(0);
  });

  it('在 Web 端 isSupport 返回 false 时不覆写默认 CSS 变量', async () => {
    const { root, vars } = createMockRoot();
    const { win } = createMockWindow();

    const toyApi: ToyContainerSdkApi = {
      isSupport: vi.fn(async () => false),
      getContainerState: vi.fn(async () => {
        throw new Error('[ToySDK] unsupported');
      }),
      onContainerChange: vi.fn(() => () => {}),
    };

    const controller = initToySafeArea({ toyApi, root, win });
    expect(await controller.sync()).toBe(false);
    expect(toyApi.getContainerState).not.toHaveBeenCalled();
    expect(toyApi.onContainerChange).not.toHaveBeenCalled();
    expect(Object.keys(vars)).toHaveLength(0);
  });
});
