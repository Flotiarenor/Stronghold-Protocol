// tools/ai/rl/short4-match.mjs — the first non-recorder AI-lab driver: a four-round tool-room match.
//
// The human owns the whole economy (buy/sell/refresh/upgrade) and layout using the normal game UI. Only the
// non-economic setup phases are answered with the same deterministic defaults as the layout lab. Battles run
// as usual in the browser; skipNormalBattle() lets the same BattleSpec finish on the server. After round 4
// settles the driver stops before startRound(5) and records a `stop`, without forging a victory or rewards.
//
// This is a tool-room match facade, not a new official game mode. It uses SessionRuntime, the shared skip
// helper, the shared result label, RunJournal (sp-ai/1) and public.aiLab; it keeps no layout-trial records.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Match as InnerMatch } from '../../../server/match/Match.js';
import { PHASE } from '../../../shared/constants.js';
import { PacedScheduler } from './lab/clock.mjs';
import { snapshotState } from './lab/digest.mjs';
import { SessionRuntime, FACADE_GETTERS, installFacade } from './lab/session.mjs';
import { skipAvailability, skipNormalBattle } from './lab/battle.mjs';
import { summarizeResult } from './lab/result.mjs';
import { openRunJournal } from './lab/journal.mjs';
import { publicAiLab } from './lab/control.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = process.env.SP_SHORT4_OUT || path.join(HERE, 'out', 'short4');
const STOP_ROUND = 4;
const BAND = process.env.SP_SHORT4_BAND || 'band_bonus';
const SHORT4_PUBLIC_AI = Object.freeze(publicAiLab('short4', ['skip', 'restart', 'seed']));
const SKIP_RECORD = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause']);

const argsOf = (msg) => {
  const out = {};
  for (const k of Object.keys(msg)) if (k !== 't' && k !== 'rid') out[k] = msg[k];
  return out;
};
const cleanMsg = (msg) => {
  const out = {};
  for (const k of Object.keys(msg)) if (k !== 'rid') out[k] = msg[k];
  return out;
};

export class Match {
  constructor(opts) {
    this._opts = opts;
    this._runtime = new SessionRuntime(opts);
    const seats = Array.isArray(opts.seats) ? opts.seats.filter(Boolean) : [];
    const human = seats.find((s) => !s.isBot);
    if (!human) throw new Error('short4: needs one human seat');
    this._pid = human.playerId;
    this._seed = (Number(opts.seed) >>> 0) || 1;
    this._version = opts.version || 'act2autochess';
    this._inner = null;
    this._sched = null;
    this._started = false;
    this._completed = null;
    this._endedSummary = null;
    this._lastResult = null;
    this._lastCheckpointKey = null;
    this._lastCheckpointRound = null;
    this._step = 0;
    this._skips = 0;
    this._errors = [];

    fs.mkdirSync(OUT, { recursive: true });
    this._journal = openRunJournal({
      outDir: OUT,
      sessionId: process.env.SP_SHORT4_SESSION || null,
      meta: {
        profile: 'short4', seed: this._seed, version: this._version,
        setup: { mode: opts.mode ?? null, modeId: opts.modeId ?? null, difficulty: opts.difficulty ?? null, test: opts.test === true },
        policies: { buy: 'human', upgrade: 'human', layout: 'human', battle: 'browser-or-skip', stopAfterRound: STOP_ROUND },
      },
    });
    try {
      this._journal.append('run', {
        profile: 'short4', seed: this._seed, version: this._version, mode: opts.mode ?? null,
        modeId: opts.modeId ?? null, difficulty: opts.difficulty ?? null, test: opts.test === true,
        policies: { buy: 'human', upgrade: 'human', layout: 'human', battle: 'browser-or-skip' },
      });
    } catch { /* journal failure must not prevent a match */ }

    const sched = new PacedScheduler({ start: Date.now(), instantCombat: true });
    let inner = null;
    inner = new InnerMatch({
      ...opts,
      scheduler: sched,
      clientCombat: true,
      verify: 'off',
      journal: false,
      send: () => true,
      broadcast: () => {},
      onEnd: (summary) => { if (this._inner === inner) this._onEnd(summary); },
    });
    this._inner = inner;
    this._sched = sched;
    this._attach(inner);
  }

  // ---- hooks ---------------------------------------------------------------------------------------------------
  _attach(inner) {
    if (inner.__short4Hooked) return;
    inner.__short4Hooked = true;
    const self = this;
    if (typeof inner.publicView === 'function' && !inner.__short4PublicPatched) {
      inner.__short4PublicPatched = true;
      const basePublicView = inner.publicView;
      inner.publicView = function short4PublicView(...args) {
        const v = basePublicView.apply(this, args);
        return v && typeof v === 'object' ? { ...v, short4: true, aiLab: SHORT4_PUBLIC_AI } : v;
      };
    }
    const wrap = (name, after) => {
      const orig = inner[name];
      if (typeof orig !== 'function') return;
      inner[name] = function patched(...args) {
        const r = orig.apply(this, args);
        try { after.call(self, this, args); }
        catch (e) { self._errors.push(`${name}: ${String((e && e.message) || e).slice(0, 300)}`); }
        return r;
      };
    };
    wrap('enterPrep', (m) => this._checkpoint(m));
    wrap('enterSpDraft', (m) => { this._checkpoint(m); this._autoCard(m); });
    wrap('settle', (m) => this._afterSettle(m));

    // afterSettle is the engine's timer callback after settle: this is the last point before startRound(5).
    const origAfterSettle = inner.afterSettle;
    inner.afterSettle = function short4AfterSettle(...args) {
      if (self._shouldStop(this)) {
        self._stop(this);
        return undefined;
      }
      return origAfterSettle.apply(this, args);
    };
  }

  _checkpoint(inner) {
    if (!this._journal || !inner) return;
    if (inner.phase !== PHASE.PREP && inner.phase !== PHASE.SP_DRAFT) return;
    if (!(inner.round >= 1)) return;
    const key = `${inner.round}|${inner.phase}`;
    if (this._lastCheckpointKey === key) return;
    this._lastCheckpointKey = key;
    const ps = inner.players.get(this._pid);
    if (!ps) return;
    try {
      const snap = snapshotState(inner, ps);
      this._journal.append('checkpoint', {
        round: inner.round, phase: inner.phase, digest: snap.digest, digestAlgo: snap.digestAlgo,
        summary: snap.summary, state: snap.view,
      });
    } catch (e) { this._errors.push(`checkpoint: ${String((e && e.message) || e).slice(0, 300)}`); }
  }

  _afterSettle(inner) {
    if (inner !== this._inner) return;
    const ps = inner.players.get(this._pid);
    if (!ps) return;
    const result = summarizeResult(inner.lastResults.get(ps.playerId));
    if (!result) return;
    this._lastResult = { round: inner.round, at: Date.now(), ...result, lpAfter: ps.lp };
    try {
      this._journal.append('result', { round: inner.round, phase: inner.phase, result, lpAfter: ps.lp });
    } catch (e) { this._errors.push(`result: ${String((e && e.message) || e).slice(0, 300)}`); }
  }

  _shouldStop(inner) {
    return !!inner && inner.round >= STOP_ROUND && !this._completed && inner.phase === PHASE.SETTLE;
  }

  _stop(inner) {
    if (this._completed) return;
    this._completed = { reason: 'round-limit', afterRound: STOP_ROUND, round: inner.round, phase: inner.phase, at: Date.now() };
    try {
      this._journal.append('stop', { ...this._completed, result: this._lastResult });
      this._journal.finish({
        status: 'stopped', reason: 'round-limit',
        outcome: { reason: 'round-limit', afterRound: STOP_ROUND, round: inner.round, final: { round: inner.round, phase: inner.phase } },
      });
    } catch (e) { this._errors.push(`stop: ${String((e && e.message) || e).slice(0, 300)}`); }
  }

  _onEnd(summary) {
    this._endedSummary = summary;
    try {
      this._journal.finish({ status: 'ended', outcome: summary ?? null });
    } catch { /* recording failure must not affect the match */ }
    try { return this._opts.onEnd?.(summary); } catch (e) { throw e; }
  }

  // ---- deterministic non-economic phases ----------------------------------------------------------------------
  _autoCard(inner) {
    const ps = inner.players.get(this._pid);
    if (!ps || inner.phase !== PHASE.SP_DRAFT || !inner.sp) return;
    if (inner.sp.picks[ps.playerId] != null) return;
    if (typeof inner.spTurn === 'function' && inner.spTurn() !== ps.playerId) return;
    const avail = inner.sp.cards.filter((c) => inner.spCardAvailable(c)).map((c) => c.idx);
    if (!avail.length) return;
    const idx = inner.bot.pickCard(inner, ps, inner.sp.cards, avail);
    inner.handle(ps.playerId, { t: 'g.choice', idx });
  }

  _autoStep(inner) {
    const ps = inner.players.get(this._pid);
    if (!ps || !ps.alive) return false;
    if (inner.phase === PHASE.INFO_CHECK && !ps.infoReady) {
      const res = inner.handle(this._pid, { t: 'g.infoReady', setupRevision: inner.setupRevision ?? 0 });
      return !!(res && res.ok);
    }
    if (inner.phase === PHASE.BAND_DRAFT) {
      const turn = typeof inner.draftTurn === 'function' ? inner.draftTurn() : null;
      if (turn === this._pid) {
        const res = inner.handle(this._pid, { t: 'g.band', bandId: BAND });
        return !!(res && res.ok);
      }
      return false;
    }
    if (inner.phase === PHASE.CUSTOM_CHECK) {
      const res = inner.handle(this._pid, { t: 'g.diyBring', slots: [] });
      return !!(res && res.ok);
    }
    if (inner.phase === PHASE.SP_DRAFT && inner.sp && inner.sp.picks[ps.playerId] == null) {
      if (typeof inner.spTurn === 'function' && inner.spTurn() !== ps.playerId) return false;
      const avail = inner.sp.cards.filter((c) => inner.spCardAvailable(c)).map((c) => c.idx);
      if (!avail.length) return false;
      const idx = inner.bot.pickCard(inner, ps, inner.sp.cards, avail);
      const res = inner.handle(ps.playerId, { t: 'g.choice', idx });
      return !!(res && res.ok);
    }
    return false;
  }

  _driveVirtual(inner, sched) {
    let guard = 0;
    const atStart = () => inner.round === 1 && inner.phase === PHASE.PREP;
    while (guard++ < 5e6) {
      if (atStart()) return;
      if (this._autoStep(inner)) continue;
      if (inner.ended || inner.disposed) {
        if (atStart()) return;
        throw new Error(`short4: match ended early at R${inner.round} ${inner.phase}`);
      }
      if (!sched.runNext()) {
        if (atStart()) return;
        throw new Error(`short4: stalled at R${inner.round} ${inner.phase}`);
      }
    }
    throw new Error('short4: callback budget exceeded before round 1 PREP');
  }

  start() {
    if (this._started) return undefined;
    this._started = true;
    const inner = this._inner;
    inner.start();
    let err = null;
    try {
      this._driveVirtual(inner, this._sched);
      this._runtime.liveify({ inner, scheduler: this._sched, old: inner });
      this._runtime.resync(inner);
    } catch (e) {
      err = String((e && e.stack) || e).slice(0, 800);
      this._errors.push(`start: ${err}`);
    }
    return err || undefined;
  }

  // ---- human intents ------------------------------------------------------------------------------------------
  handle(playerId, msg) {
    const inner = this._inner;
    if (!inner) return { error: 'WRONG_PHASE', detail: 'no match' };
    const ps = inner.players.get(playerId);
    const record = this._journal && ps && !ps.isBot && typeof msg?.t === 'string' && msg.t.startsWith('g.')
      && !SKIP_RECORD.has(msg.t);
    if (!record) return inner.handle(playerId, msg);
    let snap = null;
    try { snap = snapshotState(inner, ps); } catch { snap = null; }
    const round = inner.round;
    const phase = inner.phase;
    const res = inner.handle(playerId, msg);
    const accepted = !(res && typeof res === 'object' && res.error);
    try {
      this._journal.append('intent', {
        step: accepted ? this._step++ : null, round, phase, t: msg.t, args: argsOf(msg), msg: cleanMsg(msg), accepted,
        ...(accepted ? {} : { error: res?.error ?? null, detail: res?.detail ?? null }),
        replayable: !SKIP_RECORD.has(msg.t),
        digest: snap ? snap.digest : null, ...(snap ? { digestAlgo: snap.digestAlgo } : {}),
        state: snap ? snap.view : null,
      });
    } catch (e) { this._errors.push(`intent: ${String((e && e.message) || e).slice(0, 300)}`); }
    return res;
  }

  // ---- control methods for the launcher / dock ----------------------------------------------------------------
  aiInfo() {
    const inner = this._inner;
    const ps = inner ? inner.players.get(this._pid) : null;
    return {
      ok: true, schema: 'sp-short4/1', seed: this._seed, version: this._version,
      round: inner ? inner.round : 0, phase: inner ? inner.phase : null,
      ended: !!inner?.ended, ready: !!ps?.ready, funds: ps?.funds ?? null,
      level: ps?.shop?.level ?? null, upgradePrice: ps?.shop?.upgradePrice ?? null,
      owned: ps ? ps.allChess().length : null,
      completed: this._completed, lastResult: this._lastResult,
      skip: skipAvailability(inner, this._pid, this._skips),
      outFile: this._journal?.file ?? null, runId: this._journal?.runId ?? null,
      errors: this._errors.slice(-5),
    };
  }

  aiSkip() {
    const inner = this._inner;
    const pid = this._pid;
    const out = skipNormalBattle(inner, pid, { onError: (e) => this._errors.push(`skip: ${String((e && e.message) || e).slice(0, 300)}`) });
    if (out.ok) {
      this._skips++;
      try { this._journal.append('skip', { round: inner.round, phase: inner.phase, ...out }); } catch { /* ignore */ }
    }
    return { ...out, info: this.aiInfo() };
  }

  /** End the current tool-room run (used by restart). A completed round-limit run is already finalized as stopped. */
  aiAbandon(reason = 'restart') {
    const inner = this._inner;
    if (!inner || inner.disposed) return { ok: true, ended: true, already: true };
    if (inner.ended) return { ok: true, ended: true, already: true, round: inner.round, phase: inner.phase };
    try {
      this._journal.append('abandon', { reason: String(reason || 'restart'), round: inner.round, phase: inner.phase });
      this._journal.finish({ status: 'aborted', reason: String(reason || 'restart') });
    } catch { /* ignore */ }
    try { inner.finish({ victory: false, hiddenCleared: false, reason: 'abandoned' }); }
    catch (e) { return { error: 'INTERNAL', detail: String((e && e.message) || e) }; }
    return { ok: true, ended: true, round: inner.round, phase: inner.phase, reason: String(reason || 'restart') };
  }

  dispose() {
    try { this._journal?.finish({ status: 'aborted', reason: 'dispose' }); } catch { /* ignore */ }
    try { this._inner?.dispose(); } catch { /* ignore */ }
    try { this._sched?.dispose(); } catch { /* ignore */ }
  }
}

installFacade(Match, { getters: [...FACADE_GETTERS, 'teamLp'] });

export default Match;
