import { TRAINED_FACTION_NNUE_MODEL } from './nnueFactionWeights';
import { TRAINED_NNUE_MODEL, type QuantizedNnuePayload } from './nnueWeights';
import type { GameVariant } from './types';

/**
 * 棋盘与特征维度常量（与 training/jieqi_fast.c 和 training/train_nnue.py 严格位对齐）：
 *
 * v1 (兼容旧权重):
 * - 棋盘稀疏特征：28 通道 × 90 格 = 2520
 *   通道顺序（已翻转到当前轮走方 stm 视角）：
 *     0..6   : 己方明子 [king, advisor, elephant, horse, chariot, cannon, soldier]
 *     7..13  : 敌方明子 [king..soldier]
 *     14..20 : 己方半场暗子槽位 [king..soldier]
 *     21..27 : 敌方半场暗子槽位 [king..soldier]
 * - 己方动态九宫特征：1（未现身） + 8×7（minRow ∈ [0..7], minCol ∈ [0..6]） = 57
 * - 敌方动态九宫特征：1（未现身） + 56 = 57
 * - v1 稀疏总维度：2520 + 57 + 57 = 2634
 *
 * v2 (双视角 + 动态九宫/将帅相对几何特征):
 * - 2634..3081 (16 × 28 = 448): 相对己方明将的几何特征
 * - 3082..3529 (16 × 28 = 448): 相对敌方明将的几何特征
 * - v2 稀疏总维度：2634 + 448 + 448 = 3530
 *
 * - 稠密特征（20 维，全部归一化到 [0, 1]）：
 *   0..6   : 暗子池中己方各兵种剩余数 / 最大数量 [1,2,2,2,2,2,5]
 *   7..13  : 暗子池中敌方各兵种剩余数 / 最大数量
 *   14     : totalHidden / 32
 *   15     : ownHiddenTotal / max(1, totalHidden)
 *   16     : ownKingHiddenProb
 *   17     : enemyKingHiddenProb
 *   18     : ownInCheck (0 或 1)
 *   19     : enemyInCheck (0 或 1)
 */
export const NNUE_V1_VERSION = 1;
export const NNUE_V2_VERSION = 2;
export const NNUE_VERSION = NNUE_V2_VERSION;

export const NNUE_BOARD_FEATURES = 28 * 90; // 2520
export const NNUE_PALACE_FEATURES = 1 + 8 * 7; // 57
export const NNUE_OWN_PALACE_OFFSET = NNUE_BOARD_FEATURES; // 2520
export const NNUE_ENEMY_PALACE_OFFSET = NNUE_BOARD_FEATURES + NNUE_PALACE_FEATURES; // 2577
export const NNUE_V1_SPARSE_DIM = NNUE_BOARD_FEATURES + NNUE_PALACE_FEATURES * 2; // 2634

export const NNUE_REL_KING_CATS = 16;
export const NNUE_REL_KING_SLOTS = 28;
export const NNUE_REL_KING_FEATURES = NNUE_REL_KING_CATS * NNUE_REL_KING_SLOTS; // 448
export const NNUE_REL_OWN_KING_OFFSET = NNUE_V1_SPARSE_DIM; // 2634
export const NNUE_REL_ENEMY_KING_OFFSET = NNUE_V1_SPARSE_DIM + NNUE_REL_KING_FEATURES; // 3082
export const NNUE_V2_SPARSE_DIM = NNUE_V1_SPARSE_DIM + NNUE_REL_KING_FEATURES * 2; // 3530
export const NNUE_SPARSE_DIM = NNUE_V2_SPARSE_DIM;

export const NNUE_DENSE_DIM = 20;

export const MAX_PIECE_COUNTS = [1, 2, 2, 2, 2, 2, 5] as const;

export interface DecodedNnueNetwork {
  version: 1 | 2;
  sparseDim: number;
  hidden1: number;
  hidden2: number;
  outputScale: number;
  blendWeight: number;
  pieceValues: Int16Array | null;
  w1Sparse: Float32Array;
  w1Dense: Float32Array;
  b1: Float32Array;
  w2: Float32Array;
  b2: Float32Array;
  w3: Float32Array;
  b3: number;
  // 复用的推理暂存缓冲，避免搜索循环内反复 GC
  h1Buf: Float32Array;
  h1NstmBuf: Float32Array;
  h2Buf: Float32Array;
}

function decodeBase64ToInt8(b64: string): Int8Array {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Int8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      const byte = bin.charCodeAt(i);
      out[i] = byte > 127 ? byte - 256 : byte;
    }
    return out;
  }
  // Node.js 环境兜底（供测试与离线评测使用）
  const g = globalThis as unknown as { Buffer?: { from: (s: string, enc: string) => Uint8Array } };
  if (g.Buffer) {
    const u8 = g.Buffer.from(b64, 'base64');
    return new Int8Array(u8.buffer, u8.byteOffset, u8.byteLength);
  }
  throw new Error('No base64 decoder available in current runtime.');
}

function dequantize(int8: Int8Array, scale: number, expectedLen: number): Float32Array {
  if (int8.length !== expectedLen) {
    throw new Error(`NNUE weight length mismatch: got ${int8.length}, expected ${expectedLen}`);
  }
  const out = new Float32Array(expectedLen);
  for (let i = 0; i < expectedLen; i++) {
    out[i] = int8[i] * scale;
  }
  return out;
}

export function decodeNnuePayload(payload: QuantizedNnuePayload): DecodedNnueNetwork {
  const isV1 = payload.version === NNUE_V1_VERSION && payload.sparseDim === NNUE_V1_SPARSE_DIM;
  const isV2 = payload.version === NNUE_V2_VERSION && payload.sparseDim === NNUE_V2_SPARSE_DIM;
  if ((!isV1 && !isV2) || payload.denseDim !== NNUE_DENSE_DIM) {
    throw new Error(
      `Incompatible NNUE model version/shape: v${payload.version} (${payload.sparseDim}, ${payload.denseDim})`
    );
  }
  const version: 1 | 2 = isV2 ? 2 : 1;
  const sparseDim = payload.sparseDim;
  const h1 = payload.hidden1;
  const h2 = payload.hidden2;
  const w2Rows = version === 2 ? h1 * 2 : h1;

  const w1Sparse = dequantize(
    decodeBase64ToInt8(payload.weightsB64.w1Sparse),
    payload.scales.w1Sparse,
    sparseDim * h1
  );
  const w1Dense = dequantize(
    decodeBase64ToInt8(payload.weightsB64.w1Dense),
    payload.scales.w1Dense,
    NNUE_DENSE_DIM * h1
  );
  const w2 = dequantize(decodeBase64ToInt8(payload.weightsB64.w2), payload.scales.w2, w2Rows * h2);
  const w3 = dequantize(decodeBase64ToInt8(payload.weightsB64.w3), payload.scales.w3, h2);

  if (payload.biases.b1.length !== h1 || payload.biases.b2.length !== h2) {
    throw new Error('NNUE bias length mismatch.');
  }

  let pieceValues: Int16Array | null = null;
  if (Array.isArray(payload.pieceValues) && payload.pieceValues.length === 8) {
    pieceValues = new Int16Array(8);
    for (let i = 0; i < 8; i++) {
      pieceValues[i] = Math.round(payload.pieceValues[i]);
    }
  }

  return {
    version,
    sparseDim,
    hidden1: h1,
    hidden2: h2,
    outputScale: payload.outputScale,
    blendWeight: Math.max(0, Math.min(1, payload.blendWeight)),
    pieceValues,
    w1Sparse,
    w1Dense,
    b1: Float32Array.from(payload.biases.b1),
    w2,
    b2: Float32Array.from(payload.biases.b2),
    w3,
    b3: payload.biases.b3,
    h1Buf: new Float32Array(h1),
    h1NstmBuf: new Float32Array(h1),
    h2Buf: new Float32Array(h2),
  };
}

let activeMixedNetwork: DecodedNnueNetwork | null = null;
let mixedInitialized = false;
let activeFactionNetwork: DecodedNnueNetwork | null = null;
let factionInitialized = false;

/** 获取当前玩法变体已加载的 NNUE 网络（若未配置权重则返回 null） */
export function getActiveNnue(variant: GameVariant = 'mixed'): DecodedNnueNetwork | null {
  if (variant === 'faction') {
    if (!factionInitialized) {
      factionInitialized = true;
      if (TRAINED_FACTION_NNUE_MODEL) {
        try {
          activeFactionNetwork = decodeNnuePayload(TRAINED_FACTION_NNUE_MODEL);
        } catch {
          activeFactionNetwork = null;
        }
      }
    }
    return activeFactionNetwork;
  }
  if (!mixedInitialized) {
    mixedInitialized = true;
    if (TRAINED_NNUE_MODEL) {
      try {
        activeMixedNetwork = decodeNnuePayload(TRAINED_NNUE_MODEL);
      } catch {
        activeMixedNetwork = null;
      }
    }
  }
  return activeMixedNetwork;
}

/** 运行时动态注入/切换指定玩法变体的 NNUE 权重（方便测试或热加载导出模型） */
export function setRuntimeNnueModel(
  payload: QuantizedNnuePayload | null,
  variant: GameVariant = 'mixed'
): void {
  if (variant === 'faction') {
    factionInitialized = true;
    activeFactionNetwork = payload ? decodeNnuePayload(payload) : null;
    return;
  }
  mixedInitialized = true;
  activeMixedNetwork = payload ? decodeNnuePayload(payload) : null;
}

/**
 * 极速 NNUE v1 前向推理（零堆内存分配）：
 * - sparseIndices[0 .. sparseCount - 1] 为激活的稀疏特征编号
 * - denseFeatures 为长度 20 的稠密特征向量
 * 返回当前轮走方视角的厘兵估值（正数利好轮走方）。
 */
export function forwardNnue(
  net: DecodedNnueNetwork,
  sparseIndices: Int32Array,
  sparseCount: number,
  denseFeatures: Float32Array
): number {
  const h1 = net.hidden1;
  const h2 = net.hidden2;
  const acc1 = net.h1Buf;
  const acc2 = net.h2Buf;
  const b1 = net.b1;
  const w1s = net.w1Sparse;
  const w1d = net.w1Dense;

  // 1. 初始化偏置
  for (let j = 0; j < h1; j++) {
    acc1[j] = b1[j];
  }

  // 2. 累加稀疏特征（通常仅 10~34 个激活索引）
  for (let i = 0; i < sparseCount; i++) {
    const base = sparseIndices[i] * h1;
    for (let j = 0; j < h1; j++) {
      acc1[j] += w1s[base + j];
    }
  }

  // 3. 累加稠密暗子池特征（20 维）
  for (let k = 0; k < NNUE_DENSE_DIM; k++) {
    const v = denseFeatures[k];
    if (v === 0) continue;
    const base = k * h1;
    for (let j = 0; j < h1; j++) {
      acc1[j] += v * w1d[base + j];
    }
  }

  // 4. SCReLU: clamp(x, 0, 1)^2
  for (let j = 0; j < h1; j++) {
    const x = acc1[j];
    if (x <= 0) {
      acc1[j] = 0;
    } else if (x >= 1) {
      acc1[j] = 1;
    } else {
      acc1[j] = x * x;
    }
  }

  // 5. 第二隐藏层 + CReLU
  const b2 = net.b2;
  const w2 = net.w2;
  for (let m = 0; m < h2; m++) {
    acc2[m] = b2[m];
  }
  for (let j = 0; j < h1; j++) {
    const a = acc1[j];
    if (a === 0) continue;
    const base = j * h2;
    for (let m = 0; m < h2; m++) {
      acc2[m] += a * w2[base + m];
    }
  }

  // 6. 输出层
  const w3 = net.w3;
  let out = net.b3;
  for (let m = 0; m < h2; m++) {
    let x = acc2[m];
    if (x <= 0) continue;
    if (x > 1) x = 1;
    out += x * w3[m];
  }

  const cp = out * net.outputScale;
  if (cp > 3500) return 3500;
  if (cp < -3500) return -3500;
  return cp;
}

/**
 * 基于 v1 增量累加器（已预计算 b1 + sum(w1Sparse)）的极速前向推理。
 */
export function forwardNnueFromAccumulator(
  net: DecodedNnueNetwork,
  acc: Float32Array,
  accOffset: number,
  denseFeatures: Float32Array
): number {
  const h1 = net.hidden1;
  const h2 = net.hidden2;
  const acc1 = net.h1Buf;
  const acc2 = net.h2Buf;
  const w1d = net.w1Dense;

  // 1. 从增量稀疏累加器拷贝
  for (let j = 0; j < h1; j++) {
    acc1[j] = acc[accOffset + j];
  }

  // 2. 累加稠密暗子池特征（20 维）
  for (let k = 0; k < NNUE_DENSE_DIM; k++) {
    const v = denseFeatures[k];
    if (v === 0) continue;
    const base = k * h1;
    for (let j = 0; j < h1; j++) {
      acc1[j] += v * w1d[base + j];
    }
  }

  // 3. SCReLU: clamp(x, 0, 1)^2
  for (let j = 0; j < h1; j++) {
    const x = acc1[j];
    if (x <= 0) {
      acc1[j] = 0;
    } else if (x >= 1) {
      acc1[j] = 1;
    } else {
      acc1[j] = x * x;
    }
  }

  // 4. 第二隐藏层 + CReLU
  const b2 = net.b2;
  const w2 = net.w2;
  for (let m = 0; m < h2; m++) {
    acc2[m] = b2[m];
  }
  for (let j = 0; j < h1; j++) {
    const a = acc1[j];
    if (a === 0) continue;
    const base = j * h2;
    for (let m = 0; m < h2; m++) {
      acc2[m] += a * w2[base + m];
    }
  }

  // 5. 输出层
  const w3 = net.w3;
  let out = net.b3;
  for (let m = 0; m < h2; m++) {
    let x = acc2[m];
    if (x <= 0) continue;
    if (x > 1) x = 1;
    out += x * w3[m];
  }

  const cp = out * net.outputScale;
  if (cp > 3500) return 3500;
  if (cp < -3500) return -3500;
  return cp;
}

function evalV2Fc2Fc3(
  net: DecodedNnueNetwork,
  h1Stm: Float32Array,
  h1Nstm: Float32Array
): number {
  const h1 = net.hidden1;
  const h2 = net.hidden2;
  const acc2 = net.h2Buf;
  const b2 = net.b2;
  const w2 = net.w2;

  for (let m = 0; m < h2; m++) {
    acc2[m] = b2[m];
  }
  for (let j = 0; j < h1; j++) {
    const a = h1Stm[j];
    if (a === 0) continue;
    const base = j * h2;
    for (let m = 0; m < h2; m++) {
      acc2[m] += a * w2[base + m];
    }
  }
  const nstmOffset = h1 * h2;
  for (let j = 0; j < h1; j++) {
    const a = h1Nstm[j];
    if (a === 0) continue;
    const base = nstmOffset + j * h2;
    for (let m = 0; m < h2; m++) {
      acc2[m] += a * w2[base + m];
    }
  }

  const w3 = net.w3;
  let out = net.b3;
  for (let m = 0; m < h2; m++) {
    let x = acc2[m];
    if (x <= 0) continue;
    if (x > 1) x = 1;
    out += x * w3[m];
  }

  const cp = out * net.outputScale;
  if (cp > 3500) return 3500;
  if (cp < -3500) return -3500;
  return cp;
}

/**
 * 极速 NNUE v2 双视角全量前向推理（零堆内存分配）。
 */
export function forwardNnueV2(
  net: DecodedNnueNetwork,
  sparseStm: Int32Array,
  countStm: number,
  denseStm: Float32Array,
  sparseNstm: Int32Array,
  countNstm: number,
  denseNstm: Float32Array
): number {
  const h1 = net.hidden1;
  const b1 = net.b1;
  const w1s = net.w1Sparse;
  const w1d = net.w1Dense;
  const h1Stm = net.h1Buf;
  const h1Nstm = net.h1NstmBuf;

  for (let j = 0; j < h1; j++) {
    h1Stm[j] = b1[j];
    h1Nstm[j] = b1[j];
  }

  for (let i = 0; i < countStm; i++) {
    const base = sparseStm[i] * h1;
    for (let j = 0; j < h1; j++) {
      h1Stm[j] += w1s[base + j];
    }
  }
  for (let i = 0; i < countNstm; i++) {
    const base = sparseNstm[i] * h1;
    for (let j = 0; j < h1; j++) {
      h1Nstm[j] += w1s[base + j];
    }
  }

  for (let k = 0; k < NNUE_DENSE_DIM; k++) {
    const vStm = denseStm[k];
    const vNstm = denseNstm[k];
    if (vStm === 0 && vNstm === 0) continue;
    const base = k * h1;
    if (vStm !== 0 && vNstm !== 0) {
      for (let j = 0; j < h1; j++) {
        const w = w1d[base + j];
        h1Stm[j] += vStm * w;
        h1Nstm[j] += vNstm * w;
      }
    } else if (vStm !== 0) {
      for (let j = 0; j < h1; j++) {
        h1Stm[j] += vStm * w1d[base + j];
      }
    } else {
      for (let j = 0; j < h1; j++) {
        h1Nstm[j] += vNstm * w1d[base + j];
      }
    }
  }

  for (let j = 0; j < h1; j++) {
    const xs = h1Stm[j];
    h1Stm[j] = xs <= 0 ? 0 : xs >= 1 ? 1 : xs * xs;
    const xn = h1Nstm[j];
    h1Nstm[j] = xn <= 0 ? 0 : xn >= 1 ? 1 : xn * xn;
  }

  return evalV2Fc2Fc3(net, h1Stm, h1Nstm);
}

/**
 * 基于 v2 双视角增量累加器的极速前向推理。
 */
export function forwardNnueV2FromAccumulators(
  net: DecodedNnueNetwork,
  accStm: Float32Array,
  offStm: number,
  denseStm: Float32Array,
  accNstm: Float32Array,
  offNstm: number,
  denseNstm: Float32Array
): number {
  const h1 = net.hidden1;
  const w1d = net.w1Dense;
  const h1Stm = net.h1Buf;
  const h1Nstm = net.h1NstmBuf;

  for (let j = 0; j < h1; j++) {
    h1Stm[j] = accStm[offStm + j];
    h1Nstm[j] = accNstm[offNstm + j];
  }

  for (let k = 0; k < NNUE_DENSE_DIM; k++) {
    const vStm = denseStm[k];
    const vNstm = denseNstm[k];
    if (vStm === 0 && vNstm === 0) continue;
    const base = k * h1;
    if (vStm !== 0 && vNstm !== 0) {
      for (let j = 0; j < h1; j++) {
        const w = w1d[base + j];
        h1Stm[j] += vStm * w;
        h1Nstm[j] += vNstm * w;
      }
    } else if (vStm !== 0) {
      for (let j = 0; j < h1; j++) {
        h1Stm[j] += vStm * w1d[base + j];
      }
    } else {
      for (let j = 0; j < h1; j++) {
        h1Nstm[j] += vNstm * w1d[base + j];
      }
    }
  }

  for (let j = 0; j < h1; j++) {
    const xs = h1Stm[j];
    h1Stm[j] = xs <= 0 ? 0 : xs >= 1 ? 1 : xs * xs;
    const xn = h1Nstm[j];
    h1Nstm[j] = xn <= 0 ? 0 : xn >= 1 ? 1 : xn * xn;
  }

  return evalV2Fc2Fc3(net, h1Stm, h1Nstm);
}
