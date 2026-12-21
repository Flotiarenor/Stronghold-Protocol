#!/usr/bin/env python3
"""wide_pool_reeval.py — 在宽池 report 半上用 **pairwise MLP** 与 **修正后的 ridge** 重算 K 曲线。

背景
----
``out/wide-pool/`` 的 1,469 行 / 70,512 个候选全部真跑过 Battle。``NOTES-wide-pool.md`` 用
``tabular_probe`` 的特征 + 岭回归筛 48 取 K，得到「K=5 显著更差 (+0.266)、K=6/7 跨 0」的初步结论；
当时因为 **系统 python 没有 torch**，没有用上 ``NOTES-listwise.md`` 里更强的 pairwise MLP。
本脚本用 venv（``D:\\project\\html\\.venvs\\sp-rl``）里的 torch 把这条曲线重算一遍：

* **pair**：``out/models/listwise-pair.pt``（``cfg = {obj: pair, rel2: False}``，295 维 base 特征，
  与 ``listwise-report.json`` 的 ``runs.pair`` 同一份权重，训练侧 top-1② 63.73 % / τ 0.2666）。
* **ridge（修正版）**：与 ``wide_pool_eval.py --eval`` 完全相同的拟合/选参流程（只在宽池 train 半上
  拟合；train-select 上用 top-1 遗憾选 target/alpha），唯一改动是补上 ``apply_ridge`` 缺失的
  反归一化 ``pred = raw * ysd + ymu``（NOTES-listwise §1.3）。排序对正仿射变换不变，所以它应当
  逐位复现上一轮的 K 曲线 —— 这是本脚本的第一道自检。

口径（与 ``wide_pool_eval.py --eval`` / ``NOTES-wide-pool.md`` 逐项相同）
-----------------------------------------------------------------------
* report 半 = ``matchSeed >= 1265``（192 场里 seed 较大的 96 场，729 行）；不挑行、不改验证集。
* 每行 48 个候选：前 ``kOrig`` 个是 bot 自己的（``origin=true``），其余是一次编辑邻居。
* **B6** = originals 的最小真实漏怪；**模型 top-K** = 按预测漏怪 ``argmin`` 取 K 个，取它们真实漏怪
  的最小值；**随机 K** = 从 48 个无放回均匀抽 K 个（固定 RNG ``20261207``，与上一轮同一序列）；
  **前缀 best-of-K** = 文件原序前 K 个（= 不筛，多模拟几个）；**完美筛选器** = 整池 48 个的最小值。
* Δ = 逐行配对差的均值（模型 top-K − B6），CI95 由 4000 次逐行 bootstrap（seed ``0x5EED``）。
* roundBand：R5–R9 / R10–R13。**宽池本身不含 R14**（数据只收集了 R5–R13 行），因此 R14 不可用。

输入布局与训练时不一致（必须如实说明）
----------------------------------------
pair 权重是在 ``coop1-abyss-v2`` 的 **engine 自己的 ~6.8 个候选/行** 上训练的；宽池每行是 48 个
候选（originals + 变异邻居）。并且 ``train_listwise.pair_loss`` **只在 rankable（truncated != stop）
的候选对上**算损失，而宽池把每个 original 都重跑到 complete。所以交付权重在宽池上面临三处偏移：

1. 59 个/行的变异候选它从未见过；
2. 特征里的 ``rel`` 组（28 个「减行均值」+ 28 个「是否行内最大」）是**相对本行候选池**计算的
   （``tabular_probe.build_features``）——originals 的 rel 值从「6.8 个候选的池」变成「48 个候选的池」；
3. 宽池 report 行 4,945 个 originals 里只有 2,978 个（60.2 %）在 teacher 里是 rankable，另外
   1,967 个（39.8 %）在 teacher 里是 ``truncated:"stop"``（从未进入 pairwise 训练对），宽池里被重跑
   到 complete 后也作为候选参与排序。

本脚本的处理（全部只用宽池 report 半做评估，**report 半从不参与任何拟合/选步**）：

* **主表**：按部署口径把 48 个候选原样交给交付的 pair 权重打分（这是任务字面问的「换成 pairwise」）；
* **对照**：与 ``wide_pool_eval.py --eval`` 同流程、补了反归一化的 ridge；
* **上下文诊断**：把行裁回只剩 originals（训练时行布局）重新抽特征，并分别看「全部 originals」与
  「teacher-rankable originals」——定位上面的偏移来自哪里；
* **分布内适配**（解决偏移、给 pairwise 公平机会）：在宽池 train 半分别
  （a）随机初始化、同架构/目标/优化器/batch 重训；（b）从交付 pair 权重微调；
  训练步数只用 train-select（351 行）的 top-1 遗憾选（与 ridge 选 alpha 同一准则），再在完整 train 半
  重训/重调，最后才读 report。``--skip-adapt`` 可关掉这一段（只看交付权重）。

用法::

    $py wide_pool_reeval.py                # 全量（特征 ~9 s + ridge + 交付权重 + 适配扫描，约 1 min）
    $py wide_pool_reeval.py --skip-extra   # 跳过 pair-rel2 与上下文诊断
    $py wide_pool_reeval.py --skip-adapt   # 只评交付权重与 ridge，不重训/微调
    $py wide_pool_reeval.py --out <dir>    # 中间结果目录（默认 out/wide-pool-reeval/）

产物（默认 ``out/wide-pool-reeval/``）：
    reeval.json                  全部数字（meta / models / report / comparison / adaptation / ablations）
    row_preds.npz                候选级预测（交付 pair / ridge / pair-rel2 / 重训 / 微调的漏怪单位预测）
    pair-wide-retrained.pt       宽池 train 半重训的 pair 权重（自己产出，非既有文件）
    pair-wide-finetuned.pt       交付 pair 在宽池 train 半微调后的权重（自己产出，非既有文件）
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import os
import sys
import time
from typing import Any, Optional

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)

RL = os.path.dirname(HERE)
ROOT = os.path.abspath(os.path.join(RL, "..", "..", ".."))
POOL = os.path.join(RL, "out", "wide-pool", "wide-pool.jsonl")
MANIFEST = os.path.join(RL, "out", "wide-pool", "wide-pool-manifest.json")
PREV_EVAL = os.path.join(RL, "out", "wide-pool", "eval.json")
MODELS = os.path.join(RL, "out", "models")
PAIR_CKPT = os.path.join(MODELS, "listwise-pair.pt")
PAIR_REL2_CKPT = os.path.join(MODELS, "listwise-pair-rel2.pt")
OUTDIR = os.path.join(RL, "out", "wide-pool-reeval")

K_GRID = (1, 2, 4, 5, 6, 7, 8, 16)
NAMES = [f"K{k}" for k in K_GRID]
BANDS = (("R5-R9", 5, 9), ("R10-R13", 10, 13), ("R14", 14, 14))
RNG_SEED = 20261207
BOOT_SEED = 0x5EED
BOOT_N = 4000

#: 与 wide_pool_eval.py 的成本前提逐项一致
COST_BATTLE_MS = 130.0
COST_SCREEN_MS = 8.5

#: 上一轮 ridge 的公开 K 曲线（NOTES-wide-pool.md §3），用于保真核对
PREV_EXPECTED_DELTA = {1: 2.514, 2: 1.444, 4: 0.573, 5: 0.266, 6: 0.095, 7: -0.104,
                       8: -0.207, 16: -0.771}


def say(msg: str = "") -> None:
    print(msg, flush=True)


def sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _mean(v: Any) -> float:
    a = np.asarray(v, dtype=np.float64)
    return float(a.mean()) if a.size else float("nan")


def _boot(deltas: np.ndarray, n: int = BOOT_N, seed: int = BOOT_SEED) -> Optional[list]:
    """逐行配对差值的 bootstrap 95 % 区间（与 wide_pool_eval._boot 同一做法）。"""
    deltas = np.asarray(deltas, dtype=np.float64)
    if deltas.size < 2:
        return None
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, deltas.size, size=(n, deltas.size))
    means = deltas[idx].mean(axis=1)
    means.sort()
    return [round(float(means[int(0.025 * n)]), 4), round(float(means[int(0.975 * n)]), 4)]


def _r4(x: Any) -> Any:
    if isinstance(x, (float, np.floating)):
        v = float(x)
        return None if not math.isfinite(v) else round(v, 4)
    return x


# ---------------------------------------------------------------------------
# 1. 特征（复用 tabular_probe 的 build_features；流式抽特征用 train_listwise.build_dataset）
# ---------------------------------------------------------------------------
def build_wide_dataset(st: Any):
    """宽池 1,469 行 → 候选级特征 + 行元信息 + piece（供 rel2 用）。

    用 ``train_listwise.build_dataset`` 而不是 ``tabular_probe.build_dataset``：前者多返回
    ``piece`` 块（``listwise-pair-rel2.pt`` 需要），而前 299 列与后者逐字节相同（都调用
    ``tabular_probe.build_features``）。我们随后只保留前 295 列（丢掉 idx 组）。
    """
    import train_listwise as tl
    import tabular_probe as tp

    t0 = time.perf_counter()
    ds = tl.build_dataset(st, POOL, verbose=True)
    feat_secs = time.perf_counter() - t0
    off = tl.row_offsets(ds)
    gcols = tp.group_columns(ds["sizes"])
    n_base = int(gcols["rel"][1])
    assert n_base == 295, f"base 维数应为 295，实际 {n_base}"
    assert ds["X"].shape[1] == 299, f"build_features 应输出 299 列，实际 {ds['X'].shape[1]}"
    X_base = np.ascontiguousarray(ds["X"][:, :n_base])
    return ds, off, gcols, n_base, X_base, feat_secs


def read_side_info(ds: dict, off: np.ndarray):
    """与特征行顺序完全一致地读取 origin / type / kOrig / round。"""
    import wide_pool_eval as wpe

    meta = ds["row_meta"]
    n_rows = len(meta)
    seeds = meta[:, 0].astype(np.int64)
    rounds = meta[:, 1].astype(np.int64)
    k_orig = np.zeros(n_rows, dtype=np.int64)
    is_orig = np.zeros(int(off[-1]), dtype=bool)
    cand_type: list[str] = []
    i = 0
    objs = []
    for obj in wpe.iter_jsonl(POOL):
        cands = obj.get("candidates") or []
        if int(obj.get("round") or 0) <= 4 or len(cands) < 2:
            continue
        if i >= n_rows:
            raise SystemExit(f"[side] file has more qualifying rows than features ({n_rows})")
        objs.append(obj)
        k_orig[i] = int(obj.get("kOrig") or 0)
        a, b = int(off[i]), int(off[i + 1])
        if len(cands) != b - a:
            raise SystemExit(f"[side] row {i} candidate count mismatch {len(cands)} vs {b - a}")
        for t, c in enumerate(cands):
            is_orig[a + t] = bool(c.get("origin"))
            cand_type.append(str(c.get("type") or "?"))
        i += 1
    if i != n_rows:
        raise SystemExit(f"[side] row count mismatch: file {i} vs features {n_rows}")
    cand_type_arr = np.asarray(cand_type, dtype=object)
    assert cand_type_arr.size == int(off[-1])
    return {"seeds": seeds, "rounds": rounds, "k_orig": k_orig, "is_orig": is_orig,
            "cand_type": cand_type_arr, "objs": objs}


# ---------------------------------------------------------------------------
# 2. 模型打分
# ---------------------------------------------------------------------------
def load_pair(ckpt_path: str):
    import torch
    import train_listwise as tl

    ck = torch.load(ckpt_path, map_location="cpu", weights_only=False)
    cfg = ck["cfg"]
    if cfg.get("obj") != "pair":
        raise SystemExit(f"[pair] {ckpt_path} 的 cfg.obj={cfg.get('obj')}，不是 pair")
    if bool(cfg.get("rel2", False)) != ("rel2" in os.path.basename(ckpt_path)):
        # 文件名带 -rel2 与 cfg.rel2 必须一致，防止拿错权重
        raise SystemExit(f"[pair] cfg.rel2={cfg.get('rel2')} 与文件名不一致: {ckpt_path}")
    model = tl.MultiHeadScorer(int(ck["n_cols"]), hidden=int(ck["hidden"]), depth=int(ck["depth"]),
                               dropout=float(ck["dropout"]), with_u=False, with_q=False)
    model.load_state_dict(ck["state_dict"])
    model.eval()
    return ck, model


def score_pair(ck: dict, model: Any, X_full: np.ndarray, device: Any) -> tuple[np.ndarray, float]:
    """按 ckpt 的 feat_mean/feat_std 标准化后前向；返回 (漏怪单位预测, 打分耗时 ms/行)。"""
    import torch

    model.to(device)
    cols = int(ck["n_cols"])
    X = X_full[:, :cols]
    fmu = np.asarray(ck["feat_mean"], dtype=np.float32)[:cols]
    fsd = np.asarray(ck["feat_std"], dtype=np.float32)[:cols]
    fsd = np.where(np.abs(fsd) < 1e-12, np.float32(1.0), fsd)
    Xs = ((X - fmu) / fsd).astype(np.float32)
    raw_parts = []
    with torch.no_grad():
        for s in range(0, Xs.shape[0], 8192):
            xb = torch.from_numpy(np.ascontiguousarray(Xs[s:s + 8192])).to(device)
            raw_parts.append(model(xb)["mu"].float().cpu().numpy())
    raw = np.concatenate(raw_parts) if raw_parts else np.zeros(0, dtype=np.float32)
    pred = raw.astype(np.float64) * float(ck["y_scale"]) + float(ck["y_mean"])
    # 打分耗时（同一设备，重复 50 遍全量前向会太慢；只测一遍全量）
    t0 = time.perf_counter()
    with torch.no_grad():
        for s in range(0, Xs.shape[0], 8192):
            xb = torch.from_numpy(np.ascontiguousarray(Xs[s:s + 8192])).to(device)
            _ = model(xb)["mu"]
    if device.type == "cuda":
        torch.cuda.synchronize()
    ms = (time.perf_counter() - t0) * 1000.0
    return pred, ms


def fit_ridge(ds: dict, X_base: np.ndarray, off: np.ndarray, gcols: dict,
              row_of: np.ndarray, leaks: np.ndarray, complete: np.ndarray,
              cap: np.ndarray, tr_rows: np.ndarray, tr_fit: np.ndarray, tr_sel: np.ndarray):
    """完全复刻 wide_pool_eval.py --eval 的 ridge 训练/选参流程，只是把预测复位到漏怪单位。

    返回 ``(pred, info)``，其中 ``pred = raw * ysd + ymu``（raw 是 ``apply_ridge`` 的输出）。
    选参只用 train-select 的 top-1 遗憾，report 半从不参与。
    """
    import tabular_probe as tp

    cols_primary = np.concatenate([np.arange(gcols[g][0], gcols[g][1])
                                   for g in ("row", "agg", "cell", "cov", "rel")])
    assert cols_primary.size == 295 and np.array_equal(cols_primary, np.arange(295))
    rows_of = lambda rs: np.isin(row_of, rs)  # noqa: E731
    w = np.where(complete, 1.0, np.where(cap, 0.5, 0.0)).astype(np.float64)
    ymu = float(leaks[complete & rows_of(tr_rows)].mean())
    ysd = float(leaks[complete & rows_of(tr_rows)].std()) or 1.0
    y_rel = np.zeros_like(leaks)
    for r in range(len(ds["row_meta"])):
        a, b = int(off[r]), int(off[r + 1])
        y_rel[a:b] = leaks[a:b] - float(leaks[a:b].mean())

    def accumulate(rows: np.ndarray) -> dict:
        m = rows_of(rows)
        return tp.accumulate_normal(X_base[m], (leaks[m] - ymu) / ysd, y_rel[m] / ysd, [w[m]])

    def predict(nrm: dict, wv: np.ndarray, rows: np.ndarray) -> np.ndarray:
        m = rows_of(rows)
        out = np.full(X_base.shape[0], np.nan, dtype=np.float32)
        out[m] = tp.apply_ridge(nrm, wv, X_base[m], cols_primary)
        return out

    alphas = [1.0, 3.0, 10.0, 30.0, 100.0, 300.0, 1000.0, 3000.0, 30000.0]

    def topk_regret(pred: np.ndarray, rows: np.ndarray, k: int = 1) -> float:
        tot, n = 0.0, 0
        for r in rows:
            a, b = int(off[r]), int(off[r + 1])
            p = pred[a:b]
            if p.size < 2 or not np.isfinite(p).any():
                continue
            sel = np.argsort(p, kind="stable")[:min(k, p.size)]
            tot += float(leaks[a:b][sel].min() - leaks[a:b].min())
            n += 1
        return tot / max(1, n)

    nrm_fit = accumulate(tr_fit)
    candidates = []
    for target in ("abs", "rel"):
        for a in alphas:
            wv = tp.solve_ridge(nrm_fit, cols_primary, a, target=target)
            pf = predict(nrm_fit, wv, tr_sel)
            candidates.append({"target": target, "alpha": a,
                               "selectTop1Regret": round(topk_regret(pf, tr_sel), 4),
                               "selectTop5Regret": round(topk_regret(pf, tr_sel, 5), 4)})
    best = min(candidates, key=lambda c: (c["selectTop1Regret"], c["selectTop5Regret"]))
    say(f"[ridge] model family/alpha chosen on train-select: {best['target']} alpha={best['alpha']:g} "
        f"(top1 regret {best['selectTop1Regret']:.3f})")
    nrm = accumulate(tr_rows)
    wv = tp.solve_ridge(nrm, cols_primary, best["alpha"], target=best["target"])
    raw = predict(nrm, wv, np.arange(len(ds["row_meta"])))
    finite = np.isfinite(raw)
    if not bool(finite.all()):
        say(f"[ridge] WARNING {int((~finite).sum())} candidates without a score; they rank last")
    pred = raw.astype(np.float64) * ysd + ymu
    pred = np.where(finite, pred, np.inf)
    info = {"fit": "ridge, target=%s, alpha=%g" % (best["target"], best["alpha"]),
            "target": best["target"], "alpha": best["alpha"],
            "selectionCriterion": "train-select top-1 regret (report never used)",
            "sweep": candidates, "ymu": ymu, "ysd": ysd,
            "unNormalized": "pred = raw * ysd + ymu (target=rel 时 raw 是行内中心化的标准化尺度)"}
    return pred, info


# ---------------------------------------------------------------------------
# 3. K 曲线评估（与 wide_pool_eval.py --eval 的主表 + band 表逐项对齐）
# ---------------------------------------------------------------------------
def evaluate_prediction(pred: np.ndarray, ds: dict, off: np.ndarray, leaks: np.ndarray,
                        is_orig: np.ndarray, meta: np.ndarray, rounds: np.ndarray,
                        rp_rows: np.ndarray, k_orig: np.ndarray,
                        cand_type: Optional[np.ndarray] = None,
                        rng_seed: int = RNG_SEED) -> dict[str, Any]:
    """给一个候选级打分 ``pred``（漏怪单位，小 = 好），算主表 + band 表 + diag。

    RNG 消耗顺序与 wide_pool_eval.py 完全一致：先主表（行序 × K 序），再 band 循环（同一条 RNG）。
    """
    from wide_pool_eval import _kendall_tau_b

    rng = np.random.default_rng(rng_seed)
    acc = {n: {"net": [], "rand": [], "prefix": []} for n in NAMES}
    b6_list, head, tau = [], [], []
    oracle_pool: list[float] = []
    top1_hit, top1_is_orig = [], []
    orig_share = {n: [] for n in NAMES}
    top1_type: dict[str, int] = {}
    best_type: dict[str, int] = {}
    pick_rank: list[int] = []
    delta_n_orig: list[float] = []
    row_ids: list[int] = []

    for r in rp_rows:
        a, b = int(off[r]), int(off[r + 1])
        m = b - a
        lk = leaks[a:b]
        og = is_orig[a:b]
        if m < max(K_GRID) or og.sum() < 2:
            continue
        b6v = float(lk[og].min())
        b6_list.append(b6v)
        head.append(1 if b6v > 0 else 0)
        oracle_pool.append(float(np.min(lk)))
        p = pred[a:b]
        order = np.argsort(p, kind="stable")
        for n, k in zip(NAMES, K_GRID):
            sel = order[:k]
            acc[n]["net"].append(float(lk[sel].min()))
            acc[n]["prefix"].append(float(lk[:k].min()))
            rs = rng.choice(m, size=k, replace=False)
            acc[n]["rand"].append(float(lk[rs].min()))
            orig_share[n].append(float(og[sel].mean()))
        tau.append(_kendall_tau_b(np.asarray(p, dtype=np.float64), lk))
        top1_hit.append(1 if float(lk[int(order[0])]) <= float(np.min(lk)) + 1e-9 else 0)
        top1_is_orig.append(1 if og[int(order[0])] else 0)
        if cand_type is not None:
            t1 = str(cand_type[a + int(order[0])])
            top1_type[t1] = top1_type.get(t1, 0) + 1
            tb = str(cand_type[a + int(np.argmin(lk))])
            best_type[tb] = best_type.get(tb, 0) + 1
        po = np.where(og, p, np.inf)
        delta_n_orig.append(float(lk[int(np.argmin(po))] - b6v))
        chosen = int(order[0])
        pick_rank.append(1 + int((lk < lk[chosen]).sum()))
        row_ids.append(int(r))

    b6 = np.asarray(b6_list, dtype=np.float64)
    head = np.asarray(head, dtype=bool)
    orc_pool = np.asarray(oracle_pool, dtype=np.float64)
    room = (b6 - orc_pool) > 0
    n_rep = int(b6.size)

    table: dict[str, Any] = {}
    per_row: dict[str, np.ndarray] = {}
    for n, k in zip(NAMES, K_GRID):
        net = np.asarray(acc[n]["net"], dtype=np.float64)
        pre = np.asarray(acc[n]["prefix"], dtype=np.float64)
        rnd = np.asarray(acc[n]["rand"], dtype=np.float64)
        per_row[n] = net
        table[str(k)] = {
            "rows": int(net.size),
            "net": _r4(mean_(net)), "random": _r4(mean_(rnd)), "prefix": _r4(mean_(pre)),
            "deltaNet": _r4(mean_(net - b6)), "ci95Net": _boot(net - b6),
            "deltaRandom": _r4(mean_(rnd - b6)), "deltaPrefix": _r4(mean_(pre - b6)),
            "netBetter": int((net < b6).sum()), "netEqual": int((net == b6).sum()),
            "netWorse": int((net > b6).sum()),
            "prefixBetter": int((pre < b6).sum()), "prefixWorse": int((pre > b6).sum()),
            "netHeadroom": _r4(mean_(net[head] - b6[head])) if head.any() else None,
            "lossVsOracle": _r4(mean_(net - pre)),
            "originShareInTopK": _r4(mean_(np.asarray(orig_share[n]))),
            "gapClosedFrac": (_r4(mean_((b6[room] - net[room]) / (b6[room] - orc_pool[room])))
                              if room.any() else None),
            "reachesMinRate": _r4(mean_(net <= orc_pool + 1e-9)),
        }
    b6_mean = _r4(mean_(b6))
    b6_head = _r4(mean_(b6[head])) if head.any() else None

    # 按 roundBand 拆（RNG 继续消费，与 wide_pool_eval 一样）
    band_tables: dict[str, Any] = {}
    for label, lo, hi in BANDS:
        sel_rows = [r for r in rp_rows if lo <= int(rounds[r]) <= hi]
        vals = {n: {"net": [], "prefix": [], "rand": []} for n in NAMES}
        bb, orc = [], []
        for r in sel_rows:
            a, b = int(off[r]), int(off[r + 1])
            m = b - a
            lk = leaks[a:b]
            og = is_orig[a:b]
            if m < max(K_GRID) or og.sum() < 2:
                continue
            bb.append(float(lk[og].min()))
            orc.append(float(np.min(lk)))
            p = pred[a:b]
            order = np.argsort(p, kind="stable")
            for n, k in zip(NAMES, K_GRID):
                vals[n]["net"].append(float(lk[order[:k]].min()))
                vals[n]["prefix"].append(float(lk[:k].min()))
                vals[n]["rand"].append(float(lk[rng.choice(m, size=k, replace=False)].min()))
        bb_arr = np.asarray(bb, dtype=np.float64)
        if not bb_arr.size:
            band_tables[label] = None
            continue
        sub: dict[str, Any] = {"rows": int(bb_arr.size), "b6": _r4(mean_(bb_arr)),
                               "perfect": _r4(mean_(np.asarray(orc))),
                               "roomRows": int((bb_arr > np.asarray(orc)).sum())}
        for n, k in zip(NAMES, K_GRID):
            net = np.asarray(vals[n]["net"], dtype=np.float64)
            pre = np.asarray(vals[n]["prefix"], dtype=np.float64)
            rnd = np.asarray(vals[n]["rand"], dtype=np.float64)
            sub[str(k)] = {"net": _r4(mean_(net)), "prefix": _r4(mean_(pre)),
                           "random": _r4(mean_(rnd)),
                           "netBetter": int((net < bb_arr).sum()),
                           "netWorse": int((net > bb_arr).sum()),
                           "deltaNet": _r4(mean_(net - bb_arr)),
                           "ci95Net": _boot(net - bb_arr)}
        band_tables[label] = sub

    tau_arr = np.asarray(tau, dtype=np.float64)
    diag: dict[str, Any] = {
        "reportRows": n_rep,
        "rowsWithHeadroom": int(head.sum()),
        "b6": b6_mean, "b6Headroom": b6_head,
        "kendallTauMean": _r4(float(np.nanmean(tau_arr))) if np.isfinite(tau_arr).any() else None,
        "kendallTauRows": int(np.isfinite(tau_arr).sum()),
        "top1TrueBestRate": _r4(mean_(np.asarray(top1_hit))),
        "top1IsOriginShare": _r4(mean_(np.asarray(top1_is_orig))),
        "muLeaksOrigin": _r4(leaks[np.isin(ds["row_of"], rp_rows) & is_orig].mean()),
        "muLeaksMutant": _r4(leaks[np.isin(ds["row_of"], rp_rows) & ~is_orig].mean()),
        "deltaN": _r4(table["1"]["net"] - b6_mean),
        "deltaNOriginals": _r4(mean_(np.asarray(delta_n_orig))),
        "poolMeanLeaks": _r4(leaks[np.isin(ds["row_of"], rp_rows)].mean()),
        "perfectScreener": _r4(mean_(orc_pool)),
        "rowsWithRoom": int(room.sum()),
        "pickRankMedian": int(np.median(pick_rank)) if pick_rank else None,
        "pickRankMean": _r4(mean_(np.asarray(pick_rank, dtype=np.float64))) if pick_rank else None,
        "pickIsMinRate": _r4(mean_(np.asarray(top1_hit))),
    }
    if cand_type is not None:
        diag["top1TypeVsTrueBestType"] = {
            "modelTop1": dict(sorted(top1_type.items(), key=lambda kv: -kv[1])),
            "trueBest": dict(sorted(best_type.items(), key=lambda kv: -kv[1])),
        }

    b6_sims = float(np.mean(k_orig[rp_rows]))
    k_eq = (b6_sims * COST_BATTLE_MS - COST_SCREEN_MS) / COST_BATTLE_MS
    budget = {
        "b6Sims": _r4(b6_sims), "b6Ms": _r4(b6_sims * COST_BATTLE_MS),
        "screenMs": COST_SCREEN_MS, "battleMs": COST_BATTLE_MS,
        "kAtEqualBudget": _r4(k_eq),
        "perK": {str(k): round(COST_SCREEN_MS + k * COST_BATTLE_MS, 1)
                 for k in sorted(set(K_GRID) | {6, 7})},
    }
    return {"b6": b6_mean, "table": table, "bands": band_tables, "diag": diag,
            "budget": budget, "_per_row_net": per_row, "_b6": b6, "_row_ids": row_ids}


def mean_(v: Any) -> float:
    a = np.asarray(v, dtype=np.float64)
    return float(a.mean()) if a.size else float("nan")


# ---------------------------------------------------------------------------
# 4. 上下文诊断：orig-only（训练时的行布局）vs 48 上下文里的 originals
# ---------------------------------------------------------------------------
def build_orig_only_context(st: Any, objs: list[dict], meta: np.ndarray):
    """把每行裁回只剩 originals 重新抽特征 —— **战场/棋盘格沿用全池识别的 stage**。

    为什么不能直接对裁回后的行再调一遍 ``identify_match``：宽池只收了 R5–R13 的行，
    originals 的落点并集覆盖不满整张图的 deployable 集，``identify_match`` 会退化成
    「多余的格最少」的近似图（实测 192 场里只有 58 场 exact、134 场 inexact，会把很多
    cell/cov 特征算错）。训练时的 teacher 数据含 R1–R15 全部行，stage 是 exact 的。
    所以这里用全池数据（48 候选，192/192 exact）已经确定的 ``meta[:, 5]`` stage，
    ``match_pieces`` 仍按同 matchSeed 的所有行取并集，然后对每个 original 候选
    ``tabular_probe.build_features``。自检：对行 (1265, 5, seat0) 与 teacher 文件逐列比对
    前 295 维 maxabs = 0。返回 ``(X2, off2, leaks2, complete2)``，行序与全池完全一致。
    """
    import tabular_probe as tp

    Xs: list[np.ndarray] = []
    leaks2: list[float] = []
    complete2: list[bool] = []
    i, n = 0, len(objs)
    while i < n:
        j = i
        seed = objs[i]["matchSeed"]
        while j < n and objs[j]["matchSeed"] == seed:
            j += 1
        match_pieces: dict = {}
        for o in objs[i:j]:
            for key in ("board", "hand", "temp"):
                for el in (o["state"].get(key) or []):
                    if isinstance(el, dict) and isinstance(el.get("uid"), int):
                        p = st.pieces.get(el.get("id"))
                        if p is not None:
                            match_pieces[el["uid"]] = p
        for k in range(i, j):
            o = objs[k]
            sid = tp.ABYSS_STAGES[int(meta[k, 5])]
            boss = bool(meta[k, 2])
            geom = st.field_geom(sid, "bossL" if boss else "normal")
            o2 = {"state": o["state"], "round": o["round"], "rule": o.get("rule"),
                  "bossRound": o.get("bossRound"), "hiddenRound": o.get("hiddenRound"),
                  "candidates": [c for c in o["candidates"] if c.get("origin")]}
            Xr, sz = tp.build_features(st, o2, geom, match_pieces)
            if k == i:
                # 只有一行给 sizes，避免覆盖（列布局对全池恒定）
                pass
            Xs.append(Xr)
            for c in o2["candidates"]:
                leaks2.append(float(c["leaks"]))
                complete2.append(bool(c.get("complete")))
        i = j
    X2 = np.concatenate(Xs, axis=0)[:, :295].astype(np.float32)
    counts = [int(np.sum(np.asarray([bool(c.get("origin")) for c in o["candidates"]])))
              for o in objs]
    off2 = np.zeros(n + 1, dtype=np.int64)
    np.cumsum(counts, out=off2[1:])
    return X2, off2, np.asarray(leaks2, dtype=np.float64), np.asarray(complete2, dtype=bool)


def read_teacher_rankable_orig(objs: list[dict], meta: np.ndarray, off: np.ndarray,
                               off2: np.ndarray, rp_rows: np.ndarray, cut: int, is_orig: np.ndarray):
    """读取 teacher 原记录里每一行 originals 的 ``complete/truncated``，构造 rankable 掩码。

    ``train_listwise.pair_loss`` 只在**两个候选都被引擎排过序**（``rankable = truncated != stop``）
    的候选对上算，所以 teacher 里被早停的 originals **从未进入 pairwise 训练**。宽池把每个
    original 都重跑到了结束（``complete=true``, ``truncated=null``），所以宽池 report 行的
    originals 里约 40 % 在 teacher 里是 ``stop``（实测 1,967/4,945 = 39.8 %）——这些候选在
    teacher 的训练里从未进入 pairwise 对。返回 (full_mask, orig_mask, stats)，两个掩码
    分别对齐全池候选顺序与 orig-only 候选顺序。只读 teacher 文件，不写不改。
    """
    import wide_pool_eval as wpe

    teacher: dict[tuple, dict] = {}
    for t in wpe.iter_jsonl(wpe.TEACHER_PART):
        sd = int(t.get("matchSeed") or 0)
        if sd < cut:
            continue
        teacher[(sd, int(t.get("round") or 0), int(t.get("seat") or 0))] = t
    full_mask = np.zeros(int(off[-1]), dtype=bool)
    orig_mask = np.zeros(int(off2[-1]), dtype=bool)
    stats = {"reportRows": 0, "origCandidates": 0, "teacherRankable": 0,
             "teacherStop": 0, "leaksEqualOnRankable": 0, "leaksGeOnStop": 0,
             "missingRows": 0}
    for r in rp_rows:
        o = objs[r]
        key = (int(o["matchSeed"]), int(o["round"]), int(o["seat"]))
        t = teacher.get(key)
        if t is None:
            stats["missingRows"] += 1
            continue
        tc = t.get("candidates") or []
        a, b = int(off[r]), int(off[r + 1])
        a2 = int(off2[r])
        k = 0
        for j in range(a, b):
            if not is_orig[j]:
                continue
            c = o["candidates"][j - a]
            ct = tc[k]
            rk = ct.get("truncated") != "stop"
            full_mask[j] = rk
            orig_mask[a2 + k] = rk
            stats["origCandidates"] += 1
            stats["teacherRankable" if rk else "teacherStop"] += 1
            if rk:
                if int(c["leaks"]) == int(ct.get("leaks") or 0):
                    stats["leaksEqualOnRankable"] += 1
            elif int(c["leaks"]) >= int(ct.get("leaks") or 0):
                stats["leaksGeOnStop"] += 1
            k += 1
        if k != len(tc):
            raise SystemExit(f"[teacher] row {key} originals {k} vs teacher candidates {len(tc)}")
        stats["reportRows"] += 1
    return full_mask, orig_mask, stats


def subset_metrics(pred: np.ndarray, off: np.ndarray, leaks: np.ndarray, rows: np.ndarray,
                   cand_mask: Optional[np.ndarray] = None) -> dict[str, Any]:
    """在 ``cand_mask`` 指定的候选子集里算 top-1 / τ / Δ(rank)；mask=None 表示全部候选。"""
    from wide_pool_eval import _kendall_tau_b

    pick_leaks, best_leaks, taus, top1_hit, n_cands = [], [], [], [], []
    for r in rows:
        a, b = int(off[r]), int(off[r + 1])
        lk = leaks[a:b]
        p = pred[a:b]
        m = np.ones(b - a, dtype=bool) if cand_mask is None else cand_mask[a:b]
        if int(m.sum()) < 1:
            continue
        n_cands.append(int(m.sum()))
        pm = np.where(m, p, np.inf)
        pick = int(np.argmin(pm))
        best = float(lk[m].min())
        pick_leaks.append(float(lk[pick]))
        best_leaks.append(best)
        top1_hit.append(1.0 if float(lk[pick]) <= best + 1e-9 else 0.0)
        po, lo = p[m], lk[m]
        if po.size >= 2 and len(np.unique(lo)) > 1:
            t = _kendall_tau_b(np.asarray(po, dtype=np.float64), lo)
            if not math.isnan(t):
                taus.append(t)
    pick_leaks = np.asarray(pick_leaks, dtype=np.float64)
    best_leaks = np.asarray(best_leaks, dtype=np.float64)
    return {
        "rows": int(pick_leaks.size),
        "avgCandidatesPerRow": _r4(mean_(np.asarray(n_cands, dtype=np.float64))),
        "top1MinLeaks": _r4(mean_(np.asarray(top1_hit))),
        "tauMean": _r4(mean_(np.asarray(taus))) if taus else None,
        "tauRows": int(len(taus)),
        "bestMeanLeaks": _r4(mean_(best_leaks)),
        "pickLeaks": _r4(mean_(pick_leaks)),
        "deltaRank": _r4(mean_(pick_leaks - best_leaks)),
        "ci95DeltaRank": _boot(pick_leaks - best_leaks),
    }


def context_metrics(pred: np.ndarray, off: np.ndarray, leaks: np.ndarray, rounds: np.ndarray,
                    rows: np.ndarray) -> dict[str, Any]:
    """单个上下文里的全部候选：top-1 / τ / Δ(rank)（全部候选都是 rankable）。"""
    return subset_metrics(pred, off, leaks, rows, None)


def full_pool_originals_metrics(pred: np.ndarray, off: np.ndarray, leaks: np.ndarray,
                                is_orig: np.ndarray, rows: np.ndarray) -> dict[str, Any]:
    """48 上下文的打分，但只在 originals 里挑（与 orig-only 上下文同一批候选）。"""
    return subset_metrics(pred, off, leaks, rows, is_orig)



# ---------------------------------------------------------------------------
# 4b. 分布内适配：在宽池 train 半上训练 pairwise（report 半绝不参与）
# ---------------------------------------------------------------------------
def prepare_pair_train_ds(ds: dict, X_base: np.ndarray, off: np.ndarray, tr_rows: np.ndarray,
                          complete: np.ndarray, ck: Optional[dict] = None,
                          y_stats_from: Optional[np.ndarray] = None):
    """构造 ``train_listwise.train_one`` 需要的 ds（295 维、pairwise、全 rankable）。

    * 若不传 ``ck``：特征标准化统计量在宽池 train 半的候选上重算（与训练侧口径一致）；
      若传 ``ck``：沿用该权重的 ``feat_mean/feat_std``（fine-tune 交付权重时用）。
    * 目标标准化 ``y_mean/y_scale`` 用 ``y_stats_from``（默认 = tr_rows）的完整候选；pairwise
      损失对输出的正仿射缩放不变，所以这不影响排序，只影响输出刻度。
    * 权重：宽池全部 ``complete=true``、无 stop/cap ⇒ 所有候选都是 rankable，pair 损失用全部
      候选对（与 teacher 训练不同：teacher 里 stop originals 不参与 pairwise）。
    """
    import train_listwise as tl

    tr_cand = np.zeros(X_base.shape[0], dtype=bool)
    for r in tr_rows:
        tr_cand[off[r]:off[r + 1]] = True
    if ck is None:
        fmu, fsd = tl._standardize_cols(X_base[tr_cand])
        fmu = np.asarray(fmu, dtype=np.float32)
        fsd = np.asarray(fsd, dtype=np.float32)
    else:
        fmu = np.asarray(ck["feat_mean"], dtype=np.float32)[:295]
        fsd = np.asarray(ck["feat_std"], dtype=np.float32)[:295]
        fsd = np.where(np.abs(fsd) < 1e-12, np.float32(1.0), fsd)
    Xs = ((X_base - fmu) / fsd).astype(np.float32)
    ref_rows = tr_rows if y_stats_from is None else y_stats_from
    ref_cand = np.zeros(X_base.shape[0], dtype=bool)
    for r in ref_rows:
        ref_cand[off[r]:off[r + 1]] = True
    ok = complete & ref_cand
    y_mean = float(ds["leaks"][ok].mean())
    y_scale = float(ds["leaks"][ok].std()) or 1.0
    y_std = ((ds["leaks"].astype(np.float64) - y_mean) / y_scale).astype(np.float32)
    n = X_base.shape[0]
    ds_cfg = dict(ds)
    ds_cfg.update({"Xs": Xs, "off": off, "y_mean": y_mean, "y_scale": y_scale, "y_std": y_std,
                   "rows_train": tr_rows, "rows_val": tr_rows,
                   "trunc": np.zeros(n, dtype=np.int64), "rankable": ~ds["stop"],
                   "complete": ds["complete"],
                   "winner": np.full(len(ds["row_meta"]), -1, dtype=np.int64)})
    pseudo_ck = {"n_cols": 295, "feat_mean": [float(v) for v in fmu],
                 "feat_std": [float(v) for v in fsd], "y_mean": y_mean, "y_scale": y_scale}
    return ds_cfg, pseudo_ck


def train_pair_scratch(ds_cfg: dict, rows_train: np.ndarray, steps: int, device: Any,
                       lr: float = 2e-3):
    """随机初始化，用与 ``listwise-pair.pt`` 相同的架构/目标/优化器在宽池 train 半训练。

    ``train_one`` 的 ``args.epochs`` 在这里就是「优化步数」：宽池 train 半只有 740 行，
    batch=512 行时每 epoch 正好 1 个 batch（drop_last），所以 steps = optimizer steps。
    学习率调度（cosine 到 0.1·lr）与原始配置一致。
    """
    import types
    import train_listwise as tl

    cfg = {"tag": "pair-wide-retrained", "obj": "pair", "rel2": False, "rng": 0, "seed": 0}
    args = types.SimpleNamespace(seed=0, hidden=256, depth=2, dropout=0.1, lr=lr, wd=1e-4,
                                 batch_rows=512, epochs=int(steps), grad_clip=1.0,
                                 w_pair=0.35, w_list=1.0, lam=0.5)
    d = dict(ds_cfg)
    d["rows_train"] = rows_train
    model, hist = tl.train_one(cfg, d, args, device, np.arange(295), verbose=False)
    model.eval()
    return model, {"steps": int(steps), "lr": lr, "batchRows": 512, "lastTrainStats": hist[-1]}


def finetune_pair(ck_init: dict, ds_cfg: dict, rows_train: np.ndarray, steps: int, device: Any,
                  lr: float = 5e-4):
    """从交付的 ``listwise-pair.pt`` 初始化，在宽池 train 半上继续用 pairwise 损失训练。

    沿用交付权重的 feat_mean/feat_std（训练后保存的 ck 也沿用同一套；y_mean/y_scale 用宽池
    train 半重新算 —— pairwise 只关心差值的符号，输出刻度不影响排序）。
    """
    import train_listwise as tl

    torch_ = __import__("torch")
    torch_.manual_seed(0)
    np.random.seed(0)
    model = tl.MultiHeadScorer(295, hidden=256, depth=2, dropout=0.1, with_u=False, with_q=False)
    model.load_state_dict(ck_init["state_dict"])
    model.to(device)
    opt = torch_.optim.AdamW(model.parameters(), lr=lr, weight_decay=1e-4)
    sched = torch_.optim.lr_scheduler.CosineAnnealingLR(opt, T_max=max(int(steps), 1),
                                                        eta_min=lr * 0.1)
    cfg = {"tag": "pair-wide-finetuned", "obj": "pair", "rel2": False, "rng": 0, "seed": 0}
    args = __import__("types").SimpleNamespace(seed=0, w_pair=0.35, w_list=1.0, lam=0.5,
                                               batch_rows=512)
    d = dict(ds_cfg)
    d["rows_train"] = rows_train
    drop_last = (len(rows_train) // 512) > 0
    model.train()
    last = {}
    for epoch in range(int(steps)):
        for brows in tl.row_batches(rows_train, 512, True, seed=epoch, drop_last=drop_last):
            batch = tl._to_device(tl.collate(brows, d), device)
            opt.zero_grad(set_to_none=True)
            out = model(batch["x"])
            loss, stats = tl.objective(out, batch, cfg, args, d["y_scale"])
            loss.backward()
            torch_.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            sched.step()
            last = stats
    model.eval()
    return model, {"steps": int(steps), "lr": lr, "batchRows": 512, "lastTrainStats": last}


def _val_metrics(pred: np.ndarray, off: np.ndarray, leaks: np.ndarray, rows: np.ndarray) -> dict:
    """train-select 上的选择指标（与 ridge 选 alpha 一样用 top-1 遗憾 = deltaRank）。"""
    pick_leaks, best_leaks, taus = [], [], []
    from wide_pool_eval import _kendall_tau_b
    for r in rows:
        a, b = int(off[r]), int(off[r + 1])
        lk = leaks[a:b]
        p = pred[a:b]
        pick = int(np.argmin(p))
        pick_leaks.append(float(lk[pick]))
        best_leaks.append(float(lk.min()))
        if len(np.unique(lk)) > 1:
            t = _kendall_tau_b(np.asarray(p, dtype=np.float64), lk)
            if not math.isnan(t):
                taus.append(t)
    pick_leaks = np.asarray(pick_leaks, dtype=np.float64)
    best_leaks = np.asarray(best_leaks, dtype=np.float64)
    return {"rows": int(pick_leaks.size),
            "top1Regret": _r4(mean_(pick_leaks - best_leaks)),
            "top1Hit": _r4(mean_((pick_leaks <= best_leaks + 1e-9).astype(np.float64))),
            "tauMean": _r4(mean_(np.asarray(taus))) if taus else None}


# ---------------------------------------------------------------------------
# 5. 报告打印
# ---------------------------------------------------------------------------
def print_curve(title: str, r: dict) -> None:
    say("")
    say(f"## {title}")
    say(f"B6 = {r['b6']:.4f} 漏怪（{r['diag']['reportRows']} 行，{r['diag']['rowsWithRoom']} 行有空间）。")
    say("| K | 模型 top-K | Δ vs B6 | CI95 Δ | better/equal/worse | 随机 K | Δ 随机 | 前缀 best-of-K | Δ 前缀 | 模型−前缀 | 原始占比 | 吃掉的空间 |")
    say("|---|---|---|---|---|---|---|---|---|---|---|---|")
    for k in K_GRID:
        t = r["table"][str(k)]
        ci = t["ci95Net"] or [None, None]
        say(f"| {k} | {t['net']:.3f} | {t['deltaNet']:+.3f} | [{ci[0]:+.3f}, {ci[1]:+.3f}] | "
            f"{t['netBetter']}/{t['netEqual']}/{t['netWorse']} | {t['random']:.3f} | "
            f"{t['deltaRandom']:+.3f} | {t['prefix']:.3f} | {t['deltaPrefix']:+.3f} | "
            f"{t['lossVsOracle']:+.3f} | {100 * t['originShareInTopK']:.0f} % | "
            f"{t['gapClosedFrac']:+.3f} |")


def print_band_table(title: str, r: dict) -> None:
    say("")
    say(f"### {title}（roundBand）")
    say("| 区间 | 行 | B6 | 完美筛选 | " + " | ".join(f"K={k} 模型 (Δ)" for k in K_GRID) + " |")
    say("|---|---|---|---|" + "---|" * len(K_GRID))
    for label, _lo, _hi in BANDS:
        s = r["bands"].get(label)
        if not s:
            say(f"| {label} | 0 | n/a | n/a | " + " | ".join("n/a" for _ in K_GRID) + " |")
            continue
        cells = [f"{s[str(k)]['net']:.3f} ({s[str(k)]['deltaNet']:+.3f})" for k in K_GRID]
        say(f"| {label} | {s['rows']} | {s['b6']:.3f} | {s['perfect']:.3f} | " + " | ".join(cells) + " |")
    say("| 区间 | 行 | 前缀 best-of-K | " + " | ".join(f"K={k}" for k in K_GRID) + " |")
    say("|---|---|---|" + "---|" * len(K_GRID))
    for label, _lo, _hi in BANDS:
        s = r["bands"].get(label)
        if not s:
            say(f"| {label} | 0 | n/a | " + " | ".join("n/a" for _ in K_GRID) + " |")
            continue
        say(f"| {label} | {s['rows']} | 前缀 | " +
            " | ".join(f"{s[str(k)]['prefix']:.3f}" for k in K_GRID) + " |")


def print_diag(title: str, d: dict) -> None:
    say("")
    say(f"### {title} 排序质量")
    say("| 量 | 值 |")
    say("|---|---|")
    say(f"| Kendall τ（48 候选行内） | {d['kendallTauMean']:+.4f}（{d['kendallTauRows']} 行） |")
    say(f"| top-1 命中池子最优 | {100 * d['top1TrueBestRate']:.1f} % |")
    say(f"| top-1 是 bot 自己的候选 | {100 * d['top1IsOriginShare']:.1f} % |")
    say(f"| top-1 的相对名次（中位 / 均值） | {d['pickRankMedian']} / {d['pickRankMean']:.2f} |")
    say(f"| ΔN（只在 bot 自己的候选里挑，top-1 − B6） | {d['deltaNOriginals']:+.3f} |")
    say(f"| 模型 top-1 命中池子最优的比例 | {100 * d['pickIsMinRate']:.1f} % |")


# ---------------------------------------------------------------------------
# 6. 主流程
# ---------------------------------------------------------------------------


def run(args) -> int:
    import torch
    import tabular_probe as tp
    import train_listwise as tl

    os.makedirs(args.out, exist_ok=True)
    say(f"[env] python {sys.version.split()[0]} · torch {torch.__version__} · "
        f"cuda_available={torch.cuda.is_available()}"
        + (f" · {torch.cuda.get_device_name(0)}" if torch.cuda.is_available() else ""))
    say(f"[pool] {POOL} · sha256 {sha256_file(POOL)[:16]}… · {os.path.getsize(POOL)} bytes")
    manifest = json.load(open(MANIFEST, encoding="utf-8")) if os.path.exists(MANIFEST) else {}
    prev = json.load(open(PREV_EVAL, encoding="utf-8")) if os.path.exists(PREV_EVAL) else None
    prev_split = (prev or {}).get("split") or {}

    st = tp.Static()
    say(f"[static] {len(st.pieces)} 棋子 · {st.n_prof - 1} 职业 · {st.n_bond} 盟约 · {len(tp.ABYSS_STAGES)} 张图")
    ds, off, gcols, n_base, X_base, feat_secs = build_wide_dataset(st)
    leaks = ds["leaks"].astype(np.float64)
    complete = ds["complete"]
    cap = ds["cap"]
    row_of = ds["row_of"].astype(np.int64)
    meta = ds["row_meta"]
    n_rows = len(meta)
    side = read_side_info(ds, off)
    seeds, rounds, k_orig, is_orig, cand_type = (
        side["seeds"], side["rounds"], side["k_orig"], side["is_orig"], side["cand_type"])
    say(f"[features] {n_rows} rows · {X_base.shape[0]} candidates · base D={n_base} · "
        f"{feat_secs:.1f}s ({1000 * feat_secs / n_rows:.2f} ms/row) · "
        f"truncated cap={int(cap.sum())} stop={int(ds['stop'].sum())}")

    uniq = np.unique(seeds)
    cut = int(uniq[len(uniq) // 2])
    tr_rows = np.nonzero(seeds < cut)[0]
    rp_rows = np.nonzero(seeds >= cut)[0]
    tr_fit = tr_rows[np.asarray([(tp.splitmix64(int(seeds[r])) >> 63) & 1 for r in tr_rows]) == 0]
    tr_sel = tr_rows[np.asarray([(tp.splitmix64(int(seeds[r])) >> 63) & 1 for r in tr_rows]) == 1]
    say(f"[split] train rows={len(tr_rows)} (fit {len(tr_fit)} / select {len(tr_sel)}) · "
        f"report rows={len(rp_rows)} · matchSeed cut {cut}")
    if prev_split:
        assert cut == int(prev_split["cut"]) and len(rp_rows) == int(prev_split["reportRows"]), \
            "split differs from wide_pool_eval.py --eval"
        assert len(tr_fit) == int(prev_split["fitRows"]) and len(tr_sel) == int(prev_split["selectRows"])

    device = torch.device("cuda" if (args.device == "auto" and torch.cuda.is_available())
                          else (args.device if args.device in ("cpu", "cuda") else "cpu"))
    if device.type == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True

    # ---- ridge（修正版） ----
    ridge_pred, ridge_info = fit_ridge(ds, X_base, off, gcols, row_of, leaks, complete, cap,
                                       tr_rows, tr_fit, tr_sel)
    ridge_eval = evaluate_prediction(ridge_pred, ds, off, leaks, is_orig, meta, rounds,
                                     rp_rows, k_orig, cand_type)
    say(f"[ridge] report B6={ridge_eval['b6']:.4f} · ΔK5={ridge_eval['table']['5']['deltaNet']:+.4f} "
        f"· ΔK6={ridge_eval['table']['6']['deltaNet']:+.4f} · τ={ridge_eval['diag']['kendallTauMean']:+.4f}")

    # ---- pair（交付权重，只读） ----
    ck_pair, model_pair = load_pair(args.pair_ckpt)
    pair_pred, pair_ms = score_pair(ck_pair, model_pair, X_base, device)
    pair_eval = evaluate_prediction(pair_pred, ds, off, leaks, is_orig, meta, rounds,
                                    rp_rows, k_orig, cand_type)
    pair_sha = sha256_file(args.pair_ckpt)
    say(f"[pair] {os.path.basename(args.pair_ckpt)} · sha256 {pair_sha[:16]}… · cfg={ck_pair['cfg']} · "
        f"n_cols={ck_pair['n_cols']} · score {pair_ms:.1f} ms / {n_rows} rows")
    say(f"[pair] report B6={pair_eval['b6']:.4f} · ΔK5={pair_eval['table']['5']['deltaNet']:+.4f} "
        f"· ΔK6={pair_eval['table']['6']['deltaNet']:+.4f} · τ={pair_eval['diag']['kendallTauMean']:+.4f}")

    # ---- pair-rel2（第二个交付权重，仅作参照） ----
    pair_rel2_eval = None
    pair_rel2_meta = None
    rel2_pred = None
    if not args.skip_extra and os.path.exists(PAIR_REL2_CKPT):
        t0 = time.perf_counter()
        rel2, rel2_meta = tl.build_rel2(X_base, off, ds["sizes"], ds["piece"], verbose=False)
        X460 = np.concatenate([X_base, rel2], axis=1).astype(np.float32)
        ck_rel2, model_rel2 = load_pair(PAIR_REL2_CKPT)
        if int(ck_rel2["n_cols"]) != X460.shape[1]:
            raise SystemExit(f"[pair-rel2] n_cols={ck_rel2['n_cols']} vs X={X460.shape[1]}")
        rel2_pred, rel2_ms = score_pair(ck_rel2, model_rel2, X460, device)
        pair_rel2_eval = evaluate_prediction(rel2_pred, ds, off, leaks, is_orig, meta, rounds,
                                             rp_rows, k_orig, cand_type)
        pair_rel2_meta = {"path": PAIR_REL2_CKPT, "sha256": sha256_file(PAIR_REL2_CKPT),
                          "cfg": ck_rel2["cfg"], "n_cols": int(ck_rel2["n_cols"]),
                          "buildSecs": round(time.perf_counter() - t0, 1),
                          "scoreMsAllRows": round(rel2_ms, 2), "rel2Meta": rel2_meta}
        say(f"[pair-rel2] report B6={pair_rel2_eval['b6']:.4f} · "
            f"ΔK5={pair_rel2_eval['table']['5']['deltaNet']:+.4f} · "
            f"ΔK6={pair_rel2_eval['table']['6']['deltaNet']:+.4f} · "
            f"τ={pair_rel2_eval['diag']['kendallTauMean']:+.4f}")

    # ---- 与上一轮 ridge 的保真核对 ----
    fidelity = {"ridgeVsPrevious": {}, "previousExpected": {}}
    max_diff = 0.0
    if prev:
        pt = prev["report"]["table"]
        for k in K_GRID:
            a, b = ridge_eval["table"][str(k)], pt[str(k)]
            fields = ("net", "deltaNet", "random", "prefix", "deltaRandom", "deltaPrefix",
                      "originShareInTopK", "lossVsOracle")
            d = {f: round(float(a[f]) - float(b[f]), 6) for f in fields
                 if a[f] is not None and b[f] is not None}
            fidelity["ridgeVsPrevious"][str(k)] = d
            max_diff = max(max_diff, max(abs(v) for v in d.values()))
            if a["ci95Net"] and b.get("ci95Net"):
                dc = max(abs(a["ci95Net"][0] - b["ci95Net"][0]),
                         abs(a["ci95Net"][1] - b["ci95Net"][1]))
                fidelity["ridgeVsPrevious"][str(k)]["ci95MaxAbsDiff"] = round(dc, 6)
                max_diff = max(max_diff, dc)
        fidelity["maxAbsDiffVsPrevious"] = round(max_diff, 6)
        for k in K_GRID:
            fidelity["previousExpected"][str(k)] = {
                "notedDelta": PREV_EXPECTED_DELTA.get(k),
                "ridgeDelta": ridge_eval["table"][str(k)]["deltaNet"]}
    say(f"[fidelity] corrected ridge vs previous eval.json: max |diff| = {max_diff:.6g}")

    # ---- 4b. 分布内适配：宽池 train 半上重训 / 微调 pairwise（report 半不参与任何选择） ----
    pair_retrained_eval = None
    pair_finetuned_eval = None
    retrained_pred = None
    finetuned_pred = None
    adapt: dict[str, Any] = {"enabled": False}
    if not args.skip_adapt:
        say("[adapt] training pairwise in-distribution on wide-pool train half "
            "(report half never used for selection) …")
        ds_cfg_wide, ck_std = prepare_pair_train_ds(ds, X_base, off, tr_rows, complete, None)
        # (a) from-scratch, same architecture/objective/optimizer/batch; steps chosen on train-select
        grid_scratch = [1, 2, 3, 4, 5, 6, 8, 10, 12, 15, 20, 25, 30, 40]
        sweep_scratch = []
        for stp in grid_scratch:
            model, _info = train_pair_scratch(ds_cfg_wide, tr_fit, stp, device)
            pred_tmp, _ = score_pair(ck_std, model, X_base, torch.device("cpu"))
            vm = _val_metrics(pred_tmp, off, leaks, tr_sel)
            sweep_scratch.append({"steps": stp, **vm})
            say(f"[adapt scratch] steps={stp:3d} · train-select top1Regret={vm['top1Regret']:.3f} "
                f"top1Hit={vm['top1Hit']:.3f} tau={vm['tauMean']:+.4f}")
            del model, pred_tmp
        best_s = min(sweep_scratch, key=lambda e: (e["top1Regret"], -(e["tauMean"] or -9.0), e["steps"]))
        sel_s = int(best_s["steps"])
        say(f"[adapt scratch] selected steps={sel_s} (min train-select top-1 regret = {best_s['top1Regret']:.3f})")
        model_scratch, info_scratch = train_pair_scratch(ds_cfg_wide, tr_rows, sel_s, device)
        retrained_pred, retrained_ms = score_pair(ck_std, model_scratch, X_base, torch.device("cpu"))
        pair_retrained_eval = evaluate_prediction(retrained_pred, ds, off, leaks, is_orig, meta,
                                                   rounds, rp_rows, k_orig, cand_type)
        scratch_path = os.path.join(args.out, "pair-wide-retrained.pt")
        torch.save({"state_dict": model_scratch.state_dict(),
                    "cfg": {"tag": "pair-wide-retrained", "obj": "pair", "rel2": False, "rng": 0, "seed": 0},
                    "n_cols": 295, "hidden": 256, "depth": 2, "dropout": 0.1,
                    "feat_mean": ck_std["feat_mean"], "feat_std": ck_std["feat_std"],
                    "y_mean": ck_std["y_mean"], "y_scale": ck_std["y_scale"],
                    "training": {"rows": int(len(tr_rows)), "steps": sel_s, "batchRows": 512,
                                 "lr": 2e-3, "selectedOn": "train-select top-1 regret"}},
                   scratch_path)
        say(f"[adapt scratch] report ΔK5={pair_retrained_eval['table']['5']['deltaNet']:+.4f} "
            f"ΔK6={pair_retrained_eval['table']['6']['deltaNet']:+.4f} "
            f"τ={pair_retrained_eval['diag']['kendallTauMean']:+.4f}")

        # (b) fine-tune the delivered pair weights on wide-pool train half, original feat stats
        ds_cfg_ft, ck_ft = prepare_pair_train_ds(ds, X_base, off, tr_rows, complete, ck_pair)
        grid_ft = [1, 2, 3, 5, 8, 12, 20, 30, 50, 80, 120, 200]
        sweep_ft = []
        for stp in grid_ft:
            model, _info = finetune_pair(ck_pair, ds_cfg_ft, tr_fit, stp, device, lr=args.finetune_lr)
            pred_tmp, _ = score_pair(ck_ft, model, X_base, torch.device("cpu"))
            vm = _val_metrics(pred_tmp, off, leaks, tr_sel)
            sweep_ft.append({"steps": stp, **vm})
            say(f"[adapt finetune] steps={stp:3d} · train-select top1Regret={vm['top1Regret']:.3f} "
                f"top1Hit={vm['top1Hit']:.3f} tau={vm['tauMean']:+.4f}")
            del model, pred_tmp
        best_f = min(sweep_ft, key=lambda e: (e["top1Regret"], -(e["tauMean"] or -9.0), e["steps"]))
        sel_f = int(best_f["steps"])
        say(f"[adapt finetune] selected steps={sel_f} (min train-select top-1 regret = {best_f['top1Regret']:.3f})")
        model_ft, info_ft = finetune_pair(ck_pair, ds_cfg_ft, tr_rows, sel_f, device, lr=args.finetune_lr)
        finetuned_pred, finetuned_ms = score_pair(ck_ft, model_ft, X_base, torch.device("cpu"))
        pair_finetuned_eval = evaluate_prediction(finetuned_pred, ds, off, leaks, is_orig, meta,
                                                   rounds, rp_rows, k_orig, cand_type)
        ft_path = os.path.join(args.out, "pair-wide-finetuned.pt")
        torch.save({"state_dict": model_ft.state_dict(),
                    "cfg": {"tag": "pair-wide-finetuned", "obj": "pair", "rel2": False, "rng": 0, "seed": 0},
                    "n_cols": 295, "hidden": 256, "depth": 2, "dropout": 0.1,
                    "feat_mean": ck_ft["feat_mean"], "feat_std": ck_ft["feat_std"],
                    "y_mean": ck_ft["y_mean"], "y_scale": ck_ft["y_scale"],
                    "training": {"rows": int(len(tr_rows)), "steps": sel_f, "batchRows": 512,
                                 "lr": float(args.finetune_lr), "init": args.pair_ckpt,
                                 "selectedOn": "train-select top-1 regret"}},
                   ft_path)
        say(f"[adapt finetune] report ΔK5={pair_finetuned_eval['table']['5']['deltaNet']:+.4f} "
            f"ΔK6={pair_finetuned_eval['table']['6']['deltaNet']:+.4f} "
            f"τ={pair_finetuned_eval['diag']['kendallTauMean']:+.4f}")
        adapt = {
            "enabled": True,
            "selectionCriterion": "train-select top-1 regret (mean of picked leaks − row min, 351 rows; "
                                  "same criterion wide_pool_eval uses to pick ridge alpha); report never used",
            "scratch": {"description": "random init, same architecture/objective/optimizer/batch as listwise-pair.pt; "
                                        "steps = epochs because 740 rows / batch 512 = 1 batch per epoch",
                        "sweep": sweep_scratch, "selectedSteps": sel_s,
                        "finalTrain": info_scratch, "weights": scratch_path,
                        "sha256": sha256_file(scratch_path), "scoreMsAllRows": round(retrained_ms, 2),
                        "featStats": "recomputed on wide-pool train candidates",
                        "trainRows": int(len(tr_rows))},
            "finetune": {"description": "init from delivered listwise-pair.pt, AdamW lr=%g cosine, "
                                        "original feat_mean/feat_std" % args.finetune_lr,
                         "sweep": sweep_ft, "selectedSteps": sel_f,
                         "finalTrain": info_ft, "weights": ft_path,
                         "sha256": sha256_file(ft_path), "scoreMsAllRows": round(finetuned_ms, 2),
                         "featStats": "delivered listwise-pair.pt feat_mean/feat_std",
                         "trainRows": int(len(tr_rows))},
        }

    # ---- 与 ridge / 交付 pair 的逐 K 配对比较 ----
    comparison: dict[str, Any] = {"pairMinusRidge": {}, "pairMinusRel2": {}}
    if pair_retrained_eval is not None:
        comparison["pairRetrainedMinusRidge"] = {}
    if pair_finetuned_eval is not None:
        comparison["pairFinetunedMinusRidge"] = {}
    for k in K_GRID:
        rn = ridge_eval["_per_row_net"][f"K{k}"]
        for key, ev in (("pairMinusRidge", pair_eval),
                        ("pairRetrainedMinusRidge", pair_retrained_eval),
                        ("pairFinetunedMinusRidge", pair_finetuned_eval)):
            if ev is None:
                continue
            pn = ev["_per_row_net"][f"K{k}"]
            comparison[key][str(k)] = {
                "meanNetDiff": _r4(mean_(pn - rn)),
                "deltaDiff": _r4(ev["table"][str(k)]["deltaNet"] - ridge_eval["table"][str(k)]["deltaNet"]),
                "ci95": _boot(pn - rn),
                "better": int((pn < rn).sum()), "equal": int((pn == rn).sum()),
                "worse": int((pn > rn).sum()),
            }
        if pair_rel2_eval is not None:
            qn = pair_rel2_eval["_per_row_net"][f"K{k}"]
            pn = pair_eval["_per_row_net"][f"K{k}"]
            comparison["pairMinusRel2"][str(k)] = {
                "meanNetDiff": _r4(mean_(pn - qn)),
                "deltaDiff": _r4(pair_eval["table"][str(k)]["deltaNet"]
                                 - pair_rel2_eval["table"][str(k)]["deltaNet"]),
                "ci95": _boot(pn - qn),
            }

    # ---- 上下文诊断（分布偏移 + 训练候选口径） ----
    ablations: dict[str, Any] = {}
    if not args.skip_extra:
        say("[context] building orig-only features with the full-pool stage (training-time row layout) …")
        X2, off2, leaks2, complete2 = build_orig_only_context(st, side["objs"], meta)
        if not np.array_equal(leaks2, np.concatenate(
                [leaks[off[r]:off[r + 1]][is_orig[off[r]:off[r + 1]]] for r in range(n_rows)])):
            raise SystemExit("[context] orig-only leaks order differs from full pool")
        pair_pred2, _ = score_pair(ck_pair, model_pair, X2, device)
        full_rk, orig_rk, teacher_stats = read_teacher_rankable_orig(
            side["objs"], meta, off, off2, rp_rows, cut, is_orig)
        ablations = {
            "note": (
                "orig-only = 把每行裁回只剩 bot 自己的候选（训练时的行布局；stage 沿用全池识别，"
                "192/192 exact），重新抽 295 维特征；teacher-rankable = teacher 原记录里 truncated != stop "
                "的 originals（pair_loss 只在它们之间算过对）。"),
            "teacherStats": teacher_stats,
            "origOnlyCandidates": int(off2[-1]),
            "pair": {
                "origOnlyAll": context_metrics(pair_pred2, off2, leaks2, rounds, rp_rows),
                "full48OriginalsOnly": full_pool_originals_metrics(pair_pred, off, leaks, is_orig, rp_rows),
                "origOnlyTeacherRankable": subset_metrics(pair_pred2, off2, leaks2, rp_rows, orig_rk),
                "full48TeacherRankableOriginals": subset_metrics(
                    pair_pred, off, leaks, rp_rows, is_orig & full_rk),
                "full48All": context_metrics(pair_pred, off, leaks, rounds, rp_rows),
            },
            "ridge": {
                "full48All": context_metrics(ridge_pred, off, leaks, rounds, rp_rows),
                "full48TeacherRankableOriginals": subset_metrics(
                    ridge_pred, off, leaks, rp_rows, is_orig & full_rk),
            },
        }
        for label, v in (("orig-only all", ablations["pair"]["origOnlyAll"]),
                         ("orig-only teacher-rankable", ablations["pair"]["origOnlyTeacherRankable"]),
                         ("48-ctx originals only", ablations["pair"]["full48OriginalsOnly"]),
                         ("48-ctx teacher-rankable originals", ablations["pair"]["full48TeacherRankableOriginals"]),
                         ("48-ctx all", ablations["pair"]["full48All"])):
            say(f"[context pair] {label}: rows={v['rows']} avgCand={v['avgCandidatesPerRow']} "
                f"top1={100 * v['top1MinLeaks']:.1f} % τ={v['tauMean']:+.4f} Δrank={v['deltaRank']:+.3f}")

    # ---- 打印 ----
    say("")
    say("=" * 100)
    say("主表：report 半（matchSeed >= %d，%d 行）· 同一批行、同一个 RNG、同一套指标" % (cut, len(rp_rows)))
    say("=" * 100)
    print_curve("pair（交付权重 listwise-pair.pt，原样打分 48 池）", pair_eval)
    print_diag("pair delivered", pair_eval["diag"])
    print_band_table("pair delivered", pair_eval)
    print_curve("ridge 修正版（补 pred = raw*ysd + ymu）", ridge_eval)
    print_diag("ridge", ridge_eval["diag"])
    print_band_table("ridge", ridge_eval)
    if pair_rel2_eval is not None:
        print_curve("pair-rel2（交付权重 listwise-pair-rel2.pt，参照）", pair_rel2_eval)
        print_band_table("pair-rel2（参照）", pair_rel2_eval)
    if pair_retrained_eval is not None:
        print_curve(f"pair 宽池重训（同配置，{adapt['scratch']['selectedSteps']} 步，train-select 选步）",
                    pair_retrained_eval)
        print_diag("pair wide-retrained", pair_retrained_eval["diag"])
        print_band_table("pair wide-retrained", pair_retrained_eval)
    if pair_finetuned_eval is not None:
        print_curve(f"pair 交付权重微调（{adapt['finetune']['selectedSteps']} 步，train-select 选步）",
                    pair_finetuned_eval)
        print_diag("pair wide-finetuned", pair_finetuned_eval["diag"])
        print_band_table("pair wide-finetuned", pair_finetuned_eval)

    if prev:
        say("")
        say("## 与上一轮 ridge（NOTES-wide-pool §3）逐 K 对比")
        say("| K | 上一轮 Δ | 修正 ridge Δ | 交付 pair Δ | 重训 pair Δ | 微调 pair Δ |")
        say("|---|---|---|---|---|---|")
        for k in K_GRID:
            b = prev["report"]["table"][str(k)]
            r = ridge_eval["table"][str(k)]
            p = pair_eval["table"][str(k)]
            cells = [f"{b['deltaNet']:+.3f}", f"{r['deltaNet']:+.3f}", f"{p['deltaNet']:+.3f}"]
            for ev in (pair_retrained_eval, pair_finetuned_eval):
                cells.append(f"{ev['table'][str(k)]['deltaNet']:+.3f}" if ev is not None else "n/a")
            say(f"| {k} | " + " | ".join(cells) + " |")
    say("")
    say("## 各模型 Δ vs B6 与 CI95（同一批 report 行）")
    say("| 模型 | " + " | ".join(f"K={k}" for k in K_GRID) + " |")
    say("|---|" + "---|" * len(K_GRID))
    for name, ev in (("ridge 修正版", ridge_eval), ("交付 pair", pair_eval),
                     ("pair-rel2", pair_rel2_eval), ("pair 宽池重训", pair_retrained_eval),
                     ("pair 宽池微调", pair_finetuned_eval)):
        if ev is None:
            continue
        cells = []
        for k in K_GRID:
            t = ev["table"][str(k)]
            ci = t["ci95Net"]
            cells.append(f"{t['deltaNet']:+.3f} [{ci[0]:+.3f}, {ci[1]:+.3f}]")
        say(f"| {name} | " + " | ".join(cells) + " |")
    for label, key in (("交付 pair − ridge", "pairMinusRidge"),
                       ("重训 pair − ridge", "pairRetrainedMinusRidge"),
                       ("微调 pair − ridge", "pairFinetunedMinusRidge")):
        if key not in comparison:
            continue
        cells = []
        for k in K_GRID:
            c = comparison[key][str(k)]
            cells.append(f"{c['meanNetDiff']:+.3f} [{c['ci95'][0]:+.3f}, {c['ci95'][1]:+.3f}]")
        say(f"| {label}（配对差） | " + " | ".join(cells) + " |")
    if ablations:
        say("")
        say("## 上下文诊断（分布偏移 + 训练候选口径）")
        ts = ablations["teacherStats"]
        say(f"teacher 原记录：report 行 {ts['reportRows']}，originals {ts['origCandidates']} 个，"
            f"其中 teacher-rankable（rankable = truncated != stop）{ts['teacherRankable']} 个"
            f"（{100 * ts['teacherRankable'] / max(1, ts['origCandidates']):.1f} %），"
            f"teacher-stop {ts['teacherStop']} 个；宽池重跑后全部 complete。")
        say("| 模型 | 上下文 / 候选子集 | 行 | 平均候选 | top-1 命中 | τ | Δ(rank) | CI95 Δ |")
        say("|---|---|---|---|---|---|---|---|")
        rows_print = (
            ("pair", "orig-only（训练时行布局）· 全部 originals", ablations["pair"]["origOnlyAll"]),
            ("pair", "orig-only · 仅 teacher-rankable originals", ablations["pair"]["origOnlyTeacherRankable"]),
            ("pair", "48 上下文 · 全部 originals", ablations["pair"]["full48OriginalsOnly"]),
            ("pair", "48 上下文 · 仅 teacher-rankable originals", ablations["pair"]["full48TeacherRankableOriginals"]),
            ("pair", "48 上下文 · 全部 48 候选（主表口径）", ablations["pair"]["full48All"]),
            ("ridge", "48 上下文 · 仅 teacher-rankable originals", ablations["ridge"]["full48TeacherRankableOriginals"]),
            ("ridge", "48 上下文 · 全部 48 候选（主表口径）", ablations["ridge"]["full48All"]),
        )
        for mname, label, v in rows_print:
            say(f"| {mname} | {label} | {v['rows']} | {v['avgCandidatesPerRow']:.2f} | "
                f"{100 * v['top1MinLeaks']:.1f} % | {v['tauMean']:+.4f} | {v['deltaRank']:+.3f} | "
                f"[{v['ci95DeltaRank'][0]:+.3f}, {v['ci95DeltaRank'][1]:+.3f}] |")

    # ---- 落地 JSON / npz ----
    def strip(e: dict) -> dict:
        return {k: v for k, v in e.items() if not k.startswith("_")}

    out = {
        "meta": {
            "script": os.path.abspath(__file__),
            "torch": torch.__version__, "cudaAvailable": bool(torch.cuda.is_available()),
            "device": str(device),
            "pool": POOL, "poolSha256": sha256_file(POOL),
            "manifest": {k: manifest.get(k) for k in
                         ("rows", "matches", "candidates", "meanCandidatesPerRow", "meanOrigPerRow",
                          "poolSize", "battleMsPerCandidate", "wallSeconds", "truncatedCap")},
            "featureDim": n_base, "featureSeconds": round(feat_secs, 1),
            "featureMsPerRow": round(1000 * feat_secs / n_rows, 3),
            "split": {"cut": cut, "trainRows": int(tr_rows.size), "fitRows": int(tr_fit.size),
                      "selectRows": int(tr_sel.size), "reportRows": int(rp_rows.size)},
            "costs": {"battleMs": COST_BATTLE_MS, "screenMs": COST_SCREEN_MS,
                      "pairScoreMsAllRows": round(pair_ms, 2)},
            "rngSeed": RNG_SEED, "bootSeed": BOOT_SEED, "bootN": BOOT_N,
            "modelMismatch": (
                "交付 listwise-pair.pt 在 coop1-abyss-v2 的 engine 自己的 ~6.8 候选/行上训练，"
                "且 pair_loss 只在 rankable（truncated != stop）的候选对上算。宽池每行 48 个候选："
                "(1) 59 个变异候选它没见过；(2) rel 组（相对本行候选池）从 6.8 池变成 48 池；"
                "(3) 宽池把 originals 全部重跑到 complete，teacher 里 39.8 % 的 report originals 是 stop、"
                "从未进入 pairwise 训练对。主表按部署口径原样打分 48 池；context 诊断用训练时行布局"
                "复查；adapt 块在宽池 train 半重训/微调 pairwise（report 半不参与选择）。"),
        },
        "models": {
            "pair": {"path": args.pair_ckpt, "sha256": pair_sha, "cfg": ck_pair["cfg"],
                     "nCols": int(ck_pair["n_cols"]), "hidden": int(ck_pair["hidden"]),
                     "depth": int(ck_pair["depth"]), "dropout": float(ck_pair["dropout"]),
                     "yMean": float(ck_pair["y_mean"]), "yScale": float(ck_pair["y_scale"]),
                     "publishedMetrics": {k: ck_pair.get("metrics", {}).get("mu", {}).get(k)
                                          for k in ("top1_rank_minleaks_disc", "tau_mean", "delta_rank",
                                                    "delta_all", "rows", "cands")}},
            "ridge": ridge_info,
            "pairRel2": pair_rel2_meta,
            "pairRetrainedWide": (adapt.get("scratch") if adapt.get("enabled") else None),
            "pairFinetunedWide": (adapt.get("finetune") if adapt.get("enabled") else None),
        },
        "report": {
            "pair": strip(pair_eval),
            "ridgeCorrected": strip(ridge_eval),
            "pairRel2": strip(pair_rel2_eval) if pair_rel2_eval is not None else None,
            "pairRetrainedWide": strip(pair_retrained_eval) if pair_retrained_eval is not None else None,
            "pairFinetunedWide": strip(pair_finetuned_eval) if pair_finetuned_eval is not None else None,
        },
        "comparison": comparison,
        "fidelity": fidelity,
        "adaptation": adapt,
        "ablations": ablations,
    }
    jout = os.path.join(args.out, "reeval.json")
    with open(jout, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1, default=float)
    npz = {"leaks": leaks, "is_orig": is_orig, "rounds": rounds, "seeds": seeds, "k_orig": k_orig,
           "b6_row": ridge_eval["_b6"], "report_row_ids": np.asarray(rp_rows, dtype=np.int64),
           "pair_pred": pair_pred.astype(np.float32), "ridge_pred": ridge_pred.astype(np.float32)}
    if rel2_pred is not None:
        npz["pair_rel2_pred"] = rel2_pred.astype(np.float32)
    if retrained_pred is not None:
        npz["pair_retrained_pred"] = retrained_pred.astype(np.float32)
    if finetuned_pred is not None:
        npz["pair_finetuned_pred"] = finetuned_pred.astype(np.float32)
    np.savez_compressed(os.path.join(args.out, "row_preds.npz"), **npz)
    say("")
    say(f"[out] {jout}")
    say(f"[out] {os.path.join(args.out, 'row_preds.npz')}")
    return 0


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--out", default=OUTDIR)
    ap.add_argument("--pair-ckpt", default=PAIR_CKPT)
    ap.add_argument("--device", default="auto", choices=("auto", "cpu", "cuda"))
    ap.add_argument("--skip-extra", action="store_true",
                    help="跳过 pair-rel2 与 orig-only/teacher-rankable 上下文诊断")
    ap.add_argument("--skip-adapt", action="store_true",
                    help="跳过宽池 train 半上的 pairwise 重训/微调（只看交付权重）")
    ap.add_argument("--finetune-lr", type=float, default=5e-4)
    args = ap.parse_args(argv)
    return run(args)


if __name__ == "__main__":
    raise SystemExit(main())
