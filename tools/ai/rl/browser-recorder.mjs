// tools/ai/rl/browser-recorder.mjs — 固定种子 + 服务端录制 + 回合级回退的浏览器游戏启动器。
//
// 用法：
//   node tools/ai/rl/browser-recorder.mjs --seed 1080 [--port 3000] [--host 127.0.0.1] [--out <dir>] [--no-obs]
//
// 它做四件事，全部在 tools/ 侧，不改 server/**：
//   1. startServer({ seedFn: () => seed, versions: { enabled: ['act3autochess@V3_1_1'], default: ... },
//                   matchHost: { matchModule: <tools/ai/rl/browser-recorder-match.mjs> } })
//      seedFn 恒返回 seed：同一房间重开、新房间、重启脚本都是同一个 seed；版本固定 V3_1_1（只启用它）。
//      matchModule 是 startServer 已有的 matchHost 测试选项：第三期版本本来就在 match host 子进程里跑，
//      子进程改为加载我们的外观模块（内部仍是真正的 server/match/Match.js）。
//   2. 环境变量 SP_REC_OUT / SP_REC_OBS 被子进程继承；录制文件在 <out>/attempts/（见 NOTES-browser-recorder.md）。
//   3. 在同一个 HTTP server 上挂 /__rec/ 控制页（浏览器打开、点按钮「回到第 N 回合」）：
//        GET  /__rec/            控制页（含状态轮询）
//        GET  /__rec/status      JSON：seed/outDir/当前 attempt/round/phase/可回退的回合
//        GET  /__rec/cardprob    JSON：当前 PREP 商店各「可负担干员槽」的 unit-score 分数与 softmax 推荐率
//        POST /__rec/rollback    {"round":N} → 子进程 Match.rollbackToRound(N)（经 MatchProxy._request 通用 call）
//      做法：server 启动后把它的 request 监听器包一层，/__rec/* 由本启动器处理，其余原样交给 server。
//   4. 写 <out>/session.json 与 sessions.jsonl。
//
// 玩家在浏览器里正常玩：打开 http://<host>:<port>/ → 创建同盟 → 终极 → （1 个座位，不加 AI 队友）→ 开始 →
// 确认本局信息 → 选「复奏」(band_bonus) → 正常买/卖/刷新/移动/装备/Ready。回退时在另一个标签页打开 /__rec/。

import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { isProcessEntry, lanUrls } from '../../../server/http/boot.js';
import { startServer } from '../../../server/index.js';
import { sendJson, readBody, callMatch as callMatchOn, mountAiApi } from './lab/control.mjs';
import { loadSeedCatalog, loadSeedConfig, readSeedMetadata, seedNumbers } from './lab/seeds.mjs';

export const TARGET_VERSION = 'act3autochess@V3_1_1';
export const DEFAULT_SEED = 1080;
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const MATCH_MODULE = path.join(HERE, 'browser-recorder-match.mjs');
const RESUME_CHECK = path.join(HERE, 'browser-recorder-resume-check.mjs');
const CONTROL_HTML = path.join(HERE, 'browser-recorder-control.html');

function parseArgs(argv) {
  const o = { seed: null, port: null, host: '127.0.0.1', out: null, obs: true, help: false, resumeAttempt: null, round: null,
    player: null, seeds: null, allowAnySeed: false, seats: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--seed') o.seed = Number(argv[++i]);
    else if (a.startsWith('--seed=')) o.seed = Number(a.slice('--seed='.length));
    else if (a === '--port') o.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) o.port = Number(a.slice('--port='.length));
    else if (a === '--host') o.host = String(argv[++i]);
    else if (a.startsWith('--host=')) o.host = a.slice('--host='.length);
    else if (a === '--out') o.out = String(argv[++i]);
    else if (a.startsWith('--out=')) o.out = a.slice('--out='.length);
    else if (a === '--resume-attempt') o.resumeAttempt = Number(argv[++i]);
    else if (a.startsWith('--resume-attempt=')) o.resumeAttempt = Number(a.slice('--resume-attempt='.length));
    else if (a === '--round' || a === '--resume-round') o.round = Number(argv[++i]);
    else if (a.startsWith('--round=')) o.round = Number(a.slice('--round='.length));
    else if (a.startsWith('--resume-round=')) o.round = Number(a.slice('--resume-round='.length));
    else if (a === '--player') o.player = String(argv[++i]);
    else if (a.startsWith('--player=')) o.player = a.slice('--player='.length);
    else if (a === '--seeds') o.seeds = String(argv[++i]);
    else if (a.startsWith('--seeds=')) o.seeds = a.slice('--seeds='.length);
    else if (a === '--allow-any-seed') o.allowAnySeed = true;
    else if (a === '--seats' || a === '--players') o.seats = Number(argv[++i]);
    else if (a.startsWith('--seats=') || a.startsWith('--players=')) o.seats = Number(a.slice(a.indexOf('=') + 1));
    else if (a === '--no-obs') o.obs = false;
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
}

/** 玩家昵称：字母/数字/下划线/连字符/空格/点/间隔号，1..32 字符；其它返回 null。 */
export function sanitizePlayer(value) {
  const s = String(value ?? '').trim().slice(0, 32);
  return /^[\p{L}\p{N}_\- .·]{1,32}$/u.test(s) ? s : null;
}

function readLastAttemptInfo(outDir) {
  try {
    const dir = path.join(outDir, 'attempts');
    const names = fs.readdirSync(dir).filter((n) => /^attempt-\d+\.manifest\.json$/.test(n));
    if (!names.length) return null;
    let best = null;
    for (const n of names) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(dir, n), 'utf8'));
        if (!best || (j.attempt || 0) > (best.attempt || 0)) best = j;
      } catch { /* ignore */ }
    }
    if (!best) return null;
    const o = best.outcome || {};
    return {
      attempt: best.attempt, seed: best.seed, player: best.player ?? null, status: best.status,
      startedAt: best.startedAt ?? null, endedAt: best.endedAt ?? null,
      outcome: { victory: o.victory ?? null, roundsPassed: o.roundsPassed ?? null, reason: o.reason ?? null },
      discarded: !!best.discarded, supersededBy: best.supersededBy ?? null,
      counts: best.counts ?? null,
    };
  } catch { return null; }
}

// ---- attempt 列表（给游戏内 dock 的「从旧 attempt 的某回合续跑」） --------------------------------------------
// 读 <out>/attempts 的 manifest + JSONL 里的 checkpoint 行；按文件 mtime+size 缓存解析结果，避免每次轮询都读大文件。
const ATTEMPT_LIST_CACHE = new Map();
function parseCheckpointRounds(file) {
  const text = fs.readFileSync(file, 'utf8');
  const lines = text.split('\n');
  const seen = new Set();
  const rounds = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.includes('"kind":"checkpoint"')) continue;
    let r;
    try { r = JSON.parse(line); } catch { continue; }
    if (!r || r.kind !== 'checkpoint' || r.discarded || !r.digest) continue;
    if (r.phase !== 'PREP' && r.phase !== 'SP_DRAFT') continue;
    if (typeof r.round !== 'number' || seen.has(r.round)) continue;
    seen.add(r.round);
    rounds.push({ round: r.round, phase: r.phase, at: r.at ?? null, branch: r.branch ?? null, digest: String(r.digest).slice(0, 12) });
  }
  return rounds.sort((a, b) => a.round - b.round);
}
function listAttempts(outDir) {
  const dir = path.join(outDir, 'attempts');
  let names;
  try { names = fs.readdirSync(dir).filter((n) => /^attempt-\d+\.manifest\.json$/.test(n)); } catch { return []; }
  const out = [];
  for (const name of names) {
    let man;
    try { man = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8')); } catch { continue; }
    const attempt = Number(man.attempt);
    if (!Number.isInteger(attempt) || attempt < 1) continue;
    const jf = path.join(dir, `attempt-${String(attempt).padStart(3, '0')}.jsonl`);
    let rounds = [];
    try {
      const st = fs.statSync(jf);
      const key = `${jf}|${st.mtimeMs}|${st.size}`;
      let cached = ATTEMPT_LIST_CACHE.get(key);
      if (!cached) {
        cached = parseCheckpointRounds(jf);
        if (ATTEMPT_LIST_CACHE.size > 400) ATTEMPT_LIST_CACHE.clear();
        ATTEMPT_LIST_CACHE.set(key, cached);
      }
      rounds = cached;
    } catch { /* 没有 JSONL 或读不到：仍列出 attempt，只是没有可续跑回合 */ }
    const o = man.outcome || {};
    out.push({
      attempt, seed: Number(man.seed) >>> 0, player: man.player ?? null, playerId: man.playerId ?? null,
      playerName: man.playerName ?? null, version: man.version ?? null, status: man.status ?? null,
      discarded: !!man.discarded, supersededBy: man.supersededBy ?? null,
      startedAt: man.startedAt ?? null, endedAt: man.endedAt ?? null,
      outcome: { victory: o.victory ?? null, roundsPassed: o.roundsPassed ?? null, reason: o.reason ?? null },
      resumedFrom: man.resume ? { fromAttempt: man.resume.fromAttempt ?? null, round: man.resume.round ?? null } : null,
      rounds,
    });
  }
  return out.sort((a, b) => b.attempt - a.attempt);
}

function controlPageHtml() {
  try { return fs.readFileSync(CONTROL_HTML, 'utf8'); }
  catch { return '<!doctype html><meta charset="utf-8"><body>控制页文件缺失: browser-recorder-control.html</body>'; }
}

/**
 * 启动前校验（只读）：独立 node 子进程里加载 V3_1_1 数据，重放旧 attempt 的保留前缀到目标边界并 compareCheckpoint。
 * 只读文件、不占端口、不影响运行中的旧 recorder；校验失败抛错（启动器直接退出，不会静默从 R1 开新局）。
 */
function runResumePreflight(outDir, attempt, round) {
  const res = spawnSync(process.execPath, [RESUME_CHECK, outDir, String(attempt), String(round)], {
    cwd: ROOT, encoding: 'utf8', timeout: 240000, windowsHide: true,
    env: { ...process.env, SP_REC_OBS: '0' },
  });
  if (res.error) throw new Error(`resume preflight could not run: ${res.error.message}`);
  const lines = String(res.stdout || '').split(/\r?\n/).filter((l) => l.trim());
  let parsed = null;
  for (let i = lines.length - 1; i >= 0 && !parsed; i--) { try { parsed = JSON.parse(lines[i]); } catch { /* keep looking */ } }
  if (res.status !== 0 || !parsed || parsed.ok !== true) {
    const why = parsed && parsed.error ? parsed.error
      : (String(res.stderr || '').trim().split(/\r?\n/).slice(-6).join(' | ') || `exit ${res.status}`);
    throw new Error(`resume preflight failed: ${why}`);
  }
  return parsed;
}

/** 规范化 / 校验续跑参数；返回 { attempt, round } 或 null（未指定）。opts 也接受 resumeRound 作为 round 的别名。 */
function resumeOptions(opts) {
  const hasA = opts.resumeAttempt != null;
  const roundRaw = opts.round ?? opts.resumeRound ?? null;
  const hasR = roundRaw != null;
  if (!hasA && !hasR) return null;
  if (!hasA) throw new Error('--round requires --resume-attempt <n>');
  if (!hasR) throw new Error('--resume-attempt requires --round <n>（要从第几回合开始）');
  const attempt = Number(opts.resumeAttempt);
  const round = Number(roundRaw);
  if (!(Number.isInteger(attempt) && attempt >= 1)) throw new Error('--resume-attempt must be a positive integer');
  if (!(Number.isInteger(round) && round >= 1)) throw new Error('--round must be a positive integer');
  return { attempt, round };
}

function htmlPage() {
  const lines = [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">',
    '<title>Stronghold 录制控制台</title>',
    '<style>body{font-family:system-ui,"Microsoft YaHei",sans-serif;max-width:760px;margin:24px auto;padding:0 16px;background:#14161a;color:#e6e6e6}',
    'h1{font-size:20px} button{font-size:15px;padding:8px 14px;margin:4px;border-radius:8px;border:1px solid #4a6;background:#1f3a2a;color:#d8ffe4;cursor:pointer}',
    'button:disabled{opacity:.4;cursor:default} .cur{border-color:#e3b341;background:#3a301f;color:#ffe8b0} pre{background:#0c0e11;padding:12px;border-radius:8px;overflow:auto;font-size:12px}',
    '#st{font-size:14px;line-height:1.7} .ok{color:#7ee787} .bad{color:#ff7b72}</style></head><body>',
    '<h1>Stronghold 录制控制台 · 固定种子浏览器对局</h1>',
    '<div id="st">加载中…</div><div id="btns"></div><pre id="log"></pre>',
    '<p style="font-size:13px;opacity:.75">回退 = 重开同一 seed 的新一局（attempt+1）。<b>回合回退</b> = 同一局内自动重放已确认前缀到该回合开始（按钮仅在休整期/机变阶段可用）。</p>',
    '<script>',
    'const st=document.getElementById("st"),btns=document.getElementById("btns"),log=document.getElementById("log");',
    'let last=null;',
    'function say(t,bad){log.textContent=new Date().toLocaleTimeString()+"  "+t+"\\n"+log.textContent;}',
    'async function refresh(){try{const r=await fetch("/__rec/status",{cache:"no-store"});const j=await r.json();last=j;render(j);}catch(e){st.textContent="状态获取失败: "+e;}}',
    'function render(j){const l=j.live;',
    ' if(!l){st.innerHTML="<b>seed "+j.seed+"</b> · 版本 "+j.version+" · 还没有进行中的对局（在另一个标签页打开游戏并开始对局）。<br>输出目录: "+j.outDir;btns.innerHTML="";return;}',
    ' st.innerHTML="<b>seed "+j.seed+"</b> · 版本 "+j.version+" · 房间 "+(l.roomCode||"-")+" · <b>attempt "+l.attempt+"</b> · 分支 "+l.branch+"<br>当前：第 "+l.round+" 回合 · "+l.phase+" · 已确认步骤 "+l.steps+" · 被拒 "+l.rejected+"<br>输出目录: "+j.outDir+(j.error?"<br><span class=bad>"+j.error+"</span>":"");',
    ' btns.innerHTML="";',
    ' const rounds=l.rounds||[];',
    ' for(const c of rounds){const b=document.createElement("button");const cur=c.round===l.round;b.className=cur?"cur":"";b.textContent="回到第 "+c.round+" 回合开始"+(c.phase==="SP_DRAFT"?"（机变前）":"（休整期）")+(cur?" · 当前":"");',
    '  b.disabled=!l.canRollback;b.onclick=()=>rollback(c.round);btns.appendChild(b);}',
    ' if(!rounds.length)btns.innerHTML="<span style=opacity:.6>还没有回合 checkpoint（先打完第 1 回合的准备阶段）。</span>";',
    ' if(!l.canRollback)btns.insertAdjacentHTML("beforeend","<div style=font-size:13px;opacity:.7>回退只在休整期（PREP）或机变阶段（SP_DRAFT）可用；作战/结算/最终攻势中请等回到休整期。</div>");',
    '}',
    'async function rollback(n){if(!confirm("确定回到第 "+n+" 回合开始？第 "+n+" 回合之后的当前分支会被标为 discarded。"))return;btns.querySelectorAll("button").forEach(b=>b.disabled=true);',
    ' try{const r=await fetch("/__rec/rollback",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({round:n})});const j=await r.json();',
    '  if(j.ok){say("✓ 已回到第 "+j.round+" 回合（"+j.phase+"），分支 "+j.branch+"；放弃意图 "+j.discardedIntents+" 条、checkpoint "+j.discardedCheckpoints+" 个；重放 "+j.replayMs+" ms，digest 一致");}else{say("✗ 回退失败："+(j.error||"")+" "+(j.detail||""),true);}}catch(e){say("✗ 请求失败："+e,true);}refresh();}',
    'refresh();setInterval(refresh,1200);',
    '</script></body></html>',
  ];
  return lines.join('\n');
}

/**
 * 收尾 attempts 目录：清理 writeJsonAtomic 可能留下的 .tmp-*；把仍是 running 的 manifest 标成 aborted
 * （version host 被 terminate 时其 fabric 的 dispose 不保证执行）。只在启动/关闭时调用。
 */
function sweepAttempts(outDir, reason) {
  const dir = path.join(outDir, 'attempts');
  let names;
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const name of names) {
    const f = path.join(dir, name);
    if (name.includes('.tmp-')) { try { fs.rmSync(f, { force: true }); } catch { /* ignore */ } continue; }
    if (!name.endsWith('.manifest.json')) continue;
    try {
      const j = JSON.parse(fs.readFileSync(f, 'utf8'));
      if (j.status === 'running') {
        j.status = 'aborted';
        j.endedAt = Date.now();
        j.abortedReason = reason;
        fs.writeFileSync(f, JSON.stringify(j, null, 2) + '\n');
      }
    } catch { /* 损坏的 manifest 留待人工检查 */ }
  }
}

/**
 * 启动固定/轮转 seed 的游戏服务器 + 录制 + 控制页（远程好友版）。
 * - seed 省略：从可打种子清单按顺序轮转（第一个是新局用第一个；之后每个新 Match 取下一个）。
 * - seed 给定且未给 seeds：保持旧的固定 seed 行为（页面/URL 可临时换种）。
 * - seed 与 seeds 都给：首局用 seed，之后按 seeds 轮转。
 * @param {{ seed?: number, port?: number, host?: string, out?: string, obs?: boolean, quiet?: boolean, log?: any,
 *   player?: string, seeds?: string|number[], allowAnySeed?: boolean }} [opts]
 */
export async function startBrowserRecorder(opts = {}) {
  const cliSeed = opts.seed != null && Number.isFinite(Number(opts.seed)) ? ((Number(opts.seed) >>> 0) || 1) : null;
  const allowAnySeed = opts.allowAnySeed === true;
  const expectedSeats = opts.seats != null && opts.seats !== '' ? Number(opts.seats) : 1;
  if (!(Number.isInteger(expectedSeats) && expectedSeats >= 1 && expectedSeats <= 4)) throw new RangeError('--seats must be an integer 1..4');
  const initialSeedCatalog = loadSeedCatalog();
  const seedCfg = loadSeedConfig();
  const seedMeta = readSeedMetadata();
  const playedSet = new Set(seedCfg.played);
  let seedOrder = seedNumbers(opts.seeds);
  // 默认轮转用 browser-recorder-seeds.json 的 order（当前 preset = four-bond 四盟约 35 个）；
  // 没有该文件/order 时才退回 seeds-catalog.json 的 70 个三核心种子。
  if (!seedOrder.length) seedOrder = seedCfg.order.length ? seedCfg.order : initialSeedCatalog.items.map((it) => it.seed);
  const port = opts.port ?? (Number(process.env.PORT) || 3000);
  const host = opts.host ?? '127.0.0.1';
  const obs = opts.obs !== false;
  const resumeReq = resumeOptions(opts);
  if (resumeReq && cliSeed == null && !opts.out) throw new Error('--resume-attempt needs --seed <recorded seed> or --out <dir>');
  let baseSeed = cliSeed != null ? cliSeed : (seedOrder[0] ?? DEFAULT_SEED);
  let rotation = cliSeed == null || (opts.seeds != null && seedOrder.length > 0);
  let initialPlayer = null;
  if (opts.player != null && String(opts.player).trim() !== '') {
    initialPlayer = sanitizePlayer(opts.player);
    if (!initialPlayer) throw new Error('invalid --player (1..32 letters/digits/_-. ·)');
  }
  const outDir = path.resolve(opts.out ?? (
    initialPlayer ? path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'browser-recorder', 'players', initialPlayer)
      : (cliSeed != null ? path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'browser-recorder', `seed-${baseSeed}`)
        : path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'browser-recorder', 'players', 'default'))
  ));
  // 断点续跑：--resume-attempt N --round R（opts.resumeAttempt / opts.round）。参数错误或校验失败都在动任何文件/端口之前抛出。
  const resumeInfo = resumeReq ? runResumePreflight(outDir, resumeReq.attempt, resumeReq.round) : null;
  if (resumeInfo) {
    if (cliSeed != null && ((Number(resumeInfo.seed) >>> 0) !== baseSeed)) {
      throw new Error(`resume preflight failed: seed ${baseSeed} != recorded seed ${resumeInfo.seed} (use --seed ${resumeInfo.seed})`);
    }
    baseSeed = (Number(resumeInfo.seed) >>> 0) || baseSeed;
    rotation = false; // 续跑会话先保证落在记录的 seed 上；之后可在控制页换
  }
  const initialSeedValue = baseSeed;
  fs.mkdirSync(outDir, { recursive: true });
  // 上次异常退出（进程被杀）没来得及收尾的 attempt：标 aborted，清掉临时文件。同目录不要同时跑两个启动器。
  sweepAttempts(outDir, 'restart');

  // 子进程（version match host）继承：录制目录 + 是否写 obs + 续跑请求（只在指定 --resume-attempt 时设置）。
  process.env.SP_REC_OUT = outDir;
  process.env.SP_REC_OBS = obs ? '1' : '0';
  const profile = { player: initialPlayer || 'friend' };
  process.env.SP_REC_PLAYER = profile.player;
  if (resumeReq) {
    process.env.SP_REC_RESUME_ATTEMPT = String(resumeReq.attempt);
    process.env.SP_REC_RESUME_ROUND = String(resumeReq.round);
  } else {
    delete process.env.SP_REC_RESUME_ATTEMPT;
    delete process.env.SP_REC_RESUME_ROUND;
  }
  // 仅启用目标版本，并设为默认；不要 SP_VERSIONS / SP_VERSION_DEFAULT 的旧值干扰。
  delete process.env.SP_VERSIONS;
  delete process.env.SP_VERSION_DEFAULT;

  // 本次对局的 seed 由这里决定：startMatch 之前算出 activeSeed；seedFn 只返回它。
  let activeSeed = baseSeed;
  let pendingSeed = null;
  let pendingResume = null; // { attempt, round }：下一次 startMatch 由 worker 做 checkpoint 续跑（/__rec/resume）
  let rotateIndex = seedOrder.indexOf(baseSeed);
  let firstStart = true;
  const roomsDir = path.join(outDir, 'rooms');
  const roomMapPath = (code) => path.join(roomsDir, `${code}.json`);

  const srv = await startServer({
    port, host, quiet: opts.quiet === true, log: opts.log,
    seedFn: () => activeSeed,
    versions: { enabled: [TARGET_VERSION], default: TARGET_VERSION },
    matchHost: { matchModule: MATCH_MODULE },
  });

  const origStartMatch = srv.lobby.startMatch.bind(srv.lobby);
  srv.lobby.startMatch = function startMatchWithSeed(room, key) {
    const prev = { baseSeed, activeSeed, pendingSeed, rotateIndex, firstStart, pendingResume };
    let s;
    if (pendingSeed != null) {
      s = pendingSeed; pendingSeed = null; baseSeed = s;
      rotateIndex = seedOrder.indexOf(s);
    } else if (rotation && seedOrder.length && !firstStart) {
      rotateIndex = (rotateIndex + 1) % seedOrder.length;
      s = seedOrder[rotateIndex]; baseSeed = s;
    } else {
      s = baseSeed;
    }
    firstStart = false;
    activeSeed = s;
    const resumeForStart = pendingResume;
    pendingResume = null;
    let wrote = false;
    try {
      fs.mkdirSync(roomsDir, { recursive: true });
      fs.writeFileSync(roomMapPath(room.code), JSON.stringify({
        schema: 'sp-browser-room/1', roomCode: room.code, player: profile.player, playerSource: 'launcher', seed: s, outDir, at: Date.now(),
        ...(resumeForStart ? { resume: resumeForStart } : {}),
      }, null, 2));
      wrote = true;
    } catch { /* 映射写失败时 worker 退回 env 里的 SP_REC_PLAYER */ }
    let res;
    try { res = origStartMatch(room, key); }
    catch (e) { baseSeed = prev.baseSeed; activeSeed = prev.activeSeed; pendingSeed = prev.pendingSeed; rotateIndex = prev.rotateIndex; firstStart = prev.firstStart; pendingResume = resumeForStart; throw e; }
    if (res && typeof res === 'object' && res.error) {
      baseSeed = prev.baseSeed; activeSeed = prev.activeSeed; pendingSeed = prev.pendingSeed; rotateIndex = prev.rotateIndex; firstStart = prev.firstStart;
      pendingResume = resumeForStart;
      if (wrote) { try { fs.rmSync(roomMapPath(room.code), { force: true }); } catch { /* ignore */ } }
    }
    return res;
  };

  const liveRoom = () => {
    try {
      for (const room of srv.lobby.rooms.values()) {
        if (room && !room.disposed && room.match && !room.match.ended) return room;
      }
    } catch { /* ignore */ }
    return null;
  };

  /** 有真人房主的房间（优先正在对局的）；用于"输了/重开/换种子"直接开始新一局。 */
  const roomOfHuman = () => {
    let fallback = null;
    try {
      for (const room of srv.lobby.rooms.values()) {
        if (!room || room.disposed || !room.hostId) continue;
        const hostSeat = typeof room.seatOf === 'function' ? room.seatOf(room.hostId) : null;
        if (!hostSeat || hostSeat.isBot) continue;
        if (room.match && !room.match.ended) return room;
        if (!fallback) fallback = room;
      }
    } catch { /* ignore */ }
    return fallback;
  };

  const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

  const seedCatalogNow = () => loadSeedCatalog({
    extraSeeds: [...seedOrder, baseSeed, activeSeed, cliSeed, pendingSeed],
  });
  // Legacy status.seeds shape (CLI/rotation list); the catalog-aware list for the dock is seedCatalog.
  const makeSeedItems = () => {
    const order = [...seedOrder];
    for (const s of [baseSeed, activeSeed, cliSeed]) if (s != null && !order.includes(s)) order.unshift(s);
    return order.map((s) => ({ seed: s, played: playedSet.has(s), ...(seedMeta.get(s) || {}), custom: !seedOrder.includes(s) }));
  };
  const allowedSeed = (s) => allowAnySeed || s === cliSeed || s === baseSeed || s === activeSeed
    || seedOrder.includes(s) || seedCatalogNow().items.some((it) => it.seed === s);
  const nextSeedFromList = () => {
    if (!seedOrder.length) return null;
    const cur = seedOrder.indexOf(pendingSeed != null ? pendingSeed : activeSeed);
    return seedOrder[(cur >= 0 ? cur + 1 : 0) % seedOrder.length];
  };
  /** 选择下次 startMatch 用的 seed（不立即开局；控制页的"换 seed 开新局"会随后调 new-match）。 */
  const selectSeed = (value, source = 'page') => {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0 || n > 0xffffffff) return { error: 'BAD_TARGET', detail: 'seed must be a 32-bit positive integer' };
    const s = n >>> 0;
    if (!allowedSeed(s)) return { error: 'BAD_TARGET', detail: `seed ${s} is not in the playable list (${seedOrder.join(',')}); use a listed seed or start the launcher with --allow-any-seed` };
    pendingSeed = s;
    return { ok: true, seed: s, selectedSeed: pendingSeed, source };
  };
  const setPlayer = (value) => {
    const s = sanitizePlayer(value);
    if (!s) return { error: 'BAD_MSG', detail: 'nickname: 1..32 letters/digits/_-. middle-dot/space' };
    profile.player = s;
    process.env.SP_REC_PLAYER = s;
    return { ok: true, player: s };
  };

  /**
   * 重开当前 seed / 换 seed / 输了直接开新局：若在打先 recAbandon（保留为旧 attempt），然后用 lobby.start(hostSession)
   * 立刻开同一房间的下一局（新的 attempt）。客户端会收到 room.state + m.public/m.private 并切到新对局。
   */
  async function startNewMatch(payload = {}) {
    const body = payload && typeof payload === 'object' ? payload : {};
    let target;
    if (body.seed != null) {
      const sel = selectSeed(body.seed, 'new-match');
      if (sel.error) return sel;
      target = sel.seed;
    } else if (body.mode === 'same') {
      target = activeSeed;
      pendingSeed = target;
    } else if (body.mode === 'next' || body.mode === 'next-seed') {
      target = nextSeedFromList();
      if (target == null) return { error: 'NO_SEED', detail: 'no playable seeds configured' };
      pendingSeed = target;
    } else if (pendingSeed != null) {
      target = pendingSeed;
    } else if (rotation && seedOrder.length) {
      const cur = seedOrder.indexOf(activeSeed);
      target = firstStart ? activeSeed : seedOrder[(cur >= 0 ? cur + 1 : 0) % seedOrder.length];
      pendingSeed = target;
    } else {
      target = baseSeed;
      pendingSeed = target;
    }
    pendingResume = null; // 换 seed/重开 = 从 R1 新建，不接续跑
    return kickNextStart(target);
  }

  /** 结束当前对局（若有）并在同一房间立刻开下一局；seed 由调用者放进 pendingSeed/pendingResume。 */
  async function kickNextStart(target) {
    const room = roomOfHuman();
    if (!room) { pendingResume = null; return { error: 'NO_ROOM', detail: '请先在游戏页创建房间：同盟 → 终极 → 1 个座位（不加 AI）→ 开始，然后再点重开/换 seed' }; }
    if (room.match && !room.match.ended) {
      const m = room.match;
      try {
        if (m.hosted === true && typeof m._request === 'function') {
          await Promise.race([m._request('recAbandon', ['restart']).catch(() => null), sleep(6000)]);
        } else if (typeof m.recAbandon === 'function') m.recAbandon('restart');
      } catch { /* 下面按 room.match 是否清掉判断 */ }
      const t0 = Date.now();
      while (room.match && room.match === m && Date.now() - t0 < 6000) await sleep(30);
      if (room.match) { pendingResume = null; return { error: 'WRONG_PHASE', detail: 'old match did not end in time; try again or refresh the game tab' }; }
      await sleep(40); // 让 onMatchEnd 的 setImmediate dispose 跑完
    }
    const session = srv.registry.byId(room.hostId);
    if (!session) { pendingResume = null; return { error: 'NO_SESSION', detail: 'host session not found（游戏标签页是否已关闭/断线？刷新游戏页再试）' }; }
    if (target != null) pendingSeed = target;
    // co-op 多人：对局结束后 lobby 会把非房主座位的 ready 清成 false，host 再点开始需要队友重新准备。
    // 这里的「重开/换 seed/续跑」是房主发起的服务端动作，替仍在线的队友把 ready 置回 true（仅内存房间状态，不改 server）。
    try {
      for (const s of room.seats) if (s && !s.isBot && s.connected) s.ready = true;
    } catch { /* ignore */ }
    let res;
    try { res = srv.lobby.start(session); }
    catch (e) { pendingResume = null; return { error: 'INTERNAL', detail: String((e && e.message) || e) }; }
    if (res && res.error) { pendingResume = null; return res; }
    let info = null;
    for (let i = 0; i < 240; i++) {
      await sleep(25);
      const r = liveRoom();
      if (!r) continue;
      const x = await callMatch('recInfo', []);
      if (x && x.ok) { info = { ...x, roomCode: r.code, version: r.version || null, matchNo: r.matchCount ?? null }; break; }
    }
    return {
      ok: true, seed: activeSeed, attempt: info?.attempt ?? null, round: info?.round ?? null, phase: info?.phase ?? null,
      player: info?.player ?? profile.player, roomCode: room.code, branch: info?.branch ?? null,
      resumedFrom: info?.resumedFrom ?? null,
    };
  }

  /**
   * 从旧 attempt 的某回合 checkpoint 续跑：先跑与 CLI --resume-attempt 相同的只读 preflight（独立子进程重放 + 校验），
   * 通过后把 { attempt, round } 放进本次 startMatch 的房间映射（worker 读它做 _startResume，写新 attempt 并重放前缀）。
   */
  async function resumeAttemptRuntime(attemptArg, roundArg) {
    const attempt = Number(attemptArg);
    const round = Number(roundArg);
    if (!(Number.isInteger(attempt) && attempt >= 1 && Number.isInteger(round) && round >= 1)) {
      return { error: 'BAD_TARGET', detail: 'attempt/round must be positive integers' };
    }
    let pre;
    try { pre = runResumePreflight(outDir, attempt, round); }
    catch (e) { return { error: 'RESUME_FAILED', detail: String((e && e.message) || e).slice(0, 600) }; }
    if (!pre || pre.ok !== true) return { error: 'RESUME_FAILED', detail: 'resume preflight failed' };
    const oldSeed = (Number(pre.seed) >>> 0) || 1;
    pendingSeed = oldSeed;
    pendingResume = { attempt, round };
    let res;
    try { res = await kickNextStart(oldSeed); }
    catch (e) { pendingResume = null; return { error: 'INTERNAL', detail: String((e && e.message) || e) }; }
    if (res && res.ok) {
      res.resumedFrom = { attempt, round, phase: pre.phase, matchedBy: pre.matchedBy, legacyCheckpoint: pre.legacyCheckpoint, prefixSteps: pre.prefixSteps, nextAttempt: pre.nextAttempt };
    }
    return res;
  }

  const callMatch = async (method, args) => callMatchOn(liveRoom(), method, args);

  async function status() {
    const room = liveRoom();
    const anyRoom = room || roomOfHuman();
    let live = null;
    let error = null;
    if (room) {
      const info = await callMatch('recInfo', []);
      if (info && info.ok) live = { ...info, roomCode: room.code, version: room.version || null, matchNo: room.matchCount ?? null };
      else { error = `${info?.error || 'recInfo failed'} ${info?.detail || ''}`.trim(); live = { roomCode: room.code, version: room.version || null, round: null, phase: null, canRollback: false, rounds: [], error }; }
    }
    const roomInfo = anyRoom ? {
      code: anyRoom.code, version: anyRoom.version || null, mode: anyRoom.mode, difficulty: anyRoom.difficulty,
      hostId: anyRoom.hostId || null, inMatch: !!(anyRoom.match && !anyRoom.match.ended), matchNo: anyRoom.matchCount ?? null,
    } : null;
    let lan = [];
    try { lan = lanUrls(srv.port).map((u) => u.replace(/\/$/, '') + '/'); } catch { /* ignore */ }
    const local = (srv.url || `http://127.0.0.1:${srv.port}`).replace(/\/$/, '') + '/';
    const seedCatalog = seedCatalogNow();
    return {
      schema: 'sp-browser/1', seed: activeSeed, initialSeed: initialSeedValue, baseSeed, selectedSeed: pendingSeed, player: profile.player,
      expectedSeats,
      version: TARGET_VERSION, outDir, resume: resumeInfo, now: Date.now(), live, error, room: roomInfo,
      last: readLastAttemptInfo(outDir), seeds: makeSeedItems(), seedCatalog: seedCatalog.items,
      seedLine: seedCatalog.line, seedSource: seedCatalog.source,
      rotation, nextSeed: rotation ? nextSeedFromList() : null,
      allowAnySeed, urls: { local, control: local + '__rec/', lan }, host,
    };
  }

  // ---- /__rec/* 控制路由：包一层 server 的 request 监听器（不改 server 文件） ----
  const original = srv.server.listeners('request');
  srv.server.removeAllListeners('request');
  srv.server.on('request', (req, res) => {
    let pathname = '';
    let query = null;
    try { const u = new URL(req.url, 'http://localhost'); pathname = u.pathname; query = u.searchParams; } catch { /* ignore */ }
    // URL 参数选玩家/种子：GET /?player=alice&seed=1014（只影响之后的 startMatch；静态页面本身照常返回）。
    if (query && req.method === 'GET' && (pathname === '/' || pathname === '/index.html')) {
      const qp = query.get('player');
      if (qp != null) { const r = setPlayer(qp); if (r.error) console.error('[browser-recorder] URL player ignored:', r.detail); }
      const qs = query.get('seed');
      if (qs != null && /^\d+$/.test(qs.trim())) {
        const r = selectSeed(qs.trim(), 'url');
        if (r.error) console.error('[browser-recorder] URL seed ignored:', r.detail);
      }
    }
    if (pathname === '/__rec' || pathname.startsWith('/__rec/')) {
      (async () => {
        try {
          if (pathname === '/__rec' || pathname === '/__rec/') {
            if (req.method !== 'GET' && req.method !== 'HEAD') { sendJson(res, 405, { error: 'method not allowed' }); return; }
            res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
            res.end(req.method === 'HEAD' ? undefined : controlPageHtml());
            return;
          }
          if (pathname === '/__rec/status' && req.method === 'GET') { sendJson(res, 200, await status()); return; }
          // 「AI 推荐率」原型（只读）：当前人类座位的 unit-score 槽位分数 → softmax。前端（public/js/ui/shop）只在
          // m.public.recorder === true（本启动器录制的对局）时轮询；normal 对局不访问它，也不需要它。
          if (pathname === '/__rec/cardprob' && req.method === 'GET') { sendJson(res, 200, await callMatch('recCardProb', [])); return; }
          if (pathname === '/__rec/rollback' && req.method === 'POST') {
            let body;
            try { body = JSON.parse((await readBody(req)) || '{}'); }
            catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
            const round = Number(body && body.round);
            const result = await callMatch('rollbackToRound', [round]);
            sendJson(res, 200, result);
            return;
          }
          // 昵称（玩家标识）：之后开始的 attempt 的 manifest/每一行 JSONL 都会带 player。
          if (pathname === '/__rec/player' && req.method === 'POST') {
            let body;
            try { body = JSON.parse((await readBody(req)) || '{}'); }
            catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
            const r = setPlayer(body && body.player);
            sendJson(res, r.error ? 400 : 200, r);
            return;
          }
          // 只选「下次 startMatch 用哪个 seed」，不立即开局（游戏里点开始 / 或调 new-match 才开）。
          if (pathname === '/__rec/seed' && req.method === 'POST') {
            let body;
            try { body = JSON.parse((await readBody(req)) || '{}'); }
            catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
            const r = selectSeed(body && body.seed, 'api');
            sendJson(res, r.error ? 400 : 200, r);
            return;
          }
          // 旧 attempt 列表（含每个 attempt 未丢弃的 checkpoint 回合）→ 游戏内 dock 的「从旧 attempt 续跑」。
          if (pathname === '/__rec/attempts' && req.method === 'GET') {
            let attempts = [];
            try { attempts = listAttempts(outDir); } catch { attempts = []; }
            const want = query && query.get('seed');
            if (want != null && /^\d+$/.test(want.trim())) {
              const s = Number(want.trim()) >>> 0;
              attempts = attempts.filter((a) => a.seed === s);
            }
            sendJson(res, 200, { ok: true, outDir, seed: activeSeed, attempts });
            return;
          }
          // 从旧 attempt 的某回合续跑：先 preflight 再 abandon 当前局 → lobby.start（房间映射带 resume → worker 重放前缀/新 attempt）。
          if (pathname === '/__rec/resume' && req.method === 'POST') {
            let body;
            try { body = JSON.parse((await readBody(req)) || '{}'); }
            catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
            const r = await resumeAttemptRuntime(body && body.attempt, body && body.round);
            sendJson(res, 200, r);
            return;
          }
          // 重开当前 seed / 换 seed / 输了直接开新局：body {mode:'same'|'next'} 或 {seed:N}。立即开始新 attempt。
          if ((pathname === '/__rec/new-match' || pathname === '/__rec/restart') && req.method === 'POST') {
            let body;
            try { body = JSON.parse((await readBody(req)) || '{}'); }
            catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
            const r = await startNewMatch(body);
            sendJson(res, 200, r);
            return;
          }
          // 仅本机控制台用：优雅关闭（selftest 重启验证 / 玩家收工）。子进程 version host 也会随 close() 结束。
          if (pathname === '/__rec/shutdown' && req.method === 'POST') {
            sendJson(res, 200, { ok: true });
            setTimeout(() => { srv.close().catch(() => {}).finally(() => process.exit(0)); }, 50);
            return;
          }
          sendJson(res, 404, { error: 'NOT_FOUND' });
        } catch (e) {
          try { sendJson(res, 500, { error: 'INTERNAL', detail: String((e && e.message) || e) }); } catch { /* ignore */ }
        }
      })();
      return;
    }
    for (const h of original) h.call(srv.server, req, res);
  });

  // /__ai/* is the new adapter; /__rec/* above stays the canonical legacy surface for the existing tools.
  const aiStatus = async () => {
    const s = await status();
    const live = s.live ? {
      runId: s.live.attempt ?? null, seed: s.live.seed ?? null, round: s.live.round ?? null, phase: s.live.phase ?? null,
      ended: !!s.live.ended, lineage: s.live.resumedFrom ?? null,
    } : null;
    return {
      schema: 'sp-ai-status/1', mode: 'record', seed: s.seed, sessionId: null, outDir: s.outDir, live,
      timeline: { checkpoints: s.live?.rounds || [] },
      can: { rollback: !!s.live?.canRollback, resume: true, restart: true, cardprob: true },
      completed: null,
    };
  };
  mountAiApi(srv, {
    getStatus: aiStatus,
    actions: {
      rollback: (args) => callMatch('rollbackToRound', [Number(args.round)]),
      resume: (args) => resumeAttemptRuntime(args.attempt, args.round),
      restart: (args) => startNewMatch(args || {}),
      seed: (args) => selectSeed(args.seed, 'ai'),
      cardprob: () => callMatch('recCardProb', []),
    },
  });

  // 同一 out 目录的多次启动：attempt 编号继续递增（旧 attempt 在新 attempt 开始时被标 discarded）。
  const startedAt = Date.now();
  const session = {
    schema: 'sp-browser/1', seed: baseSeed, player: profile.player, expectedSeats, version: TARGET_VERSION, startedAt, pid: process.pid, port: srv.port,
    host, url: (srv.url || `http://127.0.0.1:${srv.port}`).replace(/\/$/, '') + '/', controlUrl: (srv.url || `http://127.0.0.1:${srv.port}`).replace(/\/$/, '') + '/__rec/',
    lan: (() => { try { return lanUrls(srv.port); } catch { return []; } })(), outDir, obs, matchModule: MATCH_MODULE,
    seeds: makeSeedItems(), rotation, allowAnySeed,
    ...(resumeInfo ? { resume: {
      fromAttempt: resumeInfo.attempt, round: resumeInfo.round, phase: resumeInfo.phase, matchedBy: resumeInfo.matchedBy,
      legacyCheckpoint: resumeInfo.legacyCheckpoint, prefixSteps: resumeInfo.prefixSteps, nextAttempt: resumeInfo.nextAttempt,
    } } : {}),
    lobby: {
      seedFn: rotation ? 'rotating from playable list (or page selection)' : 'base seed (' + baseSeed + ', page/URL can switch)',
      versions: { enabled: [TARGET_VERSION], default: TARGET_VERSION },
      defaultVersion: typeof srv.lobby.defaultVersion === 'function' ? srv.lobby.defaultVersion() : null,
    },
  };
  try { fs.writeFileSync(path.join(outDir, 'session.json'), JSON.stringify(session, null, 2) + '\n'); } catch { /* ignore */ }
  try { fs.appendFileSync(path.join(outDir, 'sessions.jsonl'), JSON.stringify(session) + '\n'); } catch { /* ignore */ }

  srv.recorder = {
    seed: baseSeed, version: TARGET_VERSION, outDir, status, rollback: (round) => callMatch('rollbackToRound', [round]),
    info: (method) => callMatch(method, []), liveRoom, roomOfHuman, resume: resumeInfo,
    player: () => profile.player, setPlayer, selectSeed, newMatch: startNewMatch, roomMapPath,
    rotation, seedOrder: [...seedOrder], host, allowAnySeed,
    expectedSeats,
    resumeAttempt: resumeAttemptRuntime, attempts: () => listAttempts(outDir),
  };
  // 关闭时收尾：version host 被 terminate 后 worker 里的 facade.dispose 不保证执行，这里把 running 的 manifest 标 aborted。
  const origClose = srv.close.bind(srv);
  let closedOnce = false;
  srv.close = async () => {
    if (closedOnce) return;
    closedOnce = true;
    // 先让 worker 里的 facade 写 aborted manifest（含 counts）；worker 无响应最多等 1.5 s，随后 close 会 terminate 它。
    try {
      const room = liveRoom();
      const m = room && room.match;
      if (m && m.hosted === true && typeof m._request === 'function') {
        await Promise.race([
          m._request('recFinalize', ['shutdown']).catch(() => null),
          new Promise((resolve) => { const t = setTimeout(resolve, 1500); t.unref?.(); }),
        ]);
      }
    } catch { /* ignore */ }
    try { await origClose(); } finally { try { sweepAttempts(outDir, 'shutdown'); } catch { /* ignore */ } }
  };
  return srv;
}

async function main() {
  let a;
  try { a = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(e.message); process.exitCode = 2; return; }
  if (a.help) {
    console.log([
      '用法（远程好友采集）:',
      '  node tools/ai/rl/browser-recorder.mjs --host :: --port 3001 --player alice [--seeds 1010,1014,1038,...] [--out <dir>] [--no-obs]',
      '  node tools/ai/rl/browser-recorder.mjs --seed <n> [--port 3000] [--host 127.0.0.1] [--out <dir>] [--no-obs]   # 旧的固定 seed 行为',
      '  node tools/ai/rl/browser-recorder.mjs --seed <n> --resume-attempt <A> --round <R> [--port 3000] ...        # 断点续跑',
      '',
      '启动真实的第三期下半服务器（act3autochess@V3_1_1）。seed 省略时从可打种子清单（browser-recorder-seeds.json，',
      '可用 --seeds 覆盖）轮转：第一个新局用清单第一个，之后每个新 Match 取下一个；给定 --seed 且没给 --seeds 时保持旧行为',
      '（固定 seed，页面/URL 可临时换）。--host :: 或 0.0.0.0 监听所有地址（IPv6 + IPv4），控制页/状态/回退接口同源可用。',
      '--player <nick> 是玩家标识（默认 friend；控制页输入或 URL ?player= 可改；之后每个 attempt 的 manifest 与行都带 player）。',
      '--seats <n>（别名 --players）期望的真人座位数（1..4，默认 1）；只作提示/元数据，实际人数由谁加入房间决定。',
      '              双人同房：房主建房后朋友用房间号 room.join 进同一个房间；两人分别有 seat 0/1 的 intent/state/checkpoint。',
      '--allow-any-seed 允许控制页/URL 使用清单外的 seed（默认只接受清单内 + 当前/初始 seed）。',
      '控制页 /__rec/：回合级回退、重开当前 seed、换 seed（清单）并直接开新局、查看状态、保存昵称。',
      '',
      '断点续跑（旧进程先 Ctrl+C）：--resume-attempt <A> --round <R> 读取旧 attempt-<A> 的保留前缀（accepted && !discarded 的',
      'intents），重放到第 R 回合的第一个可交互边界（PREP；机变回合是 SP_DRAFT 前），用 compareCheckpoint 对照该回合的',
      'checkpoint。校验通过后，浏览器照常在游戏页里「创建同盟 → 终极 → 1 个座位（不加 AI）→ 开始」，对局会直接落在',
      'R 回合（复奏等选择由重放前缀带出），并写成下一个 attempt（前缀 R1..R(R-1) 一并写入，可从头重放）；旧 attempt 标',
      'discarded + supersededBy。校验失败则启动器退出，不会静默从 R1 开新局。不指定 --resume-attempt 时行为与旧版一致。',
      '默认输出目录: --player 给定 → tools/ai/rl/out/browser-recorder/players/<player>/；仅 --seed → .../seed-<seed>/；',
      '              都没给（轮转）→ .../players/default/。多实例时每个朋友用不同 --port + --player（+ 可选 --seed/--seeds）。',
    ].join('\n'));
    return;
  }
  if (a.seed != null && !Number.isFinite(a.seed)) { console.error('--seed 必须是 32 位无符号整数'); process.exitCode = 2; return; }
  if (a.port != null && !(Number.isInteger(a.port) && a.port >= 0 && a.port <= 65535)) { console.error('--port 必须是 0..65535 的整数'); process.exitCode = 2; return; }
  let resumeReq;
  try { resumeReq = resumeOptions(a); }
  catch (e) { console.error(e.message); process.exitCode = 2; return; }
  let srv;
  try {
    srv = await startBrowserRecorder({
      seed: a.seed ?? undefined, port: a.port ?? undefined, host: a.host, out: a.out ?? undefined, obs: a.obs,
      resumeAttempt: resumeReq?.attempt, round: resumeReq?.round,
      player: a.player ?? undefined, seeds: a.seeds ?? undefined, allowAnySeed: a.allowAnySeed,
      seats: a.seats ?? undefined,
    });
  }
  catch (e) { console.error('[browser-recorder] 启动失败:', (e && e.message) || e); process.exitCode = 1; return; }
  console.log('');
  console.log('================ Stronghold 浏览器录制 · 远程好友采集版 ================');
  console.log(`  玩家      : ${srv.recorder.player()}  (控制页输入昵称，或 URL ?player=<昵称>)`);
  console.log(`  座位数    : 期望 ${srv.recorder.expectedSeats} 个真人（实际以房间内加入的人为准；1–4 均可录制，2 人同房已验证）`);
  console.log(`  seed      : 初始 ${srv.recorder.seed} · ${srv.recorder.rotation ? '按清单轮转（每次新开一局取下一个；控制页可显式选）' : '固定（每次新开一局用同一 seed；控制页/URL 可换）'}`);
  console.log(`  种子清单  : ${srv.recorder.seedOrder.join(', ')}`);
  console.log(`  version   : ${TARGET_VERSION}  (只启用该版本并设为默认)`);
  console.log(`  游戏(本机): ${srv.url}/`);
  let lanList = [];
  try { lanList = lanUrls(srv.port); } catch { /* ignore */ }
  for (const u of lanList) console.log(`  朋友可达  : ${u}/`);
  console.log(`  控制台    : <任一可达地址>/__rec/   （本机 ${srv.url}/__rec/）`);
  console.log(`  输出目录  : ${srv.recorder.outDir}`);
  const res = srv.recorder.resume;
  if (res) {
    const pad = (n) => String(n).padStart(3, '0');
    console.log(`  续跑      : attempt-${pad(res.attempt)} → attempt-${pad(res.nextAttempt)}，从 R${res.round}（${res.phase}）开始`);
    console.log(`  checkpoint: 校验通过（${res.matchedBy}${res.legacyCheckpoint ? '，旧算法兼容 dmgDealt ±1' : ''}）；重放前缀 ${res.prefixSteps} 步 / ${res.prefixCheckpoints} checkpoint / ${res.prefixRoundFinals} roundFinal`);
    console.log('  浏览器步骤: 刷新游戏页 → 创建同盟（coop）→ 终极（ABYSS）→ 1 个座位（不加 AI 队友）→ 开始对局');
    console.log(`              → 不点「确认本局信息」、不重选复奏：直接进入第 ${res.round} 回合继续操作；录制控制台照常可回退`);
  } else {
    console.log('  朋友步骤: 打开 <可达地址>/ → 创建同盟 → 终极 → 1 个座位（不加 AI）→ 开始 → 确认本局信息 → 选「复奏」');
    console.log('            → 确认「选择自编」→ 正常操作；回退/重开/换 seed 在 <可达地址>/__rec/');
  }
  console.log('==============================================================');
  const stop = async () => { try { await srv.close(); } catch { /* ignore */ } process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

if (isProcessEntry(import.meta.url)) {
  main().catch((e) => { console.error('[browser-recorder] 未处理的错误', e); process.exitCode = 1; });
}
