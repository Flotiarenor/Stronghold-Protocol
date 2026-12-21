// tools/ai/rl/obs.mjs — 第一阶段:观测编码. PlayerState 快照 → 实体记录序列(供 Transformer 编码器消费).
//
// 形状(共享契约,别的 lane 依赖,不可改):
//   encodeObservation(m, ps) -> { entities: [{ kind, id, zone, owner, aux, nums: Float32Array }], globals: Float32Array }
//
// 方法论(docs/AI-STRATEGY.md 的同类系统消融结论): 每张卡 / 道具 / 召唤物 / 盟约 / 敌人组一条记录,记录里是
//   ① 身份 id(词汇表键,喂 embedding —— 离开身份信息该网络一局都赢不了)
//   ② 该实体在数据表那一行的投影(data/chess.json 等)
//   ③ 引擎已经算好的后果(实际价格、部署上限、盟约层数/下一档距离、特质计数、悬赏剩余场次 …)
// 因此本模块**不**输出通道式棋盘张量: 身份不会被揉碎.
//
// 只读约定: encodeObservation 只读 PlayerState / Match 的公开字段与方法,不抽 RNG、不推进状态、不写 ps.
// 它调用的引擎接口与 m.private 视图完全相同(recompute 缓存的 deployMap、priceOf 的 quiet onPrice 派发、
// bondsView/loadoutFor/itemProgress/garrisonShowTags). 隐藏信息见 NOTES-obs.md 的清单,绝不进 obs.
//
// 归一化约定: 所有数值落在有限区间,除 0 之外的缺省都是 0(不是 NaN). lin(x, d) = clamp(x/d, -4, 4),
// lg(x, d) = min(2, log1p(max(0,x)) / log1p(d)) —— 层数 / 血量这类长尾用 lg,其余用 lin.

import { FIELD, boardOrder, canPlace, parseKey, pieceDir, placeClass } from '../../../server/match/board.js';
import { offBondCounts, pieceBonds, thresholdsOf } from '../../../server/match/bondsMeta.js';
import { commandView } from '../../../server/match/bandCommands.js';
import { itemProgress } from '../../../server/match/itemProgress.js';
import { garrisonShowTags, itemShowTags } from '../../../server/match/showTags.js';
import { DIRS, rotateOffset } from '../../../server/sim/dir.js';
import { PHASE } from '../../../shared/constants.js';

// ---- 形状常量 -----------------------------------------------------------------------------------------------

/** 每条记录的数值特征宽度(所有 kind 相同,便于直接堆成 [n, NUM_DIM] 张量). */
export const NUM_DIM = 36;
/** 每条记录的离散辅助列宽度(见 AUX). */
export const AUX_DIM = 6;
/** globals 的宽度(见 GLOBALS). */
export const GLOBAL_DIM = 48;

/** 契约的 zone 闭集(顺序固定:顺序即 one-hot 下标). */
export const ZONES = Object.freeze(['board', 'hand', 'temp', 'shop', 'offer', 'stack']);
/** 契约的 kind 闭集(顺序固定:顺序即 one-hot 下标). */
export const KINDS = Object.freeze(['chess', 'item', 'token', 'bond', 'band', 'bounty', 'effect', 'shopSlot', 'offer']);

/** aux 的列(Int32Array, 定长 AUX_DIM). */
export const AUX = Object.freeze({
  slot: 0,      // 所属 zone 内的位置下标: hand/temp/shop/offer 槽位, 装备在该卡 items 里的下标; 不是槽位 = -1
  row: 1,       // 棋盘行, 0 起(9 → 0); 不在棋盘 = -1
  col: 2,       // 棋盘列, 0 起(2 → 0); 不在棋盘 = -1
  host: 3,      // 宿主实体在本 entities 数组里的下标(装备 → 携带者, 召唤物 → 所属干员); 无宿主 = -1
  dir: 4,       // 朝向 DIRS 下标(UP0 RIGHT1 DOWN2 LEFT3); 无朝向 = -1
  itemIndex: 5, // 该装备是宿主 items 里的第几个(0/1/2); 非装备 = -1
});

/** 全体 kind 共用的数值槽 0..7 (同一含义,不随 kind 改变). */
export const NUM = Object.freeze({
  tier: 0,      // 数据表 tier / 6 (bond / band / effect 这类元记录 = 0)
  golden: 1,    // 精锐(金色) = 1
  price: 2,     // 数据表价格 / 6 (chessPrice / itemPrice; 非卡牌 = 0)
  sellPrice: 3, // 引擎结算的卖出价 / 6 (sellPriceOf; 道具 / 非卡牌 = 0)
  copies: 4,    // 共享池里这一档的份数 / 24 (poolCopies / itemPoolCopies)
  merges: 5,    // 合成所需份数 / 3 (mergeCount / upgradeNum; 不可合成 = 0)
  count: 6,     // 实体份数: 召唤物堆叠数,其余卡 = 1, 元记录 = 0
  live: 7,      // 引擎认为这条记录"当前生效": bond active / 商店槽未售出 / offer 未取 / 场上有该棋子
});

/** 单位(chess / token)数值槽 8..35. */
export const UNIT_NUMS = Object.freeze({
  maxHp: 8, atk: 9, def: 10, res: 11, block: 12, bat: 13, aspd: 14, rangeCells: 15,
  canHitFly: 16, dmgPhys: 17, dmgArts: 18, dmgHeal: 19, position: 20, tileLegal: 21,
  bondsCarried: 22, bondsActive: 23, layers: 24, capacity: 25, rarity: 26, specialBody: 27,
  skillIndex: 28, potential: 29, cultivate: 30, fill: 31,
  canMergeNow: 32, garrisonValue: 33, garrisonCount: 34, tempDueIn: 35,
});

/** 道具数值槽 8..35. */
export const ITEM_NUMS = Object.freeze({
  isEquip: 8, isMagic: 9, giveBond: 10, canGiveBond: 11, requiresBond: 12, upgradeNum: 13, duration: 14,
  progressNow: 15, progressTotal: 16, showTagValue: 17, hideInShop: 18, shopExcluded: 19, mergeable: 20,
  hasGolden: 21, spare: 22,
});

/** 盟约数值槽 8..35. */
export const BOND_NUMS = Object.freeze({
  count: 8, th0: 9, th1: 10, th2: 11, tier: 12, layers: 13, isCore: 14, countMode: 15, off: 16,
  harmony: 17, countsHand: 18, gapNext: 19, tempLayers: 20, downward: 21, noStack: 22, overridden: 23,
});

/** 策略(band)数值槽 8..35. */
export const BAND_NUMS = Object.freeze({
  startHp: 8, victorCount: 9, rewardModulus: 10, bondCount: 11, hasCommand: 12,
  progressNow: 13, progressTotal: 14,
});

/** 效果 / 指挥数值槽 8..35. */
export const EFFECT_NUMS = Object.freeze({
  counter: 8, isCommand: 9, isDraftCard: 10, isChoice: 11, cost: 12, usesLeft: 13, cooldown: 14, usable: 15,
  keyKind: 16,
});

/** 悬赏数值槽 8..35. */
export const BOUNTY_NUMS = Object.freeze({
  battlesLeft: 8, count: 9, tier: 10, coin: 11, rounds: 12, multiRound: 13,
  enemyFly: 14, enemyDef: 15, enemyRes: 16, enemyHp: 17,
});

/** 商店槽数值槽 8..35. */
export const SHOP_NUMS = Object.freeze({
  basePrice: 8, price: 9, sold: 10, frozen: 11, affordable: 12, shopLevel: 13, chessSlots: 14, itemSlots: 15,
  completesMerge: 16,
});

/** 奖励 / 抉择 offer 数值槽 8..35. */
export const OFFER_NUMS = Object.freeze({
  price: 8, slotIndex: 9, sold: 10, sourceMerge: 11, offerTier: 12, dueIn: 13, picks: 14, taken: 15,
  queued: 16, isChoice: 17, choiceIdx: 18, completesMerge: 19,
});

/**
 * 候选布局(placement)数值槽 8..35 —— **v2 新增的候选级输入**.
 *
 * 为什么要有它: 第一阶段把候选压成 3 个标量(单位数 / 平均行 / 平均列), 而位置来自
 * `state.board`(**备战之前**的站位) —— 网络其实在评价一个它看不见的布局(见
 * `NOTES-train-p1.md` §10)。`placement` 记录补上"哪个棋子、在哪一格、朝哪、带什么装备、
 * 这个朝向下它的攻击范围覆盖了走廊的哪些格".
 *
 * 一条记录 = **一个上阵棋子**, `id` = 棋子身份(`charId`, 数据表里跨精锐档复用的那个),
 * `aux[AUX.row/col/dir]` = 候选给的落点(不是 state 的落点), `aux[AUX.slot]` = 它在候选
 * `units` 里的下标, `owner` = 座位号. zone 用 `'board'`(这些棋子确实在棋盘上).
 *
 * 数值槽与 Python 侧 `train_ranker_v2.PLACE_FEAT_NAMES` **逐一对应**(同一个槽位的含义相同),
 * 所以 JS 部署时编码出来的张量与训练时吃的是同一组量.
 */
export const PLACE_NUMS = Object.freeze({
  tier: 8,              // 数据表 tier / 6
  golden: 9,            // 精锐(金色) = 1
  nItems: 10,           // 携带装备数 / 3
  rowNorm: 11,          // (row − FIELD.r0) / (FIELD.r1 − FIELD.r0)
  colNorm: 12,          // (col − FIELD.c0) / (FIELD.c1 − FIELD.c0)
  drowFromPre: 13,      // (row − 备战前的 row) / 3
  dcolFromPre: 14,      // (col − 备战前的 col) / 8
  moved: 15,            // 这个方案把它挪动了 = 1
  fromBench: 16,        // 它本来不在棋盘上(在 hand / temp 里) = 1
  maxHp: 17,            // lg(maxHp, 4000)
  atk: 18,              // atk / 1000
  def: 19,              // def / 800
  res: 20,              // res / 100
  block: 21,            // blockCnt / 4
  bat: 22,              // bat / 3
  aspd: 23,             // aspd / 200
  rangeCells: 24,       // 攻击范围的格子数 / 32
  rangeInRect: 25,      // 攻击范围落在战斗矩形(rows 9–12 × cols 0–10)里的格子数 / 32
  rangeRight: 26,       // 朝列增大一侧的格子数 / 12(敌人从这一侧进场)
  rangeLeft: 27,        // 朝列减小一侧的格子数 / 12
  rangeSameRow: 28,     // 与自身同一行的格子数 / 12
  rangeRows: 29,        // 攻击范围覆盖的不同行数 / 4 —— 能同时打几条走廊
  reachPlus: 30,        // 最大列偏移 / 10 —— 够不够得着刷怪侧
  reachMinus: 31,       // 最小列偏移 / 10
  coversGateSide: 32,   // 有任一范围格落在列 ≥ 9 = 1
  canHitFly: 33,        // 数据表 canHitFly
  count: 34,            // 召唤物堆叠数 / 6(棋子为 1)
  colDistGate: 35,      // (闸门列 − col) / 8
});

/** 战斗矩形(shared/constants.js GEO.NORMAL_RECT): 敌人走过的那条走廊. */
const CORRIDOR = Object.freeze({ r0: 9, r1: 12, c0: 0, c1: 10 });
/** 敌人进场的那一侧(列 ≥ 这个值算"够得着刷怪侧"). */
const GATE_SIDE_COL = 9;

/**
 * placement 记录的 `kind`. **它不在 `KINDS` 闭集里**: `KINDS` 描述的是**局面**记录流,
 * placement 是**候选级**记录流(每个候选一组, 共享同一份局面), 由 `model.py` 的
 * `PlacementEncoder` 单独编码. 两条流的 token 宽度与层数都不同, 混在一个流里没有意义,
 * 也会破坏 `KINDS` 的下标契约. 记录形状(`{kind,id,zone,owner,aux,nums}`)与数值宽度
 * (`NUM_DIM`)仍然完全一致, 所以任何按形状写的通用编码器都能直接吃.
 */
export const PLACEMENT_KIND = 'placement';

// ---- 候选布局(placement)编码 ----------------------------------------------------------------------------------

/**
 * 一个棋子在这一格、这个朝向下, 攻击范围与走廊的几何关系(全部由引擎数据表的 `rangeGrid` 算出).
 *
 * `rangeGrid` 是**朝 RIGHT** 的 `[dRow, dCol]` 偏移, 按朝向旋转(`server/sim/dir.js` `rotateOffset`):
 * RIGHT (dr,dc) · UP (dc,−dr) · LEFT (−dr,−dc) · DOWN (−dc,dr) —— 这里直接调它, 不重写规则.
 *
 * [ASSUMED] 用数据表的 `rangeGrid` 原样, 不叠加模组 / 潜能对攻击范围的改写
 * (`shared/loadoutRecord.js attackRangeGrid`); 训练侧(`train_ranker_v2._range_stats`)同口径.
 *
 * @returns {{ cells: number, inRect: number, right: number, left: number, sameRow: number, rows: number,
 *            reachPlus: number, reachMinus: number, gateSide: number }}
 */
function rangeGeometry(grid, r, c, dir) {
  let cells = 0;
  let inRect = 0;
  let right = 0;
  let left = 0;
  let sameRow = 0;
  let reachPlus = -Infinity;
  let reachMinus = -Infinity;
  let gateSide = 0;
  const rows = new Set();
  for (const g of Array.isArray(grid) ? grid : []) {
    if (!Array.isArray(g) || g.length < 2) continue;
    const [ar, ac] = rotateOffset(g[0], g[1], dir);
    const rr = r + ar;
    const cc = c + ac;
    cells++;
    if (rr >= CORRIDOR.r0 && rr <= CORRIDOR.r1 && cc >= CORRIDOR.c0 && cc <= CORRIDOR.c1) inRect++;
    if (cc > c) right++;
    else if (cc < c) left++;
    if (rr === r) sameRow++;
    rows.add(rr);
    if (cc - c > reachPlus) reachPlus = cc - c;
    if (c - cc > reachMinus) reachMinus = c - cc;
    if (cc >= GATE_SIDE_COL) gateSide = 1;
  }
  return {
    cells, inRect, right, left, sameRow, rows: rows.size,
    reachPlus: reachPlus === -Infinity ? 0 : reachPlus,
    reachMinus: reachMinus === -Infinity ? 0 : reachMinus,
    gateSide,
  };
}

/**
 * 一个棋子的身份(数据表投影): `id` 取 `charId`(跨精锐档复用), 拿不到就退回 chessId / tokenId.
 * @returns {{ id: string, rec: object } | null}
 */
function pieceRecord(gd, piece) {
  if (!piece || typeof piece.id !== 'string') return null;
  const isToken = piece.kind === 'token';
  const rec = isToken ? safe(() => gd.token(piece.id), null) : safe(() => gd.chess(piece.id), null);
  if (!rec) return { id: piece.id, rec: {} };
  const ident = typeof rec.charId === 'string' && rec.charId ? rec.charId
    : typeof rec.tokenId === 'string' && rec.tokenId ? rec.tokenId : piece.id;
  return { id: ident, rec };
}

/**
 * `uid → { piece, pre }`. 候选的 `units[].uid` 引用的是**备战之前** `state` 里的棋子, 所以
 * 棋盘 / 手牌 / 暂存 / 商店槽都要查 —— 只查棋盘会漏掉 4.66 % 的引用(替补上场的棋子).
 *
 * `pre` 是**备战之前**的格位: 棋盘棋子从 `ps.board` 的 tile key 取(棋子对象自身不带 row/col,
 * 那是 `privateView()` 才加上的), 手牌 / 暂存的棋子没有格位 ⇒ `pre = null`(记 `fromBench = 1`).
 */
function placementUidIndex(ps) {
  const out = new Map();
  const put = (p, pre) => {
    if (p && Number.isInteger(p.uid) && !out.has(p.uid)) out.set(p.uid, { piece: p, pre });
  };
  if (ps.board && typeof ps.board.entries === 'function') {
    for (const [k, p] of ps.board.entries()) {
      const [r, c] = parseKey(k);
      put(p, Number.isInteger(r) && Number.isInteger(c) ? { row: r, col: c } : null);
    }
  }
  if (Array.isArray(ps.hand)) ps.hand.forEach((p) => put(p, null));
  if (Array.isArray(ps.temp)) ps.temp.forEach((p) => put(p, null));
  const shop = ps.shop && typeof ps.shop === 'object' ? ps.shop : null;
  if (shop && Array.isArray(shop.slots)) shop.slots.forEach((p) => put(p, null));
  return out;
}

/**
 * 一个候选布局 → 逐棋子记录(**候选级输入**: 同一行的候选共享局面, 所以局面编码只做一次,
 * 每条候选只多出"上阵棋子数"条短记录).
 *
 * 顺序: 按候选 `units` 的原始顺序(与 `SCHEMA.md` §3 的 rehearsal 顺序一致).
 * 每条的 `aux[AUX.slot]` 是它在 `units` 里的下标, 调用方可据此把 token 与单位一一对应.
 *
 * @param {any} m Match
 * @param {any} ps PlayerState(与该行 `state` 对应的那一位)
 * @param {{ units: Array<[number, number, number, number]> }} candidate SCHEMA.md §3
 * @returns {{ entities: Array<{ kind: string, id: string, zone: string, owner: number, aux: Int32Array, nums: Float32Array }> }}
 */
export function encodePlacement(m, ps, candidate) {
  if (!ps || typeof ps !== 'object') throw new TypeError('encodePlacement(m, ps, candidate): ps must be a PlayerState');
  const gd = ps.gd || (m && m.gd);
  if (!gd) throw new TypeError('encodePlacement(m, ps, candidate): no GameData on the match or the player');
  const byUid = placementUidIndex(ps);
  const units = candidate && Array.isArray(candidate.units) ? candidate.units : [];
  const entities = [];
  for (let i = 0; i < units.length; i++) {
    const u = units[i];
    if (!Array.isArray(u) || u.length < 4) continue;
    const uid = u[0];
    const row = u[1];
    const col = u[2];
    const hit = byUid.get(uid) || null;
    if (!hit) continue;                       // 引用不到记录 ⇒ 不编造身份(训练侧同口径)
    const piece = hit.piece;
    const pr = pieceRecord(gd, piece);
    if (!pr) continue;
    const rec = pr.rec;
    const st = safe(() => (rec.stats && typeof rec.stats === 'object' ? rec.stats : {}), {});
    const pre = hit.pre;
    // 朝向以**候选**给的 `u[3]` 为准(候选可以改朝向); 拿不到才退回棋子自身的朝向
    const d = Number.isInteger(u[3]) && u[3] >= 0 && u[3] <= 3
      ? u[3] : Math.max(0, DIRS.indexOf(pieceDir(piece)));
    const geo = rangeGeometry(rec.rangeGrid, row, col, d);
    const v = blankNums();
    v[PLACE_NUMS.tier] = lin(rec.tier, 6);
    v[PLACE_NUMS.golden] = flag(piece.golden);
    v[PLACE_NUMS.nItems] = lin(Array.isArray(piece.items) ? piece.items.length : 0, 3);
    v[PLACE_NUMS.rowNorm] = lin(row - FIELD.r0, FIELD.r1 - FIELD.r0);
    v[PLACE_NUMS.colNorm] = lin(col - FIELD.c0, FIELD.c1 - FIELD.c0);
    v[PLACE_NUMS.drowFromPre] = lin(pre ? row - pre.row : 0, 3);
    v[PLACE_NUMS.dcolFromPre] = lin(pre ? col - pre.col : 0, 8);
    v[PLACE_NUMS.moved] = flag(!pre || row !== pre.row || col !== pre.col);
    v[PLACE_NUMS.fromBench] = flag(!pre);
    v[PLACE_NUMS.maxHp] = lg(st.maxHp, 4000);
    v[PLACE_NUMS.atk] = lin(st.atk, 1000);
    v[PLACE_NUMS.def] = lin(st.def, 800);
    v[PLACE_NUMS.res] = lin(st.res, 100);
    v[PLACE_NUMS.block] = lin(st.blockCnt, 4);
    v[PLACE_NUMS.bat] = lin(st.bat, 3);
    v[PLACE_NUMS.aspd] = lin(st.aspd, 200);
    v[PLACE_NUMS.rangeCells] = lin(geo.cells, 32);
    v[PLACE_NUMS.rangeInRect] = lin(geo.inRect, 32);
    v[PLACE_NUMS.rangeRight] = lin(geo.right, 12);
    v[PLACE_NUMS.rangeLeft] = lin(geo.left, 12);
    v[PLACE_NUMS.rangeSameRow] = lin(geo.sameRow, 12);
    v[PLACE_NUMS.rangeRows] = lin(geo.rows, 4);
    v[PLACE_NUMS.reachPlus] = lin(geo.reachPlus, 10);
    v[PLACE_NUMS.reachMinus] = lin(geo.reachMinus, 10);
    v[PLACE_NUMS.coversGateSide] = geo.gateSide;
    v[PLACE_NUMS.canHitFly] = flag(rec.canHitFly);
    v[PLACE_NUMS.count] = lin(piece.kind === 'token' ? piece.count || 1 : 1, 6);
    v[PLACE_NUMS.colDistGate] = lin(CORRIDOR.c1 - col, 8);
    const aux = blankAux();
    aux[AUX.slot] = i;
    aux[AUX.row] = row - FIELD.r0;
    aux[AUX.col] = col - FIELD.c0;
    aux[AUX.dir] = d;
    record(entities, PLACEMENT_KIND, pr.id, 'board', ps.seat, aux, v);
  }
  return { entities };
}

/**
 * 一次备战的所有候选 → 每条候选一组 placement 记录(候选个数可变; 每组的长度 = 该候选的上阵棋子数).
 * 返回的数组与 `candidates` 一一对应 —— 它是"候选级"输入, 不是局面的一部分.
 *
 * @param {any} m Match
 * @param {any} ps PlayerState
 * @param {Array<{ units: Array<[number, number, number, number]> }>} candidates
 * @returns {Array<Array<{ kind: string, id: string, zone: string, owner: number, aux: Int32Array, nums: Float32Array }>>}
 */
export function encodePlacements(m, ps, candidates) {
  const list = Array.isArray(candidates) ? candidates : [];
  return list.map((cand) => encodePlacement(m, ps, cand).entities);
}


/** globals 的通道名(下标即数组下标, 顺序即规格). */
export const GLOBALS = Object.freeze([
  'round', 'lastRound', 'bossRound', 'hiddenRound', 'phase',
  'lp', 'startLp', 'lpFraction', 'funds', 'pendingFunds',
  'income', 'shopLevel', 'maxShopLevel', 'upgradePrice', 'refreshPrice',
  'freeRefreshes', 'shopFrozen', 'specialArmed', 'handCount', 'handFree',
  'tempCount', 'stashCount', 'deployCount', 'deployCap', 'prepsEnded',
  'bondsWithMembers', 'bondsActive', 'sigmaTiers', 'sigmaLayers', 'bounties',
  'effects', 'offers', 'personalChoice', 'ready', 'tempBlocksReady',
  'nextEnemySpawns', 'nextEnemyCount', 'nextEnemyFly', 'nextEnemyBoss', 'roundRefreshes',
  'roundBuys', 'roundSells', 'roundSpent', 'statDmgDealt', 'statKills',
  'statLeaks', 'isSolo', 'alive',
]);

/** 编码器规格(训练侧据此建词表 / 校验字段表). */
export const SCHEMA = Object.freeze({
  version: 'sp-obs/1',
  numDim: NUM_DIM,
  auxDim: AUX_DIM,
  globalDim: GLOBAL_DIM,
  zones: ZONES,
  kinds: KINDS,
  aux: AUX,
  num: NUM,
  unit: UNIT_NUMS,
  item: ITEM_NUMS,
  bond: BOND_NUMS,
  band: BAND_NUMS,
  effect: EFFECT_NUMS,
  bounty: BOUNTY_NUMS,
  shop: SHOP_NUMS,
  offer: OFFER_NUMS,
  placement: PLACE_NUMS,
  globals: GLOBALS,
});

// ---- 数值工具 -----------------------------------------------------------------------------------------------

/** 有界线性归一化: x / d, 夹到 [−4, 4]; 非有限 → 0. */
const lin = (x, d) => {
  const v = Number(x);
  return Number.isFinite(v) ? Math.max(-4, Math.min(4, v / d)) : 0;
};
/** 有界对数归一化(长尾: 血量 / 层数 / 累计统计): log1p(x) / log1p(d), 夹到 [0, 2]; 非正 → 0. */
const lg = (x, d = 64) => {
  const v = Number(x);
  return Number.isFinite(v) && v > 0 ? Math.min(2, Math.log1p(v) / Math.log1p(d)) : 0;
};
const flag = (b) => (b ? 1 : 0);
const positionCode = (cls) => (cls === 'melee' ? 0 : cls === 'ranged' ? 1 : cls === 'all' ? 2 : cls === 'high' ? 3 : 0);
const statOf = (rec) => (rec && rec.stats && typeof rec.stats === 'object' ? rec.stats : {});

/** 读一个可能抛错的引擎视图,失败时回退(只用于"拿不到也无所谓"的派生数值). */
function safe(fn, fallback) {
  try {
    const v = fn();
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

// ---- 词汇表 -------------------------------------------------------------------------------------------------

/**
 * 确定性的 id 词汇表. 顺序固定为: chess → items → tokens → bonds(bondIds 数据序) → bands → effects → 选择卡.
 * 每一档内部按键名排序(阵列按数据顺序),整体去重保首现. 顺序与对局内容无关(只看数据表),所以同一份数据
 * 在任意种子 / 任意回合都给出同一张表; data/*.json 变化才变.
 *
 * @param {any} m Match(用 m.gd)或 GameData 本身
 * @returns {{ schema: string, entries: string[], index: Map<string, number> }}
 */
export function buildVocabulary(m) {
  const gd = m && m.gd ? m.gd : m;
  const raw = (gd && gd.raw && typeof gd.raw === 'object') ? gd.raw : {};
  const entries = [];
  const index = new Map();
  const add = (id) => {
    if (typeof id !== 'string' || !id || index.has(id)) return;
    index.set(id, entries.length);
    entries.push(id);
  };
  const table = (v) => (v && typeof v === 'object' ? v : {});
  for (const id of Object.keys(table(raw.chess)).sort()) add(id);
  for (const id of Object.keys(table(raw.items)).sort()) add(id);
  for (const id of Object.keys(table(raw.tokens)).sort()) add(id);
  const bondIds = Array.isArray(gd && gd.bondIds) ? gd.bondIds : Object.keys(table(raw.bonds)).sort();
  for (const id of bondIds) add(id);
  for (const id of Object.keys(table(raw.bands)).sort()) add(id);
  const effects = table(raw.effects);
  for (const key of Object.keys(effects).sort()) add(effects[key] && typeof effects[key].effectId === 'string' ? effects[key].effectId : key);
  // 选择卡(悬赏 / 个人抉择)的身份就是它在 effects.json 的 effectId;上面已覆盖,这里只为数据不完整时兜底.
  const cards = table(raw.choices && raw.choices.cards);
  for (const mode of Object.keys(cards).sort()) {
    const list = Array.isArray(cards[mode]) ? cards[mode] : [];
    for (const c of list) add(c && typeof c.effectId === 'string' ? c.effectId : null);
  }
  return { schema: 'sp-obs-vocab/1', entries, index };
}

/** 词汇表下标; 不在表里 → -1(调用方自己决定 OOV 的处理). */
export function vocabIndexOf(vocab, id) {
  if (!vocab || !vocab.index) return -1;
  const i = vocab.index.get(id);
  return Number.isInteger(i) ? i : -1;
}

// ---- 上下文:一次性读完共享视图 ------------------------------------------------------------------------------

function readContext(m, ps, gd) {
  const bonds = safe(() => ps.bondsView(), ps.bonds || {}) || {};
  const tempLayers = ps.tempLayers && typeof ps.tempLayers === 'object' ? ps.tempLayers : null;
  return {
    m,
    ps,
    gd,
    rules: ps.m && ps.m.rules ? ps.m.rules : null,
    bonds,
    tempLayers,
    off: safe(() => offBondCounts(gd, ps), null),
    deployMap: safe(() => ps.deployMap(), null),
    command: safe(() => (ps.command ? commandView(ps) : null), null),
    bandProgress: safe(() => ps.bandProgressView(), null),
    nextEnemies: safe(() => (m && typeof m.nextEnemiesFor === 'function' ? m.nextEnemiesFor(ps) : []), []) || [],
    phase: m && typeof m.phase === 'string' ? m.phase : null,
  };
}

// ---- 主入口 -------------------------------------------------------------------------------------------------

/**
 * 把一个 PlayerState 快照编码成实体记录序列.
 *
 * 顺序(确定): band → 全部 bond(bondIds 序) → 指挥 → effects → 效果草稿 → bounties →
 *   棋盘棋子(boardOrder 阅读序) → 手牌(槽位序) → 暂存(槽位序) → 上述用牌的装备(items 序) →
 *   商店槽 → offer 槽 → 个人抉择卡.
 * 顺序只依赖状态本身,同一状态两次编码给出相同的记录顺序与数值.
 *
 * @param {any} m Match
 * @param {any} ps PlayerState(要为其决策的那一位)
 * @returns {{ entities: Array<{ kind: string, id: string, zone: string, owner: number, aux: Int32Array, nums: Float32Array }>, globals: Float32Array }}
 */
export function encodeObservation(m, ps) {
  if (!ps || typeof ps !== 'object' || !ps.board) throw new TypeError('encodeObservation(m, ps): ps must be a PlayerState');
  const gd = ps.gd || (m && m.gd);
  if (!gd) throw new TypeError('encodeObservation(m, ps): no GameData on the match or the player');
  const ctx = readContext(m, ps, gd);
  const entities = [];
  pushBand(entities, ctx);
  pushBonds(entities, ctx);
  pushEffects(entities, ctx);
  pushBounties(entities, ctx);
  pushPieces(entities, ctx);
  pushShop(entities, ctx);
  pushOffers(entities, ctx);
  return { entities, globals: encodeGlobals(ctx) };
}

// ---- 各 kind 的记录 -----------------------------------------------------------------------------------------

function blankNums() {
  return new Float32Array(NUM_DIM);
}

function blankAux() {
  const a = new Int32Array(AUX_DIM);
  a[AUX.slot] = -1;
  a[AUX.row] = -1;
  a[AUX.col] = -1;
  a[AUX.host] = -1;
  a[AUX.dir] = -1;
  a[AUX.itemIndex] = -1;
  return a;
}

function record(out, kind, id, zone, owner, aux, nums) {
  out.push({ kind, id, zone, owner, aux, nums });
  return out.length - 1;
}

/** 策略记录: ps.bandId 那一条(开局选定的策略,决定初始 LP / 被动). */
function pushBand(out, ctx) {
  const { ps, gd, bandProgress } = ctx;
  const id = ps.bandId;
  if (typeof id !== 'string' || !id) return;
  const rec = gd.band(id);
  const v = blankNums();
  v[NUM.live] = 1;
  v[BAND_NUMS.startHp] = lin(safe(() => gd.startLp(id), rec && rec.totalHp), 32);
  v[BAND_NUMS.victorCount] = lin(rec && rec.victorCount, 6);
  v[BAND_NUMS.rewardModulus] = lin(rec && rec.rewardModulus, 3);
  v[BAND_NUMS.bondCount] = lin(Array.isArray(rec && rec.bondIds) ? rec.bondIds.length : 0, 4);
  v[BAND_NUMS.hasCommand] = flag(Array.isArray(rec && rec.skills) && rec.skills.length > 0);
  const prog = bandProgress && bandProgress.progress;
  if (prog) {
    v[BAND_NUMS.progressNow] = lin(prog.current, 8);
    v[BAND_NUMS.progressTotal] = lin(prog.total, 8);
  }
  record(out, 'band', id, 'stack', ps.seat, blankAux(), v);
}

/**
 * 盟约记录: gd.bondIds 全量(含本局禁用档,用 off 区分). count/tier/layers 取 bondsView
 * (与 m.private 的条带一致: 含本轮作战的待结算层数); off 档取 offBondCounts.
 */
function pushBonds(out, ctx) {
  const { ps, gd, bonds, off, tempLayers } = ctx;
  const ids = Array.isArray(gd.bondIds) ? gd.bondIds : Object.keys(bonds || {});
  const inactive = gd.modeInactiveBonds instanceof Set ? gd.modeInactiveBonds : null;
  for (const id of ids) {
    const bond = gd.bond(id);
    if (!bond) continue;
    const st = bonds[id] || null;
    const offRec = off ? off[id] || null : null;
    const th = thresholdsOf(bond);
    const v = blankNums();
    const isOff = !!(inactive && inactive.has(id));
    const count = st ? Number(st.count) || 0 : (offRec ? Number(offRec.count) || 0 : 0);
    const tier = st ? Number(st.tier) || 0 : 0;
    const layers = st ? Number(st.layers) || 0 : (offRec ? Number(offRec.layers) || 0 : 0);
    v[NUM.live] = flag(st && st.active);
    v[BOND_NUMS.count] = lin(count, 12);
    v[BOND_NUMS.th0] = lin(th[0] || 0, 12);
    v[BOND_NUMS.th1] = lin(th[1] || 0, 12);
    v[BOND_NUMS.th2] = lin(th[2] || 0, 12);
    v[BOND_NUMS.tier] = lin(tier, 3);
    v[BOND_NUMS.layers] = lg(layers, 64);
    v[BOND_NUMS.isCore] = flag(bond.isCore);
    v[BOND_NUMS.countMode] = lin(bond.countMode === 'BOARD_AND_DECK' ? 1 : bond.countMode === 'BOARD_ALL_CHESS' ? 2 : 0, 2);
    v[BOND_NUMS.off] = flag(isOff);
    v[BOND_NUMS.harmony] = lin(st && st.harmony, 1);
    v[BOND_NUMS.countsHand] = flag(bond.countMode === 'BOARD_AND_DECK');
    // 下一档还差几人(降价为正,已满为 0) —— 引擎阈值表的直接后果
    const next = th.find((n) => Number.isFinite(n) && n > count);
    v[BOND_NUMS.gapNext] = Number.isFinite(next) ? lin(next - count, 12) : 0;
    v[BOND_NUMS.tempLayers] = lg(tempLayers ? Number(tempLayers[id]) || 0 : 0, 64);
    v[BOND_NUMS.downward] = flag(bond.thresholdTemplate === 'count_threshold_downward');
    v[BOND_NUMS.noStack] = flag(bond.noStack);
    record(out, 'bond', id, 'stack', ps.seat, blankAux(), v);
  }
}

/**
 * 一条 EffectRef 的**稳定身份**. PlayerState.effects 里的 `id` 是实例 id(`doll:12`、`gift:34`、`<cardId>#56`、
 * `dsl:<key>`),每局都不同,不能当词汇表键;能复用的是:
 *   ① data.effectId —— 机变 / 抉择卡的身份, 就是 effects.json 的 effectId;
 *   ② key 的 `choice:` 前缀后的 cardId(同上);
 *   ③ key 的 `effect:` 前缀后的内建 / DSL 处理器键(`builtin_round_coin` …) —— 不在数据表里,留给 OOV 桶.
 * @returns {{ id: string, keyKind: number }} keyKind: 0 = 选择卡, 1 = 内建/DSL 处理器, 2 = 其他
 */
function effectIdentity(e) {
  const data = e && e.data && typeof e.data === 'object' ? e.data : null;
  if (data && typeof data.effectId === 'string' && data.effectId) return { id: data.effectId, keyKind: 0 };
  const key = e && typeof e.key === 'string' ? e.key : '';
  if (key.startsWith('choice:')) {
    const id = key.slice('choice:'.length);
    if (id) return { id, keyKind: 0 };
  }
  if (key.startsWith('effect:')) {
    const id = key.slice('effect:'.length);
    if (id) return { id, keyKind: 1 };
  }
  if (key) return { id: key, keyKind: 2 };
  const raw = e && typeof e.id === 'string' ? e.id : '';
  const hash = raw.indexOf('#');
  return { id: hash > 0 ? raw.slice(0, hash) : raw, keyKind: 2 };
}

/** 指挥 / 持久效果 / 指挥草稿记录. 隐藏效果(m.effectsView 不发)不进 obs. */
function pushEffects(out, ctx) {
  const { ps, command } = ctx;
  if (command && typeof command.effectId === 'string') {
    const v = blankNums();
    v[NUM.live] = 1;
    v[EFFECT_NUMS.isCommand] = 1;
    v[EFFECT_NUMS.cost] = lin(command.currentCost, 8);
    v[EFFECT_NUMS.usesLeft] = lin(command.usesLeft, 4);
    v[EFFECT_NUMS.cooldown] = lin(command.cooldown, 6);
    v[EFFECT_NUMS.usable] = flag(command.usable);
    record(out, 'effect', command.effectId, 'stack', ps.seat, blankAux(), v);
  }
  for (const e of Array.isArray(ps.effects) ? ps.effects : []) {
    if (!e || e.hidden) continue;
    const { id, keyKind } = effectIdentity(e);
    if (!id) continue;
    const v = blankNums();
    v[NUM.live] = 1;
    v[EFFECT_NUMS.counter] = lin(e.counter, 12);
    v[EFFECT_NUMS.isChoice] = flag(keyKind === 0);
    v[EFFECT_NUMS.keyKind] = lin(keyKind, 2);
    record(out, 'effect', id, 'stack', ps.seat, blankAux(), v);
  }
  const draft = Array.isArray(ps.commandDrafts) ? ps.commandDrafts[0] : null;
  const cards = draft && Array.isArray(draft.cards) ? draft.cards : [];
  for (let i = 0; i < cards.length; i++) {
    if (typeof cards[i] !== 'string') continue;
    const v = blankNums();
    v[EFFECT_NUMS.isDraftCard] = 1;
    const aux = blankAux();
    aux[AUX.slot] = i;
    record(out, 'effect', cards[i], 'stack', ps.seat, aux, v);
  }
}

/** 悬赏记录: 每条悬赏一张卡(card.effectId 是身份), 附带该敌人组的数值. */
function pushBounties(out, ctx) {
  const { ps, gd } = ctx;
  for (const b of Array.isArray(ps.bounties) ? ps.bounties : []) {
    const card = b && b.card && typeof b.card === 'object' ? b.card : null;
    if (!card || typeof card.effectId !== 'string') continue;
    const enemy = card.enemyKey ? safe(() => gd.enemy(card.enemyKey), null) : null;
    const stats = statOf(enemy);
    const v = blankNums();
    v[NUM.tier] = lin(card.tier, 6);
    v[NUM.live] = 1;
    v[NUM.count] = lin(1, 6);
    const left = Number.isFinite(b.roundsLeft) && b.roundsLeft < 90 ? Math.trunc(b.roundsLeft) : 10;
    v[BOUNTY_NUMS.battlesLeft] = lin(left, 10);
    v[BOUNTY_NUMS.count] = lin(card.count, 6);
    v[BOUNTY_NUMS.tier] = lin(card.tier, 6);
    v[BOUNTY_NUMS.coin] = lin(card.coin, 6);
    v[BOUNTY_NUMS.rounds] = lin(Number.isFinite(card.rounds) ? Math.min(card.rounds, 10) : 1, 10);
    v[BOUNTY_NUMS.multiRound] = flag(card.multiRound || (Number.isFinite(card.rounds) && card.rounds > 1));
    v[BOUNTY_NUMS.enemyFly] = flag(enemy && enemy.isFlyEnemy);
    v[BOUNTY_NUMS.enemyDef] = lin(stats.def, 800);
    v[BOUNTY_NUMS.enemyRes] = lin(stats.res, 100);
    v[BOUNTY_NUMS.enemyHp] = lg(stats.maxHp, 4000);
    record(out, 'bounty', card.effectId, 'stack', ps.seat, blankAux(), v);
  }
}

/**
 * 棋子 / 召唤物 / 装备. 三段: 棋盘(boardOrder 阅读序) → 手牌 → 可见暂存, 然后统一补一次装备
 * (host 指向携带者实体下标), 最后回填召唤物的宿主(ownerUid → 实体下标).
 */
function pushPieces(out, ctx) {
  const { ps, gd, deployMap } = ctx;
  const uidToIndex = new Map();
  const carriers = [];
  const pendingHost = [];
  const equipHand = !!ps.equipHand;
  const tempVisible = Array.isArray(ps.temp) ? (equipHand ? ps.temp.slice(0, Math.max(0, Number(gd.tempSize) || 5)) : ps.temp) : [];

  const pushOne = (piece, zone, aux) => {
    if (!piece || typeof piece.id !== 'string') return;
    const isToken = piece.kind === 'token';
    const kind = isToken ? 'token' : piece.kind === 'item' ? 'item' : 'chess';
    const v = blankNums();
    const rec = isToken ? safe(() => gd.token(piece.id), null) : kind === 'item' ? safe(() => gd.item(piece.id), null) : safe(() => gd.chess(piece.id), null);
    if (kind === 'item') {
      fillItemNums(v, ps, piece, rec);
    } else {
      fillUnitNums(v, ctx, piece, rec, isToken, aux, deployMap, zone);
    }
    const idx = record(out, kind, piece.id, zone, ps.seat, aux, v);
    if (Number.isInteger(piece.uid)) uidToIndex.set(piece.uid, idx);
    if (!isToken) carriers.push({ piece, idx });
    // 召唤物的 ownerUid 指向所属干员;棋子的 ownerUid 不存在
    if (Number.isInteger(piece.ownerUid)) pendingHost.push({ idx, ownerUid: piece.ownerUid });
    return idx;
  };

  for (const { r, c, piece } of boardOrder(ps.board)) {
    const aux = blankAux();
    aux[AUX.row] = r - FIELD.r0;
    aux[AUX.col] = c - FIELD.c0;
    aux[AUX.dir] = DIRS.indexOf(pieceDir(piece));
    aux[AUX.slot] = -1;
    const idx = pushOne(piece, 'board', aux);
    if (idx != null) {
      const v = out[idx].nums;
      if (piece.kind === 'chess' || piece.kind === 'token') v[NUM.live] = 1;
    }
  }
  for (let i = 0; i < (Array.isArray(ps.hand) ? ps.hand.length : 0); i++) {
    const aux = blankAux();
    aux[AUX.slot] = i;
    pushOne(ps.hand[i], 'hand', aux);
  }
  for (let i = 0; i < tempVisible.length; i++) {
    const aux = blankAux();
    aux[AUX.slot] = i;
    pushOne(tempVisible[i], 'temp', aux);
  }
  // 装备: 跟随携带者(zone 'stack', host = 携带者下标)
  for (const { piece, idx } of carriers) {
    const items = Array.isArray(piece.items) ? piece.items : [];
    for (let i = 0; i < items.length; i++) {
      const aux = blankAux();
      aux[AUX.slot] = i;
      aux[AUX.itemIndex] = i;
      aux[AUX.host] = idx;
      const it = items[i];
      if (!it || typeof it.id !== 'string') continue;
      const v = blankNums();
      fillItemNums(v, ps, it, safe(() => gd.item(it.id), null));
      record(out, 'item', it.id, 'stack', ps.seat, aux, v);
    }
  }
  // 召唤物 → 所属干员
  for (const { idx, ownerUid } of pendingHost) {
    const host = uidToIndex.get(ownerUid);
    if (Number.isInteger(host)) out[idx].aux[AUX.host] = host;
  }
}

function fillUnitNums(v, ctx, piece, rec, isToken, aux, deployMap, zone) {
  const { ps, gd, bonds } = ctx;
  const st = statOf(rec);
  v[NUM.tier] = lin(rec && Number.isInteger(rec.tier) ? rec.tier : 0, 6);
  v[NUM.golden] = flag(rec && rec.isGolden);
  v[NUM.price] = lin(safe(() => (isToken ? 0 : gd.chessPrice(piece.id)), 0), 6);
  v[NUM.sellPrice] = lin(safe(() => (isToken ? 0 : ps.sellPriceOf(piece)), 0), 6);
  v[NUM.copies] = lin(safe(() => (isToken ? 0 : gd.poolCopies(gd.baseIdOf(piece.id))), 0), 24);
  v[NUM.merges] = lin(safe(() => (isToken ? 0 : gd.mergeCount(piece.id)), 0), 3);
  v[NUM.count] = lin(isToken ? piece.count || 1 : 1, 6);
  v[UNIT_NUMS.maxHp] = lg(st.maxHp, 4000);
  v[UNIT_NUMS.atk] = lin(st.atk, 1000);
  v[UNIT_NUMS.def] = lin(st.def, 800);
  v[UNIT_NUMS.res] = lin(st.res, 100);
  v[UNIT_NUMS.block] = lin(st.blockCnt, 4);
  v[UNIT_NUMS.bat] = lin(st.bat, 3);
  v[UNIT_NUMS.aspd] = lin(st.aspd, 200);
  v[UNIT_NUMS.rangeCells] = lin(Array.isArray(rec && rec.rangeGrid) ? rec.rangeGrid.length : 0, 32);
  v[UNIT_NUMS.canHitFly] = flag(rec && rec.canHitFly);
  const dmg = rec && typeof rec.dmgType === 'string' ? rec.dmgType : '';
  v[UNIT_NUMS.dmgPhys] = flag(dmg === 'phys');
  v[UNIT_NUMS.dmgArts] = flag(dmg === 'arts');
  v[UNIT_NUMS.dmgHeal] = flag(dmg === 'heal');
  const cls = safe(() => placeClass(ps, rec), 'all');
  v[UNIT_NUMS.position] = lin(positionCode(cls), 3);
  if (deployMap && aux[AUX.row] >= 0 && aux[AUX.col] >= 0) {
    const r = aux[AUX.row] + FIELD.r0;
    const c = aux[AUX.col] + FIELD.c0;
    v[UNIT_NUMS.tileLegal] = flag(canPlace(deployMap, cls, r, c));
  }
  const carried = isToken ? [] : safe(() => pieceBonds(gd, piece, ctx.rules), []) || [];
  let active = 0;
  let layers = 0;
  for (const bid of carried) {
    const stt = bonds[bid];
    if (!stt) continue;
    if (stt.active) active++;
    layers += Number(stt.layers) || 0;
  }
  v[UNIT_NUMS.bondsCarried] = lin(carried.length, 3);
  v[UNIT_NUMS.bondsActive] = lin(active, 3);
  v[UNIT_NUMS.layers] = lg(layers, 64);
  const capacity = isToken
    ? Math.max(0, Math.trunc(Number(rec && rec.deployLimit) || 1))
    : safe(() => gd.equipSlots(piece.id), gd.equipPerChess || 2);
  v[UNIT_NUMS.capacity] = lin(capacity, 4);
  v[UNIT_NUMS.rarity] = lin(rec && rec.rarity, 6);
  const standIn = !isToken && safe(() => ps.fieldsStandIn(gd.chess(piece.id)), false);
  const pick = !isToken && typeof ps.diyPickOf === 'function' ? safe(() => ps.diyPickOf(piece.id), null) : null;
  v[UNIT_NUMS.specialBody] = flag(standIn || (pick && pick.charId));
  if (!isToken) {
    const lo = safe(() => ps.loadoutFor(gd.chess(piece.id)), null) || {};
    v[UNIT_NUMS.skillIndex] = lin(lo.skillIndex, 3);
    v[UNIT_NUMS.potential] = lin(lo.potential, 6);
    v[UNIT_NUMS.cultivate] = lin(lo.cultivate, 2);
    v[UNIT_NUMS.fill] = capacity > 0 ? lin((Array.isArray(piece.items) ? piece.items.length : 0) / capacity, 1) : 0;
    v[UNIT_NUMS.canMergeNow] = flag(safe(() => ps.completesChessMerge(piece.id), false));
    const tags = safe(() => garrisonShowTags(ps, piece), null);
    if (tags && typeof tags === 'object') {
      const keys = Object.keys(tags);
      const first = keys.length ? tags[keys[0]] : null;
      v[UNIT_NUMS.garrisonValue] = lin(Array.isArray(first) ? first[0] : null, 16);
      v[UNIT_NUMS.garrisonCount] = lin(keys.length, 2);
    }
  } else {
    v[UNIT_NUMS.fill] = capacity > 0 ? lin((piece.count || 1) / capacity, 1) : 0;
  }
  // 暂存区的棋子会在哪个 prep 的截止点被销毁(引擎规则: tempDue 与 prepsEnded 比较; 公开方法, 不是私有字段)
  if (zone === 'temp') {
    const due = safe(() => ctx.ps.tempDue(piece), null);
    if (Number.isFinite(due)) v[UNIT_NUMS.tempDueIn] = lin(due - (Number.isInteger(ctx.ps.prepsEnded) ? ctx.ps.prepsEnded : 0), 3);
  }
}

function fillItemNums(v, ps, piece, rec) {
  v[NUM.tier] = lin(rec && Number.isInteger(rec.tier) ? rec.tier : 0, 6);
  v[NUM.golden] = flag(rec && rec.isGolden);
  v[NUM.price] = lin(safe(() => ps.gd.itemPrice(piece.id), 0), 6);
  v[NUM.copies] = lin(safe(() => ps.gd.itemPoolCopies(piece.id), 0), 24);
  v[NUM.merges] = lin(rec && rec.upgradeNum, 3);
  v[NUM.count] = lin(1, 6);
  v[ITEM_NUMS.isEquip] = flag(rec && rec.itemType === 'EQUIP');
  v[ITEM_NUMS.isMagic] = flag(rec && rec.itemType === 'MAGIC');
  v[ITEM_NUMS.giveBond] = flag(rec && typeof rec.giveBondId === 'string' && rec.giveBondId);
  v[ITEM_NUMS.canGiveBond] = flag(rec && rec.canGiveBond === true);
  v[ITEM_NUMS.requiresBond] = flag(rec && typeof rec.requiresBondId === 'string' && rec.requiresBondId);
  v[ITEM_NUMS.upgradeNum] = lin(rec && rec.upgradeNum, 3);
  v[ITEM_NUMS.duration] = lin(rec && Number.isFinite(rec.duration) ? Math.max(0, rec.duration) : 0, 60);
  const progress = safe(() => itemProgress(ps, piece), null);
  if (progress && Number.isFinite(progress.current)) {
    v[ITEM_NUMS.progressNow] = lin(progress.current, 8);
    v[ITEM_NUMS.progressTotal] = lin(progress.total, 8);
  }
  const tags = safe(() => itemShowTags(ps, piece), null);
  if (Array.isArray(tags) && tags.length) v[ITEM_NUMS.showTagValue] = lin(tags[0], 16);
  v[ITEM_NUMS.hideInShop] = flag(rec && rec.hideInShop);
  v[ITEM_NUMS.shopExcluded] = flag(rec && rec.shopExcluded);
  v[ITEM_NUMS.mergeable] = flag(rec && rec.mergeable !== false);
  v[ITEM_NUMS.hasGolden] = flag(rec && typeof rec.goldenId === 'string' && rec.goldenId);
}

/** 商店槽: 每张可买卡一条(未售出 / 已售出都发,售出槽在玩家眼里是一个空位). null 槽不发. */
function pushShop(out, ctx) {
  const { ps, gd } = ctx;
  const shop = ps.shop && typeof ps.shop === 'object' ? ps.shop : {};
  const slots = Array.isArray(shop.slots) ? shop.slots : [];
  const layout = shop.layout && typeof shop.layout === 'object' ? shop.layout : safe(() => gd.shopSlots(shop.level), {}) || {};
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (!s || typeof s.id !== 'string') continue;
    const v = blankNums();
    const rec = safe(() => (s.kind === 'item' ? gd.item(s.id) : gd.chess(s.id)), null);
    v[NUM.tier] = lin(rec && Number.isInteger(rec.tier) ? rec.tier : 0, 6);
    v[NUM.golden] = flag(rec && rec.isGolden);
    v[NUM.price] = lin(s.basePrice, 6);
    v[NUM.merges] = lin(safe(() => (s.kind === 'item' ? 0 : gd.mergeCount(s.id)), 0), 3);
    v[NUM.count] = lin(1, 6);
    v[NUM.live] = flag(!s.sold);
    const price = safe(() => ps.priceOf(s), Number.isFinite(s.basePrice) ? s.basePrice : 0);
    v[SHOP_NUMS.basePrice] = lin(s.basePrice, 6);
    v[SHOP_NUMS.price] = lin(price, 6);
    v[SHOP_NUMS.sold] = flag(s.sold);
    v[SHOP_NUMS.frozen] = flag(s.frozen);
    v[SHOP_NUMS.affordable] = flag(!s.sold && price <= (ps.funds || 0));
    v[SHOP_NUMS.shopLevel] = lin(shop.level, 6);
    v[SHOP_NUMS.chessSlots] = lin(layout.chess, 8);
    v[SHOP_NUMS.itemSlots] = lin(layout.item, 4);
    v[SHOP_NUMS.completesMerge] = flag(s.kind !== 'item' && safe(() => ps.completesChessMerge(s.id), false));
    const aux = blankAux();
    aux[AUX.slot] = i;
    record(out, 'shopSlot', s.id, 'shop', ps.seat, aux, v);
  }
}

/**
 * offer: 待选奖励槽(ps.offers, 一条 offer 的每个槽一条) + 教鞭式的个人抉择卡(personalChoice.cards).
 * 两者都是玩家自己屏幕上的信息(m.private rewardOffer / personalChoice).
 */
function pushOffers(out, ctx) {
  const { ps, gd } = ctx;
  const offers = Array.isArray(ps.offers) ? ps.offers : [];
  const prepsEnded = Number.isInteger(ps.prepsEnded) ? ps.prepsEnded : 0;
  for (let oi = 0; oi < offers.length; oi++) {
    const o = offers[oi];
    if (!o || !Array.isArray(o.slots)) continue;
    const due = safe(() => ps.offerDue(o), prepsEnded);
    for (let si = 0; si < o.slots.length; si++) {
      const s = o.slots[si];
      if (!s || typeof s.id !== 'string') continue;
      const v = blankNums();
      const rec = safe(() => (s.kind === 'item' ? gd.item(s.id) : gd.chess(s.id)), null);
      v[NUM.tier] = lin(rec && Number.isInteger(rec.tier) ? rec.tier : 0, 6);
      v[NUM.golden] = flag(rec && rec.isGolden);
      v[NUM.price] = lin(s.price, 6);
      v[NUM.merges] = lin(safe(() => (s.kind === 'item' ? 0 : gd.mergeCount(s.id)), 0), 3);
      v[NUM.count] = lin(1, 6);
      v[NUM.live] = flag(!s.sold);
      v[OFFER_NUMS.price] = lin(s.price, 6);
      v[OFFER_NUMS.slotIndex] = lin(si, 3);
      v[OFFER_NUMS.sold] = flag(s.sold);
      v[OFFER_NUMS.sourceMerge] = flag(o.source === 'merge');
      v[OFFER_NUMS.offerTier] = lin(o.tier, 6);
      v[OFFER_NUMS.dueIn] = lin(due - prepsEnded, 3);
      v[OFFER_NUMS.picks] = lin(o.picks, 6);
      v[OFFER_NUMS.taken] = lin(o.taken, 6);
      v[OFFER_NUMS.queued] = lin(offers.length - 1 - oi, 3);
      v[OFFER_NUMS.completesMerge] = flag(s.kind !== 'item' && safe(() => ps.completesChessMerge(s.id), false));
      const aux = blankAux();
      aux[AUX.slot] = si;
      record(out, 'offer', s.id, 'offer', ps.seat, aux, v);
    }
  }
  const choice = ps.personalChoice;
  const cards = choice && Array.isArray(choice.cards) ? choice.cards : [];
  for (let i = 0; i < cards.length; i++) {
    const c = cards[i];
    if (!c || typeof c.effectId !== 'string') continue;
    const v = blankNums();
    v[NUM.tier] = lin(c.tier, 6);
    v[NUM.count] = lin(c.count, 6);
    v[OFFER_NUMS.isChoice] = 1;
    v[OFFER_NUMS.choiceIdx] = lin(i, 3);
    const aux = blankAux();
    aux[AUX.slot] = i;
    record(out, 'offer', c.effectId, 'offer', ps.seat, aux, v);
  }
}

// ---- globals ------------------------------------------------------------------------------------------------

const PHASE_ORDER = Object.keys(PHASE);

function encodeGlobals(ctx) {
  const { m, ps, gd, bonds, nextEnemies } = ctx;
  const g = new Float32Array(GLOBAL_DIM);
  const shop = ps.shop && typeof ps.shop === 'object' ? ps.shop : {};
  const round = Number.isInteger(m && m.round) ? m.round : Number.isInteger(ps.m && ps.m.round) ? ps.m.round : 0;
  const lastRound = safe(() => gd.lastRound, 15) || 15;
  const bossRound = safe(() => gd.bossRound, lastRound) || lastRound;
  const hiddenRound = safe(() => gd.hiddenRound, null);
  const bandId = ps.bandId;
  const startLp = safe(() => gd.startLp(bandId), null);
  const hand = Array.isArray(ps.hand) ? ps.hand : [];
  const temp = Array.isArray(ps.temp) ? ps.temp : [];
  const equipHand = !!ps.equipHand;
  const tempVisible = equipHand ? temp.slice(0, Math.max(0, Number(gd.tempSize) || 5)) : temp;
  const stash = equipHand ? safe(() => ps.tempPieces().length, 0) : 0;
  const activeBonds = Object.values(bonds || {}).filter((b) => b && b.active);
  let tiers = 0;
  let withMembers = 0;
  for (const b of Object.values(bonds || {})) {
    if (!b) continue;
    if (b.count > 0) withMembers++;
    tiers += Number(b.tier) || 0;
  }
  const enemies = Array.isArray(nextEnemies) ? nextEnemies : [];
  let enemyCount = 0;
  let enemyFly = 0;
  let enemyBoss = 0;
  for (const e of enemies) {
    const n = Math.max(1, Number(e && e.count) || 1);
    enemyCount += n;
    if (e && e.fly) enemyFly += n;
    if (e && (e.boss || e.tag === 'boss')) enemyBoss += n;
  }
  const stats = ps.stats && typeof ps.stats === 'object' ? ps.stats : {};
  const roundStats = ps.round && typeof ps.round === 'object' ? ps.round : {};

  g[0] = lin(round, 15);
  g[1] = lin(lastRound, 15);
  g[2] = lin(bossRound, 15);
  g[3] = lin(hiddenRound == null ? 0 : hiddenRound, 15);
  g[4] = lin(Math.max(0, PHASE_ORDER.indexOf(ctx.phase)), PHASE_ORDER.length);
  g[5] = lin(ps.lp, 32);
  g[6] = lin(startLp, 32);
  g[7] = startLp > 0 ? lin((Number(ps.lp) || 0) / startLp, 1) : 0;
  g[8] = lin(ps.funds, 12);
  g[9] = lin(ps.pendingFunds, 12);
  g[10] = lin(safe(() => gd.income(round), 0), 12);
  g[11] = lin(shop.level, 6);
  g[12] = lin(safe(() => gd.maxShopLevel, 6), 6);
  g[13] = lin(shop.upgradePrice, 12);
  g[14] = lin(safe(() => gd.refreshPrice, 1), 2);
  g[15] = lin(shop.freeRefreshes, 3);
  g[16] = flag(shop.frozen);
  g[17] = flag((Number(shop.specialRefreshCharges) || 0) > 0
    || (Array.isArray(shop.bondRefresh) && shop.bondRefresh.length > 0));
  g[18] = lin(hand.filter(Boolean).length, 10);
  g[19] = lin(hand.filter((x) => x == null).length, 10);
  g[20] = lin(tempVisible.filter(Boolean).length, 5);
  g[21] = lin(stash, 5);
  g[22] = lin(ps.deployCount, 8);
  g[23] = lin(ps.deployCap, 10);
  g[24] = lin(ps.prepsEnded, 15);
  g[25] = lin(withMembers, 23);
  g[26] = lin(activeBonds.length, 23);
  g[27] = lin(tiers, 40);
  g[28] = lg(safe(() => ps.activatedLayers(), 0), 64);
  g[29] = lin(Array.isArray(ps.bounties) ? ps.bounties.length : 0, 3);
  g[30] = lin(Array.isArray(ps.effects) ? ps.effects.length : 0, 8);
  g[31] = lin(Array.isArray(ps.offers) ? ps.offers.length : 0, 3);
  g[32] = flag(!!ps.personalChoice);
  g[33] = flag(ps.ready);
  g[34] = flag(safe(() => ps.tempBlocksReady, false));
  g[35] = lin(enemies.length, 32);
  g[36] = lin(enemyCount, 32);
  g[37] = lin(enemyFly, 16);
  g[38] = lin(enemyBoss, 4);
  g[39] = lin(roundStats.refreshes, 6);
  g[40] = lin(roundStats.buys, 6);
  g[41] = lin(roundStats.sells, 6);
  g[42] = lin(roundStats.spent, 20);
  g[43] = lg(stats.dmgDealt, 100000);
  g[44] = lg(stats.kills, 500);
  g[45] = lg(stats.leaks, 100);
  g[46] = flag(safe(() => gd.isSolo, true));
  g[47] = flag(ps.alive);
  return g;
}
