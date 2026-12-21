// tools/ai/rl/rl-layout-profile-truncate.mjs — how many ticks of a random-edit rollout come after the edit has already
// lost on leaks? (the "截断" lever for the RL env; reads live leaks through server/sim/spec.js battleProgress, read-only)
//
// For each representative state: the human layout's counted leaks = baseline. For N uniform random edit tokens (the
// policy's initial distribution: ROT / MOVE / SWAP / BENCH / SUB / DEPLOY from the human layout) the battle is stepped
// while recording the tick at which live leaks first exceed the baseline. A leak-first early stop could end the rollout
// there; `savedTicks = fullTicks - stopTick`.
//
// Usage: node tools/ai/rl/rl-layout-profile-truncate.mjs [--n 10] [--reps 1]
// Output: out/rl-layout/profile-truncate.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { initEngine, readRecord, buildOpts, makeStateEnv, buildBoard, DIRS } from './rl-layout-env.mjs';
import { battleProgress } from '../../../server/sim/spec.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out', 'rl-layout');
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const N = Number(opt.n) || 10;
const SELECTED = [[1011, 2], [1011, 6], [1011, 10], [1011, 13], [1037, 10], [1036, 12], [1080, 13]];
const E = await initEngine();
let seedRng = 123456789;
const rnd = () => { seedRng = (Math.imul(seedRng, 1664525) + 1013904223) >>> 0; return seedRng / 4294967296; };
const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN; };

function enumerateEdits(env, layout) {
  const toks = [];
  const fielded = [...layout.keys()];
  const bench = env.pieces.filter((p) => !layout.has(p.uid)).map((p) => p.uid);
  const pc = (uid) => env.pieces.find((p) => p.uid === uid);
  const occ = new Set(); for (const l of layout.values()) occ.add(`${l.row},${l.col}`);
  const room = layout.size < env.cap;
  for (const uid of fielded) { const l = layout.get(uid); for (const d of DIRS) if (d !== l.dir) toks.push({ type: 'rot', uid, dir: d }); }
  for (const uid of fielded) { const l = layout.get(uid); for (const [r, c] of pc(uid).tiles) { if ((r === l.row && c === l.col) || occ.has(`${r},${c}`)) continue; for (const d of DIRS) toks.push({ type: 'move', uid, row: r, col: c, dir: d }); } }
  for (let i = 0; i < fielded.length; i++) for (let j = i + 1; j < fielded.length; j++) {
    const a = fielded[i], b = fielded[j], la = layout.get(a), lb = layout.get(b);
    if (!pc(a).tiles.some(([r, c]) => r === lb.row && c === lb.col)) continue;
    if (!pc(b).tiles.some(([r, c]) => r === la.row && c === la.col)) continue;
    toks.push({ type: 'swap', a, b });
  }
  for (const uid of fielded) toks.push({ type: 'bench', uid });
  for (const inUid of bench) {
    for (const outUid of fielded) { const t = layout.get(outUid); if (!pc(inUid).tiles.some(([r, c]) => r === t.row && c === t.col)) continue; for (const d of DIRS) toks.push({ type: 'sub', inUid, outUid, dir: d }); }
    if (room) for (const [r, c] of pc(inUid).tiles) { if (occ.has(`${r},${c}`)) continue; for (const d of DIRS) toks.push({ type: 'deploy', uid: inUid, row: r, col: c, dir: d }); }
  }
  return toks;
}
function applyEdit(layout, t) {
  const out = new Map([...layout].map(([k, v]) => [k, { ...v }]));
  if (t.type === 'rot') out.get(t.uid).dir = t.dir;
  else if (t.type === 'move') out.set(t.uid, { row: t.row, col: t.col, dir: t.dir });
  else if (t.type === 'swap') { const a = out.get(t.a), b = out.get(t.b); out.set(t.a, { row: b.row, col: b.col, dir: a.dir }); out.set(t.b, { row: a.row, col: a.col, dir: b.dir }); }
  else if (t.type === 'bench') out.delete(t.uid);
  else if (t.type === 'sub') { const o = out.get(t.outUid); out.delete(t.outUid); out.set(t.inUid, { row: o.row, col: o.col, dir: t.dir }); }
  else if (t.type === 'deploy') out.set(t.uid, { row: t.row, col: t.col, dir: t.dir });
  return out;
}
const toPlacements = (layout) => [...layout].map(([uid, l]) => ({ uid, row: l.row, col: l.col, dir: l.dir }));

function run(env, placements, baselineLeaks) {
  const board = buildBoard(env, placements);
  const opts = env.m._normalOpts(env.ps, { preview: true, board });
  const battle = env.m.newBattle(opts, { preview: true });
  const cap = Math.ceil(((Number(env.m.wave && env.m.wave.timeLimit) || 60) + 5) * 30);
  let steps = 0, stopTick = null, leakedAtStop = null;
  while (!battle.finished && steps < cap) {
    battle.step(); steps++;
    if (stopTick === null) {
      const p = battleProgress(battle);
      if (p.leaks > baselineLeaks) { stopTick = steps; leakedAtStop = p.leaks; }
    }
  }
  const full = steps;
  const r = battle.result(); const pp = r.perPlayer[env.pid];
  const gains = pp.layerGains || {};
  return {
    steps: full, ticks: battle.tickCount, stopTick, savedTicks: stopTick !== null ? full - stopTick : 0,
    finalLeaks: (pp.leaked || []).filter((l) => l.counted !== false).length,
    layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0),
    damage: pp.damageDealt || 0, reason: battle.reason, finished: battle.finished,
  };
}

const out = { schema: 'sp-rl-layout-profile-truncate/1', n: N, states: [] };
const all = { savedFrac: [], savedAmongWorse: [] };
for (const [seed, round] of SELECTED) {
  const rec = readRecord(seed); const ctx = buildOpts(seed, rec, E);
  const { env } = makeStateEnv(seed, round, rec, ctx, E);
  const base = new Map(env.human.placements.map((p) => [p.uid, { row: p.row, col: p.col, dir: p.dir }]));
  const h = run(env, env.human.placements, 1e9);
  const toks = enumerateEdits(env, base);
  const rows = [];
  for (let k = 0; k < N; k++) {
    const t = toks[Math.floor(rnd() * toks.length)];
    const lay = applyEdit(base, t);
    const r = run(env, toPlacements(lay), h.finalLeaks);
    // "worse than human" on the prototype reward: leaks dominate, then gain/damage
    const rh = -h.finalLeaks + 0.02 * h.layerGainSum + 1e-6 * h.damage;
    const rr = -r.finalLeaks + 0.02 * r.layerGainSum + 1e-6 * r.damage;
    r.type = t.type; r.worseThanHuman = rr < rh - 1e-9; r.reward = rr; r.humanReward = rh;
    rows.push(r);
    all.savedFrac.push(r.savedTicks / Math.max(1, r.steps));
    if (r.stopTick !== null) all.savedAmongWorse.push(r.savedTicks / Math.max(1, r.steps));
  }
  const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
  const s = { seed, round, humanTicks: h.ticks, humanLeaks: h.finalLeaks, nEdits: rows.length, nTokens: toks.length,
    nEditsThatExceedHumanLeaks: rows.filter((r) => r.stopTick !== null).length,
    nEditsWorseOnReward: rows.filter((r) => r.worseThanHuman).length,
    meanTicksFull: mean(rows.map((r) => r.ticks)), meanSavedTicks: mean(rows.map((r) => r.savedTicks)),
    meanSavedFrac: mean(rows.map((r) => r.savedTicks / Math.max(1, r.steps))),
    medianSavedFracAmongTruncatable: median(rows.filter((r) => r.stopTick !== null).map((r) => r.savedTicks / Math.max(1, r.steps))),
    rows };
  out.states.push(s);
  console.log(`${seed} R${round}: human ticks ${h.ticks} leaks ${h.finalLeaks} | edits ${rows.length} | exceed human leaks ${s.nEditsThatExceedHumanLeaks} · worse on reward ${s.nEditsWorseOnReward} | mean ticks ${s.meanTicksFull.toFixed(0)} -> saved ${s.meanSavedTicks.toFixed(0)} (${(100 * s.meanSavedFrac).toFixed(1)}%)`);
  env.m.dispose(); env.sched.dispose();
}
const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
out.total = { edits: all.savedFrac.length, meanSavedFracIfTruncatingAtExceedHumanLeaks: mean(all.savedFrac),
  meanSavedFracAmongTruncatable: all.savedAmongWorse.length ? mean(all.savedAmongWorse) : 0, nTruncatable: all.savedAmongWorse.length };
console.log('TOTAL', JSON.stringify(out.total));
fs.writeFileSync(path.join(OUT, 'profile-truncate.json'), JSON.stringify(out, null, 1));
console.log('wrote profile-truncate.json');
