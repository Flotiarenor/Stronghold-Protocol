"""Position/direction-only REINFORCE with fixed selected UIDs and exact simulator reward.

Frozen: encoder, selector_query, bond_proj, select_head, group_count_head, bond_pred_head, etc.
Trainable: pos_unit, pos_tile, dir_head only.
Selection is FIXED to each state's heuristicSelected.chessUids (fallback heuristicLayout uids);
no group_count/select sampling, no heuristic-layout BC/CE/anchor, no human layout labels.
Positions: sequential sampling without replacement over legal free tiles (MRV order).
Directions: 4-way sampling given sampled tiles. Reward: leaks/zero/layers (+ underfill guard).
Data: heuristic-granted (B-local cached serve_clear) + clear ABYSS (B20 + A remote16 via batch).
"""
from __future__ import annotations

import argparse, asyncio, json, random, sys, time
from pathlib import Path
import torch

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[5]
from min_env import MinPool
from min_model import ModelCfg, collate_states, ordered_pieces, TILES, DIRS
from global_model import GlobalLayoutPolicy
from bc_min import hungarian_max


def reward_pos(m, a):
    if not m or m.get('error'):
        return -50.0 * a.leak_weight
    leaks = float(m.get('leaks') or 0)
    under = max(0.0, float(m.get('underfill') or 0))
    r = -(a.leak_weight * leaks + a.leak_quad_weight * leaks * leaks) - a.underfill_penalty * under
    if leaks <= 0.0:
        r += a.zero_leak_bonus + a.layer_weight * float(m.get('layerGainSum') or 0)
    return r


def fixed_uids_of(s):
    hs = s.get('heuristicSelected')
    if isinstance(hs, dict) and isinstance(hs.get('chessUids'), list) and hs['chessUids']:
        return [int(u) for u in hs['chessUids']], 'heuristicSelected'
    return [int(p['uid']) for p in s.get('heuristicLayout') or []], 'heuristicLayout'


def prepare_info(s, model, dims, device):
    b = collate_states([s], dims, device)
    with torch.no_grad():
        units, tiles, _g = model.encode_global(b)
        ordered = ordered_pieces(s)
        uid_to_i = {int(p['uid']): i for i, p in enumerate(ordered)}
        uids, src = fixed_uids_of(s)
        chosen = [uid_to_i[u] for u in uids if u in uid_to_i]
        N = len(ordered)
        selected = torch.zeros((1, N), dtype=torch.bool, device=device)
        selected[0, chosen] = True
        _c, bctx = model.bond_context(b, selected)
        legal = b['legal_mask'][0].detach()
        # MRV order: fewer legal tiles first (reduces blocking in sequential sampling).
        chosen = sorted(chosen, key=lambda ui: int(legal[ui].sum().item()))
    return {'s': s, 'idx': int(s['idx']), 'seed': int(s['seed']), 'round': int(s['round']),
            'ordered': ordered, 'uid_to_i': uid_to_i, 'fixed_uids': sorted(uids), 'fixed_src': src,
            'chosen': chosen, 'units': units.detach(), 'tiles': tiles.detach(), 'bctx': bctx.detach(), 'legal': legal}


def sample_fixed(info, model, device, K, temperature=1.0):
    units, tiles, bctx, legal, chosen, ordered = info['units'], info['tiles'], info['bctx'], info['legal'], info['chosen'], info['ordered']
    poses = model.position_logits(units, tiles, bctx)[0]  # [N,36], with grad
    N = units.size(1)
    layouts, lps = [], []
    for _k in range(K):
        used = set(); tile_for_dir = [0] * N; placed = []
        lp = torch.tensor(0.0, device=device)
        for ui in chosen:
            avail = legal[ui].clone()
            for t in used:
                avail[t] = False
            if not bool(avail.any()):
                continue
            a = poses[ui, avail] / max(1e-6, temperature)
            ls = torch.log_softmax(a, dim=0)
            ti = int(torch.multinomial(torch.exp(ls.detach()), 1).item())
            lp = lp + ls[ti]
            tile = int(torch.where(avail)[0][ti].item())
            used.add(tile); tile_for_dir[ui] = tile; placed.append(ui)
        lay = []
        if placed:
            tidx = torch.tensor([tile_for_dir], dtype=torch.long, device=device)
            dl = model.direction_logits(units, tiles, bctx, tidx)[0]
            for ui in placed:
                dlog = dl[ui] / max(1e-6, temperature)
                ls = torch.log_softmax(dlog, dim=0)
                d = int(torch.multinomial(torch.exp(ls.detach()), 1).item())
                lp = lp + ls[d]
                r, c = TILES[tile_for_dir[ui]]
                lay.append({'uid': ordered[ui]['uid'], 'row': r, 'col': c, 'dir': DIRS[d]})
        layouts.append(lay); lps.append(lp)
    return layouts, lps


@torch.no_grad()
def decode_fixed(info, model, device):
    units, tiles, bctx, legal, chosen, ordered = info['units'], info['tiles'], info['bctx'], info['legal'], info['chosen'], info['ordered']
    poses = model.position_logits(units, tiles, bctx)[0]
    score = [[float(poses[ui, ti].item()) if bool(legal[ui, ti]) else -1e9 for ti in range(36)] for ui in chosen]
    assign = hungarian_max(score) if chosen else []
    N = units.size(1); tfd = [0] * N
    for ui, ti in zip(chosen, assign):
        if ti >= 0:
            tfd[ui] = ti
    dl = model.direction_logits(units, tiles, bctx, torch.tensor([tfd], dtype=torch.long, device=device))[0]
    lay = []
    for ui, ti in zip(chosen, assign):
        if ti < 0 or not bool(legal[ui, ti]):
            continue
        d = int(torch.argmax(dl[ui]).item())
        r, c = TILES[ti]
        lay.append({'uid': ordered[ui]['uid'], 'row': r, 'col': c, 'dir': DIRS[d]})
    return lay


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--iters', type=int, default=6)
    ap.add_argument('--k', type=int, default=4)
    ap.add_argument('--lr', type=float, default=3e-5)
    ap.add_argument('--temp', type=float, default=1.0)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--init-ckpt', default=str(HERE.parents[1] / 'out' / 'layout-min' / 'bc-global-all117-skillfix-v3.pt'))
    ap.add_argument('--out', default=str(HERE.parents[1] / 'out' / 'layout-min' / 'position-only-v1.json'))
    ap.add_argument('--ckpt', default=str(HERE.parents[1] / 'out' / 'layout-min' / 'position-only-v1.pt'))
    ap.add_argument('--best-ckpt', default=str(HERE.parents[1] / 'out' / 'layout-min' / 'position-only-v1-best.pt'))
    ap.add_argument('--log', default='')
    ap.add_argument('--clear-workers', type=int, default=20)
    ap.add_argument('--clear-remote-tcp', default='127.0.0.1:9322')
    ap.add_argument('--clear-remote-workers', type=int, default=16)
    ap.add_argument('--clear-chunk', type=int, default=2)
    ap.add_argument('--granted-workers', type=int, default=12)
    ap.add_argument('--granted-chunk', type=int, default=2)
    ap.add_argument('--clear-val-seeds', default='1083,1222')
    ap.add_argument('--granted-val-seeds', default='1123,1134,1135')
    ap.add_argument('--sources', default='clear,granted')
    ap.add_argument('--w-clear', type=float, default=0.35)
    ap.add_argument('--w-granted', type=float, default=0.65)
    ap.add_argument('--leak-weight', type=float, default=1000.0)
    ap.add_argument('--leak-quad-weight', type=float, default=300.0)
    ap.add_argument('--zero-leak-bonus', type=float, default=1000.0)
    ap.add_argument('--layer-weight', type=float, default=1.0)
    ap.add_argument('--underfill-penalty', type=float, default=500.0)
    ap.add_argument('--eval-every', type=int, default=1)
    ap.add_argument('--save-every', type=int, default=1)
    ap.add_argument('--max-clear-train', type=int, default=0)
    ap.add_argument('--max-granted-train', type=int, default=0)
    args = ap.parse_args()
    torch.manual_seed(args.seed); random.seed(args.seed)
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    log_path = Path(args.log) if args.log else Path(args.out).with_suffix('.log')
    lf = open(log_path, 'w', encoding='utf8', buffering=1)
    def log(x=''):
        print(x, flush=True); lf.write(str(x) + '\n'); lf.flush()
    sources = [x.strip() for x in args.sources.split(',') if x.strip()]
    t0 = time.time()
    pools, train_info, val_info, dims_all = {}, {}, {}, None
    # --- clear ABYSS pool (B20 local + A16 remote) ---
    if 'clear' in sources:
        clear_rows = [json.loads(l) for l in open(HERE.parents[1] / 'out' / 'heuristic-clear' / 'cleared-states-r5-r13.jsonl', encoding='utf8') if l.strip()]
        clear_idxs = [int(r['idx']) for r in clear_rows]
        pc = MinPool(workers=args.clear_workers, remote_tcp=args.clear_remote_tcp, remote_workers=args.clear_remote_workers,
                     chunk_size=args.clear_chunk, dataset='heuristic-clear-abyss')
        rc = await pc.start(clear_idxs, '1011', '5')
        stc = await pc.states(); byc = {int(s['idx']): s for s in stc}
        dims_all = rc['dims']; pools['clear'] = pc
        cv = {int(x) for x in args.clear_val_seeds.split(',') if x}
        tr = [s for s in stc if int(s['seed']) not in cv]; va = [s for s in stc if int(s['seed']) in cv]
        if args.max_clear_train: tr = tr[:args.max_clear_train]
        train_info['clear'] = [prepare_info(s, None, dims_all, device) if False else s for s in tr]
        val_info['clear'] = va
        log(f"clear pool ready: workers={len(pc.workers)} (local={args.clear_workers}, remote={args.clear_remote_workers}) states={len(stc)} train={len(tr)} val={len(va)} cacheStates={getattr(pc,'cacheStates',None)}")
    # --- granted pool (B-local cached serve_clear) ---
    if 'granted' in sources:
        gr_rows = [json.loads(l) for l in open(HERE.parents[1] / 'out' / 'heuristic-clear-granted' / 'cleared-states-r5-r13.jsonl', encoding='utf8') if l.strip()]
        gr_idxs = [int(r['idx']) for r in gr_rows]
        pg = MinPool(workers=args.granted_workers, remote_tcp='', remote_workers=0, chunk_size=args.granted_chunk, dataset='heuristic-granted')
        rg = await pg.start(gr_idxs, '1011', '5')
        stg = await pg.states(); byg = {int(s['idx']): s for s in stg}
        dims_all = rg['dims']; pools['granted'] = pg
        gv = {int(x) for x in args.granted_val_seeds.split(',') if x}
        tr = [s for s in stg if int(s['seed']) not in gv]; va = [s for s in stg if int(s['seed']) in gv]
        if args.max_granted_train: tr = tr[:args.max_granted_train]
        train_info['granted'] = tr
        val_info['granted'] = va
        log(f"granted pool ready: workers={len(pg.workers)} (local={args.granted_workers}) states={len(stg)} train={len(tr)} val={len(va)} cacheStates={getattr(pg,'cacheStates',None)}")
    cfg = ModelCfg(d_model=48, n_layers=2, n_heads=4, ffn=96, dropout=0.0)
    model = GlobalLayoutPolicy(dims_all, cfg).to(device)
    ck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
    model.load_state_dict(ck['state_dict'], strict=False)
    # freeze all except pos_unit / pos_tile / dir_head
    trainable_names = []
    for n, p in model.named_parameters():
        is_train = n.startswith('pos_unit.') or n.startswith('pos_tile.') or n.startswith('dir_head.')
        p.requires_grad = is_train
        if is_train: trainable_names.append(n)
    trainable = [p for p in model.parameters() if p.requires_grad]
    init_sd = {k: v.detach().clone().cpu() for k, v in model.state_dict().items()}
    log(f"dims={dims_all} trainable={sum(p.numel() for p in trainable)} params ({','.join(trainable_names)}); frozen={sum(p.numel() for p in model.parameters()) - sum(p.numel() for p in trainable)}")
    # prepare cached info per state
    for src in sources:
        train_info[src] = [prepare_info(s, model, dims_all, device) for s in train_info[src]]
        val_info[src] = [prepare_info(s, model, dims_all, device) for s in val_info[src]]
    log('fixed selection: source=heuristicSelected.chessUids; fixed_src_counts train=' + str({src: {x: sum(1 for i in train_info[src] if i['fixed_src'] == x) for x in ('heuristicSelected','heuristicLayout')} for src in sources}))
    opt = torch.optim.Adam(trainable, lr=args.lr)
    history = []
    best = None
    def save_ckpt(path, it):
        torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': dims_all,
                    'state_dict': model.state_dict(), 'iteration': it, 'trainable': trainable_names,
                    'fixed_selection': 'heuristicSelected.chessUids', 'position_only': True}, path)

    async def evaluate(it):
        model.eval()
        out = {}
        for src in sources:
            infos = val_info[src]
            lays = [decode_fixed(info, model, device) for info in infos]
            groups = {info['idx']: [lay, info['s'].get('heuristicLayout') or []] for info, lay in zip(infos, lays)}
            er = await pools[src].rollout_groups(groups)
            mr = [er[info['idx']][0] for info in infos]; hr = [er[info['idx']][1] for info in infos]
            ml = [int(r.get('leaks', 0) or 0) for r in mr]; hl = [int(r.get('leaks', 0) or 0) for r in hr]
            out[src] = {
                'n': len(infos), 'leaks': sum(ml), 'zero': sum(1 for x in ml if x == 0),
                'underfill_states': sum(1 for r in mr if int(r.get('underfill') or 0) > 0),
                'underfill_sum': sum(int(r.get('underfill') or 0) for r in mr),
                'bond_mean': sum(float(r.get('bondTierBonus') or 0) for r in mr) / max(1, len(mr)),
                'heur_leaks': sum(hl), 'heur_zero': sum(1 for x in hl if x == 0),
                'win': sum(1 for a, b in zip(ml, hl) if a < b), 'tie': sum(1 for a, b in zip(ml, hl) if a == b),
                'lose': sum(1 for a, b in zip(ml, hl) if a > b),
                'bad': sum(1 for r in mr if not r.get('ok', True)),
                'zero_gain': sum(1 for a, b in zip(ml, hl) if a == 0 and b > 0),
                'zero_lost': sum(1 for a, b in zip(ml, hl) if a > 0 and b == 0)}
        return out

    # init eval (zero-shot fixed-selection sanity: granted val 73/15, clear val 23/15 expected)
    init_eval = await evaluate(0)
    log('init fixed-selection eval: ' + json.dumps(init_eval))
    save_ckpt(args.ckpt, 0)
    best = {'key': (sum(init_eval[src]['leaks'] for src in sources), -sum(init_eval[src]['zero'] for src in sources)),
            'iter': 0, 'eval': init_eval}
    save_ckpt(args.best_ckpt, 0)
    for it in range(1, args.iters + 1):
        model.train()
        groups_by = {}; lps_by = {}
        for src in sources:
            groups = {}; lps_all = []
            for info in train_info[src]:
                lays, lps = sample_fixed(info, model, device, args.k, temperature=args.temp)
                groups[info['idx']] = lays; lps_all.append(torch.stack(lps))
            groups_by[src] = groups; lps_by[src] = lps_all
        # concurrent rollouts across sources (clear uses B+A pool; granted B-local cache)
        res_list = await asyncio.gather(*[pools[src].rollout_groups(groups_by[src]) for src in sources])
        res_by = dict(zip(sources, res_list))
        source_losses = []; iter_stats = {}
        for src in sources:
            res = res_by[src]; losses = []
            leaks_t = zero_t = under_n = under_s = 0; rew_sum = 0.0; rw_all = []; n_roll = 0; bad = 0
            for info, lp in zip(train_info[src], lps_by[src]):
                ms = res[info['idx']]
                rw = torch.tensor([reward_pos(m, args) for m in ms], dtype=torch.float32, device=device)
                adv = (rw - rw.mean()) / (rw.std(unbiased=False) + 1e-6) if len(rw) > 1 else rw * 0
                losses.append(-(adv * lp).mean())
                for m in ms:
                    if not m.get('ok', True): bad += 1
                    leaks_t += int(m.get('leaks') or 0); zero_t += int(int(m.get('leaks') or 0) == 0)
                    under_s += int(m.get('underfill') or 0); under_n += int(int(m.get('underfill') or 0) > 0)
                    rw_all.append(float(reward_pos(m, args))); n_roll += 1
            sl = torch.stack(losses).mean()
            source_losses.append((src, sl, args.w_clear if src == 'clear' else args.w_granted))
            iter_stats[src] = {'loss': float(sl.item()), 'leaks': leaks_t, 'zero': zero_t, 'underfill_states': under_n,
                               'underfill_sum': under_s, 'reward_mean': sum(rw_all) / max(1, n_roll), 'rollouts': n_roll, 'bad': bad}
        total_loss = sum(w * sl for _src, sl, w in source_losses)
        opt.zero_grad(); total_loss.backward()
        gn = torch.nn.utils.clip_grad_norm_(trainable, 5.0); opt.step()
        rec = {'iter': it, 'loss': float(total_loss.item()), 'gn': float(gn.item()),
               'lr': args.lr, 'wall_s': round(time.time() - t0, 2), 'source': iter_stats}
        if args.eval_every > 0 and (it % args.eval_every == 0 or it == args.iters):
            ev = await evaluate(it)
            rec['eval'] = ev
            key = sum(ev[src]['leaks'] for src in sources)
            zkey = sum(ev[src]['zero'] for src in sources)
            cand_key = (key, -zkey)
            tag = ''
            if best is None or cand_key < best['key']:
                best = {'key': cand_key, 'iter': it, 'eval': ev}
                save_ckpt(args.best_ckpt, it); tag = f" [best -> {args.best_ckpt}]"
            log(f"iter {it}/{args.iters} loss={rec['loss']:.4f} gn={rec['gn']:.2f} " + ' '.join(
                f"{src}: rew={iter_stats[src]['reward_mean']:.1f} leaks={iter_stats[src]['leaks']}/{iter_stats[src]['rollouts']} zero={iter_stats[src]['zero']} under={iter_stats[src]['underfill_states']} bad={iter_stats[src]['bad']}" for src in sources) +
                ' || eval ' + ' '.join(f"{src}: leaks={ev[src]['leaks']} zero={ev[src]['zero']} under={ev[src]['underfill_states']}/{ev[src]['underfill_sum']} bond={ev[src]['bond_mean']:.1f} WTL={ev[src]['win']}/{ev[src]['tie']}/{ev[src]['lose']} (heur {ev[src]['heur_leaks']}/{ev[src]['heur_zero']})" for src in sources) + tag)
        else:
            log(f"iter {it}/{args.iters} loss={rec['loss']:.4f} gn={rec['gn']:.2f} " + ' '.join(
                f"{src}: rew={iter_stats[src]['reward_mean']:.1f} leaks={iter_stats[src]['leaks']}/{iter_stats[src]['rollouts']} zero={iter_stats[src]['zero']} under={iter_stats[src]['underfill_states']} bad={iter_stats[src]['bad']}" for src in sources))
        history.append(rec)
        if args.save_every > 0 and it % args.save_every == 0:
            save_ckpt(args.ckpt, it)
    # final eval & checkpoint
    final_eval = await evaluate(args.iters)
    save_ckpt(args.ckpt, args.iters)
    sd = model.state_dict()
    frozen_diff = max([float((sd[k].detach().cpu() - init_sd[k]).abs().max().item()) for k in init_sd if not (k.startswith('pos_unit.') or k.startswith('pos_tile.') or k.startswith('dir_head.'))] or [0.0])
    frozen_ok = all(torch.equal(sd[k].detach().cpu(), init_sd[k]) for k in init_sd if not (k.startswith('pos_unit.') or k.startswith('pos_tile.') or k.startswith('dir_head.')))
    out = {'config': vars(args), 'trainable': trainable_names, 'params_trainable': sum(p.numel() for p in trainable),
           'frozen_unchanged': frozen_ok, 'frozen_max_diff': frozen_diff,
           'fixed_selection': 'heuristicSelected.chessUids', 'init_eval': init_eval, 'final_eval': final_eval,
           'best': None if best is None else {'iter': best['iter'], 'eval': best['eval']},
           'history': history, 'wall_s': round(time.time() - t0, 2), 'best_ckpt': args.best_ckpt if best else ''}
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding='utf8')
    log(f"final frozen_unchanged={frozen_ok} max_diff={frozen_diff} wall={out['wall_s']}s best_iter={None if best is None else best['iter']}")
    for src in sources:
        await pools[src].close()
    lf.close()


if __name__ == '__main__':
    asyncio.run(main())
