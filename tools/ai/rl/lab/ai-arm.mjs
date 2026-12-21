// tools/ai/rl/lab/ai-arm.mjs — the 「AI 新策略」 arm used by the AI-worst queue (generator + layout-lab AI queue host).
//
// Which strategy is "the new strategy" the player asked about: the lab's own default buying arm — the unit-score
// ranker re-ranking the legacy buy loop (`--arm chess`: the model only chooses among affordable chess slots, never an
// item), with legacy's prep/arrange/rehearsal/battle playing the rest. This is exactly the strategy object
// `run-unit-score-ab.mjs` builds for arm `chess` (createUnitScoreBot { rerank: 'chess', band: 'band_bonus',
// base: 'legacy' }), used as the match's `botStrategy` on a bot seat. Both the queue generator and the lab's AI-queue
// replay call these helpers so they cannot drift apart.
//
// 莱塔尼亚线 (the player's correction): the unit-score arm only changes the BUY choice; the bot's plan focus is still
// legacy's `selfPlan` → `botIntent(m, ps, 'prep').focus`. 复奏 band_bonus has no bandBondIds, so that focus came from the
// `focusBond` heuristic (owned counts: 萨尔贡 / 乌萨斯 …): the AI did not play 莱塔尼亚 at all. `buildAiOpponent(arm,
// { focus: 'lethaniaShip' })` wraps the strategy's `prepBegin` so that the plan `selfPlan` writes into `ps._botSelf`
// is coerced to the forced bond: `{ round, plan: { bonds: [{ id: 'lethaniaShip', priority: 5 }] } }` — the same shape
// selfPlan writes for a bot seat (server/match/bot.js:775). Everything that reads the plan (`aiPlan.planOf/planMain/
// planUnitWeight/planBuyTarget`, `bot.js bondPlan → focus/second`, buyScoreOf / buy loop / lineup / layers) then follows
// 莱塔尼亚. The seat is NOT marked autoplay and the code is tools-side only: the interception is a property accessor on
// that PlayerState instance (`ps._botSelf`), set when the strategy's prepBegin is called; the only other writer of
// `_botSelf` is `selfPlan` itself, so the coercion is total and idempotent. `focus: null` = the plain legacy heuristic
// (the old non-莱塔尼亚 behaviour), kept for the old queue files.

import { getData } from '../../../../server/data.js';
import { officialModeId } from '../../../../shared/versions.js';
import { defineBotStrategy } from '../../../../server/match/botStrategyContract.js';
import { createUnitScoreBot } from '../bot-unit-score.mjs';

export const AI_ARM_DEFAULT = 'chess';
export const AI_BAND = 'band_bonus';
export const AI_ROOM = 'AB-UNIT';
export const AI_SEAT = { seat: 0, playerId: 'ai_0', name: 'AI-1', isBot: true, connected: true };
export const AI_NOOP_LOG = { info() {}, debug() {}, warn() {}, error() {} };
export const AI_FOCUS_DEFAULT = 'lethaniaShip';
export const AI_STRATEGY_DEFAULT = 'lethania';

/** The version data installed in this process (the host child runs setData before importing the queue host). */
export function aiData() { return getData({ log: AI_NOOP_LOG }); }

/** Official coop ABYSS mode of the installed data (as run-unit-score-ab.mjs: officialModeId(config, 'coop', 'ABYSS')). */
export function aiModeOf(data) {
  const modeId = officialModeId(data.config, 'coop', 'ABYSS');
  if (!modeId) throw new RangeError('ai-arm: no coop ABYSS mode in the installed data');
  return { mode: 'coop', modeId, difficulty: data.config.modes[modeId].difficulty };
}

/** A focus value from the CLI/queue: '' / 'auto' / 'none' / 'off' = let the legacy heuristic choose (non-莱塔尼亚). */
export function normalizeFocus(value) {
  if (value == null) return null;
  const s = String(value).trim();
  if (!s || s === 'auto' || s === 'none' || s === 'off' || s === '0' || s === 'false') return null;
  return s;
}

/** Human-readable policy label stored in the queue file and shown by the dock. */
export function aiPolicyLabel(arm = AI_ARM_DEFAULT, focus = AI_FOCUS_DEFAULT) {
  const base = `unit-score 购买臂 ${arm}（bot-unit-score.mjs createUnitScoreBot rerank=${arm}, band=${AI_BAND}, base=legacy）`;
  const f = normalizeFocus(focus);
  return f
    ? `${base} + 强制 plan focus = ${f}${f === 'lethaniaShip' ? '（莱塔尼亚线）' : ''}（selfPlan 的 _botSelf.plan.bonds[0]）+ legacy 布阵/rehearsal`
    : `${base} + legacy selfPlan/heuristic focus（非莱塔尼亚线）+ legacy 布阵/rehearsal`;
}

/** Which bond does a chess id belong to (is it a 莱塔尼亚 member)? */
export function chessHasBond(gd, id, bondId) {
  try { return Array.isArray(gd.chess(id)?.bonds) && gd.chess(id).bonds.includes(bondId); } catch { return false; }
}

/** 莱塔尼亚 composition of the seat right now (owned = allChess, board = deployed chess). */
export function focusStats(m, ps, focus = AI_FOCUS_DEFAULT) {
  const gd = ps.gd || m.gd;
  const all = ps.allChess().filter((p) => p && p.kind === 'chess');
  const owned = all.filter((p) => chessHasBond(gd, p.id, focus));
  const boardChess = [...ps.board.values()].filter((p) => p && p.kind === 'chess');
  const board = boardChess.filter((p) => chessHasBond(gd, p.id, focus));
  const bases = new Set(owned.map((p) => gd.baseIdOf(p.id)));
  const b = Object.values(ps.bonds || {}).find((x) => x && x.id === focus) || ps.bonds?.[focus] || null;
  const plan = ps._botSelf && ps._botSelf.round === m.round ? ps._botSelf : null;
  return {
    focus: plan?.plan?.bonds?.[0]?.id ?? null,
    ownedChess: all.length, lethaniaOwned: owned.length,
    deployChess: boardChess.length, lethaniaDeploy: board.length,
    lethaniaBases: bases.size,
    lethaniaLayers: Number(ps.layers?.[focus] || 0),
    lethaniaTier: b ? (Number(b.tier) || 0) : 0, lethaniaActive: !!(b && b.active),
  };
}

/**
 * Coerce the plan `selfPlan` writes into `ps._botSelf` so that its main bond is always `focus`, priority 5.
 *
 * `selfPlan(m, ps)` runs inside botPrepBeginSteps: `ps._botSelf = null`, then (only when its heuristic focus is not
 * null) `ps._botSelf = { round, plan: { bonds: [{ id: focus, priority: 5 }] } }`. In round 1–2 the heuristic focus is
 * null (no owned core bond yet: 复奏 has no band bond), so the old bot had NO plan at all at the start. The accessor
 * installed here turns every assignment selfPlan makes (null or a plan object) into the forced plan for the round this
 * prepBegin was called for: `{ round, plan: { bonds: [{ id: 'lethaniaShip', priority: 5 }] } }`. Only `selfPlan` writes
 * `ps._botSelf` in the engine, so the coercion is total; it is idempotent and tools-side only. `ps._botSelf` is what
 * `aiPlan.planOf → advisorPlan` returns as the seat's plan, so bondPlan/planMain (focus, second), planUnitWeight
 * (buyScoreOf / buy loop / lineup / layers) all follow `focus` from round 1 on.
 */
export function forcePrepFocus(ps, focus, round) {
  if (!focus) return;
  ps.__forcedFocus = focus;
  if (Number.isInteger(round)) ps.__forcedRound = round;
  if (ps.__forcedFocusInstalled) return;
  ps.__forcedFocusInstalled = true;
  let stored = ps._botSelf;
  try { delete ps._botSelf; } catch { /* not an own property: the accessor below still shadows it */ }
  Object.defineProperty(ps, '_botSelf', {
    configurable: true, enumerable: true,
    get() { return stored; },
    set(v) {
      const f = ps.__forcedFocus;
      if (f) {
        const r = Number.isInteger(ps.__forcedRound) ? ps.__forcedRound : (v && v.round);
        stored = { round: r, plan: { bonds: [{ id: f, priority: 5 }] } };
        return;
      }
      stored = v;
    },
  });
}

/** Build the arm as run-unit-score-ab.mjs does for `chess` (base legacy, band 复奏, default rehearsal) + forced focus. */
export function buildAiOpponent(arm = AI_ARM_DEFAULT, { focus = AI_FOCUS_DEFAULT } = {}) {
  const built = createUnitScoreBot({ id: `unit-score-${arm}`, band: AI_BAND, rerank: arm, base: 'legacy' });
  const forced = normalizeFocus(focus);
  if (!forced) return { strategy: built.strategy, stats: built.stats, focus: null };
  const base = built.strategy;
  const strategy = defineBotStrategy({
    id: `${base.id}-${forced.replace(/[^a-z0-9]/gi, '').toLowerCase()}`,
    base,
    prepBegin(m, ps, options) {
      // selfPlan inside the wrapped botPrepBeginSteps will (re)write ps._botSelf; the accessor turns that assignment
      // into the forced plan for m.round (even when the heuristic focus would be null: rounds 1–2)
      forcePrepFocus(ps, forced, m.round);
      return base.prepBegin(m, ps, options);
    },
  });
  return { strategy, stats: built.stats, focus: forced };
}

/** Board pieces (chess + token) with position / dir / items — the layout label / benchmark board. */
export function snapBoard(ps) {
  const gd = ps.gd;
  const board = [];
  for (const [key, p] of ps.board) {
    if (p.kind !== 'chess' && p.kind !== 'token') continue;
    const comma = String(key).indexOf(',');
    board.push({
      key, uid: p.uid, kind: p.kind, id: p.id, golden: p.kind === 'chess' ? !!gd.isGolden(p.id) : false,
      row: Number(String(key).slice(0, comma)), col: Number(String(key).slice(comma + 1)),
      dir: p.dir ?? 'RIGHT', items: (p.items || []).map((it) => it.id),
    });
  }
  board.sort((a, b) => a.uid - b.uid);
  return board;
}

/** `${uid}|kind|id@row,col:dir:items` keys for comparing boards (same form as the queue benchmark board). */
export function boardKeys(board) {
  return (board || []).map((p) => `${p.uid}|${p.kind}|${p.id}|${p.row}|${p.col}|${p.dir}|${(p.items || []).map((x) => x.id ?? x).join('+')}`).sort();
}
