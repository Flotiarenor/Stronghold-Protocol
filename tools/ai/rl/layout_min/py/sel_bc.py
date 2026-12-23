"""Train only the base-group selection-count head from frozen encoder features.

Position and direction heads are not updated.  Validation is by held-out seeds.
"""
from __future__ import annotations
import argparse, asyncio, json, random, time
from pathlib import Path
import torch
import torch.nn.functional as F

from min_env import MinPool
from min_model import ModelCfg, collate_states, ordered_pieces
from global_model import GlobalLayoutPolicy
from bc_min import make_targets

ROOT = Path(__file__).resolve().parents[5]


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seeds', default='1011,1012,1018,1022,1025,1035,1036,1037,1041,1080,1085,1086,1129,1263,1432')
    ap.add_argument('--rounds', default='5,6,7,8,9,10,11,12,13')
    ap.add_argument('--states', default=','.join(str(i) for i in range(135)))
    ap.add_argument('--val-seeds', default='1011,1012,1025,1035,1036,1041')
    ap.add_argument('--workers', type=int, default=24)
    ap.add_argument('--epochs', type=int, default=5000)
    ap.add_argument('--lr', type=float, default=1e-3)
    ap.add_argument('--d', type=int, default=48)
    ap.add_argument('--layers', type=int, default=2)
    ap.add_argument('--heads', type=int, default=4)
    ap.add_argument('--ffn', type=int, default=96)
    ap.add_argument('--init-ckpt', required=True)
    ap.add_argument('--out', default=str(ROOT / 'tools/ai/rl/out/layout-min/sel-group-bc.json'))
    ap.add_argument('--ckpt', default='')
    ap.add_argument('--log', default='')
    args = ap.parse_args()
    torch.manual_seed(0); random.seed(0)
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    log_path = Path(args.log) if args.log else Path(args.out).with_suffix('.log')
    log_path.parent.mkdir(parents=True, exist_ok=True)
    lf = open(log_path, 'w', encoding='utf8', buffering=1)
    def log(x=''):
        print(x, flush=True); lf.write(str(x) + '\n'); lf.flush()
    idxs = [int(x) for x in args.states.split(',') if x]
    pool = MinPool(workers=args.workers)
    ready = await pool.start(idxs, args.seeds, args.rounds)
    states = await pool.states(); await pool.close()
    val_seeds = {int(x) for x in args.val_seeds.split(',') if x}
    cfg = ModelCfg(d_model=args.d, n_layers=args.layers, n_heads=args.heads, ffn=args.ffn, dropout=0.0)
    model = GlobalLayoutPolicy(ready['dims'], cfg).to(device)
    ck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
    model.load_state_dict(ck['state_dict'], strict=False)
    model.eval()
    for p in model.parameters(): p.requires_grad = False
    for p in model.group_count_head.parameters(): p.requires_grad = True
    train_emb, train_sizes, train_targets = [], [], []
    val_emb, val_sizes, val_targets = [], [], []
    # Cache frozen group features once.
    for s in states:
        b = collate_states([s], ready['dims'], device)
        with torch.no_grad():
            units, _tiles, _g = model.encode_global(b)
            emb, sizes = model.group_embeddings(b, units)
        sel = make_targets([s])[0]['sel']
        gids = b['unit_group'][0].tolist()
        gmax = max(gids) if gids else 0
        tgt = [0] * max(0, gmax)
        for i, x in enumerate(sel):
            if x and gids[i] > 0:
                tgt[gids[i] - 1] += 1
        tgt = torch.tensor(tgt, dtype=torch.long, device=device)
        tgt = tgt[:emb.size(1)]
        if int(s['seed']) in val_seeds:
            val_emb.append(emb[0]); val_sizes.append(sizes[0]); val_targets.append(tgt)
        else:
            train_emb.append(emb[0]); train_sizes.append(sizes[0]); train_targets.append(tgt)
    def pack(embs, sizes, tgts):
        # Per-state group count varies; pad to max groups.
        G = max([e.size(0) for e in embs] + [1])
        emb = torch.zeros((len(embs), G, embs[0].size(-1)), device=device)
        sz = torch.zeros((len(embs), G), device=device)
        tg = torch.zeros((len(embs), G), dtype=torch.long, device=device)
        msk = torch.zeros((len(embs), G), dtype=torch.bool, device=device)
        for i, (e, s, t) in enumerate(zip(embs, sizes, tgts)):
            k = e.size(0); emb[i, :k] = e; sz[i, :k] = s; tg[i, :k] = t; msk[i, :k] = True
        return emb, sz, tg, msk
    if not val_emb:
        # All-available-data run: there is no held-out seed.  Reuse the train pack
        # for monitoring only and clearly label it as an in-sample metric.
        val_emb = train_emb; val_sizes = train_sizes; val_targets = train_targets
        log('no val seeds -> validation metrics are in-sample')
    te, ts, tt, tm = pack(train_emb, train_sizes, train_targets)
    ve, vs, vt, vm = pack(val_emb, val_sizes, val_targets)
    log(f"states train={len(train_emb)} val={len(val_emb)} val_seeds={sorted(val_seeds)} groups={te.size(1)} params_group_head={sum(p.numel() for p in model.group_count_head.parameters())}")
    opt = torch.optim.Adam(model.group_count_head.parameters(), lr=args.lr)
    best = -1.0; best_state = None
    counts = torch.arange(4, device=device).view(1, 1, -1)
    for ep in range(1, args.epochs + 1):
        logits = model.group_count_head(te).masked_fill(counts > ts.unsqueeze(-1), -1e9)
        loss = F.cross_entropy(logits[tm], tt[tm])
        opt.zero_grad(); loss.backward(); opt.step()
        if ep % 200 == 0 or ep == 1 or ep == args.epochs:
            with torch.no_grad():
                lv = model.group_count_head(ve).masked_fill(counts > vs.unsqueeze(-1), -1e9)
                pred = lv.argmax(-1)
                acc = float((pred[vm] == vt[vm]).float().mean())
                mae = float((pred[vm] - vt[vm]).abs().float().mean())
                tl = float(loss.item())
                if acc > best:
                    best = acc; best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
            log(f"epoch {ep:5d}/{args.epochs} train_loss={tl:.4f} val_count_acc={acc:.4f} val_mae={mae:.4f}")
    if best_state is not None:
        model.load_state_dict(best_state)
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    ckpt = Path(args.ckpt) if args.ckpt else Path(args.out).with_suffix('.pt')
    torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': ready['dims'],
                'state_dict': model.state_dict(), 'group_head_val_acc': best,
                'train_states': len(train_emb), 'val_states': len(val_emb),
                'val_seeds': sorted(val_seeds)}, ckpt)
    Path(args.out).write_text(json.dumps({'val_count_acc': best, 'train_states': len(train_emb),
                                          'val_states': len(val_emb), 'val_seeds': sorted(val_seeds),
                                          'args': vars(args)}, ensure_ascii=False, indent=2), encoding='utf8')
    log(f"best val_count_acc={best:.4f} saved {ckpt}")


if __name__ == '__main__':
    asyncio.run(main())
