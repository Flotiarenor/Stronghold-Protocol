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
const { AI_ARM_DEFAULT, AI_BAND, AI_ROOM, AI_SEAT, AI_NOOP_LOG, AI_FOCUS_DEFAULT, AI_STRATEGY_DEFAULT, aiData, aiModeOf, buildAiOpponent, aiPolicyLabel, snapBoard, normalizeFocus, focusStats, chessHasBond, forceEmptyDiyBring } = await import('./lab/ai-arm.mjs');

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const argv = process.argv.slice(2);
const arg = (name, d) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const ARM = String(arg('arm', AI_ARM_DEFAULT));
// 莱塔尼亚线: --focus lethaniaShip (default) = the bot's plan focus is forced to 莱塔尼亚; --focus auto = the old legacy heuristic (non-莱塔尼亚)
const FOCUS = normalizeFocus(arg('focus', AI_FOCUS_DEFAULT));
const STRATEGY = FOCUS ? (FOCUS === AI_FOCUS_DEFAULT ? AI_STRATEGY_DEFAULT : FOCUS) : 'auto';
const POLICY = aiPolicyLabel(ARM, FOCUS);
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
  const { strategy, stats } = buildAiOpponent(ARM, { focus: FOCUS });
  const m = new Match({
    roomCode: AI_ROOM, mode, difficulty, modeId, seats, seed, data, log, scheduler: sched,
    botStrategy: strategy, botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  // 自选编队空（人类 g.diyBring { slots: [] }）—— 与 layout-lab-ai-queue-match.mjs 的重放同一个补丁，否则 bot 的自选会进状态。
  // 只对莱塔尼亚线（focus = lethaniaShip）；旧的 --focus auto 线保持 bot 自选（这样旧 non-lethania 队列文件仍可原样重放）。
  if (FOCUS === AI_FOCUS_DEFAULT) forceEmptyDiyBring(m, pid);
  const ps = m.players.get(pid);
  const rounds = [];
  const captured = new Set();
  // the board the bot pressed Ready with (snapshot right before ps.setReady(true) — the arrangement it actually
  // fought with; at settle the board can already be different, e.g. cleared by the final defeat)
  const prepBoards = new Map();
  const origSetReady = ps.setReady.bind(ps);
  ps.setReady = function patchedSetReady(v) {
    if (v === true && !prepBoards.has(m.round)) { try { prepBoards.set(m.round, { board: snapBoard(ps), funds: ps.funds, level: ps.shop.level, owned: ps.allChess().length, deploy: ps.deployCount, cap: ps.deployCap, lpBefore: ps.lp, lethania: focusStats(m, ps, AI_FOCUS_DEFAULT) }); } catch { /* ignore */ } }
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
    const prep = prepBoards.get(round) || { board: snapBoard(ps), funds: ps.funds, level: ps.shop.level, owned: ps.allChess().length, deploy: ps.deployCount, cap: ps.deployCap, lethania: null };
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
      // 莱塔尼亚 composition AT THE READY-TIME snapshot of this round (what the AI actually fielded; at settle a defeat
      // has already cleared the board): plan focus, owned/deployed 莱塔尼亚 members, active tier / layers
      lethania: prep.lethania || focusStats(m, ps, AI_FOCUS_DEFAULT),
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
  const gd = ps.gd || m.gd;
  const purchased = Array.isArray(stats.purchases) ? stats.purchases : [];
  const boughtChess = purchased.filter((p) => p && p.kind === 'chess');
  const boughtLeth = boughtChess.filter((p) => chessHasBond(gd, p.id, AI_FOCUS_DEFAULT)).length;
  const boughtItems = purchased.filter((p) => p && p.kind === 'item').length;
  let endStats = null; try { endStats = focusStats(m, ps, AI_FOCUS_DEFAULT); } catch { endStats = null; }
  const rec = {
    seed, arm: ARM, focus: FOCUS, botStrategyId: strategy.id ?? null, band: ps.bandId ?? null, victory: !!(summary && summary.victory),
    purchases: { total: purchased.length, chess: boughtChess.length, lethaniaChess: boughtLeth, items: boughtItems, lethaniaShare: boughtChess.length ? Math.round((boughtLeth / boughtChess.length) * 1000) / 1000 : null },
    end: endStats,
    roundsPassed: summary ? summary.roundsPassed : (rounds.length ? Math.max(...rounds.map((x) => x.round)) : 0), ended: summary != null,
    errors: errors.length + m.errorCount, ms, rounds,
  };
  try { m.dispose(); } catch { /* ignore */ }
  return rec;
}

const dump = { schema: 'sp-ai-worst-queue-matches/1', version: toolVersion, generatedAt: new Date().toISOString(), source: 'ai', arm: ARM, focus: FOCUS, strategy: STRATEGY, policy: POLICY, band: AI_BAND, matches: [] };
const all = [];
const perSeedLeaks = [];
for (const seed of SEEDS) {
  const rec = runSeed(seed);
  dump.matches.push(rec);
  const total = rec.rounds.reduce((s, r) => s + r.leaks, 0);
  perSeedLeaks.push({ seed, rounds: rec.rounds.length, totalLeaks: total, maxLeaks: rec.rounds.reduce((a, r) => Math.max(a, r.leaks), 0), victory: rec.victory, errors: rec.errors, ms: rec.ms });
  const e = rec.end || {};
  const focusSeen = [...new Set(rec.rounds.map((r) => r.lethania?.focus).filter(Boolean))].join('/');
  console.log(`seed ${seed}: rounds ${rec.rounds.length}, leaks total ${total}, max ${perSeedLeaks[perSeedLeaks.length - 1].maxLeaks}, ${rec.victory ? 'win' : 'loss'} R${rec.roundsPassed}, errors ${rec.errors}, ${rec.ms} ms | focus=${focusSeen || '-'} | 莱塔尼亚: end owned ${e.lethaniaOwned ?? '?'}/${e.ownedChess ?? '?'}, bought ${rec.purchases.lethaniaChess}/${rec.purchases.chess} chess (+${rec.purchases.items} items), tier ${e.lethaniaTier ?? '?'}${e.lethaniaActive ? ' active' : ''}`);
  for (const r of rec.rounds) all.push({ seed, ...r });
  fs.mkdirSync(path.dirname(DUMP), { recursive: true });
  fs.writeFileSync(DUMP, JSON.stringify(dump));
}

// ---- 莱塔尼亚 (focus) evidence over all rounds / matches -----------------------------------------------------
const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
const r3 = (v) => (v == null ? null : Math.round(v * 1000) / 1000);
const ownedSh = all.filter((r) => r.lethania && r.lethania.ownedChess > 0).map((r) => r.lethania.lethaniaOwned / r.lethania.ownedChess);
const deploySh = all.filter((r) => r.lethania && r.lethania.deployChess > 0).map((r) => r.lethania.lethaniaDeploy / r.lethania.deployChess);
const boughtChessAll = dump.matches.reduce((s, m) => s + (m.purchases?.chess || 0), 0);
const boughtLethAll = dump.matches.reduce((s, m) => s + (m.purchases?.lethaniaChess || 0), 0);
const boughtItemsAll = dump.matches.reduce((s, m) => s + (m.purchases?.items || 0), 0);
const lethaniaStats = {
  targetBond: AI_FOCUS_DEFAULT, focus: FOCUS,
  rounds: all.length,
  roundsWithFocusLethania: all.filter((r) => r.lethania && r.lethania.focus === AI_FOCUS_DEFAULT).length,
  roundsWithLethaniaActive: all.filter((r) => r.lethania && r.lethania.lethaniaActive).length,
  roundsWithLethaniaTierAtLeast2: all.filter((r) => r.lethania && r.lethania.lethaniaTier >= 2).length,
  avgLethaniaOwnedShare: r3(mean(ownedSh)), avgLethaniaDeployShare: r3(mean(deploySh)),
  avgLethaniaOwned: r3(mean(all.map((r) => r.lethania?.lethaniaOwned ?? 0))),
  avgLethaniaDeploy: r3(mean(all.map((r) => r.lethania?.lethaniaDeploy ?? 0))),
  avgLethaniaBases: r3(mean(all.map((r) => r.lethania?.lethaniaBases ?? 0))),
  avgLethaniaLayers: r3(mean(all.map((r) => r.lethania?.lethaniaLayers ?? 0))),
  purchases: { chess: boughtChessAll, lethaniaChess: boughtLethAll, items: boughtItemsAll, lethaniaShareOfChess: boughtChessAll ? r3(boughtLethAll / boughtChessAll) : null },
  matches: dump.matches.map((m) => ({ seed: m.seed, victory: m.victory, rounds: m.rounds.length, roundsPassed: m.roundsPassed, focus: [...new Set(m.rounds.map((r) => r.lethania?.focus).filter(Boolean))],
    endOwned: [m.end?.lethaniaOwned ?? null, m.end?.ownedChess ?? null], endTier: m.end?.lethaniaTier ?? null, bought: [m.purchases?.lethaniaChess ?? 0, m.purchases?.chess ?? 0, m.purchases?.items ?? 0] })),
};
// 莱塔尼亚线 goal milestones (owned distinct counts at the ready-time snapshot) and the shop levels reached, for the report
{
  const lineOf = (r) => r.lethania?.line?.counts || {};
  const firstRound = (pred) => { let best = null; for (const r of all) if (pred(r) && (best == null || r.round < best)) best = r.round; return best; };
  const perMatch = dump.matches.map((m) => {
    const rs = m.rounds;
    const first = (pred) => { const r = rs.find(pred); return r ? r.round : null; };
    return { seed: m.seed, victory: m.victory, rounds: rs.length,
      firstLethania3: first((r) => (r.lethania?.line?.counts?.lethaniaShip ?? 0) >= 3),
      firstArcane3: first((r) => (r.lethania?.line?.counts?.arcaneShip ?? 0) >= 3),
      firstPreci3: first((r) => (r.lethania?.line?.counts?.preciShip ?? 0) >= 3),
      firstLethania6: first((r) => (r.lethania?.line?.counts?.lethaniaShip ?? 0) >= 6),
      firstLevel2: first((r) => (r.level ?? 0) >= 2), firstLevel3: first((r) => (r.level ?? 0) >= 3),
      firstLevel4: first((r) => (r.level ?? 0) >= 4), firstLevel5: first((r) => (r.level ?? 0) >= 5),
      maxLevel: Math.max(0, ...rs.map((r) => r.level ?? 0)) };
  });
  const med = (xs) => { const v = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b); return v.length ? v[Math.floor(v.length / 2)] : null; };
  lethaniaStats.milestones = {
    firstRoundOverall: {
      lethania3: firstRound((r) => (lineOf(r).lethaniaShip ?? 0) >= 3), arcane3: firstRound((r) => (lineOf(r).arcaneShip ?? 0) >= 3),
      preci3: firstRound((r) => (lineOf(r).preciShip ?? 0) >= 3), lethania6: firstRound((r) => (lineOf(r).lethaniaShip ?? 0) >= 6),
      level2: firstRound((r) => (r.level ?? 0) >= 2), level3: firstRound((r) => (r.level ?? 0) >= 3),
      level4: firstRound((r) => (r.level ?? 0) >= 4), level5: firstRound((r) => (r.level ?? 0) >= 5),
    },
    matchesReaching: {
      lethania3: perMatch.filter((m) => m.firstLethania3 != null).length, arcane3: perMatch.filter((m) => m.firstArcane3 != null).length,
      preci3: perMatch.filter((m) => m.firstPreci3 != null).length, lethania6: perMatch.filter((m) => m.firstLethania6 != null).length,
      level2: perMatch.filter((m) => m.firstLevel2 != null).length, level3: perMatch.filter((m) => m.firstLevel3 != null).length,
      level4: perMatch.filter((m) => m.firstLevel4 != null).length, level5: perMatch.filter((m) => m.firstLevel5 != null).length,
    },
    medianFirstRound: {
      lethania3: med(perMatch.map((m) => m.firstLethania3)), arcane3: med(perMatch.map((m) => m.firstArcane3)),
      preci3: med(perMatch.map((m) => m.firstPreci3)), lethania6: med(perMatch.map((m) => m.firstLethania6)),
      level2: med(perMatch.map((m) => m.firstLevel2)), level3: med(perMatch.map((m) => m.firstLevel3)),
      level4: med(perMatch.map((m) => m.firstLevel4)), level5: med(perMatch.map((m) => m.firstLevel5)),
    },
    rounds: { lethania3: all.filter((r) => (lineOf(r).lethaniaShip ?? 0) >= 3).length, arcane3: all.filter((r) => (lineOf(r).arcaneShip ?? 0) >= 3).length,
      preci3: all.filter((r) => (lineOf(r).preciShip ?? 0) >= 3).length, lethania6: all.filter((r) => (lineOf(r).lethaniaShip ?? 0) >= 6).length },
    perMatch,
  };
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
  rank: i + 1, seed: r.seed, round: r.round, source: 'ai', arm: ARM, focus: FOCUS, strategy: STRATEGY, policy: POLICY,
  aiLeaks: r.leaks,
  why: `AI（${FOCUS === AI_FOCUS_DEFAULT ? '莱塔尼亚线 · ' : ''}unit-score 臂 ${ARM}${FOCUS ? ' · focus ' + FOCUS : ''} + legacy 布阵）这回合漏了 ${r.leaks} 个`,
  aiFight: { leaks: r.leaks, killed: r.killed, total: r.total, perfect: r.perfect, layerGains: r.layerGains, layerGainSum: r.layerGainSum, damageDealt: r.damageDealt, coins: r.coins },
  ai: { lpAfter: r.lpAfter, funds: r.funds, level: r.level, owned: r.owned, deploy: r.deploy, cap: r.cap, bandId: r.bandId, board: r.board,
    focus: r.lethania?.focus ?? null, lethania: r.lethania ?? null },
}));
const out = {
  schema: 'sp-layout-worst-queue-ai/1', source: 'ai', version: toolVersion, generatedAt: new Date().toISOString(),
  arm: ARM, focus: FOCUS, strategy: STRATEGY, policy: POLICY, band: AI_BAND, catalog: 'tools/ai/rl/seeds-catalog.json',
  seedsRun: SEEDS.length, seeds: SEEDS, roundsTotal: all.length, ranking: 'aiLeaks (AI 每回合漏怪数) desc → seed asc → round asc',
  top: TOP, perSeedCap: PER_SEED, selected: entries.length,
  matchDump: path.relative(ROOT, DUMP).replace(/\\/g, '/'),
  lethaniaStats,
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
const wins = dump.matches.filter((m) => m.victory).length;
const ls = lethaniaStats;
console.log(`\nrecord: ${wins} wins / ${SEEDS.length} games (${SEEDS.length - wins} losses)`);
console.log(`focus=${FOCUS ?? 'auto'} strategy=${STRATEGY} · 莱塔尼亚 evidence over ${all.length} rounds: plan focus = lethaniaShip in ${ls.roundsWithFocusLethania}/${ls.rounds}; owned 莱塔尼亚 share avg ${ls.avgLethaniaOwnedShare} (avg ${ls.avgLethaniaOwned} chess, ${ls.avgLethaniaBases} distinct bases); deployed share avg ${ls.avgLethaniaDeployShare}; active ${ls.roundsWithLethaniaActive}/${ls.rounds} rounds, tier≥2 ${ls.roundsWithLethaniaTierAtLeast2}/${ls.rounds}; layers avg ${ls.avgLethaniaLayers}`);
console.log(`purchases: ${ls.purchases.lethaniaChess}/${ls.purchases.chess} bought chess are 莱塔尼亚 (${Math.round((ls.purchases.lethaniaShareOfChess ?? 0) * 100)}%), items ${ls.purchases.items}`);
try {
  const mi = ls.milestones; const fr = mi.firstRoundOverall, mr = mi.matchesReaching, mf = mi.medianFirstRound;
  console.log(`goal milestones (first round: 莱3 R${fr.lethania3} · 奥3 R${fr.arcane3} · 精3 R${fr.preci3} · 莱6 R${fr.lethania6}; reached by ${mr.lethania3}/${mr.arcane3}/${mr.preci3}/${mr.lethania6} of ${SEEDS.length} games; median R${mf.lethania3}/R${mf.arcane3}/R${mf.preci3}/R${mf.lethania6})`);
  console.log(`shop levels (first round: L2 R${fr.level2} · L3 R${fr.level3} · L4 R${fr.level4} · L5 R${fr.level5}; reached by ${mr.level2}/${mr.level3}/${mr.level4}/${mr.level5} of ${SEEDS.length}; median R${mf.level2}/R${mf.level3}/R${mf.level4}/R${mf.level5})`);
} catch { /* ignore */ }

