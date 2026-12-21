// tools/ai/rl/unit-score-v0.mjs — JavaScript port of the "which shop slot should I buy" scorer
// (tools/ai/rl/py/unit_score_v0.py: featurize() + LinearRanker, exported by unit_score_export.py).
//
// Why this exists: the learned buy preference is a 76-dim candidate feature vector -> standardised -> linear
// scalar. The bot integration (tools/ai/rl/bot-unit-score.mjs) re-ranks the shop with it at the moment the
// legacy bot would buy a slot. Nothing under server/** is touched.
//
// Contract of the numbers (must stay identical to the Python side — `--selftest` checks it against
// out/unit-score-integration/feature-parity.json, which unit_score_export.py writes from the recorded
// human games):
//   features   candidate record built from the obs (sp-obs/1, tools/ai/rl/obs.mjs encodeObservation) +
//              the data tables (chess / items / bonds of the match's version), exactly the Python order
//   score      z = (f - mean) / std per feature (the exported standardisation stats); a feature whose
//              training std < 1e-3 is constant in the training data (only `count` is: 1/6 for every shop
//              slot) and carried a spurious weight there — z is 0 for it, which only shifts every score by
//              the same constant (verified on the recorded decisions: argmax unchanged 288/288);
//              z is clamped to ±12 (the recorded maximum |z| is 8.93, so the clamp never fires in
//              distribution and only bounds out-of-distribution blow-ups); score = dot(z, w) + b.
//
// Not ported: the `mlp` and `obs` rankers (NOTES-unit-score-v0.md reports them within noise of linear on the
// held-out top-1; linear is the one the notes call best and it needs no numpy/torch on the bot side).
//
// Usage:
//   node tools/ai/rl/unit-score-v0.mjs --selftest [--fixture F] [--model F]
//   node tools/ai/rl/unit-score-v0.mjs --explain --seed 1001        (top features of the first shop scored in a live match)
//
// API:
//   loadUnitScoreModel(path?) -> { featureNames, mean, std, w, b, bondIds, profs, ... }
//   scoreShop(m, ps, model)   -> [{ slot, id, kind, price, score, maxAbsZ, z }]  (every unsold shop slot, in slot order)

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { encodeObservation } from './obs.mjs';

const UNIT_STATS = ['maxHp', 'atk', 'def', 'res', 'blockCnt', 'bat', 'aspd', 'cost'];
/** obs NUM slots the shop features read (tools/ai/rl/obs.mjs SHOP_NUMS / BOND_NUMS / NUM). */
const SHOP = { basePrice: 8, price: 9, complete: 16, frozen: 11, affordable: 12, shopLevel: 13, chessSlots: 14, itemSlots: 15 };
const BOND = { live: 7, count: 8, tier: 12, gapNext: 19 };
const OWNED_ZONES = new Set(['hand', 'board', 'temp']);
const MIN_STD = 1e-3;
const Z_CLAMP = 12;

export const DEFAULT_MODEL_FILE = fileURLToPath(new URL('./out/unit-score-integration/model.json', import.meta.url));
export const DEFAULT_PARITY_FILE = fileURLToPath(new URL('./out/unit-score-integration/feature-parity.json', import.meta.url));

/** Load the exported model (see tools/ai/rl/py/unit_score_export.py). */
export function loadUnitScoreModel(file = DEFAULT_MODEL_FILE) {
  if (!existsSync(file)) {
    throw new Error(`unit-score model not found: ${file}\n  build it with: python tools/ai/rl/py/unit_score_export.py`);
  }
  const raw = JSON.parse(readFileSync(file, 'utf8'));
  const names = raw.feature_names;
  if (!Array.isArray(names) || names.length !== raw.w.length) throw new Error(`unit-score model ${file}: feature_names/w length mismatch`);
  const bondIds = names.filter((n) => n.startsWith('bond_')).map((n) => n.slice(5));
  const profs = names.filter((n) => n.startsWith('prof_')).map((n) => n.slice(5));
  return {
    file, featureNames: names, mean: raw.mean, std: raw.std, w: raw.w, b: raw.b,
    bondIds, profs, meta: raw,
    // z of one raw feature vector (matches the Python _apply + the two deployment guards)
    z(features) {
      const z = new Float64Array(names.length);
      for (let i = 0; i < names.length; i++) {
        const std = raw.std[i];
        if (!(std >= MIN_STD)) { z[i] = 0; continue; }
        let v = (features[i] - raw.mean[i]) / std;
        if (v > Z_CLAMP) v = Z_CLAMP; else if (v < -Z_CLAMP) v = -Z_CLAMP;
        z[i] = v;
      }
      return z;
    },
    scoreFromZ(z) {
      let s = raw.b;
      for (let i = 0; i < z.length; i++) s += z[i] * raw.w[i];
      return s;
    },
  };
}

/** Per-candidate context derived from the obs entities (unit_score_v0.context_view). */
export function contextFromObs(entities, tables) {
  const bondActive = Object.create(null), bondCount = Object.create(null);
  const bondGap = Object.create(null), bondTier = Object.create(null);
  const ownedBase = new Map(), ownedId = new Map();
  const ownedGoldenBase = new Set();
  for (const e of entities) {
    if (e.kind === 'bond') {
      const n = e.nums;
      bondActive[e.id] = n[BOND.live] > 0.5;
      bondCount[e.id] = n[BOND.count] * 12;
      bondGap[e.id] = n[BOND.gapNext] * 12;
      bondTier[e.id] = n[BOND.tier] * 3;
    } else if (e.kind === 'chess' && OWNED_ZONES.has(e.zone)) {
      const dt = tables.chess[e.id];
      const base = dt && dt.baseId !== undefined && dt.baseId !== null ? dt.baseId : e.id;
      ownedBase.set(base, (ownedBase.get(base) || 0) + 1);
      ownedId.set(e.id, (ownedId.get(e.id) || 0) + 1);
      if (e.nums[1] > 0.5) ownedGoldenBase.add(base);
    }
  }
  return { bondActive, bondCount, bondGap, bondTier, ownedBase, ownedId, ownedGoldenBase };
}

/**
 * Candidate feature vector of one shop slot, in the exported feature order.
 * @param {{slot:number,id:string,kind:string,price:number}} cand
 * @param {ArrayLike<number>} n the obs shopSlot nums of that slot
 * @param {number} K number of candidates of this decision (all unsold slots)
 * @param {object} ctx contextFromObs(...)
 * @param {number} funds the actor's raw funds (globals[8] * 12)
 */
export function candidateFeatures(cand, n, K, ctx, funds, tables, model) {
  const isChess = cand.kind === 'chess' ? 1 : 0;
  const isItem = cand.kind === 'item' ? 1 : 0;
  const dtRaw = isChess ? tables.chess[cand.id] : tables.items[cand.id];
  const dtKnown = dtRaw ? 1 : 0;
  const dt = dtRaw || {};
  const bonds = isChess
    ? (Array.isArray(dt.bonds) ? dt.bonds : [])
    : (dt.giveBondId ? [dt.giveBondId] : []);
  const prof = isChess ? dt.profession : null;
  const st = dt.stats || {};
  const base = dt.baseId !== undefined && dt.baseId !== null ? dt.baseId : cand.id;
  let carriedActive = 0;
  let carriedMembers = 0;
  let gapMin = 0;
  let carriedTier = 0;
  for (const b of bonds) {
    carriedMembers += ctx.bondCount[b] || 0;                 // all carried bonds (active or not), like the Python sum
    if (ctx.bondActive[b]) { carriedActive++; carriedTier += ctx.bondTier[b] || 0; }
    else { const g = ctx.bondGap[b] || 0; if (g > 0 && (gapMin === 0 || g < gapMin)) gapMin = g; }
  }
  const req = isItem ? dt.requiresBondId : undefined;
  const give = isItem ? dt.giveBondId : undefined;
  const f = new Float64Array(model.featureNames.length);
  let j = 0;
  f[j++] = isChess; f[j++] = isItem;
  for (let i = 0; i < 8; i++) f[j++] = n[i];                  // tier..live (obs unified slots 0..7)
  f[j++] = n[SHOP.complete];
  f[j++] = cand.slot / Math.max(K - 1, 1);
  f[j++] = n[SHOP.frozen]; f[j++] = n[SHOP.affordable]; f[j++] = n[SHOP.shopLevel];
  f[j++] = n[SHOP.chessSlots]; f[j++] = n[SHOP.itemSlots]; f[j++] = n[SHOP.basePrice]; f[j++] = n[SHOP.price];
  f[j++] = dtKnown;
  f[j++] = (Number(dt.rarity) || 0) / 6;
  f[j++] = (Number(dt.price) || 0) / 6;
  f[j++] = (Number(dt.sellPrice) || 0) / 6;
  f[j++] = bonds.length / 3;
  for (const k of UNIT_STATS) f[j++] = Math.log1p(Number(st[k]) || 0) / Math.log1p(2500);
  for (const b of model.bondIds) f[j++] = bonds.includes(b) ? 1 : 0;
  for (const p of model.profs) f[j++] = prof === p ? 1 : 0;
  f[j++] = carriedActive;
  f[j++] = carriedMembers / 12;
  f[j++] = gapMin / 12;
  f[j++] = carriedTier;
  f[j++] = ctx.ownedBase.get(base) || 0;
  f[j++] = ctx.ownedId.get(cand.id) || 0;
  f[j++] = ctx.ownedGoldenBase.has(base) ? 1 : 0;
  f[j++] = (funds - cand.price) / 10;
  f[j++] = req && ctx.bondActive[String(req)] ? 1 : 0;
  f[j++] = give && ctx.bondActive[String(give)] ? 1 : 0;
  if (j !== f.length) throw new Error(`unit-score: feature length ${j} != ${f.length}`);
  return f;
}

/** All unsold shop slots of the actor as candidates (same set the recordings' g.buy decisions enumerate). */
export function shopCandidates(ps) {
  const out = [];
  ps.shop.slots.forEach((s, i) => {
    if (!s || s.sold) return;
    out.push({ slot: i, id: s.id, kind: s.kind, price: ps.priceOf(s) });
  });
  return out;
}

/** Score every unsold shop slot of the actor for this state (read-only). */
export function scoreShop(m, ps, model, pkg = {}) {
  const obs = encodeObservation(m, ps);
  return scoreObservation(obs, ps, m.data, model, pkg);
}

/**
 * Score a shop from an explicit observation (used by scoreShop and by the parity selftest, which feeds the
 * recorded obs). `ps` is only read for `shop.slots` / `priceOf`.
 */
export function scoreObservation(obs, ps, data, model, pkg = {}) {
  const tables = pkg.tables || { chess: data.chess, items: data.items };
  const entities = obs.entities;
  const bySlot = new Map();
  for (const e of entities) if (e.kind === 'shopSlot') bySlot.set(e.aux[0], e);
  const cands = shopCandidates(ps);
  const ctx = contextFromObs(entities, tables);
  const funds = Number(obs.globals[8]) * 12;
  const K = cands.length;
  const out = [];
  for (const cand of cands) {
    const e = bySlot.get(cand.slot);
    if (!e) throw new Error(`unit-score: obs has no shopSlot entity for slot ${cand.slot} (${cand.id})`);
    if (e.id !== cand.id) throw new Error(`unit-score: obs shopSlot ${cand.slot} is ${e.id}, state says ${cand.id}`);
    const f = candidateFeatures(cand, e.nums, K, ctx, funds, tables, model);
    const z = model.z(f);
    let maxAbsZ = 0;
    for (let i = 0; i < z.length; i++) { const a = Math.abs(z[i]); if (a > maxAbsZ) maxAbsZ = a; }
    out.push({ ...cand, score: model.scoreFromZ(z), maxAbsZ, z, f });
  }
  return out;
}

// ---- selftest: JS features == Python features on every recorded g.buy decision ------------------------------
function findObsLine(file, round, step) {
  // the accepted, non-discarded g.buy intent of that (round, step): a discarded line can share the step
  let fallback = null;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line) continue;
    const o = JSON.parse(line);
    if (o.kind !== 'intent' || o.t !== 'g.buy' || o.round !== round || o.step !== step) continue;
    if (o.accepted && !o.discarded) return o;
    if (!fallback) fallback = o;
  }
  return fallback;
}

function selftest(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  const model = loadUnitScoreModel(typeof opt.model === 'string' ? opt.model : DEFAULT_MODEL_FILE);
  const fixture = JSON.parse(readFileSync(typeof opt.fixture === 'string' ? opt.fixture : DEFAULT_PARITY_FILE, 'utf8'));
  if (fixture.feature_names.join() !== model.featureNames.join()) throw new Error('fixture/model feature names differ');
  const recDir = fileURLToPath(new URL('./out/browser-recorder/', import.meta.url));
  const seedFile = { 1080: 'attempt-001.jsonl', 1012: 'attempt-001.jsonl', 1035: 'attempt-002.jsonl', 1011: 'attempt-001.jsonl', 1025: 'attempt-001.jsonl', 1036: 'attempt-001.jsonl' };
  const dataDir = fileURLToPath(new URL('../../../data/versions/act3autochess-v3_1_1/', import.meta.url));
  const tables = { chess: JSON.parse(readFileSync(dataDir + 'chess.json', 'utf8')), items: JSON.parse(readFileSync(dataDir + 'items.json', 'utf8')) };
  const cache = new Map();
  let maxDf = 0, maxDs = 0, maxResidual = 0, checked = 0, hits = 0, invalid = 0, invalidArgmax = 0;
  let worst = null;
  for (const d of fixture.decisions) {
    const file = `${recDir}seed-${d.seed}/attempts/${seedFile[d.seed]}`;
    if (!cache.has(file)) cache.set(file, new Map());
    const idx = cache.get(file);
    const key = `${d.round}:${d.step}`;
    let o = idx.get(key);
    if (o === undefined) {
      o = findObsLine(file, d.round, d.step);
      idx.set(key, o);
    }
    if (!o || o.t !== 'g.buy') { invalid++; continue; }
    // the recorded obs (schema sp-obs/1) + the recorded state's shop slots (price = priceOf) -> candidates
    const entities = o.obs.entities;
    const obs = { entities, globals: Float64Array.from(o.obs.globals) };
    const psLike = {
      priceOf: (slot) => slot.__price,
      shop: { slots: o.state.shop.slots.map((s) => (s ? { ...s, __price: s.price } : null)) },
    };
    const scored = scoreObservation(obs, psLike, { chess: tables.chess, items: tables.items }, model, { tables });
    if (scored.length !== d.cands.length) throw new Error(`cand count ${scored.length} != ${d.cands.length} (seed ${d.seed} round ${d.round} step ${d.step})`);
    const firstDiff = d.score[0] - scored[0].score; // the neutralised `count` feature: one constant per decision
    for (let j = 0; j < scored.length; j++) {
      const ref = d.features[j];
      if (ref.length !== scored[j].f.length) throw new Error('feature width differs');
      for (let i = 0; i < ref.length; i++) {
        const df = Math.abs(ref[i] - scored[j].f[i]);
        if (df > maxDf) { maxDf = df; worst = { seed: d.seed, round: d.round, step: d.step, j, feature: model.featureNames[i], js: scored[j].f[i], py: ref[i] }; }
      }
      const ds = Math.abs(d.score[j] - scored[j].score);
      if (ds > maxDs) maxDs = ds;
      const residual = Math.abs((d.score[j] - scored[j].score) - firstDiff);
      if (residual > maxResidual) maxResidual = residual;
    }
    let best = 0;
    for (let j = 1; j < scored.length; j++) if (scored[j].score > scored[best].score) best = j;
    if (best === d.chosen) hits++;
    // the JS score must be the Python score up to ONE constant per decision (the neutralised `count` feature);
    // the argmax therefore has to be identical
    let pyBest = 0;
    for (let j = 1; j < d.score.length; j++) if (d.score[j] > d.score[pyBest]) pyBest = j;
    if (best !== pyBest) invalidArgmax++;
    checked++;
  }
  console.log(JSON.stringify({
    checked, invalid, features: model.featureNames.length,
    maxFeatureDiff: maxDf, maxScoreDiff: maxDs, maxScoreResidual: maxResidual, argmaxMismatches: invalidArgmax,
    top1InSample: checked ? hits / checked : 0, pythonInSampleTop1: model.meta.in_sample_top1 ?? null,
    worstFeature: worst,
  }, null, 1));
  return maxDf < 2e-6 && maxResidual < 5e-5 && invalidArgmax === 0 ? 0 : 1;
}

const isEntry = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isEntry && process.argv.includes('--selftest')) process.exitCode = selftest(process.argv.slice(2));
