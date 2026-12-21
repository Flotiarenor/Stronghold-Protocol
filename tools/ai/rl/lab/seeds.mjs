// tools/ai/rl/lab/seeds.mjs — the playable-seed list shared by the AI-lab launchers.
//
// browser-recorder-seeds.json is the source of order / played / untried. Optional seed metadata from the
// human seed table (stage, boss, 复奏 outcome) is display-only, exactly as in browser-recorder.mjs.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RL_DIR = path.resolve(HERE, '..');
const ROOT = path.resolve(HERE, '../../../..');

export const SEEDS_FILE = path.join(RL_DIR, 'browser-recorder-seeds.json');
export const SEED_META_FILE = path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'human-seeds', 'seeds-act3.md');
export const CATALOG_FILE = path.join(RL_DIR, 'seeds-catalog.json');

const DEFAULT_SEED_CFG = Object.freeze({
  line: '莱塔尼亚线（复奏 = band_bonus）',
  played: [1080, 1012, 1035, 1011, 1025, 1036, 1018, 1037],
  untried: [1010, 1014, 1038, 1007, 1039, 1030],
  order: [1010, 1014, 1038, 1007, 1039, 1030, 1080, 1012, 1035, 1011, 1025, 1036, 1018, 1037],
});

export function seedNumbers(value) {
  const arr = Array.isArray(value) ? value : String(value ?? '').split(',');
  const out = [];
  for (const raw of arr) {
    const n = Math.trunc(Number(raw));
    if (Number.isFinite(n) && n > 0 && n <= 0xffffffff && !out.includes(n >>> 0)) out.push(n >>> 0);
  }
  return out;
}

/** @returns {{line:string, played:number[], untried:number[], order:number[]}} */
export function loadSeedConfig(file = SEEDS_FILE) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const order = seedNumbers(j.order);
    if (order.length) {
      return {
        line: j.line || DEFAULT_SEED_CFG.line,
        played: seedNumbers(j.played),
        untried: seedNumbers(j.untried),
        order,
      };
    }
  } catch { /* fall through */ }
  return { ...DEFAULT_SEED_CFG, played: [...DEFAULT_SEED_CFG.played], untried: [...DEFAULT_SEED_CFG.untried], order: [...DEFAULT_SEED_CFG.order] };
}

/** Display-only stage/boss/复奏 metadata from seeds-act3.md. Returns a Map keyed by seed. */
export function readSeedMetadata(file = SEED_META_FILE) {
  const map = new Map();
  try {
    const text = fs.readFileSync(file, 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = /^\|\s*(\d+)\s*\|\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(胜|负)\s*\|\s*(\d+)\s*\|\s*(\d+)\s*\|/.exec(line);
      if (m) map.set(Number(m[1]), { stageId: m[2].trim(), bossId: m[3].trim(), forcedResult: m[4], forcedRounds: Number(m[5]), forcedLp: Number(m[6]) });
    }
  } catch { /* optional display data */ }
  return map;
}

const BUCKETS = new Set(['win', 'ge13', 'lt13', 'lt10', 'lt7']);

/** Derive the display bucket from a 复奏 result when the catalog did not supply one. */
export function bucketFor(victory, roundsPassed) {
  if (victory === true) return 'win';
  if (roundsPassed == null || !Number.isFinite(Number(roundsPassed))) return null;
  const rounds = Number(roundsPassed);
  if (rounds >= 13) return 'ge13';
  if (rounds < 7) return 'lt7';
  if (rounds < 10) return 'lt10';
  return 'lt13';
}

function normalizeSeedEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const seed = Math.trunc(Number(entry.seed));
  if (!Number.isFinite(seed) || seed <= 0 || seed > 0xffffffff) return null;
  const f = entry.forced && typeof entry.forced === 'object' ? entry.forced : {};
  let victory = f.victory === true ? true : (f.victory === false ? false : null);
  if (victory == null) victory = entry.forcedResult === '胜' ? true : (entry.forcedResult === '负' ? false : null);
  const roundsRaw = f.roundsPassed ?? entry.roundsPassed ?? entry.forcedRounds;
  const roundsPassed = roundsRaw != null && Number.isFinite(Number(roundsRaw)) ? Number(roundsRaw) : null;
  const lpRaw = f.lpLeft ?? entry.lpLeft ?? entry.forcedLp;
  const lpLeft = lpRaw != null && Number.isFinite(Number(lpRaw)) ? Number(lpRaw) : null;
  const bucket = BUCKETS.has(entry.bucket) ? entry.bucket : bucketFor(victory, roundsPassed);
  const p = entry.played && typeof entry.played === 'object' ? entry.played : {};
  const stage = entry.stage ?? entry.stageId ?? null;
  const boss = entry.boss ?? entry.bossId ?? null;
  const item = {
    seed: seed >>> 0, stage, boss, coreThree: entry.coreThree !== false,
    forced: { victory, roundsPassed, lpLeft }, bucket,
    played: { full: !!(p.full ?? entry.playedFull), short4: !!(p.short4 ?? entry.playedShort4) },
  };
  if (victory === true) item.forcedResult = '胜';
  else if (victory === false) item.forcedResult = '负';
  if (roundsPassed != null) item.forcedRounds = roundsPassed;
  if (lpLeft != null) item.forcedLp = lpLeft;
  if (stage != null) item.stageId = stage;
  if (boss != null) item.bossId = boss;
  return item;
}

function catalogEntries(raw) {
  if (Array.isArray(raw)) return raw;
  if (!raw || typeof raw !== 'object') return null;
  for (const key of ['seeds', 'items', 'entries', 'catalog']) {
    if (Array.isArray(raw[key])) return raw[key];
    if (raw[key] && typeof raw[key] === 'object') return Object.values(raw[key]);
  }
  return null;
}

/** Seeds already played by completed/stopped short4 runs (used only when no catalog supplies the flags). */
export function readShort4PlayedSeeds(outDir) {
  const set = new Set();
  try {
    const dir = path.join(outDir, 'runs');
    for (const name of fs.readdirSync(dir)) {
      if (!/^run-\d+\.manifest\.json$/.test(name)) continue;
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
        if (j && j.profile === 'short4' && ['stopped', 'ended'].includes(j.status)) set.add(Number(j.seed) >>> 0);
      } catch { /* ignore a manifest being written */ }
    }
  } catch { /* no short4 output yet */ }
  return [...set];
}

function readRowsProgress(file) {
  try {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (const line of lines) {
      if (!line.trim()) continue;
      let row;
      try { row = JSON.parse(line); } catch { continue; }
      if (!row) continue;
      if (row.kind === 'checkpoint' || row.kind === 'roundFinal') return true;
      if (row.kind === 'intent' && row.accepted === true) return true;
      if (row.kind === 'rollback' && row.status === 'ok') return true;
    }
  } catch { /* no JSONL or being written */ }
  return false;
}

/**
 * Full-recording seeds with a real, non-discarded attempt that made progress.
 * Scans every `<root>/**\/attempts/attempt-*.manifest.json` (seed-* and players/* layouts). A finished
 * attempt uses manifest.counts; a running attempt (no counts yet) is checked for its first accepted
 * intent/checkpoint row in the JSONL. Discarded attempts never count.
 */
export function readFullPlayedSeeds(outDir) {
  const seeds = new Set();
  if (!outDir) return [];
  const attemptDirs = [];
  const visit = (dir, depth) => {
    if (depth > 4) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const full = path.join(dir, ent.name);
      if (ent.name === 'attempts') { attemptDirs.push(full); continue; }
      visit(full, depth + 1);
    }
  };
  visit(outDir, 0);
  for (const dir of attemptDirs) {
    let names;
    try { names = fs.readdirSync(dir).filter((n) => /^attempt-\d+\.manifest\.json$/.test(n)); } catch { continue; }
    for (const name of names) {
      let j;
      try { j = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
      if (!j || j.discarded) continue;
      const seed = Number(j.seed) >>> 0;
      if (!seed) continue;
      let progressed = false;
      const c = j.counts;
      if (c && typeof c === 'object') {
        progressed = Number(c.accepted) > 0 || Number(c.retainedSteps) > 0
          || Number(c.checkpoints) > 0 || Number(c.roundFinals) > 0;
      } else {
        progressed = readRowsProgress(path.join(dir, name.replace(/\.manifest\.json$/, '.jsonl')));
      }
      if (progressed) seeds.add(seed);
    }
  }
  return [...seeds];
}

function withExtraSeeds(items, baseSeeds, extraSeeds) {
  const out = items.map((it) => ({ ...it, played: { ...it.played }, forced: { ...it.forced } }));
  const seen = new Set(out.map((it) => it.seed));
  const base = new Set(baseSeeds);
  for (const raw of extraSeeds) {
    const n = Math.trunc(Number(raw));
    if (!Number.isFinite(n) || n <= 0 || n > 0xffffffff) continue;
    const seed = n >>> 0;
    if (seen.has(seed)) continue;
    seen.add(seed);
    out.unshift({
      seed, stage: null, boss: null, coreThree: true,
      forced: { victory: null, roundsPassed: null, lpLeft: null }, bucket: null,
      played: { full: false, short4: false }, custom: true,
    });
  }
  for (const it of out) it.custom = !base.has(it.seed);
  return out;
}

function overlayLivePlayed(items, fullSeeds, short4Seeds) {
  for (const it of items) {
    if (fullSeeds.has(it.seed)) it.played.full = true;
    if (short4Seeds.has(it.seed)) it.played.short4 = true;
  }
  return items;
}

/**
 * Read tools/ai/rl/seeds-catalog.json when present; otherwise fall back to the legacy
 * browser-recorder-seeds.json plus optional seeds-act3.md display metadata. Every returned item has the
 * catalog shape {seed, stage, boss, coreThree, forced:{victory,roundsPassed,lpLeft}, bucket, played:{full,short4}}.
 * extraSeeds keeps the active/requested seeds visible even when absent from the catalog.
 */
export function loadSeedCatalog({
  catalogFile = CATALOG_FILE, fallbackFile = SEEDS_FILE, metaFile = SEED_META_FILE,
  short4OutDir = path.join(RL_DIR, 'out', 'short4'), fullOutDir = path.join(RL_DIR, 'out', 'browser-recorder'),
  extraSeeds = [],
} = {}) {
  const liveFull = new Set(readFullPlayedSeeds(fullOutDir));
  const liveShort4 = new Set(readShort4PlayedSeeds(short4OutDir));
  try {
    const raw = JSON.parse(fs.readFileSync(catalogFile, 'utf8'));
    const entries = catalogEntries(raw);
    if (entries && entries.length) {
      const bySeed = new Map();
      for (const e of entries) {
        if (e && e.coreThree === false) continue;
        const it = normalizeSeedEntry(e);
        if (it) bySeed.set(it.seed, it);
      }
      if (bySeed.size) {
        const rawOrder = raw && Array.isArray(raw.order) ? raw.order : [];
        const order = seedNumbers(rawOrder.map((x) => (x && typeof x === 'object' ? x.seed : x)));
        for (const s of bySeed.keys()) if (!order.includes(s)) order.push(s);
        const baseSeeds = order.filter((s) => bySeed.has(s));
        const items = overlayLivePlayed(withExtraSeeds(baseSeeds.map((s) => bySeed.get(s)), baseSeeds, extraSeeds), liveFull, liveShort4);
        return {
          source: 'catalog', catalogFile, fallbackFile, line: raw.line || raw.description || 'seed catalog',
          order: baseSeeds, baseSeeds, items,
        };
      }
    }
  } catch { /* catalog missing, incomplete, or being rewritten: fall back */ }

  const cfg = loadSeedConfig(fallbackFile);
  const meta = readSeedMetadata(metaFile);
  const playedFull = new Set(cfg.played);
  const baseSeeds = [...cfg.order];
  const items = baseSeeds.map((seed) => {
    const md = meta.get(seed) || {};
    return normalizeSeedEntry({
      seed, stage: md.stageId ?? null, boss: md.bossId ?? null, coreThree: true,
      forcedResult: md.forcedResult, forcedRounds: md.forcedRounds, forcedLp: md.forcedLp,
      played: { full: playedFull.has(seed), short4: false },
    });
  }).filter(Boolean);
  const withExtras = withExtraSeeds(items, baseSeeds, extraSeeds);
  return {
    source: 'fallback', catalogFile, fallbackFile, line: cfg.line,
    order: baseSeeds, baseSeeds, items: overlayLivePlayed(withExtras, liveFull, liveShort4),
  };
}

/**
 * The dock's seed list. `extraSeeds` keeps the running/requested seeds visible even if they are not in the
 * configured order (marked custom, same as the recorder's makeSeedItems).
 */
export function makeSeedItems({ order, played = [], meta = null, extraSeeds = [] } = {}) {
  const base = [...order];
  const all = [...base];
  for (const s of extraSeeds) if (s != null && s !== '' && !all.includes(Number(s))) all.unshift(Number(s));
  const playedSet = new Set(played);
  return all.map((seed) => ({
    seed,
    played: playedSet.has(seed),
    ...(meta?.get?.(seed) || {}),
    custom: !base.includes(seed),
  }));
}
