import {
  buildGameLogFilename,
  buildGameLogText,
  type GameLogSessionMeta,
} from '../engine/gameLog';
import {
  applyMove,
  BOARD_COLS,
  BOARD_ROWS,
  createAgreedDrawState,
  createResignState,
  getGameVariant,
  INITIAL_SLOTS,
  oppositeSide,
  positionKey,
  sideName,
  variantName,
} from '../engine/rules';
import type {
  AiDifficulty,
  Coord,
  GameEventKind,
  GameMode,
  GameState,
  GameVariant,
  MoveRecord,
  Piece,
  PieceType,
  Side,
} from '../engine/types';

export const GAME_RECORD_VERSION = 1 as const;
export const GAME_RECORD_EXPORT_SCHEMA = 'random-king-jieqi-records-v1' as const;

export interface GameRecordBatchExportOptions {
  exportedAt?: Date | number;
  /** 是否保留联机对局的双方玩家信息（昵称 / UID），默认 false 以保护隐私 */
  includePlayers?: boolean;
  /** 可选标注导出时的筛选分类 */
  filter?: string;
  /** 可选标注数据来源 */
  source?: string;
}

export interface GameRecordBatchExportPayload {
  schema: typeof GAME_RECORD_EXPORT_SCHEMA;
  version: typeof GAME_RECORD_VERSION;
  exportedAt: string;
  count: number;
  filter?: string;
  source?: string;
  records: GameRecord[];
}

export interface PlayerInfo {
  name?: string;
  uid?: string;
}

const MAX_PLAYER_NAME_LEN = 32;
const MAX_PLAYER_UID_LEN = 48;

export function normalizePlayerInfo(raw: unknown): PlayerInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  let name: string | undefined;
  if (typeof obj.name === 'string') {
    const trimmed = obj.name.trim().slice(0, MAX_PLAYER_NAME_LEN);
    if (trimmed.length > 0) name = trimmed;
  }
  let uid: string | undefined;
  if (typeof obj.uid === 'string') {
    const trimmed = obj.uid.trim().slice(0, MAX_PLAYER_UID_LEN);
    if (trimmed.length > 0) uid = trimmed;
  } else if (typeof obj.uid === 'number' && Number.isFinite(obj.uid) && obj.uid >= 0) {
    uid = String(Math.floor(obj.uid)).slice(0, MAX_PLAYER_UID_LEN);
  }
  if (!name && !uid) return undefined;
  const info: PlayerInfo = {};
  if (name) info.name = name;
  if (uid) info.uid = uid;
  return info;
}

export function formatPlayerLabel(
  player: PlayerInfo | undefined,
  fallback: string,
  includeUid = false
): string {
  if (!player) return fallback;
  if (player.name) {
    return includeUid && player.uid ? `${player.name} (${player.uid})` : player.name;
  }
  if (player.uid) {
    return `UID:${player.uid}`;
  }
  return fallback;
}

/**
 * 仅当 uid 为纯数字 B 站 mid 时返回个人主页链接；应用级 openid 等非数字标识返回 null
 */
export function getBilibiliSpaceUrl(uid: string | undefined): string | null {
  if (typeof uid !== 'string') return null;
  const trimmed = uid.trim();
  if (!/^[1-9]\d{0,19}$/.test(trimmed)) return null;
  return `https://space.bilibili.com/${trimmed}`;
}

export interface GameRecordSummary {
  id: string;
  v: typeof GAME_RECORD_VERSION;
  mode: GameMode;
  variant: GameVariant;
  difficulty?: AiDifficulty;
  humanSide: Side;
  startedAt: number;
  endedAt: number;
  moveCount: number;
  winner: Side | null;
  draw: boolean;
  endKind?: GameEventKind;
  endReason: string;
  /** 是否已收藏（收藏的棋谱在超出数量上限时不会被自动淘汰） */
  favorite?: boolean;
  /** 联机对局红方玩家信息（昵称 / UID） */
  redPlayer?: PlayerInfo;
  /** 联机对局黑方玩家信息（昵称 / UID） */
  blackPlayer?: PlayerInfo;
}

export interface GameRecord extends GameRecordSummary {
  /** 32 字节紧凑编码：按 INITIAL_SLOTS 顺序记录每枚初始暗子的真实阵营与兵种 */
  init: string;
  /** 4 * N 字节紧凑编码：每步 4 位数字 fromRow,fromCol,toRow,toCol */
  mv: string;
  /** 若以认输终局，记录认输方（向后兼容：未提供时可由 winner 反推） */
  resignedSide?: Side;
}

export interface CreateGameRecordOptions {
  id?: string;
  mode: GameMode;
  difficulty: AiDifficulty;
  humanSide: Side;
  startedAt: string | number;
  endedAt?: string | number;
  endReason?: string;
  redPlayer?: PlayerInfo;
  blackPlayer?: PlayerInfo;
}

const RED_TYPE_TO_CODE: Record<PieceType, string> = {
  king: 'K',
  advisor: 'A',
  elephant: 'E',
  horse: 'H',
  chariot: 'R',
  cannon: 'C',
  soldier: 'P',
};

const BLACK_TYPE_TO_CODE: Record<PieceType, string> = {
  king: 'k',
  advisor: 'a',
  elephant: 'e',
  horse: 'h',
  chariot: 'r',
  cannon: 'c',
  soldier: 'p',
};

const CODE_TO_IDENTITY: Record<string, { owner: Side; type: PieceType }> = {
  K: { owner: 'red', type: 'king' },
  A: { owner: 'red', type: 'advisor' },
  E: { owner: 'red', type: 'elephant' },
  H: { owner: 'red', type: 'horse' },
  R: { owner: 'red', type: 'chariot' },
  C: { owner: 'red', type: 'cannon' },
  P: { owner: 'red', type: 'soldier' },
  k: { owner: 'black', type: 'king' },
  a: { owner: 'black', type: 'advisor' },
  e: { owner: 'black', type: 'elephant' },
  h: { owner: 'black', type: 'horse' },
  r: { owner: 'black', type: 'chariot' },
  c: { owner: 'black', type: 'cannon' },
  p: { owner: 'black', type: 'soldier' },
};

const VALID_MODES = new Set<GameMode>(['pve', 'pvp', 'online']);
const VALID_VARIANTS = new Set<GameVariant>(['mixed', 'faction']);
const VALID_DIFFICULTIES = new Set<AiDifficulty>(['easy', 'medium', 'hard', 'master']);
const VALID_SIDES = new Set<Side>(['red', 'black']);

function toEpochMs(value: string | number | undefined, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return fallback;
}

export function generateRecordId(nowMs = Date.now(), randomFn: () => number = Math.random): string {
  const timePart = Math.max(0, Math.floor(nowMs)).toString(36);
  const randPart = Math.floor(randomFn() * 1679616)
    .toString(36)
    .padStart(4, '0');
  return `${timePart}_${randPart}`;
}

/**
 * 将开局 32 枚暗子的真实身份按 INITIAL_SLOTS 顺序编码为 32 字符紧凑串
 */
export function encodeInitialPieces(initialState: GameState): string {
  const chars: string[] = [];
  for (let i = 0; i < INITIAL_SLOTS.length; i++) {
    const slot = INITIAL_SLOTS[i];
    const piece = initialState.board[slot.row]?.[slot.col];
    if (!piece) {
      throw new Error(`Missing initial piece at slot ${i} (${slot.row},${slot.col})`);
    }
    const map = piece.owner === 'red' ? RED_TYPE_TO_CODE : BLACK_TYPE_TO_CODE;
    chars.push(map[piece.type]);
  }
  return chars.join('');
}

/**
 * 从 32 字符紧凑串恢复开局初始 GameState
 */
export function decodeInitialState(init: string, variant: GameVariant): GameState {
  if (typeof init !== 'string' || init.length !== INITIAL_SLOTS.length) {
    throw new Error(`Invalid encoded initial board length: ${init?.length ?? 0}`);
  }

  const board: (Piece | null)[][] = Array.from({ length: BOARD_ROWS }, () =>
    Array<Piece | null>(BOARD_COLS).fill(null)
  );

  for (let i = 0; i < INITIAL_SLOTS.length; i++) {
    const code = init[i];
    const identity = CODE_TO_IDENTITY[code];
    if (!identity) {
      throw new Error(`Invalid piece identity code '${code}' at slot ${i}`);
    }
    const slot = INITIAL_SLOTS[i];
    board[slot.row][slot.col] = {
      id: i + 1,
      owner: identity.owner,
      type: identity.type,
      slotSide: slot.slotSide,
      slotType: slot.slotType,
      revealed: false,
      row: slot.row,
      col: slot.col,
    };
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

/**
 * 将走子历史编码为连续 4 位坐标串：fromRow,fromCol,toRow,toCol
 */
export function encodeMoves(history: Pick<MoveRecord, 'from' | 'to'>[]): string {
  const parts: string[] = [];
  for (let i = 0; i < history.length; i++) {
    const m = history[i];
    parts.push(`${m.from.row}${m.from.col}${m.to.row}${m.to.col}`);
  }
  return parts.join('');
}

export function decodeMoves(encoded: string): Array<{ from: Coord; to: Coord }> {
  if (typeof encoded !== 'string' || encoded.length % 4 !== 0) {
    throw new Error('Invalid encoded move string length');
  }
  const moves: Array<{ from: Coord; to: Coord }> = [];
  for (let i = 0; i < encoded.length; i += 4) {
    const fromRow = Number(encoded[i]);
    const fromCol = Number(encoded[i + 1]);
    const toRow = Number(encoded[i + 2]);
    const toCol = Number(encoded[i + 3]);
    if (
      !Number.isInteger(fromRow) ||
      !Number.isInteger(fromCol) ||
      !Number.isInteger(toRow) ||
      !Number.isInteger(toCol) ||
      fromRow < 0 ||
      fromRow >= BOARD_ROWS ||
      toRow < 0 ||
      toRow >= BOARD_ROWS ||
      fromCol < 0 ||
      fromCol >= BOARD_COLS ||
      toCol < 0 ||
      toCol >= BOARD_COLS
    ) {
      throw new Error(`Invalid move coordinates at offset ${i}`);
    }
    moves.push({
      from: { row: fromRow, col: fromCol },
      to: { row: toRow, col: toCol },
    });
  }
  return moves;
}

export function deriveShortEndReason(state: GameState): string {
  const kind = state.lastEvents[0]?.kind;
  switch (kind) {
    case 'win_checkmate':
      return '绝杀';
    case 'win_exposed_king':
      return '一步斩首';
    case 'win_capture_king':
      return state.winner === 'red' ? '吃将' : '吃帅';
    case 'win_blind_king':
      return state.winner === 'red' ? '盲吃暗将' : '盲吃暗帅';
    case 'win_flying_general':
      return '飞将照面';
    case 'lose_self_king':
      return state.winner === 'red' ? '误吃己将' : '误吃己帅';
    case 'win_no_moves':
      return '困毙';
    case 'lose_perpetual_check': {
      const label = state.winReason?.includes('一将一捉') ? '一将一捉' : '长将';
      return state.winner ? `${sideName(oppositeSide(state.winner))}${label}判负` : `${label}判负`;
    }
    case 'draw_perpetual_check':
      return state.drawReason?.includes('长打') ? '双方长打' : '双方长将';
    case 'draw_perpetual_chase':
      return '长捉不变';
    case 'draw_repetition':
      return '三次重复';
    case 'draw_natural_limit':
      return '自然限着';
    case 'win_resign':
      return '认输';
    case 'draw_agreed':
      return '协议和棋';
    default:
      if (state.draw) return state.drawReason ?? '和棋';
      if (state.winner) return state.winReason ?? '分出胜负';
      return '进行中';
  }
}

export function createGameRecord(
  initialState: GameState,
  state: GameState,
  options: CreateGameRecordOptions
): GameRecord {
  const now = Date.now();
  const endedAt = toEpochMs(options.endedAt, now);
  const startedAt = toEpochMs(options.startedAt, endedAt);
  const variant = getGameVariant(state);
  const endKind = state.winner || state.draw ? state.lastEvents[0]?.kind : undefined;
  const endReason = options.endReason ?? deriveShortEndReason(state);
  const resignedSide =
    endKind === 'win_resign' && state.winner ? oppositeSide(state.winner) : undefined;

  const record: GameRecord = {
    id: options.id ?? generateRecordId(endedAt),
    v: GAME_RECORD_VERSION,
    mode: options.mode,
    variant,
    humanSide: options.humanSide,
    startedAt,
    endedAt,
    moveCount: state.moveCount,
    winner: state.winner,
    draw: state.draw,
    endReason,
    init: encodeInitialPieces(initialState),
    mv: encodeMoves(state.history),
  };

  if (options.mode === 'pve') {
    record.difficulty = options.difficulty;
  }
  if (endKind) {
    record.endKind = endKind;
  }
  if (resignedSide) {
    record.resignedSide = resignedSide;
  }
  const redPlayer = normalizePlayerInfo(options.redPlayer);
  if (redPlayer) {
    record.redPlayer = redPlayer;
  }
  const blackPlayer = normalizePlayerInfo(options.blackPlayer);
  if (blackPlayer) {
    record.blackPlayer = blackPlayer;
  }
  return record;
}

export function toGameRecordSummary(record: GameRecordSummary): GameRecordSummary {
  const summary: GameRecordSummary = {
    id: record.id,
    v: GAME_RECORD_VERSION,
    mode: record.mode,
    variant: record.variant,
    humanSide: record.humanSide,
    startedAt: record.startedAt,
    endedAt: record.endedAt,
    moveCount: record.moveCount,
    winner: record.winner,
    draw: record.draw,
    endReason: record.endReason,
  };
  if (record.difficulty) summary.difficulty = record.difficulty;
  if (record.endKind) summary.endKind = record.endKind;
  if (record.favorite) summary.favorite = true;
  const redPlayer = normalizePlayerInfo(record.redPlayer);
  if (redPlayer) summary.redPlayer = redPlayer;
  const blackPlayer = normalizePlayerInfo(record.blackPlayer);
  if (blackPlayer) summary.blackPlayer = blackPlayer;
  return summary;
}

export function serializeGameRecord(record: GameRecord): GameRecord {
  const clean: GameRecord = {
    ...toGameRecordSummary(record),
    init: record.init,
    mv: record.mv,
  };
  if (record.resignedSide) {
    clean.resignedSide = record.resignedSide;
  }
  return clean;
}

export function parseGameRecordSummary(raw: unknown): GameRecordSummary | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.id !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(obj.id)) return null;
  if (!VALID_MODES.has(obj.mode as GameMode)) return null;
  const variant: GameVariant = VALID_VARIANTS.has(obj.variant as GameVariant)
    ? (obj.variant as GameVariant)
    : 'mixed';
  const humanSide: Side = VALID_SIDES.has(obj.humanSide as Side)
    ? (obj.humanSide as Side)
    : 'red';
  const startedAt = typeof obj.startedAt === 'number' && Number.isFinite(obj.startedAt) ? obj.startedAt : 0;
  const endedAt = typeof obj.endedAt === 'number' && Number.isFinite(obj.endedAt) ? obj.endedAt : startedAt;
  const moveCount =
    typeof obj.moveCount === 'number' && Number.isInteger(obj.moveCount) && obj.moveCount >= 0
      ? obj.moveCount
      : 0;
  const winner = VALID_SIDES.has(obj.winner as Side) ? (obj.winner as Side) : null;
  const draw = Boolean(obj.draw);
  const endReason = typeof obj.endReason === 'string' ? obj.endReason : '';

  const summary: GameRecordSummary = {
    id: obj.id,
    v: GAME_RECORD_VERSION,
    mode: obj.mode as GameMode,
    variant,
    humanSide,
    startedAt,
    endedAt,
    moveCount,
    winner,
    draw,
    endReason,
  };

  if (VALID_DIFFICULTIES.has(obj.difficulty as AiDifficulty)) {
    summary.difficulty = obj.difficulty as AiDifficulty;
  }
  if (typeof obj.endKind === 'string' && obj.endKind.length > 0) {
    summary.endKind = obj.endKind as GameEventKind;
  }
  if (obj.favorite === true) {
    summary.favorite = true;
  }
  const redPlayer = normalizePlayerInfo(obj.redPlayer);
  if (redPlayer) {
    summary.redPlayer = redPlayer;
  }
  const blackPlayer = normalizePlayerInfo(obj.blackPlayer);
  if (blackPlayer) {
    summary.blackPlayer = blackPlayer;
  }

  return summary;
}

export function parseGameRecord(raw: unknown): GameRecord | null {
  const summary = parseGameRecordSummary(raw);
  if (!summary) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.init !== 'string' || obj.init.length !== INITIAL_SLOTS.length) return null;
  if (typeof obj.mv !== 'string' || obj.mv.length % 4 !== 0) return null;

  const record: GameRecord = {
    ...summary,
    init: obj.init,
    mv: obj.mv,
  };
  if (VALID_SIDES.has(obj.resignedSide as Side)) {
    record.resignedSide = obj.resignedSide as Side;
  }
  return record;
}

/**
 * 重建整盘棋谱的逐步状态时间线：
 * - timeline[0] 为开局初始暗子局面
 * - timeline[k] 为第 k 步走完后的局面
 * - 若终局为认输或协议和棋，最后一步状态会附带对应终局判定
 */
export function replayGameRecordTimeline(record: GameRecord): GameState[] {
  const initialState = decodeInitialState(record.init, record.variant);
  const moves = decodeMoves(record.mv);
  const timeline: GameState[] = [initialState];

  let cur = initialState;
  for (let i = 0; i < moves.length; i++) {
    const move = moves[i];
    cur = applyMove(cur, move.from, move.to);
    timeline.push(cur);
  }

  // 若终局为认输或协议和棋（未通过落子产生 winner/draw），将终局状态应用到末态
  const lastIdx = timeline.length - 1;
  const lastState = timeline[lastIdx];
  if (!lastState.winner && !lastState.draw) {
    if (record.endKind === 'win_resign') {
      const resigningSide =
        record.resignedSide ?? (record.winner ? oppositeSide(record.winner) : lastState.turn);
      timeline[lastIdx] = createResignState(lastState, resigningSide);
    } else if (record.endKind === 'draw_agreed') {
      timeline[lastIdx] = createAgreedDrawState(lastState);
    }
  }

  return timeline;
}

export function exportGameRecordAsLogText(record: GameRecord): {
  filename: string;
  content: string;
} {
  const timeline = replayGameRecordTimeline(record);
  const initialState = timeline[0];
  const finalState = timeline[timeline.length - 1];
  const exportedAtDate = new Date(record.endedAt || Date.now());
  const meta: GameLogSessionMeta = {
    mode: record.mode,
    variant: record.variant,
    difficulty: record.difficulty ?? 'medium',
    humanSide: record.humanSide,
    startedAt: new Date(record.startedAt || Date.now()).toISOString(),
    exportedAt: exportedAtDate.toISOString(),
  };

  return {
    filename: buildGameLogFilename(finalState, exportedAtDate),
    content: buildGameLogText(initialState, finalState, meta),
  };
}

export function stripRecordPlayers(record: GameRecord): GameRecord {
  const clean = serializeGameRecord(record);
  delete clean.redPlayer;
  delete clean.blackPlayer;
  return clean;
}

export function buildGameRecordBatchExportPayload(
  records: GameRecord[],
  options: GameRecordBatchExportOptions = {}
): GameRecordBatchExportPayload {
  const exportedAtDate =
    options.exportedAt instanceof Date
      ? options.exportedAt
      : typeof options.exportedAt === 'number' && Number.isFinite(options.exportedAt)
        ? new Date(options.exportedAt)
        : new Date();
  const includePlayers = Boolean(options.includePlayers);
  const seen = new Set<string>();
  const cleanedRecords: GameRecord[] = [];

  for (const record of records) {
    if (!record || typeof record.id !== 'string' || seen.has(record.id)) continue;
    seen.add(record.id);
    cleanedRecords.push(includePlayers ? serializeGameRecord(record) : stripRecordPlayers(record));
  }

  const payload: GameRecordBatchExportPayload = {
    schema: GAME_RECORD_EXPORT_SCHEMA,
    version: GAME_RECORD_VERSION,
    exportedAt: exportedAtDate.toISOString(),
    count: cleanedRecords.length,
    records: cleanedRecords,
  };
  if (options.filter) {
    payload.filter = options.filter;
  }
  if (options.source) {
    payload.source = options.source;
  }
  return payload;
}

export function buildGameRecordBatchExportFilename(
  count: number,
  now: Date = new Date()
): string {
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
  const safeCount = Math.max(0, Math.floor(count));
  return `jieqi-records-${stamp}-n${safeCount}.json`;
}

export function exportGameRecordsAsJson(
  records: GameRecord[],
  options: GameRecordBatchExportOptions = {}
): {
  filename: string;
  content: string;
  payload: GameRecordBatchExportPayload;
} {
  const exportedAtDate =
    options.exportedAt instanceof Date
      ? options.exportedAt
      : typeof options.exportedAt === 'number' && Number.isFinite(options.exportedAt)
        ? new Date(options.exportedAt)
        : new Date();
  const payload = buildGameRecordBatchExportPayload(records, {
    ...options,
    exportedAt: exportedAtDate,
  });
  return {
    filename: buildGameRecordBatchExportFilename(payload.count, exportedAtDate),
    content: JSON.stringify(payload, null, 2),
    payload,
  };
}

export function parseGameRecordBatchExportJson(rawText: string): GameRecord[] {
  const parsed = JSON.parse(rawText) as unknown;
  const list: unknown[] = Array.isArray(parsed)
    ? parsed
    : parsed &&
        typeof parsed === 'object' &&
        Array.isArray((parsed as { records?: unknown }).records)
      ? ((parsed as { records: unknown[] }).records)
      : [];
  const records: GameRecord[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    const rec = parseGameRecord(item);
    if (!rec || seen.has(rec.id)) continue;
    seen.add(rec.id);
    records.push(rec);
  }
  return records;
}

const DIFFICULTY_TEXT: Record<AiDifficulty, string> = {
  easy: '入门',
  medium: '进阶',
  hard: '高手',
  master: '大师',
};

export function formatRecordTitle(record: GameRecordSummary): string {
  if (record.mode === 'pve') {
    const diff = record.difficulty ? DIFFICULTY_TEXT[record.difficulty] : '进阶';
    return `人机对战 · ${diff}（执${record.humanSide === 'red' ? '红' : '黑'}）`;
  }
  if (record.mode === 'online') {
    if (record.redPlayer || record.blackPlayer) {
      const redLabel = formatPlayerLabel(record.redPlayer, '红方');
      const blackLabel = formatPlayerLabel(record.blackPlayer, '黑方');
      return `${redLabel} vs ${blackLabel}（执${record.humanSide === 'red' ? '红' : '黑'}）`;
    }
    return `好友联机（执${record.humanSide === 'red' ? '红' : '黑'}）`;
  }
  return '双人同屏';
}

export function formatRecordOutcome(record: GameRecordSummary): {
  label: string;
  sealChar: string;
  sealClass: string;
} {
  if (record.draw) {
    return { label: '和棋', sealChar: '和', sealClass: 'draw' };
  }
  if (!record.winner) {
    return { label: '进行中', sealChar: '残', sealClass: 'ongoing' };
  }
  if (record.mode === 'pve' || record.mode === 'online') {
    const won = record.winner === record.humanSide;
    return won
      ? { label: '你赢了', sealChar: '胜', sealClass: 'win' }
      : { label: '你输了', sealChar: '败', sealClass: 'lose' };
  }
  return {
    label: `${sideName(record.winner)}胜`,
    sealChar: record.winner === 'red' ? '红' : '黑',
    sealClass: record.winner,
  };
}

export function formatRecordMetaLine(record: GameRecordSummary): string {
  const outcome = formatRecordOutcome(record);
  const parts = [outcome.label];
  if (record.endReason && record.endReason !== outcome.label && record.endReason !== '进行中') {
    parts.push(record.endReason);
  }
  parts.push(`${record.moveCount} 步`);
  parts.push(variantName(record.variant));
  return parts.join(' · ');
}

export function formatRecordTimestamp(epochMs: number): string {
  if (!Number.isFinite(epochMs) || epochMs <= 0) return '';
  const d = new Date(epochMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const now = new Date();
  const sameYear = d.getFullYear() === now.getFullYear();
  const datePart = sameYear
    ? `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${datePart} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
