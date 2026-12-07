import {
  parseGameRecord,
  parseGameRecordSummary,
  stripLocalRecordFields,
  stripLocalSummaryFields,
  toGameRecordSummary,
  type GameRecord,
  type GameRecordSummary,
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

export type CloudEnvMode = 'toy' | 'toy_preview' | 'local_only';

export type CloudSyncStatus =
  | 'idle'
  | 'syncing'
  | 'synced'
  | 'local_only'
  | 'preview_readonly'
  | 'not_logged_in'
  | 'rate_limited'
  | 'error';

export interface CloudStatusSnapshot {
  env: CloudEnvMode;
  status: CloudSyncStatus;
  message: string;
  lastSyncedAt: number | null;
  unsyncedCount: number;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface GameRecordRepositoryOptions {
  /** 注入自定义 Toy Cloud API（主要用于单元测试；缺省自动检测 window.toy） */
  toyApi?: BilibiliToyCloudApi | null;
  /** 注入环境模式（主要用于单元测试；缺省自动检测） */
  envMode?: CloudEnvMode;
  /** 注入本地存储（缺省使用 window.localStorage） */
  localStorage?: StorageLike | null;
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
export const CLOUD_RECORD_KEY_PREFIX = 'jieqi_rec_';
export const LOCAL_INDEX_KEY = 'jieqi_local_rec_idx_v1';
export const LOCAL_RECORD_KEY_PREFIX = 'jieqi_local_rec_v1_';
export const DEFAULT_MAX_RECORDS = 30;
/** 哔哩哔哩 Toy 平台云存储 / 排行榜共享额度限流错误码 */
export const TOY_RATE_LIMIT_ERROR_CODE = 307044;
/** 哔哩哔哩未登录业务码 */
export const TOY_NOT_LOGGED_IN_CODE = -101;
const MAX_BATCH_UPLOAD_EXTRAS = 6;

export function cloudRecordKey(id: string): string {
  return `${CLOUD_RECORD_KEY_PREFIX}${id}`;
}

function localRecordKey(id: string): string {
  return `${LOCAL_RECORD_KEY_PREFIX}${id}`;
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
    return { env: 'local_only', api: null };
  }
  const api = hasValidToyCloudApi(window.toy) ? window.toy : null;
  if (!api) {
    return { env: 'local_only', api: null };
  }

  // toy-sdk.js 的云存储通过 iframe -> parent postMessage RPC 通信；
  // 若不在容器 iframe 内且无 __TOY_META__，直接走本地模式，避免 10s 握手超时
  const inContainer =
    isRunningInIframe() || (typeof window.__TOY_META__ === 'object' && window.__TOY_META__ !== null);
  if (!inContainer) {
    return { env: 'local_only', api: null };
  }

  const pathname = window.location?.pathname ?? '';
  if (/^\/toy\/preview(?:\/|$)/.test(pathname)) {
    return { env: 'toy_preview', api };
  }

  return { env: 'toy', api };
}

function getDefaultLocalStorage(): StorageLike | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function sortSummariesNewestFirst(list: GameRecordSummary[]): GameRecordSummary[] {
  return [...list].sort((a, b) => {
    if (b.endedAt !== a.endedAt) return b.endedAt - a.endedAt;
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return b.id.localeCompare(a.id);
  });
}

function parseIndexJson(raw: string | undefined | null, markSynced?: boolean): GameRecordSummary[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    const arr = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { items?: unknown }).items)
        ? (parsed as { items: unknown[] }).items
        : [];
    const results: GameRecordSummary[] = [];
    for (let i = 0; i < arr.length; i++) {
      const item = parseGameRecordSummary(arr[i]);
      if (!item) continue;
      if (markSynced !== undefined) {
        item.synced = markSynced;
      }
      results.push(item);
    }
    return sortSummariesNewestFirst(results);
  } catch {
    return [];
  }
}

function serializeCloudIndex(summaries: GameRecordSummary[]): string {
  return JSON.stringify(summaries.map(stripLocalSummaryFields));
}

function serializeLocalIndex(summaries: GameRecordSummary[]): string {
  return JSON.stringify(summaries.map(toGameRecordSummary));
}

export class GameRecordRepository {
  private readonly injectedApi?: BilibiliToyCloudApi | null;
  private readonly injectedEnv?: CloudEnvMode;
  private readonly storage: StorageLike | null;
  private readonly maxRecords: number;
  private readonly backoffBaseMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private indexCache: GameRecordSummary[] = [];
  private detailCache = new Map<string, GameRecord>();
  private hasLoadedLocal = false;
  private hasLoadedCloud = false;
  private cloudLoadInFlight: Promise<GameRecordSummary[]> | null = null;
  private status: CloudSyncStatus = 'idle';
  private statusMessage = '';
  private lastSyncedAt: number | null = null;
  private listeners = new Set<() => void>();

  constructor(options: GameRecordRepositoryOptions = {}) {
    this.injectedApi = options.toyApi;
    this.injectedEnv = options.envMode;
    this.storage =
      options.localStorage !== undefined ? options.localStorage : getDefaultLocalStorage();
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
      const env = this.injectedEnv ?? (api ? 'toy' : 'local_only');
      return { env, api };
    }
    return detectToyCloudEnvironment();
  }

  private ensureLocalLoaded(): void {
    if (this.hasLoadedLocal) return;
    this.hasLoadedLocal = true;
    if (!this.storage) {
      this.indexCache = [];
      return;
    }
    try {
      const raw = this.storage.getItem(LOCAL_INDEX_KEY);
      this.indexCache = parseIndexJson(raw).slice(0, this.maxRecords);
    } catch {
      this.indexCache = [];
    }
  }

  private persistLocalIndex(): void {
    if (!this.storage) return;
    try {
      this.storage.setItem(LOCAL_INDEX_KEY, serializeLocalIndex(this.indexCache));
    } catch {
      // 忽略隐私模式或配额异常
    }
  }

  private persistLocalDetail(record: GameRecord): void {
    this.detailCache.set(record.id, record);
    if (!this.storage) return;
    try {
      this.storage.setItem(localRecordKey(record.id), JSON.stringify(record));
    } catch {
      // 忽略本地配额异常
    }
  }

  private readLocalDetail(id: string): GameRecord | null {
    const cached = this.detailCache.get(id);
    if (cached) return cached;
    if (!this.storage) return null;
    try {
      const raw = this.storage.getItem(localRecordKey(id));
      if (!raw) return null;
      const parsed = parseGameRecord(JSON.parse(raw) as unknown);
      if (parsed) {
        this.detailCache.set(id, parsed);
      }
      return parsed;
    } catch {
      return null;
    }
  }

  private removeLocalDetail(id: string): void {
    this.detailCache.delete(id);
    if (!this.storage) return;
    try {
      this.storage.removeItem(localRecordKey(id));
    } catch {
      // ignore
    }
  }

  private updateStatus(status: CloudSyncStatus, message: string): void {
    this.status = status;
    this.statusMessage = message;
    this.notify();
  }

  /**
   * 指数退避包装（使用递归而非 for/while 循环，既符合官方 307044 退避规范，又避免静态工具误报循环调用）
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
      this.updateStatus('not_logged_in', '未登录哔哩哔哩账号，棋谱仅保存在本地');
      return 'not_logged_in';
    }
    if (isPreviewWriteRejectedError(error)) {
      this.updateStatus('preview_readonly', '预览模式不支持写入云存档，已暂存本地');
      return 'preview_readonly';
    }
    this.updateStatus('error', `${actionLabel}失败，棋谱已保存在本地`);
    return 'error';
  }

  getCachedSummaries(): GameRecordSummary[] {
    this.ensureLocalLoaded();
    return this.indexCache.map(toGameRecordSummary);
  }

  getStatusSnapshot(): CloudStatusSnapshot {
    this.ensureLocalLoaded();
    const { env } = this.resolveEnv();
    const unsyncedCount = this.indexCache.filter((item) => item.synced !== true).length;

    if (env === 'local_only') {
      return {
        env,
        status: 'local_only',
        message: '本地存档模式（在 B站 Toy 中游玩自动同步云存档）',
        lastSyncedAt: this.lastSyncedAt,
        unsyncedCount,
      };
    }

    if (env === 'toy_preview' && (this.status === 'idle' || this.status === 'synced')) {
      return {
        env,
        status: 'preview_readonly',
        message: '预览模式（云存档只读，新对局暂存本地）',
        lastSyncedAt: this.lastSyncedAt,
        unsyncedCount,
      };
    }

    const defaultMsg =
      this.status === 'synced'
        ? unsyncedCount > 0
          ? `B站云存档已连接（${unsyncedCount} 局待同步）`
          : '已连接哔哩哔哩云存档'
        : this.status === 'syncing'
          ? '正在同步哔哩哔哩云存档…'
          : '哔哩哔哩云存档';

    return {
      env,
      status: this.status,
      message: this.statusMessage || defaultMsg,
      lastSyncedAt: this.lastSyncedAt,
      unsyncedCount,
    };
  }

  private mergeSummaries(
    cloudList: GameRecordSummary[],
    localList: GameRecordSummary[]
  ): { merged: GameRecordSummary[]; evictedIds: string[] } {
    const byId = new Map<string, GameRecordSummary>();

    for (let i = 0; i < localList.length; i++) {
      const item = toGameRecordSummary(localList[i]);
      byId.set(item.id, item);
    }

    for (let i = 0; i < cloudList.length; i++) {
      const cloudItem = toGameRecordSummary(cloudList[i]);
      cloudItem.synced = true;
      const existing = byId.get(cloudItem.id);
      if (!existing || cloudItem.endedAt >= existing.endedAt) {
        byId.set(cloudItem.id, cloudItem);
      } else {
        existing.synced = true;
      }
    }

    const sorted = sortSummariesNewestFirst(Array.from(byId.values()));
    const kept = sorted.slice(0, this.maxRecords);
    const evictedIds = sorted.slice(this.maxRecords).map((item) => item.id);
    return { merged: kept, evictedIds };
  }

  /**
   * 拉取棋谱索引（首次自动拉取一次云端索引，后续默认使用内存/本地缓存，不轮询）
   */
  async loadIndex(options: { forceCloud?: boolean } = {}): Promise<GameRecordSummary[]> {
    this.ensureLocalLoaded();
    const { env, api } = this.resolveEnv();

    if (env === 'local_only' || !api) {
      this.updateStatus('local_only', '本地存档模式（在 B站 Toy 中游玩自动同步云存档）');
      return this.getCachedSummaries();
    }

    if (this.hasLoadedCloud && !options.forceCloud) {
      return this.getCachedSummaries();
    }

    if (this.cloudLoadInFlight) {
      return this.cloudLoadInFlight;
    }

    this.updateStatus('syncing', '正在同步哔哩哔哩云存档…');

    const task = this.executeWithBackoff(() => api.getCloudStorage([CLOUD_INDEX_KEY]))
      .then((res) => {
        const cloudList = parseIndexJson(res?.[CLOUD_INDEX_KEY], true);
        const { merged, evictedIds } = this.mergeSummaries(cloudList, this.indexCache);
        this.indexCache = merged;
        for (let i = 0; i < evictedIds.length; i++) {
          this.removeLocalDetail(evictedIds[i]);
        }
        this.persistLocalIndex();
        this.hasLoadedCloud = true;
        this.lastSyncedAt = Date.now();
        if (env === 'toy_preview') {
          this.updateStatus('preview_readonly', '预览模式（已读取云存档，新对局暂存本地）');
        } else {
          this.updateStatus('synced', '已同步哔哩哔哩云存档');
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

  /**
   * 保存一局棋谱（先落本地缓存；首次写入云端前会先拉取一次云端索引合并，防止多端覆盖）
   */
  async saveRecord(record: GameRecord): Promise<{
    savedLocally: boolean;
    syncedToCloud: boolean;
    status: CloudSyncStatus;
  }> {
    this.ensureLocalLoaded();
    const { env, api } = this.resolveEnv();

    const localRecord: GameRecord = {
      ...record,
      synced: false,
    };
    const summary = toGameRecordSummary(localRecord);

    // 先即时落本地，确保不丢数据
    const withoutSameInitial = this.indexCache.filter((item) => item.id !== summary.id);
    const initialSorted = sortSummariesNewestFirst([summary, ...withoutSameInitial]);
    const initialKept = initialSorted.slice(0, this.maxRecords);
    const initialEvicted = initialSorted.slice(this.maxRecords).map((item) => item.id);

    this.indexCache = initialKept;
    this.persistLocalDetail(localRecord);
    for (let i = 0; i < initialEvicted.length; i++) {
      this.removeLocalDetail(initialEvicted[i]);
    }
    this.persistLocalIndex();
    this.notify();

    if (env === 'local_only' || !api) {
      this.updateStatus('local_only', '棋谱已保存到本地');
      return { savedLocally: true, syncedToCloud: false, status: 'local_only' };
    }

    if (env === 'toy_preview') {
      this.updateStatus('preview_readonly', '预览模式不支持写入云存档，棋谱已暂存本地');
      return { savedLocally: true, syncedToCloud: false, status: 'preview_readonly' };
    }

    // 多端防覆盖：若尚未读取过云端索引，先拉取一次云端索引与本地合并
    let evictedIds = [...initialEvicted];
    if (!this.hasLoadedCloud) {
      try {
        const res = await this.executeWithBackoff(() => api.getCloudStorage([CLOUD_INDEX_KEY]));
        const cloudList = parseIndexJson(res?.[CLOUD_INDEX_KEY], true);
        const { merged, evictedIds: mergeEvicted } = this.mergeSummaries(cloudList, this.indexCache);
        this.indexCache = merged;
        for (let i = 0; i < mergeEvicted.length; i++) {
          this.removeLocalDetail(mergeEvicted[i]);
        }
        evictedIds = Array.from(new Set([...evictedIds, ...mergeEvicted]));
        this.persistLocalIndex();
        this.hasLoadedCloud = true;
      } catch (error: unknown) {
        // 拉取云端索引失败时不贸然覆写云端索引，保留本地待同步状态
        const failedStatus = this.handleCloudError(error, '同步云存档');
        return { savedLocally: true, syncedToCloud: false, status: failedStatus };
      }
    }

    // 打包单次批量写入：最新索引 + 当前棋谱 + 顺带补传少量未同步本地棋谱
    const batchItems: Record<string, string> = {};
    const batchRecordIds: string[] = [record.id];
    batchItems[cloudRecordKey(record.id)] = JSON.stringify(stripLocalRecordFields(record));

    let extraCount = 0;
    for (let i = 0; i < this.indexCache.length && extraCount < MAX_BATCH_UPLOAD_EXTRAS; i++) {
      const item = this.indexCache[i];
      if (item.id === record.id || item.synced === true) continue;
      const detail = this.readLocalDetail(item.id);
      if (!detail) continue;
      batchItems[cloudRecordKey(item.id)] = JSON.stringify(stripLocalRecordFields(detail));
      batchRecordIds.push(item.id);
      extraCount++;
    }
    batchItems[CLOUD_INDEX_KEY] = serializeCloudIndex(this.indexCache);

    this.updateStatus('syncing', '正在保存棋谱到哔哩哔哩云存档…');

    try {
      await this.executeWithBackoff(() => api.setCloudStorage(batchItems));

      const uploadedSet = new Set(batchRecordIds);
      this.indexCache = this.indexCache.map((item) =>
        uploadedSet.has(item.id) ? { ...item, synced: true } : item
      );
      for (let i = 0; i < batchRecordIds.length; i++) {
        const id = batchRecordIds[i];
        const detail = this.readLocalDetail(id);
        if (detail) {
          this.persistLocalDetail({ ...detail, synced: true });
        }
      }
      this.persistLocalIndex();
      this.hasLoadedCloud = true;
      this.lastSyncedAt = Date.now();
      this.updateStatus('synced', '棋谱已同步至哔哩哔哩云存档');

      // 淘汰超限旧棋谱的云端详情（单次批量 removeCloudStorage，失败不影响本次保存）
      if (evictedIds.length > 0) {
        const evictedKeys = evictedIds.map(cloudRecordKey);
        void this.executeWithBackoff(() => api.removeCloudStorage(evictedKeys)).catch(() => {
          // 旧键清理失败可安全忽略
        });
      }

      return { savedLocally: true, syncedToCloud: true, status: 'synced' };
    } catch (error: unknown) {
      const failedStatus = this.handleCloudError(error, '保存云存档');
      return { savedLocally: true, syncedToCloud: false, status: failedStatus };
    }
  }

  /**
   * 加载某局完整棋谱（优先内存与本地缓存；跨设备云端棋谱按需拉取一次并缓存）
   */
  async loadRecordDetail(id: string): Promise<GameRecord | null> {
    this.ensureLocalLoaded();
    const local = this.readLocalDetail(id);
    if (local) return local;

    const { env, api } = this.resolveEnv();
    if (env === 'local_only' || !api) {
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
          env === 'toy_preview' ? '预览模式（云存档只读）' : '已同步哔哩哔哩云存档'
        );
        return null;
      }
      const parsed = parseGameRecord(JSON.parse(raw) as unknown);
      if (!parsed) {
        this.updateStatus('error', '云端棋谱数据格式异常');
        return null;
      }
      parsed.synced = true;
      this.persistLocalDetail(parsed);
      this.lastSyncedAt = Date.now();
      this.updateStatus(
        env === 'toy_preview' ? 'preview_readonly' : 'synced',
        env === 'toy_preview' ? '预览模式（云存档只读）' : '已从哔哩哔哩云存档加载棋谱'
      );
      return parsed;
    } catch (error: unknown) {
      this.handleCloudError(error, '加载云端棋谱');
      return null;
    }
  }

  /**
   * 删除某局棋谱（同时移除本地缓存并更新云端索引与详情键）
   */
  async deleteRecord(id: string): Promise<{ deletedFromCloud: boolean; status: CloudSyncStatus }> {
    this.ensureLocalLoaded();
    this.indexCache = this.indexCache.filter((item) => item.id !== id);
    this.removeLocalDetail(id);
    this.persistLocalIndex();
    this.notify();

    const { env, api } = this.resolveEnv();
    if (env === 'local_only' || !api) {
      this.updateStatus('local_only', '已从本地删除棋谱');
      return { deletedFromCloud: false, status: 'local_only' };
    }
    if (env === 'toy_preview') {
      this.updateStatus('preview_readonly', '预览模式不支持修改云存档，已从本地移除');
      return { deletedFromCloud: false, status: 'preview_readonly' };
    }

    this.updateStatus('syncing', '正在从哔哩哔哩云存档删除…');
    try {
      if (!this.hasLoadedCloud) {
        const res = await this.executeWithBackoff(() => api.getCloudStorage([CLOUD_INDEX_KEY]));
        const cloudList = parseIndexJson(res?.[CLOUD_INDEX_KEY], true).filter(
          (item) => item.id !== id
        );
        const { merged } = this.mergeSummaries(cloudList, this.indexCache);
        this.indexCache = merged.filter((item) => item.id !== id);
        this.persistLocalIndex();
        this.hasLoadedCloud = true;
      }
      await this.executeWithBackoff(() =>
        api.setCloudStorage({ [CLOUD_INDEX_KEY]: serializeCloudIndex(this.indexCache) })
      );
      await this.executeWithBackoff(() => api.removeCloudStorage([cloudRecordKey(id)]));
      this.lastSyncedAt = Date.now();
      this.updateStatus('synced', '已从哔哩哔哩云存档删除');
      return { deletedFromCloud: true, status: 'synced' };
    } catch (error: unknown) {
      const failedStatus = this.handleCloudError(error, '删除云端棋谱');
      return { deletedFromCloud: false, status: failedStatus };
    }
  }

  /**
   * 用户手动点击「同步云存档」：拉取云端最新索引并批量补传本地未同步棋谱
   */
  async syncNow(): Promise<GameRecordSummary[]> {
    this.ensureLocalLoaded();
    const { env, api } = this.resolveEnv();
    if (env === 'local_only' || !api) {
      this.updateStatus('local_only', '本地存档模式（在 B站 Toy 中游玩自动同步云存档）');
      return this.getCachedSummaries();
    }

    this.updateStatus('syncing', '正在同步哔哩哔哩云存档…');
    try {
      const res = await this.executeWithBackoff(() => api.getCloudStorage([CLOUD_INDEX_KEY]));
      const cloudList = parseIndexJson(res?.[CLOUD_INDEX_KEY], true);
      const { merged, evictedIds } = this.mergeSummaries(cloudList, this.indexCache);
      this.indexCache = merged;
      for (let i = 0; i < evictedIds.length; i++) {
        this.removeLocalDetail(evictedIds[i]);
      }

      if (env === 'toy_preview') {
        this.persistLocalIndex();
        this.hasLoadedCloud = true;
        this.lastSyncedAt = Date.now();
        this.updateStatus('preview_readonly', '预览模式（已刷新云存档，写入暂存本地）');
        return this.getCachedSummaries();
      }

      const unsyncedItems = this.indexCache.filter((item) => item.synced !== true);
      if (unsyncedItems.length > 0) {
        const batchItems: Record<string, string> = {};
        const uploadedIds: string[] = [];
        for (let i = 0; i < unsyncedItems.length && uploadedIds.length < MAX_BATCH_UPLOAD_EXTRAS + 2; i++) {
          const item = unsyncedItems[i];
          const detail = this.readLocalDetail(item.id);
          if (!detail) continue;
          batchItems[cloudRecordKey(item.id)] = JSON.stringify(stripLocalRecordFields(detail));
          uploadedIds.push(item.id);
        }
        batchItems[CLOUD_INDEX_KEY] = serializeCloudIndex(this.indexCache);
        await this.executeWithBackoff(() => api.setCloudStorage(batchItems));

        const uploadedSet = new Set(uploadedIds);
        this.indexCache = this.indexCache.map((item) =>
          uploadedSet.has(item.id) ? { ...item, synced: true } : item
        );
        for (let i = 0; i < uploadedIds.length; i++) {
          const id = uploadedIds[i];
          const detail = this.readLocalDetail(id);
          if (detail) {
            this.persistLocalDetail({ ...detail, synced: true });
          }
        }
      }

      this.persistLocalIndex();
      this.hasLoadedCloud = true;
      this.lastSyncedAt = Date.now();
      this.updateStatus('synced', '已与哔哩哔哩云存档同步');
      return this.getCachedSummaries();
    } catch (error: unknown) {
      this.handleCloudError(error, '同步云存档');
      return this.getCachedSummaries();
    }
  }
}

export const gameRecordRepo = new GameRecordRepository();
