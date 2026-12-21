"""实体记录 Transformer 编码器 + 候选打分器 + 三个输出头。

第一阶段（监督）用的策略网络骨架。它不绑定任何具体局面 schema：局面 JSON 由
``supervised.py`` 的适配器压成「实体记录」张量，这里只吃记录张量。

数据流（一次前向）
------------------
1. 实体记录编码：每个记录 = 一个 kind id（实体类型，0 保留给 padding）+ 一条
   定长数值特征向量。token = kind_emb(kind) + feat_mlp(feats) + pos_emb(position)，
   过 ``n_layers`` 层 pre-norm Transformer 自注意力（宽度 ``d_model``）。
2. 全局向量：所有有效记录 hidden 的 masked mean。
3. 候选打分：每个候选引用若干实体记录（``refs``，按 uid 索引），把被引用记录的
   hidden 做 masked mean，拼上全局向量 + 候选自身特征（leaks / leaderDmg / kills /
   complete / 单位数 / …）过 MLP，输出标量。候选个数变长，用 padding mask 处理，
   softmax 由上层损失在 mask 上做（本文件只出 logits）。
4. 三个头：policy 标量分数（每候选一个）、value 标量（本局己方胜率 logit）、
   辅助头（回归本轮结果，默认 3 维：leaks / leaderDmg / kills 的标准化值）。

所有张量都是 [B, N, …] 的 padded 批；``rec_mask`` / ``cand_mask`` 里 True 表示有效。
batch 内的 N 就是这个 batch 里最长的样本（由 collate 决定），不是全局上限。
"""

from __future__ import annotations

import json
import math
from dataclasses import asdict, dataclass, fields
from typing import Optional

import torch
from torch import Tensor, nn
from torch.nn import functional as F

# kind id 0 保留：它同时是 nn.Embedding 的 padding_idx，也是「这个位置没有记录」。
PAD_KIND = 0
# 候选引用的实体在 refs 张量里的填充值；-1 不会被 gather 到（clamp 后由 valid 掩掉）。
PAD_REF = -1


@dataclass
class ModelConfig:
    """网络结构配置。默认对应 spec 要求的 6 层 / 256 宽 / 4 头 / pre-norm。"""

    # --- 实体记录编码 ---
    kind_vocab: int = 512          # 实体类型表大小（哈希分桶，见 supervised.KIND_BUCKETS；须 ≥ 512）
    num_features: int = 8          # 每条记录的数值特征维数
    d_model: int = 256
    n_layers: int = 6
    n_heads: int = 4
    ffn_mult: float = 4.0          # 前馈隐层 = ffn_mult * d_model
    dropout: float = 0.0
    pre_norm: bool = True
    max_records: int = 256         # 单样本最多保留的记录数（超出截断，见 supervised.collate）

    # --- 候选打分 ---
    cand_features: int = 8         # 候选自身特征维数
    cand_hidden: int = 0           # 打分 MLP 隐层；0 表示 2 * d_model

    # --- 输出头 ---
    value_hidden: int = 128
    aux_dim: int = 3               # 辅助头回归的「本轮结果」维数

    # --- v2：候选布局（逐棋子落点）编码。place_dim = 0 时整条支路关闭（v1 的权重与形状完全不变） ---
    place_dim: int = 0             # 逐棋子 token 的宽度；>0 才建 PlacementEncoder
    place_layers: int = 2          # 候选内棋子之间的自注意力层数
    place_heads: int = 4
    place_feats: int = 28          # 每颗棋子的数值特征维数（见 train_ranker_v2.PLACE_FEAT_NAMES / obs.mjs PLACE_NUMS）
    place_char_vocab: int = 1      # 棋子身份 charId 词表大小（0 = padding）
    place_item_vocab: int = 1      # 装备身份词表大小（0 = 无装备 / padding）
    place_dir_vocab: int = 4       # 朝向（UP/RIGHT/DOWN/LEFT）
    place_cls_vocab: int = 5       # 位置类（0 pad / 1 melee / 2 ranged / 3 all / 4 high）
    place_prof_vocab: int = 1      # 职业词表大小（0 = padding）
    max_units: int = 12            # 单候选最多几颗棋子（超出截断）
    # --- v2：候选级「这个布局会被早停放弃吗」二分类头 ---
    # 为什么需要：打分头输出的是「预测漏怪数」，而被早停放弃（truncated:"stop"）的候选**本来就不该
    # 被选中**（它们就是因为漏怪太多被引擎扔掉的）。实测不打这个头时网络有 41 % 的选择落在 stop
    # 候选上。这个头与回归头**共享同一份候选表示**，标签是训练时已知的 truncated，部署时由布局预测。
    stop_head: bool = False

    # --- 数值特征冻结（给 JS 侧前向复现用；写进导出文件） ---
    def to_dict(self) -> dict:
        return asdict(self)

    @classmethod
    def from_dict(cls, d: dict) -> "ModelConfig":
        known = {f.name for f in fields(cls)}
        return cls(**{k: v for k, v in d.items() if k in known})


# ---------------------------------------------------------------------------
# 批
# ---------------------------------------------------------------------------


@dataclass
class EntityBatch:
    """一批样本的张量表示。

    形状约定（B = batch，N = batch 内最长记录数，C = 候选数，K = 每候选引用记录数）：

    - ``kind``       [B, N]   int64，实体类型 id，0 = padding
    - ``feats``      [B, N, F] float
    - ``rec_mask``   [B, N]   bool
    - ``refs``       [B, C, K] int64，候选引用的记录下标，-1 = padding
    - ``cand_feats`` [B, C, CF] float
    - ``cand_mask``  [B, C]   bool

    监督目标（推理时可为 None）：

    - ``value``      [B]       float，1 = 己方（seat）胜
    - ``aux``        [B, A]    float，本轮结果（已标准化）
    - ``utility``    [B, C]    float，候选效用（complete=false 的只是下界）
    - ``complete``   [B, C]    bool，该候选项是否为完整模拟

    v2 的候选布局支路（``place_dim > 0`` 时才有，否则全部 None —— v1 的调用完全不受影响）：

    - ``p_char``  [B, C, U]  int64，棋子的 charId 词表下标（0 = 未知/填充）
    - ``p_item``  [B, C, U]  int64，首件装备的词表下标（0 = 无）
    - ``p_dir``   [B, C, U]  int64，朝向 0..3
    - ``p_cls``   [B, C, U]  int64，位置类 0..4
    - ``p_prof``  [B, C, U]  int64，职业下标
    - ``p_feats`` [B, C, U, F] float，逐棋子的数值特征（格位 / 数据表战力 / 攻击范围覆盖 / 位移）
    - ``p_mask``  [B, C, U]  bool，该棋子位是否有效
    """

    kind: Tensor
    feats: Tensor
    rec_mask: Tensor
    refs: Tensor
    cand_feats: Tensor
    cand_mask: Tensor
    value: Optional[Tensor] = None
    aux: Optional[Tensor] = None
    utility: Optional[Tensor] = None
    complete: Optional[Tensor] = None
    p_char: Optional[Tensor] = None
    p_item: Optional[Tensor] = None
    p_dir: Optional[Tensor] = None
    p_cls: Optional[Tensor] = None
    p_prof: Optional[Tensor] = None
    p_feats: Optional[Tensor] = None
    p_mask: Optional[Tensor] = None

    @property
    def batch_size(self) -> int:
        return int(self.kind.shape[0])

    def to(self, device: torch.device | str) -> "EntityBatch":
        def mv(t: Optional[Tensor]) -> Optional[Tensor]:
            return None if t is None else t.to(device, non_blocking=True)

        return EntityBatch(
            kind=mv(self.kind),
            feats=mv(self.feats),
            rec_mask=mv(self.rec_mask),
            refs=mv(self.refs),
            cand_feats=mv(self.cand_feats),
            cand_mask=mv(self.cand_mask),
            value=mv(self.value),
            aux=mv(self.aux),
            utility=mv(self.utility),
            complete=mv(self.complete),
            p_char=mv(self.p_char),
            p_item=mv(self.p_item),
            p_dir=mv(self.p_dir),
            p_cls=mv(self.p_cls),
            p_prof=mv(self.p_prof),
            p_feats=mv(self.p_feats),
            p_mask=mv(self.p_mask),
        )


# ---------------------------------------------------------------------------
# 实体记录编码器
# ---------------------------------------------------------------------------


class _Block(nn.Module):
    """pre-norm（或 post-norm）Transformer 层；手写而不是 nn.TransformerEncoderLayer，
    是为了导出给 JS 时能逐算子对应（attention → 残差 → LN → MLP → 残差）。"""

    def __init__(self, cfg: ModelConfig):
        super().__init__()
        d = cfg.d_model
        self.pre_norm = cfg.pre_norm
        self.n_heads = cfg.n_heads
        self.head_dim = d // cfg.n_heads
        self.ln1 = nn.LayerNorm(d)
        self.qkv = nn.Linear(d, 3 * d)
        self.proj = nn.Linear(d, d)
        self.ln2 = nn.LayerNorm(d)
        hidden = int(round(cfg.ffn_mult * d))
        self.mlp = nn.Sequential(
            nn.Linear(d, hidden), nn.GELU(), nn.Dropout(cfg.dropout), nn.Linear(hidden, d)
        )
        self.drop = nn.Dropout(cfg.dropout)

    def _attn(self, x: Tensor, keep: Tensor) -> Tensor:
        b, n, d = x.shape
        qkv = self.qkv(x).reshape(b, n, 3, self.n_heads, self.head_dim).permute(2, 0, 3, 1, 4)
        q, k, v = qkv[0], qkv[1], qkv[2]
        # keep: [B, 1, 1, N] bool，True = 允许被关注（sdpa 的 bool attn_mask 语义）
        out = F.scaled_dot_product_attention(
            q, k, v, attn_mask=keep, dropout_p=self.drop.p if self.training else 0.0
        )
        return self.proj(out.transpose(1, 2).reshape(b, n, d))

    def forward(self, x: Tensor, keep: Tensor) -> Tensor:
        if self.pre_norm:
            x = x + self.drop(self._attn(self.ln1(x), keep))
            x = x + self.drop(self.mlp(self.ln2(x)))
        else:
            x = self.ln1(x + self.drop(self._attn(x, keep)))
            x = self.ln2(x + self.drop(self.mlp(x)))
        return x


class EntityEncoder(nn.Module):
    """实体记录 → 每记录 hidden [B,N,D] + 全局向量 [B,D]。"""

    def __init__(self, cfg: ModelConfig):
        super().__init__()
        if cfg.d_model % cfg.n_heads:
            raise ValueError(f"d_model={cfg.d_model} 不是 n_heads={cfg.n_heads} 的整数倍")
        d = cfg.d_model
        self.cfg = cfg
        self.kind_emb = nn.Embedding(cfg.kind_vocab, d, padding_idx=PAD_KIND)
        self.feat_mlp = nn.Sequential(nn.Linear(cfg.num_features, d), nn.GELU(), nn.Linear(d, d))
        self.pos_emb = nn.Embedding(cfg.max_records, d)
        self.ln_in = nn.LayerNorm(d)
        self.blocks = nn.ModuleList([_Block(cfg) for _ in range(cfg.n_layers)])
        self.ln_out = nn.LayerNorm(d)
        self._checked = False

    def forward(self, kind: Tensor, feats: Tensor, rec_mask: Tensor) -> tuple[Tensor, Tensor]:
        b, n = kind.shape
        if n > self.cfg.max_records:
            raise ValueError(f"记录数 {n} 超过 max_records={self.cfg.max_records}")
        if not self._checked:
            # 只在第一次前向校验一次：GPU 上 .item() 会同步，不该每步都做
            if int(kind.max().item()) >= self.cfg.kind_vocab:
                raise ValueError(
                    f"kind id 超出 kind_vocab={self.cfg.kind_vocab}"
                    "（supervised.KIND_BUCKETS 需要 ≤ kind_vocab）")
            self._checked = True
        pos = torch.arange(n, device=kind.device).unsqueeze(0).expand(b, n)
        x = self.kind_emb(kind) + self.feat_mlp(feats) + self.pos_emb(pos)
        x = self.ln_in(x)
        # bool attn_mask: True = 保留。形状 [B,1,1,N] 由 sdpa 广播到 [B,H,N,N]
        keep = rec_mask[:, None, None, :]
        for blk in self.blocks:
            x = blk(x, keep)
        x = self.ln_out(x)
        # padding 位置的输出清零，避免污染后续 gather / 池化
        x = x * rec_mask.unsqueeze(-1).to(x.dtype)
        m = rec_mask.unsqueeze(-1).to(x.dtype)
        pooled = x.sum(1) / m.sum(1).clamp(min=1.0)
        return x, pooled


# ---------------------------------------------------------------------------
# 候选打分器
# ---------------------------------------------------------------------------


class CandidateScorer(nn.Module):
    """候选引用实体（masked mean）+ 全局向量 + 候选自身特征 → 标量分数。"""

    def __init__(self, cfg: ModelConfig):
        super().__init__()
        d = cfg.d_model
        hidden = cfg.cand_hidden or 2 * d
        in_dim = d + d + cfg.cand_features + 2  # 被引用实体池化 + 全局 + 候选特征 + (log1p(K), 有无引用)
        self.mlp = nn.Sequential(
            nn.Linear(in_dim, hidden),
            nn.GELU(),
            nn.Dropout(cfg.dropout),
            nn.Linear(hidden, hidden),
            nn.GELU(),
            nn.Dropout(cfg.dropout),
            nn.Linear(hidden, 1),
        )

    def forward(
        self,
        hidden: Tensor,        # [B,N,D]
        rec_mask: Tensor,      # [B,N]
        refs: Tensor,          # [B,C,K] long，-1 = padding
        cand_feats: Tensor,    # [B,C,CF]
        cand_mask: Tensor,     # [B,C]
        global_vec: Tensor,    # [B,D]
    ) -> Tensor:
        b, c, k = refs.shape
        d = hidden.shape[-1]
        idx = refs.clamp(min=0)                                   # [B,C,K]
        valid = (refs >= 0) & cand_mask.unsqueeze(-1)             # [B,C,K]
        # 顺手把越界/指向 padding 记录的引用也判为无效（数据脏了不至于静默取到别的实体）
        safe = idx < hidden.shape[1]
        valid = valid & safe & rec_mask.gather(1, idx.reshape(b, -1)).reshape(b, c, k)
        idx = idx.clamp(max=hidden.shape[1] - 1)
        b_idx = torch.arange(b, device=hidden.device)[:, None, None]
        gathered = hidden[b_idx, idx]                             # [B,C,K,D]
        w = valid.unsqueeze(-1).to(gathered.dtype)
        ref_pool = (gathered * w).sum(2) / w.sum(2).clamp(min=1.0)
        cnt = torch.log1p(valid.sum(-1).to(gathered.dtype)).unsqueeze(-1)   # [B,C,1]
        has = (valid.sum(-1) > 0).to(gathered.dtype).unsqueeze(-1)          # [B,C,1]
        g = global_vec.unsqueeze(1).expand(b, c, d)
        x = torch.cat([ref_pool, g, cand_feats, cnt, has], dim=-1)
        return self.mlp(x).squeeze(-1)                            # [B,C] logits


# ---------------------------------------------------------------------------
# 整体网络
# ---------------------------------------------------------------------------


class CandidatePolicyNet(nn.Module):
    """编码器 + 打分器 + policy / value / aux 三个头。"""

    def __init__(self, cfg: ModelConfig):
        super().__init__()
        self.cfg = cfg
        self.encoder = EntityEncoder(cfg)
        self.scorer = CandidateScorer(cfg)
        d = cfg.d_model
        self.value_head = nn.Sequential(
            nn.Linear(d, cfg.value_hidden), nn.GELU(), nn.Linear(cfg.value_hidden, 1)
        )
        self.aux_head = nn.Sequential(
            nn.Linear(d, cfg.value_hidden), nn.GELU(), nn.Linear(cfg.value_hidden, cfg.aux_dim)
        )

    def forward(self, batch: EntityBatch, want_aux: bool = True) -> dict[str, Tensor]:
        hidden, g = self.encoder(batch.kind, batch.feats, batch.rec_mask)
        score = self.scorer(hidden, batch.rec_mask, batch.refs, batch.cand_feats, batch.cand_mask, g)
        # 无效候选给 -inf，让上层 softmax / 排序损失不会拿到它们
        score = score.masked_fill(~batch.cand_mask, float("-inf"))
        out = {
            "score": score,                                   # [B,C] logits
            "value": self.value_head(g).squeeze(-1),           # [B] logit
        }
        if want_aux:
            out["aux"] = self.aux_head(g)                      # [B,A]
        return out

    def policy_log_softmax(self, score: Tensor, cand_mask: Tensor) -> Tensor:
        """变长候选上的 log-softmax（全 -inf 的行会得到 NaN，调用前保证每样本至少 1 个有效候选）。"""
        return F.log_softmax(score.masked_fill(~cand_mask, float("-inf")), dim=-1)

    # -- 参数量 --------------------------------------------------------------
    def param_report(self) -> dict[str, int]:
        def count(module: nn.Module) -> int:
            return sum(p.numel() for p in module.parameters() if p.requires_grad)

        enc = count(self.encoder)
        rep = {
            "kind_emb": count(self.encoder.kind_emb),
            "feat_mlp": count(self.encoder.feat_mlp),
            "pos_emb": count(self.encoder.pos_emb),
            "transformer_blocks": count(self.encoder.blocks),
            "encoder_norms": count(self.encoder.ln_in) + count(self.encoder.ln_out),
            "encoder_total": enc,
            "candidate_scorer": count(self.scorer),
            "value_head": count(self.value_head),
            "aux_head": count(self.aux_head),
        }
        rep["total"] = self.n_params()
        return rep

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters() if p.requires_grad)

    def describe(self) -> str:
        rep = self.param_report()
        tot = rep["total"]
        lines = [f"CandidatePolicyNet 参数 {tot:,}"]
        for k in ("kind_emb", "feat_mlp", "pos_emb", "transformer_blocks", "encoder_norms",
                  "candidate_scorer", "value_head", "aux_head"):
            lines.append(f"  {k:<20s} {rep[k]:>10,}  ({100.0 * rep[k] / tot:5.1f}%)")
        c = self.cfg
        lines.append(
            f"  cfg: d_model={c.d_model} layers={c.n_layers} heads={c.n_heads} "
            f"pre_norm={c.pre_norm} ffn_mult={c.ffn_mult} kind_vocab={c.kind_vocab}"
        )
        return "\n".join(lines)


# ---------------------------------------------------------------------------
# v2：候选布局（逐棋子落点）编码器
# ---------------------------------------------------------------------------
# 为什么单独一条支路（这是 v2 相对 v1 的核心改动）
# ------------------------------------------------
# v1 把候选压成 8 个标量（其中 3 个是「几颗棋子 / 平均行 / 平均列」），位置信息来自
# *备战之前* 的 `state.board` —— 也就是说网络在评价一个它看不见的布局。v2 让每个上阵棋子
# 都成为一个 token：身份（charId embedding）+ 格位（row/col 与相对原站位的位移）+ 朝向 +
# 装备 + 精锐 + 位置类 + 数据表战力 + 该格的攻击范围覆盖 / 阻挡位。
#
# 关键约束：同一行的所有候选共享同一份局面，所以局面编码（``EntityEncoder``）只跑一次，
# 布局支路只吃候选自己的单位表（$O(C\cdot U)$ 个短序列）。这就是「候选级输入，不重编码局面」。


class PlacementEncoder(nn.Module):
    """一个候选的 U 个棋子 token → 候选向量 [B, C, place_dim]。

    结构：token = char_emb + item_emb + dir_emb + cls_emb + prof_emb + feat_mlp(nums)，
    再过 ``place_layers`` 层候选内自注意力（masked），最后做 masked mean。单层宽度很小
    （默认 128 / 2 层），因为序列长度只有上阵棋子数（≤ 12）。
    """

    def __init__(self, cfg: ModelConfig):
        super().__init__()
        if cfg.place_dim % cfg.place_heads:
            raise ValueError("place_dim 不是 place_heads 的整数倍")
        d = cfg.place_dim
        self.cfg = cfg
        e_char = min(64, d // 2)
        e_item = min(32, d // 4)
        e_dir = 8
        e_cls = 8
        e_prof = 8
        self.char_emb = nn.Embedding(cfg.place_char_vocab, e_char, padding_idx=0)
        self.item_emb = nn.Embedding(cfg.place_item_vocab, e_item, padding_idx=0)
        self.dir_emb = nn.Embedding(cfg.place_dir_vocab, e_dir)
        self.cls_emb = nn.Embedding(cfg.place_cls_vocab, e_cls)
        self.prof_emb = nn.Embedding(cfg.place_prof_vocab, e_prof)
        self.feat_mlp = nn.Sequential(
            nn.Linear(cfg.place_feats, d), nn.GELU(), nn.Linear(d, d)
        )
        self.merge = nn.Linear(e_char + e_item + e_dir + e_cls + e_prof + d, d)
        self.ln_in = nn.LayerNorm(d)
        # 复用一个极简的 block：把 EntityEncoder 的 _Block 配置成 place 的形状
        pcfg = ModelConfig(
            d_model=d, n_layers=cfg.place_layers, n_heads=cfg.place_heads,
            ffn_mult=cfg.ffn_mult, dropout=cfg.dropout, pre_norm=cfg.pre_norm,
            max_records=cfg.max_units,
        )
        self.blocks = nn.ModuleList([_Block(pcfg) for _ in range(cfg.place_layers)])
        self.ln_out = nn.LayerNorm(d)

    def forward(
        self,
        p_char: Tensor, p_item: Tensor, p_dir: Tensor, p_cls: Tensor, p_prof: Tensor,
        p_feats: Tensor, p_mask: Tensor,
    ) -> Tensor:
        b, c, u = p_char.shape
        x = self.merge(torch.cat([
            self.char_emb(p_char),
            self.item_emb(p_item),
            self.dir_emb(p_dir),
            self.cls_emb(p_cls),
            self.prof_emb(p_prof),
            self.feat_mlp(p_feats),
        ], dim=-1))
        x = self.ln_in(x).reshape(b * c, u, -1)
        keep = p_mask.reshape(b * c, 1, 1, u)  # True = 允许被关注
        for blk in self.blocks:
            x = blk(x, keep)
        x = self.ln_out(x) * p_mask.reshape(b * c, u, 1).to(x.dtype)
        pooled = x.sum(1) / p_mask.reshape(b * c, u, 1).sum(1).clamp(min=1.0)
        return pooled.reshape(b, c, -1)


class CandidatePolicyNetV2(nn.Module):
    """v2：实体编码器（局面，跑一次）+ 布局编码器（每候选）+ 打分器。

    ``place_dim == 0`` 时退化成 v1 的形状（但打分器输入多算了一项 0 向量，所以权重不通用）。
    """

    def __init__(self, cfg: ModelConfig):
        super().__init__()
        self.cfg = cfg
        self.encoder = EntityEncoder(cfg)
        d = cfg.d_model
        self.place = PlacementEncoder(cfg) if cfg.place_dim > 0 else None
        self.scorer = CandidateScorerV2(cfg)
        self.value_head = nn.Sequential(
            nn.Linear(d, cfg.value_hidden), nn.GELU(), nn.Linear(cfg.value_hidden, 1)
        )
        self.aux_head = nn.Sequential(
            nn.Linear(d, cfg.value_hidden), nn.GELU(), nn.Linear(cfg.value_hidden, cfg.aux_dim)
        )

    def forward(self, batch: EntityBatch, want_aux: bool = True) -> dict[str, Tensor]:
        hidden, g = self.encoder(batch.kind, batch.feats, batch.rec_mask)
        place = None
        if self.place is not None:
            place = self.place(batch.p_char, batch.p_item, batch.p_dir, batch.p_cls,
                               batch.p_prof, batch.p_feats, batch.p_mask)
            # padding 候选（0 颗棋子）会让候选内注意力全 mask。不同后端对「整行被 mask」的
            # 返回值不一致（math 后端是 NaN，flash 是 0），这里显式清零，不让 NaN 有机会
            # 通过 0*NaN 的反向传播污染权重。
            place = torch.nan_to_num(place, 0.0) * batch.cand_mask.unsqueeze(-1).to(place.dtype)
        raw = self.scorer(hidden, batch.rec_mask, batch.refs, batch.cand_feats,
                          batch.cand_mask, g, place)
        if self.cfg.stop_head:
            score = raw[..., 0]
            stop = raw[..., 1].masked_fill(~batch.cand_mask, 0.0)
        else:
            score = raw
            stop = None
        score = score.masked_fill(~batch.cand_mask, float("-inf"))
        out = {"score": score, "value": self.value_head(g).squeeze(-1)}
        if stop is not None:
            out["stop_logit"] = stop
        if want_aux:
            out["aux"] = self.aux_head(g)
        return out

    # -- 参数量 --------------------------------------------------------------
    def param_report(self) -> dict[str, int]:
        def count(module: nn.Module) -> int:
            return sum(p.numel() for p in module.parameters() if p.requires_grad)

        rep = {
            "kind_emb": count(self.encoder.kind_emb),
            "feat_mlp": count(self.encoder.feat_mlp),
            "pos_emb": count(self.encoder.pos_emb),
            "transformer_blocks": count(self.encoder.blocks),
            "encoder_total": count(self.encoder),
            "placement": count(self.place) if self.place is not None else 0,
            "candidate_scorer": count(self.scorer),
            "value_head": count(self.value_head),
            "aux_head": count(self.aux_head),
        }
        rep["total"] = self.n_params()
        return rep

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters() if p.requires_grad)

    def describe(self) -> str:
        rep = self.param_report()
        tot = rep["total"]
        lines = [f"CandidatePolicyNetV2 参数 {tot:,}"]
        for k in ("kind_emb", "feat_mlp", "pos_emb", "transformer_blocks", "encoder_total",
                  "placement", "candidate_scorer", "value_head", "aux_head"):
            lines.append(f"  {k:<20s} {rep[k]:>10,}  ({100.0 * rep[k] / tot:5.1f}%)")
        c = self.cfg
        lines.append(
            f"  cfg: d_model={c.d_model} layers={c.n_layers} heads={c.n_heads} "
            f"kind_vocab={c.kind_vocab} place_dim={c.place_dim} place_layers={c.place_layers} "
            f"cand_features={c.cand_features}"
        )
        return "\n".join(lines)


class CandidateScorerV2(nn.Module):
    """被引用实体池化 + 全局向量 + 候选标量 + 布局向量 → 标量分数。"""

    def __init__(self, cfg: ModelConfig):
        super().__init__()
        self.cfg = cfg
        d = cfg.d_model
        pd = cfg.place_dim
        hidden = cfg.cand_hidden or 2 * d
        in_dim = d + d + cfg.cand_features + pd + 2
        n_out = 2 if cfg.stop_head else 1
        self.mlp = nn.Sequential(
            nn.Linear(in_dim, hidden),
            nn.GELU(),
            nn.Dropout(cfg.dropout),
            nn.Linear(hidden, hidden),
            nn.GELU(),
            nn.Dropout(cfg.dropout),
            nn.Linear(hidden, n_out),
        )

    def forward(
        self,
        hidden: Tensor,        # [B,N,D]
        rec_mask: Tensor,      # [B,N]
        refs: Tensor,          # [B,C,K] long，-1 = padding
        cand_feats: Tensor,    # [B,C,CF]
        cand_mask: Tensor,     # [B,C]
        global_vec: Tensor,    # [B,D]
        place: Optional[Tensor],  # [B,C,PD] 或 None
    ) -> Tensor:
        b, c, k = refs.shape
        d = hidden.shape[-1]
        idx = refs.clamp(min=0)
        valid = (refs >= 0) & cand_mask.unsqueeze(-1)
        safe = idx < hidden.shape[1]
        valid = valid & safe & rec_mask.gather(1, idx.reshape(b, -1)).reshape(b, c, k)
        idx = idx.clamp(max=hidden.shape[1] - 1)
        b_idx = torch.arange(b, device=hidden.device)[:, None, None]
        gathered = hidden[b_idx, idx]
        w = valid.unsqueeze(-1).to(gathered.dtype)
        ref_pool = (gathered * w).sum(2) / w.sum(2).clamp(min=1.0)
        cnt = torch.log1p(valid.sum(-1).to(gathered.dtype)).unsqueeze(-1)
        has = (valid.sum(-1) > 0).to(gathered.dtype).unsqueeze(-1)
        g = global_vec.unsqueeze(1).expand(b, c, d)
        parts = [ref_pool, g, cand_feats]
        if self.cfg.place_dim > 0:
            parts.append(place if place is not None else
                         hidden.new_zeros(b, c, self.cfg.place_dim))
        parts.extend([cnt, has])
        x = torch.cat(parts, dim=-1)
        out = self.mlp(x)                                         # [B,C,1] 或 [B,C,2]
        return out if self.cfg.stop_head else out.squeeze(-1)     # stop_head 时第 1 列是 stop logit


def build_model_v2(preset_or_cfg: str | ModelConfig | dict = "default") -> CandidatePolicyNetV2:
    if isinstance(preset_or_cfg, str):
        cfg = PRESETS[preset_or_cfg]
    elif isinstance(preset_or_cfg, dict):
        cfg = ModelConfig.from_dict(preset_or_cfg)
    else:
        cfg = preset_or_cfg
    return CandidatePolicyNetV2(cfg)


# ---------------------------------------------------------------------------
# 命名配置（冒烟测试与 NOTES 用的实测口径）
# ---------------------------------------------------------------------------

PRESETS: dict[str, ModelConfig] = {
    # spec 默认：6 层 / 256 宽 / 4 头 / pre-norm
    "default": ModelConfig(),
    # 3.0M 参数档
    "3m": ModelConfig(d_model=192, n_layers=6, n_heads=4, cand_hidden=384, value_hidden=96),
    # 10.0M 参数档
    "10m": ModelConfig(d_model=320, n_layers=7, n_heads=8, cand_hidden=640, value_hidden=160),
}


def build_model(preset_or_cfg: str | ModelConfig | dict = "default") -> CandidatePolicyNet:
    if isinstance(preset_or_cfg, str):
        cfg = PRESETS[preset_or_cfg]
    elif isinstance(preset_or_cfg, dict):
        cfg = ModelConfig.from_dict(preset_or_cfg)
    else:
        cfg = preset_or_cfg
    return CandidatePolicyNet(cfg)


if __name__ == "__main__":  # 参数量速查：python model.py
    for name, cfg in PRESETS.items():
        print(f"--- preset {name} ---")
        print(build_model(cfg).describe())
        print(json.dumps(cfg.to_dict(), ensure_ascii=False))
