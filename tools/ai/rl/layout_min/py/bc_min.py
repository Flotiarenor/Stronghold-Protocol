"""Supervised behaviour cloning for the global three-head layout policy.

Targets come from the recorded human board for each state:
  selected = human board uids (unused pieces are bench)
  position = human (row,col) for selected pieces
  direction = human dir for selected pieces

No sequential placement order is used.  Position decoding uses a maximum-weight
assignment so two units can never occupy the same tile.
"""
from __future__ import annotations

import argparse
import asyncio
import json
import math
import random
import time
from pathlib import Path

import torch
import torch.nn.functional as F

from min_env import MinPool
from min_model import ModelCfg, collate_states, ordered_pieces, DIRS, TILES, N_TILES, N_DIRS
from global_model import GlobalLayoutPolicy
from min_rl import target_layers

ROOT = Path(__file__).resolve().parents[5]


def make_targets(states):
    rows = []
    for s in states:
        ordered = ordered_pieces(s)
        human = {int(p['uid']): (int(p['row']), int(p['col']), p['dir']) for p in s['human']}
        sel, tile, direc = [], [], []
        for p in ordered:
            uid = int(p['uid'])
            if uid in human:
                r, c, d = human[uid]
                sel.append(1)
                tile.append((r - 9) * 9 + (c - 2))
                direc.append(DIRS.index(d))
            else:
                sel.append(0)
                tile.append(0)
                direc.append(0)
        rows.append({'sel': sel, 'tile': tile, 'dir': direc})
    return rows


def pad_targets(rows, device):
    b = len(rows)
    n = max(1, max(len(r['sel']) for r in rows))
    sel = torch.zeros((b, n), dtype=torch.bool, device=device)
    tile = torch.zeros((b, n), dtype=torch.long, device=device)
    direc = torch.zeros((b, n), dtype=torch.long, device=device)
    for i, r in enumerate(rows):
        k = len(r['sel'])
        sel[i, :k] = torch.tensor(r['sel'], dtype=torch.bool, device=device)
        tile[i, :k] = torch.tensor(r['tile'], dtype=torch.long, device=device)
        direc[i, :k] = torch.tensor(r['dir'], dtype=torch.long, device=device)
    return sel, tile, direc


def hungarian_max(score):
    """Maximum-weight assignment for a rectangular score matrix (rows <= cols).

    score may contain very negative values for illegal entries.  Returns a column
    for each row.  Pure-Python O(n^2 m) Hungarian algorithm, n <= cap <= 8.
    """
    if not score:
        return []
    n = len(score)
    m = len(score[0])
    if n > m:
        raise ValueError('hungarian requires rows <= cols')
    # Cost = -score; compare only relative values, illegal scores are ~-1e9.
    cost = [[-float(score[i][j]) for j in range(m)] for i in range(n)]
    u = [0.0] * (n + 1)
    v = [0.0] * (m + 1)
    p = [0] * (m + 1)
    way = [0] * (m + 1)
    inf = float('inf')
    for i in range(1, n + 1):
        p[0] = i
        j0 = 0
        minv = [inf] * (m + 1)
        used = [False] * (m + 1)
        while True:
            used[j0] = True
            i0 = p[j0]
            delta = inf
            j1 = 0
            for j in range(1, m + 1):
                if not used[j]:
                    cur = cost[i0 - 1][j - 1] - u[i0] - v[j]
                    if cur < minv[j]:
                        minv[j] = cur
                        way[j] = j0
                    if minv[j] < delta:
                        delta = minv[j]
                        j1 = j
            for j in range(m + 1):
                if used[j]:
                    u[p[j]] += delta
                    v[j] -= delta
                else:
                    minv[j] -= delta
            j0 = j1
            if p[j0] == 0:
                break
        while True:
            j1 = way[j0]
            p[j0] = p[j1]
            j0 = j1
            if j0 == 0:
                break
    ans = [-1] * n
    for j in range(1, m + 1):
        if p[j] != 0:
            ans[p[j] - 1] = j - 1
    return ans


@torch.no_grad()
def decode_layouts(model, states, dims, device, oracle_selection=False, use_group_head=False):
    """Greedy global decode: threshold select -> Hungarian tiles -> argmax dirs."""
    model.eval()
    layouts = []
    records = []
    for s in states:
        b = collate_states([s], dims, device)
        units, tiles, _glob = model.encode_global(b)
        sel_logits = model.select_logits(units)[0]
        probs = torch.sigmoid(sel_logits)
        valid = b['unit_mask'][0]
        # Select sigmoid >= .5, capped at state cap; if none, take the highest one.
        if oracle_selection:
            human_uids = {int(p['uid']) for p in s['human']}
            chosen = torch.tensor([i for i, p in enumerate(ordered_pieces(s))
                                   if int(p['uid']) in human_uids], dtype=torch.long, device=device)
        else:
            # Identical copies of one base are interchangeable in the current observation.
            # Decode a count per base-group from the sum of copy probabilities, then pick
            # the highest-probability copies inside that group.
            gids = b['unit_group'][0].tolist()
            groups = {}
            for ui, gid in enumerate(gids):
                if bool(valid[ui]):
                    groups.setdefault(int(gid), []).append(ui)
            predicted_counts = None
            if use_group_head:
                gc_logits, _gsizes = model.group_count_logits(b, units)
                predicted_counts = torch.argmax(gc_logits[0], dim=-1).tolist()
            chosen_list = []
            for gid, inds in groups.items():
                if predicted_counts is not None and 0 <= int(gid) - 1 < len(predicted_counts):
                    m = int(predicted_counts[int(gid) - 1])
                else:
                    expected = sum(float(probs[i].item()) for i in inds)
                    m = int(round(expected))
                m = max(0, min(len(inds), m))
                order_g = sorted(inds, key=lambda i: float(probs[i].item()), reverse=True)
                chosen_list.extend(order_g[:m])
            chosen_list = sorted(chosen_list, key=lambda i: float(probs[i].item()), reverse=True)
            cap = int(b['cap'][0].item())
            chosen = torch.tensor(chosen_list[:cap], dtype=torch.long, device=device)
        cap = int(b['cap'][0].item())
        if len(chosen) > cap:
            order = chosen[torch.argsort(probs[chosen], descending=True)[:cap]]
            chosen = order
        selected = torch.zeros_like(valid)
        selected[chosen] = True
        _counts, bctx = model.bond_context(b, selected.unsqueeze(0))
        pos = model.position_logits(units, tiles, bctx)[0]
        legal = b['legal_mask'][0]
        # Build a selected-units x tiles score matrix; illegal entries are forbidden.
        sel_idx = chosen.tolist()
        score = []
        for ui in sel_idx:
            row = []
            for ti in range(N_TILES):
                row.append(float(pos[ui, ti].item()) if bool(legal[ui, ti]) else -1e9)
            score.append(row)
        assign = hungarian_max(score) if sel_idx else []
        n_units = int(units.size(1))
        tile_for_dir = [0] * n_units
        for ui, ti in zip(sel_idx, assign):
            if ti >= 0:
                tile_for_dir[ui] = ti
        dir_logits = model.direction_logits(units, tiles, bctx,
                                            torch.tensor([tile_for_dir], device=device))
        layout = []
        for ui, ti in zip(sel_idx, assign):
            if ti < 0 or not bool(legal[ui, ti]):
                continue
            d = int(torch.argmax(dir_logits[0, ui]).item())
            r, c = TILES[ti]
            layout.append({'uid': ordered_pieces(s)[ui]['uid'], 'row': r, 'col': c, 'dir': DIRS[d]})
        layouts.append(layout)
        records.append({'selected': len(sel_idx), 'placed': len(layout), 'prob_min': float(probs[chosen].min().item()) if len(chosen) else 0.0})
    return layouts, records


def layout_key(layout):
    return sorted((int(p['uid']), int(p['row']), int(p['col']), p['dir']) for p in layout)


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seeds', default='1018,1129,1263,1432,1036')
    ap.add_argument('--rounds', default='5,6,7,8,9,10,11,12,13')
    ap.add_argument('--states', default=','.join(str(i) for i in range(45)))
    ap.add_argument('--eval-states', default='')
    ap.add_argument('--workers', type=int, default=1)
    ap.add_argument('--remote-tcp', default='')
    ap.add_argument('--remote-workers', type=int, default=0)
    ap.add_argument('--chunk-size', type=int, default=0)
    ap.add_argument('--epochs', type=int, default=400)
    ap.add_argument('--eval-only', action='store_true')
    ap.add_argument('--use-group-head', action='store_true')
    ap.add_argument('--lr', type=float, default=1e-3)
    ap.add_argument('--bond-weight', type=float, default=0.3)
    ap.add_argument('--select-weight', type=float, default=1.0)
    ap.add_argument('--pos-weight', type=float, default=1.0)
    ap.add_argument('--dir-weight', type=float, default=1.0)
    ap.add_argument('--init-ckpt', default='')
    ap.add_argument('--d', type=int, default=48)
    ap.add_argument('--layers', type=int, default=2)
    ap.add_argument('--heads', type=int, default=4)
    ap.add_argument('--ffn', type=int, default=96)
    ap.add_argument('--dropout', type=float, default=0.0)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--out', default=str(ROOT / 'tools/ai/rl/out/layout-min/bc-global.json'))
    ap.add_argument('--ckpt', default='')
    ap.add_argument('--log', default='')
    args = ap.parse_args()
    torch.manual_seed(args.seed); random.seed(args.seed)
    import numpy as np
    np.random.seed(args.seed)
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    train_idxs = [int(x) for x in args.states.split(',') if x]
    eval_idxs = [int(x) for x in args.eval_states.split(',') if x] or train_idxs
    idxs = sorted(set(train_idxs) | set(eval_idxs))
    log_path = Path(args.log) if args.log else Path(args.out).with_suffix('.log')
    log_path.parent.mkdir(parents=True, exist_ok=True)
    logfh = open(log_path, 'w', encoding='utf8', buffering=1)
    def log(msg=''):
        print(msg, flush=True); logfh.write(str(msg) + '\n'); logfh.flush()
    pool = MinPool(workers=args.workers, remote_tcp=args.remote_tcp, remote_workers=args.remote_workers,
                   chunk_size=args.chunk_size)
    ready = await pool.start(idxs, args.seeds, args.rounds)
    states = await pool.states()
    by = {s['idx']: s for s in states}
    train_states = [by[i] for i in train_idxs if i in by]
    eval_states = [by[i] for i in eval_idxs if i in by]
    log(f"ready dims={ready['dims']} train={len(train_states)} eval={len(eval_states)} workers={len(pool.workers)}")
    cfg = ModelCfg(d_model=args.d, n_layers=args.layers, n_heads=args.heads, ffn=args.ffn, dropout=args.dropout)
    model = GlobalLayoutPolicy(ready['dims'], cfg).to(device)
    if args.init_ckpt:
        ck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
        model.load_state_dict(ck['state_dict'], strict=False)
        log(f"loaded weights {args.init_ckpt}")
    n_params = sum(p.numel() for p in model.parameters())
    log(f"params={n_params} device={device}")
    batch = collate_states(train_states, ready['dims'], device)
    tsel, ttile, tdir = pad_targets(make_targets(train_states), device)
    opt = torch.optim.Adam(model.parameters(), lr=args.lr)
    if not args.eval_only:
        for ep in range(1, args.epochs + 1):
            model.train(); opt.zero_grad()
            out = model.forward_bc(batch, tsel, ttile, tdir, bond_weight=args.bond_weight,
                                    select_weight=args.select_weight, pos_weight=args.pos_weight,
                                    dir_weight=args.dir_weight)
            loss = out['loss']; loss.backward()
            gn = torch.nn.utils.clip_grad_norm_(model.parameters(), 5.0)
            opt.step()
            if ep == 1 or ep % 20 == 0 or ep == args.epochs:
                log(f"epoch {ep:4d}/{args.epochs} loss={loss.item():.4f} sel={out['loss_select'].item():.4f} pos={out['loss_position'].item():.4f} dir={out['loss_direction'].item():.4f} bond={out['loss_bond'].item():.4f} gn={gn:.2f}")
    model.eval()
    with torch.no_grad():
        out = model.forward_bc(batch, tsel, ttile, tdir, bond_weight=args.bond_weight,
                                select_weight=args.select_weight, pos_weight=args.pos_weight,
                                dir_weight=args.dir_weight)
        units = out['units']; tiles = out['tiles']
        sel_logits = model.select_logits(units)
        _c, bctx = model.bond_context(batch, tsel)
        pos = model.position_logits(units, tiles, bctx)
        dlog = model.direction_logits(units, tiles, bctx, ttile)
        valid = batch['unit_mask']; selmask = tsel & valid
        sel_acc = ((sel_logits > 0).bool() == tsel).float()[valid].mean().item()
        pos_acc = (torch.argmax(pos.masked_fill(~batch['legal_mask'], -1e9), -1)[selmask] == ttile[selmask]).float().mean().item() if selmask.any() else 0
        dir_acc = (torch.argmax(dlog, -1)[selmask] == tdir[selmask]).float().mean().item() if selmask.any() else 0
        log(f"teacher sel_acc={sel_acc:.4f} pos_acc={pos_acc:.4f} dir_acc={dir_acc:.4f}")
    layouts, recs = decode_layouts(model, eval_states, ready['dims'], device, use_group_head=args.use_group_head)
    oracle_layouts, oracle_recs = decode_layouts(model, eval_states, ready['dims'], device, oracle_selection=True)
    exact = 0
    for s, lay in zip(eval_states, layouts):
        if layout_key(lay) == layout_key(s['human']):
            exact += 1
    oracle_exact = sum(layout_key(lay) == layout_key(s['human']) for s, lay in zip(eval_states, oracle_layouts))
    log(f"decoded exact_match={exact}/{len(eval_states)} selected_mean={sum(r['selected'] for r in recs)/max(1,len(recs)):.2f} placed_mean={sum(r['placed'] for r in recs)/max(1,len(recs)):.2f}")
    # Exact rollout evaluation against the human layout.
    groups = {s['idx']: [lay] for s, lay in zip(eval_states, layouts)}
    res = await pool.rollout_groups(groups)
    leaks = sum(res[s['idx']][0].get('leaks', 0) for s in eval_states)
    zero = sum(res[s['idx']][0].get('leaks', 0) == 0 for s in eval_states)
    targets = sum(target_layers(res[s['idx']][0]) for s in eval_states)
    groups_oracle = {s['idx']: [lay] for s, lay in zip(eval_states, oracle_layouts)}
    res_oracle = await pool.rollout_groups(groups_oracle)
    oracle_leaks = sum(res_oracle[s['idx']][0].get('leaks', 0) for s in eval_states)
    oracle_zero = sum(res_oracle[s['idx']][0].get('leaks', 0) == 0 for s in eval_states)
    human = await pool.rollout_groups({s['idx']: [s['human']] for s in eval_states})
    hleaks = sum(human[s['idx']][0].get('leaks', 0) for s in eval_states)
    hzero = sum(human[s['idx']][0].get('leaks', 0) == 0 for s in eval_states)
    log(f"rollout BC leaks={leaks} zero={zero} target={targets} | human leaks={hleaks} zero={hzero}")
    log(f"oracle-selection exact={oracle_exact}/{len(eval_states)} leaks={oracle_leaks} zero={oracle_zero} | human leaks={hleaks}")
    result = {'config': vars(args), 'params': n_params, 'dims': ready['dims'],
              'teacher': {'sel_acc': sel_acc, 'pos_acc': pos_acc, 'dir_acc': dir_acc},
              'exact_match': exact, 'oracle_exact_match': oracle_exact, 'oracle_rollout': {'leaks': oracle_leaks, 'zero': oracle_zero},
              'eval_n': len(eval_states), 'rollout': {'leaks': leaks, 'zero': zero, 'targetLayers': targets},
              'human_rollout': {'leaks': hleaks, 'zero': hzero},
              'layouts': {str(s['idx']): lay for s, lay in zip(eval_states, layouts)}}
    Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
    ckpt = Path(args.ckpt) if args.ckpt else Path(args.out).with_suffix('.pt')
    torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': ready['dims'],
                'state_dict': model.state_dict(), 'epochs': args.epochs}, ckpt)
    log(f"saved {args.out} / {ckpt}")
    await pool.close()
    logfh.close()


if __name__ == '__main__':
    asyncio.run(main())
