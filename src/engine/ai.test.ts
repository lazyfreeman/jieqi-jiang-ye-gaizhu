import { describe, expect, it, vi } from 'vitest';
import {
  chooseAiMove,
  chooseAiMoveWithStats,
  clearAiTranspositionTable,
  evaluateSeeForTest,
  getEngineLegalMovesForTest,
  verifyIncrementalNnueParityForTest,
} from './ai';
import {
  decodeNnuePayload,
  forwardNnue,
  forwardNnueV2,
  NNUE_DENSE_DIM,
  NNUE_V1_SPARSE_DIM,
  NNUE_V1_VERSION,
  NNUE_V2_SPARSE_DIM,
  NNUE_V2_VERSION,
  setRuntimeNnueModel,
} from './nnue';
import { TRAINED_NNUE_MODEL, type QuantizedNnuePayload } from './nnueWeights';
import {
  applyMove,
  BOARD_COLS,
  BOARD_ROWS,
  computeDynamicPalace,
  createInitialState,
  createInitialStateFromSeed,
  createSeededRng,
  getAllLegalMoves,
  positionKey,
} from './rules';
import type { Coord, GameState, Piece, PieceType, Side } from './types';

function makeEmptyState(turn: Side = 'red'): GameState {
  const board: (Piece | null)[][] = Array.from({ length: BOARD_ROWS }, () =>
    Array<Piece | null>(BOARD_COLS).fill(null)
  );
  const state: GameState = {
    board,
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
  state.positionKeys.push(positionKey(state));
  return state;
}

function putPiece(
  state: GameState,
  id: number,
  owner: Side,
  type: PieceType,
  row: number,
  col: number,
  revealed = true,
  slotSide: Side = owner,
  slotType: PieceType = type
): Piece {
  const piece: Piece = { id, owner, type, slotSide, slotType, revealed, row, col };
  state.board[row][col] = piece;
  if (revealed && type === 'king') {
    state.palaces[owner] = computeDynamicPalace(row, col);
  }
  state.positionKeys = [positionKey(state)];
  return piece;
}

describe('Upgraded AI engine', () => {
  it('matches rules.ts getAllLegalMoves with 100% parity across multi-turn games', () => {
    for (const seed of [7, 42, 2026]) {
      let state = createInitialStateFromSeed(seed);
      const rng = createSeededRng(seed * 13);
      for (let ply = 0; ply < 40 && !state.winner && !state.draw; ply++) {
        const refMoves = getAllLegalMoves(state, state.turn)
          .map((m) => `${m.from.row},${m.from.col}->${m.to.row},${m.to.col}`)
          .sort();
        const fastMoves = getEngineLegalMovesForTest(state)
          .map((m) => `${m.from.row},${m.from.col}->${m.to.row},${m.to.col}`)
          .sort();
        expect(fastMoves).toEqual(refMoves);

        if (refMoves.length === 0) break;
        const pick = getAllLegalMoves(state, state.turn)[Math.floor(rng() * refMoves.length)];
        state = applyMove(state, pick.from, pick.to);
      }
    }
  });

  it('guarantees zero hidden-information leakage (swapping dark identities yields identical decision)', () => {
    const stateA = createInitialStateFromSeed(999);
    const stateB = createInitialStateFromSeed(999);

    // 交换两个未翻开暗子的真实身份（公开信息与暗子总池完全一致）
    const p1 = stateB.board[0][0]!;
    const p2 = stateB.board[9][8]!;
    const tmpOwner = p1.owner;
    const tmpType = p1.type;
    p1.owner = p2.owner;
    p1.type = p2.type;
    p2.owner = tmpOwner;
    p2.type = tmpType;

    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      clearAiTranspositionTable();
      const resA = chooseAiMoveWithStats(stateA, 'easy', createSeededRng(1));
      clearAiTranspositionTable();
      const resB = chooseAiMoveWithStats(stateB, 'easy', createSeededRng(1));

      expect(resA.move).toEqual(resB.move);
      expect(resA.score).toEqual(resB.score);
      expect(resA.depth).toEqual(resB.depth);
      expect(resA.nodes).toEqual(resB.nodes);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('immediately snipes the last dark piece when only enemy king remains hidden', () => {
    const state = makeEmptyState('red');
    putPiece(state, 1, 'red', 'king', 8, 4, true);
    putPiece(state, 2, 'red', 'chariot', 5, 4, true);
    // 唯一暗子在红车攻击线上，且公开池仅剩黑将
    putPiece(state, 3, 'black', 'king', 2, 4, false, 'black', 'soldier');

    const move = chooseAiMove(state, 'hard', createSeededRng(1));
    expect(move).toEqual({ from: { row: 5, col: 4 }, to: { row: 2, col: 4 } });
  });

  it('refuses to self-assassinate the last dark piece when only own king remains hidden', () => {
    const state = makeEmptyState('red');
    putPiece(state, 1, 'black', 'king', 1, 4, true);
    putPiece(state, 2, 'red', 'chariot', 5, 4, true);
    // 唯一暗子必为红帅（己将）
    putPiece(state, 3, 'red', 'king', 5, 6, false, 'black', 'soldier');

    const move = chooseAiMove(state, 'hard', createSeededRng(1));
    expect(move).not.toBeNull();
    expect(move).not.toEqual({ from: { row: 5, col: 4 }, to: { row: 5, col: 6 } });
  });

  it('uses quiescence search to avoid trading a chariot for a defended soldier', () => {
    const state = makeEmptyState('red');
    putPiece(state, 1, 'red', 'king', 8, 4, true);
    putPiece(state, 2, 'black', 'king', 1, 3, true);
    putPiece(state, 3, 'red', 'chariot', 5, 0, true);
    putPiece(state, 4, 'black', 'soldier', 5, 6, true);
    // 黑车保护黑卒，若红车吃卒必被黑车反吃
    putPiece(state, 5, 'black', 'chariot', 1, 6, true);

    const move = chooseAiMove(state, 'master', createSeededRng(1));
    expect(move).not.toBeNull();
    expect(move).not.toEqual({ from: { row: 5, col: 0 }, to: { row: 5, col: 6 } });
  });

  it('supports all four difficulties including master', () => {
    const state = createInitialStateFromSeed(2025);
    const legalKeys = new Set(
      getAllLegalMoves(state, state.turn).map(
        (m) => `${m.from.row},${m.from.col}->${m.to.row},${m.to.col}`
      )
    );
    for (const diff of ['easy', 'medium', 'hard', 'master'] as const) {
      const res = chooseAiMoveWithStats(state, diff, createSeededRng(7));
      expect(res.move).not.toBeNull();
      const key = `${res.move!.from.row},${res.move!.from.col}->${res.move!.to.row},${res.move!.to.col}`;
      expect(legalKeys.has(key)).toBe(true);
      expect(res.nodes).toBeGreaterThan(0);
    }
  }, 15_000);

  it('decodes quantized NNUE weights and runs runtime NNUE evaluation cleanly', () => {
    const h1 = 8;
    const h2 = 4;
    const encodeInt8 = (arr: Int8Array): string => {
      let bin = '';
      for (let i = 0; i < arr.length; i++) {
        bin += String.fromCharCode(arr[i] & 0xff);
      }
      return btoa(bin);
    };

    const w1s = new Int8Array(NNUE_V1_SPARSE_DIM * h1);
    w1s.fill(2);
    const w1d = new Int8Array(NNUE_DENSE_DIM * h1);
    w1d.fill(1);
    const w2 = new Int8Array(h1 * h2);
    w2.fill(5);
    const w3 = new Int8Array(h2);
    w3.fill(10);

    const payload: QuantizedNnuePayload = {
      version: NNUE_V1_VERSION,
      sparseDim: NNUE_V1_SPARSE_DIM,
      denseDim: NNUE_DENSE_DIM,
      hidden1: h1,
      hidden2: h2,
      outputScale: 400,
      blendWeight: 0.5,
      scales: {
        w1Sparse: 0.01,
        w1Dense: 0.01,
        w2: 0.02,
        w3: 0.05,
      },
      weightsB64: {
        w1Sparse: encodeInt8(w1s),
        w1Dense: encodeInt8(w1d),
        w2: encodeInt8(w2),
        w3: encodeInt8(w3),
      },
      biases: {
        b1: Array(h1).fill(0.1),
        b2: Array(h2).fill(0.05),
        b3: 0.0,
      },
    };

    const decoded = decodeNnuePayload(payload);
    const sp = new Int32Array([0, 10]);
    const dn = new Float32Array(NNUE_DENSE_DIM);
    dn[0] = 1.0;
    const out = forwardNnue(decoded, sp, 2, dn);
    expect(Number.isFinite(out)).toBe(true);
    expect(out).toBeGreaterThan(0);

    try {
      setRuntimeNnueModel(payload);
      const state = createInitialStateFromSeed(321);
      const res = chooseAiMoveWithStats(state, 'easy', createSeededRng(3));
      expect(res.usedNnue).toBe(true);
      expect(res.move).not.toBeNull();
    } finally {
      setRuntimeNnueModel(TRAINED_NNUE_MODEL);
    }
  });

  it('maintains 100% parity between incremental NNUE accumulator and full forwardNnue', () => {
    const state = createInitialStateFromSeed(2026);
    const { maxDiff, samples } = verifyIncrementalNnueParityForTest(state, 20, 77);
    expect(samples).toBeGreaterThan(10);
    expect(maxDiff).toBeLessThan(0.01);
  });

  it('computes accurate Static Exchange Evaluation (SEE) including X-rays and cannon mounts', () => {
    // 1. 车吃有根兵 -> 必亏 (145 - 940 = -795)
    const s1 = makeEmptyState('red');
    putPiece(s1, 1, 'red', 'king', 8, 4, true);
    putPiece(s1, 2, 'black', 'king', 1, 3, true);
    putPiece(s1, 3, 'red', 'chariot', 5, 0, true);
    putPiece(s1, 4, 'black', 'soldier', 5, 6, true);
    putPiece(s1, 5, 'black', 'chariot', 1, 6, true);
    expect(evaluateSeeForTest(s1, { row: 5, col: 0 }, { row: 5, col: 6 })).toBeLessThan(-700);

    // 2. 兵吃无根车 -> 净赚 (+940)
    const s2 = makeEmptyState('red');
    putPiece(s2, 1, 'red', 'king', 8, 4, true);
    putPiece(s2, 2, 'black', 'king', 1, 3, true);
    putPiece(s2, 3, 'red', 'soldier', 4, 4, true);
    putPiece(s2, 4, 'black', 'chariot', 3, 4, true);
    expect(evaluateSeeForTest(s2, { row: 4, col: 4 }, { row: 3, col: 4 })).toBe(940);

    // 3. 双车 X-Ray 串打有根马 -> 净赚 (+445)
    const s3 = makeEmptyState('red');
    putPiece(s3, 1, 'red', 'king', 8, 4, true);
    putPiece(s3, 2, 'black', 'king', 1, 3, true);
    putPiece(s3, 3, 'red', 'chariot', 5, 2, true);
    putPiece(s3, 4, 'red', 'chariot', 5, 0, true); // X-Ray 串护
    putPiece(s3, 5, 'black', 'horse', 5, 6, true);
    putPiece(s3, 6, 'black', 'chariot', 1, 6, true);
    expect(evaluateSeeForTest(s3, { row: 5, col: 2 }, { row: 5, col: 6 })).toBe(445);

    // 4. 炮隔架打无根车 -> 净赚 (+940)
    const s4 = makeEmptyState('red');
    putPiece(s4, 1, 'red', 'king', 8, 4, true);
    putPiece(s4, 2, 'black', 'king', 1, 3, true);
    putPiece(s4, 3, 'red', 'cannon', 5, 0, true);
    putPiece(s4, 4, 'red', 'soldier', 5, 3, true);
    putPiece(s4, 5, 'black', 'chariot', 5, 6, true);
    expect(evaluateSeeForTest(s4, { row: 5, col: 0 }, { row: 5, col: 6 })).toBe(940);
  });

  it('keeps zero hidden-information leakage under medium-depth root Expectimax', () => {
    const stateA = createInitialStateFromSeed(777);
    const stateB = createInitialStateFromSeed(777);

    // 交换两个未翻开暗子的真实身份（公开信息与暗子总池完全一致）
    const p1 = stateB.board[0][0]!;
    const p2 = stateB.board[9][8]!;
    const tmpOwner = p1.owner;
    const tmpType = p1.type;
    p1.owner = p2.owner;
    p1.type = p2.type;
    p2.owner = tmpOwner;
    p2.type = tmpType;

    const nowSpy = vi.spyOn(performance, 'now').mockReturnValue(0);
    try {
      clearAiTranspositionTable();
      const resA = chooseAiMoveWithStats(stateA, 'medium', createSeededRng(5));
      clearAiTranspositionTable();
      const resB = chooseAiMoveWithStats(stateB, 'medium', createSeededRng(5));

      expect(resA.depth).toBeGreaterThanOrEqual(2);
      expect(resA.move).toEqual(resB.move);
      expect(resA.score).toEqual(resB.score);
      expect(resA.depth).toEqual(resB.depth);
      expect(resA.nodes).toEqual(resB.nodes);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('decodes NNUE v2 dual-perspective weights, supports pure-NNUE mode, and keeps 100% incremental parity including king moves', () => {
    const h1 = 16;
    const h2 = 8;
    const encodeInt8 = (arr: Int8Array): string => {
      let bin = '';
      for (let i = 0; i < arr.length; i++) {
        bin += String.fromCharCode(arr[i] & 0xff);
      }
      return btoa(bin);
    };

    let s = 0x13579bdf;
    const fillDeterministic = (arr: Int8Array, range: number): void => {
      for (let i = 0; i < arr.length; i++) {
        s = (s * 1664525 + 1013904223) >>> 0;
        arr[i] = ((s % (range * 2 + 1)) - range) | 0;
      }
    };

    const w1s = new Int8Array(NNUE_V2_SPARSE_DIM * h1);
    const w1d = new Int8Array(NNUE_DENSE_DIM * h1);
    const w2 = new Int8Array(h1 * 2 * h2);
    const w3 = new Int8Array(h2);
    fillDeterministic(w1s, 20);
    fillDeterministic(w1d, 15);
    fillDeterministic(w2, 18);
    fillDeterministic(w3, 25);

    const payload: QuantizedNnuePayload = {
      version: NNUE_V2_VERSION,
      sparseDim: NNUE_V2_SPARSE_DIM,
      denseDim: NNUE_DENSE_DIM,
      hidden1: h1,
      hidden2: h2,
      outputScale: 600,
      blendWeight: 1.0,
      pieceValues: [0, 380, 265, 280, 455, 960, 505, 150],
      scales: {
        w1Sparse: 0.005,
        w1Dense: 0.005,
        w2: 0.01,
        w3: 0.02,
      },
      weightsB64: {
        w1Sparse: encodeInt8(w1s),
        w1Dense: encodeInt8(w1d),
        w2: encodeInt8(w2),
        w3: encodeInt8(w3),
      },
      biases: {
        b1: Array(h1).fill(0.08),
        b2: Array(h2).fill(0.04),
        b3: 0.01,
      },
    };

    const decoded = decodeNnuePayload(payload);
    expect(decoded.version).toBe(2);
    expect(decoded.pieceValues?.[5]).toBe(960);

    const spA = new Int32Array([0, 2634, 3082]);
    const spB = new Int32Array([10, 2640, 3100]);
    const dnA = new Float32Array(NNUE_DENSE_DIM);
    const dnB = new Float32Array(NNUE_DENSE_DIM);
    dnA[0] = 0.5;
    dnB[7] = 0.5;
    const directOut = forwardNnueV2(decoded, spA, 3, dnA, spB, 3, dnB);
    expect(Number.isFinite(directOut)).toBe(true);

    // 构造一个双方明将已现身、且保留暗子与多兵种的复杂局面，覆盖将帅移动、明子吃子、暗子翻开
    const state = makeEmptyState('red');
    putPiece(state, 1, 'red', 'king', 8, 4, true);
    putPiece(state, 2, 'black', 'king', 1, 4, true);
    putPiece(state, 3, 'red', 'chariot', 5, 0, true);
    putPiece(state, 4, 'red', 'horse', 7, 2, true);
    putPiece(state, 5, 'black', 'cannon', 2, 7, true);
    putPiece(state, 6, 'black', 'advisor', 2, 3, true);
    putPiece(state, 7, 'red', 'soldier', 6, 4, false, 'red', 'soldier');
    putPiece(state, 8, 'black', 'elephant', 3, 2, false, 'black', 'soldier');

    try {
      setRuntimeNnueModel(payload);
      const parity = verifyIncrementalNnueParityForTest(state, 30, 999);
      expect(parity.samples).toBeGreaterThan(20);
      expect(parity.maxDiff).toBeLessThan(0.01);

      const res = chooseAiMoveWithStats(state, 'medium', createSeededRng(11));
      expect(res.usedNnue).toBe(true);
      expect(res.move).not.toBeNull();
    } finally {
      setRuntimeNnueModel(TRAINED_NNUE_MODEL);
    }
  });

  it('matches rules.ts getAllLegalMoves with 100% parity in faction variant', () => {
    for (const seed of [11, 88, 2026]) {
      let state = createInitialStateFromSeed(seed, 'faction');
      const rng = createSeededRng(seed * 17);
      for (let ply = 0; ply < 40 && !state.winner && !state.draw; ply++) {
        const refMoves = getAllLegalMoves(state, state.turn)
          .map((m) => `${m.from.row},${m.from.col}->${m.to.row},${m.to.col}`)
          .sort();
        const fastMoves = getEngineLegalMovesForTest(state)
          .map((m) => `${m.from.row},${m.from.col}->${m.to.row},${m.to.col}`)
          .sort();
        expect(fastMoves).toEqual(refMoves);

        // 阵营分洗模式中绝不能生成吃己方暗子的走法
        for (const mv of getEngineLegalMovesForTest(state)) {
          const target = state.board[mv.to.row][mv.to.col];
          if (target && !target.revealed) {
            expect(target.slotSide).not.toBe(state.turn);
          }
        }

        if (refMoves.length === 0) break;
        const pick = getAllLegalMoves(state, state.turn)[Math.floor(rng() * refMoves.length)];
        state = applyMove(state, pick.from, pick.to);
      }
    }
  });

  it('keeps zero hidden-information leakage and deterministic blind-snipe in faction variant', () => {
    const stateA = createInitialStateFromSeed(555, 'faction');
    const stateB = createInitialStateFromSeed(555, 'faction');

    // 在红方半场内部交换两枚暗子真实身份（公开信息与各自暗子池完全一致）
    const r1 = stateB.board[9][0]!;
    const r2 = stateB.board[6][0]!;
    const tmpType = r1.type;
    r1.type = r2.type;
    r2.type = tmpType;

    clearAiTranspositionTable();
    const resA = chooseAiMoveWithStats(stateA, 'medium', createSeededRng(7));
    clearAiTranspositionTable();
    const resB = chooseAiMoveWithStats(stateB, 'medium', createSeededRng(7));
    expect(resA.move).not.toBeNull();
    expect(resA.usedNnue).toBe(true);
    expect(resA.move).toEqual(resB.move);
    expect(resA.score).toEqual(resB.score);
    expect(resA.nodes).toEqual(resB.nodes);

    // 阵营分洗专属 NNUE 增量累加器与全量推理严格等价
    const parity = verifyIncrementalNnueParityForTest(stateA, 24, 2026);
    expect(parity.samples).toBeGreaterThan(15);
    expect(parity.maxDiff).toBeLessThan(0.01);

    // 阵营分洗必胜盲狙：即便红方还有己方暗子（含暗帅），只要黑方仅剩 1 枚暗子且黑将未现身，红车必吃黑暗子直接赢
    const snipe = makeEmptyState('red');
    snipe.variant = 'faction';
    putPiece(snipe, 1, 'red', 'chariot', 5, 0, true);
    putPiece(snipe, 2, 'red', 'king', 9, 4, false, 'red', 'king');
    putPiece(snipe, 3, 'red', 'soldier', 6, 4, false, 'red', 'soldier');
    putPiece(snipe, 4, 'black', 'king', 0, 0, false, 'black', 'chariot');

    const best = chooseAiMove(snipe, 'hard', createSeededRng(1));
    expect(best).toEqual({ from: { row: 5, col: 0 }, to: { row: 0, col: 0 } });
  });

  it('uses pool-aware SEE for enemy dark captures and protects hidden own king in faction variant', () => {
    // 1. 阵营分洗 SEE：黑将已现身，黑方剩余暗子池仅剩暗兵 (145)，红车吃有根黑暗子必亏 (~145 - 940 = -795)
    const sLow = makeEmptyState('red');
    sLow.variant = 'faction';
    putPiece(sLow, 1, 'red', 'king', 8, 4, true);
    putPiece(sLow, 2, 'black', 'king', 1, 3, true);
    putPiece(sLow, 3, 'red', 'chariot', 5, 0, true);
    putPiece(sLow, 4, 'black', 'soldier', 5, 6, false, 'black', 'soldier');
    putPiece(sLow, 5, 'black', 'chariot', 1, 6, true);
    expect(evaluateSeeForTest(sLow, { row: 5, col: 0 }, { row: 5, col: 6 })).toBeLessThan(-700);

    // 若黑方剩余暗子池为暗车 (940)，红兵吃无根黑暗子净赚 (+940)
    const sHigh = makeEmptyState('red');
    sHigh.variant = 'faction';
    putPiece(sHigh, 1, 'red', 'king', 8, 4, true);
    putPiece(sHigh, 2, 'black', 'king', 1, 3, true);
    putPiece(sHigh, 3, 'red', 'soldier', 4, 4, true);
    putPiece(sHigh, 4, 'black', 'chariot', 3, 4, false, 'black', 'soldier');
    expect(evaluateSeeForTest(sHigh, { row: 4, col: 4 }, { row: 3, col: 4 })).toBeGreaterThanOrEqual(900);

    // 2. 阵营分洗：己方仅剩最后 1 枚暗子必为红帅，禁止把它翻进敌车火力线送命
    const kingFlip = makeEmptyState('red');
    kingFlip.variant = 'faction';
    putPiece(kingFlip, 1, 'black', 'king', 1, 3, true);
    putPiece(kingFlip, 2, 'black', 'chariot', 8, 0, true); // 封锁 row 8
    putPiece(kingFlip, 3, 'red', 'king', 9, 4, false, 'red', 'king'); // (9,4)->(8,4) 必死；(9,4)->(9,3)/(9,5) 安全
    putPiece(kingFlip, 4, 'red', 'chariot', 5, 8, true);

    const safeMove = chooseAiMove(kingFlip, 'hard', createSeededRng(3));
    expect(safeMove).not.toBeNull();
    expect(safeMove).not.toEqual({ from: { row: 9, col: 4 }, to: { row: 8, col: 4 } });
  });

  it('never commits perpetual-check suicide when dark pieces are present (quiet stack intact across flips/NMP)', () => {
    for (const variant of ['mixed', 'faction'] as const) {
      const rng = createSeededRng(202);
      let gs = createInitialState(rng, variant);
      const all: Piece[] = [];
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 9; c++) {
          if (gs.board[r][c]) all.push(gs.board[r][c]!);
        }
      }
      const redKing = all.find((p) => p.owner === 'red' && p.type === 'king')!;
      const blackRook = all.find((p) => p.owner === 'black' && p.type === 'chariot')!;
      const redHorse = all.find((p) => p.owner === 'red' && p.type === 'horse')!;
      gs.board[redKing.row][redKing.col] = null;
      gs.board[blackRook.row][blackRook.col] = null;
      if (gs.board[redHorse.row][redHorse.col] === redHorse) gs.board[redHorse.row][redHorse.col] = null;
      for (let c = 0; c < 9; c++) {
        gs.board[4][c] = null;
        gs.board[5][c] = null;
      }
      gs.board[0][1] = null;
      gs.board[2][1] = null;
      gs.board[7][1] = null;
      gs.board[9][1] = null;
      gs.board[6][6] = null;

      redKing.row = 5; redKing.col = 1; redKing.revealed = true;
      blackRook.row = 4; blackRook.col = 7; blackRook.revealed = true;
      redHorse.row = 6; redHorse.col = 6; redHorse.revealed = true;
      gs.board[5][1] = redKing;
      gs.board[4][7] = blackRook;
      gs.board[6][6] = redHorse;
      gs.palaces.red = computeDynamicPalace(5, 1);
      gs.turn = 'black';
      gs.positionKeys = [positionKey(gs)];
      gs.lastProgressPly = 0;

      const seq: Array<[Coord, Coord]> = [
        [{ row: 4, col: 7 }, { row: 5, col: 7 }],
        [{ row: 5, col: 1 }, { row: 4, col: 1 }],
        [{ row: 5, col: 7 }, { row: 4, col: 7 }],
        [{ row: 4, col: 1 }, { row: 5, col: 1 }],
        [{ row: 4, col: 7 }, { row: 5, col: 7 }],
        [{ row: 5, col: 1 }, { row: 4, col: 1 }],
        [{ row: 5, col: 7 }, { row: 4, col: 7 }],
        [{ row: 4, col: 1 }, { row: 5, col: 1 }],
      ];
      for (const [from, to] of seq) {
        gs = applyMove(gs, from, to);
      }

      for (const diff of ['easy', 'medium', 'hard', 'master'] as const) {
        clearAiTranspositionTable();
        const mv = chooseAiMove(gs, diff, createSeededRng(7));
        expect(mv).not.toBeNull();
        const after = applyMove(gs, mv!.from, mv!.to);
        expect(after.winner).not.toBe('red');
      }
    }
  }, 15000);

  it('avoids check-and-chase (一将一捉) repetition and continues playing when dark pieces remain', () => {
    const gs = makeEmptyState('red');
    gs.palaces.red = computeDynamicPalace(6, 7);
    gs.palaces.black = computeDynamicPalace(4, 6);
    putPiece(gs, 11, 'red', 'king', 6, 7, true);
    putPiece(gs, 15, 'black', 'king', 4, 6, true);
    putPiece(gs, 20, 'black', 'elephant', 6, 6, false, 'red', 'soldier');
    putPiece(gs, 26, 'black', 'chariot', 2, 5, true);
    putPiece(gs, 27, 'red', 'cannon', 8, 4, true);
    putPiece(gs, 22, 'red', 'soldier', 7, 1, false, 'red', 'cannon');
    putPiece(gs, 18, 'red', 'chariot', 6, 2, false, 'red', 'soldier');
    putPiece(gs, 14, 'black', 'advisor', 3, 4, false, 'black', 'soldier');
    gs.positionKeys = [positionKey(gs)];

    let cur = gs;
    const seq: Array<[Coord, Coord]> = [
      [{ row: 8, col: 4 }, { row: 8, col: 6 }],
      [{ row: 4, col: 6 }, { row: 4, col: 5 }],
      [{ row: 8, col: 6 }, { row: 8, col: 5 }],
      [{ row: 4, col: 5 }, { row: 4, col: 6 }],
      [{ row: 8, col: 5 }, { row: 8, col: 6 }],
      [{ row: 4, col: 6 }, { row: 4, col: 5 }],
      [{ row: 8, col: 6 }, { row: 8, col: 5 }],
      [{ row: 4, col: 5 }, { row: 4, col: 6 }],
    ];
    for (const [from, to] of seq) {
      cur = applyMove(cur, from, to);
    }

    for (const diff of ['easy', 'medium', 'hard', 'master'] as const) {
      clearAiTranspositionTable();
      const mv = chooseAiMove(cur, diff, createSeededRng(11));
      expect(mv).not.toBeNull();
      const after = applyMove(cur, mv!.from, mv!.to);
      expect(after.winner).not.toBe('black');
      expect(after.draw).toBe(false);
    }
  }, 15000);

  it('preserves mate distance in Expectimax and avoids walking into mate-in-1 via dark flip', () => {
    // 复现真实对局 mxislafc_5f5y 第89手结构：黑双车 (1,2)/(1,4) 威胁 (1,2)->(1,3) 一步绝杀红帅 (2,3)，
    // 红方暗子众多，但必须走出反击/防守步（如车 (7,5)->(8,5) 叫将），绝不能因暗翻被夹紧到 -27800 而乱翻暗兵一步送死。
    const gs = makeEmptyState('red');
    putPiece(gs, 1, 'red', 'king', 2, 3, true);
    gs.palaces.red = computeDynamicPalace(1, 4);
    putPiece(gs, 2, 'black', 'king', 8, 6, true);
    gs.palaces.black = computeDynamicPalace(9, 7);
    putPiece(gs, 3, 'black', 'chariot', 1, 2, true);
    putPiece(gs, 4, 'black', 'chariot', 1, 4, true);
    putPiece(gs, 5, 'red', 'chariot', 7, 5, true);
    putPiece(gs, 6, 'red', 'cannon', 2, 7, true);
    putPiece(gs, 7, 'red', 'elephant', 6, 7, true);
    putPiece(gs, 8, 'black', 'soldier', 6, 0, false, 'red', 'soldier');
    putPiece(gs, 9, 'red', 'soldier', 6, 2, false, 'red', 'soldier');
    putPiece(gs, 10, 'black', 'advisor', 6, 8, false, 'red', 'soldier');
    putPiece(gs, 11, 'red', 'horse', 9, 0, false, 'red', 'chariot');
    putPiece(gs, 12, 'black', 'elephant', 9, 1, false, 'red', 'horse');
    gs.positionKeys = [positionKey(gs)];

    clearAiTranspositionTable();
    const res = chooseAiMoveWithStats(gs, 'master');
    expect(res.move).not.toBeNull();
    // 必须走车 (7,5) 防守/叫将，绝不能翻暗子送一步绝杀
    expect(res.move!.from).toEqual({ row: 7, col: 5 });
    expect(res.depth).toBeGreaterThanOrEqual(5);
  }, 15000);

  it('avoids depth-1 collapse under check chains and free blind-sniping in mixed mode', () => {
    // 复现真实对局 mxefocl9_jd7i 第25手结构：红帅明出在中腹 (4,1)、黑将仍暗、黑双炮加马可连续将军，
    // 过去因无界将军延伸 + 无裁剪暗子静态搜索导致 depth=2 耗尽全部 180k 节点并退化为 depth=1。
    const gs = makeEmptyState('red');
    putPiece(gs, 1, 'red', 'king', 4, 1, true);
    gs.palaces.red = computeDynamicPalace(4, 0);
    putPiece(gs, 2, 'black', 'cannon', 1, 2, true);
    putPiece(gs, 3, 'black', 'soldier', 1, 5, true);
    putPiece(gs, 4, 'black', 'elephant', 4, 4, true);
    putPiece(gs, 5, 'black', 'horse', 4, 5, true);
    putPiece(gs, 6, 'black', 'cannon', 4, 6, true);
    putPiece(gs, 7, 'red', 'soldier', 5, 8, true);
    putPiece(gs, 8, 'red', 'advisor', 6, 7, true);
    putPiece(gs, 9, 'red', 'soldier', 7, 8, true);
    putPiece(gs, 10, 'black', 'soldier', 8, 4, true);
    putPiece(gs, 11, 'red', 'soldier', 9, 1, true);
    putPiece(gs, 12, 'black', 'soldier', 9, 4, true);
    putPiece(gs, 13, 'black', 'king', 7, 1, false, 'red', 'cannon');
    putPiece(gs, 14, 'red', 'chariot', 2, 1, false, 'black', 'cannon');
    putPiece(gs, 15, 'red', 'cannon', 7, 7, false, 'red', 'cannon');
    putPiece(gs, 16, 'black', 'chariot', 0, 0, false, 'black', 'chariot');
    putPiece(gs, 17, 'red', 'horse', 0, 1, false, 'black', 'horse');
    putPiece(gs, 18, 'black', 'advisor', 0, 3, false, 'black', 'advisor');
    putPiece(gs, 19, 'red', 'advisor', 0, 4, false, 'black', 'king');
    putPiece(gs, 20, 'black', 'horse', 9, 7, false, 'red', 'horse');
    putPiece(gs, 21, 'red', 'chariot', 9, 8, false, 'red', 'chariot');
    gs.positionKeys = [positionKey(gs)];

    clearAiTranspositionTable();
    const res = chooseAiMoveWithStats(gs, 'master');
    expect(res.move).not.toBeNull();
    expect(res.depth).toBeGreaterThanOrEqual(4);
  }, 15000);
});
