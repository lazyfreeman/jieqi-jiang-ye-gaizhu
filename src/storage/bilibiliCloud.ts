import type { AiDifficulty, GameEventKind, GameMode, GameVariant, Side } from '../engine/types';
import {
  normalizePlayerInfo,
  parseGameRecord,
  parseGameRecordSummary,
  serializeGameRecord,
  toGameRecordSummary,
  type GameRecord,
  type GameRecordSummary,
  type PlayerInfo,
} from './gameRecord';

/** 哔哩哔哩 Toy SDK 云存储 API 接口定义（与 s1.hdslb.com/bfs/seed/toy/app/sdk/toy-sdk.js 对齐） */
export interface BilibiliToyCloudApi {
  getCloudStorage(keys?: string[]): Promise<Record<string, string>>;
  setCloudStorage(items: Record<string, string>): Promise<void>;
  removeCloudStorage(keys: string[]): Promise<void>;
}

export interface ToySdkErrorLike {
  name?: string;
  type?: string;
  code?: number | string;
  message?: string;
}

declare global {
  interface Window {
    toy?: Partial<BilibiliToyCloudApi> & Record<string, unknown>;
    __TOY_META__?: {
      toy_id?: number | string;
      author_mid?: number;
      [key: string]: unknown;
    };
  }
}

export type CloudEnvMode = 'toy' | 'toy_preview' | 'unavailable';

export type CloudSyncStatus =
  | 'idle'
  | 'syncing'
  | 'synced'
  | 'preview_readonly'
  | 'not_logged_in'
  | 'rate_limited'
  | 'unavailable'
  | 'error';

export interface CloudStatusSnapshot {
  env: CloudEnvMode;
  status: CloudSyncStatus;
  message: string;
  lastSyncedAt: number | null;
}

export interface BatchLoadRecordsResult {
  records: GameRecord[];
  missingIds: string[];
  failedIds: string[];
  status: CloudSyncStatus;
}

export interface GameRecordRepositoryOptions {
  /** 注入自定义 Toy Cloud API（主要用于单元测试；缺省自动检测 window.toy） */
  toyApi?: BilibiliToyCloudApi | null;
  /** 注入环境模式（主要用于单元测试；缺省自动检测） */
  envMode?: CloudEnvMode;
  /** 最大保留棋谱条数，默认 30 */
  maxRecords?: number;
  /** 限流退避重试基础等待毫秒数，默认 800 */
  backoffBaseMs?: number;
  /** 限流退避最大重试次数，默认 2（共 3 次尝试） */
  maxRateLimitRetries?: number;
  /** 可注入延迟函数，便于单元测试零延迟运行 */
  sleep?: (ms: number) => Promise<void>;
}

export const CLOUD_INDEX_KEY = 'jieqi_rec_idx';
export const CLOUD_INDEX_SHARD_PREFIX = 'jieqi_rec_idx_';
export const CLOUD_RECORD_KEY_PREFIX = 'jieqi_rec_';
export const CLOUD_UPDATE_NOTICE_KEY = 'jieqi_seen_update_ver';
export const DEFAULT_MAX_RECORDS = 30;
/**
 * 单个云存储 KV 项（key + value 的 UTF-8 字节总长度）安全上限。
 * B站/小游戏云存储单条 KV 上限通常为 1024 字节 (1KB)，留出余量避免超限拒写。
 */
export const MAX_CLOUD_KV_BYTES = 900;
/** 哔哩哔哩 Toy 平台云存储 / 排行榜共享额度限流错误码 */
export const TOY_RATE_LIMIT_ERROR_CODE = 307044;
/** 哔哩哔哩未登录业务码 */
export const TOY_NOT_LOGGED_IN_CODE = -101;

export function cloudIndexShardKey(shardIndex: number): string {
  return shardIndex <= 0 ? CLOUD_INDEX_KEY : `${CLOUD_INDEX_SHARD_PREFIX}${shardIndex}`;
}

export function cloudRecordKey(id: string): string {
  return `${CLOUD_RECORD_KEY_PREFIX}${id}`;
}

export function cloudRecordChunkKey(id: string, chunkIndex: number): string {
  return chunkIndex <= 0 ? cloudRecordKey(id) : `${CLOUD_RECORD_KEY_PREFIX}${id}_${chunkIndex}`;
}

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

export function utf8ByteLength(text: string): number {
  if (utf8Encoder) {
    return utf8Encoder.encode(text).length;
  }
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i++;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function cloudKvByteLength(key: string, value: string): number {
  return utf8ByteLength(key) + utf8ByteLength(value);
}

export function isRateLimitError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as ToySdkErrorLike;
  const code = typeof e.code === 'string' ? Number(e.code) : e.code;
  if (e.type === 'http_error' && code === TOY_RATE_LIMIT_ERROR_CODE) {
    return true;
  }
  return code === TOY_RATE_LIMIT_ERROR_CODE;
}

export function isNotLoggedInError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as ToySdkErrorLike;
  const code = typeof e.code === 'string' ? Number(e.code) : e.code;
  return e.type === 'not_logged_in' || code === TOY_NOT_LOGGED_IN_CODE;
}

export function isPreviewWriteRejectedError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as ToySdkErrorLike;
  return (
    e.type === 'unsupported' &&
    typeof e.message === 'string' &&
    e.message.toLowerCase().includes('preview')
  );
}

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

function isRunningInIframe(): boolean {
  if (typeof window === 'undefined') return false;
  try {
    return window.self !== window.top;
  } catch {
    // 跨域访问 window.top 抛异常说明处于 iframe 容器内
    return true;
  }
}

function hasValidToyCloudApi(candidate: unknown): candidate is BilibiliToyCloudApi {
  if (!candidate || typeof candidate !== 'object') return false;
  const obj = candidate as Partial<BilibiliToyCloudApi>;
  return (
    typeof obj.getCloudStorage === 'function' &&
    typeof obj.setCloudStorage === 'function' &&
    typeof obj.removeCloudStorage === 'function'
  );
}

export function detectToyCloudEnvironment(): {
  env: CloudEnvMode;
  api: BilibiliToyCloudApi | null;
} {
  if (typeof window === 'undefined') {
    return { env: 'unavailable', api: null };
  }
  const api = hasValidToyCloudApi(window.toy) ? window.toy : null;
  if (!api) {
    return { env: 'unavailable', api: null };
  }

  // toy-sdk.js 的云存储通过 iframe -> parent postMessage RPC 通信；
  // 若不在容器 iframe 内且无 __TOY_META__，避免 10s 握手超时
  const inContainer =
    isRunningInIframe() || (typeof window.__TOY_META__ === 'object' && window.__TOY_META__ !== null);
  if (!inContainer) {
    return { env: 'unavailable', api: null };
  }

  const pathname = window.location?.pathname ?? '';
  if (/^\/toy\/preview(?:\/|$)/.test(pathname)) {
    return { env: 'toy_preview', api };
  }

  return { env: 'toy', api };
}

export interface FetchToyUserInfoOptions {
  /** 注入自定义 Toy API 对象（主要用于单元测试；缺省使用 window.toy） */
  toyApi?: Record<string, unknown> | null;
  /** 跳过内存缓存强制重新向 SDK 请求 */
  forceRefresh?: boolean;
  /** 单次 SDK 调用超时毫秒数，默认 2500 */
  timeoutMs?: number;
}

let cachedToyUserInfo: PlayerInfo | null = null;
let inflightToyUserPromise: Promise<PlayerInfo | null> | null = null;

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new Error('Toy SDK timeout'));
    }, timeoutMs);
    promise.then(
      (val) => {
        globalThis.clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        globalThis.clearTimeout(timer);
        reject(err);
      }
    );
  });
}

function extractToyUserFromPayload(payload: unknown): PlayerInfo | undefined {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return undefined;
  const root = payload as Record<string, unknown>;
  const candidates: Array<Record<string, unknown>> = [root];
  if (root.data && typeof root.data === 'object' && !Array.isArray(root.data)) {
    candidates.push(root.data as Record<string, unknown>);
  }
  if (root.user && typeof root.user === 'object' && !Array.isArray(root.user)) {
    candidates.push(root.user as Record<string, unknown>);
  }
  if (root.userInfo && typeof root.userInfo === 'object' && !Array.isArray(root.userInfo)) {
    candidates.push(root.userInfo as Record<string, unknown>);
  }

  for (const obj of candidates) {
    const name = obj.nickname ?? obj.uname ?? obj.nickName ?? obj.userName ?? obj.name;
    const uid = obj.mid ?? obj.uid ?? obj.userId ?? obj.openId ?? obj.openid;
    const normalized = normalizePlayerInfo({ name, uid });
    if (normalized) return normalized;
  }
  return undefined;
}

/**
 * 尝试从哔哩哔哩 Toy SDK 获取当前登录用户的昵称与 UID（或 OpenID）。
 * 非 Toy 容器环境或未登录时返回 null，不会阻塞游戏流程。
 */
export async function fetchToyUserInfo(
  options: FetchToyUserInfoOptions = {}
): Promise<PlayerInfo | null> {
  const useCustomApi = options.toyApi !== undefined;
  if (!useCustomApi && !options.forceRefresh && cachedToyUserInfo) {
    return cachedToyUserInfo;
  }
  if (!useCustomApi && !options.forceRefresh && inflightToyUserPromise) {
    return inflightToyUserPromise;
  }

  const run = async (): Promise<PlayerInfo | null> => {
    let api: Record<string, unknown> | null = null;
    if (useCustomApi) {
      api = options.toyApi ?? null;
    } else if (typeof window !== 'undefined' && window.toy && typeof window.toy === 'object') {
      const inContainer =
        isRunningInIframe() || (typeof window.__TOY_META__ === 'object' && window.__TOY_META__ !== null);
      if (inContainer) {
        api = window.toy;
      }
    }
    if (!api) return null;

    const timeoutMs = options.timeoutMs ?? 2500;
    if (typeof api.ready === 'function') {
      try {
        await withTimeout(Promise.resolve((api.ready as () => Promise<unknown>)()), timeoutMs);
      } catch {
        // ready 超时或异常时继续尝试探测已有方法，不阻断
      }
    }

    const methodNames = ['getUserInfo', 'getUserProfile', 'get_user_profile'] as const;
    for (const methodName of methodNames) {
      const fn = api[methodName];
      if (typeof fn !== 'function') continue;
      try {
        const res = await withTimeout(
          Promise.resolve((fn as () => Promise<unknown>).call(api)),
          timeoutMs
        );
        const parsed = extractToyUserFromPayload(res);
        if (parsed) {
          if (!useCustomApi) {
            cachedToyUserInfo = parsed;
          }
          return parsed;
        }
      } catch {
        // 未登录、未授权或接口不存在时静默降级
      }
    }
    return null;
  };

  if (useCustomApi) {
    return run();
  }

  inflightToyUserPromise = run().finally(() => {
    inflightToyUserPromise = null;
  });
  return inflightToyUserPromise;
}

export function resetCachedToyUserInfoForTest(): void {
  cachedToyUserInfo = null;
  inflightToyUserPromise = null;
}

function sortSummariesNewestFirst(list: GameRecordSummary[]): GameRecordSummary[] {
  return [...list].sort((a, b) => {
    if (b.endedAt !== a.endedAt) return b.endedAt - a.endedAt;
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return b.id.localeCompare(a.id);
  });
}

const COMPACT_MODES: readonly GameMode[] = ['pve', 'pvp', 'online'];
const COMPACT_VARIANTS: readonly GameVariant[] = ['mixed', 'faction'];
const COMPACT_DIFFICULTIES: readonly AiDifficulty[] = ['easy', 'medium', 'hard', 'master'];
const COMPACT_END_KINDS: readonly GameEventKind[] = [
  'win_checkmate',
  'win_exposed_king',
  'win_capture_king',
  'win_blind_king',
  'win_flying_general',
  'lose_self_king',
  'win_no_moves',
  'lose_perpetual_check',
  'draw_perpetual_check',
  'draw_perpetual_chase',
  'draw_repetition',
  'draw_natural_limit',
  'win_resign',
  'draw_agreed',
];

function defaultEndReasonForCompact(
  endKind: GameEventKind | undefined,
  winner: Side | null,
  draw: boolean
): string | null {
  switch (endKind) {
    case 'win_checkmate':
      return '绝杀';
    case 'win_exposed_king':
      return '一步斩首';
    case 'win_capture_king':
      return winner === 'red' ? '吃将' : '吃帅';
    case 'win_blind_king':
      return winner === 'red' ? '盲吃暗将' : '盲吃暗帅';
    case 'win_flying_general':
      return '飞将照面';
    case 'lose_self_king':
      return winner === 'red' ? '误吃己将' : '误吃己帅';
    case 'win_no_moves':
      return '困毙';
    case 'draw_perpetual_chase':
      return '长捉不变';
    case 'draw_repetition':
      return '三次重复';
    case 'draw_natural_limit':
      return '自然限着';
    case 'win_resign':
      return '认输';
    case 'draw_agreed':
      return '协议和棋';
    default:
      if (!endKind && !winner && !draw) return '进行中';
      return null;
  }
}

type CompactSummaryTuple = Array<string | number>;

function encodeCompactSummaryTuple(
  summary: GameRecordSummary,
  detailChunkCount = 1
): CompactSummaryTuple {
  const modeCode = COMPACT_MODES.indexOf(summary.mode);
  const variantCode = COMPACT_VARIANTS.indexOf(summary.variant);
  const diffCode = summary.difficulty ? COMPACT_DIFFICULTIES.indexOf(summary.difficulty) : -1;
  const humanCode = summary.humanSide === 'black' ? 1 : 0;
  const startedMs = Math.max(0, Math.floor(summary.startedAt || 0));
  const endedMs = Math.max(0, Math.floor(summary.endedAt || 0));
  const startB36 = startedMs.toString(36);
  const deltaMs = endedMs - startedMs;
  const deltaB36 = deltaMs >= 0 ? deltaMs.toString(36) : `-${Math.abs(deltaMs).toString(36)}`;
  const winnerCode = summary.winner === 'red' ? 1 : summary.winner === 'black' ? 2 : 0;
  const drawCode = summary.draw ? 1 : 0;
  const kindIdx = summary.endKind ? COMPACT_END_KINDS.indexOf(summary.endKind) : -1;
  const endKindCode: number | string =
    kindIdx >= 0 ? kindIdx : summary.endKind ? summary.endKind : -1;

  const defaultReason = defaultEndReasonForCompact(summary.endKind, summary.winner, summary.draw);
  const customReason =
    defaultReason !== null && summary.endReason === defaultReason ? '' : summary.endReason;

  const tuple: CompactSummaryTuple = [
    summary.id,
    modeCode >= 0 ? modeCode : 0,
    variantCode >= 0 ? variantCode : 0,
    diffCode,
    humanCode,
    startB36,
    deltaB36,
    summary.moveCount,
    winnerCode,
    drawCode,
    endKindCode,
  ];

  const chunks = Math.max(1, Math.floor(detailChunkCount));
  const isFavorite = Boolean(summary.favorite);
  const redName = summary.redPlayer?.name ?? '';
  const redUid = summary.redPlayer?.uid ?? '';
  const blackName = summary.blackPlayer?.name ?? '';
  const blackUid = summary.blackPlayer?.uid ?? '';
  const hasPlayers = Boolean(redName || redUid || blackName || blackUid);

  if (hasPlayers) {
    tuple.push(customReason, chunks, isFavorite ? 1 : 0, redName, redUid, blackName, blackUid);
    while (tuple.length > 14 && tuple[tuple.length - 1] === '') {
      tuple.pop();
    }
  } else if (isFavorite) {
    tuple.push(customReason, chunks, 1);
  } else if (chunks > 1) {
    tuple.push(customReason, chunks);
  } else if (customReason.length > 0) {
    tuple.push(customReason);
  }
  return tuple;
}

function parseBase36Signed(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return Math.floor(raw);
  if (typeof raw !== 'string' || raw.length === 0) return null;
  const neg = raw.startsWith('-');
  const body = neg ? raw.slice(1) : raw;
  if (!/^[0-9a-z]+$/i.test(body)) return null;
  const val = parseInt(body, 36);
  if (!Number.isFinite(val)) return null;
  return neg ? -val : val;
}

function decodeCompactSummaryTuple(
  raw: unknown
): { summary: GameRecordSummary; detailChunkCount: number } | null {
  if (!Array.isArray(raw) || raw.length < 11) return null;
  const id = raw[0];
  if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(id)) return null;

  const mode = COMPACT_MODES[Number(raw[1])];
  if (!mode) return null;
  const variant: GameVariant = COMPACT_VARIANTS[Number(raw[2])] ?? 'mixed';
  const diffIdx = Number(raw[3]);
  const difficulty =
    Number.isInteger(diffIdx) && diffIdx >= 0 ? COMPACT_DIFFICULTIES[diffIdx] : undefined;
  const humanSide: Side = Number(raw[4]) === 1 ? 'black' : 'red';
  const startedAt = parseBase36Signed(raw[5]);
  const deltaMs = parseBase36Signed(raw[6]);
  if (startedAt === null || deltaMs === null) return null;
  const endedAt = Math.max(0, startedAt + deltaMs);
  const moveCount =
    typeof raw[7] === 'number' && Number.isInteger(raw[7]) && raw[7] >= 0 ? raw[7] : 0;
  const winnerCode = Number(raw[8]);
  const winner: Side | null = winnerCode === 1 ? 'red' : winnerCode === 2 ? 'black' : null;
  const draw = Number(raw[9]) === 1;

  let endKind: GameEventKind | undefined;
  const rawKind = raw[10];
  if (typeof rawKind === 'number' && Number.isInteger(rawKind) && rawKind >= 0) {
    endKind = COMPACT_END_KINDS[rawKind];
  } else if (typeof rawKind === 'string' && rawKind.length > 0) {
    endKind = rawKind as GameEventKind;
  }

  const rawReason = typeof raw[11] === 'string' ? raw[11] : '';
  const defaultReason = defaultEndReasonForCompact(endKind, winner, draw);
  const endReason = rawReason.length > 0 ? rawReason : (defaultReason ?? '');

  const rawChunks = raw[12];
  const detailChunkCount =
    typeof rawChunks === 'number' && Number.isInteger(rawChunks) && rawChunks > 1 ? rawChunks : 1;
  const favorite = Number(raw[13]) === 1;
  const redPlayer = normalizePlayerInfo({ name: raw[14], uid: raw[15] });
  const blackPlayer = normalizePlayerInfo({ name: raw[16], uid: raw[17] });

  const summary: GameRecordSummary = {
    id,
    v: 1,
    mode,
    variant,
    humanSide,
    startedAt,
    endedAt,
    moveCount,
    winner,
    draw,
    endReason,
  };
  if (difficulty) summary.difficulty = difficulty;
  if (endKind) summary.endKind = endKind;
  if (favorite) summary.favorite = true;
  if (redPlayer) summary.redPlayer = redPlayer;
  if (blackPlayer) summary.blackPlayer = blackPlayer;
  return { summary, detailChunkCount };
}

function parseSummaryListEntries(
  entries: unknown[],
  outSummaries: GameRecordSummary[],
  outChunkCounts: Map<string, number>
): void {
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (Array.isArray(entry)) {
      const decoded = decodeCompactSummaryTuple(entry);
      if (decoded) {
        outSummaries.push(decoded.summary);
        if (decoded.detailChunkCount > 1) {
          outChunkCounts.set(decoded.summary.id, decoded.detailChunkCount);
        }
      }
    } else {
      const legacy = parseGameRecordSummary(entry);
      if (legacy) {
        outSummaries.push(legacy);
      }
    }
  }
}

function dedupeAndSortSummaries(list: GameRecordSummary[]): GameRecordSummary[] {
  const map = new Map<string, GameRecordSummary>();
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const prev = map.get(item.id);
    if (!prev || item.endedAt >= prev.endedAt) {
      map.set(item.id, item);
    }
  }
  return sortSummariesNewestFirst(Array.from(map.values()));
}

/**
 * 应用棋谱保留上限：超出 maxRecords 时，从最旧的未收藏棋谱开始淘汰；
 * 已收藏棋谱永久保留不删除（若提供 protectedId，刚保存的棋谱也不会在本次被立即淘汰）。
 */
export function applyRetentionPolicy(
  sortedNewestFirst: GameRecordSummary[],
  maxRecords: number,
  protectedId?: string
): { kept: GameRecordSummary[]; evictedIds: string[] } {
  if (sortedNewestFirst.length <= maxRecords) {
    return { kept: sortedNewestFirst, evictedIds: [] };
  }

  const needEvict = sortedNewestFirst.length - maxRecords;
  const evictedSet = new Set<string>();
  for (let i = sortedNewestFirst.length - 1; i >= 0 && evictedSet.size < needEvict; i--) {
    const item = sortedNewestFirst[i];
    if (item.favorite) continue;
    if (protectedId && item.id === protectedId) continue;
    evictedSet.add(item.id);
  }

  if (evictedSet.size === 0) {
    return { kept: sortedNewestFirst, evictedIds: [] };
  }

  const kept: GameRecordSummary[] = [];
  const evictedIds: string[] = [];
  for (let i = 0; i < sortedNewestFirst.length; i++) {
    const item = sortedNewestFirst[i];
    if (evictedSet.has(item.id)) {
      evictedIds.push(item.id);
    } else {
      kept.push(item);
    }
  }
  return { kept, evictedIds };
}

/**
 * 将棋谱索引编码为紧凑 v2 格式，并按单条 KV ≤ MAX_CLOUD_KV_BYTES 自动分片。
 */
export function serializeCloudIndexShards(
  summaries: GameRecordSummary[],
  detailChunkCounts: ReadonlyMap<string, number> = new Map(),
  maxKvBytes = MAX_CLOUD_KV_BYTES
): { items: Record<string, string>; shardCount: number } {
  const cleanList = summaries.map(toGameRecordSummary);
  if (cleanList.length === 0) {
    return {
      items: { [CLOUD_INDEX_KEY]: JSON.stringify({ v: 2, s: 1, i: [] }) },
      shardCount: 1,
    };
  }

  const tuples = cleanList.map((s) =>
    encodeCompactSummaryTuple(s, detailChunkCounts.get(s.id) ?? 1)
  );

  // 为分片 0 预留 2 位分片数占位符（s 最大 99）
  const shard0PrefixBytes =
    utf8ByteLength(CLOUD_INDEX_KEY) + utf8ByteLength('{"v":2,"s":99,"i":[]}');

  const shards: CompactSummaryTuple[][] = [];
  let curShard: CompactSummaryTuple[] = [];
  let curBytes = shard0PrefixBytes;

  for (let i = 0; i < tuples.length; i++) {
    const tuple = tuples[i];
    const tupleBytes = utf8ByteLength(JSON.stringify(tuple));
    const addedBytes = curShard.length === 0 ? tupleBytes : tupleBytes + 1; // 逗号占 1 字节

    if (curShard.length > 0 && curBytes + addedBytes > maxKvBytes) {
      shards.push(curShard);
      const nextKey = cloudIndexShardKey(shards.length);
      curShard = [tuple];
      curBytes = utf8ByteLength(nextKey) + 2 + tupleBytes; // '[]' 占 2 字节
    } else {
      curShard.push(tuple);
      curBytes += addedBytes;
    }
  }
  if (curShard.length > 0) {
    shards.push(curShard);
  }

  const shardCount = Math.max(1, shards.length);
  const items: Record<string, string> = {
    [CLOUD_INDEX_KEY]: JSON.stringify({ v: 2, s: shardCount, i: shards[0] ?? [] }),
  };
  for (let s = 1; s < shardCount; s++) {
    items[cloudIndexShardKey(s)] = JSON.stringify(shards[s]);
  }
  return { items, shardCount };
}

/**
 * 将单局完整棋谱编码为紧凑 v2 格式，并在超长对局（走子串超单条 KV 上限）时自动分片。
 */
export function serializeCloudRecordChunks(
  record: GameRecord,
  maxKvBytes = MAX_CLOUD_KV_BYTES
): { items: Record<string, string>; chunkCount: number } {
  const clean = serializeGameRecord(record);
  const mainKey = cloudRecordKey(clean.id);
  const resignedCode =
    clean.resignedSide === 'red' ? 0 : clean.resignedSide === 'black' ? 1 : undefined;

  const basePayload: Record<string, unknown> = {
    v: 2,
    init: clean.init,
    mv: clean.mv,
  };
  if (resignedCode !== undefined) {
    basePayload.r = resignedCode;
  }

  const singleValue = JSON.stringify(basePayload);
  if (cloudKvByteLength(mainKey, singleValue) <= maxKvBytes) {
    return {
      items: { [mainKey]: singleValue },
      chunkCount: 1,
    };
  }

  // 超长棋局：按 4 字符（1 步）边界切分 mv，确保每个分片严格不超过 maxKvBytes
  const shellPayload: Record<string, unknown> = {
    v: 2,
    init: clean.init,
    mv: '',
    c: 99,
  };
  if (resignedCode !== undefined) {
    shellPayload.r = resignedCode;
  }
  const mainOverhead = cloudKvByteLength(mainKey, JSON.stringify(shellPayload));
  const firstBudget = Math.max(4, Math.floor((maxKvBytes - mainOverhead) / 4) * 4);

  const mvChunks: string[] = [clean.mv.slice(0, firstBudget)];
  let offset = firstBudget;
  let chunkIdx = 1;
  while (offset < clean.mv.length) {
    const chunkKey = cloudRecordChunkKey(clean.id, chunkIdx);
    const chunkBudget = Math.max(4, Math.floor((maxKvBytes - utf8ByteLength(chunkKey)) / 4) * 4);
    mvChunks.push(clean.mv.slice(offset, offset + chunkBudget));
    offset += chunkBudget;
    chunkIdx++;
  }

  const chunkCount = mvChunks.length;
  const mainShardedPayload: Record<string, unknown> = {
    v: 2,
    init: clean.init,
    mv: mvChunks[0],
    c: chunkCount,
  };
  if (resignedCode !== undefined) {
    mainShardedPayload.r = resignedCode;
  }

  const items: Record<string, string> = {
    [mainKey]: JSON.stringify(mainShardedPayload),
  };
  for (let i = 1; i < chunkCount; i++) {
    items[cloudRecordChunkKey(clean.id, i)] = mvChunks[i];
  }
  return { items, chunkCount };
}

interface CloudIndexFetchResult {
  summaries: GameRecordSummary[];
  shardCount: number;
  chunkCounts: Map<string, number>;
  seenUpdateNoticeVersion?: string | null;
}

export class GameRecordRepository {
  private readonly injectedApi?: BilibiliToyCloudApi | null;
  private readonly injectedEnv?: CloudEnvMode;
  private readonly maxRecords: number;
  private readonly backoffBaseMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private indexCache: GameRecordSummary[] = [];
  private indexShardCount = 0;
  private detailChunkCounts = new Map<string, number>();
  private detailCache = new Map<string, GameRecord>();
  private hasLoadedCloud = false;
  private seenUpdateNoticeVersion: string | null = null;
  private hasLoadedUpdateNotice = false;
  private updateNoticeSaveInFlight = new Map<string, Promise<boolean>>();
  private cloudLoadInFlight: Promise<GameRecordSummary[]> | null = null;
  private status: CloudSyncStatus = 'idle';
  private statusMessage = '';
  private lastSyncedAt: number | null = null;
  private listeners = new Set<() => void>();

  constructor(options: GameRecordRepositoryOptions = {}) {
    this.injectedApi = options.toyApi;
    this.injectedEnv = options.envMode;
    this.maxRecords = Math.max(1, options.maxRecords ?? DEFAULT_MAX_RECORDS);
    this.backoffBaseMs = Math.max(0, options.backoffBaseMs ?? 800);
    this.maxRateLimitRetries = Math.max(0, options.maxRateLimitRetries ?? 2);
    this.sleepFn = options.sleep ?? defaultSleep;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    this.listeners.forEach((fn) => {
      try {
        fn();
      } catch {
        // 忽略订阅者内部异常
      }
    });
  }

  private resolveEnv(): { env: CloudEnvMode; api: BilibiliToyCloudApi | null } {
    if (this.injectedApi !== undefined || this.injectedEnv !== undefined) {
      const api = this.injectedApi ?? null;
      const env = this.injectedEnv ?? (api ? 'toy' : 'unavailable');
      return { env, api };
    }
    return detectToyCloudEnvironment();
  }

  private updateStatus(status: CloudSyncStatus, message: string): void {
    this.status = status;
    this.statusMessage = message;
    this.notify();
  }

  /**
   * 指数退避包装（使用递归而非 for/while 循环，符合官方 307044 退避规范且避免静态扫描误报）
   */
  private executeWithBackoff<T>(operation: () => Promise<T>, attemptIndex = 0): Promise<T> {
    return operation().catch((error: unknown) => {
      if (isRateLimitError(error) && attemptIndex < this.maxRateLimitRetries) {
        const delayMs = this.backoffBaseMs * Math.pow(2, attemptIndex);
        return this.sleepFn(delayMs).then(() =>
          this.executeWithBackoff(operation, attemptIndex + 1)
        );
      }
      throw error;
    });
  }

  private handleCloudError(error: unknown, actionLabel: string): CloudSyncStatus {
    if (isRateLimitError(error)) {
      this.updateStatus('rate_limited', `${actionLabel}：云存档请求过于频繁，请稍后重试`);
      return 'rate_limited';
    }
    if (isNotLoggedInError(error)) {
      this.updateStatus('not_logged_in', '请登录哔哩哔哩账号以使用云存档');
      return 'not_logged_in';
    }
    if (isPreviewWriteRejectedError(error)) {
      this.updateStatus('preview_readonly', '预览模式不支持写入云存档，正式上线后自动保存');
      return 'preview_readonly';
    }
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn(`[bilibiliCloud] ${actionLabel}失败:`, error);
    }
    this.updateStatus('error', `${actionLabel}失败，请稍后重试`);
    return 'error';
  }

  /**
   * 从云端拉取完整索引（兼容旧版 v1 数组格式与新版 v2 紧凑分片格式；多分片时单次批量拉取）
   */
  private async fetchCloudIndex(
    api: BilibiliToyCloudApi,
    includeUpdateNotice = false
  ): Promise<CloudIndexFetchResult> {
    const keys = includeUpdateNotice
      ? [CLOUD_INDEX_KEY, CLOUD_UPDATE_NOTICE_KEY]
      : [CLOUD_INDEX_KEY];
    const res = await this.executeWithBackoff(() => api.getCloudStorage(keys));
    const seenUpdateNoticeVersion = includeUpdateNotice
      ? typeof res?.[CLOUD_UPDATE_NOTICE_KEY] === 'string' &&
        res[CLOUD_UPDATE_NOTICE_KEY].length > 0
        ? res[CLOUD_UPDATE_NOTICE_KEY]
        : null
      : undefined;
    const raw = res?.[CLOUD_INDEX_KEY];
    if (!raw) {
      return { summaries: [], shardCount: 0, chunkCounts: new Map(), seenUpdateNoticeVersion };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { summaries: [], shardCount: 0, chunkCounts: new Map(), seenUpdateNoticeVersion };
    }

    const summaries: GameRecordSummary[] = [];
    const chunkCounts = new Map<string, number>();

    // 新版 v2 紧凑分片格式：{ v: 2, s: shardCount, i: [...] }
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      (parsed as { v?: unknown }).v === 2 &&
      Array.isArray((parsed as { i?: unknown }).i)
    ) {
      const obj = parsed as { s?: unknown; i: unknown[] };
      parseSummaryListEntries(obj.i, summaries, chunkCounts);
      const rawShardCount = Number(obj.s);
      const shardCount =
        Number.isInteger(rawShardCount) && rawShardCount >= 1
          ? Math.min(32, rawShardCount)
          : 1;

      if (shardCount > 1) {
        const extraKeys: string[] = [];
        for (let s = 1; s < shardCount; s++) {
          extraKeys.push(cloudIndexShardKey(s));
        }
        const extraRes = await this.executeWithBackoff(() => api.getCloudStorage(extraKeys));
        for (let s = 1; s < shardCount; s++) {
          const shardRaw = extraRes?.[cloudIndexShardKey(s)];
          if (!shardRaw) continue;
          try {
            const shardParsed = JSON.parse(shardRaw) as unknown;
            if (Array.isArray(shardParsed)) {
              parseSummaryListEntries(shardParsed, summaries, chunkCounts);
            }
          } catch {
            // 忽略单个损坏分片，保留其余棋谱
          }
        }
      }

      return {
        summaries: dedupeAndSortSummaries(summaries),
        shardCount,
        chunkCounts,
        seenUpdateNoticeVersion,
      };
    }

    // 兼容旧版 v1 格式（JSON 数组或 { items: [...] }）
    const legacyArr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
        ? (parsed as { items: unknown[] }).items
        : [];
    parseSummaryListEntries(legacyArr, summaries, chunkCounts);
    return {
      summaries: dedupeAndSortSummaries(summaries),
      shardCount: 1,
      chunkCounts,
      seenUpdateNoticeVersion,
    };
  }

  private collectRecordCloudKeys(id: string, chunkCountMap: ReadonlyMap<string, number>): string[] {
    const chunks = Math.max(1, chunkCountMap.get(id) ?? 1);
    const keys: string[] = [cloudRecordKey(id)];
    for (let c = 1; c < chunks; c++) {
      keys.push(cloudRecordChunkKey(id, c));
    }
    return keys;
  }

  getCachedSummaries(): GameRecordSummary[] {
    return this.indexCache.map(toGameRecordSummary);
  }

  getStatusSnapshot(): CloudStatusSnapshot {
    const { env } = this.resolveEnv();

    if (env === 'unavailable') {
      return {
        env,
        status: 'unavailable',
        message: '请在哔哩哔哩 Toy 中游玩以使用云存档',
        lastSyncedAt: this.lastSyncedAt,
      };
    }

    if (env === 'toy_preview' && (this.status === 'idle' || this.status === 'synced')) {
      return {
        env,
        status: 'preview_readonly',
        message: '预览模式（云存档只读，正式上线后自动保存）',
        lastSyncedAt: this.lastSyncedAt,
      };
    }

    const defaultMsg =
      this.status === 'synced'
        ? '已连接哔哩哔哩云存档'
        : this.status === 'syncing'
          ? '正在同步哔哩哔哩云存档…'
          : '哔哩哔哩云存档';

    return {
      env,
      status: this.status,
      message: this.statusMessage || defaultMsg,
      lastSyncedAt: this.lastSyncedAt,
    };
  }

  /**
   * 拉取云端棋谱索引（首次自动拉取一次，后续复用内存缓存，不轮询；传 forceCloud 可手动刷新）
   */
  async loadIndex(options: { forceCloud?: boolean } = {}): Promise<GameRecordSummary[]> {
    const { env, api } = this.resolveEnv();

    if (env === 'unavailable' || !api) {
      this.updateStatus('unavailable', '请在哔哩哔哩 Toy 中游玩以使用云存档');
      return this.getCachedSummaries();
    }

    if (this.hasLoadedCloud && !options.forceCloud) {
      return this.getCachedSummaries();
    }

    if (this.cloudLoadInFlight) {
      return this.cloudLoadInFlight;
    }

    this.updateStatus('syncing', '正在加载哔哩哔哩云存档…');

    const task = this.fetchCloudIndex(api, true)
      .then((fetched) => {
        const { kept: cloudList } = applyRetentionPolicy(
          fetched.summaries,
          this.maxRecords,
          fetched.summaries[0]?.id
        );
        this.indexCache = cloudList;
        this.indexShardCount = fetched.shardCount;
        const validIds = new Set(cloudList.map((item) => item.id));
        const nextChunkCounts = new Map<string, number>();
        fetched.chunkCounts.forEach((count, recId) => {
          if (validIds.has(recId) && count > 1) {
            nextChunkCounts.set(recId, count);
          }
        });
        this.detailChunkCounts = nextChunkCounts;
        for (const cachedId of Array.from(this.detailCache.keys())) {
          if (!validIds.has(cachedId)) {
            this.detailCache.delete(cachedId);
          }
        }
        this.seenUpdateNoticeVersion = fetched.seenUpdateNoticeVersion ?? null;
        this.hasLoadedUpdateNotice = true;
        this.hasLoadedCloud = true;
        this.lastSyncedAt = Date.now();
        if (env === 'toy_preview') {
          this.updateStatus('preview_readonly', '预览模式（云存档只读，正式上线后自动保存）');
        } else {
          this.updateStatus('synced', '已连接哔哩哔哩云存档');
        }
        return this.getCachedSummaries();
      })
      .catch((error: unknown) => {
        this.handleCloudError(error, '读取云存档');
        return this.getCachedSummaries();
      })
      .finally(() => {
        this.cloudLoadInFlight = null;
      });

    this.cloudLoadInFlight = task;
    return task;
  }

  private purgeCachedDetails(ids: string[]): void {
    for (let i = 0; i < ids.length; i++) {
      this.detailCache.delete(ids[i]);
    }
  }

  private scheduleEvictedCloudCleanup(api: BilibiliToyCloudApi, evictedKeys: string[]): void {
    if (evictedKeys.length === 0) return;
    void this.executeWithBackoff(() => api.removeCloudStorage(evictedKeys)).catch(() => {
      // 清理超限旧键失败不影响本次保存
    });
  }

  /**
   * 自动保存一局已结束棋谱到哔哩哔哩云存档（单次批量写入紧凑分片索引与详情，首次写入前先拉取云端索引防止多端覆盖）
   */
  async saveRecord(record: GameRecord): Promise<{
    syncedToCloud: boolean;
    status: CloudSyncStatus;
  }> {
    const { env, api } = this.resolveEnv();

    if (env === 'unavailable' || !api) {
      this.updateStatus('unavailable', '请在哔哩哔哩 Toy 中游玩以使用云存档');
      return { syncedToCloud: false, status: 'unavailable' };
    }

    if (env === 'toy_preview') {
      this.updateStatus('preview_readonly', '预览模式不支持写入云存档，正式上线后自动保存');
      return { syncedToCloud: false, status: 'preview_readonly' };
    }

    this.updateStatus('syncing', '正在自动保存棋谱至哔哩哔哩云存档…');

    try {
      // 多端防覆盖：若本会话尚未读取过云端索引，先拉取一次再合并
      let baseIndex = this.indexCache;
      let prevShardCount = this.indexShardCount;
      let baseChunkCounts = this.detailChunkCounts;
      if (!this.hasLoadedCloud) {
        const fetched = await this.fetchCloudIndex(api);
        baseIndex = fetched.summaries;
        prevShardCount = fetched.shardCount;
        baseChunkCounts = fetched.chunkCounts;
        this.hasLoadedCloud = true;
      }

      const cleanRecord = serializeGameRecord(record);
      const existing = baseIndex.find((item) => item.id === cleanRecord.id);
      if (existing?.favorite && !cleanRecord.favorite) {
        cleanRecord.favorite = true;
      }
      const summary = toGameRecordSummary(cleanRecord);
      const withoutSame = baseIndex.filter((item) => item.id !== summary.id);
      const nextSorted = sortSummariesNewestFirst([summary, ...withoutSame]);
      const { kept, evictedIds } = applyRetentionPolicy(nextSorted, this.maxRecords, summary.id);

      const { items: recordItems, chunkCount: recordChunkCount } =
        serializeCloudRecordChunks(cleanRecord);

      const prevRecordChunkCount = baseChunkCounts.get(cleanRecord.id) ?? 1;
      const nextChunkCounts = new Map<string, number>(baseChunkCounts);
      if (recordChunkCount > 1) {
        nextChunkCounts.set(cleanRecord.id, recordChunkCount);
      } else {
        nextChunkCounts.delete(cleanRecord.id);
      }
      for (let i = 0; i < evictedIds.length; i++) {
        nextChunkCounts.delete(evictedIds[i]);
      }

      const { items: indexItems, shardCount: nextShardCount } = serializeCloudIndexShards(
        kept,
        nextChunkCounts
      );

      const batchItems: Record<string, string> = {
        ...indexItems,
        ...recordItems,
      };

      await this.executeWithBackoff(() => api.setCloudStorage(batchItems));

      this.indexCache = kept;
      this.indexShardCount = nextShardCount;
      this.detailChunkCounts = nextChunkCounts;
      this.detailCache.set(cleanRecord.id, cleanRecord);
      this.purgeCachedDetails(evictedIds);
      this.lastSyncedAt = Date.now();
      this.updateStatus('synced', '已自动保存至哔哩哔哩云存档');

      const cleanupKeys: string[] = [];
      for (let i = 0; i < evictedIds.length; i++) {
        cleanupKeys.push(...this.collectRecordCloudKeys(evictedIds[i], baseChunkCounts));
      }
      for (let s = nextShardCount; s < prevShardCount; s++) {
        cleanupKeys.push(cloudIndexShardKey(s));
      }
      for (let c = recordChunkCount; c < prevRecordChunkCount; c++) {
        cleanupKeys.push(cloudRecordChunkKey(cleanRecord.id, c));
      }
      if (cleanupKeys.length > 0) {
        this.scheduleEvictedCloudCleanup(api, cleanupKeys);
      }

      return { syncedToCloud: true, status: 'synced' };
    } catch (error: unknown) {
      const failedStatus = this.handleCloudError(error, '保存云存档');
      return { syncedToCloud: false, status: failedStatus };
    }
  }

  /**
   * 按需加载某局完整棋谱（命中内存缓存时 0 请求；兼容旧版 v1 与新版 v2 分片格式）
   */
  async loadRecordDetail(id: string): Promise<GameRecord | null> {
    const cached = this.detailCache.get(id);
    if (cached) return cached;

    const { env, api } = this.resolveEnv();
    if (env === 'unavailable' || !api) {
      return null;
    }

    const key = cloudRecordKey(id);
    this.updateStatus('syncing', '正在从哔哩哔哩云存档加载棋谱…');
    try {
      const res = await this.executeWithBackoff(() => api.getCloudStorage([key]));
      const raw = res?.[key];
      if (!raw) {
        this.updateStatus(
          env === 'toy_preview' ? 'preview_readonly' : 'synced',
          env === 'toy_preview'
            ? '预览模式（云存档只读，正式上线后自动保存）'
            : '已连接哔哩哔哩云存档'
        );
        return null;
      }

      const parsedJson = JSON.parse(raw) as unknown;
      let parsed: GameRecord | null = null;

      if (
        parsedJson &&
        typeof parsedJson === 'object' &&
        !Array.isArray(parsedJson) &&
        (parsedJson as { v?: unknown }).v === 2 &&
        typeof (parsedJson as { init?: unknown }).init === 'string' &&
        typeof (parsedJson as { mv?: unknown }).mv === 'string'
      ) {
        const obj = parsedJson as {
          v: 2;
          init: string;
          mv: string;
          r?: number;
          c?: number;
        };

        let summary = this.indexCache.find((item) => item.id === id);
        if (!summary && !this.hasLoadedCloud) {
          const fetched = await this.fetchCloudIndex(api);
          this.indexCache = applyRetentionPolicy(
            fetched.summaries,
            this.maxRecords,
            fetched.summaries[0]?.id
          ).kept;
          this.indexShardCount = fetched.shardCount;
          this.detailChunkCounts = fetched.chunkCounts;
          this.hasLoadedCloud = true;
          summary = this.indexCache.find((item) => item.id === id);
        }

        if (summary) {
          let fullMv = obj.mv;
          const chunkCount =
            typeof obj.c === 'number' && Number.isInteger(obj.c) && obj.c > 1 ? obj.c : 1;
          let chunksComplete = true;

          if (chunkCount > 1) {
            const extraKeys: string[] = [];
            for (let c = 1; c < chunkCount; c++) {
              extraKeys.push(cloudRecordChunkKey(id, c));
            }
            const chunkRes = await this.executeWithBackoff(() => api.getCloudStorage(extraKeys));
            for (let c = 1; c < chunkCount; c++) {
              const part = chunkRes?.[cloudRecordChunkKey(id, c)];
              if (typeof part !== 'string') {
                chunksComplete = false;
                break;
              }
              fullMv += part;
            }
          }

          if (chunksComplete) {
            const candidate: Record<string, unknown> = {
              ...summary,
              init: obj.init,
              mv: fullMv,
            };
            if (obj.r === 0) candidate.resignedSide = 'red';
            else if (obj.r === 1) candidate.resignedSide = 'black';
            parsed = parseGameRecord(candidate);
          }
        }
      } else {
        // 兼容旧版 v1 完整棋谱 JSON
        parsed = parseGameRecord(parsedJson);
        const summary = this.indexCache.find((item) => item.id === id);
        if (parsed && summary?.favorite) {
          parsed.favorite = true;
        }
      }

      if (!parsed) {
        this.updateStatus('error', '云端棋谱数据格式异常');
        return null;
      }
      this.detailCache.set(id, parsed);
      this.lastSyncedAt = Date.now();
      this.updateStatus(
        env === 'toy_preview' ? 'preview_readonly' : 'synced',
        env === 'toy_preview'
          ? '预览模式（云存档只读，正式上线后自动保存）'
          : '已连接哔哩哔哩云存档'
      );
      return parsed;
    } catch (error: unknown) {
      this.handleCloudError(error, '加载云端棋谱');
      return null;
    }
  }

  /**
   * 批量拉取多局完整棋谱详情（优先命中本地缓存，未命中部分按批合并 getCloudStorage 请求以避免触发 307044 限流）
   */
  async loadRecordDetailsBatch(
    ids: string[],
    options: { onProgress?: (loaded: number, total: number) => void; batchSize?: number } = {}
  ): Promise<BatchLoadRecordsResult> {
    const uniqueIds: string[] = [];
    const seen = new Set<string>();
    for (const id of ids) {
      if (typeof id === 'string' && id.length > 0 && !seen.has(id)) {
        seen.add(id);
        uniqueIds.push(id);
      }
    }

    const total = uniqueIds.length;
    if (total === 0) {
      return {
        records: [],
        missingIds: [],
        failedIds: [],
        status: this.status,
      };
    }

    const loadedMap = new Map<string, GameRecord>();
    const uncachedIds: string[] = [];
    for (const id of uniqueIds) {
      const cached = this.detailCache.get(id);
      if (cached) {
        loadedMap.set(id, cached);
      } else {
        uncachedIds.push(id);
      }
    }
    options.onProgress?.(loadedMap.size, total);

    if (uncachedIds.length === 0) {
      return {
        records: uniqueIds.map((id) => loadedMap.get(id)!).filter(Boolean),
        missingIds: [],
        failedIds: [],
        status: this.status,
      };
    }

    const { env, api } = this.resolveEnv();
    if (env === 'unavailable' || !api) {
      return {
        records: uniqueIds.map((id) => loadedMap.get(id)).filter((r): r is GameRecord => Boolean(r)),
        missingIds: uncachedIds,
        failedIds: [],
        status: 'unavailable',
      };
    }

    const batchSize = Math.max(1, Math.min(30, Math.floor(options.batchSize ?? 20)));
    const missingIds: string[] = [];
    const failedIds: string[] = [];

    this.updateStatus('syncing', `正在批量加载棋谱（${loadedMap.size}/${total}）…`);
    try {
      if (!this.hasLoadedCloud) {
        const fetched = await this.fetchCloudIndex(api);
        this.indexCache = applyRetentionPolicy(
          fetched.summaries,
          this.maxRecords,
          fetched.summaries[0]?.id
        ).kept;
        this.indexShardCount = fetched.shardCount;
        this.detailChunkCounts = fetched.chunkCounts;
        this.hasLoadedCloud = true;
      }

      const summaryById = new Map<string, GameRecordSummary>();
      for (const summary of this.indexCache) {
        summaryById.set(summary.id, summary);
      }

      const primaryValues: Record<string, string> = {};
      for (let i = 0; i < uncachedIds.length; i += batchSize) {
        const slice = uncachedIds.slice(i, i + batchSize);
        const keys = slice.map((id) => cloudRecordKey(id));
        const res = await this.executeWithBackoff(() => api.getCloudStorage(keys));
        if (res) {
          for (const key of keys) {
            if (typeof res[key] === 'string') {
              primaryValues[key] = res[key];
            }
          }
        }
      }

      interface PendingChunkedV2 {
        id: string;
        summary: GameRecordSummary;
        init: string;
        mvHead: string;
        resignedCode?: number;
        chunkCount: number;
      }
      const pendingV2: PendingChunkedV2[] = [];

      for (const id of uncachedIds) {
        const raw = primaryValues[cloudRecordKey(id)];
        if (!raw) {
          missingIds.push(id);
          continue;
        }
        try {
          const parsedJson = JSON.parse(raw) as unknown;
          if (
            parsedJson &&
            typeof parsedJson === 'object' &&
            !Array.isArray(parsedJson) &&
            (parsedJson as { v?: unknown }).v === 2 &&
            typeof (parsedJson as { init?: unknown }).init === 'string' &&
            typeof (parsedJson as { mv?: unknown }).mv === 'string'
          ) {
            const obj = parsedJson as {
              v: 2;
              init: string;
              mv: string;
              r?: number;
              c?: number;
            };
            const summary = summaryById.get(id);
            if (!summary) {
              failedIds.push(id);
              continue;
            }
            const chunkCount =
              typeof obj.c === 'number' && Number.isInteger(obj.c) && obj.c > 1 ? obj.c : 1;
            if (chunkCount > 1) {
              pendingV2.push({
                id,
                summary,
                init: obj.init,
                mvHead: obj.mv,
                resignedCode: obj.r,
                chunkCount,
              });
            } else {
              const candidate: Record<string, unknown> = {
                ...summary,
                init: obj.init,
                mv: obj.mv,
              };
              if (obj.r === 0) candidate.resignedSide = 'red';
              else if (obj.r === 1) candidate.resignedSide = 'black';
              const parsed = parseGameRecord(candidate);
              if (parsed) {
                this.detailCache.set(id, parsed);
                loadedMap.set(id, parsed);
              } else {
                failedIds.push(id);
              }
            }
          } else {
            const parsed = parseGameRecord(parsedJson);
            const summary = summaryById.get(id);
            if (parsed) {
              if (summary?.favorite) parsed.favorite = true;
              this.detailCache.set(id, parsed);
              loadedMap.set(id, parsed);
            } else {
              failedIds.push(id);
            }
          }
        } catch {
          failedIds.push(id);
        }
      }

      options.onProgress?.(loadedMap.size, total);

      if (pendingV2.length > 0) {
        const extraKeys: string[] = [];
        for (const item of pendingV2) {
          for (let c = 1; c < item.chunkCount; c++) {
            extraKeys.push(cloudRecordChunkKey(item.id, c));
          }
        }
        const extraValues: Record<string, string> = {};
        for (let i = 0; i < extraKeys.length; i += batchSize) {
          const slice = extraKeys.slice(i, i + batchSize);
          const res = await this.executeWithBackoff(() => api.getCloudStorage(slice));
          if (res) {
            for (const key of slice) {
              if (typeof res[key] === 'string') {
                extraValues[key] = res[key];
              }
            }
          }
        }

        for (const item of pendingV2) {
          let fullMv = item.mvHead;
          let complete = true;
          for (let c = 1; c < item.chunkCount; c++) {
            const part = extraValues[cloudRecordChunkKey(item.id, c)];
            if (typeof part !== 'string') {
              complete = false;
              break;
            }
            fullMv += part;
          }
          if (!complete) {
            failedIds.push(item.id);
            continue;
          }
          const candidate: Record<string, unknown> = {
            ...item.summary,
            init: item.init,
            mv: fullMv,
          };
          if (item.resignedCode === 0) candidate.resignedSide = 'red';
          else if (item.resignedCode === 1) candidate.resignedSide = 'black';
          const parsed = parseGameRecord(candidate);
          if (parsed) {
            this.detailCache.set(item.id, parsed);
            loadedMap.set(item.id, parsed);
          } else {
            failedIds.push(item.id);
          }
        }
        options.onProgress?.(loadedMap.size, total);
      }

      this.lastSyncedAt = Date.now();
      const finalStatus: CloudSyncStatus = env === 'toy_preview' ? 'preview_readonly' : 'synced';
      this.updateStatus(
        finalStatus,
        env === 'toy_preview'
          ? '预览模式（云存档只读，正式上线后自动保存）'
          : '已连接哔哩哔哩云存档'
      );

      return {
        records: uniqueIds.map((id) => loadedMap.get(id)).filter((r): r is GameRecord => Boolean(r)),
        missingIds,
        failedIds,
        status: finalStatus,
      };
    } catch (error: unknown) {
      const errStatus = this.handleCloudError(error, '批量加载云端棋谱');
      const loadedSet = new Set(loadedMap.keys());
      const remainingFailed = uncachedIds.filter(
        (id) => !loadedSet.has(id) && !missingIds.includes(id) && !failedIds.includes(id)
      );
      return {
        records: uniqueIds.map((id) => loadedMap.get(id)).filter((r): r is GameRecord => Boolean(r)),
        missingIds,
        failedIds: [...failedIds, ...remainingFailed],
        status: errStatus,
      };
    }
  }

  /**
   * 从哔哩哔哩云存档删除某局棋谱
   */
  async deleteRecord(id: string): Promise<{ deletedFromCloud: boolean; status: CloudSyncStatus }> {
    const { env, api } = this.resolveEnv();
    if (env === 'unavailable' || !api) {
      this.updateStatus('unavailable', '请在哔哩哔哩 Toy 中游玩以使用云存档');
      return { deletedFromCloud: false, status: 'unavailable' };
    }
    if (env === 'toy_preview') {
      this.updateStatus('preview_readonly', '预览模式不支持修改云存档');
      return { deletedFromCloud: false, status: 'preview_readonly' };
    }

    this.updateStatus('syncing', '正在从哔哩哔哩云存档删除…');
    try {
      let baseIndex = this.indexCache;
      let prevShardCount = this.indexShardCount;
      let baseChunkCounts = this.detailChunkCounts;
      if (!this.hasLoadedCloud) {
        const fetched = await this.fetchCloudIndex(api);
        baseIndex = fetched.summaries;
        prevShardCount = fetched.shardCount;
        baseChunkCounts = fetched.chunkCounts;
        this.hasLoadedCloud = true;
      }

      const nextIndex = baseIndex.filter((item) => item.id !== id);
      const nextChunkCounts = new Map<string, number>(baseChunkCounts);
      nextChunkCounts.delete(id);

      const { items: indexItems, shardCount: nextShardCount } = serializeCloudIndexShards(
        nextIndex,
        nextChunkCounts
      );

      await this.executeWithBackoff(() => api.setCloudStorage(indexItems));

      const removeKeys = this.collectRecordCloudKeys(id, baseChunkCounts);
      for (let s = nextShardCount; s < prevShardCount; s++) {
        removeKeys.push(cloudIndexShardKey(s));
      }
      await this.executeWithBackoff(() => api.removeCloudStorage(removeKeys));

      this.indexCache = nextIndex;
      this.indexShardCount = nextShardCount;
      this.detailChunkCounts = nextChunkCounts;
      this.detailCache.delete(id);
      this.lastSyncedAt = Date.now();
      this.updateStatus('synced', '已从哔哩哔哩云存档删除');
      return { deletedFromCloud: true, status: 'synced' };
    } catch (error: unknown) {
      const failedStatus = this.handleCloudError(error, '删除云端棋谱');
      return { deletedFromCloud: false, status: failedStatus };
    }
  }

  /**
   * 收藏或取消收藏指定棋谱（同步更新云端索引；收藏后超出数量上限也不会被自动淘汰）
   */
  async setRecordFavorite(
    id: string,
    favorite: boolean
  ): Promise<{ updated: boolean; favorite: boolean; status: CloudSyncStatus }> {
    const { env, api } = this.resolveEnv();
    if (env === 'unavailable' || !api) {
      this.updateStatus('unavailable', '请在哔哩哔哩 Toy 中游玩以使用云存档');
      return { updated: false, favorite: false, status: 'unavailable' };
    }
    if (env === 'toy_preview') {
      this.updateStatus('preview_readonly', '预览模式不支持修改云存档');
      return { updated: false, favorite: false, status: 'preview_readonly' };
    }

    this.updateStatus('syncing', favorite ? '正在收藏棋谱至云存档…' : '正在取消收藏…');
    try {
      let baseIndex = this.indexCache;
      let prevShardCount = this.indexShardCount;
      let baseChunkCounts = this.detailChunkCounts;
      if (!this.hasLoadedCloud) {
        const fetched = await this.fetchCloudIndex(api);
        baseIndex = fetched.summaries;
        prevShardCount = fetched.shardCount;
        baseChunkCounts = fetched.chunkCounts;
        this.hasLoadedCloud = true;
      }

      const target = baseIndex.find((item) => item.id === id);
      if (!target) {
        this.updateStatus('synced', '已连接哔哩哔哩云存档');
        return { updated: false, favorite: false, status: 'synced' };
      }

      const nextIndex = baseIndex.map((item) => {
        if (item.id !== id) return item;
        const updatedItem: GameRecordSummary = { ...item };
        if (favorite) {
          updatedItem.favorite = true;
        } else {
          delete updatedItem.favorite;
        }
        return toGameRecordSummary(updatedItem);
      });

      const { items: indexItems, shardCount: nextShardCount } = serializeCloudIndexShards(
        nextIndex,
        baseChunkCounts
      );

      await this.executeWithBackoff(() => api.setCloudStorage(indexItems));

      this.indexCache = nextIndex;
      this.indexShardCount = nextShardCount;
      const cachedDetail = this.detailCache.get(id);
      if (cachedDetail) {
        if (favorite) {
          cachedDetail.favorite = true;
        } else {
          delete cachedDetail.favorite;
        }
      }
      this.lastSyncedAt = Date.now();
      this.updateStatus('synced', favorite ? '已收藏该局棋谱' : '已取消收藏');

      if (nextShardCount < prevShardCount) {
        const removeKeys: string[] = [];
        for (let s = nextShardCount; s < prevShardCount; s++) {
          removeKeys.push(cloudIndexShardKey(s));
        }
        this.scheduleEvictedCloudCleanup(api, removeKeys);
      }

      return { updated: true, favorite, status: 'synced' };
    } catch (error: unknown) {
      const failedStatus = this.handleCloudError(error, favorite ? '收藏棋谱' : '取消收藏');
      return { updated: false, favorite: false, status: failedStatus };
    }
  }

  /**
   * 获取云存档中已记录的「已看过更新提示版本号」
   */
  getSeenUpdateNoticeVersion(): string | null {
    return this.seenUpdateNoticeVersion;
  }

  hasLoadedUpdateNoticeFromCloud(): boolean {
    return this.hasLoadedUpdateNotice;
  }

  /**
   * 将已看过的更新提示版本号写入 B站云存储（仅正式 Toy 环境执行，每个版本最多写一次，不打扰云存档主状态）
   */
  async markUpdateNoticeSeenInCloud(version: string): Promise<boolean> {
    if (!version) return false;
    if (this.seenUpdateNoticeVersion === version) {
      return true;
    }

    const { env, api } = this.resolveEnv();
    if (env !== 'toy' || !api) {
      return false;
    }

    const inflight = this.updateNoticeSaveInFlight.get(version);
    if (inflight) {
      return inflight;
    }

    const task = this.executeWithBackoff(() =>
      api.setCloudStorage({ [CLOUD_UPDATE_NOTICE_KEY]: version })
    )
      .then(() => {
        this.seenUpdateNoticeVersion = version;
        this.hasLoadedUpdateNotice = true;
        return true;
      })
      .catch(() => false)
      .finally(() => {
        this.updateNoticeSaveInFlight.delete(version);
      });

    this.updateNoticeSaveInFlight.set(version, task);
    return task;
  }

  /**
   * 用户手动点击刷新云存档列表
   */
  async refreshFromCloud(): Promise<GameRecordSummary[]> {
    return this.loadIndex({ forceCloud: true });
  }
}

export const gameRecordRepo = new GameRecordRepository();
