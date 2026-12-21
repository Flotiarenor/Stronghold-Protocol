"""How close are the RL-greedy layouts to the human's and to legacy's? (credibility check for the report)

Loads the trained checkpoints, reads each state's greedy token, builds the greedy layout and compares it with
 (a) the human base layout and (b) the legacy rehearsal layout recorded in result-8x12.json:
  - identical      : same uid -> (row, col, dir) for every fielded piece
  - same lineup    : same set of fielded uids
  - same tiles     : per fielded-in-both piece count with the same (row, col)
  - same tile+dir  : per fielded-in-both piece count with the same (row, col, dir)
  - edit kind      : the greedy token's kind (rot/move/swap/bench/sub/deploy/stop)
  python tools/ai/rl/py/rl_layout_similarity.py
"""
import glob
import json
import sys
from collections import Counter
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
import rl_layout_train as T  # noqa: E402


def layout_of(state, gi):
    return dict(state.base) if gi == state.stop_idx else T.apply_token(state, state.base, state.tokens[gi])


def compare(a, b):
    """layouts: uid -> (r, c, dirIdx)."""
    common = set(a) & set(b)
    same_lineup = set(a) == set(b)
    same_tile = sum(1 for u in common if a[u][:2] == b[u][:2])
    same_td = sum(1 for u in common if a[u] == b[u])
    identical = same_lineup and same_td == len(a)
    return {'identical': identical, 'same_lineup': same_lineup, 'common': len(common),
            'same_tile': same_tile, 'same_tile_dir': same_td,
            'n_a': len(a), 'n_b': len(b), 'changes_vs_b': len(set(a) | set(b)) - same_td}


def main():
    d = Path(sys.argv[1]) if len(sys.argv) > 1 else T.RL_DIR / 'out' / 'rl-layout'
    raw = json.loads((d / 'states.json').read_text(encoding='utf8'))['states']
    states = [T.State(s) for s in raw]
    ref = json.loads((T.RL_DIR / 'out' / 'human-vs-legacy-layout' / 'result-8x12.json').read_text(encoding='utf8'))
    ref_by = {(s['seed'], s['round']): s for s in ref['states']}
    for ck_path in sorted(glob.glob(str(d / 'policy-seed*.pt'))):
        ck = torch.load(ck_path, map_location='cpu', weights_only=False)
        a = ck['args']; vidx = ck['vidx']
        net = T.PolicyNet(len(vidx), max(s.idx for s in states) + 1, hidden=a['hidden'])
        net.load_state_dict(ck['state_dict']); net.eval()
        train_seeds = set(a['train_seeds'].split(',')); test_seeds = set(a['test_seeds'].split(','))
        print(f'\n=== {Path(ck_path).name} (args.seed={a["seed"]}) ===')
        for split, ss in (('train', train_seeds), ('test', test_seeds)):
            rows = []
            for s in states:
                if str(s.seed) not in ss:
                    continue
                with torch.no_grad():
                    logits = T.state_logits(net, s, vidx, torch.device('cpu'))
                    gi = int(torch.argmax(logits).item())
                g = layout_of(s, gi)
                h = dict(s.base)
                leg = ref_by[(s.seed, s.round)]['legacy']['chess']
                l = {int(p['uid']): (int(p['row']), int(p['col']), T.DIRIDX[p['dir']]) for p in leg}
                rows.append({'kind': T.KIND_NAMES[s.tokens[gi][0]], 'vs_human': compare(g, h), 'vs_legacy': compare(g, l),
                             'gi': gi, 'stop_idx': s.stop_idx})
            n = len(rows)
            kinds = Counter(r['kind'] for r in rows)
            print(f'[{split}] n={n} greedy kinds={dict(kinds)}')
            for other in ('vs_human', 'vs_legacy'):
                for key in ('identical', 'same_lineup'):
                    print(f'   {other}: {key} {sum(1 for r in rows if r[other][key])}/{n}')
                print(f'   {other}: mean same_tile {sum(r[other]["same_tile"] for r in rows)/n:.2f}, '
                      f'mean same_tile_dir {sum(r[other]["same_tile_dir"] for r in rows)/n:.2f}, '
                      f'mean common uid {sum(r[other]["common"] for r in rows)/n:.2f}, '
                      f'mean changed piece slots vs it {sum(r[other]["changes_vs_b"] for r in rows)/n:.2f}')
            # overall: greedy piece-slots differing from human (a rot changes dir only = 1 slot; move = 1 slot...)
            print(f'   greedy vs human: layouts with any piece moved to another tile '
                  f'{sum(1 for r in rows if r["vs_human"]["changes_vs_b"] > 0 and r["vs_human"]["same_tile"] < r["vs_human"]["n_a"])}/{n}')
            if split == 'test':
                for s in states:
                    pass


if __name__ == '__main__':
    main()
