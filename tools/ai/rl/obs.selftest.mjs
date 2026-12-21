#!/usr/bin/env node
// tools/ai/rl/obs.selftest.mjs — 观测编码的自检: 跑一局真实的对局(solo, 种子化 bot), 在休整期取快照, 断言
//   (1) 编码结果的形状(每条记录的字段 / 数组类型 / 数值有限且归一化)
//   (2) 词汇表顺序稳定(同一份数据两次构建逐项相同)
//   (3) 同一状态两次编码逐字节相同
//   (4) offer / effect / personalChoice 三类记录(自然对局不保证出现)也满足同一形状
//   (5) 规程(equipHand)下 temp 的隐藏队列只发数量, 不发身份
//   (6) placement 记录(候选级, 每个上阵棋子一条)的形状 / 落点 / 位移 / 确定性
//
// 用法: node tools/ai/rl/obs.selftest.mjs [--seed 1] [--round 5] [--difficulty HARD]
// 退出码 0 = 全部通过; 非 0 = 断言失败或对局本身出错.

import assert from 'node:assert/strict';
import { getData } from '../../../server/data.js';
import { Match } from '../../../server/match/Match.js';
import { boardOrder, FIELD, pieceDir } from '../../../server/match/board.js';
import { VirtualScheduler } from '../../../server/match/scheduler.js';
import { DIRS } from '../../../server/sim/dir.js';
import { officialModeId } from '../../../shared/versions.js';
import { AUX, AUX_DIM, GLOBAL_DIM, GLOBALS, KINDS, NUM_DIM, OFFER_NUMS, PLACEMENT_KIND, PLACE_NUMS, SCHEMA, ZONES, buildVocabulary, encodeObservation, encodePlacements, vocabIndexOf } from './obs.mjs';

// ---- 参数 ---------------------------------------------------------------------------------------------------

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const seed = Number(opt.seed) || 1;
const round = Math.max(1, Number(opt.round) || 5);
const difficulty = String(opt.difficulty || 'HARD').toUpperCase();

/** 数据表里定义的 id(这些 kind 的 id 必须命中词汇表). */
const TABLE_KINDS = new Set(['chess', 'item', 'token', 'bond', 'band', 'bounty', 'shopSlot', 'offer']);

// ---- 一局真实对局, 跑到目标休整期 ---------------------------------------------------------------------------

const quiet = { info() {}, debug() {}, warn() {}, error() {} };
const data = getData({ log: quiet });
const modeId = officialModeId(data.config, 'solo', difficulty);
assert.ok(modeId, `no solo mode for ${difficulty} in the current data version`);
const sched = new VirtualScheduler();
const errors = [];
const m = new Match({
  roomCode: 'OBS', mode: 'solo', difficulty: data.config.modes[modeId].difficulty, modeId,
  seats: [{ seat: 0, playerId: 'ai_0', name: 'AI-1', isBot: true, connected: true }],
  seed, data, log: { ...quiet, error: (...a) => errors.push(a.map(String).join(' ')) },
  scheduler: sched, botRehearsal: 0, send: () => true, broadcast: () => {}, onEnd: () => {},
});
const t0 = Date.now();
m.start();
const reached = sched.runUntil(() => m.phase === 'PREP' && m.round === round, { maxSteps: 3e6 });
const ms = Date.now() - t0;
assert.ok(reached, `the match did not reach PREP of round ${round} (phase ${m.phase}, round ${m.round})`);
assert.equal(errors.length, 0, `the match reported errors: ${errors.join(' | ')}`);
const ps = m.order[0];
const gd = ps.gd;

// ---- 断言用的校验器 -----------------------------------------------------------------------------------------

function validate(observation, label) {
  const { entities, globals } = observation;
  assert.ok(Array.isArray(entities) && entities.length > 0, `${label}: entities must be a non-empty array`);
  assert.ok(globals instanceof Float32Array, `${label}: globals must be a Float32Array`);
  assert.equal(globals.length, GLOBAL_DIM, `${label}: globals width`);
  for (let i = 0; i < GLOBAL_DIM; i++) {
    assert.ok(Number.isFinite(globals[i]), `${label}: globals[${GLOBALS[i]}] is not finite (${globals[i]})`);
    assert.ok(globals[i] >= -4 && globals[i] <= 4, `${label}: globals[${GLOBALS[i]}] out of [-4,4] (${globals[i]})`);
  }
  const perKind = new Map();
  for (const e of entities) {
    assert.deepEqual(Object.keys(e).sort(), ['aux', 'id', 'kind', 'nums', 'owner', 'zone'], `${label}: exactly the contract fields`);
    assert.ok(KINDS.includes(e.kind), `${label}: unknown kind ${e.kind}`);
    assert.ok(ZONES.includes(e.zone), `${label}: unknown zone ${e.zone}`);
    assert.equal(typeof e.id, 'string');
    assert.ok(e.id.length > 0, `${label}: id must be a non-empty vocabulary key`);
    assert.ok(Number.isInteger(e.owner) && e.owner >= 0, `${label}: owner is a seat index`);
    assert.ok(e.aux instanceof Int32Array, `${label}: aux is an Int32Array`);
    assert.equal(e.aux.length, AUX_DIM, `${label}: aux width`);
    assert.ok(e.nums instanceof Float32Array, `${label}: nums is a Float32Array`);
    assert.equal(e.nums.length, NUM_DIM, `${label}: nums width`);
    for (let i = 0; i < NUM_DIM; i++) {
      assert.ok(Number.isFinite(e.nums[i]), `${label}: ${e.kind}:${e.id} nums[${i}] is not finite (${e.nums[i]})`);
      assert.ok(e.nums[i] >= -4 && e.nums[i] <= 4, `${label}: ${e.kind}:${e.id} nums[${i}] out of [-4,4] (${e.nums[i]})`);
    }
    for (let i = 0; i < AUX_DIM; i++) assert.ok(Number.isInteger(e.aux[i]), `${label}: aux must be integers`);
    if (e.aux[AUX.host] >= 0) assert.ok(e.aux[AUX.host] < entities.length, `${label}: aux.host indexes into entities`);
    if (e.zone === 'board') {
      assert.ok(e.aux[AUX.row] >= 0 && e.aux[AUX.row] <= 3, `${label}: board rows are normalised to 0..3`);
      assert.ok(e.aux[AUX.col] >= 0 && e.aux[AUX.col] <= 8, `${label}: board cols are normalised to 0..8`);
      assert.ok(e.aux[AUX.dir] >= 0 && e.aux[AUX.dir] <= 3, `${label}: board pieces carry a facing`);
    }
    if (e.kind === 'item' && e.zone === 'stack') {
      assert.ok(e.aux[AUX.host] >= 0, `${label}: an equipped item points at its carrier`);
      assert.ok(['chess', 'token', 'item'].includes(entities[e.aux[AUX.host]].kind), `${label}: the carrier is a piece`);
    }
    perKind.set(e.kind, (perKind.get(e.kind) || 0) + 1);
  }
  return perKind;
}

/** 一个稳定的可比较串(用于确定性断言): 记录顺序 + 每个字段的数值. */
function describe(observation) {
  const parts = [`g:${Array.from(observation.globals).join(',')}`];
  for (const e of observation.entities) {
    parts.push(`${e.kind}|${e.id}|${e.zone}|${e.owner}|${Array.from(e.aux).join(',')}|${Array.from(e.nums, round3).join(',')}`);
  }
  return parts;
}

function round3(x) {
  return Math.round(x * 1000) / 1000;
}

// ---- 1. 形状 + 与状态本身对得上 -----------------------------------------------------------------------------

const obs = encodeObservation(m, ps);
const perKind = validate(obs, `PREP R${round}`);
assert.equal(GLOBALS.length, GLOBAL_DIM, 'the GLOBALS name table covers every channel');
assert.equal(new Set(GLOBALS).size, GLOBAL_DIM, 'the GLOBALS name table has no duplicate channel');
assert.equal(perKind.get('bond'), gd.bondIds.length, 'one bond record per bond in the data');
assert.equal(perKind.get('band'), 1, 'exactly one strategy record');
assert.equal(obs.entities.filter((e) => e.zone === 'board').length, ps.board.size, 'one board record per deployed piece');
assert.equal(obs.entities.filter((e) => e.zone === 'hand').length, ps.hand.filter(Boolean).length, 'one hand record per card in hand');
assert.equal(obs.entities.filter((e) => e.zone === 'shop').length, ps.shop.slots.filter(Boolean).length, 'one record per shop slot');

// ---- 2. 词汇表顺序稳定 + 数据表 id 不 OOV --------------------------------------------------------------------

const vocabA = buildVocabulary(m);
const vocabB = buildVocabulary(m);
assert.deepEqual(vocabA.entries, vocabB.entries, 'the vocabulary order must be stable across builds');
assert.equal(vocabA.entries.length, new Set(vocabA.entries).size, 'the vocabulary has no duplicate key');
for (let i = 0; i < vocabA.entries.length; i++) assert.equal(vocabA.index.get(vocabA.entries[i]), i, 'the vocabulary index is its own order');
const oov = [];
for (const e of obs.entities) {
  const i = vocabIndexOf(vocabA, e.id);
  if (i >= 0) continue;
  oov.push(`${e.kind}:${e.id}`);
  assert.ok(!TABLE_KINDS.has(e.kind), `a ${e.kind} id must be a data-table key: ${e.id}`);
}
assert.equal(vocabIndexOf(vocabA, '__not_a_real_id__'), -1, 'an unknown id must read as OOV');

// ---- 3. 编码确定性 ------------------------------------------------------------------------------------------

assert.deepEqual(describe(encodeObservation(m, ps)), describe(obs), 'encoding the same state twice must give the same order and values');
const pAfter = m.order[0];
assert.equal(pAfter.funds, ps.funds, 'encoding must not spend funds');
assert.equal(pAfter.board.size, ps.board.size, 'encoding must not move pieces');
assert.equal(pAfter.shop.slots.filter(Boolean).length, ps.shop.slots.filter(Boolean).length, 'encoding must not reroll the shop');

// ---- 4. 第二个休整期: 同一套形状断言 -------------------------------------------------------------------------

const laterRound = Math.min(round + 3, Number(gd.lastRound) || round);
const laterReached = sched.runUntil(() => m.phase === 'PREP' && m.round === laterRound, { maxSteps: 3e6 });
let laterNote = 'not reached';
let laterKinds = new Map();
if (laterReached) {
  const obs2 = encodeObservation(m, m.order[0]);
  laterKinds = validate(obs2, `PREP R${laterRound}`);
  assert.deepEqual(buildVocabulary(m).entries, vocabA.entries, 'the vocabulary is state independent (second prep)');
  laterNote = `R${laterRound}: ${obs2.entities.length} entities`;
}

// ---- 5. offer / effect / personalChoice 的合成覆盖(引擎 API, 不改既有文件) ------------------------------------

const cardId = data.choices.cards && Array.isArray(data.choices.cards.bounty) && data.choices.cards.bounty[0]
  ? data.choices.cards.bounty[0].effectId
  : Object.values(data.choices.cards || {}).flat().map((c) => c.effectId).find(Boolean);
assert.ok(cardId, 'the data must have at least one choice card id');
const offer = typeof ps.pushRewardOffer === 'function' ? ps.pushRewardOffer('merge') : null;
if (!offer) {
  ps.offers.push({ tier: 3, source: 'merge', label: null, slots: [{ kind: 'chess', id: gd.visibleChess[0], price: 0, sold: false }], due: ps.prepsEnded });
}
// 让 item kind 一定出现: 走引擎自己的入袋 / 装备路径(不伪造内部结构)
const itemId = (gd.shopItemsByTier[1] || [])[0] || Object.keys(data.items)[0];
const item = typeof ps.acquireItem === 'function' ? ps.acquireItem(itemId) : null;
if (item) {
  const carrier = [...ps.board.values()].find((p) => p.kind === 'chess' && ps.gd.equipSlots(p.id) > (p.items || []).length);
  if (carrier && typeof ps.equip === 'function') ps.equip(item.uid, carrier.uid);
}
// 让 token kind 一定出现: 数据里第一个"会发可放置召唤物"的干员, 用手牌 / 场上那位做 owner, 再按 grantTokensFor
// 的同一套构造(newPiece + stow)入一叠 —— 不伪造内部结构, 只是补上自然对局没有抽到的情形.
const summonOwners = [...ps.board.values(), ...ps.hand].filter((p) => p && p.kind === 'chess');
let ownerPiece = summonOwners.find((p) => ps.gd.placeableTokens(p.id, ps.loadoutFor(ps.gd.chess(p.id))).length > 0) || null;
let tokenId = ownerPiece ? ps.gd.placeableTokens(ownerPiece.id, ps.loadoutFor(ps.gd.chess(ownerPiece.id)))[0].tokenId : null;
if (!tokenId) {
  for (const id of gd.visibleChess) {
    const list = ps.gd.placeableTokens(id, ps.loadoutFor(ps.gd.chess(id)));
    if (list.length) {
      tokenId = list[0].tokenId;
      ownerPiece = null;
      break;
    }
  }
}
assert.ok(tokenId, 'the data must have at least one placeable summon');
const fallbackOwner = [...ps.board.values()].find((p) => p.kind === 'chess') || [...ps.hand].find((p) => p && p.kind === 'chess') || null;
const tokenOwner = ownerPiece || fallbackOwner;
ps.stow(ps.newPiece('token', tokenId, { count: 2, ownerUid: tokenOwner ? tokenOwner.uid : undefined }), { allowTemp: true });
// 一条机变 / 抉择卡给的效果: ref 的实例 id 每局都不同(`<cardId>#<uid>`), 稳定身份在 key / data.effectId
ps.effects.push({ id: `choice:${cardId}#1`, key: `choice:${cardId}`, name: 'selftest', desc: '', iconKind: 'choice', iconId: cardId, counter: 2, battle: true, data: { effectId: cardId } });
// 一条内建处理器给的效果: 这类 id 不在数据表里, 读作 OOV(见 NOTES 的 OOV 桶)
ps.effects.push({ id: 'doll:1', key: 'effect:builtin_round_coin', name: 'selftest', desc: '', iconKind: 'item', iconId: 'x', battle: false });
// 悬赏: 用引擎的 addBounty 挂上数据里第一张悬赏卡(自然对局要到机变阶段才可能出现)
const bountySrc = Object.values(data.choices.cards || {}).flat().find((c) => c && typeof c.effectId === 'string' && c.enemyKey) || null;
if (bountySrc && typeof m.addBounty === 'function' && !ps.bounties.length) m.addBounty(ps, bountySrc);
ps.personalChoice = { id: 'selftest', round: m.round, sourceItemId: 'selftest', cards: [data.choices.cards.bounty[0]] };
const synthetic = encodeObservation(m, ps);
const synthKinds = validate(synthetic, 'synthetic coverage');
for (const kind of KINDS) assert.ok(synthKinds.get(kind) > 0, `every kind must be covered by the selftest, missing ${kind}`);
const choiceRecord = synthetic.entities.find((e) => e.kind === 'effect' && e.id === cardId);
assert.ok(choiceRecord, 'a choice-granted effect is keyed by its data-table effect id');
assert.ok(vocabIndexOf(vocabA, cardId) >= 0, 'that id is in the vocabulary');
const builtinRecord = synthetic.entities.find((e) => e.kind === 'effect' && e.id === 'builtin_round_coin');
assert.ok(builtinRecord, 'a builtin-handler effect is keyed by its stable handler key');
assert.equal(vocabIndexOf(vocabA, 'builtin_round_coin'), -1, 'builtin handler keys stay in the documented OOV bucket');
const offerRecords = synthetic.entities.filter((e) => e.kind === 'offer');
assert.ok(offerRecords.length > 0, 'the offer path emits records');
assert.ok(offerRecords.some((e) => vocabIndexOf(vocabA, e.id) >= 0), 'an offer card id is a data-table card id');
assert.ok(offerRecords.some((e) => e.nums[OFFER_NUMS.isChoice] === 1), 'the personal choice cards are offer records too');
const tokenRecord = synthetic.entities.find((e) => e.kind === 'token');
assert.ok(tokenRecord, 'the token record exists');
if (tokenOwner) assert.ok(tokenRecord.aux[AUX.host] >= 0, 'a summon points at its owner piece (aux.host)');

// ---- 4b. 非休整期也能编码(形状不变, 不抛错) ----------------------------------------------------------------

const combatReached = sched.runUntil(() => m.phase === 'COMBAT', { maxSteps: 3e6 });
if (combatReached) {
  const obsC = encodeObservation(m, m.order[0]);
  validate(obsC, 'COMBAT');
  assert.deepEqual(buildVocabulary(m).entries, vocabA.entries, 'the vocabulary is phase independent');
}

// ---- 6. 隐藏信息: 规程(equipHand)下 temp 的隐藏队列只发数量 --------------------------------------------------

const usedIds = new Set(synthetic.entities.map((e) => e.id));
const hiddenId = gd.visibleChess.find((id) => !usedIds.has(id)) || gd.visibleChess[0];
const hidden = ps.newPiece('chess', hiddenId);
const visibleRows = Math.max(0, Number(gd.tempSize) || 5);
ps.temp[visibleRows + 1] = hidden;
Object.defineProperty(ps, 'equipHand', { value: true, configurable: true });
const withHidden = encodeObservation(m, ps);
validate(withHidden, 'hidden stash');
for (const e of withHidden.entities) {
  if (e.zone !== 'temp') continue;
  assert.ok(e.aux[AUX.slot] >= 0 && e.aux[AUX.slot] < visibleRows, 'a hidden stash card must never appear in entities');
}
assert.ok(!withHidden.entities.some((e) => e.id === hiddenId), 'the hidden card id must not leak at all');
const stash = Math.round(withHidden.globals[GLOBALS.indexOf('stashCount')] * 5);
assert.ok(stash >= 1, `the stash is reported as a count only (got ${stash})`);

// ---- 7. placement(候选布局)记录: 每个上阵棋子一条, 形状与数值宽度同契约 -------------------------------

// 用当前棋盘造两个候选: ①原样 ②交换前两颗棋子(朝向跟着走). 不需要跑 rehearsal 就能校验编码.
const boardNow = boardOrder(ps.board).map(({ r, c, piece }) => [piece.uid, r, c, DIRS.indexOf(pieceDir(piece))]);
assert.ok(boardNow.length >= 2, 'the fixture must have at least two board pieces');
const swapped = boardNow.map((u) => u.slice());
const [a0, a1] = [swapped[0], swapped[1]];
[swapped[0][1], swapped[1][1]] = [a1[1], a0[1]];
[swapped[0][2], swapped[1][2]] = [a1[2], a0[2]];
[swapped[0][3], swapped[1][3]] = [a1[3], a0[3]];
const cands = [{ units: boardNow }, { units: swapped }];
const placeGroups = encodePlacements(m, ps, cands);
assert.equal(placeGroups.length, 2, 'one record group per candidate');
for (let gi = 0; gi < placeGroups.length; gi++) {
  const group = placeGroups[gi];
  assert.equal(group.length, cands[gi].units.length, `candidate ${gi}: one token per unit`);
  for (let i = 0; i < group.length; i++) {
    const e = group[i];
    assert.equal(e.kind, PLACEMENT_KIND, 'placement records carry their own kind');
    assert.deepEqual(Object.keys(e).sort(), ['aux', 'id', 'kind', 'nums', 'owner', 'zone'], 'exactly the contract fields');
    assert.ok(ZONES.includes(e.zone), `unknown zone ${e.zone}`);
    assert.equal(typeof e.id, 'string');
    assert.ok(e.id.length > 0, 'id must be a non-empty identity key');
    assert.equal(e.aux[AUX.slot], i, 'aux.slot is the index in the candidate units');
    assert.equal(e.aux[AUX.row], cands[gi].units[i][1] - FIELD.r0, 'aux.row is the CANDIDATE tile, not the pre-battle one');
    assert.equal(e.aux[AUX.col], cands[gi].units[i][2] - FIELD.c0, 'aux.col is the CANDIDATE tile');
    assert.equal(e.nums.length, NUM_DIM, 'nums width matches NUM_DIM');
    for (let k = 0; k < NUM_DIM; k++) {
      assert.ok(Number.isFinite(e.nums[k]), `placement nums[${k}] is not finite`);
      assert.ok(e.nums[k] >= -4 && e.nums[k] <= 4, `placement nums[${k}] out of [-4,4] (${e.nums[k]})`);
    }
    for (const slot of Object.values(PLACE_NUMS)) assert.ok(Number.isFinite(e.nums[slot]), `PLACE_NUMS slot ${slot} filled`);
    assert.ok(e.nums[PLACE_NUMS.coversGateSide] === 0 || e.nums[PLACE_NUMS.coversGateSide] === 1, 'coversGateSide is 0/1');
  }
}
// 候选 0 = 原样: 没有棋子被挪动; 候选 1 = 交换前两颗: 它们必须报 moved = 1
assert.equal(placeGroups[0][0].nums[PLACE_NUMS.moved], 0, 'the identity candidate does not move anything');
assert.equal(placeGroups[0][0].nums[PLACE_NUMS.fromBench], 0, 'a board piece is not from the bench');
const movedFlags = placeGroups[1].map((e) => e.nums[PLACE_NUMS.moved]);
assert.equal(movedFlags[0], 1, 'the swapped candidate reports a moved piece');
assert.equal(movedFlags[1], 1, 'the swapped candidate reports a moved piece');
// 确定性: 同一份输入两次编码逐字节相同
assert.deepEqual(
  placeGroups.map((g) => g.map((e) => `${e.id}|${Array.from(e.aux).join(',')}|${Array.from(e.nums).join(',')}`)),
  encodePlacements(m, ps, cands).map((g) => g.map((e) => `${e.id}|${Array.from(e.aux).join(',')}|${Array.from(e.nums).join(',')}`)),
  'placement encoding is deterministic',
);
// 候选级: 同一颗棋子(同一个 uid)在两个候选里的身份相同、落点不同 —— 身份来自数据表, 落点来自候选
assert.equal(placeGroups[0][0].id, placeGroups[1][0].id, 'the same unit keeps its identity across candidates');
assert.notEqual(
  `${placeGroups[0][0].aux[AUX.row]},${placeGroups[0][0].aux[AUX.col]}`,
  `${placeGroups[1][0].aux[AUX.row]},${placeGroups[1][0].aux[AUX.col]}`,
  'the same unit sits on a different tile in the two candidates',
);

// ---- 报告 ---------------------------------------------------------------------------------------------------

const fmt = (n) => String(n).padStart(2);
const kindTable = (kinds) => KINDS.map((k) => `${k}=${kinds.get(k) || 0}`).join(' ');
console.log(`match: solo ${difficulty} seed ${seed} → ${modeId}, reached PREP R${round} in ${ms} ms`);
console.log(`entities: ${fmt(obs.entities.length)}  globals: ${fmt(GLOBAL_DIM)}  nums: ${NUM_DIM}  aux: ${AUX_DIM}`);
console.log(`kinds @R${round}: ${kindTable(perKind)}`);
if (laterReached) console.log(`kinds @R${laterRound}: ${kindTable(laterKinds)}`);
console.log(`kinds (synthetic): ${kindTable(synthKinds)}  ← all ${KINDS.length} kinds covered`);
console.log(`zones @R${round}: ${ZONES.map((z) => `${z}=${obs.entities.filter((e) => e.zone === z).length}`).join(' ')}`);
console.log(`vocab: ${vocabA.entries.length} ids (chess+items+tokens+bonds+bands+effects), order stable, ${oov.length} OOV record(s)`);
console.log(`effect identity: choice-granted → data id, builtin handler → OOV bucket`);
console.log(`hidden stash: ${stash} card(s) counted, identity withheld`);
console.log(`second snapshot: ${laterNote}`);
console.log(`schema ${SCHEMA.version}: OK`);
m.dispose();
