// tools/ai/rl/rl-layout-env.mjs — single-round layout bandit environment for the RL layout prototype.
//
// One `StateEnv` = one (seed, round) replayed from the human recording up to (excluding) that round's `g.ready`, i.e. the
// live Match/PlayerState the human pressed Ready on. All rollouts of that state share the replayed Match; a rollout
// builds a candidate board and fights it with the *same* Battle the engine would run for that round:
//   m._normalOpts(ps, { preview: true, board })  →  m.newBattle(opts, { preview: true })  →  step() to the end
// This is the rehearsal path the legacy planner itself uses (`createRehearsalJob`), only with the board handed in
// directly instead of produced by planLayout. It does not touch server/** and it does not mutate the live board.
//
// A layout = placements: [{ uid, row, col, dir }] (chess only). Chess pieces of the state that are not placed stay
// off the field (hand/bench). Summons (tokens) of the recorded board are kept on their recorded tile when that tile is
// free and their owner is still fielded; they are not part of the action.
//
// Usage (bench / verification):
//   node tools/ai/rl/rl-layout-env.mjs --bench --seeds 1011,1012 --rounds 2,8,13
// Usage (persistent worker, JSONL on stdin/stdout):
//   node tools/ai/rl/rl-layout-env.mjs --serve --seeds 1011,... [--rounds 2,...,13] [--only 0,3,5] [--out states.json]

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '../../..');
export const VERSION = 'act3autochess@V3_1_1';
export const DIRS = ['UP', 'RIGHT', 'DOWN', 'LEFT'];

// Optional teacher-label overrides produced by accepted layout-lab attempts.  The raw
// browser-recorder replay stays untouched; only env.human.placements used as the BC
// selection/position/direction target is replaced for matching (seed, round) states.
const TEACHER_OVERRIDES_PATH = process.env.SP_TEACHER_OVERRIDES
  || path.join(HERE, 'layout_min', 'teacher-overrides.json');
let TEACHER_OVERRIDES = {};
try {
  const j = JSON.parse(fs.readFileSync(TEACHER_OVERRIDES_PATH, 'utf8'));
  TEACHER_OVERRIDES = j && typeof j.entries === 'object' ? j.entries : {};
} catch { /* no override file: original human labels */ }
const SKIP_TYPES = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause']);
const quietLog = { info() {}, debug() {}, warn() {}, error() {} };

let ENGINE = null;
export async function initEngine() {
  if (ENGINE) return ENGINE;
  const { getVersionData, setData } = await import('../../../server/data.js');
  const { installOfficialBounds, officialBoundsOf } = await import('../../../shared/plugins/officialBounds.js');
  const DATA = getVersionData(VERSION, { log: quietLog });
  setData(DATA);
  installOfficialBounds(officialBoundsOf(DATA));
  const { Match } = await import('../../../server/match/Match.js');
  const { PHASE } = await import('../../../shared/constants.js');
  const { PacedScheduler } = await import('./lab/clock.mjs');
  const { rehearsalCap } = await import('../../../server/sim/rehearsal.js');
  ENGINE = { DATA, Match, PHASE, PacedScheduler, rehearsalCap };
  return ENGINE;
}

export function readRecord(seed) {
  const dir = path.join(HERE, 'out', 'browser-recorder', `seed-${seed}`);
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
    return { manifest, pathRows, attemptNo, discarded: manifest.discarded === true, status: manifest.status ?? null };
  }).sort((a, b) => a.attemptNo - b.attemptNo);
  let picked = [...loaded].reverse().find((c) => !c.discarded && c.status === 'ended' && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded);
  if (!picked) throw new Error(`seed ${seed}: no usable attempt`);
  for (let i = 0; i < picked.pathRows.length; i++) if (picked.pathRows[i].step !== i) throw new Error(`seed ${seed}: retained path step gap at ${i}`);
  return { manifest: picked.manifest, pathRows: picked.pathRows, attemptNo: picked.attemptNo };
}

export function buildOpts(seed, rec, E) {
  const { manifest, pathRows } = rec;
  const pid = manifest.outcome?.players?.[0]?.playerId ?? pathRows[0]?.state?.playerId;
  const initState = pathRows[0]?.state || {};
  const seat0 = { seat: 0, playerId: pid, name: 'reno', isBot: false, connected: true };
  if (initState.loadout && typeof initState.loadout === 'object' && Object.keys(initState.loadout).length) seat0.loadout = initState.loadout;
  if (initState.ops && typeof initState.ops === 'object' && Object.keys(initState.ops).length) seat0.ops = initState.ops;
  const skins = {};
  for (const row of pathRows) {
    const st = row.state;
    if (!st || typeof st !== 'object') continue;
    for (const zone of ['board', 'hand', 'temp']) for (const piece of st[zone] || []) {
      if (!piece || typeof piece.skin !== 'string' || !piece.skin) continue;
      const r = E.DATA.chess?.[piece.id];
      if (r && typeof r.charId === 'string' && r.charId) skins[r.charId] = piece.skin;
    }
  }
  if (Object.keys(skins).length) seat0.skins = skins;
  return {
    pid,
    base: {
      roomCode: manifest.roomCode ?? 'RPLC', mode: 'coop', difficulty: manifest.difficulty ?? 'ABYSS',
      modeId: manifest.modeId ?? 'mode_multi_abyss', aiPicksLast: false, seats: [seat0], spectators: [], hostId: null,
      seed, matchNo: manifest.matchNo ?? 1, requireCs: false, version: VERSION, data: E.DATA,
      log: quietLog, now: Date.now, clientCombat: false, verify: 'off',
      send: () => true, broadcast: () => {}, onEnd: () => {},
    },
    startedAt: Number(manifest.startedAt) || 1,
  };
}

/** Replay `prefix` accepted intents on a fresh Match and stop right after the last one (round R PREP, pre-ready). */
export function replayPrefix(ctx, prefix, E) {
  const sched = new E.PacedScheduler({ start: ctx.startedAt, instantCombat: true });
  let ended = null;
  const m = new E.Match({ ...ctx.base, scheduler: sched, onEnd: (s) => { ended = s; } });
  const ps = m.players.get(ctx.pid);
  m.start();
  for (const row of prefix) {
    while (!(m.round === row.round && m.phase === row.phase)) {
      if (m.ended || ended || m.disposed) throw new Error(`replay ended before ${row.t} @R${row.round} ${row.phase} (now R${m.round} ${m.phase})`);
      if (!sched.runNext()) throw new Error(`replay stalled before ${row.t} @R${row.round} ${row.phase} (now R${m.round} ${m.phase})`);
    }
    if (SKIP_TYPES.has(row.t)) continue;
    const res = m._handle(ps, row.msg);
    if (res && typeof res === 'object' && res.error) throw new Error(`rejected ${row.t} @R${row.round}: ${res.error}`);
  }
  return { m, sched, ps };
}

const keyOf = (r, c) => `${r},${c}`;
const dirOk = (d) => (DIRS.includes(d) ? d : 'RIGHT');

/**
 * Build one StateEnv. `baseBoard` keeps the recorded tokens (summons); the recorded chess are the action's pieces.
 * Returns a plain serialisable `spec` (for the Python policy) and the live env object.
 */
export function makeStateEnv(seed, round, rec, ctx, E) {
  const readyRow = rec.pathRows.find((r) => r.t === 'g.ready' && r.round === round);
  if (!readyRow) return null;
  const prefix = rec.pathRows.filter((r) => r.round < round || (r.round === round && r.step < readyRow.step));
  const t0 = performance.now();
  const { m, sched, ps } = replayPrefix(ctx, prefix, E);
  // Advance through the human's Ready: maybeEndPrep → endPrep (resolveTemp, onPrepEnd effects, ps.endPrep) →
  // startCombat (onBattleStart on the live seat, the round's real Battle is constructed). Stop before the runner steps
  // that battle; we only use the live state it left behind. This is the state the recorded `humanFight` fought from.
  const rr = m._handle(ps, readyRow.msg);
  if (rr && typeof rr === 'object' && rr.error) throw new Error(`g.ready rejected @${seed} R${round}: ${rr.error}`);
  let guard = 0;
  while (m.phase !== E.PHASE.COMBAT && m.phase !== E.PHASE.SETTLE && m.phase !== E.PHASE.RESULT && !m.ended && guard++ < 200000) {
    if (!sched.runNext()) break;
  }
  if (m.phase !== E.PHASE.COMBAT) throw new Error(`seed ${seed} R${round}: did not reach COMBAT (phase ${m.phase})`);
  const replayMs = performance.now() - t0;
  const gd = ps.gd || m.gd;
  // ---- roster: recorded board chess (human layout) + hand/temp chess (available to field) ----
  const pieces = [];
  for (const [key, p] of ps.board) {
    if (p.kind !== 'chess') continue;
    const comma = String(key).indexOf(',');
    pieces.push({ uid: p.uid, id: p.id, base: gd.baseIdOf(p.id), zone: 'board', key,
      row: Number(String(key).slice(0, comma)), col: Number(String(key).slice(comma + 1)), dir: dirOk(p.dir), golden: !!gd.isGolden(p.id) });
  }
  for (const zone of ['hand', 'temp']) for (const p of (zone === 'hand' ? ps.hand : ps.temp)) {
    if (p && p.kind === 'chess') pieces.push({ uid: p.uid, id: p.id, base: gd.baseIdOf(p.id), zone, key: null, row: null, col: null, dir: dirOk(p.dir), golden: !!gd.isGolden(p.id) });
  }
  pieces.sort((a, b) => a.uid - b.uid);
  // ---- legal (tile, dir) options per piece from the engine's own placement check ----
  ps.deployMap();
  const liveByUid = new Map();
  for (const [key, p] of ps.board) liveByUid.set(p.uid, { piece: p, key });
  for (const p of ps.hand) if (p && p.kind === 'chess') liveByUid.set(p.uid, { piece: p, key: null });
  for (const p of ps.temp) if (p && p.kind === 'chess') liveByUid.set(p.uid, { piece: p, key: null });
  const tiles = [];
  for (const pc of pieces) {
    const live = liveByUid.get(pc.uid).piece;
    const opts = [];
    for (let r = 9; r <= 12; r++) for (let c = 2; c <= 10; c++) {
      let legal = false;
      try { legal = !!ps._legal(live, r, c); } catch { legal = false; }
      if (legal) opts.push([r, c]);
    }
    pc.tiles = opts;
  }
  const tokens = [];
  for (const [key, p] of ps.board) if (p.kind === 'token') {
    const comma = String(key).indexOf(',');
    tokens.push({ uid: p.uid, id: p.id, ownerUid: p.ownerUid, row: Number(String(key).slice(0, comma)), col: Number(String(key).slice(comma + 1)), dir: dirOk(p.dir) });
  }
  const cap = ps.deployCap;
  const humanOriginal = pieces.filter((p) => p.zone === 'board').map((p) => ({ uid: p.uid, row: p.row, col: p.col, dir: p.dir }));
  let humanPlacements = humanOriginal;
  let teacherOverride = false;
  const ov = TEACHER_OVERRIDES[`${seed}:${round}`];
  if (ov && Array.isArray(ov.placements) && ov.placements.length) {
    const pieceByUid = new Map(pieces.map((p) => [Number(p.uid), p]));
    const applied = [];
    for (const p of ov.placements) {
      const piece = pieceByUid.get(Number(p.uid));
      if (!piece || !Number.isFinite(Number(p.row)) || !Number.isFinite(Number(p.col))) continue;
      applied.push({ uid: piece.uid, row: Number(p.row), col: Number(p.col), dir: dirOk(p.dir) });
    }
    if (applied.length) { humanPlacements = applied; teacherOverride = true; }
  }
  const env = {
    seed, round, pid: ctx.pid, m, sched, ps, gd, cap,
    human: { placements: humanPlacements },
    humanOriginal: { placements: humanOriginal },
    teacherOverride,
    tokens, pieces, replayMs, readyMsg: readyRow.msg,
  };
  const spec = {
    seed, round, cap, replayMs: Math.round(replayMs * 10) / 10,
    deploy: pieces.filter((p) => p.zone === 'board').length,
    hand: pieces.filter((p) => p.zone !== 'board').length,
    pieces: pieces.map((p) => ({ uid: p.uid, id: p.id, base: p.base, zone: p.zone, golden: p.golden, row: p.row, col: p.col, dir: p.dir, ntiles: p.tiles.length })),
    tokens,
    wave: m.wave ? { timeLimit: m.wave.timeLimit, spawns: (m.wave.spawns || []).length, templateId: m.wave.templateId } : null,
  };
  return { env, spec };
}

/** Full per-piece candidate list for the policy: `options[i]` = [[row,col,dir]...] for pieces[i], plus a bench option. */
export function actionSpec(env) {
  return env.pieces.map((pc) => {
    const out = [];
    for (const [r, c] of pc.tiles) for (const d of DIRS) out.push([r, c, d]);
    return { uid: pc.uid, id: pc.id, zone: pc.zone, options: out };
  });
}

/** Build a preview board Map for `placements` on top of the state's recorded board (tokens kept when legal-ish/free). */
export function buildBoard(env, placements) {
  const board = new Map();
  const byUid = new Map(env.pieces.map((pc) => [pc.uid, pc]));
  const livePieces = new Map();
  for (const [key, p] of env.ps.board) if (p.kind === 'chess') livePieces.set(p.uid, p);
  for (const zone of [env.ps.hand, env.ps.temp]) for (const p of zone) if (p && p.kind === 'chess') livePieces.set(p.uid, p);
  const used = new Set();
  const placed = new Set();
  for (const pl of placements || []) {
    const pc = byUid.get(pl.uid);
    if (!pc) throw new Error(`unknown uid ${pl.uid}`);
        if (used.has(pl.uid)) throw new Error(`duplicate uid ${pl.uid}`);
    const r = Number(pl.row), c = Number(pl.col);
    if (!Number.isInteger(r) || !Number.isInteger(c)) throw new Error(`bad tile for uid ${pl.uid}`);
    const key = keyOf(r, c);
    if (!pc.tiles.some(([tr, tc]) => tr === r && tc === c)) throw new Error(`illegal tile ${key} for uid ${pl.uid} (${pc.id})`);
    if (board.has(key)) throw new Error(`tile ${key} already taken`);
    const src = livePieces.get(pl.uid);
    const piece = { ...src, dir: dirOk(pl.dir) };
    board.set(key, piece);
    used.add(pl.uid);
    placed.add(pl.uid);
  }
  for (const t of env.tokens) {
    if (t.ownerUid != null && !placed.has(t.ownerUid)) continue;
    const key = keyOf(t.row, t.col);
    if (board.has(key)) continue;
    const tok = env.ps.board.get(key);
    if (tok && tok.kind === 'token') board.set(key, tok);
  }
  return board;
}

/** Run one battle for a layout. Returns the metrics and wall time. */
export function rollout(env, placements, { ticks = null, makeSpec = true } = {}) {
  const t0 = performance.now();
  const board = buildBoard(env, placements);
  const opts = env.m._normalOpts(env.ps, { preview: true, board });
  const battle = env.m.newBattle(opts, { preview: true });
  const cap = ticks || Math.ceil(((Number(env.m.wave && env.m.wave.timeLimit) || 60) + 5) * 30);
  let steps = 0;
  try {
    while (!battle.finished && steps < cap) { battle.step(); steps++; }
    if (!battle.finished) battle.forceEnd('timeout');
  } catch (e) {
    return { error: String(e && e.stack || e), ms: performance.now() - t0 };
  }
  const r = battle.result();
  const pp = r && r.perPlayer && r.perPlayer[env.pid];
  const gains = pp && pp.layerGains && typeof pp.layerGains === 'object' ? pp.layerGains : {};
  const leaked = (pp && pp.leaked || []).filter((l) => l.counted !== false);
  const out = {
    leaks: leaked.length, killed: pp ? pp.killed ?? null : null, total: pp ? pp.total ?? null : null,
    perfect: pp ? !!pp.perfect : null,
    layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0), layerGains: gains,
    damageDealt: pp ? pp.damageDealt ?? null : null, coins: pp ? pp.coins ?? null : null,
    bossDamage: pp ? pp.bossDamage ?? 0 : 0,
    ticks: steps, reason: battle.reason ?? r?.reason ?? null, finished: !!battle.finished,
    ms: performance.now() - t0,
  };
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// CLI: --bench (throughput + equivalence), --serve (persistent JSONL worker)
// ---------------------------------------------------------------------------------------------------------------
function parseArgs(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return opt;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  const E = await initEngine();
  const seeds = opt.seeds ? String(opt.seeds).split(',').map(Number) : [1011, 1012, 1018, 1025, 1035, 1036, 1037, 1080];
  const rounds = opt.rounds ? String(opt.rounds).split(',').map(Number) : [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
  const tStart = performance.now();

  if (opt.bench) {
    // Equivalent to the recorded final board: compare the preview battle against the human-vs-legacy result JSON.
    const ref = JSON.parse(fs.readFileSync(path.join(HERE, 'out', 'human-vs-legacy-layout', 'result-8x12.json'), 'utf8'));
    const refBy = new Map(ref.states.map((s) => [`${s.seed}:${s.round}`, s]));
    let n = 0, nOk = 0, nLegOk = 0;
    const ms = [], replay = [];
    for (const seed of seeds) {
      const rec = readRecord(seed);
      const ctx = buildOpts(seed, rec, E);
      for (const round of rounds) {
        if (!rec.pathRows.some((r) => r.t === 'g.ready' && r.round === round)) continue;
        const { env } = makeStateEnv(seed, round, rec, ctx, E);
        replay.push(env.replayMs);
        const refS = refBy.get(`${seed}:${round}`);
        // human layout, repeated 3× for timing
        let res = null;
        for (let k = 0; k < 3; k++) res = rollout(env, env.human.placements);
        if (k0(refS, env, res)) nOk++;
        const refLeg = refS && refS.legacy && refS.legacy.chess ? refS.legacy.chess.map((p) => ({ uid: p.uid, row: p.row, col: p.col, dir: p.dir })) : null;
        if (refLeg) {
          let lr = rollout(env, refLeg);
          if (refS.legacyFight && lr && Math.abs((lr.leaks ?? -1) - refS.legacyFight.leaks) < 1e-9 && Math.abs((lr.damageDealt ?? 0) - (refS.legacyFight.damageDealt ?? 0)) < 0.5 && Math.abs(lr.layerGainSum - refS.legacyFight.layerGainSum) < 1e-6) nLegOk++;
          else if (n < 5) console.log(`MISMATCH legacy ${seed} R${round}: got leaks=${lr.leaks} dmg=${lr.damageDealt} gains=${lr.layerGainSum} want ${JSON.stringify(refS.legacyFight && { leaks: refS.legacyFight.leaks, dmg: refS.legacyFight.damageDealt, gains: refS.legacyFight.layerGainSum })}`);
        }
        ms.push(res.ms);
        n++;
        const p = [...replay].sort((a, b) => a - b);
        if (n % 16 === 0) console.error(`bench ${n} states ... median battle ${ms.slice().sort((a,b)=>a-b)[Math.floor(ms.length/2)].toFixed(1)} ms`);
        env.m.dispose(); env.sched.dispose();
      }
    }
    const q = (a, f) => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(s.length * f))]; };
    console.log(`bench states=${n} totalMs=${(performance.now() - tStart).toFixed(0)}`);
    console.log(`battle ms: p10=${q(ms, .1).toFixed(1)} median=${q(ms, .5).toFixed(1)} p90=${q(ms, .9).toFixed(1)} max=${q(ms, 1).toFixed(1)} mean=${(ms.reduce((a, b) => a + b, 0) / ms.length).toFixed(1)}`);
    console.log(`replay ms: median=${q(replay, .5).toFixed(1)} max=${q(replay, 1).toFixed(1)}`);
    console.log(`human-layout preview == recorded fight: ${nOk}/${n}`);
    console.log(`legacy-layout preview == recorded fight: ${nLegOk}/${n}`);
    return;
  }

  function k0(refS, env, res) {
    if (!refS || !refS.humanFight || !res) return false;
    return Math.abs((res.leaks ?? -1) - refS.humanFight.leaks) < 1e-9 && Math.abs((res.damageDealt ?? 0) - (refS.humanFight.damageDealt ?? 0)) < 0.5 && Math.abs(res.layerGainSum - refS.humanFight.layerGainSum) < 1e-6 && (res.killed ?? -1) === (refS.humanFight.killed ?? -2);
  }

  if (opt.serve) {
    const only = opt.only ? String(opt.only).split(',').map(Number) : null;
    const envs = [];
    const states = [];
    let globalIdx = -1;
    for (const seed of seeds) {
      let rec, ctx;
      try { rec = readRecord(seed); ctx = buildOpts(seed, rec, E); } catch (e) { console.error(`skip seed ${seed}: ${e.message}`); continue; }
      for (const round of rounds) {
        globalIdx++;
        if (only && !only.includes(globalIdx)) continue;
        let made;
        try { made = makeStateEnv(seed, round, rec, ctx, E); } catch (e) { console.error(`skip ${seed} R${round}: ${e.message}`); continue; }
        if (!made) continue;
        envs.push({ ...made.env, seed, round, idx: globalIdx });
        if (made.env.m.wave == null) console.error(`warn: ${seed} R${round} has no wave`);
        states.push({
          idx: globalIdx, seed, round, cap: made.env.cap, replayMs: Math.round(made.env.replayMs * 10) / 10,
          pieces: made.env.pieces.map((pc) => ({ uid: pc.uid, id: pc.id, base: pc.base, zone: pc.zone, golden: pc.golden, row: pc.row, col: pc.col, dir: pc.dir,
            tiles: pc.tiles, options: pc.tiles.flatMap(([r, c]) => DIRS.map((d) => [r, c, d])) })),
          human: made.env.human.placements, tokens: made.env.tokens,
        });
      }
    }
    if (typeof opt.out === 'string') {
      fs.mkdirSync(path.dirname(path.resolve(opt.out)), { recursive: true });
      fs.writeFileSync(path.resolve(opt.out), JSON.stringify({ schema: 'sp-rl-layout-states/1', version: VERSION, states }));
    }
    const envBy = new Map(envs.map((e) => [e.idx, e]));
    const stateBy = new Map(states.map((s) => [s.idx, s]));
    // Ready line first, then one JSON reply per request line.
    process.stdout.write(JSON.stringify({ ready: true, pid: process.pid, n: states.length, idxs: states.map((s) => s.idx), loadMs: Math.round(performance.now() - tStart) }) + '\n');
    const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let req;
      try { req = JSON.parse(line); } catch (e) { process.stdout.write(JSON.stringify({ id: null, error: 'bad json' }) + '\n'); return; }
      try {
        if (req.op === 'state') { process.stdout.write(JSON.stringify({ id: req.id, state: stateBy.get(req.state) }) + '\n'); return; }
        if (req.op === 'states') { process.stdout.write(JSON.stringify({ id: req.id, states }) + '\n'); return; }
        if (req.op === 'quit') { rl.close(); return; }
        const env = envBy.get(req.state);
        if (!env) throw new Error(`no state ${req.state}`);
        const layouts = Array.isArray(req.layouts) ? req.layouts : [req.layout];
        const results = layouts.map((layout) => rollout(env, layout || []));
        process.stdout.write(JSON.stringify({ id: req.id, results }) + '\n');
      } catch (e) {
        process.stdout.write(JSON.stringify({ id: req.id, error: String(e && e.stack || e) }) + '\n');
      }
    }).on('close', () => { for (const e of envs) { try { e.m.dispose(); e.sched.dispose(); } catch { /* ignore */ } } process.exit(0); });
    return;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}
