// tools/ai/rl/layout-lab.selftest.mjs — headless end-to-end check of the layout lab (ws + the shared sim as the
// "browser"; no real browser needed).
//
//   node tools/ai/rl/layout-lab.selftest.mjs [--seed 1011]
//
// What it proves (and asserts):
//   1. spawn layout-lab.mjs (child process) → ws hello → room.create(coop/ABYSS/act3) → room.contentReady → room.start
//      → the match's PREP handover of round 1 arrives in the browser without the browser sending infoReady/band: the
//      server auto-answered INFO_CHECK/BAND_DRAFT (复奏) and the bot shopped (hand/funds show it). `labInfo` says
//      awaiting = true, economy done;
//   2. the "player" moves a chess on the board (g.move), presses Ready → the simulated battle runs client-side
//      (b.start → b.result via test/match/simClient.js) → the server records the attempt's layout and, at SETTLE,
//      the battle label (leaks / killed / total / layerGains / damageDealt);
//   3. POST /__lab/rearrange → the server rebuilds the same round's pre-arrange state (no restart, no matchNo change):
//      replay digest equals the stored handover digest (digestOk), the fresh instance becomes live, m.public/m.private
//      are pushed to the browser and the board is back to the handover layout (the player's move is gone);
//   4. move again (a different slot) → Ready → result → POST /__lab/accept → accepted = true; the match continues and
//      the next round's handover arrives (the bot shopped again);
//   5. the JSONL under out/layout-lab-selftest/ holds handover / ready / result / decision / attempt / rearrange rows:
//      attempt #1 accepted = false (rearranged), attempt #2 accepted = true, each with its own layout and result.
//
// The launcher child is killed at the end; the out dir is recreated on every run.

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
const OUT = path.join(HERE, 'out', 'layout-lab-selftest');
const CLI = path.join(HERE, 'layout-lab.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const SEED = (argv.includes('--seed') ? Number(argv[argv.indexOf('--seed') + 1]) : 1011) >>> 0;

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
async function waitFor(fn, what, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(30);
  }
}
const publicWhere = (c, pred) => { const p = latestPublic(c); return p && pred(p) ? p : null; };
async function waitPublic(c, pred, what, timeout = 30000) { return waitFor(() => publicWhere(c, pred), what, timeout); }

/** Candidate board tiles (own deploy region rows 9..12 × cols 2..10). */
const TILES = [];
for (let r = 12; r >= 9; r--) for (const col of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, col]);

/** Move/place one chess (board piece to a different tile/dir, or a hand piece onto a tile); returns the move or null. */
async function moveOne(c, { skip = 0 } = {}) {
  let priv = latestPrivate(c);
  const pieces = [
    ...(priv.board || []).filter((p) => p && p.kind === 'chess').map((p) => ({ uid: p.uid, id: p.id, from: 'board', row: p.row, col: p.col, dir: p.dir })),
    ...(priv.hand || []).filter((p) => p && (p.kind === 'chess' || p.kind === 'token')).map((p) => ({ uid: p.uid, id: p.id, from: 'hand' })),
  ];
  const dirs = ['UP', 'DOWN', 'LEFT', 'RIGHT'];
  let triedAlready = 0;
  for (const piece of pieces) {
    for (const [row, col] of TILES) {
      for (const dir of dirs) {
        if (piece.from === 'board' && piece.row === row && piece.col === col && (piece.dir || 'RIGHT') === dir) continue;
        if (triedAlready++ < skip) continue;
        const r = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row, col }, dir });
        if (r.t === 'ok') { await sleep(80); return { uid: piece.uid, row, col, dir, id: piece.id, from: piece.from }; }
      }
    }
  }
  return null;
}

const startLauncher = async () => {
  child = spawn(process.execPath, [CLI, '--port', '0', '--host', '127.0.0.1', '--seeds', String(SEED), '--out', OUT, '--arm', 'chess'], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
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
  return { port, base: `http://127.0.0.1:${port}`, output: () => ({ stdout, stderr }) };
};

const readLines = (file) => fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));

async function main() {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  log(`[1] spawn layout lab launcher (seed ${SEED}, ${VERSION})`);
  const srv = await startLauncher();
  log(`    up on ${srv.base}`);
  // test rooms are enabled by the launcher (SP_TEST_MODE=1 → lobby.testEnabled); the game page is the stock page
  // (nothing injected), and there is no standalone lab page
  const st0 = await getStatus(srv.base);
  assert.equal(st0.testEnabled, true, 'lobby.testEnabled (SP_TEST_MODE=1)');
  assert.equal(st0.live, null, 'no live match before room.start');
  const page = await (await fetch(srv.base + '/')).text();
  assert.ok(!page.includes('__lab'), 'the game page is NOT modified by the launcher (no injected panel)');
  const labPage = await fetch(srv.base + '/__lab/');
  assert.equal(labPage.status, 404, 'no standalone /__lab/ page');
  const c = await TestClient.connect(`ws://127.0.0.1:${srv.port}/ws`);
  c.id = (await c.hello('LayoutLab')).playerId;
  c.sim = attachWsSimClient(c, { ds: DS, pace: 'instant', speed: 40, withCs: true });

  log('[2] ws: room.create coop/ABYSS/act3 TEST room → contentReady → room.start');
  await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION, test: true }, 'room.create');
  const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
  const cs = rs.content && rs.content.cs;
  assert.ok(cs, 'room.state.content.cs');
  await ok(c, { t: 'room.contentReady', cs, ok: true }, 'room.contentReady');
  await waitFor(() => { const s = latest(c, 'room.state'); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
  await ok(c, { t: 'room.start' }, 'room.start');

  log('[3] the server auto-answered INFO_CHECK/BAND_DRAFT and the bot shopped → wait for round 1 PREP');
  const pub1 = await waitPublic(c, (p) => p.round === 1 && p.phase === 'PREP', 'round 1 PREP');
  assert.ok(pub1, 'round 1 PREP public');
  const st1 = await waitFor(async () => { const s = await getStatus(srv.base); return s.live && s.live.awaiting ? s : null; }, 'lab awaiting at R1');
  assert.equal(st1.live.round, 1);
  assert.equal(st1.live.seed, SEED);
  assert.equal(st1.live.arm, 'chess', 'default layout-lab arm is chess (no items)');
  assert.equal(st1.live.band, 'band_bonus');
  // test room: m.public.test === true (the built-in 测试 dock is the host's), timers on (default), lab flag set
  assert.equal(pub1.test, true, 'm.public.test (test room → built-in test dock)');
  assert.equal(pub1.lab, true, 'm.public.lab (layout-lab dock)');
  assert.equal(pub1.aiLab?.mode, 'layout', 'm.public.aiLab is the additive layout marker');
  const aiStat = await (await fetch(srv.base + '/__ai/status')).json();
  assert.equal(aiStat.schema, 'sp-ai-status/1');
  assert.equal(aiStat.mode, 'layout');
  assert.equal(aiStat.live.round, 1);
  assert.equal(aiStat.can.rearrange, true);
  assert.equal(pub1.testTimers, true, 'test timers are on by default');
  assert.equal(st1.live.test.on, true, 'inner match test flag');
  assert.equal(st1.live.test.timers, true, 'timers on');
  assert.equal(st1.live.test.journal, false, 'lab turns the [test-input] journal off');
  assert.ok(st1.live.auto.infoReady >= 1 && st1.live.auto.band >= 1 && st1.live.auto.economy >= 1, 'auto answers + economy ran');
  const priv1 = await waitFor(() => latestPrivate(c), 'm.private at handover');
  const handoverBoard = JSON.stringify((priv1.board || []).map((p) => [p.uid, p.id, p.row, p.col, p.dir, (p.items || []).map((x) => x.id ?? x)]));
  const handoverHand = (priv1.hand || []).filter(Boolean).length;
  const handoverFunds = priv1.funds;
  log(`    R1 handover: funds=${priv1.funds} hand=${handoverHand} board=${(priv1.board || []).length} band=${priv1.bandId} lp=${priv1.lp}`);
  assert.ok(handoverHand + (priv1.board || []).length > 0, 'the bot bought / owns pieces');
  assert.ok(st1.live.handoverRound === 1, 'handover recorded');

  log('[4] player: move one chess → Ready → battle (simClient) → result');
  const mv = await moveOne(c);
  assert.ok(mv, 'a g.move was accepted');
  log(`    moved uid ${mv.uid} ${mv.id} → (${mv.row},${mv.col}) ${mv.dir}`);
  await sleep(60);
  const beforeReady = latest(c, 'm.private');
  assert.notEqual(JSON.stringify((beforeReady.board || []).map((p) => [p.uid, p.id, p.row, p.col, p.dir, (p.items || []).map((x) => x.id ?? x)])), handoverBoard, 'the board changed after the move');
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready');
  const st2 = await waitFor(async () => { const s = await getStatus(srv.base); return s.live && s.live.pending && s.live.pending.hasResult ? s : null; }, 'round 1 result', 60000);
  const res1 = st2.live.pending.result;
  assert.ok(res1 && Number.isFinite(res1.leaks) && Number.isFinite(res1.damageDealt) && Number.isFinite(res1.killed) && Number.isFinite(res1.layerGainSum), 'result numbers');
  log(`    result attempt #${st2.live.pending.id}: leaks=${res1.leaks} killed=${res1.killed}/${res1.total} layerGains=${res1.layerGainSum} damage=${res1.damageDealt}`);
  const attempt1Id = st2.live.pending.id;

  log('[5] POST /__lab/rearrange → same state again (replay + resync), no restart');
  const rr = await post(srv.base, '/__lab/rearrange', { round: 1 });
  assert.equal(rr.ok, true, `rearrange failed: ${JSON.stringify(rr).slice(0, 400)}`);
  assert.equal(rr.digestOk, true, 'replay state digest equals the handover snapshot');
  assert.equal(rr.round, 1);
  log(`    rearrange ok: digestOk=${rr.digestOk} ms=${rr.ms} round=${rr.round}`);
  // the browser must get the rewritten round 1 PREP state (public + private)
  const pub2 = await waitFor(() => publicWhere(c, (p) => p.round === 1 && p.phase === 'PREP' && p !== pub1), 'round 1 PREP public after rearrange');
  const priv2 = await waitFor(() => { const p = latestPrivate(c); return p && JSON.stringify((p.board || []).map((x) => [x.uid, x.id, x.row, x.col, x.dir, (x.items || []).map((y) => y.id ?? y)])) === handoverBoard ? p : null; }, 'm.private back at the handover board');
  assert.equal(JSON.stringify(priv2.board.map((p) => [p.uid, p.id, p.row, p.col, p.dir, (p.items || []).map((x) => x.id ?? x)])), handoverBoard, 'board equals the handover layout again');
  assert.equal((priv2.hand || []).filter(Boolean).length, handoverHand, 'hand size equals the handover hand');
  assert.equal(priv2.funds, handoverFunds, 'funds equal the handover funds');
  const st3 = await waitFor(async () => { const s = await getStatus(srv.base); return s.live && s.live.awaiting && s.live.round === 1 && !s.live.pending ? s : null; }, 'awaiting again after rearrange');
  assert.equal(st3.live.economyRound, 1);
  assert.equal(st3.live.attempts, 1, 'the first attempt stays recorded');
  log(`    after rearrange: board restored (${priv2.board.length} pieces), funds=${priv2.funds}, hand=${(priv2.hand || []).filter(Boolean).length}; awaiting=${st3.live.awaiting}`);

  log('[6] move again → Ready → 「跳过战斗」 (POST /__lab/skip, the server finishes the same battle) → result → accept');
  const mv2 = await moveOne(c);
  assert.ok(mv2, 'second g.move accepted');
  await sleep(60);
  await ok(c, { t: 'g.ready', ready: true }, 'g.ready #2');
  // the battle of attempt #2 is the same layout as attempt #1 (same state after rearrange → same spec) and it runs
  // in the browser (simClient is playing it). Skip it: the server takes the field over and runs its own headless
  // copy of the SAME BattleSpec to the end, then settles at once. Do not wait for the sim result.
  // wait until the battle is actually running on the client (b.start sent → labInfo.skip.available > 0), then skip
  const stSkip0 = await waitFor(async () => { const s = await getStatus(srv.base); return s.live && s.live.skip && s.live.skip.available > 0 ? s : null; }, 'skip.available > 0 during the battle', 15000);
  assert.equal(stSkip0.live.phase, 'COMBAT', 'the skip button is offered during COMBAT');
  const skip = await post(srv.base, '/__lab/skip', {});
  assert.equal(skip.ok, true, `skip failed: ${JSON.stringify(skip).slice(0, 400)}`);
  assert.ok(skip.skipped >= 1, 'one field was skipped');
  log(`    skip ok: skipped=${skip.skipped} ms=${skip.ms} fields=${JSON.stringify(skip.fields)}`);
  const st4 = await waitFor(async () => { const s = await getStatus(srv.base); return s.live && s.live.pending && s.live.pending.hasResult ? s : null; }, 'round 1 result #2 (after skip)', 30000);
  const res2 = st4.live.pending.result;
  const attempt2Id = st4.live.pending.id;
  assert.notEqual(attempt2Id, attempt1Id, 'a new attempt id');
  // correctness of the skip: the server's own run of the same BattleSpec gives the same numbers as the browser run
  // of attempt #1 (same round, same layout, deterministic battle)
  for (const k of ['leaks', 'killed', 'total', 'layerGainSum', 'damageDealt']) {
    // the client result went through compactResult (damageDealt rounded there); the lab rounds it for the server
    // run too, so the labels compare as the same integers
    assert.equal(Math.round(res2[k]), Math.round(res1[k]), `skip result equals the client-simulated result for ${k} (${JSON.stringify(res2[k])} vs ${JSON.stringify(res1[k])})`);
  }
  assert.deepEqual(res2.layerGains, res1.layerGains, 'layerGains equal');
  const skips = readLines(st4.live.outFile).filter((l) => l.kind === 'skip');
  assert.equal(skips.length, 1, 'JSONL records the skip');
  log(`    result attempt #${attempt2Id} (skipped, server run): leaks=${res2.leaks} killed=${res2.killed}/${res2.total} layerGains=${res2.layerGainSum} damage=${res2.damageDealt} — equals attempt #1 (client run) ${JSON.stringify(res1.layerGains)}`);  const acc = await post(srv.base, '/__lab/accept', {});
  assert.equal(acc.ok, true);
  assert.equal(acc.accepted, true);
  log(`    accept ok: attempt #${acc.attempt} accepted=${acc.accepted}`);
  // the match continues to round 2: the bot shops for R2 and the handover is flagged
  const st5 = await waitFor(async () => { const s = await getStatus(srv.base); return s.live && s.live.round === 2 && s.live.awaiting ? s : null; }, 'round 2 awaiting', 60000);
  assert.equal(st5.live.round, 2);
  assert.equal(st5.live.pending, null);
  log(`    next sample reached: round=${st5.live.round} phase=${st5.live.phase} funds=${st5.live.funds} board=${st5.live.board} awaiting=${st5.live.awaiting}`);

  log('[6b] late rearrange: go back to round 1 from round 2 (the match already moved on)');
  const rr2 = await post(srv.base, '/__lab/rearrange', { round: 1 });
  assert.equal(rr2.ok, true, `late rearrange failed: ${JSON.stringify(rr2).slice(0, 400)}`);
  assert.equal(rr2.digestOk, true, 'late rearrange digest matches the round 1 handover snapshot');
  const st6 = await waitFor(async () => { const s = await getStatus(srv.base); return s.live && s.live.round === 1 && s.live.awaiting ? s : null; }, 'back at round 1 awaiting', 30000);
  assert.equal(st6.live.round, 1);
  assert.equal(st6.live.attempts, 2, 'the recorded attempts stay (2)');
  log(`    back at round=${st6.live.round} awaiting=${st6.live.awaiting} attempts=${st6.live.attempts}; digestOk=${rr2.digestOk} ms=${rr2.ms}`);

  log('[7] check the JSONL rows');
  const file = st5.live.outFile;
  assert.ok(fs.existsSync(file), `out file ${file}`);
  const lines = readLines(file);
  const ready = lines.filter((l) => l.kind === 'ready');
  const results = lines.filter((l) => l.kind === 'result');
  const decisions = lines.filter((l) => l.kind === 'decision');
  const rearr = lines.filter((l) => l.kind === 'rearrange');
  const attempts = lines.filter((l) => l.kind === 'attempt');
  assert.equal(ready.length, 2, 'two ready rows (two attempts)');
  assert.equal(results.length, 2, 'two result rows');
  assert.equal(decisions.length, 2, 'two decisions (rearrange + accept)');
  assert.equal(attempts.length, 2, 'two attempt rows');
  assert.equal(attempts[0].accepted, false, 'attempt 1 accepted=false');
  assert.equal(attempts[1].accepted, true, 'attempt 2 accepted=true');
  assert.ok(attempts[0].layout && attempts[0].layout.board.length > 0, 'attempt 1 has a layout');
  assert.ok(attempts[0].result && Number.isFinite(attempts[0].result.leaks), 'attempt 1 has a result');
  assert.ok(attempts[0].layout.board.some((p) => p.ui === undefined && p.uid === mv.uid), 'attempt 1 layout contains the moved piece');
  assert.ok(rearr.length >= 1 && rearr[0].ok === true && rearr[0].digestOk === true, 'rearrange row ok + digestOk');
  log(`    ${path.basename(file)}: ready=${ready.length} result=${results.length} decision=${decisions.length} attempt=${attempts.length} rearrange=${rearr.length}`);

  log('[9] keep going: R1 → R2 → R3 (SP_DRAFT auto-pick) to the next sample');
  const readyAndResult = async (label) => {
    const mvx = await moveOne(c);
    assert.ok(mvx, `${label}: a g.move accepted`);
    await sleep(60);
    await ok(c, { t: 'g.ready', ready: true }, `g.ready ${label}`);
    const s = await waitFor(async () => { const x = await getStatus(srv.base); return x.live && x.live.pending && x.live.pending.hasResult ? x : null; }, `${label} result`, 60000);
    return s.live.pending.id;
  };
  const acc3 = await readyAndResult('R1 third');
  const a3 = await post(srv.base, '/__lab/accept', {});
  assert.equal(a3.ok, true);
  await waitFor(async () => { const x = await getStatus(srv.base); return x.live && x.live.round === 2 && x.live.awaiting ? x : null; }, 'round 2 awaiting again', 60000);
  const acc4 = await readyAndResult('R2');
  const a4 = await post(srv.base, '/__lab/accept', {});
  assert.equal(a4.ok, true);
  const stR3 = await waitFor(async () => { const x = await getStatus(srv.base); return x.live && x.live.round === 3 && x.live.awaiting ? x : null; }, 'round 3 awaiting (after SP_DRAFT)', 60000);
  assert.equal(stR3.live.round, 3);
  assert.ok(stR3.live.auto.card >= 1, 'the SP_DRAFT card pick was auto-answered');
  log(`    R3 reached: awaiting=${stR3.live.awaiting} funds=${stR3.live.funds} board=${stR3.live.board} hand=${stR3.live.hand} auto.card=${stR3.live.auto.card} attempts=${stR3.live.attempts}`);
  const lines2 = readLines(file);
  assert.equal(lines2.filter((l) => l.kind === 'attempt').length, 4, 'four attempt rows in total');
  assert.deepEqual(lines2.filter((l) => l.kind === 'attempt').map((l) => l.accepted), [false, true, true, true]);

  log('[9b] the built-in test dock channel works in the lab match: g.test funds');
  const tcmd = await c.request({ t: 'g.test', cmd: 'funds', args: { amount: 9999 } });
  assert.equal(tcmd.t, 'ok', `g.test funds refused: ${JSON.stringify(tcmd).slice(0, 200)}`);
  await sleep(120);
  const pubT = latestPublic(c);
  assert.ok(Array.isArray(pubT.testLog) && pubT.testLog.some((e) => e.cmd === 'funds' && e.ok === true), 'm.public.testLog records the g.test command');
  assert.equal(latestPrivate(c).funds, 9999, 'the g.test funds command was applied');
  log(`    g.test funds → 9999 ok; testLog entries=${pubT.testLog.length}; testActions=${pubT.testActions}`);

  log('[8] shutdown');
  try { await post(srv.base, '/__lab/shutdown', {}); } catch { /* ignore */ }
  for (let i = 0; i < 100 && child.exitCode == null; i++) await sleep(50);
  await c.close().catch(() => {});
  log('\nALL OK — layout lab loop: load(R1 handover) → move → Ready → battle → result → rearrange (same state, digestOk) → move → Ready → result → accept → next sample (R2 handover).');
}

main().catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; }).finally(() => { try { child?.kill(); } catch { /* ignore */ } });
