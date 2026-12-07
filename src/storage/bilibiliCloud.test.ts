import { describe, expect, it, vi } from 'vitest';
import { applyMove, createInitialStateFromSeed, getAllLegalMoves } from '../engine/rules';
import {
  CLOUD_INDEX_KEY,
  GameRecordRepository,
  TOY_NOT_LOGGED_IN_CODE,
  TOY_RATE_LIMIT_ERROR_CODE,
  cloudRecordKey,
  isNotLoggedInError,
  isRateLimitError,
  type BilibiliToyCloudApi,
} from './bilibiliCloud';
import { createGameRecord, type GameRecord } from './gameRecord';

function createMockToyCloud() {
  const store = new Map<string, string>();
  const getCalls: string[][] = [];
  const setCalls: Record<string, string>[] = [];
  const removeCalls: string[][] = [];

  const api: BilibiliToyCloudApi = {
    getCloudStorage: vi.fn(async (keys: string[] = []) => {
      getCalls.push([...keys]);
      const result: Record<string, string> = {};
      const targetKeys = keys.length > 0 ? keys : Array.from(store.keys());
      for (const k of targetKeys) {
        if (store.has(k)) {
          result[k] = store.get(k)!;
        }
      }
      return result;
    }),
    setCloudStorage: vi.fn(async (items: Record<string, string>) => {
      setCalls.push({ ...items });
      for (const [k, v] of Object.entries(items)) {
        store.set(k, v);
      }
    }),
    removeCloudStorage: vi.fn(async (keys: string[]) => {
      removeCalls.push([...keys]);
      for (const k of keys) {
        store.delete(k);
      }
    }),
  };

  return { store, api, getCalls, setCalls, removeCalls };
}

function makeSampleRecord(id: string, endedAt: number, seed = 100): GameRecord {
  const initial = createInitialStateFromSeed(seed, 'mixed');
  const legal = getAllLegalMoves(initial, 'red');
  const next = applyMove(initial, legal[0].from, legal[0].to);
  return createGameRecord(initial, next, {
    id,
    mode: 'pve',
    difficulty: 'medium',
    humanSide: 'red',
    startedAt: endedAt - 5000,
    endedAt,
  });
}

describe('哔哩哔哩云存档棋谱仓库 (bilibiliCloud)', () => {
  it('正确识别 307044 限流错误与 -101 未登录错误', () => {
    expect(isRateLimitError({ type: 'http_error', code: TOY_RATE_LIMIT_ERROR_CODE })).toBe(true);
    expect(isRateLimitError({ type: 'http_error', code: '307044' })).toBe(true);
    expect(isRateLimitError({ type: 'http_error', code: 500 })).toBe(false);

    expect(isNotLoggedInError({ type: 'not_logged_in', code: TOY_NOT_LOGGED_IN_CODE })).toBe(true);
    expect(isNotLoggedInError({ code: -101 })).toBe(true);
    expect(isNotLoggedInError({ type: 'timeout' })).toBe(false);
  });

  it('在 B站 Toy 环境下保存棋谱会以单次批量 setCloudStorage 写入索引与详情', async () => {
    const cloud = createMockToyCloud();
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });

    await repo.loadIndex();
    expect(cloud.getCalls).toEqual([[CLOUD_INDEX_KEY]]);

    const rec = makeSampleRecord('rec_1', 1_700_000_001_000);
    const res = await repo.saveRecord(rec);
    expect(res).toEqual({ syncedToCloud: true, status: 'synced' });

    expect(cloud.setCalls).toHaveLength(1);
    expect(Object.keys(cloud.setCalls[0]).sort()).toEqual(
      [CLOUD_INDEX_KEY, cloudRecordKey('rec_1')].sort()
    );

    const summaries = repo.getCachedSummaries();
    expect(summaries).toHaveLength(1);
    expect(summaries[0].id).toBe('rec_1');
  });

  it('跨设备场景：新设备可从 B站云存档拉取列表并按需加载棋谱详情，二次读取命中内存缓存', async () => {
    const cloud = createMockToyCloud();
    const deviceA = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await deviceA.loadIndex();
    const rec = makeSampleRecord('rec_cross', 1_700_000_010_000, 42);
    await deviceA.saveRecord(rec);

    const deviceB = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    const listB = await deviceB.loadIndex();
    expect(listB).toHaveLength(1);
    expect(listB[0].id).toBe('rec_cross');

    const getCountBeforeDetail = cloud.getCalls.length;
    const detail1 = await deviceB.loadRecordDetail('rec_cross');
    expect(detail1).not.toBeNull();
    expect(detail1!.init).toBe(rec.init);
    expect(detail1!.mv).toBe(rec.mv);
    expect(cloud.getCalls.length).toBe(getCountBeforeDetail + 1);

    // 再次读取命中内存缓存，不再请求云端
    const detail2 = await deviceB.loadRecordDetail('rec_cross');
    expect(detail2?.id).toBe('rec_cross');
    expect(cloud.getCalls.length).toBe(getCountBeforeDetail + 1);
  });

  it('多端防覆盖：新设备在未拉取索引前直接保存新局，会先合并云端已有棋谱而非覆写', async () => {
    const cloud = createMockToyCloud();
    const deviceA = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await deviceA.loadIndex();
    await deviceA.saveRecord(makeSampleRecord('rec_a', 1_700_000_001_000, 1));

    const deviceB = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await deviceB.saveRecord(makeSampleRecord('rec_b', 1_700_000_002_000, 2));

    expect(deviceB.getCachedSummaries().map((s) => s.id)).toEqual(['rec_b', 'rec_a']);
  });

  it('超过上限时自动淘汰最旧棋谱并调用 removeCloudStorage 清理旧云端键', async () => {
    const cloud = createMockToyCloud();
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      maxRecords: 2,
      sleep: async () => {},
    });
    await repo.loadIndex();

    await repo.saveRecord(makeSampleRecord('rec_old', 1_700_000_001_000, 1));
    await repo.saveRecord(makeSampleRecord('rec_mid', 1_700_000_002_000, 2));
    await repo.saveRecord(makeSampleRecord('rec_new', 1_700_000_003_000, 3));

    await Promise.resolve();

    expect(repo.getCachedSummaries().map((s) => s.id)).toEqual(['rec_new', 'rec_mid']);
    expect(cloud.removeCalls).toContainEqual([cloudRecordKey('rec_old')]);
    expect(cloud.store.has(cloudRecordKey('rec_old'))).toBe(false);
  });

  it('遇到 307044 限流错误时采用指数退避重试，成功后正常同步', async () => {
    const delays: number[] = [];
    let attempt = 0;
    const cloud = createMockToyCloud();
    const origSet = cloud.api.setCloudStorage;
    cloud.api.setCloudStorage = vi.fn(async (items: Record<string, string>) => {
      attempt++;
      if (attempt <= 2) {
        throw { type: 'http_error', code: TOY_RATE_LIMIT_ERROR_CODE, message: '请求过于频繁' };
      }
      return origSet(items);
    });

    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      backoffBaseMs: 100,
      maxRateLimitRetries: 2,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    await repo.loadIndex();

    const res = await repo.saveRecord(makeSampleRecord('rec_retry', 1_700_000_005_000));
    expect(res.syncedToCloud).toBe(true);
    expect(attempt).toBe(3);
    expect(delays).toEqual([100, 200]);
  });

  it('未登录 B站 (-101) 时快速返回未登录状态且不触发重试', async () => {
    const delays: number[] = [];
    const cloud = createMockToyCloud();
    cloud.api.getCloudStorage = vi.fn(async () => {
      throw { type: 'not_logged_in', code: TOY_NOT_LOGGED_IN_CODE };
    });

    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      backoffBaseMs: 100,
      sleep: async (ms) => {
        delays.push(ms);
      },
    });

    const res = await repo.saveRecord(makeSampleRecord('rec_guest', 1_700_000_006_000));
    expect(res).toEqual({ syncedToCloud: false, status: 'not_logged_in' });
    expect(delays).toEqual([]);
    expect(repo.getCachedSummaries()).toHaveLength(0);
  });

  it('预览模式允许读取云存档，不执行写入且返回只读状态', async () => {
    const cloud = createMockToyCloud();
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy_preview',
      sleep: async () => {},
    });

    await repo.loadIndex();
    expect(cloud.getCalls).toHaveLength(1);

    const res = await repo.saveRecord(makeSampleRecord('rec_preview', 1_700_000_007_000));
    expect(res).toEqual({ syncedToCloud: false, status: 'preview_readonly' });
    expect(cloud.setCalls).toHaveLength(0);
  });

  it('非 B站 Toy 环境返回 unavailable 且不抛异常', async () => {
    const repo = new GameRecordRepository({
      toyApi: null,
      envMode: 'unavailable',
    });

    expect(await repo.loadIndex()).toEqual([]);
    expect(await repo.saveRecord(makeSampleRecord('rec_unavail', 1_700_000_008_000))).toEqual({
      syncedToCloud: false,
      status: 'unavailable',
    });
    expect(await repo.deleteRecord('rec_unavail')).toEqual({
      deletedFromCloud: false,
      status: 'unavailable',
    });
  });

  it('删除棋谱会同步更新云端索引并移除对应详情键，手动刷新可拉取最新列表', async () => {
    const cloud = createMockToyCloud();
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await repo.loadIndex();
    await repo.saveRecord(makeSampleRecord('rec_del', 1_700_000_009_000));
    expect(cloud.store.has(cloudRecordKey('rec_del'))).toBe(true);

    const delRes = await repo.deleteRecord('rec_del');
    expect(delRes).toEqual({ deletedFromCloud: true, status: 'synced' });
    expect(repo.getCachedSummaries()).toHaveLength(0);
    expect(cloud.store.has(cloudRecordKey('rec_del'))).toBe(false);

    const refreshed = await repo.refreshFromCloud();
    expect(refreshed).toEqual([]);
  });
});
