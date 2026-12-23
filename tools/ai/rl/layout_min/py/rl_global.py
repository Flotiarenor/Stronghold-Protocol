"""Full-chain RL fine-tune for the global three-head policy.

Selection is sampled by base-group count, positions by sampling without replacement
from legal tiles, directions by 4-way sampling.  A BC anchor term keeps the policy
near the human-layout initialization while REINFORCE optimizes exact-env reward.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import random
import time
from pathlib import Path

import torch
import torch.nn.functional as F

from min_env import MinPool
from min_model import ModelCfg, collate_states, ordered_pieces, TILES, DIRS
from global_model import GlobalLayoutPolicy
from bc_min import make_targets, pad_targets, decode_layouts
from min_rl import reward_of, target_layers

ROOT = Path(__file__).resolve().parents[5]


def sample_layouts(model, s, b, K, selected_mask, units, tiles, device, temperature=1.0, greedy=False):
    """Sample K layouts for one state using already-encoded batch of K copies."""
    legal = b['legal_mask']; ordered = ordered_pieces(s); N = len(ordered)
    sel_logits = model.select_logits(units)
    gids = b['unit_group']
    selected = torch.zeros((K, N), dtype=torch.bool, device=device)
    lp_sel = torch.zeros(K, device=device)
    chosen_lists = []
    caps = b['cap']
    for bi in range(K):
        groups = {}
        for ui in range(N):
            if bool(b['unit_mask'][bi, ui]):
                groups.setdefault(int(gids[bi, ui].item()), []).append(ui)
        remaining = int(caps[bi].item())
        chosen = []
        for gid in sorted(groups):
            if remaining <= 0:
                break
            inds = groups[gid]
            z = sel_logits[bi, inds].detach().clone()
            order = torch.argsort(z, descending=True)
            inds_sorted = [inds[j] for j in order.tolist()]
            zs = z[order].tolist()
            maxm = min(len(inds_sorted), remaining)
            u = [0.0]
            acc = 0.0
            for j in range(maxm):
                acc += float(zs[j])
                u.append(acc / max(1.0, temperature))
            u = torch.tensor(u, dtype=torch.float32, device=device)
            probs = torch.softmax(u, dim=0)
            if greedy:
                m = int(torch.argmax(probs).item())
            else:
                m = int(torch.multinomial(probs, 1).item())
            lp_sel[bi] = lp_sel[bi] + torch.log_softmax(u, dim=0)[m]
            chosen.extend(inds_sorted[:m])
            remaining -= m
        selected[bi, chosen] = True
        chosen_lists.append(chosen)
    _counts, bctx = model.bond_context(b, selected)
    poses = model.position_logits(units, tiles, bctx)  # [K,N,36]
    layouts = []
    logps = []
    for bi in range(K):
        chosen = chosen_lists[bi]
        used = set()
        tile_for_dir = [0] * N
        placed = []
        lp = lp_sel[bi]
        for ui in chosen:
            avail = legal[bi, ui].clone()
            for t in used:
                avail[t] = False
            if not bool(avail.any()):
                continue
            a = poses[bi, ui, avail] / max(1e-6, temperature)
            if greedy:
                ti = int(torch.argmax(a).item())
            else:
                ti = int(torch.multinomial(torch.softmax(a, dim=0), 1).item())
            lp = lp + torch.log_softmax(a, dim=0)[ti]
            # map masked index back to tile id
            tile_ids_avail = torch.where(avail)[0]
            tile = int(tile_ids_avail[ti].item())
            used.add(tile); tile_for_dir[ui] = tile; placed.append(ui)
        if placed:
            tidx = torch.tensor([tile_for_dir], dtype=torch.long, device=device)
            dl = model.direction_logits(units[bi:bi + 1], tiles[bi:bi + 1], bctx[bi:bi + 1], tidx)[0]
            for ui in placed:
                dlog = dl[ui] / max(1e-6, temperature)
                if greedy:
                    d = int(torch.argmax(dlog).item())
                else:
                    d = int(torch.multinomial(torch.softmax(dlog, dim=0), 1).item())
                lp = lp + torch.log_softmax(dlog, dim=0)[d]
                r, c = TILES[tile_for_dir[ui]]
                layouts.append({'uid': ordered[ui]['uid'], 'row': r, 'col': c, 'dir': DIRS[d]})
        layouts.append(lp)
    ret_layouts = [x for x in layouts if isinstance(x, dict)]
    lps = [x for x in layouts if not isinstance(x, dict)]
    # The above interleaves dicts/floats; rebuild in per-sample order cleanly.
    ret_layouts = []
    lps = []
    # Re-run the light decoding records from chosen_lists using the sampled data is not
    # recoverable here, so this function is replaced below by a cleaner per-sample loop.
    raise RuntimeError('unreachable: use sample_one')


def sample_one(model, s, b, units, tiles, device, temperature=1.0, greedy=False):
    """Sample one layout for a single-state batch (B=1). Returns (layout, logprob tensor)."""
    ordered = ordered_pieces(s); N = len(ordered)
    sel_logits = model.select_logits(units)[0]
    gids = b['unit_group'][0]
    groups = {}
    for ui in range(N):
        if bool(b['unit_mask'][0, ui]):
            groups.setdefault(int(gids[ui].item()), []).append(ui)
    remaining = int(b['cap'][0].item())
    chosen = []
    lp = torch.tensor(0.0, device=device)
    gc_logits, _gsizes = model.group_count_logits(b, units)  # [1,G,4]
    gc_logits = gc_logits[0]
    for gid in sorted(groups):
        if remaining <= 0:
            break
        inds = groups[gid]
        z = sel_logits[inds].detach()
        order = torch.argsort(z, descending=True)
        inds_sorted = [inds[j] for j in order.tolist()]
        maxm = min(len(inds_sorted), remaining)
        gi = int(gid) - 1
        if 0 <= gi < gc_logits.size(0):
            u = gc_logits[gi, :maxm + 1] / max(1e-6, temperature)
        else:
            u = torch.tensor([0.0] * (maxm + 1), dtype=torch.float32, device=device)
        probs = torch.softmax(u, dim=0)
        m = int(torch.argmax(probs).item()) if greedy else int(torch.multinomial(probs, 1).item())
        lp = lp + torch.log_softmax(u, dim=0)[m]
        chosen.extend(inds_sorted[:m]); remaining -= m
    selected = torch.zeros((1, N), dtype=torch.bool, device=device)
    selected[0, chosen] = True
    _c, bctx = model.bond_context(b, selected)
    poses = model.position_logits(units, tiles, bctx)[0]
    legal = b['legal_mask'][0]
    used = set(); tile_for_dir = [0] * N; placed = []
    layout = []
    for ui in chosen:
        avail = legal[ui].clone()
        for t in used:
            avail[t] = False
        if not bool(avail.any()):
            continue
        a = poses[ui, avail] / max(1e-6, temperature)
        ti = int(torch.argmax(a).item()) if greedy else int(torch.multinomial(torch.softmax(a, dim=0), 1).item())
        lp = lp + torch.log_softmax(a, dim=0)[ti]
        tile = int(torch.where(avail)[0][ti].item())
        used.add(tile); tile_for_dir[ui] = tile; placed.append(ui)
    if placed:
        tidx = torch.tensor([tile_for_dir], dtype=torch.long, device=device)
        dl = model.direction_logits(units, tiles, bctx, tidx)[0]
        for ui in placed:
            dlog = dl[ui] / max(1e-6, temperature)
            d = int(torch.argmax(dlog).item()) if greedy else int(torch.multinomial(torch.softmax(dlog, dim=0), 1).item())
            lp = lp + torch.log_softmax(dlog, dim=0)[d]
            r, c = TILES[tile_for_dir[ui]]
            layout.append({'uid': ordered[ui]['uid'], 'row': r, 'col': c, 'dir': DIRS[d]})
    return layout, lp


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seeds', default='1011,1012,1018,1022,1025,1035,1036,1037,1041,1080,1085,1086,1129,1263,1432')
    ap.add_argument('--rounds', default='5,6,7,8,9,10,11,12,13')
    ap.add_argument('--states', default=','.join(str(i) for i in range(135)))
    ap.add_argument('--eval-states', default='')
    ap.add_argument('--workers', type=int, default=24)
    ap.add_argument('--remote-tcp', default='')
    ap.add_argument('--remote-workers', type=int, default=0)
    ap.add_argument('--chunk-size', type=int, default=2)
    ap.add_argument('--iters', type=int, default=20)
    ap.add_argument('--k', type=int, default=16)
    ap.add_argument('--lr', type=float, default=1e-5)
    ap.add_argument('--anchor-weight', type=float, default=0.5)
    ap.add_argument('--leak-weight', type=float, default=2000.0)
    ap.add_argument('--layer-weight', type=float, default=1.0)
    ap.add_argument('--air-weight', type=float, default=0.0)
    ap.add_argument('--demo-weight', type=float, default=0.0)
    ap.add_argument('--bridge-weight', type=float, default=0.0)
    ap.add_argument('--bridge-demo-weight', type=float, default=0.0)
    ap.add_argument('--bond-weight', type=float, default=0.0)
    ap.add_argument('--temp', type=float, default=1.0)
    ap.add_argument('--eval-every', type=int, default=10)
    ap.add_argument('--d', type=int, default=48)
    ap.add_argument('--layers', type=int, default=2)
    ap.add_argument('--heads', type=int, default=4)
    ap.add_argument('--ffn', type=int, default=96)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--init-ckpt', required=True)
    ap.add_argument('--save-every', type=int, default=0)
    ap.add_argument('--out', default=str(ROOT / 'tools/ai/rl/out/layout-min/rl-global.json'))
    ap.add_argument('--ckpt', default='')
    ap.add_argument('--log', default='')
    args = ap.parse_args()
    torch.manual_seed(args.seed); random.seed(args.seed)
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    train_idxs = [int(x) for x in args.states.split(',') if x]
    eval_idxs = [int(x) for x in args.eval_states.split(',') if x] or train_idxs
    idxs = sorted(set(train_idxs) | set(eval_idxs))
    log_path = Path(args.log) if args.log else Path(args.out).with_suffix('.log')
    log_path.parent.mkdir(parents=True, exist_ok=True)
    lf = open(log_path, 'w', encoding='utf8', buffering=1)
    def log(x=''):
        print(x, flush=True); lf.write(str(x) + '\n'); lf.flush()
    pool = MinPool(workers=args.workers, remote_tcp=args.remote_tcp, remote_workers=args.remote_workers,
                   chunk_size=args.chunk_size)
    ready = await pool.start(idxs, args.seeds, args.rounds)
    states = await pool.states(); by = {s['idx']: s for s in states}
    train_states = [by[i] for i in train_idxs if i in by]
    eval_states = [by[i] for i in eval_idxs if i in by]
    cfg = ModelCfg(d_model=args.d, n_layers=args.layers, n_heads=args.heads, ffn=args.ffn, dropout=0.0)
    from global_model import GlobalLayoutPolicy
    model = GlobalLayoutPolicy(ready['dims'], cfg).to(device)
    ck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
    model.load_state_dict(ck['state_dict'], strict=False)
    opt = torch.optim.Adam(model.parameters(), lr=args.lr)
    # Teacher batch for BC anchor.
    tb = collate_states(train_states, ready['dims'], device)
    tsel, ttile, tdir = pad_targets(make_targets(train_states), device)
    log(f"ready train={len(train_states)} eval={len(eval_states)} workers={len(pool.workers)} params={sum(p.numel() for p in model.parameters())}")
    history = []
    t0 = time.time()
    for it in range(1, args.iters + 1):
        print(f"训练 {it}/{args.iters}", flush=True)
        groups = {}; logps = []
        model.eval()
        for s in train_states:
            bl = []; lps = []
            for _ in range(args.k):
                b1 = collate_states([s], ready['dims'], device)
                with torch.no_grad():
                    units, tiles, _g = model.encode_global(b1)
                lay, lp = sample_one(model, s, b1, units, tiles, device, temperature=args.temp, greedy=False)
                bl.append(lay); lps.append(lp)
            groups[s['idx']] = bl
            logps.append(torch.stack(lps))
        res = await pool.rollout_groups(groups)
        losses = []
        stats = []
        for s, lp in zip(train_states, logps):
            ms = res[s['idx']]
            rw = torch.tensor([reward_of(m, args.leak_weight, args.layer_weight, args.air_weight,
                                         args.demo_weight, args.bridge_weight, args.bridge_demo_weight,
                                         args.bond_weight) for m in ms], dtype=torch.float32, device=device)
            adv = (rw - rw.mean()) / (rw.std(unbiased=False) + 1e-6) if len(rw) > 1 else rw * 0
            loss = -(adv * lp).mean()
            losses.append(loss)
        policy_loss = torch.stack(losses).mean()
        model.train(); opt.zero_grad()
        bc = model.forward_bc(tb, tsel, ttile, tdir, bond_weight=0.0)
        loss = policy_loss + args.anchor_weight * bc['loss']
        loss.backward(); gn = torch.nn.utils.clip_grad_norm_(model.parameters(), 5.0); opt.step()
        allm = [m for s in train_states for m in res[s['idx']]]
        leaks = sum(int(m.get('leaks', 0) or 0) for m in allm if not m.get('error'))
        zero = sum(int(m.get('leaks', 0) or 0) == 0 for m in allm)
        log(f"iter {it}/{args.iters} policy={policy_loss.item():.3f} bc={bc['loss'].item():.3f} loss={loss.item():.3f} gn={gn:.2f} leaks={leaks}/{len(allm)} zero={zero} env_s={time.time()-t0:.1f}")
        history.append({'iter': it, 'policy_loss': float(policy_loss.item()), 'bc_loss': float(bc['loss'].item()),
                        'leaks': leaks, 'rollouts': len(allm), 'zero': zero})
        if args.save_every > 0 and it % args.save_every == 0:
            ckpt = Path(args.ckpt) if args.ckpt else Path(args.out).with_suffix('.pt')
            torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': ready['dims'],
                        'state_dict': model.state_dict(), 'iteration': it}, ckpt)
            log(f"# saved {ckpt} at {it}")
        if args.eval_every > 0 and (it % args.eval_every == 0 or it == args.iters):
            # deterministic group-aware decode
            from bc_min import decode_layouts
            lays, _recs = decode_layouts(model, eval_states, ready['dims'], device, use_group_head=True)
            er = await pool.rollout_groups({s['idx']: [lay] for s, lay in zip(eval_states, lays)})
            el = sum(int(er[s['idx']][0].get('leaks', 0) or 0) for s in eval_states)
            ez = sum(int(er[s['idx']][0].get('leaks', 0) or 0) == 0 for s in eval_states)
            log(f"eval iter={it} leaks={el} zero={ez} n={len(eval_states)}")
            history[-1].update({'eval_leaks': el, 'eval_zero': ez})
    out = {'config': vars(args), 'dims': ready['dims'], 'params': sum(p.numel() for p in model.parameters()),
           'history': history, 'wall_s': round(time.time() - t0, 2)}
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding='utf8')
    await pool.close(); lf.close()


if __name__ == '__main__':
    asyncio.run(main())
