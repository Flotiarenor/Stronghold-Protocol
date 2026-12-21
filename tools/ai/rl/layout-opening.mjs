// tools/ai/rl/layout-opening.mjs — PARKED (not hooked up): the R1 opening rule that was written from the player's
// first-turn script, kept for reference only. The player's later decision: do NOT hard-code the opening — early
// rounds should be learned (a separate early-round model / round-aware features, see
// tools/ai/rl/py/unit_score_round_exp.py and NOTES-layout-lab.md). layout-lab-match.mjs no longer imports this module.
//
// Original description (kept as written):
// the R1 opening rule of the layout-lab buying arm (a hard rule; no model in round 1).
//
// The player's fixed first-turn script (原文):
//   「第一波是有定式的，一定是买两个人，如果有重复就优先买，有高优先的暂时买不起可以考虑冻结，
//     如果有金币一定冻结：下一波 5 元正好买 2 人 + 一个钱就不会浪费。」
//
// What that is, on the real economy (act3 ABYSS, coop1): R1 income 4 (economy.income [0,4,5,…]), shop level 1 shows
// 3 chess slots (tier-1 chess price 2 each) + 1 item slot. The old `--arm all` unit-score buy loop could pick the item
// first (human data likes items), leaving one operator; legacy levelUp() wants `allChess().length >= deployCap (8)`
// before round 4 to level the shop, so buying 1 instead of 2 in R1 (and items later) starves the level-up.
//
// The rule (only m.round === 1 — openingRound()), replacing the buyLoopSteps / maybeFreeze actions of
// createBotPrepSteps in the lab's match host (layout-lab-match.mjs `_runBotEconomy`):
//   * buy CHESS ONLY (never an item), and buy up to TWO operators this prep (income 4 → two tier-1 chess = 0 gold);
//   * no refresh;
//   * order (high priority first):
//       1. a chess that completes a merge (ps.completesChessMerge) — the third copy;
//       2. a chess whose base is already owned in hand/board (a repeat: progress to a pair / merge) — 「有重复就优先买」;
//       3. a base shown twice or more in the same shop (buying both gives a pair);
//       4. otherwise legacy's own buyScore (bot.buyScoreOf: lineup gain, focus bond, equip price…);
//     ties by slot index;
//   * after the buying: ps.freeze() when
//       - there is gold left and some unsold slot (「有金币一定冻结」), or
//       - an unsold chess that is a repeat / completing copy stays in the shop but cannot be afforded
//         (「有高优先的暂时买不起可以考虑冻结」);
//     with income 4 and two 2-cost operators the gold is 0 → nothing frozen (reported as frozen:false).
//
// Only ps.buy / ps.freeze / ps.priceOf / ps.completesChessMerge are called — the same PlayerState API the legacy
// buy loop and maybeFreeze use. No server file is touched.

import { buyScoreOf } from '../../../server/match/bot.js';

/** Rounds that use the fixed opening (the player's 「第一波」; round 1 only for now). */
export const OPENING_ROUNDS = Object.freeze([1]);
export const openingRound = (round) => OPENING_ROUNDS.includes(Number(round));

/**
 * Priority of one unsold chess slot for the opening. Higher is better.
 * cls: 3 completes a merge, 2 repeats an owned base, 1 a base shown twice in this shop, 0 the rest.
 * @param {any} m @param {any} ps @param {any} slot @param {number} slotIndex @param {any} [botModule] the server/match/bot.js module
 */
export function openingRank(m, ps, slot, slotIndex, botModule) {
  const gd = ps.gd || m.gd;
  const base = gd.baseIdOf(slot.id);
  let owned = 0, inShop = 0;
  for (const p of ps.allChess()) if (p && gd.baseIdOf(p.id) === base) owned++;
  for (const s of ps.shop.slots) {
    if (s && !s.sold && s.kind === 'chess' && gd.baseIdOf(s.id) === base) inShop++;
  }
  let completes = false;
  try { completes = !!ps.completesChessMerge(slot.id); } catch { completes = false; }
  let legacy = 0;
  try { legacy = Number((botModule && botModule.buyScoreOf ? botModule : { buyScoreOf })(m, ps, slot.id)) || 0; } catch { legacy = 0; }
  const cls = completes ? 3 : owned > 0 ? 2 : inShop >= 2 ? 1 : 0;
  return { base, owned, inShop, completes, cls, legacy, score: cls * 1000 + legacy, slotIndex };
}

/**
 * The opening's buy loop (a `buyLoopSteps` action for createBotPrepSteps). The prep skeleton calls the action twice
 * (fillOnly first, then the main buy loop); `state.bought` counts across both calls and stops at two operators.
 * @param {any} [botModule] the server/match/bot.js module (buyScoreOf lives there)
 * @returns {{ steps: (m: any, ps: any, opts?: any) => Generator, state: object }}
 */
export function createOpeningBuyLoop(botModule = null) {
  const state = { bought: 0, picks: [], frozen: null, freezeWhy: null };
  function* openingBuyLoopSteps(m, ps, _opts = {}) {
    for (let guard = 0; guard < 8; guard++) {
      if (state.bought >= 2) break;
      const cands = [];
      ps.shop.slots.forEach((s, i) => {
        if (!s || s.sold || s.kind !== 'chess') return;
        const price = ps.priceOf(s);
        if (price > ps.funds) return;
        cands.push({ i, s, price, ...openingRank(m, ps, s, i, botModule) });
      });
      if (!cands.length) break;
      cands.sort((a, b) => b.score - a.score || a.i - b.i);
      const pick = cands[0];
      const res = ps.buy(pick.i);
      if (!res || !res.ok) break;
      state.bought++;
      state.picks.push({ round: m.round, slot: pick.i, id: pick.s.id, price: pick.price, cls: pick.cls,
        repeatsOwned: pick.owned, inShop: pick.inShop, legacy: Math.round(pick.legacy), fundsAfter: ps.funds });
      yield;
    }
    return state;
  }
  return { steps: openingBuyLoopSteps, state };
}

/**
 * The opening's freeze decision (it replaces the legacy `maybeFreeze` action in round 1).
 * @param {any} m @param {any} ps @param {object|null} [state] the createOpeningBuyLoop().state (gets frozen/freezeWhy)
 * @param {any} [botModule]
 * @returns {{ frozen: boolean, why: string }}
 */
export function openingFreeze(m, ps, state = null, botModule = null) {
  const record = (out) => { if (state) { state.frozen = out.frozen; state.freezeWhy = out.why; } return out; };
  if (ps.shop.frozen) return record({ frozen: false, why: 'already-frozen' });
  const unsold = ps.shop.slots.filter((s) => s && !s.sold);
  if (!unsold.length) return record({ frozen: false, why: 'nothing-unsold' });
  const unaffordableHigh = unsold.some((s) => {
    if (s.kind !== 'chess' || ps.priceOf(s) <= ps.funds) return false;
    return openingRank(m, ps, s, 0, botModule).cls >= 2; // a completing copy or a repeat of an owned base we cannot afford yet
  });
  const leftover = ps.funds > 0;
  if (!unaffordableHigh && !leftover) return record({ frozen: false, why: 'no-gold-no-high' });
  const res = ps.freeze();
  return record({ frozen: !!(res && res.ok), why: unaffordableHigh ? 'high-priority-unaffordable' : 'leftover-gold' });
}
