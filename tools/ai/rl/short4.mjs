#!/usr/bin/env node
// tools/ai/rl/short4.mjs — launcher for the four-round tool-room driver (short4-match.mjs).
//
// It starts the real server with the normal game page and a custom match host. The human owns buying,
// refreshing, upgrading, equipping and arranging; the driver auto-answers only INFO/BAND/DIY/SP_DRAFT
// defaults, allows skipNormalBattle during normal battles, and stops after round 4 settles (never starts R5).
// Control plane: GET /__ai/status and POST /__ai/action. This is not an official game mode and grants no rewards.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProcessEntry } from '../../../server/http/boot.js';
import { startServer } from '../../../server/index.js';
import { sendJson, callMatch as callMatchOn, mountAiApi, publicAiLab } from './lab/control.mjs';
import { loadSeedConfig, readSeedMetadata, makeSeedItems } from './lab/seeds.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
export const TARGET_VERSION = 'act3autochess@V3_1_1';
const MATCH_MODULE = path.join(HERE, 'short4-match.mjs');

function parseArgs(argv) {
  const o = { port: 3000, host: '127.0.0.1', seeds: '1011', band: 'band_bonus', out: null, quiet: false, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--port') o.port = Number(argv[++i]);
    else if (a === '--host') o.host = String(argv[++i]);
    else if (a === '--seed' || a === '--seeds') o.seeds = String(argv[++i]);
    else if (a === '--band') o.band = String(argv[++i]);
    else if (a === '--out') o.out = String(argv[++i]);
    else if (a === '--quiet') o.quiet = true;
    else throw new Error(`short4: unknown argument ${a}`);
  }
  return o;
}

function seedList(value) {
  const out = [];
  for (const raw of String(value ?? '').split(',')) {
    const n = Math.trunc(Number(raw));
    if (Number.isFinite(n) && n > 0 && n <= 0xffffffff && !out.includes(n >>> 0)) out.push(n >>> 0);
  }
  return out;
}

/** @param {{port?:number,host?:string,seeds?:string|number[],seed?:number,band?:string,out?:string,quiet?:boolean}} [opts] */
export async function startShort4(opts = {}) {
  const host = opts.host ?? '127.0.0.1';
  const port = opts.port ?? (Number(process.env.PORT) || 3000);
  const seeds = seedList(opts.seeds ?? opts.seed ?? '1011');
  if (!seeds.length) throw new Error('short4: --seeds needs at least one positive 32-bit seed');
  const outDir = path.resolve(opts.out ?? path.join(ROOT, 'tools', 'ai', 'rl', 'out', 'short4'));
  fs.mkdirSync(outDir, { recursive: true });
  const sessionId = `s-${Date.now().toString(36)}-${process.pid}`;
  process.env.SP_SHORT4_OUT = outDir;
  process.env.SP_SHORT4_BAND = String(opts.band ?? 'band_bonus');
  process.env.SP_SHORT4_SESSION = sessionId;
  delete process.env.SP_VERSIONS;
  delete process.env.SP_VERSION_DEFAULT;

  let nextSeed = seeds[0];
  let lastSeed = seeds[0];
  const seedCfg = loadSeedConfig();
  const seedMeta = readSeedMetadata();
  const seedItems = () => makeSeedItems({
    order: seedCfg.order, played: seedCfg.played, meta: seedMeta, extraSeeds: [...seeds, lastSeed, nextSeed],
  });
  const srv = await startServer({
    port, host, quiet: opts.quiet === true,
    seedFn: () => { lastSeed = nextSeed; return lastSeed; },
    versions: { enabled: [TARGET_VERSION], default: TARGET_VERSION },
    matchHost: { matchModule: MATCH_MODULE },
  });

  const liveRoom = () => {
    try { for (const room of srv.lobby.rooms.values()) if (room && !room.disposed && room.match && !room.match.ended) return room; } catch { /* ignore */ }
    return null;
  };
  const roomOfHuman = () => {
    let fallback = null;
    try {
      for (const room of srv.lobby.rooms.values()) {
        if (!room || room.disposed || !room.hostId) continue;
        const seat = typeof room.seatOf === 'function' ? room.seatOf(room.hostId) : null;
        if (!seat || seat.isBot) continue;
        if (room.match && !room.match.ended) return room;
        if (!fallback) fallback = room;
      }
    } catch { /* ignore */ }
    return fallback;
  };
  const callMatch = async (method, args) => callMatchOn(liveRoom(), method, args);
  const sleep = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

  const status = async () => {
    const room = liveRoom();
    if (!room) {
      return {
        schema: 'sp-ai-status/1', mode: 'short4', seed: nextSeed, sessionId, outDir, live: null,
        seeds: seedItems(), seedLine: seedCfg.line,
        timeline: { checkpoints: [] }, can: { skip: null, restart: true, seed: true }, completed: null,
      };
    }
    const info = await callMatch('aiInfo', []);
    if (!info || info.ok !== true) {
      return {
        schema: 'sp-ai-status/1', mode: 'short4', seed: lastSeed, sessionId, outDir, live: null,
        seeds: seedItems(), seedLine: seedCfg.line,
        timeline: { checkpoints: [] }, can: { skip: null, restart: true, seed: true }, completed: null, error: info,
      };
    }
    return {
      schema: 'sp-ai-status/1', mode: 'short4', seed: info.seed, sessionId, outDir,
      seeds: seedItems(), seedLine: seedCfg.line,
      live: {
        runId: info.runId, seed: info.seed, round: info.round, phase: info.phase, ended: info.ended,
        ready: info.ready, funds: info.funds, level: info.level, upgradePrice: info.upgradePrice, owned: info.owned,
        lineage: null,
      },
      timeline: { checkpoints: [] },
      can: { skip: info.skip, restart: true, seed: true },
      completed: info.completed, lastResult: info.lastResult, outFile: info.outFile, errors: info.errors,
    };
  };

  async function startNewMatch({ seed = null } = {}) {
    const room = roomOfHuman();
    if (!room) return { error: 'NO_ROOM', detail: '请先在游戏页创建房间（同盟 → 终极，一个真人座位）并开始，然后再重开。' };
    const target = seed != null ? seedList(seed)[0] : (lastSeed ?? seeds[0]);
    if (!Number.isInteger(target) || target <= 0) return { error: 'BAD_TARGET', detail: 'seed must be a positive 32-bit integer' };
    if (room.match && !room.match.ended) {
      const m = room.match;
      try {
        if (m.hosted === true && typeof m._request === 'function') await Promise.race([m._request('aiAbandon', ['restart']).catch(() => null), sleep(6000)]);
        else if (typeof m.aiAbandon === 'function') m.aiAbandon('restart');
      } catch { /* below waits for the old match to clear */ }
      const t0 = Date.now();
      while (room.match && room.match === m && Date.now() - t0 < 6000) await sleep(30);
      if (room.match) return { error: 'WRONG_PHASE', detail: 'old match did not end in time; try again or refresh the game tab' };
      await sleep(40);
    }
    const session = srv.registry.byId(room.hostId);
    if (!session) return { error: 'NO_SESSION', detail: 'host session not found（游戏标签页是否已关闭/断线？）' };
    nextSeed = target;
    let res;
    try { res = srv.lobby.start(session); }
    catch (e) { return { error: 'INTERNAL', detail: String((e && e.message) || e) }; }
    if (res && res.error) return res;
    let info = null;
    for (let i = 0; i < 240; i++) {
      await sleep(25);
      const r = liveRoom();
      if (!r) continue;
      const x = await callMatch('aiInfo', []);
      if (x && x.ok) { info = { ...x, roomCode: r.code, version: r.version || null, matchNo: r.matchCount ?? null }; break; }
    }
    return {
      ok: true, seed: info?.seed ?? target, runId: info?.runId ?? null, round: info?.round ?? null,
      phase: info?.phase ?? null, roomCode: room.code, completed: info?.completed ?? null,
    };
  }

  const aiStatus = status;
  mountAiApi(srv, {
    getStatus: aiStatus,
    actions: {
      skip: () => callMatch('aiSkip', []),
      restart: (args) => startNewMatch({ seed: args?.seed ?? null }),
      seed: (args) => startNewMatch({ seed: args?.seed ?? null }),
      shutdown: () => { setTimeout(() => { srv.close().catch(() => {}).finally(() => process.exit(0)); }, 50); return { ok: true }; },
    },
  });
  srv.short4 = {
    version: TARGET_VERSION, outDir, sessionId, seeds, status, callMatch, close: () => srv.close(),
    public: () => ({ aiLab: publicAiLab('short4', ['skip', 'restart', 'seed']) }),
  };
  return { srv, port: srv.port, host, url: `http://${host}:${srv.port}/`, outDir, sessionId, seeds, status, callMatch, close: () => srv.close() };
}

async function main() {
  const o = parseArgs(process.argv.slice(2));
  if (o.help) { console.log('用法: node tools/ai/rl/short4.mjs [--port 3000] [--host 127.0.0.1] [--seed 1011] [--band band_bonus] [--out dir]'); return; }
  if (!Number.isInteger(o.port) || o.port < 0 || o.port > 65535) { console.error('--port 必须是 0..65535'); process.exitCode = 2; return; }
  let lab = null;
  try { lab = await startShort4(o); }
  catch (e) { console.error('short4 启动失败:', (e && e.stack) || e); process.exitCode = 1; return; }
  console.log(`short4 已启动（${TARGET_VERSION} · 真人控制经济/升级/布阵 · 第 4 回合结算后停止）`);
  console.log(`  游戏页            : ${lab.url}`);
  console.log(`  状态接口          : ${lab.url}__ai/status`);
  console.log(`  输出              : ${lab.outDir}（runs/run-NNN.jsonl + manifest）`);
  console.log('玩法：正常建房（同盟/终极，一个真人座位）→ 开始 → 自己买/刷新/升级/摆阵 → 准备 → 可点「跳过战斗」→ 第 4 回合结算后完成。');
  process.on('SIGINT', () => { try { lab.srv.close().catch(() => {}).finally(() => process.exit(0)); } catch { process.exit(0); } });
}

if (isProcessEntry(import.meta.url)) {
  main().catch((e) => { console.error(e); process.exitCode = 1; });
}
