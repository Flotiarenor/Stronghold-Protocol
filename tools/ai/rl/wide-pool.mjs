#!/usr/bin/env node
// tools/ai/rl/wide-pool.mjs — 造「宽候选池」数据集：一个备战 = bot 自己的 k 个候选 + (pool − k) 个一次编辑邻居，
// **每个候选都真跑 Battle**，并把**每个候选的布局**一起写出来。
//
// 为什么要有这个文件（而不是直接用 `mutate-bench.mjs`）：
//   `mutate-bench.mjs` 回答的是「候选数撑到 N 会不会更好」，所以它只写每个候选的**结果**
//   （leaks/leaderDmg/kills/gain），**不写候选的 units 布局**。要评估「网络能不能从池子里挑出值得模拟的 K 个」，
//  打分器必须看得到每个候选「谁站哪、朝哪」—— 没有 units 就一个布局特征都算不出来。
//   机制、抽样、变异、合法性判定、战斗跑法全部**照搬** `mutate-bench.mjs`（见它的文件头注释：合法性走引擎的
//   `PlayerState._legal`，战斗选项真的是引擎自己造的那份，只替换 `players[i].units`），这里只多做两件事：
//     1. 每个候选额外写 `units: [[uid, row, col, dir], ...]`（`SCHEMA.md` §3 的候选布局；`dir` 是引擎自己的
//        字符串 `DIRS[i]`，`py/wide_pool_eval.py --merge` 会按 `DIRS` 的顺序归一化成数字下标 0..3）；
//     2. 只测 SAMPLE 池（不跑 GREEDY）：评估筛选效果只需要一个「无反馈的宽池」。
//   与 `mutate-bench.mjs --pool N --greedy 0` 的池子**逐字节可复现**：同一个 plan.json、同一个
//   `--shard i/n`、同一份 RNG 播种（`(matchSeed, round, seat)`），抽到的变异与跑出的 leaks 必须与它一致
//   （`--verify-against <part>.jsonl` 就是这条自检：逐候选比对 leaks）。
//
// plan.json（由 `tools/ai/rl/py/wide_pool_eval.py --plan` 写）：
//   { matches: [seed...], rows: [{matchSeed, round, seat, k, recorded: [{leaks, leaderDmg, kills, complete}]}],
//     poolSize, rehearsal, bot, configs }
//   `recorded` 是 teacher JSONL 里那条备战的候选结果，用来做**保真校验**（原样重跑 bot 自己的候选，与记录比对）。
//
// 用法：
//   node tools/ai/rl/wide-pool.mjs --shard 0/48 --outdir tools/ai/rl/out/wide-pool --pool 48
//   node tools/ai/rl/wide-pool.mjs --shard 0/48 --outdir ... --verify-against <另一个工具的 part0.jsonl>
// 每个 shard 取 `plan.matches.filter((_, i) => i % n === shard)` 这一段，结束时写 `part<shard>.jsonl`。

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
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
void dirname;
void HERE;

// ---------------------------------------------------------------------------------------------------------------
// arguments（两种拼写都收，与 run-parallel.mjs / mutate-bench.mjs 一致）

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
const outdir = resolve(process.cwd(), typeof opt.outdir === 'string' ? opt.outdir : 'tools/ai/rl/out/wide-pool');
const shard = typeof opt.shard === 'string' ? opt.shard : null;
const verifyAgainst = typeof opt.verifyAgainst === 'string' ? opt.verifyAgainst : null;
const quiet = !!opt.quiet;
/** The four mutation classes; `dir` is the fallback because the engine never restricts a facing. */
const MUT_TYPES = ['swap', 'move', 'dir', 'bench'];
const say = (s) => { if (!quiet) process.stderr.write(`${s}\n`); };

// ---------------------------------------------------------------------------------------------------------------
// mutations：一次编辑邻居，合法性由引擎判定（与 mutate-bench.mjs 逐行相同）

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
 * One neighbour of `base` ([{uid,row,col,dir}]) judged by the engine's own legality.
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
// one match, with the candidate experiment hooked onto it（与 mutate-bench.mjs 相同）

let dataCache = null;
const gameData = () => (dataCache ||= getData({ log: { warn() {}, error() {}, info() {} } }));

const countedLeaks = (pp) => (Array.isArray(pp && pp.leaked) ? pp.leaked.filter((l) => l && l.counted !== false).length : 0);
const round3 = (v) => { const n = Number(v); return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0; };
/** SCHEMA.md §3: the candidate layout is `[uid, row, col, dir]` per fielded chess piece. */
const asLists = (units) => units.map((u) => [u.uid, u.row, u.col, u.dir]);

class WidePoolBench {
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

  /** A rehearsal candidate was built: keep its layout and, once per prep, the options it was built from. */
  consider(opts) {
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
    // one template PER candidate: the prep keeps acting between the candidates' constructions
    group.candidates.push({ units, template: structuredClone(opts) });
  }

  /**
   * The unit records of the hand's chess pieces, as the engine's own battle input writes them (`Match._normalOpts` on
   * this prep's live player state, the same call `candidateOpts` makes).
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

  /** Close this seat's open prep (keyed on the player, because the match round can have advanced). */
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

  /** One prep: re-run its candidates under a uniform protocol, then the SAMPLE pool. */
  experiment(group, wantRow) {
    const ps = group.ps;
    const m = this.m;
    const playerId = group.playerId;
    const rng = rng32(((this.m.seed * 2654435761) ^ (group.round * 40503) ^ (group.seat * 2246822519)) >>> 0);
    const k = group.candidates.length;
    const out = {
      matchSeed: group.matchSeed, round: group.round, seat: group.seat, k, cap: group.cap,
      recorded: wantRow ? wantRow.recorded : null, bench: group.bench.length,
      orig: [], sample: [],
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
    for (const c of group.candidates) out.orig.push({ units: asLists(c.units), ...run(c.units, c.template) });

    // the engine's legality on a layout: `_legal` of the preview view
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
      out.sample.push({ type: r.type, units: asLists(r.units), ...run(r.units, base.template) });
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
    roomCode: 'WIDE', mode: cfg.mode, difficulty, modeId, seats, seed, data, log, scheduler: sched,
    botRehearsal: rehearsal, botStrategy: bot, botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  const bench = new WidePoolBench(m, want);
  const t0 = performance.now();
  m.start();
  await runMatch(m, () => summary != null, { maxSteps: 5e6 });
  const ms = performance.now() - t0;
  bench.flushAll();
  m.dispose();
  return { seed, ms, rows: bench.rows, errors: errors.length + m.errorCount };
}

// ---------------------------------------------------------------------------------------------------------------
// the run: this shard's share of the plan's matches

if (!shard) {
  console.error('need --shard i/n (the plan builder writes plan.json; this file only runs one shard)');
  process.exit(2);
}
const plan = JSON.parse(readFileSync(join(outdir, 'plan.json'), 'utf8'));
const rehearsal = Math.max(1, Math.min(8, Math.trunc(num(opt.rehearsal, plan.rehearsal ?? 6))));
const bot = typeof opt.bot === 'string' ? opt.bot : (plan.bot || 'legacy');
const poolSize = Math.max(8, Math.trunc(num(opt.pool, plan.poolSize ?? 48)));
const configs = String(opt.configs || plan.configs || 'coop1:ABYSS');
mkdirSync(join(outdir, 'logs'), { recursive: true });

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

const [si, sn] = shard.split('/').map(Number);
const mine = plan.matches.filter((_, i) => i % sn === si);
const want = new Map(plan.rows.filter((r) => mine.includes(r.matchSeed))
  .map((r) => [`${r.matchSeed}:${r.round}:${r.seat}`, r]));
const lines = [];
const t0 = performance.now();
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
say(`shard ${si}/${sn}: ${mine.length} match(es) · ${lines.length} row(s) · ${Math.round(performance.now() - t0)} ms`);

// ---------------------------------------------------------------------------------------------------------------
// --verify-against：与另一个工具的 part 文件逐候选比对（同样的池子应该跑出同样的 leaks）

if (verifyAgainst && existsSync(verifyAgainst)) {
  const mineRows = lines.map((l) => JSON.parse(l)).filter((r) => !r.error);
  const theirs = readFileSync(verifyAgainst, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l))
    .filter((r) => !r.error);
  const key = (r) => `${r.matchSeed}:${r.round}:${r.seat}`;
  const theirsByKey = new Map(theirs.map((r) => [key(r), r]));
  let rows = 0;
  let cands = 0;
  let same = 0;
  const diffs = [];
  for (const r of mineRows) {
    const o = theirsByKey.get(key(r));
    if (!o) continue;
    rows += 1;
    const a = [...(r.orig || []), ...(r.sample || [])];
    const b = [...(o.orig || []), ...(o.sample || [])];
    if (a.length !== b.length && diffs.length < 8) diffs.push(`${key(r)}: pool size ${a.length} vs ${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length); i++) {
      cands += 1;
      if (a[i].leaks === b[i].leaks && a[i].complete === b[i].complete) same += 1;
      else if (diffs.length < 8) diffs.push(`${key(r)} #${i}: leaks ${a[i].leaks} vs ${b[i].leaks}`);
    }
  }
  console.log(`verify-against ${verifyAgainst}: ${same}/${cands} candidates identical over ${rows} rows`
    + (diffs.length ? ` · first diffs: ${diffs.join(' · ')}` : ' · no differences'));
  if (cands !== same) {
    for (let i = 0; i < Math.min(2, mineRows.length); i++) {
      const r = mineRows[i];
      console.log(`  row ${key(r)} orig[0].units=${JSON.stringify((r.orig || [])[0]?.units)}`);
    }
  }
}
