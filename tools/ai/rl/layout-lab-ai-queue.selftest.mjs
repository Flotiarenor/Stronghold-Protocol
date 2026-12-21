// tools/ai/rl/layout-lab-ai-queue.selftest.mjs — headless end-to-end check of the layout lab's 「AI（新策略）最漏局面队列」
// mode (ws + the shared sim as the "browser"; no real browser needed).
//
//   node tools/ai/rl/layout-lab-ai-queue.selftest.mjs [--queue tools/ai/rl/layout-worst-queue-ai.json]
//
// What it proves (and asserts):
//   1. spawn layout-lab.mjs --ai-queue (default queue): ws hello → room.create(test) → contentReady → room.start →
//      the FIRST AI-worst entry is replayed from the bot match itself (bot seat, the unit-score arm chess + legacy
//      arrange/rehearsal): labInfo says mode 'ai-queue', awaiting, seed/round = entry, queue.source 'ai', arm 'chess',
//      queue.aiLeaks = the AI's recorded leaks, and the browser's m.private.board equals the AI's recorded board (the
//      board the bot pressed Ready with, pre-placed for the player). m.public carries test / lab / aiLab (the docks).
//   2. Ready on that UNCHANGED board → the browser sim reports the battle → the result equals the AI's recorded
//      aiFight (leaks / killed / total / layerGainSum / damageDealt) — the replayed state is the AI's own state.
//   3. accept → the NEXT AI entry is opened (fresh replay + resync): its seed/round/board/aiLeaks are entry 2's.
//   4. on entry 2: g.move a piece (board changed) → Ready → result → it differs from the AI's recorded result (the
//      changed layout changed the outcome) → POST /__lab/rearrange → the same entry is replayed again: digestOk, round
//      unchanged, the board is back to the AI's original, awaiting; move again → Ready → result → accept → entry 3.
//   5. JSONL under out/layout-lab-ai-queue-selftest/: queue-open / handover / ready / result / decision / attempt /
//      rearrange / next rows; attempts carry the queue entry (id, seed, round, arm, aiLeaks, aiFight); attempt #1
//      accepted, #2 rearranged (accepted false), #3 accepted.
//   6. a 2-entry mini queue (same entries) run to the end: after the last accept {advanced:false, exhausted:true},
//      live.ended=true, queue.exhausted=true, awaiting=false.
//
// The launcher children are killed at the end; the out dir is recreated on every run.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
import { TestClient } from '../../../test/helpers/wsClient.js';
import { attachWsSimClient } from '../../../test/match/simClient.js';
import { getVersionData, setData } from '../../../server/data.js';
import { DataSource } from '../../../server/sim/simdata.js';
import { installOfficialBounds, officialBoundsOf } from '../../../shared/plugins/officialBounds.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.join(HERE, 'out', 'layout-lab-ai-queue-selftest');
const CLI = path.join(HERE, 'layout-lab.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const arg = (name, d) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const QUEUE = path.resolve(ROOT, arg('queue', 'tools/ai/rl/layout-worst-queue-ai.json'));

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const VERSION_DATA = getVersionData(VERSION, { log: quietLog });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

let child = null;
process.on('exit', () => { try { child?.kill(); } catch { /* ignore */ } });

const getStatus = async (base) => (await fetch(base + '/__lab/status')).json();
const post = async (base, p, body) => (await fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();
async function ok(c, msg, label) {
  const r = await c.request(msg);
  if (r.t !== 'ok') throw new Error(`${label || msg.t} refused: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
const latestPublic = (c) => latest(c, 'm.public');
const latestPrivate = (c) => latest(c, 'm.private');
async function waitFor(fn, what, timeout = 60000) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch { v = null; }
    if (v) return v;
    // surface the lab's own errors instead of a bare timeout
    if (Date.now() - t0 > timeout) {
      let extra = '';
      try { const s = await getStatus(BASE); extra = JSON.stringify(s && s.live ? { mode: s.live.mode, round: s.live.round, phase: s.live.phase, awaiting: s.live.awaiting, queue: s.live.queue && { id: s.live.queue.id, position: s.live.queue.position } } : s).slice(0, 400); } catch { /* ignore */ }
      throw new Error(`timeout waiting for ${what} ${extra}`);
    }
    await sleep(30);
  }
}
let BASE = '';
let ROOM = null;   // the room.state received after room.create (content.cs / content.vs = the room's content identity)
const publicWhere = (c, pred) => { const p = latestPublic(c); return p && pred(p) ? p : null; };

const boardKeys = (board) => (board || []).map((p) => `${p.uid}|${p.kind}|${p.id}|${p.row}|${p.col}|${p.dir}|${(p.items || []).map((x) => x.id ?? x).join('+')}`).sort();
const privateBoardKeys = (priv) => boardKeys(priv?.board || []);
const entryBoardKeys = (e) => boardKeys(e.ai?.board || []);

/** Candidate board tiles (own deploy region rows 9..12 × cols 2..10). */
const TILES = [];
for (let r = 12; r >= 9; r--) for (const col of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, col]);
async function moveOne(c) {
  const priv = latestPrivate(c);
  const pieces = (priv.board || []).filter((p) => p && p.kind === 'chess').map((p) => ({ uid: p.uid, id: p.id, row: p.row, col: p.col, dir: p.dir }));
  for (const piece of pieces) {
    for (const [row, col] of TILES) {
      for (const dir of ['UP', 'DOWN', 'LEFT', 'RIGHT']) {
        if (piece.row === row && piece.col === col && (piece.dir || 'RIGHT') === dir) continue;
        const r = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row, col }, dir });
        if (r.t === 'ok') { await sleep(120); return { uid: piece.uid, id: piece.id, row, col, dir }; }
      }
    }
  }
  return null;
}

const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function startLauncher(extraArgs, outDir) {
  child = spawn(process.execPath, [CLI, '--port', '0', '--host', '127.0.0.1', ...extraArgs, '--out', outDir], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  let port = null;
  const t0 = Date.now();
  while (!port) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
    if (m) port = Number(m[1]);
    if (child.exitCode != null) throw new Error(`launcher exited early (${child.exitCode})\n${stdout}\n${stderr}`);
    if (Date.now() - t0 > 30000) throw new Error(`launcher did not print its URL\n${stdout}\n${stderr}`);
    await sleep(50);
  }
  BASE = `http://127.0.0.1:${port}`;
  return { port, base: BASE, output: () => ({ stdout, stderr }) };
}

async function connectAndStart(port) {
  const c = await TestClient.connect(`ws://127.0.0.1:${port}/ws`);
  c.id = (await c.hello('AiQueueLab')).playerId;
  c.sim = attachWsSimClient(c, { ds: DS, pace: 'instant', speed: 40, withCs: true });
  await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION, test: true }, 'room.create');
  const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
  ROOM = rs;
  await ok(c, { t: 'room.contentReady', cs: rs.content && rs.content.cs, ok: true }, 'room.contentReady');
  await waitFor(() => { const s = latest(c, 'room.state'); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
  await ok(c, { t: 'room.start' }, 'room.start');
  return c;
}

const waitResult = async (what, timeout = 180000) => waitFor(async () => { const s = await getStatus(BASE); return s.live && s.live.pending && s.live.pending.hasResult ? s : null; }, what, timeout);
const waitAwaiting = async (position, id, timeout = 180000) => waitFor(async () => { const s = await getStatus(BASE); return s.live && s.live.awaiting && s.live.queue && s.live.queue.position === position && s.live.queue.id === id ? s : null; }, `awaiting entry ${position} ${id}`, timeout);

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const queue = JSON.parse(fs.readFileSync(QUEUE, 'utf8'));
  const E = queue.entries;
  assert.ok(E.length >= 3, 'queue needs at least 3 entries');
  const e0 = E[0], e1 = E[1], e2 = E[2];
  log(`[1] AI queue ${path.relative(ROOT, QUEUE)}: ${E.length} entries · arm ${queue.arm} · ${queue.seedsRun} AI games / ${queue.roundsTotal} rounds; first ${e0.id} seed ${e0.seed} R${e0.round} AI leaks ${e0.aiLeaks}`);
  // the queue itself: AI-leaks ranking, every entry is an AI state
  assert.equal(queue.source, 'ai'); assert.ok(E.every((e) => e.source === 'ai' && Number.isFinite(e.aiLeaks) && e.aiLeaks > 0 && e.ai && Array.isArray(e.ai.board)), 'every entry is an AI state with aiLeaks > 0 and a board');
  for (let i = 1; i < E.length; i++) assert.ok(E[i - 1].aiLeaks >= E[i].aiLeaks, 'queue is ordered by AI leaks desc');
  // 莱塔尼亚线: the default queue is the AI with its plan focus forced to lethaniaShip (not the legacy heuristic focus)
  assert.equal(queue.focus, 'lethaniaShip', 'queue.focus = lethaniaShip (the 莱塔尼亚 line)');
  assert.equal(queue.strategy, 'lethania', 'queue.strategy = lethania');
  assert.ok(E.every((e) => (e.focus !== undefined ? e.focus : queue.focus) === 'lethaniaShip'), 'every entry was generated with focus lethaniaShip');
  // 莱塔尼亚线 plan is dynamic: bonds[0] = the current goal bond (莱塔尼亚3 → 奥术3 → 精准3 → 莱塔尼亚6); every entry's
  // ready-time plan is one of those bonds, and the plan's bonds are a subset of the three line bonds
  const LINE_BONDS_SET = ['lethaniaShip', 'arcaneShip', 'preciShip'];
  assert.ok(E.every((e) => e.ai && e.ai.lethania && e.ai.lethania.line && Array.isArray(e.ai.lethania.line.plan) && e.ai.lethania.line.plan.length >= 1), 'every entry records its goal-ordered plan at the ready-time snapshot');
  for (const e of E) { const pl = (e.ai.lethania.line.plan || []).map((s) => String(s).split(':')[0]); assert.ok(pl.every((b) => LINE_BONDS_SET.includes(b)), `entry ${e.id}: plan bonds are line bonds (${pl})`); assert.equal(pl[0], e.ai.lethania.focus, `entry ${e.id}: focus = plan bonds[0]`); assert.deepEqual(Object.keys(e.ai.lethania.line.counts || {}).sort(), ['arcaneShip', 'lethaniaShip', 'preciShip']); }
  assert.ok(E.every((e) => e.ai.lethania.lethaniaDeploy >= 1), 'every queued AI board fields at least one 莱塔尼亚 operator');
  assert.ok(e0.ai.lethania.lethaniaDeploy >= 3 && e0.ai.lethania.lethaniaTier >= 1, `the first entry's ready-time board is a 莱塔尼亚 board (deploy ${e0.ai.lethania.lethaniaDeploy}/${e0.ai.lethania.deployChess}, tier ${e0.ai.lethania.lethaniaTier})`);
  const qs = queue.lethaniaStats;
  assert.ok(qs && qs.roundsWithFocusLethania > 0 && qs.roundsWithFocusLethania <= qs.rounds, 'lethaniaStats: the plan led with lethaniaShip in some rounds (it leads with the current goal bond)');
  assert.ok(qs.purchases && qs.purchases.lethaniaShareOfChess >= 0.2, 'lethaniaStats: a real share of the bought chess are 莱塔尼亚 members');
  assert.ok(qs.milestones && qs.milestones.matchesReaching, 'lethaniaStats.milestones exists');
  assert.equal(qs.milestones.matchesReaching.lethania3, queue.seedsRun, 'line: 莱塔尼亚 count>=3 reached in every game');
  assert.ok(qs.milestones.matchesReaching.level5 <= queue.seedsRun, 'line: L5 reached at most in some games');
  log(`    line: focus=${queue.focus} strategy=${queue.strategy} arm=${queue.arm} · record ${queue.lethaniaStats?.matches?.filter((m) => m.victory).length ?? '?'}/${queue.seedsRun} wins · goal-ordered plan; 莱塔尼亚 evidence: plan-leads lethania ${qs.roundsWithFocusLethania}/${qs.rounds} rounds, owned share avg ${qs.avgLethaniaOwnedShare}, deployed share avg ${qs.avgLethaniaDeployShare}, bought ${qs.purchases.lethaniaChess}/${qs.purchases.chess} chess (${Math.round(qs.purchases.lethaniaShareOfChess * 100)}%), active ${qs.roundsWithLethaniaActive} rounds, tier>=2 ${qs.roundsWithLethaniaTierAtLeast2}`);
  { const mr = qs.milestones.matchesReaching; const mf = qs.milestones.medianFirstRound; log(`    goals: reached 莱3 ${mr.lethania3}/${queue.seedsRun} · 奥3 ${mr.arcane3} · 精3 ${mr.preci3} · 莱6 ${mr.lethania6} · levels L2 ${mr.level2} L3 ${mr.level3} L4 ${mr.level4} L5 ${mr.level5}; median first round 莱3 R${mf.lethania3} 奥3 R${mf.arcane3} 精3 R${mf.preci3} 莱6 R${mf.lethania6} L2 R${mf.level2} L3 R${mf.level3} L4 R${mf.level4} L5 R${mf.level5}`); }
  const srv = await startLauncher(['--ai-queue'], OUT);
  log(`    launcher up on ${srv.base}`);
  const c = await connectAndStart(srv.port);

  // ---- entry 1: handover ---------------------------------------------------------------------------------------
  log(`[2] entry 1 (${e0.id} seed ${e0.seed} R${e0.round} AI leaks ${e0.aiLeaks}) — handover: AI match replayed to the AI's own pre-ready board`);
  const st1 = await waitAwaiting(1, e0.id);
  let L = st1.live;
  assert.equal(L.mode, 'ai-queue');
  assert.equal(L.seed, e0.seed); assert.equal(L.round, e0.round); assert.equal(L.phase, 'PREP');
  assert.equal(L.arm, queue.arm, 'the arm the queue was generated with');
  assert.equal(L.queue.id, e0.id); assert.equal(L.queue.source, 'ai'); assert.equal(L.queue.seed, e0.seed); assert.equal(L.queue.round, e0.round);
  assert.equal(L.queue.arm, e0.arm || queue.arm);
  assert.equal(L.queue.total, E.length); assert.equal(L.queue.position, 1);
  assert.equal(L.queue.aiLeaks, e0.aiLeaks, 'queue shows the AI\'s recorded leaks');
  assert.equal(L.focus, 'lethaniaShip', 'labInfo.focus = the 莱塔尼亚 line');
  assert.equal(L.strategy, 'lethania', 'labInfo.strategy = lethania');
  assert.equal(L.queue.focus, 'lethaniaShip', 'labInfo.queue.focus = lethaniaShip');
  assert.equal(L.queue.strategy, 'lethania', 'labInfo.queue.strategy = lethania');
  assert.equal(L.test.on, true, 'inner match runs as a test room');
  assert.equal(L.skip.available, 0);
  const priv1 = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && p.board !== undefined ? p : null; }, 'm.private of entry 1');
  const pub1 = await waitFor(() => publicWhere(c, (p) => p.round === e0.round && p.phase === 'PREP' && p.lab === true && p.aiLab && p.aiLab.mode === 'layout'), `m.public R${e0.round} PREP with lab marks`);
  assert.equal(pub1.test, true, 'm.public.test (test room → built-in 测试 dock)');
  assert.deepEqual(privateBoardKeys(priv1), entryBoardKeys(e0), 'the browser board equals the AI\'s recorded board for that round (pre-placed)');
  assert.equal(priv1.ready, false, 'handed over before Ready');
  assert.equal(L.queue.boardPreset.pieces, e0.ai.board.length);
  // the replayed board must be the 莱塔尼亚 board of the record: count deployed chess whose bonds include lethaniaShip
  const lethaniaBondOf = (id) => (VERSION_DATA.chess?.[id]?.bonds || []).includes('lethaniaShip');
  const boardLethania = (priv1.board || []).filter((p) => p && p.kind === 'chess' && lethaniaBondOf(p.id));
  const boardChessN = (priv1.board || []).filter((p) => p && p.kind === 'chess').length;
  assert.equal(boardLethania.length, e0.ai.lethania.lethaniaDeploy, 'live 莱塔尼亚 deployed count == the AI record\'s ready-time count');
  assert.ok(boardLethania.length >= 3, `the AI's board for entry 1 plays 莱塔尼亚 (${boardLethania.length}/${boardChessN} deployed chess, tier ${e0.ai.lethania.lethaniaTier} active)`);
  log(`    live board: ${boardLethania.length}/${boardChessN} deployed chess are 莱塔尼亚 (${[...new Set(boardLethania.map((p) => p.id.replace(/_b$/, '')))].length} distinct ids); record: owned ${e0.ai.lethania.lethaniaOwned}/${e0.ai.lethania.ownedChess}, tier ${e0.ai.lethania.lethaniaTier}, layers ${e0.ai.lethania.lethaniaLayers}`);
  assert.equal(L.funds, e0.ai.funds, 'handover funds equal the AI\'s recorded funds'); assert.equal(L.level, e0.ai.level, 'handover level equals the AI\'s recorded level');
  // the inner match must carry the ROOM's content identity (spread from the lobby's opts) — a b.start spec without
  // `cs` makes the browser runner load the vanilla sim instead of the room's act3 content and never report a result
  // (the "COMBAT forever, only 跳过战斗 works" bug reported on the first --ai-queue playtest)
  const roomCs = ROOM && ROOM.content && ROOM.content.cs;
  assert.ok(typeof roomCs === 'string' && roomCs.length > 0, 'room.state.content.cs exists');
  assert.equal(L.diag.cs, roomCs, 'inner.cs == the room content set (m.public/b.start will name it)');
  assert.equal(L.diag.opts.cs, roomCs, 'the host opts (this._opts) carry the same cs');
  assert.equal(L.diag.cs, L.diag.opts.cs, 'inner.cs == this._opts.cs');
  assert.equal(L.diag.version, VERSION, 'inner.version == act3autochess@V3_1_1 (the versioned room\'s registry id)');
  assert.equal(L.diag.version, L.diag.opts.version, 'inner.version == this._opts.version');
  assert.equal(L.diag.requireCs, true, 'inner.requireCs (a versioned room requires cs on b.result)');
  assert.equal(L.diag.opts.requireCs, true, 'opts.requireCs');
  if (ROOM.content.vs) { assert.equal(L.diag.vs, ROOM.content.vs, 'inner.vs == the room visual set'); assert.equal(L.diag.vs, L.diag.opts.vs, 'inner.vs == this._opts.vs'); }
  // 自选编队: the AI-queue replay brings the human's empty list (no synthesized bot roster, no 自选 stock)
  assert.ok(L.diag.diy, 'diag.diy');
  assert.equal(L.diag.diy.bring, 0, 'diyBring = [] (the human recorder\'s g.diyBring { slots: [] })');
  assert.equal(L.diag.diy.roster, 0, 'no bot-synthesized 自选 roster');
  assert.equal(L.diag.diy.stock, 0, 'empty 自选 stock');
  log(`    DIY: bring=${L.diag.diy.bring} slots, roster=${L.diag.diy.roster}, stock=${L.diag.diy.stock}, banned=${L.diag.diy.banned} (human-style 禁用自选)`);
  log(`    inner identity: cs=${String(L.diag.cs).slice(0, 12)}… == opts.cs == room.content.cs; version=${L.diag.version} == opts.version; requireCs=${L.diag.requireCs}; vs=${L.diag.vs ? String(L.diag.vs).slice(0, 12) + '…' : null}; rules=${L.diag.rules} offers=${L.diag.offers}`);
  log(`    awaiting=true round=${L.round} board=${entryBoardKeys(e0).length} pieces (== AI board) funds=${L.funds} level=${L.level} lp=${L.lp} band=${L.band} test=${L.test.on} queue.aiLeaks=${L.queue.aiLeaks} arm=${L.queue.arm}`);

  // ---- Ready on the unchanged AI board → result must equal the recorded AI result ------------------------------
  log('[3] Ready on the unchanged AI board → result must equal the AI\'s recorded aiFight');
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready #1');
  const st2 = await waitResult('entry 1 result');
  const res1 = st2.live.pending.result;
  const af = e0.aiFight;
  assert.equal(res1.leaks, af.leaks, `leaks vs aiFight (${res1.leaks} vs ${af.leaks})`);
  assert.equal(res1.killed, af.killed, 'killed vs aiFight');
  assert.equal(res1.total, af.total, 'total vs aiFight');
  assert.equal(Math.round(res1.layerGainSum), Math.round(af.layerGainSum), 'layerGainSum vs aiFight');
  assert.equal(res1.damageDealt, Math.round(af.damageDealt), 'damageDealt vs aiFight');
  assert.equal(st2.live.pending.queue.id, e0.id, 'the attempt carries the queue entry');
  // 阵亡/对局结束（LP → 0）：host 自动定案 —— pending 仍是那次摆放的结果（decided:'defeat'），attempt + decision 已写盘
  const died1 = e0.ai.lpAfter === 0;
  if (died1) {
    await waitFor(async () => { const x = await getStatus(BASE); return x.live && x.live.matchEnded === true && x.live.pending && x.live.pending.decided === 'defeat' ? x : null; }, 'entry 1 defeat auto-finalized');
    const s2 = await getStatus(BASE);
    st2.live = s2.live;
    assert.equal(st2.live.matchEnded, true, 'entry 1: the AI board is the AI\'s death round → the match ends');
    assert.equal(st2.live.pending.decided, 'defeat', 'labInfo.pending still shows the auto-decided attempt');
    assert.equal(st2.live.pending.auto, true); assert.equal(st2.live.pending.accepted, false); assert.equal(st2.live.pending.reason, 'defeat');
    const rowsNow = readLines(st2.live.outFile);
    assert.ok(rowsNow.some((r) => r.kind === 'decision' && r.by === 'auto' && r.accepted === false && r.reason === 'defeat' && r.attempt === 1), 'decision row recorded on defeat (by=auto, accepted=false, reason=defeat)');
    const attNow = rowsNow.filter((r) => r.kind === 'attempt');
    assert.equal(attNow.length, 1, 'attempt row recorded on defeat'); assert.equal(attNow[0].accepted, false); assert.equal(attNow[0].reason, 'defeat');
    assert.ok(attNow[0].layout && attNow[0].layout.board.length === e0.ai.board.length, 'the attempt keeps the ready-time layout');
    assert.equal(attNow[0].result.leaks, af.leaks, 'the attempt keeps the result');
    assert.equal(attNow[0].decidedBy, 'auto');
    log(`    defeat (LP ${died1 ? '→ 0' : ''}): auto-finalized attempt#1 accepted=false reason=defeat (decision by=auto) · ready layout ${attNow[0].layout.board.length} pieces + result leaks=${attNow[0].result.leaks} are in the attempt row; pending still shown (decided:defeat)`);
  } else { assert.equal(st2.live.matchEnded, false, 'entry 1 (AI survived): the match is still running'); log('    entry 1 survived: pending attempt awaiting 「接受 / 重新摆放」'); }
  // the battle the browser was asked to run: b.start's spec must name the room's content set + version, and the
  // browser's b.result must carry the same cs (the server's requireCs check accepts it as the client's own result)
  const starts = (c.sim.starts || []).filter((m) => m && m.spec);
  assert.ok(starts.length >= 1, 'the browser received a b.start');
  const bstart = starts[starts.length - 1];
  assert.equal(bstart.spec.cs, roomCs, 'b.start spec.cs == the room content set (the browser runner loads the sim from it)');
  assert.equal(bstart.spec.version, VERSION, 'b.start spec.version == act3autochess@V3_1_1');
  if (ROOM.content.vs) assert.equal(bstart.spec.vs, ROOM.content.vs, 'b.start spec.vs == the room visual set');
  const sentResults = (c.sim.log || []).filter((m) => m && m.t === 'b.result');
  assert.ok(sentResults.length >= 1, 'the browser sent a b.result');
  assert.equal(sentResults[sentResults.length - 1].cs, roomCs, 'b.result cs == the room content set');
  log(`    b.start spec: cs=${String(bstart.spec.cs).slice(0, 12)}… version=${bstart.spec.version} vs=${bstart.spec.vs ? String(bstart.spec.vs).slice(0, 12) + '…' : null}; browser b.result cs=${String(sentResults[sentResults.length - 1].cs).slice(0, 12)}…`);
  log(`    result: leaks=${res1.leaks} killed=${res1.killed}/${res1.total} layerGains=${res1.layerGainSum} damage=${res1.damageDealt}  (AI record: leaks=${af.leaks} killed=${af.killed}/${af.total} layerGains=${af.layerGainSum} damage=${Math.round(af.damageDealt)})`);

  // ---- accept → next AI entry ------------------------------------------------------------------------------------
  log(`[4] accept → next AI entry (${e1.id} seed ${e1.seed} R${e1.round} AI leaks ${e1.aiLeaks})`);
  const acc1 = await post(BASE, '/__lab/accept', {});
  assert.equal(acc1.ok, true); assert.equal(acc1.advanced, true, `advance failed: ${JSON.stringify(acc1).slice(0, 300)}`);
  assert.equal(acc1.accepted, died1 ? false : true, died1 ? 'accept after a defeat advances; the attempt stays accepted=false / reason=defeat' : 'accept records accepted=true');
  if (died1) assert.equal(acc1.alreadyDecided, 'defeat', 'labAccept reports the attempt was already decided (defeat)');
  const st3 = await waitAwaiting(2, e1.id);
  L = st3.live;
  assert.equal(L.seed, e1.seed); assert.equal(L.round, e1.round); assert.equal(L.queue.position, 2);
  assert.equal(L.queue.aiLeaks, e1.aiLeaks); assert.equal(L.queue.arm, e1.arm || queue.arm);
  const priv2 = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && p.board !== undefined && JSON.stringify(privateBoardKeys(p)) === JSON.stringify(entryBoardKeys(e1)) ? p : null; }, 'm.private board of entry 2');
  assert.deepEqual(privateBoardKeys(priv2), entryBoardKeys(e1), 'entry 2 board = its AI record board');
  log(`    entry 2 handover: seed=${L.seed} R${L.round} board=${entryBoardKeys(e1).length} pieces (== AI board) funds=${L.funds} level=${L.level} queue.aiLeaks=${L.queue.aiLeaks}`);

  // ---- entry 2: change the board → Ready → result differs → rearrange (same state) -----------------------------------
  log('[5] entry 2: move a piece → Ready → result → should differ from the AI\'s recorded result → rearrange (same entry replayed, board restored)');
  const mv = await moveOne(c);
  assert.ok(mv, 'g.move accepted');
  await waitFor(() => { const p = latestPrivate(c); return p && JSON.stringify(privateBoardKeys(p)) !== JSON.stringify(entryBoardKeys(e1)) ? p : null; }, 'board changed after g.move');
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready #2');
  const st4 = await waitResult('entry 2 result');
  const res2 = st4.live.pending.result;
  assert.ok(res2 && Number.isFinite(res2.leaks) && Number.isFinite(res2.damageDealt) && Number.isFinite(res2.killed), 'result numbers');
  assert.equal(st4.live.pending.queue.id, e1.id);
  const af2 = e1.aiFight;
  const changed = res2.leaks !== af2.leaks || res2.damageDealt !== Math.round(af2.damageDealt) || res2.killed !== af2.killed || res2.total !== af2.total;
  assert.ok(changed, `a changed layout gives a different result than the AI's record (player: ${JSON.stringify({ leaks: res2.leaks, killed: res2.killed, total: res2.total, damage: res2.damageDealt })} vs AI: ${JSON.stringify({ leaks: af2.leaks, killed: af2.killed, total: af2.total, damage: Math.round(af2.damageDealt) })})`);
  log(`    moved uid ${mv.uid} ${mv.id} → (${mv.row},${mv.col}) ${mv.dir}; result attempt #${st4.live.pending.id}: leaks=${res2.leaks} killed=${res2.killed}/${res2.total} layerGains=${res2.layerGainSum} damage=${res2.damageDealt}  (AI had leaks=${af2.leaks} killed=${af2.killed}/${af2.total} damage=${Math.round(af2.damageDealt)} → changed)`);
  const pubBefore = latestPublic(c);
  const rr = await post(BASE, '/__lab/rearrange', {});
  assert.equal(rr.ok, true, `rearrange failed: ${JSON.stringify(rr).slice(0, 400)}`);
  assert.equal(rr.digestOk, true, 'rearrange digest equals the handover digest of the same entry');
  assert.equal(rr.round, e1.round); assert.equal(rr.entry, e1.id);
  const st5 = await waitAwaiting(2, e1.id, 120000);
  assert.equal(st5.live.pending, null, 'pending cleared by the rearrange decision');
  await waitFor(() => publicWhere(c, (x) => x.round === e1.round && x.phase === 'PREP' && x !== pubBefore), 'fresh m.public of entry 2 after rearrange');
  const priv3 = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && p !== priv2 && JSON.stringify(privateBoardKeys(p)) === JSON.stringify(entryBoardKeys(e1)) ? p : null; }, 'm.private board restored after rearrange');
  assert.deepEqual(privateBoardKeys(priv3), entryBoardKeys(e1), 'board equals the AI record board again (the move is undone)');
  assert.equal(st5.live.attempts, 2, 'attempts stay recorded (1 accepted + 1 rearranged)');
  log(`    rearrange ok: digestOk=${rr.digestOk} ms=${rr.ms} round=${rr.round}; awaiting=${st5.live.awaiting} attempts=${st5.live.attempts} board restored (${entryBoardKeys(e1).length} pieces)`);

  // ---- again: move → Ready → result → accept → entry 3 --------------------------------------------------------------
  log('[6] entry 2 again: move → Ready → result → accept → entry 3');
  const mv2 = await moveOne(c);
  assert.ok(mv2, 'second g.move accepted');
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready #3');
  const st6 = await waitResult('entry 2 result #2');
  const res3 = st6.live.pending.result;
  assert.ok(res3 && Number.isFinite(res3.leaks), 'result #2 numbers');
  const acc2 = await post(BASE, '/__lab/accept', {});
  assert.equal(acc2.ok, true); assert.equal(acc2.advanced, true, `advance 2 failed: ${JSON.stringify(acc2).slice(0, 300)}`);
  const st7 = await waitAwaiting(3, e2.id);
  L = st7.live;
  assert.equal(L.seed, e2.seed); assert.equal(L.round, e2.round);
  await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && JSON.stringify(privateBoardKeys(p)) === JSON.stringify(entryBoardKeys(e2)) ? p : null; }, 'm.private board of entry 3');
  log(`    entry 3 handover: ${e2.id} seed=${L.seed} R${L.round} board=${entryBoardKeys(e2).length} pieces (== AI board) queue.aiLeaks=${L.queue.aiLeaks}; result #2 leaks=${res3.leaks} damage=${res3.damageDealt}`);

  // ---- JSONL ---------------------------------------------------------------------------------------------------
  log('[7] JSONL rows');
  const outFile = st7.live.outFile;
  const rows = readLines(outFile);
  const by = (k) => rows.filter((r) => r.kind === k);
  assert.equal(by('queue-open').length, 1);
  assert.ok(by('handover').length >= 3, 'handover rows (entry 1, 2 after rearrange, 2 again, 3)');
  assert.equal(by('ready').length, 3, 'ready rows: 3 attempts');
  assert.equal(by('result').length, 3, 'result rows: 3 attempts');
  assert.equal(by('decision').length, 3, 'decision rows: accept / rearrange / accept');
  assert.equal(by('attempt').length, 3, 'attempt rows');
  const atts = by('attempt');
  const died3 = !!(st6.live.pending && st6.live.pending.decided === 'defeat');
  assert.deepEqual(atts.map((a) => a.accepted), [died1 ? false : true, false, died3 ? false : true], 'accepted flags: attempt1 (accept→true / defeat→false) · rearrange→false · attempt3 (accept→true / defeat→false)');
  if (died1) { assert.equal(atts[0].reason, 'defeat', 'attempt 1 carries reason=defeat'); assert.equal(atts[0].decidedBy, 'auto'); }
  if (died3) { assert.equal(atts[2].reason, 'defeat', 'attempt 3 carries reason=defeat'); assert.equal(atts[2].decidedBy, 'auto'); }
  assert.equal(atts.filter((a) => a.result).length, 3, 'all 3 attempts carry their result');
  assert.equal(atts.filter((a) => a.layout && a.layout.board.length > 0).length, 3, 'all 3 attempts carry the ready-time layout');
  assert.ok(by('decision').every((d) => d.by === 'auto' ? (d.reason === 'defeat' && d.accepted === false) : true), 'auto decisions are defeat / accepted=false');
  assert.deepEqual(atts.map((a) => a.queue.id), [e0.id, e1.id, e1.id], 'attempt rows carry the queue entry ids');
  assert.equal(atts[0].queue.aiLeaks, e0.aiLeaks); assert.equal(atts[0].queue.arm, e0.arm || queue.arm);
  assert.ok(atts[0].layout.board.length === e0.ai.board.length, 'attempt 1 layout = the AI board as handed over');
  assert.ok(atts[1].layout.board.some((p) => p.uid === mv.uid && p.row === mv.row && p.col === mv.col && p.dir === mv.dir), 'attempt 2 layout holds the moved piece at its new tile');
  assert.notDeepEqual(boardKeys(atts[1].layout.board), entryBoardKeys(e1), 'attempt 2 layout differs from the AI board');
  assert.ok(by('rearrange').some((r) => r.ok && r.digestOk && r.entry === e1.id), 'rearrange row ok+digestOk');
  assert.ok(by('next').length >= 2 && by('next').every((r) => r.ok), 'next rows (entry 1→2, 2→3)');
  assert.ok(by('handover')[0].replay && by('handover')[0].replay.arm === queue.arm && by('handover')[0].replay.readySwallowedAtRound === e0.round, 'handover row records the replay (arm, swallowed ready at the round)');
  assert.equal(by('handover')[0].replay.focus, 'lethaniaShip', 'handover replay.focus = lethaniaShip');
  assert.ok(/lethania/.test(by('handover')[0].replay.botStrategyId || ''), `the replayed strategy id names the 莱塔尼亚 focus (${by('handover')[0].replay.botStrategyId})`);
  assert.equal(by('attempt')[0].queue.focus, 'lethaniaShip', 'attempt rows carry queue.focus = lethaniaShip');
  log(`    ${path.basename(outFile)}: queue-open=${by('queue-open').length} handover=${by('handover').length} ready=${by('ready').length} result=${by('result').length} decision=${by('decision').length} attempt=${by('attempt').length} rearrange=${by('rearrange').length} next=${by('next').length}`);
  log(`    attempts: ${atts.map((a) => `#${a.id} ${a.queue.id} seed ${a.seed} R${a.round} accepted=${a.accepted} leaks=${a.result?.leaks}`).join(' | ')}`);
  await post(BASE, '/__lab/shutdown', {});
  for (let i = 0; i < 100 && child.exitCode == null; i++) await sleep(50);
  await c.close().catch(() => {});

  // ---- exhaustion: 2-entry mini queue run to the end ------------------------------------------------------------
  log('[8] queue exhaustion: 2-entry mini queue (same first two entries)');
  const OUT2 = path.join(OUT, 'mini');
  fs.mkdirSync(OUT2, { recursive: true });
  const miniFile = path.join(OUT2, 'queue-mini.json');
  fs.writeFileSync(miniFile, JSON.stringify({ ...queue, entries: [e0, e1], selected: 2, top: 2 }));
  const srv2 = await startLauncher(['--ai-queue', miniFile], OUT2);
  const c2 = await connectAndStart(srv2.port);
  let lastMiniPriv = null;   // wait for a FRESH m.private of each entry (the previous entry's card is still in the log)
  for (let n = 1; n <= 2; n++) {
    const e = n === 1 ? e0 : e1;
    const s1 = await waitFor(async () => { const s = await getStatus(BASE); return s.live && s.live.awaiting && s.live.queue.position === n ? s : null; }, `mini awaiting ${n}`, 180000);
    assert.equal(s1.live.queue.id, e.id); assert.equal(s1.live.queue.total, 2);
    const p = await waitFor(() => { const q = latestPrivate(c2); return q && q.playerId === c2.id && q.board !== undefined && q !== lastMiniPriv ? q : null; }, `fresh mini m.private ${n}`);
    lastMiniPriv = p;
    assert.deepEqual(privateBoardKeys(p), entryBoardKeys(e), `mini entry ${n} board = AI board`);
    await ok(c2, { t: 'g.ready', ready: true }, `mini g.ready ${n}`);
    const sr = await waitResult(`mini result ${n}`);
    assert.equal(sr.live.pending.result.leaks, e.aiFight.leaks, `mini entry ${n}: leaks == AI record`);
    const a = await post(BASE, '/__lab/accept', {});
    assert.equal(a.ok, true); assert.equal(a.accepted, e.ai.lpAfter === 0 ? false : true, `mini entry ${n}: accepted=${a.accepted} (lpAfter ${e.ai.lpAfter})`);
    if (n === 1) { assert.equal(a.advanced, true); assert.equal(a.exhausted ?? false, false); }
    else {
      assert.equal(a.advanced, false, 'no next entry'); assert.equal(a.exhausted, true, 'last accept exhausts the queue');
      const s3 = await getStatus(BASE);
      assert.equal(s3.live.ended, true, 'ended after the last entry'); assert.equal(s3.live.queue.exhausted, true); assert.equal(s3.live.queue.position, 2); assert.equal(s3.live.awaiting, false);
      const rows2 = readLines(s3.live.outFile);
      assert.equal(rows2.filter((r) => r.kind === 'queue-end').length, 1, 'queue-end row');
      log(`    after last accept: advanced=false exhausted=true ended=${s3.live.ended} queue.exhausted=${s3.live.queue.exhausted} position=${s3.live.queue.position}/${s3.live.queue.total} awaiting=${s3.live.awaiting}; mini result leaks (entry 2) = ${sr.live.pending.result.leaks} == AI record`);
    }
  }
  await post(BASE, '/__lab/shutdown', {});
  for (let i = 0; i < 100 && child.exitCode == null; i++) await sleep(50);
  await c2.close().catch(() => {});
  log('');
  log(`ALL OK — AI-queue lab (莱塔尼亚线): entry 1 (${e0.id}) replayed to the AI's board → Ready unchanged → result == AI record → ${died1 ? 'defeat auto-finalized (attempt+decision, accepted=false reason=defeat) → ' : ''}accept → entry 2 (${e1.id}) → move → Ready → result changed → rearrange(digestOk, board restored) → move → Ready → accept → entry 3 (${e2.id}) → mini 2-entry queue exhausted. DIY bring=[] (no bot self-pick).`);
}

main().catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; }).finally(() => { try { child?.kill(); } catch { /* ignore */ } });
