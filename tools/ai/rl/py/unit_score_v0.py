"""unit_score_v0 / v2 —— 给干员打分：购买选择 / 奖励选择的行为克隆（候选打分）。

v2 增量（本次）：并入第 6 局 seed-1036（376 条 retained intent，buy 53、reward 19；manifest
act3autochess@V3_1_1，胜，LP18，14 回合）→ 6 折 LOTO。数据表沿用 v1 的 v3_1_1。
v1 增量：并入第 5 局 seed-1025，数据表从旧顶层 data/*.json 换成 data/versions/act3autochess-v3_1_1。
数据与数字见 NOTES-unit-score-v0.md 的 §V2 / §V1 节。

数据：6 局莱塔尼亚线胜局的浏览器录制 intent（1080 / 1012 / 1035 / 1011 / 1025 / 1036），
取 kind=='intent' && accepted && !discarded。

口径（详见 NOTES-unit-score-v0.md）：
  - 每个 g.buy 是一条「决策」：候选 = 该时刻 state.shop.slots 里非空且未售出的槽位
    （与 obs 的 shopSlot 实体一一对应，aux[0] = 槽位下标），标签 = args.slot 指向的那个候选。
  - 每个 g.reward 是一条「决策」：候选 = obs 的前 3 个 offer 实体（= state.shop.rewardOffer.slots），
    标签 = args.idx。
  - 输入 = 该 intent 行的 obs（实体记录 + globals 48）派生的候选特征与上下文特征；
    模型对每个候选打分，K 个候选上做 softmax，CE 对真人选择。
  - 评估 = 按 seed 留一（LOTO）：默认 6 折（5 局训、1 局验）；报每折与 pooled OOF top-1
    准确率 + Wilson 95% CI，并与若干确定性启发式基线比较（基线并列时按均匀随机打破，
    报「期望准确率」）。

模型（全部按同一 LOTO 折训练；超参预先固定，没有在验证集上调）：
  - linear：候选特征上的线性打分（logistic ranker），学习「哪种卡更想拿」的通用偏好。
  - lin5：只用 LIN5_COLS 的 5 个特征的线性打分 —— 可解释基线（v0 里事后手算的那条，v1 进主表）。
  - mlp：候选特征 + 上下文（globals 48 + 派生量）→ 2 层 MLP 打分，学习上下文相关的偏好。
  - obs：用 bc_v0.ObsEncoder（小 Transformer）把 obs 实体编码成 CLS 向量，再与候选特征
    拼起来打分 —— 检验「让网络自己从实体记录里学」在这个样本量上是否可行。

基线：均匀随机 / 多数槽位下标 / 最便宜 / 最贵 / 最高阶 / 盟约挂钩 / 已有一张（owned_base、owned_id）/
能合成 / 优先道具 / 合成所需份数少 / 距下一档阈值近 / 攻击 / 生命 / 阻挡数 / 费用 / 稀有度。

用法：
  python unit_score_v0.py                 # 全流程（6 折 × 4 模型 × 3 初始化种子），~7 分钟（4090）
  python unit_score_v0.py --epochs 1 --seeds 0 --out ../out/unit-score-v0/smoke.json   # 冒烟
  python unit_score_v0.py --seed-subset 1080,1012,1035,1011 --out ../out/unit-score-v0/results-4seeds.json
"""

from __future__ import annotations

import argparse
import collections
import json
import math
import os
import random
import sys
import time
from dataclasses import dataclass, field
from typing import Any, Optional

import numpy as np
import torch
from torch import Tensor, nn
from torch.nn import functional as F

HERE = os.path.dirname(os.path.abspath(__file__))
RL_ROOT = os.path.dirname(HERE)                    # tools/ai/rl
REPO = os.path.dirname(os.path.dirname(os.path.dirname(RL_ROOT)))  # 仓库根
OUT_DIR = os.path.join(RL_ROOT, "out", "unit-score-v0")
REC_DIR = os.path.join(RL_ROOT, "out", "browser-recorder")
# v1 修正：录制数据的 manifest 全是 act3autochess@V3_1_1，数据表必须用同版本。
# 顶层 data/*.json 是旧版本（266 chess / 23 bonds），缺的 27 个候选 id 在 v3_1_1 里全部都有
# （312 chess / 116 items / 26 bonds）。见 NOTES-unit-score-v0.md 的 v1 节。
GAME_VERSION = "act3autochess@V3_1_1"
DATA_VERSION = "act3autochess-v3_1_1"
DATA_DIR = os.path.join(REPO, "data", "versions", DATA_VERSION)
if not os.path.isdir(DATA_DIR):                     # 兼容：允许显式指定其他数据目录
    DATA_DIR = os.environ.get("SP_UNIT_SCORE_DATA_DIR", os.path.join(REPO, "data"))

if HERE not in sys.path:
    sys.path.insert(0, HERE)
import bc_v0  # noqa: E402  （ObsEncoder / id_bucket / kind,zone 编码复用）

SEED_FILES = {
    "1080": "attempt-001.jsonl",
    "1012": "attempt-001.jsonl",
    "1035": "attempt-002.jsonl",
    "1011": "attempt-001.jsonl",
    "1025": "attempt-001.jsonl",
    "1036": "attempt-001.jsonl",
    # v3 (round-conditioning experiment): the 8-game 莱塔尼亚线 set
    "1018": "attempt-001.jsonl",
    "1037": "attempt-001.jsonl",
}
# 1025 = 第 5 局（莱塔尼亚线胜局，LP18，14 回合，314 条保留 intent）
# 1036 = 第 6 局（莱塔尼亚线胜局，LP18，14 回合，376 条保留 intent，0 漏怪，层数 722）
# 1018 / 1037 = 第 7 / 8 局（加入「回合条件」实验；8 局共 388 个 g.buy 买点，R1 共 16 个）
SEED_ORDER = ["1080", "1012", "1035", "1011", "1025", "1036", "1018", "1037"]
TASK = ("buy", "reward")
# lin5：v0 事后挑出来的 5 个可解释特征（买：拥有同名/同 base、能合成、道具偏好、合成所需份数；
# 奖：拥有同名/同 base、能合成、阻挡数、tier）。v1 起作为固定基线进入主表。
LIN5_COLS = {
    "buy": ["owned_id", "owned_base", "completes_merge", "is_item", "merges"],
    "reward": ["owned_id", "owned_base", "completes_merge", "st_blockCnt", "tier"],
}

# ---- obs 数值槽（与 tools/ai/rl/obs.mjs 的 SCHEMA 对齐） ----
NUM_TIER, NUM_GOLDEN, NUM_PRICE, NUM_SELL, NUM_COPIES, NUM_MERGES, NUM_COUNT, NUM_LIVE = range(8)
SHOP = dict(basePrice=8, price=9, sold=10, frozen=11, affordable=12, shopLevel=13,
            chessSlots=14, itemSlots=15, completesMerge=16)
OFFER = dict(price=8, slotIndex=9, sold=10, sourceMerge=11, offerTier=12, dueIn=13,
             picks=14, taken=15, queued=16, isChoice=17, choiceIdx=18, completesMerge=19)
BOND_COUNT, BOND_TH0, BOND_TH1, BOND_TH2, BOND_TIER, BOND_GAPNEXT = 8, 9, 10, 11, 12, 19
UNIT_STATS = ["maxHp", "atk", "def", "res", "blockCnt", "bat", "aspd", "cost"]

# 站位：obs 里表示「玩家已拥有」的 chess 区域
OWNED_ZONES = ("hand", "board", "temp")

# ---------------------------------------------------------------------------
# 数据表（只读）
# ---------------------------------------------------------------------------
_CHESS = json.load(open(os.path.join(DATA_DIR, "chess.json"), encoding="utf-8"))
_ITEMS = json.load(open(os.path.join(DATA_DIR, "items.json"), encoding="utf-8"))
_BONDS = json.load(open(os.path.join(DATA_DIR, "bonds.json"), encoding="utf-8"))
BOND_IDS = sorted(_BONDS.keys())
PROFS = sorted({c.get("profession") for c in _CHESS.values() if c.get("profession")})
assert len(BOND_IDS) == 26, ("v3_1_1 有 26 个盟约；如果这里不是 26，说明读到了旧版 data/*.json", len(BOND_IDS))


# ---------------------------------------------------------------------------
# 读数据 → 决策
# ---------------------------------------------------------------------------


def iter_intents(seed: str, rec_dir: str = REC_DIR):
    p = os.path.join(rec_dir, f"seed-{seed}", "attempts", SEED_FILES[seed])
    with open(p, encoding="utf-8") as fh:
        for line in fh:
            o = json.loads(line)
            if o.get("kind") == "intent" and o.get("accepted") and not o.get("discarded"):
                yield o


@dataclass
class Candidate:
    slot: int              # 商店槽位下标（buy）或 offer 里的 idx（reward）
    id: str
    kind: str              # 'chess' | 'item'
    price: float           # 标价（buy 来自 state.shop.slots[].price；reward = 0）
    ent: dict              # 对应 obs 实体


@dataclass
class Decision:
    task: str              # 'buy' | 'reward'
    seed: str
    round: int
    step: int
    chosen: int            # 候选列表里的下标
    cands: list[Candidate]
    glob: np.ndarray       # float32[48]
    obs_entities: list[dict]


def _entity_index(obs: dict, kind: str) -> list[dict]:
    return [e for e in obs["entities"] if e["kind"] == kind]


def build_decisions(rec_dir: str = REC_DIR, verbose: bool = True,
                    seeds: Optional[list[str]] = None) -> dict[str, list[Decision]]:
    """解析录制局 → 每个 g.buy / g.reward 一条 Decision（默认全部 6 局）。
    候选与状态逐一核对（缺一个就抛错，不静默跳过）；并核对每局 manifest 的版本与数据表版本一致。"""
    seeds = list(seeds) if seeds else list(SEED_ORDER)
    out: dict[str, list[Decision]] = {"buy": [], "reward": []}
    for seed in seeds:
        mpath = os.path.join(rec_dir, f"seed-{seed}", "attempts",
                             SEED_FILES[seed].replace(".jsonl", ".manifest.json"))
        if os.path.exists(mpath):
            ver = json.load(open(mpath, encoding="utf-8")).get("version")
            if ver != GAME_VERSION:
                raise AssertionError(f"seed {seed} 的录制版本 {ver} ≠ 数据表版本 {GAME_VERSION}")
        for o in iter_intents(seed, rec_dir):
            t = o["t"]
            if t not in ("g.buy", "g.reward"):
                continue
            st = o["state"]
            obs = o["obs"]
            if t == "g.buy":
                slots = st["shop"]["slots"]
                shop_ents = _entity_index(obs, "shopSlot")
                by_slot = {e["aux"][0]: e for e in shop_ents}
                cands = []
                for i, s in enumerate(slots):
                    if s is None or s.get("sold"):
                        continue
                    e = by_slot.get(i)
                    if e is None or e["id"] != s["id"]:
                        raise AssertionError(f"buy 候选与 obs 不一致 seed={seed} round={o['round']} slot={i}")
                    cands.append(Candidate(slot=i, id=s["id"], kind=s["kind"], price=float(s.get("price", 0)), ent=e))
                chosen_slot = int(o["args"]["slot"])
                chosen = next((j for j, c in enumerate(cands) if c.slot == chosen_slot), -1)
                if chosen < 0:
                    raise AssertionError(f"buy 的 args.slot={chosen_slot} 不在可用候选里 seed={seed}")
                out["buy"].append(Decision("buy", seed, int(o["round"]), int(o["step"]), chosen, cands,
                                           np.asarray(obs["globals"], dtype=np.float32), obs["entities"]))
            else:
                ro = st["shop"]["rewardOffer"]
                rs = ro["slots"]
                offers = _entity_index(obs, "offer")
                block = offers[:3]
                if [e["id"] for e in block] != [s["id"] for s in rs]:
                    raise AssertionError(f"reward 候选与 obs offer 前 3 条不一致 seed={seed} round={o['round']}")
                cands = []
                for j, (e, s) in enumerate(zip(block, rs)):
                    if s.get("sold"):
                        continue
                    cands.append(Candidate(slot=j, id=s["id"], kind=s.get("kind", "chess"),
                                            price=float(s.get("price", 0)), ent=e))
                idx = int(o["args"]["idx"])
                chosen = next((j for j, c in enumerate(cands) if c.slot == idx), -1)
                if chosen < 0:
                    raise AssertionError(f"reward 的 args.idx={idx} 不在可用候选里 seed={seed}")
                out["reward"].append(Decision("reward", seed, int(o["round"]), int(o["step"]), chosen, cands,
                                              np.asarray(obs["globals"], dtype=np.float32), obs["entities"]))
    if verbose:
        for task in TASK:
            ds = out[task]
            ks = collections.Counter(len(d.cands) for d in ds)
            print(f"决策 {task}: n={len(ds)} 每折: " +
                  ", ".join(f"{s}={sum(1 for d in ds if d.seed == s)}" for s in seeds) +
                  f" | K 分布 {dict(sorted(ks.items()))}")
    return out


# ---------------------------------------------------------------------------
# 特征
# ---------------------------------------------------------------------------


@dataclass
class ContextView:
    """一条决策的 obs 派生上下文（候选无关的部分 + 供候选特征引用的字典）。"""
    bond_active: dict[str, bool]
    bond_count: dict[str, float]
    bond_gap: dict[str, float]
    bond_tier: dict[str, float]
    owned_base: dict[str, int]       # baseId → 拥有数（hand+board+temp，含 golden 各算 1）
    owned_id: dict[str, int]
    owned_golden_base: set[str]
    funds: float
    n_active_bonds: int
    n_owned_units: int
    n_owned_bases: int


def context_view(d: Decision) -> ContextView:
    bond_active, bond_count, bond_gap, bond_tier = {}, {}, {}, {}
    for e in d.obs_entities:
        if e["kind"] != "bond":
            continue
        n = e["nums"]
        bid = e["id"]
        bond_active[bid] = n[NUM_LIVE] > 0.5
        bond_count[bid] = n[BOND_COUNT] * 12.0
        bond_gap[bid] = n[BOND_GAPNEXT] * 12.0
        bond_tier[bid] = n[BOND_TIER] * 3.0
    owned_base: dict[str, int] = collections.Counter()
    owned_id: dict[str, int] = collections.Counter()
    golden_base: set[str] = set()
    for e in d.obs_entities:
        if e["kind"] != "chess" or e["zone"] not in OWNED_ZONES:
            continue
        dt = _CHESS.get(e["id"], {})
        base = dt.get("baseId", e["id"])
        owned_base[base] += 1
        owned_id[e["id"]] += 1
        if e["nums"][NUM_GOLDEN] > 0.5:
            golden_base.add(base)
    n_active = sum(1 for v in bond_active.values() if v)
    return ContextView(bond_active, bond_count, bond_gap, bond_tier, owned_base, owned_id, golden_base,
                       float(d.glob[8]) * 12.0,      # globals[8] = lin(funds, 12)
                       n_active, sum(owned_base.values()), len(owned_base))


def _bond_vec(ids: list[str]) -> np.ndarray:
    v = np.zeros(len(BOND_IDS), dtype=np.float32)
    for b in ids:
        j = BOND_IDS.index(b) if b in BOND_IDS else -1
        if j >= 0:
            v[j] = 1.0
    return v


def _prof_vec(prof: Optional[str]) -> np.ndarray:
    v = np.zeros(len(PROFS), dtype=np.float32)
    if prof in PROFS:
        v[PROFS.index(prof)] = 1.0
    return v


# 候选特征的生成：名字与顺序在这里一次定义，模型/基线都按名字取值
def featurize(ds: list[Decision]) -> tuple[np.ndarray, np.ndarray, np.ndarray, list[str], dict[str, np.ndarray]]:
    """→ f [N,Kmax,F]（无效候选 0）, mask [N,Kmax], y [N], names, extras（各特征名的 [N,Kmax] 视图）"""
    rows: list[np.ndarray] = []
    names: Optional[list[str]] = None
    extra_lists: dict[str, list[np.ndarray]] = collections.defaultdict(list)
    for d in ds:
        cv = context_view(d)
        cls_names: list[str] | None = None
        cand_feats = []
        for c in d.cands:
            e = c.ent
            n, a = e["nums"], e["aux"]
            is_chess = 1.0 if c.kind == "chess" else 0.0
            is_item = 1.0 if c.kind == "item" else 0.0
            dt = _CHESS.get(c.id) if is_chess else _ITEMS.get(c.id)
            dt_known = 1.0 if dt is not None else 0.0
            dt = dt or {}
            bonds = list(dt.get("bonds") or []) if is_chess else ([dt.get("giveBondId")] if dt.get("giveBondId") else [])
            prof = dt.get("profession") if is_chess else None
            st = dt.get("stats") or {}
            base = dt.get("baseId", c.id)
            K = len(d.cands)
            carried_active = sum(1 for b in bonds if cv.bond_active.get(b, False))
            carried_members = sum(cv.bond_count.get(b, 0.0) for b in bonds)
            gaps = [cv.bond_gap[b] for b in bonds if cv.bond_active.get(b, False) is False and cv.bond_gap.get(b, 0.0) > 0]
            gap_min = min(gaps) if gaps else 0.0
            carried_tier = sum(cv.bond_tier.get(b, 0.0) for b in bonds if cv.bond_active.get(b, False))
            req = dt.get("requiresBondId") if is_item else None
            give = dt.get("giveBondId") if is_item else None
            feats = (
                [is_chess, is_item,
                 n[0], n[1], n[2], n[3], n[4], n[5], n[6], n[7],           # tier..live（obs 统一槽）
                 float(n[SHOP["completesMerge"]]) if d.task == "buy" else float(n[OFFER["completesMerge"]]),
                 c.slot / max(K - 1, 1)]
                + ([n[SHOP["frozen"]], n[SHOP["affordable"]], n[SHOP["shopLevel"]],
                    n[SHOP["chessSlots"]], n[SHOP["itemSlots"]], n[SHOP["basePrice"]], n[SHOP["price"]]]
                   if d.task == "buy" else
                   [n[OFFER["sourceMerge"]], n[OFFER["offerTier"]], n[OFFER["dueIn"]], n[OFFER["picks"]],
                    n[OFFER["queued"]], n[OFFER["isChoice"]], n[OFFER["slotIndex"]]])
                + [dt_known, float(dt.get("rarity") or 0) / 6.0, float(dt.get("price") or 0) / 6.0,
                   float(dt.get("sellPrice") or 0) / 6.0, len(bonds) / 3.0]
                + [math.log1p(float(st.get(k) or 0)) / math.log1p(2500.0) for k in UNIT_STATS]
                + list(_bond_vec(bonds)) + list(_prof_vec(prof))
                + [float(carried_active), float(carried_members) / 12.0, float(gap_min) / 12.0,
                   float(carried_tier), float(cv.owned_base.get(base, 0)), float(cv.owned_id.get(c.id, 0)),
                   1.0 if base in cv.owned_golden_base else 0.0,
                   (cv.funds - c.price) / 10.0,
                   1.0 if (req and cv.bond_active.get(str(req), False)) else 0.0,
                   1.0 if (give and cv.bond_active.get(str(give), False)) else 0.0]
            )
            if cls_names is None:
                cls_names = (["is_chess", "is_item", "tier", "golden", "price", "sell_price", "copies",
                              "merges", "count", "live", "completes_merge", "slot_pos"]
                             + (["frozen", "affordable", "shop_level", "shop_chess_slots", "shop_item_slots",
                                 "base_price", "slot_price"] if d.task == "buy" else
                                ["source_merge", "offer_tier", "due_in", "picks", "queued", "is_choice", "slot_index"])
                             + ["dt_known", "rarity", "dt_price", "dt_sellprice", "n_bonds"]
                             + ["st_" + k for k in UNIT_STATS]
                             + ["bond_" + b for b in BOND_IDS] + ["prof_" + p for p in PROFS]
                             + ["carried_active", "carried_members", "gap_min", "carried_tier", "owned_base",
                                "owned_id", "owned_golden", "funds_after", "requires_bond_ok", "give_bond_ok"])
            cand_feats.append(np.asarray(feats, dtype=np.float32))
        names = names or cls_names
        if cls_names != names:
            raise AssertionError("特征名不一致")
        K = len(cand_feats)
        kmax = 6 if d.task == "buy" else 3
        f = np.zeros((kmax, len(names)), dtype=np.float32)
        f[:K] = np.stack(cand_feats)
        rows.append(f)
    Fn = len(names)
    f_all = np.zeros((len(ds), rows[0].shape[0], Fn), dtype=np.float32)
    mask = np.zeros((len(ds), rows[0].shape[0]), dtype=bool)
    y = np.zeros(len(ds), dtype=np.int64)
    for i, (d, f) in enumerate(zip(ds, rows)):
        k = len(d.cands)
        f_all[i, :k] = f[:k]
        mask[i, :k] = True
        y[i] = d.chosen
    extras: dict[str, np.ndarray] = {}
    # 便于基线的「每候选标量」直接从特征里取，不再重算
    for nm in names:
        if nm in ("price", "tier", "golden", "completes_merge", "carried_active", "owned_base", "rarity",
                  "st_atk", "st_maxHp", "gap_min", "n_bonds", "owned_id", "is_item", "merges",
                  "st_blockCnt", "st_cost"):
            extras[nm] = f_all[:, :, names.index(nm)]
    return f_all, mask, y, names, extras


# ---------------------------------------------------------------------------
# 上下文向量
# ---------------------------------------------------------------------------


def context_features(ds: list[Decision]) -> np.ndarray:
    rows = []
    for d in ds:
        cv = context_view(d)
        g = d.glob.astype(np.float32)
        extra = np.asarray([cv.n_active_bonds, cv.n_owned_units, cv.n_owned_bases,
                            float(len(d.cands)), cv.funds / 10.0, len(d.obs_entities) / 64.0], dtype=np.float32)
        rows.append(np.concatenate([g, extra]))
    return np.stack(rows)


# ---------------------------------------------------------------------------
# 模型
# ---------------------------------------------------------------------------


class LinearRanker(nn.Module):
    def __init__(self, Fdim: int):
        super().__init__()
        self.w = nn.Parameter(torch.zeros(Fdim))
        self.b = nn.Parameter(torch.zeros(1))

    def forward(self, f: Tensor, ctx: Tensor) -> Tensor:
        return f @ self.w + self.b


class MLPRanker(nn.Module):
    def __init__(self, Fdim: int, Gdim: int, hidden: int = 64, dropout: float = 0.2):
        super().__init__()
        self.hidden = hidden
        self.net = nn.Sequential(
            nn.Linear(Fdim + Gdim, hidden), nn.GELU(), nn.Dropout(dropout),
            nn.Linear(hidden, hidden), nn.GELU(), nn.Dropout(dropout),
            nn.Linear(hidden, 1),
        )

    def forward(self, f: Tensor, ctx: Tensor) -> Tensor:
        b, k, _ = f.shape
        x = torch.cat([f, ctx.unsqueeze(1).expand(b, k, ctx.shape[-1])], dim=-1)
        return self.net(x).squeeze(-1)


class ObsRanker(nn.Module):
    """候选特征 + 由 obs 实体记录经小 Transformer 得到的 CLS 上下文。"""

    def __init__(self, Fdim: int, d: int = 64, layers: int = 1, heads: int = 4, dropout: float = 0.2,
                 hidden: int = 64):
        super().__init__()
        self.enc = bc_v0.ObsEncoder(d=d, layers=layers, heads=heads, dropout=dropout)
        self.net = nn.Sequential(
            nn.Linear(Fdim + d, hidden), nn.GELU(), nn.Dropout(dropout),
            nn.Linear(hidden, hidden), nn.GELU(), nn.Dropout(dropout),
            nn.Linear(hidden, 1),
        )

    def forward(self, f: Tensor, ctx: Tensor, obs: Optional[dict[str, Tensor]] = None) -> Tensor:
        z = self.enc(obs["kind"], obs["ids"], obs["zones"], obs["feats"], obs["mask"], obs["glob"])
        b, k, _ = f.shape
        x = torch.cat([f, z.unsqueeze(1).expand(b, k, z.shape[-1])], dim=-1)
        return self.net(x).squeeze(-1)


# ---------------------------------------------------------------------------
# obs → 张量（给 ObsRanker 用；按 bc_v0 的实体编码，与 bc_v0 同口径）
# ---------------------------------------------------------------------------


def obs_to_entities(obs_entities: list[dict]) -> dict[str, np.ndarray]:
    n = len(obs_entities)
    kind = np.zeros(n, dtype=np.int64)
    ids = np.zeros(n, dtype=np.int64)
    zones = np.zeros(n, dtype=np.int64)
    feats = np.zeros((n, bc_v0.FEAT_DIM), dtype=np.float32)
    for i, e in enumerate(obs_entities):
        kind[i] = bc_v0.KIND_INDEX.get(e["kind"], bc_v0.KIND_VOCAB - 1)
        zones[i] = bc_v0.ZONE_INDEX.get(e["zone"], bc_v0.ZONE_VOCAB - 1)
        ids[i] = bc_v0.id_bucket(e["id"])
        feats[i, :bc_v0.N_AUX] = [bc_v0._scale_aux(v) for v in e["aux"][:bc_v0.N_AUX]]
        feats[i, bc_v0.N_AUX:] = np.asarray(e["nums"][:bc_v0.N_NUM], dtype=np.float32)
    return {"kind": kind, "ids": ids, "zones": zones, "feats": feats}


def collate_obs(ds: list[Decision], device: torch.device) -> dict[str, Tensor]:
    enc = [obs_to_entities(d.obs_entities) for d in ds]
    b = len(ds)
    nmax = max(1, max(len(x["kind"]) for x in enc))
    kind = np.zeros((b, nmax), dtype=np.int64)
    ids = np.zeros((b, nmax), dtype=np.int64)
    zones = np.zeros((b, nmax), dtype=np.int64)
    feats = np.zeros((b, nmax, bc_v0.FEAT_DIM), dtype=np.float32)
    mask = np.zeros((b, nmax), dtype=bool)
    for i, x in enumerate(enc):
        n = len(x["kind"])
        kind[i, :n] = x["kind"]; ids[i, :n] = x["ids"]; zones[i, :n] = x["zones"]
        feats[i, :n] = x["feats"]; mask[i, :n] = True
    return {
        "kind": torch.from_numpy(kind).to(device), "ids": torch.from_numpy(ids).to(device),
        "zones": torch.from_numpy(zones).to(device), "feats": torch.from_numpy(feats).to(device),
        "mask": torch.from_numpy(mask).to(device),
        "glob": torch.from_numpy(np.stack([d.glob for d in ds])).to(device),
    }


# ---------------------------------------------------------------------------
# 训练 / 评估
# ---------------------------------------------------------------------------


@dataclass
class FitCfg:
    model: str = "mlp"          # linear | mlp | obs
    epochs: int = 200
    batch_size: int = 16
    lr: float = 3e-3
    weight_decay: float = 0.05
    dropout: float = 0.2
    hidden: int = 64
    grad_clip: float = 1.0


def _std_stats(x: np.ndarray, mask: np.ndarray | None = None) -> tuple[np.ndarray, np.ndarray]:
    """按特征算 mean/std（只用训练折；候选特征只统计 mask 内的行）。"""
    if mask is not None:
        x = x[mask]
    else:
        x = x.reshape(-1, x.shape[-1])
    mean = x.mean(0)
    std = x.std(0)
    std = np.where(std < 1e-6, 1.0, std)
    return mean.astype(np.float32), std.astype(np.float32)


def _apply(x: np.ndarray, mean: np.ndarray, std: np.ndarray) -> np.ndarray:
    return ((x - mean) / std).astype(np.float32)


def make_tensors(ds: list[Decision], f: np.ndarray, mask: np.ndarray, y: np.ndarray,
                 ctx: np.ndarray, f_mean, f_std, g_mean, g_std, device: torch.device,
                 with_obs: bool) -> dict[str, Any]:
    d = {
        "f": torch.from_numpy(_apply(f, f_mean, f_std)).to(device),
        "ctx": torch.from_numpy(_apply(ctx, g_mean, g_std)).to(device),
        "mask": torch.from_numpy(mask).to(device),
        "y": torch.from_numpy(y).to(device),
    }
    if with_obs:
        d["obs"] = collate_obs(ds, device)
    return d


def _forward(model: nn.Module, d: dict[str, Any], kind: str) -> Tensor:
    if kind == "obs":
        return model(d["f"], d["ctx"], d["obs"])
    return model(d["f"], d["ctx"])


def train_ranker(kind: str, tr: dict[str, Any], cfg: FitCfg, seed: int, device: torch.device) -> tuple[nn.Module, dict]:
    torch.manual_seed(seed)
    random.seed(seed)
    Fdim = tr["f"].shape[-1]
    Gdim = tr["ctx"].shape[-1]
    if kind == "linear":
        model: nn.Module = LinearRanker(Fdim)
    elif kind == "mlp":
        model = MLPRanker(Fdim, Gdim, hidden=cfg.hidden, dropout=cfg.dropout)
    elif kind == "obs":
        model = ObsRanker(Fdim, dropout=cfg.dropout, hidden=cfg.hidden)
    else:
        raise ValueError(kind)
    model.to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.weight_decay)
    n = tr["y"].shape[0]
    gen = torch.Generator().manual_seed(seed)
    last_loss = float("nan")
    for epoch in range(cfg.epochs):
        model.train()
        perm = torch.randperm(n, generator=gen).to(device)
        tot, nb = 0.0, 0
        for i in range(0, n, cfg.batch_size):
            idx = perm[i:i + cfg.batch_size]
            if len(idx) < 2:
                continue
            sub = {"f": tr["f"][idx], "ctx": tr["ctx"][idx], "mask": tr["mask"][idx], "y": tr["y"][idx]}
            if "obs" in tr:
                sub["obs"] = {k: v[idx] for k, v in tr["obs"].items()}
            scores = _forward(model, sub, kind)
            scores = scores.masked_fill(~sub["mask"], -1e9)
            loss = F.cross_entropy(scores, sub["y"])
            opt.zero_grad(set_to_none=True)
            loss.backward()
            if cfg.grad_clip > 0:
                nn.utils.clip_grad_norm_(model.parameters(), cfg.grad_clip)
            opt.step()
            tot += float(loss.detach())
            nb += 1
        last_loss = tot / max(nb, 1)
    return model, {"train_loss": last_loss, "n_params": sum(p.numel() for p in model.parameters())}


@torch.no_grad()
def scores_of(model: nn.Module, d: dict[str, Any], kind: str) -> np.ndarray:
    model.eval()
    return _forward(model, d, kind).cpu().numpy()


def top1(scores: np.ndarray, mask: np.ndarray, y: np.ndarray) -> np.ndarray:
    s = np.where(mask, scores, -1e9)
    pred = s.argmax(-1)
    return (pred == y).astype(np.float32)


# ---------------------------------------------------------------------------
# 基线（确定性启发式；并列时按均匀随机打破 → 期望准确率）
# ---------------------------------------------------------------------------


def expected_pick_acc(score: np.ndarray, mask: np.ndarray, y: int) -> float:
    s = np.where(mask, score, -np.inf)
    mx = s.max()
    win = np.flatnonzero(s == mx)
    return 1.0 / len(win) if y in win else 0.0


def baseline_scores(ds: list[Decision], extras: dict[str, np.ndarray], name: str) -> np.ndarray:
    if name == "cheapest":
        return -extras["price"]
    if name == "most_expensive":
        return extras["price"]
    if name == "highest_tier":
        return extras["tier"]
    if name == "bond_active":
        return extras["carried_active"]
    if name == "bond_gap":
        g = extras["gap_min"]
        return np.where(g > 0, -g, -1e9)     # 越小越接近下一档
    if name == "owned_base":
        return extras["owned_base"]
    if name == "completes_merge":
        return extras["completes_merge"]
    if name == "atk":
        return extras["st_atk"]
    if name == "maxhp":
        return extras["st_maxHp"]
    if name == "rarity":
        return extras["rarity"]
    if name == "owned_id":                       # 已有同名（同 chessId）的份数
        return extras["owned_id"]
    if name == "prefer_item":                    # 商店里优先买道具
        return extras["is_item"]
    if name == "merges_low":                     # 合成所需份数越少越优先
        return -extras["merges"]
    if name == "gap_small":                      # 携带的盟约里，离下一个阈值最近的那个
        g = extras["gap_min"]
        return np.where(g > 0, -g, -1e9)
    if name == "block":                          # 阻挡数最高
        return extras["st_blockCnt"]
    if name == "cost":                           # 部署费用最高
        return extras["st_cost"]
    raise KeyError(name)


BASELINES = ["cheapest", "most_expensive", "highest_tier", "bond_active", "bond_gap",
             "owned_base", "owned_id", "completes_merge", "prefer_item", "merges_low", "gap_small",
             "atk", "maxhp", "block", "cost", "rarity"]


def evaluate_baselines(ds: list[Decision], extras: dict[str, np.ndarray]) -> dict[str, dict]:
    n = len(ds)
    res: dict[str, dict] = {}
    mask = np.zeros(extras["tier"].shape, dtype=bool)
    for i, d in enumerate(ds):
        mask[i, :len(d.cands)] = True
    res["uniform"] = {"acc": float(np.mean([1.0 / len(d.cands) for d in ds])), "per": None}
    # 多数槽位下标（训练折里真人最常点的那个下标）——按 fold 单独算，不在这里
    for name in BASELINES:
        sc = baseline_scores(ds, extras, name)
        accs = [expected_pick_acc(sc[i, :len(d.cands)], mask[i, :len(d.cands)], d.chosen) for i, d in enumerate(ds)]
        res[name] = {"acc": float(np.mean(accs)), "per": accs}
    return res


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------


def wilson(k: int, n: int, z: float = 1.959963984540054) -> tuple[float, float]:
    if n == 0:
        return float("nan"), float("nan")
    p = k / n
    den = 1 + z * z / n
    c = (p + z * z / (2 * n)) / den
    h = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return c - h, c + h


@dataclass
class Cfg:
    epochs: int = 200
    seeds: list[int] = field(default_factory=lambda: [0, 1, 2])
    batch_size: int = 16
    lr: float = 3e-3
    linear_lr: float = 3e-2
    weight_decay: float = 0.05
    linear_wd: float = 0.02
    dropout: float = 0.2
    hidden: int = 64
    device: str = "auto"


def run_task(task: str, ds: list[Decision], cfg: Cfg, device: torch.device) -> dict[str, Any]:
    print(f"\n===== {task}（n={len(ds)}）=====")
    f_all, mask, y, names, extras = featurize(ds)
    ctx_all = context_features(ds)
    Fdim, Gdim = f_all.shape[-1], ctx_all.shape[-1]
    print(f"特征：候选 {Fdim} 维 + 上下文 {Gdim} 维；候选数 K ∈ {sorted(set(len(d.cands) for d in ds))}")

    seeds = [s for s in SEED_ORDER if any(d.seed == s for d in ds)]   # 实际参与留一的局
    # 基线（确定性 + 均匀）——OOF 之外的整表参考（不依赖训练折，除了多数槽位）
    base_all = evaluate_baselines(ds, extras)
    # 多数槽位下标基线（按 LOTO：用训练折里真人最常点的 slot 下标）
    maj_slot_hit = []
    for s in seeds:
        tr = [d for d in ds if d.seed != s]
        va_idx = [i for i, d in enumerate(ds) if d.seed == s]
        cnt = collections.Counter(d.cands[d.chosen].slot for d in tr)
        maj = cnt.most_common(1)[0][0]
        for i in va_idx:
            d = ds[i]
            maj_slot_hit.append(1.0 if d.cands[d.chosen].slot == maj else 0.0)

    out: dict[str, Any] = {
        "task": task, "n": len(ds), "feature_names_cand": names,
        "n_features_cand": Fdim, "n_features_ctx": Gdim,
        "by_seed": {s: sum(1 for d in ds if d.seed == s) for s in seeds},
        "chosen_slot_dist": dict(sorted(collections.Counter(d.cands[d.chosen].slot for d in ds).items())),
        "k_dist": dict(sorted(collections.Counter(len(d.cands) for d in ds).items())),
        "uniform": base_all["uniform"]["acc"],
        "majority_slot": float(np.mean(maj_slot_hit)),
        "baselines": {k: v["acc"] for k, v in base_all.items()},
        "folds": {}, "models": {},
    }
    print("基线（全表，确定性基线的期望准确率；uniform=mean(1/K)）：")
    print("  uniform=%.3f  majority_slot=%.3f  " % (out["uniform"], out["majority_slot"]) +
          "  ".join(f"{k}={v:.3f}" for k, v in out["baselines"].items() if k != "uniform"))

    model_kinds = ["linear", "lin5", "mlp", "obs"]
    # lin5 = 5 特征的可解释线性规则（v0 里事后手算的那条；v1 起进主表、同折同预算）
    lin5_cols = LIN5_COLS[task]
    oof: dict[str, list[float]] = {k: [] for k in model_kinds}       # seed-0 的逐样本对错
    fold_acc: dict[str, dict[str, list[float]]] = {k: {} for k in model_kinds}
    fitacc: dict[str, dict[str, float]] = {k: {} for k in model_kinds}
    for s in seeds:
        tr_idx = [i for i, d in enumerate(ds) if d.seed != s]
        va_idx = [i for i, d in enumerate(ds) if d.seed == s]
        tr_ds = [ds[i] for i in tr_idx]
        va_ds = [ds[i] for i in va_idx]
        g_mean, g_std = _std_stats(ctx_all[tr_idx])
        for kind in model_kinds:
            is_lin = kind in ("linear", "lin5")
            if kind == "lin5":
                f_use = f_all[:, :, [names.index(c) for c in lin5_cols]]
            else:
                f_use = f_all
            f_mean, f_std = _std_stats(f_use[tr_idx], mask[tr_idx])
            fc = FitCfg(model="linear" if is_lin else kind, epochs=cfg.epochs if not is_lin else 300,
                        batch_size=cfg.batch_size if not is_lin else 64,
                        lr=cfg.lr if not is_lin else cfg.linear_lr,
                        weight_decay=cfg.weight_decay if not is_lin else cfg.linear_wd,
                        dropout=cfg.dropout, hidden=cfg.hidden)
            accs, fits = [], []
            for si, ms in enumerate(cfg.seeds):
                if is_lin and si > 0:
                    continue                   # 线性模型对初始化不敏感，跑一个种子就够
                tr_t = make_tensors(tr_ds, f_use[tr_idx], mask[tr_idx], y[tr_idx], ctx_all[tr_idx],
                                    f_mean, f_std, g_mean, g_std, device, with_obs=(kind == "obs"))
                va_t = make_tensors(va_ds, f_use[va_idx], mask[va_idx], y[va_idx], ctx_all[va_idx],
                                    f_mean, f_std, g_mean, g_std, device, with_obs=(kind == "obs"))
                model, info = train_ranker("linear" if kind == "lin5" else kind, tr_t, fc, ms, device)
                sc = scores_of(model, va_t, "linear" if kind == "lin5" else kind)
                ok = top1(sc, mask[va_idx], y[va_idx])
                accs.append(float(ok.mean()))
                fit_s = scores_of(model, tr_t, "linear" if kind == "lin5" else kind)
                fits.append(float(top1(fit_s, mask[tr_idx], y[tr_idx]).mean()))
                if si == 0:
                    oof[kind].extend(ok.tolist())
            fold_acc[kind][s] = accs
            fitacc[kind][s] = float(np.mean(fits))
            print(f"  [val={s}] {kind:6s} acc={np.mean(accs):.3f}" +
                  (f" ± {np.std(accs, ddof=1):.3f}" if len(accs) > 1 else "") +
                  f"  (train fit {np.mean(fits):.3f})")
        # major slot baseline per fold
        cnt = collections.Counter(d.cands[d.chosen].slot for d in tr_ds)
        maj = cnt.most_common(1)[0][0]
        out["folds"].setdefault(s, {})["majority_slot"] = float(np.mean([1.0 if d.cands[d.chosen].slot == maj else 0.0 for d in va_ds]))
        out["folds"][s]["n_val"] = len(va_ds)

    print(f"\n模型 OOF（{len(seeds)} 折拼接，seed-0 模型）：")
    for kind in model_kinds:
        ok = np.asarray(oof[kind])
        k = int(ok.sum()); n = len(ok)
        lo, hi = wilson(k, n)
        out["models"][kind] = {
            "oof_acc": float(ok.mean()), "ci95": [lo, hi], "n": n,
            "per_fold": {s: {"mean": float(np.mean(v)), "std": float(np.std(v, ddof=1)) if len(v) > 1 else 0.0,
                             "runs": v} for s, v in fold_acc[kind].items()},
            "train_fit": fitacc[kind],
        }
        print(f"  {kind:6s} acc={ok.mean():.3f} 95%CI[{lo:.3f},{hi:.3f}]  per-fold " +
              " ".join(f"{s}={np.mean(fold_acc[kind][s]):.3f}" for s in seeds))
    out["oof_correct"] = {k: [float(x) for x in v] for k, v in oof.items()}

    # 逐样本基线正确向量（用于配对比较 / bootstrap）
    base_correct = {}
    mask2 = np.zeros(extras["tier"].shape, dtype=bool)
    for i, d in enumerate(ds):
        mask2[i, :len(d.cands)] = True
    for name in BASELINES:
        sc = baseline_scores(ds, extras, name)
        base_correct[name] = [expected_pick_acc(sc[i, :len(d.cands)], mask2[i, :len(d.cands)], ds[i].chosen)
                              for i in range(len(ds))]
    base_correct["uniform"] = [1.0 / len(d.cands) for d in ds]
    base_correct["majority_slot"] = maj_slot_hit
    out["baseline_per_decision"] = base_correct

    # 配对 bootstrap：模型(seed-0) 与每个基线的准确率差
    rng = np.random.default_rng(12345)
    n = len(ds)
    idxs = rng.integers(0, n, size=(3000, n))
    diffs: dict[str, list[float]] = {}
    for kind in model_kinds:
        m = np.asarray(oof[kind])
        for bname, bvec in base_correct.items():
            b = np.asarray(bvec)
            d = [(m[idxs[j]] - b[idxs[j]]).mean() for j in range(len(idxs))]
            diffs.setdefault(kind, {})[bname] = [float(np.percentile(d, 2.5)), float(np.percentile(d, 97.5)),
                                                 float((m - b).mean())]
    out["bootstrap_diff_ci"] = diffs
    best_base = max(base_correct, key=lambda k: float(np.mean(base_correct[k])))
    print(f"\n最佳基线: {best_base} ({np.mean(base_correct[best_base]):.3f})")
    for kind in model_kinds:
        lo, hi, d = diffs[kind][best_base]
        print(f"  {kind:6s} − {best_base}: Δ={d:+.3f} bootstrap 95%CI[{lo:+.3f},{hi:+.3f}]")
    out["best_baseline"] = best_base
    return out


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="候选打分 v0/v1：干员购买 / 奖励选择的行为克隆（按 seed 留一）")
    ap.add_argument("--epochs", type=int, default=200)
    ap.add_argument("--seeds", default="0,1,2")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--out", default=os.path.join(OUT_DIR, "results.json"))
    ap.add_argument("--tasks", default="buy,reward")
    ap.add_argument("--seed-subset", default="",
                    help="只用这些录制局（逗号分隔），默认全部 6 局。用于 n 局 vs n+1 局的对照")
    ap.add_argument("--data-dir", default="", help="覆盖数据表目录（默认 data/versions/act3autochess-v3_1_1）")
    args = ap.parse_args(argv)
    device = torch.device("cuda" if (args.device == "auto" and torch.cuda.is_available()) else
                          ("cpu" if args.device == "auto" else args.device))
    print(f"torch {torch.__version__} device={device}")
    print(f"数据表: {DATA_DIR}（版本 {DATA_VERSION}，{len(_CHESS)} chess / {len(_ITEMS)} items / "
          f"{len(BOND_IDS)} bonds）；录制 manifest 版本应为 {GAME_VERSION}")
    cfg = Cfg(epochs=args.epochs, seeds=[int(s) for s in args.seeds.split(",") if s.strip()],
              device=args.device)
    seeds = [s.strip() for s in args.seed_subset.split(",") if s.strip()] or list(SEED_ORDER)
    for s in seeds:
        if s not in SEED_FILES:
            raise SystemExit(f"未知 seed: {s}（可用 {sorted(SEED_FILES)}）")
    t0 = time.time()
    decisions = build_decisions(seeds=seeds)
    results: dict[str, Any] = {"cfg": {"epochs": cfg.epochs, "seeds": cfg.seeds, "hidden": cfg.hidden,
                                       "dropout": cfg.dropout, "lr_mlp": cfg.lr, "lr_linear": cfg.linear_lr},
                               "data_version": DATA_VERSION, "game_version": GAME_VERSION,
                               "data_dir": DATA_DIR, "record_seeds": seeds,
                               "data_tables": {"chess": len(_CHESS), "items": len(_ITEMS),
                                               "bonds": len(BOND_IDS)},
                               "lin5_cols": LIN5_COLS,
                               "tasks": {}}
    for task in [t.strip() for t in args.tasks.split(",") if t.strip()]:
        results["tasks"][task] = run_task(task, decisions[task], cfg, device)
    results["seconds"] = round(time.time() - t0, 1)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(results, fh, ensure_ascii=False)
    print(f"\n结果写入 {args.out}（{results['seconds']}s）")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
