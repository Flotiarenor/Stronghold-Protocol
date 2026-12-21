// tools/ai/rl/browser-recorder-coop.selftest.mjs — 双人同房（同一个 Match、同一个 recorder 进程）录制验证。
//
//   1. host 建房（coop/ABYSS/V3_1_1）→ guest 用 room.join(code) 进同一房间 → 两人 contentReady + room.ready → host room.start。
//   2. 两人各点 infoReady / 选策略（一人 band_bonus，另一人换一个未占用的 band）/ diyBring → 一起进 R1 PREP。
//   3. 两人各自买/上人/Ready → 打完 R1 → R2 PREP（双方 SimClient 各自跑自己的 b.start 战斗）。
//   4. 落盘检查：manifest.humanCount=2 + players[2]；intent 行带 player/seat/playerId/playerName + 各自的 state；
//      R1/R2 的 checkpoint 每个座位各一条（seat 0 与 seat 1）；两人的 intent 数量都 > 0。
//   5. /__rec/rollback {round:1}：两人都收到新的 R1 PREP m.public/m.private，且各自 state 等于各自 R1 checkpoint；
//      再一起打到 R2。
//   6. /__rec/new-match {seed:1014}（coop 下自动把队友 ready 置回 true）→ attempt-002 seed 1014；两人再走一遍开局。
//   7. /__rec/resume {attempt:1, round:2} → attempt-003 seed 1010，R2 PREP，两人都在，manifest.resume 正确。
//
// 运行：node tools/ai/rl/browser-recorder-coop.selftest.mjs   产物：tools/ai/rl/out/browser-recorder-coop-selftest/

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
const OUT = path.join(HERE, 'out', 'browser-recorder-coop-selftest');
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
async function waitFor(fn, what, timeout = 45000) {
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
const ALT_BANDS = ['band_high', 'band_amiya', 'band_mech', 'band_cannot', 'band_shield', 'band_survive', 'band_upgrade', 'band_dance'];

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
  if (freeHand && si >= 0) {
    const r = await c.request({ t: 'g.buy', slot: si });
    if (r.t !== 'ok') throw new Error(`g.buy refused: ${JSON.stringify(r).slice(0, 200)}`);
    await sleep(80); priv = latestPrivate(c);
  }
  for (let guard = 0; guard < 4; guard++) {
    const piece = (priv.hand || []).find((p) => p && (p.kind === 'chess' || p.kind === 'token'));
    if (!piece) break;
    let done = false;
    for (const [r, col] of TILES) {
      const res = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row: r, col }, dir: 'UP' });
      if (res.t === 'ok') { done = true; break; }
    }
    if (!done) break;
    await sleep(60); priv = latestPrivate(c);
  }
  const rr = await c.request({ t: 'g.ready', ready: true });
  if (rr.t !== 'ok') throw new Error(`g.ready refused: ${JSON.stringify(rr).slice(0, 200)}`);
}
const waitBoundary = (c, round, phase, timeout = 60000) => waitFor(() => publicWhere(c, (p) => p.round === round && p.phase === phase), `R${round} ${phase}`, timeout);

/** 开局流程（两人）：INFO_CHECK 双方确认 → 策略选秀（每回合轮到谁谁选）→ CUSTOM_CHECK 双方 diyBring → R1 PREP。 */
async function driveStartCoop(A, B) {
  const cs = [A, B];
  for (const c of cs) await waitFor(() => publicWhere(c, (p) => p.phase === 'INFO_CHECK'), `INFO_CHECK ${c.id}`);
  for (const c of cs) await ok(c, { t: 'g.infoReady', setupRevision: latestPublic(c).setupRevision ?? 0 }, `g.infoReady ${c.id}`);
  for (const c of cs) await waitFor(() => publicWhere(c, (p) => p.phase === 'BAND_DRAFT'), `BAND_DRAFT ${c.id}`);
  // 策略选秀：每次看 m.public.draft.turn 决定谁选；第一位承担 band_bonus，另一位选一个未占用的 band。
  for (let guard = 0; guard < 8; guard++) {
    const p = latestPublic(A);
    if (p.phase !== 'BAND_DRAFT') break;
    const turn = p.draft && p.draft.turn;
    if (!turn) { await sleep(30); continue; }
    const actor = cs.find((c) => c.id === turn);
    if (!actor) throw new Error(`draft turn ${turn} is not one of the two clients`);
    await waitFor(() => { const q = latestPublic(actor); return q.phase !== 'BAND_DRAFT' || (q.draft && q.draft.turn === turn); }, 'draft turn stable');
    if (latestPublic(A).phase !== 'BAND_DRAFT') break;
    const picks = latestPublic(A).draft?.picks || {};
    if (picks[turn]) { await sleep(30); continue; }
    const first = Object.keys(picks).length === 0;
    let picked = null;
    if (first) {
      const r = await actor.request({ t: 'g.band', bandId: 'band_bonus' });
      if (r.t === 'ok') picked = 'band_bonus';
    } else {
      for (const b of ALT_BANDS) {
        const r = await actor.request({ t: 'g.band', bandId: b });
        if (r.t === 'ok') { picked = b; break; }
      }
    }
    if (!picked) throw new Error(`no band pick accepted for ${turn}`);
    log(`    draft: ${turn} picked ${picked}`);
    await waitFor(() => { const q = latestPublic(A); return q.phase !== 'BAND_DRAFT' || (q.draft && q.draft.picks && q.draft.picks[turn]) || (q.draft && q.draft.turn !== turn); }, 'draft pick applied');
  }
  for (const c of cs) await waitFor(() => publicWhere(c, (p) => p.phase === 'CUSTOM_CHECK' || (p.round === 1 && p.phase === 'PREP')), `CUSTOM_CHECK or R1 ${c.id}`);
  if (latestPublic(A).phase === 'CUSTOM_CHECK') {
    for (const c of cs) await ok(c, { t: 'g.diyBring', slots: [] }, `g.diyBring ${c.id}`);
  }
  for (const c of cs) await waitFor(() => publicWhere(c, (p) => p.round === 1 && p.phase === 'PREP'), `R1 PREP ${c.id}`);
  for (const c of cs) await waitFor(() => { const p = latestPrivate(c); return p && p.bandId; }, `private R1 ${c.id}`);
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const results = { ok: false, failures: 0, version: VERSION, seed: 1010, resumeSeed: 1014 };
  let child = null; let A = null; let B = null; let base = null;
  try {
    const proc = spawn(process.execPath, [CLI, '--host', '127.0.0.1', '--port', '0', '--out', OUT, '--player', 'coop-host', '--seeds', '1010,1014', '--no-obs'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
    log('[1] launcher on %s (seed 1010, two human seats)', base);

    A = await TestClient.connect(`ws://127.0.0.1:${port}/ws`);
    A.id = (await A.hello('HostA')).playerId;
    A.sim = attachWsSimClient(A, { ds: DS, pace: 'instant', speed: 40, withCs: true });
    B = await TestClient.connect(`ws://127.0.0.1:${port}/ws`);
    B.id = (await B.hello('GuestB')).playerId;
    B.sim = attachWsSimClient(B, { ds: DS, pace: 'instant', speed: 40, withCs: true });
    assert.notEqual(A.id, B.id);

    await ok(A, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION }, 'room.create');
    const rs0 = await A.waitFor('room.state', (m) => m && m.code, 5000);
    const code = rs0.code;
    const cs = rs0.content && rs0.content.cs;
    await ok(B, { t: 'room.join', code }, 'room.join');
    await waitFor(() => { const s = latestRoomState(A); return s && s.seats && s.seats.filter(Boolean).length === 2; }, 'two human seats');
    log('[2] room %s: host %s (seat 0) + guest %s (seat 1)', code, A.id, B.id);
    for (const c of [A, B]) await ok(c, { t: 'room.contentReady', cs, ok: true }, `room.contentReady ${c.id}`);
    for (const c of [A, B]) await ok(c, { t: 'room.ready', ready: true }, `room.ready ${c.id}`);
    await waitFor(() => { const s = latestRoomState(A); return s && s.seats.filter(Boolean).every((x) => x.content === 'ready' && (x.playerId === A.id || x.ready)); }, 'both content+ready');

    await ok(A, { t: 'room.start' }, 'room.start');
    log('[3] driveStartCoop: infoReady×2 → draft (one band_bonus + one other) → diyBring×2 → R1 PREP');
    await driveStartCoop(A, B);
    let st = await getStatus(base);
    assert.equal(st.live.seed, 1010); assert.equal(st.live.attempt, 1); assert.equal(st.live.round, 1); assert.equal(st.live.phase, 'PREP');
    assert.equal(st.live.humanCount, 2);
    assert.equal(latestPublic(A).recorder, true);
    let man = manifestOf(OUT, 1);
    assert.equal(man.humanCount, 2); assert.equal(man.players.length, 2);
    assert.deepEqual(man.players.map((p) => p.seat).sort(), [0, 1]);
    assert.deepEqual(man.players.map((p) => p.playerName).sort(), ['GuestB', 'HostA']);
    results.attempt1 = { seed: 1010, humanCount: man.humanCount, players: man.players.map((p) => ({ seat: p.seat, playerName: p.playerName })) };
    log('    manifest: humanCount=%d players=%s', man.humanCount, JSON.stringify(man.players.map((p) => ({ seat: p.seat, name: p.playerName }))));

    log('[4] both play R1 (buy/deploy/ready) → both SimClients fight → R2 PREP');
    await playPrep(A); await playPrep(B);
    await waitBoundary(A, 2, 'PREP'); await waitBoundary(B, 2, 'PREP');
    st = await getStatus(base);
    assert.equal(st.live.round, 2); assert.equal(st.live.attempt, 1);
    const rows1 = readRows(OUT, 1);
    const intents = rows1.filter((r) => r.kind === 'intent' && r.accepted);
    const bySeat = new Map();
    for (const r of intents) bySeat.set(r.seat, (bySeat.get(r.seat) || 0) + 1);
    assert.ok((bySeat.get(0) || 0) > 0, 'seat 0 intents');
    assert.ok((bySeat.get(1) || 0) > 0, 'seat 1 intents');
    const hostId = man.players.find((p) => p.seat === 0).playerId;
    const guestId = man.players.find((p) => p.seat === 1).playerId;
    assert.equal(hostId, A.id); assert.equal(guestId, B.id);
    for (const r of intents) {
      assert.ok(r.player && (r.seat === 0 || r.seat === 1), 'intent has player+seat');
      assert.equal(r.playerId, r.seat === 0 ? A.id : B.id, 'intent playerId matches seat');
      assert.equal(r.playerName, r.seat === 0 ? 'HostA' : 'GuestB', 'intent playerName');
      assert.ok(r.state && typeof r.state === 'object', 'intent state');
      assert.equal(r.state.playerId, r.playerId, 'intent state is the acting seat privateView');
    }
    const cks = rows1.filter((r) => r.kind === 'checkpoint' && (r.round === 1 || r.round === 2) && !r.discarded);
    for (const round of [1, 2]) {
      const g = cks.filter((r) => r.round === round);
      const seats = [...new Set(g.map((r) => r.seat))].sort();
      assert.deepEqual(seats, [0, 1], `checkpoint round ${round} has seat 0 and 1`);
      for (const seat of [0, 1]) {
        const row = g.find((r) => r.seat === seat);
        assert.ok(row.digest && row.state && row.playerId === (seat === 0 ? A.id : B.id), `checkpoint R${round} seat ${seat}`);
        assert.equal(row.state.playerId, seat === 0 ? A.id : B.id);
      }
    }
    results.recording = { intents: intents.length, bySeat: { 0: bySeat.get(0), 1: bySeat.get(1) || 0 }, checkpointRounds: [1, 2], bothSeats: true };
    log('    intent rows by seat: %s; checkpoints R1/R2 have seat 0+1', JSON.stringify({ 0: bySeat.get(0), 1: bySeat.get(1) }));

    const ck1BySeat = new Map([0, 1].map((seat) => [seat, rows1.find((r) => r.kind === 'checkpoint' && r.round === 1 && r.seat === seat && !r.discarded)]));
    log('[5] POST /__rec/rollback {round:1}: replay both players\' prefixes; both clients resynced to their own R1 checkpoint state');
    const la = A.log.length; const lb = B.log.length;
    const rb = await api(base, '/__rec/rollback', { round: 1 });
    log('    rollback result: %s', JSON.stringify({ ok: rb.ok, round: rb.round, phase: rb.phase, branch: rb.branch, digestOk: rb.digestOk, discardedIntents: rb.discardedIntents, discardedCheckpoints: rb.discardedCheckpoints, replayMs: rb.replayMs, error: rb.error, detail: rb.detail }));
    assert.equal(rb.ok, true, `rollback round1: ${JSON.stringify(rb)}`);
    assert.equal(rb.digestOk, true); assert.equal(rb.round, 1); assert.equal(rb.phase, 'PREP');
    const norm = (v) => { const x = JSON.parse(JSON.stringify(v)); delete x.playerId; return JSON.stringify(x); };
    for (const [c, seat, len] of [[A, 0, la], [B, 1, lb]]) {
      await waitFor(() => c.log.slice(len).find((m) => m.t === 'm.public' && m.round === 1 && m.phase === 'PREP'), `resynced public ${c.id}`);
      const freshPriv = await waitFor(() => c.log.slice(len).find((m) => m.t === 'm.private' && m.playerId === c.id), `resynced private ${c.id}`);
      assert.equal(norm(freshPriv), norm(ck1BySeat.get(seat).state), `seat ${seat} resync private equals its R1 checkpoint`);
    }
    results.rollback = { digestOk: true, replayMs: rb.replayMs, discardedIntents: rb.discardedIntents, bothResynced: true };
    log('    both clients resynced; private views equal their own R1 checkpoints');

    log('[6] both play R1 again → R2; then /__rec/new-match {seed:1014} → attempt-002 (both ready handled server-side)');
    await playPrep(A); await playPrep(B);
    await waitBoundary(A, 2, 'PREP'); await waitBoundary(B, 2, 'PREP');
    const nm = await api(base, '/__rec/new-match', { seed: 1014 });
    log('    new-match result: %s', JSON.stringify({ ok: nm.ok, seed: nm.seed, attempt: nm.attempt, round: nm.round, phase: nm.phase, error: nm.error, detail: nm.detail }));
    assert.equal(nm.ok, true, `new-match: ${JSON.stringify(nm)}`);
    assert.equal(nm.seed, 1014); assert.equal(nm.attempt, 2);
    await driveStartCoop(A, B);
    st = await getStatus(base);
    assert.equal(st.live.seed, 1014); assert.equal(st.live.attempt, 2); assert.equal(st.live.humanCount, 2);
    assert.equal(manifestOf(OUT, 1).discarded, true);
    results.newMatch = { attempt: 2, seed: 1014, bothInMatch: true };
    log('    attempt-002 seed 1014 at R1 PREP with both players');

    log('[7] /__rec/resume {attempt:1, round:2} → attempt-003 seed 1010 R2 PREP (two-human checkpoint replay)');
    const rs = await api(base, '/__rec/resume', { attempt: 1, round: 2 });
    log('    resume result: %s', JSON.stringify({ ok: rs.ok, seed: rs.seed, attempt: rs.attempt, round: rs.round, phase: rs.phase, error: rs.error, detail: rs.detail, resumedFrom: rs.resumedFrom }));
    assert.equal(rs.ok, true, `resume attempt1 round2: ${JSON.stringify(rs)}`);
    assert.equal(rs.seed, 1010); assert.equal(rs.attempt, 3);
    st = await getStatus(base);
    assert.equal(st.live.seed, 1010); assert.equal(st.live.attempt, 3); assert.equal(st.live.round, 2); assert.equal(st.live.phase, 'PREP'); assert.equal(st.live.humanCount, 2);
    const man3 = manifestOf(OUT, 3);
    assert.equal(man3.seed, 1010); assert.equal(man3.humanCount, 2); assert.ok(man3.resume && man3.resume.fromAttempt === 1 && man3.resume.round === 2);
    const rows3 = readRows(OUT, 3);
    const seats3 = [...new Set(rows3.filter((r) => r.kind === 'checkpoint' && r.round === 2).map((r) => r.seat))].sort();
    assert.deepEqual(seats3, [0, 1]);
    const intents3 = rows3.filter((r) => r.kind === 'intent' && r.accepted);
    assert.ok(intents3.some((r) => r.seat === 0) && intents3.some((r) => r.seat === 1), 'resumed attempt has prefix intents from both seats');
    // both browsers got the R2 resync
    for (const c of [A, B]) await waitFor(() => publicWhere(c, (p) => p.round === 2 && p.phase === 'PREP'), `resumed R2 public ${c.id}`);
    results.resume = { attempt: 3, seed: 1010, round: 2, phase: 'PREP', bothSeats: true, resumedFrom: rs.resumedFrom };
    log('    attempt-003 R2 PREP: both seats present, prefix intents from both seats, both clients at R2');

    results.ok = true;
    fs.writeFileSync(path.join(OUT, 'coop-selftest-result.json'), JSON.stringify(results, null, 2) + '\n');
    console.log('COOP SELFTEST OK', JSON.stringify(results));
  } catch (e) {
    results.failures = 1; results.error = String((e && e.stack) || e);
    try { fs.writeFileSync(path.join(OUT, 'coop-selftest-result.json'), JSON.stringify(results, null, 2) + '\n'); } catch { /* ignore */ }
    console.error('COOP SELFTEST FAILED', e);
    process.exitCode = 1;
  } finally {
    for (const c of [A, B]) { try { c?.sim?.close?.(); } catch { /* ignore */ } }
    for (const c of [A, B]) { try { if (c) await c.close(); } catch { /* ignore */ } }
    try { if (base) await fetch(base + '/__rec/shutdown', { method: 'POST' }); } catch { /* ignore */ }
    for (let i = 0; i < 80 && child && child.exitCode == null; i++) await sleep(50);
    try { if (child && child.exitCode == null) child.kill(); } catch { /* ignore */ }
  }
}

await main();
