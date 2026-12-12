#!/usr/bin/env python3
"""
动态九宫揭棋 · 批量导出棋谱分析与 NNUE 训练数据转换脚本

支持从前端「历史棋谱 -> 批量导出」下载的 JSON 文件（支持单文件、多文件或目录自动合并去重）进行：
1. 对局统计汇总（按玩法、模式、难度、胜负与终局原因统计）；
2. 借助高速 C 引擎 (`jieqi_fast.c`) 逐手复盘并定位 AI / 玩家的大漏着（估值剧烈波动点）；
3. 导出与 `training/train_nnue.py --datasets` 100% 兼容的 NNUE v2 训练样本 `.npz` 文件。

使用示例：
  # 1. 仅查看导出棋谱汇总统计（无需编译 C 引擎或安装 PyTorch）
  python training/import_records.py path/to/jieqi-records-*.json

  # 2. 用当前 champion 模型在 depth=3 下分析对局漏着并输出前 15 个最大失误
  python training/import_records.py exports/ --variant mixed --analyze --model training/checkpoints/champion.pt --depth 3

  # 3. 将导出的混洗对局转换为 NNUE 训练数据集 .npz
  python training/import_records.py exports/ --variant mixed --to-npz training/datasets/human_records_mixed.npz --model training/checkpoints/champion.pt --depth 4
"""

from __future__ import annotations

import argparse
import ctypes
import json
from collections import Counter
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple


NNUE_V2_SPARSE_DIM = 3530
NNUE_DENSE_DIM = 20
MAX_ACTIVE_SPARSE = 96


def collect_json_files(inputs: List[str]) -> List[Path]:
    files: List[Path] = []
    seen = set()
    for raw in inputs:
        p = Path(raw)
        if p.is_dir():
            candidates = sorted(p.glob("*.json"))
        elif p.is_file():
            candidates = [p]
        else:
            # 支持通配符（Windows PowerShell 偶尔不展开）
            candidates = sorted(Path(".").glob(raw))
            if not candidates:
                raise FileNotFoundError(f"找不到棋谱文件或目录: {raw}")
        for c in candidates:
            resolved = str(c.resolve())
            if resolved not in seen:
                seen.add(resolved)
                files.append(c)
    if not files:
        raise FileNotFoundError(f"未找到任何 .json 棋谱文件: {inputs}")
    return files


def load_records_from_files(files: List[Path]) -> Tuple[List[Dict[str, Any]], int]:
    records: List[Dict[str, Any]] = []
    seen_ids = set()
    duplicate_count = 0

    for fp in files:
        data = json.loads(fp.read_text(encoding="utf-8"))
        if isinstance(data, list):
            items = data
        elif isinstance(data, dict) and isinstance(data.get("records"), list):
            items = data["records"]
        else:
            print(f"[跳过] 非棋谱 JSON 格式: {fp}")
            continue

        for item in items:
            if not isinstance(item, dict):
                continue
            rec_id = item.get("id")
            init_str = item.get("init")
            mv_str = item.get("mv")
            if (
                not isinstance(rec_id, str)
                or not isinstance(init_str, str)
                or len(init_str) != 32
                or not isinstance(mv_str, str)
                or len(mv_str) % 4 != 0
            ):
                continue
            if rec_id in seen_ids:
                duplicate_count += 1
                continue
            seen_ids.add(rec_id)
            records.append(item)

    return records, duplicate_count


def filter_records(
    records: List[Dict[str, Any]],
    variant: str = "all",
    mode: str = "all",
    difficulty: str = "all",
    min_moves: int = 0,
    only_finished: bool = False,
) -> List[Dict[str, Any]]:
    out: List[Dict[str, Any]] = []
    for r in records:
        rec_variant = r.get("variant", "mixed")
        rec_mode = r.get("mode", "pve")
        rec_diff = r.get("difficulty")
        move_count = len(r.get("mv", "")) // 4
        finished = bool(r.get("winner") or r.get("draw"))

        if variant != "all" and rec_variant != variant:
            continue
        if mode != "all" and rec_mode != mode:
            continue
        if difficulty != "all" and rec_diff != difficulty:
            continue
        if move_count < min_moves:
            continue
        if only_finished and not finished:
            continue
        out.append(r)
    return out


def decode_moves_u16(mv_str: str) -> List[int]:
    moves: List[int] = []
    for i in range(0, len(mv_str), 4):
        fr = int(mv_str[i])
        fc = int(mv_str[i + 1])
        tr = int(mv_str[i + 2])
        tc = int(mv_str[i + 3])
        fsq = fr * 9 + fc
        tsq = tr * 9 + tc
        moves.append((fsq << 7) | tsq)
    return moves


def format_u16_move(mv: int) -> str:
    if mv <= 0:
        return "(无)"
    fsq = mv >> 7
    tsq = mv & 0x7F
    fr, fc = divmod(fsq, 9)
    tr, tc = divmod(tsq, 9)
    return f"({fr + 1},{fc + 1})->({tr + 1},{tc + 1})"


def print_summary(records: List[Dict[str, Any]], dup_count: int) -> None:
    print("=" * 64)
    print(f"棋谱汇总：共 {len(records)} 局（去重跳过 {dup_count} 局）")
    print("=" * 64)
    if not records:
        return

    by_variant = Counter(r.get("variant", "mixed") for r in records)
    by_mode = Counter(r.get("mode", "unknown") for r in records)
    by_diff = Counter(r.get("difficulty", "-") for r in records if r.get("mode") == "pve")
    by_reason = Counter(r.get("endReason", "未知") for r in records)

    total_moves = sum(len(r.get("mv", "")) // 4 for r in records)
    avg_moves = total_moves / len(records)

    print(f"玩法分布 : {dict(by_variant)}")
    print(f"模式分布 : {dict(by_mode)}")
    if by_diff:
        print(f"人机难度 : {dict(by_diff)}")
    print(f"平均步数 : {avg_moves:.1f} 步（总计 {total_moves} 手）")

    pve_records = [r for r in records if r.get("mode") == "pve" and (r.get("winner") or r.get("draw"))]
    if pve_records:
        human_win = sum(1 for r in pve_records if not r.get("draw") and r.get("winner") == r.get("humanSide"))
        ai_win = sum(1 for r in pve_records if not r.get("draw") and r.get("winner") and r.get("winner") != r.get("humanSide"))
        draws = sum(1 for r in pve_records if r.get("draw"))
        print(
            f"人机战绩 : 玩家胜 {human_win} / AI胜 {ai_win} / 和 {draws} "
            f"(AI 胜率 {ai_win / len(pve_records) * 100:.1f}%)"
        )

    top_reasons = ", ".join(f"{k}:{v}" for k, v in by_reason.most_common(6))
    print(f"终局原因 : {top_reasons}")


def setup_c_replay_fn(lib: ctypes.CDLL) -> None:
    lib.replay_and_extract_record.argtypes = [
        ctypes.c_char_p,
        ctypes.POINTER(ctypes.c_uint16),
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_int,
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
        ctypes.POINTER(ctypes.c_uint16),
        ctypes.POINTER(ctypes.c_int32),
        ctypes.POINTER(ctypes.c_int32),
    ]
    lib.replay_and_extract_record.restype = ctypes.c_int


def run_engine_processing(
    records: List[Dict[str, Any]],
    depth: int,
    model_path: Optional[Path],
    to_npz: Optional[Path],
    analyze: bool,
    blunder_threshold: int,
    top_blunders: int,
    min_ply: int,
    include_tactical: bool,
    report_path: Optional[Path],
) -> None:
    import numpy as np
    import train_nnue

    training_dir = Path(__file__).resolve().parent
    lib = train_nnue.compile_and_load_c_lib(training_dir)
    setup_c_replay_fn(lib)

    model_slot = -1
    if model_path is not None:
        if not model_path.exists():
            raise FileNotFoundError(f"找不到模型权重文件: {model_path}")
        import torch

        ckpt = torch.load(model_path, map_location="cpu", weights_only=False)
        output_scale = float(ckpt.get("output_scale", train_nnue.DEFAULT_OUTPUT_SCALE))
        is_faction_ckpt = bool(ckpt.get("is_faction", False))
        model = train_nnue.JieqiNnueV2Net(
            sparse_dim=ckpt.get("sparse_dim", train_nnue.NNUE_SPARSE_DIM),
            h1=ckpt.get("h1", train_nnue.DEFAULT_H1),
            h2=ckpt.get("h2", train_nnue.DEFAULT_H2),
            output_scale=output_scale,
            is_faction=is_faction_ckpt,
        )
        state_dict = ckpt.get("state_dict") or ckpt.get("model_state_dict")
        model.load_state_dict(state_dict)
        model.eval()
        piece_values = ckpt.get("piece_values")
        blend_weight = float(ckpt.get("blend_weight", 1.0))
        train_nnue.load_model_into_c(
            lib,
            slot=0,
            model=model,
            blend_weight=blend_weight,
            piece_values=piece_values,
        )
        model_slot = 0
        print(f"[引擎] 已加载 NNUE 模型: {model_path} (depth={depth}, blend={blend_weight})")
    else:
        print(f"[引擎] 使用手工估值引擎复盘 (depth={depth})")

    all_sp: List[np.ndarray] = []
    all_dn: List[np.ndarray] = []
    all_sc: List[np.ndarray] = []
    all_rs: List[np.ndarray] = []
    all_gid: List[np.ndarray] = []

    blunders: List[Dict[str, Any]] = []
    game_reports: List[Dict[str, Any]] = []

    for gi, rec in enumerate(records):
        init_bytes = rec["init"].encode("ascii")
        moves_list = decode_moves_u16(rec["mv"])
        num_moves = len(moves_list)
        if num_moves == 0:
            continue

        is_faction = 1 if rec.get("variant") == "faction" else 0
        winner = rec.get("winner")
        if rec.get("draw"):
            winner_override = 2
        elif winner == "red":
            winner_override = 0
        elif winner == "black":
            winner_override = 1
        else:
            winner_override = -1

        mv_arr = np.array(moves_list, dtype=np.uint16)
        ply_best_mv = np.zeros(num_moves, dtype=np.uint16)
        ply_best_sc = np.zeros(num_moves, dtype=np.int32)
        ply_turn = np.zeros(num_moves, dtype=np.int32)

        if to_npz is not None:
            sp_buf = np.empty((num_moves, MAX_ACTIVE_SPARSE), dtype=np.uint16)
            dn_buf = np.empty((num_moves, NNUE_DENSE_DIM), dtype=np.float32)
            sc_buf = np.empty(num_moves, dtype=np.float32)
            rs_buf = np.empty(num_moves, dtype=np.float32)
            gid_buf = np.empty(num_moves, dtype=np.int32)
            sp_ptr = sp_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_uint16))
            dn_ptr = dn_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            sc_ptr = sc_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            rs_ptr = rs_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_float))
            gid_ptr = gid_buf.ctypes.data_as(ctypes.POINTER(ctypes.c_int32))
            max_samples = num_moves
        else:
            sp_ptr = ctypes.POINTER(ctypes.c_uint16)()
            dn_ptr = ctypes.POINTER(ctypes.c_float)()
            sc_ptr = ctypes.POINTER(ctypes.c_float)()
            rs_ptr = ctypes.POINTER(ctypes.c_float)()
            gid_ptr = ctypes.POINTER(ctypes.c_int32)()
            max_samples = 0

        written = lib.replay_and_extract_record(
            init_bytes,
            mv_arr.ctypes.data_as(ctypes.POINTER(ctypes.c_uint16)),
            num_moves,
            is_faction,
            winner_override,
            depth,
            model_slot,
            gi,
            min_ply,
            0 if include_tactical else 1,
            max_samples,
            sp_ptr,
            dn_ptr,
            sc_ptr,
            rs_ptr,
            gid_ptr,
            ply_best_mv.ctypes.data_as(ctypes.POINTER(ctypes.c_uint16)),
            ply_best_sc.ctypes.data_as(ctypes.POINTER(ctypes.c_int32)),
            ply_turn.ctypes.data_as(ctypes.POINTER(ctypes.c_int32)),
        )

        if to_npz is not None and written > 0:
            all_sp.append(sp_buf[:written].copy())
            all_dn.append(dn_buf[:written].copy())
            all_sc.append(sc_buf[:written].copy())
            all_rs.append(rs_buf[:written].copy())
            all_gid.append(gid_buf[:written].copy())

        if analyze:
            game_blunders: List[Dict[str, Any]] = []
            # 对比本手前后的视角估值变化（delta = (-next_eval) - before_eval，负值越大说明走亏越多）
            for i in range(num_moves - 1):
                before_sc = int(ply_best_sc[i])
                after_sc_self = -int(ply_best_sc[i + 1])
                delta = after_sc_self - before_sc
                if delta <= -blunder_threshold and moves_list[i] != int(ply_best_mv[i]):
                    turn_side = "red" if int(ply_turn[i]) == 0 else "black"
                    actor = (
                        ("玩家" if turn_side == rec.get("humanSide") else "AI")
                        if rec.get("mode") == "pve"
                        else ("红方" if turn_side == "red" else "黑方")
                    )
                    entry = {
                        "recordId": rec["id"],
                        "mode": rec.get("mode"),
                        "variant": rec.get("variant", "mixed"),
                        "difficulty": rec.get("difficulty"),
                        "ply": i + 1,
                        "side": turn_side,
                        "actor": actor,
                        "played": format_u16_move(moves_list[i]),
                        "engineBest": format_u16_move(int(ply_best_mv[i])),
                        "evalBefore": before_sc,
                        "evalAfter": after_sc_self,
                        "evalDrop": -delta,
                    }
                    blunders.append(entry)
                    game_blunders.append(entry)
            game_reports.append(
                {
                    "id": rec["id"],
                    "mode": rec.get("mode"),
                    "variant": rec.get("variant", "mixed"),
                    "difficulty": rec.get("difficulty"),
                    "moveCount": num_moves,
                    "winner": rec.get("winner"),
                    "draw": bool(rec.get("draw")),
                    "endReason": rec.get("endReason"),
                    "blunderCount": len(game_blunders),
                    "blunders": game_blunders,
                }
            )

    if to_npz is not None:
        if not all_sp:
            print("[警告] 未提取到有效训练样本（可能局面步数过少或均为极端胜负/吃明子局面）。")
        else:
            sp = np.concatenate(all_sp, axis=0)
            dn = np.concatenate(all_dn, axis=0)
            sc = np.concatenate(all_sc, axis=0)
            rs = np.concatenate(all_rs, axis=0)
            gid = np.concatenate(all_gid, axis=0)
            to_npz.parent.mkdir(parents=True, exist_ok=True)
            np.savez_compressed(to_npz, sp=sp, dn=dn, sc=sc, rs=rs, gid=gid)
            print(f"[导出 NPZ] 已写入 {to_npz}：{len(sc)} 条训练样本（来自 {len(all_sp)} 局）")

    if analyze:
        blunders.sort(key=lambda x: x["evalDrop"], reverse=True)
        ai_blunders = [b for b in blunders if b["actor"] == "AI"]
        print("-" * 64)
        print(
            f"[复盘分析] 检出估值骤降 >= {blunder_threshold}cp 的着法共 {len(blunders)} 处"
            + (f"（其中 AI 走子 {len(ai_blunders)} 处）" if ai_blunders else "")
        )
        for idx, b in enumerate(blunders[:top_blunders], start=1):
            print(
                f"  #{idx:02d} [{b['recordId']} 第{b['ply']:02d}手 {b['actor']}] "
                f"实走 {b['played']} vs 引擎推荐 {b['engineBest']} | "
                f"估值 {b['evalBefore']:+d} -> {b['evalAfter']:+d} (亏 {b['evalDrop']}cp)"
            )
        if report_path is not None:
            report_path.parent.mkdir(parents=True, exist_ok=True)
            report_path.write_text(
                json.dumps(
                    {
                        "totalRecords": len(records),
                        "depth": depth,
                        "blunderThresholdCp": blunder_threshold,
                        "totalBlunders": len(blunders),
                        "topBlunders": blunders[: max(top_blunders, 50)],
                        "games": game_reports,
                    },
                    ensure_ascii=False,
                    indent=2,
                ),
                encoding="utf-8",
            )
            print(f"[分析报告] 已保存至 {report_path}")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="解析前端批量导出的动态九宫揭棋 JSON 棋谱，用于 AI 复盘分析与 NNUE 训练数据生成"
    )
    parser.add_argument("inputs", nargs="+", help="导出的 JSON 文件路径、通配符或目录")
    parser.add_argument("--variant", choices=["all", "mixed", "faction"], default="all", help="按玩法筛选")
    parser.add_argument("--mode", choices=["all", "pve", "pvp", "online"], default="all", help="按对局模式筛选")
    parser.add_argument("--difficulty", choices=["all", "easy", "medium", "hard", "master"], default="all", help="按人机难度筛选")
    parser.add_argument("--min-moves", type=int, default=4, help="最少步数过滤（默认 4）")
    parser.add_argument("--only-finished", action="store_true", help="仅保留已分胜负或和棋的完局")
    parser.add_argument("--analyze", action="store_true", help="调用 C 引擎逐手复盘并定位大漏着")
    parser.add_argument("--to-npz", type=Path, default=None, help="将复盘样本导出为 train_nnue.py 兼容的 .npz 文件")
    parser.add_argument("--model", type=Path, default=None, help="可选 NNUE 模型 checkpoint (.pt)，不指定则使用手工估值")
    parser.add_argument("--depth", type=int, default=3, help="引擎复盘/标注搜索深度（默认 3）")
    parser.add_argument("--min-ply", type=int, default=2, help="提取训练样本的起始手数（默认 2）")
    parser.add_argument("--include-tactical", action="store_true", help="导出样本时保留最优着为吃明子的局面")
    parser.add_argument("--blunder-threshold", type=int, default=200, help="判定大漏着的估值骤降阈值 cp（默认 200）")
    parser.add_argument("--top-blunders", type=int, default=15, help="终端打印的最大漏着条数（默认 15）")
    parser.add_argument("--report", type=Path, default=None, help="将逐局复盘分析报告输出为 JSON 文件")
    args = parser.parse_args()

    files = collect_json_files(args.inputs)
    raw_records, dup_count = load_records_from_files(files)
    records = filter_records(
        raw_records,
        variant=args.variant,
        mode=args.mode,
        difficulty=args.difficulty,
        min_moves=args.min_moves,
        only_finished=args.only_finished,
    )

    print_summary(records, dup_count)

    if args.to_npz is not None and args.variant == "all":
        variants_present = {r.get("variant", "mixed") for r in records}
        if len(variants_present) > 1:
            print(
                "[提示] 当前导出包含多种玩法（mixed 与 faction）。混洗与阵营分洗使用各自独立的 NNUE 权重，"
                "建议分别使用 --variant mixed 与 --variant faction 导出对应数据集。"
            )

    if args.analyze or args.to_npz is not None:
        if not records:
            print("[跳过] 筛选后无棋谱，跳过引擎分析/导出。")
            return
        run_engine_processing(
            records=records,
            depth=args.depth,
            model_path=args.model,
            to_npz=args.to_npz,
            analyze=args.analyze,
            blunder_threshold=args.blunder_threshold,
            top_blunders=args.top_blunders,
            min_ply=args.min_ply,
            include_tactical=args.include_tactical,
            report_path=args.report,
        )


if __name__ == "__main__":
    main()
