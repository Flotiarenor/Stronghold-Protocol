"""Round-conditioning experiment for the unit-score buy ranker (layout-lab follow-up).

Question: the deployed scorer picks items in round 1 (the human never buys an item in rounds 1-4: 0 items in 8 games),
so the lab got 1 operator instead of 2 in R1.  Which way of *learning* 「early-round rhythm」 works?
  (a) baseline  : the current global MLP over [candidate 76 | context 54] — the context already contains the round
                  (obs.globals[0] = round/15, [1] lastRound, [8] funds, [11] shopLevel, [16] shopFrozen,
                   [39..42] roundRefreshes/Buys/Sells/Spent…).
  (b) + round   : same MLP, inputs augmented with round features: round one-hot 1..8 (+ r>=9), round/14, round<=4
                  (early), round==1, and candidate × round interactions (is_item × r1..r4, × early, × late,
                  is_item × round/14, completes_merge × r1, owned_base × r1, price × r1).
  (c) split     : 「前 4 回合单独模型」: one MLP trained only on rounds 1-4, another only on rounds >=5 (both same
                  size as (a)); a held-out seed is predicted by both, each on its own slice.
  (d) bigger    : (a)'s inputs → MLP 128×128 instead of 64×64.
  (e) linear+r  : linear ranker on (b)'s inputs (does the interaction alone suffice for a linear model?)

Protocol: buy decisions only, 8 seeds (1080 1012 1035 1011 1025 1036 1018 1037), 388 decisions / 1946 candidates.
Leave-one-seed-out (8 folds); the recipe is the notes' recipe (AdamW lr 3e-3 wd 0.05 batch 16 dropout 0.2, 200 epochs,
3 init seeds averaged); standardisation statistics from the training fold only.

Metrics (not just overall accuracy):
  * buy top-1 overall, and per round bucket R1 / R2 / R3 / R4 / R5-8 / R9+;
  * R1 only (16 decisions = 8 seeds × 2 buys; every one of them a chess in the human data):
      - r1_chess_rate : share of R1 decisions whose top-1 is a CHESS (「R1 买点里选了干员的比例」);
      - r1_item_rate  : share whose top-1 is an ITEM (「是否还会选道具」);
      - r1_two_ops    : among the 8 seeds, share where BOTH R1 decisions' top-1 picks are chess (offline rollout over
                        the 2 recorded R1 decision states = 「R1 买 2 人的比例」); r1_first_pick_chess for the first buy;
      - r1_avg_picks  : average number of chess picks of the 2 per seed;
  * per-fold spread of overall top-1 (min..max over the 8 folds).

Run (the venv that has torch; RTX 4090 used when present):
    python tools/ai/rl/py/unit_score_round_exp.py [--epochs 200] [--seed-count 3] [--out ...]
Outputs: out/unit-score-round/round-exp.json (+ .txt summary printed).
"""
import argparse
import json
import os
import sys
import time

import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import unit_score_v0 as us  # noqa: E402

SEEDS = ["1080", "1012", "1035", "1011", "1025", "1036", "1018", "1037"]
OUT_DIR = os.path.join(us.RL_ROOT, "out", "unit-score-round")
BUCKETS = [("R1", lambda r: r == 1), ("R2", lambda r: r == 2), ("R3", lambda r: r == 3), ("R4", lambda r: r == 4),
           ("R5-8", lambda r: 5 <= r <= 8), ("R9+", lambda r: r >= 9)]
# linear ablations: which round-interaction columns are enough? (names from round_cand())
LIN_ABL = {
    "lin_early_item": ["is_item_x_early"],
    "lin_r1_item": ["is_item_x_r1"],
    "lin_r1_four": ["is_item_x_r1", "completes_merge_x_r1", "owned_base_x_r1", "price_x_r1"],
    "lin_r1to4_item": ["is_item_x_r1", "is_item_x_r2", "is_item_x_r3", "is_item_x_r4"],
    # single columns, to find which interaction actually moves R1 (the four above did NOT)
    "lin_item_r2": ["is_item_x_r2"],
    "lin_item_r3": ["is_item_x_r3"],
    "lin_item_r4": ["is_item_x_r4"],
    "lin_item_late": ["is_item_x_late"],
    "lin_item_rnorm": ["is_item_x_rnorm"],
}


def round_ctx(ds):
    """Context-side round features: one-hot 1..8 (+ r>=9), round/14, early (<=4), is_r1, is_round2_4."""
    rows, names = [], []
    for d in ds:
        r = int(d.round)
        v = [1.0 if r == k else 0.0 for k in range(1, 9)] + [1.0 if r >= 9 else 0.0,
             min(r, 15) / 14.0, 1.0 if r <= 4 else 0.0, 1.0 if r == 1 else 0.0, 1.0 if 2 <= r <= 4 else 0.0]
        rows.append(v)
    names = [f"r_eq_{k}" for k in range(1, 9)] + ["r_ge_9", "round_norm", "early_le4", "is_r1", "is_r2_4"]
    return np.asarray(rows, dtype=np.float32), names


def round_cand(ds, f, names):
    """Candidate × round interaction columns (appended to f): is_item × r1..r4 / early / late / round_norm,
    completes_merge × r1, owned_base × r1, price × r1."""
    n, K, F = f.shape
    idx = {nm: i for i, nm in enumerate(names)}
    extra, en = [], []
    inter = [("is_item", "r1"), ("is_item", "r2"), ("is_item", "r3"), ("is_item", "r4"), ("is_item", "early"),
             ("is_item", "late"), ("is_item", "rnorm"), ("completes_merge", "r1"), ("owned_base", "r1"), ("price", "r1")]
    out = np.zeros((n, K, len(inter)), dtype=np.float32)
    for i, d in enumerate(ds):
        r = int(d.round)
        for j, c in enumerate(d.cands):
            for m, (base, mod) in enumerate(inter):
                b = f[i, j, idx[base]]
                if mod == "r1": out[i, j, m] = b * (1.0 if r == 1 else 0.0)
                elif mod == "r2": out[i, j, m] = b * (1.0 if r == 2 else 0.0)
                elif mod == "r3": out[i, j, m] = b * (1.0 if r == 3 else 0.0)
                elif mod == "r4": out[i, j, m] = b * (1.0 if r == 4 else 0.0)
                elif mod == "early": out[i, j, m] = b * (1.0 if r <= 4 else 0.0)
                elif mod == "late": out[i, j, m] = b * (1.0 if r >= 5 else 0.0)
                elif mod == "rnorm": out[i, j, m] = b * (min(r, 15) / 14.0)
    names_out = [f"{b}_x_{m}" for b, m in inter]
    return np.concatenate([f, out], axis=-1).astype(np.float32), names_out


def make_fold_tensors(ds, f, mask, y, ctx, tr_idx, va_idx, device, hidden_kind="mlp"):
    f_tr, f_va = f[tr_idx], f[va_idx]
    f_mean, f_std = us._std_stats(f_tr, mask[tr_idx])
    g_mean, g_std = us._std_stats(ctx[tr_idx])
    tr = us.make_tensors([ds[i] for i in tr_idx], f_tr, mask[tr_idx], y[tr_idx], ctx[tr_idx], f_mean, f_std, g_mean, g_std, device, False)
    va = us.make_tensors([ds[i] for i in va_idx], f_va, mask[va_idx], y[va_idx], ctx[va_idx], f_mean, f_std, g_mean, g_std, device, False)
    return tr, va


def fit_predict(kind, tr, va, cfg, n_seed, device):
    """Average the scores of n_seed inits (same as the notes' 3-seed mean)."""
    sc = None
    for s in range(n_seed):
        model, _ = us.train_ranker(kind, tr, cfg, s, device)
        this = us.scores_of(model, va, kind)
        sc = this if sc is None else sc + this
    return sc / float(n_seed)


def oof_for(ds, f, mask, y, ctx, cfg, n_seed, device, verbose=True, tag=""):
    """LOTO over the 8 seeds; returns (Kmax-sized score matrix with -1e9 for invalid slots, per-fold accuracy)."""
    n = len(ds)
    Kmax = f.shape[1]
    oof = np.full((n, Kmax), -1e9, dtype=np.float32)
    fold_acc = []
    for fs in SEEDS:
        tr_idx = [i for i in range(n) if ds[i].seed != fs]
        va_idx = [i for i in range(n) if ds[i].seed == fs]
        tr, va = make_fold_tensors(ds, f, mask, y, ctx, tr_idx, va_idx, device)
        t0 = time.time()
        sc = fit_predict("linear" if cfg.model == "linear" else "mlp", tr, va, cfg, n_seed, device)
        for k, i in enumerate(va_idx):
            # invalid candidates must stay -1e9 (their raw logits are meaningless and may win an argmax)
            oof[i, :sc.shape[1]] = np.where(mask[i, :sc.shape[1]], sc[k], -1e9)
            pass
        fold_acc.append(float((sc.argmax(-1) == y[va_idx]).mean()))
        if verbose:
            print(f"    {tag} fold {fs}: val {len(va_idx)} top-1 {fold_acc[-1]:.3f}  ({time.time() - t0:.1f}s)", flush=True)
    return oof, fold_acc


def oof_split(ds, f, mask, y, ctx, cfg, n_seed, device, verbose=True):
    """(c) two separate models: early = rounds 1-4, late = rounds >= 5; each trained/evaluated on its own slice."""
    n = len(ds)
    Kmax = f.shape[1]
    oof = np.full((n, Kmax), -1e9, dtype=np.float32)
    fold_acc = []
    early = [i for i, d in enumerate(ds) if d.round <= 4]
    late = [i for i, d in enumerate(ds) if d.round >= 5]
    for fs in SEEDS:
        for tag, grp in (("early", early), ("late", late)):
            tr_idx = [i for i in grp if ds[i].seed != fs]
            va_idx = [i for i in grp if ds[i].seed == fs]
            tr, va = make_fold_tensors(ds, f, mask, y, ctx, tr_idx, va_idx, device)
            sc = fit_predict("mlp", tr, va, cfg, n_seed, device)
            for k, i in enumerate(va_idx):
                oof[i, :sc.shape[1]] = np.where(mask[i, :sc.shape[1]], sc[k], -1e9)
        va_idx = [i for i in range(n) if ds[i].seed == fs]
        fold_acc.append(float((oof[va_idx].argmax(-1) == y[va_idx]).mean()))
        if verbose:
            print(f"    split fold {fs}: overall top-1 {fold_acc[-1]:.3f}", flush=True)
    return oof, fold_acc


def metrics(ds, y, oof):
    pred = oof.argmax(-1)
    hit = pred == y
    out = {"n": int(len(ds)), "top1": float(hit.mean()), "top1_ci": us.wilson(int(hit.sum()), int(len(ds))) if hasattr(us, "wilson") else None}
    out["by_round"] = {}
    for name, fn in BUCKETS:
        idx = [i for i, d in enumerate(ds) if fn(d.round)]
        if idx:
            out["by_round"][name] = {"n": len(idx), "top1": float(hit[idx].mean())}
    # R1 detail
    r1 = [i for i, d in enumerate(ds) if d.round == 1]
    kinds = [ds[i].cands[pred[i]].kind for i in r1]
    by_seed = {}
    for i in r1:
        by_seed.setdefault(ds[i].seed, []).append(i)
    two_ops = 0
    first_chess = 0
    chess_picks = 0
    detail = {}
    for seed, idxs in by_seed.items():
        ks = [ds[i].cands[pred[i]].kind for i in idxs]
        detail[seed] = ks
        if ks and ks[0] == "chess":
            first_chess += 1
        chase = sum(1 for k in ks if k == "chess")
        chess_picks += chase
        if len(ks) >= 2 and all(k == "chess" for k in ks[:2]):
            two_ops += 1
    out["r1"] = {"n": len(r1), "decisions_per_seed": sorted({len(v) for v in by_seed.values()}),
                 "chess_rate": float(sum(1 for k in kinds if k == "chess") / max(1, len(kinds))),
                 "item_rate": float(sum(1 for k in kinds if k == "item") / max(1, len(kinds))),
                 "item_picks": int(sum(1 for k in kinds if k == "item")),
                 "two_ops_rate": float(two_ops / max(1, len(by_seed))), "two_ops_seeds": f"{two_ops}/{len(by_seed)}",
                 "first_pick_chess": f"{first_chess}/{len(by_seed)}", "chess_picks_of_2_per_seed_avg": float(chess_picks / max(1, len(by_seed))),
                 "picks": detail}
    # same detail for R2-R4 operator share (early rhythm, descriptive)
    out["early_rounds"] = {}
    for r in (1, 2, 3, 4):
        rr = [i for i, d in enumerate(ds) if d.round == r]
        out["early_rounds"][f"R{r}"] = {"n": len(rr), "chess_rate": float(sum(1 for i in rr if ds[i].cands[pred[i]].kind == "chess") / max(1, len(rr))),
                                         "item_picks": int(sum(1 for i in rr if ds[i].cands[pred[i]].kind == "item")),
                                         "top1": float(hit[rr].mean()) if rr else None}
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="round-conditioning experiment for the unit-score buy ranker")
    ap.add_argument("--epochs", type=int, default=200)
    ap.add_argument("--seed-count", type=int, default=3, help="init seeds averaged per fold")
    ap.add_argument("--hidden", type=int, default=64)
    ap.add_argument("--big-hidden", type=int, default=128)
    ap.add_argument("--out", default=OUT_DIR)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--variants", default="base,round,split,big,linear")
    args = ap.parse_args(argv)
    os.makedirs(args.out, exist_ok=True)
    device = torch.device("cuda" if args.device == "auto" and torch.cuda.is_available() else ("cpu" if args.device == "auto" else args.device))
    torch.set_num_threads(min(8, os.cpu_count() or 4))

    all_dec = us.build_decisions(verbose=False)
    ds = all_dec["buy"]
    f0, mask, y, names, _ = us.featurize(ds)
    ctx0 = us.context_features(ds)
    ctx_r, ctx_r_names = round_ctx(ds)
    f_r, f_r_names = round_cand(ds, f0, names)
    print(f"buy: {len(ds)} decisions, {int(mask.sum())} candidates, seeds {SEEDS}; f {f0.shape} ctx {ctx0.shape}", flush=True)
    rounds = [d.round for d in ds]
    print("rounds:", dict(sorted(collections_counter(rounds).items())), flush=True)
    results = {"n_decisions": len(ds), "n_candidates": int(mask.sum()), "n_seeds": len(SEEDS),
               "rounds": dict(sorted(collections_counter(rounds).items())),
               "r1_decisions": sum(1 for r in rounds if r == 1),
               "early_le4_decisions": sum(1 for r in rounds if r <= 4),
               "features": {"base_cand": len(names), "base_ctx": ctx0.shape[1], "round_ctx": ctx_r_names,
                            "round_cand": f_r_names,
                            "obs_globals_round_related": ["round", "lastRound", "bossRound", "hiddenRound", "shopLevel",
                                                          "funds", "shopFrozen", "roundRefreshes", "roundBuys", "roundSells",
                                                          "roundSpent"]},
               "config": {"epochs": args.epochs, "seed_count": args.seed_count, "hidden": args.hidden,
                          "big_hidden": args.big_hidden, "device": str(device)}, "variants": {}}
    variants = [v.strip() for v in args.variants.split(",") if v.strip()]
    # a partial run (e.g. only the linear ablations) merges into the existing result file
    prev_path = os.path.join(args.out, "round-exp.json")
    if os.path.exists(prev_path):
        try:
            with open(prev_path, encoding="utf-8") as fh:
                prev = json.load(fh)
            for k, val in (prev.get("variants") or {}).items():
                results["variants"][k] = val
        except Exception:  # noqa: BLE001
            pass
    t_all = time.time()
    for v in variants:
        t0 = time.time()
        print(f"[variant {v}]", flush=True)
        if v == "base":
            cfg = us.FitCfg(model="mlp", epochs=args.epochs, hidden=args.hidden)
            oof, folds = oof_for(ds, f0, mask, y, ctx0, cfg, args.seed_count, device, True, "base")
            feat_desc = "candidate 76 + ctx 54 (obs globals 48 incl. round + 6 derived)"
        elif v == "round":
            cfg = us.FitCfg(model="mlp", epochs=args.epochs, hidden=args.hidden)
            oof, folds = oof_for(ds, f_r, mask, y, np.concatenate([ctx0, ctx_r], axis=1), cfg, args.seed_count, device, True, "round")
            feat_desc = f"candidate 76+{len(f_r_names)} + ctx 54+{ctx_r.shape[1]} (round one-hot, early, is_item×round …)"
        elif v == "split":
            cfg = us.FitCfg(model="mlp", epochs=args.epochs, hidden=args.hidden)
            oof, folds = oof_split(ds, f0, mask, y, ctx0, cfg, args.seed_count, device, True)
            feat_desc = "two separate MLPs: early (rounds 1-4, 78 decisions) and late (rounds>=5, 310 decisions), base inputs"
        elif v == "big":
            cfg = us.FitCfg(model="mlp", epochs=args.epochs, hidden=args.big_hidden)
            oof, folds = oof_for(ds, f0, mask, y, ctx0, cfg, args.seed_count, device, True, "big")
            feat_desc = f"candidate 76 + ctx 54 → MLP {args.big_hidden}×{args.big_hidden}"
        elif v == "linear":
            cfg = us.FitCfg(model="linear", epochs=300)
            oof, folds = oof_for(ds, f_r, mask, y, np.concatenate([ctx0, ctx_r], axis=1), cfg, 1, device, True, "linear")
            feat_desc = "(b) inputs with a linear ranker (1 seed, 300 epochs)"
        elif v in LIN_ABL:
            # minimal linear ablations: base 76 candidate features + ONLY the listed round-interaction columns
            cols = [f_r_names.index(c) for c in LIN_ABL[v]]
            f_ab = np.concatenate([f0, f_r[:, :, cols]], axis=-1).astype(np.float32)
            cfg = us.FitCfg(model="linear", epochs=300)
            oof, folds = oof_for(ds, f_ab, mask, y, ctx0, cfg, 1, device, True, v)
            feat_desc = "linear, candidate 76 + ONLY: " + ", ".join(LIN_ABL[v])
        elif v == "linear76":
            # the DEPLOYED model: linear ranker over the 76 candidate features only (no context) — the model the lab
            # actually ran with (out/unit-score-integration/model.json, trained on the 6 first seeds). Retrained
            # here per fold on the 8-seed folds, same recipe (300 epochs, 1 seed).
            cfg = us.FitCfg(model="linear", epochs=300)
            oof, folds = oof_for(ds, f0, mask, y, ctx0, cfg, 1, device, True, "linear76")
            feat_desc = "linear, candidate 76 only, NO context (the deployed unit-score model's inputs)"
        else:
            raise SystemExit(f"unknown variant {v}")
        m = metrics(ds, y, oof)
        m["fold_acc"] = folds
        m["fold_acc_min"] = float(min(folds)); m["fold_acc_max"] = float(max(folds))
        m["feat"] = feat_desc
        m["seconds"] = round(time.time() - t0, 1)
        results["variants"][v] = m
        print(f"  → top-1 {m['top1']:.3f} (folds {m['fold_acc_min']:.3f}..{m['fold_acc_max']:.3f}) | "
              f"R1 chess {m['r1']['chess_rate']:.3f} item {m['r1']['item_rate']:.3f} two-ops {m['r1']['two_ops_seeds']} | "
              f"{m['seconds']}s", flush=True)
        np.save(os.path.join(args.out, f"oof-{v}.npy"), oof)
        with open(os.path.join(args.out, "round-exp.json"), "w", encoding="utf-8") as fh:
            json.dump(results, fh, ensure_ascii=False, indent=1)
    results["seconds_total"] = round(time.time() - t_all, 1)
    with open(os.path.join(args.out, "round-exp.json"), "w", encoding="utf-8") as fh:
        json.dump(results, fh, ensure_ascii=False, indent=1)
    # text summary
    lines = []
    lines.append(f"buy decisions {len(ds)} / candidates {int(mask.sum())} / seeds {len(SEEDS)}; rounds {results['rounds']}")
    lines.append(f"{'variant':8} {'top1':>6} {'fold min..max':>14} {'R1acc':>6} {'R2acc':>6} {'R3acc':>6} {'R4acc':>6} {'R1 chess':>9} {'R1 item':>8} {'two-ops':>8} {'first chess':>11} {'avg chess/2':>11}")
    for v, m in results["variants"].items():
        br = m["by_round"]
        g = lambda k: br.get(k, {}).get("top1", float("nan"))
        lines.append(f"{v:8} {m['top1']:6.3f} {m['fold_acc_min']:6.3f}..{m['fold_acc_max']:6.3f} {g('R1'):6.3f} {g('R2'):6.3f} {g('R3'):6.3f} {g('R4'):6.3f} "
                     f"{m['r1']['chess_rate']:9.3f} {m['r1']['item_rate']:8.3f} {m['r1']['two_ops_seeds']:>8} {m['r1']['first_pick_chess']:>11} {m['r1']['chess_picks_of_2_per_seed_avg']:11.2f}")
    txt = "\n".join(lines) + "\n"
    with open(os.path.join(args.out, "round-exp.txt"), "w", encoding="utf-8") as fh:
        fh.write(txt)
    print(txt, flush=True)
    print("saved", os.path.join(args.out, "round-exp.json"), flush=True)


def collections_counter(it):
    import collections
    return collections.Counter(it)


if __name__ == "__main__":
    main()
