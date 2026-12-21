"""Print the hotspot summaries written by tools/ai/rl/rl-layout-profile.mjs.

  python tools/ai/rl/py/rl_layout_profile_report.py
"""
import json
from pathlib import Path

D = Path(__file__).resolve().parent.parent / 'out' / 'rl-layout'

for seg in ('construct', 'step', 'full'):
    p = D / f'profile-hotspots-{seg}.json'
    if not p.exists():
        continue
    j = json.loads(p.read_text(encoding='utf8'))
    print('=' * 16, seg, 'total', round(j['totalSamplesMs']), 'ms · rollouts', j['rollouts'],
          '· GC', j['gc']['pct'], '% · VM/program', j['vmProgram']['pct'], '%',
          '· inspector await excluded', round(j.get('inspectorAwaitMsExcluded', 0)), 'ms')
    print(' CATS: ' + ' | '.join(f"{c['name']} {c['pct']}%" for c in j['categories'][:14]))
    print(' TOP:')
    for i, f in enumerate(j['topFunctions'][:20]):
        print(f"  {i+1:2d}. {f['pct']:5.1f}% {f['selfMs']:7.1f}ms  {f['name']}  [{f['category']}]  {f['url']}:{f['line']}")

for name in ('profile-phases-all.json', 'profile-phases-selected.json'):
    p = D / name
    if not p.exists():
        continue
    j = json.loads(p.read_text(encoding='utf8'))
    print('=' * 16, name)
    for arm, a in j['aggregate'].items():
        print(f" [{arm}] rollouts {a['rollouts']} · median ticks {a['medianTicks']} · median total {a['median']['total']:.2f} ms · GC median {a['medianGcMs']:.2f} ms "
              f"({a['gcShareOfTotalPct']:.2f}% summed) · ms/tick {a['msPerTick']:.4f}")
        print('   median ms: ' + ' · '.join(f'{k} {v:.3f}' for k, v in a['median'].items()))
        print('   shares %: ' + ' · '.join(f'{k} {v:.1f}' for k, v in a['sharesPct'].items()))
