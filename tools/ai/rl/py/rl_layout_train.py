"""Single-round layout RL prototype (contextual bandit) — REINFORCE over layout edits.

State s = one of the 96 replayed (seed, round) pre-combat states (see tools/ai/rl/rl-layout-env.mjs). The base layout
is the human's recorded board. An action is ONE edit token applied to the base layout:
  ROT     re-orient a fielded piece
  MOVE    move a fielded piece to an empty legal tile with a chosen facing
  SWAP    exchange the tiles of two fielded pieces (dirs stay with the piece), only when both tiles are legal for both
  BENCH   withdraw a fielded piece
  SUB     put a bench piece on a fielded piece's tile (that piece leaves), only on a tile the bench piece may stand on
  DEPLOY  put a bench piece on an empty legal tile (only while the field is below the deploy cap)
  STOP    no edit: keep the human layout
So one token covers 谁上场 (BENCH/SUB/DEPLOY), 放哪 (MOVE/SWAP/DEPLOY/SUB) and 朝向 (ROT/MOVE/DEPLOY/SUB dir).
The token's logit is an MLP over state context + token features (kind, piece embedding of the acted operator and its
partner, tile embedding, facing, tile delta, flags). Reward is the Battle outcome of the edited layout minus the
human's outcome:
    r = -leaks + 0.02 * layerGainSum + 1e-6 * damageDealt
    advantage = r - r_human(state)   (clipped to [-3, +5])
The policy is trained with REINFORCE + entropy bonus; sampling is conditioned on non-STOP tokens (STOP has advantage 0
by construction, so its gradient contribution is zero) and the log-prob used is the full-categorical one.

Usage:
  python tools/ai/rl/py/rl_layout_train.py --seed 0 --iters 120 --k 8 --workers 24
"""
import argparse
import asyncio
import json
import math
import sys
import time
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

HERE = Path(__file__).resolve().parent
RL_DIR = HERE.parent
sys.path.insert(0, str(HERE))
from rl_layout_env import NodePool  # noqa: E402

DIRS = ['UP', 'RIGHT', 'DOWN', 'LEFT']
DIRIDX = {d: i for i, d in enumerate(DIRS)}
ROT, MOVE, SWAP, BENCH, SUB, DEPLOY, STOP = range(7)
KIND_NAMES = ['rot', 'move', 'swap', 'bench', 'sub', 'deploy', 'stop']
N_KINDS = 7


# ----------------------------------------------------------------------------------------------------------------------
# state + token table
# ----------------------------------------------------------------------------------------------------------------------
class State:
    def __init__(self, raw):
        self.idx = int(raw['idx'])
        self.seed = int(raw['seed'])
        self.round = int(raw['round'])
        self.cap = int(raw['cap'])
        self.pieces = raw['pieces']
        self.piece_by_uid = {int(p['uid']): p for p in self.pieces}
        self.uids = [int(p['uid']) for p in self.pieces]
        self.tiles = {int(p['uid']): {(int(r), int(c)) for r, c in p['tiles']} for p in self.pieces}
        self.base = {int(pl['uid']): (int(pl['row']), int(pl['col']), DIRIDX[pl['dir']]) for pl in raw['human']}
        self.tokens = enumerate_tokens(self, self.base)
        # static tensors for the token table
        self._static = None
        # action index of STOP
        self.stop_idx = next(i for i, t in enumerate(self.tokens) if t[0] == STOP)
        assert self.stop_idx == len(self.tokens) - 1

    def __repr__(self):
        return f'State({self.idx}: seed {self.seed} R{self.round}, {len(self.pieces)} pieces, {len(self.tokens)} tokens)'


def enumerate_tokens(state, layout):
    """All one-edit moves from `layout` (uid -> (r, c, dirIdx)) plus STOP (last)."""
    fielded = list(layout.keys())
    bench = [u for u in state.uids if u not in layout]
    occ = {}
    for uid, (r, c, d) in layout.items():
        occ[(r, c)] = uid
    toks = []
    for uid in fielded:
        r, c, d = layout[uid]
        for dd in range(4):
            if dd != d:
                toks.append((ROT, uid, 0, -1, -1, dd, r, c))
    for uid in fielded:
        r, c, d = layout[uid]
        for (tr, tc) in sorted(state.tiles[uid]):
            if (tr, tc) in occ:
                continue
            for dd in range(4):
                toks.append((MOVE, uid, 0, tr, tc, dd, r, c))
    for i in range(len(fielded)):
        for j in range(i + 1, len(fielded)):
            a, b = fielded[i], fielded[j]
            la, lb = layout[a], layout[b]
            if (lb[0], lb[1]) not in state.tiles[a]:
                continue
            if (la[0], la[1]) not in state.tiles[b]:
                continue
            toks.append((SWAP, a, b, -1, -1, 4, -1, -1))
    for uid in fielded:
        toks.append((BENCH, uid, 0, -1, -1, 4, -1, -1))
    room = len(layout) < state.cap
    for uid in bench:
        for out in fielded:
            orow, ocol, _ = layout[out]
            if (orow, ocol) not in state.tiles[uid]:
                continue
            for dd in range(4):
                toks.append((SUB, uid, out, orow, ocol, dd, -1, -1))
        if room:
            for (tr, tc) in sorted(state.tiles[uid]):
                if (tr, tc) in occ:
                    continue
                for dd in range(4):
                    toks.append((DEPLOY, uid, 0, tr, tc, dd, -1, -1))
    toks.append((STOP, 0, 0, -1, -1, 4, -1, -1))
    return toks


def apply_token(state, layout, tok):
    kind, a, b, r, c, d, r0, c0 = tok
    out = dict(layout)
    if kind == ROT:
        rr, cc, _ = out[a]
        out[a] = (rr, cc, d)
    elif kind == MOVE:
        out[a] = (r, c, d)
    elif kind == SWAP:
        la, lb = out[a], out[b]
        out[a] = (lb[0], lb[1], la[2])
        out[b] = (la[0], la[1], lb[2])
    elif kind == BENCH:
        if a not in out:
            raise ValueError(f'bench of non-fielded {a}')
        del out[a]
    elif kind == SUB:
        la = out[b]
        del out[b]
        out[a] = (la[0], la[1], d)
    elif kind == DEPLOY:
        out[a] = (r, c, d)
    elif kind == STOP:
        pass
    else:
        raise ValueError(f'bad kind {kind}')
    return out


def placements_of(layout):
    return [{'uid': uid, 'row': r, 'col': c, 'dir': DIRS[d]} for uid, (r, c, d) in sorted(layout.items())]


def reward_of(m):
    if not m or m.get('error'):
        return None
    return (-float(m.get('leaks') or 0) + 0.02 * float(m.get('layerGainSum') or 0)
            + 1e-6 * float(m.get('damageDealt') or 0))


def metrics_summary(ms):
    ok = [m for m in ms if m and not m.get('error')]
    return {
        'n': len(ms), 'errors': len(ms) - len(ok),
        'leaks': sum(int(m.get('leaks') or 0) for m in ok),
        'killed': sum(int(m.get('killed') or 0) for m in ok),
        'total': sum(int(m.get('total') or 0) for m in ok),
        'layerGainSum': sum(float(m.get('layerGainSum') or 0) for m in ok),
        'damageDealt': sum(float(m.get('damageDealt') or 0) for m in ok),
    }


# ----------------------------------------------------------------------------------------------------------------------
# policy network
# ----------------------------------------------------------------------------------------------------------------------
class PolicyNet(nn.Module):
    def __init__(self, n_piece, n_state, n_tile=36, d_piece=24, d_tile=16, d_state=16, hidden=128):
        super().__init__()
        self.n_piece = n_piece
        self.d_piece = d_piece
        self.d_tile = d_tile
        self.piece_emb = nn.Embedding(n_piece, d_piece)
        self.tile_emb = nn.Embedding(n_tile, d_tile)
        self.state_emb = nn.Embedding(n_state, d_state)
        nn.init.zeros_(self.piece_emb.weight)
        nn.init.zeros_(self.tile_emb.weight)
        nn.init.zeros_(self.state_emb.weight)
        # state embedding + 6 hand context features
        d_ctx = d_state + 6
        # kind one-hot + a(piece emb + 4 flags) + b(piece emb + 4 flags) + tile(emb + 6) + dir one-hot 5 + same_dir
        d_in = d_ctx + N_KINDS + (d_piece + 4) + (d_piece + 4) + (d_tile + 6) + 5 + 1
        self.d_in = d_in
        self.mlp = nn.Sequential(nn.Linear(d_in, hidden), nn.ReLU(), nn.Linear(hidden, hidden), nn.ReLU(),
                                 nn.Linear(hidden, 1))
        nn.init.zeros_(self.mlp[-1].weight)
        nn.init.zeros_(self.mlp[-1].bias)
        # logit offset of the STOP token: >0 keeps the human layout the greedy default until an edit earns more evidence
        self.stop_bias = nn.Parameter(torch.tensor(0.0))

    def token_logits(self, feats, stop_idx=None):
        z = self.mlp(feats).squeeze(-1)
        if stop_idx is not None:
            z = torch.cat([z[:stop_idx], z[stop_idx:] + self.stop_bias])
        return z


def build_vocab(states):
    ids = sorted({p['id'] for s in states for p in s.pieces})
    return {i: k for k, i in enumerate(ids)}


def static_tensors(state, vidx, device):
    """Integer/float tensors shared by all iterations for one state's fixed token table."""
    if state._static is not None:
        return state._static
    toks = state.tokens
    n = len(toks)
    kind = torch.tensor([t[0] for t in toks], dtype=torch.long)
    a_idx, b_idx, tile_idx, dir_idx = [], [], [], []
    dr, dc, same_dir = [], [], []
    a_fielded, a_golden, b_valid, b_fielded, tile_valid = [], [], [], [], []
    base = state.base
    for (k, a, b, r, c, d, r0, c0) in toks:
        pa = state.piece_by_uid.get(a)
        pb = state.piece_by_uid.get(b)
        a_idx.append(vidx[pa['id']] if pa else 0)
        b_idx.append(vidx[pb['id']] if pb else 0)
        a_fielded.append(1.0 if a in base else 0.0)
        a_golden.append(1.0 if (pa and pa.get('golden')) else 0.0)
        b_valid.append(1.0 if pb else 0.0)
        b_fielded.append(1.0 if b in base else 0.0)
        if r >= 0 and c >= 0:
            tile_idx.append((r - 9) * 9 + (c - 2))
            tile_valid.append(1.0)
        else:
            tile_idx.append(0)
            tile_valid.append(0.0)
        dir_idx.append(d)
        if k == MOVE:
            dr.append((r - r0) / 4.0)
            dc.append((c - c0) / 9.0)
        else:
            dr.append(0.0)
            dc.append(0.0)
        same = 0.0
        if k == ROT and a in base:
            same = 1.0 if base[a][2] == d else 0.0
        elif k in (MOVE, DEPLOY, SUB):
            same = 0.0
        same_dir.append(same)
    t = {
        'n': n,
        'kind': kind,
        'kind_oh': F.one_hot(kind, N_KINDS).float(),
        'a_idx': torch.tensor(a_idx, dtype=torch.long),
        'b_idx': torch.tensor(b_idx, dtype=torch.long),
        'tile_idx': torch.tensor(tile_idx, dtype=torch.long),
        'dir_oh': F.one_hot(torch.tensor(dir_idx, dtype=torch.long), 5).float(),
        'a_flags': torch.tensor([[a_fielded[i], a_golden[i], 1.0 if (toks[i][0] == MOVE or toks[i][0] == DEPLOY or toks[i][0] == SUB) else 0.0, 1.0] for i in range(n)], dtype=torch.float32),
        'b_flags': torch.tensor([[b_valid[i], b_fielded[i], 1.0 if toks[i][0] == SWAP else 0.0, 1.0 if toks[i][0] == SUB else 0.0] for i in range(n)], dtype=torch.float32),
        'tile_feats': torch.tensor([[tile_valid[i], dr[i], dc[i], abs(dr[i]), abs(dc[i]), same_dir[i]] for i in range(n)], dtype=torch.float32),
        'same_dir': torch.tensor([[same_dir[i]] for i in range(n)], dtype=torch.float32),
        'ctx': torch.tensor([state.round / 13.0, (state.round / 13.0) ** 2, len(state.pieces) / 18.0,
                             state.cap / 8.0, len(base) / 8.0, len(toks) / 1500.0], dtype=torch.float32),
    }
    state._static = {k: (v.to(device) if torch.is_tensor(v) else v) for k, v in t.items()}
    return state._static


def state_logits(net, state, vidx, device):
    st = static_tensors(state, vidx, device)
    n = st['n']
    se = net.state_emb(torch.tensor([state.idx], device=device)).expand(n, -1)
    ctx = st['ctx'].unsqueeze(0).expand(n, -1)
    feats = torch.cat([
        se, ctx, st['kind_oh'],
        net.piece_emb(st['a_idx']), st['a_flags'],
        net.piece_emb(st['b_idx']), st['b_flags'],
        net.tile_emb(st['tile_idx']), st['tile_feats'],
        st['dir_oh'], st['same_dir'],
    ], dim=1)
    return net.token_logits(feats, state.stop_idx)


# ----------------------------------------------------------------------------------------------------------------------
# training
# ----------------------------------------------------------------------------------------------------------------------
async def run(args):
    torch.manual_seed(args.seed)
    np.random.seed(args.seed)
    device = torch.device(args.device if args.device != 'auto' else ('cuda' if torch.cuda.is_available() else 'cpu'))
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    raw_states = json.loads(Path(args.states).read_text(encoding='utf8'))['states']
    states = [State(s) for s in raw_states]
    by_idx = {s.idx: s for s in states}
    train_seeds = set(int(x) for x in args.train_seeds.split(',')) if args.train_seeds else None
    test_seeds = set(int(x) for x in args.test_seeds.split(',')) if args.test_seeds else None
    if train_seeds is None:
        all_seeds = sorted({s.seed for s in states})
        test_seeds = test_seeds or set(all_seeds[-2:])
        train_seeds = set(all_seeds) - test_seeds
    train = [s for s in states if s.seed in train_seeds]
    test = [s for s in states if s.seed in test_seeds]
    print(f'states {len(states)} · train {len(train)} ({sorted(train_seeds)}) · test {len(test)} ({sorted(test_seeds)})')
    print(f'tokens per state: mean {np.mean([len(s.tokens) for s in states]):.0f}, min {min(len(s.tokens) for s in states)}, '
          f'max {max(len(s.tokens) for s in states)}')
    vidx = build_vocab(states)
    net = PolicyNet(len(vidx), max(s.idx for s in states) + 1, hidden=args.hidden).to(device)
    with torch.no_grad():
        net.stop_bias.fill_(float(args.stop_bias))
    print(f'net: pieces={len(vidx)} d_in={net.d_in} hidden={args.hidden} params={sum(p.numel() for p in net.parameters())} stop_bias={args.stop_bias}')

    # result reference: legacy placements from the human-vs-legacy run
    ref = json.loads(Path(args.result).read_text(encoding='utf8'))
    ref_by = {(s['seed'], s['round']): s for s in ref['states']}
    legacy_placements = {}
    for s in states:
        r = ref_by.get((s.seed, s.round))
        legacy_placements[s.idx] = [{'uid': p['uid'], 'row': p['row'], 'col': p['col'], 'dir': p['dir']} for p in r['legacy']['chess']]

    pool = NodePool(workers=args.workers)
    t0 = time.time()
    await pool.start([s.idx for s in states])
    print(f'worker pool ready: {len(pool.workers)} workers in {time.time()-t0:.1f}s')

    # ---- base rewards (human layout) + legacy in the same env ----
    base_cache = out_dir / 'baselines.json'
    baselines = json.loads(base_cache.read_text(encoding='utf8')) if base_cache.exists() else {}
    need = [s for s in states if str(s.idx) not in baselines or 'human' not in baselines[str(s.idx)]]
    if need:
        groups = {}
        for s in need:
            groups[s.idx] = [placements_of(s.base), legacy_placements[s.idx]]
        res = await pool.rollout_groups(groups)
        for s in need:
            h, l = res[s.idx]
            baselines[str(s.idx)] = {'human': h, 'legacy_env': l}
        base_cache.write_text(json.dumps(baselines), encoding='utf8')
    for s in states:
        b = baselines[str(s.idx)]
        b['human_r'] = reward_of(b['human'])
        b['legacy_r'] = reward_of(b['legacy_env'])
        b['human_ok'] = reward_of(b['human']) is not None
    print('baselines: human reward ' + ' '.join(f'{s.idx}:{reward_of(baselines[str(s.idx)]["human"]):.3f}' for s in states[:5]) + ' ...')

    def metrics_of(s, key):
        return baselines[str(s.idx)][key]

    # ---- evaluation helper ----
    async def evaluate(tag, n_sample=8):
        net.eval()
        groups = {}
        greedy_layouts, sample_layouts = {}, {}
        with torch.no_grad():
            for s in states:
                logits = state_logits(net, s, vidx, device)
                full = torch.softmax(logits, dim=0)
                gi = int(torch.argmax(full).item())
                greedy_layouts[s.idx] = apply_token(s, s.base, s.tokens[gi]) if gi != s.stop_idx else dict(s.base)
                probs = full.cpu()
                picks = torch.multinomial(probs, n_sample, replacement=True).tolist()
                sample_layouts[s.idx] = [placements_of(apply_token(s, s.base, s.tokens[p]) if p != s.stop_idx else s.base) for p in picks]
                groups[s.idx] = [placements_of(greedy_layouts[s.idx])] + sample_layouts[s.idx]
        res = await pool.rollout_groups(groups)
        out = {'tag': tag, 'states': {}}
        for s in states:
            g = res[s.idx][0]
            sm = res[s.idx][1:]
            b = baselines[str(s.idx)]
            out['states'][s.idx] = {
                'seed': s.seed, 'round': s.round,
                'human': b['human'], 'legacy': b['legacy_env'],
                'rl_greedy': g, 'rl_sampled': sm,
            }
        for split, ss in (('train', train), ('test', test)):
            if not ss:
                continue
            agg = {}
            for arm, key in (('human', 'human'), ('legacy', 'legacy_env')):
                agg[arm] = metrics_summary([metrics_of(s, key) for s in ss])
            agg['rl_greedy'] = metrics_summary([res[s.idx][0] for s in ss])
            agg['rl_sampled_mean'] = metrics_summary([m for s in ss for m in res[s.idx][1:]])
            # per-state wins on leaks / reward
            win, tie, lose = 0, 0, 0
            rwin, rtie, rlose = 0, 0, 0
            for s in ss:
                g = res[s.idx][0]
                h = baselines[str(s.idx)]['human']
                if g.get('leaks', 1e9) < h.get('leaks', 1e9):
                    win += 1
                elif g.get('leaks', 1e9) == h.get('leaks', 1e9):
                    tie += 1
                else:
                    lose += 1
                rg, rh = reward_of(g), reward_of(h)
                if rg > rh + 1e-9:
                    rwin += 1
                elif rg >= rh - 1e-9:
                    rtie += 1
                else:
                    rlose += 1
            agg['vs_human'] = {'leaks_win_tie_lose': [win, tie, lose], 'reward_win_tie_lose': [rwin, rtie, rlose]}
            out[split] = agg
        return out

    # ---- training loop ----
    opt = torch.optim.Adam(net.parameters(), lr=args.lr)
    hist = []
    k = args.k
    use_amp = False
    t_train = time.time()
    for it in range(1, args.iters + 1):
        net.train()
        ti = time.time()
        # 1) sample K edit tokens per train state (conditional on non-STOP), build layouts
        groups = {}
        per_state = []
        for s in train:
            logits = state_logits(net, s, vidx, device)
            logp_full = torch.log_softmax(logits, dim=0)
            edit_logits = logits[:s.stop_idx]
            probs = torch.softmax(edit_logits, dim=0)
            idx = torch.multinomial(probs, k, replacement=True)
            lp = logp_full[idx]
            per_state.append((s, idx, lp, logits))
            layouts = []
            for j in idx.tolist():
                layouts.append(placements_of(apply_token(s, s.base, s.tokens[j])))
            groups[s.idx] = layouts
        # 2) rollouts
        ts = time.time()
        res = await pool.rollout_groups(groups)
        tr = time.time()
        # 3) REINFORCE
        loss_terms = []
        stats = {'adv': [], 'pos': 0, 'n': 0, 'dl': 0.0, 'dg': 0.0, 'dd': 0.0, 'stop_best': 0}
        for (s, idx, lp, logits) in per_state:
            b = baselines[str(s.idx)]
            rh = b['human_r']
            rews = []
            for m in res[s.idx]:
                r = reward_of(m)
                rews.append(r - rh if (r is not None and rh is not None) else -3.0)
            adv = torch.tensor([min(max(a, -3.0), 5.0) for a in rews], device=device, dtype=torch.float32)
            loss = -(adv * lp).mean()
            # entropy of the full categorical (including STOP)
            with torch.no_grad():
                p = torch.softmax(logits, dim=0)
                ent = float(-(p * torch.log_softmax(logits, dim=0)).sum().item())
            if args.ent > 0:
                all_logp = torch.log_softmax(logits, dim=0)
                p = torch.softmax(logits, dim=0)
                H = -(p * all_logp).sum()
                loss = loss - args.ent * H
            loss_terms.append(loss)
            stats['adv'].extend(rews)
            stats['pos'] += sum(1 for a in rews if a > 1e-9)
            stats['n'] += len(rews)
            for m in res[s.idx]:
                if m and not m.get('error') and b['human'] and not b['human'].get('error'):
                    stats['dl'] += (m.get('leaks', 0) - b['human'].get('leaks', 0))
                    stats['dg'] += (m.get('layerGainSum', 0) - b['human'].get('layerGainSum', 0))
                    stats['dd'] += (m.get('damageDealt', 0) - b['human'].get('damageDealt', 0))
        total_loss = torch.stack(loss_terms).mean()
        opt.zero_grad()
        total_loss.backward()
        torch.nn.utils.clip_grad_norm_(net.parameters(), 5.0)
        opt.step()
        rec = {
            'it': it, 'loss': float(total_loss.item()),
            'mean_adv': float(np.mean(stats['adv'])) if stats['adv'] else 0.0,
            'frac_better_human': stats['pos'] / max(1, stats['n']),
            'mean_dleaks_per_rollout': stats['dl'] / max(1, stats['n']),
            'mean_dgain': stats['dg'] / max(1, stats['n']),
            'mean_ddmg': stats['dd'] / max(1, stats['n']),
            'sample_s': round(ts - ti, 3), 'rollout_s': round(tr - ts, 3), 'update_s': round(time.time() - tr, 3),
            'stop_bias': float(net.stop_bias.detach().cpu()),
        }
        hist.append(rec)
        if it == 1 or it % args.log_every == 0 or it == args.iters:
            with torch.no_grad():
                # how often is STOP the argmax over train/test states, and the mean greedy token kind
                stops_tr = 0
                kinds = np.zeros(N_KINDS)
                for s in train:
                    gi = int(torch.argmax(state_logits(net, s, vidx, device)).item())
                    if gi == s.stop_idx:
                        stops_tr += 1
                    kinds[s.tokens[gi][0]] += 1
                stops_te = 0
                for s in test:
                    gi = int(torch.argmax(state_logits(net, s, vidx, device)).item())
                    if gi == s.stop_idx:
                        stops_te += 1
            print(f'it {it:4d} loss {rec["loss"]:+.4f} adv {rec["mean_adv"]:+.4f} better {rec["frac_better_human"]*100:5.1f}% '
                  f'dLeaks {rec["mean_dleaks_per_rollout"]:+.3f} dGain {rec["mean_dgain"]:+.2f} dDmg {rec["mean_ddmg"]:+.0f} '
                  f'stopArgmax tr{stops_tr}/{len(train)} te{stops_te}/{len(test)} stopBias {rec["stop_bias"]:+.3f} '
                  f'greedyKinds {dict(zip(KIND_NAMES, kinds.astype(int).tolist()))} '
                  f't {rec["sample_s"]:.2f}/{rec["rollout_s"]:.2f}/{rec["update_s"]:.2f}s (total {(time.time()-t_train):.0f}s)', flush=True)

    # ---- final evaluation ----
    ev = await evaluate('final')
    result = {
        'config': vars(args), 'n_states': len(states), 'train_seeds': sorted(train_seeds), 'test_seeds': sorted(test_seeds),
        'history': hist, 'eval': ev, 'baselines': baselines,
        'final': {
            'train': ev.get('train'), 'test': ev.get('test'),
        },
    }
    outp = out_dir / f'train-seed{args.seed}.json'
    outp.write_text(json.dumps(result), encoding='utf8')
    torch.save({'state_dict': net.state_dict(), 'vidx': vidx, 'args': vars(args)}, out_dir / f'policy-seed{args.seed}.pt')
    print(f'wrote {outp}')
    for split in ('train', 'test'):
        if split not in ev:
            continue
        a = ev[split]
        print(f'[{split}] human  leaks {a["human"]["leaks"]} gain {a["human"]["layerGainSum"]:.1f} dmg {a["human"]["damageDealt"]:.0f}')
        print(f'[{split}] legacy leaks {a["legacy"]["leaks"]} gain {a["legacy"]["layerGainSum"]:.1f} dmg {a["legacy"]["damageDealt"]:.0f}')
        print(f'[{split}] RL-greedy leaks {a["rl_greedy"]["leaks"]} gain {a["rl_greedy"]["layerGainSum"]:.1f} dmg {a["rl_greedy"]["damageDealt"]:.0f} '
              f'vs_human {a["vs_human"]}')
        print(f'[{split}] RL-sampled(8) leaks {a["rl_sampled_mean"]["leaks"]} (per {a["rl_sampled_mean"]["n"]} rollouts) '
              f'gain {a["rl_sampled_mean"]["layerGainSum"]:.1f} dmg {a["rl_sampled_mean"]["damageDealt"]:.0f}')
    await pool.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--states', default=str(RL_DIR / 'out' / 'rl-layout' / 'states.json'))
    ap.add_argument('--result', default=str(RL_DIR / 'out' / 'human-vs-legacy-layout' / 'result-8x12.json'))
    ap.add_argument('--out-dir', default=str(RL_DIR / 'out' / 'rl-layout'))
    ap.add_argument('--workers', type=int, default=24)
    ap.add_argument('--iters', type=int, default=120)
    ap.add_argument('--k', type=int, default=8)
    ap.add_argument('--lr', type=float, default=1e-3)
    ap.add_argument('--ent', type=float, default=0.02)
    ap.add_argument('--hidden', type=int, default=128)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--train-seeds', default='1011,1012,1018,1025,1035,1080')
    ap.add_argument('--test-seeds', default='1036,1037')
    ap.add_argument('--device', default='auto')
    ap.add_argument('--log-every', type=int, default=10)
    ap.add_argument('--stop-bias', type=float, default=0.5)
    args = ap.parse_args()
    asyncio.run(run(args))


if __name__ == '__main__':
    main()
