// tools/ai/rl/browser-recorder-friends.selftest.mjs — 远程好友采集版的最小端到端验证。
//
// 验证点：
//   1. --host :: 绑定所有地址（IPv6 通配，Windows 上双栈）：用非回环 IPv4 地址与全局 IPv6 地址访问 /、/__rec/、/__rec/status；
//      ws 也分别用 IPv4 与 IPv6 地址连接并 hello。
//   2. 玩家标识：--player alice 写进 manifest 与每行 JSONL；URL ?player=bob 与 POST /__rec/player 生效。
//   3. seed 轮转 / 选择：--seeds 1010,1014,1038；首局 1010，重开当前 seed 还是 1010，换 seed 1014，下一个 1038，
//      URL ?seed= 后 new-match 用它；attempt 递增、旧 manifest discarded。
//   4. 另外快速验证 --host 0.0.0.0（IPv4 通配）下 HTTP/ws 可用。
//
// 本进程只当「浏览器」（setData(versionData) + 该版本 official bounds），启动器与其 version host 都是子进程。
// 运行：node tools/ai/rl/browser-recorder-friends.selftest.mjs
// 产物：tools/ai/rl/out/browser-recorder-friends-selftest/

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { TestClient } from '../../../test/helpers/wsClient.js';
import { attachWsSimClient } from '../../../test/match/simClient.js';
import { getVersionData, setData } from '../../../server/data.js';
import { DataSource } from '../../../server/sim/simdata.js';
import { installOfficialBounds, officialBoundsOf } from '../../../shared/plugins/officialBounds.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const CLI = path.join(HERE, 'browser-recorder.mjs');
const OUT = path.join(HERE, 'out', 'browser-recorder-friends-selftest');
const OUT2 = path.join(OUT, 'v4-wildcard-check');
const VERSION = 'act3autochess@V3_1_1';
const SEEDS = [1010, 1014, 1038];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

const VERSION_DATA = getVersionData(VERSION, { log: { info() {}, warn() {}, error() {} } });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);

function pickAddresses() {
  let v4 = null; let v6 = null;
  for (const addrs of Object.values(os.networkInterfaces())) {
    for (const a of addrs || []) {
      if (a.internal) continue;
      if ((a.family === 'IPv4' || a.family === 4) && !v4) v4 = a.address;
      if ((a.family === 'IPv6' || a.family === 6) && !/^fe80:/i.test(a.address) && !v6) v6 = a.address;
    }
  }
  return { v4, v6 };
}

const children = new Set();
async function startLauncher(extraArgs, outDir, tag) {
  const child = spawn(process.execPath, [CLI, ...extraArgs, '--port', '0', '--out', outDir], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  let port = null;
  const t0 = Date.now();
  while (!port) {
    const m = /游戏\(本机\):\s+http:\/\/[^:\s]+:(\d+)\//.exec(stdout) || /http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//.exec(stdout);
    if (m) port = Number(m[1]);
    if (child.exitCode != null) throw new Error(`[${tag}] launcher exited early (code ${child.exitCode})\n${stdout}\n${stderr}`);
    if (Date.now() - t0 > 30000) throw new Error(`[${tag}] launcher did not print its port\n${stdout}\n${stderr}`);
    await sleep(50);
  }
  return { child, port, tag, output: () => stdout + stderr };
}
async function stopLauncher(srv, base) {
  if (!srv || !srv.child) return;
  try { await fetch(base + '/__rec/shutdown', { method: 'POST' }); } catch { /* ignore */ }
  for (let i = 0; i < 120 && srv.child.exitCode == null; i++) await sleep(50);
  if (srv.child.exitCode == null) { try { srv.child.kill(); } catch { /* ignore */ } }
  children.delete(srv.child);
}
process.on('exit', () => { for (const c of children) { try { c.kill(); } catch { /* ignore */ } } });

const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
const latestPublic = (c) => latest(c, 'm.public');
const latestPrivate = (c) => latest(c, 'm.private');
const latestRoomState = (c) => latest(c, 'room.state');
async function waitFor(fn, what, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}
const publicWhere = (c, pred) => { const p = latestPublic(c); return p && pred(p) ? p : null; };
async function ok(c, msg, label) {
  const r = await c.request(msg);
  if (r.t !== 'ok') throw new Error(`${label || msg.t} refused: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
async function api(base, pathname, body) {
  const opt = body === undefined ? { cache: 'no-store' } : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  const r = await fetch(base + pathname, opt);
  let j; try { j = await r.json(); } catch { j = { error: 'BAD_RESPONSE', status: r.status }; }
  return { status: r.status, json: j };
}
const getStatus = async (base) => (await api(base, '/__rec/status')).json;
const manifestOf = (dir, attempt) => JSON.parse(fs.readFileSync(path.join(dir, 'attempts', `attempt-${String(attempt).padStart(3, '0')}.manifest.json`), 'utf8'));
const readRows = (dir, attempt) => fs.readFileSync(path.join(dir, 'attempts', `attempt-${String(attempt).padStart(3, '0')}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

/** 新对局开始后（room.start 或 new-match）：确认本局信息 → 复奏 → 自编确认，进入 R1 PREP。 */
async function driveStart(c) {
  const p0 = await waitFor(() => publicWhere(c, (p) => p.phase === 'INFO_CHECK'), 'INFO_CHECK');
  await ok(c, { t: 'g.infoReady', setupRevision: p0.setupRevision ?? 0 }, 'g.infoReady');
  await waitFor(() => publicWhere(c, (p) => p.phase === 'BAND_DRAFT'), 'BAND_DRAFT');
  await ok(c, { t: 'g.band', bandId: 'band_bonus' }, 'g.band band_bonus');
  const custom = await waitFor(() => publicWhere(c, (p) => p.phase === 'CUSTOM_CHECK' || (p.round === 1 && p.phase === 'PREP')), 'CUSTOM_CHECK or R1 PREP');
  if (custom.phase === 'CUSTOM_CHECK') await ok(c, { t: 'g.diyBring', slots: [] }, 'g.diyBring []');
  await waitFor(() => publicWhere(c, (p) => p.round === 1 && p.phase === 'PREP'), 'round 1 PREP');
  await waitFor(() => { const p = latestPrivate(c); return p && p.bandId === 'band_bonus'; }, 'private band_bonus');
}

/** 开新局（重开/换种子）并等它到 R1 PREP。返回 new-match 的 JSON + 本局 manifest/第一行检查。 */
async function newMatchAndCheck(ctx, base, body, { expectSeed, expectAttempt, expectPlayer }) {
  const { json } = await api(base, '/__rec/new-match', body);
  log(`    new-match ${JSON.stringify(body)} → ${JSON.stringify({ ok: json.ok, seed: json.seed, attempt: json.attempt, round: json.round, phase: json.phase, player: json.player, error: json.error, detail: json.detail })}`);
  assert.equal(json.ok, true, `new-match ${JSON.stringify(body)}: ${JSON.stringify(json)}`);
  assert.equal(json.seed, expectSeed, 'new-match seed');
  assert.equal(json.attempt, expectAttempt, 'new-match attempt');
  if (expectPlayer) assert.equal(json.player, expectPlayer, 'new-match player');
  await driveStart(ctx.c);
  const st = await getStatus(base);
  assert.equal(st.live.seed, expectSeed, 'live seed');
  assert.equal(st.live.attempt, expectAttempt, 'live attempt');
  assert.equal(st.live.round, 1);
  assert.equal(st.live.phase, 'PREP');
  if (expectPlayer) assert.equal(st.live.player, expectPlayer, 'live player');
  const man = manifestOf(ctx.outDir, expectAttempt);
  assert.equal(man.seed, expectSeed, `manifest ${expectAttempt} seed`);
  if (expectPlayer) assert.equal(man.player, expectPlayer, `manifest ${expectAttempt} player`);
  assert.equal(man.version, VERSION);
  const rows = readRows(ctx.outDir, expectAttempt);
  const firstIntent = rows.find((r) => r.kind === 'intent');
  assert.ok(firstIntent, `attempt ${expectAttempt} has intents`);
  if (expectPlayer) assert.equal(firstIntent.player, expectPlayer, `attempt ${expectAttempt} row player`);
  return { json, man, rows };
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.rmSync(OUT2, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const results = { ok: false, failures: 0, version: VERSION, host: '::', seeds: SEEDS };
  let srv = null; let base = null; let c4 = null; let c6 = null; let srv2 = null; let base2 = null;
  try {
    const { v4, v6 } = pickAddresses();
    results.addresses = { v4, v6 };
    assert.ok(v4, 'a non-loopback IPv4 address');
    log('[1] spawn launcher: --host :: --player alice --seeds %s (--no-obs)', SEEDS.join(','));
    srv = await startLauncher(['--host', '::', '--player', 'alice', '--seeds', SEEDS.join(',')], OUT, 'v6-any');
    const loop = `http://127.0.0.1:${srv.port}`;
    const v4Base = `http://${v4}:${srv.port}`;
    const v6Base = v6 ? `http://[${v6}]:${srv.port}` : null;
    results.port = srv.port; results.v4Base = v4Base; results.v6Base = v6Base;
    // HTTP 非回环
    for (const [name, b] of [['loop', loop], ['v4', v4Base], ...(v6Base ? [['v6', v6Base]] : [])]) {
      const r = await fetch(b + '/__rec/status');
      assert.equal(r.status, 200, `${name} /__rec/status 200`);
      const j = await r.json();
      assert.equal(j.seed, 1010, `${name} status seed`);
      assert.equal(j.player, 'alice', `${name} status player`);
      assert.equal(j.version, VERSION);
      assert.equal(j.rotation, true, 'rotation');
      assert.deepEqual(j.seeds.map((x) => x.seed).sort((a, b) => a - b), SEEDS.slice().sort((a, b) => a - b), 'seed list');
      assert.ok(j.urls.lan.length >= 1, 'lan urls');
      const game = await fetch(b + '/'); const gameHtml = await game.text();
      assert.equal(game.status, 200, `${name} / 200`); assert.match(gameHtml, /<!doctype html>/i);
      const ctl = await fetch(b + '/__rec/'); const ctlHtml = await ctl.text();
      assert.equal(ctl.status, 200, `${name} /__rec/ 200`);
      for (const needle of ['重开当前 seed', '换 seed', '回到第 ', '保存昵称']) assert.ok(ctlHtml.includes(needle), `${name} control page has ${needle}`);
      log(`    HTTP OK via ${name}: ${b}  (/ 共 ${gameHtml.length} 字节, /__rec/ 共 ${ctlHtml.length} 字节)`);
    }
    base = v6Base || v4Base;

    // ws 非回环：IPv4 与 IPv6 各连一个 TestClient hello
    const cV4 = await TestClient.connect(`ws://${v4}:${srv.port}/ws`);
    const w4 = await cV4.hello('Alice');
    log(`    ws IPv4 OK: ${JSON.stringify(w4).slice(0, 80)}…`);
    if (v6) {
      c6 = await TestClient.connect(`ws://[${v6}]:${srv.port}/ws`);
      const w6 = await c6.hello('Ipv6Probe');
      assert.ok(w6.playerId, 'ws IPv6 hello');
      log(`    ws IPv6 OK: playerId=${w6.playerId}`);
    }
    c4 = cV4; c4.id = w4.playerId;
    c4.sim = attachWsSimClient(c4, { ds: DS, pace: 'instant', speed: 40, withCs: true });
    if (c6) await c6.close();

    log('[2] IPv4 ws client creates room / plays the first match (seed 1010, player alice)');
    await ok(c4, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION }, 'room.create');
    const rs = await c4.waitFor('room.state', (m) => m && m.code, 5000);
    await ok(c4, { t: 'room.contentReady', cs: rs.content.cs, ok: true }, 'room.contentReady');
    await waitFor(() => { const s = latestRoomState(c4); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
    await ok(c4, { t: 'room.start' }, 'room.start');
    await driveStart(c4);
    let st = await getStatus(v4Base);
    assert.equal(st.live.seed, 1010); assert.equal(st.live.player, 'alice'); assert.equal(st.live.attempt, 1); assert.equal(st.live.round, 1); assert.equal(st.live.phase, 'PREP');
    let man = manifestOf(OUT, 1);
    assert.equal(man.seed, 1010); assert.equal(man.player, 'alice'); assert.equal(man.version, VERSION); assert.equal(man.modeId, 'mode_multi_abyss');
    let rows = readRows(OUT, 1);
    assert.equal(rows.find((r) => r.kind === 'intent').player, 'alice', 'row player');
    results.attempt1 = { seed: man.seed, player: man.player, rows: rows.length };
    log(`    attempt-001: seed=${man.seed} player=${man.player} round=${st.live.round} phase=${st.live.phase}`);

    const ctx = { c: c4, outDir: OUT };

    log('[3] 重开当前 seed via control API (over %s): expect new attempt 2, same seed 1010', v6Base ? 'IPv6' : 'IPv4');
    const n1 = await newMatchAndCheck(ctx, base, { mode: 'same' }, { expectSeed: 1010, expectAttempt: 2, expectPlayer: 'alice' });
    assert.equal(manifestOf(OUT, 1).discarded, true, 'attempt 1 discarded');
    assert.equal(manifestOf(OUT, 1).supersededBy, 2);
    results.sameSeed = { seed: n1.man.seed, attempt: 2, oldDiscarded: true };

    log('[4] 换一个 seed via list: 1014 → attempt 3');
    const n2 = await newMatchAndCheck(ctx, v4Base, { seed: 1014 }, { expectSeed: 1014, expectAttempt: 3, expectPlayer: 'alice' });
    assert.equal(manifestOf(OUT, 2).discarded, true); assert.equal(manifestOf(OUT, 2).supersededBy, 3);
    results.changeSeed = { seed: n2.man.seed, attempt: 3 };

    log('[5] 下一个 seed: next after 1014 → 1038, attempt 4');
    const n3 = await newMatchAndCheck(ctx, v4Base, { mode: 'next' }, { expectSeed: 1038, expectAttempt: 4, expectPlayer: 'alice' });
    assert.equal(manifestOf(OUT, 3).supersededBy, 4);
    results.nextSeed = { seed: n3.man.seed, attempt: 4 };

    log('[6] URL ?seed=1010&player=bob on / then new-match {} → attempt 5 seed 1010 player bob');
    const q = await fetch(`${v4Base}/?seed=1010&player=bob`);
    assert.equal(q.status, 200);
    st = await getStatus(v4Base);
    assert.equal(st.player, 'bob', 'url player applied');
    assert.equal(st.selectedSeed, 1010, 'url seed pending');
    const n4 = await newMatchAndCheck(ctx, v4Base, {}, { expectSeed: 1010, expectAttempt: 5, expectPlayer: 'bob' });
    results.urlSeedPlayer = { seed: n4.man.seed, player: n4.man.player, attempt: 5 };

    log('[7] POST /__rec/player carol then next seed (1014) → attempt 6 player carol');
    const sp = await api(v4Base, '/__rec/player', { player: 'carol' });
    assert.equal(sp.json.ok, true); assert.equal(sp.json.player, 'carol');
    const n5 = await newMatchAndCheck(ctx, v4Base, { mode: 'next' }, { expectSeed: 1014, expectAttempt: 6, expectPlayer: 'carol' });
    results.playerApi = { player: n5.man.player, seed: n5.man.seed, attempt: 6 };

    // invalid seed / player rejected
    const badSeed = await api(v4Base, '/__rec/seed', { seed: 424242 });
    assert.equal(badSeed.json.error, 'BAD_TARGET', 'seed outside list rejected');
    const badPlayer = await api(v4Base, '/__rec/player', { player: '../x' });
    assert.equal(badPlayer.json.error, 'BAD_MSG', 'bad player rejected');
    results.validation = { badSeedRejected: true, badPlayerRejected: true };

    // status via IPv6 base still works after all games
    if (v6Base) {
      st = await getStatus(v6Base);
      assert.equal(st.live.attempt, 6); assert.equal(st.live.seed, 1014); assert.equal(st.live.player, 'carol');
      log('    status via IPv6 base after games: attempt=%s seed=%s player=%s', st.live.attempt, st.live.seed, st.live.player);
    }

    // 日志/清单文件
    const sessions = fs.readFileSync(path.join(OUT, 'sessions.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(sessions[sessions.length - 1].player, 'alice');
    assert.ok(fs.existsSync(path.join(OUT, 'session.json')));
    results.files = fs.readdirSync(path.join(OUT, 'attempts')).sort();
    results.manifests = [1, 2, 3, 4, 5, 6].map((n) => { const m = manifestOf(OUT, n); return { attempt: n, seed: m.seed, player: m.player, discarded: !!m.discarded, supersededBy: m.supersededBy ?? null }; });

    // ---- 0.0.0.0 快速验证（IPv4 通配） ----
    log('[8] quick check: --host 0.0.0.0 (IPv4 wildcard) HTTP/ws via LAN IPv4');
    srv2 = await startLauncher(['--host', '0.0.0.0', '--seed', '1080'], OUT2, 'v4-any');
    base2 = `http://${v4}:${srv2.port}`;
    const st2 = await getStatus(base2);
    assert.equal(st2.seed, 1080); assert.equal(st2.version, VERSION);
    const g2 = await fetch(base2 + '/'); assert.equal(g2.status, 200);
    const c2 = await TestClient.connect(`ws://${v4}:${srv2.port}/ws`);
    const w2 = await c2.hello('V4Probe'); assert.ok(w2.playerId);
    await c2.close();
    results.v4Wildcard = { http: true, ws: true, base: base2 };
    log('    --host 0.0.0.0: / 200, ws hello OK via %s', base2);

    results.ok = true;
    fs.writeFileSync(path.join(OUT, 'friends-selftest-result.json'), JSON.stringify(results, null, 2) + '\n');
    console.log('FRIENDS SELFTEST OK', JSON.stringify(results));
  } catch (e) {
    results.failures = 1; results.error = String((e && e.stack) || e);
    try { fs.writeFileSync(path.join(OUT, 'friends-selftest-result.json'), JSON.stringify(results, null, 2) + '\n'); } catch { /* ignore */ }
    console.error('FRIENDS SELFTEST FAILED', e);
    if (srv) { try { console.error('launcher output tail:\n' + srv.output().slice(-3000)); } catch { /* ignore */ } }
    process.exitCode = 1;
  } finally {
    try { c4?.sim?.close?.(); } catch { /* ignore */ }
    try { if (c4) await c4.close(); } catch { /* ignore */ }
    try { if (c6) await c6.close(); } catch { /* ignore */ }
    try { if (srv) await stopLauncher(srv, base || `http://127.0.0.1:${srv.port}`); } catch { /* ignore */ }
    try { if (srv2) await stopLauncher(srv2, base2 || `http://127.0.0.1:${srv2.port}`); } catch { /* ignore */ }
  }
}

await main();
