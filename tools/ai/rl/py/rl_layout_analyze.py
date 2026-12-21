"""Analyse a trained RL-layout checkpoint on the train/test states (greedy tokens, per-state table, aggregates).

  python tools/ai/rl/py/rl_layout_analyze.py --ckpt tools/ai/rl/out/rl-layout/policy-seed0.pt \
         --result tools/ai/rl/out/rl-layout/train-seed0.json
"""
import argparse
import json
import sys
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import rl_layout_train as T  # noqa: E402


def describe_token(state, tok):
    kind, a, b, r, c, d, r0, c0 = tok
    def piece(u):
        p = state.piece_by_uid.get(u)
        return f'{p["id"].replace("chess_", "")}(uid {u})' if p else f'uid {u}'
    kn = T.KIND_NAMES[kind]
    if kind == T.STOP:
        return 'STOP (keep human layout)'
    if kind == T.ROT:
        return f'ROT {piece(a)} -> {T.DIRS[d]}'
    if kind == T.MOVE:
        return f'MOVE {piece(a)} ({r0},{c0}) -> ({r},{c}) {T.DIRS[d]}'
    if kind == T.SWAP:
        return f'SWAP {piece(a)} <-> {piece(b)}'
    if kind == T.BENCH:
        return f'BENCH {piece(a)}'
    if kind == T.SUB:
        return f'SUB {piece(a)} in for {piece(b)} at ({r},{c}) {T.DIRS[d]}'
    if kind == T.DEPLOY:
        return f'DEPLOY {piece(a)} -> ({r},{c}) {T.DIRS[d]}'
    return str(tok)


def fmt(m):
    if not m:
        return 'ERR'
    return f'leaks {m.get("leaks")} gain {m.get("layerGainSum")} dmg {m.get("damageDealt", 0):.0f}'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--result', required=True)
    ap.add_argument('--states', default=str(T.RL_DIR / 'out' / 'rl-layout' / 'states.json'))
    ap.add_argument('--split', default='test')
    ap.add_argument('--all', action='store_true', help='print every state of the split')
    args = ap.parse_args()
    ck = torch.load(args.ckpt, map_location='cpu', weights_only=False)
    a = ck['args']
    raw = json.loads(Path(args.states).read_text(encoding='utf8'))['states']
    states = [T.State(s) for s in raw]
    vidx = ck['vidx']
    net = T.PolicyNet(len(vidx), max(s.idx for s in states) + 1, hidden=a['hidden'])
    net.load_state_dict(ck['state_dict'])
    net.eval()
    res = json.loads(Path(args.result).read_text(encoding='utf8'))
    train_seeds = set(a['train_seeds'].split(','))
    test_seeds = set(a['test_seeds'].split(','))
    split = train_seeds if args.split == 'train' else test_seeds
    split_states = [s for s in states if str(s.seed) in split]
    ev = res['eval']['states']
    rows = []
    for s in split_states:
        with torch.no_grad():
            logits = T.state_logits(net, s, vidx, torch.device('cpu'))
            gi = int(torch.argmax(logits).item())
            p = torch.softmax(logits, 0)
            p_stop = float(p[s.stop_idx])
            p_top = float(p[gi])
        tok = s.tokens[gi]
        r = ev[str(s.idx)]
        h, l, g = r['human'], r['legacy'], r['rl_greedy']
        rh, rg = T.reward_of(h), T.reward_of(g)
        rows.append((s, gi, tok, p_stop, p_top, h, l, g, rh, rg))
    print(f'split={args.split} states={len(rows)}  ({sorted(split)})')
    print('| seed | R | human leaks/gain/dmg | legacy leaks/gain/dmg | RL-greedy leaks/gain/dmg | reward H->RL | pStop pTop | greedy token |')
    print('|---|---|---|---|---|---|---|---|---|')
    for (s, gi, tok, ps, pt, h, l, g, rh, rg) in rows:
        if args.all or rg > rh + 1e-9 or (g.get('leaks', 0) != h.get('leaks', 0)):
            print(f'| {s.seed} | {s.round} | {h.get("leaks")}/{h.get("layerGainSum")}/{h.get("damageDealt",0):.0f} | '
                  f'{l.get("leaks")}/{l.get("layerGainSum")}/{l.get("damageDealt",0):.0f} | '
                  f'{g.get("leaks")}/{g.get("layerGainSum")}/{g.get("damageDealt",0):.0f} | {rh:.3f}->{rg:.3f} ({rg-rh:+.3f}) | '
                  f'{ps:.3f} {pt:.3f} | {describe_token(s, tok)} |')
    def tot(key_f):
        ss = [key_f(x) for x in rows]
        return f'leaks {sum(m.get("leaks",0) for m in ss)} gain {sum(m.get("layerGainSum",0) for m in ss):.1f} dmg {sum(m.get("damageDealt",0) for m in ss):.0f}'
    print('TOTALS human :', tot(lambda x: x[5]))
    print('TOTALS legacy:', tot(lambda x: x[6]))
    print('TOTALS RLgr  :', tot(lambda x: x[7]))
    wins = sum(1 for x in rows if x[9] > x[8] + 1e-9)
    ties = sum(1 for x in rows if abs(x[9] - x[8]) <= 1e-9)
    loses = len(rows) - wins - ties
    print(f'reward vs human: win {wins} tie {ties} lose {loses}; sum reward RL {sum(x[9] for x in rows):.3f} human {sum(x[8] for x in rows):.3f}')
    from collections import Counter
    print('greedy kinds:', Counter(T.KIND_NAMES[x[2][0]] for x in rows))


if __name__ == '__main__':
    main()
