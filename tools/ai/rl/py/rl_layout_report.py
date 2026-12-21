"""Aggregate the RL-layout prototype runs into the numbers quoted in NOTES-rl-layout.md.

  python tools/ai/rl/py/rl_layout_report.py [--dir tools/ai/rl/out/rl-layout]
"""
import argparse
import glob
import json
from pathlib import Path

HERE = Path(__file__).resolve().parent
RL_DIR = HERE.parent


def fmt_arm(a):
    if not a:
        return 'n/a'
    return f'leaks {a["leaks"]}  gain {a["layerGainSum"]:.1f}  dmg {a["damageDealt"]:.0f}  killed {a["killed"]}'


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dir', default=str(RL_DIR / 'out' / 'rl-layout'))
    args = ap.parse_args()
    d = Path(args.dir)
    files = sorted(glob.glob(str(d / 'train-seed*.json')))
    runs = []
    for f in files:
        j = json.loads(Path(f).read_text(encoding='utf8'))
        s = Path(f).stem.replace('train-seed', '')
        runs.append((s, j))
    print(f'runs: {[s for s, _ in runs]}')
    for s, j in runs:
        c = j['config']
        print(f'\n=== seed {s} · lr {c["lr"]} ent {c["ent"]} stop_bias {c["stop_bias"]} k {c["k"]} iters {c["iters"]} hidden {c["hidden"]} ===')
        for split in ('train', 'test'):
            if split not in j['eval']:
                continue
            a = j['eval'][split]
            print(f'  [{split}] {a["human"]["n"]} states')
            print(f'    human      {fmt_arm(a["human"])}')
            print(f'    legacy     {fmt_arm(a["legacy"])}')
            print(f'    RL-greedy  {fmt_arm(a["rl_greedy"])}   vs human {a["vs_human"]}')
            sm = a['rl_sampled_mean']
            print(f'    RL-sampled {sm["n"]} rollouts: leaks {sm["leaks"]} (mean {sm["leaks"]/sm["n"]:.4f}/rollout) gain {sm["layerGainSum"]:.1f} '
                  f'(mean {sm["layerGainSum"]/sm["n"]:.2f}) dmg {sm["damageDealt"]:.0f} (mean {sm["damageDealt"]/sm["n"]:.0f})')
        h = j['history']
        print(f'  history: it1 adv {h[0]["mean_adv"]:+.3f} better {h[0]["frac_better_human"]*100:.1f}% | '
              f'it{len(h)} adv {h[-1]["mean_adv"]:+.3f} better {h[-1]["frac_better_human"]*100:.1f}% '
              f'stop_bias {h[-1]["stop_bias"]:+.3f} rollouts/iter {h[-1].get("rollout_s")}')
    if len(runs) > 1:
        print('\n=== mean over seeds (RL-greedy) ===')
        for split in ('train', 'test'):
            vals = [(j['eval'][split]['rl_greedy'], j['eval'][split]['hashuman'] if 'hashuman' in j['eval'][split] else j['eval'][split]['vs_human'])
                    for s, j in runs if split in j['eval']]
            if not vals:
                continue
            n = len(vals)
            for key in ('leaks', 'layerGainSum', 'damageDealt', 'killed'):
                xs = [v[0][key] for v in vals]
                mean = sum(xs) / n
                sd = (sum((x - mean) ** 2 for x in xs) / n) ** 0.5
                print(f'  [{split}] RL-greedy {key}: ' + ', '.join(f'{x:.1f}' for x in xs) + f'  mean {mean:.1f} ± {sd:.1f}')
            for key in ('leaks_win_tie_lose', 'reward_win_tie_lose'):
                print(f'  [{split}] {key}: ' + ', '.join(str(v[1][key]) for v in vals))


if __name__ == '__main__':
    main()
