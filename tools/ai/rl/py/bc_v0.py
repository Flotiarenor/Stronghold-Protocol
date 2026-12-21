"""bc_v0 —— 从真人示范（浏览器录制 intent）做第一次行为克隆试水。

口径（见 NOTES-bc-v0.md 的完整讨论）：
  输入 = intent 行里的 obs（sp-obs/1：实体记录序列 + globals 48 维）
  输出 = 1) 意图类型分类（t，14 类，softmax）
         2) 参数头：g.buy 的 slot（6 类）、g.reward 的 idx（3 类），只在对应类型的样本上计损失
  验证 = 按 seed 留一（LOTO）：2 局训、第 3 局验，三折轮换；同一局的行绝不跨侧。
  每个 fold 用 3 个初始化种子重复，报 mean ± std（样本只有 ~920 条，方差必须报）。

基线：
  - 多数类（训练折里最常见的 t）
  - 按 round 条件化的多数类（round 计数 + 先验平滑，α=2，固定不调）
  - 仅 globals 的 MLP（线性/小 MLP，无实体记录）：用来回答「实体记录有没有带来增益」

用法：
  python bc_v0.py                 # 全流程：三折 × 3 seed，≈1-2 分钟（GPU）
  python bc_v0.py --epochs 40 --seeds 0,1
"""

from __future__ import annotations

import argparse
import collections
import json
import math
import os
import random
import time
from dataclasses import dataclass, field
from typing import Any, Optional

import numpy as np
import torch
from torch import Tensor, nn
from torch.nn import functional as F

HERE = os.path.dirname(os.path.abspath(__file__))
RL_ROOT = os.path.dirname(HERE)                      # tools/ai/rl
OUT_DIR = os.path.join(RL_ROOT, "out", "bc-v0")
REC_DIR = os.path.join(RL_ROOT, "out", "browser-recorder")

# 指定的三局：1080→001、1012→001、1035→002（1035 的 001 是 0 回合空局）
SEED_FILES = {
    "1080": "attempt-001.jsonl",
    "1012": "attempt-001.jsonl",
    "1035": "attempt-002.jsonl",
}
# 顺序固定：t 的词汇表（实际出现 14 种）
TYPES = ["g.move", "g.buy", "g.refresh", "g.unitStats", "g.equip", "g.sell", "g.reward",
         "g.ready", "g.freeze", "g.levelUp", "g.choice", "g.infoReady", "g.band", "g.diyBring"]
TYPE_INDEX = {t: i for i, t in enumerate(TYPES)}
# 两类「非决策」意图：流程推进（进场/选带/带DIY）与查看单位数据。分析里会单独剔除它们再看一次。
FLOW_TYPES = {"g.infoReady", "g.band", "g.diyBring"}
INSPECT_TYPES = {"g.unitStats"}
NON_DECISION = FLOW_TYPES | INSPECT_TYPES

KINDS = ["chess", "item", "token", "bond", "band", "bounty", "effect", "shopSlot", "offer"]
ZONES = ["board", "hand", "temp", "shop", "offer", "stack"]
KIND_INDEX = {k: i + 2 for i, k in enumerate(KINDS)}   # 0=pad, 1=cls, 2..10=kinds, 11=unknown
ZONE_INDEX = {z: i + 1 for i, z in enumerate(ZONES)}   # 0=pad, 1..6, 7=unknown
KIND_VOCAB = 12
ZONE_VOCAB = 8
ID_BUCKETS = 2048
N_AUX = 6
N_NUM = 36
N_GLOBAL = 48
FEAT_DIM = N_AUX + N_NUM
BUY_SLOTS = 6       # 实测 slot ∈ 0..5
REWARD_IDX = 3      # 实测 idx ∈ 0..2


# ---------------------------------------------------------------------------
# 数据
# ---------------------------------------------------------------------------


def stable_hash(text: str) -> int:
    """FNV-1a 32-bit，跨进程稳定（id 字符串 → 哈希桶；不用 Python 的 hash()）。"""
    h = 0x811C9DC5
    for b in text.encode("utf-8"):
        h ^= b
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


def id_bucket(s: str) -> int:
    return 1 + stable_hash(s) % (ID_BUCKETS - 1)


def _scale_aux(x: float) -> float:
    """aux 是离散整数列（实测 -1..38），sign*log1p(|x|)/2 压一下；nums 已在 [-4,4]。"""
    v = math.copysign(math.log1p(abs(float(x))), float(x)) / 2.0
    return max(-6.0, min(6.0, v))


@dataclass
class Example:
    seed: str
    t: int                 # 意图类型 index
    round: int
    phase: str
    step: int
    kind: np.ndarray       # int64[N]
    ids: np.ndarray        # int64[N]
    zones: np.ndarray      # int64[N]
    feats: np.ndarray      # float32[N, 42]
    glob: np.ndarray       # float32[48]
    buy_slot: int = -1     # g.buy 的 args.slot，否则 -1
    reward_idx: int = -1   # g.reward 的 args.idx，否则 -1
    t_name: str = ""


def read_examples(data_dir: str = REC_DIR, seeds: Optional[dict[str, str]] = None) -> list[Example]:
    seeds = seeds or SEED_FILES
    out: list[Example] = []
    for seed, fn in seeds.items():
        path = os.path.join(data_dir, f"seed-{seed}", "attempts", fn)
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                o = json.loads(line)
                # 只取 accepted 且未回滚的 intent
                if o.get("kind") != "intent" or not o.get("accepted") or o.get("discarded"):
                    continue
                obs = o.get("obs")
                if not obs:
                    continue
                t = o["t"]
                if t not in TYPE_INDEX:          # 规格外的类型：不该出现，出现就大声跳过
                    raise KeyError(f"未登记的 intent 类型: {t}")
                ents = obs["entities"]
                n = len(ents)
                kind = np.zeros(n, dtype=np.int64)
                ids = np.zeros(n, dtype=np.int64)
                zones = np.zeros(n, dtype=np.int64)
                feats = np.zeros((n, FEAT_DIM), dtype=np.float32)
                for i, e in enumerate(ents):
                    kind[i] = KIND_INDEX.get(e["kind"], KIND_VOCAB - 1)
                    zones[i] = ZONE_INDEX.get(e["zone"], ZONE_VOCAB - 1)
                    ids[i] = id_bucket(e["id"])
                    aux = e["aux"]
                    feats[i, :N_AUX] = [_scale_aux(v) for v in aux[:N_AUX]]
                    feats[i, N_AUX:] = np.asarray(e["nums"][:N_NUM], dtype=np.float32)
                args = o.get("args") or {}
                out.append(Example(
                    seed=seed, t=TYPE_INDEX[t], round=int(o.get("round", 0)),
                    phase=str(o.get("phase", "")), step=int(o.get("step", 0)),
                    kind=kind, ids=ids, zones=zones, feats=feats,
                    glob=np.asarray(obs["globals"], dtype=np.float32),
                    buy_slot=int(args["slot"]) if t == "g.buy" and "slot" in args else -1,
                    reward_idx=int(args["idx"]) if t == "g.reward" and "idx" in args else -1,
                    t_name=t,
                ))
    return out


def collate(exs: list[Example], device: torch.device) -> dict[str, Tensor]:
    """把一个 batch 的变长实体记录 pad 到批内最大长度。"""
    b = len(exs)
    n_max = max(1, max(len(e.kind) for e in exs))
    kind = np.zeros((b, n_max), dtype=np.int64)
    ids = np.zeros((b, n_max), dtype=np.int64)
    zones = np.zeros((b, n_max), dtype=np.int64)
    feats = np.zeros((b, n_max, FEAT_DIM), dtype=np.float32)
    mask = np.zeros((b, n_max), dtype=bool)
    for i, e in enumerate(exs):
        n = len(e.kind)
        kind[i, :n] = e.kind
        ids[i, :n] = e.ids
        zones[i, :n] = e.zones
        feats[i, :n] = e.feats
        mask[i, :n] = True
    return {
        "kind": torch.from_numpy(kind).to(device),
        "ids": torch.from_numpy(ids).to(device),
        "zones": torch.from_numpy(zones).to(device),
        "feats": torch.from_numpy(feats).to(device),
        "mask": torch.from_numpy(mask).to(device),
        "glob": torch.from_numpy(np.stack([e.glob for e in exs])).to(device),
        "t": torch.tensor([e.t for e in exs], dtype=torch.long, device=device),
        "buy": torch.tensor([e.buy_slot for e in exs], dtype=torch.long, device=device),
        "reward": torch.tensor([e.reward_idx for e in exs], dtype=torch.long, device=device),
    }


# ---------------------------------------------------------------------------
# 模型：实体记录 Transformer + CLS（globals）→ 类型头 + 参数头
# ---------------------------------------------------------------------------


class _Block(nn.Module):
    """pre-norm Transformer 层（与 model.py 的写法同构，独立一份避免互相牵连）。"""

    def __init__(self, d: int, heads: int, mult: float, dropout: float):
        super().__init__()
        self.heads = heads
        self.head_dim = d // heads
        self.ln1 = nn.LayerNorm(d)
        self.qkv = nn.Linear(d, 3 * d)
        self.proj = nn.Linear(d, d)
        self.ln2 = nn.LayerNorm(d)
        hidden = int(round(mult * d))
        self.mlp = nn.Sequential(nn.Linear(d, hidden), nn.GELU(), nn.Dropout(dropout), nn.Linear(hidden, d))
        self.drop = nn.Dropout(dropout)

    def forward(self, x: Tensor, keep: Tensor) -> Tensor:
        b, n, d = x.shape
        qkv = self.qkv(self.ln1(x)).reshape(b, n, 3, self.heads, self.head_dim).permute(2, 0, 3, 1, 4)
        q, k, v = qkv[0], qkv[1], qkv[2]
        a = F.scaled_dot_product_attention(q, k, v, attn_mask=keep, dropout_p=self.drop.p if self.training else 0.0)
        x = x + self.drop(self.proj(a.transpose(1, 2).reshape(b, n, d)))
        x = x + self.drop(self.mlp(self.ln2(x)))
        return x


class ObsEncoder(nn.Module):
    """obs → CLS 表示。记录 token = kind_emb + id_emb(哈希桶) + zone_emb + feat_mlp(aux+nums) + pos_emb；
    CLS token = globals_mlp(globals 48) + cls_emb，放在位置 0，过同一组 Transformer 层。"""

    def __init__(self, d: int = 96, layers: int = 2, heads: int = 4, dropout: float = 0.15,
                 max_records: int = 96, ffn_mult: float = 4.0):
        super().__init__()
        self.kind_emb = nn.Embedding(KIND_VOCAB, d, padding_idx=0)
        self.id_emb = nn.Embedding(ID_BUCKETS, d, padding_idx=0)
        self.zone_emb = nn.Embedding(ZONE_VOCAB, d, padding_idx=0)
        self.feat_mlp = nn.Sequential(nn.Linear(FEAT_DIM, d), nn.GELU(), nn.Linear(d, d))
        self.glob_mlp = nn.Sequential(nn.Linear(N_GLOBAL, d), nn.GELU(), nn.Linear(d, d))
        self.pos_emb = nn.Embedding(max_records + 1, d)
        self.ln_in = nn.LayerNorm(d)
        self.blocks = nn.ModuleList([_Block(d, heads, ffn_mult, dropout) for _ in range(layers)])
        self.ln_out = nn.LayerNorm(d)
        self.drop = nn.Dropout(dropout)

    def forward(self, kind: Tensor, ids: Tensor, zones: Tensor, feats: Tensor, mask: Tensor, glob: Tensor) -> Tensor:
        b, n = kind.shape
        ent = self.kind_emb(kind) + self.id_emb(ids) + self.zone_emb(zones) + self.feat_mlp(feats)
        pos = torch.arange(1, n + 1, device=kind.device).unsqueeze(0).expand(b, n)
        ent = ent + self.pos_emb(pos)
        cls = (self.glob_mlp(glob) + self.pos_emb(torch.zeros(1, dtype=torch.long, device=kind.device))).unsqueeze(1)
        x = torch.cat([cls, ent], dim=1)
        x = self.ln_in(x)
        keep = torch.cat([torch.ones(b, 1, dtype=torch.bool, device=kind.device), mask], dim=1)[:, None, None, :]
        for blk in self.blocks:
            x = blk(x, keep)
        return self.ln_out(x)[:, 0]


class BCModel(nn.Module):
    def __init__(self, d: int = 96, layers: int = 2, heads: int = 4, dropout: float = 0.15):
        super().__init__()
        self.enc = ObsEncoder(d=d, layers=layers, heads=heads, dropout=dropout)
        self.type_head = nn.Linear(d, len(TYPES))
        self.buy_head = nn.Linear(d, BUY_SLOTS)
        self.reward_head = nn.Linear(d, REWARD_IDX)

    def forward(self, batch: dict[str, Tensor]) -> dict[str, Tensor]:
        z = self.enc(batch["kind"], batch["ids"], batch["zones"], batch["feats"], batch["mask"], batch["glob"])
        return {"type": self.type_head(z), "buy": self.buy_head(z), "reward": self.reward_head(z), "z": z}


class ContextOnly(nn.Module):
    """消融：只看 globals（48 维）的 2 层 MLP，完全没有实体记录。"""

    def __init__(self, d: int = 96, dropout: float = 0.15):
        super().__init__()
        self.mlp = nn.Sequential(nn.Linear(N_GLOBAL, d), nn.GELU(), nn.Dropout(dropout),
                                 nn.Linear(d, d), nn.GELU(), nn.Dropout(dropout))
        self.type_head = nn.Linear(d, len(TYPES))
        self.buy_head = nn.Linear(d, BUY_SLOTS)
        self.reward_head = nn.Linear(d, REWARD_IDX)

    def forward(self, batch: dict[str, Tensor]) -> dict[str, Tensor]:
        z = self.mlp(batch["glob"])
        return {"type": self.type_head(z), "buy": self.buy_head(z), "reward": self.reward_head(z), "z": z}


# ---------------------------------------------------------------------------
# 训练 / 评估
# ---------------------------------------------------------------------------


@dataclass
class TrainCfg:
    epochs: int = 60
    batch_size: int = 32
    lr: float = 1e-3
    weight_decay: float = 0.05
    label_smoothing: float = 0.05
    arg_weight: float = 0.3
    grad_clip: float = 1.0
    d_model: int = 96
    layers: int = 2
    heads: int = 4
    dropout: float = 0.15


def set_seed(seed: int) -> None:
    random.seed(seed)
    np.random.seed(seed)
    torch.manual_seed(seed)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(seed)


def loss_fn(out: dict[str, Tensor], b: dict[str, Tensor], cfg: TrainCfg) -> tuple[Tensor, dict[str, float]]:
    lt = F.cross_entropy(out["type"], b["t"], label_smoothing=cfg.label_smoothing)
    buy_m = b["buy"] >= 0
    rew_m = b["reward"] >= 0
    lb = F.cross_entropy(out["buy"][buy_m], b["buy"][buy_m]) if buy_m.any() else out["buy"].sum() * 0.0
    lr_ = F.cross_entropy(out["reward"][rew_m], b["reward"][rew_m]) if rew_m.any() else out["reward"].sum() * 0.0
    total = lt + cfg.arg_weight * (lb + lr_)
    return total, {"type": float(lt), "buy": float(lb), "reward": float(lr_)}


def train_model(kind: str, tr: list[Example], va: list[Example], cfg: TrainCfg, seed: int,
                device: torch.device, verbose: bool = False) -> dict[str, Any]:
    set_seed(seed)
    model: nn.Module = BCModel(cfg.d_model, cfg.layers, cfg.heads, cfg.dropout) if kind == "obs" \
        else ContextOnly(cfg.d_model, cfg.dropout)
    model.to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=cfg.lr, weight_decay=cfg.weight_decay)
    n_params = sum(p.numel() for p in model.parameters())
    rng = random.Random(seed)
    history = []
    for epoch in range(cfg.epochs):
        model.train()
        order = list(range(len(tr)))
        rng.shuffle(order)
        tot = 0.0
        nb = 0
        for i in range(0, len(order), cfg.batch_size):
            idx = order[i:i + cfg.batch_size]
            if len(idx) < 2:
                continue
            b = collate([tr[j] for j in idx], device)
            out = model(b)
            loss, _ = loss_fn(out, b, cfg)
            opt.zero_grad(set_to_none=True)
            loss.backward()
            if cfg.grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), cfg.grad_clip)
            opt.step()
            tot += float(loss)
            nb += 1
        if verbose and (epoch + 1) % 10 == 0:
            m = evaluate(model, va, device)
            history.append({"epoch": epoch + 1, "train_loss": tot / max(nb, 1), "val_acc": m["acc"],
                            "val_macro_recall": m["macro_recall"]})
            print(f"    epoch {epoch + 1:3d} train_loss={tot / max(nb, 1):.3f} val_acc={m['acc']:.3f} "
                  f"val_macro_recall={m['macro_recall']:.3f}", flush=True)
    m = evaluate(model, va, device)
    m["n_params"] = n_params
    m["history"] = history
    return m


@torch.no_grad()
def evaluate(model: nn.Module, exs: list[Example], device: torch.device) -> dict[str, Any]:
    model.eval()
    preds_t, preds_buy, preds_rew = [], [], []
    for i in range(0, len(exs), 128):
        chunk = exs[i:i + 128]
        b = collate(chunk, device)
        out = model(b)
        preds_t += out["type"].argmax(-1).cpu().tolist()
        preds_buy += out["buy"].argmax(-1).cpu().tolist()
        preds_rew += out["reward"].argmax(-1).cpu().tolist()
    buy_rows, rew_rows = [], []
    for gi, e in enumerate(exs):
        if e.buy_slot >= 0:
            buy_rows.append(gi)
        if e.reward_idx >= 0:
            rew_rows.append(gi)
    y = np.array([e.t for e in exs])
    p = np.array(preds_t)
    acc = float((y == p).mean())
    # per-class recall
    recalls = {}
    for ci, t in enumerate(TYPES):
        m = y == ci
        if m.sum() > 0:
            recalls[t] = float((p[m] == ci).mean())
    present = [TYPES[ci] for ci in sorted(set(y.tolist()))]
    macro_recall = float(np.mean([recalls[t] for t in present])) if present else 0.0
    buy_acc = float(np.mean([preds_buy[i] == exs[i].buy_slot for i in buy_rows])) if buy_rows else float("nan")
    rew_acc = float(np.mean([preds_rew[i] == exs[i].reward_idx for i in rew_rows])) if rew_rows else float("nan")
    # 决策类子集（去掉流程推进 + 查看）
    dec = [i for i, e in enumerate(exs) if e.t_name not in NON_DECISION]
    dec_acc = float((y[dec] == p[dec]).mean()) if dec else float("nan")
    return {"acc": acc, "macro_recall": macro_recall, "recalls": recalls, "pred": preds_t,
            "buy_acc": buy_acc, "reward_acc": rew_acc, "decision_acc": dec_acc,
            "n_val": len(exs), "n_buy": len(buy_rows), "n_reward": len(rew_rows),
            "n_decision": len(dec), "y": y.tolist()}


# ---------------------------------------------------------------------------
# 基线
# ---------------------------------------------------------------------------


def prior_counts(exs: list[Example]) -> np.ndarray:
    c = np.zeros(len(TYPES), dtype=np.float64)
    for e in exs:
        c[e.t] += 1
    return c


def baseline_majority(train: list[Example], val: list[Example]) -> dict[str, Any]:
    c = prior_counts(train)
    y = np.array([e.t for e in val])
    pred = np.full(len(val), int(c.argmax()))
    return {"acc": float((y == pred).mean()), "pred": pred.tolist()}


def baseline_round(train: list[Example], val: list[Example], alpha: float = 2.0) -> dict[str, Any]:
    """按 round 条件化：p(t|r) ∝ count(r,t) + α * prior(t)（先验 = 训练折的类频率）。
    phase 在 98% 的行里是 PREP，所以 (phase,round) 条件化与 round 几乎相同，不再单列。"""
    cg = prior_counts(train)
    prior = cg / cg.sum()
    by_round: dict[int, np.ndarray] = {}
    for e in train:
        by_round.setdefault(e.round, np.zeros(len(TYPES), dtype=np.float64))[e.t] += 1
    pred = []
    for e in val:
        cr = by_round.get(e.round)
        if cr is None:
            pred.append(int(cg.argmax()))
        else:
            pred.append(int(np.argmax(cr + alpha * prior)))
    y = np.array([e.t for e in val])
    return {"acc": float((y == np.array(pred)).mean()), "pred": pred}


# ---------------------------------------------------------------------------
# 评估工具
# ---------------------------------------------------------------------------


def confusion(y: list[int], p: list[int], n: int = len(TYPES)) -> np.ndarray:
    m = np.zeros((n, n), dtype=np.int64)
    for a, b in zip(y, p):
        m[a, b] += 1
    return m


def wilson(k: int, n: int, z: float = 1.96) -> tuple[float, float]:
    if n == 0:
        return (float("nan"), float("nan"))
    p = k / n
    den = 1 + z * z / n
    center = (p + z * z / (2 * n)) / den
    half = z * math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den
    return (center - half, center + half)


def fmt_pm(xs: list[float]) -> str:
    xs = [x for x in xs if x == x]
    if not xs:
        return "n/a"
    if len(xs) == 1:
        return f"{xs[0]:.3f}"
    m = sum(xs) / len(xs)
    s = math.sqrt(sum((x - m) ** 2 for x in xs) / (len(xs) - 1)) if len(xs) > 1 else 0.0
    return f"{m:.3f}±{s:.3f}"


def run(kinds: list[str], cfg: TrainCfg, model_seeds: list[int], device: torch.device,
        data_dir: str, out_dir: str, verbose: bool = True) -> dict[str, Any]:
    exs = read_examples(data_dir)
    by_seed = collections.defaultdict(list)
    for e in exs:
        by_seed[e.seed].append(e)
    seeds = sorted(by_seed)
    print(f"数据: {len(exs)} 条 accepted intent，来自 {len(seeds)} 局: " +
          ", ".join(f"{s}={len(by_seed[s])}" for s in seeds))
    results: dict[str, Any] = {"n": len(exs), "by_seed": {s: len(by_seed[s]) for s in seeds},
                               "types": TYPES, "folds": {}, "cfg": cfg.__dict__}
    oof_y: list[int] = []
    oof_p: dict[str, list[int]] = {k: [] for k in kinds}
    oof_p["majority"] = []
    oof_p["round"] = []
    oof_seed: list[str] = []
    for val_seed in seeds:
        va = by_seed[val_seed]
        tr = [e for e in exs if e.seed != val_seed]
        fold: dict[str, Any] = {"n_train": len(tr), "n_val": len(va)}
        fold["majority"] = baseline_majority(tr, va)["acc"]
        fold["round"] = baseline_round(tr, va)["acc"]
        oof_p["majority"] += baseline_majority(tr, va)["pred"]
        oof_p["round"] += baseline_round(tr, va)["pred"]
        for kind in kinds:
            accs, macro, buy, rew, dec = [], [], [], [], []
            last_pred = None
            for ms in model_seeds:
                t0 = time.time()
                m = train_model(kind, tr, va, cfg, ms, device, verbose=(verbose and ms == model_seeds[0]))
                dt = time.time() - t0
                accs.append(m["acc"]); macro.append(m["macro_recall"]); buy.append(m["buy_acc"])
                rew.append(m["reward_acc"]); dec.append(m["decision_acc"])
                if ms == model_seeds[0]:
                    last_pred = m["pred"]
                    fold.setdefault("history", {})[kind] = m["history"]
                    fold.setdefault("n_params", {})[kind] = m["n_params"]
                fold.setdefault("seconds", {})[kind] = round(dt, 1)
            fold[kind] = {"acc": accs, "macro_recall": macro, "buy_acc": buy, "reward_acc": rew,
                           "decision_acc": dec}
            oof_p[kind] += last_pred
            print(f"  [val={val_seed}] {kind:8s} acc={fmt_pm(accs)} macroR={fmt_pm(macro)} "
                  f"decisionAcc={fmt_pm(dec)} buyAcc={fmt_pm(buy)} rewardAcc={fmt_pm(rew)} "
                  f"({fold['seconds'][kind]}s/run, {fold['n_params'][kind]:,} params)", flush=True)
        print(f"  [val={val_seed}] 基线 多数类={fold['majority']:.3f} round条件={fold['round']:.3f}", flush=True)
        results["folds"][val_seed] = fold
        oof_y += [e.t for e in va]
        oof_seed += [e.seed for e in va]

    # ---- 汇总：out-of-fold（每折 seed-0 模型的预测拼起来） ----
    summary: dict[str, Any] = {}
    y = np.array(oof_y)
    n = len(y)
    for key, pred in oof_p.items():
        p = np.array(pred)
        k = int((p == y).sum())
        lo, hi = wilson(k, n)
        rec = {}
        for ci, t in enumerate(TYPES):
            m = y == ci
            if m.sum() > 0:
                rec[t] = float((p[m] == ci).mean())
        summary[key] = {"acc": k / n, "ci95": [lo, hi], "recall": rec,
                        "confusion": confusion(y.tolist(), p.tolist()).tolist()}
    results["summary"] = summary
    results["y_true"] = y.tolist()
    results["oof_pred"] = {k: oof_p[k] for k in oof_p}
    results["seeds"] = oof_seed
    results["decision_mask"] = [e.t_name not in NON_DECISION for e in exs]

    # 决策类子集准确率（OOF）
    dec_mask = np.array(results["decision_mask"])
    for key, pred in oof_p.items():
        p = np.array(pred)
        summary[key]["decision_acc"] = float((p[dec_mask] == y[dec_mask]).mean())
        summary[key]["n_decision"] = int(dec_mask.sum())

    # ---- 打印汇总 ----
    print("\n===== OOF（三折拼接，n=%d）=====" % n)
    for key in list(oof_p):
        s = summary[key]
        k = int((np.array(oof_p[key]) == y).sum())
        print(f"{key:10s} acc={s['acc']:.3f} 95%CI[{s['ci95'][0]:.3f},{s['ci95'][1]:.3f}] "
              f"decisionAcc={s['decision_acc']:.3f} (n_dec={s['n_decision']})")
    print("\nper-class recall (obs model / round baseline / majority):")
    for ci, t in enumerate(TYPES):
        m = y == ci
        if m.sum() == 0:
            continue
        row = f"  {t:14s} n={int(m.sum()):3d}"
        for key in list(oof_p):
            if key in ("majority", "round") or key.startswith("obs") or key == kinds[0]:
                row += f"  {key}={summary[key]['recall'].get(t, float('nan')):.2f}"
        print(row)
    # 混淆矩阵（obs 模型、seed-0、OOF）
    main_key = kinds[0]
    cm = np.array(summary[main_key]["confusion"])
    print(f"\n混淆矩阵（{main_key}，行=真实，列=预测，只列出现过的类）:")
    present = [i for i in range(len(TYPES)) if y.tolist().count(i) > 0]
    head = "              " + "".join(f"{TYPES[j][2:6]:>6s}" for j in present)
    print(head)
    for i in present:
        print(f"  {TYPES[i][2:]:10s} " + "".join(f"{int(cm[i, j]):6d}" for j in present))
    results["pred_table"] = {"rows": [TYPES[i] for i in present], "cols": [TYPES[j] for j in present]}
    return results


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="BC v0：意图类型 + 参数头的行为克隆（LOTO）")
    ap.add_argument("--epochs", type=int, default=60)
    ap.add_argument("--batch-size", type=int, default=32)
    ap.add_argument("--lr", type=float, default=1e-3)
    ap.add_argument("--seeds", default="0,1,2", help="初始化种子列表")
    ap.add_argument("--kinds", default="obs,context", help="模型种类：obs=实体Transformer，context=仅globals")
    ap.add_argument("--d-model", type=int, default=96)
    ap.add_argument("--layers", type=int, default=2)
    ap.add_argument("--heads", type=int, default=4)
    ap.add_argument("--dropout", type=float, default=0.15)
    ap.add_argument("--out", default=os.path.join(OUT_DIR, "results.json"))
    ap.add_argument("--data-dir", default=REC_DIR)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--no-verbose", action="store_true")
    args = ap.parse_args(argv)

    device = torch.device("cuda" if (args.device == "auto" and torch.cuda.is_available()) else
                          ("cpu" if args.device == "auto" else args.device))
    print(f"torch {torch.__version__} device={device}")
    cfg = TrainCfg(epochs=args.epochs, batch_size=args.batch_size, lr=args.lr,
                   d_model=args.d_model, layers=args.layers, heads=args.heads, dropout=args.dropout)
    kinds = [k.strip() for k in args.kinds.split(",") if k.strip()]
    seeds = [int(s) for s in args.seeds.split(",") if s.strip()]
    res = run(kinds, cfg, seeds, device, args.data_dir, OUT_DIR, verbose=not args.no_verbose)
    os.makedirs(os.path.dirname(os.path.abspath(args.out)), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(res, fh, ensure_ascii=False)
    print(f"\n结果写入 {args.out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
