#!/usr/bin/env node
// tools/ai/rl/teacher.mjs — export the bot's layout rehearsal as learning-to-rank labels (exact oracle distillation).
//
// A bot prep ends by comparing several candidate layouts: each candidate really fights the round (server/sim/rehearsal.js
// RehearsalRun) and the winner is the one with the fewest counted leaks, then the most leader damage, then the most
// layer gains (its 特质 / bonds, §37.37), then the old score (kills, then the earlier candidate). A boss field (最终攻势
// R14 / 隐秘核心 R15) ranks leader damage less a leak's cost first (§37.61) and never stops a candidate early. Those
// battles are simulated in every match already and thrown away; this tool keeps them. The row contract is
// tools/ai/rl/SCHEMA.md (schema "sp-teacher/2"); this comment only summarises it:
//
//   { schema, matchSeed, round, roundBand, seat, rule, bossRound, hiddenRound, state,
//     candidates: [{ units, leaks, leaderDmg, kills, layerGains, layers, complete, truncated, scored }], winner }
//
//   state       the seat's `privateView` (server/match/player/views.js) taken when the rehearsal starts — the board
//               BEFORE the chosen plan is applied. Stored raw: no encoding happens here (the Python side owns it).
//   units       the candidate layout as the rehearsal handed it to the battle: chess only, `[uid, row, col, dir]`,
//               uid = the piece's uid in `state`; `dir` is the INDEX into server/sim/dir.js DIRS (0 UP, 1 RIGHT, 2 DOWN,
//               3 LEFT) — a number, the same encoding tools/ai/rl/obs.mjs uses.
//   leaks       counted leaks of that seat in the candidate's battle (`leaked` entries with `counted !== false`).
//   leaderDmg   that seat's damage to the leader pool (`perPlayer.bossDamage`, clamped at 0, NOT rounded: it is the
//               engine's own comparison value, and a tie broken by its last bits is still the engine's pick); 0 elsewhere.
//   kills       that seat's knock-outs (`perPlayer.killed`).
//   layerGains  the battle's IN_BATTLE layers per bond id (`perPlayer.layerGains`), exactly as the sim recorded them.
//   layers      Σ layerGains — the engine's third tiebreak (server/sim/rehearsal.js RehearsalScore.note `gain`).
//   complete    the candidate's battle ended by its own rules (the rehearsal's `complete = battle.finished`).
//   truncated   null (complete) · "stop" (abandoned before the battle ended — the early stop, or a prep that ended with
//               the rehearsal unfinished: `leaks` is a LOWER bound and the engine never ranked it) · "cap" (the rehearsal
//               force-ended it at its tick cap — the field's time limit + 5 s, or the boss countdown; the engine DID rank
//               it with exactly these lower-bound numbers).
//   scored      the engine's RehearsalScore.note() decided on this candidate, so it entered the ranking: true for every
//               complete or cap candidate with a real result, false for a "stop" one and for a stand-in.
//   winner      index into `candidates` of the plan the rehearsal picked (recomputed with the engine's own
//               RehearsalScore over the captured battles, so it is the pick the prep then applied — not a re-ranking).
//
// Usage:
//   node tools/ai/rl/teacher.mjs [--configs solo:FUNNY] [--seeds N] [--seed S] [--rehearsal 6] [--procs N]
//                                [--out FILE] [--tag T] [--parts-dir D] [--bot ID] [--quiet]
//   node tools/ai/rl/teacher.mjs --verify FILE
//   node tools/ai/rl/teacher.mjs --merge-only --out FILE [--tag T] [--procs N] [--wall-seconds S]
//   --configs    comma list of <solo|coopN>:<DIFFICULTY|mode_id> (default solo:FUNNY; --procs > 1 takes ONE config)
//   --seeds N    matches per config, seeds S..S+N−1 (default 20)
//   --seed S     first seed (default 1)
//   --rehearsal N  candidate layouts per prep, 0..8 (default 6; Match.botRehearsal clamps to 8)
//   --procs N    OS processes (default 1, clamped 1..32). N > 1 splits the seed range, spawns N children and merges
//                their part files. `--jobs` is a deprecated alias (it used to spawn worker THREADS in one process).
//   --out F      the final JSONL (default tools/ai/rl/out/teacher.jsonl). With --procs > 1 this is the MERGED file.
//   --parts-dir D  where part files and logs go (default: the directory of --out)
//   --tag T      part-file prefix (default: --out's base name without .jsonl)
//   --merge-only   do not run anything: merge the `<tag>-part*` files already on disk (a killed run leaves every
//                finished row on disk, because each row is appended as soon as its prep closes — see below)
//   --wall-seconds S  with --merge-only: restate the wall time the run itself printed, so the manifest keeps its real
//                throughput instead of a rate computed over the merge's own 0 s timer
//   --verify F   recompute every row's winner from the row's own fields and print the reproduction rate
//   --bot ID     registered bot strategy (docs/BOT_STRATEGIES.md; default legacy, as tools/botbench.mjs)
//   --quiet      no per-match progress on stderr
//
// Crash safety: every row is one `writeSync(fd, line + '\n')` at the moment its prep closes, so a killed process keeps
// every row it already wrote: the bytes are in the OS cache, not in the process. At most the line being written is lost,
// and the merge detects a file that does not end in a newline and discards that last line explicitly. This replaced the
// old "buffer the whole export in memory, write it once at the end", where one crash lost the whole batch.
//
// Process-level parallelism: `--procs N` spawns N separate `node` processes over disjoint contiguous seed ranges (not
// worker_threads: one process is one scheduler slot, and these matches are CPU-bound and memory-hungry), each writing
// its own part file. An i9-13900KF (8 P + 16 E cores) is happy with 8–12. No CPU affinity is set on the pool.
//
// How the labels are taken WITHOUT touching a single existing file — the hook, and why it changes no behaviour:
//   * `Match.newBattle` is wrapped on the match INSTANCE for the lifetime of one match. A rehearsal candidate is a battle
//     whose `fieldId` is `r:<playerId>` (a normal round, bot.js candidateOpts) or `rb:<playerId>` (最终攻势 / 隐秘核心,
//     bot.js bossCandidateOpts) — those two are the only producers of those ids, and the live battles use `n:` / `b:`.
//     The wrapper calls the original `newBattle(opts, options)` with the SAME arguments (including `{preview: true}`, so
//     the preview logger/`resourceNumbers` stay identical), returns its exact return value, and only observes.
//   * On a candidate's battle the wrapper replaces `battle.step` with a forwarding wrapper that counts one step and
//     remembers whether the battle had finished at that point, then calls the original `battle.step` with no change to
//     its arguments, return value or exceptions. That single bit is what separates "the battle ended by its own rules"
//     (the rehearsal's `complete = battle.finished`) from "the rehearsal force-ended it at the tick cap": both leave
//     `battle.finished === true`, but only a finished fight sets the bit. It is a pure passthrough.
//   * `ps.endPrep` is wrapped per seat to flush the open record for that prep: at that moment `applyPlanSteps` has already
//     placed the winning plan (server/match/botPrep.js prepEnd), so the tool can check the recomputed `winner` against the
//     board actually deployed. Only a read; the wrapper calls the original and returns its value.
//   * Every observation is inside try/catch: a labelling failure can never break the match (it is counted in `problems`).
//   The candidates' battles, their seeds and the scoring are the match's own — no extra Battle is simulated, so the run is
//   bit-identical to `tools/botbench.mjs` for the same seeds (same scheduler, same seeds, same rehearsal parameter).
//
// Determinism: VirtualScheduler + `botSliceMs = Infinity` run the whole match inside a handful of callbacks, so the
// rehearsal's early stop and tick cap (the last one is game-time, not wall-clock) behave exactly as on a real host.

import {
  closeSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync,
  statSync, writeFileSync, writeSync,
} from 'node:fs';
import { createInterface } from 'node:readline';
import { spawn } from 'node:child_process';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { toolVersion } from '../../versions/runtime.mjs';
import { getData } from '../../../server/data.js';
import { Match } from '../../../server/match/Match.js';
import { VirtualScheduler } from '../../../server/match/scheduler.js';
import { RehearsalScore, FA_LEAK_SECONDS } from '../../../server/sim/rehearsal.js';
import { DIRS, DEFAULT_DIR } from '../../../server/sim/dir.js';
import { officialModeId } from '../../../shared/versions.js';
import { runMatch } from '../run-match.mjs';

/** Candidate layouts per prep unless `--rehearsal` says otherwise (the value the direction asks for). */
const DEFAULT_REHEARSAL = 6;
/** Fields a rehearsal candidate is built with: bot.js candidateOpts (`r:`) and bossCandidateOpts (`rb:`). */
const CANDIDATE_FIELD = /^r(b?):(.+)$/;
/** The one row contract this file writes; tools/ai/rl/SCHEMA.md is the reference. */
const SCHEMA = 'sp-teacher/2';
/** Rounds 1–4 are kept but tagged `early`: measured discriminality there is only 15–18 % (NOTES-schema-fix.md). */
const EARLY_LAST_ROUND = 4;
/** A rehearsal candidate's battle is O(100k) steps; 32 children would only add GC pressure to the P-cores. */
const MAX_PROCS = 32;

// ---------------------------------------------------------------------------------------------------------------
// arguments (read by the parent and by every child process alike)

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  // a hyphenated key that silently failed to match its flag re-ran a whole range once; store both spellings
  const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[k] = v;
  opt[camel] = v;
}

const configs = String(opt.configs || 'solo:FUNNY').split(',').map((s) => {
  const [mode, d] = s.split(':');
  const solo = mode === 'solo';
  return {
    name: s,
    mode: solo ? 'solo' : 'coop',
    players: solo ? 1 : Math.max(1, Math.min(4, Number(mode.replace('coop', '')) || 4)),
    difficulty: /^mode_/.test(String(d)) ? String(d) : String(d || 'NORMAL').toUpperCase(),
  };
});
const seeds = Math.max(1, Number(opt.seeds) || 20);
const seed0 = Number(opt.seed) || 1;
const rehearsal = opt.rehearsal != null && opt.rehearsal !== true
  ? Math.max(0, Math.min(8, Math.floor(Number(opt.rehearsal) || 0)))
  : DEFAULT_REHEARSAL;
const outFile = resolve(process.cwd(), typeof opt.out === 'string' ? opt.out : 'tools/ai/rl/out/teacher.jsonl');
const partsDir = resolve(process.cwd(), typeof opt.partsDir === 'string' ? opt.partsDir : dirname(outFile));
const tag = typeof opt.tag === 'string' ? opt.tag : basename(outFile).replace(/\.jsonl$/i, '');
const quiet = !!opt.quiet;
const child = !!opt.child;
const botId = typeof opt.bot === 'string' ? opt.bot : 'legacy';
/** `--jobs` used to select worker THREADS inside one process; it is accepted as a deprecated alias of `--procs`. */
const procs = Math.max(1, Math.min(MAX_PROCS, Math.trunc(Number(opt.procs ?? opt.jobs) || 1)));
const mergeOnly = !!opt.mergeOnly;
/** `--debug-board`: print the applied board against the candidate layouts when the capture-time check disagrees. */
const debugBoard = !!opt.debugBoard;
const wallOverride = opt.wallSeconds != null && opt.wallSeconds !== true && Number.isFinite(Number(opt.wallSeconds))
  ? Number(opt.wallSeconds) : null;

/** `--bot adaptive` (or ioleta-adaptive) caps a rehearsal with `stage`/`tickBudget`, which changes who is scored. */
const ADAPTIVE_BOT = /adaptive/i.test(botId);
if (ADAPTIVE_BOT) {
  process.stderr.write(`teacher: WARNING --bot ${botId} bounds the rehearsal (stage/tickBudget): \`scored\` and `
    + '`truncated` assume an unbounded rehearsal (the legacy bot), so treat them as approximate.\n');
}

// ---------------------------------------------------------------------------------------------------------------
// label capture: observe the match's own rehearsal, never re-run it

/** Counted leaks of one player in a battle result (server/sim/rehearsal.js rehearsalLeaks' rule). */
const countedLeaks = (pp) => (Array.isArray(pp && pp.leaked) ? pp.leaked.filter((l) => l && l.counted !== false).length : 0);

/**
 * A damage total the sim accumulates in float; keep the engine's exact comparison value (`Math.max(0, Number(x) || 0)`)
 * instead of rounding it. A boss pool that every candidate empties ends at the same integer, and the candidates then
 * differ only in the last bits of the float sum — rounding to 3 decimals (as v1 did) collapsed exactly the tiebreak
 * that picked the winner (measured: 1 row in 123 probe rows).
 */
const leaderDamage = (pp) => { const n = Number(pp && pp.bossDamage); return Number.isFinite(n) && n > 0 ? n : 0; };

/** A facing as an index into DIRS (the encoding tools/ai/rl/obs.mjs uses), never a string. */
const dirIndex = (d) => { const i = DIRS.indexOf(d); return i >= 0 ? i : DIRS.indexOf(DEFAULT_DIR); };

/** Σ IN_BATTLE layer gains — the engine's own expression (server/sim/rehearsal.js RehearsalScore.note). */
const layerSum = (pp) => Object.values((pp && pp.layerGains) || {}).reduce((s, n) => s + (Number(n) || 0), 0);

/** The per-bond map as plain numbers; JSON cannot carry a non-finite number, so those entries are dropped. */
function layerMap(pp) {
  const src = pp && pp.layerGains;
  const out = {};
  if (!src || typeof src !== 'object') return out;
  for (const [k, v] of Object.entries(src)) {
    const n = Number(v);
    if (Number.isFinite(n)) out[k] = n;
  }
  return out;
}

/** `battle.result()` may throw on a half-built battle; a throwing result is no result. */
function safeResult(battle) {
  try { return battle && typeof battle.result === 'function' ? battle.result() : null; } catch { return null; }
}

/**
 * Captures one match's rehearsals. Each closed prep becomes one row, appended immediately through `write` (so a killed
 * process keeps every finished row). The counters that are NOT part of the contract stay here.
 */
class RehearsalTeacher {
  constructor(m, write) {
    this.m = m;
    this.write = write;
    this.live = new Map();
    this.problems = [];
    this.labels = [];
    this.rows = 0;
    this.checks = { match: 0, mismatch: 0, ambiguous: 0, inconclusive: 0 };
    this.bossRound = m.gd ? m.gd.bossRound : null;
    this.hiddenRound = m.gd ? m.gd.hiddenRound : null;
    this.install();
  }

  install() {
    const m = this.m;
    const newBattle = m.newBattle.bind(m);
    m.newBattle = (opts, options) => {
      const battle = newBattle(opts, options);
      try { this.consider(opts, battle); } catch (e) { this.problems.push(`capture: ${e && e.message}`); }
      return battle;
    };
    for (const ps of m.players.values()) {
      const endPrep = ps.endPrep.bind(ps);
      ps.endPrep = () => {
        try { this.flush(ps.playerId); } catch (e) { this.problems.push(`flush: ${e && e.message}`); }
        return endPrep();
      };
    }
  }

  /** A rehearsal candidate was built: open its prep's record and start counting its steps. */
  consider(opts, battle) {
    const fid = opts && typeof opts.fieldId === 'string' ? opts.fieldId : '';
    const match = CANDIDATE_FIELD.exec(fid);
    if (!match || !battle) return;
    const playerId = match[2];
    const ps = this.m.players.get(playerId);
    if (!ps || ps.playerId !== playerId) return;
    const key = `${this.m.round}:${playerId}`;
    let group = this.live.get(key);
    if (!group) {
      group = {
        round: this.m.round, seat: ps.seat, playerId,
        // opts.kind is the engine's own boss-field flag ('boss' / 'hidden' / 'normal'), the one RehearsalScore reads;
        // the two round numbers below say WHICH round it was
        kind: typeof opts.kind === 'string' ? opts.kind : null,
        state: this.snapshot(ps), candidates: [],
      };
      this.live.set(key, group);
    }
    // the layout this candidate really fights with: the own seat's battle input (server/match/player/round.js
    // battleInput), i.e. the detached planned board resolved to units — the plan itself never leaves bot.js.
    const own = (Array.isArray(opts.players) ? opts.players.find((p) => p && p.playerId === playerId) : null) || null;
    const units = [];
    for (const u of own && Array.isArray(own.units) ? own.units : []) {
      if (!u || u.kind !== 'chess' || !Number.isInteger(u.uid)) continue;
      units.push([u.uid, u.row, u.col, dirIndex(u.dir)]);
    }
    const candidate = { units, battle, steps: 0, fin: !!battle.finished, wasFin: !!battle.finished };
    // pure passthrough: one boolean per step (was the battle finished?) is all that is needed to tell the rehearsal's
    // `complete` apart from a force-ended candidate after the fact
    const step = battle.step.bind(battle);
    battle.step = (...args) => {
      const r = step(...args);
      candidate.steps += 1;
      candidate.fin = !!battle.finished;
      return r;
    };
    group.candidates.push(candidate);
  }

  snapshot(ps) {
    try { return ps.privateView(); } catch (e) { this.problems.push(`state: ${e && e.message}`); return null; }
  }

  /** Close the open record(s) of one seat (its prep ended) or of every seat (the match ended). */
  flush(playerId = null) {
    for (const [key, group] of [...this.live]) {
      if (playerId != null && group.playerId !== playerId) continue;
      this.live.delete(key);
      try { this.finalize(group); } catch (e) { this.problems.push(`finalize: ${e && e.message}`); }
    }
  }

  finalize(group) {
    const playerId = group.playerId;
    const score = new RehearsalScore(playerId);
    const bossField = group.kind === 'boss' || group.kind === 'hidden';
    const candidates = [];
    for (let i = 0; i < group.candidates.length; i++) {
      const c = group.candidates[i];
      const result = safeResult(c.battle);
      const pp = result && result.perPlayer ? result.perPlayer[playerId] : null;
      const synthetic = !!(result && result.synthetic);
      // the rehearsal's own `complete = battle.finished` at the end of the step loop: true for a fight that ended by its
      // own rules, false for one the rehearsal force-ended at the cap (or abandoned at the early stop)
      const complete = c.wasFin || c.fin;
      const ended = !!(c.battle && c.battle.finished);
      // RehearsalScore.note() decides on a candidate that finished (own rules, or the cap's forceEnd) and has a real
      // result; the early stop abandons one before either. The teacher runs the rehearsal unbounded (stage 0, no
      // tickBudget) — the `legacy` bot's configuration — so this mirrors the engine exactly.
      const scored = ended && !synthetic && !!pp;
      if (scored) { try { score.note(c.battle, i); } catch { /* not a comparable candidate */ } }
      this.labels.push(complete ? 'complete' : scored ? 'cap' : 'stop');
      candidates.push({
        units: c.units,
        leaks: pp ? countedLeaks(pp) : 0,
        leaderDmg: pp ? leaderDamage(pp) : 0,
        kills: pp && Number.isFinite(Number(pp.killed)) ? Number(pp.killed) : 0,
        layerGains: layerMap(pp),
        layers: pp ? layerSum(pp) : 0,
        complete,
        // "stop": abandoned before the battle could end → the engine never ranked it, every number is a bound.
        // "cap": the rehearsal force-ended it → the engine ranked it with exactly these lower-bound numbers.
        truncated: complete ? null : (scored ? 'cap' : 'stop'),
        scored,
      });
    }
    if (!candidates.length) return;
    const winner = score.index;
    this.checks[this.verify(group, winner)] += 1;
    const round = group.round;
    const row = {
      schema: SCHEMA,
      matchSeed: this.m.seed,
      round,
      roundBand: round <= EARLY_LAST_ROUND ? 'early' : 'main',
      seat: group.seat,
      rule: bossField ? 'boss' : 'normal',
      bossRound: this.bossRound != null && round === this.bossRound,
      hiddenRound: this.hiddenRound != null && round === this.hiddenRound,
      state: group.state,
      candidates,
      winner,
    };
    this.write(row);
    this.rows += 1;
  }

  /**
   * Independent check of `winner`: the plan the prep applied is on the live board by now (applyPlanSteps ran before
   * prepEnd), so the board must equal exactly one candidate's layout. `ambiguous` = two candidates share the board's
   * layout; `inconclusive` = the board cannot be compared (no chess, or a piece the candidates never named).
   */
  verify(group, winner) {
    const ps = this.m.players.get(group.playerId);
    if (!ps || !ps.board || typeof ps.board.entries !== 'function') return 'inconclusive';
    const board = new Map();
    for (const [k, p] of ps.board) if (p && p.kind === 'chess') board.set(p.uid, k);
    if (!board.size) return 'inconclusive';
    const named = new Set();
    for (const c of group.candidates) for (const u of c.units) named.add(u[0]);
    if (!named.size) return 'inconclusive';
    for (const uid of board.keys()) if (!named.has(uid)) return 'inconclusive'; // a piece no candidate describes
    let found = -1;
    for (let i = 0; i < group.candidates.length; i++) {
      const same = group.candidates[i].units.every(([uid, row, col]) => board.get(uid) === `${row},${col}`);
      if (!same) continue;
      if (found >= 0) return 'ambiguous';
      found = i;
    }
    if (found !== winner && debugBoard) {
      const boardText = [...board].map(([uid, k]) => `${uid}@${k}`).join(' ');
      const candText = group.candidates.map((c, i) => `[${i}] ${c.units.map((u) => `${u[0]}@${u[1]},${u[2]}/${u[3]}`).join(' ')}`).join(' | ');
      process.stderr.write(`teacher: board mismatch seed=${this.m.seed} round=${group.round} seat=${group.seat} `
        + `winner=${winner} matched=${found}\n  board: ${boardText}\n  cands: ${candText}\n`);
    }
    if (found < 0) return 'mismatch';
    return found === winner ? 'match' : 'mismatch';
  }
}

// ---------------------------------------------------------------------------------------------------------------
// one seeded match (same setup as tools/botbench.mjs)

let dataCache = null;
const gameData = () => (dataCache ||= getData({ log: { warn() {}, error() {}, info() {} } }));

async function runOne(cfg, seed, write) {
  const data = gameData();
  const modeId = officialModeId(data.config, cfg.mode, cfg.difficulty);
  if (!modeId) throw new RangeError(`${cfg.name}: no ${cfg.mode} mode ${cfg.difficulty} in ${toolVersion}`);
  const difficulty = data.config.modes[modeId].difficulty;
  const sched = new VirtualScheduler();
  const seats = [];
  for (let i = 0; i < cfg.players; i++) seats.push({ seat: i, playerId: `ai_${i}`, name: `AI-${i + 1}`, isBot: true, connected: true });
  let summary = null;
  const errors = [];
  const log = { info() {}, debug() {}, warn() {}, error: (...a) => errors.push(a.map(String).join(' ')) };
  const m = new Match({
    roomCode: 'TEACH', mode: cfg.mode, difficulty, modeId, seats, seed, data, log, scheduler: sched,
    botRehearsal: rehearsal, botStrategy: botId, botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  const teacher = new RehearsalTeacher(m, write);
  const t0 = performance.now();
  m.start();
  await runMatch(m, () => summary != null, { maxSteps: 5e6 });
  if (!summary) errors.push('match did not end');
  const ms = performance.now() - t0;
  teacher.flush();
  const rec = {
    config: cfg.name, seed, samples: teacher.rows, ms, errors: errors.length + m.errorCount,
    errorMessages: errors.length ? errors : undefined,
    matchErrors: m.errors.length ? m.errors : undefined,
    labels: teacher.labels, checks: teacher.checks, problems: teacher.problems,
    victory: !!(summary && summary.victory), roundsPassed: summary ? summary.roundsPassed : 0,
  };
  m.dispose();
  return rec;
}

// ---------------------------------------------------------------------------------------------------------------
// running matches: every row is appended as soon as its prep closes

/**
 * Run the task list in this process, one match at a time, appending rows to `file`. Also writes `<file>.stats.json'`
 * (the per-run counters that are not part of the contract), so the parent can report the whole export.
 */
async function runTasks(tasks, file) {
  mkdirSync(dirname(file), { recursive: true });
  const fd = openSync(file, 'w');
  let rows = 0;
  const write = (row) => { writeSync(fd, `${JSON.stringify(row)}\n`); rows += 1; };
  const runs = [];
  const t0 = performance.now();
  try {
    for (const [cfg, seed] of tasks) {
      const rec = await runOne(cfg, seed, write);
      runs.push(rec);
      if (!quiet) {
        process.stderr.write(`${rec.config} seed ${rec.seed}: ${rec.victory ? 'WIN ' : 'loss'} rounds ${rec.roundsPassed} · `
          + `${rec.samples} samples · ${Math.round(rec.ms)} ms${rec.errors ? ` · ${rec.errors} errors` : ''}\n`);
      }
    }
  } finally {
    closeSync(fd);
  }
  const seconds = (performance.now() - t0) / 1000;
  const stats = {
    file, rows, seconds,
    runs: runs.map((r) => ({
      config: r.config, seed: r.seed, samples: r.samples, ms: Math.round(r.ms), victory: r.victory,
      roundsPassed: r.roundsPassed, errors: r.errors, labels: countLabels(r.labels), checks: r.checks,
    })),
    labels: countLabels(runs.flatMap((r) => r.labels)),
    checks: runs.reduce((s, r) => { for (const [k, n] of Object.entries(r.checks)) s[k] = (s[k] || 0) + n; return s; }, {}),
    problems: [...new Set(runs.flatMap((r) => r.problems || []))].slice(0, 20),
    bytes: existsSync(file) ? statSync(file).size : 0,
  };
  writeFileSync(`${file}.stats.json`, `${JSON.stringify(stats)}\n`);
  return stats;
}

const countLabels = (list) => {
  const out = { complete: 0, stop: 0, cap: 0 };
  for (const l of list) out[l] = (out[l] || 0) + 1;
  return out;
};

function readStats(file) {
  try { return JSON.parse(readFileSync(`${file}.stats.json`, 'utf8')); } catch { return null; }
}

/** The whole single-process export: one file, then the summary (and the reproduction table). */
async function runInline() {
  const tasks = [];
  for (const cfg of configs) for (let i = 0; i < seeds; i++) tasks.push([cfg, seed0 + i]);
  const stats = await runTasks(tasks, outFile);
  if (child) {
    console.log(`teacher: part done · ${stats.rows} rows · ${stats.bytes} B · ${stats.seconds.toFixed(1)} s`);
    return;
  }
  const verify = await verifyFile(outFile);
  table({ stats, rows: stats.rows, bytes: stats.bytes, file: outFile, verify });
}

// ---------------------------------------------------------------------------------------------------------------
// process-level orchestration: N children over disjoint contiguous seed ranges, then one merged file

/** The disjoint chunks: contiguous task ranges, so each child owns a short, sequential slice of the export. */
function chunks(n, count) {
  const c = Math.max(1, Math.min(count, n));
  const base = Math.floor(n / c);
  const rem = n % c;
  const out = [];
  let at = 0;
  for (let i = 0; i < c; i++) {
    const len = base + (i < rem ? 1 : 0);
    out.push({ i, first: at, last: at + len - 1, tasks: len });
    at += len;
  }
  return out;
}

const tasks = [];
for (const cfg of configs) for (let i = 0; i < seeds; i++) tasks.push([cfg, seed0 + i]);

const partName = (p) => `${tag}-part${p.i}-s${tasks[p.first][1]}-${tasks[p.last][1]}.jsonl`;
const partFile = (p) => join(partsDir, partName(p));
const partLog = (p) => join(partsDir, 'logs', `${partName(p).replace(/\.jsonl$/, '')}.log`);

/** One child: teacher.mjs itself, single process, its own (contiguous) seed range and its own output file. */
function runChild(p, fd) {
  const first = tasks[p.first];
  const last = tasks[p.last];
  const args = [fileURLToPath(import.meta.url), '--configs', configs[0].name, '--seed', String(first[1]),
    '--seeds', String(last[1] - first[1] + 1), '--procs', '1', '--child', '1', '--out', partFile(p),
    '--parts-dir', partsDir, '--tag', tag, '--bot', botId];
  if (opt.rehearsal != null && opt.rehearsal !== true) args.push('--rehearsal', String(rehearsal));
  // No pipes: the child's stdout and stderr go straight into the log file descriptor (piped stdio is also blocked under
  // a confined Windows sandbox, and a file descriptor keeps the child's writes from being buffered in us).
  const t0 = performance.now();
  return new Promise((done) => {
    const proc = spawn(process.execPath, args, { stdio: ['ignore', fd, fd], windowsHide: true });
    proc.on('error', (e) => done({ ok: false, code: -1, error: String(e && e.message), seconds: (performance.now() - t0) / 1000 }));
    proc.on('exit', (code, signal) => done({ ok: code === 0, code, signal: signal || null, seconds: (performance.now() - t0) / 1000 }));
  });
}

/** Matches the child reported on stderr: teacher prints one line per match with its ms (run-parallel reads it too). */
function readLog(file) {
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { return { matches: 0, ms: 0, wins: 0, rows: 0, errors: 0 }; }
  let matches = 0;
  let ms = 0;
  let wins = 0;
  let rows = 0;
  let errors = 0;
  for (const line of text.split('\n')) {
    const m = /^(?:coop\d*|solo):\S+ seed \d+: (WIN |loss) rounds \d+ · (\d+) samples · (\d+) ms(?: · (\d+) errors)?/.exec(line);
    if (!m) continue;
    matches += 1;
    if (m[1].trim() === 'WIN') wins += 1;
    rows += Number(m[2]);
    ms += Number(m[3]);
    errors += Number(m[4] || 0);
  }
  return { matches, ms, wins, rows, errors };
}

/** Does the file end with a newline? A killed process can leave one partial line; the merge must not read it as a row. */
function endsWithNewline(file) {
  try {
    const size = statSync(file).size;
    if (!size) return true;
    const fd = openSync(file, 'r');
    const buf = Buffer.alloc(1);
    try { readSync(fd, buf, 0, 1, size - 1); } finally { closeSync(fd); }
    return buf[0] === 0x0A;
  } catch { return true; }
}

/**
 * Merge part files line by line into `--out`, in chunk order (each child wrote its matches sequentially and the chunks
 * are contiguous, so the result is ordered by (matchSeed, round, seat) without a global sort). Duplicate keys are
 * refused; a file whose last line is not newline-terminated loses that line with a warning.
 */
async function mergeParts(entries) {
  const merged = { rows: 0, bytes: 0, badLines: [], duplicates: 0, matchSeeds: 0, parts: [] };
  const tmp = `${outFile}.tmp`;
  const fd = openSync(tmp, 'w');
  const seen = new Set();
  const seeds = new Set();
  try {
    for (const e of entries) {
      const file = join(partsDir, e.name);
      const info = { i: e.i, file: e.name, rows: 0, bytes: existsSync(file) ? statSync(file).size : 0, present: existsSync(file) };
      merged.parts.push(info);
      if (!info.present) continue;
      const complete = endsWithNewline(file);
      if (!complete) merged.badLines.push(`${e.name}: does not end with a newline — its last line is discarded`);
      let pending = null;
      const consume = (line) => {
        if (!line.trim()) return;
        let row;
        try { row = JSON.parse(line); } catch { merged.badLines.push(`${e.name}: unparsable line (${line.length} B) discarded`); return; }
        const key = `${row.matchSeed}:${row.round}:${row.seat}`;
        if (seen.has(key)) { merged.duplicates += 1; return; }
        seen.add(key);
        seeds.add(row.matchSeed);
        const text = `${line}\n`;
        writeSync(fd, text);
        merged.rows += 1;
        merged.bytes += Buffer.byteLength(text);
        info.rows += 1;
      };
      for await (const line of createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
        if (pending !== null) consume(pending);
        pending = line;
      }
      // the very last line of the file: only a newline-terminated one was fully written
      if (pending !== null && complete) consume(pending);
    }
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, outFile);
  merged.matchSeeds = seeds.size;
  return merged;
}

/** The summary table of one export (or one merge). */
function table({ stats, rows, bytes, file, verify, merged }) {
  const f1 = (x) => (Number.isFinite(Number(x)) ? Number(x) : 0).toFixed(1);
  const labels = stats ? stats.labels : { complete: 0, stop: 0, cap: 0 };
  const nLabels = (labels.complete || 0) + (labels.stop || 0) + (labels.cap || 0);
  const checks = (stats && stats.checks) || {};
  const runs = (stats && stats.runs) || [];
  const perMatch = runs.map((r) => r.samples);
  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(1)} %` : 'n/a');
  console.log(`teacher: ${runs.length} matches, ${rows} rows → ${file} (${bytes} B)`);
  console.log(`| quantity | value |`);
  console.log(`|---|---|`);
  console.log(`| matches | ${runs.length
    ? `${runs.length} (${runs.reduce((s, r) => s + (r.victory ? 1 : 0), 0)} won, ${runs.reduce((s, r) => s + (r.errors || 0), 0)} reported errors)`
    : `${merged ? merged.matchSeeds : 0} distinct matchSeed in the merged file (nothing was run in this process)`} |`);
  if (perMatch.length) console.log(`| rows per match | mean ${f1(mean(perMatch))}, min ${Math.min(...perMatch)}, max ${Math.max(...perMatch)} |`);
  console.log(`| rows | ${rows}${merged ? ` (R5+ ${merged.rowsMain}, boss rounds ${merged.rowsByRule.boss})` : ''} |`);
  if (merged) console.log(`| candidates per row | ${merged.candidatesPerRow} |`);
  if (nLabels) {
    console.log(`| truncated candidate labels | ${(labels.stop || 0) + (labels.cap || 0)} / ${nLabels} `
      + `(${pct((labels.stop || 0) + (labels.cap || 0), nLabels)}) |`);
    console.log(`|   stop (early stop, unranked) | ${labels.stop || 0} (${pct(labels.stop || 0, nLabels)}) |`);
    console.log(`|   cap (tick cap, ranked) | ${labels.cap || 0} (${pct(labels.cap || 0, nLabels)}) |`);
  }
  if (Object.keys(checks).length) {
    console.log(`| winner check vs the applied board | match ${checks.match || 0} · mismatch ${checks.mismatch || 0} · `
      + `ambiguous ${checks.ambiguous || 0} · inconclusive ${checks.inconclusive || 0} |`);
  }
  if (verify) {
    console.log(`| winner reproduction, full engine rule | ${pct(verify.agreeFull, verify.rows)} |`);
    console.log(`| winner reproduction, three fields only (pre-v2) | ${pct(verify.agreeThree, verify.rows)} |`);
  }
  console.log(`| JSONL bytes | ${bytes} total, ${rows ? Math.round(bytes / rows) : 0} per row |`);
  const busy = runs.reduce((s, r) => s + (r.ms || 0), 0) / 1000;
  console.log(`| wall time | ${f1(busy)} s of match time${stats ? `, ${f1(stats.seconds)} s in this process` : ''} |`);
  if (merged && merged.badLines.length) console.log(`| merge warnings | ${merged.badLines.length} (see stderr) |`);
  if (stats && stats.problems && stats.problems.length) console.log(`| capture problems | ${stats.problems.length}: ${stats.problems.slice(0, 5).join(' · ')} |`);
}

/** The whole multi-process export: children, then merge, then the manifest and the table. */
async function orchestrate() {
  mkdirSync(join(partsDir, 'logs'), { recursive: true });
  const parts = chunks(tasks.length, procs);
  const startedAt = new Date().toISOString();
  const t0 = performance.now();
  process.stderr.write(`teacher: ${configs.map((c) => c.name).join(',')} seeds ${seed0}..${seed0 + seeds - 1} `
    + `(${tasks.length} matches) as ${parts.length} OS process(es) → ${outFile}\n`);
  const results = new Array(parts.length);
  const fds = parts.map((p) => openSync(partLog(p), 'w'));

  // heartbeat: how many matches the children have reported so far (their logs are one line per match)
  const tick = setInterval(() => {
    let matches = 0;
    let bytes = 0;
    for (const p of parts) {
      matches += readLog(partLog(p)).matches;
      const f = partFile(p);
      if (existsSync(f)) bytes += statSync(f).size;
    }
    const el = (performance.now() - t0) / 1000;
    const rate = el > 0 ? matches / el : 0;
    const left = rate > 0 ? (tasks.length - matches) / rate : 0;
    process.stderr.write(`teacher: ${matches}/${tasks.length} matches (${((100 * matches) / tasks.length).toFixed(1)} %) · `
      + `${(bytes / 2 ** 30).toFixed(2)} GiB · ${Math.round(el)} s elapsed · ETA ${Math.round(left)} s\n`);
  }, 60_000);
  try {
    await Promise.all(parts.map(async (p, i) => {
      const r = await runChild(p, fds[i]);
      const log = readLog(partLog(p));
      results[i] = { ...p, ...r, log, stats: readStats(partFile(p)) };
      process.stderr.write(`teacher: part ${p.i} seeds ${tasks[p.first][1]}..${tasks[p.last][1]} `
        + `${r.ok ? 'done' : `FAILED (exit ${r.code}${r.signal ? ` ${r.signal}` : ''}${r.error ? ` ${r.error}` : ''})`}`
        + ` · ${log.matches} matches · ${log.rows} rows · ${r.seconds.toFixed(1)} s\n`);
    }));
  } finally {
    clearInterval(tick);
    for (const fd of fds) { try { closeSync(fd); } catch { /* already closed */ } }
  }
  const wall = (performance.now() - t0) / 1000;
  const merged = await mergeParts(parts.map((p) => ({ i: p.i, name: partName(p) })));
  for (const b of merged.badLines) process.stderr.write(`teacher: WARNING ${b}\n`);
  if (merged.duplicates) process.stderr.write(`teacher: WARNING ${merged.duplicates} duplicate row key(s) dropped\n`);
  const failed = results.filter((r) => r && r.ok === false);
  if (failed.length) process.stderr.write(`teacher: ${failed.length} part(s) failed; the merge keeps what exists (rerun their seed ranges with --merge-only)\n`);

  // the whole export's counters: the children's stats sidecars plus the merged rows
  const stats = {
    labels: { complete: 0, stop: 0, cap: 0 },
    checks: {},
    runs: results.filter(Boolean).flatMap((r) => (r.stats ? r.stats.runs : [])),
    problems: [...new Set(results.filter(Boolean).flatMap((r) => (r.stats ? r.stats.problems : [])))].slice(0, 20),
    seconds: wall,
  };
  for (const r of results) {
    const s = r && r.stats;
    if (!s) continue;
    for (const k of Object.keys(stats.labels)) stats.labels[k] += s.labels[k] || 0;
    for (const [k, n] of Object.entries(s.checks || {})) stats.checks[k] = (stats.checks[k] || 0) + n;
  }
  const summary = await summariseMerged(merged);
  const verify = await verifyFile(outFile);
  const manifest = manifestFor({ parts, results, merged, summary, verify, wall, startedAt, timingSource: 'measured' });
  writeManifest(manifest);
  table({ stats, rows: merged.rows, bytes: manifest.bytes, file: outFile, verify, merged: summary });
  if (failed.length) process.exitCode = 1;
}

/** Re-read the merged file once for the manifest: rows per round, per rule, and the order check. */
async function summariseMerged(merged) {
  const rowsByRound = new Map();
  const rowsByRule = { normal: 0, boss: 0 };
  let rowsMain = 0;
  let rowsEarly = 0;
  let cands = 0;
  const badLines = [];
  for (const p of merged.parts) {
    if (!p.present) continue;
    let prev = null;
    for await (const row of eachRow(join(partsDir, p.file), [])) {
      if (prev && (row.matchSeed < prev.matchSeed || (row.matchSeed === prev.matchSeed && (row.round < prev.round
        || (row.round === prev.round && row.seat < prev.seat))))) badLines.push(`${p.file}: rows out of order`);
      prev = row;
      const round = row.round;
      rowsByRound.set(round, (rowsByRound.get(round) || 0) + 1);
      if (row.roundBand === 'main') rowsMain += 1; else rowsEarly += 1;
      rowsByRule[(row.rule === 'boss' || row.bossRound || row.hiddenRound) ? 'boss' : 'normal'] += 1;
      cands += (row.candidates || []).length;
    }
  }
  return {
    rows: merged.rows, rowsMain, rowsEarly, rowsByRule,
    rowsByRound: Object.fromEntries([...rowsByRound.entries()].sort((a, b) => a[0] - b[0])),
    candidates: cands, candidatesPerRow: merged.rows ? Number((cands / merged.rows).toFixed(3)) : 0,
    badLines,
  };
}

function writeManifest(manifest) {
  const file = join(partsDir, `${tag}-manifest.json`);
  writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`| manifest | ${file} (timing: ${manifest.timingSource}) |`);
}

const manifestFor = ({ parts, results, merged, summary, verify, wall, startedAt, timingSource }) => ({
  schema: SCHEMA,
  tool: 'tools/ai/rl/teacher.mjs',
  toolVersion,
  config: configs.length === 1 ? configs[0].name : configs.map((c) => c.name),
  rehearsal,
  bot: botId,
  seedFrom: seed0,
  seedTo: seed0 + seeds - 1,
  matches: tasks.length,
  rows: merged.rows,
  rowsMain: summary.rowsMain,
  rowsEarly: summary.rowsEarly,
  bytes: existsSync(outFile) ? statSync(outFile).size : 0,
  rowsByRound: summary.rowsByRound,
  rowsByRule: summary.rowsByRule,
  candidates: summary.candidates,
  candidatesPerRow: summary.candidatesPerRow,
  truncated: {
    stop: verify && verify.stop != null ? verify.stop : null,
    cap: verify && verify.cap != null ? verify.cap : null,
  },
  procs: parts.length,
  startedAt,
  wallSeconds: wall == null ? null : Number(wall.toFixed(1)),
  timingSource,
  matchesSeenInLogs: results.length ? results.reduce((s, r) => s + (r && r.log ? r.log.matches : 0), 0) : merged.matchSeeds,
  distinctMatchSeeds: merged.matchSeeds,
  wins: results.reduce((s, r) => s + (r && r.log ? r.log.wins : 0), 0),
  errors: results.reduce((s, r) => s + (r && r.log ? r.log.errors : 0), 0),
  winnerCheck: results.reduce((s, r) => {
    for (const [k, n] of Object.entries((r && r.stats && r.stats.checks) || {})) s[k] = (s[k] || 0) + n;
    return s;
  }, {}),
  winnerReproduction: verify ? {
    rows: verify.rows, full: verify.agreeFull, threeField: verify.agreeThree,
    rowsMain: verify.rowsMain, fullMain: verify.agreeFullMain, threeFieldMain: verify.agreeThreeMain,
    layersOnly: verify.agreeNoBoss, bossRuleChangesPick: verify.bossRuleDecided,
  } : null,
  rowsWithThreeFieldTie: verify ? verify.tieThree : null,
  rowsDecidedByLayers: verify ? verify.layersDecided : null,
  badLines: [...summary.badLines, ...merged.badLines],
  parts: merged.parts.map((p) => {
    const r = results.find((x) => x && x.i === p.i);
    return {
      part: p.i, file: p.file, present: p.present, rows: p.rows, bytes: p.bytes,
      ...(r ? { ok: r.ok, seconds: Number(r.seconds.toFixed(1)), matches: r.log.matches } : {}),
    };
  }),
});

/** `--merge-only`: the chunks are the `<tag>-part*` files actually on disk (their names carry the seed ranges), so a
 *  re-merge after a kill never depends on a manifest a previous run may have rewritten. */
async function mergeOnlyRun() {
  const re = new RegExp(`^${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-part(\\d+)-s(\\d+)-(\\d+)\\.jsonl$`);
  const found = [];
  for (const name of existsSync(partsDir) ? readdirSync(partsDir) : []) {
    const m = re.exec(name);
    if (m) found.push({ i: Number(m[1]), name, seedFrom: Number(m[2]), seedTo: Number(m[3]) });
  }
  found.sort((a, b) => a.i - b.i);
  if (!found.length) throw new Error(`--merge-only: no ${tag}-part*.jsonl in ${partsDir}`);
  process.stderr.write(`teacher: merging ${found.length} part file(s), seeds ${found[0].seedFrom}..${found[found.length - 1].seedTo}\n`);
  const t0 = performance.now();
  const merged = await mergeParts(found);
  const wall = (performance.now() - t0) / 1000;
  for (const b of merged.badLines) process.stderr.write(`teacher: WARNING ${b}\n`);
  if (merged.duplicates) throw new Error(`--merge-only: ${merged.duplicates} duplicate (matchSeed, round, seat) key(s): ranges overlap`);
  const stats = { labels: { complete: 0, stop: 0, cap: 0 }, checks: {}, runs: [], problems: [], seconds: 0 };
  const summary = await summariseMerged(merged);
  const verify = await verifyFile(outFile);
  const manifest = manifestFor({
    parts: found, results: [], merged, summary, verify, wall: wallOverride == null ? wall : wallOverride,
    startedAt: null, timingSource: wallOverride == null ? 'measured (merge only)' : 'override (run wall time)',
  });
  writeManifest(manifest);
  table({ stats, rows: merged.rows, bytes: manifest.bytes, file: outFile, verify, merged: summary });
}

// ---------------------------------------------------------------------------------------------------------------
// verifying a dataset from its own rows (the winner reproduction rate the direction asks for)

/** The engine's order over the ROW's fields only — an independent reimplementation of RehearsalScore.note(). */
function winnerFromRow(row, forceNormal = false) {
  const bossField = !forceNormal && (row.rule === 'boss' || !!row.bossRound || !!row.hiddenRound);
  let leaks = Infinity;
  let boss = -Infinity;
  let gain = -Infinity;
  let score = -Infinity;
  let index = 0;
  for (let i = 0; i < row.candidates.length; i++) {
    const c = row.candidates[i] || {};
    if (c.scored === false) continue;
    const lk = Number(c.leaks) || 0;
    const dmg = Math.max(0, Number(c.leaderDmg) || 0);
    const gainC = Number(c.layers) || 0;
    const scoreC = -lk * 1000 + (Number(c.kills) || 0) - i * 0.01;
    if (bossField && leaks < Infinity && (dmg > 0 || boss > 0)) {
      const value = dmg * Math.max(0, 1 - lk / FA_LEAK_SECONDS);
      const best = boss * Math.max(0, 1 - leaks / FA_LEAK_SECONDS);
      if (Math.abs(value - best) > 1e-6) {
        if (value < best) continue;
        leaks = lk; boss = dmg; gain = gainC; score = scoreC; index = i;
        continue;
      }
    }
    const better = lk < leaks
      || (lk === leaks && dmg > boss)
      || (lk === leaks && dmg === boss && gainC > gain)
      || (lk === leaks && dmg === boss && gainC === gain && scoreC > score);
    if (!better) continue;
    leaks = lk; boss = dmg; gain = gainC; score = scoreC; index = i;
  }
  return index;
}

/** The pre-v2 view: leaks, then leader damage, then kills, then the earlier candidate — no layers, no boss rule. */
function winnerFromThreeFields(row) {
  let leaks = Infinity;
  let boss = -Infinity;
  let kills = -Infinity;
  let index = 0;
  for (let i = 0; i < row.candidates.length; i++) {
    const c = row.candidates[i] || {};
    if (c.scored === false) continue;
    const lk = Number(c.leaks) || 0;
    const dmg = Math.max(0, Number(c.leaderDmg) || 0);
    const k = Number(c.kills) || 0;
    const better = lk < leaks || (lk === leaks && dmg > boss) || (lk === leaks && dmg === boss && k > kills);
    if (!better) continue;
    leaks = lk; boss = dmg; kills = k; index = i;
  }
  return index;
}

/** Every consistency rule SCHEMA.md states, checked on one row. Returns the failures. */
function rowViolations(row) {
  const bad = [];
  const cands = Array.isArray(row.candidates) ? row.candidates : [];
  if (row.schema !== SCHEMA) bad.push('schema');
  if (!cands.length) bad.push('candidates');
  if (!Number.isInteger(row.winner) || row.winner < 0 || row.winner >= cands.length) bad.push('winner range');
  for (const c of cands) {
    if (!Array.isArray(c.units)) bad.push('units');
    if (typeof c.leaks !== 'number' || typeof c.kills !== 'number' || typeof c.leaderDmg !== 'number') bad.push('label types');
    if (c.complete !== (c.truncated == null)) bad.push('complete vs truncated');
    if (c.scored !== (c.truncated !== 'stop')) bad.push('scored vs truncated');
    if (!c.layerGains || typeof c.layerGains !== 'object') bad.push('layerGains');
    const sum = Object.values(c.layerGains || {}).reduce((s, n) => s + (Number(n) || 0), 0);
    if (Math.abs(sum - (Number(c.layers) || 0)) > 1e-9) bad.push('layers != Σ layerGains');
  }
  return bad;
}

/** Read a JSONL file line by line; a partial last line is reported, never parsed. */
async function* eachRow(file, badLines) {
  let n = 0;
  for await (const line of createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
    n += 1;
    if (!line.trim()) continue;
    try { yield JSON.parse(line); } catch { badLines.push(n); }
  }
}

/**
 * `--verify FILE`: recompute every row's winner from its own fields — the engine's full rule (the v2 contract), the
 * same rule with the boss-field rule disabled (isolates the layer tiebreak), and the pre-v2 three-field rule — and
 * print the agreement with the recorded `winner`. This is the number that says whether the labels are reproducible; it
 * uses no battle and no engine state.
 */
async function verifyFile(file) {
  const badLines = [];
  const violations = new Map();
  let rows = 0;
  let rowsMain = 0;
  let rowsBoss = 0;
  let cands = 0;
  let unscored = 0;
  let stop = 0;
  let cap = 0;
  let tieThree = 0;
  let agreeFull = 0;
  let agreeNoBoss = 0;
  let agreeThree = 0;
  let agreeFullMain = 0;
  let agreeThreeMain = 0;
  let layersDecided = 0;
  let bossRuleDecided = 0;
  let winnerUnscored = 0;
  let v2 = null;
  for await (const row of eachRow(file, badLines)) {
    rows += 1;
    if (v2 === null) v2 = row.schema === SCHEMA;
    const main = row.roundBand ? row.roundBand === 'main' : Number(row.round) >= 5;
    if (main) rowsMain += 1;
    if (row.rule === 'boss' || row.bossRound || row.hiddenRound) rowsBoss += 1;
    if (v2) for (const v of rowViolations(row)) violations.set(v, (violations.get(v) || 0) + 1);
    const list = Array.isArray(row.candidates) ? row.candidates : [];
    cands += list.length;
    unscored += list.filter((c) => c.scored === false).length;
    for (const c of list) {
      if (c.truncated === 'stop') stop += 1;
      else if (c.truncated === 'cap') cap += 1;
    }
    const scored = list.filter((c) => c.scored !== false);
    if (scored.length && scored.every((c) => (Number(c.leaks) || 0) === (Number(scored[0].leaks) || 0)
      && (Number(c.leaderDmg) || 0) === (Number(scored[0].leaderDmg) || 0)
      && (Number(c.kills) || 0) === (Number(scored[0].kills) || 0))) tieThree += 1;
    if (!(row.winner >= 0 && row.winner < list.length) || list[row.winner].scored === false) winnerUnscored += 1;
    const full = winnerFromRow(row);
    const noBoss = winnerFromRow(row, true);
    const three = winnerFromThreeFields(row);
    if (full === row.winner) agreeFull += 1;
    if (noBoss === row.winner) agreeNoBoss += 1;
    if (three === row.winner) agreeThree += 1;
    if (main && full === row.winner) agreeFullMain += 1;
    if (main && three === row.winner) agreeThreeMain += 1;
    if (noBoss !== three) layersDecided += 1;
    if (full !== noBoss) bossRuleDecided += 1;
  }
  const pct = (a, b) => (b ? `${((100 * a) / b).toFixed(2)} %` : 'n/a');
  console.log(`teacher --verify: ${file}`);
  console.log(`| quantity | value |`);
  console.log(`|---|---|`);
  console.log(`| rows | ${rows} (schema ${v2 ? SCHEMA : 'pre-v2'} · R5+ ${rowsMain} · boss rounds ${rowsBoss}) |`);
  console.log(`| candidates | ${cands} (${(cands / Math.max(rows, 1)).toFixed(2)} per row) |`);
  console.log(`| truncated | stop ${stop} · cap ${cap} · unranked ${unscored} |`);
  console.log(`| rows where the three old fields tie completely | ${tieThree} (${pct(tieThree, rows)}) |`);
  console.log(`| rows where layers alone change the pick | ${layersDecided} (${pct(layersDecided, rows)}) |`);
  console.log(`| rows where the boss rule changes the pick | ${bossRuleDecided} (${pct(bossRuleDecided, rows)}) |`);
  console.log(`| winner reproduction, full engine rule | ${agreeFull} / ${rows} = ${pct(agreeFull, rows)} |`);
  console.log(`|   of which R5+ (the official dataset's range) | ${agreeFullMain} / ${rowsMain} = ${pct(agreeFullMain, rowsMain)} |`);
  console.log(`| winner reproduction, layers but no boss rule | ${agreeNoBoss} / ${rows} = ${pct(agreeNoBoss, rows)} |`);
  console.log(`| winner reproduction, three fields only (pre-v2) | ${agreeThree} / ${rows} = ${pct(agreeThree, rows)} |`);
  console.log(`|   of which R5+ | ${agreeThreeMain} / ${rowsMain} = ${pct(agreeThreeMain, rowsMain)} |`);
  console.log(`| winner not a scored candidate | ${winnerUnscored} |`);
  if (badLines.length) console.log(`| unparsable lines | ${badLines.length} (first at ${badLines.slice(0, 3).join(', ')}) |`);
  if (!v2) console.log(`| contract violations | not checked (pre-v2 rows) |`);
  else if (violations.size) console.log(`| contract violations | ${[...violations].map(([k, n]) => `${k}: ${n}`).join(' · ')} |`);
  else console.log(`| contract violations | none |`);
  return { rows, rowsMain, agreeFull, agreeFullMain, agreeNoBoss, agreeThree, agreeThreeMain, cands, stop, cap, tieThree, layersDecided, bossRuleDecided, badLines, violations };
}

// ---------------------------------------------------------------------------------------------------------------
// entry point

if (procs > 1 && configs.length > 1) {
  throw new Error('--procs > 1 takes ONE config: split the runs per config (one seed range = one column of results)');
}
if (typeof opt.verify === 'string') {
  await verifyFile(resolve(process.cwd(), opt.verify));
} else if (mergeOnly) {
  await mergeOnlyRun();
} else if (procs > 1) {
  await orchestrate();
} else {
  await runInline();
}
