# 动态九宫揭棋 · Google Colab GPU NNUE v2 训练指南

本目录提供一套完整的离线自对弈训练流水线，利用 Google Colab GPU / 多核 CPU，为纯静态前端训练 **纯 NNUE v2 神经网络估值器**，摆脱对手工静态评估与固定棋子打分的依赖。

## 核心升级亮点（NNUE v2）

- **纯 NNUE 静态估值（`blendWeight = 1.0`）**：第 1 代由手工引擎冷启动（`eval_lambda = 0.50` 强化终局胜负信号），第 2 代起全程使用纯 NNUE 自对弈迭代，推理时直接跳过手工评估。
- **双视角 + 动态将帅相对几何特征**：网络结构为 `Sparse(3530) + Dense(20) → 256×2 (SCReLU) → 32 (CReLU) → 1`，在原有棋盘与动态九宫特征基础上新增相对己方/敌方明将的 5×5 邻域与直线射线几何特征，INT8 量化后约 **1.0 MB**（gzip 后 ~500 KB）。
- **自动校准兵种价值（`pieceValues`）**：训练每代结束后自动在验证集上对量化模型做单子消融（Ablation），反演出网络自己学到的各兵种价值并写入 `nnueWeights.ts`，供前端与 C 引擎用于暗子期望风险计算。
- **跨会话断点续训（`--resume`）**：自动在 Google Drive 保存 `champion.pt`、`train_state.json` 和最近 4 代 `replay_gen*.npz` 回放缓冲，支持多天分次挂机持续变强。

## 文件说明

| 文件 | 作用 |
| --- | --- |
| `jieqi_fast.c` | 高速 C11 + OpenMP 多线程自对弈与复式竞技场引擎（内置每线程 TT 置换表、NMP、Killer 启发、双视角增量累加器，与前端 `rules.ts` / `ai.ts` / `nnue.ts` 100% 位对齐） |
| `train_nnue.py` | PyTorch GPU 迭代自对弈训练器 + 兵种价值自动校准 + 成对复式竞技场 Elo 评测 + INT8 量化导出脚本 |
| `Jieqi_NNUE_Colab.ipynb` | 一键式 Google Colab Notebook（默认开启 Google Drive 断点续训） |

## 如何使用 Google Colab 长时训练

1. 打开 [Google Colab](https://colab.research.google.com/)，上传或从 GitHub 打开 `training/Jieqi_NNUE_Colab.ipynb`。
2. 菜单栏确认 **代码执行程序 → 更改运行时类型 → GPU**：
   - **1–3 小时推荐：`T4 / L4 GPU` + `PRESET = 'long_t4'`**（6 代 × 6000 局，`H1=256, H2=32`，`blendWeight=1.0`）。
   - **冲刺最强：`L4 / A100 GPU` + `PRESET = 'grandmaster'`**（8 代 × 12000 局，后 4 代自动升至 `depth=4`）。
   - **跨会话续训**：保持 `USE_GOOGLE_DRIVE = True` 与 `RESUME = True`，若想在已有代数上继续加训，设置 `EXTRA_GENS = 2`（或更大）再次运行第 4 个单元格即可。
3. 训练结束后第 5 个单元格会打印各代对纯手工引擎的 Elo 曲线与校准出的 `pieceValues`，并自动下载 `nnueWeights.ts`。
4. 用下载的 `nnueWeights.ts` 覆盖仓库中的 [nnueWeights.ts](../src/engine/nnueWeights.ts)，运行 `npm test` 与 `npm run build` 即可生效。
