"""One-step checkpoint visualiser: greedy layout -> exact rollout -> PNG board.

Run with the RL Python (torch). Pillow can be supplied by the bundled DSH runtime:
  python inspect_policy.py --ckpt ... --state 0 --out-png ... --pil-site D:\\...\\dependencies\\python\\Lib\\site-packages
"""
import argparse
import asyncio
import json
import sys
from pathlib import Path

# Pillow is optional in the RL venv; import after adding a caller-supplied site-packages path.
_pil_site = None
for i, a in enumerate(sys.argv):
    if a == '--pil-site' and i + 1 < len(sys.argv):
        _pil_site = sys.argv[i + 1]
if _pil_site:
    sys.path.append(_pil_site)

import torch
from PIL import Image, ImageDraw, ImageFont, ImageOps
from min_env import MinPool
from min_model import MinLayoutPolicy, ModelCfg, collate_states, decode_layout

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[4]
DATA = ROOT / 'data' / 'versions' / 'act3autochess-v3_1_1' / 'chess.json'
AVATARS = ROOT / 'public' / 'assets' / 'char' / 'avatar'
BONDS_CN = {'lethaniaShip': '莱塔尼亚', 'preciShip': '精准', 'arcaneShip': '奥术', 'visiShip': '远见'}
BOND_COLOR = {'lethaniaShip': (214, 164, 84), 'preciShip': (90, 170, 235), 'arcaneShip': (165, 120, 230), 'visiShip': (83, 190, 160)}
TILES = [(r, c) for r in range(9, 13) for c in range(2, 11)]


def font(size, bold=False):
    for p in ([r'C:\Windows\Fonts\msyhbd.ttc', r'C:\Windows\Fonts\msyh.ttc'] if bold else [r'C:\Windows\Fonts\msyh.ttc', r'C:\Windows\Fonts\simhei.ttf']):
        try:
            return ImageFont.truetype(p, size)
        except Exception:
            pass
    return ImageFont.load_default()


def text_w(draw, s, f):
    b = draw.textbbox((0, 0), s, font=f)
    return b[2] - b[0]


def rounded_avatar(path, size, radius):
    im = Image.open(path).convert('RGBA')
    im = ImageOps.fit(im, (size, size), method=Image.Resampling.LANCZOS)
    mask = Image.new('L', (size, size), 0)
    ImageDraw.Draw(mask).rounded_rectangle((0, 0, size - 1, size - 1), radius=radius, fill=255)
    im.putalpha(mask)
    return im


def render(payload, out_png):
    W, H = 1600, 900
    bg = (12, 19, 28)
    im = Image.new('RGB', (W, H), bg)
    d = ImageDraw.Draw(im)
    # subtle header band
    for y in range(0, 132):
        t = y / 132
        d.line((0, y, W, y), fill=(int(14 + 6 * t), int(24 + 12 * t), int(36 + 18 * t)))
    d.text((60, 30), 'layout_min · 存档布局预览', font=font(34, True), fill=(236, 241, 248))
    s = payload
    sub = f"seed {s['seed']}  ·  R{s['round']}  ·  {s['stageId']}  ·  {s['variant']}  ·  上限 {s['cap']}  ·  上场 {len(s['layout'])}/{s['pieceCount']}"
    d.text((62, 82), sub, font=font(18), fill=(156, 174, 194))
    # board geometry
    x0, y0, tw, th, gap = 58, 170, 112, 122, 10
    palette = [(20, 31, 45), (22, 34, 49), (18, 29, 42)]
    by_uid = {p['uid']: p for p in s['pieces']}
    placed = {p['uid']: p for p in s['layout']}
    # column/row labels
    for ci in range(9):
        d.text((x0 + ci * (tw + gap) + tw // 2 - 8, y0 - 26), str(ci + 2), font=font(16), fill=(104, 124, 143))
    for ri, r in enumerate(range(9, 13)):
        yy = y0 + ri * (th + gap)
        d.text((x0 - 30, yy + th // 2 - 9), str(r), font=font(16), fill=(104, 124, 143))
        for ci, c in enumerate(range(2, 11)):
            xx = x0 + ci * (tw + gap)
            has = next((p for p in s['layout'] if p['row'] == r and p['col'] == c), None)
            fill = (27, 42, 59) if has else palette[(ri + ci) % 3]
            outline = (183, 151, 85) if has else (34, 52, 70)
            d.rounded_rectangle((xx, yy, xx + tw, yy + th), radius=13, fill=fill, outline=outline, width=2 if has else 1)
            if not has:
                d.rounded_rectangle((xx + 18, yy + 18, xx + tw - 18, yy + th - 18), radius=9, outline=(30, 47, 63), width=1)
                continue
            p = by_uid[has['uid']]
            meta = s['meta'][str(p['uid'])]
            av = None
            for stem in (meta.get('portrait'), meta.get('charId'), (meta.get('portrait') or '').replace('_1', ''), (meta.get('portrait') or '').replace('_2', '')):
                if not stem:
                    continue
                cand = AVATARS / f"{stem}.png"
                if cand.exists():
                    av = cand
                    break
            if av is not None:
                pic = rounded_avatar(av, 68, 13)
                im.paste(pic, (xx + (tw - 68) // 2, yy + 7), pic)
            else:
                d.ellipse((xx + 28, yy + 10, xx + 84, yy + 66), fill=(65, 89, 112))
                d.text((xx + 43, yy + 25), p['name'][:1], font=font(24, True), fill=(235, 241, 247))
            name = p['name']
            fs = 17 if text_w(d, name, font(17)) <= tw - 8 else 14
            f = font(fs, True)
            w = text_w(d, name, f)
            d.text((xx + (tw - w) // 2, yy + 79), name, font=f, fill=(244, 236, 214) if p['id'].endswith('_b') else (228, 237, 247))
            # direction arrow + elite badge
            d.text((xx + tw - 25, yy + 5), {'UP': '↑', 'RIGHT': '→', 'DOWN': '↓', 'LEFT': '←'}.get(has['dir'], '?'), font=font(17, True), fill=(233, 193, 103))
            if p['id'].endswith('_b'):
                d.rounded_rectangle((xx + 6, yy + 6, xx + 24, yy + 23), radius=5, fill=(172, 126, 52))
                d.text((xx + 9, yy + 5), '精', font=font(12, True), fill=(35, 25, 10))
    # panel
    px, pw = 1216, 326
    d.rounded_rectangle((px, 158, px + pw, 828), radius=18, fill=(17, 28, 41), outline=(37, 55, 74), width=1)
    d.text((px + 24, 178), '目标盟约层数', font=font(19, True), fill=(172, 190, 208))
    total = int(round(s['targetLayers']))
    d.text((px + 24, 205), str(total), font=font(64, True), fill=(243, 208, 130))
    d.text((px + 112, 245), '层', font=font(21), fill=(189, 201, 215))
    gains = s['layerGains'] if 'layerGains' in s else s['metrics'].get('layerGains', {})
    yy = 304
    for bid in ('lethaniaShip', 'preciShip', 'arcaneShip', 'visiShip'):
        val = int(round(float(gains.get(bid, 0) or 0)))
        d.text((px + 24, yy), BONDS_CN[bid], font=font(17, True), fill=(224, 232, 240))
        d.text((px + pw - 58, yy), str(val), font=font(17, True), fill=(238, 213, 155))
        d.rounded_rectangle((px + 24, yy + 28, px + pw - 24, yy + 36), radius=4, fill=(28, 44, 61))
        if val:
            ww = int((pw - 48) * min(1.0, val / max(1, total)))
            d.rounded_rectangle((px + 24, yy + 28, px + 24 + ww, yy + 36), radius=4, fill=BOND_COLOR[bid])
        yy += 56
    d.line((px + 24, 545, px + pw - 24, 545), fill=(40, 58, 78), width=1)
    metric = s['metrics']
    d.text((px + 24, 562), '精确战斗结果', font=font(19, True), fill=(172, 190, 208))
    rows = [('漏怪', str(metric.get('leaks'))), ('击杀', f"{metric.get('killed')}/{metric.get('total')}"), ('人类同状态漏怪', str(s['human'].get('leaks'))),
            ('人类目标层数', str(int(s['humanTarget']))), ('总伤害', f"{float(metric.get('damageDealt') or 0)/1e6:.2f}M")]
    yy = 597
    for k, v in rows:
        d.text((px + 24, yy), k, font=font(16), fill=(144, 163, 183))
        w = text_w(d, v, font(16, True))
        d.text((px + pw - 24 - w, yy), v, font=font(16, True), fill=(230, 238, 247))
        yy += 34
    # note
    note = s.get('note', '')
    if note:
        d.text((px + 24, 785), note, font=font(13), fill=(126, 148, 170))
    # footer
    d.text((60, 852), '由 checkpoint + 精确状态直接导出；头像为仓库本地素材，布局坐标为真实棋盘行/列。', font=font(15), fill=(104, 124, 143))
    Path(out_png).parent.mkdir(parents=True, exist_ok=True)
    im.save(out_png, 'PNG')


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--ckpt', required=True)
    ap.add_argument('--seeds', default='1011')
    ap.add_argument('--rounds', default='10')
    ap.add_argument('--state', type=int, default=0)
    ap.add_argument('--out-png', required=True)
    ap.add_argument('--out-json', required=True)
    ap.add_argument('--pil-site', default='')
    args = ap.parse_args()
    device = torch.device('cuda' if torch.cuda.is_available() else 'cpu')
    ck = torch.load(args.ckpt, map_location='cpu', weights_only=False)
    model = MinLayoutPolicy(ck['dims'], ModelCfg(**ck['cfg'])).to(device)
    model.load_state_dict(ck['state_dict']); model.eval()
    pool = MinPool(workers=1)
    await pool.start([args.state], args.seeds, args.rounds)
    state = next(s for s in await pool.states() if s['idx'] == args.state)
    with torch.no_grad():
        b = collate_states([state], ck['dims'], device)
        out = model(b, sample=False, greedy=True)
        layout = decode_layout(state, b['ordered'][0], out['actions'][0].cpu().tolist())
    res = (await pool.rollout_groups({args.state: [state['human'], layout]}))[args.state]
    human, policy = res[0], res[1]
    chess = json.loads(DATA.read_text(encoding='utf8'))
    target = ('lethaniaShip', 'preciShip', 'arcaneShip', 'visiShip')
    human_target = sum(float(human.get('layerGains', {}).get(x, 0) or 0) for x in target)
    meta = {}
    for p in state['pieces']:
        row = chess.get(p['id']) or {}
        meta[str(p['uid'])] = {'portrait': (row.get('assets') or {}).get('portrait') or row.get('charId') or p['id'], 'charId': row.get('charId')}
    payload = {
        'checkpoint': args.ckpt, 'seed': state['seed'], 'round': state['round'], 'stageId': 'act3autochess_m10',
        'variant': '原图 + 原敌人', 'cap': state['cap'], 'pieces': state['pieces'], 'pieceCount': len(state['pieces']), 'layout': layout,
        'meta': meta, 'metrics': policy, 'human': human, 'humanTarget': human_target,
        'targetLayers': sum(float(policy.get('layerGains', {}).get(x, 0) or 0) for x in target),
        'layerGains': policy.get('layerGains', {}),
        'note': f"精确结果：漏怪 {policy.get('leaks')}，目标层数 {int(sum(float(policy.get('layerGains', {}).get(x, 0) or 0) for x in target))}；人类漏怪 {human.get('leaks')}，目标层数 {int(human_target)}。",
    }
    Path(args.out_json).write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding='utf8')
    render(payload, args.out_png)
    print('layout:')
    for p in sorted(layout, key=lambda x: (x['row'], x['col'])):
        q = next(x for x in state['pieces'] if x['uid'] == p['uid'])
        print(f"  R{p['row']} C{p['col']} {p['dir']} uid={p['uid']} {q['name']} {q['id']}")
    print('metrics', {k: policy.get(k) for k in ('leaks', 'killed', 'total', 'layerGainSum', 'layerGains')}, 'human leaks', human.get('leaks'))
    print('wrote', args.out_png, args.out_json)
    await pool.close()


if __name__ == '__main__':
    asyncio.run(main())
