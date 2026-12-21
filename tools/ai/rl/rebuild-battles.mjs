#!/usr/bin/env node
// tools/ai/rl/rebuild-battles.mjs — rebuild both demo matches from the browser recordings.
//
// For each seed: read the retained demo path (accepted && !discarded intents), replay it on a fresh Match with the
// same seed/version/mode under the virtual clock (server-run battles, clientCombat:false), and collect the per-unit
// battle statistics the simulator already keeps (Unit.stats + hpChanged by damage type + Battle.addLayers source).
// Nothing under server/** is modified: Match, Battle and the match's PlayerState instances are wrapped in this file.
//
// Usage: node tools/ai/rl/rebuild-battles.mjs [--seed 1080,1012] [--out tools/ai/rl/out/battle-rebuild] [--quiet]

import fs from 'node:fs';
import path from 'node:path';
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
const num = (v, d) => (v == null || v === true ? d : Number(v));
const SEEDS = String(opt.seed ?? '1080,1012').split(',').map((s) => Math.trunc(Number(s))).filter((n) => Number.isInteger(n) && n > 0);
const OUT = path.resolve(ROOT, typeof opt.out === 'string' ? opt.out : 'tools/ai/rl/out/battle-rebuild');
const QUIET = opt.quiet === true;
const log = (...a) => { if (!QUIET) console.log(...a); };

const VERSION = 'act3autochess@V3_1_1';
const SKIP_TYPES = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause']);
const quietLog = { info() {}, debug() {}, warn() {}, error() {} };

// ---- version data first (Match/Battle modules are imported dynamically AFTER setData, like the version host) ------
const { getVersionData, setData } = await import('../../../server/data.js');
const { installOfficialBounds, officialBoundsOf } = await import('../../../shared/plugins/officialBounds.js');
const DATA = getVersionData(VERSION, { log: quietLog });
setData(DATA);
installOfficialBounds(officialBoundsOf(DATA));
const { Match } = await import('../../../server/match/Match.js');
const { PHASE } = await import('../../../shared/constants.js');
const { PacedScheduler, snapshotState, compareCheckpoint, stableStringify } = await import('./browser-recorder-match.mjs');
const { buildAggregates } = await import('./battle-rebuild-analyze.mjs');

const r4 = (v) => Math.round((Number(v) || 0) * 1e4) / 1e4;
const n0 = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

const gdChess = (id) => DATA.chess[id] ?? DATA.chess[String(id).replace(/_b$/, '_a')] ?? null;
const chessName = (id) => gdChess(id)?.name ?? id;
const itemName = (id) => DATA.items?.[id]?.name ?? id;
const bondName = (id) => DATA.bonds?.[id]?.name ?? id;

function unitRef(u) {
  if (!u || typeof u !== 'object') return null;
  return {
    unitId: Number.isInteger(u.id) ? u.id : null,
    uid: Number.isInteger(u.uid) ? u.uid : null,
    defId: u.defId ?? null,
    name: u.name ?? null,
    kind: u.kind ?? null,
    side: u.side ?? null,
    ownerId: u.ownerId ?? null,
  };
}

function readRecord(seed) {
  const dir = path.join(HERE, 'out', 'browser-recorder', `seed-${seed}`);
  const attemptsDir = path.join(dir, 'attempts');
  if (!fs.existsSync(attemptsDir)) throw new Error(`seed ${seed}: no attempts directory at ${attemptsDir}`);
  const manifestFiles = fs.readdirSync(attemptsDir).filter((f) => /^attempt-\d+\.manifest\.json$/.test(f)).sort();
  if (!manifestFiles.length) throw new Error(`seed ${seed}: no attempt manifests in ${attemptsDir}`);
  // Load every attempt (old branches are kept in the recorder output); pick the retained one below.
  const loaded = manifestFiles.map((mf) => {
    const manifest = JSON.parse(fs.readFileSync(path.join(attemptsDir, mf), 'utf8'));
    const file = mf.replace(/\.manifest\.json$/, '.jsonl');
    const jf = path.join(attemptsDir, file);
    const rows = fs.existsSync(jf) && fs.statSync(jf).size > 0
      ? fs.readFileSync(jf, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const pathRows = rows.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((a, b) => a.step - b.step);
    const attemptNo = Number(manifest.attempt) || Number((/attempt-(\d+)\./.exec(mf) || [])[1]) || 0;
    return { manifest, rows, pathRows, file, manifestFile: mf, attemptNo, discarded: manifest.discarded === true, status: manifest.status ?? null };
  }).sort((a, b) => a.attemptNo - b.attemptNo);
  // Retained attempt: not marked discarded, ended, with a non-empty retained intent path (accepted && !discarded).
  // If the recorder left several such manifests, take the last one. Old/abandoned attempts are ignored.
  let picked = [...loaded].reverse().find((c) => !c.discarded && c.status === 'ended' && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded);
  if (!picked) picked = [...loaded].reverse().find((c) => c.pathRows.length > 0);
  if (!picked) throw new Error(`seed ${seed}: no usable attempt (${loaded.map((c) => `attempt-${c.attemptNo}: discarded=${c.discarded} status=${c.status} retained=${c.pathRows.length}`).join(', ')})`);
  const { manifest, rows, pathRows, attemptNo, manifestFile } = picked;
  for (let i = 0; i < pathRows.length; i++) if (pathRows[i].step !== i) throw new Error(`seed ${seed}: retained path has a step gap at ${i} (step ${pathRows[i].step})`);
  const finals = fs.existsSync(path.join(dir, 'finals.jsonl'))
    ? fs.readFileSync(path.join(dir, 'finals.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  return {
    dir, manifest, rows, pathRows, finals, attemptNo, manifestFile,
    attempts: loaded.map((c) => ({ attempt: c.attemptNo, discarded: c.discarded, status: c.status, retainedIntents: c.pathRows.length, file: c.file, manifest: c.manifestFile })),
  };
}

function replaySeed(seed) {
  const rec = readRecord(seed);
  const { manifest, rows, pathRows, finals } = rec;
  const pid = manifest.outcome?.players?.[0]?.playerId ?? pathRows[0]?.state?.playerId;
  if (!pid) throw new Error(`seed ${seed}: cannot determine the human seat`);
  if (manifest.seed != null && Number(manifest.seed) !== seed) throw new Error(`seed ${seed}: selected attempt ${rec.attemptNo} manifest.seed=${manifest.seed}`);
  const startedAt = Number(manifest.startedAt) || 1;

  const sched = new PacedScheduler({ start: startedAt, instantCombat: true });
  let summary = null;
  const matchErrors = [];
  const logger = {
    info() {}, debug() {}, warn(...a) { matchErrors.push(['warn', ...a.map(String)].join(' ')); },
    error(...a) { matchErrors.push(['error', ...a.map(String)].join(' ')); },
  };
  // Seat configuration that was chosen in the lobby (room.loadout / operator settings) is not a g.* intent but is
  // visible in the first recorded privateView; without it the replay would use default loadouts and diverge (seed 1035).
  const initState = pathRows[0]?.state || {};
  const seat0 = { seat: 0, playerId: pid, name: 'reno', isBot: false, connected: true };
  if (initState.loadout && typeof initState.loadout === 'object' && Object.keys(initState.loadout).length) seat0.loadout = initState.loadout;
  if (initState.ops && typeof initState.ops === 'object' && Object.keys(initState.ops).length) seat0.ops = initState.ops;
  // Lobby skin selections (room.skins) are display-only and are not g.* intents, but every piece in the recorded
  // privateView carries its skin key. Collect [data.chess[id].charId → piece.skin] and give it to the seat, so the
  // rebuilt privateView keeps the same cosmetics (seed 1035) and digest mismatches are not masked by skins.
  const skins = {};
  for (const row of pathRows) {
    const st = row.state;
    if (!st || typeof st !== 'object') continue;
    for (const zone of ['board', 'hand', 'temp']) {
      for (const piece of st[zone] || []) {
        if (!piece || typeof piece.skin !== 'string' || !piece.skin) continue;
        const rec = DATA.chess?.[piece.id];
        if (rec && typeof rec.charId === 'string' && rec.charId) skins[rec.charId] = piece.skin;
      }
    }
  }
  if (Object.keys(skins).length) seat0.skins = skins;
  const seats = [seat0];
  const m = new Match({
    roomCode: manifest.roomCode ?? 'RPLC', mode: 'coop', difficulty: manifest.difficulty ?? 'ABYSS',
    modeId: manifest.modeId ?? 'mode_multi_abyss', aiPicksLast: false, seats, spectators: [], hostId: null,
    seed, matchNo: manifest.matchNo ?? 1, requireCs: false, version: VERSION, data: DATA, log: logger, now: Date.now,
    scheduler: sched, clientCombat: false, verify: 'off',
    send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
  });
  const ps = m.players.get(pid);
  if (!ps) throw new Error(`seed ${seed}: no player ${pid}`);

  const out = {
    schema: 'sp-battle-rebuild/1', seed, version: VERSION, pid, pathSteps: pathRows.length,
    attempt: rec.attemptNo, attemptManifest: rec.manifestFile, attemptsAvailable: rec.attempts,
    seatConfig: { loadout: seat0.loadout ?? {}, ops: seat0.ops ?? {}, skins: seat0.skins ?? {}, standIns: initState.standIns ?? [] },
    startedAt, battles: [], metaLayerEvents: [], equipIntents: [], rounds: [], validation: {}, meta: {},
    _clock: 0, readyClock: {},
  };
  const battles = [];
  const harvestErrors = [];
  let battleSeq = 0;

  // ---- instrument the match -------------------------------------------------------------------------------------
  const origNewBattle = m.newBattle.bind(m);
  m.newBattle = (bopts, extra) => {
    const b = origNewBattle(bopts, extra);
    if (!b || (extra && extra.preview) || (bopts && typeof bopts.fieldId === 'string' && bopts.fieldId.startsWith('r:'))) return b;
    battleSeq++;
    const meta = { index: battleSeq, round: m.round, phase: m.phase, fieldId: b.fieldId ?? bopts?.fieldId ?? null, kind: b.kind ?? bopts?.kind ?? null };
    try { instrumentBattle(b, meta, out, harvestErrors); } catch (e) { harvestErrors.push(`instrument: ${e && e.stack || e}`); }
    return b;
  };

  // meta-phase layer gains: wrap the player's addLayers and remember the dispatcher source stack around EffectDispatcher._call.
  const disp = m.dispatcher;
  if (disp && typeof disp._call === 'function') {
    const origCall = disp._call.bind(disp);
    disp.__spSrc = [];
    disp._call = function patchedCall(ps2, key, handler, hook, source, ev, repeat = 1) {
      const frame = {
        key: key ?? source?.key ?? null,
        kind: source?.kind ?? null, hook: hook ?? null,
        piece: source?.piece ? { uid: source.piece.uid ?? null, id: source.piece.id ?? null, kind: source.piece.kind ?? null } : null,
        holder: source?.holder ? { uid: source.holder.uid ?? null, id: source.holder.id ?? null, kind: source.holder.kind ?? null } : null,
        garrisonId: source?.garrisonId ?? null, where: source?.where ?? null,
        bandId: source?.bandId ?? null, bondId: source?.bondId ?? null,
        pieceItemId: source?.piece?.id ?? null,
      };
      disp.__spSrc.push(frame);
      try { return origCall(ps2, key, handler, hook, source, ev, repeat); }
      finally { disp.__spSrc.pop(); }
    };
  }
  const origAddMeta = ps.addLayers.bind(ps);
  ps.addLayers = function patchedMetaAddLayers(bondId, n, opts = {}) {
    const before = ps.layers[bondId] || 0;
    const added = origAddMeta(bondId, n, opts);
    if (added > 0) {
      const src = disp && Array.isArray(disp.__spSrc) && disp.__spSrc.length ? disp.__spSrc[disp.__spSrc.length - 1] : null;
      out.metaLayerEvents.push({
        seq: out.metaLayerEvents.length, round: m.round, phase: m.phase, bondId, requested: n0(n), added,
        before, after: before + added, reason: opts.reason || '', requireActive: !!opts.requireActive,
            source: src ? JSON.parse(JSON.stringify(src)) : null, atStep: out._curStep ?? null, clock: out._clock ?? null,
      });
    }
    return added;
  };

  // ---- replay ---------------------------------------------------------------------------------------------------
  const validation = out.validation = {
    boundary: [], boundaryOk: 0, boundaryNull: 0, boundaryMismatch: [],
    intentsChecked: 0, intentsDigestOk: 0, intentsDigestMismatch: [], intentRejected: [], skipped: 0,
    readyFrames: [],
  };
  // canonical (first, non-discarded) checkpoint digest per round from the recording
  const canonicalCp = new Map();
  for (const r of rows) {
    if (r.kind === 'checkpoint' && !r.discarded && r.digest && r.round >= 1 && !canonicalCp.has(r.round)) canonicalCp.set(r.round, r);
  }
  const boundarySeen = new Map();
  const checkBoundary = (where) => {
    if (!(m.round >= 1) || (m.phase !== PHASE.PREP && m.phase !== PHASE.SP_DRAFT)) return;
    if (boundarySeen.has(m.round)) return;
    boundarySeen.set(m.round, where);
    const cp = canonicalCp.get(m.round);
    const snap = snapshotState(m, ps);
    if (!cp) { validation.boundaryNull++; validation.boundary.push({ round: m.round, phase: m.phase, where, ok: null, note: 'no recorded checkpoint for this round (hidden round?)' }); return; }
    // digest 比较走 compareCheckpoint：旧录制（digest 含 stats.dmgDealt）按规范化 state 兼容 ±1 舍入；
    // 新录制直接比规范化 digest。
    const ok = compareCheckpoint(cp, snap).ok;
    validation.boundary.push({ round: m.round, phase: m.phase, where, ok, recordedPhase: cp.phase, actualPhase: m.phase,
      recordedLp: cp.summary?.lp ?? null, actualLp: snap.summary?.lp ?? null,
      recordedFunds: cp.summary?.funds ?? null, actualFunds: snap.summary?.funds ?? null,
      recordedDmgDealt: cp.state?.stats?.dmgDealt ?? null, actualFloatDmgDealt: snap.view?.stats ? `raw=${ps.stats.dmgDealt}` : null,
      actualStats: snap.view?.stats ?? null });
    if (ok) validation.boundaryOk++;
    else {
      // diagnose: which part of the digest differed (view keys, rng streams, pool / debt / etc.)
      const viewDiff = [];
      const a = snap.view || {}, e = cp.state || {};
      for (const k of new Set([...Object.keys(a), ...Object.keys(e)])) {
        if (stableStringify(a[k]) !== stableStringify(e[k])) viewDiff.push(k);
      }
      validation.boundaryMismatch.push({
        round: m.round, where, recorded: cp.digest, actual: snap.digest,
        expectedSummary: cp.summary ?? null, actualSummary: snap.summary,
        viewEqual: viewDiff.length === 0, viewDiff,
        recordedState: viewDiff.length ? Object.fromEntries(viewDiff.map((k) => [k, e[k]])) : undefined,
        actualState: viewDiff.length ? Object.fromEntries(viewDiff.map((k) => [k, a[k]])) : undefined,
        actualRng: snap.rng,
      });
    }
  };

  let endedEarly = false;
  try {
    m.start();
    let pumpedCount = 0;
    for (let pi = 0; pi < pathRows.length; pi++) {
      const row = pathRows[pi];
      out._curStep = row.step;
      let guard = 0;
      while (!(m.round === row.round && m.phase === row.phase)) {
        if (m.ended || m.disposed || summary || endedEarly) throw new Error(`replay ended before intent step ${row.step} (${row.t}) @R${row.round} ${row.phase}; now R${m.round} ${m.phase}`);
        if (!sched.runNext()) throw new Error(`replay stalled before intent step ${row.step} (${row.t}) @R${row.round} ${row.phase}; now R${m.round} ${m.phase}`);
        checkBoundary('pump-before-intent');
        if (++guard > 5_000_000 || ++pumpedCount > 50_000_000) throw new Error('replay: callback budget exceeded');
      }
      checkBoundary('before-intent');
      const snap = snapshotState(m, ps);
      validation.intentsChecked++;
      if (row.digest && compareCheckpoint(row, snap).ok) validation.intentsDigestOk++;
      else {
        const viewDiff = [];
        const a = snap.view || {}, e = row.state || {};
        for (const k of new Set([...Object.keys(a), ...Object.keys(e)])) {
          if (stableStringify(a[k]) !== stableStringify(e[k])) viewDiff.push(k);
        }
        validation.intentsDigestMismatch.push({
          step: row.step, t: row.t, round: row.round, phase: row.phase, recorded: row.digest ?? null, actual: snap.digest,
          viewDiff, recordedStats: viewDiff.includes('stats') ? e.stats : undefined, actualStats: viewDiff.includes('stats') ? a.stats : undefined,
        });
      }
      if (row.t === 'g.ready' && row.args && row.args.ready === true) {
        const itemIds = (its) => (its ?? []).map((it) => (typeof it === 'string' ? it : it?.id)).filter(Boolean);
        validation.readyFrames.push({
          round: row.round, step: row.step, lp: snap.summary?.lp ?? null, funds: snap.summary?.funds ?? null,
          board: (row.state?.board ?? []).map((p) => ({ uid: p.uid, id: p.id, row: p.row, col: p.col, dir: p.dir ?? null, items: itemIds(p.items), golden: !!p.golden })),
          hand: (row.state?.hand ?? []).filter(Boolean).map((p) => ({ uid: p.uid, id: p.id, kind: p.kind ?? null, golden: !!p.golden, items: itemIds(p.items) })),
          temp: (row.state?.temp ?? []).filter(Boolean).map((p) => ({ uid: p.uid, id: p.id, kind: p.kind ?? null, golden: !!p.golden, items: itemIds(p.items) })),
          bonds: (row.state?.bonds ?? []).map((bb) => ({ bondId: bb.bondId, count: bb.count, active: !!bb.active, tier: bb.tier, layers: bb.layers })),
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
          round: row.round, phase: row.phase, step: row.step,
          itemUid: row.args.itemUid ?? null, itemId: item?.id ?? null, itemName: item ? (DATA.items?.[item.id]?.name ?? item.id) : null,
          targetUid: row.args.targetUid ?? null, targetId: target?.id ?? null,
          targetName: target ? (chessName(target.id) ?? target.id) : null,
          replaceUid: row.args.replaceUid ?? null,
          replaceItemId: row.args.replaceUid != null ? (byUid.get(row.args.replaceUid)?.id ?? null) : null,
        });
      }
      if (SKIP_TYPES.has(row.t)) { validation.skipped++; continue; }
      if (!row.msg || typeof row.msg.t !== 'string') throw new Error(`row without msg at step ${row.step}`);
      out._clock += 1;
      if (row.t === 'g.ready' && row.args && row.args.ready === true && out.readyClock[row.round] === undefined) out.readyClock[row.round] = out._clock - 1;
      const res = m._handle(ps, row.msg);
      if (res && typeof res === 'object' && res.error) {
        validation.intentRejected.push({ step: row.step, t: row.t, error: res.error, detail: res.detail ?? null });
        throw new Error(`replay rejected ${row.t} @R${row.round} ${row.phase} step ${row.step}: ${res.error}${res.detail ? ` (${res.detail})` : ''}`);
      }
    }
    // run out the rest (final settle / result)
    let guard = 0;
    while (!summary && !m.ended && !m.disposed) {
      if (!sched.runNext()) break;
      checkBoundary('pump-after-last-intent');
      if (++guard > 5_000_000) throw new Error('replay: callback budget exceeded after last intent');
    }
    checkBoundary('after-replay');
  } catch (e) {
    endedEarly = true;
    out.error = String(e && e.stack || e);
  }
  out._curStep = null;

  // ---- harvest battles -------------------------------------------------------------------------------------------
  for (const b of battles) {
    // finalize the record (stats may have grown after result() was first called? no further steps after finished)
    out.battles.push(b.record);
  }

  // ---- compare with manifest outcome ----------------------------------------------------------------------------
  const mo = manifest.outcome || {};
  const mp = mo.players?.[0] || {};
  const psNow = ps;
  let layersTotal = 0, layersActive = 0;
  const bondsFinal = {};
  for (const [bid, n] of Object.entries(psNow.layers || {})) {
    if (!(n > 0)) continue;
    bondsFinal[bid] = n;
    layersTotal += n;
    if (psNow.bonds?.[bid]?.active) layersActive += n;
  }
  const psStats = {
    dmgDealt: Math.round(psNow.stats.dmgDealt), kills: psNow.stats.kills, leaks: psNow.stats.leaks, gold: psNow.stats.gold,
    refreshes: psNow.stats.refreshes, merges: psNow.stats.merges, itemsEquipped: psNow.stats.itemsEquipped,
    bossDamage: Math.round(psNow.stats.bossDamage), activatedLayers: layersActive, lpLost: psNow.stats.lpLost,
    perfectRounds: psNow.stats.perfectRounds, healing: psNow.stats.healing ?? null,
  };
  const outcomeChecks = [];
  const cmp = (label, actual, recorded) => outcomeChecks.push({ label, actual, recorded, ok: recorded === undefined ? null : actual === recorded });
  cmp('victory', !!(summary && summary.victory), mo.victory);
  cmp('roundsPassed', summary?.roundsPassed ?? null, mo.roundsPassed);
  cmp('teamLp', summary?.teamLp ?? null, mo.teamLp);
  cmp('stageId', summary?.stageId ?? null, mo.stageId);
  cmp('bossId', summary?.bossId ?? null, mo.bossId);
  cmp('hiddenReached', !!(summary && summary.hiddenReached), mo.hiddenReached);
  cmp('reason', summary?.reason ?? null, mo.reason);
  cmp('modeId', summary?.modeId ?? null, mo.modeId);
  cmp('difficulty', summary?.difficulty ?? null, mo.difficulty);
  for (const k of ['dmgDealt', 'kills', 'leaks', 'gold', 'refreshes', 'merges', 'itemsEquipped', 'bossDamage', 'activatedLayers', 'lpLost', 'perfectRounds']) {
    cmp(`stats.${k}`, psStats[k], mp.stats?.[k]);
  }
  cmp('manifest.final.round', m.round, manifest.final?.round);
  cmp('manifest.final.phase', m.phase, manifest.final?.phase);
  cmp('battleCount', out.battles.length, 14);

  out.validation.outcome = outcomeChecks;
  out.validation.outcomeOk = outcomeChecks.filter((c) => c.ok === true).length;
  out.validation.outcomeChecked = outcomeChecks.filter((c) => c.ok !== null).length;
  out.validation.matchErrors = matchErrors.slice(0, 50);
  out.validation.harvestErrors = harvestErrors.slice(0, 20);
  out.validation.endedEarly = endedEarly;
  out.validation.summary = summary ? { victory: summary.victory, roundsPassed: summary.roundsPassed, teamLp: summary.teamLp, stageId: summary.stageId, bossId: summary.bossId, reason: summary.reason } : null;

  out.meta = {
    bondsFinal: Object.fromEntries(Object.entries(bondsFinal).sort((a, b) => b[1] - a[1])),
    layersTotal, layersActive, stats: psStats,
    outcome: { victory: !!(summary && summary.victory), roundsPassed: summary?.roundsPassed ?? null, teamLp: summary?.teamLp ?? null, stageId: summary?.stageId ?? null, bossId: summary?.bossId ?? null },
  };

  // round board frames from the recorded ready intents (fallback: finals.jsonl)
  out.readyFrames = validation.readyFrames;
  if (!out.readyFrames.length && finals.length) {
    const itemIds = (its) => (its ?? []).map((it) => (typeof it === 'string' ? it : it?.id)).filter(Boolean);
    out.readyFrames = finals.map((f) => ({
      round: f.round, step: f.readyStep ?? null, funds: f.funds ?? null,
      board: (f.finalBoard ?? []).map((p) => ({ uid: p.uid, id: p.id, row: p.row, col: p.col, dir: p.dir ?? null, items: itemIds(p.items), golden: !!p.golden })),
      hand: (f.hand ?? []).filter(Boolean).map((p) => ({ uid: p.uid, id: p.id, kind: p.kind ?? null, golden: !!p.golden, items: itemIds(p.items) })),
      temp: (f.temp ?? []).filter(Boolean).map((p) => ({ uid: p.uid, id: p.id, kind: p.kind ?? null, golden: !!p.golden, items: itemIds(p.items) })),
      bonds: (f.bonds ?? []).map((bb) => ({ bondId: bb.bondId, count: bb.count, active: !!bb.active, tier: bb.tier, layers: bb.layers })),
    }));
  }
  out.finals = finals.length;
  buildAggregates(out, DATA);

  try { m.dispose(); } catch { /* ignore */ }
  try { sched.dispose(); } catch { /* ignore */ }
  return out;

  // =================================================================================================================
  function instrumentBattle(b, meta, outObj, errors) {
    const state = { layerLog: [], dmgByType: new Map(), healByKind: new Map(), harvested: false, record: null };
    b.__spRB = state;
    const origAdd = b.addLayers;
    b.addLayers = function patchedBattleAddLayers(playerId, bondId, n, reason = '', opts = {}) {
      const added = origAdd.apply(this, arguments);
      if (n0(n) > 0) {
        state.layerLog.push({
          playerId, bondId, requested: n0(n), added: n0(added), reason: reason || '',
              source: unitRef(opts && opts.source), t: r4(b.time), clock: outObj._clock ?? null,
        });
      }
      return added;
    };
    // actual HP changes: damage dealt by credit + damage type; healing by source and kind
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
          const rp = r?.perPlayer?.[pid] || null;
          const perPlayer = {};
          for (const [id, pp] of Object.entries(r?.perPlayer || {})) {
            perPlayer[id] = {
              killed: pp.killed, total: pp.total, perfect: !!pp.perfect, layerGains: { ...(pp.layerGains || {}) },
              tempLayerGains: { ...(pp.tempLayerGains || {}) }, coins: r4(pp.coins), damageDealt: r4(pp.damageDealt),
              bossDamage: r4(pp.bossDamage), healingDone: r4(pp.healingDone), deaths: pp.deaths ?? 0,
              leaked: (pp.leaked || []).map((l) => ({ enemyKey: l.enemyKey, count: l.count ?? null, counted: l.counted !== false, boss: !!l.boss, lpr: l.lpr ?? null, tag: l.tag ?? null })),
            };
          }
          const record = {
            index: meta.index, round: meta.round, phaseAtCreate: meta.phase, kind: b.kind ?? meta.kind, fieldId: b.fieldId ?? meta.fieldId,
            battleSeed: b.seed, timeLimit: Number.isFinite(b.timeLimit) ? b.timeLimit : 'Infinity', time: r4(b.time),
            finished: !!b.finished, reason: b.reason ?? r?.reason ?? null,
            killed: b.killed ?? null, total: b.total ?? null, leakedCount: b.leakedCount ?? null, resolved: b.resolved ?? null,
            result: r ? { killed: r.killed ?? null, total: r.total ?? null, time: r4(r.time), reason: r.reason ?? null, errors: r.errors ?? 0 } : null,
            perPlayer, units, layerLog: state.layerLog,
          };
          state.record = record;
        } catch (e) { errors.push(`harvest: ${e && e.stack || e}`); }
      }
      return r;
    };

    // ensure the record exists even if result() is never called (record a partial one at the end in the caller)
    battles.push({
      get record() {
        if (!state.record) {
          try { b.result(); } catch { /* ignore */ }
          if (!state.record) state.record = { index: meta.index, round: meta.round, kind: b.kind ?? meta.kind, fieldId: b.fieldId ?? meta.fieldId, error: 'battle.result() was never called', finished: !!b.finished, time: r4(b.time), reason: b.reason ?? null, units: [], layerLog: state.layerLog };
        }
        return state.record;
      },
    });
  }
}

// ---- run -----------------------------------------------------------------------------------------------------------
fs.mkdirSync(OUT, { recursive: true });
const results = [];
for (const seed of SEEDS) {
  const t0 = Date.now();
  let res;
  try { res = replaySeed(seed); }
  catch (e) { console.error(`seed ${seed}: FAILED ${e && e.stack || e}`); process.exitCode = 1; continue; }
  results.push(res);
  const file = path.join(OUT, `seed-${seed}.json`);
  fs.writeFileSync(file, JSON.stringify(res, null, 2) + '\n');
  log(`seed ${seed}: attempt-${res.attempt} (${res.attemptManifest}), ${res.battles.length} battles, ${Date.now() - t0} ms, wrote ${file}`);
  log(`  verification: boundary ${res.validation.boundaryOk}/${res.validation.boundary.length - res.validation.boundaryNull} ok, intent digests ${res.validation.intentsDigestOk}/${res.validation.intentsChecked}, outcome ${res.validation.outcomeOk}/${res.validation.outcomeChecked}`);
  if (res.error) log(`  ERROR: ${String(res.error).split('\n')[0]}`);
  for (const b of res.validation.boundaryMismatch) log(`  boundary mismatch R${b.round}: viewDiff=${b.viewDiff.join(',')} expectedStats=${JSON.stringify(b.recordedState?.stats)} actualStats=${JSON.stringify(b.actualState?.stats)}`);
  const mr = [...new Set(res.validation.intentsDigestMismatch.map((x) => x.round))];
  if (mr.length) log(`  intent digest mismatches: ${res.validation.intentsDigestMismatch.length} in rounds ${mr.join(',')} (viewDiff: ${[...new Set(res.validation.intentsDigestMismatch.map((x) => x.viewDiff.join(',')))].join('; ')})`);
  log(`  layers: ledger=${res.layerLedger.reconciles} layerLog=${res.validation.layerLogReconciles} timeline=${res.validation.layerTimelineOk}/${res.validation.layerTimelineCount}`);
  for (const c of (res.validation.outcome || []).filter((x) => x.ok === false)) log('  outcome diff', JSON.stringify(c));
}
// summary file
const summary = {
  schema: 'sp-battle-rebuild-summary/1', generatedAt: new Date().toISOString(), version: VERSION,
  seeds: results.map((r) => ({
    seed: r.seed, attempt: r.attempt, attemptManifest: r.attemptManifest, attemptsAvailable: r.availableAttempts ?? r.attemptsAvailable,
    file: `seed-${r.seed}.json`, battles: r.battles.length, meta: r.meta,
    layerLedger: {
      finalBonds: r.layerLedger.finalBonds, finalTotal: r.layerLedger.finalTotal, finalActive: r.layerLedger.finalActive,
      battleTotal: r.layerLedger.battleTotal, metaTotal: r.layerLedger.metaTotal, attributed: r.layerLedger.attributed,
      unattributed: r.layerLedger.unattributed, byBond: r.layerLedger.byBond, byCategory: r.layerLedger.byCategory,
      reconciles: r.layerLedger.reconciles,
    },
    tops: r.tops,
    tokens: r.tokenTotals,
    validation: {
      boundaryOk: r.validation.boundaryOk, boundaryCount: r.validation.boundary.length, boundaryNull: r.validation.boundaryNull,
      intentDigestsOk: r.validation.intentsDigestOk, intentsChecked: r.validation.intentsChecked, skipped: r.validation.skipped,
      outcomeOk: r.validation.outcomeOk, outcomeChecked: r.validation.outcomeChecked, endedEarly: !!r.validation.endedEarly,
      boundaryMismatch: r.validation.boundaryMismatch.map((b) => ({ round: b.round, viewDiff: b.viewDiff, viewEqual: b.viewEqual, expected: b.recordedState?.stats ?? null, actual: b.actualState?.stats ?? null })),
      intentMismatchRounds: [...new Set(r.validation.intentsDigestMismatch.map((x) => x.round))],
      intentMismatchViewDiffs: [...new Set(r.validation.intentsDigestMismatch.map((x) => x.viewDiff.join(',')))],
      intentMismatchOnlyDmgDealt: r.validation.intentsDigestMismatch.every((x) => x.viewDiff.length === 1 && x.viewDiff[0] === 'stats'
        && Object.keys(x.recordedStats || {}).every((k) => k === 'dmgDealt' || (x.recordedStats || {})[k] === (x.actualStats || {})[k])),
      boundaryMismatchOnlyStats: r.validation.boundaryMismatch.every((b) => b.viewDiff.length === 1 && b.viewDiff[0] === 'stats'),
      layerLogReconciles: r.validation.layerLogReconciles, layerLedgerReconciles: r.validation.layerLedgerReconciles,
      layerTimelineOk: r.validation.layerTimelineOk, layerTimelineCount: r.validation.layerTimelineCount,
      unitDmgSum: r.validation.unitDmgSum, tokenDmgTotal: r.validation.tokenDamage.tokenDmgTotal,
      playerDamageRaw: r.validation.playerDamageRaw, playerDamageRoundedPerRound: r.validation.playerDamageRoundedPerRound,
      error: r.error ? String(r.error).slice(0, 400) : null,
    },
  })),
};
fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
log('wrote', path.join(OUT, 'summary.json'));
