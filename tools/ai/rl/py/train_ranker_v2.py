"""训练「候选布局泄漏数回归器」v2：**逐棋子落点真正进入网络**，标签按删失处理。

为什么要有 v2（v1 的失败诊断，见 ``tools/ai/rl/NOTES-train-p1.md``）
--------------------------------------------------------------------
v1 把候选压成 8 个标量（其中 5 个是**这个候选真跑出来的结果**，部署时不存在，必须屏蔽），
位置来自 ``state.board``（**备战之前**的站位）—— 网络在评价一个它看不见的布局。实测：

* top-1 16.84 %，比「永远选候选 0」的 26.79 % 还低；MAE 6.20 个漏怪（「都猜行均值」只要 1.04）；
* 补了 41 维布局特征后 MAE 降到 4.88，top-1 反而跌到 13.51 % —— **方向对、力度远远不够**；
* 28 % 的候选是 ``truncated:"stop"``（只有下界），其中 55–61 % 被预测到**低于已知下界**。

v2 做了三件事：

1. **每个上阵棋子一个 token**（``PlacementEncoder``，见 ``model.py``）：棋子的 ``charId``
   （embedding）+ 所在格 ``row/col`` + 朝向 + 装备 + 精锐 + 职业/位置类
   + 数据表战力（maxHp/atk/def/res/blockCnt/bat/aspd/rangeCells）
   + **与该格相关的引擎几何**（这个朝向的攻击范围覆盖了走廊的几格、朝哪边、够不够得着
   刷怪侧、挡不挡得住）。同一候选的棋子 token 在**候选内**做自注意力再池化，
   得到候选级布局向量；局面编码（``EntityEncoder``）**只跑一次**（同一行的候选共享局面）。
2. **标签按删失处理**：``truncated:"stop"`` 是「只观测到下界」的删失样本，用**删失似然**
   ``-log P(Y ≥ obs) ≈ softplus((obs − pred)/σ)``（一侧强、一侧轻的非对称惩罚），
   而不是 v1 的 0.25 权重单边 hinge；``cap`` 同为下界但引擎照常拿它排序，所以
   **cap 单独一路**（删失惩罚更轻 + 照常进 pairwise）。主任务仍是**回归 leaks 绝对值**。
3. **pairwise 只在「两个候选确实不同」的候选对上算**（全平的行贡献零梯度，单独统计占比）。

数据口径（``tools/ai/rl/SCHEMA.md`` 是唯一事实来源）
----------------------------------------------------
* 一行 = 一次备战；``candidates[i].units`` = ``[uid, row, col, dir]``，``uid`` 指向
  ``state`` 里（棋盘 / 手牌 / 暂存 / 商店槽）的棋子。实测 **100 % 的 uid 都能解析**
  （只看 ``state.board`` 只有 95.34 %）。
* 训练/验证**按 ``matchSeed`` 用 splitmix64 哈希切分**（``supervised.SeedSplitter``），
  同一局的所有行整体落在一侧，绝不按行切。
* 只训 ``main`` 段（R5+）。

验收口径（与 v1 不同，这里才是「值不值得拿去做搜索」的判据）
------------------------------------------------------------
* ``B6`` = 引擎跑 6 场真 Battle 的平均最优漏怪（本文件在 held-out 上**复算**，
  行内取前 6 个 ``scored`` 候选的最小 ``leaks`` 再对行求均值）。
* ``ΔN`` = 网络给整行候选池打分、取 top-1、再看它**真实**的 ``leaks``，减去同一批行上的 ``B6``。
  **ΔN < 0 才算有用**。数据里每行只有 2–16 个候选（R5+ 均值 6.5），所以「64 个候选」
  只能用「这一行全部候选」近似 —— 这一点在 NOTES 里写清楚，不拿它当有利口径。
* 辅助：**只在有判别力的行上**算 top-1 / Kendall τ / MAE（按预测排名位置与 roundBand 拆），
  全平的行单独统计占比。

用法::

    python train_ranker_v2.py --epochs 12                       # 正式
    python train_ranker_v2.py --epochs 12 --no-placement        # 消融：去掉布局支路
    python train_ranker_v2.py --limit-rows 1200 --epochs 1 --batch-size 64   # 冒烟
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import time
from dataclasses import dataclass, field
from typing import Any, Optional

import numpy as np
import torch
from torch import Tensor
from torch.nn import functional as F

import supervised as sup
from model import EntityBatch, ModelConfig, build_model_v2

# ---------------------------------------------------------------------------
# 常量
# ---------------------------------------------------------------------------

HERE = os.path.dirname(os.path.abspath(__file__))
RL_ROOT = os.path.normpath(os.path.join(HERE, ".."))
REPO_ROOT = os.path.normpath(os.path.join(RL_ROOT, "..", "..", ".."))

# v2 的实体记录数值维数：v1 的 8 维**原样放在前 8 位**，后 8 位留给 v2 补的记录
# （敌人 / 盟约 / 行上下文）。这样 v1 的 `state_to_records` 可以零改动复用。
NUM_FEATURES = 16
V1_FEATURES = sup.NUM_FEATURES   # 8

# 逐棋子数值特征维数。**这 28 个槽与 ``tools/ai/rl/obs.mjs`` 的 ``PLACE_NUMS`` 逐一对应**
# （那边的槽位是 8..35，即 ``NUM_DIM = 36`` 里除去共享的 ``NUM`` 块 0..7），
# 所以 JS 侧部署时编码出来的向量与训练时吃的是同一组量。
PLACE_FEATS = 28
PLACE_FEAT_NAMES = (
    "tier", "golden", "n_items", "row_norm", "col_norm", "drow_from_pre", "dcol_from_pre",
    "moved", "from_bench", "maxHp_lg", "atk", "def", "res", "block", "bat", "aspd",
    "range_cells", "range_in_rect", "range_right", "range_left", "range_same_row",
    "range_rows", "reach_plus", "reach_minus", "covers_gate_side", "can_hit_fly",
    "count", "col_dist_gate",
)

# 候选级标量（不含任何「这个候选真跑出来的结果」，部署时都拿得到）
CAND_SCALARS = 16
CAND_SCALAR_NAMES = (
    "n_units", "mean_row", "mean_col", "std_row", "std_col",
    "n_melee", "n_ranged", "sum_block", "n_distinct_rows", "n_distinct_dirs",
    "mean_disp", "max_disp", "frac_moved", "n_distinct_chars", "sum_tier", "n_golden",
)

# 实体类型哈希分桶：state 记录沿用 v1 的 512（[0,512)），v2 补的记录放在 [512, 4096)
KIND_BUCKETS_V1 = sup.KIND_BUCKETS          # 512
KIND_BUCKETS_V2 = 4096
KIND_V2_OFFSET = KIND_BUCKETS_V1

MAX_UNITS = 12
TRUNC_NONE, TRUNC_STOP, TRUNC_CAP = 0, 1, 2

# 棋盘几何（shared/constants.js GEO + server/match/board.js FIELD）
FIELD_R0, FIELD_R1, FIELD_C0, FIELD_C1 = 9, 12, 2, 10
RECT_R0, RECT_R1, RECT_C0, RECT_C1 = 9, 12, 0, 10
GATE_COL = RECT_C1          # 敌人从这一侧进场（dir.js: 默认朝向 RIGHT = 朝闸门）
GATE_SIDE_COL = 9           # 「够得着刷怪侧」的列门槛
DIR_NAMES = ("UP", "RIGHT", "DOWN", "LEFT")
CLS_ID = {"melee": 1, "ranged": 2, "all": 3, "high": 4}

ROUND_BUCKETS = (("R5-R9", 5, 9), ("R10-R13", 10, 13), ("R14", 14, 14), ("R15+", 15, 99))


def kind_id_v2(text: str) -> int:
    """v2 补的记录的 kind id：落在 [512, 4096)，与 v1 的 state 记录（[0,512)）不重叠。

    这样「敌人 / 盟约 / 行上下文」各有自己的 embedding 桶，不会被 v1 的通用压平器
    （它把所有 ``nextEnemies`` 元素都记成 ``nextEnemies:?``）吞掉身份。
    """
    h = 0x811C9DC5
    for byte in text.encode("utf-8"):
        h ^= byte
        h = (h * 0x01000193) & 0xFFFFFFFF
    return KIND_V2_OFFSET + 1 + h % (KIND_BUCKETS_V2 - KIND_V2_OFFSET - 1)


def num_scale(x: float) -> float:
    """与 ``supervised.num_scale`` 同一套缩放（sign*log1p(|x|)/2，截到 ±6）。"""
    v = float(x)
    if not math.isfinite(v):
        return 0.0
    return max(-6.0, min(6.0, math.copysign(math.log1p(abs(v)), v) / 2.0))


def _f(v: Any, default: float = 0.0) -> float:
    """数据表里的「数值」字段有时是字符串（如 enemies.json 的 rank='NORMAL'）——只收真数值。"""
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else default


def lg(x: float, d: float = 64.0) -> float:
    v = float(x)
    return math.log1p(v) / math.log1p(d) if math.isfinite(v) and v > 0 else 0.0


# ---------------------------------------------------------------------------
# 1. 数据表（棋子的身份 / 战力 / 攻击范围）
# ---------------------------------------------------------------------------


@dataclass
class PieceTable:
    """``data/chess.json`` + ``data/tokens.json`` 的只读投影。

    为什么从数据表取而不是从 JSONL 取：JSONL 的 ``state`` 只给 ``{uid, kind, id, golden,
    tier, items, count, ownerUid, row, col, dir}`` —— **没有任何战力数值**。v1 的
    ``_numeric_values`` 于是只能看到 uid/tier/count/row/col 这几个数，网络根本不知道
    这 8 颗棋子是谁、有多强。数据表是静态的（不随对局变化），用它补身份与战力不构成泄漏。
    """

    char_ids: list[str] = field(default_factory=list)
    char_index: dict[str, int] = field(default_factory=dict)
    item_index: dict[str, int] = field(default_factory=dict)
    prof_index: dict[str, int] = field(default_factory=dict)
    pieces: dict[str, dict[str, Any]] = field(default_factory=dict)   # chessId / tokenId → 投影
    enemies: dict[str, dict[str, float]] = field(default_factory=dict)

    @property
    def char_vocab(self) -> int:
        return len(self.char_ids) + 1

    @property
    def item_vocab(self) -> int:
        return len(self.item_index) + 1

    @property
    def prof_vocab(self) -> int:
        return len(self.prof_index) + 1


def rotate_offset(dr: int, dc: int, d: int) -> tuple[int, int]:
    if d == 0:      # UP
        return dc, -dr
    if d == 2:      # DOWN
        return -dc, dr
    if d == 3:      # LEFT
        return -dr, -dc
    return dr, dc   # RIGHT


def _range_stats(grid: Optional[list], r: int, c: int, d: int) -> tuple[float, ...]:
    """该棋子在这一格、这个朝向下，攻击范围与「走廊」的几何关系（引擎范围表直接算出来）。

    走廊 = 战斗矩形 rows 9–12 × cols 0–10（``GEO.NORMAL_RECT``，敌人从这里走过）；
    闸门侧 = 列 ≥ ``GATE_SIDE_COL``（敌人从右边进场，见 ``dir.js`` "default RIGHT, toward
    the gates"）。这些量**不是结果**，是布局的函数，部署时同样算得出来。
    """
    cells = []
    for g in grid or []:
        if not isinstance(g, (list, tuple)) or len(g) < 2:
            continue
        try:
            dr, dc = int(g[0]), int(g[1])
        except (TypeError, ValueError):
            continue
        ar, ac = rotate_offset(dr, dc, d)
        cells.append((r + ar, c + ac))
    if not cells:
        return (0.0,) * 9
    in_rect = sum(1 for (rr, cc) in cells if RECT_R0 <= rr <= RECT_R1 and RECT_C0 <= cc <= RECT_C1)
    right = sum(1 for (_, cc) in cells if cc > c)
    left = sum(1 for (_, cc) in cells if cc < c)
    same_row = sum(1 for (rr, _) in cells if rr == r)
    rows = len({rr for (rr, _) in cells})
    reach_plus = max(cc for (_, cc) in cells) - c
    reach_minus = c - min(cc for (_, cc) in cells)
    gate_side = 1.0 if any(cc >= GATE_SIDE_COL for (_, cc) in cells) else 0.0
    return (in_rect, right, left, same_row, rows, reach_plus, reach_minus, gate_side, len(cells))


def load_tables(root: str = REPO_ROOT) -> PieceTable:
    """读 ``data/chess.json`` / ``data/tokens.json`` / ``data/items.json`` / ``data/enemies.json``。

    词表按**键名排序**构造，与对局内容无关 —— 同一份数据在任何 seed / 任何回合都给出同一张表。
    """
    def read(name: str) -> dict:
        with open(os.path.join(root, "data", name), "r", encoding="utf-8") as fh:
            return json.load(fh)

    chess = read("chess.json")
    tokens = read("tokens.json")
    items = read("items.json")
    enemies = read("enemies.json")

    tab = PieceTable()
    char_ids: set[str] = set()
    profs: set[str] = set()

    def piece_projection(rec: dict, ident: str, is_token: bool) -> dict[str, Any]:
        st = rec.get("stats") if isinstance(rec.get("stats"), dict) else {}
        pos = rec.get("position")
        cls = "all"
        if isinstance(pos, str):
            up = pos.upper()
            cls = "melee" if up == "MELEE" else "ranged" if up == "RANGED" else "all"
        grid = rec.get("rangeGrid")
        dmg = rec.get("dmgType") if isinstance(rec.get("dmgType"), str) else ""
        return {
            "char": ident,
            "cls": CLS_ID.get(cls, 3),
            "prof": rec.get("profession") if isinstance(rec.get("profession"), str) else "",
            "tier": int(_f(rec.get("tier"))),
            "maxHp": _f(st.get("maxHp")),
            "atk": _f(st.get("atk")),
            "def": _f(st.get("def")),
            "res": _f(st.get("res")),
            "block": _f(st.get("blockCnt")),
            "bat": _f(st.get("bat")),
            "aspd": _f(st.get("aspd")),
            "grid": grid if isinstance(grid, list) else None,
            "nRange": float(len(grid)) if isinstance(grid, list) else 0.0,
            "fly": 1.0 if rec.get("canHitFly") else 0.0,
            "phys": 1.0 if dmg == "phys" else 0.0,
            "arts": 1.0 if dmg == "arts" else 0.0,
            "heal": 1.0 if dmg == "heal" else 0.0,
            "isToken": 1.0 if is_token else 0.0,
        }

    for cid in sorted(chess):
        rec = chess[cid] if isinstance(chess[cid], dict) else {}
        ident = rec.get("charId") if isinstance(rec.get("charId"), str) else cid
        char_ids.add(ident)
        proj = piece_projection(rec, ident, False)
        profs.add(proj["prof"])
        tab.pieces[cid] = proj
    for tid in sorted(tokens):
        rec = tokens[tid] if isinstance(tokens[tid], dict) else {}
        ident = rec.get("tokenId") if isinstance(rec.get("tokenId"), str) else tid
        char_ids.add(ident)
        proj = piece_projection(rec, ident, True)
        profs.add(proj["prof"])
        tab.pieces[tid] = proj

    tab.char_ids = sorted(char_ids)
    tab.char_index = {c: i + 1 for i, c in enumerate(tab.char_ids)}
    tab.item_index = {k: i + 1 for i, k in enumerate(sorted(items))}
    prof_list = sorted(p for p in profs if p)
    tab.prof_index = {p: i + 1 for i, p in enumerate(prof_list)}

    for key in enemies:
        rec = enemies[key] if isinstance(enemies[key], dict) else {}
        st = rec.get("stats") if isinstance(rec.get("stats"), dict) else {}
        tab.enemies[key] = {
            "maxHp": _f(st.get("maxHp")),
            "atk": _f(st.get("atk")),
            "def": _f(st.get("def")),
            "res": _f(st.get("res")),
            "moveSpeed": _f(st.get("moveSpeed")),
            "block": _f(st.get("blockCnt")),
            "lpr": _f(st.get("lpr")),
            "fly": 1.0 if rec.get("isFlyEnemy") else 0.0,
            "rank": _f(rec.get("rank")),
        }
    return tab


# ---------------------------------------------------------------------------
# 2. 一行 → RawRow（流式读一遍，缓存在内存里；每 epoch 不再碰 JSONL）
# ---------------------------------------------------------------------------


def _uid_map(state: dict[str, Any]) -> dict[int, dict[str, Any]]:
    """``uid → 棋子对象``。实测覆盖候选 ``units`` 的 **100 %**（只看 ``board`` 只有 95.34 %，
    剩下的 4.66 % 是替补上场的棋子，必须把 ``hand`` / ``temp`` / ``shop.slots`` 也算上）。"""
    out: dict[int, dict[str, Any]] = {}
    layers = [state.get("board"), state.get("hand"), state.get("temp")]
    shop = state.get("shop")
    if isinstance(shop, dict):
        layers.append(shop.get("slots"))
    for lst in layers:
        if not isinstance(lst, list):
            continue
        for el in lst:
            if isinstance(el, dict):
                uid = el.get("uid")
                if isinstance(uid, int) and not isinstance(uid, bool):
                    out.setdefault(uid, el)
    return out


def _board_pos(state: dict[str, Any]) -> dict[int, tuple[float, float]]:
    """``state.board`` 的 uid → (row, col)：**备战之前**的站位，用来算候选把这个棋子挪了多远。"""
    out: dict[int, tuple[float, float]] = {}
    board = state.get("board")
    if isinstance(board, list):
        for el in board:
            if not isinstance(el, dict):
                continue
            uid, r, c = el.get("uid"), el.get("row"), el.get("col")
            if isinstance(uid, int) and not isinstance(uid, bool) \
                    and isinstance(r, (int, float)) and isinstance(c, (int, float)):
                out[uid] = (float(r), float(c))
    return out


def _extra_records(obj: dict[str, Any], state: dict[str, Any], tab: PieceTable
                   ) -> tuple[np.ndarray, np.ndarray, dict[int, int]]:
    """v2 补的实体记录（kind 落在 [512,4096)）：行上下文 / 敌人 / 盟约 / 场上棋子 / 手牌与暂存棋子。

    为什么需要它们（都是 v1 的通用压平器取不到的身份信息）：

    * ``round`` / ``roundBand`` / ``rule`` 是 JSONL 的**行字段**，不在 ``state`` 里 ——
      「只用回合数均值」就比全局均值好 0.4 个漏怪，而 v1 的网络看不到回合号。
    * ``nextEnemies[].enemyKey`` 是字符串，``_numeric_values`` 只收数值 ⇒ **敌人身份丢失**
      （只留下 count / t）。这一波是什么敌人，是「这一行漏怪多少」最主要的驱动之一。
      这里把它记成 ``enemy:<enemyKey>`` 并带上数据表战力。
    * ``bonds[].bondId`` 同理丢失（全部压成 ``bonds:?``）。
    * **场上棋子的战力**：``state`` 只给 ``uid/kind/id/golden/tier/items/count/row/col/dir``，
      一个 ``maxHp``/``atk``/``def`` 都没有。记成 ``piece:<charId>`` 并带上数据表数值 ——
      「我方这一波有多强」是行难度的另一半（另一半是敌人）。这些记录同时是候选 ``refs`` 的落点。
    * ``hand`` 是 ``[null, null, {...}]`` 的稀疏表，v1 的压平器看到首元素是 null 就整张丢掉。

    返回 ``(kind[N], feats[N,16], {uid: 记录下标})``（下标已经加上 state 记录的偏移）。
    """
    kinds: list[int] = []
    feats: list[np.ndarray] = []
    uids: dict[int, int] = {}

    def push(kind: str, nums16: list[float]) -> int:
        f = np.zeros(NUM_FEATURES, dtype=np.float32)
        f[: min(len(nums16), NUM_FEATURES)] = nums16[:NUM_FEATURES]
        kinds.append(kind_id_v2(kind))
        feats.append(f)
        return len(kinds) - 1

    rnd = float(obj.get("round") or 0)
    boss = 1.0 if obj.get("rule") == "boss" else 0.0
    cands = obj.get("candidates") or []
    push("rowctx", [
        num_scale(rnd), boss,
        1.0 if obj.get("roundBand") == "main" else 0.0,
        1.0 if obj.get("bossRound") else 0.0,
        1.0 if obj.get("hiddenRound") else 0.0,
        num_scale(rnd - 9.0),
        num_scale(len(cands)),
        num_scale(state.get("deployCount") or 0),
    ])

    enemies = state.get("nextEnemies")
    if isinstance(enemies, list):
        for e in enemies:
            if not isinstance(e, dict):
                continue
            key = e.get("enemyKey") if isinstance(e.get("enemyKey"), str) else "?"
            st = tab.enemies.get(key, {})
            gate = e.get("gate") if isinstance(e.get("gate"), str) else ""
            push(f"enemy:{key}", [
                lg(st.get("maxHp", 0), 4000.0),
                num_scale(st.get("atk", 0) / 100.0),
                num_scale(st.get("def", 0) / 8.0),
                num_scale(st.get("res", 0)),
                num_scale(st.get("moveSpeed", 0)),
                num_scale(st.get("block", 0)),
                num_scale(e.get("count") or 0),
                num_scale(e.get("t") or 0),
                1.0 if gate == "upper" else 0.0,
                1.0 if gate == "lower" else 0.0,
                1.0 if e.get("fly") else 0.0,
                1.0 if e.get("elite") else 0.0,
                1.0 if e.get("boss") else 0.0,
                1.0 if st.get("fly") else 0.0,
                num_scale(st.get("lpr", 0)),
                num_scale(st.get("rank", 0)),
            ])

    bonds = state.get("bonds")
    if isinstance(bonds, list):
        for b in bonds:
            if not isinstance(b, dict):
                continue
            bid = b.get("bondId") if isinstance(b.get("bondId"), str) else "?"
            th = b.get("thresholds") if isinstance(b.get("thresholds"), list) else []
            push(f"bond:{bid}", [
                num_scale(b.get("count") or 0),
                num_scale(b.get("tier") or 0),
                lg(b.get("layers") or 0, 64.0),
                1.0 if b.get("active") else 0.0,
                num_scale(th[0] if len(th) > 0 else 0),
                num_scale(th[1] if len(th) > 1 else 0),
                num_scale(th[2] if len(th) > 2 else 0),
                1.0 if b.get("countsHand") else 0.0,
            ])

    # 场上棋子：**带数据表战力**。v1 的通用压平器只能从 state 里拿到 uid/tier/count/row/col，
    # 一个 maxHp/atk/def 都没有 —— 而「我方这一波有多强」是行难度的另一半（另一半是敌人）。
    # 这些记录同时是候选 `refs` 的落点（uid 表在下面接管优先级）。
    board = state.get("board")
    if isinstance(board, list):
        for el in board:
            if not isinstance(el, dict):
                continue
            proj = tab.pieces.get(el.get("id")) if isinstance(el.get("id"), str) else None
            if not proj:
                continue
            nums = [
                lg(proj["maxHp"], 4000.0), num_scale(proj["atk"] / 100.0),
                num_scale(proj["def"] / 8.0), num_scale(proj["res"]),
                proj["block"], proj["bat"], num_scale(proj["aspd"] / 100.0),
                proj["nRange"] / 32.0, proj["fly"], proj["phys"], proj["arts"],
                proj["heal"], proj["isToken"],
                num_scale(el.get("tier") or 0), 1.0 if el.get("golden") else 0.0,
                num_scale(el.get("count") or 1),
            ]
            idx = push(f"piece:{proj['char']}", nums)
            uid = el.get("uid")
            if isinstance(uid, int) and not isinstance(uid, bool):
                uids[uid] = idx

    # 手牌 / 暂存 / 商店槽里的棋子：既是 refs 的落点，也是「替补席上有什么」的信息
    containers = [("hand", state.get("hand")), ("temp", state.get("temp"))]
    shop = state.get("shop")
    if isinstance(shop, dict):
        containers.append(("shopSlot", shop.get("slots")))
    for name, lst in containers:
        if not isinstance(lst, list):
            continue
        for el in lst:
            if not isinstance(el, dict):
                continue
            proj = tab.pieces.get(el.get("id")) if isinstance(el.get("id"), str) else None
            nums = [
                num_scale(el.get("tier") or 0),
                1.0 if el.get("golden") else 0.0,
                num_scale(len(el.get("items") or [])),
                num_scale(el.get("count") or 0),
            ]
            if proj:
                nums += [lg(proj["maxHp"], 4000.0), num_scale(proj["atk"] / 100.0),
                         num_scale(proj["block"]), proj["isToken"]]
            idx = push(f"{name}:{el.get('kind') or '?'}", nums)
            uid = el.get("uid")
            if isinstance(uid, int) and not isinstance(uid, bool):
                uids[uid] = idx
    return (np.asarray(kinds, dtype=np.int64),
            np.asarray(feats, dtype=np.float32).reshape(len(feats), NUM_FEATURES) if feats
            else np.zeros((0, NUM_FEATURES), np.float32),
            uids)


def _cand_scalars(units: np.ndarray, pos: dict[int, tuple[float, float]],
                  tab: PieceTable, uid_map: dict[int, dict[str, Any]]) -> np.ndarray:
    """候选自身 16 个标量（**不含任何结果特征**，部署时都拿得到）。

    v1 的 ``_cand_features`` 里 8 维有 5 维是「这个候选真跑出来的结果」
    （leaks / leaderDmg / kills / complete / layers）；那 5 维在搜索时不存在，
    喂进去等于抄答案。这里一个都不留。
    """
    out = np.zeros(CAND_SCALARS, dtype=np.float32)
    n = int(units.shape[0])
    if n == 0:
        return out
    rows = units[:, 1]
    cols = units[:, 2]
    melee = ranged = 0
    blocks = 0.0
    tiers = 0.0
    goldens = 0
    disp = np.zeros(n, dtype=np.float32)
    for i in range(n):
        uid = int(units[i, 0])
        piece = uid_map.get(uid) or {}
        proj = tab.pieces.get(piece.get("id")) if isinstance(piece.get("id"), str) else None
        if proj:
            if proj["cls"] == 1:
                melee += 1
            elif proj["cls"] == 2:
                ranged += 1
            blocks += proj["block"]
        tiers += float(piece.get("tier") or 0) if isinstance(piece.get("tier"), (int, float)) else 0.0
        if piece.get("golden"):
            goldens += 1
        p = pos.get(uid)
        if p is not None:
            disp[i] = math.hypot(float(rows[i]) - p[0], float(cols[i]) - p[1])
    out[:] = [
        num_scale(n / 8.0),
        num_scale((rows.mean() - FIELD_R0) / 3.0),
        num_scale((cols.mean() - FIELD_C0) / 8.0),
        num_scale(rows.std() / 3.0),
        num_scale(cols.std() / 8.0),
        num_scale(melee / 8.0),
        num_scale(ranged / 8.0),
        num_scale(blocks / 12.0),
        num_scale(len(set(int(r) for r in rows)) / 4.0),
        num_scale(len(set(int(v) for v in units[:, 3])) / 4.0),
        num_scale(disp.mean() / 6.0),
        num_scale(disp.max() / 6.0),
        float((disp > 0).mean()),
        num_scale(len(set(int(u) for u in units[:, 0])) / 8.0),
        num_scale(tiers / 40.0),
        num_scale(goldens / 8.0),
    ]
    return out


def _place_arrays(units: np.ndarray, pos: dict[int, tuple[float, float]],
                  tab: PieceTable, uid_map: dict[int, dict[str, Any]]
                  ) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    """候选的棋子表 → 布局支路要的 6 个数组（截断到 ``MAX_UNITS``）。

    返回 ``(char[B..], item, dir, cls, prof, feats)``，形状 ``[U]`` / ``[U, PLACE_FEATS]``。
    """
    u = min(int(units.shape[0]), MAX_UNITS)
    ch = np.zeros(MAX_UNITS, dtype=np.int64)
    it = np.zeros(MAX_UNITS, dtype=np.int64)
    di = np.zeros(MAX_UNITS, dtype=np.int64)
    cl = np.zeros(MAX_UNITS, dtype=np.int64)
    pr = np.zeros(MAX_UNITS, dtype=np.int64)
    fe = np.zeros((MAX_UNITS, PLACE_FEATS), dtype=np.float32)
    for i in range(u):
        uid = int(units[i, 0])
        r = int(units[i, 1])
        c = int(units[i, 2])
        d = int(units[i, 3]) % 4
        piece = uid_map.get(uid) or {}
        proj = tab.pieces.get(piece.get("id")) if isinstance(piece.get("id"), str) else None
        pre = pos.get(uid)
        pre_r, pre_c = (pre if pre is not None else (float(r), float(c)))
        from_bench = 0.0 if pre is not None else 1.0
        n_items = len(piece.get("items") or []) if isinstance(piece.get("items"), list) else 0
        items = piece.get("items") or []
        first_item = items[0].get("id") if n_items and isinstance(items[0], dict) else None
        if isinstance(first_item, str):
            it[i] = tab.item_index.get(first_item, 0)
        if proj:
            ch[i] = tab.char_index.get(proj["char"], 0)
            cl[i] = proj["cls"]
            pr[i] = tab.prof_index.get(proj["prof"], 0)
        di[i] = d
        rs = _range_stats(proj["grid"] if proj else None, r, c, d)
        fe[i, :] = [
            (proj["tier"] if proj else 0) / 6.0,                       # tier
            1.0 if piece.get("golden") else 0.0,                     # golden
            n_items / 3.0,                                           # n_items
            (r - FIELD_R0) / 3.0,                                    # row_norm
            (c - FIELD_C0) / 8.0,                                    # col_norm
            (r - pre_r) / 3.0,                                       # drow_from_pre
            (c - pre_c) / 8.0,                                       # dcol_from_pre
            0.0 if (r == pre_r and c == pre_c) else 1.0,             # moved
            from_bench,                                              # from_bench
            lg(proj["maxHp"], 4000.0) if proj else 0.0,              # maxHp_lg
            (proj["atk"] / 1000.0) if proj else 0.0,                 # atk
            (proj["def"] / 800.0) if proj else 0.0,                  # def
            (proj["res"] / 100.0) if proj else 0.0,                  # res
            (proj["block"] / 4.0) if proj else 0.0,                  # block
            (proj["bat"] / 3.0) if proj else 0.0,                    # bat
            (proj["aspd"] / 200.0) if proj else 0.0,                 # aspd
            (proj["nRange"] / 32.0) if proj else 0.0,                # range_cells
            rs[0] / 32.0, rs[1] / 12.0, rs[2] / 12.0, rs[3] / 12.0,  # in_rect / right / left / same_row
            rs[4] / 4.0, rs[5] / 10.0, rs[6] / 10.0, rs[7],          # rows / reach± / covers_gate_side
            proj["fly"] if proj else 0.0,                            # can_hit_fly
            (float(piece.get("count") or 1)) / 6.0,                  # count
            (GATE_COL - c) / 8.0,                                    # col_dist_gate
        ]
    return ch, it, di, cl, pr, fe


@dataclass
class RawRow:
    match_seed: int
    round: int
    seat: int
    band: str
    rule: str
    winner: int
    rec_kind: np.ndarray          # [N] int64
    rec_feats: np.ndarray         # [N, NUM_FEATURES] float32
    refs: list[list[int]]
    cand_scalars: np.ndarray      # [C, CAND_SCALARS]
    leaks: np.ndarray             # [C] float32（stop/cap 是**下界**）
    trunc: np.ndarray             # [C] uint8
    rankable: np.ndarray          # [C] bool（引擎真的排过序：complete 或 cap）
    utility: np.ndarray           # [C] float32（排序标签；NaN = 无）
    # 布局支路：[C, MAX_UNITS]
    p_char: np.ndarray
    p_item: np.ndarray
    p_dir: np.ndarray
    p_cls: np.ndarray
    p_prof: np.ndarray
    p_feats: np.ndarray           # [C, MAX_UNITS, PLACE_FEATS]
    n_units: np.ndarray           # [C] int64 —— 真正的上阵棋子数（p_mask 的来源）

    @property
    def n_records(self) -> int:
        return int(self.rec_kind.shape[0])

    @property
    def n_cands(self) -> int:
        return int(self.leaks.shape[0])


def parse_row(obj: dict[str, Any], tab: PieceTable, max_records: int = 320) -> Optional[RawRow]:
    """一行 JSON → RawRow。``supervised.build_sample`` 负责效用/rankable（那段不重复实现）。"""
    base = sup.build_sample(obj, max_records=max_records)
    if base is None:
        return None
    cands = [c if isinstance(c, dict) else {} for c in (obj.get("candidates") or [])]
    n = len(cands)
    if n == 0 or base.n_cands != n:
        return None
    state = obj.get("state") if isinstance(obj.get("state"), dict) else {}

    ex_kind, ex_feats, ex_uid = _extra_records(obj, state, tab)
    base_n = int(base.rec_kind.shape[0])
    rec_kind = np.concatenate([base.rec_kind, ex_kind]) if ex_kind.size else base.rec_kind
    v1_feats = np.zeros((base_n, NUM_FEATURES), dtype=np.float32)
    v1_feats[:, :V1_FEATURES] = base.rec_feats
    rec_feats = np.concatenate([v1_feats, ex_feats]) if ex_feats.size else v1_feats

    # uid → 记录下标：v2 补的记录（带数据表战力）**优先**，v1 的通用记录只补剩下的
    uid_index: dict[int, int] = dict(ex_uid)
    for i, uid in enumerate(base.rec_uid):
        uid = int(uid)
        if uid >= 0:
            uid_index.setdefault(uid, i)

    uid_map = _uid_map(state)
    pos = _board_pos(state)
    leaks = np.zeros(n, dtype=np.float32)
    trunc = np.zeros(n, dtype=np.uint8)
    rankable = np.zeros(n, dtype=bool)
    scalars = np.zeros((n, CAND_SCALARS), dtype=np.float32)
    refs_all: list[list[int]] = []
    p_char = np.zeros((n, MAX_UNITS), dtype=np.int64)
    p_item = np.zeros((n, MAX_UNITS), dtype=np.int64)
    p_dir = np.zeros((n, MAX_UNITS), dtype=np.int64)
    p_cls = np.zeros((n, MAX_UNITS), dtype=np.int64)
    p_prof = np.zeros((n, MAX_UNITS), dtype=np.int64)
    p_feats = np.zeros((n, MAX_UNITS, PLACE_FEATS), dtype=np.float32)
    n_units = np.zeros(n, dtype=np.int64)
    for i, c in enumerate(cands):
        leaks[i] = float(c.get("leaks") or 0)
        _comp, tr, _scored = sup.cand_flags(c)
        trunc[i] = TRUNC_NONE if tr is None else (TRUNC_STOP if tr == "stop" else TRUNC_CAP)
        rankable[i] = bool(base.rankable[i])
        units = [u for u in (c.get("units") or [])
                 if isinstance(u, (list, tuple)) and len(u) >= 4]
        arr = (np.asarray(units, dtype=np.float32).reshape(len(units), 4) if units
               else np.zeros((0, 4), np.float32))
        n_units[i] = min(int(arr.shape[0]), MAX_UNITS)
        scalars[i] = _cand_scalars(arr, pos, tab, uid_map)
        ch, it, di, cl, pr, fe = _place_arrays(arr, pos, tab, uid_map)
        p_char[i], p_item[i], p_dir[i], p_cls[i], p_prof[i], p_feats[i] = ch, it, di, cl, pr, fe
        r: list[int] = []
        seen: set[int] = set()
        for u in arr:
            idx = uid_index.get(int(u[0]))
            if idx is not None and idx not in seen:
                seen.add(idx)
                r.append(idx)
        refs_all.append(r)

    raw_winner = obj.get("winner")
    winner = raw_winner if isinstance(raw_winner, int) and not isinstance(raw_winner, bool) \
        and 0 <= raw_winner < n else -1
    return RawRow(
        match_seed=int(obj.get("matchSeed") or 0),
        round=int(obj.get("round") or 0),
        seat=int(obj.get("seat")) if isinstance(obj.get("seat"), int) else -1,
        band=sup.row_band(obj),
        rule="boss" if sup.row_boss(obj) else "normal",
        winner=winner,
        rec_kind=rec_kind,
        rec_feats=rec_feats,
        refs=refs_all,
        cand_scalars=scalars,
        leaks=leaks,
        trunc=trunc,
        rankable=rankable,
        utility=np.asarray(base.utility, dtype=np.float32),
        p_char=p_char, p_item=p_item, p_dir=p_dir, p_cls=p_cls, p_prof=p_prof,
        p_feats=p_feats, n_units=n_units,
    )


def load_rows(path: str, splitter: sup.SeedSplitter, tab: PieceTable, limit_rows: int = 0,
              band: Optional[str] = None) -> dict[str, list[RawRow]]:
    """流式读一遍 JSONL，按 matchSeed 切分缓存（每行约 6–8 KB：布局数组是大头）。"""
    out: dict[str, list[RawRow]] = {"train": [], "val": []}
    n = 0
    for obj in sup.iter_jsonl(path):
        seed = obj.get("matchSeed")
        if not isinstance(seed, int):
            continue
        which = splitter.name(seed)
        row = parse_row(obj, tab)
        if row is None:
            continue
        if band and row.band != band:
            continue
        out[which].append(row)
        n += 1
        if limit_rows and n >= limit_rows:
            break
    return out


# ---------------------------------------------------------------------------
# 3. collate
# ---------------------------------------------------------------------------


def collate_rows(rows: list[RawRow], max_cands: int, with_place: bool = True) -> tuple[EntityBatch, Tensor, Tensor]:
    """RawRow 列表 → ``EntityBatch`` + ``leaks [B,C]`` + ``trunc [B,C]``。"""
    b = len(rows)
    n_max = max(1, max(r.n_records for r in rows))
    c_max = max(1, min(max_cands, max(r.n_cands for r in rows)))
    k_max = 1
    for r in rows:
        for refs in r.refs[:c_max]:
            if len(refs) > k_max:
                k_max = len(refs)
    u_max = MAX_UNITS

    kind_a = np.zeros((b, n_max), dtype=np.int64)
    feats_a = np.zeros((b, n_max, NUM_FEATURES), dtype=np.float32)
    rec_mask_a = np.zeros((b, n_max), dtype=bool)
    refs_a = np.full((b, c_max, k_max), -1, dtype=np.int64)
    cand_a = np.zeros((b, c_max, CAND_SCALARS), dtype=np.float32)
    cand_mask_a = np.zeros((b, c_max), dtype=bool)
    util_a = np.zeros((b, c_max), dtype=np.float32)
    rank_a = np.zeros((b, c_max), dtype=bool)
    leaks_a = np.zeros((b, c_max), dtype=np.float32)
    trunc_a = np.zeros((b, c_max), dtype=np.int64)
    p_char = np.zeros((b, c_max, u_max), dtype=np.int64)
    p_item = np.zeros((b, c_max, u_max), dtype=np.int64)
    p_dir = np.zeros((b, c_max, u_max), dtype=np.int64)
    p_cls = np.zeros((b, c_max, u_max), dtype=np.int64)
    p_prof = np.zeros((b, c_max, u_max), dtype=np.int64)
    p_feats = np.zeros((b, c_max, u_max, PLACE_FEATS), dtype=np.float32)
    p_mask = np.zeros((b, c_max, u_max), dtype=bool)

    for i, r in enumerate(rows):
        n = min(r.n_records, n_max)
        kind_a[i, :n] = r.rec_kind[:n]
        feats_a[i, :n] = r.rec_feats[:n]
        rec_mask_a[i, :n] = True
        c = min(c_max, r.n_cands)
        cand_a[i, :c] = r.cand_scalars[:c]
        cand_mask_a[i, :c] = True
        util_a[i, :c] = r.utility[:c]
        rank_a[i, :c] = r.rankable[:c]
        leaks_a[i, :c] = r.leaks[:c]
        trunc_a[i, :c] = r.trunc[:c]
        for j in range(c):
            rr = r.refs[j][:k_max]
            if rr:
                refs_a[i, j, : len(rr)] = rr
            if with_place:
                uj = int(min(r.n_units[j], u_max))
                if uj > 0:
                    p_char[i, j, :uj] = r.p_char[j, :uj]
                    p_item[i, j, :uj] = r.p_item[j, :uj]
                    p_dir[i, j, :uj] = r.p_dir[j, :uj]
                    p_cls[i, j, :uj] = r.p_cls[j, :uj]
                    p_prof[i, j, :uj] = r.p_prof[j, :uj]
                    p_feats[i, j, :uj] = r.p_feats[j, :uj]
                else:
                    uj = 1  # 空候选（理论上不存在）：保留一个全零 token，避免 attention 全 mask 出 NaN
                p_mask[i, j, :uj] = True

    batch = EntityBatch(
        kind=torch.from_numpy(kind_a), feats=torch.from_numpy(feats_a),
        rec_mask=torch.from_numpy(rec_mask_a), refs=torch.from_numpy(refs_a),
        cand_feats=torch.from_numpy(cand_a), cand_mask=torch.from_numpy(cand_mask_a),
        utility=torch.from_numpy(util_a), complete=torch.from_numpy(rank_a),
        p_char=torch.from_numpy(p_char), p_item=torch.from_numpy(p_item),
        p_dir=torch.from_numpy(p_dir), p_cls=torch.from_numpy(p_cls),
        p_prof=torch.from_numpy(p_prof), p_feats=torch.from_numpy(p_feats),
        p_mask=torch.from_numpy(p_mask),
    )
    return batch, torch.from_numpy(leaks_a), torch.from_numpy(trunc_a)


def iter_batches(rows: list[RawRow], batch_size: int, *, shuffle: bool, seed: int = 0,
                 shuffle_buffer: int = 4096, drop_last: bool = True, max_cands: int = 16,
                 sort_by_len: bool = True, with_place: bool = True):
    """流式批：缓冲 → 打乱 → 按记录数排序（同批长度接近，少 padding）。

    ``sort_by_len=False`` 时保持输入顺序（评测要用它把预测对回行）。
    """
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
            yield collate_rows(chunk[i: i + batch_size], max_cands, with_place=with_place)

    for r in rows:
        buf.append(r)
        if len(buf) >= shuffle_buffer:
            yield from flush(buf, False)
            buf = []
    yield from flush(buf, True)


# ---------------------------------------------------------------------------
# 4. 损失：leaks 回归（主）+ 泄漏序 pairwise（辅）+ **删失** stop / cap
# ---------------------------------------------------------------------------


def leaks_loss_v2(
    score: Tensor, cand_mask: Tensor, leaks: Tensor, trunc: Tensor, rankable: Tensor,
    w_pair: float = 0.35, w_cens: float = 0.5, w_cap: float = 0.15, beta: float = 1.0,
    cens_scale: float = 1.5, cens_margin: float = 0.0, pair_margin: float = 0.0,
) -> tuple[Tensor, dict[str, float]]:
    """四个分量（单位都是 leak 数，所以权重可以横向比较）：

    1. **回归**（权重 1.0）：只在 ``trunc is None``（完整战斗）上做 SmoothL1。这是主任务 ——
       搜索要的是「这个候选比那个好多少个漏怪」的绝对量级，纯排序给不了。
    2. **pairwise**（``w_pair``）：只在**两个候选都被引擎排过序、且观测漏怪确实不同**的对上算。
       全平的行（同一行所有候选漏怪相同）一条可用的对都没有 ⇒ 贡献恰好 0 梯度，不浪费。
    3. **stop 删失**（``w_cens``）：``truncated:"stop"`` 的观测值是**下界** ⇒
       ``-log P(Y ≥ obs) = -log Φ((pred−obs)/σ) ≈ softplus((obs−pred)/σ)``。
       这比 v1 的 ``relu(obs − pred)``（0.25 权重）强得多：pred 低于下界时梯度恒为 1（不衰减），
       高于下界时只剩指数小的惩罚 —— 正是「只知道下界」的正确似然。
    4. **cap 删失**（``w_cap``）：同为下界，但引擎**照常用它排序**，所以它另进 pairwise；
       回归里只给一个更轻的删失惩罚（避免把下界当无偏目标）。
    """
    sc = score.masked_fill(~cand_mask, 0.0)
    stats: dict[str, float] = {"reg": 0.0, "pair": 0.0, "cens": 0.0, "cap": 0.0,
                               "n_reg": 0.0, "n_pair": 0.0, "n_stop": 0.0, "n_cap": 0.0,
                               "pair_acc": 0.0}

    def zero() -> Tensor:
        return sc.sum() * 0.0

    m_reg = cand_mask & (trunc == TRUNC_NONE)
    if bool(m_reg.any()):
        loss_reg = F.smooth_l1_loss(sc[m_reg], leaks[m_reg], beta=beta)
        with torch.no_grad():
            stats["reg"] = float(loss_reg)
            stats["n_reg"] = float(m_reg.sum())
    else:
        loss_reg = zero()

    loss_pair = zero()
    c = sc.shape[1]
    if c >= 2:
        iu = torch.triu_indices(c, c, offset=1, device=sc.device)
        i_idx, j_idx = iu[0], iu[1]
        li, lj = leaks[:, i_idx], leaks[:, j_idx]
        ok = (cand_mask[:, i_idx] & cand_mask[:, j_idx]
              & rankable[:, i_idx] & rankable[:, j_idx] & ((li - lj).abs() > 0.5))
        d = sc[:, j_idx] - sc[:, i_idx]      # > 0 ⇒ i 的预测漏怪更少 ⇒ i 更好
        sign = torch.sign(lj - li)
        raw = F.softplus(pair_margin - d * sign)
        n_ok = ok.sum()
        if int(n_ok) > 0:
            loss_pair = torch.where(ok, raw, torch.zeros_like(raw)).sum() / n_ok.to(raw.dtype)
            with torch.no_grad():
                stats["pair"] = float(loss_pair)
                stats["n_pair"] = float(n_ok)
                stats["pair_acc"] = float((((d * sign) > 0) & ok).sum()) / float(n_ok)

    m_stop = cand_mask & (trunc == TRUNC_STOP)
    if bool(m_stop.any()):
        loss_cens = F.softplus((leaks[m_stop] + cens_margin - sc[m_stop]) / cens_scale).mean()
        with torch.no_grad():
            stats["cens"] = float(loss_cens)
            stats["n_stop"] = float(m_stop.sum())
    else:
        loss_cens = zero()

    m_cap = cand_mask & (trunc == TRUNC_CAP)
    if bool(m_cap.any()):
        loss_cap = F.softplus((leaks[m_cap] + cens_margin - sc[m_cap]) / cens_scale).mean()
        with torch.no_grad():
            stats["cap"] = float(loss_cap)
            stats["n_cap"] = float(m_cap.sum())
    else:
        loss_cap = zero()

    total = loss_reg + w_pair * loss_pair + w_cens * loss_cens + w_cap * loss_cap
    return total, stats


# ---------------------------------------------------------------------------
# 5. 训练
# ---------------------------------------------------------------------------


def make_cfg(tab: PieceTable, with_place: bool, kind_vocab: int = KIND_BUCKETS_V2,
             d_model: int = 256, n_layers: int = 6, n_heads: int = 4,
             stop_head: bool = False) -> ModelConfig:
    return ModelConfig(
        kind_vocab=kind_vocab, num_features=NUM_FEATURES, d_model=d_model, n_layers=n_layers,
        n_heads=n_heads, max_records=320,
        cand_features=CAND_SCALARS,
        place_dim=128 if with_place else 0, place_layers=2, place_heads=4,
        place_feats=PLACE_FEATS, max_units=MAX_UNITS,
        place_char_vocab=tab.char_vocab, place_item_vocab=tab.item_vocab,
        place_dir_vocab=4, place_cls_vocab=5, place_prof_vocab=tab.prof_vocab,
        stop_head=stop_head,
    )


def stop_loss(stop_logit: Tensor, cand_mask: Tensor, trunc: Tensor) -> tuple[Tensor, dict[str, float]]:
    """候选级二分类：这个布局会不会被引擎早停放弃（``truncated == "stop"``）。

    为什么这是一个**标签处理**上的修补：被早停的候选**从来不该被选中** —— 它就是因为计数漏怪
    已经超过当时的最优才被扔掉的。第一版 v2 有 **41 % 的选择落在 stop 候选上**（见 NOTES §6），
    说明「回归漏怪」这一个头没把「别再选它」表达出来。这里的标签是训练时已知的 ``truncated``，
    特征是**布局本身**，所以部署时能预测（不是在抄答案）。
    """
    label = (trunc == TRUNC_STOP).to(stop_logit.dtype)
    if not bool(cand_mask.any()):
        return stop_logit.sum() * 0.0, {"stop_bce": 0.0, "stop_acc": 0.0}
    ce = F.binary_cross_entropy_with_logits(stop_logit[cand_mask], label[cand_mask])
    with torch.no_grad():
        acc = (((stop_logit[cand_mask] > 0).to(label.dtype) == label[cand_mask])
               .to(stop_logit.dtype).mean())
    return ce, {"stop_bce": float(ce.detach()), "stop_acc": float(acc)}


def train_epoch(model, rows, args, opt, scaler, device, epoch) -> dict[str, float]:
    model.train()
    t0 = time.perf_counter()
    acc: dict[str, float] = {}
    n_steps = n_samples = 0
    for step, (batch, leaks, trunc) in enumerate(
            iter_batches(rows, args.batch_size, shuffle=True, seed=epoch,
                         shuffle_buffer=args.shuffle_buffer, drop_last=True,
                         max_cands=args.max_cands, with_place=args.with_place), 1):
        leaks = leaks.to(device)
        trunc = trunc.to(device)
        opt.zero_grad(set_to_none=True)
        if scaler is not None:
            with torch.autocast(device_type="cuda", dtype=torch.float16):
                b = batch.to(device)
                out = model(b, want_aux=False)
                loss, stats = leaks_loss_v2(
                    out["score"].float(), b.cand_mask, leaks, trunc, b.complete,
                    w_pair=args.w_pair, w_cens=args.w_cens, w_cap=args.w_cap,
                    cens_scale=args.cens_scale, cens_margin=args.cens_margin)
                if "stop_logit" in out:
                    l_stop, s_stop = stop_loss(out["stop_logit"].float(), b.cand_mask, trunc)
                    loss = loss + args.w_stop * l_stop
                    stats.update(s_stop)
            scaler.scale(loss).backward()
            scaler.unscale_(opt)
            if args.grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip)
            scaler.step(opt)
            scaler.update()
        else:
            b = batch.to(device)
            out = model(b, want_aux=False)
            loss, stats = leaks_loss_v2(
                out["score"], b.cand_mask, leaks, trunc, b.complete,
                w_pair=args.w_pair, w_cens=args.w_cens, w_cap=args.w_cap,
                cens_scale=args.cens_scale, cens_margin=args.cens_margin)
            if "stop_logit" in out:
                l_stop, s_stop = stop_loss(out["stop_logit"], b.cand_mask, trunc)
                loss = loss + args.w_stop * l_stop
                stats.update(s_stop)
            loss.backward()
            if args.grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip)
            opt.step()
        n_steps += 1
        n_samples += int(batch.batch_size)
        acc["n_reg"] = acc.get("n_reg", 0.0) + stats["n_reg"]
        acc["n_pair"] = acc.get("n_pair", 0.0) + stats["n_pair"]
        acc["n_stop"] = acc.get("n_stop", 0.0) + stats["n_stop"]
        acc["n_cap"] = acc.get("n_cap", 0.0) + stats["n_cap"]
        acc["reg_w"] = acc.get("reg_w", 0.0) + stats["reg"] * stats["n_reg"]
        acc["pair_w"] = acc.get("pair_w", 0.0) + stats["pair"] * stats["n_pair"]
        acc["pair_ok"] = acc.get("pair_ok", 0.0) + stats["pair_acc"] * stats["n_pair"]
        acc["cens"] = acc.get("cens", 0.0) + stats["cens"]
        acc["cap"] = acc.get("cap", 0.0) + stats["cap"]
        if "stop_bce" in stats:
            acc["stop_bce"] = acc.get("stop_bce", 0.0) + stats["stop_bce"]
            acc["stop_acc"] = acc.get("stop_acc", 0.0) + stats["stop_acc"]
        acc["loss"] = acc.get("loss", 0.0) + float(loss.detach())
        if args.log_every and step % args.log_every == 0:
            dt = time.perf_counter() - t0
            print(f"  [train e{epoch} {step}] loss={acc['loss'] / n_steps:.4f} "
                  f"reg={acc['reg_w'] / max(acc['n_reg'], 1.0):.3f} "
                  f"pair={acc['pair_w'] / max(acc['n_pair'], 1.0):.3f} "
                  f"cens={acc['cens'] / n_steps:.3f} "
                  f"pair_acc={acc['pair_ok'] / max(acc['n_pair'], 1.0):.3f} "
                  f"{n_samples / dt:.0f} samples/s", flush=True)
        if args.max_batches and step >= args.max_batches:
            break
    dt = time.perf_counter() - t0
    return {
        "loss": acc.get("loss", 0.0) / max(n_steps, 1),
        "reg": acc.get("reg_w", 0.0) / max(acc.get("n_reg", 0.0), 1.0),
        "pair": acc.get("pair_w", 0.0) / max(acc.get("n_pair", 0.0), 1.0),
        "pair_acc": acc.get("pair_ok", 0.0) / max(acc.get("n_pair", 0.0), 1.0),
        "cens": acc.get("cens", 0.0) / max(n_steps, 1),
        "cap": acc.get("cap", 0.0) / max(n_steps, 1),
        "stop_bce": acc.get("stop_bce", 0.0) / max(n_steps, 1),
        "stop_acc": acc.get("stop_acc", 0.0) / max(n_steps, 1),
        "n_reg": acc.get("n_reg", 0.0), "n_pair": acc.get("n_pair", 0.0),
        "n_stop": acc.get("n_stop", 0.0), "n_cap": acc.get("n_cap", 0.0),
        "steps": float(n_steps), "samples": float(n_samples),
        "secs": dt, "sps": n_samples / dt if dt > 0 else 0.0,
    }


@torch.no_grad()
def predict_rows(model, rows: list[RawRow], args, device
                 ) -> tuple[list[np.ndarray], Optional[list[np.ndarray]]]:
    """逐行预测（保持输入顺序）。返回 ``(预测漏怪, stop 概率或 None)``，每行长度 = 该行候选数。"""
    model.eval()
    preds: list[np.ndarray] = []
    stops: Optional[list[np.ndarray]] = [] if getattr(args, "with_stop", False) else None
    for batch, _l, _t in iter_batches(rows, args.eval_batch_size, shuffle=False,
                                      drop_last=False, max_cands=args.max_cands,
                                      sort_by_len=False, with_place=args.with_place):
        b = batch.to(device)
        out = model(b, want_aux=False)
        sc = out["score"].masked_fill(~b.cand_mask, float("-inf")).float().cpu().numpy()
        sp = (torch.sigmoid(out["stop_logit"]).float().cpu().numpy()
              if "stop_logit" in out else None)
        mask = b.cand_mask.cpu().numpy()
        for i in range(int(b.cand_mask.shape[0])):
            ci = int(mask[i].sum())
            preds.append(sc[i, :ci])
            if stops is not None:
                stops.append(sp[i, :ci] if sp is not None else np.zeros(ci, np.float32))
    assert len(preds) == len(rows), f"preds {len(preds)} != rows {len(rows)}"
    return preds, stops


# ---------------------------------------------------------------------------
# 6. 指标
# ---------------------------------------------------------------------------


def kendall_tau_b(a: np.ndarray, b: np.ndarray) -> float:
    """tau-b（处理平局）。行内候选只有个位数到十几，O(C²) 无所谓。"""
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


def round_bucket(rnd: int) -> str:
    for name, lo, hi in ROUND_BUCKETS:
        if lo <= rnd <= hi:
            return name
    return "R15+"


def _mean(vals: list[float]) -> float:
    v = [x for x in vals if x is not None and not (isinstance(x, float) and math.isnan(x))]
    return float(np.mean(v)) if v else math.nan


def metrics_v2(rows: list[RawRow], preds: list[np.ndarray], budget: int = 6,
               row_filter=None, stops: Optional[list[np.ndarray]] = None,
               lam: float = 0.0) -> dict[str, Any]:
    """v2 的核心指标。``row_filter`` 让同一套代码分别跑「全部 held-out」「R5–R13」「C≥7」子集。

    **B6 / ΔN 的定义（本文件的验收口径）**

    * ``B6``：逐行取**前 ``budget`` 个** ``rankable`` 候选（= 引擎真的跑掉的那 6 场真 Battle）
      的最小观测漏怪，再对行求均值。
    * ``ΔN``：逐行取网络在**该行全部候选**上的 argmax，看它**真实的** ``leaks``，
      与同一行的 ``B6`` 配对求差，再对行取均值。**ΔN < 0 才算有用。**
    * ``deltaN_oracle``：同样的池子里取**真正的最小漏怪**与该行 B6 的差 —— 这是
      「把宽度从 6 撑到整行候选数」在**本数据集**上的天花板。它有多接近 0，
      就说明本数据集还能提供多少「宽度」红利（见 NOTES §限制）。
    """
    spp = stops if stops is not None else [None] * len(preds)
    sel = [(r, p, sp) for r, p, sp in zip(rows, preds, spp)
           if (row_filter is None or row_filter(r))]
    n_rows = len(sel)
    if n_rows == 0:
        return {"rows": 0}

    hit_all = 0
    n_decidable = hit_decidable = 0
    n_tied = hit_tied = 0
    taus: list[float] = []
    pair_rows = 0          # 至少有一对「观测漏怪不同」的 rankable 候选的行
    all_tie_rows = 0       # 一行里 rankable 候选的漏怪全平
    mae_all: list[float] = []
    mae_pos: dict[int, list[float]] = {}
    mae_bucket: dict[str, list[float]] = {}
    top1_bucket_ok: dict[str, int] = {}
    top1_bucket_n: dict[str, int] = {}
    stop_err: list[float] = []
    stop_viol = 0
    n_stop = n_cap = n_complete = 0
    cap_err: list[float] = []
    cap_viol = 0
    pick_minus_best: list[float] = []
    pick_minus_b6: list[float] = []
    b6_vals: list[float] = []
    oracle_minus_b6: list[float] = []
    pick_leaks: list[float] = []
    c7_rows = 0
    c7_pick_minus_b6: list[float] = []
    rows_c_gt_budget = 0
    always0_minus_b6: list[float] = []
    inv_c = 0.0
    row_mean_mae: list[float] = []
    picked_stop = picked_cap = picked_n = 0
    pred_flat: list[np.ndarray] = []
    obs_flat: list[np.ndarray] = []

    lam = float(lam) if stops is not None else 0.0
    for row, pred, stop_p in sel:
        c = len(pred)
        obs = row.leaks.astype(np.float64)
        pr = pred.astype(np.float64)
        # 排序用的分数：预测漏怪 − λ·P(会被早停放弃)。回归/MAE/τ 仍用**校准过的** pr，
        # 只有"选哪个"用到 stop 概率（stop 候选不该被选中，理由见 stop_loss 的 docstring）。
        rank = pr - lam * stop_p.astype(np.float64) if stop_p is not None else pr
        final = np.clip(pr, 0.0, None)          # 报告口径：负预测按 0 算（漏怪不可能为负）
        inv_c += 1.0 / c
        pick = int(np.argmax(rank))             # 同分取小下标 = 引擎序号 tiebreak 的同向语义
        picked_n += 1
        picked_stop += int(row.trunc[pick] == TRUNC_STOP)
        picked_cap += int(row.trunc[pick] == TRUNC_CAP)
        pred_flat.append(final)
        obs_flat.append(obs)
        rk_idx = np.nonzero(row.rankable)[0]
        if rk_idx.size == 0:
            continue
        best_all = float(obs[rk_idx].min())
        # B6：前 budget 个 rankable 候选（引擎那 6 场真 Battle）
        b6_idx = rk_idx[:budget]
        b6 = float(obs[b6_idx].min())
        b6_vals.append(b6)
        pick_leaks.append(float(obs[pick]))
        pick_minus_b6.append(float(obs[pick]) - b6)
        pick_minus_best.append(float(obs[pick]) - best_all)
        oracle_minus_b6.append(best_all - b6)
        always0_minus_b6.append(float(obs[0]) - b6)
        if len(rk_idx) > budget:
            rows_c_gt_budget += 1
            c7_pick_minus_b6.append(float(obs[pick]) - b6)
        if row.winner >= 0:
            hit_all += int(pick == row.winner)
        # 全平的行：rankable 候选的漏怪一模一样 ⇒ 没有任何可用的序，top-1 只能靠 tiebreak
        spread = float(obs[rk_idx].max() - best_all)
        if spread > 0.5:
            pair_rows += 1
        else:
            all_tie_rows += 1
        # 「有判别力」的行：winner 是唯一的漏怪最少者
        n_min = int((obs[rk_idx] == best_all).sum())
        if n_min == 1 and row.winner >= 0 and obs[row.winner] == best_all:
            n_decidable += 1
            hit_decidable += int(pick == row.winner)
        else:
            n_tied += 1
            hit_tied += int(pick == row.winner)
        # Kendall τ（rankable 且 ≥3 个，且不是全平）
        if rk_idx.size >= 3 and spread > 0.5:
            taus.append(kendall_tau_b(obs[rk_idx], pr[rk_idx]))
        # MAE（完整候选 = 无偏目标）
        comp = np.nonzero(row.trunc == TRUNC_NONE)[0]
        if comp.size:
            e = final[comp] - obs[comp]
            mae_all.extend(np.abs(e).tolist())
            n_complete += int(comp.size)
            order_pred = comp[np.argsort(-pr[comp], kind="stable")]
            for pos, j in enumerate(order_pred):
                mae_pos.setdefault(pos if pos <= 3 else 4, []).append(float(abs(final[j] - obs[j])))
            bkt = round_bucket(row.round)
            mae_bucket.setdefault(bkt, []).extend(np.abs(e).tolist())
            row_mean_mae.extend(np.abs(obs[comp] - float(obs[rk_idx].mean())).tolist())
        bkt = round_bucket(row.round)
        top1_bucket_n[bkt] = top1_bucket_n.get(bkt, 0) + 1
        top1_bucket_ok[bkt] = top1_bucket_ok.get(bkt, 0) + int(pick == row.winner)
        # 删失：stop / cap 的「预测低于已知下界」比例（目标 < 5 %）
        st = np.nonzero(row.trunc == TRUNC_STOP)[0]
        if st.size:
            n_stop += int(st.size)
            d = final[st] - obs[st]
            stop_err.extend(d.tolist())
            stop_viol += int((d < 0).sum())
        cp = np.nonzero(row.trunc == TRUNC_CAP)[0]
        if cp.size:
            n_cap += int(cp.size)
            d = final[cp] - obs[cp]
            cap_err.extend(d.tolist())
            cap_viol += int((d < 0).sum())

    def pct(a: int, b: int) -> float:
        return a / b if b else math.nan

    taus_arr = np.asarray([v for v in taus if not math.isnan(v)], dtype=np.float64)
    b6_mean = _mean(b6_vals)
    pf = np.concatenate(pred_flat) if pred_flat else np.zeros(0, np.float32)
    of = np.concatenate(obs_flat) if obs_flat else np.zeros(0, np.float32)
    return {
        "rows": n_rows,
        "cands": int(sum(len(p) for _, p, _s in sel)),
        "n_complete": n_complete,
        "n_stop": n_stop,
        "n_cap": n_cap,
        "budget": budget,
        "pred_mean": float(pf.mean()) if pf.size else math.nan,
        "pred_std": float(pf.std()) if pf.size else math.nan,
        "obs_mean": float(of.mean()) if of.size else math.nan,
        "obs_std": float(of.std()) if of.size else math.nan,
        "bias": float((pf - of).mean()) if pf.size else math.nan,
        "picked_stop_frac": pct(picked_stop, picked_n),
        "picked_cap_frac": pct(picked_cap, picked_n),
        "stop_lambda": lam,
        "stop_prob_mean": float(np.concatenate([sp for _, _, sp in sel if sp is not None]).mean())
        if stops is not None else math.nan,
        # --- 硬指标 ---
        "B6": b6_mean,
        "pick_leaks": _mean(pick_leaks),
        "deltaN": _mean(pick_minus_b6),
        "deltaN_sd": float(np.std(pick_minus_b6)) if pick_minus_b6 else math.nan,
        "deltaN_se": (float(np.std(pick_minus_b6)) / math.sqrt(len(pick_minus_b6)))
        if len(pick_minus_b6) > 1 else math.nan,
        "deltaN_oracle": _mean(oracle_minus_b6),
        "pick_minus_best": _mean(pick_minus_best),
        "always0_minus_b6": _mean(always0_minus_b6),
        "rows_with_extra_width": rows_c_gt_budget,
        "deltaN_extra_width_rows": _mean(c7_pick_minus_b6),
        # --- top-1 / 排序 / MAE ---
        "top1_all": pct(hit_all, n_rows),
        "top1_decidable": pct(hit_decidable, n_decidable),
        "n_decidable": n_decidable,
        "top1_tied": pct(hit_tied, n_tied),
        "n_tied": n_tied,
        "top1_baseline_always0": pct(sum(1 for r, _p, _s in sel if r.winner == 0), n_rows),
        "top1_baseline_random": inv_c / n_rows if n_rows else math.nan,
        "kendall_tau": _mean(taus),
        "kendall_tau_median": float(np.median(taus_arr)) if taus_arr.size else math.nan,
        "kendall_rows": int(taus_arr.size),
        "mae": _mean(mae_all),
        "row_mean_mae": _mean(row_mean_mae),
        "mae_by_pred_rank": {k: (_mean(v), len(v)) for k, v in sorted(mae_pos.items())},
        "mae_by_bucket": {k: _mean(v) for k, v in mae_bucket.items()},
        "top1_by_bucket": {k: (top1_bucket_ok[k] / v, v) for k, v in top1_bucket_n.items()},
        "pair_rows": pair_rows,
        "all_tie_rows": all_tie_rows,
        "all_tie_frac": pct(all_tie_rows, n_rows),
        "stop_signed_err": _mean(stop_err),
        "stop_violation_rate": pct(stop_viol, n_stop),
        "stop_mae_vs_bound": _mean([abs(x) for x in stop_err]),
        "cap_signed_err": _mean(cap_err),
        "cap_violation_rate": pct(cap_viol, n_cap),
    }


def bootstrap_ci(x: list[float], n_boot: int = 2000, seed: int = 0) -> tuple[float, float]:
    """配对差的 95 % bootstrap 区间（按行重采样）。"""
    a = np.asarray([v for v in x if not (isinstance(v, float) and math.isnan(v))], dtype=np.float64)
    if a.size < 8:
        return (math.nan, math.nan)
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, a.size, size=(n_boot, a.size))
    means = a[idx].mean(axis=1)
    return (float(np.percentile(means, 2.5)), float(np.percentile(means, 97.5)))


# ---------------------------------------------------------------------------
# 7. 4090 推理延迟
# ---------------------------------------------------------------------------


@torch.no_grad()
def bench_latency(model, rows: list[RawRow], device, iters: int = 30, warmup: int = 10,
                  with_place: bool = True) -> dict[str, Any]:
    """搜索口径：**一个局面编码一次**，然后给 C 个候选打分。

    C 个候选是从真实行里按环铺的（数据里一行只有 2–16 个候选，所以 C > 16 时的
    「候选池」只是**延迟形状**，不是数据里存在的池子 —— 这一点在 NOTES 里写明）。
    """
    from statistics import median

    model.eval()
    out: dict[str, Any] = {"device": str(device), "dtype": "f32"}
    src = max(rows, key=lambda r: r.n_cands)
    one = collate_rows([src], max_cands=src.n_cands, with_place=with_place)[0].to(device)

    def timeit(fn) -> tuple[float, float]:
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

    def encode():
        return model.encoder(one.kind, one.feats, one.rec_mask)

    out["encode_one_state_ms"], out["encode_one_state_burst_ms"] = timeit(encode)

    def placement():
        return model.place(one.p_char, one.p_item, one.p_dir, one.p_cls, one.p_prof,
                           one.p_feats, one.p_mask) if model.place is not None else None

    if model.place is not None:
        out["placement_one_row_ms"], out["placement_one_row_burst_ms"] = timeit(placement)

    for C in (16, 64, 256):
        tile = (C + src.n_cands - 1) // src.n_cands
        refs = torch.cat([one.refs] * tile, dim=1)[:, :C]
        cf = torch.cat([one.cand_feats] * tile, dim=1)[:, :C]
        cm = torch.ones(1, C, dtype=torch.bool, device=device)
        pc = torch.cat([one.p_char] * tile, dim=1)[:, :C]
        pi = torch.cat([one.p_item] * tile, dim=1)[:, :C]
        pd = torch.cat([one.p_dir] * tile, dim=1)[:, :C]
        pcls = torch.cat([one.p_cls] * tile, dim=1)[:, :C]
        ppr = torch.cat([one.p_prof] * tile, dim=1)[:, :C]
        pf = torch.cat([one.p_feats] * tile, dim=1)[:, :C]
        pm = torch.ones(1, C, MAX_UNITS, dtype=torch.bool, device=device)

        def score_c(_refs=refs, _cf=cf, _cm=cm, _pc=pc, _pi=pi, _pd=pd, _pcls=pcls,
                    _ppr=ppr, _pf=pf, _pm=pm):
            h, g = model.encoder(one.kind, one.feats, one.rec_mask)
            pl = model.place(_pc, _pi, _pd, _pcls, _ppr, _pf, _pm) if model.place is not None else None
            return model.scorer(h, one.rec_mask, _refs, _cf, _cm, g, pl)

        t1, tb = timeit(score_c)
        out[f"search_C{C}_ms"] = t1
        out[f"search_C{C}_burst_ms"] = tb
    for B in (16, 64, 256):
        chunk = [rows[i % len(rows)] for i in range(B)]
        batch = collate_rows(chunk, max_cands=16, with_place=with_place)[0].to(device)

        def fwd(_b=batch):
            return model(_b, want_aux=False)["score"]

        out[f"batch{B}_rows_ms"], out[f"batch{B}_rows_burst_ms"] = timeit(fwd)
        out[f"batch{B}_per_row_burst_ms"] = out[f"batch{B}_rows_burst_ms"] / B
    return out


# ---------------------------------------------------------------------------
# 8. 主流程
# ---------------------------------------------------------------------------


def _fmt(x: float, nd: int = 3) -> str:
    return "n/a" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{x:.{nd}f}"


def _pct(x: float) -> str:
    return "n/a" if x is None or (isinstance(x, float) and math.isnan(x)) else f"{100 * x:.2f} %"


def evaluate_all(model, rows: list[RawRow], args, device, budget: int = 6) -> dict[str, Any]:
    """一次前向，四套口径（全部 held-out / R5–R13 / 有额外宽度 / 只看有判别力的行）。

    ``stops`` 不为空时，排序分数是 ``预测漏怪 − λ·P(stop)``；``lambda0`` 那一份是同一批预测、
    只用回归分数排序的对照 —— 两者一起报，谁好谁坏读者自己看。
    """
    preds, stops = predict_rows(model, rows, args, device)
    lam = float(args.stop_lambda) if stops is not None else 0.0
    full = metrics_v2(rows, preds, budget=budget, stops=stops, lam=lam)
    lambda0 = metrics_v2(rows, preds, budget=budget, stops=stops, lam=0.0)
    def _rank_scores() -> list[np.ndarray]:
        if stops is None:
            return [p.astype(np.float64) for p in preds]
        return [p.astype(np.float64) - lam * s.astype(np.float64) for p, s in zip(preds, stops)]

    rk_scores = _rank_scores()
    full["ci95_pick_minus_b6"] = bootstrap_ci(
        [float(r.leaks[int(np.argmax(p))]) - float(r.leaks[np.nonzero(r.rankable)[0][:budget]].min())
         for r, p in zip(rows, rk_scores) if int(r.rankable.sum()) > 0])
    full["ci95_pick_minus_best"] = bootstrap_ci(
        [float(r.leaks[int(np.argmax(p))]) - float(r.leaks[np.nonzero(r.rankable)[0]].min())
         for r, p in zip(rows, rk_scores) if int(r.rankable.sum()) > 0])
    r5_13 = metrics_v2(rows, preds, budget=budget, stops=stops, lam=lam,
                       row_filter=lambda r: r.round <= 13)
    extra = metrics_v2(rows, preds, budget=budget, stops=stops, lam=lam,
                       row_filter=lambda r: int(r.rankable.sum()) > budget)
    decidable_only = metrics_v2(rows, preds, budget=budget, stops=stops, lam=lam,
                                row_filter=_has_unique_best)
    return {"full": full, "lambda0": lambda0, "r5_13": r5_13, "extra_width": extra,
            "decidable": decidable_only, "preds": preds, "stops": stops}


def _has_unique_best(row: RawRow) -> bool:
    rk = np.nonzero(row.rankable)[0]
    if rk.size == 0 or row.winner < 0:
        return False
    m = row.leaks[rk].min()
    return int((row.leaks[rk] == m).sum()) == 1 and row.leaks[row.winner] == m


def print_table(name: str, v: dict[str, Any]) -> None:
    print(f"\n### {name}（{v['rows']} 行 / {v['cands']} 个候选）")
    print("\n| 指标 | 值 |")
    print("|---|---|")
    print(f"| **B6（引擎前 {v['budget']} 场真 Battle 的平均最优漏怪）** | **{_fmt(v['B6'], 4)}** |")
    print(f"| **ΔN（网络 top-1 的真实漏怪 − B6，硬指标）** | **{v['deltaN']:+.4f}** "
          f"(± SE {_fmt(v['deltaN_se'], 4)}) |")
    ci = v.get("ci95_pick_minus_b6")
    if ci:
        print(f"| ΔN 的 95 % bootstrap 区间（按行重采样） | [{_fmt(ci[0], 4)}, {_fmt(ci[1], 4)}] |")
    print(f"| ΔN 天花板：完美排序器在**整行候选池**里的最优漏怪 − B6 | {v['deltaN_oracle']:+.4f} |")
    print(f"| 网络选中候选比整行最优多几个（pick − best） | {v['pick_minus_best']:+.4f} |")
    print(f"| 对照：永远选候选 0 时 − B6 | {v['always0_minus_b6']:+.4f} |")
    print(f"| top-1（全部 held-out 行） | {_pct(v['top1_all'])} |")
    print(f"| top-1 基线：永远选候选 0 / 随机 1/C | {_pct(v['top1_baseline_always0'])} / "
          f"{_pct(v['top1_baseline_random'])} |")
    print(f"| top-1 只在**有判别力**的行上（winner 是唯一最小漏怪者） | "
          f"{_pct(v['top1_decidable'])}（{v['n_decidable']} 行） |")
    print(f"| top-1 在漏怪全平的行上（只能靠 tiebreak） | {_pct(v['top1_tied'])}（{v['n_tied']} 行） |")
    print(f"| Kendall τ-b（行内 rankable 且非全平，{v['kendall_rows']} 行） | "
          f"{_fmt(v['kendall_tau'], 4)}（中位 {_fmt(v['kendall_tau_median'], 4)}） |")
    print(f"| MAE（完整候选，{v['n_complete']} 个） | {_fmt(v['mae'], 3)} 漏怪 |")
    print(f"| 有符号偏差 pred−obs（全部候选） | {v['bias']:+.3f} |")
    print(f"| 预测分布 均值 / 标准差（观测 {_fmt(v['obs_mean'], 2)} / {_fmt(v['obs_std'], 2)}） | "
          f"{_fmt(v['pred_mean'], 2)} / {_fmt(v['pred_std'], 2)} |")
    print(f"| 零假设：每行都猜「这一行的平均漏怪」的 MAE | {_fmt(v['row_mean_mae'], 3)} |")
    print(f"| 全平的行占比（rankable 候选漏怪全相同） | {_pct(v['all_tie_frac'])}"
          f"（{v['all_tie_rows']} / {v['rows']}） |")
    print(f"| 有可用 pairwise 的行 | {v['pair_rows']}（{_pct(v['pair_rows'] / max(v['rows'], 1))}） |")
    print(f"| truncated=\"stop\"：个数 / 有符号误差 / **预测低于下界的比例** | "
          f"{v['n_stop']} / {_fmt(v['stop_signed_err'], 3)} / **{_pct(v['stop_violation_rate'])}** |")
    print(f"| cap：个数 / 有符号误差 / 预测低于下界的比例 | {v['n_cap']} / "
          f"{_fmt(v['cap_signed_err'], 3)} / {_pct(v['cap_violation_rate'])} |")
    print(f"| 选中的候选是 stop / cap 的比例（部署里这两种根本不该被选中） | "
          f"{_pct(v['picked_stop_frac'])} / {_pct(v['picked_cap_frac'])} |")
    if not math.isnan(v.get("stop_prob_mean", math.nan)):
        print(f"| stop 头：P(会被早停) 的均值 / 排序用的 λ | {_fmt(v['stop_prob_mean'], 3)} / "
              f"{_fmt(v['stop_lambda'], 2)} |")
    print("\n| 按预测排名位置 | MAE | n |")
    print("|---|---|---|")
    for k, (m, n) in v["mae_by_pred_rank"].items():
        label = {0: "第 1（预测最优）", 1: "第 2", 2: "第 3", 3: "第 4", 4: "≥ 第 5"}.get(k, str(k))
        print(f"| {label} | {_fmt(m, 3)} | {n} |")
    print("\n| roundBand | top-1 | MAE | 行数 |")
    print("|---|---|---|---|")
    for bkt in ("R5-R9", "R10-R13", "R14", "R15+"):
        t = v["top1_by_bucket"].get(bkt)
        if not t:
            continue
        print(f"| {bkt} | {_pct(t[0])} | {_fmt(v['mae_by_bucket'].get(bkt, math.nan))} | {t[1]} |")


def run(args, device) -> dict[str, Any]:
    torch.manual_seed(args.seed)
    tab = load_tables()
    print(f"[v2] 棋子表 {len(tab.pieces)} 条 / charId 词表 {tab.char_vocab} / 装备 {tab.item_vocab} / "
          f"职业 {tab.prof_vocab} / 敌人 {len(tab.enemies)}")

    splitter = sup.SeedSplitter(args.val_frac)
    band = None if args.band == "all" else args.band
    t0 = time.perf_counter()
    data = load_rows(args.data, splitter, tab, limit_rows=args.limit_rows, band=band)
    n_rows = sum(len(v) for v in data.values())
    print(f"[v2] 读取+编码 {n_rows} 行用了 {time.perf_counter() - t0:.1f}s"
          f"（train {len(data['train'])} / val {len(data['val'])}，按 matchSeed 切分）")
    if not data["train"] or not data["val"]:
        raise SystemExit("训练/验证切分有一侧为空，检查 --val-frac / --band")

    args.with_stop = bool(args.stop_head)
    cfg = make_cfg(tab, args.with_place, kind_vocab=KIND_BUCKETS_V2,
                   d_model=args.d_model, n_layers=args.n_layers, n_heads=args.n_heads,
                   stop_head=args.stop_head)
    model = build_model_v2(cfg).to(device)
    print(model.describe())
    if device.type == "cuda":
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    steps_per_epoch = max(1, len(data["train"]) // args.batch_size)
    sched = torch.optim.lr_scheduler.CosineAnnealingLR(
        opt, T_max=max(steps_per_epoch * args.epochs, 1), eta_min=args.lr * 0.1)
    scaler = torch.amp.GradScaler("cuda") if (args.amp and device.type == "cuda") else None

    history = []
    t_start = time.perf_counter()
    for epoch in range(args.epochs):
        tr = train_epoch(model, data["train"], args, opt, scaler, device, epoch)
        for _ in range(int(tr["steps"])):
            sched.step()
        ev = evaluate_all(model, data["val"], args, device, budget=args.budget)
        history.append({"epoch": epoch, "train": tr, "val": ev["full"]})
        v = ev["full"]
        print(f"[e{epoch}] loss={tr['loss']:.4f} reg={tr['reg']:.3f} pair={tr['pair']:.3f} "
              f"cens={tr['cens']:.3f} stopbce={tr.get('stop_bce', float('nan')):.3f} "
              f"stopacc={tr.get('stop_acc', float('nan')):.3f} | "
              f"{tr['sps']:.0f} samples/s ({tr['secs']:.1f}s) | "
              f"val B6={_fmt(v['B6'], 3)} ΔN={v['deltaN']:+.3f} pick-best={v['pick_minus_best']:+.3f} "
              f"(λ=0 {ev['lambda0']['deltaN']:+.3f}) MAE={_fmt(v['mae'], 3)} "
              f"τ={_fmt(v['kendall_tau'], 3)} stop_viol={_pct(v['stop_violation_rate'])} "
              f"picked_stop={_pct(v['picked_stop_frac'])} top1={_pct(v['top1_all'])}", flush=True)
        if args.max_batches:
            break
    wall = time.perf_counter() - t_start
    vram = (torch.cuda.max_memory_allocated() / 2**20, torch.cuda.max_memory_reserved() / 2**20) \
        if device.type == "cuda" else (0.0, 0.0)
    print(f"\n[v2] 训练墙钟 {wall:.1f}s（{args.epochs} epoch，"
          f"{sum(h['train']['samples'] for h in history):.0f} 样本次）· "
          f"显存峰值 {vram[0]:.0f}/{vram[1]:.0f} MiB")

    ev = evaluate_all(model, data["val"], args, device, budget=args.budget)
    for key, label in (("full", "held-out 全部"),
                       ("r5_13", "held-out R5–R13（去掉 R14 boss）"),
                       ("extra_width", "held-out 里候选数 > 6 的行（数据集内唯一有「额外宽度」的）"),
                       ("decidable", "held-out 里有判别力的行")):
        print_table(f"{label}", ev[key])

    lat = bench_latency(model, data["val"], device, iters=args.bench_iters,
                        with_place=args.with_place)
    print("\n| 4090 推理延迟（f32 eager，中位数；单次 = 前后各同步一次） | 单次 ms | 连续 ms |")
    print("|---|---|---|")
    print(f"| 编码一个局面（{data['val'][0].n_records}~{max(r.n_records for r in data['val'])} 条记录） | "
          f"{lat['encode_one_state_ms']:.3f} | {lat['encode_one_state_burst_ms']:.3f} |")
    if "placement_one_row_ms" in lat:
        print(f"| 布局支路：一行 ~6.5 个候选 × 8 颗棋子 | {lat['placement_one_row_ms']:.3f} | "
              f"{lat['placement_one_row_burst_ms']:.3f} |")
    for C in (16, 64, 256):
        print(f"| **编码一次 + 给 {C} 个候选打分** | {lat[f'search_C{C}_ms']:.3f} | "
              f"{lat[f'search_C{C}_burst_ms']:.3f} |")
    for B in (16, 64, 256):
        print(f"| 整批前向 B={B} 行（每行真实候选数） | {lat[f'batch{B}_rows_ms']:.2f} | "
              f"{lat[f'batch{B}_rows_burst_ms']:.2f}（{lat[f'batch{B}_per_row_burst_ms']:.4f}/行） |")

    os.makedirs(args.out, exist_ok=True)
    tag = args.tag or (("place" if args.with_place else "scalars")
                       + ("-stop" if args.stop_head else ""))
    ckpt = os.path.join(args.out, f"ranker-v2-{tag}.pt")
    torch.save({"model": model.state_dict(), "cfg": cfg.to_dict(), "tag": tag,
                "with_place": args.with_place,
                "metrics": ev["full"], "history": history,
                "char_vocab": tab.char_ids, "args": vars(args)}, ckpt)
    print(f"\n[v2] 权重 → {ckpt}")

    payload = {
        "data": args.data, "band": args.band, "val_frac": args.val_frac,
        "epochs": args.epochs, "batch_size": args.batch_size, "lr": args.lr,
        "with_place": args.with_place, "budget": args.budget,
        "w_pair": args.w_pair, "w_cens": args.w_cens, "w_cap": args.w_cap,
        "cens_scale": args.cens_scale,
        "rows": {"train": len(data["train"]), "val": len(data["val"])},
        "params": model.n_params(), "wall_secs": wall,
        "vram_alloc_mib": vram[0], "vram_reserved_mib": vram[1],
        "latency": lat, "history": history,
        "eval": {k: ev[k] for k in ("full", "r5_13", "extra_width", "decidable")},
        "ckpt": ckpt,
    }
    jout = args.json_out or os.path.join(args.out, f"ranker-v2-report-{tag}.json")
    os.makedirs(os.path.dirname(os.path.abspath(jout)), exist_ok=True)
    with open(jout, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, indent=2, default=float)
    print(f"[v2] 汇总 → {jout}")
    return payload


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="候选布局 leaks 回归器 v2（逐棋子落点 + 删失标签）")
    ap.add_argument("--data", default=os.path.join(
        RL_ROOT, "out", "coop1-abyss-v2", "coop1-abyss-v2.jsonl"))
    ap.add_argument("--out", default=os.path.join(RL_ROOT, "out", "models"))
    ap.add_argument("--json-out", default="")
    ap.add_argument("--tag", default="", help="产物名后缀（默认 place / scalars）")
    ap.add_argument("--no-placement", dest="with_place", action="store_false",
                    help="消融：关掉逐棋子布局支路（place_dim=0），其余完全相同")
    ap.add_argument("--band", default="main", choices=["main", "all"])
    ap.add_argument("--epochs", type=int, default=12)
    ap.add_argument("--batch-size", type=int, default=128)
    ap.add_argument("--eval-batch-size", type=int, default=128)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--weight-decay", type=float, default=0.01)
    ap.add_argument("--grad-clip", type=float, default=1.0)
    ap.add_argument("--val-frac", type=float, default=0.15)
    ap.add_argument("--shuffle-buffer", type=int, default=4096)
    ap.add_argument("--max-cands", type=int, default=16)
    ap.add_argument("--budget", type=int, default=6, help="B6 里的 6：引擎跑几场真 Battle")
    ap.add_argument("--w-pair", type=float, default=0.35)
    ap.add_argument("--w-cens", type=float, default=0.5, help="stop 删失损失权重")
    ap.add_argument("--w-cap", type=float, default=0.15, help="cap 删失损失权重（更轻）")
    ap.add_argument("--cens-scale", type=float, default=1.5, help="删失似然的 σ（漏怪单位）")
    ap.add_argument("--cens-margin", type=float, default=0.0,
                    help="删失惩罚的额外余量：惩罚 pred < obs + margin（把 stop 候选再往上推）")
    ap.add_argument("--stop-head", action="store_true",
                    help="加一个候选级二分类头预测 truncated==\"stop\"（部署时由布局预测）")
    ap.add_argument("--w-stop", type=float, default=0.5, help="stop 二分类头的损失权重")
    ap.add_argument("--stop-lambda", type=float, default=4.0,
                    help="排序时从预测漏怪里减掉 λ·P(stop)（stop 候选不该被选中）")
    ap.add_argument("--d-model", type=int, default=256)
    ap.add_argument("--n-layers", type=int, default=6)
    ap.add_argument("--n-heads", type=int, default=4)
    ap.add_argument("--limit-rows", type=int, default=0)
    ap.add_argument("--max-batches", type=int, default=0)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--amp", action="store_true", default=True)
    ap.add_argument("--no-amp", dest="amp", action="store_false")
    ap.add_argument("--log-every", type=int, default=100)
    ap.add_argument("--bench-iters", type=int, default=30)
    args = ap.parse_args(argv)

    device = sup.pick_device(args.device)
    if device.type == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        print(f"[v2] torch {torch.__version__} · cuda {torch.version.cuda} · "
              f"{torch.cuda.get_device_name(0)} "
              f"({torch.cuda.get_device_properties(0).total_memory / 2**30:.1f} GiB)")
    else:
        print("[v2] 警告：没有 CUDA，延迟数字不可用")
    run(args, device)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
