import {
  applyMove,
  BOARD_COLS,
  BOARD_ROWS,
  createInitialStateFromSeed,
  getApparentSide,
  getLegalMovesForPiece,
} from '../engine/rules';
import type { Coord, GameState, GameVariant, Side } from '../engine/types';
import { normalizePlayerInfo, type PlayerInfo } from '../storage/gameRecord';

export type P2PMessage =
  | {
      type: 'game_start';
      matchId: number;
      seed: number;
      hostSide: Side;
      startedAt: string;
      variant?: GameVariant;
      hostPlayer?: PlayerInfo;
    }
  | {
      type: 'game_resume';
      matchId: number;
      seed: number;
      hostSide: Side;
      startedAt: string;
      variant?: GameVariant;
      moves: Array<{ from: Coord; to: Coord }>;
      posKey: string;
      hostPlayer?: PlayerInfo;
    }
  | { type: 'player_info'; matchId?: number; player: PlayerInfo }
  | { type: 'move'; matchId: number; ply: number; from: Coord; to: Coord; posKey: string }
  | { type: 'undo_request'; matchId: number; targetPly: number }
  | { type: 'undo_response'; matchId: number; targetPly: number; accepted: boolean }
  | { type: 'draw_request'; matchId: number }
  | { type: 'draw_response'; matchId: number; accepted: boolean }
  | { type: 'resign'; matchId: number }
  | { type: 'rematch_request'; matchId: number }
  | { type: 'rematch_response'; matchId: number; accepted: boolean }
  | { type: 'leave' };

function isSide(val: unknown): val is Side {
  return val === 'red' || val === 'black';
}

function isGameVariant(val: unknown): val is GameVariant {
  return val === 'mixed' || val === 'faction';
}

function isNonNegativeInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0;
}

function isPositiveInt(val: unknown): val is number {
  return typeof val === 'number' && Number.isInteger(val) && val > 0;
}

function isValidCoord(val: unknown): val is Coord {
  if (!val || typeof val !== 'object') return false;
  const c = val as Record<string, unknown>;
  return (
    typeof c.row === 'number' &&
    typeof c.col === 'number' &&
    Number.isInteger(c.row) &&
    Number.isInteger(c.col) &&
    c.row >= 0 &&
    c.row < BOARD_ROWS &&
    c.col >= 0 &&
    c.col < BOARD_COLS
  );
}

export function serializeP2PMessage(msg: P2PMessage): string {
  return JSON.stringify(msg);
}

export function parseP2PMessage(raw: string): P2PMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const obj = parsed as Record<string, unknown>;

  switch (obj.type) {
    case 'game_start':
      if (
        isPositiveInt(obj.matchId) &&
        isNonNegativeInt(obj.seed) &&
        obj.seed <= 0xffffffff &&
        isSide(obj.hostSide) &&
        typeof obj.startedAt === 'string' &&
        obj.startedAt.length > 0 &&
        (obj.variant === undefined || isGameVariant(obj.variant))
      ) {
        const hostPlayer = normalizePlayerInfo(obj.hostPlayer);
        return {
          type: 'game_start',
          matchId: obj.matchId,
          seed: obj.seed,
          hostSide: obj.hostSide,
          startedAt: obj.startedAt,
          ...(obj.variant !== undefined ? { variant: obj.variant } : {}),
          ...(hostPlayer ? { hostPlayer } : {}),
        };
      }
      return null;

    case 'game_resume': {
      if (
        !isPositiveInt(obj.matchId) ||
        !isNonNegativeInt(obj.seed) ||
        obj.seed > 0xffffffff ||
        !isSide(obj.hostSide) ||
        typeof obj.startedAt !== 'string' ||
        obj.startedAt.length === 0 ||
        (obj.variant !== undefined && !isGameVariant(obj.variant)) ||
        !Array.isArray(obj.moves) ||
        typeof obj.posKey !== 'string' ||
        obj.posKey.length === 0
      ) {
        return null;
      }
      const moves: Array<{ from: Coord; to: Coord }> = [];
      for (const item of obj.moves) {
        if (!item || typeof item !== 'object') return null;
        const m = item as Record<string, unknown>;
        if (!isValidCoord(m.from) || !isValidCoord(m.to)) return null;
        moves.push({
          from: { row: m.from.row, col: m.from.col },
          to: { row: m.to.row, col: m.to.col },
        });
      }
      const hostPlayer = normalizePlayerInfo(obj.hostPlayer);
      return {
        type: 'game_resume',
        matchId: obj.matchId,
        seed: obj.seed,
        hostSide: obj.hostSide,
        startedAt: obj.startedAt,
        ...(obj.variant !== undefined ? { variant: obj.variant } : {}),
        moves,
        posKey: obj.posKey,
        ...(hostPlayer ? { hostPlayer } : {}),
      };
    }

    case 'player_info': {
      const player = normalizePlayerInfo(obj.player);
      if (!player) return null;
      if (obj.matchId !== undefined && !isPositiveInt(obj.matchId)) return null;
      return {
        type: 'player_info',
        ...(obj.matchId !== undefined ? { matchId: obj.matchId } : {}),
        player,
      };
    }

    case 'move':
      if (
        isPositiveInt(obj.matchId) &&
        isPositiveInt(obj.ply) &&
        isValidCoord(obj.from) &&
        isValidCoord(obj.to) &&
        typeof obj.posKey === 'string' &&
        obj.posKey.length > 0
      ) {
        return {
          type: 'move',
          matchId: obj.matchId,
          ply: obj.ply,
          from: { row: obj.from.row, col: obj.from.col },
          to: { row: obj.to.row, col: obj.to.col },
          posKey: obj.posKey,
        };
      }
      return null;

    case 'undo_request':
      if (isPositiveInt(obj.matchId) && isNonNegativeInt(obj.targetPly)) {
        return {
          type: 'undo_request',
          matchId: obj.matchId,
          targetPly: obj.targetPly,
        };
      }
      return null;

    case 'undo_response':
      if (
        isPositiveInt(obj.matchId) &&
        isNonNegativeInt(obj.targetPly) &&
        typeof obj.accepted === 'boolean'
      ) {
        return {
          type: 'undo_response',
          matchId: obj.matchId,
          targetPly: obj.targetPly,
          accepted: obj.accepted,
        };
      }
      return null;

    case 'draw_request':
      if (isPositiveInt(obj.matchId)) {
        return { type: 'draw_request', matchId: obj.matchId };
      }
      return null;

    case 'draw_response':
      if (isPositiveInt(obj.matchId) && typeof obj.accepted === 'boolean') {
        return {
          type: 'draw_response',
          matchId: obj.matchId,
          accepted: obj.accepted,
        };
      }
      return null;

    case 'resign':
      if (isPositiveInt(obj.matchId)) {
        return { type: 'resign', matchId: obj.matchId };
      }
      return null;

    case 'rematch_request':
      if (isPositiveInt(obj.matchId)) {
        return { type: 'rematch_request', matchId: obj.matchId };
      }
      return null;

    case 'rematch_response':
      if (isPositiveInt(obj.matchId) && typeof obj.accepted === 'boolean') {
        return {
          type: 'rematch_response',
          matchId: obj.matchId,
          accepted: obj.accepted,
        };
      }
      return null;

    case 'leave':
      return { type: 'leave' };

    default:
      return null;
  }
}

/**
 * 计算联机悔棋应回退到的步数 (ply)：
 * - 若当前不是请求方行棋（说明请求方刚走完一步，对手还没走），回退 1 步；
 * - 若当前轮到请求方行棋且至少已走 2 步（说明对手已应了一步），回退 2 步以回到请求方自己上一回合；
 * - 若不足以回退或超过本地 undoStack 长度，返回 null。
 */
export function computeUndoTargetPly(
  state: GameState,
  requesterSide: Side,
  undoStackLength: number
): number | null {
  if (state.winner || state.draw || state.moveCount <= 0) return null;
  const stepsBack = state.turn !== requesterSide ? 1 : state.moveCount >= 2 ? 2 : 0;
  if (stepsBack <= 0 || undoStackLength < stepsBack) return null;
  return state.moveCount - stepsBack;
}

/**
 * 基于种子和历史走法列表完整重放对局，同时构造 undoStack。
 * 若任一步不合法或终局后仍有多余走法，返回 null。
 */
export function replayMovesFromSeed(
  seed: number,
  moves: Array<{ from: Coord; to: Coord }>,
  variant: GameVariant = 'mixed'
): { initialState: GameState; state: GameState; undoStack: GameState[] } | null {
  const initialState = createInitialStateFromSeed(seed, variant);
  let state = initialState;
  const undoStack: GameState[] = [];

  for (const move of moves) {
    if (state.winner || state.draw) return null;
    const piece = state.board[move.from.row]?.[move.from.col];
    if (!piece || getApparentSide(piece) !== state.turn) return null;
    const legal = getLegalMovesForPiece(state, piece);
    if (!legal.some((m) => m.row === move.to.row && m.col === move.to.col)) {
      return null;
    }
    undoStack.push(state);
    state = applyMove(state, move.from, move.to);
  }

  return { initialState, state, undoStack };
}
