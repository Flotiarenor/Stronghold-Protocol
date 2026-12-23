// Exact counterfactual simulator for heuristic-clear (fixed ai-arm) PREP states.
// Replays the fixed unit-score-chess + lethaniaShip Match with the merged-HEAD engine (VirtualScheduler),
// and at ONE target round replaces the final PREP board (Ready boundary) with a candidate full layout,
// keeping the same owned pool / skills / band and identical prior rounds.
// Imported by serve_clear.mjs (remote workers, A) and eval-fixed-layouts.mjs (B local evaluation).

// Select the act3 V3_1_1 dataset as the active server data (same effect as tools/versions/runtime.mjs with --version).
import { officialModeId } from '../../../../shared/versions.js';
import { Match } from '../../../../server/match/Match.js';
import { VirtualScheduler } from '../../../../server/match/scheduler.js';
import { getVersionData, setData } from '../../../../server/data.js';
import { rememberOfficialBounds } from '../../../../shared/plugins/officialBounds.js';
import { PHASE } from '../../../../shared/constants.js';
import { AI_ARM_DEFAULT, AI_ROOM, AI_SEAT, AI_NOOP_LOG, AI_FOCUS_DEFAULT, buildAiOpponent, forceEmptyDiyBring } from '../lab/ai-arm.mjs';
import { pieceBonds } from '../../../../server/match/bondsMeta.js';
import { scoreBondCounts } from './bond_reward.mjs';
import { captureState, restoreState } from './state_snapshot.mjs';

export const CLEAR_VERSION_ID = 'act3autochess@V3_1_1';
const QUIET = { info() {}, debug() {}, warn() {}, error() {} };
const ACTIVE_DATA = getVersionData(CLEAR_VERSION_ID, { log: QUIET });
setData(ACTIVE_DATA);
rememberOfficialBounds(ACTIVE_DATA);
export const RESULT_PHASES = new Set([PHASE.COMBAT, PHASE.SETTLE, PHASE.UNITE, PHASE.FINAL_ASSAULT, PHASE.HIDDEN_CORE, PHASE.RESULT]);
const DIRS_OK = new Set(['UP', 'RIGHT', 'DOWN', 'LEFT']);

export function data() {
  return ACTIVE_DATA;
}

export function bondScoreForPs(ps, data, stealthEnemy) {
  const allBonds = Object.keys(data.bonds || {});
  const sets = Object.fromEntries(allBonds.map((bid) => [bid, new Set()]));
  const rules = ps.m?.rules ?? null;
  const add = (p) => {
    if (!p || p.kind !== 'chess') return;
    let eff = [];
    try { eff = pieceBonds(ps.gd, p, rules) || []; } catch { eff = []; }
    const base = ps.gd.baseIdOf ? ps.gd.baseIdOf(p.id) : (p.base || p.id);
    for (const bid of allBonds) if (eff.includes(bid)) sets[bid].add(base);
  };
  for (const [, p] of ps.board) add(p);
  for (const bid of allBonds) {
    if (data.bonds?.[bid]?.countMode !== 'BOARD_AND_DECK') continue;
    sets[bid].clear();
    for (const [, p] of ps.board) if (p && p.kind === 'chess' && pieceBonds(ps.gd, p, rules)?.includes(bid)) sets[bid].add(ps.gd.baseIdOf ? ps.gd.baseIdOf(p.id) : (p.base || p.id));
    for (const p of ps.hand) if (p && p.kind === 'chess' && pieceBonds(ps.gd, p, rules)?.includes(bid)) sets[bid].add(ps.gd.baseIdOf ? ps.gd.baseIdOf(p.id) : (p.base || p.id));
  }
  const counts = Object.fromEntries(allBonds.map((bid) => [bid, sets[bid].size]));
  return scoreBondCounts(data, counts, !!stealthEnemy);
}

export function roundResultOf(pp) {
  if (!pp) return null;
  const leaked = Array.isArray(pp.leaked) ? pp.leaked : [];
  const counted = leaked.filter((l) => l && l.counted !== false);
  const gains = pp.layerGains && typeof pp.layerGains === 'object' ? pp.layerGains : {};
  return {
    leaks: counted.length, leaksAll: leaked.length,
    killed: pp.killed ?? null, total: pp.total ?? null, perfect: !!pp.perfect,
    layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0),
    layerGains: { ...gains },
    damageDealt: pp.damageDealt ?? null, healingDone: pp.healingDone ?? null,
    coins: pp.coins ?? null,
  };
}

export function boardLayout(ps) {
  const arr = [];
  for (const [key, p] of ps.board) {
    if (p.kind !== 'chess') continue;
    const [r, c] = key.split(',').map(Number);
    arr.push({ uid: p.uid, row: r, col: c, dir: p.dir || 'RIGHT' });
  }
  return arr.sort((a, b) => a.uid - b.uid);
}

export function ownedChess(ps) {
  const uids = [];
  for (const [, p] of ps.board) if (p.kind === 'chess') uids.push(p.uid);
  for (const z of [ps.hand, ps.temp]) for (const p of z) if (p && p.kind === 'chess') uids.push(p.uid);
  return [...new Set(uids)].sort((a, b) => a - b);
}

export function layoutKey(arr) {
  return arr.map((p) => `${p.uid}:${p.row},${p.col},${p.dir}`).sort().join('|');
}

export function applyModelLayout(ps, layout) {
  const info = { ok: false, moves: 0, sold: [], tokensLifted: 0, tokensReplaced: 0, failed: [], verifyErrors: [], finalBoard: [] };
  const chosen = new Map();
  for (const q of layout) {
    const uid = Number(q.uid), row = Number(q.row), col = Number(q.col), dir = String(q.dir);
    if (!Number.isFinite(row) || !Number.isFinite(col) || !DIRS_OK.has(dir)) { info.verifyErrors.push(`bad target ${JSON.stringify(q)}`); continue; }
    chosen.set(uid, { row, col, dir });
  }
  for (const uid of chosen.keys()) if (!ps.find(uid)) info.verifyErrors.push(`uid ${uid} not owned in replay`);
  const tokens = [];
  for (const [key, p] of [...ps.board.entries()]) {
    if (p.kind !== 'token') continue;
    const idx = ps.hand.findIndex((x) => !x);
    let moved = false;
    if (idx >= 0) { try { const r = ps.move(p.uid, { area: 'hand', idx }); moved = !!(r && r.ok); } catch { moved = false; } }
    if (moved) { tokens.push({ uid: p.uid, key, dir: p.dir || 'RIGHT' }); info.tokensLifted++; }
    else info.failed.push(`lift token ${p.uid}`);
  }
  for (const [key, p] of [...ps.board.entries()]) {
    if (p.kind !== 'chess' || chosen.has(p.uid)) continue;
    let moved = false;
    const idx = ps.hand.findIndex((x) => !x);
    if (idx >= 0) { try { const r = ps.move(p.uid, { area: 'hand', idx }); moved = !!(r && r.ok); } catch { moved = false; } }
    if (!moved) {
      try { const r = ps.sell(p.uid); if (r && r.ok) info.sold.push(p.uid); else info.failed.push(`withdraw/sell ${p.uid}`); } catch { info.failed.push(`withdraw/sell ${p.uid} threw`); }
    }
  }
  for (let pass = 0; pass < 10; pass++) {
    let movedCount = 0;
    for (const [uid, t] of chosen) {
      const loc = ps.find(uid);
      if (!loc) continue;
      const key = `${t.row},${t.col}`;
      const curDir = (loc.piece && loc.piece.dir) || loc.dir || 'RIGHT';
      if (loc.area === 'board' && loc.key === key && curDir === t.dir) continue;
      let ok = false;
      try { const r = ps.move(uid, { area: 'board', row: t.row, col: t.col }, t.dir); ok = !!(r && r.ok); } catch { ok = false; }
      if (ok) { info.moves++; movedCount++; }
    }
    if (movedCount === 0) break;
  }
  for (const t of tokens) {
    const [or, oc] = t.key.split(',').map(Number);
    const tries = [[or, oc]];
    for (let r = 9; r <= 12; r++) for (let c = 2; c <= 10; c++) if (r !== or || c !== oc) tries.push([r, c]);
    let ok = false, placedKey = null;
    for (const [r, c] of tries) {
      if (ps.board.has(`${r},${c}`)) continue;
      try { const res = ps.move(t.uid, { area: 'board', row: r, col: c }, t.dir); if (res && res.ok) { ok = true; placedKey = `${r},${c}`; break; } } catch { /* try next */ }
    }
    if (ok) { info.tokensReplaced++; if (placedKey !== t.key) info.tokenMoved = [...(info.tokenMoved || []), `${t.uid}:${t.key}->${placedKey}`]; }
    else info.failed.push(`re-place token ${t.uid} (no free legal tile; original ${t.key})`);
  }
  const final = boardLayout(ps);
  const fmap = new Map(final.map((q) => [Number(q.uid), q]));
  for (const [uid, t] of chosen) {
    const q = fmap.get(uid);
    if (!q) info.verifyErrors.push(`uid ${uid} missing from final board`);
    else if (q.row !== t.row || q.col !== t.col || q.dir !== t.dir) info.verifyErrors.push(`uid ${uid} want ${t.row},${t.col},${t.dir} got ${q.row},${q.col},${q.dir}`);
  }
  for (const q of final) if (!chosen.has(Number(q.uid))) info.verifyErrors.push(`unchosen uid ${q.uid} still on board`);
  info.finalBoard = final;
  info.tokenMissing = (info.tokensLifted || 0) - (info.tokensReplaced || 0);
  info.ok = info.verifyErrors.length === 0;
  return info;
}

/** One exact replay. override = null (baseline: capture every round) or {round, layout} (replace at that round). */
export function grantsForState(state) {
  if (!state || !Array.isArray(state.variantSpec)) return [];
  return state.variantSpec
    .filter((t) => t && typeof t === 'object' && t.chessId)
    .map((t) => ({ tier: Number(t.tier), chessId: String(t.chessId), label: t.label || null }))
    .filter((t) => Number.isFinite(t.tier));
}

export function runOne(seed, difficulty, override, options = {}) {
  const t0 = performance.now();
  const d = data();
  const wantedModeId = officialModeId(d.config, 'coop', String(difficulty || 'ABYSS').toUpperCase());
  if (!wantedModeId) throw new RangeError(`no coop ${difficulty} mode`);
  const modeInfo = { mode: 'coop', modeId: wantedModeId, difficulty: d.config.modes[wantedModeId].difficulty };
  const { strategy } = buildAiOpponent(AI_ARM_DEFAULT, { focus: AI_FOCUS_DEFAULT });
  const sched = new VirtualScheduler();
  const seats = [{ ...AI_SEAT }];
  const pid = seats[0].playerId;
  let summary = null;
  const errors = [];
  const log = { ...AI_NOOP_LOG, error: (...a) => errors.push(a.map(String).join(' ')) };
  const m = new Match({
    roomCode: AI_ROOM, mode: modeInfo.mode, difficulty: modeInfo.difficulty, modeId: modeInfo.modeId,
    seats, seed, data: d, log, scheduler: sched, botStrategy: strategy, botStrategySeats: {},
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  forceEmptyDiyBring(m, pid);
  const ps = m.players.get(pid);
  const gd = ps.gd || m.gd;
  // Optional heuristic-granted hand grants (roundNode timing, same as heuristic-clear-granted/clear-granted.mjs).
  const grantTargets = Array.isArray(options.grants) ? options.grants : [];
  const grantLog = [];
  const processedGrants = new Set();
  function existingOwned(chessId) {
    const base = gd.baseIdOf(chessId);
    for (const p of ps.allChess()) {
      if (gd.baseIdOf(p.id) === base) return { uid: p.uid, id: p.id };
    }
    return null;
  }
  function grantTarget(target, trigger, round, shopLevel) {
    const key = `${target.tier}:${target.chessId}`;
    if (processedGrants.has(key)) return;
    processedGrants.add(key);
    const existing = existingOwned(target.chessId);
    if (existing) { grantLog.push({ tier: target.tier, chessId: target.chessId, round, trigger, status: 'skippedExisting', uid: existing.uid }); return; }
    let piece = null, error = null;
    try { piece = ps.acquireChess(target.chessId, { source: 'heuristic-grant', fromPool: true, silent: false }); }
    catch (e) { error = String(e && e.stack || e); }
    if (!piece) { grantLog.push({ tier: target.tier, chessId: target.chessId, round, trigger, status: 'failed', error: error || 'acquireChess returned null' }); return; }
    const loc = typeof ps.find === 'function' ? ps.find(piece.uid) : null;
    grantLog.push({ tier: target.tier, chessId: target.chessId, round, trigger, status: 'granted', uid: piece.uid, id: piece.id, area: loc?.area ?? null });
  }
  function applyGrants() {
    if (!grantTargets.length || m.phase !== PHASE.PREP) return;
    try {
      const lvl = ps.shop?.level ?? 0;
      for (const target of grantTargets) {
        const nodeRound = target.tier === 3 ? 6 : target.tier === 4 ? 9 : target.tier === 5 ? 11 : null;
        if (nodeRound != null && m.round >= nodeRound) grantTarget(target, 'roundNode', m.round, lvl);
      }
    } catch (e) {
      errors.push('grant apply: ' + String(e && e.message || e));
    }
  }
  const captures = new Map();
  let overrideInfo = null, overridePreLayout = null, overrideOwnedBefore = null;
  const origSetReady = ps.setReady.bind(ps);
  ps.setReady = function fixedEvalSetReady(v) {
    if (v === true && !captures.has(m.round)) {
      const rec = { round: m.round, layoutBefore: boardLayout(ps), owned: ownedChess(ps) };
      if (override && m.round === override.round) {
        overridePreLayout = rec.layoutBefore;
        overrideOwnedBefore = rec.owned;
        overrideInfo = applyModelLayout(ps, override.layout);
        overrideInfo.appliedAt = `PREP Ready R${m.round}`;
        try { overrideInfo.bond = bondScoreForPs(ps, d, override.stealthEnemy); } catch (e) { overrideInfo.verifyErrors.push(`bond score: ${e && e.message || e}`); }
        rec.layoutAfter = boardLayout(ps);
      }
      captures.set(m.round, rec);
    }
    return origSetReady(v);
  };
  let resultRound = null;
  function observe() {
    applyGrants();
    if (m.lastResults && RESULT_PHASES.has(m.phase)) {
      const rec = captures.get(m.round);
      if (rec && !rec.result) {
        const pp = m.lastResults.get(pid);
        if (pp) { rec.result = roundResultOf(pp); resultRound = m.round; }
      }
    }
  }
  m.start();
  let steps = 0;
  for (; steps < 2e6; steps++) {
    observe();
    if (summary != null) break;
    if (override && overrideInfo && resultRound === override.round) break;
    if (!sched.runNext()) break;
    observe();
    if (override && overrideInfo && resultRound === override.round) break;
  }
  observe();
  const res = {
    ok: errors.length === 0 && !(override && overrideInfo && !overrideInfo.ok),
    seed, difficulty: modeInfo.difficulty, modeId: modeInfo.modeId, steps, ms: Math.round(performance.now() - t0),
    errors, victory: !!(summary && summary.victory), roundsPassed: summary ? summary.roundsPassed : null,
    grants: grantLog,
    captures: Object.fromEntries([...captures.entries()].map(([r, c]) => [r, { result: c.result || null, layoutBefore: c.layoutBefore, layoutAfter: c.layoutAfter || null, owned: c.owned }])),
    override: override ? { round: override.round, preLayout: overridePreLayout, ownedBefore: overrideOwnedBefore, info: overrideInfo } : null,
  };
  try { m.dispose(); } catch { /* ignore */ }
  try { sched.dispose(); } catch { /* ignore */ }
  return res;
}

/** Build the protocol-friendly metrics object from one replay's observable outcome. */
function buildMetrics(state, layout, { ok, rr, info, errors, ms }) {
  const round = Number(state.round);
  const seed = Number(state.seed);
  const difficulty = state.difficulty || 'ABYSS';
  const bond = info && info.bond ? info.bond : { raw: 0, effective: 0, parts: {} };
  const selectedCount = (layout || []).length;
  const targetCount = Math.min(Number(state.cap) || 0, (state.pieces || []).length);
  const underfill = Math.max(0, targetCount - selectedCount);
  const out = {
    state_ref: state.state_ref || null, seed, round, difficulty,
    ok: !!(ok && rr && info && info.ok), error: null,
    leaks: rr ? rr.leaks : null, leaksAll: rr ? rr.leaksAll : null, zero: rr ? rr.leaks === 0 : false,
    layerGainSum: rr ? rr.layerGainSum : 0, layerGains: rr ? rr.layerGains : {},
    damageDealt: rr ? rr.damageDealt : 0, healingDone: rr ? rr.healingDone : 0,
    killed: rr ? rr.killed : 0, total: rr ? rr.total : 0, perfect: rr ? rr.perfect : false,
    finished: true,
    apply_ok: !!(info && info.ok), verifyErrors: info ? info.verifyErrors : ['no override info'],
    failed: info ? info.failed : [], tokenMissing: info ? info.tokenMissing : 0,
    bondTierBonus: bond.effective, bondTierBonusRaw: bond.raw, bondParts: bond.parts,
    selectedCount, targetCount, underfill,
    ms, errors, engineErrors: errors || [],
  };
  if (!rr) out.error = 'missing round result';
  return out;
}

/** The original full-replay evaluation (one fresh Match per layout). Kept as the exact fallback / baseline. */
export function evaluateLayoutOnStateUncached(state, layout) {
  const round = Number(state.round);
  const seed = Number(state.seed);
  const difficulty = state.difficulty || 'ABYSS';
  const stealthEnemy = (state.enemies || []).some((t) => Number(t?.features?.[18] || 0) > 0);
  const res = runOne(seed, difficulty, { round, layout: layout || [], stealthEnemy }, { grants: grantsForState(state) });
  const cap = res.captures[String(round)] || res.captures[round];
  const rr = cap && cap.result ? cap.result : null;
  const info = res.override ? res.override.info : null;
  return buildMetrics(state, layout, { ok: res.ok, rr, info, errors: res.errors, ms: res.ms });
}

// ---------------------------------------------------------------------------------------------------------------
// Prefix-reuse cache: replay the fixed seeder/grants match ONCE to the target round's PREP Ready boundary, snapshot
// the live Match/PlayerState/VirtualScheduler graph in place, then per layout restore that snapshot, apply the layout
// (the same applyModelLayout + bond score the full replay did inside its setReady hook) and run only the target
// round. The state at the Ready boundary depends only on (seed, difficulty, round, grants, version); it does not
// depend on the candidate layout, so every layout shares one prefix.
// ---------------------------------------------------------------------------------------------------------------
const CLEAR_CACHE_SCHEMA = 'clear-prefix-v1';

function createPrefixSession(state) {
  const targetRound = Number(state.round);
  const seed = Number(state.seed);
  const difficulty = state.difficulty || 'ABYSS';
  if (!Number.isFinite(targetRound) || !Number.isFinite(seed)) return null;
  const d = data();
  const wantedModeId = officialModeId(d.config, 'coop', String(difficulty).toUpperCase());
  if (!wantedModeId) return null;
  const modeInfo = { mode: 'coop', modeId: wantedModeId, difficulty: d.config.modes[wantedModeId].difficulty };
  const built = buildAiOpponent(AI_ARM_DEFAULT, { focus: AI_FOCUS_DEFAULT });
  const strategy = built.strategy;
  const sched = new VirtualScheduler();
  const seats = [{ ...AI_SEAT }];
  const pid = seats[0].playerId;
  const summaryBox = { value: null };
  const runState = { resultRound: null };
  const errors = [];
  const log = { ...AI_NOOP_LOG, error: (...a) => errors.push(a.map(String).join(' ')) };
  let m;
  try {
    m = new Match({
      roomCode: AI_ROOM, mode: modeInfo.mode, difficulty: modeInfo.difficulty, modeId: modeInfo.modeId,
      seats, seed, data: d, log, scheduler: sched, botStrategy: strategy, botStrategySeats: {},
      send: () => true, broadcast: () => {}, onEnd: (s) => { summaryBox.value = s; },
    });
  } catch {
    try { sched.dispose(); } catch { /* ignore */ }
    return null;
  }
  forceEmptyDiyBring(m, pid);
  const ps = m.players.get(pid);
  const gd = ps.gd || m.gd;
  const grantTargets = grantsForState(state);
  const grantLog = [];
  const processedGrants = new Set();
  function existingOwned(chessId) {
    const base = gd.baseIdOf(chessId);
    for (const p of ps.allChess()) {
      if (gd.baseIdOf(p.id) === base) return { uid: p.uid, id: p.id };
    }
    return null;
  }
  function grantTarget(target, trigger, round, shopLevel) {
    const key = `${target.tier}:${target.chessId}`;
    if (processedGrants.has(key)) return;
    processedGrants.add(key);
    const existing = existingOwned(target.chessId);
    if (existing) { grantLog.push({ tier: target.tier, chessId: target.chessId, round, trigger, status: 'skippedExisting', uid: existing.uid }); return; }
    let piece = null, error = null;
    try { piece = ps.acquireChess(target.chessId, { source: 'heuristic-grant', fromPool: true, silent: false }); }
    catch (e) { error = String(e && e.stack || e); }
    if (!piece) { grantLog.push({ tier: target.tier, chessId: target.chessId, round, trigger, status: 'failed', error: error || 'acquireChess returned null' }); return; }
    const loc = typeof ps.find === 'function' ? ps.find(piece.uid) : null;
    grantLog.push({ tier: target.tier, chessId: target.chessId, round, trigger, status: 'granted', uid: piece.uid, id: piece.id, area: loc?.area ?? null });
  }
  function applyGrants() {
    if (!grantTargets.length || m.phase !== PHASE.PREP) return;
    try {
      const lvl = ps.shop?.level ?? 0;
      for (const target of grantTargets) {
        const nodeRound = target.tier === 3 ? 6 : target.tier === 4 ? 9 : target.tier === 5 ? 11 : null;
        if (nodeRound != null && m.round >= nodeRound) grantTarget(target, 'roundNode', m.round, lvl);
      }
    } catch (e) {
      errors.push('grant apply: ' + String(e && e.message || e));
    }
  }
  const origSetReady = ps.setReady.bind(ps);
  let readyHit = false;
  let resumed = false;
  let targetRec = null;
  ps.setReady = function pauseSetReady(v) {
    if (v === true && m.round === targetRound && !resumed) {
      if (!readyHit) {
        readyHit = true;
        targetRec = { round: m.round, layoutBefore: boardLayout(ps), owned: ownedChess(ps) };
      }
      // Swallow this and any repeated Ready calls of the same prep: the full replay would have applied the
      // override on the first call and made later calls no-ops through origSetReady's ready===true branch.
      return undefined;
    }
    return origSetReady(v);
  };
  function observe() {
    applyGrants();
    if (m.lastResults && RESULT_PHASES.has(m.phase)) {
      if (targetRec && !targetRec.result) {
        const pp = m.lastResults.get(pid);
        if (pp) { targetRec.result = roundResultOf(pp); runState.resultRound = m.round; }
      }
    }
  }
  let steps = 0;
  try {
    m.start();
    for (; steps < 2e6; steps++) {
      observe();
      if (summaryBox.value != null) break;
      if (!sched.runNext()) break;
      observe();
      if (readyHit) break;
    }
    observe();
  } catch (e) {
    try { m.dispose(); } catch { /* ignore */ }
    try { sched.dispose(); } catch { /* ignore */ }
    return null;
  }
  if (!readyHit || !targetRec) {
    try { m.dispose(); } catch { /* ignore */ }
    try { sched.dispose(); } catch { /* ignore */ }
    return null;
  }
  const skip = [m.opts, m.data, m.ds, m.registry, m.bot, m.seatBots, m.dispatcher && m.dispatcher.registry, m.gd && m.gd.data];
  const roots = [m, sched, errors, grantLog, processedGrants, targetRec, runState, summaryBox];
  if (built.stats) roots.push(built.stats);
  let snapshot;
  try { snapshot = captureState(roots, { skip }); }
  catch (e) {
    try { m.dispose(); } catch { /* ignore */ }
    try { sched.dispose(); } catch { /* ignore */ }
    return null;
  }
  return {
    seed, difficulty, modeInfo, targetRound, pid, m, ps, sched, origSetReady, errors, targetRec, runState, summaryBox, grantLog,
    snapshot,
    restore() {
      restoreState(snapshot);
      runState.resultRound = null;
      summaryBox.value = null;
      // targetRec is restored by the snapshot (its `result`/`layoutAfter` keys revert to the pause state).
    },
    resumeReady() {
      resumed = true;
      return origSetReady(true);
    },
    observe,
    dispose() {
      try { m.dispose(); } catch { /* ignore */ }
      try { sched.dispose(); } catch { /* ignore */ }
    },
  };
}

function evaluateOnPrefixSession(session, state, layout) {
  const round = Number(state.round);
  const stealthEnemy = (state.enemies || []).some((t) => Number(t?.features?.[18] || 0) > 0);
  const t0 = performance.now();
  const { m, ps, sched, errors, targetRec, runState, summaryBox } = session;
  try {
    session.restore();
    let info;
    try {
      info = applyModelLayout(ps, layout);
      info.appliedAt = `PREP Ready R${m.round}`;
      try { info.bond = bondScoreForPs(ps, data(), stealthEnemy); }
      catch (e) { info.verifyErrors.push(`bond score: ${e && e.message || e}`); }
      targetRec.layoutAfter = boardLayout(ps);
    } catch {
      // The original code would have thrown inside the scheduler callback; reproduce it with the full replay.
      return null;
    }
    try { session.resumeReady(); } catch { return null; }
    let steps = 0;
    for (; steps < 2e6; steps++) {
      session.observe();
      if (summaryBox.value != null) break;
      if (runState.resultRound === round) break;
      if (!sched.runNext()) break;
      session.observe();
      if (runState.resultRound === round) break;
    }
    session.observe();
    const rr = targetRec.result || null;
    const errCopy = errors.slice();
    const okFlag = errCopy.length === 0 && !(info && !info.ok);
    return buildMetrics(state, layout, { ok: okFlag, rr, info, errors: errCopy, ms: Math.round(performance.now() - t0) });
  } catch {
    return null;
  }
}

/**
 * Per-process prefix-reuse evaluator.
 * Cache key: schema + data version + seed + difficulty + round + state_ref + grants digest. Each entry owns one paused
 * Match/VirtualScheduler and an in-place snapshot taken at the target round's PREP Ready boundary. Layouts never share
 * mutable state: every evaluation restores the snapshot first, and falls back to the full replay on any anomaly.
 */
export class ClearReplayCache {
  constructor({ maxStates, maxLayouts } = {}) {
    const envStates = typeof process !== 'undefined' && process.env ? Number(process.env.SP_CLEAR_CACHE_STATES) : NaN;
    const envLayouts = typeof process !== 'undefined' && process.env ? Number(process.env.SP_CLEAR_CACHE_LAYOUTS) : NaN;
    this.maxStates = Number.isFinite(maxStates) ? Math.max(0, maxStates) : (Number.isFinite(envStates) && envStates >= 0 ? envStates : 16);
    this.maxLayouts = Number.isFinite(maxLayouts) ? Math.max(0, maxLayouts) : (Number.isFinite(envLayouts) && envLayouts >= 0 ? envLayouts : 64);
    this.entries = new Map();
    this.stats = { requests: 0, prefixBuilds: 0, prefixMs: 0, snapshotMs: 0, layoutRuns: 0, layoutMs: 0, dedupeHits: 0, fallbacks: 0, evictions: 0, states: 0 };
    this._createdAt = new Map();
  }

  keyFor(state) {
    const seed = Number(state.seed);
    const round = Number(state.round);
    const difficulty = state.difficulty || 'ABYSS';
    let grantsDigest = '';
    try { grantsDigest = JSON.stringify(grantsForState(state)); } catch { grantsDigest = '[]'; }
    return `${CLEAR_CACHE_SCHEMA}|${CLEAR_VERSION_ID}|${seed}|${round}|${difficulty}|${state.state_ref == null ? '' : String(state.state_ref)}|${grantsDigest}`;
  }

  _touch(key, entry) {
    this.entries.delete(key);
    this.entries.set(key, entry);
  }

  _evict() {
    while (this.entries.size > this.maxStates) {
      const first = this.entries.keys().next();
      if (first.done) break;
      const old = this.entries.get(first.value);
      this.entries.delete(first.value);
      try { old.session.dispose(); } catch { /* ignore */ }
      this.stats.evictions++;
    }
  }

  _entryFor(state) {
    if (this.maxStates <= 0) return null;
    const key = this.keyFor(state);
    const hit = this.entries.get(key);
    if (hit) { this._touch(key, hit); return hit; }
    const tb = performance.now();
    const session = createPrefixSession(state);
    const buildMs = performance.now() - tb;
    if (!session) return null;
    this.stats.prefixBuilds++;
    this.stats.prefixMs += buildMs;
    const entry = {
      key, session, prefixMs: buildMs,
      prefixObjects: session.snapshot.count,
      layouts: 0, dedupeHits: 0, fallbacks: 0,
      byLayout: new Map(),
      createdAt: performance.now(),
    };
    this.entries.set(key, entry);
    this.stats.states = this.entries.size;
    this._evict();
    this.stats.states = this.entries.size;
    return entry;
  }

  evaluate(state, layout) {
    this.stats.requests++;
    const started = performance.now();
    let entry = null;
    try { entry = this._entryFor(state); } catch { entry = null; }
    if (!entry) {
      this.stats.fallbacks++;
      return evaluateLayoutOnStateUncached(state, layout);
    }
    let lk = null;
    if (this.maxLayouts > 0) {
      try { lk = JSON.stringify(layout); } catch { lk = null; }
    }
    if (lk !== null && entry.byLayout.has(lk)) {
      const hit = entry.byLayout.get(lk);
      entry.dedupeHits++;
      this.stats.dedupeHits++;
      const out = structuredClone(hit);
      out.ms = Math.round(performance.now() - started);
      return out;
    }
    const tl = performance.now();
    let out = null;
    try { out = evaluateOnPrefixSession(entry.session, state, layout); } catch { out = null; }
    this.stats.layoutMs += performance.now() - tl;
    if (out === null) {
      entry.fallbacks++;
      this.stats.fallbacks++;
      return evaluateLayoutOnStateUncached(state, layout);
    }
    entry.layouts++;
    this.stats.layoutRuns++;
    if (lk !== null) {
      if (entry.byLayout.size >= this.maxLayouts) {
        const first = entry.byLayout.keys().next();
        if (!first.done) entry.byLayout.delete(first.value);
      }
      entry.byLayout.set(lk, structuredClone(out));
    }
    return out;
  }

  evaluateBatch(state, layouts) {
    const arr = Array.isArray(layouts) ? layouts : [layouts];
    return arr.map((layout) => this.evaluate(state, layout || []));
  }

  clear() {
    for (const entry of this.entries.values()) {
      try { entry.session.dispose(); } catch { /* ignore */ }
    }
    this.entries.clear();
    this.stats.states = 0;
  }

  dispose() { this.clear(); }
}

let defaultClearCache = null;
function getDefaultClearCache() {
  if (!defaultClearCache) defaultClearCache = new ClearReplayCache();
  return defaultClearCache;
}
export function resetDefaultClearCache() {
  if (defaultClearCache) defaultClearCache.clear();
  defaultClearCache = null;
}

/** Evaluate one layout on one clear state; returns protocol-friendly metrics. Optional 3rd arg: ClearReplayCache. */
export function evaluateLayoutOnState(state, layout, cache) {
  let use = cache;
  if (use === undefined) {
    const disabled = typeof process !== 'undefined' && process.env && process.env.SP_CLEAR_REPLAY_CACHE === '0';
    use = disabled ? null : getDefaultClearCache();
  }
  if (!use) return evaluateLayoutOnStateUncached(state, layout);
  if (typeof use.evaluate === 'function') return use.evaluate(state, layout);
  return evaluateLayoutOnStateUncached(state, layout);
}
