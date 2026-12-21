#!/usr/bin/env node
// tools/ai/rl/layout-worst-queue.mjs — build the 「最漏怪局面」 queue for the layout lab from the human-vs-legacy
// benchmark (out/human-vs-legacy-layout/result-8x12.json, 8 seeds × rounds 2..13 = 96 states).
//
// Each state is a recorded human game replayed to just before its round's g.ready: `human.board` is the board the
// human pressed Ready with, `humanFight.leaks` is how many enemies leaked through the HUMAN's own board at that
// moment, `legacyFight.leaks` is what the legacy bot's final arrangement leaked on the same state.
//
// WHOSE LEAKS: the player asked for "漏怪最多的那些局面，让他来亲手改" — the states the HUMAN's own board leaked in.
// Ranking by the legacy arm was wrong: the worst legacy states (e.g. 1035 R13, legacy 15) were states where the
// human's own board leaked 0 — there was nothing for the player to fix there. So the queue is:
//   * ONLY states with `humanFight.leaks > 0` (the player's own board leaked);
//   * sorted by `humanFight.leaks` DESC; ties: seed ASC, round ASC (stable); `legacyFight.leaks` is shown as context
//     only and is NOT a sort key;
//   * default: ALL such states (7 of the 96); `--top N` truncates the head.
//
//   node tools/ai/rl/layout-worst-queue.mjs [--from out/human-vs-legacy-layout/result-8x12.json] [--top N]
//        [--out tools/ai/rl/layout-worst-queue.json]
//
// Output (committed): layout-worst-queue.json — { schema: 'sp-layout-worst-queue/1', entries: [{ id, rank, seed, round,
// attempt, source, leaks: { human, legacy }, why, benchmark: {...} }] }. Consumed by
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
const TOP_RAW = arg('top', null);
const TOP = TOP_RAW == null ? null : Math.max(1, Math.trunc(Number(TOP_RAW)) || 1);

const result = JSON.parse(fs.readFileSync(FROM, 'utf8'));
const states = Array.isArray(result.states) ? result.states : [];
const usable = states.filter((s) => s && s.legacyFight && s.humanFight && Array.isArray(s.human?.board));
const skipped = states.length - usable.length;
// the player's own leaked states only
const leaking = usable.filter((s) => (Number(s.humanFight.leaks) || 0) > 0);

const short = (f) => (f ? {
  leaks: Number(f.leaks) || 0, killed: Number(f.killed) || 0, total: Number(f.total) || 0, perfect: !!f.perfect,
  layerGainSum: Number(f.layerGainSum) || 0, damageDealt: Math.round(Number(f.damageDealt) || 0), coins: Number(f.coins) || 0,
} : null);

// human leaks DESC, then seed ASC, round ASC — legacy leaks is NOT a key (only shown)
const sorted = [...leaking].sort((a, b) =>
  ((Number(b.humanFight.leaks) || 0) - (Number(a.humanFight.leaks) || 0)) ||
  (a.seed - b.seed) || (a.round - b.round));
const selected = TOP == null ? sorted : sorted.slice(0, TOP);
const entries = selected.map((s, i) => {
  const hl = Number(s.humanFight.leaks) || 0;
  const ll = Number(s.legacyFight.leaks) || 0;
  return {
    id: `q${String(i + 1).padStart(2, '0')}`,
    rank: i + 1,
    seed: Number(s.seed), round: Number(s.round), attempt: s.attempt ?? null,
    source: `out/human-vs-legacy-layout/result-8x12.json (seed ${s.seed}, round ${s.round})`,
    leaks: { human: hl, legacy: ll },
    why: `人类当时漏了 ${hl} 个（legacy 当时漏 ${ll} 个）`,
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
  source: { file: path.relative(ROOT, FROM).replace(/\\/g, '/'), schema: result.schema ?? null, states: states.length, usable: usable.length, skipped, humanLeaking: leaking.length },
  ranking: 'humanFight.leaks desc → seed asc → round asc (only humanFight.leaks > 0; legacyFight.leaks shown only)',
  onlyHumanLeaks: true,
  totalStates: states.length,
  humanLeakingStates: leaking.length,
  selected: entries.length,
  entries,
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
console.log(`wrote ${path.relative(ROOT, OUT)} — ${entries.length} of ${leaking.length} states where the HUMAN's own board leaked (of ${states.length} states; usable ${usable.length}, skipped ${skipped})`);
console.log('| rank | id | seed | R | **human leaks** | legacy leaks (context) | human dmg | legacy dmg | human deploy | legacy deploy |');
console.log('|---|---|---|---|---|---|---|---|---|---|');
for (const e of entries) {
  console.log(`| ${e.rank} | ${e.id} | ${e.seed} | ${e.round} | **${e.leaks.human}** | ${e.leaks.legacy} | ${e.benchmark.humanFight.damageDealt} | ${e.benchmark.legacyFight ? e.benchmark.legacyFight.damageDealt : '-'} | ${e.benchmark.human.deploy ?? '-'} | ${e.benchmark.legacyDeploy ?? '-'} |`);
}
const rest = sorted.slice(entries.length);
if (rest.length) console.log(`not queued (--top ${entries.length}): ${rest.map((s) => `${s.seed} R${s.round} human ${s.humanFight.leaks}`).join(', ')}`);
const zero = usable.filter((s) => !((Number(s.humanFight.leaks) || 0) > 0));
console.log(`excluded: ${zero.length} states with humanFight.leaks == 0 (even when the legacy arm leaked there — e.g. ${zero.filter((s) => s.legacyFight.leaks >= 6).slice(0, 4).map((s) => `${s.seed} R${s.round}: legacy ${s.legacyFight.leaks}/human 0`).join(', ')})`);
