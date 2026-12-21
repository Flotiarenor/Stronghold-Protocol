"""Oracle over all single-edit tokens (uniform action set) for the held-out states: what one edit could achieve.

Evaluates every token in a state's action table (ROT/MOVE/SWAP/BENCH/SUB/DEPLOY) once through the Node env pool and
reports the best-reward edit per state (an upper bound for any one-token policy, including the RL one), plus how many
tokens beat the human layout.

  python tools/ai/rl/py/rl_layout_oracle.py --split test --workers 24
"""
import argparse
import asyncio
import json
import sys
import time
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import rl_layout_train as T  # noqa: E402
from rl_layout_env import NodePool  # noqa: E402


async def run(args):
    out_dir = Path(args.out_dir)
    out_dir.mkdir(parents=True, exist_ok=True)
    raw = json.loads(Path(args.states).read_text(encoding='utf8'))['states']
    states = [T.State(s) for s in raw]
    test_seeds = set(int(x) for x in args.test_seeds.split(','))
    sel = [s for s in states if s.seed in test_seeds] if args.split == 'test' else states
    pool = NodePool(workers=args.workers)
    await pool.start([s.idx for s in states])
    print(f'oracle {args.split}: {len(sel)} states, {sum(len(s.tokens) - 1 for s in sel)} edit rollouts')
    t0 = time.time()
    groups = {s.idx: [T.placements_of(T.apply_token(s, s.base, tok)) for tok in s.tokens[:s.stop_idx]] for s in sel}
    res = await pool.rollout_groups(groups)
    print(f'rollouts done in {time.time()-t0:.0f}s')
    baselines = json.loads((out_dir / 'baselines.json').read_text(encoding='utf8'))
    out = {'split': args.split, 'states': {}}
    tot = {k: {'leaks': 0, 'gain': 0.0, 'dmg': 0.0} for k in ('human', 'oracle_reward', 'oracle_leaks')}
    nbetter = 0
    for s in sel:
        ms = res[s.idx]
        h = baselines[str(s.idx)]['human']
        rh = T.reward_of(h)
        rews = [T.reward_of(m) for m in ms]
        bi = max(range(len(rews)), key=lambda i: rews[i] if rews[i] is not None else -1e9)
        best = ms[bi]
        # leaks-first oracle (ties -> max reward)
        bl = min(range(len(ms)), key=lambda i: (ms[i].get('leaks', 1e9) if not ms[i].get('error') else 1e9, -rews[i] if rews[i] is not None else 1e9))
        n_better = sum(1 for r in rews if r is not None and r > rh + 1e-9)
        nbetter += 1 if rews[bi] is not None and rews[bi] > rh + 1e-9 else 0
        out['states'][s.idx] = {'seed': s.seed, 'round': s.round, 'n_tokens': len(ms),
            'n_better_than_human': n_better, 'human_reward': rh, 'best_reward': rews[bi],
            'best': ms[bi], 'best_token': T.KIND_NAMES[s.tokens[bi][0]], 'leaks_best': ms[bl], 'leaks_best_token': T.KIND_NAMES[s.tokens[bl][0]]}
        for tag, m in (('human', h), ('oracle_reward', best), ('oracle_leaks', ms[bl])):
            tot[tag]['leaks'] += int(m.get('leaks') or 0)
            tot[tag]['gain'] += float(m.get('layerGainSum') or 0)
            tot[tag]['dmg'] += float(m.get('damageDealt') or 0)
        print(f'  {s.seed} R{s.round}: tokens {len(ms)} better {n_better} | human leaks {h.get("leaks")} gain {h.get("layerGainSum")} dmg {h.get("damageDealt",0):.0f} | '
              f'bestReward[{T.KIND_NAMES[s.tokens[bi][0]]}] leaks {best.get("leaks")} gain {best.get("layerGainSum")} dmg {best.get("damageDealt",0):.0f} reward {rh:.3f}->{rews[bi]:.3f} | '
              f'minLeaks {ms[bl].get("leaks")}')
    out['totals'] = tot
    out['states_with_better_edit'] = nbetter
    (out_dir / f'oracle-{args.split}.json').write_text(json.dumps(out), encoding='utf8')
    print('TOTALS', json.dumps(tot))
    print(f'states with an edit that beats the human reward: {nbetter}/{len(sel)}')
    await pool.close()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--states', default=str(T.RL_DIR / 'out' / 'rl-layout' / 'states.json'))
    ap.add_argument('--out-dir', default=str(T.RL_DIR / 'out' / 'rl-layout'))
    ap.add_argument('--split', default='test', choices=['test', 'all'])
    ap.add_argument('--test-seeds', default='1036,1037')
    ap.add_argument('--workers', type=int, default=24)
    asyncio.run(run(ap.parse_args()))


if __name__ == '__main__':
    main()
