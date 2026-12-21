#!/usr/bin/env node
// tools/ai/rl/human-recorder.mjs — H0：人类示范录制器（原型）
//
// 设计：回退 = 重放。引擎是确定性的（server/sim 的随机数全部来自 seed 派生流，Match 只读 scheduler 的虚拟时钟），
// 所以「回到某个决策点」不需要快照：用同一个 seed 新建 Match、把已经确认的意图前缀按顺序重做一遍即可。
// 本文件只使用 tools/ai/rl/ 下已有的 act.mjs（合法意图枚举）与仓库公开的 Match/scheduler，不改 server/**。
//
// 一个「录制步」（row）= 一个决策状态下的一次选择：
//   state      该座位 ps.privateView() 的原始 JSON（与 teacher JSONL 的 state 同源）
//   candidates 当时 enumerateIntents 给出的全部合法意图（序列化为 {type,args}；band 是 {type:'band',args:{id}}）
//   chosen     candidates 的下标；intent 是被选中的 {type,args}
//   discarded  true = 该步属于被回退放弃的分支；最终保留的示范是 discarded === false 的行
//
// 回退到路径上的第 k 步：重建 Match、重放 chosens[0..k-1]、校验 digest 与候选集合，然后把第 k 步之后的行标为
// discarded（仍写进 JSONL，带 discarded:true），再从 k 继续。被放弃的行不会删除。
//
// 目标配置（2026-12 的交接）：官方版本 act3autochess@V3_1_1（第三期下半 = LOBBY_DEFAULT_VERSION）、模式 coop1:ABYSS
// （mode_multi_abyss）、玩家固定策略「复奏」= band_bonus（totalHp 18）。数据用 getVersionData(version) 读、setData 换成
// 进程单例、installOfficialBounds 之后才 dynamic import Match 模块（与 server/match/host/entry.js 的版本 match host 同序）；
// 默认版本即 LOBBY_DEFAULT_VERSION，不再用旧基线 act2autochess（DEFAULT_VERSION 只作为"无版本记录"的兜底）。
// Match 构造时传 version=act3autochess@V3_1_1（非默认版本 → m.version 是该 id），模式由 officialModeId 选 mode_multi_abyss。
//
// 用法（真人通过终端操作；不需要浏览器）：
//   node tools/ai/rl/human-recorder.mjs --version act3autochess@V3_1_1 --seed 1001 \
//     --out tools/ai/rl/out/human/act3autochess-V3_1_1-coop1-ABYSS-s1001.jsonl
// 开局（BAND_DRAFT）时用「ls band」找到「复奏」(band_bonus) 的候选编号，再 pick 它；之后每回合照常玩。
//   > ls buy             按类型列候选
//   > pick 12            选 #12（候选编号来自 ls/show）
//   > undo               回到上一步（= back <当前步数-1>）
//   > back 37            回到第 37 步重选（重建 + 重放意图前缀）
//   > goto <rowId>       跳到任一行记录前的状态（含已放弃分支）
//   > quit / save        写出 JSONL 与 manifest
//
// 自测/全流程验证见 ./human-recorder.selftest.mjs。
//
// 限制（详见 NOTES-human-recorder.md）：
//   * 原型是 headless 终端，不是浏览器 UI；浏览器里打一局并能回退需要改 server（lobby/Match 的接线），不在本原型内。
//   * 真人座位以 isBot:true 的「外部策略座位」登记（与 env.mjs 相同）：所有规则相同，但 soloUntimed/loneHuman 的
//     计时判定按 bot 座位算；本原型用 VirtualScheduler，人类思考时不推进虚拟时钟，所以没有限时。
//   * band/card/prep 三类决策有候选；插件 offer 窗口（原版没有）不在原型内。
//   * 意图走 Match._handle（act.mjs 的 apply 同一条路由；不经过 platform.handle 的 isBot 检查与 flush）。

import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DEFAULT_VERSION, LOBBY_DEFAULT_VERSION, officialModeId, versionById } from '../../../shared/versions.js';
import { getData, getVersionData, setData } from '../../../server/data.js';
import { installOfficialBounds, officialBoundsOf } from '../../../shared/plugins/officialBounds.js';

const RNG_STREAMS = Object.freeze(['rngSetup', 'rngShop', 'rngWaves', 'rngDraft', 'rngBots', 'rngMeta']);
export { DEFAULT_VERSION, LOBBY_DEFAULT_VERSION };
const noopLog = { info() {}, warn() {}, error() {}, debug() {} };
const clampBetween = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// ---- 小工具 ---------------------------------------------------------------------------------------------------------

export function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const cloneJson = (value) => JSON.parse(JSON.stringify(value));
const elapsed = (t0) => performance.now() - t0;

/** 先写临时文件再改名；改名失败（Windows 偶尔的 EPERM/EINVAL）就退回直接覆盖写。 */
function atomicWriteFile(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, text);
    try { fs.rmSync(tmp, { force: true }); } catch { /* 临时文件删不掉不影响成品 */ }
  }
}

/** `coop1:ABYSS` / `solo:HARD`（tools/botbench.mjs 的拼写）→ Match 选项。与 env.mjs 的 parseMode 相同。 */
export function parseMode(mode = 'coop1:ABYSS') {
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

// ---- 版本（官方版本的数据是进程级单例：setData 之后才能 import Match 模块） ----------------------------------------
//
// 与 server/match/host/entry.js / test/helpers/versionReplay.mjs 相同的顺序：
//   1. getVersionData(id) 读该版本的数据；2. setData(data) 换掉进程单例；3. installOfficialBounds(officialBoundsOf(data))；
//   4. 之后才 dynamic import Match / scheduler / act（它们内部经 getData() 读单例）。
// 默认版本 = LOBBY_DEFAULT_VERSION（act3autochess@V3_1_1，第三期下半）。一个进程只准备一个版本。

/** @type {{version: string, data: any, Match: Function, VirtualScheduler: Function, enumerateIntents: Function} | null} */
let ENGINE = null;

/** 当前已准备的版本 id（未准备 = null）。 */
export function preparedVersion() { return ENGINE ? ENGINE.version : null; }

/**
 * 切换/准备官方版本数据并加载引擎模块。异步：调用方必须 await 之后再 new RecorderMatch / HumanRecorder。
 * @param {string} [version] shared/versions.js 的版本 id，默认大厅默认版本 act3autochess@V3_1_1
 */
export async function prepareVersion(version = LOBBY_DEFAULT_VERSION, { log = noopLog } = {}) {
  if (!versionById(version)) throw new RangeError(`unknown version ${JSON.stringify(version)}`);
  if (ENGINE && ENGINE.version === version) return ENGINE;
  const data = version === DEFAULT_VERSION ? getData({ log }) : getVersionData(version, { log });
  setData(data);
  installOfficialBounds(officialBoundsOf(data));
  const [matchMod, schedMod, actMod] = await Promise.all([
    import('../../../server/match/Match.js'),
    import('../../../server/match/scheduler.js'),
    import('./act.mjs'),
  ]);
  ENGINE = { version, data, Match: matchMod.Match, VirtualScheduler: schedMod.VirtualScheduler, enumerateIntents: actMod.enumerateIntents };
  return ENGINE;
}

function engineOrThrow() {
  if (!ENGINE) throw new Error('human-recorder: await prepareVersion(version) before creating a match / recorder');
  return ENGINE;
}

/** 候选比对的规范形式：type 相同 + args 的稳定 JSON 相同。 */
export function intentKey(intent) {
  return `${intent.type}|${stableStringify(intent.args ?? {})}`;
}

export function findIntentIndex(candidates, intent) {
  const key = intentKey(intent);
  for (let i = 0; i < candidates.length; i++) if (intentKey(candidates[i]) === key) return i;
  return -1;
}

/** 序列化候选：只保留 {type,args}（函数进不了 JSON）。 */
const serializeCandidates = (candidates) => candidates.map((c) => ({ type: c.type, args: cloneJson(c.args ?? {}) }));

// ---- 一个种子对局（真实 Match + VirtualScheduler + 会停下来的外部策略座位） ---------------------------------------------

/**
 * 一个可暂停的真实 Match。actor 座位是 bot 座位（`ai_<seat>`），它的 strategy.decide 永远返回 true：引擎把相位留在原地、
 * 把决定交给驱动的调用者（与 tools/ai/rl/env.mjs 完全相同的机制）。驱动的 step 直接调用 Match._handle（act.mjs 的
 * apply 也走这里）。
 */
export class RecorderMatch {
  /**
   * @param {{seed?: number, mode?: string, seat?: number, rehearsal?: number, maxCallbacks?: number, log?: any}} [options]
   */
  constructor({ seed = 1, mode = 'coop1:ABYSS', seat = 0, rehearsal = 0, maxCallbacks = 1e6, log = noopLog } = {}) {
    const engine = engineOrThrow();
    this.options = { seed, mode, seat, rehearsal, maxCallbacks, log };
    this.version = engine.version;
    this.seedRequested = Number(seed) >>> 0;
    this.seat = seat;
    this.parsed = parseMode(mode);
    if (!Number.isInteger(seat) || seat < 0 || seat >= this.parsed.players) {
      throw new RangeError(`seat ${seat} outside 0..${this.parsed.players - 1} (${mode})`);
    }
    this.rehearsal = Number.isInteger(rehearsal) && rehearsal >= 0 ? rehearsal : 0;
    this.maxCallbacks = maxCallbacks;
    this.data = engine.data;
    this.log = log;
    this.sched = null;
    this.m = null;
    this.ps = null;
    this.summary = null;
    this.stalled = false;
    /** @type {any[]} 引擎调用 decide 但还没成为「当前决策」的（正常情况下不会排队） */
    this._queue = [];
    /** @type {any} 当前打开的决策（{kind, round, phase, seat, rev, valid, complete, fallback}） */
    this._pending = null;
    this._rev = 0;

    const gameData = this.data;
    const modeId = officialModeId(gameData.config, this.parsed.matchMode, this.parsed.difficulty);
    if (!modeId) throw new RangeError(`${mode}: no ${this.parsed.matchMode} mode ${this.parsed.difficulty} in ${this.version}`);
    this.modeId = modeId;
    this.sched = new engine.VirtualScheduler();
    const seats = [];
    for (let i = 0; i < this.parsed.players; i++) {
      seats.push({ seat: i, playerId: `ai_${i}`, name: `AI-${i + 1}`, isBot: true, connected: true });
    }
    const self = this;
    /** 外部策略：不自己行动，只把引擎的决定登记下来并返回 true（引擎离开相位、回到调度器）。 */
    const actorStrategy = {
      id: 'human-recorder',
      decide(match, player, decision) {
        self._queue.push({
          ...decision,
          kind: String(decision?.kind || 'other'),
          round: match.round,
          phase: match.phase,
          seat: player.seat,
          offeredAt: Date.now(),
          rev: ++self._rev,
        });
        return true;
      },
    };
    this.m = new engine.Match({
      roomCode: 'HUMREC',
      mode: this.parsed.matchMode,
      difficulty: gameData.config.modes[modeId].difficulty,
      modeId,
      seats,
      seed,
      data: gameData,
      // 非默认官方版本：Match.version = 该 id（大厅把非默认版本的房间交给该版本的 match host）
      ...(engine.version !== DEFAULT_VERSION ? { version: engine.version } : {}),
      log,
      scheduler: this.sched,
      clientCombat: true,
      verify: 'off',
      botRehearsal: this.rehearsal,
      botStrategy: 'legacy',
      botStrategySeats: { [seat]: actorStrategy },
      send: () => true,
      broadcast: () => {},
      onEnd: (summary) => { self.summary = summary; },
    });
    this.ps = this.m.players.get(`ai_${seat}`);
    if (!this.ps) throw new Error(`RecorderMatch: actor seat ai_${seat} was not created`);
  }

  /** 当前决策点（不含函数），或 null。 */
  get decision() {
    const d = this._pending;
    return d ? { kind: d.kind, round: d.round, phase: d.phase, seat: d.seat, rev: d.rev } : null;
  }

  get done() { return this.summary != null; }

  _syncPending() {
    if (!this._pending && this._queue.length) this._pending = this._queue.shift();
  }

  /** 起局并推进到第一个决策点（或结束）。 */
  start() {
    this.m.start();
    this.advance();
    return this;
  }

  /** 跑调度器，直到引擎向外部策略要决定、或对局结束、或调度器空了（stalled）。 */
  advance() {
    let callbacks = 0;
    for (let guard = 0; guard < this.maxCallbacks; guard++) {
      while (!this._pending && !this._queue.length && !this.summary) {
        if (!this.sched.runNext()) break;
        callbacks++;
      }
      this._syncPending();
      if (this._pending && typeof this._pending.valid === 'function' && !this._pending.valid()) {
        this._pending = null;
        continue;
      }
      break;
    }
    if (!this._pending && !this.summary && !this._queue.length && !this.sched.pending()) this.stalled = true;
    return callbacks;
  }

  /** 当前决策还没结束时，只执行「虚拟时间已经到期」的零延迟回调（不推进虚拟时钟）。 */
  pumpDue() {
    let callbacks = 0;
    while (!this.summary && callbacks < this.maxCallbacks) {
      if (this._queue.length) break;
      const at = this.sched.nextAt();
      if (at == null || at > this.sched.now()) break;
      this.sched.runNext();
      callbacks++;
    }
    this._syncPending();
    return callbacks;
  }

  /**
   * 当前决策点的全部合法意图（带可调用的 apply）。prep/card 用 act.mjs 的枚举器；band 用 gd.bandIds() 排除队友已选。
   * @returns {Array<{type: string, args: object, apply: (m: any, ps: any) => any}>}
   */
  candidates() {
    const d = this._pending;
    if (!d) return [];
    if (d.kind === 'band') {
      return this.m.gd.bandIds()
        .filter((id) => !this.m.bandTaken(id, this.ps.playerId))
        .map((id) => ({
          type: 'band',
          args: { id },
          // 与 env.mjs 的 band 候选同样的引擎入口（g.band → Match._handle → pickBand）
          apply: (match, ps) => match._handle(ps, { t: 'g.band', bandId: id }),
        }));
    }
    if (d.kind === 'prep' || d.kind === 'card') {
      // prep: PREP 的 12 类；card: SP_DRAFT 的 choice（act.mjs 已按相位分派）
      return engineOrThrow().enumerateIntents(this.m, this.ps);
    }
    // offer（插件交互窗）不在原型内：act.mjs 不枚举它，返回空列表让上层停下来
    return [];
  }

  /**
   * 应用一个候选意图并推进。被引擎拒绝（{error}）时不改变状态，返回 {ok:false}。成功时：决策 complete() 就清掉 current
   * 并 advance 到下一个决策；否则保持同一个决策打开（同一回合内的连续微动作，如 buy → move → ready）。
   * @param {{type: string, args: object, apply: Function}} candidate
   */
  choose(candidate) {
    const decision = this._pending;
    if (!decision) return { ok: false, error: 'NO_DECISION' };
    let res;
    try {
      res = candidate.apply(this.m, this.ps);
    } catch (error) {
      return { ok: false, error: 'THROW', detail: String((error && error.stack) || error) };
    }
    if (res && typeof res === 'object' && res.error) return { ok: false, error: res.error, detail: res.detail };
    let complete = true;
    try { complete = typeof decision.complete === 'function' ? !!decision.complete() : true; } catch { complete = false; }
    let valid = true;
    try { valid = typeof decision.valid === 'function' ? !!decision.valid() : true; } catch { valid = false; }
    if (complete || !valid) {
      this._pending = null;
      this.advance();
    } else {
      this.pumpDue();
      if (this._pending && typeof this._pending.valid === 'function' && !this._pending.valid()) {
        this._pending = null;
        this.advance();
      } else if (!this._pending) {
        this.advance();
      }
    }
    return { ok: true, result: res ?? null };
  }

  /**
   * 当前局面的状态 + digest（digest 同时覆盖座位视图、六条 RNG 流、共享池/装备债务、uid 序号、deadline、团队 HP 与 boss 池）。
   * 同一 seed + 同一意图前缀 ⇒ digest 相同（selftest 逐点验证）。
   */
  snapshotState() {
    const m = this.m;
    const ps = this.ps;
    const view = ps.privateView();
    const rng = {};
    for (const k of RNG_STREAMS) rng[k] = typeof m[k]?.state === 'function' ? m[k].state() : null;
    const itemDebt = [...m.itemPool.debt.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    const extra = {
      round: m.round,
      phase: m.phase,
      uidSeq: m.uidSeq,
      deadline: m.deadline,
      rng,
      pool: m.pool.snapshot(),
      itemDebt,
      teamLp: m.teamLp ?? null,
      bossPool: m.bossPool ? { hp: m.bossPool.hp, maxHp: m.bossPool.maxHp } : null,
    };
    return {
      view,
      rng,
      digest: sha256(stableStringify({ view, ...extra })),
      context: {
        round: extra.round, phase: extra.phase, uidSeq: extra.uidSeq, deadline: extra.deadline,
        teamLp: extra.teamLp, bossPool: extra.bossPool,
      },
    };
  }

  dispose() {
    try { this.m.dispose(); } catch { /* idempotent */ }
    try { this.sched.dispose(); } catch { /* idempotent */ }
  }
}

/**
 * 新建一局并重放给定意图前缀。返回停在第 prefix.length 步（即下一个选择之前）的 RecorderMatch 与分阶段耗时。
 * 任一意图在新局里找不到或不被接受就抛错（前缀非法）。
 * @param {object} options RecorderMatch 的选项
 * @param {Array<{type: string, args: object}>} intents
 */
export function replayPrefix(options, intents) {
  const t0 = performance.now();
  const live = new RecorderMatch(options);
  const constructMs = elapsed(t0);
  const t1 = performance.now();
  live.start();
  const startMs = elapsed(t1);
  const t2 = performance.now();
  const perStep = [];
  for (let i = 0; i < intents.length; i++) {
    const s0 = performance.now();
    const candidates = live.candidates();
    const idx = findIntentIndex(candidates, intents[i]);
    if (idx < 0) {
      live.dispose();
      throw new Error(`replay: intent ${i} (${intents[i].type} ${JSON.stringify(intents[i].args)}) is not legal at ${live.m.phase} R${live.m.round}`);
    }
    const res = live.choose(candidates[idx]);
    if (!res.ok) {
      live.dispose();
      throw new Error(`replay: intent ${i} (${intents[i].type}) was rejected: ${res.error}${res.detail ? ` (${res.detail})` : ''}`);
    }
    perStep.push(elapsed(s0));
  }
  const replayMs = elapsed(t2);
  return { live, timings: { constructMs, startMs, replayMs, totalMs: elapsed(t0), perStep } };
}

// ---- 录制器：行、manifest、JSONL、回退 ----------------------------------------------------------------

/**
 * 录制器：维护当前 live 局、当前路径上的行（rows 里还有被放弃的行，带 discarded:true）。
 * 写入：
 *   <out>.journal.jsonl  追加日志（session / row / reject / rollback），崩溃安全
 *   <out>.jsonl          最终行（每次 choose / rollback / 结束时物化；一行一个 row，含 discarded）
 *   <out>.manifest.json  会话摘要（config、计数、outcome、每次回退的耗时/校验）
 */
export class HumanRecorder {
  /**
   * @param {{seed?: number, mode?: string, seat?: number, rehearsal?: number, out: string, force?: boolean, version?: string}} options
   */
  constructor(options = {}) {
    if (!options.out) throw new TypeError('HumanRecorder: out (a .jsonl path) is required');
    this.opts = {
      seed: 1, mode: 'coop1:ABYSS', seat: 0, rehearsal: 0, force: false, version: LOBBY_DEFAULT_VERSION,
      ...options,
    };
    if (preparedVersion() !== this.opts.version) {
      throw new Error(`HumanRecorder: engine version is ${preparedVersion()}, expected ${this.opts.version}; await prepareVersion(${JSON.stringify(this.opts.version)}) first`);
    }
    this.out = path.resolve(String(this.opts.out));
    if (!/\.jsonl$/i.test(this.out)) this.out += '.jsonl';
    this.base = this.out.replace(/\.jsonl$/i, '');
    this.journalPath = `${this.base}.journal.jsonl`;
    this.manifestPath = `${this.base}.manifest.json`;
    for (const p of [this.out, this.journalPath, this.manifestPath]) {
      if (fs.existsSync(p) && !this.opts.force) throw new Error(`refusing to overwrite ${p} (use --force or another --out)`);
    }
    fs.mkdirSync(path.dirname(this.out), { recursive: true });
    if (this.opts.force) for (const p of [this.out, this.journalPath, this.manifestPath]) fs.rmSync(p, { force: true });

    this.live = new RecorderMatch({
      seed: this.opts.seed, mode: this.opts.mode, seat: this.opts.seat, rehearsal: this.opts.rehearsal,
    });
    /** @type {any[]} 所有行（按创建顺序；含 abandoned） */
    this.rows = [];
    /** @type {any[]} 当前保留路径上的行（= rows.filter(r => !r.discarded)） */
    this.path = [];
    /** @type {any[]} 每次回退的统计 */
    this.replays = [];
    this.branch = 0;
    this._rowSeq = 0;
    this._staged = null;
    this._stateAt = Date.now();
    this.createdAt = Date.now();
    this.updatedAt = this.createdAt;
    this.sessionId = `hr-${this.live.m.seed}-${this.createdAt.toString(36)}`;
    this._appendJournal({
      ev: 'session', at: this.createdAt, sessionId: this.sessionId, schema: 'sp-human/1',
      tool: 'tools/ai/rl/human-recorder.mjs', version: this.opts.version, seed: this.live.m.seed, seedRequested: this.opts.seed,
      mode: this.opts.mode, modeId: this.live.modeId, seat: this.live.seat, players: this.live.parsed.players,
      rehearsal: this.live.rehearsal,
    });
  }

  _appendJournal(event) {
    fs.appendFileSync(this.journalPath, `${JSON.stringify(event)}\n`);
  }

  get decision() { return this.live.decision; }
  get done() { return this.live.done; }

  start() {
    this.live.start();
    this._stateAt = Date.now();
    return this;
  }

  /** 当前决策点的暂存（state、rng、digest、候选的序列化形式与完整形式）。由 choose/rollback 失效。 */
  _stage() {
    const d = this.live.decision;
    if (!d) throw new Error('no open decision');
    if (this._staged) return this._staged;
    const candidates = this.live.candidates();
    const snap = this.live.snapshotState();
    this._staged = {
      rev: d.rev, kind: d.kind, round: d.round, phase: d.phase,
      full: candidates,
      candidates: serializeCandidates(candidates),
      state: snap.view,
      rng: snap.rng,
      digest: snap.digest,
      stateAt: this._stateAt,
    };
    return this._staged;
  }

  /**
   * 选定 candidates[idx] 并记录一步。被引擎拒绝的选择不算一步（只进 journal 的 reject 事件），当前决策保持打开。
   * @returns {{ok: true, row: any, done: boolean, stalled: boolean, applyMs: number}|{ok: false, error: string, detail?: string}}
   */
  choose(idx) {
    const t0 = performance.now();
    const staged = this._stage();
    if (!Number.isInteger(idx) || idx < 0 || idx >= staged.full.length) return { ok: false, error: 'BAD_INDEX' };
    const candidate = staged.full[idx];
    const decidedAt = Date.now();
    const res = this.live.choose(candidate);
    if (!res.ok) {
      this._appendJournal({ ev: 'reject', at: decidedAt, type: candidate.type, args: cloneJson(candidate.args ?? {}), error: res.error, detail: res.detail ?? null });
      return { ok: false, error: res.error, detail: res.detail };
    }
    const intent = { type: candidate.type, args: cloneJson(candidate.args ?? {}) };
    const row = {
      schema: 'sp-human/1',
      rowId: `${this.sessionId}:${++this._rowSeq}`,
      version: this.opts.version,
      seed: this.live.m.seed,
      mode: this.opts.mode,
      seat: this.live.seat,
      round: staged.round,
      phase: staged.phase,
      kind: staged.kind,
      step: this.path.length,
      parentId: this.path.length ? this.path[this.path.length - 1].rowId : null,
      branch: this.branch,
      state: staged.state,
      digest: staged.digest,
      rng: staged.rng,
      candidates: staged.candidates,
      chosen: idx,
      intent,
      stateAt: staged.stateAt,
      decidedAt,
      thinkingMs: Math.max(0, decidedAt - staged.stateAt),
      discarded: false,
    };
    this.rows.push(row);
    this.path.push(row);
    this._appendJournal({ ev: 'row', row });
    this._staged = null;
    this._stateAt = Date.now();
    this.updatedAt = this._stateAt;
    // 每步都物化：保证 <out>.jsonl 在会话中途也是一份完整的、带 discarded 标记的当前视图
    this.materialize();
    return { ok: true, row, done: this.live.done, stalled: this.live.stalled, applyMs: elapsed(t0) };
  }

  /**
   * 回退到当前路径上的第 to 步（0 ≤ to ≤ path.length；to === path.length 只是重放到当前状态）。
   * to < path.length 时等同于 gotoRow(path[to].rowId)：到那一行记录之前的状态重选。
   * 重建 + 重放 + 校验 digest 与候选集合；把被放弃的行标为 discarded:true；live 换成回放后的对局。
   * @returns {object} 本次回退的统计
   */
  rollback(to) {
    if (!Number.isInteger(to) || to < 0 || to > this.path.length) {
      throw new RangeError(`rollback: step ${to} outside 0..${this.path.length}`);
    }
    if (to < this.path.length) return this.gotoRow(this.path[to].rowId);
    const replayed = this._replayVerify(this.path.map((x) => x.intent), { digest: this.live.snapshotState().digest, candidates: null }, `rollback to current end (step ${to})`);
    return this._switchTo(replayed, { to, targetRowId: null, newPath: this.path.slice(), targetStep: to });
  }

  /**
   * 跳到任意一行「被选择之前」的状态（该行可以在当前保留路径上，也可以在已 discarded 的分支上）。
   * 行的前缀 = 沿 parentId 回溯到 root 的意图链（不含该行自己的 intent）；重建 Match + 重放 + 校验该行记录的
   * digest 与候选集合。当前路径变成该行的祖先；旧路径上不在新路径里的行标 discarded:true，新路径上原来被丢弃的
   * 行恢复成 discarded:false。被跳到的行自己不在 path 上（等待被重新选择；重选同样的意图会产生一个新行）。
   * @param {string} rowId
   */
  gotoRow(rowId) {
    const byId = new Map(this.rows.map((r) => [r.rowId, r]));
    const target = byId.get(rowId);
    if (!target) throw new RangeError(`gotoRow: unknown rowId ${JSON.stringify(rowId)}`);
    const chain = [];
    const seen = new Set();
    let r = target;
    while (r) {
      if (seen.has(r.rowId)) throw new Error(`gotoRow: cycle in parent links at ${r.rowId}`);
      seen.add(r.rowId);
      chain.push(r);
      r = r.parentId ? byId.get(r.parentId) : null;
      if (r === undefined) throw new Error(`gotoRow: missing parent row of ${target.rowId}`);
    }
    chain.reverse();
    for (let i = 0; i < chain.length; i++) {
      if (chain[i].step !== i) throw new Error(`gotoRow: row ${chain[i].rowId} has step ${chain[i].step}, expected ${i}`);
    }
    const newPath = chain.slice(0, -1);
    const replayed = this._replayVerify(newPath.map((x) => x.intent), { digest: target.digest, candidates: target.candidates }, `gotoRow ${rowId}`);
    return this._switchTo(replayed, { to: target.step, targetRowId: rowId, newPath, targetStep: target.step });
  }

  /** 重建 + 重放 + 校验；失败时抛错并 dispose 回放实例。 */
  _replayVerify(prefix, expected, label) {
    const { live, timings } = replayPrefix({
      seed: this.opts.seed, mode: this.opts.mode, seat: this.opts.seat, rehearsal: this.opts.rehearsal,
    }, prefix);
    const snap = live.snapshotState();
    let candidatesOk = null;
    if (expected.candidates) {
      const currentCandidates = serializeCandidates(live.candidates());
      candidatesOk = stableStringify(currentCandidates) === stableStringify(expected.candidates);
    }
    const digestOk = snap.digest === expected.digest;
    if (!digestOk || candidatesOk === false) {
      const detail = { digestOk, candidatesOk, expectedDigest: expected.digest, actualDigest: snap.digest };
      live.dispose();
      this._appendJournal({ ev: 'rollback-failed', at: Date.now(), label, ...detail });
      throw new Error(`${label}: verification failed: ${JSON.stringify(detail)}`);
    }
    return { live, timings, digestOk, candidatesOk };
  }

  /** 把 live 换成回放实例，更新 path / discarded / branch，写 journal 与 JSONL。 */
  _switchTo(replayed, { to, targetRowId, newPath, targetStep }) {
    const { live, timings, digestOk, candidatesOk } = replayed;
    const at = Date.now();
    const newIds = new Set(newPath.map((x) => x.rowId));
    const toDiscard = this.path.filter((x) => !newIds.has(x.rowId));
    const revived = [];
    for (const row of newPath) {
      if (row.discarded) {
        revived.push(row.rowId);
        row.discarded = false;
        delete row.discardedByRollbackTo;
        delete row.discardedAt;
      }
    }
    for (const row of toDiscard) {
      row.discarded = true;
      row.discardedByRollbackTo = targetStep;
      row.discardedAt = at;
    }
    const old = this.live;
    this.live = live;
    try { old.dispose(); } catch { /* idempotent */ }
    this.path = newPath.slice();
    this.branch++;
    this._staged = null;
    this._stateAt = at;
    this.updatedAt = at;
    const stat = {
      at, to, branch: this.branch, targetRowId, prefixIntents: newPath.length,
      discarded: toDiscard.map((x) => x.rowId),
      revived,
      constructMs: timings.constructMs, startMs: timings.startMs, replayMs: timings.replayMs, totalMs: timings.totalMs,
      digestOk, candidatesOk,
      perStepMs: timings.perStep.map((v) => Math.round(v * 1000) / 1000),
    };
    this.replays.push(stat);
    this._appendJournal({ ev: 'rollback', ...stat });
    this.materialize();
    return stat;
  }

  /** 组装 manifest 对象。 */
  manifest() {
    const retained = this.rows.filter((r) => !r.discarded);
    const byKind = {};
    const byRound = {};
    for (const r of retained) {
      byKind[r.kind] = (byKind[r.kind] || 0) + 1;
      byRound[r.round] = (byRound[r.round] || 0) + 1;
    }
    const final = this.live.snapshotState();
    return {
      schema: 'sp-human-manifest/1',
      tool: 'tools/ai/rl/human-recorder.mjs',
      sessionId: this.sessionId,
      createdAt: new Date(this.createdAt).toISOString(),
      updatedAt: new Date(this.updatedAt).toISOString(),
      version: this.opts.version,
      seed: this.live.m.seed,
      seedRequested: this.opts.seed,
      mode: this.opts.mode,
      modeId: this.live.modeId,
      seat: this.live.seat,
      rehearsal: this.live.rehearsal,
      rows: { total: this.rows.length, retained: retained.length, discarded: this.rows.length - retained.length, branches: this.branch + 1 },
      retained: { steps: this.path.length, byKind, byRound },
      outcome: this.live.summary ? cloneJson(this.live.summary) : null,
      ended: this.live.done,
      stalled: !!this.live.stalled,
      final: { round: final.context.round, phase: final.context.phase, digest: final.digest },
      replays: this.replays,
      files: { jsonl: this.out, journal: this.journalPath, manifest: this.manifestPath },
    };
  }

  /** 物化 <out>.jsonl（所有行，含 discarded）与 <out>.manifest.json。 */
  materialize() {
    this.updatedAt = Date.now();
    const text = this.rows.length ? `${this.rows.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
    atomicWriteFile(this.out, text);
    atomicWriteFile(this.manifestPath, `${JSON.stringify(this.manifest(), null, 2)}\n`);
    return { jsonl: this.out, manifest: this.manifestPath, journal: this.journalPath };
  }

  dispose() {
    try { this.live.dispose(); } catch { /* idempotent */ }
  }
}

// ---- 终端界面（人类玩家用） -----------------------------------------------------------------------------------------

export const HELP = [
  '命令：',
  '  state | info              重新显示当前局势与候选计数',
  '  ls                       各类型候选数量',
  '  ls <type> [字面过滤]     列出某类型候选（过滤匹配 args 的 JSON 文本；例如 ls move 12 只看 uid 含 12 的）',
  '  show <#idx>              显示候选的完整 {type,args}',
  '  pick <#idx> | p <#idx>   选择该候选并记录一步',
  '  pick <唯一文本>           按 args 的 JSON 文本找候选，唯一命中就直接选（如 pick band_bonus 选「复奏」）',
  '  undo                     回到上一步重选（= back <当前步数-1>）',
  '  back <step>              回到第 <step> 步（0 起）重选：重建 Match + 重放意图前缀',
  '  goto <rowId>             跳到任一行记录之前的状态（可跨到已放弃的分支；steps 里能看到 rowId）',
  '  steps                    最近 12 步（含被放弃的）',
  '  save                     写出 JSONL + manifest',
  '  quit | exit              结束录制（未完成的局 outcome=null）',
].join('\n');

function pieceByUid(ps, uid) {
  for (const p of ps.board.values()) if (p.uid === uid) return p;
  for (const p of ps.hand) if (p && p.uid === uid) return p;
  for (const p of ps.temp) if (p && p.uid === uid) return p;
  return null;
}

function pieceLabel(gd, piece) {
  if (!piece) return '?';
  const rec = piece.kind === 'chess' ? gd.chess(piece.id) : piece.kind === 'token' ? gd.token(piece.id) : gd.item(piece.id);
  return rec?.name || piece.id;
}

/** 一行候选的可读描述（ls 用）。 */
export function describeCandidate(rec, c, idx) {
  const { m, ps } = rec.live;
  const gd = m.gd;
  const a = c.args || {};
  const name = (id) => gd.chess(id)?.name || gd.item(id)?.name || gd.band?.(id)?.name || id;
  switch (c.type) {
    case 'band': return `#${idx} band ${a.id} 「${gd.band(a.id)?.name || a.id}」`;
    case 'buy': {
      const s = ps.shop.slots[a.slot];
      return `#${idx} buy slot ${a.slot} ${s?.kind || '?'} ${name(s?.id)} price ${s ? ps.priceOf(s) : '?'} (funds ${ps.funds})`;
    }
    case 'refresh': return `#${idx} refresh (free ${ps.shop.freeRefreshes}, price ${ps.shop.freeRefreshes > 0 ? 0 : gd.refreshPrice})`;
    case 'freeze': return `#${idx} freeze (now ${ps.shop.frozen ? 'on' : 'off'})`;
    case 'levelUp': return `#${idx} levelUp ${ps.shop.level}→${ps.shop.level + 1} price ${ps.shop.upgradePrice} (funds ${ps.funds})`;
    case 'sell': return `#${idx} sell #${a.uid} ${pieceLabel(gd, pieceByUid(ps, a.uid))}`;
    case 'move': {
      const to = a.to || {};
      const where = to.area === 'board' ? `board(${to.row},${to.col})` : `${to.area}[${to.idx}]`;
      return `#${idx} move #${a.uid} ${pieceLabel(gd, pieceByUid(ps, a.uid))} → ${where}${a.dir !== undefined ? ` dir=${a.dir}` : ''}`;
    }
    case 'equip': return `#${idx} equip item #${a.itemUid} → #${a.targetUid}${a.replaceUid !== undefined ? ` (replace #${a.replaceUid})` : ''}`;
    case 'art': return `#${idx} art item #${a.itemUid} @(${a.row},${a.col})${a.dir !== undefined ? ` dir=${a.dir}` : ''}`;
    case 'destroy': return `#${idx} destroy #${a.uid} ${pieceLabel(gd, pieceByUid(ps, a.uid))}`;
    case 'reward': {
      const offer = ps.offers?.[0];
      const s = offer?.slots?.[a.idx];
      return `#${idx} reward idx ${a.idx} ${s ? `${s.kind} ${name(s.id)} price ${s.price}` : ''}`;
    }
    case 'choice': {
      if (a.choiceId !== undefined) {
        const card = ps.personalChoice?.cards?.[a.idx];
        return `#${idx} choice(personal) idx ${a.idx} ${card?.name || card?.desc || '?'}`;
      }
      const card = m.sp?.cards?.[a.idx];
      return `#${idx} choice(card) idx ${a.idx} ${card ? `${card.kind || ''} ${card.name || card.id || card.effectId || ''}` : '?'}`;
    }
    case 'ready': return `#${idx} ready（结束本回合备战）`;
    default: return `#${idx} ${c.type} ${JSON.stringify(a)}`;
  }
}

/** 文本版棋盘（行 9–12、列 2–10）：每格显示占用者的 uid（空 = ·）。表头是 deployMap 的格子类别。 */
export function renderBoard(rec) {
  const { ps } = rec.live;
  let map = null;
  try { map = ps.deployMap(); } catch { map = null; }
  const lines = [];
  const cols = [];
  for (let c = 2; c <= 10; c++) cols.push(c);
  lines.push(`     ${cols.map((c) => String(c).padStart(4)).join('')}`);
  for (let r = 9; r <= 12; r++) {
    const cells = [];
    for (const c of cols) {
      const piece = ps.board.get(`${r},${c}`);
      cells.push((piece ? String(piece.uid) : '·').padStart(4));
    }
    const cls = cols.map((c) => {
      if (!map) return '?';
      const v = map.get(`${r},${c}`);
      return v === 'melee' ? 'm' : v === 'ranged' ? 'r' : '.';
    }).join('');
    lines.push(`R${String(r).padStart(2)} ${cells.join('')}   ${cls}`);
  }
  return lines.join('\n');
}

/** 当前局势的人类可读文本。 */
export function renderState(rec) {
  const { m, ps, sched } = rec.live;
  const gd = m.gd;
  const name = (id) => gd.chess(id)?.name || gd.item(id)?.name || id;
  const lines = [];
  lines.push(`R${m.round} ${m.phase}  funds=${ps.funds}  LP=${ps.lp}  shopLv=${ps.shop.level}  ready=${ps.ready}  deploy=${ps.deployCount}/${ps.deployCap}  alive=${ps.alive}  virtualClock=${sched.now()}`);
  if (ps.bandId) lines.push(`band: ${ps.bandId} 「${gd.band(ps.bandId)?.name || ps.bandId}」`);
  const shop = ps.shop.slots.map((s, i) => {
    if (!s) return `${i}:--`;
    return `${i}:${s.kind === 'chess' ? 'C' : 'I'}:${name(s.id)}(${ps.priceOf(s)})${s.sold ? ' SOLD' : ''}${s.frozen ? ' FRZ' : ''}`;
  });
  lines.push(`shop: ${shop.join(' | ')}`);
  lines.push('board:');
  lines.push(renderBoard(rec));
  const boardPieces = [];
  for (const [key, p] of ps.board) {
    const [r, c] = key.split(',').map(Number);
    boardPieces.push(`#${p.uid} ${p.kind === 'chess' ? 'C' : p.kind === 'token' ? 'T' : 'I'} ${pieceLabel(gd, p)} @${r},${c}${p.dir ? ` ${p.dir}` : ''}${p.items?.length ? ` items:${p.items.map((it) => it.id).join('+')}` : ''}`);
  }
  lines.push(`  ${boardPieces.join(' | ') || '(空)'}`);
  const slots = (arr, label) => {
    const parts = [];
    for (let i = 0; i < arr.length; i++) {
      const p = arr[i];
      if (p) parts.push(`${label}[${i}] #${p.uid} ${p.kind === 'chess' ? 'C' : p.kind === 'token' ? 'T' : 'I'} ${pieceLabel(gd, p)}`);
    }
    return parts;
  };
  lines.push(`hand: ${slots(ps.hand, 'h').join(' | ') || '(空)'}`);
  lines.push(`temp: ${slots(ps.temp, 't').join(' | ') || '(空)'}`);
  if (ps.offers?.length) {
    const offer = ps.offers[0];
    lines.push(`reward offer: ${offer.slots.map((s, i) => `${i}:${s.kind}:${name(s.id)}(${s.price})${s.sold ? ' SOLD' : ''}`).join(' | ')}`);
  }
  if (ps.personalChoice) lines.push(`personalChoice open: ${ps.personalChoice.cards.map((c, i) => `${i}:${c.name || c.id || '?'}`).join(' | ')}`);
  const active = Object.entries(ps.bonds || {}).filter(([, b]) => b.active).map(([id, b]) => `${gd.bond?.(id)?.name || id}${b.tier > 1 ? b.tier : ''}`);
  lines.push(`bonds: ${active.join(' ') || '(无)'}   effects: ${(ps.effects || []).length}`);
  return lines.join('\n');
}

function candidateCounts(rec) {
  const staged = rec._stage();
  const counts = {};
  for (const c of staged.candidates) counts[c.type] = (counts[c.type] || 0) + 1;
  return counts;
}

function showDecision(rec) {
  const live = rec.live;
  if (live.summary) {
    const s = live.summary;
    console.log(`\n=== MATCH OVER === victory=${!!s.victory} reason=${s.reason ?? '?'} roundsPassed=${s.roundsPassed ?? '?'} ` +
      `errors=${live.m.errorCount} rows=${rec.rows.length} retained=${rec.path.length} discarded=${rec.rows.length - rec.path.length}`);
    return;
  }
  if (live.stalled) {
    console.log(`\n!! 对局停住了（phase=${live.m.phase} round=${live.m.round}），没有打开的决策；用 quit 退出并保存`);
    return;
  }
  const d = live.decision;
  if (!d) { console.log('\n(no open decision)'); return; }
  const staged = rec._stage();
  if (!staged.candidates.length) {
    console.log(`\n[step ${rec.path.length}] kind=${d.kind} 没有可枚举的候选（插件 offer 窗口不在原型内）。用 quit 退出并保存。`);
    return;
  }
  const counts = candidateCounts(rec);
  console.log(`\n[step ${rec.path.length}] R${staged.round} ${staged.phase} kind=${staged.kind} branch=${rec.branch} candidates=${staged.candidates.length}  (${Object.entries(counts).map(([k, v]) => `${k}×${v}`).join(' ')})`);
  console.log(`  funds=${live.ps.funds} LP=${live.ps.lp} level=${live.ps.shop.level} ready=${live.ps.ready} deploy=${live.ps.deployCount}/${live.ps.deployCap} hand=${live.ps.hand.filter(Boolean).length} temp=${live.ps.temp.filter(Boolean).length}`);
  console.log(`  digest=${staged.digest.slice(0, 16)}  out=${rec.out}`);
}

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

/** 交互式 CLI（真人在终端里玩）。返回退出时的 recorder。 */
export async function runCli(argv = process.argv.slice(2)) {
  const opt = parseArgv(argv);
  if (opt.help || opt.h) {
    console.log(HELP);
    console.log('\nargs: --version act3autochess@V3_1_1 --seed N --mode coop1:ABYSS --seat 0 --rehearsal 0 --out <file.jsonl> [--force]');
    return null;
  }
  const version = String(opt.version || LOBBY_DEFAULT_VERSION);
  await prepareVersion(version);
  const seed = Number(opt.seed ?? 1001) >>> 0 || 1;
  const mode = String(opt.mode || 'coop1:ABYSS');
  const seat = Number(opt.seat ?? 0);
  const rehearsal = opt.rehearsal != null ? Math.max(0, Math.floor(Number(opt.rehearsal) || 0)) : 0;
  const safe = (s) => String(s).replace(/[^a-z0-9_-]/gi, '-');
  const out = opt.out && opt.out !== true ? String(opt.out) : path.join(path.dirname(fileURLToPath(import.meta.url)), 'out', 'human', `${safe(version)}-${safe(mode)}-s${seed}.jsonl`);
  const rec = new HumanRecorder({ seed, mode, seat, rehearsal, out, force: !!opt.force, version });
  rec.start();
  console.log(`human-recorder  version=${version} seed=${seed} mode=${mode} (${rec.live.modeId}) seat=${seat} rehearsal=${rehearsal}`);
  console.log(`out: ${rec.out}\n(输入 help 看命令；每一步自动写 JSONL)\n`);
  console.log(renderState(rec));
  showDecision(rec);

  let finished = false;
  const finalize = () => {
    if (finished) return null;
    finished = true;
    rec.dispose();
    const files = rec.materialize();
    console.log(`\nsaved: ${files.jsonl}  rows=${rec.rows.length} retained=${rec.path.length} discarded=${rec.rows.length - rec.path.length}`);
    console.log(`manifest: ${files.manifest}   journal: ${files.journal}`);
    return files;
  };

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, historySize: 200, terminal: process.stdin.isTTY === true });
  const prompt = () => { if (process.stdin.isTTY) process.stdout.write('> '); };
  prompt();
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) { prompt(); continue; }
    const [cmd, ...rest] = line.split(/\s+/);
    try {
      if (cmd === 'help' || cmd === 'h' || cmd === '?') {
        console.log(HELP);
      } else if (cmd === 'state' || cmd === 'info') {
        console.log(renderState(rec));
      } else if (cmd === 'ls' || cmd === 'list') {
        const staged = rec._stage();
        if (!rest.length) {
          console.log(Object.entries(candidateCounts(rec)).map(([k, v]) => `${k}×${v}`).join('  ') || '(空)');
        } else {
          const type = rest[0];
          const needle = rest.slice(1).join(' ');
          const list = staged.candidates.map((c, i) => ({ c, i })).filter(({ c }) => c.type === type && (!needle || JSON.stringify(c.args).includes(needle)));
          if (!list.length) console.log(`(没有 ${type}${needle ? ` 且 args 含「${needle}」` : ''} 的候选)`);
          for (const { c, i } of list) console.log(describeCandidate(rec, c, i));
          if (type === 'move' && list.length > 80) console.log(`... 共 ${list.length} 个；用「ls move <uid>」或「ls move board」缩小范围`);
        }
      } else if (cmd === 'show') {
        const idx = Number(rest[0]);
        const staged = rec._stage();
        if (!Number.isInteger(idx) || idx < 0 || idx >= staged.candidates.length) console.log('用法: show <#idx>');
        else console.log(`${idx}: ${describeCandidate(rec, staged.candidates[idx], idx)}\n${JSON.stringify(staged.candidates[idx])}`);
      } else if (cmd === 'pick' || cmd === 'p') {
        const staged = rec._stage();
        let idx = Number(rest[0]);
        if (!Number.isInteger(idx)) {
          // 非数字：按 args 的 JSON 文本找候选；唯一命中就直接选（例如开局「pick band_bonus」选「复奏」）
          const needle = rest.join(' ');
          const hits = staged.candidates.map((c, i) => ({ c, i })).filter(({ c }) => needle && JSON.stringify(c.args).includes(needle));
          if (needle && hits.length === 1) idx = hits[0].i;
          else {
            for (const { c, i } of hits.slice(0, 12)) console.log(describeCandidate(rec, c, i));
            console.log(hits.length ? `匹配 ${hits.length} 个候选；请用 pick <#idx>` : '用法: pick <#idx>（或 pick <args 里的唯一文本>，如 pick band_bonus）');
          }
        }
        if (Number.isInteger(idx)) {
          const r = rec.choose(idx);
          if (!r.ok) console.log(`被引擎拒绝（不记录为一步）：${r.error}${r.detail ? ` — ${r.detail}` : ''}`);
          else {
            console.log(`✓ step ${r.row.step} ${r.row.intent.type} ${JSON.stringify(r.row.intent.args)}  [thinking ${r.row.thinkingMs} ms]`);
            if (r.done) { showDecision(rec); finalize(); break; }
            if (r.row.intent.type === 'ready') console.log(renderState(rec));
            showDecision(rec);
          }
        }
      } else if (cmd === 'back' || cmd === 'rollback') {
        const to = Number(rest[0]);
        if (!Number.isInteger(to)) console.log(`用法: back <step>（0 起；当前步数=${rec.path.length}）`);
        else {
          const st = rec.rollback(to);
          console.log(`↺ 回到 step ${to}（branch ${st.branch}）：重放 ${st.prefixIntents} 个意图 ${st.replayMs.toFixed(1)} ms，合计 ${st.totalMs.toFixed(1)} ms；` +
            `抛弃 ${st.discarded.length} 步；digest=${st.digestOk ? '一致' : '不一致'} candidates=${st.candidatesOk === null ? 'n/a' : st.candidatesOk ? '一致' : '不一致'}`);
          console.log(renderState(rec));
          if (rec.decision) showDecision(rec); else if (rec.done) showDecision(rec);
        }
      } else if (cmd === 'undo') {
        if (!rec.path.length) console.log('还没有可撤销的步');
        else {
          const st = rec.rollback(rec.path.length - 1);
          console.log(`↺ 撤销最后一步 → step ${st.to}（branch ${st.branch}）：重放 ${st.prefixIntents} 个意图 ${st.replayMs.toFixed(1)} ms，合计 ${st.totalMs.toFixed(1)} ms；抛弃 ${st.discarded.length} 步`);
          console.log(renderState(rec));
          if (rec.decision) showDecision(rec);
        }
      } else if (cmd === 'goto') {
        const rowId = rest[0];
        if (!rowId) console.log('用法: goto <rowId>（steps 里能看到 rowId，例如 hr-1021-xxxx:12）');
        else {
          const st = rec.gotoRow(rowId);
          console.log(`↺ goto ${rowId} → step ${st.to}（branch ${st.branch}）：重放 ${st.prefixIntents} 个意图 ${st.replayMs.toFixed(1)} ms，合计 ${st.totalMs.toFixed(1)} ms；` +
            `抛弃 ${st.discarded.length} 步，恢复 ${st.revived.length} 步；digest=${st.digestOk ? '一致' : '不一致'} candidates=${st.candidatesOk === null ? 'n/a' : st.candidatesOk ? '一致' : '不一致'}`);
          console.log(renderState(rec));
          if (rec.decision) showDecision(rec); else if (rec.done) showDecision(rec);
        }
      } else if (cmd === 'steps') {
        for (const r of rec.rows.slice(-12)) {
          console.log(`${r.discarded ? 'x' : ' '} step=${r.step} branch=${r.branch} id=${r.rowId} R${r.round} ${r.kind} ${r.intent.type} ${JSON.stringify(r.intent.args)}${r.discarded ? ` (discarded→${r.discardedByRollbackTo})` : ''}`);
        }
      } else if (cmd === 'save') {
        const files = rec.materialize();
        console.log(`saved: ${files.jsonl} rows=${rec.rows.length} retained=${rec.path.length}`);
      } else if (cmd === 'quit' || cmd === 'exit' || cmd === 'q') {
        break;
      } else {
        console.log(`未知命令「${cmd}」。help 看命令。`);
      }
    } catch (error) {
      console.log(`! ${error.message}`);
    }
    prompt();
  }
  rl.close();
  if (!finished) finalize();
  return rec;
}

// ---- entry -----------------------------------------------------------------------------------------------------------

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  runCli().then(() => { process.exitCode = 0; }).catch((error) => { console.error(error); process.exitCode = 1; });
}
