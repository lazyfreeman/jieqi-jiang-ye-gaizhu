# 动态九宫揭棋 · Google Colab GPU NNUE 训练指南

本目录提供一套完整的离线训练流水线，让你充分利用 **Google AI Pro 的 Colab Pro GPU / 多核 CPU 权益**，为前端纯静态游戏训练超轻量级 **NNUE 神经网络估值器**。

## 为什么采用「Colab 离线训练 + 前端纯 TS 量化推理」？

- **不依赖在线服务器**：游戏部署在 GitHub Pages 与哔哩哔哩 Toy 纯静态环境，不适合把 Colab 当成在线推理后端（会超时断连）。
- **极致轻量化与零依赖**：网络结构为 `Sparse(2634) + Dense(20) → 64 (SCReLU) → 16 (CReLU) → 1`，INT8 量化后仅约 **180–230 KB**（gzip 后 ~100 KB），无需 ONNX Runtime / WASM，前端纯 TypeScript 推理单次仅需 **~5 微秒**。
- **特征严格公平零泄密**：仅编码公开棋盘明暗状态、双方动态 3×3 九宫位置、以及未翻暗子池的公开概率统计，绝不偷看暗子真实身份。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `jieqi_fast.c` | 高速 C11 + OpenMP 多线程自对弈与成对复式竞技场引擎（与 `src/engine/rules.ts`、`src/engine/nnue.ts` 规则与特征 100% 位对齐） |
| `train_nnue.py` | PyTorch GPU 迭代自对弈训练器 + 成对同牌 Elo 评测 + INT8 量化导出脚本 |
| `Jieqi_NNUE_Colab.ipynb` | 一键式 Google Colab Notebook（直接上传或在 Colab 打开即可运行） |

## 如何使用 Google AI Pro 的 Colab 权益

1. 打开 [Google Colab](https://colab.research.google.com/)，选择「上传笔记本」或从 GitHub 打开 `training/Jieqi_NNUE_Colab.ipynb`。
2. 菜单栏点击 **代码执行程序 → 更改运行时类型**：
   - **最推荐：`L4 GPU` + 高 RAM**（算力单元消耗低，CPU 核心充足，最适合多线程自对弈 + GPU 训练）。
   - **快速尝鲜：`T4 GPU`** + `PRESET = 'quick'`（约 5–10 分钟）。
   - **冲刺最强：`A100 GPU`** + `PRESET = 'grandmaster'`（约 1.5–2.5 小时）。
3. 按顺序运行 Notebook 中的 5 个单元格。训练结束后会自动下载 `nnueWeights.ts`（若勾选 Google Drive 也会同步保存备份）。
4. 用下载的 `nnueWeights.ts` 覆盖本仓库的 `src/engine/nnueWeights.ts`，执行 `npm run build` 即可！前端 [ai.ts](../src/engine/ai.ts) 会自动检测并启用 NNUE 神经网络估值，无需修改任何其他代码。
