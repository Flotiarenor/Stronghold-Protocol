// tools/ai/rl/browser-recorder-match.mjs — 浏览器录制器的「worker 侧」Match 外观 + 回合级回退。
//
// 这个模块被启动器通过 startServer({ matchHost: { matchModule: <本文件绝对路径> } }) 交给第三期版本的 match host
// 子进程（server/match/host/entry.js 在 setData + installOfficialBounds 之后才 import 它）。它 **不修改** 任何
// server 文件、也不碰模拟器：导出的 `Match` 是一个外观（facade），内部持有一个真正的 server/match/Match.js 实例，
// 把每个方法转发过去；因此 entry.js 持有的对象身份始终不变，回退时可以直接换掉内部实例。
//
// 录什么：
//   * 玩家座位（isBot:false）经 Match.handle 的每个 g.* 消息：t + 参数 + 当时 round/phase + 意图前的 privateView +
//     obs.mjs 编码（SP_REC_OBS=0 可关）+ 状态摘要 digest + 引擎是否接受（accepted）。
//   * 每个回合的第一个可交互边界（机变回合是 SP_DRAFT 进场，其余是 PREP 进场）一个 checkpoint（digest + privateView）。
//   * 回退事件（成功/失败）与重放校验用的 digest。
//   * 准备前有效记录 roundFinal：g.ready(ready=true) 被接受、且意图前 state.ready 不为 true 时，立刻从该 g.ready
//     intent 的意图前 privateView 派生一条：该回合点击 Ready 之前的最终 board（含 row/col/dir/items）、hand、temp、
//     funds、shopLevel、bonds 摘要（count/active/tier/layers）、readyStep（g.ready intent 的 step）、roundStartRef
//     （该回合起点 checkpoint 的 digest）。原始 intent/checkpoint 全部保留；回合回退时 roundFinal 同样标 discarded；
//     同一回合 un-ready 后重新调整再 Ready 时，旧的 roundFinal 标 superseded（导出只取保留的最新一条）。
//     导出见 export-round-finals.mjs 与 NOTES-prepfinal.md。
// 文件都在 SP_REC_OUT/attempts/ 下，按 attempt（每次新 Match）分组：attempt-NNN.jsonl + attempt-NNN.manifest.json。
// 旧 attempt 在新 attempt 开始时被标 discarded；同一 attempt 内回合级回退放弃的行标 discarded。
//
// 回退（rollbackToRound(N)，只允许 N=1..当前 round，且当前 phase ∈ {PREP, SP_DRAFT}）：
//   1. 用同一 opts（seed/version/mode/matchNo/data）、PacedScheduler（虚拟时钟，instantCombat）与 clientCombat:false
//      新建一个真正的 Match（内部运算用，不发给浏览器）。
//   2. 把当前保留路径上 round < N 的已接受 g.* 意图按记录顺序逐个 _handle；每次先推进虚拟时钟（runNext）直到引擎的
//      (round, phase) 与记录相同。服务端跑战斗（无浏览器 b.result），虚拟时间下立即结算。
//   3. 继续推进虚拟时钟直到 (round === N && phase ∈ {PREP, SP_DRAFT})，即第 N 回合的第一个可交互边界（对机变回合
//      是机变选牌之前）。
//   4. 计算 digest，与第 N 回合的 checkpoint 比对；不一致/重放被拒 → 不换、旧局原样保留，记 rollback-failed。
//      digest 用规范化视图（剔除统计字段 stats.dmgDealt）：客户端战斗把每回合 pp.damageDealt 四舍五入后累加，
//      服务端虚拟时钟重放累加原始浮点，同一局面的 dmgDealt 可差 ±1（NOTES-battle-rebuild.md §2）。
//      旧 checkpoint（无 digestAlgo 的行，attempt-001/002/003）的 digest 含未归一的 dmgDealt，与任何新重放都对不上：
//      回退比较对它们走兼容分支 compareCheckpoint()，按规范化后的 state + extra（把 replay 的 dmgDealt 换成
//      checkpoint 里记录的值后重算旧 digest）+ summary 判定，其余字段不变才算一致。
//   5. 一致 → 旧实例 dispose，把新实例的 scheduler 从虚拟时间 `resume()` 成真实计时器（resume 时把所有未到期
//      timer 的 due 平移到现在，相当于「从回合开始重新计时」），换回调、挂 checkpoint hook、this._inner = 新实例，
//      标记被放弃的行 discarded、branch+1、重写 JSONL，_resync(player) 把 m.public/m.private 发给浏览器。
//
// 断点续跑（--resume-attempt A --round R；启动器设 SP_REC_RESUME_ATTEMPT / SP_REC_RESUME_ROUND，worker 继承）：
//   进程里第一个 Match 构造时（浏览器照常建房 → 开始对局），若续跑请求存在：读旧 attempt-A 的保留路径（accepted &&
//   !discarded 的 intents），把 round < R 的前缀用当前浏览器的新座位 opts 重放到第 R 回合的第一个可交互边界（PREP /
//   SP_DRAFT，与 checkpoint 同一口径），每一步和边界都对照录制行校验（边界走 compareResumeCheckpoint：只把座位
//   playerId 归一成录制时的值，其余字段走 compareCheckpoint 的旧/新算法）——通过才 nextAttempt() 分配新 attempt，
//   把这次重放产生的前缀（checkpoint / intent / roundFinal，canonical v2 digest、新座位 playerId、step 0..n-1）写进
//   新 attempt，并把重放实例换上 live（回调/clientCombat 等恢复、PacedScheduler.resume、_lastPubAt 按墙钟重置）。
//   旧 attempt 的 manifest 由 nextAttempt 标 discarded + supersededBy，这里再补 resumedBy / resumeRound（JSONL 不动）。
//   新 attempt 的 start() 不再调用 inner.start()（实例已在 R 回合），而是 flush(true) 首帧 m.public + m.private。
//   没有续跑请求时构造/启动路径与旧版一致（新 attempt 从 R1）。
//
// 已知假设（见 NOTES-browser-recorder.md）：单人同盟（coop1，无 AI 队友）下 INFO_CHECK/BAND_DRAFT/SP_DRAFT/PREP
// 全部不限时，只有固定演出延迟与战斗计时器；服务端虚拟时间重放与浏览器实跑在回合起点一致（selftest 实测）。

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { Match as InnerMatch } from '../../../server/match/Match.js';
import { PHASE } from '../../../shared/constants.js';
import { shopPickProbabilities, CARD_PROB_SCHEMA } from './card-prob.mjs';

export const SCHEMA = 'sp-browser/1';

const RNG_STREAMS = ['rngSetup', 'rngShop', 'rngWaves', 'rngDraft', 'rngBots', 'rngMeta'];
const MAX_PUMP = 5_000_000;

/**
 * 状态摘要算法版本。没有该标记的行（attempt-001/002/003）是旧算法：digest = sha256(stableStringify({view, ...extra}))，
 * view 含未归一的 stats.dmgDealt。当前算法把 view 规范化（canonicalView，剔除 stats.dmgDealt）后再哈希。
 */
export const DIGEST_ALGO = 'sp-browser/digest-v2-canonical';

const envOut = () => String(process.env.SP_REC_OUT || '').trim();
const envObs = () => process.env.SP_REC_OBS !== '0';
const envPlayer = () => { const p = String(process.env.SP_REC_PLAYER || '').trim(); return p || null; };

/**
 * 启动器在每次 startMatch 之前写的房间映射（<out>/rooms/<code>.json）：{ player, seed, outDir, at }。
 * 远程版用它把「页面/URL 输入的昵称」和「本次选中的 seed」交给 version host 子进程里的录制外观。
 */
function readRoomMap(outDir, roomCode) {
  if (!outDir || !roomCode) return null;
  try { return JSON.parse(fs.readFileSync(path.join(outDir, 'rooms', `${roomCode}.json`), 'utf8')); } catch { return null; }
}

// ---- 小工具 ------------------------------------------------------------------------------------------------

export function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  try { fs.renameSync(tmp, file); }
  catch { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}

function argsOf(msg) {
  const out = {};
  for (const k of Object.keys(msg)) if (k !== 't' && k !== 'rid') out[k] = msg[k];
  return out;
}
function cleanMsg(msg) {
  const out = {};
  for (const k of Object.keys(msg)) if (k !== 'rid') out[k] = msg[k];
  return out;
}

/**
 * 状态一致性用的规范化视图：剔除统计字段 stats.dmgDealt，其余字段（含 stats 的其它统计值）原样保留。
 * 返回新对象，不修改入参。仅用于哈希/比较；数据里记录的 view 仍带 dmgDealt。
 */
export function canonicalView(view) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return view;
  const stats = view.stats;
  if (!stats || typeof stats !== 'object' || Array.isArray(stats) || !Object.prototype.hasOwnProperty.call(stats, 'dmgDealt')) return view;
  const { dmgDealt: _omit, ...restStats } = stats;
  return { ...view, stats: restStats };
}

/** 与 tools/ai/rl/human-recorder.mjs 的 snapshotState 同口径的权威状态摘要（digest 对规范化视图计算）。 */
export function snapshotState(m, ps) {
  const view = ps.privateView();
  const rng = {};
  for (const k of RNG_STREAMS) rng[k] = typeof m[k]?.state === 'function' ? m[k].state() : null;
  const itemDebt = [...m.itemPool.debt.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const extra = {
    round: m.round, phase: m.phase, uidSeq: m.uidSeq, deadline: m.deadline, rng,
    pool: m.pool.snapshot(), itemDebt, teamLp: m.teamLp ?? null,
    bossPool: m.bossPool ? { hp: m.bossPool.hp, maxHp: m.bossPool.maxHp } : null,
  };
  return {
    view, rng, extra, digestAlgo: DIGEST_ALGO,
    digest: sha256(stableStringify({ view: canonicalView(view), ...extra })),
    summary: {
      round: m.round, phase: m.phase, funds: ps.funds, lp: ps.lp, board: ps.board ? ps.board.size : null,
      hand: Array.isArray(ps.hand) ? ps.hand.filter(Boolean).length : null, uidSeq: m.uidSeq, deadline: m.deadline,
      teamLp: m.teamLp ?? null, bossPool: extra.bossPool,
      rngDigest: sha256(stableStringify(rng)).slice(0, 16),
    },
  };
}

/**
 * 回退校验：expected = 录制时的 checkpoint 行，actual = 重放实例的 snapshotState()。
 * - 新 checkpoint（expected.digestAlgo === DIGEST_ALGO）: digest 字符串必须相等（两边都是规范化视图的哈希）。
 * - 旧 checkpoint（attempt-001/002/003，没有 digestAlgo）: 旧 digest 含 live 的 stats.dmgDealt，重放的 dmgDealt 可能
 *   差 ±1，所以不能直接比 digest。改为：把 actual.view 的 stats.dmgDealt 换成 expected.state 里记录的值，用 actual
 *   的 extra 重算旧算法的 digest，要求与 expected.digest 完全相等（等价于「除了 dmgDealt 以外，view 与 extra 全等」）；
 *   同时显式比较规范化 view（expected 带 summary 时也比 summary）。纯 dmgDealt 差异通过，lp/funds/uidSeq/pool/rng
 *   等任何其它字段变化都失败。intent 行只记 digest+state（没有 summary），也走这个函数。
 *   旧行没有 state（或 actual 没有 extra）时无法做这种替换：退回严格比较 digest 字符串。
 */
export function compareCheckpoint(expected, actual) {
  const newAlgo = !!expected && expected.digestAlgo === DIGEST_ALGO;
  const digestEqual = !!expected && !!actual && actual.digest === expected.digest;
  const hasState = !!(expected && expected.state && typeof expected.state === 'object');
  const canonicalViewEqual = hasState && !!actual && actual.view && typeof actual.view === 'object'
    ? stableStringify(canonicalView(expected.state)) === stableStringify(canonicalView(actual.view))
    : false;
  // intent 行只记 digest+state（没有 summary）：只有 expected 带 summary 时才要求 summary 相等。
  const summaryEqual = !!expected && expected.summary != null
    ? (!!actual && stableStringify(expected.summary) === stableStringify(actual.summary ?? null))
    : true;
  let legacyDigestEqual = false;
  if (!newAlgo && hasState && actual && actual.view && typeof actual.view === 'object' && actual.extra && typeof actual.extra === 'object') {
    const expDmg = expected.state.stats && typeof expected.state.stats === 'object' ? expected.state.stats.dmgDealt : undefined;
    let view = actual.view;
    if (expDmg !== undefined && view.stats && typeof view.stats === 'object') view = { ...view, stats: { ...view.stats, dmgDealt: expDmg } };
    legacyDigestEqual = sha256(stableStringify({ view, ...actual.extra })) === expected.digest;
  }
  const legacyOk = hasState ? (canonicalViewEqual && summaryEqual && legacyDigestEqual) : digestEqual;
  const ok = newAlgo ? digestEqual : legacyOk;
  return { ok, legacy: !newAlgo, digestEqual, canonicalViewEqual, summaryEqual, legacyDigestEqual };
}

// ---- obs.mjs（可选、容错） ---------------------------------------------------------------------------------

/** @type {any} */
let OBS = null;
try { OBS = await import('./obs.mjs'); } catch { OBS = null; }

export function encodeObs(m, ps) {
  if (!OBS || !envObs()) return { obs: null, obsError: null, skipped: true };
  try {
    const o = OBS.encodeObservation(m, ps);
    const round = (arr) => Array.from(arr, (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1e6) / 1e6 : 0));
    return {
      obs: {
        schema: (OBS.SCHEMA && OBS.SCHEMA.version) || 'sp-obs/1',
        entities: o.entities.map((e) => ({ kind: e.kind, id: e.id, zone: e.zone, owner: e.owner, aux: Array.from(e.aux), nums: round(e.nums) })),
        globals: round(o.globals),
      }, obsError: null, skipped: false,
    };
  } catch (e) {
    return { obs: null, obsError: String((e && e.message) || e).slice(0, 400), skipped: false };
  }
}

// ---- PacedScheduler：虚拟时钟（重放）+ 可恢复成真实计时器的调度器；接口同 server/match/scheduler.js ------------

const MAX_DELAY = 2 ** 31 - 1;
const clampDelay = (ms) => { const n = Number(ms); if (!Number.isFinite(n) || n <= 0) return 0; return Math.min(MAX_DELAY, n); };

export class PacedScheduler {
  constructor({ start = Date.now(), instantCombat = true, onError = null } = {}) {
    this.virtual = true;
    this.instant = instantCombat !== false;
    this.live = false;
    this.t = Number(start) || Date.now();
    this._seq = 0;
    /** @type {Array<{ id:number, at:number, seq:number, fn:Function, every:number, cancelled:boolean, real:any }>} */
    this._q = [];
    this._onError = onError;
    this.disposed = false;
    this.executed = 0;
    this.errors = [];
  }

  now() { return this.live ? Date.now() : this.t; }

  _push(fn, ms, every) {
    if (this.disposed || typeof fn !== 'function') return null;
    const e = { id: ++this._seq, at: this.now() + clampDelay(ms), seq: this._seq, fn, every, cancelled: false, real: null };
    let lo = 0;
    let hi = this._q.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const o = this._q[mid];
      if (o.at < e.at || (o.at === e.at && o.seq < e.seq)) lo = mid + 1; else hi = mid;
    }
    this._q.splice(lo, 0, e);
    if (this.live) this._arm(e);
    return e;
  }

  setTimeout(fn, ms) { return this._push(fn, ms, 0); }
  clearTimeout(h) {
    if (!h || typeof h !== 'object') return;
    h.cancelled = true;
    if (h.real) { clearTimeout(h.real); h.real = null; }
  }
  setInterval(fn, ms) { return this._push(fn, Math.max(1, clampDelay(ms)), Math.max(1, clampDelay(ms))); }
  clearInterval(h) { this.clearTimeout(h); }

  _prune() { while (this._q.length && this._q[0].cancelled) this._q.shift(); }

  nextAt() { this._prune(); return this._q.length ? this._q[0].at : null; }
  pending() { let n = 0; for (const e of this._q) if (!e.cancelled) n++; return n; }

  _call(e) {
    this.executed++;
    try { e.fn(); }
    catch (err) {
      this.errors.push(err);
      if (this._onError) this._onError(err); else console.error('[paced scheduler] callback threw', err);
    }
  }

  /** 虚拟模式：执行最早的回调（时钟推进到它）。 */
  runNext() {
    this._prune();
    const e = this._q.shift();
    if (!e) return false;
    if (e.at > this.t) this.t = e.at;
    if (e.every > 0) { e.at = this.t + e.every; e.seq = ++this._seq; this._reinsert(e); }
    this._call(e);
    return true;
  }

  _reinsert(e) {
    let lo = 0;
    let hi = this._q.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const o = this._q[mid];
      if (o.at < e.at || (o.at === e.at && o.seq < e.seq)) lo = mid + 1; else hi = mid;
    }
    this._q.splice(lo, 0, e);
  }

  /** 虚拟模式：推进到 time（执行所有 due ≤ time 的回调）。 */
  advanceTo(time) {
    for (;;) {
      const at = this.nextAt();
      if (at == null || at > time) break;
      this.runNext();
    }
    if (time > this.t) this.t = time;
  }

  /** 真实计时器（live 模式）武装一个条目。 */
  _arm(e) {
    if (e.real || e.cancelled || this.disposed) return;
    const delay = Math.max(0, e.at - Date.now());
    e.real = setTimeout(() => {
      e.real = null;
      if (e.cancelled || this.disposed) return;
      const now = Date.now();
      if (now < e.at - 1) { this._arm(e); return; }
      if (e.every > 0) e.at = now + e.every;
      this._call(e);
      if (e.every === 0) {
        const i = this._q.indexOf(e);
        if (i >= 0) this._q.splice(i, 1);
      }
      if (e.every > 0 && !e.cancelled && !this.disposed) this._arm(e);
    }, delay);
    e.real.unref?.();
  }

  /** 虚拟 → 真实：把所有未取消 timer 的 due 平移到 now + 剩余（相对重放时钟），之后按真实时间运行。 */
  resume(now = Date.now()) {
    if (this.live) return now;
    const oldT = this.t;
    const delta = now - oldT;
    const pending = this._q.filter((e) => !e.cancelled);
    this._q = [];
    for (const e of pending) { e.at += delta; e.seq = ++this._seq; this._q.push(e); }
    this._q.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq - b.seq));
    this.t = now;
    this.live = true;
    this.virtual = false;
    this.instant = false;
    for (const e of pending) this._arm(e);
    return now;
  }

  dispose() {
    this.disposed = true;
    for (const e of this._q) { e.cancelled = true; if (e.real) { clearTimeout(e.real); e.real = null; } }
    this._q = [];
  }
}

// ---- 一个 attempt 的落盘 ------------------------------------------------------------------------------------

export class AttemptRecorder {
  constructor(dir, attempt, meta, fd) {
    this.dir = dir;
    this.attempt = attempt;
    this.meta = meta;
    this.fd = fd;
    this.file = path.join(dir, `attempt-${String(attempt).padStart(3, '0')}.jsonl`);
    this.manifestFile = path.join(dir, `attempt-${String(attempt).padStart(3, '0')}.manifest.json`);
    this.rows = [];
    this.path = [];         // accepted intent rows on the current kept path, in order (steps 0..n-1)
    this.branch = 0;
    this.finalized = false;
    this.manifest = {
      schema: SCHEMA, recorder: 'browser-recorder', attempt, seed: meta.seed, version: meta.version,
      mode: meta.mode, difficulty: meta.difficulty, modeId: meta.modeId, roomCode: meta.roomCode, matchNo: meta.matchNo,
      player: meta.player ?? null, playerId: meta.playerId ?? null, playerName: meta.playerName ?? null,
      playerSource: meta.playerSource ?? null,
      startedAt: meta.startedAt, status: 'running', discarded: false,
      files: { jsonl: path.basename(this.file), manifest: path.basename(this.manifestFile) },
    };
    writeJsonAtomic(this.manifestFile, this.manifest);
  }

  append(row) {
    if (this.finalized) return;
    const line = JSON.stringify(row) + '\n';
    fs.writeSync(this.fd, line);
  }

  rewrite() {
    const text = this.rows.map((r) => JSON.stringify(r)).join('\n') + (this.rows.length ? '\n' : '');
    try { fs.closeSync(this.fd); } catch { /* ignore */ }
    fs.writeFileSync(this.file, text);
    this.fd = fs.openSync(this.file, 'a');
  }

  /** 记录一个玩家座位的 g.* 消息（意图前状态 → 调用 → accepted）。call() 返回引擎结果。 */
  recordIntent(inner, ps, msg, call) {
    const at = Date.now();
    const round = inner.round;
    const phase = inner.phase;
    let snap = null;
    let snapError = null;
    try { snap = snapshotState(inner, ps); } catch (e) { snapError = String((e && e.message) || e).slice(0, 400); }
    const ob = encodeObs(inner, ps);
    const res = call();
    const accepted = !(res && typeof res === 'object' && res.error);
    const row = {
      schema: SCHEMA, kind: 'intent', attempt: this.attempt, branch: this.branch, step: null,
      player: this.meta.player ?? null, round, phase, at, t: msg.t, args: argsOf(msg), msg: cleanMsg(msg), accepted,
      ...(accepted ? {} : { error: res?.error ?? null, detail: res?.detail ?? null }),
      // false = 不改变持久状态的查询类消息（emote/watch/peek/unitStats/bandFocus/pause）；回退重放会跳过它，
      // BC 读取方也可以只用这一步过滤真正的决策。
      replayable: !SKIP_TYPES.has(msg.t) && !FORBID_TYPES.has(msg.t),
      digest: snap ? snap.digest : null,
      ...(snap ? { digestAlgo: snap.digestAlgo } : {}),
      ...(snapError ? { stateError: snapError } : {}),
      state: snap ? snap.view : null,
      // obs: 每步的 sp-obs/1 编码；players 的 seat 等保持原样。SP_REC_OBS=0 时不写。
      ...(ob.obs ? { obs: ob.obs, obsSchema: ob.obs.schema } : {}),
      ...(ob.obsError ? { obsError: ob.obsError } : {}),
    };
    if (accepted) { row.step = this.path.length; this.path.push(row); }
    this.rows.push(row);
    this.append(row);
    return { row, res };
  }

  checkpoint(inner, ps) {
    const at = Date.now();
    const round = inner.round;
    const phase = inner.phase;
    let snap = null;
    let error = null;
    try { snap = snapshotState(inner, ps); } catch (e) { error = String((e && e.message) || e).slice(0, 400); }
    const row = {
      schema: SCHEMA, kind: 'checkpoint', attempt: this.attempt, branch: this.branch, player: this.meta.player ?? null, round, phase, at,
      digest: snap ? snap.digest : null,
      ...(snap ? { digestAlgo: snap.digestAlgo } : {}),
      summary: snap ? snap.summary : null,
      ...(error ? { error } : {}),
      state: snap ? snap.view : null,
    };
    this.rows.push(row);
    this.append(row);
    return row;
  }

  /**
   * 准备前有效记录：在 g.ready(ready=true) 被接受后调用。数据全部取自该 intent 的意图前 privateView（readyRow.state），
   * 也就是玩家点 Ready 那一刻的最终摆法。同一回合此前写过的 roundFinal（un-ready 调整后再 Ready）标 superseded。
   */
  recordRoundFinal(readyRow) {
    const state = readyRow && readyRow.state;
    if (!state || typeof state !== 'object') return null;
    const round = readyRow.round;
    const seat = state.playerId ?? null;
    const at = Date.now();
    let superseded = 0;
    for (const r of this.rows) {
      if (r.kind === 'roundFinal' && !r.discarded && !r.superseded && r.round === round && (r.playerId ?? null) === seat) {
        r.superseded = true;
        r.supersededAt = at;
        r.supersededByStep = readyRow.step;
        superseded++;
      }
    }
    const cp = this.canonicalCheckpoint(round);
    const bonds = Array.isArray(state.bonds)
      ? state.bonds.map((b) => ({ bondId: b.bondId, count: b.count, active: !!b.active, tier: b.tier, layers: b.layers }))
      : [];
    const row = {
      schema: SCHEMA, kind: 'roundFinal', attempt: this.attempt, branch: this.branch, seed: this.meta.seed,
      player: this.meta.player ?? null,
      playerId: seat, round, phase: readyRow.phase, at,
      readyStep: readyRow.step, readyDigest: readyRow.digest ?? null,
      funds: state.funds ?? null,
      shopLevel: state.shop && typeof state.shop === 'object' ? (state.shop.level ?? null) : null,
      finalBoard: Array.isArray(state.board) ? state.board : [],
      hand: Array.isArray(state.hand) ? state.hand : [],
      temp: Array.isArray(state.temp) ? state.temp : [],
      bonds,
      roundStartRef: cp && cp.digest
        ? { kind: 'checkpoint', round: cp.round, phase: cp.phase, branch: cp.branch, digest: cp.digest }
        : null,
    };
    this.rows.push(row);
    // 有旧 roundFinal 被标 superseded：整文件重写；否则直接追加。
    if (superseded > 0) this.rewrite();
    else this.append(row);
    return row;
  }

  /** 当前保留路径上某一回合的第一个（未被丢弃的）checkpoint；机变回合是 SP_DRAFT，其余是 PREP。 */
  canonicalCheckpoint(round) {
    for (const r of this.rows) {
      if (r.kind === 'checkpoint' && !r.discarded && r.round === round && r.digest) return r;
    }
    return null;
  }

  /** 控制页：每个已到达的可交互回合边界 -> 该回合第一个 checkpoint 的摘要。 */
  canonicalCheckpoints() {
    const out = [];
    const seen = new Set();
    for (const r of this.rows) {
      if (r.kind !== 'checkpoint' || r.discarded || !r.digest || r.round < 1 || seen.has(r.round)) continue;
      seen.add(r.round);
      out.push({ round: r.round, phase: r.phase, digest: r.digest, short: String(r.digest).slice(0, 12), at: r.at, branch: r.branch });
    }
    return out.sort((a, b) => a.round - b.round);
  }

  /** 回合级回退成功：round ≥ targetRound 的已接受意图与 checkpoint 标 discarded，path 截断，branch+1，重写文件。 */
  discardFromRound(targetRound) {
    const at = Date.now();
    let intents = 0;
    let checkpoints = 0;
    let roundFinals = 0;
    for (const r of this.rows) {
      if (r.discarded) continue;
      if (r.kind === 'intent' && r.accepted && r.round >= targetRound) {
        r.discarded = true; r.discardedByRollbackTo = targetRound; r.discardedAt = at; intents++;
      } else if (r.kind === 'checkpoint' && r.round >= targetRound) {
        r.discarded = true; r.discardedByRollbackTo = targetRound; r.discardedAt = at; checkpoints++;
      } else if (r.kind === 'roundFinal' && r.round >= targetRound) {
        r.discarded = true; r.discardedByRollbackTo = targetRound; r.discardedAt = at; roundFinals++;
      }
    }
    this.path = this.path.filter((r) => r.round < targetRound);
    this.branch++;
    this.rewrite();
    return { discardedIntents: intents, discardedCheckpoints: checkpoints, discardedRoundFinals: roundFinals };
  }

  event(row) {
    const full = { schema: SCHEMA, attempt: this.attempt, branch: this.branch, player: this.meta.player ?? null, at: Date.now(), ...row };
    this.rows.push(full);
    this.append(full);
    return full;
  }

  finish(summary, info = {}) {
    if (this.finalized) return;
    this.finalized = true;
    const intents = this.rows.filter((r) => r.kind === 'intent');
    this.manifest.status = info.aborted ? 'aborted' : 'ended';
    this.manifest.endedAt = Date.now();
    if (info.aborted) this.manifest.abortedReason = info.reason || 'aborted';
    this.manifest.discarded = false;
    this.manifest.outcome = summary ?? null;
    this.manifest.final = info.final ?? null;
    this.manifest.counts = {
      intents: intents.length,
      accepted: intents.filter((r) => r.accepted).length,
      rejected: intents.filter((r) => !r.accepted).length,
      retainedSteps: this.path.length,
      discardedIntents: intents.filter((r) => r.accepted && r.discarded).length,
      checkpoints: this.rows.filter((r) => r.kind === 'checkpoint').length,
      roundFinals: this.rows.filter((r) => r.kind === 'roundFinal').length,
      roundFinalsRetained: this.rows.filter((r) => r.kind === 'roundFinal' && !r.discarded && !r.superseded).length,
      rollbacks: this.rows.filter((r) => r.kind === 'rollback' && r.status === 'ok').length,
      branch: this.branch,
    };
    writeJsonAtomic(this.manifestFile, this.manifest);
    try { fs.closeSync(this.fd); } catch { /* ignore */ }
  }
}

function nextAttempt(outDir, meta) {
  const dir = path.join(outDir, 'attempts');
  fs.mkdirSync(dir, { recursive: true });
  let n = 0;
  let fd = null;
  for (let i = 1; i < 100000; i++) {
    const file = path.join(dir, `attempt-${String(i).padStart(3, '0')}.jsonl`);
    try { fd = fs.openSync(file, 'wx'); n = i; break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (fd == null) throw new Error('browser-recorder: cannot allocate an attempt number');
  // 旧 attempt 一律 discarded：重开同 seed 新一局 = 新 attempt。
  for (let i = 1; i < n; i++) {
    const mf = path.join(dir, `attempt-${String(i).padStart(3, '0')}.manifest.json`);
    try {
      const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
      if (!j.discarded) {
        j.discarded = true; j.discardedAt = Date.now(); j.supersededBy = n;
        writeJsonAtomic(mf, j);
      }
    } catch { /* 没有 manifest 的 attempt 忽略 */ }
  }
  return new AttemptRecorder(dir, n, meta, fd);
}

// ---- 回退重放 ----------------------------------------------------------------------------------------------

/** 重放时跳过的不改变持久状态的 g.* 消息。 */
const SKIP_TYPES = new Set(['g.emote', 'g.watch', 'g.peek', 'g.unitStats', 'g.bandFocus', 'g.pause']);
/** 前缀里出现就拒绝回退的消息（它们让引擎以后台 bot/离开/测试的方式接管，实时性无法复现）。 */
const FORBID_TYPES = new Set(['g.autoplay', 'g.leave', 'g.test']);

/**
 * 重放内核：新建真正的 Match（虚拟时钟、服务端跑战斗），从 LOBBY 开始按 rows 顺序重放，最后推进到 targetRound 的第一个
 * 可交互边界（PREP / SP_DRAFT）。hooks.beforeStart(fresh, sched) 在 start() 之前调用；beforeIntent/afterIntent 见下；
 * afterStart(fresh, ps, sched) 在 start() 之后、第一个意图之前调用。任何失败都会 dispose 并抛错。
 */
function replayCore({ baseOpts, startedAt, rows, targetRound, label = 'replay', beforeStart = null, afterStart = null, beforeIntent = null, afterIntent = null }) {
  const sched = new PacedScheduler({ start: startedAt, instantCombat: true });
  let ended = null;
  const fresh = new InnerMatch({
    ...baseOpts,
    scheduler: sched,
    clientCombat: false,             // 服务端跑战斗（虚拟时间下立即结算）；换上线后再恢复 client 模式
    verify: 'off',
    send: () => true,
    broadcast: () => {},
    onEnd: (summary) => { ended = summary; },
  });
  try {
    if (beforeStart) beforeStart(fresh, sched);
    fresh.start();
    const ps = [...fresh.players.values()].find((p) => !p.isBot);
    if (!ps) throw new Error(`${label}: no human seat`);
    if (afterStart) afterStart(fresh, ps, sched);
    let pumped = 0;
    const budget = () => { if (++pumped > MAX_PUMP) throw new Error(`${label}: callback budget exceeded`); };
    for (const row of rows) {
      const msg = row.msg;
      if (!msg || typeof msg.t !== 'string') throw new Error(`${label}: intent row without msg (round ${row.round})`);
      if (FORBID_TYPES.has(row.t)) throw new Error(`${label}: ${row.t} in the prefix — replay unavailable`);
      while (!(fresh.round === row.round && fresh.phase === row.phase)) {
        if (fresh.ended || fresh.disposed || ended) throw new Error(`${label} ended before ${row.t} @R${row.round} ${row.phase} (now R${fresh.round} ${fresh.phase})`);
        if (!sched.runNext()) throw new Error(`${label} stalled before ${row.t} @R${row.round} ${row.phase} (now R${fresh.round} ${fresh.phase})`);
        budget();
      }
      let ctx = null;
      if (beforeIntent) ctx = beforeIntent(row, fresh, ps, sched);
      if (SKIP_TYPES.has(row.t)) continue;
      const res = fresh._handle(ps, msg);
      if (res && typeof res === 'object' && res.error) {
        const err = new Error(`${label} rejected ${row.t} @R${row.round} ${row.phase}: ${res.error}${res.detail ? ` (${res.detail})` : ''}`);
        err.replayResult = res;
        err.replayRow = row;
        throw err;
      }
      if (afterIntent) afterIntent(row, fresh, ps, res, ctx);
    }
    const atBoundary = () => fresh.round === targetRound && (fresh.phase === PHASE.PREP || fresh.phase === PHASE.SP_DRAFT);
    while (!atBoundary()) {
      if (fresh.ended || fresh.disposed || ended) throw new Error(`${label} ended before round ${targetRound} (now R${fresh.round} ${fresh.phase})`);
      if (!sched.runNext()) throw new Error(`${label} stalled before round ${targetRound} (now R${fresh.round} ${fresh.phase})`);
      budget();
    }
    return { fresh, sched, ps };
  } catch (e) {
    try { fresh.dispose(); } catch { /* ignore */ }
    try { sched.dispose(); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 重建第 targetRound 回合开始（第一个可交互边界）的 Match。返回 { fresh, sched, replayMs }。
 * 任何重放失败（意图被拒 / 引擎结束 / 等不到边界）都抛错；调用方不得改动 live。
 */
export function replayToRound(baseOpts, rec, targetRound) {
  const t0 = Date.now();
  // 虚拟时钟从该 attempt 首次开局时刻起（只影响 sched.now 与 deadline；未限时阶段的 deadline=0）。
  const intents = rec.path.filter((r) => r.accepted && !r.discarded && r.round < targetRound);
  const built = replayCore({ baseOpts, startedAt: rec.meta.startedAt || t0, rows: intents, targetRound, label: 'replay' });
  return { fresh: built.fresh, sched: built.sched, replayMs: Date.now() - t0 };
}

// ---- 断点续跑（从旧 attempt 的某个 checkpoint 接着打） ------------------------------------------------------

const attemptName = (n) => `attempt-${String(n).padStart(3, '0')}`;

/** 读 attempt JSONL：录制器可能正在追加，末尾不完整的一行忽略（与 browser-recorder-digest.selftest 同口径）。 */
export function readAttemptRows(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    try { rows.push(JSON.parse(line)); }
    catch (e) { if (i === lines.length - 1) break; throw e; }
  }
  return rows;
}

/**
 * 读取并校验「续跑来源」attempt（只读）：保留路径（accepted && !discarded 的 intents）必须 step 连续；
 * 目标回合必须有未被丢弃的 checkpoint（PREP / SP_DRAFT 边界）；前缀 = 保留路径上 round < targetRound 的全部意图。
 */
export function inspectResumeSource(outDir, fromAttempt, targetRound) {
  if (!Number.isInteger(fromAttempt) || fromAttempt < 1) throw new Error(`resume: attempt must be a positive integer (got ${fromAttempt})`);
  if (!Number.isInteger(targetRound) || targetRound < 1) throw new Error(`resume: round must be a positive integer (got ${targetRound})`);
  const dir = path.join(outDir, 'attempts');
  const name = attemptName(fromAttempt);
  const file = path.join(dir, `${name}.jsonl`);
  const manifestFile = path.join(dir, `${name}.manifest.json`);
  if (!fs.existsSync(file)) throw new Error(`resume: ${file} does not exist`);
  if (!fs.existsSync(manifestFile)) throw new Error(`resume: ${manifestFile} does not exist`);
  const rows = readAttemptRows(file);
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')); }
  catch (e) { throw new Error(`resume: cannot parse ${manifestFile}: ${String((e && e.message) || e)}`); }
  if (!rows.length) throw new Error(`resume: ${file} has no rows`);
  const pathRows = rows.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((a, b) => a.step - b.step);
  for (let i = 0; i < pathRows.length; i++) {
    if (pathRows[i].step !== i) throw new Error(`resume: ${name}: retained path has a step gap at ${i} (step ${pathRows[i].step})`);
  }
  const checkpoints = rows.filter((r) => r.kind === 'checkpoint' && !r.discarded && r.digest);
  const expected = checkpoints.find((r) => r.round === targetRound);
  if (!expected) {
    const have = [...new Set(checkpoints.map((r) => r.round))].sort((a, b) => a - b);
    throw new Error(`resume: ${name} has no retained checkpoint for round ${targetRound} (retained checkpoint rounds: ${have.join(',') || 'none'})`);
  }
  if (expected.phase !== PHASE.PREP && expected.phase !== PHASE.SP_DRAFT) {
    throw new Error(`resume: ${name} R${targetRound} checkpoint is ${expected.phase}, not an interactive boundary (PREP / SP_DRAFT)`);
  }
  if (!expected.state || typeof expected.state !== 'object') throw new Error(`resume: ${name} R${targetRound} checkpoint has no state; a resume cannot be verified against it`);
  const prefixRows = pathRows.filter((r) => r.round < targetRound);
  for (let i = 0; i < prefixRows.length; i++) {
    if (prefixRows[i].step !== i) throw new Error(`resume: ${name}: retained intents before round ${targetRound} are not a prefix of the retained path (step ${prefixRows[i].step} at index ${i})`);
  }
  const after = pathRows.slice(prefixRows.length).find((r) => r.round < targetRound);
  if (after) throw new Error(`resume: ${name}: round < ${targetRound} intent after the prefix (step ${after.step})`);
  const forbidden = prefixRows.find((r) => FORBID_TYPES.has(r.t));
  if (forbidden) throw new Error(`resume: ${name}: ${forbidden.t} in the retained prefix (step ${forbidden.step}) — cannot be replayed`);
  const recordedPid = (expected.state && expected.state.playerId)
    || (pathRows[0] && pathRows[0].state && pathRows[0].state.playerId) || null;
  if (!recordedPid) throw new Error(`resume: ${name}: cannot determine the recorded human seat (state.playerId missing)`);
  return {
    attempt: fromAttempt, round: targetRound, file, manifestFile, rows, manifest, pathRows, prefixRows, expected, recordedPid,
    maxCheckpointRound: checkpoints.reduce((mx, r) => Math.max(mx, r.round || 0), 0),
    prefixSteps: prefixRows.length,
    droppedSteps: pathRows.length - prefixRows.length,
  };
}

/**
 * 续跑校验用的快照：checkpoint 的 digest 把座位 playerId（进程内会话标识）算进 view；续跑的新座位是新会话的新 playerId。
 * 只把 actual.view.playerId 替换成录制时的 playerId 并重算规范化 digest（其余字段一律原样），再交给 compareCheckpoint：
 * 旧算法 checkpoint 仍走 legacy 兼容（仅忽略 stats.dmgDealt 的 ±1），新算法 checkpoint 仍要求 digest 逐字符串相等。
 */
export function normalizeResumeSnapshot(snap, recordedPlayerId) {
  if (!snap || typeof snap !== 'object' || !snap.view || typeof snap.view !== 'object' || !snap.extra || recordedPlayerId == null) return snap;
  const view = snap.view.playerId === recordedPlayerId ? snap.view : { ...snap.view, playerId: recordedPlayerId };
  return { ...snap, view, digest: sha256(stableStringify({ view: canonicalView(view), ...snap.extra })) };
}
export function compareResumeCheckpoint(expected, actual, recordedPlayerId) {
  return compareCheckpoint(expected, normalizeResumeSnapshot(actual, recordedPlayerId));
}

/**
 * 用旧 attempt 的保留前缀（round < targetRound）重建目标回合的第一个可交互边界，并对照其 checkpoint 校验：
 *   - 每一步意图前的快照都与旧 intent 行的 digest 一致（旧行按 compareCheckpoint 兼容旧算法；新行严格相等）；
 *   - 边界快照与旧 checkpoint 一致（仅把座位 playerId 归一成录制时的值，见 compareResumeCheckpoint）；
 *   - 同时捕获「新 attempt 的前缀」事件：每个回合边界 checkpoint、每条意图（意图前 canonical digest + state + obs）、
 *     以及 g.ready(ready=true) 之后派生的 roundFinal，全部来自这次重放（状态/摘要/座位 playerId 自洽）。
 * 任何失败都会 dispose 并抛错，不写任何文件。成功返回 { fresh, sched, events, snapshot, compare, ... }。
 */
export function prepareResumeAttempt({ source, baseOpts, obs = envObs() }) {
  const t0 = Date.now();
  const targetRound = source.round;
  const expected = source.expected;
  const recordedPid = source.recordedPid;
  const seats = Array.isArray(baseOpts.seats) ? baseOpts.seats.filter(Boolean) : [];
  const humans = seats.filter((s) => !s.isBot).length;
  const bots = seats.filter((s) => s.isBot).length;
  if (!(humans === 1 && bots === 0)) {
    throw new Error(`resume: needs exactly one human seat and no bots (got ${humans} human, ${bots} bot) — create a coop room with one seat and no AI teammates`);
  }
  if (baseOpts.mode !== 'coop' || (baseOpts.modeId || '') !== 'mode_multi_abyss' || (baseOpts.version || '') !== 'act3autochess@V3_1_1') {
    throw new Error(`resume: needs coop / mode_multi_abyss / act3autochess@V3_1_1 (got ${baseOpts.mode} / ${baseOpts.modeId} / ${baseOpts.version})`);
  }
  const events = [];
  const patches = [];
  const atByBoundary = new Map();
  for (const r of source.rows) {
    if (r.kind === 'checkpoint' && !r.discarded && r.digest) {
      const k = `${r.round}|${r.phase}`;
      if (!atByBoundary.has(k)) atByBoundary.set(k, r.at ?? null);
    }
  }
  let psCap = null;
  let lastKey = null;
  let capturing = true;
  // 与 live 录制器的 _hook 同口径：在 enterPrep / enterSpDraft 返回之后拍快照，每个 (round|phase) 只拍一次。
  const captureBoundary = (fresh, ps) => {
    if (!capturing || !ps) return;
    const r = fresh.round;
    const ph = fresh.phase;
    if (!(r >= 1) || r >= targetRound) return;
    if (ph !== PHASE.PREP && ph !== PHASE.SP_DRAFT) return;
    const key = `${r}|${ph}`;
    if (key === lastKey) return;
    lastKey = key;
    const snap = snapshotState(fresh, ps);
    events.push({ kind: 'checkpoint', round: r, phase: ph, at: atByBoundary.get(key) ?? null, snapshot: snap });
  };
  let built;
  built = replayCore({
    baseOpts, startedAt: Number(source.manifest.startedAt) || t0, rows: source.prefixRows, targetRound, label: 'resume',
    beforeStart(fresh) {
      for (const name of ['enterPrep', 'enterSpDraft']) {
        const orig = fresh[name];
        if (typeof orig !== 'function') continue;
        patches.push([name, orig]);
        fresh[name] = function patchedCapture(...args) {
          const out = orig.apply(this, args);
          try { captureBoundary(this, psCap); } catch { /* 录制失败不影响引擎 */ }
          return out;
        };
      }
    },
    afterStart(fresh, ps) { psCap = ps; },
    beforeIntent(row, fresh, ps) {
      const snap = snapshotState(fresh, ps);
      // 前缀每一步也必须能从 R1 重放出来：旧行按旧算法兼容 ±1 dmgDealt，新行按规范化 digest 严格相等。
      if (row.digest && (row.state || row.digestAlgo === DIGEST_ALGO)) {
        const cmpRow = compareResumeCheckpoint(row, snap, recordedPid);
        if (!cmpRow.ok) {
          const e = new Error(`resume: prefix intent at step ${row.step} (${row.t} @R${row.round} ${row.phase}) does not replay: expected ${row.digest}, got ${snap.digest}`);
          e.resumeCompare = cmpRow;
          e.replayRow = row;
          throw e;
        }
      }
      const ob = obs ? encodeObs(fresh, ps) : { obs: null, obsError: null, skipped: true };
      const ev = {
        kind: 'intent', src: row, snapshot: snap, obs: ob,
        roundFinal: row.t === 'g.ready' && row.msg && row.msg.ready === true && snap.view && snap.view.ready !== true,
      };
      events.push(ev);
      return ev;
    },
  });
  capturing = false;
  const fresh = built.fresh;
  for (const [name] of patches) { try { delete fresh[name]; } catch { /* ignore */ } }
  try {
    if (!(fresh.round === targetRound && fresh.phase === expected.phase)) {
      throw new Error(`resume: replay reached R${fresh.round} ${fresh.phase}, expected R${targetRound} ${expected.phase}`);
    }
    const snap = snapshotState(fresh, built.ps);
    const cmp = compareResumeCheckpoint(expected, snap, recordedPid);
    if (!cmp.ok) {
      const norm = normalizeResumeSnapshot(snap, recordedPid);
      const diff = [];
      for (const k of new Set([...Object.keys(expected.state || {}), ...Object.keys(norm.view || {})])) {
        if (stableStringify(expected.state?.[k]) !== stableStringify(norm.view?.[k])) diff.push(k);
      }
      const err = new Error(
        `resume checkpoint mismatch at R${targetRound} ${expected.phase}: expected digest ${expected.digest}, replayed digest ${snap.digest}`
        + `${cmp.legacy ? ' (legacy checkpoint compat)' : ''}; view keys differing: ${diff.join(',') || '(none)'}; `
        + `canonicalViewEqual=${cmp.canonicalViewEqual} summaryEqual=${cmp.summaryEqual} legacyDigestEqual=${cmp.legacyDigestEqual}`,
      );
      err.resumeCompare = cmp; err.diffKeys = diff; err.expectedDigest = expected.digest; err.actualDigest = snap.digest;
      throw err;
    }
    const counts = {
      checkpoints: events.filter((e) => e.kind === 'checkpoint').length,
      intents: events.filter((e) => e.kind === 'intent').length,
      roundFinals: events.filter((e) => e.kind === 'intent' && e.roundFinal).length,
    };
    return {
      fresh, sched: built.sched, events, snapshot: snap, compare: cmp, expected, recordedPid, newPlayerId: built.ps.playerId,
      targetRound, targetPhase: expected.phase, replayMs: Date.now() - t0, prefixSteps: source.prefixSteps,
      droppedSteps: source.droppedSteps, counts,
    };
  } catch (e) {
    try { fresh.dispose(); } catch { /* ignore */ }
    try { built.sched.dispose(); } catch { /* ignore */ }
    throw e;
  }
}

/**
 * 把续跑时捕获的前缀事件写进新的 attempt（attempt/branch/step 重编号）。行布局与 live 录制器一致：
 * checkpoint（canonical v2 digest）、intent（意图前 canonical digest/state/obs、replayable、step 0..n-1）、
 * g.ready 之后的 roundFinal（由新的重放 state 派生，roundStartRef 指向新 attempt 的 checkpoint）。
 */
export function materializeResumePrefix(rec, prepared) {
  let checkpoints = 0;
  let roundFinals = 0;
  for (const ev of prepared.events) {
    if (ev.kind === 'checkpoint') {
      const s = ev.snapshot;
      const row = {
        schema: SCHEMA, kind: 'checkpoint', attempt: rec.attempt, branch: rec.branch, round: ev.round, phase: ev.phase,
        at: ev.at ?? Date.now(), digest: s.digest, digestAlgo: s.digestAlgo, summary: s.summary, state: s.view,
      };
      rec.rows.push(row);
      rec.append(row);
      checkpoints++;
    } else if (ev.kind === 'intent') {
      const src = ev.src;
      const snap = ev.snapshot;
      const row = {
        schema: SCHEMA, kind: 'intent', attempt: rec.attempt, branch: rec.branch, step: rec.path.length,
        round: src.round, phase: src.phase, at: src.at ?? Date.now(), t: src.msg.t, args: argsOf(src.msg), msg: cleanMsg(src.msg),
        accepted: true,
        replayable: !SKIP_TYPES.has(src.msg.t) && !FORBID_TYPES.has(src.msg.t),
        digest: snap.digest, digestAlgo: snap.digestAlgo, state: snap.view,
        ...(ev.obs && ev.obs.obs ? { obs: ev.obs.obs, obsSchema: ev.obs.obs.schema } : {}),
        ...(ev.obs && ev.obs.obsError ? { obsError: ev.obs.obsError } : {}),
      };
      rec.path.push(row);
      rec.rows.push(row);
      rec.append(row);
      if (ev.roundFinal) { rec.recordRoundFinal(row); roundFinals++; }
    }
  }
  return { steps: rec.path.length, checkpoints, roundFinals };
}

/** 下一个会被 nextAttempt() 分配的编号（只读扫描；与 nextAttempt 的找空位逻辑一致）。 */
export function peekNextAttempt(outDir) {
  const dir = path.join(outDir, 'attempts');
  for (let i = 1; i < 100000; i++) {
    if (!fs.existsSync(path.join(dir, `${attemptName(i)}.jsonl`))) return i;
  }
  return null;
}

/**
 * 启动前校验（browser-recorder-resume-check.mjs 调用）：用录制时的 playerId 重放旧 attempt 的保留前缀到目标边界，
 * compareCheckpoint 通过才返回摘要。只读：不改旧 attempt、不分配新 attempt、不占端口。失败抛错。
 */
export function preflightResume({ outDir, fromAttempt, targetRound, data, log }) {
  const source = inspectResumeSource(outDir, fromAttempt, targetRound);
  const manifest = source.manifest;
  const version = manifest.version || 'act3autochess@V3_1_1';
  const baseOpts = {
    roomCode: manifest.roomCode ?? null, mode: manifest.mode, difficulty: manifest.difficulty, modeId: manifest.modeId ?? null,
    aiPicksLast: false, seats: [{ seat: 0, playerId: source.recordedPid, name: 'reno', isBot: false, connected: true }],
    spectators: [], hostId: null, seed: Number(manifest.seed) >>> 0, matchNo: manifest.matchNo ?? 1, requireCs: false,
    version, data, log: log || { info() {}, debug() {}, warn() {}, error() {} }, now: Date.now,
  };
  const prepared = prepareResumeAttempt({ source, baseOpts, obs: false });
  try {
    const view = prepared.snapshot.view || {};
    return {
      ok: true, attempt: fromAttempt, round: targetRound, phase: prepared.targetPhase,
      matchedBy: prepared.compare.legacy ? 'legacy-canonical-view+summary+digest' : 'digest',
      legacyCheckpoint: prepared.compare.legacy, digestOk: true,
      canonicalViewEqual: prepared.compare.canonicalViewEqual, summaryEqual: prepared.compare.summaryEqual,
      legacyDigestEqual: prepared.compare.legacyDigestEqual,
      expectedDigest: source.expected.digest, actualDigest: prepared.snapshot.digest,
      expectedDmgDealt: source.expected.state?.stats?.dmgDealt ?? null, actualDmgDealt: view.stats?.dmgDealt ?? null,
      recordedPlayerId: source.recordedPid, prefixSteps: prepared.prefixSteps, prefixCheckpoints: prepared.counts.checkpoints,
      prefixRoundFinals: prepared.counts.roundFinals, droppedSteps: source.droppedSteps, replayMs: prepared.replayMs,
      nextAttempt: peekNextAttempt(outDir), seed: manifest.seed, version,
    };
  } finally {
    try { prepared.fresh.dispose(); } catch { /* ignore */ }
    try { prepared.sched.dispose(); } catch { /* ignore */ }
  }
}

// ---- 续跑请求（worker 进程环境变量；由启动器设置，fork 时继承） ------------------------------------------------

let resumeMode = 'idle'; // idle → done（本次进程已续跑）/ failed（失败后不再静默地退回 R1）
let resumeError = null;

/** 取一次续跑请求：只有进程里第一个 Match 消费它；没配 --resume-attempt 时恒为 null（行为与旧版一致）。 */
function takeResumeRequest() {
  if (resumeMode === 'done') return null;
  if (resumeMode === 'off') return null;
  if (resumeMode === 'failed') throw resumeError;
  const aRaw = String(process.env.SP_REC_RESUME_ATTEMPT ?? '').trim();
  const rRaw = String(process.env.SP_REC_RESUME_ROUND ?? '').trim();
  if (!aRaw && !rRaw) { resumeMode = 'off'; return null; }
  const attempt = Number(aRaw);
  const round = Number(rRaw);
  if (!(Number.isInteger(attempt) && attempt >= 1 && Number.isInteger(round) && round >= 1)) {
    resumeError = new Error(`resume: SP_REC_RESUME_ATTEMPT=${JSON.stringify(aRaw)} / SP_REC_RESUME_ROUND=${JSON.stringify(rRaw)} are not positive integers`);
    resumeMode = 'failed';
    throw resumeError;
  }
  return { attempt, round };
}

// ---- 外观 -------------------------------------------------------------------------------------------------

// 注意：'start' 不在这里 —— 续跑实例需要自定义首帧同步（见 class Match 的 start()）。
const DELEGATE = [
  'setLoadout', 'setSkins', 'setHost', 'requestSetupReroll', 'cancelSetupReroll', 'aiHandoverView',
  'acceptAiHandover', 'onDisconnect', 'onReconnect', 'onLeave', 'addSpectator', 'removeSpectator',
];

/** entry.js 构造并持有的对象：身份稳定，内部实例可以因回合级回退而替换。 */
export class Match {
  constructor(opts) {
    this._opts = opts;
    this._out = envOut();
    this._inner = null;
    this._lastCheckpointKey = null;
    this._endedSummary = undefined;
    this._needsResumeSync = false;
    this._resumeInfo = null;
    const seed = (Number(opts.seed) >>> 0) || 1;
    const seatList = Array.isArray(opts.seats) ? opts.seats.filter(Boolean) : [];
    const humanSeat = seatList.find((s) => !s.isBot) || null;
    const roomMap = readRoomMap(this._out, opts.roomCode ?? null);
    const player = (roomMap && typeof roomMap.player === 'string' && roomMap.player.trim())
      ? roomMap.player.trim() : envPlayer();
    const meta = {
      seed, version: opts.version || 'act2autochess', mode: opts.mode, difficulty: opts.difficulty, modeId: opts.modeId || null,
      roomCode: opts.roomCode ?? null, matchNo: opts.matchNo ?? null, startedAt: Date.now(), pid: process.pid,
      player, playerId: humanSeat ? humanSeat.playerId ?? null : null, playerName: humanSeat ? humanSeat.name ?? null : null,
      playerSource: roomMap && roomMap.player ? (roomMap.playerSource || 'room-map') : (envPlayer() ? 'env' : null),
    };
    this._meta = meta;
    this._rec = null;
    // 回合级回退 / 断点续跑只对目标配置（单人类座位、无 AI 队友、coop1:ABYSS、第三期下半）开放并验证过。
    const seats = Array.isArray(opts.seats) ? opts.seats.filter(Boolean) : [];
    const humans = seats.filter((s) => !s.isBot).length;
    const bots = seats.filter((s) => s.isBot).length;
    this._supported = humans === 1 && bots === 0 && opts.mode === 'coop' && (opts.modeId || '') === 'mode_multi_abyss'
      && (opts.version || '') === 'act3autochess@V3_1_1';

    this._onEndWrapped = (summary) => {
      this._endedSummary = summary;
      try {
        const inner = this._inner;
        this._rec?.finish(summary, { final: inner ? { round: inner.round, phase: inner.phase } : null });
      } catch { /* 录制失败不能影响对局结束 */ }
      try { return opts.onEnd?.(summary); } catch (e) { throw e; }
    };

    // 续跑请求：优先用启动器写进房间映射的 runtime resume（远程 dock /__rec/resume）；否则才是 CLI 的
    // --resume-attempt（SP_REC_RESUME_* 环境变量，只在进程第一次匹配消费）。都没有时从 R1 新建。
    const mapResume = roomMap && roomMap.resume && Number.isInteger(roomMap.resume.attempt) && Number.isInteger(roomMap.resume.round)
      && roomMap.resume.attempt >= 1 && roomMap.resume.round >= 1
      ? { attempt: roomMap.resume.attempt, round: roomMap.resume.round } : null;
    const resumeReq = mapResume || (this._out ? takeResumeRequest() : null);
    const inner = new InnerMatch({ ...opts, onEnd: this._onEndWrapped });
    if (!resumeReq) {
      this._rec = this._out ? nextAttempt(this._out, meta) : null;
      this._activate(inner);
      return;
    }
    this._startResume(resumeReq, opts, inner, { runtime: !!mapResume });
  }

  /**
   * 断点续跑：重放旧 attempt 的保留前缀到目标回合的第一个可交互边界，compareCheckpoint 校验通过之后才分配新 attempt、
   * 写入重放前缀（目标回合之前的 checkpoint / intent / roundFinal，全部是这次重放产生的 canonical v2 行，座位 playerId
   * 是新会话的），并把重放实例换成 live 内部实例。校验失败直接抛错（失败后本进程不再静默退回 R1）。
   */
  _startResume(resumeReq, opts, inner, { runtime = false } = {}) {
    let prepared = null;
    let adopted = false;
    try {
      const source = inspectResumeSource(this._out, resumeReq.attempt, resumeReq.round);
      const m = source.manifest;
      const mismatch = [];
      if ((Number(m.seed) >>> 0) !== this._meta.seed) mismatch.push(`seed ${m.seed} != ${this._meta.seed}`);
      if ((m.version || '') !== (opts.version || '')) mismatch.push(`version ${m.version} != ${opts.version}`);
      if ((m.mode || '') !== (opts.mode || '')) mismatch.push(`mode ${m.mode} != ${opts.mode}`);
      if ((m.difficulty || '') !== (opts.difficulty || '')) mismatch.push(`difficulty ${m.difficulty} != ${opts.difficulty}`);
      if ((m.modeId || '') !== (opts.modeId || '')) mismatch.push(`modeId ${m.modeId} != ${opts.modeId}`);
      if (!this._supported) mismatch.push('resume supports only coop1:ABYSS (one human seat, no AI teammates) on act3autochess@V3_1_1');
      if (mismatch.length) {
        const e = new Error(`resume target mismatch (create the room exactly like the recording: coop / ABYSS / one seat / no AI): ${mismatch.join('; ')}`);
        e.resumeRetryable = true;
        throw e;
      }
      prepared = prepareResumeAttempt({ source, baseOpts: opts });
      const rec = nextAttempt(this._out, this._meta);
      this._rec = rec;
      const written = materializeResumePrefix(rec, prepared);
      const fresh = prepared.fresh;
      // 恢复 live 行为（与 rollbackToRound 的换实例同口径）：回调、clientCombat、verify、slice 预算、opts
      fresh.sendFn = opts.send;
      fresh.broadcastFn = opts.broadcast;
      fresh.onEndFn = this._onEndWrapped;
      fresh.opts = { ...opts, onEnd: this._onEndWrapped };
      fresh.clientCombat = inner.clientCombat;
      fresh.verifyMode = inner.verifyMode;
      fresh.botSliceMs = inner.botSliceMs;
      fresh.headlessSliceMs = inner.headlessSliceMs;
      try { inner.dispose(); } catch { /* ignore */ }
      // 虚拟时钟 → 真实计时器（与回退相同：未到期 timer 的 due 平移到「现在 + 剩余」，deadline 保留剩余时间）。
      const oldVirtualNow = prepared.sched.t;
      const resumedAt = Date.now();
      prepared.sched.resume(resumedAt);
      if (fresh.deadline) fresh.deadline = resumedAt + Math.max(0, fresh.deadline - oldVirtualNow);
      // 重放的虚拟时钟可能领先墙钟：public 的节流起点按墙钟重新算（start() 里还会立即 flush(true) 一次）。
      fresh._lastPubAt = -Infinity;
      fresh._pubTimer = null;
      this._activate(fresh);
      adopted = true;
      // 新分支在目标边界的 checkpoint（canonical v2、新座位 playerId）
      this._checkpoint(fresh);
      const cpNew = rec.canonicalCheckpoint(resumeReq.round);
      const info = {
        fromAttempt: source.attempt, round: source.round, phase: source.expected.phase,
        sourceDigest: source.expected.digest, replayDigest: prepared.snapshot.digest,
        newCheckpointDigest: cpNew ? cpNew.digest : null,
        matchedBy: prepared.compare.legacy ? 'legacy-canonical-view+summary+digest' : 'digest',
        legacyCheckpoint: prepared.compare.legacy, canonicalViewEqual: prepared.compare.canonicalViewEqual,
        summaryEqual: prepared.compare.summaryEqual, legacyDigestEqual: prepared.compare.legacyDigestEqual,
        recordedPlayerId: prepared.recordedPid, newPlayerId: prepared.newPlayerId,
        expectedDmgDealt: source.expected.state?.stats?.dmgDealt ?? null, actualDmgDealt: prepared.snapshot.view?.stats?.dmgDealt ?? null,
        prefixSteps: written.steps, prefixCheckpoints: written.checkpoints, prefixRoundFinals: written.roundFinals,
        droppedSteps: source.droppedSteps, replayMs: prepared.replayMs, resumedAt,
      };
      rec.event({ kind: 'resume', status: 'ok', ...info });
      rec.manifest.resume = {
        fromAttempt: info.fromAttempt, round: info.round, phase: info.phase, sourceDigest: info.sourceDigest,
        replayDigest: info.replayDigest, newCheckpointDigest: info.newCheckpointDigest, matchedBy: info.matchedBy,
        legacyCheckpoint: info.legacyCheckpoint, prefixSteps: info.prefixSteps, prefixCheckpoints: info.prefixCheckpoints,
        prefixRoundFinals: info.prefixRoundFinals, replayMs: info.replayMs, resumedAt,
      };
      writeJsonAtomic(rec.manifestFile, rec.manifest);
      // nextAttempt 已把旧 attempt 的 manifest 标 discarded + supersededBy；这里补上续跑来源信息（旧 JSONL 一字不动）。
      try {
        const old = JSON.parse(fs.readFileSync(source.manifestFile, 'utf8'));
        old.discarded = true;
        old.supersededBy = rec.attempt;
        old.resumedBy = rec.attempt;
        old.resumeRound = source.round;
        old.resumedAt = resumedAt;
        writeJsonAtomic(source.manifestFile, old);
      } catch { /* 旧 manifest 补注失败不影响续跑 */ }
      this._needsResumeSync = true;
      this._resumeInfo = info;
      prepared = null; // 所有权已交给 this._inner
      if (!runtime) resumeMode = 'done';
    } catch (e) {
      if (prepared && !adopted) {
        try { prepared.fresh.dispose(); } catch { /* ignore */ }
        try { prepared.sched.dispose(); } catch { /* ignore */ }
      }
      try { inner.dispose(); } catch { /* ignore */ }
      if (!e.resumeRetryable && !runtime) { resumeMode = 'failed'; resumeError = e; }
      throw e;
    }
  }

  /**
   * entry.js 在构造之后立刻调用 start()。续跑实例在构造期间已经 start 过并重放到目标边界（R13 PREP 等），
   * 这里不再调用 inner.start()（它只在 LOBBY 生效），而是像正常 start() 一样把首帧 m.public（广播）+ 每个在线人类
   * 的 m.private（单播；_lastPriv 清空强制重发）推给浏览器。
   */
  start() {
    const inner = this._inner;
    if (!inner) return undefined;
    if (this._needsResumeSync) {
      this._needsResumeSync = false;
      if (!inner.ended && !inner.disposed) {
        try {
          inner.markPublic();
          for (const p of inner.players.values()) {
            if (p.isBot || p.left || !p.connected) continue;
            p._lastPriv = null;
            inner.markPrivate(p);
          }
          inner.flush(true);
        } catch { /* 下一帧/重连会再推 */ }
      }
      return undefined;
    }
    return inner.start();
  }
  /** 挂 checkpoint hook 与 finish 后的状态同步（只在 live 实例上调用）。 */
  _hook(inner) {
    if (inner.__recHooked) return;
    inner.__recHooked = true;
    const self = this;
    // 「AI 推荐」浮层的开关（只在 recorder 启动的对局里）：m.public 多一个 recorder:true，客户端据此才去读
    // /__rec/cardprob；normal 对局的 public 形状不变。放在 publicView 上而不是 privateView 上，录制/回退摘要
    // （snapshotState 读 privateView）不受影响。
    if (typeof inner.publicView === 'function' && !inner.__recPublicPatched) {
      inner.__recPublicPatched = true;
      const basePublicView = inner.publicView;
      inner.publicView = function recPublicView(...args) {
        const v = basePublicView.apply(this, args);
        return v && typeof v === 'object' ? { ...v, recorder: true } : v;
      };
    }
    for (const name of ['enterPrep', 'enterSpDraft']) {
      const orig = inner[name];
      if (typeof orig !== 'function') continue;
      inner[name] = function patchedEnter(...args) {
        const r = orig.apply(this, args);
        try { self._checkpoint(this); } catch { /* 录制失败不影响引擎 */ }
        return r;
      };
    }
  }

  _activate(inner) {
    this._inner = inner;
    this._lastCheckpointKey = null;
    this._hook(inner);
  }

  _checkpoint(inner) {
    const rec = this._rec;
    if (!rec) return;
    if (inner.phase !== PHASE.PREP && inner.phase !== PHASE.SP_DRAFT) return;
    if (!(inner.round >= 1)) return;
    const key = `${inner.round}|${inner.phase}|${rec.branch}`;
    if (this._lastCheckpointKey === key) return;
    const ps = [...inner.players.values()].find((p) => !p.isBot && !p.left);
    if (!ps) return;
    this._lastCheckpointKey = key;
    try { rec.checkpoint(inner, ps); } catch { /* ignore */ }
  }

  handle(playerId, msg) {
    const inner = this._inner;
    if (!inner) return { error: 'WRONG_PHASE', detail: 'no match' };
    const rec = this._rec;
    const ps = inner.players.get(playerId);
    if (rec && ps && !ps.isBot && typeof msg?.t === 'string' && msg.t.startsWith('g.')) {
      // 记录：意图前的 (round, phase, privateView, obs, digest) → 调用 → accepted/error
      const { row, res } = rec.recordIntent(inner, ps, msg, () => inner.handle(playerId, msg));
      // 准备前有效记录：Ready 从「未准备」变为「已准备」被接受时，把该 intent 的意图前局面派生为 roundFinal。
      try {
        if (row.accepted && row.t === 'g.ready' && row.args && row.args.ready && row.state && row.state.ready !== true) {
          rec.recordRoundFinal(row);
        }
      } catch { /* 派生记录失败不能影响对局 */ }
      return res;
    }
    return inner.handle(playerId, msg);
  }

  /** 控制页/测试用的当前录制状态。 */
  recInfo() {
    const inner = this._inner;
    const rec = this._rec;
    const rounds = rec ? rec.canonicalCheckpoints() : [];
    return {
      ok: true, schema: SCHEMA, outDir: this._out || null, attempt: rec?.attempt ?? null, seed: this._meta.seed,
      player: this._meta.player ?? null, playerId: this._meta.playerId ?? null, playerName: this._meta.playerName ?? null,
      version: this._meta.version, mode: this._meta.mode, difficulty: this._meta.difficulty, modeId: this._meta.modeId,
      roomCode: this._meta.roomCode, branch: rec?.branch ?? 0,
      round: inner?.round ?? 0, phase: inner?.phase ?? null, ended: !!inner?.ended, disposed: !!inner?.disposed,
      steps: rec?.path.length ?? 0, canRollback: !!inner && !inner.ended && !inner.disposed && (inner.phase === PHASE.PREP || inner.phase === PHASE.SP_DRAFT),
      rounds,
      intents: rec ? rec.rows.filter((r) => r.kind === 'intent').length : 0,
      rejected: rec ? rec.rows.filter((r) => r.kind === 'intent' && !r.accepted).length : 0,
      roundFinals: rec ? rec.rows.filter((r) => r.kind === 'roundFinal' && !r.discarded && !r.superseded).length : 0,
      // 断点续跑：本 attempt 是从哪个旧 attempt 的哪一回合边界重放来的（正常对局为 null）
      resumedFrom: this._resumeInfo ? {
        attempt: this._resumeInfo.fromAttempt, round: this._resumeInfo.round, phase: this._resumeInfo.phase,
        matchedBy: this._resumeInfo.matchedBy, legacyCheckpoint: this._resumeInfo.legacyCheckpoint,
        prefixSteps: this._resumeInfo.prefixSteps, prefixCheckpoints: this._resumeInfo.prefixCheckpoints,
        prefixRoundFinals: this._resumeInfo.prefixRoundFinals, newCheckpointDigest: this._resumeInfo.newCheckpointDigest,
      } : null,
    };
  }

  /**
   * 「AI 推荐率」：当前人类座位商店的 unit-score 打分 → softmax（tools/ai/rl/card-prob.mjs）。
   * 只读；与机器人购买用的是同一个 scoreShop/模型。由启动器 /__rec/cardprob 经 callMatch 调到这里。
   * 只在 PREP 有意义：其它阶段返回 ok:false reason:'phase'，前端不画角标。
   */
  recCardProb(opts = {}) {
    const inner = this._inner;
    if (!inner || inner.ended || inner.disposed) return { ok: false, schema: CARD_PROB_SCHEMA, reason: 'no-match' };
    if (inner.phase !== PHASE.PREP) {
      return { ok: false, schema: CARD_PROB_SCHEMA, reason: 'phase', round: inner.round ?? null, phase: inner.phase ?? null };
    }
    const ps = [...inner.players.values()].find((p) => !p.isBot && !p.left);
    if (!ps) return { ok: false, schema: CARD_PROB_SCHEMA, reason: 'no-seat' };
    try {
      return { ...shopPickProbabilities(inner, ps, { arm: opts?.arm || 'chess', temperature: opts?.temperature }), seat: ps.playerId ?? null };
    } catch (e) {
      // 打不了分不能影响录制或对局：把原因交给调用方，前端只是不画。
      return { ok: false, schema: CARD_PROB_SCHEMA, reason: 'score-failed', detail: String((e && e.message) || e).slice(0, 300) };
    }
  }

  /** 关闭前收尾：写 aborted manifest（含 counts）。之后不再落盘。 */
  recFinalize(reason = 'shutdown') {
    try {
      this._rec?.finish(null, { aborted: true, final: this._inner ? { round: this._inner.round, phase: this._inner.phase } : null, reason });
    } catch { /* ignore */ }
    return { ok: true };
  }

  /**
   * 远程版的「重开当前 seed / 换一个 seed / 输了直接开新局」：结束当前对局（若还在打），让 lobby 回到房间；
   * 启动器随后的 lobby.start(hostSession) 会用新的 seed 创建下一个 attempt。对局结果记为 reason:'abandoned'。
   * 只是 finish（不是 leave）：玩家仍留在房间与座位上，可以立刻开下一局。
   */
  recAbandon(reason = 'restart') {
    const inner = this._inner;
    if (!inner || inner.disposed) return { ok: true, ended: true, already: true };
    if (inner.ended) return { ok: true, ended: true, already: true, round: inner.round, phase: inner.phase };
    try {
      if (this._rec && !this._rec.finalized) {
        this._rec.event({ kind: 'abandon', status: 'ok', reason: String(reason || 'restart'), round: inner.round, phase: inner.phase });
      }
    } catch { /* ignore */ }
    try { inner.finish({ victory: false, hiddenCleared: false, reason: 'abandoned' }); }
    catch (e) { return { error: 'INTERNAL', detail: String((e && e.message) || e) }; }
    return { ok: true, ended: true, round: inner.round, phase: inner.phase, reason: String(reason || 'restart') };
  }

  /** 回合级回退：回到第 targetRound 回合的开始（第一个可交互边界），自动重放已确认前缀并校验 digest。 */
  rollbackToRound(targetRound) {
    const rec = this._rec;
    if (!rec) return { error: 'INTERNAL', detail: 'recorder is not writing (SP_REC_OUT unset)' };
    const live = this._inner;
    if (!live || live.disposed) return { error: 'WRONG_PHASE', detail: 'no running match' };
    if (live.ended) return { error: 'WRONG_PHASE', detail: 'match ended' };
    if (!this._supported) return { error: 'BAD_TARGET', detail: 'round rollback supports only coop1:ABYSS (single human seat, no AI teammates) on act3autochess@V3_1_1' };
    const target = Number(targetRound);
    if (!Number.isInteger(target) || target < 1) return { error: 'BAD_TARGET', detail: 'round must be an integer >= 1' };
    if (target > live.round) return { error: 'BAD_TARGET', detail: `round ${target} is ahead of the live round ${live.round}` };
    if (live.phase !== PHASE.PREP && live.phase !== PHASE.SP_DRAFT) {
      return { error: 'WRONG_PHASE', detail: `rollback is available in PREP or SP_DRAFT (live phase ${live.phase})` };
    }
    const expected = rec.canonicalCheckpoint(target);
    if (!expected) return { error: 'BAD_TARGET', detail: `no checkpoint for round ${target}` };
    const fromRound = live.round;
    const fromPhase = live.phase;
    const fromSteps = rec.path.length;
    let built = null;
    const failEvent = (fields) => {
      try { rec.event(fields); }
      catch { try { rec.event({ kind: 'rollback-failed', status: 'failed', targetRound: target, fromRound, fromPhase, reason: String(fields.reason || '').slice(0, 300) }); } catch { /* 录制失败不能影响对局 */ } }
    };
    try { built = replayToRound(this._opts, rec, target); }
    catch (e) {
      failEvent({ kind: 'rollback-failed', status: 'failed', targetRound: target, fromRound, fromPhase, reason: String((e && e.message) || e).slice(0, 600) });
      return { error: 'INTERNAL', detail: `replay failed: ${String((e && e.message) || e).slice(0, 300)}` };
    }
    const { fresh, sched, replayMs } = built;
    const ps = [...fresh.players.values()].find((p) => !p.isBot);
    let snap = null;
    try { snap = snapshotState(fresh, ps); }
    catch (e) {
      try { fresh.dispose(); } catch { /* ignore */ }
      try { sched.dispose(); } catch { /* ignore */ }
      failEvent({ kind: 'rollback-failed', status: 'failed', targetRound: target, fromRound, fromPhase, reason: `snapshot: ${String((e && e.message) || e).slice(0, 300)}` });
      return { error: 'INTERNAL', detail: 'replay state could not be snapshotted' };
    }
    const cmp = compareCheckpoint(expected, snap);
    if (!cmp.ok) {
      try { fresh.dispose(); } catch { /* ignore */ }
      try { sched.dispose(); } catch { /* ignore */ }
      failEvent({
        kind: 'rollback-failed', status: 'failed', targetRound: target, fromRound, fromPhase,
        expectedDigest: expected.digest, actualDigest: snap.digest, digestOk: false,
        legacyCheckpoint: cmp.legacy, expectedDigestAlgo: expected.digestAlgo ?? null, actualDigestAlgo: snap.digestAlgo,
        digestEqual: cmp.digestEqual, canonicalViewEqual: cmp.canonicalViewEqual,
        summaryEqual: cmp.summaryEqual, legacyDigestEqual: cmp.legacyDigestEqual,
        expectedDmgDealt: expected.state?.stats?.dmgDealt ?? null, actualDmgDealt: snap.view?.stats?.dmgDealt ?? null,
        expectedSummary: expected.summary ?? null, actualSummary: snap.summary,
        viewEqual: stableStringify(snap.view) === stableStringify(expected.state),
        expectedState: expected.state ?? null, actualState: snap.view, actualRng: snap.rng,
        // 诊断：回放实例与 live 在上一回合的战斗结果 / 战斗序号
        actualLastResults: fresh.lastResults ? [...fresh.lastResults.entries()] : null,
        liveLastResults: live.lastResults ? [...live.lastResults.entries()] : null,
        actualBattleSeq: fresh._battleSeq, liveBattleSeq: live._battleSeq,
        reason: cmp.legacy
          ? 'state mismatch between the live (legacy) checkpoint and the deterministic replay'
          : 'digest mismatch between the live checkpoint and the deterministic replay',
      });
      return {
        error: 'INTERNAL', detail: cmp.legacy ? 'replay state mismatch — live match kept' : 'replay digest mismatch — live match kept',
        digestOk: false, legacyCheckpoint: cmp.legacy, expectedDigest: expected.digest, actualDigest: snap.digest,
      };
    }

    // --- 校验通过：放弃当前分支 round ≥ target 的部分，换上新实例 ---
    const discarded = rec.discardFromRound(target);
    const old = this._inner;
    try { old.dispose(); } catch { /* ignore */ }

    // 恢复 live 行为：回调、clientCombat、verify、bot/headless slice 预算、opts
    const base = this._opts;
    fresh.sendFn = base.send;
    fresh.broadcastFn = base.broadcast;
    fresh.onEndFn = this._onEndWrapped;
    fresh.opts = { ...base, onEnd: this._onEndWrapped };
    fresh.clientCombat = old.clientCombat;
    fresh.verifyMode = old.verifyMode;
    fresh.botSliceMs = old.botSliceMs;
    fresh.headlessSliceMs = old.headlessSliceMs;

    // 虚拟时钟 → 真实计时器：未到期 timer 的 due 平移到「现在 + 剩余」，即回到该回合开始重新计时。
    const oldVirtualNow = sched.t;
    const resumedAt = Date.now();
    sched.resume(resumedAt);
    if (fresh.deadline) fresh.deadline = resumedAt + Math.max(0, fresh.deadline - oldVirtualNow);
    // 重放的虚拟时钟可能领先墙钟（战斗按游戏时长推进）：_lastPubAt 若还停在虚拟时刻，真实计时下的 m.public 会被
    // 节流到「未来」（回退后浏览器收不到后续 public）。换上线后按墙钟重新起算，下一次 flush 立即广播 public。
    fresh._lastPubAt = -Infinity;
    fresh._pubTimer = null;

    this._activate(fresh);
    // 新分支的边界 checkpoint（被丢弃的旧 checkpoint 已标 discarded）
    this._checkpoint(fresh);
    rec.event({
      kind: 'rollback', status: 'ok', targetRound: target, fromRound, fromPhase, resumedAt,
      retainedSteps: rec.path.length, discardedIntents: discarded.discardedIntents,
      discardedCheckpoints: discarded.discardedCheckpoints, discardedRoundFinals: discarded.discardedRoundFinals, fromSteps,
      expectedDigest: expected.digest, actualDigest: snap.digest,
      digestOk: true, matchedBy: cmp.legacy ? 'legacy-canonical-view+summary+digest' : 'digest',
      legacyCheckpoint: cmp.legacy, canonicalViewEqual: cmp.canonicalViewEqual, summaryEqual: cmp.summaryEqual,
      expectedDmgDealt: expected.state?.stats?.dmgDealt ?? null, actualDmgDealt: snap.view?.stats?.dmgDealt ?? null,
      boundaryRound: fresh.round, boundaryPhase: fresh.phase, replayMs,
    });

    // 通知浏览器：完整 public + private（及当前战场，如有——PREP/SP_DRAFT 下没有进行中的战斗）
    try {
      for (const p of fresh.players.values()) {
        if (p.isBot || p.left || !p.connected) continue;
        p._lastPriv = null;
        fresh._resync(p);
      }
    } catch { /* resync 失败由控制器提示 */ }

    return {
      ok: true, targetRound: target, round: fresh.round, phase: fresh.phase, branch: rec.branch, attempt: rec.attempt,
      retainedSteps: rec.path.length, discardedIntents: discarded.discardedIntents, discardedCheckpoints: discarded.discardedCheckpoints,
      discardedRoundFinals: discarded.discardedRoundFinals,
      digestOk: true, matchedBy: cmp.legacy ? 'legacy-canonical-view+summary+digest' : 'digest',
      legacyCheckpoint: cmp.legacy, expectedDigest: expected.digest, actualDigest: snap.digest, replayMs, resumedAt,
    };
  }

  dispose() {
    try {
      if (this._rec && !this._rec.finalized) {
        const inner = this._inner;
        this._rec.finish(null, { aborted: true, final: inner ? { round: inner.round, phase: inner.phase } : null });
      }
    } catch { /* ignore */ }
    try { this._inner?.dispose(); } catch { /* ignore */ }
  }
}

for (const name of DELEGATE) {
  Match.prototype[name] = function delegate(...args) {
    const fn = this._inner?.[name];
    return typeof fn === 'function' ? fn.apply(this._inner, args) : undefined;
  };
}

// entry.js 的 diag() / 其它读取的属性：转发到当前内部实例。
for (const prop of ['phase', 'round', 'ended', 'disposed', 'cs', 'vs', 'modeId', 'version', 'errorCount', 'errors', 'verifyStats',
  'simErrors', 'fields', 'players', 'order', 'seed', 'difficulty', 'roomCode', 'clientCombat', 'lastResultMsg', 'opts', 'scheduler']) {
  Object.defineProperty(Match.prototype, prop, { get() { return this._inner?.[prop]; }, configurable: true });
}

export default Match;
