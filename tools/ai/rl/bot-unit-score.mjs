// tools/ai/rl/bot-unit-score.mjs — plug the learned "which shop slot to buy" scorer into the legacy bot.
//
// WHAT IT DOES (tools-side only; server/** untouched)
//   The strategy is the legacy bot (getBotStrategy('legacy')) with one wrapped hook: `prepBegin` arms a
//   rewrite of the actor's `ps.buy(slotIdx)`. While the legacy buy loop (`buyLoopSteps` -> `buyOffer`)
//   decides to buy slot `k`, the wrapper re-ranks every affordable unsold shop slot with the linear scorer
//   from tools/ai/rl/unit-score-v0.mjs and buys the model's argmax instead; if that purchase is refused by
//   the engine (funds / hand full / ...) it falls back to the legacy slot. Everything else — economy,
//   refreshes, level-up, items from offers, selling, layout, rehearsal, cards — is the legacy code path
//   verbatim (botPrepBeginSteps is still the generator that runs; it just runs with the hook armed).
//
//   Not intercepted: the damage-item hunt (`faItemHunt` buys a specific item and equips it immediately).
//   The hook checks the call stack: only `buyOffer` frames inside `buyLoopSteps` are re-ranked.
//   `pickBand` can force one strategy id (default `band_bonus` = 复奏, the band the six human demos used);
//   pass `band: null` to keep the legacy picker.
//
// MODES (`rerank`)
//   'all'        every affordable unsold slot (chess and items) — the candidate set the scorer was trained on
//   'chess'      only affordable chess slots (items keep the legacy decision; the legacy pick is kept as-is
//                when it was an item)
//   'same-kind'  only same-kind (chess vs item) candidates as the legacy pick
//   'off'        instrumented legacy: nothing is re-ranked (no scoring), every purchase is still recorded in
//                stats.purchases — the control arm of the "was the bought unit actually fielded" diagnosis
//
// EXPORTS
//   createUnitScoreBot({ id, band, rerank, model }) -> { strategy, stats }
//   `strategy` is a frozen BotStrategy (botStrategyContract.defineBotStrategy) ready for
//   Match opts `botStrategy` / `botStrategySeats`, or `botbench`-style wrappers.
//   `stats` (mutable, filled during matches): see EMPTY_STATS.
//
// COST: one encodeObservation (obs.mjs, ~0.5 ms) + 76-dim dot products per legacy buy decision
//   (~50 per match) — well under 50 ms per match.

import { defineBotStrategy } from '../../../server/match/botStrategyContract.js';
import { getBotStrategy } from '../../../server/match/botStrategies.js';
import { botPrepBeginSteps } from '../../../server/match/bot.js';
import { loadUnitScoreModel, scoreShop } from './unit-score-v0.mjs';

export const EMPTY_STATS = () => ({
  buyCalls: 0,          // ps.buy calls seen from the legacy buy loop
  notBuyOffer: 0,       // ps.buy calls from elsewhere (faItemHunt etc.), passed through untouched
  candidates: 0,        // buy calls with a usable candidate list (>= 2 eligible)
  single: 0,            // only one eligible candidate -> legacy slot kept
  same: 0,              // model argmax == legacy slot
  changed: 0,           // model argmax != legacy slot
  bought: 0,            // model pick was bought
  fallback: 0,          // model pick refused by the engine -> legacy slot bought instead
  errors: 0,            // scoring threw (falls back to legacy)
  maxAbsZ: 0,           // largest |standardised feature| seen (training max was 8.93)
  ood: 0,               // decisions with some |z| > 8.93 (outside anything seen in training)
  byKind: {},           // model pick kind counts (chess / item)
  eligHist: {},         // eligible candidate count histogram
  gapSum: 0,            // sum of score(model pick) - score(legacy slot) over `changed`
  // every purchase of the legacy buy loop: { round, slot, id, kind, uid, byModel } (uid null when the copy merged
  // into a golden at once and no new piece exists); `byModel` = the model picked the slot instead of legacy
  purchases: [],
  examples: [],         // first few changed decisions (for the notes)
});

const STACK_FROM_BUY_LOOP = (stack) => stack.includes('buyLoopSteps') && stack.includes('buyOffer');
const TRAINING_MAX_ABS_Z = 8.93;

/** uid -> id of the actor's chess pieces (board, hand, temp). */
function chessUids(ps) {
  const out = new Map();
  for (const p of ps.allChess()) out.set(p.uid, p.id);
  return out;
}
/** uid -> id of every item the actor holds (equipped on a chess, or in hand/temp). */
function itemUids(ps) {
  const out = new Map();
  for (const p of ps.allChess()) for (const it of p.items || []) out.set(it.uid, it.id);
  for (const p of ps.hand) if (p && p.kind === 'item') out.set(p.uid, p.id);
  for (const p of ps.temp) if (p && p.kind === 'item') out.set(p.uid, p.id);
  return out;
}

/** Buy one slot with the engine, and remember what piece appeared (for the "was it fielded / equipped" diagnosis). */
function buyAndTrack(ps, orig, slot, ctx, byModel) {
  const rec = ps.shop.slots[slot];
  const isItem = rec?.kind === 'item';
  const beforeC = isItem ? null : chessUids(ps);
  const beforeI = isItem ? itemUids(ps) : null;
  const res = orig.call(ps, slot);
  if (res && res.ok) {
    let uid = null;
    if (isItem) { for (const [u] of itemUids(ps)) if (!beforeI.has(u)) { uid = u; break; } }
    else { for (const [u] of chessUids(ps)) if (!beforeC.has(u)) { uid = u; break; } }
    ctx.stats.purchases.push({ round: ctx.m.round, slot, id: rec?.id ?? null, kind: rec?.kind ?? null, uid, byModel: !!byModel });
  }
  return res;
}

/** Install the ps.buy hook once per PlayerState (idempotent). */
function installBuyHook(ps) {
  if (ps.__unitScoreHook) return;
  const orig = ps.buy;
  ps.__unitScoreHook = true;
  ps.buy = function unitScoreBuy(slotIdx) {
    const ctx = this.__unitScoreCtx;
    if (!ctx) return orig.call(this, slotIdx);
    // only the legacy buy loop's pick is re-ranked; targeted purchases stay untouched
    if (!STACK_FROM_BUY_LOOP(new Error().stack || '')) { ctx.stats.notBuyOffer++; return orig.call(this, slotIdx); }
    return rerankBuy(this, orig, slotIdx, ctx);
  };
}

function rerankBuy(ps, orig, legacySlot, ctx) {
  const { stats, model, rerank, m, bias } = ctx;
  stats.buyCalls++;
  // 'off': instrumented legacy — every purchase is recorded, the slot is never changed (diagnosis control arm)
  if (rerank === 'off') return buyAndTrack(ps, orig, legacySlot, ctx, false);
  let scored;
  try {
    scored = scoreShop(m, ps, model);
  } catch (error) {
    stats.errors++;
    if (stats.errors <= 3) stats.errorSample = String(error && error.message || error);
    return buyAndTrack(ps, orig, legacySlot, ctx, false);
  }
  const legacy = scored.find((c) => c.slot === legacySlot) || null;
  // optional tools-side prior on top of the learned score (used by the 莱塔尼亚线: the human bond-goal order
  // 莱塔尼亚3 → 奥术3 → 精准3 → 莱塔尼亚6). `bias(m, ps, candidate)` → number added to the candidate's score.
  // Without a bias (all other callers) the scoring is exactly the model's, untouched.
  if (typeof bias === 'function') {
    try {
      for (const c of scored) { const b = bias(m, ps, c); if (Number.isFinite(b) && b !== 0) { c.score += b; c.bias = b; } }
    } catch (e) { stats.biasErrors = (stats.biasErrors || 0) + 1; }
  }
  let eligible = scored.filter((c) => c.price <= ps.funds);
  if (rerank === 'chess') eligible = eligible.filter((c) => c.kind === 'chess');
  else if (rerank === 'same-kind' && legacy) eligible = eligible.filter((c) => c.kind === legacy.kind);
  stats.eligHist[eligible.length] = (stats.eligHist[eligible.length] || 0) + 1;
  for (const c of scored) if (c.maxAbsZ > stats.maxAbsZ) stats.maxAbsZ = c.maxAbsZ;
  const worst = scored.reduce((a, c) => Math.max(a, c.maxAbsZ), 0);
  if (worst > TRAINING_MAX_ABS_Z) stats.ood++;
  if (eligible.length <= 1) { stats.single++; return buyAndTrack(ps, orig, legacySlot, ctx, false); }
  stats.candidates++;
  let best = eligible[0];
  for (const c of eligible) if (c.score > best.score) best = c;
  if (!legacy || best.slot === legacySlot) { stats.same++; return buyAndTrack(ps, orig, legacySlot, ctx, false); }
  stats.changed++;
  const gap = best.score - legacy.score;
  stats.gapSum += gap;
  if (stats.examples.length < 6) {
    stats.examples.push({ round: m.round, funds: ps.funds, legacySlot, pick: best.slot, legacyId: legacy.id,
      pickId: best.id, legacyKind: legacy.kind, pickKind: best.kind, gap: Math.round(gap * 100) / 100,
      eligible: eligible.map((c) => `${c.slot}:${c.id}${c.kind === 'item' ? '(i)' : ''}=${c.score.toFixed(1)}`) });
  }
  const res = buyAndTrack(ps, orig, best.slot, ctx, true);
  if (res && res.ok) {
    stats.bought++;
    stats.byKind[best.kind] = (stats.byKind[best.kind] || 0) + 1;
    return res;
  }
  stats.fallback++;
  return buyAndTrack(ps, orig, legacySlot, ctx, false);
}

/**
 * Build the integrated bot strategy.
 * `base` = 'legacy' (default): the hook re-ranks the legacy buy loop; prepBegin is the full legacy botPrepBeginSteps.
 * `base` = 'adaptive' (or any registered id): the same `ps.buy` hook on top of that registered strategy's own
 *   prepBegin — e.g. `adaptive` arranges with geometry candidates (adaptiveCandidatePlansSteps) instead of the
 *   legacy layout search, which is the "stronger layout" control of the diagnosis.
 * @param {{ id?: string, band?: string|null, rerank?: 'all'|'chess'|'same-kind'|'off', base?: string, model?: object|null, stats?: object }} [options]
 */
export function createUnitScoreBot({ id = 'unit-score-v0', band = 'band_bonus', rerank = 'all', base = 'legacy', model = null, stats = null, bias = null } = {}) {
  const theModel = model || loadUnitScoreModel();
  const theStats = stats || EMPTY_STATS();
  const baseBot = getBotStrategy(base === 'legacy' ? 'legacy' : base);
  const strategy = defineBotStrategy({
    id, base: baseBot,
    ...(band ? { pickBand: () => String(band) } : {}),
    prepBegin(m, ps, options) {
      installBuyHook(ps);
      const previous = ps.__unitScoreCtx;
      ps.__unitScoreCtx = { m, ps, model: theModel, rerank, stats: theStats, bias };
      const gen = base === 'legacy' ? botPrepBeginSteps(m, ps, options) : baseBot.prepBegin(m, ps, options);
      // arm for the whole prep-begin (buy loops + spend); disarmed in finally when the generator ends
      return (function* armed() {
        try { return yield* gen; } finally { ps.__unitScoreCtx = previous; }
      })();
    },
  });
  return { strategy, stats: theStats };
}

/**
 * Arm the same `ps.buy` re-rank hook for a seat WITHOUT building a full strategy — for a caller that drives the
 * legacy prep generator itself (tools/ai/rl/layout-lab-match.mjs: the bot shops, the player arranges).
 * Returns { stats, model, restore() } — call restore() once the bot part of the prep is over, so the browser's own
 * purchases are not re-ranked (the hook also checks the call stack: only `buyLoopSteps → buyOffer` calls are touched).
 */
export function armUnitScoreBuyHook(m, ps, { rerank = 'all', model = null, stats = null } = {}) {
  const theModel = model || loadUnitScoreModel();
  const theStats = stats || EMPTY_STATS();
  installBuyHook(ps);
  const previous = ps.__unitScoreCtx;
  ps.__unitScoreCtx = { m, ps, model: theModel, rerank, stats: theStats };
  return { stats: theStats, model: theModel, restore() { ps.__unitScoreCtx = previous; } };
}
