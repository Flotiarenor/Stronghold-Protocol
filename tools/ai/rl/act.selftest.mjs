#!/usr/bin/env node
// tools/ai/rl/act.selftest.mjs — live match self-test of the intent enumerator (tools/ai/rl/act.mjs).
//
// Runs ONE real solo match (solo:FUNNY by default, the bot seat, virtual time, the real simulation — the same setup as
// tools/botbench.mjs) and, at every decision point it can reach:
//   * bot prep start (Match.scheduleBotPrep, called by Match.enterPrep before the bot's own prep runs)
//   * a bot's 机变 turn (Match.scheduleSpBot)
// it enumerates the legal intents and checks the contract:
//   1. SHAPE       every candidate is { type, args, apply }, type ∈ INTENT_TYPES, args a plain object
//   2. DETERMINISM enumerating twice in a row returns the same list (no RNG draw, no mutation)
//   3. SOUNDNESS   at the verification decision points, `apply` is called and
//                  - returns the engine's own result object ({ok:true} | {error, detail?})
//                  - is ACCEPTED for every type whose legality is decidable without running an effect
//                    (buy / refresh / freeze / levelUp / sell / move / equip / destroy / reward / ready / choice);
//                    a rejection there means the enumerator over-approved — the test fails
//                  - leaves collectViolations(m) empty (server/match/invariants.js: the engine's own state check), so
//                    no candidate caused a partial or illegal mutation
//                  `art` is reported separately: the Art's effect (画卷 needs an operator in range, 教鞭 needs no open
//                  choice) is the last word and has no read-only predicate, so a refusal is recorded, not failed.
//   4. DEPTH       after the per-type probes, the test keeps applying the first non-Ready candidate until only Ready
//                  (and effect-decided Art cards) remain, at most --depth steps; that is the measured length of a
//                  greedy decision path inside one prep.
//
// "Decision point" (see NOTES-act.md §4): a state with at least two distinct legal intents. Ready alone is a forced
// state, not a decision point.
//
// Usage:
//   node tools/ai/rl/act.selftest.mjs [--difficulty FUNNY] [--seed 8] [--preps 6] [--verify 2,8] [--depth 8] [--quiet]
//   --difficulty  FUNNY | NORMAL | HARD | ABYSS, or an official solo mode id (default FUNNY; NORMAL/HARD add 机变
//                 rounds, whose draft turn is the `choice` decision point)
//   --seed N      match seed (default 8: a FUNNY match whose bot holds an Art card, so `art` is exercised too;
//                 `--seed 14` shows the queued reward offers, `--seed 1` the plain early game)
//   --preps N     how many prep decision points to print in detail (default 6; all are counted either way)
//   --verify A,B  1-based indices of the observed preps that get the apply-soundness pass (default 2,8)
//   --depth N     greedy apply steps per verification prep (default 8)
//   --stress N    extra `move` probes in the first verification prep (default 0): the move mask is by far the
//                 largest, so the option re-applies its first candidate N times, re-enumerating in between
//   --quiet       only the failure lines and the summary
//
// The test takes one match (a few seconds on the virtual clock) and exits 1 on any contract violation.

import { performance } from 'node:perf_hooks';
import { getData } from '../../../server/data.js';
import { Match } from '../../../server/match/Match.js';
import { VirtualScheduler } from '../../../server/match/scheduler.js';
import { collectViolations } from '../../../server/match/invariants.js';
import { PHASE } from '../../../shared/constants.js';
import { officialModeId } from '../../../shared/versions.js';
import { runMatch } from '../run-match.mjs';
import { enumerateIntents, INTENT_TYPES } from './act.mjs';

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[k] = v;
}
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const seed = Math.max(1, Math.trunc(num(opt.seed, 8)));
const difficulty = String(opt.difficulty ?? 'FUNNY');
const showPreps = Math.max(1, Math.trunc(num(opt.preps, 6)));
const depth = Math.max(0, Math.trunc(num(opt.depth, 8)));
const stress = Math.max(0, Math.trunc(num(opt.stress, 0)));
const verifyPreps = new Set(String(opt.verify ?? '2,8').split(',').map((s) => Math.trunc(Number(s))).filter((n) => Number.isInteger(n) && n > 0));
const quiet = opt.quiet === true;

/** Types whose legality the enumerator decides without running a meta effect. */
const STATIC_TYPES = new Set(['buy', 'refresh', 'freeze', 'levelUp', 'sell', 'move', 'equip', 'destroy', 'reward', 'ready', 'choice']);
const TYPE_LABEL = Object.freeze({ buy: 'buy', refresh: 'refr', freeze: 'frez', levelUp: 'lvl', sell: 'sell', move: 'move', equip: 'equip', art: 'art', destroy: 'destr', reward: 'rew', choice: 'choic', ready: 'ready' });

const problems = [];
const fail = (msg) => { problems.push(msg); console.error('FAIL ' + msg); };

const data = getData({ log: { warn() {}, error() {}, info() {} } });
const modeId = officialModeId(data.config, 'solo', difficulty);
if (!modeId) throw new RangeError(`no solo mode ${difficulty} in this data`);
const modeDifficulty = data.config.modes[modeId].difficulty;

const sched = new VirtualScheduler();
const seats = [{ seat: 0, playerId: 'ai_0', name: 'AI-1', isBot: true, connected: true }];
let summary = null;
const matchErrors = [];
const log = { info() {}, debug() {}, warn() {}, error: (...a) => matchErrors.push(a.map(String).join(' ')) };
const m = new Match({
  roomCode: 'ACTSELF', mode: 'solo', difficulty: modeDifficulty, modeId, seats, seed, data, log, scheduler: sched,
  send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
});

/** observations: one row per decision point (prep start / 机变 turn). */
const observations = [];
/** verification reports: one per verified prep. */
const verifications = [];
const seenPoints = new Set();
let prepIndex = 0;

const signature = (list) => list.map((c) => `${c.type}:${JSON.stringify(c.args)}`).join('|');
const countsOf = (list) => {
  const counts = {};
  for (const type of INTENT_TYPES) counts[type] = 0;
  for (const c of list) counts[c.type] = (counts[c.type] || 0) + 1;
  return counts;
};

/** Contract checks that need no mutation. */
function checkList(ps, kind, list) {
  for (const c of list) {
    if (!c || typeof c !== 'object') { fail(`${kind}: candidate is not an object`); continue; }
    if (!INTENT_TYPES.includes(c.type)) fail(`${kind}: type ${c.type} outside the contract`);
    if (!c.args || typeof c.args !== 'object' || Array.isArray(c.args)) fail(`${kind}: ${c.type} args is not a plain object`);
    if (typeof c.apply !== 'function') fail(`${kind}: ${c.type} has no apply()`);
  }
  const again = enumerateIntents(m, ps);
  if (signature(again) !== signature(list)) fail(`${kind}: enumeration is not deterministic (${list.length} vs ${again.length} candidates)`);
}

/** Apply one candidate and fold the result into `report`; returns the engine result. */
function probe(report, ps, cand, { effectDecided = false } = {}) {
  const step = { type: cand.type, args: cand.args, ok: false, code: null, detail: null };
  report.steps.push(step);
  const before = collectViolations(m);
  if (before.length) {
    report.violations.push(...before.map((v) => `before ${cand.type}: ${v}`));
    fail(`R${m.round} ${cand.type}: the match already violated invariants before the probe: ${before[0]}`);
  }
  let res;
  try {
    res = cand.apply(m, ps);
  } catch (e) {
    step.code = 'THREW';
    step.detail = e && e.message ? e.message : String(e);
    fail(`R${m.round} ${cand.type}: apply() threw: ${step.detail}`);
    return null;
  }
  if (!res || typeof res !== 'object') {
    fail(`R${m.round} ${cand.type}: apply() did not return the engine's result object`);
    return null;
  }
  step.ok = res.ok === true;
  step.code = res.error ?? null;
  step.detail = res.detail ?? null;
  if (!step.ok && !effectDecided) fail(`R${m.round} ${cand.type} ${JSON.stringify(cand.args)}: enumerated as legal but refused (${step.code}${step.detail ? ' ' + step.detail : ''})`);
  const after = collectViolations(m);
  if (after.length) {
    report.violations.push(...after.map((v) => `after ${cand.type}: ${v}`));
    fail(`R${m.round} ${cand.type}: an engine invariant broke: ${after[0]}`);
  }
  return res;
}

/** First candidate of `type` in a FRESH enumeration (the state may have changed by earlier probes). */
function firstOf(ps, type) {
  return enumerateIntents(m, ps).find((c) => c.type === type) || null;
}

/** Greedy path: keep applying the first statically-decided non-Ready candidate until only Ready (or nothing) is left. */
function greedilyApply(ps, report, limit) {
  let applied = 0;
  while (applied < limit) {
    const list = enumerateIntents(m, ps);
    const cand = list.find((c) => c.type !== 'ready' && STATIC_TYPES.has(c.type));
    if (!cand) break;
    const res = probe(report, ps, cand);
    if (!res || !res.ok) break;
    applied++;
  }
  return applied;
}

/** Soundness pass on one prep decision point. */
function verifyPrep(ps, list, index) {
  const report = { kind: 'prep', round: m.round, prepIndex: index, steps: [], greedy: 0, violations: [], candidates: list.length };
  verifications.push(report);
  // one probe per type in contract order (Ready last), each from a fresh enumeration
  for (const type of INTENT_TYPES) {
    if (type === 'ready') continue;
    const cand = firstOf(ps, type);
    if (!cand) continue;
    probe(report, ps, cand, { effectDecided: type === 'art' });
  }
  report.greedy = greedilyApply(ps, report, depth);
  // extra stress on the largest mask: the first legal move, again and again (each from a fresh enumeration)
  report.stress = 0;
  if (stress > 0 && index === Math.min(...verifyPreps)) {
    for (let i = 0; i < stress; i++) {
      const cand = firstOf(ps, 'move');
      if (!cand) break;
      const res = probe(report, ps, cand);
      if (!res || !res.ok) break;
      report.stress++;
    }
  }
  // Ready terminates the prep: probe it last (the bot's own prep of this round will not run any more)
  const ready = firstOf(ps, 'ready');
  if (ready) {
    const res = probe(report, ps, ready);
    // a Ready player still in PREP has no legal prep intent any more (the gate of every handler)
    if (res && res.ok && enumerateIntents(m, ps).length !== 0) fail(`R${m.round}: a Ready player still has legal prep intents`);
  }
}

/** The 机变 turn: a `choice` is the engine's only legal intent and taking it is the bot's own action. */
function verifyDraft(ps, list) {
  const report = { kind: 'sp', round: m.round, prepIndex: null, steps: [], greedy: 0, violations: [], candidates: list.length };
  verifications.push(report);
  const cand = list.find((c) => c.type === 'choice');
  if (cand) probe(report, ps, cand);
}

/** Record a decision point (and verify it when selected). */
function observe(ps, kind) {
  const key = `${kind}:${m.round}:${ps.playerId}`;
  if (seenPoints.has(key)) return;
  seenPoints.add(key);
  const t0 = performance.now();
  const list = enumerateIntents(m, ps);
  const ms = performance.now() - t0;
  checkList(ps, kind, list);
  const counts = countsOf(list);
  const row = { kind, round: m.round, total: list.length, counts, ms, prepIndex: kind === 'prep' ? ++prepIndex : null, decision: list.length >= 2 };
  observations.push(row);
  if (kind === 'prep' && verifyPreps.has(row.prepIndex)) verifyPrep(ps, list, row.prepIndex);
  if (kind === 'sp') verifyDraft(ps, list);
  if (!quiet && row.decision) {
    const touched = INTENT_TYPES.filter((t) => counts[t] > 0).map((t) => `${TYPE_LABEL[t]} ${counts[t]}`).join(' · ');
    console.log(`  ${kind === 'prep' ? `prep R${String(row.round).padStart(2)}` : `机变 R${String(row.round).padStart(2)}`}  ${String(list.length).padStart(5)} legal  ${list.length < 2 ? '(forced)' : ''} ${touched}`);
  }
}

// the two decision points of this environment: a bot's prep and a bot's 机变 turn
const origScheduleBotPrep = m.scheduleBotPrep.bind(m);
m.scheduleBotPrep = (ps, i = 0) => {
  if (m.phase === PHASE.PREP && ps && ps.alive && !ps.ready) observe(ps, 'prep');
  return origScheduleBotPrep(ps, i);
};
const origScheduleSpBot = m.scheduleSpBot.bind(m);
m.scheduleSpBot = () => {
  const ps = m.sp && m.players.get(m.spTurn());
  if (m.phase === PHASE.SP_DRAFT && ps && ps.alive) observe(ps, 'sp');
  return origScheduleSpBot();
};

if (!quiet) {
  console.log(`act.selftest: ${modeId} seed ${seed} (one bot seat, virtual time)`);
  console.log('decision points (enumerated before the bot acts):');
}

let crashed = null;
try {
  m.start();
  const done = () => summary != null;
  const finished = await runMatch(m, done, { maxSteps: 5e6 });
  if (!finished) problems.push('the match did not finish');
} catch (e) {
  crashed = e;
  problems.push(`the match threw: ${e && e.message}`);
}
m.dispose();

// ---- report ---------------------------------------------------------------------------------------------------
if (!quiet) {
  console.log('\nfirst preps in detail (legal intents per type):');
  const head = ['prep', 'round', 'total', ...INTENT_TYPES.map((t) => TYPE_LABEL[t])].map((s) => String(s).padStart(6)).join('');
  console.log(head);
  for (const row of observations.filter((r) => r.kind === 'prep').slice(0, showPreps)) {
    const cells = [row.prepIndex, row.round, row.total, ...INTENT_TYPES.map((t) => row.counts[t])].map((s) => String(s).padStart(6)).join('');
    console.log(cells);
  }
}

const preps = observations.filter((r) => r.kind === 'prep');
const drafts = observations.filter((r) => r.kind === 'sp');
const totals = {};
for (const type of INTENT_TYPES) totals[type] = preps.reduce((s, r) => s + r.counts[type], 0);
const sizes = preps.map((r) => r.total).sort((a, b) => a - b);
const times = observations.map((r) => r.ms).sort((a, b) => a - b);
const pct = (arr, p) => (arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1))] : 0);
const decisions = preps.filter((r) => r.decision);
const forced = preps.filter((r) => !r.decision);
const probeSteps = verifications.flatMap((v) => v.steps);
const staticSteps = probeSteps.filter((s) => STATIC_TYPES.has(s.type));
const effectSteps = probeSteps.filter((s) => !STATIC_TYPES.has(s.type));
const violated = verifications.flatMap((v) => v.violations);

console.log('\nsummary:');
console.log(`  match            : ${summary ? (summary.victory ? 'WIN' : 'loss') + `, rounds passed ${summary.roundsPassed}, LP left ${(summary.players || []).map((p) => p.lp).join('/')}` : 'did not finish'}`);
console.log(`  prep points      : ${preps.length} (decision points ${decisions.length}, forced ${forced.length}); 机变 points: ${drafts.length}`);
console.log(`  branching        : p50 ${pct(sizes, 50)}, p95 ${pct(sizes, 95)}, max ${sizes.length ? sizes[sizes.length - 1] : 0}, min ${sizes.length ? sizes[0] : 0}`);
console.log(`  enumerate cost   : p50 ${pct(times, 50).toFixed(2)} ms, p95 ${pct(times, 95).toFixed(2)} ms, max ${times.length ? times[times.length - 1].toFixed(2) : 0} ms`);
console.log(`  candidates/prep  : ${INTENT_TYPES.filter((t) => totals[t] > 0).map((t) => `${t} ${totals[t]}`).join(', ')}`);
console.log(`  verified probes  : ${probeSteps.length} applies (${staticSteps.length} static, ${effectSteps.length} effect-decided), violations ${violated.length}`);
for (const v of verifications) {
  const ok = v.steps.filter((s) => s.ok).length;
  const refused = v.steps.filter((s) => !s.ok);
  const greedyNote = v.kind === 'prep' ? `, greedy path ${v.greedy}${v.greedy >= depth ? ` (cap ${depth})` : ''}${v.stress ? `, move stress ${v.stress}` : ''}` : '';
  console.log(`  ${v.kind === 'prep' ? `prep #${v.prepIndex} R${v.round}` : `机变 R${v.round}`}: ${v.steps.length} applied, ${ok} accepted${refused.length ? `, refused ${refused.map((s) => s.type + ':' + s.code).join(' ')}` : ''}${greedyNote}`);
}
const engineErrors = matchErrors.length + sched.errors.length;
if (engineErrors) {
  problems.push(`the engine reported ${engineErrors} error(s) (first: ${matchErrors[0] || String(sched.errors[0])})`);
  console.log(`  engine errors    : ${matchErrors.length} log lines, ${sched.errors.length} scheduler throws (first: ${(matchErrors[0] || String(sched.errors[0]))})`);
}
if (problems.length) {
  console.log(`\nFAILED with ${problems.length} problem(s):`);
  for (const p of problems.slice(0, 30)) console.log('  - ' + p);
  process.exitCode = 1;
} else {
  console.log('\nOK: enumeration shape, determinism and the apply-soundness probes all passed.');
}
if (crashed) { console.error(crashed); process.exitCode = 1; }
