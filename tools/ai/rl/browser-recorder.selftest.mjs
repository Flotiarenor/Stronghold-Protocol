// tools/ai/rl/browser-recorder.selftest.mjs — 最小端到端验证（不开真浏览器，用 ws + 同一个 sim 当「无头浏览器」）。
//
// 本进程只当「浏览器」：不启动服务器，把 server/data.js 的 singleton 设成第三期版本数据（setData）并安装该版本的
// official bounds——与真实页面加载版本数据后的环境一致；服务器由启动器 CLI 的**子进程**运行（再往下才是 version
// match host 子进程）。
//
// 流程：spawn browser-recorder.mjs(seed) → ws hello → room.create(coop/ABYSS/V3_1_1) → contentReady → room.start →
// 挂 test/match/simClient.js（与浏览器一样跑 b.start 的战斗并回报 b.result）→ g.infoReady → g.band band_bonus →
// g.diyBring [] → 第 1 回合买/上人/Ready → 第 2 回合刷新/Ready → 第 3 回合 SP_DRAFT 时 POST /__rec/rollback {round:2}
// （断言 digest 一致、旧分支 discarded、浏览器收到第 2 回合开始的新 m.public/m.private 且与 checkpoint 状态相同）→
// 再打一次第 2 回合 → rollback 到当前回合开始（第 3 回合 SP_DRAFT）→ 校验 attempt JSONL 结构 →
// POST /__rec/shutdown，重启启动器（同 seed、同 out 目录）→ 新 attempt=2、旧 manifest discarded、两个 attempt 的
// 第 1 回合 checkpoint 状态一致（固定 seed 的证据）。
//
// dmgDealt ±1 回归：本文件里的「浏览器」把每个 b.result 的 damageDealt 加 1 后再交给服务端（模拟客户端逐回合四舍五入
// 与服务端原始浮点累加造成的 ±1），于是 live checkpoint 与虚拟时钟重放只在 stats.dmgDealt 上差 1；断言回退仍成功，
// 且 rollback 事件里 expectedDmgDealt - actualDmgDealt === 1（规范化 digest 相等）。字段真变了必须失败的断言在
// browser-recorder-digest.selftest.mjs（含 attempt-001/002/003 旧 checkpoint 的离线重放校验）。
//
// 运行：node tools/ai/rl/browser-recorder.selftest.mjs [--seed 1080]
// 产物：tools/ai/rl/out/browser-recorder-selftest/（每次运行先清空）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import assert from 'node:assert/strict';
import { TestClient } from '../../../test/helpers/wsClient.js';
import { attachWsSimClient } from '../../../test/match/simClient.js';
import { getVersionData, setData } from '../../../server/data.js';
import { DataSource } from '../../../server/sim/simdata.js';
import { installOfficialBounds, officialBoundsOf } from '../../../shared/plugins/officialBounds.js';
import { canonicalView, DIGEST_ALGO } from './browser-recorder-match.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.join(HERE, 'out', 'browser-recorder-selftest');
const CLI = path.join(HERE, 'browser-recorder.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const SEED = (argv.includes('--seed') ? Number(argv[argv.indexOf('--seed') + 1]) : 1080) >>> 0;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const VERSION_DATA = getVersionData(VERSION, { log: quietLog });
// 「页面」环境：版本数据是进程的 data singleton，official bounds 是该版本的。
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);

function log(...a) { console.log(...a); }

const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
const latestPublic = (c) => latest(c, 'm.public');
const latestPrivate = (c) => latest(c, 'm.private');
const latestRoomState = (c) => latest(c, 'room.state');
async function waitFor(fn, what, timeout = 30000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}
const publicWhere = (c, pred) => { const p = latestPublic(c); return p && pred(p) ? p : null; };

// 候选部署格（自己的部署区 9..12 行 × 2..10 列）：逐个试，接受第一个 ok 的（被拒的录制为 accepted:false）。
const TILES = [];
for (let r = 12; r >= 9; r--) for (const c of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, c]);

async function ok(c, msg, label) {
  const r = await c.request(msg);
  if (r.t !== 'ok') throw new Error(`${label || msg.t} refused: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}

// ---- 启动器子进程 -------------------------------------------------------------------------------------------
const children = new Set();
async function startLauncher(seed, out, obs) {
  const child = spawn(process.execPath, [CLI, '--seed', String(seed), '--port', '0', '--host', '127.0.0.1', '--out', out, ...(obs ? [] : ['--no-obs'])], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  let port = null;
  const t0 = Date.now();
  while (!port) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
    if (m) port = Number(m[1]);
    if (child.exitCode != null) throw new Error(`launcher exited early (code ${child.exitCode})\n${stdout}\n${stderr}`);
    if (Date.now() - t0 > 30000) throw new Error(`launcher did not print its URL\n${stdout}\n${stderr}`);
    await sleep(50);
  }
  const base = `http://127.0.0.1:${port}`;
  const st = await waitFor(async () => { try { const r = await fetch(base + '/__rec/status'); return r.ok ? await r.json() : null; } catch { return null; } }, 'launcher /__rec/status');
  return { child, port, base, status0: st, output: () => ({ stdout, stderr }) };
}
async function stopLauncher(srv) {
  if (!srv || !srv.child) return;
  try { await fetch(srv.base + '/__rec/shutdown', { method: 'POST' }); } catch { /* ignore */ }
  for (let i = 0; i < 100 && srv.child.exitCode == null; i++) await sleep(50);
  if (srv.child.exitCode == null) { try { srv.child.kill(); } catch { /* ignore */ } }
  children.delete(srv.child);
}
process.on('exit', () => { for (const c of children) { try { c.kill(); } catch { /* ignore */ } } });
const getStatus = async (srv) => (await fetch(srv.base + '/__rec/status')).json();
async function postRollback(srv, round) {
  const r = await fetch(srv.base + '/__rec/rollback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ round }) });
  return r.json();
}
const getInfo = async (srv) => (await getStatus(srv)).live;

async function connect(srv, name) {
  const c = await TestClient.connect(`ws://127.0.0.1:${srv.port}/ws`);
  c.id = (await c.hello(name)).playerId;
  // 模拟客户端战斗的逐回合舍入漂移：每个上报的 b.result 把 damageDealt 加 1（只影响 ps.stats.dmgDealt）。
  c.sim = attachWsSimClient(c, {
    ds: DS, pace: 'instant', speed: 40, withCs: true,
    tamper: (result) => {
      const per = result && result.perPlayer && result.perPlayer[c.id];
      if (!per) return result;
      return { ...result, perPlayer: { ...result.perPlayer, [c.id]: { ...per, damageDealt: (Number(per.damageDealt) || 0) + 1 } } };
    },
  });
  return c;
}

async function startMatch(c) {
  await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION }, 'room.create');
  const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
  assert.equal(rs.version, VERSION, 'room version');
  assert.equal(rs.mode, 'coop');
  assert.equal(rs.difficulty, 'ABYSS');
  const cs = rs.content && rs.content.cs;
  assert.ok(cs, 'room.state.content.cs');
  await ok(c, { t: 'room.contentReady', cs, ok: true }, 'room.contentReady');
  await waitFor(() => { const s = latestRoomState(c); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
  await ok(c, { t: 'room.start' }, 'room.start');
  const pub0 = await waitFor(() => publicWhere(c, (p) => p.phase === 'INFO_CHECK'), 'INFO_CHECK');
  assert.equal(pub0.round, 0, 'round 0 at INFO_CHECK');
  await ok(c, { t: 'g.infoReady', setupRevision: pub0.setupRevision ?? 0 }, 'g.infoReady');
  await waitFor(() => publicWhere(c, (p) => p.phase === 'BAND_DRAFT'), 'BAND_DRAFT');
  await ok(c, { t: 'g.band', bandId: 'band_bonus' }, 'g.band band_bonus');
  // 第三期规程：策略选完后是 CUSTOM_CHECK（选择自编）；这里不带自选（slots: []），确认后进入 BATTLE_CHECK → R1。
  const custom = await waitFor(() => publicWhere(c, (p) => p.phase === 'CUSTOM_CHECK' || (p.round === 1 && p.phase === 'PREP')), 'CUSTOM_CHECK or round 1 PREP');
  if (custom.phase === 'CUSTOM_CHECK') await ok(c, { t: 'g.diyBring', slots: [] }, 'g.diyBring []');
  await waitFor(() => publicWhere(c, (p) => p.round === 1 && p.phase === 'PREP'), 'round 1 PREP');
  const priv = await waitFor(() => { const p = latestPrivate(c); return p && p.bandId === 'band_bonus' ? p : null; }, 'private band_bonus');
  assert.equal(priv.bandId, 'band_bonus', 'band is 复奏');
  assert.equal(priv.lp, 18, 'abyss band_bonus LP');
}

/** 在 PREP 里买一个可负担的棋子 + 把它放上棋盘（试格），可选刷新一次，然后 Ready。SP_DRAFT 先选第一张牌。 */
async function playPrep(c, srv, { refresh = false } = {}) {
  let pub = latestPublic(c);
  if (pub.phase === 'SP_DRAFT') {
    await ok(c, { t: 'g.choice', idx: 0 }, 'g.choice 0');
    await waitFor(() => publicWhere(c, (p) => p.round === pub.round && p.phase === 'PREP'), `round ${pub.round} PREP after choice`);
    pub = latestPublic(c);
  }
  let priv = latestPrivate(c);
  if (refresh) {
    const r = await c.request({ t: 'g.refresh' });
    log(`  g.refresh -> ${r.t}${r.t === 'ok' ? '' : ' ' + JSON.stringify(r).slice(0, 120)}`);
    await sleep(80);
    priv = latestPrivate(c);
  }
  const slots = (priv.shop && priv.shop.slots) || [];
  const freeHand = Array.isArray(priv.hand) && priv.hand.some((x) => !x);
  const si = slots.findIndex((s) => s && !s.sold && s.kind === 'chess' && typeof s.price === 'number' && s.price <= priv.funds);
  if (freeHand && si >= 0) {
    const r = await c.request({ t: 'g.buy', slot: si });
    log(`  g.buy slot ${si} -> ${r.t}${r.t === 'ok' ? '' : ' ' + JSON.stringify(r).slice(0, 140)}`);
    await sleep(80);
    priv = latestPrivate(c);
  }
  let placed = 0;
  for (let guard = 0; guard < 4; guard++) {
    const piece = (priv.hand || []).find((p) => p && (p.kind === 'chess' || p.kind === 'token'));
    if (!piece) break;
    let done = false;
    for (const [r, col] of TILES) {
      const res = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row: r, col }, dir: 'UP' });
      if (res.t === 'ok') { done = true; placed++; break; }
    }
    if (!done) break;
    await sleep(60);
    priv = latestPrivate(c);
  }
  log(`  round ${pub.round}: funds=${priv.funds} hand=${(priv.hand || []).filter(Boolean).length} board=${(priv.board || []).length} placed=${placed}`);
  const rr = await c.request({ t: 'g.ready', ready: true });
  if (rr.t !== 'ok') throw new Error(`g.ready refused: ${JSON.stringify(rr).slice(0, 200)}`);
}

async function waitBoundary(c, round, phase, timeout = 40000) {
  return waitFor(() => publicWhere(c, (p) => p.round === round && p.phase === phase), `round ${round} ${phase}`, timeout);
}

function readRows(dir, attempt) {
  const f = path.join(dir, 'attempts', `attempt-${String(attempt).padStart(3, '0')}.jsonl`);
  return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}
const manifestOf = (dir, attempt) => JSON.parse(fs.readFileSync(path.join(dir, 'attempts', `attempt-${String(attempt).padStart(3, '0')}.manifest.json`), 'utf8'));
const norm = (v) => { const x = JSON.parse(JSON.stringify(v)); delete x.playerId; return JSON.stringify(x); };
const normCanon = (v) => { const x = JSON.parse(JSON.stringify(canonicalView(v))); delete x.playerId; return JSON.stringify(x); };

const main = async () => {
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(OUT, { recursive: true });
  const results = {};
  let srv = null;
  let c = null;
  try {
    log('[1] spawn launcher child (seed %d, version %s)', SEED, VERSION);
    srv = await startLauncher(SEED, OUT, true);
    assert.equal(srv.status0.seed, SEED);
    assert.equal(srv.status0.version, VERSION);
    assert.equal(srv.status0.live, null);
    log('    runner up on port %d, out=%s', srv.port, OUT);

    c = await connect(srv, 'Selftest');
    log('[2] ws: room.create coop/ABYSS/%s → contentReady → room.start → infoReady → band_bonus → diyBring[]', VERSION);
    await startMatch(c);
    let info = await getInfo(srv);
    assert.equal(info.attempt, 1, 'attempt 1');
    assert.equal(info.round, 1);
    assert.equal(info.phase, 'PREP');
    assert.equal(info.seed, SEED);
    log('    at R1 PREP: attempt=%s band=band_bonus lp=18 canRollback=%s', info.attempt, info.canRollback);

    log('[3] play round 1 (buy + deploy + ready)');
    await playPrep(c, srv);
    await waitBoundary(c, 2, 'PREP');
    info = await getInfo(srv);
    assert.equal(info.round, 2);
    assert.ok(info.rounds.some((r) => r.round === 1 && r.phase === 'PREP'), 'checkpoint round 1 PREP');
    assert.ok(info.rounds.some((r) => r.round === 2 && r.phase === 'PREP'), 'checkpoint round 2 PREP');
    const rows0 = readRows(OUT, 1);
    const ck1 = rows0.find((r) => r.kind === 'checkpoint' && r.round === 1 && r.phase === 'PREP');
    const ck2 = rows0.find((r) => r.kind === 'checkpoint' && r.round === 2 && r.phase === 'PREP');
    assert.ok(ck1 && ck1.digest && ck1.state, 'round 1 checkpoint digest+state');
    assert.ok(ck2 && ck2.digest, 'round 2 checkpoint digest');
    log('    checkpoints: R1 %s, R2 %s; retained steps=%d', ck1.digest.slice(0, 10), ck2.digest.slice(0, 10), info.steps);

    log('[4] play round 2 (refresh + ready) → expect round 3 SP_DRAFT');
    await playPrep(c, srv, { refresh: true });
    await waitBoundary(c, 3, 'SP_DRAFT');
    info = await getInfo(srv);
    assert.equal(info.round, 3);
    assert.equal(info.phase, 'SP_DRAFT');
    assert.ok(info.canRollback, 'SP_DRAFT allows rollback');
    assert.ok(info.rounds.some((r) => r.round === 3 && r.phase === 'SP_DRAFT'), 'checkpoint round 3 = SP_DRAFT');
    log('    at R3 SP_DRAFT: steps=%d, rounds=%s', info.steps, info.rounds.map((r) => `${r.round}:${r.phase}`).join(','));

    log('[5] POST /__rec/rollback {round:2} → replay prefix, digest must match round-2 checkpoint');
    const logLen = c.log.length;
    const rb1 = await postRollback(srv, 2);
    log('    rollback result: %s', JSON.stringify({ ok: rb1.ok, round: rb1.round, phase: rb1.phase, branch: rb1.branch, digestOk: rb1.digestOk, discardedIntents: rb1.discardedIntents, discardedCheckpoints: rb1.discardedCheckpoints, replayMs: rb1.replayMs, error: rb1.error, detail: rb1.detail }));
    assert.equal(rb1.ok, true, `rollback ok: ${JSON.stringify(rb1)}`);
    assert.equal(rb1.digestOk, true);
    assert.equal(rb1.round, 2);
    assert.equal(rb1.phase, 'PREP');
    assert.equal(rb1.branch, 1);
    assert.ok(rb1.discardedIntents >= 1, 'round-2 intents discarded');
    results.rollbackTo2 = { digestOk: rb1.digestOk, replayMs: rb1.replayMs, discardedIntents: rb1.discardedIntents, discardedCheckpoints: rb1.discardedCheckpoints };

    // the browser (ws client) must receive the fresh round-2 public + private after the swap
    await waitFor(() => c.log.slice(logLen).find((m) => m.t === 'm.public' && m.round === 2 && m.phase === 'PREP'), 'fresh m.public round 2 PREP');
    let freshPriv = null;
    await waitFor(() => { const p = c.log.slice(logLen).find((m) => m.t === 'm.private' && m.playerId === c.id); if (p) { freshPriv = p; return p; } return null; }, 'fresh m.private after rollback');
    // 规范化视图（剔除 stats.dmgDealt）必须完全一致；原始 view 只允许 dmgDealt 差 1（live 被 tamper 加了 1）。
    assert.equal(normCanon(freshPriv), normCanon(ck2.state), 'browser m.private after rollback equals the round-2 checkpoint state modulo stats.dmgDealt');
    const liveDmg = ck2.state.stats.dmgDealt;
    const replayDmg = freshPriv.stats.dmgDealt;
    assert.equal(liveDmg - replayDmg, 1, `fixture: live R2 checkpoint dmgDealt (${liveDmg}) is replay (${replayDmg}) + 1`);
    results.dmgDriftRollback = { liveDmgAtR2: liveDmg, replayDmgAtR2: replayDmg };
    results.privateMatchesCheckpoint = true;
    log('    dmgDealt drift fixture: live R2 checkpoint=%d, replayed R2=%d (rollback accepted, canonical state equal)', liveDmg, replayDmg);

    log('[6] play round 2 again (different: no refresh), reach R3 SP_DRAFT again, then rollback to current round start (3)');
    await playPrep(c, srv, { refresh: false });
    await waitBoundary(c, 3, 'SP_DRAFT');
    info = await getInfo(srv);
    assert.equal(info.round, 3);
    assert.equal(info.phase, 'SP_DRAFT');
    assert.ok(info.branch >= 1);
    const rb2 = await postRollback(srv, 3);
    log('    rollback result: %s', JSON.stringify({ ok: rb2.ok, round: rb2.round, phase: rb2.phase, branch: rb2.branch, digestOk: rb2.digestOk, discardedIntents: rb2.discardedIntents, discardedCheckpoints: rb2.discardedCheckpoints, replayMs: rb2.replayMs, error: rb2.error, detail: rb2.detail }));
    assert.equal(rb2.ok, true, `rollback to current round start: ${JSON.stringify(rb2)}`);
    assert.equal(rb2.round, 3);
    assert.equal(rb2.phase, 'SP_DRAFT');
    assert.equal(rb2.digestOk, true);
    results.rollbackTo3 = { digestOk: rb2.digestOk, replayMs: rb2.replayMs, discardedIntents: rb2.discardedIntents, discardedCheckpoints: rb2.discardedCheckpoints };
    await waitFor(() => { const p = latestPublic(c); return p && p.round === 3 && p.phase === 'SP_DRAFT'; }, 'fresh R3 SP_DRAFT public');

    log('[7] play round 3 (g.choice + buy/deploy/ready) → R4 PREP; rollback to R4 replays the SP_DRAFT choice; then rollback to R3 re-opens the choice');
    await playPrep(c, srv, { refresh: false });
    await waitBoundary(c, 4, 'PREP');
    info = await getInfo(srv);
    assert.equal(info.round, 4);
    assert.equal(info.phase, 'PREP');
    const rb3 = await postRollback(srv, 4);
    log('    rollback result: %s', JSON.stringify({ ok: rb3.ok, round: rb3.round, phase: rb3.phase, branch: rb3.branch, digestOk: rb3.digestOk, discardedIntents: rb3.discardedIntents, discardedCheckpoints: rb3.discardedCheckpoints, replayMs: rb3.replayMs, error: rb3.error, detail: rb3.detail }));
    assert.equal(rb3.ok, true, `rollback to R4: ${JSON.stringify(rb3)}`);
    assert.equal(rb3.round, 4);
    assert.equal(rb3.phase, 'PREP');
    assert.equal(rb3.digestOk, true);
    results.rollbackTo4 = { digestOk: rb3.digestOk, replayMs: rb3.replayMs, discardedIntents: rb3.discardedIntents, discardedCheckpoints: rb3.discardedCheckpoints };
    const rb4 = await postRollback(srv, 3);
    log('    rollback result: %s', JSON.stringify({ ok: rb4.ok, round: rb4.round, phase: rb4.phase, branch: rb4.branch, digestOk: rb4.digestOk, discardedIntents: rb4.discardedIntents, discardedCheckpoints: rb4.discardedCheckpoints, replayMs: rb4.replayMs, error: rb4.error, detail: rb4.detail }));
    assert.equal(rb4.ok, true, `rollback to R3 again: ${JSON.stringify(rb4)}`);
    assert.equal(rb4.round, 3);
    assert.equal(rb4.phase, 'SP_DRAFT');
    assert.equal(rb4.digestOk, true);
    assert.ok(rb4.discardedIntents >= 1, 'round-3 intents (incl. g.choice) discarded');
    results.rollbackTo3again = { digestOk: rb4.digestOk, replayMs: rb4.replayMs, discardedIntents: rb4.discardedIntents, discardedCheckpoints: rb4.discardedCheckpoints };
    await waitFor(() => { const p = latestPublic(c); return p && p.round === 3 && p.phase === 'SP_DRAFT'; }, 'fresh R3 SP_DRAFT public (second time)');

    log('[8] validate attempt-001 JSONL');
    const rows = readRows(OUT, 1);
    const intents = rows.filter((r) => r.kind === 'intent');
    const accepted = intents.filter((r) => r.accepted);
    const kept = accepted.filter((r) => !r.discarded);
    const discarded = accepted.filter((r) => r.discarded);
    const checkpoints = rows.filter((r) => r.kind === 'checkpoint');
    const rbOk = rows.filter((r) => r.kind === 'rollback' && r.status === 'ok');
    assert.ok(intents.length >= 6, `intents recorded (${intents.length})`);
    assert.ok(discarded.length >= 1, 'discarded intents kept in file');
    assert.ok(checkpoints.length >= 3, 'checkpoints recorded');
    assert.equal(rbOk.length, 4, 'four successful rollback events');
    kept.sort((a, b) => a.step - b.step);
    kept.forEach((r, i) => assert.equal(r.step, i, `retained path steps continuous at ${i}`));
    for (const r of intents) {
      assert.ok(r.round >= 0 && typeof r.phase === 'string', 'round/phase');
      assert.ok(typeof r.t === 'string' && r.args && typeof r.args === 'object', 't+args');
      assert.ok(r.digest && r.digestAlgo === DIGEST_ALGO, 'digest (canonical algorithm)');
      assert.ok(r.state && typeof r.state === 'object', 'privateView state');
      assert.ok(r.obs && Array.isArray(r.obs.entities) && Array.isArray(r.obs.globals), 'obs encoded');
    }
    for (const r of checkpoints) assert.ok(r.round >= 1 && r.digest && r.summary && r.digestAlgo === DIGEST_ALGO, 'checkpoint round+digest+summary+canonical digest algo');
    // 4 次回退都发生在 live/replay 的 dmgDealt 有漂移的情况下：digest 是规范化视图的哈希，仍必须完全相等。
    for (const e of rbOk) {
      assert.equal(e.digestOk, true, 'rollback event digestOk');
      assert.equal(e.matchedBy, 'digest', 'rollback matched by canonical digest');
      assert.equal(e.canonicalViewEqual, true, 'rollback canonicalViewEqual');
      assert.equal(e.expectedDigest, e.actualDigest, `rollback R${e.targetRound} canonical digests equal`);
    }
    assert.ok(rbOk.every((e) => typeof e.expectedDmgDealt === 'number' && typeof e.actualDmgDealt === 'number'), 'rollback events record dmgDealt diagnostics');
    const rbR2 = rbOk.find((e) => e.targetRound === 2);
    assert.equal(rbR2.expectedDmgDealt, liveDmg, 'R2 rollback event expectedDmgDealt is the live checkpoint value');
    assert.equal(rbR2.expectedDmgDealt - rbR2.actualDmgDealt, 1, 'R2 rollback fixture: expected dmgDealt = actual + 1');
    assert.ok(rbOk.some((e) => e.expectedDmgDealt !== e.actualDmgDealt), 'at least one rollback ran with a dmgDealt drift');
    results.rollbackDmgDrift = rbOk.map((e) => ({ targetRound: e.targetRound, expectedDmgDealt: e.expectedDmgDealt, actualDmgDealt: e.actualDmgDealt }));
    const types = [...new Set(intents.map((r) => r.t))];
    results.recording = { intents: intents.length, accepted: accepted.length, kept: kept.length, discarded: discarded.length, checkpoints: checkpoints.length, rollbacks: rbOk.length, types };
    log('    intents=%d accepted=%d kept=%d discarded=%d checkpoints=%d rollbacks=%d types=%s', intents.length, accepted.length, kept.length, discarded.length, checkpoints.length, rbOk.length, types.join(','));

    log('[8b] roundFinal (pre-ready effective records) + exporter');
    const roundFinals = rows.filter((r) => r.kind === 'roundFinal');
    const keptFinals = roundFinals.filter((r) => !r.discarded && !r.superseded);
    assert.deepEqual(keptFinals.map((r) => r.round).sort((a, b) => a - b), [1, 2], 'retained roundFinal rows are R1 and R2 (R2 branch 0 was rolled back, R3 was rolled back)');
    assert.deepEqual(roundFinals.filter((r) => r.discarded).map((r) => r.round).sort((a, b) => a - b), [2, 3], 'roundFinal rows follow round rollback (discarded: R2 branch 0, R3)');
    for (const rf of roundFinals) {
      const ri = intents.find((r) => r.accepted && r.step === rf.readyStep && r.round === rf.round && r.branch === rf.branch);
      assert.ok(ri && ri.t === 'g.ready' && ri.args.ready === true, `roundFinal R${rf.round} readyStep ${rf.readyStep} references its retained-path g.ready intent`);
      assert.deepEqual(rf.finalBoard, ri.state.board, `roundFinal R${rf.round} finalBoard === referenced g.ready state.board`);
      assert.deepEqual(rf.hand, ri.state.hand, `roundFinal R${rf.round} hand === g.ready state.hand`);
      assert.deepEqual(rf.temp, ri.state.temp, `roundFinal R${rf.round} temp === g.ready state.temp`);
      assert.equal(rf.funds, ri.state.funds, `roundFinal R${rf.round} funds === g.ready state.funds`);
      assert.equal(rf.shopLevel, ri.state.shop.level, `roundFinal R${rf.round} shopLevel === g.ready state.shop.level`);
      assert.deepEqual(rf.bonds, ri.state.bonds.map((b) => ({ bondId: b.bondId, count: b.count, active: !!b.active, tier: b.tier, layers: b.layers })), `roundFinal R${rf.round} bonds summary (incl. layers)`);
      if (rf.roundStartRef) {
        const ck = rows.find((r) => r.kind === 'checkpoint' && !r.discarded && r.round === rf.round && r.phase === rf.roundStartRef.phase && r.digest === rf.roundStartRef.digest);
        assert.ok(ck, `roundFinal R${rf.round} roundStartRef matches a retained checkpoint`);
      }
    }
    const { buildRoundFinals } = await import('./export-round-finals.mjs');
    const exported = buildRoundFinals(rows, { seed: SEED });
    assert.deepEqual(exported.rows.map((r) => r.round), [1, 2], 'exporter emits exactly one row per retained round with a ready (R1, R2)');
    assert.equal(new Set(exported.rows.map((r) => r.readyStep)).size, exported.rows.length, 'readyStep unique per exported round');
    for (const e of exported.rows) {
      const ri = intents.find((r) => r.accepted && !r.discarded && r.step === e.readyStep);
      assert.ok(ri && ri.t === 'g.ready', `exported R${e.round} readyStep ${e.readyStep} references a retained g.ready intent`);
      assert.deepEqual(e.finalBoard, ri.state.board, `exported R${e.round} finalBoard === g.ready state.board`);
    }
    const legacyRows = rows.filter((r) => r.kind !== 'roundFinal');
    const exportedLegacy = buildRoundFinals(legacyRows, { seed: SEED });
    assert.deepEqual(exportedLegacy.rows, exported.rows, 'legacy fallback (no roundFinal rows) derives identical output from g.ready intents');
    results.roundFinals = { total: roundFinals.length, retainedRounds: keptFinals.map((r) => r.round).sort((a, b) => a - b), discardedRounds: roundFinals.filter((r) => r.discarded).map((r) => r.round).sort((a, b) => a - b), exportedRounds: exported.rows.map((r) => r.round), legacyFallbackIdentical: true };
    log('    roundFinal total=%d retained(rounds)=%s discarded(rounds)=%s; exporter rows=%s legacyFallbackIdentical=%s', roundFinals.length, results.roundFinals.retainedRounds.join(','), results.roundFinals.discardedRounds.join(','), exported.rows.map((r) => `R${r.round}:step${r.readyStep}`).join(' '), true);

    const bytes = fs.statSync(path.join(OUT, 'attempts', 'attempt-001.jsonl')).size;
    results.bytes = bytes;
    log('    attempt-001.jsonl bytes=%d', bytes);

    c.sim.close?.();
    await c.close();
    c = null;
    await stopLauncher(srv);
    srv = null;

    log('[9] restart launcher with the same seed + same out dir → attempt 2, old attempt discarded, same round-1 state');
    srv = await startLauncher(SEED, OUT, false);
    c = await connect(srv, 'Selftest2');
    await startMatch(c);
    const info2 = await getInfo(srv);
    log('    attempt=%s round=%s phase=%s', info2.attempt, info2.round, info2.phase);
    assert.equal(info2.attempt, 2, 'attempt 2 after restart');
    assert.equal(info2.seed, SEED);
    const rows2 = readRows(OUT, 2);
    const ck1b = rows2.find((r) => r.kind === 'checkpoint' && r.round === 1 && r.phase === 'PREP');
    assert.ok(ck1b, 'attempt 2 round 1 checkpoint');
    assert.equal(norm(ck1b.state), norm(ck1.state), 'same seed + same band → identical round-1 checkpoint state (modulo playerId)');
    const m1 = manifestOf(OUT, 1);
    const m2 = manifestOf(OUT, 2);
    assert.equal(m1.discarded, true, 'attempt 1 manifest discarded');
    assert.equal(m1.supersededBy, 2);
    assert.equal(m2.seed, SEED);
    assert.equal(m2.version, VERSION);
    assert.equal(m2.discarded, false);
    results.attempt2 = { attempt: info2.attempt, oldDiscarded: m1.discarded, supersededBy: m1.supersededBy, sameRound1State: true, seed: m2.seed, version: m2.version };
    log('    attempt-001.manifest.discarded=%s supersededBy=%s; attempt-002.seed=%s version=%s; R1 state identical=%s', m1.discarded, m1.supersededBy, m2.seed, m2.version, true);

    log('[10] same launcher process: g.leave → create a new room → attempt 3, same seed state');
    await ok(c, { t: 'g.leave' }, 'g.leave');
    let liveAfterLeave = true;
    for (let i = 0; i < 100 && liveAfterLeave; i++) { const st = await getStatus(srv); liveAfterLeave = !!st.live; if (liveAfterLeave) await sleep(50); }
    assert.equal(liveAfterLeave, false, 'no running match after g.leave');
    c.sim.close?.();
    await c.close();
    c = await connect(srv, 'Selftest3');
    await startMatch(c);
    const info3 = await getInfo(srv);
    assert.equal(info3.attempt, 3, 'attempt 3 after new room in the same process');
    assert.equal(info3.seed, SEED);
    assert.equal(info3.round, 1);
    assert.equal(info3.phase, 'PREP');
    const rows3 = readRows(OUT, 3);
    const ck1c = rows3.find((r) => r.kind === 'checkpoint' && r.round === 1 && r.phase === 'PREP');
    assert.ok(ck1c, 'attempt 3 round 1 checkpoint');
    assert.equal(norm(ck1c.state), norm(ck1.state), 'same seed + same band → identical round-1 state in attempt 3');
    const m2b = manifestOf(OUT, 2);
    const m3 = manifestOf(OUT, 3);
    assert.equal(m2b.discarded, true, 'attempt 2 manifest discarded when attempt 3 starts');
    assert.equal(m2b.supersededBy, 3);
    assert.equal(m3.seed, SEED);
    assert.equal(m3.version, VERSION);
    results.attempt3 = { attempt: info3.attempt, oldDiscarded: m2b.discarded, supersededBy: m2b.supersededBy, sameRound1State: true, seed: m3.seed };
    log('    attempt-002.manifest.discarded=%s supersededBy=%s; attempt-003.seed=%s; R1 state identical=%s', m2b.discarded, m2b.supersededBy, m3.seed, true);

    results.ok = true;
    results.seed = SEED;
    results.version = VERSION;
    results.failures = 0;
    fs.writeFileSync(path.join(OUT, 'selftest-result.json'), JSON.stringify(results, null, 2) + '\n');
    console.log('SELFTEST OK', JSON.stringify(results));
  } catch (e) {
    results.ok = false; results.failures = 1; results.error = String((e && e.stack) || e);
    try { fs.writeFileSync(path.join(OUT, 'selftest-result.json'), JSON.stringify(results, null, 2) + '\n'); } catch { /* ignore */ }
    console.error('SELFTEST FAILED', e);
    if (srv) { try { const o = srv.output(); if (o.stderr) console.error('launcher stderr:\n' + o.stderr.slice(-3000)); } catch { /* ignore */ } }
    process.exitCode = 1;
  } finally {
    try { c?.sim?.close?.(); } catch { /* ignore */ }
    try { if (c) await c.close(); } catch { /* ignore */ }
    try { if (srv) await stopLauncher(srv); } catch { /* ignore */ }
  }
};

await main();
