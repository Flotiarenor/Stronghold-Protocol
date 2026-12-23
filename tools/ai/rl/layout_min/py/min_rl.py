"""First pure-RL smoke for the local full-layout prototype. Not tracked."""
import argparse
import asyncio
import json
import os
import random
import time
from collections import Counter
from pathlib import Path

import torch
import torch.nn.functional as F

from min_env import MinPool
from min_model import MinLayoutPolicy, ModelCfg, collate_states, decode_layout, N_ACT

HERE = Path(__file__).resolve().parent
OUT = HERE.parents[1] / 'out' / 'layout-min'


TARGET_BONDS = ('lethaniaShip', 'preciShip', 'arcaneShip', 'visiShip')


def target_layers(m):
    return (sum(float(m.get('layerGains', {}).get(b, 0) or 0) for b in TARGET_BONDS)
            + sum(float(m.get('prepPositionalLayerGains', {}).get(b, 0) or 0) for b in TARGET_BONDS))


def fixed_layer_sum(m):
    return float(m.get('fixedLayerSum') or 0)


def reward_of(m, leak_weight=100.0, layer_weight=0.0, air_weight=0.0, demo_weight=0.0,
              bridge_weight=0.0, bridge_demo_weight=0.0, bond_tier_weight=0.0,
              leak_quad_weight=0.0, zero_leak_bonus=0.0, gate_shaping_on_leaks=False,
              underfill_penalty=0.0, bond_always=False, layer_leak1_mult=0.0):
    """Exact-env reward.

    Legacy mode (gate_shaping_on_leaks=False, leak_quad_weight=0, zero_leak_bonus=0)
    is unchanged.  Phase-1 floor mode sets gate_shaping_on_leaks=True: a zero-leak
    layout earns zero_leak_bonus plus any ceiling/shaping terms, while a layout with
    leaks > 0 earns only the (convex) leak penalty and the unfinished penalty, so
    layer/branch/damage shaping cannot trade against leaks.
    """
    if not m or m.get('error'):
        return -50.0 * leak_weight
    leaks = float(m.get('leaks') or 0)
    unfinished = -5.0 if not m.get('finished') else 0.0
    underfill = max(0.0, float(m.get('underfill') or 0))
    if underfill_penalty and underfill > 0.0:
        return -float(underfill_penalty) * underfill + unfinished
    shaping = (float(layer_weight) * target_layers(m)
               + float(air_weight) * float(m.get('airShaping') or 0)
               + float(demo_weight) * float(m.get('demoShaping') or 0)
               + float(bridge_weight) * float(m.get('bridgeShaping') or 0)
               + float(bridge_demo_weight) * float(m.get('bridgeDemoShaping') or 0)
               + float(bond_tier_weight) * float(m.get('bondTierBonus') or 0))
    if bond_always:
        # New dense static-bond mode: bond score is combat power and is paid even
        # when leaks > 0.  Leaks remain steeply penalised; layers only keep a
        # partial score on a single low-leak round.  Underfill was handled above.
        bond_term = float(bond_tier_weight) * float(m.get('bondTierBonus') or 0)
        layer_term = float(layer_weight) * target_layers(m)
        other_shaping = (shaping - layer_term - bond_term)
        if leaks <= 0.0:
            return float(zero_leak_bonus) + bond_term + shaping + unfinished
        leak_pen = -(float(leak_weight) * leaks + float(leak_quad_weight) * leaks * leaks)
        if leaks == 1.0 and layer_leak1_mult > 0.0:
            return leak_pen + bond_term + layer_term * float(layer_leak1_mult) + unfinished
        return leak_pen + bond_term + unfinished
    if gate_shaping_on_leaks:
        if leaks <= 0.0:
            return float(zero_leak_bonus) + shaping + unfinished
        return -(float(leak_weight) * leaks + float(leak_quad_weight) * leaks * leaks) + unfinished
    return (-leaks * leak_weight - (0.0 if m.get('finished') else 5.0)
            + shaping - float(leak_quad_weight) * leaks * leaks
            + (float(zero_leak_bonus) if leaks <= 0.0 else 0.0))


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seeds', default='1011')
    ap.add_argument('--rounds', default='13')
    ap.add_argument('--states', default='0')
    ap.add_argument('--eval-states', default='')
    ap.add_argument('--eval-every', type=int, default=0)
    ap.add_argument('--workers', type=int, default=1)
    ap.add_argument('--remote-host', default='', help='SSH host alias for remote rollout replicas')
    ap.add_argument('--remote-workers', type=int, default=0, help='number of remote Node replicas (0 = disabled)')
    ap.add_argument('--remote-dir', default='/opt/stronghold-rl', help='worker tree on the remote host')
    ap.add_argument('--remote-tcp', default='', help='LAN TCP worker server host:port (plain JSONL, trusted LAN)')
    ap.add_argument('--chunk-size', type=int, default=0, help='layout chunk per dynamic request (0 = one full request)')
    ap.add_argument('--iters', type=int, default=20)
    ap.add_argument('--k', type=int, default=16)
    ap.add_argument('--lr', type=float, default=3e-4)
    ap.add_argument('--ent', type=float, default=0.01)
    ap.add_argument('--vcoef', type=float, default=0.1)
    ap.add_argument('--leak-weight', type=float, default=100.0)
    ap.add_argument('--layer-weight', type=float, default=0.0)
    ap.add_argument('--air-shaping-weight', type=float, default=0.0,
                    help='dense reward for 空弦 with an ally in front, times that ally active-bond count')
    ap.add_argument('--demo-shaping-weight', type=float, default=0.0,
                    help='imitation reward for matching the human 空弦 row/col/facing')
    ap.add_argument('--bridge-shaping-weight', type=float, default=0.0,
                    help='dense reward for 渡桥 with an ally in front, times that ally active-bond count')
    ap.add_argument('--bridge-demo-shaping-weight', type=float, default=0.0,
                    help='imitation reward for matching the human 渡桥 row/col/facing')
    ap.add_argument('--bond-tier-weight', type=float, default=1.0,
                    help='multiplier for raw candidate bond-tier points (default1; tiers are already raw reward)')
    ap.add_argument('--vscale', type=float, default=10.0)
    ap.add_argument('--d', type=int, default=48)
    ap.add_argument('--layers', type=int, default=2)
    ap.add_argument('--heads', type=int, default=4)
    ap.add_argument('--ffn', type=int, default=96)
    ap.add_argument('--dropout', type=float, default=0.1)
    ap.add_argument('--seed', type=int, default=0)
    ap.add_argument('--device', default='auto')
    ap.add_argument('--out', default=str(OUT / 'min-rl-smoke.json'))
    ap.add_argument('--ckpt', default='')
    ap.add_argument('--init-ckpt', default='', help='load an existing checkpoint before fine-tuning')
    ap.add_argument('--resume', action='store_true',
                    help='resume optimizer/history/iteration from --init-ckpt (adds --iters more iterations)')
    ap.add_argument('--save-every', type=int, default=0,
                    help='periodically save model+optimizer+history every N iterations (0 = final only)')
    ap.add_argument('--log', default='', help='detailed per-state training log (default: <out>.log)')
    ap.add_argument('--freeze-backbone', action='store_true',
                    help='train only the new dynamic bond_proj branch; freeze all other parameters')
    args = ap.parse_args()
    torch.manual_seed(args.seed); random.seed(args.seed)
    import numpy as np
    np.random.seed(args.seed)
    device = torch.device('cuda' if args.device == 'auto' and torch.cuda.is_available() else ('cpu' if args.device == 'auto' else args.device))
    train_idxs = [int(x) for x in args.states.split(',') if x != '']
    eval_idxs = [int(x) for x in args.eval_states.split(',') if x != '']
    idxs = sorted(set(train_idxs) | set(eval_idxs))
    log_path = Path(args.log) if args.log else Path(args.out).with_suffix('.log')
    args.log = str(log_path)
    log_path.parent.mkdir(parents=True, exist_ok=True)
    logfh = open(log_path, 'w', encoding='utf8', buffering=1)
    def logline(text=''):
        logfh.write(str(text) + '\n')
        logfh.flush()
    logline(f"# started {time.strftime('%Y-%m-%d %H:%M:%S')} args={json.dumps({k: v for k, v in vars(args).items() if k not in ('states', 'eval_states')}, ensure_ascii=False)}")
    pool = MinPool(workers=args.workers, remote_host=args.remote_host, remote_workers=args.remote_workers,
                   remote_dir=args.remote_dir, remote_tcp=args.remote_tcp, chunk_size=args.chunk_size)
    ready = await pool.start(idxs, args.seeds, args.rounds)
    states = await pool.states()
    by_idx = {s['idx']: s for s in states}
    train_states = [by_idx[i] for i in train_idxs if i in by_idx]
    eval_states = [by_idx[i] for i in eval_idxs if i in by_idx]
    states = train_states + eval_states
    logline('ready ' + json.dumps(ready, ensure_ascii=False))
    logline('train ' + json.dumps([(s['idx'], s['seed'], s['round'], len(s['pieces']), s['cap']) for s in train_states]))
    logline('eval ' + json.dumps([(s['idx'], s['seed'], s['round'], len(s['pieces']), s['cap']) for s in eval_states]))
    # human baseline under the same exact env
    human = await pool.rollout_groups({s['idx']: [s['human']] for s in states})
    human_metrics = {s['idx']: human[s['idx']][0] for s in states}
    logline('human ' + json.dumps({i: {k: m.get(k) for k in ('leaks', 'finished', 'killed', 'total', 'reason')} for i, m in human_metrics.items()}, ensure_ascii=False))

    cfg = ModelCfg(d_model=args.d, n_layers=args.layers, n_heads=args.heads, ffn=args.ffn, dropout=args.dropout)
    model = MinLayoutPolicy(ready['dims'], cfg).to(device)
    if args.init_ckpt:
        ck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
        sd = ck['state_dict']
        target_sd = model.state_dict()
        padded = []
        for k, v in list(sd.items()):
            if k in target_sd and v.shape != target_sd[k].shape:
                if k in ('enemy_enc.0.weight', 'unit_enc.0.weight', 'tile_enc.0.weight') and v.dim() == 2 and target_sd[k].dim() == 2 and v.shape[0] == target_sd[k].shape[0] and v.shape[1] < target_sd[k].shape[1]:
                    nw = torch.zeros_like(target_sd[k])
                    nw[:, :v.shape[1]] = v
                    sd[k] = nw
                    padded.append(f'{k} {tuple(v.shape)}->{tuple(nw.shape)} (new cols zero)')
                else:
                    raise RuntimeError(f'incompatible checkpoint shape {k}: {tuple(v.shape)} vs {tuple(target_sd[k].shape)}')
        missing, unexpected = model.load_state_dict(sd, strict=False)
        if unexpected:
            raise RuntimeError(f'unexpected checkpoint keys: {unexpected[:8]}')
        print('已加载初始化权重:', os.path.basename(args.init_ckpt),
              f'(warm-start new keys zero-init: {missing})' if missing else '', flush=True)
        if padded:
            print('输入层热启动扩维:', padded, flush=True)
    if args.freeze_backbone:
        for name, p in model.named_parameters():
            p.requires_grad = name.startswith('bond_proj.')
        trainable = [name for name, p in model.named_parameters() if p.requires_grad]
        print('冻结主干，仅训练:', trainable, flush=True)
    n_params = sum(p.numel() for p in model.parameters())
    trainable_params = sum(p.numel() for p in model.parameters() if p.requires_grad)
    print(f"准备完成: 训练状态 {len(train_states)} / 评估状态 {len(eval_states)} / 参数 {n_params} / 可训练 {trainable_params} / workers {len(pool.workers)} / device {device}", flush=True)
    print(f"详细日志: {log_path}", flush=True)
    logline(f"params {n_params} dims {json.dumps(ready['dims'])} device {device} workers {len(pool.workers)}")
    opt = torch.optim.Adam([p for p in model.parameters() if p.requires_grad], lr=args.lr)

    history = []
    t0 = time.time()
    resume_iter = 0
    prior_elapsed = 0.0
    if args.resume:
        if not args.init_ckpt:
            raise RuntimeError('--resume requires --init-ckpt')
        rck = torch.load(args.init_ckpt, map_location='cpu', weights_only=False)
        resume_iter = int(rck.get('iteration', 0) or 0)
        prior_elapsed = float(rck.get('elapsed_s', 0) or 0)
        history = list(rck.get('history') or [])
        if rck.get('optimizer_state'):
            opt.load_state_dict(rck['optimizer_state'])
        print(f'续训: 从 iteration {resume_iter} 继续 {args.iters} iter；历史记录 {len(history)} 条', flush=True)

    def save_checkpoint(it):
        ckpt = Path(args.ckpt) if args.ckpt else Path(args.out).with_suffix('.pt')
        ckpt.parent.mkdir(parents=True, exist_ok=True)
        tmp = ckpt.with_suffix(ckpt.suffix + '.tmp')
        torch.save({'cfg': cfg.__dict__, 'dims': ready['dims'], 'state_dict': model.state_dict(),
                    'optimizer_state': opt.state_dict(), 'iteration': it, 'history': history,
                    'elapsed_s': prior_elapsed + time.time() - t0}, tmp)
        tmp.replace(ckpt)

    async def evaluate_greedy(which):
        model.eval()
        results = {}
        groups = {}
        with torch.no_grad():
            for s in which:
                b = collate_states([s], ready['dims'], device)
                out = model(b, sample=False, greedy=True)
                actions = out['actions'][0].detach().cpu().tolist()
                layout = decode_layout(s, b['ordered'][0], actions)
                groups[s['idx']] = [layout]
        res = await pool.rollout_groups(groups)
        for s in which:
            m = res[s['idx']][0]
            results[s['idx']] = {'layout': groups[s['idx']][0],
                                 'reward': reward_of(m, args.leak_weight, args.layer_weight, args.air_shaping_weight, args.demo_shaping_weight, args.bridge_shaping_weight, args.bridge_demo_shaping_weight, args.bond_tier_weight),
                                 'targetLayers': target_layers(m),
                                 **{k: m.get(k) for k in ('leaks', 'killed', 'total', 'finished', 'reason', 'layerGainSum', 'layerGains',
                                                          'prepPositionalLayerGains', 'controllableLayerGains', 'controllableLayerGainSum',
                                                          'fixedLayerSnapshot', 'fixedLayerSum', 'airShaping', 'airShapingDetails', 'demoShaping', 'demoShapingDetails',
                                                          'bridgeShaping', 'bridgeShapingDetails', 'bridgeDemoShaping', 'bridgeDemoShapingDetails',
                                                          'candidateBonds', 'bondTierBonus', 'stealthEnemy', 'stealthArcaneBonus', 'damageDealt', 'ms')}}
        model.train()
        return results

    for rel_it in range(1, args.iters + 1):
        it = resume_iter + rel_it
        print(f"训练 {it}/{resume_iter + args.iters}", flush=True)
        model.train()
        opt.zero_grad()
        batch_losses = []
        logs = []
        pending = []
        groups = {}
        for s in train_states:
            b = collate_states([s] * args.k, ready['dims'], device)
            out = model(b, sample=True)
            acts = out['actions'].detach().cpu().tolist()
            ordered = b['ordered']
            layouts = [decode_layout(s, ordered[bi], acts[bi]) for bi in range(args.k)]
            groups[s['idx']] = layouts
            pending.append((s, b, out, ordered))
        res = await pool.rollout_groups(groups)
        for s, b, out, ordered in pending:
            ms = res[s['idx']]
            rw = torch.tensor([reward_of(m, args.leak_weight, args.layer_weight, args.air_shaping_weight, args.demo_shaping_weight, args.bridge_shaping_weight, args.bridge_demo_shaping_weight, args.bond_tier_weight) for m in ms], dtype=torch.float32, device=device)
            if args.k > 1:
                adv = (rw - rw.mean()) / (rw.std(unbiased=False) + 1e-6)
            else:
                adv = rw * 0
            policy_loss = -(adv * out['log_prob']).mean()
            ent = out['entropy'].mean()
            vloss = F.mse_loss(out['value'], rw / args.vscale)
            loss = policy_loss - args.ent * ent + args.vcoef * vloss
            batch_losses.append(loss)
            ac = out['actions'][:, :len(ordered[0])].detach().cpu()
            um = b['unit_mask'].detach().cpu()
            aa = ac[um]
            kinds = Counter()
            for a in aa.tolist():
                kinds['bench' if a >= N_ACT - 1 else 'place'] += 1
            unique = len({tuple(x) for x in acts})
            logs.append({'state': s['idx'], 'reward_mean': float(rw.mean().item()), 'reward_min': float(rw.min().item()),
                         'reward_max': float(rw.max().item()), 'leaks_mean': sum(int(m.get('leaks') or 0) for m in ms if not m.get('error')) / args.k,
                         'layer_mean': sum(float(m.get('layerGainSum') or 0) for m in ms if not m.get('error')) / args.k,
                         'target_layer_mean': sum(target_layers(m) for m in ms if not m.get('error')) / args.k,
                         'prep_target_mean': sum(sum(float(m.get('prepPositionalLayerGains', {}).get(b, 0) or 0) for b in TARGET_BONDS) for m in ms if not m.get('error')) / args.k,
                         'fixed_layer_mean': sum(fixed_layer_sum(m) for m in ms if not m.get('error')) / args.k,
                         'air_mean': sum(float(m.get('airShaping') or 0) for m in ms if not m.get('error')) / args.k,
                         'demo_mean': sum(float(m.get('demoShaping') or 0) for m in ms if not m.get('error')) / args.k,
                         'bridge_mean': sum(float(m.get('bridgeShaping') or 0) for m in ms if not m.get('error')) / args.k,
                         'bridge_demo_mean': sum(float(m.get('bridgeDemoShaping') or 0) for m in ms if not m.get('error')) / args.k,
                         'bond_tier_mean': sum(float(m.get('bondTierBonus') or 0) for m in ms if not m.get('error')) / args.k,
                         'errors': sum(1 for m in ms if m.get('error')), 'entropy': float(ent.item()),
                         'value_mean': float(out['value'].mean().item() * args.vscale), 'logp_mean': float(out['log_prob'].mean().item()),
                         'place_frac': kinds['place'] / max(1, sum(kinds.values())), 'unique_layouts': unique})
        total = torch.stack(batch_losses).mean()
        total.backward()
        gn = torch.nn.utils.clip_grad_norm_(model.parameters(), 5.0)
        opt.step()
        rec = {'iter': it, 'loss': float(total.item()), 'grad_norm': float(gn), 'env_s': round(time.time() - t0, 2), 'states': logs}
        history.append(rec)
        logline(f"iter {it:3d}/{args.iters} loss={rec['loss']:.4f} gn={gn:.2f} env_s={rec['env_s']:.2f} " + ' | '.join(
                f"s{l['state']}: r={l['reward_mean']:.1f} leaks={l['leaks_mean']:.1f} layer={l['layer_mean']:.1f} target={l['target_layer_mean']:.1f} prep={l['prep_target_mean']:.1f} bondTier={l['bond_tier_mean']:.1f} air={l['air_mean']:.2f} demo={l['demo_mean']:.2f} bridge={l['bridge_mean']:.2f} bdemo={l['bridge_demo_mean']:.2f} fixed={l['fixed_layer_mean']:.0f} err={l['errors']} H={l['entropy']:.1f} place={l['place_frac']:.2f} uniq={l['unique_layouts']}"
            for l in logs))
        if eval_states and args.eval_every > 0 and (it % args.eval_every == 0 or it == args.iters):
            ev = await evaluate_greedy(eval_states)
            rec['eval'] = {i: {k: v for k, v in x.items() if k != 'layout'} for i, x in ev.items()}
            logline(f"eval iter={it} " + json.dumps({i: (x.get('leaks'), x.get('targetLayers'), x.get('layerGainSum'), x.get('airShaping'), x.get('bridgeShaping')) for i, x in ev.items()}, ensure_ascii=False))
            model.train()
        if args.save_every > 0 and rel_it % args.save_every == 0:
            save_checkpoint(it)
            logline(f"# checkpoint saved at iteration {it}")
    final = await evaluate_greedy(train_states)
    final_eval = await evaluate_greedy(eval_states) if eval_states else {}
    logline('greedy-train ' + json.dumps({i: {k: v for k, v in x.items() if k != 'layout'} for i, x in final.items()}, ensure_ascii=False))
    if final_eval:
        logline('greedy-eval ' + json.dumps({i: {k: v for k, v in x.items() if k != 'layout'} for i, x in final_eval.items()}, ensure_ascii=False))
    result = {'config': vars(args), 'params': n_params, 'dims': ready['dims'], 'human': human_metrics,
              'history': history, 'final_greedy': final, 'final_eval': final_eval,
              'iteration': resume_iter + args.iters,
              'wall_s': round(prior_elapsed + time.time() - t0, 2)}
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
    save_checkpoint(resume_iter + args.iters)
    logline(f"# finished {time.strftime('%Y-%m-%d %H:%M:%S')} wall_s={result['wall_s']}")
    logfh.close()
    print(f"训练完成: 结果 {args.out} / 详细日志 {log_path}", flush=True)
    await pool.close()


if __name__ == '__main__':
    asyncio.run(main())
