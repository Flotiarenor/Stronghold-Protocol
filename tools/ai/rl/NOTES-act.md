# 动作空间：合法意图枚举（tools/ai/rl/act.mjs）

给 solo 训练环境用的**候选意图枚举器**。策略网络对 `enumerateIntents(m, ps)` 的返回值逐个打分，选一个执行；
执行永远走引擎自己的意图入口，本文件不复制任何一条游戏规则。

```
node tools/ai/rl/act.selftest.mjs                       # 默认：solo:FUNNY、seed 8、真实一局
node tools/ai/rl/act.selftest.mjs --stress 300          # 额外对最大的 move 掩码做 300 次连打
node tools/ai/rl/act.selftest.mjs --difficulty NORMAL   # 覆盖机变（SP_DRAFT）的 choice
node tools/ai/rl/act.selftest.mjs --seed 14             # 覆盖队列里的 reward（晋升奖励）
```

## 1. 契约与实现

```js
enumerateIntents(m, ps) -> [{ type, args, apply(m, ps) }]
type ∈ buy | refresh | freeze | levelUp | sell | move | equip | art | destroy | reward | choice | ready
```

* `args` 就是客户端 `g.*` 消息去掉 `t` 的字段（`shared/protocol.js` 的 `C2S` 表，第 617–638 行）。
* `apply(m, ps)` 把同一条 `g.*` 消息交给 **`Match._handle`**（`server/match/match/intents.js:15`，平台自己用的
  意图路由，`platform.js:127` 就是它）→ `PlayerState` 方法 → 原样返回 `{ ok: true }` 或 `{ error, detail? }`。
* **合法性只由引擎判定**。枚举时只调用引擎已有的判定/读取：`ps._gate()`、`ps.handSlot(kind)`、`ps.priceOf(slot)`、
  `ps.deployMap()`、`ps._placementOf(piece)`、`ps._legal(piece, r, c[, owner])`、`ps._roomForOutOfRange(...)`、
  `ps.deployCount/deployCap`、`ps._slotPolicy()`、`ps.find/allChess/itemCards`、`m.chessExcluded`、
  `m.registry.has`、`m.spCardAvailable`。其余条件都是纯状态读取（`slot.sold`、`funds`、`itemType`、所在区、offer 槽），
  即各 handler 自己开头的那些字段。
* 枚举**不写状态、不抽 RNG**（`priceOf` 的 `onPrice` 在仓库里被约定为纯读取；`deployMap` 只是填缓存），
  所以连续调用两次结果完全相同——selftest 每次都断言这件事。
* 只覆盖 **PREP**（全部 12 类）和 **机变 SP_DRAFT**（`choice`，它有自己的 gate，不走 `_gate`）。其它阶段返回 `[]`。
* 只在 PREP + 未 ready + 存活时工作；`ready`/淘汰/别的阶段一律 `[]`。

## 2. 完整意图清单

| type | args | 合法性由哪个函数决定 | PlayerState 方法 | 客户端消息 |
|---|---|---|---|---|
| `buy` | `{slot}` | `_gate()`；槽存在且 `!sold`；`priceOf(slot) ≤ funds`；`handSlot(slot.kind) ≥ 0`（规程的装备行也走它）；chess 槽还要 `gd.chess()`、非未填充自选槽、`m.chessExcluded()` | `buy(slot)`（economy.js:244） | `g.buy` |
| `refresh` | `{}` | `_gate()`；`freeRefreshes > 0` 或 `funds ≥ gd.refreshPrice` | `refresh()`（economy.js:282） | `g.refresh` |
| `freeze` | `{}` | 只有 `_gate()`（它总是合法：切的是冻结开关） | `freeze()`（economy.js:301） | `g.freeze` |
| `levelUp` | `{}` | `_gate()`；`shop.level < gd.maxShopLevel`；`funds ≥ max(0, shop.upgradePrice)`；非 test 商店队列挂起（`m.test && ps._testShopNext`） | `levelUp()`（economy.js:309） | `g.levelUp` |
| `sell` | `{uid}` | `_gate()`；`find(uid).piece.kind === 'chess'` → 每个 `allChess()` 一个 | `sell(uid)`（economy.js:326） | `g.sell` |
| `move` | `{uid, to, dir?}`；`to` = `{area:'board',row,col}` \| `{area:'hand',idx}` \| `{area:'temp',idx}` | `_gate()`；`find(uid)` 且非 equipped；board 目标：`legalTiles(deployMap, _placementOf(piece))` 再逐个 `_legal(piece,r,c[,ownerAfter])`；换位还要 `_legal(occ, 源格)`；手牌→board 受 `deployCount < deployCap`；原位转向受 `_roomForOutOfRange`；召唤物要 owner 在场（`_moveTokenToBoard`:280）；hand/temp 目标按 `_moveToHand`:323 的分支（占用槽是 chess 要 `_legal(occ, 源格)`，是他人召唤物则要 `freeSlot` 或自己的召唤物堆） | `move(uid, to, dir)`（placement.js:21） | `g.move` |
| `equip` | `{itemUid, targetUid, replaceUid?}` | `_gate()`；`find(itemUid)` 在 hand/temp 且 `itemType === 'EQUIP'`；目标是 chess；`version.rules.benchEquip !== false` 时可在替补席；`itemForbidsDiy(rec) && chessIsDiy()` 禁配；`_slotPolicy().accepts/slotsUsed/slotCap`；满了就把目标身上每件装备作为 `replaceUid` 各出一个（缺省=最旧） | `equip(itemUid, targetUid, replaceUid)`（items.js:34） | `g.equip` |
| `art` | `{itemUid,row,col,dir?}` | `_gate()`；`itemType === 'MAGIC'`；`m.registry.has('item:'+itemKey(id))`；`round.arts < gd.maxArtsPerRound`；`inField(row,col)`；`dir` 只在 `rec.rangeGrid` 不止一格时才是决策（单格卡只出一次，缺省朝向） | `useArt(itemUid,row,col,dir)`（items.js:141） | `g.art` |
| `destroy` | `{uid}` | `_gate()`；`find(uid).piece.kind === 'item'` 且在 hand/temp（装备中的锁定） | `destroy(uid)`（items.js:177） | `g.destroy` |
| `reward` | `{idx}` | `_gate()`；`ps.offers[0]` 存在；槽存在且 `!sold`；`handSlot(slot.kind) ≥ 0`；chess 槽同 buy 的检查；`price ≤ funds` | `pickReward(idx)`（prep.js:26） | `g.reward` |
| `choice` | `{idx[, choiceId]}` | PREP：`ps.personalChoice` 打开、`round` 相符、未 ready（教鞭的三人选一）；SP_DRAFT：`m.spTurn() === ps.playerId`、`!sp.picks[pid]`、`m.spCardAvailable(card)` | `pickPersonalChoice(ps,idx,choiceId)` / `pickCard(ps,idx)`（spDraft.js:145 / 90） | `g.choice` |
| `ready` | `{ready:true}` | `_gate()`（存活/PREP/未 ready）；`!ps.personalChoice`；`!ps.commandDrafts.length`；`!ps.tempBlocksReady`（`privateView.canReady` 的同一组字段，views.js:127） | `setReady(true)`（prep.js:76） | `g.ready` |

## 3. 每类候选量级（实测）

单次备战的量级（solo:FUNNY seed 8，以及 solo:NORMAL seed 8/seed 14 各一局）：

| type | 单备战候选数 | 说明 |
|---|---|---|
| `buy` | 0–6 | 未售、买得起、且手里的同类行有空位（普通手牌，规程是装备行） |
| `refresh` / `freeze` / `levelUp` / `ready` | 各 0–1 | 布尔决策 |
| `sell` | 0–15 | 每个已拥有 chess 一个（含场上/手牌/暂存） |
| `move` | **0–1370**（实测最大 R9 的 1369） | 绝对主力：棋子 × 合法格 × 4 朝向 + 10 个手牌槽（+ 规程的 5 个装备槽） |
| `equip` | 0–~30（一局累计 ~150） | 装备 × 可装备干员；满槽时再乘"换掉哪件" |
| `art` | 0/36/144 | 手里每张法术：单格范围 36（4 行×9 列），画卷两格范围 ×4 朝向 = 144 |
| `destroy` | 0–14 | 每件未装备的道具一个 |
| `reward` | 0–2 | 队列首个 offer 的未售槽 |
| `choice` | 0–3 | 教鞭三选一 / solo 机变 3 张牌（co-op 6 张） |

实测整局分布（默认 seed 8）：`buy 43, refresh 9, freeze 9, levelUp 9, sell 65, move 5881, equip 43, art 144,
destroy 8, ready 9`，单备战分支 p50 697 / max 1408。NORMAL seed 8：15 个备战 + 2 个机变，`move 10708`，max 1326。

枚举开销（含 `_legal`/`priceOf` 的纯读取）：**p50 ≈1.4–2.2 ms，p95 ≈3–5.5 ms**（约 1400 个候选时），
即 ~30 万候选/秒，训练循环够用。

## 4. 什么算一个决策点

**定义：`enumerateIntents` 返回 ≥2 个互不相同的合法意图的状态。** 只有一个候选的状态是"被迫"（forced），
不是决策点；`[]` 不是决策点。

* **`ready` 算候选，但单独一个 `ready` 不构成决策点。** 只有 `ready` 的一步是"这回合没得选"。实际上
  PREP 未 ready 时 `freeze` 永远合法，所以"只有 ready"的被迫状态不会出现——本实现实测被迫状态为 0 个。
* **空操作不算候选，因此也不会造出决策点。** 明确排除三类：棋子落到自己格且朝向不变（`_reorient` 直接返回
  OK 但状态不变）、牌移到自己的槽（`occ === piece`）、以及同一意图的重复（按 `type+args` 去重）。理由：它们
  不改变状态、不携带信息，只会稀释候选池；"过"由 `ready` 表示。
* **`ready:false`（取消准备）不枚举**（`setReady` 不过 `_gate`，它确实合法）：它只是撤销本备战的终止动作，
  枚举它会让 Ready 后的状态变成 1 候选状态、并允许策略在 ready↔un-ready 之间反复。训练循环应把 Ready 当
  终止动作（§8 建议写进契约）。
* **一个备战不是一个决策点，而是一串。** 每执行一个意图就是新状态、新的枚举结果（selftest 在每次 apply 后
  重枚举）。实测一条贪心路径在一个备战里能连续执行 **40+ 个被接受的动作**（受 `--depth` 限制），
  所以 RL 的"步"应该是 **intent**，不是"备战"。

实测决策点数量（整局、一次真实对局）：

| 模式 | 备战决策点 | 机变决策点 | 分支 min / p50 / max | 被迫状态 |
|---|---|---|---|---|
| solo:FUNNY seed 8 | 9（R1–R9） | 0（FUNNY 无 `spRounds`） | 8 / 697 / 1408 | 0 |
| solo:NORMAL seed 8 | 15（R1–R15） | 2（R6、R9） | 7 / 837 / 1326 | 0 |

## 5. 有意不枚举的意图与已知偏差

1. **`g.ready {ready:false}`**：见 §4。
2. **no-op `move`**：见 §4。
3. **consume-on-equip 的 `equip`（博士投影、信标、寻呼模块……本次数据 24 个 item id）**：装备/替换动作本身
   可判定，但*效果*是否接受目标（博士投影对精英、信标对自选、拟态物质……）只有跑一遍效果才知道。仓库自己的
   外部 AI 摘要也因此不把它们做成快捷键（`aiDigest.js:112-117` 的注释：arbitrary plugin consumables/Arts can only
   prove eligibility by running their effect, so they remain raw-intent actions）。代价：**晋升（博士投影）不在
   动作空间里**——这是契约类型集的缺口，不是实现取舍（§8 建议加 `promote`）。
4. **`g.command` / `g.commandChoice`（指挥技能）**：只要 band 技能可用（`commandView(ps).usable`），PREP 里就有
   这个决策（solo/coop 都有），`commandView(ps)` 已经给出 `usable` + `targets`（bandCommands.js:149/108），
   可以逐字补成候选；契约的闭集里没有这个名字，所以这里没加。注意 `commandDrafts` 非空时 `ready` 会被拒——若
   训练循环只跑本枚举器，可能停在一个"只有未建模意图"的状态（那时枚举结果是 `[]`）。
5. **`g.unequip`**：只在房间规则 `rules.unequip === 'allow'` 时合法（默认锁死，bot 从不发）。
6. **插件交互窗 `g.offer` / `g.offerRefresh`**：只有 `m.offers` 非空（内容包声明了交互窗）才会开，原版 solo
   房间没有。
7. **早段阶段意图 `g.band` / `g.bandSkip` / `g.infoReady` / `g.diyBring`**：BAND_DRAFT / INFO_CHECK /
   CUSTOM_CHECK 里的真实决策（选 band 是整局最大的决策之一），但契约类型集没有对应 type，本文件在这些阶段
   返回 `[]`。一局完整的 solo 训练必须另外处理这几步（另：规程的 `diyBring`）。
8. **`art` 的效果层**：枚举给出结构上合法的 (item, tile, dir)。`画卷` 要求范围内有干员、`教鞭` 要求当前没有
   开着的选择、`神秘顾客` 要求还有可用的悬赏卡——这些是效果 handler 的最后判断，没有只读谓词；被拒时
   `apply` 原样返回引擎的 `{error}`，且**拒绝路径不写状态**（useArt 在 detach 之前 return）。selftest 把这
   一类单独统计，不当作掩码错误。
9. **test match 专属**：`m.test` 时 `buy`/`levelUp`/`rollShop` 有 test 商店队列的额外规则；正式对局不进入。
10. **规程（equipHand）**：默认数据 `config.version` 为空 → `equipHand === false`，本次实测走的是普通手牌分支；
    代码里 hand/temp 的目标是按 `equipHand` 分支写的（装备行走 `temp[0..4]`、棋子行只有 hand），但没有在
    规程数据上实测（本仓库只有默认数据可用）。
11. **隐藏溢出队列**（`temp[idx >= 5]`，只有手牌满时存在）：`move`/`destroy`/`equip` 都能枚举到它；`sell` 也
    枚举（handler 支持）。这是由 `allChess()/itemCards()` 天然覆盖的。
12. **`apply` 依赖真实 `Match`**（用 `Match._handle`）；`StubMatch` 没有这个路由，训练环境必须是真实对局。

## 6. solo 与 coop 的差异

12 个 type 和它们的 handler 两边完全一样；差异在**哪些候选存在**上：

* **机变**：solo 3 张牌、coop 6 张（`choices.js` formatCount / `generateDraft`），coop 还要洗座位顺序并轮流选，
  `choice` 只在 `m.spTurn() === ps.playerId` 时出现（非当前选牌人枚举为 `[]`）。solo:FUNNY 根本没有
  `spRounds`（`config.modes.*.spRounds`），所以 FUNNY solo 一局里没有机变决策点。
* **共享池/库存**：coop 的 chess 池复制数与自选库存翻倍（`pool.js` 头注释、`PlayerState` 头注释），只影响
  `buy`/`reward` 的候选数量，不影响形状。
* **回合节奏**：solo 是 `soloUntimed`（`infra.js:84`：休整期/机变没有倒计时，引擎等玩家自己操作）；coop 的
  备战有 deadline，`prepDeadline()` 会替未 ready 的座位随机解掉 `personalChoice` 并直接 ready（match/prep.js:187）。
  训练循环在 coop 里必须赶在计时器前动作。
* **coop 独有的 联防**（由 Match 自动结算，不是玩家意图）；**solo 独有的 `g.pause`**（且不在类型集里）。
* 其余（buy/refresh/freeze/levelUp/sell/move/equip/art/destroy/reward/choice/ready）两队模式共用同一批 handler；
  最终攻势的部署半场（`bossL`/`bossR`）由 `ps.deployMap()` 内部处理，两种模式一致。

## 7. 自测（act.selftest.mjs）

做法：用 `tools/botbench.mjs` 的同一套虚拟机（`VirtualScheduler` + 真实模拟 + 真实 Match），跑**一局真实 solo
对局**；在 `Match.scheduleBotPrep`（`enterPrep` 里、bot 行动之前）和 `Match.scheduleSpBot`（机变回合）处枚举，
因此每个观测都是真实的"轮到它做决定"的瞬间。

断言：

1. **形状**：每个候选是 `{type,args,apply}`，type 在契约闭集内，args 是普通对象，apply 是函数。
2. **确定性**：同一状态连续枚举两次，列表完全相同（不抽 RNG、不写状态）。
3. **可靠（soundness）**：在选定的决策点把 `apply` 真的调下去，检查
   * 返回的是引擎自己的结果对象（`{ok:true}` / `{error,detail?}`）；
   * 除 `art`（效果决定，见 §5.8）外，枚举出来的每个候选都被**接受**——被拒就说明掩码过度放行，测试失败；
   * 每次调用后 `collectViolations(m)`（`server/match/invariants.js:40`，引擎自己的状态不变量）必须为空，
     即没有任何候选造成部分/非法变更；
   * `ready` 之后同一玩家再枚举必须是 `[]`。
4. **深度**：每个验证备战再跑一条贪心路径（每次重枚举后取第一个静态候选）直到只剩 ready，最多 `--depth` 步。

取舍（任务允许只测一部分）：逐类各取一个代表——默认 seed 8 覆盖 10 类（缺 `reward`/`choice`），
`--difficulty NORMAL` 再加机变的 `choice` 共 11 类，`--seed 14` 覆盖 `reward`——再对最大的 `move`
掩码用 `--stress N` 连打 N 次（实测 `--stress 300` 时，一次备战就做了 317 次 apply，其中 300 次是 move，全部被
接受）。没有做"全候选逐个 apply"：`buy`/`sell`/`move` 之间互相使候选失效（买完钱变、卖完棋子消失），同一状态
只能各测一次；要穷举就得每测一个候选重建一次局面，成本是每候选一局，且没有便宜的快照（§8.7）。目前的做法是
在**实时推进的状态**中反复重枚举，反而覆盖了更多真实状态。

实测（本机 Node v24，virtual time）：

```
默认（FUNNY seed 8，--stress 300）：9 个备战决策点，分支 8/697/1408（min/p50/max），枚举 p50 1.93 ms /
  p95 3.12 ms，336 次 apply 全部被接受（其中 2 次 art 由效果判定），不变量 0 违反
NORMAL seed 8     ：15 个备战 + 2 个机变决策点，分支 7/837/1326，35 次 apply 全部被接受，0 违反
FUNNY seed 14     ：9 个备战，含 8 个 reward 候选（队列里的晋升奖励），34 次 apply 全部被接受，0 违反
```

## 8. 我认为契约需要修正的地方

1. **加 `command`（指挥技能）**。PREP 里它是真实可用的动作，`commandView(ps)` 已经给出 `usable` 与合法
   `targets`，加一个 `{type:'command', args:{effectId,target}}` 不违反"由引擎给合法性"。不加的后果：有 band
   的 solo 策略完全不用技能；且 `commandDrafts` 会让 `ready` 不可用而候选集为空。
2. **加 `promote`（或允许 consume-on-equip 的 `equip` 带"效果未验证"标记）**。否则博士投影晋升这一类动作
   永远进不了候选集（§5.3）。若不想加 type，契约至少要允许候选带一个 `unproven: true` 之类的字段，让训练器
   知道"被拒不算掩码错误"。
3. **覆盖整局**：`band`（BAND_DRAFT）、`diyBring`（CUSTOM_CHECK）、`infoReady`（INFO_CHECK）也是玩家决策；当前
   类型集只能从 PREP 开始训练。建议把类型集扩到这些阶段，或明确写"episode 从 PREP 开始"。
4. **写清 `[]` 的语义**：现在 `[]` = 没得选（ready / 非本阶段 / 被未建模意图卡住）。训练器无法区分"回合结束"
   和"卡住"，建议契约规定 `[]` 只表示"该玩家此刻没有可枚举的 PREP/机变意图"，并让 `commandDrafts` 这类状态
   要么有 type、要么有一个显式的 `blocked` 值。
   同目录的 `env.mjs`（另一条工作流）已经按本契约调用：它的决策点是 `prep` / `card` / `band` / `offer`，本枚举器
   只在 `prep` 和 `card`（机变）返回候选，`band` / `offer` 返回 `[]`，训练器在这些点应走 `env.step(null)`（引擎
   自己的回退）。实测 `createEnv({seed:8, mode:'solo:FUNNY'})` 跑完整局：10 个决策点（1 个 band + 9 个 prep）、
   `intentsSource: 'act.mjs'`、共 6042 个候选、0 引擎错误、0 卡死。
5. **写清 no-op 与反向意图的处理**：本实现排除 no-op 和 `ready:false`（§4）；契约应把这条写死，否则不同实现
   的候选集不可比。
6. **`apply` 的路由**：本实现走 `Match._handle`（与客户端同一条路，含 `g.choice` 的两条分支）。建议契约直接
   写明"apply 必须是客户端协议消息的同一路由"，并说明它需要一个真实 `Match`。
7. **（可选）给引擎加"只读试探"或便宜快照**：`art`（以及 consume-on-equip）的最终合法性只能跑效果才知道；
   一个 `dryRun` 式的效果预览（现有 `EffectDispatcher.preview` 只对 `dispatch`，对 `dispatchItem` 无效）或
   `PlayerState` 快照/回滚，能把这类"过度放行"消掉，也能让全候选逐一验证变得便宜。
8. **（训练侧建议，不是契约错误）** `move` 占候选 90%+，且同一局面里各朝向的差别通常很小。按 type 分组打分、
   对 `move` 的朝向做下采样（或先选目标格再选朝向的两段式），能显著缩小策略网络的头。
