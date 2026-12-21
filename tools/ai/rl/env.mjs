// tools/ai/rl/env.mjs — the solo self-play training environment: a `reset/step/observe` wrapper around the real
// Match + VirtualScheduler, plus the measurement harness that produced tools/ai/rl/NOTES-env.md.
//
// WHAT IT IS
// An episode is one complete seeded solo match (the real match engine, the real battle sim, virtual time, no wall-clock
// waiting) in which ONE seat is played by the RL actor. Everything the engine would otherwise decide for that seat is
// stopped and handed back to the caller as a *decision point*; every other seat (co-op modes) plays the legacy bot, so
// an A/B against tools/ai/rl/baseline.json is the same match.
//
// The pause does not invent a protocol: the match already asks a strategy whether it wants to decide asynchronously
// (`botStrategyContract.js` — `decide(m, ps, { kind, valid, complete, fallback })`, called by every phase that needs a
// bot choice: BAND_DRAFT `band`, SP_DRAFT `card`, PREP `prep`, and plugin offer windows `offer`). The env installs such
// a strategy on the actor's seat and answers `true`, so the engine leaves the phase where it is and returns to the
// scheduler; solo has no phase timer (Match.soloUntimed), so the queue drains and the match waits. `step(intent)` then
// applies the intent and drives the scheduler to the next decision point.
//
// Shared contract (shape fixed, do not change):
//   encodeObservation(m, ps) -> { entities: [...], globals: Float32Array }        ./obs.mjs
//   enumerateIntents(m, ps)  -> [{ type, args, apply(m, ps) }]                    ./act.mjs
//   createEnv({ seed, mode, seat }) -> { reset(), step(intent), observe(), done, phase }
// ./obs.mjs and ./act.mjs are optional and are loaded with a dynamic import: while they do not exist the env falls back
// to a read-only board snapshot (same `{ entities, globals }` shape) and to a minimal macro-intent list (the engine's
// own `fallback`), so the environment itself always runs. An action module that returns nothing for the open decision
// kind (an empty list) gets the same built-in list — a policy can never be stuck at a decision no module covers.
// `env.observationSource` / `env.intentsSource` say which module was found. A module that EXISTS but throws is a real
// bug and is rethrown — only "not there yet" is tolerated.
//
// THE EPISODE LOOP
//   const env = createEnv({ seed: 1, mode: 'solo:ABYSS', seat: 0 });
//   let obs = env.reset();
//   while (!env.done) {
//     const intents = env.intents();          // legal actions for the open decision point
//     const { obs: next, reward, done, info } = env.step(intents[policy(obs, intents)]);
//   }
// `env.decision` is the open decision point ({ kind, round, phase, rev }) or null; `env.stats` counts decisions by kind
// and scheduler callbacks. `step(null)` resolves the open decision with the engine's own legacy fallback — that is what
// `runToEnd()` does, and what makes this environment usable as a legacy baseline generator.
//
// WHAT IT IS NOT
// No reward shaping, no observation encoding, no action space and no policy: those are ./obs.mjs and ./act.mjs. The
// reward this skeleton returns is the seat's raw LP delta plus the terminal summary in `info`; a training loop should
// read `info` instead of trusting it.
//
// Determinism: the match's randomness comes from `seed` alone (`server/sim/rng.js` deriveSeed), the scheduler is
// virtual, and the env adds no randomness and no wall-clock reads, so the same seed yields the same episode. Do not
// read `performance.now()` inside a step to make decisions — only the measurement harness below does, and only outside
// the match.
//
// Bench (the numbers in NOTES-env.md):
//   node tools/ai/rl/env.mjs --bench --configs solo:FUNNY,solo:ABYSS --seeds 10 --rehearsal 0,6 [--jobs 1] [--obs auto|fallback]
// `--jobs N` runs N worker threads; each worker plays whole episodes, so the printed rate is aggregate (the workers'
// own wall, so each worker's one-time data load is included but the main process's startup is not). Measure per-match
// cost with --jobs 1 (--jobs > 1 inflates it, exactly as tools/botbench.mjs says). `--obs fallback` forces the env's own
// snapshot, which separates the environment skeleton's cost from ./obs.mjs's.

import { parentPort, isMainThread, workerData, Worker } from 'node:worker_threads';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { PHASE } from '../../../shared/constants.js';
import { officialModeId } from '../../../shared/versions.js';
import { Match } from '../../../server/match/Match.js';
import { VirtualScheduler } from '../../../server/match/scheduler.js';
import { getData } from '../../../server/data.js';

const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
const clampBetween = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// ---- optional shared-contract modules (../rl/obs.mjs, ./act.mjs) ------------------------------------------------
/** Import `./<file>` for `<exportName>`; null when the file does not exist yet (any other failure is rethrown). */
async function loadOptional(file, exportName) {
  const url = new URL(`./${file}`, import.meta.url);
  try {
    const mod = await import(url);
    return typeof mod[exportName] === 'function' ? mod : null;
  } catch (error) {
    const code = error && typeof error === 'object' ? error.code : null;
    if ((code === 'ERR_MODULE_NOT_FOUND' || code === 'ERR_UNSUPPORTED_DIR_IMPORT') && String(error.message).includes(file)) return null;
    throw error;
  }
}
// Top-level await keeps reset/step/observe synchronous for the training loop (the module is imported once).
const OBS_MODULE = await loadOptional('obs.mjs', 'encodeObservation');
const ACT_MODULE = await loadOptional('act.mjs', 'enumerateIntents');

// ---- game data (a process-wide singleton in server/data.js; loaded on first createEnv) ---------------------------
let dataSingleton = null;
/** The frozen game data, loaded once per process. `injected` (an already-loaded getData() result) wins. */
export function loadGameData({ data = null } = {}) {
  if (data) return data;
  if (!dataSingleton) dataSingleton = getData({ log: noopLog });
  return dataSingleton;
}

/** `solo:FUNNY` / `solo:ABYSS` / `coop4:HARD` (the tools/botbench.mjs --configs spelling) -> match options. */
export function parseMode(mode = 'solo:FUNNY') {
  const text = String(mode);
  const [head, tail] = text.split(':');
  const solo = head === 'solo';
  return {
    name: text,
    matchMode: solo ? 'solo' : 'coop',
    players: solo ? 1 : clampBetween(Number(String(head).replace('coop', '')) || 4, 1, 4),
    difficulty: /^mode_/.test(String(tail)) ? String(tail) : String(tail || 'NORMAL').toUpperCase(),
  };
}

// ---- the fallback observation (used until ./obs.mjs exists) ------------------------------------------------------
/**
 * The scalar column order of the fallback `globals` Float32Array. A fixed order so a policy trained on it stays valid;
 * ./obs.mjs may choose another one, and then this list documents only the fallback.
 */
export const OBS_GLOBALS = Object.freeze([
  'round', 'phaseIndex', 'funds', 'lp', 'shopLevel', 'ready', 'alive', 'deployCount', 'deployCap',
  'boardChess', 'handCount', 'tempCount', 'bondActive', 'bondTierSum', 'layerCount', 'refreshes',
  'boardValue', 'elites', 'itemsEquipped', 'shopSlots',
]);
const PHASE_ORDER = Object.freeze(Object.keys(PHASE));

/**
 * A read-only snapshot of the actor's board in the contract's `{ entities, globals }` shape: entities are freshly
 * built plain objects (mutating them cannot reach the match), globals a fresh Float32Array of OBS_GLOBALS. Cheap
 * (~0.2 ms) and dependency-free; it is a placeholder, not a good feature set — ./obs.mjs is meant to replace it.
 * @param {any} m the Match @param {any} ps the actor's PlayerState
 */
export function fallbackObservation(m, ps) {
  const gd = m.gd;
  const entities = [];
  const pieceEntity = (area, slot, piece, r = null, c = null) => entities.push({
    kind: area, slot, uid: piece.uid, pieceKind: piece.kind, id: piece.id, r, c,
    golden: piece.kind === 'chess' ? !!gd.isGolden(piece.id) : false,
    basePrice: piece.kind === 'chess' ? gd.chessPrice(gd.baseIdOf(piece.id)) : 0,
    dir: piece.dir ?? null, count: piece.count ?? 1,
    items: Array.isArray(piece.items) ? piece.items.map((it) => it.id) : [],
  });
  // board keys are the 'r,c' tile keys (server/match/board.js tileKey)
  for (const [key, piece] of ps.board) {
    const comma = String(key).indexOf(',');
    pieceEntity('board', key, piece, Number(String(key).slice(0, comma)), Number(String(key).slice(comma + 1)));
  }
  for (let i = 0; i < ps.hand.length; i++) if (ps.hand[i]) pieceEntity('hand', i, ps.hand[i]);
  for (let i = 0; i < ps.temp.length; i++) if (ps.temp[i]) pieceEntity('temp', i, ps.temp[i]);
  for (let i = 0; i < ps.shop.slots.length; i++) {
    const slot = ps.shop.slots[i];
    if (!slot) continue;
    entities.push({ kind: 'shop', slot: i, pieceKind: slot.kind, id: slot.id, sold: !!slot.sold,
      frozen: !!slot.frozen, basePrice: slot.basePrice ?? 0, r: null, c: null, uid: null });
  }
  for (const [bondId, bond] of Object.entries(ps.bonds)) {
    entities.push({ kind: 'bond', slot: bondId, id: bondId, tier: bond.tier || 0, count: bond.count || 0,
      active: !!bond.active, r: null, c: null, uid: null });
  }
  let boardChess = 0;
  let pieceCount = 0;
  let itemsEquipped = 0;
  let boardValue = 0;
  let elites = 0;
  for (const piece of ps.board.values()) {
    pieceCount++;
    itemsEquipped += Array.isArray(piece.items) ? piece.items.length : 0;
    if (piece.kind !== 'chess') continue;
    boardChess++;
    const golden = gd.isGolden(piece.id);
    if (golden) elites++;
    boardValue += gd.chessPrice(gd.baseIdOf(piece.id)) * (golden ? gd.goldenCopies : 1);
  }
  const active = Object.values(ps.bonds).filter((b) => b.active);
  const globals = new Float32Array(OBS_GLOBALS.length);
  const value = {
    round: m.round, phaseIndex: PHASE_ORDER.indexOf(m.phase), funds: ps.funds, lp: ps.lp,
    shopLevel: ps.shop.level, ready: ps.ready ? 1 : 0, alive: ps.alive ? 1 : 0,
    deployCount: ps.deployCount, deployCap: ps.deployCap, boardChess, handCount: ps.hand.filter(Boolean).length,
    tempCount: ps.temp.filter(Boolean).length, bondActive: active.length,
    bondTierSum: active.reduce((s, b) => s + (b.tier || 0), 0), layerCount: ps.activatedLayers(),
    refreshes: ps.round.refreshes, boardValue, elites, itemsEquipped, shopSlots: ps.shop.slots.length,
  };
  for (let i = 0; i < OBS_GLOBALS.length; i++) globals[i] = Number(value[OBS_GLOBALS[i]]) || 0;
  return { entities, globals, source: 'fallback', pieces: pieceCount };
}

// ---- the environment ---------------------------------------------------------------------------------------------
/**
 * @typedef {object} EnvOptions
 * @property {number} [seed] 1..2^32-1; the match's whole randomness
 * @property {string} [mode] a tools/botbench.mjs config string: 'solo:FUNNY' | 'solo:ABYSS' | 'coop4:HARD' | …
 * @property {number} [seat] the actor's seat (0..players-1; others play the legacy bot)
 * @property {number} [rehearsal] bot layout rehearsal per prep (Match's own is 6, this env's default is 0 — the actor
 *   decides the layout itself, so rehearsing costs CPU without changing the action space)
 * @property {'external'|'legacy'} [policy] 'external' (default): the actor's decisions wait for step(intent).
 *   'legacy': the seat plays the legacy bot inside the engine (no decision points) — the baseline path.
 * @property {any} [data] an already-loaded getData() result (shared by worker threads is cheaper than a reload)
 * @property {number} [maxCallbacks] safety cap on scheduler callbacks per drain
 * @property {(m: any, ps: any) => any} [observation] override for ./obs.mjs
 * @property {(m: any, ps: any) => any[]} [intents] override for ./act.mjs
 */
/**
 * Build one solo (or co-op) self-play environment. Nothing is allocated for a match until reset().
 * @param {EnvOptions} [options]
 */
export function createEnv({
  seed = 1, mode = 'solo:FUNNY', seat = 0, rehearsal = 0, policy = 'external',
  data = null, maxCallbacks = 1e6, observation = null, intents: intentsOverride = null,
} = {}) {
  const parsed = parseMode(mode);
  if (seat < 0 || seat >= parsed.players) throw new RangeError(`createEnv: seat ${seat} outside 0..${parsed.players - 1} (${parsed.name})`);
  const rehearsalOpt = Number.isInteger(rehearsal) && rehearsal >= 0 ? rehearsal : 0;
  const external = policy !== 'legacy';

  /** @type {VirtualScheduler|null} */
  let sched = null;
  /** @type {any} the Match of the running episode */
  let m = null;
  /** @type {any} the actor's PlayerState */
  let ps = null;
  let summary = null;
  let pending = null;
  let stalled = false;
  let decisionSeq = 0;
  /** counters: totals for the process, `episode` reset by reset() */
  const stats = {
    episodes: 0, callbacks: 0, decisions: 0, byKind: {}, drops: 0, errors: 0, obsMs: 0,
    episode: { callbacks: 0, decisions: 0, decisionsMs: 0, lastDecisionMs: 0, obsMs: 0 },
  };

  /** The actor's strategy: count (and in external policy: defer) every decision the engine offers. */
  const actorStrategy = {
    id: 'rl-env',
    decide(match, player, decision) {
      const kind = String(decision?.kind || 'other');
      stats.decisions++;
      stats.byKind[kind] = (stats.byKind[kind] || 0) + 1;
      stats.episode.decisions++;
      if (!external) return false; // let the engine resolve it with the seat's own legacy hooks
      pending = { ...decision, kind, round: match.round, phase: match.phase, seat: player.seat, rev: ++decisionSeq };
      return true; // handled asynchronously: the engine leaves the phase and returns to the scheduler
    },
  };

  const drain = () => {
    let n = 0;
    while (n < maxCallbacks) {
      if (pending || summary) break;
      if (!sched.runNext()) break;
      n++;
      stats.callbacks++;
      stats.episode.callbacks++;
    }
    return n;
  };

  /** Drain until a decision point, the end of the match, or an empty queue. Drops a decision that went stale. */
  const advance = () => {
    for (let guard = 0; guard < maxCallbacks; guard++) {
      drain();
      if (pending && typeof pending.valid === 'function' && !pending.valid()) {
        stats.drops++;
        pending = null;
        continue;
      }
      // nothing left to run, no decision to take and the match is not over: the episode is frozen (a bug here or in a
      // phase that waits on something the env does not feed); the caller sees env.stalled instead of a hang
      if (!pending && !summary && !sched.pending()) stalled = true;
      return;
    }
  };

  const syncErrors = () => {
    if (!m) return;
    const errors = m.errorCount + (sched ? sched.errors.length : 0);
    if (errors > stats.errors) stats.errors = errors;
  };

  const observe = () => {
    if (!m || !ps) return null;
    if (!observation && !OBS_MODULE) return fallbackObservation(m, ps);
    // the observation's own cost is measured separately: a training loop pays it per decision point
    const started = performance.now();
    const out = observation ? observation(m, ps) : OBS_MODULE.encodeObservation(m, ps);
    const took = performance.now() - started;
    stats.obsMs += took;
    stats.episode.obsMs += took;
    return out;
  };

  /**
   * The legal intents of the open decision point (the ./act.mjs contract, or the fallback list). A module that returns
   * nothing for this decision kind (an empty list) is treated like a missing module for this call, so a policy can never
   * be stuck at a decision point no action module covers; `env.intentsSource` still reports the module answered.
   */
  const intents = () => {
    if (!m || !ps) return [];
    if (intentsOverride) return intentsOverride(m, ps);
    if (!pending) return []; // no open decision: nothing is legal to apply
    if (ACT_MODULE) {
      const listed = ACT_MODULE.enumerateIntents(m, ps);
      if (Array.isArray(listed) && listed.length) return listed;
    }
    const decision = pending;
    if (!decision) return [];
    const fallbackIntent = (type, args) => ({ type, args, apply: () => decision.fallback() });
    if (decision.kind === 'band') {
      const taken = (id) => (typeof m.bandTaken === 'function' ? m.bandTaken(id, ps.playerId) : false);
      return m.gd.bandIds().filter((id) => !taken(id)).map((id) => ({
        type: 'band', args: { id }, apply: (match, p) => match._applyBand(p, id, { dedupe: true }),
      }));
    }
    if (decision.kind === 'card') {
      const cards = m.sp ? m.sp.cards : [];
      return cards
        .filter((card) => card && (!m.spCardAvailable || m.spCardAvailable(card)))
        .map((card) => ({ type: 'card', args: { idx: card.idx }, apply: (match, p) => match._applyCard(p, card.idx) }));
    }
    // prep / offer: one macro action — the engine's own legacy resolution of this decision
    return [fallbackIntent(`${decision.kind}:legacy`, {})];
  };

  const reset = () => {
    if (m) { try { m.dispose(); } catch { /* an already disposed match is fine */ } }
    const gameData = loadGameData({ data });
    const modeId = officialModeId(gameData.config, parsed.matchMode, parsed.difficulty);
    if (!modeId) throw new RangeError(`createEnv: no ${parsed.matchMode} mode ${parsed.difficulty} in ${gameData.config.version?.id || 'default'}`);
    sched = new VirtualScheduler();
    pending = null;
    summary = null;
    stalled = false;
    ps = null;
    stats.episode = { callbacks: 0, decisions: 0, decisionsMs: 0, lastDecisionMs: 0, obsMs: 0 };
    const seats = [];
    for (let i = 0; i < parsed.players; i++) {
      seats.push({ seat: i, playerId: `ai_${i}`, name: `AI-${i + 1}`, isBot: true, connected: true });
    }
    m = new Match({
      roomCode: 'RLENV', mode: parsed.matchMode, difficulty: gameData.config.modes[modeId].difficulty, modeId,
      seats, seed, data: gameData, log: noopLog, scheduler: sched,
      clientCombat: true, verify: 'off',
      botRehearsal: rehearsalOpt, botStrategy: 'legacy', botStrategySeats: { [seat]: actorStrategy },
      send: () => true, broadcast: () => {}, onEnd: (s) => { summary = s; },
    });
    ps = m.players.get(`ai_${seat}`);
    stats.episodes++;
    m.start();
    advance();
    syncErrors();
    return observe();
  };

  /**
   * Apply one intent to the open decision point and drive the match to the next one.
   * `null` (or `{ type: 'fallback' }`) resolves the decision with the engine's own legacy fallback.
   * An intent whose apply() does not complete the decision (a purchase before pressing 准备) leaves the same decision
   * point open — multi-action decisions are supported; the actor is told so by `info.decisionOpen`.
   * @param {{ type?: string, args?: any, apply?: (m: any, ps: any) => any } | null} [intent]
   * @returns {{ obs: any, reward: number, done: boolean, info: object }}
   */
  const step = (intent = null) => {
    if (!m) throw new Error('env.step: call reset() first');
    if (summary) return stepResult(null, 0, { applied: null, terminal: true, decisionOpen: false });
    const lpBefore = ps ? ps.lp : 0;
    const decision = pending;
    if (!decision) {
      advance();
      if (!pending) return stepResult(null, ps ? ps.lp - lpBefore : 0, { applied: null, decisionOpen: false });
    }
    const target = pending;
    pending = null;
    const started = performance.now();
    let applied;
    try {
      if (intent == null || intent.type === 'fallback') {
        target.fallback();
        applied = 'fallback';
      } else if (typeof intent.apply === 'function') {
        applied = intent.apply(m, ps) ?? intent.type ?? 'apply';
      } else {
        throw new TypeError(`env.step: intent ${JSON.stringify(intent && intent.type)} has no apply(m, ps)`);
      }
    } catch (error) {
      pending = target; // the decision is still open: let the caller retry instead of corrupting the episode
      throw error;
    }
    const appliedMs = performance.now() - started;
    stats.episode.decisionsMs += appliedMs;
    stats.episode.lastDecisionMs = appliedMs;
    advance();
    syncErrors();
    // true when this very decision point is still open (an intent that does not finish it: a purchase before 准备)
    const decisionOpen = !!pending && pending.rev === target.rev;
    return stepResult(applied, (ps ? ps.lp : lpBefore) - lpBefore, {
      applied, decisionOpen, decisionKind: decision ? decision.kind : null,
      round: m.round, phase: m.phase, reject: appliedObjectError(applied),
    });
  };

  const appliedObjectError = (applied) => (applied && typeof applied === 'object' && applied.error ? applied.error : null);

  const stepResult = (applied, reward, extra) => ({
    obs: observe(),
    reward,
    done: summary != null,
    info: {
      applied, reward, round: m ? m.round : 0, phase: m ? m.phase : null,
      decision: pending ? { kind: pending.kind, round: pending.round, phase: pending.phase, rev: pending.rev } : null,
      stalled, errors: stats.errors, summary: extra && extra.terminal ? summary : null, ...extra,
    },
  });

  /** Play the rest of the match, resolving every open decision with the engine's legacy fallback. */
  const runToEnd = ({ maxSteps = 1e6 } = {}) => {
    for (let i = 0; i < maxSteps; i++) {
      if (summary) break;
      if (pending) { step(null); continue; }
      advance();
      if (!pending && !summary) { stalled = true; break; }
    }
    return summary;
  };

  const dispose = () => {
    if (m) { try { m.dispose(); } catch { /* idempotent */ } }
    if (sched) sched.dispose();
    m = null;
    ps = null;
    sched = null;
    summary = null;
    pending = null;
  };

  return {
    reset,
    step,
    observe,
    intents,
    runToEnd,
    dispose,
    stats,
    get done() { return summary != null; },
    get phase() { return m ? m.phase : 'UNRESET'; },
    get round() { return m ? m.round : 0; },
    /** the open decision point, or null */
    get decision() { return pending ? { kind: pending.kind, round: pending.round, phase: pending.phase, rev: pending.rev } : null; },
    /** true when the queue emptied without a decision point and without the end of the match (a frozen episode) */
    get stalled() { return stalled; },
    get summary() { return summary; },
    get match() { return m; },
    get player() { return ps; },
    config: Object.freeze({ seed, mode: parsed.name, matchMode: parsed.matchMode, difficulty: parsed.difficulty,
      players: parsed.players, seat, rehearsal: rehearsalOpt, policy: external ? 'external' : 'legacy' }),
    observationSource: observation ? 'injected' : OBS_MODULE ? 'obs.mjs' : 'fallback',
    intentsSource: intentsOverride ? 'injected' : ACT_MODULE ? 'act.mjs' : 'fallback',
  };
}

// ---- bench: the measurements in NOTES-env.md --------------------------------------------------------------------
function parseArgv(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    opt[key] = next && !next.startsWith('--') ? argv[++i] : true;
  }
  return opt;
}

/** Play one whole episode and time it. Also used by the worker threads. */
function runEpisode({ config, seed, rehearsal, policy, obs }) {
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const options = { seed, mode: config, seat: 0, rehearsal, policy };
  if (obs === 'fallback') options.observation = fallbackObservation; // measure the skeleton without ./obs.mjs
  const env = createEnv(options);
  const tCreate = performance.now();
  env.reset();
  const tReset = performance.now();
  // play through the documented API (not runToEnd) so the bench exercises reset/intents/step exactly as a collector does
  let intentsMs = 0;
  let intentsCalls = 0;
  let guard = 0;
  while (!env.done) {
    if (env.decision) {
      const started = performance.now();
      env.intents();
      intentsMs += performance.now() - started;
      intentsCalls++;
    }
    if (env.stalled) break;
    env.step(null);
    if (++guard > 1e6) break;
  }
  const tPlay = performance.now();
  const rec = {
    config, seed, rehearsal, policy,
    ms: tPlay - t0,
    msReset: tReset - tCreate,
    msPlay: tPlay - tReset,
    cpuMs: (() => { const u = process.cpuUsage(cpu0); return (u.user + u.system) / 1000; })(),
    decisions: env.stats.episode.decisions,
    byKind: { ...env.stats.byKind },
    callbacks: env.stats.episode.callbacks,
    // time spent inside the actor's own decision application (the legacy fallback's CPU in this bench)
    decisionsMs: env.stats.episode.decisionsMs,
    // time spent building observations (./obs.mjs, or the fallback when it is the source)
    obsMs: env.stats.episode.obsMs,
    // time spent enumerating the legal intents (./act.mjs, or the fallback) — a collector pays it per decision too
    intentsMs, intentsCalls,
    rounds: env.round,
    phase: env.phase,
    victory: !!(env.summary && env.summary.victory),
    roundsPassed: env.summary ? env.summary.roundsPassed : 0,
    errors: env.stats.errors,
    stalled: env.stalled,
    ended: env.done,
    obsSource: env.observationSource,
    intentsSource: env.intentsSource,
  };
  env.dispose();
  return rec;
}

const mean = (xs) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const pct = (xs, p) => {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[clampBetween(Math.ceil((p / 100) * s.length) - 1, 0, s.length - 1)];
};

/** Aggregate one (config, rehearsal, policy) cell. */
function summarise(records) {
  const ms = records.map((r) => r.ms);
  const decisions = records.map((r) => r.decisions);
  const totalMs = ms.reduce((a, b) => a + b, 0);
  const totalDecisions = decisions.reduce((a, b) => a + b, 0);
  const meanObs = mean(records.map((r) => r.obsMs));
  const meanIntents = mean(records.map((r) => r.intentsMs));
  const meanMs = mean(ms);
  const contractMs = records.reduce((a, r) => a + r.obsMs + r.intentsMs, 0);
  return {
    n: records.length,
    matchesPerSec: totalMs ? (1000 * records.length) / totalMs : 0,
    // the same rate with ./obs.mjs + ./act.mjs taken out (a measured subtraction, not an estimate)
    matchesPerSecNoContract: totalMs > contractMs ? (1000 * records.length) / (totalMs - contractMs) : 0,
    meanMs, p50Ms: pct(ms, 50), p95Ms: pct(ms, 95),
    // process CPU time of the episode: the host-load-insensitive cost (wall clock inflates under other load)
    meanCpuMs: mean(records.map((r) => r.cpuMs)),
    cpuMatchesPerSec: (() => { const c = records.reduce((a, r) => a + r.cpuMs, 0); return c ? (1000 * records.length) / c : 0; })(),
    cpuDecisionsPerSec: (() => { const c = records.reduce((a, r) => a + r.cpuMs, 0); return c ? (1000 * totalDecisions) / c : 0; })(),
    meanResetMs: mean(records.map((r) => r.msReset)),
    meanPlayMs: mean(records.map((r) => r.msPlay)),
    obsMs: meanObs, intentsMs: meanIntents,
    decisionsPerMatch: mean(decisions), decisionsMin: Math.min(...decisions), decisionsMax: Math.max(...decisions),
    decisionsPerSec: totalMs ? (1000 * totalDecisions) / totalMs : 0,
    decisionsPerSecNoContract: totalMs > contractMs ? (1000 * totalDecisions) / (totalMs - contractMs) : 0,
    callbacksPerMatch: mean(records.map((r) => r.callbacks)),
    byKind: records.reduce((acc, r) => { for (const [k, v] of Object.entries(r.byKind)) acc[k] = (acc[k] || 0) + v; return acc; }, {}),
    wins: records.filter((r) => r.victory).length,
    roundsPassed: mean(records.map((r) => r.roundsPassed)),
    decisionsMsShare: meanMs ? (100 * mean(records.map((r) => r.decisionsMs))) / meanMs : 0,
    errors: records.reduce((a, r) => a + r.errors, 0),
    stalled: records.filter((r) => r.stalled).length,
    notEnded: records.filter((r) => !r.ended).length,
    obsSource: records[0]?.obsSource,
  };
}

async function benchMain(argv) {
  const opt = parseArgv(argv);
  const configs = String(opt.configs || 'solo:FUNNY,solo:ABYSS').split(',').map((s) => s.trim()).filter(Boolean);
  const seeds = Math.max(1, Number(opt.seeds) || 5);
  const seed0 = Number(opt.seed) || 1;
  const rehearsals = String(opt.rehearsal ?? '0,6').split(',').map((v) => Math.max(0, Math.floor(Number(v) || 0)));
  const jobs = clampBetween(Number(opt.jobs) || 1, 1, 32);
  const policy = String(opt.policy || 'external');
  const obs = opt.obs === 'fallback' ? 'fallback' : 'auto';
  // discarded episodes first: V8 warm-up and the module/data loading are one-time costs of a process, not of an episode
  const warmup = Math.max(0, Math.floor(Number(opt.warmup ?? 1)));
  const tasks = [];
  for (const config of configs) {
    for (const rehearsal of rehearsals) {
      for (let i = 0; i < seeds; i++) tasks.push({ config, rehearsal, seed: seed0 + i, policy, obs });
    }
  }
  const t0Start = performance.now();
  const records = new Array(tasks.length);
  const workerWalls = [];
  if (jobs === 1) {
    for (let i = 0; i < warmup; i++) runEpisode({ ...tasks[0], seed: (tasks[0].seed + 1000 + i) >>> 0 });
    const t0 = performance.now();    for (let i = 0; i < tasks.length; i++) {
      records[i] = runEpisode(tasks[i]);
      process.stderr.write(`${tasks[i].config} r${tasks[i].rehearsal} seed ${tasks[i].seed}: ${records[i].decisions} decisions · ${Math.round(records[i].ms)} ms\n`);
    }
    workerWalls.push(performance.now() - t0);
  } else {
    // round-robin partition, like tools/botbench.mjs: every worker gets whole episodes, no cross-thread stepping
    await Promise.all(Array.from({ length: jobs }, (_, j) => new Promise((resolve, reject) => {
      const mine = tasks.map((task, i) => ({ i, task })).filter((entry) => entry.i % jobs === j);
      const worker = new Worker(new URL(import.meta.url), { workerData: { bench: true, jobs: mine, warmup, task: mine[0]?.task } });
      worker.on('message', (msg) => {
        if (msg.done) workerWalls.push(msg.wall);
        else records[msg.i] = msg.rec;
      });
      worker.on('error', reject);
      worker.on('exit', resolve);
    })));
    if (records.some((record) => !record)) throw new Error('bench: a worker returned no record');
  }
  const mainWall = (performance.now() - t0Start) / 1000;
  // the workers' own wall (each starts at its first line of code: it includes that worker's one-time data load)
  const wall = (workerWalls.length ? Math.max(...workerWalls) : 0) / 1000;
  // ---- the report ----
  const cells = {};
  for (const record of records) {
    const key = `${record.config}|${record.rehearsal}|${record.policy}`;
    (cells[key] ||= []).push(record);
  }
  const totalDecisions = records.reduce((a, r) => a + r.decisions, 0);
  console.log(`\nbench: jobs=${jobs} seeds=${seeds} seed0=${seed0} policy=${policy} obs=${records[0].obsSource} ` +
    `intents=${records[0].intentsSource} episodes=${records.length} warmup=${warmup} worker wall=${wall.toFixed(2)} s ` +
    `(main ${mainWall.toFixed(2)} s) aggregate=${(records.length / wall).toFixed(2)} matches/s (${(totalDecisions / wall).toFixed(0)} decisions/s)\n`);
  console.log('| config | rehearsal | policy | matches | decisions/match | matches/s | matches/s no-contract | decisions/s | cpu ms | cpu matches/s | cpu decisions/s | callbacks/match | mean ms | p50 ms | p95 ms | obs ms | intents ms | reset ms | play ms | intent ms | wins | rounds | errors |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const [key, recs] of Object.entries(cells)) {
    const [config, rehearsal, pol] = key.split('|');
    const s = summarise(recs);
    console.log(`| ${config} | ${rehearsal} | ${pol} | ${s.n} | ${s.decisionsPerMatch.toFixed(2)} | ${s.matchesPerSec.toFixed(2)} | ` +
      `${s.matchesPerSecNoContract.toFixed(2)} | ${s.decisionsPerSec.toFixed(1)} | ${s.meanCpuMs.toFixed(0)} | ${s.cpuMatchesPerSec.toFixed(2)} | ` +
      `${s.cpuDecisionsPerSec.toFixed(1)} | ${s.callbacksPerMatch.toFixed(1)} | ${s.meanMs.toFixed(0)} | ${s.p50Ms.toFixed(0)} | ${s.p95Ms.toFixed(0)} | ` +
      `${s.obsMs.toFixed(2)} | ${s.intentsMs.toFixed(2)} | ${s.meanResetMs.toFixed(0)} | ${s.meanPlayMs.toFixed(0)} | ${s.decisionsMsShare.toFixed(1)} % | ` +
      `${s.wins}/${s.n} | ${s.roundsPassed.toFixed(1)} | ${s.errors} |`);
  }
  console.log('\ndecisions by kind (sum):');
  for (const [key, recs] of Object.entries(cells)) console.log(`  ${key}: ${JSON.stringify(summarise(recs).byKind)}`);
  const serialMs = records.reduce((a, r) => a + r.ms, 0);
  console.log(`\naggregate: ${(records.length / wall).toFixed(2)} matches/s, ${(totalDecisions / wall).toFixed(0)} decisions/s, ` +
    `mean ${(serialMs / records.length).toFixed(0)} ms/episode (serial sum of the per-episode wall)` +
    (jobs > 1 ? ` · ${(records.length / wall * (serialMs / records.length) / 1000).toFixed(2)}× over one serial core` : ''));
  if (opt.json) process.stdout.write(`\nJSON ${JSON.stringify(records)}\n`);
  return { cells, wall, records };
}

/** Worker body: warm up, then play the whole episodes this worker was given and post each record back. */
function benchWorker() {
  const { jobs, warmup = 0, task } = workerData;
  if (task) for (let i = 0; i < warmup; i++) runEpisode({ ...task, seed: (task.seed + 1000 + i) >>> 0 });
  const t0 = performance.now();
  for (const { i, task: work } of jobs) parentPort.postMessage({ i, rec: runEpisode(work) });
  parentPort.postMessage({ done: true, wall: performance.now() - t0 });
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (!isMainThread && workerData && workerData.bench) {
  benchWorker();
} else if (isMainThread && isEntry && process.argv.slice(2).includes('--bench')) {
  benchMain(process.argv.slice(2)).catch((error) => { console.error(error); process.exitCode = 1; });
}
