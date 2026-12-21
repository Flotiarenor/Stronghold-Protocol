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
    ? `${base} + 强制 plan focus = ${f}${f === 'lethaniaShip' ? '（莱塔尼亚线：目标序 莱塔尼亚3 → 奥术3 → 精准3 → 莱塔尼亚6；买人按当前目标加偏置；升本按人类节奏 R2/6/9/11 上限且核心齐了才升；自选编队空）' : ''}（selfPlan 的 _botSelf.plan.bonds[0]）+ legacy 布阵/rehearsal`
    : `${base} + legacy selfPlan/heuristic focus（非莱塔尼亚线）+ legacy 布阵/rehearsal`;
}

/** Which bond does a chess id belong to (is it a 莱塔尼亚 member)? */
export function chessHasBond(gd, id, bondId) {
  try { return Array.isArray(gd.chess(id)?.bonds) && gd.chess(id).bonds.includes(bondId); } catch { return false; }
}

/** 莱塔尼亚 composition of the seat right now (owned = allChess, board = deployed chess). `line` = the core bond counts. */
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
    line: { counts: lineCounts(ps), board: lineBoardCounts(ps), plan: (plan?.plan?.bonds || []).map((x) => `${x.id}:${x.priority}`) },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// 莱塔尼亚线 — the human's goal order (from the 8 winning human games' finals.jsonl):
//   人数 count：莱塔尼亚3（data tier 1）→ 奥术3（tier 2）→ 精准3（tier 2）→ 莱塔尼亚6（tier 2）
//   first reached: 莱3 R4–6 (median R5, 8/8) · 奥3 R6–9 (median R8, 8/8) · 精3 R4–10 (median R7, 7/8) · 莱6 only 3/8 (R8/R12/R14)
//   shop level: L2 median R3 (R2–4) 8/8 · L3 R6 (R4–7) 8/8 · L4 R9 (R7–10) 8/8 · L5 only 4/8 (R11–13) · L6 3/8 → "核心齐了才升"
// `counts` here = distinct owned chess bases per bond (allChess: board + hand); the engine's board count (ps.bonds[id].count)
// is recorded separately (lineBoardCounts) — the humans' finals numbers were board counts, the bot's buying looks ahead
// (it arranges after the buy loop).
// ---------------------------------------------------------------------------------------------------------------
export const LINE_BONDS = Object.freeze(['lethaniaShip', 'arcaneShip', 'preciShip']);
/** The goal order: [bond, count needed] — 莱塔尼亚3 → 奥术3 → 精准3 → 莱塔尼亚6. */
export const LINE_GOALS = Object.freeze([
  Object.freeze({ bond: 'lethaniaShip', need: 3 }), Object.freeze({ bond: 'arcaneShip', need: 3 }),
  Object.freeze({ bond: 'preciShip', need: 3 }), Object.freeze({ bond: 'lethaniaShip', need: 6 }),
]);
/** Human pace of the shop level by round (1-based): L2 from R2, L3 from R6, L4 from R9, L5 from R11, never L6. */
export const LINE_LEVEL_TARGET = Object.freeze([1, 2, 2, 2, 2, 3, 3, 3, 4, 4, 5, 5, 5, 5, 5, 5]);
/** The learned score gets this tools-side prior on top (model bond one-hots: 莱 +1.13, 奥 +0.79, 精 +0.85). */
export const LINE_BIAS = Object.freeze({ current: 1.2, later: 0.2, over: 0.8, copy: 0.0 });

export const lineLevelTarget = (round) => LINE_LEVEL_TARGET[Math.max(0, Math.min(LINE_LEVEL_TARGET.length - 1, (Number(round) | 0) - 1))];

/** Counts for plan/level decisions: distinct owned chess bases per bond (allChess). */
export function lineCounts(ps) {
  const gd = ps.gd || (ps.m && ps.m.gd) || null;
  if (!gd) return { lethaniaShip: 0, arcaneShip: 0, preciShip: 0 };
  const seen = { lethaniaShip: new Set(), arcaneShip: new Set(), preciShip: new Set() };
  let all = [];
  try { all = ps.allChess(); } catch { all = []; }
  for (const p of all) {
    if (!p || p.kind !== 'chess') continue;
    let rec = null; try { rec = gd.chess(p.id); } catch { rec = null; }
    if (!rec || !Array.isArray(rec.bonds)) continue;
    for (const b of LINE_BONDS) if (rec.bonds.includes(b)) seen[b].add(gd.baseIdOf(p.id));
  }
  return { lethaniaShip: seen.lethaniaShip.size, arcaneShip: seen.arcaneShip.size, preciShip: seen.preciShip.size };
}

/** The engine's own bond counts right now (board-counted, ps.bonds[id].count) — what the humans' finals numbers were. */
export function lineBoardCounts(ps) {
  const out = {};
  for (const b of LINE_BONDS) out[b] = Number(ps.bonds?.[b]?.count || 0);
  return out;
}

/** Goals with current counts: [{ bond, need, count, met }]. A bond switched off in the mode is skipped (treated met). */
export function lineGoalState(ps) {
  const gd = ps.gd || (ps.m && ps.m.gd) || null;
  const off = gd && gd.modeInactiveBonds ? gd.modeInactiveBonds : null;
  const counts = lineCounts(ps);
  return LINE_GOALS.map((g) => ({ bond: g.bond, need: g.need, count: counts[g.bond] || 0,
    met: (off && typeof off.has === 'function' && off.has(g.bond)) ? true : (counts[g.bond] || 0) >= g.need }));
}

/** The line plan for this moment: bonds ordered by the first-unmet goal (priority 5 for the current goal, then 4, 3…). */
export function linePlan(ps) {
  const st = lineGoalState(ps);
  const bonds = [];
  for (const g of st) {
    if (g.met) continue;
    if (bonds.some((b) => b.id === g.bond)) continue;
    bonds.push({ id: g.bond, priority: Math.max(1, 5 - bonds.length) });
    if (bonds.length >= 3) break;
  }
  if (!bonds.length) for (const [i, id] of LINE_BONDS.entries()) bonds.push({ id, priority: 5 - i });
  return { bonds };
}

/** The current goal bond (first unmet) or null when every goal is met. */
export function lineGoal(ps) {
  const st = lineGoalState(ps);
  return st.find((g) => !g.met) || null;
}

/**
 * Tools-side prior for the unit-score buy rerank: push the current goal bond's fresh members, mildly favour later goals,
 * and penalise chasing a bond whose goal is already met (e.g. a 4th/5th 莱塔尼亚 member while 奥术3 is still missing).
 */
export function lineBuyBias(m, ps, c, weights = LINE_BIAS) {
  try {
    if (!c || c.kind !== 'chess' || !c.id) return 0;
    const gd = ps.gd || m.gd;
    const rec = gd.chess(c.id);
    if (!rec || !Array.isArray(rec.bonds)) return 0;
    const bonds = rec.bonds;
    const st = lineGoalState(ps);
    const firstUnmet = st.findIndex((g) => !g.met);
    if (firstUnmet < 0) return 0;
    const goalBond = st[firstUnmet].bond;
    const base = gd.baseIdOf(c.id);
    let owned = false;
    for (const p of ps.allChess()) if (p && p.kind === 'chess' && gd.baseIdOf(p.id) === base) { owned = true; break; }
    if (owned) return weights.copy;
    let b = 0;
    if (bonds.includes(goalBond)) b += weights.current;
    else {
      let later = false;
      for (let i = firstUnmet + 1; i < st.length; i++) if (!st[i].met && st[i].bond !== goalBond && bonds.includes(st[i].bond)) { later = true; break; }
      if (later) b += weights.later;
      // a fresh member of a bond whose goal is already met, while the current goal is another bond → over-chasing
      const over = bonds.some((x) => x !== goalBond && st.some((g) => g.bond === x && g.met));
      if (over) b -= weights.over;
    }
    return b;
  } catch { return 0; }
}

/** Would the human pace + core rule allow the next shop level now? (next = ps.shop.level + 1) */
export function lineLevelAllowed(m, ps) {
  const next = (Number(ps?.shop?.level) || 0) + 1;
  const r = Number(m?.round) || 1;
  if (next > lineLevelTarget(r)) return false;          // 不早于人类节奏：L2 R2+ · L3 R6+ · L4 R9+ · L5 R11+（L6 不升）
  if (next >= 6) return false;
  const c = lineCounts(ps);
  const off = (ps.gd || m.gd)?.modeInactiveBonds;
  const has = (b) => !(off && typeof off.has === 'function' && off.has(b));
  if (next >= 3 && has('lethaniaShip') && c.lethaniaShip < 3) return false;       // L3: 莱塔尼亚3 先到位
  if (next >= 4 && (c.lethaniaShip < 3 || (has('arcaneShip') && c.arcaneShip < 3))) return false;   // L4: 莱3 + 奥术3
  if (next >= 5 && (c.lethaniaShip < 3 || (has('arcaneShip') && c.arcaneShip < 3) || (has('preciShip') && c.preciShip < 3))) return false; // L5: 莱3 + 奥3 + 精3
  return true;
}

/** Tools-side level gate on the seat: the bot's own levelUp(m, ps) calls ps.levelUp() — refusals stop it for this prep. */
export function installLineLevelGate(ps, m) {
  if (m) ps.__lineLevelM = m;
  if (ps.__lineLevelGate) return;
  ps.__lineLevelGate = true;
  const orig = ps.levelUp;
  if (typeof orig !== 'function') return;
  ps.levelUp = function lineLevelUp(...args) {
    const mm = ps.__lineLevelM || m || ps.m || null;
    if (mm && !lineLevelAllowed(mm, ps)) return { ok: false, error: 'LINE_LEVEL_GATE', detail: 'human pace / core not ready' };
    return orig.apply(this, args);
  };
}

/**
 * Coerce `ps._botSelf` (what `selfPlan` writes and `aiPlan.planOf → advisorPlan` reads as the seat's plan) into the line
 * plan. `selfPlan(m, ps)` runs inside botPrepBeginSteps: `ps._botSelf = null`, then (only when its heuristic focus is
 * not null) `ps._botSelf = { round, plan: { bonds: [{ id: focus, priority: 5 }] } }`. In round 1–2 the heuristic focus
 * is null (no owned core bond yet: 复奏 has no band bond), so the old bot had NO plan at all at the start.
 *
 * The accessor installed here ignores what selfPlan writes and computes the plan when it is read:
 *   - focus === 'lethaniaShip' (莱塔尼亚线): `linePlan(ps)` — the bonds ordered by the first-unmet goal, so the plan's
 *     bond weights (planUnitWeight: priority×6 per member) follow 莱塔尼亚3 → 奥术3 → 精准3 → 莱塔尼亚6: the current
 *     goal's bond is priority 5, the following unmet goals 4, 3; a bond whose goal is already met drops out until it is
 *     the next objective (莱塔尼亚 joins again for 6 only after 奥术3 and 精准3 are in). Recomputed on every read from
 *     the owned roster, so it follows the purchases/arranges within the prep.
 *   - any other focus: static `{ round, plan: { bonds: [{ id: focus, priority: 5 }] } }` (the earlier behaviour).
 * `{ round: __forcedRound }` is the round armed by prepBegin: after the round advances (before the next prepBegin) the
 * old round no longer matches `m.round` → advisorPlan returns null → no plan in between (same as the engine).
 */
export function forcePrepFocus(ps, focus, round, m) {
  if (!focus) return;
  ps.__forcedFocus = focus;
  if (Number.isInteger(round) && round > 0) ps.__forcedRound = round;
  if (m) ps.__forcedM = m;
  if (ps.__forcedFocusInstalled) return;
  ps.__forcedFocusInstalled = true;
  let stored = null;
  try { stored = ps._botSelf; } catch { stored = null; }
  try { delete ps._botSelf; } catch { /* not an own property: the accessor below still shadows it */ }
  Object.defineProperty(ps, '_botSelf', {
    configurable: true, enumerable: true,
    get() {
      const f = ps.__forcedFocus;
      if (!f) return stored;
      const r = Number.isInteger(ps.__forcedRound) ? ps.__forcedRound : null;
      return { round: r, plan: f === AI_FOCUS_DEFAULT ? linePlan(ps) : { bonds: [{ id: f, priority: 5 }] } };
    },
    set(_v) { stored = null; /* selfPlan's writes are ignored: the plan is computed from the roster / the forced bond */ },
  });
}

/** Build the arm as run-unit-score-ab.mjs does for `chess` (base legacy, band 复奏, default rehearsal) + the line plan. */
export function buildAiOpponent(arm = AI_ARM_DEFAULT, { focus = AI_FOCUS_DEFAULT } = {}) {
  const forced = normalizeFocus(focus);
  const isLine = forced === AI_FOCUS_DEFAULT;
  const built = isLine
    ? createUnitScoreBot({ id: `unit-score-${arm}`, band: AI_BAND, rerank: arm, base: 'legacy', bias: lineBuyBias })
    : createUnitScoreBot({ id: `unit-score-${arm}`, band: AI_BAND, rerank: arm, base: 'legacy' });
  if (!forced) return { strategy: built.strategy, stats: built.stats, focus: null };
  const base = built.strategy;
  const strategy = defineBotStrategy({
    id: `${base.id}-${forced.replace(/[^a-z0-9]/gi, '').toLowerCase()}`,
    base,
    prepBegin(m, ps, options) {
      // 莱塔尼亚线: human level pace + core gates (no L5 before 莱3/奥3/精3 — "核心齐了才升"); the plan accessor below
      // makes selfPlan's write the line plan (even when the heuristic focus would be null: rounds 1–2)
      if (isLine) installLineLevelGate(ps, m);
      forcePrepFocus(ps, forced, m.round, m);
      return base.prepBegin(m, ps, options);
    },
  });
  return { strategy, stats: built.stats, focus: forced };
}

/**
 * 自选编队 (DIY): force the seat's bring to the human recording's empty list (`g.diyBring { slots: [] }`, 禁用自选).
 * A bot seat would otherwise get a self-picked 自选 roster (enterCustomCheck → _diyChoice → synthesizeBotRoster +
 * botPickDiy) that enters its diyStock and also makes the bot level up to open 自选 slots (bot.diyOpensAt). With this
 * patch `_diyChoice(ps)` = [] for our seat → `_applyDiyBring(ps, [])` → `ps.diyBring = []` → empty diyStock, no
 * synthesized roster: exactly the state of a human who sent g.diyBring { slots: [] }. Used by BOTH the queue generator
 * (ai-worst-queue.mjs) and the AI-queue replay (layout-lab-ai-queue-match.mjs) so their matches cannot drift apart.
 */
export function forceEmptyDiyBring(inner, pid) {
  if (!inner || inner.__emptyDiyPatched || typeof inner._diyChoice !== 'function') return false;
  inner.__emptyDiyPatched = true;
  const orig = inner._diyChoice;
  inner._diyChoice = function aiQueueDiyChoice(p) { return p && p.playerId === pid ? [] : orig.call(this, p); };
  return true;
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
