#!/usr/bin/env node
// tools/ai/rl/run-act3-resonance.mjs — forced 复奏 (band_bonus) runs of the legacy bot on
// act3autochess@V3_1_1 + coop1:ABYSS, as the counterpart of the natural botbench baseline.
//
// Why not `tools/botbench.mjs --band band_bonus`: botbench applies its --band hook only to `solo` configs
// (tools/botbench.mjs line 100). The hook is generic, though — Match calls this.botFor(ps).pickBand in co-op too
// (server/match/match/phases.js scheduleBandBot) — so this runner builds the Match exactly like botbench's coop1:ABYSS
// branch and then wraps the strategy the same way botbench does for solo:
//   m.bot = defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => 'band_bonus' });
// Nothing under server/** or tools/botbench.mjs is modified. As documented for botbench --band, the forced hook skips
// the weighted picker's RNG draw; the natural baseline (botbench, no --band) does draw, so the two sides are the same
// seed / same version / same mode, not the same random stream after the band draft.
//
// Must be invoked with `--version act3autochess@V3_1_1` (tools/versions/runtime.mjs installs that version's data).
// band_bonus exists only in the act3 data (61 bands) and has totalHp 18 in v3_1_1 (24 in v3_1).
//
// Usage:
//   node tools/ai/rl/run-act3-resonance.mjs --version act3autochess@V3_1_1 --seed 1001 --seeds 60 --procs 12 \
//        --outdir tools/ai/rl/out/human-seeds --tag legacy-act3-abyss-resonance
//   node tools/ai/rl/run-act3-resonance.mjs --version act3autochess@V3_1_1 --single --seed 1001   # one match, JSON stdout
//
// Outputs (in --outdir):
//   <tag>.json                 JSON array of complete per-match records, botbench field layout plus
//                              forcedBand / poolHp / leaderDamage / faShare / reachedBoss
//   <tag>.parts/part-NN.jsonl  per-process raw records; part-NN.log progress lines
//   <tag>-manifest.json        command, version, seeds, per-part timings, wall clock, integrity checks
//
// Each record mirrors botbench: config, botStrategy, version, seed, stageId, bossId, preps, economy, picks, rounds,
// bounties, strategyMetrics, external, ms, errors, victory, roundsPassed, hidden, bossRound, lpLeft, players.

import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { toolVersion } from '../../versions/runtime.mjs';
import { DEFAULT_VERSION, officialModeId } from '../../../shared/versions.js';
import { Match } from '../../../server/match/Match.js';
import { defineBotStrategy } from '../../../server/match/botStrategyContract.js';
import { VirtualScheduler } from '../../../server/match/scheduler.js';
import { getData } from '../../../server/data.js';
import { runMatch, strategyMetrics } from '../../ai/run-match.mjs';

const VERSION_ID = 'act3autochess@V3_1_1';
const BAND = 'band_bonus';
const SCRIPT = fileURLToPath(import.meta.url);

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[k] = v;
}
const num = (v, d) => (v == null || v === true ? d : Number(v));

if (toolVersion !== VERSION_ID) {
  throw new Error(`this runner needs --version ${VERSION_ID} (got ${toolVersion}); botbench's default ${DEFAULT_VERSION} has no ${BAND}`);
}
const outdir = resolve(process.cwd(), typeof opt.outdir === 'string' ? opt.outdir : 'tools/ai/rl/out/human-seeds');
const tag = typeof opt.tag === 'string' ? opt.tag : 'legacy-act3-abyss-resonance';
const seed0 = Math.trunc(num(opt.seed, 1001));
const nSeeds = Math.max(1, Math.trunc(num(opt.seeds, 60)));
const procsWanted = Math.max(1, Math.min(32, Math.trunc(num(opt.procs, 12))));

let DATA = null;
function data() {
  if (!DATA) DATA = getData({ log: { warn() {}, error() {}, info() {} } });
  return DATA;
}

/** One forced-band match; record layout follows tools/botbench.mjs runOne (same instrumentation, same fields). */
async function runOne(seed) {
  const d = data();
  const modeId = officialModeId(d.config, 'coop', 'ABYSS');
  if (!modeId) throw new RangeError(`no coop ABYSS mode in ${toolVersion}`);
  const difficulty = d.config.modes[modeId].difficulty;
  const sched = new VirtualScheduler();
  const seats = [{ seat: 0, playerId: 'ai_0', name: 'AI-1', isBot: true, connected: true }];
  let summary = null;
  const errors = [];
  const log = { info() {}, debug() {}, warn() {}, error: (...a) => errors.push(a.map(String).join(' ')) };
  const m = new Match({
    roomCode: 'BENCH', mode: 'coop', difficulty, modeId, seats, seed, data: d, log, scheduler: sched,
    botStrategy: 'legacy', botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  // Forced opening: same defineBotStrategy wrapper botbench uses for solo --band, applied to coop1 as well.
  m.bot = defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => BAND });
  const rec = {
    config: 'coop1:ABYSS', botStrategy: m.bot.id, seed, stageId: m.stageId, bossId: m.bossId,
    preps: [], economy: [], picks: [], rounds: [], bounties: [],
  };
  if (toolVersion !== DEFAULT_VERSION) rec.version = toolVersion;
  // rehearsal stepping time (Battle.step of the rehearsal fields), as in botbench
  let rehMs = 0;
  const newBattle = m.newBattle.bind(m);
  m.newBattle = (o) => {
    const b = newBattle(o);
    if (o && typeof o.fieldId === 'string' && o.fieldId.startsWith('r:') && typeof b.step === 'function') {
      const step = b.step.bind(b);
      b.step = () => { const t0 = performance.now(); try { return step(); } finally { rehMs += performance.now() - t0; } };
    }
    return b;
  };
  const later = m.later.bind(m);
  let calMs = 0;
  m.later = (ms, fn) => later(ms, () => {
    const before = new Map([...m.players.values()].map((p) => [p.playerId, p.ready]));
    const picked = m.sp ? Object.keys(m.sp.picks).length : 0;
    const phase = m.phase;
    const round = m.round;
    const r0 = rehMs;
    const c0 = calMs;
    const u0 = process.cpuUsage();
    const t0 = performance.now();
    fn();
    const wall = performance.now() - t0;
    const u = process.cpuUsage(u0);
    const dt = wall - (calMs - c0);
    const cpu = Math.max(0, (u.user + u.system) / 1000 - (calMs - c0));
    if (phase === 'SP_DRAFT' && m.sp && Object.keys(m.sp.picks).length > picked) rec.picks.push({ round, ms: dt });
    if (phase !== 'PREP') return;
    for (const p of m.players.values()) {
      if (p.isBot && before.get(p.playerId) === false && p.ready) rec.preps.push({ round, pid: p.playerId, ms: dt, rehMs: rehMs - r0, cpu, rehCpu: dt > 0 ? cpu * ((rehMs - r0) / dt) : 0 });
    }
  });
  const apply = m._applyCard.bind(m);
  m._applyCard = (ps, idx) => {
    const card = m.sp && m.sp.cards[idx];
    if (card && card.kind === 'bounty') {
      const c0 = performance.now();
      const p = m.bot.bountyKillChance(m, ps, card);
      const best = p == null ? null : Math.max(p, ...m.sp.cards.filter((c) => c && c.kind === 'bounty' && m.sp.taken[c.idx] == null).map((c) => m.bot.bountyKillChance(m, ps, c)));
      calMs += performance.now() - c0;
      rec.bounties.push({ round: m.round, pid: ps.playerId, enemyKey: card.enemyKey, count: card.count, tier: card.tier, payout: card.payout, battles: card.rounds, p, best });
    }
    return apply(ps, idx);
  };
  const lost = {};
  for (const ps of m.players.values()) {
    const endPrep = ps.endPrep.bind(ps);
    ps.endPrep = () => {
      const expired = m.gd.leftoverKeptBands.includes(ps.bandId) ? 0 : ps.funds;
      (lost[m.round] ||= {})[ps.playerId] = expired;
      rec.economy.push({ round: m.round, pid: ps.playerId, bandId: ps.bandId, level: ps.shop.level,
        lost: expired, refreshes: ps.round.refreshes });
      return endPrep();
    };
  }
  let last = '';
  const t0 = performance.now();
  m.start();
  await runMatch(m, () => {
    const key = `${m.phase}:${m.round}`;
    if (key !== last) {
      last = key;
      if (m.phase === 'SETTLE' || (m.phase === 'RESULT' && (m.round === m.gd.bossRound || m.round === m.gd.hiddenRound))) {
        const row = { round: m.round, players: {} };
        for (const ps of m.order) {
          const r = m.lastResults.get(ps.playerId);
          let value = 0;
          let elites = 0;
          for (const p of ps.board.values()) {
            if (p.kind !== 'chess') continue;
            const golden = m.gd.isGolden(p.id);
            if (golden) elites++;
            value += m.gd.chessPrice(m.gd.baseIdOf(p.id)) * (golden ? m.gd.goldenCopies : 1);
          }
          const active = Object.values(ps.bonds).filter((b) => b.active);
          const leaked = r ? (r.leaked || []).filter((l) => l.counted !== false) : [];
          row.players[ps.playerId] = {
            lp: ps.lp, alive: ps.alive, level: ps.shop.level, units: ps.deployCount, bonds: active.length,
            tiers: active.reduce((s, b) => s + (b.tier || 0), 0), layers: ps.activatedLayers(), value, elites,
            items: [...ps.board.values()].reduce((s, p) => s + (p.kind === 'chess' ? (p.items || []).length : 0), 0),
            lost: lost[m.round] ? lost[m.round][ps.playerId] ?? null : null,
            killed: r ? r.killed : null, total: r ? r.total : null,
            leaks: leaked.length, bountyLeaks: leaked.filter((l) => l.tag === 'bounty').length,
            bountyKeys: leaked.filter((l) => l.tag === 'bounty').map((l) => l.enemyKey),
          };
        }
        if (m.teamLp != null) row.teamLp = m.teamLp;
        rec.rounds.push(row);
      }
    }
    return summary != null;
  }, { maxSteps: 5e6 });
  if (!summary) errors.push('match did not end');
  rec.strategyMetrics = strategyMetrics(m, summary);
  rec.external = m.externalAI?.metrics;
  rec.ms = performance.now() - t0;
  rec.errors = errors.length + m.errorCount;
  if (errors.length) rec.errorMessages = errors;
  if (m.errors.length) rec.matchErrors = m.errors;
  rec.victory = !!(summary && summary.victory);
  rec.roundsPassed = summary ? summary.roundsPassed : 0;
  rec.hidden = !!(summary && summary.hiddenReached);
  rec.bossRound = m.gd.bossRound;
  const alive = m.order.filter((p) => p.alive);
  rec.lpLeft = rec.victory && m.teamLp != null ? m.teamLp : alive.reduce((s, p) => s + Math.max(0, p.lpAtFinal ?? p.lp), 0);
  rec.players = (summary && summary.players ? summary.players : []).map((p) => ({
    pid: p.playerId, band: p.bandId, rounds: p.roundsPassed, merges: p.stats.merges, spent: p.stats.gold,
  }));
  rec.forcedBand = BAND;
  rec.leaderDamage = Math.max(0, Number(rec.strategyMetrics?.[0]?.leaderDamage) || 0);
  rec.poolHp = m.gd.bossPoolHp(rec.bossId, 1);
  rec.reachedBoss = rec.roundsPassed >= rec.bossRound - 1;
  rec.faShare = rec.reachedBoss ? Math.min(1, rec.leaderDamage / rec.poolHp) : 0;
  if (rec.victory) rec.faShare = 1;
  m.dispose();
  return rec;
}

if (opt.single) {
  const rec = await runOne(seed0);
  if (opt.json) writeFileSync(resolve(process.cwd(), opt.json), JSON.stringify(rec, null, 2));
  else console.log(JSON.stringify(rec));
  process.exitCode = rec.errors ? 1 : 0;
} else if (opt.worker) {
  const j = Math.trunc(num(opt['worker-index'], 0));
  const P = Math.max(1, Math.trunc(num(opt.procs, 12)));
  const partFile = String(opt.part);
  mkdirSync(dirname(partFile), { recursive: true });
  writeFileSync(partFile, '');
  const mine = Array.from({ length: nSeeds }, (_, i) => seed0 + i).filter((_, i) => i % P === j);
  for (const seed of mine) {
    let rec;
    try {
      rec = await runOne(seed);
    } catch (e) {
      rec = {
        config: 'coop1:ABYSS', botStrategy: 'legacy', version: VERSION_ID, seed, forcedBand: BAND,
        fatalError: String((e && e.stack) || e), victory: false, roundsPassed: 0, lpLeft: 0, errors: 1,
      };
    }
    appendFileSync(partFile, `${JSON.stringify(rec)}\n`);
    process.stdout.write(`${rec.config} seed ${rec.seed}: ${rec.victory ? 'WIN ' : 'loss'} rounds ${rec.roundsPassed} lp ${rec.lpLeft} · ${Math.round(rec.ms || 0)} ms${rec.errors ? ` · errors ${rec.errors}` : ''} · band ${rec.players?.[0]?.band ?? '?'}\n`);
  }
} else {
  const startedAt = new Date().toISOString();
  const partsDir = join(outdir, `${tag}.parts`);
  mkdirSync(partsDir, { recursive: true });
  const t0 = performance.now();
  const partCount = Math.min(procsWanted, nSeeds);
  const parts = [];
  console.log(`act3-resonance: ${VERSION_ID} coop1:ABYSS forced ${BAND} × ${nSeeds} seeds (${seed0}..${seed0 + nSeeds - 1}), ${partCount} OS process(es) → ${outdir}`);
  await Promise.all(Array.from({ length: partCount }, (_, j) => new Promise((done) => {
    const pad = String(j).padStart(2, '0');
    const partFile = join(partsDir, `part-${pad}.jsonl`);
    const logFile = join(partsDir, `part-${pad}.log`);
    const fd = openSync(logFile, 'w');
    const args = [SCRIPT, '--version', VERSION_ID, '--worker', '--worker-index', String(j), '--procs', String(partCount),
      '--seed', String(seed0), '--seeds', String(nSeeds), '--outdir', outdir, '--tag', tag, '--part', partFile];
    const s0 = performance.now();
    const child = spawn(process.execPath, args, { stdio: ['ignore', fd, fd], windowsHide: true });
    const finish = (code, signal, error) => {
      try { closeSync(fd); } catch { /* already closed */ }
      const p = {
        part: j, pid: child.pid ?? null, ok: code === 0 && !error, code, signal: signal || null,
        wallSeconds: Number(((performance.now() - s0) / 1000).toFixed(2)),
        records: existsSync(partFile) ? readFileSync(partFile, 'utf8').split('\n').filter((l) => l.trim()).length : 0,
        log: resolve(logFile), partFile: resolve(partFile),
      };
      if (error) p.error = String(error && error.message);
      parts[j] = p;
      console.log(`part ${pad}: ${p.ok ? 'done' : `FAILED (exit ${code}${signal ? ` ${signal}` : ''}${error ? ` ${error.message}` : ''})`} · ${p.records} records · ${p.wallSeconds} s`);
      done(p);
    };
    child.on('error', (e) => finish(-1, null, e));
    child.on('exit', (code, signal) => finish(code, signal, null));
  })));
  const wallSeconds = Number(((performance.now() - t0) / 1000).toFixed(2));
  const endedAt = new Date().toISOString();
  const records = [];
  for (const name of readdirSync(partsDir).filter((n) => /^part-\d+\.jsonl$/.test(n)).sort()) {
    for (const line of readFileSync(join(partsDir, name), 'utf8').split('\n')) if (line.trim()) records.push(JSON.parse(line));
  }
  records.sort((a, b) => a.seed - b.seed);
  const seen = new Map();
  for (const r of records) seen.set(r.seed, (seen.get(r.seed) || 0) + 1);
  const duplicates = [...seen.entries()].filter(([, n]) => n > 1).map(([s]) => s);
  const missing = [];
  for (let s = seed0; s < seed0 + nSeeds; s++) if (!seen.has(s)) missing.push(s);
  const wrongBand = records.filter((r) => !r.fatalError && r.players?.[0]?.band !== BAND).map((r) => `${r.seed}→${r.players?.[0]?.band}`);
  const wrongVersion = records.filter((r) => !r.fatalError && r.version !== VERSION_ID).map((r) => `${r.seed}→${r.version}`);
  const errors = records.reduce((s, r) => s + (r.errors || 0), 0);
  const fatal = records.filter((r) => r.fatalError).length;
  const checks = {
    expected: nSeeds, records: records.length, distinctSeeds: seen.size, duplicates, missing,
    wrongBandCount: wrongBand.length, wrongBandSample: wrongBand.slice(0, 10),
    wrongVersionCount: wrongVersion.length, wrongVersionSample: wrongVersion.slice(0, 10),
    errors, fatal,
    allOk: records.length === nSeeds && seen.size === nSeeds && duplicates.length === 0 && missing.length === 0
      && wrongBand.length === 0 && wrongVersion.length === 0 && errors === 0 && fatal === 0,
  };
  const outFile = join(outdir, `${tag}.json`);
  writeFileSync(outFile, JSON.stringify(records));
  const manifest = {
    tool: 'tools/ai/rl/run-act3-resonance.mjs',
    command: `node tools/ai/rl/run-act3-resonance.mjs --version ${VERSION_ID} --seed ${seed0} --seeds ${nSeeds} --procs ${procsWanted} --outdir ${typeof opt.outdir === 'string' ? opt.outdir : 'tools/ai/rl/out/human-seeds'} --tag ${tag}`,
    argv, node: process.version, platform: process.platform, release: os.release(), cpu: os.cpus()?.[0]?.model ?? null,
    cpuCount: os.cpus()?.length ?? null, totalMemGiB: Number((os.totalmem() / 2 ** 30).toFixed(1)),
    toolVersion, defaultVersion: DEFAULT_VERSION, config: 'coop1:ABYSS', modeId: officialModeId(data().config, 'coop', 'ABYSS'),
    difficulty: 'ABYSS', rehearsal: 'Match default (6)', botStrategy: 'legacy', forcedBand: BAND,
    forceHook: "defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => 'band_bonus' }) — same wrapper botbench uses for solo --band, applied to coop1 in this runner",
    rngNote: 'forced pickBand skips the weighted picker RNG draw (same as botbench --band); natural baseline draws',
    seeds: Array.from({ length: nSeeds }, (_, i) => seed0 + i), procs: partCount, wallSeconds, startedAt, endedAt,
    matches: records.length, wins: records.filter((r) => r.victory).length, checks, parts,
    outputs: { records: resolve(outFile), partsDir: resolve(partsDir) },
  };
  writeFileSync(join(outdir, `${tag}-manifest.json`), `${JSON.stringify(manifest, null, 2)}\n`);
  const wins = records.filter((r) => r.victory);
  console.log(`\nforced ${BAND}: ${records.length}/${nSeeds} matches · ${wins.length} wins (${(100 * wins.length / Math.max(1, records.length)).toFixed(1)} %) · errors ${errors} · fatal ${fatal} · wrongBand ${wrongBand.length} · wrongVersion ${wrongVersion.length} · duplicates ${duplicates.length} · missing ${missing.length}`);
  console.log(`wall ${wallSeconds} s · raw records → ${outFile} · manifest → ${join(outdir, `${tag}-manifest.json`)}`);
  if (!checks.allOk) process.exitCode = 1;
}
