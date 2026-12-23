"""Selection-only static trainer for GlobalLayoutPolicy (no simulator, no layouts).

Only the group_count_head is trained (encoder / select_head / position / direction stay frozen).
For each owned roster, K selections are sampled per state with the existing group-count policy
(groups in id order, count 0..min(group size, remaining cap), copies within a group ordered by
select_logits) and scored by a purely static reward:

    target  = min(deploy_cap, owned_chess_count)
    deficit = max(0, target - selected_count)
    reward  = -1000 * deficit + bond_effective(selected)
    bond_effective = min(1000, raw_bond / 3)   (same table as bond_reward.mjs / serve_min)

No position/direction sampling, no rollout, no BC/CE labels, no heuristic layout or human
selection imitation.  Human-heldout seeds 1492/1483/1338 are always excluded.
"""
from __future__ import annotations
import argparse, json, math, random, time
from pathlib import Path
import torch
import torch.nn.functional as F

from min_model import ModelCfg, collate_states, ordered_pieces
from global_model import GlobalLayoutPolicy

ROOT = Path(__file__).resolve().parents[5]
FORBIDDEN = {1492, 1483, 1338}
BONDS_PATH = ROOT / 'data/versions/act3autochess-v3_1_1/bonds.json'


def log_to(path, x=''):
    print(x, flush=True)
    with open(path, 'a', encoding='utf8') as f:
        f.write(str(x) + '\n')


def load_bonds():
    b = json.loads(BONDS_PATH.read_text(encoding='utf8'))
    names = list(b.keys())
    idx = {n: i for i, n in enumerate(names)}
    thr = []
    bdc = []
    for n in names:
        v = b[n] or {}
        th = v.get('thresholds')
        if isinstance(th, list) and th:
            thr.append(float(min(th)))
        else:
            thr.append(float(v.get('activeCount') or 1))
        bdc.append(v.get('countMode') == 'BOARD_AND_DECK')
    return b, names, idx, torch.tensor(thr), torch.tensor(bdc, dtype=torch.bool)


def load_jsonl_states(path):
    rows = []
    with open(path, encoding='utf8') as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            rows.append(json.loads(line))
    return rows


def prepare_items(args):
    items = []
    dims = None
    # ---- human teacher states (from cached MinPool richState; not layout labels) ----
    if args.human_cache and Path(args.human_cache).exists():
        raw = json.loads(Path(args.human_cache).read_text(encoding='utf8'))
        dims = raw['dims']
        human = raw['states']
        hval = {int(x) for x in args.human_val_seeds.split(',') if x.strip()}
        for s in human:
            sd = int(s['seed'])
            if sd in FORBIDDEN:
                continue
            split = 'val' if sd in hval else 'train'
            items.append({'state': s, 'source': 'human', 'split': split, 'weight': float(args.human_weight),
                          'seed': sd, 'round': int(s['round']), 'label': f"human:{sd}:R{s['round']}"})
        log_to(args._log, f"human: n={len(human)} val_seeds={sorted(hval)} train={sum(1 for i in items if i['source']=='human' and i['split']=='train')} val={sum(1 for i in items if i['source']=='human' and i['split']=='val')}")
    # ---- heuristic-clear states (richState + owned roster; heuristicLayout NOT used as labels) ----
    if args.clear_states and Path(args.clear_states).exists():
        rows = load_jsonl_states(args.clear_states)
        if dims is None:
            dims = rows[0]['dims']
        cval = {int(x) for x in args.clear_val_seeds.split(',') if x.strip()}
        n0 = len(items)
        for s in rows:
            sd = int(s['seed'])
            if sd in FORBIDDEN:
                continue
            split = 'val' if sd in cval else 'train'
            items.append({'state': s, 'source': 'heuristic-clear', 'split': split, 'weight': float(args.clear_weight),
                          'seed': sd, 'round': int(s['round']), 'label': s.get('state_ref') or f"clear:{sd}:R{s['round']}"})
        log_to(args._log, f"clear: n={len(rows)} val_seeds={sorted(cval)} added={len(items)-n0} train={sum(1 for i in items if i['source']=='heuristic-clear' and i['split']=='train')} val={sum(1 for i in items if i['source']=='heuristic-clear' and i['split']=='val')}")
    # ---- extra generic richState JSONL (e.g. heuristic-granted): source name/weight/val seeds ----
    if args.extra_states and Path(args.extra_states).exists():
        rows = load_jsonl_states(args.extra_states)
        if dims is None:
            dims = rows[0].get('dims')
        eval_seeds = {int(x) for x in args.extra_val_seeds.split(',') if x.strip()}
        n_add = 0
        for rec in rows:
            s = rec.get('state') if isinstance(rec.get('state'), dict) and 'pieces' in rec['state'] else rec
            if 'pieces' not in s:
                continue
            sd = int(s.get('seed', rec.get('seed')))
            rd = int(s.get('round', rec.get('round')))
            if sd in FORBIDDEN:
                continue
            if args.extra_rounds:
                ok_rounds = {int(x) for x in args.extra_rounds.split(',') if x.strip()}
                if rd not in ok_rounds:
                    continue
            split = 'val' if sd in eval_seeds else 'train'
            label = s.get('state_ref') or rec.get('state_ref') or f"{args.extra_name}:{sd}:R{rd}"
            items.append({'state': s, 'source': args.extra_name, 'split': split, 'weight': float(args.extra_weight),
                          'seed': sd, 'round': rd, 'label': label})
            n_add += 1
        log_to(args._log, f"extra[{args.extra_name}]: path={args.extra_states} added={n_add} val_seeds={sorted(eval_seeds)}")
    return items, dims


def bond_effective(counts, stealth, names, thr, key_idx):
    """counts [...,B] float; stealth [...] bool; returns effective [0..1000], raw."""
    raw = torch.zeros(counts.shape[:-1], dtype=torch.float32, device=counts.device)
    for i, name in enumerate(names):
        c = counts[..., i]
        if name == 'lethaniaShip':
            raw = raw + torch.where(c >= 6, torch.tensor(600.0, device=c.device), torch.where(c >= 3, torch.tensor(300.0, device=c.device), torch.zeros_like(c)))
        elif name == 'preciShip':
            raw = raw + torch.where(c >= 3, torch.tensor(800.0, device=c.device), torch.where(c >= 2, torch.tensor(400.0, device=c.device), torch.zeros_like(c)))
        elif name == 'arcaneShip':
            st = stealth.unsqueeze(-1) if stealth.dim() < c.dim() else stealth
            raw = raw + torch.where(c >= 3, torch.where(st, torch.tensor(800.0, device=c.device), torch.tensor(600.0, device=c.device)),
                                    torch.where(c >= 2, torch.tensor(400.0, device=c.device), torch.zeros_like(c)))
        else:
            raw = raw + torch.where(c >= float(thr[i].item()), torch.tensor(200.0, device=c.device), torch.zeros_like(c))
    eff = torch.clamp(raw / 3.0, max=1000.0)
    return eff, raw


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--human-cache', default=str(ROOT / 'tools/ai/rl/out/layout-min/human-states-head-fa56e4aa.json'))
    ap.add_argument('--human-val-seeds', default='1011,1025,1041')
    ap.add_argument('--human-weight', type=float, default=1.0)
    ap.add_argument('--clear-states', default=str(ROOT / 'tools/ai/rl/out/heuristic-clear/cleared-states-r5-r13.jsonl'))
    ap.add_argument('--clear-val-seeds', default='1083,1222')
    ap.add_argument('--clear-weight', type=float, default=0.5)
    ap.add_argument('--extra-states', default='')
    ap.add_argument('--extra-val-seeds', default='')
    ap.add_argument('--extra-weight', type=float, default=0.5)
    ap.add_argument('--extra-name', default='heuristic-granted')
    ap.add_argument('--extra-rounds', default='5,6,7,8,9,10,11,12,13')
    ap.add_argument('--init-ckpt', default=str(ROOT / 'tools/ai/rl/out/layout-min/bc-global-all117-skillfix-v3.pt'))
    ap.add_argument('--out', default=str(ROOT / 'tools/ai/rl/out/layout-min/selection-static-v1.json'))
    ap.add_argument('--ckpt', default='')
    ap.add_argument('--log', default='')
    ap.add_argument('--best-ckpt', default='')
    ap.add_argument('--epochs', type=int, default=1500)
    ap.add_argument('--k', type=int, default=32)
    ap.add_argument('--lr', type=float, default=5e-4)
    ap.add_argument('--weight-decay', type=float, default=0.0)
    ap.add_argument('--temperature', type=float, default=1.0)
    ap.add_argument('--entropy-weight', type=float, default=0.0)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--best-val-source', default='',
                    help='source name whose val reward selects best (empty = all_val); e.g. heuristic-granted')
    ap.add_argument('--log-every', type=int, default=50)
    ap.add_argument('--save-every', type=int, default=250)
    ap.add_argument('--max-train-states', type=int, default=0)
    ap.add_argument('--max-val-states', type=int, default=0)
    args = ap.parse_args()
    torch.manual_seed(args.seed); random.seed(args.seed)
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    log_path = Path(args.log) if args.log else Path(args.out).with_suffix('.log')
    log_path.parent.mkdir(parents=True, exist_ok=True)
    log_path.write_text('', encoding='utf8')
    args._log = str(log_path)
    t0 = time.time()
    log_to(args._log, f"args={json.dumps(vars(args), ensure_ascii=False)}")
    items, dims = prepare_items(args)
    if not items:
        raise RuntimeError('no states loaded')
    if args.max_train_states:
        keep = [i for i in items if i['split'] == 'val'] + [i for i in items if i['split'] == 'train'][:args.max_train_states]
        items = keep
    if args.max_val_states:
        val = [i for i in items if i['split'] == 'val'][:args.max_val_states]
        tr = [i for i in items if i['split'] != 'val']
        items = tr + val
    log_to(args._log, f"dims={dims} total_items={len(items)} train={sum(1 for i in items if i['split']=='train')} val={sum(1 for i in items if i['split']=='val')}")

    cfg_d = None
    ck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
    cfg_d = ck.get('cfg') or {'d_model': 48, 'n_layers': 2, 'n_heads': 4, 'ffn': 96, 'dropout': 0.0}
    cfg = ModelCfg(**cfg_d)
    model = GlobalLayoutPolicy(dims, cfg).to(device)
    model.load_state_dict(ck['state_dict'], strict=False)
    model.eval()
    init_sd = {k: v.detach().clone() for k, v in model.state_dict().items()}
    # Freeze everything; only group_count_head is trainable.
    for p in model.parameters():
        p.requires_grad = False
    for p in model.group_count_head.parameters():
        p.requires_grad = True
    trainable = [p for p in model.parameters() if p.requires_grad]
    log_to(args._log, f"init_ckpt={args.init_ckpt} trainable_params={sum(p.numel() for p in trainable)} (group_count_head ONLY); frozen: encoder/select_head/position/direction/bond/... head={sum(p.numel() for p in model.parameters())-sum(p.numel() for p in trainable)}")

    # ---------- precompute frozen encoder features / static bond info ----------
    states_all = [it['state'] for it in items]
    B = len(items)
    with torch.no_grad():
        batch = collate_states(states_all, dims, device)
        units, tiles, _g = model.encode_global(batch)
        emb, sizes = model.group_embeddings(batch, units)  # [B,G,d], [B,G]
        sel_logits = model.select_logits(units)            # [B,N]
    Gmax = emb.size(1)
    bonds_data, bond_names, bidx, thr, bdc_mask = load_bonds()
    thr = thr.to(device)
    bdc_mask = bdc_mask.to(device)
    nb = len(bond_names)
    gb = torch.zeros((B, Gmax, nb), dtype=torch.float32, device=device)
    gids_all = batch['unit_group']
    unit_mask = batch['unit_mask']
    for b, it in enumerate(items):
        ps = ordered_pieces(it['state'])
        for i, p in enumerate(ps):
            g = int(gids_all[b, i].item()) - 1
            if g < 0 or g >= Gmax:
                continue
            for bid in p.get('effectiveBonds', []) or []:
                if bid in bidx:
                    gb[b, g, bidx[bid]] = 1.0
    # BOARD_AND_DECK bonds count the whole owned pool (board+hand; no temp in these states) = groups with that bond
    owned_bdc = gb.sum(dim=1)  # [B,nb]
    cap = batch['cap'].float()
    owned = unit_mask.float().sum(1)
    target = torch.minimum(cap, owned)
    stealth = torch.zeros(B, dtype=torch.bool, device=device)
    for b, it in enumerate(items):
        ens = it['state'].get('enemies', []) or []
        stealth[b] = any(float((e.get('features') or [0]*20)[18] if len(e.get('features') or []) > 18 else 0) > 0 for e in ens)
    weights = torch.tensor([it['weight'] for it in items], dtype=torch.float32, device=device)
    splits = [it['split'] for it in items]
    sources = [it['source'] for it in items]
    train_mask = torch.tensor([s == 'train' for s in splits], dtype=torch.bool, device=device)
    val_mask = ~train_mask
    train_idx = torch.nonzero(train_mask, as_tuple=False).squeeze(-1)
    val_idx = torch.nonzero(val_mask, as_tuple=False).squeeze(-1)
    # copy order per state/group by frozen select_logits desc (for deterministic decode & reporting)
    # Build flat copy list: for each state, list of (sel_logit, group, uid), sorted desc later.
    copy_group = []
    copy_uid = []
    copy_logit = []
    for b, it in enumerate(items):
        ps = ordered_pieces(it['state'])
        for i, p in enumerate(ps):
            g = int(gids_all[b, i].item()) - 1
            copy_group.append((b, g))
            copy_uid.append(int(p['uid']))
            copy_logit.append(float(sel_logits[b, i].item()))
    counts_hist_labels = [0, 1, 2, 3]

    cls = torch.arange(4, device=device, dtype=torch.long).view(1, 1, 4)

    def masked_logits():
        z = model.group_count_head(emb)  # [B,G,4]
        z = z.masked_fill(cls > sizes.unsqueeze(-1), -1e9)
        return z

    @torch.no_grad()
    def greedy_eval():
        model.eval()
        z = masked_logits()
        pred = z.argmax(-1)  # [B,G]
        # deterministic decode: choose pred[g] copies (top select_logit) per group, then cap across all by select_logit
        chosen_per_state = []
        for b in range(B):
            cand = []
            for g in range(Gmax):
                m = int(pred[b, g].item())
                if m <= 0:
                    continue
                # get copies of this state/group sorted desc
                cps = state_group_copies[b].get(g, [])
                for lg, uid in cps[:m]:
                    cand.append((lg, g, uid))
            cand.sort(key=lambda x: -x[0])
            cand = cand[:int(cap[b].item())]
            chosen_per_state.append(cand)
        return z, chosen_per_state

    # prebuild per-state group copies sorted desc
    state_group_copies = [dict() for _ in range(B)]
    for ci in range(len(copy_logit)):
        b, g = copy_group[ci]
        state_group_copies[b].setdefault(g, []).append((copy_logit[ci], copy_uid[ci]))
    for b in range(B):
        for g in state_group_copies[b]:
            state_group_copies[b][g].sort(key=lambda x: -x[0])

    def static_from_chosen(chosen_per_state):
        ind = torch.zeros((B, Gmax), dtype=torch.float32, device=device)
        sel_count = torch.zeros(B, device=device)
        for b, cand in enumerate(chosen_per_state):
            sel_count[b] = len(cand)
            for lg, g, uid in cand:
                if 0 <= g < Gmax:
                    ind[b, g] = 1.0
        counts = torch.einsum('bg,bgd->bd', ind, gb)
        counts = torch.where(bdc_mask.unsqueeze(0), owned_bdc, counts)
        eff, raw = bond_effective(counts, stealth, bond_names, thr, None)
        deficit = (target - sel_count).clamp(min=0)
        reward = -1000.0 * deficit + eff
        invalid = (sel_count > cap) | (ind.sum(-1) == 0) & (target > 0) & (sel_count > 0)
        # duplicate uid check is implicit (each copy selected once); sampler guarantees validity
        values = {'reward': reward, 'eff': eff, 'raw': raw, 'deficit': deficit, 'selected': sel_count, 'ind': ind}
        return values

    def summarize(values, mask):
        if mask.sum() == 0:
            return {}
        out = {}
        for k in ('reward', 'eff', 'raw', 'deficit', 'selected'):
            v = values[k][mask]
            out[k + '_mean'] = float(v.mean().item())
        out['n'] = int(mask.sum().item())
        out['underfill_rate'] = float((values['deficit'][mask] > 0).float().mean().item())
        out['full_rate'] = float((values['deficit'][mask] == 0).float().mean().item())
        sc = values['selected'][mask].round().long().cpu().tolist()
        out['selected_hist'] = {str(k): sc.count(k) for k in sorted(set(sc))}
        return out

    def eval_all(tag):
        z, chosen = greedy_eval()
        vals = static_from_chosen(chosen)
        res = {}
        for src in sorted(set(sources)):
            for sp in ('train', 'val'):
                m = torch.tensor([sources[i] == src and splits[i] == sp for i in range(B)], dtype=torch.bool, device=device)
                if m.any():
                    res[f"{src}_{sp}"] = summarize(vals, m)
        for sp in ('train', 'val'):
            m = torch.tensor([splits[i] == sp for i in range(B)], dtype=torch.bool, device=device)
            if m.any():
                res[f"all_{sp}"] = summarize(vals, m)
        # selected group-count distribution of deterministic decode (counts >0 per group)
        hist = {}
        for b, cand in enumerate(chosen):
            if splits[b] != 'val':
                continue
            gc = {}
            for lg, g, uid in cand:
                gc[g] = gc.get(g, 0) + 1
            for g in range(Gmax):
                m = gc.get(g, 0)
                if m:
                    hist[m] = hist.get(m, 0) + 1
        res['val_selected_group_count_hist'] = {str(k): v for k, v in sorted(hist.items())}
        return res

    # initial metrics
    init_metrics = eval_all('init')
    log_to(args._log, "INIT greedy-decode static metrics: " + json.dumps(init_metrics, ensure_ascii=False))

    opt = torch.optim.Adam(trainable, lr=args.lr, weight_decay=args.weight_decay)
    ckpt_final = Path(args.ckpt) if args.ckpt else Path(args.out).with_suffix('.pt')
    best_path = Path(args.best_ckpt) if args.best_ckpt else ckpt_final.with_name(ckpt_final.stem + '-best.pt')
    history = []
    best = {'score': -1e30, 'epoch': 0, 'metrics': init_metrics}
    best_state = init_sd
    # treat init as best baseline so best is never worse than the initial selection head
    def val_score(m):
        v = m.get(f"{args.best_val_source}_val", {}) if args.best_val_source else m.get('all_val', {})
        return float(v.get('reward_mean', -1e30))
    best['score'] = val_score(init_metrics)
    best['epoch'] = 0
    params_gc = sum(p.numel() for p in trainable)
    log_to(args._log, f"source counts: " + json.dumps({f"{s}_{sp}": sum(1 for i in items if i['source']==s and i['split']==sp) for s in sorted(set(sources)) for sp in ('train','val')}))
    log_every = max(1, args.log_every)
    for ep in range(1, args.epochs + 1):
        model.train()
        opt.zero_grad()
        z = masked_logits()  # [B,G,4] with grad on group head
        K = args.k
        remaining = cap[:, None].expand(B, K).clone()
        lp = torch.zeros((B, K), device=device)
        zk = z[:, None].expand(B, K, Gmax, 4)
        m_list = []
        ent_total = torch.zeros((), device=device)
        for g in range(Gmax):
            maxm = torch.minimum(sizes[:, g][:, None].float(), remaining)
            zg = zk[:, :, g, :] / max(1e-6, args.temperature)
            zg = zg.masked_fill(cls > maxm.unsqueeze(-1), -1e9)
            logp = F.log_softmax(zg, dim=-1)
            probs = logp.exp()
            m = torch.multinomial(probs.reshape(-1, 4), 1).view(B, K)
            lp = lp + logp.gather(-1, m.unsqueeze(-1)).squeeze(-1)
            ent_total = ent_total - (probs * logp).sum(-1).mean()
            remaining = remaining - m.float()
            m_list.append(m)
        mstack = torch.stack(m_list, dim=-1)  # [B,K,G]
        ind = (mstack > 0).float()
        sel_count = mstack.float().sum(-1)    # [B,K]
        counts = torch.einsum('bkg,bgd->bkd', ind, gb)
        counts = torch.where(bdc_mask.view(1, 1, -1), owned_bdc[:, None, :], counts)
        ste = stealth[:, None].expand(B, K)
        eff, raw = bond_effective(counts, ste, bond_names, thr, None)
        deficit = (target[:, None] - sel_count).clamp(min=0)
        reward = -1000.0 * deficit + eff
        invalid = (sel_count > cap[:, None]) | (mstack < 0).any(-1)
        reward = torch.where(invalid, torch.full_like(reward, -1e6), reward)
        adv = (reward - reward.mean(dim=1, keepdim=True)) / (reward.std(dim=1, unbiased=False, keepdim=True) + 1e-6)
        loss_i = -(adv * lp).mean(dim=1)
        w = weights[train_mask]
        loss = (loss_i[train_mask] * w).sum() / w.sum().clamp(min=1e-9)
        if args.entropy_weight:
            loss = loss - args.entropy_weight * (ent_total / Gmax)
        loss.backward()
        gn = torch.nn.utils.clip_grad_norm_(trainable, 5.0)
        opt.step()
        if ep == 1 or ep % log_every == 0 or ep == args.epochs:
            model.eval()
            # sampled train metrics
            rep = {'epoch': ep, 'loss': float(loss.item()), 'gn': float(gn)}
            for src in sorted(set(sources)):
                msk = torch.tensor([sources[i] == src and splits[i] == 'train' for i in range(B)], dtype=torch.bool, device=device)
                if msk.any():
                    rep[f"{src}_train_sampled"] = summarize({'reward': reward[msk].reshape(-1), 'eff': eff[msk].reshape(-1),
                                                              'raw': raw[msk].reshape(-1), 'deficit': deficit[msk].reshape(-1),
                                                              'selected': sel_count[msk].reshape(-1)}, torch.ones(int(msk.sum()) * K, dtype=torch.bool, device=device))
            if ep % log_every == 0 or ep == args.epochs:
                rep['greedy'] = eval_all('ep')
            history.append(rep)
            parts = [f"epoch {ep:5d}/{args.epochs} loss={rep['loss']:.4f} gn={rep['gn']:.3f}"]
            for src in sorted(set(sources)):
                st = rep.get(f"{src}_train_sampled")
                if st:
                    parts.append(f"{src}_train_samp: reward={st['reward_mean']:.1f} bond={st['eff_mean']:.1f} underfill={st['underfill_rate']:.3f} full={st['full_rate']:.3f} sel={st['selected_mean']:.2f}")
            if 'greedy' in rep:
                g = rep['greedy']
                for k in [k for k in g if k.endswith('_val')]:
                    parts.append(f"{k}_greedy: reward={g[k]['reward_mean']:.1f} bond={g[k]['eff_mean']:.1f} underfill={g[k]['underfill_rate']:.3f} full={g[k]['full_rate']:.3f} sel={g[k]['selected_mean']:.2f}")
            log_to(args._log, ' | '.join(parts))
            if 'greedy' in rep:
                sc = val_score(rep['greedy'])
                if sc > best['score'] + 1e-9:
                    best = {'score': sc, 'epoch': ep, 'metrics': rep['greedy']}
                    best_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
                    torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': dims,
                                'state_dict': best_state, 'epoch': ep, 'best_metrics': rep['greedy'],
                                'args': vars(args), 'frozen_only_group_head_trained': True,
                                'note': 'selection-only static REINFORCE (group_count_head only); no layout/sim/BC labels'}, best_path)
                    log_to(args._log, f"# best -> {best_path} at epoch {ep} val_reward={sc:.2f}")
        if args.save_every > 0 and ep % args.save_every == 0:
            torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': dims,
                        'state_dict': model.state_dict(), 'epoch': ep, 'args': vars(args),
                        'frozen_only_group_head_trained': True}, ckpt_final)
            log_to(args._log, f"# saved {ckpt_final} at {ep}")

    final_state = {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}
    final_metrics = eval_all('final')
    # frozen parameter check (everything except group_count_head identical to init)
    frozen_diff = 0.0
    for k, v in init_sd.items():
        if k.startswith('group_count_head'):
            continue
        d = (final_state[k].float() - v.cpu().float()).abs().max().item() if v.is_floating_point() else float((final_state[k] != v.cpu()).any().item())
        frozen_diff = max(frozen_diff, float(d))
    torch.save({'model': 'global_layout_v1', 'cfg': cfg.__dict__, 'dims': dims,
                'state_dict': final_state, 'epoch': args.epochs, 'args': vars(args),
                'frozen_only_group_head_trained': True}, ckpt_final)
    out = {'config': {k: (v if not isinstance(v, torch.Tensor) else v.tolist()) for k, v in vars(args).items() if not k.startswith('_')},
           'dims': dims, 'data': {'total': len(items), 'train': int(train_mask.sum()), 'val': int(val_mask.sum()),
                                  'sources': {s: {'train': sum(1 for i in items if i['source'] == s and i['split'] == 'train'),
                                                  'val': sum(1 for i in items if i['source'] == s and i['split'] == 'val'),
                                                  'weight': next((i['weight'] for i in items if i['source'] == s), None)}
                                              for s in sorted(set(sources))}},
           'frozen_params_unchanged': frozen_diff == 0.0, 'frozen_max_diff': frozen_diff,
           'init_metrics': init_metrics, 'final_metrics': final_metrics,
           'best': {'epoch': best['epoch'], 'val_reward': best['score'], 'metrics': best['metrics'], 'ckpt': str(best_path)},
           'final_ckpt': str(ckpt_final), 'wall_s': round(time.time() - t0, 2), 'history': history}
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=1), encoding='utf8')
    log_to(args._log, "FINAL greedy-decode static metrics: " + json.dumps(final_metrics, ensure_ascii=False))
    log_to(args._log, f"best epoch={best['epoch']} val_reward={best['score']:.3f} ckpt={best_path}")
    log_to(args._log, f"frozen params unchanged={frozen_diff == 0.0} max_diff={frozen_diff}; wall_s={time.time()-t0:.1f}")


if __name__ == '__main__':
    main()
