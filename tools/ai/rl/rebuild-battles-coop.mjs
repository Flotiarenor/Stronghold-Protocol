#!/usr/bin/env node
// tools/ai/rl/rebuild-battles-coop.mjs — rebuild a two-human (coop2+) browser recording on one Match.
//
// Reads a recorder player directory (attempts/attempt-XXX.jsonl + manifest), replays the retained intents of BOTH
// human seats on one fresh Match under the virtual clock (clientCombat:false, server-run battles), and records:
//   * every battle's per-player result (killed/total/leaked/layerGains/damageDealt/bossDamage/healingDone/...)
//   * every ally unit's Unit.stats + hpChanged damage types + items (per seat)
//   * every layer gain (Battle.addLayers / PlayerState.addLayers) with its engine source
//   * per-round per-seat battle totals (leaks, layerGains, damageDealt, killed/total, ...)
//   * the PREP-entry / end-of-PREP bond layer snapshots per seat per round
//   * per-seat unitTotals / characterTotals / tops via the existing battle-rebuild-analyze.mjs
// Nothing under server/** is modified.
//
// Usage: node tools/ai/rl/rebuild-battles-coop.mjs [--in tools/ai/rl/out/browser-recorder/players/host-nick]
//        [--out tools/ai/rl/out/battle-rebuild/players-host-nick-attempt-002.json] [--quiet]

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[k] = v;
}
const QUIET = opt.quiet === true;
const log = (...a) => { if (!QUIET) console.log(...a); };
const IN = path.resolve(ROOT, typeof opt.in === 'string' ? opt.in : 'tools/ai/rl/out/browser-recorder/players/host-nick');
const OUT_FILE = path.resolve(ROOT, typeof opt.out === 'string' ? opt.out : 'tools/ai/rl/out/battle-rebuild/players-host-nick-attempt-002.json');

const VERSION = 'act3autochess@V3_1_1';
const SKIP_TYPES = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause']);
const FORBID_TYPES = new Set(['g.autoplay', 'g.leave', 'g.test']);
const quietLog = { info() {}, debug() {}, warn() {}, error() {} };
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const r4 = (v) => Math.round((Number(v) || 0) * 1e4) / 1e4;
const n0 = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// ---- version data first (Match/Battle modules are imported dynamically AFTER setData, like the version host) ------
const { getVersionData, setData } = await import('../../../server/data.js');
const { installOfficialBounds, officialBoundsOf } = await import('../../../shared/plugins/officialBounds.js');
const DATA = getVersionData(VERSION, { log: quietLog });
setData(DATA);
installOfficialBounds(officialBoundsOf(DATA));
const { Match } = await import('../../../server/match/Match.js');
const { PHASE } = await import('../../../shared/constants.js');
const { PacedScheduler, snapshotState, compareCheckpoint, stableStringify, canonicalView } = await import('./browser-recorder-match.mjs');
const { buildAggregates } = await import('./battle-rebuild-analyze.mjs');

const chessOf = (id) => DATA.chess?.[id] ?? null;
const chessName = (id) => chessOf(id)?.name ?? DATA.tokens?.[id]?.name ?? id;
const itemName = (id) => DATA.items?.[id]?.name ?? id;

function unitRef(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    unitId: Number.isInteger(u.id) ? u.id : null,
    uid: Number.isInteger(u.uid) ? u.uid : null,
    defId: u.defId ?? null, name: u.name ?? null, kind: u.kind ?? null, side: u.side ?? null, ownerId: u.ownerId ?? null,
  };
}

/** Snapshot → digest with the recorded wall-clock deadline substituted (coop2+ phases are timed; virtual replay can't match it). */
function normalizeTimedSnapshot(snap, recordedDeadline) {
  if (!snap || !snap.extra) return snap;
  const d = recordedDeadline ?? null;
  if (d === null || snap.extra.deadline === d) return snap;
  const extra = { ...snap.extra, deadline: d };
  return {
    ...snap, extra,
    digest: sha256(stableStringify({ view: canonicalView(snap.view), ...extra })),
    summary: snap.summary ? { ...snap.summary, deadline: d } : snap.summary,
  };
}
function compareWithDeadline(expected, actual) {
  const recordedDeadline = expected?.deadline ?? expected?.summary?.deadline ?? null;
  return compareCheckpoint(expected, normalizeTimedSnapshot(actual, recordedDeadline));
}

function readRecord(dir) {
  const attemptsDir = path.join(dir, 'attempts');
  if (!fs.existsSync(attemptsDir)) throw new Error(`no attempts directory at ${attemptsDir}`);
  const files = fs.readdirSync(attemptsDir).filter((f) => /^attempt-\d+\.manifest\.json$/.test(f)).sort();
  const loaded = files.map((mf) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(attemptsDir, mf), 'utf8'));
    const jf = path.join(attemptsDir, mf.replace(/\.manifest\.json$/, '.jsonl'));
    const rows = fs.existsSync(jf) && fs.statSync(jf).size > 0 ? fs.readFileSync(jf, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
    const pathRows = rows.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((a, b) => a.step - b.step);
    const attemptNo = Number(manifest.attempt) || Number((/attempt-(\d+)\./.exec(mf) || [])[1]) || 0;
    return { manifest, rows, pathRows, manifestFile: mf, attemptNo, discarded: manifest.discarded === true, status: manifest.status ?? null };
  }).sort((a, b) => a.attemptNo - b.attemptNo);
  let picked = [...loaded].reverse().find((c) => !c.discarded && c.status === 'ended' && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded);
  if (!picked) picked = [...loaded].reverse().find((c) => c.pathRows.length > 0);
  if (!picked) throw new Error(`no usable attempt in ${dir}: ${loaded.map((c) => `attempt-${c.attemptNo}: discarded=${c.discarded} status=${c.status} retained=${c.pathRows.length}`).join(', ')}`);
  const { manifest, rows, pathRows, attemptNo, manifestFile } = picked;
  for (let i = 0; i < pathRows.length; i++) if (pathRows[i].step !== i) throw new Error(`retained path has a step gap at ${i} (step ${pathRows[i].step})`);
  return { manifest, rows, pathRows, attemptNo, manifestFile, attempts: loaded.map((c) => ({ attempt: c.attemptNo, discarded: c.discarded, status: c.status, retainedIntents: c.pathRows.length, manifest: c.manifestFile })) };
}

function itemIds(its) {
  return (its ?? []).map((it) => (typeof it === 'string' ? it : it?.id)).filter(Boolean);
}
function compactPiece(p, zone) {
  if (!p) return null;
  const out = { uid: p.uid, id: p.id, kind: p.kind ?? null, golden: !!p.golden, tier: p.tier ?? null, items: itemIds(p.items) };
  if (zone === 'board') { out.row = p.row; out.col = p.col; out.dir = p.dir ?? null; }
  if (typeof p.skin === 'string') out.skin = p.skin;
  return out;
}
function bondsSummary(viewBonds) {
  return (viewBonds ?? []).map((b) => ({ bondId: b.bondId, count: b.count, active: !!b.active, tier: b.tier ?? 0, layers: b.layers ?? 0, ...(b.tempLayers ? { tempLayers: b.tempLayers } : {}) }));
}
function layersTotalOf(list) { return (list ?? []).reduce((s, b) => s + (Number(b.layers) || 0), 0); }

// =====================================================================================================================
const rec = readRecord(IN);
const { manifest, rows, pathRows } = rec;
const seed = (Number(manifest.seed) >>> 0) || 1;
const startedAt = Number(manifest.startedAt) || Date.now();

// ---- seats: identity + lobby configuration (loadout / ops / diy / skins) recovered from the recorded privateViews ----
const seatInfo = new Map();
for (const r of pathRows) {
  if (!Number.isInteger(r.seat)) throw new Error(`intent step ${r.step} has no seat (not a multi-human recording?)`);
  if (!seatInfo.has(r.seat)) seatInfo.set(r.seat, { seat: r.seat, playerId: r.playerId, playerName: r.playerName, rows: [] });
  const s = seatInfo.get(r.seat);
  if (s.playerId !== r.playerId) throw new Error(`seat ${r.seat}: playerId changed ${s.playerId} → ${r.playerId}`);
  s.rows.push(r);
}
for (const p of manifest.players ?? []) {
  if (!seatInfo.has(p.seat)) seatInfo.set(p.seat, { seat: p.seat, playerId: p.playerId, playerName: p.playerName ?? p.name, rows: [] });
}
const seatList = [...seatInfo.values()].sort((a, b) => a.seat - b.seat);
for (const s of seatList) {
  const first = s.rows[0]?.state ?? {};
  s.loadout = first.loadout && typeof first.loadout === 'object' ? first.loadout : {};
  s.ops = first.ops && typeof first.ops === 'object' ? first.ops : {};
  s.diy = first.diy && typeof first.diy === 'object' ? first.diy : {};
  s.standIns = Array.isArray(first.standIns) ? first.standIns : [];
  const skins = {};
  for (const r of s.rows) {
    for (const zone of ['board', 'hand', 'temp']) {
      for (const piece of r.state?.[zone] || []) {
        if (!piece || typeof piece.skin !== 'string' || !piece.skin) continue;
        const cr = DATA.chess?.[piece.id];
        if (cr && typeof cr.charId === 'string' && cr.charId) skins[cr.charId] = piece.skin;
      }
    }
  }
  s.skins = skins;
}
const seats = seatList.map((s) => {
  const seat = { seat: s.seat, playerId: s.playerId, name: s.playerName, isBot: false, connected: true };
  if (Object.keys(s.loadout).length) seat.loadout = s.loadout;
  if (Object.keys(s.ops).length) seat.ops = s.ops;
  if (Object.keys(s.diy).length) seat.diy = s.diy;
  if (Object.keys(s.skins).length) seat.skins = s.skins;
  return seat;
});

const sched = new PacedScheduler({ start: startedAt, instantCombat: true });
let summary = null;
const matchErrors = [];
const logger = {
  info() {}, debug() {},
  warn(...a) { matchErrors.push(['warn', ...a.map(String)].join(' ')); },
  error(...a) { matchErrors.push(['error', ...a.map(String)].join(' ')); },
};
const m = new Match({
  roomCode: manifest.roomCode ?? 'RPLC', mode: manifest.mode ?? 'coop', difficulty: manifest.difficulty ?? 'ABYSS',
  modeId: manifest.modeId ?? 'mode_multi_abyss', aiPicksLast: false, seats, spectators: [], hostId: null,
  seed, matchNo: manifest.matchNo ?? 1, requireCs: false, version: manifest.version ?? VERSION, data: DATA, log: logger, now: Date.now,
  scheduler: sched, clientCombat: false, verify: 'off',
  send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
});
const psByPid = new Map();
const seatOfPid = new Map();
for (const s of seatList) {
  const ps = m.players.get(s.playerId);
  if (!ps) throw new Error(`seat ${s.seat}: Match has no player ${s.playerId}`);
  psByPid.set(s.playerId, ps);
  seatOfPid.set(s.playerId, s.seat);
}
const pidOfSeat = new Map(seatList.map((s) => [s.seat, s.playerId]));

const out = {
  schema: 'sp-battle-rebuild-coop/1', seed, version: manifest.version ?? VERSION, input: IN,
  attempt: rec.attemptNo, attemptManifest: rec.manifestFile, attemptsAvailable: rec.attempts,
  humanCount: seatList.length, seats: seatList.map((s) => ({
    seat: s.seat, playerId: s.playerId, playerName: s.playerName,
    config: { loadout: s.loadout, ops: s.ops, diy: s.diy, skins: s.skins, standIns: s.standIns },
  })),
  pathSteps: pathRows.length, battles: [], metaLayerEvents: [], equipIntents: [], rounds: [], players: [],
  validation: {}, meta: {}, _clock: 0,
};

// ---- instrument: battles ----
const battles = [];
const harvestErrors = [];
let battleSeq = 0;
const origNewBattle = m.newBattle.bind(m);
m.newBattle = (bopts, extra) => {
  const b = origNewBattle(bopts, extra);
  if (!b || (extra && extra.preview) || (bopts && typeof bopts.fieldId === 'string' && bopts.fieldId.startsWith('r:'))) return b;
  battleSeq++;
  const meta = {
    index: battleSeq, round: m.round, phase: m.phase, fieldId: b.fieldId ?? bopts?.fieldId ?? null, kind: b.kind ?? bopts?.kind ?? null,
    players: Array.isArray(bopts?.players) ? bopts.players.map((p) => p?.playerId ?? null).filter(Boolean) : [],
  };
  try { instrumentBattle(b, meta, out, harvestErrors); } catch (e) { harvestErrors.push(`instrument: ${e && e.stack || e}`); }
  return b;
};

// ---- instrument: meta-phase layer gains (dispatcher source stack + addLayers on every human seat) ----
const disp = m.dispatcher;
if (disp && typeof disp._call === 'function') {
  const origCall = disp._call.bind(disp);
  disp.__spSrc = [];
  disp._call = function patchedCall(ps2, key, handler, hook, source, ev, repeat = 1) {
    const frame = {
      key: key ?? source?.key ?? null, kind: source?.kind ?? null, hook: hook ?? null,
      piece: source?.piece ? { uid: source.piece.uid ?? null, id: source.piece.id ?? null, kind: source.piece.kind ?? null } : null,
      holder: source?.holder ? { uid: source.holder.uid ?? null, id: source.holder.id ?? null, kind: source.holder.kind ?? null } : null,
      garrisonId: source?.garrisonId ?? null, where: source?.where ?? null,
      bandId: source?.bandId ?? null, bondId: source?.bondId ?? null,
    };
    disp.__spSrc.push(frame);
    try { return origCall(ps2, key, handler, hook, source, ev, repeat); }
    finally { disp.__spSrc.pop(); }
  };
}
for (const s of seatList) {
  const pso = psByPid.get(s.playerId);
  const origAddMeta = pso.addLayers.bind(pso);
  pso.addLayers = function patchedMetaAddLayers(bondId, n, opts = {}) {
    const before = pso.layers[bondId] || 0;
    const added = origAddMeta(bondId, n, opts);
    if (added > 0) {
      const src = disp && Array.isArray(disp.__spSrc) && disp.__spSrc.length ? disp.__spSrc[disp.__spSrc.length - 1] : null;
      out.metaLayerEvents.push({
        seq: out.metaLayerEvents.length, playerId: s.playerId, seat: s.seat, playerName: s.playerName,
        round: m.round, phase: m.phase, bondId, requested: n0(n), added, before, after: before + added,
        reason: opts.reason || '', requireActive: !!opts.requireActive,
        source: src ? JSON.parse(JSON.stringify(src)) : null, atStep: out._curStep ?? null, clock: out._clock ?? null,
      });
    }
    return added;
  };
}

// ---- replay state / frames / validation ----
const validation = out.validation = {
  checkpoints: [], checkpointOk: 0, checkpointMismatch: [], checkpointMissing: 0,
  intentsChecked: 0, intentDigestsOk: 0, intentDigestsMismatch: [], intentRejected: [], skipped: 0,
  outcomeChecks: [], outcomeOk: 0, outcomeChecked: 0, endedEarly: false,
  checkpointsBySeat: [], readyFramesRecorded: [], roundFinalRecorded: [],
};
// canonical checkpoint per (round, phase, seat) (first non-discarded row of that key)
const cpByKey = new Map();
for (const r of rows) {
  if (r.kind !== 'checkpoint' || r.discarded || !r.digest) continue;
  const key = `${r.round}|${r.phase}|${Number.isInteger(r.seat) ? r.seat : 0}`;
  if (!cpByKey.has(key)) cpByKey.set(key, r);
}
const cpChecked = new Set();
const checkpointByRoundPhase = new Map();
function checkCheckpoints() {
  if (!(m.round >= 1) || (m.phase !== PHASE.PREP && m.phase !== PHASE.SP_DRAFT)) return;
  for (const s of seatList) {
    const key = `${m.round}|${m.phase}|${s.seat}`;
    if (cpChecked.has(key)) continue;
    const cp = cpByKey.get(key);
    if (!cp) continue;
    cpChecked.add(key);
    const ps = psByPid.get(s.playerId);
    const snap = snapshotState(m, ps);
    const cmp = compareWithDeadline(cp, snap);
    const rec = {
      round: m.round, phase: m.phase, seat: s.seat, playerId: s.playerId, playerName: s.playerName,
      ok: cmp.ok, digestEqual: cmp.digestEqual, canonicalViewEqual: cmp.canonicalViewEqual, summaryEqual: cmp.summaryEqual,
      recordedLp: cp.summary?.lp ?? null, actualLp: snap.summary?.lp ?? null,
      recordedFunds: cp.summary?.funds ?? null, actualFunds: snap.summary?.funds ?? null,
      recordedDeadline: cp.deadline ?? cp.summary?.deadline ?? null, actualDeadline: snap.extra?.deadline ?? null,
      recordedDmgDealt: cp.state?.stats?.dmgDealt ?? null, actualDmgDealt: snap.view?.stats?.dmgDealt ?? null,
    };
    validation.checkpoints.push(rec);
    if (cmp.ok) validation.checkpointOk++;
    else {
      const viewDiff = [];
      const a = snap.view || {}, e = cp.state || {};
      for (const k of new Set([...Object.keys(a), ...Object.keys(e)])) if (stableStringify(a[k]) !== stableStringify(e[k])) viewDiff.push(k);
      validation.checkpointMismatch.push({
        ...rec, viewDiff, recordedDigest: cp.digest, actualDigest: snap.digest,
        expectedSummary: cp.summary ?? null, actualSummary: snap.summary,
        recordedState: viewDiff.length ? Object.fromEntries(viewDiff.map((k) => [k, e[k]])) : undefined,
        actualState: viewDiff.length ? Object.fromEntries(viewDiff.map((k) => [k, a[k]])) : undefined,
        actualRng: snap.rng,
      });
    }
  }
}

const prepFrames = new Map();          // `${round}|${seat}` → last PREP snapshot (end of prep, before leaving)
const roundStartFrames = new Map();    // `${round}|${seat}` → first PREP snapshot of the round
function frameOf(ps, s, round) {
  const view = ps.privateView();
  return {
    round, seat: s.seat, playerId: s.playerId, playerName: s.playerName, clock: out._clock, step: out._curStep ?? null,
    funds: ps.funds, lp: ps.lp, bandId: ps.bandId, ready: !!ps.ready,
    stats: { ...view.stats }, bonds: bondsSummary(view.bonds),
    board: (view.board ?? []).filter(Boolean).map((p) => compactPiece(p, 'board')),
    hand: (view.hand ?? []).filter(Boolean).map((p) => compactPiece(p, 'hand')),
    temp: (view.temp ?? []).filter(Boolean).map((p) => compactPiece(p, 'temp')),
  };
}
function capturePrep() {
  if (!(m.round >= 1) || m.phase !== PHASE.PREP) return;
  for (const s of seatList) {
    const fr = frameOf(psByPid.get(s.playerId), s, m.round);
    const key = `${m.round}|${s.seat}`;
    if (!roundStartFrames.has(key)) roundStartFrames.set(key, fr);
    prepFrames.set(key, fr);
  }
}
// Snapshot every seat just before the PREP phase hands over to combat / final assault.  By this point every
// onPrepEnd effect (which runs when the last player becomes ready) has been applied, so this is the true
// end-of-PREP layer/board state and makes the per-round layer timeline exact.
function captureEndPrep() {
  if (!(m.round >= 1) || m.phase !== PHASE.PREP) return;
  for (const s of seatList) {
    const fr = frameOf(psByPid.get(s.playerId), s, m.round);
    prepFrames.set(`${m.round}|${s.seat}`, fr);
  }
}
for (const method of ['startCombat', 'startFinalAssault']) {
  const orig = m[method];
  if (typeof orig !== 'function') continue;
  m[method] = function captureBeforeCombat(...args) {
    try { captureEndPrep(); } catch (e) { harvestErrors.push(`captureEndPrep ${method}: ${e && e.stack || e}`); }
    return orig.apply(this, args);
  };
}

// recorded roundFinal / ready intents per seat (for equipment + comparison)
const roundFinalRecorded = new Map();
for (const r of rows) {
  if (r.kind !== 'roundFinal' || r.discarded || r.superseded) continue;
  const seat = Number.isInteger(r.seat) ? r.seat : 0;
  roundFinalRecorded.set(`${r.round}|${seat}`, {
    round: r.round, seat, playerId: r.playerId ?? null, playerName: r.playerName ?? null,
    funds: r.funds ?? null, shopLevel: r.shopLevel ?? null,
    board: (r.finalBoard ?? []).filter(Boolean).map((p) => compactPiece(p, 'board')),
    hand: (r.hand ?? []).filter(Boolean).map((p) => compactPiece(p, 'hand')),
    temp: (r.temp ?? []).filter(Boolean).map((p) => compactPiece(p, 'temp')),
    bonds: bondsSummary(r.bonds), readyStep: r.readyStep ?? null,
  });
  validation.roundFinalRecorded.push({
    round: r.round, seat, playerId: r.playerId ?? null, playerName: r.playerName ?? null, readyStep: r.readyStep ?? null,
    layersTotal: layersTotalOf(r.bonds), bonds: bondsSummary(r.bonds),
  });
}

let endedEarly = false;
try {
  m.start();
  capturePrep();
  let pumped = 0;
  const budget = () => { if (++pumped > 50_000_000) throw new Error('replay: callback budget exceeded'); };
  for (const row of pathRows) {
    out._curStep = row.step;
    if (FORBID_TYPES.has(row.t)) throw new Error(`replay: ${row.t} at step ${row.step} is not replayable`);
    const s = seatInfo.get(row.seat);
    const actor = psByPid.get(row.playerId) ?? (s ? psByPid.get(s.playerId) : null);
    if (!actor) throw new Error(`cannot map row step ${row.step} to a human seat`);
    while (!(m.round === row.round && m.phase === row.phase)) {
      if (m.ended || m.disposed || summary || endedEarly) throw new Error(`replay ended before step ${row.step} (${row.t}) @R${row.round} ${row.phase}; now R${m.round} ${m.phase}`);
      if (!sched.runNext()) throw new Error(`replay stalled before step ${row.step} (${row.t}) @R${row.round} ${row.phase}; now R${m.round} ${m.phase}`);
      out._clock += 1;
      capturePrep(); checkCheckpoints(); budget();
    }
    capturePrep(); checkCheckpoints();
    const snap = snapshotState(m, actor);
    validation.intentsChecked++;
    const cmp = compareWithDeadline(row, snap);
    if (SKIP_TYPES.has(row.t)) {
      validation.skippedChecked = (validation.skippedChecked || 0) + 1;
      if (cmp.ok) validation.skippedOk = (validation.skippedOk || 0) + 1;
    } else {
      validation.replayableChecked = (validation.replayableChecked || 0) + 1;
      if (cmp.ok) validation.replayableOk = (validation.replayableOk || 0) + 1;
    }
    if (cmp.ok) validation.intentDigestsOk++;
    else {
      const viewDiff = [];
      const a = snap.view || {}, e = row.state || {};
      for (const k of new Set([...Object.keys(a), ...Object.keys(e)])) if (stableStringify(a[k]) !== stableStringify(e[k])) viewDiff.push(k);
      validation.intentDigestsMismatch.push({
        step: row.step, seat: row.seat, playerId: row.playerId, playerName: row.playerName, t: row.t, round: row.round, phase: row.phase,
        recorded: row.digest ?? null, actual: snap.digest, viewDiff,
        recordedDeadline: row.deadline ?? row.summary?.deadline ?? null, actualDeadline: snap.extra?.deadline ?? null,
        recordedDmgDealt: e.stats?.dmgDealt ?? null, actualDmgDealt: a.stats?.dmgDealt ?? null,
        recordedSummary: row.summary ?? null, actualSummary: snap.summary ?? null,
      });
    }
    if (row.t === 'g.ready' && row.args && row.args.ready === true) {
      validation.readyFramesRecorded.push({
        round: row.round, step: row.step, seat: row.seat, playerId: row.playerId, playerName: row.playerName,
        lp: row.state?.lp ?? null, funds: row.state?.funds ?? null, bandId: row.state?.bandId ?? null,
        layersTotal: layersTotalOf(row.state?.bonds), bonds: bondsSummary(row.state?.bonds),
        board: (row.state?.board ?? []).filter(Boolean).map((p) => compactPiece(p, 'board')),
        hand: (row.state?.hand ?? []).filter(Boolean).map((p) => compactPiece(p, 'hand')),
        temp: (row.state?.temp ?? []).filter(Boolean).map((p) => compactPiece(p, 'temp')),
      });
    }
    if (row.t === 'g.equip' && row.args) {
      const st = row.state || {};
      const all = [...(st.board || []), ...(st.hand || []), ...(st.temp || [])].filter(Boolean);
      const byUid = new Map();
      for (const p of all) {
        byUid.set(p.uid, p);
        for (const it of p.items || []) if (it && typeof it === 'object' && it.uid != null) byUid.set(it.uid, { ...it, kind: 'item' });
      }
      const item = byUid.get(row.args.itemUid) ?? null;
      const target = byUid.get(row.args.targetUid) ?? null;
      out.equipIntents.push({
        round: row.round, phase: row.phase, step: row.step, seat: row.seat, playerId: row.playerId, playerName: row.playerName,
        itemUid: row.args.itemUid ?? null, itemId: item?.id ?? null, itemName: item ? itemName(item.id) : null,
        targetUid: row.args.targetUid ?? null, targetId: target?.id ?? null, targetName: target ? chessName(target.id) : null,
        replaceUid: row.args.replaceUid ?? null, replaceItemId: row.args.replaceUid != null ? (byUid.get(row.args.replaceUid)?.id ?? null) : null,
      });
    }
    if (SKIP_TYPES.has(row.t)) { validation.skipped++; continue; }
    if (!row.msg || typeof row.msg.t !== 'string') throw new Error(`row without msg at step ${row.step}`);
    out._clock += 1;
    if (row.t === 'g.ready' && row.args && row.args.ready === true) {
      // nothing special: the frame clock captured after the PREP state is what the analyzer timeline uses
    }
    const res = m._handle(actor, row.msg);
    if (res && typeof res === 'object' && res.error) {
      validation.intentRejected.push({ step: row.step, seat: row.seat, t: row.t, round: row.round, phase: row.phase, error: res.error, detail: res.detail ?? null });
      throw new Error(`replay rejected step ${row.step} seat ${row.seat} ${row.t} @R${row.round} ${row.phase}: ${res.error}${res.detail ? ` (${res.detail})` : ''}`);
    }
    capturePrep();
  }
  // run out the rest (settles / final assault / hidden core / RESULT)
  let guard = 0;
  while (!summary && !m.ended && !m.disposed) {
    if (!sched.runNext()) break;
    out._clock += 1;
    capturePrep(); checkCheckpoints();
    if (++guard > 5_000_000) throw new Error('replay: callback budget exceeded after last intent');
  }
  capturePrep(); checkCheckpoints();
} catch (e) {
  endedEarly = true;
  out.error = String(e && e.stack || e);
}
out._curStep = null;
validation.endedEarly = endedEarly;

// ---- harvest battles ----
for (const b of battles) out.battles.push(b.record);
// annotate each layer event with seat/playerName
for (const b of out.battles) {
  for (const e of b.layerLog || []) { e.seat = seatOfPid.get(e.playerId) ?? null; e.playerName = seatInfo.get(e.seat)?.playerName ?? null; }
}
for (const e of out.metaLayerEvents) { /* already has seat/playerId/playerName */ }

// ---- final per-seat state ----
const finalSeats = [];
for (const s of seatList) {
  const ps = psByPid.get(s.playerId);
  const bondsFinal = {};
  let layersTotal = 0, layersActive = 0;
  for (const [bid, n] of Object.entries(ps.layers || {})) {
    if (!(n > 0)) continue;
    bondsFinal[bid] = n; layersTotal += n;
    if (ps.bonds?.[bid]?.active) layersActive += n;
  }
  const stats = {
    dmgDealt: Math.round(ps.stats.dmgDealt), kills: ps.stats.kills, leaks: ps.stats.leaks, gold: ps.stats.gold,
    refreshes: ps.stats.refreshes, merges: ps.stats.merges, itemsEquipped: ps.stats.itemsEquipped,
    bossDamage: Math.round(ps.stats.bossDamage), activatedLayers: layersActive, lpLost: ps.stats.lpLost,
    perfectRounds: ps.stats.perfectRounds, healing: ps.stats.healing ?? null,
  };
  finalSeats.push({
    seat: s.seat, playerId: s.playerId, playerName: s.playerName, bandId: ps.bandId, lp: ps.lp, alive: ps.alive !== false,
    bondsFinal: Object.fromEntries(Object.entries(bondsFinal).sort((a, b) => b[1] - a[1])), layersTotal, layersActive, stats,
    bandsInView: (ps.privateView?.()?.bonds ?? []).length,
  });
}

// ---- outcome comparison with the manifest ----
const mo = manifest.outcome || {};
const outcomeChecks = [];
const cmpOut = (label, actual, recorded) => { if (recorded !== undefined) outcomeChecks.push({ label, actual, recorded, ok: actual === recorded }); };
cmpOut('victory', !!(summary && summary.victory), mo.victory);
cmpOut('roundsPassed', summary?.roundsPassed ?? null, mo.roundsPassed);
cmpOut('hiddenReached', !!(summary && summary.hiddenReached), mo.hiddenReached);
cmpOut('hiddenCleared', !!(summary && summary.hiddenCleared), mo.hiddenCleared);
cmpOut('reason', summary?.reason ?? null, mo.reason);
cmpOut('teamLp', summary?.teamLp ?? null, mo.teamLp);
cmpOut('stageId', summary?.stageId ?? null, mo.stageId);
cmpOut('bossId', summary?.bossId ?? null, mo.bossId);
cmpOut('hiddenBossId', summary?.hiddenBossId ?? null, mo.hiddenBossId);
cmpOut('modeId', summary?.modeId ?? null, mo.modeId);
cmpOut('difficulty', summary?.difficulty ?? null, mo.difficulty);
const summaryPlayers = new Map((summary?.players ?? []).map((p) => [p.playerId, p]));
for (const p of mo.players ?? []) {
  const fs0 = finalSeats.find((x) => x.playerId === p.playerId);
  if (!fs0) continue;
  cmpOut(`player[${p.seat}].lp`, fs0.lp, p.lp);
  cmpOut(`player[${p.seat}].bandId`, fs0.bandId, p.bandId);
  for (const k of ['dmgDealt', 'kills', 'leaks', 'gold', 'refreshes', 'merges', 'itemsEquipped', 'bossDamage', 'activatedLayers', 'lpLost', 'perfectRounds']) {
    cmpOut(`player[${p.seat}].stats.${k}`, fs0.stats[k], p.stats?.[k]);
  }
  const sp = summaryPlayers.get(p.playerId);
  if (sp) {
    cmpOut(`summary.player[${p.seat}].lp`, sp.lp ?? null, p.lp);
  }
}
cmpOut('manifest.final.round', m.round, manifest.final?.round);
cmpOut('manifest.final.phase', m.phase, manifest.final?.phase);
validation.outcomeChecks = outcomeChecks;
validation.outcomeOk = outcomeChecks.filter((c) => c.ok === true).length;
validation.outcomeChecked = outcomeChecks.length;
validation.matchErrors = matchErrors.slice(0, 50);
validation.harvestErrors = harvestErrors.slice(0, 30);
validation.summary = summary ? {
  victory: summary.victory, roundsPassed: summary.roundsPassed, hiddenReached: !!summary.hiddenReached, hiddenCleared: !!summary.hiddenCleared,
  teamLp: summary.teamLp, stageId: summary.stageId, bossId: summary.bossId, hiddenBossId: summary.hiddenBossId ?? null,
} : null;

// ---- per-round per-seat battle aggregation ----
const maxRound = Math.max(15, ...out.battles.map((b) => b.round || 0), ...[...prepFrames.keys()].map((k) => Number(k.split('|')[0]) || 0));
const rounds = [];
for (let R = 1; R <= maxRound; R++) {
  const seatsOut = [];
  for (const s of seatList) {
    const agg = {
      seat: s.seat, playerId: s.playerId, playerName: s.playerName,
      killed: 0, total: 0, leaks: 0, leaksUncounted: 0, leaked: [],
      layerGains: {}, tempLayerGains: {}, damageDealt: 0, bossDamage: 0, healingDone: 0, coins: 0, deaths: 0, perfect: true,
      battles: [],
    };
    for (const b of out.battles) {
      if (b.round !== R) continue;
      const pp = b.perPlayer?.[s.playerId];
      if (!pp) continue;
      agg.killed += pp.killed ?? 0; agg.total += pp.total ?? 0;
      const counted = (pp.leaked || []).filter((l) => l.counted !== false);
      const uncounted = (pp.leaked || []).filter((l) => l.counted === false);
      agg.leaks += counted.length; agg.leaksUncounted += uncounted.length;
      agg.leaked.push(...(pp.leaked || []).map((l) => ({ ...l, fieldId: b.fieldId, kind: b.kind })));
      for (const [k, v] of Object.entries(pp.layerGains || {})) agg.layerGains[k] = (agg.layerGains[k] || 0) + v;
      for (const [k, v] of Object.entries(pp.tempLayerGains || {})) agg.tempLayerGains[k] = (agg.tempLayerGains[k] || 0) + v;
      agg.damageDealt += pp.damageDealt ?? 0; agg.bossDamage += pp.bossDamage ?? 0; agg.healingDone += pp.healingDone ?? 0;
      agg.coins += pp.coins ?? 0; agg.deaths += pp.deaths ?? 0; agg.perfect = agg.perfect && pp.perfect !== false;
      agg.battles.push({
        index: b.index, fieldId: b.fieldId, kind: b.kind, time: b.time, reason: b.reason, total: b.total, battleKilled: b.killed,
        players: b.players ?? null,
        killed: pp.killed ?? 0, total: pp.total ?? 0, leaks: counted.length, leaksUncounted: uncounted.length,
        leaked: pp.leaked || [], layerGains: pp.layerGains || {}, tempLayerGains: pp.tempLayerGains || {},
        damageDealt: r4(pp.damageDealt ?? 0), bossDamage: r4(pp.bossDamage ?? 0), healingDone: r4(pp.healingDone ?? 0),
        coins: r4(pp.coins ?? 0), deaths: pp.deaths ?? 0, perfect: !!pp.perfect,
      });
    }
    agg.damageDealt = r4(agg.damageDealt); agg.bossDamage = r4(agg.bossDamage); agg.healingDone = r4(agg.healingDone); agg.coins = r4(agg.coins);
    const rs = roundStartFrames.get(`${R}|${s.seat}`) ?? null;
    const pe = prepFrames.get(`${R}|${s.seat}`) ?? null;
    agg.bondsAtPrepStart = rs ? Object.fromEntries(rs.bonds.filter((b) => b.layers > 0).map((b) => [b.bondId, b.layers])) : null;
    agg.layersTotalAtPrepStart = rs ? layersTotalOf(rs.bonds) : null;
    agg.bondsAtPrepEnd = pe ? Object.fromEntries(pe.bonds.filter((b) => b.layers > 0).map((b) => [b.bondId, b.layers])) : null;
    agg.layersTotalAtPrepEnd = pe ? layersTotalOf(pe.bonds) : null;
    agg.lpAtPrepEnd = pe?.lp ?? null;
    agg.fundsAtPrepEnd = pe?.funds ?? null;
    agg.statsAtPrepEnd = pe?.stats ?? null;
    agg.bandIdAtPrepEnd = pe?.bandId ?? null;
    seatsOut.push(agg);
  }
  rounds.push({
    round: R,
    teamLpAtPrepStart: roundStartFrames.get(`${R}|${seatList[0].seat}`)?.lp != null ? (m.teamLp ?? null) : null,
    seats: Object.fromEntries(seatsOut.map((s) => [s.playerId, s])),
    seatList: seatsOut.map((s) => ({ seat: s.seat, playerId: s.playerId, playerName: s.playerName, killed: s.killed, total: s.total, leaks: s.leaks, leaksUncounted: s.leaksUncounted, damageDealt: s.damageDealt, bossDamage: s.bossDamage, healingDone: s.healingDone, layerGains: s.layerGains, layersTotalAtPrepStart: s.layersTotalAtPrepStart, layersTotalAtPrepEnd: s.layersTotalAtPrepEnd })),
  });
}
out.rounds = rounds;
out.roundFrames = [...prepFrames.values()].sort((a, b) => a.round - b.round || a.seat - b.seat);
out.roundStartFrames = [...roundStartFrames.values()].sort((a, b) => a.round - b.round || a.seat - b.seat);
out.roundFramesRecorded = validation.readyFramesRecorded;
out.roundFinalRecorded = [...roundFinalRecorded.values()].sort((a, b) => a.round - b.round || a.seat - b.seat);

// cumulative layer totals after each round (after the round's battle and settle): start of the next PREP for
// rounds 1..14, the final ps.layers after the hidden-core round for R15.  Per-bond detail is included.
const cumulativeLayersByRound = [];
for (let R = 1; R <= maxRound; R++) {
  const seatsOut = {};
  for (const s of seatList) {
    let bonds = null, total = null;
    if (R < maxRound) {
      const fr = roundStartFrames.get(`${R + 1}|${s.seat}`);
      if (fr) { bonds = Object.fromEntries(fr.bonds.filter((b) => b.layers > 0).map((b) => [b.bondId, b.layers])); total = layersTotalOf(fr.bonds); }
    }
    if (R === maxRound) {
      const fs0 = finalSeats.find((x) => x.seat === s.seat);
      bonds = { ...fs0.bondsFinal }; total = fs0.layersTotal;
    }
    seatsOut[s.playerId] = { seat: s.seat, playerName: s.playerName, total, bonds };
  }
  cumulativeLayersByRound.push({ round: R, seats: seatsOut, seatList: seatList.map((s) => ({ seat: s.seat, playerId: s.playerId, playerName: s.playerName, total: seatsOut[s.playerId].total, bonds: seatsOut[s.playerId].bonds })) });
}
out.cumulativeLayersByRound = cumulativeLayersByRound;

// ---- per-seat aggregates via the existing analyzer (pseudo one-seat out) ----
function pseudOutForSeat(s, fs0) {
  const pid = s.playerId;
  const seatBattles = out.battles.map((b) => ({
    ...b,
    perPlayer: b.perPlayer?.[pid] ? { [pid]: b.perPlayer[pid] } : {},
    units: (b.units || []).filter((u) => u.ownerId === pid),
    layerLog: (b.layerLog || []).filter((e) => e.playerId === pid),
  })).filter((b) => b.perPlayer[pid] || b.layerLog.length || b.units.length);
  const frames = [...prepFrames.values()].filter((f) => f.seat === s.seat).sort((a, b) => a.round - b.round).map((f) => ({
    round: f.round, step: f.step, funds: f.funds, lp: f.lp, board: f.board, hand: f.hand, temp: f.temp, bonds: f.bonds, stats: f.stats,
  }));
  const p = {
    schema: 'sp-battle-rebuild/1', seed, version: manifest.version ?? VERSION, pid, pathSteps: pathRows.filter((r) => r.seat === s.seat).length,
    startedAt, seat: s.seat, playerName: s.playerName, battles: seatBattles,
    metaLayerEvents: out.metaLayerEvents.filter((e) => e.playerId === pid),
    equipIntents: out.equipIntents.filter((e) => e.playerId === pid),
    readyFrames: frames, _clock: out._clock,
    readyClock: Object.fromEntries([...prepFrames.values()].filter((f) => f.seat === s.seat).map((f) => [f.round, f.clock])),
    meta: {
      bondsFinal: fs0.bondsFinal, layersTotal: fs0.layersTotal, layersActive: fs0.layersActive, stats: fs0.stats,
      outcome: { victory: !!(summary && summary.victory), roundsPassed: summary?.roundsPassed ?? null, teamLp: summary?.teamLp ?? null, stageId: summary?.stageId ?? null, bossId: summary?.bossId ?? null },
    },
    validation: {},
  };
  return p;
}
const seatAggregates = [];
for (const s of seatList) {
  const fs0 = finalSeats.find((x) => x.seat === s.seat);
  const p = pseudOutForSeat(s, fs0);
  try { buildAggregates(p, DATA); } catch (e) { p.__analyzeError = String(e && e.stack || e); }
  seatAggregates.push(p);
  out.players.push({
    seat: s.seat, playerId: s.playerId, playerName: s.playerName, bandId: fs0.bandId, lp: fs0.lp,
    stats: fs0.stats, bondsFinal: fs0.bondsFinal, layersTotal: fs0.layersTotal, layersActive: fs0.layersActive,
    layerLedger: p.layerLedger ? {
      finalBonds: p.layerLedger.finalBonds, finalTotal: p.layerLedger.finalTotal, finalActive: p.layerLedger.finalActive,
      battleTotal: p.layerLedger.battleTotal, metaTotal: p.layerLedger.metaTotal, attributed: p.layerLedger.attributed,
      unattributed: p.layerLedger.unattributed, byBond: p.layerLedger.byBond, byCategory: p.layerLedger.byCategory,
      unitByBond: p.layerLedger.unitByBond, unattributedEvents: p.layerLedger.unattributedEvents, reconciles: p.layerLedger.reconciles,
    } : null,
    tops: p.tops ?? null, unitTotals: p.unitTotals ?? [], characterTotals: p.characterTotals ?? [], tokenTotals: p.tokenTotals ?? [],
    layerTimeline: p.layerTimeline ? { ok: p.validation.layerTimelineOk, count: p.validation.layerTimelineCount, timeline: p.layerTimeline } : null,
    readyClock: p.readyClock ?? null,
    analysisError: p.__analyzeError ?? null,
  });
}

// ---- meta summary ----
out.meta = {
  outcome: validation.summary, outcomeActually: {
    victory: !!(summary && summary.victory), roundsPassed: summary?.roundsPassed ?? null, hiddenReached: !!summary?.hiddenReached,
    hiddenCleared: !!summary?.hiddenCleared, reason: summary?.reason ?? null, teamLp: summary?.teamLp ?? null,
    stageId: summary?.stageId ?? null, bossId: summary?.bossId ?? null, hiddenBossId: summary?.hiddenBossId ?? null,
  },
  players: finalSeats,
  maxRound, battles: out.battles.length,
  battleKinds: out.battles.reduce((o, b) => { o[b.kind] = (o[b.kind] || 0) + 1; return o; }, {}),
};

// per-seat totals validation: sum(per-round damage/kills/leaks) vs final stats/manifest; layer ledger
const totals = {};
for (const s of seatList) {
  const pid = s.playerId;
  const roundsForSeat = rounds.map((r) => r.seats[pid]);
  const sum = (k) => roundsForSeat.reduce((x, y) => x + (y[k] || 0), 0);
  totals[pid] = {
    seat: s.seat, playerName: s.playerName,
    sumKilled: sum('killed'), sumLeaksCounted: sum('leaks'), sumLeaksUncounted: sum('leaksUncounted'),
    sumLayerGains: Object.fromEntries(Object.entries(roundsForSeat.reduce((o, x) => { for (const [k, v] of Object.entries(x.layerGains || {})) o[k] = (o[k] || 0) + v; return o; }, {}))),
    sumDamageDealt: r4(sum('damageDealt')), sumBossDamage: r4(sum('bossDamage')), sumHealingDone: r4(sum('healingDone')),
    finalStats: finalSeats.find((x) => x.seat === s.seat)?.stats ?? null,
  };
}
out.totals = totals;
out.validation.totals = totals;

// ---- cleanup ----
try { m.dispose(); } catch { /* ignore */ }
try { sched.dispose(); } catch { /* ignore */ }

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, JSON.stringify(out, null, 2) + '\n');
log(`coop rebuild: seed ${seed} attempt-${rec.attemptNo}, seats=${seatList.length}, battles=${out.battles.length}, wrote ${OUT_FILE}`);
log(`  checkpoints ${validation.checkpointOk}/${validation.checkpoints.length} ok, intents ${validation.intentDigestsOk}/${validation.intentsChecked} ok, outcome ${validation.outcomeOk}/${validation.outcomeChecked} ok, skipped ${validation.skipped}`);
if (out.error) log('  ERROR:', String(out.error).split('\n')[0]);
for (const c of validation.checkpointMismatch.slice(0, 5)) log('  cp mismatch', JSON.stringify({ round: c.round, phase: c.phase, seat: c.seat, viewDiff: c.viewDiff, exp: c.recordedLp, act: c.actualLp, rdeadline: c.recordedDeadline, adeadline: c.actualDeadline }).slice(0, 500));
for (const d of validation.intentDigestsMismatch.slice(0, 5)) log('  intent mismatch', JSON.stringify({ step: d.step, seat: d.seat, t: d.t, round: d.round, phase: d.phase, viewDiff: d.viewDiff }).slice(0, 400));
for (const c of validation.outcomeChecks.filter((x) => !x.ok)) log('  outcome diff', JSON.stringify(c));
for (const p of out.players) {
  log(`  seat ${p.seat} ${p.playerName} band=${p.bandId} lp=${p.lp} layers=${p.layersTotal}/${p.layersActive} dmg=${p.stats.dmgDealt} kills=${p.stats.kills} leaks=${p.stats.leaks} ledger=${p.layerLedger?.reconciles} timeline=${p.layerTimeline?.ok}/${p.layerTimeline?.count}`);
  if (p.analysisError) log('    analyze error', String(p.analysisError).split('\n')[0]);
  if (p.tops) {
    log(`    layer top uid: ${p.tops.layersByUid.slice(0, 5).map((x) => `${x.uid}:${x.name}:${x.layerTotal}`).join(' | ')}`);
    log(`    layer top char: ${p.tops.layersByCharacter.slice(0, 5).map((x) => `${x.name}:${x.layerTotal}`).join(' | ')}`);
    log(`    dmg top uid: ${p.tops.dmgByUid.slice(0, 5).map((x) => `${x.uid}:${x.name}:${Math.round(x.dmg)}`).join(' | ')}`);
    log(`    dmg top char: ${p.tops.dmgByCharacter.slice(0, 5).map((x) => `${x.name}:${Math.round(x.dmg)}`).join(' | ')}`);
  }
}
for (const r of rounds) log(`  R${r.round}: ${r.seatList.map((s) => `${s.playerName} leaks=${s.leaks}${s.leaksUncounted ? `(+${s.leaksUncounted} uncounted)` : ''} killed=${s.killed}/${s.total} dmg=${Math.round(s.damageDealt)} layers=${s.layersTotalAtPrepStart}→${s.layersTotalAtPrepEnd}`).join('  ||  ')}`);

// =====================================================================================================================
function instrumentBattle(b, meta, outObj, errors) {
  const state = { layerLog: [], dmgByType: new Map(), healByKind: new Map(), harvested: false, record: null };
  b.__spRB = state;
  const origAdd = b.addLayers;
  b.addLayers = function patchedBattleAddLayers(playerId, bondId, n, reason = '', opts = {}) {
    const added = origAdd.apply(this, arguments);
    if (n0(n) > 0) {
      state.layerLog.push({
        playerId, seat: seatOfPid.get(playerId) ?? null, bondId, requested: n0(n), added: n0(added), reason: reason || '',
        source: unitRef(opts && opts.source), t: r4(b.time), clock: outObj._clock ?? null,
      });
    }
    return added;
  };
  b.on('hpChanged', (ctx) => {
    try {
      const delta = Number(ctx.delta) || 0;
      const credit = ctx.credit || null, target = ctx.target || null, src = ctx.source || null;
      if (delta < 0) {
        if (credit && target && credit.side !== target.side) {
          const type = String(ctx.dmg?.type ?? ctx.type ?? 'true');
          const k = credit.id;
          const m0 = state.dmgByType.get(k) || {};
          m0[type] = (m0[type] || 0) + (-delta);
          state.dmgByType.set(k, m0);
        }
      } else if (delta > 0) {
        const kind = String(ctx.kind ?? 'heal');
        const who = (src || credit || target)?.id ?? null;
        if (who != null) {
          const m0 = state.healByKind.get(who) || {};
          m0[kind] = (m0[kind] || 0) + delta;
          state.healByKind.set(who, m0);
        }
      }
    } catch (e) { errors.push(`hpChanged: ${e && e.stack || e}`); }
  }, { priority: -1000, owner: 'sp-rebuild' });

  const origResult = b.result.bind(b);
  b.result = function patchedResult() {
    const r = origResult();
    if (!state.harvested) {
      state.harvested = true;
      try {
        const units = [];
        for (const u of Array.isArray(b.allyUnits) ? b.allyUnits : []) {
          const st = u.stats || {};
          const byType = {};
          for (const [type, v] of Object.entries(state.dmgByType.get(u.id) || {})) byType[type] = r4(v);
          units.push({
            battleUnitId: u.id ?? null, uid: Number.isInteger(u.uid) ? u.uid : null, defId: u.defId ?? null, name: u.name ?? null,
            kind: u.kind ?? null, side: u.side ?? null, ownerId: u.ownerId ?? null,
            ownerUnitId: u.ownerUnit?.id ?? null, ownerUid: Number.isInteger(u.ownerUnit?.uid) ? u.ownerUnit.uid : null,
            ownerDefId: u.ownerUnit?.defId ?? null,
            dmg: r4(st.dmg || 0), dmgByType: byType, elemGauge: r4(st.elem || 0), heal: r4(st.heal || 0),
            healByKind: Object.fromEntries(Object.entries(state.healByKind.get(u.id) || {}).map(([k, v]) => [k, r4(v)])),
            taken: r4(st.taken || 0), kills: Math.trunc(st.kills || 0), attacks: Math.trunc(st.attacks || 0),
            alive: !!u.alive, deployed: !!u.deployed, items: Array.isArray(u.items) ? [...u.items] : [],
            baseMaxHp: n0(u.base?.maxHp), tile: Number.isFinite(u.homeR) && Number.isFinite(u.homeC) ? [u.homeR, u.homeC] : null,
          });
        }
        const perPlayer = {};
        for (const [id, pp] of Object.entries(r?.perPlayer || {})) {
          perPlayer[id] = {
            seat: seatOfPid.get(id) ?? null, playerName: seatInfo.get(seatOfPid.get(id))?.playerName ?? null,
            killed: pp.killed, total: pp.total, perfect: !!pp.perfect, layerGains: { ...(pp.layerGains || {}) },
            tempLayerGains: { ...(pp.tempLayerGains || {}) }, coins: r4(pp.coins), damageDealt: r4(pp.damageDealt),
            bossDamage: r4(pp.bossDamage), healingDone: r4(pp.healingDone), deaths: pp.deaths ?? 0,
            leaked: (pp.leaked || []).map((l) => ({ enemyKey: l.enemyKey, count: l.count ?? null, counted: l.counted !== false, boss: !!l.boss, lpr: l.lpr ?? null, tag: l.tag ?? null })),
          };
        }
        state.record = {
          index: meta.index, round: meta.round, phaseAtCreate: meta.phase, kind: b.kind ?? meta.kind, fieldId: b.fieldId ?? meta.fieldId,
          players: meta.players, battleSeed: b.seed, timeLimit: Number.isFinite(b.timeLimit) ? b.timeLimit : 'Infinity', time: r4(b.time),
          finished: !!b.finished, reason: b.reason ?? r?.reason ?? null,
          killed: b.killed ?? null, total: b.total ?? null, leakedCount: b.leakedCount ?? null, resolved: b.resolved ?? null,
          result: r ? { killed: r.killed ?? null, total: r.total ?? null, time: r4(r.time), reason: r.reason ?? null, errors: r.errors ?? 0 } : null,
          perPlayer, units, layerLog: state.layerLog,
        };
      } catch (e) { errors.push(`harvest: ${e && e.stack || e}`); }
    }
    return r;
  };

  battles.push({
    get record() {
      if (!state.record) {
        try { b.result(); } catch { /* ignore */ }
        if (!state.record) state.record = { index: meta.index, round: meta.round, kind: b.kind ?? meta.kind, fieldId: b.fieldId ?? meta.fieldId, players: meta.players, error: 'battle.result() was never called', finished: !!b.finished, time: r4(b.time), reason: b.reason ?? null, perPlayer: {}, units: [], layerLog: state.layerLog };
      }
      return state.record;
    },
  });
}
