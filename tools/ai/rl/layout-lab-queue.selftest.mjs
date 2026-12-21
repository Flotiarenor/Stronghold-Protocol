// tools/ai/rl/layout-lab-queue.selftest.mjs — headless end-to-end check of the layout lab's 「最漏局面队列」 mode
// (ws + the shared sim as the "browser"; no real browser needed).
//
//   node tools/ai/rl/layout-lab-queue.selftest.mjs [--queue tools/ai/rl/layout-worst-queue.json]
//
// What it proves (and asserts):
//   1. spawn layout-lab.mjs --queue <queue> → ws hello → room.create(test) → contentReady → room.start → the FIRST
//      queue entry is replayed from its recorded human game to the state right before that round's g.ready: labInfo
//      says mode 'queue', awaiting, round/seed = entry, queue.leaks {legacy,human} = the benchmark, and the browser's
//      m.private.board equals the benchmark's human board (the human's own final arrangement, preset for the player);
//      m.public carries test / lab / aiLab (the test + layout docks) and the round is the queued round (not R1).
//   2. Ready on that unchanged board → the browser sim reports the battle → the result equals the benchmark's
//      humanFight (leaks / killed / total / layerGainSum / damageDealt) — the replay is exactly the human's state.
//      accept → the NEXT queue entry is opened (fresh replay + resync): its seed/round/board are the second entry's.
//   3. on the second entry: g.move a piece (board changed) → Ready → result → POST /__lab/rearrange → the same entry
//      is replayed again: digestOk, round unchanged, the board is back to the human's original (the move is undone),
//      awaiting again; move again → Ready → result → accept → third entry opened (its human board preset).
//   4. the JSONL under out/layout-lab-queue-selftest/ (lab-queue-<ts>.jsonl) holds queue-open / handover / ready /
//      result / decision / attempt / rearrange / next rows; the attempts carry the queue entry (id, leaks, source);
//      attempt #1 accepted, #2 rearranged (accepted false), #3 accepted.
//
// The launcher child is killed at the end; the out dir is recreated on every run.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { TestClient } from '../../../test/helpers/wsClient.js';
import { attachWsSimClient } from '../../../test/match/simClient.js';
import { getVersionData, setData } from '../../../server/data.js';
import { DataSource } from '../../../server/sim/simdata.js';
import { installOfficialBounds, officialBoundsOf } from '../../../shared/plugins/officialBounds.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.join(HERE, 'out', 'layout-lab-queue-selftest');
const CLI = path.join(HERE, 'layout-lab.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const arg = (name, d) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const QUEUE = path.resolve(ROOT, arg('queue', 'tools/ai/rl/layout-worst-queue.json'));

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const VERSION_DATA = getVersionData(VERSION, { log: quietLog });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

let child = null;
process.on('exit', () => { try { child?.kill(); } catch { /* ignore */ } });

const getStatus = async (base) => (await fetch(base + '/__lab/status')).json();
const post = async (base, p, body) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();
async function ok(c, msg, label) {
  const r = await c.request(msg);
  if (r.t !== 'ok') throw new Error(`${label || msg.t} refused: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
const latestPublic = (c) => latest(c, 'm.public');
const latestPrivate = (c) => latest(c, 'm.private');
async function waitFor(fn, what, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(30);
  }
}
const publicWhere = (c, pred) => { const p = latestPublic(c); return p && pred(p) ? p : null; };

/** board entries → comparable strings (uid|kind|id@row,col:dir:items), like layout-lab-queue-match.mjs does. */
const boardKeys = (board) => (board || []).map((p) => `${p.uid}|${p.kind}|${p.id}|${p.row}|${p.col}|${p.dir}|${(p.items || []).map((x) => x.id ?? x).join('+')}`).sort();
const privateBoardKeys = (priv) => boardKeys(priv?.board || []);
const benchmarkKeys = (entry) => boardKeys(entry.benchmark?.human?.board || []);

/** Candidate board tiles (own deploy region rows 9..12 × cols 2..10). */
const TILES = [];
for (let r = 12; r >= 9; r--) for (const col of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, col]);
async function moveOne(c) {
  const priv = latestPrivate(c);
  const pieces = (priv.board || []).filter((p) => p && p.kind === 'chess').map((p) => ({ uid: p.uid, id: p.id, row: p.row, col: p.col, dir: p.dir }));
  for (const piece of pieces) {
    for (const [row, col] of TILES) {
      for (const dir of ['UP', 'DOWN', 'LEFT', 'RIGHT']) {
        if (piece.row === row && piece.col === col && (piece.dir || 'RIGHT') === dir) continue;
        const r = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row, col }, dir });
        if (r.t === 'ok') { await sleep(100); return { uid: piece.uid, id: piece.id, row, col, dir }; }
      }
    }
  }
  return null;
}

const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function startLauncher() {
  child = spawn(process.execPath, [CLI, '--port', '0', '--host', '127.0.0.1', '--queue', QUEUE, '--out', OUT], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  let port = null;
  const t0 = Date.now();
  while (!port) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
    if (m) port = Number(m[1]);
    if (child.exitCode != null) throw new Error(`launcher exited early (${child.exitCode})\n${stdout}\n${stderr}`);
    if (Date.now() - t0 > 30000) throw new Error(`launcher did not print its URL\n${stdout}\n${stderr}`);
    await sleep(50);
  }
  return { port, base: `http://127.0.0.1:${port}`, output: () => ({ stdout, stderr }) };
}

const waitResult = async (base, what, timeout = 120000) => waitFor(async () => { const s = await getStatus(base); return s.live && s.live.pending && s.live.pending.hasResult ? s : null; }, what, timeout);
const waitAwaiting = async (base, position, id, timeout = 60000) => waitFor(async () => { const s = await getStatus(base); return s.live && s.live.awaiting && s.live.queue && s.live.queue.position === position && s.live.queue.id === id ? s : null; }, `awaiting entry ${position} ${id}`, timeout);

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const queue = JSON.parse(fs.readFileSync(QUEUE, 'utf8'));
  const E = queue.entries;
  assert.ok(E.length >= 3, 'queue needs at least 3 entries');
  const e0 = E[0], e1 = E[1], e2 = E[2];
  log(`[1] queue ${path.relative(ROOT, QUEUE)}: ${E.length} entries (human-leaks ranking); first ${e0.id} seed ${e0.seed} R${e0.round} human leaks ${e0.leaks.human} (legacy ${e0.leaks.legacy})`);
  assert.ok(E.every((e) => (e.leaks?.human ?? 0) > 0), 'only states where the HUMAN board leaked are queued');
  for (let i = 1; i < E.length; i++) { assert.ok((E[i - 1].leaks.human > E[i].leaks.human) || (E[i - 1].leaks.human === E[i].leaks.human && (E[i - 1].seed < E[i].seed || (E[i - 1].seed === E[i].seed && E[i - 1].round <= E[i].round))), 'queue is ordered by human leaks desc then seed/round'); }
  const srv = await startLauncher();
  log(`    launcher up on ${srv.base}`);
  const st0 = await getStatus(srv.base);
  assert.equal(st0.testEnabled, true, 'lobby.testEnabled (SP_TEST_MODE=1)');
  assert.equal(st0.live, null, 'no live match before room.start');

  const c = await TestClient.connect(`ws://127.0.0.1:${srv.port}/ws`);
  c.id = (await c.hello('QueueLab')).playerId;
  c.sim = attachWsSimClient(c, { ds: DS, pace: 'instant', speed: 40, withCs: true });
  await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION, test: true }, 'room.create');
  const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
  await ok(c, { t: 'room.contentReady', cs: rs.content && rs.content.cs, ok: true }, 'room.contentReady');
  await waitFor(() => { const s = latest(c, 'room.state'); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
  await ok(c, { t: 'room.start' }, 'room.start');

  // ---- entry 1: handover ---------------------------------------------------------------------------------------
  log(`[2] entry 1 (${e0.id} seed ${e0.seed} R${e0.round}) — handover: replay of the recorded human game + resync`);
  const st1 = await waitAwaiting(srv.base, 1, e0.id, 60000);
  let L = st1.live;
  assert.equal(L.mode, 'queue');
  assert.equal(L.seed, e0.seed);
  assert.equal(L.round, e0.round);
  assert.equal(L.phase, 'PREP');
  assert.equal(L.meta?.arm ?? L.arm, 'queue');
  assert.equal(L.queue.id, e0.id); assert.equal(L.queue.seed, e0.seed); assert.equal(L.queue.round, e0.round);
  assert.equal(L.queue.total, E.length);
  assert.equal(L.queue.leaks.legacy, e0.leaks.legacy, 'queue shows the benchmark legacy leaks');
  assert.equal(L.queue.leaks.human, e0.leaks.human, 'queue shows the benchmark human leaks');
  assert.equal(L.test.on, true, 'inner match runs as a test room');
  assert.equal(L.test.journal, false);
  assert.equal(L.skip.available, 0);
  const priv1 = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && p.board !== undefined ? p : null; }, 'm.private of entry 1', 15000);
  const pub1 = await waitFor(() => publicWhere(c, (p) => p.round === e0.round && p.phase === 'PREP' && p.lab === true && p.aiLab && p.aiLab.mode === 'layout'), `m.public R${e0.round} PREP with lab marks`, 15000);
  assert.equal(pub1.test, true, 'm.public.test (test room → built-in 测试 dock)');
  assert.deepEqual(privateBoardKeys(priv1), benchmarkKeys(e0), 'the browser board equals the benchmark human board (the human\'s own final arrangement, preset)');
  assert.equal(priv1.ready, false, 'handed over before Ready');
  assert.equal(L.queue.boardPreset.pieces, e0.benchmark.human.board.length);
  log(`    awaiting=true round=${L.round} board=${benchmarkKeys(e0).length} pieces (== benchmark human board) funds=${L.funds} level=${L.level} test=${L.test.on} queue leaks human=${L.queue.leaks.human} (legacy=${L.queue.leaks.legacy})`);

  // ---- Ready on the unchanged human board → the result must equal the benchmark's humanFight ----------------------
  log('[3] Ready on the unchanged board → result must equal the benchmark humanFight (the replay is the human state)');
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready #1');
  const st2 = await waitResult(srv.base, 'entry 1 result');
  const res1 = st2.live.pending.result;
  const hf = e0.benchmark.humanFight;
  assert.equal(res1.leaks, hf.leaks, `leaks vs benchmark humanFight (${res1.leaks} vs ${hf.leaks})`);
  assert.equal(res1.killed, hf.killed, 'killed vs benchmark');
  assert.equal(res1.total, hf.total, 'total vs benchmark');
  assert.equal(Math.round(res1.layerGainSum), Math.round(hf.layerGainSum), 'layerGainSum vs benchmark');
  assert.equal(res1.damageDealt, Math.round(hf.damageDealt), 'damageDealt vs benchmark');
  assert.equal(st2.live.pending.queue.id, e0.id, 'the attempt carries the queue entry');
  log(`    result: leaks=${res1.leaks} killed=${res1.killed}/${res1.total} layerGains=${res1.layerGainSum} damage=${res1.damageDealt}  (benchmark humanFight: leaks=${hf.leaks} killed=${hf.killed}/${hf.total} layerGains=${hf.layerGainSum} damage=${Math.round(hf.damageDealt)})`);

  // ---- accept → next entry ------------------------------------------------------------------------------------
  log(`[4] accept → next queue entry (${e1.id} seed ${e1.seed} R${e1.round})`);
  const acc1 = await post(srv.base, '/__lab/accept', {});
  assert.equal(acc1.ok, true); assert.equal(acc1.accepted, true); assert.equal(acc1.advanced, true, `advance failed: ${JSON.stringify(acc1).slice(0, 300)}`);
  const st3 = await waitAwaiting(srv.base, 2, e1.id, 60000);
  L = st3.live;
  assert.equal(L.seed, e1.seed); assert.equal(L.round, e1.round); assert.equal(L.queue.position, 2);
  assert.equal(L.queue.leaks.legacy, e1.leaks.legacy); assert.equal(L.queue.leaks.human, e1.leaks.human);
  const priv2 = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && p.board !== undefined && JSON.stringify(privateBoardKeys(p)) === JSON.stringify(benchmarkKeys(e1)) ? p : null; }, 'm.private board of entry 2', 15000);
  assert.deepEqual(privateBoardKeys(priv2), benchmarkKeys(e1), 'entry 2 board = its benchmark human board');
  log(`    entry 2 handover: seed=${L.seed} R${L.round} board=${benchmarkKeys(e1).length} pieces (== benchmark human board) leaks human=${L.queue.leaks.human} (legacy=${L.queue.leaks.legacy})`);

  // ---- entry 2: change the board → Ready → result → rearrange (same state) ------------------------------------------
  log('[5] entry 2: move a piece → Ready → result → rearrange (same entry replayed, board restored)');
  const mv = await moveOne(c);
  assert.ok(mv, 'g.move accepted');
  const privMoved = await waitFor(() => { const p = latestPrivate(c); return p && JSON.stringify(privateBoardKeys(p)) !== JSON.stringify(benchmarkKeys(e1)) ? p : null; }, 'board changed after g.move', 10000);
  assert.notDeepEqual(privateBoardKeys(privMoved), benchmarkKeys(e1), 'the board differs from the human board after the move');
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready #2');
  const st4 = await waitResult(srv.base, 'entry 2 result');
  const res2 = st4.live.pending.result;
  assert.ok(res2 && Number.isFinite(res2.leaks) && Number.isFinite(res2.damageDealt) && Number.isFinite(res2.killed), 'result numbers');
  assert.equal(st4.live.pending.queue.id, e1.id);
  log(`    moved uid ${mv.uid} ${mv.id} → (${mv.row},${mv.col}) ${mv.dir}; result attempt #${st4.live.pending.id}: leaks=${res2.leaks} killed=${res2.killed}/${res2.total} layerGains=${res2.layerGainSum} damage=${res2.damageDealt}`);
  const pubBefore = latestPublic(c);
  const rr = await post(srv.base, '/__lab/rearrange', {});
  assert.equal(rr.ok, true, `rearrange failed: ${JSON.stringify(rr).slice(0, 400)}`);
  assert.equal(rr.digestOk, true, 'rearrange digest equals the handover digest of the same entry');
  assert.equal(rr.round, e1.round); assert.equal(rr.entry, e1.id);
  const st5 = await waitAwaiting(srv.base, 2, e1.id, 30000);
  assert.equal(st5.live.pending, null, 'pending cleared by the rearrange decision');
  await waitFor(() => { const p = publicWhere(c, (x) => x.round === e1.round && x.phase === 'PREP' && x !== pubBefore); return p; }, 'fresh m.public of entry 2 after rearrange', 15000);
  const priv3 = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && p !== priv2 && JSON.stringify(privateBoardKeys(p)) === JSON.stringify(benchmarkKeys(e1)) ? p : null; }, 'm.private board restored after rearrange', 15000);
  assert.deepEqual(privateBoardKeys(priv3), benchmarkKeys(e1), 'board equals the entry human board again (the move is undone)');
  assert.equal(st5.live.attempts, 2, 'attempts stay recorded (1 accepted + 1 rearranged)');
  log(`    rearrange ok: digestOk=${rr.digestOk} ms=${rr.ms} round=${rr.round}; awaiting=${st5.live.awaiting} attempts=${st5.live.attempts} board restored (${benchmarkKeys(e1).length} pieces)`);

  // ---- again: move → Ready → result → accept → entry 3 ------------------------------------------------------------
  log('[6] entry 2 again: move → Ready → result → accept → entry 3');
  const mv2 = await moveOne(c);
  assert.ok(mv2, 'second g.move accepted');
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready #3');
  const st6 = await waitResult(srv.base, 'entry 2 result #2');
  const res3 = st6.live.pending.result;
  assert.ok(res3 && Number.isFinite(res3.leaks), 'result #2 numbers');
  const acc2 = await post(srv.base, '/__lab/accept', {});
  assert.equal(acc2.ok, true); assert.equal(acc2.advanced, true, `advance 2 failed: ${JSON.stringify(acc2).slice(0, 300)}`);
  const st7 = await waitAwaiting(srv.base, 3, e2.id, 60000);
  L = st7.live;
  assert.equal(L.seed, e2.seed); assert.equal(L.round, e2.round);
  const priv4 = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && JSON.stringify(privateBoardKeys(p)) === JSON.stringify(benchmarkKeys(e2)) ? p : null; }, 'm.private board of entry 3', 15000);
  assert.deepEqual(privateBoardKeys(priv4), benchmarkKeys(e2), 'entry 3 board = its benchmark human board');
  log(`    entry 3 handover: ${e2.id} seed=${L.seed} R${L.round} board=${benchmarkKeys(e2).length} pieces leaks human=${L.queue.leaks.human} (legacy=${L.queue.leaks.legacy}); result #2 leaks=${res3.leaks} damage=${res3.damageDealt}`);

  // ---- JSONL ----------------------------------------------------------------------------------------------------
  log('[7] JSONL rows under out/layout-lab-queue-selftest/');
  const outFile = st7.live.outFile || (st2.live && st2.live.outFile);
  const rows = readLines(outFile);
  const by = (k) => rows.filter((r) => r.kind === k);
  assert.equal(by('queue-open').length, 1);
  assert.ok(by('handover').length >= 3, 'handover rows (entry 1, 2 after rearrange, 2 again, 3)');
  assert.equal(by('ready').length, 3, 'ready rows: 3 attempts');
  assert.equal(by('result').length, 3, 'result rows: 3 attempts');
  assert.equal(by('decision').length, 3, 'decision rows: accept / rearrange / accept');
  assert.equal(by('attempt').length, 3, 'attempt rows');
  const atts = by('attempt');
  assert.deepEqual(atts.map((a) => a.accepted), [true, false, true], 'accepted flags: accept / rearrange / accept');
  assert.deepEqual(atts.map((a) => a.queue.id), [e0.id, e1.id, e1.id], 'attempt rows carry the queue entry ids');
  assert.equal(atts[0].queue.leaks.legacy, e0.leaks.legacy); assert.equal(atts[0].queue.leaks.human, e0.leaks.human);
  assert.ok(atts[0].layout.board.length === e0.benchmark.human.board.length, 'attempt 1 layout = the human board as handed over');
  assert.ok(atts[1].layout.board.some((p) => p.uid === mv.uid && p.row === mv.row && p.col === mv.col && p.dir === mv.dir), 'attempt 2 layout holds the moved piece at its new tile');
  assert.notDeepEqual(boardKeys(atts[1].layout.board), benchmarkKeys(e1), 'attempt 2 layout differs from the human board');
  assert.ok(by('rearrange').some((r) => r.ok && r.digestOk && r.entry === e1.id), 'rearrange row ok+digestOk');
  assert.ok(by('next').length >= 2 && by('next').every((r) => r.ok), 'next rows (entry 1→2, 2→3)');
  log(`    ${path.basename(outFile)}: queue-open=${by('queue-open').length} handover=${by('handover').length} ready=${by('ready').length} result=${by('result').length} decision=${by('decision').length} attempt=${by('attempt').length} rearrange=${by('rearrange').length} next=${by('next').length}`);
  log(`    attempts: ${atts.map((a) => `#${a.id} ${a.queue.id} R${a.round} accepted=${a.accepted} leaks=${a.result?.leaks}`).join(' | ')}`);

  log('[8] shutdown');
  await post(srv.base, '/__lab/shutdown', {});
  for (let i = 0; i < 100 && child.exitCode == null; i++) await sleep(50);
  await c.close().catch(() => {});
  log('');
  log(`ALL OK — queue lab: entry 1 handover(replayed human board) → Ready → result == humanFight → accept → entry 2 handover → move → Ready → result → rearrange(digestOk) → move → Ready → result → accept → entry 3 handover (${E.length} queued; 3 exercised).`);
}

main().catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; }).finally(() => { try { child?.kill(); } catch { /* ignore */ } });
