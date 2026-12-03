/**
 * 动态九宫揭棋 · 轻量 NNUE 估值网络量化权重容器。
 *
 * 使用方法：
 * 1. 打开 training/Jieqi_NNUE_Colab.ipynb（推荐使用 Google AI Pro 的 Colab L4 / A100 GPU）。
 * 2. 运行训练后，脚本会自动导出同名文件 `nnueWeights.ts`（约 120–230 KB）。
 * 3. 用导出的文件覆盖本文件，重新构建即可让 AI 自动启用 NNUE 神经网络估值！
 *
 * 当 `TRAINED_NNUE_MODEL` 为 `null` 时，引擎自动使用内置的高精度手工估值 + 概率期望搜索引擎。
 */

export interface QuantizedNnuePayload {
  /** 模型版本号，用于前后端特征对齐校验 */
  version: number;
  /** 稀疏特征维度，固定为 2634 */
  sparseDim: number;
  /** 稠密暗子池特征维度，固定为 20 */
  denseDim: number;
  /** 第一隐藏层宽度，默认 64 */
  hidden1: number;
  /** 第二隐藏层宽度，默认 16 */
  hidden2: number;
  /** 输出层缩放系数（换算为厘兵 cp） */
  outputScale: number;
  /** 与手工估值的混合权重 (0..1)，例如 0.85 表示 85% NNUE + 15% 手工战术评估 */
  blendWeight: number;
  /** 训练元信息（轮次、样本量、胜率等） */
  meta?: {
    trainedAt?: string;
    games?: number;
    epochs?: number;
    valLoss?: number;
    note?: string;
  };
  /** 各层 INT8 量化缩放因子 */
  scales: {
    w1Sparse: number;
    w1Dense: number;
    w2: number;
    w3: number;
  };
  /** Base64 编码的 Int8Array 权重 */
  weightsB64: {
    w1Sparse: string;
    w1Dense: string;
    w2: string;
    w3: string;
  };
  /** 浮点偏置项（体积极小，仅 64 + 16 + 1 = 81 个数） */
  biases: {
    b1: number[];
    b2: number[];
    b3: number;
  };
}

/**
 * 替换为 Colab 训练导出的权重对象后，前端 AI 将自动启用 NNUE 推理。
 */
export const TRAINED_NNUE_MODEL: QuantizedNnuePayload | null = null;
