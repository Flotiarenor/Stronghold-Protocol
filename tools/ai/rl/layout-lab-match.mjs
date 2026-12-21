// tools/ai/rl/layout-lab-match.mjs — the layout lab's MATCH HOST module (the "layout-lab" loop, server side).
//
// What this is: a facade around the real Match (like browser-recorder-match.mjs) used as the server's
// `matchHost.matchModule`. The only seat is the human seat the browser plays. The bot does EVERYTHING except the
// arrangement of the board:
//   * INFO_CHECK / BAND_DRAFT / CUSTOM_CHECK / SP_DRAFT are answered automatically (g.infoReady, g.band = 复奏,
//     g.diyBring [], g.choice = legacy pickCard) — exactly what the unit-score bot arm (bot-unit-score.mjs,
//     run-unit-score-ab.mjs, arm `all` by default) would do;
//   * at each round's PREP, right after the engine enters the phase, the facade drives the bot's prep generator
//     (createBotPrepSteps with the arrange step replaced by a stop) up to the moment the bot would start arranging:
//     shopping / level-up / selling / freezes / takeOffers happen with the unit-score buy re-rank hook armed and with
//     the seat temporarily flagged as a bot (so the bot-only item/art rules apply exactly as in the arm); then the
//     generator is abandoned BEFORE any arrange/equip. The state then is "the bot has bought, you arrange".
//   * the player then arranges in the normal browser UI (g.move / g.equip / ... any g.* intent) and presses Ready.
//     The battle runs client-side as usual (b.start → b.progress/b.result), the engine settles, and the round's
//     result (leaks / layerGains / damageDealt / killed ...) is read from m.lastResults.
//   * Accept → the match simply continues to the next round (the next PREP handover happens by itself).
//   * Rearrange → the facade rebuilds the same state from scratch: a fresh Match on a virtual PacedScheduler, with
//     the engine's own auto-answers + the bot economy generator re-run at every round's PREP + the player's recorded
//     g.* intents of the rounds before R fed in order; when the fresh instance reaches "round R PREP, after the bot
//     economy" its snapshot must equal the snapshot taken at the original handover (sha256 digest over the canonical
//     private view + rng + pool + uidSeq ...), then the scheduler is resumed to real time, the old instance is
//     disposed, the fresh one becomes live and m.public/m.private are resent (_resync). No restart, no browser
//     reload.
//
// Everything here is tools-side: no file under server/** is modified. The engine, the sim and the version data are
// the real ones (the host child process installed them before importing this module).
//
// Match-host protocol (called through the host's `call`, i.e. room.match._request(method, args) in the launcher):
//   labInfo()              → status for the /__lab/status route (round, phase, awaiting, pending, lastResult, ...)
//   labAccept()            → mark the pending attempt accepted → records it
//   labRearrange(round?)   → go back to "round R PREP before arranging" (default: the pending/last round)
//   (the usual Match methods — handle, start, dispose, onDisconnect, ... — are delegated to the inner Match)
//
// Files: one JSONL per match under SP_LAB_OUT (default tools/ai/rl/out/layout-lab/), written by the launcher's env.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Match as InnerMatch } from '../../../server/match/Match.js';
import { PHASE } from '../../../shared/constants.js';
import { PacedScheduler, snapshotState, canonicalView, stableStringify } from './browser-recorder-match.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LAB_DIR = process.env.SP_LAB_OUT || path.join(HERE, 'out', 'layout-lab');
const ARM = process.env.SP_LAB_ARM || 'chess';
const BAND = process.env.SP_LAB_BAND || 'band_bonus';
// g.test (the test dock's commands) is NOT part of the replayed history: its rate limit counts scheduler time, so a
// virtual replay can refuse what the live match accepted — the replay would diverge instead of matching. If the
// player changed the match through the test dock, a later 「重新摆放」 therefore fails its state check (STATE_MISMATCH,
// the old instance is kept) — the NOTES say "don't change state with the test dock before rearranging".
const SKIP_TYPES = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause', 'g.autoplay', 'g.test']);

// loaded once (this module is imported by the host AFTER the version data is installed)
const bot = await import('../../../server/match/bot.js');
const unitScore = await import('./bot-unit-score.mjs');

const now = () => Date.now();
const safeJson = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return null; } };

/** Board pieces (chess + token) with position / dir / items — the layout label. */
function snapBoard(ps) {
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
  const active = Object.values(ps.bonds).filter((b) => b.active);
  return {
    board, deploy: ps.deployCount, cap: ps.deployCap,
    tiers: active.reduce((s, b) => s + (b.tier || 0), 0), activeBonds: active.map((b) => b.id).sort(),
    layers: ps.activatedLayers(), funds: ps.funds, level: ps.shop.level,
    hand: ps.hand.filter(Boolean).map((p) => ({ uid: p.uid, kind: p.kind, id: p.id })),
    temp: ps.temp.filter(Boolean).map((p) => ({ uid: p.uid, kind: p.kind, id: p.id })),
  };
}

/** The round's battle label from m.lastResults (counted leaks, layer gains, damage, kills). */
function summarizeResult(pp) {
  if (!pp) return null;
  const leaked = (pp.leaked || []).filter((l) => l && l.counted !== false);
  const gains = pp.layerGains && typeof pp.layerGains === 'object' ? pp.layerGains : {};
  return {
    leaks: leaked.length,
    killed: Number(pp.killed) || 0,
    total: Number(pp.total) || 0,
    perfect: !!pp.perfect,
    layerGains: gains,
    layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0),
    // both sources feed this: the browser result comes through compactResult (damageDealt rounded), the server's
    // headless run (「跳过战斗」) keeps the raw float — round here so a skipped battle and a played one give the same label
    damageDealt: Math.round(Number(pp.damageDealt) || 0),
    coins: Number(pp.coins) || 0,
  };
}

export class Match {
  constructor(opts) {
    this._opts = opts;
    const seats = Array.isArray(opts.seats) ? opts.seats.filter(Boolean) : [];
    const human = seats.find((s) => !s.isBot);
    if (!human) throw new Error('layout-lab: needs one human seat');
    this._pid = human.playerId;
    this._inner = null;
    this._sched = null;
    this._started = false;
    this._history = [];           // accepted replayable g.* intents: { round, phase, msg }
    this._endedSummary = undefined;
    this._labSeq = 0;
    this._lab = {
      schema: 'sp-layout-lab/1', seed: (Number(opts.seed) >>> 0) || 1, arm: ARM, band: BAND,
      attempts: [], pending: null, lastResult: null,
      handoverRound: null, handoverDigests: {}, handoverViews: {},
      auto: { infoReady: 0, band: 0, diy: 0, card: 0, economy: 0, errors: [] },
      revisions: [], events: [],
    };
    fs.mkdirSync(LAB_DIR, { recursive: true });
    this._labFile = path.join(LAB_DIR, `lab-${this._lab.seed}-${now()}.jsonl`);
    // built silently: `start()` drives it to round 1 PREP and only then resyncs the browser
    const built = this._makeInner({ clientCombat: true, silent: true });
    this._inner = built.inner;
    this._sched = built.sched;
  }

  // ---- construction helpers -------------------------------------------------------------------------------------
  _makeInner({ clientCombat, silent }) {
    const sched = new PacedScheduler({ start: now(), instantCombat: true });
    const self = this;
    let inner = null;
    inner = new InnerMatch({
      ...this._opts,
      scheduler: sched,
      clientCombat,
      verify: 'off',
      // test rooms (m.test === true, room.create test:true): their [test-input] journal (installTestTrace) swaps
      // m.sched for a logging wrapper and logs every timer/input. The lab replays a lot, so the journal is off;
      // nothing the lab or the test dock uses depends on it (g.test commands, m.testLog/testTimers stay).
      journal: false,
      send: silent ? () => true : this._opts.send,
      broadcast: silent ? () => {} : this._opts.broadcast,
      onEnd: (s) => { if (self._inner === inner) self._onEnd(s); },
    });
    this._hook(inner);
    return { inner, sched };
  }

  _hook(inner) {
    if (inner.__labHooked) return;
    inner.__labHooked = true;
    const self = this;
    // mark the match as a layout-lab session for the client (the lab dock: public/js/ui/testConsole.js
    // LayoutLabDock, shown when m.public.lab === true). It is an extra key on the public view only; the
    // engine's own test-mode fields (test / testTimers / testLog ...) are untouched.
    if (typeof inner.publicView === 'function' && !inner.__labPublicPatched) {
      inner.__labPublicPatched = true;
      const basePublicView = inner.publicView;
      inner.publicView = function labPublicView(...args) {
        const v = basePublicView.apply(this, args);
        return v && typeof v === 'object' ? { ...v, lab: true } : v;
      };
    }
    const wrap = (name, after) => {
      const orig = inner[name];
      if (typeof orig !== 'function') return;
      inner[name] = function patched(...args) {
        const r = orig.apply(this, args);
        try { after.call(self, this, args); }
        catch (e) { self._lab.auto.errors.push(`${name}: ${String((e && e.stack) || e).slice(0, 800)}`); }
        return r;
      };
    };
    wrap('enterPrep', function (m) { self._afterEnterPrep(m); });
    wrap('enterSpDraft', function (m) { self._afterEnterSpDraft(m); });
    wrap('settle', function (m) { self._afterSettle(m); });
  }

  // ---- bot economy at PREP (up to the first arrange) ------------------------------------------------------------
  _afterEnterPrep(inner) {
    if (!inner || inner.phase !== PHASE.PREP) return;
    if (inner.__labEconomyRound === inner.round) return;
    const ps = inner.players.get(this._pid);
    if (!ps || !ps.alive) return;
    this._runBotEconomy(inner, ps);
    inner.__labEconomyRound = inner.round;
    if (inner === this._inner) this._recordHandover(inner);
  }

  /**
   * Run the unit-score bot's prep generator up to the first arrange call, then stop (abandon the generator).
   * The seat is flagged as a bot for the duration so the bot-only rules (bounty art, junk item selling) behave
   * exactly as in the arm; it is restored synchronously before the engine runs anything else.
   */
  _runBotEconomy(inner, ps) {
    const wasBot = ps.isBot;
    let armed = null;
    let stopped = false;
    ps.isBot = true;
    try {
      armed = unitScore.armUnitScoreBuyHook(inner, ps, { rerank: ARM });
      ps.autoPickCommands?.();
      bot.botUseCommand(inner, ps, false);
      const intent = bot.botIntent(inner, ps, 'prep');
      ps._botSelf = intent.focus ? { round: inner.round, plan: { bonds: [{ id: intent.focus, priority: 5 }] } } : null;
      const actions = {
        // the stop: the skeleton's first arrange call suspends here and we never resume it
        arrangeSteps: function* () { stopped = true; while (true) yield; },
        // the bot's auto-equip happens after its first arrange — the player equips (or not) in the browser
        equipItems: () => {},
      };
      const prep = bot.createBotPrepSteps(actions).prepBegin(inner, ps, { delegate: false, pooled: false });
      let r = prep.next();
      let guard = 0;
      while (!stopped && !r.done && guard++ < 200000) r = prep.next();
      this._lab.auto.economy++;
      this._lab.economy = { round: inner.round, stopped, buys: armed.stats.buyCalls, changed: armed.stats.changed, bought: armed.stats.bought, arm: ARM };
    } finally {
      try { if (armed) armed.restore(); } catch { /* ignore */ }
      ps.isBot = wasBot;
    }
    if (inner === this._inner && !inner.disposed && !inner.ended) {
      // show the player the shopped state
      try {
        inner.markPublic();
        ps._lastPriv = null;
        inner.markPrivate(ps);
        inner.flush(true);
      } catch { /* ignore */ }
    }
  }

  _recordHandover(inner) {
    const ps = inner.players.get(this._pid);
    let snap = null;
    try { snap = snapshotState(inner, ps); } catch (e) { this._lab.auto.errors.push(`snapshot: ${String((e && e.message) || e)}`); }
    this._lab.handoverRound = inner.round;
    if (snap) {
      this._lab.handoverDigests[inner.round] = snap.digest;
      this._lab.handoverViews[inner.round] = safeJson(canonicalView(snap.view));
    }
    this._lab.events.push({ kind: 'handover', round: inner.round, ts: now(), digest: snap ? snap.digest : null });
    this._appendLine({ kind: 'handover', round: inner.round, ts: now(), digest: snap ? snap.digest : null });
  }

  _afterEnterSpDraft(inner) {
    const ps = inner.players.get(this._pid);
    if (!ps || inner.phase !== PHASE.SP_DRAFT || !inner.sp) return;
    if (inner.sp.picks[ps.playerId] != null) return;
    if (typeof inner.spTurn === 'function' && inner.spTurn() !== ps.playerId) return;
    const avail = inner.sp.cards.filter((c) => inner.spCardAvailable(c)).map((c) => c.idx);
    if (!avail.length) return;
    const idx = inner.bot.pickCard(inner, ps, inner.sp.cards, avail);
    const res = inner.handle(ps.playerId, { t: 'g.choice', idx });
    if (res && res.ok) this._lab.auto.card++;
  }

  _afterSettle(inner) {
    if (inner !== this._inner) return;
    const ps = inner.players.get(this._pid);
    if (!ps) return;
    // test mode: the test dock's 「关闭计时」 holds the SETTLE deadline, so afterSettle would never fire and the lab
    // would stall after this battle. Turn timers back on through the engine's own g.test path (documented in
    // NOTES-layout-lab.md; the default test match has timers on and this branch never runs).
    if (inner.test === true && inner.testTimers === false) {
      try {
        const r = inner.applyTestCommand(ps, { t: 'g.test', cmd: 'timers', args: { on: true } });
        this._lab.auto.timersOn = (this._lab.auto.timersOn || 0) + 1;
        this._appendLine({ kind: 'test-timers-on', round: inner.round, ts: now(), ok: !!(r && r.ok) });
      } catch (e) { this._lab.auto.errors.push(`timers: ${String((e && e.message) || e)}`); }
    }
    const pp = inner.lastResults.get(ps.playerId);
    const result = summarizeResult(pp);
    if (!result) return;
    this._lab.lastResult = { round: inner.round, at: now(), ...result, lpAfter: ps.lp };
    const a = this._lab.pending;
    if (a && a.round === inner.round && !a.result) {
      a.result = result;
      a.resultRound = inner.round;
      a.accepted = null;
      this._appendLine({ kind: 'result', attempt: a.id, sampleId: a.sampleId, round: inner.round, ts: now(), result });
    }
  }

  _onEnd(summary) {
    this._endedSummary = summary;
    try {
      const inner = this._inner;
      if (inner && this._lab.pending && !this._lab.pending.result) {
        const ps = inner.players.get(this._pid);
        const result = summarizeResult(inner.lastResults.get(ps?.playerId));
        if (result) { this._lab.pending.result = result; this._lab.lastResult = { round: inner.round, at: now(), ...result }; }
      }
    } catch { /* ignore */ }
  }

  // ---- browser intents -------------------------------------------------------------------------------------------
  handle(playerId, msg) {
    const inner = this._inner;
    if (!inner) return { error: 'WRONG_PHASE', detail: 'no match' };
    const isG = !!msg && typeof msg.t === 'string' && msg.t.startsWith('g.');
    if (!isG) return inner.handle(playerId, msg);
    const at = { round: inner.round, phase: inner.phase };
    // the player went on to the next round: that is an implicit accept of the previous attempt
    if (this._lab.pending && this._lab.pending.round < at.round && this._lab.pending.result) this._decide('accept', 'auto-next');
    let snap = null;
    if (msg.t === 'g.ready' && msg.ready === true && at.phase === PHASE.PREP && at.round >= 1) {
      try { snap = snapBoard(inner.players.get(this._pid)); } catch { snap = null; }
    }
    const res = inner.handle(playerId, msg);
    if (res && res.ok) {
      if (!SKIP_TYPES.has(msg.t)) this._history.push({ round: at.round, phase: at.phase, msg: safeJson(msg) });
      if (msg.t === 'g.ready' && msg.ready === true && snap) {
        const a = {
          id: ++this._labSeq, sampleId: `${this._lab.seed}:R${at.round}`, seed: this._lab.seed, round: at.round,
          arm: ARM, ts: now(), layout: snap, result: null, accepted: null,
        };
        this._lab.attempts.push(a);
        this._lab.pending = a;
        this._appendLine({ kind: 'ready', attempt: a.id, sampleId: a.sampleId, round: at.round, ts: now(), layout: snap });
      } else if (msg.t === 'g.ready' && msg.ready === false) {
        // un-ready before the battle: the recorded attempt is discarded
        const a = this._lab.pending;
        if (a && a.round === at.round && !a.result) this._decide('discard', 'unready');
      }
    }
    return res;
  }

  // ---- decisions ------------------------------------------------------------------------------------------------
  _decide(kind, source = 'button') {
    const a = this._lab.pending;
    if (!a) return { ok: false, error: 'NO_PENDING', detail: 'no pending attempt' };
    a.accepted = kind === 'accept';
    a.decidedBy = source;
    a.decidedAt = now();
    if (kind === 'discard') a.discarded = true;
    this._lab.pending = null;
    this._appendLine({ kind: 'decision', attempt: a.id, sampleId: a.sampleId, round: a.round, ts: now(), accepted: a.accepted, by: source, result: a.result });
    this._appendLine({ kind: 'attempt', ...a });
    return { ok: true, accepted: a.accepted, attempt: a.id, round: a.round };
  }

  labAccept() {
    const r = this._decide('accept', 'button');
    return { ...r, info: this.labInfo() };
  }

  /**
   * 「跳过战斗」: finish the running battle now instead of waiting for the browser to play it out. Nothing is
   * abandoned: the server hands the field to its own headless run of the SAME BattleSpec (engine's takeover path
   * `_runOnServer` → HeadlessJob → the deterministic battle result) and releases that result at once
   * (`_fieldDone`), so the ordinary flow continues: _finishCombat → lastResults → settle() → the lab's settle hook
   * records the attempt's result exactly as for a client-reported battle. The browser got `b.end {reason:'takeover'}`
   * from the engine and stops its own copy. Only 'normal' fields (the round battles) are handled here; boss / hidden
   * / 联防 fields keep their own pooled timing and the dock hides the button when there is nothing skippable.
   */
  labSkip() {
    const inner = this._inner;
    if (!inner || inner.ended || inner.disposed) return { ok: false, error: 'WRONG_PHASE', detail: 'no running match' };
    const pid = this._pid;
    const fields = (inner.fields || []).filter((f) => f && f.cc && !f.done && f.mode === 'client' && f.authority === pid);
    if (!fields.length) return { ok: false, error: 'WRONG_PHASE', detail: 'no battle to skip (the battle is over or already reported)' };
    const other = fields.filter((f) => f.kind !== 'normal');
    if (other.length) return { ok: false, error: 'UNSUPPORTED', detail: `skip covers normal fields only (this battle: ${other.map((f) => f.kind).join(',')})` };
    const t0 = now();
    const savedSlice = inner.headlessSliceMs;
    const results = [];
    let skipped = 0;
    try {
      // run the headless job to its end synchronously (the engine's own `!Number.isFinite(headlessSliceMs)` branch),
      // then release the field immediately instead of waiting for the battle's natural end on the field clock
      inner.headlessSliceMs = Infinity;
      for (const f of fields) {
        const elapsed = Math.max(0, (inner._clockNow ? inner._clockNow() : inner.sched.now()) - f.startAt);
        inner._runOnServer(f, 'lab-skip');
        if (f.job || !f.result) continue;          // not completed synchronously → the engine's normal release applies
        if (!f.done) inner._fieldDone(f);           // cancels the release timer → _finishCombat → … → settle()
        if (f.done) {
          skipped++;
          results.push({ field: f.fieldId, kind: f.kind, resultSource: f.resultSource, endGt: f.endGt ?? null, elapsedMs: elapsed });
        }
      }
    } catch (e) {
      this._lab.auto.errors.push(`skip: ${String((e && e.message) || e)}`);
      return { ok: false, error: 'INTERNAL', detail: String((e && e.message) || e).slice(0, 400) };
    } finally {
      inner.headlessSliceMs = savedSlice;
    }
    const out = { ok: skipped > 0, skipped, ms: now() - t0, round: inner.round, phase: inner.phase, fields: results };
    if (skipped > 0) {
      this._lab.skips = (this._lab.skips || 0) + 1;
      this._appendLine({ kind: 'skip', round: inner.round, ts: now(), ok: true, skipped, ms: out.ms, fields: results });
    }
    if (!out.ok) out.detail = 'the headless run did not complete';
    return { ...out, info: this.labInfo() };
  }

  labRearrange(roundArg) {
    const pending = this._lab.pending;
    const lastRound = this._lab.lastResult ? this._lab.lastResult.round : null;
    let round = Number(roundArg);
    if (!Number.isInteger(round) || round < 1) round = pending ? pending.round : (lastRound ?? (this._inner ? this._inner.round : 1));
    if (pending && pending.round === round) this._decide('rearrange', 'button');
    else if (pending) this._decide('accept', 'auto-next');
    const t0 = now();
    let out;
    try { out = this._rebuildTo(round); }
    catch (e) { out = { ok: false, error: 'INTERNAL', detail: String((e && e.stack) || e).slice(0, 800) }; }
    this._lab.revisions.push({ round, at: now(), ok: !!out.ok, ms: now() - t0, digestOk: out.digestOk });
    this._appendLine({ kind: 'rearrange', round, ts: now(), ok: !!out.ok, ms: now() - t0, digestOk: out.digestOk ?? null, detail: out.detail ?? null });
    return { ...out, ms: now() - t0, info: this.labInfo() };
  }

  // ---- replay / rebuild -----------------------------------------------------------------------------------------
  _atHandover(inner, round) { return inner.round === round && inner.phase === PHASE.PREP && inner.__labEconomyRound === round; }

  /** Engine waits for the seat in a non-PREP phase we answer automatically (the bot arm's own choices). */
  _autoStep(inner) {
    const ps = inner.players.get(this._pid);
    if (!ps || !ps.alive) return false;
    if (inner.phase === PHASE.INFO_CHECK && !ps.infoReady) {
      const res = inner.handle(this._pid, { t: 'g.infoReady', setupRevision: inner.setupRevision ?? 0 });
      if (res && res.ok) { this._lab.auto.infoReady++; return true; }
      return false;
    }
    if (inner.phase === PHASE.BAND_DRAFT) {
      const turn = typeof inner.draftTurn === 'function' ? inner.draftTurn() : null;
      if (turn === this._pid) {
        const res = inner.handle(this._pid, { t: 'g.band', bandId: BAND });
        if (res && res.ok) { this._lab.auto.band++; return true; }
      }
      return false;
    }
    if (inner.phase === PHASE.CUSTOM_CHECK) {
      const res = inner.handle(this._pid, { t: 'g.diyBring', slots: [] });
      if (res && res.ok) { this._lab.auto.diy++; return true; }
      return false;
    }
    if (inner.phase === PHASE.SP_DRAFT && inner.sp && inner.sp.picks[ps.playerId] == null) {
      if (typeof inner.spTurn === 'function' && inner.spTurn() !== ps.playerId) return false;
      const avail = inner.sp.cards.filter((c) => inner.spCardAvailable(c)).map((c) => c.idx);
      if (avail.length) {
        const idx = inner.bot.pickCard(inner, ps, inner.sp.cards, avail);
        const res = inner.handle(this._pid, { t: 'g.choice', idx });
        if (res && res.ok) { this._lab.auto.card++; return true; }
      }
      return false;
    }
    return false;
  }

  /** Virtual-time driver: auto-answer our seat, feed the recorded intents, stop at the round's handover state. */
  _driveVirtual(inner, sched, feed, targetRound) {
    let hi = 0;
    let guard = 0;
    while (guard++ < 5e6) {
      if (hi < feed.length) {
        const row = feed[hi];
        if (inner.round === row.round && inner.phase === row.phase) {
          hi++;
          const res = inner.handle(this._pid, row.msg);
          if (!res || !res.ok) throw new Error(`replay: ${row.msg.t} @R${row.round} ${row.phase} rejected: ${JSON.stringify(res)}`);
          continue;
        }
      } else if (this._atHandover(inner, targetRound)) break;
      if (this._autoStep(inner)) continue;
      if (inner.ended || inner.disposed) { if (this._atHandover(inner, targetRound)) break; throw new Error(`replay ended early at R${inner.round} ${inner.phase}`); }
      if (!sched.runNext()) { if (this._atHandover(inner, targetRound)) break; throw new Error(`replay stalled at R${inner.round} ${inner.phase}`); }
    }
    if (!this._atHandover(inner, targetRound)) throw new Error(`replay did not reach the handover of round ${targetRound} (at R${inner.round} ${inner.phase})`);
  }

  /** Snapshot equality: digest (canonical view + extra); on mismatch report the first differing area. */
  _sameState(expected, snap) {
    if (!expected) return { ok: true, digestOk: true, note: 'no stored handover snapshot' };
    if (expected.digest === snap.digest) return { ok: true, digestOk: true };
    let where = null;
    try {
      const a = expected.view, b = canonicalView(snap.view);
      if (stableStringify(a) !== stableStringify(b)) {
        where = 'view';
        for (const k of new Set([...Object.keys(a || {}), ...Object.keys(b || {})])) {
          if (stableStringify(a?.[k]) !== stableStringify(b?.[k])) { where = `view.${k}`; break; }
        }
      } else {
        for (const k of new Set([...Object.keys(expected.extra || {}), ...Object.keys(snap.extra || {})])) {
          if (stableStringify(expected.extra?.[k]) !== stableStringify(snap.extra?.[k])) { where = `extra.${k}`; break; }
        }
      }
    } catch { where = 'compare-failed'; }
    return { ok: false, digestOk: false, where, expectedDigest: expected.digest, actualDigest: snap.digest };
  }

  /** Rebuild "round R PREP, after the bot economy" from scratch (virtual replay) and swap it in as live. */
  _rebuildTo(round) {
    const live = this._inner;
    if (!live || live.disposed) return { ok: false, error: 'WRONG_PHASE', detail: 'no running match' };
    const target = Number(round);
    if (!Number.isInteger(target) || target < 1) return { ok: false, error: 'BAD_TARGET', detail: 'round must be >= 1' };
    const feed = this._history.filter((h) => h.round < target);
    const { inner, sched } = this._makeInner({ clientCombat: false, silent: true });
    let built = false;
    try {
      inner.start();
      this._driveVirtual(inner, sched, feed, target);
      const ps = inner.players.get(this._pid);
      const snap = snapshotState(inner, ps);
      const expected = this._lab.handoverDigests[target] != null
        ? { digest: this._lab.handoverDigests[target], view: this._lab.handoverViews[target], extra: null } : null;
      // compare on the digest first; on a mismatch compare the canonical view (views are kept for this)
      let same = { ok: true, digestOk: true };
      if (expected) {
        if (expected.digest === snap.digest) same = { ok: true, digestOk: true };
        else {
          const viewSame = expected.view && stableStringify(expected.view) === stableStringify(canonicalView(snap.view));
          same = { ok: !!viewSame, digestOk: false, where: viewSame ? 'extra' : 'view', expectedDigest: expected.digest, actualDigest: snap.digest };
        }
      }
      if (!same.ok) {
        try { inner.dispose(); } catch { /* ignore */ }
        try { sched.dispose(); } catch { /* ignore */ }
        return { ok: false, error: 'STATE_MISMATCH', detail: same.where || 'state', digestOk: false, expectedDigest: same.expectedDigest, actualDigest: same.actualDigest };
      }
      // live-ify
      const oldSched = this._sched;
      // A rebuilt instance replays the earlier battles server-side, so its `_battleSeq` is what it was before: the
      // battle of this round would get the SAME battleId the browser already finished (and a client that keeps
      // finished battles by id — the test simClient does, the page runner drops them only on a phase change — would
      // treat the new b.start as a resend and never report a result). Bump the counter so every rebuild fights under
      // fresh battle ids. The id is not part of the state digest (battlePrefix is unchanged, only the seq moves).
      this._labBattleEpoch = (this._labBattleEpoch || 0) + 1;
      inner._battleSeq = (inner._battleSeq || 0) + this._labBattleEpoch * 1000;
      const oldVirtualNow = sched.t;
      const resumedAt = now();
      sched.resume(resumedAt);
      if (inner.deadline) inner.deadline = resumedAt + Math.max(0, inner.deadline - oldVirtualNow);
      inner.clientCombat = live.clientCombat;
      inner.verifyMode = live.verifyMode;
      inner.botSliceMs = live.botSliceMs;
      inner.headlessSliceMs = live.headlessSliceMs;
      inner.sendFn = this._opts.send;
      inner.broadcastFn = this._opts.broadcast;
      inner._lastPubAt = -Infinity;
      inner._pubTimer = null;
      this._inner = inner;
      this._sched = sched;
      built = true;
      try { live.dispose(); } catch { /* ignore */ }
      try { oldSched.dispose(); } catch { /* ignore */ }
      const ps2 = inner.players.get(this._pid);
      try { ps2._lastPriv = null; inner._resync(ps2); } catch (e) { this._lab.auto.errors.push(`resync: ${String((e && e.message) || e)}`); }
      this._lab.events.push({ kind: 'rearrange', round: target, ts: now(), ms: now() - resumedAt, digestOk: same.digestOk });
      return { ok: true, round: target, phase: inner.phase, digestOk: same.digestOk, matchedBy: same.digestOk ? 'digest' : 'canonical-view', resumedAt, ms: now() - resumedAt };
    } catch (e) {
      if (!built) { try { inner.dispose(); } catch { /* ignore */ } try { sched.dispose(); } catch { /* ignore */ } }
      return { ok: false, error: 'REPLAY_FAILED', detail: String((e && e.stack) || e).slice(0, 800) };
    }
  }

  // ---- status ---------------------------------------------------------------------------------------------------
  labInfo() {
    const inner = this._inner;
    const ps = inner ? inner.players.get(this._pid) : null;
    const awaiting = !!inner && inner.phase === PHASE.PREP && !inner.ended && !ps?.ready && inner.__labEconomyRound === inner.round && inner === this._inner;
    const p = this._lab.pending;
    return {
      ok: true, schema: this._lab.schema, seed: this._lab.seed, arm: ARM, band: BAND,
      round: inner ? inner.round : 0, phase: inner ? inner.phase : null, ended: inner ? !!inner.ended : false,
      ready: !!ps?.ready, alive: !!ps?.alive, lp: ps ? ps.lp : null, funds: ps ? ps.funds : null,
      level: ps ? ps.shop.level : null, owned: ps ? ps.allChess().length : null,
      upgradePrice: ps ? ps.shop.upgradePrice : null, deployCap: ps ? ps.deployCap : null,
      board: ps ? ps.deployCount : null, hand: ps ? ps.hand.filter(Boolean).length : null,
      awaiting, economyRound: inner ? (inner.__labEconomyRound ?? null) : null,
      pending: p ? { id: p.id, sampleId: p.sampleId, round: p.round, hasResult: !!p.result, result: p.result || null, layout: p.layout } : null,
      lastResult: this._lab.lastResult, attempts: this._lab.attempts.length,
      handoverRound: this._lab.handoverRound, historyCount: this._history.length,
      auto: this._lab.auto, outFile: this._labFile,
      test: inner ? { on: inner.test === true, timers: inner.testTimers !== false, actions: inner.testActions | 0, journal: false } : null,
      // 「跳过战斗」 is offered while a normal battle of ours is running client-authoritatively (after g.ready, before
      // the browser reports b.result). The dock shows the button when available > 0; POST /__lab/skip → labSkip().
      skip: inner ? {
        available: (inner.fields || []).filter((f) => f && f.cc && !f.done && f.mode === 'client' && f.authority === this._pid && f.kind === 'normal').length,
        other: (inner.fields || []).filter((f) => f && f.cc && !f.done && f.kind !== 'normal').map((f) => f.kind),
        done: this._lab.skips || 0,
      } : null,
      diag: inner ? { errorCount: inner.errorCount ?? 0, errors: (inner.errors || []).slice(-3).map((e) => String((e && e.label) || (e && e.message) || e).slice(0, 200)),
        simErrors: inner.simErrors ?? 0, fields: Array.isArray(inner.fields) ? inner.fields.length : null,
        battleSeq: inner._battleSeq ?? null, battlePrefix: inner.battlePrefix ?? null, _pubTimer: !!inner._pubTimer } : null,
      summary: this._endedSummary ? { victory: !!this._endedSummary.victory, roundsPassed: this._endedSummary.roundsPassed ?? null } : null,
    };
  }

  // ---- persistence ----------------------------------------------------------------------------------------------
  _appendLine(obj) {
    try { fs.appendFileSync(this._labFile, JSON.stringify(obj) + '\n'); } catch { /* disk errors must not break the loop */ }
  }

  // ---- match interface ------------------------------------------------------------------------------------------
  start() {
    if (this._started) return undefined;
    this._started = true;
    const inner = this._inner;
    inner.start();
    let err = null;
    try {
      this._driveVirtual(inner, this._sched, [], 1);
      const oldVirtualNow = this._sched.t;
      const resumedAt = now();
      this._sched.resume(resumedAt);
      if (inner.deadline) inner.deadline = resumedAt + Math.max(0, inner.deadline - oldVirtualNow);
      inner.sendFn = this._opts.send;
      inner.broadcastFn = this._opts.broadcast;
      inner._lastPubAt = -Infinity;
      inner._pubTimer = null;
      const ps = inner.players.get(this._pid);
      ps._lastPriv = null;
      inner._resync(ps);
    } catch (e) {
      err = String((e && e.stack) || e).slice(0, 800);
      this._lab.auto.errors.push(`start: ${err}`);
    }
    return err || undefined;
  }

  dispose() {
    try { this._inner?.dispose(); } catch { /* ignore */ }
    try { this._sched?.dispose(); } catch { /* ignore */ }
  }
}

// The lobby calls a handful of other MATCH INTERFACE methods; delegate them to the live inner instance.
const DELEGATE = ['setLoadout', 'setSkins', 'setHost', 'requestSetupReroll', 'cancelSetupReroll', 'aiHandoverView',
  'acceptAiHandover', 'onDisconnect', 'onReconnect', 'onLeave', 'addSpectator', 'removeSpectator'];
for (const name of DELEGATE) Match.prototype[name] = function delegate(...args) { return this._inner?.[name]?.(...args); };
for (const prop of ['phase', 'round', 'ended', 'disposed', 'cs', 'vs', 'modeId', 'version', 'errorCount', 'errors',
  'simErrors', 'verifyStats', 'fields', 'players', 'order', 'seed', 'difficulty', 'roomCode', 'clientCombat',
  'lastResultMsg', 'opts', 'scheduler', 'teamLp']) {
  Object.defineProperty(Match.prototype, prop, { get() { return this._inner?.[prop]; }, configurable: true });
}

export default Match;
