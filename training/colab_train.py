#!/usr/bin/env python3
"""
动态九宫揭棋 · 本机直传 Google Colab CLI 一键训练脚本（防断连 + 每代自动回传备份版）

特性：
1. 不经过 GitHub / Google Drive，打包本地代码与 .npz 数据一键直传 Colab GPU；
2. 远端训练采用实时逐行流式输出 + 每 500 局自对弈心跳，彻底杜绝 WebSocket 空闲断连；
3. 逐代拆分执行（离线首代 -> 第 2..N 代自对弈 -> 峰值 blendWeight 寻优），
   **每跑完 1 代立刻自动 `colab download` 同步回本机**，即便 VM 被中途回收也零丢失；
4. 支持 `--gpu L4,T4` 逗号回退队列；结束或异常时 `finally` 自动 `colab stop` 释放 GPU。
"""

from __future__ import annotations

import argparse
import json
import shutil
import subprocess
import tempfile
import time
import zipfile
from pathlib import Path
from typing import List, Optional


REPO_ROOT = Path(__file__).resolve().parent.parent
TRAINING_DIR = Path(__file__).resolve().parent

REMOTE_BUNDLE = "/content/jieqi_bundle.zip"
REMOTE_WORK = "/content/jieqi_work"
REMOTE_EXPORT_TS = f"{REMOTE_WORK}/nnueWeights.ts"
REMOTE_SAVE_DIR = f"{REMOTE_WORK}/checkpoints"


def collect_npz_files(inputs: List[Path]) -> List[Path]:
    files: List[Path] = []
    seen = set()
    for p in inputs:
        if p.is_dir():
            candidates = sorted(p.glob("*.npz"))
        elif p.is_file():
            candidates = [p]
        else:
            raise FileNotFoundError(f"找不到本地数据集路径: {p}")
        for c in candidates:
            key = str(c.resolve())
            if key not in seen:
                seen.add(key)
                files.append(c)
    if not files:
        raise FileNotFoundError(f"未找到任何 .npz 数据集文件: {[str(x) for x in inputs]}")
    return files


def build_bundle_zip(
    zip_path: Path,
    npz_files: List[Path],
    save_dir: Path,
    include_resume: bool,
) -> dict:
    c_src = TRAINING_DIR / "jieqi_fast.c"
    py_src = TRAINING_DIR / "train_nnue.py"
    for req in (c_src, py_src):
        if not req.exists():
            raise FileNotFoundError(f"缺少训练脚本文件: {req}")

    added_resume = []
    with zipfile.ZipFile(zip_path, mode="w", compression=zipfile.ZIP_STORED) as zf:
        zf.write(c_src, arcname="training/jieqi_fast.c")
        zf.write(py_src, arcname="training/train_nnue.py")
        for idx, npz in enumerate(npz_files, start=1):
            zf.write(npz, arcname=f"datasets/{idx:03d}_{npz.name}")

        if include_resume:
            for fname in ("champion.pt", "train_state.json"):
                fp = save_dir / fname
                if fp.exists():
                    zf.write(fp, arcname=f"checkpoints/{fname}")
                    added_resume.append(fname)

    return {
        "npz_count": len(npz_files),
        "resume_files": added_resume,
        "size_mb": zip_path.stat().st_size / (1024.0 * 1024.0),
    }


def make_colab_cmd(colab_bin: str, auth: Optional[str], *subargs: str) -> List[str]:
    cmd = [colab_bin]
    if auth:
        cmd.append(f"--auth={auth}")
    cmd.extend(subargs)
    return cmd


def run_checked(cmd: List[str], *, input_text: Optional[str] = None, check: bool = True) -> subprocess.CompletedProcess:
    print(f"[执行] {' '.join(cmd)}", flush=True)
    return subprocess.run(
        cmd,
        input=input_text,
        text=True,
        encoding="utf-8",
        check=check,
    )


def build_remote_setup_script() -> str:
    return f"""
import os, shutil, subprocess, zipfile
import torch

work = {REMOTE_WORK!r}
bundle = {REMOTE_BUNDLE!r}
if os.path.exists(work):
    shutil.rmtree(work)
os.makedirs(work, exist_ok=True)
with zipfile.ZipFile(bundle, "r") as zf:
    zf.extractall(work)

print(f"CPU threads: {{os.cpu_count()}} | PyTorch: {{torch.__version__}} | CUDA: {{torch.cuda.is_available()}}", flush=True)
if torch.cuda.is_available():
    print("GPU:", torch.cuda.get_device_name(0), flush=True)

c_src = os.path.join(work, "training", "jieqi_fast.c")
so_out = os.path.join(work, "training", "libjieqi_fast.so")
compile_cmd = ["gcc", "-O3", "-march=native", "-ffast-math", "-fopenmp", "-shared", "-fPIC", c_src, "-o", so_out, "-lm"]
print("[远端编译]", " ".join(compile_cmd), flush=True)
res = subprocess.run(compile_cmd, capture_output=True, text=True)
if res.stdout:
    print(res.stdout, end="", flush=True)
if res.stderr:
    print(res.stderr, end="", flush=True)
if res.returncode != 0:
    raise SystemExit(res.returncode)
print("[远端编译完成]", so_out, flush=True)
""".lstrip()


def build_remote_stream_script(train_argv: List[str]) -> str:
    argv_json = json.dumps(train_argv, ensure_ascii=False)
    return f"""
import subprocess, sys

cmd = {argv_json}
print("[远端执行]", " ".join(cmd), flush=True)
proc = subprocess.Popen(
    cmd,
    stdout=subprocess.PIPE,
    stderr=subprocess.STDOUT,
    text=True,
    bufsize=1,
)
assert proc.stdout is not None
for line in proc.stdout:
    print(line, end="", flush=True)
rc = proc.wait()
if rc != 0:
    sys.exit(rc)
""".lstrip()


def sync_artifacts_from_remote(
    colab_bin: str,
    auth: Optional[str],
    session: str,
    save_dir: Path,
    export_ts: Path,
    stage_label: str,
) -> bool:
    save_dir.mkdir(parents=True, exist_ok=True)
    export_ts.parent.mkdir(parents=True, exist_ok=True)
    downloads = [
        (REMOTE_EXPORT_TS, export_ts),
        (f"{REMOTE_SAVE_DIR}/champion.pt", save_dir / "champion.pt"),
        (f"{REMOTE_SAVE_DIR}/train_state.json", save_dir / "train_state.json"),
    ]
    ok_any = False
    print(f"[自动回传 · {stage_label}] 正在将本阶段最新权重同步回本机...", flush=True)
    for remote_f, local_f in downloads:
        res = run_checked(
            make_colab_cmd(colab_bin, auth, "download", "-s", session, remote_f, str(local_f)),
            check=False,
        )
        if res.returncode == 0 and local_f.exists():
            ok_any = True
            print(f"  ✓ {local_f} ({local_f.stat().st_size / 1024.0:.1f} KB)", flush=True)
    return ok_any


def common_train_argv(args: argparse.Namespace) -> List[str]:
    argv = [
        "python3",
        "-u",
        f"{REMOTE_WORK}/training/train_nnue.py",
        "--preset",
        args.preset,
        "--variant",
        args.variant,
        "--batch-size",
        str(args.batch_size),
        "--h1",
        str(args.h1),
        "--h2",
        str(args.h2),
        "--lr",
        str(args.lr),
        "--blend-weight",
        str(args.blend_weight),
        "--save-dir",
        REMOTE_SAVE_DIR,
        "--export-ts",
        REMOTE_EXPORT_TS,
    ]
    if args.depth is not None:
        argv.extend(["--depth", str(args.depth)])
    if args.eval_lambda is not None:
        argv.extend(["--eval-lambda", str(args.eval_lambda)])
    if args.arena_pairs is not None:
        argv.extend(["--arena-pairs", str(args.arena_pairs)])
    if args.arena_depth is not None:
        argv.extend(["--arena-depth", str(args.arena_depth)])
    if args.keep_hc_pv:
        argv.append("--keep-hc-pv")
    return argv


def parse_args() -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        description="通过 colab CLI 从本机直传代码与 .npz 数据到 Colab GPU 训练并逐代自动拉回权重"
    )
    parser.add_argument(
        "--datasets",
        type=Path,
        nargs="+",
        default=[TRAINING_DIR / "datasets"],
        help="本地 .npz 文件或目录（默认 training/datasets）",
    )
    parser.add_argument("--session", "-s", type=str, default="jieqi-nnue", help="Colab 会话名（默认 jieqi-nnue）")
    parser.add_argument("--gpu", type=str, default="L4,T4", help="GPU 型号（支持逗号回退顺序，如 L4,T4 / A100,L4,T4 / none，默认 L4,T4）")
    parser.add_argument("--high-mem", action="store_true", help="申请高内存机型（需 Pro/Pro+）")
    parser.add_argument("--auth", choices=["adc", "oauth2"], default=None, help="覆盖 colab CLI 认证方式")
    parser.add_argument("--reuse-session", action="store_true", help="复用已存在的同名会话，跳过 colab new")
    parser.add_argument("--keep-session", action="store_true", help="训练结束后保留 Colab 会话（默认自动 colab stop 释放 GPU）")
    parser.add_argument("--dry-run", action="store_true", help="仅验证打包与阶段命令拼装，不连接 Colab")

    # 训练超参
    parser.add_argument("--variant", choices=["mixed", "faction"], default="mixed", help="玩法变体：mixed 或 faction")
    parser.add_argument("--preset", choices=["quick", "standard", "long_t4", "grandmaster"], default="long_t4")
    parser.add_argument("--epochs", type=int, default=45, help="首代离线数据集训练轮数（默认 45）")
    parser.add_argument("--selfplay-epochs", type=int, default=35, help="后续每代自对弈训练轮数（默认 35）")
    parser.add_argument("--games-per-gen", type=int, default=4000, help="后续每代自对弈局数（默认 4000）")
    parser.add_argument("--depth", type=int, default=3, help="自对弈搜索深度（默认 3）")
    parser.add_argument("--batch-size", type=int, default=2048)
    parser.add_argument("--h1", type=int, default=256)
    parser.add_argument("--h2", type=int, default=32)
    parser.add_argument("--lr", type=float, default=2.5e-3)
    parser.add_argument("--eval-lambda", type=float, default=None)
    parser.add_argument("--blend-weight", type=float, default=0.55, help="推理与自对弈混合权重（默认 0.55）")
    parser.add_argument("--arena-pairs", type=int, default=150, help="竞技场对数（每对 2 局，默认 150 对 = 300 局）")
    parser.add_argument("--arena-depth", type=int, default=3)
    parser.add_argument("--extra-gens", type=int, default=0, help="离线首代后逐代追加的在线自对弈代数（每代自动回传本机）")
    parser.add_argument("--resume", action="store_true", help="将本地 save-dir/champion.pt 一并上传并续训")
    parser.add_argument("--skip-arena", action="store_true", help="跳过离线首代后的复式竞技场评测")
    parser.add_argument("--keep-hc-pv", action="store_true", help="保持标准量纲 pieceValues (车=940)，推荐在 blendWeight<1 时开启")
    parser.add_argument("--auto-select-blend", action="store_true", help="全部代数完成后扫描最优 blendWeight 并重新导出峰值权重")
    parser.add_argument("--save-dir", type=Path, default=TRAINING_DIR / "checkpoints", help="本地检查点目录")
    parser.add_argument("--export-ts", type=Path, default=REPO_ROOT / "src" / "engine" / "nnueWeights.ts", help="本地导出 TS 权重路径")
    return parser.parse_args()


def main() -> None:
    args = parse_args()
    colab_bin = shutil.which("colab")
    if not colab_bin and not args.dry_run:
        raise SystemExit("未找到 colab CLI，请先安装：pip install google-colab-cli")
    colab_bin = colab_bin or "colab"

    npz_files = collect_npz_files(args.datasets)
    with tempfile.TemporaryDirectory(prefix="jieqi_colab_bundle_") as tmp_dir:
        bundle_path = Path(tmp_dir) / "jieqi_bundle.zip"
        info = build_bundle_zip(bundle_path, npz_files, args.save_dir, include_resume=args.resume)

        base_argv = common_train_argv(args)
        stage1_argv = base_argv + [
            "--train-from",
            f"{REMOTE_WORK}/datasets",
            "--train-only",
            "--epochs",
            str(args.epochs),
        ]
        if args.resume:
            stage1_argv.append("--resume")
        if args.skip_arena:
            stage1_argv.append("--skip-arena")

        extra_stage_argv = base_argv + [
            "--resume",
            "--one-gen",
            "--epochs",
            str(args.selfplay_epochs),
            "--games-per-gen",
            str(args.games_per_gen),
        ]
        sweep_stage_argv = base_argv + ["--resume", "--select-blend-only"]

        print("=" * 72, flush=True)
        print(f"本机直传 Colab CLI 训练任务（逐代回传防丢失版） | session={args.session} | gpu={args.gpu}", flush=True)
        print(
            f"打包完成: {info['npz_count']} 个 .npz 文件"
            + (f" + 续训文件 {info['resume_files']}" if info["resume_files"] else "")
            + f" -> {bundle_path.name} ({info['size_mb']:.1f} MB)",
            flush=True,
        )
        print(
            f"计划: 离线首代({args.epochs} ep) + {args.extra_gens} 代自对弈({args.games_per_gen:,} 局/代, {args.selfplay_epochs} ep) "
            f"| bw={args.blend_weight} | keep_hc_pv={args.keep_hc_pv} | auto_select_blend={args.auto_select_blend}",
            flush=True,
        )
        print("=" * 72, flush=True)

        if args.dry_run:
            print("[DRY-RUN] 校验通过！分阶段执行清单：", flush=True)
            print("  0. new/upload + 解压编译 libjieqi_fast.so", flush=True)
            print("  1. 离线首代:", " ".join(stage1_argv), "-> 自动拉回本机", flush=True)
            for g in range(1, args.extra_gens + 1):
                print(f"  {g + 1}. 续训第 +{g} 代:", " ".join(extra_stage_argv), "-> 自动拉回本机", flush=True)
            if args.auto_select_blend:
                print("  ★ 最终选优:", " ".join(sweep_stage_argv), "-> 自动拉回本机", flush=True)
            if not args.keep_session:
                print(f"  ✓ 清理: colab stop -s {args.session}", flush=True)
            return

        created_session = False
        t0 = time.time()
        try:
            if not args.reuse_session:
                gpu_candidates = [g.strip() for g in args.gpu.split(",") if g.strip()] or ["T4"]
                last_err: Optional[subprocess.CalledProcessError] = None
                for idx_g, gpu_name in enumerate(gpu_candidates):
                    new_args = ["new", "-s", args.session]
                    if gpu_name.lower() != "none":
                        new_args.extend(["--gpu", gpu_name])
                    if args.high_mem:
                        new_args.append("--high-mem")
                    try:
                        run_checked(make_colab_cmd(colab_bin, args.auth, *new_args))
                        created_session = True
                        last_err = None
                        break
                    except subprocess.CalledProcessError as exc:
                        last_err = exc
                        if idx_g + 1 < len(gpu_candidates):
                            print(f"[回退] 申请 GPU={gpu_name} 失败，自动尝试 GPU={gpu_candidates[idx_g + 1]} ...", flush=True)
                if last_err is not None:
                    raise last_err

            # 上传并远端解压编译
            run_checked(make_colab_cmd(colab_bin, args.auth, "upload", "-s", args.session, str(bundle_path), REMOTE_BUNDLE))
            run_checked(
                make_colab_cmd(colab_bin, args.auth, "exec", "-s", args.session, "--timeout", "0"),
                input_text=build_remote_setup_script(),
            )

            # 阶段 1：离线首代训练 + 立刻同步回本机
            print("\n==================== [阶段 1] 离线首代训练 ====================", flush=True)
            run_checked(
                make_colab_cmd(colab_bin, args.auth, "exec", "-s", args.session, "--timeout", "0"),
                input_text=build_remote_stream_script(stage1_argv),
            )
            sync_artifacts_from_remote(colab_bin, args.auth, args.session, args.save_dir, args.export_ts, "离线首代")

            # 阶段 2..N：逐代自对弈 + 每代立刻同步回本机
            for g in range(1, args.extra_gens + 1):
                print(f"\n==================== [阶段 {g + 1}] 在线自对弈第 +{g}/{args.extra_gens} 代 ====================", flush=True)
                run_checked(
                    make_colab_cmd(colab_bin, args.auth, "exec", "-s", args.session, "--timeout", "0"),
                    input_text=build_remote_stream_script(extra_stage_argv),
                )
                sync_artifacts_from_remote(colab_bin, args.auth, args.session, args.save_dir, args.export_ts, f"自对弈+{g}代")

            # 最终寻优导出 + 同步回本机
            if args.auto_select_blend:
                print("\n==================== [最终阶段] blendWeight 峰值寻优 ====================", flush=True)
                run_checked(
                    make_colab_cmd(colab_bin, args.auth, "exec", "-s", args.session, "--timeout", "0"),
                    input_text=build_remote_stream_script(sweep_stage_argv),
                )
                sync_artifacts_from_remote(colab_bin, args.auth, args.session, args.save_dir, args.export_ts, "峰值选优")

            dt = time.time() - t0
            print("=" * 72, flush=True)
            print(f"[全部完成] 总耗时 {dt / 60.0:.1f} min。已安全同步至 {args.export_ts} 与 {args.save_dir}！", flush=True)
            print("=" * 72, flush=True)
        finally:
            if (created_session or args.reuse_session) and not args.keep_session:
                print(f"[清理] 正在释放 Colab 会话 {args.session} ...", flush=True)
                subprocess.run(make_colab_cmd(colab_bin, args.auth, "stop", "-s", args.session), check=False)


if __name__ == "__main__":
    main()
