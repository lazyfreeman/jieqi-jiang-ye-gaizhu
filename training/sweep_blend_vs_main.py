#!/usr/bin/env python3
"""
双基准 blendWeight 寻优脚本：
同时评测新冠军 NNUE v2 (champion.pt) 在不同 blendWeight 下对：
  1. 纯手工引擎 (Handcrafted)
  2. git `main` 分支线上 AI (NNUE v1, bw=0.35)
的复式竞技场胜率与 Elo，并对 Top-2 档位做 400 局独立复测后自动导出最优权重。
"""

from __future__ import annotations

import argparse
import base64
import ctypes
import datetime
import json
import os
import re
import subprocess
import sys
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import torch

TRAINING_DIR = Path(__file__).resolve().parent
REPO_ROOT = TRAINING_DIR.parent
sys.path.insert(0, str(TRAINING_DIR))
import train_nnue as tn  # noqa: E402

HC_PV = list(tn.HC_PIECE_VALUES)


def load_ts_payload_from_git(ref: str, rel_path: str = "src/engine/nnueWeights.ts") -> Dict:
    raw = subprocess.check_output(
        ["git", "show", f"{ref}:{rel_path}"],
        cwd=str(REPO_ROOT),
        text=True,
        encoding="utf-8",
    )
    m = re.search(r"TRAINED_NNUE_MODEL\s*:\s*QuantizedNnuePayload\s*\|\s*null\s*=\s*(\{.*\})\s*;", raw, re.S)
    if not m:
        raise ValueError(f"无法从 {ref}:{rel_path} 解析 TRAINED_NNUE_MODEL JSON")
    return json.loads(m.group(1))


def decode_b64_deq(b64_str: str, scale: float, expected_len: int) -> np.ndarray:
    q = np.frombuffer(base64.b64decode(b64_str), dtype=np.int8)
    if q.size != expected_len:
        raise ValueError(f"权重长度不匹配: got {q.size}, expected {expected_len}")
    return np.ascontiguousarray(q.astype(np.float32) * float(scale))


def load_payload_into_c(lib: ctypes.CDLL, slot: int, payload: Dict) -> None:
    ver = int(payload.get("version", 1))
    sdim = int(payload["sparseDim"])
    ddim = int(payload["denseDim"])
    h1 = int(payload["hidden1"])
    h2 = int(payload["hidden2"])
    out_scale = float(payload["outputScale"])
    bw = float(payload["blendWeight"])
    w2_rows = h1 * 2 if ver == 2 else h1

    w1s = decode_b64_deq(payload["weightsB64"]["w1Sparse"], payload["scales"]["w1Sparse"], sdim * h1)
    w1d = decode_b64_deq(payload["weightsB64"]["w1Dense"], payload["scales"]["w1Dense"], ddim * h1)
    w2 = decode_b64_deq(payload["weightsB64"]["w2"], payload["scales"]["w2"], w2_rows * h2)
    w3 = decode_b64_deq(payload["weightsB64"]["w3"], payload["scales"]["w3"], h2)

    b1 = np.ascontiguousarray(np.array(payload["biases"]["b1"], dtype=np.float32))
    b2 = np.ascontiguousarray(np.array(payload["biases"]["b2"], dtype=np.float32))
    b3 = float(payload["biases"]["b3"])

    pv_ptr = None
    pv_list = payload.get("pieceValues")
    if pv_list is not None and len(pv_list) == 8:
        pv_arr = (ctypes.c_int32 * 8)(*[int(x) for x in pv_list])
        pv_ptr = pv_arr

    lib.set_nnue_model(
        slot,
        ver,
        sdim,
        h1,
        h2,
        ctypes.c_float(out_scale),
        ctypes.c_float(bw),
        w1s.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w1d.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        b1.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w2.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        b2.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        w3.ctypes.data_as(ctypes.POINTER(ctypes.c_float)),
        ctypes.c_float(b3),
        pv_ptr,
    )


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="双基准 blendWeight 寻优（vs 纯手工 + vs main 分支 AI）")
    p.add_argument("--ckpt", type=Path, default=TRAINING_DIR / "checkpoints" / "champion.pt")
    p.add_argument("--state", type=Path, default=TRAINING_DIR / "checkpoints" / "train_state.json")
    p.add_argument("--export-ts", type=Path, default=REPO_ROOT / "src" / "engine" / "nnueWeights.ts")
    p.add_argument("--ref", type=str, default="main", help="对比基线 git 分支名（默认 main）")
    p.add_argument("--weights", type=str, default="0.25,0.35,0.45,0.55,0.65,0.75")
    p.add_argument("--scan-pairs", type=int, default=100, help="初筛每档每对手对数（100 对 = 200 局）")
    p.add_argument("--final-pairs", type=int, default=200, help="Top-2 决赛每对手对数（200 对 = 400 局）")
    p.add_argument("--depth", type=int, default=3)
    p.add_argument("--threads", type=int, default=10)
    p.add_argument("--no-export", action="store_true")
    return p.parse_args()


def main() -> None:
    args = parse_args()
    os.environ["OMP_STACKSIZE"] = "16M"
    lib = tn.compile_and_load_c_lib(TRAINING_DIR, threads=args.threads)

    # 1. 加载 main 分支线上 AI 到 slot 0
    main_payload = load_ts_payload_from_git(args.ref)
    load_payload_into_c(lib, 0, main_payload)
    main_meta = main_payload.get("meta", {})
    print("=" * 78, flush=True)
    print(
        f"双基准 blendWeight 寻优 | 本机 {args.threads} 线程 | depth={args.depth}\n"
        f"基准对手 A: 纯手工引擎 (Handcrafted)\n"
        f"基准对手 B: `{args.ref}` 分支 AI (v{main_payload['version']}, h1={main_payload['hidden1']}, "
        f"h2={main_payload['hidden2']}, bw={main_payload['blendWeight']}, note={main_meta.get('note', '')})",
        flush=True,
    )
    print("=" * 78, flush=True)

    # 2. 先测 main 分支 AI vs 纯手工引擎作为锚点
    print(f"\n[锚点校验] `{args.ref}` 分支 AI vs 纯手工引擎 ({args.scan_pairs * 3} 局, depth={args.depth})...", flush=True)
    main_vs_hc_rate, main_vs_hc_elo = tn.run_arena(
        lib,
        num_pairs=int(args.scan_pairs * 1.5),
        base_seed=420000,
        search_depth=args.depth,
        slot_a=0,
        slot_b=-1,
        label_a=f"MainAI(v{main_payload['version']},bw={main_payload['blendWeight']})",
        label_b="Handcrafted",
    )

    # 3. 加载新冠军模型
    ckpt = torch.load(args.ckpt, map_location="cpu", weights_only=False)
    h1, h2 = int(ckpt["h1"]), int(ckpt["h2"])
    model = tn.JieqiNnueV2Net(h1=h1, h2=h2)
    model.load_state_dict(ckpt["state_dict"])

    bw_list = [float(x.strip()) for x in args.weights.split(",") if x.strip()]
    scan_rows: List[Dict] = []

    print(
        f"\n================ 阶段 1：全档双基准初筛（每档 {args.scan_pairs * 2} 局 vs HC + {args.scan_pairs * 2} 局 vs Main） ================",
        flush=True,
    )
    for idx, bw in enumerate(bw_list):
        tn.load_model_into_c(lib, 1, model, bw, piece_values=HC_PV, quantized=True)
        r_hc, e_hc = tn.run_arena(
            lib,
            num_pairs=args.scan_pairs,
            base_seed=510000 + idx * 1000,
            search_depth=args.depth,
            slot_a=1,
            slot_b=-1,
            label_a=f"NewV2(bw={bw:.2f})",
            label_b="Handcrafted",
        )
        r_main, e_main = tn.run_arena(
            lib,
            num_pairs=args.scan_pairs,
            base_seed=610000 + idx * 1000,
            search_depth=args.depth,
            slot_a=1,
            slot_b=0,
            label_a=f"NewV2(bw={bw:.2f})",
            label_b=f"MainAI(bw={main_payload['blendWeight']})",
        )
        avg_rate = 0.5 * (r_hc + r_main)
        scan_rows.append(
            {
                "bw": bw,
                "vsHcRate": round(r_hc, 4),
                "vsHcElo": round(e_hc, 1),
                "vsMainRate": round(r_main, 4),
                "vsMainElo": round(e_main, 1),
                "avgRate": round(avg_rate, 4),
            }
        )
        print(
            f"  --> 汇总 bw={bw:.2f}: vs_HC={r_hc * 100:5.1f}% ({e_hc:+5.1f} Elo) | "
            f"vs_Main={r_main * 100:5.1f}% ({e_main:+5.1f} Elo) | 综合={avg_rate * 100:5.1f}%",
            flush=True,
        )

    # 选综合排名前 2 进 400 局决赛确认
    ranked = sorted(scan_rows, key=lambda x: x["avgRate"], reverse=True)
    top2 = [r["bw"] for r in ranked[:2]]

    print(
        f"\n================ 阶段 2：Top-2 独立高置信复测 {top2}（每对手 {args.final_pairs * 2} 局） ================",
        flush=True,
    )
    final_rows: List[Dict] = []
    for idx, bw in enumerate(top2):
        tn.load_model_into_c(lib, 1, model, bw, piece_values=HC_PV, quantized=True)
        r_hc, e_hc = tn.run_arena(
            lib,
            num_pairs=args.final_pairs,
            base_seed=710000 + idx * 2000,
            search_depth=args.depth,
            slot_a=1,
            slot_b=-1,
            label_a=f"FinalV2(bw={bw:.2f})",
            label_b="Handcrafted",
        )
        r_main, e_main = tn.run_arena(
            lib,
            num_pairs=args.final_pairs,
            base_seed=810000 + idx * 2000,
            search_depth=args.depth,
            slot_a=1,
            slot_b=0,
            label_a=f"FinalV2(bw={bw:.2f})",
            label_b=f"MainAI(bw={main_payload['blendWeight']})",
        )
        avg_rate = 0.5 * (r_hc + r_main)
        final_rows.append(
            {
                "bw": bw,
                "vsHcRate": round(r_hc, 4),
                "vsHcElo": round(e_hc, 1),
                "vsMainRate": round(r_main, 4),
                "vsMainElo": round(e_main, 1),
                "avgRate": round(avg_rate, 4),
            }
        )

    winner = max(final_rows, key=lambda x: x["avgRate"])
    win_bw = float(winner["bw"])

    print("\n" + "=" * 78, flush=True)
    print(f"锚点: MainAI vs Handcrafted = {main_vs_hc_rate * 100:.1f}% ({main_vs_hc_elo:+.1f} Elo)", flush=True)
    print(
        f"[最终胜出] 最优 blendWeight = {win_bw:.2f} | "
        f"vs_HC = {winner['vsHcRate'] * 100:.1f}% ({winner['vsHcElo']:+.1f} Elo) | "
        f"vs_Main = {winner['vsMainRate'] * 100:.1f}% ({winner['vsMainElo']:+.1f} Elo)",
        flush=True,
    )
    print("=" * 78, flush=True)

    if not args.no_export:
        st = json.loads(args.state.read_text(encoding="utf-8")) if args.state.exists() else {}
        val_samples = None
        val_file = args.ckpt.parent / "val_samples.npz"
        if val_file.exists():
            with np.load(val_file) as vd:
                val_samples = (vd["sp"].copy(), vd["dn"].copy())

        ckpt["blend_weight"] = win_bw
        ckpt["piece_values"] = HC_PV
        torch.save(ckpt, args.ckpt)

        meta = {
            "trainedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "games": int(st.get("total_games", 0)),
            "epochs": int(st.get("total_epochs", 0)),
            "valLoss": round(float(st.get("best_val_loss", 0.0)), 5),
            "note": (
                f"v2 dual-opt bw={win_bw:.2f}, "
                f"vs_hc={winner['vsHcRate'] * 100:.1f}% ({winner['vsHcElo']:+.1f} Elo), "
                f"vs_main={winner['vsMainRate'] * 100:.1f}% ({winner['vsMainElo']:+.1f} Elo)"
            ),
        }
        tn.export_ts_weights(model, args.export_ts, win_bw, HC_PV, meta, val_samples=val_samples)

        st["best_blend_weight"] = win_bw
        st["best_hc_rate"] = winner["vsHcRate"]
        st["best_hc_elo"] = winner["vsHcElo"]
        st["best_vs_main_rate"] = winner["vsMainRate"]
        st["best_vs_main_elo"] = winner["vsMainElo"]
        st["main_anchor_vs_hc"] = {"rate": round(main_vs_hc_rate, 4), "elo": round(main_vs_hc_elo, 1)}
        st["dual_sweep_scan"] = scan_rows
        st["dual_sweep_final"] = final_rows
        args.state.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[已更新] {args.export_ts} 与 {args.state}", flush=True)


if __name__ == "__main__":
    main()
