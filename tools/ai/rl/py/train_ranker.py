"""用真数据训练「候选布局泄漏数回归器」：主任务是回归 ``leaks``，排序只作辅助。

为什么是回归而不是纯排序（本文件的核心决定）
--------------------------------------------
搜索（把宽度从 6 撑到几十上百）需要的不是「A 比 B 好」这种序，而是**绝对值**：
要比较「这个候选比那个好多少」、要把「多评估 N 个候选值多少」折成同一个标尺（漏怪数），
还要能和已经真跑过的那几个候选的数字直接相加。所以这里把 ``score`` 头解释成
**预测的计数漏怪数**（P10 之外的语义见 §「已知偏差」），排序损失只是让它别把序弄反。

数据口径（``tools/ai/rl/SCHEMA.md`` 是唯一事实来源）
-----------------------------------------------------
* 一行 = 一次备战，``candidates[i]`` 是真跑过的一场 Battle；``leaks`` = 该座位计数漏怪。
* ``truncated`` 分三类：``null``（完整，唯一无偏的回归目标）、``"cap"``（到 tick 上限，
  观测值是**下界**，但引擎照常用它排序）、``"stop"``（早停放弃，观测值只是下界，引擎
  没排序）。所以：
    - 回归 / MAE 只用 ``truncated is None`` 的候选（SCHEMA §5：辅助回归只用完整候选）；
    - ``cap`` 候选不进回归，但可以进 pairwise（引擎就是用它排的序）；
    - ``stop`` 候选只进**单边 hinge** ``pred >= observed``（``leaks`` 是下界）。
* 训练/验证按 ``matchSeed`` 用 splitmix64 哈希切分（``supervised.SeedSplitter``），
  同一局的行整体落在同一侧。绝不按行切。

**屏蔽结果特征（否则整个任务没意义）**
``supervised._cand_features`` 的 8 维里有 5 维是**这个候选真跑出来的结果**：
``leaks / leaderDmg / kills / complete / layers``。搜索时这些数字不存在（存在的意义就是
不用再跑 Battle），拿它们当输入等于标签泄漏 —— 一个把 ``leaks`` 直接抄进来的模型
能拿到接近 100 % 的 top-1，但在搜索里完全无用。所以 ``--feature-mode base`` 把这 5 维
置 0（只留 ``n_units / mean_row / mean_col``），这是**部署条件**下的诚实口径。

``--feature-mode layout`` 在同一个模型接口上加一组**不看结果**的布局特征
（``ModelConfig.cand_features`` 从 8 变成 8+41，见 ``_layout_features``）：部署区很小
（``coop1:ABYSS`` 实测 row 9–12 × col 3–9），所以直接给 28 个格子的占用 0/1 +
行列散布 + 朝向分布 + 相对原始站位（``state.board``）的位移。它回答「最该改的一处编码」
到底能换回多少指标，是本轮唯一的对照实验。

不在本文件里的东西：不修改 ``model.py`` / ``supervised.py``（只 import 它们的函数），
不碰 ``server/**``，不重装环境。所有新逻辑（屏蔽结果特征、布局特征、回归+pairwise 损失、
指标、延迟基准）都在这里。

用法::

    python train_ranker.py                       # base 主线：3–4 epoch，出全指标 + 延迟
    python train_ranker.py --extras --feature-mode layout   # 布局特征 + 补记录（对照）
    python train_ranker.py --limit-rows 2000 --epochs 1   # 冒烟
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from dataclasses import dataclass
from typing import Any, Optional

import numpy as np
import torch
from torch import Tensor
from torch.nn import functional as F

import export as export_mod
import supervised as sup
from model import EntityBatch, ModelConfig, build_model

# 与 supervised.py 的常量保持一致（那边是唯一实现，这里只读）
NUM_FEATURES = sup.NUM_FEATURES          # 实体记录数值特征维数
BASE_CAND_FEATURES = sup.CAND_FEATURES   # 候选自身特征维数（8）
KIND_BUCKETS = sup.KIND_BUCKETS
BAND_EARLY_LAST_ROUND = sup.BAND_EARLY_LAST_ROUND

# truncated 的整型编码（只有 collate 之后用，方便掩码）
TRUNC_NONE, TRUNC_STOP, TRUNC_CAP = 0, 1, 2

# 结果特征在 _cand_features 里的列：leaks / leaderDmg / kills / complete / layers。
# 部署时不存在 ⇒ 训练与评测都置 0。**这是本文件最重要的常量的一个。**
OUTCOME_COLS = (0, 1, 2, 3, 4)

# 布局特征的网格（部署区）。coop1:ABYSS 实测 row ∈ [9,12]、col ∈ [3,9]；
# 运行时仍会用 train 切分的前若干行重估一次（见 detect_roi），这里只是缺省值。
DEFAULT_ROI = (9, 12, 3, 9)

# ---- 损失与评估口径 ----
# leaks 是 0..~50 的小整数（实测 mean 5.5、38 % 的候选是 0），直接用原始单位回归，
# 报告出来的 MAE 就天然是「平均差几个漏怪」，不需要再换算。
REG_BETA = 1.0          # SmoothL1 在 leaks 单位下的拐点
STOP_HINGE_MARGIN = 0.0  # stop 候选：pred 不该低于观测下界
W_REG = 1.0
W_PAIR = 0.25
W_HINGE = 0.25


# ---------------------------------------------------------------------------
# 1. 一行 → RawRow（只解析一次，缓存在内存里；不在每 epoch 重读 0.478 GB）
# ---------------------------------------------------------------------------

BASE_FEAT_COUNT = BASE_CAND_FEATURES


def _blocked_base_feats(cand: dict[str, Any]) -> np.ndarray:
    """``supervised._cand_features`` 的 8 维，但把 5 个**结果**列置 0。

    留下的是 ``n_units / mean_row / mean_col``（下标 5/6/7）——它们只描述布局，
    搜索时也拿得到。置 0 而不是删掉，是为了让 cand_features 的维数仍等于 8，
    模型结构与 ``model.py`` 的默认配置一致（导出给 JS 时不用改结构）。
    """
    f = np.asarray(sup._cand_features(cand, bool(cand.get("complete"))), dtype=np.float32)
    f[list(OUTCOME_COLS)] = 0.0
    return f


def _layout_features(
    units: np.ndarray, roi: tuple[int, int, int, int], pos: dict[int, tuple[int, int, int]],
) -> np.ndarray:
    """候选布局的 41 维（不看结果的）特征。

    ``units`` 是 ``[n,4]`` 的 ``[uid,row,col,dir]``。``pos`` 是 ``state.board`` 里
    每颗棋子的原始 ``(row,col,dir)``（备战前的站位），用来算「这个方案把它挪了多远」。

    维度：行列散布 6 · 位移 3 · 朝向 4 · 占用格 28。
    """
    r0, r1, c0, c1 = roi
    nr, nc = r1 - r0 + 1, c1 - c0 + 1
    out = np.zeros(8 + 6 + 3 + 4 + nr * nc, dtype=np.float32)
    out[:8] = 0.0  # 前 8 维由 base 特征填（调用方拼接）；这里先占位
    n = int(units.shape[0])
    if n == 0:
        return out
    rows = units[:, 1].astype(np.float32)
    cols = units[:, 2].astype(np.float32)
    dirs = units[:, 3].astype(np.int64)
    # 与 base 特征同一套缩放（sign*log1p(|x|)/2）：不缩放时“行号 ~10”这种原始量级会把
    # 其余 ±6 的输入挤到梯度死区（实测 layout 变体因此比 base 还差）。
    sc = sup.num_scale
    out[8] = sc(float(rows.std()))
    out[9] = sc(float(cols.std()))
    out[10] = sc(float(rows.min()))
    out[11] = sc(float(rows.max()))
    out[12] = sc(float(cols.min()))
    out[13] = sc(float(cols.max()))
    # 相对原始站位的位移（按格数）
    disp = np.zeros(n, dtype=np.float32)
    for i in range(n):
        uid = int(units[i, 0])
        p = pos.get(uid)
        if p is not None:
            dr = float(rows[i]) - p[0]
            dc = float(cols[i]) - p[1]
            disp[i] = math.sqrt(dr * dr + dc * dc)
    out[14] = sc(float(disp.mean()))
    out[15] = sc(float(disp.max()))
    out[16] = float((disp > 0).mean())
    for k in range(4):  # 朝向分布
        out[17 + k] = float((dirs == k).mean())
    # 占用格：部署区每个格子是否有棋子（重复叠放也记 1；叠放已由部署规则排除）
    grid = out[21 : 21 + nr * nc].reshape(nr, nc)
    ri = np.clip(units[:, 1].astype(np.int64) - r0, 0, nr - 1)
    ci = np.clip(units[:, 2].astype(np.int64) - c0, 0, nc - 1)
    grid[ri, ci] = 1.0
    return out


@dataclass
class RawRow:
    """一行 JSONL 解析后的全部训练/评测所需内容（不含特征拼接方式）。"""

    match_seed: int
    round: int
    seat: int
    band: str                  # "early" / "main"
    rule: str                  # "normal" / "boss"
    winner: int
    rec_kind: np.ndarray       # [N] int64
    rec_feats: np.ndarray      # [N, 8] float32
    refs: list[list[int]]      # 每候选引用的记录下标
    base_feats: np.ndarray     # [C, 8] float32（结果列已置 0）
    utility: np.ndarray        # [C] float32，NaN = 无排序标签
    rankable: np.ndarray       # [C] bool
    leaks: np.ndarray          # [C] float32，观测漏怪（stop/cap 是下界）
    trunc: np.ndarray          # [C] uint8
    complete: np.ndarray       # [C] bool
    # 布局特征的原料：候选的 units [n,4] 与 state.board 的 [P,4]（uid,row,col,dir）。
    # 先把原料留着、等 train 切分定下部署区 ROI 再算 layout_feats（见 finalize_layout），
    # 避免「先按默认 ROI 算完再回炉」的两套代码。
    units: list[np.ndarray] = None            # type: ignore[assignment]
    board_pos: np.ndarray = None              # type: ignore[assignment]
    layout_feats: np.ndarray = None           # type: ignore[assignment]  # [C, 8+41]
    meta: np.ndarray = None                   # type: ignore[assignment]  # [24] 只给 --ridge-probe

    @property
    def n_records(self) -> int:
        return int(self.rec_kind.shape[0])

    @property
    def n_cands(self) -> int:
        return int(self.leaks.shape[0])


def _board_pos(state: dict[str, Any]) -> dict[int, tuple[int, int, int]]:
    """``state.board`` 的 uid → (row,col,dir)。候选 ``units`` 的 uid 引用的是这里的棋子。"""
    pos: dict[int, tuple[int, int, int]] = {}
    board = state.get("board")
    if isinstance(board, list):
        for el in board:
            if not isinstance(el, dict):
                continue
            uid = el.get("uid")
            r, c, d = el.get("row"), el.get("col"), el.get("dir")
            if isinstance(uid, int) and not isinstance(uid, bool) and \
                    isinstance(r, (int, float)) and isinstance(c, (int, float)):
                pos[uid] = (float(r), float(c), int(d) if isinstance(d, int) else 0)
    return pos


def _row_meta(obj: dict[str, Any], state: dict[str, Any]) -> np.ndarray:
    """一行局面的 28 个「人读得懂」的标量，只给 ``--ridge-probe`` 的诊断用。

    用途不是训练，而是回答「这份 state 里到底有多少漏怪信号」：如果这组手挑特征
    配上岭回归都做不到某个 MAE，那么网络做不到就不是网络的问题。特征包含回合、
    资金/LP、部署数、棋盘棋子 tier、手牌数量、羁绊层数、下一波敌人规模、累计战果。
    """
    def num(d: Any, k: str) -> float:
        v = d.get(k) if isinstance(d, dict) else None
        return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else 0.0

    board = [e for e in (state.get("board") or []) if isinstance(e, dict)]
    hand = [e for e in (state.get("hand") or []) if isinstance(e, dict)]
    bonds = [e for e in (state.get("bonds") or []) if isinstance(e, dict)]
    enemies = [e for e in (state.get("nextEnemies") or []) if isinstance(e, dict)]
    st = state.get("stats") if isinstance(state.get("stats"), dict) else {}
    tiers = [num(e, "tier") for e in board]
    return np.asarray([
        float(obj.get("round") or 0),
        1.0 if obj.get("rule") == "boss" else 0.0,
        num(state, "funds"), num(state, "lp"), num(state, "deployCap"), num(state, "deployCount"),
        float(len(board)),
        float(np.sum(tiers) / max(len(tiers), 1)) if tiers else 0.0,
        float(max(tiers) if tiers else 0.0),
        float(sum(1 for e in board if e.get("golden"))),
        float(num(state, "deployCap") - len(board)),
        float(len(hand)),
        float(sum(num(e, "tier") for e in hand)),
        float(sum(1 for e in bonds if e.get("active"))),
        float(sum(num(e, "layers") for e in bonds)),
        float(sum(num(e, "count") for e in bonds)),
        float(len(enemies)),
        float(sum(num(e, "count") for e in enemies)),
        float(sum(1 for e in enemies if e.get("elite"))),
        float(sum(1 for e in enemies if e.get("boss"))),
        float(sum(1 for e in enemies if e.get("fly"))),
        num(st, "leaks"), num(st, "kills"), num(st, "dmgDealt") / 1e6,
    ], dtype=np.float32)


def _extra_records(obj: dict[str, Any], state: dict[str, Any]) -> tuple[np.ndarray, np.ndarray, dict[int, np.ndarray]]:
    """补两类 ``supervised.state_to_records`` 拿不到的记录（本轮发现的编码缺口）。

    1. **行级上下文**：``round`` / ``roundBand`` / ``rule``（boss 场）**不在 ``state`` 里**，
       它们是 JSONL 的行字段。``state_to_records`` 只吃 ``state``，所以模型看不到回合号 ——
       而「回合数」是这批数据里最强的单一先验（只用轮次均值就比常数预测好 0.4 个漏怪）。
    2. **替补（``hand`` / ``temp``）**：``state['hand']`` 是 ``[null, null, {...}, ...]`` 的稀疏表，
       ``state_to_records`` 只在 ``list`` 的首元素是 dict 时才展开，所以整张手牌被丢掉。
       后果是候选引用里约 1/4 的 uid **指向不存在的记录**（``refs`` 缺项）。

    返回 ``(kind[N], feats[N,F], {uid: feats[F]})``。
    """
    kinds: list[int] = []
    feats: list[np.ndarray] = []
    uids: dict[int, np.ndarray] = {}
    rnd = float(obj.get("round") or 0)
    ctx = [
        rnd,
        1.0 if obj.get("roundBand") == "main" else 0.0,
        1.0 if obj.get("rule") == "boss" else 0.0,
        1.0 if obj.get("bossRound") else 0.0,
        1.0 if obj.get("hiddenRound") else 0.0,
        rnd - 9.0,                      # 「离 R10 还有几轮」这类分段信息
        float(len(obj.get("candidates") or [])),
        float(state.get("deployCount") or 0),
    ]
    kinds.append(sup.kind_id("rowctx"))
    feats.append(np.asarray(sup._feat_vector(ctx), dtype=np.float32))
    for container in ("hand", "temp", "shop_slots"):
        items = state.get(container)
        if container == "shop_slots":
            shop = state.get("shop")
            items = shop.get("slots") if isinstance(shop, dict) else None
        if not isinstance(items, list):
            continue
        for el in items:
            if not isinstance(el, dict):
                continue
            uid = sup._uid_of(el)
            f = np.asarray(sup._feat_vector(sup._numeric_values(el)), dtype=np.float32)
            kinds.append(sup.kind_id(sup._kind_of(container if container != "shop_slots" else "shopSlot", el)))
            feats.append(f)
            if uid >= 0:
                uids[uid] = f
    if not kinds:
        return (np.zeros(0, np.int64), np.zeros((0, NUM_FEATURES), np.float32), uids)
    return (np.asarray(kinds, dtype=np.int64),
            np.asarray(feats, dtype=np.float32).reshape(len(feats), NUM_FEATURES), uids)


def _with_extras(sample: "sup.Sample | Any", obj: dict[str, Any], state: dict[str, Any],
                 cands: list[dict[str, Any]]) -> tuple[np.ndarray, np.ndarray, list[list[int]]]:
    """把额外记录接到 ``build_sample`` 的记录后面，并按新的 uid 表重建每候选的 ``refs``。"""
    ex_kind, ex_feats, ex_uid_feats = _extra_records(obj, state)
    rec_kind = np.concatenate([sample.rec_kind, ex_kind]) if ex_kind.size else sample.rec_kind
    rec_feats = (np.concatenate([sample.rec_feats, ex_feats]) if ex_kind.size else sample.rec_feats)
    uid_index: dict[int, int] = {}
    base_n = int(sample.rec_kind.shape[0])
    for i, uid in enumerate(sample.rec_uid):
        uid = int(uid)
        if uid >= 0 and uid not in uid_index:
            uid_index[uid] = i
    for j, uid in enumerate(ex_uid_feats):
        if uid not in uid_index:
            uid_index[uid] = base_n + j
    refs: list[list[int]] = []
    for c in cands:
        r: list[int] = []
        seen: set[int] = set()
        for u in (c.get("units") or []):
            if isinstance(u, (list, tuple)) and len(u) >= 1 and isinstance(u[0], int) \
                    and not isinstance(u[0], bool):
                idx = uid_index.get(u[0])
                if idx is not None and idx not in seen:
                    seen.add(idx)
                    r.append(idx)
        refs.append(r)
    return rec_kind, rec_feats, refs


def parse_row(obj: dict[str, Any], extras: bool = False) -> Optional[RawRow]:
    """一行 JSON → RawRow；``supervised.build_sample`` 负责记录/refs/效用（那部分不重复实现）。

    ``extras=True`` 时补上「行级上下文 + 手牌」两类记录，并**按新表重建 refs**
    （见 ``_extra_records`` 的说明：现有适配器会让约 1/4 的候选引用悬空）。
    """
    base = sup.build_sample(obj, max_records=256)
    if base is None:
        return None
    cands = [c if isinstance(c, dict) else {} for c in (obj.get("candidates") or [])]
    n = len(cands)
    if n == 0 or base.n_cands != n:
        return None
    state = obj.get("state") if isinstance(obj.get("state"), dict) else {}
    rec_kind, rec_feats, refs = base.rec_kind, base.rec_feats, base.cand_refs
    if extras:
        rec_kind, rec_feats, refs = _with_extras(base, obj, state, cands)
    pos = _board_pos(state)
    board_pos = np.asarray([[uid, p[0], p[1], p[2]] for uid, p in pos.items()],
                           dtype=np.float32).reshape(len(pos), 4)
    leaks = np.zeros(n, dtype=np.float32)
    trunc = np.zeros(n, dtype=np.uint8)
    complete = np.zeros(n, dtype=bool)
    base_feats = np.zeros((n, BASE_CAND_FEATURES), dtype=np.float32)
    units_all: list[np.ndarray] = []
    for i, c in enumerate(cands):
        leaks[i] = float(c.get("leaks") or 0)
        comp, tr, _scored = sup.cand_flags(c)
        complete[i] = comp
        trunc[i] = TRUNC_NONE if tr is None else (TRUNC_STOP if tr == "stop" else TRUNC_CAP)
        base_feats[i] = _blocked_base_feats(c)
        units = [u for u in (c.get("units") or [])
                 if isinstance(u, (list, tuple)) and len(u) >= 4]
        units_all.append(
            np.asarray(units, dtype=np.float32).reshape(len(units), 4) if units
            else np.zeros((0, 4), np.float32))
    return RawRow(
        match_seed=int(obj.get("matchSeed") or 0),
        round=int(obj.get("round") or 0),
        seat=int(obj.get("seat")) if isinstance(obj.get("seat"), int) else -1,
        band=sup.row_band(obj),
        rule="boss" if sup.row_boss(obj) else "normal",
        winner=base.winner,
        rec_kind=rec_kind,
        rec_feats=rec_feats,
        refs=refs,
        base_feats=base_feats,
        utility=base.utility,
        rankable=base.rankable,
        leaks=leaks,
        trunc=trunc,
        complete=complete,
        units=units_all,
        board_pos=board_pos,
        meta=_row_meta(obj, state),
    )


def detect_roi(rows: list[RawRow], fallback: tuple[int, int, int, int] = DEFAULT_ROI) -> tuple[int, int, int, int]:
    """从 **train 切分** 的候选 units 里估部署区边界（验证集不参与任何特征归一化）。"""
    lo_r = math.inf
    hi_r = -math.inf
    lo_c = math.inf
    hi_c = -math.inf
    for r in rows:
        for u in r.units:
            if u.shape[0] == 0:
                continue
            lo_r = min(lo_r, float(u[:, 1].min()))
            hi_r = max(hi_r, float(u[:, 1].max()))
            lo_c = min(lo_c, float(u[:, 2].min()))
            hi_c = max(hi_c, float(u[:, 2].max()))
    if not math.isfinite(lo_r):
        return fallback
    return (int(math.floor(lo_r)), int(math.ceil(hi_r)),
            int(math.floor(lo_c)), int(math.ceil(hi_c)))


def layout_dim(roi: tuple[int, int, int, int]) -> int:
    """布局特征维数 = 8 维 base + 行列散布 6 + 位移 3 + 朝向 4 + 占用格 nr*nc。"""
    r0, r1, c0, c1 = roi
    return 21 + (r1 - r0 + 1) * (c1 - c0 + 1)


def finalize_layout(rows: list[RawRow], roi: tuple[int, int, int, int]) -> None:
    """ROI 定了之后一次算完所有行的 layout_feats。"""
    dim = layout_dim(roi)
    for r in rows:
        n = r.n_cands
        lf = np.zeros((n, dim), dtype=np.float32)
        pos = {int(board_pos[0]): (float(board_pos[1]), float(board_pos[2]), int(board_pos[3]))
               for board_pos in r.board_pos}
        for i in range(n):
            v = _layout_features(r.units[i], roi, pos)
            v[:8] = r.base_feats[i]
            lf[i] = v
        r.layout_feats = lf


def load_rows(path: str, splitter: sup.SeedSplitter, limit_rows: int = 0,
              band: Optional[str] = None, extras: bool = False
              ) -> tuple[dict[str, list[RawRow]], tuple[int, int, int, int]]:
    """流式读一遍 JSONL，按 matchSeed 切分缓存成 RawRow 列表（约 3 KB/行）。"""
    out: dict[str, list[RawRow]] = {"train": [], "val": []}
    n = 0
    for obj in sup.iter_jsonl(path):
        seed = obj.get("matchSeed")
        if not isinstance(seed, int):
            continue
        which = splitter.name(seed)
        row = parse_row(obj, extras=extras)
        if row is None:
            continue
        if band and row.band != band:
            continue
        out[which].append(row)
        n += 1
        if limit_rows and n >= limit_rows:
            break
    roi = detect_roi(out["train"])
    finalize_layout(out["train"] + out["val"], roi)
    return out, roi


# ---------------------------------------------------------------------------
# 2. collate（cand 宽度可变，所以不能用 supervised.collate 的定长 8）
# ---------------------------------------------------------------------------


def _feats_of(row: RawRow, mode: str) -> np.ndarray:
    return row.layout_feats if mode == "layout" else row.base_feats


def collate_rows(rows: list[RawRow], mode: str, max_cands: int = 32) -> tuple[EntityBatch, Tensor, Tensor]:
    """RawRow 列表 → ``EntityBatch`` + ``leaks [B,C]`` + ``trunc [B,C]``。"""
    b = len(rows)
    n_max = max(1, max(r.n_records for r in rows))
    c_max = max(1, min(max_cands, max(r.n_cands for r in rows)))
    k_max = 1
    for r in rows:
        for refs in r.refs[:c_max]:
            if len(refs) > k_max:
                k_max = len(refs)
    nf = int(_feats_of(rows[0], mode).shape[1])

    kind_a = np.zeros((b, n_max), dtype=np.int64)
    feats_a = np.zeros((b, n_max, NUM_FEATURES), dtype=np.float32)
    rec_mask_a = np.zeros((b, n_max), dtype=bool)
    refs_a = np.full((b, c_max, k_max), -1, dtype=np.int64)
    cand_a = np.zeros((b, c_max, nf), dtype=np.float32)
    cand_mask_a = np.zeros((b, c_max), dtype=bool)
    util_a = np.zeros((b, c_max), dtype=np.float32)
    rank_a = np.zeros((b, c_max), dtype=bool)
    leaks_a = np.zeros((b, c_max), dtype=np.float32)
    trunc_a = np.zeros((b, c_max), dtype=np.int64)

    for i, r in enumerate(rows):
        n = min(r.n_records, n_max)
        kind_a[i, :n] = r.rec_kind[:n]
        feats_a[i, :n] = r.rec_feats[:n]
        rec_mask_a[i, :n] = True
        c = min(c_max, r.n_cands)
        cand_a[i, :c] = _feats_of(r, mode)[:c]
        cand_mask_a[i, :c] = True
        util_a[i, :c] = r.utility[:c]
        rank_a[i, :c] = r.rankable[:c]
        leaks_a[i, :c] = r.leaks[:c]
        trunc_a[i, :c] = r.trunc[:c]
        for j in range(c):
            rr = r.refs[j][:k_max]
            if rr:
                refs_a[i, j, : len(rr)] = rr

    batch = EntityBatch(
        kind=torch.from_numpy(kind_a), feats=torch.from_numpy(feats_a),
        rec_mask=torch.from_numpy(rec_mask_a), refs=torch.from_numpy(refs_a),
        cand_feats=torch.from_numpy(cand_a), cand_mask=torch.from_numpy(cand_mask_a),
        utility=torch.from_numpy(util_a), complete=torch.from_numpy(rank_a),
    )
    return batch, torch.from_numpy(leaks_a), torch.from_numpy(trunc_a)


def iter_batches(rows: list[RawRow], mode: str, batch_size: int, *, shuffle: bool,
                 seed: int = 0, shuffle_buffer: int = 4096, drop_last: bool = True,
                 max_cands: int = 32, sort_by_len: bool = True):
    """流式批：缓冲 → 打乱 → 按记录数排序（同批长度接近，少 padding）。

    ``sort_by_len=False`` 时**保持输入顺序**（评测要用它把预测对回行）。
    """
    import random

    rng = random.Random(seed)
    buf: list[RawRow] = []

    def flush(chunk: list[RawRow], tail: bool):
        if not chunk:
            return
        if shuffle:
            rng.shuffle(chunk)
        if sort_by_len:
            chunk.sort(key=lambda r: r.n_records)
        limit = len(chunk) if (tail and not drop_last) else (len(chunk) // batch_size) * batch_size
        for i in range(0, limit, batch_size):
            yield collate_rows(chunk[i : i + batch_size], mode, max_cands=max_cands)

    for r in rows:
        buf.append(r)
        if len(buf) >= shuffle_buffer:
            yield from flush(buf, False)
            buf = []
    yield from flush(buf, True)


# ---------------------------------------------------------------------------
# 3. 损失：leaks 回归（主）+ 泄漏序 pairwise（辅）+ stop 单边 hinge
# ---------------------------------------------------------------------------


def leaks_loss(
    score: Tensor, cand_mask: Tensor, leaks: Tensor, trunc: Tensor, rankable: Tensor,
    w_pair: float = W_PAIR, w_hinge: float = W_HINGE, beta: float = REG_BETA,
) -> tuple[Tensor, dict[str, float]]:
    """三个分量的和：

    1. **回归**（权重 1.0）：只在 ``trunc == None``（完整战斗）的候选上做 SmoothL1；
       ``cap`` 的观测值是下界、``stop`` 连排序都没有，都不该当无偏目标。
    2. **pairwise**（``w_pair``）：两个候选都 ``rankable``（完整或 cap）且观测漏怪不同 →
       ``softplus(pred_差)``，只要序对。这是「别把好坏弄反」的保险，不参与绝对值。
    3. **stop hinge**（``w_hinge``）：``leaks`` 是下界 ⇒ 只惩罚 ``pred < 观测`` 的方向，
       ``relu(obs + margin - pred)``。
    """
    sc = score.masked_fill(~cand_mask, 0.0)
    stats: dict[str, float] = {"reg": 0.0, "pair": 0.0, "hinge": 0.0, "n_reg": 0.0, "n_pair": 0.0}

    def zero() -> Tensor:
        return sc.sum() * 0.0

    # --- 1. 回归（完整候选） ---
    m_reg = cand_mask & (trunc == TRUNC_NONE)
    if bool(m_reg.any()):
        loss_reg = F.smooth_l1_loss(sc[m_reg], leaks[m_reg], beta=beta)
        with torch.no_grad():
            stats["reg"] = float(loss_reg)
            stats["n_reg"] = float(m_reg.sum())
    else:
        loss_reg = zero()

    # --- 2. pairwise（rankable 且观测漏怪不同） ---
    c = sc.shape[1]
    if c >= 2:
        iu = torch.triu_indices(c, c, offset=1, device=sc.device)
        i_idx, j_idx = iu[0], iu[1]
        li, lj = leaks[:, i_idx], leaks[:, j_idx]
        ok = (cand_mask[:, i_idx] & cand_mask[:, j_idx]
              & rankable[:, i_idx] & rankable[:, j_idx] & ((li - lj).abs() > 0.5))
        d = (sc[:, j_idx] - sc[:, i_idx])  # >0 表示 i 的预测漏怪更少 ⇒ i 更好
        sign = torch.sign(lj - li)          # lj > li ⇒ i 更好 ⇒ 期望 d > 0
        raw = F.softplus(-d * sign)
        n_ok = ok.sum()
        if int(n_ok) > 0:
            loss_pair = torch.where(ok, raw, torch.zeros_like(raw)).sum() / n_ok.to(raw.dtype)
            with torch.no_grad():
                stats["pair"] = float(loss_pair)
                stats["n_pair"] = float(n_ok)
                stats["pair_acc"] = float((((d * sign) > 0) & ok).sum()) / float(n_ok)
        else:
            loss_pair = zero()
    else:
        loss_pair = zero()

    # --- 3. stop 单边 hinge ---
    m_stop = cand_mask & (trunc == TRUNC_STOP)
    if bool(m_stop.any()):
        hinge = F.relu(leaks[m_stop] + STOP_HINGE_MARGIN - sc[m_stop])
        loss_hinge = hinge.mean()
        with torch.no_grad():
            stats["hinge"] = float(loss_hinge)
            stats["n_stop"] = float(m_stop.sum())
    else:
        loss_hinge = zero()

    total = W_REG * loss_reg + w_pair * loss_pair + w_hinge * loss_hinge
    return total, stats


# ---------------------------------------------------------------------------
# 4. 训练
# ---------------------------------------------------------------------------


def _forward(model, batch: EntityBatch, device) -> tuple[Tensor, Tensor]:
    batch = batch.to(device)
    out = model(batch, want_aux=False)
    return out["score"], batch


def train_epoch(model, rows, mode, batch_size, opt, scaler, device, epoch,
                shuffle_buffer=4096, log_every=0, max_batches=0, w_pair=W_PAIR,
                w_hinge=W_HINGE, grad_clip=1.0) -> dict[str, float]:
    model.train()
    t0 = time.perf_counter()
    # 三个分量按各自的样本数加权，其余统计按步平均
    acc = {"reg": 0.0, "pair": 0.0, "hinge": 0.0, "loss": 0.0,
           "n_reg": 0.0, "n_pair": 0.0, "n_stop": 0.0, "pair_ok": 0.0}
    n_steps = 0
    n_samples = 0
    for step, (batch, leaks, trunc) in enumerate(
            iter_batches(rows, mode, batch_size, shuffle=True, seed=epoch,
                         shuffle_buffer=shuffle_buffer, drop_last=True), 1):
        leaks = leaks.to(device)
        trunc = trunc.to(device)
        opt.zero_grad(set_to_none=True)
        if scaler is not None:
            with torch.autocast(device_type="cuda", dtype=torch.float16):
                score, batch_d = _forward(model, batch, device)
                loss, stats = leaks_loss(score.float(), batch_d.cand_mask, leaks, trunc,
                                         batch_d.complete, w_pair=w_pair, w_hinge=w_hinge)
            scaler.scale(loss).backward()
            scaler.unscale_(opt)
            if grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), grad_clip)
            scaler.step(opt)
            scaler.update()
        else:
            score, batch_d = _forward(model, batch, device)
            loss, stats = leaks_loss(score, batch_d.cand_mask, leaks, trunc, batch_d.complete,
                                     w_pair=w_pair, w_hinge=w_hinge)
            loss.backward()
            if grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), grad_clip)
            opt.step()
        n_steps += 1
        n_samples += int(batch.batch_size)
        acc["reg"] += stats["reg"] * stats.get("n_reg", 0.0)
        acc["n_reg"] += stats.get("n_reg", 0.0)
        acc["pair"] += stats["pair"] * stats.get("n_pair", 0.0)
        acc["n_pair"] += stats.get("n_pair", 0.0)
        acc["pair_ok"] += stats.get("pair_acc", 0.0) * stats.get("n_pair", 0.0)
        acc["hinge"] += stats["hinge"]
        acc["n_stop"] += stats.get("n_stop", 0.0)
        acc["loss"] += float(loss.detach())
        if log_every and step % log_every == 0:
            dt = time.perf_counter() - t0
            print(f"  [train e{epoch} {step}] loss={float(loss.detach()):.4f} reg={stats['reg']:.3f} "
                  f"pair={stats['pair']:.3f} hinge={stats['hinge']:.3f} "
                  f"pair_acc={stats.get('pair_acc', float('nan')):.3f} "
                  f"{n_samples / dt:.0f} samples/s", flush=True)
        if max_batches and step >= max_batches:
            break
    dt = time.perf_counter() - t0
    out = {
        "reg": acc["reg"] / max(acc["n_reg"], 1.0),
        "pair": acc["pair"] / max(acc["n_pair"], 1.0),
        "pair_acc": acc["pair_ok"] / max(acc["n_pair"], 1.0),
        "hinge": acc["hinge"] / max(n_steps, 1),
        "loss": acc["loss"] / max(n_steps, 1),
        "n_reg": acc["n_reg"], "n_pair": acc["n_pair"], "n_stop": acc["n_stop"],
        "steps": float(n_steps), "samples": float(n_samples),
        "secs": dt, "sps": n_samples / dt if dt > 0 else 0.0,
    }
    return out

# ---------------------------------------------------------------------------
# 5. 评测指标
# ---------------------------------------------------------------------------

ROUND_BUCKETS: list[tuple[str, int, int]] = [
    ("R1-R4", 1, 4),
    ("R5-R9", 5, 9),
    ("R10-R13", 10, 13),
    ("R14", 14, 14),
    ("R15+", 15, 99),
]


def round_bucket(rnd: int) -> str:
    for name, lo, hi in ROUND_BUCKETS:
        if lo <= rnd <= hi:
            return name
    return "R15+"


def _ranks_average_ties(x: np.ndarray) -> np.ndarray:
    order = np.argsort(x, kind="stable")
    r = np.empty(len(x), dtype=np.float64)
    r[order] = np.arange(1, len(x) + 1, dtype=np.float64)
    xs = x[order]
    n = len(x)
    i = 0
    while i < n:
        j = i
        while j + 1 < n and xs[j + 1] == xs[i]:
            j += 1
        if j > i:
            r[order[i : j + 1]] = (i + 1 + j + 1) / 2.0
        i = j + 1
    return r


def kendall_tau_b(a: np.ndarray, b: np.ndarray) -> float:
    """tau-b（处理平局）。逐行对内部算，候选只有个位数到几十，O(C^2) 无所谓。"""
    n = len(a)
    if n < 2:
        return math.nan
    da = (a[:, None] - a[None, :])[np.triu_indices(n, 1)]
    db = (b[:, None] - b[None, :])[np.triu_indices(n, 1)]
    tx = float((da == 0).sum())
    ty = float((db == 0).sum())
    both = (da == 0) & (db == 0)
    tx -= float(both.sum())
    ty -= float(both.sum())
    conc = float(((da > 0) & (db > 0)).sum() + ((da < 0) & (db < 0)).sum())
    disc = float(((da > 0) & (db < 0)).sum() + ((da < 0) & (db > 0)).sum())
    n0 = n * (n - 1) / 2.0
    den = math.sqrt(max(n0 - tx, 0.0) * max(n0 - ty, 0.0))
    return (conc - disc) / den if den > 0 else math.nan


def spearman_rho(a: np.ndarray, b: np.ndarray) -> float:
    if len(a) < 2:
        return math.nan
    ra = _ranks_average_ties(a) - 1.0
    rb = _ranks_average_ties(b) - 1.0
    ra = ra - ra.mean()
    rb = rb - rb.mean()
    den = math.sqrt(float((ra * ra).sum()) * float((rb * rb).sum()))
    return float((ra * rb).sum() / den) if den > 0 else math.nan


@torch.no_grad()
def evaluate(model, rows: list[RawRow], mode: str, batch_size: int, device,
             max_cands: int = 32, global_mean: Optional[float] = None) -> dict[str, Any]:
    """在给定行上跑一遍模型，收集逐行预测，然后算全部指标。

    ``argmax`` 一律**按部署条件**：所有候选都参与（搜索时你不可能预先知道哪个会被
    早停），同分取最小下标（与引擎的序号 tiebreak 同向）。另外单独报一个
    「只在引擎真的排过序的候选里 argmax」的参考列，用来看早停候选吃掉了多少 top-1。
    """
    model.eval()
    preds: list[np.ndarray] = []
    for batch, _leaks, _trunc in iter_batches(rows, mode, batch_size, shuffle=False,
                                              drop_last=False, max_cands=max_cands,
                                              sort_by_len=False):
        score, batch_d = _forward(model, batch, device)
        sc = score.masked_fill(~batch_d.cand_mask, float("-inf")).float().cpu().numpy()
        mask_np = batch_d.cand_mask.cpu().numpy()
        for i in range(int(batch_d.cand_mask.shape[0])):
            ci = int(mask_np[i].sum())
            preds.append(sc[i, :ci])
    assert len(preds) == len(rows), f"preds {len(preds)} != rows {len(rows)}"
    return metrics_from_preds(rows, preds, global_mean=global_mean)

def metrics_from_preds(rows: list[RawRow], preds: list[np.ndarray],
                       global_mean: Optional[float] = None) -> dict[str, Any]:
    """核心指标。全部在 held-out 行上算，逐行内部比较。"""
    n_rows = len(rows)
    # ---- top-1：部署条件（全部候选）；参考：只在 rankable 里选 ----
    hit_all = hit_rank = hit_leak_oracle = 0
    hit_all_decidable = n_decidable = 0
    hit_all_tied = n_tied = 0
    always0 = 0
    inv_cands = 0.0
    # ---- 排序相关 ----
    taus: list[float] = []
    rhos: list[float] = []
    # ---- 误差 ----
    err_all: list[float] = []     # 完整候选上的 signed error（pred - obs）
    mae_pos: dict[int, list[float]] = {}     # 按**预测**排名位置
    mae_true: dict[str, list[float]] = {}    # 按**真实**排名位置（最好/中间/最差）
    mae_by_bucket: dict[str, list[float]] = {}
    top1_by_bucket_ok: dict[str, int] = {}
    top1_by_bucket_n: dict[str, int] = {}
    stop_err: list[float] = []    # stop 候选：pred - lower_bound
    stop_viol = 0
    cap_err: list[float] = []
    winner_err: list[float] = []  # 被选中候选的误差（搜索里最关心的那个）
    n_complete = 0
    n_stop = 0
    n_cap = 0
    abs_all: list[float] = []
    # ---- 搜索真正关心的量：拿网络选的那个候选去搜，会比最优差多少个漏怪 ----
    pick_minus_best: list[float] = []
    pick_minus_winner: list[float] = []
    pick_is_best = 0
    pick0_minus_best: list[float] = []
    pick0_is_best = 0
    winner_minus_best: list[float] = []
    row_mean_mae: list[float] = []     # 只预测「这一行的平均漏怪」能做到的 MAE（无候选区分的下界）
    global_mean_mae: list[float] = []  # 只预测全局均值
    # 按行内漏怪差距（spread）分桶的「候选区分能力」：all / spread≥1 / spread≥2
    n_sub: dict[str, int] = {}
    sub_mae: dict[str, float] = {}
    sub_mae_n: dict[str, int] = {}
    sub_rowmean: dict[str, float] = {}
    sub_tau: dict[str, float] = {}
    sub_tau_n: dict[str, int] = {}
    sub_pick: dict[str, float] = {}
    sub_pick0: dict[str, float] = {}
    for row, pred in zip(rows, preds):
        c = len(pred)
        obs = row.leaks.astype(np.float64)
        pred = pred.astype(np.float64)
        final = np.clip(pred, 0.0, None)  # 报告口径：负预测按 0 算（漏怪不可能为负）
        always0 += int(row.winner == 0)
        inv_cands += 1.0 / c
        # top-1（部署条件，同分取小下标 = np.argmax 的语义）
        pick = int(np.argmax(pred))
        hit_all += int(pick == row.winner)
        rk = np.where(row.rankable, pred, -np.inf)
        if np.isfinite(rk).any():
            hit_rank += int(int(np.argmax(rk)) == row.winner)
        # 完美泄漏回归器能做到的 top-1（真实 leaks 的 argmin，同分取小下标）
        hit_leak_oracle += int(int(np.argmin(obs)) == row.winner)
        # 搜索口径：选中的候选比「漏怪最少的候选」/ 比 winner 多几个漏怪
        if row.rankable.any():
            rk_idx = np.nonzero(row.rankable)[0]
            best = float(obs[rk_idx].min())
            pick_minus_best.append(float(obs[pick]) - best)
            pick_minus_winner.append(float(obs[pick]) - float(obs[row.winner]))
            pick_is_best += int(obs[pick] == best)
            pick0_minus_best.append(float(obs[0]) - best)
            pick0_is_best += int(obs[0] == best)
            winner_minus_best.append(float(obs[row.winner]) - best)
            if row.complete.any():
                ci = np.nonzero(row.complete)[0]
                row_mean_mae.extend(np.abs(obs[ci] - float(obs[rk_idx].mean())).tolist())
                if global_mean is not None:
                    global_mean_mae.extend(np.abs(obs[ci] - global_mean).tolist())
            # 按「这一行候选之间到底有没有差别」分桶：同一行的候选共享局面/棋子/波次，
            # 漏怪高度相关（实测行内平均绝对离差 0.8 个），所以 MAE 主要被「行难度」吃掉。
            # 真正决定搜索价值的是 spread ≥ 2 的那些行能不能排序 —— 单独算它的 MAE/τ，
            # 并与「都猜行均值」的零假设同口径对比。
            spread = float(obs[rk_idx].max() - obs[rk_idx].min())
            tags = ["all"]
            if spread >= 1:
                tags.append("spread>=1")
            if spread >= 2:
                tags.append("spread>=2")
            for tag in tags:
                n_sub[tag] = n_sub.get(tag, 0) + 1
                if row.complete.any():
                    ci2 = np.nonzero(row.complete)[0]
                    ee = np.abs(final[ci2] - obs[ci2])
                    sub_mae[tag] = sub_mae.get(tag, 0.0) + float(ee.sum())
                    sub_mae_n[tag] = sub_mae_n.get(tag, 0) + int(ee.size)
                    sub_rowmean[tag] = sub_rowmean.get(tag, 0.0) + float(
                        np.abs(obs[ci2] - float(obs[rk_idx].mean())).sum())
                if int(row.rankable.sum()) >= 3:
                    t = kendall_tau_b(obs[row.rankable], pred[row.rankable])
                    if not math.isnan(t):
                        sub_tau[tag] = sub_tau.get(tag, 0.0) + t
                        sub_tau_n[tag] = sub_tau_n.get(tag, 0) + 1
                sub_pick[tag] = sub_pick.get(tag, 0.0) + (float(obs[pick]) - best)
                sub_pick0[tag] = sub_pick0.get(tag, 0.0) + (float(obs[0]) - best)
        # 桶
        bkt = round_bucket(row.round)
        top1_by_bucket_n[bkt] = top1_by_bucket_n.get(bkt, 0) + 1
        top1_by_bucket_ok[bkt] = top1_by_bucket_ok.get(bkt, 0) + int(pick == row.winner)
        # 「漏怪可判」的行：winner 是唯一的漏怪最少者；否则只能靠 tiebreak
        min_leaks = obs[row.rankable].min() if row.rankable.any() else obs.min()
        n_min = int((obs[row.rankable] == min_leaks).sum()) if row.rankable.any() else int((obs == min_leaks).sum())
        if row.rankable.any() and n_min == 1 and obs[row.winner] == min_leaks:
            n_decidable += 1
            hit_all_decidable += int(pick == row.winner)
        else:
            n_tied += 1
            hit_all_tied += int(pick == row.winner)
        # 排序指标：只在 rankable 候选上（引擎真正比较过的集合），≥3 个才算
        sub = row.rankable
        if int(sub.sum()) >= 3:
            taus.append(kendall_tau_b(obs[sub], pred[sub]))
            rhos.append(spearman_rho(obs[sub], pred[sub]))
        # 误差：完整候选（无偏目标）算 MAE；按预测排名与真实排名拆
        comp = row.complete
        if comp.any():
            idx = np.nonzero(comp)[0]
            e = final[idx] - obs[idx]
            err_all.extend(e.tolist())
            abs_all.extend(np.abs(e).tolist())
            n_complete += int(comp.sum())
            order_pred = idx[np.argsort(-pred[idx], kind="stable")]
            for pos, j in enumerate(order_pred):
                key = pos if pos <= 3 else 4  # 0..3 逐个，≥4 合一
                mae_pos.setdefault(key, []).append(float(abs(final[j] - obs[j])))
            order_true = idx[np.lexsort((idx, obs[idx]))]
            for pos, j in enumerate(order_true):
                if pos == 0:
                    k = "true-best"
                elif pos == len(order_true) - 1 and len(order_true) > 1:
                    k = "true-worst"
                else:
                    k = "true-mid"
                mae_true.setdefault(k, []).append(float(abs(final[j] - obs[j])))
            mae_by_bucket.setdefault(bkt, []).extend(np.abs(e).tolist())
            if 0 <= row.winner < c:
                winner_err.append(float(abs(final[row.winner] - obs[row.winner])))
        # 截断类
        st = row.trunc == TRUNC_STOP
        if st.any():
            n_stop += int(st.sum())
            d = final[st] - obs[st]
            stop_err.extend(d.tolist())
            stop_viol += int((d < 0).sum())
        cp = row.trunc == TRUNC_CAP
        if cp.any():
            n_cap += int(cp.sum())
            cap_err.extend((final[cp] - obs[cp]).tolist())

    def mean(x: list[float]) -> float:
        vals = [v for v in x if v is not None and not (isinstance(v, float) and math.isnan(v))]
        return float(np.mean(vals)) if vals else math.nan

    arr = np.asarray(err_all, dtype=np.float64)
    rounded_sq = float(np.mean(np.square(arr))) if arr.size else math.nan
    taus_a = np.asarray([v for v in taus if not math.isnan(v)], dtype=np.float64)
    rhos_a = np.asarray([v for v in rhos if not math.isnan(v)], dtype=np.float64)
    return {
        "rows": n_rows,
        "cands": int(sum(len(p) for p in preds)),
        "n_complete": n_complete,
        "n_stop": n_stop,
        "n_cap": n_cap,
        "top1_all": hit_all / n_rows if n_rows else math.nan,
        "top1_rankable_only": hit_rank / n_rows if n_rows else math.nan,
        "top1_leak_oracle": hit_leak_oracle / n_rows if n_rows else math.nan,
        "top1_baseline_always0": always0 / n_rows if n_rows else math.nan,
        "top1_baseline_random": inv_cands / n_rows if n_rows else math.nan,
        "top1_decidable": hit_all_decidable / max(n_decidable, 1),
        "n_decidable": n_decidable,
        "top1_tied": hit_all_tied / max(n_tied, 1),
        "n_tied": n_tied,
        "top1_by_bucket": {k: (top1_by_bucket_ok[k] / v, v) for k, v in top1_by_bucket_n.items()},
        "kendall_tau": mean(taus),
        "kendall_tau_median": float(np.median(taus_a)) if taus_a.size else math.nan,
        "kendall_rows": int(taus_a.size),
        "spearman_rho": mean(rhos),
        "spearman_median": float(np.median(rhos_a)) if rhos_a.size else math.nan,
        "mae": float(np.mean(np.abs(arr))) if arr.size else math.nan,
        "rmse": math.sqrt(rounded_sq) if arr.size else math.nan,
        "bias": float(np.mean(arr)) if arr.size else math.nan,
        "mae_by_pred_rank": {k: (mean(v), len(v)) for k, v in sorted(mae_pos.items())},
        "mae_by_true_rank": {k: (mean(v), len(v)) for k, v in mae_true.items()},
        "mae_by_bucket": {k: mean(v) for k, v in mae_by_bucket.items()},
        "n_by_bucket": {k: len(v) for k, v in mae_by_bucket.items()},
        "stop_signed_err": mean(stop_err),
        "stop_mae_vs_bound": mean([abs(x) for x in stop_err]),
        "stop_violation_rate": stop_viol / max(n_stop, 1),
        "cap_signed_err": mean(cap_err),
        "winner_mae": mean(winner_err),
        # ---- 搜索口径：选中的那个候选离最优有多远（单位：漏怪） ----
        "pick_minus_best": mean(pick_minus_best),
        "pick_minus_winner": mean(pick_minus_winner),
        "pick_is_best": pick_is_best / max(sum(1 for _ in pick_minus_best), 1),
        "pick0_minus_best": mean(pick0_minus_best),
        "pick0_is_best": pick0_is_best / max(len(pick0_minus_best), 1),
        "winner_minus_best": mean(winner_minus_best),
        "row_mean_mae": mean(row_mean_mae),
        "global_mean_mae": mean(global_mean_mae),
        "by_spread": {
            tag: {
                "rows": n_sub[tag],
                "mae": sub_mae[tag] / max(sub_mae_n[tag], 1),
                "row_mean_mae": sub_rowmean[tag] / max(sub_mae_n[tag], 1),
                "kendall_tau": sub_tau.get(tag, math.nan) / max(sub_tau_n.get(tag, 1), 1)
                if tag in sub_tau else math.nan,
                "kendall_rows": sub_tau_n.get(tag, 0),
                "pick_minus_best": sub_pick[tag] / max(n_sub[tag], 1),
                "pick0_minus_best": sub_pick0[tag] / max(n_sub[tag], 1),
            }
            for tag in ("all", "spread>=1", "spread>=2") if tag in n_sub
        },
    }


# ---------------------------------------------------------------------------
# 6. 4090 推理延迟（决定搜索宽度的那个数字）
# ---------------------------------------------------------------------------


@torch.no_grad()
def bench_latency(model, rows: list[RawRow], mode: str, device, iters: int = 30,
                  warmup: int = 10) -> dict[str, Any]:
    """两种口径：

    A. **搜索口径**：一个局面编码一次，然后给 C 个候选打分（``C = 1/16/64/256``）。
       这就是「局部搜索要评 N 个邻居」的真实形状 —— 编码器只在开始跑一次。
    B. **批口径**：``B = 16/64/256`` 个局面（每行自带 ~6 个候选）整批前向。
    """
    from statistics import median

    model.eval()
    out: dict[str, Any] = {"device": str(device), "dtype": "f32"}
    # 取一个候选数最多的真实行做「一个局面 + C 个候选」的模板
    src = max(rows, key=lambda r: r.n_cands)
    feats = _feats_of(src, mode)
    nf = feats.shape[1]
    one = collate_rows([src], mode, max_cands=len(feats))
    b1 = one[0].to(device)

    def timeit(fn) -> tuple[float, float]:
        """→ (单次调用 ms, 连续调用 ms)。两者都要：

        * **单次**（每次调用前后各同步一次）= 搜索里「就用这一次」的墙钟；
        * **连续**（N 次调用只同步一次）摊掉了同步/提交开销，是搜索连续跑时的稳态。
        这台机器上两者差得不多，因为瓶颈是每个算子的 CPU 提交（见 NOTES），不是 GPU。
        """
        for _ in range(warmup):
            fn()
        torch.cuda.synchronize()
        ts = []
        for _ in range(iters):
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            fn()
            torch.cuda.synchronize()
            ts.append((time.perf_counter() - t0) * 1e3)
        burst = max(20, iters * 2)
        bt = []
        for _ in range(5):
            torch.cuda.synchronize()
            t0 = time.perf_counter()
            for _ in range(burst):
                fn()
            torch.cuda.synchronize()
            bt.append((time.perf_counter() - t0) * 1e3 / burst)
        return float(median(ts)), float(median(bt))

    # A. 编码一次（48 条记录 / 一个局面）
    def encode():
        return model.encoder(b1.kind, b1.feats, b1.rec_mask)

    out["encode_one_state_ms"], out["encode_one_state_burst_ms"] = timeit(encode)

    # 单候选（B=1,C=1）：整条前向
    b_single = collate_rows([src], mode, max_cands=1)[0].to(device)

    def fwd_single():
        return model(b_single, want_aux=False)["score"]

    out["single_candidate_ms"], out["single_candidate_burst_ms"] = timeit(fwd_single)

    # A'. 编码一次 + 给 C 个候选打分（搜索的真实形状）
    for C in (16, 64, 256):
        k = max(1, max(len(r) for r in src.refs))
        refs = torch.full((1, C, k), -1, dtype=torch.long)
        for j in range(C):
            r = src.refs[j % len(src.refs)]
            if r:
                refs[0, j, : len(r)] = torch.tensor(r, dtype=torch.long)
        cf = torch.tensor(np.tile(feats[0], (C, 1))[None, :, :], dtype=torch.float32)
        cm = torch.ones(1, C, dtype=torch.bool)
        refs, cf, cm = refs.to(device), cf.to(device), cm.to(device)

        def score_c(_refs=refs, _cf=cf, _cm=cm):
            h, g = model.encoder(b1.kind, b1.feats, b1.rec_mask)
            return model.scorer(h, b1.rec_mask, _refs, _cf, _cm, g)

        t1, tb = timeit(score_c)
        out[f"search_C{C}_ms"] = out["encode_one_state_ms"] + t1
        out[f"search_C{C}_burst_ms"] = out["encode_one_state_burst_ms"] + tb
    # B. 整批前向
    for B in (16, 64, 256):
        chunk = [rows[i % len(rows)] for i in range(B)]
        batch = collate_rows(chunk, mode, max_cands=32)[0].to(device)

        def fwd_batch(_b=batch):
            return model(_b, want_aux=False)["score"]

        out[f"batch{B}_rows_ms"], out[f"batch{B}_rows_burst_ms"] = timeit(fwd_batch)
        out[f"batch{B}_per_row_burst_ms"] = out[f"batch{B}_rows_burst_ms"] / B

    # 半精度（部署若用 f16 权重）
    try:
        model16 = model.half()
        b16 = collate_rows([src], mode, max_cands=64)[0].to(device)
        refs = torch.zeros((1, 64, 1), dtype=torch.long, device=device)
        cf = torch.tensor(np.tile(feats[0], (64, 1))[None, :, :], dtype=torch.float16,
                          device=device)
        cm = torch.ones(1, 64, dtype=torch.bool, device=device)

        def f16_score():
            h, g = model16.encoder(b16.kind, b16.feats.half(), b16.rec_mask)
            return model16.scorer(h, b16.rec_mask, refs, cf, cm, g)

        out["search_C64_f16_ms"], _ = timeit(f16_score)
    except Exception as exc:  # f16 只是参考列，失败不影响主表
        out["search_C64_f16_ms"] = float("nan")
        out["f16_error"] = str(exc)
    finally:
        model.float()
    return out


# ---------------------------------------------------------------------------
# 6.5 诊断：这份 state 里到底有多少漏怪信号（岭回归探针，不需要 GPU）
# ---------------------------------------------------------------------------


def ridge_probe(data: dict[str, list[RawRow]], lam: float = 10.0) -> dict[str, float]:
    """用 24 个人挑的标量 + 候选的 (单位数, 平均行列, 行标准差) 拟合岭回归，估「线性上限」。

    为什么要它：如果连这组特征都只能做到某个 MAE，那么「网络做不到某个 MAE」就
    不是网络的问题。它同时给出几个零假设：

    * 常数预测（全局均值 / 最优常数）—— 绝对刻度的地板；
    * 只用轮次均值 —— 最便宜的「行难度」先验；
    * **行均值 oracle** —— 每个候选都猜「这一行的真实平均漏怪」的 MAE。任何
      **不能区分候选**的预测器都不可能比它更好，所以它是「候选区分的下界/天花板」。
    """
    trn, val = data["train"], data["val"]
    ytr = np.concatenate([r.leaks[r.complete] for r in trn if r.complete.any()])
    yva = np.concatenate([r.leaks[r.complete] for r in val if r.complete.any()])

    def cand_x(r: RawRow) -> np.ndarray:
        """每候选特征 = 行 meta + 候选聚合（与 ridge 无关，只是为了公平对比）。"""
        m = r.meta
        agg = np.zeros((r.n_cands, 4), np.float32)
        for i, u in enumerate(r.units):
            if u.shape[0]:
                agg[i] = [u.shape[0], u[:, 1].mean(), u[:, 2].mean(), u[:, 1].std()]
        return np.hstack([np.tile(m, (r.n_cands, 1)), agg])

    Xtr = np.concatenate([cand_x(r)[r.complete] for r in trn if r.complete.any()])
    Xva = np.concatenate([cand_x(r)[r.complete] for r in val if r.complete.any()])
    mu, sd = Xtr.mean(0), Xtr.std(0) + 1e-6
    Xtr = np.hstack([(Xtr - mu) / sd, np.ones((len(Xtr), 1))])
    Xva = np.hstack([(Xva - mu) / sd, np.ones((len(Xva), 1))])
    w = np.linalg.solve(Xtr.T @ Xtr + lam * np.eye(Xtr.shape[1]), Xtr.T @ ytr)
    pv = np.clip(Xva @ w, 0.0, None)

    out = {"val_cands": float(len(yva)), "ridge_mae": float(np.abs(pv - yva).mean()),
           "ridge_corr": float(np.corrcoef(pv, yva)[0, 1])}
    consts = np.arange(0.0, 8.01, 0.5)
    best = min(consts, key=lambda c: float(np.abs(yva - c).mean()))
    out["best_const"] = float(best)
    out["best_const_mae"] = float(np.abs(yva - best).mean())
    out["global_mean_mae"] = float(np.abs(yva - float(ytr.mean())).mean())
    # 只按轮次均值
    by_round: dict[int, list[float]] = {}
    for r in trn:
        m = r.leaks[r.complete]
        if m.size:
            by_round.setdefault(r.round, []).extend(m.tolist())
    rm = {k: float(np.mean(v)) for k, v in by_round.items()}
    err = [np.abs(r.leaks[r.complete] - rm.get(r.round, float(ytr.mean())))
           for r in val if r.complete.any()]
    out["round_mean_mae"] = float(np.concatenate(err).mean())
    # 行均值 oracle（不能区分候选时的最优）
    err = [np.abs(r.leaks[r.complete] - float(r.leaks[r.rankable].mean()))
           for r in val if r.complete.any() and r.rankable.any()]
    out["row_mean_oracle_mae"] = float(np.concatenate(err).mean())
    spread = np.array([float(r.leaks[r.rankable].max() - r.leaks[r.rankable].min())
                       for r in val if r.rankable.any()])
    out["spread_mean"] = float(spread.mean())
    out["spread_frac_ge2"] = float((spread >= 2).mean())
    return out


# ---------------------------------------------------------------------------
# 7. 主流程
# ---------------------------------------------------------------------------


def _fmt(x: float, nd: int = 3) -> str:
    return "n/a" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.{nd}f}"


def make_cfg(mode: str, roi: tuple[int, int, int, int] = DEFAULT_ROI,
             kind_vocab: int = KIND_BUCKETS) -> ModelConfig:
    nf = BASE_CAND_FEATURES if mode == "base" else layout_dim(roi)
    return ModelConfig(kind_vocab=kind_vocab, cand_features=nf)


def run_variant(name: str, feature_mode: str, data: dict[str, list[RawRow]],
                roi: tuple[int, int, int, int], args, device, outdir: str) -> dict[str, Any]:
    print(f"\n=== variant {name}（cand_features={make_cfg(feature_mode, roi).cand_features}）===")
    cfg = make_cfg(feature_mode, roi)
    model = build_model(cfg).to(device)
    print(model.describe())
    if device.type == "cuda":
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    mode = feature_mode
    train_rows, val_rows = data["train"], data["val"]
    print(f"[{mode}] train {len(train_rows)} 行 / val {len(val_rows)} 行（按 matchSeed 切分，"
          f"同一局整体落在一侧）")
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    steps_per_epoch = max(1, len(train_rows) // args.batch_size)
    total_steps = steps_per_epoch * args.epochs
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(
        opt, T_max=max(total_steps, 1), eta_min=args.lr * 0.1)
    scaler = torch.amp.GradScaler("cuda") if (args.amp and device.type == "cuda") else None
    # 全局均值基线（用 **train** 的完整候选算；只预测全局均值的 MAE 是「绝对刻度」的零假设）
    gm_vals = np.concatenate([r.leaks[r.complete] for r in train_rows if r.complete.any()]) \
        if any(r.complete.any() for r in train_rows) else np.zeros(1, np.float32)
    global_mean = float(gm_vals.mean())
    print(f"[{mode}] train 完整候选的平均漏怪 = {global_mean:.3f}（作为全局均值基线）")

    t_start = time.perf_counter()
    history = []
    for epoch in range(args.epochs):
        tr = train_epoch(model, train_rows, mode, args.batch_size, opt, scaler, device, epoch,
                         shuffle_buffer=args.shuffle_buffer, log_every=args.log_every,
                         w_pair=args.w_pair, w_hinge=args.w_hinge, grad_clip=args.grad_clip)
        for _ in range(int(tr["steps"])):
            sched.step()
        # 训练侧指标（抽样一部分，避免每 epoch 再跑全量）
        tr_sub = train_rows[: args.train_eval_rows]
        tr_m = evaluate(model, tr_sub, mode, args.eval_batch_size, device, global_mean=global_mean)
        va_m = evaluate(model, val_rows, mode, args.eval_batch_size, device, global_mean=global_mean)
        history.append({"epoch": epoch, "train": tr, "train_metrics": tr_m, "val_metrics": va_m})
        print(f"[{mode} e{epoch}] loss={tr['loss'] if 'loss' in tr else float('nan'):.4f} "
              f"reg={tr.get('reg', float('nan')):.3f} pair={tr.get('pair', float('nan')):.3f} "
              f"hinge={tr.get('hinge', float('nan')):.3f} | {tr['sps']:.0f} samples/s "
              f"({tr['secs']:.1f}s) | "
              f"train MAE={tr_m['mae']:.3f} top1={tr_m['top1_all']:.3f} | "
              f"val MAE={va_m['mae']:.3f} top1={va_m['top1_all']:.3f} "
              f"tau={va_m['kendall_tau']:.3f}", flush=True)
    wall = time.perf_counter() - t_start
    vram_alloc = vram_res = 0.0
    if device.type == "cuda":
        vram_alloc = torch.cuda.max_memory_allocated() / 2**20
        vram_res = torch.cuda.max_memory_reserved() / 2**20

    last = history[-1]
    print(f"[{name}] 训练耗时 {wall:.1f}s（{args.epochs} epoch，"
          f"{sum(h['train']['samples'] for h in history):.0f} 样本次）"
          f"显存峰值 allocated {vram_alloc:.0f} MiB / reserved {vram_res:.0f} MiB")

    # 延迟基准（部署关心 f32 eager）
    lat = bench_latency(model, val_rows, mode, device, iters=args.bench_iters)
    print(f"[{name}] 延迟: 单候选 {lat['single_candidate_ms']:.3f} ms · "
          f"量化局面+C: " + " ".join(f"C{C}={lat[f'search_C{C}_ms']:.3f}ms" for C in (16, 64, 256)) +
          f" · batch256={lat['batch256_rows_ms']:.1f} ms")

    # 存权重 + 导出
    os.makedirs(outdir, exist_ok=True)
    ckpt = os.path.join(outdir, f"ranker-{name}.pt")
    torch.save({"model": model.state_dict(), "cfg": cfg.to_dict(),
                "feature_mode": name, "extras": bool(args.extras),
                "metrics": last["val_metrics"],
                "history": [{"epoch": h["epoch"], "train": h["train"],
                             "val_metrics": h["val_metrics"]} for h in history]}, ckpt)
    exports = []
    exp_model = export_mod.load_model(ckpt, "default")
    for fmt in ("f32", "f16", "int8"):
        exports.append(export_mod.export_format(exp_model, os.path.join(outdir, f"ranker-{name}"), fmt))
    print(f"[{name}] 权重 → {ckpt}")
    print(export_mod.report(exports, exp_model))

    return {
        "mode": name, "params": model.n_params(), "history": history, "wall_secs": wall,
        "vram_alloc_mib": vram_alloc, "vram_reserved_mib": vram_res,
        "latency": lat, "val": last["val_metrics"], "train": last["train_metrics"],
        "ckpt": ckpt,
        "exports": {e.fmt: (e.path, e.file_bytes) for e in exports},
    }


def print_report(res: dict[str, Any], data: dict[str, list[RawRow]]) -> None:
    """把一轮的所有指标打成 markdown 表（NOTES 直接抄这些数字）。"""
    v = res["val"]
    tr = res["train"]
    print(f"\n########## {res['mode']} ##########")
    print(f"参数量 {res['params']:,} · train {len(data['train'])} 行 / val {len(data['val'])} 行 · "
          f"epochs {len(res['history'])} · 墙钟 {res['wall_secs']:.1f}s · "
          f"显存峰值 {res['vram_alloc_mib']:.0f}/{res['vram_reserved_mib']:.0f} MiB")
    print("\n| 指标 | 值 |")
    print("|---|---|")
    print(f"| top-1（部署条件，全部候选） | {100 * v['top1_all']:.2f} % ({int(round(v['top1_all'] * v['rows']))}/{v['rows']} 行) |")
    print(f"| top-1 基线：永远选候选 0 | {100 * v['top1_baseline_always0']:.2f} % |")
    print(f"| top-1 基线：随机 1/C | {100 * v['top1_baseline_random']:.2f} % |")
    print(f"| top-1 参考：只在 rankable 里选 | {100 * v['top1_rankable_only']:.2f} % |")
    print(f"| top-1 上限：完美泄漏回归器（true-leaks argmin） | {100 * v['top1_leak_oracle']:.2f} % |")
    print(f"| top-1 漏怪可判的行 | {100 * v['top1_decidable']:.2f} % ({v['n_decidable']} 行) |")
    print(f"| top-1 漏怪全平的行（只能靠 layers/序号） | {100 * v['top1_tied']:.2f} % ({v['n_tied']} 行) |")
    print(f"| Kendall τ-b（行内 rankable，{v['kendall_rows']} 行） | {v['kendall_tau']:.4f}（中位 {v['kendall_tau_median']:.4f}） |")
    print(f"| Spearman ρ | {v['spearman_rho']:.4f}（中位 {v['spearman_median']:.4f}） |")
    print(f"| MAE（完整候选，{v['n_complete']} 个） | {v['mae']:.3f} 漏怪 |")
    print(f"| RMSE | {v['rmse']:.3f} |")
    print(f"| 有符号偏差 pred-obs | {v['bias']:+.3f} |")
    print(f"| winner 候选的 MAE | {v['winner_mae']:.3f} |")
    print(f"| train MAE / top-1（同指标，抽样 {tr['rows']} 行） | {tr['mae']:.3f} / {100 * tr['top1_all']:.2f} % |")
    print("\n| 搜索口径（单位：漏怪，越接近 0 越好） | 值 |")
    print("|---|---|")
    print(f"| 网络选中候选比「漏怪最少」多几个（pick − best） | {v['pick_minus_best']:+.3f} |")
    print(f"| 网络选中候选比引擎 winner 多几个（pick − winner） | {v['pick_minus_winner']:+.3f} |")
    print(f"| 网络选中候选恰好就是漏怪最少的比例 | {100 * v['pick_is_best']:.2f} % |")
    print(f"| 永远选候选 0 时比「漏怪最少」多几个（同口径基线） | {v['pick0_minus_best']:+.3f} |")
    print(f"| 永远选候选 0 时命中漏怪最少的比例 | {100 * v['pick0_is_best']:.2f} % |")
    print(f"| 引擎 winner 比「漏怪最少」多几个（tiebreak 的代价） | {v['winner_minus_best']:+.3f} |")
    print(f"| 零假设：只预测 train 全局均值的 MAE | {_fmt(v['global_mean_mae'])} |")
    print(f"| 零假设：每行都猜「这一行的平均漏怪」的 MAE（无候选区分时的下界） | {_fmt(v['row_mean_mae'])} |")
    print("\n| 行内漏怪差距分桶（这才是候选区分能力） | 行数 | MAE | 都猜行均值的 MAE | Kendall τ | pick−best | 候选 0 的 pick−best |")
    print("|---|---|---|---|---|---|---|")
    for tag, d in v["by_spread"].items():
        print(f"| {tag} | {d['rows']} | {_fmt(d['mae'])} | {_fmt(d['row_mean_mae'])} | "
              f"{_fmt(d['kendall_tau'], 3)} ({d['kendall_rows']} 行) | {d['pick_minus_best']:+.3f} | "
              f"{d['pick0_minus_best']:+.3f} |")
    print("\n| 按预测排名位置的 MAE | MAE | n |")
    print("|---|---|---|")
    for k, (m, n) in v["mae_by_pred_rank"].items():
        label = {0: "第 1（预测最优）", 1: "第 2", 2: "第 3", 3: "第 4", 4: "≥第 5（预测最差）"}.get(k, str(k))
        print(f"| {label} | {m:.3f} | {n} |")
    print("\n| 按真实排名位置的 MAE | MAE | n |")
    print("|---|---|---|")
    for k in ("true-best", "true-mid", "true-worst"):
        if k in v["mae_by_true_rank"]:
            m, n = v["mae_by_true_rank"][k]
            print(f"| {k} | {m:.3f} | {n} |")
    print("\n| roundBand | top-1 | MAE | 完整候选数 |")
    print("|---|---|---|---|")
    for bkt in [b[0] for b in ROUND_BUCKETS]:
        t1 = v["top1_by_bucket"].get(bkt)
        if not t1:
            continue
        m = v["mae_by_bucket"].get(bkt, math.nan)
        n = v["n_by_bucket"].get(bkt, 0)
        print(f"| {bkt} | {100 * t1[0]:.2f} % ({t1[1]} 行) | {_fmt(m)} | {n} |")
    print("\n| truncated=\"stop\" 候选（只有下界） | 值 |")
    print("|---|---|")
    print(f"| 个数 | {v['n_stop']} |")
    print(f"| 有符号误差 pred − lower_bound | {v['stop_signed_err']:+.3f} |")
    print(f"| 对下界的 MAE | {v['stop_mae_vs_bound']:.3f} |")
    print(f"| 违反下界的比例（pred < 观测） | {100 * v['stop_violation_rate']:.2f} % |")
    print(f"| cap 候选的有符号误差（参考） | {v['cap_signed_err']:+.3f}（n={v['n_cap']}） |")
    lat = res["latency"]
    print("\n| 4090 推理延迟（f32 eager；单次 = 前后各同步一次，连续 = 摊销同步） | 单次 ms | 连续 ms |")
    print("|---|---|---|")
    print(f"| 单候选整条前向（B=1,C=1） | {lat['single_candidate_ms']:.3f} | {lat['single_candidate_burst_ms']:.3f} |")
    print(f"| 编码一个局面（~50 条记录） | {lat['encode_one_state_ms']:.3f} | {lat['encode_one_state_burst_ms']:.3f} |")
    for C in (16, 64, 256):
        print(f"| 局面编码一次 + 给 {C} 个候选打分 | {lat[f'search_C{C}_ms']:.3f} | "
              f"{lat[f'search_C{C}_burst_ms']:.3f} |")
    for B in (16, 64, 256):
        print(f"| 整批前向 B={B} 行（每行 ~6 候选） | {lat[f'batch{B}_rows_ms']:.2f} | "
              f"{lat[f'batch{B}_rows_burst_ms']:.2f}（{lat[f'batch{B}_per_row_burst_ms']:.4f}/行） |")
    print(f"| f16 权重下 编码+64 候选 | {_fmt(lat.get('search_C64_f16_ms', math.nan))} | — |")


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="leaks 回归训练器（真数据，4090）")
    ap.add_argument("--data", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "out", "coop1-abyss-v2",
        "coop1-abyss-v2.jsonl"))
    ap.add_argument("--out", default=os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "..", "out", "models"))
    ap.add_argument("--json-out", default="", help="把本轮全部指标写成 JSON（默认 <out>/ranker-report.json）")
    ap.add_argument("--feature-mode", default="base", choices=["base", "layout"])
    ap.add_argument("--extras", action="store_true",
                    help="补行级上下文（round/rule）+ 手牌记录并重建 refs（见 _extra_records）")
    ap.add_argument("--w-pair", type=float, default=W_PAIR, help="泄漏序 pairwise 权重")
    ap.add_argument("--w-hinge", type=float, default=W_HINGE, help="stop 单边 hinge 权重")
    ap.add_argument("--grad-clip", type=float, default=1.0, help="梯度裁剪范数（0 = 不裁）")
    ap.add_argument("--band", default="main", choices=["main", "all"],
                    help="main = 只训 R5+（SCHEMA §2 的下游默认；early 判别率只有 15–18 %%）")
    ap.add_argument("--epochs", type=int, default=4)
    ap.add_argument("--batch-size", type=int, default=128)
    ap.add_argument("--eval-batch-size", type=int, default=128)
    ap.add_argument("--lr", type=float, default=8e-4)
    ap.add_argument("--weight-decay", type=float, default=0.01)
    ap.add_argument("--val-frac", type=float, default=0.15)
    ap.add_argument("--shuffle-buffer", type=int, default=4096)
    ap.add_argument("--train-eval-rows", type=int, default=3000)
    ap.add_argument("--limit-rows", type=int, default=0, help="只读前 N 行（冒烟）")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--amp", action="store_true", default=True)
    ap.add_argument("--no-amp", dest="amp", action="store_false")
    ap.add_argument("--log-every", type=int, default=100)
    ap.add_argument("--bench-iters", type=int, default=30)
    ap.add_argument("--ridge-probe", action="store_true",
                    help="只跑诊断：常数/轮次均值/行均值 oracle + 岭回归探针，不训练")
    args = ap.parse_args(argv)

    device = sup.pick_device(args.device)
    torch.manual_seed(0)
    if device.type == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        print(f"[ranker] torch {torch.__version__} · cuda {torch.version.cuda} · "
              f"{torch.cuda.get_device_name(0)} "
              f"({torch.cuda.get_device_properties(0).total_memory / 2**30:.1f} GiB)")
    else:
        print("[ranker] 警告：没有 CUDA，延迟数字不可用")

    t0 = time.perf_counter()
    splitter = sup.SeedSplitter(args.val_frac)
    band = None if args.band == "all" else args.band
    data, roi = load_rows(args.data, splitter, limit_rows=args.limit_rows, band=band,
                          extras=args.extras)
    print(f"[ranker] 读取+解析 {sum(len(v) for v in data.values())} 行用了 "
          f"{time.perf_counter() - t0:.1f}s（缓存成 RawRow，之后每 epoch 不再读 JSONL）")
    print(f"[ranker] 部署区 ROI（由 train 切分估出）= row {roi[0]}–{roi[1]} × col {roi[2]}–{roi[3]}"
          f"（layout 特征 {layout_dim(roi)} 维）")
    print(f"[ranker] variant = feature_mode={args.feature_mode} extras={args.extras} "
          f"loss = reg 1.0 + pair {args.w_pair} + hinge {args.w_hinge} · grad_clip {args.grad_clip}")
    if args.limit_rows:
        print(f"[ranker] --limit-rows {args.limit_rows} 生效，指标只用于冒烟")

    if args.ridge_probe:
        p = ridge_probe(data)
        print("\n| 探针（val 完整候选 / 行） | 值 |")
        print("|---|---|")
        print(f"| 候选数 / 行数 | {int(p['val_cands'])} / {len(data['val'])} |")
        print(f"| 最优常数 {p['best_const']:.1f} 的 MAE | {p['best_const_mae']:.3f} |")
        print(f"| 全局均值的 MAE | {p['global_mean_mae']:.3f} |")
        print(f"| 只用轮次均值的 MAE | {p['round_mean_mae']:.3f} |")
        print(f"| 岭回归（24 个手挑标量 + 候选聚合）的 MAE | {p['ridge_mae']:.3f} |")
        print(f"| 岭回归的 pred/obs 相关 | {p['ridge_corr']:.3f} |")
        print(f"| 行均值 oracle 的 MAE（不能区分候选时的天花板） | {p['row_mean_oracle_mae']:.3f} |")
        print(f"| 行内漏怪差距：均值 / spread≥2 的行占比 | {p['spread_mean']:.2f} / {100 * p['spread_frac_ge2']:.1f} % |")
        return 0

    name = args.feature_mode + ("+extras" if args.extras else "")
    results = [run_variant(name, args.feature_mode, data, roi, args, device, args.out)]
    for r in results:
        print_report(r, data)

    payload = {
        "data": args.data, "band": args.band, "val_frac": args.val_frac,
        "epochs": args.epochs, "batch_size": args.batch_size, "rows": {
            "train": len(data["train"]), "val": len(data["val"])},
        "feature_mode": args.feature_mode, "extras": args.extras,
        "w_pair": args.w_pair, "w_hinge": args.w_hinge, "grad_clip": args.grad_clip,
        "roi": list(roi),
        "variants": results,
    }
    jout = args.json_out or os.path.join(args.out, f"ranker-report-{name}.json")
    os.makedirs(os.path.dirname(jout), exist_ok=True)
    with open(jout, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, default=float)
    print(f"\n[ranker] 汇总 → {jout}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
