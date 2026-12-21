#!/usr/bin/env node
// tools/ai/rl/build-seeds-catalog.mjs — build tools/ai/rl/seeds-catalog.json for the AI-lab docks.
//
// Inputs (all produced by real runs; see NOTES-seeds-catalog.md):
//   out/seed-bans-act3-1500.json                          seed -> stage/boss/drawn bans for act3autochess@V3_1_1 coop1:ABYSS
//   out/human-seeds/legacy-act3-abyss-resonance.json       forced band_bonus legacy baseline, seeds 1001-1060
//   out/human-seeds/legacy-act3-abyss-resonance-extra.json forced band_bonus legacy baseline, the candidates missing above
//   out/browser-recorder/seed-*/attempts/*.manifest.json  full-recording "played" markers
//   out/short4/runs/run-*.manifest.json                   short4 "played" markers
//
// Filter: keep seeds where none of 莱塔尼亚 (lethaniaShip), 奥术 (arcaneShip), 精准 (preciShip) is in drawn bans.
// Bucket (exclusive, easiest -> hardest for the legacy 复奏 run; same rule as lab/seeds.mjs bucketFor):
//   win  = victory
//   ge13 = !victory && roundsPassed >= 13
//   lt13 = 10 <= roundsPassed <= 12
//   lt10 = 7 <= roundsPassed <= 9
//   lt7  = roundsPassed < 7
//
// Usage:
//   node tools/ai/rl/build-seeds-catalog.mjs
//   node tools/ai/rl/build-seeds-catalog.mjs --needs-out out/seeds-catalog/seeds-need-baseline.json --needs-only
//        (write the candidate seeds that still have no forced baseline, for out/seeds-catalog/run-list.mjs)
// Options: --scan <file> --baseline <file,file> --out <catalog.json> --recorder <dir> --short4 <dir>
//          --allow-missing (build even if some candidates lack a baseline; they are left out and counted)
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out');
const VERSION = 'act3autochess@V3_1_1';
const CORE = ['lethaniaShip', 'arcaneShip', 'preciShip'];
const CORE_NAMES = { lethaniaShip: '莱塔尼亚', arcaneShip: '奥术', preciShip: '精准' };
const BUCKET_RANK = { win: 0, ge13: 1, lt13: 2, lt10: 3, lt7: 4 };

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[k] = v;
}
const abs = (p) => path.resolve(process.cwd(), String(p));
const relRoot = (p) => path.relative(path.resolve(HERE, '../../..'), p).replace(/\\/g, '/');
const SCAN = opt.scan ? abs(opt.scan) : path.join(OUT, 'seed-bans-act3-1500.json');
const CATALOG = opt.out ? abs(opt.out) : path.join(HERE, 'seeds-catalog.json');
const BASELINE_FILES = (opt.baseline ? String(opt.baseline).split(',') : [
  path.join(OUT, 'human-seeds', 'legacy-act3-abyss-resonance.json'),
  path.join(OUT, 'human-seeds', 'legacy-act3-abyss-resonance-extra.json'),
]).map(abs);
const RECORDER_DIR = opt.recorder ? abs(opt.recorder) : path.join(OUT, 'browser-recorder');
const SHORT4_DIR = opt.short4 ? abs(opt.short4) : path.join(OUT, 'short4');

function bucketFor(victory, roundsPassed) {
  if (victory === true) return 'win';
  const r = Number(roundsPassed);
  if (!Number.isFinite(r)) return null;
  if (r >= 13) return 'ge13';
  if (r < 7) return 'lt7';
  if (r < 10) return 'lt10';
  return 'lt13';
}

// ---- inputs ---------------------------------------------------------------------------------------------------
const scan = JSON.parse(fs.readFileSync(SCAN, 'utf8'));
if (scan.version !== VERSION) throw new Error(`${SCAN}: version ${scan.version} != ${VERSION}`);
const rows = scan.rows || scan;
const baselineBySeed = new Map();
for (const f of BASELINE_FILES) {
  if (!fs.existsSync(f)) continue;
  const arr = JSON.parse(fs.readFileSync(f, 'utf8'));
  for (const r of arr) {
    if (r.version !== VERSION) throw new Error(`${f}: seed ${r.seed} version ${r.version} != ${VERSION}`);
    if ((r.forcedBand || r.players?.[0]?.band) !== 'band_bonus') throw new Error(`${f}: seed ${r.seed} is not a forced band_bonus record`);
    if (r.errors) throw new Error(`${f}: seed ${r.seed} errors ${r.errors}`);
    baselineBySeed.set(r.seed, r);
  }
}

// ---- played markers (read from the real manifests, never a hand-kept list) -------------------------------------
function walk(dir, filter) {
  const out = [];
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, filter));
    else if (filter(p, e.name)) out.push(p);
  }
  return out;
}
const fullPlayed = new Map(); // seed -> best progress (roundsPassed)
const fullAttempts = [];
for (const file of walk(RECORDER_DIR, (p, n) => /^attempt-\d+\.manifest\.json$/.test(n))) {
  let m;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
  const seed = Number(m.seed);
  const o = m.outcome || {};
  const rp = Number(o.roundsPassed);
  // "progress": a non-discarded, ended/stopped attempt that passed at least one round.
  const progress = m.discarded !== true && ['ended', 'stopped'].includes(m.status) && Number.isFinite(rp) && rp >= 1;
  fullAttempts.push({ file: relRoot(file), seed, attempt: m.attempt ?? null, status: m.status ?? null, discarded: !!m.discarded,
    roundsPassed: Number.isFinite(rp) ? rp : null, victory: o.victory ?? null, progress });
  if (progress) fullPlayed.set(seed, Math.max(fullPlayed.get(seed) ?? 0, rp));
}
const short4Played = new Set();
const short4Attempts = [];
for (const file of walk(SHORT4_DIR, (p, n) => /^run-\d+\.manifest\.json$/.test(n))) {
  let m;
  try { m = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { continue; }
  const seed = Number(m.seed);
  const cp = Number(m.counts?.checkpoint ?? 0);
  const progress = m.profile === 'short4' && ['stopped', 'ended'].includes(m.status) && (cp > 0 || m.outcome != null);
  short4Attempts.push({ file: relRoot(file), seed, runId: m.runId ?? null, status: m.status ?? null, checkpoints: cp, progress });
  if (progress) short4Played.add(seed);
}

// ---- filter + missing baseline ----------------------------------------------------------------------------------
const candidates = rows.filter((r) => CORE.every((b) => !r.drawn.includes(b) && !(r.staticOff || []).includes(b)));
const missing = candidates.filter((r) => !baselineBySeed.has(r.seed)).map((r) => r.seed);
if (opt['needs-out']) {
  const file = abs(opt['needs-out']);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ version: VERSION, modeId: scan.modeId, bonds: CORE, seeds: missing }, null, 1) + '\n');
  console.log(`wrote ${relRoot(file)}: ${missing.length} seeds without a forced baseline${missing.length ? ' — ' + missing.join(',') : ''}`);
}
if (opt['needs-only']) process.exit(0);
if (missing.length && !opt['allow-missing']) {
  console.error(`missing forced baseline for ${missing.length} candidate seeds: ${missing.join(',')}`);
  console.error('run out/seeds-catalog/run-list.mjs with --needs-out output first, or pass --allow-missing');
  process.exit(1);
}

// ---- catalog ---------------------------------------------------------------------------------------------------
const entries = [];
for (const row of candidates) {
  const rec = baselineBySeed.get(row.seed);
  if (!rec) continue;
  if (rec.stageId !== row.stage || rec.bossId !== row.boss) throw new Error(`seed ${row.seed}: baseline stage/boss ${rec.stageId}/${rec.bossId} != scan ${row.stage}/${row.boss}`);
  const victory = rec.victory === true;
  const bucket = bucketFor(victory, rec.roundsPassed);
  entries.push({
    seed: row.seed,
    stage: row.stage,
    boss: row.boss,
    drawnBans: [...row.drawn],
    coreThree: true,
    forced: { victory, roundsPassed: rec.roundsPassed, lpLeft: rec.lpLeft },
    bucket,
    played: { full: fullPlayed.has(row.seed), short4: short4Played.has(row.seed) },
  });
}
entries.sort((a, b) => a.seed - b.seed);

function cmp(mode) {
  return (a, b) => {
    const pa = a.played[mode] ? 1 : 0, pb = b.played[mode] ? 1 : 0;
    if (pa !== pb) return pa - pb; // unplayed first
    if (BUCKET_RANK[a.bucket] !== BUCKET_RANK[b.bucket]) return BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket];
    if (a.forced.roundsPassed !== b.forced.roundsPassed) return b.forced.roundsPassed - a.forced.roundsPassed;
    if (a.forced.lpLeft !== b.forced.lpLeft) return b.forced.lpLeft - a.forced.lpLeft;
    return a.seed - b.seed;
  };
}
const order = [...entries].sort(cmp('full')).map((e) => e.seed);
const orderShort4 = [...entries].sort(cmp('short4')).map((e) => e.seed);

const bucketCounts = { win: 0, ge13: 0, lt13: 0, lt10: 0, lt7: 0 };
for (const e of entries) bucketCounts[e.bucket]++;
const generatedAt = new Date().toISOString();
const catalog = {
  schema: 'sp-seed-catalog/1',
  line: '莱塔尼亚 + 奥术 + 精准（复奏 = band_bonus）',
  description: 'act3autochess@V3_1_1 coop1:ABYSS seeds where 莱塔尼亚/奥术/精准 are all not banned, with forced band_bonus legacy baselines and per-mode played markers.',
  generatedAt,
  version: VERSION,
  mode: 'coop1:ABYSS',
  modeId: scan.modeId,
  band: 'band_bonus',
  botStrategy: 'legacy',
  coreBonds: CORE,
  coreBondNames: CORE_NAMES,
  filter: { rule: 'none of coreBonds in drawnBans', source: relRoot(SCAN) },
  bucketRule: 'win: victory; ge13: !victory && roundsPassed>=13; lt13: 10-12; lt10: 7-9; lt7: <7',
  orderRule: 'order: played.full===false first, then bucket win->ge13->lt13->lt10->lt7, then roundsPassed desc, lpLeft desc, seed asc; orderShort4: same with played.short4',
  counts: {
    scanned: rows.length, scannedFrom: rows[0]?.seed ?? null, scannedTo: rows[rows.length - 1]?.seed ?? null,
    candidates: candidates.length, withBaseline: entries.length, missingBaseline: missing.length,
    baselineFiles: BASELINE_FILES.filter((f) => fs.existsSync(f)).map(relRoot),
    buckets: bucketCounts,
    playedFull: entries.filter((e) => e.played.full).map((e) => e.seed),
    playedShort4: entries.filter((e) => e.played.short4).map((e) => e.seed),
    playedFullOutsideCatalog: [...fullPlayed.keys()].filter((s) => !entries.some((e) => e.seed === s)).sort((a, b) => a - b),
    playedShort4OutsideCatalog: [...short4Played].filter((s) => !entries.some((e) => e.seed === s)).sort((a, b) => a - b),
  },
  source: {
    version: VERSION, mode: 'coop1:ABYSS', modeId: scan.modeId, band: 'band_bonus', botStrategy: 'legacy', rehearsal: 'Match default (6)',
    scan: { file: relRoot(SCAN), command: 'node tools/ai/rl/out/seed-bans.mjs --version act3autochess@V3_1_1 --from 1001 --to 1500' },
    baseline: {
      files: BASELINE_FILES.filter((f) => fs.existsSync(f)).map(relRoot),
      command: 'node tools/ai/rl/run-act3-resonance.mjs --version act3autochess@V3_1_1 --single --seed <S> --json <file> (reused 1001-1060; missing candidates via tools/ai/rl/out/seeds-catalog/run-list.mjs)',
    },
    playedFull: { rule: 'attempts/*.manifest.json: discarded!==true && status in ended|stopped && outcome.roundsPassed>=1', dir: relRoot(RECORDER_DIR),
      qualifyingAttempts: fullAttempts.filter((a) => a.progress).map((a) => ({ seed: a.seed, attempt: a.attempt, roundsPassed: a.roundsPassed, victory: a.victory })) },
    playedShort4: { rule: 'runs/run-*.manifest.json: profile=short4 && status in stopped|ended && (counts.checkpoint>0 || outcome)', dir: relRoot(SHORT4_DIR),
      qualifyingRuns: short4Attempts.filter((a) => a.progress).map((a) => ({ seed: a.seed, runId: a.runId, status: a.status, checkpoints: a.checkpoints })) },
  },
  hiddenBansNote: 'drawnBans is the complete co-op 终极 drawn ban list for the seed (10 bond ids); the three core bond ids are absent by construction.',
  order,
  orderShort4,
  seeds: entries,
};
// Compact-but-readable: top-level pretty, one seed entry per line.
const head = {};
for (const [k, v] of Object.entries(catalog)) if (k !== 'seeds') head[k] = v;
const text = JSON.stringify(head, null, 2).replace(/\n}$/, ',\n  "seeds": [\n' + entries.map((e) => '    ' + JSON.stringify(e)).join(',\n') + '\n  ]\n}\n');
fs.mkdirSync(path.dirname(CATALOG), { recursive: true });
fs.writeFileSync(CATALOG, text);
console.log(`wrote ${relRoot(CATALOG)}: ${entries.length} seeds (${candidates.length} candidates, ${missing.length} missing baseline), ${Buffer.byteLength(text)} bytes`);
console.log('buckets', JSON.stringify(bucketCounts));
console.log('playedFull in catalog', JSON.stringify(catalog.counts.playedFull), 'outside', JSON.stringify(catalog.counts.playedFullOutsideCatalog));
console.log('playedShort4 in catalog', JSON.stringify(catalog.counts.playedShort4), 'outside', JSON.stringify(catalog.counts.playedShort4OutsideCatalog));
console.log('order', order.join(','));
