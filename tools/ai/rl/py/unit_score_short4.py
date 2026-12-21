"""short4 对照实验：短局（4 回合、真人控全部经济）里的人类 g.buy 行为克隆。

数据：
  * FULL  = 8 局整局（us.SEED_FILES 全部；1080 1012 1035 1011 1025 1036 1018 1037），388 个 g.buy
  * SHORT = tools/ai/rl/out/short4/runs 里 status=='stopped' 的 9 个 run（reason round-limit）的 g.buy，
            过滤 kind=='intent' && accepted && replayable。short4 的 intent 只有 state（m.private）没有 obs。

关键约束：short4 的 intent 里**没有 obs**（sp-obs/1 的 entities/globals）。本文件用 state 直接重算
候选特征（与 unit_score_v0.featurize 的 76 列同名列序）：shop 槽位来自 state.shop.slots，候选的
obs 数值槽按 obs.mjs 的 pushShop / encodeGlobals 公式复算（NUMS.tier=rec.tier/6, price=basePrice/6,
merges=upgradeNum/3, live=!sold, count=1/6, ...），交互特征用 state.bonds / board+hand+temp。
**这些 state 特征先在 FULL 的 388 个 buy 上与 obs 特征逐列对拍**（validate_features），确认等价后再用于 short4。

上下文：obs 的 globals 48 在 short4 里不存在；MLP 变体改用从 state 重建的 sctx（见 state_ctx），
FULL 与 SHORT 用同一套 sctx 定义。上一轮 8 局 + obs54 ctx 的 MLP 结果（0.768）在 NOTES 里引用为参照。
"""
from __future__ import annotations

import argparse
import collections
import glob
import json
import math
import os
import sys
import time
from dataclasses import dataclass, field

import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import unit_score_v0 as us  # noqa: E402
import unit_score_round_exp as rexp  # noqa: E402

RL_ROOT = us.RL_ROOT
SHORT4_DIR = os.path.join(RL_ROOT, "out", "short4", "runs")
OUT_DIR = os.path.join(RL_ROOT, "out", "unit-score-short4")
FULL_SEEDS = list(us.SEED_ORDER)            # 8 个整局 seed
CHESS = us._CHESS
ITEMS = us._ITEMS


# ---------------------------------------------------------------------------
# 读取 short4 stopped runs
# ---------------------------------------------------------------------------


def short4_stopped_runs(runs_dir: str = SHORT4_DIR) -> list[tuple[str, str]]:
    """[(run_id, seed)]，只取 manifest status=='stopped' 的 run；按 run 编号排序。"""
    out = []
    for mp in sorted(glob.glob(os.path.join(runs_dir, "run-*.manifest.json"))):
        m = json.load(open(mp, encoding="utf-8"))
        if m.get("status") != "stopped":
            continue
        run = os.path.basename(mp).split(".")[0]
        out.append((run, str(m.get("seed"))))
    return out


@dataclass
class SD:
    """一条 state 版 buy 决策。"""
    seed: str                 # 分组键（LOTO 按它留一；full 与 short4 同 seed 视为同组）
    src: str                  # 'full' | 'short'
    run: str                  # 整局是 seed 本身；short4 是 run id
    round: int
    step: int
    chosen: int
    cands: list[dict]         # [{slot,id,kind,price,basePrice,frozen,sold}]
    state: dict
    obs: dict | None = None   # 只有 full 有（用于对拍）


def _buy_decision_from_state(o: dict, seed: str, src: str, run: str) -> SD | None:
    st = o.get("state")
    if not isinstance(st, dict):
        return None
    shop = st.get("shop") or {}
    slots = shop.get("slots") or []
    cands = []
    for i, s in enumerate(slots):
        if s is None or s.get("sold"):
            continue
        cands.append({"slot": i, "id": s["id"], "kind": s.get("kind", "chess"),
                      "price": float(s.get("price", 0)), "basePrice": float(s.get("basePrice", 0)),
                      "frozen": bool(s.get("frozen")), "sold": bool(s.get("sold"))})
    arg_slot = int((o.get("args") or {}).get("slot", -1))
    chosen = next((j for j, c in enumerate(cands) if c["slot"] == arg_slot), -1)
    if chosen < 0:
        return None
    return SD(seed=seed, src=src, run=run, round=int(o.get("round", 0)), step=int(o.get("step", 0)),
              chosen=chosen, cands=cands, state=st, obs=o.get("obs"))


def load_full_buys() -> list[SD]:
    out = []
    for seed in FULL_SEEDS:
        for o in us.iter_intents(seed):
            if o.get("t") != "g.buy":
                continue
            d = _buy_decision_from_state(o, seed, "full", seed)
            assert d is not None, (seed, o.get("round"), o.get("step"))
            out.append(d)
    return out


def load_short_buys(runs: list[tuple[str, str]] | None = None) -> list[SD]:
    runs = runs or short4_stopped_runs()
    out = []
    for run, seed in runs:
        p = os.path.join(SHORT4_DIR, run + ".jsonl")
        for line in open(p, encoding="utf-8"):
            o = json.loads(line)
            if o.get("kind") != "intent" or not o.get("accepted") or not o.get("replayable"):
                continue
            if o.get("t") != "g.buy":
                continue
            d = _buy_decision_from_state(o, seed, "short", run)
            if d is not None:
                out.append(d)
    return out


# ---------------------------------------------------------------------------
# state → 76 列候选特征（与 unit_score_v0.featurize 同名列序，按 obs.mjs 的公式从 state 复算）
# ---------------------------------------------------------------------------


def _lg(x: float, d: float) -> float:
    return math.log1p(max(float(x or 0), 0.0)) / math.log1p(d)


_NAMES: list[str] | None = None


def feature_names() -> list[str]:
    """候选特征名（直接取自 unit_score_v0 的 buy featurize，保证同序）。"""
    global _NAMES
    if _NAMES is None:
        ds = us.build_decisions(verbose=False, seeds=FULL_SEEDS)["buy"]
        f, mask, y, names, extras = us.featurize(ds)
        _NAMES = list(names)
        FEATURE_CHECK.update({"n": len(ds), "candidates": int(mask.sum()), "names": list(names)})
    return _NAMES


FEATURE_CHECK: dict = {}


def _state_bonds(st: dict) -> dict[str, dict]:
    """state.bonds（只列出有成员的盟约）→ {bondId: {count, active, tier, layers, thresholds}}。"""
    out = {}
    for b in st.get("bonds") or []:
        if not isinstance(b, dict):
            continue
        bid = b.get("bondId")
        if bid:
            out[bid] = {"count": float(b.get("count") or 0), "active": bool(b.get("active")),
                        "tier": float(b.get("tier") or 0), "layers": float(b.get("layers") or 0),
                        "thresholds": list(b.get("thresholds") or _BOND_TABLE.get(bid, {}).get("thresholds") or [])}
    return out


_BOND_TABLE = us._BONDS
_THRESH = {bid: list((_BOND_TABLE.get(bid) or {}).get("thresholds") or []) for bid in us.BOND_IDS}


def _owned_pieces(st: dict) -> list[dict]:
    """已拥有的 chess（board + hand + temp），每项 {id, base, golden}。"""
    out = []
    for loc in ("board", "hand", "temp"):
        for p in st.get(loc) or []:
            if not isinstance(p, dict):
                continue
            if p.get("kind", "chess") != "chess":
                continue
            pid = p.get("id")
            if not isinstance(pid, str):
                continue
            rec = CHESS.get(pid) or {}
            out.append({"id": pid, "base": rec.get("baseId", pid), "golden": bool(rec.get("isGolden", p.get("golden", False)))})
    return out


def _completes_merge(cand_id: str, owned: list[dict]) -> bool:
    """PlayerAcquire.completesChessMerge：非 golden、mergeCount>1、有 goldenId，且
    拥有的同 base 非 golden 份数 + 1 >= mergeCount。"""
    rec = CHESS.get(cand_id)
    if not rec or rec.get("isGolden"):
        return False
    need = float(rec.get("upgradeNum") or 0)
    if not (need > 1) or not rec.get("goldenId"):
        return False
    base = rec.get("baseId", cand_id)
    cnt = sum(1 for p in owned if (not p["golden"]) and p["base"] == base)
    return cnt + 1 >= need


def state_buy_features(d: SD) -> np.ndarray:
    """→ float32[K, 76]（列序 = feature_names()）。"""
    names = feature_names()
    idx = {n: i for i, n in enumerate(names)}
    st = d.state
    shop = st.get("shop") or {}
    funds = float(st.get("funds") or 0)
    bonds = _state_bonds(st)
    owned = _owned_pieces(st)
    owned_base = collections.Counter(p["base"] for p in owned)
    owned_id = collections.Counter(p["id"] for p in owned)
    golden_bases = {p["base"] for p in owned if p["golden"]}
    layout = shop.get("layout") or {}
    K = len(d.cands)
    out = np.zeros((K, len(names)), dtype=np.float32)

    def active(bid: str) -> bool:
        return bool(bonds.get(bid, {}).get("active", False))

    for j, c in enumerate(d.cands):
        rec = CHESS.get(c["id"]) if c["kind"] == "chess" else ITEMS.get(c["id"])
        known = rec is not None
        rec = rec or {}
        is_chess = 1.0 if c["kind"] == "chess" else 0.0
        is_item = 1.0 if c["kind"] == "item" else 0.0
        carried = list(rec.get("bonds") or []) if is_chess else ([rec.get("giveBondId")] if rec.get("giveBondId") else [])
        carried = [b for b in carried if b]
        carried_active = sum(1 for b in carried if active(b))
        carried_members = sum(float(bonds.get(b, {}).get("count", 0.0)) for b in carried)     # count already /12-scaled? no: raw count
        gaps = []
        for b in carried:
            if active(b):
                continue
            cnt = float(bonds.get(b, {}).get("count", 0.0))
            ths = bonds.get(b, {}).get("thresholds") or _THRESH.get(b, [])
            nxt = next((t for t in ths if t > cnt), None)
            if nxt is not None:
                gaps.append(float(nxt) - cnt)
        gap_min = min(gaps) if gaps else 0.0
        carried_tier = sum(float(bonds.get(b, {}).get("tier", 0.0)) for b in carried if active(b))
        v = np.zeros(len(names), dtype=np.float32)
        v[idx["is_chess"]] = is_chess
        v[idx["is_item"]] = is_item
        v[idx["tier"]] = float(rec.get("tier") or 0) / 6.0
        v[idx["golden"]] = 1.0 if rec.get("isGolden") else 0.0
        v[idx["price"]] = float(c.get("basePrice", 0)) / 6.0
        v[idx["sell_price"]] = 0.0
        v[idx["copies"]] = 0.0
        v[idx["merges"]] = (0.0 if c["kind"] == "item" else float(rec.get("upgradeNum") or 0) / 3.0)
        v[idx["count"]] = 1.0 / 6.0
        v[idx["live"]] = 1.0
        v[idx["completes_merge"]] = 1.0 if (c["kind"] != "item" and _completes_merge(c["id"], owned)) else 0.0
        v[idx["slot_pos"]] = float(c["slot"]) / max(K - 1, 1)     # 与 obs 口径一致：原始槽位下标（含空/已售出的洞）
        v[idx["frozen"]] = 1.0 if c.get("frozen") else 0.0
        v[idx["affordable"]] = 1.0 if (not c.get("sold") and float(c.get("price", 0)) <= funds) else 0.0
        v[idx["shop_level"]] = float(shop.get("level") or 0) / 6.0
        v[idx["shop_chess_slots"]] = float(layout.get("chess") or 0) / 8.0
        v[idx["shop_item_slots"]] = float(layout.get("item") or 0) / 4.0
        v[idx["base_price"]] = float(c.get("basePrice", 0)) / 6.0
        v[idx["slot_price"]] = float(c.get("price", 0)) / 6.0
        v[idx["dt_known"]] = 1.0 if known else 0.0
        v[idx["rarity"]] = float(rec.get("rarity") or 0) / 6.0
        v[idx["dt_price"]] = float(rec.get("price") or 0) / 6.0
        v[idx["dt_sellprice"]] = float(rec.get("sellPrice") or 0) / 6.0
        v[idx["n_bonds"]] = len(carried) / 3.0
        stats = rec.get("stats") or {}
        for k in us.UNIT_STATS:
            v[idx["st_" + k]] = _lg(stats.get(k) or 0, 2500.0)
        for b in us.BOND_IDS:
            v[idx["bond_" + b]] = 1.0 if b in carried else 0.0
        for p in us.PROFS:
            v[idx["prof_" + p]] = 1.0 if (is_chess and rec.get("profession") == p) else 0.0
        v[idx["carried_active"]] = float(carried_active)
        v[idx["carried_members"]] = carried_members / 12.0
        v[idx["gap_min"]] = gap_min / 12.0
        v[idx["carried_tier"]] = carried_tier
        base = rec.get("baseId", c["id"])
        v[idx["owned_base"]] = float(owned_base.get(base, 0))
        v[idx["owned_id"]] = float(owned_id.get(c["id"], 0))
        v[idx["owned_golden"]] = 1.0 if base in golden_bases else 0.0
        v[idx["funds_after"]] = (funds - float(c.get("price", 0))) / 10.0
        req = rec.get("requiresBondId") if is_item else None
        give = rec.get("giveBondId") if is_item else None
        v[idx["requires_bond_ok"]] = 1.0 if (req and active(str(req))) else 0.0
        v[idx["give_bond_ok"]] = 1.0 if (give and active(str(give))) else 0.0
        out[j] = v
    return out


def state_ctx(d: SD) -> np.ndarray:
    """从 state + intent.round 重建的上下文（short4 没有 obs globals）。"""
    st = d.state
    shop = st.get("shop") or {}
    bonds = list(st.get("bonds") or [])
    with_members = sum(1 for b in bonds if float((b or {}).get("count") or 0) > 0)
    active_n = sum(1 for b in bonds if (b or {}).get("active"))
    sigma_tiers = sum(float((b or {}).get("tier") or 0) for b in bonds)
    r = int(d.round)
    stats = st.get("stats") or {}
    hand = st.get("hand") or []
    temp = st.get("temp") or []
    owned = _owned_pieces(st)
    v = [
        min(r, 15) / 15.0, 1.0 if r == 1 else 0.0, 1.0 if r == 2 else 0.0, 1.0 if r == 3 else 0.0,
        1.0 if r == 4 else 0.0, 1.0 if r <= 4 else 0.0,
        float(st.get("funds") or 0) / 12.0, float(shop.get("level") or 0) / 6.0, float(shop.get("maxLevel") or 0) / 6.0,
        float(shop.get("upgradePrice") or 0) / 12.0, float(shop.get("refreshPrice") or 0) / 2.0,
        float(shop.get("freeRefreshes") or 0) / 3.0, 1.0 if shop.get("frozen") else 0.0,
        1.0 if shop.get("specialRefresh") else 0.0, 1.0 if shop.get("specialRefreshArmed") else 0.0,
        float(st.get("lp") or 0) / 32.0,
        sum(1 for h in hand if h is not None) / 10.0, sum(1 for t in temp if t is not None) / 5.0,
        float(st.get("stashCount") or 0) / 5.0, float(st.get("deployCount") or 0) / 8.0,
        float(st.get("deployCap") or 10) / 10.0, with_members / 23.0, active_n / 23.0, sigma_tiers / 40.0,
        len(st.get("effects") or []) / 8.0, 1.0 if st.get("personalChoice") else 0.0, 1.0 if st.get("ready") else 0.0,
        _lg(stats.get("dmgDealt") or 0, 100000.0), _lg(stats.get("kills") or 0, 500.0), _lg(stats.get("leaks") or 0, 100.0),
        len(owned) / 10.0, len(d.cands) / 6.0,
    ]
    return np.asarray(v, dtype=np.float32)


CTX_NAMES = ["round_norm", "is_r1", "is_r2", "is_r3", "is_r4", "is_early_le4", "funds_norm", "shop_level", "shop_max",
             "upgrade_price_norm", "refresh_price_norm", "free_refreshes", "shop_frozen", "special_refresh",
             "special_refresh_armed", "lp_norm", "hand_count", "temp_count", "stash_count", "deploy_count",
             "deploy_cap", "bonds_with_members", "bonds_active", "sigma_tiers", "effects_count", "personal_choice",
             "ready", "lg_dmgDealt", "lg_kills", "lg_leaks", "owned_units", "n_cands"]


def build_arrays(ds: list[SD], kmax: int = 6):
    n = len(ds)
    F = len(feature_names())
    f = np.zeros((n, kmax, F), dtype=np.float32)
    mask = np.zeros((n, kmax), dtype=bool)
    y = np.zeros(n, dtype=np.int64)
    for i, d in enumerate(ds):
        k = len(d.cands)
        assert k <= kmax
        f[i, :k] = state_buy_features(d)
        mask[i, :k] = True
        y[i] = d.chosen
    ctx = np.stack([state_ctx(d) for d in ds])
    return f, mask, y, ctx


# ---------------------------------------------------------------------------
# 对拍：FULL 上 state 特征 vs obs 特征
# ---------------------------------------------------------------------------


def validate_features(verbose: bool = True) -> dict:
    names = feature_names()
    full = load_full_buys()
    obs_ds = us.build_decisions(verbose=False, seeds=FULL_SEEDS)["buy"]
    assert len(obs_ds) == len(full), (len(obs_ds), len(full))
    for a, b in zip(obs_ds, full):
        assert (a.seed, a.round, a.step, a.chosen) == (b.seed, b.round, b.step, b.chosen), (a.seed, a.round, a.step)
        assert len(a.cands) == len(b.cands)
    f_state, mask, y, ctx = build_arrays(full)
    f_obs, mask_o, y_o, names_o, extras = us.featurize(obs_ds)
    assert names == names_o and (mask == mask_o).all() and (y == y_o).all()
    diff = np.abs(f_state - f_obs)
    cell = diff * mask[:, :, None]
    per_feat = cell.reshape(-1, len(names)).max(0)
    bad = [(names[j], float(per_feat[j])) for j in range(len(names)) if per_feat[j] > 1e-4]
    nbad_cells = int(((cell > 1e-4).sum()))
    rep = {"n_decisions": len(full), "n_candidates": int(mask.sum()), "max_abs_diff_overall": float(cell.max()),
           "n_cells_gt_1e-4": nbad_cells, "n_cells": int(mask.sum() * len(names)), "bad_features": bad}
    if verbose:
        print(f"[validate] FULL buy n={len(full)} cands={int(mask.sum())}  特征名一致={names == names_o}")
        print(f"[validate] state vs obs: max|Δ|={rep['max_abs_diff_overall']:.3e}  超阈值格 {nbad_cells}/{rep['n_cells']}")
        for nm, v in bad:
            print(f"   DIFF {nm:22s} max|Δ|={v:.4f}")
    return rep


# ---------------------------------------------------------------------------
# 训练 / 评估
# ---------------------------------------------------------------------------

BUCKETS = [("R1", lambda r: r == 1), ("R2", lambda r: r == 2), ("R3", lambda r: r == 3), ("R4", lambda r: r == 4),
           ("R5-8", lambda r: 5 <= r <= 8), ("R9+", lambda r: r >= 9)]


def make_arrays(ds: list[SD]) -> dict:
    f, mask, y, ctx = build_arrays(ds)
    return {"ds": ds, "f": f, "mask": mask, "y": y, "ctx": ctx}


def _fold_tensors(tr_ds, va_ds, f, mask, y, ctx, tr, va, device):
    f_mean, f_std = us._std_stats(f[tr], mask[tr])
    g_mean, g_std = us._std_stats(ctx[tr])
    trt = us.make_tensors([tr_ds[i] for i in tr], f[tr], mask[tr], y[tr], ctx[tr], f_mean, f_std, g_mean, g_std, device, False)
    vat = us.make_tensors([va_ds[i] for i in va], f[va], mask[va], y[va], ctx[va], f_mean, f_std, g_mean, g_std, device, False)
    return trt, vat


def variant_cfg(variant: str) -> us.FitCfg:
    if variant.startswith("linear"):
        # 与 unit_score_round_exp 的 linear76 / linear 完全同配方（FitCfg 默认 lr=3e-3 wd=0.05 batch=16, epochs=300）
        return us.FitCfg(model="linear", epochs=300)
    return us.FitCfg(model="mlp", epochs=200, batch_size=16, lr=3e-3, weight_decay=0.05, dropout=0.2, hidden=64)


def variant_kind(variant: str) -> str:
    return "linear" if variant.startswith("linear") else "mlp"


def variant_features(A: dict, variant: str) -> np.ndarray:
    f = A["f"]
    if "round10" in variant:
        f = rexp.round_cand(A["ds"], A["f"], feature_names())[0]
    return f


def _fit_scores(kind: str, cfg: us.FitCfg, tr_t, va_t, n_seed: int, device) -> np.ndarray:
    sc = None
    for s in range(n_seed):
        model, _ = us.train_ranker(kind, tr_t, cfg, s, device)
        this = us.scores_of(model, va_t, kind)
        sc = this if sc is None else sc + this
    return sc / float(n_seed)


def oof_predict(A: dict, variant: str, n_seed: int, device, fold_seeds: list[str],
                dup_short: int = 1, verbose: bool = False, tag: str = "") -> tuple[np.ndarray, list[dict]]:
    """按 seed 留一；返回 OOF 分数矩阵（无效候选 = -1e9）与逐折记录。"""
    ds = A["ds"]
    f = variant_features(A, variant)
    mask, y, ctx = A["mask"], A["y"], A["ctx"]
    n_eff = 1 if variant_kind(variant) == "linear" else n_seed      # 与 round-exp 一致：linear 单种子，MLP 3 种子平均
    n = len(ds)
    oof = np.full((n, f.shape[1]), -1e9, dtype=np.float32)
    folds = []
    for s in fold_seeds:
        tr = [i for i, d in enumerate(ds) if d.seed != s]
        va = [i for i, d in enumerate(ds) if d.seed == s]
        if not va:
            continue
        if dup_short > 1:
            tr = tr + [i for i in tr if ds[i].src == "short"] * (dup_short - 1)
        t0 = time.time()
        trt, vat = _fold_tensors(ds, ds, f, mask, y, ctx, tr, va, device)
        sc = _fit_scores(variant_kind(variant), variant_cfg(variant), trt, vat, n_eff, device)
        for k, i in enumerate(va):
            kk = min(sc.shape[1], mask.shape[1])
            oof[i, :kk] = np.where(mask[i, :kk], sc[k, :kk], -1e9)
        acc = float((oof[va].argmax(-1) == y[va]).mean())
        dt = time.time() - t0
        folds.append({"seed": s, "n_val": len(va), "top1": acc, "secs": round(dt, 1)})
        if verbose:
            print(f"    {tag} fold {s}: val {len(va)} top-1 {acc:.3f}  ({dt:.1f}s)", flush=True)
    return oof, folds


def predict_all(trainA: dict, evalA: dict, variant: str, n_seed: int, device) -> np.ndarray:
    """用 trainA 全部数据训，在 evalA 全部数据上打分（跨数据集迁移诊断；非 LOTO）。"""
    f_tr = variant_features(trainA, variant)
    f_va = variant_features(evalA, variant)
    mask, y = trainA["mask"], trainA["y"]
    f_mean, f_std = us._std_stats(f_tr, mask)
    g_mean, g_std = us._std_stats(trainA["ctx"])
    trt = us.make_tensors(trainA["ds"], f_tr, mask, y, trainA["ctx"], f_mean, f_std, g_mean, g_std, device, False)
    vat = us.make_tensors(evalA["ds"], f_va, evalA["mask"], evalA["y"], evalA["ctx"], f_mean, f_std, g_mean, g_std, device, False)
    n_eff = 1 if variant_kind(variant) == "linear" else n_seed
    sc = _fit_scores(variant_kind(variant), variant_cfg(variant), trt, vat, n_eff, device)
    out = np.full((len(evalA["ds"]), sc.shape[1]), -1e9, dtype=np.float32)
    nm = min(sc.shape[1], evalA["mask"].shape[1])
    out[:, :nm] = np.where(evalA["mask"][:, :nm], sc[:, :nm], -1e9)
    return out


def metrics(ds: list[SD], oof: np.ndarray, y: np.ndarray | None = None) -> dict:
    y = np.asarray([d.chosen for d in ds]) if y is None else y
    pred = oof.argmax(-1)
    hit = (pred == y).astype(float)
    n = len(ds)
    k = int(hit.sum())
    lo, hi = us.wilson(k, n) if n else (float("nan"), float("nan"))
    out: dict = {"n": n, "top1": float(hit.mean()) if n else float("nan"), "ci95": [lo, hi]}
    hit_by_seed: dict[str, list[float]] = {}
    for i, d in enumerate(ds):
        hit_by_seed.setdefault(d.seed, []).append(float(hit[i]))
    out["per_seed"] = {s: {"n": len(v), "top1": float(np.mean(v))} for s, v in sorted(hit_by_seed.items())}
    out["by_round"] = {}
    for name, fn in BUCKETS:
        idx = [i for i, d in enumerate(ds) if fn(d.round)]
        if idx:
            out["by_round"][name] = {"n": len(idx), "top1": float(hit[idx].mean())}
    # 人类 / 模型在各回合选的 kind 分布
    out["kind_by_round"] = {}
    for r in (1, 2, 3, 4):
        idx = [i for i, d in enumerate(ds) if d.round == r]
        if not idx:
            continue
        hum = collections.Counter(ds[i].cands[ds[i].chosen]["kind"] for i in idx)
        mod = collections.Counter(ds[i].cands[int(pred[i])]["kind"] for i in idx)
        out["kind_by_round"][f"R{r}"] = {"n": len(idx),
                                         "human": {k2: hum.get(k2, 0) for k2 in ("chess", "item")},
                                         "model": {k2: mod.get(k2, 0) for k2 in ("chess", "item")}}
    # R1 细节：每局 R1 有 2 个 buy
    r1 = [i for i, d in enumerate(ds) if d.round == 1]
    by_seed: dict[str, list[int]] = {}
    for i in r1:
        by_seed.setdefault(ds[i].seed, []).append(i)
    two_h = sum(1 for s, idxs in by_seed.items() if len([k for k in idxs if ds[k].cands[ds[k].chosen]["kind"] == "chess"]) >= min(2, len(idxs)) and len(idxs) >= 2 and all(ds[k].cands[ds[k].chosen]["kind"] == "chess" for k in idxs[:2]))
    out["r1"] = {"n": len(r1), "seeds": len(by_seed),
                 "human_item_rate": float(sum(1 for i in r1 if ds[i].cands[ds[i].chosen]["kind"] == "item") / max(1, len(r1))),
                 "model_item_rate": float(sum(1 for i in r1 if ds[i].cands[int(pred[i])]["kind"] == "item") / max(1, len(r1))),
                 "human_both_chess_seeds": f"{two_h}/{len(by_seed)}"}
    return out


def run_experiments(variants: list[str], n_seed: int, device, verbose: bool = True,
                    settings_wanted: list[str] | None = None, do_cross: bool = True) -> dict:
    full = load_full_buys()
    short = load_short_buys()
    A_full = make_arrays(full)
    A_short = make_arrays(short)
    A_mix = make_arrays(full + short)
    full_seeds = sorted({d.seed for d in full})
    short_seeds = sorted({d.seed for d in short})
    mix_seeds = sorted({d.seed for d in full + short})
    if verbose:
        print(f"FULL {len(full)} buy / {sum(len(d.cands) for d in full)} cand / seeds {full_seeds}", flush=True)
        print(f"SHORT {len(short)} buy / {sum(len(d.cands) for d in short)} cand / seeds {short_seeds}", flush=True)
        print(f"MIX {len(full + short)} buy / seeds {len(mix_seeds)}: {mix_seeds}", flush=True)

    settings = [
        ("full_only", A_full, full_seeds),
        ("short_only", A_short, short_seeds),
        ("mixed", A_mix, mix_seeds),
    ]
    results: dict = {"n": {"full": len(full), "short": len(short), "mix": len(full + short)},
                     "candidates": {"full": int(A_full["mask"].sum()), "short": int(A_short["mask"].sum())},
                     "seeds": {"full": full_seeds, "short": short_seeds, "mix": mix_seeds},
                     "runs": len(short4_stopped_runs()), "variants": {}, "models": {}}
    for setting, A, fold_seeds in settings:
        if settings_wanted and setting not in settings_wanted:
            continue
        ds = A["ds"]
        subset = {}
        if setting == "mixed":
            idx_full = [i for i, d in enumerate(ds) if d.src == "full"]
            idx_short = [i for i, d in enumerate(ds) if d.src == "short"]
            subset = {"full_rows": idx_full, "short_rows": idx_short}
        for variant in variants:
            dup = 3 if variant.endswith("_w3") else 1
            base_variant = variant.replace("_w3", "")
            t0 = time.time()
            oof, folds = oof_predict(A, base_variant, n_seed, device, fold_seeds, dup_short=dup,
                                     verbose=verbose, tag=f"{setting}/{variant}")
            dt = time.time() - t0
            m = metrics(ds, oof)
            m["folds"] = folds
            m["secs"] = round(dt, 1)
            if subset:
                for nm, idx in subset.items():
                    sub = [ds[i] for i in idx]
                    m[nm] = metrics(sub, oof[idx])
            results["variants"].setdefault(setting, {})[variant] = m
            if verbose:
                print(f"  [{setting}/{variant}] top1={m['top1']:.3f} [{m['ci95'][0]:.3f},{m['ci95'][1]:.3f}] n={m['n']}  "
                      f"by_round " + " ".join(f"{k}={v['top1']:.2f}(n={v['n']})" for k, v in m["by_round"].items()) +
                      f"  ({dt:.0f}s)", flush=True)
                if subset:
                    for nm, idx in subset.items():
                        sm = m[nm]
                        print(f"      {nm}: top1={sm['top1']:.3f} [{sm['ci95'][0]:.3f},{sm['ci95'][1]:.3f}] n={sm['n']}", flush=True)
                    print("      short_rows by_round " + " ".join(f"{k}={v['top1']:.2f}(n={v['n']})" for k, v in m["short_rows"]["by_round"].items()), flush=True)
                    print("      full_rows  by_round " + " ".join(f"{k}={v['top1']:.2f}(n={v['n']})" for k, v in m["full_rows"]["by_round"].items()), flush=True)

    # 跨数据集（非 LOTO，诊断）
    cross = {}
    for train_name, A_tr, ev_name, A_ev in ((("full", A_full, "short", A_short), ("short", A_short, "full", A_full)) if do_cross else ()):
        for variant in variants:
            if variant.endswith("_w3"):
                continue
            t0 = time.time()
            sc = predict_all(A_tr, A_ev, variant, n_seed, device)
            m = metrics(A_ev["ds"], sc)
            m["secs"] = round(time.time() - t0, 1)
            cross[f"{train_name}->{ev_name}/{variant}"] = m
            if verbose:
                print(f"  [cross {train_name}->{ev_name}/{variant}] top1={m['top1']:.3f} n={m['n']} "
                      + " ".join(f"{k}={v['top1']:.2f}" for k, v in m["by_round"].items()), flush=True)
    results["cross"] = cross
    return results


def main(argv=None):
    ap = argparse.ArgumentParser(description="short4 对照：unit-score buy 模型在短局数据上的重训/评估")
    ap.add_argument("--validate-only", action="store_true")
    ap.add_argument("--variants", default="linear76,linear_round10,mlp_ctx")
    ap.add_argument("--seed-count", type=int, default=3, help="MLP 的初始化种子平均个数（linear 用 1）")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--out", default=os.path.join(OUT_DIR, "short4-exp.json"))
    ap.add_argument("--skip-exp", action="store_true")
    ap.add_argument("--settings", default="full_only,short_only,mixed")
    ap.add_argument("--cross", action="store_true", default=True)
    ap.add_argument("--no-cross", dest="cross", action="store_false")
    args = ap.parse_args(argv)
    device = torch.device("cuda" if args.device == "auto" and torch.cuda.is_available() else ("cpu" if args.device == "auto" else args.device))
    print(f"torch {torch.__version__} device={device} data_dir={us.DATA_DIR}")
    rep = validate_features()
    if args.validate_only:
        return 0
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    if args.skip_exp:
        return 0
    variants = [v.strip() for v in args.variants.split(",") if v.strip()]
    res = run_experiments(variants, args.seed_count, device,
                          settings_wanted=[s.strip() for s in args.settings.split(",") if s.strip()],
                          do_cross=args.cross)
    res["feature_validation"] = rep
    res["ctx_names"] = CTX_NAMES
    res["feature_names"] = feature_names()
    res["protocol"] = {"loto_by_seed": True, "full_seeds": FULL_SEEDS, "short_runs": [{"run": r, "seed": s} for r, s in short4_stopped_runs()],
                       "mlp_seed_count": args.seed_count}
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(res, fh, ensure_ascii=False)
    print(f"\n写出 {args.out}")


if __name__ == "__main__":
    main()

