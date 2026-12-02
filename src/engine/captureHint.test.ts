import { describe, expect, it } from 'vitest';
import {
  coordKey,
  evaluateMoveCaptureRisk,
  evaluatePieceMoveRisks,
  getThreatenedOwnPieces,
} from './captureHint';
import { computeDynamicPalace, getLegalMovesForPiece } from './rules';
import type { GameState, Piece, PieceType, Side } from './types';

function createEmptyState(turn: Side = 'red'): GameState {
  return {
    board: Array.from({ length: 10 }, () => Array<Piece | null>(9).fill(null)),
    turn,
    palaces: { red: null, black: null },
    winner: null,
    winReason: null,
    draw: false,
    drawReason: null,
    captured: { red: [], black: [] },
    history: [],
    lastMove: null,
    lastEvents: [],
    inCheck: { red: false, black: false },
    moveCount: 0,
    positionKeys: [],
    lastProgressPly: 0,
  };
}

let nextId = 1;

function putPiece(
  state: GameState,
  row: number,
  col: number,
  opts: {
    owner: Side;
    type: PieceType;
    revealed?: boolean;
    slotSide?: Side;
    slotType?: PieceType;
  }
): Piece {
  const revealed = opts.revealed ?? true;
  const piece: Piece = {
    id: nextId++,
    owner: opts.owner,
    type: opts.type,
    slotSide: opts.slotSide ?? opts.owner,
    slotType: opts.slotType ?? opts.type,
    revealed,
    row,
    col,
  };
  state.board[row][col] = piece;
  if (revealed && opts.type === 'king') {
    state.palaces[opts.owner] = computeDynamicPalace(row, col);
  }
  return piece;
}

describe('吃子提示引擎 captureHint', () => {
  it('明子走到无根受攻空位应判定为 danger 且 undefended=true', () => {
    const state = createEmptyState('red');
    const redChariot = putPiece(state, 9, 0, { owner: 'red', type: 'chariot' });
    putPiece(state, 0, 4, { owner: 'black', type: 'chariot' });

    const risk = evaluateMoveCaptureRisk(state, redChariot, { row: 9, col: 4 });
    expect(risk.level).toBe('danger');
    expect(risk.undefended).toBe(true);
    expect(risk.attackers).toHaveLength(1);
    expect(risk.reason).toContain('白吃');
  });

  it('高价明子（车）走到有根但被低价子（兵）攻击的空位应判定为 danger', () => {
    const state = createEmptyState('red');
    const redChariot = putPiece(state, 5, 0, { owner: 'red', type: 'chariot' });
    // 红方另一车保护 (5, 4)
    putPiece(state, 9, 4, { owner: 'red', type: 'chariot' });
    // 黑卒在 (4, 4)，下一步可向前 (5, 4) 吃掉红车
    putPiece(state, 4, 4, { owner: 'black', type: 'soldier' });

    const risk = evaluateMoveCaptureRisk(state, redChariot, { row: 5, col: 4 });
    expect(risk.level).toBe('danger');
    expect(risk.undefended).toBe(false);
    expect(risk.reason).toContain('亏吃');
  });

  it('明子（车）走到有根且被同价子（车）攻击的空位应判定为 caution', () => {
    const state = createEmptyState('red');
    const redChariot = putPiece(state, 5, 0, { owner: 'red', type: 'chariot' });
    // 红方另一车保护 (5, 4)
    putPiece(state, 9, 4, { owner: 'red', type: 'chariot' });
    // 黑车瞄准 (5, 4)
    putPiece(state, 0, 4, { owner: 'black', type: 'chariot' });

    const risk = evaluateMoveCaptureRisk(state, redChariot, { row: 5, col: 4 });
    expect(risk.level).toBe('caution');
    expect(risk.undefended).toBe(false);
    expect(risk.reason).toContain('保护');
  });

  it('低价明子（兵）走到有根且仅被高价子（车）攻击的空位应判定为 safe（不误报）', () => {
    const state = createEmptyState('red');
    const redSoldier = putPiece(state, 4, 4, { owner: 'red', type: 'soldier' });
    // 红车保护 (3, 4)
    putPiece(state, 9, 4, { owner: 'red', type: 'chariot' });
    // 黑车在 (3, 0) 瞄准 (3, 4)
    putPiece(state, 3, 0, { owner: 'black', type: 'chariot' });

    const risk = evaluateMoveCaptureRisk(state, redSoldier, { row: 3, col: 4 });
    expect(risk.level).toBe('safe');
    expect(risk.reason).toBe('');
  });

  it('车吃对方车后被反吃为 caution；车吃对方兵后被反吃为 danger；直接吃明将为 safe', () => {
    // 1. 车吃车后被反吃 -> caution
    const s1 = createEmptyState('red');
    const rChariot1 = putPiece(s1, 5, 0, { owner: 'red', type: 'chariot' });
    putPiece(s1, 5, 4, { owner: 'black', type: 'chariot' });
    putPiece(s1, 0, 4, { owner: 'black', type: 'chariot' }); // 无己方保护，但吃掉了敌车再被车吃，net = 920 + 0 - 920 = 0 -> caution
    expect(evaluateMoveCaptureRisk(s1, rChariot1, { row: 5, col: 4 }).level).toBe('caution');

    // 2. 车吃兵后被反吃 -> danger
    const s2 = createEmptyState('red');
    const rChariot2 = putPiece(s2, 5, 0, { owner: 'red', type: 'chariot' });
    putPiece(s2, 5, 4, { owner: 'black', type: 'soldier' });
    putPiece(s2, 0, 4, { owner: 'black', type: 'chariot' }); // net = 130 + 0 - 920 = -790 -> danger
    expect(evaluateMoveCaptureRisk(s2, rChariot2, { row: 5, col: 4 }).level).toBe('danger');

    // 3. 直接吃对方明将 -> safe
    const s3 = createEmptyState('red');
    const rChariot3 = putPiece(s3, 0, 0, { owner: 'red', type: 'chariot' });
    putPiece(s3, 0, 4, { owner: 'black', type: 'king' });
    putPiece(s3, 2, 4, { owner: 'black', type: 'chariot' });
    expect(evaluateMoveCaptureRisk(s3, rChariot3, { row: 0, col: 4 }).level).toBe('safe');
  });

  it('被牵制的敌方棋子无法合法反吃，不会触发误报 danger', () => {
    const state = createEmptyState('red');
    // 黑将位于 (0, 4)，黑车位于 (2, 4) 挡住红车 (9, 4) 的将军线，黑车被垂直牵制
    putPiece(state, 0, 4, { owner: 'black', type: 'king' });
    putPiece(state, 2, 4, { owner: 'black', type: 'chariot' });
    putPiece(state, 9, 4, { owner: 'red', type: 'chariot' });

    const redHorse = putPiece(state, 4, 1, { owner: 'red', type: 'horse' });
    // 红马跳到 (2, 2)，看似在黑车 (2, 4) 攻击线上，但黑车横移离开第 4 列会露将，故黑车不能合法吃马
    const risk = evaluateMoveCaptureRisk(state, redHorse, { row: 2, col: 2 });
    expect(risk.level).toBe('safe');
    expect(risk.attackers).toHaveLength(0);
  });

  it('吃掉炮架后炮不再威胁该格应判定为 safe', () => {
    const state = createEmptyState('red');
    const redChariot = putPiece(state, 5, 0, { owner: 'red', type: 'chariot' });
    // 黑炮在 (0, 4)，炮架黑卒在 (5, 4)
    putPiece(state, 0, 4, { owner: 'black', type: 'cannon' });
    putPiece(state, 5, 4, { owner: 'black', type: 'soldier' });

    // 红车吃掉 (5, 4) 炮架后，第 4 列只剩黑炮和红车，中间无炮架，黑炮打不到红车
    const risk = evaluateMoveCaptureRisk(state, redChariot, { row: 5, col: 4 });
    expect(risk.level).toBe('safe');
  });

  it('暗子走到无根受攻位判定为 danger，走到有根受攻位判定为 caution', () => {
    const state = createEmptyState('red');
    const darkPiece = putPiece(state, 9, 1, {
      owner: 'black', // 即使真实是黑方也不应影响公开评估
      type: 'soldier',
      revealed: false,
      slotSide: 'red',
      slotType: 'horse',
    });
    // 黑车瞄准 (7, 2)
    putPiece(state, 0, 2, { owner: 'black', type: 'chariot' });

    // 无根 -> danger
    const r1 = evaluateMoveCaptureRisk(state, darkPiece, { row: 7, col: 2 });
    expect(r1.level).toBe('danger');
    expect(r1.undefended).toBe(true);

    // 加上红车保护 (9, 2) -> caution（暗子价值 320，被黑车 920 反吃 net >= 200，但因未翻开仍提示 caution）
    putPiece(state, 9, 2, { owner: 'red', type: 'chariot' });
    const r2 = evaluateMoveCaptureRisk(state, darkPiece, { row: 7, col: 2 });
    expect(r2.level).toBe('caution');
    expect(r2.undefended).toBe(false);
  });

  it('getThreatenedOwnPieces 能标出无根受攻明子与被低价子威胁的明子，跳过暗子及有根兵', () => {
    const state = createEmptyState('red');
    putPiece(state, 9, 4, { owner: 'red', type: 'king' });

    // 1. 红马 (7, 1) 无根被黑炮 (7, 8) 隔黑卒 (7, 5) 瞄准 -> 应标出
    const redHorse = putPiece(state, 7, 1, { owner: 'red', type: 'horse' });
    putPiece(state, 7, 5, { owner: 'black', type: 'soldier' });
    putPiece(state, 7, 8, { owner: 'black', type: 'cannon' });

    // 2. 红车 (5, 0) 有红仕 (6, 1) 保护，但被黑卒 (4, 0) 威胁 -> 亏吃，应标出
    const redChariot = putPiece(state, 5, 0, { owner: 'red', type: 'chariot' });
    putPiece(state, 6, 1, { owner: 'red', type: 'advisor' });
    putPiece(state, 4, 0, { owner: 'black', type: 'soldier' });

    // 3. 红兵 (4, 6) 有红车 (9, 6) 保护，被黑车 (2, 6) 瞄准 -> 换赚，不应标出
    putPiece(state, 4, 6, { owner: 'red', type: 'soldier' });
    putPiece(state, 9, 6, { owner: 'red', type: 'chariot' });
    putPiece(state, 2, 6, { owner: 'black', type: 'chariot' });

    // 4. 红方暗子 (9, 0) 无根被黑车 (2, 0) 瞄准 -> 暗子不参与盘面明子受威胁标注
    putPiece(state, 9, 0, {
      owner: 'red',
      type: 'chariot',
      revealed: false,
      slotSide: 'red',
      slotType: 'chariot',
    });
    putPiece(state, 2, 0, { owner: 'black', type: 'chariot' });

    const threatened = getThreatenedOwnPieces(state, 'red');
    const threatenedIds = threatened.map((t) => t.piece.id).sort((a, b) => a - b);
    expect(threatenedIds).toEqual([redHorse.id, redChariot.id].sort((a, b) => a - b));
  });

  it('getThreatenedOwnPieces 会跳过被将军的明将', () => {
    const state = createEmptyState('red');
    putPiece(state, 9, 4, { owner: 'red', type: 'king' });
    putPiece(state, 0, 4, { owner: 'black', type: 'chariot' });

    const threatened = getThreatenedOwnPieces(state, 'red');
    expect(threatened).toHaveLength(0);
  });

  it('信息公平性：篡改场上所有暗子的隐藏 owner 与 type 后，提示结果完全一致', () => {
    const buildState = (hiddenOwner: Side, hiddenType: PieceType) => {
      const state = createEmptyState('red');
      const redChariot = putPiece(state, 5, 2, { owner: 'red', type: 'chariot' });
      putPiece(state, 9, 4, { owner: 'red', type: 'king' });
      // 暗子 A：位于黑方半场车位
      putPiece(state, 0, 0, {
        owner: hiddenOwner,
        type: hiddenType,
        revealed: false,
        slotSide: 'black',
        slotType: 'chariot',
      });
      // 暗子 B：位于红方半场炮位
      putPiece(state, 7, 1, {
        owner: hiddenOwner,
        type: hiddenType,
        revealed: false,
        slotSide: 'red',
        slotType: 'cannon',
      });
      return { state, redChariot };
    };

    const a = buildState('red', 'king');
    const b = buildState('black', 'soldier');

    const legalA = getLegalMovesForPiece(a.state, a.redChariot);
    const legalB = getLegalMovesForPiece(b.state, b.redChariot);

    const risksA = evaluatePieceMoveRisks(a.state, a.redChariot, legalA);
    const risksB = evaluatePieceMoveRisks(b.state, b.redChariot, legalB);

    expect(risksA.size).toBe(risksB.size);
    for (const coord of legalA) {
      const k = coordKey(coord);
      expect(risksA.get(k)?.level).toBe(risksB.get(k)?.level);
      expect(risksA.get(k)?.undefended).toBe(risksB.get(k)?.undefended);
      expect(risksA.get(k)?.reason).toBe(risksB.get(k)?.reason);
    }

    const thA = getThreatenedOwnPieces(a.state, 'red');
    const thB = getThreatenedOwnPieces(b.state, 'red');
    expect(thA.map((t) => ({ coord: t.coord, reason: t.reason, undefended: t.undefended }))).toEqual(
      thB.map((t) => ({ coord: t.coord, reason: t.reason, undefended: t.undefended }))
    );
  });
});
