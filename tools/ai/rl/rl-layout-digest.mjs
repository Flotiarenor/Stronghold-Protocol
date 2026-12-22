// tools/ai/rl/rl-layout-digest.mjs — numerical digest of the RL-layout env's preview battles, for refactor checks.
//
// For every one of the 96 replayed states, runs 4 layouts (human recorded board, legacy rehearsal board, and two
// deterministic pseudo-random legal layouts) through rl-layout-env.mjs rollout() and stores every metric the env
// exposes (leaks/killed/total/perfect/layerGains/layerGainSum/damageDealt/coins/bossDamage/ticks/reason/finished).
// `--compare a.json b.json` diffs two digests arm by arm and exits 1 on any difference.
//
// Usage: node tools/ai/rl/rl-layout-digest.mjs --out tools/ai/rl/out/rl-layout/digest-baseline.json
//        node tools/ai/rl/rl-layout-digest.mjs --compare baseline.json after.json

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { initEngine, readRecord, buildOpts, makeStateEnv, rollout, DIRS } from './rl-layout-env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out', 'rl-layout');
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}

function compare(aPath, bPath) {
  const A = JSON.parse(fs.readFileSync(aPath, 'utf8')), B = JSON.parse(fs.readFileSync(bPath, 'utf8'));
  let n = 0, diff = 0;
  const arms = Object.keys(A.states);
  for (const k of arms) {
    const sa = A.states[k], sb = B.states[k];
    for (const arm of Object.keys(sa.arms)) {
      n++;
      const ja = JSON.stringify(sa.arms[arm]), jb = JSON.stringify(sb && sb.arms && sb.arms[arm]);
      if (ja !== jb) {
        diff++;
        if (diff <= 10) console.log(`DIFF state ${sa.seed} R${sa.round} ${arm}\n  before ${ja}\n  after  ${jb}`);
      }
    }
  }
  console.log(`digest compare: ${n} state×arm entries, ${diff} differ (${path.basename(aPath)} vs ${path.basename(bPath)})`);
  process.exit(diff ? 1 : 0);
}

if (opt.compare) {
  const [a, b] = String(opt.compare).split(',');
  compare(a, b);
  process.exit(0);
}

const E = await initEngine();
const statesMeta = JSON.parse(fs.readFileSync(path.join(OUT, 'states.json'), 'utf8')).states;
const ref = JSON.parse(fs.readFileSync(path.join(HERE, 'out', 'human-vs-legacy-layout', 'result-8x12.json'), 'utf8'));
const refBy = new Map(ref.states.map((s) => [`${s.seed}:${s.round}`, s]));

function makeRandomLayout(meta, seed, tag) {
  let x = (seed * 2654435761 + tag * 40503) >>> 0;
  const rnd = () => { x = (Math.imul(x, 1664525) + 1013904223) >>> 0; return x / 4294967296; };
  const pieces = meta.pieces.slice();
  for (let i = pieces.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [pieces[i], pieces[j]] = [pieces[j], pieces[i]]; }
  const want = Math.min(meta.cap, 2 + Math.floor(rnd() * Math.max(1, meta.cap - 1)));
  const used = new Set(); const out = [];
  for (const pc of pieces) {
    if (out.length >= want) break;
    const tiles = pc.tiles.filter(([r, c]) => !used.has(`${r},${c}`));
    if (!tiles.length) continue;
    const [r, c] = tiles[Math.floor(rnd() * tiles.length)];
    used.add(`${r},${c}`);
    out.push({ uid: pc.uid, row: r, col: c, dir: DIRS[Math.floor(rnd() * 4)] });
  }
  return out;
}

const digest = { schema: 'sp-rl-layout-digest/1', version: E.DATA && undefined, states: {} };
const t0 = Date.now();
const recCache = new Map();
for (const meta of statesMeta) {
  if (!recCache.has(meta.seed)) { const rec = readRecord(meta.seed); recCache.set(meta.seed, { rec, ctx: buildOpts(meta.seed, rec, E) }); }
  const { rec, ctx } = recCache.get(meta.seed);
  const { env } = makeStateEnv(meta.seed, meta.round, rec, ctx, E);
  const legacy = refBy.get(`${meta.seed}:${meta.round}`).legacy.chess.map((p) => ({ uid: p.uid, row: p.row, col: p.col, dir: p.dir }));
  const arms = {
    human: meta.human.map((p) => ({ uid: p.uid, row: p.row, col: p.col, dir: p.dir })),
    legacy,
    rand1: makeRandomLayout(meta, meta.idx, 1),
    rand2: makeRandomLayout(meta, meta.idx, 2),
  };
  const out = {};
  for (const [arm, placements] of Object.entries(arms)) {
    const r = rollout(env, placements);
    if (r.error) { console.error(`state ${meta.idx} ${arm}: ${r.error}`); process.exit(1); }
    out[arm] = {
      leaks: r.leaks, killed: r.killed, total: r.total, perfect: r.perfect,
      layerGainSum: r.layerGainSum, layerGains: r.layerGains, damageDealt: r.damageDealt,
      coins: r.coins, bossDamage: r.bossDamage, ticks: r.ticks, reason: r.reason, finished: r.finished,
    };
  }
  digest.states[String(meta.idx)] = { seed: meta.seed, round: meta.round, arms: out };
  env.m.dispose(); env.sched.dispose();
  if ((meta.idx + 1) % 16 === 0) console.error(`digest ${meta.idx + 1}/${statesMeta.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
}
const outPath = path.resolve(typeof opt.out === 'string' ? opt.out : path.join(OUT, 'digest.json'));
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(digest));
let n = 0;
for (const s of Object.values(digest.states)) n += Object.keys(s.arms).length;
console.log(`wrote ${outPath} (${Object.keys(digest.states).length} states, ${n} state×arm entries) in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
