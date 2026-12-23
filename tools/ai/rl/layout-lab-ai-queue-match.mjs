// tools/ai/rl/layout-lab-ai-queue-match.mjs — the layout lab's AI-WORST QUEUE match host: 「AI（新策略）最漏局面队列」.
//
// The player: "为什么不用新的策略下，AI 漏得最多的几局让我来尝试会漏多少呢？" Each queue entry (layout-worst-queue-ai.json,
// written by tools/ai/rl/ai-worst-queue.mjs) is a round of an AI game of the lab's own default strategy arm — the
// unit-score ranker re-ranking the legacy buy loop, `--arm chess` (bot-unit-score.mjs createUnitScoreBot
// { rerank:'chess', band:'band_bonus', base:'legacy' }; legacy prep/arrange/rehearsal/battle), on act3autochess@V3_1_1
// · coop1:ABYSS. The entry holds the AI's result for that round (aiLeaks / aiFight) and its board.
//
// Loading an entry — no human recordings involved: the same bot match is re-run deterministically on a virtual
// PacedScheduler (the bot seat `isBot:true`, `botStrategy` = the unit-score strategy built by lab/ai-arm.mjs, exactly
// like run-unit-score-ab.mjs runOne / ai-worst-queue.mjs). The engine plays the bot's earlier rounds by itself (prep:
// buy/level/refresh/freeze/sell/offers/arrange/rehearsal/equip; then the battle; then settle). At the queue round R the
// engine's own bot prep runs one last time, but `ps.setReady(true)` is swallowed for that round: the bot's prep is
// complete (the AI's own final board is on the board, hand/funds as it left them) and it is NOT ready. The seat is then
// flipped to a plain human seat (isBot=false), the match is live-ified (SessionRuntime.liveify: virtual clock resumed,
// send/broadcast back on the room, clientCombat=true) and m.public + m.private are resent (resync): the player sees
//   「AI 当时漏了 N 个」 · seed · round · arm
// and the AI's actual board for that round, pre-placed in the normal UI. The player changes it and presses Ready →
// the browser simulates the battle (or 「跳过战斗」 = skipNormalBattle) → the result is recorded exactly like the normal
// lab (layout-lab-match.mjs): handover / ready / result / decision / attempt / rearrange / skip rows in
// out/layout-lab/lab-ai-queue-<startedAt>.jsonl, each carrying the queue entry (id, rank, seed, round, arm, aiLeaks,
// aiFight) + the benchmark. Because the handover state is the AI's own pre-ready state, pressing Ready WITHOUT changes
// reproduces the recorded AI result (the selftest asserts it).
//   * 「接受 → 下一个最漏局面」 (labAccept): record accepted, open the next entry (fresh replay + resync; old inner disposed).
//   * 「重新摆放（同一状态）」 (labRearrange): replay the SAME entry again (fresh shadow), digest must equal the handover
//     digest, swap it in (resync). No restart. 「跳过战斗」 = labSkip (normal fields only).
// test rooms stay test rooms (inner test:true → m.public.test; journal:false) and the public view carries lab:true +
// aiLab {mode:'layout'} (the AI dock), as in the other lab hosts. No server/** changes.
//
// Match-host protocol (room.match._request(method, args) → this[method](...args)): labInfo, labAccept, labRearrange,
// labSkip (+ the usual Match methods delegated). Env: SP_LAB_QUEUE (queue json), SP_LAB_OUT (out dir).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Match as InnerMatch } from '../../../server/match/Match.js';
import { PHASE } from '../../../shared/constants.js';
import { PacedScheduler } from './lab/clock.mjs';
import { snapshotState, canonicalView, stableStringify } from './lab/digest.mjs';
import { applyModelLayout } from './layout_min/clear_replay.mjs';
import { SessionRuntime, FACADE_GETTERS, installFacade } from './lab/session.mjs';
import { skipAvailability, skipNormalBattle } from './lab/battle.mjs';
import { publicAiLab } from './lab/control.mjs';
import { summarizeResult } from './lab/result.mjs';
import { AI_ARM_DEFAULT, AI_BAND, AI_ROOM, AI_FOCUS_DEFAULT, AI_STRATEGY_DEFAULT, aiData, aiModeOf, buildAiOpponent, aiPolicyLabel, snapBoard, boardKeys, forceEmptyDiyBring } from './lab/ai-arm.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const LAB_DIR = process.env.SP_LAB_OUT || path.join(HERE, 'out', 'layout-lab');
const QUEUE_FILE = process.env.SP_LAB_QUEUE || '';
const LAYOUT_PUBLIC_AI = Object.freeze(publicAiLab('layout', ['accept', 'rearrange', 'skip']));

const now = () => Date.now();
const safeJson = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return null; } };

/** The layout label of an attempt / the handover board (same shape as layout-lab-match.mjs snapBoard: board + bonds + ...). */
function snapLabel(ps) {
  const board = snapBoard(ps);
  const active = Object.entries(ps.bonds || {}).filter(([, b]) => b && b.active);
  return {
    board, deploy: ps.deployCount, cap: ps.deployCap,
    tiers: active.reduce((s, [, b]) => s + (b.tier || 0), 0), activeBonds: active.map(([id]) => id).sort(),
    layers: ps.activatedLayers(), funds: ps.funds, level: ps.shop.level,
    hand: ps.hand.filter(Boolean).map((p) => ({ uid: p.uid, kind: p.kind, id: p.id })),
    temp: ps.temp.filter(Boolean).map((p) => ({ uid: p.uid, kind: p.kind, id: p.id })),
  };
}

export class Match {
  constructor(opts) {
    this._opts = opts;
    this._runtime = new SessionRuntime(opts);
    const seats = Array.isArray(opts.seats) ? opts.seats.filter(Boolean) : [];
    const human = seats.find((s) => !s.isBot);
    if (!human) throw new Error('layout-lab ai-queue: needs one human seat');
    this._pid = human.playerId;
    if (!QUEUE_FILE) throw new Error('layout-lab ai-queue: SP_LAB_QUEUE is not set (start with layout-lab.mjs --ai-queue)');
    const q = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    this._entries = Array.isArray(q.entries) ? q.entries.filter((e) => e && Number.isFinite(Number(e.seed)) && Number.isFinite(Number(e.round))) : [];
    if (!this._entries.length) throw new Error(`layout-lab ai-queue: no entries in ${QUEUE_FILE}`);
    this._arm = String(q.arm || AI_ARM_DEFAULT);
    // 莱塔尼亚线: the queue file says which plan focus its AI played with ('lethaniaShip' = 莱塔尼亚; absent/null = the
    // old legacy heuristic, non-莱塔尼亚). Every entry of a file carries the same focus the generator used.
    this._focus = q.focus !== undefined ? q.focus : null;
    this._strategyKind = q.strategy ?? (this._focus ? (this._focus === AI_FOCUS_DEFAULT ? AI_STRATEGY_DEFAULT : this._focus) : 'auto');
    this._queueMeta = { schema: q.schema ?? null, source: q.source ?? 'ai', arm: this._arm, focus: this._focus, strategy: this._strategyKind, policy: q.policy ?? null, band: q.band ?? AI_BAND,
      ranking: q.ranking ?? null, version: q.version ?? null, seedsRun: q.seedsRun ?? null, roundsTotal: q.roundsTotal ?? null, lethaniaStats: q.lethaniaStats ?? null };
    this._inner = null;
    this._sched = null;
    this._started = false;
    this._qi = -1;
    this._entry = null;
    this._exhausted = false;
    this._labSeq = 0;
    this._lab = {
      schema: 'sp-layout-lab/1', mode: 'ai-queue',
      attempts: [], pending: null, lastResult: null,
      handoverDigests: {}, handoverViews: {}, handoverExtras: {}, boardPreset: null, awaiting: false,
      autoDecided: null,
      revisions: [], events: [], errors: [], skips: 0,
    };
    fs.mkdirSync(LAB_DIR, { recursive: true });
    this._labFile = path.join(LAB_DIR, `lab-ai-queue-${now()}.jsonl`);
    this._appendLine({ kind: 'queue-open', ts: now(), schema: this._lab.schema, queue: { file: path.relative(ROOT, QUEUE_FILE).replace(/\\/g, '/'), ...this._queueMeta }, entries: this._entries.length, roomSeed: Number(opts.seed) >>> 0 || null });
  }

  // ---- queue entry helpers ---------------------------------------------------------------------------------------
  _queueRef(entry, index) {
    return { file: path.relative(ROOT, QUEUE_FILE).replace(/\\/g, '/'), schema: this._lab.schema, id: entry.id ?? null, rank: entry.rank ?? index + 1,
      index, position: index + 1, total: this._entries.length, seed: entry.seed, round: entry.round,
      source: 'ai', arm: entry.arm || this._arm,
      focus: entry.focus !== undefined ? entry.focus : this._focus, strategy: entry.strategy ?? this._strategyKind,
      policy: entry.policy ?? aiPolicyLabel(entry.arm || this._arm, entry.focus !== undefined ? entry.focus : this._focus),
      aiLeaks: entry.aiLeaks ?? null, aiFight: entry.aiFight ?? null, why: entry.why ?? null };
  }

  _hook(inner) {
    if (inner.__labHooked) return;
    inner.__labHooked = true;
    const self = this;
    // the AI dock's capability marks on the public view (the engine's own test fields stay as they are)
    if (typeof inner.publicView === 'function' && !inner.__labPublicPatched) {
      inner.__labPublicPatched = true;
      const basePublicView = inner.publicView;
      inner.publicView = function labPublicView(...args) {
        const v = basePublicView.apply(this, args);
        return v && typeof v === 'object' ? { ...v, lab: true, aiLab: { ...LAYOUT_PUBLIC_AI, queue: true } } : v;
      };
    }
    const origSettle = inner.settle;
    if (typeof origSettle === 'function') {
      inner.settle = function patchedSettle(...args) {
        const r = origSettle.apply(this, args);
        try { self._afterSettle(this); } catch (e) { self._lab.errors.push(`settle: ${String((e && e.stack) || e).slice(0, 500)}`); }
        return r;
      };
    }
  }

  // ---- opening one queue entry = replaying the AI match to the round's pre-ready state --------------------------

  /**
   * Re-run the AI match of `entry` (bot seat, the entry's arm via lab/ai-arm.mjs) on a virtual PacedScheduler. The
   * engine plays it like run-unit-score-ab.mjs does; at the entry's round `ps.setReady(true)` is swallowed, so the
   * bot's whole prep (buy + arrange + rehearsal + equip + temp) is done and the board is the AI's own board, not ready.
   * Then the seat becomes a human seat and the match becomes live (resync). With `rearrange` the fresh replay's digest
   * must equal the stored handover digest.
   */
  _openEntry(index, { rearrange = false } = {}) {
    const entry = this._entries[index];
    if (!entry) return { ok: false, error: 'QUEUE_END', detail: 'no more queue entries' };
    const t0 = now();
    const seed = Number(entry.seed);
    const round = Number(entry.round);
    const arm = String(entry.arm || this._arm || AI_ARM_DEFAULT);
    const focus = entry.focus !== undefined ? entry.focus : this._focus;   // 'lethaniaShip' (莱塔尼亚线) | null (legacy heuristic)
    const data = aiData();
    const { mode, modeId, difficulty } = aiModeOf(data);
    const { strategy } = buildAiOpponent(arm, { focus });
    // fixed virtual clock start: the state digest covers deadline; every replay of the entry must hash the same numbers
    const sched = new PacedScheduler({ start: 1000000, instantCombat: true });
    const self = this;
    let inner = null;
    // The room's own options first — exactly like layout-lab-match.mjs `_makeInner` (`...this._opts`): the lobby's
    // `cs` (content set hash copied into every BattleSpec), `vs`, `version` (the versioned room's registry id),
    // `requireCs` (a versioned/modded room's b.result must name the room's cs), `rules`, `data`, `log`, `now` …
    // The browser's battle runner loads its simulation from `spec.cs`: a b.start whose spec has cs=null makes the
    // page fall back to the vanilla (original-content) sim instead of the room's act3 set — the battle never finishes
    // and no b.result is ever sent (the player saw COMBAT forever; only 「跳过战斗」 produced a result). That is why
    // this one MUST spread the host options and only override what the AI shadow replay needs.
    // (`offers` the host injects is [] for the official versioned content — no plugin offers — so the replay stays
    //  identical to the generator's plain `new Match` (ai-worst-queue.mjs); the selftest checks the result equality.)
    inner = new InnerMatch({
      ...this._opts,
      mode, difficulty, modeId, seed, matchNo: 1,
      seats: [{ seat: 0, playerId: this._pid, name: 'AI-1', isBot: true, connected: true }], spectators: [], hostId: this._pid, aiPicksLast: false,
      data, log: this._opts.log ?? { info() {}, debug() {}, warn() {}, error() {} }, now: Date.now,
      scheduler: sched, clientCombat: false, verify: 'off', journal: false, test: true,
      botStrategy: strategy, botStrategySeats: {},
      send: () => true, broadcast: () => {},
      onEnd: (s) => { if (self._inner === inner) self._onEnd(s); },
    });
    this._hook(inner);
    let built = false;
    try {
      const ps = inner.players.get(this._pid);
      if (!ps) throw new Error('ai-queue replay: seat missing');
      // 自选编队 (DIY) — the human recorder replays the human's `g.diyBring { slots: [] }` (禁用自选); a bot seat would
      // instead have a self-picked 自选 roster (enterCustomCheck → _diyChoice → synthesizeBotRoster + botPickDiy) that
      // enters its diyStock and also makes the bot level up to open 自选 slots (bot.diyOpensAt). The AI-queue replay must
      // be the human's version: `_diyChoice` for this seat = [] → _applyDiyBring(ps, []) → ps.diyBring = [] → empty
      // diyStock, no synthesized roster — exactly the state of a human who sent g.diyBring { slots: [] }. The queue
      // generator (ai-worst-queue.mjs) applies the same patch before its matches, so the records stay reproducible.
      // Only the 莱塔尼亚线 (focus = lethaniaShip): the old non-莱塔尼亚 queue file was recorded with the bot's own
      // 自选 roster — gating keeps that file replayable as recorded (its entries carry no focus → heuristic line).
      if (focus === AI_FOCUS_DEFAULT) forceEmptyDiyBring(inner, this._pid);
      // Optional operator grants for synthetic heuristic-granted states. They are
      // applied at the same round nodes as the generator (T3 R6 / T4 R9 / T5 R11).
      const grantTargets = Array.isArray(entry.grants) ? entry.grants : [];
      const processedGrants = new Set();
      const grantLog = [];
      const gd = ps.gd || inner.gd;
      const existingOwned = (chessId) => {
        try { for (const q of ps.allChess?.() || []) if (gd.baseIdOf(q.id) === gd.baseIdOf(chessId)) return q; } catch { /* ignore */ }
        return null;
      };
      function applyGrants() {
        if (!grantTargets.length || inner.phase !== PHASE.PREP) return;
        for (const target of grantTargets) {
          const nodeRound = target.tier === 3 ? 6 : target.tier === 4 ? 9 : target.tier === 5 ? 11 : null;
          if (nodeRound == null || inner.round < nodeRound) continue;
          const key = `${target.tier}|${target.chessId}`;
          if (processedGrants.has(key)) continue;
          processedGrants.add(key);
          if (existingOwned(target.chessId)) { grantLog.push({ chessId: target.chessId, round: inner.round, status: 'skippedExisting' }); continue; }
          let piece = null, err = null;
          try { piece = ps.acquireChess(target.chessId, { source: 'heuristic-grant', fromPool: true, silent: false }); } catch (e) { err = String(e && e.message || e); }
          grantLog.push({ chessId: target.chessId, round: inner.round, status: piece ? 'granted' : 'failed', uid: piece?.uid ?? null, error: err });
        }
      }
      // stop the bot exactly at its own pre-Ready moment of the queued round: its prepEnd ends with ps.setReady(true)
      const origSetReady = ps.setReady.bind(ps);
      let readyCalls = 0;
      let readyArmed = true;   // only the shadow replay swallows the bot's own Ready; the player's g.ready must pass through
      ps.setReady = function patchedSetReady(v, ...rest) {
        if (readyArmed && v === true && inner.round === round) { readyCalls++; return { ok: true }; }
        return origSetReady(v, ...rest);
      };
      inner.start();
      let guard = 0;
      while (guard++ < 5e6) {
        applyGrants();
        if (readyCalls > 0) break;
        if (inner.ended || inner.disposed) break;
        if (!sched.runNext()) break;
      }
      if (!(readyCalls > 0)) throw new Error(`AI replay did not reach the pre-ready state of R${round} (now R${inner.round} ${inner.phase}, ended=${!!inner.ended})`);
      if (inner.round !== round || inner.phase !== PHASE.PREP) throw new Error(`AI replay stopped at R${inner.round} ${inner.phase}, expected R${round} PREP`);
      if (ps.ready) throw new Error(`AI replay: seat is already ready at R${round}`);
      if (!ps.alive) throw new Error(`AI replay: seat is not alive at R${round}`);
      const aiBand = ps.bandId ?? null;
      // hand the seat to the player: from now on the browser's g.move / g.ready / ... are the only actor
      readyArmed = false;
      ps.isBot = false;
      // the bot seat's PREP carried a prep time limit (a bot-only match has no lone human → soloUntimed was false).
      // Now the seat is the player's: clear it (untimed prep, so the player cannot be timed out) — also makes
      // deadline 0 in the handover snapshot and in every fresh replay (the digest covers it).
      try { inner.setDeadline(0); } catch { /* ignore */ }
      let snap = snapshotState(inner, ps);
      let boardNow = snapLabel(ps);
      // the AI's recorded board for that round must be what the replay produced
      const want = boardKeys(entry.ai?.board || []);
      const got = boardKeys(boardNow.board);
      const boardOk = JSON.stringify(want) === JSON.stringify(got);
      if (!boardOk) {
        throw new Error(`BOARD_MISMATCH seed ${seed} R${round}: replay has ${got.length} pieces, AI record ${want.length}` +
          `\n  replay: ${got.slice(0, 6).join(' ; ')}\n  record: ${want.slice(0, 6).join(' ; ')}`);
      }
      if (Array.isArray(entry.displayLayout) && entry.displayLayout.length) {
        const displayInfo = applyModelLayout(ps, entry.displayLayout);
        if (!displayInfo.ok) throw new Error(`DISPLAY_LAYOUT_FAILED seed ${seed} R${round}: ${displayInfo.verifyErrors.join('; ')}`);
        boardNow = snapLabel(ps);
        snap = snapshotState(inner, ps);
      }
      let digestOk = null;
      if (rearrange) {
        const expected = this._lab.handoverDigests[entry.id];
        if (expected != null && expected !== snap.digest) {
          const prev = this._lab.handoverViews[entry.id];
          const viewSame = prev && stableStringify(prev) === stableStringify(canonicalView(snap.view));
          let extraKeys = [];
          try { const pe = this._lab.handoverExtras[entry.id] || {}; const ce = safeJson(snap.extra) || {}; for (const k of new Set([...Object.keys(pe), ...Object.keys(ce)])) if (stableStringify(pe[k]) !== stableStringify(ce[k])) extraKeys.push(k); } catch { extraKeys = ['diff-failed']; }
          try { inner.dispose(); } catch { /* ignore */ } try { sched.dispose(); } catch { /* ignore */ }
          return { ok: false, error: 'STATE_MISMATCH', detail: viewSame ? ('extra:' + extraKeys.join(',')) : 'view', digestOk: false, expectedDigest: expected, actualDigest: snap.digest, extraKeys };
        }
        digestOk = expected == null ? null : true;
      }
      // ---- live-ify (clientCombat back on, real timers, real send/broadcast) --------------------------------------
      this._labBattleEpoch = (this._labBattleEpoch || 0) + 1;
      inner._battleSeq = (inner._battleSeq || 0) + this._labBattleEpoch * 1000;
      const liveRef = { clientCombat: true, verifyMode: 'off', botSliceMs: inner.botSliceMs, headlessSliceMs: inner.headlessSliceMs };
      const { resumedAt } = this._runtime.liveify({ inner, scheduler: sched, old: liveRef });
      inner.clientCombat = true;
      const prevInner = this._inner;
      const prevSched = this._sched;
      this._inner = inner;
      this._sched = sched;
      this._qi = index;
      this._entry = entry;
      this._lab.awaiting = true;
      this._lab.exhausted = false;
      this._lab.autoDecided = null;
      this._lab.boardPreset = { pieces: boardNow.board.length, deploy: boardNow.deploy, cap: boardNow.cap, level: boardNow.level, funds: boardNow.funds, lp: ps.lp, bandId: aiBand };
      this._lab.handoverDigests[entry.id] = snap.digest;
      this._lab.handoverViews[entry.id] = safeJson(canonicalView(snap.view));
      this._lab.handoverExtras[entry.id] = safeJson(snap.extra);
      built = true;
      if (prevInner && prevInner !== inner) { try { prevInner.dispose(); } catch { /* ignore */ } }
      if (prevSched && prevSched !== sched) { try { prevSched.dispose(); } catch { /* ignore */ } }
      try { this._runtime.resync(inner); } catch (e) { this._lab.errors.push(`resync: ${String((e && e.message) || e)}`); }
      const ms = now() - t0;
      this._lab.events.push({ kind: 'handover', entry: entry.id, ts: now(), ms, digestOk });
      this._appendLine({ kind: 'handover', ts: now(), digest: snap.digest, digestOk, ms, queue: this._queueRef(entry, index), round,
        boardPreset: this._lab.boardPreset,
        benchmark: { aiLeaks: entry.aiLeaks ?? null, aiFight: entry.aiFight ?? null, ai: entry.ai ? { lpAfter: entry.ai.lpAfter ?? null, funds: entry.ai.funds ?? null, level: entry.ai.level ?? null, owned: entry.ai.owned ?? null, deploy: entry.ai.deploy ?? null, bandId: entry.ai.bandId ?? null } : null },
        replay: { arm, focus: focus ?? null, botStrategyId: strategy.id ?? null, band: aiBand, readySwallowedAtRound: round } });
      return { ok: true, round, phase: inner.phase, digest: snap.digest, digestOk, matchedBy: digestOk === false ? null : 'digest', resumedAt, ms, entry: entry.id, position: index + 1, total: this._entries.length };
    } catch (e) {
      if (!built) { try { inner.dispose(); } catch { /* ignore */ } try { sched.dispose(); } catch { /* ignore */ } }
      const err = String((e && e.message) || e);
      const where = String((e && e.stack) || e).slice(0, 1400);
      this._lab.errors.push(`open ${entry.id ?? index}: ${err.slice(0, 600)} @ ${where}`);
      return { ok: false, error: /^BOARD_MISMATCH/.test(err) ? 'BOARD_MISMATCH' : 'REPLAY_FAILED', detail: err.slice(0, 800), stack: where };
    }
  }

  // ---- settle capture --------------------------------------------------------------------------------------------
  _afterSettle(inner) {
    if (inner !== this._inner) return;
    const ps = inner.players.get(this._pid);
    if (!ps) return;
    if (inner.test === true && inner.testTimers === false) {
      try {
        const r = inner.applyTestCommand(ps, { t: 'g.test', cmd: 'timers', args: { on: true } });
        this._appendLine({ kind: 'test-timers-on', round: inner.round, ts: now(), ok: !!(r && r.ok) });
      } catch (e) { this._lab.errors.push(`timers: ${String((e && e.message) || e)}`); }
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
      this._appendLine({ kind: 'result', attempt: a.id, sampleId: a.sampleId, round: inner.round, ts: now(), result, queue: a.queue });
    }
    // 阵亡 / 对局结束：ready 的盘 + 结果 立即定案（attempt + decision 落盘，accepted=false, reason='defeat'）。玩家在结算屏
    // 仍可以点「重新摆放（同一状态）」（重放同一条，digest 校验）或「接受 → 下一个最漏局面」（labAccept 在已自动定案后也能推进）。
    if (a && a.result) {
      if (!ps.alive) this._autoFinalize('defeat');
      else if (inner.ended) this._autoFinalize(this._endedSummary && this._endedSummary.victory ? 'victory' : 'ended');
    }
  }

  _onEnd(summary) {
    this._endedSummary = summary;
    try {
      const inner = this._inner;
      const ps = inner ? inner.players.get(this._pid) : null;
      this._autoFinalize(summary && summary.victory ? 'victory' : (ps && !ps.alive ? 'defeat' : 'ended'));
    } catch { /* ignore */ }
  }

  // ---- browser intents -------------------------------------------------------------------------------------------
  handle(playerId, msg) {
    const inner = this._inner;
    if (!inner) return { error: 'WRONG_PHASE', detail: 'no match' };
    const isG = !!msg && typeof msg.t === 'string' && msg.t.startsWith('g.');
    if (!isG) return inner.handle(playerId, msg);
    const entry = this._entry;
    const at = { round: inner.round, phase: inner.phase };
    const queuedRound = !!entry && at.round === entry.round;
    let snap = null;
    if (msg.t === 'g.ready' && msg.ready === true && at.phase === PHASE.PREP && queuedRound && this._lab.awaiting && !this._lab.pending) {
      try { snap = snapLabel(inner.players.get(this._pid)); } catch { snap = null; }
    }
    const res = inner.handle(playerId, msg);
    if (res && res.ok) {
      if (msg.t === 'g.ready' && msg.ready === true && snap) {
        const a = {
          id: ++this._labSeq, sampleId: `${entry.seed}:R${entry.round}`, seed: entry.seed, round: entry.round,
          arm: `ai:${entry.arm || this._arm}`, ts: now(), layout: snap, result: null, accepted: null,
          queue: this._queueRef(entry, this._qi),
        };
        this._lab.attempts.push(a);
        this._lab.pending = a;
        this._lab.awaiting = false;
        this._appendLine({ kind: 'ready', attempt: a.id, sampleId: a.sampleId, round: at.round, ts: now(), layout: snap, queue: a.queue });
      } else if (msg.t === 'g.ready' && msg.ready === false) {
        const a = this._lab.pending;
        if (a && a.round === at.round && !a.result) { this._decide('discard', 'unready'); this._lab.awaiting = true; }
      }
    }
    return res;
  }

  // ---- decisions -------------------------------------------------------------------------------------------------
  _decide(kind, source = 'button', extra = {}) {
    const a = this._lab.pending;
    if (!a) return { ok: false, error: 'NO_PENDING', detail: 'no pending attempt' };
    a.accepted = kind === 'accept';
    a.decidedBy = source;
    a.decidedAt = now();
    a.decision = kind;
    if (extra.reason || kind === 'defeat') a.reason = extra.reason || 'defeat';
    if (kind === 'discard') a.discarded = true;
    this._lab.pending = null;
    this._appendLine({ kind: 'decision', attempt: a.id, sampleId: a.sampleId, round: a.round, ts: now(), accepted: a.accepted, by: source, decision: kind, reason: a.reason ?? null, result: a.result, queue: a.queue });
    this._appendLine({ kind: 'attempt', ...a });
    return { ok: true, accepted: a.accepted, attempt: a.id, round: a.round, decision: kind };
  }

  /**
   * 阵亡 / 对局结束：把还在 pending 的这次摆放自动定案——attempt（ready 的 layout + result + accepted:false + reason:'defeat'）
   * 与 decision 立即落盘（旧代码只写 result 行，之后界面离开游戏屏、dock 点不到 → 没有 decision/attempt）。定案后
   * `_lab.autoDecided` 记住这一条：labInfo.pending 仍把它作为「已定案的结果」给 dock（显示数值 + 两个按钮），labRearrange
   * 重放同一条、labAccept 继续下一条。幂等（pending 已清就什么都不做）。
   */
  _autoFinalize(reason) {
    const a = this._lab.pending;
    if (!a) return null;
    if (!a.result) {
      try {
        const inner = this._inner;
        const p = inner && inner.players.get(this._pid);
        const r = summarizeResult(inner && inner.lastResults.get(p && p.playerId));
        if (r) {
          a.result = r; a.resultRound = a.round; a.accepted = null;
          this._appendLine({ kind: 'result', attempt: a.id, sampleId: a.sampleId, round: a.round, ts: now(), result: r, queue: a.queue });
        }
      } catch { /* ignore */ }
    }
    const r = this._decide('defeat', 'auto', { reason: reason || 'defeat' });
    if (r.ok) {
      this._lab.autoDecided = { qi: this._qi, entryId: this._entry?.id ?? null, attemptId: a.id, round: a.round, sampleId: a.sampleId,
        reason: a.reason || reason || 'defeat', result: a.result || null, layout: a.layout || null, queue: a.queue || null, ts: now() };
    }
    return r;
  }

  /** 「接受 → 下一个最漏局面」: record accepted, then replay + open the next AI entry. */
  labAccept() {
    const pending = this._lab.pending;
    let r;
    if (pending) r = this._decide('accept', 'button');
    else if (this._lab.autoDecided && this._lab.autoDecided.qi === this._qi && !this._exhausted) {
      // the attempt of this entry was already finalized by the queue host (defeat / match end, accepted=false): the
      // player pressed 「接受 → 下一个最漏局面」 on the result screen — move on to the next entry.
      const ad = this._lab.autoDecided;
      r = { ok: true, accepted: false, attempt: ad.attemptId, round: ad.round, alreadyDecided: ad.reason || 'defeat' };
    } else {
      return { ok: false, error: 'NO_PENDING', detail: 'no pending attempt', info: this.labInfo() };
    }
    const next = this._qi + 1;
    if (next >= this._entries.length) {
      this._exhausted = true;
      this._lab.exhausted = true;
      this._appendLine({ kind: 'queue-end', ts: now(), attempts: this._lab.attempts.length });
      return { ...r, advanced: false, exhausted: true, info: this.labInfo() };
    }
    let adv;
    try { adv = this._openEntry(next); }
    catch (e) { adv = { ok: false, error: 'NEXT_FAILED', detail: String((e && e.message) || e).slice(0, 600) }; }
    this._appendLine({ kind: 'next', ts: now(), to: next, ok: !!adv.ok, error: adv.error ?? null, detail: adv.detail ?? null, ms: adv.ms ?? null });
    return { ...r, advanced: !!adv.ok, next: adv.ok ? { index: next, id: adv.entry, round: adv.round, seed: this._entry?.seed ?? null } : null, error: adv.ok ? undefined : adv.error, detail: adv.detail, info: this.labInfo() };
  }

  /** 「重新摆放（同一状态）」: replay the CURRENT AI entry again (fresh shadow match), digest-check, swap in. */
  labRearrange(_roundArg) {
    if (this._exhausted || this._qi < 0) return { ok: false, error: 'QUEUE_END', detail: 'no active queue entry', info: this.labInfo() };
    const pending = this._lab.pending;
    if (pending) this._decide('rearrange', 'button');
    this._lab.autoDecided = null;
    const t0 = now();
    let out;
    try { out = this._openEntry(this._qi, { rearrange: true }); }
    catch (e) { out = { ok: false, error: 'REPLAY_FAILED', detail: String((e && e.stack) || e).slice(0, 800) }; }
    const entry = this._entry;
    if (out.ok) this._lab.awaiting = true;
    this._lab.revisions.push({ entry: entry?.id ?? null, at: now(), ok: !!out.ok, ms: now() - t0, digestOk: out.digestOk ?? null });
    this._appendLine({ kind: 'rearrange', ts: now(), round: entry?.round ?? null, entry: entry?.id ?? null, ok: !!out.ok, ms: now() - t0, digestOk: out.digestOk ?? null, error: out.error ?? null, detail: out.detail ?? null, queue: entry ? this._queueRef(entry, this._qi) : null });
    return { ...out, ms: now() - t0, info: this.labInfo() };
  }

  labSkip() {
    const inner = this._inner;
    const pid = this._pid;
    const out = skipNormalBattle(inner, pid, { onError: (e) => this._lab.errors.push(`skip: ${String((e && e.message) || e)}`) });
    if (out.ok) {
      this._lab.skips = (this._lab.skips || 0) + 1;
      this._appendLine({ kind: 'skip', round: inner.round, ts: now(), ok: true, skipped: out.skipped, ms: out.ms, fields: out.fields, queue: this._entry ? this._queueRef(this._entry, this._qi) : null });
    }
    return { ...out, info: this.labInfo() };
  }

  // ---- status ---------------------------------------------------------------------------------------------------
  labInfo() {
    const inner = this._inner;
    const ps = inner ? inner.players.get(this._pid) : null;
    const entry = this._entry;
    const queue = entry ? { ...this._queueRef(entry, this._qi), exhausted: !!this._exhausted, boardPreset: this._lab.boardPreset }
      : { ...(this._queueMeta || {}), exhausted: !!this._exhausted, total: this._entries.length, position: 0 };
    const awaiting = !!inner && !!entry && inner === this._inner && !this._exhausted && this._lab.awaiting === true && inner.phase === PHASE.PREP && inner.round === entry.round && !inner.ended && !ps?.ready && !this._lab.pending;
    const p = this._lab.pending;
    // an attempt the queue host finalized by itself (阵亡 / 对局结束 → decision 'defeat'): still reported as the pending
    // result so the dock can show the numbers + 「重新摆放」/「接受 → 下一个」 on the result screen (see _autoFinalize)
    const ad = !p && !this._exhausted && this._lab.autoDecided && this._lab.autoDecided.qi === this._qi ? this._lab.autoDecided : null;
    const pendingView = p ? { id: p.id, sampleId: p.sampleId, round: p.round, hasResult: !!p.result, result: p.result || null, layout: p.layout, queue: p.queue }
      : ad ? { id: ad.attemptId, sampleId: ad.sampleId, round: ad.round, hasResult: !!ad.result, result: ad.result || null, layout: ad.layout, queue: ad.queue, decided: 'defeat', auto: true, accepted: false, reason: ad.reason || 'defeat' } : null;
    return {
      ok: true, schema: this._lab.schema, mode: 'ai-queue', seed: entry ? entry.seed : 0, arm: entry ? (entry.arm || this._arm) : this._arm,
      focus: entry ? (entry.focus !== undefined ? entry.focus : this._focus) : this._focus, strategy: this._strategyKind,
      policy: entry?.policy ?? this._queueMeta?.policy ?? null, band: ps?.bandId ?? null,
      round: inner ? inner.round : (entry ? entry.round : 0), phase: inner ? inner.phase : null,
      ended: !!this._exhausted, matchEnded: inner ? !!inner.ended : false,
      ready: !!ps?.ready, alive: !!ps?.alive, lp: ps ? ps.lp : null, funds: ps ? ps.funds : null,
      level: ps ? ps.shop.level : null, owned: ps ? ps.allChess().length : null,
      upgradePrice: ps ? ps.shop.upgradePrice : null, deployCap: ps ? ps.deployCap : null,
      board: ps ? ps.deployCount : null, hand: ps ? ps.hand.filter(Boolean).length : null,
      awaiting, economyRound: null,
      pending: pendingView,
      autoDecided: ad ? { attempt: ad.attemptId, reason: ad.reason || 'defeat' } : null,
      lastResult: this._lab.lastResult, attempts: this._lab.attempts.length,
      handoverRound: entry ? entry.round : null, historyCount: 0,
      auto: { infoReady: 0, band: 0, diy: 0, card: 0, economy: 0, errors: this._lab.errors || [] },
      outFile: this._labFile, test: inner ? { on: inner.test === true, timers: inner.testTimers !== false, actions: inner.testActions | 0, journal: false } : null,
      skip: skipAvailability(inner, this._pid, this._lab.skips || 0),
      queue,
      diag: inner ? { errorCount: inner.errorCount ?? 0, errors: (inner.errors || []).slice(-3).map((e) => String((e && e.label) || (e && e.message) || e).slice(0, 200)),
        simErrors: inner.simErrors ?? 0, fields: Array.isArray(inner.fields) ? inner.fields.length : null,
        battleSeq: inner._battleSeq ?? null, battlePrefix: inner.battlePrefix ?? null, _pubTimer: !!inner._pubTimer,
        // the room's content identity the inner match actually runs with, next to the host options it was built from
        // (the browser's battle runner needs spec.cs = the room's content set; a missing cs broke the AI queue's battles)
        cs: inner.cs ?? null, vs: inner.vs ?? null, version: inner.version ?? null, requireCs: inner.requireCs === true,
        rules: inner.rules ? Object.keys(inner.rules).length : 0, offers: Array.isArray(inner.offers) ? inner.offers.length : 0,
        // 自选编队 (DIY): the AI-queue replay brings the human's empty list (g.diyBring { slots: [] }) — no self-picked roster
        diy: ps ? { bring: ps.diyBring == null ? null : (Array.isArray(ps.diyBring) ? ps.diyBring.length : ps.diyBring),
          roster: Object.keys(ps.diy || {}).length, stock: ps.diyStock && ps.diyStock.entries ? ps.diyStock.entries.size : 0,
          banned: Array.isArray(ps.diyBanned) ? ps.diyBanned.length : 0 } : null,
        opts: { cs: this._opts.cs ?? null, vs: this._opts.vs ?? null, version: this._opts.version ?? null,
          requireCs: this._opts.requireCs === true, rules: this._opts.rules ? Object.keys(this._opts.rules).length : 0,
          offers: Array.isArray(this._opts.offers) ? this._opts.offers.length : 0, roomCode: this._opts.roomCode ?? null } } : null,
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
    let err = null;
    try {
      const out = this._openEntry(0);
      if (!out.ok) err = `${out.error || 'OPEN_FAILED'}: ${out.detail || ''}`.slice(0, 800);
    } catch (e) {
      err = String((e && e.stack) || e).slice(0, 800);
    }
    if (err) { this._lab.errors.push(`start: ${err}`); this._appendLine({ kind: 'error', ts: now(), where: 'start', detail: err }); }
    return err || undefined;
  }

  dispose() {
    try { this._inner?.dispose(); } catch { /* ignore */ }
    try { this._sched?.dispose(); } catch { /* ignore */ }
  }
}

installFacade(Match, { getters: [...FACADE_GETTERS, 'teamLp'] });

export default Match;
