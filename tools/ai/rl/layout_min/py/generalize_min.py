"""Zero-shot counterfactual check for a saved layout_min checkpoint.

State 1011 R10 is replayed once per variant. Squad, levels, items, bond layers, round and LP are unchanged.
Variants: original; enemy_only (same m10 map, enemy wave from seed 1036 R10); map_only (stage m06, original enemies,
routes from m06); both (stage m06 + enemies from 1036). Only legal tiles are recomputed when the map changes.
"""
import argparse, json, subprocess
from pathlib import Path
import torch
from min_model import MinLayoutPolicy, ModelCfg, collate_states, decode_layout

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[4]
WORKER = ROOT / 'tools' / 'ai' / 'rl' / 'layout_min' / 'serve_variants.mjs'
TARGET = ('lethaniaShip', 'preciShip', 'arcaneShip', 'visiShip')


def target(m):
    return sum(float(m.get('layerGains', {}).get(b, 0) or 0) for b in TARGET)


def brief(m):
    if not m or m.get('error'):
        return {'error': (m or {}).get('error', 'missing')}
    return {k: m.get(k) for k in ('leaks', 'killed', 'total', 'finished', 'reason', 'layerGainSum', 'layerGains', 'damageDealt')} | {'targetLayers': target(m)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--out', required=True)
    args = ap.parse_args()
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    ck = torch.load(args.ckpt, map_location='cpu', weights_only=False)
    model = MinLayoutPolicy(ck['dims'], ModelCfg(**ck['cfg'])).to(device)
    model.load_state_dict(ck['state_dict']); model.eval()
    proc = subprocess.Popen(['node', str(WORKER)], cwd=str(ROOT), text=True, encoding='utf8', stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    ready = json.loads(proc.stdout.readline())
    rid = 0
    def request(payload):
        nonlocal rid
        rid += 1; payload['id'] = rid
        proc.stdin.write(json.dumps(payload, ensure_ascii=False) + '\n'); proc.stdin.flush()
        line = proc.stdout.readline()
        if not line:
            raise RuntimeError('variant worker died: ' + proc.stderr.read()[-2000:])
        msg = json.loads(line)
        if 'error' in msg: raise RuntimeError(msg['error'])
        return msg
    states = request({'op': 'states'})['states']
    layouts = {}
    with torch.no_grad():
        for s in states:
            b = collate_states([s], ck['dims'], device)
            out = model(b, sample=False, greedy=True)
            layouts[s['variant']] = decode_layout(s, b['ordered'][0], out['actions'][0].cpu().tolist())
    original = next(s for s in states if s['variant'] == 'original')
    result = {'ready': ready, 'checkpoint': args.ckpt, 'variants': {}}
    for s in states:
        name = s['variant']
        reqs = [('policy', layouts[name])]
        if name in ('original', 'enemy_only'):
            reqs.append(('original_policy_layout', layouts['original']))
            reqs.append(('human_layout', original['human']))
        out = {}
        for label, layout in reqs:
            res = request({'op': 'rollout', 'variant': name, 'layouts': [layout]})['results'][0]
            out[label] = {'layout': layout, 'metrics': brief(res)}
        out['meta'] = {'label': s['label'], 'stageId': s['variantStageId'], 'cap': s['cap'], 'pieces': len(s['pieces'])}
        result['variants'][name] = out
        print(name, s['variantStageId'], '| policy', out['policy']['metrics'].get('leaks'), out['policy']['metrics'].get('targetLayers'),
              '| original layout', out.get('original_policy_layout', {}).get('metrics', {}).get('leaks'),
              '| human layout', out.get('human_layout', {}).get('metrics', {}).get('leaks'))
    Path(args.out).parent.mkdir(parents=True, exist_ok=True)
    Path(args.out).write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding='utf8')
    try:
        proc.stdin.close()
        proc.wait(timeout=10)
    except Exception:
        proc.kill()
    print('wrote', args.out)


if __name__ == '__main__':
    main()
