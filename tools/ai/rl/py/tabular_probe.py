#!/usr/bin/env python3
"""tabular_probe.py — 抛开 Transformer：用**手工静态特征 + 简单表格模型**回答
「`coop1-abyss-v2` 里候选之间的差异到底可不可预测」。

口径（与 ``SCHEMA.md`` / ``NOTES-train-p1.md`` / ``NOTES-candidate-ceiling.md`` 对齐）：

1. 只读 ``sp-teacher/2`` 行；按 ``matchSeed`` 切分（一局整体落在一侧），只训/评 ``roundBand == "main"``
   （R5+，与 ``supervised.py --band main`` 的下游默认一致）。
2. **特征只用部署时真的在手的东西**：``state`` 快照 + 候选自己的 ``units``（谁站哪、朝哪）+ 静态游戏数据
   （``data/chess.json`` / ``items.json`` / ``enemies.json`` / ``bonds.json`` / ``stages.json``）。
   候选的 ``leaks / leaderDmg / kills / layers / complete / truncated / scored`` **一个都不进特征**——
   它们是那场候选战斗跑完才有的结果，正是要预测的东西。
3. 每场的战场图（``Match`` 按 seed 在 ABYSS 的 7 张图里加权抽）**从数据本身反解**：一局所有候选的落点并集
   必然 ⊆ 该图的 ``deployTiles.normal``，且 12 轮下来基本等于它，据此唯一确定。
4. 目标：回归 ``leaks``。主指标 = 模型给一行的候选打分取 top-1、用**真实** leaks 与基准的差（见 ``NOTES-tabular-probe.md``）。

用法::

    $py tabular_probe.py --limit-matches 120          # 冒烟
    $py tabular_probe.py                              # 全量
    $py tabular_probe.py --cache features.npz         # 复用已抽好的特征
"""

from __future__ import annotations

import argparse
import json
import math
import os
import sys
import time
from dataclasses import dataclass
from typing import Optional

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
RL = os.path.dirname(HERE)
ROOT = os.path.abspath(os.path.join(RL, "..", "..", ".."))
DATA = os.path.join(ROOT, "data")
DEFAULT_JSONL = os.path.join(RL, "out", "coop1-abyss-v2", "coop1-abyss-v2.jsonl")
DEFAULT_OUT = os.path.join(RL, "out", "models", "tabular-probe-report.json")

BAND_EARLY_LAST_ROUND = 4
#: 任务书给的参考点 = NOTES-candidate-ceiling.md §2 的 today（k≈6.1）平均最优漏怪
B6_REFERENCE = 6.319
FA_LEAK_SECONDS = 150.0
MASK64 = (1 << 64) - 1

#: ABYSS 模式（mode_multi_abyss / mode_single_abyss）的 7 张图
ABYSS_STAGES = [
    "act1autochess_m02", "act1autochess_m03", "act1autochess_m04",
    "act2autochess_m01", "act2autochess_m02", "act2autochess_m03", "act2autochess_m04",
]
#: 数据里真实出现过的部署格（rows 9–12 × cols 3–9 去掉 (10..12, 9)），跨全部 7 张图不变
ZONE = [(r, c) for r in (9, 10, 11, 12) for c in range(3, 10) if not (r >= 10 and c == 9)]
ZONE_IDX = {cell: i for i, cell in enumerate(ZONE)}

GROUP_ORDER = ("row", "agg", "cell", "cov", "rel", "idx")

#: 行内相对量（rel 组）用到的基特征名，顺序固定
REL_BASE_NAMES = [
    "n_units", "n_melee", "n_ranged", "n_golden", "n_items", "n_block_sum",
    "sum_atk", "sum_hp", "sum_def", "sum_price", "front_melee", "back_ranged",
    "cov_union", "cov_total", "cov_overlap", "cov_upper", "cov_lower", "cov_end",
    "block_cells", "mean_row", "mean_col", "std_row", "std_col", "n_moved",
    "open_ground_cells", "n_range_gt3", "n_active_bonds", "sum_tier",
]


def splitmix64(x: int) -> int:
    """与 ``supervised.splitmix64`` 逐位相同（本脚本独立实现，启动时有断言核对）。"""
    z = (x + 0x9E3779B97F4A7C15) & MASK64
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK64
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK64
    return z ^ (z >> 31)


def num_scale(x: float) -> float:
    """单调有界缩放：sign(x)*log1p(|x|)/2，截到 ±6（与 ``supervised.num_scale`` 同族）。"""
    v = math.copysign(math.log1p(abs(float(x))), float(x)) / 2.0
    return -6.0 if v < -6.0 else (6.0 if v > 6.0 else v)


def rotate_offset(dr: int, dc: int, d: int) -> tuple[int, int]:
    """``server/sim/dir.js`` ``rotateOffset``（dir 下标 0 UP / 1 RIGHT / 2 DOWN / 3 LEFT）。"""
    if d == 0:
        return (dc, -dr)
    if d == 3:
        return (-dr, -dc)
    if d == 2:
        return (-dc, dr)
    return (dr, dc)


def dir_vec(d: int) -> tuple[int, int]:
    return ((1, 0), (0, 1), (-1, 0), (0, -1))[d]


# ---------------------------------------------------------------------------
# 静态游戏数据
# ---------------------------------------------------------------------------
@dataclass
class Piece:
    chess_id: str
    char_id: str
    melee: int
    prof: int
    tier: int
    price: int
    block: int
    atk: float
    hp: float
    dfn: float
    res: float
    grid: tuple
    bonds: tuple
    arts: int
    hit_fly: int
    golden: int


@dataclass
class FieldGeom:
    """一个「场」（normal 或 bossL）在 board 坐标下的部署图与通路几何。"""
    key: tuple
    sid: str
    field: str
    melee: set          # 只有 MELEE 干员能站的格
    deployable: set     # 任何干员都能站的格（= melee ∪ ranged 类）
    ground: dict
    height: dict
    path_cells: list
    path_index: dict
    upper_mask: int
    lower_mask: int
    end_mask: int
    route_masks: tuple
    n_path: int


class Static:
    """一次性载入的静态表 + 按图缓存的几何。"""

    def __init__(self) -> None:
        chess = json.load(open(os.path.join(DATA, "chess.json"), encoding="utf-8"))
        self.bonds = json.load(open(os.path.join(DATA, "bonds.json"), encoding="utf-8"))
        self.enemies = json.load(open(os.path.join(DATA, "enemies.json"), encoding="utf-8"))
        self.stages = json.load(open(os.path.join(DATA, "stages.json"), encoding="utf-8"))

        self.bond_ids = sorted(self.bonds.keys())
        self.bond_idx = {b: i for i, b in enumerate(self.bond_ids)}
        self.bond_need = {b: int(self.bonds[b].get("activeCount") or 1) for b in self.bond_ids}
        self.bond_thr = {b: [int(t) for t in (self.bonds[b].get("thresholds") or [])] for b in self.bond_ids}
        self.n_bond = len(self.bond_ids)

        profs = sorted({str(v.get("profession") or "?") for v in chess.values() if isinstance(v, dict)})
        self.profs = profs
        self.prof_idx = {p: i for i, p in enumerate(profs)}
        self.n_prof = len(profs) + 1

        self.pieces: dict[str, Piece] = {}
        for cid, v in chess.items():
            if not isinstance(v, dict):
                continue
            st = v.get("stats") or {}
            grid = v.get("rangeGrid")
            if not isinstance(grid, list) or not grid:
                grid = [[0, 0]]
            g = []
            for a in grid:
                if isinstance(a, (list, tuple)) and len(a) >= 2:
                    g.append((int(a[0]), int(a[1])))
            bl = v.get("bonds") if isinstance(v.get("bonds"), list) else []
            self.pieces[cid] = Piece(
                chess_id=cid,
                char_id=str(v.get("charId") or cid),
                melee=0 if str(v.get("position")) == "MELEE" else 1,
                prof=self.prof_idx.get(str(v.get("profession") or "?"), len(profs)),
                tier=int(v.get("tier") or 0),
                price=int(v.get("price") or 0),
                block=int(st.get("blockCnt") or 0),
                atk=float(st.get("atk") or 0),
                hp=float(st.get("maxHp") or 0),
                dfn=float(st.get("def") or 0),
                res=float(st.get("res") or 0),
                grid=tuple(g) if g else ((0, 0),),
                bonds=tuple(self.bond_idx[b] for b in bl if b in self.bond_idx),
                arts=1 if str(v.get("dmgType")) == "arts" else 0,
                hit_fly=1 if v.get("canHitFly") else 0,
                golden=1 if v.get("isGolden") else 0,
            )
        self._geom: dict[tuple, FieldGeom] = {}

    def field_geom(self, sid: str, field: str) -> "FieldGeom":
        """按 ``server/match/board.js`` 的规则逐格算部署图（normal / bossL 两个场）。

        * 棋盘可见区是 rows 9–12 × cols 2–10（``GEO.FIELD``）；
        * ``normal`` 场：board(r, c) 读 stage 的 (r, c)；
        * ``bossL`` 场（最终攻势 R14）：board(r, c) 读 stage 的 (r − 7, c)（``player_map_ud_offset`` 7）；
        * 部署类别 ``melee`` = LOW 且 buildable ∈ {ALL, MELEE}；``ranged`` = (HIGH 且 buildable ∈ {ALL, RANGED})
          或 (LOW 且 buildable = RANGED)；device 再按 role 覆盖（crate/mound 删格、platform 设 ranged、
          waterPlatform 设 melee）；
        * ``RANGED`` 干员可以站任何 deployable 格，``MELEE`` 干员只能站 melee 格 ⇒ 两个集合都要。
        """
        key = (sid, field)
        g = self._geom.get(key)
        if g is not None:
            return g
        s = self.stages.get(sid) or {}
        rows = s.get("rows") or []
        tiles = s.get("tiles") or {}
        r0, r1, c0, c1 = 9, 12, 2, 10
        melee: set = set()
        ranged_cls: set = set()
        ground: dict = {}
        height: dict = {}
        for r in range(r0, r1 + 1):
            for c in range(c0, c1 + 1):
                sr, sc = self.field_tile(field, r, c)
                line = rows[sr] if 0 <= sr < len(rows) else ""
                glyph = line[sc] if 0 <= sc < len(line) else None
                t = tiles.get(glyph) or {}
                ground[(r, c)] = 1 if t.get("groundPassable") else 0
                height[(r, c)] = 1 if str(t.get("height")) == "HIGH" else 0
                b = str(t.get("buildable"))
                h = str(t.get("height"))
                if h == "LOW" and b in ("ALL", "MELEE"):
                    melee.add((r, c))
                elif (h == "HIGH" and b in ("ALL", "RANGED")) or (h == "LOW" and b == "RANGED"):
                    ranged_cls.add((r, c))
        for d in s.get("devices") or []:
            if not isinstance(d, dict):
                continue
            pos = d.get("pos")
            if not (isinstance(pos, list) and len(pos) >= 2):
                continue
            r, c = self.board_tile(field, int(pos[0]), int(pos[1]))
            if not (r0 <= r <= r1 and c0 <= c <= c1):
                continue
            active = d.get("active") if isinstance(d.get("active"), bool) else (not d.get("hidden"))
            if not active:
                continue
            role = d.get("role")
            kk = (r, c)
            if role in ("crate", "mound"):
                melee.discard(kk)
                ranged_cls.discard(kk)
            elif role == "platform":
                ranged_cls.add(kk)
            elif role == "waterPlatform":
                melee.add(kk)
                ranged_cls.add(kk)
        deployable = melee | ranged_cls

        # 通路格：normal 场用从 row 9 / 12 出发的通路；bossL 场用从 stage row 2 / 5 出发、终点在左侧的通路
        route_cells: list = []
        for k, cells in (s.get("groundPaths") or {}).items():
            try:
                a, b_ = str(k).split("->")
                sr, sc = (int(x) for x in a.split(","))
                er, ec = (int(x) for x in b_.split(","))
            except (ValueError, IndexError):
                continue
            if field == "normal":
                if sr not in (9, 12):
                    continue
            else:
                if sc != 10 or ec > 3:
                    continue
            rc = []
            for x in cells:
                rr, cc = self.board_tile(field, int(x[0]), int(x[1]))
                if cc <= 11:
                    rc.append((rr, cc))
            if rc:
                route_cells.append(rc)
        allcells = sorted({x for rc in route_cells for x in rc})
        idx = {x: i for i, x in enumerate(allcells)}
        upper = lower = endmask = 0
        for rc in route_cells:
            for x in rc:
                bit = 1 << idx[x]
                if x[0] <= 9:
                    upper |= bit
                else:
                    lower |= bit
                if x[1] <= 3:
                    endmask |= bit
        route_masks = []
        for rc in route_cells:
            m = 0
            for x in rc:
                m |= 1 << idx[x]
            route_masks.append(m)
        g = FieldGeom(key=key, sid=sid, field=field, melee=melee, deployable=deployable,
                      ground=ground, height=height, path_cells=allcells, path_index=idx,
                      upper_mask=upper, lower_mask=lower, end_mask=endmask,
                      route_masks=tuple(route_masks), n_path=max(1, len(allcells)))
        self._geom[key] = g
        return g

    @staticmethod
    def field_tile(field: str, r: int, c: int) -> tuple[int, int]:
        """board → stage 坐标（``board.js`` ``fieldTile``；0 号座位只用 normal / bossL）。"""
        if field == "bossL":
            return (r - 7, c)
        return (r, c)

    @staticmethod
    def board_tile(field: str, sr: int, sc: int) -> tuple[int, int]:
        """stage → board 坐标（``board.js`` ``boardTileOf``）。"""
        if field == "bossL":
            return (sr + 7, sc)
        return (sr, sc)


#: (field, chessid, cell, dir) → 覆盖通路格的 bitmask
_RANGE_MASK: dict[tuple, int] = {}


def range_mask(st: Static, geom: "FieldGeom", chess_id: str, r: int, c: int, d: int) -> int:
    key = (geom.key, chess_id, r, c, d)
    m = _RANGE_MASK.get(key)
    if m is not None:
        return m
    p = st.pieces.get(chess_id)
    grid = p.grid if p is not None else ((0, 0),)
    m = 0
    pidx = geom.path_index
    for dr, dc in grid:
        ar, ac = rotate_offset(dr, dc, d)
        bit = pidx.get((r + ar, c + ac))
        if bit is not None:
            m |= 1 << bit
    _RANGE_MASK[key] = m
    return m


def identify_match(st: Static, used_normal: set, used_boss: set) -> tuple[str, int, int]:
    """一局的落点并集（按场分开）→ 最可能的战场。

    返回 ``(stage_id, 是否 normal 场精确, 是否 boss 场精确)``。normal 场的部署集和 bossL 场的部署集
    同时被当作约束（boss 场的落点只受 bossL 约束），所以两组合起来通常唯一。
    """
    best = None
    for sid in ABYSS_STAGES:
        gn = st.field_geom(sid, "normal")
        gb = st.field_geom(sid, "bossL")
        if not used_normal <= gn.deployable:
            continue
        if used_boss and not used_boss <= gb.deployable:
            continue
        cand = (len(gn.deployable - used_normal) + len(gb.deployable - used_boss), sid)
        if best is None or cand < best:
            best = cand
    if best is None:
        return "", 0, 0
    gn = st.field_geom(best[1], "normal")
    gb = st.field_geom(best[1], "bossL")
    return (best[1],
            1 if used_normal == gn.deployable else 0,
            1 if (used_boss and used_boss == gb.deployable) else 0)


# ---------------------------------------------------------------------------
# 特征
# ---------------------------------------------------------------------------
def _piece_of(st: Static, el: dict) -> Optional[Piece]:
    cid = el.get("id")
    return st.pieces.get(cid) if isinstance(cid, str) else None


def row_features(st: Static, obj: dict) -> tuple[np.ndarray, np.ndarray, float]:
    """行级特征 + 本行「备战前」逐 bond 的 count 向量。"""
    state = obj.get("state") or {}
    rnd = int(obj.get("round") or 0)
    boss = 1.0 if (obj.get("rule") == "boss" or obj.get("bossRound") or obj.get("hiddenRound")) else 0.0
    stats = state.get("stats") or {}
    shop = state.get("shop") or {}
    f: list[float] = [
        rnd / 14.0,
        1.0 if rnd <= 6 else 0.0,
        1.0 if 7 <= rnd <= 9 else 0.0,
        1.0 if 10 <= rnd <= 13 else 0.0,
        1.0 if rnd >= 14 else 0.0,
        boss,
        1.0 if obj.get("bossRound") else 0.0,
        1.0 if obj.get("hiddenRound") else 0.0,
        float(state.get("deployCap") or 0) / 10.0,
        float(state.get("deployCount") or 0) / 10.0,
        num_scale(state.get("funds") or 0),
        float(state.get("lp") or 0) / 30.0,
        float(shop.get("level") or 0) / 6.0,
        num_scale(shop.get("refreshSeq") or 0),
        num_scale(stats.get("kills") or 0),
        num_scale(stats.get("leaks") or 0),
        num_scale(stats.get("dmgDealt") or 0),
        num_scale(stats.get("gold") or 0),
        num_scale(stats.get("refreshes") or 0),
        num_scale(stats.get("merges") or 0),
    ]
    n_act = n_elite = n_fly = n_boss = n_up = n_low = 0
    tot = 0.0
    sum_hp = sum_atk = 0.0
    max_hp = 0.0
    t_lo, t_hi = 1e9, -1e9
    keys: set = set()
    for e in state.get("nextEnemies") or []:
        if not isinstance(e, dict):
            continue
        n_act += 1
        cnt = float(e.get("count") or 0)
        tot += cnt
        g = e.get("gate")
        if g == "upper":
            n_up += 1
        elif g == "lower":
            n_low += 1
        if e.get("elite"):
            n_elite += 1
        if e.get("fly"):
            n_fly += 1
        if e.get("boss"):
            n_boss += 1
        k = e.get("enemyKey")
        if isinstance(k, str):
            keys.add(k)
            d = st.enemies.get(k) or {}
            s = d.get("stats") or {}
            hp = float(s.get("maxHp") or 0)
            atk = float(s.get("atk") or 0)
            sum_hp += hp * cnt
            sum_atk += atk * cnt
            max_hp = max(max_hp, hp)
        t = e.get("t")
        if isinstance(t, (int, float)):
            t_lo = min(t_lo, float(t))
            t_hi = max(t_hi, float(t))
    if t_hi < 0:
        t_lo = t_hi = 0.0
    f += [n_act / 10.0, tot / 40.0, n_elite / 6.0, n_fly / 10.0, n_boss / 3.0,
          n_up / 6.0, n_low / 6.0, float(len(keys)) / 6.0,
          num_scale(sum_hp / 1000.0), num_scale(sum_atk / 100.0), num_scale(max_hp / 1000.0),
          num_scale(t_lo), num_scale(t_hi), num_scale(t_hi - t_lo)]
    nb = st.n_bond
    cnt = np.zeros(nb, dtype=np.float32)
    lay = np.zeros(nb, dtype=np.float32)
    n_active = 0.0
    tot_layer = 0.0
    for b in state.get("bonds") or []:
        if not isinstance(b, dict):
            continue
        bi = st.bond_idx.get(b.get("bondId"))
        if bi is None:
            continue
        cnt[bi] = min(1.0, float(b.get("count") or 0) / 9.0)
        lay[bi] = num_scale(b.get("layers") or 0)
        if b.get("active"):
            n_active += 1.0
        tot_layer += float(b.get("layers") or 0)
    f += [n_active / 9.0, num_scale(tot_layer)]
    f += cnt.tolist() + lay.tolist()
    return np.asarray(f, dtype=np.float32), cnt, n_active


def cand_features(st: Static, geom: FieldGeom, cand: dict, uid_pieces: dict, uid_cell: dict,
                  bond_cnt: np.ndarray) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict]:
    """单候选的 (agg, cell, cov) 三块特征 + 一个供行内相对量使用的标量表。"""
    nb = st.n_bond
    named: list[tuple[str, float]] = []
    prof_cnt = np.zeros(st.n_prof, dtype=np.float32)

    n_units = unresolved = n_melee = n_ranged = n_golden = n_items = 0
    n_block_units = n_hitfly = n_arts = n_range_gt3 = 0
    block_sum = 0
    atk_s = hp_s = def_s = res_s = price_s = 0.0
    tier_s = 0
    rows: list[int] = []
    cols: list[int] = []
    dirs = np.zeros(4, dtype=np.float32)
    n_moved = n_new = 0
    move_sum = move_max = 0.0
    front_melee = back_ranged = 0
    onpath = block_cells = open_ground = can_melee_cells = can_ranged_cells = 0
    cell_melee = np.zeros(len(ZONE), dtype=np.float32)
    cell_ranged = np.zeros(len(ZONE), dtype=np.float32)
    bond_seen: dict[int, set] = {}
    cov_union = cov_total = 0
    cov_per_unit: list[int] = []

    pidx = geom.path_index
    for u in cand.get("units") or []:
        if not (isinstance(u, (list, tuple)) and len(u) >= 4):
            continue
        uid, r, c, d = int(u[0]), int(u[1]), int(u[2]), int(u[3]) & 3
        n_units += 1
        p = uid_pieces.get(uid)
        if p is None:
            unresolved += 1
            continue
        rows.append(r)
        cols.append(c)
        dirs[d] += 1.0
        prof_cnt[p.prof if p.prof < st.n_prof else 0] += 1.0
        if p.melee:
            n_melee += 1
        else:
            n_ranged += 1
        if p.golden:
            n_golden += 1
        block_sum += p.block
        if p.block > 0:
            n_block_units += 1
        atk_s += p.atk
        hp_s += p.hp
        def_s += p.dfn
        res_s += p.res
        price_s += p.price
        tier_s += p.tier
        if len(p.grid) > 3:
            n_range_gt3 += 1
        if p.hit_fly:
            n_hitfly += 1
        if p.arts:
            n_arts += 1
        el = uid_cell.get(uid)
        if isinstance(el, dict):
            items = el.get("items")
            if isinstance(items, list) and items:
                n_items += len(items)
            if "row" in el and "col" in el:
                pr, pc = int(el.get("row") or 0), int(el.get("col") or 0)
                if (pr, pc) != (r, c):
                    n_moved += 1
                    dd = abs(pr - r) + abs(pc - c)
                    move_sum += dd
                    move_max = max(move_max, float(dd))
            else:
                n_new += 1
        else:
            n_new += 1
        if p.block > 0 and p.melee:
            front_melee += 1
        else:
            back_ranged += 1
        if (r, c) in geom.melee:
            can_melee_cells += 1
        if (r, c) in geom.deployable:
            can_ranged_cells += 1
        if geom.ground.get((r, c)):
            open_ground += 1
        if (r, c) in pidx:
            onpath += 1
            if p.block > 0:
                block_cells += 1
        zi = ZONE_IDX.get((r, c))
        if zi is not None:
            if p.melee:
                cell_melee[zi] += 1.0
            else:
                cell_ranged[zi] += 1.0
        for bi in p.bonds:
            bond_seen.setdefault(bi, set()).add(p.char_id)
        m = range_mask(st, geom, p.chess_id, r, c, d)
        k = bin(m).count("1")
        cov_per_unit.append(k)
        cov_total += k
        cov_union |= m

    cov_union_n = bin(cov_union).count("1")
    cov_upper_n = bin(cov_union & geom.upper_mask).count("1")
    cov_lower_n = bin(cov_union & geom.lower_mask).count("1")
    cov_end_n = bin(cov_union & geom.end_mask).count("1")
    n_routes_hit = sum(1 for rm in geom.route_masks if (cov_union & rm) == rm)
    mu = float(n_units) or 1.0
    mean_row = float(np.mean(rows)) if rows else 0.0
    mean_col = float(np.mean(cols)) if cols else 0.0
    std_row = float(np.std(rows)) if rows else 0.0
    std_col = float(np.std(cols)) if cols else 0.0

    named += [
        ("n_units", n_units / 10.0), ("n_unresolved", float(unresolved)),
        ("n_melee", n_melee / 10.0), ("n_ranged", n_ranged / 10.0),
        ("n_golden", n_golden / 8.0), ("n_items", n_items / 8.0),
        ("n_block_units", n_block_units / 10.0), ("n_block_sum", block_sum / 10.0),
        ("sum_atk", num_scale(atk_s / 100.0)), ("sum_hp", num_scale(hp_s / 1000.0)),
        ("sum_def", num_scale(def_s / 100.0)), ("sum_res", num_scale(res_s / 10.0)),
        ("sum_price", num_scale(price_s / 10.0)), ("sum_tier", tier_s / 20.0),
        ("mean_atk", num_scale(atk_s / mu / 100.0)), ("mean_hp", num_scale(hp_s / mu / 1000.0)),
        ("n_range_gt3", n_range_gt3 / 8.0), ("n_hitfly", n_hitfly / 8.0), ("n_arts", n_arts / 8.0),
        ("n_moved", n_moved / 8.0), ("n_new", n_new / 8.0),
        ("move_sum", num_scale(move_sum)), ("move_max", num_scale(move_max)),
        ("front_melee", front_melee / 8.0), ("back_ranged", back_ranged / 8.0),
        ("mean_row", mean_row / 12.0), ("mean_col", mean_col / 9.0),
        ("std_row", std_row), ("std_col", std_col),
        ("can_melee_cells", can_melee_cells / 8.0), ("can_ranged_cells", can_ranged_cells / 8.0),
        ("open_ground_cells", open_ground / 8.0),
        ("dir_up", dirs[0] / 8.0), ("dir_right", dirs[1] / 8.0),
        ("dir_down", dirs[2] / 8.0), ("dir_left", dirs[3] / 8.0),
    ]
    bcnt = np.zeros(nb, dtype=np.float32)
    bdelta = np.zeros(nb, dtype=np.float32)
    n_active_bonds = tier_bonds = 0.0
    for bi, chars in bond_seen.items():
        k = float(len(chars))
        bcnt[bi] = k / 9.0
        bdelta[bi] = (k - float(bond_cnt[bi] if bi < len(bond_cnt) else 0.0)) / 9.0
        bid = st.bond_ids[bi]
        if k >= st.bond_need.get(bid, 1):
            n_active_bonds += 1.0
        tier_bonds += float(sum(1 for t in st.bond_thr.get(bid, []) if k >= t))
    named += [("n_active_bonds", n_active_bonds / 9.0), ("tier_bonds", tier_bonds / 9.0),
              ("n_bond_kinds", float(len(bond_seen)) / 9.0)]
    agg = np.asarray([v for _, v in named], dtype=np.float32)
    agg = np.concatenate([agg, prof_cnt / 8.0, bcnt, bdelta]).astype(np.float32)

    cov_named = [
        ("cov_union", cov_union_n / geom.n_path),
        ("cov_total", cov_total / (geom.n_path * 3.0)),
        ("cov_overlap", (cov_total - cov_union_n) / (geom.n_path * 3.0)),
        ("cov_upper", cov_upper_n / max(1.0, float(bin(geom.upper_mask).count("1")))),
        ("cov_lower", cov_lower_n / max(1.0, float(bin(geom.lower_mask).count("1")))),
        ("cov_end", cov_end_n / max(1.0, float(bin(geom.end_mask).count("1")))),
        ("cov_max_unit", (max(cov_per_unit) if cov_per_unit else 0) / geom.n_path),
        ("cov_mean_unit", (float(np.mean(cov_per_unit)) if cov_per_unit else 0.0) / geom.n_path),
        ("cov_n_units", sum(1 for v in cov_per_unit if v > 0) / 8.0),
        ("n_routes_hit", n_routes_hit / max(1.0, float(len(geom.route_masks)))),
        ("onpath", onpath / 8.0),
        ("block_cells", block_cells / 8.0),
    ]
    cov = np.asarray([v for _, v in cov_named], dtype=np.float32)
    base = {k: v for k, v in named + cov_named}
    cell = np.concatenate([cell_melee, cell_ranged]).astype(np.float32)
    return agg, cell, cov, base


def build_features(st: Static, obj: dict, geom: FieldGeom, match_pieces: dict) -> tuple:
    """一行 → [C, D] 特征矩阵。"""
    state = obj.get("state") or {}
    local_pieces = dict(match_pieces)
    local_cell: dict = {}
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
            local_cell[uid] = el
            p = _piece_of(st, el)
            if p is not None:
                local_pieces[uid] = p

    rowv, bond_cnt, _n_active = row_features(st, obj)
    cands = obj.get("candidates") or []
    aggs, cells, covs, bases = [], [], [], []
    for cand in cands:
        a, ce, co, base = cand_features(st, geom, cand if isinstance(cand, dict) else {},
                                         local_pieces, local_cell, bond_cnt)
        aggs.append(a)
        cells.append(ce)
        covs.append(co)
        bases.append(base)
    n = len(cands)
    agg = np.asarray(aggs, dtype=np.float32).reshape(n, -1)
    cell = np.asarray(cells, dtype=np.float32).reshape(n, -1)
    cov = np.asarray(covs, dtype=np.float32).reshape(n, -1)

    relm = np.asarray([[np.float32(b.get(nm, 0.0)) for nm in REL_BASE_NAMES] for b in bases],
                      dtype=np.float32).reshape(n, len(REL_BASE_NAMES))
    rel = np.concatenate([relm - relm.mean(axis=0, keepdims=True),
                          (relm >= relm.max(axis=0, keepdims=True) - 1e-9).astype(np.float32)], axis=1)

    idx = np.zeros((n, 4), dtype=np.float32)
    if n:
        idx[:, 0] = np.arange(n, dtype=np.float32) / 8.0
        idx[:, 1] = 1.0
        idx[:, 2] = (np.arange(n) == 0).astype(np.float32)
        idx[:, 3] = float(n) / 16.0
    rowb = np.broadcast_to(rowv[None, :], (n, rowv.shape[0]))
    sizes = {"row": int(rowv.shape[0]), "agg": int(agg.shape[1]), "cell": int(cell.shape[1]),
             "cov": int(cov.shape[1]), "rel": int(rel.shape[1]), "idx": 4}
    return np.concatenate([rowb, agg, cell, cov, rel, idx], axis=1).astype(np.float32), sizes


def group_columns(sizes: dict) -> dict:
    out, off = {}, 0
    for name in GROUP_ORDER:
        n = sizes.get(name, 0)
        out[name] = (off, off + n)
        off += n
    return out


# ---------------------------------------------------------------------------
# 流式读取
# ---------------------------------------------------------------------------
def iter_jsonl(path: str):
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError:
                continue


def build_dataset(st: Static, path: str, limit_matches: int = 0, verbose: bool = True) -> dict:
    X_parts: list[np.ndarray] = []
    leaks: list[float] = []
    f_complete: list[bool] = []
    f_stop: list[bool] = []
    f_cap: list[bool] = []
    row_of: list[int] = []
    row_meta: list[tuple] = []
    sizes: dict = {}
    stage_hit = stage_boss_hit = stage_inexact = stage_fail = n_matches = 0
    t0 = time.perf_counter()

    def flush(rows: list[dict]) -> None:
        nonlocal stage_hit, stage_boss_hit, stage_inexact, stage_fail, n_matches, sizes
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
                    p = _piece_of(st, el)
                    if p is not None:
                        match_pieces[uid] = p
        for o in rows:
            if int(o.get("round") or 0) <= BAND_EARLY_LAST_ROUND:
                continue
            cands = o.get("candidates") or []
            if len(cands) < 2:
                continue
            boss_row = (o.get("rule") == "boss") or bool(o.get("bossRound")) or bool(o.get("hiddenRound"))
            geom = geom_b if boss_row else geom_n
            X = build_features(st, o, geom, match_pieces)
            if not sizes:
                sizes = X[1]
                sizes["nb"] = int(st.n_bond)
            X = X[0]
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
            X_parts.append(X)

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
    ds = dict(
        X=X,
        leaks=np.asarray(leaks, dtype=np.float32),
        complete=np.asarray(f_complete, dtype=bool),
        stop=np.asarray(f_stop, dtype=bool),
        cap=np.asarray(f_cap, dtype=bool),
        row_of=np.asarray(row_of, dtype=np.int32),
        row_meta=np.asarray(row_meta, dtype=np.int64),
        sizes=sizes,
        stages=(stage_hit, stage_boss_hit, stage_inexact, stage_fail),
        matches=n_matches,
    )
    if verbose:
        dt = time.perf_counter() - t0
        print(f"[features] {n_matches} matches · {X.shape[0]} candidates · D={X.shape[1]} · "
              f"stage: normal-exact {stage_hit} / boss-exact {stage_boss_hit} / "
              f"normal-inexact {stage_inexact} / unmatched {stage_fail} · "
              f"{dt:.1f}s ({X.shape[0] / max(dt, 1e-9):.0f} cand/s)", flush=True)
    return ds


def split_of(seed: int, val_frac: float = 0.15) -> int:
    """0 = train / 1 = val。与 ``supervised.SeedSplitter`` 同一哈希切法。"""
    return 1 if splitmix64(int(seed)) < int(val_frac * (1 << 64)) else 0


def row_offsets(ds: dict) -> np.ndarray:
    counts = ds["row_meta"][:, 3]
    off = np.zeros(len(counts) + 1, dtype=np.int64)
    np.cumsum(counts, out=off[1:])
    return off


# ---------------------------------------------------------------------------
# 岭回归：一次累 (A, b)，任何列子集 / 任何 alpha 都从同一份正规方程切片解
# ---------------------------------------------------------------------------
def accumulate_normal(X: np.ndarray, y_abs: np.ndarray, y_rel: np.ndarray, weights: list,
                      chunk: int = 32768) -> dict:
    """``A_k = ZᵀW_kZ``, ``b_k = ZᵀW_k y``（Z 已按列标准化并带常数列）。

    ``A`` 与目标无关，所以「不同列子集 × 不同 alpha × 多种样本权重 × 两种目标」共用一次矩阵乘法：
    子集的 A 就是 A 的对应子块（标准化是逐列的，与列子集无关）。
    """
    D = X.shape[1]
    mean = X.mean(axis=0)
    sd = X.std(axis=0)
    scale = np.where(sd < 1e-6, 1.0, sd).astype(np.float32)
    k = len(weights)
    A = [np.zeros((D + 1, D + 1), dtype=np.float64) for _ in range(k)]
    b_abs = [np.zeros(D + 1, dtype=np.float64) for _ in range(k)]
    b_rel = [np.zeros(D + 1, dtype=np.float64) for _ in range(k)]
    for s in range(0, X.shape[0], chunk):
        Z = (X[s:s + chunk] - mean) / scale
        Zb = np.empty((Z.shape[0], D + 1), dtype=np.float64)
        Zb[:, :D] = Z
        Zb[:, D] = 1.0
        ya = y_abs[s:s + chunk].astype(np.float64)
        yr = y_rel[s:s + chunk].astype(np.float64)
        for j in range(k):
            ww = weights[j][s:s + chunk].astype(np.float64)
            Zw = Zb * ww[:, None]
            A[j] += Zw.T @ Zb
            b_abs[j] += Zw.T @ ya
            b_rel[j] += Zw.T @ yr
    return dict(A=A, b_abs=b_abs, b_rel=b_rel, mean=mean, scale=scale, D=D)


def solve_ridge(nrm: dict, cols: np.ndarray, alpha: float, target: str = "abs", wi: int = 0) -> np.ndarray:
    idx = np.concatenate([cols, np.asarray([nrm["D"]], dtype=np.int64)])
    A = nrm["A"][wi][np.ix_(idx, idx)]
    b = nrm["b_abs" if target == "abs" else "b_rel"][wi][idx]
    reg = np.eye(A.shape[0]) * alpha
    reg[-1, -1] = 0.0
    return np.linalg.solve(A + reg, b)


def apply_ridge(nrm: dict, w: np.ndarray, X: np.ndarray, cols: np.ndarray) -> np.ndarray:
    Z = (X[:, cols] - nrm["mean"][cols]) / nrm["scale"][cols]
    return (Z @ w[:-1] + w[-1]).astype(np.float32)


# ---------------------------------------------------------------------------
# 小 MLP（torch；只用 GPU 做一次矩阵乘，训练在毫秒级）
# ---------------------------------------------------------------------------
def mlp_fit(Xtr, ytr, wtr, rowtr, Xva, yva, args, verbose=True):
    import torch
    from torch import nn

    torch.backends.cuda.matmul.allow_tf32 = True
    dev = "cuda" if (args.device != "cpu" and torch.cuda.is_available()) else "cpu"
    torch.manual_seed(args.seed)
    D = Xtr.shape[1]
    model = nn.Sequential(
        nn.Linear(D, args.hidden), nn.GELU(), nn.Dropout(args.dropout),
        nn.Linear(args.hidden, args.hidden), nn.GELU(), nn.Dropout(args.dropout),
        nn.Linear(args.hidden, 1),
    ).to(dev)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    Xt = torch.from_numpy(np.ascontiguousarray(Xtr))
    yt = torch.from_numpy(np.ascontiguousarray(ytr))
    wt = torch.from_numpy(np.ascontiguousarray(wtr))
    rt = torch.from_numpy(np.ascontiguousarray(rowtr.astype(np.int64)))
    Xvt = torch.from_numpy(np.ascontiguousarray(Xva))
    n = Xtr.shape[0]
    bs = args.batch
    rng = np.random.default_rng(args.seed)
    for ep in range(args.epochs):
        perm = rng.permutation(n)
        tot, seen = 0.0, 0
        for s in range(0, max(1, n - bs + 1), bs):
            sel = torch.from_numpy(perm[s:s + bs])
            xb = Xt[sel].to(dev, non_blocking=True)
            yb = yt[sel].to(dev, non_blocking=True)
            wb = wt[sel].to(dev, non_blocking=True)
            rb = rt[sel].to(dev, non_blocking=True)
            pred = model(xb).squeeze(-1)
            uniq, inv = torch.unique(rb, return_inverse=True)
            num = torch.zeros(uniq.numel(), device=dev).index_add_(0, inv, pred)
            cnt = torch.zeros(uniq.numel(), device=dev).index_add_(0, inv, torch.ones_like(pred))
            ny = torch.zeros(uniq.numel(), device=dev).index_add_(0, inv, yb)
            mp = num / cnt.clamp(min=1.0)
            my = ny / cnt.clamp(min=1.0)
            pcen = pred - mp[inv]
            ycen = yb - my[inv]
            loss_abs = (wb * (pred - yb) ** 2).sum() / wb.sum().clamp(min=1e-6)
            m = cnt[inv] > 1.5
            loss_rel = ((pcen[m] - ycen[m]) ** 2).mean() if bool(m.any()) else torch.zeros((), device=dev)
            loss = loss_abs + args.rel_weight * loss_rel
            opt.zero_grad(set_to_none=True)
            loss.backward()
            nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            tot += float(loss_abs.detach()) * int(wb.shape[0])
            seen += int(wb.shape[0])
        if verbose:
            model.eval()
            with torch.no_grad():
                pv = []
                for s in range(0, Xva.shape[0], 8192):
                    pv.append(model(Xvt[s:s + 8192].to(dev)).squeeze(-1).float().cpu().numpy())
                pv = np.concatenate(pv) if pv else np.zeros(0, dtype=np.float32)
            print(f"  [mlp {ep}] train_mse={tot / max(1, seen):.5f} val_mae={np.mean(np.abs(pv - yva)):.4f}",
                  flush=True)
            model.train()
    model.eval()
    return model, dev


def mlp_predict(model, dev, X):
    import torch
    out = []
    with torch.no_grad():
        for s in range(0, X.shape[0], 8192):
            out.append(model(torch.from_numpy(np.ascontiguousarray(X[s:s + 8192])).to(dev))
                       .squeeze(-1).float().cpu().numpy())
    return np.concatenate(out) if out else np.zeros(0, dtype=np.float32)


# ---------------------------------------------------------------------------
# 指标
# ---------------------------------------------------------------------------
def _kendall_tau_b(x: np.ndarray, y: np.ndarray) -> float:
    n = len(x)
    if n < 2:
        return float("nan")
    conc = disc = tx = ty = 0
    for i in range(n - 1):
        dx = x[i + 1:] - x[i]
        dy = y[i + 1:] - y[i]
        sx = np.sign(dx)
        sy = np.sign(dy)
        conc += int(np.sum((sx > 0) & (sy > 0)) + np.sum((sx < 0) & (sy < 0)))
        disc += int(np.sum((sx > 0) & (sy < 0)) + np.sum((sx < 0) & (sy > 0)))
        tx += int(np.sum((sx == 0) & (sy != 0)))
        ty += int(np.sum((sx != 0) & (sy == 0)))
    denom = math.sqrt((conc + disc + tx) * (conc + disc + ty))
    return float("nan") if denom == 0 else (conc - disc) / denom


def evaluate(pred: np.ndarray, ds: dict, off: np.ndarray, rows: np.ndarray, label: str,
             const_mean: Optional[float] = None) -> dict:
    """按行计算全部指标。``rows`` 是要评估的行下标数组。

    两个「模型选哪个」的口径都算：

    * ``model_pick_*``：在**全部**候选里 argmin。这是部署时唯一可用的做法（不知道谁会早停），
      但**有偏**：``truncated:"stop"`` 候选的 ``leaks`` 只是下界（它就是因为漏怪已超过当时最优被放弃的），
      被选中时观测值低估真实值。``pick_stop_frac`` 报这个偏差有多大。
    * ``rankable_pick_*``：只在引擎真正排过序的候选（complete / cap）里 argmin —— 与 ``B6`` 的池子
      完全一致，是**与引擎可比**的诚实口径，作为主指标。
    """
    meta = ds["row_meta"]
    leaks = ds["leaks"]
    complete = ds["complete"]
    rankable = ~ds["stop"]
    stopf = ds["stop"]

    n_rows = len(rows)
    sum_best = 0.0          # min(观测 leaks) —— 引擎 best-of-C
    sum_engine = 0.0        # candidates[winner].leaks
    sum_model = 0.0         # 模型 top-1 的真实 leaks
    sum_c0 = 0.0            # 永远选候选 0
    hit_min = hit_win = 0
    hit_min_d = hit_win_d = hit_c0_min = 0
    n_disc = 0
    n_pick_stop = 0
    taus: list[float] = []
    mae_sum = 0.0
    mae_n = 0
    by_pos: dict[int, list[float]] = {}
    by_true: dict[int, list[float]] = {}
    row_mean_oracle_sum = 0.0
    row_mean_oracle_n = 0
    ss_model = 0.0
    ss_rowmean = 0.0
    ss_cen_model = 0.0
    corr2_mean = 0.0
    corr_signed = 0.0
    corr2_n = 0
    sum_rank = 0.0          # 只在引擎排过序的候选里 argmin
    hit_rank_min = hit_rank_min_d = 0
    const_err = 0.0
    pe = []                 # (pred, obs) 对，用于 pred/obs 相关
    win_leaks_for_delta = 0.0

    for rid in rows:
        a, b = off[rid], off[rid + 1]
        L = leaks[a:b]
        P = pred[a:b]
        comp = complete[a:b]
        rank = rankable[a:b]
        win = int(meta[rid, 4])
        best = float(L.min())
        sum_best += best
        sum_engine += float(L[win]) if 0 <= win < len(L) else best
        pick = int(np.argmin(P))
        if bool(ds["stop"][a:b][pick]):
            n_pick_stop += 1
        sum_model += float(L[pick])
        sum_c0 += float(L[0])
        distinct = len(np.unique(L[rank])) if rank.any() else 1
        if distinct > 1:
            n_disc += 1
        if float(L[pick]) <= best + 1e-9:
            hit_min += 1
            if distinct > 1:
                hit_min_d += 1
        if pick == win:
            hit_win += 1
            if distinct > 1:
                hit_win_d += 1
        if distinct > 1 and float(L[0]) <= best + 1e-9:
            hit_c0_min += 1
        # 与引擎可比的口径：只在引擎排过序的候选里选
        best_rank = float(L[rank].min()) if rank.any() else best
        P_rank = np.where(rank, P, np.inf)
        pick_r = int(np.argmin(P_rank))
        sum_rank += float(L[pick_r])
        if float(L[pick_r]) <= best_rank + 1e-9:
            hit_rank_min += 1
            if distinct > 1:
                hit_rank_min_d += 1
        # τ-b（只在可排序且非常量的行上，与 NOTES-train-p1 §2 的「行内 rankable」同口径）。
        # 预测和标签都是「越小越好」，所以两个都直接用原值（τ 对同号线性变换不变）。
        rk = rank & np.isfinite(L)
        if rk.sum() >= 2 and len(np.unique(L[rk])) > 1:
            t = _kendall_tau_b(P[rk], L[rk])
            if not math.isnan(t):
                taus.append(t)
        # MAE：只在完整候选上（leaks 是观测值而非下界）
        idxc = np.nonzero(comp)[0]
        if len(idxc):
            err = np.abs(P[idxc] - L[idxc])
            mae_sum += float(err.sum())
            mae_n += len(idxc)
            order = idxc[np.argsort(-P[idxc], kind="stable")]
            for pos, j in enumerate(order):
                by_pos.setdefault(min(pos + 1, 5), []).append(float(abs(P[j] - L[j])))
            order2 = idxc[np.argsort(L[idxc], kind="stable")]
            for pos, j in enumerate(order2):
                by_true.setdefault(min(pos + 1, 5), []).append(float(abs(P[j] - L[j])))
            row_mean_oracle_sum += float(np.abs(L[idxc] - L[idxc].mean()).sum())
            row_mean_oracle_n += len(idxc)
            ss_model += float(((P[idxc] - L[idxc]) ** 2).sum())
            ss_rowmean += float(((L[idxc] - L[idxc].mean()) ** 2).sum())
            # 去掉「每行自己的偏差」后再看：这才是「行内候选差异被解释了多少」
            pc = P[idxc] - P[idxc].mean()
            lc = L[idxc] - L[idxc].mean()
            ss_cen_model += float(((pc - lc) ** 2).sum())
            if len(idxc) >= 3 and pc.std() > 1e-9 and lc.std() > 1e-9:
                # 尺度无关版：允许每行一个最优缩放 a，R² = corr²；同时记有符号的 corr
                cc = float(np.corrcoef(pc, lc)[0, 1])
                corr2_mean += cc * cc
                corr_signed += cc
                corr2_n += 1
            pe.append(np.stack([P[idxc], L[idxc]], axis=1))
            if const_mean is not None:
                const_err += float(np.abs(L[idxc] - const_mean).sum())
    out = {
        "label": label,
        "rows": int(n_rows),
        "b6_heldout": sum_best / n_rows,
        "engine_pick_leaks": sum_engine / n_rows,
        "model_pick_leaks": sum_model / n_rows,
        "cand0_pick_leaks": sum_c0 / n_rows,
        "delta_vs_b6": sum_model / n_rows - B6_REFERENCE,
        "delta_vs_b6_heldout": sum_model / n_rows - sum_best / n_rows,
        "cand0_delta_vs_b6_heldout": sum_c0 / n_rows - sum_best / n_rows,
        # 与引擎同池（只在 complete/cap 里选）的主指标
        "rankable_pick_leaks": sum_rank / n_rows,
        "delta_rankable_vs_b6_heldout": sum_rank / n_rows - sum_best / n_rows,
        "delta_rankable_vs_b6": sum_rank / n_rows - B6_REFERENCE,
        "top1_rankable_minleaks": hit_rank_min / n_rows,
        "top1_rankable_minleaks_disc": (hit_rank_min_d / n_disc) if n_disc else float("nan"),
        "top1_minleaks": hit_min / n_rows,
        "top1_winner": hit_win / n_rows,
        "top1_cand0_minleaks": hit_c0_min / n_rows,
        "discriminative_rows": n_disc,
        "discriminative_frac": n_disc / n_rows,
        "alltie_frac": 1.0 - n_disc / n_rows,
        "top1_minleaks_disc": (hit_min_d / n_disc) if n_disc else float("nan"),
        "top1_winner_disc": (hit_win_d / n_disc) if n_disc else float("nan"),
        "top1_cand0_minleaks_disc": (hit_c0_min / n_disc) if n_disc else float("nan"),
        "pick_stop_frac": n_pick_stop / n_rows,
        "kendall_tau_mean": float(np.mean(taus)) if taus else float("nan"),
        "kendall_tau_median": float(np.median(taus)) if taus else float("nan"),
        "kendall_rows": len(taus),
        "mae": mae_sum / mae_n if mae_n else float("nan"),
        "mae_complete_n": mae_n,
        "row_mean_oracle_mae": row_mean_oracle_sum / row_mean_oracle_n if row_mean_oracle_n else float("nan"),
        "within_row_r2_vs_row_mean": (1.0 - ss_model / ss_rowmean) if ss_rowmean > 0 else float("nan"),
        # 去掉每行自身的偏差项后，行内差异被解释了多少（这才是「候选差异可不可预测」的直接答案）
        "within_row_r2_centered": (1.0 - ss_cen_model / ss_rowmean) if ss_rowmean > 0 else float("nan"),
        # 尺度无关：每行允许一个最优缩放后的 R² = corr²（回归会把尺度压扁，这个口径不看压扁）
        "within_row_corr2_mean": (corr2_mean / corr2_n) if corr2_n else float("nan"),
        # 有符号版（corr² 分不清正负，像「总是选候选 0」那种反向预测器也会拿到很高的 corr²）
        "within_row_pearson_mean": (corr_signed / corr2_n) if corr2_n else float("nan"),
        "mae_by_pred_pos": {str(k): float(np.mean(v)) for k, v in sorted(by_pos.items())},
        "mae_by_pred_pos_n": {str(k): len(v) for k, v in sorted(by_pos.items())},
        "mae_by_true_pos": {str(k): float(np.mean(v)) for k, v in sorted(by_true.items())},
        "const_baseline_mae": (const_err / mae_n) if (const_mean is not None and mae_n) else float("nan"),
        "pred_obs_r": (float(np.corrcoef(np.concatenate(pe)[:, 0], np.concatenate(pe)[:, 1])[0, 1])
                       if pe else float("nan")),
        "win_leaks_for_delta": win_leaks_for_delta,
    }
    return out


def eval_band(pred: np.ndarray, ds: dict, off: np.ndarray, rows: np.ndarray, lo: int, hi: int, label: str,
              const_mean: Optional[float] = None):
    r = ds["row_meta"][rows, 1]
    sel = rows[(r >= lo) & (r <= hi)]
    if len(sel) == 0:
        return None
    return evaluate(pred, ds, off, sel, label, const_mean=const_mean)


# ---------------------------------------------------------------------------
# 主流程
# ---------------------------------------------------------------------------
def load_or_build(args) -> dict:
    if args.cache and os.path.exists(args.cache):
        z = np.load(args.cache, allow_pickle=True)
        ds = {k: z[k] for k in z.files if k != "sizes"}
        ds["sizes"] = json.loads(str(z["sizes"]))
        ds["stages"] = tuple(int(x) for x in ds["stages"])
        ds["matches"] = int(z["matches"]) if "matches" in z.files else 0
        print(f"[cache] 读入 {args.cache}: X={ds['X'].shape}", flush=True)
        return ds
    st = Static()
    print(f"[static] {len(st.pieces)} pieces · {st.n_prof - 1} professions · {st.n_bond} bonds · "
          f"{len(ABYSS_STAGES)} stages", flush=True)
    ds = build_dataset(st, args.data, limit_matches=args.limit_matches)
    if args.cache:
        np.savez_compressed(
            args.cache,
            X=ds["X"], leaks=ds["leaks"], complete=ds["complete"], stop=ds["stop"], cap=ds["cap"],
            row_of=ds["row_of"], row_meta=ds["row_meta"],
            stages=np.asarray(ds["stages"], dtype=np.int64),
            sizes=np.asarray(json.dumps(ds["sizes"])),
            matches=np.asarray(int(ds["matches"]), dtype=np.int64),
        )
        print(f"[cache] 写出 {args.cache}", flush=True)
    return ds


def check_splitter_identity() -> None:
    """与 ``supervised.SeedSplitter`` 的一致性断言（同一份数据必须落在同一侧）。"""
    try:
        sys.path.insert(0, HERE)
        from supervised import SeedSplitter
    except Exception as exc:                                   # pragma: no cover
        print(f"[split] 无法 import supervised（{exc}），跳过一致性断言", flush=True)
        return
    sp = SeedSplitter(0.15)
    mism = sum(1 for s in range(1001, 7300, 7) if (sp.name(s) == "val") != (split_of(s, 0.15) == 1))
    print(f"[split] 与 supervised.SeedSplitter 的不一致数：{mism}", flush=True)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--data", default=DEFAULT_JSONL)
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--cache", default="", help="特征缓存 .npz（存在则直接读，不存在则写出）")
    ap.add_argument("--limit-matches", type=int, default=0)
    ap.add_argument("--val-frac", type=float, default=0.15)
    ap.add_argument("--alphas", default="1,3,10,30,100,300,1000,3000,10000,30000,100000")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--seed", type=int, default=0)
    ap.add_argument("--mlp", action="store_true", default=True)
    ap.add_argument("--no-mlp", dest="mlp", action="store_false")
    ap.add_argument("--hidden", type=int, default=256)
    ap.add_argument("--epochs", type=int, default=10)
    ap.add_argument("--batch", type=int, default=4096)
    ap.add_argument("--lr", type=float, default=2e-3)
    ap.add_argument("--dropout", type=float, default=0.1)
    ap.add_argument("--rel-weight", type=float, default=1.0)
    ap.add_argument("--stop-weight", type=float, default=0.0,
                    help="早停候选在回归里的权重（0 = 按 SCHEMA.md §5 完全排除）")
    ap.add_argument("--skip-ablation", action="store_true")
    args = ap.parse_args(argv)

    check_splitter_identity()
    ds = load_or_build(args)
    X = ds["X"]
    leaks = ds["leaks"].astype(np.float64)
    complete = ds["complete"]
    cap = ds["cap"]
    stop = ds["stop"]
    row_of = ds["row_of"].astype(np.int64)
    meta = ds["row_meta"]
    off = row_offsets(ds)
    S = ds["sizes"]
    gcols = group_columns(S)
    D = X.shape[1]
    print(f"[data] rows={len(meta)} candidates={X.shape[0]} D={D} groups={gcols} "
          f"stage(exact/inexact/fail)={ds['stages']}", flush=True)

    # ---- 切分：matchSeed 哈希 → train / val；val 再哈希一半做 alpha 选择，一半只用于报告 ----
    row_seed = meta[:, 0]
    row_split = np.asarray([split_of(s, args.val_frac) for s in row_seed])
    # val 内部再分两半：一半用来选 alpha，一半只用于报告（避免在报告集上调参）
    val_par = np.asarray([(splitmix64(int(s) ^ 0x9E3779B97F4A7C15) >> 63) & 1 for s in row_seed])
    rows_train = np.nonzero(row_split == 0)[0]
    rows_val = np.nonzero(row_split == 1)[0]
    rows_sel = rows_val[val_par[rows_val] == 0]          # alpha 选择
    rows_rep = rows_val[val_par[rows_val] == 1]          # 只用于报告
    print(f"[split] train rows={len(rows_train)} val={len(rows_val)} "
          f"(select={len(rows_sel)} report={len(rows_rep)})", flush=True)

    cand_of_rows = lambda rs: np.isin(row_of, rs)
    tr_mask = cand_of_rows(rows_train)
    se_mask = cand_of_rows(rows_sel)
    rp_mask = cand_of_rows(rows_rep)
    va_mask = cand_of_rows(rows_val)
    print(f"[split] train cands={int(tr_mask.sum())} val cands={int(va_mask.sum())}", flush=True)

    # 目标：leaks（标准化）。``stop`` 候选的 leaks 只是下界（它就是因为漏怪已经超过当时最优被放弃的），
    # 拿它当回归目标会把「观测值偏高」学成「这类布局更差」；主口径按 SCHEMA.md §5 只用完整候选，
    # ``cap`` 因为引擎确实用它排过序，给一半权重。第二套权重（含 stop）只作对照。
    stop_w = float(args.stop_weight)
    w_main = np.where(complete, 1.0, np.where(cap, 0.5, stop_w)).astype(np.float64)
    w_cmp = np.where(complete, 1.0, np.where(cap, 0.5, 0.35)).astype(np.float64)
    ok = complete & tr_mask
    ymu = float(leaks[ok].mean())
    ysd = float(leaks[ok].std()) or 1.0
    # 行内中心化目标（只用于排序口径的对照）
    y_rel = np.zeros_like(leaks)
    rankable = ~stop
    for rid in range(len(meta)):
        a, b = off[rid], off[rid + 1]
        sel = rankable[a:b]
        m = float(leaks[a:b][sel].mean()) if sel.any() else float(leaks[a:b].mean())
        y_rel[a:b] = leaks[a:b] - m

    print("[ridge] 累正规方程 …", flush=True)
    t0 = time.perf_counter()
    Xtr = X[tr_mask]
    nrm = accumulate_normal(Xtr, (leaks[tr_mask] - ymu) / ysd, y_rel[tr_mask] / ysd,
                            [w_main[tr_mask], w_cmp[tr_mask]])
    del Xtr
    print(f"[ridge] A={nrm['A'][0].shape} {time.perf_counter() - t0:.1f}s", flush=True)
    ds["const_mean"] = ymu

    alphas = [float(a) for a in args.alphas.split(",") if a.strip()]

    def quick_mae(pred, mask, rows_mask=None):
        m = complete & mask
        if rows_mask is not None:
            m = m & np.isin(row_of, rows_mask)
        if not m.any():
            return float("nan")
        return float(np.abs(pred[m] - leaks[m]).mean())

    def pred_rows(nrm, wvec, cols, rows_mask):
        """对指定行的全部候选打分（只算这些行的候选）。"""
        cm = cand_of_rows(rows_mask)
        out = np.zeros(X.shape[0], dtype=np.float32)
        out[cm] = apply_ridge(nrm, wvec, X[cm], cols)
        return out

    # ---- 消融：前缀特征组 ----
    ablations = []
    if not args.skip_ablation:
        prefixes = [
            ("row", ["row"]),
            ("row+agg", ["row", "agg"]),
            ("row+agg+cell", ["row", "agg", "cell"]),
            ("row+agg+cell+cov", ["row", "agg", "cell", "cov"]),
            ("+rel (=no idx)", ["row", "agg", "cell", "cov", "rel"]),
            ("full (+idx)", ["row", "agg", "cell", "cov", "rel", "idx"]),
        ]
        for name, groups in prefixes:
            cols = np.concatenate([np.arange(gcols[g][0], gcols[g][1]) for g in groups])
            best = None
            for a in alphas:
                wv = solve_ridge(nrm, cols, a)
                p = pred_rows(nrm, wv, cols, rows_sel)
                mae = quick_mae(p, se_mask)
                if best is None or mae < best[0]:
                    best = (mae, a, wv)
            mae, a, wv = best
            p_rp = apply_ridge(nrm, wv, X[rp_mask], cols)
            met = evaluate_slice(p_rp, ds, off, rows_rep, name, cand_mask=rp_mask)
            met["alpha"] = a
            met["n_cols"] = int(len(cols))
            met["val_select_mae"] = mae
            ablations.append(met)
            print(f"[abl {name:<20}] alpha={a:<7g} val_sel MAE={mae:.3f} | "
                  f"MAE={met['mae']:.3f} ΔN={met['delta_vs_b6_heldout']:+.3f} "
                  f"top1(disc)={met['top1_minleaks_disc']:.3f} τ={met['kendall_tau_mean']:.3f}", flush=True)

    # ---- 主模型：全特征（含 rel，不含 idx 的诚实版 + 含 idx 的对照）----
    primary_name = "+rel (=no idx)"
    prim_cols = np.concatenate([np.arange(gcols[g][0], gcols[g][1])
                                for g in ("row", "agg", "cell", "cov", "rel")])
    best = None
    sweep_log = []
    for a in alphas:
        wv = solve_ridge(nrm, prim_cols, a)
        p = pred_rows(nrm, wv, prim_cols, rows_sel)
        mae = quick_mae(p, se_mask)
        met = evaluate_slice(p[se_mask], ds, off, rows_sel, "sel", cand_mask=se_mask)
        sweep_log.append({"alpha": a, "val_select_mae": mae,
                          "top1_disc": met["top1_minleaks_disc"],
                          "delta_vs_b6": met["delta_vs_b6_heldout"],
                          "tau": met["kendall_tau_mean"]})
        print(f"  [sweep] alpha={a:<8g} val_sel MAE={mae:.3f} "
              f"top1(disc)={met['top1_minleaks_disc']:.3f} ΔN={met['delta_vs_b6_heldout']:+.3f} "
              f"τ={met['kendall_tau_mean']:+.3f}", flush=True)
        if best is None or mae < best[0]:
            best = (mae, a, wv)
    prim_alpha, prim_w = best[1], best[2]
    pred_all = np.zeros(X.shape[0], dtype=np.float32)
    pred_all[va_mask] = apply_ridge(nrm, prim_w, X[va_mask], prim_cols)
    prim_rep = evaluate_slice(pred_all[rp_mask], ds, off, rows_rep, "ridge-primary (report)",
                              cand_mask=rp_mask)
    prim_all = evaluate_slice(pred_all[va_mask], ds, off, rows_val, "ridge-primary (all val)",
                              cand_mask=va_mask)
    print(f"[ridge] primary alpha={prim_alpha} MAE={prim_all['mae']:.3f} "
          f"ΔN={prim_all['delta_vs_b6_heldout']:+.3f} top1(disc)={prim_all['top1_minleaks_disc']:.3f} "
          f"τ={prim_all['kendall_tau_mean']:.3f}", flush=True)

    # ---- 排序口径对照：行内中心化目标的岭回归 ----
    best = None
    for a in alphas:
        wv = solve_ridge(nrm, prim_cols, a, target="rel")
        p = pred_rows(nrm, wv, prim_cols, rows_sel)
        # 这个目标没有绝对刻度，只看行内排序：用 top-1 命中率选
        met = evaluate_slice(p[se_mask], ds, off, rows_sel, "sel", cand_mask=se_mask)
        score = met["top1_minleaks_disc"]
        if best is None or score > best[0]:
            best = (score, a, wv)
    rel_alpha, rel_w = best[1], best[2]
    pred_rel = np.zeros(X.shape[0], dtype=np.float32)
    pred_rel[va_mask] = apply_ridge(nrm, rel_w, X[va_mask], prim_cols)
    rel_met = evaluate_slice(pred_rel[va_mask], ds, off, rows_val, "ridge row-centered (all val)",
                             cand_mask=va_mask)
    rel_rep = evaluate_slice(pred_rel[rp_mask], ds, off, rows_rep, "ridge row-centered (report)",
                             cand_mask=rp_mask)

    # ---- 对照：把早停候选也当成「目标值」（权重 0.35）会怎样（展示截断选择偏差）----
    best = None
    for a in alphas:
        wv = solve_ridge(nrm, prim_cols, a, wi=1)
        p = pred_rows(nrm, wv, prim_cols, rows_sel)
        mae = quick_mae(p, se_mask)
        if best is None or mae < best[0]:
            best = (mae, a, wv)
    cmp_alpha, cmp_w = best[1], best[2]
    pred_cmp = np.zeros(X.shape[0], dtype=np.float32)
    pred_cmp[va_mask] = apply_ridge(nrm, cmp_w, X[va_mask], prim_cols)
    cmp_met = evaluate_slice(pred_cmp[va_mask], ds, off, rows_val, "ridge incl. stop (all val)",
                             cand_mask=va_mask)
    print(f"[ridge] incl-stop alpha={cmp_alpha} MAE={cmp_met['mae']:.3f} "
          f"ΔN={cmp_met['delta_vs_b6_heldout']:+.3f} τ={cmp_met['kendall_tau_mean']:+.3f}", flush=True)

    # ---- 无信息基准：候选 0（序号特征本身就编码了「越早越好」这个引擎 tiebreak）----
    cand0_pred = X[:, gcols["idx"][0]].astype(np.float32).copy()
    base_met = evaluate_slice(cand0_pred[va_mask], ds, off, rows_val, "always cand 0",
                              cand_mask=va_mask)
    # 反向基准：永远选**最后一个**候选（数据里「候选越靠后漏怪越少」，见 NOTES §5）
    last_pred = -cand0_pred
    last_met = evaluate_slice(last_pred[va_mask], ds, off, rows_val, "always last cand",
                              cand_mask=va_mask)

    # ---- 小 MLP ----
    mlp_met = mlp_rep = None
    pred_mlp = None
    if args.mlp:
        cols_mlp = np.concatenate([np.arange(gcols[g][0], gcols[g][1])
                                   for g in ("row", "agg", "cell", "cov", "rel")])
        mu = nrm["mean"][cols_mlp]
        sd = nrm["scale"][cols_mlp]
        Xtr_s = ((X[tr_mask][:, cols_mlp] - mu) / sd).astype(np.float32)
        Xva_s = ((X[va_mask][:, cols_mlp] - mu) / sd).astype(np.float32)
        ytr = ((leaks[tr_mask] - ymu) / ysd).astype(np.float32)
        # 行局部 id：把全局 row id 重映射到 0..k
        rtr = row_of[tr_mask]
        _, rtr = np.unique(rtr, return_inverse=True)
        model, dev = mlp_fit(Xtr_s, ytr, w_main[tr_mask].astype(np.float32), rtr,
                             Xva_s, ((leaks[va_mask] - ymu) / ysd).astype(np.float32), args)
        p_mlp = mlp_predict(model, dev, Xva_s) * ysd + ymu
        pred_mlp = np.zeros(X.shape[0], dtype=np.float32)
        pred_mlp[va_mask] = p_mlp
        mlp_met = evaluate_slice(p_mlp, ds, off, rows_val, "MLP (all val)", cand_mask=va_mask)
        mlp_rep = evaluate_slice(pred_mlp[rp_mask], ds, off, rows_rep, "MLP (report)",
                                 cand_mask=rp_mask)
        print(f"[mlp] MAE={mlp_met['mae']:.3f} ΔN={mlp_met['delta_rankable_vs_b6_heldout']:+.3f} "
              f"top1(disc)={mlp_met['top1_minleaks_disc']:.3f} τ={mlp_met['kendall_tau_mean']:+.3f}",
              flush=True)
        del Xtr_s, Xva_s

    # ---- 按 roundBand 拆 ----
    bands = {"R5-R9": (5, 9), "R10-R13": (10, 13), "R14": (14, 14)}
    band_out = {}
    for bname, (lo, hi) in bands.items():
        r = meta[rows_val, 1]
        sel = rows_val[(r >= lo) & (r <= hi)]
        if len(sel) == 0:
            continue
        entry = {"rows": int(len(sel))}
        entry["ridge"] = evaluate_slice(pred_all[va_mask], ds, off, sel, f"ridge {bname}",
                                        cand_mask=va_mask)
        entry["cand0"] = evaluate_slice(cand0_pred[va_mask], ds, off, sel, f"cand0 {bname}",
                                        cand_mask=va_mask)
        if pred_mlp is not None:
            entry["mlp"] = evaluate_slice(pred_mlp[va_mask], ds, off, sel, f"mlp {bname}",
                                          cand_mask=va_mask)
        band_out[bname] = entry

    # ---- 特征权重（标准化后可比）Top ----
    colnames = feature_names(S)
    pri_idx = np.arange(gcols["row"][0], gcols["rel"][1])
    order = np.argsort(-np.abs(prim_w[:-1]))
    top_feats = [[colnames[int(pri_idx[j])], float(prim_w[j])] for j in order[:30]]

    report = {
        "meta": {
            "data": os.path.abspath(args.data),
            "matches": int(ds["matches"]),
            "rows_main": int(len(meta)),
            "candidates": int(X.shape[0]),
            "D": int(D),
            "group_sizes": S,
            "group_cols": {k: list(v) for k, v in gcols.items()},
            "stage_identification": {
                "normal_exact": int(ds["stages"][0]),
                "boss_exact": int(ds["stages"][1]),
                "normal_inexact_subset": int(ds["stages"][2]),
                "unmatched": int(ds["stages"][3]),
                "how": "candidates' cell union ⊆ deployTiles（normal / bossL 两个场同时约束），"
                       "取最小补集的那张图；exact = 该场部署集被落点并集完整覆盖",
            },
            "split": {"train_rows": int(len(rows_train)), "val_rows": int(len(rows_val)),
                      "val_select_rows": int(len(rows_sel)), "val_report_rows": int(len(rows_rep)),
                      "train_cands": int(tr_mask.sum()), "val_cands": int(va_mask.sum()),
                      "by": "splitmix64(matchSeed) < 0.15*2^64 (same as supervised.SeedSplitter)"},
            "labels": "leaks（回归目标）；stop 候选只当权重 0（其 leaks 只是下界），cap 权重 0.5",
            "weights": {"complete": 1.0, "cap": 0.5, "stop": float(args.stop_weight)},
            "b6_reference": B6_REFERENCE,
            "b6_note": "B6 = 同一行全部候选里观测 leaks 的最小值（= 引擎跑 k 场真 Battle 的最好结果）；"
                       "这份数据每行只有 ~6.08 个候选，没有 64 个，所以 ΔN 在这里的下界是 0（结构性）",
        },
        "primary_ridge": {"alpha": prim_alpha, "alpha_sweep_val_select": sweep_log,
                          "report_split": prim_rep, "all_val": prim_all},
        "incl_stop_ridge": {"alpha": cmp_alpha, "all_val": cmp_met},
        "row_centered_ridge": {"alpha": rel_alpha, "all_val": rel_met, "report_split": rel_rep,
                               "note": "目标是行内中心化的 leaks，只有排序意义；MAE 不适用于这个模型"},
        "always_cand0": base_met,
        "always_last": last_met,
        "mlp": mlp_met,
        "mlp_report_split": mlp_rep,
        "ablation": ablations,
        "by_band": band_out,
        "top_weights": top_feats,
    }
    os.makedirs(os.path.dirname(args.out), exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2, default=float)
    print(f"[out] {args.out}", flush=True)

    # ---- 控制台汇总 ----
    def line(tag, m):
        return (f"{tag:<22} MAE={m['mae']:6.3f} (const {m['const_baseline_mae']:.3f} / "
                f"rowmean {m['row_mean_oracle_mae']:.3f}) r={m['pred_obs_r']:+.3f} "
                f"τ={m['kendall_tau_mean']:+.3f} top1(disc)={m['top1_minleaks_disc']:.3f} "
                f"| ΔN={m['delta_rankable_vs_b6_heldout']:+.3f} (all-cand {m['delta_vs_b6_heldout']:+.3f}, "
                f"vs6.319 {m['delta_rankable_vs_b6']:+.3f}) B6={m['b6_heldout']:.3f} "
                f"pick={m['rankable_pick_leaks']:.3f}")

    print("\n=== held-out（report 半，只用于报告、未参与调参）===", flush=True)
    print(line("ridge primary", prim_rep))
    print(line("ridge row-centred", rel_rep))
    if mlp_rep is not None:
        print(line("MLP", mlp_rep))
    print(line("always cand 0", base_met))
    print(line("always last cand", last_met))
    print("\n=== 全 val ===", flush=True)
    print(line("ridge primary", prim_all))
    print(line("ridge row-centred", rel_met))
    if mlp_met is not None:
        print(line("MLP", mlp_met))
    print(line("always cand 0", base_met))
    print(line("always last cand", last_met))
    print("\n=== 按 roundBand（全 val）===", flush=True)
    for bname, e in band_out.items():
        for k in ("ridge", "mlp", "cand0"):
            if k in e:
                print(f"  {bname:<8} {line(k, e[k])}")
    return 0


def feature_names(S: dict) -> list:
    """按构造函数里的顺序给出列名（只用于报告 top 权重）。"""
    nb = int(S.get("nb", 23))
    names = [f"row_{i}" for i in range(S.get("row", 0))]
    base = [
        "n_units", "n_unresolved", "n_melee", "n_ranged", "n_golden", "n_items",
        "n_block_units", "n_block_sum", "sum_atk", "sum_hp", "sum_def", "sum_res",
        "sum_price", "sum_tier", "mean_atk", "mean_hp", "n_range_gt3", "n_hitfly", "n_arts",
        "n_moved", "n_new", "move_sum", "move_max", "front_melee", "back_ranged",
        "mean_row", "mean_col", "std_row", "std_col", "can_melee_cells", "can_ranged_cells",
        "open_ground_cells", "dir_up", "dir_right", "dir_down", "dir_left",
        "n_active_bonds", "tier_bonds", "n_bond_kinds",
    ]
    names += base
    names += [f"prof_{i}" for i in range(max(0, S.get("agg", 0) - len(base) - 3 - 2 * nb))]
    names += [f"bond_cnt_{i}" for i in range(nb)]
    names += [f"bond_delta_{i}" for i in range(nb)]
    names += [f"cellM_{i}" for i in range(25)]
    names += [f"cellR_{i}" for i in range(25)]
    names += ["cov_union", "cov_total", "cov_overlap", "cov_upper", "cov_lower", "cov_end",
              "cov_max_unit", "cov_mean_unit", "cov_n_units", "n_routes_hit", "onpath", "block_cells"]
    for nm in REL_BASE_NAMES:
        names.append(f"rel_d_{nm}")
    for nm in REL_BASE_NAMES:
        names.append(f"rel_max_{nm}")
    names += ["idx_pos", "idx_one", "idx_is0", "idx_n"]
    total = sum(S.get(g, 0) for g in GROUP_ORDER)
    while len(names) < total:
        names.append(f"x{len(names)}")
    return names


def evaluate_slice(pred_slice: np.ndarray, ds: dict, off: np.ndarray, rows: np.ndarray,
                   label: str, cand_mask: np.ndarray, const_mean: Optional[float] = None) -> dict:
    """把「只含这些行候选」的预测铺回全局下标后评估。"""
    full = np.zeros(ds["leaks"].shape[0], dtype=np.float32)
    full[cand_mask] = pred_slice
    if const_mean is None:
        const_mean = ds.get("const_mean")
    return evaluate(full, ds, off, rows, label, const_mean=const_mean)


if __name__ == "__main__":
    sys.exit(main())

