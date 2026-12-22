"""Tiny dense full-layout policy for the local prototype (not tracked).

Only compact rule-derived role features enter. No operator IDs, no skill tokens, no raw stats.
The encoder is 1-2 small Transformer layers; the policy is an autoregressive pointer over units.
"""
from __future__ import annotations

import math
import itertools
from dataclasses import dataclass
from typing import Dict, List, Tuple

import torch
import torch.nn as nn
import torch.nn.functional as F

TILES = [(r, c) for r in range(9, 13) for c in range(2, 11)]
DIRS = ['UP', 'RIGHT', 'DOWN', 'LEFT']
N_TILES = 36
N_DIRS = 4
N_ACT = N_TILES * N_DIRS + 1  # bench is last


def ordered_pieces(state: dict) -> List[dict]:
    """Canonical storage order only (uid). It is not a priority: the policy selects the next unit itself."""
    return sorted(state['pieces'], key=lambda p: int(p['uid']))


def collate_states(states: List[dict], dims: dict, device: torch.device) -> dict:
    b = len(states)
    u = max(len(s['pieces']) for s in states)
    uf = torch.zeros(b, u, dims['unit'], dtype=torch.float32)
    um = torch.zeros(b, u, dtype=torch.bool)
    legal = torch.zeros(b, u, N_TILES, dtype=torch.bool)
    unit_group = torch.zeros(b, u, dtype=torch.long)
    owned_visi = torch.zeros(b, dtype=torch.float32)
    ordered = []
    for bi, s in enumerate(states):
        ps = ordered_pieces(s)
        ordered.append(ps)
        group_ids = {}
        for i, p in enumerate(ps):
            uf[bi, i] = torch.tensor(p['features'], dtype=torch.float32)
            um[bi, i] = True
            legal[bi, i] = torch.tensor(p['legal'], dtype=torch.bool)
            base = p.get('base') or p.get('id') or p['uid']
            if base not in group_ids:
                group_ids[base] = len(group_ids) + 1
            unit_group[bi, i] = group_ids[base]
        visi_groups = {unit_group[bi, i].item() for i in range(len(ps))
                       if ps[i]['features'][16] > 0 and ps[i].get('zone') in ('board', 'hand')}
        owned_visi[bi] = float(len(visi_groups))
    tile_f = torch.tensor([[t['features'] for t in s['tiles']] for s in states], dtype=torch.float32)
    tile_ids = torch.arange(N_TILES, dtype=torch.long).unsqueeze(0).expand(b, -1).clone()
    bond_f = torch.tensor([[x['features'] for x in s['bonds']] for s in states], dtype=torch.float32)
    bond_ids = torch.arange(len(states[0]['bonds']), dtype=torch.long).unsqueeze(0).expand(b, -1).clone()
    glob = torch.tensor([s['global'] for s in states], dtype=torch.float32)
    cap = torch.tensor([s['cap'] for s in states], dtype=torch.long)
    ns = max(1, max(len(s.get('enemies', [])) for s in states))
    enemy_ids = torch.zeros(b, ns, dtype=torch.long)
    enemy_f = torch.zeros(b, ns, dims.get('enemy', 24), dtype=torch.float32)
    enemy_mask = torch.zeros(b, ns, dtype=torch.bool)
    for bi, s in enumerate(states):
        for ei, e in enumerate(s.get('enemies', [])):
            enemy_ids[bi, ei] = int(e['id'])
            enemy_f[bi, ei] = torch.tensor(e['features'], dtype=torch.float32)
            enemy_mask[bi, ei] = True
    out = dict(unit_feats=uf, unit_mask=um, legal_mask=legal, tile_feats=tile_f, tile_ids=tile_ids,
               bond_feats=bond_f, bond_ids=bond_ids, enemy_ids=enemy_ids, enemy_feats=enemy_f,
               enemy_mask=enemy_mask, global_feats=glob, cap=cap, unit_group=unit_group, owned_visi=owned_visi)
    out = {k: v.to(device) for k, v in out.items()}
    out['ordered'] = ordered
    return out


def decode_layout(state: dict, ordered: List[dict], actions: List[int]) -> List[dict]:
    layout = []
    for p, a in zip(ordered, actions):
        a = int(a)
        if a >= N_ACT - 1:
            continue
        t, d = a // N_DIRS, a % N_DIRS
        row, col = TILES[t]
        layout.append({'uid': p['uid'], 'row': row, 'col': col, 'dir': DIRS[d]})
    return layout


@dataclass
class ModelCfg:
    d_model: int = 48
    n_layers: int = 2
    n_heads: int = 4
    ffn: int = 96
    dropout: float = 0.1


class MinLayoutPolicy(nn.Module):
    def __init__(self, dims: dict, cfg: ModelCfg = ModelCfg()):
        super().__init__()
        self.dims = dict(dims)
        self.cfg = cfg
        d = cfg.d_model
        assert d % cfg.n_heads == 0
        self.unit_enc = nn.Sequential(nn.Linear(dims['unit'], d), nn.GELU(), nn.Linear(d, d))
        self.tile_enc = nn.Sequential(nn.Linear(dims['tile'], d), nn.GELU(), nn.Linear(d, d))
        self.bond_enc = nn.Sequential(nn.Linear(dims['bond'], d), nn.GELU(), nn.Linear(d, d))
        self.enemy_emb = nn.Embedding(dims.get('enemy_vocab', 1024), d)
        self.enemy_enc = nn.Sequential(nn.Linear(dims.get('enemy', 24), d), nn.GELU(), nn.Linear(d, d))
        self.global_enc = nn.Sequential(nn.Linear(dims['global'], d), nn.GELU(), nn.Linear(d, d))
        self.tile_emb = nn.Embedding(N_TILES, d)
        self.bond_emb = nn.Embedding(dims['bonds'], d)
        self.seg_emb = nn.Embedding(5, d)  # unit, tile, bond, enemy wave, global
        layer = nn.TransformerEncoderLayer(d_model=d, nhead=cfg.n_heads, dim_feedforward=cfg.ffn,
                                           dropout=cfg.dropout, activation='gelu', batch_first=True, norm_first=True)
        self.encoder = nn.TransformerEncoder(layer, num_layers=cfg.n_layers, enable_nested_tensor=False)
        self.ln = nn.LayerNorm(d)

        self.query = nn.Linear(2 * d, d)
        self.unit_key = nn.Linear(d, d)
        self.selector_query = nn.Linear(d, d)
        self.tile_key = nn.Linear(d, d)
        self.dir_emb = nn.Parameter(torch.randn(N_DIRS, d) * 0.02)
        self.bench_key = nn.Parameter(torch.randn(d) * 0.02)
        self.bench_emb = nn.Parameter(torch.randn(d) * 0.02)
        self.placement_proj = nn.Linear(3 * d, d)
        self.bench_proj = nn.Linear(d, d)
        # Dynamic bond-count context (per-step decoder state). New branch is zero-initialised so an old checkpoint
        # can be warm-started without changing its initial policy.
        self.bond_proj = nn.Linear(16, d)
        nn.init.zeros_(self.bond_proj.weight)
        nn.init.zeros_(self.bond_proj.bias)
        self.register_buffer('bond_thr_lo', torch.tensor([3.0, 2.0, 2.0, 2.0]), persistent=False)
        self.register_buffer('bond_thr_hi', torch.tensor([6.0, 3.0, 3.0, 999.0]), persistent=False)
        # Precomputed feature table for counts 0..6 (7^4 = 2401 rows). This replaces ~10 tiny tensor ops per
        # decoding step with one index_select. Values above 6 are clamped; thresholds are all <= 6.
        lo = self.bond_thr_lo[None, :]
        hi = self.bond_thr_hi[None, :]
        grid = torch.tensor(list(itertools.product(range(7), repeat=4)), dtype=torch.float32)
        tier = (grid >= lo).long() + (grid >= hi).long()
        has_hi = (hi < 900).float()
        gap = torch.where(tier == 0, (lo - grid).clamp(min=0),
                          torch.where((tier == 1) & (has_hi > 0), (hi - grid).clamp(min=0),
                                      torch.zeros_like(grid)))
        bond_table = torch.cat([grid / 6.0, tier.float() / 2.0, (tier > 0).float(), gap / 6.0], dim=-1)
        self.register_buffer('bond_feature_table', bond_table, persistent=False)
        self.hist_cell = nn.GRUCell(d, d)
        self.value_head = nn.Sequential(nn.Linear(d, d), nn.GELU(), nn.Linear(d, 1))

    def encode(self, batch: dict):
        uf = batch['unit_feats']; um = batch['unit_mask']
        b, nu = um.shape
        unit_x = self.unit_enc(uf)
        tile_x = self.tile_emb(batch['tile_ids']) + self.tile_enc(batch['tile_feats'])
        bond_x = self.bond_emb(batch['bond_ids']) + self.bond_enc(batch['bond_feats'])
        enemy_x = self.enemy_emb(batch['enemy_ids']) + self.enemy_enc(batch['enemy_feats'])
        glob_x = self.global_enc(batch['global_feats']).unsqueeze(1)
        unit_x = unit_x + self.seg_emb.weight[0]
        tile_x = tile_x + self.seg_emb.weight[1]
        bond_x = bond_x + self.seg_emb.weight[2]
        enemy_x = enemy_x + self.seg_emb.weight[3]
        glob_x = glob_x + self.seg_emb.weight[4]
        seq = torch.cat([unit_x, tile_x, bond_x, enemy_x, glob_x], dim=1)
        key_pad = torch.zeros(b, seq.size(1), dtype=torch.bool, device=seq.device)
        key_pad[:, :nu] = ~um
        ne = enemy_x.size(1)
        e0 = nu + N_TILES + bond_x.size(1)
        key_pad[:, e0:e0 + ne] = ~batch['enemy_mask']
        out = self.encoder(seq, src_key_padding_mask=key_pad)
        out = self.ln(out)
        units = out[:, :nu]
        tiles = out[:, nu:nu + N_TILES]
        glob = out[:, -1]
        return units, tiles, glob

    def forward(self, batch: dict, sample: bool = True, temperature: float = 1.0, greedy: bool = False):
        units, tiles, glob = self.encode(batch)
        b, nu, d = units.shape
        um = batch['unit_mask']; legal_mask = batch['legal_mask']; cap = batch['cap']
        tkeys = self.tile_key(tiles)
        ukeys = self.unit_key(units)
        # All static candidate tile+dir keys are constant across decoding steps.
        action_keys = (tkeys[:, :, None, :] + self.dir_emb[None, None, :, :]).reshape(b, N_ACT - 1, d)
        hist = units.new_zeros(b, d)
        remaining = um.clone()
        occupied = torch.zeros(b, N_TILES, dtype=torch.bool, device=units.device)
        placed = torch.zeros(b, dtype=torch.long, device=units.device)
        # Target-bond order in unit_feats[13:17]: lethania, preci, arcane, visi.
        bond_mem = batch['unit_feats'][:, :, 13:17] > 0.5
        counts = torch.zeros(b, 4, dtype=torch.long, device=units.device)
        counts[:, 3] = torch.clamp(batch.get('owned_visi', units.new_zeros(b)).long(), max=6)
        seen_group = torch.zeros(b, nu + 1, dtype=torch.bool, device=units.device)
        group_ids = batch.get('unit_group', torch.zeros(b, nu, dtype=torch.long, device=units.device))

        actions = torch.full((b, nu), N_ACT - 1, dtype=torch.long, device=units.device)
        logp_sum = units.new_zeros(b)
        ent_sum = units.new_zeros(b)
        ar = torch.arange(b, device=units.device)
        for _ in range(nu):
            active = remaining.any(dim=1)
            # The policy chooses which remaining unit to assign next; there is no fixed decoding order.
            sel_mask = remaining.clone()
            sel_mask[~active, 0] = True  # finite logits for a row that is already finished
            code = counts[:, 0] * 343 + counts[:, 1] * 49 + counts[:, 2] * 7 + counts[:, 3]
            bond_ctx = hist + self.bond_proj(self.bond_feature_table[code])
            sq = self.selector_query(bond_ctx)
            sel_logits = torch.bmm(ukeys, sq.unsqueeze(-1)).squeeze(-1) / math.sqrt(d)
            sel_logits = sel_logits.masked_fill(~sel_mask, float('-inf'))
            if temperature != 1.0:
                sel_logits = sel_logits / temperature
            sel_logp_all = F.log_softmax(sel_logits, dim=-1)
            sel_probs = sel_logp_all.exp()
            if greedy:
                sel_idx = sel_logits.argmax(dim=-1)
            elif sample:
                sel_idx = torch.multinomial(sel_probs, 1).squeeze(-1)
            else:
                sel_idx = sel_logits.argmax(dim=-1)
            sel_idx = torch.where(active, sel_idx, torch.zeros_like(sel_idx))
            sel_logp = sel_logp_all[ar, sel_idx]
            sel_ent = -(sel_probs * torch.where(sel_mask, sel_logp_all, torch.zeros_like(sel_logp_all))).sum(-1)
            hu = units[ar, sel_idx]
            q = self.query(torch.cat([hu, bond_ctx], dim=-1))
            # B,T,D,4 scores: query dot (tile key + direction key)
            sc = torch.bmm(action_keys, q.unsqueeze(-1)).squeeze(-1) / math.sqrt(d)
            bench_sc = (q * self.bench_key).sum(-1) / math.sqrt(d)
            logits = torch.cat([sc.reshape(b, -1), bench_sc[:, None]], dim=-1)
            legal_now = legal_mask[ar, sel_idx]
            can_place = legal_now & (~occupied) & (placed < cap)[:, None]
            m = can_place[:, :, None].expand(b, N_TILES, N_DIRS).reshape(b, -1)
            m = torch.cat([m, torch.ones(b, 1, dtype=torch.bool, device=units.device)], dim=-1)
            logits = logits.masked_fill(~m, float('-inf'))
            if temperature != 1.0:
                logits = logits / temperature
            all_logp = F.log_softmax(logits, dim=-1)
            probs = all_logp.exp()
            if greedy:
                a = logits.argmax(dim=-1)
            elif sample:
                a = torch.multinomial(probs, 1).squeeze(-1)
            else:
                a = logits.argmax(dim=-1)
            a = torch.where(active, a, torch.full_like(a, N_ACT - 1))
            logp_i = all_logp[ar, a]
            # masked-out actions have prob 0 and logp -inf; 0 * -inf would be NaN in the entropy
            ent_i = -(probs * torch.where(m, all_logp, torch.zeros_like(all_logp))).sum(-1)
            logp_sum = logp_sum + torch.where(active, sel_logp + logp_i, torch.zeros_like(logp_i))
            ent_sum = ent_sum + torch.where(active, sel_ent + ent_i, torch.zeros_like(ent_i))
            actions[ar, sel_idx] = torch.where(active, a, actions[ar, sel_idx])
            is_place = active & (a < N_ACT - 1)
            # Update dynamic distinct member counts when a newly seen base operator is actually placed.
            chosen_group = group_ids[ar, sel_idx]
            new_group = (~seen_group[ar, chosen_group]) & (chosen_group > 0)
            placed_new = is_place & new_group
            chosen_mem = bond_mem[ar, sel_idx] & placed_new.unsqueeze(-1)
            add_counts = torch.zeros(b, 4, dtype=torch.long, device=units.device)
            add_counts[:, :3] = chosen_mem[:, :3].long()
            counts = torch.clamp(counts + add_counts, max=6)
            seen_group[ar, chosen_group] = seen_group[ar, chosen_group] | placed_new
            tile_idx = (a // N_DIRS).clamp(max=N_TILES - 1)
            dir_idx = (a % N_DIRS).clamp(max=N_DIRS - 1)
            chosen_tile = tiles[ar, tile_idx]
            chosen_dir = self.dir_emb[dir_idx]
            place_vec = self.placement_proj(torch.cat([hu, chosen_tile, chosen_dir], dim=-1))
            bench_vec = self.bench_proj(hu)
            inp = torch.where(is_place[:, None], place_vec, bench_vec)
            new_hist = self.hist_cell(inp, hist)
            hist = torch.where(active[:, None], new_hist, hist)
            # Data-dependent Python `if tensor.any()` would force a GPU sync every step; use masked ops instead.
            occupied[ar, tile_idx] = occupied[ar, tile_idx] | is_place
            placed = placed + is_place.long()
            remaining[ar, sel_idx] = remaining[ar, sel_idx] & (~active)
        value = self.value_head(glob).squeeze(-1)
        return {'actions': actions, 'log_prob': logp_sum, 'entropy': ent_sum, 'value': value}
