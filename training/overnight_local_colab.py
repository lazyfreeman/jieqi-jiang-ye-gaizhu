#!/usr/bin/env python3
"""
动态九宫揭棋 · 夜间无人值守混合训练守护脚本（方案 B + 低电量自动保存/释放 Colab/关机）

核心机制：
1. 本机 10 线程 CPU 免费生成高质量自对弈数据（每 500 局检查一次电量并支持断电续攒）；
2. 每代仅申请 Colab GPU (L4 优先，自动回退 T4) 约 2 分钟完成 GPU 训练，拉回 candidate.pt 后立刻 `colab stop` 释放；
3. 本机 10 线程 CPU 执行复式竞技场（300 局 vs Handcrafted + 300 局 vs 上一代冠军），晋级即更新 champion.pt 与 src/engine/nnueWeights.ts；
4. 启用 Windows 防休眠标志；实时监控电池电量：一旦未插电且电量 <= 20%，立即保存已生成分片与进度、确保释放 Colab 会话、写入晨间报告，并执行安全关机。
"""

from __future__ import annotations

import argparse
import ctypes
import datetime
import json
import os
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Dict, List, Optional, Tuple

import numpy as np
import torch

TRAINING_DIR = Path(__file__).resolve().parent
REPO_ROOT = TRAINING_DIR.parent
sys.path.insert(0, str(TRAINING_DIR))
import train_nnue as tn  # noqa: E402

REMOTE_BUNDLE = "/content/jieqi_train_step.zip"
REMOTE_WORK = "/content/jieqi_step"
HC_PV = list(tn.HC_PIECE_VALUES)

ES_CONTINUOUS = 0x80000000
ES_SYSTEM_REQUIRED = 0x00000001


class SYSTEM_POWER_STATUS(ctypes.Structure):
    _fields_ = [
        ("ACLineStatus", ctypes.c_ubyte),
        ("BatteryFlag", ctypes.c_ubyte),
        ("BatteryLifePercent", ctypes.c_ubyte),
        ("SystemStatusFlag", ctypes.c_ubyte),
        ("BatteryLifeTime", ctypes.c_ulong),
        ("BatteryFullLifeTime", ctypes.c_ulong),
    ]


def get_battery_status() -> Tuple[bool, int, int]:
    """返回 (ac_online, percent, remaining_minutes)。读取失败时返回 (True, 100, -1)。"""
    if os.name != "nt":
        return True, 100, -1
    sps = SYSTEM_POWER_STATUS()
    ok = ctypes.windll.kernel32.GetSystemPowerStatus(ctypes.byref(sps))
    if not ok:
        return True, 100, -1
    ac_online = sps.ACLineStatus == 1
    pct = int(sps.BatteryLifePercent)
    if pct > 100:
        pct = 100
    rem_min = int(sps.BatteryLifeTime // 60) if sps.BatteryLifeTime != 0xFFFFFFFF else -1
    return ac_online, pct, rem_min


def set_prevent_sleep(enable: bool) -> None:
    if os.name != "nt":
        return
    flags = (ES_CONTINUOUS | ES_SYSTEM_REQUIRED) if enable else ES_CONTINUOUS
    try:
        ctypes.windll.kernel32.SetThreadExecutionState(flags)
    except Exception:
        pass


def stop_colab_session(colab_bin: str, session: str, auth: Optional[str] = None) -> None:
    cmd = [colab_bin]
    if auth:
        cmd.append(f"--auth={auth}")
    cmd.extend(["stop", "-s", session])
    print(f"[Colab 清理] {' '.join(cmd)}", flush=True)
    subprocess.run(cmd, check=False)


def write_summary(save_dir: Path, lines: List[str]) -> None:
    summary_path = save_dir / "overnight_summary.txt"
    now = datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    text = f"=== 动态九宫揭棋 夜间训练报告 ({now}) ===\n" + "\n".join(lines) + "\n"
    summary_path.write_text(text, encoding="utf-8")


def should_stop_for_battery(threshold: int) -> Tuple[bool, str]:
    ac, pct, rem = get_battery_status()
    status_str = f"AC={'已插电' if ac else '电池'} | 电量={pct}%" + (f" | 预估剩余={rem}min" if rem >= 0 else "")
    return (not ac and pct <= threshold), status_str


def handle_low_battery(
    colab_bin: str,
    session: str,
    auth: Optional[str],
    save_dir: Path,
    summary_lines: List[str],
    shutdown_enabled: bool,
    status_str: str,
) -> None:
    msg = f"[低电量触发] {status_str} -> 保留全部已完成进度，释放 Colab 会话 {session}..."
    print("\n" + "!" * 72, flush=True)
    print(msg, flush=True)
    print("!" * 72, flush=True)
    summary_lines.append(msg)
    stop_colab_session(colab_bin, session, auth=auth)
    summary_lines.append(f"已确认释放 Colab 会话 '{session}'。")
    write_summary(save_dir, summary_lines)
    set_prevent_sleep(False)

    if shutdown_enabled and os.name == "nt":
        print("[自动关机] 将在 30 秒后关闭计算机（进度与权重已全部保存，Colab 已释放）。", flush=True)
        subprocess.run(
            ["shutdown", "/s", "/t", "30", "/c", "NNUE夜间训练已保留进度并释放Colab，电量<=20%自动关机"],
            check=False,
        )


def ensure_seed_replay(save_dir: Path, datasets_dir: Path, start_gen: int) -> None:
    existing = list(save_dir.glob("replay_gen*.npz"))
    if existing:
        return
    if not datasets_dir.exists():
        return
    d4_files = sorted(datasets_dir.glob("*_d4_*.npz"))
    d3_files = sorted(datasets_dir.glob("*_d3_*.npz"))[:2]
    seed_files = d4_files + d3_files
    if not seed_files:
        return
    sp, dn, sc, rs, gid, n_games = tn.load_npz_datasets(seed_files, gid_start=0)
    tn.save_replay_chunk(save_dir, max(1, start_gen), sp, dn, sc, rs, gid)
    print(f"[种子回放] 已用本地 {n_games:,} 局 (含全部 depth=4) 初始化 replay_gen{max(1, start_gen)}.npz", flush=True)


def run_colab_gpu_train_step(
    colab_bin: str,
    auth: Optional[str],
    session: str,
    gpu_list: List[str],
    champ_file: Path,
    replay_files: List[Path],
    cand_out: Path,
    val_out: Path,
    epochs: int,
    batch_size: int,
    lr: float,
    eval_lambda: float,
) -> float:
    """将当前冠军与最近 4 代回放打包上传 Colab GPU 训练 1 次，拉回 candidate.pt 后立即 colab stop。"""
    with tempfile.TemporaryDirectory(prefix="jieqi_step_bundle_") as tmp_dir:
        bundle_path = Path(tmp_dir) / "step_bundle.zip"
        with zipfile.ZipFile(bundle_path, "w", compression=zipfile.ZIP_STORED) as zf:
            zf.write(TRAINING_DIR / "train_nnue.py", arcname="training/train_nnue.py")
            zf.write(champ_file, arcname="checkpoints/champion.pt")
            for rf in replay_files:
                zf.write(rf, arcname=f"replays/{rf.name}")

        size_mb = bundle_path.stat().st_size / (1024.0 * 1024.0)
        print(f"[Colab GPU] 打包完成 ({len(replay_files)} 代回放 + champion.pt = {size_mb:.1f} MB)", flush=True)

        remote_py = f"""
import json, os, shutil, sys, zipfile
from pathlib import Path
import numpy as np
import torch

work = Path({REMOTE_WORK!r})
if work.exists():
    shutil.rmtree(work)
work.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile({REMOTE_BUNDLE!r}, "r") as zf:
    zf.extractall(work)

sys.path.insert(0, str(work / "training"))
import train_nnue as tn

device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
print("GPU:", torch.cuda.get_device_name(0) if device.type == "cuda" else "CPU", flush=True)

ckpt = torch.load(work / "checkpoints" / "champion.pt", map_location="cpu", weights_only=False)
h1, h2 = int(ckpt["h1"]), int(ckpt["h2"])
model = tn.JieqiNnueV2Net(h1=h1, h2=h2)
model.load_state_dict(ckpt["state_dict"])

replays = sorted((work / "replays").glob("replay_gen*.npz"), key=lambda p: int(p.stem.replace("replay_gen", "")))
all_sp, all_dn, all_sc, all_rs, all_gid, n_games = tn.load_npz_datasets(replays, gid_start=0)
print(f"[GPU 训练] 共 {{n_games:,}} 局 / {{len(all_sc):,}} 局面 | epochs={epochs} | lr={lr:.5f}", flush=True)

val_loss, val_samples = tn.train_model_gpu(
    model=model,
    sparse_np=all_sp,
    dense_np=all_dn,
    scores_np=all_sc,
    results_np=all_rs,
    game_ids_np=all_gid,
    epochs={epochs},
    batch_size={batch_size},
    lr={lr},
    eval_lambda={eval_lambda},
    device=device,
)
raw_pv = tn.calibrate_piece_values(model, val_samples[0], val_samples[1], device)
torch.save({{
    "h1": h1,
    "h2": h2,
    "output_scale": model.output_scale,
    "piece_values": {HC_PV!r},
    "raw_cal_piece_values": raw_pv,
    "val_loss": float(val_loss),
    "state_dict": model.cpu().state_dict(),
}}, work / "candidate.pt")
np.savez_compressed(work / "val_samples.npz", sp=val_samples[0], dn=val_samples[1])
print(f"[GPU 训练完成] best_val_loss={{val_loss:.5f}}", flush=True)
""".lstrip()

        def ccmd(*sub: str) -> List[str]:
            c = [colab_bin]
            if auth:
                c.append(f"--auth={auth}")
            c.extend(sub)
            return c

        created = False
        try:
            last_err = None
            for idx, gpu in enumerate(gpu_list):
                new_args = ["new", "-s", session]
                if gpu.lower() != "none":
                    new_args.extend(["--gpu", gpu])
                try:
                    print(f"[Colab GPU] 申请会话 {session} (GPU={gpu})...", flush=True)
                    subprocess.run(ccmd(*new_args), check=True)
                    created = True
                    last_err = None
                    break
                except subprocess.CalledProcessError as exc:
                    last_err = exc
                    if idx + 1 < len(gpu_list):
                        print(f"[Colab GPU] GPU={gpu} 不可用，回退至 {gpu_list[idx + 1]}...", flush=True)
            if last_err is not None:
                raise last_err

            subprocess.run(ccmd("upload", "-s", session, str(bundle_path), REMOTE_BUNDLE), check=True)
            subprocess.run(
                ccmd("exec", "-s", session, "--timeout", "0"),
                input=remote_py,
                text=True,
                encoding="utf-8",
                check=True,
            )
            subprocess.run(ccmd("download", "-s", session, f"{REMOTE_WORK}/candidate.pt", str(cand_out)), check=True)
            subprocess.run(ccmd("download", "-s", session, f"{REMOTE_WORK}/val_samples.npz", str(val_out)), check=False)
        finally:
            if created:
                stop_colab_session(colab_bin, session, auth=auth)

    cand_ckpt = torch.load(cand_out, map_location="cpu", weights_only=False)
    return float(cand_ckpt.get("val_loss", 0.0))


def parse_args() -> argparse.Namespace:
    p = argparse.ArgumentParser(description="本机 10 线程自对弈 + Colab GPU 极速训练 + 低电量自动保存释放关机")
    p.add_argument("--max-gens", type=int, default=8, help="最多追加训练代数（默认 8 代）")
    p.add_argument("--games-per-gen", type=int, default=4000, help="每代本机自对弈局数（默认 4000）")
    p.add_argument("--chunk-games", type=int, default=500, help="每片自对弈局数（每片结束后检查电量，默认 500）")
    p.add_argument("--depth", type=int, default=3, help="自对弈搜索深度（默认 3）")
    p.add_argument("--threads", type=int, default=10, help="本机 OpenMP 线程数（默认 10）")
    p.add_argument("--blend-weight", type=float, default=0.55, help="自对弈与晋级混合权重（默认 0.55）")
    p.add_argument("--epochs", type=int, default=25, help="Colab GPU 训练轮数（默认 25）")
    p.add_argument("--batch-size", type=int, default=2048)
    p.add_argument("--lr", type=float, default=1.4e-3)
    p.add_argument("--eval-lambda", type=float, default=0.65)
    p.add_argument("--arena-pairs", type=int, default=150, help="本机复式竞技场对数（150 对 = 300 局）")
    p.add_argument("--gpu", type=str, default="L4,T4", help="Colab GPU 优先级（默认 L4,T4）")
    p.add_argument("--session", "-s", type=str, default="jieqi-nnue")
    p.add_argument("--auth", choices=["adc", "oauth2"], default=None)
    p.add_argument("--stop-battery", type=int, default=20, help="未插电电量 <= 此阈值时保存、释放 Colab 并关机（默认 20）")
    p.add_argument("--no-shutdown", action="store_true", help="测试用：低电量时只保存与释放 Colab，不关机")
    p.add_argument("--save-dir", type=Path, default=TRAINING_DIR / "checkpoints")
    p.add_argument("--datasets-dir", type=Path, default=TRAINING_DIR / "datasets")
    p.add_argument("--export-ts", type=Path, default=REPO_ROOT / "src" / "engine" / "nnueWeights.ts")
    return p.parse_args()


def main() -> None:
    args = parse_args()
    colab_bin = shutil.which("colab")
    if not colab_bin:
        raise SystemExit("未找到 colab CLI")

    gpu_list = [g.strip() for g in args.gpu.split(",") if g.strip()] or ["T4"]
    args.save_dir.mkdir(parents=True, exist_ok=True)
    champ_file = args.save_dir / "champion.pt"
    state_file = args.save_dir / "train_state.json"
    if not champ_file.exists() or not state_file.exists():
        raise FileNotFoundError(f"缺少初始冠军权重或状态文件: {champ_file}")

    set_prevent_sleep(True)
    os.environ["OMP_STACKSIZE"] = "16M"
    summary_lines: List[str] = []
    lib = tn.compile_and_load_c_lib(TRAINING_DIR, threads=args.threads)

    try:
        st = json.loads(state_file.read_text(encoding="utf-8"))
        ckpt = torch.load(champ_file, map_location="cpu", weights_only=False)
        h1, h2 = int(ckpt["h1"]), int(ckpt["h2"])
        best_model = tn.JieqiNnueV2Net(h1=h1, h2=h2)
        best_model.load_state_dict(ckpt["state_dict"])

        start_gen = int(st.get("completed_gen", 1))
        total_games = int(st.get("total_games", 0))
        total_epochs = int(st.get("total_epochs", 0))
        best_val_loss = float(st.get("best_val_loss", float("inf")))
        best_hc_rate = float(st.get("best_hc_rate", 0.0))
        best_hc_elo = float(st.get("best_hc_elo", 0.0))
        next_game_id = int(st.get("next_game_id", total_games))
        history = list(st.get("history", []))

        low, bat_str = should_stop_for_battery(args.stop_battery)
        print("=" * 72, flush=True)
        print(f"夜间混合训练守护启动 | {bat_str} | 低电量关机阈值 <= {args.stop_battery}%", flush=True)
        print(
            f"起点: Gen {start_gen} ({best_hc_rate * 100:.1f}% / {best_hc_elo:+.1f} Elo) | "
            f"计划追加 {args.max_gens} 代 × {args.games_per_gen:,} 局 (本机 {args.threads} 线程 + Colab {args.gpu} GPU)",
            flush=True,
        )
        print("=" * 72, flush=True)
        summary_lines.append(f"启动状态: Gen {start_gen} | {best_hc_rate * 100:.1f}% ({best_hc_elo:+.1f} Elo) | {bat_str}")
        write_summary(args.save_dir, summary_lines)

        if low:
            handle_low_battery(colab_bin, args.session, args.auth, args.save_dir, summary_lines, not args.no_shutdown, bat_str)
            return

        ensure_seed_replay(args.save_dir, args.datasets_dir, start_gen)

        if best_hc_rate <= 0.0:
            print(f"\n[本机基线] 正在用本机 {args.threads} 线程评测 Gen {start_gen} 基线 Elo (bw={args.blend_weight:.2f}, {args.arena_pairs * 2} 局)...", flush=True)
            tn.load_model_into_c(lib, 0, best_model, args.blend_weight, piece_values=HC_PV, quantized=True)
            best_hc_rate, best_hc_elo = tn.run_arena(
                lib,
                num_pairs=args.arena_pairs,
                base_seed=777000,
                search_depth=3,
                slot_a=0,
                slot_b=-1,
                label_a=f"Gen{start_gen}-Baseline(bw={args.blend_weight:.2f})",
                label_b="Handcrafted",
            )
            st["best_hc_rate"] = round(best_hc_rate, 4)
            st["best_hc_elo"] = round(best_hc_elo, 1)
            st["best_blend_weight"] = args.blend_weight
            if history:
                history[-1]["vsHandcraftedRate"] = round(best_hc_rate, 4)
                history[-1]["vsHandcraftedElo"] = round(best_hc_elo, 1)
                history[-1]["blendWeight"] = args.blend_weight
                st["history"] = history
            state_file.write_text(json.dumps(st, ensure_ascii=False, indent=2), encoding="utf-8")
            summary_lines.append(f"Gen {start_gen} 本机实测基线 (bw={args.blend_weight:.2f}): {best_hc_rate * 100:.1f}% ({best_hc_elo:+.1f} Elo)")
            write_summary(args.save_dir, summary_lines)

        for step in range(args.max_gens):
            gen_num = start_gen + step + 1
            low, bat_str = should_stop_for_battery(args.stop_battery)
            print(f"\n================ Generation {gen_num} 开始 | {bat_str} ================", flush=True)
            if low:
                handle_low_battery(colab_bin, args.session, args.auth, args.save_dir, summary_lines, not args.no_shutdown, bat_str)
                return

            # 1) 本机 10 线程分片生成自对弈数据（每 500 局检查一次电量）
            tn.load_model_into_c(lib, 0, best_model, args.blend_weight, piece_values=HC_PV, quantized=True)
            sp_parts, dn_parts, sc_parts, rs_parts, gid_parts = [], [], [], [], []
            partial_file = args.save_dir / f"partial_gen{gen_num}.npz"
            done_games = 0
            if partial_file.exists():
                with np.load(partial_file) as pd:
                    sp_parts.append(pd["sp"].copy())
                    dn_parts.append(pd["dn"].copy())
                    sc_parts.append(pd["sc"].copy())
                    rs_parts.append(pd["rs"].copy())
                    gid_parts.append(pd["gid"].copy())
                    done_games = int(len(np.unique(pd["gid"])))
                print(f"[断点续攒] 已恢复 Gen {gen_num} 残片 {done_games:,} 局。", flush=True)

            chunk_idx = 0
            while done_games < args.games_per_gen:
                low, bat_str = should_stop_for_battery(args.stop_battery)
                if low:
                    if sp_parts:
                        np.savez_compressed(
                            partial_file,
                            sp=np.concatenate(sp_parts, axis=0),
                            dn=np.concatenate(dn_parts, axis=0),
                            sc=np.concatenate(sc_parts, axis=0),
                            rs=np.concatenate(rs_parts, axis=0),
                            gid=np.concatenate(gid_parts, axis=0),
                        )
                        summary_lines.append(f"Gen {gen_num} 已保存中间残片 {done_games:,} 局至 {partial_file.name}")
                    handle_low_battery(colab_bin, args.session, args.auth, args.save_dir, summary_lines, not args.no_shutdown, bat_str)
                    return

                cur = min(args.chunk_games, args.games_per_gen - done_games)
                seed = 300000 * gen_num + chunk_idx * 99991 + int(time.time()) % 10000
                sp_c, dn_c, sc_c, rs_c, gid_c = tn.generate_dataset(
                    lib=lib,
                    num_games=cur,
                    base_seed=seed,
                    search_depth=args.depth,
                    model_slot=0,
                    noise_cp=20,
                    game_id_offset=next_game_id + done_games,
                    heartbeat_games=cur,
                )
                sp_parts.append(sp_c)
                dn_parts.append(dn_c)
                sc_parts.append(sc_c)
                rs_parts.append(rs_c)
                gid_parts.append(gid_c)
                done_games += cur
                chunk_idx += 1

                # 每完成一个 500 局分片立刻落盘，防止任何意外中断丢失进度
                np.savez_compressed(
                    partial_file,
                    sp=np.concatenate(sp_parts, axis=0),
                    dn=np.concatenate(dn_parts, axis=0),
                    sc=np.concatenate(sc_parts, axis=0),
                    rs=np.concatenate(rs_parts, axis=0),
                    gid=np.concatenate(gid_parts, axis=0),
                )

                _, bat_now = should_stop_for_battery(args.stop_battery)
                print(f"[本机造数] Gen {gen_num}: {done_games:,}/{args.games_per_gen:,} 局 (已落盘残片) | {bat_now}", flush=True)

            sp_gen = np.concatenate(sp_parts, axis=0)
            dn_gen = np.concatenate(dn_parts, axis=0)
            sc_gen = np.concatenate(sc_parts, axis=0)
            rs_gen = np.concatenate(rs_parts, axis=0)
            gid_gen = np.concatenate(gid_parts, axis=0)

            tn.save_replay_chunk(args.save_dir, gen_num, sp_gen, dn_gen, sc_gen, rs_gen, gid_gen)
            if partial_file.exists():
                partial_file.unlink()
            next_game_id += args.games_per_gen
            total_games += args.games_per_gen

            low, bat_str = should_stop_for_battery(args.stop_battery)
            if low:
                summary_lines.append(f"Gen {gen_num} 自对弈 {args.games_per_gen:,} 局已保存至 replay_gen{gen_num}.npz")
                handle_low_battery(colab_bin, args.session, args.auth, args.save_dir, summary_lines, not args.no_shutdown, bat_str)
                return

            # 2) Colab GPU 极速训练（~2 分钟，完事立刻 colab stop）
            replay_files = sorted(
                args.save_dir.glob("replay_gen*.npz"),
                key=lambda p: int(p.stem.replace("replay_gen", "")),
            )[-tn.REPLAY_WINDOW :]
            cand_file = args.save_dir / "candidate.pt"
            val_file = args.save_dir / "val_samples.npz"
            gen_lr = max(args.lr * 0.35, args.lr * (0.85 ** step))

            val_loss = None
            for attempt in (1, 2):
                try:
                    val_loss = run_colab_gpu_train_step(
                        colab_bin=colab_bin,
                        auth=args.auth,
                        session=args.session,
                        gpu_list=gpu_list,
                        champ_file=champ_file,
                        replay_files=replay_files,
                        cand_out=cand_file,
                        val_out=val_file,
                        epochs=args.epochs,
                        batch_size=args.batch_size,
                        lr=gen_lr,
                        eval_lambda=args.eval_lambda,
                    )
                    break
                except Exception as exc:
                    print(f"[警告] Colab GPU 训练第 {attempt} 次尝试失败: {exc}", flush=True)
                    stop_colab_session(colab_bin, args.session, auth=args.auth)
                    if attempt == 2:
                        summary_lines.append(f"Gen {gen_num} Colab GPU 训练重试失败（数据已保留在 replay_gen{gen_num}.npz）: {exc}")
                        write_summary(args.save_dir, summary_lines)
                        raise
                    time.sleep(15)
            assert val_loss is not None
            total_epochs += args.epochs

            # 3) 本机 10 线程高速复式竞技场（300 局 vs Handcrafted + 300 局 vs PrevChamp）
            cand_ckpt = torch.load(cand_file, map_location="cpu", weights_only=False)
            cand_model = tn.JieqiNnueV2Net(h1=h1, h2=h2)
            cand_model.load_state_dict(cand_ckpt["state_dict"])
            val_samples = None
            if val_file.exists():
                with np.load(val_file) as vd:
                    val_samples = (vd["sp"].copy(), vd["dn"].copy())

            tn.load_model_into_c(lib, 1, cand_model, args.blend_weight, piece_values=HC_PV, quantized=True)
            hc_rate, hc_elo = tn.run_arena(
                lib,
                num_pairs=args.arena_pairs,
                base_seed=777000 + gen_num * 1000,
                search_depth=3,
                slot_a=1,
                slot_b=-1,
                label_a=f"Gen{gen_num}(bw={args.blend_weight:.2f})",
                label_b="Handcrafted",
            )
            tn.load_model_into_c(lib, 0, best_model, args.blend_weight, piece_values=HC_PV, quantized=True)
            champ_rate, _ = tn.run_arena(
                lib,
                num_pairs=args.arena_pairs,
                base_seed=888000 + gen_num * 1000,
                search_depth=3,
                slot_a=1,
                slot_b=0,
                label_a=f"Gen{gen_num}(bw={args.blend_weight:.2f})",
                label_b="PrevChampion",
            )

            promoted = (champ_rate >= 0.505) or (hc_rate > best_hc_rate + 0.015)
            if promoted:
                best_model.load_state_dict(cand_model.state_dict())
                best_val_loss = val_loss
                best_hc_rate = hc_rate
                best_hc_elo = hc_elo
                torch.save(
                    {
                        "h1": h1,
                        "h2": h2,
                        "output_scale": best_model.output_scale,
                        "piece_values": HC_PV,
                        "blend_weight": args.blend_weight,
                        "state_dict": best_model.state_dict(),
                    },
                    champ_file,
                )
                meta = {
                    "trainedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "games": total_games,
                    "epochs": total_epochs,
                    "valLoss": round(best_val_loss, 5),
                    "note": f"v2 overnight gen={gen_num}, bw={args.blend_weight:.2f}, vs_hc={hc_rate * 100:.1f}% ({hc_elo:+.1f} Elo)",
                }
                tn.export_ts_weights(best_model, args.export_ts, args.blend_weight, HC_PV, meta, val_samples=val_samples)
                print(f"[晋级 ★] Gen {gen_num} 成为新冠军 -> 已更新 {champ_file} 与 {args.export_ts}", flush=True)
            else:
                print(f"[保留] Gen {gen_num} 未超越上一代冠军（对前冠军 {champ_rate * 100:.1f}%）。", flush=True)

            history.append(
                {
                    "gen": gen_num,
                    "source": "overnight-hybrid",
                    "blendWeight": args.blend_weight,
                    "totalGames": total_games,
                    "valLoss": round(val_loss, 5),
                    "vsHandcraftedRate": round(hc_rate, 4),
                    "vsHandcraftedElo": round(hc_elo, 1),
                    "vsPrevChampRate": round(champ_rate, 4),
                    "promoted": bool(promoted),
                    "pieceValues": HC_PV,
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
                        "best_blend_weight": args.blend_weight,
                        "next_game_id": next_game_id,
                        "history": history,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            _, bat_after = should_stop_for_battery(args.stop_battery)
            line = (
                f"{'★' if promoted else ' '} Gen {gen_num:2d} | games={total_games:,} | valLoss={val_loss:.5f} | "
                f"vs_HC={hc_rate * 100:.1f}% ({hc_elo:+.1f} Elo) | vs_Prev={champ_rate * 100:.1f}% | {bat_after}"
            )
            summary_lines.append(line)
            write_summary(args.save_dir, summary_lines)

        # 若全部代数跑完且电量仍充足，在本机 10 线程执行最终 blendWeight 峰值寻优
        low, bat_str = should_stop_for_battery(args.stop_battery)
        if not low:
            print("\n================ 最终本机 10 线程 blendWeight 峰值寻优 ================", flush=True)
            sweep_weights = [0.42, 0.50, 0.55, 0.62, 0.70, 0.80]
            sweep_res = []
            for idx, bw in enumerate(sweep_weights):
                low_now, bat_now = should_stop_for_battery(args.stop_battery)
                if low_now:
                    handle_low_battery(colab_bin, args.session, args.auth, args.save_dir, summary_lines, not args.no_shutdown, bat_now)
                    return
                tn.load_model_into_c(lib, 1, best_model, bw, piece_values=HC_PV, quantized=True)
                r, e = tn.run_arena(
                    lib,
                    num_pairs=args.arena_pairs,
                    base_seed=999000 + idx * 1000,
                    search_depth=3,
                    slot_a=1,
                    slot_b=-1,
                    label_a=f"FinalChamp(bw={bw:.2f})",
                    label_b="Handcrafted",
                )
                sweep_res.append({"blendWeight": bw, "rate": round(r, 4), "elo": round(e, 1)})

            win = max(sweep_res, key=lambda x: x["rate"])
            win_bw, win_r, win_e = float(win["blendWeight"]), float(win["rate"]), float(win["elo"])
            meta = {
                "trainedAt": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                "games": total_games,
                "epochs": total_epochs,
                "valLoss": round(best_val_loss, 5),
                "note": f"v2 overnight-final gen={start_gen + args.max_gens}, opt_bw={win_bw:.2f}, vs_hc={win_r * 100:.1f}% ({win_e:+.1f} Elo)",
            }
            tn.export_ts_weights(best_model, args.export_ts, win_bw, HC_PV, meta, val_samples=None)
            st_cur = json.loads(state_file.read_text(encoding="utf-8"))
            st_cur["best_blend_weight"] = win_bw
            st_cur["best_hc_rate"] = win_r
            st_cur["best_hc_elo"] = win_e
            st_cur["final_sweep"] = sweep_res
            state_file.write_text(json.dumps(st_cur, ensure_ascii=False, indent=2), encoding="utf-8")
            summary_lines.append(f"[最终选优] 最强 bw={win_bw:.2f} | vs_HC={win_r * 100:.1f}% ({win_e:+.1f} Elo)")
            write_summary(args.save_dir, summary_lines)
            print(f"\n[全部完成] 最终最优权重已导出至 {args.export_ts}！", flush=True)
        else:
            handle_low_battery(colab_bin, args.session, args.auth, args.save_dir, summary_lines, not args.no_shutdown, bat_str)
    finally:
        set_prevent_sleep(False)


if __name__ == "__main__":
    main()
