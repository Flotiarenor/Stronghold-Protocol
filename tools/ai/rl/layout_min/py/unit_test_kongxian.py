"""Unit test for the layer split + enemy tokens on seed1011 R13.

Constructed layout follows the requested probe:
- keep the trained R13 layout;
- replace one of the two 薇薇安娜 (the non-elite one) with 空弦 placed one tile behind 霍尔海雅
  (Hall faces RIGHT at R11C6; 空弦 is at R11C5, facing RIGHT, so Hall is in 空弦's front tile);
- replace 复奏 with another Lethania operator, 艾雅法拉, at R10C5 (move Ayerscarpe from R11C5).
The test checks that:
1. enemy spawn groups are present as 24-feature tokens;
2. fixed layer base is layout-independent;
3. battle layer gains and next-prep positional layer gains are separately reported;
4. the constructed layout is 0-leak and its controllable target-layer gain is 137 (baseline 125).
"""
import asyncio, json, sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from min_env import MinPool

OUT = Path(__file__).resolve().parents[2] / 'out' / 'layout-min'
TARGET = ('lethaniaShip', 'preciShip', 'arcaneShip', 'visiShip')

# Greedy layout of the pre-enemy-token checkpoint on 1011 R13 (for contrast only).
BASE = [
    {'uid': 13, 'row': 10, 'col': 5, 'dir': 'RIGHT'}, {'uid': 39, 'row': 11, 'col': 6, 'dir': 'RIGHT'},
    {'uid': 56, 'row': 10, 'col': 3, 'dir': 'RIGHT'}, {'uid': 81, 'row': 10, 'col': 6, 'dir': 'RIGHT'},
    {'uid': 86, 'row': 9, 'col': 7, 'dir': 'RIGHT'}, {'uid': 89, 'row': 10, 'col': 7, 'dir': 'RIGHT'},
    {'uid': 93, 'row': 11, 'col': 5, 'dir': 'RIGHT'}, {'uid': 94, 'row': 11, 'col': 4, 'dir': 'RIGHT'},
]
# 空弦(75) behind 霍尔(39): 空弦 at R11C5 facing RIGHT, Hall at R11C6. 艾雅(93, Lethania) replaces 复奏(13) at R10C5.
PROBE = [
    {'uid': 86, 'row': 9, 'col': 7, 'dir': 'RIGHT'}, {'uid': 56, 'row': 10, 'col': 3, 'dir': 'RIGHT'},
    {'uid': 93, 'row': 10, 'col': 5, 'dir': 'RIGHT'}, {'uid': 81, 'row': 10, 'col': 6, 'dir': 'RIGHT'},
    {'uid': 89, 'row': 10, 'col': 7, 'dir': 'RIGHT'}, {'uid': 94, 'row': 11, 'col': 4, 'dir': 'RIGHT'},
    {'uid': 75, 'row': 11, 'col': 5, 'dir': 'RIGHT'}, {'uid': 39, 'row': 11, 'col': 6, 'dir': 'RIGHT'},
]


def target_sum(g):
    return sum(float(g.get(b, 0) or 0) for b in TARGET)


async def main():
    pool = MinPool(workers=1)
    ready = await pool.start([0], '1011', '13')
    state = (await pool.states())[0]
    assert ready['dims']['enemy'] == 24 and len(state['enemies']) == 13, (ready['dims'], len(state['enemies']))
    res = await pool.rollout_groups({0: [BASE, PROBE]})
    base, probe = res[0]
    for name, r in [('base', base), ('probe', probe)]:
        print(name, {k: r.get(k) for k in ('leaks', 'killed', 'total', 'layerGains', 'prepPositionalLayerGains', 'controllableLayerGains', 'controllableLayerGainSum', 'fixedLayerSum', 'airShaping', 'airShapingDetails')})
    assert base['leaks'] == 0 and probe['leaks'] == 0
    assert base['fixedLayerSum'] == probe['fixedLayerSum'], 'fixed layer base must not depend on layout'
    assert base.get('prepPositionalLayerGains') == {}, base.get('prepPositionalLayerGains')
    assert probe['prepPositionalLayerGains'] == {'preciShip': 6, 'visiShip': 3, 'arcaneShip': 3}, probe['prepPositionalLayerGains']
    assert base.get('airShaping', 0) == 0, base.get('airShaping')
    assert probe.get('airShaping') == 2, probe.get('airShapingDetails')
    assert probe['airShapingDetails'][0]['frontUid'] == 39 and set(probe['airShapingDetails'][0]['frontBonds']) == {'arcaneShip', 'preciShip'}
    base_target = target_sum(base['controllableLayerGains'])
    probe_target = target_sum(probe['controllableLayerGains'])
    assert base_target == 125, base_target
    assert probe_target == 137, probe_target
    assert not any(p['uid'] == 13 for p in PROBE), '复奏 must be off-field'
    ay = next(p for p in state['pieces'] if p['uid'] == 93)
    assert 'lethaniaShip' in ay['effectiveBonds'] and 'arcaneShip' in ay['effectiveBonds']
    hall = next(p for p in PROBE if p['uid'] == 39)
    kx = next(p for p in PROBE if p['uid'] == 75)
    assert (kx['row'], kx['col'], kx['dir']) == (11, 5, 'RIGHT') and (hall['row'], hall['col']) == (11, 6)
    out = {'seed': 1011, 'round': 13, 'enemyTokens': len(state['enemies']), 'enemyDim': ready['dims']['enemy'],
           'base': {k: base.get(k) for k in ('leaks', 'killed', 'total', 'layerGains', 'prepPositionalLayerGains', 'controllableLayerGains', 'controllableLayerGainSum', 'fixedLayerSum', 'airShaping', 'airShapingDetails')},
           'probe': {k: probe.get(k) for k in ('leaks', 'killed', 'total', 'layerGains', 'prepPositionalLayerGains', 'controllableLayerGains', 'controllableLayerGainSum', 'fixedLayerSum', 'airShaping', 'airShapingDetails')},
           'baseTargetControllable': base_target, 'probeTargetControllable': probe_target,
           'probeLayout': PROBE, 'note': '复奏(13) replaced by Lethania 艾雅(93) at R10C5; 空弦(75) R11C5 RIGHT behind 霍尔(39) R11C6 RIGHT; duplicate 薇薇安娜(94) stays R11C4'}
    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / 'unit-kongxian.json').write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding='utf8')
    print('PASS: enemy tokens', len(state['enemies']), 'dim', ready['dims']['enemy'], '| target controllable', base_target, '->', probe_target, '| leaks 0 -> 0')
    await pool.close()


if __name__ == '__main__':
    asyncio.run(main())
