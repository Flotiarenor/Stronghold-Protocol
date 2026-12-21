// tools/ai/rl/short4.selftest.mjs — headless ws end-to-end check of the four-round tool-room driver.
// Run: node tools/ai/rl/short4.selftest.mjs [--seed 1011]
//
// Proves: public.aiLab.mode='short4'; the browser does not answer INFO/BAND; human g.ready/g.levelUp run
// through the normal intents; /__ai/action skip uses the server BattleSpec and matches the client-played R1
// result after a same-seed restart; R4 settlement stops before R5; RunJournal has intent/checkpoint/result/
// skip/stop rows; a restart allocates a new run.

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
const OUT = path.join(HERE, 'out', 'short4-selftest');
const CLI = path.join(HERE, 'short4.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const SEED = (argv.includes('--seed') ? Number(argv[argv.indexOf('--seed') + 1]) : 1011) >>> 0;

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const VERSION_DATA = getVersionData(VERSION, { log: quiet });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

let child = null;
process.on('exit', () => { try { child?.kill(); } catch { /* ignore */ } });

const getStatus = async (base) => (await fetch(base + '/__ai/status')).json();
const act = async (base, action, args) => (await fetch(base + '/__ai/action', {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, args: args || {} }),
})).json();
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
const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const TILES = [];
for (let r = 12; r >= 9; r--) for (const col of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, col]);

/** Deliberately a human-like script: buy affordable chess, then place every hand piece on the board. */
async function buildBoard(c) {
  let p = latestPrivate(c);
  for (let guard = 0; guard < 20; guard++) {
    p = latestPrivate(c);
    if (!p) break;
    const free = (p.hand || []).filter((x) => !x).length;
    if (!free) break;
    const slots = p.shop?.slots || [];
    const si = slots.findIndex((s) => s && !s.sold && s.kind === 'chess' && typeof s.price === 'number' && s.price <= p.funds);
    if (si < 0) break;
    const r = await c.request({ t: 'g.buy', slot: si });
    if (r.t !== 'ok') break;
    await sleep(50);
  }
  for (let guard = 0; guard < 20; guard++) {
    p = latestPrivate(c);
    const piece = (p?.hand || []).find((x) => x && (x.kind === 'chess' || x.kind === 'token'));
    if (!piece) break;
    let placed = false;
    for (const [row, col] of TILES) {
      const r = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row, col }, dir: 'UP' });
      if (r.t === 'ok') { placed = true; await sleep(30); break; }
    }
    if (!placed) break;
  }
  return latestPrivate(c);
}

function startLauncher() {
  // The selftest runs the same driver in a TEST room so it can raise LP with the engine's own g.test command;
  // that keeps the fixture alive to round 4 without changing the driver's economy (the human still buys/levels).
  child = spawn(process.execPath, [CLI, '--port', '0', '--host', '127.0.0.1', '--seed', String(SEED), '--out', OUT], {
    cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: { ...process.env, SP_TEST_MODE: '1' },
  });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return (async () => {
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
  })();
}

async function waitPrep(srv, round, timeout = 60000) {
  return waitFor(async () => {
    const s = await getStatus(srv.base);
    return s.live && s.live.round === round && s.live.phase === 'PREP' ? s : null;
  }, `short4 round ${round} PREP`, timeout);
}

async function readyAndSkip(c, srv, round) {
  const s0 = await waitPrep(srv, round);
  assert.ok(s0.live.runId != null, 'runId present');
  await ok(c, { t: 'g.ready', ready: true }, `g.ready R${round}`);
  const s1 = await waitFor(async () => {
    const s = await getStatus(srv.base);
    return s.live && s.can && s.can.skip && s.can.skip.available > 0 ? s : null;
  }, `R${round} skip availability`, 20000);
  const skipped = await act(srv.base, 'skip', {});
  assert.equal(skipped.ok, true, `skip R${round}: ${JSON.stringify(skipped).slice(0, 300)}`);
  assert.ok(skipped.skipped >= 1, `a field of R${round} was skipped`);
  assert.equal(s1.live.phase, 'COMBAT');
  return { skipped, s1 };
}

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  log(`[1] spawn short4 launcher (seed ${SEED}, ${VERSION})`);
  const srv = await startLauncher();
  log(`    up on ${srv.base}`);

  const c = await TestClient.connect(`ws://127.0.0.1:${srv.port}/ws`);
  c.id = (await c.hello('Short4Test')).playerId;
  // Give the test enough time to observe the running battle and post /__ai/action skip before the simulated
  // browser reports its result. Only the reference R1 battle is allowed to finish on the browser side.
  c.sim = attachWsSimClient(c, { ds: DS, pace: 'instant', speed: 40, withCs: true, delayMs: 5000 });
  await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION, test: true }, 'room.create');
  const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
  await ok(c, { t: 'room.contentReady', cs: rs.content.cs, ok: true }, 'room.contentReady');
  await waitFor(() => { const s = latest(c, 'room.state'); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
  await ok(c, { t: 'room.start' }, 'room.start');

  log('[2] driver auto-answers setup; browser reaches R1 PREP untouched');
  const pub1 = await waitFor(() => publicWhere(c, (p) => p.round === 1 && p.phase === 'PREP'), 'R1 PREP public');
  assert.equal(pub1.aiLab?.mode, 'short4', 'm.public.aiLab.mode');
  assert.ok(pub1.aiLab.actions.includes('skip') && pub1.aiLab.actions.includes('seed'));
  const s0 = await waitPrep(srv, 1);
  assert.equal(s0.mode, 'short4');
  assert.equal(s0.live.seed, SEED);
  assert.ok(Array.isArray(s0.seeds) && s0.seeds.some((x) => x.seed === SEED), 'status exposes the playable seed list');
  assert.ok(s0.seeds.every((x) => x.played && typeof x.played.full === 'boolean' && typeof x.played.short4 === 'boolean'),
    'seed list exposes played.full and played.short4 for the mode filters');
  assert.ok(['catalog', 'fallback'].includes(s0.seedSource), 'seed list reports its source');
  assert.equal(pub1.test, true, 'test room fixture keeps the engine test channel');
  const lpCmd = await c.request({ t: 'g.test', cmd: 'lp', args: { value: 99 } });
  assert.equal(lpCmd.t, 'ok', `raise LP for the fixture: ${JSON.stringify(lpCmd).slice(0, 200)}`);
  log(`    R1 PREP run=${s0.live.runId} funds=${s0.live.funds} level=${s0.live.level}`);

  log('[3] run 1: human buys/deploys with normal g.* intents; browser battle result is the reference');
  await buildBoard(c);
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready R1 reference');
  const ref = await waitFor(async () => {
    const s = await getStatus(srv.base);
    return s.live && s.lastResult && s.lastResult.round === 1 ? s : null;
  }, 'R1 reference result', 60000);
  const reference = ref.lastResult;
  assert.ok(Number.isFinite(reference.leaks) && Number.isFinite(reference.damageDealt));
  log(`    R1 browser result: leaks=${reference.leaks} killed=${reference.killed}/${reference.total} damage=${reference.damageDealt}`);
  const firstRunId = s0.live.runId;

  log('[4] restart same seed → new run; human Ready + skip must equal the browser result');
  const restarted = await act(srv.base, 'restart', {});
  assert.equal(restarted.ok, true, `restart: ${JSON.stringify(restarted).slice(0, 300)}`);
  assert.ok(restarted.runId > firstRunId, 'restart allocates a new run');
  const s1 = await waitPrep(srv, 1);
  assert.notEqual(s1.live.runId, firstRunId);
  const lpAgain = await c.request({ t: 'g.test', cmd: 'lp', args: { value: 99 } });
  assert.equal(lpAgain.t, 'ok', 'raise LP again for the restarted fixture run');
  await buildBoard(c);
  await readyAndSkip(c, srv, 1);
  const skipRef = await waitFor(async () => {
    const s = await getStatus(srv.base);
    return s.live && s.lastResult && s.lastResult.round === 1 ? s : null;
  }, 'R1 skipped result', 30000);
  const skippedResult = skipRef.lastResult;
  for (const k of ['leaks', 'killed', 'total', 'layerGainSum', 'damageDealt']) {
    assert.equal(Math.round(skippedResult[k]), Math.round(reference[k]), `skip R1 equals browser R1 for ${k}`);
  }
  assert.deepEqual(skippedResult.layerGains, reference.layerGains);
  log(`    skipped R1 result equals browser reference; run=${s1.live.runId}`);

  log('[5] R2: human buys/deploys (driver does not shop); Ready + skip');
  await waitPrep(srv, 2);
  await buildBoard(c);
  await readyAndSkip(c, srv, 2);

  log('[6] R3: human g.levelUp is applied by the normal engine intent, then buys/deploys and skips');
  const r3 = await waitPrep(srv, 3);
  const priv = await waitFor(() => {
    const p = latestPrivate(c);
    return p && p.shop && p.funds >= p.shop.upgradePrice ? p : null;
  }, 'R3 affordable upgrade');
  const levelBefore = priv.shop.level;
  assert.ok(priv.funds >= priv.shop.upgradePrice, `R3 funds ${priv.funds} >= upgradePrice ${priv.shop.upgradePrice}`);
  await ok(c, { t: 'g.levelUp' }, 'g.levelUp R3');
  await waitFor(() => { const p = latestPrivate(c); return p && p.shop && p.shop.level === levelBefore + 1 ? p : null; }, 'level up applied');
  log(`    upgrade accepted: level ${levelBefore} → ${levelBefore + 1}, funds ${r3.live.funds} → ${latestPrivate(c).funds}`);
  await buildBoard(c);
  await readyAndSkip(c, srv, 3);

  log('[7] R4 via skip; R4 settles and the driver stops before R5');
  await waitPrep(srv, 4);
  await buildBoard(c);
  await readyAndSkip(c, srv, 4);
  const done = await waitFor(async () => {
    const s = await getStatus(srv.base);
    return s.live && s.completed ? s : null;
  }, 'short4 completion after R4', 30000);
  assert.equal(done.completed.reason, 'round-limit');
  assert.equal(done.completed.afterRound, 4);
  assert.equal(done.live.round, 4);
  await sleep(600);
  const after = await getStatus(srv.base);
  assert.equal(after.live.round, 4, 'no R5 PREP was started');
  assert.equal(after.live.phase, 'SETTLE');
  assert.equal(after.completed.reason, 'round-limit');
  assert.notEqual(after.lastResult?.victory, true, 'no forged victory');
  assert.equal(after.seeds.find((x) => x.seed === SEED)?.played?.short4, true,
    'a completed short4 run is overlaid into played.short4 on the next status read');

  log('[7] RunJournal rows + stopped manifest');
  const file = after.outFile;
  assert.ok(file && fs.existsSync(file), `run journal ${file}`);
  const rows = readLines(file);
  const kinds = rows.map((r) => r.kind);
  assert.ok(kinds.includes('run') && kinds.includes('checkpoint') && kinds.includes('intent'));
  assert.ok(kinds.filter((k) => k === 'skip').length >= 1, 'skip rows recorded');
  assert.ok(kinds.includes('result') && kinds.includes('stop') && kinds.includes('run-end'));
  const intent = rows.find((r) => r.kind === 'intent' && r.t === 'g.levelUp' && r.accepted);
  assert.ok(intent, 'g.levelUp recorded as an accepted human intent');
  const cpRounds = rows.filter((r) => r.kind === 'checkpoint').map((r) => r.round);
  assert.ok([1, 2, 3, 4].every((r) => cpRounds.includes(r)), `checkpoints reached rounds: ${cpRounds.join(',')}`);
  const manifest = JSON.parse(fs.readFileSync(file.replace(/\.jsonl$/, '.manifest.json'), 'utf8'));
  assert.equal(manifest.schema, 'sp-ai/1');
  assert.equal(manifest.profile, 'short4');
  assert.equal(manifest.status, 'stopped');
  assert.equal(manifest.reason, 'round-limit');
  const last = rows.at(-1);
  assert.equal(last.kind, 'run-end');
  assert.equal(last.status, 'stopped');
  log(`    journal: ${path.basename(file)} rows=${rows.length} kinds=${[...new Set(kinds)].join(',')}`);

  log('[8] restart after completion allocates another run; clean shutdown');
  const again = await act(srv.base, 'restart', {});
  assert.equal(again.ok, true, `restart after stop: ${JSON.stringify(again).slice(0, 300)}`);
  assert.ok(again.runId > done.live.runId, 'new run id after completion');
  await waitPrep(srv, 1);
  await act(srv.base, 'shutdown', {});
  await sleep(100);
  log('SHORT4 SELFTEST OK', JSON.stringify({ ok: true, seed: SEED, firstRunId, skippedRunId: s1.live.runId, finalRunId: again.runId, levelBefore, completed: done.completed.reason, journal: path.basename(file) }));
}

main().catch(async (e) => {
  console.error('SHORT4 SELFTEST FAILED', e && e.stack || e);
  try { await act(child ? `http://127.0.0.1:0` : '', 'noop', {}); } catch { /* ignore */ }
  try { child?.kill(); } catch { /* ignore */ }
  process.exitCode = 1;
});
