# NOTES-obs — 观测编码规格(第一阶段)

`tools/ai/rl/obs.mjs` 把一位玩家的 `PlayerState` 快照翻成「实体记录序列 + globals」。形状是共享契约,别的 lane 依赖:

```
encodeObservation(m, ps) -> {
  entities: Array<{ kind, id, zone, owner, aux: Int32Array(6), nums: Float32Array(36) }>,
  globals: Float32Array(48),
}
```

方法论(已发表同类系统的消融结论):每张卡/道具/召唤物/敌人组一条记录,记录里是 ① 身份 `id`(喂 embedding)
② 该实体在数据表那一行的投影 ③ 引擎已经算好的后果。**不**做纯手搓的通道式棋盘张量——那会把卡的身份揉碎。
身份与区域分离:`id` 只是卡的身份(同一张卡在商店/手牌/棋盘上是同一个 `id`),区域由 `zone` 表达。

`SCHEMA`(模块导出)是这张规格表的机器可读副本:`numDimensions / auxDimensions / globalDimensions /
zones / kinds / num / unit / item / bond / band / effect / bounty / shop / offer / globals`。

## 1. 记录顺序(确定)

`band` → 全部 `bond`(`gd.bondIds` 序) → 当前指挥 → `ps.effects` → 指挥草稿卡 → `bounties` →
棋盘棋子(`boardOrder` 阅读序:行降序、列升序) → 手牌(槽位序) → 可见暂存(槽位序) →
上述用牌的装备(该卡 `items` 序) → 商店槽 → offer 槽 → 个人抉择卡。

顺序只依赖状态本身;同一状态两次编码给出相同的记录顺序与数值(自检会断言)。

## 2. 字段

| 字段 | 类型 | 含义 |
|---|---|---|
| `kind` | string,闭集 9 值 | `chess·item·token·bond·band·bounty·effect·shopSlot·offer` |
| `id` | string | 词汇表键。`chess/item/token/bond/band` = 数据表键;`effect`/`bounty`/`offer`(抉择卡)= `effects.json` 的 `effectId`;`shopSlot`/`offer`(奖励槽)= 被卖那张卡自己的 id(与它在手牌里同一个 key) |
| `zone` | string,闭集 6 值 | `board·hand·temp·shop·offer·stack`。`stack` = 不占格子的附着记录:装备(附在携带者上)、盟约、策略、效果、悬赏 |
| `owner` | int | 座位号。本 lane 只编码 `ps` 自己,所以恒为 `ps.seat`(留给多人 lane 的扩展位) |
| `aux` | Int32Array(6) | 离散列,见 §3 |
| `nums` | Float32Array(36) | 数值特征,见 §4 |

## 3. aux 列

| 列 | 下标 | 取值 |
|---|---|---|
| `slot` | 0 | 所在 zone 的位置下标:手牌/暂存/商店/offer 槽位,或装备在携带者 `items` 里的下标;不是槽位 = −1 |
| `row` | 1 | 棋盘行 `r − 9` → 0..3;不在棋盘 = −1 |
| `col` | 2 | 棋盘列 `c − 2` → 0..8;不在棋盘 = −1 |
| `host` | 3 | 本数组内宿主实体的下标:装备 → 携带者,召唤物 → 所属干员;无 = −1 |
| `dir` | 4 | 朝向 `UP0 RIGHT1 DOWN2 LEFT3`;无 = −1 |
| `itemIndex` | 5 | 该装备是宿主 `items` 的第几个;非装备 = −1 |

## 4. nums(36 列,所有 kind 同宽,直接堆成 `[n, 36]`,按 kind 掩码)

归一化算子(模块内 `lin` / `lg`):`lin(x,d)=clamp(x/d,−4,4)`,`lg(x,d)=min(2, log1p(max(0,x))/log1p(d))`,
非有限值一律 0。**没有 NaN**;缺省是 0。

**共用槽 0..7(所有 kind 同义)**

| 下标 | 名 | 公式 |
|---|---|---|
| 0 | tier | `lin(tier, 6)`(bond / band / effect 这类元记录 = 0) |
| 1 | golden | 精锐(金色)/ 已二合一 |
| 2 | price | `lin(表价, 6)`(chessPrice / itemPrice;非卡 = 0) |
| 3 | sellPrice | `lin(sellPriceOf, 6)`(引擎结算价,含效果的 `meta.sellPrice`) |
| 4 | copies | `lin(池份数, 24)`(**数据表的静态份数**,不是池存量) |
| 5 | merges | `lin(合成所需份数, 3)`(mergeCount / upgradeNum) |
| 6 | count | 召唤物堆叠数 `lin(n,6)`;其它卡 = `lin(1,6)`;元记录(bond / band / effect)= 0 |
| 7 | live | 引擎认为该记录当前生效:bond `active`、商店槽未售出、offer 未取、棋子在棋盘上 |

**单位 8..35(chess / token)**

| 下标 | 名 | 公式 |
|---|---|---|
| 8..11 | 生命/攻击/防御/法抗 | `lg(maxHp,4000)`、`lin(atk,1000)`、`lin(def,800)`、`lin(res,100)` |
| 12..14 | 阻挡/攻击间隔/攻速 | `lin(blockCnt,4)`、`lin(bat,3)`、`lin(aspd,200)` |
| 15 | 射程格数 | `lin(rangeGrid.length, 32)` |
| 16..19 | 打飞行 / 物理 / 法术 / 治疗 | 0/1 |
| 20 | 部署类别 | `placeClass` → melee0 ranged1 all2 high3,`lin(..,3)` |
| 21 | 当前格合法 | 棋盘上:该棋子能否站在自己那一格(`canPlace(deployMap, …)`) |
| 22..24 | 自身盟约 | 携带的盟约数 `lin(n,3)`、其中已激活 `lin(n,3)`、Σ层数 `lg(·,64)` |
| 25 | 容量 | 棋子 = 装备槽数 `lin(n,4)`;召唤物 = 部署上限 |
| 26 | 稀有度 | `lin(rarity, 6)` |
| 27 | 特殊体 | 补位(stand-in)或 自选 编排(出战的是别的干员)= 1 |
| 28..30 | 出击配置 | `skillIndex`、`potential`、`cultivate`(loadoutFor,补位/原型自选为 null → 0) |
| 31 | 装载度 | 棋子 `items/capacity`;召唤物 `count/deployLimit` |
| 32 | 立刻可合成 | 引擎 `completesChessMerge`(再拿一张就出精锐) |
| 33..34 | 特质实时值 | `garrisonShowTags` 首个值、特质个数(**规程**的 `{showtag_value}` 文案数) |
| 35 | 暂存到期 | 仅 `zone==='temp'`:`tempDue − prepsEnded`(`lin(·,3)`),即哪个 prep 截止点销毁 |

**道具 8..35**

| 下标 | 名 | 公式 |
|---|---|---|
| 8..9 | 类型 | `EQUIP` / `MAGIC` |
| 10..12 | 盟约相关 | 有 `giveBondId` / `canGiveBond` / 有 `requiresBondId` |
| 13..14 | 升级/持续 | `lin(upgradeNum,3)`、`lin(max(0,duration),60)` |
| 15..16 | 进度 | `itemProgress` 的 current / total(`lin(·,8)`) |
| 17 | 文案实时值 | `itemShowTags`(定期存折等)|
| 18..20 | 商店可见性 | `hideInShop` / `shopExcluded` / `mergeable` |
| 21 | 有精锐版本 | 记录里 `goldenId` 存在 |
| 22..35 | — | 保留,0 |

**盟约 8..35**

| 下标 | 名 | 公式 |
|---|---|---|
| 8 | count | `lin(count, 12)`(bondsView:含本轮作战待结算的 +1 之类) |
| 9..11 | 阈值 | `lin(thresholds[0..2], 12)`(数据里最多 3 档) |
| 12 | tier | `lin(tier, 3)`(向下计数的盟约 0/1) |
| 13 | layers | `lg(layers, 64)` |
| 14..16 | 性质 | `isCore` / `countMode`(BOARD0 BOARD_AND_DECK1 BOARD_ALL_CHESS2 → `lin(·,2)`)/ `off`(本局禁用) |
| 17 | harmony | 调和 +1 标记 |
| 18 | countsHand | 手牌也计数 |
| 19 | gapNext | 距下一档还差几人 `lin(next−count, 12)`,已满 = 0 |
| 20 | tempLayers | 本轮暂记层数 `lg(·,64)` |
| 21..22 | 模板 | 向下计数 / `noStack`(规程无层数) |
| 23 | overridden | 指挥替换了该盟约的效果(留位,当前未写) |
| 24..35 | — | 保留,0 |

**策略 8..35**:8 `startHp`(开局 LP,`lin(·,32)`)、9 `victorCount`、10 `rewardModulus`、11 绑定的盟约数、
12 有指挥链、13..14 `bandProgressView()` 的 current / total(`lin(·,8)`,无则 0)。

**效果 8..35**:8 `counter`(`lin(·,12)`)、9 当前指挥、10 指挥草稿卡、11 由抉择卡授予、
12 `cost`(指挥当前价 `lin(·,8)`)、13 `usesLeft`、14 `cooldown`、15 可用、16 `keyKind`
(0 抉择卡 / 1 内建或 DSL 处理器 / 2 其他;见 §7 的 OOV 桶)。

**悬赏 8..35**:8 剩余场次 `lin(min(left,10),10)`(官方多轮卡 99 → 10)、9 数量、10 tier、11 coin、
12 总场次、13 多轮标记、14..17 敌人的 `isFlyEnemy` / def / res / maxHp。

**商店槽 8..35**:8 `basePrice`、9 实际价(`ps.priceOf`,含 onPrice 效果)、10 已售出、11 冻结、
12 买得起(`price ≤ funds`)、13 商店等级、14..15 该等级棋盘/道具槽数、16 买下即合成。

**offer 8..35**:8 价格、9 槽位、10 已取、11 source=merge、12 offer tier、13 `offerDue − prepsEnded`、
14 `picks`、15 `taken`、16 后面还排着几条 offer、17 个人抉择卡、18 抉择卡下标、19 取走即合成。

## 5. globals(48 通道,顺序见 `GLOBALS`)

`round,lastRound,bossRound,hiddenRound,phase / lp,startLp,lpFraction,funds,pendingFunds / income,
shopLevel,maxShopLevel,upgradePrice,refreshPrice / freeRefreshes,shopFrozen,specialArmed,
handCount,handFree / tempCount,stashCount,deployCount,deployCap,prepsEnded / bondsWithMembers,
bondsActive,sigmaTiers,sigmaLayers,bounties / effects,offers,personalChoice,ready,tempBlocksReady /
nextEnemySpawns,nextEnemyCount,nextEnemyFly,nextEnemyBoss,roundRefreshes / roundBuys,roundSells,
roundSpent,statDmgDealt,statKills / statLeaks,isSolo,alive`。

`phase` = `PHASE` 键序 / 14。`stashCount` 是隐藏暂存的**数量**(见 §7)。`nextEnemy*` 来自
`m.nextEnemiesFor(ps)`(玩家屏幕上的下批敌人预览)的聚合:条目数、总只数、飞行只数、boss 只数。

## 6. 词汇表(`buildVocabulary(m)`)

顺序**完全由数据表决定**(与种子、回合、状态无关):

1. `chess.json` 键排序 → 2. `items.json` → 3. `tokens.json` → 4. `bonds.json`(按 `gd.bondIds`:identifier 升序、再按 id)
→ 5. `bands.json` → 6. `effects.json` 的 `effectId` → 7. `choices.json` 卡片的 `effectId`(兜底,当前全部已在前一步)。

每档内部按字符串排序、整表去重保首现。当前数据 827 个 id。返回值 `{ entries, index }`:
`entries[i]` 是 id,`vocabIndexOf(vocab, id)` 给下标,**不在表里 = −1(OOV)**。训练的 embedding 表 =
`1 + entries.length` 行(给 OOV 留一行),`entries` 顺序变了就必须重训。

## 7. 隐藏信息:这些**绝不**进 obs

1. **规程(`equipHand`)下 `ps.temp[tempSize..]` 的隐藏溢出队列**:`m.private` 只发 `stashCount`,身份不发。
   编码器只发可见的 `tempSize` 个槽位,隐藏部分仅以 `globals.stashCount` 出现。(默认盟约数据没有 `equipHand`,
   此时整个 `temp` 数组都是可见的,`m.private` 也是这样发的——所以此处按 `ps.equipHand` 分叉,不是一刀切。)
2. **共享池存量(`m.pool` / `m.itemPool`)与 `ps.diyStock`**:任何界面都不显示;它含别人买走的份额,是推断
   不出来的隐藏信息(编入就是泄漏)。`nums.copies` 只用**数据表的静态份数**。
3. **其他座位的一切私有状态**(手牌、暂存、funds、商店、offer、`personalChoice`、`loadout`、`ops`、`diy`)。
   本 lane 只编码 `ps` 自己。
4. **引擎内部与 RNG**:`m.rng*` 的状态、`m.bot` 的计划、bot 复盘(rehearsal)结果、`m.pool`、审计/测试日志。
5. **`hidden: true` 的 EffectRef**(引擎自己标注「不给玩家看」的那些,如信标的 `gift:*`):
   `m.effectsView` 会跳过,编码器同样跳过。
6. **`ps.counters` 原始键值**:里面混着内部记账(`pack:<uid>`、`passbook:<uid>`、band 私有计数)。
   只编码渲染出来的派生值(`itemProgress` / `itemShowTags` / `garrisonShowTags` / `bandProgressView`)。
7. **敌人波次内部**:只编码 `m.nextEnemiesFor` 的预览聚合;`waves.json` 的完整生成表、预览之外的敌人不编码。
8. **`_` 私有字段**:`_tempDue` / `_deployMap` / `_legalityStale` / `_botPrepToken` / `_standInSet` 等一律不读
   (`tempDue` / `offerDue` / `deployMap` 这类**公开方法**才读)。
9. 未编码的公开信息(不是隐藏,是本 lane 的缺口,见 §9):机变草稿(`m.sp`)、`m.bannedChess`、队友的公开数据。

## 8. 从 `PlayerState` 公开面拿不到、但规格需要的值(如实记录)

- **商店槽的实际价格**:只能调 `ps.priceOf(slot)`,它会 `dispatch(…, 'onPrice', …, { quiet: true })` 跑一遍
  效果(与 `m.private` 完全相同的调用)。它不是视图字段,但当前数据下是幂等的;若将来某个 `onPrice`
  处理器在派发里改状态或抽 RNG,编码就不再是纯读(见 §10)。
- **格子的可部署性**:`canPlace(ps.deployMap(), placeClass(ps, rec), r, c)` ——`deployMap()` 是公开方法
  (recompute 的缓存),不是视图字段。
- **悬赏/选择卡的敌人数值**:`gd.enemy(card.enemyKey)`(`m.private` 只发预览,不发敌人记录)。
- **效果的稳定身份**:`ps.effects[].id` 是**实例 id**(`doll:12`、`gift:34`、`<cardId>#56`、`dsl:<key>`),
  每局都不同、不能当词汇表键;编码器改用 `data.effectId` / `key` 的 `choice:` / `effect:` 前缀(见 §4 效果 16)。
- **`ps.diyPickOf` / `ps.fieldsStandIn` / `ps.cultivationFor` / `ps.loadoutFor`**:都是公开方法,不是视图字段;
  编码器只取它们的结论(`specialBody`、`skillIndex`、`potential`、`cultivate`),不读 `ps.diy` / `ps.ops` 原文。
- 没有读:临时暂存的"哪个 prep 到期"来自公开方法 `ps.tempDue`(不是 `_tempDue`)。

## 9. 契约需要修正的地方(建议,本 lane 未改形状)

1. **`zone` 闭集缺一个"玩家级"取值**。盟约/策略/效果/悬赏不属于 board/hand/temp/shop/offer 任何一个。
   本 lane 用 `stack`(附着在玩家身上),并在 `aux.host = −1` 区分。建议契约补 `meta` 或 `player`。
2. **`owner` 在 solo 里恒等于 `ps.seat`,是冗余的**;真正需要的是「这张装备/召唤物挂在哪张卡上」。
   本 lane 放在 `aux.host`(实体下标)。建议契约明确 `owner` 是座位号,并把宿主关系写进 `aux` 的语义。
3. **`aux` 没有规定类型**。本 lane 固定为 `Int32Array(6)`,列序写进 `SCHEMA.aux`;下游必须按同一列序读。
4. **`nums` 宽度必须全局统一**(不同 kind 不同宽会让 batch 没法堆)。本 lane 用 36,按 kind 掩码。
5. **`id` 不得按 kind 加前缀**:身份 embedding 的意义就是同一张卡在商店/手牌/棋盘共用一行。
   实现依赖「数据表之间 id 不冲突」(已核对:chess/items/tokens 前缀不同;bonds/bands/effects 前缀不同)。
6. 契约没有表达**动作**、也没有表达**机变草稿卡 / 被 ban 的干员**(两者都是公开信息)。留给下一 lane。

## 10. 未解决的风险

1. `ps.priceOf` 在编码时派发一次 `onPrice`。当前数据下幂等(自检断言 funds / board / shop 数量不变),
   但一个会写状态或抽 RNG 的未来效果会让「编码」变成有副作用的操作。
2. **OOV 桶**:内建/DSL 效果的处理器键(`builtin_round_coin` 等)不在数据表里,`vocabIndexOf` 给 −1。
   训练侧必须留一行 OOV embedding,或把采集时出现的键并进词表(那会改变词表大小 → 重训)。
3. 实体数随局面变(实测 R5:38,R13:46),batch 需要 padding + mask;没有做定长填充。
4. **多座位(co-op)完全没有队友信息**:本 lane 的 `owner` 因此在本阶段恒为常量。
5. `completesChessMerge` 是 bot 侧在用的公开方法;它若被重构,商店/offer 的"买下即合成"信号要跟着改。
6. 盟约的 `off` 依赖 `gd.modeInactiveBonds`(模式静态禁用表);若将来内容插件改成按回合禁用,
   这一列的语义要重新核对。

## 11. 自检

```
node tools/ai/rl/obs.selftest.mjs                     # solo HARD seed 1, R5(PREP)
node tools/ai/rl/obs.selftest.mjs --seed 3 --round 9  # 换种子 / 回合
```

断言:每条记录的字段集合与数组类型、`nums`/`globals` 有限且落在 [−4,4]、棋盘坐标归一化、
`aux.host` 指得通、记录数与状态对得上(bond 数 = `gd.bondIds.length`、棋盘/手牌/商店槽数)、
词汇表两次构建顺序相同、数据表 kind 的 id 不 OOV、同状态两次编码给出相同顺序与数值、
第二个休整期 + COMBAT 阶段形状不变、9 个 kind 全被覆盖(自然对局抽不到的 item/token/bounty/effect/offer
用引擎自己的 `acquireItem`/`equip`/`newPiece`+`stow`/`addBounty`/`pushRewardOffer` 造,不伪造内部结构)、
以及强制 `equipHand` 时隐藏暂存的卡**既不出现也不泄漏 id**。
