// tools/ai/rl/human-vs-legacy-layout.mjs — same-state comparison of the HUMAN's final board vs the LEGACY
// layout planner, then both boards in the same battle.
//
// For each (seed, round): replay the recorded human intents up to (and excluding) that round's `g.ready`, so a live
// Match/PlayerState is in exactly the state the human pressed Ready on (same pieces, positions, items, hand, funds,
// shop, bonds). Snapshot that state's board = HUMAN layout. Then, on the same state, emulate the legacy bot's own
// final arrangement: set the seat's plan main like bot.js selfPlan does (`ps._botSelf` from botIntent focus) and call
// `arrange(m, ps, { final: true })` (chooseLineup -> planLayout default + REHEARSAL_VARIANTS -> rehearse the
// candidates in the real sim -> applyPlanSteps). Snapshot = LEGACY layout. Then `g.ready` + run the engine's own
// combat to SETTLE and read `m.lastResults` (leaks / killed / total / layerGains / damageDealt) for that board.
// The HUMAN arm is a second replay of the same prefix where `g.ready` is fired immediately (no arrangement).
//
// Nothing under server/** is touched: the replay, the arrange call and the battle are the engine's own code.
// Read-only inputs: tools/ai/rl/out/browser-recorder/seed-<N>/{finals.jsonl,attempts/attempt-*.jsonl,manifest}.
//
// Usage:
//   node tools/ai/rl/human-vs-legacy-layout.mjs --seeds 1080,1035,1036 --rounds 4,7,10,13 \
//        --out tools/ai/rl/out/human-vs-legacy-layout/result.json [--verbose]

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
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const VERSION = 'act3autochess@V3_1_1';
const SEEDS = String(opt.seeds ?? '1080').split(',').map((s) => Math.trunc(Number(s))).filter((n) => Number.isInteger(n) && n > 0);
const ROUNDS = String(opt.rounds ?? '4,7,10,13').split(',').map((s) => Math.trunc(Number(s))).filter((n) => Number.isInteger(n) && n > 0);
const OUT = path.resolve(ROOT, typeof opt.out === 'string' ? opt.out : 'tools/ai/rl/out/human-vs-legacy-layout/result.json');
const VERBOSE = opt.verbose === true;
const quietLog = { info() {}, debug() {}, warn() {}, error() {} };
const SKIP_TYPES = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause']);

const { getVersionData, setData } = await import('../../../server/data.js');
const { installOfficialBounds, officialBoundsOf } = await import('../../../shared/plugins/officialBounds.js');
const DATA = getVersionData(VERSION, { log: quietLog });
setData(DATA);
installOfficialBounds(officialBoundsOf(DATA));
const { Match } = await import('../../../server/match/Match.js');
const { PHASE } = await import('../../../shared/constants.js');
const { arrange, botIntent, planLayout, LAYOUT_PARAMS } = await import('../../../server/match/bot.js');
const { PacedScheduler } = await import('./browser-recorder-match.mjs');
const HYBRID = opt.hybrid === true;

/** Decomposition arm: the HUMAN's lineup (the chess the human fielded) placed by legacy's planLayout. */
function legacyPlacementOfHumanLineup(m, ps) {
  const pieces = [...ps.board.values()].filter((p) => p.kind === 'chess');
  const plan = planLayout(m, ps, pieces, LAYOUT_PARAMS);
  let placed = 0;
  for (let pass = 0; pass < 3; pass++) {
    let moved = false;
    for (const p of pieces) {
      const key = plan.get(p.uid);
      if (!key) continue;
      const [row, col] = String(key).split(',').map(Number);
      const dir = plan.dirOf ? plan.dirOf(p.uid) : 'RIGHT';
      const loc = ps.find(p.uid);
      if (loc && loc.area === 'board' && loc.key === key && (loc.piece.dir ?? 'RIGHT') === dir) continue;
      try { const r = ps.move(p.uid, { area: 'board', row, col }, dir); if (r && r.ok) { moved = true; placed++; } } catch { /* illegal tile */ }
    }
    if (!moved) break;
  }
  return { placed, planned: plan.size };
}

function readRecord(seed) {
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
    return { manifest, pathRows, attemptNo, discarded: manifest.discarded === true, status: manifest.status ?? null, manifestFile: mf };
  }).sort((a, b) => a.attemptNo - b.attemptNo);
  let picked = [...loaded].reverse().find((c) => !c.discarded && c.status === 'ended' && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded && c.pathRows.length > 0);
  if (!picked) picked = [...loaded].reverse().find((c) => !c.discarded);
  if (!picked) throw new Error(`seed ${seed}: no usable attempt`);
  for (let i = 0; i < picked.pathRows.length; i++) if (picked.pathRows[i].step !== i) throw new Error(`seed ${seed}: retained path step gap at ${i}`);
  const finals = fs.existsSync(path.join(dir, 'finals.jsonl'))
    ? fs.readFileSync(path.join(dir, 'finals.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
  return { manifest: picked.manifest, pathRows: picked.pathRows, finals, attemptNo: picked.attemptNo, manifestFile: picked.manifestFile };
}

function buildOpts(seed, rec) {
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
      const r = DATA.chess?.[piece.id];
      if (r && typeof r.charId === 'string' && r.charId) skins[r.charId] = piece.skin;
    }
  }
  if (Object.keys(skins).length) seat0.skins = skins;
  return {
    pid,
    base: {
      roomCode: manifest.roomCode ?? 'RPLC', mode: 'coop', difficulty: manifest.difficulty ?? 'ABYSS',
      modeId: manifest.modeId ?? 'mode_multi_abyss', aiPicksLast: false, seats: [seat0], spectators: [], hostId: null,
      seed, matchNo: manifest.matchNo ?? 1, requireCs: false, version: VERSION, data: DATA,
      log: quietLog, now: Date.now, clientCombat: false, verify: 'off',
      send: () => true, broadcast: () => {}, onEnd: () => {},
    },
    startedAt: Number(manifest.startedAt) || 1,
  };
}

/** Replay `prefix` accepted intents on a fresh Match and stop right after the last one (round R PREP, pre-ready). */
function replayPrefix(ctx, prefix) {
  const sched = new PacedScheduler({ start: ctx.startedAt, instantCombat: true });
  let ended = null;
  const m = new Match({ ...ctx.base, scheduler: sched, onEnd: (s) => { ended = s; } });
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
  return { m, sched, ps, ended: () => ended };
}

/** Snapshot the actor's board (chess only, reading order) + the bond state at this moment. */
function snapBoard(m, ps) {
  const gd = ps.gd || m.gd;
  const board = [];
  let value = 0, elites = 0;
  for (const [key, p] of ps.board) {
    if (p.kind !== 'chess' && p.kind !== 'token') continue;
    const golden = !!gd.isGolden(p.id);
    if (p.kind === 'chess') {
      if (golden) elites++;
      value += gd.chessPrice(gd.baseIdOf(p.id)) * (golden ? gd.goldenCopies : 1);
    }
    const comma = String(key).indexOf(',');
    const row = Number(String(key).slice(0, comma));
    const col = Number(String(key).slice(comma + 1));
    board.push({ key, uid: p.uid, kind: p.kind, id: p.id, base: p.kind === 'chess' ? gd.baseIdOf(p.id) : p.id, golden,
      row, col, dir: p.dir ?? 'RIGHT', items: (p.items || []).map((it) => it.id) });
  }
  board.sort((a, b) => a.uid - b.uid);
  const chessBoard = board.filter((p) => p.kind === 'chess');
  const active = Object.values(ps.bonds).filter((b) => b.active);
  return {
    board, chess: chessBoard, tokens: board.filter((p) => p.kind === 'token'),
    deploy: ps.deployCount, cap: ps.deployCap, value, elites,
    tiers: active.reduce((s, b) => s + (b.tier || 0), 0),
    activeBonds: active.map((b) => b.id).sort(),
    layers: ps.activatedLayers(), funds: ps.funds, level: ps.shop.level,
    hand: ps.hand.filter(Boolean).filter((p) => p.kind === 'chess').map((p) => ({ uid: p.uid, id: p.id })),
  };
}

function resultOf(pp) {
  if (!pp) return null;
  const leaked = (pp.leaked || []).filter((l) => l.counted !== false);
  const gains = pp.layerGains && typeof pp.layerGains === 'object' ? pp.layerGains : {};
  return {
    leaks: leaked.length, killed: pp.killed ?? null, total: pp.total ?? null, perfect: !!pp.perfect,
    layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0),
    layerGains: gains, damageDealt: pp.damageDealt ?? null, coins: pp.coins ?? null,
  };
}

/** Fire the human's g.ready message and run the engine until the round settles (or the match ends). */
function fight(ctx, prefix, readyMsg, beforeReady) {
  const { m, sched, ps } = replayPrefix(ctx, prefix);
  const pre = snapBoard(m, ps);
  let legacyInfo = null;
  if (beforeReady) legacyInfo = beforeReady(m, ps);
  const post = snapBoard(m, ps);
  const res = m._handle(ps, readyMsg);
  if (res && typeof res === 'object' && res.error) throw new Error(`g.ready rejected: ${res.error}`);
  let steps = 0;
  while (m.phase !== PHASE.SETTLE && m.phase !== PHASE.RESULT && !m.ended && steps++ < 500000) {
    if (!sched.runNext()) break;
  }
  const pp = m.lastResults.get(ps.playerId);
  const out = { pre, post, phase: m.phase, round: m.round, result: resultOf(pp), resultRawKeys: pp ? Object.keys(pp) : null };
  m.dispose();
  sched.dispose();
  return out;
}

const pct = (a, b) => (b ? (100 * a / b) : NaN);
const f1 = (x) => (Number.isFinite(x) ? x.toFixed(1) : 'n/a');
const f2 = (x) => (Number.isFinite(x) ? x.toFixed(2) : 'n/a');

function compareBoards(h, l) {
  const hu = new Map(h.chess.map((p) => [p.uid, p]));
  const lu = new Map(l.chess.map((p) => [p.uid, p]));
  const inBoth = [...hu.keys()].filter((u) => lu.has(u));
  const sameTile = inBoth.filter((u) => hu.get(u).row === lu.get(u).row && hu.get(u).col === lu.get(u).col);
  const sameDir = inBoth.filter((u) => String(hu.get(u).dir) === String(lu.get(u).dir));
  const sameItems = inBoth.filter((u) => JSON.stringify([...hu.get(u).items].sort()) === JSON.stringify([...lu.get(u).items].sort()));
  const ht = new Set(h.tokens.map((p) => p.uid));
  const lt = new Set(l.tokens.map((p) => p.uid));
  return {
    humanDeploy: h.chess.length, legacyDeploy: l.chess.length,
    humanUids: [...hu.keys()], legacyUids: [...lu.keys()],
    onlyHuman: h.chess.filter((p) => !lu.has(p.uid)).map((p) => `${p.uid}:${p.id}`),
    onlyLegacy: l.chess.filter((p) => !hu.has(p.uid)).map((p) => `${p.uid}:${p.id}`),
    both: inBoth.length, sameTile: sameTile.length, sameDir: sameDir.length, sameItems: sameItems.length,
    humanTokens: h.tokens.length, legacyTokens: l.tokens.length,
    tokensBoth: [...ht].filter((u) => lt.has(u)).length,
    humanItemsTotal: h.chess.reduce((s, p) => s + p.items.length, 0),
    legacyItemsTotal: l.chess.reduce((s, p) => s + p.items.length, 0),
    humanValue: h.value, legacyValue: l.value, humanTiers: h.tiers, legacyTiers: l.tiers,
    humanActive: h.activeBonds, legacyActive: l.activeBonds,
  };
}

const out = { schema: 'sp-human-vs-legacy-layout/1', version: VERSION, seeds: SEEDS, rounds: ROUNDS, generatedAt: new Date().toISOString(), states: [] };

for (const seed of SEEDS) {
  const rec = readRecord(seed);
  const ctx = buildOpts(seed, rec);
  ctx.base.seed = seed;
  const seedStates = [];
  for (const round of ROUNDS) {
    const readyRow = rec.pathRows.find((r) => r.t === 'g.ready' && r.round === round);
    if (!readyRow) { console.error(`seed ${seed} R${round}: no g.ready intent`); continue; }
    const prefix = rec.pathRows.filter((r) => r.round < round || (r.round === round && r.step < readyRow.step));
    const t0 = Date.now();
    // human arm: ready on the human's own board
    const human = fight(ctx, prefix, readyRow.msg, null);
    // legacy arm: same prefix/state, legacy's final arrangement applied before ready
    let legacy = null;
    let legacyError = null;
    try {
      legacy = fight(ctx, prefix, readyRow.msg, (m, ps) => {
        // emulates bot.js selfPlan (the bot's plan main) on this seat, then its final arrange
        const intent = botIntent(m, ps, 'prep');
        ps._botSelf = intent.focus ? { round: m.round, plan: { bonds: [{ id: intent.focus, priority: 5 }] } } : null;
        const job = arrange(m, ps, { final: true });
        return { focus: intent.focus ?? null, second: intent.second ?? null, job: !!job };
      });
    } catch (e) {
      legacyError = String(e && e.stack || e);
    }
    // decomposition arm: human lineup + legacy placement (planLayout of the human's fielded chess)
    let hybrid = null;
    let hybridError = null;
    if (HYBRID) {
      try {
        hybrid = fight(ctx, prefix, readyRow.msg, (m, ps) => legacyPlacementOfHumanLineup(m, ps));
      } catch (e) {
        hybridError = String(e && e.stack || e);
      }
    }
    const finals = rec.finals.find((f) => f.round === round) || null;
    const humanBoard = human.pre;
    // verify the replayed human pre-ready board against the recorded final board
    let finalMatch = null;
    if (finals && finals.finalBoard) {
      const a = finals.finalBoard.map((p) => `${p.uid}:${p.id}@${p.row},${p.col}:${p.dir}:${(p.items || []).map((x) => x.id ?? x).join('+')}`).sort();
      const b = humanBoard.board.map((p) => `${p.uid}:${p.id}@${p.row},${p.col}:${p.dir}:${p.items.join('+')}`).sort();
      finalMatch = JSON.stringify(a) === JSON.stringify(b);
    }
    const entry = {
      seed, round, attempt: rec.attemptNo,
      human: { board: humanBoard.board, chess: humanBoard.chess, tokens: humanBoard.tokens, deploy: humanBoard.deploy,
        cap: humanBoard.cap, value: humanBoard.value,
        tiers: humanBoard.tiers, activeBonds: humanBoard.activeBonds, layers: humanBoard.layers, funds: humanBoard.funds, level: humanBoard.level },
      humanFight: human.result,
      finalsMatch: finalMatch,
      legacy: legacy ? { board: legacy.post.board, chess: legacy.post.chess, tokens: legacy.post.tokens, deploy: legacy.post.deploy,
        cap: legacy.post.cap, value: legacy.post.value,
        tiers: legacy.post.tiers, activeBonds: legacy.post.activeBonds, layers: legacy.post.layers, funds: legacy.post.funds,
        info: legacy.pre } : null,
      legacyFight: legacy ? legacy.result : null,
      legacyError,
      hybrid: hybrid ? { chess: hybrid.post.chess, info: hybrid.pre } : null,
      hybridFight: hybrid ? hybrid.result : null,
      hybridError,
      hybridCompare: hybrid ? compareBoards(humanBoard, hybrid.post) : null,
      compare: legacy ? compareBoards(humanBoard, legacy.post) : null,
      replayMs: { human: null, legacy: null },
      ms: Date.now() - t0,
    };
    out.states.push(entry);
    seedStates.push(entry);
    if (VERBOSE) {
      console.error(`seed ${seed} R${round}: human deploy ${humanBoard.chess.length} vs legacy ${legacy ? legacy.post.chess.length : 'ERR'} · ` +
        `same-tile ${entry.compare ? entry.compare.sameTile : '-'}/${entry.compare ? entry.compare.both : '-'} · ` +
        `leaks H ${human.result ? human.result.leaks : '?'} L ${legacy && legacy.result ? legacy.result.leaks : '?'} · ` +
        `gains H ${human.result ? f1(human.result.layerGainSum) : '?'} L ${legacy && legacy.result ? f1(legacy.result.layerGainSum) : '?'} · ${entry.ms} ms`);
    }
  }
  out.states;
}

fs.mkdirSync(path.dirname(OUT), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out));
console.log(`wrote ${OUT} (${out.states.length} states)`);

// ---- summary table ---------------------------------------------------------------------------------------------
const S = out.states.filter((s) => s.compare && s.humanFight && s.legacyFight);
console.log('\n| seed | R | human deploy | legacy deploy | both | same tile | same dir | same items | human leaks | legacy leaks | human layerGains | legacy layerGains | human dmg | legacy dmg |');
console.log('|---|---|---|---|---|---|---|---|---|---|---|---|---|---|');
for (const s of S) {
  const c = s.compare;
  console.log(`| ${s.seed} | ${s.round} | ${c.humanDeploy} | ${c.legacyDeploy} | ${c.both} | ${c.sameTile} | ${c.sameDir} | ${c.sameItems} | ` +
    `${s.humanFight.leaks} | ${s.legacyFight.leaks} | ${f1(s.humanFight.layerGainSum)} | ${f1(s.legacyFight.layerGainSum)} | ` +
    `${Math.round(s.humanFight.damageDealt ?? 0)} | ${Math.round(s.legacyFight.damageDealt ?? 0)} |`);
}
const sum = (f) => S.reduce((a, s) => a + f(s), 0);
console.log(`\nstates ${S.length} · human finals match ${out.states.filter((s) => s.finalsMatch === true).length}/${out.states.filter((s) => s.finalsMatch != null).length} · ` +
  `errors ${out.states.filter((s) => s.legacyError).length}`);
console.log(`totals: leaks human ${sum((s) => s.humanFight.leaks)} legacy ${sum((s) => s.legacyFight.leaks)} · ` +
  `layerGains human ${f1(sum((s) => s.humanFight.layerGainSum))} legacy ${f1(sum((s) => s.legacyFight.layerGainSum))} · ` +
  `killed human ${sum((s) => s.humanFight.killed || 0)} legacy ${sum((s) => s.legacyFight.killed || 0)} · ` +
  `damage human ${Math.round(sum((s) => s.humanFight.damageDealt || 0))} legacy ${Math.round(sum((s) => s.legacyFight.damageDealt || 0))}`);
const winsOnLeaks = S.filter((s) => s.humanFight.leaks < s.legacyFight.leaks).length;
const tieLeaks = S.filter((s) => s.humanFight.leaks === s.legacyFight.leaks).length;
const winOnGain = S.filter((s) => s.humanFight.layerGainSum > s.legacyFight.layerGainSum).length;
const winOnDmg = S.filter((s) => (s.legacyFight.damageDealt ?? 0) > (s.humanFight.damageDealt ?? 0)).length;
console.log(`per-state: human fewer leaks ${winsOnLeaks}, tied ${tieLeaks}, legacy fewer ${S.length - winsOnLeaks - tieLeaks} · ` +
  `human more layerGains ${winOnGain}/${S.length} · legacy more damage ${winOnDmg}/${S.length}`);

if (HYBRID) {
  const H = out.states.filter((s) => s.hybridCompare && s.hybridFight && s.humanFight && s.legacyFight);
  console.log('\nhybrid = human lineup + legacy planLayout placement');
  console.log('\n| seed | R | human lineup tiles kept by legacy | human leaks | legacy leaks | hybrid leaks | human gains | legacy gains | hybrid gains | human dmg | legacy dmg | hybrid dmg |');
  console.log('|---|---|---|---|---|---|---|---|---|---|---|---|');
  for (const s of H) {
    const hc = s.hybridCompare;
    console.log(`| ${s.seed} | ${s.round} | ${hc.sameTile}/${hc.both} | ${s.humanFight.leaks} | ${s.legacyFight.leaks} | ${s.hybridFight.leaks} | ` +
      `${f1(s.humanFight.layerGainSum)} | ${f1(s.legacyFight.layerGainSum)} | ${f1(s.hybridFight.layerGainSum)} | ` +
      `${Math.round(s.humanFight.damageDealt ?? 0)} | ${Math.round(s.legacyFight.damageDealt ?? 0)} | ${Math.round(s.hybridFight.damageDealt ?? 0)} |`);
  }
  const hs = (f) => H.reduce((a, s) => a + f(s), 0);
  console.log(`hybrid totals: leaks human ${hs((s) => s.humanFight.leaks)} hybrid ${hs((s) => s.hybridFight.leaks)} legacy ${hs((s) => s.legacyFight.leaks)} · ` +
    `gains human ${f1(hs((s) => s.humanFight.layerGainSum))} hybrid ${f1(hs((s) => s.hybridFight.layerGainSum))} legacy ${f1(hs((s) => s.legacyFight.layerGainSum))} · ` +
    `killed human ${hs((s) => s.humanFight.killed || 0)} hybrid ${hs((s) => s.hybridFight.killed || 0)} legacy ${hs((s) => s.legacyFight.killed || 0)} · ` +
    `damage human ${Math.round(hs((s) => s.humanFight.damageDealt || 0))} hybrid ${Math.round(hs((s) => s.hybridFight.damageDealt || 0))} legacy ${Math.round(hs((s) => s.legacyFight.damageDealt || 0))}`);
  const hFewer = H.filter((s) => s.hybridFight.leaks < s.legacyFight.leaks).length;
  const hMore = H.filter((s) => s.hybridFight.layerGainSum > s.legacyFight.layerGainSum).length;
  console.log(`hybrid vs legacy per-state: hybrid fewer leaks ${hFewer}/${H.length} · hybrid more layerGains ${hMore}/${H.length}`);
}
