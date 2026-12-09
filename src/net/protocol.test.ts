import { describe, expect, it } from 'vitest';
import {
  applyMove,
  createAgreedDrawState,
  createInitialStateFromSeed,
  createResignState,
  getAllLegalMoves,
  positionKey,
} from '../engine/rules';
import {
  computeUndoTargetPly,
  parseP2PMessage,
  replayMovesFromSeed,
  serializeP2PMessage,
  type P2PMessage,
} from './protocol';

describe('seed determinism & resign/draw helpers', () => {
  it('generates identical board layout and positionKey from the same seed', () => {
    const s1 = createInitialStateFromSeed(20261130);
    const s2 = createInitialStateFromSeed(20261130);
    const s3 = createInitialStateFromSeed(20261131);

    expect(positionKey(s1)).toBe(positionKey(s2));
    expect(positionKey(s1)).not.toBe(positionKey(s3));

    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 9; c++) {
        expect(s1.board[r][c]).toEqual(s2.board[r][c]);
      }
    }
  });

  it('creates valid resign and agreed-draw terminal states', () => {
    const initial = createInitialStateFromSeed(7);

    const redResign = createResignState(initial, 'red');
    expect(redResign.winner).toBe('black');
    expect(redResign.winReason).toBe('红方认输');
    expect(redResign.draw).toBe(false);
    expect(redResign.lastEvents[0]?.kind).toBe('win_resign');

    const agreedDraw = createAgreedDrawState(initial);
    expect(agreedDraw.winner).toBeNull();
    expect(agreedDraw.draw).toBe(true);
    expect(agreedDraw.drawReason).toBe('双方协议和棋');
    expect(agreedDraw.lastEvents[0]?.kind).toBe('draw_agreed');
  });
});

describe('P2P protocol & undo target calculation', () => {
  it('serializes and parses all valid P2P message variants', () => {
    const messages: P2PMessage[] = [
      {
        type: 'game_start',
        matchId: 1,
        seed: 123456,
        hostSide: 'red',
        startedAt: '2026-11-30T12:00:00.000Z',
        hostPlayer: { name: '房主昵称', uid: '10001' },
      },
      {
        type: 'game_resume',
        matchId: 2,
        seed: 123456,
        hostSide: 'black',
        startedAt: '2026-11-30T12:00:00.000Z',
        moves: [
          { from: { row: 6, col: 0 }, to: { row: 5, col: 0 } },
          { from: { row: 3, col: 0 }, to: { row: 4, col: 0 } },
        ],
        posKey: 'k2',
        hostPlayer: { name: '房主B站', uid: '20002' },
      },
      { type: 'player_info', matchId: 1, player: { name: '客机玩家', uid: '30003' } },
      { type: 'move', matchId: 1, ply: 1, from: { row: 6, col: 0 }, to: { row: 5, col: 0 }, posKey: 'k1' },
      { type: 'undo_request', matchId: 1, targetPly: 0 },
      { type: 'undo_response', matchId: 1, targetPly: 0, accepted: true },
      { type: 'draw_request', matchId: 1 },
      { type: 'draw_response', matchId: 1, accepted: false },
      { type: 'resign', matchId: 1 },
      { type: 'rematch_request', matchId: 1 },
      { type: 'rematch_response', matchId: 1, accepted: true },
      { type: 'leave' },
    ];

    for (const msg of messages) {
      const parsed = parseP2PMessage(serializeP2PMessage(msg));
      expect(parsed).toEqual(msg);
    }
  });

  it('rejects malformed JSON, out-of-range coords, and missing fields', () => {
    expect(parseP2PMessage('not json')).toBeNull();
    expect(parseP2PMessage('{}')).toBeNull();
    expect(
      parseP2PMessage(
        JSON.stringify({ type: 'move', matchId: 1, ply: 1, from: { row: 10, col: 0 }, to: { row: 5, col: 0 }, posKey: 'x' })
      )
    ).toBeNull();
    expect(
      parseP2PMessage(
        JSON.stringify({ type: 'move', matchId: 0, ply: 1, from: { row: 6, col: 0 }, to: { row: 5, col: 0 }, posKey: 'x' })
      )
    ).toBeNull();
    expect(
      parseP2PMessage(
        JSON.stringify({ type: 'game_start', matchId: 1, seed: -1, hostSide: 'red', startedAt: 'x' })
      )
    ).toBeNull();
    expect(
      parseP2PMessage(
        JSON.stringify({ type: 'game_start', matchId: 1, seed: 10, hostSide: 'green', startedAt: 'x' })
      )
    ).toBeNull();
    expect(
      parseP2PMessage(
        JSON.stringify({
          type: 'game_resume',
          matchId: 1,
          seed: 10,
          hostSide: 'red',
          startedAt: 'x',
          moves: [{ from: { row: -1, col: 0 }, to: { row: 5, col: 0 } }],
          posKey: 'k',
        })
      )
    ).toBeNull();
    expect(
      parseP2PMessage(
        JSON.stringify({
          type: 'game_resume',
          matchId: 1,
          seed: 10,
          hostSide: 'red',
          startedAt: 'x',
          moves: 'not-array',
          posKey: 'k',
        })
      )
    ).toBeNull();
  });

  it('replays moves from seed into exact GameState and undoStack, rejecting illegal moves', () => {
    const seed = 20261130;
    const s0 = createInitialStateFromSeed(seed);
    const m1 = getAllLegalMoves(s0, 'red')[0];
    const s1 = applyMove(s0, m1.from, m1.to);
    const m2 = getAllLegalMoves(s1, 'black')[0];
    const s2 = applyMove(s1, m2.from, m2.to);

    const replayed = replayMovesFromSeed(seed, [
      { from: m1.from, to: m1.to },
      { from: m2.from, to: m2.to },
    ]);
    expect(replayed).not.toBeNull();
    expect(positionKey(replayed!.state)).toBe(positionKey(s2));
    expect(replayed!.undoStack).toHaveLength(2);
    expect(positionKey(replayed!.undoStack[0])).toBe(positionKey(s0));
    expect(positionKey(replayed!.undoStack[1])).toBe(positionKey(s1));

    // 非法走法应返回 null
    const invalid = replayMovesFromSeed(seed, [
      { from: { row: 0, col: 0 }, to: { row: 9, col: 8 } },
    ]);
    expect(invalid).toBeNull();
  });

  it('computes undo target ply accurately for 0, 1, and 2 plies', () => {
    const s0 = createInitialStateFromSeed(99);
    expect(computeUndoTargetPly(s0, 'red', 0)).toBeNull();
    expect(computeUndoTargetPly(s0, 'black', 0)).toBeNull();

    const redMoves = getAllLegalMoves(s0, 'red');
    const s1 = applyMove(s0, redMoves[0].from, redMoves[0].to);
    // 红方刚走完一步（当前轮到黑方），红方悔棋应退回 ply 0；黑方尚未走子不可悔棋
    expect(computeUndoTargetPly(s1, 'red', 1)).toBe(0);
    expect(computeUndoTargetPly(s1, 'black', 1)).toBeNull();

    const blackMoves = getAllLegalMoves(s1, 'black');
    const s2 = applyMove(s1, blackMoves[0].from, blackMoves[0].to);
    // 黑方刚走完一步（当前轮到红方）：红方悔棋退回 ply 0（退 2 步），黑方悔棋退回 ply 1（退 1 步）
    expect(computeUndoTargetPly(s2, 'red', 2)).toBe(0);
    expect(computeUndoTargetPly(s2, 'black', 2)).toBe(1);
    // 若本地栈不足则拒绝
    expect(computeUndoTargetPly(s2, 'red', 1)).toBeNull();
  });

  it('serializes, validates, and replays faction variant matches accurately', () => {
    const startMsg: P2PMessage = {
      type: 'game_start',
      matchId: 3,
      seed: 20261205,
      hostSide: 'red',
      startedAt: '2026-12-05T10:00:00.000Z',
      variant: 'faction',
    };
    expect(parseP2PMessage(serializeP2PMessage(startMsg))).toEqual(startMsg);

    const resumeMsg: P2PMessage = {
      type: 'game_resume',
      matchId: 4,
      seed: 20261205,
      hostSide: 'black',
      startedAt: '2026-12-05T10:00:00.000Z',
      variant: 'faction',
      moves: [{ from: { row: 6, col: 0 }, to: { row: 5, col: 0 } }],
      posKey: 'k-faction',
    };
    expect(parseP2PMessage(serializeP2PMessage(resumeMsg))).toEqual(resumeMsg);

    // 非法 variant 值应被拒绝
    expect(
      parseP2PMessage(
        JSON.stringify({
          type: 'game_start',
          matchId: 1,
          seed: 10,
          hostSide: 'red',
          startedAt: 'x',
          variant: 'unknown_mode',
        })
      )
    ).toBeNull();

    // 使用 faction 变体重放对局，与直接 createInitialStateFromSeed(..., 'faction') 完全一致
    const seed = 20261205;
    const s0 = createInitialStateFromSeed(seed, 'faction');
    const m1 = getAllLegalMoves(s0, 'red')[0];
    const s1 = applyMove(s0, m1.from, m1.to);
    const replayed = replayMovesFromSeed(seed, [{ from: m1.from, to: m1.to }], 'faction');
    expect(replayed).not.toBeNull();
    expect(replayed!.state.variant).toBe('faction');
    expect(positionKey(replayed!.state)).toBe(positionKey(s1));
    expect(positionKey(replayed!.state)).not.toBe(
      positionKey(createInitialStateFromSeed(seed, 'mixed'))
    );
  });
});
