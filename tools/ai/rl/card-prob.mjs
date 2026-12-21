// tools/ai/rl/card-prob.mjs — the unit-score store-slot scores as a displayable recommendation probability.
//
// The model is the one the buy-bot already uses: `scoreShop(m, ps, model)` from unit-score-v0.mjs (the linear
// ranker in out/unit-score-integration/model.json, loaded by loadUnitScoreModel()). Nothing new is trained or
// featurised here: the candidates, their features and the scalar `score` are exactly the bot's. The display
// probability is softmax over the candidate set the bot's --arm would rank:
//   price <= ps.funds, and (default) only chess slots — the `chess` arm of bot-unit-score.mjs.
// Raw scores are logits (the training objective was softmax cross-entropy on the human choice), so the default
// temperature is 1: `P(slot i) = exp(score_i) / Σ exp(score_j)` over the eligible set.
//
// Only the recorded browser game (browser-recorder-match.mjs recCardProb) calls this at display time; it is
// read-only and never buys anything.

import { loadUnitScoreModel, scoreShop } from './unit-score-v0.mjs';

export const CARD_PROB_SCHEMA = 'sp-card-prob/1';
export const CARD_PROB_MODEL = 'unit-score-v0/linear';
export const DEFAULT_TEMPERATURE = 1;

let cached = null;
/** The same default model the bot's armUnitScoreBuyHook() loads (kept in one place, loaded once). */
export function defaultCardProbModel() {
  if (!cached) cached = loadUnitScoreModel();
  return cached;
}

/** Numerically stable softmax, temperature in score units (1 = the raw model logits). */
export function softmax(scores, temperature = DEFAULT_TEMPERATURE) {
  const list = Array.from(scores || [], (s) => Number(s));
  if (!list.length) return [];
  const t = Number(temperature) > 0 ? Number(temperature) : DEFAULT_TEMPERATURE;
  let max = -Infinity;
  for (const s of list) if (s > max) max = s;
  const ex = list.map((s) => Math.exp((s - max) / t));
  let sum = 0;
  for (const e of ex) sum += e;
  return ex.map((e) => (sum > 0 ? e / sum : 0));
}

/**
 * The candidates the displayed probability is normalised over.
 * `all` = every affordable unsold slot (chess + items); `chess` = only affordable chess slots (the lab/bot
 * default). `same-kind`/`off` have no single candidate set of their own here: the overlay is about the unit
 * cards, so they fall back to `chess`.
 */
export function pickCandidates(candidates, arm = 'chess') {
  const list = Array.isArray(candidates) ? candidates : [];
  if (arm === 'all') return list.slice();
  return list.filter((c) => c && c.kind === 'chess');
}

/**
 * Read-only: score the actor's current shop and turn the eligible slots into probabilities.
 * @param {any} m the engine Match (encodeObservation reads m)
 * @param {any} ps the actor's PlayerState
 * @param {{ model?: any, arm?: 'all'|'chess'|'same-kind'|'off', temperature?: number }} [opts]
 * @returns {{ ok: boolean, schema: string, reason?: string, model?: string, arm: string, temperature: number,
 *   round: number|null, phase: string|null, funds: number, slots: Array<{slot:number,id:string,kind:string,
 *   price:number,score:number,prob:number}> }}
 */
export function shopPickProbabilities(m, ps, opts = {}) {
  const model = opts.model || defaultCardProbModel();
  const arm = opts.arm || 'chess';
  const temperature = Number(opts.temperature) > 0 ? Number(opts.temperature) : DEFAULT_TEMPERATURE;
  const base = { schema: CARD_PROB_SCHEMA, arm, temperature, round: m?.round ?? null, phase: m?.phase ?? null, funds: Number(ps?.funds) || 0 };
  const scored = scoreShop(m, ps, model);
  const affordable = scored.filter((c) => c.price <= ps.funds);
  const eligible = pickCandidates(affordable, arm);
  if (!eligible.length) return { ...base, ok: false, reason: 'no-eligible', slots: [] };
  const probs = softmax(eligible.map((c) => c.score), temperature);
  return {
    ...base, ok: true, model: CARD_PROB_MODEL,
    slots: eligible.map((c, i) => ({
      slot: c.slot, id: c.id, kind: c.kind, price: c.price,
      score: Math.round(c.score * 1e6) / 1e6,
      prob: probs[i],
    })),
  };
}
