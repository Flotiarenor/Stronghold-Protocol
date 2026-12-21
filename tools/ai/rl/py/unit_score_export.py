"""Export the unit-score v1 `linear` buy-ranker to JSON for the tools-side bot integration.

The model is the same one NOTES-unit-score-v0.md §V1 reports: candidate features (76 dims, `featurize`)
-> standardize by the training-fold mean/std -> linear scalar. Here it is trained on ALL five recorded
seeds (the deployment model; the OOF 0.702 from the notes stays the honest held-out estimate), and the
weights are exported in BOTH spaces:

    standardised:  score = dot((f - mean) / std, w) + b
    raw:           score = dot(f, w_raw) + b_raw        (w_raw = w / std, b_raw = b - dot(w, mean / std))

plus a feature-parity fixture: the raw candidate features of every recorded `g.buy` decision, so the
JavaScript featurizer (tools/ai/rl/unit-score-v0.mjs) can be checked against the Python one number by
number (tools/ai/rl/unit-score-v0.mjs --selftest).

    python tools/ai/rl/py/unit_score_export.py [--out DIR] [--epochs 300]

Outputs (gitignored, under tools/ai/rl/out/unit-score-integration/):
    model.json            weights + feature names + standardisation stats + training report
    feature-parity.json   per-decision candidate features (raw) for the JS<->Python parity check
"""
import argparse
import json
import os
import sys

import numpy as np
import torch

HERE = os.path.dirname(os.path.abspath(__file__))
if HERE not in sys.path:
    sys.path.insert(0, HERE)
import unit_score_v0 as us  # noqa: E402

DEFAULT_OUT = os.path.join(us.RL_ROOT, "out", "unit-score-integration")


def top1_hits(scores: np.ndarray, mask: np.ndarray, y: np.ndarray) -> np.ndarray:
    s = np.where(mask, scores, -1e9)
    return (s.argmax(-1) == y).astype(np.float32)


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description="export unit-score v1 linear buy ranker for the JS bot integration")
    ap.add_argument("--out", default=DEFAULT_OUT)
    ap.add_argument("--epochs", type=int, default=300)
    ap.add_argument("--seeds", default="0,1,2")
    ap.add_argument("--device", default="auto")
    args = ap.parse_args(argv)
    os.makedirs(args.out, exist_ok=True)
    device = torch.device("cuda" if args.device == "auto" and torch.cuda.is_available() else
                          ("cpu" if args.device == "auto" else args.device))

    ds = us.build_decisions(verbose=False)["buy"]
    f_all, mask, y, names, extras = us.featurize(ds)
    ctx_all = us.context_features(ds)
    print(f"buy decisions: {len(ds)}  candidates {int(mask.sum())}  features {f_all.shape[-1]}  "
          f"data {us.DATA_DIR}")

    # ---- honest held-out number, same recipe as the notes (5-fold LOTO, linear, 300 epochs, seed 0) ----
    cfg = us.Cfg()
    oof = []
    for s in us.SEED_ORDER:
        tr_idx = [i for i, d in enumerate(ds) if d.seed != s]
        va_idx = [i for i, d in enumerate(ds) if d.seed == s]
        f_mean, f_std = us._std_stats(f_all[tr_idx], mask[tr_idx])
        g_mean, g_std = us._std_stats(ctx_all[tr_idx])
        fc = us.FitCfg(model="linear", epochs=args.epochs, batch_size=64, lr=cfg.linear_lr,
                       weight_decay=cfg.linear_wd)
        tr_t = us.make_tensors([ds[i] for i in tr_idx], f_all[tr_idx], mask[tr_idx], y[tr_idx],
                               ctx_all[tr_idx], f_mean, f_std, g_mean, g_std, device, with_obs=False)
        va_t = us.make_tensors([ds[i] for i in va_idx], f_all[va_idx], mask[va_idx], y[va_idx],
                               ctx_all[va_idx], f_mean, f_std, g_mean, g_std, device, with_obs=False)
        model, _ = us.train_ranker("linear", tr_t, fc, 0, device)
        sc = us.scores_of(model, va_t, "linear")
        oof.extend(top1_hits(sc, mask[va_idx], y[va_idx]).tolist())
    oof_acc = float(np.mean(oof))
    print(f"5-fold LOTO OOF top-1 acc = {oof_acc:.4f} (n={len(oof)})")

    # ---- deployment model: all five seeds, the same recipe ----
    f_mean, f_std = us._std_stats(f_all, mask)
    g_mean, g_std = us._std_stats(ctx_all)
    fc = us.FitCfg(model="linear", epochs=args.epochs, batch_size=64, lr=cfg.linear_lr,
                   weight_decay=cfg.linear_wd)
    tr_t = us.make_tensors(ds, f_all, mask, y, ctx_all, f_mean, f_std, g_mean, g_std, device, with_obs=False)
    model, info = us.train_ranker("linear", tr_t, fc, 0, device)
    w = model.w.detach().cpu().numpy().astype(np.float64)
    b = float(model.b.detach().cpu().numpy()[0])
    sc = us.scores_of(model, tr_t, "linear")
    in_sample = float(top1_hits(sc, mask, y).mean())
    w_raw = w / f_std.astype(np.float64)
    b_raw = b - float(np.dot(w, (f_mean / f_std).astype(np.float64)))
    # sanity: raw-space scoring must equal standardised scoring on every candidate
    check = np.abs(f_all.astype(np.float64) @ w_raw + b_raw - sc.astype(np.float64))
    check_max = float(np.max(check[mask]))
    print(f"train fit top-1 = {in_sample:.4f}  params {info['n_params']}  raw/standardised max diff {check_max:.2e}")

    model_out = {
        "schema": "sp-unit-score/1",
        "task": "buy",
        "model": "linear",
        "source": "tools/ai/rl/py/unit_score_v0.py (featurize + LinearRanker)",
        "data_version": us.DATA_VERSION,
        "game_version": us.GAME_VERSION,
        "data_dir": us.DATA_DIR,
        "trained_on": {"seeds": list(us.SEED_ORDER), "decisions": len(ds), "candidates": int(mask.sum())},
        "feature_names": names,
        "mean": [float(x) for x in f_mean],
        "std": [float(x) for x in f_std],
        "w": [float(x) for x in w],
        "b": b,
        "w_raw": [float(x) for x in w_raw],
        "b_raw": b_raw,
        "oof_top1_loto": oof_acc,
        "in_sample_top1": in_sample,
        "epochs": args.epochs,
    }
    with open(os.path.join(args.out, "model.json"), "w", encoding="utf-8") as fh:
        json.dump(model_out, fh, ensure_ascii=False)

    # ---- parity fixture: raw candidate features of every recorded buy decision ----
    parity = {"schema": "sp-unit-score-parity/1", "feature_names": names,
              "data_version": us.DATA_VERSION, "decisions": []}
    for i, d in enumerate(ds):
        k = len(d.cands)
        parity["decisions"].append({
            "seed": d.seed, "round": d.round, "step": d.step,
            "chosen": d.chosen,
            "cands": [{"slot": c.slot, "id": c.id, "kind": c.kind, "price": c.price} for c in d.cands],
            "features": [[round(float(x), 6) for x in f_all[i, j]] for j in range(k)],
            "score": [round(float(x), 6) for x in sc[i, :k]],
        })
    with open(os.path.join(args.out, "feature-parity.json"), "w", encoding="utf-8") as fh:
        json.dump(parity, fh, ensure_ascii=False)
    print(f"wrote {os.path.join(args.out, 'model.json')} and feature-parity.json ({len(ds)} decisions)")
    top = np.argsort(-np.abs(w_raw))[:12]
    print("largest raw weights: " + ", ".join(f"{names[j]} {w_raw[j]:+.3f}" for j in top))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
