#!/usr/bin/env python3
"""
动态九宫揭棋 · NNUE v2 轻量神经网络估值器训练脚本（专为 Google Colab 长时训练优化）

特性：
1. NNUE v2 双视角 + 动态九宫/将帅相对几何特征 (Sparse 3530 + Dense 20 -> 256×2 -> 32 -> 1)；
2. 纯 NNUE 课程学习：Gen 0 由手工引擎冷启动，Gen >= 1 全面切换至纯 NNUE (blend=1.0) 自对弈；
3. 自动从训练好的量化网络中校准各兵种价值 pieceValues[8]，取代固定手工子力表用于暗子期望计算；
4. 完整支持 Google Drive 跨会话断点续训（champion.pt + train_state.json + 最近 4 代 replay_gen*.npz）；
5. 导出 INT8 量化权重为前端直接可用的 `src/engine/nnueWeights.ts`。
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import datetime
import json
import math
import os
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np

try:
    import torch
    import torch.nn as nn
except ImportError as exc:
    raise SystemExit(
        "缺少 PyTorch。请在 Google Colab 或已安装 torch 的环境中运行：pip install torch numpy"
    ) from exc


NNUE_VERSION = 2
NNUE_V1_SPARSE_DIM = 2634
NNUE_V2_SPARSE_DIM = 3530
NNUE_SPARSE_DIM = NNUE_V2_SPARSE_DIM
NNUE_DENSE_DIM = 20
MAX_ACTIVE_SPARSE = 96
DEFAULT_H1 = 256
DEFAULT_H2 = 32
DEFAULT_OUTPUT_SCALE = 600.0
REPLAY_WINDOW = 4
HC_PIECE_VALUES = [0, 360, 255, 270, 445, 940, 490, 145]

PRESETS: Dict[str, Dict[str, int | float]] = {
    "quick": {
        "generations": 2,
        "games_per_gen": 1500,
        "search_depth": 3,
        "epochs": 25,
        "arena_pairs": 120,
        "arena_depth": 3,
        "batch_size": 1024,
        "blend_weight": 1.0,
    },
    "long_t4": {
        "generations": 6,
        "games_per_gen": 6000,
        "search_depth": 3,
        "epochs": 30,
        "arena_pairs": 200,
        "arena_depth": 3,
        "batch_size": 2048,
        "blend_weight": 1.0,
    },
    "standard": {
        "generations": 4,
        "games_per_gen": 4500,
        "search_depth": 3,
        "epochs": 30,
        "arena_pairs": 200,
        "arena_depth": 3,
        "batch_size": 2048,
        "blend_weight": 1.0,
    },
    "grandmaster": {
        "generations": 8,
        "games_per_gen": 12000,
        "search_depth": 3,
        "epochs": 35,
        "arena_pairs": 300,
        "arena_depth": 3,
        "batch_size": 4096,
        "blend_weight": 1.0,
    },
}


def compile_and_load_c_lib(training_dir: Path, threads: Optional[int] = None) -> ctypes.CDLL:
    if threads is not None and threads > 0:
        os.environ["OMP_NUM_THREADS"] = str(threads)

    c_src = training_dir / "jieqi_fast.c"
    is_win = (sys.platform == "win32") or (os.name == "nt")
    lib_path = training_dir / ("libjieqi_fast.dll" if is_win else "libjieqi_fast.so")
    if not c_src.exists():
        raise FileNotFoundError(f"找不到 C 引擎源文件: {c_src}")

    gcc_exe = shutil.which("gcc")
    needs_build = (not lib_path.exists()) or (c_src.stat().st_mtime > lib_path.stat().st_mtime)
    if needs_build:
        if not gcc_exe:
            raise RuntimeError("未找到 gcc 编译器。Windows 请安装 MSYS2/MinGW-w64 并将其 bin 加入 PATH。")
        base_cmd = [
            gcc_exe,
            "-O3",
            "-march=native",
            "-ffast-math",
            "-fopenmp",
            "-shared",
        ]
        if not is_win:
            base_cmd.append("-fPIC")

        # Windows 下 MinGW ld.exe 遇到含中文/非 ASCII 路径会链接失败，先在纯 ASCII 临时目录编译再拷回
        has_non_ascii = any(ord(ch) > 127 for ch in str(lib_path))
        if is_win and has_non_ascii:
            with tempfile.TemporaryDirectory(prefix="jieqi_build_") as tmp_dir:
                tmp_path = Path(tmp_dir)
                tmp_src = tmp_path / c_src.name
                tmp_out = tmp_path / lib_path.name
                shutil.copy2(c_src, tmp_src)
                cmd = base_cmd + [str(tmp_src), "-o", str(tmp_out), "-lm"]
                print(f"[编译] {' '.join(cmd)}")
                subprocess.run(cmd, check=True)
                shutil.copy2(tmp_out, lib_path)
        else:
            cmd = base_cmd + [str(c_src), "-o", str(lib_path), "-lm"]
            print(f"[编译] {' '.join(cmd)}")
            subprocess.run(cmd, check=True)

    if is_win and hasattr(os, "add_dll_directory"):
        # 确保 ctypes 能找到 MSYS2/MinGW 的 libgomp-1.dll 等 OpenMP 运行库
        dll_dirs = [str(training_dir)]
        if gcc_exe:
            dll_dirs.append(str(Path(gcc_exe).resolve().parent))
        for d in dll_dirs:
            if os.path.isdir(d):
                try:
                    os.add_dll_directory(d)
                except OSError:
                    pass

    lib = ctypes.CDLL(str(lib_path))

    lib.set_nnue_model.argtypes = [
        ctypes.c_int,
        ctypes.c_int,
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
        ctypes.POINTER(ctypes.c_int32),
    ]
    lib.set_nnue_model.restype = None

    lib.clear_nnue_model.argtypes = [ctypes.c_int]
    lib.clear_nnue_model.restype = None

    lib.set_game_variant.argtypes = [ctypes.c_int]
    lib.set_game_variant.restype = None

    lib.generate_selfplay_batch.argtypes = [
        ctypes.c_int,
        ctypes.c_uint64,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.POINTER(ctypes.c_uint16),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_float),
        ctypes.POINTER(ctypes.c_int32),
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


def build_mirror_sparse_map() -> np.ndarray:
    """构建棋盘左右对称（列 c -> 8 - c，九宫 minCol -> 6 - minCol，相对将帅 dc -> -dc）的稀疏索引映射表。"""
    m = np.arange(NNUE_SPARSE_DIM + 1, dtype=np.int32)
    for idx in range(2520):
        ch = idx // 90
        sq = idx % 90
        r = sq // 9
        c = sq % 9
        m[idx] = ch * 90 + r * 9 + (8 - c)
    for idx in range(2521, 2577):
        k = idx - 2521
        r = k // 7
        c = k % 7
        m[idx] = 2521 + r * 7 + (6 - c)
    for idx in range(2578, 2634):
        k = idx - 2578
        r = k // 7
        c = k % 7
        m[idx] = 2578 + r * 7 + (6 - c)

    for base in (2634, 3082):
        for cat in range(16):
            for slot in range(28):
                if slot < 24:
                    raw = slot if slot < 12 else slot + 1
                    dr = raw // 5 - 2
                    dc = raw % 5 - 2
                    dc_m = -dc
                    raw_m = (dr + 2) * 5 + (dc_m + 2)
                    slot_m = raw_m if raw_m < 12 else raw_m - 1
                elif slot == 24:
                    slot_m = 25
                elif slot == 25:
                    slot_m = 24
                else:
                    slot_m = slot
                m[base + cat * 28 + slot] = base + cat * 28 + slot_m

    assert np.array_equal(m[m], np.arange(NNUE_SPARSE_DIM + 1, dtype=np.int32)), "Mirror map involution check failed"
    return m


def build_flip_perspective_map() -> np.ndarray:
    """构建视角翻转（红黑互换、行号翻转 r -> 9 - r、己方/敌方九宫及相对将帅特征互换）的稀疏索引映射表。"""
    m = np.arange(NNUE_SPARSE_DIM + 1, dtype=np.int32)

    for ch in range(28):
        if ch < 7:
            ch_f = ch + 7
        elif ch < 14:
            ch_f = ch - 7
        elif ch < 21:
            ch_f = ch + 7
        else:
            ch_f = ch - 7
        for sq in range(90):
            r = sq // 9
            c = sq % 9
            m[ch * 90 + sq] = ch_f * 90 + (9 - r) * 9 + c

    m[2520] = 2577
    m[2577] = 2520
    for r in range(8):
        for c in range(7):
            m[2521 + r * 7 + c] = 2578 + (7 - r) * 7 + c
            m[2578 + r * 7 + c] = 2521 + (7 - r) * 7 + c

    for cat in range(16):
        if cat < 7:
            cat_f = cat + 7
        elif cat < 14:
            cat_f = cat - 7
        elif cat == 14:
            cat_f = 15
        else:
            cat_f = 14

        for slot in range(28):
            if slot < 24:
                raw = slot if slot < 12 else slot + 1
                dr = raw // 5 - 2
                dc = raw % 5 - 2
                dr_f = -dr
                raw_f = (dr_f + 2) * 5 + (dc + 2)
                slot_f = raw_f if raw_f < 12 else raw_f - 1
            elif slot == 26:
                slot_f = 27
            elif slot == 27:
                slot_f = 26
            else:
                slot_f = slot
            m[2634 + cat * 28 + slot] = 3082 + cat_f * 28 + slot_f
            m[3082 + cat * 28 + slot] = 2634 + cat_f * 28 + slot_f

    assert np.array_equal(m[m], np.arange(NNUE_SPARSE_DIM + 1, dtype=np.int32)), "Flip map involution check failed"
    return m


MIRROR_SPARSE_MAP = build_mirror_sparse_map()
FLIP_PERSPECTIVE_MAP = build_flip_perspective_map()
assert np.array_equal(
    FLIP_PERSPECTIVE_MAP[MIRROR_SPARSE_MAP],
    MIRROR_SPARSE_MAP[FLIP_PERSPECTIVE_MAP],
), "Flip/Mirror commutativity check failed"


def flip_dense_torch(dense: torch.Tensor, is_faction: bool = False) -> torch.Tensor:
    """将稠密特征向量从 stm 视角翻转为 nstm 视角。"""
    flipped = dense.clone()
    flipped[:, 0:7] = dense[:, 7:14]
    flipped[:, 7:14] = dense[:, 0:7]
    if is_faction:
        flipped[:, 14] = dense[:, 15]
        flipped[:, 15] = dense[:, 14]
    else:
        flipped[:, 15] = torch.where(
            dense[:, 14] > 0.0,
            (1.0 - dense[:, 15]).clamp(0.0, 1.0),
            torch.zeros_like(dense[:, 15]),
        )
    flipped[:, 16] = dense[:, 17]
    flipped[:, 17] = dense[:, 16]
    flipped[:, 18] = dense[:, 19]
    flipped[:, 19] = dense[:, 18]
    return flipped


class JieqiNnueV2Net(nn.Module):
    """与 src/engine/nnue.ts v2 严格数学等价的双视角 NNUE 网络。"""

    def __init__(
        self,
        sparse_dim: int = NNUE_SPARSE_DIM,
        dense_dim: int = NNUE_DENSE_DIM,
        h1: int = DEFAULT_H1,
        h2: int = DEFAULT_H2,
        output_scale: float = DEFAULT_OUTPUT_SCALE,
        is_faction: bool = False,
    ) -> None:
        super().__init__()
        self.version = NNUE_VERSION
        self.sparse_dim = sparse_dim
        self.dense_dim = dense_dim
        self.h1 = h1
        self.h2 = h2
        self.output_scale = output_scale
        self.is_faction = bool(is_faction)

        self.sparse_emb = nn.Embedding(sparse_dim + 1, h1, padding_idx=sparse_dim)
        self.dense_proj = nn.Linear(dense_dim, h1, bias=False)
        self.b1 = nn.Parameter(torch.full((h1,), 0.05))
        self.fc2 = nn.Linear(h1 * 2, h2)
        self.fc3 = nn.Linear(h2, 1)

        self.register_buffer(
            "flip_map",
            torch.from_numpy(FLIP_PERSPECTIVE_MAP).long(),
            persistent=False,
        )

        nn.init.normal_(self.sparse_emb.weight, mean=0.0, std=0.04)
        with torch.no_grad():
            self.sparse_emb.weight[sparse_dim].zero_()
        nn.init.xavier_uniform_(self.dense_proj.weight)
        nn.init.xavier_uniform_(self.fc2.weight)
        nn.init.constant_(self.fc2.bias, 0.05)
        nn.init.xavier_uniform_(self.fc3.weight)
        nn.init.zeros_(self.fc3.bias)

    def clamp_weights_(self) -> None:
        """限制权重幅度以防 INT8 全局量化出现离群值退化，并保持 padding_idx 为 0。"""
        with torch.no_grad():
            self.sparse_emb.weight.clamp_(-1.98, 1.98)
            self.sparse_emb.weight[self.sparse_dim].zero_()
            self.dense_proj.weight.clamp_(-1.98, 1.98)
            self.fc2.weight.clamp_(-1.98, 1.98)
            self.fc3.weight.clamp_(-2.5, 2.5)

    def forward(self, sparse_stm: torch.Tensor, dense_stm: torch.Tensor) -> torch.Tensor:
        sparse_nstm = self.flip_map[sparse_stm]
        dense_nstm = flip_dense_torch(dense_stm, is_faction=self.is_faction)

        h1_stm = self.sparse_emb(sparse_stm).sum(dim=1) + self.dense_proj(dense_stm) + self.b1
        h1_nstm = self.sparse_emb(sparse_nstm).sum(dim=1) + self.dense_proj(dense_nstm) + self.b1

        h1_stm = torch.clamp(h1_stm, 0.0, 1.0)
        h1_stm = h1_stm * h1_stm
        h1_nstm = torch.clamp(h1_nstm, 0.0, 1.0)
        h1_nstm = h1_nstm * h1_nstm

        h1_cat = torch.cat([h1_stm, h1_nstm], dim=1)
        h2 = torch.clamp(self.fc2(h1_cat), 0.0, 1.0)
        out = self.fc3(h2).squeeze(-1) * self.output_scale
        return out


def extract_numpy_weights(model: JieqiNnueV2Net) -> Dict[str, np.ndarray]:
    with torch.no_grad():
        w1_sparse = model.sparse_emb.weight[: model.sparse_dim].detach().cpu().numpy().astype(np.float32)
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


def quantize_int8(arr: np.ndarray) -> Tuple[str, float, np.ndarray]:
    flat = arr.reshape(-1).astype(np.float32)
    max_abs = float(np.max(np.abs(flat)))
    scale = max(max_abs / 127.0, 1e-6)
    q = np.clip(np.round(flat / scale), -127, 127).astype(np.int8)
    b64 = base64.b64encode(q.tobytes()).decode("ascii")
    deq = q.astype(np.float32) * scale
    return b64, scale, deq.reshape(arr.shape)


def dequantize_model_weights(model: JieqiNnueV2Net) -> Dict[str, np.ndarray]:
    w = extract_numpy_weights(model)
    for key in ("w1_sparse", "w1_dense", "w2", "w3"):
        _, _, deq = quantize_int8(w[key])
        w[key] = np.ascontiguousarray(deq)
    return w


def calibrate_piece_values(
    model: JieqiNnueV2Net,
    val_sparse: np.ndarray,
    val_dense: np.ndarray,
    device: torch.device,
) -> List[int]:
    """
    通过真实验证集局面做单子消融（Ablation），从训练好的 NNUE 网络中自动提取各兵种的厘兵价值。
    返回长度 8: [0, kingPoolVal, advisor, elephant, horse, chariot, cannon, soldier]。
    """
    n_samples = min(2048, len(val_sparse))
    if n_samples < 64:
        return [0, 360, 255, 270, 445, 940, 490, 145]

    sp_sub = torch.from_numpy(val_sparse[:n_samples].astype(np.int64)).to(device)
    dn_sub = torch.from_numpy(val_dense[:n_samples]).float().to(device)

    model.eval()
    with torch.no_grad():
        base_cp = model(sp_sub, dn_sub)

        learned = [0, 360, 255, 270, 445, 940, 490, 145]
        non_king_vals: List[float] = []
        for pt in range(2, 8):
            pt_idx = pt - 1
            diffs: List[torch.Tensor] = []

            own_lo = pt_idx * 90
            own_hi = own_lo + 90
            own_mask = (sp_sub >= own_lo) & (sp_sub < own_hi)
            has_own = own_mask.any(dim=1)
            if has_own.sum().item() >= 8:
                sp_mod = sp_sub[has_own].clone()
                m_rows = own_mask[has_own]
                first_col = m_rows.float().argmax(dim=1)
                row_idx = torch.arange(sp_mod.size(0), device=device)
                sp_mod[row_idx, first_col] = model.sparse_dim
                mod_cp = model(sp_mod, dn_sub[has_own])
                diffs.append(base_cp[has_own] - mod_cp)

            en_lo = (7 + pt_idx) * 90
            en_hi = en_lo + 90
            en_mask = (sp_sub >= en_lo) & (sp_sub < en_hi)
            has_en = en_mask.any(dim=1)
            if has_en.sum().item() >= 8:
                sp_mod = sp_sub[has_en].clone()
                m_rows = en_mask[has_en]
                first_col = m_rows.float().argmax(dim=1)
                row_idx = torch.arange(sp_mod.size(0), device=device)
                sp_mod[row_idx, first_col] = model.sparse_dim
                mod_cp = model(sp_mod, dn_sub[has_en])
                diffs.append(mod_cp - base_cp[has_en])

            if diffs:
                all_d = torch.cat(diffs, dim=0)
                med = float(torch.median(all_d).item())
                val = int(max(60, min(1500, round(med))))
                learned[pt] = val
                non_king_vals.append(float(val))

        if non_king_vals:
            avg_nk = sum(non_king_vals) / len(non_king_vals)
            learned[1] = int(max(220, min(550, round(avg_nk * 0.85))))

    print(
        f"[兵种价值自动校准] 帅池={learned[1]} | 仕={learned[2]} 相={learned[3]} "
        f"马={learned[4]} 车={learned[5]} 炮={learned[6]} 兵={learned[7]}"
    )
    return learned


def load_model_into_c(
    lib: ctypes.CDLL,
    slot: int,
    model: JieqiNnueV2Net,
    blend_weight: float,
    piece_values: Optional[List[int]] = None,
    quantized: bool = True,
) -> None:
    w = dequantize_model_weights(model) if quantized else extract_numpy_weights(model)
    pv_ptr = None
    if piece_values is not None and len(piece_values) == 8:
        pv_arr = (ctypes.c_int32 * 8)(*[int(x) for x in piece_values])
        pv_ptr = pv_arr
    lib.set_nnue_model(
        slot,
        model.version,
        model.sparse_dim,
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
        pv_ptr,
    )


def generate_dataset(
    lib: ctypes.CDLL,
    num_games: int,
    base_seed: int,
    search_depth: int,
    model_slot: int,
    noise_cp: int,
    game_id_offset: int,
    heartbeat_games: int = 500,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    t0 = time.time()
    step_games = max(50, heartbeat_games) if num_games > heartbeat_games > 0 else num_games
    sp_chunks, dn_chunks, sc_chunks, rs_chunks, gid_chunks = [], [], [], [], []
    done = 0
    total_n = 0
    chunk_idx = 0

    while done < num_games:
        cur_games = min(step_games, num_games - done)
        max_samples = cur_games * 140
        sparse = np.full((max_samples, MAX_ACTIVE_SPARSE), NNUE_SPARSE_DIM, dtype=np.uint16)
        dense = np.zeros((max_samples, NNUE_DENSE_DIM), dtype=np.float32)
        scores = np.zeros((max_samples,), dtype=np.float32)
        results = np.zeros((max_samples,), dtype=np.float32)
        game_ids = np.zeros((max_samples,), dtype=np.int32)

        tc = time.time()
        n = lib.generate_selfplay_batch(
            cur_games,
            ctypes.c_uint64(base_seed + chunk_idx * 999_983),
            search_depth,
            model_slot,
            noise_cp,
            game_id_offset + done,
            max_samples,
            sparse.ctypes.data_as(ctypes.POINTER(ctypes.c_uint16)),
            dense.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            scores.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            results.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
            game_ids.ctypes.data_as(ctypes.POINTER(ctypes.c_int32)),
        )
        dtc = max(1e-6, time.time() - tc)
        done += cur_games
        total_n += n
        chunk_idx += 1

        sp_chunks.append(sparse[:n].copy())
        dn_chunks.append(dense[:n].copy())
        sc_chunks.append(scores[:n].copy())
        rs_chunks.append(results[:n].copy())
        gid_chunks.append(game_ids[:n].copy())

        if num_games > step_games:
            elapsed = max(1e-6, time.time() - t0)
            eta_s = (num_games - done) / max(1e-6, done / elapsed)
            print(
                f"  [自对弈心跳] {done:,}/{num_games:,} 局 ({done * 100.0 / num_games:5.1f}%) | "
                f"本片 {cur_games / dtc:.1f} 局/s | 累计 {total_n:,} 局面 | ETA {eta_s / 60.0:.1f} min",
                flush=True,
            )

    all_sp = np.concatenate(sp_chunks, axis=0) if len(sp_chunks) > 1 else sp_chunks[0]
    all_dn = np.concatenate(dn_chunks, axis=0) if len(dn_chunks) > 1 else dn_chunks[0]
    all_sc = np.concatenate(sc_chunks, axis=0) if len(sc_chunks) > 1 else sc_chunks[0]
    all_rs = np.concatenate(rs_chunks, axis=0) if len(rs_chunks) > 1 else rs_chunks[0]
    all_gid = np.concatenate(gid_chunks, axis=0) if len(gid_chunks) > 1 else gid_chunks[0]

    dt = max(1e-6, time.time() - t0)
    print(
        f"[自对弈] {num_games} 局 (depth={search_depth}, slot={model_slot}) -> "
        f"{len(all_sc):,} 局面样本，耗时 {dt:.1f}s ({num_games / dt:.1f} 局/s, {len(all_sc) / dt:.0f} 局面/s) | "
        f"score mean={all_sc.mean():+.1f}, std={all_sc.std():.1f}, min={all_sc.min():.0f}, max={all_sc.max():.0f}",
        flush=True,
    )

    return all_sp, all_dn, all_sc, all_rs, all_gid


def train_model_gpu(
    model: JieqiNnueV2Net,
    sparse_np: np.ndarray,
    dense_np: np.ndarray,
    scores_np: np.ndarray,
    results_np: np.ndarray,
    game_ids_np: np.ndarray,
    epochs: int,
    batch_size: int,
    lr: float,
    eval_lambda: float,
    device: torch.device,
) -> Tuple[float, Tuple[np.ndarray, np.ndarray]]:
    unique_games = np.unique(game_ids_np)
    rng = np.random.default_rng(42)
    rng.shuffle(unique_games)
    val_game_n = max(10, int(len(unique_games) * 0.10))
    val_game_set = set(unique_games[:val_game_n].tolist())
    is_val = np.isin(game_ids_np, list(val_game_set))
    val_idx = np.nonzero(is_val)[0]
    trn_idx = np.nonzero(~is_val)[0]

    # 使用 int16 存储稀疏索引（最大索引 3530 << 32767），将 GPU 显存占用降低 4 倍，支持数万局大数据集
    sp_trn = torch.from_numpy(sparse_np[trn_idx].astype(np.int16)).to(device)
    dn_trn = torch.from_numpy(dense_np[trn_idx]).float().to(device)
    sc_trn = torch.from_numpy(scores_np[trn_idx]).float().to(device)
    rs_trn = torch.from_numpy(results_np[trn_idx]).float().to(device)

    sp_val_np = sparse_np[val_idx]
    dn_val_np = dense_np[val_idx]
    sp_val = torch.from_numpy(sp_val_np.astype(np.int16)).to(device)
    dn_val = torch.from_numpy(dn_val_np).float().to(device)
    sc_val = torch.from_numpy(scores_np[val_idx]).float().to(device)
    rs_val = torch.from_numpy(results_np[val_idx]).float().to(device)

    mirror_map_t = torch.from_numpy(MIRROR_SPARSE_MAP).long().to(device)

    print(
        f"[数据集划分] 训练局 {len(unique_games) - val_game_n} ({len(trn_idx):,} 局面, 在线镜像增强), "
        f"验证局 {val_game_n} ({len(val_idx):,}), eval_lambda={eval_lambda:.2f}"
    )

    wdl_scale = 420.0
    target_trn = eval_lambda * torch.sigmoid(sc_trn / wdl_scale) + (1.0 - eval_lambda) * rs_trn
    target_val = eval_lambda * torch.sigmoid(sc_val / wdl_scale) + (1.0 - eval_lambda) * rs_val

    model.to(device)
    optimizer = torch.optim.AdamW(model.parameters(), lr=lr, weight_decay=2e-4)
    scheduler = torch.optim.lr_scheduler.CosineAnnealingLR(optimizer, T_max=epochs, eta_min=lr * 0.05)

    best_val = float("inf")
    best_state = None
    trn_n = len(trn_idx)
    val_n = len(val_idx)
    val_bs = max(batch_size, 4096)

    for ep in range(1, epochs + 1):
        model.train()
        order = torch.randperm(trn_n, device=device)
        trn_loss_sum = 0.0
        steps = 0

        for start in range(0, trn_n, batch_size):
            idx = order[start : start + batch_size]
            sp_b = sp_trn[idx].long()
            # 50% 概率在线左右对称镜像增强
            flip_mask = torch.rand(sp_b.size(0), device=device) < 0.5
            if flip_mask.any():
                sp_b = torch.where(flip_mask.unsqueeze(1), mirror_map_t[sp_b], sp_b)

            pred_cp = model(sp_b, dn_trn[idx])
            pred_wdl = torch.sigmoid(pred_cp / wdl_scale)
            loss = torch.mean((pred_wdl - target_trn[idx]) ** 2)

            optimizer.zero_grad(set_to_none=True)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 2.0)
            optimizer.step()
            model.clamp_weights_()

            trn_loss_sum += float(loss.item())
            steps += 1

        scheduler.step()

        model.eval()
        val_sq_err = 0.0
        with torch.no_grad():
            for v_start in range(0, val_n, val_bs):
                v_end = min(val_n, v_start + val_bs)
                val_pred_cp = model(sp_val[v_start:v_end].long(), dn_val[v_start:v_end])
                val_pred_wdl = torch.sigmoid(val_pred_cp / wdl_scale)
                val_sq_err += float(torch.sum((val_pred_wdl - target_val[v_start:v_end]) ** 2).item())
        val_loss = val_sq_err / max(1, val_n)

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
    return best_val, (sp_val_np[:2048].copy(), dn_val_np[:2048].copy())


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


def export_ts_weights(
    model: JieqiNnueV2Net,
    output_ts: Path,
    blend_weight: float,
    piece_values: List[int],
    meta: Dict[str, object],
    val_samples: Optional[Tuple[np.ndarray, np.ndarray]] = None,
    variant: str = "mixed",
) -> None:
    w = extract_numpy_weights(model)
    w1s_b64, w1s_scale, w1s_deq = quantize_int8(w["w1_sparse"])
    w1d_b64, w1d_scale, w1d_deq = quantize_int8(w["w1_dense"])
    w2_b64, w2_scale, w2_deq = quantize_int8(w["w2"])
    w3_b64, w3_scale, w3_deq = quantize_int8(w["w3"])

    if val_samples is not None and len(val_samples[0]) > 0:
        sample_sp, sample_dn = val_samples
        sample_sp = sample_sp[:512].astype(np.int64)
        sample_dn = sample_dn[:512]
    else:
        rng = np.random.default_rng(0)
        sample_sp = rng.integers(0, NNUE_SPARSE_DIM, size=(256, 36))
        sample_dn = rng.random((256, NNUE_DENSE_DIM)).astype(np.float32)

    sample_sp_nstm = FLIP_PERSPECTIVE_MAP[sample_sp]
    sample_dn_nstm = flip_dense_torch(torch.from_numpy(sample_dn), is_faction=(variant == "faction")).numpy()

    def np_forward(w1s, w1d, b1, w2, b2, w3, b3):
        w1s_pad = np.vstack([w1s, np.zeros((1, model.h1), dtype=np.float32)])
        h1_s = np.clip(w1s_pad[sample_sp].sum(axis=1) + sample_dn @ w1d + b1, 0.0, 1.0) ** 2
        h1_n = np.clip(w1s_pad[sample_sp_nstm].sum(axis=1) + sample_dn_nstm @ w1d + b1, 0.0, 1.0) ** 2
        h1_cat = np.concatenate([h1_s, h1_n], axis=1)
        h2 = np.clip(h1_cat @ w2 + b2, 0.0, 1.0)
        return (h2 @ w3 + b3) * model.output_scale

    fp32_out = np_forward(w["w1_sparse"], w["w1_dense"], w["b1"], w["w2"], w["b2"], w["w3"], w["b3"])
    int8_out = np_forward(w1s_deq, w1d_deq, w["b1"], w2_deq, w["b2"], w3_deq, w["b3"])
    mae = float(np.mean(np.abs(fp32_out - int8_out)))
    max_err = float(np.max(np.abs(fp32_out - int8_out)))
    print(f"[量化校验] INT8 vs FP32 (N={len(sample_sp)}): MAE={mae:.2f} cp, MaxErr={max_err:.2f} cp")

    payload = {
        "version": NNUE_VERSION,
        "sparseDim": NNUE_SPARSE_DIM,
        "denseDim": NNUE_DENSE_DIM,
        "hidden1": model.h1,
        "hidden2": model.h2,
        "outputScale": model.output_scale,
        "blendWeight": round(float(blend_weight), 3),
        "pieceValues": [int(x) for x in piece_values],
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

    if variant == "faction":
        ts_content = (
            "import type { QuantizedNnuePayload } from './nnueWeights';\n\n"
            "/**\n"
            " * 自动生成的动态九宫揭棋「阵营分洗」专属 NNUE v2 量化权重文件。\n"
            f" * 生成时间: {meta.get('trainedAt', '')}\n"
            f" * 训练元信息: {json.dumps(meta, ensure_ascii=False)}\n"
            " */\n\n"
            f"export const TRAINED_FACTION_NNUE_MODEL: QuantizedNnuePayload | null = {json.dumps(payload, ensure_ascii=False, indent=2)};\n"
        )
    else:
        ts_content = (
            "/**\n"
            " * 自动生成的动态九宫揭棋 NNUE v2 量化权重文件。\n"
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
            "  pieceValues?: number[];\n"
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


def save_replay_chunk(
    save_dir: Path,
    gen_idx: int,
    sp: np.ndarray,
    dn: np.ndarray,
    sc: np.ndarray,
    rs: np.ndarray,
    gid: np.ndarray,
) -> None:
    path = save_dir / f"replay_gen{gen_idx}.npz"
    np.savez_compressed(path, sp=sp, dn=dn, sc=sc, rs=rs, gid=gid)
    for old in sorted(save_dir.glob("replay_gen*.npz")):
        try:
            g_num = int(old.stem.replace("replay_gen", ""))
            if g_num <= gen_idx - REPLAY_WINDOW:
                old.unlink()
        except ValueError:
            pass


def collect_npz_files(inputs: List[Path]) -> List[Path]:
    files: List[Path] = []
    seen = set()
    for p in inputs:
        if p.is_dir():
            candidates = sorted(p.glob("*.npz"))
        elif p.is_file():
            candidates = [p]
        else:
            raise FileNotFoundError(f"找不到离线数据集路径: {p}")
        for c in candidates:
            key = str(c.resolve())
            if key not in seen:
                seen.add(key)
                files.append(c)
    if not files:
        raise FileNotFoundError(f"在指定路径中未找到任何 .npz 数据集文件: {[str(x) for x in inputs]}")
    return files


def load_npz_datasets(
    inputs: List[Path],
    gid_start: int = 0,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, int]:
    files = collect_npz_files(inputs)
    sp_list, dn_list, sc_list, rs_list, gid_list = [], [], [], [], []
    gid_offset = gid_start
    total_games = 0
    total_bytes = 0

    print(f"[离线数据集] 共发现 {len(files)} 个 .npz 文件，正在加载...")
    for path in files:
        size_mb = path.stat().st_size / (1024.0 * 1024.0)
        total_bytes += path.stat().st_size
        with np.load(path, allow_pickle=False) as data:
            for req in ("sp", "dn", "sc", "rs", "gid"):
                if req not in data:
                    raise ValueError(f"数据集文件缺少字段 '{req}': {path}")
            sp = np.asarray(data["sp"], dtype=np.uint16)
            dn = np.asarray(data["dn"], dtype=np.float32)
            sc = np.asarray(data["sc"], dtype=np.float32)
            rs = np.asarray(data["rs"], dtype=np.float32)
            gid_raw = np.asarray(data["gid"], dtype=np.int32)

        if sp.ndim != 2 or sp.shape[1] != MAX_ACTIVE_SPARSE:
            raise ValueError(f"稀疏特征形状不匹配 {sp.shape} (期望 (*, {MAX_ACTIVE_SPARSE})): {path}")
        if dn.ndim != 2 or dn.shape[1] != NNUE_DENSE_DIM:
            raise ValueError(f"稠密特征形状不匹配 {dn.shape} (期望 (*, {NNUE_DENSE_DIM})): {path}")
        if len(sp) == 0:
            continue

        uniq, inv = np.unique(gid_raw, return_inverse=True)
        n_games = len(uniq)
        gid_remapped = inv.astype(np.int32) + gid_offset
        gid_offset += n_games
        total_games += n_games

        sp_list.append(sp)
        dn_list.append(dn)
        sc_list.append(sc)
        rs_list.append(rs)
        gid_list.append(gid_remapped)
        print(f"  + {path.name} ({size_mb:.1f} MB): {n_games:,} 局 / {len(sc):,} 局面")

    if not sp_list:
        raise ValueError("所有加载的 .npz 文件均为空。")

    all_sp = np.concatenate(sp_list, axis=0)
    all_dn = np.concatenate(dn_list, axis=0)
    all_sc = np.concatenate(sc_list, axis=0)
    all_rs = np.concatenate(rs_list, axis=0)
    all_gid = np.concatenate(gid_list, axis=0)
    print(
        f"[离线数据集汇总] 共 {len(files)} 个文件 ({total_bytes / (1024.0 * 1024.0):.1f} MB) -> "
        f"{total_games:,} 局 / {len(all_sc):,} 局面"
    )
    return all_sp, all_dn, all_sc, all_rs, all_gid, total_games


def run_gen_only(args: argparse.Namespace, lib: ctypes.CDLL) -> None:
    cfg = dict(PRESETS[args.preset])
    total_games = args.gen_games or args.games_per_gen or int(cfg["games_per_gen"])
    depth = args.depth or int(cfg["search_depth"])
    blend_weight = args.blend_weight if args.blend_weight is not None else float(cfg["blend_weight"])

    if args.gen_model is not None:
        if not args.gen_model.exists():
            raise FileNotFoundError(f"找不到指定的自对弈模型权重: {args.gen_model}")
        ckpt = torch.load(args.gen_model, map_location="cpu", weights_only=False)
        h1 = int(ckpt.get("h1", args.h1))
        h2 = int(ckpt.get("h2", args.h2))
        gen_model = JieqiNnueV2Net(h1=h1, h2=h2, is_faction=(args.variant == "faction"))
        gen_model.load_state_dict(ckpt["state_dict"])
        piece_values = list(ckpt.get("piece_values", [0, 360, 255, 270, 445, 940, 490, 145]))
        load_model_into_c(lib, 0, gen_model, blend_weight, piece_values=piece_values, quantized=True)
        model_slot = 0
        src_tag = "nnue"
        default_noise = 20
        src_desc = f"NNUE ({args.gen_model.name}, blend={blend_weight:.2f})"
    else:
        lib.clear_nnue_model(0)
        model_slot = -1
        src_tag = "hc"
        default_noise = 32
        src_desc = "纯手工引擎 (Handcrafted)"

    noise_cp = args.noise_cp if args.noise_cp is not None else default_noise
    base_seed = args.seed if args.seed is not None else (int(time.time() * 1000) & 0xFFFFFFFF)

    out_path = args.gen_out
    is_single_file = out_path.suffix.lower() == ".npz"
    if is_single_file:
        out_path.parent.mkdir(parents=True, exist_ok=True)
        chunk_games = args.chunk_games if args.chunk_games is not None and args.chunk_games > 0 else total_games
    else:
        out_path.mkdir(parents=True, exist_ok=True)
        chunk_games = args.chunk_games if args.chunk_games is not None and args.chunk_games > 0 else 2500

    prefix = f"{'faction_' if args.variant == 'faction' else 'local_'}{src_tag}_d{depth}_part"
    next_part = 1
    if not is_single_file:
        for existing in out_path.glob(f"{prefix}*.npz"):
            stem_tail = existing.stem[len(prefix) :]
            if stem_tail.isdigit():
                next_part = max(next_part, int(stem_tail) + 1)

    print("=" * 72)
    print(f"动态九宫揭棋 · 本机离线数据生成模式 (--gen-only)")
    print(
        f"引擎: {src_desc} | 总局数: {total_games:,} | depth={depth} | noise_cp={noise_cp} | "
        f"threads={os.environ.get('OMP_NUM_THREADS', 'auto')} | seed={base_seed}"
    )
    print(f"输出路径: {out_path} (分片大小: {chunk_games:,} 局/片)")
    print("=" * 72)

    t_all = time.time()
    done_games = 0
    total_samples = 0
    total_bytes = 0
    shard_idx = 0
    saved_paths: List[Path] = []

    while done_games < total_games:
        cur_games = min(chunk_games, total_games - done_games)
        shard_seed = base_seed + shard_idx * 1_000_003
        sp, dn, sc, rs, gid = generate_dataset(
            lib=lib,
            num_games=cur_games,
            base_seed=shard_seed,
            search_depth=depth,
            model_slot=model_slot,
            noise_cp=noise_cp,
            game_id_offset=done_games,
        )

        if is_single_file and total_games <= chunk_games:
            target_file = out_path
        elif is_single_file:
            target_file = out_path.with_name(f"{out_path.stem}_part{shard_idx + 1:03d}.npz")
        else:
            target_file = out_path / f"{prefix}{next_part + shard_idx:03d}.npz"

        meta = {
            "createdAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "source": src_tag,
            "depth": depth,
            "games": cur_games,
            "samples": int(len(sc)),
            "noiseCp": noise_cp,
            "seed": int(shard_seed),
        }
        np.savez_compressed(
            target_file,
            sp=sp,
            dn=dn,
            sc=sc,
            rs=rs,
            gid=gid,
            meta_json=np.array(json.dumps(meta, ensure_ascii=False)),
        )
        file_bytes = target_file.stat().st_size
        done_games += cur_games
        total_samples += len(sc)
        total_bytes += file_bytes
        shard_idx += 1
        saved_paths.append(target_file)

        elapsed = max(1e-6, time.time() - t_all)
        remain_games = total_games - done_games
        eta_s = remain_games / max(1e-6, done_games / elapsed)
        print(
            f"[已保存] {target_file} ({file_bytes / (1024.0 * 1024.0):.1f} MB) | "
            f"进度 {done_games:,}/{total_games:,} ({done_games * 100.0 / total_games:.1f}%) | "
            f"累计 {total_samples:,} 局面 | ETA {eta_s / 60.0:.1f} min"
        )

    total_dt = max(1e-6, time.time() - t_all)
    print("=" * 72)
    print(
        f"[生成完毕] 共 {done_games:,} 局 / {total_samples:,} 局面，"
        f"耗时 {total_dt / 60.0:.1f} min ({done_games / total_dt:.1f} 局/s)，"
        f"写入 {len(saved_paths)} 个文件，总计 {total_bytes / (1024.0 * 1024.0):.1f} MB。"
    )
    print("下一步：将生成的 .npz 文件上传到 Google Drive 的 MyDrive/jieqi_nnue_v2/datasets 目录，")
    print("然后在 Colab Notebook 中勾选 USE_LOCAL_DATASETS = True 即可直接用 GPU 训练！")


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="动态九宫揭棋 NNUE v2 迭代自对弈训练器")
    parser.add_argument("--variant", choices=["mixed", "faction"], default="mixed", help="玩法变体：mixed（全盘混洗）或 faction（阵营分洗）")
    parser.add_argument("--preset", choices=list(PRESETS.keys()), default="long_t4")
    parser.add_argument("--generations", type=int, default=None)
    parser.add_argument("--extra-gens", type=int, default=0, help="断点续训或离线训练之后额外追加的在线自对弈代数")
    parser.add_argument("--games-per-gen", type=int, default=None)
    parser.add_argument("--gen0-games", type=int, default=None, help="Gen 0 冷启动对局数（默认同 games-per-gen）")
    parser.add_argument("--depth", type=int, default=None)
    parser.add_argument("--gen0-depth", type=int, default=None, help="Gen 0 冷启动搜索深度（默认同 depth）")
    parser.add_argument("--epochs", type=int, default=None)
    parser.add_argument("--batch-size", type=int, default=None)
    parser.add_argument("--h1", type=int, default=DEFAULT_H1)
    parser.add_argument("--h2", type=int, default=DEFAULT_H2)
    parser.add_argument("--lr", type=float, default=2.5e-3)
    parser.add_argument("--eval-lambda", type=float, default=None, help="搜索分与终局胜负的混合权重（默认 Gen0=0.50 / 离线=0.55 / Gen>=1=0.65）")
    parser.add_argument("--blend-weight", type=float, default=None, help="NNUE 在推理时的混合权重（默认 1.0 纯 NNUE）")
    parser.add_argument("--arena-pairs", type=int, default=None)
    parser.add_argument("--arena-depth", type=int, default=None)
    parser.add_argument("--resume", action="store_true", help="从 save-dir 自动恢复检查点与回放缓冲继续训练")
    parser.add_argument("--sweep-blend", action="store_true", help="训练结束后额外诊断对比不同 blendWeight 对手工引擎得分率")
    parser.add_argument("--threads", type=int, default=None, help="OpenMP 线程数（默认使用全部 CPU 线程）")
    parser.add_argument("--save-dir", type=Path, default=Path("training/checkpoints"))
    parser.add_argument("--export-ts", type=Path, default=Path("src/engine/nnueWeights.ts"))

    # 本机仅生成数据模式（方案 A/B）
    parser.add_argument("--gen-only", action="store_true", help="仅运行本机 CPU 自对弈生成 .npz 数据集并退出")
    parser.add_argument("--gen-games", type=int, default=None, help="--gen-only 模式生成的总对局数")
    parser.add_argument("--gen-out", type=Path, default=Path("training/datasets"), help="--gen-only 输出目录或 .npz 文件路径")
    parser.add_argument("--chunk-games", type=int, default=None, help="--gen-only 分片保存局数（输出目录默认 2500 局/片）")
    parser.add_argument("--gen-model", type=Path, default=None, help="--gen-only 可选指定 champion.pt，默认使用纯手工引擎")
    parser.add_argument("--noise-cp", type=int, default=None, help="--gen-only 自对弈随机噪声（默认手工 32 / NNUE 20）")
    parser.add_argument("--seed", type=int, default=None, help="--gen-only 随机种子")

    # Colab / 离线数据集训练模式
    parser.add_argument(
        "--train-from",
        type=Path,
        nargs="+",
        default=None,
        help="从一个或多个本地/Drive 的 .npz 文件或目录加载离线数据直接训练",
    )
    parser.add_argument("--train-only", action="store_true", help="配合 --train-from 使用：仅用离线数据训练并导出，不继续在线自对弈")
    parser.add_argument("--skip-arena", action="store_true", help="跳过离线训练后的复式竞技场评测（可加快流程）")
    parser.add_argument("--keep-hc-pv", action="store_true", help="保持标准量纲 pieceValues (车=940)，避免混合模式下被缩水拉低 Elo")
    parser.add_argument("--one-gen", action="store_true", help="配合 --resume 使用：只多跑 1 代在线自对弈即退出（便于逐代拉回本机备份）")
    parser.add_argument("--select-blend-only", action="store_true", help="仅加载 save-dir/champion.pt，扫描最优 blendWeight 并重新导出 nnueWeights.ts")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    is_faction = args.variant == "faction"
    training_dir = Path(__file__).resolve().parent
    lib = compile_and_load_c_lib(training_dir, threads=args.threads)
    lib.set_game_variant(1 if is_faction else 0)

    if args.gen_only:
        run_gen_only(args, lib)
        return

    cfg = dict(PRESETS[args.preset])
    base_generations = args.generations or int(cfg["generations"])
    games_per_gen = args.games_per_gen or int(cfg["games_per_gen"])
    base_depth = args.depth or int(cfg["search_depth"])
    epochs = args.epochs or int(cfg["epochs"])
    batch_size = args.batch_size or int(cfg["batch_size"])
    blend_weight = args.blend_weight if args.blend_weight is not None else float(cfg["blend_weight"])
    arena_pairs = args.arena_pairs or int(cfg["arena_pairs"])
    arena_depth = args.arena_depth or int(cfg["arena_depth"])

    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    args.save_dir.mkdir(parents=True, exist_ok=True)

    state_file = args.save_dir / "train_state.json"
    champ_file = args.save_dir / "champion.pt"

    h1 = args.h1
    h2 = args.h2
    best_model = JieqiNnueV2Net(h1=h1, h2=h2, is_faction=is_faction)
    has_champion = False
    best_val_loss = float("inf")
    best_hc_rate = 0.0
    best_hc_elo = 0.0
    best_piece_values = [0, 360, 255, 270, 445, 940, 490, 145]
    best_val_samples = None
    start_gen = 0
    total_games = 0
    total_epochs = 0
    next_game_id = 0
    history: List[Dict[str, object]] = []

    buf_sp, buf_dn, buf_sc, buf_rs, buf_gid = [], [], [], [], []

    if args.resume and state_file.exists() and champ_file.exists():
        st = json.loads(state_file.read_text(encoding="utf-8"))
        ckpt = torch.load(champ_file, map_location="cpu", weights_only=False)
        h1 = int(ckpt.get("h1", h1))
        h2 = int(ckpt.get("h2", h2))
        best_model = JieqiNnueV2Net(h1=h1, h2=h2, is_faction=is_faction)
        best_model.load_state_dict(ckpt["state_dict"])
        has_champion = True
        start_gen = int(st.get("completed_gen", 0))
        total_games = int(st.get("total_games", 0))
        total_epochs = int(st.get("total_epochs", 0))
        best_val_loss = float(st.get("best_val_loss", float("inf")))
        best_hc_rate = float(st.get("best_hc_rate", 0.0))
        best_hc_elo = float(st.get("best_hc_elo", 0.0))
        next_game_id = int(st.get("next_game_id", total_games))
        best_piece_values = list(HC_PIECE_VALUES) if args.keep_hc_pv else list(ckpt.get("piece_values", best_piece_values))
        history = list(st.get("history", []))

        for npz_path in sorted(
            args.save_dir.glob("replay_gen*.npz"),
            key=lambda p: int(p.stem.replace("replay_gen", "")),
        )[-REPLAY_WINDOW:]:
            data = np.load(npz_path)
            buf_sp.append(data["sp"])
            buf_dn.append(data["dn"])
            buf_sc.append(data["sc"])
            buf_rs.append(data["rs"])
            buf_gid.append(data["gid"])

        print(
            f"[断点恢复] 已加载冠军模型 (已完成 {start_gen} 代, {total_games:,} 局, "
            f"对纯手工 {best_hc_rate * 100:.1f}% / {best_hc_elo:+.1f} Elo, "
            f"恢复最近 {len(buf_sp)} 代回放缓冲)"
        )

    if args.select_blend_only:
        if not has_champion:
            raise FileNotFoundError(f"--select-blend-only 需要先存在 {champ_file} 与 {state_file}（请加 --resume）")
        sweep_weights = [0.25, 0.35, 0.45, 0.55, 0.65, 0.75, 1.00]
        sweep_pairs = max(120, arena_pairs)
        print("=" * 72, flush=True)
        print(f"[最终寻优 · {args.variant}] 扫描 blendWeight {sweep_weights} (每档 {sweep_pairs * 2} 局, depth={arena_depth}, pv={best_piece_values})", flush=True)
        print("=" * 72, flush=True)
        sweep_results = []
        for idx_bw, bw in enumerate(sweep_weights):
            load_model_into_c(lib, 1, best_model, bw, piece_values=best_piece_values, quantized=True)
            r, e = run_arena(
                lib,
                num_pairs=sweep_pairs,
                base_seed=999000 + idx_bw * 1000,
                search_depth=arena_depth,
                slot_a=1,
                slot_b=-1,
                label_a=f"FinalChamp(bw={bw:.2f})",
                label_b="Handcrafted",
            )
            sys.stdout.flush()
            sweep_results.append({"blendWeight": bw, "rate": round(r, 4), "elo": round(e, 1)})

        win = max(sweep_results, key=lambda x: x["rate"])
        win_bw = float(win["blendWeight"])
        win_rate = float(win["rate"])
        win_elo = float(win["elo"])
        print(f"\n[峰值选定] 最优 blendWeight={win_bw:.2f} | 对纯手工 {win_rate * 100:.1f}% ({win_elo:+.1f} Elo)", flush=True)

        torch.save(
            {
                "variant": args.variant,
                "h1": h1,
                "h2": h2,
                "output_scale": best_model.output_scale,
                "piece_values": best_piece_values,
                "blend_weight": win_bw,
                "state_dict": best_model.state_dict(),
            },
            champ_file,
        )
        meta = {
            "trainedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "games": total_games,
            "epochs": total_epochs,
            "valLoss": round(best_val_loss, 5),
            "note": f"v2-{args.variant} opt-blend={win_bw:.2f}, gen={start_gen}, vs_handcrafted={win_rate * 100:.1f}% ({win_elo:+.1f} Elo)",
        }
        export_ts_weights(best_model, args.export_ts, win_bw, best_piece_values, meta, val_samples=None, variant=args.variant)
        st_cur = json.loads(state_file.read_text(encoding="utf-8"))
        st_cur["best_blend_weight"] = win_bw
        st_cur["best_hc_rate"] = win_rate
        st_cur["best_hc_elo"] = win_elo
        st_cur["final_sweep"] = sweep_results
        state_file.write_text(json.dumps(st_cur, ensure_ascii=False, indent=2), encoding="utf-8")
        return

    if args.train_from:
        print("=" * 72)
        print(f"动态九宫揭棋 NNUE v2 离线数据集训练模式 (--train-from) | device={device}")
        if device.type == "cuda":
            print(f"GPU: {torch.cuda.get_device_name(0)}")
        print(
            f"网络: Sparse(3530)+Dense(20) -> {h1}×2 (SCReLU) -> {h2} (CReLU) -> 1 | "
            f"epochs={epochs} | batch_size={batch_size} | blend={blend_weight}"
        )
        print("=" * 72)

        off_sp, off_dn, off_sc, off_rs, off_gid, off_games = load_npz_datasets(args.train_from, gid_start=next_game_id)
        next_game_id += off_games
        total_games += off_games

        cand_model = JieqiNnueV2Net(h1=h1, h2=h2, is_faction=is_faction)
        if has_champion:
            cand_model.load_state_dict(best_model.state_dict())

        offline_lambda = args.eval_lambda if args.eval_lambda is not None else 0.55
        offline_lr = args.lr if not has_champion else max(args.lr * 0.25, args.lr * (0.82 ** start_gen))
        val_loss, val_samples = train_model_gpu(
            model=cand_model,
            sparse_np=off_sp,
            dense_np=off_dn,
            scores_np=off_sc,
            results_np=off_rs,
            game_ids_np=off_gid,
            epochs=epochs,
            batch_size=batch_size,
            lr=offline_lr,
            eval_lambda=offline_lambda,
            device=device,
        )
        total_epochs += epochs
        raw_cal_pv = calibrate_piece_values(cand_model, val_samples[0], val_samples[1], device)
        cand_piece_values = list(HC_PIECE_VALUES) if args.keep_hc_pv else raw_cal_pv
        if args.keep_hc_pv:
            print(f"[标准量纲] 保持标准 pieceValues={cand_piece_values} (原始消融={raw_cal_pv})", flush=True)

        gen_num = start_gen + 1
        hc_rate, hc_elo, champ_rate = 0.0, 0.0, 1.0
        promoted = True
        if not args.skip_arena:
            load_model_into_c(lib, 1, cand_model, blend_weight, piece_values=cand_piece_values, quantized=True)
            hc_rate, hc_elo = run_arena(
                lib,
                num_pairs=arena_pairs,
                base_seed=777000 + start_gen * 1000,
                search_depth=arena_depth,
                slot_a=1,
                slot_b=-1,
                label_a=f"NNUEv2-offline-gen{gen_num}(INT8,bw={blend_weight:.2f})",
                label_b="Handcrafted",
            )
            champ_rate = hc_rate
            if has_champion:
                load_model_into_c(lib, 0, best_model, blend_weight, piece_values=best_piece_values, quantized=True)
                champ_rate, _ = run_arena(
                    lib,
                    num_pairs=arena_pairs,
                    base_seed=888000 + start_gen * 1000,
                    search_depth=arena_depth,
                    slot_a=1,
                    slot_b=0,
                    label_a=f"NNUEv2-offline-gen{gen_num}(INT8)",
                    label_b="PrevChampion(INT8)",
                )
                promoted = (champ_rate >= 0.505) or (hc_rate > best_hc_rate + 0.02)

        if promoted or not has_champion:
            best_model.load_state_dict(cand_model.state_dict())
            has_champion = True
            best_val_loss = val_loss
            best_hc_rate = hc_rate
            best_hc_elo = hc_elo
            best_piece_values = cand_piece_values
            best_val_samples = val_samples

            torch.save(
                {
                    "h1": h1,
                    "h2": h2,
                    "output_scale": best_model.output_scale,
                    "piece_values": best_piece_values,
                    "state_dict": best_model.state_dict(),
                },
                champ_file,
            )
            print(f"[晋级] 离线训练 Generation {gen_num} 成为新冠军模型 -> 已保存 {champ_file}")

            meta = {
                "trainedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "games": total_games,
                "epochs": total_epochs,
                "valLoss": round(best_val_loss, 5),
                "note": f"v2 offline-train gen={gen_num}, blend={blend_weight:.2f}, vs_handcrafted={hc_rate * 100:.1f}% ({hc_elo:+.1f} Elo)",
            }
            export_ts_weights(
                best_model,
                args.export_ts,
                blend_weight,
                best_piece_values,
                meta,
                val_samples=best_val_samples,
                variant=args.variant,
            )
        else:
            print("[保留] 离线训练模型未超越上一代冠军，保留上一代权重。")

        history.append(
            {
                "gen": gen_num,
                "source": "offline",
                "totalGames": total_games,
                "valLoss": round(val_loss, 5),
                "vsHandcraftedRate": round(hc_rate, 4),
                "vsHandcraftedElo": round(hc_elo, 1),
                "vsPrevChampRate": round(champ_rate, 4),
                "promoted": bool(promoted),
                "pieceValues": cand_piece_values,
            }
        )
        start_gen = gen_num
        # 将离线数据（最多取后 7,000 局以优先覆盖 depth=4 与高质量局面）写入 replay_gen1.npz，供后续自对弈无缝复用
        uniq_off = np.unique(off_gid)
        if len(uniq_off) > 7000:
            keep_set = set(uniq_off[-7000:].tolist())
            keep_mask = np.isin(off_gid, list(keep_set))
            save_replay_chunk(
                args.save_dir,
                gen_num,
                off_sp[keep_mask],
                off_dn[keep_mask],
                off_sc[keep_mask],
                off_rs[keep_mask],
                off_gid[keep_mask],
            )
            print(f"[种子回放] 已保存 {int(keep_mask.sum()):,} 个离线局面至 replay_gen{gen_num}.npz 供续训复用。", flush=True)
        else:
            save_replay_chunk(args.save_dir, gen_num, off_sp, off_dn, off_sc, off_rs, off_gid)
            print(f"[种子回放] 已保存 {len(off_sc):,} 个离线局面至 replay_gen{gen_num}.npz 供续训复用。", flush=True)

        state_file.write_text(
            json.dumps(
                {
                    "completed_gen": start_gen,
                    "total_games": total_games,
                    "total_epochs": total_epochs,
                    "best_val_loss": best_val_loss,
                    "best_hc_rate": best_hc_rate,
                    "best_hc_elo": best_hc_elo,
                    "next_game_id": next_game_id,
                    "history": history,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )

        # 离线训练默认直接结束；仅当显式指定 --extra-gens > 0（且未设 --train-only）时继续在线纯 NNUE 自对弈
        if args.train_only or args.extra_gens <= 0:
            if args.sweep_blend and has_champion:
                sweep_weights = [0.70, 0.85, 1.00]
                sweep_pairs = max(100, arena_pairs // 2)
                print(f"\n[诊断对比] 扫描 blendWeight {sweep_weights} (每档 {sweep_pairs * 2} 局)...")
                for idx_bw, bw in enumerate(sweep_weights):
                    load_model_into_c(lib, 1, best_model, bw, piece_values=best_piece_values, quantized=True)
                    run_arena(
                        lib,
                        num_pairs=sweep_pairs,
                        base_seed=999000 + idx_bw * 1000,
                        search_depth=arena_depth,
                        slot_a=1,
                        slot_b=-1,
                        label_a=f"Champ(bw={bw:.2f})",
                        label_b="Handcrafted",
                    )
            print("\n离线数据集训练完成！请将导出的 src/engine/nnueWeights.ts 放回项目并运行 npm run build。")
            return

        # 若继续在线自对弈，用离线数据集作为初始回放窗口的首个块（若不过大）并只跑 extra_gens 代
        target_generations = start_gen + args.extra_gens
    elif args.one_gen:
        target_generations = start_gen + 1
    else:
        target_generations = max(base_generations, start_gen) + max(0, args.extra_gens)

    print("=" * 72)
    print(f"动态九宫揭棋 NNUE v2 训练器 | preset={args.preset} | device={device}")
    if device.type == "cuda":
        print(f"GPU: {torch.cuda.get_device_name(0)}")
    print(
        f"网络: Sparse(3530)+Dense(20) -> {h1}×2 (SCReLU) -> {h2} (CReLU) -> 1 | "
        f"代数: {start_gen + 1}..{target_generations} | {games_per_gen} 局/代 | blend={blend_weight}"
    )
    print("=" * 72)

    for gen in range(start_gen, target_generations):
        gen_num = gen + 1
        gen_depth = base_depth
        gen_games = games_per_gen
        if gen == 0:
            if args.gen0_depth is not None:
                gen_depth = args.gen0_depth
            if args.gen0_games is not None:
                gen_games = args.gen0_games
        elif args.preset == "grandmaster" and args.depth is None and gen >= 4:
            gen_depth = 4

        print(f"\n--- Generation {gen_num}/{target_generations} (depth={gen_depth}) ---")
        if has_champion:
            # Gen >= 1 全面采用纯 NNUE 自对弈（或当 Gen 1 过弱时用 0.85 过渡一轮）
            sp_blend = blend_weight
            if gen == 1 and best_hc_rate < 0.45 and blend_weight >= 0.9999:
                sp_blend = 0.85
                print(f"[课程过渡] 上代对纯手工得分率 {best_hc_rate * 100:.1f}% < 45%，本代自对弈暂用 blend=0.85 过渡。")
            load_model_into_c(lib, 0, best_model, sp_blend, piece_values=best_piece_values, quantized=True)
            selfplay_slot = 0
            cur_lambda = args.eval_lambda if args.eval_lambda is not None else 0.65
        else:
            lib.clear_nnue_model(0)
            selfplay_slot = -1
            # Gen 0 降低对手工搜索分的依赖，更多信任终局胜负结果
            cur_lambda = args.eval_lambda if args.eval_lambda is not None else 0.50

        sp, dn, sc, rs, gid = generate_dataset(
            lib=lib,
            num_games=gen_games,
            base_seed=100000 * gen_num + int(time.time()) % 10000,
            search_depth=gen_depth,
            model_slot=selfplay_slot,
            noise_cp=32 if gen == 0 else 20,
            game_id_offset=next_game_id,
        )
        next_game_id += gen_games
        total_games += gen_games

        save_replay_chunk(args.save_dir, gen_num, sp, dn, sc, rs, gid)
        buf_sp.append(sp)
        buf_dn.append(dn)
        buf_sc.append(sc)
        buf_rs.append(rs)
        buf_gid.append(gid)
        while len(buf_sp) > REPLAY_WINDOW:
            buf_sp.pop(0); buf_dn.pop(0); buf_sc.pop(0); buf_rs.pop(0); buf_gid.pop(0)

        all_sp = np.concatenate(buf_sp, axis=0)
        all_dn = np.concatenate(buf_dn, axis=0)
        all_sc = np.concatenate(buf_sc, axis=0)
        all_rs = np.concatenate(buf_rs, axis=0)
        all_gid = np.concatenate(buf_gid, axis=0)
        print(f"[训练集] 合并后样本总量: {len(all_sc):,} (来自最近 {len(buf_sp)} 代)")

        cand_model = JieqiNnueV2Net(h1=h1, h2=h2, is_faction=is_faction)
        if has_champion:
            cand_model.load_state_dict(best_model.state_dict())

        gen_lr = max(args.lr * 0.25, args.lr * (0.82 ** gen))
        val_loss, val_samples = train_model_gpu(
            model=cand_model,
            sparse_np=all_sp,
            dense_np=all_dn,
            scores_np=all_sc,
            results_np=all_rs,
            game_ids_np=all_gid,
            epochs=epochs,
            batch_size=batch_size,
            lr=gen_lr,
            eval_lambda=cur_lambda,
            device=device,
        )
        total_epochs += epochs

        raw_cal_pv = calibrate_piece_values(cand_model, val_samples[0], val_samples[1], device)
        cand_piece_values = list(HC_PIECE_VALUES) if args.keep_hc_pv else raw_cal_pv
        if args.keep_hc_pv:
            print(f"[标准量纲] 保持标准 pieceValues={cand_piece_values} (原始消融={raw_cal_pv})", flush=True)

        # 竞技场检验：纯 NNUE (INT8 反量化) vs 纯手工引擎 (-1) 及 上一代冠军 (slot 0)
        load_model_into_c(lib, 1, cand_model, blend_weight, piece_values=cand_piece_values, quantized=True)
        hc_rate, hc_elo = run_arena(
            lib,
            num_pairs=arena_pairs,
            base_seed=777000 + gen * 1000,
            search_depth=arena_depth,
            slot_a=1,
            slot_b=-1,
            label_a=f"NNUEv2-gen{gen_num}(INT8,bw={blend_weight:.2f})",
            label_b="Handcrafted",
        )

        promoted = True
        champ_rate = hc_rate
        if not has_champion:
            if hc_rate < 0.48:
                print(f"[提示] Generation 1 纯 NNUE 对手工引擎得分率 {hc_rate * 100:.1f}% < 48%，仍暂设为基线以继续纯自对弈迭代。")
        else:
            load_model_into_c(lib, 0, best_model, blend_weight, piece_values=best_piece_values, quantized=True)
            champ_rate, _ = run_arena(
                lib,
                num_pairs=arena_pairs,
                base_seed=888000 + gen * 1000,
                search_depth=arena_depth,
                slot_a=1,
                slot_b=0,
                label_a=f"NNUEv2-gen{gen_num}(INT8)",
                label_b="PrevChampion(INT8)",
            )
            promoted = (champ_rate >= 0.505) or (hc_rate > best_hc_rate + 0.02)

        if promoted or not has_champion:
            best_model.load_state_dict(cand_model.state_dict())
            has_champion = True
            best_val_loss = val_loss
            best_hc_rate = hc_rate
            best_hc_elo = hc_elo
            best_piece_values = cand_piece_values
            best_val_samples = val_samples

            torch.save(
                {
                    "h1": h1,
                    "h2": h2,
                    "output_scale": best_model.output_scale,
                    "piece_values": best_piece_values,
                    "state_dict": best_model.state_dict(),
                },
                champ_file,
            )
            print(f"[晋级] Generation {gen_num} 成为新冠军模型 -> 已保存 {champ_file}")

            meta = {
                "trainedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "games": total_games,
                "epochs": total_epochs,
                "valLoss": round(best_val_loss, 5),
                "note": f"v2 preset={args.preset}, gen={gen_num}, blend={blend_weight:.2f}, vs_handcrafted={hc_rate * 100:.1f}% ({hc_elo:+.1f} Elo)",
            }
            export_ts_weights(
                best_model,
                args.export_ts,
                blend_weight,
                best_piece_values,
                meta,
                val_samples=best_val_samples,
                variant=args.variant,
            )
        else:
            print("[保留] 本代未超越上一代冠军，保留上一代权重。")

        history.append(
            {
                "gen": gen_num,
                "totalGames": total_games,
                "valLoss": round(val_loss, 5),
                "vsHandcraftedRate": round(hc_rate, 4),
                "vsHandcraftedElo": round(hc_elo, 1),
                "vsPrevChampRate": round(champ_rate, 4),
                "promoted": bool(promoted),
                "pieceValues": cand_piece_values,
            }
        )
        state_file.write_text(
            json.dumps(
                {
                    "completed_gen": gen_num,
                    "total_games": total_games,
                    "total_epochs": total_epochs,
                    "best_val_loss": best_val_loss,
                    "best_hc_rate": best_hc_rate,
                    "best_hc_elo": best_hc_elo,
                    "next_game_id": next_game_id,
                    "history": history,
                },
                ensure_ascii=False,
                indent=2,
            ),
            encoding="utf-8",
        )

    if has_champion and arena_depth < 3:
        print(f"\n[最终 depth=3 校验] 冠军模型 (bw={blend_weight:.2f}) vs 手工引擎 (80 对 / 160 局, depth=3)...")
        load_model_into_c(lib, 1, best_model, blend_weight, piece_values=best_piece_values, quantized=True)
        run_arena(
            lib,
            num_pairs=80,
            base_seed=909000,
            search_depth=3,
            slot_a=1,
            slot_b=-1,
            label_a=f"FinalChamp(bw={blend_weight:.2f})",
            label_b="Handcrafted",
        )

    if args.sweep_blend and has_champion:
        sweep_weights = [0.70, 0.85, 1.00]
        sweep_pairs = max(100, arena_pairs // 2)
        print(f"\n[诊断对比] 扫描 blendWeight {sweep_weights} (每档 {sweep_pairs * 2} 局)...")
        for idx_bw, bw in enumerate(sweep_weights):
            load_model_into_c(lib, 1, best_model, bw, piece_values=best_piece_values, quantized=True)
            run_arena(
                lib,
                num_pairs=sweep_pairs,
                base_seed=999000 + idx_bw * 1000,
                search_depth=arena_depth,
                slot_a=1,
                slot_b=-1,
                label_a=f"Champ(bw={bw:.2f})",
                label_b="Handcrafted",
            )

    print("\n全部训练流程结束！请将导出的 src/engine/nnueWeights.ts 放回项目并运行 npm run build。")


if __name__ == "__main__":
    main()
