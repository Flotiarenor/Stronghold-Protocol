#!/usr/bin/env node
// tools/ai/rl/layout-worst-queue.mjs — build the 「最漏怪局面」 queue for the layout lab from the human-vs-legacy
// benchmark (out/human-vs-legacy-layout/result-8x12.json, 8 seeds × rounds 2..13 = 96 states).
//
// Each state is a recorded human game replayed to just before its round's g.ready: `human.board` is the board the
// human pressed Ready with, `humanFight.leaks` / `legacyFight.leaks` are the leaks of the human's own board and of
// the legacy bot's final arrangement on the same state. The queue ranks by the LEGACY arm's leaks (the layout the
// bot produced — the thing the player is asked to beat by hand), ties by the human's own leaks, then seed/round.
//
//   node tools/ai/rl/layout-worst-queue.mjs [--from out/human-vs-legacy-layout/result-8x12.json] [--top 20]
//        [--out tools/ai/rl/layout-worst-queue.json]
//
// Output (committed): layout-worst-queue.json — { schema: 'sp-layout-worst-queue/1', entries: [{ id, rank, seed, round,
// attempt, source, leaks: { legacy, human }, benchmark: {...} }] }. Consumed by
// `node tools/ai/rl/layout-lab.mjs --queue tools/ai/rl/layout-worst-queue.json`.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const argv = process.argv.slice(2);
const arg = (name, d) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const FROM = path.resolve(arg('from', path.join(HERE, 'out', 'human-vs-legacy-layout', 'result-8x12.json')));
const OUT = path.resolve(arg('out', path.join(HERE, 'layout-worst-queue.json')));
const TOP = Math.max(1, Math.trunc(Number(arg('top', 20))) || 20);

const result = JSON.parse(fs.readFileSync(FROM, 'utf8'));
const states = Array.isArray(result.states) ? result.states : [];
const usable = states.filter((s) => s && s.legacyFight && s.humanFight && Array.isArray(s.human?.board));
const skipped = states.length - usable.length;

const short = (f) => (f ? {
  leaks: Number(f.leaks) || 0, killed: Number(f.killed) || 0, total: Number(f.total) || 0, perfect: !!f.perfect,
  layerGainSum: Number(f.layerGainSum) || 0, damageDealt: Math.round(Number(f.damageDealt) || 0), coins: Number(f.coins) || 0,
} : null);

const sorted = [...usable].sort((a, b) =>
  (b.legacyFight.leaks - a.legacyFight.leaks) ||
  (b.humanFight.leaks - a.humanFight.leaks) ||
  (a.seed - b.seed) || (a.round - b.round));
const entries = sorted.slice(0, TOP).map((s, i) => {
  const hl = Number(s.humanFight.leaks) || 0;
  const ll = Number(s.legacyFight.leaks) || 0;
  return {
    id: `q${String(i + 1).padStart(2, '0')}`,
    rank: i + 1,
    seed: Number(s.seed), round: Number(s.round), attempt: s.attempt ?? null,
    source: `out/human-vs-legacy-layout/result-8x12.json (seed ${s.seed}, round ${s.round})`,
    leaks: { legacy: ll, human: hl },
    why: ll > hl
      ? `legacy 臂摆出来的阵容漏了 ${ll} 个；同一状态人类原盘漏 ${hl} 个（差 ${ll - hl}）`
      : (ll === hl ? `legacy 与人类原盘都漏 ${ll} 个（并列时按人类漏怪数、seed/round 排）` : `legacy 漏 ${ll} 个，人类原盘漏 ${hl} 个`),
    benchmark: {
      version: result.version ?? null,
      human: { board: (s.human.board || []).map((p) => ({ uid: p.uid, kind: p.kind, id: p.id, row: p.row, col: p.col, dir: p.dir, items: p.items || [] })), deploy: s.human.deploy ?? null, cap: s.human.cap ?? null, level: s.human.level ?? null, funds: s.human.funds ?? null },
      humanFight: short(s.humanFight),
      legacyFight: short(s.legacyFight),
      legacyDeploy: s.legacy?.deploy ?? null,
      compare: s.compare ? { humanDeploy: s.compare.humanDeploy, legacyDeploy: s.compare.legacyDeploy, sameTile: s.compare.sameTile, both: s.compare.both } : null,
    },
  };
});

const out = {
  schema: 'sp-layout-worst-queue/1',
  version: result.version ?? 'act3autochess@V3_1_1',
  generatedAt: new Date().toISOString(),
  source: { file: path.relative(ROOT, FROM).replace(/\\/g, '/'), schema: result.schema ?? null, states: states.length, usable: usable.length, skipped },
  ranking: 'legacyFight.leaks desc → humanFight.leaks desc → seed asc → round asc',
  totalStates: states.length,
  selected: entries.length,
  entries,
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${path.relative(ROOT, OUT)} — ${entries.length} of ${states.length} states (usable ${usable.length}, skipped ${skipped})`);
console.log('| rank | id | seed | R | legacy leaks | human leaks | legacy dmg | human dmg | legacy deploy | human deploy |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const e of entries) {
  console.log(`| ${e.rank} | ${e.id} | ${e.seed} | ${e.round} | ${e.leaks.legacy} | ${e.leaks.human} | ${e.benchmark.legacyFight ? e.benchmark.legacyFight.damageDealt : '-'} | ${e.benchmark.humanFight.damageDealt} | ${e.benchmark.legacyDeploy ?? '-'} | ${e.benchmark.human.deploy ?? '-'} |`);
}
const rest = sorted.slice(TOP);
console.log(`next (not queued): ${rest.slice(0, 8).map((s) => `${s.seed} R${s.round}:${s.legacyFight.leaks}`).join(', ')}`);
