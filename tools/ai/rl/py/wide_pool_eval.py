#!/usr/bin/env python3
"""wide_pool_eval.py — 宽池数据集 + 「网络筛 48 取 K」值不值。

回答的问题（任务书）：
    每轮备战真模拟一个候选约 130 ms，bot 现在模拟它自己造的那 ~6.9 个；把候选池撑到 48 个
    （bot 自己的 6.9 + 一次编辑邻居），用现成的静态特征 + 岭回归给 48 个候选打分，只真模拟模型挑的
    前 K 个 —— 在同一批 report 行上，这比「直接模拟生成器给的 6.9 个」更好吗？最优 K 是多少？

本文件同时负责**造数据**（`--plan` / `--run` / `--merge`）和**出表**（`--eval`）。造数据那三步跑的是
`tools/ai/rl/wide-pool.mjs` —— `mutate-bench.mjs` 机制的副本（同一个 Match 构造、同一个 `newBattle` hook、
同一套引擎合法性判定、同一份 RNG 播种、同样的 SAMPLE 抽法），只多写每个候选的 `units`，因为**评估筛选需要
候选布局**，而 `mutate-bench.mjs` 只写结果、不写布局，它又不允许被改（它是 `NOTES-candidate-ceiling.md` 的
数字来源）。`--tool mutate-bench.mjs` 可以切回原工具（那时模型拿不到布局，只能做管线自检）。

    python tools/ai/rl/py/wide_pool_eval.py --plan      # 选行 → out/wide-pool/plan.json
    python tools/ai/rl/py/wide_pool_eval.py --run       # 分批 12 个 node 进程跑 wide-pool.mjs --shard
    python tools/ai/rl/py/wide_pool_eval.py --merge     # part*.jsonl + teacher 的 state → wide-pool.jsonl
    python tools/ai/rl/py/wide_pool_eval.py --eval      # report 半上的全部指标表

为什么 `--plan` 自己选行、而不是用 `mutate-bench --every`：`mutate-bench` 只接受 R5–R13（R14 最终攻势的
候选走 `rb:` 前缀、`timeLimit: Infinity`、`faRehearsalTicks` 上限，它的 hook 看不见），并且把 `--data` 整个
读进内存。这里改成：从 `coop1-abyss-v2` 的一个 part 文件里**按 matchSeed 跨步选整场**（一场对局的成本
是固定的，只选它的部分行是浪费），把所有 R5–R13 的行都收进来（不按 k ≤ 7 截断：全量 R5+ 的平均候选数
正好 6.92，截断会让 B6 偏强），一行 `plan.json` 交给 shard 模式跑。

产物（`tools/ai/rl/out/wide-pool/`）：
    plan.json                  抽样计划（谁被选中、为什么）
    part<si>.jsonl             每个 shard 的原始行（一个备战一行：orig + sample 的真实结果与布局）
    logs/part<si>.log          每个 shard 的逐场进度
    wide-pool.jsonl            合并后的数据集（sp-teacher/2 的字段语义 + 池子标记，见 NOTES-wide-pool.md）
    wide-pool-manifest.json    配置、seed 区间、行数、候选数、体积、耗时、合法性/重复率/保真
    eval.json                  `--eval` 的全部指标（表就是它打印的）
"""

from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys
import time
from typing import Optional

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
RL = os.path.dirname(HERE)
ROOT = os.path.abspath(os.path.join(RL, "..", "..", ".."))

TEACHER_PART = os.path.join(RL, "out", "coop1-abyss-v2", "coop1-abyss-v2-part0-s1001-1525.jsonl")
MUTATE_BENCH = os.path.join(RL, "mutate-bench.mjs")
WIDE_TOOL = os.path.join(RL, "wide-pool.mjs")
OUTDIR = os.path.join(RL, "out", "wide-pool")
PLAN = os.path.join(OUTDIR, "plan.json")
POOL = os.path.join(OUTDIR, "wide-pool.jsonl")
MANIFEST = os.path.join(OUTDIR, "wide-pool-manifest.json")
EVAL_JSON = os.path.join(OUTDIR, "eval.json")

CONFIG = "coop1:ABYSS"
REHEARSAL = 6
BOT = "legacy"
ROUND_MIN = 5          # 与 SCHEMA.md 的 roundBand "main" 一致（round >= 5）
ROUND_LAST_NORMAL = 13  # R14 最终攻势不在本节口径内，见 docstring
POOL_SIZE = 48
#: 抽样：523 场里有 R5–R13 行的是 523 场；`(i mod 11) < 4` 取 4/11 ≈ 190 场（seed 均匀铺满 1001..1525）
MATCH_MOD = 11
MATCH_KEEP = 4
SHARD_COUNT = 48       # shard 数（不是进程数）：分批跑，崩一批只丢 1/shard_count
WAVE_PROCS = 12        # 同时跑的 node 进程数（无 CPU 亲和掩码）


def say(msg: str) -> None:
    print(msg, flush=True)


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


def round_band(rnd: int) -> str:
    """与 SCHEMA.md §2 同一口径：round <= 4 是 early，其余是 main。"""
    return "early" if rnd <= 4 else "main"


# ---------------------------------------------------------------------------
# --plan：选哪些行（整场选，R5–R13 全收）
# ---------------------------------------------------------------------------
def cmd_plan(args) -> int:
    part = args.data
    eligible: dict[int, list[dict]] = {}
    rounds_all: dict[int, int] = {}
    for obj in iter_jsonl(part):
        rnd = int(obj.get("round") or 0)
        rounds_all[rnd] = rounds_all.get(rnd, 0) + 1
        if not (ROUND_MIN <= rnd <= ROUND_LAST_NORMAL):
            continue
        k = len(obj.get("candidates") or [])
        if k < 2:
            continue
        eligible.setdefault(int(obj["matchSeed"]), []).append({
            "matchSeed": int(obj["matchSeed"]), "round": rnd, "seat": int(obj["seat"]), "k": k,
            # mutate-bench 用它做保真校验（原样重跑 bot 自己的候选，与记录比对）
            "recorded": [{"leaks": c["leaks"], "leaderDmg": c["leaderDmg"], "kills": c["kills"],
                          "complete": bool(c["complete"])} for c in obj["candidates"]],
        })
    seeds = sorted(eligible)
    chosen = [s for i, s in enumerate(seeds) if i % MATCH_MOD < MATCH_KEEP]
    rows = [r for s in chosen for r in eligible[s]]
    os.makedirs(OUTDIR, exist_ok=True)
    plan = {
        "dataFile": part, "configs": CONFIG, "rehearsal": REHEARSAL, "bot": BOT,
        "poolSize": POOL_SIZE, "greedyK": 0, "seed0": seeds[0],
        "selection": f"every match index with (i mod {MATCH_MOD}) < {MATCH_KEEP}; "
                     f"all R{ROUND_MIN}-R{ROUND_LAST_NORMAL} rows of each chosen match; no candidate-count cap",
        "matches": chosen, "rows": rows,
    }
    with open(PLAN, "w", encoding="utf-8") as fh:
        json.dump(plan, fh)
    ks = [r["k"] for r in rows]
    say(f"[plan] {part}")
    say(f"[plan] eligible matches {len(seeds)} · chosen {len(chosen)} · rows {len(rows)} · "
        f"mean k {sum(ks) / len(ks):.2f} (pool {POOL_SIZE} → {POOL_SIZE - sum(ks) / len(ks):.1f} mutants/row)")
    say(f"[plan] seed range {chosen[0]}..{chosen[-1]} · rounds {rounds_all}")
    say(f"[plan] → {PLAN}")
    return 0


# ---------------------------------------------------------------------------
# --run：分波次跑 mutate-bench 的 shard 模式（12 个独立 node 进程，无亲和掩码）
# ---------------------------------------------------------------------------
def cmd_run(args) -> int:
    plan = json.load(open(PLAN, encoding="utf-8"))
    n = args.shards
    tool = WIDE_TOOL if args.tool == "wide-pool.mjs" else MUTATE_BENCH
    if not os.path.exists(tool):
        raise SystemExit(f"[run] missing {tool}")
    logs = os.path.join(OUTDIR, "logs")
    os.makedirs(logs, exist_ok=True)
    say(f"[run] {len(plan['matches'])} matches / {len(plan['rows'])} rows · pool {plan['poolSize']} · "
        f"{n} shards · {args.procs} processes/wave · tool {os.path.basename(tool)}")
    started = time.perf_counter()
    waves = []
    for w0 in range(0, n, args.procs):
        ids = list(range(w0, min(n, w0 + args.procs)))
        t0 = time.perf_counter()
        procs = []
        for si in ids:
            log = open(os.path.join(logs, f"part{si}.log"), "w", encoding="utf-8")
            procs.append((si, log, subprocess.Popen([
                args.node, tool, "--shard", f"{si}/{n}", "--outdir", OUTDIR,
                "--pool", str(plan["poolSize"]), "--greedy", "0",
                "--configs", plan["configs"], "--rehearsal", str(plan["rehearsal"]), "--bot", plan["bot"],
            ], cwd=ROOT, stdout=log, stderr=subprocess.STDOUT)))
        bad = []
        for si, log, p in procs:
            code = p.wait()
            log.close()
            if code != 0:
                bad.append((si, code))
        dt = time.perf_counter() - t0
        waves.append({"shards": ids, "seconds": round(dt, 1), "failed": bad})
        say(f"[run] wave {len(waves)} shards {ids[0]}..{ids[-1]} · {dt:.0f} s"
            + (f" · FAILED {bad}" if bad else ""))
    wall = time.perf_counter() - started
    say(f"[run] done in {wall:.0f} s ({wall / 60:.1f} min)")
    with open(os.path.join(OUTDIR, "run.json"), "w", encoding="utf-8") as fh:
        json.dump({"shards": n, "procs": args.procs, "wallSeconds": round(wall, 1), "waves": waves}, fh, indent=1)
    return 0 if all(not w["failed"] for w in waves) else 1


# ---------------------------------------------------------------------------
# --merge：part*.jsonl + teacher 的 state → wide-pool.jsonl（一行一个备战，48 个候选全有真实结果）
# ---------------------------------------------------------------------------
def cmd_merge(args) -> int:
    plan = json.load(open(PLAN, encoding="utf-8"))
    want = {(r["matchSeed"], r["round"], r["seat"]) for r in plan["rows"]}
    # 保真校验用：teacher 记录的那条备战的候选结果（键与 plan.rows 相同）
    planrec = {(r["matchSeed"], r["round"], r["seat"]): r["recorded"] for r in plan["rows"]}
    # 只留被选中的行的 state（按 (seed, round, seat) 流式收，不整文件驻留）
    states: dict[tuple, dict] = {}
    for obj in iter_jsonl(args.data):
        key = (int(obj["matchSeed"]), int(obj["round"]), int(obj["seat"]))
        if key not in want:
            continue
        states[key] = {k: obj[k] for k in
                       ("state", "rule", "bossRound", "hiddenRound") if k in obj}
        if len(states) == len(want):
            break
    say(f"[merge] states {len(states)} / {len(want)} wanted")
    if len(states) < len(want):
        raise SystemExit(f"[merge] missing state for {len(want) - len(states)} rows: {args.data}")

    parts = []
    for si in range(args.shards):
        path = os.path.join(OUTDIR, f"part{si}.jsonl")
        if os.path.exists(path):
            parts.append(path)
    say(f"[merge] {len(parts)} part file(s)")

    rows: list[dict] = []
    errors: list[str] = []
    seen: set[tuple] = set()
    attempts = {"attempts": 0, "refused": 0, "duplicate": 0}
    fidelity = {"compared": 0, "agree": 0, "incompleteCompared": 0, "rerunGE": 0, "rerunLT": 0, "mismatches": []}
    refusal_by_type: dict[str, int] = {}
    attempt_by_type: dict[str, int] = {}
    for path in parts:
        for obj in iter_jsonl(path):
            if obj.get("error"):
                errors.append(obj["error"])
                continue
            key = (int(obj["matchSeed"]), int(obj["round"]), int(obj["seat"]))
            if key in seen:
                errors.append(f"duplicate row {key}")
                continue
            seen.add(key)
            st = states.get(key)
            if st is None:
                continue
            a = obj.get("attempts") or {}
            attempts["attempts"] += int(a.get("attempts") or 0)
            attempts["refused"] += int(a.get("refused") or 0)
            attempts["duplicate"] += int(a.get("duplicate") or 0)
            for t, v in (a.get("refusedByType") or {}).items():
                refusal_by_type[t] = refusal_by_type.get(t, 0) + int(v or 0)
            for t, v in (a.get("attemptsByType") or {}).items():
                attempt_by_type[t] = attempt_by_type.get(t, 0) + int(v or 0)
            orig = obj.get("orig") or []
            sample = obj.get("sample") or []
            if not orig:
                continue
            # 保真：把 bot 自己的候选原样重跑一遍，与 teacher 记录逐条比（模型看不到这个，它只是数据可信度）
            rec = planrec.get(key) or []
            for i in range(min(len(orig), len(rec))):
                if not rec[i].get("complete"):
                    fidelity["incompleteCompared"] += 1
                    if int(orig[i].get("leaks") or 0) >= int(rec[i].get("leaks") or 0):
                        fidelity["rerunGE"] += 1
                    else:
                        fidelity["rerunLT"] += 1
                    continue
                fidelity["compared"] += 1
                if int(orig[i].get("leaks") or 0) == int(rec[i].get("leaks") or 0):
                    fidelity["agree"] += 1
                elif len(fidelity["mismatches"]) < 10:
                    fidelity["mismatches"].append(
                        {"row": list(key), "index": i, "recorded": rec[i].get("leaks"), "rerun": orig[i].get("leaks")})
            cands = []
            for i, c in enumerate(orig):
                cands.append(cand_of(c, origin=True, index=i))
            for c in sample:
                cands.append(cand_of(c, origin=False))
            rows.append({
                "schema": "sp-teacher/2",
                "matchSeed": key[0], "round": key[1], "roundBand": round_band(key[1]),
                "seat": key[2], "rule": st.get("rule") or "normal",
                "bossRound": bool(st.get("bossRound")), "hiddenRound": bool(st.get("hiddenRound")),
                "state": st["state"],
                # 池子的前 kOrig 个候选就是 bot 自己造的那几个（引擎真实候选），其余是变异邻居
                "kOrig": len(orig), "nCand": len(cands), "poolPlan": POOL_SIZE,
                "source": {"tool": "tools/ai/rl/mutate-bench.mjs", "data": os.path.basename(args.data)},
                "candidates": cands,
            })
    rows.sort(key=lambda r: (r["matchSeed"], r["round"], r["seat"]))
    with open(POOL, "w", encoding="utf-8") as fh:
        for r in rows:
            fh.write(json.dumps(r, ensure_ascii=False, separators=(",", ":")) + "\n")
    size = os.path.getsize(POOL)
    n_cand = sum(r["nCand"] for r in rows)
    ks = [r["kOrig"] for r in rows]
    per_round: dict[str, int] = {}
    for r in rows:
        per_round[str(r["round"])] = per_round.get(str(r["round"]), 0) + 1
    cap = sum(1 for r in rows for c in r["candidates"] if c["truncated"] == "cap")
    ms = [c["ms"] for r in rows for c in r["candidates"] if isinstance(c.get("ms"), (int, float))]
    run = {}
    if os.path.exists(os.path.join(OUTDIR, "run.json")):
        run = json.load(open(os.path.join(OUTDIR, "run.json"), encoding="utf-8"))
    manifest = {
        "schema": "sp-wide-pool/1", "config": CONFIG, "rehearsal": REHEARSAL, "bot": BOT,
        "poolSize": POOL_SIZE, "generator": "tools/ai/rl/mutate-bench.mjs (--shard mode, unmodified)",
        "teacherData": os.path.basename(args.data),
        "selection": plan["selection"],
        "matches": len({r["matchSeed"] for r in rows}), "rows": len(rows),
        "rowsByRound": dict(sorted(per_round.items(), key=lambda kv: int(kv[0]))),
        "candidates": n_cand, "meanCandidatesPerRow": round(n_cand / max(1, len(rows)), 3),
        "meanOrigPerRow": round(sum(ks) / max(1, len(ks)), 3),
        "bytes": size, "truncatedCap": cap, "truncatedStop": 0,
        "attempts": attempts,
        "legalRatio": round(1 - attempts["refused"] / max(1, attempts["attempts"]), 4),
        "duplicateRatio": round(attempts["duplicate"] / max(1, attempts["attempts"]), 4),
        "refusedByType": refusal_by_type, "attemptsByType": attempt_by_type,
        "fidelity": {**fidelity,
                     "agreeRatio": round(fidelity["agree"] / max(1, fidelity["compared"]), 4)},
        "battleMsPerCandidate": round(float(np.mean(ms)), 1) if ms else None,
        "battleSecondsTotal": round(sum(ms) / 1000.0, 1) if ms else None,
        "wallSeconds": run.get("wallSeconds"), "waves": run.get("waves"),
        "errors": errors[:10], "errorCount": len(errors),
        "seedRange": [min(r["matchSeed"] for r in rows), max(r["matchSeed"] for r in rows)],
    }
    with open(MANIFEST, "w", encoding="utf-8") as fh:
        json.dump(manifest, fh, ensure_ascii=False, indent=1)
    say(f"| quantity | value |")
    say(f"|---|---|")
    say(f"| rows / matches | {manifest['rows']} / {manifest['matches']} |")
    say(f"| candidates | {n_cand} ({manifest['meanCandidatesPerRow']}/row, {manifest['meanOrigPerRow']} of them the bot's own) |")
    say(f"| bytes | {size} |")
    say(f"| legal mutations | {100 * manifest['legalRatio']:.2f} % of {attempts['attempts']} draws |")
    say(f"| duplicate draws | {100 * manifest['duplicateRatio']:.2f} % |")
    say(f"| cap-truncated candidates | {cap} ({100 * cap / max(1, n_cand):.2f} %) |")
    say(f"| battle ms/candidate | {manifest['battleMsPerCandidate']} (single process, {manifest['battleSecondsTotal']} s total) |")
    say(f"| wall | {manifest['wallSeconds']} s |")
    say(f"| → | {POOL} · {MANIFEST} |")
    return 0


#: `server/sim/dir.js` 的 `DIRS` 顺序 = SCHEMA.md §3 的 dir 数字编码（0 UP / 1 RIGHT / 2 DOWN / 3 LEFT）
DIR_INDEX = {"UP": 0, "RIGHT": 1, "DOWN": 2, "LEFT": 3}


def norm_units(units) -> list:
    """候选布局 → SCHEMA.md §3 的 `[uid, row, col, dir]`（dir 归一化成数字下标）。"""
    out = []
    for u in units or []:
        if not (isinstance(u, (list, tuple)) and len(u) >= 4):
            continue
        d = u[3]
        if isinstance(d, str):
            d = DIR_INDEX.get(d.upper(), DIR_INDEX["RIGHT"])
        out.append([int(u[0]), int(u[1]), int(u[2]), int(d) & 3])
    return out


def cand_of(c: dict, origin: bool, index: Optional[int] = None) -> dict:
    """mutate-bench 的一个候选结果 → sp-teacher/2 的候选字段（layers 与 layerGains 保持可互验）。"""
    gain = float(c.get("gain") or 0.0)
    complete = bool(c.get("complete"))
    out = {
        "units": norm_units(c.get("units")),     # [[uid, row, col, dir], ...]，SCHEMA.md §3 的编码
        "leaks": int(c.get("leaks") or 0),
        "leaderDmg": float(c.get("leaderDmg") or 0.0),
        "kills": int(c.get("kills") or 0),
        "layerGains": ({"_total": gain} if gain else {}),
        "layers": gain,
        "complete": complete,
        "truncated": None if complete else "cap",
        "scored": True,
        "origin": origin,
        "type": "bot" if origin else str(c.get("type") or "?"),
    }
    if isinstance(c.get("ms"), (int, float)):
        out["ms"] = round(float(c["ms"]), 1)
    if isinstance(c.get("ticks"), (int, float)):
        out["ticks"] = int(c["ticks"])
    if origin and index is not None:
        out["origIndex"] = index
    return out


# ---------------------------------------------------------------------------
# --eval：report 半上的筛选效果（唯一判据）
# ---------------------------------------------------------------------------
#: 任务书给的成本前提：一次真模拟 130 ms，打分 48 个候选 8.5 ms，B6 的成本 = 6.92 × 130 ms
COST_BATTLE_MS = 130.0
COST_SCREEN_MS = 8.5
#: 曲线上的 K：1/2/4/5/8/16 是任务书要求的点，6/7 是等预算（K ≈ 6.9）附近的两个点
K_GRID = (1, 2, 4, 5, 6, 7, 8, 16)
#: 报告用的 roundBand 分区（R14 最终攻势不在这套机制里，见 docstring）
BANDS = (("R5-R9", 5, 9), ("R10-R13", 10, 13))


def _splitmix64(x: int) -> int:
    """与 ``supervised.splitmix64`` / ``tabular_probe.splitmix64`` 逐位相同（只为分 select 片）。"""
    M = (1 << 64) - 1
    z = (x + 0x9E3779B97F4A7C15) & M
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & M
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & M
    return z ^ (z >> 31)


def _boot(deltas: np.ndarray, n: int = 4000, seed: int = 0x5EED) -> Optional[list]:
    """逐行配对差值的 bootstrap 95 % 区间（与 NOTES-* 系列同一做法）。"""
    if deltas.size < 2:
        return None
    rng = np.random.default_rng(seed)
    idx = rng.integers(0, deltas.size, size=(n, deltas.size))
    means = deltas[idx].mean(axis=1)
    means.sort()
    return [round(float(means[int(0.025 * n)]), 4), round(float(means[int(0.975 * n)]), 4)]


def _kendall_tau_b(x: np.ndarray, y: np.ndarray) -> float:
    """行内一致性（只用于诊断；与 tabular_probe 的实现等价，向量化）。"""
    n = x.size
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
    den = float(np.sqrt((conc + disc + tx) * (conc + disc + ty)))
    return float("nan") if den == 0 else (conc - disc) / den


def cmd_eval(args) -> int:
    import tabular_probe as tp  # 只 import，不改它（numpy-only 的特征 + 岭回归）

    if not os.path.exists(POOL):
        raise SystemExit(f"[eval] missing {POOL}: run --plan / --run / --merge first")
    manifest = json.load(open(MANIFEST, encoding="utf-8")) if os.path.exists(MANIFEST) else {}

    # ---- 1. 特征：复用 tabular_probe 的 build_dataset（只用 state + 候选 units + 静态表） ----
    st = tp.Static()
    t0 = time.perf_counter()
    ds = tp.build_dataset(st, POOL, verbose=True)
    feat_seconds = time.perf_counter() - t0
    X = ds["X"]
    leaks = ds["leaks"].astype(np.float64)
    complete = ds["complete"]
    cap = ds["cap"]
    row_of = ds["row_of"].astype(np.int64)
    meta = ds["row_meta"]
    off = tp.row_offsets(ds)
    gcols = tp.group_columns(ds["sizes"])
    n_rows = len(meta)

    # ---- 2. 行/候选的旁路信息（与 build_dataset 完全同一过滤与顺序） ----
    seeds = meta[:, 0].astype(np.int64)
    rounds = meta[:, 1].astype(np.int64)
    k_orig = np.zeros(n_rows, dtype=np.int64)
    n_cand = meta[:, 3].astype(np.int64)
    is_orig = np.zeros(X.shape[0], dtype=bool)
    cand_type: list[str] = []
    i = 0
    for j, obj in enumerate(iter_jsonl(POOL)):
        cands = obj.get("candidates") or []
        if int(obj.get("round") or 0) <= 4 or len(cands) < 2:
            continue
        if j >= 1e9:  # pragma: no cover
            break
        k_orig[i] = int(obj.get("kOrig") or 0)
        for t, c in enumerate(cands):
            is_orig[int(off[i]) + t] = bool(c.get("origin"))
            cand_type.append(str(c.get("type") or "?"))
        i += 1
    if i != n_rows:
        raise SystemExit(f"[eval] row count mismatch: file {i} vs features {n_rows}")
    cand_type = np.asarray(cand_type, dtype=object)
    if cand_type.size != X.shape[0]:
        raise SystemExit(f"[eval] candidate count mismatch: {cand_type.size} vs {X.shape[0]}")
    say(f"[eval] {n_rows} rows · {X.shape[0]} candidates · D={X.shape[1]} · "
        f"{feat_seconds:.1f} s features ({1000 * feat_seconds / n_rows:.2f} ms/row)")

    # ---- 3. 切分：按 matchSeed 分两半（小的一半 train / 大的一半 report），report 只在最后被读 ----
    uniq = np.unique(seeds)
    cut = int(uniq[len(uniq) // 2])
    tr_rows = np.nonzero(seeds < cut)[0]
    rp_rows = np.nonzero(seeds >= cut)[0]
    # train 内部再按 seed 哈希分 fit / select（alpha 与模型族只在这里选，report 不参与）
    tr_fit = tr_rows[np.asarray([(_splitmix64(int(seeds[r])) >> 63) & 1 for r in tr_rows]) == 0]
    tr_sel = tr_rows[np.asarray([(_splitmix64(int(seeds[r])) >> 63) & 1 for r in tr_rows]) == 1]
    say(f"[split] train rows={len(tr_rows)} (fit {len(tr_fit)} / select {len(tr_sel)}) · "
        f"report rows={len(rp_rows)} · matchSeed cut {cut} (train < {cut})")

    rows_of = lambda rs: np.isin(row_of, rs)          # noqa: E731  候选掩码
    cols_primary = np.concatenate([np.arange(gcols[g][0], gcols[g][1])
                                  for g in ("row", "agg", "cell", "cov", "rel")])

    # ---- 4. 目标与权重（SCHEMA.md §5：stop 是下界，cap 引擎确实排过序，给一半权重） ----
    w = np.where(complete, 1.0, np.where(cap, 0.5, 0.0)).astype(np.float64)
    ymu = float(leaks[complete & rows_of(tr_rows)].mean())
    ysd = float(leaks[complete & rows_of(tr_rows)].std()) or 1.0
    y_rel = np.zeros_like(leaks)
    for r in range(n_rows):
        a, b = off[r], off[r + 1]
        y_rel[a:b] = leaks[a:b] - float(leaks[a:b].mean())

    def accumulate(rows: np.ndarray) -> dict:
        m = rows_of(rows)
        return tp.accumulate_normal(X[m], (leaks[m] - ymu) / ysd, y_rel[m] / ysd, [w[m]])

    def predict(nrm: dict, wv: np.ndarray, rows: np.ndarray) -> np.ndarray:
        m = rows_of(rows)
        out = np.full(X.shape[0], np.nan, dtype=np.float32)
        out[m] = tp.apply_ridge(nrm, wv, X[m], cols_primary)
        return out

    alphas = [1.0, 3.0, 10.0, 30.0, 100.0, 300.0, 1000.0, 3000.0, 30000.0]

    def topk_regret(pred: np.ndarray, rows: np.ndarray, k: int = 1) -> float:
        """select 片上的 top-k 遗憾（模型挑的 k 个里最小的真实漏怪 − 该行真实最小漏怪）。"""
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

    # 选模型族（绝对目标 / 行内中心化目标）与 alpha：只看 train-select 的 top-1 遗憾
    nrm_fit = accumulate(tr_fit)
    candidates = []
    for target in ("abs", "rel"):
        for a in alphas:
            wv = tp.solve_ridge(nrm_fit, cols_primary, a, target=target)
            pred = predict(nrm_fit, wv, tr_sel)
            candidates.append({"target": target, "alpha": a,
                               "selectTop1Regret": round(topk_regret(pred, tr_sel), 4),
                               "selectTop5Regret": round(topk_regret(pred, tr_sel, 5), 4)})
    best = min(candidates, key=lambda c: (c["selectTop1Regret"], c["selectTop5Regret"]))
    say("[ridge] model family/alpha chosen on train-select: "
        f"{best['target']} alpha={best['alpha']:g} (top1 regret {best['selectTop1Regret']:.3f})")
    nrm = accumulate(tr_rows)
    wv = tp.solve_ridge(nrm, cols_primary, best["alpha"], target=best["target"])
    pred = predict(nrm, wv, np.arange(n_rows))
    finite = np.isfinite(pred)
    if not bool(finite.all()):
        say(f"[ridge] WARNING {int((~finite).sum())} candidates without a score; they rank last")
        pred = np.where(finite, pred, np.inf)

    # ---- 5. report 半：B6 / 模型 top-K / 随机 top-K / 前缀 best-of-K ----
    rng = np.random.default_rng(20261207)
    names = [f"K{k}" for k in K_GRID]
    acc = {n: {"net": [], "rand": [], "prefix": []} for n in names}
    b6, head, tau = [], [], []
    oracle_pool: list[float] = []
    top1_hit, top1_is_orig = [], []
    orig_share = {n: [] for n in names}
    top1_type: dict[str, int] = {}
    best_type: dict[str, int] = {}
    true_best_rank: list[int] = []  # 与 pick_rank 同源（保留名字以免动到无关代码）
    pick_rank: list[int] = []
    delta_n_orig: list[float] = []
    for r in rp_rows:
        a, b = int(off[r]), int(off[r + 1])
        m = b - a
        lk = leaks[a:b]
        og = is_orig[a:b]
        if m < max(K_GRID) or og.sum() < 2:
            continue
        # B6 = 引擎跑它自己那 k 个候选拿到的最小漏怪（同一行的 originals）
        b6v = float(lk[og].min())
        b6.append(b6v)
        head.append(1 if b6v > 0 else 0)
        oracle_pool.append(float(np.min(lk)))
        p = pred[a:b]
        order = np.argsort(p, kind="stable")
        true_sorted = np.sort(lk)
        for n, k in zip(names, K_GRID):
            sel = order[:k]
            acc[n]["net"].append(float(lk[sel].min()))
            # 无筛选的前缀 best-of-K：池子按 [bot 的候选..., 变异候选...] 原序，取前 K 个的最小漏怪
            acc[n]["prefix"].append(float(lk[:k].min()))
            rs = rng.choice(m, size=k, replace=False)
            acc[n]["rand"].append(float(lk[rs].min()))
            orig_share[n].append(float(og[sel].mean()))
        tau.append(_kendall_tau_b(np.asarray(p, dtype=np.float64), lk))
        top1_hit.append(1 if float(lk[int(order[0])]) <= float(true_sorted[0]) + 1e-9 else 0)
        top1_is_orig.append(1 if og[int(order[0])] else 0)
        t1 = str(cand_type[a + int(order[0])])
        top1_type[t1] = top1_type.get(t1, 0) + 1
        tb = str(cand_type[a + int(np.argmin(lk))])
        best_type[tb] = best_type.get(tb, 0) + 1
        # 只在 bot 自己的候选里挑（= tabular_probe 的 ΔN 口径，用来跟已发表的 +0.879 对齐）
        po = np.where(og, p, np.inf)
        delta_n_orig.append(float(lk[int(np.argmin(po))] - b6v))
        # 模型 top-1 的「严格比它更好的候选个数 + 1」——并列最优算 1，比 argmin 名次好解释
        chosen = int(order[0])
        pick_rank.append(1 + int((lk < lk[chosen]).sum()))
    b6 = np.asarray(b6)
    head = np.asarray(head, dtype=bool)
    n_rep = b6.size
    say(f"[report] {n_rep} rows evaluated ({int(head.sum())} with headroom, i.e. B6 > 0)")
    mean = lambda v: float(np.mean(v)) if len(v) else float("nan")  # noqa: E731

    # 打分成本（实测）：纯线性打分，48 个候选一次
    t0 = time.perf_counter()
    for _ in range(200):
        _ = tp.apply_ridge(nrm, wv, X[int(off[int(rp_rows[0])]):int(off[int(rp_rows[0]) + 1])], cols_primary)
    cost_pred_ms = (time.perf_counter() - t0) / 200 * 1000

    table = {}
    orc_pool = np.asarray(oracle_pool)
    room = (b6 - orc_pool) > 0   # 还有空间的行（B6 严格高于完美筛选 = 整池最小）
    for n, k in zip(names, K_GRID):
        net = np.asarray(acc[n]["net"])
        pre = np.asarray(acc[n]["prefix"])
        rnd = np.asarray(acc[n]["rand"])
        table[str(k)] = {
            "rows": int(net.size),
            "net": round(mean(net), 4), "random": round(mean(rnd), 4), "prefix": round(mean(pre), 4),
            "deltaNet": round(mean(net - b6), 4), "ci95Net": _boot(net - b6),
            "deltaRandom": round(mean(rnd - b6), 4), "deltaPrefix": round(mean(pre - b6), 4),
            "netBetter": int((net < b6).sum()), "netEqual": int((net == b6).sum()), "netWorse": int((net > b6).sum()),
            "prefixBetter": int((pre < b6).sum()), "prefixWorse": int((pre > b6).sum()),
            "netHeadroom": round(mean(net[head] - b6[head]), 4) if head.any() else None,
            "lossVsOracle": round(mean(net - pre), 4),
            "originShareInTopK": round(mean(np.asarray(orig_share[n])), 4),
            # 筛选把「B6 → 完美筛选（整池最小）」这段空间吃掉了多少（只看还有空间的行）
            "gapClosedFrac": round(mean((b6[room] - net[room]) / (b6[room] - orc_pool[room])), 4) if room.any() else None,
            # 模型 top-K 直接摸到该行池子最优（并列算摸到）的行数占比
            "reachesMinRate": round(mean(net <= orc_pool + 1e-9), 4),
        }
    b6_mean = round(mean(b6), 4)
    b6_head = round(mean(b6[head]), 4) if head.any() else None

    # 按 roundBand 拆
    band_tables = {}
    for label, lo, hi in BANDS:
        sel_rows = [r for r in rp_rows if lo <= int(rounds[r]) <= hi]
        # 逐行重算（每行的随机 K 抽样与主表不同，行数也不同，必须独立算）
        vals = {n: {"net": [], "prefix": [], "rand": []} for n in names}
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
            for n, k in zip(names, K_GRID):
                vals[n]["net"].append(float(lk[order[:k]].min()))
                vals[n]["prefix"].append(float(lk[:k].min()))
                vals[n]["rand"].append(float(lk[rng.choice(m, size=k, replace=False)].min()))
        bb = np.asarray(bb)
        if not bb.size:
            band_tables[label] = None
            continue
        sub = {"rows": int(bb.size), "b6": round(mean(bb), 4), "perfect": round(mean(np.asarray(orc)), 4),
               "roomRows": int((bb > np.asarray(orc)).sum())}
        for n, k in zip(names, K_GRID):
            net = np.asarray(vals[n]["net"])
            pre = np.asarray(vals[n]["prefix"])
            sub[str(k)] = {"net": round(mean(net), 4), "prefix": round(mean(pre), 4),
                           "random": round(mean(np.asarray(vals[n]["rand"])), 4),
                           "netBetter": int((net < bb).sum()), "netWorse": int((net > bb).sum())}
        band_tables[label] = sub

    # 行内排序质量与「模型 vs 原始候选」的对照
    tau_arr = np.asarray(tau, dtype=np.float64)
    diag = {
        "reportRows": int(n_rep),
        "rowsWithHeadroom": int(head.sum()),
        "b6": b6_mean, "b6Headroom": b6_head,
        "kendallTauMean": round(float(np.nanmean(tau_arr)), 4) if np.isfinite(tau_arr).any() else None,
        "kendallTauRows": int(np.isfinite(tau_arr).sum()),
        "top1TrueBestRate": round(mean(np.asarray(top1_hit)), 4),
        "top1IsOriginShare": round(mean(np.asarray(top1_is_orig)), 4),
        "muLeaksOrigin": round(float(leaks[rows_of(rp_rows) & is_orig].mean()), 3),
        "muLeaksMutant": round(float(leaks[rows_of(rp_rows) & ~is_orig].mean()), 3),
        "scoreCostMsPerRow": round(cost_pred_ms, 3),
        "featureCostMsPerRow": round(1000 * feat_seconds / n_rows, 3),
        "deltaN": round(table["1"]["net"] - b6_mean, 4),
        "deltaNOriginals": round(mean(np.asarray(delta_n_orig)), 4),
        "poolMeanLeaks": round(float(leaks[rows_of(rp_rows)].mean()), 3),
        "perfectScreener": round(mean(orc_pool), 4),
        "rowsWithRoom": int(room.sum()),
        "pickRankMedian": int(np.median(pick_rank)) if pick_rank else None,
        "pickRankMean": round(float(np.mean(pick_rank)), 2) if pick_rank else None,
        "pickIsMinRate": round(mean(np.asarray(top1_hit)), 4),
        "top1TypeVsTrueBestType": {"modelTop1": dict(sorted(top1_type.items(), key=lambda kv: -kv[1])),
                                   "trueBest": dict(sorted(best_type.items(), key=lambda kv: -kv[1]))},
    }

    # ---- 6. 对照筛选器：只用 teacher 的「bot 自己的 6.9 个候选」训练（同一个 train 半）
    #      问题：会不会是「在宽池上训练反而把模型教坏了」？这里在同一批 train-select 行上比两条曲线。
    #      只碰 train 半的行，report 半仍然是干净的。
    def select_curve(pred_full: np.ndarray, rows: np.ndarray, ks=K_GRID) -> dict:
        out = {}
        for k in ks:
            vals = []
            for r in rows:
                a, b = int(off[r]), int(off[r + 1])
                p = pred_full[a:b]
                if b - a < k or not np.isfinite(p).any():
                    continue
                vals.append(float(leaks[a:b][np.argsort(p, kind="stable")[:k]].min()))
            out[str(k)] = round(mean(vals), 4)
        return out

    wv_fit = tp.solve_ridge(nrm_fit, cols_primary, best["alpha"], target=best["target"])
    pred_wide_fit = predict(nrm_fit, wv_fit, tr_sel)   # 只用 fit 片拟合，避免 select 片自证
    teacher = {"available": False, "note": "torch 没装：train_ranker_v2 用不了；这里比的是同一套 tabular 特征"}
    if args.teacher_baseline:
        dts = tp.build_dataset(st, args.teacher_data, verbose=True)
        mt = dts["row_meta"]
        offT = tp.row_offsets(dts)
        roT = dts["row_of"].astype(np.int64)
        lkT = dts["leaks"].astype(np.float64)
        keep = (mt[:, 0] < cut) & (mt[:, 1] >= ROUND_MIN) & (mt[:, 1] <= ROUND_LAST_NORMAL) & (mt[:, 2] == 0)
        trows = np.nonzero(keep)[0]
        mT = np.isin(roT, trows)
        wT = np.where(dts["complete"], 1.0, np.where(dts["cap"], 0.5, 0.0)).astype(np.float64)
        yrelT = np.zeros_like(lkT)
        for r in range(len(mt)):
            a, b = offT[r], offT[r + 1]
            yrelT[a:b] = lkT[a:b] - float(lkT[a:b].mean())
        okT = mT & dts["complete"]
        ymuT = float(lkT[okT].mean())
        ysdT = float(lkT[okT].std()) or 1.0
        nrmT = tp.accumulate_normal(dts["X"][mT], (lkT[mT] - ymuT) / ysdT, yrelT[mT] / ysdT, [wT[mT]])
        msel = np.isin(row_of, tr_sel)
        bestT, sweepT = None, []
        for target in ("abs", "rel"):
            for a in alphas:
                wvT = tp.solve_ridge(nrmT, cols_primary, a, target=target)
                outT = np.full(X.shape[0], np.nan, dtype=np.float32)
                outT[msel] = tp.apply_ridge(nrmT, wvT, X[msel], cols_primary)
                r1 = topk_regret(outT, tr_sel)
                r5 = topk_regret(outT, tr_sel, 5)
                sweepT.append({"target": target, "alpha": a, "selectTop1Regret": round(r1, 4),
                               "selectTop5Regret": round(r5, 4)})
                if bestT is None or (r1, r5) < (bestT["selectTop1Regret"], bestT["selectTop5Regret"]):
                    bestT = sweepT[-1]
        wvT = tp.solve_ridge(nrmT, cols_primary, bestT["alpha"], target=bestT["target"])
        outT = np.full(X.shape[0], np.nan, dtype=np.float32)
        outT[msel] = tp.apply_ridge(nrmT, wvT, X[msel], cols_primary)
        teacher = {
            "available": True,
            "trainRows": int(trows.size),
            "trainCandidates": int(mT.sum()),
            "fit": "ridge, target=%s, alpha=%g" % (bestT["target"], bestT["alpha"]),
            "sweep": sweepT,
            "selectCurveWideTrained": select_curve(pred_wide_fit, tr_sel),
            "selectCurveTeacherTrained": select_curve(outT, tr_sel),
            "rows": int(tr_sel.size),
        }
        say("[teacher-baseline] 只用 teacher 的 R5–R13 train 半训练，在宽池的 train-select 行上：")
        say("| K | 宽池训练的模型 | teacher 训练的模型 |")
        say("|---|---|---|")
        for k in K_GRID:
            say(f"| {k} | {teacher['selectCurveWideTrained'][str(k)]} | {teacher['selectCurveTeacherTrained'][str(k)]} |")

    # 等预算：B6 = 6.92 次模拟；筛 48 = 8.5 ms + K 次模拟
    b6_sims = float(np.mean(k_orig[rp_rows]))
    k_eq = (b6_sims * COST_BATTLE_MS - COST_SCREEN_MS) / COST_BATTLE_MS
    budget = {
        "b6Sims": round(b6_sims, 3),
        "b6Ms": round(b6_sims * COST_BATTLE_MS, 1),
        "screenMs": COST_SCREEN_MS, "battleMs": COST_BATTLE_MS,
        "kAtEqualBudget": round(k_eq, 3),
        "perK": {str(k): round(COST_SCREEN_MS + k * COST_BATTLE_MS, 1) for k in sorted(set(K_GRID) | {6, 7})},
        "measuredBattleMs": manifest.get("battleMsPerCandidate"),
        "measuredScoreMsPerRow": diag["scoreCostMsPerRow"],
        "measuredFeatureMsPerRow": diag["featureCostMsPerRow"],
    }

    out = {"dataset": {**{k: manifest.get(k) for k in
                         ("rows", "matches", "candidates", "meanCandidatesPerRow", "meanOrigPerRow",
                          "poolSize", "legalRatio", "duplicateRatio", "truncatedCap", "wallSeconds",
                          "battleMsPerCandidate", "battleSecondsTotal", "bytes", "seedRange")},
                       "fidelityCompared": (manifest.get("fidelity") or {}).get("compared"),
                       "fidelityAgree": (manifest.get("fidelity") or {}).get("agree"),
                       "fidelityIncomplete": (manifest.get("fidelity") or {}).get("incompleteCompared")},
           "model": {"features": "tabular_probe.build_features (row+agg+cell+cov+rel)",
                     "fit": "ridge, target=%s, alpha=%g" % (best["target"], best["alpha"]),
                     "selectionCriterion": "train-select top-1 regret (report never used)",
                     "sweep": candidates,
                     "teacherBaseline": teacher},
           "split": {"cut": cut, "trainRows": int(tr_rows.size), "fitRows": int(tr_fit.size),
                     "selectRows": int(tr_sel.size), "reportRows": int(rp_rows.size)},
           "report": {"b6": b6_mean, "table": table, "bands": band_tables, "diag": diag, "budget": budget}}
    with open(EVAL_JSON, "w", encoding="utf-8") as fh:
        json.dump(out, fh, ensure_ascii=False, indent=1)

    report_tables(out)
    return 0


def report_tables(out: dict) -> None:
    f = lambda x, d=3: ("n/a" if x is None else f"{x:.{d}f}")  # noqa: E731
    d = out["dataset"]
    say("")
    say("## 数据集")
    say("| quantity | value |")
    say("|---|---|")
    say(f"| rows / matches | {d['rows']} / {d['matches']} |")
    say(f"| candidates / row | {d['candidates']} / {d['meanCandidatesPerRow']} (bot's own {d['meanOrigPerRow']}) |")
    say(f"| pool size | {d['poolSize']} |")
    say(f"| legal mutations | {100 * (d['legalRatio'] or 0):.2f} % · duplicate draws {100 * (d['duplicateRatio'] or 0):.2f} % |")
    say(f"| cap-truncated candidates | {d['truncatedCap']} |")
    say(f"| fidelity（bot 自己的候选重跑 vs 记录） | {d.get('fidelityAgree')}/{d.get('fidelityCompared')} |")
    say(f"| wall | {d['wallSeconds']} s |")
    say(f"| battle ms/candidate (single process) | {d['battleMsPerCandidate']} |")
    r = out["report"]
    say("")
    say("## report 半：B6 vs 模型筛 top-K（唯一判据）")
    say(f"B6 = {f(r['b6'])} 漏怪（{out['split']['reportRows']} 行，"
        f"{r['diag']['rowsWithHeadroom']} 行 B6 > 0）。完美筛选器（整池最小）= {f(r['diag']['perfectScreener'])}。")
    say("| K | 模型 top-K | Δ vs B6 | CI95 Δ | better/equal/worse | 随机 K | Δ 随机 | 前缀 best-of-K | Δ 前缀 | 模型−随机 | top-K 原始占比 | 吃掉的空间 |")
    say("|---|---|---|---|---|---|---|---|---|---|---|---|")
    for k in K_GRID:
        t = r["table"][str(k)]
        ci = t["ci95Net"] or [None, None]
        say(f"| {k} | {f(t['net'])} | {f(t['deltaNet'])} | [{f(ci[0])}, {f(ci[1])}] | "
            f"{t['netBetter']}/{t['netEqual']}/{t['netWorse']} | {f(t['random'])} | {f(t['deltaRandom'])} | "
            f"{f(t['prefix'])} | {f(t['deltaPrefix'])} | {f(t['lossVsOracle'])} | "
            f"{100 * t['originShareInTopK']:.0f} % | {f(t['gapClosedFrac'])} |")
    say("")
    say("## 等预算（B6 = k × 130 ms；筛 48 = 8.5 ms + K × 130 ms）")
    b = r["budget"]
    say(f"- B6: {b['b6Sims']} 次模拟 = {b['b6Ms']} ms · 等预算的 K ≈ **{b['kAtEqualBudget']}**"
        f"（K=6 → {b['perK']['6']} ms，K=7 → {b['perK']['7']} ms，K=8 → {b['perK']['8']} ms）")
    say(f"- 实测：打分 {b['measuredScoreMsPerRow']} ms/行 · 特征 {b['measuredFeatureMsPerRow']} ms/行 · "
        f"一次真模拟 {b['measuredBattleMs']} ms")
    say("")
    say("## 按 roundBand 拆")
    say("| 区间 | 行 | B6 | 完美筛选 | " + " | ".join(f"K={k} 模型/前缀" for k in K_GRID) + " |")
    say("|---|---|---|---|" + "---|" * len(K_GRID))
    for label, _lo, _hi in BANDS:
        s = r["bands"].get(label)
        if not s:
            say(f"| {label} | 0 | n/a | n/a | " + " | ".join("n/a" for _ in K_GRID) + " |")
            continue
        cells = [f"{f(s[str(k)]['net'])}/{f(s[str(k)]['prefix'])}" for k in K_GRID]
        say(f"| {label} | {s['rows']} | {f(s['b6'])} | {f(s['perfect'])} | " + " | ".join(cells) + " |")
    dg = r["diag"]
    say("")
    say("## 排序质量与误差来源")
    say("| quantity | value |")
    say("|---|---|")
    say(f"| Kendall τ（行内，模型 vs 真实漏怪） | {f(dg['kendallTauMean'])}（{dg['kendallTauRows']} 行） |")
    say(f"| top-1 命中真实最优 | {100 * dg['top1TrueBestRate']:.1f} % |")
    say(f"| top-1 是 bot 自己的候选 | {100 * dg['top1IsOriginShare']:.1f} % |")
    say(f"| 模型 top-1 的相对名次（严格更少的候选数 + 1；中位/均值） | "
        f"{dg['pickRankMedian']} / {f(dg['pickRankMean'], 2)} |")
    say(f"| 模型 top-K 摸到池子最优（并列算摸到） | "
        + " · ".join(f"K{k}={100 * r['table'][str(k)]['reachesMinRate']:.0f} %" for k in K_GRID) + " |")
    say(f"| ΔN（模型 top-1 − B6） | {f(dg['deltaN'])} |")
    say(f"| ΔN（只在 bot 自己的候选里挑，tabular_probe 口径） | {f(dg['deltaNOriginals'])} |")
    say(f"| 平均漏怪：原始候选 / 变异候选 / 全池 | {f(dg['muLeaksOrigin'])} / {f(dg['muLeaksMutant'])} / {f(dg['poolMeanLeaks'])} |")
    say(f"| 完美筛选器（best-of-{d['poolSize']}） | {f(dg['perfectScreener'])} |")
    say(f"| 有下降空间的行（B6 > 完美筛选） | {dg['rowsWithRoom']} |")
    say(f"| top-1 的变异类型（模型 / 真实最优） | {dg['top1TypeVsTrueBestType']['modelTop1']} / {dg['top1TypeVsTrueBestType']['trueBest']} |")


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--plan", action="store_true")
    ap.add_argument("--run", action="store_true")
    ap.add_argument("--merge", action="store_true")
    ap.add_argument("--eval", action="store_true")
    ap.add_argument("--data", default=TEACHER_PART)
    ap.add_argument("--teacher-data", default=TEACHER_PART,
                    help="对照筛选器的训练数据（default: 同一个 teacher 分片）")
    ap.add_argument("--teacher-baseline", action="store_true", default=True)
    ap.add_argument("--no-teacher-baseline", dest="teacher_baseline", action="store_false")
    ap.add_argument("--shards", type=int, default=SHARD_COUNT)
    ap.add_argument("--procs", type=int, default=WAVE_PROCS)
    ap.add_argument("--node", default="node")
    ap.add_argument("--tool", default="wide-pool.mjs", choices=("wide-pool.mjs", "mutate-bench.mjs"),
                    help="wide-pool.mjs = mutate-bench 的机制 + 候选布局（评估需要布局）；"
                         "mutate-bench.mjs = 原样复用（不写布局，算不出布局特征）")
    args = ap.parse_args(argv)
    if args.plan:
        return cmd_plan(args)
    if args.run:
        return cmd_run(args)
    if args.merge:
        return cmd_merge(args)
    if args.eval:
        return cmd_eval(args)
    ap.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
