// tools/ai/rl/rl-layout-stepbench.mjs — same-process A/B benchmark of Battle.step() implementations.
//
// Alternates the current step() (server/sim/battle/lifecycle.js) with the pre-optimization step() kept in
// out/rl-layout/step-orig.mjs (assigned to Battle.prototype.step at run time — the engine files are not modified), so
// both see the same CPU conditions. Scenarios: the two fixed benchmark fields of test/sim/perf.test.js and three real
// RL-layout preview battles (seed 1011 R10, 1037 R10, 1080 R13, human layout).
//
// Usage: node tools/ai/rl/rl-layout-stepbench.mjs [--rounds 7]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Battle } from '../../../server/sim/Battle.js';
import { getDefaultSource, spawnsFromTemplate } from '../../../server/sim/simdata.js';
import { origStep } from './out/rl-layout/step-orig.mjs';
import { initEngine, readRecord, buildOpts, makeStateEnv, buildBoard } from './rl-layout-env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const ROUNDS = Number(opt.rounds) || 7;
const NEW_STEP = Battle.prototype.step;
const ds = getDefaultSource();
const quiet = { error() {}, warn() {} };
const LINEUP = [
  ['chess_char_1_02_a', 9, 7], ['chess_char_2_09_a', 9, 4], ['chess_char_4_09_a', 12, 5], ['chess_char_3_08_a', 12, 7],
  ['chess_char_1_01_a', 10, 4], ['chess_char_1_03_a', 11, 4], ['chess_char_2_02_a', 12, 4], ['chess_char_2_14_a', 10, 5],
  ['chess_char_5_12_a', 11, 5], ['chess_char_6_13_a', 9, 8],
];
function fixedBattle(spawns, routes, timeLimit, seed) {
  return new Battle({
    seed, kind: 'normal', stageId: 'act2autochess_m01', routes, spawns, timeLimit, logger: quiet, quiet: true,
    players: [{ playerId: 'p', units: LINEUP.map(([chessId, row, col], i) => ({ uid: i + 1, kind: 'chess', chessId, row, col, abs: true })) }],
  });
}
async function buildScenarios() {
  const out = [];
  const tpl = ds.getWave('act1autochess_h05');
  {
    const { routes, spawns, maxPlayTime } = spawnsFromTemplate(tpl, { mods: { hpMul: 3 } });
    out.push({ name: 'perf-h05-wave', make: (i) => fixedBattle(spawns, routes, maxPlayTime, i + 1), n: 3 });
  }
  {
    const { routes } = spawnsFromTemplate(tpl);
    const keys = ['enemy_1422_lrsldr', 'enemy_1427_lrnazg', 'enemy_1005_yokai', 'enemy_1042_frostd', 'enemy_1425_lrcmra', 'enemy_1040_bombd'];
    const spawns = [];
    for (let i = 0; i < 70; i++) spawns.push({ time: (i % 10) * 0.2, enemyKey: keys[i % keys.length], routeIndex: i % routes.length, mods: { hpMul: 10 } });
    out.push({ name: 'perf-70-alive', make: (i) => { const b = fixedBattle(spawns, routes, 60, i + 1); b._dbgTimeCap = 40; return b; }, n: 3 });
  }
  {
    const E = await initEngine();
    const recCache = new Map();
    for (const [seed, round] of [[1011, 10], [1037, 10], [1080, 13]]) {
      if (!recCache.has(seed)) { const rec = readRecord(seed); recCache.set(seed, { rec, ctx: buildOpts(seed, rec, E) }); }
      const { rec, ctx } = recCache.get(seed);
      const { env } = makeStateEnv(seed, round, rec, ctx, E);
      const human = env.human.placements;
      out.push({
        name: `rl-${seed}-R${round}`, n: 3,
        make: () => {
          const board = buildBoard(env, human);
          const opts = env.m._normalOpts(env.ps, { preview: true, board });
          return env.m.newBattle(opts, { preview: true });
        },
      });
      // keep env alive for the whole run (battle factories close over it)
      out._envs = out._envs || [];
      out._envs.push(env);
    }
  }
  return out;
}
const scenarios = await buildScenarios();

function stepBattle(stepFn, b) {
  Battle.prototype.step = stepFn;
  const cap = 100000;
  const t0 = performance.now();
  let steps = 0;
  while (!b.finished && steps < cap && (!b._dbgTimeCap || b.time < b._dbgTimeCap)) { b.step(); steps++; }
  if (!b.finished) b.forceEnd('timeout');
  return { ms: performance.now() - t0, steps };
}

const report = [];
for (const sc of scenarios) {
  // warm-up both implementations
  for (const fn of [NEW_STEP, origStep, NEW_STEP, origStep]) { const b = sc.make(0); stepBattle(fn, b); }
  const roundsNew = [], roundsOrig = [];
  for (let r = 0; r < ROUNDS; r++) {
    const order = r % 2 === 0 ? [['new', NEW_STEP], ['orig', origStep]] : [['orig', origStep], ['new', NEW_STEP]];
    for (const [tag, fn] of order) {
      let ms = 0, steps = 0;
      for (let k = 0; k < sc.n; k++) { const b = sc.make(k); const r2 = stepBattle(fn, b); ms += r2.ms; steps += r2.steps; }
      (tag === 'new' ? roundsNew : roundsOrig).push({ msPerStep: ms / steps, ms, steps });
    }
  }
  const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };
  const mn = med(roundsNew.map((x) => x.msPerStep)), mo = med(roundsOrig.map((x) => x.msPerStep));
  const row = { name: sc.name, stepsPerRound: roundsNew[0].steps, newUsPerStep: mn * 1000, origUsPerStep: mo * 1000,
    ratioOrigOverNew: mo / mn, gainPct: 100 * (1 - mn / mo),
    newRounds: roundsNew.map((x) => +(x.msPerStep * 1000).toFixed(2)), origRounds: roundsOrig.map((x) => +(x.msPerStep * 1000).toFixed(2)) };
  report.push(row);
  console.log(`${sc.name.padEnd(16)} steps/round ${String(row.stepsPerRound).padStart(5)} · new ${row.newUsPerStep.toFixed(2)} µs/step · orig ${row.origUsPerStep.toFixed(2)} µs/step · orig/new ${row.ratioOrigOverNew.toFixed(3)} · gain ${row.gainPct.toFixed(1)}%`);
}
const totalNew = report.reduce((s, r) => s + r.newUsPerStep * r.stepsPerRound, 0);
const totalOrig = report.reduce((s, r) => s + r.origUsPerStep * r.stepsPerRound, 0);
console.log(`weighted: new ${(totalNew / 1000).toFixed(1)} ms vs orig ${(totalOrig / 1000).toFixed(1)} ms per round · gain ${(100 * (1 - totalNew / totalOrig)).toFixed(1)}%`);
const outFile = path.join(HERE, 'out', 'rl-layout', `profile-stepbench-${typeof opt.tag === 'string' ? opt.tag : 'current'}.json`);
fs.writeFileSync(outFile, JSON.stringify({ generatedAt: new Date().toISOString(), rounds: ROUNDS, report, weightedGainPct: 100 * (1 - totalNew / totalOrig) }, null, 1));
console.log(`wrote ${outFile}`);
for (const e of scenarios._envs || []) { try { e.m.dispose(); e.sched.dispose(); } catch { /* ignore */ } }
