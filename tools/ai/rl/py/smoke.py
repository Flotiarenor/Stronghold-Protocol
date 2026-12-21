"""合成数据全链路冒烟：造 JSONL → 训练 → 验证 → 导出，并打印实测吞吐与显存。

真数据还不存在，所以这里自己造一份**形状与标签规格一致**的 JSONL（不是随机张量，
而是走真正的 ``supervised.build_sample`` / collate 路径），跑通整条链路：

    smoke.py → synth.jsonl → supervised.iter_samples → batch_iter → CandidatePolicyNet
             → 排序+辅助损失 → 验证 → export.py 三格式导出

合成数据的行形状与 `tools/ai/rl/SCHEMA.md`（`sp-teacher/2`）一致，`winner` 用
`supervised.winner_from_row` 按引擎排序链算出来，所以排序很容易学到 ~0.9 的 pair 准确率 ——
**这个准确率没有科学意义**，它的作用是证明「梯度能走通、refs 索引没错位、验证集确实
来自不同 matchSeed、三种截断状态都能进损失」。真正要读的数字是 samples/s、每 epoch 耗时、显存峰值。

用法：
    python smoke.py                          # 3m + 10m 两档，约几分钟
    python smoke.py --presets default --matches 2000 --rounds 2
"""

from __future__ import annotations

import argparse
import json
import os
import random
import tempfile
import time
from typing import Any, Optional

import torch

import export as export_mod
import supervised as sup
from model import PRESETS, build_model


# ---------------------------------------------------------------------------
# 合成数据
# ---------------------------------------------------------------------------


def _synth_state(rng: random.Random, round_i: int) -> dict[str, Any]:
    """一个「稀疏局面」：~40-70 个实体，字段名故意用游戏里的量。"""
    n_units = rng.randint(40, 72)
    units = []
    for i in range(n_units):
        units.append({
            "uid": 1000 + i,
            "op": f"op{rng.randint(0, 7)}",
            "hp": rng.randint(0, 40),
            "atk": rng.randint(0, 12),
            "row": rng.randint(0, 9),
            "col": rng.randint(0, 9),
            "dir": rng.choice([0, 1, 2, 3]),
            # 这个字段只用于让「状态里的信息」影响标签（见 _synth_row）
            "marker": rng.randint(0, 3),
            "alive": rng.random() > 0.2,
        })
    enemies = [{"uid": 5000 + i, "kind": f"e{rng.randint(0, 5)}",
                "hp": rng.randint(0, 60), "speed": rng.randint(1, 5),
                "row": rng.randint(0, 9)} for i in range(rng.randint(6, 16))]
    return {
        "round": round_i,
        "phase": rng.randint(0, 4),
        "gold": rng.randint(0, 60),
        "lives": rng.randint(1, 10),
        "units": units,
        "enemies": enemies,
        "board": {"tiles": [{"row": r, "col": c, "kind": "high"}
                            for r in range(2) for c in range(rng.randint(1, 4))]},
    }


def _synth_row(rng: random.Random, match_seed: int, round_i: int, seat: int) -> dict[str, Any]:
    state = _synth_state(rng, round_i)
    pool = [u["uid"] for u in state["units"]]
    n_cand = rng.choice([2, 3, 4, 5, 6, 8, 10])
    cands = []
    for _ in range(n_cand):
        picked = rng.sample(pool, min(len(pool), rng.randint(1, 4)))
        units = [[uid, rng.randint(0, 9), rng.randint(0, 9), rng.choice([0, 1, 2, 3])]
                 for uid in picked]
        # schema sp-teacher/2 的三种收尾：完整 / cap（引擎排过序）/ stop（早停，引擎没排序）
        roll = rng.random()
        if roll < 0.2:
            complete, truncated, scored = False, "cap", True
        elif roll < 0.45:
            complete, truncated, scored = False, "stop", False
        else:
            complete, truncated, scored = True, None, True
        layers = rng.choice([0, 0, 1, 3])
        cands.append({
            "units": units,
            "leaks": rng.randint(0, 4),
            # 真数据里 leaderDmg 跨 0 .. 1e6+ 好几个数量级（见 NOTES），合成数据要照抄这个形状
            "leaderDmg": int(round(10 ** rng.uniform(0, 6))),
            "kills": rng.randint(0, 80),
            "layerGains": ({"bond_a": layers} if layers else {}),
            "layers": layers,
            "complete": complete,
            "truncated": truncated,
            "scored": scored,
        })
    return {
        "schema": sup.SCHEMA,
        "matchSeed": match_seed,
        "round": round_i,
        "roundBand": "early" if round_i <= sup.BAND_EARLY_LAST_ROUND else "main",
        "seat": seat,
        "rule": "boss" if round_i >= 8 else "normal",
        "bossRound": round_i >= 8,
        "hiddenRound": False,
        "state": state,
        "candidates": cands,
        "winner": sup.winner_from_row({
            "rule": "boss" if round_i >= 8 else "normal",
            "bossRound": round_i >= 8,
            "candidates": cands,
        }),
    }


def write_synth_jsonl(path: str, n_matches: int, rounds_per_match: int = 3, seed: int = 0) -> int:
    rng = random.Random(seed)
    n = 0
    t0 = time.perf_counter()
    with open(path, "w", encoding="utf-8") as fh:
        for m in range(n_matches):
            match_seed = 7_000_000 + m
            for r in range(rounds_per_match):
                fh.write(json.dumps(_synth_row(rng, match_seed, r, r % 2), ensure_ascii=False) + "\n")
                n += 1
    dt = time.perf_counter() - t0
    size = os.path.getsize(path)
    print(f"[smoke] 合成数据 {n} 行 / {size / 2**20:.1f} MiB，生成 {dt:.1f}s "
          f"（{n / dt:.0f} 行/s）→ {path}")
    return n


# ---------------------------------------------------------------------------
# 纯 GPU 吞吐（不含 JSON 解析 / collate）
# ---------------------------------------------------------------------------


def bench_steps(model, batches: list, args: sup.TrainArgs, device, warmup: int = 3, iters: int = 10) -> dict:
    """前向+反向的纯计算吞吐。batches 预先 collate 好并搬到显存，所以数字里不含数据管道。"""
    if not batches:
        return {"sps": 0.0, "secs": 0.0, "samples": 0.0}
    batches = [b.to(device) for b in batches]
    model.train()
    n = sum(b.batch_size for b in batches)
    for i in range(warmup):
        b = batches[i % len(batches)]
        args_ = args
        loss, _ = sup._batch_loss(model, b, args_, device)
        loss.backward()
        model.zero_grad(set_to_none=True)
    torch.cuda.synchronize()
    t0 = time.perf_counter()
    for i in range(iters):
        b = batches[i % len(batches)]
        loss, _ = sup._batch_loss(model, b, args, device)
        loss.backward()
        model.zero_grad(set_to_none=True)
    torch.cuda.synchronize()
    dt = time.perf_counter() - t0
    steps = dt / iters
    return {"sps": n / len(batches) / steps, "secs": steps, "samples": n / len(batches),
            "steps_per_s": 1.0 / steps}


# ---------------------------------------------------------------------------
# 单档跑通
# ---------------------------------------------------------------------------


def run_preset(preset: str, path: str, rows: int, args: argparse.Namespace, outdir: str) -> dict[str, Any]:
    print(f"\n=== preset {preset} ===")
    device = sup.pick_device(args.device)
    model = build_model(preset)
    n_params = model.n_params()
    model.to(device)
    print(model.describe())
    if device.type == "cuda":
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    ta = sup.TrainArgs(
        data=path, epochs=args.epochs, batch_size=args.batch_size, lr=args.lr,
        val_frac=args.val_frac, max_records=args.max_records, max_cands=args.max_cands,
        shuffle_buffer=args.shuffle_buffer, device=args.device, amp=args.amp,
        log_every=0, prefetch=args.prefetch, workers=args.workers,
    )
    splitter = sup.SeedSplitter(ta.val_frac)
    opt = torch.optim.AdamW(model.parameters(), lr=ta.lr, weight_decay=ta.weight_decay)
    scaler = torch.amp.GradScaler("cuda") if (ta.amp and device.type == "cuda") else None

    executor = sup.make_executor(ta.workers)
    history = []
    try:
        for epoch in range(args.epochs):
            train_batches = sup.batch_iter(
                sup.make_split(path, splitter, "train", ta, executor), ta.batch_size, model.cfg,
                shuffle_buffer=ta.shuffle_buffer, shuffle=True, seed=epoch,
                drop_last=True, max_cands=ta.max_cands, prefetch=ta.prefetch,
            )
            tr = sup.train_epoch(model, train_batches, ta, opt, device, scaler, epoch)
            val_batches = sup.batch_iter(
                sup.make_split(path, splitter, "val", ta, executor), ta.batch_size, model.cfg,
                shuffle_buffer=8 * ta.batch_size, shuffle=False, seed=9_000,
                drop_last=False, max_cands=ta.max_cands,
            )
            va = sup.evaluate(model, val_batches, ta, device)
            history.append({"epoch": epoch, "train": tr, "val": va})
            print(f"[{preset}] epoch {epoch}: train loss={tr['loss']:.4f} pair_acc={tr['pair_acc']:.3f} "
                  f"| val loss={va['loss']:.4f} pair_acc={va['pair_acc']:.3f} value_acc={va['value_acc']:.3f} "
                  f"| {tr['sps']:.0f} samples/s，epoch {tr['secs']:.1f}s（含读 JSONL）")
    finally:
        if executor is not None:
            executor.shutdown(wait=True)

    # 纯计算吞吐：固定一批样本反复前反向
    bench_batches = list(sup.batch_iter(
        sup.make_split(path, splitter, "val", ta), ta.batch_size, model.cfg,
        shuffle_buffer=args.batch_size * (args.bench_batches + 1), shuffle=False,
        seed=1, drop_last=False, max_cands=ta.max_cands,
    ))[: args.bench_batches]
    bench = bench_steps(model, bench_batches, ta, device)
    print(f"[{preset}] 纯计算吞吐 {bench['sps']:.0f} samples/s（batch {args.batch_size}，"
          f"{bench['secs'] * 1000:.1f} ms/step，不含数据管道）")

    vram_alloc = vram_reserved = 0.0
    if device.type == "cuda":
        vram_alloc = torch.cuda.max_memory_allocated() / 2**20
        vram_reserved = torch.cuda.max_memory_reserved() / 2**20
        print(f"[{preset}] 显存峰值 allocated {vram_alloc:.0f} MiB / reserved {vram_reserved:.0f} MiB")

    # 导出：先存 checkpoint，再用 export.load_model 走一遍「从 ckpt 导出」的真实路径
    ckpt = os.path.join(outdir, f"{preset}.pt")
    torch.save({"model": model.state_dict(), "cfg": model.cfg.to_dict()}, ckpt)
    export_model = export_mod.load_model(ckpt, preset)
    results = [export_mod.export_format(export_model, os.path.join(outdir, preset), f)
               for f in ("f32", "f16", "int8")]
    print(f"[{preset}] 导出:\n" + export_mod.report(results, export_model))
    rt = export_mod.verify_roundtrip(export_model, device="cpu")

    last_tr, last_va = history[-1]["train"], history[-1]["val"]
    return {
        "preset": preset,
        "params": n_params,
        "rows": rows,
        "batch_size": args.batch_size,
        "max_records": args.max_records,
        "max_cands": args.max_cands,
        "epoch_secs": [h["train"]["secs"] for h in history],
        "train_sps": last_tr["sps"],
        "train_sps_all": [h["train"]["sps"] for h in history],
        "bench_sps": bench["sps"],
        "ms_per_step": bench["secs"] * 1000,
        "vram_allocated_mib": vram_alloc,
        "vram_reserved_mib": vram_reserved,
        "train_loss": [h["train"]["loss"] for h in history],
        "val_pair_acc": [h["val"]["pair_acc"] for h in history],
        "val_value_acc": [h["val"]["value_acc"] for h in history],
        "export_mib": {r.fmt: round(r.file_bytes / 2**20, 2) for r in results},
        "export_raw_mib": {r.fmt: round(r.raw_bytes / 2**20, 2) for r in results},
        "roundtrip_approx_err": rt,
    }


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="合成数据全链路冒烟（数据→训练→验证→导出）")
    ap.add_argument("--presets", default="3m,10m", help="逗号分隔，键见 model.PRESETS")
    ap.add_argument("--matches", type=int, default=6000, help="合成对局数（×rounds = 行数）")
    ap.add_argument("--rounds", type=int, default=3)
    ap.add_argument("--epochs", type=int, default=2)
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--lr", type=float, default=3e-4)
    ap.add_argument("--val-frac", type=float, default=0.15)
    ap.add_argument("--max-records", type=int, default=256)
    ap.add_argument("--max-cands", type=int, default=64)
    ap.add_argument("--shuffle-buffer", type=int, default=2048)
    ap.add_argument("--bench-batches", type=int, default=8)
    ap.add_argument("--prefetch", type=int, default=2, help="后台预取线程的 batch 深度（0 = 关闭）")
    ap.add_argument("--workers", type=int, default=0,
                    help="多进程解析 JSONL 的进程数（0 = 单进程；GPU 训练建议 6-8）")
    ap.add_argument("--device", default="auto")
    ap.add_argument("--amp", action="store_true", default=True)
    ap.add_argument("--no-amp", dest="amp", action="store_false")
    ap.add_argument("--data", default="", help="复用已有的合成 JSONL（省生成时间）")
    ap.add_argument("--out", default="", help="产物目录，默认系统临时目录")
    ap.add_argument("--json-out", default="", help="把结果汇总写成 JSON")
    args = ap.parse_args(argv)

    if args.device == "auto":
        args.device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"[smoke] torch {torch.__version__} | cuda {torch.version.cuda} | device {args.device}")
    if args.device == "cuda":
        print(f"[smoke] GPU: {torch.cuda.get_device_name(0)} "
              f"({torch.cuda.get_device_properties(0).total_memory / 2**30:.1f} GiB)")
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
    else:
        print("[smoke] 警告：没有 CUDA，跑的是 CPU 档，吞吐数字不可用于估算")

    outdir = args.out or os.path.join(tempfile.gettempdir(), "sp-rl-smoke")
    os.makedirs(outdir, exist_ok=True)
    path = args.data or os.path.join(outdir, "synth.jsonl")
    rows = write_synth_jsonl(path, args.matches, args.rounds) if not args.data else _count_rows(path)
    splitter = sup.SeedSplitter(args.val_frac)
    print(f"[smoke] 按 matchSeed 切分: ", end="")
    for which in ("train", "val"):
        n = sum(1 for _ in sup.iter_samples(path, splitter, which, args.max_records))
        print(f"{which}={n}", end=" ")
    print()

    results = []
    for preset in [p.strip() for p in args.presets.split(",") if p.strip()]:
        if preset not in PRESETS:
            raise SystemExit(f"未知 preset: {preset}（可用: {sorted(PRESETS)}）")
        results.append(run_preset(preset, path, rows, args, outdir))

    # 训练时间估算：用纯计算吞吐外推（不含数据管道，所以是乐观下界）
    print("\n=== 训练时间估算（用纯计算吞吐外推，不含数据管道，属乐观下界）===")
    for r in results:
        sps = r["bench_sps"] or 1.0
        line = f"  {r['preset']:<10} {sps:>7.0f} samples/s →"
        for n in (1e6, 1e7, 1e8):
            secs = n / sps
            line += f"  {n:.0e}: {secs / 3600:6.2f} h"
        print(line)
        # 含数据管道（实测 train_sps）会更慢
        if r["train_sps"]:
            h = 1e7 / r["train_sps"] / 3600
            print(f"  {'':<10} 含数据管道（实测 {r['train_sps']:.0f} samples/s）→ 1e7: {h:.2f} h")

    summary = {
        "torch": torch.__version__, "cuda": torch.version.cuda, "device": args.device,
        "gpu": torch.cuda.get_device_name(0) if args.device == "cuda" else "cpu",
        "rows": rows, "epochs": args.epochs, "batch_size": args.batch_size,
        "runs": results,
    }
    jout = args.json_out or os.path.join(outdir, "smoke-summary.json")
    with open(jout, "w", encoding="utf-8") as fh:
        json.dump(summary, fh, ensure_ascii=False, indent=2)
    print(f"\n[smoke] 汇总 JSON → {jout}")
    print("[smoke] RESULT " + json.dumps(
        {r["preset"]: {k: r[k] for k in ("params", "bench_sps", "train_sps", "ms_per_step",
                                        "vram_allocated_mib", "vram_reserved_mib", "epoch_secs",
                                        "val_pair_acc", "export_mib")}
         for r in results}, ensure_ascii=False))
    return 0


def _count_rows(path: str) -> int:
    with open(path, "r", encoding="utf-8") as fh:
        return sum(1 for _ in fh)


if __name__ == "__main__":
    raise SystemExit(main())
