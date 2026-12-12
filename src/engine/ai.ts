import {
  forwardNnue,
  forwardNnueFromAccumulator,
  forwardNnueV2,
  forwardNnueV2FromAccumulators,
  getActiveNnue,
  MAX_PIECE_COUNTS,
  NNUE_DENSE_DIM,
  NNUE_ENEMY_PALACE_OFFSET,
  NNUE_OWN_PALACE_OFFSET,
  NNUE_REL_ENEMY_KING_OFFSET,
  NNUE_REL_KING_SLOTS,
  NNUE_REL_OWN_KING_OFFSET,
  type DecodedNnueNetwork,
} from './nnue';
import {
  BOARD_COLS,
  BOARD_ROWS,
  getGameVariant,
  getRemainingHiddenPool,
  getRuleWarning,
  oppositeSide,
  REPETITION_LIMIT,
} from './rules';
import type { AiDifficulty, Coord, GameState, Palace, PieceType } from './types';

// ============================================================================
// 内部高速公开盘面编码（彻底剥离暗子真实身份，数学层面保证 100% 公平不作弊）
// ============================================================================
// 0        : 空
// 1..7     : 红方明子 (1=帅, 2=仕, 3=相, 4=马, 5=车, 6=炮, 7=兵)
// 8..14    : 黑方明子 (8=将, 9=士, 10=象, 11=马, 12=车, 13=炮, 14=卒)
// 15..21   : 红半场暗子槽位 (15=暗帅位 .. 21=暗兵位)
// 22..28   : 黑半场暗子槽位 (22=暗将位 .. 28=暗卒位)

const EMPTY = 0;
const PT_KING = 1;
const PT_ADVISOR = 2;
const PT_ELEPHANT = 3;
const PT_HORSE = 4;
const PT_CHARIOT = 5;
const PT_CANNON = 6;
const PT_SOLDIER = 7;

const SIDE_RED = 0;
const SIDE_BLACK = 1;

const BOARD_SIZE = 90; // 10 * 9
const MAX_PLY = 32;
const MAX_MOVES = 128;

const INF = 32000;
const MATE_SCORE = 28000;
const MATE_THRESHOLD = 25000;

const PIECE_TYPE_TO_CODE: Record<PieceType, number> = {
  king: PT_KING,
  advisor: PT_ADVISOR,
  elephant: PT_ELEPHANT,
  horse: PT_HORSE,
  chariot: PT_CHARIOT,
  cannon: PT_CANNON,
  soldier: PT_SOLDIER,
};

// 兵种基础子力价值（针对揭棋自由仕/过河象/动态九宫调优）
const PIECE_VAL = new Int16Array([
  0,
  12000, // king
  255, // advisor（揭棋全盘斜走，攻守极灵活）
  270, // elephant（揭棋可过河，控制力强）
  445, // horse
  940, // chariot
  490, // cannon（开中局暗子多、炮架充裕）
  145, // soldier
]);

// 暗子初始槽位的公开先手控制分（仅基于公开初始位）
const DARK_SLOT_VAL = new Int16Array([
  0,
  18, // king slot
  20, // advisor slot
  22, // elephant slot
  30, // horse slot
  46, // chariot slot
  38, // cannon slot
  16, // soldier slot
]);

// MVV-LVA 排序用受害者/攻击者权重
const MVV_VAL = new Int16Array([0, 10000, 260, 275, 450, 950, 500, 150]);

// ============================================================================
// 红方视角子力位置表 (PST, 90格: row 0 为黑底线，row 9 为红底线)
// 黑方视角直接查 row 翻转: sqMirror = (9 - r) * 9 + c
// ============================================================================

const PST_CHARIOT = new Int16Array([
  18, 26, 22, 28, 32, 28, 22, 26, 18,
  24, 34, 30, 38, 42, 38, 30, 34, 24,
  20, 30, 28, 34, 38, 34, 28, 30, 20,
  16, 26, 24, 30, 34, 30, 24, 26, 16,
  14, 24, 22, 28, 32, 28, 22, 24, 14,
  12, 20, 18, 24, 26, 24, 18, 20, 12,
   8, 16, 14, 20, 22, 20, 14, 16,  8,
   6, 14, 12, 16, 18, 16, 12, 14,  6,
   4, 10, 10, 14, 16, 14, 10, 10,  4,
  -6,  6,  8, 12, 14, 12,  8,  6, -6,
]);

const PST_HORSE = new Int16Array([
  -18,  4, 10, 14, 12, 14, 10,  4, -18,
   -8, 14, 24, 28, 26, 28, 24, 14,  -8,
   -4, 18, 30, 36, 38, 36, 30, 18,  -4,
   -2, 16, 28, 34, 36, 34, 28, 16,  -2,
   -4, 14, 24, 30, 32, 30, 24, 14,  -4,
   -6, 12, 20, 24, 26, 24, 20, 12,  -6,
   -8,  8, 16, 20, 22, 20, 16,  8,  -8,
  -10,  6, 12, 14, 16, 14, 12,  6, -10,
  -14,  0,  6,  8, 10,  8,  6,  0, -14,
  -22, -8, -2,  2,  0,  2, -2, -8, -22,
]);

const PST_CANNON = new Int16Array([
   8, 12, 16, 18, 22, 18, 16, 12,  8,
  10, 14, 18, 22, 26, 22, 18, 14, 10,
  10, 16, 20, 24, 30, 24, 20, 16, 10,
   8, 14, 18, 22, 28, 22, 18, 14,  8,
   6, 12, 16, 20, 26, 20, 16, 12,  6,
   4, 10, 14, 18, 22, 18, 14, 10,  4,
   2,  8, 12, 16, 20, 16, 12,  8,  2,
   2,  8, 10, 14, 18, 14, 10,  8,  2,
   0,  4,  6, 10, 12, 10,  6,  4,  0,
  -4,  2,  4,  8, 10,  8,  4,  2, -4,
]);

// 自由仕：中腹四通八达价值高，边缘拐角机动性差
const PST_ADVISOR = new Int16Array([
  -10,  0,  2,  4,  4,  4,  2,  0, -10,
    0, 12, 16, 18, 18, 18, 16, 12,   0,
    2, 16, 22, 26, 26, 26, 22, 16,   2,
    4, 18, 24, 28, 30, 28, 24, 18,   4,
    4, 18, 24, 28, 30, 28, 24, 18,   4,
    4, 16, 22, 26, 28, 26, 22, 16,   4,
    2, 14, 20, 24, 24, 24, 20, 14,   2,
    0, 10, 16, 18, 18, 18, 16, 10,   0,
   -2,  6, 10, 12, 14, 12, 10,  6,  -2,
  -12, -2,  2,  4,  4,  4,  2, -2, -12,
]);

// 过河象：中路与河界附近控制四个方向价值最高
const PST_ELEPHANT = new Int16Array([
  -8, -4,  2,  4,  6,  4,  2, -4, -8,
  -4,  4, 10, 12, 14, 12, 10,  4, -4,
   2, 10, 18, 20, 22, 20, 18, 10,  2,
   4, 12, 20, 24, 26, 24, 20, 12,  4,
   6, 14, 22, 26, 28, 26, 22, 14,  6,
   6, 14, 22, 26, 28, 26, 22, 14,  6,
   4, 12, 20, 24, 26, 24, 20, 12,  4,
   2, 10, 16, 18, 20, 18, 16, 10,  2,
  -4,  4,  8, 10, 12, 10,  8,  4, -4,
  -8, -4,  2,  4,  6,  4,  2, -4, -8,
]);

// 兵/卒：过河(row <= 4)后大幅升值，逼近敌方底线或中心极具威力
const PST_SOLDIER = new Int16Array([
   15, 22, 28, 34, 38, 34, 28, 22, 15,
   48, 66, 82, 94, 98, 94, 82, 66, 48,
   46, 64, 80, 92, 96, 92, 80, 64, 46,
   40, 56, 70, 82, 86, 82, 70, 56, 40,
   30, 44, 56, 66, 70, 66, 56, 44, 30,
    2,  6, 10, 14, 18, 14, 10,  6,  2,
    0,  4,  8, 10, 14, 10,  8,  4,  0,
   -2,  0,  4,  6,  8,  6,  4,  0, -2,
   -4, -2,  0,  2,  4,  2,  0, -2, -4,
   -6, -4, -2,  0,  0,  0, -2, -4, -6,
]);

const PST_BY_TYPE: (Int16Array | null)[] = [
  null,
  null, // king 由动态九宫安全评估接管
  PST_ADVISOR,
  PST_ELEPHANT,
  PST_HORSE,
  PST_CHARIOT,
  PST_CANNON,
  PST_SOLDIER,
];

// ============================================================================
// Zobrist 64-bit 哈希（双 Uint32，零 BigInt 分配）
// ============================================================================

const ZOBRIST_PIECE_LO = new Uint32Array(29 * BOARD_SIZE);
const ZOBRIST_PIECE_HI = new Uint32Array(29 * BOARD_SIZE);
const ZOBRIST_PALACE_LO = new Uint32Array(2 * 56);
const ZOBRIST_PALACE_HI = new Uint32Array(2 * 56);
let ZOBRIST_SIDE_LO = 0;
let ZOBRIST_SIDE_HI = 0;
let ZOBRIST_FACTION_LO = 0;
let ZOBRIST_FACTION_HI = 0;

(function initZobrist() {
  let s = 0x9e3779b9;
  const nextU32 = (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) >>> 0;
  };
  for (let i = 0; i < ZOBRIST_PIECE_LO.length; i++) {
    ZOBRIST_PIECE_LO[i] = nextU32();
    ZOBRIST_PIECE_HI[i] = nextU32();
  }
  for (let i = 0; i < ZOBRIST_PALACE_LO.length; i++) {
    ZOBRIST_PALACE_LO[i] = nextU32();
    ZOBRIST_PALACE_HI[i] = nextU32();
  }
  ZOBRIST_SIDE_LO = nextU32();
  ZOBRIST_SIDE_HI = nextU32();
  ZOBRIST_FACTION_LO = nextU32();
  ZOBRIST_FACTION_HI = nextU32();
})();

// ============================================================================
// 固定大小置换表 (65536 槽位, ~1 MB, 零 GC)
// ============================================================================

const TT_SIZE = 1 << 16; // 65536
const TT_MASK = TT_SIZE - 1;
const TT_EMPTY = 0;
const TT_EXACT = 1;
const TT_LOWER = 2;
const TT_UPPER = 3;

const ttKeyLo = new Uint32Array(TT_SIZE);
const ttKeyHi = new Uint32Array(TT_SIZE);
const ttScore = new Int16Array(TT_SIZE);
const ttDepth = new Int8Array(TT_SIZE);
const ttFlag = new Uint8Array(TT_SIZE);
const ttBestMove = new Uint16Array(TT_SIZE);
const ttGen = new Uint8Array(TT_SIZE);
let currentTtGen = 1;

function bumpTtGeneration(): void {
  currentTtGen = (currentTtGen + 1) & 0xff;
  if (currentTtGen === 0) {
    ttFlag.fill(TT_EMPTY);
    currentTtGen = 1;
  }
}

export function clearAiTranspositionTable(): void {
  ttFlag.fill(TT_EMPTY);
  currentTtGen = 1;
}

function ttStore(
  hashLo: number,
  hashHi: number,
  depth: number,
  score: number,
  flag: number,
  bestMove: number,
  ply: number
): void {
  const idx = hashLo & TT_MASK;
  // 替换策略：不同代或更深或精确值直接替换
  if (
    ttFlag[idx] !== TT_EMPTY &&
    ttGen[idx] === currentTtGen &&
    ttKeyLo[idx] === hashLo &&
    ttKeyHi[idx] === hashHi &&
    ttDepth[idx] > depth &&
    flag !== TT_EXACT
  ) {
    return;
  }
  let storedScore = score;
  if (storedScore > MATE_THRESHOLD) storedScore += ply;
  else if (storedScore < -MATE_THRESHOLD) storedScore -= ply;

  ttKeyLo[idx] = hashLo;
  ttKeyHi[idx] = hashHi;
  ttDepth[idx] = depth;
  ttScore[idx] = storedScore;
  ttFlag[idx] = flag;
  ttBestMove[idx] = bestMove;
  ttGen[idx] = currentTtGen;
}

// ============================================================================
// 辅助编解码函数
// ============================================================================

function isRevealed(code: number): boolean {
  return code >= 1 && code <= 14;
}

function isDark(code: number): boolean {
  return code >= 15;
}

function apparentSideOf(code: number): number {
  if (code <= 7) return SIDE_RED;
  if (code <= 14) return SIDE_BLACK;
  return code <= 21 ? SIDE_RED : SIDE_BLACK;
}

function moveTypeOf(code: number): number {
  if (code <= 7) return code;
  if (code <= 14) return code - 7;
  if (code <= 21) return code - 14;
  return code - 21;
}

function revealedCode(side: number, pt: number): number {
  return side === SIDE_RED ? pt : pt + 7;
}

function darkCode(slotSide: number, slotPt: number): number {
  return slotSide === SIDE_RED ? slotPt + 14 : slotPt + 21;
}

function canCaptureCode(target: number, attackerSide: number, isFaction: boolean): boolean {
  if (target === EMPTY) return true;
  if (target >= 15) {
    // 全盘混洗：任意暗子皆可吃；阵营分洗：只能吃敌方半场暗子
    return isFaction ? apparentSideOf(target) !== attackerSide : true;
  }
  return (target <= 7 ? SIDE_RED : SIDE_BLACK) !== attackerSide;
}

function encodeMove(fromSq: number, toSq: number): number {
  return (fromSq << 7) | toSq;
}

function moveFrom(mv: number): number {
  return mv >>> 7;
}

function moveTo(mv: number): number {
  return mv & 0x7f;
}

function isInTraditionalPalace(r: number, c: number, side: number): boolean {
  if (c < 3 || c > 5) return false;
  return side === SIDE_RED ? r >= 7 && r <= 9 : r >= 0 && r <= 2;
}

// ============================================================================
// 风险不对称效用转换（决策论精确处理暗将盲狙与翻子自曝风险）
// ============================================================================

const WIN_PROB_SCALE = 420;

function scoreToWinProb(score: number): number {
  if (score >= MATE_THRESHOLD) return 1.0;
  if (score <= -MATE_THRESHOLD) return 0.0;
  const clamped = score > 4500 ? 4500 : score < -4500 ? -4500 : score;
  return 1 / (1 + Math.exp(-clamped / WIN_PROB_SCALE));
}

function winProbToScore(prob: number): number {
  if (prob >= 0.99999) return MATE_SCORE - 200;
  if (prob <= 0.00001) return -(MATE_SCORE - 200);
  const raw = WIN_PROB_SCALE * Math.log(prob / (1 - prob));
  return raw > 4500 ? 4500 : raw < -4500 ? -4500 : raw;
}

/**
 * 给定“未触发立即胜负时的延续局面分 contScore”，以及本步触发直接获胜的概率 pWin、
 * 触发直接判负的概率 pLose，计算精确的风险调整期望分数：
 * - 大优时赌 50/50 会被严厉扣分（稳健守胜）；
 * - 大劣时赌 50/50 会获得正向收益（劣势搏杀盲狙）；
 * - 单向风险（只可能赢或只可能输）自动给出极强奖惩；
 * - 严格保留必杀/被杀步数距离，避免“1步必死暗翻”反超“多步顽抗防守”。
 */
function combineRiskAdjustedScore(contScore: number, pWin: number, pLose: number): number {
  if (pWin >= 0.99999) return MATE_SCORE - 50;
  if (pLose >= 0.99999) return -(MATE_SCORE - 50);
  if (pWin <= 0 && pLose <= 0) return contScore;
  if (pWin <= 0 && contScore <= -MATE_THRESHOLD) {
    return contScore;
  }
  if (pLose <= 0 && contScore >= MATE_THRESHOLD) {
    return contScore;
  }

  const stay = Math.max(0, 1 - pWin - pLose);
  const wCont = scoreToWinProb(contScore);
  const wEff = pWin + stay * wCont;
  return Math.round(winProbToScore(wEff));
}

/**
 * combineRiskAdjustedScore 的精确单调逆映射：
 * 求使 combineRiskAdjustedScore(s, pWin, pLose) == target 的临界延续分 s。
 * 彻底消除高 pWin/pLose 时固定 riskMargin 导致的虚假 fail-high 误截断。
 */
function invertRiskBound(target: number, pWin: number, pLose: number): number {
  if (pWin <= 0 && pLose <= 0) return target;
  if (pWin <= 0 && target <= -MATE_THRESHOLD) return target;
  if (pLose <= 0 && target >= MATE_THRESHOLD) return target;
  const stay = 1 - pWin - pLose;
  if (stay <= 1e-6) return target > 0 ? INF : -INF;
  const wTarget = scoreToWinProb(target);
  const wNeed = (wTarget - pWin) / stay;
  if (wNeed >= 0.99999) return INF;
  if (wNeed <= 0.00001) return -INF;
  return Math.round(winProbToScore(wNeed));
}

/**
 * 计算带概率风险子节点的精确 alpha/beta 窗口（含 6cp 舍入余量）：
 * 要求 combine(-child + delta, pWin, pLose) ∈ (alpha, beta)
 * <=> child ∈ (delta - invBeta, delta - invAlpha)。
 */
function computeRiskChildAlpha(beta: number, delta: number, pWin: number, pLose: number): number {
  if (pWin <= 0 && pLose <= 0) return Math.max(-INF, delta - beta);
  const invBeta = invertRiskBound(beta, pWin, pLose);
  if (invBeta >= INF) return -INF;
  if (invBeta <= -INF) return INF;
  return Math.max(-INF, delta - invBeta - 6);
}

function computeRiskChildBeta(alpha: number, delta: number, pWin: number, pLose: number): number {
  if (pWin <= 0 && pLose <= 0) return Math.min(INF, delta - alpha);
  const invAlpha = invertRiskBound(alpha, pWin, pLose);
  if (invAlpha <= -INF) return INF;
  if (invAlpha >= INF) return -INF;
  return Math.min(INF, delta - invAlpha + 6);
}

function computeDynamicPalaceBoundsFromSq(sq: number): PalaceBounds {
  const r = (sq / 9) | 0;
  const c = sq - r * 9;
  const minRow = Math.max(0, Math.min(BOARD_ROWS - 3, r - 1));
  const minCol = Math.max(0, Math.min(BOARD_COLS - 3, c - 1));
  return {
    present: true,
    minRow,
    maxRow: minRow + 2,
    minCol,
    maxCol: minCol + 2,
  };
}

function palaceZobristIndex(side: number, pal: PalaceBounds): number {
  return side * 56 + pal.minRow * 7 + pal.minCol;
}

// ============================================================================
// 内部搜索状态结构
// ============================================================================

interface PalaceBounds {
  present: boolean;
  minRow: number;
  maxRow: number;
  minCol: number;
  maxCol: number;
}

interface SearchUndo {
  fromSq: number;
  toSq: number;
  movedCode: number;
  capturedCode: number;
  prevRedKingSq: number;
  prevBlackKingSq: number;
  prevHashLo: number;
  prevHashHi: number;
  prevHiddenTotal: number;
  prevHiddenRed: number;
  prevHiddenBlack: number;
  prevQuietStart: number;
  prevQuietLen: number;
  prevAccPly: number;
}

interface PoolSummary {
  /** 14 维：[红0..6 (king..soldier), 黑7..13 (king..soldier)] */
  counts: Float32Array;
  total: number;
  redCount: number;
  blackCount: number;
  redValueSum: number;
  blackValueSum: number;
  redNonKingCount: number;
  blackNonKingCount: number;
  redNonKingValueSum: number;
  blackNonKingValueSum: number;
}

interface SearchContext {
  board: Int8Array;
  turn: number; // 0=red, 1=black
  isFaction: boolean;
  redKingSq: number; // -1 if hidden
  blackKingSq: number; // -1 if hidden
  palaces: [PalaceBounds, PalaceBounds];
  hashLo: number;
  hashHi: number;

  /** 根节点公开暗子池（搜索期间只读比例，随 hiddenTotal / hiddenBySide 递减） */
  rootPool: PoolSummary;
  hiddenTotal: number;
  hiddenBySide: [number, number];
  /** 阵营分洗模式：每方非将暗子均价（用于 SEE、招法排序与静态搜索） */
  factionDarkNonKingVal: [number, number];

  // 重复局面跟踪（栈式切片 [quietStart .. quietLen - 1]，支持翻子/吃子/空着回溯绝不破坏父层历史）
  quietHashLo: Uint32Array;
  quietHashHi: Uint32Array;
  quietMover: Uint8Array;
  quietGaveCheck: Uint8Array;
  quietHasTrueChase: Uint8Array;
  quietStart: number;
  quietLen: number;
  rootSide: number;

  // 搜索缓冲（每层独立切片，零分配）
  moveBuf: Int32Array;
  scoreBuf: Int32Array;
  quietTriedBuf: Int32Array;
  undoStack: SearchUndo[];

  // 启发式表
  killers: Int32Array; // MAX_PLY * 2
  history: Int32Array; // 2 * 90 * 90
  countermoves: Int32Array; // 90 * 90

  // SEE 复用缓冲（零分配）
  seeGain: Int32Array;
  seeRemSq: Int32Array;
  seeRemCode: Int32Array;

  // NNUE 复用缓冲与双视角增量累加器
  pieceVal: Int16Array;
  hiddenKingPoolVal: number;
  nnueSparse: Int32Array;
  nnueSparseOpp: Int32Array;
  nnueDense: Float32Array;
  nnueDenseOpp: Float32Array;
  nnueNet: DecodedNnueNetwork | null;
  nnueAccRed: Float32Array | null;
  nnueAccBlack: Float32Array | null;
  nnueAccPly: number;

  // 搜索控制
  nodes: number;
  maxNodes: number;
  extLimit: number;
  aborted: boolean;
  contempt: number;
}

function createEmptyPalace(): PalaceBounds {
  return { present: false, minRow: 0, maxRow: 0, minCol: 0, maxCol: 0 };
}

function palaceToBounds(palace: Palace | null): PalaceBounds {
  if (!palace) return createEmptyPalace();
  return {
    present: true,
    minRow: palace.minRow,
    maxRow: palace.maxRow,
    minCol: palace.minCol,
    maxCol: palace.maxCol,
  };
}

function buildSearchContext(state: GameState): SearchContext {
  const isFaction = getGameVariant(state) === 'faction';
  const board = new Int8Array(BOARD_SIZE);
  let redKingSq = -1;
  let blackKingSq = -1;
  let hashLo = isFaction ? ZOBRIST_FACTION_LO : 0;
  let hashHi = isFaction ? ZOBRIST_FACTION_HI : 0;
  let hiddenCountOnBoard = 0;
  let hiddenRedOnBoard = 0;
  let hiddenBlackOnBoard = 0;

  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      if (!p) continue;
      const sq = r * 9 + c;
      let code: number;
      if (p.revealed) {
        const s = p.owner === 'red' ? SIDE_RED : SIDE_BLACK;
        const pt = PIECE_TYPE_TO_CODE[p.type];
        code = revealedCode(s, pt);
        if (pt === PT_KING) {
          if (s === SIDE_RED) redKingSq = sq;
          else blackKingSq = sq;
        }
      } else {
        // 严格仅读取公开槽位信息，彻底丢弃 p.owner / p.type！
        const s = p.slotSide === 'red' ? SIDE_RED : SIDE_BLACK;
        const pt = PIECE_TYPE_TO_CODE[p.slotType];
        code = darkCode(s, pt);
        hiddenCountOnBoard++;
        if (s === SIDE_RED) hiddenRedOnBoard++;
        else hiddenBlackOnBoard++;
      }
      board[sq] = code;
      const zIdx = code * BOARD_SIZE + sq;
      hashLo = (hashLo ^ ZOBRIST_PIECE_LO[zIdx]) >>> 0;
      hashHi = (hashHi ^ ZOBRIST_PIECE_HI[zIdx]) >>> 0;
    }
  }

  const turn = state.turn === 'red' ? SIDE_RED : SIDE_BLACK;
  if (turn === SIDE_BLACK) {
    hashLo = (hashLo ^ ZOBRIST_SIDE_LO) >>> 0;
    hashHi = (hashHi ^ ZOBRIST_SIDE_HI) >>> 0;
  }

  const palaces: [PalaceBounds, PalaceBounds] = [
    palaceToBounds(state.palaces.red),
    palaceToBounds(state.palaces.black),
  ];
  for (let s = 0; s < 2; s++) {
    if (palaces[s].present) {
      const pIdx = palaceZobristIndex(s, palaces[s]);
      hashLo = (hashLo ^ ZOBRIST_PALACE_LO[pIdx]) >>> 0;
      hashHi = (hashHi ^ ZOBRIST_PALACE_HI[pIdx]) >>> 0;
    }
  }

  // 按玩法变体分别加载专属 NNUE 权重（未配置时自动回退至对应变体的无偏手工估值）
  const nnueNet = getActiveNnue(isFaction ? 'faction' : 'mixed');
  const pieceVal = nnueNet?.pieceValues ?? PIECE_VAL;
  const hiddenKingPoolVal = nnueNet?.pieceValues ? pieceVal[PT_KING] : 360;

  // 公平算牌：只汇总未翻暗子池的数量分布（绝不绑定到具体格子）
  const rawPool = getRemainingHiddenPool(state);
  const counts = new Float32Array(14);
  let redCount = 0;
  let blackCount = 0;
  let redValueSum = 0;
  let blackValueSum = 0;
  let redNonKingCount = 0;
  let blackNonKingCount = 0;
  let redNonKingValueSum = 0;
  let blackNonKingValueSum = 0;

  for (const item of rawPool.pieces) {
    const pt = PIECE_TYPE_TO_CODE[item.type];
    const sideIdx = item.owner === 'red' ? 0 : 1;
    counts[sideIdx * 7 + (pt - 1)] += 1;
    const v = pt === PT_KING ? hiddenKingPoolVal : pieceVal[pt];
    if (sideIdx === 0) {
      redCount++;
      redValueSum += v;
      if (pt !== PT_KING) {
        redNonKingCount++;
        redNonKingValueSum += pieceVal[pt];
      }
    } else {
      blackCount++;
      blackValueSum += v;
      if (pt !== PT_KING) {
        blackNonKingCount++;
        blackNonKingValueSum += pieceVal[pt];
      }
    }
  }

  const rootPool: PoolSummary = {
    counts,
    total: rawPool.total,
    redCount,
    blackCount,
    redValueSum,
    blackValueSum,
    redNonKingCount,
    blackNonKingCount,
    redNonKingValueSum,
    blackNonKingValueSum,
  };

  const factionDarkNonKingVal: [number, number] = [
    redNonKingCount > 0 ? Math.round(redNonKingValueSum / redNonKingCount) : 260,
    blackNonKingCount > 0 ? Math.round(blackNonKingValueSum / blackNonKingCount) : 260,
  ];

  // 重建最近一段静默走法序列的公开哈希，用于精准规避长将/一将一捉判负与三次重复
  const MAX_QUIET = 256;
  const quietHashLo = new Uint32Array(MAX_QUIET);
  const quietHashHi = new Uint32Array(MAX_QUIET);
  const quietMover = new Uint8Array(MAX_QUIET);
  const quietGaveCheck = new Uint8Array(MAX_QUIET);
  const quietHasTrueChase = new Uint8Array(MAX_QUIET);
  let quietLen = 0;

  // 若历史记录存在且当前段有静默走法，反向还原该静默段所有局面的 Zobrist 哈希
  const totalPlies = state.history.length;
  const progressPly = Math.min(Math.max(0, state.lastProgressPly ?? 0), totalPlies);
  const quietPlies = totalPlies - progressPly;
  if (quietPlies > 0 && quietPlies + MAX_PLY + 8 < MAX_QUIET) {
    // 反向回推静默段（静默段内全部是明子无吃子移动，完全可逆且零暗子泄漏）
    const tmpBoard = board.slice();
    let curLo = hashLo;
    let curHi = hashHi;
    const revLo = new Uint32Array(quietPlies + 1);
    const revHi = new Uint32Array(quietPlies + 1);
    revLo[quietPlies] = curLo;
    revHi[quietPlies] = curHi;

    let validTrace = true;
    for (let i = totalPlies - 1; i >= progressPly; i--) {
      const m = state.history[i];
      if (m.wasDark || m.captured) {
        validTrace = false;
        break;
      }
      const fromSq = m.from.row * 9 + m.from.col;
      const toSq = m.to.row * 9 + m.to.col;
      const pieceCode = tmpBoard[toSq];
      if (pieceCode === EMPTY) {
        validTrace = false;
        break;
      }
      // 撤销该静默步
      curLo = (curLo ^ ZOBRIST_SIDE_LO ^ ZOBRIST_PIECE_LO[pieceCode * BOARD_SIZE + toSq] ^ ZOBRIST_PIECE_LO[pieceCode * BOARD_SIZE + fromSq]) >>> 0;
      curHi = (curHi ^ ZOBRIST_SIDE_HI ^ ZOBRIST_PIECE_HI[pieceCode * BOARD_SIZE + toSq] ^ ZOBRIST_PIECE_HI[pieceCode * BOARD_SIZE + fromSq]) >>> 0;
      tmpBoard[toSq] = EMPTY;
      tmpBoard[fromSq] = pieceCode;
      const idx = i - progressPly;
      revLo[idx] = curLo;
      revHi[idx] = curHi;
    }

    if (validTrace) {
      for (let i = 0; i <= quietPlies; i++) {
        quietHashLo[i] = revLo[i];
        quietHashHi[i] = revHi[i];
        if (i > 0) {
          const rec = state.history[progressPly + i - 1];
          quietMover[i] = rec.moverSide === 'red' ? SIDE_RED : SIDE_BLACK;
          quietGaveCheck[i] = rec.gaveCheck ? 1 : 0;
          quietHasTrueChase[i] = rec.trueChaseTargets && rec.trueChaseTargets.length > 0 ? 1 : 0;
        }
      }
      quietLen = quietPlies + 1;
    }
  }

  if (quietLen === 0) {
    quietHashLo[0] = hashLo;
    quietHashHi[0] = hashHi;
    quietLen = 1;
  }

  const undoStack: SearchUndo[] = Array.from({ length: MAX_PLY + 4 }, () => ({
    fromSq: 0,
    toSq: 0,
    movedCode: 0,
    capturedCode: 0,
    prevRedKingSq: -1,
    prevBlackKingSq: -1,
    prevHashLo: 0,
    prevHashHi: 0,
    prevHiddenTotal: 0,
    prevHiddenRed: 0,
    prevHiddenBlack: 0,
    prevQuietStart: 0,
    prevQuietLen: 1,
    prevAccPly: 0,
  }));

  const nnueAccRed = nnueNet ? new Float32Array((MAX_PLY + 6) * nnueNet.hidden1) : null;
  const nnueAccBlack = nnueNet ? new Float32Array((MAX_PLY + 6) * nnueNet.hidden1) : null;

  const ctx: SearchContext = {
    board,
    turn,
    isFaction,
    redKingSq,
    blackKingSq,
    palaces,
    hashLo,
    hashHi,
    rootPool,
    hiddenTotal: hiddenCountOnBoard,
    hiddenBySide: [hiddenRedOnBoard, hiddenBlackOnBoard],
    factionDarkNonKingVal,
    quietHashLo,
    quietHashHi,
    quietMover,
    quietGaveCheck,
    quietHasTrueChase,
    quietStart: 0,
    quietLen,
    rootSide: turn,
    moveBuf: new Int32Array((MAX_PLY + 2) * MAX_MOVES),
    scoreBuf: new Int32Array((MAX_PLY + 2) * MAX_MOVES),
    quietTriedBuf: new Int32Array((MAX_PLY + 2) * MAX_MOVES),
    undoStack,
    killers: new Int32Array((MAX_PLY + 2) * 2),
    history: new Int32Array(2 * BOARD_SIZE * BOARD_SIZE),
    countermoves: new Int32Array(BOARD_SIZE * BOARD_SIZE),
    seeGain: new Int32Array(32),
    seeRemSq: new Int32Array(32),
    seeRemCode: new Int32Array(32),
    pieceVal,
    hiddenKingPoolVal,
    nnueSparse: new Int32Array(100),
    nnueSparseOpp: new Int32Array(100),
    nnueDense: new Float32Array(NNUE_DENSE_DIM),
    nnueDenseOpp: new Float32Array(NNUE_DENSE_DIM),
    nnueNet,
    nnueAccRed,
    nnueAccBlack,
    nnueAccPly: 0,
    nodes: 0,
    maxNodes: 200000,
    extLimit: 10,
    aborted: false,
    contempt: 0,
  };
  if (nnueNet) {
    initNnueAccumulators(ctx);
  }
  return ctx;
}

// ============================================================================
// NNUE 双视角增量累加器维护
// ============================================================================

function boardPieceSparseIndex(code: number, sq: number, stm: number): number {
  const r = (sq / 9) | 0;
  const c = sq - r * 9;
  const normR = stm === SIDE_RED ? r : 9 - r;
  const normSq = normR * 9 + c;
  let channel: number;
  if (isRevealed(code)) {
    const side = code <= 7 ? SIDE_RED : SIDE_BLACK;
    const ptIdx = (side === SIDE_RED ? code : code - 7) - 1;
    channel = (side === stm ? 0 : 7) + ptIdx;
  } else {
    const slotSide = code <= 21 ? SIDE_RED : SIDE_BLACK;
    const ptIdx = (slotSide === SIDE_RED ? code - 14 : code - 21) - 1;
    channel = (slotSide === stm ? 14 : 21) + ptIdx;
  }
  return channel * 90 + normSq;
}

function relKingFeatureIndex(
  code: number,
  sq: number,
  kingSq: number,
  stm: number,
  isOwnKing: boolean
): number {
  if (kingSq < 0 || sq === kingSq) return -1;
  const r = (sq / 9) | 0;
  const c = sq - r * 9;
  const normR = stm === SIDE_RED ? r : 9 - r;

  const kr = (kingSq / 9) | 0;
  const kc = kingSq - kr * 9;
  const kingNormR = stm === SIDE_RED ? kr : 9 - kr;

  const dr = normR - kingNormR;
  const dc = c - kc;
  if (dr === 0 && dc === 0) return -1;

  let slot: number;
  if (dr >= -2 && dr <= 2 && dc >= -2 && dc <= 2) {
    const raw = (dr + 2) * 5 + (dc + 2);
    slot = raw < 12 ? raw : raw - 1;
  } else if (dr === 0) {
    slot = dc < 0 ? 24 : 25;
  } else if (dc === 0) {
    slot = dr < 0 ? 26 : 27;
  } else {
    return -1;
  }

  let cat: number;
  if (isRevealed(code)) {
    const side = code <= 7 ? SIDE_RED : SIDE_BLACK;
    const ptIdx = (side === SIDE_RED ? code : code - 7) - 1;
    cat = (side === stm ? 0 : 7) + ptIdx;
  } else {
    const slotSide = code <= 21 ? SIDE_RED : SIDE_BLACK;
    cat = slotSide === stm ? 14 : 15;
  }

  const offset = isOwnKing ? NNUE_REL_OWN_KING_OFFSET : NNUE_REL_ENEMY_KING_OFFSET;
  return offset + cat * NNUE_REL_KING_SLOTS + slot;
}

function refreshNnueAccAtPly(ctx: SearchContext, targetPly: number): void {
  const net = ctx.nnueNet;
  const accR = ctx.nnueAccRed;
  const accB = ctx.nnueAccBlack;
  if (!net || !accR || !accB) return;

  const h1 = net.hidden1;
  const b1 = net.b1;
  const w1s = net.w1Sparse;
  const dstOff = targetPly * h1;

  for (let j = 0; j < h1; j++) {
    accR[dstOff + j] = b1[j];
    accB[dstOff + j] = b1[j];
  }

  const board = ctx.board;
  const isV2 = net.version === 2;
  const redKingSq = ctx.redKingSq;
  const blackKingSq = ctx.blackKingSq;

  for (let sq = 0; sq < BOARD_SIZE; sq++) {
    const p = board[sq];
    if (p === EMPTY) continue;
    const baseR = boardPieceSparseIndex(p, sq, SIDE_RED) * h1;
    const baseB = boardPieceSparseIndex(p, sq, SIDE_BLACK) * h1;
    for (let j = 0; j < h1; j++) {
      accR[dstOff + j] += w1s[baseR + j];
      accB[dstOff + j] += w1s[baseB + j];
    }

    if (isV2) {
      if (redKingSq >= 0) {
        const fROwn = relKingFeatureIndex(p, sq, redKingSq, SIDE_RED, true);
        if (fROwn >= 0) {
          const base = fROwn * h1;
          for (let j = 0; j < h1; j++) accR[dstOff + j] += w1s[base + j];
        }
        const fBEn = relKingFeatureIndex(p, sq, redKingSq, SIDE_BLACK, false);
        if (fBEn >= 0) {
          const base = fBEn * h1;
          for (let j = 0; j < h1; j++) accB[dstOff + j] += w1s[base + j];
        }
      }
      if (blackKingSq >= 0) {
        const fREn = relKingFeatureIndex(p, sq, blackKingSq, SIDE_RED, false);
        if (fREn >= 0) {
          const base = fREn * h1;
          for (let j = 0; j < h1; j++) accR[dstOff + j] += w1s[base + j];
        }
        const fBOwn = relKingFeatureIndex(p, sq, blackKingSq, SIDE_BLACK, true);
        if (fBOwn >= 0) {
          const base = fBOwn * h1;
          for (let j = 0; j < h1; j++) accB[dstOff + j] += w1s[base + j];
        }
      }
    }
  }

  const redPal = ctx.palaces[SIDE_RED];
  const blkPal = ctx.palaces[SIDE_BLACK];

  // Red perspective: own=red, enemy=black
  const rOwnFeat = !redPal.present
    ? NNUE_OWN_PALACE_OFFSET
    : NNUE_OWN_PALACE_OFFSET + 1 + redPal.minRow * 7 + redPal.minCol;
  const rEnFeat = !blkPal.present
    ? NNUE_ENEMY_PALACE_OFFSET
    : NNUE_ENEMY_PALACE_OFFSET + 1 + blkPal.minRow * 7 + blkPal.minCol;

  // Black perspective: own=black (7 - minRow), enemy=red (7 - minRow)
  const bOwnFeat = !blkPal.present
    ? NNUE_OWN_PALACE_OFFSET
    : NNUE_OWN_PALACE_OFFSET + 1 + (7 - blkPal.minRow) * 7 + blkPal.minCol;
  const bEnFeat = !redPal.present
    ? NNUE_ENEMY_PALACE_OFFSET
    : NNUE_ENEMY_PALACE_OFFSET + 1 + (7 - redPal.minRow) * 7 + redPal.minCol;

  const rOwnBase = rOwnFeat * h1;
  const rEnBase = rEnFeat * h1;
  const bOwnBase = bOwnFeat * h1;
  const bEnBase = bEnFeat * h1;

  for (let j = 0; j < h1; j++) {
    accR[dstOff + j] += w1s[rOwnBase + j] + w1s[rEnBase + j];
    accB[dstOff + j] += w1s[bOwnBase + j] + w1s[bEnBase + j];
  }
}

function initNnueAccumulators(ctx: SearchContext): void {
  refreshNnueAccAtPly(ctx, 0);
  ctx.nnueAccPly = 0;
}

function applyRelKingDelta(
  acc: Float32Array,
  dstOff: number,
  w1s: Float32Array,
  h1: number,
  featIdx: number,
  sign: number
): void {
  if (featIdx < 0) return;
  const base = featIdx * h1;
  if (sign > 0) {
    for (let j = 0; j < h1; j++) acc[dstOff + j] += w1s[base + j];
  } else {
    for (let j = 0; j < h1; j++) acc[dstOff + j] -= w1s[base + j];
  }
}

function pushNnueAccMove(
  ctx: SearchContext,
  fromSq: number,
  toSq: number,
  movedCode: number,
  capturedCode: number,
  placedCode: number
): void {
  const net = ctx.nnueNet;
  const accR = ctx.nnueAccRed;
  const accB = ctx.nnueAccBlack;
  if (!net || !accR || !accB) return;

  if (
    net.version === 2 &&
    (movedCode === PT_KING ||
      movedCode === PT_KING + 7 ||
      capturedCode === PT_KING ||
      capturedCode === PT_KING + 7)
  ) {
    refreshNnueAccAtPly(ctx, ctx.nnueAccPly + 1);
    ctx.nnueAccPly++;
    return;
  }

  const h1 = net.hidden1;
  const w1s = net.w1Sparse;
  const srcOff = ctx.nnueAccPly * h1;
  const dstOff = (ctx.nnueAccPly + 1) * h1;

  const subFromR = boardPieceSparseIndex(movedCode, fromSq, SIDE_RED) * h1;
  const subFromB = boardPieceSparseIndex(movedCode, fromSq, SIDE_BLACK) * h1;
  const addToR = boardPieceSparseIndex(placedCode, toSq, SIDE_RED) * h1;
  const addToB = boardPieceSparseIndex(placedCode, toSq, SIDE_BLACK) * h1;

  if (capturedCode !== EMPTY) {
    const subCapR = boardPieceSparseIndex(capturedCode, toSq, SIDE_RED) * h1;
    const subCapB = boardPieceSparseIndex(capturedCode, toSq, SIDE_BLACK) * h1;
    for (let j = 0; j < h1; j++) {
      accR[dstOff + j] = accR[srcOff + j] - w1s[subFromR + j] - w1s[subCapR + j] + w1s[addToR + j];
      accB[dstOff + j] = accB[srcOff + j] - w1s[subFromB + j] - w1s[subCapB + j] + w1s[addToB + j];
    }
  } else {
    for (let j = 0; j < h1; j++) {
      accR[dstOff + j] = accR[srcOff + j] - w1s[subFromR + j] + w1s[addToR + j];
      accB[dstOff + j] = accB[srcOff + j] - w1s[subFromB + j] + w1s[addToB + j];
    }
  }

  if (net.version === 2) {
    const rk = ctx.redKingSq;
    const bk = ctx.blackKingSq;
    if (rk >= 0) {
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(movedCode, fromSq, rk, SIDE_RED, true), -1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(movedCode, fromSq, rk, SIDE_BLACK, false), -1);
      if (capturedCode !== EMPTY) {
        applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(capturedCode, toSq, rk, SIDE_RED, true), -1);
        applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(capturedCode, toSq, rk, SIDE_BLACK, false), -1);
      }
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(placedCode, toSq, rk, SIDE_RED, true), 1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(placedCode, toSq, rk, SIDE_BLACK, false), 1);
    }
    if (bk >= 0) {
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(movedCode, fromSq, bk, SIDE_RED, false), -1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(movedCode, fromSq, bk, SIDE_BLACK, true), -1);
      if (capturedCode !== EMPTY) {
        applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(capturedCode, toSq, bk, SIDE_RED, false), -1);
        applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(capturedCode, toSq, bk, SIDE_BLACK, true), -1);
      }
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(placedCode, toSq, bk, SIDE_RED, false), 1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(placedCode, toSq, bk, SIDE_BLACK, true), 1);
    }
  }

  ctx.nnueAccPly++;
}

function pushNnueAccReplaceSquare(
  ctx: SearchContext,
  sq: number,
  oldCode: number,
  newCode: number
): void {
  const net = ctx.nnueNet;
  const accR = ctx.nnueAccRed;
  const accB = ctx.nnueAccBlack;
  if (!net || !accR || !accB) return;

  if (net.version === 2 && (sq === ctx.redKingSq || sq === ctx.blackKingSq)) {
    refreshNnueAccAtPly(ctx, ctx.nnueAccPly + 1);
    ctx.nnueAccPly++;
    return;
  }

  const h1 = net.hidden1;
  const w1s = net.w1Sparse;
  const srcOff = ctx.nnueAccPly * h1;
  const dstOff = (ctx.nnueAccPly + 1) * h1;

  const subR = boardPieceSparseIndex(oldCode, sq, SIDE_RED) * h1;
  const subB = boardPieceSparseIndex(oldCode, sq, SIDE_BLACK) * h1;
  const addR = boardPieceSparseIndex(newCode, sq, SIDE_RED) * h1;
  const addB = boardPieceSparseIndex(newCode, sq, SIDE_BLACK) * h1;

  for (let j = 0; j < h1; j++) {
    accR[dstOff + j] = accR[srcOff + j] - w1s[subR + j] + w1s[addR + j];
    accB[dstOff + j] = accB[srcOff + j] - w1s[subB + j] + w1s[addB + j];
  }

  if (net.version === 2) {
    const rk = ctx.redKingSq;
    const bk = ctx.blackKingSq;
    if (rk >= 0) {
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(oldCode, sq, rk, SIDE_RED, true), -1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(oldCode, sq, rk, SIDE_BLACK, false), -1);
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(newCode, sq, rk, SIDE_RED, true), 1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(newCode, sq, rk, SIDE_BLACK, false), 1);
    }
    if (bk >= 0) {
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(oldCode, sq, bk, SIDE_RED, false), -1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(oldCode, sq, bk, SIDE_BLACK, true), -1);
      applyRelKingDelta(accR, dstOff, w1s, h1, relKingFeatureIndex(newCode, sq, bk, SIDE_RED, false), 1);
      applyRelKingDelta(accB, dstOff, w1s, h1, relKingFeatureIndex(newCode, sq, bk, SIDE_BLACK, true), 1);
    }
  }

  ctx.nnueAccPly++;
}

// ============================================================================
// 零分配攻击检测（与 rules.ts 的 isSquareAttackedBySide 100% 规则一致）
// ============================================================================

const ORTHO_DR = [-1, 1, 0, 0];
const ORTHO_DC = [0, 0, -1, 1];
const DIAG_DR = [-1, -1, 1, 1];
const DIAG_DC = [-1, 1, -1, 1];

// 攻击目标格的马偏移（从目标格反向找马，leg 为对应斜邻格）
const HORSE_ATK_DR = [-2, -2, 2, 2, -1, 1, -1, 1];
const HORSE_ATK_DC = [-1, 1, -1, 1, -2, -2, 2, 2];
const HORSE_ATK_LEG_DR = [-1, -1, 1, 1, -1, 1, -1, 1];
const HORSE_ATK_LEG_DC = [-1, 1, -1, 1, -1, -1, 1, 1];

// 马走法偏移（从马出发）
const HORSE_MOVE_DR = [-2, -2, 2, 2, -1, 1, -1, 1];
const HORSE_MOVE_DC = [-1, 1, -1, 1, -2, -2, 2, 2];
const HORSE_MOVE_LEG_DR = [-1, -1, 1, 1, 0, 0, 0, 0];
const HORSE_MOVE_LEG_DC = [0, 0, 0, 0, -1, -1, 1, 1];

function isSquareAttacked(
  ctx: SearchContext,
  targetSq: number,
  attackerSide: number
): boolean {
  const board = ctx.board;
  const target = board[targetSq];
  if (target !== EMPTY && !canCaptureCode(target, attackerSide, ctx.isFaction)) {
    return false;
  }

  const tr = (targetSq / 9) | 0;
  const tc = targetSq - tr * 9;
  const enemyKingCode = revealedCode(1 - attackerSide, PT_KING);
  const targetIsEnemyKing = target === enemyKingCode;
  const attackerPalace = ctx.palaces[attackerSide];

  // 1. 四个正交方向：车、炮、明/暗将一步及飞将
  for (let d = 0; d < 4; d++) {
    const dr = ORTHO_DR[d];
    const dc = ORTHO_DC[d];
    let r = tr + dr;
    let c = tc + dc;
    let dist = 1;
    let jumped = false;
    while (r >= 0 && r < 10 && c >= 0 && c < 9) {
      const p = board[r * 9 + c];
      if (p !== EMPTY) {
        if (!jumped) {
          if (apparentSideOf(p) === attackerSide) {
            const mt = moveTypeOf(p);
            if (mt === PT_CHARIOT) return true;
            if (mt === PT_KING) {
              if (isRevealed(p)) {
                if (targetIsEnemyKing) return true;
                if (
                  dist === 1 &&
                  attackerPalace.present &&
                  tr >= attackerPalace.minRow &&
                  tr <= attackerPalace.maxRow &&
                  tc >= attackerPalace.minCol &&
                  tc <= attackerPalace.maxCol
                ) {
                  return true;
                }
              } else if (dist === 1 && isInTraditionalPalace(tr, tc, attackerSide)) {
                return true;
              }
            }
          }
          jumped = true;
        } else {
          if (apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_CANNON) {
            return true;
          }
          break;
        }
      }
      r += dr;
      c += dc;
      dist++;
    }
  }

  // 2. 兵/卒攻击
  const fwd = attackerSide === SIDE_RED ? -1 : 1;
  const backR = tr - fwd;
  if (backR >= 0 && backR < 10) {
    const p = board[backR * 9 + tc];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_SOLDIER) {
      return true;
    }
  }
  const crossed = attackerSide === SIDE_RED ? tr <= 4 : tr >= 5;
  if (crossed) {
    const revSoldier = revealedCode(attackerSide, PT_SOLDIER);
    if (tc > 0 && board[targetSq - 1] === revSoldier) return true;
    if (tc < 8 && board[targetSq + 1] === revSoldier) return true;
  }

  // 3. 马攻击
  for (let i = 0; i < 8; i++) {
    const hr = tr + HORSE_ATK_DR[i];
    const hc = tc + HORSE_ATK_DC[i];
    if (hr < 0 || hr >= 10 || hc < 0 || hc >= 9) continue;
    const p = board[hr * 9 + hc];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_HORSE) {
      const legSq = (tr + HORSE_ATK_LEG_DR[i]) * 9 + (tc + HORSE_ATK_LEG_DC[i]);
      if (board[legSq] === EMPTY) return true;
    }
  }

  // 4. 仕/士攻击
  for (let i = 0; i < 4; i++) {
    const ar = tr + DIAG_DR[i];
    const ac = tc + DIAG_DC[i];
    if (ar < 0 || ar >= 10 || ac < 0 || ac >= 9) continue;
    const p = board[ar * 9 + ac];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_ADVISOR) {
      if (isRevealed(p) || isInTraditionalPalace(tr, tc, attackerSide)) {
        return true;
      }
    }
  }

  // 5. 相/象攻击
  for (let i = 0; i < 4; i++) {
    const dr = DIAG_DR[i];
    const dc = DIAG_DC[i];
    const er = tr + dr * 2;
    const ec = tc + dc * 2;
    if (er < 0 || er >= 10 || ec < 0 || ec >= 9) continue;
    const p = board[er * 9 + ec];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_ELEPHANT) {
      if (board[(tr + dr) * 9 + (tc + dc)] === EMPTY) return true;
    }
  }

  return false;
}

function isInCheck(ctx: SearchContext, side: number): boolean {
  const kingSq = side === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
  if (kingSq < 0) return false;
  return isSquareAttacked(ctx, kingSq, 1 - side);
}

/**
 * 快速检查某步伪合法走法是否会导致己方明将处于被将军状态（零堆分配，就地模拟恢复）。
 */
function leavesOwnKingInCheck(
  ctx: SearchContext,
  side: number,
  fromSq: number,
  toSq: number
): boolean {
  const ownKingSq = side === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
  if (ownKingSq < 0) return false;

  const board = ctx.board;
  const target = board[toSq];
  // 若直接吃掉敌方明将，立即判胜不阻止
  if (target === revealedCode(1 - side, PT_KING)) {
    return false;
  }

  const moving = board[fromSq];
  board[fromSq] = EMPTY;
  board[toSq] = moving;
  const kingSqAfter = fromSq === ownKingSq ? toSq : ownKingSq;
  const attacked = isSquareAttacked(ctx, kingSqAfter, 1 - side);
  board[fromSq] = moving;
  board[toSq] = target;
  return attacked;
}

// ============================================================================
// 合法走法生成器（写入预分配 moveBuf[offset..]，返回生成数量）
// ============================================================================

function generateLegalMoves(
  ctx: SearchContext,
  side: number,
  offset: number,
  capturesOnly: boolean
): number {
  const board = ctx.board;
  const buf = ctx.moveBuf;
  let count = 0;

  const tryPush = (fromSq: number, toSq: number): void => {
    const target = board[toSq];
    if (capturesOnly && target === EMPTY) return;
    if (target !== EMPTY && !canCaptureCode(target, side, ctx.isFaction)) return;
    if (!leavesOwnKingInCheck(ctx, side, fromSq, toSq)) {
      buf[offset + count++] = encodeMove(fromSq, toSq);
    }
  };

  const enemyKingSq = side === SIDE_RED ? ctx.blackKingSq : ctx.redKingSq;
  const ownPalace = ctx.palaces[side];

  for (let sq = 0; sq < BOARD_SIZE; sq++) {
    const p = board[sq];
    if (p === EMPTY || apparentSideOf(p) !== side) continue;

    const r = (sq / 9) | 0;
    const c = sq - r * 9;
    const rev = isRevealed(p);
    const mt = moveTypeOf(p);

    switch (mt) {
      case PT_KING: {
        for (let d = 0; d < 4; d++) {
          const nr = r + ORTHO_DR[d];
          const nc = c + ORTHO_DC[d];
          if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
          if (rev) {
            if (
              ownPalace.present &&
              nr >= ownPalace.minRow &&
              nr <= ownPalace.maxRow &&
              nc >= ownPalace.minCol &&
              nc <= ownPalace.maxCol
            ) {
              tryPush(sq, nr * 9 + nc);
            }
          } else if (isInTraditionalPalace(nr, nc, side)) {
            tryPush(sq, nr * 9 + nc);
          }
        }
        // 飞将（同行或同列无阻隔直接吃敌方明将）
        if (rev && enemyKingSq >= 0) {
          const ekr = (enemyKingSq / 9) | 0;
          const ekc = enemyKingSq - ekr * 9;
          if (ekr === r || ekc === c) {
            const dr = ekr === r ? 0 : ekr > r ? 1 : -1;
            const dc = ekc === c ? 0 : ekc > c ? 1 : -1;
            let nr = r + dr;
            let nc = c + dc;
            let blocked = false;
            while (nr !== ekr || nc !== ekc) {
              if (board[nr * 9 + nc] !== EMPTY) {
                blocked = true;
                break;
              }
              nr += dr;
              nc += dc;
            }
            if (!blocked) {
              tryPush(sq, enemyKingSq);
            }
          }
        }
        break;
      }

      case PT_ADVISOR: {
        for (let d = 0; d < 4; d++) {
          const nr = r + DIAG_DR[d];
          const nc = c + DIAG_DC[d];
          if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
          if (rev || isInTraditionalPalace(nr, nc, side)) {
            tryPush(sq, nr * 9 + nc);
          }
        }
        break;
      }

      case PT_ELEPHANT: {
        for (let d = 0; d < 4; d++) {
          const dr = DIAG_DR[d];
          const dc = DIAG_DC[d];
          const nr = r + dr * 2;
          const nc = c + dc * 2;
          if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
          if (board[(r + dr) * 9 + (c + dc)] === EMPTY) {
            tryPush(sq, nr * 9 + nc);
          }
        }
        break;
      }

      case PT_HORSE: {
        for (let i = 0; i < 8; i++) {
          const nr = r + HORSE_MOVE_DR[i];
          const nc = c + HORSE_MOVE_DC[i];
          if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
          if (board[(r + HORSE_MOVE_LEG_DR[i]) * 9 + (c + HORSE_MOVE_LEG_DC[i])] === EMPTY) {
            tryPush(sq, nr * 9 + nc);
          }
        }
        break;
      }

      case PT_CHARIOT: {
        for (let d = 0; d < 4; d++) {
          const dr = ORTHO_DR[d];
          const dc = ORTHO_DC[d];
          let nr = r + dr;
          let nc = c + dc;
          while (nr >= 0 && nr < 10 && nc >= 0 && nc < 9) {
            const nsq = nr * 9 + nc;
            const t = board[nsq];
            if (t === EMPTY) {
              if (!capturesOnly) tryPush(sq, nsq);
            } else {
              if (canCaptureCode(t, side, ctx.isFaction)) tryPush(sq, nsq);
              break;
            }
            nr += dr;
            nc += dc;
          }
        }
        break;
      }

      case PT_CANNON: {
        for (let d = 0; d < 4; d++) {
          const dr = ORTHO_DR[d];
          const dc = ORTHO_DC[d];
          let nr = r + dr;
          let nc = c + dc;
          let jumped = false;
          while (nr >= 0 && nr < 10 && nc >= 0 && nc < 9) {
            const nsq = nr * 9 + nc;
            const t = board[nsq];
            if (!jumped) {
              if (t === EMPTY) {
                if (!capturesOnly) tryPush(sq, nsq);
              } else {
                jumped = true;
              }
            } else if (t !== EMPTY) {
              if (canCaptureCode(t, side, ctx.isFaction)) tryPush(sq, nsq);
              break;
            }
            nr += dr;
            nc += dc;
          }
        }
        break;
      }

      case PT_SOLDIER: {
        const fwd = side === SIDE_RED ? -1 : 1;
        const fr = r + fwd;
        if (fr >= 0 && fr < 10) {
          tryPush(sq, fr * 9 + c);
        }
        const crossed = side === SIDE_RED ? r <= 4 : r >= 5;
        if (rev && crossed) {
          if (c > 0) tryPush(sq, sq - 1);
          if (c < 8) tryPush(sq, sq + 1);
        }
        break;
      }
    }
  }

  return count;
}

// ============================================================================
// 精确的动态九宫揭棋概率风险分析（零暗子泄漏）
// ============================================================================

/**
 * 检查“假如在 square 处翻出一枚属于 enemySide、兵种为 pt 的明子”，
 * 是否会立刻直接攻击到 ownKingSq（从而导致翻子方因反水自曝当场判负！）。
 * 调用前假设 board 已经完成移动（fromSq 已空，toSq 暂放占位子）。
 */
function wouldFlippedEnemyPieceAttackKing(
  board: Int8Array,
  sq: number,
  pt: number,
  enemySide: number,
  ownKingSq: number
): boolean {
  const sr = (sq / 9) | 0;
  const sc = sq - sr * 9;
  const kr = (ownKingSq / 9) | 0;
  const kc = ownKingSq - kr * 9;
  const dr = kr - sr;
  const dc = kc - sc;
  const adr = dr < 0 ? -dr : dr;
  const adc = dc < 0 ? -dc : dc;

  switch (pt) {
    case PT_KING:
    case PT_CHARIOT: {
      // 同行或同列无阻隔：敌车直接吃将，敌将直接飞将吃将！
      if (dr !== 0 && dc !== 0) return false;
      const stepR = dr === 0 ? 0 : dr > 0 ? 1 : -1;
      const stepC = dc === 0 ? 0 : dc > 0 ? 1 : -1;
      let r = sr + stepR;
      let c = sc + stepC;
      while (r !== kr || c !== kc) {
        if (board[r * 9 + c] !== EMPTY) return false;
        r += stepR;
        c += stepC;
      }
      return true;
    }

    case PT_CANNON: {
      if (dr !== 0 && dc !== 0) return false;
      const stepR = dr === 0 ? 0 : dr > 0 ? 1 : -1;
      const stepC = dc === 0 ? 0 : dc > 0 ? 1 : -1;
      let r = sr + stepR;
      let c = sc + stepC;
      let blockers = 0;
      while (r !== kr || c !== kc) {
        if (board[r * 9 + c] !== EMPTY) {
          blockers++;
          if (blockers > 1) return false;
        }
        r += stepR;
        c += stepC;
      }
      return blockers === 1;
    }

    case PT_HORSE: {
      if (!((adr === 2 && adc === 1) || (adr === 1 && adc === 2))) return false;
      const legR = adr === 2 ? sr + (dr > 0 ? 1 : -1) : sr;
      const legC = adc === 2 ? sc + (dc > 0 ? 1 : -1) : sc;
      return board[legR * 9 + legC] === EMPTY;
    }

    case PT_ADVISOR:
      return adr === 1 && adc === 1;

    case PT_ELEPHANT:
      if (adr !== 2 || adc !== 2) return false;
      return board[(sr + (dr >> 1)) * 9 + (sc + (dc >> 1))] === EMPTY;

    case PT_SOLDIER: {
      const enemyFwd = enemySide === SIDE_RED ? -1 : 1;
      if (dr === enemyFwd && dc === 0) return true;
      const crossed = enemySide === SIDE_RED ? sr <= 4 : sr >= 5;
      return crossed && dr === 0 && adc === 1;
    }

    default:
      return false;
  }
}

interface MoveRiskResult {
  /** 本步触发立即获胜的概率（如盲狙敌方暗将） */
  pWin: number;
  /** 本步触发立即判负的概率（如误杀己将、翻出己将自曝、翻出敌子反水照将） */
  pLose: number;
  /** 除立即胜负外的期望物质/位置修正分（已抵消占位兵与槽位价值，绝不重复计分） */
  expectedDelta: number;
  /** 严禁随 ply 折现的刚性会计守恒偏移（如阵营分洗翻子抵消占位兵与暗子池扣除） */
  accountingDelta: number;
}

/**
 * 计算移动暗子（翻子）和/或吃掉暗子（盲吃）的精确概率风险与期望修正。
 * 假定调用时 board 已处于“执行该步之后”的临时占位状态（fromSq 已空，toSq 为移动后的子）。
 */
function evaluateDarkMoveRisk(
  ctx: SearchContext,
  mover: number,
  toSq: number,
  movedCode: number,
  capturedCode: number
): MoveRiskResult {
  const pool = ctx.rootPool;
  if (pool.total <= 0) {
    return { pWin: 0, pLose: 0, expectedDelta: 0, accountingDelta: 0 };
  }

  const enemy = 1 - mover;
  const ownOffset = mover * 7;
  const enemyOffset = enemy * 7;

  if (ctx.isFaction) {
    let pWin = 0;
    let pLose = 0;
    let expectedDelta = 0;
    let accountingDelta = 0;

    // 1) 阵营分洗模式吃暗子：必定是敌方暗子，绝无误杀己将风险；
    //    存活分支的非将子力损失已在 evaluateHandcrafted 中通过 remNonKing * nonKingAvg 精确扣除。
    if (isDark(capturedCode)) {
      const enemyHiddenBefore = Math.max(1, ctx.hiddenBySide[enemy] + 1);
      const enemyKingHidden = pool.counts[enemyOffset] > 0;
      if (enemyKingHidden) {
        pWin += Math.min(1, 1 / enemyHiddenBefore);
      }
    }

    // 2) 阵营分洗模式翻暗子：必定翻出己方棋子，绝无卧底反水；
    //    严格保证物质守恒：总暗池战斗子力为 (N - ownKingHidden) * nonKingAvg，
    //    翻子后占位明兵为 placeholderValue，静态评估少算了 1 枚 nonKingAvg（若 N==1 且己将未现身则少算 0）。
    if (isDark(movedCode)) {
      const ownHiddenBefore = Math.max(1, ctx.hiddenBySide[mover] + 1);
      const ownKingHidden = pool.counts[ownOffset] > 0;
      const ownNonKingCnt = mover === SIDE_RED ? pool.redNonKingCount : pool.blackNonKingCount;
      const ownNonKingAvg =
        ownNonKingCnt > 0
          ? (mover === SIDE_RED ? pool.redNonKingValueSum : pool.blackNonKingValueSum) / ownNonKingCnt
          : 0;
      const board = ctx.board;
      const enemyKingSq = enemy === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
      const toAttackedByEnemy = isSquareAttacked(ctx, toSq, enemy);
      const toDefendedByOwn = isSquareAttacked(ctx, toSq, mover);

      const pOwnKing = ownKingHidden ? Math.min(1, 1 / ownHiddenBefore) : 0;
      if (pOwnKing > 0) {
        let ownKingInstantLose = toAttackedByEnemy;
        if (!ownKingInstantLose && enemyKingSq >= 0) {
          ownKingInstantLose = wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, enemyKingSq);
        }
        if (ownKingInstantLose) {
          pLose += pOwnKing * (1 - pWin - pLose);
        } else {
          // 安全翻出己将：落点靠己方底线/受护处建宫极佳，且永久消除剩余暗子的被盲狙风险
          const tr = (toSq / 9) | 0;
          const ownHomeDist = mover === SIDE_RED ? 9 - tr : tr;
          const safePalaceBonus = 52 - ownHomeDist * 18 + (toDefendedByOwn ? 22 : 0);
          expectedDelta += pOwnKing * safePalaceBonus;
        }
      }

      // 刚性会计守恒偏移（绝不随 ply 折现！）
      const placeholderValue = ctx.pieceVal[PT_SOLDIER] + 10;
      const remNonKingDropped = ownKingHidden ? (ownHiddenBefore >= 2 ? 1 : 0) : 1;
      accountingDelta = Math.round(remNonKingDropped * ownNonKingAvg - placeholderValue);

      // 若落点受敌方攻击，翻出的非将棋子面临被吃/兑子风险
      const pNonKing = Math.max(0, 1 - pOwnKing);
      if (toAttackedByEnemy && pNonKing > 0 && ownNonKingAvg > 0) {
        const allyRiskDiscount = toDefendedByOwn ? 0.78 : 0.44;
        expectedDelta -= pNonKing * ownNonKingAvg * (1 - allyRiskDiscount);
      }

      // 阵营分洗翻己子无卧底反水风险，主动出子抢先占优（仅此先手小幅奖励可随 ply 轻微折现）
      if (!toAttackedByEnemy) {
        expectedDelta += 16;
      } else if (toDefendedByOwn) {
        expectedDelta += 6;
      }
    }

    return {
      pWin: Math.min(1, Math.max(0, pWin)),
      pLose: Math.min(1, Math.max(0, pLose)),
      expectedDelta: Math.round(expectedDelta),
      accountingDelta,
    };
  }

  const denom = Math.max(1, ctx.hiddenTotal + (isDark(movedCode) ? 1 : 0) + (isDark(capturedCode) ? 1 : 0));

  // 按当前搜索节点剩余暗子数占根节点暗子数的比例估算各类暗子概率
  const scale = pool.total > 0 ? 1 / pool.total : 0;

  const pOwnKing = Math.min(1, pool.counts[ownOffset] * scale * (pool.total / denom));
  const pEnemyKing = Math.min(1, pool.counts[enemyOffset] * scale * (pool.total / denom));

  let pWin = 0;
  let pLose = 0;
  let expectedDelta = 0;
  let accountingDelta = 0;

  // 1) 盲吃暗子：决定是否盲狙敌将 / 误杀己将，以及暗子池预期损益
  if (isDark(capturedCode)) {
    pWin += pEnemyKing;
    pLose += pOwnKing;

    // 盲吃掉 1 枚非将暗子：期望消除的敌方价值 - 期望误杀的己方价值
    const nonKingDenom = Math.max(1, pool.total - pool.counts[ownOffset] - pool.counts[enemyOffset]);
    const hkVal = ctx.hiddenKingPoolVal;
    const ownNonKingSum = pool.counts[ownOffset] > 0 ? (mover === SIDE_RED ? pool.redValueSum - hkVal : pool.blackValueSum - hkVal) : (mover === SIDE_RED ? pool.redValueSum : pool.blackValueSum);
    const enemyNonKingSum = pool.counts[enemyOffset] > 0 ? (enemy === SIDE_RED ? pool.redValueSum - hkVal : pool.blackValueSum - hkVal) : (enemy === SIDE_RED ? pool.redValueSum : pool.blackValueSum);
    const evCaptureMaterial = (enemyNonKingSum - ownNonKingSum) / nonKingDenom;

    // 静态评估已移除了被吃暗子的 DARK_SLOT_VAL，此处仅保留微幅先手偏好，避免重复计分导致无脑盲吃
    const slotSwing = apparentSideOf(capturedCode) === enemy ? 8 : -8;
    expectedDelta += evCaptureMaterial * 0.55 + slotSwing;
  }

  // 2) 移动暗子（翻子）：评估己方现身收益 vs 卧底叛变损失 vs 反水自曝即死风险
  if (isDark(movedCode)) {
    const board = ctx.board;
    const ownKingSq = mover === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
    const enemyKingSq = enemy === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
    const toAttackedByEnemy = isSquareAttacked(ctx, toSq, enemy);
    const toDefendedByOwn = isSquareAttacked(ctx, toSq, mover);

    // 2a) 若翻出己方未现身的老将：如果落点受敌攻击，或与敌明将照面 -> 立刻判负！
    if (pOwnKing > 0) {
      let ownKingInstantLose = toAttackedByEnemy;
      if (!ownKingInstantLose && enemyKingSq >= 0) {
        ownKingInstantLose = wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, enemyKingSq);
      }
      if (ownKingInstantLose) {
        pLose += pOwnKing * (1 - pWin - pLose);
      } else {
        // 安全翻出己将：落点在己方底线/受护处更安全，暴露在中腹/敌阵极易被围杀
        const tr = (toSq / 9) | 0;
        const ownHomeDist = mover === SIDE_RED ? 9 - tr : tr;
        expectedDelta += pOwnKing * (46 - ownHomeDist * 20 + (toDefendedByOwn ? 18 : 0));
      }
    }

    // 2b) 若翻出敌方未现身的老将
    if (pEnemyKing > 0) {
      if (ownKingSq >= 0 && wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, ownKingSq)) {
        // 替对手翻出敌将且与己方明将照面 -> 下回合轮对手飞将斩首 -> 己方立刻判负！
        pLose += pEnemyKing * (1 - pWin - pLose);
      } else if (toDefendedByOwn && !toAttackedByEnemy) {
        // 替对手把敌将翻到我方火力包围圈里（虽不能立刻吃，但极具威慑）
        expectedDelta += pEnemyKing * 95;
      }
    }

    // 2c) 若己方明将已现身，逐一检查暗子池中每种敌方兵种在 toSq 翻出后是否直接照将（立刻判负！）
    if (ownKingSq >= 0) {
      let betrayalCheckProb = 0;
      for (let pt = PT_ADVISOR; pt <= PT_SOLDIER; pt++) {
        const cnt = pool.counts[enemyOffset + (pt - 1)];
        if (cnt <= 0) continue;
        if (wouldFlippedEnemyPieceAttackKing(board, toSq, pt, enemy, ownKingSq)) {
          betrayalCheckProb += cnt * scale;
        }
      }
      if (betrayalCheckProb > 0) {
        pLose += Math.min(1, betrayalCheckProb) * (1 - pWin - pLose);
      }
    }

    // 2d) 常规翻子期望子力修正（严格会计守恒）：
    // 在搜索盘面中我们用“己方明兵”作为占位符，必须刚性全额扣除 placeholderValue（不乘 0.72、不随 ply 折现），
    // 彻底消除每次翻子凭空多出 +40~+100cp 虚假子力导致 AI 盲目乱翻边兵的偏差。
    const ownRatio = (mover === SIDE_RED ? pool.redCount : pool.blackCount) * scale;
    const enemyRatio = (enemy === SIDE_RED ? pool.redCount : pool.blackCount) * scale;
    const ownExpVal = (mover === SIDE_RED ? pool.redValueSum : pool.blackValueSum) * scale;
    const enemyExpVal = (enemy === SIDE_RED ? pool.redValueSum : pool.blackValueSum) * scale;

    // 翻出敌方卧底后轮到对手先动，即便落点有己方保护对手也能先逃或反击，折扣不可过度乐观
    const betrayalDiscount =
      toDefendedByOwn && !toAttackedByEnemy ? 0.82 : toAttackedByEnemy ? 1.18 : 1.0;
    // 如果落点正在敌方火力下，翻出己方大子会被白吃或被迫亏兑
    const allyRiskDiscount = toAttackedByEnemy ? (toDefendedByOwn ? 0.72 : 0.42) : 1.0;

    const netFlipMaterial = ownExpVal * allyRiskDiscount - enemyExpVal * betrayalDiscount;
    const placeholderValue = ctx.pieceVal[PT_SOLDIER] + 10;
    accountingDelta = -placeholderValue;
    const infoBonus =
      (ownRatio - enemyRatio) * 55 +
      (toDefendedByOwn && !toAttackedByEnemy ? 16 : !toAttackedByEnemy ? 6 : 0);
    expectedDelta += netFlipMaterial * 0.85 + infoBonus;
  }

  return {
    pWin: Math.min(1, Math.max(0, pWin)),
    pLose: Math.min(1, Math.max(0, pLose)),
    expectedDelta: Math.round(expectedDelta),
    accountingDelta,
  };
}

const CHASE_TIER = new Int16Array([0, 10000, 220, 220, 450, 900, 450, 120]);

/**
 * 快速真捉检测（与 rules.ts getTrueChaseTargetIds 一致，仅使用公开明子信息）：
 * 检测刚落子的己方明子（不含将/帅）是否对某敌方非将明子构成低捉高或捉无根子的合法威胁。
 */
function pieceHasTrueChase(ctx: SearchContext, mover: number, sq: number): boolean {
  const board = ctx.board;
  const code = board[sq];
  if (!isRevealed(code)) return false;
  const pt = moveTypeOf(code);
  if (pt === PT_KING) return false;
  const enemy = 1 - mover;
  const attackerTier = CHASE_TIER[pt];
  const r = (sq / 9) | 0;
  const c = sq - r * 9;

  const checkTarget = (capSq: number): boolean => {
    const targetCode = board[capSq];
    if (!isRevealed(targetCode) || apparentSideOf(targetCode) !== enemy) return false;
    const tPt = moveTypeOf(targetCode);
    if (tPt === PT_KING) return false;
    if (leavesOwnKingInCheck(ctx, mover, sq, capSq)) return false;
    if (attackerTier < CHASE_TIER[tPt]) return true;
    board[sq] = EMPTY;
    board[capSq] = code;
    const defended = isSquareAttacked(ctx, capSq, enemy);
    board[sq] = code;
    board[capSq] = targetCode;
    return !defended;
  };

  if (pt === PT_CHARIOT || pt === PT_CANNON) {
    for (let d = 0; d < 4; d++) {
      const dr = ORTHO_DR[d];
      const dc = ORTHO_DC[d];
      let nr = r + dr;
      let nc = c + dc;
      let jumped = false;
      while (nr >= 0 && nr < 10 && nc >= 0 && nc < 9) {
        const nSq = nr * 9 + nc;
        if (board[nSq] !== EMPTY) {
          if (pt === PT_CHARIOT) {
            if (checkTarget(nSq)) return true;
            break;
          }
          if (!jumped) {
            jumped = true;
          } else {
            if (checkTarget(nSq)) return true;
            break;
          }
        }
        nr += dr;
        nc += dc;
      }
    }
    return false;
  }

  if (pt === PT_HORSE) {
    for (let i = 0; i < 8; i++) {
      const nr = r + HORSE_MOVE_DR[i];
      const nc = c + HORSE_MOVE_DC[i];
      if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
      const legSq = (r + HORSE_MOVE_LEG_DR[i]) * 9 + (c + HORSE_MOVE_LEG_DC[i]);
      if (board[legSq] !== EMPTY) continue;
      if (checkTarget(nr * 9 + nc)) return true;
    }
    return false;
  }

  if (pt === PT_ADVISOR) {
    for (let i = 0; i < 4; i++) {
      const nr = r + DIAG_DR[i];
      const nc = c + DIAG_DC[i];
      if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
      if (checkTarget(nr * 9 + nc)) return true;
    }
    return false;
  }

  if (pt === PT_ELEPHANT) {
    for (let i = 0; i < 4; i++) {
      const dr = DIAG_DR[i];
      const dc = DIAG_DC[i];
      const nr = r + dr * 2;
      const nc = c + dc * 2;
      if (nr < 0 || nr >= 10 || nc < 0 || nc >= 9) continue;
      if (board[(r + dr) * 9 + (c + dc)] !== EMPTY) continue;
      if (checkTarget(nr * 9 + nc)) return true;
    }
    return false;
  }

  // PT_SOLDIER
  const fwd = mover === SIDE_RED ? -1 : 1;
  const fr = r + fwd;
  if (fr >= 0 && fr < 10 && checkTarget(fr * 9 + c)) return true;
  const crossed = mover === SIDE_RED ? r <= 4 : r >= 5;
  if (crossed) {
    if (c > 0 && checkTarget(sq - 1)) return true;
    if (c < 8 && checkTarget(sq + 1)) return true;
  }
  return false;
}

// ============================================================================
// 就地 Make / Unmake 走子（零 GC，同步维护 Zobrist 与静默重复队列）
// ============================================================================

function makeSearchMove(
  ctx: SearchContext,
  move: number,
  ply: number
): {
  terminalWinner: number; // -1 none, 0 red, 1 black
  terminalDraw: boolean;
  repCheckWarnPenalty: number;
  risk: MoveRiskResult;
} {
  const fromSq = moveFrom(move);
  const toSq = moveTo(move);
  const board = ctx.board;
  const mover = ctx.turn;
  const enemy = 1 - mover;
  const movedCode = board[fromSq];
  const capturedCode = board[toSq];

  const u = ctx.undoStack[ply];
  u.fromSq = fromSq;
  u.toSq = toSq;
  u.movedCode = movedCode;
  u.capturedCode = capturedCode;
  u.prevRedKingSq = ctx.redKingSq;
  u.prevBlackKingSq = ctx.blackKingSq;
  u.prevHashLo = ctx.hashLo;
  u.prevHashHi = ctx.hashHi;
  u.prevHiddenTotal = ctx.hiddenTotal;
  u.prevHiddenRed = ctx.hiddenBySide[SIDE_RED];
  u.prevHiddenBlack = ctx.hiddenBySide[SIDE_BLACK];
  u.prevQuietStart = ctx.quietStart;
  u.prevQuietLen = ctx.quietLen;
  u.prevAccPly = ctx.nnueAccPly;

  let hashLo = ctx.hashLo;
  let hashHi = ctx.hashHi;

  // 移除起点棋子
  let zIdx = movedCode * BOARD_SIZE + fromSq;
  hashLo = (hashLo ^ ZOBRIST_PIECE_LO[zIdx]) >>> 0;
  hashHi = (hashHi ^ ZOBRIST_PIECE_HI[zIdx]) >>> 0;
  board[fromSq] = EMPTY;

  // 移除被吃棋子
  if (capturedCode !== EMPTY) {
    zIdx = capturedCode * BOARD_SIZE + toSq;
    hashLo = (hashLo ^ ZOBRIST_PIECE_LO[zIdx]) >>> 0;
    hashHi = (hashHi ^ ZOBRIST_PIECE_HI[zIdx]) >>> 0;
    if (capturedCode === revealedCode(SIDE_RED, PT_KING)) ctx.redKingSq = -1;
    else if (capturedCode === revealedCode(SIDE_BLACK, PT_KING)) ctx.blackKingSq = -1;
    if (isDark(capturedCode)) {
      ctx.hiddenTotal = Math.max(0, ctx.hiddenTotal - 1);
      const capSide = apparentSideOf(capturedCode);
      ctx.hiddenBySide[capSide] = Math.max(0, ctx.hiddenBySide[capSide] - 1);
    }
  }

  // 放置落点棋子（若移动的是暗子，落点以中立己方明兵占位，绝不读取暗子真实身份）
  let placedCode = movedCode;
  if (isDark(movedCode)) {
    placedCode = revealedCode(mover, PT_SOLDIER);
    ctx.hiddenTotal = Math.max(0, ctx.hiddenTotal - 1);
    const mvSide = apparentSideOf(movedCode);
    ctx.hiddenBySide[mvSide] = Math.max(0, ctx.hiddenBySide[mvSide] - 1);
  } else if (movedCode === revealedCode(SIDE_RED, PT_KING)) {
    ctx.redKingSq = toSq;
  } else if (movedCode === revealedCode(SIDE_BLACK, PT_KING)) {
    ctx.blackKingSq = toSq;
  }

  board[toSq] = placedCode;
  pushNnueAccMove(ctx, fromSq, toSq, movedCode, capturedCode, placedCode);
  zIdx = placedCode * BOARD_SIZE + toSq;
  hashLo = (hashLo ^ ZOBRIST_PIECE_LO[zIdx] ^ ZOBRIST_SIDE_LO) >>> 0;
  hashHi = (hashHi ^ ZOBRIST_PIECE_HI[zIdx] ^ ZOBRIST_SIDE_HI) >>> 0;

  ctx.hashLo = hashLo;
  ctx.hashHi = hashHi;
  ctx.turn = enemy;

  let terminalWinner = -1;
  let terminalDraw = false;
  let repCheckWarnPenalty = 0;

  // 1. 直接吃掉明将
  if (capturedCode === revealedCode(enemy, PT_KING)) {
    terminalWinner = mover;
  } else if (capturedCode === revealedCode(mover, PT_KING)) {
    terminalWinner = enemy;
  }

  // 2. 暗子翻/吃概率风险评估（对正向期望收益施加轻微深度折现，避免把确定的清卧底/好翻子无限拖延到搜索地平线；
  //    刚性会计守恒偏移 accountingDelta 绝不折现，避免深层搜索产生虚假子力衰减）
  let risk: MoveRiskResult = { pWin: 0, pLose: 0, expectedDelta: 0, accountingDelta: 0 };
  if (terminalWinner < 0 && (isDark(movedCode) || isDark(capturedCode))) {
    risk = evaluateDarkMoveRisk(ctx, mover, toSq, movedCode, capturedCode);
    if (ply > 0 && risk.expectedDelta > 0) {
      const discount = Math.max(0.65, 1 - ply * 0.06);
      risk.expectedDelta = Math.round(risk.expectedDelta * discount);
    }
    risk.expectedDelta += risk.accountingDelta;
    if (risk.pWin >= 0.99999) {
      terminalWinner = mover;
    } else if (risk.pLose >= 0.99999) {
      terminalWinner = enemy;
    }
  }

  // 3. 静默明子走法的三次重复 & 长将 / 一将一捉判负检测（栈式切片绝不覆写父层历史）
  if (terminalWinner < 0 && isRevealed(movedCode) && capturedCode === EMPTY) {
    const gaveCheck = isInCheck(ctx, enemy);
    const hasTrueChase = !gaveCheck && pieceHasTrueChase(ctx, mover, toSq);
    let firstIdx = -1;
    let occ = 0;
    for (let i = ctx.quietStart; i < ctx.quietLen; i++) {
      if (ctx.quietHashLo[i] === hashLo && ctx.quietHashHi[i] === hashHi) {
        if (firstIdx < 0) firstIdx = i;
        occ++;
      }
    }

    if (firstIdx >= 0) {
      const newOcc = occ + 1;
      // 统计循环内红黑各自是否每步都将军，或构成一将一捉（每步为将或真捉且至少一将）
      let redMoves = 0;
      let redCheckMoves = 0;
      let redAttackMoves = 0;
      let blackMoves = 0;
      let blackCheckMoves = 0;
      let blackAttackMoves = 0;

      for (let i = firstIdx + 1; i < ctx.quietLen; i++) {
        const isChk = ctx.quietGaveCheck[i] !== 0;
        const isAtk = isChk || ctx.quietHasTrueChase[i] !== 0;
        if (ctx.quietMover[i] === SIDE_RED) {
          redMoves++;
          if (isChk) redCheckMoves++;
          if (isAtk) redAttackMoves++;
        } else {
          blackMoves++;
          if (isChk) blackCheckMoves++;
          if (isAtk) blackAttackMoves++;
        }
      }
      const curIsAtk = gaveCheck || hasTrueChase;
      if (mover === SIDE_RED) {
        redMoves++;
        if (gaveCheck) redCheckMoves++;
        if (curIsAtk) redAttackMoves++;
      } else {
        blackMoves++;
        if (gaveCheck) blackCheckMoves++;
        if (curIsAtk) blackAttackMoves++;
      }

      const rPerp = redMoves > 0 && redCheckMoves > 0 && redAttackMoves === redMoves;
      const bPerp = blackMoves > 0 && blackCheckMoves > 0 && blackAttackMoves === blackMoves;

      if (newOcc >= REPETITION_LIMIT) {
        if (rPerp && bPerp) {
          terminalDraw = true;
        } else if (rPerp) {
          if (mover === SIDE_RED) terminalWinner = SIDE_BLACK;
        } else if (bPerp) {
          if (mover === SIDE_BLACK) terminalWinner = SIDE_RED;
        } else {
          terminalDraw = true;
        }
      } else if (newOcc === REPETITION_LIMIT - 1 && curIsAtk) {
        const moverPerp = mover === SIDE_RED ? rPerp : bPerp;
        if (moverPerp) {
          repCheckWarnPenalty = -360;
        }
      }
    }

    if (ctx.quietLen < ctx.quietHashLo.length) {
      const q = ctx.quietLen;
      ctx.quietHashLo[q] = hashLo;
      ctx.quietHashHi[q] = hashHi;
      ctx.quietMover[q] = mover;
      ctx.quietGaveCheck[q] = gaveCheck ? 1 : 0;
      ctx.quietHasTrueChase[q] = hasTrueChase ? 1 : 0;
      ctx.quietLen = q + 1;
    }
  } else {
    // 发生翻子或吃子：开启新静默段（只推进 quietStart 栈底，绝不覆写 [0..prevQuietLen-1] 父层历史！）
    ctx.quietStart = ctx.quietLen;
    if (ctx.quietLen < ctx.quietHashLo.length) {
      const q = ctx.quietLen;
      ctx.quietHashLo[q] = hashLo;
      ctx.quietHashHi[q] = hashHi;
      ctx.quietMover[q] = mover;
      ctx.quietGaveCheck[q] = 0;
      ctx.quietHasTrueChase[q] = 0;
      ctx.quietLen = q + 1;
    }
  }

  return { terminalWinner, terminalDraw, repCheckWarnPenalty, risk };
}

function unmakeSearchMove(ctx: SearchContext, ply: number): void {
  const u = ctx.undoStack[ply];
  ctx.board[u.fromSq] = u.movedCode;
  ctx.board[u.toSq] = u.capturedCode;
  ctx.redKingSq = u.prevRedKingSq;
  ctx.blackKingSq = u.prevBlackKingSq;
  ctx.hashLo = u.prevHashLo;
  ctx.hashHi = u.prevHashHi;
  ctx.hiddenTotal = u.prevHiddenTotal;
  ctx.hiddenBySide[SIDE_RED] = u.prevHiddenRed;
  ctx.hiddenBySide[SIDE_BLACK] = u.prevHiddenBlack;
  ctx.quietStart = u.prevQuietStart;
  ctx.quietLen = u.prevQuietLen;
  ctx.nnueAccPly = u.prevAccPly;
  ctx.turn = 1 - ctx.turn;
}

// ============================================================================
// 高精度动态九宫揭棋静态评估 + NNUE 融合
// ============================================================================

function evalDynamicKingSafety(
  ctx: SearchContext,
  side: number,
  kingSq: number
): number {
  const board = ctx.board;
  const kr = (kingSq / 9) | 0;
  const kc = kingSq - kr * 9;
  const enemy = 1 - side;
  const palace = ctx.palaces[side];

  let score = 0;

  // 1. 扫描九宫周边 5×5 范围：友方护卫加分、敌方逼近扣分
  const rMin = Math.max(0, kr - 2);
  const rMax = Math.min(9, kr + 2);
  const cMin = Math.max(0, kc - 2);
  const cMax = Math.min(8, kc + 2);
  let defenders = 0;
  let attackers = 0;

  for (let r = rMin; r <= rMax; r++) {
    for (let c = cMin; c <= cMax; c++) {
      const sq = r * 9 + c;
      if (sq === kingSq) continue;
      const p = board[sq];
      if (p === EMPTY) continue;
      const dist = Math.abs(r - kr) + Math.abs(c - kc);
      if (isRevealed(p)) {
        const ps = apparentSideOf(p);
        const pt = moveTypeOf(p);
        if (ps === side) {
          defenders++;
          if (pt === PT_ADVISOR) score += dist <= 2 ? 32 : 18;
          else if (pt === PT_ELEPHANT) score += 22;
          else if (pt === PT_HORSE || pt === PT_CANNON) score += 14;
          else score += 8;
        } else {
          attackers++;
          if (pt === PT_CHARIOT) score -= dist <= 2 ? 78 : 48;
          else if (pt === PT_HORSE) score -= dist <= 3 ? 52 : 30;
          else if (pt === PT_CANNON) score -= 42;
          else if (pt === PT_SOLDIER) score -= dist <= 2 ? 44 : 22;
          else if (pt === PT_ADVISOR) score -= dist <= 2 ? 28 : 14;
          else if (pt === PT_ELEPHANT) score -= 20;
        }
      } else {
        // 全盘混洗模式下紧邻暗子有卧底反水隐患；阵营分洗模式下仅敌方暗子具威胁
        if (!ctx.isFaction) {
          if (dist <= 2) score -= 10;
        } else if (apparentSideOf(p) === enemy && dist <= 2) {
          score -= 14;
        }
      }
    }
  }

  // 多子围攻放大效应（双车/车马炮联攻极度危险）
  if (attackers >= 2) {
    score -= attackers * attackers * 14;
  }
  if (defenders === 0 && attackers >= 1) {
    score -= 36;
  }

  // 2. 九宫内老将可逃生格数量（混洗与阵营分洗均检测受攻逃生格，精准识别绝杀网）
  if (palace.present) {
    let safeSteps = 0;
    let unattackedSteps = 0;
    const checkAttackedEscape = attackers >= 1;
    for (let d = 0; d < 4; d++) {
      const nr = kr + ORTHO_DR[d];
      const nc = kc + ORTHO_DC[d];
      if (
        nr >= palace.minRow &&
        nr <= palace.maxRow &&
        nc >= palace.minCol &&
        nc <= palace.maxCol
      ) {
        const nsq = nr * 9 + nc;
        const t = board[nsq];
        if (t === EMPTY || canCaptureCode(t, side, ctx.isFaction)) {
          safeSteps++;
          if (checkAttackedEscape && !isSquareAttacked(ctx, nsq, enemy)) {
            unattackedSteps++;
          }
        }
      }
    }
    if (safeSteps === 0) score -= 55;
    else if (safeSteps === 1) score -= 20;
    else score += safeSteps * 8;
    if (checkAttackedEscape) {
      if (unattackedSteps === 0) score -= 45;
      else if (unattackedSteps === 1) score -= 14;
    }
  }

  // 3. 敌方车/炮沿老将所在行/列的远距直线压制 + 己子被直线牵制检测
  for (let d = 0; d < 4; d++) {
    const dr = ORTHO_DR[d];
    const dc = ORTHO_DC[d];
    let r = kr + dr;
    let c = kc + dc;
    let blockers = 0;
    let firstOwnRevealedPt = 0;
    while (r >= 0 && r < 10 && c >= 0 && c < 9) {
      const p = board[r * 9 + c];
      if (p !== EMPTY) {
        if (isRevealed(p)) {
          const ps = apparentSideOf(p);
          const pt = moveTypeOf(p);
          if (ps === enemy) {
            if (blockers === 0 && pt === PT_CHARIOT) score -= 65;
            else if (blockers === 1 && pt === PT_CANNON) {
              score -= 55;
              if (firstOwnRevealedPt > 0) score -= 22; // 炮架牵制
            } else if (blockers === 1 && pt === PT_CHARIOT) {
              score -= 22;
              if (firstOwnRevealedPt > 0) {
                score -= firstOwnRevealedPt === PT_CHARIOT ? 20 : 32; // 车钉死己子
              }
            } else if (blockers === 2 && pt === PT_CANNON) {
              score -= 18;
              if (firstOwnRevealedPt > 0) score -= 16;
            }
          } else if (blockers === 0) {
            firstOwnRevealedPt = pt;
          }
        }
        blockers++;
        if (blockers >= 3) break;
      }
      r += dr;
      c += dc;
    }
  }

  return score;
}

function evaluateHandcrafted(ctx: SearchContext): number {
  const board = ctx.board;
  const isFaction = ctx.isFaction;
  let redScore = 0;
  let blackScore = 0;
  let pieceCount = 0;
  let redDarkSlots = 0;
  let blackDarkSlots = 0;
  let redChariots = 0;
  let blackChariots = 0;
  let redHorses = 0;
  let blackHorses = 0;
  let redCannons = 0;
  let blackCannons = 0;
  let redAdvEle = 0;
  let blackAdvEle = 0;

  const redKingR = ctx.redKingSq >= 0 ? (ctx.redKingSq / 9) | 0 : -1;
  const redKingC = ctx.redKingSq >= 0 ? ctx.redKingSq - redKingR * 9 : -1;
  const blackKingR = ctx.blackKingSq >= 0 ? (ctx.blackKingSq / 9) | 0 : -1;
  const blackKingC = ctx.blackKingSq >= 0 ? ctx.blackKingSq - blackKingR * 9 : -1;
  const redPalace = ctx.palaces[SIDE_RED];
  const blackPalace = ctx.palaces[SIDE_BLACK];

  // 第一遍：统计总棋子数（用于炮的残局衰减与阶段插值）
  for (let sq = 0; sq < BOARD_SIZE; sq++) {
    if (board[sq] !== EMPTY) pieceCount++;
  }
  const cannonMountAdjust = pieceCount >= 16 ? 18 : pieceCount <= 8 ? -42 : (pieceCount - 12) * 6;
  const isEndgame = pieceCount <= 12;

  const redKingHidden = ctx.rootPool.counts[0] > 0;
  const blackKingHidden = ctx.rootPool.counts[7] > 0;
  const checkRedDarkExposed = isFaction && redKingHidden && ctx.hiddenBySide[SIDE_RED] > 0 && ctx.hiddenBySide[SIDE_RED] <= 6;
  const checkBlackDarkExposed = isFaction && blackKingHidden && ctx.hiddenBySide[SIDE_BLACK] > 0 && ctx.hiddenBySide[SIDE_BLACK] <= 6;
  // 全盘混洗非对称盲狙预警：一方明将已出而另一方暗将未现身时，受明将方攻击的暗子面临 1/N 免费盲狙威胁
  const checkMixedRedSniped = !isFaction && redKingHidden && !blackKingHidden && ctx.hiddenTotal > 0 && ctx.hiddenTotal <= 16;
  const checkMixedBlackSniped = !isFaction && blackKingHidden && !redKingHidden && ctx.hiddenTotal > 0 && ctx.hiddenTotal <= 16;

  for (let sq = 0; sq < BOARD_SIZE; sq++) {
    const p = board[sq];
    if (p === EMPTY) continue;

    const r = (sq / 9) | 0;
    const c = sq - r * 9;

    if (isRevealed(p)) {
      const side = p <= 7 ? SIDE_RED : SIDE_BLACK;
      const pt = side === SIDE_RED ? p : p - 7;
      let val = pt === PT_KING ? 0 : PIECE_VAL[pt];

      const pst = PST_BY_TYPE[pt];
      if (pst) {
        const pstSq = side === SIDE_RED ? sq : (9 - r) * 9 + c;
        val += pst[pstSq];
      }

      // 动态九宫导向的攻防位置加分（打破传统象棋固定底线九宫的局限！）
      const enemyKr = side === SIDE_RED ? blackKingR : redKingR;
      const enemyKc = side === SIDE_RED ? blackKingC : redKingC;
      if (enemyKr >= 0 && pt !== PT_KING) {
        const distToEnemyKing = Math.abs(r - enemyKr) + Math.abs(c - enemyKc);
        if (pt === PT_CHARIOT) {
          if (r === enemyKr || c === enemyKc) val += 26;
          val += Math.max(0, 7 - distToEnemyKing) * 5;
        } else if (pt === PT_CANNON) {
          if (r === enemyKr || c === enemyKc) val += 28;
        } else if (pt === PT_HORSE) {
          val += Math.max(0, 6 - distToEnemyKing) * 6;
        } else if (pt === PT_SOLDIER) {
          const crossed = side === SIDE_RED ? r <= 4 : r >= 5;
          if (crossed) val += Math.max(0, 7 - distToEnemyKing) * 7;
        } else if (pt === PT_ADVISOR || pt === PT_ELEPHANT) {
          val += Math.max(0, 5 - distToEnemyKing) * 4;
        }
      }

      // 兵种特性微调
      if (pt === PT_CANNON) {
        val += cannonMountAdjust;
        if (side === SIDE_RED) redCannons++;
        else blackCannons++;
      } else if (pt === PT_CHARIOT) {
        if (side === SIDE_RED) redChariots++;
        else blackChariots++;
        // 车通头（上下或左右少阻隔）
        let openSteps = 0;
        for (let rr = r - 1; rr >= 0 && board[rr * 9 + c] === EMPTY; rr--) openSteps++;
        for (let rr = r + 1; rr < 10 && board[rr * 9 + c] === EMPTY; rr++) openSteps++;
        for (let cc = c - 1; cc >= 0 && board[r * 9 + cc] === EMPTY; cc--) openSteps++;
        for (let cc = c + 1; cc < 9 && board[r * 9 + cc] === EMPTY; cc++) openSteps++;
        val += Math.min(openSteps, 10) * 4;
        if (openSteps <= 1) val -= 24; // 被严重封锁的暗角车
      } else if (pt === PT_HORSE) {
        if (side === SIDE_RED) redHorses++;
        else blackHorses++;
        // 马腿畅通度
        let freeLegs = 0;
        if (r > 0 && board[(r - 1) * 9 + c] === EMPTY) freeLegs++;
        if (r < 9 && board[(r + 1) * 9 + c] === EMPTY) freeLegs++;
        if (c > 0 && board[r * 9 + (c - 1)] === EMPTY) freeLegs++;
        if (c < 8 && board[r * 9 + (c + 1)] === EMPTY) freeLegs++;
        val += (freeLegs - 2) * 10;
      } else if (pt === PT_SOLDIER) {
        const isBottomRank = side === SIDE_RED ? r === 0 : r === 9;
        if (isBottomRank) {
          const enemyPal = side === SIDE_RED ? blackPalace : redPalace;
          if (
            enemyPal.present &&
            (side === SIDE_RED ? enemyPal.minRow > 0 : enemyPal.maxRow < 9)
          ) {
            // 敌将九宫不在底线时的底兵（老兵）无法后退，实战威力大幅下降
            val -= 48;
          }
        } else if (isEndgame && (side === SIDE_RED ? r <= 4 : r >= 5)) {
          val += 18;
        }
      } else if (pt === PT_ADVISOR || pt === PT_ELEPHANT) {
        if (side === SIDE_RED) redAdvEle++;
        else blackAdvEle++;
        if (isEndgame) {
          val += 14; // 揭棋自由仕/过河象在残局全盘游走极强
        }
      }

      if (side === SIDE_RED) redScore += val;
      else blackScore += val;
    } else {
      // 未翻开暗子的公开槽位控制分
      const slotSide = p <= 21 ? SIDE_RED : SIDE_BLACK;
      const slotPt = slotSide === SIDE_RED ? p - 14 : p - 21;
      let slotVal = DARK_SLOT_VAL[slotPt];

      // 阵营分洗关键战术：暗将未现身且剩余暗子不多时，受攻暗子直接面临 1/k 盲狙斩首威胁
      if (slotSide === SIDE_RED && checkRedDarkExposed) {
        if (isSquareAttacked(ctx, sq, SIDE_BLACK)) {
          const def = isSquareAttacked(ctx, sq, SIDE_RED);
          slotVal -= Math.round((def ? 95 : 185) / ctx.hiddenBySide[SIDE_RED]);
        }
      } else if (slotSide === SIDE_BLACK && checkBlackDarkExposed) {
        if (isSquareAttacked(ctx, sq, SIDE_RED)) {
          const def = isSquareAttacked(ctx, sq, SIDE_BLACK);
          slotVal -= Math.round((def ? 95 : 185) / ctx.hiddenBySide[SIDE_BLACK]);
        }
      } else if (checkMixedRedSniped) {
        if (isSquareAttacked(ctx, sq, SIDE_BLACK)) {
          const def = isSquareAttacked(ctx, sq, SIDE_RED);
          redScore -= Math.round((def ? 65 : 145) / Math.max(2, ctx.hiddenTotal));
        }
      } else if (checkMixedBlackSniped) {
        if (isSquareAttacked(ctx, sq, SIDE_RED)) {
          const def = isSquareAttacked(ctx, sq, SIDE_BLACK);
          blackScore -= Math.round((def ? 65 : 145) / Math.max(2, ctx.hiddenTotal));
        }
      }

      if (slotSide === SIDE_RED) {
        redScore += slotVal;
        redDarkSlots++;
      } else {
        blackScore += slotVal;
        blackDarkSlots++;
      }
    }
  }

  // 协同子力加分（双车、车马炮联攻、双仕双相）
  if (redChariots >= 2) redScore += 42;
  if (blackChariots >= 2) blackScore += 42;
  if (redChariots >= 1 && (redHorses >= 1 || redCannons >= 1)) redScore += 16;
  if (blackChariots >= 1 && (blackHorses >= 1 || blackCannons >= 1)) blackScore += 16;
  if (redHorses >= 1 && redCannons >= 1) redScore += 12;
  if (blackHorses >= 1 && blackCannons >= 1) blackScore += 12;
  if (redAdvEle >= 2 && ctx.redKingSq >= 0) redScore += 14;
  if (blackAdvEle >= 2 && ctx.blackKingSq >= 0) blackScore += 14;

  // 动态九宫王安全评估
  if (ctx.redKingSq >= 0) {
    redScore += evalDynamicKingSafety(ctx, SIDE_RED, ctx.redKingSq);
  }
  if (ctx.blackKingSq >= 0) {
    blackScore += evalDynamicKingSafety(ctx, SIDE_BLACK, ctx.blackKingSq);
  }

  // 将帅照面单子牵制检测（双方明将同行或同列且中间仅 1 子时，该子被死死牵制）
  if (ctx.redKingSq >= 0 && ctx.blackKingSq >= 0 && (redKingR === blackKingR || redKingC === blackKingC)) {
    const stepR = redKingR === blackKingR ? 0 : blackKingR > redKingR ? 1 : -1;
    const stepC = redKingC === blackKingC ? 0 : blackKingC > redKingC ? 1 : -1;
    let r = redKingR + stepR;
    let c = redKingC + stepC;
    let blockerSq = -1;
    let blockers = 0;
    while (r !== blackKingR || c !== blackKingC) {
      if (board[r * 9 + c] !== EMPTY) {
        blockerSq = r * 9 + c;
        blockers++;
        if (blockers > 1) break;
      }
      r += stepR;
      c += stepC;
    }
    if (blockers === 1 && blockerSq >= 0) {
      const bp = board[blockerSq];
      if (isRevealed(bp)) {
        const pinnedSide = apparentSideOf(bp);
        if (pinnedSide === SIDE_RED) redScore -= 35;
        else blackScore -= 35;
      }
    }
  }

  // 公开暗子池长期预期（池中己方高价值子力越多，后续局势越有利）
  if (ctx.isFaction) {
    // 严格按非将战斗子力计价（绝不把未翻老将混入 360 虚分），再单独衡量暗将隐匿收益与盲狙脆弱性
    const rHid = ctx.hiddenBySide[SIDE_RED];
    if (rHid > 0) {
      const rRemNonKing = redKingHidden ? Math.max(0, rHid - 1) : rHid;
      if (rRemNonKing > 0 && ctx.rootPool.redNonKingCount > 0) {
        redScore += Math.round(
          (ctx.rootPool.redNonKingValueSum * rRemNonKing) / ctx.rootPool.redNonKingCount
        );
      }
      if (redKingHidden) {
        if (rHid >= 10) redScore += 14;
        else if (rHid <= 4) redScore -= (5 - rHid) * 14;
      }
    }
    const bHid = ctx.hiddenBySide[SIDE_BLACK];
    if (bHid > 0) {
      const bRemNonKing = blackKingHidden ? Math.max(0, bHid - 1) : bHid;
      if (bRemNonKing > 0 && ctx.rootPool.blackNonKingCount > 0) {
        blackScore += Math.round(
          (ctx.rootPool.blackNonKingValueSum * bRemNonKing) / ctx.rootPool.blackNonKingCount
        );
      }
      if (blackKingHidden) {
        if (bHid >= 10) blackScore += 14;
        else if (bHid <= 4) blackScore -= (5 - bHid) * 14;
      }
    }
  } else if (ctx.hiddenTotal > 0 && ctx.rootPool.total > 0) {
    const ratio = ctx.hiddenTotal / ctx.rootPool.total;
    const poolDiff = (ctx.rootPool.redValueSum - ctx.rootPool.blackValueSum) * ratio;
    redScore += Math.round(poolDiff * 0.32);

    // 暗子槽位多的一方更能主动利用高胜率暗子池
    const poolBiasPerFlip =
      (ctx.rootPool.redValueSum - ctx.rootPool.blackValueSum) / ctx.rootPool.total;
    redScore += Math.round((redDarkSlots - blackDarkSlots) * poolBiasPerFlip * 0.04);
  }

  // 将军状态加减分
  if (isInCheck(ctx, SIDE_RED)) redScore -= 95;
  if (isInCheck(ctx, SIDE_BLACK)) blackScore -= 95;

  // 先手行棋权（Tempo）小幅加分
  const diff = redScore - blackScore;
  return (ctx.turn === SIDE_RED ? diff : -diff) + 14;
}

/**
 * 从当前搜索状态提取 20 维公开暗子池稠密特征（供增量 NNUE 与全量对比共用）。
 */
function fillNnueDenseFeatures(ctx: SearchContext, dense: Float32Array, stm: number = ctx.turn): void {
  const enemy = 1 - stm;
  const pool = ctx.rootPool;
  const ownOff = stm * 7;
  const enemyOff = enemy * 7;

  if (ctx.isFaction) {
    const ownHid = ctx.hiddenBySide[stm];
    const enHid = ctx.hiddenBySide[enemy];
    const ownKingHid = pool.counts[ownOff] > 0 && ownHid > 0 ? 1 : 0;
    const enKingHid = pool.counts[enemyOff] > 0 && enHid > 0 ? 1 : 0;
    const ownRemNonKing = Math.max(0, ownHid - ownKingHid);
    const enRemNonKing = Math.max(0, enHid - enKingHid);
    const ownRootNonKing = stm === SIDE_RED ? pool.redNonKingCount : pool.blackNonKingCount;
    const enRootNonKing = enemy === SIDE_RED ? pool.redNonKingCount : pool.blackNonKingCount;
    const ownNkScale = ownRootNonKing > 0 ? ownRemNonKing / ownRootNonKing : 0;
    const enNkScale = enRootNonKing > 0 ? enRemNonKing / enRootNonKing : 0;

    dense[0] = ownKingHid;
    dense[7] = enKingHid;
    for (let i = 1; i < 7; i++) {
      dense[i] = (pool.counts[ownOff + i] * ownNkScale) / MAX_PIECE_COUNTS[i];
      dense[7 + i] = (pool.counts[enemyOff + i] * enNkScale) / MAX_PIECE_COUNTS[i];
    }
    dense[14] = ownHid / 16;
    dense[15] = enHid / 16;
    dense[16] = ownKingHid > 0 ? Math.min(1, 1 / ownHid) : 0;
    dense[17] = enKingHid > 0 ? Math.min(1, 1 / enHid) : 0;
    dense[18] = isInCheck(ctx, stm) ? 1 : 0;
    dense[19] = isInCheck(ctx, enemy) ? 1 : 0;
    return;
  }

  const poolScale = pool.total > 0 ? ctx.hiddenTotal / pool.total : 0;
  let ownHiddenEst = 0;

  for (let i = 0; i < 7; i++) {
    const ownC = pool.counts[ownOff + i] * poolScale;
    const enC = pool.counts[enemyOff + i] * poolScale;
    dense[i] = ownC / MAX_PIECE_COUNTS[i];
    dense[7 + i] = enC / MAX_PIECE_COUNTS[i];
    ownHiddenEst += ownC;
  }

  const totalEst = ctx.hiddenTotal;
  dense[14] = totalEst / 32;
  dense[15] = totalEst > 0 ? Math.min(1, ownHiddenEst / totalEst) : 0;
  dense[16] = totalEst > 0 ? Math.min(1, (pool.counts[ownOff] * poolScale) / totalEst) : 0;
  dense[17] = totalEst > 0 ? Math.min(1, (pool.counts[enemyOff] * poolScale) / totalEst) : 0;
  dense[18] = isInCheck(ctx, stm) ? 1 : 0;
  dense[19] = isInCheck(ctx, enemy) ? 1 : 0;
}

function extractSparseForPerspective(
  ctx: SearchContext,
  stm: number,
  isV2: boolean,
  outSparse: Int32Array
): number {
  const enemy = 1 - stm;
  const board = ctx.board;
  let spCount = 0;
  const ownKingSq = stm === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
  const enemyKingSq = enemy === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;

  for (let sq = 0; sq < BOARD_SIZE; sq++) {
    const p = board[sq];
    if (p === EMPTY) continue;
    outSparse[spCount++] = boardPieceSparseIndex(p, sq, stm);
    if (isV2) {
      if (ownKingSq >= 0) {
        const f = relKingFeatureIndex(p, sq, ownKingSq, stm, true);
        if (f >= 0) outSparse[spCount++] = f;
      }
      if (enemyKingSq >= 0) {
        const f = relKingFeatureIndex(p, sq, enemyKingSq, stm, false);
        if (f >= 0) outSparse[spCount++] = f;
      }
    }
  }

  const ownPal = ctx.palaces[stm];
  if (!ownPal.present) {
    outSparse[spCount++] = NNUE_OWN_PALACE_OFFSET;
  } else {
    const normMinR = stm === SIDE_RED ? ownPal.minRow : 7 - ownPal.minRow;
    outSparse[spCount++] = NNUE_OWN_PALACE_OFFSET + 1 + normMinR * 7 + ownPal.minCol;
  }

  const enemyPal = ctx.palaces[enemy];
  if (!enemyPal.present) {
    outSparse[spCount++] = NNUE_ENEMY_PALACE_OFFSET;
  } else {
    const normMinR = stm === SIDE_RED ? enemyPal.minRow : 7 - enemyPal.minRow;
    outSparse[spCount++] = NNUE_ENEMY_PALACE_OFFSET + 1 + normMinR * 7 + enemyPal.minCol;
  }

  return spCount;
}

/**
 * 全量提取稀疏与稠密特征并推理（主要用于增量累加器等价性测试校验）。
 */
function evaluateFullNnueScratch(ctx: SearchContext): number {
  const net = ctx.nnueNet;
  if (!net) return 0;

  const stm = ctx.turn;
  const isV2 = net.version === 2;
  const spCountStm = extractSparseForPerspective(ctx, stm, isV2, ctx.nnueSparse);
  fillNnueDenseFeatures(ctx, ctx.nnueDense, stm);

  if (!isV2) {
    return forwardNnue(net, ctx.nnueSparse, spCountStm, ctx.nnueDense);
  }

  const nstm = 1 - stm;
  const spCountNstm = extractSparseForPerspective(ctx, nstm, true, ctx.nnueSparseOpp);
  fillNnueDenseFeatures(ctx, ctx.nnueDenseOpp, nstm);
  return forwardNnueV2(
    net,
    ctx.nnueSparse,
    spCountStm,
    ctx.nnueDense,
    ctx.nnueSparseOpp,
    spCountNstm,
    ctx.nnueDenseOpp
  );
}

function evalNnueIncrementalRaw(ctx: SearchContext): number {
  const net = ctx.nnueNet!;
  const accR = ctx.nnueAccRed!;
  const accB = ctx.nnueAccBlack!;
  const stm = ctx.turn;
  const accOffset = ctx.nnueAccPly * net.hidden1;

  fillNnueDenseFeatures(ctx, ctx.nnueDense, stm);
  if (net.version === 1) {
    const acc = stm === SIDE_RED ? accR : accB;
    return forwardNnueFromAccumulator(net, acc, accOffset, ctx.nnueDense);
  }

  fillNnueDenseFeatures(ctx, ctx.nnueDenseOpp, 1 - stm);
  const accStm = stm === SIDE_RED ? accR : accB;
  const accNstm = stm === SIDE_RED ? accB : accR;
  return forwardNnueV2FromAccumulators(
    net,
    accStm,
    accOffset,
    ctx.nnueDense,
    accNstm,
    accOffset,
    ctx.nnueDenseOpp
  );
}

function evaluatePosition(ctx: SearchContext): number {
  const net = ctx.nnueNet;
  if (net && ctx.nnueAccRed && ctx.nnueAccBlack) {
    const nnueCp = evalNnueIncrementalRaw(ctx);
    const w = net.blendWeight;
    if (w >= 0.9999) {
      return Math.round(nnueCp);
    }
    const hc = evaluateHandcrafted(ctx);
    return Math.round(w * nnueCp + (1 - w) * hc);
  }
  return evaluateHandcrafted(ctx);
}

// ============================================================================
// 静态交换评估 (SEE) —— 精准识别必亏兑子与炮架/车 X-Ray 串打
// ============================================================================

function swapPieceValue(ctx: SearchContext, code: number): number {
  if (!isRevealed(code)) {
    return ctx.isFaction ? ctx.factionDarkNonKingVal[apparentSideOf(code)] : 140;
  }
  const pt = moveTypeOf(code);
  return pt === PT_KING ? 12000 : ctx.pieceVal[pt];
}

function findLeastValuableAttacker(
  ctx: SearchContext,
  targetSq: number,
  attackerSide: number
): number {
  const board = ctx.board;
  const tr = (targetSq / 9) | 0;
  const tc = targetSq - tr * 9;
  const attackerPalace = ctx.palaces[attackerSide];

  let bestSq = -1;
  let bestVal = Infinity;

  const consider = (sq: number): void => {
    const v = swapPieceValue(ctx, board[sq]);
    if (v < bestVal) {
      bestVal = v;
      bestSq = sq;
    }
  };

  // 1. 兵/卒（最低价值优先）
  const fwd = attackerSide === SIDE_RED ? -1 : 1;
  const backR = tr - fwd;
  if (backR >= 0 && backR < 10) {
    const bsq = backR * 9 + tc;
    const p = board[bsq];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_SOLDIER) {
      consider(bsq);
    }
  }
  const crossed = attackerSide === SIDE_RED ? tr <= 4 : tr >= 5;
  if (crossed) {
    const revSoldier = revealedCode(attackerSide, PT_SOLDIER);
    if (tc > 0 && board[targetSq - 1] === revSoldier) consider(targetSq - 1);
    if (tc < 8 && board[targetSq + 1] === revSoldier) consider(targetSq + 1);
  }

  // 2. 仕/士
  for (let i = 0; i < 4; i++) {
    const ar = tr + DIAG_DR[i];
    const ac = tc + DIAG_DC[i];
    if (ar < 0 || ar >= 10 || ac < 0 || ac >= 9) continue;
    const asq = ar * 9 + ac;
    const p = board[asq];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_ADVISOR) {
      if (isRevealed(p) || isInTraditionalPalace(tr, tc, attackerSide)) {
        consider(asq);
      }
    }
  }

  // 3. 相/象
  for (let i = 0; i < 4; i++) {
    const dr = DIAG_DR[i];
    const dc = DIAG_DC[i];
    const er = tr + dr * 2;
    const ec = tc + dc * 2;
    if (er < 0 || er >= 10 || ec < 0 || ec >= 9) continue;
    const esq = er * 9 + ec;
    const p = board[esq];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_ELEPHANT) {
      if (board[(tr + dr) * 9 + (tc + dc)] === EMPTY) {
        consider(esq);
      }
    }
  }

  // 4. 马
  for (let i = 0; i < 8; i++) {
    const hr = tr + HORSE_ATK_DR[i];
    const hc = tc + HORSE_ATK_DC[i];
    if (hr < 0 || hr >= 10 || hc < 0 || hc >= 9) continue;
    const hsq = hr * 9 + hc;
    const p = board[hsq];
    if (p !== EMPTY && apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_HORSE) {
      const legSq = (tr + HORSE_ATK_LEG_DR[i]) * 9 + (tc + HORSE_ATK_LEG_DC[i]);
      if (board[legSq] === EMPTY) consider(hsq);
    }
  }

  // 5. 正交射线：车、炮、明/暗将
  for (let d = 0; d < 4; d++) {
    const dr = ORTHO_DR[d];
    const dc = ORTHO_DC[d];
    let r = tr + dr;
    let c = tc + dc;
    let dist = 1;
    let jumped = false;
    while (r >= 0 && r < 10 && c >= 0 && c < 9) {
      const sq = r * 9 + c;
      const p = board[sq];
      if (p !== EMPTY) {
        if (!jumped) {
          if (apparentSideOf(p) === attackerSide) {
            const mt = moveTypeOf(p);
            if (mt === PT_CHARIOT) {
              consider(sq);
            } else if (mt === PT_KING && dist === 1) {
              if (isRevealed(p)) {
                if (
                  attackerPalace.present &&
                  tr >= attackerPalace.minRow &&
                  tr <= attackerPalace.maxRow &&
                  tc >= attackerPalace.minCol &&
                  tc <= attackerPalace.maxCol
                ) {
                  consider(sq);
                }
              } else if (isInTraditionalPalace(tr, tc, attackerSide)) {
                consider(sq);
              }
            }
          }
          jumped = true;
        } else {
          if (apparentSideOf(p) === attackerSide && moveTypeOf(p) === PT_CANNON) {
            consider(sq);
          }
          break;
        }
      }
      r += dr;
      c += dc;
      dist++;
    }
  }

  return bestSq;
}

/**
 * 计算走法 (fromSq -> toSq) 吃掉目标明子（或阵营分洗模式下的敌方暗子）的静态交换估值（正值有利，负值亏子）。
 */
function seeCapture(ctx: SearchContext, fromSq: number, toSq: number): number {
  const board = ctx.board;
  const target = board[toSq];
  if (target === EMPTY) return 0;

  const gain = ctx.seeGain;
  const remSq = ctx.seeRemSq;
  const remCode = ctx.seeRemCode;

  const origTarget = target;
  let atkSq = fromSq;
  let atkCode = board[fromSq];
  let side = apparentSideOf(atkCode);

  gain[0] = swapPieceValue(ctx, origTarget);
  let d = 0;
  let remCount = 0;

  // 第一步：将首攻方棋子移至目标格
  remSq[remCount] = atkSq;
  remCode[remCount] = atkCode;
  remCount++;
  board[atkSq] = EMPTY;
  board[toSq] = atkCode;

  while (d < 30) {
    side = 1 - side;
    const nextSq = findLeastValuableAttacker(ctx, toSq, side);
    if (nextSq < 0) break;

    d++;
    gain[d] = swapPieceValue(ctx, board[toSq]) - gain[d - 1];
    // 若即使保留上一轮也不可能比不吃更好，可提前终止
    if (Math.max(-gain[d - 1], gain[d]) < 0) {
      break;
    }

    atkCode = board[nextSq];
    remSq[remCount] = nextSq;
    remCode[remCount] = atkCode;
    remCount++;
    board[nextSq] = EMPTY;
    board[toSq] = atkCode;
  }

  // 严格逆序恢复棋盘
  board[toSq] = origTarget;
  for (let i = remCount - 1; i >= 0; i--) {
    board[remSq[i]] = remCode[i];
  }

  while (d > 0) {
    gain[d - 1] = -Math.max(-gain[d - 1], gain[d]);
    d--;
  }
  return gain[0];
}

// ============================================================================
// 招法排序（TT -> 吃将 -> MVV-LVA -> Killer -> 翻子/History）
// ============================================================================

function scoreMoves(
  ctx: SearchContext,
  offset: number,
  count: number,
  ttMove: number,
  ply: number,
  prevMove = 0
): void {
  const board = ctx.board;
  const moves = ctx.moveBuf;
  const scores = ctx.scoreBuf;
  const side = ctx.turn;
  const killer1 = ctx.killers[ply * 2];
  const killer2 = ctx.killers[ply * 2 + 1];
  const countermove =
    prevMove > 0 ? ctx.countermoves[moveFrom(prevMove) * 90 + moveTo(prevMove)] : 0;
  const histBase = side * BOARD_SIZE * BOARD_SIZE;

  const pool = ctx.rootPool;
  const ownKingHidden = pool.counts[side * 7] > 0;
  const enemyKingHidden = pool.counts[(1 - side) * 7] > 0;

  for (let i = 0; i < count; i++) {
    const mv = moves[offset + i];
    if (mv === ttMove) {
      scores[offset + i] = 2000000;
      continue;
    }

    const fromSq = moveFrom(mv);
    const toSq = moveTo(mv);
    const attacker = board[fromSq];
    const target = board[toSq];

    let s = 0;
    if (target !== EMPTY) {
      if (isRevealed(target)) {
        const vicType = moveTypeOf(target);
        const atkType = moveTypeOf(attacker);
        if (vicType === PT_KING) {
          s = 1500000;
        } else {
          const see = seeCapture(ctx, fromSq, toSq);
          if (see >= 0) {
            s = 1000000 + MVV_VAL[vicType] * 12 - MVV_VAL[atkType];
          } else {
            // 亏子兑子降权到杀手步/历史步之后
            s = -100000 + see;
          }
        }
      } else if (ctx.isFaction) {
        // 阵营分洗模式：吃掉的一定是敌方暗子，结合精确 SEE 与盲狙概率分层排序，避免车白吃有根暗子排在赢子之前
        const atkType = moveTypeOf(attacker);
        const enemy = 1 - side;
        const darkVal = ctx.factionDarkNonKingVal[enemy];
        const snipeBonus = enemyKingHidden
          ? Math.round(1200 / Math.max(1, ctx.hiddenBySide[enemy]))
          : 0;
        const see = seeCapture(ctx, fromSq, toSq);
        if (see + snipeBonus >= 0) {
          s = 1000000 + (darkVal + snipeBonus) * 12 - MVV_VAL[atkType];
        } else {
          s = -100000 + see + snipeBonus;
        }
      } else {
        // 盲吃暗子排序：仅敌将未现身时结合 SEE 与盲狙收益分层排序；仅己将未现身时排后面避免盲目送命
        const enemySlot = apparentSideOf(target) !== side;
        if (enemyKingHidden && !ownKingHidden) {
          const atkType = moveTypeOf(attacker);
          const snipeBonus = Math.round(1100 / Math.max(1, ctx.hiddenTotal));
          const see = seeCapture(ctx, fromSq, toSq);
          if (see + snipeBonus >= 0) {
            s = 1200000 + (enemySlot ? 5000 : 0) + see - MVV_VAL[atkType];
          } else {
            s = -80000 + see + snipeBonus + (enemySlot ? 2000 : 0);
          }
        } else if (!enemyKingHidden && ownKingHidden) {
          s = -200000 + (enemySlot ? 2000 : -5000);
        } else {
          s = enemySlot ? 420000 : 80000;
        }
      }
    } else if (mv === killer1) {
      s = 450000;
    } else if (mv === killer2) {
      s = 440000;
    } else if (mv === countermove) {
      s = 430000;
    } else {
      s = ctx.history[histBase + fromSq * 90 + toSq];
      if (isDark(attacker)) {
        // 优先翻开高机动暗子位（车/炮/马位）
        s += 8000 + DARK_SLOT_VAL[moveTypeOf(attacker)] * 80;
      }
    }

    scores[offset + i] = s;
  }
}

function pickBestMove(ctx: SearchContext, offset: number, startIdx: number, count: number): number {
  const moves = ctx.moveBuf;
  const scores = ctx.scoreBuf;
  let bestIdx = startIdx;
  let bestScore = scores[offset + startIdx];
  for (let i = startIdx + 1; i < count; i++) {
    const sc = scores[offset + i];
    if (sc > bestScore) {
      bestScore = sc;
      bestIdx = i;
    }
  }
  if (bestIdx !== startIdx) {
    const tmpM = moves[offset + startIdx];
    moves[offset + startIdx] = moves[offset + bestIdx];
    moves[offset + bestIdx] = tmpM;
    const tmpS = scores[offset + startIdx];
    scores[offset + startIdx] = scores[offset + bestIdx];
    scores[offset + bestIdx] = tmpS;
  }
  return moves[offset + startIdx];
}

// ============================================================================
// 静态搜索 (Quiescence Search) —— 彻底消除地平线效应
// ============================================================================

function quiescence(
  ctx: SearchContext,
  alpha: number,
  beta: number,
  ply: number,
  qDepth: number
): number {
  ctx.nodes++;
  if ((ctx.nodes & 2047) === 0) {
    if (ctx.nodes >= ctx.maxNodes) {
      ctx.aborted = true;
      return 0;
    }
  }

  const side = ctx.turn;
  const inCheckNow = isInCheck(ctx, side);
  const standPat = evaluatePosition(ctx);

  if (!inCheckNow) {
    if (standPat >= beta) return beta;
    if (standPat > alpha) alpha = standPat;
  }

  if (ply >= MAX_PLY - 1 || qDepth <= 0) {
    return standPat;
  }

  const offset = ply * MAX_MOVES;
  // 若正在被将军，必须搜索全部合法应将步；否则仅搜索吃子步
  const count = generateLegalMoves(ctx, side, offset, !inCheckNow);
  if (count === 0) {
    return inCheckNow ? -MATE_SCORE + ply : standPat;
  }

  scoreMoves(ctx, offset, count, 0, ply);

  let best = inCheckNow ? -INF : standPat;

  for (let i = 0; i < count; i++) {
    const mv = pickBestMove(ctx, offset, i, count);
    const toSq = moveTo(mv);
    const target = ctx.board[toSq];

    // 静态搜索聚焦真实战术兑子，避免在开局大量随机盲吃暗子引发指数爆炸
    if (!inCheckNow && isDark(target)) {
      const ownKingHidden = ctx.rootPool.counts[side * 7] > 0;
      const enemyKingHidden = ctx.rootPool.counts[(1 - side) * 7] > 0;
      if (ctx.isFaction) {
        // 阵营分洗：敌方暗子始终是高价值敌方目标（无论敌将是否已现身），用 Delta + SEE 精准过滤白送吃子，彻底消除悬暗子地平线效应
        const enemy = 1 - side;
        const snipeGain = enemyKingHidden ? Math.round(1200 / Math.max(1, ctx.hiddenBySide[enemy])) : 0;
        const gain = ctx.factionDarkNonKingVal[enemy] + snipeGain;
        if (standPat + gain + 220 < alpha) continue;
        const see = seeCapture(ctx, moveFrom(mv), toSq);
        if (see + snipeGain < -30) continue;
      } else if (enemyKingHidden && !ownKingHidden) {
        // 全盘混洗免费盲狙：限制静态层数并用 Delta + SEE 过滤白送大子的盲吃，彻底杜绝深层静态搜索节点爆炸
        if (qDepth <= 4 && ctx.hiddenTotal > 6) continue;
        const snipeGain = Math.round(1100 / Math.max(1, ctx.hiddenTotal));
        const gain = 140 + snipeGain;
        if (standPat + gain + 220 < alpha) continue;
        const see = seeCapture(ctx, moveFrom(mv), toSq);
        if (see + snipeGain < -40) continue;
      } else {
        continue;
      }
    }

    // Delta Pruning + SEE 亏子剪枝：若吃掉该子 + 220 仍远低于 alpha，或静态交换必亏，直接剪枝
    if (!inCheckNow && isRevealed(target)) {
      const vicType = moveTypeOf(target);
      const gain = PIECE_VAL[vicType];
      if (standPat + gain + 220 < alpha) continue;
      if (vicType !== PT_KING && seeCapture(ctx, moveFrom(mv), toSq) < -30) continue;
    }

    const res = makeSearchMove(ctx, mv, ply);
    let score: number;
    if (res.terminalWinner >= 0) {
      score = res.terminalWinner === side ? MATE_SCORE - ply - 1 : -(MATE_SCORE - ply - 1);
    } else if (res.terminalDraw) {
      score = side === ctx.rootSide ? ctx.contempt : -ctx.contempt;
    } else {
      const delta = res.risk.expectedDelta + res.repCheckWarnPenalty;
      const pWin = res.risk.pWin;
      const pLose = res.risk.pLose;
      const hasRisk = pWin > 0 || pLose > 0;
      const cAlpha = computeRiskChildAlpha(beta, delta, pWin, pLose);
      const cBeta = computeRiskChildBeta(alpha, delta, pWin, pLose);
      if (hasRisk && cAlpha >= cBeta) {
        score =
          cAlpha >= INF
            ? combineRiskAdjustedScore(-4000, pWin, pLose)
            : combineRiskAdjustedScore(4000, pWin, pLose);
      } else {
        const child = -quiescence(ctx, cAlpha, cBeta, ply + 1, qDepth - 1);
        score = child + delta;
        if (hasRisk) {
          score = combineRiskAdjustedScore(score, pWin, pLose);
        }
      }
    }
    unmakeSearchMove(ctx, ply);

    if (ctx.aborted) return 0;

    if (score > best) best = score;
    if (score > alpha) alpha = score;
    if (alpha >= beta) return beta;
  }

  return best;
}

// ============================================================================
// 主搜索：PVS / Alpha-Beta + 置换表 + 空着裁剪 + 将军延伸 + LMR + 风险效用
// ============================================================================

function search(
  ctx: SearchContext,
  depth: number,
  alpha: number,
  beta: number,
  ply: number,
  allowNull: boolean,
  qMaxDepth: number,
  prevMove = 0
): number {
  ctx.nodes++;
  if ((ctx.nodes & 2047) === 0) {
    if (ctx.nodes >= ctx.maxNodes) {
      ctx.aborted = true;
      return 0;
    }
  }

  const side = ctx.turn;
  const inCheckNow = isInCheck(ctx, side);

  // 将军延伸（受限于当前迭代层级的 extLimit，彻底杜绝浅层无限连续将军导致的节点爆炸）
  if (inCheckNow && depth < 1 && ply < ctx.extLimit) {
    depth = 1;
  }

  if (depth <= 0 || ply >= MAX_PLY - 2) {
    return quiescence(ctx, alpha, beta, ply, qMaxDepth);
  }

  const isPv = beta - alpha > 1;
  const origAlpha = alpha;

  // 1. 查询置换表（仅在非静默重复敏感节点上使用直接截断）
  const ttIdx = ctx.hashLo & TT_MASK;
  let ttMove = 0;
  const quietSpan = ctx.quietLen - ctx.quietStart;
  if (
    ttFlag[ttIdx] !== TT_EMPTY &&
    ttKeyLo[ttIdx] === ctx.hashLo &&
    ttKeyHi[ttIdx] === ctx.hashHi
  ) {
    ttMove = ttBestMove[ttIdx];
    if (!isPv && quietSpan <= 2 && ttDepth[ttIdx] >= depth) {
      let sc = ttScore[ttIdx];
      if (sc > MATE_THRESHOLD) sc -= ply;
      else if (sc < -MATE_THRESHOLD) sc += ply;
      const fl = ttFlag[ttIdx];
      if (fl === TT_EXACT) return sc;
      if (fl === TT_LOWER && sc >= beta) return sc;
      if (fl === TT_UPPER && sc <= alpha) return sc;
    }
  }

  // 1.2 Internal Iterative Reduction (IIR)：无 TT 最佳步时先减一层快速建立排序
  if (depth >= 4 && ttMove === 0 && !inCheckNow) {
    depth--;
  }

  // 1.5 Reverse Futility Pruning (RFP)：浅层静态分远超 beta 时直接裁剪
  let staticEval = -INF;
  if (!isPv && !inCheckNow && depth <= 3 && Math.abs(beta) < MATE_THRESHOLD) {
    staticEval = evaluatePosition(ctx);
    const rfpMargin = 110 * depth;
    if (staticEval - rfpMargin >= beta) {
      return staticEval - rfpMargin;
    }
  }

  // 2. 空着裁剪 (Null-Move Pruning，残局少子时禁用以防困毙/迫移误剪)
  const nmpHiddenLimit = ctx.isFaction ? 24 : 20;
  if (allowNull && !isPv && !inCheckNow && depth >= 3 && ctx.hiddenTotal <= nmpHiddenLimit) {
    let ownNonKing = 0;
    for (let sq = 0; sq < BOARD_SIZE; sq++) {
      const p = ctx.board[sq];
      if (p !== EMPTY && apparentSideOf(p) === side && moveTypeOf(p) !== PT_KING) {
        ownNonKing++;
        if (ownNonKing >= 3) break;
      }
    }
    if (ownNonKing >= 3) {
      const prevHashLo = ctx.hashLo;
      const prevHashHi = ctx.hashHi;
      const prevQuietStart = ctx.quietStart;
      const prevQuietLen = ctx.quietLen;
      ctx.turn = 1 - side;
      ctx.hashLo = (ctx.hashLo ^ ZOBRIST_SIDE_LO) >>> 0;
      ctx.hashHi = (ctx.hashHi ^ ZOBRIST_SIDE_HI) >>> 0;
      ctx.quietStart = ctx.quietLen;

      const R = depth >= 6 ? 3 : 2;
      const nullScore = -search(ctx, depth - 1 - R, -beta, -beta + 1, ply + 1, false, qMaxDepth, 0);

      ctx.turn = side;
      ctx.hashLo = prevHashLo;
      ctx.hashHi = prevHashHi;
      ctx.quietStart = prevQuietStart;
      ctx.quietLen = prevQuietLen;

      if (ctx.aborted) return 0;
      if (nullScore >= beta && nullScore < MATE_THRESHOLD) {
        return beta;
      }
    }
  }

  // 3. 生成全部合法走法
  const offset = ply * MAX_MOVES;
  const count = generateLegalMoves(ctx, side, offset, false);
  if (count === 0) {
    return -MATE_SCORE + ply;
  }

  scoreMoves(ctx, offset, count, ttMove, ply, prevMove);

  let bestScore = -INF;
  let bestMove = 0;
  const oneReplyExt = inCheckNow && count === 1 && ply < ctx.extLimit ? 1 : 0;
  const quietBase = ply * MAX_MOVES;
  let quietTriedCount = 0;
  const enemy = 1 - side;
  const enemyKingHidden = ctx.rootPool.counts[enemy * 7] > 0;

  for (let i = 0; i < count; i++) {
    const mv = pickBestMove(ctx, offset, i, count);
    const fromSq = moveFrom(mv);
    const toSq = moveTo(mv);
    const movedCode = ctx.board[fromSq];
    const targetCode = ctx.board[toSq];
    const isCapture = targetCode !== EMPTY;

    // 浅层非 PV 节点对严重亏子的明子吃子（以及阵营分洗下的严重亏子吃暗子）做 SEE 裁剪
    if (!isPv && !inCheckNow && depth <= 2 && i >= 1 && isCapture) {
      if (isRevealed(targetCode) && moveTypeOf(targetCode) !== PT_KING) {
        if (seeCapture(ctx, fromSq, toSq) < -120 * depth) continue;
      } else if (ctx.isFaction && isDark(targetCode)) {
        const snipeAllowance = enemyKingHidden
          ? Math.round(1300 / Math.max(1, ctx.hiddenBySide[enemy]))
          : 0;
        if (seeCapture(ctx, fromSq, toSq) + snipeAllowance < -130 * depth) continue;
      }
    }

    const res = makeSearchMove(ctx, mv, ply);

    let score: number;
    if (res.terminalWinner >= 0) {
      score = res.terminalWinner === side ? MATE_SCORE - ply - 1 : -(MATE_SCORE - ply - 1);
    } else if (res.terminalDraw) {
      score = side === ctx.rootSide ? ctx.contempt : -ctx.contempt;
    } else {
      const givesCheck = isInCheck(ctx, enemy);
      const delta = res.risk.expectedDelta + res.repCheckWarnPenalty;
      const pWin = res.risk.pWin;
      const pLose = res.risk.pLose;
      const riskMass = pWin + pLose;
      const hasRisk = riskMass > 0;

      // Futility Pruning：浅层非将军无风险安静步，静态分加余量仍不及 alpha 则跳过
      if (
        !isPv &&
        !inCheckNow &&
        depth <= 2 &&
        i >= 3 &&
        !isCapture &&
        !isDark(movedCode) &&
        !givesCheck &&
        !hasRisk &&
        staticEval > -INF &&
        staticEval + 130 * depth + 60 <= alpha
      ) {
        unmakeSearchMove(ctx, ply);
        continue;
      }

      const ext = Math.min(1, (givesCheck && ply < ctx.extLimit ? 1 : 0) + oneReplyExt);
      const nextDepth = depth - 1 + ext;

      // 精确单调逆映射子节点窗口，彻底消除高概率盲狙/自曝下的虚假 fail-high 误截断
      const cAlpha = computeRiskChildAlpha(beta, delta, pWin, pLose);
      const cBeta = computeRiskChildBeta(alpha, delta, pWin, pLose);

      if (hasRisk && cAlpha >= cBeta) {
        score =
          cAlpha >= INF
            ? combineRiskAdjustedScore(-4000, pWin, pLose)
            : combineRiskAdjustedScore(4000, pWin, pLose);
      } else if (i === 0 || riskMass >= 0.15) {
        const raw = -search(ctx, nextDepth, cAlpha, cBeta, ply + 1, true, qMaxDepth, mv) + delta;
        score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
      } else {
        // Late Move Reduction (LMR)：对后序安静走法（含安静翻子）渐进减层试探
        let reduction = 0;
        if (depth >= 3 && i >= 4 && !inCheckNow && !givesCheck && !isCapture) {
          reduction = i >= 12 && depth >= 5 ? 2 : 1;
        }
        let zwAlpha = computeRiskChildAlpha(alpha + 1, delta, pWin, pLose);
        let zwBeta = computeRiskChildBeta(alpha, delta, pWin, pLose);
        if (zwAlpha >= zwBeta) {
          zwAlpha = cAlpha;
          zwBeta = cBeta;
        }
        let raw =
          -search(ctx, nextDepth - reduction, zwAlpha, zwBeta, ply + 1, true, qMaxDepth, mv) + delta;
        score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
        if (!ctx.aborted && score > alpha && reduction > 0) {
          raw = -search(ctx, nextDepth, zwAlpha, zwBeta, ply + 1, true, qMaxDepth, mv) + delta;
          score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
        }
        if (!ctx.aborted && score > alpha && score < beta) {
          raw = -search(ctx, nextDepth, cAlpha, cBeta, ply + 1, true, qMaxDepth, mv) + delta;
          score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
        }
      }
    }

    unmakeSearchMove(ctx, ply);

    if (ctx.aborted) return 0;

    if (score > bestScore) {
      bestScore = score;
      bestMove = mv;
    }
    if (score > alpha) {
      alpha = score;
      if (alpha >= beta) {
        if (!isCapture) {
          const kIdx = ply * 2;
          if (ctx.killers[kIdx] !== mv) {
            ctx.killers[kIdx + 1] = ctx.killers[kIdx];
            ctx.killers[kIdx] = mv;
          }
          if (prevMove > 0) {
            ctx.countermoves[moveFrom(prevMove) * 90 + moveTo(prevMove)] = mv;
          }
          const bonus = depth * depth * 12;
          const histBase = side * BOARD_SIZE * BOARD_SIZE;
          const hIdx = histBase + fromSq * 90 + toSq;
          ctx.history[hIdx] += bonus - Math.trunc((ctx.history[hIdx] * bonus) / 300000);
          // History Malus：惩罚排在截断步之前却未能产生截断的安静走法，大幅提升排序质量
          const malus = Math.max(8, depth * depth * 6);
          for (let q = 0; q < quietTriedCount; q++) {
            const qm = ctx.quietTriedBuf[quietBase + q];
            const qIdx = histBase + moveFrom(qm) * 90 + moveTo(qm);
            ctx.history[qIdx] -= malus + Math.trunc((ctx.history[qIdx] * malus) / 300000);
          }
        }
        break;
      }
    }
    if (!isCapture && quietTriedCount < MAX_MOVES) {
      ctx.quietTriedBuf[quietBase + quietTriedCount++] = mv;
    }
  }

  // 写入置换表（静默重复敏感段不写入路径相关分数，避免污染非重复分支）
  if (quietSpan <= 2) {
    const flag =
      bestScore <= origAlpha ? TT_UPPER : bestScore >= beta ? TT_LOWER : TT_EXACT;
    ttStore(ctx.hashLo, ctx.hashHi, depth, bestScore, flag, bestMove, ply);
  }

  return bestScore;
}

// ============================================================================
// 难度配置 & 对外导出接口
// ============================================================================

export interface AiMove {
  from: Coord;
  to: Coord;
}

export interface AiSearchResult {
  move: AiMove | null;
  depth: number;
  nodes: number;
  score: number;
  elapsedMs: number;
  usedNnue: boolean;
}

interface DifficultyConfig {
  maxDepth: number;
  maxNodes: number;
  qMaxDepth: number;
  noiseRange: number;
  /** 仅入门难度启用：若次优着与最优着差值在阈值内可偶发选择，提升亲和力 */
  blunderMargin: number;
  blunderRate: number;
}

const DIFFICULTY_CONFIG: Record<AiDifficulty, DifficultyConfig> = {
  easy: {
    maxDepth: 2,
    maxNodes: 4000,
    qMaxDepth: 2,
    noiseRange: 130,
    blunderMargin: 190,
    blunderRate: 0.22,
  },
  medium: {
    maxDepth: 4,
    maxNodes: 24000,
    qMaxDepth: 5,
    noiseRange: 28,
    blunderMargin: 0,
    blunderRate: 0,
  },
  hard: {
    maxDepth: 5,
    maxNodes: 75000,
    qMaxDepth: 6,
    noiseRange: 4,
    blunderMargin: 0,
    blunderRate: 0,
  },
  master: {
    maxDepth: 8,
    maxNodes: 240000,
    qMaxDepth: 8,
    noiseRange: 0,
    blunderMargin: 0,
    blunderRate: 0,
  },
};

function sqToCoord(sq: number): Coord {
  const row = (sq / 9) | 0;
  return { row, col: sq - row * 9 };
}

/**
 * 单元测试辅助：直接调用静态交换评估 SEE。
 */
export function evaluateSeeForTest(state: GameState, from: Coord, to: Coord): number {
  const ctx = buildSearchContext(state);
  return seeCapture(ctx, from.row * 9 + from.col, to.row * 9 + to.col);
}

/**
 * 单元测试辅助：校验增量 NNUE 累加器在多步走子/翻子/撤销过程中与全量推理完全一致。
 */
export function verifyIncrementalNnueParityForTest(
  state: GameState,
  plies = 20,
  seed = 123
): { maxDiff: number; samples: number } {
  const ctx = buildSearchContext(state);
  if (!ctx.nnueNet) return { maxDiff: 0, samples: 0 };

  let maxDiff = 0;
  let samples = 0;
  let s = seed >>> 0;
  const rng = (): number => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };

  const checkParity = (): void => {
    const full = evaluateFullNnueScratch(ctx);
    const inc = evalNnueIncrementalRaw(ctx);
    const diff = Math.abs(full - inc);
    if (diff > maxDiff) maxDiff = diff;
    samples++;
  };

  checkParity();
  const playedPlies: number[] = [];
  for (let p = 0; p < plies; p++) {
    const offset = p * MAX_MOVES;
    const cnt = generateLegalMoves(ctx, ctx.turn, offset, false);
    if (cnt === 0) break;
    const mv = ctx.moveBuf[offset + Math.floor(rng() * cnt)];
    const res = makeSearchMove(ctx, mv, p);
    playedPlies.push(p);
    checkParity();
    if (res.terminalWinner >= 0 || res.terminalDraw) break;
  }
  for (let i = playedPlies.length - 1; i >= 0; i--) {
    unmakeSearchMove(ctx, playedPlies[i]);
    checkParity();
  }
  return { maxDiff, samples };
}

/**
 * 根节点浅层多分支 Expectimax（Chance Node）：
 * 仅依据公开暗子池 rootPool.counts，把暗子翻开后的可能身份聚为「己方大子 / 己方小兵仕相 / 敌方未即死卧底」
 * 三大概率分支，分别替换占位明兵并展开浅层搜索，按胜率加权融合即死/必胜概率。
 */
function evaluateRootDarkFlipExpectimax(
  ctx: SearchContext,
  mv: number,
  depth: number,
  qMaxDepth: number,
  movedCode: number,
  capturedCode: number,
  repCheckWarnPenalty: number,
  moveIndex = 0
): number {
  const toSq = moveTo(mv);
  const board = ctx.board;
  const enemy = ctx.turn;
  const mover = 1 - enemy;
  const pool = ctx.rootPool;
  const total = pool.total;
  const ownOff = mover * 7;
  const enemyOff = enemy * 7;
  const pval = ctx.pieceVal;
  const hkVal = ctx.hiddenKingPoolVal;

  const placeholderCode = board[toSq];
  const savedHashLo = ctx.hashLo;
  const savedHashHi = ctx.hashHi;
  const savedAccPly = ctx.nnueAccPly;
  const branchDepth = Math.max(1, depth - 2);
  const branchQDepth = Math.min(qMaxDepth, depth <= 2 ? 2 : 3);
  const savedExtLimit = ctx.extLimit;
  ctx.extLimit = Math.min(MAX_PLY - 6, branchDepth + (depth <= 2 ? 2 : 4));

  // ============================================================================
  // 阵营分洗专属多分支 Expectimax：
  // 0 卧底叛变，将算力精准分配给「己方车 / 炮马 / 仕相兵 / 己将真实动态落宫」分支，
  // 并采用严格非将物质守恒修正 (nonKingAvg - pval[repPt])，存活与被吃两类结局均精确无偏！
  // ============================================================================
  if (ctx.isFaction) {
    const ownTotal = mover === SIDE_RED ? pool.redCount : pool.blackCount;
    const enemyTotal = enemy === SIDE_RED ? pool.redCount : pool.blackCount;
    const scale = ownTotal > 0 ? 1 / ownTotal : 0;

    let pCapWin = 0;
    if (isDark(capturedCode) && enemyTotal > 0 && pool.counts[enemyOff] > 0) {
      pCapWin = Math.min(1, pool.counts[enemyOff] / enemyTotal);
    }
    const survCap = Math.max(0, 1 - pCapWin);

    const ownNonKingCnt = mover === SIDE_RED ? pool.redNonKingCount : pool.blackNonKingCount;
    const ownNonKingAvg =
      ownNonKingCnt > 0
        ? (mover === SIDE_RED ? pool.redNonKingValueSum : pool.blackNonKingValueSum) / ownNonKingCnt
        : 0;

    const enemyKingSq = enemy === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
    const toAttackedByEnemy = isSquareAttacked(ctx, toSq, enemy);

    const runNonKingBranch = (repPt: number, bDepth = branchDepth): number => {
      const repCode = revealedCode(mover, repPt);
      // 严格池守恒修正：真实剩余暗池应减少 pval[repPt] 而非 ownNonKingAvg
      const poolCorrection = Math.round(ownNonKingAvg - pval[repPt]);
      board[toSq] = repCode;
      const oldZ = placeholderCode * BOARD_SIZE + toSq;
      const newZ = repCode * BOARD_SIZE + toSq;
      ctx.hashLo = (savedHashLo ^ ZOBRIST_PIECE_LO[oldZ] ^ ZOBRIST_PIECE_LO[newZ]) >>> 0;
      ctx.hashHi = (savedHashHi ^ ZOBRIST_PIECE_HI[oldZ] ^ ZOBRIST_PIECE_HI[newZ]) >>> 0;
      pushNnueAccReplaceSquare(ctx, toSq, placeholderCode, repCode);

      const rawSc = -search(ctx, bDepth, -INF, INF, 1, true, branchQDepth, mv);

      board[toSq] = placeholderCode;
      ctx.hashLo = savedHashLo;
      ctx.hashHi = savedHashHi;
      ctx.nnueAccPly = savedAccPly;
      if (Math.abs(rawSc) >= MATE_THRESHOLD) {
        return rawSc;
      }
      return rawSc + poolCorrection + repCheckWarnPenalty;
    };

    let wTotal = pCapWin;
    let hasNonMateBranch = pCapWin > 0;
    let bestMateBranch = -MATE_SCORE;

    const accumFactionBranch = (weight: number, sc: number): void => {
      if (sc > -MATE_THRESHOLD) {
        hasNonMateBranch = true;
      } else if (sc > bestMateBranch) {
        bestMateBranch = sc;
      }
      wTotal += weight * scoreToWinProb(sc);
    };

    // 分支 1：己方车（高价值核心主力，单独展开捕捉将杀/捉子战术）
    const cChariot = pool.counts[ownOff + PT_CHARIOT - 1];
    if (cChariot > 0 && survCap > 0) {
      const sc = runNonKingBranch(PT_CHARIOT);
      if (ctx.aborted) return 0;
      accumFactionBranch(survCap * (cChariot * scale), sc);
    }

    // 分支 2：己方炮 / 马（仅对前 4 强候选在深层分拆，兼顾战术精度与深层节点预算）
    const cCannon = pool.counts[ownOff + PT_CANNON - 1];
    const cHorse = pool.counts[ownOff + PT_HORSE - 1];
    if (cCannon + cHorse > 0 && survCap > 0) {
      const splitMid = cCannon > 0 && cHorse > 0 && moveIndex < 4 && depth >= 5;
      if (splitMid) {
        const scCan = runNonKingBranch(PT_CANNON);
        if (ctx.aborted) return 0;
        accumFactionBranch(survCap * (cCannon * scale), scCan);
        const scHor = runNonKingBranch(PT_HORSE);
        if (ctx.aborted) return 0;
        accumFactionBranch(survCap * (cHorse * scale), scHor);
      } else {
        const repPt = cCannon >= cHorse ? PT_CANNON : PT_HORSE;
        const sc = runNonKingBranch(repPt);
        if (ctx.aborted) return 0;
        accumFactionBranch(survCap * ((cCannon + cHorse) * scale), sc);
      }
    }

    // 分支 3：己方小兵仕相
    const cAdvEle =
      pool.counts[ownOff + PT_ADVISOR - 1] + pool.counts[ownOff + PT_ELEPHANT - 1];
    const cSol = pool.counts[ownOff + PT_SOLDIER - 1];
    if (cAdvEle + cSol > 0 && survCap > 0) {
      const repPt = cAdvEle >= cSol ? PT_ADVISOR : PT_SOLDIER;
      const sc = runNonKingBranch(repPt);
      if (ctx.aborted) return 0;
      accumFactionBranch(survCap * ((cAdvEle + cSol) * scale), sc);
    }

    // 分支 4：己方暗将（真实落地生成 3×3 动态九宫，精准检测落宫即杀与盲狙风险清零收益！）
    const cOwnK = pool.counts[ownOff];
    if (cOwnK > 0 && survCap > 0) {
      let ownKInstantLose = toAttackedByEnemy;
      if (!ownKInstantLose && enemyKingSq >= 0) {
        ownKInstantLose = wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, enemyKingSq);
      }
      if (!ownKInstantLose) {
        const kingCode = revealedCode(mover, PT_KING);
        const savedOwnKingSq = mover === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
        const savedOwnPalace = ctx.palaces[mover];
        const savedOwnKingCount = pool.counts[ownOff];
        const newPalace = computeDynamicPalaceBoundsFromSq(toSq);

        board[toSq] = kingCode;
        if (mover === SIDE_RED) ctx.redKingSq = toSq;
        else ctx.blackKingSq = toSq;
        ctx.palaces[mover] = newPalace;
        pool.counts[ownOff] = 0;

        const oldZ = placeholderCode * BOARD_SIZE + toSq;
        const newZ = kingCode * BOARD_SIZE + toSq;
        const palZIdx = palaceZobristIndex(mover, newPalace);
        ctx.hashLo = (savedHashLo ^ ZOBRIST_PIECE_LO[oldZ] ^ ZOBRIST_PIECE_LO[newZ] ^ ZOBRIST_PALACE_LO[palZIdx]) >>> 0;
        ctx.hashHi = (savedHashHi ^ ZOBRIST_PIECE_HI[oldZ] ^ ZOBRIST_PIECE_HI[newZ] ^ ZOBRIST_PALACE_HI[palZIdx]) >>> 0;
        if (ctx.nnueNet) {
          refreshNnueAccAtPly(ctx, ctx.nnueAccPly + 1);
          ctx.nnueAccPly++;
        }

        const kingDepth = ownTotal >= 10 ? 1 : branchDepth;
        const rawKingSc = -search(ctx, kingDepth, -INF, INF, 1, true, branchQDepth, mv);
        const kingSc = Math.abs(rawKingSc) >= MATE_THRESHOLD ? rawKingSc : rawKingSc + repCheckWarnPenalty;

        board[toSq] = placeholderCode;
        if (mover === SIDE_RED) ctx.redKingSq = savedOwnKingSq;
        else ctx.blackKingSq = savedOwnKingSq;
        ctx.palaces[mover] = savedOwnPalace;
        pool.counts[ownOff] = savedOwnKingCount;
        ctx.hashLo = savedHashLo;
        ctx.hashHi = savedHashHi;
        ctx.nnueAccPly = savedAccPly;

        if (ctx.aborted) return 0;
        accumFactionBranch(survCap * (cOwnK * scale), kingSc);
      }
      // 若 ownKInstantLose === true，则该分支胜率为 0（即死）
    }

    void movedCode;
    ctx.extLimit = savedExtLimit;
    if (!hasNonMateBranch) {
      return bestMateBranch > -MATE_SCORE ? bestMateBranch : -(MATE_SCORE - 1);
    }
    return Math.round(winProbToScore(wTotal));
  }

  // ============================================================================
  // 全盘混洗高精度多分支 Expectimax（6 细分支）：
  // 1) 己方车（独立展开，避免马/炮假冒车挡杀！）
  // 2) 己方炮 / 马（深层前列分拆，精准区分炮架与马腿战术）
  // 3) 己方仕相兵
  // 4) 己方暗将（真实生成 3×3 动态九宫并检查落宫安全！）
  // 5) 敌方卧底大子（车/炮/马，真实暴露翻出敌车/敌炮反手捉双或将杀的毁灭风险！）
  // 6) 敌方卧底小兵仕相（含未直接照面的敌将）
  // ============================================================================
  const scale = total > 0 ? 1 / total : 0;

  let pCapWin = 0;
  let pCapLose = 0;
  let capMatDelta = 0;
  if (isDark(capturedCode)) {
    pCapWin = Math.min(1, pool.counts[enemyOff] * scale);
    pCapLose = Math.min(1, pool.counts[ownOff] * scale);
    const nonKingDenom = Math.max(1, total - pool.counts[ownOff] - pool.counts[enemyOff]);
    const ownNonKingSum =
      pool.counts[ownOff] > 0
        ? mover === SIDE_RED
          ? pool.redValueSum - hkVal
          : pool.blackValueSum - hkVal
        : mover === SIDE_RED
          ? pool.redValueSum
          : pool.blackValueSum;
    const enemyNonKingSum =
      pool.counts[enemyOff] > 0
        ? enemy === SIDE_RED
          ? pool.redValueSum - hkVal
          : pool.blackValueSum - hkVal
        : enemy === SIDE_RED
          ? pool.redValueSum
          : pool.blackValueSum;
    const slotSwing = apparentSideOf(capturedCode) === enemy ? 8 : -8;
    capMatDelta = Math.round(((enemyNonKingSum - ownNonKingSum) / nonKingDenom) * 0.55 + slotSwing);
  }

  const survCap = Math.max(0, 1 - pCapWin - pCapLose);
  const ownKingSq = mover === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
  const enemyKingSq = enemy === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
  const toAttackedByEnemy = isSquareAttacked(ctx, toSq, enemy);
  const toDefendedByOwn = isSquareAttacked(ctx, toSq, mover);

  const runBranch = (repCode: number, matAdj: number, bDepth = branchDepth): number => {
    board[toSq] = repCode;
    const oldZ = placeholderCode * BOARD_SIZE + toSq;
    const newZ = repCode * BOARD_SIZE + toSq;
    ctx.hashLo = (savedHashLo ^ ZOBRIST_PIECE_LO[oldZ] ^ ZOBRIST_PIECE_LO[newZ]) >>> 0;
    ctx.hashHi = (savedHashHi ^ ZOBRIST_PIECE_HI[oldZ] ^ ZOBRIST_PIECE_HI[newZ]) >>> 0;
    pushNnueAccReplaceSquare(ctx, toSq, placeholderCode, repCode);

    const rawSc = -search(ctx, bDepth, -INF, INF, 1, true, branchQDepth, mv);

    board[toSq] = placeholderCode;
    ctx.hashLo = savedHashLo;
    ctx.hashHi = savedHashHi;
    ctx.nnueAccPly = savedAccPly;
    if (Math.abs(rawSc) >= MATE_THRESHOLD) {
      return rawSc;
    }
    return rawSc + matAdj + capMatDelta + repCheckWarnPenalty;
  };

  let wTotal = pCapWin;
  let hasNonMateBranch = pCapWin > 0;
  let bestMateBranch = -MATE_SCORE;

  const accumMixedBranch = (weight: number, sc: number): void => {
    if (sc > -MATE_THRESHOLD) {
      hasNonMateBranch = true;
    } else if (sc > bestMateBranch) {
      bestMateBranch = sc;
    }
    wTotal += weight * scoreToWinProb(sc);
  };

  // 浅层 depth<=2 使用精简 4 分支（己大子/己小子/敌大子/敌小子）保证中低算力预算极速完成；
  // 深层 depth>=3 展开全 6 细分支（独立己车、炮/马、己将动态建宫、敌车/炮/马、敌小子）。
  const shallowMixed = depth <= 2;

  if (shallowMixed) {
    let ownMajCnt = 0;
    let ownMajVal = 0;
    for (const pt of [PT_CHARIOT, PT_CANNON, PT_HORSE]) {
      const c = pool.counts[ownOff + pt - 1];
      if (c > 0) {
        ownMajCnt += c;
        ownMajVal += c * pval[pt];
      }
    }
    if (ownMajCnt > 0 && survCap > 0) {
      const avgVal = ownMajVal / ownMajCnt;
      const cCh = pool.counts[ownOff + PT_CHARIOT - 1];
      const cCa = pool.counts[ownOff + PT_CANNON - 1];
      const cHo = pool.counts[ownOff + PT_HORSE - 1];
      const repPt = cCh > 0 && avgVal >= 700 ? PT_CHARIOT : cCa >= cHo ? PT_CANNON : PT_HORSE;
      const sc = runBranch(revealedCode(mover, repPt), Math.round(avgVal - pval[repPt]));
      if (ctx.aborted) {
        ctx.extLimit = savedExtLimit;
        return 0;
      }
      accumMixedBranch(survCap * (ownMajCnt * scale), sc);
    }

    let ownMinCnt = 0;
    let ownMinVal = 0;
    const cOwnK = pool.counts[ownOff];
    if (cOwnK > 0) {
      let ownKInstantLose = toAttackedByEnemy;
      if (!ownKInstantLose && enemyKingSq >= 0) {
        ownKInstantLose = wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, enemyKingSq);
      }
      if (!ownKInstantLose) {
        const tr = (toSq / 9) | 0;
        const ownHomeDist = mover === SIDE_RED ? 9 - tr : tr;
        ownMinCnt += cOwnK;
        ownMinVal += cOwnK * (hkVal + 46 - ownHomeDist * 20);
      }
    }
    for (const pt of [PT_ADVISOR, PT_ELEPHANT, PT_SOLDIER]) {
      const c = pool.counts[ownOff + pt - 1];
      if (c > 0) {
        ownMinCnt += c;
        ownMinVal += c * pval[pt];
      }
    }
    if (ownMinCnt > 0 && survCap > 0) {
      const avgVal = ownMinVal / ownMinCnt;
      const cAdvEle =
        pool.counts[ownOff + PT_ADVISOR - 1] + pool.counts[ownOff + PT_ELEPHANT - 1];
      const repPt = cAdvEle >= pool.counts[ownOff + PT_SOLDIER - 1] ? PT_ADVISOR : PT_SOLDIER;
      const sc = runBranch(revealedCode(mover, repPt), Math.round(avgVal - pval[repPt]));
      if (ctx.aborted) {
        ctx.extLimit = savedExtLimit;
        return 0;
      }
      accumMixedBranch(survCap * (ownMinCnt * scale), sc);
    }
  } else {
    // 分支 1：己方车（单独展开，杜绝马/炮冒充车挡杀！）
    const cOwnChariot = pool.counts[ownOff + PT_CHARIOT - 1];
    if (cOwnChariot > 0 && survCap > 0) {
      const sc = runBranch(revealedCode(mover, PT_CHARIOT), 0);
      if (ctx.aborted) {
        ctx.extLimit = savedExtLimit;
        return 0;
      }
      accumMixedBranch(survCap * (cOwnChariot * scale), sc);
    }

    // 分支 2：己方炮 / 马
    const cOwnCannon = pool.counts[ownOff + PT_CANNON - 1];
    const cOwnHorse = pool.counts[ownOff + PT_HORSE - 1];
    if (cOwnCannon + cOwnHorse > 0 && survCap > 0) {
      const splitMid = cOwnCannon > 0 && cOwnHorse > 0 && moveIndex < 4 && depth >= 4;
      if (splitMid) {
        const scCan = runBranch(revealedCode(mover, PT_CANNON), 0);
        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * (cOwnCannon * scale), scCan);
        const scHor = runBranch(revealedCode(mover, PT_HORSE), 0);
        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * (cOwnHorse * scale), scHor);
      } else {
        const repPt = cOwnCannon >= cOwnHorse ? PT_CANNON : PT_HORSE;
        const avgVal = (cOwnCannon * pval[PT_CANNON] + cOwnHorse * pval[PT_HORSE]) / (cOwnCannon + cOwnHorse);
        const sc = runBranch(revealedCode(mover, repPt), Math.round(avgVal - pval[repPt]));
        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * ((cOwnCannon + cOwnHorse) * scale), sc);
      }
    }

    // 分支 3：己方小兵仕相
    let ownMinCnt = 0;
    let ownMinVal = 0;
    for (const pt of [PT_ADVISOR, PT_ELEPHANT, PT_SOLDIER]) {
      const c = pool.counts[ownOff + pt - 1];
      if (c > 0) {
        ownMinCnt += c;
        ownMinVal += c * pval[pt];
      }
    }
    if (ownMinCnt > 0 && survCap > 0) {
      const avgVal = ownMinVal / ownMinCnt;
      const cAdvEle =
        pool.counts[ownOff + PT_ADVISOR - 1] + pool.counts[ownOff + PT_ELEPHANT - 1];
      const repPt = cAdvEle >= pool.counts[ownOff + PT_SOLDIER - 1] ? PT_ADVISOR : PT_SOLDIER;
      const sc = runBranch(revealedCode(mover, repPt), Math.round(avgVal - pval[repPt]));
      if (ctx.aborted) {
        ctx.extLimit = savedExtLimit;
        return 0;
      }
      accumMixedBranch(survCap * (ownMinCnt * scale), sc);
    }

    // 分支 4：己方暗将（真实生成 3×3 动态九宫，精准检测落入敌阵即被围杀的风险！）
    const cOwnK = pool.counts[ownOff];
    if (cOwnK > 0 && survCap > 0) {
      let ownKInstantLose = toAttackedByEnemy;
      if (!ownKInstantLose && enemyKingSq >= 0) {
        ownKInstantLose = wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, enemyKingSq);
      }
      if (!ownKInstantLose) {
        const kingCode = revealedCode(mover, PT_KING);
        const savedOwnKingSq = mover === SIDE_RED ? ctx.redKingSq : ctx.blackKingSq;
        const savedOwnPalace = ctx.palaces[mover];
        const savedOwnKingCount = pool.counts[ownOff];
        const newPalace = computeDynamicPalaceBoundsFromSq(toSq);

        board[toSq] = kingCode;
        if (mover === SIDE_RED) ctx.redKingSq = toSq;
        else ctx.blackKingSq = toSq;
        ctx.palaces[mover] = newPalace;
        pool.counts[ownOff] = 0;

        const oldZ = placeholderCode * BOARD_SIZE + toSq;
        const newZ = kingCode * BOARD_SIZE + toSq;
        const palZIdx = palaceZobristIndex(mover, newPalace);
        ctx.hashLo = (savedHashLo ^ ZOBRIST_PIECE_LO[oldZ] ^ ZOBRIST_PIECE_LO[newZ] ^ ZOBRIST_PALACE_LO[palZIdx]) >>> 0;
        ctx.hashHi = (savedHashHi ^ ZOBRIST_PIECE_HI[oldZ] ^ ZOBRIST_PIECE_HI[newZ] ^ ZOBRIST_PALACE_HI[palZIdx]) >>> 0;
        if (ctx.nnueNet) {
          refreshNnueAccAtPly(ctx, ctx.nnueAccPly + 1);
          ctx.nnueAccPly++;
        }

        const kingDepth = total >= 16 ? 1 : branchDepth;
        const rawKingSc = -search(ctx, kingDepth, -INF, INF, 1, true, branchQDepth, mv);
        const kingSc =
          Math.abs(rawKingSc) >= MATE_THRESHOLD
            ? rawKingSc
            : rawKingSc + capMatDelta + repCheckWarnPenalty;

        board[toSq] = placeholderCode;
        if (mover === SIDE_RED) ctx.redKingSq = savedOwnKingSq;
        else ctx.blackKingSq = savedOwnKingSq;
        ctx.palaces[mover] = savedOwnPalace;
        pool.counts[ownOff] = savedOwnKingCount;
        ctx.hashLo = savedHashLo;
        ctx.hashHi = savedHashHi;
        ctx.nnueAccPly = savedAccPly;

        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * (cOwnK * scale), kingSc);
      }
    }
  }

  if (shallowMixed) {
    // 浅层 depth<=2 合并敌方卧底为单一代表分支，保证中低难度（medium 24k 节点）稳健完成 depth>=2
    let enCnt = 0;
    let enVal = 0;
    const cEnK = pool.counts[enemyOff];
    if (cEnK > 0) {
      const enKInstantLose =
        ownKingSq >= 0 && wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, ownKingSq);
      if (!enKInstantLose) {
        enCnt += cEnK;
        enVal += cEnK * (hkVal + (toDefendedByOwn && !toAttackedByEnemy ? 95 : 0));
      }
    }
    for (let pt = PT_ADVISOR; pt <= PT_SOLDIER; pt++) {
      const c = pool.counts[enemyOff + pt - 1];
      if (c <= 0) continue;
      if (ownKingSq >= 0 && wouldFlippedEnemyPieceAttackKing(board, toSq, pt, enemy, ownKingSq)) {
        continue;
      }
      enCnt += c;
      enVal += c * pval[pt];
    }
    if (enCnt > 0 && survCap > 0) {
      const avgVal = enVal / enCnt;
      const candidates =
        avgVal >= 380
          ? [PT_HORSE, PT_ADVISOR, PT_SOLDIER, PT_ELEPHANT]
          : avgVal >= 220
            ? [PT_ADVISOR, PT_SOLDIER, PT_ELEPHANT]
            : [PT_SOLDIER, PT_ADVISOR, PT_ELEPHANT];
      for (const pt of candidates) {
        if (ownKingSq < 0 || !wouldFlippedEnemyPieceAttackKing(board, toSq, pt, enemy, ownKingSq)) {
          const sc = runBranch(revealedCode(enemy, pt), -Math.round(avgVal - pval[pt]));
          if (ctx.aborted) {
            ctx.extLimit = savedExtLimit;
            return 0;
          }
          accumMixedBranch(survCap * (enCnt * scale), sc);
          break;
        }
      }
    }
  } else {
    // 分支 5：未直接照将的敌方卧底大子（车/炮/马，真实暴露翻出敌车/敌炮的战术灾难！）
    let enMajCnt = 0;
    let enMajVal = 0;
    let enChariotSafe = 0;
    let enCannonSafe = 0;
    let enHorseSafe = 0;
    for (const pt of [PT_CHARIOT, PT_CANNON, PT_HORSE]) {
      const c = pool.counts[enemyOff + pt - 1];
      if (c <= 0) continue;
      if (ownKingSq >= 0 && wouldFlippedEnemyPieceAttackKing(board, toSq, pt, enemy, ownKingSq)) {
        continue; // 反水直接照将即死，贡献胜率 0
      }
      enMajCnt += c;
      enMajVal += c * pval[pt];
      if (pt === PT_CHARIOT) enChariotSafe = c;
      else if (pt === PT_CANNON) enCannonSafe = c;
      else enHorseSafe = c;
    }
    if (enMajCnt > 0 && survCap > 0) {
      const splitEnChariot =
        enChariotSafe > 0 && enCannonSafe + enHorseSafe > 0 && moveIndex < 4 && depth >= 4;
      if (splitEnChariot) {
        const scR = runBranch(revealedCode(enemy, PT_CHARIOT), 0);
        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * (enChariotSafe * scale), scR);

        const restCnt = enCannonSafe + enHorseSafe;
        const restAvg = (enCannonSafe * pval[PT_CANNON] + enHorseSafe * pval[PT_HORSE]) / restCnt;
        const repPt = enCannonSafe >= enHorseSafe ? PT_CANNON : PT_HORSE;
        const scCH = runBranch(revealedCode(enemy, repPt), -Math.round(restAvg - pval[repPt]));
        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * (restCnt * scale), scCH);
      } else {
        const avgVal = enMajVal / enMajCnt;
        const repPt =
          enChariotSafe > 0 && avgVal >= 650
            ? PT_CHARIOT
            : enCannonSafe >= enHorseSafe && enCannonSafe > 0
              ? PT_CANNON
              : enHorseSafe > 0
                ? PT_HORSE
                : PT_CHARIOT;
        const sc = runBranch(revealedCode(enemy, repPt), -Math.round(avgVal - pval[repPt]));
        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * (enMajCnt * scale), sc);
      }
    }

    // 分支 6：未直接照将的敌方卧底小兵仕相 + 非照面敌将
    let enMinCnt = 0;
    let enMinVal = 0;
    const cEnK = pool.counts[enemyOff];
    if (cEnK > 0) {
      const enKInstantLose =
        ownKingSq >= 0 && wouldFlippedEnemyPieceAttackKing(board, toSq, PT_KING, enemy, ownKingSq);
      if (!enKInstantLose) {
        enMinCnt += cEnK;
        enMinVal += cEnK * (hkVal + (toDefendedByOwn && !toAttackedByEnemy ? 95 : 0));
      }
    }
    let enAdvSafe = 0;
    let enEleSafe = 0;
    let enSolSafe = 0;
    for (const pt of [PT_ADVISOR, PT_ELEPHANT, PT_SOLDIER]) {
      const c = pool.counts[enemyOff + pt - 1];
      if (c <= 0) continue;
      if (ownKingSq >= 0 && wouldFlippedEnemyPieceAttackKing(board, toSq, pt, enemy, ownKingSq)) {
        continue;
      }
      enMinCnt += c;
      enMinVal += c * pval[pt];
      if (pt === PT_ADVISOR) enAdvSafe = c;
      else if (pt === PT_ELEPHANT) enEleSafe = c;
      else enSolSafe = c;
    }
    if (enMinCnt > 0 && survCap > 0) {
      const avgVal = enMinVal / enMinCnt;
      const repPt =
        enAdvSafe + enEleSafe >= enSolSafe
          ? enAdvSafe > 0
            ? PT_ADVISOR
            : enEleSafe > 0
              ? PT_ELEPHANT
              : PT_SOLDIER
          : enSolSafe > 0
            ? PT_SOLDIER
            : enAdvSafe > 0
              ? PT_ADVISOR
              : PT_ELEPHANT;
      if (ownKingSq < 0 || !wouldFlippedEnemyPieceAttackKing(board, toSq, repPt, enemy, ownKingSq)) {
        const sc = runBranch(revealedCode(enemy, repPt), -Math.round(avgVal - pval[repPt]));
        if (ctx.aborted) {
          ctx.extLimit = savedExtLimit;
          return 0;
        }
        accumMixedBranch(survCap * (enMinCnt * scale), sc);
      } else {
        // 兜底寻找未照将的小子代表
        for (const pt of [PT_SOLDIER, PT_ADVISOR, PT_ELEPHANT]) {
          if (!wouldFlippedEnemyPieceAttackKing(board, toSq, pt, enemy, ownKingSq)) {
            const sc = runBranch(revealedCode(enemy, pt), -Math.round(avgVal - pval[pt]));
            if (ctx.aborted) {
              ctx.extLimit = savedExtLimit;
              return 0;
            }
            accumMixedBranch(survCap * (enMinCnt * scale), sc);
            break;
          }
        }
      }
    }
  }

  void movedCode;
  ctx.extLimit = savedExtLimit;
  if (!hasNonMateBranch) {
    return bestMateBranch > -MATE_SCORE ? bestMateBranch : -(MATE_SCORE - 1);
  }
  return Math.round(winProbToScore(wTotal));
}

/**
 * 内部辅助：导出用于单元测试的合法走法列表（验证高速引擎与 rules.ts 100% 规则一致）
 */
export function getEngineLegalMovesForTest(state: GameState): AiMove[] {
  if (state.winner || state.draw) return [];
  const ctx = buildSearchContext(state);
  const count = generateLegalMoves(ctx, ctx.turn, 0, false);
  const out: AiMove[] = [];
  for (let i = 0; i < count; i++) {
    const mv = ctx.moveBuf[i];
    out.push({ from: sqToCoord(moveFrom(mv)), to: sqToCoord(moveTo(mv)) });
  }
  return out;
}

/**
 * 带搜索统计的 AI 决策主入口（可供 Worker、基准测试和调试面板使用）。
 */
export function chooseAiMoveWithStats(
  state: GameState,
  difficulty: AiDifficulty,
  rng: () => number = Math.random
): AiSearchResult {
  const variant = getGameVariant(state);
  const usedNnue = getActiveNnue(variant) !== null;
  const startMs = performance.now();

  if (state.winner || state.draw) {
    return { move: null, depth: 0, nodes: 0, score: 0, elapsedMs: 0, usedNnue };
  }

  const ctx = buildSearchContext(state);
  const side = ctx.turn;
  const enemy = 1 - side;
  const rootCount = generateLegalMoves(ctx, side, 0, false);

  if (rootCount === 0) {
    return { move: null, depth: 0, nodes: 0, score: -MATE_SCORE, elapsedMs: 0, usedNnue };
  }

  const enemyKingCode = revealedCode(enemy, PT_KING);

  // 第一优先级：直接吃掉对方已翻出的明将（含飞将），任何难度立刻执行
  for (let i = 0; i < rootCount; i++) {
    const mv = ctx.moveBuf[i];
    if (ctx.board[moveTo(mv)] === enemyKingCode) {
      return {
        move: { from: sqToCoord(moveFrom(mv)), to: sqToCoord(moveTo(mv)) },
        depth: 1,
        nodes: 1,
        score: MATE_SCORE,
        elapsedMs: performance.now() - startMs,
        usedNnue,
      };
    }
  }

  // 第二优先级：公平算牌必胜（对应暗子池仅剩 1 枚且正是敌方暗将 -> 吃掉必赢）
  const enemyDarkPoolTotal = ctx.isFaction
    ? enemy === SIDE_RED
      ? ctx.rootPool.redCount
      : ctx.rootPool.blackCount
    : ctx.rootPool.total;
  if (enemyDarkPoolTotal === 1 && ctx.rootPool.counts[enemy * 7] === 1) {
    for (let i = 0; i < rootCount; i++) {
      const mv = ctx.moveBuf[i];
      const targetCode = ctx.board[moveTo(mv)];
      if (isDark(targetCode) && (!ctx.isFaction || apparentSideOf(targetCode) === enemy)) {
        return {
          move: { from: sqToCoord(moveFrom(mv)), to: sqToCoord(moveTo(mv)) },
          depth: 1,
          nodes: 1,
          score: MATE_SCORE,
          elapsedMs: performance.now() - startMs,
          usedNnue,
        };
      }
    }
  }

  // 仅有一手唯一合法走法（例如唯一应将步），直接瞬时落子
  if (rootCount === 1) {
    const mv = ctx.moveBuf[0];
    return {
      move: { from: sqToCoord(moveFrom(mv)), to: sqToCoord(moveTo(mv)) },
      depth: 1,
      nodes: 1,
      score: evaluatePosition(ctx),
      elapsedMs: performance.now() - startMs,
      usedNnue,
    };
  }

  const cfg = DIFFICULTY_CONFIG[difficulty] ?? DIFFICULTY_CONFIG.medium;
  bumpTtGeneration();

  // 根据当前静态优劣势与剩余暗子数动态设置和棋藐视因子（contempt）：
  // - 优势或盘面仍有大量暗子（可战空间充足）时主动避和；
  // - 仅在大劣时将和棋视为中性 0 分（绝不设正值以免放弃翻盘走法）。
  const staticEval = evaluatePosition(ctx);
  if (staticEval > 120) {
    ctx.contempt = -100;
  } else if (staticEval < -380) {
    ctx.contempt = 0;
  } else if (ctx.hiddenTotal >= 12) {
    ctx.contempt = -100;
  } else if (ctx.hiddenTotal >= 6) {
    ctx.contempt = -50;
  } else {
    ctx.contempt = -15;
  }
  ctx.maxNodes = cfg.maxNodes;

  // 根节点规则级硬兜底：直接调用公开信息的 getRuleWarning 精确识别立刻触发己方长将/一将一捉判负的走法，
  // 确保任意难度、任意深度预算下都绝不走出自杀式违规重复步。
  const rootWarning = getRuleWarning(state);
  const rootPerpetualLossMoves = new Set<number>();
  if (rootWarning?.urgency === 'imminent') {
    const opponentSide = oppositeSide(state.turn);
    for (const tm of rootWarning.triggerMoves) {
      if (tm.kind === 'lose_perpetual_check' && tm.winner === opponentSide) {
        rootPerpetualLossMoves.add(
          encodeMove(tm.from.row * 9 + tm.from.col, tm.to.row * 9 + tm.to.col)
        );
      }
    }
  }

  // 保存根节点合法走法数组与每步最新估值（用于迭代加深排序与最终带噪选择）
  const rootMoves = new Int32Array(rootCount);
  const rootScores = new Int32Array(rootCount);
  for (let i = 0; i < rootCount; i++) {
    rootMoves[i] = ctx.moveBuf[i];
    rootScores[i] = -INF;
  }

  // 初始根节点排序
  scoreMoves(ctx, 0, rootCount, 0, 0);
  for (let i = 0; i < rootCount; i++) {
    rootMoves[i] = pickBestMove(ctx, 0, i, rootCount);
  }

  let completedDepth = 0;
  let bestMoveOverall = rootMoves[0];
  let bestScoreOverall = -INF;
  let prevBestMove = 0;
  let prevBestScore = 0;
  let bestMoveStability = 0;

  // 迭代加深 (Iterative Deepening) + 渴望窗口 (Aspiration Windows)
  const rootMargin = Math.max(cfg.noiseRange, cfg.blunderMargin);
  const needMultiMoveExact = rootMargin > 0;

  for (let depth = 1; depth <= cfg.maxDepth; depth++) {
    ctx.extLimit = Math.min(MAX_PLY - 6, depth + (depth <= 2 ? 3 : 5));
    let alpha = -INF;
    let beta = INF;
    let aspDelta = 80;

    if (!needMultiMoveExact && depth >= 4 && Math.abs(bestScoreOverall) < MATE_THRESHOLD) {
      alpha = bestScoreOverall - aspDelta;
      beta = bestScoreOverall + aspDelta;
    }

    const iterScores = new Int32Array(rootCount);
    let iterBestMove = rootMoves[0];
    let iterBestScore = -INF;
    let iterCompleted = false;

    while (true) {
      let curAlpha = alpha;
      iterBestScore = -INF;
      iterBestMove = rootMoves[0];
      let fullPassDone = true;

      for (let i = 0; i < rootCount; i++) {
        const mv = rootMoves[i];
        const movedCode = ctx.board[moveFrom(mv)];
        const capturedCode = ctx.board[moveTo(mv)];
        const res = makeSearchMove(ctx, mv, 0);

        let score: number;
        let failedLow = false;
        if (rootPerpetualLossMoves.has(mv)) {
          score = -(MATE_SCORE - 1);
        } else if (res.terminalWinner >= 0) {
          score = res.terminalWinner === side ? MATE_SCORE - 1 : -(MATE_SCORE - 1);
        } else if (res.terminalDraw) {
          score = ctx.contempt;
        } else {
          // 检测明子走出直接绝杀/困毙（敌方无任何合法走法）
          const enemyLegalCount =
            isRevealed(ctx.undoStack[0].movedCode) && depth === 1
              ? generateLegalMoves(ctx, enemy, MAX_MOVES, false)
              : -1;
          const delta = res.risk.expectedDelta + res.repCheckWarnPenalty;
          const pWin = res.risk.pWin;
          const pLose = res.risk.pLose;
          const riskMass = pWin + pLose;
          const hasRisk = riskMass > 0;

          const flipPoolCount = ctx.isFaction
            ? side === SIDE_RED
              ? ctx.rootPool.redCount
              : ctx.rootPool.blackCount
            : ctx.rootPool.total;
          const canExpectimax =
            isDark(movedCode) &&
            depth >= 2 &&
            (ctx.isFaction ? flipPoolCount >= 1 : flipPoolCount >= 2) &&
            !(depth >= 4 && curAlpha >= MATE_THRESHOLD - 100);
          // 深层选择性 Expectimax（全盘混洗与阵营分洗统一启用）：
          // 前 6 强候选（或浅层 depth<=3）直接精算多分支 Expectimax；
          // 靠后候选先用极速 PVS 零窗口试探，若超出阈值再自动升级为全量 Expectimax，显著提升平均搜索深度！
          const runExpectimaxDirectly =
            canExpectimax && (depth <= 3 || i < 6 || needMultiMoveExact);
          if (enemyLegalCount === 0) {
            score = MATE_SCORE - 2;
          } else if (runExpectimaxDirectly) {
            score = evaluateRootDarkFlipExpectimax(
              ctx,
              mv,
              depth,
              cfg.qMaxDepth,
              movedCode,
              capturedCode,
              res.repCheckWarnPenalty,
              i
            );
          } else if (needMultiMoveExact) {
            // 带扰动难度：以 (iterBestScore - rootMargin - 20) 为窗口下界，确保候选集内所有走法均获精确评分，
            // 同时严厉剪掉大漏勺（绝不会把送将/被杀着当成同分候选！）
            const floorAlpha =
              i === 0 || iterBestScore <= -MATE_THRESHOLD
                ? -INF
                : Math.max(-INF, iterBestScore - rootMargin - 24);
            const cAlpha = computeRiskChildAlpha(beta, delta, pWin, pLose);
            const cBeta = computeRiskChildBeta(floorAlpha, delta, pWin, pLose);
            if (hasRisk && cAlpha >= cBeta) {
              score =
                cAlpha >= INF
                  ? combineRiskAdjustedScore(-4000, pWin, pLose)
                  : combineRiskAdjustedScore(4000, pWin, pLose);
            } else {
              const raw = -search(ctx, depth - 1, cAlpha, cBeta, 1, true, cfg.qMaxDepth, mv) + delta;
              score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
            }
            if (score <= floorAlpha) failedLow = true;
          } else {
            const cAlpha = computeRiskChildAlpha(beta, delta, pWin, pLose);
            const cBeta = computeRiskChildBeta(curAlpha, delta, pWin, pLose);
            if (hasRisk && cAlpha >= cBeta) {
              score =
                cAlpha >= INF
                  ? combineRiskAdjustedScore(-4000, pWin, pLose)
                  : combineRiskAdjustedScore(4000, pWin, pLose);
              if (score <= curAlpha) failedLow = true;
            } else if (i === 0 || riskMass >= 0.15) {
              const raw = -search(ctx, depth - 1, cAlpha, cBeta, 1, true, cfg.qMaxDepth, mv) + delta;
              score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
            } else {
              const probeBound = canExpectimax
                ? Math.max(-INF, curAlpha - (ctx.isFaction ? 60 : 85))
                : curAlpha;
              let zwAlpha = computeRiskChildAlpha(probeBound + 1, delta, pWin, pLose);
              let zwBeta = computeRiskChildBeta(probeBound, delta, pWin, pLose);
              if (zwAlpha >= zwBeta) {
                zwAlpha = cAlpha;
                zwBeta = cBeta;
              }
              let raw = -search(ctx, depth - 1, zwAlpha, zwBeta, 1, true, cfg.qMaxDepth, mv) + delta;
              score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
              if (!ctx.aborted && canExpectimax && score > probeBound) {
                score = evaluateRootDarkFlipExpectimax(
                  ctx,
                  mv,
                  depth,
                  cfg.qMaxDepth,
                  movedCode,
                  capturedCode,
                  res.repCheckWarnPenalty,
                  i
                );
              } else if (!ctx.aborted && score > curAlpha && score < beta) {
                raw = -search(ctx, depth - 1, cAlpha, cBeta, 1, true, cfg.qMaxDepth, mv) + delta;
                score = hasRisk ? combineRiskAdjustedScore(raw, pWin, pLose) : raw;
              } else if (score <= curAlpha) {
                failedLow = true;
              }
            }
          }
        }

        unmakeSearchMove(ctx, 0);

        if (ctx.aborted) {
          fullPassDone = false;
          break;
        }

        // Fail-low 上界严禁伪装成与最优着同分
        iterScores[i] = failedLow ? Math.min(score - 1, iterBestScore - 1) : score;
        if (!failedLow && score > iterBestScore) {
          iterBestScore = score;
          iterBestMove = mv;
        } else if (i === 0 && iterBestScore === -INF) {
          iterBestScore = score;
          iterBestMove = mv;
        }
        if (!failedLow && score > curAlpha) {
          curAlpha = score;
        }
      }

      if (!fullPassDone) break;

      // Aspiration window 失败时扩窗重搜
      if (iterBestScore <= alpha && alpha > -INF) {
        alpha = Math.max(-INF, alpha - aspDelta * 3);
        aspDelta *= 3;
        continue;
      }
      if (iterBestScore >= beta && beta < INF) {
        beta = Math.min(INF, beta + aspDelta * 3);
        aspDelta *= 3;
        continue;
      }

      iterCompleted = true;
      break;
    }

    if (!iterCompleted) {
      // 若在更深层超时，保留上一完整层最优解；若第 1 层中途超时则取已搜索到的最佳步
      if (completedDepth === 0 && iterBestScore > -INF) {
        bestMoveOverall = iterBestMove;
        bestScoreOverall = iterBestScore;
      }
      break;
    }

    completedDepth = depth;
    bestMoveOverall = iterBestMove;
    bestScoreOverall = iterBestScore;
    for (let i = 0; i < rootCount; i++) {
      rootScores[i] = iterScores[i];
    }

    // 按本层搜索分重排根节点走法，使下一层 PVS 截断效率最大化（确保最佳着稳定位于索引 0）
    for (let i = 1; i < rootCount; i++) {
      const m = rootMoves[i];
      const sc = rootScores[i];
      let j = i - 1;
      while (j >= 0 && rootScores[j] < sc) {
        rootMoves[j + 1] = rootMoves[j];
        rootScores[j + 1] = rootScores[j];
        j--;
      }
      rootMoves[j + 1] = m;
      rootScores[j + 1] = sc;
    }

    // 自适应时间管理：稳定领先提前落子，局势剧烈反转时延长思考
    if (bestMoveOverall === prevBestMove) {
      bestMoveStability++;
    } else {
      bestMoveStability = 1;
    }
    const scoreGap = rootCount >= 2 ? rootScores[0] - rootScores[1] : 500;
    let softRatio = 0.62;
    if (!needMultiMoveExact && depth >= 4 && bestMoveStability >= 3 && scoreGap >= 150) {
      softRatio = 0.38;
    } else if (depth >= 3 && (bestMoveOverall !== prevBestMove || bestScoreOverall < prevBestScore - 60)) {
      softRatio = 0.84;
    }
    prevBestMove = bestMoveOverall;
    prevBestScore = bestScoreOverall;

    // 已找到必胜杀棋或已消耗超过自适应节点预算则提前结束（无墙钟时间限制，保证跨设备棋力一致）
    if (bestScoreOverall >= MATE_THRESHOLD) break;
    if (ctx.nodes >= cfg.maxNodes * softRatio) break;
  }

  // 根据难度选择最终落子（master 为 0 噪声纯最优，easy/medium/hard 仅在精确评估过的合理候选内微调）
  let chosenMove = bestMoveOverall;
  if (completedDepth > 0 && needMultiMoveExact && bestScoreOverall < MATE_THRESHOLD) {
    if (cfg.blunderRate > 0 && rng() < cfg.blunderRate) {
      const candidates: number[] = [];
      for (let i = 0; i < rootCount; i++) {
        if (rootScores[i] >= bestScoreOverall - cfg.blunderMargin && rootScores[i] > -MATE_THRESHOLD) {
          candidates.push(rootMoves[i]);
        }
      }
      if (candidates.length > 0) {
        chosenMove = candidates[Math.floor(rng() * candidates.length)];
      }
    } else if (cfg.noiseRange > 0) {
      let bestNoisy = -Infinity;
      let tied: number[] = [];
      for (let i = 0; i < rootCount; i++) {
        if (rootScores[i] < bestScoreOverall - cfg.noiseRange || rootScores[i] <= -MATE_THRESHOLD) {
          continue;
        }
        const noisy = rootScores[i] + (rng() - 0.5) * cfg.noiseRange;
        if (noisy > bestNoisy + 1e-6) {
          bestNoisy = noisy;
          tied = [rootMoves[i]];
        } else if (Math.abs(noisy - bestNoisy) <= 1e-6) {
          tied.push(rootMoves[i]);
        }
      }
      if (tied.length > 0) {
        chosenMove = tied[Math.floor(rng() * tied.length)];
      }
    }
  }

  return {
    move: { from: sqToCoord(moveFrom(chosenMove)), to: sqToCoord(moveTo(chosenMove)) },
    depth: completedDepth,
    nodes: ctx.nodes,
    score: bestScoreOverall,
    elapsedMs: performance.now() - startMs,
    usedNnue,
  };
}

/**
 * 兼容旧版签名的 AI 决策入口。
 */
export function chooseAiMove(
  state: GameState,
  difficulty: AiDifficulty,
  rng: () => number = Math.random
): AiMove | null {
  return chooseAiMoveWithStats(state, difficulty, rng).move;
}
