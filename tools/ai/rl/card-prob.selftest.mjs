// tools/ai/rl/card-prob.selftest.mjs — protocol-level check of the recorder's AI pick probability.
//
//   node tools/ai/rl/card-prob.selftest.mjs [--seed 1080]
//
// 1. Pure softmax / candidate filter (tools/ai/rl/card-prob.mjs).
// 2. Spawns browser-recorder.mjs (seed, test room), plays the same minimal ws flow as browser-recorder.selftest.mjs
//    to round 1 PREP, then:
//      - m.public.recorder === true (the client-side gate),
//      - GET /__rec/cardprob returns the eligible affordable chess slots, probs sum to 1, argmax = max score,
//      - after a g.buy intent is recorded, recompute the probabilities from that intent's recorded obs/state
//        with scoreObservation (the parity path of unit-score-v0.mjs) and compare them with the endpoint's.
// No browser is opened: the ws client also runs the battle sim, like the recorder selftest.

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
import { softmax, pickCandidates } from './card-prob.mjs';
import { loadUnitScoreModel, scoreObservation } from './unit-score-v0.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.join(HERE, 'out', 'card-prob-selftest');
const CLI = path.join(HERE, 'browser-recorder.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const SEED = (argv.includes('--seed') ? Number(argv[argv.indexOf('--seed') + 1]) : 1080) >>> 0;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const VERSION_DATA = getVersionData(VERSION, { log: quietLog });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);
const TABLES = { chess: JSON.parse(fs.readFileSync(path.join(ROOT, 'data/versions/act3autochess-v3_1_1/chess.json'), 'utf8')),
  items: JSON.parse(fs.readFileSync(path.join(ROOT, 'data/versions/act3autochess-v3_1_1/items.json'), 'utf8')) };

/** The pure part: softmax normalisation, max-shift stability and the arm filter. */
function checkPure() {
  const p = softmax([1, 2, 3]);
  assert.ok(Math.abs(p.reduce((a, b) => a + b, 0) - 1) < 1e-12);
  assert.ok(p[2] > p[1] && p[1] > p[0]);
  const big = softmax([1000, 1001]);
  assert.ok(Math.abs(big.reduce((a, b) => a + b, 0) - 1) < 1e-12, 'max-shift keeps large logits finite');
  assert.deepEqual(softmax([]), []);
  assert.equal(softmax([2, 2])[0], 0.5, 'ties split evenly');
  const cands = [{ slot: 0, kind: 'chess' }, { slot: 1, kind: 'item' }, { slot: 2, kind: 'chess' }];
  assert.deepEqual(pickCandidates(cands, 'chess').map((c) => c.slot), [0, 2]);
  assert.deepEqual(pickCandidates(cands, 'all').map((c) => c.slot), [0, 1, 2]);
  console.log('[pure] softmax sum=1, tie=0.5, chess arm drops item slots');
}

async function ok(c, msg, label) {
  const r = await c.request(msg);
  if (r.t !== 'ok') throw new Error(`${label || msg.t} refused: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
async function waitFor(fn, what, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(30);
  }
}

const child = spawn(process.execPath, [CLI, '--seed', String(SEED), '--port', '0', '--host', '127.0.0.1', '--out', OUT], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
let stdout = '';
let stderr = '';
child.stdout.on('data', (d) => { stdout += d.toString(); });
child.stderr.on('data', (d) => { stderr += d.toString(); });
let closed = false;
async function shutdown() {
  if (closed) return;
  closed = true;
  try { await fetch(base + '/__rec/shutdown', { method: 'POST' }); } catch { /* ignore */ }
  for (let i = 0; i < 100 && child.exitCode == null; i++) await sleep(50);
  if (child.exitCode == null) { try { child.kill(); } catch { /* ignore */ } }
}
process.on('exit', () => { try { child.kill(); } catch { /* ignore */ } });

let base = '';
let c = null;
try {
  checkPure();
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  let port = null;
  const t0 = Date.now();
  while (!port) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
    if (m) port = Number(m[1]);
    if (child.exitCode != null) throw new Error(`launcher exited early (code ${child.exitCode})\n${stdout}\n${stderr}`);
    if (Date.now() - t0 > 30000) throw new Error(`launcher did not print its URL\n${stdout}\n${stderr}`);
    await sleep(50);
  }
  base = `http://127.0.0.1:${port}`;
  await waitFor(async () => { const r = await fetch(base + '/__rec/status'); return r.ok ? await r.json() : null; }, 'launcher status');
  console.log(`[launcher] port ${port}, seed ${SEED}`);

  c = await TestClient.connect(`ws://127.0.0.1:${port}/ws`);
  c.id = (await c.hello('CardProb')).playerId;
  c.sim = attachWsSimClient(c, { ds: DS, pace: 'instant', speed: 40, withCs: true });
  await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION }, 'room.create');
  const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
  await ok(c, { t: 'room.contentReady', cs: rs.content && rs.content.cs, ok: true }, 'room.contentReady');
  await waitFor(() => { const s = latest(c, 'room.state'); return s && s.seats && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
  await ok(c, { t: 'room.start' }, 'room.start');
  const pub0 = await waitFor(() => { const p = latest(c, 'm.public'); return p && p.phase === 'INFO_CHECK' ? p : null; }, 'INFO_CHECK');
  await ok(c, { t: 'g.infoReady', setupRevision: pub0.setupRevision ?? 0 }, 'g.infoReady');
  await waitFor(() => { const p = latest(c, 'm.public'); return p && p.phase === 'BAND_DRAFT' ? p : null; }, 'BAND_DRAFT');
  await ok(c, { t: 'g.band', bandId: 'band_bonus' }, 'g.band');
  const custom = await waitFor(() => { const p = latest(c, 'm.public'); return p && (p.phase === 'CUSTOM_CHECK' || (p.round === 1 && p.phase === 'PREP')) ? p : null; }, 'CUSTOM_CHECK/PREP');
  if (custom.phase === 'CUSTOM_CHECK') await ok(c, { t: 'g.diyBring', slots: [] }, 'g.diyBring');
  await waitFor(() => { const p = latest(c, 'm.public'); return p && p.round === 1 && p.phase === 'PREP' ? p : null; }, 'round 1 PREP');
  const priv = await waitFor(() => { const p = latest(c, 'm.private'); return p && p.bandId === 'band_bonus' ? p : null; }, 'private');
  const pubNow = latest(c, 'm.public');
  assert.equal(pubNow.recorder, true, 'm.public.recorder marks the recorder game for the client gate');
  console.log(`[public] recorder=${pubNow.recorder}, round=${pubNow.round}, phase=${pubNow.phase}, funds=${priv.funds}`);

  const prob = await (await fetch(base + '/__rec/cardprob')).json();
  assert.equal(prob.ok, true, `cardprob ok: ${JSON.stringify(prob).slice(0, 300)}`);
  assert.equal(prob.schema, 'sp-card-prob/1');
  assert.equal(prob.phase, 'PREP');
  assert.ok(Array.isArray(prob.slots) && prob.slots.length > 0, 'some eligible slot');
  const slots = prob.slots;
  for (const s of slots) {
    assert.equal(s.kind, 'chess', 'default arm ranks operator slots only');
    assert.ok(s.price <= priv.funds, 'only affordable slots');
    const p = priv.shop.slots[s.slot];
    assert.ok(p && p.id === s.id && !p.sold, 'slot -> card id matches the private shop row');
  }
  const sum = slots.reduce((a, s) => a + s.prob, 0);
  assert.ok(Math.abs(sum - 1) < 1e-9, `probabilities sum to 1 (got ${sum})`);
  let best = slots[0];
  for (const s of slots) if (s.score > best.score) best = s;
  const maxProb = slots.reduce((a, s) => (s.prob > a.prob ? s : a), slots[0]);
  assert.equal(maxProb.slot, best.slot, 'softmax argmax = score argmax');
  console.log(`[cardprob] funds=${prob.funds} model=${prob.model} temp=${prob.temperature} arm=${prob.arm}`);
  for (const s of slots) console.log(`  slot ${s.slot} ${s.id} price=${s.price} score=${s.score} prob=${(s.prob * 100).toFixed(2)}%`);
  console.log(`[cardprob] sum=${sum.toFixed(9)} argmax=${best.slot}`);

  // Same state, via the recorder's own recorded obs: the first g.buy intent's pre-state is still this PREP shop.
  const buy = await c.request({ t: 'g.buy', slot: best.slot });
  console.log(`[buy] g.buy slot ${best.slot} -> ${buy.t}${buy.t === 'ok' ? '' : ' ' + JSON.stringify(buy).slice(0, 120)}`);
  const file = path.join(OUT, 'attempts', 'attempt-001.jsonl');
  const row = await waitFor(() => {
    if (!fs.existsSync(file)) return null;
    const rows = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
    return rows.find((r) => r && r.kind === 'intent' && r.t === 'g.buy' && r.round === 1);
  }, 'recorded g.buy intent');
  assert.ok(row.obs && Array.isArray(row.obs.entities), 'intent row carries obs');
  const model = loadUnitScoreModel();
  const psLike = {
    priceOf: (slot) => slot.__price,
    shop: { slots: row.state.shop.slots.map((s) => (s ? { ...s, __price: s.price } : null)) },
  };
  const scored = scoreObservation({ entities: row.obs.entities, globals: Float64Array.from(row.obs.globals) }, psLike, { chess: TABLES.chess, items: TABLES.items }, model, { tables: TABLES });
  const fundsFromObs = Number(row.obs.globals[8]) * 12;
  // obs.globals[8] is a 1/12-scaled float: 4 funds come back as 3.999996 from the recorded obs.
  assert.ok(Math.abs(fundsFromObs - prob.funds) < 1e-3, `obs funds ${fundsFromObs} vs endpoint ${prob.funds}`);
  const eligible = scored.filter((s) => s.kind === 'chess' && s.price <= row.state.funds);
  const probs = softmax(eligible.map((s) => s.score));
  assert.equal(eligible.length, slots.length, 'same eligible candidate count');
  let maxDiff = 0;
  for (let i = 0; i < eligible.length; i++) {
    const got = slots.find((s) => s.slot === eligible[i].slot);
    assert.ok(got, `endpoint has slot ${eligible[i].slot}`);
    assert.equal(got.id, eligible[i].id);
    const d = Math.abs(got.prob - probs[i]);
    if (d > maxDiff) maxDiff = d;
    assert.ok(d < 1e-9, `slot ${got.slot} prob differs from recorded-obs recompute: ${got.prob} vs ${probs[i]}`);
  }
  console.log(`[recompute] recorded-obs softmax matches endpoint on ${eligible.length} slots (max diff ${maxDiff.toExponential(2)})`);
  console.log('CARD-PROB SELFTEST OK');
} catch (e) {
  console.error('CARD-PROB SELFTEST FAILED:', (e && e.stack) || e);
  process.exitCode = 1;
} finally {
  try { await shutdown(); } catch { /* ignore */ }
  try { c?.close?.(); } catch { /* ignore */ }
}
