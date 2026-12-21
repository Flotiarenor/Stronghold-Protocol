#!/usr/bin/env python3
"""train_listwise.py — 三组针对性的训练改动（listwise 目标 / 行内相对特征 / 双头拆分）。

这个文件只做一件事：在**同一份数据、同一套特征、同一套指标**下，把三组改动逐个隔离出来。
它不改 ``tabular_probe.py`` / ``train_ranker_v2.py`` / ``model.py``，只 import 前者的
静态表与特征函数，保证「基线」不是重新实现的近似，而是**逐字节同一份特征**。

口径（与 ``SCHEMA.md`` / ``NOTES-tabular-probe.md`` 完全一致，便于横向比 36.0 %）
---------------------------------------------------------------------------
* 数据：``out/coop1-abyss-v2/coop1-abyss-v2.jsonl``，只取 ``round >= 5`` 且该行候选数 ≥ 2
  （与 ``tabular_probe.build_dataset`` 的过滤条件逐条相同，跳过的行数单独统计）。
* 切分：按 ``matchSeed`` 用 splitmix64 哈希切（``tabular_probe.split_of``），一局整体落一侧，
  启动时与 ``supervised.SeedSplitter`` 对照断言。
* 特征：``tabular_probe.build_features`` 原样调用（row+agg+cell+cov+rel = 295 维，**不含** ``idx``）。
  任何一条改动都不碰这 295 维，只在它**之外**加东西，所以「基线」可复现 36.0 %。
* 标签：``leaks``；``truncated:"stop"`` 的 leaks 只是**下界**，``cap`` 也是下界但引擎照常排过序。
* 指标：``top1``（判别行 = rankable 候选里观测 leaks 有 ≥2 个取值，且只在 rankable 里挑）、
  Kendall τ-b、MAE（完整候选，不剪负）、「预测低于已知下界」比例、按 rows 的 roundBand 拆。
  **方向约定写死**：``pred`` 是「预测漏怪」，**小 = 好**，选谁一律用 ``argmin``。
  「模型自己排第 1 的 MAE」= ``argmin(pred)`` 那个候选的 MAE；「自己排最差的」= ``argmax(pred)``。
  （上一轮两份 NOTES 的 ``mae_by_pred_pos`` 用 ``argsort(-P)``，那张表的「第 1 名」其实是
  **预测最差**那个 —— 本文件把两种朝向都算、并且分开命名，见 ``mae_at_pred_best/worst``。）

三组改动
--------
1. **目标函数**（5 种，全部作用在同一个「预测漏怪」标量上，或一个共享主干的 listwise 头上）：
   ``reg``（SmoothL1，完整候选 1.0 / cap 0.5，= 岭回归那一套权重）、
   ``pair``（只在「两个候选都被引擎排过序且观测漏怪差 > 0.5」的对上做 pairwise logistic）、
   ``list``（对 ``winner`` 做 softmax 交叉熵，logits = −pred）、
   ``reg+list``（多任务：回归 + 独立的 listwise 头 ``u``）、
   ``reg+pair``（v2 的配方，w_pair=0.35）。
2. **行内相对特征**（``rel2``，165 维）：全部相对于「本行的候选池」——
   51 个候选标量的「减行均值」「行内百分位」、25 个部署格的「跨候选 z 分数 / 占比」、
   12 个「这颗棋子在本行出现频次 / 相对它自己在行内其它候选里更靠前还是更靠后」。
   推理时整行候选都在手上，所以合法；**但一行只有 1 个候选时这些量没有定义** ⇒ 该行 rel2
   被强制置 0 并给 ``rel2_valid=0`` 标志位（代码里显式处理，数据里这种行的个数单独统计）。
3. **双头拆分**：``mu`` 头只在完整候选上做期望回归（不受删失污染），``q`` 头单独做分位数
   （pinball @ q）+ 删失下界（``truncated`` 只观测到下界 ⇒ 只在 q < 下界时罚），
   搜索分数可选 ``mu``（可比基线）或 ``mu − λ·(q − mu)``（保守）。对照跑 v2 的两档删失加权。

用法::

    $py train_listwise.py --limit-matches 120 --only reg,reg-rel2     # 冒烟
    $py train_listwise.py                                             # 全量（约 15 分钟）
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from collections import Counter
from typing import Any, Optional

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

# 只 import 静态表与特征抽取（不写、不改那个文件）。基线必须与它**逐字节**同一份特征，
# 否则「36.0 %」这个参照点就没有意义。
from tabular_probe import (  # noqa: E402
    ABYSS_STAGES,
    BAND_EARLY_LAST_ROUND,
    REL_BASE_NAMES,
    Static,
    build_features,
    feature_names,
    group_columns,
    identify_match,
    iter_jsonl,
    split_of,
    splitmix64,
)

try:
    import torch
    from torch import nn
    from torch.nn import functional as F
except Exception as exc:  # pragma: no cover - 没装 torch 时给出清楚的原因
    raise SystemExit(f"需要 torch（venv: D:\\project\\html\\.venvs\\sp-rl）：{exc}")

RL_ROOT = os.path.normpath(os.path.join(HERE, ".."))
ROOT = os.path.abspath(os.path.join(RL_ROOT, "..", "..", ".."))
DEFAULT_JSONL = os.path.join(RL_ROOT, "out", "coop1-abyss-v2", "coop1-abyss-v2.jsonl")
DEFAULT_OUT = os.path.join(RL_ROOT, "out", "models")

#: 任务书给的固定参照点（NOTES-candidate-ceiling.md §2 的 today）—— 只作旁证，不作基线
B6_REFERENCE = 6.319
#: B6 的预算：引擎跑 6 场真 Battle
B6_BUDGET = 6

#: 行内相对特征（rel2）第一块：51 个「候选标量」，全部来自 tabular_probe 的 agg/cov 组
#: 前 36 = agg 的命名标量，中间 3 = 羁绊统计，后 12 = cov 组
REL2_SCALAR_NAMES = (
    "n_units", "n_unresolved", "n_melee", "n_ranged", "n_golden", "n_items",
    "n_block_units", "n_block_sum", "sum_atk", "sum_hp", "sum_def", "sum_res",
    "sum_price", "sum_tier", "mean_atk", "mean_hp", "n_range_gt3", "n_hitfly", "n_arts",
    "n_moved", "n_new", "move_sum", "move_max", "front_melee", "back_ranged",
    "mean_row", "mean_col", "std_row", "std_col", "can_melee_cells", "can_ranged_cells",
    "open_ground_cells", "dir_up", "dir_right", "dir_down", "dir_left",
    "n_active_bonds", "tier_bonds", "n_bond_kinds",
    "cov_union", "cov_total", "cov_overlap", "cov_upper", "cov_lower", "cov_end",
    "cov_max_unit", "cov_mean_unit", "cov_n_units", "n_routes_hit", "onpath", "block_cells",
)
assert len(REL2_SCALAR_NAMES) == 51 and set(REL_BASE_NAMES) <= set(REL2_SCALAR_NAMES)

#: 部署区 25 格（tabular_probe.ZONE 的顺序，cell 组就是它）
N_ZONE = 25
#: 棋子层面的行内相对量维数
PIECE_FEATS = 12
PIECE_FEAT_NAMES = (
    "freq_mean", "freq_min", "freq_max", "frac_at_row_max", "freq_atk_weighted",
    "dcol_mean", "dcol_absmean", "dcol_max", "dcol_min", "drow_mean", "drow_absmean",
    "frac_unique",
)

#: rel2 的总维数：51 减均值 + 51 行内百分位 + 25 格 z + 25 格占比 + 12 棋子量 + 1 有效标志
REL2_DIM = 2 * len(REL2_SCALAR_NAMES) + 2 * N_ZONE + PIECE_FEATS + 1

ROUND_BANDS = (("R5-R9", 5, 9), ("R10-R13", 10, 13), ("R14", 14, 14), ("R15+", 15, 99))

TRUNC_NONE, TRUNC_STOP, TRUNC_CAP = 0, 1, 2


def _band_of(round_i: int) -> str:
    for name, lo, hi in ROUND_BANDS:
        if lo <= int(round_i) <= hi:
            return name
    return "R15+"


def _num(v: Any, default: float = 0.0) -> float:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default


# ---------------------------------------------------------------------------
# 1. 流式抽特征（base 295 维逐字节复用 tabular_probe；再附 12 维棋子行内量）
# ---------------------------------------------------------------------------


def _local_pieces(st: Static, obj: dict, match_pieces: dict) -> dict:
    """本行 ``state`` 里能解析出棋子的 ``uid → Piece``（与 ``build_features`` 内部那张表同构）。"""
    out = dict(match_pieces)
    state = obj.get("state") or {}
    for key in ("board", "hand", "temp"):
        seq = state.get(key)
        if not isinstance(seq, list):
            continue
        for el in seq:
            if not isinstance(el, dict):
                continue
            uid = el.get("uid")
            if not isinstance(uid, int) or isinstance(uid, bool):
                continue
            cid = el.get("id")
            p = st.pieces.get(cid) if isinstance(cid, str) else None
            if p is not None:
                out[uid] = p
    return out


def piece_row_stats(cands: list, pieces: dict) -> np.ndarray:
    """候选的棋子表 → 12 维「这颗棋子在本行候选池里的相对量」。

    这是任务书点名的「该棋子在本行出现频次」的直接实现：同一行所有候选共享同一批棋子，
    判别信息在「这颗棋子比它在行内其它候选里更靠前 / 更靠边 / 更少见」。**不含任何战斗结果。**

    一行只有 1 个候选时，``freq`` 全 1、``dcol/drow`` 全 0 —— 数值上退化成常数，
    调用方会再用 ``rel2_valid=0`` 把这个块整体屏蔽掉（见 ``build_rel2``）。
    """
    n = len(cands)
    out = np.zeros((n, PIECE_FEATS), dtype=np.float32)
    per: list[Optional[list]] = []
    for cand in cands:
        c = cand if isinstance(cand, dict) else {}
        units = [u for u in (c.get("units") or [])
                 if isinstance(u, (list, tuple)) and len(u) >= 4]
        if not units:
            per.append(None)
            continue
        info = []
        for u in units:
            uid = int(u[0])
            info.append((uid, float(u[1]), float(u[2]), pieces.get(uid)))
        per.append(info)

    freq: Counter = Counter()
    sum_r: dict[int, float] = {}
    sum_c: dict[int, float] = {}
    for info in per:
        if not info:
            continue
        for uid, r, c, _p in info:
            freq[uid] += 1
            sum_r[uid] = sum_r.get(uid, 0.0) + r
            sum_c[uid] = sum_c.get(uid, 0.0) + c
    n_cand_with_units = sum(1 for info in per if info)
    c_norm = float(max(1, n_cand_with_units))
    max_freq = float(max(freq.values())) if freq else 1.0

    for i, info in enumerate(per):
        if not info:
            continue
        f = np.asarray([freq[uid] for uid, _r, _c, _p in info], dtype=np.float64)
        fc = np.maximum(f, 1.0)
        dcol = np.asarray([c - sum_c[uid] / fcc for (uid, _r, c, _p), fcc in zip(info, fc)])
        drow = np.asarray([r - sum_r[uid] / fcc for (uid, r, _c, _p), fcc in zip(info, fc)])
        atk = np.asarray([(p.atk if p is not None else 0.0) for _u, _r, _c, p in info],
                         dtype=np.float64)
        out[i, :] = [
            float(f.mean()) / c_norm,
            float(f.min()) / c_norm,
            float(f.max()) / c_norm,
            float((f >= max_freq - 1e-9).mean()),
            float((atk * f).sum() / (atk.sum() + 1e-9)) / c_norm,
            float(dcol.mean()) / 8.0,
            float(np.abs(dcol).mean()) / 8.0,
            float(dcol.max()) / 8.0,
            float(dcol.min()) / 8.0,
            float(drow.mean()) / 3.0,
            float(np.abs(drow).mean()) / 3.0,
            float((f <= 1.0 + 1e-9).mean()),
        ]
    return out


def build_dataset(st: Static, path: str, limit_matches: int = 0,
                  verbose: bool = True) -> dict:
    """流式读一遍 JSONL → 候选级特征矩阵 + 标签 + 行索引。"""
    X_parts: list[np.ndarray] = []
    P_parts: list[np.ndarray] = []
    leaks: list[float] = []
    f_complete: list[bool] = []
    f_stop: list[bool] = []
    f_cap: list[bool] = []
    row_of: list[int] = []
    row_meta: list[tuple] = []
    sizes: dict = {}
    skip_round = skip_c0 = skip_c1 = 0
    stage_hit = stage_boss_hit = stage_inexact = stage_fail = n_matches = 0
    t0 = time.perf_counter()

    def flush(rows: list[dict]) -> None:
        nonlocal stage_hit, stage_boss_hit, stage_inexact, stage_fail, n_matches, sizes
        nonlocal skip_round, skip_c0, skip_c1
        if not rows:
            return
        n_matches += 1
        used_normal: set = set()
        used_boss: set = set()
        for o in rows:
            boss_row = (o.get("rule") == "boss") or bool(o.get("bossRound")) or bool(o.get("hiddenRound"))
            tgt = used_boss if boss_row else used_normal
            for cand in o.get("candidates") or []:
                if not isinstance(cand, dict):
                    continue
                for u in cand.get("units") or []:
                    if isinstance(u, (list, tuple)) and len(u) >= 3:
                        tgt.add((int(u[1]), int(u[2])))
        sid, exact_n, exact_b = identify_match(st, used_normal, used_boss)
        if not sid:
            stage_fail += 1
            sid = ABYSS_STAGES[0]
        else:
            stage_hit += exact_n
            stage_boss_hit += exact_b
            if not exact_n:
                stage_inexact += 1
        geom_n = st.field_geom(sid, "normal")
        geom_b = st.field_geom(sid, "bossL")
        sidx = ABYSS_STAGES.index(sid)

        match_pieces: dict = {}
        for o in rows:
            state = o.get("state") or {}
            for key in ("board", "hand", "temp"):
                seq = state.get(key)
                if not isinstance(seq, list):
                    continue
                for el in seq:
                    if not isinstance(el, dict):
                        continue
                    uid = el.get("uid")
                    if not isinstance(uid, int) or isinstance(uid, bool):
                        continue
                    cid = el.get("id")
                    p = st.pieces.get(cid) if isinstance(cid, str) else None
                    if p is not None:
                        match_pieces[uid] = p
        for o in rows:
            if int(o.get("round") or 0) <= BAND_EARLY_LAST_ROUND:
                skip_round += 1
                continue
            cands = o.get("candidates") or []
            if len(cands) == 0:
                skip_c0 += 1
                continue
            if len(cands) == 1:
                # 单候选行：ΔN/τ/top-1 都没有定义（没有第二个候选可比），与 tabular_probe 一致地
                # 排除在数据集之外；rel2 的退化路径另有 ``build_rel2`` 处理与自检。
                skip_c1 += 1
                continue
            boss_row = (o.get("rule") == "boss") or bool(o.get("bossRound")) or bool(o.get("hiddenRound"))
            geom = geom_b if boss_row else geom_n
            Xr, sz = build_features(st, o, geom, match_pieces)
            if not sizes:
                sizes = sz
                sizes["nb"] = int(st.n_bond)
            pieces = _local_pieces(st, o, match_pieces)
            Ps = piece_row_stats(cands, pieces)
            rid = len(row_meta)
            w = o.get("winner")
            win = int(w) if isinstance(w, int) and not isinstance(w, bool) and 0 <= w < len(cands) else -1
            row_meta.append((int(o.get("matchSeed") or 0), int(o.get("round") or 0),
                             1 if boss_row else 0, len(cands), win, sidx, exact_n))
            for cand in cands:
                c = cand if isinstance(cand, dict) else {}
                leaks.append(float(c.get("leaks") or 0))
                tr = c.get("truncated")
                f_complete.append(bool(c.get("complete")) and tr is None)
                f_stop.append(tr == "stop")
                f_cap.append(tr == "cap")
                row_of.append(rid)
            X_parts.append(Xr)
            P_parts.append(Ps)

    buf: list[dict] = []
    for obj in iter_jsonl(path):
        seed = obj.get("matchSeed")
        if not isinstance(seed, int):
            continue
        if buf and int(buf[0].get("matchSeed") or -1) != seed:
            flush(buf)
            buf = []
            if limit_matches and n_matches >= limit_matches:
                break
        buf.append(obj)
    if buf and not (limit_matches and n_matches >= limit_matches):
        flush(buf)

    X = np.concatenate(X_parts, axis=0) if X_parts else np.zeros((0, 1), dtype=np.float32)
    P = np.concatenate(P_parts, axis=0) if P_parts else np.zeros((0, PIECE_FEATS), np.float32)
    ds = dict(
        X=X,
        piece=P,
        leaks=np.asarray(leaks, dtype=np.float32),
        complete=np.asarray(f_complete, dtype=bool),
        stop=np.asarray(f_stop, dtype=bool),
        cap=np.asarray(f_cap, dtype=bool),
        row_of=np.asarray(row_of, dtype=np.int32),
        row_meta=np.asarray(row_meta, dtype=np.int64),
        sizes=sizes,
        stages=(stage_hit, stage_boss_hit, stage_inexact, stage_fail),
        skipped=dict(round_le4=skip_round, cands0=skip_c0, cands1=skip_c1),
        matches=n_matches,
    )
    if verbose:
        dt = time.perf_counter() - t0
        print(f"[features] {n_matches} 局 · {X.shape[0]} 候选 · D={X.shape[1]} · "
              f"跳过 round<=4 {skip_round} / 候选 0 {skip_c0} / 候选 1 {skip_c1} · "
              f"stage: normal-exact {stage_hit} / boss-exact {stage_boss_hit} / "
              f"normal-inexact {stage_inexact} / unmatched {stage_fail} · "
              f"{dt:.1f}s ({X.shape[0] / max(dt, 1e-9):.0f} cand/s)", flush=True)
    return ds


def row_offsets(ds: dict) -> np.ndarray:
    counts = ds["row_meta"][:, 3]
    off = np.zeros(len(counts) + 1, dtype=np.int64)
    np.cumsum(counts, out=off[1:])
    return off


# ---------------------------------------------------------------------------
# 2. 行内相对特征（rel2）
# ---------------------------------------------------------------------------


def _tie_aware_pct(base: np.ndarray) -> np.ndarray:
    """行内百分位（0..1），**并列值取平均名次**。

    为什么必须处理并列（这是本文件第一版踩到的坑）：用两次 ``argsort`` 排名会给并列值按
    *出现顺序* 分配不同名次 ⇒ **候选序号**被偷偷编码进特征，而候选序号正是 rehearsals 早停规则的
    产物（NOTES-tabular-probe §6：单凭序号就有 τ 0.558、ΔN +0.229）。实测第一版带并列拆分的
    rel2 让岭回归的 τ 从 0.220 涨到 0.501，其中大部分是这条泄漏。并列必须同值。
    """
    c, k = base.shape
    if c < 2:
        return np.full(base.shape, 0.5)
    order = np.argsort(base, axis=0, kind="stable")
    sv = np.take_along_axis(base, order, axis=0)
    is_new = np.ones((c, k), dtype=bool)
    is_new[1:] = sv[1:] != sv[:-1]
    pos = np.arange(c, dtype=np.int64)[:, None] * np.ones((1, k), dtype=np.int64)
    starts = np.maximum.accumulate(np.where(is_new, pos, 0), axis=0)
    nxt = np.where(is_new, pos, c)                     # 每个组起点的位置（否则 c）
    tail = np.minimum.accumulate(nxt[::-1], axis=0)[::-1]
    excl = np.empty_like(tail)                         # 严格右侧最近的「组起点」
    excl[:-1] = tail[1:]
    excl[-1] = c
    ends = excl - 1
    avg = (starts + ends) * 0.5                        # 0-based 平均名次
    ranks = np.empty_like(avg)
    np.put_along_axis(ranks, order, avg, axis=0)
    return ranks / float(c - 1)


def build_rel2(X: np.ndarray, off: np.ndarray, sizes: dict, piece: np.ndarray,
               verbose: bool = True) -> tuple[np.ndarray, dict]:
    """给每个候选补「相对于本行候选池」的统计量。

    三块（合计 ``REL2_DIM`` = 165）：

    1. **51 个候选标量的行内位置**：减行均值（51）+ 行内百分位（51，0 = 本行最小，1 = 本行最大）。
       「该格覆盖相对均值 / 跨候选覆盖计数 / 该棋子在本行出现频次」这一类量就在这里。
    2. **25 个部署格的跨候选聚合**：每格的「近战 + 远程」人数（25）的 z 分数（25）与
       该候选占全行同格总人次的比例（25→ 只取 25 维 z 与 25 维占比）。
       「跨候选覆盖计数」本身是一个**行级常数**（同一行每个候选看到的值一样），对行内排序
       没有任何信息量，所以这里只用它的两个规范化形式（z 与占比），不用裸计数。
    3. **棋子层面**（12 维，来自 ``piece_row_stats``）：该棋子在本行出现频次、是否只出现一次、
       以及它相对「它自己在行内其它候选里的平均落点」是更靠前（列大）还是更靠后。

    合法性与边界条件（重要）：

    * **推理时同一行的候选都在手上**（搜索本来就是在候选池里挑），所以「相对本行」是部署时可观测
      的信息；真正的作弊是拿**别的候选的战斗结果**做相对量，这里一个都没有。
    * **一行只有 1 个候选时这些量没有定义**：该行的 rel2 全部置 0、``rel2_valid = 0``，
      而不是伪装成「和行均值一样」。调用方（模型）能从这个标志位看出该行没有行内上下文。
    * 行内标准差为 0 的列，z 分数按 0 处理（``max(sd, eps)``），不产生 inf/NaN。
    """
    gcols = group_columns(sizes)
    names = feature_names(sizes)
    scalar_cols = np.asarray([names.index(n) for n in REL2_SCALAR_NAMES], dtype=np.int64)
    cell_lo = gcols["cell"][0]
    cell_m = np.asarray([cell_lo + i for i in range(N_ZONE)], dtype=np.int64)
    cell_r = np.asarray([cell_lo + N_ZONE + i for i in range(N_ZONE)], dtype=np.int64)

    n_rows = len(off) - 1
    out = np.zeros((X.shape[0], REL2_DIM), dtype=np.float32)
    n_single = 0
    eps = 1e-6

    for rid in range(n_rows):
        a, b = int(off[rid]), int(off[rid + 1])
        c = b - a
        if c < 2:
            n_single += 1          # rel2 保持全 0，标志位保持 0
            continue
        base = X[a:b][:, scalar_cols].astype(np.float64)            # [C, 51]
        mu = base.mean(axis=0)
        sd = base.std(axis=0)
        z = (base - mu) / np.maximum(sd, eps)
        pct = _tie_aware_pct(base)      # 并列同值，不泄漏候选序号

        cells = (X[a:b][:, cell_m] + X[a:b][:, cell_r]).astype(np.float64)   # [C, 25]
        cmu = cells.mean(axis=0)
        csd = cells.std(axis=0)
        cz = (cells - cmu) / np.maximum(csd, eps)
        tot = cells.sum(axis=0)
        cshare = cells / np.where(tot > 0, tot, 1.0)

        out[a:b, :102] = np.concatenate([z, pct], axis=1)
        out[a:b, 102:152] = np.concatenate([cz, cshare], axis=1)
        out[a:b, 152:152 + PIECE_FEATS] = piece[a:b]
        out[a:b, REL2_DIM - 1] = 1.0
    if verbose:
        print(f"[rel2] {X.shape[0]} 候选 · {REL2_DIM} 维 · 单候选行 {n_single} 个"
              f"（这些行 rel2 全 0 且 rel2_valid=0）", flush=True)
    return out, {"dim": REL2_DIM, "single_candidate_rows": int(n_single),
                 "blocks": {"scalar_delta": 51, "scalar_pct": 51, "cell_z": N_ZONE,
                            "cell_share": N_ZONE, "piece": PIECE_FEATS, "valid_flag": 1}}


def rel2_selftest() -> dict:
    """单候选行的退化路径自检（数据里几乎不存在，但代码必须对）。"""
    sizes = {"row": 2, "agg": 95, "cell": 2 * N_ZONE, "cov": 12, "rel": 2 * len(REL_BASE_NAMES),
             "idx": 4, "nb": 23}
    names = feature_names(sizes)
    d = len(names)
    X = np.zeros((2, d), dtype=np.float32)
    # 把 51 个标量列填成不一样的值，确认「相对量」在单候选行上仍然是 0
    for k, nm in enumerate(REL2_SCALAR_NAMES):
        X[:, names.index(nm)] = float(k + 1)
    off = np.asarray([0, 1, 2], dtype=np.int64)
    piece = np.ones((2, PIECE_FEATS), dtype=np.float32)
    rel2, meta = build_rel2(X, off, sizes, piece, verbose=False)
    ok = bool(np.allclose(rel2, 0.0)) and meta["single_candidate_rows"] == 2
    # 反过来：两个候选成一行时必须非零
    off2 = np.asarray([0, 2], dtype=np.int64)
    X2 = X.copy()
    X2[1, names.index("n_units")] = 9.0
    rel2b, meta2 = build_rel2(X2, off2, sizes, piece[:2], verbose=False)
    ok = ok and meta2["single_candidate_rows"] == 0 and float(np.abs(rel2b).sum()) > 0.0
    # 并列同值：一行 3 个候选，除 n_units 外全部相同 ⇒ 百分位不能按出现顺序排开
    X3 = np.zeros((3, d), dtype=np.float32)
    for k, nm in enumerate(REL2_SCALAR_NAMES):
        X3[:, names.index(nm)] = float(k + 1)
    X3[1, names.index("n_units")] = 2.0          # 只让中间那个候选不同（原本大家都 = 1）
    off3 = np.asarray([0, 3], dtype=np.int64)
    rel2c, _ = build_rel2(X3, off3, sizes, np.ones((3, PIECE_FEATS), np.float32), verbose=False)
    pct_block = rel2c[:, 51:102]                 # 第二块 = 51 维行内百分位
    tie_ok = (abs(pct_block[0, 0] - 0.25) < 1e-9        # n_units: [1,2,1] ⇒ 并列的两个 = 0.25
              and abs(pct_block[2, 0] - 0.25) < 1e-9
              and abs(pct_block[1, 0] - 1.0) < 1e-9
              and abs(pct_block[0, 1] - 0.5) < 1e-9)    # 全平的列 ⇒ 三个候选都是 0.5
    ok = ok and tie_ok
    return {"ok": bool(ok), "rel2_dim": int(REL2_DIM), "groups": sizes,
            "tie_percentile_ok": bool(tie_ok),
            "tie_pct_values": [float(pct_block[0, 0]), float(pct_block[1, 0]),
                               float(pct_block[2, 0]), float(pct_block[0, 1])]}




# ---------------------------------------------------------------------------
# 3. 闭式岭回归（保真校验 + 确定性线性基线）
# ---------------------------------------------------------------------------


def _standardize_cols(Xtr: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    mu = Xtr.mean(axis=0)
    sd = Xtr.std(axis=0)
    sd = np.where(sd < 1e-6, 1.0, sd)
    return mu.astype(np.float64), sd.astype(np.float64)


def ridge_normal(Xtr: np.ndarray, ytr: np.ndarray, wtr: np.ndarray,
                 mu: np.ndarray, sd: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """一次累出正规方程 ``A = ZᵀWZ``、``b = ZᵀWy``（与 alpha 无关，所有 alpha 共用）。"""
    Z = np.empty((Xtr.shape[0], Xtr.shape[1] + 1), dtype=np.float64)
    Z[:, :-1] = (Xtr - mu) / sd
    Z[:, -1] = 1.0
    ZW = Z * wtr[:, None]
    return ZW.T @ Z, ZW.T @ ytr.astype(np.float64)


def ridge_solve(A: np.ndarray, b: np.ndarray, alpha: float) -> np.ndarray:
    """``argmin_w Σ w (y − Zw)² + α‖w‖²``，截距不惩罚。"""
    reg = np.eye(A.shape[0]) * float(alpha)
    reg[-1, -1] = 0.0
    return np.linalg.solve(A + reg, b)


def ridge_predict(X: np.ndarray, w: np.ndarray, mu: np.ndarray, sd: np.ndarray) -> np.ndarray:
    return (((X - mu) / sd) @ w[:-1] + w[-1]).astype(np.float32)


# ---------------------------------------------------------------------------
# 4. 模型与损失
# ---------------------------------------------------------------------------


class MultiHeadScorer(nn.Module):
    """共享主干 + 至多三个输出头。

    * ``mu``：**期望漏怪**（回归）。永远是主头，单头配置也只有它。
    * ``u`` ：listwise 头（对 ``winner`` 做 softmax 交叉熵，logits = u）。只有多任务配置才建。
    * ``q`` ：**分位数 / 下界头**（pinball @ q + 删失下界）。只有双头配置才建。

    为什么要拆 ``q``：v2 把「期望漏怪」和「下界」压在同一个标量上，只能靠提高删失权重把
    整条预测曲线整体抬高（NOTES-encoder-v2 §6.1：偏差 +1.11 → +3.24，τ 0.125 → 0.051）。
    拆开以后 ``mu`` 完全不受删失标签影响，``q`` 只管「至少会漏多少」。
    """

    def __init__(self, d_in: int, hidden: int = 256, depth: int = 2, dropout: float = 0.1,
                 with_u: bool = False, with_q: bool = False):
        super().__init__()
        layers: list[nn.Module] = []
        d = d_in
        for _ in range(depth):
            layers += [nn.Linear(d, hidden), nn.GELU(), nn.Dropout(dropout)]
            d = hidden
        self.trunk = nn.Sequential(*layers)
        self.mu = nn.Linear(d, 1)
        self.u = nn.Linear(d, 1) if with_u else None
        self.q = nn.Linear(d, 1) if with_q else None

    def forward(self, x: torch.Tensor) -> dict[str, torch.Tensor]:
        h = self.trunk(x)
        out = {"mu": self.mu(h).squeeze(-1)}
        if self.u is not None:
            out["u"] = self.u(h).squeeze(-1)
        if self.q is not None:
            out["q"] = self.q(h).squeeze(-1)
        return out

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters() if p.requires_grad)


def row_batches(row_idx: np.ndarray, batch_rows: int, shuffle: bool,
                seed: int, drop_last: bool = True) -> list[np.ndarray]:
    """把行下标切成批（每批是若干整行，候选随行进来 —— listwise 必须按行成批）。"""
    rng = np.random.default_rng(seed)
    order = rng.permutation(row_idx) if shuffle else np.asarray(row_idx)
    n = len(order)
    n_batch = n // batch_rows if drop_last else (n + batch_rows - 1) // batch_rows
    return [order[i * batch_rows:(i + 1) * batch_rows] for i in range(n_batch)]


def collate(rows: np.ndarray, ds: dict) -> dict[str, torch.Tensor]:
    """一批行 → 补齐到 batch 内最大候选数的张量。"""
    off = ds["off"]
    counts = ds["row_meta"][rows, 3].astype(np.int64)
    b = len(rows)
    c_max = int(counts.max())
    idx = np.full((b, c_max), -1, dtype=np.int64)
    for i, (rid, c) in enumerate(zip(rows, counts)):
        a = int(off[rid])
        idx[i, :c] = np.arange(a, a + c)
    mask = idx >= 0
    gather = np.where(mask, idx, 0)
    out = {
        "x": torch.from_numpy(ds["Xs"][gather]),
        "y": torch.from_numpy(ds["y_std"][gather]),
        "leaks": torch.from_numpy(ds["leaks"][gather]),
        "trunc": torch.from_numpy(ds["trunc"][gather]),
        "complete": torch.from_numpy(ds["complete"][gather]),
        "rankable": torch.from_numpy(ds["rankable"][gather]),
        "mask": torch.from_numpy(mask),
        "winner": torch.from_numpy(ds["winner"][rows].astype(np.int64)),
        "tgt_soft": torch.from_numpy(soft_argmin_target(ds["leaks"][gather],
                                                        ds["rankable"][gather], mask)),
    }
    return out


def soft_argmin_target(leaks: np.ndarray, rankable: np.ndarray,
                       mask: np.ndarray) -> np.ndarray:
    """**并列感知**的 listwise 目标：把 1.0 均分给「本行 rankable 候选里观测漏怪最小」的所有候选。

    为什么需要它（本轮实测）：``winner`` 在 R5–R13 有 **100 %** 等于该行最小漏怪，但
    **27.6 % 的行 rankable 候选漏怪全平**，这时「谁是第一」完全由 tiebreak 决定，和布局无关。
    直接对 ``winner`` 做交叉熵等于把这些行的随机 tiebreak 当成监督信号，是纯噪声 ——
    这解释了 §5 里 ``list`` 的目标明明对、指标却最差。并列均分把这个噪声去掉。
    """
    b, c = leaks.shape
    tgt = np.zeros((b, c), dtype=np.float32)
    for i in range(b):
        sel = rankable[i] & mask[i]
        if not sel.any():
            continue
        idx = np.nonzero(sel)[0]
        lo = leaks[i, idx].min()
        tied = idx[leaks[i, idx] <= lo + 1e-9]
        tgt[i, tied] = 1.0 / float(len(tied))
    return tgt



def _to_device(batch: dict[str, torch.Tensor], device) -> dict[str, torch.Tensor]:
    return {k: v.to(device, non_blocking=True) for k, v in batch.items()}


def pair_loss(mu: torch.Tensor, leaks: torch.Tensor, mask: torch.Tensor,
              rankable: torch.Tensor, margin: float = 0.0) -> tuple[torch.Tensor, dict]:
    """pairwise logistic：只在「两个候选都被引擎排过序、且观测漏怪确实不同」的对上算。

    与 v2 的实现同一条口径（``|Δleaks| > 0.5``）；全平的行一条可用的对都没有 ⇒ 零梯度。
    """
    c = mu.shape[1]
    if c < 2:
        return mu.sum() * 0.0, {"pair": 0.0, "pair_n": 0.0, "pair_acc": 0.0}
    iu = torch.triu_indices(c, c, offset=1, device=mu.device)
    i, j = iu[0], iu[1]
    li, lj = leaks[:, i], leaks[:, j]
    ok = (mask[:, i] & mask[:, j] & rankable[:, i] & rankable[:, j]
          & ((li - lj).abs() > 0.5))
    d = mu[:, i] - mu[:, j]                 # > 0 ⇒ 认为 i 的漏怪更多 ⇒ i 更差
    t = torch.sign(lj - li)                 # +1 ⇒ i 更好 ⇒ 希望 d < 0
    raw = F.softplus(d * t + margin)
    n = ok.sum()
    if int(n) == 0:
        return mu.sum() * 0.0, {"pair": 0.0, "pair_n": 0.0, "pair_acc": 0.0}
    loss = torch.where(ok, raw, torch.zeros_like(raw)).sum() / n.to(raw.dtype)
    acc = (((d * t) < 0) & ok).sum().to(raw.dtype) / n.to(raw.dtype)
    return loss, {"pair": float(loss.detach()), "pair_n": float(n), "pair_acc": float(acc)}


def listwise_loss(logits: torch.Tensor, winner: torch.Tensor, mask: torch.Tensor
                  ) -> tuple[torch.Tensor, dict]:
    """对 ``winner``（引擎真选的那个候选）做 softmax 交叉熵 —— **直接优化 argmax**。

    logits 用「越好越大」的方向（回归头取负、独立头直接用）。``winner`` 无效（越界/-1）的
    行不参与；一行只有一个候选时 CE 恒为 0（没有可排的）。
    """
    b, c = logits.shape
    valid = (winner >= 0) & (winner < c)
    if not bool(valid.any()):
        return logits.sum() * 0.0, {"list": 0.0, "list_n": 0.0, "list_acc": 0.0}
    vr = torch.nonzero(valid, as_tuple=False).squeeze(-1)
    lg = logits[vr].masked_fill(~mask[vr], float("-inf"))
    tgt = winner[vr]
    ok_rows = mask[vr].gather(1, tgt.unsqueeze(-1)).squeeze(-1)
    if not bool(ok_rows.any()):
        return logits.sum() * 0.0, {"list": 0.0, "list_n": 0.0, "list_acc": 0.0}
    lg = lg[ok_rows]
    tgt = tgt[ok_rows]
    loss = F.cross_entropy(lg, tgt)
    with torch.no_grad():
        acc = (lg.argmax(dim=-1) == tgt).to(lg.dtype).mean()
    return loss, {"list": float(loss.detach()), "list_n": float(tgt.numel()), "list_acc": float(acc)}


def listwise_loss_soft(logits: torch.Tensor, tgt: torch.Tensor, mask: torch.Tensor
                       ) -> tuple[torch.Tensor, dict]:
    """并列感知的 soft 交叉熵：目标分布均分给本行 rankable 最小值的那几个候选。

    与 ``listwise_loss``（对 ``winner`` 做硬 CE）的唯一区别是**并列行不再把一个随机候选当唯一答案**，
    所以它对「模型排第一」的直接优化不含 tiebreak 噪声。
    """
    tot = tgt.sum(-1)
    valid = tot > 0
    if not bool(valid.any()):
        return logits.sum() * 0.0, {"list": 0.0, "list_n": 0.0, "list_acc": 0.0}
    rows_ok = mask.any(-1)
    lg = F.log_softmax(logits[rows_ok].masked_fill(~mask[rows_ok], float("-inf")), dim=-1)
    t = tgt[rows_ok]
    v = valid[rows_ok]
    # 注意：补位位置的 tgt 是 0、log-prob 是 −inf，直接相乘会得到 0·(−inf) = NaN
    # （梯度是有限 0，所以权重不会被污染，但损失值会变成 NaN —— 必须显式清零）
    safe = torch.where(t > 0, lg, torch.zeros_like(lg))
    loss = -(t * safe).sum(-1)[v].mean()
    with torch.no_grad():
        hit = t[v].gather(1, lg[v].argmax(-1, keepdim=True)).squeeze(-1) > 0
        acc = hit.to(lg.dtype).mean()
    return loss, {"list": float(loss.detach()), "list_n": float(int(v.sum())),
                  "list_acc": float(acc)}


def quantile_loss(qhat: torch.Tensor, y: torch.Tensor, mask: torch.Tensor, q: float
                  ) -> tuple[torch.Tensor, dict]:
    """完整候选上的 pinball 损失（目标 = ``q`` 分位，本文件只试高分量位 0.9 / 0.95）。"""
    if not bool(mask.any()):
        return qhat.sum() * 0.0, {"q_pin": 0.0}
    e = qhat[mask] - y[mask]
    loss = torch.maximum(q * e, (q - 1.0) * e).mean()
    return loss, {"q_pin": float(loss.detach())}


def censor_loss(pred: torch.Tensor, y: torch.Tensor, mask: torch.Tensor, scale: float,
                margin: float = 0.0) -> tuple[torch.Tensor, dict]:
    """删失似然：只观测到下界 ``L``（``y``）⇒ 只在 ``pred < L + margin`` 时罚。

    ``−log P(Y ≥ L) ≈ softplus((L + margin − pred)/σ) · σ``（乘 σ 是为了让单位仍是「漏怪个数」，
    可以和别的分量横向比权重）。pred 高于下界时只剩极小的惩罚。
    """
    if not bool(mask.any()):
        return pred.sum() * 0.0, {"cens": 0.0}
    loss = (F.softplus((y[mask] + margin - pred[mask]) / scale) * scale).mean()
    return loss, {"cens": float(loss.detach())}


def objective(out: dict[str, torch.Tensor], batch: dict[str, torch.Tensor], cfg: dict,
              args, y_scale: float) -> tuple[torch.Tensor, dict]:
    """单个配置的总损失。所有分量都换算回「漏怪个数」单位，所以权重可以横向比较。"""
    mu = out["mu"]
    mask = batch["mask"]
    y = batch["y"]                       # 标准化后的 leaks（模型输出的空间）
    complete = batch["complete"] & mask
    cap = (batch["trunc"] == TRUNC_CAP) & mask
    stop = (batch["trunc"] == TRUNC_STOP) & mask
    stats: dict[str, float] = {}
    loss = mu.sum() * 0.0

    obj = cfg["obj"]
    # --- 回归（期望漏怪；完整候选 1.0 / cap 0.5 / stop 0.0 —— 与 NOTES-tabular-probe 同权重）---
    if obj in ("reg", "reg+pair", "reg+list") or cfg.get("cens") or cfg.get("dual"):
        w = (complete.to(mu.dtype) + 0.5 * cap.to(mu.dtype))
        if cfg.get("cens"):
            w = w + cfg["cens"]["w_stop"] * stop.to(mu.dtype)
        n = w.sum()
        if bool(n > 0):
            raw = F.smooth_l1_loss(mu, y, reduction="none", beta=1.0)
            l_reg = (raw * w).sum() / n
            loss = loss + l_reg
            stats["reg"] = float(l_reg.detach())

    # --- pairwise（排序目标）---
    if obj in ("pair", "reg+pair"):
        l_pair, s = pair_loss(mu, batch["leaks"], mask, batch["rankable"])
        stats.update(s)
        loss = loss + (1.0 if obj == "pair" else args.w_pair) * l_pair

    # --- listwise（argmax 目标）---
    if obj == "list":
        if cfg.get("list_soft"):
            l_list, s = listwise_loss_soft(-mu, batch["tgt_soft"], mask)
        else:
            l_list, s = listwise_loss(-mu, batch["winner"], mask)   # 漏怪越小 ⇒ logits 越大
        stats.update(s)
        loss = loss + l_list
    if obj == "reg+list":
        logits = out["u"].masked_fill(~mask, float("-inf"))
        if cfg.get("list_soft"):
            l_list, s = listwise_loss_soft(logits, batch["tgt_soft"], mask)
        else:
            l_list, s = listwise_loss(logits, batch["winner"], mask)
        stats.update(s)
        loss = loss + args.w_list * l_list

    # --- v2 式删失加权（对照：压在同一个 mu 上）---
    if cfg.get("cens"):
        c = cfg["cens"]
        l_s, s1 = censor_loss(mu, y, stop, c["scale"], c["margin"] / y_scale)
        l_c, s2 = censor_loss(mu, y, cap, c["scale"], c["margin"] / y_scale)
        stats["cens_stop"] = s1["cens"]
        stats["cens_cap"] = s2["cens"]
        loss = loss + c["w_stop"] * l_s + 0.15 * l_c

    # --- 双头：q 头只做「分位数 + 删失下界」，与 mu 完全分离 ---
    if cfg.get("dual") and "q" in out:
        q = float(cfg["dual"]["q"])
        l_q, s = quantile_loss(out["q"], y, complete, q)
        l_cs, s1 = censor_loss(out["q"], y, stop | cap, 1.5 / y_scale)
        stats["q_pin"] = s["q_pin"]
        stats["q_cens"] = s1["cens"]
        loss = loss + l_q + float(cfg["dual"]["w_cens"]) * l_cs

    stats["loss"] = float(loss.detach())
    return loss, stats


def index_probe(ds: dict, args, rows_train: np.ndarray, rows_val: np.ndarray,
                rows_sel: np.ndarray) -> dict:
    """泄漏探针：**能不能从特征里把「候选是本行第几个」反推出来**。

    为什么需要它：候选序号本身是最强的单一预测量（NOTES-tabular-probe §6：τ 0.558、ΔN +0.229），
    而它只是 rehearsals 早停规则的产物。任何「行内相对」特征都有把序号偷偷带回来的风险
    （本文件第一版的行内百分位就靠并列拆分干过这件事）。所以这里直接做一个回归：
    目标是**行内归一化的候选序号**（``i/(C-1) − 0.5``），特征分别是 base / rel2 / base+rel2，
    报 held-out 上的行内 R² 与 τ。rel2 是干净的话，它相对 base 的增量应该很小。

    同时报 ``τ(候选序号, 观测漏怪)``（NOTES 里是 +0.558，符号按「序号越大漏怪越少」）。
    """
    n = ds["leaks"].shape[0]
    tgt = np.zeros(n, dtype=np.float64)
    for rid in range(len(ds["off"]) - 1):
        a, b = int(ds["off"][rid]), int(ds["off"][rid + 1])
        c = b - a
        if c > 1:
            tgt[a:b] = np.arange(c, dtype=np.float64) / (c - 1) - 0.5
    cand_tr = np.zeros(n, dtype=bool)
    for rid in rows_train:
        cand_tr[ds["off"][rid]:ds["off"][rid + 1]] = True
    w = np.where(ds["complete"] & cand_tr, 1.0, np.where(ds["cap"] & cand_tr, 0.5, 0.0))[cand_tr]
    cand_val = np.zeros(n, dtype=bool)
    for rid in rows_val:
        cand_val[ds["off"][rid]:ds["off"][rid + 1]] = True
    n_base = ds["n_base"]
    sets = (("base", np.arange(0, n_base)), ("rel2", np.arange(n_base, ds["Xs"].shape[1])),
            ("base+rel2", np.arange(0, ds["Xs"].shape[1])))
    out: dict[str, Any] = {}
    for name, cols in sets:
        mu, sd = _standardize_cols(ds["Xs"][cand_tr][:, cols])
        A, bv = ridge_normal(ds["Xs"][cand_tr][:, cols], tgt[cand_tr], w, mu, sd)
        wv = ridge_solve(A, bv, 1.0)
        pv = ridge_predict(ds["Xs"][cand_val][:, cols], wv, mu, sd).astype(np.float64)
        tv = tgt[cand_val]
        ss_res = float(((pv - tv) ** 2).sum())
        ss_tot = float((tv ** 2).sum())
        full = np.zeros(n, dtype=np.float64)
        full[cand_val] = pv
        taus: list[float] = []
        for rid in rows_val:
            a, b = int(ds["off"][rid]), int(ds["off"][rid + 1])
            if b - a < 3:
                continue
            t = kendall_tau_b(full[a:b], tgt[a:b])
            if not math.isnan(t):
                taus.append(t)
        out[name] = {"within_row_r2": 1.0 - ss_res / ss_tot if ss_tot > 0 else math.nan,
                     "tau_vs_index": _mean(taus), "n_cols": int(len(cols))}
        del A, bv, full
    # 参照：候选序号自己能解释多少「观测漏怪」（NOTES-tabular-probe §6 是 +0.558，符号相反）
    taus_ref: list[float] = []
    for rid in rows_val:
        a, b = int(ds["off"][rid]), int(ds["off"][rid + 1])
        c = b - a
        if c < 3:
            continue
        L = ds["leaks"][a:b].astype(np.float64)
        t = kendall_tau_b(-np.arange(c, dtype=np.float64), L)
        if not math.isnan(t):
            taus_ref.append(t)
    out["reference_tau_index_vs_leaks"] = _mean(taus_ref)
    return out


# ---------------------------------------------------------------------------
# 5. 训练与预测
# ---------------------------------------------------------------------------


def train_one(cfg: dict, ds: dict, args, device, cols: np.ndarray,
              verbose: bool = True) -> tuple[MultiHeadScorer, list[dict]]:
    torch.manual_seed(int(cfg.get("seed", args.seed)))
    np.random.seed(int(cfg.get("seed", args.seed)) & 0x7FFFFFFF)
    model = MultiHeadScorer(len(cols), hidden=args.hidden, depth=args.depth,
                            dropout=args.dropout,
                            with_u=(cfg["obj"] == "reg+list"),
                            with_q=bool(cfg.get("dual"))).to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.wd)
    row_idx = ds["rows_train"]
    if len(row_idx) == 0:
        raise SystemExit("训练集为空（--limit-matches 太小？）")
    n_batch = len(row_idx) // args.batch_rows
    drop_last = n_batch > 0          # 行数不足一个 batch 时（冒烟）也要跑，否则一个 step 都没有
    n_batch = max(n_batch, 1)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(
        opt, T_max=max(n_batch * args.epochs, 1), eta_min=args.lr * 0.1)
    scale = ds["y_scale"]
    hist: list[dict] = []
    ds_cols = ds
    t0 = time.perf_counter()
    for epoch in range(args.epochs):
        model.train()
        acc: dict[str, float] = {}
        n_steps = 0
        for rows in row_batches(row_idx, args.batch_rows, True,
                                seed=int(cfg.get("rng", 0)) * 1000 + epoch,
                                drop_last=drop_last):
            batch = _to_device(collate(rows, ds_cols), device)
            opt.zero_grad(set_to_none=True)
            out = model(batch["x"])
            loss, stats = objective(out, batch, cfg, args, scale)
            loss.backward()
            if args.grad_clip > 0:
                nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip)
            opt.step()
            sched.step()
            n_steps += 1
            for k, v in stats.items():
                acc[k] = acc.get(k, 0.0) + float(v)
        rec = {k: v / max(n_steps, 1) for k, v in acc.items()}
        rec["epoch"] = epoch
        rec["secs"] = time.perf_counter() - t0
        hist.append(rec)
        if verbose and (epoch == 0 or epoch == args.epochs - 1 or (epoch + 1) % 4 == 0):
            extra = " ".join(f"{k}={rec[k]:.3f}" for k in
                             ("reg", "pair", "list", "q_pin", "q_cens", "cens_stop")
                             if k in rec)
            print(f"    e{epoch:>2} {extra} loss={rec['loss']:.4f} "
                  f"({rec['secs']:.0f}s)", flush=True)
    return model, hist


@torch.no_grad()
def predict_heads(model: MultiHeadScorer, ds: dict, args, device) -> dict[str, np.ndarray]:
    """对整个 val 集逐行打分，返回 **漏怪单位** 的 ``mu`` / ``q``（``u`` 只保序，不换算）。"""
    model.eval()
    n = ds["leaks"].shape[0]
    out = {k: np.zeros(n, dtype=np.float64) for k in ("mu", "q", "u")}
    off = ds["off"]
    for rows in row_batches(ds["rows_val"], args.batch_rows, False, 0, drop_last=False):
        batch = _to_device(collate(rows, ds), device)
        o = model(batch["x"])
        mask = batch["mask"].cpu().numpy()
        idx = np.full(mask.shape, -1, dtype=np.int64)
        for i, rid in enumerate(rows):
            c = int(ds["row_meta"][rid, 3])
            a = int(off[rid])
            idx[i, :c] = np.arange(a, a + c)
        gi = idx[mask]
        for k in ("mu", "q", "u"):
            if k in o:
                vals = o[k].float().cpu().numpy()
                out[k][gi] = vals[mask]
    mu = out["mu"] * ds["y_scale"] + ds["y_mean"]
    q = out["q"] * ds["y_scale"] + ds["y_mean"]
    res = {"mu": mu}
    if model.q is not None:
        res["q"] = q
    if model.u is not None:
        res["u"] = out["u"]
    return res



# ---------------------------------------------------------------------------
# 6. 指标（口径与 NOTES-tabular-probe 逐项对齐，便于直接比 36.0 %）
# ---------------------------------------------------------------------------


def kendall_tau_b(a: np.ndarray, b: np.ndarray) -> float:
    n = len(a)
    if n < 2:
        return math.nan
    da = (a[:, None] - a[None, :])[np.triu_indices(n, 1)]
    db = (b[:, None] - b[None, :])[np.triu_indices(n, 1)]
    sx, sy = np.sign(da), np.sign(db)
    both = (sx == 0) & (sy == 0)
    tx = float((sx == 0).sum() - both.sum())
    ty = float((sy == 0).sum() - both.sum())
    conc = float(((sx > 0) & (sy > 0)).sum() + ((sx < 0) & (sy < 0)).sum())
    disc = float(((sx > 0) & (sy < 0)).sum() + ((sx < 0) & (sy > 0)).sum())
    n0 = n * (n - 1) / 2.0
    den = math.sqrt(max(n0 - tx, 0.0) * max(n0 - ty, 0.0))
    return (conc - disc) / den if den > 0 else math.nan


def _mean(vals: list[float]) -> float:
    v = [x for x in vals if x is not None and not (isinstance(x, float) and math.isnan(x))]
    return float(np.mean(v)) if v else math.nan


def evaluate(pred: np.ndarray, ds: dict, rows: np.ndarray, label: str,
             rank_only: bool = False, budget: int = B6_BUDGET) -> dict[str, Any]:
    """``pred`` = 预测漏怪（**小 = 好**，选谁一律 argmin）。``rows`` = 要评估的行下标。

    报告的两套选择口径（与 NOTES-tabular-probe §0 相同）：

    * ``pick_all``：在**全部**候选里 argmin（部署时唯一可用的做法；stop 候选的观测值是下界，
      选中它时真实遗憾被**低估**）。
    * ``pick_rank``：只在 ``complete | cap``（引擎真的排过序的候选）里 argmin —— 与 B6 的池子
      一致，是能与引擎直接比的口径。
    """
    meta, leaks, off = ds["row_meta"], ds["leaks"], ds["off"]
    complete, stop, cap = ds["complete"], ds["stop"], ds["cap"]
    rankable = ds["rankable"]

    n_rows = len(rows)
    s_best = s_best_rank = s_pick_all = s_pick_rank = s_c0 = 0.0
    n_disc = 0
    hit_min = hit_min_d = hit_rank = hit_rank_d = hit_win = hit_win_d = hit_c0 = 0
    n_pick_stop = n_pick_cap = 0
    taus: list[float] = []
    mae_s, mae_n = 0.0, 0
    row_mean_oracle_s, row_mean_oracle_n = 0.0, 0
    const_s = 0.0
    mae_pos: dict[int, list[float]] = {}
    mae_best: list[float] = []
    mae_worst: list[float] = []
    mae_true_best: list[float] = []
    mae_true_worst: list[float] = []
    stop_err: list[float] = []
    stop_viol = n_stop = 0
    cap_err: list[float] = []
    cap_viol = n_cap = 0
    pred_flat: list[np.ndarray] = []
    obs_flat: list[np.ndarray] = []
    by_band: dict[str, dict[str, list]] = {}

    const_mean = ds["y_mean"]
    for rid in rows:
        a, b = int(off[rid]), int(off[rid + 1])
        L = leaks[a:b].astype(np.float64)
        P = pred[a:b].astype(np.float64)
        comp = complete[a:b]
        stf = stop[a:b]
        rank = rankable[a:b]
        win = int(meta[rid, 4])
        c = b - a
        best = float(L.min())
        s_best += best
        pick = int(np.argmin(P))
        s_pick_all += float(L[pick])
        s_c0 += float(L[0])
        n_pick_stop += int(stf[pick])
        n_pick_cap += int(bool(cap[a:b][pick]))
        pred_flat.append(P)
        obs_flat.append(L)
        rk = np.nonzero(rank)[0]
        distinct = len(np.unique(L[rk])) if rk.size else 1
        if distinct > 1:
            n_disc += 1
        if float(L[pick]) <= best + 1e-9:
            hit_min += 1
            if distinct > 1:
                hit_min_d += 1
        if win >= 0:
            hit_win += int(pick == win)
            if distinct > 1:
                hit_win_d += int(pick == win)
        if distinct > 1 and float(L[0]) <= best + 1e-9:
            hit_c0 += 1
        # 只在引擎排过序的候选里挑（与 B6 同池，主口径之一）
        if rk.size:
            best_rank = float(L[rk].min())
            s_best_rank += best_rank
            pick_r = int(np.argmin(np.where(rank, P, np.inf)))
            s_pick_rank += float(L[pick_r])
            if float(L[pick_r]) <= best_rank + 1e-9:
                hit_rank += 1
                if distinct > 1:
                    hit_rank_d += 1
            if rk.size >= 2 and distinct > 1:
                t = kendall_tau_b(P[rk], L[rk])
                if not math.isnan(t):
                    taus.append(t)
        else:
            s_best_rank += best
            s_pick_rank += float(L[pick])
        # MAE / 按预测位置 / 按真实位置（都只在完整候选上 —— stop 的观测值是下界）
        comp_i = np.nonzero(comp)[0]
        if comp_i.size:
            s_best_sum = 0.0
            err = np.abs(P[comp_i] - L[comp_i])
            mae_s += float(err.sum())
            mae_n += int(comp_i.size)
            row_mean_oracle_s += float(np.abs(L[comp_i] - L[comp_i].mean()).sum())
            row_mean_oracle_n += int(comp_i.size)
            const_s += float(np.abs(L[comp_i] - const_mean).sum())
            order = comp_i[np.argsort(P[comp_i], kind="stable")]     # 小 → 大 = 好 → 差
            for pos, j in enumerate(order):
                mae_pos.setdefault(min(pos, 4), []).append(float(abs(P[j] - L[j])))
            mae_best.append(float(abs(P[order[0]] - L[order[0]])))
            mae_worst.append(float(abs(P[order[-1]] - L[order[-1]])))
            order_t = comp_i[np.argsort(L[comp_i], kind="stable")]
            mae_true_best.append(float(abs(P[order_t[0]] - L[order_t[0]])))
            mae_true_worst.append(float(abs(P[order_t[-1]] - L[order_t[-1]])))
        # 删失：预测低于已知下界的比例
        si = np.nonzero(stf)[0]
        if si.size:
            n_stop += int(si.size)
            d = P[si] - L[si]
            stop_err.extend(d.tolist())
            stop_viol += int((d < 0).sum())
        ci = np.nonzero(cap[a:b] & ~stf)[0]
        if ci.size:
            n_cap += int(ci.size)
            d = P[ci] - L[ci]
            cap_err.extend(d.tolist())
            cap_viol += int((d < 0).sum())
        # by roundBand
        bkt = _band_of(int(meta[rid, 1]))
        e = by_band.setdefault(bkt, {"rows": 0, "hit_d": 0, "disc": 0, "tau": [],
                                     "mae": [], "pick_minus_b6": 0.0, "n_b6": 0})
        e["rows"] += 1
        if distinct > 1:
            e["disc"] += 1
            if rk.size:
                pick_r = int(np.argmin(np.where(rank, P, np.inf)))
                e["hit_d"] += int(float(L[pick_r]) <= float(L[rk].min()) + 1e-9)
                e["pick_minus_b6"] += float(L[pick_r]) - float(L[rk].min())
                e["n_b6"] += 1
                t = kendall_tau_b(P[rk], L[rk]) if rk.size >= 2 else math.nan
                if not math.isnan(t):
                    e["tau"].append(t)
        if comp_i.size:
            e["mae"].extend(np.abs(P[comp_i] - L[comp_i]).tolist())

    pf = np.concatenate(pred_flat) if pred_flat else np.zeros(0)
    of = np.concatenate(obs_flat) if obs_flat else np.zeros(0)
    out = {
        "label": label, "rows": int(n_rows), "cands": int(sum(len(p) for p in pred_flat)),
        "discriminative_rows": n_disc,
        "discriminative_frac": n_disc / n_rows if n_rows else math.nan,
        # --- 选谁 ---
        "pick_leaks_all": s_pick_all / n_rows if n_rows else math.nan,
        "pick_leaks_rank": s_pick_rank / n_rows if n_rows else math.nan,
        "b6_all": s_best / n_rows if n_rows else math.nan,
        "b6_rank": s_best_rank / n_rows if n_rows else math.nan,
        "delta_all": (s_pick_all - s_best) / n_rows if n_rows else math.nan,
        "delta_rank": (s_pick_rank - s_best_rank) / n_rows if n_rows else math.nan,
        "delta_all_vs_ref": (s_pick_all / n_rows - B6_REFERENCE) if n_rows else math.nan,
        "cand0_delta_all": (s_c0 - s_best) / n_rows if n_rows else math.nan,
        # --- top-1 ---
        "top1_minleaks": hit_min / n_rows if n_rows else math.nan,
        "top1_minleaks_disc": hit_min_d / n_disc if n_disc else math.nan,
        "top1_rank_minleaks": hit_rank / n_rows if n_rows else math.nan,
        "top1_rank_minleaks_disc": hit_rank_d / n_disc if n_disc else math.nan,
        "top1_winner": hit_win / n_rows if n_rows else math.nan,
        "top1_winner_disc": hit_win_d / n_disc if n_disc else math.nan,
        "top1_cand0_disc": hit_c0 / n_disc if n_disc else math.nan,
        "picked_stop_frac": n_pick_stop / n_rows if n_rows else math.nan,
        "picked_cap_frac": n_pick_cap / n_rows if n_rows else math.nan,
        # --- 排序 ---
        "tau_mean": _mean(taus),
        "tau_median": float(np.median(taus)) if taus else math.nan,
        "tau_rows": len(taus),
        # --- 绝对刻度 ---
        "mae": mae_s / mae_n if mae_n else math.nan,
        "mae_n": mae_n,
        "row_mean_oracle_mae": row_mean_oracle_s / row_mean_oracle_n if row_mean_oracle_n else math.nan,
        "const_mae": const_s / mae_n if mae_n else math.nan,
        "pred_mean": float(pf.mean()) if pf.size else math.nan,
        "pred_std": float(pf.std()) if pf.size else math.nan,
        "obs_mean": float(of.mean()) if of.size else math.nan,
        "obs_std": float(of.std()) if of.size else math.nan,
        "bias": float((pf - of).mean()) if pf.size else math.nan,
        # --- 关键证据：模型自己排第 1 / 最差的那个准不准 ---
        "mae_at_pred_best": _mean(mae_best),
        "mae_at_pred_worst": _mean(mae_worst),
        "mae_at_true_best": _mean(mae_true_best),
        "mae_at_true_worst": _mean(mae_true_worst),
        "mae_by_pred_pos_from_best": {str(k): _mean(v) for k, v in sorted(mae_pos.items())},
        # --- 删失 ---
        "n_stop": n_stop,
        "stop_violation_rate": (stop_viol / n_stop) if n_stop else math.nan,
        "stop_signed_err": _mean(stop_err),
        "stop_mae_vs_bound": _mean([abs(x) for x in stop_err]),
        "n_cap": n_cap,
        "cap_violation_rate": (cap_viol / n_cap) if n_cap else math.nan,
        "cap_signed_err": _mean(cap_err),
        "by_band": {k: {
            "rows": v["rows"],
            "top1_rank_minleaks_disc": (v["hit_d"] / v["disc"]) if v["disc"] else math.nan,
            "tau_mean": _mean(v["tau"]),
            "mae": _mean(v["mae"]),
            "delta_rank": (v["pick_minus_b6"] / v["n_b6"]) if v["n_b6"] else math.nan,
        } for k, v in by_band.items()},
    }
    if rank_only:
        for k in ("mae", "mae_at_pred_best", "mae_at_pred_worst", "mae_at_true_best",
                  "mae_at_true_worst", "stop_violation_rate", "cap_violation_rate",
                  "stop_signed_err", "cap_signed_err", "bias", "row_mean_oracle_mae",
                  "const_mae", "pred_mean", "pred_std"):
            out[k] = math.nan
        out["calibrated"] = False
    else:
        out["calibrated"] = True
    return out


def obs_b6(L: np.ndarray, rk: np.ndarray, budget: int) -> float:
    """B6 = 该行前 ``budget`` 个 rankable 候选（引擎真跑掉的那几场）的最小观测漏怪。"""
    idx = rk[:budget]
    return float(L[idx].min()) if idx.size else float(L.min())


# ---------------------------------------------------------------------------
# 7. 主流程
# ---------------------------------------------------------------------------


def make_configs(args) -> list[dict]:
    """预注册的实验清单（不在验证集上挑配置，全部跑完一起报）。"""
    cfgs: list[dict] = []
    for rel2 in (False, True):
        suf = "-rel2" if rel2 else ""
        for obj in ("reg", "pair", "list", "reg+list", "reg+pair"):
            cfgs.append(dict(tag=f"{obj}{suf}", obj=obj, rel2=rel2, rng=0))
    # 双头拆分 / v2 式删失加权（第二、三组改动的正面对照）
    cfgs.append(dict(tag="dual-q90-rel2", obj="reg+list", rel2=True, rng=0,
                     dual=dict(q=0.90, w_cens=1.0)))
    cfgs.append(dict(tag="dual-q95-rel2", obj="reg+list", rel2=True, rng=0,
                     dual=dict(q=0.95, w_cens=1.0)))
    # 并列感知的 listwise（目标 = 本行 rankable 最小值的**所有**候选均分 1.0，不是 winner 那一个）：
    # 27.6 % 的行漏怪全平，硬 CE 在这些行上只能学到随机 tiebreak。
    cfgs.append(dict(tag="list-tie", obj="list", rel2=False, rng=0, list_soft=True))
    cfgs.append(dict(tag="list-tie-rel2", obj="list", rel2=True, rng=0, list_soft=True))
    cfgs.append(dict(tag="reg+list-tie-rel2", obj="reg+list", rel2=True, rng=0, list_soft=True))
    # 删失项权重放大：q 头是**独立**头，放大它不影响 mu 的 MAE / 排序，只把 q 拉成真正的高分位。
    # 权重 1:1 时 q 头的最优解只覆盖约 58 % 的 stop 下界（两个目标在同一个标量上互相拉扯），
    # 见 NOTES §6；这里给 8× 让 q 真正变成「至少漏多少」。
    cfgs.append(dict(tag="dual-q90-w8-rel2", obj="reg+list", rel2=True, rng=0,
                     dual=dict(q=0.90, w_cens=8.0)))
    cfgs.append(dict(tag="dual-q95-w8-rel2", obj="reg+list", rel2=True, rng=0,
                     dual=dict(q=0.95, w_cens=8.0)))
    cfgs.append(dict(tag="dual-q98-w8-rel2", obj="reg+list", rel2=True, rng=0,
                     dual=dict(q=0.98, w_cens=8.0)))
    cfgs.append(dict(tag="cens-w050-rel2", obj="reg", rel2=True, rng=0,
                     cens=dict(w_stop=0.5, margin=0.0, scale=1.5)))
    cfgs.append(dict(tag="cens-w100-m4-rel2", obj="reg", rel2=True, rng=0,
                     cens=dict(w_stop=1.0, margin=4.0, scale=1.5)))
    # 噪声：同配置同种子重跑一遍（CUDA 非确定性）+ 同配置换种子（初始化）
    cfgs.append(dict(tag="reg-rel2-repeat", obj="reg", rel2=True, rng=0, seed=args.seed))
    cfgs.append(dict(tag="reg+list-rel2-s1", obj="reg+list", rel2=True, rng=1,
                     seed=args.seed + 1))
    if args.only:
        keys = [k.strip() for k in args.only.split(",") if k.strip()]
        cfgs = [c for c in cfgs if any(k == c["tag"] or k in c["tag"] for k in keys)]
    return cfgs


def selectors_of(cfg: dict, preds: dict[str, np.ndarray], args) -> dict[str, tuple]:
    """该配置可以拿哪几个分数去选候选（都用「预测漏怪，小 = 好」的方向）。"""
    out: dict[str, tuple] = {"mu": (preds["mu"], cfg["obj"] in ("pair", "list"))}
    if cfg.get("dual") and "q" in preds:
        q = preds["q"]
        out["conservative"] = (preds["mu"] - args.lam * (q - preds["mu"]), False)
        out["q"] = (q, False)
    if cfg["obj"] == "reg+list" and "u" in preds:
        out["list_head"] = (-preds["u"], True)   # u 越大越好 ⇒ 取负后 argmin 等价
    return out


def run_ridge(ds: dict, args, rows_sel: np.ndarray) -> dict[str, Any]:
    """闭式岭回归：① 只用 base 295 维（**保真校验**，应复现 36.0 % / τ 0.196）；
    ② base + rel2（确定性模型上第二组改动的干净读数）。"""
    n_base = ds["n_base"]
    alphas = [float(a) for a in args.alphas.split(",") if a.strip()]
    tr = ds["rows_train"]
    cand_tr = np.zeros(ds["leaks"].shape[0], dtype=bool)
    for rid in tr:
        cand_tr[ds["off"][rid]:ds["off"][rid + 1]] = True
    w_tr = np.where(ds["complete"] & cand_tr, 1.0,
                    np.where(ds["cap"] & cand_tr, 0.5, 0.0))[cand_tr]
    sel_mask = np.zeros_like(cand_tr)
    for rid in rows_sel:
        sel_mask[ds["off"][rid]:ds["off"][rid + 1]] = True
    y = ds["leaks"].astype(np.float64)
    out: dict[str, Any] = {}
    for name, cols in (("base", np.arange(0, n_base)),
                       ("base+rel2", np.arange(0, ds["Xs"].shape[1]))):
        mu, sd = _standardize_cols(ds["Xs"][cand_tr][:, cols])
        A, bvec = ridge_normal(ds["Xs"][cand_tr][:, cols], y[cand_tr], w_tr, mu, sd)
        m_sel = ds["complete"] & sel_mask
        best = None
        for a in alphas:
            w = ridge_solve(A, bvec, a)
            p = ridge_predict(ds["Xs"][:, cols], w, mu, sd)
            mae = float(np.abs(p[m_sel] - y[m_sel]).mean())
            if best is None or mae < best[0]:
                best = (mae, a, w)
        mae_sel, alpha, w = best
        del A, bvec
        pred = ridge_predict(ds["Xs"][:, cols], w, mu, sd)
        met = evaluate(pred, ds, ds["rows_val"], f"ridge[{name}]")
        met["alpha"] = alpha
        met["val_select_mae"] = mae_sel
        met["n_cols"] = int(len(cols))
        out[name] = met
        print(f"[ridge {name:<10}] alpha={alpha:<8g} n_cols={len(cols)} "
              f"top1(disc)={_pct(met['top1_rank_minleaks_disc'])} τ={met['tau_mean']:+.4f} "
              f"MAE={met['mae']:.3f} Δ(rank)={met['delta_rank']:+.3f} "
              f"Δ(all)={met['delta_all']:+.3f} viol={_pct(met['stop_violation_rate'])}",
              flush=True)
        del pred
    return out


def run(args, device) -> dict[str, Any]:
    print(f"[env] torch {torch.__version__} · cuda {torch.cuda.is_available()} · "
          f"device={device}")
    # rel2 的退化路径先自检（单候选行 ⇒ 全 0 + flag=0）
    st_ok = rel2_selftest()
    print(f"[selftest] rel2 单候选行退化路径 ok={st_ok['ok']} dim={st_ok['rel2_dim']}", flush=True)
    if not st_ok["ok"]:
        raise SystemExit("rel2 自检失败")

    st = Static()
    print(f"[static] {len(st.pieces)} 棋子 · {st.n_prof - 1} 职业 · {st.n_bond} 盟约 · "
          f"{len(ABYSS_STAGES)} 张图", flush=True)
    t0 = time.perf_counter()
    ds = build_dataset(st, args.data, limit_matches=args.limit_matches)
    ds["off"] = row_offsets(ds)
    # **丢掉 idx 组**（候选序号 / 该行候选数）：NOTES-tabular-probe §6 已证它是 rehearse 早停规则的
    # 泄漏（单这一维就有 τ 0.558、ΔN +0.229），主模型必须不含它。base = row+agg+cell+cov+rel = 295 维。
    gcols = group_columns(ds["sizes"])
    n_base = int(gcols["rel"][1])
    ds["X"] = np.ascontiguousarray(ds["X"][:, :n_base])
    ds["n_base"] = n_base
    assert ds["n_base"] == 295, f"base 维数应为 295（= 299 − idx 4），实际 {ds['n_base']}"
    ds["trunc"] = np.where(ds["stop"], TRUNC_STOP, np.where(ds["cap"], TRUNC_CAP, TRUNC_NONE))
    ds["rankable"] = ~ds["stop"]
    ds["winner"] = ds["row_meta"][:, 4].astype(np.int64)

    rel2, rel2_meta = build_rel2(ds["X"], ds["off"], ds["sizes"], ds["piece"])
    ds["X"] = np.concatenate([ds["X"], rel2], axis=1)
    print(f"[data] {ds['X'].shape[0]} 候选 / {len(ds['row_meta'])} 行 / "
          f"D={ds['X'].shape[1]} (base {ds['n_base']} + rel2 {rel2.shape[1]}) · "
          f"抽取 {time.perf_counter() - t0:.0f}s", flush=True)

    # ---- 切分（按 matchSeed）----
    meta = ds["row_meta"]
    seeds = meta[:, 0]
    row_split = np.asarray([split_of(s, args.val_frac) for s in seeds])
    val_par = np.asarray([(splitmix64(int(s) ^ 0x9E3779B97F4A7C15) >> 63) & 1 for s in seeds])
    rows_train = np.nonzero(row_split == 0)[0]
    rows_val = np.nonzero(row_split == 1)[0]
    rows_sel = rows_val[val_par[rows_val] == 0]
    ds["rows_train"], ds["rows_val"] = rows_train, rows_val
    print(f"[split] train {len(rows_train)} 行 / val {len(rows_val)} 行"
          f"（val 里 {len(rows_sel)} 行只用于岭回归选 alpha）", flush=True)

    # ---- 目标标准化（只用训练侧的完整候选）----
    tr_cand = np.zeros(ds["leaks"].shape[0], dtype=bool)
    for rid in rows_train:
        tr_cand[ds["off"][rid]:ds["off"][rid + 1]] = True
    ok = ds["complete"] & tr_cand
    ds["y_mean"] = float(ds["leaks"][ok].mean())
    ds["y_scale"] = float(ds["leaks"][ok].std()) or 1.0
    ds["y_std"] = ((ds["leaks"] - ds["y_mean"]) / ds["y_scale"]).astype(np.float32)
    print(f"[label] leaks 均值 {ds['y_mean']:.3f} / 标准差 {ds['y_scale']:.3f}"
          f"（训练侧完整候选 {int(ok.sum())} 个）", flush=True)

    # ---- 特征标准化（训练侧候选的均值/标准差，逐列）----
    fmu, fsd = _standardize_cols(ds["X"][tr_cand])
    Xs = ((ds["X"] - fmu) / fsd).astype(np.float32)
    del ds["X"], ds["piece"]
    ds["Xs"] = Xs
    ds["feat_mean"], ds["feat_std"] = fmu, fsd

    # ---- 岭回归基线（保真校验 + 确定性对照）----
    ridge = {} if args.no_ridge else run_ridge(ds, args, rows_sel)
    probe = {} if args.no_ridge else index_probe(ds, args, rows_train, rows_val, rows_sel)
    for k, v in probe.items():
        if isinstance(v, dict):
            print(f"[index-probe {k:<10}] 行内 R²(候选序号) = {v['within_row_r2']:+.4f} · "
                  f"τ(预测序号, 真序号) = {v['tau_vs_index']:+.4f}", flush=True)
    if "reference_tau_index_vs_leaks" in probe:
        print(f"[index-probe] 参照 τ(候选序号, 观测漏怪) = "
              f"{probe['reference_tau_index_vs_leaks']:+.4f}"
              f"（NOTES-tabular-probe §6 ≈ +0.558）", flush=True)

    # ---- 逐个配置训练 ----
    cfgs = make_configs(args)
    print(f"\n[run] {len(cfgs)} 个配置 × {args.epochs} epoch："
          f"{', '.join(c['tag'] for c in cfgs)}\n", flush=True)
    runs: dict[str, Any] = {}
    for i, cfg in enumerate(cfgs):
        n_base = ds["n_base"]
        cols = np.arange(0, ds["Xs"].shape[1]) if cfg.get("rel2") else np.arange(0, n_base)
        ds_cfg = dict(ds)
        ds_cfg["Xs"] = ds["Xs"][:, cols]
        print(f"[{i + 1}/{len(cfgs)}] {cfg['tag']} · {len(cols)} 维 · obj={cfg['obj']}"
              f"{' · dual q=' + str(cfg['dual']['q']) if cfg.get('dual') else ''}"
              f"{' · cens ' + str(cfg['cens']) if cfg.get('cens') else ''}", flush=True)
        t1 = time.perf_counter()
        model, hist = train_one(cfg, ds_cfg, args, device, cols)
        preds = predict_heads(model, ds_cfg, args, device)
        sels = selectors_of(cfg, preds, args)
        metrics = {name: evaluate(p, ds, rows_val, f"{cfg['tag']}::{name}", rank_only=ro)
                   for name, (p, ro) in sels.items()}
        secs = time.perf_counter() - t1
        m = metrics["mu"]

        def _rank_key(v: dict) -> float:
            x = v["top1_rank_minleaks_disc"]
            return -1.0 if isinstance(x, float) and math.isnan(x) else x

        best = max(metrics.values(), key=_rank_key)
        runs[cfg["tag"]] = {
            "tag": cfg["tag"], "cfg": {k: v for k, v in cfg.items() if k != "rng"},
            "n_cols": int(len(cols)), "params": model.n_params(), "secs": secs,
            "history": hist, "selectors": metrics, "canonical": "mu",
            "best_selector": best["label"].split("::")[-1],
            "weights": os.path.join(args.out, f"listwise-{_slug(cfg['tag'])}.pt"),
        }
        torch.save({"state_dict": model.state_dict(), "cfg": cfg,
                    "n_cols": int(len(cols)), "hidden": args.hidden, "depth": args.depth,
                    "dropout": args.dropout, "feat_mean": fmu.tolist(),
                    "feat_std": fsd.tolist(), "y_mean": ds["y_mean"],
                    "y_scale": ds["y_scale"], "metrics": metrics},
                   runs[cfg["tag"]]["weights"])
        print(f"    → top1(disc)={_pct(m['top1_rank_minleaks_disc'])} "
              f"(all {_pct(m['top1_rank_minleaks'])}) τ={m['tau_mean']:+.4f} "
              f"MAE={_fmt(m['mae'])} Δ(rank)={m['delta_rank']:+.3f} "
              f"Δ(all)={m['delta_all']:+.3f} viol={_pct(m['stop_violation_rate'])} "
              f"MAE@pred-best={_fmt(m['mae_at_pred_best'])} "
              f"MAE@pred-worst={_fmt(m['mae_at_pred_worst'])} · {secs:.0f}s", flush=True)
        for name, met in metrics.items():
            if name == "mu":
                continue
            print(f"      [{name}] top1(disc)={_pct(met['top1_rank_minleaks_disc'])} "
                  f"τ={met['tau_mean']:+.4f} MAE={_fmt(met['mae'])} "
                  f"Δ(all)={met['delta_all']:+.3f} viol={_pct(met['stop_violation_rate'])}",
                  flush=True)
        del ds_cfg, model, preds

    report = {
        "meta": {
            "data": os.path.abspath(args.data),
            "matches": int(ds["matches"]),
            "rows": int(len(meta)),
            "candidates": int(ds["leaks"].shape[0]),
            "skipped": {k: int(v) for k, v in ds["skipped"].items()},
            "feature_dim": {"base": int(ds["n_base"]), "rel2": int(rel2.shape[1]),
                            "total": int(ds["Xs"].shape[1])},
            "rel2": rel2_meta,
            "split": {"by": "splitmix64(matchSeed) < val_frac*2^64（= supervised.SeedSplitter）",
                      "train_rows": int(len(rows_train)), "val_rows": int(len(rows_val)),
                      "val_alpha_select_rows": int(len(rows_sel))},
            "labels": {"leaks": "目标；stop 的 leaks 只是下界（回归里权重 0），cap 权重 0.5",
                       "y_mean": ds["y_mean"], "y_scale": ds["y_scale"]},
            "metrics_def": {
                "top1_rank_minleaks_disc": "判别行（rankable 候选的 leaks 有 ≥2 个取值）里，"
                                           "在 rankable 中 argmin(pred) 恰好命中该行最小 leaks 的比例",
                "tau_mean": "Kendall τ-b，只在 rankable 且非全平的行上算",
                "mae": "完整候选上的 |pred − leaks|（不剪负，与 NOTES-tabular-probe 同口径）",
                "delta_rank": "argmin(pred) 在 rankable 里的真实 leaks − 该行 rankable 最小 leaks",
                "delta_all": "argmin(pred) 在全部候选里的真实 leaks − 该行最小 leaks（部署口径）",
                "stop_violation_rate": "stop 候选里 pred < 已知下界的比例",
                "mae_at_pred_best": "argmin(pred) 那个完整候选的 MAE（= 它自己挑的那个准不准）",
                "mae_at_pred_worst": "argmax(pred) 那个完整候选的 MAE",
            },
            "epochs": args.epochs, "batch_rows": args.batch_rows, "lr": args.lr,
            "hidden": args.hidden, "depth": args.depth, "dropout": args.dropout,
            "w_pair": args.w_pair, "w_list": args.w_list, "lam": args.lam,
            "alpha_grid": args.alphas,
            "b6_reference": B6_REFERENCE,
            "selftest": st_ok,
        },
        "ridge": ridge,
        "index_probe": probe,
        "runs": runs,
        "b6_dataset": {"b6_all_val": runs_calc_b6(ds, rows_val),
                       "obs_mean": float(ds["leaks"].mean())},
    }
    jout = args.json_out or os.path.join(args.out, "listwise-report.json")
    report["comparison"] = compare_table(report)
    os.makedirs(os.path.dirname(os.path.abspath(jout)), exist_ok=True)
    with open(jout, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2, default=float)
    print(f"\n[out] {jout}")
    print_tables(report)
    return report


def runs_calc_b6(ds: dict, rows_val: np.ndarray) -> dict[str, float]:
    """held-out 上的 B6（前 6 个 rankable 的最小 leaks）与整池最小值 —— 只作口径交代。"""
    b6, best_all, n = 0.0, 0.0, 0
    for rid in rows_val:
        a, b = int(ds["off"][rid]), int(ds["off"][rid + 1])
        L = ds["leaks"][a:b].astype(np.float64)
        rk = np.nonzero(ds["rankable"][a:b])[0]
        if rk.size == 0:
            continue
        b6 += float(L[rk[:B6_BUDGET]].min())
        best_all += float(L.min())
        n += 1
    return {"b6_first6_rankable": b6 / max(n, 1), "best_of_all": best_all / max(n, 1),
            "rows": n}


def _slug(tag: str) -> str:
    return tag.replace("+", "_").replace(" ", "-")


# ---------------------------------------------------------------------------
# 9. 报告与对比表
# ---------------------------------------------------------------------------

#: NOTES-tabular-probe.md 的公开数字（同一个 held-out 口径，用作保真校验的参照）
TABULAR_REF = {
    "top1_minleaks_disc": 0.3593,        # 「top-1（判别行）」= 上一轮公布的 36.0 %
    "top1_rank_minleaks_disc": 0.5956,
    "tau_mean": 0.1921,
    "mae": 6.6284,                       # 注意：他们的 apply_ridge 少乘 ysd、少加 ymu，这个 MAE 是标准化尺度
    "delta_rank": 0.8853,
    "delta_all": 0.9863,
    "b6_all": 5.6290,
}

HEAD_KEYS = ("top1_minleaks_disc", "top1_rank_minleaks_disc", "tau_mean", "mae",
             "delta_rank", "delta_all", "stop_violation_rate", "mae_at_pred_best",
             "mae_at_pred_worst", "top1_winner_disc")


def _delta(metric: str, a: dict, b: dict) -> float:
    va, vb = a.get(metric, math.nan), b.get(metric, math.nan)
    if isinstance(va, float) and isinstance(vb, float):
        return vb - va
    return math.nan


def pick_device(name: str = "auto") -> "torch.device":
    if name and name != "auto":
        return torch.device(name)
    return torch.device("cuda" if torch.cuda.is_available() else "cpu")


def _pick(metrics: dict) -> dict[str, float]:
    return {k: metrics.get(k, math.nan) for k in HEAD_KEYS}


def compare_table(report: dict) -> dict[str, Any]:
    """把「哪组改动有效」压成可核对的差值表（同一套指标、同一个 val 集）。"""
    runs, ridge = report["runs"], report["ridge"]
    one = lambda tag, key="mu": _pick(runs[tag]["selectors"][key])   # noqa: E731
    rbase = _pick(ridge["base"]) if "base" in ridge else None
    rrel = _pick(ridge["base+rel2"]) if "base+rel2" in ridge else None

    table: dict[str, Any] = {"absolute": {}, "rel2_delta": {}, "objective_delta": {},
                             "noise": {}}
    for tag in runs:
        table["absolute"][tag] = one(tag)
    if rbase:
        table["absolute"]["ridge-base"] = rbase
    if rrel:
        table["absolute"]["ridge-base+rel2"] = rrel

    def pair_delta(u: dict, v: dict) -> dict[str, float]:
        return {"top1_pt": 100.0 * (v["top1_minleaks_disc"] - u["top1_minleaks_disc"]),
                "top1_rank_pt": 100.0 * (v["top1_rank_minleaks_disc"]
                                         - u["top1_rank_minleaks_disc"]),
                "tau": v["tau_mean"] - u["tau_mean"], "mae": v["mae"] - u["mae"],
                "delta_rank": v["delta_rank"] - u["delta_rank"],
                "delta_all": v["delta_all"] - u["delta_all"],
                "stop_violation_pt": 100.0 * (v["stop_violation_rate"]
                                              - u["stop_violation_rate"])}

    for a, b in (("reg", "reg-rel2"), ("pair", "pair-rel2"), ("list", "list-rel2"),
                 ("reg+list", "reg+list-rel2"), ("reg+pair", "reg+pair-rel2"),
                 ("list-tie", "list-tie-rel2")):
        if a in runs and b in runs:
            table["rel2_delta"][a] = pair_delta(one(a), one(b))
    if rbase and rrel:
        table["rel2_delta"]["ridge"] = pair_delta(rbase, rrel)
    for b in ("pair", "list", "reg+list", "reg+pair"):
        if "reg" in runs and b in runs:
            table["objective_delta"][f"{b}_vs_reg"] = pair_delta(one("reg"), one(b))
    table["objective_delta"]["list_vs_pair"] = pair_delta(one("pair"), one("list")) \
        if "pair" in runs and "list" in runs else {}
    # 噪声
    if "reg-rel2" in runs and "reg-rel2-repeat" in runs:
        table["noise"]["reg-rel2__same_seed_rerun"] = pair_delta(one("reg-rel2"),
                                                                 one("reg-rel2-repeat"))
    if "reg+list-rel2" in runs and "reg+list-rel2-s1" in runs:
        table["noise"]["reg+list-rel2__other_seed"] = pair_delta(one("reg+list-rel2"),
                                                                 one("reg+list-rel2-s1"))
    return table


def _fmt(x: Any, nd: int = 3) -> str:
    if x is None or (isinstance(x, float) and math.isnan(x)):
        return "n/a"
    return f"{x:.{nd}f}"


def _pct(x: Any) -> str:
    if x is None or (isinstance(x, float) and math.isnan(x)):
        return "n/a"
    return f"{100.0 * x:.2f} %"


def _row(tag: str, v: dict) -> str:
    return (f"| {tag} | {_pct(v['top1_minleaks_disc'])} | {_pct(v['top1_rank_minleaks_disc'])} | "
            f"{v['tau_mean']:+.4f} | {_fmt(v['mae'])} | {v['delta_rank']:+.3f} | "
            f"{v['delta_all']:+.3f} | {_pct(v['stop_violation_rate'])} | "
            f"{_fmt(v['mae_at_pred_best'])} | {_fmt(v['mae_at_pred_worst'])} |")


HEAD = ("| 配置 | top-1 判别行¹ | top-1 判别行² | τ-b | MAE | Δ(rankable) | Δ(all) | "
        "pred<下界 | MAE@自身第1 | MAE@自身最差 |")
SEP = "|---|---|---|---|---|---|---|---|---|---|"


def print_tables(report: dict) -> None:
    runs, ridge, probe = report["runs"], report["ridge"], report.get("index_probe", {})

    print("\n¹ = 上一轮公布 36.0 % 的那个口径（argmin 在**全部**候选里，命中该行观测最小值）。")
    print("² = 只在引擎真排过序的候选（complete/cap）里 argmin，命中该行 rankable 最小值。\n")

    print("=== 基线：闭式岭回归（确定性，非 CUDA）===")
    print(HEAD)
    print(SEP)
    for k in ("base", "base+rel2"):
        if k in ridge:
            print(_row(f"ridge-{k}", _pick(ridge[k])))
    ref = "| （上一轮公开, all val） | 35.93 % | 59.56 % | +0.1921 | 6.628³ | +0.885 | +0.986 | — | — | — |"
    print(ref)
    print("\n³ 上一轮的 ridge MAE 不能直接比：`apply_ridge` 返回的是**标准化 y 尺度**的预测，"
          "`evaluate` 却直接对原始 leaks 求绝对误差（漏了 `* ysd + ymu`），所以它的 6.628 ≈ 常数基准\n"
          "   6.123；排序类指标（top-1/τ/ΔN）不受正仿射变换影响，仍然可比。")

    if probe:
        print("\n=== 泄漏探针：能不能从特征反推「候选是本行第几个」===")
        print("| 特征 | 行内 R²(候选序号) | τ(预测序号, 真序号) | 维数 |")
        print("|---|---|---|---|")
        for k in ("base", "rel2", "base+rel2"):
            if k in probe:
                v = probe[k]
                print(f"| {k} | {v['within_row_r2']:+.4f} | {v['tau_vs_index']:+.4f} | {v['n_cols']} |")
        print(f"\n参照 τ(候选序号, 观测漏怪) = {probe.get('reference_tau_index_vs_leaks', math.nan):+.4f}"
              f"（NOTES-tabular-probe §6 ≈ +0.558，符号相反 = 越靠后漏怪越少）")

    for title, keys in (("目标函数（无 rel2）", ("reg", "pair", "list", "list-tie", "reg+list",
                                          "reg+pair")),
                        ("目标函数（含 rel2）", ("reg-rel2", "pair-rel2", "list-rel2",
                                             "list-tie-rel2", "reg+list-rel2",
                                             "reg+pair-rel2", "reg+list-tie-rel2"))):
        print(f"\n=== {title} ===")
        print(HEAD)
        print(SEP)
        for tag in keys:
            if tag in runs:
                print(_row(tag, _pick(runs[tag]["selectors"]["mu"])))

    print("\n=== rel2 增量（rel2 − 无 rel2，同一目标/种子/超参）===")
    print("| 目标 | Δtop-1¹ | Δtop-1² | Δτ | ΔMAE | ΔΔ(rank) | Δpred<下界 |")
    print("|---|---|---|---|---|---|---|")
    for k, v in report["comparison"]["rel2_delta"].items():
        print(f"| {k} | {v['top1_pt']:+.2f} pt | {v['top1_rank_pt']:+.2f} pt | {v['tau']:+.4f} | "
              f"{v['mae']:+.3f} | {v['delta_rank']:+.3f} | {v['stop_violation_pt']:+.2f} pt |")

    print("\n=== 关键证据：模型自己排第 1 的 MAE vs 自己排最差的 MAE（完整候选）===")
    print("| 配置 | MAE@自身第 1 | MAE@自身最差 | 差 | 真实最优 | 真实最差 | 自己第1 vs 真实最优 |")
    print("|---|---|---|---|---|---|---|")
    for tag in ("reg", "reg-rel2", "pair-rel2", "reg+list-rel2", "dual-q90-rel2"):
        if tag in runs:
            v = _pick(runs[tag]["selectors"]["mu"])
            full = runs[tag]["selectors"]["mu"]
            print(f"| {tag} | {_fmt(v['mae_at_pred_best'])} | {_fmt(v['mae_at_pred_worst'])} | "
                  f"{_fmt(v['mae_at_pred_worst'] - v['mae_at_pred_best'])} | "
                  f"{_fmt(full['mae_at_true_best'])} | {_fmt(full['mae_at_true_worst'])} | "
                  f"{_fmt(v['mae_at_pred_best'] - full['mae_at_true_best'])} |")
    print("\n（上一轮两份 NOTES 的 `mae_by_pred_pos` 用 `argsort(-pred)` 排序，那张表的「第 1 名」"
          "其实是**预测最差**的候选；\n 本表按方向直说：第 1 = argmin(pred) = 它自己会挑的那个。）")

    print("\n=== 双头拆分 vs 把删失压在同一个头上 ===")
    print("| 配置 | 选择器 | 预测<下界 | stop 有符号误差 | MAE | top-1¹ | τ-b |")
    print("|---|---|---|---|---|---|---|")
    for tag, selname in (("reg-rel2", "mu"), ("cens-w050-rel2", "mu"),
                         ("cens-w100-m4-rel2", "mu"), ("dual-q90-rel2", "mu"),
                         ("dual-q90-rel2", "q"), ("dual-q90-rel2", "conservative"),
                         ("dual-q95-rel2", "q"),
                         ("dual-q90-w8-rel2", "mu"), ("dual-q90-w8-rel2", "q"),
                         ("dual-q90-w8-rel2", "conservative"),
                         ("dual-q95-w8-rel2", "mu"), ("dual-q95-w8-rel2", "q"),
                         ("dual-q95-rel2", "mu")):
        if tag in runs and selname in runs[tag]["selectors"]:
            v = runs[tag]["selectors"][selname]
            print(f"| {tag} | {selname} | {_pct(v['stop_violation_rate'])} | "
                  f"{_fmt(v['stop_signed_err'])} | {_fmt(v['mae'])} | "
                  f"{_pct(v['top1_minleaks_disc'])} | {v['tau_mean']:+.4f} |")
    print("| （v2 交付：现状） | — | 42.08 % / 最好 27.16 % | +0.954 / +3.347 | "
          "3.668 / 4.508 | 12.41 %² | +0.125 / +0.051 |")

    print("\n=== 按 roundBand 拆（top-1¹ / τ / MAE / Δ(rankable)）===")
    bands = ("R5-R9", "R10-R13", "R14")
    print("| 配置 | " + " | ".join(bands) + " |")
    print("|---" * (len(bands) + 1) + "|")
    for tag in ("reg", "reg-rel2", "pair-rel2", "list-rel2", "reg+list-rel2", "dual-q90-rel2"):
        if tag not in runs:
            continue
        cells = []
        for b in bands:
            e = runs[tag]["selectors"]["mu"].get("by_band", {}).get(b)
            if not e:
                cells.append("—")
            else:
                cells.append(f"{_pct(e['top1_rank_minleaks_disc'])} / {e['tau_mean']:+.3f} / "
                             f"{_fmt(e['mae'], 2)} / {e['delta_rank']:+.2f}")
        print(f"| {tag} | " + " | ".join(cells) + " |")
    print("（这里的 top-1 用口径² = 只在 rankable 里挑，因为按 band 拆的 ① 会被 stop 的下界主导）")

    print("\n=== 噪声 ===")
    print("| 量 | reg-rel2 | 同种子重跑 | 差 | reg+list-rel2 | 换种子 | 差 |")
    print("|---|---|---|---|---|---|---|")
    nz_same = report["comparison"]["noise"].get("reg-rel2__same_seed_rerun", {})
    nz_seed = report["comparison"]["noise"].get("reg+list-rel2__other_seed", {})
    a = _pick(runs["reg-rel2"]["selectors"]["mu"]) if "reg-rel2" in runs else {}
    b = _pick(runs["reg-rel2-repeat"]["selectors"]["mu"]) if "reg-rel2-repeat" in runs else {}
    c = _pick(runs["reg+list-rel2"]["selectors"]["mu"]) if "reg+list-rel2" in runs else {}
    d = _pick(runs["reg+list-rel2-s1"]["selectors"]["mu"]) if "reg+list-rel2-s1" in runs else {}
    for k in ("top1_minleaks_disc", "top1_rank_minleaks_disc", "tau_mean", "mae",
              "delta_rank", "stop_violation_rate", "mae_at_pred_best", "mae_at_pred_worst"):
        print(f"| {k} | {_fmt(a.get(k), 4)} | {_fmt(b.get(k), 4)} | "
              f"{_fmt(b.get(k, math.nan) - a.get(k, math.nan), 4)} | {_fmt(c.get(k), 4)} | "
              f"{_fmt(d.get(k), 4)} | {_fmt(d.get(k, math.nan) - c.get(k, math.nan), 4)} |")
    print(f"\n（同种子重跑的差值 = {_fmt(nz_same.get('tau', 0.0), 4)} τ / "
          f"{_fmt(nz_same.get('mae', 0.0), 3)} MAE；换种子的差值 = "
          f"{_fmt(nz_seed.get('top1_pt', math.nan), 2)} pt top-1 / "
          f"{_fmt(nz_seed.get('tau', math.nan), 4)} τ / {_fmt(nz_seed.get('mae', math.nan), 3)} MAE）")


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default=DEFAULT_JSONL)
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--json-out", default="")
    ap.add_argument("--limit-matches", type=int, default=0)
    ap.add_argument("--val-frac", type=float, default=0.15)
    ap.add_argument("--epochs", type=int, default=12)
    ap.add_argument("--batch-rows", type=int, default=512)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--weight-decay", dest="wd", type=float, default=1e-4)
    ap.add_argument("--grad-clip", type=float, default=1.0)
    ap.add_argument("--hidden", type=int, default=256)
    ap.add_argument("--depth", type=int, default=2)
    ap.add_argument("--dropout", type=float, default=0.1)
    ap.add_argument("--w-list", type=float, default=1.0)
    ap.add_argument("--w-pair", type=float, default=0.35)
    ap.add_argument("--lam", type=float, default=0.5)
    ap.add_argument("--alphas", default="3,10,30,100,300,1000,3000,10000,30000,100000")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--only", default="", help="只跑这些 tag（逗号分隔，子串匹配）")
    ap.add_argument("--no-ridge", action="store_true")
    args = ap.parse_args(argv)
    device = pick_device(args.device)
    if device.type == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        print(f"[env] torch {torch.__version__} · {torch.cuda.get_device_name(0)} "
              f"({torch.cuda.get_device_properties(0).total_memory / 2**30:.1f} GiB)")
    run(args, device)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
