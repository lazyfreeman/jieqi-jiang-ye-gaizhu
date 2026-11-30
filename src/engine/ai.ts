import {
  BOARD_COLS,
  BOARD_ROWS,
  findRevealedKing,
  getAllLegalMoves,
  getRemainingHiddenPool,
  isSideInCheck,
  isSquareAttackedBySide,
  oppositeSide,
  positionKey,
  REPETITION_LIMIT,
} from './rules';
import type { AiDifficulty, Coord, GameState, Piece, PieceType, Side } from './types';

const PIECE_VALUES: Record<PieceType, number> = {
  king: 12000,
  chariot: 920,
  cannon: 480,
  horse: 430,
  advisor: 240, // 揭棋自由斜走仕很灵活
  elephant: 260, // 揭棋可过河象价值较高
  soldier: 130,
};

interface AiMove {
  from: Coord;
  to: Coord;
}

interface PoolStats {
  total: number;
  expectedOwnValue: number;
  expectedEnemyValue: number;
  ownKingProb: number;
  enemyKingProb: number;
  ownPieceProb: number;
}

/**
 * 公平算牌：只根据“所有未翻出暗子构成的总池子”计算期望值，
 * 绝不偷看具体哪一颗暗子是什么身份。
 */
function computeFairPoolStats(state: GameState, perspective: Side): PoolStats {
  const pool = getRemainingHiddenPool(state);
  if (pool.total === 0) {
    return {
      total: 0,
      expectedOwnValue: 0,
      expectedEnemyValue: 0,
      ownKingProb: 0,
      enemyKingProb: 0,
      ownPieceProb: 0,
    };
  }

  let ownNonKingSum = 0;
  let enemyNonKingSum = 0;
  let ownCount = 0;
  for (const item of pool.pieces) {
    const val = item.type === 'king' ? 350 : PIECE_VALUES[item.type];
    if (item.owner === perspective) {
      ownCount++;
      ownNonKingSum += val;
    } else {
      enemyNonKingSum += val;
    }
  }

  return {
    total: pool.total,
    expectedOwnValue: ownNonKingSum / pool.total,
    expectedEnemyValue: enemyNonKingSum / pool.total,
    ownKingProb: pool.kingHidden[perspective] ? 1 / pool.total : 0,
    enemyKingProb: pool.kingHidden[oppositeSide(perspective)] ? 1 / pool.total : 0,
    ownPieceProb: ownCount / pool.total,
  };
}

/** 零泄漏视角翻转：仅基于根节点已算好的公开暗子池统计切换敌我视角 */
function flipPoolStats(pool: PoolStats): PoolStats {
  return {
    total: pool.total,
    expectedOwnValue: pool.expectedEnemyValue,
    expectedEnemyValue: pool.expectedOwnValue,
    ownKingProb: pool.enemyKingProb,
    enemyKingProb: pool.ownKingProb,
    ownPieceProb: pool.total > 0 ? 1 - pool.ownPieceProb : 0,
  };
}

function positionBonus(piece: Piece): number {
  const { row, col, owner, type } = piece;
  const centerBonus = (4 - Math.abs(col - 4)) * 6;
  if (type === 'soldier') {
    const crossed = owner === 'red' ? row <= 4 : row >= 5;
    const progress = owner === 'red' ? 9 - row : row;
    return (crossed ? 85 : 0) + progress * 10 + centerBonus;
  }
  if (type === 'horse' || type === 'cannon') {
    return centerBonus * 1.4 + (row >= 2 && row <= 7 ? 18 : 0);
  }
  if (type === 'chariot') {
    return centerBonus + (row >= 1 && row <= 8 ? 16 : 0);
  }
  if (type === 'advisor' || type === 'elephant') {
    return centerBonus;
  }
  return 0;
}

/** 仅用公开可见信息估算局面分（正数利好 perspective） */
function evaluatePublicState(state: GameState, perspective: Side, pool: PoolStats): number {
  let score = 0;
  const enemy = oppositeSide(perspective);

  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      if (!p) continue;
      if (p.revealed) {
        const val = PIECE_VALUES[p.type] + positionBonus(p);
        score += p.owner === perspective ? val : -val;
      } else {
        // 未翻开暗子的公开控制价值：位置本身给操控方一点先手机动权
        const slotBonus = p.slotType === 'chariot' ? 36 : p.slotType === 'cannon' ? 28 : 16;
        score += p.slotSide === perspective ? slotBonus : -slotBonus;
      }
    }
  }

  // 检查明将安全（被对方明子直接威胁时大幅扣分）
  const ownKing = findRevealedKing(state.board, perspective);
  const enemyKing = findRevealedKing(state.board, enemy);
  if (ownKing) {
    const attacked = isSquareAttackedBySide(state, ownKing.row, ownKing.col, enemy);
    if (attacked) score -= 420;
  }
  if (enemyKing) {
    const attacked = isSquareAttackedBySide(state, enemyKing.row, enemyKing.col, perspective);
    if (attacked) score += 320;
  }

  // 轻微偏好先翻开有优势的暗子分布
  score += (pool.ownPieceProb - 0.5) * 20;

  return score;
}

interface SearchHistoryEntry {
  moverSide: Side;
  gaveCheck: boolean;
}

interface SearchRepetitionTracker {
  /** 从最近一次翻子或吃子起的所有局面键（仅在无进展的明子走法序列内递增，绝不泄漏暗子身份） */
  keys: string[];
  /** 与 keys 对齐的走法记录：moves[i] 表示从 keys[i] 走到 keys[i + 1] 的走法 */
  moves: SearchHistoryEntry[];
}

function createRepetitionTracker(state: GameState): SearchRepetitionTracker {
  const keys = state.positionKeys ?? [];
  if (keys.length === 0) {
    return {
      keys: [positionKey(state)],
      moves: [],
    };
  }
  const progressPly = Math.min(Math.max(0, state.lastProgressPly ?? 0), keys.length - 1);
  return {
    keys: keys.slice(progressPly),
    moves: state.history.slice(progressPly).map((m) => ({
      moverSide: m.moverSide,
      gaveCheck: m.gaveCheck,
    })),
  };
}

function evaluateQuietRepetition(
  tracker: SearchRepetitionTracker,
  nextKey: string,
  mover: Side,
  gaveCheck: boolean
): 'none' | 'lose' | 'draw' | 'warn_check_repeat' {
  const firstIdx = tracker.keys.indexOf(nextKey);
  if (firstIdx < 0) return 'none';

  let occurrences = 0;
  for (const k of tracker.keys) {
    if (k === nextKey) occurrences++;
  }
  const newOccurrences = occurrences + 1;

  const cycleMoves: SearchHistoryEntry[] = tracker.moves.slice(firstIdx);
  cycleMoves.push({ moverSide: mover, gaveCheck });

  if (newOccurrences >= REPETITION_LIMIT) {
    const redMoves = cycleMoves.filter((m) => m.moverSide === 'red');
    const blackMoves = cycleMoves.filter((m) => m.moverSide === 'black');
    const redAllCheck = redMoves.length > 0 && redMoves.every((m) => m.gaveCheck);
    const blackAllCheck = blackMoves.length > 0 && blackMoves.every((m) => m.gaveCheck);

    if (redAllCheck && blackAllCheck) {
      return 'draw';
    }
    if (redAllCheck) {
      return mover === 'red' ? 'lose' : 'none';
    }
    if (blackAllCheck) {
      return mover === 'black' ? 'lose' : 'none';
    }
    return 'draw';
  }

  if (newOccurrences === REPETITION_LIMIT - 1 && gaveCheck) {
    const moverMoves = cycleMoves.filter((m) => m.moverSide === mover);
    if (moverMoves.length > 0 && moverMoves.every((m) => m.gaveCheck)) {
      return 'warn_check_repeat';
    }
  }

  return 'none';
}

/**
 * 公开态的模拟走子（不读取暗子隐藏身份！）：
 * 用于 AI 向前推演时模拟“移动明子”或“评估翻暗子的风险收益”，确保绝对不作弊。
 */
function simulatePublicMove(
  state: GameState,
  from: Coord,
  to: Coord,
  pool: PoolStats,
  tracker: SearchRepetitionTracker
): {
  nextState: GameState;
  immediateBonus: number;
  terminalWinner: Side | null;
  terminalDraw: boolean;
  nextTracker: SearchRepetitionTracker;
} {
  const mover = state.turn;
  const enemy = oppositeSide(mover);
  const src = state.board[from.row][from.col]!;
  const dst = state.board[to.row][to.col];

  let immediateBonus = 0;
  let terminalWinner: Side | null = null;
  let terminalDraw = false;

  // 吃明子
  if (dst && dst.revealed) {
    if (dst.type === 'king') {
      terminalWinner = dst.owner === enemy ? mover : enemy;
      immediateBonus += dst.owner === enemy ? 20000 : -20000;
    } else {
      immediateBonus += dst.owner === enemy ? PIECE_VALUES[dst.type] * 0.2 : -PIECE_VALUES[dst.type];
    }
  } else if (dst && !dst.revealed) {
    // 盲吃暗子：公平算牌，不读取暗子真实身份
    if (pool.total === 1 && pool.enemyKingProb === 1) {
      // 公开暗子池仅剩最后 1 枚且必为敌将 -> 必然盲狙绝杀
      terminalWinner = mover;
      immediateBonus += 20000;
    } else if (pool.total === 1 && pool.ownKingProb === 1) {
      // 公开暗子池仅剩最后 1 枚且必为己将 -> 必然误杀判负
      terminalWinner = enemy;
      immediateBonus -= 20000;
    } else {
      const isOwnDark = dst.slotSide === mover;
      const expectedKingSwing = (pool.enemyKingProb - pool.ownKingProb) * 2200;
      const expectedMaterialSwing = (pool.expectedEnemyValue - pool.expectedOwnValue) * 0.65;
      const slotControlDelta = isOwnDark ? -35 : 45;
      immediateBonus += expectedKingSwing + expectedMaterialSwing + slotControlDelta;
    }
  }

  // 若移动的是暗子，按期望值评估翻子利弊（避免大优时盲目瞎翻把子送给对手）
  if (!src.revealed) {
    const flipExpected = pool.expectedOwnValue - pool.expectedEnemyValue;
    immediateBonus += flipExpected * 0.45 + 22;
  }

  // 浅克隆棋盘供下一层推演（如果翻暗子，在模拟态中假设它翻出后暂时保留为普通中立兵力估值，不泄漏真实身份）
  const board = state.board.map((row) => row.map((p) => (p ? { ...p } : null)));
  const movedPiece = board[from.row][from.col]!;
  board[from.row][from.col] = null;
  movedPiece.row = to.row;
  movedPiece.col = to.col;
  if (!movedPiece.revealed) {
    // 模拟态不偷看真实身份：以“平均中立棋子”继续推演占位（保留原阵营占位避免假穿墙）
    movedPiece.revealed = true;
    movedPiece.owner = mover;
    movedPiece.type = 'soldier';
  }
  board[to.row][to.col] = movedPiece;

  const nextState: GameState = {
    ...state,
    board,
    turn: enemy,
    winner: terminalWinner,
  };

  // 仅对“明子无吃子”的走法跟踪重复局面：翻子或吃子绝对不可能回到历史局面，同时保证零暗子信息泄漏
  let nextTracker: SearchRepetitionTracker = { keys: [], moves: [] };
  if (!terminalWinner && src.revealed && !dst && tracker.keys.length > 0) {
    const nextKey = positionKey(nextState);
    const gaveCheck = isSideInCheck(nextState, enemy);
    const repStatus = evaluateQuietRepetition(tracker, nextKey, mover, gaveCheck);
    if (repStatus === 'lose') {
      terminalWinner = enemy;
      nextState.winner = enemy;
    } else if (repStatus === 'draw') {
      terminalDraw = true;
      nextState.draw = true;
    } else if (repStatus === 'warn_check_repeat') {
      // 抵消 evaluatePublicState 中将军加分 (+320)，避免 AI 为了刷将军分反复进入长将循环
      immediateBonus -= 360;
    }
    nextTracker = {
      keys: [...tracker.keys, nextKey],
      moves: [...tracker.moves, { moverSide: mover, gaveCheck }],
    };
  }

  return { nextState, immediateBonus, terminalWinner, terminalDraw, nextTracker };
}

function orderMoves(
  state: GameState,
  moves: Array<{ from: Coord; to: Coord; piece: Piece }>,
  pool: PoolStats
): Array<{ from: Coord; to: Coord; piece: Piece }> {
  const mover = state.turn;
  const darkCaptureEv =
    (pool.enemyKingProb - pool.ownKingProb) * 2200 +
    (pool.expectedEnemyValue - pool.expectedOwnValue) * 0.65;

  return moves.slice().sort((a, b) => {
    const scoreOf = (m: { from: Coord; to: Coord; piece: Piece }): number => {
      const target = state.board[m.to.row][m.to.col];
      let s = 0;
      if (target) {
        if (target.revealed) {
          s += target.type === 'king' ? 100000 : PIECE_VALUES[target.type] * 2;
        } else if (target.slotSide !== mover) {
          s += Math.max(120, 320 + darkCaptureEv * 0.5);
        } else if (pool.total === 1 && pool.enemyKingProb === 1) {
          s += 90000;
        } else if (darkCaptureEv > 40) {
          s += 180 + darkCaptureEv * 0.5;
        } else {
          s += -60;
        }
      }
      if (!m.piece.revealed) {
        s += 80;
      }
      return s;
    };
    return scoreOf(b) - scoreOf(a);
  });
}

function negamax(
  state: GameState,
  depth: number,
  alpha: number,
  beta: number,
  rootSide: Side,
  rootPool: PoolStats,
  tracker: SearchRepetitionTracker
): number {
  const current = state.turn;
  const currentPool = current === rootSide ? rootPool : flipPoolStats(rootPool);
  if (depth === 0 || state.winner || state.draw) {
    return evaluatePublicState(state, current, currentPool);
  }

  const legal = orderMoves(state, getAllLegalMoves(state, current), currentPool);
  if (legal.length === 0) {
    return -15000 - depth * 10;
  }

  let best = -Infinity;
  // 控制分支上限以保证在手机端/B站WebView也能瞬时响应
  const limit = depth >= 2 ? Math.min(legal.length, 26) : Math.min(legal.length, 18);

  for (let i = 0; i < limit; i++) {
    const mv = legal[i];
    const { nextState, immediateBonus, terminalWinner, terminalDraw, nextTracker } =
      simulatePublicMove(state, mv.from, mv.to, currentPool, tracker);

    let val: number;
    if (terminalWinner) {
      val = terminalWinner === current ? 25000 + depth * 100 : -25000 - depth * 100;
    } else if (terminalDraw) {
      val = 0;
    } else {
      val = immediateBonus - negamax(nextState, depth - 1, -beta, -alpha, rootSide, rootPool, nextTracker);
    }

    if (val > best) best = val;
    if (best > alpha) alpha = best;
    if (alpha >= beta) break;
  }

  return best;
}

export function chooseAiMove(
  state: GameState,
  difficulty: AiDifficulty,
  rng: () => number = Math.random
): AiMove | null {
  if (state.winner || state.draw) return null;
  const side = state.turn;
  const pool = computeFairPoolStats(state, side);
  const legal = orderMoves(state, getAllLegalMoves(state, side), pool);
  if (legal.length === 0) return null;

  // 第一优先级：如果可以直接吃掉对方已翻出的明将（含飞将），任何难度立刻吃！
  for (const mv of legal) {
    const target = state.board[mv.to.row][mv.to.col];
    if (target && target.revealed && target.type === 'king' && target.owner !== side) {
      return { from: mv.from, to: mv.to };
    }
  }

  // 公平算牌必胜：若全盘仅剩最后 1 枚暗子且己将已现身、敌将未现身，吃掉它必赢（含己方半场暗子）
  if (pool.total === 1 && pool.enemyKingProb === 1) {
    for (const mv of legal) {
      const target = state.board[mv.to.row][mv.to.col];
      if (target && !target.revealed) {
        return { from: mv.from, to: mv.to };
      }
    }
  }

  const rootTracker = createRepetitionTracker(state);
  const depth = difficulty === 'easy' ? 1 : difficulty === 'medium' ? 2 : 3;
  const noiseRange = difficulty === 'easy' ? 220 : difficulty === 'medium' ? 45 : 10;

  let bestScore = -Infinity;
  let bestMoves: AiMove[] = [];

  for (const mv of legal) {
    const dst = state.board[mv.to.row][mv.to.col];
    const { nextState, immediateBonus, terminalWinner, terminalDraw, nextTracker } =
      simulatePublicMove(state, mv.from, mv.to, pool, rootTracker);

    let score: number;
    if (terminalWinner) {
      score = terminalWinner === side ? 30000 : -30000;
    } else if (terminalDraw) {
      score = 0;
    } else if (mv.piece.revealed && getAllLegalMoves(nextState, oppositeSide(side)).length === 0) {
      // 明子走出直接绝杀 / 困毙，立即锁定胜局（若吃掉暗子且有误杀己将风险，按期望折算）
      if (!dst || dst.revealed || pool.ownKingProb === 0) {
        score = 29000;
      } else {
        score = (1 - 2 * pool.ownKingProb) * 26000;
      }
    } else {
      score = immediateBonus - negamax(nextState, depth - 1, -Infinity, Infinity, side, pool, nextTracker);
    }

    score += (rng() - 0.5) * noiseRange;

    if (score > bestScore + 1e-6) {
      bestScore = score;
      bestMoves = [{ from: mv.from, to: mv.to }];
    } else if (Math.abs(score - bestScore) <= 1e-6) {
      bestMoves.push({ from: mv.from, to: mv.to });
    }
  }

  const pick = bestMoves[Math.floor(rng() * bestMoves.length)];
  return pick ?? { from: legal[0].from, to: legal[0].to };
}
