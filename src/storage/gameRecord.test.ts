import { describe, expect, it } from 'vitest';
import { parseReplayPayloadFromLog, replayFromPayload } from '../engine/gameLog';
import {
  applyMove,
  createAgreedDrawState,
  createInitialStateFromSeed,
  createResignState,
  getAllLegalMoves,
  positionKey,
} from '../engine/rules';
import {
  buildGameRecordBatchExportFilename,
  createGameRecord,
  decodeInitialState,
  decodeMoves,
  encodeInitialPieces,
  encodeMoves,
  exportGameRecordAsLogText,
  exportGameRecordsAsJson,
  formatPlayerLabel,
  formatRecordTitle,
  GAME_RECORD_EXPORT_SCHEMA,
  getBilibiliSpaceUrl,
  parseGameRecord,
  parseGameRecordBatchExportJson,
  parseGameRecordSummary,
  replayGameRecordTimeline,
  toGameRecordSummary,
} from './gameRecord';

describe('棋谱紧凑编码与复盘重建 (gameRecord)', () => {
  it('全盘混洗与阵营分洗的 32 子开局编码均严格为 32 字符且无损还原', () => {
    for (const variant of ['mixed', 'faction'] as const) {
      const initial = createInitialStateFromSeed(20261207, variant);
      const encoded = encodeInitialPieces(initial);
      expect(encoded).toHaveLength(32);

      const restored = decodeInitialState(encoded, variant);
      expect(positionKey(restored)).toBe(positionKey(initial));
      expect(restored.variant).toBe(variant);

      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 9; c++) {
          const orig = initial.board[r][c];
          const dec = restored.board[r][c];
          if (!orig) {
            expect(dec).toBeNull();
          } else {
            expect(dec).not.toBeNull();
            expect(dec!.owner).toBe(orig.owner);
            expect(dec!.type).toBe(orig.type);
            expect(dec!.slotSide).toBe(orig.slotSide);
            expect(dec!.slotType).toBe(orig.slotType);
            expect(dec!.revealed).toBe(false);
          }
        }
      }
    }
  });

  it('走子序列可紧凑编码并逐步重建出与原对局完全一致的局面时间线', () => {
    const initial = createInitialStateFromSeed(987654321, 'mixed');
    let state = initial;
    const expectedKeys = [positionKey(initial)];

    for (let ply = 0; ply < 14; ply++) {
      if (state.winner || state.draw) break;
      const legal = getAllLegalMoves(state, state.turn);
      expect(legal.length).toBeGreaterThan(0);
      const pick = legal[(ply * 7 + 3) % legal.length];
      state = applyMove(state, pick.from, pick.to);
      expectedKeys.push(positionKey(state));
    }

    const mvEncoded = encodeMoves(state.history);
    expect(mvEncoded).toHaveLength(state.history.length * 4);
    expect(decodeMoves(mvEncoded)).toHaveLength(state.history.length);

    const record = createGameRecord(initial, state, {
      id: 'rec_test_timeline',
      mode: 'pve',
      difficulty: 'hard',
      humanSide: 'red',
      startedAt: '2026-12-07T10:00:00.000Z',
      endedAt: '2026-12-07T10:15:00.000Z',
    });

    const timeline = replayGameRecordTimeline(record);
    expect(timeline).toHaveLength(expectedKeys.length);
    for (let i = 0; i < expectedKeys.length; i++) {
      expect(positionKey(timeline[i])).toBe(expectedKeys[i]);
    }
  });

  it('支持认输与协议和棋终局的完整复盘还原与日志导出', () => {
    const initial = createInitialStateFromSeed(112233, 'faction');
    let state = initial;
    for (let i = 0; i < 4; i++) {
      const legal = getAllLegalMoves(state, state.turn);
      state = applyMove(state, legal[0].from, legal[0].to);
    }

    const resigned = createResignState(state, 'red');
    const resignRecord = createGameRecord(initial, resigned, {
      id: 'rec_resign',
      mode: 'online',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: Date.now() - 60_000,
    });
    expect(resignRecord.endKind).toBe('win_resign');
    expect(resignRecord.resignedSide).toBe('red');
    expect(resignRecord.winner).toBe('black');

    const resignTimeline = replayGameRecordTimeline(resignRecord);
    const lastResignState = resignTimeline[resignTimeline.length - 1];
    expect(lastResignState.winner).toBe('black');
    expect(lastResignState.lastEvents[0]?.kind).toBe('win_resign');

    // 人机对战玩家执黑认输时，记录应标记红方（AI）胜且完整还原认输终局
    const pveResigned = createResignState(state, 'black');
    const pveResignRecord = createGameRecord(initial, pveResigned, {
      id: 'rec_pve_resign',
      mode: 'pve',
      difficulty: 'hard',
      humanSide: 'black',
      startedAt: Date.now() - 45_000,
    });
    expect(pveResignRecord.mode).toBe('pve');
    expect(pveResignRecord.difficulty).toBe('hard');
    expect(pveResignRecord.endKind).toBe('win_resign');
    expect(pveResignRecord.resignedSide).toBe('black');
    expect(pveResignRecord.winner).toBe('red');
    const pveResignTimeline = replayGameRecordTimeline(pveResignRecord);
    const lastPveResignState = pveResignTimeline[pveResignTimeline.length - 1];
    expect(lastPveResignState.winner).toBe('red');
    expect(lastPveResignState.lastEvents[0]?.kind).toBe('win_resign');

    const agreedDraw = createAgreedDrawState(state);
    const drawRecord = createGameRecord(initial, agreedDraw, {
      id: 'rec_draw',
      mode: 'pvp',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: Date.now() - 30_000,
    });
    const drawTimeline = replayGameRecordTimeline(drawRecord);
    const lastDrawState = drawTimeline[drawTimeline.length - 1];
    expect(lastDrawState.draw).toBe(true);
    expect(lastDrawState.lastEvents[0]?.kind).toBe('draw_agreed');

    // 导出的日志可以被原 gameLog 解析并无损复现
    const exported = exportGameRecordAsLogText(resignRecord);
    expect(exported.filename).toMatch(/^jieqi-log-.*-m4-black-win\.txt$/);
    const payload = parseReplayPayloadFromLog(exported.content);
    const replayed = replayFromPayload(payload);
    expect(replayed.moveCount).toBe(4);
    expect(replayed.variant).toBe('faction');
  });

  it('拒绝非法或损坏的棋谱 JSON 数据', () => {
    expect(parseGameRecordSummary(null)).toBeNull();
    expect(parseGameRecordSummary({ id: 'bad key with space', mode: 'pve' })).toBeNull();
    expect(parseGameRecordSummary({ id: 'ok_1', mode: 'unknown_mode' })).toBeNull();
    expect(
      parseGameRecord({
        id: 'ok_1',
        v: 1,
        mode: 'pve',
        variant: 'mixed',
        humanSide: 'red',
        startedAt: 1000,
        endedAt: 2000,
        moveCount: 1,
        winner: null,
        draw: false,
        endReason: '',
        init: 'too_short',
        mv: '0001',
      })
    ).toBeNull();
  });

  it('正确保留与解析棋谱的收藏标记 (favorite)', () => {
    const initial = createInitialStateFromSeed(20261209, 'mixed');
    const legal = getAllLegalMoves(initial, 'red');
    const next = applyMove(initial, legal[0].from, legal[0].to);
    const rec = createGameRecord(initial, next, {
      id: 'rec_fav_1',
      mode: 'pve',
      difficulty: 'medium',
      humanSide: 'red',
      startedAt: 1000,
      endedAt: 2000,
    });
    expect(toGameRecordSummary(rec).favorite).toBeUndefined();

    rec.favorite = true;
    const summary = toGameRecordSummary(rec);
    expect(summary.favorite).toBe(true);
    expect(parseGameRecordSummary(summary)?.favorite).toBe(true);
    expect(parseGameRecord(rec)?.favorite).toBe(true);
  });

  it('正确保存、解析并格式化联机对局双方的玩家昵称与 UID', () => {
    const initial = createInitialStateFromSeed(20261209, 'mixed');
    const legal = getAllLegalMoves(initial, 'red');
    const next = applyMove(initial, legal[0].from, legal[0].to);
    const rec = createGameRecord(initial, next, {
      id: 'rec_online_players',
      mode: 'online',
      difficulty: 'medium',
      humanSide: 'black',
      startedAt: 1000,
      endedAt: 2000,
      redPlayer: { name: ' 红方大佬 ', uid: '123456' },
      blackPlayer: { name: '黑方选手', uid: '987654' },
    });

    expect(rec.redPlayer).toEqual({ name: '红方大佬', uid: '123456' });
    expect(rec.blackPlayer).toEqual({ name: '黑方选手', uid: '987654' });
    expect(formatRecordTitle(rec)).toBe('红方大佬 vs 黑方选手（执黑）');
    expect(formatPlayerLabel(rec.redPlayer, '红方', true)).toBe('红方大佬 (123456)');
    expect(formatPlayerLabel({ uid: '112233' }, '红方')).toBe('UID:112233');
    expect(getBilibiliSpaceUrl('123456')).toBe('https://space.bilibili.com/123456');
    expect(getBilibiliSpaceUrl('open_abc')).toBeNull();
    expect(getBilibiliSpaceUrl('0')).toBeNull();

    const summary = toGameRecordSummary(rec);
    expect(parseGameRecordSummary(summary)?.redPlayer).toEqual({ name: '红方大佬', uid: '123456' });
    expect(parseGameRecord(rec)?.blackPlayer).toEqual({ name: '黑方选手', uid: '987654' });
  });

  it('批量导出 JSON 默认脱敏剔除联机玩家信息、自动去重，并支持无损解析回读', () => {
    const initA = createInitialStateFromSeed(20261210, 'mixed');
    const legalA = getAllLegalMoves(initA, 'red');
    const nextA = applyMove(initA, legalA[0].from, legalA[0].to);
    const recA = createGameRecord(initA, nextA, {
      id: 'batch_rec_a',
      mode: 'pve',
      difficulty: 'master',
      humanSide: 'red',
      startedAt: 1000,
      endedAt: 2000,
    });

    const initB = createInitialStateFromSeed(20261211, 'faction');
    const legalB = getAllLegalMoves(initB, 'red');
    const nextB = applyMove(initB, legalB[0].from, legalB[0].to);
    const recB = createGameRecord(initB, nextB, {
      id: 'batch_rec_b',
      mode: 'online',
      difficulty: 'medium',
      humanSide: 'black',
      startedAt: 3000,
      endedAt: 4000,
      redPlayer: { name: '红方大佬', uid: '123456' },
      blackPlayer: { name: '黑方选手', uid: '987654' },
    });

    const fixedDate = new Date(2026, 11, 12, 15, 30, 45);
    expect(buildGameRecordBatchExportFilename(2, fixedDate)).toBe(
      'jieqi-records-20261212-153045-n2.json'
    );

    // 传入重复的 recA，默认不包含玩家隐私信息
    const exportedDefault = exportGameRecordsAsJson([recA, recB, recA], {
      exportedAt: fixedDate,
      filter: 'all',
      source: 'bilibili-toy',
    });
    expect(exportedDefault.filename).toBe('jieqi-records-20261212-153045-n2.json');
    expect(exportedDefault.payload.schema).toBe(GAME_RECORD_EXPORT_SCHEMA);
    expect(exportedDefault.payload.count).toBe(2);
    expect(exportedDefault.payload.records[1].redPlayer).toBeUndefined();
    expect(exportedDefault.payload.records[1].blackPlayer).toBeUndefined();

    // 开启 includePlayers 时保留玩家信息
    const exportedWithPlayers = exportGameRecordsAsJson([recA, recB], {
      exportedAt: fixedDate,
      includePlayers: true,
    });
    expect(exportedWithPlayers.payload.records[1].redPlayer).toEqual({
      name: '红方大佬',
      uid: '123456',
    });

    // 解析回读应与导出记录完全一致
    const parsed = parseGameRecordBatchExportJson(exportedDefault.content);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].id).toBe('batch_rec_a');
    expect(parsed[0].init).toBe(recA.init);
    expect(parsed[0].mv).toBe(recA.mv);
    expect(parsed[1].id).toBe('batch_rec_b');
    expect(parsed[1].variant).toBe('faction');
  });
});
