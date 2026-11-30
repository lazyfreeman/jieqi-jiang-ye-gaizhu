import type { Side } from '../engine/types';

export type DecodedSignal =
  | { kind: 'offer'; hostSide: Side; sdp: string }
  | { kind: 'answer'; sdp: string };

interface OfferPayloadV1 {
  v: 1;
  t: 'o';
  h: Side;
  s: string;
}

interface AnswerPayloadV1 {
  v: 1;
  t: 'a';
  s: string;
}

const TOKEN_EXTRACT_RE = /(JQ[OA]1[ZR]-[A-Za-z0-9_-]+)/;
const TOKEN_FULL_RE = /^JQ([OA])1([ZR])-([A-Za-z0-9_-]+)$/;

export function uint8ToBase64Url(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function base64UrlToUint8(encoded: string): Uint8Array {
  const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (base64.length % 4)) % 4;
  const padded = base64 + '='.repeat(padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

async function readAllBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value && value.length > 0) {
      chunks.push(value);
      total += value.length;
    }
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

async function compressUtf8(text: string): Promise<{ mode: 'Z' | 'R'; bytes: Uint8Array }> {
  const raw = new TextEncoder().encode(text);
  if (typeof CompressionStream === 'function') {
    try {
      const cs = new CompressionStream('deflate-raw');
      const writer = cs.writable.getWriter();
      const readPromise = readAllBytes(cs.readable);
      const writePromise = writer.write(raw).then(() => writer.close());
      const [compressed] = await Promise.all([readPromise, writePromise]);
      if (compressed.length > 0) {
        return { mode: 'Z', bytes: compressed };
      }
    } catch {
      // 回退为未压缩 UTF-8
    }
  }
  return { mode: 'R', bytes: raw };
}

async function decompressUtf8(bytes: Uint8Array, mode: 'Z' | 'R'): Promise<string> {
  if (mode === 'R') {
    return new TextDecoder().decode(bytes);
  }
  if (typeof DecompressionStream !== 'function') {
    throw new Error('当前环境不支持解压此口令，请更新浏览器或使用最新版本');
  }
  const ds = new DecompressionStream('deflate-raw');
  const writer = ds.writable.getWriter();
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const readPromise = readAllBytes(ds.readable);
  const writePromise = writer.write(copy).then(() => writer.close());
  const [plain] = await Promise.all([readPromise, writePromise]);
  return new TextDecoder().decode(plain);
}

export async function encodeOfferSignal(sdp: string, hostSide: Side): Promise<string> {
  const payload: OfferPayloadV1 = { v: 1, t: 'o', h: hostSide, s: sdp };
  const { mode, bytes } = await compressUtf8(JSON.stringify(payload));
  return `JQO1${mode}-${uint8ToBase64Url(bytes)}`;
}

export async function encodeAnswerSignal(sdp: string): Promise<string> {
  const payload: AnswerPayloadV1 = { v: 1, t: 'a', s: sdp };
  const { mode, bytes } = await compressUtf8(JSON.stringify(payload));
  return `JQA1${mode}-${uint8ToBase64Url(bytes)}`;
}

export async function decodeSignalToken(rawText: string): Promise<DecodedSignal> {
  const trimmed = rawText.trim();
  if (!trimmed) {
    throw new Error('请先粘贴好友发来的联机口令');
  }

  const extracted = trimmed.match(TOKEN_EXTRACT_RE);
  if (!extracted) {
    throw new Error('未识别到有效口令（应以 JQO1- 或 JQA1- 开头）');
  }

  const token = extracted[1];
  const parts = token.match(TOKEN_FULL_RE);
  if (!parts) {
    throw new Error('口令格式不完整，请确认是否复制全了整段口令');
  }

  const kindFlag = parts[1] as 'O' | 'A';
  const compressFlag = parts[2] as 'Z' | 'R';
  const body = parts[3];

  let jsonStr: string;
  try {
    const bytes = base64UrlToUint8(body);
    jsonStr = await decompressUtf8(bytes, compressFlag);
  } catch (err) {
    if (err instanceof Error && err.message.includes('不支持解压')) {
      throw err;
    }
    throw new Error('口令解码失败，可能被截断或包含缺失字符');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonStr);
  } catch {
    throw new Error('口令内容已损坏，请让对方重新复制发送');
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error('口令数据结构无效');
  }

  const obj = parsed as Record<string, unknown>;
  if (obj.v !== 1 || typeof obj.s !== 'string' || obj.s.length === 0) {
    throw new Error('口令版本或连接描述无效');
  }

  if (kindFlag === 'O' && obj.t === 'o') {
    if (obj.h !== 'red' && obj.h !== 'black') {
      throw new Error('邀请口令缺少有效的房主执棋方信息');
    }
    return {
      kind: 'offer',
      hostSide: obj.h,
      sdp: obj.s,
    };
  }

  if (kindFlag === 'A' && obj.t === 'a') {
    return {
      kind: 'answer',
      sdp: obj.s,
    };
  }

  throw new Error('口令类型与内容不匹配，请重新复制确认');
}
