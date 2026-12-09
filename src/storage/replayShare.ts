import { BOARD_COLS, BOARD_ROWS, INITIAL_SLOTS } from '../engine/rules';
import {
  deriveShortEndReason,
  GAME_RECORD_VERSION,
  replayGameRecordTimeline,
} from './gameRecord';
import type { GameRecord } from './gameRecord';
import type { AiDifficulty, GameEventKind, GameMode, GameVariant, Side } from '../engine/types';

export const REPLAY_SHARE_PREFIX = 'JQ1_';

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

/**
 * 将单局棋谱压缩编码为 URL 安全的短复盘口令（JQ1_ 开头）
 */
export function encodeReplayShareToken(
  record: Pick<
    GameRecord,
    'mode' | 'variant' | 'difficulty' | 'humanSide' | 'init' | 'mv' | 'endKind' | 'resignedSide' | 'winner'
  >
): string {
  if (typeof record.init !== 'string' || record.init.length !== INITIAL_SLOTS.length) {
    throw new Error('Invalid record init length');
  }
  if (typeof record.mv !== 'string' || record.mv.length % 4 !== 0) {
    throw new Error('Invalid record mv length');
  }

  const moveCount = record.mv.length / 4;
  const bytes = new Uint8Array(18 + moveCount * 2);

  bytes[0] = 1;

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
    bytes[18 + i * 2] = fromSq;
    bytes[18 + i * 2 + 1] = toSq;
  }

  return `${REPLAY_SHARE_PREFIX}${toBase64Url(bytes)}`;
}

/**
 * 从任意分享文案、URL 或纯口令中提取 JQ1_ 复盘口令
 */
export function extractReplayShareToken(rawInput: string): string | null {
  if (typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim();
  if (!trimmed) return null;
  const match = trimmed.match(/JQ1_[A-Za-z0-9_-]+/);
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
  if (!token || !token.startsWith(REPLAY_SHARE_PREFIX)) return null;

  const bytes = fromBase64Url(token.slice(REPLAY_SHARE_PREFIX.length));
  if (!bytes || bytes.length < 18 || (bytes.length - 18) % 2 !== 0) return null;
  if (bytes[0] !== 1) return null;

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

  const moveCount = (bytes.length - 18) / 2;
  const sqCount = BOARD_ROWS * BOARD_COLS;
  let mv = '';
  for (let i = 0; i < moveCount; i++) {
    const fromSq = bytes[18 + i * 2];
    const toSq = bytes[18 + i * 2 + 1];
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
  record: Pick<
    GameRecord,
    'mode' | 'variant' | 'difficulty' | 'humanSide' | 'init' | 'mv' | 'endKind' | 'resignedSide' | 'winner'
  >,
  currentHref?: string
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
    const token = encodeReplayShareToken(record);
    url.searchParams.set('replay', token);
    return url.toString();
  } catch {
    return null;
  }
}
