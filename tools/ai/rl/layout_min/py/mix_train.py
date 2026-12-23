"""Human + legacy-heuristic mixed BC / selection-head training.

Human teacher states (117, source=human, weight 1.0) come from MinPool/serve_min
(with teacher-overrides).  Heuristic states come from a JSONL export compatible
with MinPool's richState (pieces/tiles/bonds/enemies/global/cap/human); only
R5-R13 are used and their per-sample weight is low (default 0.15).

Two scopes:
  select : freeze encoder/position/direction, train select_head + group_count_head
  full   : train the whole GlobalLayoutPolicy (heuristic position/direction weight can be 0)

Held-out human seeds 1492,1483,1338 are always excluded from training and validation.
Validation here is either the human training set (in-sample fit) or a held-out
subset of heuristic *seeds* (synthetic validation, never human held-out).
"""
from __future__ import annotations
import argparse, asyncio, json, math, random, time
from pathlib import Path
import torch
import torch.nn.functional as F

from min_env import MinPool
from min_model import ModelCfg, collate_states, ordered_pieces, TILES, DIRS
from global_model import GlobalLayoutPolicy
from bc_min import make_targets, pad_targets

ROOT = Path(__file__).resolve().parents[5]
FORBIDDEN = {1492, 1483, 1338}
DEFAULT_SEEDS = '1011,1012,1018,1022,1025,1035,1036,1037,1041,1080,1085,1086,1129,1263,1432'
DEFAULT_ROUNDS = '5,6,7,8,9,10,11,12,13'


def log_to(path, x=''):
    print(x, flush=True)
    with open(path, 'a', encoding='utf8') as f:
        f.write(str(x) + '\n')


def normalize_extra_record(rec):
    """Return (state_dict, source, quality, seed, round) from a trainable JSONL line."""
    candidates = []
    for key in ('state',):
        if isinstance(rec.get(key), dict) and 'pieces' in rec[key]:
            candidates.append(rec[key])
    if 'pieces' in rec:
        candidates.append(rec)
    if not candidates:
        raise ValueError('record has no richState-like state with pieces: keys=' + str(list(rec.keys())[:20]))
    s = dict(candidates[0])
    meta = rec
    if 'human' not in s:
        h = meta.get('human')
        if h is None:
            h = s.get('placements', meta.get('placements'))
        if isinstance(h, dict) and 'placements' in h:
            h = h['placements']
        if h is not None:
            s['human'] = h
    if not isinstance(s.get('human'), list):
        raise ValueError('record missing human placements list')
    seed = int(s.get('seed', meta.get('seed')))
    rnd = int(s.get('round', meta.get('round')))
    source = s.get('source') or meta.get('source') or 'legacy-heuristic'
    quality = meta.get('quality') if isinstance(meta.get('quality'), dict) else s.get('quality')
    return s, str(source), quality, seed, rnd


def load_extra_states(path, rounds, max_states=0):
    rounds = set(rounds)
    states, skipped = [], {'forbidden_seed': 0, 'round': 0, 'source': 0, 'duplicate_seed_round': 0}
    seen = set()
    with open(path, encoding='utf8') as f:
        for ln, line in enumerate(f, 1):
            line = line.strip()
            if not line:
                continue
            rec = json.loads(line)
            s, source, quality, seed, rnd = normalize_extra_record(rec)
            if seed in FORBIDDEN:
                skipped['forbidden_seed'] += 1
                continue
            if rnd not in rounds:
                skipped['round'] += 1
                continue
            if source != 'legacy-heuristic':
                skipped['source'] += 1
                continue
            key = (seed, rnd)
            if key in seen:
                skipped['duplicate_seed_round'] += 1
                continue
            seen.add(key)
            s['seed'] = seed
            s['round'] = rnd
            s['source'] = source
            s['quality'] = quality or {}
            s['_raw_rec'] = None
            states.append(s)
            if max_states and len(states) >= max_states:
                break
    return states, skipped


def validate_states(states, dims, label):
    """Check dimensions and report states with placements outside model TILES/legal."""
    bad_dim = 0
    bad_targets = 0
    bad_states = []
    for s in states:
        ps = ordered_pieces(s)
        ok = True
        for p in ps:
            if len(p.get('features', [])) != dims['unit'] or len(p.get('legal', [])) != dims['tiles']:
                ok = False
        if len(s.get('global', [])) != dims['global'] or len(s.get('tiles', [])) != dims['tiles']:
            ok = False
        if not ok:
            bad_dim += 1
            continue
        human = {int(h['uid']): h for h in s.get('human', [])}
        nbad = 0
        for p in ps:
            uid = int(p['uid'])
            if uid in human:
                h = human[uid]
                tile = (int(h['row']) - 9) * 9 + (int(h['col']) - 2)
                if tile < 0 or tile >= dims['tiles'] or not bool(p['legal'][tile]):
                    nbad += 1
        if nbad:
            bad_targets += 1
            bad_states.append((s.get('seed'), s.get('round'), nbad))
    log_to(LOG, f"[validate:{label}] n={len(states)} bad_dim={bad_dim} states_with_illegal_or_out_of_grid_targets={bad_targets} examples={bad_states[:8]}")
    return bad_dim, bad_targets


def target_tensors(states, device):
    tsel, ttile, tdir = pad_targets(make_targets(states), device)
    return tsel, ttile, tdir


def group_targets(batch, tsel):
    gid = batch['unit_group']; valid = batch['unit_mask']
    maxg = int(gid.max().item()) if gid.numel() else 0
    tgt = torch.zeros((gid.size(0), maxg), dtype=torch.long, device=gid.device)
    if maxg > 0:
        m = tsel.bool() & valid & (gid > 0)
        rows, cols = torch.nonzero(m, as_tuple=True)
        tgt.index_put_((rows, gid[rows, cols] - 1), torch.ones_like(cols, dtype=torch.long), accumulate=True)
    return tgt


def compute_losses(model, batch, tsel, ttile, tdir, sw, pos_factor, dir_factor,
                   w_sel, w_gc, w_pos, w_dir, use_pos_dir=True, loss_scale=1.0):
    units, tiles, _ = model.encode_global(batch)
    valid = batch['unit_mask']
    B = units.size(0)
    sel_logits = model.select_logits(units)
    bce = F.binary_cross_entropy_with_logits(sel_logits, tsel.float(), reduction='none')
    sel_i = (bce * valid.float()).sum(1) / valid.float().sum(1).clamp(min=1)
    gc_logits, sizes = model.group_count_logits(batch, units)
    tgt = group_targets(batch, tsel)
    G = gc_logits.size(1)
    if G > 0:
        gc_t = tgt[:, :G].clamp(max=gc_logits.size(-1) - 1)
        gc_ce = F.cross_entropy(gc_logits.reshape(-1, gc_logits.size(-1)), gc_t.reshape(-1), reduction='none').view(B, G)
        gmask = (sizes > 0).float()
        gc_i = (gc_ce * gmask).sum(1) / gmask.sum(1).clamp(min=1)
    else:
        gc_i = sel_i * 0.0
    total_terms = w_sel * sel_i + w_gc * gc_i
    comp = {'sel': float(sel_i.detach().mean()), 'gc': float(gc_i.detach().mean())}
    if use_pos_dir:
        sel = tsel.bool() & valid
        _c, bctx = model.bond_context(batch, sel)
        pos_logits = model.position_logits(units, tiles, bctx)
        neg = torch.tensor(-1e9, dtype=pos_logits.dtype, device=pos_logits.device)
        pos_masked = pos_logits.masked_fill(~batch['legal_mask'], neg)
        tile_safe = ttile.clamp(0, dims_tiles - 1).long()
        pos_ce = F.cross_entropy(pos_masked.reshape(-1, dims_tiles), tile_safe.reshape(-1), reduction='none').view(B, units.size(1))
        # only supervise positions that are actually legal for this unit
        legal_target = torch.gather(batch['legal_mask'], 2, tile_safe.unsqueeze(-1)).squeeze(-1)
        pmask = (sel & legal_target).float()
        pos_i = (pos_ce * pmask).sum(1) / pmask.sum(1).clamp(min=1)
        dlog = model.direction_logits(units, tiles, bctx, ttile.long())
        dir_ce = F.cross_entropy(dlog.reshape(-1, dlog.size(-1)), tdir.long().reshape(-1), reduction='none').view(B, units.size(1))
        dir_i = (dir_ce * pmask).sum(1) / pmask.sum(1).clamp(min=1)
        total_terms = total_terms + pos_factor * (w_pos * pos_i) + dir_factor * (w_dir * dir_i)
        comp['pos'] = float(pos_i.detach().mean()); comp['dir'] = float(dir_i.detach().mean())
    loss = (sw * total_terms).sum() / sw.sum().clamp(min=1e-9) * loss_scale
    return loss, comp


@torch.no_grad()
def group_count_metrics(model, states, device, dims):
    if not states:
        return {}
    model.eval()
    batch = collate_states(states, dims, device)
    tsel, _, _ = pad_targets(make_targets(states), device)
    units, _tiles, _g = model.encode_global(batch)
    gc, sizes = model.group_count_logits(batch, units)
    pred = gc.argmax(-1)
    tgt = group_targets(batch, tsel)
    G = gc.size(1)
    tgt = tgt[:, :G]
    mask = sizes > 0
    eq = (pred == tgt) & mask
    n = max(1, int(mask.sum().item()))
    n_states = max(1, len(states))
    exact = ((eq.sum(1) == mask.sum(1)) & (mask.sum(1) > 0)).float().sum().item()
    # states with zero groups are not possible; count exact per state
    count_exact = exact / n_states
    group_acc = float(eq.sum().item()) / n
    mae = float((((pred - tgt).abs()) * mask).sum().item()) / n
    sel_tot_pred = (pred * mask).sum(1).float()
    sel_tot_tgt = (tgt * mask).sum(1).float()
    sel_total_acc = float(((sel_tot_pred - sel_tot_tgt).abs() < 0.5).float().mean().item())
    model.train()
    return {'count_exact': count_exact, 'group_acc': group_acc, 'count_mae': mae,
            'selected_total_acc': sel_total_acc, 'n_states': len(states),
            'mean_selected_pred': float(sel_tot_pred.mean().item()),
            'mean_selected_tgt': float(sel_tot_tgt.mean().item())}


async def main():
    global LOG, dims_tiles
    ap = argparse.ArgumentParser()
    ap.add_argument('--human-seeds', default=DEFAULT_SEEDS)
    ap.add_argument('--rounds', default=DEFAULT_ROUNDS)
    ap.add_argument('--states', default=','.join(str(i) for i in range(135)))
    ap.add_argument('--workers', type=int, default=20)
    ap.add_argument('--remote-tcp', default='')
    ap.add_argument('--remote-workers', type=int, default=0)
    ap.add_argument('--chunk-size', type=int, default=0)
    ap.add_argument('--human-cache', default='')
    ap.add_argument('--extra-states', default='')
    ap.add_argument('--extra-only-rounds', default='5,6,7,8,9,10,11,12,13')
    ap.add_argument('--extra-weight', type=float, default=0.15)
    ap.add_argument('--extra-pos-factor', type=float, default=0.0)
    ap.add_argument('--extra-dir-factor', type=float, default=0.0)
    ap.add_argument('--heur-loss-scale', type=float, default=0.0,
                    help='fixed divisor on heuristic loss; 0 = auto: initial human mean loss / initial heuristic mean loss (prevents OOD CE magnitude from swamping human gradients)')
    ap.add_argument('--human-weight', type=float, default=1.0)
    ap.add_argument('--heur-total-ratio', type=float, default=0.0,
                    help='if >0, cap total heuristic train weight at ratio * total human weight (effective per-state weight is logged)')
    ap.add_argument('--heur-val-seeds', default='',
                    help='heuristic seeds held out as synthetic validation; if empty use --heur-val-every')
    ap.add_argument('--heur-val-every', type=int, default=0,
                    help='if >0, every k-th sorted heuristic seed is validation (0 = no heuristic val)')
    ap.add_argument('--extra-max-states', type=int, default=0)
    ap.add_argument('--scope', choices=['select', 'full'], default='select')
    ap.add_argument('--epochs', type=int, default=500)
    ap.add_argument('--lr', type=float, default=1e-3)
    ap.add_argument('--w-sel', type=float, default=1.0)
    ap.add_argument('--w-gc', type=float, default=1.0)
    ap.add_argument('--w-pos', type=float, default=1.0)
    ap.add_argument('--w-dir', type=float, default=1.0)
    ap.add_argument('--d', type=int, default=48)
    ap.add_argument('--layers', type=int, default=2)
    ap.add_argument('--heads', type=int, default=4)
    ap.add_argument('--ffn', type=int, default=96)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--init-ckpt', required=True)
    ap.add_argument('--out', default=str(ROOT / 'tools/ai/rl/out/layout-min/bc-global-mix-v1.json'))
    ap.add_argument('--ckpt', default='')
    ap.add_argument('--log', default='')
    ap.add_argument('--log-every', type=int, default=50)
    ap.add_argument('--save-every', type=int, default=0)
    args = ap.parse_args()
    torch.manual_seed(args.seed); random.seed(args.seed)
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    log_path = Path(args.log) if args.log else Path(args.out).with_suffix('.log')
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text('', encoding='utf8')
    LOG = str(log_path)
    t0 = time.time()
    log_to(LOG, f"args={json.dumps(vars(args), ensure_ascii=False)}")

    # ---------- human states ----------
    idxs = [int(x) for x in args.states.split(',') if x]
    seeds = [int(x) for x in args.human_seeds.split(',') if x]
    rounds = [int(x) for x in args.rounds.split(',') if x]
    for sd in seeds:
        if sd in FORBIDDEN:
            raise RuntimeError(f'heldout seed {sd} is forbidden in human training seeds')
    if args.human_cache and Path(args.human_cache).exists():
        raw = json.loads(Path(args.human_cache).read_text(encoding='utf8'))
        human_states = raw['states'] if isinstance(raw, dict) else raw
        dims = raw['dims'] if isinstance(raw, dict) else None
        log_to(LOG, f"human states loaded from cache {args.human_cache}: {len(human_states)}")
        if dims is None:
            raise RuntimeError('human cache has no dims')
        # recover dims
    else:
        pool = MinPool(workers=args.workers, remote_tcp=args.remote_tcp, remote_workers=args.remote_workers,
                       chunk_size=args.chunk_size)
        ready = await pool.start(idxs, args.human_seeds, args.rounds)
        dims = ready['dims']
        all_states = await pool.states()
        await pool.close()
        human_states = [s for s in all_states if s['idx'] in set(idxs)]
        if args.human_cache:
            Path(args.human_cache).write_text(json.dumps({'dims': dims, 'states': human_states}, ensure_ascii=False), encoding='utf8')
    for s in human_states:
        s['source'] = 'human'
    log_to(LOG, f"dims={dims} human_states={len(human_states)} workers={args.workers}")
    dims_tiles = int(dims['tiles'])
    validate_states(human_states, dims, 'human')

    # ---------- heuristic states ----------
    heur_train, heur_val, skipped = [], [], {}
    if args.extra_states:
        extra, skipped = load_extra_states(args.extra_states, [int(x) for x in args.extra_only_rounds.split(',') if x], args.extra_max_states)
        log_to(LOG, f"extra_states={args.extra_states} loaded={len(extra)} skipped={skipped}")
        validate_states(extra, dims, 'heuristic')
        hseeds = sorted({int(s['seed']) for s in extra})
        if args.heur_val_seeds:
            vset = {int(x) for x in args.heur_val_seeds.split(',') if x}
        elif args.heur_val_every > 0:
            vset = set(hseeds[::args.heur_val_every])
        else:
            vset = set()
        for sd in vset:
            if sd in FORBIDDEN:
                raise RuntimeError(f'heldout seed {sd} is forbidden in heuristic validation')
        heur_train = [s for s in extra if int(s['seed']) not in vset]
        heur_val = [s for s in extra if int(s['seed']) in vset]
        log_to(LOG, f"heuristic seeds={len(hseeds)} {hseeds[:20]}{'...' if len(hseeds)>20 else ''} val_seeds={sorted(vset)} train_states={len(heur_train)} val_states={len(heur_val)}")
        # effective per-state heuristic weight / share
        n_h, n_e = len(human_states), len(heur_train)
        w_h = args.human_weight * n_h
        w_e_raw = args.extra_weight * n_e
        eff = args.extra_weight
        if args.heur_total_ratio > 0 and n_e > 0:
            cap = args.heur_total_ratio * w_h
            if w_e_raw > cap:
                eff = cap / n_e
        log_to(LOG, f"weights: human per-state={args.human_weight} total={w_h:.2f} | heuristic per-state raw={args.extra_weight} effective={eff:.5f} total={eff*n_e:.2f} share={eff*n_e/(w_h+eff*n_e+1e-12):.4f} | heur pos factor={args.extra_pos_factor} dir factor={args.extra_dir_factor}")
    else:
        if args.heur_total_ratio > 0:
            log_to(LOG, 'no extra states; heuristic ratio unused')
    eff_extra_weight = args.extra_weight
    if args.extra_states and args.heur_total_ratio > 0 and len(heur_train) > 0:
        w_h = args.human_weight * len(human_states)
        cap = args.heur_total_ratio * w_h
        if eff_extra_weight * len(heur_train) > cap:
            eff_extra_weight = cap / len(heur_train)

    # ---------- model ----------
    cfg = ModelCfg(d_model=args.d, n_layers=args.layers, n_heads=args.heads, ffn=args.ffn, dropout=0.0)
    model = GlobalLayoutPolicy(dims, cfg).to(device)
    ck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
    missing = model.load_state_dict(ck['state_dict'], strict=False)
    log_to(LOG, f"init_ckpt={args.init_ckpt} load_missing={len(missing.missing_keys)} unexpected={len(missing.unexpected_keys)}")
    # Requires-grad scope
    for p in model.parameters():
        p.requires_grad = True
    if args.scope == 'select':
        for name, p in model.named_parameters():
            if not (name.startswith('select_head') or name.startswith('group_count_head')):
                p.requires_grad = False
    trainable = [p for p in model.parameters() if p.requires_grad]
    n_train = sum(p.numel() for p in trainable)
    log_to(LOG, f"scope={args.scope} trainable_params={n_train} total_params={sum(p.numel() for p in model.parameters())}")

    # ---------- batch tensors ----------
    def make_batch(states):
        if not states:
            return None
        batch = collate_states(states, dims, device)
        tsel, ttile, tdir = target_tensors(states, device)
        return batch, tsel, ttile, tdir

    hb = make_batch(human_states)
    eb = make_batch(heur_train) if heur_train else None
    vb_states = heur_val

    def compute_metrics(tag):
        model.eval()
        with torch.no_grad():
            mh = group_count_metrics(model, human_states, device, dims)
            mv = group_count_metrics(model, heur_val, device, dims) if heur_val else {}
            mt_ = group_count_metrics(model, heur_train, device, dims) if heur_train else {}
        out = {f'{tag}_human_in_sample': mh}
        if mv:
            out[f'{tag}_heur_val'] = mv
        if mt_:
            out[f'{tag}_heur_train_in_sample'] = mt_
        return out

    m0 = compute_metrics('init')
    log_to(LOG, f"init_metrics: {json.dumps(m0, ensure_ascii=False)}")
    opt = torch.optim.Adam(trainable, lr=args.lr)
    history = []
    best_score = None; best_state = None; best_meta = None
    ckpt_final = Path(args.ckpt) if args.ckpt else Path(args.out).with_suffix('.pt')
    best_ckpt = ckpt_final.with_name(ckpt_final.stem + '-best.pt')
    H_sw = torch.full((len(human_states),), float(args.human_weight), dtype=torch.float32, device=device)
    H_pf = torch.ones(len(human_states), device=device)
    H_df = torch.ones(len(human_states), device=device)
    heur_use_posdir = (args.scope == 'full' and (args.extra_pos_factor > 0 or args.extra_dir_factor > 0))
    heur_scale = float(args.heur_loss_scale)
    if eb is not None:
        E_sw = torch.full((len(heur_train),), float(eff_extra_weight), dtype=torch.float32, device=device)
        E_pf = torch.full((len(heur_train),), float(args.extra_pos_factor), dtype=torch.float32, device=device)
        E_df = torch.full((len(heur_train),), float(args.extra_dir_factor), dtype=torch.float32, device=device)
        if heur_scale <= 0.0:
            with torch.no_grad():
                model.eval()
                one_h = torch.ones(len(human_states), device=device)
                one_e = torch.ones(len(heur_train), device=device)
                hl0, hc0 = compute_losses(model, hb[0], hb[1], hb[2], hb[3], one_h, H_pf, H_df,
                                          args.w_sel, args.w_gc, args.w_pos, args.w_dir,
                                          use_pos_dir=(args.scope == 'full'))
                el0, ec0 = compute_losses(model, eb[0], eb[1], eb[2], eb[3], one_e, E_pf, E_df,
                                          args.w_sel, args.w_gc, args.w_pos, args.w_dir,
                                          use_pos_dir=heur_use_posdir)
                heur_scale = float(hl0.item()) / max(1e-9, float(el0.item()))
                log_to(LOG, f"auto heur_loss_scale={heur_scale:.6f} (init human mean loss={float(hl0):.5f} comps={hc0} | heuristic mean loss={float(el0):.5f} comps={ec0})")
                model.train()
    log_to(LOG, f"source mix: human n={len(human_states)} per_state_weight={args.human_weight} | heuristic_train n={len(heur_train)} per_state_weight={eff_extra_weight} loss_scale={heur_scale:.6f} pos_factor={args.extra_pos_factor} dir_factor={args.extra_dir_factor}")

    log_every = max(1, args.log_every)
    for ep in range(1, args.epochs + 1):
        model.train()
        opt.zero_grad()
        # human batch; select scope freezes encoder/pos/dir, so only selection losses matter
        hloss_eff, hcomp = compute_losses(model, hb[0], hb[1], hb[2], hb[3], H_sw, H_pf, H_df,
                                          args.w_sel, args.w_gc, args.w_pos, args.w_dir,
                                          use_pos_dir=(args.scope == 'full'))
        loss = hloss_eff
        ecomp = None
        if eb is not None:
            eloss, ecomp = compute_losses(model, eb[0], eb[1], eb[2], eb[3], E_sw, E_pf, E_df,
                                          args.w_sel, args.w_gc, args.w_pos, args.w_dir,
                                          use_pos_dir=heur_use_posdir, loss_scale=heur_scale)
            loss = loss + eloss
        loss.backward()
        gn = torch.nn.utils.clip_grad_norm_(trainable, 5.0)
        opt.step()
        if ep == 1 or ep % log_every == 0 or ep == args.epochs:
            rec = {'epoch': ep, 'loss': float(loss.item()), 'human_loss': float(hloss_eff.item()), 'human_comp': hcomp,
                   'gn': float(gn)}
            if ecomp is not None:
                rec['heur_loss'] = float(eloss.item()); rec['heur_comp'] = ecomp
                rec['heur_loss_raw'] = float(eloss.item()) / max(heur_scale, 1e-12)
            if ep % log_every == 0 or ep == args.epochs:
                rec.update(compute_metrics('ep'))
            history.append(rec)
            log_to(LOG, f"epoch {ep:5d}/{args.epochs} loss={rec['loss']:.4f} human={rec['human_loss']:.4f} "
                        + (f"heur={rec.get('heur_loss', 0):.4f} heur_raw={rec.get('heur_loss_raw', 0):.3f} " if ecomp is not None else '')
                        + f"gn={gn:.2f}"
                        + (f" | human_exact={rec.get('ep_human_in_sample', {}).get('count_exact', float('nan')):.4f}" if 'ep_human_in_sample' in rec else '')
                        + (f" heur_val_exact={rec.get('ep_heur_val', {}).get('count_exact', float('nan')):.4f} heur_val_gacc={rec.get('ep_heur_val', {}).get('group_acc', float('nan')):.4f}" if 'ep_heur_val' in rec else '')
                        + (f" | heur_train_exact={rec.get('ep_heur_train_in_sample', {}).get('count_exact', float('nan')):.4f} heur_train_gacc={rec.get('ep_heur_train_in_sample', {}).get('group_acc', float('nan')):.4f}" if 'ep_heur_train_in_sample' in rec else ''))
            # best selection
            if 'ep_heur_val' in rec:
                hv = rec['ep_heur_val']; hh = rec['ep_human_in_sample']
                score = (round(hv['count_exact'], 6), round(hv['group_acc'], 6), -round(hv['count_mae'], 6))
            elif 'ep_heur_train_in_sample' in rec and 'ep_human_in_sample' in rec:
                hv = rec['ep_heur_train_in_sample']; hh = rec['ep_human_in_sample']
                score = (round(hv['count_exact'], 6), round(hv['group_acc'], 6), -round(hv['count_mae'], 6))
            elif 'ep_human_in_sample' in rec:
                hh = rec['ep_human_in_sample']
                score = (round(hh['count_exact'], 6), round(hh['group_acc'], 6), -round(hh['count_mae'], 6))
            else:
                score = None
            if score is not None:
                guard = hh['count_exact'] >= 0.999
                if guard and (best_score is None or score > best_score):
                    best_score = score; best_meta = {'epoch': ep, 'score': list(score), 'human': hh,
                                                     **({'heur_val': rec['ep_heur_val']} if 'ep_heur_val' in rec else {})}
                    best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
                    torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': dims,
                                'state_dict': best_state, 'iteration': ep, 'best_meta': best_meta,
                                'source_mix': {'human': len(human_states), 'heuristic': len(heur_train)},
                                'args': vars(args)}, best_ckpt)
                    log_to(LOG, f"# best -> {best_ckpt} at epoch {ep} score={best_meta['score']}")
        if args.save_every > 0 and ep % args.save_every == 0:
            torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': dims,
                        'state_dict': model.state_dict(), 'iteration': ep, 'args': vars(args)}, ckpt_final)
            log_to(LOG, f"# saved {ckpt_final} at {ep}")

    # final save
    torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': dims,
                'state_dict': model.state_dict(), 'iteration': args.epochs, 'args': vars(args)}, ckpt_final)
    final_metrics = compute_metrics('final')
    out = {'config': vars(args), 'dims': dims, 'skipped': skipped,
           'data': {'human_states': len(human_states), 'heuristic_train': len(heur_train), 'heuristic_val': len(heur_val),
                    'heur_seeds': sorted({int(s['seed']) for s in heur_train + heur_val}),
                    'heur_val_seeds': sorted({int(s['seed']) for s in heur_val}),
                    'effective_extra_weight': eff_extra_weight,
                    'human_weight_total': float(args.human_weight * len(human_states)),
                    'heur_weight_total': float(eff_extra_weight * len(heur_train))},
           'init_metrics': m0, 'final_metrics': final_metrics,
           'best': best_meta, 'best_ckpt': str(best_ckpt) if best_state is not None else '',
           'wall_s': round(time.time() - t0, 2), 'history': history}
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding='utf8')
    log_to(LOG, f"final_metrics: {json.dumps(final_metrics, ensure_ascii=False)}")
    log_to(LOG, f"best: {json.dumps(best_meta, ensure_ascii=False)}")
    log_to(LOG, f"done wall_s={time.time()-t0:.1f} final_ckpt={ckpt_final} best_ckpt={best_ckpt if best_state is not None else ''}")


if __name__ == '__main__':
    asyncio.run(main())
