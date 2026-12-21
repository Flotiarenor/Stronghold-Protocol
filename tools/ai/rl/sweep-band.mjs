#!/usr/bin/env node
// tools/ai/rl/sweep-band.mjs — forced-band sweep of the legacy bot on coop1:ABYSS (team sim, one seat, ABYSS).
//
// Why a separate runner: tools/botbench.mjs's `--band` hook is applied only to `solo` configs. The hook itself is
// generic — Match uses `this.botFor(ps)`, whose `pickBand` is called in co-op too (server/match/match/phases.js
// scheduleBandBot) — so the forced strategy is injected here by wrapping the legacy strategy exactly like botbench
// does for solo: defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => band }). Nothing under server/** is
// changed. As documented for botbench --band, the forced hook also skips the weighted picker's RNG draw, so every band
// of this sweep starts from the same post-band RNG stream; these runs are paired across bands, not against a natural
// draft that happened to pick the same band.
//
// Runs (all 40 bands of data/bands.json by default):
//   node tools/ai/rl/sweep-band.mjs --seed 1001 --seeds 20 --procs 12 --out tools/ai/rl/out/band-sweep
//   node tools/ai/rl/sweep-band.mjs --single --band band_amiya --seed 1001        # one forced match, JSON to stdout
//   node tools/ai/rl/sweep-band.mjs --single --seed 1001                           # natural pick (reproduces botbench)
//   node tools/ai/rl/sweep-band.mjs --summarize --out tools/ai/rl/out/band-sweep   # rebuild tables from records.jsonl
//
// Main mode spawns `--procs` separate OS processes. Tasks are (band × seed) in bands.json order and seed order, assigned
// round-robin (task index % procs), so every process gets a mix of all bands. Each child appends one JSON record per
// match to its own part file; a crashed child loses at most the match it was running. The merge refuses duplicate
// (band, seed) keys and reports missing coverage instead of silently averaging partial bands.
//
// Outputs (inside --out):
//   records.jsonl        merged raw records, sorted by band order then seed
//   bands.csv            per-band aggregates, sorted by win rate (same order as NOTES table)
//   matches.csv          one row per match (band, seed, outcome, rounds, LP, FA share …)
//   summary.json         machine-readable aggregates + solo BAND_STRENGTH comparison
//   manifest.json        command, seeds, processes, per-part timing, wall clock, checks
//   parts/part-NN.jsonl  per-process raw records; parts/part-NN.log progress lines
//
// A record mirrors the relevant botbench fields: config, botStrategy, band (forced), seed, stageId, bossId, bossRound,
// victory, roundsPassed, hidden, lpLeft, players (summary seats), strategyMetrics, rounds (SETTLE/RESULT snapshots),
// leaderDamage (strategyMetrics[0].leaderDamage), poolHp (GameData.bossPoolHp(bossId, 1) — the alive count at the
// coop1 Final Assault start is 1), faShare (leaderDamage / poolHp capped at 1; 0 before the Final Assault; see
// docs/history/0.4.0.md §FAshare), errors/errorMessages/matchErrors, ms.
//
// faShare is the direct analogue of the solo "血池完成率" that BAND_STRENGTH stores (pool completion %, NOT win rate):
// leader damage / the boss pool of the seats alive at the Final Assault start, capped at 1, 0 if the Final Assault was
// never reached, averaged over seeds. The comparison in summary.json uses this, plus win rate as the stricter metric.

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
import { BAND_STRENGTH } from '../../../server/ai/strategy.js';

const SCRIPT = fileURLToPath(import.meta.url);
const BAND_META = JSON.parse(readFileSync(new URL('../../../data/bands.json', import.meta.url), 'utf8'));
const ALL_BANDS = Object.keys(BAND_META);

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
const seed0 = Math.trunc(num(opt.seed, 1001));
const nSeeds = Math.max(1, Math.trunc(num(opt.seeds, 20)));
const procsWanted = Math.max(1, Math.min(32, Math.trunc(num(opt.procs, 12))));
const outdir = resolve(process.cwd(), typeof opt.out === 'string' ? opt.out : 'tools/ai/rl/out/band-sweep');
const natural = !!opt.natural;
const bandsArg = typeof opt.bands === 'string' ? opt.bands.split(',').map((s) => s.trim()).filter(Boolean) : ALL_BANDS;
const bands = bandsArg.includes('all') ? ALL_BANDS : bandsArg;
for (const b of bands) if (!Object.hasOwn(BAND_META, b)) throw new Error(`unknown band: ${b}`);
const seeds = Array.from({ length: nSeeds }, (_, i) => seed0 + i);

const pct3 = (x) => (x == null || !Number.isFinite(x) ? null : Number((100 * x).toFixed(3)));
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);
const median = (arr) => {
  if (!arr.length) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
/** Wilson score 95 % interval for k successes out of n. */
function wilson(k, n, z = 1.959963984540054) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const r = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - r), Math.min(1, c + r)];
}

let DATA = null;
function data() {
  if (!DATA) DATA = getData({ log: { warn() {}, error() {}, info() {} } });
  return DATA;
}

/** One coop1:ABYSS match with the legacy bot, forced to `band` (or natural when forceBand is false). */
async function runOne(band, seed, forceBand) {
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
    roomCode: 'BANDSWEEP', mode: 'coop', difficulty, modeId, seats, seed, data: d, log, scheduler: sched,
    botStrategy: 'legacy', botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  // Same test-only wrapper as botbench's solo --band: preserve the real band metadata, force only the pick.
  if (forceBand) m.bot = defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => band });
  const rec = {
    config: 'coop1:ABYSS', botStrategy: m.bot.id, band: forceBand ? band : null, forcedBand: !!forceBand, seed,
    stageId: m.stageId, bossId: m.bossId, preps: [], rounds: [],
  };
  if (toolVersion !== DEFAULT_VERSION) rec.version = toolVersion;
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
            killed: r ? r.killed : null, total: r ? r.total : null,
            leaks: leaked.length, bountyLeaks: leaked.filter((l) => l.tag === 'bounty').length,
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
  rec.leaderDamage = Math.max(0, Number(rec.strategyMetrics?.[0]?.leaderDamage) || 0);
  rec.poolHp = m.gd.bossPoolHp(rec.bossId, 1);
  // blood-pool completion (the analogue of solo BAND_STRENGTH): 0 before the Final Assault, capped at 1.
  rec.faShare = rec.roundsPassed >= rec.bossRound - 1 ? Math.min(1, rec.leaderDamage / rec.poolHp) : 0;
  if (rec.victory) rec.faShare = 1;
  rec.reachedBoss = rec.roundsPassed >= rec.bossRound - 1;
  const snapshots = rec.rounds.flatMap((row) => Object.entries(row.players).map(([pid, p]) => ({ round: row.round, pid, ...p })));
  rec.leaks = snapshots.reduce((s, p) => s + (p.leaks || 0), 0);
  rec.lastAlive = snapshots.filter((p) => p.alive && p.units > 0).slice(-1)[0] || null;
  m.dispose();
  return rec;
}

/** One child process: round-robin slice of the (band × seed) tasks, append each record and progress line. */
async function runWorker() {
  const j = Math.trunc(num(opt['worker-index'], 0));
  const P = procsWanted;
  const partFile = String(opt.part);
  mkdirSync(dirname(partFile), { recursive: true });
  writeFileSync(partFile, '');
  const tasks = [];
  for (const band of bands) for (const seed of seeds) tasks.push({ band, seed });
  const mine = tasks.filter((_, i) => i % P === j);
  let errors = 0;
  for (const t of mine) {
    let rec;
    try {
      rec = await runOne(t.band, t.seed, !natural);
    } catch (e) {
      errors++;
      rec = {
        config: 'coop1:ABYSS', botStrategy: 'legacy', band: natural ? null : t.band, forcedBand: !natural, seed: t.seed,
        fatalError: String((e && e.stack) || e), victory: false, roundsPassed: 0, lpLeft: 0, errors: 1, rounds: [],
        strategyMetrics: [], players: [], leaderDamage: 0, poolHp: 0, faShare: 0, reachedBoss: false, ms: 0,
      };
    }
    appendFileSync(partFile, `${JSON.stringify(rec)}\n`);
    process.stdout.write(`${t.band} seed ${t.seed}: ${rec.victory ? 'WIN ' : 'loss'} rounds ${rec.roundsPassed} lp ${rec.lpLeft} · ${Math.round(rec.ms || 0)} ms${rec.errors ? ` · errors ${rec.errors}` : ''}\n`);
  }
  writeFileSync(partFile.replace(/\.jsonl$/, '.done.json'), `${JSON.stringify({ worker: j, tasks: mine.length, done: mine.length, errors })}\n`);
}

function readParts(partsDir) {
  const out = [];
  if (!existsSync(partsDir)) return out;
  for (const name of readdirSync(partsDir).filter((n) => /^part-\d+\.jsonl$/.test(n)).sort()) {
    for (const line of readFileSync(join(partsDir, name), 'utf8').split('\n')) {
      if (line.trim()) out.push(JSON.parse(line));
    }
  }
  return out;
}

function rankAverage(arr) {
  const idx = arr.map((v, i) => [v, i]).sort((a, b) => a[0] - b[0]);
  const ranks = new Array(arr.length);
  let i = 0;
  while (i < idx.length) {
    let j = i;
    while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++;
    const r = (i + j) / 2 + 1;
    for (let k = i; k <= j; k++) ranks[idx[k][1]] = r;
    i = j + 1;
  }
  return ranks;
}
function pearson(a, b) {
  const n = a.length;
  if (n < 2) return null;
  const ma = mean(a);
  const mb = mean(b);
  let num = 0;
  let da = 0;
  let db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da > 0 && db > 0 ? num / Math.sqrt(da * db) : null;
}
const spearman = (a, b) => pearson(rankAverage(a), rankAverage(b));
const r2 = (x) => (x == null ? null : Number(x.toFixed(3)));

/** Per-band aggregates in table order: win rate, then FA share, rounds, LP, bandId. */
function aggregate(records) {
  const valid = records.filter((r) => !r.fatalError && Array.isArray(r.strategyMetrics) && r.strategyMetrics.length);
  const rows = [];
  for (const band of bands) {
    const rs = valid.filter((r) => (r.band ?? r.forcedBand) === band);
    const n = rs.length;
    const wins = rs.filter((r) => r.victory).length;
    const [lo, hi] = wilson(wins, n);
    const rounds = rs.map((r) => r.roundsPassed);
    const lps = rs.map((r) => r.lpLeft);
    const shares = rs.map((r) => r.faShare || 0);
    const damages = rs.map((r) => r.leaderDamage || 0);
    const reached = rs.filter((r) => r.reachedBoss).length;
    rows.push({
      bandId: band, name: BAND_META[band].name, totalHp: BAND_META[band].totalHp, n, expected: seeds.length,
      wins, losses: n - wins, winRate: n ? wins / n : 0, winRatePct: pct3(n ? wins / n : 0),
      wilsonLoPct: pct3(lo), wilsonHiPct: pct3(hi),
      avgRounds: n ? Number(mean(rounds).toFixed(4)) : null, medianRounds: median(rounds),
      avgLpLeft: n ? Number(mean(lps).toFixed(4)) : null, medianLpLeft: median(lps),
      reachedBoss: reached, reachedBossPct: pct3(n ? reached / n : 0),
      avgFaShare: n ? Number(mean(shares).toFixed(5)) : null, faSharePct: pct3(n ? mean(shares) : 0),
      avgLeaderDamage: n ? Math.round(mean(damages)) : null,
      avgPoolHp: n ? Math.round(mean(rs.map((r) => r.poolHp))) : null,
      errors: rs.reduce((s, r) => s + (r.errors || 0), 0),
      winsSeeds: rs.filter((r) => r.victory).map((r) => r.seed),
      soloPoolCompletionPct: BAND_STRENGTH[band] ?? null,
    });
  }
  rows.sort((a, b) => b.winRate - a.winRate || b.avgFaShare - a.avgFaShare || b.avgRounds - a.avgRounds
    || b.avgLpLeft - a.avgLpLeft || a.bandId.localeCompare(b.bandId));
  return { rows, valid };
}

function addComparisons(rows) {
  const order = [...rows].sort((a, b) => (b.soloPoolCompletionPct ?? 0) - (a.soloPoolCompletionPct ?? 0));
  const soloRank = new Map(order.map((r, i) => [r.bandId, i + 1]));
  const faOrder = [...rows].sort((a, b) => b.avgFaShare - a.avgFaShare || b.avgRounds - a.avgRounds || a.bandId.localeCompare(b.bandId));
  const faRank = new Map(faOrder.map((r, i) => [r.bandId, i + 1]));
  const winRank = new Map(rows.map((r, i) => [r.bandId, i + 1]));
  for (const r of rows) {
    r.coopFaRank = faRank.get(r.bandId);
    r.coopWinRank = winRank.get(r.bandId);
    r.soloRank = soloRank.get(r.bandId);
    // positive = better rank in coop1 than in solo (rank number smaller), i.e. solo underrates it for coop1.
    r.faRankGain = r.soloRank - r.coopFaRank;
    r.winRankGain = r.soloRank - r.coopWinRank;
    r.soloVsCoopFADiffPp = r.soloPoolCompletionPct == null ? null : Number((r.faSharePct - r.soloPoolCompletionPct).toFixed(2));
  }
  const solo = rows.map((r) => r.soloPoolCompletionPct ?? 0);
  const comparisons = {
    spearmanSoloVsCoopFaShare: r2(spearman(solo, rows.map((r) => r.avgFaShare ?? 0))),
    spearmanSoloVsCoopWinRate: r2(spearman(solo, rows.map((r) => r.winRate))),
    spearmanSoloVsCoopRounds: r2(spearman(solo, rows.map((r) => r.avgRounds ?? 0))),
    pearsonSoloVsCoopFaShare: r2(pearson(solo, rows.map((r) => r.avgFaShare ?? 0))),
    soloMeanPct: Number(mean(solo).toFixed(2)),
    coopMeanFaSharePct: Number(mean(rows.map((r) => r.faSharePct)).toFixed(2)),
    coopMeanWinRatePct: Number(mean(rows.map((r) => r.winRatePct)).toFixed(2)),
  };
  return comparisons;
}

function csvEscape(v) {
  if (v == null) return '';
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}
function writeCsv(file, header, rows) {
  writeFileSync(file, `${header.join(',')}\n${rows.map((r) => r.map(csvEscape).join(',')).join('\n')}\n`);
}

function writeOutputs(records, extra = {}) {
  mkdirSync(outdir, { recursive: true });
  const bandIdx = new Map(bands.map((b, i) => [b, i]));
  const sorted = records.slice().sort((a, b) => (bandIdx.get(a.band ?? a.forcedBand) ?? 0) - (bandIdx.get(b.band ?? b.forcedBand) ?? 0)
    || a.seed - b.seed);
  writeFileSync(join(outdir, 'records.jsonl'), sorted.map((r) => JSON.stringify(r)).join('\n') + (sorted.length ? '\n' : ''));
  const { rows, valid } = aggregate(records);
  const comparisons = addComparisons(rows);
  const header = ['rank', 'bandId', 'name', 'startLp', 'n', 'wins', 'winRatePct', 'wilsonLoPct', 'wilsonHiPct',
    'avgRounds', 'medianRounds', 'avgLpLeft', 'medianLpLeft', 'reachedBoss', 'reachedBossPct', 'faSharePct', 'avgLeaderDamage',
    'soloPoolCompletionPct', 'soloRank', 'coopFaRank', 'faRankGain', 'coopWinRank', 'winRankGain', 'soloVsCoopFADiffPp', 'errors', 'winsSeeds'];
  writeCsv(join(outdir, 'bands.csv'), header, rows.map((r, i) => [i + 1, r.bandId, r.name, r.totalHp, r.n, r.wins, r.winRatePct,
    r.wilsonLoPct, r.wilsonHiPct, r.avgRounds, r.medianRounds, r.avgLpLeft, r.medianLpLeft, r.reachedBoss, r.reachedBossPct,
    r.faSharePct, r.avgLeaderDamage, r.soloPoolCompletionPct, r.soloRank, r.coopFaRank, r.faRankGain, r.coopWinRank,
    r.winRankGain, r.soloVsCoopFADiffPp, r.errors, r.winsSeeds.join(' ')]));
  writeCsv(join(outdir, 'matches.csv'), ['bandId', 'name', 'seed', 'victory', 'roundsPassed', 'lpLeft', 'hidden', 'bossId', 'stageId',
    'reachedBoss', 'leaderDamage', 'poolHp', 'faSharePct', 'errors', 'ms'], sorted.map((r) => [r.band ?? '', BAND_META[r.band ?? r.forcedBand]?.name ?? '',
    r.seed, r.victory ? 1 : 0, r.roundsPassed, r.lpLeft, r.hidden ? 1 : 0, r.bossId, r.stageId, r.reachedBoss ? 1 : 0,
    r.leaderDamage, r.poolHp, Number((100 * (r.faShare || 0)).toFixed(2)), r.errors, Math.round(r.ms || 0)]));
  const summary = {
    config: 'coop1:ABYSS', version: toolVersion, defaultVersion: DEFAULT_VERSION, forcedBand: !natural,
    bandCount: bands.length, seeds, seedsPerBand: seeds.length, totalRecords: records.length,
    validRecords: valid.length, winTotal: valid.filter((r) => r.victory).length,
    errorTotal: records.reduce((s, r) => s + (r.errors || 0), 0), fatalTotal: records.filter((r) => r.fatalError).length,
    generatedAt: new Date().toISOString(), comparisons, rows, ...extra,
  };
  writeFileSync(join(outdir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
  return summary;
}

function printTable(summary) {
  console.log(`| # | 策略 | bandId | 初始LP | n | 胜 | 胜率% | 95%CI | 平均轮次 | 平均LP | 到FA% | 血池完成% | solo血池% | solo名次→coop血池名次 |`);
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  summary.rows.forEach((r, i) => {
    console.log(`| ${i + 1} | ${r.name} | ${r.bandId} | ${r.totalHp} | ${r.n} | ${r.wins} | ${r.winRatePct.toFixed(1)} | ${r.wilsonLoPct.toFixed(1)}–${r.wilsonHiPct.toFixed(1)} | ${r.avgRounds.toFixed(2)} | ${r.avgLpLeft.toFixed(2)} | ${r.reachedBossPct.toFixed(1)} | ${r.faSharePct.toFixed(2)} | ${r.soloPoolCompletionPct?.toFixed(1) ?? 'n/a'} | ${r.soloRank}→${r.coopFaRank} |`);
  });
  console.log(`\nspearman(solo, coop FA share) = ${summary.comparisons.spearmanSoloVsCoopFaShare}; spearman(solo, coop win rate) = ${summary.comparisons.spearmanSoloVsCoopWinRate}; spearman(solo, coop rounds) = ${summary.comparisons.spearmanSoloVsCoopRounds}`);
}

// ---- modes --------------------------------------------------------------------------------------------------------
if (opt.single) {
  if (typeof opt.band !== 'string' && !natural) throw new Error('--single needs --band ID (or --natural)');
  const seed = seed0;
  const rec = await runOne(opt.band || null, seed, !natural && typeof opt.band === 'string');
  if (opt.json) writeFileSync(resolve(process.cwd(), opt.json), JSON.stringify(rec, null, 2));
  else console.log(JSON.stringify(rec));
  process.exitCode = rec.errors ? 1 : 0;
} else if (opt.summarize) {
  const file = join(outdir, 'records.jsonl');
  const records = readFileSync(file, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  const summary = writeOutputs(records, { mode: 'summarize-only' });
  printTable(summary);
} else if (opt.worker) {
  await runWorker();
} else {
  const startedAt = new Date().toISOString();
  const partsDir = join(outdir, 'parts');
  mkdirSync(partsDir, { recursive: true });
  const t0 = performance.now();
  const partCount = Math.min(procsWanted, bands.length * seeds.length);
  const parts = [];
  console.log(`sweep-band: ${bands.length} bands × ${seeds.length} seeds = ${bands.length * seeds.length} matches, ${partCount} OS process(es) → ${outdir}`);
  await Promise.all(Array.from({ length: partCount }, (_, j) => new Promise((done) => {
    const pad = String(j).padStart(2, '0');
    const partFile = join(partsDir, `part-${pad}.jsonl`);
    const logFile = join(partsDir, `part-${pad}.log`);
    const fd = openSync(logFile, 'w');
    const args = [SCRIPT, '--worker', '--worker-index', String(j), '--procs', String(partCount),
      '--bands', bands.join(','), '--seed', String(seed0), '--seeds', String(nSeeds), '--out', outdir, '--part', partFile];
    if (natural) args.push('--natural');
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
  const records = readParts(partsDir);
  // coverage / integrity checks
  const seen = new Set();
  const dupes = [];
  for (const r of records) {
    const key = natural ? String(r.seed) : `${r.band}:${r.seed}`;
    if (seen.has(key)) dupes.push(key);
    seen.add(key);
  }
  const expected = bands.length * seeds.length;
  const missing = [];
  for (const b of bands) for (const s of seeds) {
    if (!seen.has(natural ? String(s) : `${b}:${s}`)) missing.push(natural ? String(s) : `${b}:${s}`);
  }
  const wrongBand = records.filter((r) => !natural && !r.fatalError && r.players?.[0]?.band !== r.band)
    .map((r) => `${r.band}:${r.seed}→${r.players?.[0]?.band}`);
  const checks = {
    expected, records: records.length, unique: seen.size, duplicates: dupes, missingCount: missing.length,
    missingSample: missing.slice(0, 20), wrongBandCount: wrongBand.length, wrongBandSample: wrongBand.slice(0, 20),
    fatal: records.filter((r) => r.fatalError).length,
    errors: records.reduce((s, r) => s + (r.errors || 0), 0),
    allOk: records.length === expected && seen.size === expected && dupes.length === 0 && missing.length === 0
      && wrongBand.length === 0 && records.every((r) => !r.fatalError && (r.errors || 0) === 0),
  };
  const summary = writeOutputs(records, {
    mode: 'run', wallSeconds, startedAt, endedAt, procs: partCount, checks,
  });
  const manifest = {
    tool: 'tools/ai/rl/sweep-band.mjs', command: `node tools/ai/rl/sweep-band.mjs${natural ? ' --natural' : ''} --seed ${seed0} --seeds ${nSeeds} --procs ${procsWanted} --out ${typeof opt.out === 'string' ? opt.out : 'tools/ai/rl/out/band-sweep'}`,
    argv, node: process.version, platform: process.platform, release: os.release(), cpu: os.cpus()?.[0]?.model ?? null, cpuCount: os.cpus()?.length ?? null,
    totalMemGiB: Number((os.totalmem() / 2 ** 30).toFixed(1)), toolVersion, defaultVersion: DEFAULT_VERSION,
    config: 'coop1:ABYSS', modeId: officialModeId(data().config, 'coop', 'ABYSS'), difficulty: 'ABYSS', rehearsal: 'Match default (6)',
    botStrategy: 'legacy', forcedBand: !natural, forceHook: 'defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => band }); same wrapper as botbench solo --band, applied to coop1',
    bands, seeds, seedsPerBand: seeds.length, procs: partCount, wallSeconds, startedAt, endedAt,
    matches: records.length, wins: records.filter((r) => r.victory).length,
    busyMatchSeconds: Number((records.reduce((s, r) => s + (r.ms || 0), 0) / 1000).toFixed(1)), checks,
    outputs: ['records.jsonl', 'bands.csv', 'matches.csv', 'summary.json', 'manifest.json', 'parts/'],
    parts,
  };
  writeFileSync(join(outdir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  printTable(summary);
  console.log(`\nwall ${wallSeconds} s · matches ${records.length}/${expected} · wins ${manifest.wins} · errors ${checks.errors} · fatal ${checks.fatal} · wrongBand ${checks.wrongBandCount} · duplicates ${dupes.length} · missing ${missing.length}`);
  if (!checks.allOk) process.exitCode = 1;
}
