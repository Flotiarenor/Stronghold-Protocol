"""Exact greedy evaluation of a saved local minimal policy, with per-bond layer gains."""
import argparse, asyncio, json
from pathlib import Path
import torch
from min_env import MinPool
from min_model import MinLayoutPolicy, ModelCfg, collate_states, decode_layout

HERE = Path(__file__).resolve().parent

async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--seeds', default='1011,1012')
    ap.add_argument('--rounds', default='2,3,4,5,6,7')
    ap.add_argument('--states', default='0,1,2,3,4,5,7,9,11')
    ap.add_argument('--workers', type=int, default=6)
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--out', required=True)
    args = ap.parse_args()
    idxs = [int(x) for x in args.states.split(',') if x]
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    ck = torch.load(args.ckpt, map_location='cpu', weights_only=False)
    cfg = ModelCfg(**ck['cfg'])
    pool = MinPool(workers=args.workers)
    ready = await pool.start(idxs, args.seeds, args.rounds)
    states = {s['idx']: s for s in await pool.states()}
    model = MinLayoutPolicy(ck['dims'], cfg).to(device)
    model.load_state_dict(ck['state_dict']); model.eval()
    layouts = {}
    with torch.no_grad():
        for i in idxs:
            s = states[i]
            b = collate_states([s], ck['dims'], device)
            out = model(b, sample=False, greedy=True)
            layouts[i] = decode_layout(s, b['ordered'][0], out['actions'][0].cpu().tolist())
    groups = {i: [states[i]['human'], layouts[i]] for i in idxs}
    res = await pool.rollout_groups(groups)
    out = {}
    for i in idxs:
        h, p = res[i]
        s = states[i]
        out[i] = {'seed': s['seed'], 'round': s['round'], 'cap': s['cap'], 'pieces': len(s['pieces']),
                  'human': h, 'greedy': {**p, 'layout': layouts[i]}}
    Path(args.out).write_text(json.dumps(out, ensure_ascii=False, indent=2), encoding='utf8')
    print('idx seed round | human leaks/layers | greedy leaks/layers | target human/greedy')
    T = ('lethaniaShip', 'preciShip', 'arcaneShip', 'visiShip')
    for i in idxs:
        h = out[i]['human']; g = out[i]['greedy']
        ht = (sum(h.get('layerGains', {}).get(b, 0) for b in T)
              + sum(h.get('prepPositionalLayerGains', {}).get(b, 0) for b in T))
        gt = (sum(g.get('layerGains', {}).get(b, 0) for b in T)
              + sum(g.get('prepPositionalLayerGains', {}).get(b, 0) for b in T))
        print(i, out[i]['seed'], out[i]['round'], '|', h.get('leaks'), h.get('layerGainSum'), '|', g.get('leaks'), g.get('layerGainSum'), '|', ht, gt)
    await pool.close()

if __name__ == '__main__':
    asyncio.run(main())
