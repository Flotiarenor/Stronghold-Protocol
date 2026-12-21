// tools/ai/rl/run-unit-score-ab.mjs — A/B runner for the unit-score buy integration.
//
// Why not `node tools/botbench.mjs --bot unit-score-v0`: botbench's --bot takes a REGISTERED strategy id
// (getBotStrategy(id)), and the integrated bot is a tools-side object; registering an id would mean editing
// server/**. This runner builds the same Match as botbench (coop, 1 bot seat, same version data via
// tools/versions/runtime.mjs, same `officialModeId`, VirtualScheduler + runMatch, no botbench timing
// wrappers) and plays every arm on the SAME seeds, including the legacy control arm.
//
// Usage:
//   node tools/ai/rl/run-unit-score-ab.mjs --version act3autochess@V3_1_1 --seed 1001 --seeds 100 \
//        --jobs 8 --arms legacy,all,chess,same-kind --out tools/ai/rl/out/unit-score-integration/ab.json
//   --arms      comma list: legacy (legacy + forced band) | all | chess | same-kind (unit-score rerank modes)
//   --band      forced pickBand for every arm (default band_bonus = 复奏, the human demos' band; 'none' = legacy picker)
//   --rerank    shortcut: --arms legacy,<rerank>
//   --seed/--seeds   first seed / number of seeds (seeds S..S+N-1), like botbench
//   --jobs      worker threads (whole matches per worker)
//   --out       write the per-match records (JSON) there
// Output: a markdown table per arm + paired (same-seed) comparisons against the legacy arm.

import { Worker, isMainThread, workerData, parentPort } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { toolVersion } from '../../versions/runtime.mjs';
import { DEFAULT_VERSION, officialModeId } from '../../../shared/versions.js';
import { Match } from '../../../server/match/Match.js';
import { defineBotStrategy } from '../../../server/match/botStrategyContract.js';
import { getBotStrategy } from '../../../server/match/botStrategies.js';
import { VirtualScheduler } from '../../../server/match/scheduler.js';
import { getData } from '../../../server/data.js';
import { runMatch, strategyMetrics } from '../../ai/run-match.mjs';

const argv = isMainThread ? process.argv.slice(2) : workerData.argv;
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const NOOP = { info() {}, debug() {}, warn() {}, error() {} };
const BAND = opt.band === 'none' ? null : String(opt.band || 'band_bonus');
const MODE = String(opt.config || 'coop1:ABYSS');
const ARMS = String(opt.arms || `legacy,${opt.rerank || 'all'}`).split(',').map((s) => s.trim()).filter(Boolean);

let DATA = null;
function data() {
  if (!DATA) DATA = getData({ log: NOOP });
  return DATA;
}

/** One match for one arm+seed. Records mirror botbench's result fields (without its timing instrumentation). */
async function runOne(arm, seed) {
  const d = data();
  const modeId = officialModeId(d.config, 'coop', 'ABYSS');
  if (!modeId) throw new RangeError(`no coop ABYSS mode in ${toolVersion}`);
  const sched = new VirtualScheduler();
  const seats = [{ seat: 0, playerId: 'ai_0', name: 'AI-1', isBot: true, connected: true }];
  let summary = null;
  const errors = [];
  const log = { ...NOOP, error: (...a) => errors.push(a.map(String).join(' ')) };
  // build the arm's strategy
  let strategy = null;
  let stats = null;
  if (arm === 'legacy') {
    const base = getBotStrategy('legacy');
    strategy = BAND ? defineBotStrategy({ id: 'legacy', base, pickBand: () => BAND }) : base;
  } else {
    // dynamic import keeps the legacy-only path free of the model file
    const { createUnitScoreBot } = await import('./bot-unit-score.mjs');
    const built = createUnitScoreBot({ id: `unit-score-${arm}`, band: BAND, rerank: arm });
    strategy = built.strategy;
    stats = built.stats;
  }
  const m = new Match({
    roomCode: 'AB-UNIT', mode: 'coop', difficulty: d.config.modes[modeId].difficulty, modeId,
    seats, seed, data: d, log, scheduler: sched,
    botStrategy: strategy, botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  const t0 = performance.now();
  m.start();
  const finished = await runMatch(m, () => summary != null, { maxSteps: 5e6 });
  const ms = performance.now() - t0;
  if (!summary && !m.errorCount) errors.push('match did not end');
  const rec = {
    arm, config: MODE, seed, version: toolVersion, botStrategy: m.bot.id, stageId: m.stageId, bossId: m.bossId,
    victory: !!(summary && summary.victory),
    roundsPassed: summary ? summary.roundsPassed : 0,
    hidden: !!(summary && summary.hiddenReached),
    bossRound: m.gd.bossRound,
    lpLeft: summary ? (m.teamLp != null ? m.teamLp : (m.order.filter((p) => p.alive).reduce((s, p) => s + Math.max(0, p.lpAtFinal ?? p.lp), 0))) : 0,
    band: m.order[0]?.bandId ?? null,
    errors: errors.length + m.errorCount,
    ms: Math.round(ms),
    finished,
    strategyMetrics: strategyMetrics(m, summary),
    stats: stats ? JSON.parse(JSON.stringify(stats)) : null,
  };
  m.dispose();
  return rec;
}

// ---- statistics ------------------------------------------------------------------------------------------------
const wilson = (k, n, z = 1.959963984540054) => {
  if (!n) return [NaN, NaN];
  const p = k / n, den = 1 + z * z / n;
  const c = (p + z * z / (2 * n)) / den;
  const h = z * Math.sqrt(p * (1 - p) / n + z * z / (4 * n * n)) / den;
  return [c - h, c + h];
};
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const binom2 = (n, k) => { let r = 1; for (let i = 1; i <= k; i++) r = r * (n - k + i) / i; return r; };
/** two-sided exact sign test p-value for b successes out of n (discordant pairs) */
const signP = (b, n) => {
  if (!n) return 1;
  let tail = 0;
  for (let k = 0; k <= n; k++) if (binom2(n, k) <= binom2(n, b)) tail += binom2(n, k);
  return Math.min(1, tail / 2 ** n);
};

function report(records) {
  const arms = [...new Set(records.map((r) => r.arm))];
  const byArm = new Map(arms.map((a) => [a, records.filter((r) => r.arm === a)]));
  console.log(`\nversion ${toolVersion} · ${MODE} · band ${BAND || '(legacy picker)'} · ${arms.length} arms · ` +
    `${records.length} matches · Node ${process.version}`);
  console.log('\n| arm | n | wins | win % (95% Wilson) | mean rounds | mean LP | reached boss | hidden | errors | mean ms |');
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  const sums = {};
  for (const a of arms) {
    const rs = byArm.get(a);
    const w = rs.filter((r) => r.victory).length;
    const [lo, hi] = wilson(w, rs.length);
    sums[a] = {
      n: rs.length, wins: w, winPct: 100 * w / rs.length, ci95: [100 * lo, 100 * hi],
      rounds: mean(rs.map((r) => r.roundsPassed)), lp: mean(rs.map((r) => r.lpLeft)),
      reachedBoss: rs.filter((r) => r.roundsPassed >= r.bossRound - 1).length,
      hidden: rs.filter((r) => r.hidden).length,
      errors: rs.reduce((s, r) => s + r.errors, 0), ms: mean(rs.map((r) => r.ms)),
    };
    const s = sums[a];
    console.log(`| ${a} | ${s.n} | ${s.wins} | ${s.winPct.toFixed(1)} % (${s.ci95[0].toFixed(1)}–${s.ci95[1].toFixed(1)}) | ` +
      `${s.rounds.toFixed(2)} | ${s.lp.toFixed(2)} | ${s.reachedBoss} | ${s.hidden} | ${s.errors} | ${s.ms.toFixed(0)} |`);
  }
  // paired vs legacy (same seed)
  const base = byArm.get('legacy');
  if (base) {
    console.log('\n| arm | paired seeds | both win | both lose | arm only | legacy only | discordant | sign-test p | Δ wins (arm−legacy) |');
    console.log('|---|---|---|---|---|---|---|---|---|');
    for (const a of arms) {
      if (a === 'legacy') continue;
      const rs = byArm.get(a);
      const rsBySeed = new Map(rs.map((r) => [r.seed, r]));
      let bothW = 0, bothL = 0, aOnly = 0, lOnly = 0, n = 0;
      for (const b of base) {
        const r = rsBySeed.get(b.seed);
        if (!r) continue;
        n++;
        if (b.victory && r.victory) bothW++;
        else if (!b.victory && !r.victory) bothL++;
        else if (r.victory) aOnly++;
        else lOnly++;
      }
      console.log(`| ${a} | ${n} | ${bothW} | ${bothL} | ${aOnly} | ${lOnly} | ${aOnly + lOnly} | ${signP(aOnly, aOnly + lOnly).toFixed(3)} | ${aOnly - lOnly} |`);
    }
  }
  // buy-decision stats of the unit-score arms
  const scored = arms.filter((a) => a !== 'legacy');
  if (scored.length) {
    console.log('\n| arm | buy calls / match | reranked (≥2 cand.) | changed (model ≠ legacy) | bought | fallback | same | single cand. | changed % of calls | max abs z | decisions with |z| > 8.93 | errors |');
    console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const a of scored) {
      const rs = byArm.get(a);
      const st = rs.map((r) => r.stats || {});
      const sum = (k) => st.reduce((s, x) => s + (x[k] || 0), 0);
      const calls = sum('buyCalls'), ch = sum('changed'), cand = sum('candidates');
      const maxZ = st.reduce((m, x) => Math.max(m, x.maxAbsZ || 0), 0);
      console.log(`| ${a} | ${sum('buyCalls') / rs.length} | ${sum('candidates') / rs.length} | ${ch / rs.length} | ${sum('bought') / rs.length} | ` +
        `${sum('fallback') / rs.length} | ${sum('same') / rs.length} | ${sum('single') / rs.length} | ${calls ? (100 * ch / calls).toFixed(1) : 0} % | ` +
        `${maxZ.toFixed(1)} | ${sum('ood')} | ${sum('errors')} |`);
    }
    const ex = scored.flatMap((a) => (byArm.get(a)[0]?.stats?.examples || []).map((e) => ({ arm: a, seed: byArm.get(a)[0].seed, ...e })));
    if (ex.length) {
      console.log('\nexamples (first per arm, seed of that match):');
      for (const e of ex.slice(0, 6)) console.log(`  ${e.arm} seed ${e.seed} R${e.round} funds ${e.funds}: legacy slot ${e.legacySlot} ${e.legacyId}(${e.legacyKind}) → model slot ${e.pick} ${e.pickId}(${e.pickKind}) gap ${e.gap}; eligible ${e.eligible.join(' ')}`);
    }
  }
  return sums;
}

// ---- main / worker ----------------------------------------------------------------------------------------------
if (!isMainThread) {
  for (const { index, arm, seed } of workerData.tasks) parentPort.postMessage({ index, rec: await runOne(arm, seed) });
} else if (!argv.includes('--worker')) {
  const seed0 = Number(opt.seed) || 1001;
  const nSeeds = Math.max(1, Number(opt.seeds) || 20);
  const jobs = Math.max(1, Math.min(16, Number(opt.jobs) || 1));
  const tasks = [];
  for (const arm of ARMS) for (let i = 0; i < nSeeds; i++) tasks.push({ index: tasks.length, arm, seed: seed0 + i });
  const t0 = performance.now();
  const records = new Array(tasks.length);
  if (jobs === 1) {
    for (const task of tasks) {
      records[task.index] = await runOne(task.arm, task.seed);
      process.stderr.write(`[${task.index + 1}/${tasks.length}] ${task.arm} seed ${task.seed}: ${records[task.index].victory ? 'WIN' : 'loss'} ` +
        `${records[task.index].roundsPassed} rounds · ${records[task.index].ms} ms\n`);
    }
  } else {
    await Promise.all(Array.from({ length: jobs }, (_, j) => new Promise((resolveP, reject) => {
      const share = tasks.filter((task) => task.index % jobs === j);
      const w = new Worker(new URL(import.meta.url), { workerData: { argv, tasks: share } });
      w.on('message', (msg) => { records[msg.index] = msg.rec; });
      w.on('error', reject);
      w.on('exit', resolveP);
    })));
  }
  if (records.some((r) => !r)) throw new Error('run-unit-score-ab: a worker returned no record');
  const wall = (performance.now() - t0) / 1000;
  console.log(`\nwall ${wall.toFixed(1)} s (${jobs} worker${jobs > 1 ? 's' : ''})`);
  const sums = report(records);
  if (opt.out) {
    const out = resolve(process.cwd(), String(opt.out));
    writeFileSync(out, JSON.stringify({ version: toolVersion, config: MODE, band: BAND, seed0, seeds: nSeeds,
      arms: ARMS, wall, generatedAt: new Date().toISOString(), summary: sums, records: records.filter(Boolean) }));
    console.log(`records → ${out}`);
  }
}
