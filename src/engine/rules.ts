import type {
  Coord,
  GameEvent,
  GameState,
  GameVariant,
  MoveRecord,
  Palace,
  Piece,
  PieceType,
  RepetitionRuleKind,
  RepetitionTriggerMove,
  RuleWarning,
  Side,
} from './types';

export const BOARD_ROWS = 10;
export const BOARD_COLS = 9;

/** 同一局面第 3 次出现时启动重复局面裁决 */
export const REPETITION_LIMIT = 3;

/** 自然限着：双方各 60 回合（共 120 步）无吃子且无翻子判和 */
export const NATURAL_LIMIT_PLIES = 120;

/** 自然限着提前预警步数阈值（剩余 ≤ 10 步 / 5 回合开始提示） */
export const NATURAL_LIMIT_WARN_PLIES = 10;

export interface InitialSlot {
  row: number;
  col: number;
  slotSide: Side;
  slotType: PieceType;
}

export const INITIAL_SLOTS: InitialSlot[] = [
  // 黑方底线 (row 0)
  { row: 0, col: 0, slotSide: 'black', slotType: 'chariot' },
  { row: 0, col: 1, slotSide: 'black', slotType: 'horse' },
  { row: 0, col: 2, slotSide: 'black', slotType: 'elephant' },
  { row: 0, col: 3, slotSide: 'black', slotType: 'advisor' },
  { row: 0, col: 4, slotSide: 'black', slotType: 'king' },
  { row: 0, col: 5, slotSide: 'black', slotType: 'advisor' },
  { row: 0, col: 6, slotSide: 'black', slotType: 'elephant' },
  { row: 0, col: 7, slotSide: 'black', slotType: 'horse' },
  { row: 0, col: 8, slotSide: 'black', slotType: 'chariot' },
  // 黑方炮 (row 2)
  { row: 2, col: 1, slotSide: 'black', slotType: 'cannon' },
  { row: 2, col: 7, slotSide: 'black', slotType: 'cannon' },
  // 黑方卒 (row 3)
  { row: 3, col: 0, slotSide: 'black', slotType: 'soldier' },
  { row: 3, col: 2, slotSide: 'black', slotType: 'soldier' },
  { row: 3, col: 4, slotSide: 'black', slotType: 'soldier' },
  { row: 3, col: 6, slotSide: 'black', slotType: 'soldier' },
  { row: 3, col: 8, slotSide: 'black', slotType: 'soldier' },

  // 红方兵 (row 6)
  { row: 6, col: 0, slotSide: 'red', slotType: 'soldier' },
  { row: 6, col: 2, slotSide: 'red', slotType: 'soldier' },
  { row: 6, col: 4, slotSide: 'red', slotType: 'soldier' },
  { row: 6, col: 6, slotSide: 'red', slotType: 'soldier' },
  { row: 6, col: 8, slotSide: 'red', slotType: 'soldier' },
  // 红方炮 (row 7)
  { row: 7, col: 1, slotSide: 'red', slotType: 'cannon' },
  { row: 7, col: 7, slotSide: 'red', slotType: 'cannon' },
  // 红方底线 (row 9)
  { row: 9, col: 0, slotSide: 'red', slotType: 'chariot' },
  { row: 9, col: 1, slotSide: 'red', slotType: 'horse' },
  { row: 9, col: 2, slotSide: 'red', slotType: 'elephant' },
  { row: 9, col: 3, slotSide: 'red', slotType: 'advisor' },
  { row: 9, col: 4, slotSide: 'red', slotType: 'king' },
  { row: 9, col: 5, slotSide: 'red', slotType: 'advisor' },
  { row: 9, col: 6, slotSide: 'red', slotType: 'elephant' },
  { row: 9, col: 7, slotSide: 'red', slotType: 'horse' },
  { row: 9, col: 8, slotSide: 'red', slotType: 'chariot' },
];

export const PIECE_LABELS: Record<Side, Record<PieceType, string>> = {
  red: {
    king: '帅',
    advisor: '仕',
    elephant: '相',
    horse: '傌',
    chariot: '俥',
    cannon: '炮',
    soldier: '兵',
  },
  black: {
    king: '将',
    advisor: '士',
    elephant: '象',
    horse: '馬',
    chariot: '車',
    cannon: '砲',
    soldier: '卒',
  },
};

export const SLOT_SHORT_LABEL: Record<PieceType, string> = {
  king: '将',
  advisor: '仕',
  elephant: '相',
  horse: '马',
  chariot: '车',
  cannon: '炮',
  soldier: '兵',
};

export function oppositeSide(side: Side): Side {
  return side === 'red' ? 'black' : 'red';
}

export function sideName(side: Side): string {
  return side === 'red' ? '红方' : '黑方';
}

export function pieceFullName(owner: Side, type: PieceType): string {
  return `${owner === 'red' ? '红' : '黑'}${PIECE_LABELS[owner][type]}`;
}

/** 公开可见的棋子称呼（暗子仅显示其公开初始位，绝不泄漏隐藏身份） */
export function publicPieceLabel(piece: Piece): string {
  const pos = `(${piece.row + 1},${piece.col + 1})`;
  if (piece.revealed) {
    return `${pieceFullName(piece.owner, piece.type)}${pos}`;
  }
  return `${sideName(piece.slotSide)}暗${SLOT_SHORT_LABEL[piece.slotType]}位${pos}`;
}

export function isInBounds(row: number, col: number): boolean {
  return row >= 0 && row < BOARD_ROWS && col >= 0 && col < BOARD_COLS;
}

export function getGameVariant(state: Pick<GameState, 'variant'>): GameVariant {
  return state.variant ?? 'mixed';
}

export function variantName(variant: GameVariant): string {
  return variant === 'faction' ? '阵营分洗' : '全盘混洗';
}

/** 未翻开暗子按初始半场归属操控，翻开后按真实阵营归属 */
export function getApparentSide(piece: Piece): Side {
  return piece.revealed ? piece.owner : piece.slotSide;
}

/**
 * 目标棋子是否可被 attackerSide 吃掉：
 * - 全盘混洗（mixed）：敌方明子，或任意未翻开的暗子（含己方半场暗子）
 * - 阵营分洗（faction）：仅敌方明子或敌方半场暗子（不可吃己方暗子）
 */
export function canCapturePiece(
  target: Piece,
  attackerSide: Side,
  variant: GameVariant = 'mixed'
): boolean {
  if (variant === 'faction') {
    return getApparentSide(target) !== attackerSide;
  }
  return !target.revealed || target.owner !== attackerSide;
}

/**
 * 动态九宫格计算：
 * 以老将翻出位置为中心生成 3×3 九宫格；
 * 若处于棋盘边沿或角落，自动向盘内贴边偏移，保证始终是完整 3×3。
 */
export function computeDynamicPalace(row: number, col: number): Palace {
  const minRow = Math.max(0, Math.min(BOARD_ROWS - 3, row - 1));
  const minCol = Math.max(0, Math.min(BOARD_COLS - 3, col - 1));
  return {
    minRow,
    maxRow: minRow + 2,
    minCol,
    maxCol: minCol + 2,
    origin: { row, col },
  };
}

export function isInsidePalace(row: number, col: number, palace: Palace): boolean {
  return (
    row >= palace.minRow &&
    row <= palace.maxRow &&
    col >= palace.minCol &&
    col <= palace.maxCol
  );
}

function isInsideTraditionalPalace(row: number, col: number, side: Side): boolean {
  if (col < 3 || col > 5) return false;
  return side === 'red' ? row >= 7 && row <= 9 : row >= 0 && row <= 2;
}

function pieceCellKey(p: Piece, row: number, col: number): string {
  return `${p.id}:${p.owner === 'red' ? 'r' : 'b'}:${p.type}:${p.revealed ? 1 : 0}:${row},${col}`;
}

function palaceKeyPart(palace: Palace | null): string {
  return palace
    ? `${palace.minRow},${palace.maxRow},${palace.minCol},${palace.maxCol},${palace.origin.row},${palace.origin.col}`
    : '-';
}

/**
 * 局面键：轮走方 + 每格棋子身份/明暗/位置 + 双方动态九宫格。
 * 仅用于引擎内部重复局面检测，绝不直接展示给玩家，因此可以包含暗子的真实身份。
 * 不包含 moveCount / history / lastMove，否则同一局面永远无法重复。
 */
export function positionKey(state: GameState): string {
  const cells: string[] = [];
  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      cells.push(p ? pieceCellKey(p, r, c) : '.');
    }
  }
  const variant = getGameVariant(state);
  const variantSuffix = variant === 'mixed' ? '' : `|v:${variant}`;
  return `${state.turn}|${cells.join(';')}|${palaceKeyPart(state.palaces.red)}|${palaceKeyPart(state.palaces.black)}${variantSuffix}`;
}

function shuffleInPlace<T>(items: T[], rng: () => number): void {
  for (let i = items.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = items[i];
    items[i] = items[j];
    items[j] = tmp;
  }
}

export function createInitialState(
  rng: () => number = Math.random,
  variant: GameVariant = 'mixed'
): GameState {
  const board: (Piece | null)[][] = Array.from({ length: BOARD_ROWS }, () =>
    Array<Piece | null>(BOARD_COLS).fill(null)
  );

  if (variant === 'faction') {
    // 阵营分洗：红黑双方各自将己方 16 枚棋子（含红帅/黑将）在己方半场随机洗混
    const redPool: Array<{ owner: Side; type: PieceType }> = INITIAL_SLOTS.filter(
      (slot) => slot.slotSide === 'red'
    ).map((slot) => ({ owner: slot.slotSide, type: slot.slotType }));
    const blackPool: Array<{ owner: Side; type: PieceType }> = INITIAL_SLOTS.filter(
      (slot) => slot.slotSide === 'black'
    ).map((slot) => ({ owner: slot.slotSide, type: slot.slotType }));

    shuffleInPlace(blackPool, rng);
    shuffleInPlace(redPool, rng);

    let redIdx = 0;
    let blackIdx = 0;
    INITIAL_SLOTS.forEach((slot, idx) => {
      const identity = slot.slotSide === 'red' ? redPool[redIdx++] : blackPool[blackIdx++];
      board[slot.row][slot.col] = {
        id: idx + 1,
        owner: identity.owner,
        type: identity.type,
        slotSide: slot.slotSide,
        slotType: slot.slotType,
        revealed: false,
        row: slot.row,
        col: slot.col,
      };
    });
  } else {
    const pool: Array<{ owner: Side; type: PieceType }> = INITIAL_SLOTS.map((slot) => ({
      owner: slot.slotSide,
      type: slot.slotType,
    }));

    // Fisher-Yates 全盘 32 子混洗（包含红帅与黑将）
    shuffleInPlace(pool, rng);

    INITIAL_SLOTS.forEach((slot, idx) => {
      const identity = pool[idx];
      board[slot.row][slot.col] = {
        id: idx + 1,
        owner: identity.owner,
        type: identity.type,
        slotSide: slot.slotSide,
        slotType: slot.slotType,
        revealed: false,
        row: slot.row,
        col: slot.col,
      };
    });
  }

  const state: GameState = {
    board,
    turn: 'red',
    variant,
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

export function cloneState(state: GameState): GameState {
  const board = state.board.map((row) => row.map((p) => (p ? { ...p } : null)));
  return {
    board,
    turn: state.turn,
    variant: getGameVariant(state),
    palaces: {
      red: state.palaces.red
        ? { ...state.palaces.red, origin: { ...state.palaces.red.origin } }
        : null,
      black: state.palaces.black
        ? { ...state.palaces.black, origin: { ...state.palaces.black.origin } }
        : null,
    },
    winner: state.winner,
    winReason: state.winReason,
    draw: state.draw ?? false,
    drawReason: state.drawReason ?? null,
    captured: {
      red: state.captured.red.map((p) => ({ ...p })),
      black: state.captured.black.map((p) => ({ ...p })),
    },
    history: state.history.slice(),
    lastMove: state.lastMove,
    lastEvents: state.lastEvents.slice(),
    inCheck: { ...state.inCheck },
    moveCount: state.moveCount,
    positionKeys: state.positionKeys ? state.positionKeys.slice() : [],
    lastProgressPly: state.lastProgressPly ?? 0,
  };
}

export function findRevealedKing(board: (Piece | null)[][], side: Side): Piece | null {
  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = board[r][c];
      if (p && p.revealed && p.owner === side && p.type === 'king') {
        return p;
      }
    }
  }
  return null;
}

/**
 * 伪合法走法（仅考虑棋子走法、九宫边界、蹩马腿/塞象眼、炮架与飞将，不过滤送将/未应将）
 */
export function getPseudoLegalMovesForPiece(state: GameState, piece: Piece): Coord[] {
  const board = state.board;
  const variant = getGameVariant(state);
  const side = getApparentSide(piece);
  const moveType = piece.revealed ? piece.type : piece.slotType;
  const { row, col } = piece;
  const moves: Coord[] = [];

  const canLand = (r: number, c: number): boolean => {
    if (!isInBounds(r, c)) return false;
    const target = board[r][c];
    return !target || canCapturePiece(target, side, variant);
  };

  switch (moveType) {
    case 'king': {
      const dirs: Array<[number, number]> = [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ];
      const palace = piece.revealed ? state.palaces[piece.owner] : null;
      for (const [dr, dc] of dirs) {
        const nr = row + dr;
        const nc = col + dc;
        if (!canLand(nr, nc)) continue;
        if (piece.revealed) {
          if (palace && isInsidePalace(nr, nc, palace)) {
            moves.push({ row: nr, col: nc });
          }
        } else {
          if (isInsideTraditionalPalace(nr, nc, piece.slotSide)) {
            moves.push({ row: nr, col: nc });
          }
        }
      }

      // 将帅照面（飞将）：双方老将均已翻出且同行或同列无阻隔，可直接飞越吃掉对方老将
      if (piece.revealed) {
        const enemyKing = findRevealedKing(board, oppositeSide(piece.owner));
        if (enemyKing && (enemyKing.row === row || enemyKing.col === col)) {
          const dr = Math.sign(enemyKing.row - row);
          const dc = Math.sign(enemyKing.col - col);
          let r = row + dr;
          let c = col + dc;
          let blocked = false;
          while (r !== enemyKing.row || c !== enemyKing.col) {
            if (board[r][c] !== null) {
              blocked = true;
              break;
            }
            r += dr;
            c += dc;
          }
          if (!blocked) {
            moves.push({ row: enemyKing.row, col: enemyKing.col });
          }
        }
      }
      break;
    }

    case 'advisor': {
      const dirs: Array<[number, number]> = [
        [-1, -1],
        [-1, 1],
        [1, -1],
        [1, 1],
      ];
      for (const [dr, dc] of dirs) {
        const nr = row + dr;
        const nc = col + dc;
        if (!canLand(nr, nc)) continue;
        if (!piece.revealed) {
          // 暗仕按传统初始九宫走一步斜线（进入传统九宫中心）
          if (isInsideTraditionalPalace(nr, nc, piece.slotSide)) {
            moves.push({ row: nr, col: nc });
          }
        } else {
          // 翻出后揭棋自由规则：全盘斜走 1 格
          moves.push({ row: nr, col: nc });
        }
      }
      break;
    }

    case 'elephant': {
      // 暗相从底线走田字天然在己方半场；翻出后揭棋自由规则可过河走全盘田字（仍判塞象眼）
      const dirs: Array<[number, number]> = [
        [-2, -2],
        [-2, 2],
        [2, -2],
        [2, 2],
      ];
      for (const [dr, dc] of dirs) {
        const nr = row + dr;
        const nc = col + dc;
        const eyeR = row + dr / 2;
        const eyeC = col + dc / 2;
        if (!canLand(nr, nc)) continue;
        if (board[eyeR][eyeC] === null) {
          moves.push({ row: nr, col: nc });
        }
      }
      break;
    }

    case 'horse': {
      const jumps: Array<[number, number, number, number]> = [
        [-2, -1, -1, 0],
        [-2, 1, -1, 0],
        [2, -1, 1, 0],
        [2, 1, 1, 0],
        [-1, -2, 0, -1],
        [1, -2, 0, -1],
        [-1, 2, 0, 1],
        [1, 2, 0, 1],
      ];
      for (const [dr, dc, legR, legC] of jumps) {
        const nr = row + dr;
        const nc = col + dc;
        if (!canLand(nr, nc)) continue;
        if (board[row + legR][col + legC] === null) {
          moves.push({ row: nr, col: nc });
        }
      }
      break;
    }

    case 'chariot': {
      const dirs: Array<[number, number]> = [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ];
      for (const [dr, dc] of dirs) {
        let nr = row + dr;
        let nc = col + dc;
        while (isInBounds(nr, nc)) {
          const target = board[nr][nc];
          if (!target) {
            moves.push({ row: nr, col: nc });
          } else {
            if (canCapturePiece(target, side, variant)) {
              moves.push({ row: nr, col: nc });
            }
            break;
          }
          nr += dr;
          nc += dc;
        }
      }
      break;
    }

    case 'cannon': {
      const dirs: Array<[number, number]> = [
        [-1, 0],
        [1, 0],
        [0, -1],
        [0, 1],
      ];
      for (const [dr, dc] of dirs) {
        let nr = row + dr;
        let nc = col + dc;
        let jumped = false;
        while (isInBounds(nr, nc)) {
          const target = board[nr][nc];
          if (!jumped) {
            if (!target) {
              moves.push({ row: nr, col: nc });
            } else {
              jumped = true;
            }
          } else {
            if (target) {
              if (canCapturePiece(target, side, variant)) {
                moves.push({ row: nr, col: nc });
              }
              break;
            }
          }
          nr += dr;
          nc += dc;
        }
      }
      break;
    }

    case 'soldier': {
      const forward = side === 'red' ? -1 : 1;
      if (canLand(row + forward, col)) {
        moves.push({ row: row + forward, col });
      }
      const crossedRiver = side === 'red' ? row <= 4 : row >= 5;
      if (piece.revealed && crossedRiver) {
        if (canLand(row, col - 1)) moves.push({ row, col: col - 1 });
        if (canLand(row, col + 1)) moves.push({ row, col: col + 1 });
      }
      break;
    }
  }

  return moves;
}

/**
 * 判断指定格 (targetRow, targetCol) 是否受到 attackerSide 的攻击（基于公开信息，零堆内存分配）。
 * 若目标格为对方已翻出的明将，同时判定同行或同列的将帅照面（飞将）。
 */
export function isSquareAttackedBySide(
  state: GameState,
  targetRow: number,
  targetCol: number,
  attackerSide: Side
): boolean {
  const board = state.board;
  const variant = getGameVariant(state);
  const targetPiece = board[targetRow][targetCol];
  if (targetPiece && !canCapturePiece(targetPiece, attackerSide, variant)) {
    return false;
  }

  const targetIsEnemyRevealedKing = Boolean(
    targetPiece &&
      targetPiece.revealed &&
      targetPiece.type === 'king' &&
      targetPiece.owner === oppositeSide(attackerSide)
  );
  const attackerPalace = state.palaces[attackerSide];

  // 1. 四个正交方向：车、炮、明/暗将一步及同行/同列将帅照面
  const orthoDirs: Array<[number, number]> = [
    [-1, 0],
    [1, 0],
    [0, -1],
    [0, 1],
  ];
  for (const [dr, dc] of orthoDirs) {
    let r = targetRow + dr;
    let c = targetCol + dc;
    let dist = 1;
    let jumped = false;
    while (isInBounds(r, c)) {
      const p = board[r][c];
      if (p) {
        const pSide = getApparentSide(p);
        const moveType = p.revealed ? p.type : p.slotType;
        if (!jumped) {
          if (pSide === attackerSide) {
            if (moveType === 'chariot') return true;
            if (moveType === 'king') {
              if (p.revealed) {
                // 明将与对方明将同行或同列且中间无阻隔，即构成照将
                if (targetIsEnemyRevealedKing) return true;
                if (dist === 1 && attackerPalace && isInsidePalace(targetRow, targetCol, attackerPalace)) {
                  return true;
                }
              } else if (dist === 1 && isInsideTraditionalPalace(targetRow, targetCol, attackerSide)) {
                return true;
              }
            }
          }
          jumped = true;
        } else {
          if (pSide === attackerSide && moveType === 'cannon') {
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

  // 2. 兵 / 卒攻击（前进一格，或明兵过河横走一格）
  const attackerForward = attackerSide === 'red' ? -1 : 1;
  const backRow = targetRow - attackerForward;
  if (isInBounds(backRow, targetCol)) {
    const p = board[backRow][targetCol];
    if (p && getApparentSide(p) === attackerSide) {
      const moveType = p.revealed ? p.type : p.slotType;
      if (moveType === 'soldier') return true;
    }
  }
  const attackerCrossedAtTarget = attackerSide === 'red' ? targetRow <= 4 : targetRow >= 5;
  if (attackerCrossedAtTarget) {
    for (const dc of [-1, 1]) {
      const sc = targetCol + dc;
      if (!isInBounds(targetRow, sc)) continue;
      const p = board[targetRow][sc];
      if (p && p.revealed && p.owner === attackerSide && p.type === 'soldier') {
        return true;
      }
    }
  }

  // 3. 马攻击（8 个日字格，马腿位于目标格对应的斜邻格）
  const horseOffsets: Array<[number, number, number, number]> = [
    [-2, -1, -1, -1],
    [-2, 1, -1, 1],
    [2, -1, 1, -1],
    [2, 1, 1, 1],
    [-1, -2, -1, -1],
    [1, -2, 1, -1],
    [-1, 2, -1, 1],
    [1, 2, 1, 1],
  ];
  for (const [dr, dc, legDr, legDc] of horseOffsets) {
    const hr = targetRow + dr;
    const hc = targetCol + dc;
    if (!isInBounds(hr, hc)) continue;
    const p = board[hr][hc];
    if (!p || getApparentSide(p) !== attackerSide) continue;
    const moveType = p.revealed ? p.type : p.slotType;
    if (moveType === 'horse' && board[targetRow + legDr][targetCol + legDc] === null) {
      return true;
    }
  }

  // 4. 仕 / 士攻击（明仕全盘斜走一格，暗仕仅限传统九宫）
  const diagDirs: Array<[number, number]> = [
    [-1, -1],
    [-1, 1],
    [1, -1],
    [1, 1],
  ];
  for (const [dr, dc] of diagDirs) {
    const ar = targetRow + dr;
    const ac = targetCol + dc;
    if (!isInBounds(ar, ac)) continue;
    const p = board[ar][ac];
    if (!p || getApparentSide(p) !== attackerSide) continue;
    const moveType = p.revealed ? p.type : p.slotType;
    if (moveType === 'advisor') {
      if (p.revealed || isInsideTraditionalPalace(targetRow, targetCol, attackerSide)) {
        return true;
      }
    }
  }

  // 5. 相 / 象攻击（全盘田字，判定塞象眼）
  const elephantDirs: Array<[number, number]> = [
    [-2, -2],
    [-2, 2],
    [2, -2],
    [2, 2],
  ];
  for (const [dr, dc] of elephantDirs) {
    const er = targetRow + dr;
    const ec = targetCol + dc;
    if (!isInBounds(er, ec)) continue;
    const p = board[er][ec];
    if (!p || getApparentSide(p) !== attackerSide) continue;
    const moveType = p.revealed ? p.type : p.slotType;
    if (moveType === 'elephant' && board[targetRow + dr / 2][targetCol + dc / 2] === null) {
      return true;
    }
  }

  return false;
}

export function isSideInCheck(state: GameState, side: Side): boolean {
  const king = findRevealedKing(state.board, side);
  if (!king) return false;
  return isSquareAttackedBySide(state, king.row, king.col, oppositeSide(side));
}

/** 返回当前所有直接攻击指定格的敌方棋子（仅依据公开盘面信息，用于界面威胁可视化） */
export function getAttackersOfSquare(
  state: GameState,
  targetRow: number,
  targetCol: number,
  attackerSide: Side
): Piece[] {
  const attackers: Piece[] = [];
  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      if (!p || getApparentSide(p) !== attackerSide) continue;
      const moves = getPseudoLegalMovesForPiece(state, p);
      if (moves.some((m) => m.row === targetRow && m.col === targetCol)) {
        attackers.push(p);
      }
    }
  }
  return attackers;
}

/** 返回当前正在将军 side 明将的所有敌方棋子（含明子与按初始位走法的暗子） */
export function getCheckingPieces(state: GameState, side: Side): Piece[] {
  const king = findRevealedKing(state.board, side);
  if (!king) return [];
  return getAttackersOfSquare(state, king.row, king.col, oppositeSide(side));
}

/**
 * 分析某一步伪合法走法为何因送将/未应将被禁止，返回落子后的己方老将位置及所有威胁来源棋子。
 * 全程仅使用公开信息，绝不泄漏暗子真实身份。
 */
export function getBlockedMoveThreats(
  state: GameState,
  piece: Piece,
  to: Coord
): { kingPos: Coord; attackers: Piece[] } | null {
  const side = getApparentSide(piece);
  const ownKing = findRevealedKing(state.board, side);
  if (!ownKing) return null;

  const target = state.board[to.row][to.col];
  if (target && target.revealed && target.type === 'king' && target.owner !== side) {
    return null;
  }

  const from: Coord = { row: piece.row, col: piece.col };
  const simBoard = state.board.slice();
  const movedClone: Piece = { ...piece, row: to.row, col: to.col };
  simBoard[from.row] = state.board[from.row].slice();
  simBoard[from.row][from.col] = null;
  if (to.row !== from.row) {
    simBoard[to.row] = state.board[to.row].slice();
  }
  simBoard[to.row][to.col] = movedClone;

  const simState: GameState = { ...state, board: simBoard };
  const kingPos: Coord =
    piece.id === ownKing.id ? { row: to.row, col: to.col } : { row: ownKing.row, col: ownKing.col };
  const attackers = getAttackersOfSquare(simState, kingPos.row, kingPos.col, oppositeSide(side));
  if (attackers.length === 0) return null;
  return { kingPos, attackers };
}

/**
 * 判定 side 走 (from -> to) 后，是否会导致己方已翻出的明将处于被将军（含将帅照面）状态。
 * 全程仅依据公开盘面信息（不偷看暗子真实身份），保证信息公平不泄漏。
 */
function wouldLeaveOwnKingInCheck(
  state: GameState,
  side: Side,
  from: Coord,
  to: Coord
): boolean {
  const ownKing = findRevealedKing(state.board, side);
  if (!ownKing) return false;

  const target = state.board[to.row][to.col];
  // 罕见揭棋意外场景（如对手翻暗子把明将直接暴露在火力下）：直接吃掉对方明将立即判胜，不阻止
  if (target && target.revealed && target.type === 'king' && target.owner !== side) {
    return false;
  }

  const moving = state.board[from.row][from.col];
  if (!moving) return false;

  const simBoard = state.board.slice();
  const movedClone: Piece = { ...moving, row: to.row, col: to.col };
  simBoard[from.row] = state.board[from.row].slice();
  simBoard[from.row][from.col] = null;
  if (to.row !== from.row) {
    simBoard[to.row] = state.board[to.row].slice();
  }
  simBoard[to.row][to.col] = movedClone;

  const simState: GameState = { ...state, board: simBoard };
  const kingRow = moving.id === ownKing.id ? to.row : ownKing.row;
  const kingCol = moving.id === ownKing.id ? to.col : ownKing.col;

  return isSquareAttackedBySide(simState, kingRow, kingCol, oppositeSide(side));
}

/**
 * 严格合法走法（与传统象棋一致：己方明将已现身时，过滤掉所有送将、将帅照面及未能应将的走法）
 */
export function getLegalMovesForPiece(state: GameState, piece: Piece): Coord[] {
  const pseudo = getPseudoLegalMovesForPiece(state, piece);
  const side = getApparentSide(piece);
  if (!findRevealedKing(state.board, side)) {
    return pseudo;
  }
  const from: Coord = { row: piece.row, col: piece.col };
  return pseudo.filter((to) => !wouldLeaveOwnKingInCheck(state, side, from, to));
}

export function getAllLegalMoves(
  state: GameState,
  side: Side
): Array<{ from: Coord; to: Coord; piece: Piece }> {
  if (state.winner || state.draw) return [];
  const result: Array<{ from: Coord; to: Coord; piece: Piece }> = [];
  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      if (!p || getApparentSide(p) !== side) continue;
      const targets = getLegalMovesForPiece(state, p);
      for (const to of targets) {
        result.push({ from: { row: r, col: c }, to, piece: p });
      }
    }
  }
  return result;
}

/** 用于判定「真捉」的兵种子力层级（车 > 炮/马 > 仕/相 > 兵） */
const CHASE_MATERIAL_TIER: Record<PieceType, number> = {
  king: 10000,
  chariot: 900,
  cannon: 450,
  horse: 450,
  advisor: 220,
  elephant: 220,
  soldier: 120,
};

/**
 * 轻量“捉子威胁”检测：只统计刚走动的那枚棋子在落点能合法吃到的敌方棋子。
 * 仅使用公开信息（暗子按初始半场归属判断敌我），不读取暗子真实身份；明将不计入“捉”（那是将军）。
 */
function getChaseTargetIds(state: GameState, piece: Piece): number[] {
  const side = getApparentSide(piece);
  const ids = new Set<number>();
  for (const to of getLegalMovesForPiece(state, piece)) {
    const target = state.board[to.row][to.col];
    if (!target) continue;
    // 己方半场暗子不计入长捉敌子目标
    if (getApparentSide(target) === side) continue;
    if (target.revealed && target.type === 'king') continue;
    ids.add(target.id);
  }
  return Array.from(ids);
}

/**
 * 真捉检测（仅用于判定「一将一捉」禁止着法，严格只使用公开明子信息）：
 * 刚走动的己方明子（不含将/帅）对敌方已翻出的非将明子构成实质子力威胁：
 * - 低子力捉高子力（如炮/马捉车、兵/仕/相捉车炮马），或
 * - 吃掉目标后该格不受敌方保护（捉无根明子）。
 */
function getTrueChaseTargetIds(state: GameState, piece: Piece): number[] {
  if (!piece.revealed || piece.type === 'king') return [];
  const side = piece.owner;
  const enemy = oppositeSide(side);
  const attackerTier = CHASE_MATERIAL_TIER[piece.type];
  const ids = new Set<number>();
  const board = state.board;

  for (const to of getLegalMovesForPiece(state, piece)) {
    const target = board[to.row][to.col];
    if (!target || !target.revealed || target.owner !== enemy || target.type === 'king') {
      continue;
    }
    if (attackerTier < CHASE_MATERIAL_TIER[target.type]) {
      ids.add(target.id);
      continue;
    }
    // 同级或高捉低：模拟吃子落点后检测是否受敌方保护（无根即为真捉）
    const origRow = piece.row;
    const origCol = piece.col;
    board[origRow][origCol] = null;
    board[to.row][to.col] = piece;
    piece.row = to.row;
    piece.col = to.col;
    const defended = isSquareAttackedBySide(state, to.row, to.col, enemy);
    piece.row = origRow;
    piece.col = origCol;
    board[origRow][origCol] = piece;
    board[to.row][to.col] = target;
    if (!defended) {
      ids.add(target.id);
    }
  }
  return Array.from(ids);
}

interface CycleMove {
  moverSide: Side;
  gaveCheck: boolean;
  chaseTargets: number[];
  trueChaseTargets: number[];
}

interface RepetitionOutcome {
  winner: Side | null;
  draw: boolean;
  kind: RepetitionRuleKind;
  reason: string;
  chaseActor?: string;
  perpetualLabel?: '长将' | '一将一捉';
}

/** 求一组走法中“每一步都威胁到的同一敌方棋子”，没有则返回 null */
function commonTargetId(lists: number[][]): number | null {
  if (lists.length === 0) return null;
  let common = new Set(lists[0]);
  for (let i = 1; i < lists.length && common.size > 0; i++) {
    const next = new Set(lists[i]);
    common = new Set(Array.from(common).filter((id) => next.has(id)));
  }
  if (common.size === 0) return null;
  return Array.from(common)[0];
}

function commonChaseTarget(moves: CycleMove[]): number | null {
  return commonTargetId(moves.map((m) => m.chaseTargets));
}

function isCheckAndChase(moves: CycleMove[]): boolean {
  if (moves.length < 2) return false;
  const checkMoves = moves.filter((m) => m.gaveCheck);
  const nonCheckMoves = moves.filter((m) => !m.gaveCheck);
  if (checkMoves.length === 0 || nonCheckMoves.length === 0) return false;
  return commonTargetId(nonCheckMoves.map((m) => m.trueChaseTargets)) !== null;
}

/** 根据重复循环内的走法序列判定重复类型（长将 / 一将一捉 / 长捉 / 普通重复） */
function classifyRepetitionCycle(cycleMoves: CycleMove[]): RepetitionOutcome {
  const redMoves = cycleMoves.filter((move) => move.moverSide === 'red');
  const blackMoves = cycleMoves.filter((move) => move.moverSide === 'black');
  const redAllCheck = redMoves.length > 0 && redMoves.every((move) => move.gaveCheck);
  const blackAllCheck = blackMoves.length > 0 && blackMoves.every((move) => move.gaveCheck);
  const redCheckAndChase = !redAllCheck && isCheckAndChase(redMoves);
  const blackCheckAndChase = !blackAllCheck && isCheckAndChase(blackMoves);
  const redPerpetualAttack = redAllCheck || redCheckAndChase;
  const blackPerpetualAttack = blackAllCheck || blackCheckAndChase;

  if (redPerpetualAttack && blackPerpetualAttack) {
    return {
      winner: null,
      draw: true,
      kind: 'draw_perpetual_check',
      reason: redAllCheck && blackAllCheck ? '双方长将不变，判和。' : '双方长打不变，判和。',
    };
  }
  if (redPerpetualAttack) {
    const label: '长将' | '一将一捉' = redAllCheck ? '长将' : '一将一捉';
    return {
      winner: 'black',
      draw: false,
      kind: 'lose_perpetual_check',
      reason: `红方${label}不变，判红方负！`,
      perpetualLabel: label,
    };
  }
  if (blackPerpetualAttack) {
    const label: '长将' | '一将一捉' = blackAllCheck ? '长将' : '一将一捉';
    return {
      winner: 'red',
      draw: false,
      kind: 'lose_perpetual_check',
      reason: `黑方${label}不变，判黑方负！`,
      perpetualLabel: label,
    };
  }

  const redChase = commonChaseTarget(redMoves);
  const blackChase = commonChaseTarget(blackMoves);
  if (redChase !== null || blackChase !== null) {
    const chaseText =
      redChase !== null && blackChase !== null
        ? '双方长捉'
        : redChase !== null
          ? '红方长捉'
          : '黑方长捉';
    return {
      winner: null,
      draw: true,
      kind: 'draw_perpetual_chase',
      reason: `${chaseText}不变，判和。`,
      chaseActor: chaseText,
    };
  }

  return {
    winner: null,
    draw: true,
    kind: 'draw_repetition',
    reason: '同一局面三次出现，判和。',
  };
}

/**
 * 重复局面裁决：
 * - 循环内一方每步都将军，或一将一捉（将与真捉同一敌方明子交替）→ 仅在违规方自己走出构成重复的一步时判违规方负（不在防守方回合直接判负，给违规方变着机会）；双方都长打 → 判和。
 * - 一方每步都威胁同一敌子 → 长捉判和；双方都长捉 → 判和。
 * - 其余重复（长兑/长拦/长跟/普通循环）→ 判和。
 */
function adjudicateRepetition(
  state: GameState,
  currentMove: CycleMove
): RepetitionOutcome | null {
  const keys = state.positionKeys;
  if (keys.length === 0) return null;
  const currentKey = keys[keys.length - 1];
  const first = keys.indexOf(currentKey);
  if (first < 0) return null;

  let occurrences = 0;
  for (const key of keys) {
    if (key === currentKey) occurrences++;
  }
  if (occurrences < REPETITION_LIMIT) return null;

  const cycleMoves: CycleMove[] = state.history.slice(first).map((move) => ({
    moverSide: move.moverSide,
    gaveCheck: move.gaveCheck,
    chaseTargets: move.chaseTargets,
    trueChaseTargets: move.trueChaseTargets ?? [],
  }));
  cycleMoves.push(currentMove);

  const outcome = classifyRepetitionCycle(cycleMoves);
  if (
    outcome.kind === 'lose_perpetual_check' &&
    outcome.winner &&
    oppositeSide(outcome.winner) !== currentMove.moverSide
  ) {
    return null;
  }

  return outcome;
}

function isRepetitionRuleKind(kind: GameEvent['kind'] | undefined): kind is RepetitionRuleKind {
  return (
    kind === 'lose_perpetual_check' ||
    kind === 'draw_perpetual_check' ||
    kind === 'draw_perpetual_chase' ||
    kind === 'draw_repetition'
  );
}

/**
 * 重复局面与自然限着提前预警（仅使用公开信息，绝不泄漏暗子身份）：
 * 1. 下一步立刻触发（imminent，提前 1 步）：检测当前轮走方所有明子无吃子合法走法，
 *    找出走完会立刻触发三次重复/长将/长捉裁决的走法，或即将触发 120 步自然限着。
 * 2. 提前多步预警（upcoming，提前 2~4+ 步）：当前局面已重复 2/3 次时立刻按循环性质
 *    分类预警（长将判负 / 双方长将 / 长捉 / 三次重复），或在距离自然限着 ≤ 10 步时提示。
 */
export function getRuleWarning(state: GameState): RuleWarning | null {
  if (state.winner || state.draw) return null;

  const keys = state.positionKeys ?? [];
  const keyCounts = new Map<string, number>();
  const keyFirstIndex = new Map<string, number>();
  let hasRepeatedKey = false;

  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const count = (keyCounts.get(k) ?? 0) + 1;
    keyCounts.set(k, count);
    if (!keyFirstIndex.has(k)) {
      keyFirstIndex.set(k, i);
    }
    if (count >= REPETITION_LIMIT - 1) {
      hasRepeatedKey = true;
    }
  }

  // 1. 检测当前轮走方是否存在“走一步就立即触发重复裁决”的合法走法
  const triggerMoves: RepetitionTriggerMove[] = [];
  if (hasRepeatedKey) {
    const nextTurn = oppositeSide(state.turn);
    const variant = getGameVariant(state);
    const variantSuffix = variant === 'mixed' ? '' : `|v:${variant}`;
    const palaceSuffix = `${palaceKeyPart(state.palaces.red)}|${palaceKeyPart(state.palaces.black)}${variantSuffix}`;
    const baseCells: string[] = new Array(BOARD_ROWS * BOARD_COLS);
    for (let r = 0; r < BOARD_ROWS; r++) {
      for (let c = 0; c < BOARD_COLS; c++) {
        const p = state.board[r][c];
        baseCells[r * BOARD_COLS + c] = p ? pieceCellKey(p, r, c) : '.';
      }
    }

    const legalMoves = getAllLegalMoves(state, state.turn);
    for (const move of legalMoves) {
      // 翻暗子或吃子绝对不可能回到历史局面，跳过后同时保证零暗子信息泄漏
      if (!move.piece.revealed) continue;
      if (state.board[move.to.row][move.to.col] !== null) continue;

      const fromIdx = move.from.row * BOARD_COLS + move.from.col;
      const toIdx = move.to.row * BOARD_COLS + move.to.col;
      const origFrom = baseCells[fromIdx];
      const origTo = baseCells[toIdx];

      baseCells[fromIdx] = '.';
      baseCells[toIdx] = pieceCellKey(move.piece, move.to.row, move.to.col);
      const candidateKey = `${nextTurn}|${baseCells.join(';')}|${palaceSuffix}`;

      baseCells[fromIdx] = origFrom;
      baseCells[toIdx] = origTo;

      if ((keyCounts.get(candidateKey) ?? 0) < REPETITION_LIMIT - 1) {
        continue;
      }

      const sim = applyMove(state, move.from, move.to);
      const firstEvent = sim.lastEvents[0];
      if ((sim.winner || sim.draw) && isRepetitionRuleKind(firstEvent?.kind)) {
        let chaseActor: string | undefined;
        let perpetualLabel: '长将' | '一将一捉' | undefined;
        if (
          firstEvent.kind === 'draw_perpetual_chase' ||
          firstEvent.kind === 'lose_perpetual_check'
        ) {
          const firstIdx = keyFirstIndex.get(candidateKey) ?? 0;
          const classified = classifyRepetitionCycle(
            sim.history.slice(firstIdx).map((m) => ({
              moverSide: m.moverSide,
              gaveCheck: m.gaveCheck,
              chaseTargets: m.chaseTargets,
              trueChaseTargets: m.trueChaseTargets ?? [],
            }))
          );
          chaseActor = classified.chaseActor;
          perpetualLabel = classified.perpetualLabel;
        }
        triggerMoves.push({
          from: move.from,
          to: move.to,
          kind: firstEvent.kind,
          winner: sim.winner,
          reason: sim.winReason ?? sim.drawReason ?? firstEvent.detail,
          chaseActor,
          perpetualLabel,
        });
      }
    }
  }

  const pliesSinceProgress = Math.max(0, state.moveCount - (state.lastProgressPly ?? 0));
  const remainingPlies = NATURAL_LIMIT_PLIES - pliesSinceProgress;

  // 优先级 1：下一步即触发重复局面规则（长将判负 > 双方长将 > 长捉 > 普通三次重复）
  if (triggerMoves.length > 0) {
    const priorityOf = (m: RepetitionTriggerMove): number => {
      if (m.kind === 'lose_perpetual_check') {
        return m.winner !== state.turn ? 5 : 4;
      }
      if (m.kind === 'draw_perpetual_check') return 3;
      if (m.kind === 'draw_perpetual_chase') return 2;
      return 1;
    };
    const primary = triggerMoves.reduce((best, cur) =>
      priorityOf(cur) > priorityOf(best) ? cur : best
    );
    return {
      kind: primary.kind,
      urgency: 'imminent',
      tone: primary.kind === 'lose_perpetual_check' ? 'danger' : 'warning',
      losingSide: primary.winner ? oppositeSide(primary.winner) : null,
      repetitionCount: REPETITION_LIMIT - 1,
      chaseActor: primary.chaseActor,
      perpetualLabel: primary.perpetualLabel,
      triggerMoves,
    };
  }

  // 优先级 2：下一步无吃子或翻子即触发自然限着判和
  if (remainingPlies === 1) {
    return {
      kind: 'draw_natural_limit',
      urgency: 'imminent',
      tone: 'warning',
      losingSide: null,
      remainingPlies: 1,
      triggerMoves: [],
    };
  }

  // 优先级 3：当前局面已出现 2 次（提前 2~4+ 步预警整个重复循环）
  if (keys.length > 0) {
    const currentKey = keys[keys.length - 1];
    const currentCount = keyCounts.get(currentKey) ?? 0;
    if (currentCount >= REPETITION_LIMIT - 1) {
      const firstIdx = keyFirstIndex.get(currentKey) ?? 0;
      const cycleMoves: CycleMove[] = state.history.slice(firstIdx).map((move) => ({
        moverSide: move.moverSide,
        gaveCheck: move.gaveCheck,
        chaseTargets: move.chaseTargets,
        trueChaseTargets: move.trueChaseTargets ?? [],
      }));
      const outcome =
        cycleMoves.length > 0
          ? classifyRepetitionCycle(cycleMoves)
          : {
              winner: null,
              draw: true,
              kind: 'draw_repetition' as RepetitionRuleKind,
              reason: '同一局面三次出现，判和。',
            };
      return {
        kind: outcome.kind,
        urgency: 'upcoming',
        tone: outcome.kind === 'lose_perpetual_check' ? 'danger' : 'warning',
        losingSide: outcome.winner ? oppositeSide(outcome.winner) : null,
        repetitionCount: currentCount,
        chaseActor: outcome.chaseActor,
        perpetualLabel: outcome.perpetualLabel,
        triggerMoves: [],
      };
    }
  }

  // 优先级 4：距离自然限着判和剩余 ≤ 10 步（5 回合）
  if (remainingPlies > 0 && remainingPlies <= NATURAL_LIMIT_WARN_PLIES) {
    return {
      kind: 'draw_natural_limit',
      urgency: 'upcoming',
      tone: 'warning',
      losingSide: null,
      remainingPlies,
      triggerMoves: [],
    };
  }

  return null;
}

export function applyMove(state: GameState, from: Coord, to: Coord): GameState {
  if (state.winner || state.draw) return state;
  const movingOrig = state.board[from.row]?.[from.col];
  if (!movingOrig || getApparentSide(movingOrig) !== state.turn) {
    throw new Error('Illegal move: no controllable piece at source.');
  }
  const legal = getLegalMovesForPiece(state, movingOrig);
  if (!legal.some((m) => m.row === to.row && m.col === to.col)) {
    throw new Error('Illegal move: target square is not reachable.');
  }

  const next = cloneState(state);
  const moverSide = state.turn;
  const piece = next.board[from.row][from.col]!;
  const target = next.board[to.row][to.col];

  const wasDark = !piece.revealed;
  const targetWasDark = target ? !target.revealed : false;
  const isFlyingGeneral =
    piece.revealed &&
    piece.type === 'king' &&
    target !== null &&
    target.revealed &&
    target.type === 'king' &&
    (Math.abs(from.row - to.row) > 1 || Math.abs(from.col - to.col) > 1);

  // 执行移动与吃子
  next.board[from.row][from.col] = null;
  piece.row = to.row;
  piece.col = to.col;
  piece.revealed = true;
  next.board[to.row][to.col] = piece;

  const betrayal = wasDark && piece.owner !== moverSide;
  const events: GameEvent[] = [];

  // 处理被吃棋子
  let capturedSummary: MoveRecord['captured'] = null;
  if (target) {
    target.revealed = true;
    next.captured[target.owner].push(target);
    capturedSummary = {
      id: target.id,
      owner: target.owner,
      type: target.type,
      wasDark: targetWasDark,
      slotSide: target.slotSide,
    };
  }

  // 检查翻出老将 → 生成动态 3×3 九宫格
  let spawnedPalaceFor: Side | null = null;
  if (wasDark && piece.type === 'king' && !next.palaces[piece.owner]) {
    next.palaces[piece.owner] = computeDynamicPalace(to.row, to.col);
    spawnedPalaceFor = piece.owner;
    if (piece.owner === moverSide) {
      events.push({
        kind: 'palace_spawn_ally',
        title: `${pieceFullName(piece.owner, 'king')}现世！`,
        detail: `动态九宫格已在 (${to.row + 1}行${to.col + 1}列) 周边生成`,
        tone: 'gold',
      });
    } else {
      events.push({
        kind: 'palace_spawn_enemy',
        title: `惊天卧底！替对手翻出${pieceFullName(piece.owner, 'king')}！`,
        detail: `${sideName(piece.owner)}动态九宫格当场生成，归${sideName(piece.owner)}所有`,
        tone: 'chaos',
      });
    }
  } else if (wasDark) {
    if (piece.owner !== moverSide) {
      events.push({
        kind: 'flip_betrayal',
        title: `卧底反水！翻出【${pieceFullName(piece.owner, piece.type)}】`,
        detail: `归${sideName(piece.owner)}所有并停留在目标格`,
        tone: 'chaos',
      });
    } else {
      events.push({
        kind: 'flip_ally',
        title: `翻出【${pieceFullName(piece.owner, piece.type)}】`,
        detail: `${sideName(moverSide)}揭开暗子`,
        tone: 'info',
      });
    }
  }

  // 若吃掉暗子且非老将，公布被吃暗子的真实身份
  const ownSlotDarkCapture = Boolean(target && targetWasDark && target.slotSide === moverSide);
  if (target && targetWasDark && target.type !== 'king') {
    const selfEat = target.owner === moverSide;
    if (ownSlotDarkCapture) {
      events.push({
        kind: 'capture_dark_reveal',
        title: selfEat
          ? `误伤友军暗子【${pieceFullName(target.owner, target.type)}】`
          : `清理己方暗子卧底【${pieceFullName(target.owner, target.type)}】`,
        detail: selfEat
          ? '自吃己方暗子，结果吃掉了自家棋子'
          : '自吃己方暗子，顺手清除了潜伏的敌方卧底',
        tone: selfEat ? 'chaos' : 'info',
      });
    } else {
      events.push({
        kind: 'capture_dark_reveal',
        title: selfEat
          ? `误伤友军暗子【${pieceFullName(target.owner, target.type)}】`
          : `吃掉暗子【${pieceFullName(target.owner, target.type)}】`,
        detail: selfEat ? '竟然把己方潜伏在敌营的棋子吃掉了' : '敌方暗子身份已亮明',
        tone: selfEat ? 'chaos' : 'info',
      });
    }
  }

  // 胜负判定：吃将 / 盲吃暗将 / 误杀己方暗将 / 飞将
  if (target && target.type === 'king') {
    if (target.owner !== moverSide) {
      next.winner = moverSide;
      if (isFlyingGeneral) {
        next.winReason = `${sideName(moverSide)}飞将斩首，直接获胜！`;
        events.unshift({
          kind: 'win_flying_general',
          title: '将帅照面 · 飞将绝杀！',
          detail: next.winReason,
          tone: 'gold',
        });
      } else if (targetWasDark) {
        next.winReason = ownSlotDarkCapture
          ? `${sideName(moverSide)}自吃己方暗子盲狙敌方暗将【${pieceFullName(target.owner, 'king')}】，直接获胜！`
          : `${sideName(moverSide)}盲狙吃掉敌方暗将【${pieceFullName(target.owner, 'king')}】，直接获胜！`;
        events.unshift({
          kind: 'win_blind_king',
          title: '盲狙斩首！一击干掉对方暗将！',
          detail: next.winReason,
          tone: 'gold',
        });
      } else {
        next.winReason = `${sideName(moverSide)}吃掉${pieceFullName(target.owner, 'king')}，获得胜利！`;
        events.unshift({
          kind: 'win_capture_king',
          title: `${sideName(moverSide)}获胜！`,
          detail: next.winReason,
          tone: 'gold',
        });
      }
    } else {
      // 误杀己方暗将（藏在对方半场或自吃己方半场暗子）
      const opponent = oppositeSide(moverSide);
      next.winner = opponent;
      next.winReason = ownSlotDarkCapture
        ? `${sideName(moverSide)}自吃己方暗子误杀【${pieceFullName(target.owner, 'king')}】，大义灭亲直接判负！`
        : `${sideName(moverSide)}误杀己方暗子【${pieceFullName(target.owner, 'king')}】，大义灭亲直接判负！`;
      events.unshift({
        kind: 'lose_self_king',
        title: `误杀己方未翻出的${PIECE_LABELS[target.owner].king}！`,
        detail: next.winReason,
        tone: 'danger',
      });
    }
  }

  const nextTurn = oppositeSide(moverSide);
  next.turn = nextTurn;
  next.moveCount = state.moveCount + 1;

  // 计算将军状态
  next.inCheck = {
    red: isSideInCheck(next, 'red'),
    black: isSideInCheck(next, 'black'),
  };

  // 与传统象棋一致：判定绝杀（将死）或困毙（无合法走法）
  let checkmated = false;
  let stalemated = false;

  // 揭棋反水特例：走子方翻出敌方棋子，反而使己方明将自曝于敌方火力
  // （送将过滤只按暗子的公开身份预判，无法预知反水）。此时若走子方
  // 没有任何合法走法可以化解将军，立即判绝杀、对方获胜，无需等对方再走一步吃将。
  if (!next.winner && next.inCheck[moverSide]) {
    if (getAllLegalMoves(next, moverSide).length === 0) {
      next.winner = nextTurn;
      checkmated = true;
      next.winReason = `${pieceFullName(moverSide, 'king')}被将军且无任何解法，${sideName(nextTurn)}绝杀获胜！`;
      events.unshift({
        kind: 'win_checkmate',
        title: '绝杀将死！',
        detail: next.winReason,
        tone: 'gold',
      });
    }
  }

  // 揭棋特殊裁决：若轮走方能一步直接吃掉对方已翻出的明将（反水自曝、
  // 翻子随机出生照面等），立即判被吃将一方负，无需等轮走方实际吃将。
  let exposedBehead = false;
  let autoFlying = false;
  if (!next.winner) {
    const nextLegalMoves = getAllLegalMoves(next, nextTurn);
    const kingCapture = nextLegalMoves.find((m) => {
      const t = next.board[m.to.row][m.to.col];
      return Boolean(t && t.revealed && t.type === 'king' && t.owner !== nextTurn);
    });
    if (kingCapture) {
      next.winner = nextTurn;
      exposedBehead = true;
      if (kingCapture.piece.revealed && kingCapture.piece.type === 'king') {
        autoFlying = true;
        next.winReason = `将帅照面，${sideName(nextTurn)}可一步飞将斩首，${sideName(moverSide)}立即判负！`;
        events.unshift({
          kind: 'win_flying_general',
          title: '将帅照面 · 飞将绝杀！',
          detail: next.winReason,
          tone: 'gold',
        });
      } else {
        next.winReason = `${pieceFullName(moverSide, 'king')}直接暴露在${sideName(nextTurn)}火力下，${sideName(nextTurn)}可一步斩首，${sideName(moverSide)}立即判负！`;
        events.unshift({
          kind: 'win_exposed_king',
          title: '一步斩首！',
          detail: next.winReason,
          tone: 'gold',
        });
      }
    } else if (nextLegalMoves.length === 0) {
      next.winner = moverSide;
      if (next.inCheck[nextTurn]) {
        checkmated = true;
        next.winReason = `${sideName(moverSide)}绝杀将死${pieceFullName(nextTurn, 'king')}，${sideName(nextTurn)}无法防守，${sideName(moverSide)}获胜！`;
        events.unshift({
          kind: 'win_checkmate',
          title: '绝杀将死！',
          detail: next.winReason,
          tone: 'gold',
        });
      } else {
        stalemated = true;
        next.winReason = `${sideName(nextTurn)}无合法走法，${sideName(moverSide)}困毙获胜！`;
        events.unshift({
          kind: 'win_no_moves',
          title: '困毙获胜！',
          detail: next.winReason,
          tone: 'gold',
        });
      }
    } else if (next.inCheck[nextTurn]) {
      events.push({
        kind: 'check',
        title: `将军！${pieceFullName(nextTurn, 'king')}危急！`,
        detail: `${sideName(nextTurn)}必须立即应将化解杀机`,
        tone: 'danger',
      });
    }
  }

  const gaveCheck = next.inCheck[nextTurn];
  let chaseTargets: number[] = [];
  let trueChaseTargets: number[] = [];
  let repetitionOutcome: RepetitionOutcome | null = null;

  // 记录局面键；手工构造的测试局面首次走子时补上初始键
  if (next.positionKeys.length === 0) {
    next.positionKeys.push(positionKey(state));
  }
  next.positionKeys.push(positionKey(next));

  // 吃子或翻子才算“有进展”，用于自然限着
  const madeProgress = Boolean(target) || wasDark;
  next.lastProgressPly = madeProgress ? next.moveCount : (state.lastProgressPly ?? 0);

  if (!next.winner) {
    chaseTargets = betrayal ? [] : getChaseTargetIds(next, piece);
    trueChaseTargets = betrayal || gaveCheck ? [] : getTrueChaseTargetIds(next, piece);

    repetitionOutcome = adjudicateRepetition(next, {
      moverSide,
      gaveCheck,
      chaseTargets,
      trueChaseTargets,
    });
    if (repetitionOutcome) {
      if (repetitionOutcome.winner) {
        next.winner = repetitionOutcome.winner;
        next.winReason = repetitionOutcome.reason;
      } else {
        next.draw = true;
        next.drawReason = repetitionOutcome.reason;
      }
      const perpLabel = repetitionOutcome.perpetualLabel ?? '长将';
      events.unshift({
        kind: repetitionOutcome.kind,
        title: repetitionOutcome.winner
          ? `${sideName(oppositeSide(repetitionOutcome.winner))}${perpLabel}判负！`
          : '和棋',
        detail: repetitionOutcome.reason,
        tone: repetitionOutcome.winner ? 'danger' : 'info',
      });
    }

    if (
      !next.winner &&
      !next.draw &&
      next.moveCount - next.lastProgressPly >= NATURAL_LIMIT_PLIES
    ) {
      next.draw = true;
      next.drawReason = `连续 ${NATURAL_LIMIT_PLIES / 2} 回合无吃子且无翻子，自然限着判和。`;
      events.unshift({
        kind: 'draw_natural_limit',
        title: '自然限着 · 和棋',
        detail: next.drawReason,
        tone: 'info',
      });
    }
  }

  const moveNumber = next.moveCount;
  const fromText = `${from.row + 1},${from.col + 1}`;
  const toText = `${to.row + 1},${to.col + 1}`;
  let notation: string;
  if (wasDark) {
    notation = `${sideName(moverSide)}揭${SLOT_SHORT_LABEL[piece.slotType]}位(${fromText}→${toText}) 翻出${pieceFullName(piece.owner, piece.type)}`;
  } else {
    notation = `${pieceFullName(piece.owner, piece.type)} (${fromText}→${toText})`;
  }
  if (target) {
    notation += ` 吃${targetWasDark ? '暗' : ''}${pieceFullName(target.owner, target.type)}`;
  }
  if (betrayal) {
    notation += ' [反水]';
  }
  if (spawnedPalaceFor) {
    notation += ' [生成九宫]';
  }
  if (checkmated) {
    notation += ' [绝杀]';
  } else if (stalemated) {
    notation += ' [困毙]';
  } else if (autoFlying) {
    notation += ' [飞将]';
  } else if (exposedBehead) {
    notation += ' [自曝斩首]';
  } else if (next.draw) {
    notation += ' [和棋]';
  } else if (repetitionOutcome?.kind === 'lose_perpetual_check') {
    notation += ` [${repetitionOutcome.perpetualLabel ?? '长将'}判负]`;
  } else if (next.inCheck[nextTurn]) {
    notation += ' [将军]';
  }

  const record: MoveRecord = {
    moveNumber,
    from,
    to,
    moverSide,
    pieceId: piece.id,
    wasDark,
    slotType: piece.slotType,
    revealedOwner: piece.owner,
    revealedType: piece.type,
    betrayal,
    spawnedPalaceFor,
    captured: capturedSummary,
    flyingGeneral: isFlyingGeneral,
    gaveCheck,
    chaseTargets,
    trueChaseTargets,
    notation,
  };

  next.lastMove = record;
  next.history.push(record);
  next.lastEvents = events;

  return next;
}

/** Mulberry32 确定性 32 位伪随机数生成器，保证联机双方开局洗牌完全一致 */
export function createSeededRng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

export function generateMatchSeed(): number {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const buf = new Uint32Array(1);
    crypto.getRandomValues(buf);
    return buf[0] >>> 0;
  }
  return Math.floor(Math.random() * 0xffffffff) >>> 0;
}

export function createInitialStateFromSeed(
  seed: number,
  variant: GameVariant = 'mixed'
): GameState {
  return createInitialState(createSeededRng(seed), variant);
}

export function createResignState(state: GameState, resigningSide: Side): GameState {
  const next = cloneState(state);
  const winner = oppositeSide(resigningSide);
  const reason = `${sideName(resigningSide)}认输`;
  next.winner = winner;
  next.winReason = reason;
  next.draw = false;
  next.drawReason = null;
  next.lastEvents = [
    {
      kind: 'win_resign',
      title: `${sideName(winner)}胜`,
      detail: `${reason}，${sideName(winner)}获胜。`,
      tone: 'gold',
    },
  ];
  return next;
}

export function createAgreedDrawState(state: GameState): GameState {
  const next = cloneState(state);
  next.winner = null;
  next.winReason = null;
  next.draw = true;
  next.drawReason = '双方协议和棋';
  next.lastEvents = [
    {
      kind: 'draw_agreed',
      title: '协议和棋',
      detail: '双方同意和棋。',
      tone: 'info',
    },
  ];
  return next;
}

/** 统计尚未亮明身份的暗子池组成（用于界面提示 & AI 公平算牌） */
export function getRemainingHiddenPool(state: GameState): {
  total: number;
  bySide: Record<Side, number>;
  kingHidden: Record<Side, boolean>;
  pieces: Array<{ owner: Side; type: PieceType }>;
} {
  const pieces: Array<{ owner: Side; type: PieceType }> = [];
  const bySide: Record<Side, number> = { red: 0, black: 0 };
  const kingHidden: Record<Side, boolean> = { red: false, black: false };

  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      if (p && !p.revealed) {
        pieces.push({ owner: p.owner, type: p.type });
        bySide[p.owner]++;
        if (p.type === 'king') {
          kingHidden[p.owner] = true;
        }
      }
    }
  }

  return {
    total: pieces.length,
    bySide,
    kingHidden,
    pieces,
  };
}
