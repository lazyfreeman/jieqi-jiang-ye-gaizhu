import type { AiDifficulty, GameMode, GameVariant, Side } from '../engine/types';
import type { P2PConnectionStatus } from '../net/p2pSession';

export interface GameVariantPreset {
  id: GameVariant;
  name: string;
  /** 玩法特征短句（精准区分洗牌方式与吃暗子规则） */
  traits: readonly string[];
  /** 规则说明弹窗与 tooltip 使用的完整描述 */
  detail: string;
}

/**
 * 可扩展命名玩法预设注册表。
 * 后续新增玩法（如「全盘混洗禁吃暗子」）只需在此追加配置项，
 * 首页预设卡片、联机配置摘要、对局顶栏标签与规则弹窗将自动适配。
 */
export const GAME_VARIANT_PRESETS: readonly GameVariantPreset[] = [
  {
    id: 'mixed',
    name: '全盘混洗',
    traits: ['32子全盘混洗', '敌我暗子皆可吃'],
    detail:
      '32 枚棋子（含红帅黑将）全盘随机暗置，己方半场可能翻出对方卧底，敌我暗子皆可吃，动态九宫。',
  },
  {
    id: 'faction',
    name: '阵营分洗',
    traits: ['红黑各洗16子', '仅吃敌方暗子'],
    detail:
      '红黑双方各自洗自己的 16 枚棋子（含红帅黑将），己方半场不翻卧底，仅可吃敌方暗子，动态九宫。',
  },
] as const;

export function getVariantPreset(variant: GameVariant): GameVariantPreset {
  return GAME_VARIANT_PRESETS.find((preset) => preset.id === variant) ?? GAME_VARIANT_PRESETS[0];
}

export function isValidGameVariant(value: string | null | undefined): value is GameVariant {
  if (!value) return false;
  return GAME_VARIANT_PRESETS.some((preset) => preset.id === value);
}

export interface HomePreferences {
  homeModeTab: GameMode;
  variant: GameVariant;
  pveSide: Side;
  difficulty: AiDifficulty;
  onlineHostSide: Side;
}

export const DEFAULT_HOME_PREFERENCES: HomePreferences = {
  homeModeTab: 'pve',
  variant: 'mixed',
  pveSide: 'red',
  difficulty: 'medium',
  onlineHostSide: 'red',
};

export const HOME_PREFS_STORAGE_KEY = 'jieqi_home_prefs_v1';
export const LEGACY_VARIANT_STORAGE_KEY = 'jieqi_variant';

export type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function isValidGameMode(value: unknown): value is GameMode {
  return value === 'pve' || value === 'pvp' || value === 'online';
}

function isValidSide(value: unknown): value is Side {
  return value === 'red' || value === 'black';
}

function isValidDifficulty(value: unknown): value is AiDifficulty {
  return value === 'easy' || value === 'medium' || value === 'hard' || value === 'master';
}

function resolveStorage(customStorage?: StorageLike | null): StorageLike | null {
  if (customStorage !== undefined) return customStorage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export function loadHomePreferences(customStorage?: StorageLike | null): HomePreferences {
  const storage = resolveStorage(customStorage);
  const result: HomePreferences = { ...DEFAULT_HOME_PREFERENCES };
  if (!storage) return result;

  try {
    const raw = storage.getItem(HOME_PREFS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<Record<keyof HomePreferences, unknown>>;
      if (isValidGameMode(parsed.homeModeTab)) {
        result.homeModeTab = parsed.homeModeTab;
      }
      if (typeof parsed.variant === 'string' && isValidGameVariant(parsed.variant)) {
        result.variant = parsed.variant;
      }
      if (isValidSide(parsed.pveSide)) {
        result.pveSide = parsed.pveSide;
      }
      if (isValidDifficulty(parsed.difficulty)) {
        result.difficulty = parsed.difficulty;
      }
      if (isValidSide(parsed.onlineHostSide)) {
        result.onlineHostSide = parsed.onlineHostSide;
      }
      return result;
    }

    // 兼容旧版仅保存玩法的 key
    const legacyVariant = storage.getItem(LEGACY_VARIANT_STORAGE_KEY);
    if (isValidGameVariant(legacyVariant)) {
      result.variant = legacyVariant;
    }
  } catch {
    // 忽略隐私模式或损坏的本地存储
  }

  return result;
}

export function saveHomePreferences(
  prefs: HomePreferences,
  customStorage?: StorageLike | null
): void {
  const storage = resolveStorage(customStorage);
  if (!storage) return;
  try {
    storage.setItem(HOME_PREFS_STORAGE_KEY, JSON.stringify(prefs));
    storage.setItem(LEGACY_VARIANT_STORAGE_KEY, prefs.variant);
  } catch {
    // 忽略隐私模式等存储异常
  }
}

export type BottomGameMenuAction =
  | 'undo'
  | 'offer-draw'
  | 'request-resign'
  | 'online-disconnect';

export interface BottomGameMenuItem {
  action: BottomGameMenuAction;
  label: string;
  disabled: boolean;
  tone?: 'default' | 'danger';
  dividerBefore?: boolean;
  title?: string;
}

export interface BottomGameMenuInput {
  mode: GameMode;
  canUndo: boolean;
  canOfferDraw: boolean;
  canResign: boolean;
  onlineStatus: P2PConnectionStatus;
}

/**
 * 构建对局右下角折叠菜单条目。
 * - 所有模式包含：悔棋、认输
 * - 双人/联机包含：提和
 * - 联机模式包含：断开联机（始终可用，确保断线或异常态也有退出出口）
 */
export function buildBottomGameMenuItems(input: BottomGameMenuInput): BottomGameMenuItem[] {
  const items: BottomGameMenuItem[] = [
    {
      action: 'undo',
      label: '悔棋',
      disabled: !input.canUndo,
      tone: 'default',
      title: '悔棋 (Ctrl+Z)',
    },
  ];

  if (input.mode !== 'pve') {
    items.push({
      action: 'offer-draw',
      label: '提和',
      disabled: !input.canOfferDraw,
      tone: 'default',
      title: '提议和棋',
    });
  }

  items.push({
    action: 'request-resign',
    label: '认输',
    disabled: !input.canResign,
    tone: 'danger',
    title: '认输并结束本局',
  });

  if (input.mode === 'online') {
    const isConnected = input.onlineStatus === 'connected';
    items.push({
      action: 'online-disconnect',
      label: '断开联机',
      disabled: false,
      tone: 'danger',
      dividerBefore: true,
      title: isConnected ? '断开当前好友联机并返回首页' : '退出当前联机并返回首页',
    });
  }

  return items;
}
