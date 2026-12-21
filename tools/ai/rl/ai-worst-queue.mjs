#!/usr/bin/env node
// tools/ai/rl/ai-worst-queue.mjs — build the 「AI（新策略）最漏局面」 queue for the layout lab.
//
// The player: "为什么不用新的策略下，AI 漏得最多的几局让我来尝试会漏多少呢？" — so the states to hand over are the
// rounds in which the AI (the lab's own default buying arm) leaked the most, not human-recorded states (human leak
// counts are biased: the player retries/rolls back when a round leaks).
//
// What is run: for each seed of the 三核心 seed catalog (tools/ai/rl/seeds-catalog.json), a full bot match on
// act3autochess@V3_1_1 · coop1:ABYSS · 复奏 (band_bonus):
//   * the seat is a bot with the unit-score strategy created exactly as run-unit-score-ab.mjs does for arm `chess`:
//     createUnitScoreBot({ rerank: 'chess', band: 'band_bonus', base: 'legacy' }) — the model re-ranks the legacy buy
//     loop among affordable chess slots only (never buys items); everything else (levelUp / refresh / freeze / sell /
//     offers / arrange / rehearsal / battle) is the legacy bot; botRehearsal left at the engine default;
//   * VirtualScheduler, headless Match (same construction as run-unit-score-ab.mjs runOne) → deterministic.
// Every round's result is captured at settle() (m.lastResults): leaks (counted), killed, total, perfect, layerGains
// (sum + map), damageDealt, coins, lpAfter, funds, level, owned, deploy, bandId and the AI's board for that round.
//
// Ranking: AI leaks DESC → seed ASC → round ASC. `--top N` (default 20) keeps the head, with `--per-seed K`
// (default 2) as a diversity cap so the queue covers several seeds (K=0 = no cap). `--seeds N` (default 20) runs the
// first N seeds of the catalog `order` (use `--seed-list 1009,1012,...` for an explicit list; `--seeds 0` = all 70).
//
//   node tools/ai/rl/ai-worst-queue.mjs [--seeds 20] [--top 20] [--per-seed 2] [--arm chess]
//        [--out tools/ai/rl/layout-worst-queue-ai.json] [--dump-out tools/ai/rl/out/ai-worst-queue/matches.json]
//
// Output: tools/ai/rl/layout-worst-queue-ai.json —
//   { schema: 'sp-layout-worst-queue-ai/1', source: 'ai', version, arm, policy, band, botStrategyId,
//     seedsRun, seeds: [...], roundsTotal, ranking, top, perSeedCap, selected,
//     entries: [{ id: 'aNN', rank, seed, round, source: 'ai', arm, policy, aiLeaks, why,
//                 aiFight: { leaks, killed, total, perfect, layerGains, layerGainSum, damageDealt, coins },
//                 ai: { lpAfter, funds, level, owned, deploy, cap, bandId, board: [...] } }] }
// Consumed by `node tools/ai/rl/layout-lab.mjs --ai-queue` (or `--queue tools/ai/rl/layout-worst-queue-ai.json`).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// the arm is the act3autochess@V3_1_1 one (the lab's version): default the tools runtime to it unless --version was given
if (!process.argv.slice(2).includes('--version')) process.argv.push('--version', 'act3autochess@V3_1_1');
const { toolVersion } = await import('../../versions/runtime.mjs');
const { Match } = await import('../../../server/match/Match.js');
const { VirtualScheduler } = await import('../../../server/match/scheduler.js');
const { AI_ARM_DEFAULT, AI_BAND, AI_ROOM, AI_SEAT, AI_NOOP_LOG, aiData, aiModeOf, buildAiOpponent, aiPolicyLabel, snapBoard } = await import('./lab/ai-arm.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const argv = process.argv.slice(2);
const arg = (name, d) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const ARM = String(arg('arm', AI_ARM_DEFAULT));
const TOP = Math.max(1, Math.trunc(Number(arg('top', 20))) || 20);
const PER_SEED = Math.max(0, Math.trunc(Number(arg('per-seed', 2))) || 0);
const CATALOG = JSON.parse(fs.readFileSync(path.join(HERE, 'seeds-catalog.json'), 'utf8'));
const ORDER = (CATALOG.order || CATALOG.seeds.map((s) => s.seed)).map(Number);
const SEED_LIST = arg('seed-list', null);
const NSEEDS = Number(arg('seeds', 20)) || 0;
const SEEDS = SEED_LIST ? String(SEED_LIST).split(',').map((s) => Math.trunc(Number(s)) || 0).filter((n) => n > 0)
  : (NSEEDS <= 0 || NSEEDS >= ORDER.length ? ORDER : ORDER.slice(0, NSEEDS));
const OUT = path.resolve(arg('out', path.join(HERE, 'layout-worst-queue-ai.json')));
const DUMP = path.resolve(arg('dump-out', path.join(HERE, 'out', 'ai-worst-queue', 'matches.json')));

/** One full bot match of the arm on one seed; returns per-round rows (captured at settle). */
function runSeed(seed) {
  const data = aiData();
  const { mode, modeId, difficulty } = aiModeOf(data);
  const sched = new VirtualScheduler();
  const pid = AI_SEAT.playerId;
  const seats = [{ ...AI_SEAT }];
  const errors = [];
  const log = { ...AI_NOOP_LOG, error: (...a) => errors.push(a.map(String).join(' ')) };
  let summary = null;
  const { strategy, stats } = buildAiOpponent(ARM);
  const m = new Match({
    roomCode: AI_ROOM, mode, difficulty, modeId, seats, seed, data, log, scheduler: sched,
    botStrategy: strategy, botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  const ps = m.players.get(pid);
  const rounds = [];
  const captured = new Set();
  // the board the bot pressed Ready with (snapshot right before ps.setReady(true) — the arrangement it actually
  // fought with; at settle the board can already be different, e.g. cleared by the final defeat)
  const prepBoards = new Map();
  const origSetReady = ps.setReady.bind(ps);
  ps.setReady = function patchedSetReady(v) {
    if (v === true && !prepBoards.has(m.round)) { try { prepBoards.set(m.round, { board: snapBoard(ps), funds: ps.funds, level: ps.shop.level, owned: ps.allChess().length, deploy: ps.deployCount, cap: ps.deployCap, lpBefore: ps.lp }); } catch { /* ignore */ } }
    return origSetReady(v);
  };
  const capture = (why) => {
    const r = m.lastResults.get(pid);
    if (!r) return;
    const round = m.round;
    const key = round;
    if (captured.has(key)) return;
    captured.add(key);
    const leaked = (r.leaked || []).filter((l) => l && l.counted !== false);
    const gains = r.layerGains && typeof r.layerGains === 'object' ? r.layerGains : {};
    const prep = prepBoards.get(round) || { board: snapBoard(ps), funds: ps.funds, level: ps.shop.level, owned: ps.allChess().length, deploy: ps.deployCount, cap: ps.deployCap };
    rounds.push({
      round, phase: m.phase, why,
      leaks: leaked.length, killed: Number(r.killed) || 0, total: Number(r.total) || 0, perfect: !!r.perfect,
      layerGains: gains, layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0),
      damageDealt: Math.round(Number(r.damageDealt) || 0), coins: Number(r.coins) || 0,
      lpAfter: ps.lp, funds: prep.funds, level: prep.level, owned: prep.owned,
      deploy: prep.deploy, cap: prep.cap, bandId: ps.bandId ?? null,
      board: prep.board,
      lpBeforeRound: prep.lpBefore ?? null,
      boardAtSettle: snapBoard(ps),
    });
  };
  const origSettle = m.settle.bind(m);
  m.settle = function patchedSettle(...a) {
    const r = origSettle(...a);
    try { capture('settle'); } catch (e) { errors.push(`capture ${String(e && e.message || e)}`); }
    return r;
  };
  const t0 = Date.now();
  m.start();
  let steps = 0;
  for (; steps < 5e6; steps++) {
    if (summary != null) break;
    if (!m.sched.runNext()) break;
  }
  // a final round that ends the match without settle() (final assault / result screen): take its result once
  try { capture('end'); } catch { /* ignore */ }
  const ms = Date.now() - t0;
  const rec = {
    seed, arm: ARM, botStrategyId: strategy.id ?? null, band: ps.bandId ?? null, victory: !!(summary && summary.victory),
    roundsPassed: summary ? summary.roundsPassed : (rounds.length ? Math.max(...rounds.map((x) => x.round)) : 0), ended: summary != null,
    errors: errors.length + m.errorCount, ms, rounds,
  };
  try { m.dispose(); } catch { /* ignore */ }
  return rec;
}

const dump = { schema: 'sp-ai-worst-queue-matches/1', version: toolVersion, generatedAt: new Date().toISOString(), source: 'ai', arm: ARM, policy: aiPolicyLabel(ARM), band: AI_BAND, matches: [] };
const all = [];
const perSeedLeaks = [];
for (const seed of SEEDS) {
  const rec = runSeed(seed);
  dump.matches.push(rec);
  const total = rec.rounds.reduce((s, r) => s + r.leaks, 0);
  perSeedLeaks.push({ seed, rounds: rec.rounds.length, totalLeaks: total, maxLeaks: rec.rounds.reduce((a, r) => Math.max(a, r.leaks), 0), victory: rec.victory, errors: rec.errors, ms: rec.ms });
  console.log(`seed ${seed}: rounds ${rec.rounds.length}, leaks total ${total}, max ${perSeedLeaks[perSeedLeaks.length - 1].maxLeaks}, ${rec.victory ? 'win' : 'loss'} R${rec.roundsPassed}, errors ${rec.errors}, ${rec.ms} ms`);
  for (const r of rec.rounds) all.push({ seed, ...r });
  fs.mkdirSync(path.dirname(DUMP), { recursive: true });
  fs.writeFileSync(DUMP, JSON.stringify(dump));
}

// ranking: AI leaks DESC → seed ASC → round ASC
all.sort((a, b) => (b.leaks - a.leaks) || (a.seed - b.seed) || (a.round - b.round));
const picked = [];
const perSeed = new Map();
for (const r of all) {
  if (picked.length >= TOP) break;
  const k = perSeed.get(r.seed) || 0;
  if (PER_SEED > 0 && k >= PER_SEED) continue;
  perSeed.set(r.seed, k + 1);
  picked.push(r);
}
const entries = picked.map((r, i) => ({
  id: `a${String(i + 1).padStart(2, '0')}`,
  rank: i + 1, seed: r.seed, round: r.round, source: 'ai', arm: ARM, policy: aiPolicyLabel(ARM),
  aiLeaks: r.leaks,
  why: `AI（unit-score 臂 ${ARM} + legacy 布阵）这回合漏了 ${r.leaks} 个`,
  aiFight: { leaks: r.leaks, killed: r.killed, total: r.total, perfect: r.perfect, layerGains: r.layerGains, layerGainSum: r.layerGainSum, damageDealt: r.damageDealt, coins: r.coins },
  ai: { lpAfter: r.lpAfter, funds: r.funds, level: r.level, owned: r.owned, deploy: r.deploy, cap: r.cap, bandId: r.bandId, board: r.board },
}));
const out = {
  schema: 'sp-layout-worst-queue-ai/1', source: 'ai', version: toolVersion, generatedAt: new Date().toISOString(),
  arm: ARM, policy: aiPolicyLabel(ARM), band: AI_BAND, catalog: 'tools/ai/rl/seeds-catalog.json',
  seedsRun: SEEDS.length, seeds: SEEDS, roundsTotal: all.length, ranking: 'aiLeaks (AI 每回合漏怪数) desc → seed asc → round asc',
  top: TOP, perSeedCap: PER_SEED, selected: entries.length,
  matchDump: path.relative(ROOT, DUMP).replace(/\\/g, '/'),
  entries,
};
fs.writeFileSync(OUT, JSON.stringify(out, null, 1) + '\n');
fs.mkdirSync(path.dirname(DUMP), { recursive: true });
fs.writeFileSync(DUMP, JSON.stringify(dump));
console.log(`\nruns: ${SEEDS.length} seeds, ${all.length} rounds; leaks sum ${all.reduce((s, r) => s + r.leaks, 0)}; rounds with leaks>0: ${all.filter((r) => r.leaks > 0).length}`);
console.log(`wrote ${path.relative(ROOT, OUT)} — top ${entries.length} (per-seed cap ${PER_SEED || 'none'})`);
console.log('| rank | id | seed | round | AI leaks | killed/total | layerGains | damage | deploy |');
console.log('|---|---|---|---|---|---|---|---|---|');
for (const e of entries) console.log(`| ${e.rank} | ${e.id} | ${e.seed} | ${e.round} | **${e.aiLeaks}** | ${e.aiFight.killed}/${e.aiFight.total} | ${e.aiFight.layerGainSum} | ${e.aiFight.damageDealt} | ${e.ai.deploy} |`);
const rest = all.slice(0, 40).filter((r) => !picked.includes(r)).slice(0, 6);
console.log('next candidates (not queued): ' + rest.map((r) => `${r.seed} R${r.round}:${r.leaks}`).join(', '));
