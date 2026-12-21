#!/usr/bin/env node
// tools/ai/rl/layout-lab.mjs — 「布局采集台」v0 launcher.
//
//   node tools/ai/rl/layout-lab.mjs [--port 3000] [--host 127.0.0.1] [--seeds 1011,1012,1018,1025,1035,1036,1037,1080]
//        [--arm chess|all|same-kind|off] [--band band_bonus] [--out tools/ai/rl/out/layout-lab]
//
// Starts the real game server (the browser's normal UI at http://<host>:<port>/?lab=1) with a custom match host
// (layout-lab-match.mjs) and TEST ROOMS ENABLED: SP_TEST_MODE=1 → lobby.testEnabled (loopback --host required);
// the page is opened with ?lab=1, which makes the lobby pre-tick 「测试房间」 so the browser's room.create carries
// test: true → match.test === true → m.public.test === true → the built-in 「测试」 dock appears (host only), with
// the engine's own test mode (g.test commands, test timers...). The room's seed is taken from --seeds in order.
//
// The loop (no restart needed):
//   * the match's only seat is the browser's human seat; the server itself plays the unit-score buying bot
//     (act3autochess@V3_1_1, coop1:ABYSS, 复奏) for everything EXCEPT the board arrangement — at each round's PREP the
//     bot has shopped and the state is handed to the player;
//   * the player arranges in the normal UI and presses Ready; the battle runs in the browser as usual; the server
//     reads the round's result (leaks / layerGains / damageDealt / killed);
//   * the UI is the normal TEST-DOCK UI. Next to the built-in 「测试」 dock, the layout-lab dock (public/js/ui/
//     testConsole.js → LayoutLabDock, shown when m.public.lab === true — the lab's match host adds that key to
//     publicView) is the same kind of field dock: a small amber tab 「布局」 (same .testconsole CSS, drag by the
//     header, Escape closes, own remembered position), which opens to the round's result and two buttons —
//     「接受 → 下一回合」 (POST /__lab/accept) and 「重新摆放（同一状态）」 (POST /__lab/rearrange). Rearrange rebuilds
//     the same round's pre-arrange state by replay + resync (no restart, no reload of the server). Both docks live
//     in the game page (public/js); nothing is injected into the HTML and there is no standalone lab page.
//
// Control routes (plain HTTP; used by the dock and by scripts):
//   GET  /__lab/status      → { live: labInfo() } (round, phase, awaiting, pending, lastResult, ... test ...)
//   POST /__lab/accept      → mark the pending attempt accepted
//   POST /__lab/skip        → 「跳过战斗」: the server finishes the running normal battle (its own headless run of the
//                             same BattleSpec) and settles now; result recorded as usual
//   POST /__lab/rearrange   → body {round?} → rebuild to that round's pre-arrange state
//   POST /__lab/shutdown    → close the server
//
// Data: one JSONL per match under --out (default tools/ai/rl/out/layout-lab/), named lab-<seed>-<startedAt>.jsonl:
//   {"kind":"handover","round":R,"digest":...}                      the state handed to the player (after the bot shopped)
//   {"kind":"ready","attempt":N,"round":R,"layout":{board,...}}      the player pressed Ready — the layout label
//   {"kind":"result","attempt":N,"round":R,"result":{leaks,...}}     the battle label
//   {"kind":"decision","attempt":N,"accepted":true|false,"by":...}   Accept (true) / Rearrange or un-ready (false)
//   {"kind":"attempt", ...}                                         the final record of the attempt
//   {"kind":"rearrange","round":R,"ok":true,"digestOk":true,"ms":..} the rebuild events

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProcessEntry } from '../../../server/http/boot.js';
import { startServer } from '../../../server/index.js';
import { sendJson, readBody, callMatch as callMatchOn, mountAiApi } from './lab/control.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
export const TARGET_VERSION = 'act3autochess@V3_1_1';
const MATCH_MODULE = path.join(HERE, 'layout-lab-match.mjs');
const QUEUE_MATCH_MODULE = path.join(HERE, 'layout-lab-queue-match.mjs');
const AI_QUEUE_MATCH_MODULE = path.join(HERE, 'layout-lab-ai-queue-match.mjs');
const AI_QUEUE_DEFAULT = path.join(HERE, 'layout-worst-queue-ai.json');

function parseArgs(argv) {
  const o = { port: 3000, host: '127.0.0.1', seeds: '1011,1012,1018,1025,1035,1036,1037,1080', arm: 'chess', band: 'band_bonus',
    out: null, quiet: false, help: false, queue: null, aiQueue: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--port') o.port = Number(argv[++i]);
    else if (a.startsWith('--port=')) o.port = Number(a.slice(7));
    else if (a === '--host') o.host = String(argv[++i]);
    else if (a === '--seeds') o.seeds = String(argv[++i]);
    else if (a === '--arm') o.arm = String(argv[++i]);
    else if (a === '--band') o.band = String(argv[++i]);
    else if (a === '--out') o.out = String(argv[++i]);
    else if (a === '--queue') o.queue = String(argv[++i]);
    else if (a.startsWith('--queue=')) o.queue = a.slice(8);
    // AI-worst queue (the default queue): --ai-queue [file] (no value = layout-worst-queue-ai.json)
    else if (a === '--ai-queue' || a === '--bot-queue') o.aiQueue = (argv[i + 1] && !argv[i + 1].startsWith('--')) ? String(argv[++i]) : true;
    else if (a.startsWith('--ai-queue=')) o.aiQueue = a.slice(11);
    else if (a === '--status' || a === '--status-url') { /* ignored */ }
    else if (a === '--quiet') o.quiet = true;
  }
  return o;
}

/** @param {{port?:number,host?:string,seeds?:string,arm?:string,band?:string,out?:string,quiet?:boolean,force?:boolean,queue?:string}} [opts] */
export async function startLayoutLab(opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? (Number(process.env.PORT) || 3000);
  // 「最漏局面队列」 mode: --queue <file> → layout-lab-queue-match.mjs (recorded human games replayed to the queued
  // round's pre-ready state; human's board preset; Accept = next queue entry). Without --queue: the bot-economy lab.
  let queue = null;
  // queue file: --ai-queue [file] (AI-worst queue, default layout-worst-queue-ai.json) or --queue <file> (either kind:
  // a file whose `source` is 'ai' / entries carry `aiLeaks` goes to the AI-queue host, anything else is the recorded
  // human-game queue host). Without any queue flag: the bot-economy lab (layout-lab-match.mjs).
  const queueArg = opts.aiQueue ? (opts.aiQueue === true ? AI_QUEUE_DEFAULT : path.resolve(ROOT, String(opts.aiQueue))) : (opts.queue ? path.resolve(ROOT, String(opts.queue)) : null);
  if (queueArg) {
    const qp = queueArg;
    const q = JSON.parse(fs.readFileSync(qp, 'utf8'));
    const entries = Array.isArray(q.entries) ? q.entries.filter((e) => e && Number.isFinite(Number(e.seed)) && Number.isFinite(Number(e.round))) : [];
    if (!entries.length) throw new Error(`layout-lab: queue ${qp} has no usable entries`);
    const isAi = q.source === 'ai' || q.schema === 'sp-layout-worst-queue-ai/1' || entries.some((e) => e.aiLeaks !== undefined || e.source === 'ai');
    if (!isAi) {
      for (const e of entries) if (!fs.existsSync(path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'browser-recorder', `seed-${Number(e.seed)}`))) throw new Error(`layout-lab: queue entry ${e.id ?? e.seed + ':' + e.round} needs the recording of seed ${e.seed}`);
    }
    process.env.SP_LAB_QUEUE = qp;
    queue = { file: qp, rel: path.relative(ROOT, qp).replace(/\\/g, '/'), schema: q.schema ?? null, ranking: q.ranking ?? null, total: entries.length, ai: isAi,
      arm: q.arm ?? (isAi ? 'chess' : null), focus: q.focus ?? null, strategy: q.strategy ?? null, policy: q.policy ?? null,
      seedsRun: q.seedsRun ?? null, roundsTotal: q.roundsTotal ?? null,
      entries: isAi
        ? entries.map((e) => ({ id: e.id ?? null, rank: e.rank ?? null, seed: Number(e.seed), round: Number(e.round), aiLeaks: e.aiLeaks ?? null, arm: e.arm ?? q.arm ?? null, focus: e.focus !== undefined ? e.focus : (q.focus ?? null) }))
        : entries.map((e) => ({ id: e.id ?? null, rank: e.rank ?? null, seed: Number(e.seed), round: Number(e.round), leaks: e.leaks ?? null })) };
  } else {
    delete process.env.SP_LAB_QUEUE;
  }
  const seedList = String(opts.seeds ?? '1011,1012,1018,1025,1035,1036,1037,1080').split(',').map((s) => Math.trunc(Number(s)) >>> 0).filter((n) => n > 0);
  const seeds = queue ? [...new Set(queue.entries.map((e) => e.seed))] : seedList;
  if (!seeds.length) throw new Error('layout-lab: --seeds needs at least one seed');
  const arm = String(opts.arm ?? 'chess');
  if (!['all', 'chess', 'same-kind', 'off'].includes(arm)) throw new Error(`layout-lab: --arm must be all|chess|same-kind|off (got ${arm})`);
  const outDir = path.resolve(opts.out ?? path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'layout-lab'));
  fs.mkdirSync(outDir, { recursive: true });
  process.env.SP_LAB_OUT = outDir;
  process.env.SP_LAB_ARM = arm;
  process.env.SP_LAB_BAND = String(opts.band ?? 'band_bonus');
  // test rooms: lobby.testEnabled (server/testMode.js: `1` is accepted for loopback / private listeners only)
  process.env.SP_TEST_MODE = opts.force === true ? 'force' : '1';
  delete process.env.SP_VERSIONS;
  delete process.env.SP_VERSION_DEFAULT;
  let seedIdx = 0;
  const srv = await startServer({
    port, host, quiet: opts.quiet === true,
    seedFn: () => { const s = seeds[seedIdx % seeds.length]; seedIdx++; return s; },
    versions: { enabled: [TARGET_VERSION], default: TARGET_VERSION },
    // Queue modes: loading an AI-worst entry replays the whole AI match synchronously inside the match-host worker
    // (a01 ≈ 4–8 s, slower on a loaded machine). The host's default watchdog (10 s without a worker heartbeat) would
    // kill that worker mid-replay (worker heartbeats are setInterval timers: blocked during the sync loop) → the room
    // ends with the queue stuck at the old entry. Give the lab server's hosts a generous watchdog so the replay finishes
    // (tools-side server option only; the watchdogs of a normal server are untouched).
    matchHost: { matchModule: queue ? (queue.ai ? AI_QUEUE_MATCH_MODULE : QUEUE_MATCH_MODULE) : MATCH_MODULE, ...(queue ? { watchdogMs: 120000 } : {}) },
  });
  const testEnabled = srv.lobby?.testEnabled === true;

  const liveRoom = () => {
    try { for (const room of srv.lobby.rooms.values()) if (room && !room.disposed && room.match && !room.match.ended) return room; } catch { /* ignore */ }
    try { for (const room of srv.lobby.rooms.values()) if (room && !room.disposed && room.match) return room; } catch { /* ignore */ }
    return null;
  };
  const callMatch = async (method, args) => callMatchOn(liveRoom(), method, args);
  const status = async () => {
    const room = liveRoom();
    if (!room) return { schema: 'sp-layout-lab/1', version: TARGET_VERSION, outDir, testEnabled, live: null };
    const info = await callMatch('labInfo', []);
    return { schema: 'sp-layout-lab/1', version: TARGET_VERSION, outDir, testEnabled,
      live: info && info.ok ? { ...info, roomCode: room.code, matchNo: room.matchCount ?? null, roomTest: room.test === true } : null,
      error: info && !info.ok ? info : null };
  };

  // ---- routes: /__lab/* (plain HTTP control) only; the game page and everything else is served as is ----
  const original = srv.server.listeners('request');
  srv.server.removeAllListeners('request');
  srv.server.on('request', (req, res) => {
    let pathname = '';
    try { pathname = new URL(req.url, 'http://localhost').pathname; } catch { /* ignore */ }
    if (pathname === '/__lab' || pathname.startsWith('/__lab/')) {
      (async () => {
        try {
          if (pathname === '/__lab/status' && req.method === 'GET') { sendJson(res, 200, await status()); return; }
          if (pathname === '/__lab/accept' && req.method === 'POST') {
            sendJson(res, 200, await callMatch('labAccept', []));
            return;
          }
          if (pathname === '/__lab/skip' && req.method === 'POST') {
            // 「跳过战斗」: the server finishes the running battle (its own run of the same BattleSpec) → settle
            sendJson(res, 200, await callMatch('labSkip', []));
            return;
          }
          if (pathname === '/__lab/rearrange' && req.method === 'POST') {
            let body = {};
            try { body = JSON.parse((await readBody(req)) || '{}'); } catch { sendJson(res, 400, { error: 'BAD_MSG', detail: 'invalid JSON body' }); return; }
            const round = body && Number.isFinite(Number(body.round)) ? Number(body.round) : undefined;
            sendJson(res, 200, await callMatch('labRearrange', round === undefined ? [] : [round]));
            return;
          }
          if (pathname === '/__lab/shutdown' && req.method === 'POST') {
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

  // New /__ai adapter; the legacy /__lab routes above remain unchanged for existing selftests and panels.
  const aiStatus = async () => {
    const s = await status();
    const l = s.live || null;
    return {
      schema: 'sp-ai-status/1', mode: 'layout', seed: l?.seed ?? null, sessionId: null, outDir,
      live: l ? { runId: null, seed: l.seed ?? null, round: l.round ?? null, phase: l.phase ?? null, ended: !!l.ended, lineage: null } : null,
      timeline: { checkpoints: [] },
      queue: l?.queue ?? null,
      can: { accept: !!(l && l.pending && l.pending.hasResult), rearrange: !!(l && !l.ended), skip: l?.skip ?? null },
      completed: l?.ended ? { reason: 'engine-ended' } : null,
    };
  };
  mountAiApi(srv, {
    getStatus: aiStatus,
    actions: {
      accept: () => callMatch('labAccept', []),
      rearrange: (args) => callMatch('labRearrange', args.round === undefined || args.round === null ? [] : [Number(args.round)]),
      skip: () => callMatch('labSkip', []),
    },
  });

  // URL host: brackets for IPv6 literals (`--host ::` → http://[::]:3000/?lab=1; the page/DockFrame use relative URLs)
  const urlHost = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  const baseUrl = `http://${urlHost}:${srv.port}`;
  return { srv, port: srv.port, host, url: `${baseUrl}/?lab=1`, baseUrl, testEnabled, outDir, seeds, arm, queue, status, callMatch, close: () => srv.close() };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log('用法: node tools/ai/rl/layout-lab.mjs [--port 3000] [--host 127.0.0.1] [--seeds 1011,1012,...] [--arm chess] [--ai-queue [tools/ai/rl/layout-worst-queue-ai.json | tools/ai/rl/layout-worst-queue-ai-nonlethania.json]] [--queue file] [--out dir]'); console.log('  --ai-queue（默认）: 莱塔尼亚线的 AI 最漏局面队列（layout-worst-queue-ai.json）；--ai-queue tools/ai/rl/layout-worst-queue-ai-nonlethania.json = 旧的非莱塔尼亚（legacy heuristic focus）队列；--queue file 自动识别 AI/人类录制队列'); return; }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) { console.error('--port 必须是 0..65535'); process.exitCode = 2; return; }
  let lab = null;
  try { lab = await startLayoutLab(o); }
  catch (e) { console.error('layout-lab 启动失败:', (e && e.stack) || e); process.exitCode = 1; return; }
  if (lab.queue && lab.queue.ai) {
    console.log(`布局采集台 · AI（新策略）最漏局面队列（${TARGET_VERSION} · coop1:ABYSS · ${lab.queue.total} 个）`);
    console.log(`  队列文件          : ${lab.queue.rel}`);
    const line = lab.queue.focus ? (lab.queue.focus === 'lethaniaShip' ? '莱塔尼亚线（focus lethaniaShip）' : `focus ${lab.queue.focus}`) : 'legacy heuristic focus（非莱塔尼亚线）';
    console.log(`  策略臂            : ${lab.queue.arm} · ${line} · strategy ${lab.queue.strategy || ''}`);
    console.log(`  策略              : ${lab.queue.policy || ''}`);
    console.log(`  来源              : ${lab.queue.seedsRun ?? '?'} 局 AI 对局 × 逐回合（共 ${lab.queue.roundsTotal ?? '?'} 回合）`);
    console.log(`  排序              : ${lab.queue.ranking || 'AI 每回合漏怪数 desc'}`);
    for (const e of lab.queue.entries.slice(0, 8)) console.log(`  ${String(e.id).padEnd(4)} seed ${e.seed} · R${e.round} · AI 当时漏了 ${e.aiLeaks ?? '?'} 个（${e.focus === 'lethaniaShip' ? '莱塔尼亚线 · ' : ''}${e.arm} 臂）`);
    if (lab.queue.total > 8) console.log(`  … 其余 ${lab.queue.total - 8} 个在队列里`);
  } else if (lab.queue) {
    console.log(`布局采集台 · 最漏局面队列（${TARGET_VERSION} · coop1:ABYSS · ${lab.queue.total} 个）`);
    console.log(`  队列文件          : ${lab.queue.rel}`);
    console.log(`  排序              : ${lab.queue.ranking || 'human leaks desc'}`);
    for (const e of lab.queue.entries.slice(0, 8)) console.log(`  ${String(e.id).padEnd(4)} seed ${e.seed} · R${e.round} · 人类当时漏了 ${e.leaks?.human ?? '?'} 个（legacy 当时漏 ${e.leaks?.legacy ?? '?'}）`);
    if (lab.queue.total > 8) console.log(`  … 其余 ${lab.queue.total - 8} 个在队列里`);
  } else {
    console.log(`布局采集台已启动（${TARGET_VERSION} · coop1:ABYSS · 复奏 · unit-score 购买臂 ${lab.arm}）`);
  }
  console.log(`  游戏页 (带 ?lab=1) : ${lab.url}`);
  console.log(`  测试模式          : ${lab.testEnabled ? '已开启（SP_TEST_MODE=1；大厅创建房间时「测试房间」已预勾，内置「测试」dock 会出现）' : '未开启 —— --host 需要是回环地址（127.0.0.1）；否则房间不是 test 房，内置「测试」dock 不会出现（布局 dock 仍显示）'}`);
  console.log(`  状态接口          : ${lab.baseUrl}/__lab/status`);
  console.log(`  数据目录          : ${lab.outDir}`);
  if (lab.queue && lab.queue.ai) {
    console.log('玩家步骤：打开游戏页 → 创建房间（同盟 / 终极；「测试房间」已预勾）→ 开始 → 直接就是第 1 题：AI 当时摆好的盘已预置');
    console.log('          （面板显示 AI 当时漏了 N 个 + seed/回合/臂）→ 在棋盘上改 → 准备 → 看自己漏多少 → 看结果/跳过 →');
    console.log('          点「接受 → 下一个最漏局面」或「重新摆放（同一状态）」。');
  } else if (lab.queue) {
    console.log('玩家步骤：打开游戏页 → 创建房间（同盟 / 终极；「测试房间」已预勾）→ 开始 → 直接就是第 1 题：人类当时的棋盘已预置');
    console.log('          （面板显示 seed/回合 + 人类当时漏几个 / legacy 当时漏几个）→ 在棋盘上改 → 准备 → 看结果/跳过 →');
    console.log('          点「接受 → 下一个最漏局面」或「重新摆放（同一状态）」。');
  } else {
    console.log(`  seeds             : ${lab.seeds.join(',')}（每开一局取下一个）`);
    console.log('玩家步骤：打开游戏页 → 创建房间（同盟 / 终极；「测试房间」已预勾）→ 开始 → 机器人买好后在棋盘上摆阵 → 准备 →');
    console.log('          看结果 → 游戏页里「布局」dock（和「测试」dock 同一套样式，可拖拽、Esc 收起）上点「接受」或「重新摆放」。');
  }
  process.on('SIGINT', () => { try { lab.srv.close().catch(() => {}).finally(() => process.exit(0)); } catch { process.exit(0); } });
}

if (isProcessEntry(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
