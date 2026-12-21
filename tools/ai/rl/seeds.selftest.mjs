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
// Live played overlay fixtures: a stopped short4 run, an aborted short4 run, finished recorder attempts
// (with and without progress), and a running recorder attempt whose progress is only in its JSONL.
fs.mkdirSync(path.join(OUT, 'short4', 'runs'), { recursive: true });
fs.writeFileSync(path.join(OUT, 'short4', 'runs', 'run-001.manifest.json'), JSON.stringify({ profile: 'short4', seed: 1003, status: 'stopped' }));
fs.writeFileSync(path.join(OUT, 'short4', 'runs', 'run-002.manifest.json'), JSON.stringify({ profile: 'short4', seed: 1099, status: 'aborted' }));
const recRoot = path.join(OUT, 'browser-recorder');
const writeAttempt = (seed, attempt, manifest, rows = null) => {
  const dir = path.join(recRoot, `seed-${seed}`, 'attempts');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `attempt-${String(attempt).padStart(3, '0')}.manifest.json`), JSON.stringify(manifest));
  if (rows) fs.writeFileSync(path.join(dir, `attempt-${String(attempt).padStart(3, '0')}.jsonl`), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
};
writeAttempt(1002, 1, { seed: 1002, status: 'ended', discarded: false, counts: { accepted: 0, checkpoints: 0 } });
writeAttempt(1003, 1, { seed: 1003, status: 'ended', discarded: false, counts: { accepted: 1, checkpoints: 1 } });
writeAttempt(1099, 1, { seed: 1099, status: 'running', discarded: false }, [{ kind: 'checkpoint', round: 1, phase: 'PREP' }]);

const cat = loadSeedCatalog({
  catalogFile, fallbackFile, short4OutDir: path.join(OUT, 'short4'), fullOutDir: recRoot, extraSeeds: [1001, 1099],
});
assert.equal(cat.source, 'catalog');
assert.deepEqual(cat.items.map((x) => x.seed), [1099, 1002, 1001, 1003], 'order followed, non-coreThree excluded, extra kept first');
const i1001 = cat.items.find((x) => x.seed === 1001);
assert.equal(i1001.forced.victory, true);
assert.equal(i1001.forced.roundsPassed, 14);
assert.equal(i1001.bucket, 'win');
assert.deepEqual(i1001.played, { full: true, short4: false });
const i1003 = cat.items.find((x) => x.seed === 1003);
assert.equal(i1003.bucket, 'lt10', 'bucket derived from roundsPassed when absent');
assert.deepEqual(i1003.played, { full: true, short4: true }, 'live full attempt + stopped short4 run overlay the catalog');
const i1002 = cat.items.find((x) => x.seed === 1002);
assert.deepEqual(i1002.played, { full: false, short4: true }, 'attempt without progress does not mark full played');
const i1099 = cat.items.find((x) => x.seed === 1099);
assert.equal(i1099.custom, true);
assert.deepEqual(i1099.played, { full: true, short4: false }, 'running attempt JSONL progress overlays; aborted short4 run does not');

// Missing/invalid catalog falls back to the legacy JSON (source and old metadata are optional).
fs.writeFileSync(fallbackFile, JSON.stringify({
  line: 'fallback', played: [2001], untried: [2002], order: [2002, 2001],
  seeds: null,
}));
const fb = loadSeedCatalog({
  catalogFile: path.join(OUT, 'does-not-exist.json'), fallbackFile,
  short4OutDir: path.join(OUT, 'short4'), fullOutDir: path.join(OUT, 'no-recorder'), extraSeeds: [2003],
});
assert.equal(fb.source, 'fallback');
assert.deepEqual(fb.items.map((x) => x.seed).sort(), [2001, 2002, 2003]);
assert.equal(fb.items.find((x) => x.seed === 2001).played.full, true);
assert.equal(fb.items.find((x) => x.seed === 2002).played.full, false);
assert.equal(fb.items.find((x) => x.seed === 2003).custom, true);

console.log('SEEDS SELFTEST OK', JSON.stringify({
  ok: true, catalogOrder: cat.items.map((x) => x.seed), fallbackOrder: fb.items.map((x) => x.seed),
  bucket: i1003.bucket, played: i1001.played,
}));
