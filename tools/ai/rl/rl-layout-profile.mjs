// tools/ai/rl/rl-layout-profile.mjs — where does a single preview Battle rollout spend its CPU time?
//
// Two independent measurements (nothing under server/** is touched):
//  1) phases  — wall-clock breakdown of one rollout (same calls as rl-layout-env.mjs rollout()):
//       buildBoard → previewOpts (m._normalOpts preview: previewPlayer clone / computeBonds / battleInput /
//       onBattleStart preview dispatch) → newBattle (Battle constructor: Grid, players, queueSpawn, installContent,
//       _setupUnit) → first step (contains start() initial deployment) → remaining step() calls → forceEnd (timeout
//       only) → result()/metric extraction.  GC pauses inside each rollout window come from a PerformanceObserver.
//  2) hotspots — CPU samples (Node inspector Profiler, default 100 µs interval) of three windows:
//       construct = buildBoard + previewOpts + newBattle
//       step      = the step() loop only (battles constructed outside the profiled window)
//       full      = the whole rollout (construct + step + result)
//     Self time is accumulated per (function, url, line), then grouped into systems by source file.
//
// Usage:
//   node tools/ai/rl/rl-layout-profile.mjs --mode phases-selected --reps 7
//   node tools/ai/rl/rl-layout-profile.mjs --mode phases-all --reps 3
//   node tools/ai/rl/rl-layout-profile.mjs --mode hotspots --segment step --reps 4
//   node tools/ai/rl/rl-layout-profile.mjs --mode hotspots --segment construct --reps 4
//   node tools/ai/rl/rl-layout-profile.mjs --mode hotspots --segment full --reps 4
// Outputs: out/rl-layout/profile-phases-selected.json, profile-phases-all.json,
//          profile-hotspots-<segment>.json, profile-raw-<segment>.cpuprofile

import fs from 'node:fs';
import path from 'node:path';
import inspector from 'node:inspector';
import { fileURLToPath } from 'node:url';
import { performance, PerformanceObserver } from 'node:perf_hooks';
import { initEngine, readRecord, buildOpts, makeStateEnv, buildBoard, DIRS } from './rl-layout-env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out', 'rl-layout');
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const MODE = String(opt.mode || 'phases-selected');
const REPS = Number(opt.reps) || 7;
const ARMS = String(opt.arms || 'human,legacy').split(',').filter(Boolean);
const INTERVAL_US = Number(opt.interval) || 100;
const CHUNK = Number(opt.chunk) || 6;
const VERBOSE = opt.verbose === true;

// representative states: R2 / R6 / R10 / R13 of seed 1011 plus other seeds / rounds with visibly different fight lengths
const SELECTED = [
  [1011, 2], [1011, 6], [1011, 10], [1011, 13],
  [1037, 10], [1036, 12], [1080, 13],
];

const E = await initEngine();
const ref = JSON.parse(fs.readFileSync(path.join(HERE, 'out', 'human-vs-legacy-layout', 'result-8x12.json'), 'utf8'));
const refBy = new Map(ref.states.map((s) => [`${s.seed}:${s.round}`, s]));
const statesMeta = JSON.parse(fs.readFileSync(path.join(OUT, 'states.json'), 'utf8')).states;

const recCache = new Map();
function ctxOf(seed) {
  if (!recCache.has(seed)) {
    const rec = readRecord(seed);
    recCache.set(seed, { rec, ctx: buildOpts(seed, rec, E) });
  }
  return recCache.get(seed);
}

const median = (a) => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[Math.floor((s.length - 1) / 2)] : NaN; };
const mean = (a) => a.reduce((x, y) => x + y, 0) / Math.max(1, a.length);
const r1 = (x) => Math.round(x * 10) / 10;
const r3 = (x) => Math.round(x * 1000) / 1000;

function placementsOfStateMeta(meta, arm) {
  if (arm === 'human') return meta.human.map((p) => ({ uid: p.uid, row: p.row, col: p.col, dir: p.dir }));
  const s = refBy.get(`${meta.seed}:${meta.round}`);
  if (!s || !s.legacy || !s.legacy.chess) return null;
  return s.legacy.chess.map((p) => ({ uid: p.uid, row: p.row, col: p.col, dir: p.dir }));
}

const gcEntries = [];
const gcObs = new PerformanceObserver((list) => {
  for (const e of list.getEntries()) gcEntries.push({ startTime: e.startTime, duration: e.duration, kind: e.detail && e.detail.kind });
});
gcObs.observe({ entryTypes: ['gc'] });

function gcInWindow(win) {
  let ms = 0, n = 0;
  for (const g of gcEntries) if (g.startTime >= win.start && g.startTime <= win.end) { ms += g.duration; n++; }
  return { ms, n };
}

function capOf(env) {
  return Math.ceil(((Number(env.m.wave && env.m.wave.timeLimit) || 60) + 5) * 30);
}

/** One rollout with per-phase timers; mirrors rl-layout-env.mjs rollout(). */
function timedRollout(env, placements) {
  const t0 = performance.now();
  let board = null, opts = null, battle = null;
  let tp1 = t0, tp2 = t0, tp3 = t0, tp4 = t0, tp5 = t0;
  let steps = 0, firstStepMs = 0, err = null;
  try {
    board = buildBoard(env, placements);
    tp1 = performance.now();
    opts = env.m._normalOpts(env.ps, { preview: true, board });
    tp2 = performance.now();
    battle = env.m.newBattle(opts, { preview: true });
    tp3 = performance.now();
    const cap = capOf(env);
    const a = performance.now();
    if (!battle.finished) { battle.step(); steps++; }
    firstStepMs = performance.now() - a;
    while (!battle.finished && steps < cap) { battle.step(); steps++; }
    tp4 = performance.now();
    if (!battle.finished) battle.forceEnd('timeout');
    tp5 = performance.now();
  } catch (e) {
    err = String(e && e.stack || e);
  }
  const tp5b = performance.now();
  let out = null;
  if (battle) {
    try {
      const r = battle.result();
      const pp = r && r.perPlayer && r.perPlayer[env.pid];
      const gains = pp && pp.layerGains && typeof pp.layerGains === 'object' ? pp.layerGains : {};
      out = {
        leaks: (pp && pp.leaked || []).filter((l) => l.counted !== false).length,
        killed: pp ? pp.killed ?? null : null,
        layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0),
        damageDealt: pp ? pp.damageDealt ?? null : null,
      };
    } catch (e) { err = String(e && e.stack || e); }
  }
  const tp6 = performance.now();
  const info = battle ? {
    steps, ticks: battle.tickCount, gameTime: battle.time, timeLimit: battle.timeLimit,
    reason: battle.reason, finished: !!battle.finished, forced: !battle.finished === false && steps >= capOf(env) && battle.reason === 'timeout',
    units: battle.units.length, allyUnits: battle.allyUnit ? battle.allyUnits.length : null, simErrors: battle.errorCount,
  } : { steps };
  const phases = {
    buildBoard: tp1 - t0,
    previewOpts: tp2 - tp1,
    newBattle: tp3 - tp2,
    firstStep: firstStepMs,
    restSteps: Math.max(0, (tp4 - tp3) - firstStepMs),
    forceEnd: tp5 - tp4,
    resultExtract: tp6 - tp5,
    other: err ? (tp5b - tp6) : 0,
    total: tp6 - t0,
  };
  return { phases, info, out, err, window: { start: t0, end: tp6 } };
}

// ---------------------------------------------------------------------------------------------------------------
// phases
// ---------------------------------------------------------------------------------------------------------------
async function runPhases(label, pairList) {
  const results = [];
  for (const [seed, round] of pairList) {
    const { rec, ctx } = ctxOf(seed);
    const t0 = performance.now();
    const { env } = makeStateEnv(seed, round, rec, ctx, E);
    const replayMs = performance.now() - t0;
    const meta = statesMeta.find((s) => s.seed === seed && s.round === round);
    for (const arm of ARMS) {
      const placements = placementsOfStateMeta(meta, arm);
      if (!placements) continue;
      // warmup (JIT / IC), not measured
      timedRollout(env, placements);
      const reps = [];
      for (let k = 0; k < REPS; k++) reps.push(timedRollout(env, placements));
      results.push({
        seed, round, arm, replayMs,
        state: { idx: meta.idx, fielded: meta.pieces.filter((p) => p.zone === 'board').length, roster: meta.pieces.length,
          tokens: meta.tokens.length, tokenTable: meta.pieces.reduce((s, p) => s + p.options.length, 0) + 1 },
        reps, median: Object.fromEntries(Object.keys(reps[0].phases).map((k) => [k, median(reps.map((r) => r.phases[k]))])),
        medianInfo: { ticks: median(reps.map((r) => r.info.ticks)), steps: median(reps.map((r) => r.info.steps)),
          gameTime: median(reps.map((r) => r.info.gameTime)), reason: reps[0].info.reason, finished: reps[0].info.finished,
          units: median(reps.map((r) => r.info.units)) },
        out: reps[0].out,
      });
      if (VERBOSE) console.log(`${seed} R${round} ${arm}: total ${r1(median(reps.map((r) => r.phases.total)))} ms, ticks ${median(reps.map((r) => r.info.ticks))}`);
    }
    env.m.dispose(); env.sched.dispose();
  }
  // GC performance entries are delivered asynchronously: wait, then bucket them into the rollout windows
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setTimeout(r, 30));
  for (const r of results) {
    for (const rp of r.reps) {
      const g = gcInWindow(rp.window);
      rp.gcMs = g.ms; rp.gcN = g.n;
    }
    r.medianGcMs = median(r.reps.map((x) => x.gcMs));
  }

  // aggregates by arm (medians of rollouts) and selected-pair table
  const agg = {};
  for (const arm of ARMS) {
    const rs = results.filter((r) => r.arm === arm);
    const all = rs.flatMap((r) => r.reps);
    if (!all.length) continue;
    const phaseKeys = Object.keys(all[0].phases);
    agg[arm] = {
      rollouts: all.length,
      median: Object.fromEntries(phaseKeys.map((k) => [k, median(all.map((r) => r.phases[k]))])),
      mean: Object.fromEntries(phaseKeys.map((k) => [k, mean(all.map((r) => r.phases[k]))])),
      medianTotalOverStates: median(rs.map((r) => r.median.total)),
      medianGcMs: median(all.map((r) => r.gcMs)),
      gcShareOfTotalPct: 100 * all.reduce((s, r) => s + r.gcMs, 0) / all.reduce((s, r) => s + r.phases.total, 0),
      medianTicks: median(all.map((r) => r.info.ticks)),
    };
    const m = agg[arm].median;
    agg[arm].sharesPct = {
      envFixed: 100 * (m.buildBoard + m.previewOpts + m.newBattle) / m.total,
      buildBoard: 100 * m.buildBoard / m.total,
      previewOpts: 100 * m.previewOpts / m.total,
      newBattle: 100 * m.newBattle / m.total,
      stepLoop: 100 * (m.firstStep + m.restSteps) / m.total,
      firstStep: 100 * m.firstStep / m.total,
      restSteps: 100 * m.restSteps / m.total,
      finish: 100 * (m.forceEnd + m.resultExtract) / m.total,
    };
    agg[arm].msPerTick = (m.firstStep + m.restSteps) / Math.max(1, agg[arm].medianTicks);
  }
  const outFile = path.join(OUT, `profile-phases-${label}.json`);
  fs.writeFileSync(outFile, JSON.stringify({
    schema: 'sp-rl-layout-profile-phases/1', generatedAt: new Date().toISOString(), node: process.version,
    label, reps: REPS, arms: ARMS, aggregate: agg, results,
  }, null, 1));
  console.log(`wrote ${outFile}`);
  for (const arm of ARMS) {
    const a = agg[arm]; if (!a) continue;
    console.log(`\n[${label} · ${arm}] ${a.rollouts} rollouts, ${a.medianTicks} ticks median`);
    console.log('  median ms: ' + Object.entries(a.median).map(([k, v]) => `${k} ${r1(v)}`).join(' · '));
    console.log('  share %: ' + Object.entries(a.sharesPct).map(([k, v]) => `${k} ${r1(v)}`).join(' · '));
    console.log(`  ms/tick ${r3(a.msPerTick)} · GC median ${r1(a.medianGcMs)} ms (${r1(a.gcShareOfTotalPct)}% of summed wall)`);
  }
  if (VERBOSE || label === 'selected') {
    console.log('\n| seed | R | arm | ticks | total | buildBoard | previewOpts | newBattle | firstStep | restSteps | finish | ms/tick |');
    console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
    for (const r of results) {
      const m = r.median;
      console.log(`| ${r.seed} | ${r.round} | ${r.arm} | ${r.medianInfo.ticks} | ${r1(m.total)} | ${r1(m.buildBoard)} | ${r1(m.previewOpts)} | ${r1(m.newBattle)} | ${r1(m.firstStep)} | ${r1(m.restSteps)} | ${r1(m.forceEnd + m.resultExtract)} | ${r3((m.firstStep + m.restSteps) / Math.max(1, r.medianInfo.ticks))} |`);
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------
// hotspots (inspector Profiler)
// ---------------------------------------------------------------------------------------------------------------
const session = new inspector.Session();
if (MODE === 'hotspots') session.connect();
const post = (method, params = {}) => new Promise((res, rej) => session.post(method, params, (e, r) => (e ? rej(e) : res(r))));

function relUrl(u) {
  if (!u) return '';
  let s = String(u);
  if (s.startsWith('file://')) s = s.slice(7);
  try { s = decodeURIComponent(s); } catch { /* keep */ }
  s = s.replace(/\\/g, '/');
  for (const marker of ['/server/', '/tools/', '/shared/', '/node_modules/']) {
    const i = s.indexOf(marker);
    if (i >= 0) return s.slice(i + 1);
  }
  return s;
}

const CAT_RULES = [
  [/^server\/sim\/content\/kits/, 'kits 干员/技能实现'],
  [/^server\/sim\/content\/bonds/, 'bonds 羁绊'],
  [/^server\/sim\/content\/enemies/, 'enemies 敌人机制'],
  [/^server\/sim\/content\/tokens\.js/, 'tokens 召唤物'],
  [/^server\/sim\/content\/dsl/, 'dsl 技能DSL'],
  [/^server\/sim\/content\//, 'content 其他'],
  [/^server\/sim\/skills\.js/, 'skills 技能框架'],
  [/^server\/sim\/professions\.js/, 'professions 职业分支'],
  [/^server\/sim\/attack\//, 'attack 伤害/治疗结算'],
  [/^server\/sim\/battle\/status\.js/, 'status/buff 状态'],
  [/^server\/sim\/buffs\.js/, 'status/buff 状态'],
  [/^server\/sim\/targeting\.js/, 'targeting 目标选择'],
  [/^server\/sim\/grid\.js/, 'grid 空间/寻路'],
  [/^server\/sim\/battle\/queries\.js/, 'queries 索引/查询'],
  [/^server\/sim\/battle\/tiles\.js/, 'tiles 格子/地形'],
  [/^server\/sim\/ai\.js/, 'ai 单位逐tick更新'],
  [/^server\/sim\/battle\/lifecycle\.js/, 'lifecycle step/start/result'],
  [/^server\/sim\/battle\/spawns\.js/, 'spawns 波次生成'],
  [/^server\/sim\/waves\.js/, 'spawns 波次生成'],
  [/^server\/sim\/battle\/events\.js/, 'events 事件派发'],
  [/^server\/sim\/battle\/hooks\.js/, 'events 事件派发'],
  [/^server\/sim\/battle\/deploy\.js/, 'deploy 部署/召出'],
  [/^server\/sim\/battle\/summons\.js/, 'deploy 部署/召出'],
  [/^server\/sim\/battle\/blocking\.js/, 'blocking 阻挡'],
  [/^server\/sim\/battle\/displacement\.js/, 'displacement 位移'],
  [/^server\/sim\/battle\/combat\.js/, 'combat 普攻/受击'],
  [/^server\/sim\/battle\/players\.js/, 'players 玩家统计'],
  [/^server\/sim\/battle\/economy\.js/, 'economy 资源'],
  [/^server\/sim\/battle\/leaderHits\.js/, 'combat 普攻/受击'],
  [/^server\/sim\/units\.js/, 'units 单位/属性'],
  [/^server\/sim\/Battle\.js/, 'Battle 构造/生命周期'],
  [/^server\/sim\/detmath\.js/, 'math/rng'],
  [/^server\/sim\/rng\.js/, 'math/rng'],
  [/^server\/sim\/spec\.js/, 'spec 构建'],
  [/^server\/sim\//, 'sim 其他'],
  [/^server\/match\//, 'match 层 (preview opts/dispatch)'],
  [/^server\/data\.js/, 'data 加载'],
  [/^server\//, 'server 其他'],
  [/^shared\//, 'shared'],
  [/^tools\//, 'tools (env/runner)'],
  [/^node:/, 'node 内部/依赖'],
  [/node_modules/, 'node 内部/依赖'],
  [/^internal\//, 'node 内部/依赖'],
];

function classify(name, url) {
  if (name === '(garbage collector)') return 'GC';
  if (name === '(program)') return 'VM/program';
  if (name === '(idle)') return 'idle';
  if (name === '(root)') return 'root';
  const u = relUrl(url);
  if (!u) return 'native (无 url)';
  for (const [re, label] of CAT_RULES) if (re.test(u)) return label;
  return '其他';
}

function mergeProfile(acc, profile) {
  const byId = new Map(profile.nodes.map((n) => [n.id, n]));
  const samples = profile.samples || [], deltas = profile.timeDeltas || [];
  let total = 0, inspectorUs = 0;
  for (let i = 0; i < samples.length; i++) {
    const node = byId.get(samples[i]); if (!node) continue;
    const cf = node.callFrame || {};
    const us = Math.max(0, deltas[i] || 0);
    // The await of Profiler.start itself is inside the profiled window (the session.post response arrives as a task,
    // ~80 ms per chunk on this machine) and is attributed to node:inspector's `post`. It is profiler overhead, not
    // rollout work: keep it out of the engine self-time denominator.
    if (String(cf.url || '').startsWith('node:inspector')) { inspectorUs += us; continue; }
    const key = `${cf.functionName || '(anonymous)'}\u0000${relUrl(cf.url || '')}\u0000${cf.lineNumber || 0}`;
    let e = acc.get(key);
    if (!e) { e = { name: cf.functionName || '(anonymous)', url: relUrl(cf.url || ''), line: (cf.lineNumber || 0) + 1, us: 0 }; acc.set(key, e); }
    e.us += us; total += us;
  }
  return { total, inspectorUs };
}

async function runHotspots(segment) {
  // workload: selected pairs × arms × reps (arms interleaved), reproducible
  const items = [];
  const envs = new Map();
  for (const [seed, round] of SELECTED) {
    const { rec, ctx } = ctxOf(seed);
    const { env } = makeStateEnv(seed, round, rec, ctx, E);
    envs.set(`${seed}:${round}`, env);
    const meta = statesMeta.find((s) => s.seed === seed && s.round === round);
    for (let k = 0; k < REPS; k++) for (const arm of ARMS) {
      const placements = placementsOfStateMeta(meta, arm);
      if (placements) items.push({ env, placements, seed, round, arm });
    }
  }
  // warm everything once outside the profiler
  for (const it of items.slice(0, Math.min(items.length, ARMS.length * 2))) timedRollout(it.env, it.placements);
  await new Promise((r) => setImmediate(r)); gcEntries.length = 0;

  await post('Profiler.enable');
  await post('Profiler.setSamplingInterval', { interval: INTERVAL_US });
  const acc = new Map();
  let totalUs = 0, inspectorUs = 0, chunks = 0, rawProfile = null;
  const buildBattle = (it) => {
    const board = buildBoard(it.env, it.placements);
    const opts = it.env.m._normalOpts(it.env.ps, { preview: true, board });
    return it.env.m.newBattle(opts, { preview: true });
  };
  const stepBattle = (b, it) => {
    let steps = 0; const cap = capOf(it.env);
    while (!b.finished && steps < cap) { b.step(); steps++; }
    if (!b.finished) b.forceEnd('timeout');
    b.result();
  };
  for (let i = 0; i < items.length; i += CHUNK) {
    const chunk = items.slice(i, i + CHUNK);
    let battles = null;
    if (segment === 'step') battles = chunk.map(buildBattle);
    await post('Profiler.start');
    if (segment === 'construct') {
      battles = chunk.map(buildBattle);
      void battles;
    } else if (segment === 'step') {
      for (let j = 0; j < chunk.length; j++) stepBattle(battles[j], chunk[j]);
      battles = null;
    } else if (segment === 'full') {
      for (const it of chunk) timedRollout(it.env, it.placements);
    } else throw new Error(`unknown segment ${segment}`);
    const { profile } = await post('Profiler.stop');
    if (!rawProfile && i === 0) rawProfile = profile;
    const merged = mergeProfile(acc, profile);
    totalUs += merged.total; inspectorUs += merged.inspectorUs;
    chunks++;
    await new Promise((r) => setImmediate(r));
  }
  await post('Profiler.disable');

  const functions = [...acc.values()].sort((a, b) => b.us - a.us);
  const catMap = new Map();
  let sumUs = 0;
  for (const f of functions) {
    const c = classify(f.name, f.url);
    f.category = c; sumUs += f.us;
    let e = catMap.get(c); if (!e) { e = { name: c, us: 0, n: 0 }; catMap.set(c, e); }
    e.us += f.us; e.n++;
  }
  const categories = [...catMap.values()].sort((a, b) => b.us - a.us);
  const pct = (us) => r1(100 * us / Math.max(1, sumUs));
  for (const f of functions) f.pct = pct(f.us);
  for (const c of categories) c.pct = pct(c.us);
  const v8 = ['GC', 'VM/program', 'idle', 'root', 'native (无 url)'];
  const engineUs = sumUs - functions.filter((f) => v8.includes(f.category)).reduce((s, f) => s + f.us, 0);
  const summary = {
    schema: 'sp-rl-layout-profile-hotspots/1', generatedAt: new Date().toISOString(), node: process.version,
    segment, samplingIntervalUs: INTERVAL_US, chunks, rollouts: items.length, totalSamplesUs: sumUs,
    totalSamplesMs: r1(sumUs / 1000), inspectorAwaitUsExcluded: inspectorUs, inspectorAwaitMsExcluded: r1(inspectorUs / 1000),
    v8Overhead: { us: sumUs - engineUs, pct: pct(sumUs - engineUs) },
    gc: { us: (catMap.get('GC') || { us: 0 }).us, pct: pct((catMap.get('GC') || { us: 0 }).us) },
    vmProgram: { us: (catMap.get('VM/program') || { us: 0 }).us, pct: pct((catMap.get('VM/program') || { us: 0 }).us) },
    categories: categories.map((c) => ({ name: c.name, us: c.us, pct: c.pct, functions: c.n })),
    topFunctions: functions.filter((f) => !['idle', 'root'].includes(f.category)).slice(0, 40)
      .map((f) => ({ name: f.name, url: f.url, line: f.line, category: f.category, selfMs: r1(f.us / 1000), pct: f.pct })),
    rawProfileSaved: rawProfile ? `profile-raw-${segment}.cpuprofile` : null,
  };
  const outFile = path.join(OUT, `profile-hotspots-${segment}.json`);
  fs.writeFileSync(outFile, JSON.stringify(summary, null, 1));
  if (rawProfile) fs.writeFileSync(path.join(OUT, `profile-raw-${segment}.cpuprofile`), JSON.stringify(rawProfile));
  console.log(`wrote ${outFile} (${items.length} rollouts, ${summary.totalSamplesMs} ms sampled, ${INTERVAL_US} µs interval)`);

  console.log(`\n=== hotspots: ${segment} — categories (self time, % of all samples) ===`);
  for (const c of categories) console.log(`  ${c.name.padEnd(32)} ${String(r1(c.us / 1000)).padStart(8)} ms  ${String(c.pct).padStart(5)}%  (${c.functions} fns)`);
  console.log(`  -- GC ${summary.gc.pct}% · VM/program ${summary.vmProgram.pct}%`);
  console.log(`\n=== top functions (self, ${segment}) ===`);
  summary.topFunctions.slice(0, 25).forEach((f, i) => console.log(`  ${String(i + 1).padStart(2)}. ${String(f.pct).padStart(5)}% ${String(f.selfMs).padStart(7)} ms  ${f.name}  [${f.category}]  ${f.url}:${f.line}`));

  // cleanup: drop preview battles and envs
  for (const e of envs.values()) { try { e.m.dispose(); e.sched.dispose(); } catch { /* ignore */ } }
  gcObs.disconnect();
}

if (MODE === 'phases-selected') {
  await runPhases('selected', SELECTED);
} else if (MODE === 'phases-all') {
  const pairs = statesMeta.map((s) => [s.seed, s.round]);
  await runPhases('all', pairs);
} else if (MODE === 'hotspots') {
  for (const seg of String(opt.segment || 'step').split(',')) await runHotspots(seg);
} else {
  console.error(`unknown mode ${MODE}`);
  process.exit(1);
}
gcObs.disconnect();
