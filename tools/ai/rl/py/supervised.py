"""JSONL → 张量 → 训练/验证：流式读取、标签构造、排序损失、按 matchSeed 切分。

输入是 ``tools/ai/rl/SCHEMA.md`` 定义的 schema ``sp-teacher/2``（本文件是它唯一的读取方）::

    {"schema":"sp-teacher/2", "matchSeed":int, "round":int, "roundBand":"early"|"main", "seat":int,
     "rule":"normal"|"boss", "bossRound":bool, "hiddenRound":bool,
     "state":{...},
     "candidates":[{"units":[[uid,row,col,dir],...], "leaks":int, "leaderDmg":num, "kills":int,
                    "layerGains":{bond:id → layers}, "layers":num, "complete":bool,
                    "truncated":null|"stop"|"cap", "scored":bool}, ...],
     "winner":int}                     # winner = candidates 的下标（引擎复算出的那个选择）

几条设计决定，理由写在对应函数上方：

1. ``winner`` 是**候选下标**，不是座位号（v1 的 ``value_target = winner == seat`` 是错的，已删）。
   行级的 0/1 目标改成 ``value_target`` = 「被选中的那个方案零漏怪」——这是数据里真实观测到的
   本轮结果，见 ``build_sample``。
2. 排序标签按引擎的完整排序链：漏怪数 → 队长伤害 → ``layers``（§37.37 的层数增量）→ 击杀/序号；
   boss 场（最终攻势 R14 / 隐秘核心 R15）先比 ``leaderDmg × (1 − leaks/150)``。
   ``layers`` 就是 ``Σ layerGains``，所以 v1 缺字段导致的 ~13 % 不可复现标签在这里修好。
3. 位置/类型都用**稳定哈希**分桶，不依赖 Python 的 ``hash()``（进程间不一致），也不依赖字段顺序。
4. 截断标签分两类处理（``truncated``，见 ``ranking_loss``）：
   ``"stop"`` 是被早停放弃的候选，引擎**没有**给它排序，且 ``leaks`` 只是下界 ⇒ 效用只是**上界**，
   用单边 hinge ``pred ≤ upper``；``"cap"`` 是到 tick 上限被强制结束的候选，引擎**用这些下界数字
   给它排了序** ⇒ 照常参与 pairwise（标签就是引擎的选择）。
5. 训练/验证按 ``matchSeed`` 用 splitmix64 哈希切分，同一局的样本只会落在一侧。
"""

from __future__ import annotations

import argparse
import json
import math
import os
import random
import sys
import time
from dataclasses import dataclass
from typing import Any, Iterable, Iterator, Optional

import torch
import numpy as np
from torch import Tensor
from torch.nn import functional as F

from model import (
    PAD_KIND,
    EntityBatch,
    ModelConfig,
    PRESETS,
    build_model,
)

# ---------------------------------------------------------------------------
# 常量与标签口径
# ---------------------------------------------------------------------------

# 实体记录数值特征维数（与 ModelConfig.num_features 对齐）
NUM_FEATURES = 8
# 候选自身特征维数（与 ModelConfig.cand_features 对齐）
CAND_FEATURES = 8
# 实体类型哈希分桶数（kind id ∈ [1, KIND_BUCKETS-1]）
KIND_BUCKETS = 512

# 行契约。SCHEMA.md 是唯一事实来源；这里只写读取方需要的常量。
SCHEMA = "sp-teacher/2"
# server/sim/rehearsal.js FA_LEAK_SECONDS：boss 场一次计数漏怪约等于多少真实秒（§37.61 [ASSUMED]）
FA_LEAK_SECONDS = 150
# 行内 tiebreak（layers / 队长伤害 / 击杀）在效用里的比重。必须小于「相邻主序值之差」：
#   普通场主序是 -leaks/max_leaks，相邻整数 leaks 差 ≥ 1/max_leaks（max_leaks < 1000 时 > 1e-3）；
#   boss 场主序是 key/(1+key)，1e-3 的相对误差以内的近似平局会被 tiebreak 翻过来（见 SCHEMA.md）。
TIE_EPS = 1e-3
# round ≤ 4 的行是 `early` 段：实测判别率只有 15–18 %，数据保留、默认不参与训练（--band）
BAND_EARLY_LAST_ROUND = 4
NA = float("nan")


def stable_hash(text: str) -> int:
    """FNV-1a 32-bit。跨进程/跨语言稳定，用来把类型名映射到 embedding 桶。"""
    h = 0x811C9DC5
    for byte in text.encode("utf-8"):
        h ^= byte
        h = (h * 0x01000193) & 0xFFFFFFFF
    return h


_KIND_ID_CACHE: dict[str, int] = {}


def kind_id(kind: str) -> int:
    v = _KIND_ID_CACHE.get(kind)
    if v is None:
        v = 1 + stable_hash(kind) % (KIND_BUCKETS - 1)
        _KIND_ID_CACHE[kind] = v
    return v


def num_scale(x: float) -> float:
    """单调、有界、符号保持的数值缩放：sign(x)*log1p(|x|)/2，截到 ±6。"""
    v = math.copysign(math.log1p(abs(float(x))), float(x)) / 2.0
    return max(-6.0, min(6.0, v))


# ---------------------------------------------------------------------------
# 行 → 标签（与 server/sim/rehearsal.js RehearsalScore 逐项对齐）
# ---------------------------------------------------------------------------


def cand_flags(cand: dict[str, Any]) -> tuple[bool, Optional[str], bool]:
    """(complete, truncated, scored)，v1 行（没有这 3 个字段）也能读。

    * ``complete``：这场战斗是否按自身规则结束（``battle.finished``）；
    * ``truncated``：``None`` / ``"stop"`` / ``"cap"``。v1 只有一个 ``complete`` 布尔，
      只能保守地当作 ``None if complete else "stop"``（v1 的 cap 候选会被当成 stop，可复现率
      因此偏低 —— 这正是 v2 加字段的原因）；
    * ``scored``：引擎的 ``RehearsalScore.note()`` 是否对它做过决定，即它有没有进入排序。
    """
    complete = cand.get("complete")
    complete = True if complete is None else bool(complete)
    truncated = cand.get("truncated", None if complete else "stop")
    if truncated not in (None, "stop", "cap"):
        truncated = None if complete else "cap"
    scored = cand.get("scored")
    scored = (truncated != "stop") if scored is None else bool(scored)
    return complete, truncated, scored


def row_band(obj: dict[str, Any]) -> str:
    band = obj.get("roundBand")
    if band in ("early", "main"):
        return band
    return "early" if int(obj.get("round") or 0) <= BAND_EARLY_LAST_ROUND else "main"


def row_boss(obj: dict[str, Any]) -> bool:
    """这一行是否是 boss 场（最终攻势 / 隐秘核心）——排序规则不同的那一类。"""
    return (obj.get("rule") == "boss") or bool(obj.get("bossRound")) or bool(obj.get("hiddenRound"))


def _tiebreak(dmg: float, layers: float, kills: float) -> float:
    """引擎排序链里主序之后的三项，压到 [-1, 1]。"""
    return (num_scale(dmg) + num_scale(layers) + num_scale(kills)) / 18.0


def candidate_utility(cand: dict[str, Any], boss_field: bool = False, max_leaks: int = 1) -> float:
    """单候选效用（排名用的标量）。行级口径见 ``row_utilities``；这里给不需要行内归一化的调用方用。"""
    cand = cand if isinstance(cand, dict) else {}
    leaks = int(cand.get("leaks") or 0)
    dmg = max(0.0, float(cand.get("leaderDmg") or 0))
    layers = float(cand.get("layers") or 0)
    kills = float(cand.get("kills") or 0)
    if boss_field:
        key = dmg * max(0.0, 1.0 - leaks / FA_LEAK_SECONDS)
        primary = key / (1.0 + key) if key > 0 else 0.0
    else:
        primary = -leaks / max(1, max_leaks)
    return primary + TIE_EPS * _tiebreak(dmg, layers, kills)


def row_utilities(
    cands: list[dict[str, Any]], boss_field: bool,
) -> tuple[list[float], list[bool], list[bool]]:
    """一行的效用标量 + 两个掩码 ``(utility, rankable, bounded)``。

    主序（与引擎一致）：
      * 普通场：``leaks`` 越少越好（整数，相邻差 ≥ 1，归一化后仍远大于 TIE_EPS）；
      * boss 场：``leaderDmg × max(0, 1 − leaks/150)`` 越大越好，``x/(1+x)`` 是行内严格单调变换，
        所以它和引擎的序一致（引擎比的是原值，这里只换了标尺）。
    次序：``layers``（Σ layerGains）→ 队长伤害 → 击杀 → 序号。后三项按 TIE_EPS 加权。

    ``rankable``：引擎真的给它排过序（complete 或 cap），可以进 pairwise；
    ``bounded``：被早停放弃的候选（``truncated == "stop"``），引擎没排序，观测值只是**上界**；
    剩下的（既没排序也没有下界信息，例如构造失败的替身）效用记 NaN，任何损失都不看它。
    """
    n = len(cands)
    complete = [False] * n
    truncated: list[Optional[str]] = [None] * n
    scored = [False] * n
    for i, c in enumerate(cands):
        complete[i], truncated[i], scored[i] = cand_flags(c if isinstance(c, dict) else {})
    rankable = [scored[i] and truncated[i] != "stop" for i in range(n)]
    bounded = [truncated[i] == "stop" for i in range(n)]

    leaks = [int((c or {}).get("leaks") or 0) for c in cands]
    dmg = [max(0.0, float((c or {}).get("leaderDmg") or 0)) for c in cands]
    layers = [float((c or {}).get("layers") or 0) for c in cands]
    kills = [float((c or {}).get("kills") or 0) for c in cands]
    max_leaks = max([1] + [leaks[i] for i in range(n) if rankable[i]])

    out: list[float] = []
    for i in range(n):
        if not rankable[i] and not bounded[i]:
            out.append(NA)
            continue
        if boss_field:
            key = dmg[i] * max(0.0, 1.0 - leaks[i] / FA_LEAK_SECONDS)
            primary = key / (1.0 + key) if key > 0 else 0.0
        else:
            primary = -leaks[i] / max_leaks
        out.append(primary + TIE_EPS * _tiebreak(dmg[i], layers[i], kills[i]))
    return out, rankable, bounded


def winner_from_row(obj: dict[str, Any], force_normal: bool = False) -> int:
    """按引擎的完整排序链复算 ``winner``（只读行里的字段，不碰引擎）。

    这是 ``teacher.mjs --verify`` 的 Python 对照实现：两边的实现独立，结果一致才说明标签可复现。
    见 ``RehearsalScore.note``：先 boss 场的主序（差值 > 1e-6 才用它），再 leaks/boss/gain/score。
    """
    boss_field = False if force_normal else row_boss(obj)
    cands = obj.get("candidates") or []
    best_leaks = math.inf
    best_boss = -math.inf
    best_gain = -math.inf
    best_score = -math.inf
    index = 0
    for i, c in enumerate(cands):
        c = c if isinstance(c, dict) else {}
        _, truncated, scored = cand_flags(c)
        if not scored or truncated == "stop":
            continue
        lk = int(c.get("leaks") or 0)
        dmg = max(0.0, float(c.get("leaderDmg") or 0))
        gain = float(c.get("layers") or 0)
        score = -lk * 1000.0 + float(c.get("kills") or 0) - i * 0.01
        if boss_field and best_leaks < math.inf and (dmg > 0 or best_boss > 0):
            value = dmg * max(0.0, 1.0 - lk / FA_LEAK_SECONDS)
            best = best_boss * max(0.0, 1.0 - best_leaks / FA_LEAK_SECONDS)
            if abs(value - best) > 1e-6:
                if value < best:
                    continue
                best_leaks, best_boss, best_gain, best_score, index = lk, dmg, gain, score, i
                continue
        better = (
            lk < best_leaks
            or (lk == best_leaks and dmg > best_boss)
            or (lk == best_leaks and dmg == best_boss and gain > best_gain)
            or (lk == best_leaks and dmg == best_boss and gain == best_gain and score > best_score)
        )
        if better:
            best_leaks, best_boss, best_gain, best_score, index = lk, dmg, gain, score, i
    return index



# ---------------------------------------------------------------------------
# 局面 → 实体记录
# ---------------------------------------------------------------------------

_UID_KEYS = ("uid", "id", "unitUid", "entityId")
_KIND_KEYS = ("kind", "type", "name", "tag", "op", "enemy", "family", "class")


def _is_num(v: Any) -> bool:
    return isinstance(v, (int, float)) and not isinstance(v, bool)


def _numeric_values(node: dict[str, Any]) -> list[float]:
    """按（每层）键的字典序递归收集数值叶子。

    顺序稳定 = 编码一致的前提。**不拼路径字符串、不做 float() 转换**：一行里要跑上千条
    记录 × 近十个字段，每次多余的调用都直接反映在 samples/s 上（优化记录见 NOTES）。
    """
    out: list[float] = []
    append = out.append
    for k in sorted(node):
        v = node[k]
        if isinstance(v, (int, float)):
            if not isinstance(v, bool):
                append(v)
        elif isinstance(v, dict):
            out.extend(_numeric_values(v))
    return out


def _feat_vector(values: list[float]) -> list[float]:
    """取前 NUM_FEATURES 个数值 → num_scale → 截到 ±6。

    与 ``num_scale`` 语义一致（sign(x)*log1p(|x|)/2），但把它内联成列表推导：
    这是每行调用最密的热点函数。
    """
    log1p = math.log1p
    scaled = [log1p(v) * 0.5 if v >= 0 else -log1p(-v) * 0.5 for v in values[:NUM_FEATURES]]
    feats = [0.0] * NUM_FEATURES
    for i, s in enumerate(scaled):
        feats[i] = 6.0 if s > 6.0 else (-6.0 if s < -6.0 else s)
    return feats


def _uid_of(el: dict[str, Any]) -> int:
    for k in _UID_KEYS:
        v = el.get(k)
        if isinstance(v, int) and not isinstance(v, bool):
            return v
    return -1


def _kind_of(container: str, el: dict[str, Any]) -> str:
    for k in _KIND_KEYS:
        v = el.get(k)
        if isinstance(v, str) and v:
            return f"{container}:{v}"
        if isinstance(v, int) and not isinstance(v, bool):
            return f"{container}:{v}"
    return f"{container}:?"


def state_to_records(state: dict[str, Any], max_records: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, dict[int, int]]:
    """把任意稀疏局面 JSON 压成「实体记录」数组 + uid→记录下标表。

    - 顶层的数值字段合成一条 ``global`` 记录（让回合/阶段之类的全局量进网络）；
    - 任意 ``dict`` 里的数值字段同理合成一条以路径命名的记录；
    - 任意 ``list[dict]`` 的每个元素是一条记录，类型名 = 容器名 + 元素的 kind/type/name；
    - 有 uid/id 的元素记下 uid，供候选引用（``refs``）解析。

    返回 ``(kind int64[N], feats float32[N, NUM_FEATURES], uid int64[N], uid_index)``。
    用 numpy 而不是「一堆 Record 对象」有两个实测理由：collate 可以整段向量化拷贝，
    而且跨进程传样本时 numpy 是按字节 pickle 的（对象图会慢十倍）。

    超出 ``max_records`` 的部分从尾部截断（确定性），被截掉的 uid 引用会被判为无效，
    打分器对「无引用」的候选仍然能打（有 has_ref / 计数特征兜底）。
    """
    kinds: list[int] = []
    feats: list[list[float]] = []
    uids: list[int] = []
    uid_index: dict[int, int] = {}
    if not isinstance(state, dict):
        state = {}

    def add(kind: str, el: dict[str, Any]) -> None:
        if len(kinds) >= max_records:
            return
        idx = len(kinds)
        kinds.append(kind_id(kind))
        feats.append(_feat_vector(_numeric_values(el)))
        uid = _uid_of(el)
        uids.append(uid)
        if uid >= 0 and uid not in uid_index:
            uid_index[uid] = idx

    def walk(node: dict[str, Any], depth: int) -> None:
        if depth > 2 or len(kinds) >= max_records:
            return
        for key in sorted(node):
            val = node[key]
            if isinstance(val, dict):
                direct_nums = {k: v for k, v in val.items() if _is_num(v)}
                if direct_nums:
                    add(key, direct_nums)
                walk(val, depth + 1)
            elif isinstance(val, list) and val and isinstance(val[0], dict):
                for el in val:
                    if isinstance(el, dict):
                        add(_kind_of(key, el), el)

    globals_nums = _numeric_values({k: v for k, v in state.items() if _is_num(v)})
    kinds.append(kind_id("global"))
    feats.append(_feat_vector(globals_nums))
    uids.append(-1)
    walk(state, 0)
    return (
        np.asarray(kinds, dtype=np.int64),
        np.asarray(feats, dtype=np.float32).reshape(len(feats), NUM_FEATURES),
        np.asarray(uids, dtype=np.int64),
        uid_index,
    )


# ---------------------------------------------------------------------------
# 样本
# ---------------------------------------------------------------------------


@dataclass
class Sample:
    match_seed: int
    round: int
    seat: int
    round_band: str              # "early" (R1–R4) / "main" (R5+)
    rule: str                    # "normal" / "boss"（boss 场 = 最终攻势 R14 / 隐秘核心 R15）
    winner: int                  # 这一行 rehearsal 选中的**候选下标**（-1 = 行里没有有效 winner）
    # 实体记录（numpy，见 state_to_records）：kind int64[N] / feats float32[N,F] / uid int64[N]
    rec_kind: np.ndarray
    rec_feats: np.ndarray
    rec_uid: np.ndarray
    # 每候选：refs（状态记录下标，ragged）、cand_feats[C,CF]、utility[C]（被排除的候选是 NaN）、
    # rankable[C]（可以进 pairwise 的掩码；cap 候选是 True，stop 候选是 False）
    cand_refs: list[list[int]]
    cand_feats: np.ndarray
    utility: np.ndarray
    rankable: np.ndarray
    value_target: float          # 1 = 被选中的方案零漏怪（见 build_sample）
    aux_target: list[float]      # 被选中方案的本轮结果（标准化）

    @property
    def n_records(self) -> int:
        return int(self.rec_kind.shape[0])

    @property
    def n_cands(self) -> int:
        return int(self.utility.shape[0])


def _aux_scale(v: float) -> float:
    """本轮结果的标准化：与 num_scale 同族，保证回归目标量级 O(1)。"""
    return num_scale(v)


def _cand_features(cand: dict[str, Any], complete: bool) -> list[float]:
    """候选自身的 8 个特征（顺序固定，CAND_FEATURES = 8）。"""
    units = cand.get("units") or []
    rows = cols = 0.0
    n = 0
    for u in units:
        if isinstance(u, (list, tuple)) and len(u) >= 4:
            n += 1
            rows += float(u[1])
            cols += float(u[2])
    m = max(n, 1)
    return [
        num_scale(cand.get("leaks", 0) or 0),
        num_scale(cand.get("leaderDmg", 0) or 0),
        num_scale(cand.get("kills", 0) or 0),
        1.0 if complete else 0.0,
        # v2 新增：引擎的第 3 个 tiebreak（Σ layerGains）。v1 行没有这个字段，读到 0。
        num_scale(cand.get("layers", 0) or 0),
        num_scale(n),
        num_scale(rows / m) if n else 0.0,
        num_scale(cols / m) if n else 0.0,
    ]


def build_sample(
    obj: dict[str, Any], max_records: int = 256, aux_from: str = "winner", band: Optional[str] = None,
) -> Optional[Sample]:
    """一行 JSONL → Sample。缺字段/没候选/不在请求的回合段里的行返回 None（流式读取时跳过并计数）。

    ``value_target``（行级 0/1 目标）的语义：**被选中的那个方案（``candidates[winner]``）是否零漏怪**，
    且该候选的战斗是完整跑完的（``truncated is None``）。这是数据里真实观测到的结果，而不是
    v1 那句错的 ``winner == seat``（winner 是候选下标，跟座位号没有可比性）。选中项是 cap 截断或
    没被排序的行记 0，``--verify-data`` 会把这类行数单独报出来。

    ``aux_from`` 决定「被选中方案的本轮结果」怎么取：
      - ``winner``（默认）：winner 指向的那个候选的 (leaks, leaderDmg, kills)，也就是真正上场的方案；
        该候选不可用时退回所有 rankable 候选的均值；
      - ``mean``：所有 rankable 候选的均值；
      - ``best``：rankable 候选中效用最高那个；
      - ``none``：不产生 aux 标签（辅助头不参与训练）。

    ``band``：``None``/``"all"`` 不筛；``"main"`` 只留 R5+（实测 R1–R4 判别率只有 15–18 %）。
    """
    if band in ("early", "main") and row_band(obj) != band:
        return None
    cands = obj.get("candidates")
    if not isinstance(cands, list) or not cands:
        return None
    cands = [c if isinstance(c, dict) else {} for c in cands]
    state = obj.get("state")
    if not isinstance(state, dict):
        state = {}
    rec_kind, rec_feats, rec_uid, uid_index = state_to_records(state, max_records)

    boss_field = row_boss(obj)
    utils, rankable, _bounded = row_utilities(cands, boss_field)
    flags = [cand_flags(c) for c in cands]

    refs_all: list[list[int]] = []
    feats_all: list[list[float]] = []
    for i, cand in enumerate(cands):
        refs: list[int] = []
        seen: set[int] = set()
        for u in cand.get("units") or []:
            if isinstance(u, (list, tuple)) and len(u) >= 1:
                uid = u[0]
                if isinstance(uid, int) and not isinstance(uid, bool):
                    idx = uid_index.get(uid)
                    if idx is not None and idx not in seen:
                        seen.add(idx)
                        refs.append(idx)
        refs_all.append(refs)
        feats_all.append(_cand_features(cand, flags[i][0]))
    n = len(cands)

    seat = obj.get("seat")
    raw_winner = obj.get("winner")
    winner = raw_winner if isinstance(raw_winner, int) and not isinstance(raw_winner, bool) and 0 <= raw_winner < n else -1
    winner_leaks = int(cands[winner].get("leaks") or 0) if winner >= 0 else 0
    value_known = bool(winner >= 0 and rankable[winner] and flags[winner][1] is None)
    value_target = 1.0 if (value_known and winner_leaks == 0) else 0.0

    aux_target = [0.0, 0.0, 0.0]
    if aux_from != "none":
        usable = [i for i in range(n) if rankable[i]]
        if aux_from == "winner" and winner >= 0 and rankable[winner]:
            pick = [winner]
        elif aux_from == "best" and usable:
            pick = [max(usable, key=lambda i: utils[i])]
        else:
            pick = usable or list(range(n))
        if pick:
            vals = [
                [_aux_scale(float(cands[i].get("leaks", 0) or 0)),
                 _aux_scale(float(cands[i].get("leaderDmg", 0) or 0)),
                 _aux_scale(float(cands[i].get("kills", 0) or 0))]
                for i in pick
            ]
            aux_target = [sum(v[d] for v in vals) / len(vals) for d in range(3)]

    return Sample(
        match_seed=int(obj.get("matchSeed", 0)),
        round=int(obj.get("round", 0)),
        seat=int(seat) if isinstance(seat, int) else -1,
        round_band=row_band(obj),
        rule="boss" if boss_field else "normal",
        winner=winner,
        rec_kind=rec_kind,
        rec_feats=rec_feats,
        rec_uid=rec_uid,
        cand_refs=refs_all,
        cand_feats=np.asarray(feats_all, dtype=np.float32).reshape(len(feats_all), CAND_FEATURES),
        # NaN 是「这个候选没有可用的排序标签」（构造失败的替身），损失里会把它整体掩掉
        utility=np.asarray(utils, dtype=np.float32),
        rankable=np.asarray(rankable, dtype=bool),
        value_target=value_target,
        aux_target=aux_target,
    )


# ---------------------------------------------------------------------------
# 流式读取与按 matchSeed 切分
# ---------------------------------------------------------------------------

_MASK64 = (1 << 64) - 1


def splitmix64(x: int) -> int:
    """splitmix64 终混函数：把 matchSeed 打散成均匀的 64 位。"""
    z = (x + 0x9E3779B97F4A7C15) & _MASK64
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & _MASK64
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & _MASK64
    return z ^ (z >> 31)


class SeedSplitter:
    """按 matchSeed 哈希切分训练/验证。

    为什么不按行随机切：同一局的多轮样本共享局面状态与对手，按行切会让验证集里出现
    训练集同一局的近邻样本，验证损失虚低。按 matchSeed 哈希保证一局整体落在同一侧，
    并且是**单遍流式**可用的（不需要先扫一遍收集 seed 列表）。
    """

    def __init__(self, val_frac: float = 0.15):
        if not 0.0 <= val_frac < 1.0:
            raise ValueError("val_frac 必须在 [0, 1)")
        self.val_frac = val_frac
        self.cut = int(val_frac * (1 << 64))

    def is_val(self, match_seed: int) -> bool:
        return splitmix64(match_seed) < self.cut

    def name(self, match_seed: int) -> str:
        return "val" if self.is_val(match_seed) else "train"


def iter_jsonl(path: str) -> Iterator[dict[str, Any]]:
    with open(path, "r", encoding="utf-8") as fh:
        for lineno, line in enumerate(fh, 1):
            line = line.strip()
            if not line:
                continue
            try:
                yield json.loads(line)
            except json.JSONDecodeError as exc:  # 坏行不该让整轮训练挂掉
                print(f"[supervised] {path}:{lineno} JSON 解析失败，跳过（{exc}）", file=sys.stderr)
                continue


def iter_samples(
    path: str,
    splitter: SeedSplitter,
    which: str,
    max_records: int = 256,
    aux_from: str = "winner",
    band: Optional[str] = None,
    stats: Optional[dict[str, int]] = None,
) -> Iterator[Sample]:
    """流式产出指定切分的 Sample；不把整份 JSONL 载入内存。"""
    for obj in iter_jsonl(path):
        seed = obj.get("matchSeed")
        if not isinstance(seed, int):
            if stats is not None:
                stats["skipped_bad_seed"] = stats.get("skipped_bad_seed", 0) + 1
            continue
        if splitter.name(seed) != which:
            continue
        sample = build_sample(obj, max_records=max_records, aux_from=aux_from, band=band)
        if sample is None:
            if stats is not None:
                stats["skipped_empty"] = stats.get("skipped_empty", 0) + 1
            continue
        if stats is not None:
            stats[which] = stats.get(which, 0) + 1
        yield sample


# ---------------------------------------------------------------------------
# 多进程数据供给
# ---------------------------------------------------------------------------
# 为什么需要它：解析 JSONL + build_sample 是纯 Python，单线程实测只有 ~600-1200 samples/s，
# 而 4090 上 3M 参数模型的训练步约 900 samples/s —— 单线程时 GPU 有大半时间在等数据。
# CPython 的 GIL 让线程池帮不上忙（实测 prefetch 线程只把 414 → 439 samples/s），所以把
# 「解析 + 编码」按行块分给多个进程。样本在进程间以 numpy 传（按字节 pickle；如果用
# 每记录一个 Python 对象的形状，光 pickle 就能吃掉并行带来的全部收益 —— 见 NOTES 实测）。
# 主进程只做 I/O、shuffle、collate，顺序保持确定。


def _flatten_sample(s: Sample) -> tuple:
    """Sample → 可 pickle 的元组（numpy 数组按字节序列化，几乎不花钱）。"""
    return (
        s.match_seed, s.round, s.seat, s.round_band, s.rule, s.winner,
        s.rec_kind, s.rec_feats, s.rec_uid,
        s.cand_refs, s.cand_feats, s.utility, s.rankable, s.value_target, s.aux_target,
    )


def _unflatten_sample(t: tuple) -> Sample:
    return Sample(
        match_seed=t[0], round=t[1], seat=t[2], round_band=t[3], rule=t[4], winner=t[5],
        rec_kind=t[6], rec_feats=t[7], rec_uid=t[8],
        cand_refs=t[9], cand_feats=t[10], utility=t[11], rankable=t[12],
        value_target=t[13], aux_target=t[14],
    )


def _parse_chunk(task: tuple) -> list[tuple]:
    """worker 入口：一段 JSONL 文本 → 属于本切分的扁平样本。"""
    lines, which, val_frac, max_records, aux_from, band = task
    splitter = SeedSplitter(val_frac)
    out: list[tuple] = []
    loads = json.loads
    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            obj = loads(line)
        except json.JSONDecodeError:
            continue
        seed = obj.get("matchSeed")
        if not isinstance(seed, int) or splitter.name(seed) != which:
            continue
        sample = build_sample(obj, max_records=max_records, aux_from=aux_from, band=band)
        if sample is not None:
            out.append(_flatten_sample(sample))
    return out


def mp_iter_samples(
    path: str,
    splitter: SeedSplitter,
    which: str,
    max_records: int = 256,
    aux_from: str = "winner",
    band: Optional[str] = None,
    executor=None,
    workers: int = 4,
    chunk_lines: int = 128,
    depth: int = 8,
) -> Iterator[Sample]:
    """多进程版 iter_samples（顺序确定）。``executor`` 由调用方持有，便于跨 epoch 复用。

    两个参数直接决定吞吐（实测，24k 行合成数据 / 4090 机器）：
      - ``chunk_lines``：每块行数。512 行时只有 ~600 samples/s，128 行时 4 workers 到
        2400、8 workers 到 4300 —— 块太大时主进程在串行反序列化大对象，worker 反而闲置；
      - ``depth``：在飞的块数，要显著大于 workers（建议 ≥ 2×workers）才压得满。
    """
    from concurrent.futures import ProcessPoolExecutor
    import multiprocessing
    from collections import deque

    own = executor is None
    if own:
        executor = ProcessPoolExecutor(
            max_workers=workers,
            mp_context=multiprocessing.get_context("spawn"),
        )
    try:
        depth = max(1, depth)
        window: deque = deque()

        def submit(lines: list[str]):
            return executor.submit(_parse_chunk, (lines, which, splitter.val_frac,
                                                  max_records, aux_from, band))

        with open(path, "r", encoding="utf-8") as fh:
            chunk: list[str] = []
            for line in fh:
                chunk.append(line)
                if len(chunk) >= chunk_lines:
                    window.append(submit(chunk))
                    chunk = []
                    while len(window) > depth:
                        for t in window.popleft().result():
                            yield _unflatten_sample(t)
            if chunk:
                window.append(submit(chunk))
        while window:
            for t in window.popleft().result():
                yield _unflatten_sample(t)
    finally:
        if own:
            executor.shutdown(wait=True)


def make_executor(workers: int):
    """创建（或返回 None）跨 epoch 复用的进程池。"""
    if workers <= 0:
        return None
    from concurrent.futures import ProcessPoolExecutor
    import multiprocessing

    return ProcessPoolExecutor(max_workers=workers,
                              mp_context=multiprocessing.get_context("spawn"))


# ---------------------------------------------------------------------------
# collate
# ---------------------------------------------------------------------------


def collate(samples: list[Sample], max_cands: int = 64) -> EntityBatch:
    """一批变长样本 → 定长张量。N/C/K 都取本批最大值（不做全局定长 padding）。

    记录部分是**整段 numpy 向量化拷贝**（``kind[i, :n] = s.rec_kind``），只有 ragged 的
    候选引用列表需要逐项填充。这比「逐元素 ``t[i, j] = torch.tensor(…)``」快两个数量级
    （实测 310 ms → 3 ms/batch，见 NOTES）。
    """
    b = len(samples)
    n_max = max(1, max(s.n_records for s in samples))
    c_max = max(1, min(max_cands, max(s.n_cands for s in samples)))
    k_max = 1
    for s in samples:
        for refs in s.cand_refs[:c_max]:
            if len(refs) > k_max:
                k_max = len(refs)

    kind_a = np.zeros((b, n_max), dtype=np.int64)
    feats_a = np.zeros((b, n_max, NUM_FEATURES), dtype=np.float32)
    rec_mask_a = np.zeros((b, n_max), dtype=bool)
    refs_a = np.full((b, c_max, k_max), -1, dtype=np.int64)
    cand_a = np.zeros((b, c_max, CAND_FEATURES), dtype=np.float32)
    cand_mask_a = np.zeros((b, c_max), dtype=bool)
    util_a = np.zeros((b, c_max), dtype=np.float32)
    comp_a = np.zeros((b, c_max), dtype=bool)
    value_a = np.zeros(b, dtype=np.float32)
    aux_a = np.zeros((b, 3), dtype=np.float32)

    for i, s in enumerate(samples):
        n = min(s.n_records, n_max)
        if n > 0:
            kind_a[i, :n] = s.rec_kind[:n]
            feats_a[i, :n] = s.rec_feats[:n]
            rec_mask_a[i, :n] = True
        else:  # 保底：空局面也给一条记录，避免 attention 全 mask
            kind_a[i, 0] = kind_id("empty")
            rec_mask_a[i, 0] = True
        c = min(c_max, s.n_cands)
        if c > 0:
            cand_a[i, :c] = s.cand_feats[:c]
            cand_mask_a[i, :c] = True
            util_a[i, :c] = s.utility[:c]
            comp_a[i, :c] = s.rankable[:c]  # EntityBatch.complete 的语义收敛为「可参与 pairwise」
            for j in range(c):
                rr = s.cand_refs[j][:k_max]
                if rr:
                    refs_a[i, j, : len(rr)] = rr
        value_a[i] = s.value_target
        aux_a[i] = s.aux_target

    return EntityBatch(
        kind=torch.from_numpy(kind_a),
        feats=torch.from_numpy(feats_a),
        rec_mask=torch.from_numpy(rec_mask_a),
        refs=torch.from_numpy(refs_a),
        cand_feats=torch.from_numpy(cand_a),
        cand_mask=torch.from_numpy(cand_mask_a),
        value=torch.from_numpy(value_a),
        aux=torch.from_numpy(aux_a),
        utility=torch.from_numpy(util_a),
        complete=torch.from_numpy(comp_a),
    )


def batch_iter(
    samples: Iterable[Sample],
    batch_size: int,
    cfg: ModelConfig,
    shuffle_buffer: int = 4096,
    shuffle: bool = True,
    seed: int = 0,
    drop_last: bool = True,
    max_cands: int = 64,
    prefetch: int = 0,
) -> Iterator[EntityBatch]:
    """流式批：先缓冲，再在缓冲区内打乱并**按记录数排序**，同批长度接近 → padding 少。"""
    rng = random.Random(seed)
    buf: list[Sample] = []

    def flush(chunk: list[Sample], tail: bool) -> Iterator[EntityBatch]:
        if not chunk:
            return
        if shuffle:
            rng.shuffle(chunk)
        chunk.sort(key=lambda s: s.n_records)
        limit = len(chunk) if (tail and not drop_last) else (len(chunk) // batch_size) * batch_size
        for i in range(0, limit, batch_size):
            yield collate(chunk[i : i + batch_size], max_cands=max_cands)

    for s in samples:
        buf.append(s)
        if len(buf) >= shuffle_buffer:
            yield from flush(buf, tail=False)
            buf = []
    yield from flush(buf, tail=True)


def prefetch_batches(batches: Iterable[EntityBatch], depth: int = 2) -> Iterator[EntityBatch]:
    """在后台线程里预取 batch：JSON 解析 / build_sample / collate 都是 CPU 活，
    放到另一个线程后可以和 GPU 前向重叠（torch 的 kernel 会释放 GIL）。
    顺序保持不变（futures 按提交顺序取回），所以训练是确定性的。"""
    if depth <= 0:
        yield from batches
        return
    from collections import deque
    from concurrent.futures import ThreadPoolExecutor

    def safe_next(it) -> Optional[EntityBatch]:
        try:
            return next(it)
        except StopIteration:
            return None

    with ThreadPoolExecutor(max_workers=1) as ex:
        it = iter(batches)
        window: deque = deque()
        exhausted = False
        for _ in range(depth):
            window.append(ex.submit(safe_next, it))
        while window:
            batch = window.popleft().result()
            if batch is None:
                exhausted = True
                continue
            if not exhausted:
                window.append(ex.submit(safe_next, it))
            yield batch


# ---------------------------------------------------------------------------
# 损失
# ---------------------------------------------------------------------------


def ranking_loss(
    score: Tensor,
    cand_mask: Tensor,
    utility: Tensor,
    rankable: Tensor,
    tie_eps: float = 1e-4,
    margin: float = 0.0,
    hinge_margin: float = 0.0,
    hinge_weight: float = 0.2,
    mode: str = "pairwise",
) -> tuple[Tensor, dict[str, float]]:
    """排序损失。默认 Bradley-Terry pairwise。

    为什么选 pairwise（而不是 listwise softmax）：
      - 标签是「候选两两之间谁更好」，而不是一个完整的序；被早停放弃的候选只有上界，
        参与 listwise 就必须给它一个确定的位次，等于编造标签；
      - pairwise 可以对**任意子集**做，天然支持「只用可信的对」；
      - 候选数很少（个位数～几十），O(C^2) 的对数开销可以忽略，且向量化后没有 Python 循环。

    两种截断（``truncated``，见 SCHEMA.md）分得很清楚，这是与 v1 最大的不同：

      * ``"stop"``（早停放弃）：引擎**没有**给它排序（``scored=false``），且它的
        ``leaks`` 是下界，而效用随 leaks 递减 ⇒ 观测效用是**上界**。所以
          1) 它不参与任何 pairwise（真实效用只可能更低，当成负例是错的，当成正例更错）；
          2) 它单独进一个**单边 hinge**：``relu(pred - (upper + hinge_margin))``，
             只惩罚「预测分数高于观测上界」。这就是「只有上界」在损失里的正确用法。
             v1 写的是 ``relu(lower - pred)``（把观测效用当下界、往上推），方向是反的。
      * ``"cap"``（到 tick 上限被强制结束）：引擎**用这些下界数字给它排了序**，
        所以它照常进 pairwise —— 训练目标就是「复现 rehearsal 的选择」，而这些数字就是
        引擎做选择时看到的全部；把它整个排除反而丢标签。它的残余噪声由 ``complete``
        特征与辅助目标的排除（只取 rankable 且完整的候选）承担。

    ``utility`` 为 NaN 的候选（既没被排序也没有上界信息，例如构造失败的替身）两个分支都不进。

    ``mode="listwise"`` 提供 softmax 交叉熵的对照实现（目标分布 = rankable 候选效用的
    softmax），同样把 stop 候选从分母里排除。默认不用它，理由如上。
    """
    b, c = score.shape
    device = score.device
    stats: dict[str, float] = {"pairs": 0.0, "pair_acc": 0.0, "hinge": 0.0}

    # 可微的「零损失」。注意不能写 score.sum() * 0.0：score 里 padding 候选是 -inf，
    # (-inf) * 0 = NaN，会把整批训练变成 NaN（真实数据里出现过来自同一局的多候选同分，
    # 一个 batch 里可能一对可比的对都没有，就走到这个分支）。
    def safe_zero() -> Tensor:
        return score.masked_fill(~cand_mask, 0.0).sum() * 0.0

    if c < 2:
        return safe_zero(), stats

    iu = torch.triu_indices(c, c, offset=1, device=device)
    i_idx, j_idx = iu[0], iu[1]                       # [P]
    # 无效候选的分数是 -inf（model.forward 里填的）。先换成 0 再算差，
    # 否则 -inf - (-inf) = NaN、softplus(inf) * 0 = NaN，会污染整个批。
    sc = score.masked_fill(~cand_mask, 0.0)
    si, sj = sc[:, i_idx], sc[:, j_idx]              # [B,P]
    ui, uj = utility[:, i_idx], utility[:, j_idx]
    mi, mj = cand_mask[:, i_idx], cand_mask[:, j_idx]
    ri, rj = rankable[:, i_idx], rankable[:, j_idx]
    usable = torch.isfinite(ui) & torch.isfinite(uj)

    # 只有「两个都被引擎排过序、且效用确实不同」的对才有可信的序
    pair_ok = mi & mj & ri & rj & usable & ((ui - uj).abs() > tie_eps)
    sign = torch.sign(ui - uj)                        # +1: i 更好
    d = (si - sj) * sign
    raw = F.softplus(margin - d)                      # i 更好时把 d 推大
    n_pairs = pair_ok.sum()
    if n_pairs > 0:
        # 用 where 而不是乘 mask：inf/NaN 乘 0 会变成 NaN
        loss_pair = torch.where(pair_ok, raw, torch.zeros_like(raw)).sum() / n_pairs.to(raw.dtype)
        with torch.no_grad():
            stats["pairs"] = float(n_pairs)
            stats["pair_acc"] = float(((d > 0) & pair_ok).sum()) / float(n_pairs)
    else:
        loss_pair = safe_zero()

    # 被早停放弃的候选：单边 hinge，只惩罚「预测高于观测上界」。
    # 它们的 utility 是观测到的上界（同单位），所以 hinge 给打分头的绝对尺度定了锚。
    inc = cand_mask & (~rankable) & torch.isfinite(utility)
    if inc.any():
        upper = utility[inc]
        pred = sc[inc]                                # inc ⊆ cand_mask，这里不会有 -inf
        hinge = F.relu(pred - upper + hinge_margin)
        loss_hinge = hinge.mean()
        with torch.no_grad():
            stats["hinge"] = float(loss_hinge)
    else:
        loss_hinge = safe_zero()

    if mode == "listwise":
        # 对照实现：目标 = rankable 候选效用的 softmax；stop 候选不进分母
        keep = cand_mask & rankable & torch.isfinite(utility)
        logits = score.masked_fill(~keep, float("-inf"))
        target = torch.softmax(utility.masked_fill(~keep, float("-inf")), dim=-1)
        rows = keep.sum(-1)
        valid_rows = rows >= 2
        if valid_rows.any():
            ce = -(target * F.log_softmax(logits, dim=-1)).sum(-1)[valid_rows]  # 先选行，避开 NaN
            loss_pair = ce.mean()

    total = loss_pair + hinge_weight * loss_hinge
    return total, stats


def aux_loss(pred: Tensor, target: Tensor) -> Tensor:
    return F.mse_loss(pred, target)


def value_loss(logit: Tensor, target: Tensor) -> Tensor:
    return F.binary_cross_entropy_with_logits(logit, target)


# ---------------------------------------------------------------------------
# 训练 / 验证
# ---------------------------------------------------------------------------


@dataclass
class TrainArgs:
    data: str = ""
    epochs: int = 2
    batch_size: int = 64
    lr: float = 3e-4
    weight_decay: float = 0.01
    grad_clip: float = 1.0
    val_frac: float = 0.15
    max_records: int = 256
    max_cands: int = 64
    shuffle_buffer: int = 4096
    aux_from: str = "winner"
    band: str = "all"     # "all" / "main"（R5+）/ "early"（R1–R4）
    aux_weight: float = 0.2
    value_weight: float = 0.2
    hinge_weight: float = 0.2
    loss_mode: str = "pairwise"
    preset: str = "default"
    device: str = "auto"
    amp: bool = True
    max_batches: int = 0
    num_workers: int = 0  # 保留：现在是单进程流式读，JSON 解析还没并行化
    workers: int = 0      # >0 时用多进程解析 JSONL（见 mp_iter_samples）
    chunk_lines: int = 128
    prefetch_mp: int = 8
    prefetch: int = 2     # 后台线程预取的 batch 数（0 = 关闭）
    log_every: int = 50


def pick_device(name: str) -> torch.device:
    if name == "auto":
        return torch.device("cuda" if torch.cuda.is_available() else "cpu")
    return torch.device(name)


def make_split(path: str, splitter: SeedSplitter, which: str, args: TrainArgs,
               executor=None):
    band = None if args.band in ("", "all", None) else args.band
    if args.workers > 0:
        return mp_iter_samples(
            path, splitter, which, max_records=args.max_records, aux_from=args.aux_from,
            band=band, executor=executor, workers=args.workers, chunk_lines=args.chunk_lines,
            depth=args.prefetch_mp,
        )
    return iter_samples(
        path, splitter, which, max_records=args.max_records, aux_from=args.aux_from, band=band,
    )


def _batch_loss(model, batch: EntityBatch, args: TrainArgs, device) -> tuple[Tensor, dict[str, float]]:
    batch = batch.to(device)
    out = model(batch)
    # batch.complete 在 v2 里是「可参与 pairwise」的掩码（cap 候选为 True，stop 候选为 False）
    loss_pair, pstats = ranking_loss(
        out["score"], batch.cand_mask, batch.utility, batch.complete,
        mode=args.loss_mode, hinge_weight=args.hinge_weight,
    )
    loss_aux = aux_loss(out["aux"], batch.aux)
    loss_val = value_loss(out["value"], batch.value)
    total = loss_pair + args.aux_weight * loss_aux + args.value_weight * loss_val
    with torch.no_grad():
        vpred = (out["value"] > 0).float()
        stats = {
            "loss": float(total),
            "pair": float(loss_pair),
            "aux": float(loss_aux),
            "value": float(loss_val),
            "pairs": pstats["pairs"],
            "pair_acc": pstats["pair_acc"],
            "value_acc": float((vpred == batch.value).float().mean()),
            "n": float(batch.batch_size),
        }
    return total, stats


def train_epoch(model, batches, args: TrainArgs, opt, device, scaler=None, epoch: int = 0) -> dict[str, float]:
    model.train()
    acc: dict[str, float] = {}
    t0 = time.perf_counter()
    n = 0
    for step, batch in enumerate(batches, 1):
        opt.zero_grad(set_to_none=True)
        if scaler is not None:
            with torch.autocast(device_type="cuda", dtype=torch.float16):
                loss, stats = _batch_loss(model, batch, args, device)
            scaler.scale(loss).backward()
            if args.grad_clip > 0:
                scaler.unscale_(opt)
                torch.nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip)
            scaler.step(opt)
            scaler.update()
        else:
            loss, stats = _batch_loss(model, batch, args, device)
            loss.backward()
            if args.grad_clip > 0:
                torch.nn.utils.clip_grad_norm_(model.parameters(), args.grad_clip)
            opt.step()
        n += int(stats["n"])
        # 除 pairs 外都按样本数加权平均；pair_acc 已经在批内按对数平均，再按样本数加权近似
        for k, v in stats.items():
            if k == "pairs":
                acc["pairs"] = acc.get("pairs", 0.0) + v
            else:
                acc[k] = acc.get(k, 0.0) + v * stats["n"]
        if args.log_every and step % args.log_every == 0:
            dt = time.perf_counter() - t0
            print(
                f"  [train e{epoch} step {step}] loss={acc['loss'] / n:.4f} "
                f"pair={acc['pair'] / n:.4f} aux={acc['aux'] / n:.4f} "
                f"val={acc['value'] / n:.4f} acc={acc['pair_acc'] / max(n, 1):.3f} "
                f"{n / dt:.0f} samples/s",
                flush=True,
            )
        if args.max_batches and step >= args.max_batches:
            break
    dt = time.perf_counter() - t0
    out = {k: v / max(n, 1) for k, v in acc.items() if k in ("loss", "pair", "aux", "value", "pair_acc", "value_acc")}
    out["samples"] = float(n)
    out["secs"] = dt
    out["sps"] = n / dt if dt > 0 else 0.0
    out["pairs"] = acc.get("pairs", 0.0)
    return out


@torch.no_grad()
def evaluate(model, batches, args: TrainArgs, device) -> dict[str, float]:
    model.eval()
    acc: dict[str, float] = {}
    n = 0
    t0 = time.perf_counter()
    for step, batch in enumerate(batches, 1):
        _, stats = _batch_loss(model, batch, args, device)
        n += int(stats["n"])
        for k in ("loss", "pair", "aux", "value"):
            acc[k] = acc.get(k, 0.0) + stats[k] * stats["n"]
        for k in ("pair_acc", "value_acc"):
            acc[k] = acc.get(k, 0.0) + stats[k] * stats["n"]
        acc["pairs"] = acc.get("pairs", 0.0) + stats["pairs"]
        if args.max_batches and step >= args.max_batches:
            break
    dt = time.perf_counter() - t0
    out = {k: v / max(n, 1) for k, v in acc.items() if k in ("loss", "pair", "aux", "value", "pair_acc", "value_acc")}
    out["samples"] = float(n)
    out["secs"] = dt
    out["sps"] = n / dt if dt > 0 else 0.0
    out["pairs"] = acc.get("pairs", 0.0)
    return out


def fit(model, args: TrainArgs, splitter: SeedSplitter, device) -> dict[str, Any]:
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=args.weight_decay)
    scaler = torch.amp.GradScaler("cuda") if (args.amp and device.type == "cuda") else None
    history = []
    # 进程池跨 epoch 复用：Windows 上每个 worker 都要重新 import torch（~3s × N）
    executor = make_executor(args.workers)
    try:
        for epoch in range(args.epochs):
            train_batches = batch_iter(
                make_split(args.data, splitter, "train", args, executor),
                args.batch_size, model.cfg, shuffle_buffer=args.shuffle_buffer,
                shuffle=True, seed=epoch, drop_last=True, max_cands=args.max_cands,
                prefetch=args.prefetch,
            )
            tr = train_epoch(model, train_batches, args, opt, device, scaler, epoch)
            val_batches = batch_iter(
                make_split(args.data, splitter, "val", args, executor),
                args.batch_size, model.cfg, shuffle_buffer=8 * args.batch_size,
                shuffle=False, seed=10_000 + epoch, drop_last=False, max_cands=args.max_cands,
            )
            va = evaluate(model, val_batches, args, device)
            history.append({"epoch": epoch, "train": tr, "val": va})
            print(
                f"[epoch {epoch}] train loss={tr['loss']:.4f} pair_acc={tr['pair_acc']:.3f} "
                f"{tr['sps']:.0f} sps ({tr['secs']:.1f}s) | "
                f"val loss={va['loss']:.4f} pair_acc={va['pair_acc']:.3f} "
                f"value_acc={va['value_acc']:.3f}",
                flush=True,
            )
    finally:
        if executor is not None:
            executor.shutdown(wait=True)
    return {"history": history}


# ---------------------------------------------------------------------------
# CPU 自测（合成数据，不需要别人的产出）
# ---------------------------------------------------------------------------


def _synth_obj(rng: random.Random, seed: int, round_i: int, seat: int) -> dict[str, Any]:
    """一行合成数据，形状与 schema sp-teacher/2 完全一致（含 3 种截断状态与 boss 场）。

    ``winner`` 由 ``winner_from_row`` 按引擎规则算出，所以合成集自己就是一致的：
    value / aux / 排序目标都来自同一套字段，自测因此能同时覆盖读取、效用、损失与复算。
    """
    n_cand = rng.randint(2, 6)
    boss = round_i >= 8
    cands = []
    for _ in range(n_cand):
        roll = rng.random()
        if roll < 0.18:      # 早停放弃：引擎没排序，观测值只是上界
            complete, truncated, scored = False, "stop", False
        elif roll < 0.34:    # tick 上限：引擎用这些下界数字排了序
            complete, truncated, scored = False, "cap", True
        else:
            complete, truncated, scored = True, None, True
        leaks = rng.randint(0, 4)
        layers = rng.choice([0, 0, 0, 1, 2, 6])
        cands.append({
            "units": [[1000 + rng.randint(0, 9), rng.randint(0, 9), rng.randint(0, 9), rng.randint(0, 3)]
                      for _ in range(rng.randint(1, 3))],
            "leaks": leaks,
            "leaderDmg": (rng.randint(0, 5) * 400000) if boss else 0,
            "kills": rng.randint(0, 6),
            "layerGains": ({"bond_a": layers} if layers else {}),
            "layers": layers,
            "complete": complete,
            "truncated": truncated,
            "scored": scored,
        })
    # 引擎永远不会「一个候选都没排序」：早停判据是「漏怪数已超过当前最优」，所以先有一个被排过序的
    # 候选才可能停。合成数据照抄这一性质，保证每行至少有一个可参与 pairwise 的候选。
    if not any(c["scored"] for c in cands):
        cands[0].update({"complete": True, "truncated": None, "scored": True})
    obj = {
        "schema": SCHEMA,
        "matchSeed": seed,
        "round": round_i,
        "roundBand": "early" if round_i <= BAND_EARLY_LAST_ROUND else "main",
        "seat": seat,
        "rule": "boss" if boss else "normal",
        "bossRound": boss,
        "hiddenRound": False,
        "state": {
            "round": round_i,
            "phase": rng.randint(0, 3),
            "units": [{"uid": 1000 + i, "op": f"op{i % 4}", "hp": rng.randint(1, 30),
                       "atk": rng.randint(1, 9)} for i in range(8)],
            "gold": rng.randint(0, 50),
        },
        "candidates": cands,
    }
    obj["winner"] = winner_from_row(obj)
    return obj


def write_synth_jsonl(path: str, n_matches: int, rounds_per_match: int = 3, seed: int = 0) -> int:
    rng = random.Random(seed)
    n = 0
    with open(path, "w", encoding="utf-8") as fh:
        for m in range(n_matches):
            match_seed = 1_000_000 + m
            for r in range(rounds_per_match):
                # 轮次从 1 起：覆盖 early / main 两段和 boss 规则的 R8
                fh.write(json.dumps(_synth_obj(rng, match_seed, 1 + r % 8, r % 2), ensure_ascii=False) + "\n")
                n += 1
    return n


def self_test(n_matches: int = 240, device_name: str = "cpu") -> dict[str, Any]:
    """CPU 上跑通 数据 → 训练 → 验证，并断言损失下降 / 排序好于随机 / 标签自洽。"""
    import tempfile

    tmpdir = tempfile.mkdtemp(prefix="sp-rl-selftest-")
    path = os.path.join(tmpdir, "synth.jsonl")
    n = write_synth_jsonl(path, n_matches)
    small = ModelConfig(kind_vocab=KIND_BUCKETS, d_model=48, n_layers=2, n_heads=4,
                        max_records=64, cand_hidden=96, value_hidden=32)
    model = build_model(small)
    args = TrainArgs(
        data=path, epochs=3, batch_size=32, lr=1e-3, shuffle_buffer=256,
        max_records=small.max_records, preset="selftest", device=device_name,
    )
    device = pick_device(device_name)
    model.to(device)

    # 先检查读取层：winner 是候选下标，复算必须一致，排序掩码必须真的分开了 stop 候选
    stats: dict[str, int] = {}
    splitter = SeedSplitter(args.val_frac)
    seen = 0
    for obj in iter_jsonl(path):
        sample = build_sample(obj)
        assert sample is not None
        assert 0 <= sample.winner < sample.n_cands, "winner 必须是候选下标"
        assert winner_from_row(obj) == sample.winner, "winner_from_row 与记录不一致"
        assert sample.rankable.any(), "一行里至少有一个候选可参与 pairwise"
        seen += 1
    assert seen == n, f"读取行数 {seen} != {n}"
    for which in ("train", "val"):
        cnt = sum(1 for _ in iter_samples(path, splitter, which, args.max_records, args.aux_from))
        stats[which] = cnt
    print(f"[self-test] 标签自检通过：{n} 行、winner 复算 100 %、train={stats['train']} val={stats['val']}")

    print(model.describe())
    print(f"[self-test] {n} 行合成数据 → {path}，device={device}")
    res = fit(model, args, splitter, device)
    first, last = res["history"][0], res["history"][-1]
    assert last["train"]["loss"] < first["train"]["loss"], (
        f"训练损失没有下降: {first['train']['loss']} → {last['train']['loss']}")
    assert last["val"]["pair_acc"] >= 0.5, f"验证排序准确率低于随机: {last['val']['pair_acc']}"
    assert first["train"]["pairs"] > 0, "整个 epoch 一对可比的对都没有：划断掩码写错了"
    print(f"[self-test] OK: loss {first['train']['loss']:.4f} → {last['train']['loss']:.4f}, "
          f"val pair_acc={last['val']['pair_acc']:.3f}, val value_acc={last['val']['value_acc']:.3f}, "
          f"pairs={int(first['train']['pairs'])}")
    return {"rows": n, "history": res["history"], "params": model.n_params(), "data": path}


# ---------------------------------------------------------------------------
# 数据体检：只读一份 JSONL，报 winner 复现率与截断分布（不需要 GPU）
# ---------------------------------------------------------------------------


def winner_from_three_fields(obj: dict[str, Any]) -> int:
    """v1 视界：leaks → 队长伤害 → 击杀 → 序号（没有 layers、没有 boss 规则）。"""
    best_leaks, best_boss, best_kills, index = math.inf, -math.inf, -math.inf, 0
    for i, c in enumerate(obj.get("candidates") or []):
        c = c if isinstance(c, dict) else {}
        _, truncated, scored = cand_flags(c)
        if not scored or truncated == "stop":
            continue
        lk = int(c.get("leaks") or 0)
        dmg = max(0.0, float(c.get("leaderDmg") or 0))
        kills = float(c.get("kills") or 0)
        better = lk < best_leaks or (lk == best_leaks and dmg > best_boss) or (
            lk == best_leaks and dmg == best_boss and kills > best_kills)
        if better:
            best_leaks, best_boss, best_kills, index = lk, dmg, kills, i
    return index


def verify_data(path: str, band: Optional[str] = None) -> dict[str, Any]:
    """一行一行体检：段/规则分布、截断分布、winner 复现率（完整规则 vs v1 三字段）。

    这是 ``teacher.mjs --verify`` 的 Python 对照实现——两边独立实现同一套排序链，
    复现率都接近 100 % 才说明「标签可从行里的字段复现」这件事不是实现巧合。
    """
    rows = rows_main = rows_boss = cands = stop = cap = unscored = 0
    agree_full = agree_three = agree_main_full = agree_main_three = 0
    tie3 = layers_decided = boss_decided = bad_winner = value_unknown = 0
    bands = {"early": 0, "main": 0}
    for obj in iter_jsonl(path):
        rows += 1
        b = row_band(obj)
        bands[b] = bands.get(b, 0) + 1
        if b == "main":
            rows_main += 1
        if row_boss(obj):
            rows_boss += 1
        cs = obj.get("candidates") or []
        cands += len(cs)
        for c in cs:
            _, truncated, scored = cand_flags(c if isinstance(c, dict) else {})
            if truncated == "stop":
                stop += 1
            elif truncated == "cap":
                cap += 1
            if not scored:
                unscored += 1
        w = obj.get("winner")
        if not isinstance(w, int) or not (0 <= w < len(cs)):
            bad_winner += 1
        full = winner_from_row(obj)
        three = winner_from_three_fields(obj)
        no_boss = winner_from_row(obj, force_normal=True)
        agree_full += int(full == w)
        agree_three += int(three == w)
        if b == "main":
            agree_main_full += int(full == w)
            agree_main_three += int(three == w)
        if no_boss != three:
            layers_decided += 1
        if full != no_boss:
            boss_decided += 1
        scored_cs = [c for c in cs if cand_flags(c if isinstance(c, dict) else {})[2]]
        if scored_cs and all(
            int((c or {}).get("leaks") or 0) == int((scored_cs[0] or {}).get("leaks") or 0)
            and max(0.0, float((c or {}).get("leaderDmg") or 0)) == max(0.0, float((scored_cs[0] or {}).get("leaderDmg") or 0))
            and float((c or {}).get("kills") or 0) == float((scored_cs[0] or {}).get("kills") or 0)
            for c in scored_cs
        ):
            tie3 += 1
        if isinstance(w, int) and 0 <= w < len(cs):
            complete, truncated, scored = cand_flags(cs[w])
            if not (scored and truncated is None):
                value_unknown += 1

    def pct(a: int, b: int) -> str:
        return f"{100.0 * a / b:.2f} %" if b else "n/a"

    print(f"supervised --verify-data: {path}")
    print("| quantity | value |")
    print("|---|---|")
    print(f"| rows | {rows} (R5+ {rows_main}, early {bands['early']}, boss rounds {rows_boss}) |")
    print(f"| candidates | {cands} ({cands / max(rows, 1):.2f} per row) |")
    print(f"| truncated | stop {stop} · cap {cap} · unranked {unscored} |")
    print(f"| rows whose three old fields tie completely | {tie3} ({pct(tie3, rows)}) |")
    print(f"| rows where layers alone change the pick | {layers_decided} ({pct(layers_decided, rows)}) |")
    print(f"| rows where the boss rule changes the pick | {boss_decided} ({pct(boss_decided, rows)}) |")
    print(f"| winner reproduction, full engine rule | {agree_full} / {rows} = {pct(agree_full, rows)} |")
    print(f"|   of which R5+ | {agree_main_full} / {rows_main} = {pct(agree_main_full, rows_main)} |")
    print(f"| winner reproduction, three fields only (pre-v2) | {agree_three} / {rows} = {pct(agree_three, rows)} |")
    print(f"|   of which R5+ | {agree_main_three} / {rows_main} = {pct(agree_main_three, rows_main)} |")
    print(f"| bad winner index | {bad_winner} |")
    print(f"| rows whose winner label is incomplete (value_target forced to 0) | {value_unknown} ({pct(value_unknown, rows)}) |")
    return {"rows": rows, "rowsMain": rows_main, "agreeFull": agree_full, "agreeThree": agree_three}


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="监督训练：JSONL → 排序 + 辅助回归")
    ap.add_argument("--self-test", action="store_true", help="CPU 上用合成数据自测")
    ap.add_argument("--self-test-matches", type=int, default=240)
    ap.add_argument("--data", default="", help="训练用 JSONL")
    ap.add_argument("--verify-data", default="", help="只体检一份 JSONL（winner 复现率 / 截断分布），不训练")
    ap.add_argument("--band", default="all", choices=["all", "main", "early"],
                    help="只训练某个回合段：main = R5+（默认用全部）")
    ap.add_argument("--aux-from", default="winner", choices=["winner", "mean", "best", "none"])
    ap.add_argument("--epochs", type=int, default=2)
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--val-frac", type=float, default=0.15)
    ap.add_argument("--preset", default="default", choices=sorted(PRESETS))
    ap.add_argument("--device", default="auto")
    ap.add_argument("--workers", type=int, default=0, help="多进程解析 JSONL 的进程数（0 = 单进程）")
    ap.add_argument("--loss", default="pairwise", choices=["pairwise", "listwise"])
    ap.add_argument("--max-batches", type=int, default=0, help="每 epoch 最多几步（调试用）")
    ap.add_argument("--log-every", type=int, default=50)
    args = ap.parse_args(argv)

    if args.self_test:
        self_test(n_matches=args.self_test_matches, device_name="cpu")
        return 0
    if args.verify_data:
        verify_data(args.verify_data, band=None if args.band == "all" else args.band)
        return 0
    if not args.data:
        ap.error("需要 --data / --verify-data / --self-test")
    ta = TrainArgs(data=args.data, epochs=args.epochs, batch_size=args.batch_size, lr=args.lr,
                   val_frac=args.val_frac, preset=args.preset, device=args.device,
                   workers=args.workers, loss_mode=args.loss, band=args.band,
                   aux_from=args.aux_from,
                   max_batches=args.max_batches, log_every=args.log_every)
    device = pick_device(args.device)
    model = build_model(ta.preset).to(device)
    print(model.describe())
    splitter = SeedSplitter(ta.val_frac)
    band = None if ta.band in ("", "all", None) else ta.band
    stats: dict[str, int] = {}
    print(f"[split] val_frac={ta.val_frac} band={ta.band} 按 matchSeed 哈希切分，train/val 样本数: ", end="")
    for which in ("train", "val"):
        cnt = sum(1 for _ in iter_samples(args.data, splitter, which, ta.max_records, ta.aux_from, band))
        print(f"{which}={cnt}", end=" ")
        stats[which] = cnt
    print()
    fit(model, ta, splitter, device)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
