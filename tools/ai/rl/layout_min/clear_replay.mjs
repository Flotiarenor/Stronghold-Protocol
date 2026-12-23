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

function bondScoreForPs(ps, data, stealthEnemy) {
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
export function runOne(seed, difficulty, override) {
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
    captures: Object.fromEntries([...captures.entries()].map(([r, c]) => [r, { result: c.result || null, layoutBefore: c.layoutBefore, layoutAfter: c.layoutAfter || null, owned: c.owned }])),
    override: override ? { round: override.round, preLayout: overridePreLayout, ownedBefore: overrideOwnedBefore, info: overrideInfo } : null,
  };
  try { m.dispose(); } catch { /* ignore */ }
  try { sched.dispose(); } catch { /* ignore */ }
  return res;
}

/** Evaluate one layout on one clear state; returns protocol-friendly metrics. */
export function evaluateLayoutOnState(state, layout) {
  const round = Number(state.round);
  const seed = Number(state.seed);
  const difficulty = state.difficulty || 'ABYSS';
  const stealthEnemy = (state.enemies || []).some((t) => Number(t?.features?.[18] || 0) > 0);
  const res = runOne(seed, difficulty, { round, layout: layout || [], stealthEnemy });
  const cap = res.captures[String(round)] || res.captures[round];
  const rr = cap && cap.result ? cap.result : null;
  const info = res.override ? res.override.info : null;
  const bond = info && info.bond ? info.bond : { raw: 0, effective: 0, parts: {} };
  const selectedCount = (layout || []).length;
  const targetCount = Math.min(Number(state.cap) || 0, (state.pieces || []).length);
  const underfill = Math.max(0, targetCount - selectedCount);
  const out = {
    state_ref: state.state_ref || null, seed, round, difficulty,
    ok: !!(res.ok && rr && info && info.ok), error: null,
    leaks: rr ? rr.leaks : null, leaksAll: rr ? rr.leaksAll : null, zero: rr ? rr.leaks === 0 : false,
    layerGainSum: rr ? rr.layerGainSum : 0, layerGains: rr ? rr.layerGains : {},
    damageDealt: rr ? rr.damageDealt : 0, healingDone: rr ? rr.healingDone : 0,
    killed: rr ? rr.killed : 0, total: rr ? rr.total : 0, perfect: rr ? rr.perfect : false,
    finished: true,
    apply_ok: !!(info && info.ok), verifyErrors: info ? info.verifyErrors : ['no override info'],
    failed: info ? info.failed : [], tokenMissing: info ? info.tokenMissing : 0,
    bondTierBonus: bond.effective, bondTierBonusRaw: bond.raw, bondParts: bond.parts,
    selectedCount, targetCount, underfill,
    ms: res.ms, errors: res.errors, engineErrors: res.errors || [],
  };
  if (!rr) out.error = 'missing round result';
  return out;
}
