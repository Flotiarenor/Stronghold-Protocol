// tools/ai/rl/browser-recorder-dock.selftest.mjs — 游戏内 dock 依赖的「运行中从旧 attempt 的某回合续跑」协议级验证。
//
// 验证：
//   1. m.public.recorder === true（dock 的显示条件）出现在客户端收到的 public 帧上。
//   2. 打完 R1 到 R2（attempt-001，seed 1010）→ /__rec/attempts 列出 attempt 及其 checkpoint 回合 [1,2]。
//   3. 换 seed 1014 开 attempt-002 → 旧 attempt-001 仍在列表（discarded=true，回合 [1,2]）。
//   4. POST /__rec/resume {attempt:1, round:1} → 新 attempt-003 seed 1010、R1 PREP、resumedFrom；客户端收到新局帧并继续打到 R2。
//   5. POST /__rec/resume {attempt:1, round:2} → 新 attempt-004 seed 1010、R2 PREP。
//   6. 非法目标（attempt 1 round 99）→ RESUME_FAILED，live 不变、不产生新 attempt。
//
// 运行：node tools/ai/rl/browser-recorder-dock.selftest.mjs    产物：tools/ai/rl/out/browser-recorder-dock-selftest/

import fs from 'node:fs';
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
const OUT = path.join(HERE, 'out', 'browser-recorder-dock-selftest');
const VERSION = 'act3autochess@V3_1_1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

const VERSION_DATA = getVersionData(VERSION, { log: { info() {}, warn() {}, error() {} } });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);

const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
const latestPublic = (c) => latest(c, 'm.public');
const latestPrivate = (c) => latest(c, 'm.private');
const latestRoomState = (c) => latest(c, 'room.state');
async function waitFor(fn, what, timeout = 40000) {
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
  return j;
}
const getStatus = async (base) => api(base, '/__rec/status');
const manifestOf = (dir, n) => JSON.parse(fs.readFileSync(path.join(dir, 'attempts', `attempt-${String(n).padStart(3, '0')}.manifest.json`), 'utf8'));
const readRows = (dir, n) => fs.readFileSync(path.join(dir, 'attempts', `attempt-${String(n).padStart(3, '0')}.jsonl`), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

const TILES = [];
for (let r = 12; r >= 9; r--) for (const cc of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, cc]);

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

/** PREP：买一个可负担棋子 + 试格上人 + Ready（与 browser-recorder.selftest 的夹具策略同口径）。 */
async function playPrep(c) {
  let pub = latestPublic(c);
  if (pub.phase === 'SP_DRAFT') {
    await ok(c, { t: 'g.choice', idx: 0 }, 'g.choice 0');
    await waitFor(() => publicWhere(c, (p) => p.round === pub.round && p.phase === 'PREP'), `round ${pub.round} PREP after choice`);
    pub = latestPublic(c);
  }
  let priv = latestPrivate(c);
  const slots = (priv.shop && priv.shop.slots) || [];
  const freeHand = Array.isArray(priv.hand) && priv.hand.some((x) => !x);
  const si = slots.findIndex((s) => s && !s.sold && s.kind === 'chess' && typeof s.price === 'number' && s.price <= priv.funds);
  if (freeHand && si >= 0) { const r = await c.request({ t: 'g.buy', slot: si }); if (r.t !== 'ok') throw new Error(`g.buy refused: ${JSON.stringify(r)}`); await sleep(80); priv = latestPrivate(c); }
  for (let guard = 0; guard < 4; guard++) {
    const piece = (priv.hand || []).find((p) => p && (p.kind === 'chess' || p.kind === 'token'));
    if (!piece) break;
    let done = false;
    for (const [r, col] of TILES) {
      const res = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row: r, col }, dir: 'UP' });
      if (res.t === 'ok') { done = true; break; }
    }
    if (!done) break;
    await sleep(60);
    priv = latestPrivate(c);
  }
  const rr = await c.request({ t: 'g.ready', ready: true });
  if (rr.t !== 'ok') throw new Error(`g.ready refused: ${JSON.stringify(rr).slice(0, 200)}`);
}
const waitBoundary = (c, round, phase, timeout = 60000) => waitFor(() => publicWhere(c, (p) => p.round === round && p.phase === phase), `R${round} ${phase}`, timeout);

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const results = { ok: false, failures: 0, version: VERSION, seed: 1010, resumeSeed: 1014 };
  let child = null; let c = null; let base = null;
  try {
    const proc = spawn(process.execPath, [CLI, '--host', '127.0.0.1', '--port', '0', '--out', OUT, '--player', 'docktest', '--seeds', '1010,1014', '--no-obs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    child = proc;
    let outBuf = ''; let errBuf = '';
    proc.stdout.on('data', (d) => { outBuf += d.toString(); });
    proc.stderr.on('data', (d) => { errBuf += d.toString(); });
    let port = null;
    const t0 = Date.now();
    while (!port) {
      const m = /游戏\(本机\):\s+http:\/\/[^:\s]+:(\d+)\//.exec(outBuf) || /http:\/\/(?:127\.0\.0\.1|localhost):(\d+)\//.exec(outBuf);
      if (m) port = Number(m[1]);
      if (proc.exitCode != null) throw new Error(`launcher exited early (${proc.exitCode})\n${outBuf}\n${errBuf}`);
      if (Date.now() - t0 > 30000) throw new Error(`no port\n${outBuf}\n${errBuf}`);
      await sleep(50);
    }
    base = `http://127.0.0.1:${port}`;
    results.port = port;
    log('[1] launcher on %s', base);

    c = await TestClient.connect(`ws://127.0.0.1:${port}/ws`);
    c.id = (await c.hello('DockTest')).playerId;
    c.sim = attachWsSimClient(c, { ds: DS, pace: 'instant', speed: 40, withCs: true });
    await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION }, 'room.create');
    const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
    await ok(c, { t: 'room.contentReady', cs: rs.content.cs, ok: true }, 'room.contentReady');
    await waitFor(() => { const s = latestRoomState(c); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
    await ok(c, { t: 'room.start' }, 'room.start');
    await driveStart(c);
    let pub = latestPublic(c);
    assert.equal(pub.recorder, true, 'm.public.recorder === true (dock gate)');
    assert.equal(pub.aiLab?.mode, 'record', 'm.public.aiLab is the additive mode marker');
    assert.ok(pub.aiLab.actions.includes('rollback') && pub.aiLab.actions.includes('cardprob'), 'record capabilities');
    const aiStatus = await api(base, '/__ai/status');
    assert.equal(aiStatus.schema, 'sp-ai-status/1');
    assert.equal(aiStatus.mode, 'record');
    assert.equal(aiStatus.live.round, 1);
    const aiPick = await api(base, '/__ai/action', { action: 'cardprob', args: {} });
    assert.equal(aiPick.ok, true, 'new /__ai/action reaches the recorder host');
    results.aiLab = { mode: aiStatus.mode, cardprob: aiPick.ok };
    results.recorderFlag = true;
    log('    m.public.recorder === true verified; R1 PREP, seed=%s attempt=%s', (await getStatus(base)).live.seed, (await getStatus(base)).live.attempt);

    log('[2] play R1 (buy + deploy + ready) → R2 PREP; /__rec/attempts lists attempt-001 with rounds [1,2]');
    await playPrep(c);
    await waitBoundary(c, 2, 'PREP');
    let st = await getStatus(base);
    assert.equal(st.live.attempt, 1); assert.equal(st.live.seed, 1010); assert.equal(st.live.round, 2);
    let list = await api(base, '/__rec/attempts');
    assert.equal(list.ok, true);
    let a1 = list.attempts.find((x) => x.attempt === 1);
    assert.ok(a1, 'attempt-001 listed');
    assert.deepEqual(a1.rounds.map((r) => r.round), [1, 2], 'attempt-001 checkpoint rounds');
    assert.deepEqual(a1.rounds.map((r) => r.phase), ['PREP', 'PREP']);
    results.attemptsAfterR2 = { attempts: list.attempts.map((x) => x.attempt), round1: a1.rounds.map((r) => r.round) };
    log('    attempt-001 rounds=%s', JSON.stringify(a1.rounds));

    log('[3] new seed 1014 → attempt-002; old attempt-001 remains listed (discarded)');
    let j = await api(base, '/__rec/new-match', { seed: 1014 });
    assert.equal(j.ok, true); assert.equal(j.seed, 1014); assert.equal(j.attempt, 2);
    await driveStart(c);
    st = await getStatus(base);
    assert.equal(st.live.attempt, 2); assert.equal(st.live.seed, 1014);
    list = await api(base, '/__rec/attempts');
    a1 = list.attempts.find((x) => x.attempt === 1);
    assert.ok(a1 && a1.discarded === true && a1.rounds.length === 2, 'old attempt still has rounds');
    assert.equal(manifestOf(OUT, 1).discarded, true);
    results.attempt2 = { attempt: 2, seed: 1014, oldDiscarded: true };

    log('[4] POST /__rec/resume {attempt:1, round:1} → attempt-003 seed 1010 R1 PREP; play on to R2');
    j = await api(base, '/__rec/resume', { attempt: 1, round: 1 });
    log('    resume result: %s', JSON.stringify({ ok: j.ok, seed: j.seed, attempt: j.attempt, round: j.round, phase: j.phase, resumedFrom: j.resumedFrom, error: j.error, detail: j.detail }));
    assert.equal(j.ok, true, `resume attempt1 round1: ${JSON.stringify(j)}`);
    assert.equal(j.seed, 1010); assert.equal(j.attempt, 3);
    st = await getStatus(base);
    assert.equal(st.live.attempt, 3); assert.equal(st.live.seed, 1010); assert.equal(st.live.round, 1); assert.equal(st.live.phase, 'PREP');
    assert.ok(st.live.resumedFrom && st.live.resumedFrom.attempt === 1 && st.live.resumedFrom.round === 1, 'recInfo.resumedFrom');
    const man3 = manifestOf(OUT, 3);
    assert.equal(man3.seed, 1010); assert.equal(man3.player, 'docktest');
    assert.ok(man3.resume && man3.resume.fromAttempt === 1 && man3.resume.round === 1, 'manifest.resume');
    assert.equal(manifestOf(OUT, 1).resumedBy, 3, 'source attempt resumedBy 3');
    await waitFor(() => publicWhere(c, (p) => p.round === 1 && p.phase === 'PREP'), 'resumed R1 PREP public');
    await waitFor(() => { const p = latestPrivate(c); return p && p.bandId === 'band_bonus'; }, 'resumed private band_bonus');
    results.resumeRound1 = { attempt: 3, seed: 1010, round: 1, phase: 'PREP', resumedFrom: j.resumedFrom };
    await playPrep(c);
    await waitBoundary(c, 2, 'PREP');
    st = await getStatus(base);
    assert.equal(st.live.attempt, 3); assert.equal(st.live.round, 2);
    assert.equal((await api(base, '/__rec/attempts')).attempts.find((x) => x.attempt === 3).rounds.length, 2, 'attempt-003 rounds [1,2]');
    log('    attempt-003 continued to R2 PREP; manifest.resume.fromAttempt=1 round=1');
    results.resumeContinued = true;

    log('[5] POST /__rec/resume {attempt:1, round:2} → attempt-004 seed 1010 R2 PREP');
    j = await api(base, '/__rec/resume', { attempt: 1, round: 2 });
    log('    resume result: %s', JSON.stringify({ ok: j.ok, seed: j.seed, attempt: j.attempt, round: j.round, phase: j.phase, error: j.error, detail: j.detail }));
    assert.equal(j.ok, true, `resume attempt1 round2: ${JSON.stringify(j)}`);
    assert.equal(j.seed, 1010); assert.equal(j.attempt, 4);
    st = await getStatus(base);
    assert.equal(st.live.attempt, 4); assert.equal(st.live.seed, 1010); assert.equal(st.live.round, 2); assert.equal(st.live.phase, 'PREP');
    assert.equal(manifestOf(OUT, 4).resume.fromAttempt, 1); assert.equal(manifestOf(OUT, 4).resume.round, 2);
    assert.equal(readRows(OUT, 4).filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).length > 0, true);
    results.resumeRound2 = { attempt: 4, seed: 1010, round: 2, phase: 'PREP' };

    log('[6] invalid resume target {attempt:1, round:99} → RESUME_FAILED, live unchanged');
    const bad = await api(base, '/__rec/resume', { attempt: 1, round: 99 });
    assert.equal(bad.ok, undefined); assert.equal(bad.error, 'RESUME_FAILED');
    st = await getStatus(base);
    assert.equal(st.live.attempt, 4); assert.equal(st.live.seed, 1010);
    assert.ok(!fs.existsSync(path.join(OUT, 'attempts', 'attempt-005.jsonl')), 'no attempt-005 created');
    results.invalidResume = { error: bad.error, detail: String(bad.detail || '').slice(0, 120) };

    results.ok = true;
    fs.writeFileSync(path.join(OUT, 'dock-selftest-result.json'), JSON.stringify(results, null, 2) + '\n');
    console.log('DOCK SELFTEST OK', JSON.stringify(results));
  } catch (e) {
    results.failures = 1; results.error = String((e && e.stack) || e);
    try { fs.writeFileSync(path.join(OUT, 'dock-selftest-result.json'), JSON.stringify(results, null, 2) + '\n'); } catch { /* ignore */ }
    console.error('DOCK SELFTEST FAILED', e);
    process.exitCode = 1;
  } finally {
    try { c?.sim?.close?.(); } catch { /* ignore */ }
    try { if (c) await c.close(); } catch { /* ignore */ }
    try { if (base) await fetch(base + '/__rec/shutdown', { method: 'POST' }); } catch { /* ignore */ }
    for (let i = 0; i < 80 && child && child.exitCode == null; i++) await sleep(50);
    try { if (child && child.exitCode == null) child.kill(); } catch { /* ignore */ }
  }
}

await main();
