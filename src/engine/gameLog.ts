import {
  BOARD_COLS,
  BOARD_ROWS,
  NATURAL_LIMIT_PLIES,
  REPETITION_LIMIT,
  SLOT_SHORT_LABEL,
  applyMove,
  findRevealedKing,
  getAllLegalMoves,
  getApparentSide,
  getCheckingPieces,
  getGameVariant,
  pieceFullName,
  positionKey,
  sideName,
  variantName,
} from './rules';
import type {
  AiDifficulty,
  Coord,
  GameEvent,
  GameMode,
  GameState,
  GameVariant,
  MoveRecord,
  Palace,
  Piece,
  PieceType,
  Side,
} from './types';

export interface GameLogSessionMeta {
  mode: GameMode;
  variant?: GameVariant;
  difficulty: AiDifficulty;
  humanSide: Side;
  startedAt: string;
  exportedAt?: string;
}

export interface InitialPieceSnapshot {
  id: number;
  row: number;
  col: number;
  slotSide: Side;
  slotType: PieceType;
  owner: Side;
  type: PieceType;
}

export interface ReplayMoveEntry {
  moveNumber: number;
  from: Coord;
  to: Coord;
}

export interface GameLogReplayPayload {
  version: 1;
  meta: {
    mode: GameMode;
    variant?: GameVariant;
    difficulty: AiDifficulty;
    humanSide: Side;
    startedAt: string;
    exportedAt: string;
  };
  initialPieces: InitialPieceSnapshot[];
  moves: ReplayMoveEntry[];
  result: {
    moveCount: number;
    turn: Side;
    winner: Side | null;
    winReason: string | null;
    draw: boolean;
    drawReason: string | null;
    eventKinds: GameEvent['kind'][];
    finalPositionKey: string;
  };
}

export const REPLAY_JSON_BEGIN = '=== REPLAY_JSON_BEGIN ===';
export const REPLAY_JSON_END = '=== REPLAY_JSON_END ===';

const DIFFICULTY_LABEL: Record<AiDifficulty, string> = {
  easy: '入门',
  medium: '进阶',
  hard: '高手',
  master: '大师',
};

function formatCoord(coord: Coord): string {
  return `(${coord.row + 1},${coord.col + 1})[r${coord.row}c${coord.col}]`;
}

function formatPalace(palace: Palace | null): string {
  if (!palace) return '未生成';
  return `行${palace.minRow + 1}-${palace.maxRow + 1}, 列${palace.minCol + 1}-${palace.maxCol + 1} (出生点 ${formatCoord(palace.origin)})`;
}

function formatPieceDetail(piece: Piece): string {
  const realName = pieceFullName(piece.owner, piece.type);
  const slotName = `${sideName(piece.slotSide)}${SLOT_SHORT_LABEL[piece.slotType]}位`;
  const status = piece.revealed ? '明子' : `暗子(${slotName})`;
  return `#${piece.id} ${realName} [${status}] @ ${formatCoord({ row: piece.row, col: piece.col })}`;
}

export function extractInitialPieces(initialState: GameState): InitialPieceSnapshot[] {
  const pieces: InitialPieceSnapshot[] = [];
  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = initialState.board[r][c];
      if (!p) continue;
      pieces.push({
        id: p.id,
        row: p.row,
        col: p.col,
        slotSide: p.slotSide,
        slotType: p.slotType,
        owner: p.owner,
        type: p.type,
      });
    }
  }
  return pieces.sort((a, b) => a.id - b.id);
}

/**
 * 渲染带坐标的 9×10 文本棋盘（用于调试，暗子会同时标出初始半场与真实身份）
 * - 明子：`[红帅]` / `[黑車]`
 * - 暗子：`{r:黑将}` 表示红方半场暗子，真实身份为黑将；`{b:红俥}` 表示黑方半场暗子，真实身份为红俥
 * - 空位：`  .  `
 */
export function formatBoardAscii(state: GameState): string {
  const lines: string[] = [];
  const colHeader = '      ' + Array.from({ length: BOARD_COLS }, (_, c) => `列${c + 1}`.padEnd(8, ' ')).join('');
  lines.push(colHeader.trimEnd());

  for (let r = 0; r < BOARD_ROWS; r++) {
    if (r === 5) {
      lines.push('      -------------------- 楚 河   汉 界 --------------------');
    }
    const rowLabel = `行${String(r + 1).padStart(2, '0')}  `;
    const cells: string[] = [];
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      if (!p) {
        cells.push('   .    ');
      } else {
        const real = pieceFullName(p.owner, p.type);
        if (p.revealed) {
          cells.push(`[${real}]  `);
        } else {
          const slotTag = p.slotSide === 'red' ? 'r' : 'b';
          cells.push(`{${slotTag}:${real}}`);
        }
      }
    }
    lines.push(rowLabel + cells.join(' '));
  }
  return lines.join('\n');
}

function getRepetitionStats(state: GameState): {
  currentKey: string;
  occurrencePlies: number[];
} {
  const keys = state.positionKeys.length > 0 ? state.positionKeys : [positionKey(state)];
  const currentKey = keys[keys.length - 1];
  const occurrencePlies: number[] = [];
  keys.forEach((key, idx) => {
    if (key === currentKey) {
      occurrencePlies.push(idx);
    }
  });
  return { currentKey, occurrencePlies };
}

function formatMoveLine(move: MoveRecord): string {
  const tags: string[] = [];
  if (move.wasDark) tags.push(`翻暗子(${SLOT_SHORT_LABEL[move.slotType]}位→${pieceFullName(move.revealedOwner, move.revealedType)})`);
  if (move.betrayal) tags.push('反水');
  if (move.spawnedPalaceFor) tags.push(`生成${sideName(move.spawnedPalaceFor)}九宫`);
  if (move.captured) {
    tags.push(
      `吃${move.captured.wasDark ? '暗' : '明'}${pieceFullName(move.captured.owner, move.captured.type)}(#${move.captured.id})`
    );
  }
  if (move.flyingGeneral) tags.push('飞将');
  if (move.gaveCheck) tags.push('将军');
  if (move.chaseTargets.length > 0) tags.push(`捉子[#${move.chaseTargets.join(',#')}]`);

  const tagStr = tags.length > 0 ? ` | ${tags.join(', ')}` : '';
  return (
    `#${String(move.moveNumber).padStart(3, '0')} [${sideName(move.moverSide)}] ` +
    `棋子#${move.pieceId} ${formatCoord(move.from)} -> ${formatCoord(move.to)} | ` +
    `${move.notation}${tagStr}`
  );
}

export function buildReplayPayload(
  initialState: GameState,
  state: GameState,
  meta: GameLogSessionMeta
): GameLogReplayPayload {
  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  const variant = meta.variant ?? getGameVariant(state);
  return {
    version: 1,
    meta: {
      mode: meta.mode,
      variant,
      difficulty: meta.difficulty,
      humanSide: meta.humanSide,
      startedAt: meta.startedAt,
      exportedAt,
    },
    initialPieces: extractInitialPieces(initialState),
    moves: state.history.map((m) => ({
      moveNumber: m.moveNumber,
      from: { row: m.from.row, col: m.from.col },
      to: { row: m.to.row, col: m.to.col },
    })),
    result: {
      moveCount: state.moveCount,
      turn: state.turn,
      winner: state.winner,
      winReason: state.winReason,
      draw: state.draw,
      drawReason: state.drawReason,
      eventKinds: state.lastEvents.map((e) => e.kind),
      finalPositionKey: positionKey(state),
    },
  };
}

export function buildGameLogText(
  initialState: GameState,
  state: GameState,
  meta: GameLogSessionMeta
): string {
  const exportedAt = meta.exportedAt ?? new Date().toISOString();
  const payload = buildReplayPayload(initialState, state, { ...meta, exportedAt });

  // 为了在终局状态下也能诊断合法走法，临时清除终局标记进行走法统计
  const diagnosticState: GameState = {
    ...state,
    winner: null,
    draw: false,
  };
  const redLegalMoves = getAllLegalMoves(diagnosticState, 'red');
  const blackLegalMoves = getAllLegalMoves(diagnosticState, 'black');

  const findKingCaptureMoves = (
    moves: Array<{ from: Coord; to: Coord; piece: Piece }>,
    moverSide: Side
  ): string[] => {
    return moves
      .filter((m) => {
        const target = state.board[m.to.row][m.to.col];
        return Boolean(target && target.revealed && target.type === 'king' && target.owner !== moverSide);
      })
      .map(
        (m) =>
          `${formatPieceDetail(m.piece)} -> ${formatCoord(m.to)}`
      );
  };

  const redKingCaptures = findKingCaptureMoves(redLegalMoves, 'red');
  const blackKingCaptures = findKingCaptureMoves(blackLegalMoves, 'black');
  const redCheckers = getCheckingPieces(state, 'red');
  const blackCheckers = getCheckingPieces(state, 'black');
  const redKing = findRevealedKing(state.board, 'red');
  const blackKing = findRevealedKing(state.board, 'black');
  const repStats = getRepetitionStats(state);
  const pliesSinceProgress = state.moveCount - (state.lastProgressPly ?? 0);

  const statusText = state.draw
    ? `和棋 (${state.drawReason ?? '无原因'})`
    : state.winner
      ? `${sideName(state.winner)}胜 (${state.winReason ?? '无原因'})`
      : `对局进行中（轮到${sideName(state.turn)}）`;

  const modeText =
    meta.mode === 'pve'
      ? `人机对战 (玩家执${meta.humanSide === 'red' ? '红' : '黑'}, AI难度: ${DIFFICULTY_LABEL[meta.difficulty]})`
      : meta.mode === 'online'
        ? `好友联机 (本地执${meta.humanSide === 'red' ? '红' : '黑'})`
        : '双人同屏';

  const variant = meta.variant ?? getGameVariant(state);
  const variantDesc =
    variant === 'faction'
      ? `${variantName(variant)}（己方半场只出己子，不可吃己方暗子，动态九宫不变）`
      : `${variantName(variant)}（全盘32子混洗，可吃任意暗子，动态九宫）`;

  const sections: string[] = [];

  sections.push(
    [
      '============================================================',
      '动态九宫揭棋 · 对局调试日志',
      '============================================================',
      `开局时间: ${meta.startedAt}`,
      `导出时间: ${exportedAt}`,
      `玩法变体: ${variantDesc}`,
      `对局模式: ${modeText}`,
      `当前步数: ${state.moveCount}`,
      `当前轮走: ${sideName(state.turn)}`,
      `对局结果: ${statusText}`,
      `自然限着: 距上次吃子/翻子 ${pliesSinceProgress} 步 (上限 ${NATURAL_LIMIT_PLIES} 步)`,
      `重复局面: 当前局面出现 ${repStats.occurrencePlies.length} 次 (上限 ${REPETITION_LIMIT} 次, 出现于第 [${repStats.occurrencePlies.join(', ')}] 步)`,
    ].join('\n')
  );

  // 终局/最近事件与胜负判定诊断
  const eventLines =
    state.lastEvents.length > 0
      ? state.lastEvents.map((e, i) => `  ${i + 1}. [${e.kind}] ${e.title} — ${e.detail}`)
      : ['  (无事件)'];

  const formatSampleMoves = (
    moves: Array<{ from: Coord; to: Coord; piece: Piece }>
  ): string => {
    if (moves.length === 0) return '无合法走法';
    const limit = 12;
    const sample = moves
      .slice(0, limit)
      .map((m) => `#${m.piece.id}${formatCoord(m.from)}->${formatCoord(m.to)}`)
      .join('; ');
    return moves.length > limit ? `${sample} ... (共 ${moves.length} 步)` : sample;
  };

  sections.push(
    [
      '------------------------------------------------------------',
      '1. 胜负判定与盘面诊断',
      '------------------------------------------------------------',
      '最近事件 (lastEvents):',
      ...eventLines,
      `红帅状态: ${redKing ? `已翻出 @ ${formatCoord({ row: redKing.row, col: redKing.col })}` : '未翻出或已被吃'} | 九宫: ${formatPalace(state.palaces.red)}`,
      `黑将状态: ${blackKing ? `已翻出 @ ${formatCoord({ row: blackKing.row, col: blackKing.col })}` : '未翻出或已被吃'} | 九宫: ${formatPalace(state.palaces.black)}`,
      `红方被将军: ${state.inCheck.red ? '是' : '否'}${redCheckers.length > 0 ? ` | 攻击子: ${redCheckers.map(formatPieceDetail).join('; ')}` : ''}`,
      `黑方被将军: ${state.inCheck.black ? '是' : '否'}${blackCheckers.length > 0 ? ` | 攻击子: ${blackCheckers.map(formatPieceDetail).join('; ')}` : ''}`,
      `红方盘面合法走法数: ${redLegalMoves.length} (${formatSampleMoves(redLegalMoves)})`,
      `黑方盘面合法走法数: ${blackLegalMoves.length} (${formatSampleMoves(blackLegalMoves)})`,
      `红方可一步吃黑将走法: ${redKingCaptures.length > 0 ? redKingCaptures.join('; ') : '无'}`,
      `黑方可一步吃红帅走法: ${blackKingCaptures.length > 0 ? blackKingCaptures.join('; ') : '无'}`,
    ].join('\n')
  );

  // 当前盘面图示与存活/被吃明细
  const alivePieces: Piece[] = [];
  for (let r = 0; r < BOARD_ROWS; r++) {
    for (let c = 0; c < BOARD_COLS; c++) {
      const p = state.board[r][c];
      if (p) alivePieces.push(p);
    }
  }
  alivePieces.sort((a, b) => a.id - b.id);

  const capturedRedText =
    state.captured.red.length > 0
      ? state.captured.red.map((p) => `#${p.id}${pieceFullName(p.owner, p.type)}`).join(', ')
      : '无';
  const capturedBlackText =
    state.captured.black.length > 0
      ? state.captured.black.map((p) => `#${p.id}${pieceFullName(p.owner, p.type)}`).join(', ')
      : '无';

  sections.push(
    [
      '------------------------------------------------------------',
      '2. 当前盘面快照 (明子:[红帅]  暗子:{r/b:真实身份})',
      '------------------------------------------------------------',
      formatBoardAscii(state),
      '',
      `已吃红子 (${state.captured.red.length}): ${capturedRedText}`,
      `已吃黑子 (${state.captured.black.length}): ${capturedBlackText}`,
      '',
      `盘面存活棋子明细 (${alivePieces.length}):`,
      ...alivePieces.map(
        (p) => `  - ${formatPieceDetail(p)} | 表观归属:${sideName(getApparentSide(p))}`
      ),
    ].join('\n')
  );

  // 完整走子记录
  sections.push(
    [
      '------------------------------------------------------------',
      `3. 走子记录 (共 ${state.history.length} 步)`,
      '------------------------------------------------------------',
      ...(state.history.length > 0 ? state.history.map(formatMoveLine) : ['(尚未走子)']),
    ].join('\n')
  );

  // 开局 32 子初始布局
  sections.push(
    [
      '------------------------------------------------------------',
      '4. 开局 32 子初始暗子布局',
      '------------------------------------------------------------',
      ...payload.initialPieces.map(
        (p) =>
          `  #${String(p.id).padStart(2, '0')} ${formatCoord({ row: p.row, col: p.col })} ` +
          `初始位:${sideName(p.slotSide)}${SLOT_SHORT_LABEL[p.slotType]} -> 真实:${pieceFullName(p.owner, p.type)}`
      ),
    ].join('\n')
  );

  // 机器可复现 JSON 区块
  sections.push(
    [
      '------------------------------------------------------------',
      '5. 可复现数据 (JSON)',
      '------------------------------------------------------------',
      REPLAY_JSON_BEGIN,
      JSON.stringify(payload, null, 2),
      REPLAY_JSON_END,
    ].join('\n')
  );

  return sections.join('\n\n') + '\n';
}

export function buildGameLogFilename(state: GameState, now: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = [
    now.getFullYear(),
    pad(now.getMonth() + 1),
    pad(now.getDate()),
    '-',
    pad(now.getHours()),
    pad(now.getMinutes()),
    pad(now.getSeconds()),
  ].join('');

  const outcome = state.draw
    ? 'draw'
    : state.winner
      ? `${state.winner}-win`
      : 'ongoing';

  return `jieqi-log-${stamp}-m${state.moveCount}-${outcome}.txt`;
}

/**
 * 从日志文本中提取可复现 JSON 并重放对局，便于在单元测试中直接粘贴用户日志复现问题
 */
export function parseReplayPayloadFromLog(logText: string): GameLogReplayPayload {
  const startIdx = logText.indexOf(REPLAY_JSON_BEGIN);
  const endIdx = logText.indexOf(REPLAY_JSON_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    throw new Error('Log text does not contain a valid REPLAY_JSON block.');
  }
  const jsonStr = logText.slice(startIdx + REPLAY_JSON_BEGIN.length, endIdx).trim();
  return JSON.parse(jsonStr) as GameLogReplayPayload;
}

export function replayFromPayload(payload: GameLogReplayPayload): GameState {
  const board: (Piece | null)[][] = Array.from({ length: BOARD_ROWS }, () =>
    Array<Piece | null>(BOARD_COLS).fill(null)
  );
  for (const snap of payload.initialPieces) {
    board[snap.row][snap.col] = {
      id: snap.id,
      owner: snap.owner,
      type: snap.type,
      slotSide: snap.slotSide,
      slotType: snap.slotType,
      revealed: false,
      row: snap.row,
      col: snap.col,
    };
  }

  let state: GameState = {
    board,
    turn: 'red',
    variant: payload.meta.variant ?? 'mixed',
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

  for (const move of payload.moves) {
    state = applyMove(state, move.from, move.to);
  }
  return state;
}
