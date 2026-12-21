// tools/ai/rl/seeds.selftest.mjs — catalog parser + legacy fallback for the dock seed picker.
// Run: node tools/ai/rl/seeds.selftest.mjs

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { bucketFor, loadSeedCatalog } from './lab/seeds.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out', 'seeds-selftest');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });
const catalogFile = path.join(OUT, 'seeds-catalog.json');
const fallbackFile = path.join(OUT, 'browser-recorder-seeds.json');

assert.equal(bucketFor(true, 12), 'win');
assert.equal(bucketFor(false, 13), 'ge13');
assert.equal(bucketFor(false, 12), 'lt13');
assert.equal(bucketFor(false, 9), 'lt10');
assert.equal(bucketFor(false, 6), 'lt7');

fs.writeFileSync(catalogFile, JSON.stringify({
  schema: 'sp-seed-catalog/1',
  order: [1002, 1001, 1003],
  seeds: [
    { seed: 1001, stage: 'map_a', boss: 'boss_a', coreThree: true, forced: { victory: true, roundsPassed: 14, lpLeft: 8 }, bucket: 'win', played: { full: true, short4: false } },
    { seed: 1002, stage: 'map_b', boss: 'boss_b', coreThree: true, forced: { victory: false, roundsPassed: 12, lpLeft: 0 }, bucket: 'lt13', played: { full: false, short4: true } },
    { seed: 1003, stage: 'map_c', boss: 'boss_c', coreThree: true, forced: { victory: false, roundsPassed: 9, lpLeft: 0 }, played: { full: false, short4: false } },
    { seed: 1004, stage: 'map_x', boss: 'boss_x', coreThree: false, forced: { victory: true, roundsPassed: 14, lpLeft: 8 }, bucket: 'win', played: { full: false, short4: false } },
  ],
}));
const cat = loadSeedCatalog({ catalogFile, fallbackFile, short4OutDir: OUT, extraSeeds: [1001, 1099] });
assert.equal(cat.source, 'catalog');
assert.deepEqual(cat.items.map((x) => x.seed), [1099, 1002, 1001, 1003], 'order followed, non-coreThree excluded, extra kept first');
const i1001 = cat.items.find((x) => x.seed === 1001);
assert.equal(i1001.forced.victory, true);
assert.equal(i1001.forced.roundsPassed, 14);
assert.equal(i1001.bucket, 'win');
assert.deepEqual(i1001.played, { full: true, short4: false });
const i1003 = cat.items.find((x) => x.seed === 1003);
assert.equal(i1003.bucket, 'lt10', 'bucket derived from roundsPassed when absent');
assert.equal(cat.items.find((x) => x.seed === 1099).custom, true);

// Missing/invalid catalog falls back to the legacy JSON (source and old metadata are optional).
fs.writeFileSync(fallbackFile, JSON.stringify({
  line: 'fallback', played: [2001], untried: [2002], order: [2002, 2001],
  seeds: null,
}));
const fb = loadSeedCatalog({ catalogFile: path.join(OUT, 'does-not-exist.json'), fallbackFile, short4OutDir: OUT, extraSeeds: [2003] });
assert.equal(fb.source, 'fallback');
assert.deepEqual(fb.items.map((x) => x.seed).sort(), [2001, 2002, 2003]);
assert.equal(fb.items.find((x) => x.seed === 2001).played.full, true);
assert.equal(fb.items.find((x) => x.seed === 2002).played.full, false);
assert.equal(fb.items.find((x) => x.seed === 2003).custom, true);

console.log('SEEDS SELFTEST OK', JSON.stringify({
  ok: true, catalogOrder: cat.items.map((x) => x.seed), fallbackOrder: fb.items.map((x) => x.seed),
  bucket: i1003.bucket, played: i1001.played,
}));
