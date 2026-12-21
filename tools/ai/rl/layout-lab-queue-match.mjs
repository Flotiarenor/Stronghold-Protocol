// tools/ai/rl/layout-lab-queue-match.mjs — the layout lab's QUEUE match host: 「最漏局面队列」 mode.
//
// The player asked: "直接选出来漏怪最多的那些局面，让他来亲手改". Each queue entry is one state of the recorded human
// games from human-vs-legacy-layout (out/human-vs-legacy-layout/result-8x12.json): { seed, round, leaks:{legacy,human} }.
// For the current entry this host replays the recorded human intents of that game up to (and excluding) that round's
// g.ready — exactly what tools/ai/rl/human-vs-legacy-layout.mjs does — so the real Match is in the state the human
// pressed Ready on: the human's shops/moves/equips/level-ups are already applied and the board carries the human's
// final arrangement for that round. Then it becomes the live match (SessionRuntime.liveify: virtual clock resumed,
// send/broadcast wired to the room) and m.public + m.private are resent (resync) to the browser: the player sees the
// human's board and changes it in the normal UI. Ready → battle (browser sim, or 「跳过战斗」 = skipNormalBattle) →
// the result is recorded exactly like the bot-economy lab (layout-lab-match.mjs): handover / ready / result /
// decision / attempt / rearrange / skip rows in out/layout-lab/lab-queue-<startedAt>.jsonl, attempts carry the queue
// entry (id, rank, seed, round, leaks {legacy,human}, source) + the benchmark the entry was chosen by.
//   * 「接受 → 下一个最漏局面」 (labAccept): record the attempt as accepted, then open the next queue entry (a fresh
//     replay + resync — the old inner match is disposed; nothing is restarted, no browser reload). After the last
//     entry the queue is exhausted (labInfo.queue.exhausted / ended:true).
//   * 「重新摆放（同一状态）」 (labRearrange): replay the SAME entry again from the recording (a fresh shadow instance),
//     its snapshot digest must equal the handover digest, then it replaces the live one (resync). No restart.
//   * 「跳过战斗」 (labSkip): same as the normal lab (lab/battle.mjs skipNormalBattle).
// There is NO bot economy here and NO auto-answering: the recorded human intents are the history of rounds before the
// entry; from the handover on, the browser's player is the only actor. test rooms stay test rooms (opts.test === true:
// m.public.test / the built-in 测试 dock keep working) and the public view is tagged lab:true + aiLab (the AI dock).
//
// Match-host protocol (room.match._request(method, args) → this[method](...args)), same method names as
// layout-lab-match.mjs: labInfo, labAccept, labRearrange, labSkip (+ the usual Match methods, delegated).
// Env: SP_LAB_QUEUE (queue json), SP_LAB_OUT (out dir), SP_LAB_REC_DIR (recordings, default out/browser-recorder).

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Match as InnerMatch } from '../../../server/match/Match.js';
import { PHASE } from '../../../shared/constants.js';
import { PacedScheduler } from './lab/clock.mjs';
import { snapshotState, canonicalView, stableStringify } from './lab/digest.mjs';
import { SessionRuntime, FACADE_GETTERS, installFacade } from './lab/session.mjs';
import { skipAvailability, skipNormalBattle } from './lab/battle.mjs';
import { publicAiLab } from './lab/control.mjs';
import { summarizeResult } from './lab/result.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const LAB_DIR = process.env.SP_LAB_OUT || path.join(HERE, 'out', 'layout-lab');
const QUEUE_FILE = process.env.SP_LAB_QUEUE || '';
const REC_DIR = process.env.SP_LAB_REC_DIR || path.join(HERE, 'out', 'browser-recorder');
const LAYOUT_PUBLIC_AI = Object.freeze(publicAiLab('layout', ['accept', 'rearrange', 'skip']));
// recorded intents that are not replayed (same list as human-vs-legacy-layout.mjs + the test-dock commands)
const SKIP_TYPES = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause', 'g.autoplay', 'g.test']);

const now = () => Date.now();
const safeJson = (v) => { try { return JSON.parse(JSON.stringify(v)); } catch { return null; } };

/** Board pieces (chess + token) with position / dir / items — the layout label (same shape as layout-lab-match.mjs). */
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
  const active = Object.entries(ps.bonds || {}).filter(([, b]) => b && b.active);
  return {
    board, deploy: ps.deployCount, cap: ps.deployCap,
    tiers: active.reduce((s, [, b]) => s + (b.tier || 0), 0), activeBonds: active.map(([id]) => id).sort(),
    layers: ps.activatedLayers(), funds: ps.funds, level: ps.shop.level,
    hand: ps.hand.filter(Boolean).map((p) => ({ uid: p.uid, kind: p.kind, id: p.id })),
    temp: ps.temp.filter(Boolean).map((p) => ({ uid: p.uid, kind: p.kind, id: p.id })),
  };
}

/** `${uid}|kind|id@row,col:dir:items` for comparing a replayed board with the benchmark's human board. */
function boardKeys(board) {
  return (board || []).map((p) => `${p.uid}|${p.kind}|${p.id}|${p.row}|${p.col}|${p.dir}|${(p.items || []).map((x) => x.id ?? x).join('+')}`).sort();
}

/** Read a recorded seed: the usable attempt's retained path rows (same choice as human-vs-legacy-layout.mjs). */
function readRecord(seed) {
  const dir = path.join(REC_DIR, `seed-${seed}`);
  const attemptsDir = path.join(dir, 'attempts');
  if (!fs.existsSync(attemptsDir)) throw new Error(`seed ${seed}: no attempts directory at ${attemptsDir}`);
  const manifestFiles = fs.readdirSync(attemptsDir).filter((f) => /^attempt-\d+\.manifest\.json$/.test(f)).sort();
  const loaded = manifestFiles.map((mf) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(attemptsDir, mf), 'utf8'));
    const jf = path.join(attemptsDir, mf.replace(/\.manifest\.json$/, '.jsonl'));
    const rows = fs.existsSync(jf) && fs.statSync(jf).size > 0
      ? fs.readFileSync(jf, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const pathRows = rows.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((a, b) => a.step - b.step);
    const attemptNo = Number(manifest.attempt) || Number((/attempt-(\d+)\./.exec(mf) || [])[1]) || 0;
    return { manifest, pathRows, attemptNo, discarded: manifest.discarded === true, status: manifest.status ?? null, manifestFile: mf };
  }).sort((a, b) => a.attemptNo - b.attemptNo);
  let picked = [...loaded].reverse().find((c) => !c.discarded && c.status === 'ended' && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded);
  if (!picked) throw new Error(`seed ${seed}: no usable attempt`);
  for (let i = 0; i < picked.pathRows.length; i++) if (picked.pathRows[i].step !== i) throw new Error(`seed ${seed}: retained path step gap at ${i}`);
  return { manifest: picked.manifest, pathRows: picked.pathRows, attemptNo: picked.attemptNo, manifestFile: picked.manifestFile };
}

/** The recorded seat (loadout / ops / skins of the human player), with OUR playerId (the browser's seat in this room). */
function recordSeat(seed, rec, pid) {
  const { manifest, pathRows } = rec;
  const initState = pathRows[0]?.state || {};
  const recName = manifest.outcome?.players?.[0]?.name;
  const seat0 = { seat: 0, playerId: pid, name: typeof recName === 'string' && recName ? recName : 'player', isBot: false, connected: true };
  if (initState.loadout && typeof initState.loadout === 'object' && Object.keys(initState.loadout).length) seat0.loadout = initState.loadout;
  if (initState.ops && typeof initState.ops === 'object' && Object.keys(initState.ops).length) seat0.ops = initState.ops;
  const skins = {};
  for (const row of pathRows) {
    const st = row.state;
    if (!st || typeof st !== 'object') continue;
    for (const zone of ['board', 'hand', 'temp']) for (const piece of st[zone] || []) {
      if (!piece || typeof piece.skin !== 'string' || !piece.skin) continue;
      const r = DATA_CHESS?.[piece.id];
      if (r && typeof r.charId === 'string' && r.charId) skins[r.charId] = piece.skin;
    }
  }
  if (Object.keys(skins).length) seat0.skins = skins;
  return seat0;
}
const DATA_CHESS = (() => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, 'data', 'versions', 'act3autochess-v3_1_1', 'chess.json'), 'utf8')); } catch { return null; } })();

export class Match {
  constructor(opts) {
    this._opts = opts;
    this._runtime = new SessionRuntime(opts);
    const seats = Array.isArray(opts.seats) ? opts.seats.filter(Boolean) : [];
    const human = seats.find((s) => !s.isBot);
    if (!human) throw new Error('layout-lab queue: needs one human seat');
    this._pid = human.playerId;
    if (!QUEUE_FILE) throw new Error('layout-lab queue: SP_LAB_QUEUE is not set (start with layout-lab.mjs --queue <file>)');
    const q = JSON.parse(fs.readFileSync(QUEUE_FILE, 'utf8'));
    this._entries = Array.isArray(q.entries) ? q.entries.filter((e) => e && Number.isFinite(Number(e.seed)) && Number.isFinite(Number(e.round))) : [];
    if (!this._entries.length) throw new Error(`layout-lab queue: no entries in ${QUEUE_FILE}`);
    this._queueMeta = { schema: q.schema ?? null, ranking: q.ranking ?? null, totalStates: q.totalStates ?? null, selected: q.selected ?? q.entries.length };
    this._inner = null;
    this._sched = null;
    this._started = false;
    this._qi = -1;
    this._entry = null;
    this._exhausted = false;
    this._records = new Map();
    this._labSeq = 0;
    this._lab = {
      schema: 'sp-layout-lab/1', mode: 'queue',
      attempts: [], pending: null, lastResult: null,
      handoverDigests: {}, handoverViews: {}, boardPreset: null, awaiting: false,
      revisions: [], events: [], errors: [], skips: 0,
    };
    fs.mkdirSync(LAB_DIR, { recursive: true });
    this._labFile = path.join(LAB_DIR, `lab-queue-${now()}.jsonl`);
    this._labFileId = path.basename(this._labFile);
    this._appendLine({ kind: 'queue-open', ts: now(), schema: this._lab.schema, queue: { file: path.relative(ROOT, QUEUE_FILE).replace(/\\/g, '/'), ...this._queueMeta }, entries: this._entries.length, roomSeed: Number(opts.seed) >>> 0 || null });
  }

  // ---- queue entry helpers ---------------------------------------------------------------------------------------
  _record(seed) {
    const key = String(seed);
    if (!this._records.has(key)) this._records.set(key, readRecord(seed));
    return this._records.get(key);
  }

  _queueRef(entry, index) {
    return { file: path.relative(ROOT, QUEUE_FILE).replace(/\\/g, '/'), schema: this._lab.schema, id: entry.id ?? null, rank: entry.rank ?? index + 1,
      index, position: index + 1, total: this._entries.length, seed: entry.seed, round: entry.round,
      leaks: entry.leaks ?? null, why: entry.why ?? null, source: entry.source ?? null };
  }

  /** Manifest-derived options for the replay + live inner match, on top of the host's opts (data / log / offers ...). */
  _baseFor(entry, rec) {
    const m = rec.manifest;
    const pid = this._pid;
    return {
      ...this._opts,
      roomCode: m.roomCode ?? this._opts.roomCode ?? 'LABQ',
      mode: 'coop', difficulty: m.difficulty ?? 'ABYSS', modeId: m.modeId ?? 'mode_multi_abyss',
      aiPicksLast: false, seats: [recordSeat(Number(entry.seed), rec, pid)], spectators: [], hostId: pid,
      seed: Number(entry.seed), matchNo: Number(m.matchNo ?? this._opts.matchNo ?? 1) >>> 0,
      requireCs: false, test: true, journal: false, verify: 'off',
    };
  }

  _hook(inner) {
    if (inner.__labHooked) return;
    inner.__labHooked = true;
    const self = this;
    // mark the match as a layout-lab session for the client dock (m.public.lab / m.public.aiLab); the engine's own
    // test-mode fields (test / testTimers / testLog ...) are untouched
    if (typeof inner.publicView === 'function' && !inner.__labPublicPatched) {
      inner.__labPublicPatched = true;
      const basePublicView = inner.publicView;
      inner.publicView = function labPublicView(...args) {
        const v = basePublicView.apply(this, args);
        return v && typeof v === 'object' ? { ...v, lab: true, aiLab: LAYOUT_PUBLIC_AI } : v;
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

  // ---- opening one queue entry (pure virtual replay, then live) ---------------------------------------------------

  /**
   * Replay `entry` from the recording: feed the recorded intents of the rounds before `entry.round` and of that round
   * up to (excluding) the round's g.ready. The result is the state the human pressed Ready on. When `rearrange` is
   * true the digest must equal the stored handover digest. On success the shadow match becomes live (resync).
   */
  _openEntry(index, { rearrange = false } = {}) {
    const entry = this._entries[index];
    if (!entry) return { ok: false, error: 'QUEUE_END', detail: 'no more queue entries' };
    const t0 = now();
    const seed = Number(entry.seed);
    const round = Number(entry.round);
    const rec = this._record(seed);
    const readyRow = rec.pathRows.find((r) => r.t === 'g.ready' && r.round === round);
    if (!readyRow) throw new Error(`seed ${seed} R${round}: no g.ready intent in the recording`);
    const prefix = rec.pathRows.filter((r) => r.round < round || (r.round === round && r.step < readyRow.step));
    const sched = new PacedScheduler({ start: Number(rec.manifest.startedAt) || now(), instantCombat: true });
    const self = this;
    let inner = null;
    inner = new InnerMatch({
      ...this._baseFor(entry, rec),
      scheduler: sched,
      clientCombat: false,        // the shadow replay: battles are simulated by the server (virtual clock, instant)
      verify: 'off',
      journal: false,
      send: () => true,
      broadcast: () => {},
      onEnd: (s) => { if (self._inner === inner) self._onEnd(s); },
    });
    this._hook(inner);
    let built = false;
    try {
      inner.start();
      const ps = inner.players.get(this._pid);
      if (!ps) throw new Error('queue replay: seat missing in the shadow match');
      let fed = 0;
      let guard = 0;
      for (const row of prefix) {
        while (!(inner.round === row.round && inner.phase === row.phase)) {
          if (inner.ended || inner.disposed) throw new Error(`replay ended before ${row.t} @R${row.round} ${row.phase} (now R${inner.round} ${inner.phase})`);
          if (!sched.runNext()) throw new Error(`replay stalled before ${row.t} @R${row.round} ${row.phase} (now R${inner.round} ${inner.phase})`);
          if (++guard > 5e6) throw new Error('replay step limit exceeded');
        }
        if (SKIP_TYPES.has(row.t)) continue;
        const res = inner._handle(ps, row.msg);
        if (res && typeof res === 'object' && res.error) throw new Error(`rejected ${row.t} @R${row.round} ${row.phase}: ${res.error}`);
        fed++;
      }
      // settle the virtual clock to the handover boundary if the last intent was not exactly at (round, PREP)
      while (!(inner.round === round && inner.phase === PHASE.PREP)) {
        if (inner.ended || inner.disposed) throw new Error(`replay ended before the handover: R${inner.round} ${inner.phase}`);
        if (!sched.runNext()) throw new Error(`replay stalled before the handover: R${inner.round} ${inner.phase}`);
        if (++guard > 5e6) throw new Error('replay step limit exceeded');
      }
      if (ps.ready) throw new Error(`replay reached R${round} PREP but the seat is already ready`);
      const snap = snapshotState(inner, ps);
      const boardNow = snapBoard(ps);
      // the human's recorded board (the benchmark's `human.board`) must be what the replay produced
      const want = boardKeys(entry.benchmark?.human?.board || []);
      const got = boardKeys(boardNow.board);
      const boardOk = JSON.stringify(want) === JSON.stringify(got);
      if (!boardOk) {
        throw new Error(`BOARD_MISMATCH seed ${seed} R${round}: replay has ${got.length} pieces, benchmark human board ${want.length}` +
          `\n  replay : ${got.slice(0, 6).join(' ; ')}\n  benchmark: ${want.slice(0, 6).join(' ; ')}`);
      }
      let digestOk = null;
      if (rearrange) {
        const expected = this._lab.handoverDigests[entry.id];
        if (expected != null && expected !== snap.digest) {
          const prev = this._lab.handoverViews[entry.id];
          const viewSame = prev && stableStringify(prev) === stableStringify(canonicalView(snap.view));
          try { inner.dispose(); } catch { /* ignore */ } try { sched.dispose(); } catch { /* ignore */ }
          return { ok: false, error: 'STATE_MISMATCH', detail: viewSame ? 'extra' : 'view', digestOk: false, expectedDigest: expected, actualDigest: snap.digest };
        }
        digestOk = expected == null ? null : true;
      }
      // ---- live-ify --------------------------------------------------------------------------------------------
      // A fresh replay re-creates the earlier battles server-side; bump the battle sequence so the battle of this
      // round gets a battleId the browser has not already finished (see layout-lab-match.mjs _rebuildTo).
      this._labBattleEpoch = (this._labBattleEpoch || 0) + 1;
      inner._battleSeq = (inner._battleSeq || 0) + this._labBattleEpoch * 1000;
      const liveRef = { clientCombat: true, verifyMode: 'off', botSliceMs: inner.botSliceMs, headlessSliceMs: inner.headlessSliceMs };
      const { resumedAt } = this._runtime.liveify({ inner, scheduler: sched, old: liveRef });
      const prevInner = this._inner;
      const prevSched = this._sched;
      this._inner = inner;
      this._sched = sched;
      this._qi = index;
      this._entry = entry;
      this._lab.awaiting = true;
      this._lab.exhausted = false;
      this._lab.boardPreset = { pieces: boardNow.board.length, deploy: boardNow.deploy, cap: boardNow.cap, level: boardNow.level, funds: boardNow.funds, digests: undefined };
      this._lab.handoverDigests[entry.id] = snap.digest;
      this._lab.handoverViews[entry.id] = safeJson(canonicalView(snap.view));
      built = true;
      if (prevInner && prevInner !== inner) { try { prevInner.dispose(); } catch { /* ignore */ } }
      if (prevSched && prevSched !== sched) { try { prevSched.dispose(); } catch { /* ignore */ } }
      try { this._runtime.resync(inner); } catch (e) { this._lab.errors.push(`resync: ${String((e && e.message) || e)}`); }
      const ms = now() - t0;
      this._lab.events.push({ kind: 'handover', entry: entry.id, ts: now(), ms, digestOk });
      this._appendLine({ kind: 'handover', ts: now(), digest: snap.digest, digestOk, ms, queue: this._queueRef(entry, index), round,
        boardPreset: { pieces: boardNow.board.length, deploy: boardNow.deploy, cap: boardNow.cap, level: boardNow.level, funds: boardNow.funds },
        benchmark: { legacyLeaks: entry.leaks?.legacy ?? null, humanLeaks: entry.leaks?.human ?? null, humanFight: entry.benchmark?.humanFight ?? null, legacyFight: entry.benchmark?.legacyFight ?? null },
        replayed: { intents: fed, prefix: prefix.length } });
      return { ok: true, round, phase: inner.phase, digest: snap.digest, digestOk, matchedBy: digestOk === false ? null : 'digest', resumedAt, ms, entry: entry.id, position: index + 1, total: this._entries.length };
    } catch (e) {
      if (!built) { try { inner.dispose(); } catch { /* ignore */ } try { sched.dispose(); } catch { /* ignore */ } }
      const err = String((e && e.message) || e);
      this._lab.errors.push(`open ${entry.id ?? index}: ${err.slice(0, 600)}`);
      return { ok: false, error: /^BOARD_MISMATCH/.test(err) ? 'BOARD_MISMATCH' : 'REPLAY_FAILED', detail: err.slice(0, 800) };
    }
  }

  // ---- settle capture --------------------------------------------------------------------------------------------
  _afterSettle(inner) {
    if (inner !== this._inner) return;
    const ps = inner.players.get(this._pid);
    if (!ps) return;
    // test mode: the test dock's 「关闭计时」 holds the SETTLE deadline → turn timers back on through g.test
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
    const entry = this._entry;
    const at = { round: inner.round, phase: inner.phase };
    const queuedRound = !!entry && at.round === entry.round;
    let snap = null;
    if (msg.t === 'g.ready' && msg.ready === true && at.phase === PHASE.PREP && queuedRound && this._lab.awaiting && !this._lab.pending) {
      try { snap = snapBoard(inner.players.get(this._pid)); } catch { snap = null; }
    }
    const res = inner.handle(playerId, msg);
    if (res && res.ok) {
      if (msg.t === 'g.ready' && msg.ready === true && snap) {
        const a = {
          id: ++this._labSeq, sampleId: `${entry.seed}:R${entry.round}`, seed: entry.seed, round: entry.round,
          arm: 'queue', ts: now(), layout: snap, result: null, accepted: null,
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
  _decide(kind, source = 'button') {
    const a = this._lab.pending;
    if (!a) return { ok: false, error: 'NO_PENDING', detail: 'no pending attempt' };
    a.accepted = kind === 'accept';
    a.decidedBy = source;
    a.decidedAt = now();
    if (kind === 'discard') a.discarded = true;
    this._lab.pending = null;
    this._appendLine({ kind: 'decision', attempt: a.id, sampleId: a.sampleId, round: a.round, ts: now(), accepted: a.accepted, by: source, result: a.result, queue: a.queue });
    this._appendLine({ kind: 'attempt', ...a });
    return { ok: true, accepted: a.accepted, attempt: a.id, round: a.round };
  }

  /** 「接受 → 下一个最漏局面」: record the attempt as accepted, then open the next queue entry (replay + resync). */
  labAccept() {
    const r = this._decide('accept', 'button');
    if (!r.ok) return { ...r, info: this.labInfo() };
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
    return { ...r, advanced: !!adv.ok, next: adv.ok ? { index: next, id: adv.entry, round: adv.round } : null, error: adv.ok ? undefined : adv.error, detail: adv.detail, info: this.labInfo() };
  }

  /** 「重新摆放（同一状态）」: replay the CURRENT entry again (fresh shadow match), digest-check, swap in. */
  labRearrange(_roundArg) {
    if (this._exhausted || this._qi < 0) return { ok: false, error: 'QUEUE_END', detail: 'no active queue entry', info: this.labInfo() };
    const pending = this._lab.pending;
    if (pending) this._decide('rearrange', 'button');
    const t0 = now();
    let out;
    try { out = this._openEntry(this._qi, { rearrange: true }); }
    catch (e) { out = { ok: false, error: 'REPLAY_FAILED', detail: String((e && e.stack) || e).slice(0, 800) }; }
    const entry = this._entry;
    if (out.ok) { this._lab.awaiting = true; }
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
    const queue = entry ? { ...this._queueRef(entry, this._qi), exhausted: !!this._exhausted, boardPreset: this._lab.boardPreset } : { ...(this._queueMeta || {}), exhausted: !!this._exhausted, total: this._entries.length, position: 0 };
    const awaiting = !!inner && !!entry && inner === this._inner && !this._exhausted && this._lab.awaiting === true && inner.phase === PHASE.PREP && inner.round === entry.round && !inner.ended && !ps?.ready && !this._lab.pending;
    const p = this._lab.pending;
    return {
      ok: true, schema: this._lab.schema, mode: 'queue', seed: entry ? entry.seed : 0, arm: 'queue', band: null,
      round: inner ? inner.round : (entry ? entry.round : 0), phase: inner ? inner.phase : null,
      ended: !!this._exhausted, matchEnded: inner ? !!inner.ended : false,
      ready: !!ps?.ready, alive: !!ps?.alive, lp: ps ? ps.lp : null, funds: ps ? ps.funds : null,
      level: ps ? ps.shop.level : null, owned: ps ? ps.allChess().length : null,
      upgradePrice: ps ? ps.shop.upgradePrice : null, deployCap: ps ? ps.deployCap : null,
      board: ps ? ps.deployCount : null, hand: ps ? ps.hand.filter(Boolean).length : null,
      awaiting, economyRound: null,
      pending: p ? { id: p.id, sampleId: p.sampleId, round: p.round, hasResult: !!p.result, result: p.result || null, layout: p.layout, queue: p.queue } : null,
      lastResult: this._lab.lastResult, attempts: this._lab.attempts.length,
      handoverRound: entry ? entry.round : null, historyCount: 0,
      auto: { infoReady: 0, band: 0, diy: 0, card: 0, economy: 0, errors: this._lab.errors || [] },
      outFile: this._labFile, test: inner ? { on: inner.test === true, timers: inner.testTimers !== false, actions: inner.testActions | 0, journal: false } : null,
      skip: skipAvailability(inner, this._pid, this._lab.skips || 0),
      queue,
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

// the lobby calls these Match interface methods on the facade — delegate them to the live inner instance
installFacade(Match, { getters: [...FACADE_GETTERS, 'teamLp'] });

export default Match;
