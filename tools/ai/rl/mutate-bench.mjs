#!/usr/bin/env node
// tools/ai/rl/mutate-bench.mjs — does widening the bot's candidate set keep making the best layout better?
//
// The bot rehearses ~5–6 candidate layouts per prep and picks the best one by real simulation (server/sim/rehearsal.js).
// This tool takes that very comparison, adds heuristic neighbour layouts of the same candidates, simulates every one of
// them with the real Battle and reports the best-of-N leaks curve: N = the candidates the bot has today, then 8 / 16 /
// 32 / 64. It answers "if the bot had 64 candidates instead of ~6, how much further would the best one fall?" — the
// measurement that decides whether widening the search (a faster scorer, a learned proposer) is where the returns are.
//
// Two proposal policies are measured on the same rows, because they answer different halves of the question:
//   SAMPLE (S)  N−k independent one-edit neighbours, each drawn from a random original candidate. "The bot emits more
//               candidates of the same kind": no feedback between them.
//   GREEDY (G)  iterated local search: k neighbours of the current best, adopt the best if it wins, repeat. "The bot can
//               afford to score neighbours and re-propose": the strongest cheap search it could run on that budget.
// A curve that saturates under S but keeps falling under G means the candidate FAMILY is the limit, not the budget;
// both saturating means the layout space around the bot's plans is exhausted.
//
// Where the layouts and the battles come from — nothing is re-derived by hand:
//   * The match runs exactly as `tools/ai/rl/teacher.mjs` runs it (same seeds, same bot, same rehearsal), and the tool
//     hooks `Match.newBattle` to see each candidate's battle options (`fieldId` `r:<playerId>`, bot.js candidateOpts).
//     Those options ARE the engine's own: this file never rebuilds a wave, a seed, a bounty list or a bond snapshot.
//   * A candidate's layout is the chess list of that input ([uid, row, col, dir] — the JSONL contract). A neighbour
//     re-assigns tiles among the same units, so every piece keeps its items, loadout, potential and skin.
//   * A neighbour's battle is the captured options with ONLY `players[i].units` replaced (re-ordered into the engine's
//     own boardOrder) — everything else (wave, seed, bonds, layers, effects) is the candidate's own. So a re-run of an
//     unchanged captured layout reproduces the rehearsal's battle exactly; the tool reports that agreement as its
//     fidelity check.
//   * LEGALITY is the engine's: `PlayerState._legal(piece, row, col)` (server/match/player/placement.js) on the PREVIEW
//     view of the layout being mutated (`previewPlayer`, server/match/preview.js) — the field's deploy map, the piece's
//     placement class and a summon's owner range all come from there. A neighbour the engine refuses is dropped and
//     counted; a replacement is drawn instead, so every pool slot is a legal, distinct layout.
//   * A substitute operator ("bench") is fielded through the engine's own battle input too: at prep start the tool asks
//     `Match._normalOpts` for the hand pieces' unit records, so a hand chess enters the field with the record
//     `battleInput` gives it. One caveat, measured rather than hidden: the base layout's bond snapshot is kept, so a
//     substituted operator's own faction does not enter the bonds (see NOTES-candidate-ceiling.md).
//   * A battle is stepped to its own end or to the rehearsal cap (`rehearsalCap`) with no early stop, so every candidate
//     is measured by the same rule. The result is the seat's counted leaks, leader damage, kills and layer gains.
//
// Usage:
//   node tools/ai/rl/mutate-bench.mjs [--data FILE] [--outdir D] [--every M] [--max-matches N] [--pool 64]
//                                     [--greedy 8] [--procs 12] [--configs coop1:ABYSS] [--rehearsal 6] [--bot legacy]
//                                     [--pilot ROWS] [--shard i/n] [--quiet]
//   --data        merged teacher JSONL to sample rows from
//                 (default tools/ai/rl/out/coop1-abyss/coop1-abyss-300-merged.jsonl)
//   --every M     take every M-th match seed that has an eligible row (default 12 → ~25 matches / ~150 rows)
//   --max-matches cap the number of matches (cost control)
//   --pool N      candidates per pool (default 64: the largest N measured)
//   --greedy K    neighbours per greedy round (default 8; 0 turns the greedy path off)
//   --procs N     OS processes, one shard each (default 12; never worker_threads)
//   --pilot ROWS  only ROWS rows, one process — the pipeline check before the real run
//
// A row is eligible when its round is 5..13 (R5+, without the Final Assault round, whose ranking rule differs) and its
// preview has 2..7 candidates, so every N > k adds at least one neighbour. That subset's mean candidate count is ~5.5 —
// the number NOTES-teacher.md reports for the whole corpus — so the "today" point of the curve is the real bot.
//
// Files (inside --outdir): plan.json, part<i>.jsonl (one row experiment per line), rows.jsonl (merged),
// curve.json (the aggregates), logs/part<i>.log. Nothing outside --outdir is written.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { getData } from '../../../server/data.js';
import { Match } from '../../../server/match/Match.js';
import { VirtualScheduler } from '../../../server/match/scheduler.js';
import { rehearsalCap } from '../../../server/sim/rehearsal.js';
import { DIRS } from '../../../server/sim/dir.js';
import { FIELD, tileKey } from '../../../server/match/board.js';
import { previewPlayer } from '../../../server/match/preview.js';
import { officialModeId } from '../../../shared/versions.js';
import { runMatch } from '../run-match.mjs';

const HERE = fileURLToPath(import.meta.url);

// ---------------------------------------------------------------------------------------------------------------
// arguments (both spellings, as run-parallel.mjs does: a hyphenated key that silently misses its flag is a trap)

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[k] = v;
  opt[camel] = v;
}
const num = (v, d) => (v == null || v === true ? d : Number(v));
const dataFile = resolve(process.cwd(), typeof opt.data === 'string' ? opt.data
  : 'tools/ai/rl/out/coop1-abyss/coop1-abyss-300-merged.jsonl');
const outdir = resolve(process.cwd(), typeof opt.outdir === 'string' ? opt.outdir : 'tools/ai/rl/out/ceiling');
const every = Math.max(1, Math.trunc(num(opt.every, 12)));
const maxMatches = Math.max(0, Math.trunc(num(opt.maxMatches, 0)));
const poolSize = Math.max(8, Math.trunc(num(opt.pool, 64)));
const greedyK = Math.max(0, Math.trunc(num(opt.greedy, 8)));
const procs = Math.max(1, Math.min(12, Math.trunc(num(opt.procs, 12))));
const rehearsal = Math.max(1, Math.min(8, Math.trunc(num(opt.rehearsal, 6))));
const bot = typeof opt.bot === 'string' ? opt.bot : 'legacy';
const seed0 = Math.trunc(num(opt.seed, 1));
const pilotRows = opt.pilot != null && opt.pilot !== true ? Math.max(1, Math.trunc(Number(opt.pilot) || 1)) : 0;
const shard = typeof opt.shard === 'string' ? opt.shard : null;
const configs = String(opt.configs || 'coop1:ABYSS');
const quiet = !!opt.quiet;

/** R5+ without the Final Assault round (whose ranking rule and truncation differ, NOTES-abyss-signal.md §6.4). */
const ROUND_MIN = 5;
const ROUND_MAX = 13;
/** The N points of the curve (beyond the "today" point, which is the row's own candidate count k). */
const N_GRID = [8, 16, 32, 64];
/** The four mutation classes; `dir` is the fallback because the engine never restricts a facing. */
const MUT_TYPES = ['swap', 'move', 'dir', 'bench'];
const PLAN_FILE = join(outdir, 'plan.json');
const rowsFile = join(outdir, 'rows.jsonl');
const curveFile = join(outdir, 'curve.json');
const say = (s) => { if (!quiet) process.stderr.write(`${s}\n`); };

// ---------------------------------------------------------------------------------------------------------------
// the sample: which (matchSeed, round, seat) rows, taken from the teacher JSONL

/** Eligible rows grouped by match — the unit of cost is a match (~11 s), so the sample is drawn per match. */
function eligibleRows(records) {
  const byMatch = new Map();
  for (const r of records) {
    const k = r.candidates.length;
    if (r.round < ROUND_MIN || r.round > ROUND_MAX || k < 2 || k > 7) continue;
    if (!byMatch.has(r.matchSeed)) byMatch.set(r.matchSeed, []);
    byMatch.get(r.matchSeed).push({
      matchSeed: r.matchSeed, round: r.round, seat: r.seat, k,
      recorded: r.candidates.map((c) => ({ leaks: c.leaks, leaderDmg: c.leaderDmg, kills: c.kills, complete: !!c.complete })),
    });
  }
  return byMatch;
}

function buildPlan() {
  const records = [];
  for (const line of readFileSync(dataFile, 'utf8').split('\n')) if (line.trim()) records.push(JSON.parse(line));
  const byMatch = eligibleRows(records);
  const seeds = [...byMatch.keys()].sort((a, b) => a - b).filter((s) => (s - seed0) % every === 0);
  const chosen = [];
  const matches = new Set();
  for (const s of seeds) {
    if (maxMatches && !matches.has(s) && matches.size >= maxMatches) break;
    matches.add(s);
    for (const row of byMatch.get(s)) chosen.push(row);
    if (pilotRows && chosen.length >= pilotRows) break;
  }
  const rows = pilotRows ? chosen.slice(0, pilotRows) : chosen;
  return {
    dataFile, every, poolSize, greedyK, rehearsal, bot, configs, seed0,
    matches: [...new Set(rows.map((r) => r.matchSeed))], rows,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// mutations: one-edit neighbours of a layout, legality judged by the engine

/** Deterministic PRNG (mulberry32) — the same seed gives the same neighbours in every process. */
function rng32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const int = (rng, n) => Math.min(n - 1, Math.floor(rng() * n));

/** A layout's signature: the unit → tile/face assignment (bot.js distinctPlans' notion of "another candidate"). */
const sig = (units) => units.map((u) => `${u.uid}@${u.row},${u.col}:${u.dir}`).sort().join(' ');

/**
 * One neighbour of `base` ([{uid,row,col,dir}]) judged by the engine's own legality (`legal(uid, r, c)` =
 * `PlayerState._legal` on the preview of this layout).
 *   swap   exchange the tiles of two units
 *   move   move one unit to an empty legal tile
 *   dir    turn one unit
 *   bench  put a hand chess on a fielded one's tile (the fielded one leaves the field: the deployment count is equal)
 * @returns {{ units: object[], type: string, invalid?: string }}
 */
function mutate(base, type, ctx, rng) {
  const n = base.length;
  const { legal, bench } = ctx;
  if (type === 'swap') {
    if (n < 2) return { invalid: 'too-few-units' };
    const i = int(rng, n);
    const j = int(rng, n);
    if (i === j) return { invalid: 'same-unit' };
    const a = base[i];
    const b = base[j];
    if (!legal(a.uid, b.row, b.col)) return { invalid: 'engine-refused-tile' };
    if (!legal(b.uid, a.row, a.col)) return { invalid: 'engine-refused-tile' };
    return { units: base.map((u, t) => (t === i ? { ...b, uid: a.uid } : t === j ? { ...a, uid: b.uid } : u)), type };
  }
  if (type === 'move') {
    const i = int(rng, n);
    const u = base[i];
    const taken = new Set(base.map((x) => tileKey(x.row, x.col)));
    const free = [];
    for (let r = FIELD.r1; r >= FIELD.r0; r--) {
      for (let c = FIELD.c0; c <= FIELD.c1; c++) {
        if (taken.has(tileKey(r, c))) continue;
        if (!legal(u.uid, r, c)) continue;
        free.push([r, c]);
      }
    }
    if (!free.length) return { invalid: 'no-free-legal-tile' };
    const [r, c] = free[int(rng, free.length)];
    return { units: base.map((x, t) => (t === i ? { ...x, row: r, col: c } : x)), type };
  }
  if (type === 'dir') {
    const i = int(rng, n);
    const others = DIRS.filter((d) => d !== base[i].dir);
    const dir = others[int(rng, others.length)];
    return { units: base.map((x, t) => (t === i ? { ...x, dir } : x)), type };
  }
  if (type === 'bench') {
    if (!bench.length) return { invalid: 'no-bench-chess' };
    const fielded = new Set(base.map((u) => u.uid));
    const pool = bench.filter((b) => !fielded.has(b.uid));
    if (!pool.length) return { invalid: 'no-unfielded-bench-chess' };
    const i = int(rng, n);
    const onto = base[i];
    const h = pool[int(rng, pool.length)];
    if (!legal(h.uid, onto.row, onto.col)) return { invalid: 'engine-refused-tile' };
    return {
      units: base.map((x, t) => (t === i ? { uid: h.uid, row: onto.row, col: onto.col, dir: x.dir } : x)),
      type,
    };
  }
  return { invalid: `unknown-type-${type}` };
}

// ---------------------------------------------------------------------------------------------------------------
// one match, with the candidate experiment hooked onto it

let dataCache = null;
const gameData = () => (dataCache ||= getData({ log: { warn() {}, error() {}, info() {} } }));

const countedLeaks = (pp) => (Array.isArray(pp && pp.leaked) ? pp.leaked.filter((l) => l && l.counted !== false).length : 0);
const round3 = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0; };

/** The engine's candidate order (server/sim/rehearsal.js RehearsalScore.note): leaks, leader damage, layers, kills. */
function isBetter(a, b) {
  if (!a || a.invalid) return false;
  if (!b || b.invalid) return true;
  if (a.leaks !== b.leaks) return a.leaks < b.leaks;
  if (a.leaderDmg !== b.leaderDmg) return a.leaderDmg > b.leaderDmg;
  if (a.gain !== b.gain) return a.gain > b.gain;
  if (a.kills !== b.kills) return a.kills > b.kills;
  return false;
}
const argBest = (list) => {
  let best = null;
  let idx = -1;
  for (let i = 0; i < list.length; i++) if (isBetter(list[i], best)) { best = list[i]; idx = i; }
  return { best, idx };
};

/**
 * The row experiment: candidate options in, real battles out. Holds one prep's captured candidates until its prep
 * ends. Installed exactly as teacher.mjs installs its own (an instance wrapper on `Match.newBattle` and on
 * `ps.endPrep`), so the match behaves as it does under teacher.mjs: the tool adds preview battles of its own only after
 * a prep has been decided, and never inside the rehearsal it observes.
 */
class MutantBench {
  /** @param {Map<string, object>} want `${round}:${seat}` → the plan row (for its recorded candidate results) */
  constructor(m, want) {
    this.m = m;
    this.want = want;
    this.live = new Map();
    this.rows = [];
    /** true while the tool runs its own preview battles: their `fieldId` is `x:` and they are never observed */
    this.running = false;
    this.install();
  }

  install() {
    const m = this.m;
    const newBattle = m.newBattle.bind(m);
    m.newBattle = (opts, options) => {
      const battle = newBattle(opts, options);
      try { this.consider(opts); } catch { /* observation only */ }
      return battle;
    };
    for (const ps of m.players.values()) {
      const endPrep = ps.endPrep.bind(ps);
      ps.endPrep = () => {
        try { this.flush(ps); } catch (e) { this.rows.push({ error: String(e && e.message) }); }
        return endPrep();
      };
    }
  }

  /**
   * A rehearsal candidate was built: keep its layout and, once per prep, the options it was built from.
   * The row identity includes the match seed: one process runs several matches, and their rounds repeat.
   */
  consider(opts) {
    // the tool's own preview battles must never be mistaken for a candidate of the prep they came from
    if (this.running) return;
    const fid = opts && typeof opts.fieldId === 'string' ? opts.fieldId : '';
    const match = /^r:(.+)$/.exec(fid);
    if (!match) return;
    const ps = this.m.players.get(match[1]);
    const rowKey = `${this.m.seed}:${this.m.round}:${ps ? ps.seat : null}`;
    if (!ps || !this.want.has(rowKey)) return;
    const pidIdx = Array.isArray(opts.players) ? opts.players.findIndex((p) => p && p.playerId === ps.playerId) : -1;
    if (pidIdx < 0) return;
    const key = `${this.m.seed}:${this.m.round}:${ps.playerId}`;
    let group = this.live.get(key);
    if (!group) {
      group = {
        matchSeed: this.m.seed, round: this.m.round, seat: ps.seat, playerId: ps.playerId, ps, pidIdx,
        cap: rehearsalCap(this.m.wave && this.m.wave.timeLimit), candidates: [],
        bench: this.harvestBench(ps, pidIdx),
      };
      this.live.set(key, group);
    }
    const units = [];
    for (const u of opts.players[pidIdx].units || []) {
      if (!u || u.kind !== 'chess' || !Number.isInteger(u.uid)) continue;
      units.push({ uid: u.uid, row: u.row, col: u.col, dir: u.dir });
    }
    // one template PER candidate: the prep keeps acting between the candidates' constructions (an item equipped, a
    // layer paid), so candidate 5's own options are not candidate 0's — re-running 5 from 0's options would silently
    // measure a different battle (that was the 5 % the fidelity check caught before this line existed)
    group.candidates.push({ units, template: structuredClone(opts) });
  }

  /**
   * The unit records of the hand's chess pieces, as the engine's own battle input writes them (`Match._normalOpts` on
   * this prep's live player state, the same call `candidateOpts` makes). Taken now, while the prep still has its
   * pre-plan state; only the per-piece fields are used, so the probe layout's tiles do not matter.
   */
  harvestBench(ps, pidIdx) {
    const chesses = (Array.isArray(ps.hand) ? ps.hand : []).filter((p) => p && p.kind === 'chess');
    if (!chesses.length) return [];
    const board = new Map();
    let r = FIELD.r1;
    let c = FIELD.c0;
    for (const p of chesses) {
      board.set(tileKey(r, c), { ...p });
      c += 1;
      if (c > FIELD.c1) { c = FIELD.c0; r -= 1; }
    }
    let units = [];
    try {
      const probe = this.m._normalOpts(ps, { preview: true, board });
      units = (probe.players[pidIdx] && probe.players[pidIdx].units) || probe.players[0].units || [];
    } catch { return []; }
    const byUid = new Map();
    for (const u of units) if (u && Number.isInteger(u.uid)) byUid.set(u.uid, u);
    return chesses.map((p) => (byUid.has(p.uid) ? { uid: p.uid, entry: byUid.get(p.uid) } : null)).filter(Boolean);
  }

  /**
   * Close this seat's open prep. teacher.mjs flushes by player for the same reason: the match round can have advanced
   * between the candidate's construction and the prep's end (`ps.endPrep`), so keying the flush on `m.round` would leave
   * a group open and let a later prep's candidates pile into it.
   */
  flush(ps) {
    for (const [key, group] of [...this.live]) {
      if (group.playerId !== ps.playerId) continue;
      this.live.delete(key);
      this.rows.push(this.experiment(group, this.want.get(`${group.matchSeed}:${group.round}:${group.seat}`)));
    }
  }

  /** A prep that never ended still has candidates worth measuring (the match ended mid-prep). */
  flushAll() {
    for (const [key, group] of [...this.live]) {
      this.live.delete(key);
      try { this.rows.push(this.experiment(group, this.want.get(`${group.matchSeed}:${group.round}:${group.seat}`))); } catch (e) {
        this.rows.push({ error: String(e && e.message) });
      }
    }
  }

  /** One prep: re-run its candidates under a uniform protocol, then the SAMPLE pool and a GREEDY chain. */
  experiment(group, wantRow) {
    const ps = group.ps;
    const m = this.m;
    const playerId = group.playerId;
    const rng = rng32(((this.m.seed * 2654435761) ^ (group.round * 40503) ^ (group.seat * 2246822519)) >>> 0);
    const k = group.candidates.length;
    const out = {
      matchSeed: group.matchSeed, round: group.round, seat: group.seat, k, cap: group.cap,
      recorded: wantRow ? wantRow.recorded : null, bench: group.bench.length,
      orig: [], sample: [], greedy: [],
      attempts: {
        attempts: 0, refused: 0, duplicate: 0,
        refusedByType: Object.fromEntries(MUT_TYPES.map((t) => [t, 0])),
        attemptsByType: Object.fromEntries(MUT_TYPES.map((t) => [t, 0])),
      },
    };

    /** The unit record of one uid: the base candidate's own, then the hand's (harvestBench). */
    const entryOf = (template, uid) => {
      for (const u of template.players[group.pidIdx].units || []) if (u && u.uid === uid) return u;
      const b = group.bench.find((x) => x.uid === uid);
      return b ? b.entry : null;
    };

    /** The battle options of a layout: the base candidate's own options with only the unit list replaced. */
    const optsOf = (template, units) => {
      const list = [];
      for (const u of units) {
        const e = entryOf(template, u.uid);
        if (!e) return null;
        list.push({ ...structuredClone(e), row: u.row, col: u.col, dir: u.dir });
      }
      // the engine's own unit order (board.js boardOrder: top row first, then left to right)
      list.sort((a, b) => b.row - a.row || a.col - b.col);
      const opts = structuredClone(template);
      opts.players[group.pidIdx].units = list;
      // not `r:` (a rehearsal candidate) and not `n:` (the live field): the bench's own preview id
      opts.fieldId = `x:${playerId}`;
      return opts;
    };

    /** Simulate one layout exactly as the rehearsal would: step to the battle's own end or to the cap. */
    const run = (units, template) => {
      const t0 = performance.now();
      const fail = (what) => ({ invalid: what, leaks: 0, leaderDmg: 0, kills: 0, gain: 0, complete: false, ms: performance.now() - t0, ticks: 0 });
      const opts = optsOf(template, units);
      if (!opts) return fail('no-unit-record');
      let battle = null;
      this.running = true;
      try {
        battle = m.newBattle(opts, { preview: true });
        if (!battle || typeof battle.step !== 'function') return fail('no-battle');
        let ticks = 0;
        while (!battle.finished && ticks < group.cap) { battle.step(); ticks += 1; }
        const complete = !!battle.finished;
        let pp = null;
        try { const r = battle.result(); pp = r && r.perPlayer ? r.perPlayer[playerId] : null; } catch { /* no result */ }
        if (!pp) return { ...fail('no-result'), complete, ticks };
        return {
          leaks: countedLeaks(pp),
          leaderDmg: round3(pp.bossDamage),
          kills: Number(pp.killed) || 0,
          gain: Object.values(pp.layerGains || {}).reduce((s, v) => s + (Number(v) || 0), 0),
          complete, ticks,
          ms: performance.now() - t0,
        };
      } catch (e) {
        return fail(e && e.message ? `step:${e.message}` : 'step');
      } finally {
        this.running = false;
      }
    };

    // 1. the bot's own candidates, re-run unchanged (the "today" point; its agreement with the recorded leaks is the
    //    pipeline's fidelity check — each candidate with its own options, so the same battle)
    for (const c of group.candidates) out.orig.push(run(c.units, c.template));

    // the engine's legality on a layout: `_legal` of the preview view (the deploy map, the placement class, the marks)
    const pieceOf = (uid) => {
      const loc = typeof ps.find === 'function' ? ps.find(uid) : null;
      return loc && loc.piece ? loc.piece : null;
    };
    const ctxOf = (units) => {
      const board = new Map();
      for (const u of units) {
        const piece = pieceOf(u.uid);
        if (piece) board.set(tileKey(u.row, u.col), { ...piece, dir: u.dir });
      }
      const view = previewPlayer(ps, board);
      return {
        bench: group.bench,
        legal: (uid, r, c) => { const piece = pieceOf(uid); return !!piece && view._legal(piece, r, c); },
      };
    };
    const seen = new Set(group.candidates.map((c) => sig(c.units)));
    /** Draw one valid, distinct neighbour of `base`; the type rotates so every class is represented. */
    const draw = (base, type) => {
      const ctx = ctxOf(base);
      const start = Math.max(0, MUT_TYPES.indexOf(type));
      for (let a = 0; a < 24; a++) {
        const t = MUT_TYPES[(start + a) % MUT_TYPES.length];
        out.attempts.attempts += 1;
        out.attempts.attemptsByType[t] += 1;
        const r = mutate(base, t, ctx, rng);
        if (r.invalid) { out.attempts.refused += 1; out.attempts.refusedByType[t] += 1; continue; }
        const key = sig(r.units);
        if (seen.has(key)) { out.attempts.duplicate += 1; continue; }
        seen.add(key);
        return r;
      }
      return null;
    };

    const target = Math.max(0, poolSize - k);

    // 2. SAMPLE: independent one-edit neighbours, each from a random original candidate
    for (let i = 0; i < target; i++) {
      const base = group.candidates[int(rng, k)];
      const r = draw(base.units, MUT_TYPES[i % MUT_TYPES.length]);
      if (!r) break;
      out.sample.push({ type: r.type, ...run(r.units, base.template) });
    }

    // 3. GREEDY: iterated local search from the best original candidate
    if (greedyK > 0) {
      let cur = null;
      let curCand = null;
      for (let i = 0; i < out.orig.length; i++) {
        if (isBetter(out.orig[i], cur)) { cur = out.orig[i]; curCand = group.candidates[i]; }
      }
      if (curCand) {
        for (let round = 0; round < 64 && out.greedy.length < target; round++) {
          const kids = [];
          for (let i = 0; i < greedyK && out.greedy.length + kids.length < target; i++) {
            const r = draw(curCand.units, MUT_TYPES[(round + i) % MUT_TYPES.length]);
            if (!r) break;
            kids.push({ type: r.type, units: r.units, res: run(r.units, curCand.template) });
          }
          if (!kids.length) break;
          out.greedy.push(...kids.map((c) => ({ type: c.type, ...c.res })));
          const { best, idx } = argBest(kids.map((c) => c.res));
          if (idx >= 0 && isBetter(best, cur)) { cur = best; curCand = { units: kids[idx].units, template: curCand.template }; }
        }
      }
    }
    return out;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// one match (the same setup as teacher.mjs runOne, so the rows are the rows teacher.mjs would have produced)

async function runOne(cfg, seed, want) {
  const data = gameData();
  const modeId = officialModeId(data.config, cfg.mode, cfg.difficulty);
  if (!modeId) throw new RangeError(`${cfg.name}: no ${cfg.mode} mode ${cfg.difficulty}`);
  const difficulty = data.config.modes[modeId].difficulty;
  const sched = new VirtualScheduler();
  const seats = [];
  for (let i = 0; i < cfg.players; i++) seats.push({ seat: i, playerId: `ai_${i}`, name: `AI-${i + 1}`, isBot: true, connected: true });
  let summary = null;
  const errors = [];
  const log = { info() {}, debug() {}, warn() {}, error: (...a) => errors.push(a.map(String).join(' ')) };
  const m = new Match({
    roomCode: 'CEIL', mode: cfg.mode, difficulty, modeId, seats, seed, data, log, scheduler: sched,
    botRehearsal: rehearsal, botStrategy: bot, botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  const bench = new MutantBench(m, want);
  const t0 = performance.now();
  m.start();
  await runMatch(m, () => summary != null, { maxSteps: 5e6 });
  const ms = performance.now() - t0;
  bench.flushAll();
  m.dispose();
  return { seed, ms, rows: bench.rows, errors: errors.length + m.errorCount };
}

const cfg = (() => {
  const [mode, d] = configs.split(':');
  const solo = mode === 'solo';
  return {
    name: configs,
    mode: solo ? 'solo' : 'coop',
    players: solo ? 1 : Math.max(1, Math.min(4, Number(mode.replace('coop', '')) || 4)),
    difficulty: /^mode_/.test(String(d)) ? String(d) : String(d || 'NORMAL').toUpperCase(),
  };
})();

// ---------------------------------------------------------------------------------------------------------------
// shard: run this process's share of the matches, write its part file

if (shard) {
  const [si, sn] = shard.split('/').map(Number);
  const plan = JSON.parse(readFileSync(PLAN_FILE, 'utf8'));
  const mine = plan.matches.filter((_, i) => i % sn === si);
  const want = new Map(plan.rows.filter((r) => mine.includes(r.matchSeed))
    .map((r) => [`${r.matchSeed}:${r.round}:${r.seat}`, r]));
  const lines = [];
  for (const seed of mine) {
    let rec;
    try { rec = await runOne(cfg, seed, want); } catch (e) {
      lines.push(JSON.stringify({ matchSeed: seed, error: `match: ${e && e.message}` }));
      say(`seed ${seed}: match failed: ${e && e.message}`);
      continue;
    }
    for (const row of rec.rows) lines.push(JSON.stringify({ ...row, matchMs: Math.round(rec.ms), matchErrors: rec.errors }));
    say(`seed ${seed}: ${rec.rows.length} row(s) · ${Math.round(rec.ms)} ms${rec.errors ? ` · ${rec.errors} errors` : ''}`);
  }
  writeFileSync(join(outdir, `part${si}.jsonl`), lines.length ? `${lines.join('\n')}\n` : '');
  process.exit(0);
}

// ---------------------------------------------------------------------------------------------------------------
// main: plan → shards → merge → curve

async function main() {
  mkdirSync(join(outdir, 'logs'), { recursive: true });
  const plan = buildPlan();
  if (!plan.matches.length) throw new Error(`no eligible rows in ${dataFile}`);
  writeFileSync(PLAN_FILE, `${JSON.stringify(plan, null, 2)}\n`);
  say(`mutate-bench: ${plan.rows.length} rows / ${plan.matches.length} matches from ${dataFile}`);

  const started = performance.now();
  const shards = Math.max(1, Math.min(procs, plan.matches.length));
  const partFiles = [];
  await Promise.all(Array.from({ length: shards }, (_, i) => new Promise((done) => {
    const fd = openSync(join(outdir, 'logs', `part${i}.log`), 'w');
    partFiles[i] = join(outdir, `part${i}.jsonl`);
    const child = spawn(process.execPath, [HERE, '--shard', `${i}/${shards}`, '--outdir', outdir, '--data', dataFile,
      '--rehearsal', String(rehearsal), '--bot', bot, '--pool', String(poolSize), '--greedy', String(greedyK),
      '--configs', configs, ...(quiet ? ['--quiet'] : [])],
    { stdio: ['ignore', fd, fd], windowsHide: true });
    child.on('error', (e) => { say(`part ${i}: spawn failed: ${e && e.message}`); done(); });
    child.on('exit', (code) => { say(`part ${i}: exit ${code}${code ? ' (FAILED)' : ''}`); done(); });
  })));
  const wall = (performance.now() - started) / 1000;

  const rows = [];
  for (const f of partFiles) {
    if (!existsSync(f)) { say(`WARNING missing ${f}`); continue; }
    for (const line of readFileSync(f, 'utf8').split('\n')) if (line.trim()) rows.push(JSON.parse(line));
  }
  writeFileSync(rowsFile, rows.length ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '');
  const curve = computeCurve(rows, plan);
  curve.wallSeconds = Number(wall.toFixed(2));
  writeFileSync(curveFile, `${JSON.stringify(curve, null, 2)}\n`);
  report(curve);
}

// ---------------------------------------------------------------------------------------------------------------
// the curve

/**
 * Best-of-N over a prefix of a pool: N = candidates considered, best = the engine's argmin among them. The pool is
 * [originals..., proposals...], so N = k is exactly today's bot and every larger N adds proposals.
 */
function prefixBest(pool, N) {
  const take = Math.min(N, pool.length);
  let best = null;
  for (let i = 0; i < take; i++) if (isBetter(pool[i], best)) best = pool[i];
  return best;
}

function computeCurve(rows, plan) {
  const errors = rows.filter((r) => r.error);
  const ok = rows.filter((r) => !r.error);
  /** @type {Record<string, Array<{row: object, curve: Record<number, object|null>, base: object}>>} */
  const paths = {};
  let evaluated = 0;
  let battleMs = 0;
  const matchMsBySeed = new Map();
  const typeStats = Object.fromEntries(MUT_TYPES.map((t) => [t, { proposed: 0, beatsOrig: 0, poolBest: 0, leaksSum: 0, leaksN: 0, complete: 0 }]));
  const attempts = {
    attempts: 0, refused: 0, duplicate: 0,
    refusedByType: Object.fromEntries(MUT_TYPES.map((t) => [t, 0])),
    attemptsByType: Object.fromEntries(MUT_TYPES.map((t) => [t, 0])),
  };
  const fidelity = { compared: 0, agree: 0, recordedComplete: 0, rerunComplete: 0, mismatches: [] };
  const curveRows = [];

  for (const r of ok) {
    if (!Array.isArray(r.orig) || !r.orig.length) continue;
    if (r.matchMs) matchMsBySeed.set(r.matchSeed, r.matchMs);
    for (const t of MUT_TYPES) {
      attempts.attemptsByType[t] += (r.attempts && r.attempts.attemptsByType[t]) || 0;
      attempts.refusedByType[t] += (r.attempts && r.attempts.refusedByType[t]) || 0;
    }
    attempts.attempts += (r.attempts && r.attempts.attempts) || 0;
    attempts.refused += (r.attempts && r.attempts.refused) || 0;
    attempts.duplicate += (r.attempts && r.attempts.duplicate) || 0;
    const k = r.k;
    const orig = r.orig;
    evaluated += orig.length;
    for (const c of orig) battleMs += c.ms || 0;
    const base = prefixBest(orig, k);
    // fidelity: a candidate the rehearsal itself finished must reproduce its recorded leaks exactly
    if (r.recorded) {
      for (let i = 0; i < Math.min(k, r.recorded.length); i++) {
        if (r.recorded[i].complete) {
          fidelity.compared += 1;
          if (r.recorded[i].leaks === orig[i].leaks) fidelity.agree += 1;
          else if (fidelity.mismatches.length < 12) {
            fidelity.mismatches.push({ seed: r.matchSeed, round: r.round, seat: r.seat, index: i, recorded: r.recorded[i].leaks, rerun: orig[i].leaks });
          }
        }
        if (r.recorded[i].complete) fidelity.recordedComplete += 1;
        if (orig[i].complete) fidelity.rerunComplete += 1;
      }
    }
    for (const m of r.sample) { evaluated += 1; battleMs += m.ms || 0; }
    for (const m of r.greedy) { evaluated += 1; battleMs += m.ms || 0; }
    const pools = { sample: orig.concat(r.sample), greedy: orig.concat(r.greedy) };
    // per-type stats: did a proposal of this type beat the best original candidate?
    for (const m of r.sample) {
      const s = typeStats[m.type];
      if (!s) continue;
      s.proposed += 1;
      s.leaksSum += m.leaks;
      s.leaksN += 1;
      if (m.complete) s.complete += 1;
      if (isBetter(m, base)) s.beatsOrig += 1;
    }
    const sPool = pools.sample;
    const sBest = prefixBest(sPool, sPool.length);
    if (sBest && sPool.indexOf(sBest) >= k && typeStats[sBest.type]) typeStats[sBest.type].poolBest += 1;
    const rowOut = {
      matchSeed: r.matchSeed, round: r.round, seat: r.seat, k,
      base: base && { leaks: base.leaks, leaderDmg: base.leaderDmg, kills: base.kills }, paths: {},
    };
    for (const [name, pool] of Object.entries(pools)) {
      const curve = {};
      for (const N of N_GRID) {
        if (pool.length < N) { curve[N] = null; continue; }
        const best = prefixBest(pool, N);
        curve[N] = best && { leaks: best.leaks, leaderDmg: best.leaderDmg, kills: best.kills };
      }
      rowOut.paths[name] = curve;
      (paths[name] = paths[name] || []).push({ curve, base });
    }
    curveRows.push(rowOut);
  }

  const mean = (a) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0);
  const boot = (deltas) => {
    if (!deltas.length) return null;
    const rng = rng32(0x5EED);
    const means = [];
    for (let b = 0; b < 4000; b++) {
      let s = 0;
      for (let i = 0; i < deltas.length; i++) s += deltas[Math.floor(rng() * deltas.length)];
      means.push(s / deltas.length);
    }
    means.sort((a, b) => a - b);
    return [Number(means[Math.floor(0.025 * means.length)].toFixed(4)), Number(means[Math.floor(0.975 * means.length)].toFixed(4))];
  };

  const summary = {};
  const saturation = {};
  for (const [name, list] of Object.entries(paths)) {
    const points = {};
    for (const N of N_GRID) {
      const have = list.filter((x) => x.curve[N]);
      if (!have.length) { points[N] = null; continue; }
      const deltas = have.map((x) => x.curve[N].leaks - x.base.leaks);
      const head = have.filter((x) => x.base.leaks > 0);
      points[N] = {
        rows: have.length,
        meanLeaks: Number(mean(have.map((x) => x.curve[N].leaks)).toFixed(4)),
        meanDelta: Number(mean(deltas).toFixed(4)),
        meanDeltaPct: Number((100 * mean(deltas) / Math.max(1e-9, mean(have.map((x) => x.base.leaks)))).toFixed(2)),
        ci95Delta: boot(deltas),
        improved: deltas.filter((d) => d < 0).length,
        unchanged: deltas.filter((d) => d === 0).length,
        worse: deltas.filter((d) => d > 0).length,
        meanLeaderDmg: Number(mean(have.map((x) => x.curve[N].leaderDmg)).toFixed(2)),
        rowsWithHeadroom: head.length,
        meanDeltaHeadroom: Number(mean(head.map((x) => x.curve[N].leaks - x.base.leaks)).toFixed(4)),
      };
    }
    // per-step (doubling) gains: the paired per-row change between consecutive N points, with its own CI
    const steps = {};
    for (const [from, to] of [[null, 8], [8, 16], [16, 32], [32, 64]]) {
      const have = list.filter((x) => x.curve[to] && (from == null || x.curve[from]));
      if (!have.length) continue;
      const d = have.map((x) => x.curve[to].leaks - (from == null ? x.base.leaks : x.curve[from].leaks));
      steps[`${from == null ? 'k' : from}->${to}`] = {
        rows: have.length,
        meanStep: Number(mean(d).toFixed(4)),
        ci95: boot(d),
        improved: d.filter((v) => v < 0).length,
        unchanged: d.filter((v) => v === 0).length,
        worse: d.filter((v) => v > 0).length,
      };
    }
    summary[name] = { points, steps, rows: list.length, baseMeanLeaks: Number(mean(list.map((x) => x.base.leaks)).toFixed(4)) };
    // saturation: how much of the today→64 gain a smaller N captures, and the first doubling that is inside noise
    const total = -((summary[name].points[64] || summary[name].points[32] || {}).meanDelta || 0);
    const share = {};
    for (const N of N_GRID) if (summary[name].points[N]) share[N] = total > 0 ? Number((summary[name].points[N].meanDelta / -total).toFixed(3)) : null;
    let flatAt = null;
    for (const N of [8, 16, 32]) {
      const st = steps[`${N}->${N * 2}`];
      if (!st || !st.ci95) continue;
      if (st.ci95[0] <= 0 && st.ci95[1] >= 0) { flatAt = N; break; }
    }
    saturation[name] = { totalGain: Number(total.toFixed(4)), shareCaptured: share, firstDoublingInsideNoise: flatAt };
  }

  return {
    config: plan.configs, poolSize: plan.poolSize, greedyK: plan.greedyK, rows: ok.length,
    errors: errors.slice(0, 10), errorCount: errors.length,
    matches: plan.matches.length, seedRange: [Math.min(...plan.matches), Math.max(...plan.matches)],
    totalCandidatesEvaluated: evaluated,
    meanCandidatesPerRow: Number((evaluated / Math.max(1, ok.length)).toFixed(2)),
    battleSeconds: Number((battleMs / 1000).toFixed(1)),
    matchSeconds: Number(([...matchMsBySeed.values()].reduce((s, v) => s + v, 0) / 1000).toFixed(1)),
    wallSeconds: null,
    attempts,
    legalRatio: attempts.attempts ? Number((1 - attempts.refused / attempts.attempts).toFixed(4)) : null,
    duplicateRatio: attempts.attempts ? Number((attempts.duplicate / attempts.attempts).toFixed(4)) : null,
    fidelity: { ...fidelity, agreeRatio: fidelity.compared ? Number((fidelity.agree / fidelity.compared).toFixed(4)) : null },
    typeStats,
    summary,
    saturation,
    rowsDetail: curveRows,
  };
}

function report(curve) {
  const f = (x, d = 2) => (x == null ? 'n/a' : Number(x).toFixed(d));
  console.log(`mutate-bench: ${curve.config} · ${curve.rows} rows / ${curve.matches} matches (seeds ${curve.seedRange.join('..')}) · pool ${curve.poolSize}`);
  console.log('');
  console.log('| quantity | value |');
  console.log('|---|---|');
  console.log(`| candidates evaluated | ${curve.totalCandidatesEvaluated} (${curve.meanCandidatesPerRow}/row) |`);
  console.log(`| battle time / wall | ${f(curve.battleSeconds, 1)} s in battles + ${f(curve.matchSeconds, 1)} s in matches → wall ${f(curve.wallSeconds, 1)} s |`);
  console.log(`| legal mutations | ${f(100 * curve.legalRatio, 2)} % (${curve.attempts.refused} refused of ${curve.attempts.attempts} draws) |`);
  console.log(`| duplicate draws | ${f(100 * curve.duplicateRatio, 2)} % |`);
  console.log(`| fidelity (complete candidate leaks) | ${curve.fidelity.agree}/${curve.fidelity.compared} = ${f(100 * curve.fidelity.agreeRatio, 2)} % |`);
  console.log(`| errors | ${curve.errorCount} |`);
  console.log('');
  for (const [name, s] of Object.entries(curve.summary)) {
    console.log(`### best-of-N leaks — path ${name} (${s.rows} rows, today ${f(s.baseMeanLeaks, 3)})`);
    console.log('| N | mean leaks | Δ vs today | Δ% | CI95 Δ | better/equal/worse | Δ (rows with headroom) |');
    console.log('|---|---|---|---|---|---|---|');
    console.log(`| today (k) | ${f(s.baseMeanLeaks, 3)} | 0 | 0 | — | — | — |`);
    for (const N of N_GRID) {
      const p = s.points[N];
      if (!p) continue;
      console.log(`| ${N} | ${f(p.meanLeaks, 3)} | ${f(p.meanDelta, 3)} | ${f(p.meanDeltaPct, 2)} % | [${f(p.ci95Delta[0], 3)}, ${f(p.ci95Delta[1], 3)}] | ${p.improved}/${p.unchanged}/${p.worse} | ${f(p.meanDeltaHeadroom, 3)} (${p.rowsWithHeadroom}) |`);
    }
    console.log('');
    console.log('doubling steps (paired per row):');
    console.log('| step | mean Δ leaks | CI95 Δ | better/equal/worse |');
    console.log('|---|---|---|---|');
    for (const key of ['k->8', '8->16', '16->32', '32->64']) {
      const st = s.steps[key];
      if (!st) continue;
      console.log(`| ${key} | ${f(st.meanStep, 3)} | [${f(st.ci95[0], 3)}, ${f(st.ci95[1], 3)}] | ${st.improved}/${st.unchanged}/${st.worse} |`);
    }
    console.log('');
  }
  console.log('### mutation types');
  console.log('| type | proposed | beats best-original | is pool best | mean leaks | legal draws |');
  console.log('|---|---|---|---|---|---|');
  for (const t of MUT_TYPES) {
    const s = curve.typeStats[t];
    const at = curve.attempts.attemptsByType[t];
    const rf = curve.attempts.refusedByType[t];
    console.log(`| ${t} | ${s.proposed} | ${s.beatsOrig} (${f(100 * s.beatsOrig / Math.max(1, s.proposed), 1)} %) | ${s.poolBest} | ${f(s.leaksSum / Math.max(1, s.leaksN), 2)} | ${at ? `${f(100 * (1 - rf / at), 1)} %` : 'n/a'} |`);
  }
  console.log('');
  console.log('### saturation');
  for (const [name, s] of Object.entries(curve.saturation)) {
    console.log(`- ${name}: total gain today→64 = ${s.totalGain} leaks · captured at N=8/16/32: ${[8, 16, 32].map((N) => `${N}=${s.shareCaptured[N]}`).join(' · ')} · first doubling inside noise: ${s.firstDoublingInsideNoise ?? 'none'}`);
  }
  if (curve.fidelity.mismatches.length) {
    console.log('');
    console.log(`fidelity mismatches (first ${curve.fidelity.mismatches.length}):`);
    for (const m of curve.fidelity.mismatches) console.log(`  seed ${m.seed} r${m.round} s${m.seat} #${m.index}: recorded ${m.recorded} vs rerun ${m.rerun}`);
  }
}

await main();
