# H0 人类示范录制器（`tools/ai/rl/human-recorder.mjs`）

> 目标配置（按 lead 2026-12 的更新）：官方版本 **`act3autochess@V3_1_1`**（第三期下半 = `LOBBY_DEFAULT_VERSION`）、
> 模式 **`coop1:ABYSS`**（`mode_multi_abyss`）、真人固定用策略 **「复奏」= `band_bonus`**（totalHp 18）开局。
> 新增文件只有：`human-recorder.mjs`、`human-recorder.selftest.mjs`、本文件、`out/human-recorder-selftest/` 下的冒烟产物。
> **没有改 `server/**`、没有改任何既有 NOTES/数据/py、没有 git、没有装依赖、没有联网。**
> 自测环境：Windows 11，Node v24.22.3，i9-13900KF（单进程，virtual time）。数字随机器负载有波动，下面给了两次运行的范围。

## 0. 结论（先读）

1. **能回退，且不用快照：回退 = 用同一 seed/版本重建 Match + 重放已确认的意图前缀。** 在目标版本 + `band_bonus` 上，
   一局 68 步的脚本对局对 **每个前缀长度 K=0..68** 重建重放：状态+六条 RNG 流的 digest **69/69 一致**、候选集合
   **68/68 一致**、最终 `m.result` **逐字节一致**（见 §5）。
2. **代价很小**：本机一局 68 步全量重放 368–651 ms（重建 Match ≈1 ms + 重放 368–650 ms）；回到第 33 步
   （重放 33 个意图）93.8–173.3 ms。中段回退在 0.1–0.2 s 量级。逐字节精度见 §5。
3. **现实可行的录制路径是 headless 终端**（本原型）：真人用终端命令打真实的 `Match + VirtualScheduler` 对局，虚拟时钟
   在思考期间不前进，所以不需要在计时器里抢操作。**浏览器 UI 目前不能选 seed、也没有任何回退**；要在浏览器里回退必须改
   server/lobby（见 §7），所以按硬规则没有动它。
4. `structuredClone(Match)` / `structuredClone(PlayerState)` 实测抛 `DataCloneError`（函数 `info() {}` 克隆不了），
   快照路线不可用；只有 `privateView()` 是可克隆的普通 JSON。
5. 版本切换必须按版本文档的顺序：`getVersionData(id)` → `setData(data)` → `installOfficialBounds(officialBoundsOf(data))`
   → 之后才 dynamic import Match/scheduler/act。本文件用 `prepareVersion(version)` 封装，默认 `LOBBY_DEFAULT_VERSION`
   = `act3autochess@V3_1_1`，模式由 `officialModeId` 选到 `mode_multi_abyss`，`Match.version = 'act3autochess@V3_1_1'`。

---

## 1. 调查事实（只读；行号来自本仓库当前文件）

### 1.1 一局 Match 怎么用指定 seed 起

- 引擎入口：`new Match(opts)` + `m.start()`（`server/match/Match.js:296-563`）；`opts.seed` → `this.seed = (Number(seed) >>> 0) || 1`
  （`:308`）；六条 RNG 流 `rngSetup/rngShop/rngWaves/rngDraft/rngBots/rngMeta` 全部由 `createRng(deriveSeed(seed, name))`
  派生（`:444-450`，`server/sim/rng.js`）。`Match` 的构造选项见 `Match.js` 头注释与 `:296-563`。
- 引擎选项里还有 `scheduler`（默认 `RealScheduler`；测试/工具传 `VirtualScheduler`）、`BattleClass`、`botRehearsal`、
  `botStrategy`/`botStrategySeats`、`clientCombat`、`verify`、`version`、`data` 等（`Match.js:160-181, 351-421`）。
- `tools/botbench.mjs:83-98`：`new VirtualScheduler()`；全 bot 座位 `ai_0..`；`officialModeId(data.config, mode, difficulty)`
  选 modeId；`bad` 的 `Match` 用 `scheduler: sched, botRehearsal, botStrategy: 'legacy'`，`send/broadcast/onEnd` 空回调。
  然后 `runMatch`（`tools/ai/run-match.mjs`）不断 `sched.runNext()`。
- `tools/matchrun.mjs:112-165`：同一套；`--humans N` 把前 N 个座位标 `isBot:false` 并设 `autoplay=true`（交给 bot 打）。
- `tools/ai/rl/env.mjs:317-345`：`createEnv` 用 `VirtualScheduler` + 真实 `Match`；所有座位都是 `ai_i` 的 bot 座位，
  actor 座位的 `botStrategySeats[seat]` 是一个 `{id, decide()}` 外部策略对象；`decide` 返回 `true` 后引擎把相位留在原地、
  回到调度器，`reset()`/`step(intent)` 推进。`env.step` 走 `intent.apply(m, ps)`（`act.mjs` 的 `applyIntent` →
  `Match._handle`）。`teacher.mjs`/`run-parallel.mjs` 用同一套。
- 大厅的 seed：`server/lobby.js:571-592` `this.seedFn = seedFn || (() => randomInt(2**32))`；`startMatch` 在
  `:2206-2264` 取 `seed = this.seedFn() >>> 0` 并放进 `opts.seed`。**`startServer(opts)` 接受 `seedFn`/`MatchClass`**
  （`server/index.js:96-127`、`server/http/websocket.js:58,74`），但 `node server/index.js`/`npm start` 只用
  `startServer({ roomCode })`（`server/index.js` 末尾）——**没有 CLI/环境变量 seed**，默认每次对局随机；日志里有
  `[lobby] <code> match #N starting (… seed <seed>)`。测试用 `startServer({ seedFn: () => 4242 })` 注入固定 seed。
  也就是说：**浏览器 UI 不能选 seed；要打固定 seed 的浏览器对局，只能自己写一个 `startServer({ seedFn })` 的启动脚本**。

### 1.2 客户端意图的入口与类型

```
浏览器 public/js → WebSocket → server/net.js（按 shared/protocol.js 的 C2S 校验）
  → lobby → Match.handle(playerId, msg)                       server/match/match/platform.js:37-41
  → _handleSeatIntent(ps, msg)（校验、mark、flush）             platform.js:105-135
  → _handle(ps, msg)（switch msg.t）                           server/match/match/intents.js:15-70
  → ps.buy / ps.move / ps.equip / ps.useArt / …（PlayerState 方法）
```

- `g.*` 分支（`intents.js:16-63`）：`infoReady, bondGroup, rerollVote, band, diyBring, bandSkip, bandFocus, buy, command,
  commandChoice, refresh, freeze, levelUp, sell, move, equip, art, destroy, unequip, reward, choice, offer, offerRefresh,
  ready, emote, watch, peek, autoplay, pause, unitStats, leave, test`；`b.progress / b.result / b.rehearsalResult` 是报告。
- `act.mjs` 的 `INTENT_TYPES`（12 类）：`buy, refresh, freeze, levelUp, sell, move, equip, art, destroy, reward, choice, ready`。
  `enumerateIntents(m, ps)` 只覆盖 **PREP** 与 **SP_DRAFT 的机变 `choice`**；`apply` 与客户端同路：`m._handle(ps, {'t':'g.'+type, ...})`
  （`act.mjs:390-395`；`NOTES-act.md` §2、§8 还列了未建模的 `band / infoReady / diyBring / command / commandChoice / offer / unequip` 等）。
- `Match.handle` 会拒绝 bot 座位（`platform.js:39`：`ps.isBot → NOT_IN_ROOM`），所以录制器像 `act.mjs` 一样直接走
  `Match._handle(ps, msg)`（`env.mjs` 的 actor 也是 bot 座位，见 §3）。

### 1.3 已有的 replay / 快照 / 重连：能复用什么

- **`server/match/testTrace.js` + `testReplay.js`**：仅 `opts.test === true` 的房间装输入日志：记录所有平台输入
  （`start/handle/setLoadout/onDisconnect/onReconnect/onLeave/...`）和**每个调度器回调的执行顺序、时间与步数**；
  `replayTestMatch(data, entries)` 是离线开发者 API，按日志重放整局、步数上限与截断在 `TEST_JOURNAL_CAP = 4096` 行。
  它是"整局测试日志重放"而不是"交互式检查点"，正常房间不装日志，也不适合回退。
- **大厅的 "replay"**（`server/lobby.js` 的 `buildReplay/replayFor`、`room.replay`）只是把上一局结束时的 `m.public`/`m.result`
  帧在重连时重发，不是对局状态重放。
- **`onReconnect`**（`platform.js:198+`）重发 `m.public`/`m.private`/战场 `b.start`，是视图级 resync，不是引擎回滚。
- **客户端战斗回放** `public/js/battle/replayStore.js`（IndexedDB）只存 **BattleSpec**，重放的是单场战斗 sim；不是整局 Match。
- 全仓库 grep `rewind|rollback|undo|回退|撤销`：没有对局级回退/检查点功能。
- **structuredClone 实测**（本机 Node v24.22.3，一局开始时的决策点）：
  `structuredClone(Match)` → `DataCloneError: info() {} could not be cloned.`；`structuredClone(PlayerState)` 同样
  （ps 上有 `m` 引用与函数）；`structuredClone(ps.privateView())` → OK。`Match` 还持有 `sched`、`registry`（含函数）、
  `DataSource`、回调、`Map`/循环引用，所以快照路线要先重写这些可序列化边界，本原型不采用。

### 1.4 `env.mjs` 的一个实测注意点（没有改它）

`env.step()` 在应用一个**非终止**的 prep 意图后把 `pending` 置空、再 `advance()`；在 solo:FUNNY seed 8 实测
`env.step(buy)` 之后 `env.decision === null`、`env.stalled === true`、`env.intents() === []`（买完同一回合的后续动作
没有决策点可接）。所以本录制器没有复用 `env.step`：`RecorderMatch.choose()` 在决策 `complete()` 之前保持同一个打开的
决策（`buy → move → ready` 是一串步），只在 `complete()` 或 `valid()` 失效时才 `advance()`。

### 1.5 目标版本与策略（实测确认）

- `shared/versions.js`：`DEFAULT_VERSION = 'act2autochess'`（旧兜底），`LOBBY_DEFAULT_VERSION = 'act3autochess@V3_1_1'`；
  `act3autochess@V3_1_1` 的 `dir = versions/act3autochess-v3_1_1/`，数据在 `data/versions/act3autochess-v3_1_1/`
  （`config.json` 的 `version.id = 'act3autochess@V3_1_1'`、`family: regulation`、`rules: {equipHand: true, bondDraw: regulation}`）。
  `tools` 里的 `toolVersion` 默认仍是 `act2autochess`，所以**不能**用 `toolVersion`/`getData()` 的默认值当目标版本。
- 该版本 `config.modes.mode_multi_abyss`：`type: MULTI, difficulty: ABYSS, lastRound 14, bossRound 14, hiddenRound 15,
  spRounds [3,9,11], maxShopLevel 6, upgradePrices [5,8,11,12,13], prepTime 65–195s, equipHand true`；61 个 band，含
  `band_bonus`（`bands.json`：`name: 复奏`、`totalHp: 18`、`skills[0].desc` =【二重奏】每回合首次晋升精锐干员时获得 1 次额外晋升奖励）。
- 版本运行方式照 `server/match/host/entry.js:137-172` 与 `test/helpers/versionReplay.mjs:12-19`：
  `getVersionData(id)` → `setData(data)` → `installOfficialBounds(officialBoundsOf(data))` → 再 import Match。
  本文件 `prepareVersion(version)` 就是这四步（dynamic import Match/scheduler/act），之后 `new Match({..., data, version})`，
  `Match.version` 变为该 id、`this.modeId = mode_multi_abyss`。selftest 第 [1] 段打印：
  `version=act3autochess@V3_1_1 modeId=mode_multi_abyss bands=61 hasBand_bonus=true bandName=复奏 totalHp=18 hasMode=true`。

---

## 2. 目标配置怎么开一局、怎么回退（真人操作）

```powershell
# 在仓库根目录；默认 --version 就是 LOBBY_DEFAULT_VERSION（act3autochess@V3_1_1），写出来更醒目
node tools/ai/rl/human-recorder.mjs --version act3autochess@V3_1_1 --seed 1080 `
  --out tools/ai/rl/out/human/act3autochess-V3_1_1-coop1-ABYSS-s1080.jsonl
```

- 模式默认 `coop1:ABYSS`（`--mode` 可改）；座位默认 `seat 0`（唯一座位，`ai_0` 的外部策略座位）；`--rehearsal` 默认 0
  （coop1 只有真人一座，机器人排练不参与；其他 coopN 模式下 bot 队友可给 `--rehearsal 6`，本文件的数字都是 0）。
- 开局是 `step 0 R0 BAND_DRAFT`、61 个 band 候选。**固定选「复奏」**：
  - 直接输入 `pick band_bonus`（按 args 里的唯一文本找候选；输出 `✓ step 0 band {"id":"band_bonus"}`）；或
  - `ls band` 看到 `#43 band band_bonus 「复奏」` 后 `pick 43`（第三期数据里它排在第 44 个；顺序是数据顺序，别硬编码）。
- 之后每回合 PREP 显示 `[step N] R? PREP kind=prep candidates=…`，用命令操作：
  - `ls`（各类型数量）/ `ls buy`、`ls band`、`ls move`、`ls move <uid>`、`ls move board`…（按类型/args 文本过滤）
  - `ls` 的每行带 `#idx`；`show <idx>` 看完整 `{type,args}`；`pick <idx>` 选它（被引擎拒绝时**不记录**为一步，会打印错误）
  - `state` 看牌桌文本（行 9–12 × 列 2–10，格内是占用者 uid，右侧是 deployMap 的 m/r 类别）+ 商店/手牌/temp/羁绊
  - `undo` 回到上一步重选；`back <step>` 回到第 step 步（0 起）重选；`goto <rowId>` 跳到任意一行记录之前（**可跨到已
    放弃的分支**；`steps` 最近 12 条里给出 rowId）
  - `steps` 看最近记录（`x` = 已 discarded）；`save` 物化文件；`quit` 结束并写文件
- 每个 `pick` 自动物化 `<out>.jsonl` + `<out>.manifest.json`（追加日志 `<out>.journal.jsonl` 同步写）。
  退出（`quit`/EOF）时再写一次。
- **回退时发生什么**：`back k` / `goto` 用**同一 seed/版本**重建 Match，把前缀意图逐个在新 Match 上重放；重建后与
  该行记录的 digest 和候选集合比对，不一致则**中止回退并保留当前局**（`rollback-failed` 进 journal），一致才切换。
  被放弃的行标 `discarded: true`（保留在 JSONL 里）；回退后重新选同一意图会生成新的 rowId 行；旧的保持 discarded。

对真人的交互要求：会玩这个游戏、愿意在终端输入命令；会看 `ls` 的类型与 `#idx`；每步候选可到 945（move 占绝大多数，
用 `ls move <uid>` 过滤）。**这是功能性原型，不是舒适的游戏 UI**；要认真采集人类数据，下一步应做浏览器 UI（§7）。
虚拟时钟在等待输入时不前进，所以没有 prep 倒计时、不会因超时被 auto-ready——这与真实大厅不同（见 §7）。

---

## 3. 回退设计：为什么是"重放"而不是快照

- 一组「录制步」= 当前状态下的一次选择。每行存下 `state`（`ps.privateView()` 原始 JSON）、`digest`、六条 RNG 的
  `state()`、`candidates`（合法意图的 `{type,args}` 序列）、`chosen`、`intent`、时间。
- **重建**：相同 `seed/version/mode/seat/rehearsal` + 相同 actor 策略对象（`decide` 只登记决定并返回 `true`）+
  其他座位相同的 legacy bot → 逐意图重放。每个意图都在新局上**重新枚举**候选并用 `type + 稳定 JSON(args)` 找到同一个
  候选，再经它的 `apply(m,ps)`（= `Match._handle(ps, g.*)`）执行；找不到/被拒绝就抛错，不会悄悄错位。
- `advance()` 直到引擎向 actor 的外部策略要决定（`decide` 返回 true 后回到调度器）；`choose()` 只在当前决策
  `complete()` 或 `valid()` 失效时 `advance()`，否则保持同一决策（PREP 里多步）。只有虚拟时间**已到期**的零延迟回调
  会在 `pumpDue()` 里执行（不推进虚拟时钟）。
- **快照为什么不用**：见 §1.3（structuredClone 失败）；把 Match/PlayerState 手动拆成可序列化数据需要改引擎的
  registry/scheduler/回调边界，远超原型范围。
- **精度**：digest = SHA-256(按 key 排序的精确 JSON 序列化) of `{view: privateView(), round, phase, uidSeq, deadline,
  rng{6 streams}, pool.snapshot(), itemDebt, teamLp, bossPool{hp,maxHp}}`；候选集合另算。这是**所选权威字段的逐值相等**
  （不是堆的逐字节 dump），再加上最终 `m.result` 稳定 JSON 的逐字节相等。selftest 还检查 `m.errorCount === 0`。
- **决策点类型**：`band`（`gd.bandIds()` 去掉 `m.bandTaken`；与 env.mjs 的 band 候选同源）、`card`（SP_DRAFT，经
  act.mjs 的 `choice`）、`prep`（act.mjs 的 12 类）、`offer`（插件窗口，**不支持**）。在 coop1:ABYSS 的一局里实测是
  `band 1 + prep 65 + card 2 = 68` 步（seed 1080）。
- **座位的口径**：actor 以 `isBot:true` 的 `ai_0` 座位登记（`botControlled = isBot || left || autoplay`，
  `server/match/player/basics.js:29`），`botStrategySeats[0] = {id:'human-recorder', decide(){…; return true}}`。
  合法性与规则完全由引擎判定；和真人座位的差别：`loneHuman/soloUntimed` 计时判定按 bot 座位算（coop1 的 1 个全 bot
  座位 → 计时器会 arm，但本原型用 `VirtualScheduler`、等待输入时不 `runNext`，所以**不会触发**）；`Match.handle`
  会拒绝 bot 座位，因此直接调 `_handle`；`send/broadcast` 是空回调、不调 `flush()`（flush 只影响视图发送）。
  这不是"另一个引擎"，决策与结算都是真实的 Match 代码。

---

## 4. JSONL / journal / manifest 契约（`sp-human/1`）

`<out>.jsonl`：一行一个录制步（**所有**行，包括被放弃的；`discarded` 区分）。

| 字段 | 说明 |
|---|---|
| `schema` | `"sp-human/1"` |
| `rowId` | `<sessionId>:<n>`，会话内唯一；`gotoRow(rowId)` 用 |
| `version` | `"act3autochess@V3_1_1"`（`LOBBY_DEFAULT_VERSION`；旧版本跑时写对应 id） |
| `seed` | 引擎 seed（`m.seed = (seed>>>0)||1`） |
| `mode`, `seat` | `"coop1:ABYSS"`, `0` |
| `round`, `phase`, `kind` | 该步所在回合（band 时 round=0）、引擎相位、决策类型 `band|prep|card|offer` |
| `step` | 该步在**当时**路径上的下标（0 起）；同一步在替代分支里会有多行（不同 rowId/branch） |
| `parentId` | 前一步的 rowId（root 为 null）；`gotoRow` 沿它回溯前缀 |
| `branch` | 每次回退/跳转后 +1 的分支号 |
| `state` | `ps.privateView()` 的原始 JSON（与 teacher `sp-teacher/2` 的 `state` 同源；棋盘/手牌/商店/羁绊/本回合预览等） |
| `digest` | 上述权威字段的 SHA-256（校验重放；也含 RNG 与共享池） |
| `rng` | 该步六条 RNG 的 `state()`：`rngSetup/rngShop/rngWaves/rngDraft/rngBots/rngMeta` |
| `candidates` | 该状态下全部合法候选，顺序 = 枚举器输出顺序，`[{type,args}]`；`band` 是 `{type:'band',args:{id}}` |
| `chosen` | 所选候选在 `candidates` 里的下标 |
| `intent` | `{type,args}`，= `candidates[chosen]`（selftest 回读时逐行验证） |
| `stateAt`, `decidedAt`, `thinkingMs` | 该状态可用的 wall time（ms epoch）/ 做出选择的时间 / `max(0, 差)`（**仅参考，不进引擎**） |
| `discarded` | `false` = 当前保留路径；`true` = 被回退放弃的分支（**不被当作示范**） |
| `discardedByRollbackTo`, `discardedAt` | （仅 discarded 行）回退到的 step / 时间；被 `gotoRow` 恢复时删除这两个字段 |

- **BC 用法**：示范 = `rows.filter(r => !r.discarded)`，按 `step` 升序应是 `0..n-1` 连续。每行有 state（模型输入的原始
  来源）、候选集合、`chosen`（标签）。候选的 `args` 里 `to`/`uid` 等都是引擎格式（`move.uid` 是数字 uid，`dir` 是
  `UP/RIGHT/DOWN/LEFT` 或数字编号由 act.mjs 的规则决定）；读取方如需 `obs.mjs` 的实体特征，可用本文件的
  `replayPrefix` 重放到该行再 `encodeObservation(m, ps)`/`encodePlacement(m, ps, candidate)`；或像 teacher 读取方那样
  对 `state` 写通用压平器（`py/supervised.py:state_to_records` 同思路）。行里没有 embed 编码后的向量。
- `<out>.journal.jsonl`（追加）：`session` / `row` / `reject`（被引擎拒绝、未记录成步）/ `rollback`（`to, targetRowId,
  prefixIntents, discarded[], revived[], constructMs, startMs, replayMs, totalMs, digestOk, candidatesOk, perStepMs`）/
  `rollback-failed`。崩溃后可从这个日志恢复行（原型未实现 `--resume`）。
- `<out>.manifest.json`：`version, seed, mode, modeId, seat, rehearsal, rows{total,retained,discarded,branches},
  retained{steps,byKind,byRound}, outcome`（= 最终 `m.result`，含 `victory/roundsPassed/reason/players[]`；未完成为
  null）、`ended/stalled`、`final{round,phase,digest}`、`replays[]`、`files`。**对局结果不在 JSONL 行里**（行按对局结束
  前的决策取），看 manifest 的 `outcome`。
- 文件大小（seed 1080，68 步）：`.jsonl` 3.62 MB、`.journal.jsonl` 3.62 MB；平均 54.5 KB/行（state 6.0 KB + candidates
  47.9 KB），最大行 82.1 KB，最大候选数 945。回退产生的 discarded 行也留在 `.jsonl` 里。

---

## 5. 实测（目标版本 + band_bonus）

命令：`node tools/ai/rl/human-recorder.selftest.mjs`（默认 version=`LOBBY_DEFAULT_VERSION`、seed 1080、mode
`coop1:ABYSS`、rehearsal 0；输出在 `tools/ai/rl/out/human-recorder-selftest/`）。脚本策略是**很弱的夹具策略**
（会选 band_bonus、奖励、升级、买、装备、用牌、上人、最多 2 次刷新、ready），**不是强玩家**，写出的 JSONL 也**不是
训练数据**，只是验证工程链路。

- 录制：68 步（band 1 / prep 65 / card 2），R9 淘汰（`roundsPassed: 8`）；`m.errorCount = 0`；策略被拒 0 次；
  约 1.9–2.7 s wall（包含每步物化 JSONL/manifest）；首步 `intent = {"type":"band","args":{"id":"band_bonus"}}`（复奏）。
- `structuredClone`：`Match`、`PlayerState` → `DataCloneError`（`info() {} could not be cloned.`）；`privateView()` → OK。
- **全前缀重放**：K=0..68 共 **69 个前缀**各新建一局重放：digest 一致 **69/69（0 mismatch）**；K<N 的 68 个前缀候选
  集合一致 **68/68**；K=N（整局）最终 digest 一致且 `m.result` 稳定 JSON **逐字节一致**
  （`summaryMismatch=false, finalDigestMismatch=false`）。digest 已覆盖六条 RNG 的 `state()` → 同 seed + 同意图前缀
  ⇒ 同状态、同 RNG；最终结果同。
- **代价**（同一次 selftest，ms；`construct` = new Match，`start` = m.start() 到第一决策，`replay` = 重放 K 个意图）。
  两次运行的波动给范围；table 是最终一次：

  | K（重放意图数） | 0 | 12 | 24 | 36 | 48 | 60 | 68（整局） |
  |---|---|---|---|---|---|---|---|
  | construct | 1.8 | 1.1 | 1.2 | 0.8 | 1.2 | 1.2 | 0.9 |
  | start | 0.2 | 0.2 | 0.1 | 0.1 | 0.1 | 0.1 | 0.1 |
  | replay | 0 | 24.6 | 108.5 | 160.8 | 389.6 | 556.7 | 649.8 |
  | total | 2.1 | 25.9 | 109.8 | 161.7 | 390.9 | 558.0 | 650.8 |

  另一遍（同命令、不同时刻）整局 68 步 replay **368.1 ms** / total 368.8 ms；K=24 约 83 ms、K=48 250 ms、
  K=60 310 ms。两遍的最小二乘斜率 **5.83–9.89 ms/步**（重放阶段）。**不是线性**：跨回合的前缀要重新模拟该回合的
  战斗与结算，后期回合更重；单步开销中位数远小于这个斜率。回退到第 33 步（重放 33 个意图）：`replay 93.8–173.3 ms`，
  合计 `94.6–174.6 ms`（含构造/启动/校验）。结论：**中段回退 0.1–0.2 s、整局重放 <0.7 s
  （本机）**。
- **回退语义 selftest**：先重放 34 步再 `rollback(33)`：`digestOk=true candidatesOk=true`，1 行 discarded；在 step 33
  选另一个合法候选成功；JSONL 行数=1+新分支，retained 连续、manifest 计数一致。`gotoRow` 回已放弃分支：先跳到
  step 7 的行（丢弃 3 行）→ 选一个不同的候选（替代分支）→ 跳到旧分支 step 9 的行：**revived=2, discarded=1,
  path=9, digestOk/candidatesOk=true**；JSONL 9 retained + 2 discarded 连续一致。
  注意一个坑：digest 含 `rngBots`，selftest 策略**不能**在录制时调用会消耗引擎 RNG 的 helper（例如
  `m.bot.pickBand`）；真人的 `g.*` 选择不会消耗 `rngBots`。第一次 selftest 正是因此 digest 不一致，改为只用候选
  选择（固定 `band_bonus`）后 69/69 通过。

---

## 6. 已知限制 / 需要 server 改动才能解决的点

1. **浏览器真人路径**（现实玩法的唯一舒适路径）需要 server/lobby 工作，本原型没做：
   - 选 seed：可在 `tools/ai/rl/` 写一个启动器 `startServer({ seedFn: () => SEED })`（**不改 server** 也能做）；`MatchClass`
     也可以传入自定义 subclass 记录 `handle(playerId,msg)`（同理不改 server）。但注意 `MatchClass` 会被 lobby 用在
     所有房间；多人房间/多个对局要按房间筛选 seed 与录制对象。
   - **回退**：要在运行时把 `room.match / room.matchCtx.match` 换成重放好的新 Match、dispose 旧局、给浏览器发完整 resync、
     取消浏览器侧正在跑的 `b.start` 战斗（clientCombat 默认 true，浏览器自己模拟战斗并向服务器报告 `b.result`），
     还要处理 lobby 的 `room.replay`、匹配计时器等。这需要改 `server/lobby.js`（及可能的 `server/match/match/platform.js`
     或房间层），超出"只动 `tools/ai/rl/`"的硬规则 → 没有做，只在这里给出方案。
   - 另外，真实大厅用 `RealScheduler`：bot 的排练按 wall-clock `botSliceMs`(8 ms) 切片、回合 deadline 真实走时，所以
     "seed + 意图前缀 → 同状态"在实时大厅里**不保证**（除非像 `testTrace` 那样把计时器步数也录下来，或把重放放到
     `VirtualScheduler` 的同配置 replay）。本原型全部用 `VirtualScheduler` + 虚拟时间，所以上面的 69/69 才成立。
2. **原型没有限时**：`VirtualScheduler` 等待人类输入时不前进，coop 的 prep deadline 永不触发；真实大厅的 prep 有
   65–195 s 计时。对 BC 数据这未必是坏事，但和"完整 coop1:ABYSS 对局"的实时体验不同，NOTES 必须记住这一点。
3. **act.mjs 的覆盖面缺口**（见 `NOTES-act.md` §5/§8）：`g.command / g.commandChoice`（band 指挥技能）、`g.unequip`、
   `g.offer / g.offerRefresh`（插件交互窗，原版没有）、`g.bandSkip`、`g.bandFocus`、`g.ready(false)` 不在候选里；
   `equip` 的 consume-on-equip 效果层可能被引擎拒绝（本录制器遇到拒绝只打印并保持原状态，不记成步，真人可换一个
   候选）。某些 band 的指挥技能在 PREP 会生成 `commandDrafts` 并挡住 `ready` → 那时 `enumerateIntents` 可能返回 `[]`
   （实测第三期别的 band 有 5000 步循环卡死的夹具现象）。**首选 `band_bonus`（复奏）本身没有主动指挥技能（PASSIVE），
   seed 1080 全程 0 拒绝 0 卡住**；但若真人遇到 `[]`，用 `undo/back` 或 `quit`，不要期望原型能解决未建模意图。
4. 第三期的 `equipHand: true`（装备行走 temp 0..4，`act.mjs` 有分支但作者未在规程数据上实测）：本次 selftest 的 65 个
   prep 步里 0 次拒绝、0 引擎错误，说明枚举 + apply 在这局是通的；但夹具策略不是高手，**未验证**所有装备/效果边界。
5. **未实现**：`--resume`（从 `.journal.jsonl` 继续/恢复）、行压缩（候选列表是每行全量，~48 KB/步；一个 400 步的
   对局可能 ~20 MB）、`obs.mjs` 编码向量直接入行、插件 `offer`、多人 `coopN` 的真人 + bot 队友场景实测（coop1 没有
   bot 队友；`coop2/3/4` 的 `botRehearsal` 与其它座位的外部策略未跑）、`privateView` 之外的全内部字段等价（digest 是
   选定权威字段不是堆 dump）。
6. **只写 tools/ai/rl/**：`human-recorder*.mjs`、本 NOTES、`out/human-recorder-selftest/` 下的 selftest 产物；前一个
   act2autochess 基线的旧产物已删掉，避免混淆。
7. 建议的下一步（按价值排序）：
   - 若真要用浏览器：做 (a) 固定 seed 的 `serve-seeded` 启动器 + 记录 `handle` 的 `MatchClass` 包装（不改 server），
     取得 (state、候选、真实 g.*) 行——用于 BC 可行；回退仍需 (b) 的 lobby 集成。
   - 需要回退的浏览器体验：在 (a) 上加"替换 live Match + resync + 取消客户端战斗"的 lobby 接口（改 `server/lobby.js`）。
   - 数据侧：按 `SCHEMA.md` 风格为 `sp-human/1` 写 reader / 验证器（`candidates[chosen] === intent`、retained 连续、
     digest 重放可按 `replayPrefix`），并把 `privateView` → 模型输入特征接上 `obs.mjs` 的 `encodePlacement`。
   - `--resume`：从 journal 的 row 事件恢复内存行 + 当前路径，再用 `replayPrefix` 回到当前步。

---

## 7. 文件与复现命令

| 文件 | 说明 |
|---|---|
| `tools/ai/rl/human-recorder.mjs` | 录制器 + `RecorderMatch` + `replayPrefix` + `HumanRecorder`（行/journal/manifest/回退/goto）+ 终端 CLI + `prepareVersion` |
| `tools/ai/rl/human-recorder.selftest.mjs` | 自动验证（夹具策略 + 全前缀重放 + rollback/goto + structuredClone） |
| `tools/ai/rl/NOTES-human-recorder.md` | 本文件 |
| `tools/ai/rl/out/human-recorder-selftest/act3autochess-V3_1_1-coop1-ABYSS-s1080.*` | selftest 的 JSONL/journal/manifest + `.rollback-check.*` + `.goto-check.*` + `.selftest.json`（夹具，**非训练数据**） |
| `tools/ai/rl/out/human-recorder-selftest/act3autochess-V3_1_1-coop1-ABYSS-cli-check.*` | CLI 冒烟（`pick band_bonus` → `steps` → `quit`） |

```powershell
node tools/ai/rl/human-recorder.selftest.mjs                       # 默认 version=LOBBY_DEFAULT_VERSION, seed 1080（期望 failures=0）
node tools/ai/rl/human-recorder.selftest.mjs --seed 1021            # 任意 seed；目标版本下 46 步那次也通过（旧产物已删）
node tools/ai/rl/human-recorder.selftest.mjs --seed 1080 --max-prefix-checks 20  # N>20 时只抽样 K（默认 N<=200 全前缀都检查）
node tools/ai/rl/human-recorder.mjs --help
node tools/ai/rl/human-recorder.mjs --version act3autochess@V3_1_1 --seed 1080 --out tools/ai/rl/out/human/x.jsonl
```

`HumanRecorder` 的 `--out` 已存在时默认拒绝覆盖（`--force` 清掉旧的 jsonl/journal/manifest 再开始）。
`--force` 只影响自己 `--out` 对应的那三个文件。
