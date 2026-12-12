import { describe, expect, it, vi } from 'vitest';
import { applyMove, createInitialStateFromSeed, getAllLegalMoves } from '../engine/rules';
import {
  CLOUD_INDEX_KEY,
  CLOUD_UPDATE_NOTICE_KEY,
  GameRecordRepository,
  MAX_CLOUD_KV_BYTES,
  TOY_NOT_LOGGED_IN_CODE,
  TOY_RATE_LIMIT_ERROR_CODE,
  cloudIndexShardKey,
  cloudKvByteLength,
  cloudRecordChunkKey,
  cloudRecordKey,
  fetchToyUserInfo,
  isNotLoggedInError,
  isRateLimitError,
  type BilibiliToyCloudApi,
} from './bilibiliCloud';
import { createGameRecord, toGameRecordSummary, type GameRecord } from './gameRecord';

function createMockToyCloud(options: { maxKvBytes?: number } = {}) {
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
      if (options.maxKvBytes !== undefined) {
        for (const [k, v] of Object.entries(items)) {
          const totalBytes = cloudKvByteLength(k, v);
          if (totalBytes > options.maxKvBytes) {
            throw {
              type: 'http_error',
              code: 307000,
              message: `KV item "${k}" exceeds ${options.maxKvBytes} bytes (got ${totalBytes})`,
            };
          }
        }
      }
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
    expect(cloud.getCalls).toEqual([[CLOUD_INDEX_KEY, CLOUD_UPDATE_NOTICE_KEY]]);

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

  it('严格 1KB (1024 字节) 单条 KV 上限下，连续保存 30+ 盘棋谱均成功并自动分片与淘汰', async () => {
    const cloud = createMockToyCloud({ maxKvBytes: 1024 });
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      maxRecords: 30,
      sleep: async () => {},
    });
    await repo.loadIndex();

    for (let i = 1; i <= 31; i++) {
      const rec = makeSampleRecord(`m8x9abc_${String(i).padStart(4, '0')}`, 1_765_000_000_000 + i * 60_000, i);
      rec.endKind = 'win_checkmate';
      rec.endReason = '绝杀';
      rec.winner = i % 2 === 0 ? 'black' : 'red';
      const res = await repo.saveRecord(rec);
      expect(res).toEqual({ syncedToCloud: true, status: 'synced' });
    }

    // 所有存储的键值对均严格 <= MAX_CLOUD_KV_BYTES
    for (const [k, v] of cloud.store.entries()) {
      expect(cloudKvByteLength(k, v)).toBeLessThanOrEqual(MAX_CLOUD_KV_BYTES);
    }

    // 30 盘应自动拆分为多个索引分片
    expect(cloud.store.has(cloudIndexShardKey(1))).toBe(true);
    expect(repo.getCachedSummaries()).toHaveLength(30);
    // 第 1 盘已被淘汰
    expect(repo.getCachedSummaries().some((s) => s.id === 'm8x9abc_0001')).toBe(false);

    // 跨设备读取应完整还原 30 盘（按最新排序）
    const deviceB = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      maxRecords: 30,
      sleep: async () => {},
    });
    const loaded = await deviceB.loadIndex();
    expect(loaded).toHaveLength(30);
    expect(loaded[0].id).toBe('m8x9abc_0031');
    expect(loaded[29].id).toBe('m8x9abc_0002');

    // 验证可正常读取最后一盘详情
    const detail = await deviceB.loadRecordDetail('m8x9abc_0002');
    expect(detail).not.toBeNull();
    expect(detail!.id).toBe('m8x9abc_0002');
    expect(detail!.endReason).toBe('绝杀');
  });

  it('严格 1KB 上限下，超长对局（260 步）自动分片存储、完整还原并在删除时清理全部分片', async () => {
    const cloud = createMockToyCloud({ maxKvBytes: 1024 });
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await repo.loadIndex();

    const longRec = makeSampleRecord('long_game_1', 1_765_100_000_000, 7);
    // 构造 260 步合法坐标串（1040 字节，远超单条 1KB 上限）
    longRec.mv = '0001'.repeat(260);
    longRec.moveCount = 260;
    longRec.winner = 'red';
    longRec.endKind = 'win_resign';
    longRec.endReason = '认输';
    longRec.resignedSide = 'black';

    const saveRes = await repo.saveRecord(longRec);
    expect(saveRes).toEqual({ syncedToCloud: true, status: 'synced' });
    expect(cloud.store.has(cloudRecordKey('long_game_1'))).toBe(true);
    expect(cloud.store.has(cloudRecordChunkKey('long_game_1', 1))).toBe(true);

    // 跨设备读取完整还原 260 步和 resignedSide
    const deviceB = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await deviceB.loadIndex();
    const loadedDetail = await deviceB.loadRecordDetail('long_game_1');
    expect(loadedDetail).not.toBeNull();
    expect(loadedDetail!.mv).toBe(longRec.mv);
    expect(loadedDetail!.init).toBe(longRec.init);
    expect(loadedDetail!.resignedSide).toBe('black');

    // 删除该局应一并清理全部分片键
    const delRes = await deviceB.deleteRecord('long_game_1');
    expect(delRes).toEqual({ deletedFromCloud: true, status: 'synced' });
    expect(cloud.store.has(cloudRecordKey('long_game_1'))).toBe(false);
    expect(cloud.store.has(cloudRecordChunkKey('long_game_1', 1))).toBe(false);
  });

  it('向后兼容：云端已有 4 盘旧版 v1 棋谱时，可正常读取复盘并在保存第 5 盘时平滑升级为紧凑格式', async () => {
    const cloud = createMockToyCloud({ maxKvBytes: 1024 });

    // 预置 4 盘旧版 v1 格式数据（恰好 < 1024 字节，第 5 盘旧格式会超限）
    const legacyRecords: GameRecord[] = [];
    for (let i = 1; i <= 4; i++) {
      const rec = makeSampleRecord(`legacy_${i}`, 1_765_200_000_000 + i * 1000, i);
      rec.winner = 'red';
      rec.endKind = 'win_checkmate';
      rec.endReason = '绝杀';
      legacyRecords.push(rec);
      cloud.store.set(cloudRecordKey(rec.id), JSON.stringify(rec));
    }
    const legacyIndexJson = JSON.stringify(legacyRecords.map(toGameRecordSummary));
    expect(cloudKvByteLength(CLOUD_INDEX_KEY, legacyIndexJson)).toBeLessThanOrEqual(1024);
    cloud.store.set(CLOUD_INDEX_KEY, legacyIndexJson);

    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });

    // 1. 正常读取旧版 4 盘索引
    const loadedList = await repo.loadIndex();
    expect(loadedList.map((s) => s.id)).toEqual(['legacy_4', 'legacy_3', 'legacy_2', 'legacy_1']);

    // 2. 正常加载旧版 v1 详情
    const legacyDetail = await repo.loadRecordDetail('legacy_2');
    expect(legacyDetail).not.toBeNull();
    expect(legacyDetail!.init).toBe(legacyRecords[1].init);
    expect(legacyDetail!.mv).toBe(legacyRecords[1].mv);

    // 3. 保存第 5 盘（在严格 1024 字节限制下成功升级并保留全部 5 盘）
    const fifth = makeSampleRecord('new_5', 1_765_200_010_000, 5);
    fifth.winner = 'black';
    fifth.endKind = 'win_capture_king';
    fifth.endReason = '吃帅';
    const saveRes = await repo.saveRecord(fifth);
    expect(saveRes).toEqual({ syncedToCloud: true, status: 'synced' });
    expect(repo.getCachedSummaries().map((s) => s.id)).toEqual([
      'new_5',
      'legacy_4',
      'legacy_3',
      'legacy_2',
      'legacy_1',
    ]);
  });

  it('收藏棋谱可同步云端并在跨设备读取中保留，超出数量上限时优先淘汰未收藏的旧棋谱', async () => {
    const cloud = createMockToyCloud({ maxKvBytes: 1024 });
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      maxRecords: 2,
      sleep: async () => {},
    });
    await repo.loadIndex();

    await repo.saveRecord(makeSampleRecord('rec_fav_old', 1_700_000_001_000, 1));
    await repo.saveRecord(makeSampleRecord('rec_normal_mid', 1_700_000_002_000, 2));

    // 收藏最旧的 rec_fav_old
    const favRes = await repo.setRecordFavorite('rec_fav_old', true);
    expect(favRes).toEqual({ updated: true, favorite: true, status: 'synced' });
    expect(repo.getCachedSummaries().find((s) => s.id === 'rec_fav_old')?.favorite).toBe(true);

    // 保存第 3 局：超出 maxRecords=2，应淘汰未收藏的 rec_normal_mid，而保留已收藏的 rec_fav_old
    await repo.saveRecord(makeSampleRecord('rec_new', 1_700_000_003_000, 3));
    await Promise.resolve();

    expect(repo.getCachedSummaries().map((s) => s.id)).toEqual(['rec_new', 'rec_fav_old']);
    expect(cloud.store.has(cloudRecordKey('rec_fav_old'))).toBe(true);
    expect(cloud.store.has(cloudRecordKey('rec_normal_mid'))).toBe(false);

    // 跨设备读取仍保留收藏状态
    const deviceB = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      maxRecords: 2,
      sleep: async () => {},
    });
    const listB = await deviceB.loadIndex();
    expect(listB.map((s) => ({ id: s.id, favorite: Boolean(s.favorite) }))).toEqual([
      { id: 'rec_new', favorite: false },
      { id: 'rec_fav_old', favorite: true },
    ]);

    // 取消收藏后，下次超出上限即可正常淘汰
    const unfavRes = await deviceB.setRecordFavorite('rec_fav_old', false);
    expect(unfavRes).toEqual({ updated: true, favorite: false, status: 'synced' });
    await deviceB.saveRecord(makeSampleRecord('rec_newest', 1_700_000_004_000, 4));
    await Promise.resolve();

    expect(deviceB.getCachedSummaries().map((s) => s.id)).toEqual(['rec_newest', 'rec_new']);
    expect(cloud.store.has(cloudRecordKey('rec_fav_old'))).toBe(false);
  });

  it('当已收藏棋谱数已达上限时，新完局棋谱与全部已收藏棋谱均不会被误删', async () => {
    const cloud = createMockToyCloud({ maxKvBytes: 1024 });
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      maxRecords: 2,
      sleep: async () => {},
    });
    await repo.loadIndex();

    await repo.saveRecord(makeSampleRecord('fav_1', 1_700_000_001_000, 1));
    await repo.saveRecord(makeSampleRecord('fav_2', 1_700_000_002_000, 2));
    await repo.setRecordFavorite('fav_1', true);
    await repo.setRecordFavorite('fav_2', true);

    // 已有 2 个收藏（达到上限 2），再保存第 3 局和第 4 局
    await repo.saveRecord(makeSampleRecord('normal_3', 1_700_000_003_000, 3));
    expect(repo.getCachedSummaries().map((s) => s.id)).toEqual(['normal_3', 'fav_2', 'fav_1']);

    await repo.saveRecord(makeSampleRecord('normal_4', 1_700_000_004_000, 4));
    await Promise.resolve();
    // 淘汰旧的未收藏 normal_3，保留 fav_2、fav_1 和最新的 normal_4
    expect(repo.getCachedSummaries().map((s) => s.id)).toEqual(['normal_4', 'fav_2', 'fav_1']);
    expect(cloud.store.has(cloudRecordKey('fav_1'))).toBe(true);
    expect(cloud.store.has(cloudRecordKey('fav_2'))).toBe(true);
    expect(cloud.store.has(cloudRecordKey('normal_3'))).toBe(false);
  });

  it('紧凑索引与云端详情支持无损保存和读取联机双方玩家昵称与 UID', async () => {
    const cloud = createMockToyCloud({ maxKvBytes: 1024 });
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await repo.loadIndex();

    const onlineRec = makeSampleRecord('online_p_1', 1_700_000_005_000, 1);
    onlineRec.mode = 'online';
    onlineRec.redPlayer = { name: 'UP主小明', uid: '12345' };
    onlineRec.blackPlayer = { name: '棋友小红', uid: '67890' };

    const saveRes = await repo.saveRecord(onlineRec);
    expect(saveRes).toEqual({ syncedToCloud: true, status: 'synced' });

    const deviceB = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    const summaries = await deviceB.loadIndex();
    expect(summaries).toHaveLength(1);
    expect(summaries[0].redPlayer).toEqual({ name: 'UP主小明', uid: '12345' });
    expect(summaries[0].blackPlayer).toEqual({ name: '棋友小红', uid: '67890' });

    const detail = await deviceB.loadRecordDetail('online_p_1');
    expect(detail?.redPlayer).toEqual({ name: 'UP主小明', uid: '12345' });
    expect(detail?.blackPlayer).toEqual({ name: '棋友小红', uid: '67890' });
  });

  it('fetchToyUserInfo 能兼容多种 Toy SDK 返回结构并安全降级', async () => {
    const p1 = await fetchToyUserInfo({
      toyApi: {
        ready: async () => {},
        getUserInfo: async () => ({ nickname: '哔哩棋手', mid: 888999 }),
      },
    });
    expect(p1).toEqual({ name: '哔哩棋手', uid: '888999' });

    const p2 = await fetchToyUserInfo({
      toyApi: {
        get_user_profile: async () => ({ data: { uname: '旧版接口用户', openid: 'open_abc' } }),
      },
    });
    expect(p2).toEqual({ name: '旧版接口用户', uid: 'open_abc' });

    const pNull = await fetchToyUserInfo({
      toyApi: {
        getUserInfo: async () => {
          throw new Error('not logged in');
        },
      },
    });
    expect(pNull).toBeNull();
  });

  it('loadRecordDetailsBatch 支持合并批次拉取普通棋谱与超长分片棋谱，按原顺序返回并记录缺失项', async () => {
    const cloud = createMockToyCloud({ maxKvBytes: 1024 });
    const writer = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await writer.loadIndex();

    const r1 = makeSampleRecord('batch_1', 1_765_300_001_000, 1);
    const r2 = makeSampleRecord('batch_2_long', 1_765_300_002_000, 2);
    r2.mv = '0001'.repeat(260);
    r2.moveCount = 260;
    r2.winner = 'red';
    r2.endKind = 'win_resign';
    r2.endReason = '认输';
    r2.resignedSide = 'black';
    const r3 = makeSampleRecord('batch_3', 1_765_300_003_000, 3);

    await writer.saveRecord(r1);
    await writer.saveRecord(r2);
    await writer.saveRecord(r3);

    // 跨设备冷启动，验证批量拉取请求次数合并且顺序正确
    const reader = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await reader.loadIndex();
    const getCallsBefore = cloud.getCalls.length;
    const progressLog: Array<[number, number]> = [];

    const res = await reader.loadRecordDetailsBatch(
      ['batch_3', 'batch_2_long', 'non_existent', 'batch_1', 'batch_3'],
      {
        onProgress: (loaded, total) => progressLog.push([loaded, total]),
      }
    );

    expect(res.status).toBe('synced');
    expect(res.records.map((r) => r.id)).toEqual(['batch_3', 'batch_2_long', 'batch_1']);
    expect(res.records[1].mv).toBe(r2.mv);
    expect(res.records[1].resignedSide).toBe('black');
    expect(res.missingIds).toEqual(['non_existent']);
    expect(res.failedIds).toEqual([]);
    // 1 次拉取主记录 + 1 次拉取 r2 额外分片，共 2 次 getCloudStorage
    expect(cloud.getCalls.length - getCallsBefore).toBe(2);
    expect(progressLog[progressLog.length - 1]).toEqual([3, 4]);

    // 二次批量拉取全部命中缓存，不再请求云端
    const getCallsAfterFirst = cloud.getCalls.length;
    const cachedRes = await reader.loadRecordDetailsBatch(['batch_1', 'batch_2_long']);
    expect(cachedRes.records.map((r) => r.id)).toEqual(['batch_1', 'batch_2_long']);
    expect(cloud.getCalls.length).toBe(getCallsAfterFirst);
  });

  it('启动拉取索引时会顺带读取更新提示已读版本，并支持单次云端落盘与预览只读保护', async () => {
    const cloud = createMockToyCloud();
    const repo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });

    await repo.loadIndex();
    expect(repo.hasLoadedUpdateNoticeFromCloud()).toBe(true);
    expect(repo.getSeenUpdateNoticeVersion()).toBeNull();

    const wroteFirst = await repo.markUpdateNoticeSeenInCloud('2026.12.12-ai-nnue-v2');
    expect(wroteFirst).toBe(true);
    expect(cloud.store.get(CLOUD_UPDATE_NOTICE_KEY)).toBe('2026.12.12-ai-nnue-v2');
    expect(cloud.setCalls).toHaveLength(1);

    // 同一版本再次标记直接命中内存缓存，不发重复请求
    const wroteDup = await repo.markUpdateNoticeSeenInCloud('2026.12.12-ai-nnue-v2');
    expect(wroteDup).toBe(true);
    expect(cloud.setCalls).toHaveLength(1);

    // 新设备读取云端可直接拿到已读版本
    const deviceB = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy',
      sleep: async () => {},
    });
    await deviceB.loadIndex();
    expect(deviceB.getSeenUpdateNoticeVersion()).toBe('2026.12.12-ai-nnue-v2');

    // 预览只读模式不触发 setCloudStorage
    const previewRepo = new GameRecordRepository({
      toyApi: cloud.api,
      envMode: 'toy_preview',
      sleep: async () => {},
    });
    await previewRepo.loadIndex();
    const wrotePreview = await previewRepo.markUpdateNoticeSeenInCloud('2026.12.20-next');
    expect(wrotePreview).toBe(false);
    expect(cloud.setCalls).toHaveLength(1);
  });
});
