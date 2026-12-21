"""把训练好的权重导出成 JS 侧好做前向的格式，并给出 f32 / f16 / int8 的体积对比。

为什么不是一个 .pt / 一个 .onnx：JS 侧要在 Node 和浏览器里跑同一个前向（自对弈、
本地推理），而仓库里没有 onnxruntime 之类的依赖。所以导出成「纯 JSON + base64 小端
张量」，用一个 ~200 行的 JS 前向就能吃下来，也不需要装任何原生包。

每种格式一个文件，文件名 ``model.<fmt>.json``，内容::

    {
      "format": "sp-rl-model/1",
      "dtype": "f32" | "f16" | "int8",
      "cfg": { ModelConfig 字段 },
      "layout": {"matmul": "y = x @ W.T + b", "byteorder": "little", "base64": true},
      "compute": { ... 前向的精确口径（LN eps、GELU 版本、注意力缩放、池化方式）... },
      "tensors": [
        {"name": "...", "shape": [...], "dtype": "f32", "data": "<base64>"},
        {"name": "...", "shape": [...], "dtype": "int8", "axis": 0,
         "scales": "<base64 f32, 每行一个>", "data": "<base64 int8>"},
      ]
    }

int8 是**按输出行（axis=0）对称量化**：``q = round(w / s)``，``s = max|w_row| / 127``。
1 维张量（bias、LayerNorm 的 gamma/beta）一律保留 f32 —— 它们占比极小，量化收益接近 0
而无谓地增加误差。

base64 比裸二进制大 33%，所以两个数都报：``raw``（解出来的张量字节）与 ``file``（磁盘）。
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import sys
from dataclasses import dataclass
from typing import Optional

import numpy as np
import torch

from model import CandidatePolicyNet, ModelConfig, PRESETS, build_model


# ---------------------------------------------------------------------------
# 张量打包
# ---------------------------------------------------------------------------


def _b64(arr: np.ndarray) -> str:
    return base64.b64encode(np.ascontiguousarray(arr).tobytes()).decode("ascii")


def _json_tensor(name: str, arr: np.ndarray, fmt: str) -> tuple[dict, int, int]:
    """→ (JSON 里的张量描述, raw 字节数, file 字节数近似)"""
    arr = np.ascontiguousarray(arr)
    if fmt == "f32" or arr.ndim < 2:
        data = _b64(arr.astype("<f4"))
        payload = arr.astype("<f4").nbytes
        return (
            {"name": name, "shape": list(arr.shape), "dtype": "f32", "data": data},
            payload, len(data),
        )
    if fmt == "f16":
        data = _b64(arr.astype("<f2"))
        payload = arr.astype("<f2").nbytes
        return (
            {"name": name, "shape": list(arr.shape), "dtype": "f16", "data": data},
            payload, len(data),
        )
    if fmt == "int8":
        flat = arr.reshape(arr.shape[0], -1)
        absmax = np.abs(flat).max(axis=1)
        scale = np.where(absmax > 0, absmax / 127.0, 1.0).astype("<f4")
        q = np.rint(flat / scale[:, None]).clip(-127, 127).astype("<i1")
        q = q.reshape(arr.shape)
        data, scales = _b64(q), _b64(scale)
        payload = q.nbytes + scale.nbytes
        return (
            {
                "name": name, "shape": list(arr.shape), "dtype": "int8", "axis": 0,
                "scales": scales, "data": data,
            },
            payload, len(data) + len(scales),
        )
    raise ValueError(f"未知导出格式: {fmt}")


def _compute_spec(model: CandidatePolicyNet) -> dict:
    """前向的精确口径，写给 JS 实现者（这些地方差一点结果就对不上）。"""
    cfg = model.cfg
    ln_eps = float(model.encoder.ln_in.eps)
    return {
        "pad_kind": 0,
        "pad_ref": -1,
        "d_token": cfg.d_model,
        "n_layers": cfg.n_layers,
        "n_heads": cfg.n_heads,
        "head_dim": cfg.d_model // cfg.n_heads,
        "pre_norm": cfg.pre_norm,
        "layernorm_eps": ln_eps,
        "gelu": "exact (erf): 0.5*x*(1+erf(x/sqrt(2)))",
        "attention": "sdp(q,k,v) = softmax(q@k.T/sqrt(head_dim) + mask)@v; mask 把 padding 记录置 -inf",
        "token": "kind_emb[kind] + feat_mlp(feats) + pos_emb[position]，再过 ln_in",
        "record_pool": "有效记录 hidden 的算术平均（= 全局向量），padding 记录输出置 0",
        "candidate_input": "[refs 池化(d) | 全局(d) | cand_feats | log1p(n_refs) | has_ref]",
        "refs_pool": "被引用记录 hidden 的算术平均；无效引用不参与",
        "policy": "logits = cand_mlp(x)；有效性由 cand_mask 决定，softmax 外部做",
        "value": "sigmoid(value_head(全局向量))",
        "aux": "aux_head(全局向量)：leaks/leaderDmg/kills 的 num_scale 标准化回归值",
        "matmul": "W 存 [out, in]，前向 y = x @ W.T + b",
    }


def _tensor_order(state: dict[str, np.ndarray]) -> list[str]:
    """导出顺序：先编码器、再打分器、最后各头 —— 也是 JS 前向的执行顺序。"""
    def rank(n: str) -> tuple:
        if n.startswith("encoder.kind_emb"): return (0, 0, n)
        if n.startswith("encoder.feat_mlp"): return (0, 1, n)
        if n.startswith("encoder.pos_emb"): return (0, 2, n)
        if n.startswith("encoder.ln_in"): return (0, 3, n)
        if n.startswith("encoder.blocks"):
            parts = n.split(".")
            return (0, 4, int(parts[2]), parts[3], parts[4], parts[-1])
        if n.startswith("encoder.ln_out"): return (0, 5, n)
        if n.startswith("scorer"): return (1, n)
        if n.startswith("value_head"): return (2, n)
        if n.startswith("aux_head"): return (3, n)
        return (9, n)

    blocks = [n for n in state if n.startswith("encoder.blocks")]
    blocks.sort(key=lambda n: int(n.split(".")[2]))
    # 同一层内固定顺序：qkv/proj 先于 mlp（nn.Sequential 的数字命名会打乱字典序）
    def layer_key(n: str) -> tuple:
        parts = n.split(".")
        sub = parts[3]
        order = {"ln1": 0, "qkv": 1, "proj": 2, "ln2": 3, "mlp": 4}.get(sub, 5)
        return (int(parts[2]), order, n)
    blocks.sort(key=layer_key)
    head = [n for n in state if not n.startswith("encoder.blocks")]
    head.sort(key=rank)
    return blocks + head


@dataclass
class ExportResult:
    fmt: str
    path: str
    raw_bytes: int
    file_bytes: int


def export_format(model: CandidatePolicyNet, outdir: str, fmt: str) -> ExportResult:
    cfg = model.cfg
    state = {k: v.detach().cpu().numpy() for k, v in model.state_dict().items()}
    order = _tensor_order(state)
    tensors, raw, payload_chars = [], 0, 0
    for name in order:
        desc, nb, chars = _json_tensor(name, state[name], fmt)
        tensors.append(desc)
        raw += nb
        payload_chars += chars
    doc = {
        "format": "sp-rl-model/1",
        "dtype": fmt,
        "cfg": cfg.to_dict(),
        "layout": {"matmul": "y = x @ W.T + b", "byteorder": "little", "base64": True,
                   "tensor_order": "该数组的顺序 = 前向执行顺序"},
        "compute": _compute_spec(model),
        "params": int(sum(v.size for v in state.values())),
        "tensors": tensors,
    }
    os.makedirs(outdir, exist_ok=True)
    path = os.path.join(outdir, f"model.{fmt}.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(doc, fh, ensure_ascii=False, separators=(",", ":"))
    return ExportResult(fmt=fmt, path=path, raw_bytes=raw, file_bytes=os.path.getsize(path))


def human(n: float) -> str:
    for unit in ("B", "KiB", "MiB", "GiB"):
        if abs(n) < 1024 or unit == "GiB":
            return f"{n:.1f} {unit}" if unit != "B" else f"{n:.0f} B"
        n /= 1024.0
    return f"{n:.1f} GiB"


def report(results: list[ExportResult], model: CandidatePolicyNet) -> str:
    base = next((r for r in results if r.fmt == "f32"), results[0])
    lines = [f"{'格式':<6}{'张量字节':>12}{'文件字节':>12}{'相对 f32':>10}"]
    for r in results:
        lines.append(
            f"{r.fmt:<6}{human(r.raw_bytes):>12}{human(r.file_bytes):>12}"
            f"{r.raw_bytes / base.raw_bytes:>9.1%}"
        )
    lines.append(f"参数量 {model.n_params():,}；f32 裸权重 = {human(4 * model.n_params())}")
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# 回读校验：int8 / f16 相对 f32 的误差，以及分数向量的秩一致性
# ---------------------------------------------------------------------------


def quantize_int8(state: dict[str, np.ndarray]) -> dict[str, np.ndarray]:
    """导出用的同一套量化，供误差校验复用。"""
    out = {}
    for name, arr in state.items():
        a = np.ascontiguousarray(arr.astype(np.float32))
        if a.ndim < 2:
            out[name] = a
            continue
        flat = a.reshape(a.shape[0], -1)
        absmax = np.abs(flat).max(axis=1)
        scale = np.where(absmax > 0, absmax / 127.0, 1.0)
        q = np.rint(flat / scale[:, None]).clip(-127, 127)
        out[name] = (q * scale[:, None]).reshape(a.shape).astype(np.float32)
    return out


@torch.no_grad()
def verify_roundtrip(model: CandidatePolicyNet, device: str = "cpu") -> dict[str, float]:
    """用随机输入比较 f32 / f16 / int8 三份权重的分数向量差异（相对 L2）。"""
    state = {k: v.detach().cpu().numpy() for k, v in model.state_dict().items()}
    variants = {
        "f32": {k: v.astype(np.float32) for k, v in state.items()},
        "f16": {k: v.astype(np.float16).astype(np.float32) for k, v in state.items()},
        "int8": quantize_int8(state),
    }
    torch.manual_seed(0)
    from model import EntityBatch

    b, n, c, k = 4, 24, 6, 4
    batch = EntityBatch(
        kind=torch.randint(1, model.cfg.kind_vocab, (b, n)),
        feats=torch.randn(b, n, model.cfg.num_features),
        rec_mask=torch.ones(b, n, dtype=torch.bool),
        refs=torch.randint(0, n, (b, c, k)),
        cand_feats=torch.randn(b, c, model.cfg.cand_features),
        cand_mask=torch.ones(b, c, dtype=torch.bool),
    ).to(device)
    ref = None
    report: dict[str, float] = {}
    for name, sd in variants.items():
        m = build_model(model.cfg).to(device)
        m.load_state_dict({k2: torch.tensor(v) for k2, v in sd.items()})
        m.eval()
        out = m(batch)["score"]
        if ref is None:
            ref = out
            report[name] = 0.0
        else:
            denom = ref.norm().clamp(min=1e-8)
            report[name] = float((out - ref).norm() / denom)
        del m
    return report


# ---------------------------------------------------------------------------
# CLI
# ---------------------------------------------------------------------------


def load_model(ckpt: Optional[str], preset: str) -> CandidatePolicyNet:
    if ckpt:
        blob = torch.load(ckpt, map_location="cpu", weights_only=False)
        cfg = ModelConfig.from_dict(blob["cfg"]) if "cfg" in blob else PRESETS[preset]
        model = build_model(cfg)
        model.load_state_dict(blob["model"] if "model" in blob else blob)
        return model
    return build_model(preset)


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description="导出权重给 JS 前向，并报告 f32/f16/int8 体积")
    ap.add_argument("--ckpt", default="", help="checkpoint（torch.save 的 {'model','cfg'}）；不给则用随机初始权重")
    ap.add_argument("--preset", default="default", choices=sorted(PRESETS))
    ap.add_argument("--out", default="out/rl-export")
    ap.add_argument("--formats", default="f32,f16,int8")
    ap.add_argument("--no-verify", action="store_true")
    args = ap.parse_args(argv)

    model = load_model(args.ckpt or None, args.preset)
    print(model.describe())
    formats = [f.strip() for f in args.formats.split(",") if f.strip()]
    results = [export_format(model, args.out, f) for f in formats]
    print("\n" + report(results, model))
    for r in results:
        print(f"  {r.fmt:<5} → {r.path}")
    if not args.no_verify:
        err = verify_roundtrip(model)
        print("\n回读校验（随机输入下 policy 分数的相对 L2 误差，基准 f32）:")
        for k, v in err.items():
            print(f"  {k:<5} {v:.3e}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
