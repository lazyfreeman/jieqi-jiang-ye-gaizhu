export interface UpdateNoticeItem {
  tag: string;
  title: string;
  detail: string;
}

export interface UpdateNoticeConfig {
  /** 每次发布新的更新公告时修改此版本号，已看过的用户就会再次收到一次提示 */
  version: string;
  badgeText: string;
  title: string;
  subtitle: string;
  items: readonly UpdateNoticeItem[];
  footnote: string;
}

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

export type UpdateNoticeEnvMode = 'toy' | 'toy_preview' | 'unavailable';

export interface AutoShowUpdateNoticeInput {
  version?: string;
  env: UpdateNoticeEnvMode;
  cloudLoaded: boolean;
  cloudSeenVersion: string | null;
  cloudStatus?: string;
  inIframe?: boolean;
  afterWindowLoad?: boolean;
  customStorage?: StorageLike | null;
}

export type AutoShowUpdateNoticeDecision = 'show' | 'skip' | 'wait';

export const UPDATE_NOTICE_STORAGE_KEY = 'jieqi_seen_update_version';

export const CURRENT_UPDATE_NOTICE: UpdateNoticeConfig = {
  version: '2026.12.12-ai-nnue-v2',
  badgeText: '新',
  title: 'AI 棋力重磅升级',
  subtitle: '基于实战棋谱复盘与新一轮深度学习强化，全盘混洗模式 AI 迎来大幅提升。',
  items: [
    {
      tag: '棋力飞跃',
      title: '全盘混洗「大师」AI 全面强化',
      detail:
        '大幅提升搜索深度与算力预算，换装新一代神经网络（NNUE v2）评估权重，开局判断与中残局大局观显著增强。',
    },
    {
      tag: '攻防更稳',
      title: '减少漏杀、送子与盲翻失误',
      detail:
        '强化连将延伸、杀棋步数计算与暗子吃翻风险评估，关键局面的应将防守与斩杀嗅觉更敏锐。',
    },
    {
      tag: '贴心提示',
      title: '更懂动态九宫与局势细微变化',
      detail:
        '细化明将逃生、牵制、困车与残局子力配合评估，欢迎前往「全盘混洗 · 大师」重新挑战！',
    },
  ],
  footnote: '此提示仅自动弹出一次，后续可随时在首页底部「更新日志」再次查看。',
};

const sessionSeenVersions = new Set<string>();

function detectRunningInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
}

function resolveStorage(customStorage?: StorageLike | null): StorageLike | null {
  if (customStorage !== undefined) {
    return customStorage;
  }
  if (typeof window === 'undefined') {
    return null;
  }
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function isLocalStorageAvailable(customStorage?: StorageLike | null): boolean {
  const storage = resolveStorage(customStorage);
  if (!storage) return false;
  try {
    storage.getItem(UPDATE_NOTICE_STORAGE_KEY);
    return true;
  } catch {
    return false;
  }
}

export function getSeenUpdateNoticeVersion(customStorage?: StorageLike | null): string | null {
  const storage = resolveStorage(customStorage);
  if (!storage) return null;
  try {
    return storage.getItem(UPDATE_NOTICE_STORAGE_KEY);
  } catch {
    return null;
  }
}

export function markUpdateNoticeSeen(
  version: string = CURRENT_UPDATE_NOTICE.version,
  customStorage?: StorageLike | null
): boolean {
  if (!version) return false;
  sessionSeenVersions.add(version);
  const storage = resolveStorage(customStorage);
  if (!storage) return false;
  try {
    storage.setItem(UPDATE_NOTICE_STORAGE_KEY, version);
    return true;
  } catch {
    return false;
  }
}

/**
 * 判断纯本地 localStorage 模式下当前版本的更新提示是否应当自动弹出。
 */
export function shouldShowUpdateNotice(
  version: string = CURRENT_UPDATE_NOTICE.version,
  customStorage?: StorageLike | null
): boolean {
  if (!version) return false;
  if (sessionSeenVersions.has(version)) return false;

  const storage = resolveStorage(customStorage);
  if (!storage) return false;

  try {
    return storage.getItem(UPDATE_NOTICE_STORAGE_KEY) !== version;
  } catch {
    return false;
  }
}

/**
 * 综合 localStorage 与哔哩哔哩 Toy 云存档状态，决定是否自动弹出更新提示：
 * - 普通浏览器 / localStorage 可用且不在 Toy 容器内：直接按 localStorage 判断。
 * - B站 Toy 正式环境（即使 iframe 沙箱禁用 localStorage）：复用启动时云存档拉取结果，
 *   已看过则跳过，未看过则弹出并写入云存档（跨设备永久只弹一次）。
 * - B站 Toy 预览环境（云存档只读）：云端确认未看过或预览受限时弹出一次，方便预览验收。
 */
export function resolveAutoShowUpdateNoticeDecision(
  input: AutoShowUpdateNoticeInput
): AutoShowUpdateNoticeDecision {
  const version = input.version ?? CURRENT_UPDATE_NOTICE.version;
  if (!version || sessionSeenVersions.has(version)) {
    return 'skip';
  }

  const localAvailable = isLocalStorageAvailable(input.customStorage);
  if (localAvailable) {
    const localSeen = getSeenUpdateNoticeVersion(input.customStorage);
    if (localSeen === version) {
      sessionSeenVersions.add(version);
      return 'skip';
    }
  }

  if (input.env === 'toy' || input.env === 'toy_preview') {
    if (input.cloudLoaded) {
      if (input.cloudSeenVersion === version) {
        markUpdateNoticeSeen(version, input.customStorage);
        return 'skip';
      }
      return 'show';
    }

    if (input.cloudStatus === 'idle' || input.cloudStatus === 'syncing') {
      return 'wait';
    }

    // 预览模式下即便云端读取受限，也展示一次便于作者验收弹窗效果
    if (input.env === 'toy_preview') {
      return 'show';
    }

    // 正式环境云端读取失败（如未登录 / 限流）：仅在 localStorage 可持久化时展示
    return localAvailable ? 'show' : 'skip';
  }

  // 在 iframe 容器内但 toy-sdk.js 尚未就绪前，先等待 window.load 完成检测
  const inIframe = input.inIframe ?? detectRunningInIframe();
  if (inIframe && !input.afterWindowLoad) {
    return 'wait';
  }

  return localAvailable ? 'show' : 'skip';
}

/**
 * 启动时原子检查并消费一次更新提示（纯 localStorage 场景）。
 */
export function consumeUpdateNoticeOnStartup(
  version: string = CURRENT_UPDATE_NOTICE.version,
  customStorage?: StorageLike | null
): boolean {
  if (!shouldShowUpdateNotice(version, customStorage)) {
    return false;
  }
  markUpdateNoticeSeen(version, customStorage);
  return true;
}

export function resetSessionUpdateNoticeStateForTest(): void {
  sessionSeenVersions.clear();
}
