import {
  BOARD_COLS,
  BOARD_ROWS,
  getApparentSide,
  getAttackersOfSquare,
  getLegalMovesForPiece,
  oppositeSide,
  publicPieceLabel,
} from './rules';
import type { Coord, GameState, Piece, PieceType, Side } from './types';

export const PUBLIC_PIECE_VALUES: Record<PieceType, number> = {
  king: 12000,
  chariot: 920,
  cannon: 480,
  horse: 430,
  elephant: 260,
  advisor: 240,
  soldier: 130,
};

export const DARK_PIECE_VALUE = 320;
const LOSS_THRESHOLD = -80;
const SAFE_GAIN_THRESHOLD = 200;

export type MoveRiskLevel = 'safe' | 'caution' | 'danger';

export interface MoveCaptureRisk {
  to: Coord;
  level: MoveRiskLevel;
  attackers: Piece[];
  undefended: boolean;
  reason: string;
}

export interface ThreatenedPieceInfo {
  piece: Piece;
  coord: Coord;
  attackers: Piece[];
  undefended: boolean;
  reason: string;
}

export function coordKey(coord: Coord): string {
  return `${coord.row},${coord.col}`;
}

export function getPublicPieceValue(piece: Piece): number {
  return piece.revealed ? PUBLIC_PIECE_VALUES[piece.type] : DARK_PIECE_VALUE;
}

function simulateBoardMove(state: GameState, from: Coord, to: Coord): GameState {
  const moving = state.board[from.row][from.col];
  if (!moving) return state;

  const simBoard = state.board.slice();
  simBoard[from.row] = state.board[from.row].slice();
  simBoard[from.row][from.col] = null;
  if (to.row !== from.row) {
    simBoard[to.row] = state.board[to.row].slice();
  }
  simBoard[to.row][to.col] = {
    ...moving,
    row: to.row,
    col: to.col,
  };

  return {
    ...state,
    board: simBoard,
  };
}

function getLegalAttackersOfSquare(
  state: GameState,
  targetRow: number,
  targetCol: number,
  attackerSide: Side
): Piece[] {
  const pseudoAttackers = getAttackersOfSquare(state, targetRow, targetCol, attackerSide);
  if (pseudoAttackers.length === 0) return [];
  return pseudoAttackers.filter((att) =>
    getLegalMovesForPiece(state, att).some((m) => m.row === targetRow && m.col === targetCol)
  );
}

function canRecaptureAfter(
  state: GameState,
  attacker: Piece,
  target: Coord,
  defenderSide: Side
): boolean {
  const afterCapture = simulateBoardMove(
    state,
    { row: attacker.row, col: attacker.col },
    target
  );
  return getLegalAttackersOfSquare(afterCapture, target.row, target.col, defenderSide).length > 0;
}

function formatAttackerNames(attackers: Piece[]): string {
  return Array.from(new Set(attackers.map((att) => publicPieceLabel(att)))).join('、');
}

export function evaluateMoveCaptureRisk(
  state: GameState,
  piece: Piece,
  to: Coord
): MoveCaptureRisk {
  const side = getApparentSide(piece);
  const enemySide = oppositeSide(side);
  const capturedTarget = state.board[to.row][to.col];

  // 直接吃掉对方已翻出的明将立即获胜，不提示风险
  if (
    capturedTarget &&
    capturedTarget.revealed &&
    capturedTarget.type === 'king' &&
    capturedTarget.owner === enemySide
  ) {
    return {
      to,
      level: 'safe',
      attackers: [],
      undefended: false,
      reason: '',
    };
  }

  const simState = simulateBoardMove(state, { row: piece.row, col: piece.col }, to);
  const attackers = getLegalAttackersOfSquare(simState, to.row, to.col, enemySide);

  if (attackers.length === 0) {
    return {
      to,
      level: 'safe',
      attackers: [],
      undefended: false,
      reason: '',
    };
  }

  const ourLoss = getPublicPieceValue(piece);
  const ourGain = capturedTarget ? getPublicPieceValue(capturedTarget) : 0;

  let anyUnrecapturable = false;
  let minNet = Infinity;

  for (const att of attackers) {
    const recapturable = canRecaptureAfter(simState, att, to, side);
    if (!recapturable) {
      anyUnrecapturable = true;
    }
    const recaptureGain = recapturable ? getPublicPieceValue(att) : 0;
    const net = ourGain + recaptureGain - ourLoss;
    if (net < minNet) {
      minNet = net;
    }
  }

  let level: MoveRiskLevel;
  if ((!capturedTarget && anyUnrecapturable) || minNet < LOSS_THRESHOLD) {
    level = 'danger';
  } else if (!piece.revealed || minNet < SAFE_GAIN_THRESHOLD) {
    level = 'caution';
  } else {
    level = 'safe';
  }

  if (level === 'safe') {
    return {
      to,
      level: 'safe',
      attackers,
      undefended: anyUnrecapturable,
      reason: '',
    };
  }

  const attackerNames = formatAttackerNames(attackers);
  let reason: string;
  if (level === 'danger') {
    if (!capturedTarget && anyUnrecapturable) {
      reason = `危险：落此格会被${attackerNames}白吃（无根）`;
    } else if (capturedTarget) {
      reason = `危险：吃子后会被${attackerNames}反吃（亏子）`;
    } else {
      reason = `危险：落此格会被${attackerNames}亏吃`;
    }
  } else {
    reason = capturedTarget
      ? `注意：吃子后会被${attackerNames}反吃（兑子）`
      : `注意：落此格会被${attackerNames}吃掉（己方有子保护）`;
  }

  return {
    to,
    level,
    attackers,
    undefended: anyUnrecapturable,
    reason,
  };
}

export function evaluatePieceMoveRisks(
  state: GameState,
  piece: Piece,
  legalTargets: Coord[]
): Map<string, MoveCaptureRisk> {
  const result = new Map<string, MoveCaptureRisk>();
  for (const to of legalTargets) {
    result.set(coordKey(to), evaluateMoveCaptureRisk(state, piece, to));
  }
  return result;
}

export function getThreatenedOwnPieces(
  state: GameState,
  side: Side
): ThreatenedPieceInfo[] {
  if (state.winner || state.draw) return [];

  const enemySide = oppositeSide(side);
  const threatened: ThreatenedPieceInfo[] = [];

  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const piece = state.board[r][c];
      if (!piece || !piece.revealed || piece.owner !== side || piece.type === 'king') {
        continue;
      }

      const attackers = getLegalAttackersOfSquare(state, piece.row, piece.col, enemySide);
      if (attackers.length === 0) continue;

      const ourLoss = getPublicPieceValue(piece);
      const seriousAttackers: Piece[] = [];
      let undefended = false;

      for (const att of attackers) {
        const recapturable = canRecaptureAfter(
          state,
          att,
          { row: piece.row, col: piece.col },
          side
        );
        const net = (recapturable ? getPublicPieceValue(att) : 0) - ourLoss;
        if (!recapturable || net < LOSS_THRESHOLD) {
          seriousAttackers.push(att);
          if (!recapturable) {
            undefended = true;
          }
        }
      }

      if (seriousAttackers.length > 0) {
        const pieceLabel = publicPieceLabel(piece);
        const attackerNames = formatAttackerNames(seriousAttackers);
        const reason = undefended
          ? `危险：${pieceLabel}无根，正被${attackerNames}瞄准`
          : `危险：${pieceLabel}正被${attackerNames}威胁（亏子）`;
        threatened.push({
          piece,
          coord: { row: piece.row, col: piece.col },
          attackers: seriousAttackers,
          undefended,
          reason,
        });
      }
    }
  }

  return threatened;
}
