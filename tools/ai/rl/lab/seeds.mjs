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
