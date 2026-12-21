// tools/ai/rl/seed-filter.selftest.mjs — pure checks for the dock's mode/played/bucket/stage filtering.
// Run: node tools/ai/rl/seed-filter.selftest.mjs

import assert from 'node:assert/strict';
import {
  seedPlayed, seedBucketOf, seedStages, seedOptionLabel, filterSeedItems,
} from '../../../public/js/ui/aiLabSeedFilter.js';

const items = [
  { seed: 1001, stage: 'map_a', forced: { victory: true, roundsPassed: 14 }, bucket: 'win', played: { full: true, short4: false } },
  { seed: 1002, stage: 'map_b', forced: { victory: false, roundsPassed: 13 }, bucket: 'ge13', played: { full: false, short4: true } },
  { seed: 1003, stage: 'map_a', forced: { victory: false, roundsPassed: 8 }, bucket: 'lt10', played: { full: false, short4: false } },
  { seed: 1004, stage: 'map_c', forced: { victory: false, roundsPassed: 6 }, bucket: 'lt7', played: { full: false, short4: false } },
];
const seeds = (arr) => arr.map((x) => x.seed);

assert.equal(seedPlayed(items[0], 'full'), true);
assert.equal(seedPlayed(items[0], 'short4'), false);
assert.equal(seedPlayed({ played: true }, 'full'), true, 'legacy boolean is full-only');
assert.equal(seedPlayed({ played: true }, 'short4'), false);
assert.deepEqual(seeds(filterSeedItems(items, { mode: 'full', played: 'played' })), [1001]);
assert.deepEqual(seeds(filterSeedItems(items, { mode: 'short4', played: 'played' })), [1002]);
assert.deepEqual(seeds(filterSeedItems(items, { mode: 'full', played: 'unplayed' })), [1002, 1003, 1004]);
assert.deepEqual(seeds(filterSeedItems(items, { mode: 'short4', played: 'unplayed' })), [1001, 1003, 1004]);
assert.deepEqual(seeds(filterSeedItems(items, { bucket: 'ge13' })), [1002]);
assert.deepEqual(seeds(filterSeedItems(items, { bucket: 'win' })), [1001]);
assert.deepEqual(seeds(filterSeedItems(items, { stage: 'map_a' })), [1001, 1003]);
assert.deepEqual(seeds(filterSeedItems(items, { bucket: 'lt10', stage: 'map_a', mode: 'short4', played: 'unplayed' })), [1003]);
assert.deepEqual(seedStages(items), ['map_a', 'map_b', 'map_c']);

assert.equal(seedBucketOf({ forced: { victory: true, roundsPassed: 14 } }), 'win');
assert.equal(seedBucketOf({ forced: { victory: false, roundsPassed: 13 } }), 'ge13');
assert.equal(seedBucketOf({ forced: { victory: false, roundsPassed: 12 } }), 'lt13');
assert.equal(seedBucketOf({ forced: { victory: false, roundsPassed: 9 } }), 'lt10');
assert.equal(seedBucketOf({ forced: { victory: false, roundsPassed: 6 } }), 'lt7');
assert.match(seedOptionLabel(items[1], 'short4'), /1002（已打）.*复奏负 R13/);
assert.match(seedOptionLabel(items[0], 'full'), /1001（已打）.*复奏胜 R14.*map_a/);

console.log('SEED FILTER SELFTEST OK', JSON.stringify({
  ok: true, fullPlayed: seeds(filterSeedItems(items, { mode: 'full', played: 'played' })),
  short4Played: seeds(filterSeedItems(items, { mode: 'short4', played: 'played' })),
  mapA: seeds(filterSeedItems(items, { stage: 'map_a' })),
}));
