#!/usr/bin/env node
// tools/ai/rl/layout-lab.mjs — 「布局采集台」v0 launcher.
//
//   node tools/ai/rl/layout-lab.mjs [--port 3000] [--host 127.0.0.1] [--seeds 1011,1012,1018,1025,1035,1036,1037,1080]
//        [--arm all|chess] [--band band_bonus] [--out tools/ai/rl/out/layout-lab]
//
// Starts the real game server (the browser's normal UI at http://<host>:<port>/) with a custom match host
// (layout-lab-match.mjs). The room's seed is taken from --seeds in order (one seed per started match).
//
// The loop (no restart needed):
//   * the match's only seat is the browser's human seat; the server itself plays the unit-score buying bot
//     (act3autochess@V3_1_1, coop1:ABYSS, 复奏) for everything EXCEPT the board arrangement — at each round's PREP the
//     bot has shopped and the state is handed to the player;
//   * the player arranges in the normal UI and presses Ready; the battle runs in the browser as usual; the server
//     reads the round's result (leaks / layerGains / damageDealt / killed);
//   * an overlay panel injected into the game page (script /__lab/panel.js) shows the result and two buttons:
//     「接受 → 下一回合」 (POST /__lab/accept) and 「重新摆放（同一状态）」 (POST /__lab/rearrange). Rearrange rebuilds the
//     same round's pre-arrange state by replay + resync (no restart, no reload of the server).
//
// Control routes (same as the browser-recorder's /__rec/*):
//   GET  /__lab/status      → { live: labInfo() } (round, phase, awaiting, pending, lastResult, ...)
//   POST /__lab/accept      → mark the pending attempt accepted
//   POST /__lab/rearrange   → body {round?} → rebuild to that round's pre-arrange state
//   POST /__lab/shutdown    → close the server
//   GET  /__lab/panel.js    → the overlay script injected into '/' (settings, result, Accept / Rearrange)
//   GET  /__lab/            → the same panel as a standalone page (fallback if the injection is not wanted)
//
// Data: one JSONL per match under --out (default tools/ai/rl/out/layout-lab/), named lab-<seed>-<startedAt>.jsonl:
//   {"kind":"handover","round":R,"digest":...}                      the state handed to the player (after the bot shopped)
//   {"kind":"ready","attempt":N,"round":R,"layout":{board,...}}      the player pressed Ready — the layout label
//   {"kind":"result","attempt":N,"round":R,"result":{leaks,...}}     the battle label
//   {"kind":"decision","attempt":N,"accepted":true|false,"by":...}   Accept (true) / Rearrange or un-ready (false)
//   {"kind":"attempt", ...}                                         the final record of the attempt
//   {"kind":"rearrange","round":R,"ok":true,"digestOk":true,"ms":..} the rebuild events

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProcessEntry } from '../../../server/http/boot.js';
import { startServer } from '../../../server/index.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
export const TARGET_VERSION = 'act3autochess@V3_1_1';
const MATCH_MODULE = path.join(HERE, 'layout-lab-match.mjs');

function parseArgs(argv) {
  const o = { port: 3000, host: '127.0.0.1', seeds: '1011,1012,1018,1025,1035,1036,1037,1080', arm: 'all', band: 'band_bonus',
    out: null, quiet: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--port') o.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) o.port = Number(a.slice(7));
    else if (a === '--host') o.host = String(argv[++i]);
    else if (a === '--seeds') o.seeds = String(argv[++i]);
    else if (a === '--arm') o.arm = String(argv[++i]);
    else if (a === '--band') o.band = String(argv[++i]);
    else if (a === '--out') o.out = String(argv[++i]);
    else if (a === '--quiet') o.quiet = true;
  }
  return o;
}

function sendJson(res, code, value) { res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(JSON.stringify(value)); }
async function readBody(req, limit = 8192) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new Error('body too large'); chunks.push(c); }
  return Buffer.concat(chunks).toString('utf8');
}

/** The overlay script: settings line, result block, Accept / Rearrange. Plain browser JS (no modules). */
function panelScript() {
  return `(function () {
  if (window.__spLayoutLab) return; window.__spLayoutLab = true;
  var box = document.createElement('div');
  box.id = 'sp-layout-lab';
  box.style.cssText = 'position:fixed;right:12px;bottom:12px;z-index:2147483647;max-width:430px;font:13px/1.45 system-ui,Segoe UI,sans-serif;'
    + 'background:rgba(18,20,26,.94);color:#e9edf5;border:1px solid #44506a;border-radius:10px;padding:10px 12px;box-shadow:0 6px 24px rgba(0,0,0,.45)';
  box.innerHTML = '<div style="display:flex;justify-content:space-between;gap:8px"><b>布局采集台</b><span id="spll-state" style="opacity:.8"></span></div>'
    + '<div id="spll-body" style="margin-top:6px;white-space:pre-wrap">连接中…</div>'
    + '<div style="display:flex;gap:8px;margin-top:8px">'
    + '<button id="spll-accept" style="flex:1;padding:7px 8px;border-radius:7px;border:0;background:#2f7d4f;color:#fff;font-weight:600;cursor:pointer">接受 → 下一回合</button>'
    + '<button id="spll-rearr" style="flex:1;padding:7px 8px;border-radius:7px;border:1px solid #5a6a8c;background:#232a38;color:#dfe7f5;font-weight:600;cursor:pointer">重新摆放（同一状态）</button>'
    + '</div><div id="spll-msg" style="margin-top:6px;opacity:.85;min-height:16px"></div>';
  function mount() { if (document.body) document.body.appendChild(box); else setTimeout(mount, 200); }
  mount();
  var msg = function (t) { document.getElementById('spll-msg').textContent = t || ''; };
  var post = function (url, body) {
    msg('…');
    fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })
      .then(function (r) { return r.json(); })
      .then(function (j) { msg(j && j.ok ? '完成' + (j.ms != null ? ' (' + j.ms + ' ms' + (j.digestOk ? ', 状态一致' : '') + ')' : '') : ((j && (j.detail || j.error)) || '失败')); refresh(); })
      .catch(function (e) { msg('请求失败: ' + e); });
  };
  document.getElementById('spll-accept').onclick = function () { post('/__lab/accept'); };
  document.getElementById('spll-rearr').onclick = function () { post('/__lab/rearrange'); };
  function line(L) {
    if (!L) return '还没有对局：在游戏界面创建房间（同盟 → 终极 → 开始），机器人会替你买东西，然后轮到你摆阵。';
    if (L.ended) return '本局结束：' + (L.summary && L.summary.victory ? '胜利' : '结束') + '。可以在游戏界面再开一局（下一个 seed）。';
    var p = L.pending;
    if (p && p.hasResult && p.result) {
      var r = p.result;
      return '第 ' + p.round + ' 回合结果（尝试 #' + p.id + '）\\n leaks: ' + r.leaks + '   killed: ' + r.killed + '/' + r.total
        + '\\n layerGains: ' + r.layerGainSum + '   damageDealt: ' + r.damageDealt + '\\n 接受 → 下一回合；或「重新摆放」回到同一状态再摆一次。';
    }
    if (L.awaiting) return '第 ' + L.round + ' 回合：机器人已买好（资金 ' + L.funds + '，手牌 ' + L.hand + '）。\\n→ 在棋盘上摆好阵容，点游戏里的 准备/Ready。\\n（摆好后本面板会显示战斗结果）';
    return '第 ' + L.round + ' 回合 · ' + L.phase + (L.ready ? ' · 已准备' : '') + '\\n（战斗进行中，等结果…）';
  }
  function refresh() {
    fetch('/__lab/status').then(function (r) { return r.json(); }).then(function (s) {
      var L = s.live;
      document.getElementById('spll-state').textContent = L ? ('seed ' + L.seed + ' · R' + L.round + ' · ' + L.phase + ' · 已尝试 ' + L.attempts) : '无对局';
      document.getElementById('spll-body').textContent = line(L);
      var show = !!(L && L.pending && L.pending.hasResult && L.pending.result && !L.ended);
      document.getElementById('spll-accept').style.display = show ? '' : 'none';
      document.getElementById('spll-rearr').style.display = show ? '' : 'none';
    }).catch(function () { document.getElementById('spll-body').textContent = '控制接口不可用'; });
  }
  setInterval(refresh, 700); refresh();
})();`;
}

function panelHtml() {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>布局采集台</title>
<style>body{font:14px/1.6 system-ui,Segoe UI,sans-serif;background:#14161c;color:#e9edf5;padding:28px;max-width:760px;margin:auto}
code{background:#232a38;padding:1px 5px;border-radius:4px} a{color:#8fb8ff}</style></head><body>
<h2>布局采集台（控制面板）</h2>
<p>游戏与布阵在 <a href="/">/</a> （打开后右下角会出现同样的面板）。</p>
<p>流程：在游戏界面创建房间（<b>同盟 → 终极 → 开始</b>）→ 机器人替你把这一回合买好 → 你在棋盘上摆阵 → 点游戏里的「准备/Ready」→ 看战斗 →
面板显示 leaks / layerGains / damage / kills → 点「接受 → 下一回合」或「重新摆放（同一状态）」。</p>
<p>接口：<code>GET /__lab/status</code> · <code>POST /__lab/accept</code> · <code>POST /__lab/rearrange {"round":R}</code> ·
<code>POST /__lab/shutdown</code></p>
<script>window.__spPanelHost = true;</script>
<script src="/__lab/panel.js"></script>
</body></html>`;
}

/** @param {{port?:number,host?:string,seeds?:string,arm?:string,band?:string,out?:string,quiet?:boolean}} [opts] */
export async function startLayoutLab(opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? (Number(process.env.PORT) || 3000);
  const seeds = String(opts.seeds ?? '1011,1012,1018,1025,1035,1036,1037,1080').split(',').map((s) => Math.trunc(Number(s)) >>> 0).filter((n) => n > 0);
  if (!seeds.length) throw new Error('layout-lab: --seeds needs at least one seed');
  const arm = String(opts.arm ?? 'all');
  if (!['all', 'chess', 'same-kind', 'off'].includes(arm)) throw new Error(`layout-lab: --arm must be all|chess|same-kind|off (got ${arm})`);
  const outDir = path.resolve(opts.out ?? path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'layout-lab'));
  fs.mkdirSync(outDir, { recursive: true });
  process.env.SP_LAB_OUT = outDir;
  process.env.SP_LAB_ARM = arm;
  process.env.SP_LAB_BAND = String(opts.band ?? 'band_bonus');
  delete process.env.SP_VERSIONS;
  delete process.env.SP_VERSION_DEFAULT;
  let seedIdx = 0;
  const srv = await startServer({
    port, host, quiet: opts.quiet === true,
    seedFn: () => { const s = seeds[seedIdx % seeds.length]; seedIdx++; return s; },
    versions: { enabled: [TARGET_VERSION], default: TARGET_VERSION },
    matchHost: { matchModule: MATCH_MODULE },
  });

  const liveRoom = () => {
    try { for (const room of srv.lobby.rooms.values()) if (room && !room.disposed && room.match && !room.match.ended) return room; } catch { /* ignore */ }
    try { for (const room of srv.lobby.rooms.values()) if (room && !room.disposed && room.match) return room; } catch { /* ignore */ }
    return null;
  };
  const callMatch = async (method, args) => {
    const room = liveRoom();
    if (!room) return { error: 'WRONG_PHASE', detail: 'no running match' };
    const m = room.match;
    try {
      if (m && m.hosted === true && typeof m._request === 'function') return await m._request(method, args);
      if (m && typeof m[method] === 'function') return await m[method](...args);
      return { error: 'WRONG_PHASE', detail: 'match is not a layout-lab match' };
    } catch (e) { return { error: 'INTERNAL', detail: String((e && e.message) || e) }; }
  };
  const status = async () => {
    const room = liveRoom();
    if (!room) return { schema: 'sp-layout-lab/1', version: TARGET_VERSION, outDir, live: null };
    const info = await callMatch('labInfo', []);
    return { schema: 'sp-layout-lab/1', version: TARGET_VERSION, outDir, live: info && info.ok ? { ...info, roomCode: room.code, matchNo: room.matchCount ?? null } : null, error: info && !info.ok ? info : null };
  };

  // ---- request routes: /__lab/* + panel injection into the game page ('/') ----
  const original = srv.server.listeners('request');
  srv.server.removeAllListeners('request');
  srv.server.on('request', (req, res) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* ignore */ }
    if (pathname === '/__lab' || pathname.startsWith('/__lab/')) {
      (async () => {
        try {
          if (pathname === '/__lab' || pathname === '/__lab/') {
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(req.method === 'HEAD' ? undefined : panelHtml());
            return;
          }
          if (pathname === '/__lab/panel.js') {
            res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8', 'cache-control': 'no-store' });
            res.end(panelScript());
            return;
          }
          if (pathname === '/__lab/status' && req.method === 'GET') { sendJson(res, 200, await status()); return; }
          if (pathname === '/__lab/accept' && req.method === 'POST') {
            sendJson(res, 200, await callMatch('labAccept', []));
            return;
          }
          if (pathname === '/__lab/rearrange' && req.method === 'POST') {
            let body = {};
            try { body = JSON.parse((await readBody(req)) || '{}'); } catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
            const round = body && Number.isFinite(Number(body.round)) ? Number(body.round) : undefined;
            sendJson(res, 200, await callMatch('labRearrange', round === undefined ? [] : [round]));
            return;
          }
          if (pathname === '/__lab/shutdown' && req.method === 'POST') {
            sendJson(res, 200, { ok: true });
            setTimeout(() => { srv.close().catch(() => {}).finally(() => process.exit(0)); }, 50);
            return;
          }
          sendJson(res, 404, { error: 'NOT_FOUND' });
        } catch (e) {
          try { sendJson(res, 500, { error: 'INTERNAL', detail: String((e && e.message) || e) }); } catch { /* ignore */ }
        }
      })();
      return;
    }
    const isGamePage = req.method === 'GET' && (pathname === '/' || pathname === '/index.html');
    if (!isGamePage) { for (const h of original) h.call(srv.server, req, res); return; }
    // ask for the uncompressed page so the injection below can read it (identity → the server sends plain text)
    try { req.headers['accept-encoding'] = 'identity'; } catch { /* ignore */ }
    // buffer the HTML response: hold writeHead, collect the body, inject the panel script before </body>, then
    // send it with a corrected Content-Length (res.writeHead is only called after the edit → the headers are editable)
    const chunks = [];
    const origWriteHead = res.writeHead.bind(res);
    const origEnd = res.end.bind(res);
    let headStatus = null, headHeaders = null, headMessage = null;
    res.writeHead = (code, a, b) => {
      headStatus = code;
      if (typeof a === 'string') { headMessage = a; headHeaders = b || {}; } else { headHeaders = a || {}; }
      return res;
    };
    res.write = (chunk, ...a) => { if (chunk) chunks.push(Buffer.from(chunk)); return true; };
    res.end = (chunk, ...a) => {
      if (chunk) chunks.push(Buffer.from(chunk));
      let buf = Buffer.concat(chunks);
      const h = { ...(headHeaders || {}) };
      try {
        const enc = String(h['Content-Encoding'] || h['content-encoding'] || '');
        const ct = String(h['Content-Type'] || h['content-type'] || '');
        if ((!enc || enc === 'identity') && ct.includes('text/html')) {
          let html = buf.toString('utf8');
          const tag = '<script src="/__lab/panel.js" defer></script>';
          html = html.includes('</body>') ? html.replace('</body>', tag + '</body>') : html + tag;
          buf = Buffer.from(html, 'utf8');
          for (const k of Object.keys(h)) if (k.toLowerCase() === 'content-length' || k.toLowerCase() === 'etag') delete h[k];
          h['Content-Length'] = String(buf.length);
          h['Cache-Control'] = 'no-store';
        }
      } catch { /* inject failure must not break the page */ }
      if (headStatus == null) { origEnd(buf); return; }
      if (headMessage != null) origWriteHead(headStatus, headMessage, h); else origWriteHead(headStatus, h);
      origEnd(buf);
    };
    for (const h of original) h.call(srv.server, req, res);
  });

  return { srv, port: srv.port, host, url: `http://${host}:${srv.port}/`, controlUrl: `http://${host}:${srv.port}/__lab/`, outDir, seeds, arm, status, callMatch, close: () => srv.close() };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log('用法: node tools/ai/rl/layout-lab.mjs [--port 3000] [--host 127.0.0.1] [--seeds 1011,1012,...] [--arm all|chess] [--out dir]'); return; }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) { console.error('--port 必须是 0..65535'); process.exitCode = 2; return; }
  let lab = null;
  try { lab = await startLayoutLab(o); }
  catch (e) { console.error('layout-lab 启动失败:', (e && e.stack) || e); process.exitCode = 1; return; }
  console.log(`布局采集台已启动（${TARGET_VERSION} · coop1:ABYSS · 复奏 · unit-score 购买臂 ${lab.arm}）`);
  console.log(`  游戏 + 面板 : ${lab.url}`);
  console.log(`  面板(单独)  : ${lab.controlUrl}`);
  console.log(`  状态接口    : ${lab.url}__lab/status`);
  console.log(`  数据目录    : ${lab.outDir}`);
  console.log(`  seeds       : ${lab.seeds.join(',')}（每开一局取下一个）`);
  console.log('玩家步骤：打开游戏页 → 创建房间（同盟 / 终极）→ 开始 → 机器人买好后在棋盘上摆阵 → 准备 → 看结果 → 面板上「接受」或「重新摆放」。');
  process.on('SIGINT', () => { try { lab.srv.close().catch(() => {}).finally(() => process.exit(0)); } catch { process.exit(0); } });
}

if (isProcessEntry(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
