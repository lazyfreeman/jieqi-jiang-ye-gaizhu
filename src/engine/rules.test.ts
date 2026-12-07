import { describe, expect, it } from 'vitest';
import { chooseAiMove } from './ai';
import {
  applyMove,
  BOARD_COLS,
  BOARD_ROWS,
  computeDynamicPalace,
  createInitialState,
  getAllLegalMoves,
  getApparentSide,
  getBlockedMoveThreats,
  getCheckingPieces,
  getLegalMovesForPiece,
  getPseudoLegalMovesForPiece,
  getRuleWarning,
  isSideInCheck,
  isSquareAttackedBySide,
  NATURAL_LIMIT_PLIES,
  NATURAL_LIMIT_WARN_PLIES,
  oppositeSide,
} from './rules';
import type { Coord, GameState, Piece, PieceType, Side } from './types';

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

function putPiece(
  state: GameState,
  opts: {
    id: number;
    row: number;
    col: number;
    owner: Side;
    type: PieceType;
    slotSide?: Side;
    slotType?: PieceType;
    revealed?: boolean;
  }
): Piece {
  const piece: Piece = {
    id: opts.id,
    row: opts.row,
    col: opts.col,
    owner: opts.owner,
    type: opts.type,
    slotSide: opts.slotSide ?? opts.owner,
    slotType: opts.slotType ?? opts.type,
    revealed: opts.revealed ?? true,
  };
  state.board[opts.row][opts.col] = piece;
  return piece;
}

describe('动态九宫揭棋 核心规则引擎', () => {
  it('开局应正确混洗 32 枚棋子（包含红帅与黑将）并全部背面朝上', () => {
    const state = createInitialState(() => 0.37);
    const pieces: Piece[] = [];
    for (let r = 0; r < 10; r++) {
      for (let c = 0; c < 9; c++) {
        const p = state.board[r][c];
        if (p) pieces.push(p);
      }
    }
    expect(pieces).toHaveLength(32);
    expect(pieces.every((p) => !p.revealed)).toBe(true);
    expect(pieces.filter((p) => p.type === 'king' && p.owner === 'red')).toHaveLength(1);
    expect(pieces.filter((p) => p.type === 'king' && p.owner === 'black')).toHaveLength(1);
    expect(state.palaces.red).toBeNull();
    expect(state.palaces.black).toBeNull();
  });

  it('动态九宫格在盘中居中生成，在边角自动向盘内偏移保持完整 3×3', () => {
    // 盘中 (5, 4) -> rows 4..6, cols 3..5
    expect(computeDynamicPalace(5, 4)).toEqual({
      minRow: 4,
      maxRow: 6,
      minCol: 3,
      maxCol: 5,
      origin: { row: 5, col: 4 },
    });

    // 左上角 (0, 0) -> rows 0..2, cols 0..2
    expect(computeDynamicPalace(0, 0)).toEqual({
      minRow: 0,
      maxRow: 2,
      minCol: 0,
      maxCol: 2,
      origin: { row: 0, col: 0 },
    });

    // 右下角 (9, 8) -> rows 7..9, cols 6..8
    expect(computeDynamicPalace(9, 8)).toEqual({
      minRow: 7,
      maxRow: 9,
      minCol: 6,
      maxCol: 8,
      origin: { row: 9, col: 8 },
    });

    // 贴左边 (4, 0) -> rows 3..5, cols 0..2
    expect(computeDynamicPalace(4, 0)).toEqual({
      minRow: 3,
      maxRow: 5,
      minCol: 0,
      maxCol: 2,
      origin: { row: 4, col: 0 },
    });
  });

  it('翻出己方老将时生成动态九宫格，且之后老将不能走出该九宫格', () => {
    const state = createEmptyState('red');
    // 红方车位 (9, 0) 藏着红帅
    putPiece(state, {
      id: 1,
      row: 9,
      col: 0,
      owner: 'red',
      type: 'king',
      slotSide: 'red',
      slotType: 'chariot',
      revealed: false,
    });
    // 给黑方放一个明子避免困毙判负
    putPiece(state, { id: 2, row: 0, col: 8, owner: 'black', type: 'chariot', revealed: true });

    // 红方按车位走法直冲到 (5, 0) 翻出红帅
    const next = applyMove(state, { row: 9, col: 0 }, { row: 5, col: 0 });
    expect(next.palaces.red).toEqual({
      minRow: 4,
      maxRow: 6,
      minCol: 0,
      maxCol: 2,
      origin: { row: 5, col: 0 },
    });
    expect(next.lastEvents.some((e) => e.kind === 'palace_spawn_ally')).toBe(true);

    // 验证红帅在 (5,0) 的合法步数：(4,0), (6,0), (5,1)
    const redKing = next.board[5][0]!;
    const kingMoves = getLegalMovesForPiece(next, redKing);
    expect(kingMoves).toHaveLength(3);

    // 把红帅移动到九宫边缘 (4,0)，验证不能往上走到 (3,0)
    next.turn = 'red';
    const next2 = applyMove(next, { row: 5, col: 0 }, { row: 4, col: 0 });
    const kingAtTopEdge = next2.board[4][0]!;
    const edgeMoves = getLegalMovesForPiece(next2, kingAtTopEdge);
    expect(edgeMoves.some((m) => m.row === 3 && m.col === 0)).toBe(false);
    expect(edgeMoves).toEqual(
      expect.arrayContaining([
        { row: 5, col: 0 },
        { row: 4, col: 1 },
      ])
    );
  });

  it('暗子翻出对方老将时（卧底叛变）：归对方所有并立即生成对方动态九宫格', () => {
    const state = createEmptyState('red');
    putPiece(state, {
      id: 1,
      row: 6,
      col: 4,
      owner: 'black',
      type: 'king',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    putPiece(state, { id: 2, row: 9, col: 0, owner: 'red', type: 'chariot', revealed: true });

    const next = applyMove(state, { row: 6, col: 4 }, { row: 5, col: 4 });
    expect(next.board[5][4]?.owner).toBe('black');
    expect(next.board[5][4]?.revealed).toBe(true);
    expect(next.palaces.black).toEqual({
      minRow: 4,
      maxRow: 6,
      minCol: 3,
      maxCol: 5,
      origin: { row: 5, col: 4 },
    });
    expect(next.lastEvents.some((e) => e.kind === 'palace_spawn_enemy')).toBe(true);
  });

  it('揭棋自由规则：翻出后的仕全盘斜走、相可过河走田字（仍判塞象眼）', () => {
    const state = createEmptyState('red');
    const advisor = putPiece(state, { id: 1, row: 3, col: 2, owner: 'red', type: 'advisor' });
    expect(getLegalMovesForPiece(state, advisor)).toHaveLength(4);

    // 红相在 (5, 4)，可过河走到 (3, 2) 和 (3, 6)
    const elephant = putPiece(state, { id: 2, row: 5, col: 4, owner: 'red', type: 'elephant' });
    // 堵住左上象眼 (4, 3)
    putPiece(state, { id: 3, row: 4, col: 3, owner: 'black', type: 'soldier' });
    const eleMoves = getLegalMovesForPiece(state, elephant);
    expect(eleMoves.some((m) => m.row === 3 && m.col === 2)).toBe(false); // 被塞象眼
    expect(eleMoves.some((m) => m.row === 3 && m.col === 6)).toBe(true); // 成功过河
  });

  it('盲吃对方暗将直接获胜；误杀己方暗将直接判负', () => {
    // 1. 盲吃敌方暗将 -> 红胜
    const s1 = createEmptyState('red');
    putPiece(s1, { id: 1, row: 5, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(s1, {
      id: 2,
      row: 0,
      col: 0,
      owner: 'black',
      type: 'king',
      slotSide: 'black',
      slotType: 'chariot',
      revealed: false,
    });
    const r1 = applyMove(s1, { row: 5, col: 0 }, { row: 0, col: 0 });
    expect(r1.winner).toBe('red');
    expect(r1.lastEvents.some((e) => e.kind === 'win_blind_king')).toBe(true);

    // 2. 误杀己方藏在黑方半场的暗帅 -> 黑胜
    const s2 = createEmptyState('red');
    putPiece(s2, { id: 1, row: 5, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(s2, {
      id: 2,
      row: 0,
      col: 0,
      owner: 'red',
      type: 'king',
      slotSide: 'black',
      slotType: 'chariot',
      revealed: false,
    });
    const r2 = applyMove(s2, { row: 5, col: 0 }, { row: 0, col: 0 });
    expect(r2.winner).toBe('black');
    expect(r2.lastEvents.some((e) => e.kind === 'lose_self_king')).toBe(true);
  });

  it('将帅照面（飞将）可直接跨盘吃将获胜', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(8, 4);
    state.palaces.black = computeDynamicPalace(1, 4);
    putPiece(state, { id: 1, row: 8, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 1, col: 4, owner: 'black', type: 'king', revealed: true });

    const next = applyMove(state, { row: 8, col: 4 }, { row: 1, col: 4 });
    expect(next.winner).toBe('red');
    expect(next.lastEvents.some((e) => e.kind === 'win_flying_general')).toBe(true);
  });

  it('同行照面同样算照将：横向飞将可直接吃将获胜，有阻隔或主动送照面则不行', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(4, 3);
    state.palaces.black = computeDynamicPalace(4, 5);
    putPiece(state, { id: 1, row: 4, col: 3, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 4, col: 5, owner: 'black', type: 'king', revealed: true });

    // 同行无阻隔：双方都被照将，且红方可以横向飞将斩首
    expect(isSideInCheck(state, 'red')).toBe(true);
    expect(isSideInCheck(state, 'black')).toBe(true);
    expect(getCheckingPieces(state, 'red').map((p) => p.id)).toEqual([2]);

    const next = applyMove(state, { row: 4, col: 3 }, { row: 4, col: 5 });
    expect(next.winner).toBe('red');
    expect(next.lastEvents.some((e) => e.kind === 'win_flying_general')).toBe(true);

    // 同行中间有棋子阻隔：不算照将，也不能横向飞将
    const blocked = createEmptyState('red');
    blocked.palaces.red = computeDynamicPalace(4, 3);
    blocked.palaces.black = computeDynamicPalace(4, 5);
    putPiece(blocked, { id: 1, row: 4, col: 3, owner: 'red', type: 'king', revealed: true });
    putPiece(blocked, { id: 2, row: 4, col: 5, owner: 'black', type: 'king', revealed: true });
    putPiece(blocked, { id: 3, row: 4, col: 4, owner: 'black', type: 'soldier', revealed: true });
    expect(isSideInCheck(blocked, 'red')).toBe(false);
    expect(isSideInCheck(blocked, 'black')).toBe(false);
    expect(
      getLegalMovesForPiece(blocked, blocked.board[4][3]!).some((m) => m.row === 4 && m.col === 5)
    ).toBe(false);

    // 主动走成同行照面属于送将，必须被过滤
    const approach = createEmptyState('red');
    approach.palaces.red = computeDynamicPalace(3, 3);
    approach.palaces.black = computeDynamicPalace(4, 5);
    putPiece(approach, { id: 1, row: 3, col: 3, owner: 'red', type: 'king', revealed: true });
    putPiece(approach, { id: 2, row: 4, col: 5, owner: 'black', type: 'king', revealed: true });
    expect(
      getLegalMovesForPiece(approach, approach.board[3][3]!).some(
        (m) => m.row === 4 && m.col === 3
      )
    ).toBe(false);
  });

  it('AI 在三种难度下都能快速返回合法走法', () => {
    const state = createInitialState(() => 0.25);
    for (const diff of ['easy', 'medium', 'hard'] as const) {
      const move = chooseAiMove(state, diff, () => 0.5);
      expect(move).not.toBeNull();
      const legal = getAllLegalMoves(state, 'red');
      expect(
        legal.some(
          (m) =>
            m.from.row === move!.from.row &&
            m.from.col === move!.from.col &&
            m.to.row === move!.to.row &&
            m.to.col === move!.to.col
        )
      ).toBe(true);
    }
  });

  it('复现对局终局：黑马吃炮架无法解将，不能走子；红傌落位即直接绝杀将死', () => {
    // 复现用户对局 #57 局面（1-indexed 转 0-indexed）：
    // 黑将在 (5,7) => (4,6)，动态九宫格由 #1 (6,9) => (5,8) 生成：rows 4..6, cols 6..8
    // 红炮在 (5,4) => (4,3)，红俥在 (6,6) => (5,5)，红傌从 (6,3) => (5,2) 跳到 (5,5) => (4,4)
    // 黑馬在 (3,4) => (2,3)，黑車在 (3,5) => (2,4)
    const state = createEmptyState('red');
    state.palaces.black = computeDynamicPalace(5, 8);
    putPiece(state, { id: 1, row: 4, col: 6, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 4, col: 3, owner: 'red', type: 'cannon', revealed: true });
    putPiece(state, { id: 3, row: 5, col: 5, owner: 'red', type: 'chariot', revealed: true });
    putPiece(state, { id: 4, row: 5, col: 2, owner: 'red', type: 'horse', revealed: true });
    putPiece(state, { id: 5, row: 2, col: 3, owner: 'black', type: 'horse', revealed: true });
    putPiece(state, { id: 6, row: 2, col: 4, owner: 'black', type: 'chariot', revealed: true });

    // 红傌 (5,2) -> (4,4) 构成炮架将军，且黑方所有走法均无法解将，直接判红方绝杀获胜！
    const next = applyMove(state, { row: 5, col: 2 }, { row: 4, col: 4 });
    expect(next.inCheck.black).toBe(true);
    expect(next.winner).toBe('red');
    expect(next.lastEvents.some((e) => e.kind === 'win_checkmate')).toBe(true);
    expect(next.lastMove?.notation).toContain('[绝杀]');

    // 即使单独检查黑马在 (2,3) 面对炮将时的合法步数，也不能跳 (4,4) 吃红傌（吃掉后自己仍是炮架）
    const checkOnlyState = createEmptyState('black');
    checkOnlyState.palaces.black = computeDynamicPalace(5, 8);
    putPiece(checkOnlyState, { id: 1, row: 4, col: 6, owner: 'black', type: 'king', revealed: true });
    putPiece(checkOnlyState, { id: 2, row: 4, col: 3, owner: 'red', type: 'cannon', revealed: true });
    putPiece(checkOnlyState, { id: 4, row: 4, col: 4, owner: 'red', type: 'horse', revealed: true });
    const blackHorse = putPiece(checkOnlyState, {
      id: 5,
      row: 2,
      col: 3,
      owner: 'black',
      type: 'horse',
      revealed: true,
    });
    const horseMoves = getLegalMovesForPiece(checkOnlyState, blackHorse);
    expect(horseMoves).toHaveLength(0);
    // 而黑将可以避让到 (5,6)（此时没有红俥封锁第 5 行，且红傌在 (4,4) 攻击 (5,6) 吗？马腿(4,5)空所以也攻(5,6)）
    // 但黑将也不能走到 (4,7)（仍在炮线），所以此局面依然无解
    expect(getAllLegalMoves(checkOnlyState, 'black')).toHaveLength(0);
  });

  it('被将军时仅允许解将走法：可吃将军子、垫子阻断或老将躲避，禁止无关走法与送将', () => {
    const state = createEmptyState('black');
    state.palaces.black = computeDynamicPalace(1, 4);
    putPiece(state, { id: 1, row: 0, col: 4, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 5, col: 4, owner: 'red', type: 'chariot', revealed: true });
    const blackChariot = putPiece(state, {
      id: 3,
      row: 2,
      col: 1,
      owner: 'black',
      type: 'chariot',
      revealed: true,
    });
    const blackHorse = putPiece(state, {
      id: 4,
      row: 0,
      col: 0,
      owner: 'black',
      type: 'horse',
      revealed: true,
    });

    // 黑马完全无法解将 -> 0 合法步
    expect(getLegalMovesForPiece(state, blackHorse)).toHaveLength(0);
    // 黑车只能横移到 (2,4) 垫将
    expect(getLegalMovesForPiece(state, blackChariot)).toEqual([{ row: 2, col: 4 }]);
    // 黑将只能避开第 4 列，走到 (0,3) 或 (0,5)（不能走到 (1,4) 仍在车线）
    const kingMoves = getLegalMovesForPiece(state, state.board[0][4]!);
    expect(kingMoves).toEqual(
      expect.arrayContaining([
        { row: 0, col: 3 },
        { row: 0, col: 5 },
      ])
    );
    expect(kingMoves).toHaveLength(2);
  });

  it('反水翻子自曝明将且无解时，立即判绝杀对方获胜，无需等吃将', () => {
    // 复现用户对局 #12 局面（0-indexed）：黑方揭兵位 (3,2)->(4,2) 翻出红俥（反水），
    // 黑将 (6,2) 被 (4,2) 红俥沿第 2 列将军；(5,2)/(7,2) 仍在车线，
    // (6,1) 又被 (2,1) 红俥封锁，黑方无任何解法 -> 立即判红方绝杀获胜。
    const state = createEmptyState('black');
    state.palaces.black = computeDynamicPalace(6, 1);
    putPiece(state, { id: 1, row: 6, col: 2, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 2, col: 1, owner: 'red', type: 'chariot', revealed: true });
    putPiece(state, {
      id: 3,
      row: 3,
      col: 2,
      owner: 'red',
      type: 'chariot',
      slotSide: 'black',
      slotType: 'soldier',
      revealed: false,
    });

    const next = applyMove(state, { row: 3, col: 2 }, { row: 4, col: 2 });
    expect(next.inCheck.black).toBe(true);
    expect(next.winner).toBe('red');
    expect(next.lastEvents.some((e) => e.kind === 'win_checkmate')).toBe(true);
    expect(next.lastMove?.notation).toContain('[反水]');
    expect(next.lastMove?.notation).toContain('[绝杀]');
  });

  it('轮走方可一步斩首自曝敌将时，立即判自曝方负，无需等实际吃将', () => {
    // 复现用户对局 #33 局面（0-indexed）：红方揭象位 (9,6)->(7,4) 翻出黑車（反水），
    // 红帅 (3,4) 沿第 4 列直接暴露在黑車 (7,4) 火力下；红帅虽仍可逃 (3,3)/(3,5)，
    // 但黑方可一步吃帅 -> 立即判红方负。
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(4, 4);
    putPiece(state, { id: 1, row: 3, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 3, col: 2, owner: 'black', type: 'soldier', revealed: true });
    putPiece(state, {
      id: 3,
      row: 9,
      col: 6,
      owner: 'black',
      type: 'chariot',
      slotSide: 'red',
      slotType: 'elephant',
      revealed: false,
    });

    const next = applyMove(state, { row: 9, col: 6 }, { row: 7, col: 4 });
    expect(next.inCheck.red).toBe(true);
    // 红帅仍有逃步（不走“无解绝杀”分支），但黑方一步斩首直接终局
    expect(getLegalMovesForPiece(next, next.board[3][4]!).length).toBeGreaterThan(0);
    expect(next.winner).toBe('black');
    expect(next.lastEvents.some((e) => e.kind === 'win_exposed_king')).toBe(true);
    expect(next.lastMove?.notation).toContain('[反水]');
    expect(next.lastMove?.notation).toContain('[自曝斩首]');
  });

  it('火力被阻隔、明将未自曝时不作斩首裁决，对局继续', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(4, 4);
    putPiece(state, { id: 1, row: 3, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 5, col: 4, owner: 'black', type: 'soldier', revealed: true });
    putPiece(state, {
      id: 3,
      row: 9,
      col: 6,
      owner: 'black',
      type: 'chariot',
      slotSide: 'red',
      slotType: 'elephant',
      revealed: false,
    });

    const next = applyMove(state, { row: 9, col: 6 }, { row: 7, col: 4 });
    expect(next.inCheck.red).toBe(false);
    expect(next.winner).toBeNull();
  });

  it('翻子随机出生导致将帅照面时，立即判自曝方负（自动飞将）', () => {
    // 红方翻出己方帅恰好与黑将同列无阻隔照面：黑方可一步飞将斩首 -> 立即判红负
    const state = createEmptyState('red');
    state.palaces.black = computeDynamicPalace(1, 4);
    putPiece(state, { id: 1, row: 1, col: 4, owner: 'black', type: 'king', revealed: true });
    putPiece(state, {
      id: 2,
      row: 9,
      col: 4,
      owner: 'red',
      type: 'king',
      slotSide: 'red',
      slotType: 'chariot',
      revealed: false,
    });

    const next = applyMove(state, { row: 9, col: 4 }, { row: 5, col: 4 });
    expect(next.inCheck.red).toBe(true);
    expect(next.winner).toBe('black');
    expect(next.lastEvents.some((e) => e.kind === 'win_flying_general')).toBe(true);
    expect(next.lastMove?.notation).toContain('[飞将]');
  });

  it('禁止送将与将帅照面（含白脸将绝杀与牵制子不可离位）', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(8, 4);
    state.palaces.black = computeDynamicPalace(1, 4);
    putPiece(state, { id: 1, row: 8, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });
    // 红车在 (1, 0) 封住第 1 行，红另一车从 (2, 8) -> (0, 8) 将军形成白脸将绝杀
    putPiece(state, { id: 3, row: 1, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(state, { id: 4, row: 2, col: 8, owner: 'red', type: 'chariot', revealed: true });

    // 黑将无法向右走到 (0,4)（会与红帅 (8,4) 照面），也无法下移到 (1,3)（红车封锁）
    const next = applyMove(state, { row: 2, col: 8 }, { row: 0, col: 8 });
    expect(next.winner).toBe('red');
    expect(next.lastEvents.some((e) => e.kind === 'win_checkmate')).toBe(true);

    // 验证牵制：双方明将同列，中间仅有己方暗子阻挡时，该暗子不能离开该列
    const pinState = createEmptyState('red');
    pinState.palaces.red = computeDynamicPalace(8, 4);
    pinState.palaces.black = computeDynamicPalace(1, 4);
    putPiece(pinState, { id: 1, row: 8, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(pinState, { id: 2, row: 1, col: 4, owner: 'black', type: 'king', revealed: true });
    const pinnedDark = putPiece(pinState, {
      id: 3,
      row: 6,
      col: 4,
      owner: 'black', // 哪怕里面藏着黑子，也绝不泄漏身份
      type: 'chariot',
      slotSide: 'red',
      slotType: 'chariot',
      revealed: false,
    });
    const pinnedMoves = getLegalMovesForPiece(pinState, pinnedDark);
    // 只能沿第 4 列直走，不能横移离开第 4 列
    expect(pinnedMoves.every((m) => m.col === 4)).toBe(true);
    expect(pinnedMoves.length).toBeGreaterThan(0);
  });

  it('困毙判定：未被将军但所有走法都会送将时，立即判对方困毙获胜', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(8, 4);
    state.palaces.black = computeDynamicPalace(1, 4);
    putPiece(state, { id: 1, row: 8, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });
    // 红车从 (2, 0) 移动到 (1, 0) 封住第 1 行；同时红帅在 (8, 4) 封住第 4 列
    // 黑将未被将军，但 (0, 4) 照面、(1, 3) 送车，无合法走法 -> 红方困毙胜！
    putPiece(state, { id: 3, row: 2, col: 0, owner: 'red', type: 'chariot', revealed: true });

    const next = applyMove(state, { row: 2, col: 0 }, { row: 1, col: 0 });
    expect(next.inCheck.black).toBe(false);
    expect(next.winner).toBe('red');
    expect(next.lastEvents.some((e) => e.kind === 'win_no_moves')).toBe(true);
    expect(next.lastMove?.notation).toContain('[困毙]');
  });

  it('快速攻击检测 isSquareAttackedBySide 与暴力伪合法走法在随机盘面上 100% 等价', () => {
    let seed = 1234567;
    const rng = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 0x100000000;
    };

    const bruteAttacked = (
      s: GameState,
      tr: number,
      tc: number,
      attackerSide: Side
    ): boolean => {
      for (let r = 0; r < BOARD_ROWS; r++) {
        for (let c = 0; c < BOARD_COLS; c++) {
          const p = s.board[r][c];
          if (!p || getApparentSide(p) !== attackerSide) continue;
          const moves = getPseudoLegalMovesForPiece(s, p);
          if (moves.some((m) => m.row === tr && m.col === tc)) {
            return true;
          }
        }
      }
      return false;
    };

    for (let trial = 0; trial < 80; trial++) {
      let s = createInitialState(rng);
      // 随机推进若干步以制造明暗混杂与动态九宫格局面
      for (let step = 0; step < 25 && !s.winner; step++) {
        const all = getAllLegalMoves(s, s.turn);
        if (all.length === 0) break;
        const pick = all[Math.floor(rng() * all.length)];
        s = applyMove(s, pick.from, pick.to);
      }

      for (const side of ['red', 'black'] as const) {
        const attacker = oppositeSide(side);
        // 检验盘面上所有非空格（含明将、明子、双方暗子）的吃子攻击判定是否 100% 一致
        for (let r = 0; r < BOARD_ROWS; r++) {
          for (let c = 0; c < BOARD_COLS; c++) {
            const p = s.board[r][c];
            if (!p) continue;
            expect(isSquareAttackedBySide(s, r, c, attacker)).toBe(
              bruteAttacked(s, r, c, attacker)
            );
          }
        }
        // 同时检验 isSideInCheck
        expect(isSideInCheck(s, side)).toBe(
          s.board.flat().some(
            (p) =>
              p &&
              p.revealed &&
              p.owner === side &&
              p.type === 'king' &&
              bruteAttacked(s, p.row, p.col, attacker)
          )
        );
      }
    }
  });

  it('AI 在有一步绝杀时能够直接走出将死走法', () => {
    const state = createEmptyState('red');
    state.palaces.black = computeDynamicPalace(5, 8);
    putPiece(state, { id: 1, row: 4, col: 6, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 4, col: 3, owner: 'red', type: 'cannon', revealed: true });
    putPiece(state, { id: 3, row: 5, col: 5, owner: 'red', type: 'chariot', revealed: true });
    putPiece(state, { id: 4, row: 5, col: 2, owner: 'red', type: 'horse', revealed: true });
    putPiece(state, { id: 5, row: 2, col: 3, owner: 'black', type: 'horse', revealed: true });

    const mv = chooseAiMove(state, 'medium', () => 0.5);
    expect(mv).not.toBeNull();
    const after = applyMove(state, mv!.from, mv!.to);
    expect(after.winner).toBe('red');
    expect(after.lastEvents.some((e) => e.kind === 'win_checkmate')).toBe(true);
  });

  it('威胁来源分析：准确标出将军暗子、暗马封锁格与将帅照面来源', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(1, 4);
    state.palaces.black = computeDynamicPalace(7, 4);

    const redKing = putPiece(state, { id: 1, row: 1, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 7, col: 5, owner: 'black', type: 'king', revealed: true });
    // (0,3) 黑方暗士位正在将军红帅；(0,1) 与 (0,7) 黑方暗马位封锁 (1,3) 与 (1,5)
    putPiece(state, {
      id: 3,
      row: 0,
      col: 3,
      owner: 'red', // 隐藏身份是红子，也不应影响公开攻击判定
      type: 'soldier',
      slotSide: 'black',
      slotType: 'advisor',
      revealed: false,
    });
    putPiece(state, {
      id: 4,
      row: 0,
      col: 1,
      owner: 'red',
      type: 'soldier',
      slotSide: 'black',
      slotType: 'horse',
      revealed: false,
    });
    putPiece(state, {
      id: 5,
      row: 0,
      col: 7,
      owner: 'black',
      type: 'chariot',
      slotSide: 'black',
      slotType: 'horse',
      revealed: false,
    });

    // 当前将军来源应是 (0,3) 暗士
    const checkers = getCheckingPieces(state, 'red');
    expect(checkers.map((p) => p.id)).toEqual([3]);

    // 红帅左移 (1,3) 应被 (0,1) 暗马封锁
    const leftThreat = getBlockedMoveThreats(state, redKing, { row: 1, col: 3 });
    expect(leftThreat?.kingPos).toEqual({ row: 1, col: 3 });
    expect(leftThreat?.attackers.map((p) => p.id)).toEqual([4]);

    // 红帅右移 (1,5) 同时被 (0,7) 暗马与 (7,5) 黑将照面封锁
    const rightThreat = getBlockedMoveThreats(state, redKing, { row: 1, col: 5 });
    expect(rightThreat?.kingPos).toEqual({ row: 1, col: 5 });
    expect(rightThreat?.attackers.map((p) => p.id).sort()).toEqual([2, 5]);
  });

  it('普通三次重复局面判和', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(9, 4);
    state.palaces.black = computeDynamicPalace(0, 3);
    putPiece(state, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });

    const moves: Array<[Coord, Coord]> = [
      [{ row: 9, col: 4 }, { row: 9, col: 5 }],
      [{ row: 0, col: 3 }, { row: 0, col: 2 }],
      [{ row: 9, col: 5 }, { row: 9, col: 4 }],
      [{ row: 0, col: 2 }, { row: 0, col: 3 }],
      [{ row: 9, col: 4 }, { row: 9, col: 5 }],
      [{ row: 0, col: 3 }, { row: 0, col: 2 }],
      [{ row: 9, col: 5 }, { row: 9, col: 4 }],
      [{ row: 0, col: 2 }, { row: 0, col: 3 }],
    ];

    let s = state;
    for (const [from, to] of moves) {
      s = applyMove(s, from, to);
    }

    expect(s.winner).toBeNull();
    expect(s.draw).toBe(true);
    expect(s.drawReason).toContain('三次');
    expect(s.lastEvents.some((e) => e.kind === 'draw_repetition')).toBe(true);
    expect(s.lastMove?.notation).toContain('[和棋]');
  });

  it('长捉判和：一方连续威胁同一敌子、对方连续逃避，三次重复后判和', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(9, 0);
    state.palaces.black = computeDynamicPalace(0, 8);
    putPiece(state, { id: 1, row: 9, col: 0, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 8, owner: 'black', type: 'king', revealed: true });
    // 红车在两条竖线之间来回，始终威胁同一名黑卒；黑卒左右逃避
    putPiece(state, { id: 3, row: 4, col: 2, owner: 'red', type: 'chariot', revealed: true });
    putPiece(state, { id: 4, row: 5, col: 1, owner: 'black', type: 'soldier', revealed: true });

    const moves: Array<[Coord, Coord]> = [
      [{ row: 4, col: 2 }, { row: 4, col: 1 }],
      [{ row: 5, col: 1 }, { row: 5, col: 2 }],
      [{ row: 4, col: 1 }, { row: 4, col: 2 }],
      [{ row: 5, col: 2 }, { row: 5, col: 1 }],
      [{ row: 4, col: 2 }, { row: 4, col: 1 }],
      [{ row: 5, col: 1 }, { row: 5, col: 2 }],
      [{ row: 4, col: 1 }, { row: 4, col: 2 }],
      [{ row: 5, col: 2 }, { row: 5, col: 1 }],
    ];

    let s = state;
    for (const [from, to] of moves) {
      s = applyMove(s, from, to);
    }

    expect(s.winner).toBeNull();
    expect(s.draw).toBe(true);
    expect(s.drawReason).toContain('长捉');
    expect(s.lastEvents.some((e) => e.kind === 'draw_perpetual_chase')).toBe(true);
  });

  it('长将判负：循环内一方每步将军，三次重复后判长将方负', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(9, 5);
    state.palaces.black = computeDynamicPalace(0, 3);
    putPiece(state, { id: 1, row: 9, col: 5, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });
    // 红车沿两列来回将军，黑将左右躲避
    putPiece(state, { id: 3, row: 2, col: 2, owner: 'red', type: 'chariot', revealed: true });

    const moves: Array<[Coord, Coord]> = [
      [{ row: 2, col: 2 }, { row: 2, col: 3 }],
      [{ row: 0, col: 3 }, { row: 0, col: 4 }],
      [{ row: 2, col: 3 }, { row: 2, col: 4 }],
      [{ row: 0, col: 4 }, { row: 0, col: 3 }],
      [{ row: 2, col: 4 }, { row: 2, col: 3 }],
      [{ row: 0, col: 3 }, { row: 0, col: 4 }],
      [{ row: 2, col: 3 }, { row: 2, col: 4 }],
      [{ row: 0, col: 4 }, { row: 0, col: 3 }],
      [{ row: 2, col: 4 }, { row: 2, col: 3 }],
    ];

    let s = state;
    for (const [from, to] of moves) {
      s = applyMove(s, from, to);
    }

    expect(s.draw).toBe(false);
    expect(s.winner).toBe('black');
    expect(s.winReason).toContain('长将');
    expect(s.lastEvents.some((e) => e.kind === 'lose_perpetual_check')).toBe(true);
    expect(s.lastMove?.notation).toContain('[长将判负]');
  });

  it('自然限着：120 步无吃子且无翻子判和', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(9, 4);
    state.palaces.black = computeDynamicPalace(0, 3);
    putPiece(state, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });
    state.moveCount = 119;
    state.lastProgressPly = 0;

    const next = applyMove(state, { row: 9, col: 4 }, { row: 9, col: 5 });

    expect(next.winner).toBeNull();
    expect(next.draw).toBe(true);
    expect(next.drawReason).toContain('自然限着');
    expect(next.lastEvents.some((e) => e.kind === 'draw_natural_limit')).toBe(true);
  });

  it('长将提前预警：提前 4 步（第 2 次重复）即触发预警，最后 1 步升级为紧急警告并标出危险走法', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(9, 5);
    state.palaces.black = computeDynamicPalace(0, 3);
    putPiece(state, { id: 1, row: 9, col: 5, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 3, row: 2, col: 2, owner: 'red', type: 'chariot', revealed: true });

    const moves: Array<[Coord, Coord]> = [
      [{ row: 2, col: 2 }, { row: 2, col: 3 }], // #1
      [{ row: 0, col: 3 }, { row: 0, col: 4 }], // #2
      [{ row: 2, col: 3 }, { row: 2, col: 4 }], // #3
      [{ row: 0, col: 4 }, { row: 0, col: 3 }], // #4
      [{ row: 2, col: 4 }, { row: 2, col: 3 }], // #5 (第2次重复，距判负还剩4步)
      [{ row: 0, col: 3 }, { row: 0, col: 4 }], // #6 (距判负还剩3步)
      [{ row: 2, col: 3 }, { row: 2, col: 4 }], // #7 (距判负还剩2步)
      [{ row: 0, col: 4 }, { row: 0, col: 3 }], // #8 (距判负仅剩1步)
      [{ row: 2, col: 4 }, { row: 2, col: 3 }], // #9 (触发长将判负)
    ];

    let s = state;
    // 前 4 步尚未构成重复，不应误报
    for (let i = 0; i < 4; i++) {
      s = applyMove(s, moves[i][0], moves[i][1]);
      expect(getRuleWarning(s)).toBeNull();
    }

    // 第 5、6、7 步（提前 4、3、2 步）应持续发出长将预警
    for (let i = 4; i < 7; i++) {
      s = applyMove(s, moves[i][0], moves[i][1]);
      const warn = getRuleWarning(s);
      expect(warn).not.toBeNull();
      expect(warn?.kind).toBe('lose_perpetual_check');
      expect(warn?.urgency).toBe('upcoming');
      expect(warn?.tone).toBe('danger');
      expect(warn?.losingSide).toBe('red');
      expect(warn?.repetitionCount).toBe(2);
      expect(warn?.triggerMoves).toHaveLength(0);
    }

    // 第 8 步（提前 1 步，轮到红方）：升级为紧急警告并精确标出 (2,4)->(2,3)
    s = applyMove(s, moves[7][0], moves[7][1]);
    const imminent = getRuleWarning(s);
    expect(imminent).not.toBeNull();
    expect(imminent?.kind).toBe('lose_perpetual_check');
    expect(imminent?.urgency).toBe('imminent');
    expect(imminent?.tone).toBe('danger');
    expect(imminent?.losingSide).toBe('red');
    expect(imminent?.triggerMoves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: { row: 2, col: 4 },
          to: { row: 2, col: 3 },
          kind: 'lose_perpetual_check',
          winner: 'black',
        }),
      ])
    );

    // 若红方此时变着不重复（如车平 (2,5)），预警立即解除
    const deviated = applyMove(s, { row: 2, col: 4 }, { row: 2, col: 5 });
    expect(deviated.winner).toBeNull();
    expect(getRuleWarning(deviated)).toBeNull();

    // 若红方坚持走危险步 #9，立即触发长将判负且终局后预警清空
    const ended = applyMove(s, moves[8][0], moves[8][1]);
    expect(ended.winner).toBe('black');
    expect(getRuleWarning(ended)).toBeNull();
  });

  it('长捉与普通三次重复提前预警：第 2 次重复起持续提示，最后 1 步标出触发和棋的落点', () => {
    // 1. 长捉场景
    const chaseState = createEmptyState('red');
    chaseState.palaces.red = computeDynamicPalace(9, 0);
    chaseState.palaces.black = computeDynamicPalace(0, 8);
    putPiece(chaseState, { id: 1, row: 9, col: 0, owner: 'red', type: 'king', revealed: true });
    putPiece(chaseState, { id: 2, row: 0, col: 8, owner: 'black', type: 'king', revealed: true });
    putPiece(chaseState, { id: 3, row: 4, col: 2, owner: 'red', type: 'chariot', revealed: true });
    putPiece(chaseState, { id: 4, row: 5, col: 1, owner: 'black', type: 'soldier', revealed: true });

    const chaseMoves: Array<[Coord, Coord]> = [
      [{ row: 4, col: 2 }, { row: 4, col: 1 }],
      [{ row: 5, col: 1 }, { row: 5, col: 2 }],
      [{ row: 4, col: 1 }, { row: 4, col: 2 }],
      [{ row: 5, col: 2 }, { row: 5, col: 1 }], // #4: 第2次重复（提前4步）
      [{ row: 4, col: 2 }, { row: 4, col: 1 }], // #5
      [{ row: 5, col: 1 }, { row: 5, col: 2 }], // #6
      [{ row: 4, col: 1 }, { row: 4, col: 2 }], // #7: 提前1步，轮到黑方
    ];

    let cs = chaseState;
    for (let i = 0; i < 4; i++) {
      cs = applyMove(cs, chaseMoves[i][0], chaseMoves[i][1]);
    }
    const chaseUpcoming = getRuleWarning(cs);
    expect(chaseUpcoming?.kind).toBe('draw_perpetual_chase');
    expect(chaseUpcoming?.urgency).toBe('upcoming');
    expect(chaseUpcoming?.tone).toBe('warning');
    expect(chaseUpcoming?.chaseActor).toBe('红方长捉');

    for (let i = 4; i < 7; i++) {
      cs = applyMove(cs, chaseMoves[i][0], chaseMoves[i][1]);
    }
    const chaseImminent = getRuleWarning(cs);
    expect(chaseImminent?.kind).toBe('draw_perpetual_chase');
    expect(chaseImminent?.urgency).toBe('imminent');
    expect(chaseImminent?.chaseActor).toBe('红方长捉');
    expect(chaseImminent?.triggerMoves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: { row: 5, col: 2 },
          to: { row: 5, col: 1 },
          kind: 'draw_perpetual_chase',
          winner: null,
        }),
      ])
    );

    // 2. 普通三次重复场景
    const repState = createEmptyState('red');
    repState.palaces.red = computeDynamicPalace(9, 4);
    repState.palaces.black = computeDynamicPalace(0, 3);
    putPiece(repState, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(repState, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });

    const repMoves: Array<[Coord, Coord]> = [
      [{ row: 9, col: 4 }, { row: 9, col: 5 }],
      [{ row: 0, col: 3 }, { row: 0, col: 2 }],
      [{ row: 9, col: 5 }, { row: 9, col: 4 }],
      [{ row: 0, col: 2 }, { row: 0, col: 3 }], // #4: 提前4步
      [{ row: 9, col: 4 }, { row: 9, col: 5 }], // #5
      [{ row: 0, col: 3 }, { row: 0, col: 2 }], // #6
      [{ row: 9, col: 5 }, { row: 9, col: 4 }], // #7: 提前1步
    ];

    let rs = repState;
    for (let i = 0; i < 4; i++) {
      rs = applyMove(rs, repMoves[i][0], repMoves[i][1]);
    }
    expect(getRuleWarning(rs)?.kind).toBe('draw_repetition');
    expect(getRuleWarning(rs)?.urgency).toBe('upcoming');

    for (let i = 4; i < 7; i++) {
      rs = applyMove(rs, repMoves[i][0], repMoves[i][1]);
    }
    const repImminent = getRuleWarning(rs);
    expect(repImminent?.kind).toBe('draw_repetition');
    expect(repImminent?.urgency).toBe('imminent');
    expect(repImminent?.triggerMoves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: { row: 0, col: 2 },
          to: { row: 0, col: 3 },
          kind: 'draw_repetition',
          winner: null,
        }),
      ])
    );
  });

  it('自然限着提前预警：剩余 ≤ 10 步开始倒计时提示，最后 1 步升级为紧急预警，吃子或翻子后解除', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(9, 4);
    state.palaces.black = computeDynamicPalace(0, 3);
    putPiece(state, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 2, row: 0, col: 3, owner: 'black', type: 'king', revealed: true });
    putPiece(state, {
      id: 3,
      row: 6,
      col: 0,
      owner: 'red',
      type: 'soldier',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });

    // 剩余 11 步时不提示
    state.moveCount = NATURAL_LIMIT_PLIES - NATURAL_LIMIT_WARN_PLIES - 1;
    state.lastProgressPly = 0;
    expect(getRuleWarning(state)).toBeNull();

    // 剩余 10 步时开始 upcoming 提示
    state.moveCount = NATURAL_LIMIT_PLIES - NATURAL_LIMIT_WARN_PLIES;
    const tenLeft = getRuleWarning(state);
    expect(tenLeft?.kind).toBe('draw_natural_limit');
    expect(tenLeft?.urgency).toBe('upcoming');
    expect(tenLeft?.remainingPlies).toBe(NATURAL_LIMIT_WARN_PLIES);

    // 剩余 1 步时升级为 imminent 预警
    state.moveCount = NATURAL_LIMIT_PLIES - 1;
    const oneLeft = getRuleWarning(state);
    expect(oneLeft?.kind).toBe('draw_natural_limit');
    expect(oneLeft?.urgency).toBe('imminent');
    expect(oneLeft?.remainingPlies).toBe(1);

    // 走一步翻暗子（有进展）后，不判和且预警立刻清除
    const progressed = applyMove(state, { row: 6, col: 0 }, { row: 5, col: 0 });
    expect(progressed.draw).toBe(false);
    expect(getRuleWarning(progressed)).toBeNull();
  });

  it('长将判负时机：应将方落子凑够第 3 次重复时不直接判长将方负，须留给长将方变着机会', () => {
    // 复现 m25 对局第 17-26 步的核心结构：
    // 红帅在 (1,3)（九宫 rows 0..2, cols 3..5），黑将在 (3,0)，黑马在 (4,4) 来回 (2,5)<->(4,4) 长将红帅
    const state = createEmptyState('black');
    state.palaces.red = computeDynamicPalace(1, 4);
    state.palaces.black = computeDynamicPalace(3, 0);
    putPiece(state, { id: 1, row: 3, col: 0, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 6, row: 1, col: 3, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 14, row: 4, col: 4, owner: 'black', type: 'horse', revealed: true });
    // 给黑方放一个无关明子，确保黑方有变着空间
    putPiece(state, { id: 8, row: 2, col: 6, owner: 'black', type: 'soldier', revealed: true });

    const moves: Array<[Coord, Coord]> = [
      [{ row: 4, col: 4 }, { row: 2, col: 5 }], // #1 黑马将军
      [{ row: 1, col: 3 }, { row: 2, col: 3 }], // #2 红帅应将
      [{ row: 2, col: 5 }, { row: 4, col: 4 }], // #3 黑马将军
      [{ row: 2, col: 3 }, { row: 1, col: 3 }], // #4 红帅应将（初始局面第2次出现）
      [{ row: 4, col: 4 }, { row: 2, col: 5 }], // #5 黑马将军
      [{ row: 1, col: 3 }, { row: 2, col: 3 }], // #6 红帅应将
      [{ row: 2, col: 5 }, { row: 4, col: 4 }], // #7 黑马将军
      [{ row: 2, col: 3 }, { row: 1, col: 3 }], // #8 红帅应将（初始局面第3次出现！）
    ];

    let s = state;
    for (const [from, to] of moves) {
      s = applyMove(s, from, to);
    }

    // 第 8 步是红方（应将方）走的，不能在红方回合直接判黑方负
    expect(s.winner).toBeNull();
    expect(s.draw).toBe(false);
    expect(s.turn).toBe('black');

    // 轮到黑方时应弹出紧急长将警告，精确标出继续重复将军的危险步 (4,4)->(2,5)
    const warn = getRuleWarning(s);
    expect(warn?.kind).toBe('lose_perpetual_check');
    expect(warn?.urgency).toBe('imminent');
    expect(warn?.losingSide).toBe('black');
    expect(warn?.triggerMoves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: { row: 4, col: 4 },
          to: { row: 2, col: 5 },
          kind: 'lose_perpetual_check',
          winner: 'red',
        }),
      ])
    );

    // 若黑方变招（如移动黑卒），对局正常继续且预警解除
    const deviated = applyMove(s, { row: 2, col: 6 }, { row: 3, col: 6 });
    expect(deviated.winner).toBeNull();
    expect(deviated.draw).toBe(false);
    expect(getRuleWarning(deviated)).toBeNull();

    // 若黑方坚持继续重复将军 (4,4)->(2,5)，此时由长将方落子触发长将判负
    const persisted = applyMove(s, { row: 4, col: 4 }, { row: 2, col: 5 });
    expect(persisted.winner).toBe('red');
    expect(persisted.lastEvents.some((e) => e.kind === 'lose_perpetual_check')).toBe(true);
  });

  it('AI 应主动规避长将判负，不会在有其他合法走法时走出自杀式长将', () => {
    // 复用上述长将临界局面：轮到黑方，若再走 (4,4)->(2,5) 将立刻长将判负
    const state = createEmptyState('black');
    state.palaces.red = computeDynamicPalace(1, 4);
    state.palaces.black = computeDynamicPalace(3, 0);
    putPiece(state, { id: 1, row: 3, col: 0, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 6, row: 1, col: 3, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 14, row: 4, col: 4, owner: 'black', type: 'horse', revealed: true });
    putPiece(state, { id: 8, row: 2, col: 6, owner: 'black', type: 'soldier', revealed: true });

    const setupMoves: Array<[Coord, Coord]> = [
      [{ row: 4, col: 4 }, { row: 2, col: 5 }],
      [{ row: 1, col: 3 }, { row: 2, col: 3 }],
      [{ row: 2, col: 5 }, { row: 4, col: 4 }],
      [{ row: 2, col: 3 }, { row: 1, col: 3 }],
      [{ row: 4, col: 4 }, { row: 2, col: 5 }],
      [{ row: 1, col: 3 }, { row: 2, col: 3 }],
      [{ row: 2, col: 5 }, { row: 4, col: 4 }],
      [{ row: 2, col: 3 }, { row: 1, col: 3 }],
    ];

    let s = state;
    for (const [from, to] of setupMoves) {
      s = applyMove(s, from, to);
    }

    // 四种难度下 AI 都必须避开 (4,4)->(2,5) 这步长将判负走法
    for (const diff of ['easy', 'medium', 'hard', 'master'] as const) {
      const mv = chooseAiMove(s, diff, () => 0.5);
      expect(mv).not.toBeNull();
      const after = applyMove(s, mv!.from, mv!.to);
      expect(after.winner).toBeNull();
    }
  });

  it('一将一捉判负：一方将与真捉同一敌方明子交替三次重复时判违规方负而非判和', () => {
    // 复现 m23 对局核心结构：红炮在 (8,6) 隔暗子 (6,6) 将军黑将 (4,6)，黑将躲到 (4,5) 后红炮平 (8,5) 隔黑将捉无根黑车 (2,5)
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(6, 7);
    state.palaces.black = computeDynamicPalace(4, 6);
    putPiece(state, { id: 11, row: 6, col: 7, owner: 'red', type: 'king', revealed: true });
    putPiece(state, { id: 15, row: 4, col: 6, owner: 'black', type: 'king', revealed: true });
    putPiece(state, { id: 20, row: 6, col: 6, owner: 'black', type: 'elephant', slotSide: 'red', slotType: 'soldier', revealed: false });
    putPiece(state, { id: 26, row: 2, col: 5, owner: 'black', type: 'chariot', revealed: true });
    putPiece(state, { id: 27, row: 8, col: 4, owner: 'red', type: 'cannon', revealed: true });

    const seq: Array<[Coord, Coord]> = [
      [{ row: 8, col: 4 }, { row: 8, col: 6 }], // #1 红炮将军 (P1 第1次)
      [{ row: 4, col: 6 }, { row: 4, col: 5 }], // #2 黑将唯一应将
      [{ row: 8, col: 6 }, { row: 8, col: 5 }], // #3 红炮真捉黑车
      [{ row: 4, col: 5 }, { row: 4, col: 6 }], // #4 黑将撤架解捉
      [{ row: 8, col: 5 }, { row: 8, col: 6 }], // #5 红炮将军 (P1 第2次)
      [{ row: 4, col: 6 }, { row: 4, col: 5 }], // #6 黑将唯一应将
      [{ row: 8, col: 6 }, { row: 8, col: 5 }], // #7 红炮真捉黑车
      [{ row: 4, col: 5 }, { row: 4, col: 6 }], // #8 黑将撤架解捉
    ];

    let s = state;
    for (let i = 0; i < seq.length; i++) {
      s = applyMove(s, seq[i][0], seq[i][1]);
      expect(s.winner).toBeNull();
      expect(s.draw).toBe(false);
      if (i === 4) {
        const upcoming = getRuleWarning(s);
        expect(upcoming?.kind).toBe('lose_perpetual_check');
        expect(upcoming?.urgency).toBe('upcoming');
        expect(upcoming?.perpetualLabel).toBe('一将一捉');
        expect(upcoming?.losingSide).toBe('red');
      }
    }

    // 第 9 步轮到红方前应弹出紧急一将一捉警告，精确标出 (8,5)->(8,6)
    const imminent = getRuleWarning(s);
    expect(imminent?.kind).toBe('lose_perpetual_check');
    expect(imminent?.urgency).toBe('imminent');
    expect(imminent?.perpetualLabel).toBe('一将一捉');
    expect(imminent?.losingSide).toBe('red');
    expect(imminent?.triggerMoves).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          from: { row: 8, col: 5 },
          to: { row: 8, col: 6 },
          kind: 'lose_perpetual_check',
          perpetualLabel: '一将一捉',
          winner: 'black',
        }),
      ])
    );

    // 若红方坚持继续一将一捉，判红方负而非判和
    const persisted = applyMove(s, { row: 8, col: 5 }, { row: 8, col: 6 });
    expect(persisted.draw).toBe(false);
    expect(persisted.winner).toBe('black');
    expect(persisted.winReason).toContain('一将一捉');
    expect(persisted.lastMove?.notation).toContain('[一将一捉判负]');

    // 若红方变招（如平炮到 (8,4)），对局正常继续
    const varied = applyMove(s, { row: 8, col: 5 }, { row: 8, col: 4 });
    expect(varied.winner).toBeNull();
    expect(varied.draw).toBe(false);
    expect(getRuleWarning(varied)).toBeNull();
  });

  it('允许吃己方半场暗子（明子、暗子、炮翻山均可），但仍不可吃己方明子', () => {
    const state = createEmptyState('red');
    // 红明车 (9,0)，前方 (7,0) 为红方半场暗子，(5,0) 为红方明子
    const redChariot = putPiece(state, { id: 1, row: 9, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(state, {
      id: 2,
      row: 7,
      col: 0,
      owner: 'red',
      type: 'soldier',
      slotSide: 'red',
      slotType: 'cannon',
      revealed: false,
    });
    // 右侧 (9,2) 放一个红方明子，验证车不能吃己方明子
    putPiece(state, { id: 3, row: 9, col: 2, owner: 'red', type: 'soldier', revealed: true });
    // 暗炮 (7,1)，隔 (7,3) 炮架可打 (7,5) 的己方半场暗子，不能打 (7,0) 还是能打？(7,1)->(7,0)无炮架不可，改放 (7,3) 炮架打 (7,5) 己方半场暗子
    const darkCannon = putPiece(state, {
      id: 4,
      row: 7,
      col: 1,
      owner: 'red',
      type: 'horse',
      slotSide: 'red',
      slotType: 'cannon',
      revealed: false,
    });
    putPiece(state, { id: 5, row: 7, col: 3, owner: 'red', type: 'advisor', revealed: true });
    putPiece(state, {
      id: 6,
      row: 7,
      col: 5,
      owner: 'black',
      type: 'horse',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    // 红方暗仕 (9,3) 可吃 (8,4) 的己方半场暗子
    const darkAdvisor = putPiece(state, {
      id: 7,
      row: 9,
      col: 3,
      owner: 'red',
      type: 'elephant',
      slotSide: 'red',
      slotType: 'advisor',
      revealed: false,
    });
    putPiece(state, {
      id: 8,
      row: 8,
      col: 4,
      owner: 'red',
      type: 'chariot',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });

    const chariotMoves = getLegalMovesForPiece(state, redChariot);
    expect(chariotMoves.some((m) => m.row === 7 && m.col === 0)).toBe(true);
    expect(chariotMoves.some((m) => m.row === 9 && m.col === 2)).toBe(false);

    const cannonMoves = getLegalMovesForPiece(state, darkCannon);
    expect(cannonMoves.some((m) => m.row === 7 && m.col === 5)).toBe(true);

    const advisorMoves = getLegalMovesForPiece(state, darkAdvisor);
    expect(advisorMoves.some((m) => m.row === 8 && m.col === 4)).toBe(true);
  });

  it('自吃己方暗子结算：吃到敌将获胜、误吃己将判负、普通子亮明身份并记录 slotSide', () => {
    // 1. 自吃己方暗子翻出敌方暗将 -> 盲狙获胜
    const s1 = createEmptyState('red');
    putPiece(s1, { id: 1, row: 9, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(s1, {
      id: 2,
      row: 7,
      col: 0,
      owner: 'black',
      type: 'king',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    const r1 = applyMove(s1, { row: 9, col: 0 }, { row: 7, col: 0 });
    expect(r1.winner).toBe('red');
    expect(r1.lastEvents.some((e) => e.kind === 'win_blind_king')).toBe(true);
    expect(r1.lastMove?.captured?.slotSide).toBe('red');

    // 2. 自吃己方暗子翻出己方暗帅 -> 误杀判负
    const s2 = createEmptyState('red');
    putPiece(s2, { id: 1, row: 9, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(s2, {
      id: 2,
      row: 7,
      col: 0,
      owner: 'red',
      type: 'king',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    const r2 = applyMove(s2, { row: 9, col: 0 }, { row: 7, col: 0 });
    expect(r2.winner).toBe('black');
    expect(r2.lastEvents.some((e) => e.kind === 'lose_self_king')).toBe(true);
    expect(r2.lastMove?.captured?.slotSide).toBe('red');

    // 3. 自吃己方暗子翻出普通敌子 -> 清理卧底，记录 capture_dark_reveal 与 slotSide
    const s3 = createEmptyState('red');
    putPiece(s3, { id: 1, row: 9, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(s3, {
      id: 2,
      row: 7,
      col: 0,
      owner: 'black',
      type: 'chariot',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    putPiece(s3, { id: 3, row: 0, col: 8, owner: 'black', type: 'soldier', revealed: true });
    const r3 = applyMove(s3, { row: 9, col: 0 }, { row: 7, col: 0 });
    expect(r3.winner).toBeNull();
    expect(r3.lastEvents.some((e) => e.kind === 'capture_dark_reveal')).toBe(true);
    expect(r3.lastEvents[0]?.title).toContain('清理己方暗子卧底');
    expect(r3.lastMove?.captured).toEqual({
      id: 2,
      owner: 'black',
      type: 'chariot',
      wasDark: true,
      slotSide: 'red',
    });
  });

  it('被将军时允许自吃己方暗子以解将，且仍过滤送将走法', () => {
    const state = createEmptyState('red');
    state.palaces.red = computeDynamicPalace(9, 4);
    const redKing = putPiece(state, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    // 黑车 (5,4) 沿第 4 列将军红帅 (9,4)：
    // - (9,3) 为红方明兵，不可自吃；(8,4) 仍在黑车火力线上
    // - (9,5) 为红方半场暗子，红帅可自吃该暗子躲避将军
    // - 红车 (7,2) 只能走到 (7,4) 垫将，不可自吃 (7,1) 无关暗子（不能解将）
    putPiece(state, { id: 2, row: 5, col: 4, owner: 'black', type: 'chariot', revealed: true });
    putPiece(state, { id: 3, row: 9, col: 3, owner: 'red', type: 'soldier', revealed: true });
    putPiece(state, {
      id: 4,
      row: 9,
      col: 5,
      owner: 'red',
      type: 'advisor',
      slotSide: 'red',
      slotType: 'advisor',
      revealed: false,
    });
    const redChariot = putPiece(state, { id: 5, row: 7, col: 2, owner: 'red', type: 'chariot', revealed: true });
    putPiece(state, {
      id: 6,
      row: 7,
      col: 1,
      owner: 'red',
      type: 'horse',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });

    expect(isSideInCheck(state, 'red')).toBe(true);
    expect(getLegalMovesForPiece(state, redKing)).toEqual([{ row: 9, col: 5 }]);
    expect(getLegalMovesForPiece(state, redChariot)).toEqual([{ row: 7, col: 4 }]);
  });

  it('AI 策略：开局不盲目自吃己方暗子，残局确定盲狙必吃，确定误杀必避', () => {
    // 1. 开局对称暗子池，medium / hard 不应自吃己方暗子
    const initial = createInitialState(() => 0.42);
    for (const diff of ['medium', 'hard'] as const) {
      const mv = chooseAiMove(initial, diff, () => 0.5);
      expect(mv).not.toBeNull();
      const target = initial.board[mv!.to.row][mv!.to.col];
      expect(target && !target.revealed && target.slotSide === 'red').toBeFalsy();
    }

    // 2. 残局仅剩最后 1 枚暗子（在己方半场），己将已现身、敌将未现身 -> 三种难度均必吃盲狙获胜
    const blindWin = createEmptyState('red');
    blindWin.palaces.red = computeDynamicPalace(9, 4);
    putPiece(blindWin, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(blindWin, { id: 2, row: 8, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(blindWin, {
      id: 3,
      row: 6,
      col: 0,
      owner: 'black',
      type: 'king',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    for (const diff of ['easy', 'medium', 'hard'] as const) {
      const mv = chooseAiMove(blindWin, diff, () => 0.5);
      expect(mv).toEqual({ from: { row: 8, col: 0 }, to: { row: 6, col: 0 } });
    }

    // 3. 残局仅剩最后 1 枚暗子（在己方半场），敌将已现身、己将未现身 -> 三种难度均有其他步时不自杀
    const avoidSuicide = createEmptyState('red');
    avoidSuicide.palaces.black = computeDynamicPalace(0, 4);
    putPiece(avoidSuicide, { id: 1, row: 0, col: 4, owner: 'black', type: 'king', revealed: true });
    putPiece(avoidSuicide, { id: 2, row: 8, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(avoidSuicide, {
      id: 3,
      row: 6,
      col: 0,
      owner: 'red',
      type: 'king',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    for (const diff of ['easy', 'medium', 'hard'] as const) {
      const mv = chooseAiMove(avoidSuicide, diff, () => 0.5);
      expect(mv).not.toBeNull();
      expect(mv!.to).not.toEqual({ row: 6, col: 0 });
    }

    // 4. 双将已现身且双方明子势均力敌，剩余唯一暗子为敌方高价值卧底时，medium / hard / master 会主动自吃己方暗子清理卧底
    const clearSpy = createEmptyState('red');
    clearSpy.palaces.red = computeDynamicPalace(9, 1);
    clearSpy.palaces.black = computeDynamicPalace(0, 7);
    putPiece(clearSpy, { id: 1, row: 9, col: 1, owner: 'red', type: 'king', revealed: true });
    putPiece(clearSpy, { id: 2, row: 0, col: 7, owner: 'black', type: 'king', revealed: true });
    putPiece(clearSpy, { id: 3, row: 8, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(clearSpy, { id: 5, row: 1, col: 7, owner: 'black', type: 'chariot', revealed: true });
    putPiece(clearSpy, {
      id: 4,
      row: 6,
      col: 0,
      owner: 'black',
      type: 'chariot',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    for (const diff of ['medium', 'hard', 'master'] as const) {
      const mv = chooseAiMove(clearSpy, diff, () => 0.5);
      expect(mv).toEqual({ from: { row: 8, col: 0 }, to: { row: 6, col: 0 } });
    }
  });

  it('AI 公平信息隔离：交换暗子隐藏身份后，三种难度返回完全相同的走法', () => {
    const sA = createEmptyState('red');
    sA.palaces.red = computeDynamicPalace(9, 4);
    sA.palaces.black = computeDynamicPalace(0, 4);
    putPiece(sA, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(sA, { id: 2, row: 0, col: 5, owner: 'black', type: 'king', revealed: true });
    putPiece(sA, { id: 3, row: 8, col: 0, owner: 'red', type: 'chariot', revealed: true });
    putPiece(sA, {
      id: 4,
      row: 6,
      col: 0,
      owner: 'red',
      type: 'chariot',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    putPiece(sA, {
      id: 5,
      row: 3,
      col: 8,
      owner: 'black',
      type: 'cannon',
      slotSide: 'black',
      slotType: 'soldier',
      revealed: false,
    });

    const sB = createEmptyState('red');
    sB.palaces.red = computeDynamicPalace(9, 4);
    sB.palaces.black = computeDynamicPalace(0, 4);
    putPiece(sB, { id: 1, row: 9, col: 4, owner: 'red', type: 'king', revealed: true });
    putPiece(sB, { id: 2, row: 0, col: 5, owner: 'black', type: 'king', revealed: true });
    putPiece(sB, { id: 3, row: 8, col: 0, owner: 'red', type: 'chariot', revealed: true });
    // 交换 id 4 和 id 5 的隐藏身份（红车 <-> 黑炮）
    putPiece(sB, {
      id: 4,
      row: 6,
      col: 0,
      owner: 'black',
      type: 'cannon',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    putPiece(sB, {
      id: 5,
      row: 3,
      col: 8,
      owner: 'red',
      type: 'chariot',
      slotSide: 'black',
      slotType: 'soldier',
      revealed: false,
    });

    for (const diff of ['easy', 'medium', 'hard'] as const) {
      expect(chooseAiMove(sA, diff, () => 0.5)).toEqual(chooseAiMove(sB, diff, () => 0.5));
    }
  });

  it('阵营分洗模式：各自洗牌含老将，己方半场只翻出己方棋子且永不反水', () => {
    for (let seed = 1; seed <= 10; seed++) {
      let s = seed >>> 0;
      const rng = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
      };
      const state = createInitialState(rng, 'faction');
      expect(state.variant).toBe('faction');

      const pieces: Piece[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 9; c++) {
          const p = state.board[r][c];
          if (p) pieces.push(p);
        }
      }
      expect(pieces).toHaveLength(32);
      expect(pieces.every((p) => !p.revealed)).toBe(true);
      // 每个暗子的真实归属必须严格等于其所在初始半场
      expect(pieces.every((p) => p.owner === p.slotSide)).toBe(true);
      expect(pieces.filter((p) => p.slotSide === 'red')).toHaveLength(16);
      expect(pieces.filter((p) => p.slotSide === 'black')).toHaveLength(16);
      expect(pieces.filter((p) => p.slotSide === 'red' && p.type === 'king')).toHaveLength(1);
      expect(pieces.filter((p) => p.slotSide === 'black' && p.type === 'king')).toHaveLength(1);
    }

    // 连续走子翻开红黑暗子，不应出现任何反水事件
    const state = createInitialState(() => 0.31, 'faction');
    const redFirst = getAllLegalMoves(state, 'red')[0];
    const afterRed = applyMove(state, redFirst.from, redFirst.to);
    expect(afterRed.lastMove?.betrayal).toBe(false);
    expect(afterRed.lastMove?.revealedOwner).toBe('red');

    const blackFirst = getAllLegalMoves(afterRed, 'black')[0];
    const afterBlack = applyMove(afterRed, blackFirst.from, blackFirst.to);
    expect(afterBlack.lastMove?.betrayal).toBe(false);
    expect(afterBlack.lastMove?.revealedOwner).toBe('black');
  });

  it('阵营分洗模式：不可吃己方暗子，但可吃敌方暗子且己方暗子仍可作炮架', () => {
    const state = createEmptyState('red');
    state.variant = 'faction';
    const redChariot = putPiece(state, {
      id: 1,
      row: 9,
      col: 0,
      owner: 'red',
      type: 'chariot',
      revealed: true,
    });
    // 己方暗子在 (6, 0)
    putPiece(state, {
      id: 2,
      row: 6,
      col: 0,
      owner: 'red',
      type: 'soldier',
      slotSide: 'red',
      slotType: 'soldier',
      revealed: false,
    });
    // 敌方暗子在 (9, 3)
    putPiece(state, {
      id: 3,
      row: 9,
      col: 3,
      owner: 'black',
      type: 'horse',
      slotSide: 'black',
      slotType: 'horse',
      revealed: false,
    });
    // 红明炮在 (7, 1)，己方暗子作炮架在 (5, 1)，敌方暗子在 (2, 1)，另一己方暗子在 (7, 5) 中间有 (7, 3)
    const redCannon = putPiece(state, {
      id: 4,
      row: 7,
      col: 1,
      owner: 'red',
      type: 'cannon',
      revealed: true,
    });
    putPiece(state, {
      id: 5,
      row: 5,
      col: 1,
      owner: 'red',
      type: 'advisor',
      slotSide: 'red',
      slotType: 'advisor',
      revealed: false,
    });
    putPiece(state, {
      id: 6,
      row: 2,
      col: 1,
      owner: 'black',
      type: 'cannon',
      slotSide: 'black',
      slotType: 'cannon',
      revealed: false,
    });
    putPiece(state, {
      id: 7,
      row: 7,
      col: 3,
      owner: 'red',
      type: 'elephant',
      slotSide: 'red',
      slotType: 'elephant',
      revealed: false,
    });
    putPiece(state, {
      id: 8,
      row: 7,
      col: 5,
      owner: 'red',
      type: 'horse',
      slotSide: 'red',
      slotType: 'horse',
      revealed: false,
    });

    const chariotMoves = getLegalMovesForPiece(state, redChariot);
    // 车不能吃己方暗子 (6, 0)，但可以吃敌方暗子 (9, 3)
    expect(chariotMoves.some((m) => m.row === 6 && m.col === 0)).toBe(false);
    expect(chariotMoves.some((m) => m.row === 9 && m.col === 3)).toBe(true);

    const cannonMoves = getLegalMovesForPiece(state, redCannon);
    // 炮可以借己方暗子 (5, 1) 打敌方暗子 (2, 1)，但不能借 (7, 3) 打己方暗子 (7, 5)
    expect(cannonMoves.some((m) => m.row === 2 && m.col === 1)).toBe(true);
    expect(cannonMoves.some((m) => m.row === 7 && m.col === 5)).toBe(false);

    // 尝试非法自吃己方暗子应直接抛错
    expect(() => applyMove(state, { row: 9, col: 0 }, { row: 6, col: 0 })).toThrow();
  });

  it('阵营分洗模式：保持动态九宫规则不变（边角贴边生成 3×3 九宫并限制老将活动范围）', () => {
    const state = createEmptyState('red');
    state.variant = 'faction';
    // 红方暗车位 (9, 0) 内藏红帅，走至左上角 (0, 0) 翻出红帅
    putPiece(state, {
      id: 1,
      row: 9,
      col: 0,
      owner: 'red',
      type: 'king',
      slotSide: 'red',
      slotType: 'chariot',
      revealed: false,
    });
    // 给黑方留一枚无威胁暗卒位防止困毙
    putPiece(state, {
      id: 2,
      row: 3,
      col: 8,
      owner: 'black',
      type: 'soldier',
      slotSide: 'black',
      slotType: 'soldier',
      revealed: false,
    });

    const afterFlip = applyMove(state, { row: 9, col: 0 }, { row: 0, col: 0 });
    expect(afterFlip.variant).toBe('faction');
    expect(afterFlip.palaces.red).toEqual({
      minRow: 0,
      maxRow: 2,
      minCol: 0,
      maxCol: 2,
      origin: { row: 0, col: 0 },
    });
    expect(afterFlip.lastEvents[0]?.kind).toBe('palace_spawn_ally');

    // 黑方走一步，轮回红方，检查红帅只能在生成的 (0..2, 0..2) 动态九宫内活动
    const afterBlack = applyMove(afterFlip, { row: 3, col: 8 }, { row: 4, col: 8 });
    const redKing = afterBlack.board[0][0]!;
    const kingMoves = getLegalMovesForPiece(afterBlack, redKing);
    expect(kingMoves).toEqual([
      { row: 1, col: 0 },
      { row: 0, col: 1 },
    ]);
  });

  it('阵营分洗模式：盲吃敌方暗将仍立即获胜', () => {
    const state = createEmptyState('red');
    state.variant = 'faction';
    putPiece(state, {
      id: 1,
      row: 9,
      col: 0,
      owner: 'red',
      type: 'chariot',
      revealed: true,
    });
    putPiece(state, {
      id: 2,
      row: 0,
      col: 0,
      owner: 'black',
      type: 'king',
      slotSide: 'black',
      slotType: 'chariot',
      revealed: false,
    });

    const next = applyMove(state, { row: 9, col: 0 }, { row: 0, col: 0 });
    expect(next.winner).toBe('red');
    expect(next.lastEvents[0]?.kind).toBe('win_blind_king');
  });
});
