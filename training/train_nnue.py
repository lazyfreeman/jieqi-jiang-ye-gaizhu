#!/usr/bin/env python3
"""
动态九宫揭棋 · NNUE 轻量神经网络估值器训练脚本（专为 Google AI Pro Colab GPU 优化）

工作流：
1. 自动用 gcc -O3 -fopenmp 编译 training/jieqi_fast.c 为多线程 C 共享库；
2. 迭代式自对弈（Iterative Self-Play）：
   - Generation 0: 使用高速 C 引擎并行自对弈生成高质量带搜索分 + 胜负结果的局面样本；
   - PyTorch GPU 训练紧凑 NNUE（Sparse 2634 + Dense 20 -> 64 SCReLU -> 16 CReLU -> 1）；
   - 成对复式竞技场（Duplicate-Deal Arena）同牌互换先后手，量化测试 NNUE vs 手工引擎真实 Elo 提升；
   - Generation 1..K: 把最新最优 NNUE 加载回 C 引擎继续自对弈，滚雪球式持续变强！
3. 导出 INT8 量化权重为前端直接可用的 `src/engine/nnueWeights.ts`（约 180–230 KB）。
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import datetime
import json
import math
import os
import subprocess
import sys
import time
from pathlib import Path
from typing import Dict, Tuple

import numpy as np

try:
    import torch
    import torch.nn as nn
except ImportError as exc:
    raise SystemExit(
        "缺少 PyTorch。请在 Google Colab 或已安装 torch 的环境中运行：pip install torch numpy"
    ) from exc


NNUE_VERSION = 1
NNUE_SPARSE_DIM = 2634
NNUE_DENSE_DIM = 20
MAX_ACTIVE_SPARSE = 34
DEFAULT_H1 = 64
DEFAULT_H2 = 16
DEFAULT_OUTPUT_SCALE = 600.0

PRESETS: Dict[str, Dict[str, int | float]] = {
    "quick": {
        "generations": 2,
        "games_per_gen": 1200,
        "search_depth": 2,
        "epochs": 25,
        "arena_pairs": 120,
        "arena_depth": 2,
        "batch_size": 1024,
        "blend_weight": 0.80,
    },
    "standard": {
        "generations": 3,
        "games_per_gen": 4500,
        "search_depth": 3,
        "epochs": 35,
        "arena_pairs": 200,
        "arena_depth": 3,
        "batch_size": 2048,
        "blend_weight": 0.85,
    },
    "grandmaster": {
        "generations": 4,
        "games_per_gen": 12000,
        "search_depth": 3,
        "epochs": 45,
        "arena_pairs": 300,
        "arena_depth": 3,
        "batch_size": 4096,
        "blend_weight": 0.88,
    },
}


def compile_and_load_c_lib(training_dir: Path) -> ctypes.CDLL:
    c_src = training_dir / "jieqi_fast.c"
    so_path = training_dir / "libjieqi_fast.so"
    if not c_src.exists():
        raise FileNotFoundError(f"找不到 C 引擎源文件: {c_src}")

    needs_build = (not so_path.exists()) or (c_src.stat().st_mtime > so_path.stat().st_mtime)
    if needs_build:
        cmd = [
            "gcc",
            "-O3",
            "-march=native",
            "-fopenmp",
            "-shared",
            "-fPIC",
            str(c_src),
            "-o",
            str(so_path),
            "-lm",
        ]
        print(f"[编译] {' '.join(cmd)}")
        subprocess.run(cmd, check=True)

    lib = ctypes.CDLL(str(so_path))

    lib.set_nnue_model.argtypes = [
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_float,
        ctypes.c_float,
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.c_float,
    ]
    lib.set_nnue_model.restype = None

    lib.clear_nnue_model.argtypes = [ctypes.c_int]
    lib.clear_nnue_model.restype = None

    lib.generate_selfplay_batch.argtypes = [
        ctypes.c_int,
        ctypes.c_uint64,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_int32),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
    ]
    lib.generate_selfplay_batch.restype = ctypes.c_int

    lib.run_arena_match.argtypes = [
        ctypes.c_int,
        ctypes.c_uint64,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_int),
    ]
    lib.run_arena_match.restype = None

    return lib


class JieqiNnueNet(nn.Module):
    """与 src/engine/nnue.ts 严格数学等价的紧凑 NNUE 网络。"""

    def __init__(
        self,
        sparse_dim: int = NNUE_SPARSE_DIM,
        dense_dim: int = NNUE_DENSE_DIM,
        h1: int = DEFAULT_H1,
        h2: int = DEFAULT_H2,
        output_scale: float = DEFAULT_OUTPUT_SCALE,
    ) -> None:
        super().__init__()
        self.sparse_dim = sparse_dim
        self.dense_dim = dense_dim
        self.h1 = h1
        self.h2 = h2
        self.output_scale = output_scale

        # 额外保留索引 sparse_dim 作为 padding_idx（永远输出 0），方便定长 batch 向量化
        self.sparse_emb = nn.Embedding(sparse_dim + 1, h1, padding_idx=sparse_dim)
        self.dense_proj = nn.Linear(dense_dim, h1, bias=False)
        self.b1 = nn.Parameter(torch.zeros(h1))
        self.fc2 = nn.Linear(h1, h2)
        self.fc3 = nn.Linear(h2, 1)

        nn.init.normal_(self.sparse_emb.weight, mean=0.0, std=0.04)
        with torch.no_grad():
            self.sparse_emb.weight[sparse_dim].zero_()
        nn.init.xavier_uniform_(self.dense_proj.weight)
        nn.init.xavier_uniform_(self.fc2.weight)
        nn.init.zeros_(self.fc2.bias)
        nn.init.xavier_uniform_(self.fc3.weight)
        nn.init.zeros_(self.fc3.bias)

    def forward(self, sparse_idx: torch.Tensor, dense: torch.Tensor) -> torch.Tensor:
        # sparse_idx: [B, MAX_ACTIVE_SPARSE]，padding 值为 self.sparse_dim
        h1 = self.sparse_emb(sparse_idx).sum(dim=1) + self.dense_proj(dense) + self.b1
        # SCReLU: clamp(x, 0, 1)^2
        h1 = torch.clamp(h1, 0.0, 1.0)
        h1 = h1 * h1
        # CReLU: clamp(x, 0, 1)
        h2 = torch.clamp(self.fc2(h1), 0.0, 1.0)
        out = self.fc3(h2).squeeze(-1) * self.output_scale
        return out


def extract_numpy_weights(model: JieqiNnueNet) -> Dict[str, np.ndarray]:
    """提取与 C / TS 内存布局完全一致的浮点权重数组。"""
    with torch.no_grad():
        w1_sparse = model.sparse_emb.weight[: model.sparse_dim].detach().cpu().numpy().astype(np.float32)
        # nn.Linear(in, out) 权重形状为 [out, in]，需转置为 [in, out] 以匹配 C/TS 行主序
        w1_dense = model.dense_proj.weight.detach().cpu().numpy().T.copy().astype(np.float32)
        b1 = model.b1.detach().cpu().numpy().astype(np.float32)
        w2 = model.fc2.weight.detach().cpu().numpy().T.copy().astype(np.float32)
        b2 = model.fc2.bias.detach().cpu().numpy().astype(np.float32)
        w3 = model.fc3.weight.detach().cpu().numpy().reshape(-1).astype(np.float32)
        b3 = np.float32(model.fc3.bias.detach().cpu().item())
    return {
        "w1_sparse": np.ascontiguousarray(w1_sparse),
        "w1_dense": np.ascontiguousarray(w1_dense),
        "b1": np.ascontiguousarray(b1),
        "w2": np.ascontiguousarray(w2),
        "b2": np.ascontiguousarray(b2),
        "w3": np.ascontiguousarray(w3),
        "b3": b3,
    }


def load_model_into_c(lib: ctypes.CDLL, slot: int, model: JieqiNnueNet, blend_weight: float) -> None:
    w = extract_numpy_weights(model)
    lib.set_nnue_model(
        slot,
        model.h1,
        model.h2,
        ctypes.c_float(model.output_scale),
        ctypes.c_float(blend_weight),
        w["w1_sparse"].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w["w1_dense"].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w["b1"].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w["w2"].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w["b2"].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w["w3"].ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        ctypes.c_float(float(w["b3"])),
    )


def generate_dataset(
    lib: ctypes.CDLL,
    num_games: int,
    base_seed: int,
    search_depth: int,
    model_slot: int,
    noise_cp: int,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    max_samples = num_games * 140
    sparse = np.full((max_samples, MAX_ACTIVE_SPARSE), -1, dtype=np.int32)
    dense = np.zeros((max_samples, NNUE_DENSE_DIM), dtype=np.float32)
    scores = np.zeros((max_samples,), dtype=np.float32)
    results = np.zeros((max_samples,), dtype=np.float32)

    t0 = time.time()
    n = lib.generate_selfplay_batch(
        num_games,
        ctypes.c_uint64(base_seed),
        search_depth,
        model_slot,
        noise_cp,
        max_samples,
        sparse.ctypes.data_as(ctypes.POINTER(ctypes.c_int32)),
        dense.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        scores.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        results.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
    )
    dt = max(1e-6, time.time() - t0)
    print(
        f"[自对弈] {num_games} 局 (depth={search_depth}, slot={model_slot}) -> "
        f"{n:,} 局面样本，耗时 {dt:.1f}s ({num_games / dt:.1f} 局/s, {n / dt:.0f} 局面/s)"
    )

    sparse = sparse[:n].copy()
    # 将 -1 填充替换为 padding_idx = NNUE_SPARSE_DIM
    sparse[sparse < 0] = NNUE_SPARSE_DIM
    return sparse, dense[:n].copy(), scores[:n].copy(), results[:n].copy()


def train_model_gpu(
    model: JieqiNnueNet,
    sparse_np: np.ndarray,
    dense_np: np.ndarray,
    scores_np: np.ndarray,
    results_np: np.ndarray,
    epochs: int,
    batch_size: int,
    lr: float,
    eval_lambda: float,
    device: torch.device,
) -> float:
    n = len(scores_np)
    perm = np.random.permutation(n)
    val_n = max(512, int(n * 0.08))
    val_idx = perm[:val_n]
    trn_idx = perm[val_n:]

    # 整个数据集仅几十 MB，直接常驻 GPU 显存，单 epoch 仅需 ~0.1s！
    sp_trn = torch.from_numpy(sparse_np[trn_idx]).long().to(device)
    dn_trn = torch.from_numpy(dense_np[trn_idx]).float().to(device)
    sc_trn = torch.from_numpy(scores_np[trn_idx]).float().to(device)
    rs_trn = torch.from_numpy(results_np[trn_idx]).float().to(device)

    sp_val = torch.from_numpy(sparse_np[val_idx]).long().to(device)
    dn_val = torch.from_numpy(dense_np[val_idx]).float().to(device)
    sc_val = torch.from_numpy(scores_np[val_idx]).float().to(device)
    rs_val = torch.from_numpy(results_np[val_idx]).float().to(device)

    wdl_scale = 400.0
    target_trn = eval_lambda * torch.sigmoid(sc_trn / wdl_scale) + (1.0 - eval_lambda) * rs_trn
    target_val = eval_lambda * torch.sigmoid(sc_val / wdl_scale) + (1.0 - eval_lambda) * rs_val

    model.to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=2e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs, eta_min=lr * 0.05)

    best_val = float("inf")
    best_state = None
    trn_n = len(trn_idx)

    for ep in range(1, epochs + 1):
        model.train()
        order = torch.randperm(trn_n, device=device)
        trn_loss_sum = 0.0
        steps = 0

        for start in range(0, trn_n, batch_size):
            idx = order[start : start + batch_size]
            pred_cp = model(sp_trn[idx], dn_trn[idx])
            pred_wdl = torch.sigmoid(pred_cp / wdl_scale)
            loss = torch.mean((pred_wdl - target_trn[idx]) ** 2)

            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            optimizer.step()
            with torch.no_grad():
                model.sparse_emb.weight[model.sparse_dim].zero_()

            trn_loss_sum += float(loss.item())
            steps += 1

        scheduler.step()

        model.eval()
        with torch.no_grad():
            val_pred_cp = model(sp_val, dn_val)
            val_pred_wdl = torch.sigmoid(val_pred_cp / wdl_scale)
            val_loss = float(torch.mean((val_pred_wdl - target_val) ** 2).item())

        if val_loss < best_val:
            best_val = val_loss
            best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}

        if ep == 1 or ep % 5 == 0 or ep == epochs:
            print(
                f"  Epoch {ep:3d}/{epochs} | train_wdl_mse={trn_loss_sum / max(1, steps):.5f} "
                f"| val_wdl_mse={val_loss:.5f} | lr={scheduler.get_last_lr()[0]:.5f}"
            )

    if best_state is not None:
        model.load_state_dict(best_state)
        model.to(device)
    return best_val


def run_arena(
    lib: ctypes.CDLL,
    num_pairs: int,
    base_seed: int,
    search_depth: int,
    slot_a: int,
    slot_b: int,
    label_a: str,
    label_b: str,
) -> Tuple[float, float]:
    stats = (ctypes.c_int * 3)()
    t0 = time.time()
    lib.run_arena_match(
        num_pairs,
        ctypes.c_uint64(base_seed),
        search_depth,
        slot_a,
        slot_b,
        stats,
    )
    dt = time.time() - t0
    wa, wb, dr = int(stats[0]), int(stats[1]), int(stats[2])
    total = wa + wb + dr
    score_rate = (wa + 0.5 * dr) / max(1, total)
    clamped = min(0.995, max(0.005, score_rate))
    elo_diff = -400.0 * math.log10(1.0 / clamped - 1.0)
    print(
        f"[复式竞技场] {label_a} vs {label_b} ({total} 局, depth={search_depth}, {dt:.1f}s): "
        f"胜 {wa} / 负 {wb} / 和 {dr} | 得分率 {score_rate * 100:.1f}% | 估算 Elo 差 {elo_diff:+.1f}"
    )
    return score_rate, elo_diff


def quantize_int8(arr: np.ndarray) -> Tuple[str, float, np.ndarray]:
    flat = arr.reshape(-1).astype(np.float32)
    max_abs = float(np.max(np.abs(flat)))
    scale = max(max_abs / 127.0, 1e-6)
    q = np.clip(np.round(flat / scale), -127, 127).astype(np.int8)
    b64 = base64.b64encode(q.tobytes()).decode("ascii")
    deq = q.astype(np.float32) * scale
    return b64, scale, deq.reshape(arr.shape)


def export_ts_weights(
    model: JieqiNnueNet,
    output_ts: Path,
    blend_weight: float,
    meta: Dict[str, object],
) -> None:
    w = extract_numpy_weights(model)
    w1s_b64, w1s_scale, w1s_deq = quantize_int8(w["w1_sparse"])
    w1d_b64, w1d_scale, w1d_deq = quantize_int8(w["w1_dense"])
    w2_b64, w2_scale, w2_deq = quantize_int8(w["w2"])
    w3_b64, w3_scale, w3_deq = quantize_int8(w["w3"])

    # 快速校验 FP32 vs INT8 量化误差
    rng = np.random.default_rng(0)
    sample_sp = rng.integers(0, NNUE_SPARSE_DIM, size=(256, 24))
    sample_dn = rng.random((256, NNUE_DENSE_DIM)).astype(np.float32)

    def np_forward(w1s, w1d, b1, w2, b2, w3, b3):
        h1 = w1s[sample_sp].sum(axis=1) + sample_dn @ w1d + b1
        h1 = np.clip(h1, 0.0, 1.0) ** 2
        h2 = np.clip(h1 @ w2 + b2, 0.0, 1.0)
        return (h2 @ w3 + b3) * model.output_scale

    fp32_out = np_forward(w["w1_sparse"], w["w1_dense"], w["b1"], w["w2"], w["b2"], w["w3"], w["b3"])
    int8_out = np_forward(w1s_deq, w1d_deq, w["b1"], w2_deq, w["b2"], w3_deq, w["b3"])
    mae = float(np.mean(np.abs(fp32_out - int8_out)))
    max_err = float(np.max(np.abs(fp32_out - int8_out)))
    print(f"[量化校验] INT8 vs FP32: MAE={mae:.2f} cp, MaxErr={max_err:.2f} cp")

    payload = {
        "version": NNUE_VERSION,
        "sparseDim": NNUE_SPARSE_DIM,
        "denseDim": NNUE_DENSE_DIM,
        "hidden1": model.h1,
        "hidden2": model.h2,
        "outputScale": model.output_scale,
        "blendWeight": round(float(blend_weight), 3),
        "meta": meta,
        "scales": {
            "w1Sparse": round(w1s_scale, 8),
            "w1Dense": round(w1d_scale, 8),
            "w2": round(w2_scale, 8),
            "w3": round(w3_scale, 8),
        },
        "weightsB64": {
            "w1Sparse": w1s_b64,
            "w1Dense": w1d_b64,
            "w2": w2_b64,
            "w3": w3_b64,
        },
        "biases": {
            "b1": [round(float(x), 6) for x in w["b1"].tolist()],
            "b2": [round(float(x), 6) for x in w["b2"].tolist()],
            "b3": round(float(w["b3"]), 6),
        },
    }

    ts_content = (
        "/**\n"
        " * 自动生成的动态九宫揭棋 NNUE 量化权重文件。\n"
        f" * 生成时间: {meta.get('trainedAt', '')}\n"
        f" * 训练元信息: {json.dumps(meta, ensure_ascii=False)}\n"
        " */\n\n"
        "export interface QuantizedNnuePayload {\n"
        "  version: number;\n"
        "  sparseDim: number;\n"
        "  denseDim: number;\n"
        "  hidden1: number;\n"
        "  hidden2: number;\n"
        "  outputScale: number;\n"
        "  blendWeight: number;\n"
        "  meta?: {\n"
        "    trainedAt?: string;\n"
        "    games?: number;\n"
        "    epochs?: number;\n"
        "    valLoss?: number;\n"
        "    note?: string;\n"
        "  };\n"
        "  scales: {\n"
        "    w1Sparse: number;\n"
        "    w1Dense: number;\n"
        "    w2: number;\n"
        "    w3: number;\n"
        "  };\n"
        "  weightsB64: {\n"
        "    w1Sparse: string;\n"
        "    w1Dense: string;\n"
        "    w2: string;\n"
        "    w3: string;\n"
        "  };\n"
        "  biases: {\n"
        "    b1: number[];\n"
        "    b2: number[];\n"
        "    b3: number;\n"
        "  };\n"
        "}\n\n"
        f"export const TRAINED_NNUE_MODEL: QuantizedNnuePayload | null = {json.dumps(payload, ensure_ascii=False, indent=2)};\n"
    )

    output_ts.parent.mkdir(parents=True, exist_ok=True)
    output_ts.write_text(ts_content, encoding="utf-8")
    size_kb = output_ts.stat().st_size / 1024.0
    print(f"[导出完成] 已写入 {output_ts} ({size_kb:.1f} KB)")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="动态九宫揭棋 NNUE 迭代自对弈训练器")
    parser.add_argument("--preset", choices=list(PRESETS.keys()), default="standard")
    parser.add_argument("--generations", type=int, default=None)
    parser.add_argument("--games-per-gen", type=int, default=None)
    parser.add_argument("--depth", type=int, default=None)
    parser.add_argument("--epochs", type=int, default=None)
    parser.add_argument("--batch-size", type=int, default=None)
    parser.add_argument("--lr", type=float, default=3e-3)
    parser.add_argument("--eval-lambda", type=float, default=0.65, help="搜索分与真实胜负的混合权重")
    parser.add_argument("--blend-weight", type=float, default=None, help="NNUE 在推理时的混合权重")
    parser.add_argument("--arena-pairs", type=int, default=None)
    parser.add_argument("--arena-depth", type=int, default=None)
    parser.add_argument("--save-dir", type=Path, default=Path("training/checkpoints"))
    parser.add_argument("--export-ts", type=Path, default=Path("src/engine/nnueWeights.ts"))
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    cfg = dict(PRESETS[args.preset])
    generations = args.generations or int(cfg["generations"])
    games_per_gen = args.games_per_gen or int(cfg["games_per_gen"])
    search_depth = args.depth or int(cfg["search_depth"])
    epochs = args.epochs or int(cfg["epochs"])
    batch_size = args.batch_size or int(cfg["batch_size"])
    blend_weight = args.blend_weight if args.blend_weight is not None else float(cfg["blend_weight"])
    arena_pairs = args.arena_pairs or int(cfg["arena_pairs"])
    arena_depth = args.arena_depth or int(cfg["arena_depth"])

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print("=" * 68)
    print(f"动态九宫揭棋 NNUE 训练器 | preset={args.preset} | device={device}")
    if device.type == "cuda":
        print(f"GPU: {torch.cuda.get_device_name(0)}")
    print(
        f"配置: {generations} 代 × {games_per_gen} 局/代 (depth={search_depth}), "
        f"{epochs} epochs/代, blend={blend_weight}"
    )
    print("=" * 68)

    training_dir = Path(__file__).resolve().parent
    lib = compile_and_load_c_lib(training_dir)
    args.save_dir.mkdir(parents=True, exist_ok=True)

    best_model = JieqiNnueNet()
    has_champion = False
    best_val_loss = float("inf")
    total_games = 0

    # 滑动窗口保留最近 2 代样本，防止灾难性遗忘同时持续提纯数据质量
    buf_sp, buf_dn, buf_sc, buf_rs = [], [], [], []

    for gen in range(generations):
        print(f"\n--- Generation {gen + 1}/{generations} ---")
        selfplay_slot = 0 if has_champion else -1
        if has_champion:
            load_model_into_c(lib, 0, best_model, blend_weight)
        else:
            lib.clear_nnue_model(0)

        sp, dn, sc, rs = generate_dataset(
            lib=lib,
            num_games=games_per_gen,
            base_seed=100000 * (gen + 1) + int(time.time()) % 10000,
            search_depth=search_depth,
            model_slot=selfplay_slot,
            noise_cp=28 if gen == 0 else 20,
        )
        total_games += games_per_gen

        buf_sp.append(sp)
        buf_dn.append(dn)
        buf_sc.append(sc)
        buf_rs.append(rs)
        if len(buf_sp) > 2:
            buf_sp.pop(0); buf_dn.pop(0); buf_sc.pop(0); buf_rs.pop(0)

        all_sp = np.concatenate(buf_sp, axis=0)
        all_dn = np.concatenate(buf_dn, axis=0)
        all_sc = np.concatenate(buf_sc, axis=0)
        all_rs = np.concatenate(buf_rs, axis=0)
        print(f"[训练集] 合并后样本总量: {len(all_sc):,}")

        cand_model = JieqiNnueNet()
        if has_champion:
            cand_model.load_state_dict(best_model.state_dict())

        gen_lr = args.lr * (0.75 ** gen)
        val_loss = train_model_gpu(
            model=cand_model,
            sparse_np=all_sp,
            dense_np=all_dn,
            scores_np=all_sc,
            results_np=all_rs,
            epochs=epochs,
            batch_size=batch_size,
            lr=gen_lr,
            eval_lambda=args.eval_lambda,
            device=device,
        )

        # 竞技场检验：候选 NNUE (slot 1) vs 纯手工引擎 (-1) 及 上一代冠军 (slot 0)
        load_model_into_c(lib, 1, cand_model, blend_weight)
        hc_rate, hc_elo = run_arena(
            lib,
            num_pairs=arena_pairs,
            base_seed=777000 + gen * 1000,
            search_depth=arena_depth,
            slot_a=1,
            slot_b=-1,
            label_a=f"NNUE-gen{gen + 1}",
            label_b="Handcrafted",
        )

        promoted = True
        if has_champion:
            champ_rate, _ = run_arena(
                lib,
                num_pairs=arena_pairs,
                base_seed=888000 + gen * 1000,
                search_depth=arena_depth,
                slot_a=1,
                slot_b=0,
                label_a=f"NNUE-gen{gen + 1}",
                label_b="PrevChampion",
            )
            promoted = champ_rate >= 0.495

        if promoted or not has_champion:
            best_model.load_state_dict(cand_model.state_dict())
            has_champion = True
            best_val_loss = val_loss
            ckpt_path = args.save_dir / f"nnue_gen{gen + 1}.pt"
            torch.save(best_model.state_dict(), ckpt_path)
            print(f"[晋级] Generation {gen + 1} 成为新冠军模型 -> 已保存 {ckpt_path}")

            meta = {
                "trainedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "games": total_games,
                "epochs": epochs * (gen + 1),
                "valLoss": round(best_val_loss, 5),
                "note": f"preset={args.preset}, gen={gen + 1}, vs_handcrafted={hc_rate * 100:.1f}% ({hc_elo:+.1f} Elo)",
            }
            export_ts_weights(best_model, args.export_ts, blend_weight, meta)
        else:
            print(f"[保留] 本代未超越上一代冠军，保留上一代权重。")

    print("\n全部训练流程结束！请将导出的 src/engine/nnueWeights.ts 放回项目并运行 npm run build。")


if __name__ == "__main__":
    main()
