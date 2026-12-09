import { BOARD_COLS, BOARD_ROWS, INITIAL_SLOTS } from '../engine/rules';
import {
  deriveShortEndReason,
  GAME_RECORD_VERSION,
  normalizePlayerInfo,
  replayGameRecordTimeline,
} from './gameRecord';
import type { GameRecord } from './gameRecord';
import type { AiDifficulty, GameEventKind, GameMode, GameVariant, Side } from '../engine/types';

export const REPLAY_SHARE_PREFIX = 'JQ1_';
export const REPLAY_SHARE_PLAYERS_PREFIX = 'JQ2_';

export interface ReplayShareOptions {
  /** 是否在分享口令/链接中包含双方 B 站个人信息（默认 false 以保护隐私） */
  includePlayers?: boolean;
}

const PIECE_CODES = 'KAEHRCPkaehrcp';

const MODES: GameMode[] = ['pve', 'pvp', 'online'];
const DIFFICULTIES: AiDifficulty[] = ['easy', 'medium', 'hard', 'master'];

const END_SPECIAL_NONE = 0;
const END_SPECIAL_RESIGN_RED = 1;
const END_SPECIAL_RESIGN_BLACK = 2;
const END_SPECIAL_DRAW_AGREED = 3;

function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function fromBase64Url(encoded: string): Uint8Array | null {
  if (!encoded || !/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  const padded = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  const base64 = padded + '='.repeat(padLen);
  try {
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return bytes;
  } catch {
    return null;
  }
}

function hashTokenShort(token: string): string {
  let h = 2166136261;
  for (let i = 0; i < token.length; i++) {
    h ^= token.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

export type ReplayShareRecordInput = Pick<
  GameRecord,
  | 'mode'
  | 'variant'
  | 'difficulty'
  | 'humanSide'
  | 'init'
  | 'mv'
  | 'endKind'
  | 'resignedSide'
  | 'winner'
  | 'redPlayer'
  | 'blackPlayer'
>;

const utf8Encoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const utf8Decoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

function encodeUtf8Bytes(text: string): Uint8Array {
  if (utf8Encoder) return utf8Encoder.encode(text);
  const encoded = unescape(encodeURIComponent(text));
  const out = new Uint8Array(encoded.length);
  for (let i = 0; i < encoded.length; i++) {
    out[i] = encoded.charCodeAt(i);
  }
  return out;
}

function decodeUtf8Bytes(bytes: Uint8Array): string {
  if (utf8Decoder) return utf8Decoder.decode(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return decodeURIComponent(escape(binary));
}

/**
 * 将单局棋谱压缩编码为 URL 安全的短复盘口令（默认 JQ1_ 不含个人信息；勾选包含玩家信息时使用 JQ2_）
 */
export function encodeReplayShareToken(
  record: ReplayShareRecordInput,
  options: ReplayShareOptions = {}
): string {
  if (typeof record.init !== 'string' || record.init.length !== INITIAL_SLOTS.length) {
    throw new Error('Invalid record init length');
  }
  if (typeof record.mv !== 'string' || record.mv.length % 4 !== 0) {
    throw new Error('Invalid record mv length');
  }

  const redPlayer = options.includePlayers ? normalizePlayerInfo(record.redPlayer) : undefined;
  const blackPlayer = options.includePlayers ? normalizePlayerInfo(record.blackPlayer) : undefined;
  const withPlayers = Boolean(redPlayer || blackPlayer);

  let playerMetaBytes: Uint8Array | null = null;
  if (withPlayers) {
    const tuple = [
      redPlayer?.name ?? '',
      redPlayer?.uid ?? '',
      blackPlayer?.name ?? '',
      blackPlayer?.uid ?? '',
    ];
    while (tuple.length > 0 && tuple[tuple.length - 1] === '') {
      tuple.pop();
    }
    const jsonBytes = encodeUtf8Bytes(JSON.stringify(tuple));
    if (jsonBytes.length <= 0xffff) {
      playerMetaBytes = jsonBytes;
    }
  }

  const moveCount = record.mv.length / 4;
  const movesStartOffset = playerMetaBytes ? 20 + playerMetaBytes.length : 18;
  const totalLen = movesStartOffset + moveCount * 2;
  const bytes = new Uint8Array(totalLen);

  bytes[0] = playerMetaBytes ? 2 : 1;

  const modeIdx = Math.max(0, MODES.indexOf(record.mode));
  const variantBit = record.variant === 'faction' ? 1 : 0;
  const humanSideBit = record.humanSide === 'black' ? 1 : 0;
  const diffIdx = record.difficulty ? Math.max(0, DIFFICULTIES.indexOf(record.difficulty)) : 1;

  let endSpecial = END_SPECIAL_NONE;
  if (record.endKind === 'win_resign') {
    const resigner: Side | undefined =
      record.resignedSide ?? (record.winner ? (record.winner === 'red' ? 'black' : 'red') : undefined);
    if (resigner === 'red') endSpecial = END_SPECIAL_RESIGN_RED;
    else if (resigner === 'black') endSpecial = END_SPECIAL_RESIGN_BLACK;
  } else if (record.endKind === 'draw_agreed') {
    endSpecial = END_SPECIAL_DRAW_AGREED;
  }

  bytes[1] =
    (modeIdx & 0x03) |
    ((variantBit & 0x01) << 2) |
    ((humanSideBit & 0x01) << 3) |
    ((diffIdx & 0x03) << 4) |
    ((endSpecial & 0x03) << 6);

  for (let i = 0; i < 16; i++) {
    const hi = PIECE_CODES.indexOf(record.init[i * 2]);
    const lo = PIECE_CODES.indexOf(record.init[i * 2 + 1]);
    if (hi < 0 || lo < 0) {
      throw new Error(`Invalid piece code in record.init at pair ${i}`);
    }
    bytes[2 + i] = ((hi & 0x0f) << 4) | (lo & 0x0f);
  }

  if (playerMetaBytes) {
    bytes[18] = (playerMetaBytes.length >> 8) & 0xff;
    bytes[19] = playerMetaBytes.length & 0xff;
    bytes.set(playerMetaBytes, 20);
  }

  const sqCount = BOARD_ROWS * BOARD_COLS;
  for (let i = 0; i < moveCount; i++) {
    const offset = i * 4;
    const fromRow = Number(record.mv[offset]);
    const fromCol = Number(record.mv[offset + 1]);
    const toRow = Number(record.mv[offset + 2]);
    const toCol = Number(record.mv[offset + 3]);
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
      throw new Error(`Invalid move coordinates at move ${i}`);
    }
    const fromSq = fromRow * BOARD_COLS + fromCol;
    const toSq = toRow * BOARD_COLS + toCol;
    if (fromSq >= sqCount || toSq >= sqCount) {
      throw new Error(`Move square out of range at move ${i}`);
    }
    bytes[movesStartOffset + i * 2] = fromSq;
    bytes[movesStartOffset + i * 2 + 1] = toSq;
  }

  if (playerMetaBytes) {
    return `${REPLAY_SHARE_PLAYERS_PREFIX}${toBase64Url(bytes)}`;
  }

  return `${REPLAY_SHARE_PREFIX}${toBase64Url(bytes)}`;
}

/**
 * 从任意分享文案、URL 或纯口令中提取 JQ1_ / JQ2_ 复盘口令
 */
export function extractReplayShareToken(rawInput: string): string | null {
  if (typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/(?:JQ1|JQ2)_[A-Za-z0-9_-]+/);
  return match ? match[0] : null;
}

/**
 * 从当前页面 location 中提取复盘口令（同时支持 #/replay/<token> 与 ?replay=<token>）
 */
export function extractReplayTokenFromLocation(locationLike: {
  hash?: string;
  search?: string;
}): string | null {
  if (typeof locationLike.hash === 'string' && locationLike.hash) {
    const hashToken = extractReplayShareToken(locationLike.hash);
    if (hashToken) return hashToken;
  }
  if (typeof locationLike.search === 'string' && locationLike.search) {
    try {
      const params = new URLSearchParams(locationLike.search);
      const q = params.get('replay');
      if (q) {
        const qToken = extractReplayShareToken(q);
        if (qToken) return qToken;
      }
    } catch {
      // ignore invalid search string
    }
  }
  return null;
}

/**
 * 将复盘口令 / 分享链接解码并校验为完整的 GameRecord；非法或损坏时返回 null
 */
export function decodeReplayShareToken(rawInput: string): GameRecord | null {
  const token = extractReplayShareToken(rawInput);
  if (!token) return null;
  const isV1 = token.startsWith(REPLAY_SHARE_PREFIX);
  const isV2 = token.startsWith(REPLAY_SHARE_PLAYERS_PREFIX);
  if (!isV1 && !isV2) return null;

  const prefixLen = isV2 ? REPLAY_SHARE_PLAYERS_PREFIX.length : REPLAY_SHARE_PREFIX.length;
  const bytes = fromBase64Url(token.slice(prefixLen));
  if (!bytes || bytes.length < 18) return null;
  const expectedVer = isV2 ? 2 : 1;
  if (bytes[0] !== expectedVer) return null;

  let movesStartOffset = 18;
  let redPlayer: GameRecord['redPlayer'];
  let blackPlayer: GameRecord['blackPlayer'];

  if (isV2) {
    if (bytes.length < 20) return null;
    const metaLen = (bytes[18] << 8) | bytes[19];
    const metaEnd = 20 + metaLen;
    if (metaEnd > bytes.length || (bytes.length - metaEnd) % 2 !== 0) return null;
    if (metaLen > 0) {
      try {
        const metaJson = decodeUtf8Bytes(bytes.slice(20, metaEnd));
        const parsed = JSON.parse(metaJson);
        if (Array.isArray(parsed)) {
          redPlayer = normalizePlayerInfo({ name: parsed[0], uid: parsed[1] });
          blackPlayer = normalizePlayerInfo({ name: parsed[2], uid: parsed[3] });
        }
      } catch {
        return null;
      }
    }
    movesStartOffset = metaEnd;
  } else if ((bytes.length - 18) % 2 !== 0) {
    return null;
  }

  const flags = bytes[1];
  const modeIdx = flags & 0x03;
  if (modeIdx >= MODES.length) return null;
  const mode = MODES[modeIdx];
  const variant: GameVariant = ((flags >> 2) & 0x01) === 1 ? 'faction' : 'mixed';
  const humanSide: Side = ((flags >> 3) & 0x01) === 1 ? 'black' : 'red';
  const diffIdx = (flags >> 4) & 0x03;
  const difficulty = DIFFICULTIES[diffIdx] ?? 'medium';
  const endSpecial = (flags >> 6) & 0x03;

  let init = '';
  for (let i = 0; i < 16; i++) {
    const byte = bytes[2 + i];
    const hi = (byte >> 4) & 0x0f;
    const lo = byte & 0x0f;
    if (hi >= PIECE_CODES.length || lo >= PIECE_CODES.length) return null;
    init += PIECE_CODES[hi] + PIECE_CODES[lo];
  }

  const moveCount = (bytes.length - movesStartOffset) / 2;
  const sqCount = BOARD_ROWS * BOARD_COLS;
  let mv = '';
  for (let i = 0; i < moveCount; i++) {
    const fromSq = bytes[movesStartOffset + i * 2];
    const toSq = bytes[movesStartOffset + i * 2 + 1];
    if (fromSq >= sqCount || toSq >= sqCount) return null;
    const fromRow = Math.floor(fromSq / BOARD_COLS);
    const fromCol = fromSq % BOARD_COLS;
    const toRow = Math.floor(toSq / BOARD_COLS);
    const toCol = toSq % BOARD_COLS;
    mv += `${fromRow}${fromCol}${toRow}${toCol}`;
  }

  let endKind: GameEventKind | undefined;
  let resignedSide: Side | undefined;
  if (endSpecial === END_SPECIAL_RESIGN_RED) {
    endKind = 'win_resign';
    resignedSide = 'red';
  } else if (endSpecial === END_SPECIAL_RESIGN_BLACK) {
    endKind = 'win_resign';
    resignedSide = 'black';
  } else if (endSpecial === END_SPECIAL_DRAW_AGREED) {
    endKind = 'draw_agreed';
  }

  const draft: GameRecord = {
    id: `shared_${hashTokenShort(token)}`,
    v: GAME_RECORD_VERSION,
    mode,
    variant,
    humanSide,
    startedAt: 0,
    endedAt: 0,
    moveCount,
    winner: null,
    draw: false,
    endReason: '',
    init,
    mv,
  };
  if (mode === 'pve') draft.difficulty = difficulty;
  if (endKind) draft.endKind = endKind;
  if (resignedSide) draft.resignedSide = resignedSide;
  if (redPlayer) draft.redPlayer = redPlayer;
  if (blackPlayer) draft.blackPlayer = blackPlayer;

  try {
    const timeline = replayGameRecordTimeline(draft);
    const finalState = timeline[timeline.length - 1];
    draft.winner = finalState.winner;
    draft.draw = finalState.draw;
    draft.moveCount = finalState.moveCount;
    draft.endKind =
      finalState.winner || finalState.draw ? finalState.lastEvents[0]?.kind ?? draft.endKind : draft.endKind;
    draft.endReason = deriveShortEndReason(finalState);
    return draft;
  } catch {
    return null;
  }
}

/**
 * 生成可分享的哔哩哔哩 Toy 复盘链接（使用 ?replay=<token> 参数，带 index.html，兼顾网页端 iframe 与 App 端透传）
 */
export function buildReplayShareUrl(
  record: ReplayShareRecordInput,
  currentHref?: string,
  options: ReplayShareOptions = {}
): string | null {
  const href =
    currentHref ?? (typeof window !== 'undefined' ? window.location.href : undefined);
  if (!href) return null;
  try {
    const url = new URL(href);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    url.search = '';
    url.hash = '';
    if (url.hostname.endsWith('bilibili.com') && url.pathname.endsWith('/')) {
      url.pathname = `${url.pathname}index.html`;
    }
    const token = encodeReplayShareToken(record, options);
    url.searchParams.set('replay', token);
    return url.toString();
  } catch {
    return null;
  }
}
