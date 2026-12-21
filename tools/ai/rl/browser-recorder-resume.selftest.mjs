// tools/ai/rl/browser-recorder-resume.selftest.mjs — 断点续跑（--resume-attempt N --round R）的真实数据端到端验证。
//
// 用真实 attempt-003（seed-1022，运行到 R14 PREP 的真人录制）的副本（只读复制到本脚本自己的 out 目录；绝不改
// out/browser-recorder/seed-1022 里的任何文件，也不碰正在跑的 recorder 进程）：
//   1. 启动前校验（独立子进程）对 R13（PREP，旧算法 checkpoint，dmgDealt 差 1）与 R11（SP_DRAFT，机变回合）通过；
//      不存在的回合 / 缺 --round 时启动器非零退出（不会静默从 R1 开新局）。
//   2. spawn 启动器 `--seed 1022 --resume-attempt 3 --round 13 --port 0 --out <副本>`：启动后立刻可用 /__rec/status
//      看到 preflight 通过（live=null：还没开局）。ws「浏览器」走正常建房流程（coop/ABYSS/V3_1_1 → contentReady →
//      room.start）→ 收到的首帧直接是 R13 PREP（不需要 INFO_CHECK / 复奏 / 自编），m.private 与旧 R13 checkpoint 一致
//      （仅 playerId 归一 + 旧算法 dmgDealt ±1）。
//   3. 新 attempt=004：前 250 条 retained intent（R0..R12）、15 条边界 checkpoint、12 条 roundFinal 是从这次重放重新
//      生成的 canonical v2 行（state/digest/obs/座位 playerId 都是新会话的）；R13 checkpoint 在换线上后写入。
//      旧 attempt-003 manifest 标 discarded + supersededBy=4（JSONL 字节不变，真实数据目录字节不变）。
//   4. 继续正常操作：浏览器带 dmgDealt +1 的「逐回合舍入漂移」打完 R13 → R14；在 R14 PREP POST /__rec/rollback {round:13}
//      （新 checkpoint 是 canonical v2 → 应由 digest 精确命中，不再走 legacy）→ 再打 R13 → R14 → 到 R15 边界。
//   5. export-round-finals 从 attempt-004 导出 R1..R14 共 14 条；对 attempt-004 的完整保留路径从 R1 重放到每个回合
//      checkpoint（1..14）全部通过 compareCheckpoint（canonical digest 严格相等）。
//
// 运行：node tools/ai/rl/browser-recorder-resume.selftest.mjs [--seed 1022] [--source-attempt 3] [--round 13]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { TestClient } from '../../../test/helpers/wsClient.js';
import { attachWsSimClient } from '../../../test/match/simClient.js';
import { getVersionData, setData } from '../../../server/data.js';
import { DataSource } from '../../../server/sim/simdata.js';
import { installOfficialBounds, officialBoundsOf } from '../../../shared/plugins/officialBounds.js';
import { canonicalView, DIGEST_ALGO, compareCheckpoint, compareResumeCheckpoint, replayToRound, snapshotState } from './browser-recorder-match.mjs';
import { buildRoundFinals } from './export-round-finals.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const OUT = path.join(HERE, 'out', 'browser-recorder-resume-selftest');
const FIX = path.join(OUT, 'seed-1022');
const SRC = path.join(HERE, 'out', 'browser-recorder', 'seed-1022');
const CLI = path.join(HERE, 'browser-recorder.mjs');
const CHECK = path.join(HERE, 'browser-recorder-resume-check.mjs');
const EXPORT = path.join(HERE, 'export-round-finals.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const argOf = (name, d) => { const i = argv.indexOf(name); return i >= 0 && argv[i + 1] != null ? argv[i + 1] : d; };
const SEED = Number(argOf('--seed', 1022)) >>> 0;
const FROM = Number(argOf('--source-attempt', 3));
const ROUND = Number(argOf('--round', 13));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);
const sha256File = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const readRows = (f) => fs.readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
const attemptFile = (dir, n, ext = '.jsonl') => path.join(dir, 'attempts', `attempt-${String(n).padStart(3, '0')}${ext}`);
const manifestOf = (dir, n) => JSON.parse(fs.readFileSync(attemptFile(dir, n, '.manifest.json'), 'utf8'));
const clone = (v) => JSON.parse(JSON.stringify(v));
const looseView = (v) => { const x = clone(canonicalView(v)); delete x.playerId; return JSON.stringify(x); };

// 「浏览器」环境：版本数据是进程的 data singleton，official bounds 是该版本的（与真实页面 / selftest 相同）。
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const VERSION_DATA = getVersionData(VERSION, { log: quietLog });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);

const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
const latestPublic = (c) => latest(c, 'm.public');
const latestPrivate = (c) => latest(c, 'm.private');
const latestRoomState = (c) => latest(c, 'room.state');
const publicWhere = (c, pred) => { const p = latestPublic(c); return p && pred(p) ? p : null; };
async function waitFor(fn, what, timeout = 40000) {
  const t0 = Date.now();
  for (;;) {
    let v;
    try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(25);
  }
}
async function ok(c, msg, label) {
  const r = await c.request(msg);
  if (r.t !== 'ok') throw new Error(`${label || msg.t} refused: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}

// 候选部署格（与 browser-recorder.selftest 相同）：逐个试，接受第一个 ok 的。
const TILES = [];
for (let r = 12; r >= 9; r--) for (const col of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, col]);

const children = new Set();
function spawnLauncher(extra, { obs = true } = {}) {
  const args = [CLI, '--seed', String(SEED), '--port', '0', '--host', '127.0.0.1', '--out', FIX, ...(obs ? [] : ['--no-obs']), ...extra];
  const child = spawn(process.execPath, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return { child, output: () => ({ stdout, stderr }), fullOutput: () => stdout + stderr };
}
async function waitLauncher(proc, timeout = 60000) {
  let port = null;
  const t0 = Date.now();
  while (!port) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(proc.output().stdout);
    if (m) port = Number(m[1]);
    if (proc.child.exitCode != null) throw new Error(`launcher exited early (code ${proc.child.exitCode})\n${proc.fullOutput()}`);
    if (Date.now() - t0 > timeout) throw new Error(`launcher did not print its URL\n${proc.fullOutput()}`);
    await sleep(50);
  }
  const base = `http://127.0.0.1:${port}`;
  const st = await waitFor(async () => { try { const r = await fetch(base + '/__rec/status'); return r.ok ? await r.json() : null; } catch { return null; } }, 'launcher /__rec/status');
  return { proc, child: proc.child, port, base, status0: st, output: proc.output };
}
async function stopLauncher(srv) {
  if (!srv || !srv.child) return;
  try { await fetch(srv.base + '/__rec/shutdown', { method: 'POST' }); } catch { /* ignore */ }
  for (let i = 0; i < 120 && srv.child.exitCode == null; i++) await sleep(50);
  if (srv.child.exitCode == null) { try { srv.child.kill(); } catch { /* ignore */ } }
  children.delete(srv.child);
}
process.on('exit', () => { for (const c of children) { try { c.kill(); } catch { /* ignore */ } } });
const getStatus = async (srv) => (await fetch(srv.base + '/__rec/status')).json();
const getInfo = async (srv) => (await getStatus(srv)).live;
async function postRollback(srv, round) {
  const r = await fetch(srv.base + '/__rec/rollback', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ round }) });
  return r.json();
}

async function connect(srv, name) {
  const c = await TestClient.connect(`ws://127.0.0.1:${srv.port}/ws`);
  c.id = (await c.hello(name)).playerId;
  // 模拟客户端战斗的逐回合舍入漂移（与 browser-recorder.selftest 相同）：每个 b.result 的 damageDealt +1。
  c.sim = attachWsSimClient(c, {
    ds: DS, pace: 'instant', speed: 40, withCs: true,
    tamper: (result) => {
      const per = result && result.perPlayer && result.perPlayer[c.id];
      if (!per) return result;
      return { ...result, perPlayer: { ...result.perPlayer, [c.id]: { ...per, damageDealt: (Number(per.damageDealt) || 0) + 1 } } };
    },
  });
  // 真实浏览器 runner 对「同一 battleId 的 b.start 再来一次」（服务端回退重放后 _battleSeq 归零，战斗 id 会复用）会
  // deliver(existing)：已结束并交过结果的那场把同一个 b.result 再发一次。SimClient 默认把它当重发而忽略，这里补上。
  const sim = c.sim;
  const origOnMessage = sim.onMessage.bind(sim);
  sim.onMessage = (msg) => {
    if (msg && msg.t === 'b.start') {
      const prev = sim.battles.get(msg.battleId);
      if (prev && prev.sentResult) {
        const sent = sim.log.find((m) => m.t === 'b.result' && m.battleId === msg.battleId);
        if (sent && msg.authoritative) { try { sim.send({ ...sent, rid: null }); } catch { /* ignore */ } }
        return;
      }
    }
    return origOnMessage(msg);
  };
  return c;
}

/** 正常大厅流程（不点 infoReady / band / diyBring）：开始对局后服务端直接落在目标边界。 */
async function createAndStart(c) {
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
}

/** 在 PREP 里买一个可负担的棋子 + 把它放上棋盘（试格），然后 Ready。SP_DRAFT 先选第一张牌。 */
async function playPrep(c) {
  let pub = latestPublic(c);
  if (pub.phase === 'SP_DRAFT') {
    await ok(c, { t: 'g.choice', idx: 0 }, 'g.choice 0');
    await waitFor(() => publicWhere(c, (p) => p.round === pub.round && p.phase === 'PREP'), `round ${pub.round} PREP after choice`);
    pub = latestPublic(c);
  }
  let priv = latestPrivate(c);
  const slots = (priv.shop && priv.shop.slots) || [];
  const freeHand = Array.isArray(priv.hand) && priv.hand.some((x) => !x);
  const si = slots.findIndex((s) => s && !s.sold && s.kind === 'chess' && typeof s.price === 'number' && s.price <= priv.funds);
  if (freeHand && si >= 0) {
    const r = await c.request({ t: 'g.buy', slot: si });
    log(`  R${pub.round} g.buy slot ${si} -> ${r.t}${r.t === 'ok' ? '' : ' ' + JSON.stringify(r).slice(0, 140)}`);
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
  log(`  R${pub.round}: funds=${priv.funds} hand=${(priv.hand || []).filter(Boolean).length} board=${(priv.board || []).length} placed=${placed}`);
  const rr = await c.request({ t: 'g.ready', ready: true });
  if (rr.t !== 'ok') throw new Error(`g.ready refused: ${JSON.stringify(rr).slice(0, 200)}`);
}
async function waitBoundary(c, round, timeout = 60000) {
  return waitFor(() => publicWhere(c, (p) => p.round === round && (p.phase === 'PREP' || p.phase === 'SP_DRAFT')), `round ${round} boundary`, timeout);
}

const results = { ok: false, seed: SEED, sourceAttempt: FROM, resumeRound: ROUND };
let srv = null;
let c = null;
let oldFileHash = null; // 副本 attempt-003.jsonl 在复制后、任何 launcher 启动前的哈希

const main = async () => {
  assert.ok(fs.existsSync(SRC), `source dir exists: ${SRC}`);
  fs.rmSync(OUT, { recursive: true, force: true });
  fs.mkdirSync(path.join(FIX, 'attempts'), { recursive: true });
  // 只读源：复制 attempts 到本脚本自己的 out 目录（之后的 discard/supersede/新 attempt 只改副本）。
  // 源目录是真实采集目录，可能在 FROM 之后又续跑出了 attempt-004；夹具只取 1..FROM，并把副本里的 FROM
  // 恢复成"续跑之前"的状态（只改副本，源目录一字不动）。
  for (const name of fs.readdirSync(path.join(SRC, 'attempts'))) {
    const m = /^attempt-(\d+)\.(jsonl|manifest\.json)$/.exec(name);
    if (m && Number(m[1]) <= FROM) fs.copyFileSync(path.join(SRC, 'attempts', name), path.join(FIX, 'attempts', name));
  }
  try {
    const fixFrom = attemptFile(FIX, FROM, '.manifest.json');
    const j = JSON.parse(fs.readFileSync(fixFrom, 'utf8'));
    j.discarded = false;
    delete j.supersededBy; delete j.resumedBy; delete j.resumeRound; delete j.resumedAt;
    if (j.status === 'aborted') j.status = 'ended';
    fs.writeFileSync(fixFrom, JSON.stringify(j, null, 2) + '\n');
  } catch { /* 旧格式没有这些字段时忽略 */ }
  const realHashBefore = {
    'attempt-003.jsonl': sha256File(path.join(SRC, 'attempts', 'attempt-003.jsonl')),
    'attempt-003.manifest.json': sha256File(path.join(SRC, 'attempts', 'attempt-003.manifest.json')),
  };
  oldFileHash = sha256File(attemptFile(FIX, FROM));
  const oldRows = readRows(attemptFile(FIX, FROM));
  const oldPath = oldRows.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((a, b) => a.step - b.step);
  const oldCk = oldRows.find((r) => r.kind === 'checkpoint' && !r.discarded && r.round === ROUND && r.digest);
  assert.ok(oldCk, `fixture: source attempt-${FROM} has an R${ROUND} checkpoint`);
  const oldPid = oldCk.state.playerId;
  const oldCk13Digest = oldCk.digest;
  const prefixExpected = oldPath.filter((r) => r.round < ROUND);
  log(`[0] fixture: attempt-${FROM} retained intents=${oldPath.length}, prefix(R<${ROUND})=${prefixExpected.length}, R${ROUND} ${oldCk.phase} checkpoint ${oldCk.digest.slice(0, 12)} (legacy=` +
    `${oldCk.digestAlgo ? 'no' : 'yes'}, playerId=${oldPid})`);
  assert.equal(oldCk.digestAlgo, undefined, 'fixture: R13 checkpoint is a legacy (pre-canonical) checkpoint');

  // ---- 1) 启动前校验的失败路径 -------------------------------------------------------------------------------
  log('[1] negative: nonexistent round / missing --round exit non-zero and never create a new attempt');
  const neg1 = spawnLauncher(['--resume-attempt', String(FROM), '--round', '99']);
  for (let i = 0; i < 600 && neg1.child.exitCode == null; i++) await sleep(50);
  assert.notEqual(neg1.child.exitCode, null, 'launcher exited for missing round checkpoint');
  assert.notEqual(neg1.child.exitCode, 0, 'launcher exit code non-zero for missing round checkpoint');
  assert.match(neg1.fullOutput(), /no retained checkpoint for round 99/, 'preflight error names the missing checkpoint');
  assert.ok(!fs.existsSync(attemptFile(FIX, 4)), 'failed preflight leaves no attempt-004 behind');
  const neg2 = spawnLauncher(['--resume-attempt', String(FROM)]);
  for (let i = 0; i < 200 && neg2.child.exitCode == null; i++) await sleep(50);
  assert.equal(neg2.child.exitCode, 2, 'missing --round is a usage error');
  assert.match(neg2.fullOutput(), /requires --round/, 'usage error names --round');
  const neg3 = spawnLauncher(['--round', String(ROUND)]);
  for (let i = 0; i < 200 && neg3.child.exitCode == null; i++) await sleep(50);
  assert.equal(neg3.child.exitCode, 2, 'missing --resume-attempt is a usage error');
  results.preflightFailures = { missingRound: 'exit non-zero (no retained checkpoint)', noRoundFlag: 'exit 2', noAttemptFlag: 'exit 2' };

  // 离线预检：R11 是机变回合（第一个可交互边界 SP_DRAFT）
  const pre11 = spawnSync(process.execPath, [CHECK, FIX, String(FROM), '11'], { cwd: ROOT, encoding: 'utf8', timeout: 240000, windowsHide: true });
  assert.equal(pre11.status, 0, `preflight R11 exit 0: ${pre11.stdout}\n${pre11.stderr}`);
  const p11 = JSON.parse(String(pre11.stdout).trim().split(/\r?\n/).pop());
  assert.equal(p11.ok, true, 'preflight R11 ok');
  assert.equal(p11.phase, 'SP_DRAFT', 'R11 is an SP_DRAFT boundary');
  results.preflightPhaseBoundary = { round: 11, phase: p11.phase, ok: p11.ok };
  log(`    preflight R11: ok=${p11.ok} phase=${p11.phase} legacy=${p11.legacyCheckpoint}`);

  // ---- 2) spawn recorder with --resume-attempt 3 --round 13 -----------------------------------------------------
  log(`[2] spawn launcher: --seed ${SEED} --resume-attempt ${FROM} --round ${ROUND} --port 0 --out <copy>`);
  srv = await waitLauncher(spawnLauncher(['--resume-attempt', String(FROM), '--round', String(ROUND)]));
  const st0 = srv.status0;
  log('    status0.resume = ' + JSON.stringify(st0.resume));
  assert.equal(st0.live, null, 'no live match before the browser starts one');
  assert.ok(st0.resume && st0.resume.ok === true, 'startup preflight passed');
  assert.equal(st0.resume.attempt, FROM);
  assert.equal(st0.resume.round, ROUND);
  assert.equal(st0.resume.phase, 'PREP');
  assert.equal(st0.resume.digestOk, true);
  assert.equal(st0.resume.legacyCheckpoint, true, 'R13 source checkpoint uses the legacy algorithm');
  assert.equal(st0.resume.matchedBy, 'legacy-canonical-view+summary+digest');
  assert.equal(st0.resume.expectedDmgDealt - st0.resume.actualDmgDealt, -1, 'fixture: replay dmgDealt = live + 1');
  assert.equal(st0.resume.prefixSteps, prefixExpected.length);
  assert.equal(st0.resume.prefixRoundFinals, ROUND - 1);
  assert.equal(st0.resume.nextAttempt, 4);
  assert.equal(manifestOf(FIX, FROM).discarded, false, 'old attempt not yet superseded before the match starts');
  results.startupPreflight = st0.resume;

  // ---- 3) 浏览器（ws）照常建房开局 → 直接落在 R13 PREP ---------------------------------------------------------
  log('[3] ws: room.create coop/ABYSS/V3_1_1 → contentReady → room.start → expect m.public R13 PREP + m.private(复奏)');
  c = await connect(srv, 'Resume1');
  await createAndStart(c);
  await waitFor(() => publicWhere(c, (p) => p.round === ROUND && p.phase === 'PREP'), `resumed public R${ROUND} PREP`);
  const resumedPriv = await waitFor(() => { const p = latestPrivate(c); return p && p.bandId === 'band_bonus' ? p : null; }, 'resumed private band_bonus');
  const pubResumed = latestPublic(c);
  assert.equal(pubResumed.round, ROUND);
  assert.equal(pubResumed.phase, 'PREP');
  assert.equal(resumedPriv.bandId, 'band_bonus', '复奏 carried over from the replayed g.band');
  assert.equal(resumedPriv.lp, oldCk.summary.lp, 'LP at resumed R13 equals the recorded R13 checkpoint summary');
  assert.equal(resumedPriv.lp, 11, 'fixture: attempt-003 reached R13 with 11 LP');
  assert.equal(resumedPriv.playerId, c.id, 'resumed seat is the new browser session');
  assert.notEqual(c.id, oldPid, 'new session playerId differs from the recorded one');
  // 浏览器看到的 R13 状态 = 旧 R13 checkpoint（只归一 playerId；旧算法 dmgDealt 允许重放差 1）
  const oldViewNorm = { ...clone(oldCk.state), playerId: c.id };
  assert.equal(looseView(resumedPriv), looseView(oldViewNorm), 'browser m.private at resumed R13 equals the recorded R13 checkpoint view (modulo playerId + dmgDealt)');
  assert.notEqual(resumedPriv.stats.dmgDealt, oldCk.state.stats.dmgDealt, 'fixture: replayed dmgDealt differs from the live checkpoint by 1');
  // 没有任何 INFO_CHECK / BAND_DRAFT 阶段帧被重发（重放前缀里已经做过 infoReady / band / diyBring）
  assert.ok(!c.log.some((m) => m.t === 'm.public' && (m.phase === 'INFO_CHECK' || m.phase === 'BAND_DRAFT')), 'browser never sees INFO_CHECK / BAND_DRAFT on resume');

  let info = await getInfo(srv);
  log('    live: attempt=%s round=%s phase=%s steps=%s branch=%s rounds=%s', info.attempt, info.round, info.phase, info.steps, info.branch, info.rounds.map((r) => `R${r.round}:${r.phase}`).join(','));
  assert.equal(info.attempt, 4, 'new attempt is attempt-004');
  assert.equal(info.round, ROUND);
  assert.equal(info.phase, 'PREP');
  assert.equal(info.branch, 0);
  assert.equal(info.steps, prefixExpected.length, 'resumed live path = replayed prefix');
  assert.equal(info.steps, 250, 'attempt-003 fixture: 250 retained intents before R13');
  assert.equal(info.resumedFrom.attempt, FROM);
  assert.equal(info.resumedFrom.round, ROUND);
  assert.equal(info.resumedFrom.legacyCheckpoint, true);
  assert.equal(info.resumedFrom.newCheckpointDigest, info.rounds.find((r) => r.round === ROUND).digest);
  assert.deepEqual(info.rounds.filter((r) => r.round <= ROUND).map((r) => r.round), Array.from({ length: ROUND }, (_, i) => i + 1), 'rollback buttons R1..R13 available after resume');
  results.resumedLive = { attempt: info.attempt, round: info.round, phase: info.phase, steps: info.steps, branch: info.branch, resumedFrom: info.resumedFrom };

  // ---- 4) 新 attempt-004 的记录：前缀来自重放（canonical v2、新 playerId），旧 attempt-003 标 discarded ----------------
  log('[4] inspect attempt-004 rows (prefix regenerated from the replay) + attempt-003 manifest superseded');
  const rows4a = readRows(attemptFile(FIX, 4));
  const intents4a = rows4a.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((a, b) => a.step - b.step);
  assert.equal(intents4a.length, prefixExpected.length, 'attempt-004 starts with exactly the replayed prefix (R0..R12)');
  intents4a.forEach((r, i) => {
    assert.equal(r.step, i, `attempt-004 step continuous at ${i}`);
    assert.equal(r.attempt, 4);
    assert.equal(r.branch, 0);
    assert.equal(r.digestAlgo, DIGEST_ALGO, `attempt-004 prefix intent ${i} uses the canonical digest algorithm`);
    assert.equal(r.state.playerId, c.id, `attempt-004 prefix intent ${i} state.playerId is the new seat`);
    assert.ok(r.obs && Array.isArray(r.obs.entities) && Array.isArray(r.obs.globals), `attempt-004 prefix intent ${i} has regenerated obs`);
    assert.equal(r.t, oldPath[i].t, `attempt-004 prefix intent ${i} is the same message as the source`);
    assert.deepEqual(r.msg, oldPath[i].msg, `attempt-004 prefix intent ${i} msg identical to the source`);
  });
  const cks4a = rows4a.filter((r) => r.kind === 'checkpoint' && !r.discarded);
  const roundFinal4a = rows4a.filter((r) => r.kind === 'roundFinal' && !r.discarded && !r.superseded);
  const ck13new = cks4a.find((r) => r.round === ROUND);
  assert.ok(ck13new && ck13new.digestAlgo === DIGEST_ALGO, 'attempt-004 R13 checkpoint is canonical v2');
  assert.equal(ck13new.state.playerId, c.id, 'attempt-004 R13 checkpoint state.playerId is the new seat');
  assert.equal(ck13new.digest, info.resumedFrom.newCheckpointDigest);
  assert.equal(JSON.stringify(canonicalView(ck13new.state)), JSON.stringify(canonicalView({ ...oldCk.state, playerId: c.id })), 'attempt-004 R13 checkpoint == recorded R13 checkpoint modulo playerId + dmgDealt');
  assert.equal(cks4a.filter((r) => r.round < ROUND).length, 15, 'prefix regenerated 15 boundary checkpoints (R1..R12 incl. SP_DRAFT+PREP of R3/R9/R11)');
  assert.equal(cks4a.filter((r) => r.round === ROUND).length, 1, 'exactly one R13 checkpoint written at adoption');
  assert.deepEqual(roundFinal4a.map((r) => r.round), Array.from({ length: ROUND - 1 }, (_, i) => i + 1), 'prefix regenerated roundFinal rows R1..R12');
  for (const rf of roundFinal4a) {
    const ri = intents4a.find((r) => r.t === 'g.ready' && r.args && r.args.ready === true && r.step === rf.readyStep && r.round === rf.round);
    assert.ok(ri, `roundFinal R${rf.round} readyStep ${rf.readyStep} points to a retained regenerated g.ready intent`);
    assert.deepEqual(rf.finalBoard, ri.state.board);
    assert.deepEqual(rf.hand, ri.state.hand);
    assert.equal(rf.funds, ri.state.funds);
    assert.ok(rf.roundStartRef && cks4a.some((r) => r.round === rf.round && !r.discarded && r.digest === rf.roundStartRef.digest), `roundFinal R${rf.round} roundStartRef points to a regenerated checkpoint`);
  }
  const resumeRow = rows4a.find((r) => r.kind === 'resume');
  assert.ok(resumeRow && resumeRow.fromAttempt === FROM && resumeRow.round === ROUND && resumeRow.phase === 'PREP', 'attempt-004 has a resume event naming the source attempt/round/phase');
  assert.equal(resumeRow.sourceDigest, oldCk13Digest);
  assert.equal(resumeRow.newCheckpointDigest, ck13new.digest);
  assert.equal(resumeRow.legacyCheckpoint, true);
  assert.equal(resumeRow.prefixSteps, prefixExpected.length);
  const m3 = manifestOf(FIX, FROM);
  assert.equal(m3.discarded, true, 'old attempt-003 manifest discarded');
  assert.equal(m3.supersededBy, 4, 'old attempt-003 manifest supersededBy 4');
  assert.equal(m3.resumedBy, 4);
  assert.equal(m3.resumeRound, ROUND);
  const m4 = manifestOf(FIX, 4);
  assert.equal(m4.discarded, false, 'attempt-004 is the live attempt');
  assert.equal(m4.resume.fromAttempt, FROM);
  assert.equal(m4.resume.round, ROUND);
  assert.equal(m4.resume.legacyCheckpoint, true);
  assert.equal(m4.resume.newCheckpointDigest, ck13new.digest);
  assert.equal(m4.seed, SEED);
  assert.equal(m4.version, VERSION);
  const oldFileFrozen = sha256File(attemptFile(FIX, FROM));
  assert.equal(oldFileFrozen, oldFileHash, 'old attempt-003 JSONL is untouched (byte-identical)');
  results.attempt4Prefix = {
    attempt: 4, prefixIntents: intents4a.length, prefixBoundaryCheckpoints: cks4a.filter((r) => r.round < ROUND).length,
    roundFinals: roundFinal4a.map((r) => r.round), r13CheckpointCanonical: true, oldSupersededBy: m3.supersededBy, oldDiscarded: m3.discarded,
    oldJsonlUnchanged: true, newSeatPlayerId: c.id,
  };
  log(`    attempt-004: ${intents4a.length} prefix intents (canonical v2, new pid), 15 checkpoint rows, 12 roundFinal; R13 checkpoint ${ck13new.digest.slice(0, 12)}; attempt-003 manifest discarded=true supersededBy=4`);

  // ---- 5) 继续正常操作：R13 → R14；回退到 R13（应精确 digest 命中）；再 R13 → R14 → R15 ----------------------------
  log('[5] play R13 → R14 PREP, rollback to R13 (canonical digest must match exactly), play R13 → R14 → R15');
  await playPrep(c);
  await waitBoundary(c, ROUND + 1);
  info = await getInfo(srv);
  assert.equal(info.round, ROUND + 1);
  assert.equal(info.phase, 'PREP');
  assert.ok(info.rounds.some((r) => r.round === ROUND + 1), 'R14 checkpoint recorded after live play');
  assert.ok(info.steps > 250, 'live intents appended after the prefix');
  const logLen = c.log.length;
  const rb = await postRollback(srv, ROUND);
  log('    rollback R13: ' + JSON.stringify({ ok: rb.ok, round: rb.round, phase: rb.phase, branch: rb.branch, digestOk: rb.digestOk, matchedBy: rb.matchedBy, legacyCheckpoint: rb.legacyCheckpoint, expectedDigest: rb.expectedDigest?.slice(0, 12), actualDigest: rb.actualDigest?.slice(0, 12), discardedIntents: rb.discardedIntents, discardedCheckpoints: rb.discardedCheckpoints, discardedRoundFinals: rb.discardedRoundFinals, error: rb.error, detail: rb.detail }));
  assert.equal(rb.ok, true, `rollback after resume ok: ${JSON.stringify(rb)}`);
  assert.equal(rb.digestOk, true);
  assert.equal(rb.legacyCheckpoint, false, 'new R13 checkpoint is canonical: rollback must match by digest, not the legacy compat path');
  assert.equal(rb.matchedBy, 'digest');
  assert.equal(rb.expectedDigest, rb.actualDigest, 'rollback after resume matched by exact canonical digest');
  assert.equal(rb.round, ROUND);
  assert.equal(rb.phase, 'PREP');
  assert.equal(rb.branch, 1);
  assert.ok(rb.discardedIntents >= 1, 'R13 intents of branch 0 discarded');
  assert.ok(rb.discardedCheckpoints >= 1, 'R14 checkpoint discarded');
  assert.ok(rb.discardedRoundFinals >= 1, 'R13 roundFinal discarded');
  await waitFor(() => c.log.slice(logLen).find((m) => m.t === 'm.public' && m.round === ROUND && m.phase === 'PREP'), `fresh public R${ROUND} after rollback`);
  const freshPriv = await waitFor(() => c.log.slice(logLen).find((m) => m.t === 'm.private' && m.playerId === c.id), 'fresh private after rollback');
  assert.equal(looseView(freshPriv), looseView(ck13new.state), 'browser state after rollback equals the resumed R13 checkpoint (modulo dmgDealt)');
  results.rollbackAfterResume = {
    ok: rb.ok, matchedBy: rb.matchedBy, legacyCheckpoint: rb.legacyCheckpoint, digestOk: rb.digestOk,
    expectedDigest: rb.expectedDigest, actualDigest: rb.actualDigest, branch: rb.branch,
    discardedIntents: rb.discardedIntents, discardedCheckpoints: rb.discardedCheckpoints, discardedRoundFinals: rb.discardedRoundFinals,
  };

  await playPrep(c);
  await waitBoundary(c, ROUND + 1);
  await playPrep(c);
  // 我们的脚本化打法在 R14 点 Ready 后会输掉这一局（真实 attempt-003 在 R14 PREP 中段停下）；也可能进入下一回合。
  await waitFor(() => {
    const p = latestPublic(c);
    if (p && p.round === ROUND + 2 && (p.phase === 'PREP' || p.phase === 'SP_DRAFT')) return 'boundary';
    if (latest(c, 'm.result')) return 'ended';
    return null;
  }, `round ${ROUND + 2} boundary or match end`);
  const afterR14 = latest(c, 'm.result') ? 'ended' : 'boundary';
  const m4final = manifestOf(FIX, 4);
  log(`    after playing R14: ${afterR14}; manifest status=${m4final.status} final=${JSON.stringify(m4final.final)} outcome=${JSON.stringify({ victory: m4final.outcome?.victory, roundsPassed: m4final.outcome?.roundsPassed, reason: m4final.outcome?.reason })}`);
  if (afterR14 === 'boundary') {
    info = await getInfo(srv);
    log('    live after replay: attempt=%s round=%s phase=%s steps=%s branch=%s', info?.attempt, info?.round, info?.phase, info?.steps, info?.branch);
    assert.equal(info.attempt, 4);
    assert.equal(info.round, ROUND + 2);
    assert.equal(info.branch, 1);
  } else {
    assert.equal(m4final.status, 'ended', 'match ended → manifest status ended');
    assert.equal(m4final.final.round, ROUND + 1, 'the scripted R14 Ready ends the run at R14');
    assert.equal(m4final.outcome.reason, 'defeat', 'scripted play loses the run at R14');
    assert.equal(m4final.final.phase, 'RESULT');
    assert.equal((await getStatus(srv)).live, null, 'no live match after the defeat');
  }
  results.afterR14 = { how: afterR14, status: m4final.status, outcome: m4final.outcome ? { victory: m4final.outcome.victory, roundsPassed: m4final.outcome.roundsPassed, reason: m4final.outcome.reason, teamLp: m4final.outcome.teamLp } : null };

  // ---- 6) 导出 finals：必须覆盖 R1..R14（attempt-004） --------------------------------------------------------------
  log('[6] export-round-finals from attempt-004 → expect R1..R14');
  const rows4 = readRows(attemptFile(FIX, 4));
  const m4b = manifestOf(FIX, 4);
  const exported = buildRoundFinals(rows4, { seed: SEED });
  assert.equal(exported.attempt, 4);
  assert.equal(exported.seed, SEED);
  assert.deepEqual(exported.rows.map((r) => r.round), Array.from({ length: ROUND + 1 }, (_, i) => i + 1), `finals cover R1..R${ROUND + 1}`);
  assert.equal(exported.rows.length, ROUND + 1);
  const finalsOut = path.join(OUT, 'finals-from-attempt-004.jsonl');
  const exp = spawnSync(process.execPath, [EXPORT, attemptFile(FIX, 4), '--out', finalsOut], { cwd: ROOT, encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(exp.status, 0, `export-round-finals CLI failed:\n${exp.stdout}\n${exp.stderr}`);
  const finalsCli = readRows(finalsOut);
  assert.deepEqual(finalsCli.map((r) => r.round), Array.from({ length: ROUND + 1 }, (_, i) => i + 1), 'exported finals.jsonl covers R1..R14');
  assert.ok(finalsCli.every((r) => r.seed === SEED && r.attempt === 4));
  results.finals = { attempt: 4, rounds: finalsCli.map((r) => r.round), rows: finalsCli.length, out: finalsOut };

  // ---- 7) 从 R1 起完整重放 attempt-004：每个回合 checkpoint 都按 canonical digest 精确命中 -----------------------------
  log('[7] full replay of attempt-004 from R1 for every round checkpoint (1..14)');
  const path4 = rows4.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((a, b) => a.step - b.step);
  path4.forEach((r, i) => assert.equal(r.step, i, `attempt-004 final retained path step continuous at ${i}`));
  const pid4 = path4[0].state.playerId;
  assert.equal(pid4, c.id, 'attempt-004 path uses one seat playerId throughout');
  const startedAt4 = Number(m4b.startedAt) || 1;
  const baseOpts4 = {
    roomCode: m4b.roomCode ?? '----', mode: 'coop', difficulty: 'ABYSS', modeId: 'mode_multi_abyss', aiPicksLast: false,
    seats: [{ seat: 0, playerId: pid4, name: 'reno', isBot: false, connected: true }], spectators: [], hostId: null,
    seed: SEED, matchNo: m4b.matchNo ?? 1, requireCs: false, version: VERSION, data: VERSION_DATA, log: quietLog, now: Date.now,
  };
  const rec4 = { meta: { startedAt: startedAt4 }, path: path4 };
  const canonical4 = new Map();
  for (const r of rows4) if (r.kind === 'checkpoint' && !r.discarded && r.digest && r.round >= 1 && !canonical4.has(r.round)) canonical4.set(r.round, r);
  const replaySummary = [];
  for (let round = 1; round <= ROUND + 1; round++) {
    const built = replayToRound(baseOpts4, rec4, round);
    try {
      const ps = [...built.fresh.players.values()].find((p) => !p.isBot);
      const snap = snapshotState(built.fresh, ps);
      const cp = canonical4.get(round);
      assert.ok(cp, `attempt-004 has checkpoint R${round}`);
      const cmp = compareCheckpoint(cp, snap);
      assert.equal(cmp.ok, true, `attempt-004 R${round} checkpoint must match the replay from R1: ${JSON.stringify(cmp)}`);
      assert.equal(cmp.legacy, false, `attempt-004 R${round} checkpoint is canonical v2`);
      assert.equal(cmp.digestEqual, true, `attempt-004 R${round} canonical digests equal`);
      assert.equal(snap.view.playerId, pid4, `attempt-004 R${round} replay seat playerId`);
      replaySummary.push({ round, phase: cp.phase, ok: true, digestEqual: cmp.digestEqual });
    } finally {
      try { built.fresh.dispose(); } catch { /* ignore */ }
      try { built.sched.dispose(); } catch { /* ignore */ }
    }
  }
  results.replayFromR1 = { rounds: replaySummary.map((r) => r.round), allOk: replaySummary.every((r) => r.ok), intentRows: path4.length };
  log('    replay from R1: ' + replaySummary.map((r) => `R${r.round}${r.phase[0]}`).join(' ') + ' all canonical digest equal');

  // ---- 8) 真实数据目录一字未改 ------------------------------------------------------------------------------------
  const realHashAfter = {
    'attempt-003.jsonl': sha256File(path.join(SRC, 'attempts', 'attempt-003.jsonl')),
    'attempt-003.manifest.json': sha256File(path.join(SRC, 'attempts', 'attempt-003.manifest.json')),
  };
  assert.deepEqual(realHashAfter, realHashBefore, 'out/browser-recorder/seed-1022 attempt-003 files are byte-identical after the selftest');
  results.sourceUntouched = true;

  results.ok = true;
  results.failures = 0;
  fs.writeFileSync(path.join(OUT, 'selftest-result.json'), JSON.stringify(results, null, 2) + '\n');
  console.log('RESUME SELFTEST OK ' + JSON.stringify(results));
};

main().catch(async (e) => {
  results.ok = false;
  results.failures = 1;
  results.error = String((e && e.stack) || e);
  try { fs.writeFileSync(path.join(OUT, 'selftest-result.json'), JSON.stringify(results, null, 2) + '\n'); } catch { /* ignore */ }
  console.error('RESUME SELFTEST FAILED', e);
  if (srv) { try { const o = srv.output(); if (o.stderr) console.error('launcher stderr:\n' + o.stderr.slice(-3000)); if (o.stdout) console.error('launcher stdout:\n' + o.stdout.slice(-3000)); } catch { /* ignore */ } }
  if (c) {
    try { console.error('client log tail: ' + c.log.slice(-16).map((m) => `${m.t}${m.battleId ? ':' + m.battleId : ''}${m.round !== undefined ? ':R' + m.round + ':' + m.phase : ''}`).join(' | ')); } catch { /* ignore */ }
    try { console.error('sim log tail: ' + c.sim.log.slice(-16).map((m) => `${m.t}${m.battleId ? ':' + m.battleId : ''}`).join(' | ')); } catch { /* ignore */ }
    try { console.error('sim error: ' + String(c.sim.error || null)); } catch { /* ignore */ }
    try { console.error('sim battles: ' + [...c.sim.battles.entries()].slice(-6).map(([k, v]) => `${k}:sent=${v.sentResult}:auth=${v.authoritative}:fin=${v.battle && v.battle.finished}`).join(' | ')); } catch { /* ignore */ }
    try { console.error('m.public tail: ' + c.log.filter((m) => m.t === 'm.public').slice(-6).map((m) => `R${m.round}:${m.phase}`).join(' | ')); } catch { /* ignore */ }
    if (srv) {
      try {
        const st = await (await fetch(srv.base + '/__rec/status')).json();
        console.error('live at failure: ' + JSON.stringify(st.live && { round: st.live.round, phase: st.live.phase, steps: st.live.steps, branch: st.live.branch, canRollback: st.live.canRollback, rounds: st.live.rounds.map((r) => `${r.round}:${r.phase}`) }));
      } catch { /* ignore */ }
    }
  }
  process.exitCode = 1;
}).finally(async () => {
  try { c?.sim?.close?.(); } catch { /* ignore */ }
  try { if (c) await c.close(); } catch { /* ignore */ }
  try { if (srv) await stopLauncher(srv); } catch { /* ignore */ }
});
