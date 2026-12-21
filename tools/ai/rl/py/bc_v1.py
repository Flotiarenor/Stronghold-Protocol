"""bc_v1 —— 行为克隆 v1（action-level）：给定动作前的 state，预测人类下一步的「动作类型」及 buy 的槽位。

数据（全部人类示范）：
  * FULL  = 8 局整局 browser-recorder 的 retained accepted intent：2629 条（1080 1012 1035 1011 1025 1036 1018 1037）
  * SHORT = 9 个 stopped short4 run 的 accepted && replayable intent：385 条
            （run-001/005/007/011/012/013/016/017/019；seed 1011/1012/1216/1059/1028/1250/1451/1440/1141）
  * 合计 3014 条，14 个动作类型（与 bc_v0.TYPES 同序）。

输入：每个 intent 的 `state`（m.private，动作前的玩家视图）+ round/phase + 序列历史。FULL 有 obs 但 short4 没有，
所以本文件的特征**全部从 state 计算**（short4 已经验证过 state 与 obs 数值槽同口径）。
特征 = state_features（74 维：回合/阶段 one-hot、资金/商店/槽位摘要/已拥有/盟约/效果/敌人预览/累计统计）
      + history_features（30 维：本回合内各动作类型已发生次数 14、回合内位置、上一个动作类型 one-hot 14 + 标志）。
      → 104 维。全部只依赖「当前 state + 之前已发生的 accepted intent」，不偷看当前标签。

模型：MLP（73/103 → 96 → 96 → 14，GELU+dropout 0.2）与线性 softmax 对照；另有 state-only 消融与更大的 MLP。
基线：多数类、round+phase 条件化多数、以及「复制上一个动作类型」。
评估：按 seed 留一（FULL 8 折 / SHORT 9 折 / MIX 15 折，1011/1012 同 seed 合组），2 个初始化种子平均 softmax 概率；
      报整体 top-1 + Wilson CI、per-class recall/F1、混淆矩阵、逐折、full/short 子集。

buy 槽位（在 g.buy 行上）：沿用 unit_score_short4 的同折结果（linear76 / mlp_ctx 等）并在这里复述。
"""
from __future__ import annotations

import argparse
import collections
import json
import math
import os
import sys
import time
from dataclasses import dataclass, field

import numpy as np
import torch
from torch import nn
from torch.nn import functional as F

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import unit_score_v0 as us          # noqa: E402
import unit_score_short4 as s4      # noqa: E402
try:
    from bc_v0 import TYPES
except Exception:                   # pragma: no cover
    TYPES = ["g.move", "g.buy", "g.refresh", "g.unitStats", "g.equip", "g.sell", "g.reward",
             "g.ready", "g.freeze", "g.levelUp", "g.choice", "g.infoReady", "g.band", "g.diyBring"]

RL_ROOT = us.RL_ROOT
OUT_DIR = os.path.join(RL_ROOT, "out", "bc-v1")
FULL_SEEDS = list(us.SEED_ORDER)                      # 8 个整局 seed
SHORT_RUNS = [("run-001", "1011"), ("run-005", "1012"), ("run-007", "1216"), ("run-011", "1059"),
              ("run-012", "1028"), ("run-013", "1250"), ("run-016", "1451"), ("run-017", "1440"),
              ("run-019", "1141")]
PHASES = ["PREP", "INFO_CHECK", "BAND_DRAFT", "CUSTOM_CHECK", "SP_DRAFT", "ROUND_START"]
T2I = {t: i for i, t in enumerate(TYPES)}
CHESS = us._CHESS
ITEMS = us._ITEMS


# ---------------------------------------------------------------------------
# 特征
# ---------------------------------------------------------------------------


def _lg(x, d):
    return math.log1p(max(float(x or 0), 0.0)) / math.log1p(d)


def _owned_chess(st: dict) -> list[dict]:
    """board + hand + temp 里的 chess（与 obs 的 chess 实体在 hand/board/temp 区同义，不含 token）。"""
    out = []
    for loc in ("board", "hand", "temp"):
        for p in st.get(loc) or []:
            if not isinstance(p, dict) or p.get("kind", "chess") != "chess":
                continue
            pid = p.get("id")
            if not isinstance(pid, str):
                continue
            rec = CHESS.get(pid) or {}
            out.append({"id": pid, "base": rec.get("baseId", pid), "golden": bool(rec.get("isGolden", p.get("golden", False))),
                        "tier": float(rec.get("tier") or 0)})
    return out


def _completes_merge(cand_id: str, owned: list[dict]) -> bool:
    rec = CHESS.get(cand_id)
    if not rec or rec.get("isGolden"):
        return False
    need = float(rec.get("upgradeNum") or 0)
    if not (need > 1) or not rec.get("goldenId"):
        return False
    base = rec.get("baseId", cand_id)
    return sum(1 for p in owned if (not p["golden"]) and p["base"] == base) + 1 >= need


def state_features(st: dict, rnd: int, phase: str) -> tuple[list[float], list[str]]:
    """73 维 state 特征（动作前）。"""
    v: list[float] = []
    names: list[str] = []

    def add(name: str, x: float) -> None:
        names.append(name); v.append(float(x))

    # 回合 / 阶段
    add("round_norm", min(int(rnd), 15) / 15.0)
    for k in (1, 2, 3, 4):
        add(f"is_r{k}", 1.0 if rnd == k else 0.0)
    add("is_r5plus", 1.0 if rnd >= 5 else 0.0)
    for ph in PHASES:
        add(f"phase_{ph}", 1.0 if phase == ph else 0.0)
    # 资源
    shop = st.get("shop") or {}
    funds = float(st.get("funds") or 0)
    add("funds", funds / 12.0)
    add("lp", float(st.get("lp") or 0) / 32.0)
    add("alive", 1.0 if st.get("alive") else 0.0)
    add("ready", 1.0 if st.get("ready") else 0.0)
    add("can_ready", 1.0 if st.get("canReady") else 0.0)
    add("personal_choice", 1.0 if st.get("personalChoice") else 0.0)
    # 商店
    add("shop_level", float(shop.get("level") or 0) / 6.0)
    add("shop_max_level", float(shop.get("maxLevel") or 0) / 6.0)
    add("upgrade_price", float(shop.get("upgradePrice") or 0) / 12.0)
    add("refresh_price", float(shop.get("refreshPrice") or 0) / 2.0)
    add("free_refreshes", float(shop.get("freeRefreshes") or 0) / 3.0)
    add("shop_frozen", 1.0 if shop.get("frozen") else 0.0)
    add("special_refresh", 1.0 if shop.get("specialRefresh") else 0.0)
    add("special_refresh_armed", 1.0 if shop.get("specialRefreshArmed") else 0.0)
    # 槽位摘要
    slots = shop.get("slots") or []
    avail = [s for s in slots if s and not s.get("sold")]
    owned = _owned_chess(st)
    chess_avail = [s for s in avail if s.get("kind") != "item"]
    item_avail = [s for s in avail if s.get("kind") == "item"]
    prices = [float(s.get("price") or 0) for s in avail]
    add("slots_n", len(slots) / 6.0)
    add("slots_avail", len(avail) / 6.0)
    add("slots_avail_chess", len(chess_avail) / 6.0)
    add("slots_avail_item", len(item_avail) / 6.0)
    add("slots_affordable", sum(1 for s in avail if not s.get("sold") and float(s.get("price") or 0) <= funds) / 6.0)
    add("slots_has_item", 1.0 if item_avail else 0.0)
    add("slots_any_completes_merge", 1.0 if any(_completes_merge(s["id"], owned) for s in chess_avail) else 0.0)
    add("slots_min_price", (min(prices) if prices else 0.0) / 6.0)
    add("slots_sum_price", sum(prices) / 12.0)
    add("slots_any_frozen", 1.0 if any(s.get("frozen") for s in slots if s) else 0.0)
    # 奖励 / 抉择 offer
    ro = shop.get("rewardOffer")
    add("has_reward_offer", 1.0 if ro else 0.0)
    add("reward_offer_tier", float((ro or {}).get("tier") or 0) / 6.0)
    add("reward_offer_n", float(len((ro or {}).get("slots") or [])) / 3.0)
    add("reward_offer_merge", 1.0 if (ro or {}).get("source") == "merge" else 0.0)
    add("reward_offer_queued", float((ro or {}).get("queued") or 0) / 3.0)
    # 已拥有
    hand = st.get("hand") or []
    temp = st.get("temp") or []
    board = st.get("board") or []
    hand_n = [h for h in hand if h is not None]
    temp_n = [x for x in temp if x is not None]
    board_chess = [b for b in board if isinstance(b, dict) and b.get("kind", "chess") == "chess"]
    add("hand_n", len(hand_n) / 10.0)
    add("hand_golden", sum(1 for h in hand_n if isinstance(h, dict) and (h.get("golden") or CHESS.get(h.get("id"), {}).get("isGolden"))) / 10.0)
    add("temp_n", len(temp_n) / 5.0)
    add("stash", float(st.get("stashCount") or 0) / 5.0)
    add("deploy_count", float(st.get("deployCount") or 0) / 8.0)
    add("deploy_cap", float(st.get("deployCap") or 10) / 10.0)
    add("board_n", len(board) / 12.0)
    add("board_chess", len(board_chess) / 12.0)
    add("board_golden", sum(1 for b in board_chess if b.get("golden") or CHESS.get(b.get("id"), {}).get("isGolden")) / 12.0)
    add("equipped_items", sum(len(b.get("items") or []) for b in board if isinstance(b, dict)) / 12.0)
    base_counts = collections.Counter(p["base"] for p in owned)
    add("owned_total", len(owned) / 20.0)
    add("owned_distinct_base", len(base_counts) / 20.0)
    add("owned_pairs", sum(1 for c in base_counts.values() if c >= 2) / 10.0)
    add("owned_triples", sum(1 for c in base_counts.values() if c >= 3) / 10.0)
    add("owned_max_tier", (max((p["tier"] for p in owned), default=0.0)) / 6.0)
    # 盟约
    bonds = st.get("bonds") or []
    with_members = [b for b in bonds if b and float(b.get("count") or 0) > 0]
    active_b = [b for b in bonds if b and b.get("active")]
    add("bonds_with_members", len(with_members) / 23.0)
    add("bonds_active", len(active_b) / 23.0)
    add("bonds_tier_sum", sum(float(b.get("tier") or 0) for b in bonds if b) / 40.0)
    add("bonds_max_tier", max((float(b.get("tier") or 0) for b in bonds if b), default=0.0) / 3.0)
    add("bonds_layers_log", _lg(sum(float(b.get("layers") or 0) for b in bonds if b), 64.0))
    near = 0
    for b in bonds:
        if not b:
            continue
        cnt = float(b.get("count") or 0)
        th = b.get("thresholds") or []
        if any(float(t) - cnt == 1 for t in th):
            near += 1
    add("bonds_near_next", near / 10.0)
    # 效果 / 敌人预览
    effects = st.get("effects") or []
    enemies = st.get("nextEnemies") or []
    add("effects_n", len(effects) / 8.0)
    add("enemies_n", len(enemies) / 32.0)
    add("enemies_total", sum(float(e.get("count") or 1) for e in enemies if isinstance(e, dict)) / 64.0)
    add("enemies_fly", sum(float(e.get("count") or 1) for e in enemies if isinstance(e, dict) and e.get("fly")) / 16.0)
    add("enemies_boss", sum(1 for e in enemies if isinstance(e, dict) and (e.get("boss") or e.get("tag") == "boss")) / 4.0)
    # 累计统计
    stats = st.get("stats") or {}
    add("lg_dmg", _lg(stats.get("dmgDealt") or 0, 100000.0))
    add("lg_kills", _lg(stats.get("kills") or 0, 500.0))
    add("lg_leaks", _lg(stats.get("leaks") or 0, 100.0))
    add("stats_gold", float(stats.get("gold") or 0) / 50.0)
    add("stats_refreshes", float(stats.get("refreshes") or 0) / 50.0)
    add("stats_merges", float(stats.get("merges") or 0) / 20.0)
    add("has_command", 1.0 if st.get("command") else 0.0)
    return v, names


HIST_DIM = len(TYPES) + 1 + len(TYPES) + 1


def history_features(counts: dict[str, int], prev_t: str | None, pos_in_round: int) -> list[float]:
    v = [min(counts.get(t, 0), 6) / 5.0 for t in TYPES]
    v.append(_lg(pos_in_round, 40.0))
    v += [1.0 if prev_t == t else 0.0 for t in TYPES]
    v.append(1.0 if prev_t is not None else 0.0)
    return v


HIST_NAMES = [f"hist_cnt_{t}" for t in TYPES] + ["hist_pos_in_round"] + [f"prev_{t}" for t in TYPES] + ["has_prev"]


# ---------------------------------------------------------------------------
# 读数据
# ---------------------------------------------------------------------------


@dataclass
class ActionEx:
    group: str       # 'full' | 'short'
    seed: str        # LOTO 分组键（seed）
    run: str         # full: seed；short: run id
    round: int
    phase: str
    t: str
    state_f: np.ndarray
    hist_f: np.ndarray


def _full_events():
    for seed in FULL_SEEDS:
        for o in us.iter_intents(seed):
            yield "full", seed, seed, o


def _short_events():
    for run, seed in SHORT_RUNS:
        p = os.path.join(s4.SHORT4_DIR, run + ".jsonl")
        for line in open(p, encoding="utf-8"):
            o = json.loads(line)
            if o.get("kind") == "intent" and o.get("accepted") and o.get("replayable"):
                yield "short", seed, run, o


_STATE_NAMES: list[str] | None = None


def state_feature_names() -> list[str]:
    global _STATE_NAMES
    if _STATE_NAMES is None:
        o = next(iter(us.iter_intents(FULL_SEEDS[0])))
        _, _STATE_NAMES = state_features(o["state"], int(o["round"]), o.get("phase"))
    return _STATE_NAMES


def load_examples() -> list[ActionEx]:
    out: list[ActionEx] = []
    for events in (_full_events(), _short_events()):
        cur_run = None
        counts: dict[int, collections.Counter] = collections.defaultdict(collections.Counter)
        prev_t: str | None = None
        pos_in_round = 0
        last_round = None
        for group, seed, run, o in events:
            st = o.get("state")
            if not isinstance(st, dict):
                continue
            r = int(o.get("round", 0)); t = o["t"]; phase = o.get("phase", "")
            if t not in T2I:
                raise KeyError(t)
            if run != cur_run:
                cur_run = run; counts = collections.defaultdict(collections.Counter); prev_t = None
                pos_in_round = 0; last_round = None
            if r != last_round:
                pos_in_round = 0; last_round = r
            sf, names = state_features(st, r, phase)
            hf = history_features(counts[r], prev_t, pos_in_round)
            out.append(ActionEx(group, seed, run, r, phase, t, np.asarray(sf, dtype=np.float32),
                                np.asarray(hf, dtype=np.float32)))
            counts[r][t] += 1
            prev_t = t
            pos_in_round += 1
    return out


def build_arrays(exs: list[ActionEx], use_hist: bool = True):
    sf = np.stack([e.state_f for e in exs])
    hf = np.stack([e.hist_f for e in exs])
    X = np.concatenate([sf, hf], axis=1) if use_hist else sf
    y = np.asarray([T2I[e.t] for e in exs], dtype=np.int64)
    names = list(state_feature_names()) + (HIST_NAMES if use_hist else [])
    return X.astype(np.float32), y, names


# ---------------------------------------------------------------------------
# 基线
# ---------------------------------------------------------------------------


def fold_indices(exs: list[ActionEx], seed: str):
    return [i for i, e in enumerate(exs) if e.seed != seed], [i for i, e in enumerate(exs) if e.seed == seed]


def baseline_predictions(exs: list[ActionEx], fold_seeds: list[str], pool: list[int]) -> dict[str, np.ndarray]:
    """OOF 预测（每折只用训练折统计）：多数类、round+phase 条件化多数、复制上一个动作。
    pool = 该设置实际使用的行（full_only 只看 full 行、short_only 只看 short 行、mixed 全部）。"""
    n = len(exs)
    maj = np.zeros(n, dtype=np.int64)
    cond = np.zeros(n, dtype=np.int64)
    last = np.zeros(n, dtype=np.int64)
    y = np.asarray([T2I[e.t] for e in exs], dtype=np.int64)
    for fs in fold_seeds:
        tr = [i for i in pool if exs[i].seed != fs]
        va = [i for i in pool if exs[i].seed == fs]
        tc = np.bincount(y[tr], minlength=len(TYPES))
        g_major = int(tc.argmax())
        cnt_round = collections.defaultdict(collections.Counter)
        cnt_rp = collections.defaultdict(collections.Counter)
        for i in tr:
            e = exs[i]
            cnt_round[e.round][y[i]] += 1
            cnt_rp[(e.round, e.phase)][y[i]] += 1
        for i in va:
            e = exs[i]
            maj[i] = g_major
            key = (e.round, e.phase)
            if sum(cnt_rp[key].values()) >= 5:
                cond[i] = int(cnt_rp[key].most_common(1)[0][0])
            elif sum(cnt_round[e.round].values()) >= 5:
                cond[i] = int(cnt_round[e.round].most_common(1)[0][0])
            else:
                cond[i] = g_major
            # last action: 用同一个 run 里 i 之前的那个 intent（用 hist 的 prev one-hot 反推）
            prev_vec = e.hist_f[len(TYPES) + 1: len(TYPES) + 1 + len(TYPES)]
            if prev_vec.sum() > 0:
                last[i] = int(prev_vec.argmax())
            else:
                last[i] = cond[i]
    return {"majority": maj, "round_phase_cond": cond, "last_action": last}


# ---------------------------------------------------------------------------
# 模型
# ---------------------------------------------------------------------------


class MLP(nn.Module):
    def __init__(self, d: int, n_classes: int, hidden: int = 96, dropout: float = 0.2):
        super().__init__()
        self.net = nn.Sequential(
            nn.Linear(d, hidden), nn.GELU(), nn.Dropout(dropout),
            nn.Linear(hidden, hidden), nn.GELU(), nn.Dropout(dropout),
            nn.Linear(hidden, n_classes),
        )

    def forward(self, x):
        return self.net(x)


class LinearCls(nn.Module):
    def __init__(self, d: int, n_classes: int):
        super().__init__()
        self.fc = nn.Linear(d, n_classes)

    def forward(self, x):
        return self.fc(x)


@dataclass
class TrainCfg:
    kind: str = "mlp"
    hidden: int = 96
    dropout: float = 0.2
    epochs: int = 150
    batch_size: int = 64
    lr: float = 1e-3
    weight_decay: float = 0.05
    label_smoothing: float = 0.05
    grad_clip: float = 1.0


def train_predict(X: np.ndarray, y: np.ndarray, tr: list[int], va: list[int], cfg: TrainCfg,
                  n_seed: int, device: torch.device) -> np.ndarray:
    """按训练折标准化 → 训 n_seed 个模型 → 返回 val 上平均 softmax 概率 [len(va), C]。"""
    mu = X[tr].mean(0)
    sd = X[tr].std(0)
    sd = np.where(sd < 1e-6, 1.0, sd)
    Xt = torch.tensor((X[tr] - mu) / sd, dtype=torch.float32, device=device)
    yt = torch.tensor(y[tr], dtype=torch.long, device=device)
    Xv = torch.tensor((X[va] - mu) / sd, dtype=torch.float32, device=device)
    probs = None
    for s in range(n_seed):
        torch.manual_seed(s)
        rng = np.random.default_rng(1000 + s)
        if cfg.kind == "linear":
            model = LinearCls(X.shape[1], len(TYPES)).to(device)
        else:
            model = MLP(X.shape[1], len(TYPES), hidden=cfg.hidden, dropout=cfg.dropout).to(device)
        opt = torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.weight_decay)
        n = len(tr)
        for ep in range(cfg.epochs):
            model.train()
            perm = rng.permutation(n)
            for i in range(0, n, cfg.batch_size):
                idx = perm[i:i + cfg.batch_size]
                if len(idx) < 2:
                    continue
                xb = Xt[idx]; yb = yt[idx]
                logits = model(xb)
                loss = F.cross_entropy(logits, yb, label_smoothing=cfg.label_smoothing)
                opt.zero_grad(set_to_none=True)
                loss.backward()
                if cfg.grad_clip > 0:
                    nn.utils.clip_grad_norm_(model.parameters(), cfg.grad_clip)
                opt.step()
        model.eval()
        with torch.no_grad():
            p = torch.softmax(model(Xv), dim=-1).cpu().numpy()
        probs = p if probs is None else probs + p
    return probs / float(n_seed)


VARIANTS = {
    # name: (use_hist, cfg)
    "linear": (True, TrainCfg(kind="linear", epochs=300, batch_size=64, lr=3e-3, weight_decay=0.05)),
    "mlp": (True, TrainCfg(kind="mlp", hidden=96, epochs=150)),
    "mlp_state": (False, TrainCfg(kind="mlp", hidden=96, epochs=150)),
    "bigmlp": (True, TrainCfg(kind="mlp", hidden=256, dropout=0.3, epochs=150)),
}


# ---------------------------------------------------------------------------
# 评估
# ---------------------------------------------------------------------------


def wilson(k: int, n: int, z: float = 1.959963984540054):
    if n == 0:
        return (float("nan"), float("nan"))
    p = k / n
    den = 1 + z * z / n
    c = (p + z * z / (2 * n)) / den
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return c - h, c + h


def metrics(y: np.ndarray, pred: np.ndarray, exs: list[ActionEx], idx: list[int] | None = None) -> dict:
    if idx is None:
        idx = list(range(len(exs)))
    yt = y[idx]; pr = pred[idx]
    n = len(idx)
    hit = (pr == yt).astype(float)
    ok = int(hit.sum())
    lo, hi = wilson(ok, n)
    present = [c for c in range(len(TYPES)) if int((yt == c).sum()) > 0]
    per = {}
    for c in present:
        tp = int(((yt == c) & (pr == c)).sum()); fp = int(((yt != c) & (pr == c)).sum()); fn = int(((yt == c) & (pr != c)).sum())
        P = tp / (tp + fp) if tp + fp else 0.0
        R = tp / (tp + fn) if tp + fn else 0.0
        F1 = 2 * P * R / (P + R) if P + R else 0.0
        per[TYPES[c]] = {"n": tp + fn, "precision": P, "recall": R, "f1": F1}
    macro = float(np.mean([v["recall"] for v in per.values()])) if per else float("nan")
    # per-fold
    pf = {}
    for s in sorted({exs[i].seed for i in idx}):
        sel = [i for i in idx if exs[i].seed == s]
        pf[s] = {"n": len(sel), "top1": float((pr[[idx.index(i) for i in sel]] == yt[[idx.index(i) for i in sel]]).mean())}
    # confusion (present classes only)
    cm = np.zeros((len(TYPES), len(TYPES)), dtype=np.int64)
    for a, b in zip(yt, pr):
        cm[int(a), int(b)] += 1
    return {"n": n, "top1": float(hit.mean()), "ci95": [lo, hi], "macro_recall": macro,
            "per_class": per, "per_seed": pf, "confusion": cm.tolist()}


def run(variants: list[str], n_seed: int, device, verbose: bool = True) -> dict:
    exs = load_examples()
    y = np.asarray([T2I[e.t] for e in exs], dtype=np.int64)
    groups = [e.group for e in exs]
    print(f"examples={len(exs)} full={sum(1 for g in groups if g=='full')} short={sum(1 for g in groups if g=='short')}", flush=True)
    seeds_full = sorted({e.seed for e in exs if e.group == "full"})
    seeds_short = sorted({e.seed for e in exs if e.group == "short"})
    seeds_mix = sorted({e.seed for e in exs})
    idx_full = [i for i, e in enumerate(exs) if e.group == "full"]
    idx_short = [i for i, e in enumerate(exs) if e.group == "short"]
    results: dict = {"n": len(exs), "n_full": len(idx_full), "n_short": len(idx_short),
                     "types": list(TYPES), "type_counts": {t: int((y == i).sum()) for i, t in enumerate(TYPES)},
                     "full_seeds": seeds_full, "short_seeds": seeds_short, "mix_seeds": seeds_mix,
                     "short_runs": [list(x) for x in SHORT_RUNS],
                     "state_feature_names": state_feature_names(), "hist_feature_names": HIST_NAMES,
                     "settings": {}, "variants": {}}
    settings = [("full_only", FULL_SEEDS, idx_full), ("short_only", seeds_short, idx_short),
                ("mixed", seeds_mix, None)]
    for setting, fold_seeds, eval_idx in settings:
        print(f"\n===== {setting}  ({len(fold_seeds)} folds) =====", flush=True)
        res = {"n_folds": len(fold_seeds), "variants": {}, "baselines": {}}
        pool = eval_idx if eval_idx is not None else list(range(len(exs)))
        # baselines
        bpred = baseline_predictions(exs, fold_seeds, pool)
        for bn, bp in bpred.items():
            m = metrics(y, bp, exs, eval_idx)
            if setting == "mixed":
                m["full_rows"] = metrics(y, bp, exs, idx_full)["top1"]
                m["short_rows"] = metrics(y, bp, exs, idx_short)["top1"]
            res["baselines"][bn] = m
            if verbose:
                print(f"  [baseline {bn:16s}] top1={m['top1']:.3f} [{m['ci95'][0]:.3f},{m['ci95'][1]:.3f}] n={m['n']}", flush=True)
        for vname in variants:
            use_hist, cfg = VARIANTS[vname]
            X, yv, names = build_arrays(exs, use_hist=use_hist)
            assert (yv == y).all()
            t0 = time.time()
            prob = np.zeros((len(exs), len(TYPES)), dtype=np.float32)
            folds = []
            for fs in fold_seeds:
                tr = [i for i in pool if exs[i].seed != fs]
                va = [i for i in pool if exs[i].seed == fs]
                if not va:
                    continue
                p = train_predict(X, y, tr, va, cfg, n_seed, device)
                prob[va] = p
                folds.append({"seed": fs, "n_val": len(va), "top1": float((p.argmax(-1) == y[va]).mean())})
                if verbose:
                    print(f"    {vname} fold {fs}: val {len(va)} top1 {folds[-1]['top1']:.3f}", flush=True)
            pred = prob.argmax(-1)
            m = metrics(y, pred, exs, eval_idx)
            m["folds"] = folds
            m["secs"] = round(time.time() - t0, 1)
            if setting == "mixed":
                m["full_rows"] = metrics(y, pred, exs, idx_full)
                m["short_rows"] = metrics(y, pred, exs, idx_short)
            res["variants"][vname] = m
            if verbose:
                print(f"  [{vname:10s}] top1={m['top1']:.3f} [{m['ci95'][0]:.3f},{m['ci95'][1]:.3f}] "
                      f"macroR={m['macro_recall']:.3f} n={m['n']} ({m['secs']}s)", flush=True)
                if setting == "mixed":
                    print(f"      full_rows top1={m['full_rows']['top1']:.3f} short_rows top1={m['short_rows']['top1']:.3f}", flush=True)
            np.save(os.path.join(OUT_DIR, f"oof-{setting}-{vname}.npy"), prob[pool])
        # save oof labels once per setting
        np.save(os.path.join(OUT_DIR, f"y-{setting}.npy"), y[pool])
        for bn, bp in bpred.items():
            np.save(os.path.join(OUT_DIR, f"pred-{setting}-{bn}.npy"), bp[pool])
        np.save(os.path.join(OUT_DIR, f"pool-{setting}.npy"), np.asarray(pool, dtype=np.int64))
        results["settings"][setting] = res
    results["type_counts_eval"] = None
    return results, exs, y


def main(argv=None):
    ap = argparse.ArgumentParser(description="bc_v1: action-level behavior cloning (macro action type + buy slot ref)")
    ap.add_argument("--variants", default="linear,mlp,mlp_state,bigmlp")
    ap.add_argument("--seed-count", type=int, default=2)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--out", default=os.path.join(OUT_DIR, "bc-v1.json"))
    args = ap.parse_args(argv)
    device = torch.device("cuda" if args.device == "auto" and torch.cuda.is_available() else ("cpu" if args.device == "auto" else args.device))
    if device.type == "cpu":
        torch.set_num_threads(min(4, os.cpu_count() or 4))
    print(f"torch {torch.__version__} device={device}", flush=True)
    os.makedirs(OUT_DIR, exist_ok=True)
    variants = [v.strip() for v in args.variants.split(",") if v.strip()]
    for v in variants:
        if v not in VARIANTS:
            raise SystemExit(f"unknown variant {v}; have {list(VARIANTS)}")
    t0 = time.time()
    results, exs, y = run(variants, args.seed_count, device)
    results["cfg"] = {"variants": {k: VARIANTS[k][1].__dict__ for k in variants}, "seed_count": args.seed_count,
                      "use_hist": {k: VARIANTS[k][0] for k in variants}}
    results["seconds"] = round(time.time() - t0, 1)
    # 行级标签供复核（variant 无关）
    results["example_index"] = [{"group": e.group, "seed": e.seed, "run": e.run, "round": e.round, "phase": e.phase,
                                 "t": e.t} for e in exs]
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(results, fh, ensure_ascii=False)
    print(f"\nwrote {args.out} ({results['seconds']}s)", flush=True)


if __name__ == "__main__":
    main()
