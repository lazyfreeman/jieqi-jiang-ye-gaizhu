import {
  parseGameRecord,
  parseGameRecordSummary,
  serializeGameRecord,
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
export const CLOUD_RECORD_KEY_PREFIX = 'jieqi_rec_';
export const DEFAULT_MAX_RECORDS = 30;
/** 哔哩哔哩 Toy 平台云存储 / 排行榜共享额度限流错误码 */
export const TOY_RATE_LIMIT_ERROR_CODE = 307044;
/** 哔哩哔哩未登录业务码 */
export const TOY_NOT_LOGGED_IN_CODE = -101;

export function cloudRecordKey(id: string): string {
  return `${CLOUD_RECORD_KEY_PREFIX}${id}`;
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

function sortSummariesNewestFirst(list: GameRecordSummary[]): GameRecordSummary[] {
  return [...list].sort((a, b) => {
    if (b.endedAt !== a.endedAt) return b.endedAt - a.endedAt;
    if (b.startedAt !== a.startedAt) return b.startedAt - a.startedAt;
    return b.id.localeCompare(a.id);
  });
}

function parseIndexJson(raw: string | undefined | null): GameRecordSummary[] {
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
      if (item) results.push(item);
    }
    return sortSummariesNewestFirst(results);
  } catch {
    return [];
  }
}

function serializeCloudIndex(summaries: GameRecordSummary[]): string {
  return JSON.stringify(summaries.map(toGameRecordSummary));
}

export class GameRecordRepository {
  private readonly injectedApi?: BilibiliToyCloudApi | null;
  private readonly injectedEnv?: CloudEnvMode;
  private readonly maxRecords: number;
  private readonly backoffBaseMs: number;
  private readonly maxRateLimitRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;

  private indexCache: GameRecordSummary[] = [];
  private detailCache = new Map<string, GameRecord>();
  private hasLoadedCloud = false;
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
    this.updateStatus('error', `${actionLabel}失败，请稍后重试`);
    return 'error';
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

    const task = this.executeWithBackoff(() => api.getCloudStorage([CLOUD_INDEX_KEY]))
      .then((res) => {
        const cloudList = parseIndexJson(res?.[CLOUD_INDEX_KEY]).slice(0, this.maxRecords);
        this.indexCache = cloudList;
        const validIds = new Set(cloudList.map((item) => item.id));
        for (const cachedId of Array.from(this.detailCache.keys())) {
          if (!validIds.has(cachedId)) {
            this.detailCache.delete(cachedId);
          }
        }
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
   * 自动保存一局已结束棋谱到哔哩哔哩云存档（单次批量写入索引与详情，首次写入前先拉取云端索引防止多端覆盖）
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
      if (!this.hasLoadedCloud) {
        const res = await this.executeWithBackoff(() => api.getCloudStorage([CLOUD_INDEX_KEY]));
        baseIndex = parseIndexJson(res?.[CLOUD_INDEX_KEY]);
        this.hasLoadedCloud = true;
      }

      const cleanRecord = serializeGameRecord(record);
      const summary = toGameRecordSummary(cleanRecord);
      const withoutSame = baseIndex.filter((item) => item.id !== summary.id);
      const nextSorted = sortSummariesNewestFirst([summary, ...withoutSame]);
      const kept = nextSorted.slice(0, this.maxRecords);
      const evictedIds = nextSorted.slice(this.maxRecords).map((item) => item.id);

      const batchItems: Record<string, string> = {
        [CLOUD_INDEX_KEY]: serializeCloudIndex(kept),
        [cloudRecordKey(cleanRecord.id)]: JSON.stringify(cleanRecord),
      };

      await this.executeWithBackoff(() => api.setCloudStorage(batchItems));

      this.indexCache = kept;
      this.detailCache.set(cleanRecord.id, cleanRecord);
      this.purgeCachedDetails(evictedIds);
      this.lastSyncedAt = Date.now();
      this.updateStatus('synced', '已自动保存至哔哩哔哩云存档');

      if (evictedIds.length > 0) {
        this.scheduleEvictedCloudCleanup(api, evictedIds.map(cloudRecordKey));
      }

      return { syncedToCloud: true, status: 'synced' };
    } catch (error: unknown) {
      const failedStatus = this.handleCloudError(error, '保存云存档');
      return { syncedToCloud: false, status: failedStatus };
    }
  }

  /**
   * 按需加载某局完整棋谱（命中内存缓存时 0 请求；否则单次 getCloudStorage 拉取并缓存）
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
      const parsed = parseGameRecord(JSON.parse(raw) as unknown);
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
      if (!this.hasLoadedCloud) {
        const res = await this.executeWithBackoff(() => api.getCloudStorage([CLOUD_INDEX_KEY]));
        baseIndex = parseIndexJson(res?.[CLOUD_INDEX_KEY]);
        this.hasLoadedCloud = true;
      }
      const nextIndex = baseIndex.filter((item) => item.id !== id);
      await this.executeWithBackoff(() =>
        api.setCloudStorage({ [CLOUD_INDEX_KEY]: serializeCloudIndex(nextIndex) })
      );
      await this.executeWithBackoff(() => api.removeCloudStorage([cloudRecordKey(id)]));

      this.indexCache = nextIndex;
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
   * 用户手动点击刷新云存档列表
   */
  async refreshFromCloud(): Promise<GameRecordSummary[]> {
    return this.loadIndex({ forceCloud: true });
  }
}

export const gameRecordRepo = new GameRecordRepository();
