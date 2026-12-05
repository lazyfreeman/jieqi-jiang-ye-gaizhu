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

## 推荐：本机多核 CPU 生成数据 + `colab` CLI 直传 GPU 训练（免 GitHub / 免 Drive）

免费版 Colab GPU 运行时通常只有 2 核 vCPU，自对弈生成数据较慢；若本机有多核 CPU（Windows 需安装 MSYS2/MinGW `gcc` + Python `numpy`/`torch`）并安装了 `colab` CLI，可全程在本机终端完成：

1. **本机生成数据（自动分片防中断丢失，支持重复运行续攒分片）**：
   ```powershell
   # 用纯手工引擎在 depth=3 下生成 10,000 局（约 35 分钟，每 2,000 局自动落盘一个压缩分片）
   python training/train_nnue.py --gen-only --depth 3 --gen-games 10000 --chunk-games 2000 --threads 10 --gen-out training/datasets

   # 或用 depth=4 生成更高质量对局（5,000 局约 1.7 小时）
   python training/train_nnue.py --gen-only --depth 4 --gen-games 5000 --chunk-games 1000 --threads 10 --gen-out training/datasets
   ```
   > 若想用已有模型生成数据，可额外加 `--gen-model training/checkpoints/champion.pt`。
2. **一键直传 Colab GPU 训练并自动拉回权重**（自动打包上传代码与 `training/datasets/*.npz` → 申请 GPU → 训练评测 → 拉回 `src/engine/nnueWeights.ts` / `champion.pt` / `train_state.json` → 自动 `colab stop` 释放 GPU）：
   ```powershell
   python training/colab_train.py --gpu T4 --epochs 40
   ```
   > 常用可选参数：
   > - `--auth oauth2`：若未配置 gcloud ADC，可走 OAuth2 登录；
   > - `--gpu L4` / `--gpu A100`：切换更高配 GPU；
   > - `--extra-gens 2`：离线大数据集训完后再顺手在 Colab 上继续 2 代纯 NNUE 自对弈；
   > - `--resume`：连同本地 `training/checkpoints/champion.pt` 一起上传微调。
3. **（备选：网页版 Colab + Google Drive）**：若更习惯网页端操作，也可将 `training/datasets/*.npz` 上传至 Google Drive 的 `MyDrive/jieqi_nnue_v2/datasets/`，打开 `training/Jieqi_NNUE_Colab.ipynb` 并勾选 `USE_LOCAL_DATASETS = True` 运行。
