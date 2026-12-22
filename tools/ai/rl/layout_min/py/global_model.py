"""Three-head global layout policy for behaviour cloning capacity tests.

One forward pass produces:
  1. a selection logit for every available operator (board vs bench)
  2. a unit x tile position score matrix
  3. a direction logit for every unit once a tile is assigned

The decoder assigns distinct tiles with a maximum-weight matching.  It is deliberately
separate from the old autoregressive pointer so the two semantics can be compared.
"""
from __future__ import annotations

import math
from dataclasses import dataclass

import torch
import torch.nn as nn
import torch.nn.functional as F

from min_model import MinLayoutPolicy, ModelCfg, N_TILES, N_DIRS


class GlobalLayoutPolicy(MinLayoutPolicy):
    """Encoder shared with the old policy; new global selection/position/direction heads."""
    def __init__(self, dims: dict, cfg: ModelCfg = ModelCfg()):
        super().__init__(dims, cfg)
        d = cfg.d_model
        self.select_head = nn.Sequential(nn.Linear(d, d), nn.GELU(), nn.Linear(d, 1))
        self.pos_unit = nn.Linear(d, d)
        self.pos_tile = nn.Linear(d, d)
        self.dir_head = nn.Sequential(nn.Linear(3 * d, d), nn.GELU(), nn.Linear(d, N_DIRS))
        self.bond_pred_head = nn.Sequential(nn.Linear(d, d), nn.GELU(), nn.Linear(d, 4 * 7))
        # Group/base-level selection count: classes 0..MAX_GROUP_COUNT.
        self.group_count_head = nn.Sequential(nn.Linear(d, d), nn.GELU(), nn.Linear(d, 4))
        # This branch is used from scratch for BC, unlike the old zero-init warm-start branch.
        nn.init.normal_(self.bond_proj.weight, std=0.02)
        nn.init.zeros_(self.bond_proj.bias)

    def bond_counts(self, batch: dict, selected: torch.Tensor) -> torch.Tensor:
        """Distinct-base final bond counts implied by a selected set.

        `selected` is a float/bool [B,N] mask.  Bond masks are the four target-bond
        indicators at unit features 13:17, matching the old decoder.
        """
        mem = (batch['unit_feats'][:, :, 13:17] > 0.5).float()
        gid = batch['unit_group']
        maxg = int(gid.max().item()) if gid.numel() else 0
        if maxg <= 0:
            return torch.zeros((selected.shape[0], 4), dtype=torch.long, device=selected.device)
        # Ignore group 0 (padding); one_hot positions 1..maxg.
        gm = F.one_hot(gid, maxg + 1).float()[:, :, 1:]
        sel = selected.float().unsqueeze(-1)
        group_selected = (sel * gm).amax(dim=1)             # [B,G]
        group_mem = ((mem.unsqueeze(2) * gm.unsqueeze(-1)).amax(dim=1) > 0.5).float()  # [B,G,4]
        counts = (group_selected.unsqueeze(-1) * group_mem).sum(dim=1).round().long()  # [B,4]
        # The old sequential decoder initialised visi from already-owned visi groups.
        counts[:, 3] = torch.maximum(counts[:, 3], batch['owned_visi'].long())
        return counts.clamp(0, 6)

    def bond_context(self, batch: dict, selected: torch.Tensor):
        counts = self.bond_counts(batch, selected)
        code = (counts[:, 0] * 343 + counts[:, 1] * 49 + counts[:, 2] * 7 + counts[:, 3]).long()
        return counts, self.bond_proj(self.bond_feature_table[code])

    def encode_global(self, batch: dict):
        units, tiles, glob = self.encode(batch)
        return units, tiles, glob

    def select_logits(self, units: torch.Tensor) -> torch.Tensor:
        return self.select_head(units).squeeze(-1)  # [B,N]

    def group_embeddings(self, batch: dict, units: torch.Tensor):
        gid = batch['unit_group']
        maxg = int(gid.max().item()) if gid.numel() else 0
        if maxg <= 0:
            return units.new_zeros((units.size(0), 0, units.size(-1))), units.new_zeros((units.size(0), 0))
        gm = F.one_hot(gid, maxg + 1).float()[:, :, 1:]  # [B,N,G]
        sizes = gm.sum(dim=1)                             # [B,G]
        emb = (units.unsqueeze(2) * gm.unsqueeze(-1)).sum(dim=1) / sizes.unsqueeze(-1).clamp(min=1.0)
        return emb, sizes

    def group_count_logits(self, batch: dict, units: torch.Tensor):
        emb, sizes = self.group_embeddings(batch, units)
        logits = self.group_count_head(emb)               # [B,G,4]
        counts = torch.arange(logits.size(-1), device=logits.device).view(1, 1, -1)
        logits = logits.masked_fill(counts > sizes.unsqueeze(-1), -1e9)
        return logits, sizes

    def position_logits(self, units: torch.Tensor, tiles: torch.Tensor, bond_ctx: torch.Tensor) -> torch.Tensor:
        q = self.pos_unit(units) + bond_ctx.unsqueeze(1)
        k = self.pos_tile(tiles)
        return torch.bmm(q, k.transpose(1, 2)) / math.sqrt(q.size(-1))  # [B,N,36]

    def direction_logits(self, units: torch.Tensor, tiles: torch.Tensor,
                         bond_ctx: torch.Tensor, tile_idx: torch.Tensor) -> torch.Tensor:
        ti = tile_idx.clamp(min=0, max=N_TILES - 1)
        gather_idx = ti.unsqueeze(-1).expand(-1, -1, tiles.size(-1))
        tv = tiles.gather(1, gather_idx)                    # [B,N,d]
        ctx = bond_ctx.unsqueeze(1).expand(-1, units.size(1), -1)
        return self.dir_head(torch.cat([units, tv, ctx], dim=-1))  # [B,N,4]

    def forward_bc(self, batch: dict, selected: torch.Tensor,
                   tile_target: torch.Tensor, dir_target: torch.Tensor,
                   bond_weight: float = 0.0, select_weight: float = 1.0,
                   pos_weight: float = 1.0, dir_weight: float = 1.0):
        """Teacher-forced supervised loss.  Labels are only used on valid, selected units."""
        units, tiles, _glob = self.encode_global(batch)
        valid = batch['unit_mask']
        sel = selected.float().clamp(0, 1)
        sel_logits = self.select_logits(units)
        loss_sel = F.binary_cross_entropy_with_logits(sel_logits, sel, reduction='none')
        loss_sel = (loss_sel * valid.float()).sum() / valid.float().sum().clamp(min=1)

        _counts, bctx = self.bond_context(batch, selected & valid)
        pos_logits = self.position_logits(units, tiles, bctx)
        # Mask illegal tiles for every valid unit.
        neg = torch.tensor(-1e9, dtype=pos_logits.dtype, device=pos_logits.device)
        pos_masked = pos_logits.masked_fill(~batch['legal_mask'], neg)
        sel_mask = selected.bool() & valid
        if sel_mask.any():
            loss_pos = F.cross_entropy(pos_masked[sel_mask], tile_target[sel_mask].long())
        else:
            loss_pos = pos_logits.sum() * 0.0

        d_logits = self.direction_logits(units, tiles, bctx, tile_target.long())
        if sel_mask.any():
            loss_dir = F.cross_entropy(d_logits[sel_mask], dir_target[sel_mask].long())
        else:
            loss_dir = d_logits.sum() * 0.0
        # Auxiliary final bond-count supervision through the selection probabilities.
        p = torch.sigmoid(sel_logits) * valid.float()
        pooled = (units * p.unsqueeze(-1)).sum(dim=1) / p.sum(dim=1, keepdim=True).clamp(min=1.0)
        bond_logits = self.bond_pred_head(pooled).view(-1, 4, 7)
        target_counts = self.bond_counts(batch, selected & valid)
        loss_bond = F.cross_entropy(bond_logits.reshape(-1, 7), target_counts.reshape(-1))
        return {'loss': select_weight * loss_sel + pos_weight * loss_pos + dir_weight * loss_dir + bond_weight * loss_bond,
                'loss_select': loss_sel.detach(), 'loss_position': loss_pos.detach(),
                'loss_direction': loss_dir.detach(),
                'loss_bond': loss_bond.detach(),
                'units': units, 'tiles': tiles}
