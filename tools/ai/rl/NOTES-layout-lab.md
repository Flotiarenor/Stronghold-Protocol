# NOTES-layout-lab — 「布局采集台」v0：本地浏览器里不用重启的「摆阵 → Ready → 结果 → 接受 / 重摆」循环

一个本地服务：打开游戏页（正常 UI，**测试房间**）→ 机器人先用 unit-score 购买臂把这一回合买好 → 你在棋盘上**重新摆放**
（g.move / g.equip 等正常布阵交互）→ 点 Ready → 这一场 Battle 正常打（浏览器侧 clientCombat）→ 服务端读出结果
（leaks / layerGains / damageDealt / killed）→ 游戏页里的**「布局」悬浮 dock**（和内置「测试」dock 同一套样式）上
「**接受 → 下一回合**」或「**重新摆放（同一状态）**」。重摆由服务端用重放 + 给浏览器重发 m.public/m.private 完成，
**不需要重启、不需要刷新页面、不需要命令行**。质量标签就是 Battle 结果本身，没有人工打分。看完战斗是默认；战斗进行中
dock 上还有「**⏭ 跳过战斗**」，直接让这一场算完并结算（结果照常记录）。

**v2 改动（本版）**
- **默认 `--arm` 从 `all` 改为 `chess`**：unit-score 模型只在可负担的 **chess 槽位**里选（legacy 自己挑道具时也会被换成
  最好的 chess 槽），从源头止损「R1 买道具 → 只买到 1 个干员」的问题。模型权重/特征没改。
- **不硬编码 R1 定式**：玩家先后给过 R1 定式（买 2 个 chess、重复优先、剩余钱/买不起 → 冻结），`layout-opening.mjs`
  曾接上跑通过（seed 1001：R1 买 2 人），但玩家后来明确「不要用硬规则定式限制，要模型学」→ 该模块**保留但已不接**
  （`layout-lab-match.mjs` 不再 import 它；`labInfo` 里没有 opening 字段）。替代方向见 §7 的回合条件对照实验。
- **「布局」dock 可拖动 + 可复位**（见 §1）；**新增「跳过战斗」**（见 §2.2）。后续按玩家澄清取消点击穿透：
  Dock 现在正常接收指针事件，和 `TestConsole` 一样。
- `labInfo` 增加了 `level / owned / upgradePrice / deployCap / skip` 这些诊断字段（记录格式不变，只加了 `skip` 这一种新行）。

## 1. 启动 / 玩家步骤

```powershell
node tools/ai/rl/layout-lab.mjs                         # http://127.0.0.1:3000/?lab=1
node tools/ai/rl/layout-lab.mjs --port 3010 --seeds 1011,1012,1018,1025,1035,1036,1037,1080 --arm chess
```

参数：`--port`（0 = 随机）/ `--host`（**必须是回环 127.0.0.1**，测试房间的闸门 `server/testMode.js` 对回环/私有监听才放行
`SP_TEST_MODE=1`；给了公网/LAN 地址时 testEnabled=false，启动器会打印警告，此时房间不是 test 房、内置「测试」dock 不出现，
但布局 dock 仍显示）/ `--seeds`（每开一局取下一个 seed，默认 1011,1012,1018,1025,1035,1036,1037,1080）/
`--arm`：**`chess`（默认）** 只重排 chess 槽位；`all` 同旧版（chess+道具）；`same-kind` 跟 legacy 的槽位同类型；`off`
不重排（仪表对照）/ `--band`（默认 `band_bonus`=复奏）/ `--out`（数据目录，默认 `tools/ai/rl/out/layout-lab`）。
版本固定 `act3autochess@V3_1_1`、`coop1:ABYSS`（`mode_multi_abyss`、1 个座位无 AI 队友）。

玩家：
1. 打开启动器打印的 `http://127.0.0.1:<port>/?lab=1`。`?lab=1` 只做一件事：大厅的「测试房间」勾选框默认勾上
   （`public/js/screens/lobby.js` 的 `asTest` 初值；勾选框还是测试模式那个，可手动取消）。没有 `?lab=1` 时行为不变。
2. **创建房间：同盟 → 终极（ABYSS）→ 开始**。测试模式开着 → `welcome.testMode=true` → 大厅出现「测试房间」勾选项（已预勾）
   → 客户端 `room.create` 带 `test: true`。机器人自动答完 INFO_CHECK / 策略选择（复奏）/ 自选编队（不带）/ 机变选牌，
   并替你买好这一回合的东西；中间那些界面会一闪而过（不用点）。
3. 到第 1 回合 PREP，棋盘/手牌/商店是你的。游戏页里出现**两个测试风格的悬浮 dock**：
   - 内置**「测试」**dock（`public/js/ui/testConsole.js` 的 `TestConsole` / `testSidebar/panel.js`，`m.public.test===true` 且房主时出现）：
     状态（LP/队伍生命/无限资金/跳到回合…）、干员、装备、盟约、敌人、木桩；反引号键开关、拖动；
   - **「布局」**dock（现在由 `public/js/ui/aiLabDock.js` 的 `LayoutLabDock` + 共用 `DockFrame` 渲染，`m.public.lab===true`
     时才渲染）：**正常接收指针事件**（不再有容器的 `pointer-events:none` 或按钮上为穿透加的 inline `pointer-events:auto`）。
     收起的「布局」小按钮、展开后的「↺ 复位」「接受 → 下一回合」「重新摆放（同一状态）」「⏭ 跳过战斗」都按正常 CSS 交互，
     面板正文（含空白/左侧）能接收滚轮和触摸滚动。
     - **默认位置**：不在右下角（玩家指出右下角是「开始对局 / 准备」按钮那一带），而是在**测试 dock 默认位置的右侧**
       （`dockHome()` 的 `x + width + gap`，同一行：顶栏下方、手牌/商店上方 —— 战场左上的空区）。几何核对过
       `dockObstacles()` 的 HUD 盒（topBar / team / bonds / ready / hand / shop / funds）：1280×720、1366×768、1920×1080
       下默认的「布局」小按钮与它们**零重叠**（ready 按钮在右上，手牌/商店在底部，dock 不碰）。
     - 收起时是一个琥珀色小按钮「布局」（与「测试」按钮同一套 `.testconsole__tab` 样式）。
     - **可拖动**：收起的小按钮本身就能拖（按住拖 > 4px 移动；不移动就是点击=开/合）；展开后拖头部空白处也可以。
       位置存在 localStorage `sp.layoutLabPos`（`{x,y}` 视口 px），开合状态存 `sp.layoutLabOpen`。
     - **复位**：展开后头部的小按钮「↺ 复位」；或**右键**「布局」小按钮（收着也能右键）→ 删掉 `sp.layoutLabPos` 回到默认位置
       （旧版本可能存过挡按钮的位置，用这个一键清掉）。没有存位置时用的是默认 home，不受旧坐标影响。
     - **Escape** 收起（展开时）；反引号键仍归「测试」dock。
     - 展开后显示：状态行（如「第 R 回合：机器人已买好（资金 X，手牌 Y）→ 在棋盘上摆好阵容，点游戏里的「准备」」）、
       结算后的 `leaks / killed / layerGains / damageDealt` 四个数、按钮「**接受 → 下一回合**」「**重新摆放（同一状态）**」；
       **战斗中**（COMBAT，等结果时）显示状态「战斗中：等它打完，或点「跳过战斗」…」+ 按钮「**⏭ 跳过战斗**」。
4. 摆阵（拖拽/朝向/装备都是游戏本身的布阵交互），点游戏里的「准备 / Ready」。战斗在浏览器里照常打（看完是默认；
   中途不想看就点「⏭ 跳过战斗」→ 立刻结算；或点「重新摆放」丢弃这一场回到同一状态）。
5. 战斗结算后（SETTLE 起 `m.lastResults` 有结果），布局 dock 显示结果 + 两个按钮：
   - 接受：这一尝试记为 accepted=true；对局继续，**下一回合**（机器人重新买东西）的状态自动出现。
   - 重新摆放：这一尝试记为 accepted=false；服务端把**同一回合摆阵前**的状态重建出来（见 §2）并推给浏览器，棋盘回到摆阵前
     （你的摆法被丢弃），可以再摆、再 Ready；每次尝试（含弃掉的）都落盘。
6. 对局打完 → dock 显示「本局结束」；在游戏界面再开一局（下一个 seed 由 `--seeds` 轮转）。

控制接口（给 dock / 脚本）：`GET /__lab/status`（= 服务端 `labInfo()`）、`POST /__lab/accept`、
`POST /__lab/rearrange {"round":R}`（R 可省：默认当前 pending / 最近一次结算的回合）、`POST /__lab/skip`（跳过战斗）、
`POST /__lab/shutdown`。

## 2. 样本从哪来 / 循环怎么转（`layout-lab-match.mjs`，match host 模块）

match host 子进程里跑的是自定义的 `Match` 外观，内部是真正的 `server/match/Match.js` + 版本数据（host 已经 setData）。
对局只有**一个人类座位**（浏览器的会话），`opts.test === true`（测试房）。除了摆阵，一切都由服务端按购买臂
（`--arm`，默认 `chess`；`bot-unit-score.mjs` + `createBotPrepSteps`）替玩家做：

- **非 PREP 的等待**（INFO_CHECK / BAND_DRAFT / CUSTOM_CHECK / SP_DRAFT）由外观自动作答：
  `g.infoReady`（带 setupRevision）、`g.band band_bonus`、`g.diyBring []`、机变 `g.choice { idx = legacy botPickCard(...) }`。
- **PREP 的购买**：钩住 `inner.enterPrep`，把 bot 的 prep 生成器跑到「第一次 arrange 之前」：
  `createBotPrepSteps({ arrangeSteps = 停住的生成器, equipItems = noop }).prepBegin(...)`；依次执行
  `takeOffers / sellJunk / buyLoopSteps(fillOnly) / levelUp / buyLoopSteps / takeOffers / levelUp(spare) / planSpendSteps /
  spendDown / maybeFreeze`，骨架第一次调用 `arrangeSteps` 时生成器**挂起**。跑之前：`ps.autoPickCommands()`、
  `botUseCommand(...)`、按 `botIntent` 设 `ps._botSelf`（focus 主盟约）；装上 `armUnitScoreBuyHook(m, ps, { rerank: arm })`；
  这期间 `ps.isBot` 临时置 true（bot 专属规则与臂一致，同步恢复）。**equipItems 被跳过**——装备由玩家在浏览器里决定。
  `arm='chess'` 时：legacy 想买 chess 槽 → 模型在该店**可负担的 chess 槽**里重排；legacy 想买道具 → 也被换成模型选的最好
  chess 槽（`bot-unit-score.mjs` 的 `chess` 模式），所以**不会买道具**；但 **R1 买几个、买谁完全由模型 + legacy 的
  buyLoop 决定**，没有任何硬规则。
- 购买完成后 `markPublic/markPrivate/flush(true)` → 浏览器收到这一回合摆阵前的 m.public + m.private。此时 `awaiting=true`。
- 玩家 `g.ready` → 引擎 endPrep → clientCombat 开战（b.start）→ 浏览器打 → b.result → COMBAT 结束 → SETTLE；外观钩住
  `inner.settle`，从 `m.lastResults.get(pid)` 取 `leaks`（counted）/ `killed` / `total` / `layerGains` / `damageDealt`
  （**四舍五入到整数**，见 §3）/ `perfect` / `coins` → `lastResult` + 这次尝试的 result。**跳过战斗**走的是同一条
  `settle` 路（见 §2.2）。
- **接受**：只是记账（accepted=true）。对局本来就继续：SETTLE 之后下一回合的 enterPrep 又会跑购买。若玩家没点接受、
  直接在新回合里动了棋子 → 上一回合的尝试在收到第一个 g.* 时自动记为 accepted（`by: auto-next`）。
- **重新摆放**：`labRearrange(round)` → `_rebuildTo(round)`：新建一个真正的 `Match`，用 `PacedScheduler`（虚拟时钟、
  `clientCombat:false`）从 LOBBY 重来：自动作答非 PREP 阶段 → 每回合的 enterPrep 钩子再跑同一个购买生成器（确定性）→
  把**玩家在本回合之前已接受的 g.\* intent** 按记录顺序喂给引擎 → 到「round R PREP 且购买已跑完」停下；
  `snapshotState()` 的 sha256 digest 必须等于当初摆阵前记下的 digest（不同则放弃、保留旧实例）；一致才把调度器
  `resume()` 成真实计时器、换掉旧实例、`_resync(ps)` 重发 m.public + m.private（= 浏览器回到同一状态，不用刷新）。
  实测重建 **8–12 ms**。重建后的新实例 `_battleSeq` 被抬高（+1000×代数）：否则重打的这一回合会拿到已经打过的同一个
  battleId，测试用 simClient（以及按 battleId 记住已结束战斗的客户端）会把它当重发而不回 b.result。battleId 不进 digest。
- 每次尝试（`ready` → `result` → `decision`）都落盘；`attempt` 行是最终记录。
- **客户端标记**：外观在 `_hook` 里包一层 `inner.publicView()`，给公共视图多加 `lab: true`（引擎自己的 test 字段原样保留）
  —— `LayoutLabDock` 只在 `m.public.lab === true` 时渲染。
- `g.test` 不进重放历史（`SKIP_TYPES` 含 `g.test`）：限流按调度器时间计，虚拟重放可能拒绝 live 接受过的命令；所以
  **摆阵前用测试 dock 改过状态 → 之后「重新摆放」会在状态校验失败（`STATE_MISMATCH`，旧对局原样保留）**。只读查看不受影响。

### 2.1 测试模式对流程的影响（已核对，含最小处理）

`room.create test:true` → `Match.test = true`；引擎里 `this.test` 的分支逐项看过：
- **deadline / 计时**：`setDeadline` 在 test 下默认与普通局相同（`testTimers !== false`）；`startDraftTurn` 的
  `if (this.test) this.setDeadline(0)` 只影响**有计时的**策略/机变回合——coop1 单人（`loneHuman` → `soloUntimed`）本来就没计时。
  **唯一要处理的**：测试 dock 的「关闭计时」（`g.test timers off`）会把 `setDeadline(秒, fn)` 的回调**挂起**（SETTLE 的
  `afterSettle` 也是这种 deadline）→ 打完这一场后回合不推进。外观的 `settle` 钩子里若发现 `test===true && testTimers===false`，
  就通过引擎自己的 `applyTestCommand(ps, {t:'g.test', cmd:'timers', args:{on:true}})` 重新打开计时（记一条 `test-timers-on`
  JSONL 行；默认开着，实测从未触发）。
- **journal / trace**：test 且 `opts.journal !== false` 时引擎会 `installTestTrace`（把 `m.sched` 换成带日志的包装、把
  `handle/start/...` 也包住，每个 timer/input 写成 `[test-input]` 日志，上限 4096 行）。lab 构造 InnerMatch 时传
  `journal: false` → 不装 trace（`m.sched` 保持同一个 PacedScheduler，重放/resume 路径不受影响，也没有日志刷屏）。
  `g.test` 指令的校验/审计、`m.testLog` / `m.testTimers` / `m.testActions` 都不依赖它（`labInfo.test.journal` 恒为 false）。
- **其它**：`endPrep` 的 `if (this.test) beginPractice(this)` 只在 `ps.practiceMode` 被 `g.test practice` 设过时才有作用；
  `afterSettle` 的 `jumpPending` 只在主动 `g.test round` 跳回合时触发；`finish` 里 test 只多写 `result.test/testActions`。
  `m.public.test === true`、`m.public.testTimers === true`、`m.public.testLog` 出现在公共视图（内置测试 dock 用）。
- 结论：**test 模式下 `摆 → Ready → 打（或跳过）→ 重摆 → 接受 → 下一回合` 与之前一致**（selftest 在 test 房里整套跑通，§4）。

### 2.2 「跳过战斗」怎么实现的（`labSkip()`，`POST /__lab/skip`；无 server 改动）

流程回顾：玩家 Ready → 引擎 `startCombat()` 为人类座位建 `_ccField({kind:'normal', …})` 并把 `b.start` 发给浏览器
（`f.mode='client'`、`f.authority=pid`、`f.result=null`）；浏览器用 `createBattleFromSpec(spec, ds, …)` 跑完再发 `b.result`；
服务端 `_onResult` 校验后 `f.result=v.result → _fieldDone(f) → _maybeFieldsDone() → _finishCombat()`（把每人的
`lastResults` 记好）→ `DELAYS.COMBAT_END` → `_afterCombat()` → `settle()`（lab 的外观在这里抓结果）→ … → 下一回合。
另外引擎自带「权威者沉默/掉线 → 服务端接管」的路径 `_runOnServer(f, reason)`：用**同一份 `f.spec`**建服务端战斗
（`_specBattle(f.spec)` → `HeadlessJob`，正常战斗一次算完）→ `f.result = run.result`，并给原权威发
`b.end {reason:'takeover'}`；它本来会在「战场时钟走到这场战斗自然结束」时才 `_fieldDone`（`_armRelease`）。

`labSkip()` 只做三件事（tools 侧，调用引擎自己的方法）：
1. 找 `inner.fields` 里我方仍在跑的 client 场（`f.cc && !f.done && f.mode==='client' && f.authority===pid`）；只支持
   `kind==='normal'`（回合普通战斗）。没有可跳的 → `WRONG_PHASE`；遇到 boss/hidden/联防场 → `UNSUPPORTED`（dock 的
   `skip.available` 只数 normal 场，其它情况不显示按钮）。
2. 临时 `inner.headlessSliceMs = Infinity`（引擎自己 `_runOnServer` 里就有一条 `!Number.isFinite(this.headlessSliceMs)` 的
   同步跑完分支）→ `inner._runOnServer(f, 'lab-skip')`：`HeadlessJob.run(Infinity)` 在**同一次调用里**把这场战斗算到结束
   （同一份 BattleSpec、同一个 `BattleClass`/`ds`、确定性 sim），`f.result`/`f.resultSource='server'`/`f.endGt` 就位；
   恢复 `headlessSliceMs`。
3. 立即 `inner._fieldDone(f)`（取消 `_armRelease` 的 doneTimer）→ `_maybeFieldsDone()` → `_finishCombat()` →
   `lastResults` → 照常 `_afterCombat → settle()`。所以结果是**这场战斗真实的 sim 结果**，不是 forceEnd/假结果；记的
   attempt 与打完看完全一样（`_afterSettle` 抓 `pending.result`）。浏览器那边收到 `b.end {reason:'takeover'}` 后自己的
   runner 收尾；它此后发来的 `b.result` 因为 `f.mode!=='client'` 被 `_onResult` 忽略。

验证（selftest §4 步骤 [6]）：R1 同一摆法打了两次——attempt#1 由浏览器（simClient）跑完回报；rearrange 回到同一状态后再摆
同一子 → Ready → **POST /__lab/skip** → `{ok:true, skipped:1, ms≈38, fields:[{kind:'normal', resultSource:'server',
endGt:36.83, elapsedMs:2}]}` → 立刻拿到结果，且五个数 **leaks / killed / total / layerGains / damageDealt 与 attempt#1 完全相同**
（4 / 0 / 4 / 0 / 696）；`/__lab/accept` 后照常到 R2。JSONL 多一行 `kind:'skip'`。注意点：接管的 doneTimer 被取消是瞬时
结算的原因；`verify` 模式下接管与正常接管同一条路；boss/hidden 场有共享血池的限额计账（`_creditBoss` 预算）不适合瞬时跳过，
所以没做。

## 3. 数据格式与落盘（`--out`，默认 `tools/ai/rl/out/layout-lab/`）

每局一个 JSONL：`lab-<seed>-<startedAt>.jsonl`（status 的 `outFile`；`startedAt` = 本进程时钟毫秒）。一行一个事件（追加写）：

| kind | 字段 | 含义 |
|---|---|---|
| `handover` | `round, digest, ts` | 摆阵前状态交给玩家（bot 已买好）；digest = `snapshotState` 的 sha256 |
| `ready` | `attempt, sampleId, round, ts, layout` | 玩家按 Ready：**布局标签** `layout = {board:[{key,uid,kind,id,golden,row,col,dir,items[]}], deploy, cap, tiers, activeBonds, layers, funds, level, hand[], temp[]}`（board 含 chess+token，排序按 uid） |
| `result` | `attempt, round, ts, result` | **战斗标签** `{leaks, killed, total, perfect, layerGains:{bondId:n}, layerGainSum, damageDealt, coins, lpAfter}`（leaks = counted，来自 `m.lastResults`；**`damageDealt` 取整**——浏览器结果经 `compactResult` 本就取整，服务端跳过战斗的结果是原始浮点，取整后两种来源的标签一致） |
| `decision` | `attempt, accepted:true|false, by: button|auto-next|unready, result` | 接受 / 重新摆放 / 取消准备 |
| `attempt` | `id, sampleId, seed, round, arm, ts, layout, result, accepted, decidedBy, decidedAt` | 该尝试的最终记录（一局里 attempt 自增） |
| `rearrange` | `round, ok, digestOk, ms, detail` | 一次重建（含丢弃后重摆、以及退回更早回合） |
| `skip` | `round, ts, ok, skipped, ms, fields:[{field, kind, resultSource, endGt, elapsedMs}]` | 一次「跳过战斗」（服务端接管瞬时结算） |
| `test-timers-on` | `round, ok, ts` | 仅当测试 dock 关过计时并被 lab 在 settle 处重新打开时才有（实测未出现） |

`sampleId = "<seed>:R<round>"`（同一回合多次尝试用 attempt id 区分）；meta（arm / band / 版本 / test）在 status 里。
本次只**新增** `skip` 行与 `damageDealt` 取整，原有各行的字段没变。

## 4. 验证

### 4.1 selftest（无头 ws + 共享 sim 当「浏览器」）

`node tools/ai/rl/layout-lab.selftest.mjs --seed 1011`（26 s；子进程 launcher `--port 0 --arm chess --seeds 1011`，
`TestClient` + `attachWsSimClient`）：

1. `GET /__lab/status`：`testEnabled:true`、live=null；游戏页 HTML 不含 `__lab`（无注入），`GET /__lab/` 404；
2. ws：`room.create coop/ABYSS/act3` **带 `test: true`** → `contentReady` → `room.start` → 不点确认到达 R1 PREP
   （auto: infoReady=1 band=1 diy=1 economy=1；private: band_bonus lp=18 **hand=2、funds=0** → chess 臂下 R1 买了 2 个干员、0 道具）；
   m.public 帧断言 `test===true`、`lab===true`、`testTimers===true`；`labInfo.test={on:true,timers:true,journal:false}`、
   `arm==='chess'`；
3. move → Ready → simClient 打完回报 → attempt#1：leaks=4 killed=0/4 layerGains=0 damage=696；
4. `POST /__lab/rearrange {round:1}` → `{ok:true, digestOk:true, ms:8–12}`；棋盘/手牌/资金回到摆阵前 → awaiting；
5. 再摆 → Ready → **跳过战斗**（§2.2）→ skipped=1、ms≈38 → 结果与 attempt#1 五个数全等（4 / 0 / 4 / 0 / 696）→
   `POST /__lab/accept` → accepted=true → **R2 awaiting**（funds=0 board=1）；
6. 进 R2 后再 `rearrange {round:1}`（迟到的重摆）→ digestOk=true、ms≈12 → 回 R1 awaiting、attempts 仍 2；
7. JSONL：ready=2 result=2 decision=2 attempt=2 rearrange=2，另有 skip=1；attempt#1 accepted=false、#2 accepted=true；
8. 继续 R1→R2→**R3 awaiting**（R3 机变：auto.card=1）→ 4 条 attempt accepted=[false,true,true,true]；
   末尾 `g.test funds {amount:9999}` → ok、`m.public.testLog` 出现 `funds/ok`、`testActions=1`、private.funds=9999。

### 4.2 干跑 `layout-lab-dryrun.mjs`：默认 chess 臂的购买/升级节奏（seed 1001，**无 R1 硬规则**）

`node tools/ai/rl/layout-lab-dryrun.mjs --seed 1001 --rounds 5`（无头：每回合等 handover → 把手牌摆上盘 → Ready → 等结果 →
accept；只用来量购买与升级）。默认 `--arm chess`、`--out tools/ai/rl/out/layout-lab-dryrun/`。

| round | handover 资金 | 店等级 level | 下一级价 upgradePrice | 拥有 chess (owned) | deployCap | 摆前手牌（买到的） | 本回合 leaks |
|---|---|---|---|---|---|---|---|
| R1 | 0 | **1** | 5 | **2** | 8 | 2 个干员（chess_char_1_08_a、chess_char_1_02_a），0 道具 | 0 |
| R2 | 0 | **1** | 4 | 4 | 8 | 3 个干员 | 0 |
| R3 | 0 | **1** | 3 | 7 | 8 | 6 个干员 | 8 |
| R4 | 0 | **2** | 8 | 9 | 8 | 8 个干员 | 3 |
| R5 | 0 | **3** | 11 | 9 | 8 | 8 个干员 | 7 |

读法：R1 收入 4 → 买 2 个 2 费干员 → 资金 0；R2 收入 5 → 买 2；R3 收入 6 → 买 3（此时 owned 7 < deployCap 8 →
legacy `levelUp()` 的 `boardReady` 不成立，R3 仍 L1）；R4 收入 7，先买若干 → owned ≥ 8 → `levelUp()` 触发，**R4 到 L2**；
R5 到 L3。也就是：**默认 `--arm chess`（不硬编码定式）下 seed 1001 已经是 R1 买 2 个干员，R1–R4 的店等级 = 1 / 1 / 1 / 2**，
R4 触发升级；R2/R3 没升（人类 8 局里 5/8 在 R3 到 L2，这一项默认臂还没学到/没对上）。玩家要求的「R1 2 人 + R3/R4 levelUp」
里：2 人与 R4 升级达成，R3 提前升级未达成（见 §7：部署中的 linear 只吃候选特征、看不到 round；换用带上下文/回合特征的模型
可以学到「R1 不买道具」，但升级/刷新时机不在 buy 打分器的决策范围内——它只重排 legacy 的 buyLoop 槽位选择；要学 R2/R3
的「升级优先于第三买」需要让模型也控制 levelUp/refresh，这是下一步，不是这版）。
（定式接上时同一干跑是 R1 owned 2 → R2 4 → R3 7 → R4 L2 → R5 L3，与默认 chess 臂完全相同；所以 R1 的「2 人」不是定式带来的，
是 `--arm chess` + legacy buyLoop 本来就买 2 个。）

### 4.3 dock 的静态核对

- `node --check public/js/ui/aiLabDock.js`、`public/js/ui/testConsole.js`、`screens/game.js`、`screens/lobby.js` 通过；
  `node tools/i18n.mjs check --all --strict` 仍 0 missing（新 dock 文案是写死的开发工具文字，不走 `t()`，i18n-ignore）。
- 几何核对（`testDock.js` 纯函数）：默认 home = 测试 dock 的 home 右侧；1280×720、1366×768、1920×1080 下，默认的
  「布局」小按钮 (70×26 px 估) 与 `dockObstacles()` 的 ready / hand / shop / funds / topBar / team / bonds **零重叠**；
  容器现在是正常指针事件（`pointer-events:auto` 来自 `.testconsole`，不再内联 none），面板正文可交互。没有真浏览器自动化（见 §5）。

## 5. 限制 / 没做的

- 没有用真浏览器自动化验证 dock 的渲染/拖动/滚动/跳过按钮点击（无头验证到 `m.public.test/lab`、`labInfo.skip.available`、
  `POST /__lab/skip` 的结算结果；`LayoutLabDock` 只做了语法检查 + 几何纯函数核对 + 按 `CommandEditor`/`TestPanel` 同类写法）。
  `--host` 不是回环时测试闸门关，内置「测试」dock 不出现（启动器会提示），布局 dock 仍显示、循环仍可跑。
- 跳过战斗只支持 `kind==='normal'` 的回合战斗（boss / hidden / 联防场不支持：`UNSUPPORTED`，dock 在那些场不显示按钮）。
  跳过由服务端用同一份 spec 跑完再瞬时结算（`resultSource:'server'`）；浏览器侧战斗被 takeover 结束。它是瞬时完成——
  以后若把 `_armRelease`/共享血池的节奏改了就需重看 §2.2。
- 只支持单人类座位 coop1:ABYSS + act3autochess@V3_1_1；装备与摆位由玩家；bot 自动装备被跳过；测试 dock 的「关闭计时」会被
  lab 在 settle 处自动重新打开；用测试 dock 改过状态后「重新摆放」会 `STATE_MISMATCH`（旧对局保留）。
- 「接受」只是记账；对局在 SETTLE 后自动进下一回合的购买；在新回合里动棋子会把上一回合的尝试自动记为 accepted。
- 一局打完 → 回大厅；下一局在游戏界面重新开（seed 按 `--seeds` 轮转）。没有整局汇总/断点续存。
- **没有硬规则定式**：R1/R2 买什么、买几个、冻结/刷新/升级时机全部来自 legacy buyLoop + unit-score 槽位重排；`--arm chess`
  只是「不选道具」的约束，不是回合脚本。R1 买 2 人是模型+legacy 在当前 seed 上的结果，不保证每个 seed/每次都对。

## 6. 文件

- `tools/ai/rl/layout-lab.mjs` — 启动器：`SP_TEST_MODE=1`、`startServer` + `matchHost.matchModule = layout-lab-match.mjs`、
  `/__lab/{status,accept,rearrange,skip,shutdown}` 五个 HTTP 路由；无注入/无页面。默认 `--arm chess`；打印 `/?lab=1`。
- `tools/ai/rl/layout-lab-match.mjs` — match host 外观：`journal:false`、`publicView` 加 `lab:true`、自动作答、购买臂、
  结果读取（`damageDealt` 取整）、`labInfo/labAccept/labRearrange/labSkip`、重放重建+resync、timers 兜底、JSONL。
- `tools/ai/rl/layout-lab.selftest.mjs` — §4.1 的验证（test 房、chess 臂、含跳过战斗）。
- `tools/ai/rl/layout-lab-dryrun.mjs` — **新**：无头干跑，量每回合购买/等级（§4.2）。
- `tools/ai/rl/layout-opening.mjs` — **保留但不启用**（PARKED）：R1 定式硬规则（曾接上跑通，玩家改主意后不再 import）。
- `tools/ai/rl/py/unit_score_round_exp.py` — **新**：§7 的回合条件对照实验（8 局、LOTO、变体 base/round/split/big/linear/linear76）。
- `tools/ai/rl/py/unit_score_v0.py` — 只加了 1018/1037 两个 seed 到 `SEED_FILES` / `SEED_ORDER`（默认数据变 8 局 388 个 buy）。
- `public/js/ui/aiLabDock.js` — `LayoutLabDock`（共用 `DockFrame`、正常指针、默认在测试 dock 右侧、小按钮可拖、右键/「↺ 复位」复位、
  战斗中「⏭ 跳过战斗」）；`public/js/screens/game.js` 渲染它；`public/js/screens/lobby.js` 的 `asTest` 初值读 `?lab=1`。
  §8 的队列模式给 `LayoutPanel` 加了队列行（seed/回合/legacy 当时漏 / 人类当时漏）、队列文案与「接受 → 下一个最漏局面」。
- `tools/ai/rl/layout-worst-queue.mjs` — 生成 §8 的队列文件（读 human-vs-legacy 的 result-8x12.json → 排序 → JSON）。
- `tools/ai/rl/layout-worst-queue.json` — **队列文件（进仓库）**：`sp-layout-worst-queue/1`，20 条，schema/排序见文件头与 §8。
- `tools/ai/rl/layout-lab-queue-match.mjs` — **新** match host：§8 的「最漏局面队列」模式（从录制重放到摆阵前 → 人类原盘预置 →
  可改 → Ready → 结果 → 接受=下一个 / 重摆=同一状态）。
- `tools/ai/rl/layout-lab-queue.selftest.mjs` — §8 的验证（无头 ws + simClient）。
- 复跑：`node tools/ai/rl/layout-lab.selftest.mjs --seed 1011`（out `tools/ai/rl/out/layout-lab-selftest/` 每次重建）；
  `node tools/ai/rl/layout-lab-dryrun.mjs --seed 1001 --rounds 5`；实验 `python tools/ai/rl/py/unit_score_round_exp.py`
  （产物 `out/unit-score-round/`）。

- `tools/ai/rl/ai-worst-queue.mjs` — **新**：AI（新策略）对局跑种子目录 → 逐回合 leaks/… → 按 AI leaks 排序 → `layout-worst-queue-ai.json`（§9）。
- `tools/ai/rl/layout-worst-queue-ai.json` — **新（进仓库）**：AI 最漏局面队列，`sp-layout-worst-queue-ai/1`、`source:'ai'`、20 条（§9）。
- `tools/ai/rl/lab/ai-arm.mjs` — **新**：AI 臂的共享设置（`createUnitScoreBot` chess / band_bonus / base legacy、`aiModeOf`、`snapBoard/boardKeys`），生成器与 AI 队列 host 共用。
- `tools/ai/rl/layout-lab-ai-queue-match.mjs` — **新**：『AI 最漏局面队列』match host：重放 AI 对局到该回合 AI 摆好未 Ready（§9.4）。
- `tools/ai/rl/layout-lab-ai-queue.selftest.mjs` — **新**：§9 的验证（无头 ws + simClient；47.7 s；ALL OK）。

## 7. 「回合条件怎么学」对照实验（`py/unit_score_round_exp.py`，结果 `out/unit-score-round/round-exp.json`）

### 7.1 数据与「上下文里到底有没有 round」

- 8 局莱塔尼亚线录制（1080 / 1012 / 1035 / 1011 / 1025 / 1036 / **1018 / 1037**；后两局是这次加进 `unit_score_v0.SEED_FILES`
  的）：**388 个 g.buy 买点、1946 条候选**（`--arm all` 时的 buy 数；前一版 6 局是 288 个 → 领队说的 288 是 6 局数）。
  按回合：R1 16、R2 20、R3 18、R4 24、R5–8 100、R9+ 210。**R1 的 16 个 = 8 局 × 2 次买，全是干员；前 4 回合人类 0 道具。**
- obs 的全局向量（`obs.mjs GLOBALS`，48 维）**确实有回合**：`[0] round`（/15 归一）、`[1] lastRound`、`[8] funds`、
  `[11] shopLevel`、`[16] shopFrozen`、`[39..42] roundRefreshes / roundBuys / roundSells / roundSpent` 等；
  `us.context_features` 的 54 维 ctx = globals 48 + 6 个派生量（已激活盟约数、拥有单位数、不同 base、候选数、资金/10…）。
- **但线上部署的 unit-score 是「只吃 76 维候选特征」的 linear ranker，没有上下文**：
  `out/unit-score-integration/model.json` → `model: linear`、`feature_names` 76 个（is_chess, is_item, tier, price, …,
  owned_base, owned_id, funds_after …）、`trained_on {seeds: [6 局], decisions: 288}`、`oof_top1_loto 0.726`。
  它**看不到 round** —— 这才是 R1 买道具、只买到 1 个干员的根因；不是「模型学不会回合」，是它从来没见过回合。

### 7.2 对照实验（`py/unit_score_round_exp.py`，8 折按 seed 留一 LOTO，388 个买点；recipe 同 notes：200 epoch、
batch 16、lr 3e-3、wd 0.05、dropout 0.2、3 个初始化种子取均值；标准化只用训练折）

| 变体 | 输入 | 候选特征 | 整体 top-1（388） | Wilson 95% | R1 top-1（16） | R1 选中 chess | R1 选中 item | **R1 两次都是 chess 的局** | R1 第一买是 chess | R1 平均 chess 数 /2 |
|---|---|---|---|---|---|---|---|---|---|---|
| **linear76（部署口径）** | linear | 76 候选 only，**无 ctx** | 0.760 | [0.715, 0.800] | 8/16 = .500 | **10/16 = .625** | **6/16 = .375** | **3/8** | 7/8 | 1.25 |
| (a) base：MLP 64 | MLP | 76 候选 ‖ **ctx 54**（含 round） | 0.768 | [0.724, 0.807] | 16/16 | 16/16 | 0/16 | **8/8** | 8/8 | 2.00 |
| (b) round：MLP 64 | MLP | 76+10 交互 ‖ 54+13 round 特征 | 0.755 | [0.710, 0.795] | 14/16 | 16/16 | 0/16 | 8/8 | 8/8 | 2.00 |
| (c) split：前 4 回合单独模型 | 2×MLP 64 | 早（R1–4，78 条）一个、晚（R5+，310 条）一个，base 输入 | 0.745 | [0.699, 0.786] | 13/16 | 16/16 | 0/16 | 8/8 | 8/8 | 2.00 |
| (d) big：MLP 128×128 | MLP | (a) 的输入 | 0.781 | [0.737, 0.819] | 15/16 | 16/16 | 0/16 | 8/8 | 8/8 | 2.00 |
| (e) linear + 回合交互 | linear | 76+**10 候选×回合交互**（ctx 对 linear 无效，等于没用） | 0.765 | [0.721, 0.805] | 13/16 | 16/16 | 0/16 | **8/8** | 8/8 | 2.00 |

（R1 的「选中 kind」指 top-1 的候选是干员还是道具；「两次都是 chess」= 该局 R1 两个记录的买点 top-1 都是干员 —— 对两个记录的 R1 状态做离线 rollout。）

各变体按回合的 top-1 与 R1–R4 的道具误选数（「chess率/item picks」）：

| 变体 | R1 acc | R2 acc | R3 acc | R4 acc | R5–8 | R9+ | R2 chess率/道具 | R3 chess率/道具 | R4 chess率/道具 |
|---|---|---|---|---|---|---|---|---|---|
| linear76 | .500 | .750 | .500 | .875 | .680 | .829 | .60 / 8 | .56 / 8 | .75 / 6 |
| base | 1.000 | .550 | .833 | .875 | .640 | .814 | .65 / 7 | .83 / 3 | .75 / 6 |
| round | .875 | .750 | .944 | .833 | .590 | .800 | .55 / 9 | .89 / 2 | .83 / 4 |
| split | .812 | .750 | .778 | .708 | .590 | .814 | .65 / 7 | .78 / 4 | .79 / 5 |
| big | .938 | .700 | .889 | .833 | .650 | .824 | .75 / 5 | .89 / 2 | .75 / 6 |
| linear | .812 | .700 | .556 | .875 | .670 | .819 | .60 / 8 | .94 / 1 | .83 / 4 |

（R1 人类选的全是 chess：R1 的「选中 chess」即该读法下的正确 kind。）

**怎么读这些数**

1. **先用对指标再下结论**：整体 top-1 六个变体都在 0.745–0.781，配对自助法（3000 次）对 linear76 的差都是 95% CI 跨 0
   （base +0.8pp [−3.4, +4.9]；big +2.1pp [−1.8, +6.2]；round −0.5pp；split −1.5pp；linear +0.5pp）→ **整体准确率分不出高下**。
   分回合看才看得见问题：**部署的 linear76 在 R1 只有 8/16，6/16 次 top-1 选的是道具**（每局 R1 两次买，平均只拿到 1.25 个干员，
   只有 3/8 局两个都选干员）—— 和 layout-lab 里观察到的「R1 只买 1 个干员 + 1 个道具」一致。它 R2/R3 的道具误选各 8 个，
   R2–R4 都不如带回合信息的模型。
2. **round 给到模型就能学到「R1 不买道具」**：ctx-MLP（base）没加任何新特征（ctx 的 globals 里本就有 round/funds/shopLevel），
   R1 **16/16 都是干员、8/8 局两次都选干员**，R1 top-1 16/16；整体 0.768 与 linear76 无显著差。单加 10 列「候选×回合交互」的
   **linear**（e）同样把 R1 变成 16/16 干员、8/8 两买干员、0 道具，整体 0.765 也没掉 —— **这是最便宜的修法**（保留 linear，
   加交互列；它连 ctx 都没吃，靠的全是这 10 列）。更大的 MLP（d）点估计最高（0.781）但不显著、R1 15/16（kind 16/16 干员）。
3. **「round==1 × is_item 一列就够」不成立**：linear 的单列/小组消融（`lin_early_item`、`lin_r1_item`、`lin_item_r2/r3/r4/late/rnorm`、
   `lin_r1_four`=is_item×r1+completes_merge×r1+owned_base×r1+price×r1、`lin_r1to4_item`=is_item×r1..r4）**8 个消融的 OOF 与 linear76
   逐条完全相同**（0.760 左右、R1 10/16 干员、3/8 两买干员）→ 起作用的是那 10 列**成块**（更像优化/正则的效应，不是干净的单开关）；
   所以别只加一列 `is_item×r1` 就以为修好了。（消融见 `out/unit-score-round-ablate*.log`、JSON 的 `lin_*` 变体；脚本 `LIN_ABL`。）
4. **前 4 回合单独模型（c）不划算**：早段总共只有 78 条（每折训练 ~68 条），整体 0.745（最低），R1 top-1 13/16（但仍 16/16 选干员、
   8/8 两买干员）。共享模型 + 回合感知输入已经够；没有证据支持为早段单独一套权重（「早/晚两头共享编码器」没跑，按 c 的结果预期与
   round 变体同量级）。
5. **只学到 R1 的边界，没学到整个早期节奏**：所有带回合的变体在 **R2–R4 仍会选道具**（base：R2 7/20、R3 3/18、R4 6/24 次选道具；
   人类前 4 回合 0 次买道具）。R2/R3/R4 的「买几个、买谁」也各有高下（e.g. round 的 R3 0.944 最好、R2 0.750；base 的 R2 只有 0.550）。
   而且**这个打分器只重排 legacy buyLoop 的商店槽位**：升级（levelUp）、刷新（refresh）、冻结（freeze）、何时停手仍是 legacy 的
   `boardReady` 等规则说了算（R2/R3 没升到 L2 是 `allChess().length >= deployCap(8)` 判不够 8 个，不是买错人）。
   要真正学「R1 不买道具 → R2 买 3 个 → R3 到 L2 → R4 6–8 人」这一串节奏，需要把**动作空间**扩到 legacy 的决策点
   （买哪个槽 / 升级 / 刷新 / 冻结 / 结束购买），用人类 trace 的同类 intent 做标签；或直接上 RL 头。
6. **需要多少数据**：8 局 388 个买点 / 1946 行候选里，**R1 只有 16 个标签、前 4 回合只有 78 个**；整体 top-1 的折间跨度 0.69–0.89，
   所以 <3pp 的整体差不值得解读。结论：学会「R1 不买道具」**不需要更多数据**（16 个 R1 标签 + 回合输入就学到了，6 局旧集里本来也有
   12 个 R1 标签）；要学会 R2–R4 的具体节奏/升级时机，按每回合 2–3 个买点算，至少再来几十局的早期数据（把前 4 回合的标签做到
   ~300–500 条，≈ 30–50 局）或合成早期 rollout；同时要记录/预测升级/刷新/冻结这些非 buy 动作（现有 8 局里这些 intent 没被抽成标签）。

### 7.3 下一步建议

1. **马上做（止损已做，修根因）**：重训并部署带回合的 ranker —— 二选一：(i) 用现有 ctx-MLP（base，R1 16/16）；或 (ii) 保留 linear，
   把 10 列候选×回合交互加进 `unit_score_export.py` 与 JS 的 `unit-score-v0.mjs`（要保持 feature-parity 自检）。用 8 局重训后跑
   `layout-lab-dryrun`（R1 买几人、R1–R4 level）看实机是否复现「R1 不买道具」。默认 `--arm chess` 继续保留（纯止损，不是定式）。
2. 中期：把 action 扩到 legacy 的「买 / 升级 / 刷新 / 冻结 / 停」并用人类 trace 训（现有 43 个 g.* intent 只抽了 buy/reward）；
   再采 30–50 局补早期标签。
3. 别做的：硬规则 R1 定式（已撤）、只加 `is_item×r1` 一列、为前 4 回合单独训一个模型（数据不够、没收益）。

## 8. 人类录制队列（`--queue tools/ai/rl/layout-worst-queue.json`；保留，已被 §9 的 **AI 新策略最漏局面队列** 取代为主用法）

> 口径再更正（见 §9）：玩家指出「人类漏怪排序也无意义」——他漏得多的局会主动回档，录像里的人类漏怪有偏。§8 的人类录制队列代码/文件仍保留可用，但默认/新的用法是 §9 的 `--ai-queue`。

玩家要求「你直接选出来漏怪最多的那些局面，让他来亲手改」。数据用现成的 `out/human-vs-legacy-layout/result-8x12.json`
（8 局 × R2–R13 = 96 个状态：每个状态是录制的整局重放到「人类按 Ready 之前」，`human.board` 是人类当时自己的最终棋盘，
`humanFight.leaks` 是**人类自己的盘**当时的漏怪数，`legacyFight.leaks` 是同一状态上 legacy 臂摆位的漏怪数）。

**口径更正**：第一版队列按 `legacyFight.leaks` 排（前几名是 1035 R13 legacy 15 / 人类 0、1035 R10 legacy 8 / 人类 4…），
玩家指出这没意义——那些「legacy 漏得最多」的局面里 **人类自己的原盘本来就 0 漏**（是 legacy 自己摆漏的，不是他要改的盘）。
现在改为：**只收录 `humanFight.leaks > 0` 的状态（人类自己的盘当时也漏了），按 `humanFight.leaks` 降序**；`legacyFight.leaks`
只作显示/次要信息，不参与排序。

### 8.1 队列怎么排的（`layout-worst-queue.mjs` → `layout-worst-queue.json`）

- **筛选**：`humanFight.leaks > 0`（96 个状态里 7 个；其余 89 个人类 0 漏，不收录——哪怕 legacy 在那些状态漏到 15）。
- **排序**：**`humanFight.leaks` 降序** → 同分按 `seed` 升序 → `round` 升序（稳定；`legacyFight.leaks` 不作排序键）。
- **默认取全部 7 条**；`--top N` 截断到前 N（`--from` / `--out` 可改）。
- 每条：`{ id: 'qNN', rank, seed, round, attempt, source, leaks: { human, legacy }, why: '人类当时漏了 N 个（legacy 当时漏 M 个）',
  benchmark: { version, human:{board,deploy,cap,level,funds}, humanFight:{leaks,killed,total,perfect,layerGainSum,damageDealt,coins},
  legacyFight:{...}, legacyDeploy, compare } }`。文件头：`schema: 'sp-layout-worst-queue/1'`、`ranking`、`onlyHumanLeaks:true`、
  `source`（states / usable / skipped / humanLeaking）、`totalStates:96`、`humanLeakingStates:7`、`selected`。
- 新队列（**人类漏 / legacy 漏**）：**q01 1011 R8 5 / 1**；**q02 1035 R12 5 / 6**；q03 1035 R10 4 / 8；q04 1012 R8 2 / 1；
  q05 1018 R13 2 / 6；q06 1035 R8 1 / 1；q07 1037 R4 1 / 0。（`leaks.human` 是主键；同分 5 的 1011 R8 在 1035 R12 前、2 分的
  1012 R8 在 1018 R13 前、1 分的 1035 R8 在 1037 R4 前，按 seed 升序。）
- 重新生成：`node tools/ai/rl/layout-worst-queue.mjs`（只读 benchmark、只写队列 JSON，不触碰录制/引擎）。

### 8.2 怎么启动 / 玩家流程

```powershell
node tools/ai/rl/layout-worst-queue.mjs            # 可选：重建队列（已提交 layout-worst-queue.json，7 条）
node tools/ai/rl/layout-lab.mjs --queue tools/ai/rl/layout-worst-queue.json      # http://127.0.0.1:3000/?lab=1
node tools/ai/rl/layout-lab.mjs --queue tools/ai/rl/layout-worst-queue.json --host ::   # 远程/朋友：同源 fetch 的 /__lab/*、/?lab=1
```

`--queue <file>` 只切换 match host 模块（`layout-lab-queue-match.mjs`，由 `SP_LAB_QUEUE` 把队列路径传给 host 子进程）；
`--host` / `--port` / `--out` / `SP_TEST_MODE=1` / `/?lab=1`（大厅预勾「测试房间」）都和普通模式一样。队列模式下 `--seeds`/`--arm` 不参与
（每题的 seed/回合来自队列）。启动器打印队列总数（7），前几条按「人类当时漏了 N 个（legacy 当时漏 M 个）」列出。

玩家：打开 `http://127.0.0.1:<port>/?lab=1` → 创建房间（同盟 → 终极，测试房间已预勾）→ 开始 → **直接就是第 1 题**：
游戏界面已经是那一局那个回合、人类当时的商店/手牌/资金和**人类当时的最终棋盘（预置在棋盘上，可以直接改）**。
游戏页的「布局」dock（`AiLabDock` → `LayoutLabDock`，`m.public.lab/aiLab` 标记照旧）显示：
**`为什么是这题：q01 · 排名 1/7 · 人类当时漏了 5 个（legacy 当时漏 1）· seed 1011 · R8 · source …`**（人类漏的个数加粗在前，
legacy 只是括号里的参照），以及
「最漏局面 1/7 · seed 1011 · 第 8 回合：人类当时买好的局面，棋盘已按人类原盘预置（8 个棋子）→ 直接在棋盘上改，改完点游戏里的「准备」」。
然后：改盘（游戏本身的行棋/装备/购买操作；此刻是人类当时的商店状态，可买/卖/刷新）→ Ready → 战斗（浏览器 sim，可看；或中点 dock 的
「⏭ 跳过战斗」→ 服务端用同一份 BattleSpec 算完即时结算，§2.2）→ dock 显示 `leaks / killed / layerGains / damageDealt` →
「**接受 → 下一个最漏局面**」（记 accepted=true，然后自动打开队列下一条：重新重放 + resync 到浏览器）或
「**重新摆放（同一状态）**」（记 accepted=false，把这**同一条**重放回摆阵前，棋盘回到人类原盘再改）。最后一条接受后
`ended=true` / `queue.exhausted=true`，dock 显示「最漏局面队列已跑完（7/7）」；要在游戏界面再开一局才会重新从第 1 题开始。

### 8.3 实现（`layout-lab-queue-match.mjs`，tools 侧；未改 server）

- `SP_LAB_QUEUE` 读队列；`start()` → `_openEntry(0)`。`_openEntry(i)`：
  1. `readRecord(seed)`：同 `human-vs-legacy-layout.mjs` —— 取该 seed 录制里可用的 attempt（`out/browser-recorder/seed-<seed>/attempts/attempt-*.jsonl`
     的 accepted 且非 discarded 的 intent，step 连续），`prefix` = 回合 < R 的全部 intent + 回合 R 里 step < 该回合 `g.ready` 的 intent。
  2. 用 `PacedScheduler`（虚拟时钟，`start` = 录制的 `manifest.startedAt`）+ 真正的 `server/match/Match.js` 新建影子实例：
     `clientCombat:false`、`verify:'off'`、`journal:false`、`test:true`、静默 send/broadcast；opts 从**录制的 manifest** 取
     `roomCode/mode/difficulty/modeId/matchNo/seed`，座位用录制里的 loadout/ops/skins，但 `playerId` = 本房间的浏览器座位（`this._pid`），
     `hostId` = `this._pid`（测试 dock 的 `g.test` 仍要房主）；`data/log/offers/...` 用 host 给的。不跑 bot 经济、不自动作答
     （`_openEntry` 不再 hook enterPrep/enterSpDraft）：历史全靠录制 intent（含 `g.infoReady/g.band/g.diyBring/g.buy/g.refresh/g.freeze/
     g.levelUp/g.sell/g.move/g.equip/g.choice/g.reward/g.ready`；跳过 `g.unitStats` 等）按 `inner._handle(ps, row.msg)` 逐条喂入，
     时间用 `sched.runNext()` 推进到 intents 的 `(round, phase)`，方式与 human-vs-legacy 的 `replayPrefix` 相同。
  3. 到 `(round=R, PREP)` 且 `ps.ready===false`：`snapshotState` 取 digest；**棋盘与队列里的 `benchmark.human.board` 逐棋子核对**
     （`uid|kind|id@row,col:dir:items` 排序后比较；不一致 → `BOARD_MISMATCH`，不接管）。把 digest/视图存 `handoverDigests[entry.id]`。
  4. live 化：`_battleSeq += 1000×epoch`（避免复用已打过的 battleId）→ `SessionRuntime.liveify({inner, scheduler, old:{clientCombat:true,
     verifyMode:'off', botSliceMs, headlessSliceMs}})`（恢复真实计时器 / deadline 平移 / send/broadcast 接回 host）→ 换掉旧 inner
     （dispose 旧的 + 旧 sched）→ `_runtime.resync(inner)` 给浏览器重发 m.public + m.private（= 画面变成该题摆阵前、人类原盘）。
     返回 `{ok, round, digestOk, ms, entry, position, total}`。
- `handle(playerId,msg)`：g.* 直接 `inner.handle`；在 `(round===entry.round, PREP)` 且 `awaiting` 时收到 `g.ready{ready:true}` → 先
  `snapBoard(ps)` 记 `layout` → 建 attempt（`sampleId: <seed>:R<round>`，`arm:'queue'`，带 `queue: {file,schema,id,rank,index,position,total,
  seed,round,leaks,why,source}`）→ `ready` 行；`g.ready{ready:false}` → discard。`settle` 钩子抓 `lastResults` → `result` 行（同 `lab/result.mjs`：
  `damageDealt` 取整）→ `lastResult`。此后引擎照常进下一回合 PREP（本模式不再把它当新题：`awaiting=false`、不再建 attempt；
  只有「接受」会打开队列下一条）。
- `labAccept()`：`_decide('accept','button')` → `_openEntry(i+1)`（成功 `advanced:true, next:{index,id,round}`）；没有下一条 →
  `exhausted:true, ended:true`，JSONL 记 `queue-end`。`labRearrange()`：`_decide('rearrange','button')` → `_openEntry(同一条, {rearrange:true})`
  → digest 必须等于存的 handover digest（不等 → `STATE_MISMATCH`，旧实例保留）→ 换新 + resync（实测 `digestOk:true, ms≈0.6–1.2 s`）。
  `labSkip()` = `skipNormalBattle(inner, pid)`（同 §2.2）。`labInfo()` 原有字段照旧（`seed/round/phase/awaiting/ended/pending/lastResult/
  attempts/test/skip/outFile…`，`ended` 只表示队列跑完，另有 `matchEnded`），新增 `mode:'queue'`、`queue:{id,rank,index,position,total,
  seed,round,leaks:{human,legacy},why,source,exhausted,boardPreset}`。
- 测试模式：内层 `test:true` → `m.public.test===true`（内置「测试」dock 可用，`g.test` 走 hostId=本座位）；`journal:false`（同 §2.1）。
  `m.public.lab===true` + `aiLab:{mode:'layout',actions:['accept','rearrange','skip']}` 由 publicView 补丁加上（同普通布局 lab）。
- 复用：`lab/clock.mjs` PacedScheduler、`lab/digest.mjs` snapshotState/canonicalView、`lab/session.mjs` SessionRuntime+installFacade、
  `lab/battle.mjs` skipNormalBattle、`lab/result.mjs` summarizeResult、`lab/control.mjs` publicAiLab；launcher 的 `/__lab/*` 与 `/__ai/*` 路由原样。

### 8.4 验证（`node tools/ai/rl/layout-lab-queue.selftest.mjs`，13.4 s；新队列前 3 条 q01 1011 R8 / q02 1035 R12 / q03 1035 R10）

输出要点（本次跑的实际数字）：
```
[1] queue tools\ai\rl\layout-worst-queue.json: 7 entries (human-leaks ranking); first q01 seed 1011 R8 human leaks 5 (legacy 1)
[2] awaiting=true round=8 board=8 pieces (== benchmark human board) funds=0 level=3 test=true queue leaks human=5 (legacy=1)
[3] result: leaks=5 killed=24/29 layerGains=6 damage=508979  (benchmark humanFight: leaks=5 killed=24/29 layerGains=6 damage=508979)
[4] accept → entry 2 handover: seed=1035 R12 board=9 pieces (== benchmark human board) leaks human=5 (legacy=6)
[5] moved uid 43 chess_char_5_20_a → (12,5) UP; result attempt #2: leaks=7 killed=32/39 layerGains=43 damage=2745459
    rearrange ok: digestOk=true ms=1182 round=12; awaiting=true attempts=2 board restored (9 pieces)
[6] entry 3 handover: q03 seed=1035 R10 board=9 pieces leaks human=4 (legacy=8); result #2 leaks=7 damage=2745459
[7] lab-queue-*.jsonl: queue-open=1 handover=4 ready=3 result=3 decision=3 attempt=3 rearrange=1 next=2
    attempts: #1 q01 R8 accepted=true leaks=5 | #2 q02 R12 accepted=false leaks=7 | #3 q02 R12 accepted=true leaks=7
ALL OK — queue lab: entry 1 handover(replayed human board) → Ready → result == humanFight → accept → entry 2 handover → move → Ready → result → rearrange(digestOk) → move → Ready → result → accept → entry 3 handover (7 queued; 3 exercised)
```
断言的内容：(1) 队列文件本身：全部条目 `leaks.human > 0`；按 `human.leaks` 降序、同分 seed/round 升序；第一条 `q01` = 1011 R8
（human 5 / legacy 1）。(2) 第一条 q01 以摆阵前 handover 出现：`labInfo.mode==='queue'`、`awaiting`、`round===8`、`seed===1011`、
`queue.leaks {human:5,legacy:1}`、`queue.position===1/7`、`test.on===true`、`skip.available===0`；浏览器 `m.private.board` 与队列
`benchmark.human.board` **逐棋子相等**（8 子，人类原盘已预置）；`m.public` 帧 `round===8 && phase==='PREP'` 且 `test===true && lab===true &&
aiLab.mode==='layout'`。(3) 不改盘直接 Ready → 结果五个数与 benchmark 的 `humanFight` **完全相同**（leaks 5、killed 24、total 29、
layerGainSum 6、damageDealt 508979）——证明重放状态就是人类当时的状态（且该盘确实漏 5，这就是为什么它排第一）。(4) 接受 → 第二条
q02（1035 R12，human 5 / legacy 6，board 9 子）handover，`m.private.board` 等于它的 benchmark 人类盘。(5) 第二条：`g.move`（uid 43 →
(12,5) UP）被接受、棋盘变了 → Ready → 结果（leaks 7、killed 32/39、layerGains 43、damage 2745459）→ `POST /__lab/rearrange` →
`{ok:true, digestOk:true, ms:1182, round:12, entry:'q02'}`、`awaiting`、pending 清空、新的 m.public/m.private 到达、棋盘回到人类原盘、
attempts 仍 2。(6) 再动 → Ready → 结果 → 接受 → 第三条 q03（1035 R10，human 4 / legacy 8，board 9 子）handover 且棋盘等于其 benchmark
人类盘。(7) JSONL 行数与内容：attempt#1 accepted=true（q01）、#2 accepted=false（q02，被重摆）、#3 accepted=true（q02）；`attempt.queue`
带 id/leaks/source；attempt#1 的 layout 就是交付时的人类盘（8 子），attempt#2 的 layout 含移动后的 uid 43；`rearrange` 行 ok+digestOk；
`next` 行 2 条都 ok。
另（上一版队列时用 2 条小队列探过**队列跑完**的路径，代码此后只改了队列内容/文案未改逻辑）：最后一条接受后 `{advanced:false,
exhausted:true}`、`live.ended=true`、`queue.exhausted=true`、`position n/n`、`awaiting=false`。
回归：原 `node tools/ai/rl/layout-lab.selftest.mjs --seed 1011` 仍 `ALL OK`（26 s，bot 经济 + 改盘 + rearrange + skip + 接受→R2 → R3）；
`node tools/i18n.mjs check --all --strict` 0 missing；`unit-score-v0.mjs --selftest` 288/288、argmax 0 mismatch；`aiLabDock.js` / `layout-worst-queue.mjs` / `layout-lab-queue-match.mjs` `node --check` 通过。

### 8.5 限制

- 队列只重放**录制的整局**（8 个 seed 的 96 个状态）；按「人类自己的盘当时漏了」筛出 **7** 条（默认全部；`--top N` 截断）。从摆阵前开始，
  玩家改盘/买/卖后打出的结果不会再影响该局后续（本模式不继续那一局）——「接受」打开的是队列里的**下一条**，不是原局的下一回合。
  需要更多题请换 result 文件/重生成队列（更大的 benchmark 里跑 legacy vs human 的对比脚本）。
- 每条都从录制**重新重放**（虚拟时钟；重摆一次 ~0.6–1.2 s，第一次进题 ~几秒），不是缓存快照。录制目录
  `out/browser-recorder/seed-<seed>` 必须在（`--queue` 启动时会检查，缺了报错）；`out/` 不进仓库，所以换机器需先有录制。
- 只有「普通回合」「Boss 关」等只要 `g.ready` 后引擎自己会打的都能玩；「跳过战斗」仍只支持 `kind==='normal'`（boss/hidden 场不显示该按钮）。
- 本模式不跑购买臂/模型，也不自动作答任何阶段（录制 intents 已答完历史）；摆阵前用测试 dock 改状态后「重新摆放」会 `STATE_MISMATCH`（同 §5）。
- 没做真浏览器自动化：dock 的队列文案只做了 `node --check` 与 i18n 检查（`aiLabDock.js` 无新增 t() 文案；「为什么是这题」以人类漏的个数加粗在前，
  legacy 漏放括号里）；队列握手/改盘/重摆/下一题均由 ws + simClient 的无头 selftest 覆盖。`--host ::` 远程由 launcher 原样支持
  （同源 `fetch('/__lab/status')`、`POST /__lab/*`；URL 打印成 `http://[::]:<port>/?lab=1`）。

### 8.6 复跑

```powershell
node tools/ai/rl/layout-worst-queue.mjs                       # → tools/ai/rl/layout-worst-queue.json（7 条：human leaks 降序）
node tools/ai/rl/layout-lab-queue.selftest.mjs                # → out/layout-lab-queue-selftest/（每次重建；13.4 s；ALL OK）
node tools/ai/rl/layout-lab.selftest.mjs --seed 1011          # 原模式回归（26 s；ALL OK）
node tools/ai/rl/layout-lab.mjs --queue tools/ai/rl/layout-worst-queue.json --host 127.0.0.1 --port 3000
```

## 9. 「AI（新策略）最漏局面队列」模式（`--ai-queue`，默认/新用法）：让玩家改 **AI 自己漏得最多** 的回合

> **2026 更新（先看 §10）**：§9.1–§9.7 记录的是**首版**队列（`--arm chess`，focus 还是 legacy `selfPlan` 的启发式 → 萨尔贡/乌萨斯等，**不是莱塔尼亚**）。玩家试玩后指出这份状态没有意义 → 现在的默认是 **§10 的莱塔尼亚线**（`--focus lethaniaShip`，`layout-worst-queue-ai.json` 已重生成：a01 = seed 1030 R12、38 漏）；§9 的旧队列另存为 `layout-worst-queue-ai-nonlethania.json`（`--focus auto` 可重建）。§9 的代码说明（`_openEntry`、cs/opts、固定虚拟时钟、`setDeadline(0)`、`labAccept/labRearrange` …）仍然有效，只是数值/队列内容以 §10 为准。

玩家最终口径：「为什么不用**新的策略**下，**AI 漏得最多的几局**让我来尝试会漏多少呢？」——人类漏怪有偏（漏多了就主动回档），
legacy/人类录制队列都不再是主用法。§9 用 **AI 自对弈** 的逐回合结果选局面：AI = 本实验室默认的新策略臂。

### 9.1 策略臂 / 数据 / 跑了多少局

- **策略臂**：`--arm chess` 的 unit-score 购买臂 = `bot-unit-score.mjs createUnitScoreBot({ rerank:'chess', band:'band_bonus',
  base:'legacy' })`（与 `run-unit-score-ab.mjs` 的 `chess` 臂完全同一构造）：模型只在**可负担的 chess 槽位**里重排 legacy 购买
  循环（不买道具）；其余（takeOffers / levelUp / refresh / freeze / sell / spendDown / 布阵 / rehearsal / equip / 战斗）是 legacy bot；
  `botRehearsal` 不传 = 引擎默认。版本 `act3autochess@V3_1_1`、`coop1:ABYSS`、`modeId = officialModeId(config,'coop','ABYSS')`、
  复奏 `band_bonus`（`band_bonus` 由策略的 `pickBand` 强制；实测 20 局全部 band_bonus）。共享设置放在 **`lab/ai-arm.mjs`**
  （`AI_ARM_DEFAULT='chess'`、`buildAiOpponent(arm)`、`aiModeOf(data)`、`snapBoard/boardKeys`），生成器与队列 host 共用，避免漂移。
- **对局方式**（`ai-worst-queue.mjs`，同 `run-unit-score-ab.mjs` 的 `runOne`）：无头 `Match`，`VirtualScheduler`，单个 bot 座位
  `{seat:0, playerId:'ai_0', name:'AI-1', isBot:true}`，`botStrategy = buildAiOpponent(arm).strategy`，`send/broadcast` 空，
  `m.start()` 后循环 `m.sched.runNext()` 到结束。纯确定性。
- **版本坑（已修）**：`tools/versions/runtime.mjs` 在没给 `--version` 时用 `DEFAULT_VERSION = act2autochess` → 第一版生成器跑成了
  act2 数据（band 变 `band_bldsk`、结果全错）。`ai-worst-queue.mjs` 现在在 import runtime 之前把 `--version act3autochess@V3_1_1`
  补进 argv（显式给了 `--version` 就用给的）。
- **跑了**：`tools/ai/rl/seeds-catalog.json` 的 `order` 前 **20 个 seed**：1492,1466,1483,1196,1338,1030,1472,1381,1264,1100,1435,
  1401,1371,1399,1284,1303,1316,1326,1389,1420 → **20 局、226 个回合**（3 胜 17 负；0 errors；每局 1.5–10.6 s，总共 ~108 s）；
  有漏的回合 75 个，全 226 回合 leaks 合计 496。`--seeds N`（默认 20；`--seeds 0` 或 ≥70 = 全部 70）、`--seed-list a,b,c`、
  `--arm`、`--top`、`--per-seed` 可调。逐回合全量 dump：`out/ai-worst-queue/matches.json`（gitignore）。
- **逐回合抓取**：包 `m.settle`：`m.lastResults.get('ai_0')` → `leaks`（counted；`leaked.filter(l=>l.counted!==false).length`）、`killed`、
  `total`、`perfect`、`layerGains` 与 `layerGainSum`、`damageDealt`（取整，同 `lab/result.mjs`）、`coins`、`lpAfter`、`funds`、`level`、
  `owned`、`deploy`、`cap`、`bandId`；棋盘 = `ps.setReady(true)` **被调用前**那一刻的 `snapBoard(ps)`（bot 实际摆好、按 Ready 的盘——
  settle 时若已战败棋盘会被清空/funds 变化，不能用；`prepBoards` 按回合存 ready 时的 board/funds/level/owned/deploy/cap/lpBefore）。

### 9.2 队列怎么排的（`ai-worst-queue.mjs` → `layout-worst-queue-ai.json`，进仓库）

- 排序：**`aiLeaks`（AI 该回合漏怪数）降序 → seed 升序 → round 升序**；`--top 20`（默认），`--per-seed 2`（默认；每个 seed 最多 2 条，
  让队列覆盖多个 seed；0 = 不限）；`--per-seed 0 --top 100` 等可调。**当选 20 条覆盖 13 个 seed**（1100/1030/1326/1303/1264/1284/1420 各 2 条，1472/1196/1483/1338/1371/1435 各 1 条）。
- 文件 `tools/ai/rl/layout-worst-queue-ai.json`：`schema:'sp-layout-worst-queue-ai/1'`, `source:'ai'`, `version`, `arm:'chess'`,
  `policy`（人读：unit-score 购买臂 chess … + legacy 布阵/rehearsal）, `band:'band_bonus'`, `catalog`, `seedsRun:20`, `seeds:[...]`,
  `roundsTotal:226`, `ranking`, `top:20`, `perSeedCap:2`, `selected:20`, `matchDump`, `entries:[...]`；每条：
  `{ id:'aNN', rank, seed, round, source:'ai', arm:'chess', policy, aiLeaks, why:'AI（unit-score 臂 chess + legacy 布阵）这回合漏了 N 个',
  aiFight:{leaks,killed,total,perfect,layerGains,layerGainSum,damageDealt,coins}, ai:{lpAfter,funds,level,owned,deploy,cap,bandId,board:[...]} }`。
  生成/重建：`node tools/ai/rl/ai-worst-queue.mjs [--seeds 20] [--top 20] [--per-seed 2] [--arm chess] [--out ...]`（~108 s；会打印逐局与表格）。
- **AI 最漏 top 20**（seed / 回合 / AI leaks / killed-total / layerGains / damage / deploy / level / lpAfter）：

| rank | id | seed | round | AI leaks | killed/total | layerGains | damage | deploy | level | lpAfter |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | a01 | 1100 | 11 | **47** | 17/19 | 12 | 360816 | 8 | 5 | 1 |
| 2 | a02 | 1030 | 12 | **28** | 27/55 | 0 | 1386838 | 8 | 5 | 0 |
| 3 | a03 | 1100 | 12 | **26** | 9/35 | 32 | 752683 | 8 | 5 | 0 |
| 4 | a04 | 1326 | 13 | **26** | 8/34 | 30 | 1704802 | 8 | 5 | 0 |
| 5 | a05 | 1326 | 7 | **21** | 4/25 | 8 | 114454 | 8 | 4 | 5 |
| 6 | a06 | 1472 | 9 | **21** | 11/15 | 14 | 517430 | 8 | 4 | 0 |
| 7 | a07 | 1303 | 11 | **16** | 1/17 | 8 | 133419 | 8 | 5 | 0 |
| 8 | a08 | 1264 | 11 | **13** | 3/13 | 17 | 219677 | 8 | 5 | 0 |
| 9 | a09 | 1284 | 7 | **13** | 11/24 | 2 | 311460 | 8 | 4 | 0 |
| 10 | a10 | 1196 | 13 | **12** | 34/46 | 16 | 2749200 | 9 | 5 | 1 |
| 11 | a11 | 1420 | 8 | **11** | 9/20 | 2 | 143948 | 8 | 5 | 0 |
| 12 | a12 | 1483 | 7 | **11** | 13/24 | 0 | 331552 | 8 | 4 | 6 |
| 13 | a13 | 1284 | 5 | **10** | 8/18 | 2 | 147876 | 8 | 3 | 8 |
| 14 | a14 | 1030 | 11 | **9** | 23/28 | 24 | 1004217 | 8 | 5 | 1 |
| 15 | a15 | 1338 | 11 | **9** | 13/22 | 60 | 791581 | 9 | 5 | 0 |
| 16 | a16 | 1371 | 7 | **9** | 15/24 | 4 | 310208 | 8 | 4 | 5 |
| 17 | a17 | 1420 | 7 | **9** | 17/26 | 2 | 237876 | 8 | 4 | 5 |
| 18 | a18 | 1435 | 10 | **9** | 23/32 | 8 | 337935 | 8 | 5 | 0 |
| 19 | a19 | 1264 | 9 | **8** | 11/19 | 8 | 264226 | 8 | 5 | 4 |
| 20 | a20 | 1303 | 7 | **8** | 11/11 | 6 | 214269 | 8 | 4 | 10 |

- 读法：a01 = seed 1100 R11，AI 这一回合漏了 **47** 个（killed 17/19、layerGains 12、damage 360816、deploy 8、lp 还剩 11 → 不是
  终局「已灭」回合，是实打实的一回合崩盘）；a02 = 1030 R12 漏 28；a03 = 1100 R12 漏 26；a04 = 1326 R13 漏 26；a05 = 1326 R7 漏 21；
  a06 = 1472 R9 漏 21；a07 = 1303 R11 漏 16；a08 = 1264 R11 漏 13；a09 = 1284 R7 漏 13；a10 = 1196 R13 漏 12；…
  （头 20 里既有前期 R5–R9 的崩盘也有 R11–R13 的后段；有几条 ai.lpAfter = 0 是 AI 当回合被打到 0，handover 时它仍然活着、盘还在。）

### 9.3 怎么启动 / 玩家流程

```powershell
node tools/ai/rl/ai-worst-queue.mjs                # 可选：重建 AI 最漏队列（~108 s；已提交的 layout-worst-queue-ai.json 是现成的）
node tools/ai/rl/layout-lab.mjs --ai-queue         # = --queue tools/ai/rl/layout-worst-queue-ai.json → http://127.0.0.1:3000/?lab=1
node tools/ai/rl/layout-lab.mjs --ai-queue tools/ai/rl/layout-worst-queue-ai.json --host :: --port 3000   # 远程/朋友：同源 fetch
```

- `--ai-queue [file]`（别名 `--bot-queue`）：不给文件 = `layout-worst-queue-ai.json`。`--queue <file>` 仍可用：启动器读文件，
  `source==='ai'`/`schema==='sp-layout-worst-queue-ai/1'`/条目带 `aiLeaks` → **AI 队列 host**（`layout-lab-ai-queue-match.mjs`）；
  否则走人类录制队列 host（§8，`layout-lab-queue-match.mjs`，`--queue tools/ai/rl/layout-worst-queue.json` 仍 ALL OK）。
- 其余照旧：`SP_TEST_MODE=1`、`/?lab=1` 大厅预勾「测试房间」、`--host/--port/--out`、`/__lab/{status,accept,rearrange,skip,shutdown}`、`/__ai/*`。
- 玩家：打开 `http://127.0.0.1:<port>/?lab=1` → 创建房间（同盟→终极，测试房间已预勾）→ 开始 → **直接就是第 1 题 a01（seed 1100 R11）**：
  游戏界面是那一局那个回合、AI 当时买好并摆好的状态，**AI 自己的盘已预置在棋盘上**（9 个棋子，手牌/资金/等级同 AI 当时），可直接改。
  「布局」dock 显示：**`为什么是这题：a01 · 排名 1/20 · AI 当时漏了 47 个（策略臂 chess · unit-score 购买臂 chess… · seed 1100 · R11）`**，
  等待时提示「最漏局面 1/20 · seed 1100 · 第 11 回合：AI 当时买好并摆好的局面，棋盘已按 AI 原盘预置（9 个棋子）→ 直接在棋盘上改，改完点
  游戏里的「准备」」。然后：改盘 → Ready → 战斗（浏览器 sim；或「⏭ 跳过战斗」= 服务端同 spec 算完即时结算）→ dock 显示
  自己这盘的 `leaks / killed / layerGains / damageDealt`（对比「AI 当时漏了 N 个」）→「**接受 → 下一个最漏局面**」或
  「**重新摆放（同一状态）**」。**不改盘直接 Ready → 结果与 AI 记录完全一致**（= AI 原盘分数）。最后一条接受后
  `ended=true`/`queue.exhausted=true`，dock 显示「最漏局面队列已跑完（20/20）」；重开一局又从 a01 开始。`--host ::` 打印 `http://[::]:<port>/?lab=1`。

### 9.4 实现（`layout-lab-ai-queue-match.mjs`，tools 侧；未改 server；不依赖人类录制）

- 启动器把 `SP_LAB_QUEUE` 设为队列文件、`matchModule` 换成该模块（`--ai-queue` 或 `--queue` 自动识别）。外观与 §8 的队列 host 同构
  （`labInfo/labAccept/labRearrange/labSkip/handle/_decide/_afterSettle/_onEnd/_appendLine/start/dispose` + `installFacade`），
  `labInfo.mode='ai-queue'`、`arm`、`policy`、`band`、`queue:{id,rank,index,position,total,seed,round,source:'ai',arm,policy,aiLeaks,aiFight,exhausted,boardPreset}`；
  `publicView` 补丁照旧 `lab:true + aiLab:{mode:'layout',actions:[accept,rearrange,skip]}`；内层 `test:true`/`journal:false`。
- **`_openEntry(i, {rearrange})` = 重放 AI 对局到该回合的「AI 摆好、未 Ready」**（无录制、无人类 intent）：
  1. `buildAiOpponent(entry.arm||q.arm)`（`createUnitScoreBot`，`aiData()`=host 已安装的 act3 数据、`aiModeOf`）→ 新建 `InnerMatch`
     `{ ...this._opts, … }`：**先把大厅/host 传来的 opts 整份展开**（同 `layout-lab-match.mjs` 的 `_makeInner`），再覆盖 AI 重放自己的字段：
     `mode:'coop', difficulty, modeId, seed:entry.seed, matchNo:1, seats:[{seat:0, playerId:this._pid, name:'AI-1', isBot:true,
     connected:true}], spectators:[], hostId:this._pid, aiPicksLast:false, data, log, now:Date.now, scheduler, clientCombat:false, verify:'off',
     journal:false, test:true, botStrategy:strategy, botStrategySeats:{}, send/broadcast 空, onEnd 闭包`；**`botRehearsal` 不传**（默认，同
     A/B 臂）；座位 `playerId` 用本房间的浏览器座位（`this._pid`），所以 handover 后浏览器消息直接对上；harness 用
     `PacedScheduler({ start: 1000000, instantCombat:true })`（**固定虚拟起点**：digest 覆盖 `deadline`，重放要同值；1000000 只是
     非 0 常数——`PacedScheduler` 的 `Number(start)||Date.now()` 会把 0 当缺省）。
     **⚠ 曾经漏掉 `...this._opts` 的 bug（玩家真浏览器里 a01 Ready 后永远没结果、只有「跳过战斗」能出结果）**：手写 options 丢了大厅的
     `cs / vs / version / requireCs / rules / offers`；`this.cs = undefined` → `b.start` 的 `spec.cs` 为 null（`buildBattleSpec` 只在
     `isContentHash(cs)` 时写 cs）→ 浏览器 `public/js/battle/runner.js` 的 `ensureSim(spec.cs=null)` 去加载「原始内容」的 sim 而不是
     房间的 act3 内容集（`loadSim(null)` 失败/不匹配）→ `prepare` 放弃 → 永远不发 `b.result`；服务端 `diag.fields=1, phase=COMBAT`
     一直等（simClient 的 selftest 之所以没抓到：`SimClient` 直接用 `DataSource(act3)` 模拟、不按 spec.cs 选 sim，且 `withCs` 把
     `spec.cs`（null）原样回显、`requireCs` 也丢了不校验）。修：`...this._opts` 展开（cs/vs/version/requireCs/rules/offers 与普通 lab 完全
     一致；本版本房间 `cs=ad731026…`、`version='act3autochess@V3_1_1'`、`requireCs=true`、`vs=null`、`rules/offers` 0 个）；`labInfo.diag`
     加了 `cs/vs/version/requireCs/rules/offers` 与 `opts:{…}` 供断言；selftest 新增断言：`diag.cs === diag.opts.cs === room.state.content.cs`、
     `diag.version === diag.opts.version === 'act3autochess@V3_1_1'`、`diag.requireCs === diag.opts.requireCs === true`、
     `b.start.spec.cs === roomCs`、`b.start.spec.version === act3…`、浏览器发回的 `b.result.cs === roomCs`。展开后重放与生成器（裸
     `new Match`，无 cs）结果完全一致（selftest 的「不改盘结果 == AI 记录」仍逐数相等；offers 对官方版本内容为 0 个，rules 无）。
     ai-worst-queue 生成器不需要 cs（逐回合数值与 cs 无关），队列文件不加 cs。
  2. `inner.start()` 后循环 `sched.runNext()`：引擎**自己**把 bot 的整局跑起来（INFO/BAND：`strategy.pickBand`→band_bonus；每回合
     `scheduleBotPrep`：`strategy.prepBegin`→买/升级/刷新/冻结/卖/领奖→布阵→rehearsal job→`prepEnd`→`ops.ready(ps)`=`ps.setReady(true)`；
     接着服务端算战斗→settle）。**在目标回合 R**，把 `ps.setReady` 包住：`readyArmed && v===true && inner.round===R` 时**吞掉**并
     `readyCalls++`（`prepEnd` 最后一步就是 `ops.ready`，所以 bot 的整段 prep 全部完成——棋盘 = AI 自己的盘、手牌/资金/等级 = AI 当时的；
     只差 Ready）。循环到 `readyCalls>0`（引擎的 `ready()` 闭包随后还会调一次 setReady，同样被吞）；断言 `round===R, phase==='PREP',
     !ps.ready, ps.alive`。
  3. `readyArmed=false`（之后玩家的 `g.ready` 才会真正 setReady！第一版忘关这个开关 → Ready 返回 ok 但 `ps.ready` 仍 false、不打仗）；
     `ps.isBot=false`（座位交给玩家；之后引擎不再给这个座位排 bot prep）；**`inner.setDeadline(0)`**（bot-only 对局里 `loneHuman` 为
     false → `enterPrep` 给了 prep 限时 timer；交给玩家后清掉：否则到点会自动 `prepDeadline()` 结束玩家摆阵，而且虚拟 `deadline` 每次
     起点不同 → 重放 digest 的 `extra.deadline` 不一致；清 0 后两者都为 0。`labRearrange` 的 STATE_MISMATCH 第一版就是 `extra:deadline`）。
  4. `snapshotState` 取 digest/canonical view/extra（存 `handoverDigests/Views/Extras[entry.id]`）；`snapLabel(ps)` = 与普通 lab 相同形状的
     layout（`{board,deploy,cap,tiers,activeBonds,layers,funds,level,hand,temp}`，`board` 元素 `{key,uid,kind,id,golden,row,col,dir,items}`）；
     **核对 replay board 与 `entry.ai.board`**（`uid|kind|id@row,col:dir:items` 排序后全等；不等 → `BOARD_MISMATCH`，不接管）。
  5. live 化：`_battleSeq += 1000×epoch` → `SessionRuntime.liveify({inner, scheduler, old:{clientCombat:true, verifyMode:'off', botSliceMs,
     headlessSliceMs}})`（真实计时器、sendFn/broadcastFn 接回 host）→ `inner.clientCombat = true` → 换 `this._inner/_sched`、dispose 旧的
     → `this._runtime.resync(inner)` 重发 m.public+m.private（浏览器看到该题：AI 的盘已预置、可改）→ 写 `handover` 行（`queue`, `benchmark`,
     `boardPreset`, `replay:{arm,botStrategyId,band,readySwallowedAtRound}`）。返回 `{ok,round,digestOk,ms,entry,position,total}`。
- `handle`：`g.ready{ready:true}` 在 `(round===entry.round, PREP)` 且 `awaiting` 时先 `snapLabel` 记 `layout` → attempt（`sampleId:<seed>:R<round>`、
  `arm:'ai:'+arm`、`queue` 引用）；`g.ready{false}` → discard；其余 `g.*` 透传内层（买家买/卖/装备照常）。`settle` 钩子同 §8/§4（`summarizeResult`：
  `damageDealt` 取整）。`labAccept` → `_decide('accept')` → `_openEntry(i+1)`（成功 `advanced:true, next:{index,id,round,seed}`）；无下一条 →
  `exhausted:true, ended:true` + `queue-end` 行。`labRearrange` → `_openEntry(同一条,{rearrange:true})`，digest/视图必须等于存的（不等 →
  `STATE_MISMATCH`，detail 会列不同的 extra key，旧实例保留）→ resync（实测 digestOk=true，ms≈3.6–5.6 s）。`labSkip` = `skipNormalBattle`
  （同 §2.2；只支持 `kind==='normal'`，boss/hidden 场 `skip.available` 不为 1 → dock 不显示按钮，但可以等它打完/或「重新摆放」）。
- **JSONL**：`out/layout-lab/lab-ai-queue-<startedAt>.jsonl`：`queue-open / handover / ready / result / decision / attempt / skip / rearrange / next /
  queue-end`（+ `test-timers-on` 兜底）。`attempt`/`ready`/`result`/`decision`/`rearrange`/`skip` 行都带 `queue:{file,schema,id,rank,index,position,
  total,seed,round,source:'ai',arm,policy,aiLeaks,aiFight,why}`；`handover` 带 `digest/ms/boardPreset/benchmark/replay`。
- 测试模式与 dock：`test:true` → `m.public.test`；`journal:false`；dock（`public/js/ui/aiLabDock.js` 的 `LayoutPanel`）按 `queue.source==='ai'||aiLeaks`
  分支：「为什么是这题：… **AI 当时漏了 N 个**（策略臂 chess · policy · seed · R）」；等待提示「AI 当时买好并摆好的局面，棋盘已按 AI 原盘预置」；
  人类录制队列的文案（「人类当时漏了 N 个（legacy 当时漏 M）」）保留在另一分支。

### 9.5 验证（`node tools/ai/rl/layout-lab-ai-queue.selftest.mjs`，47.6 s，ALL OK）

> 修复 `cs` 之后新增的断言（本次实际输出）：`inner identity: cs=ad731026eef5… == opts.cs == room.content.cs; version=act3autochess@V3_1_1 == opts.version; requireCs=true; vs=null; rules=0 offers=0`、`b.start spec: cs=ad731026eef5… version=act3autochess@V3_1_1 vs=null; browser b.result cs=ad731026eef5…`（`diag.cs === diag.opts.cs === ROOM.content.cs`、`diag.version === V3_1_1 === diag.opts.version`、`diag.requireCs === opts.requireCs === true`、`b.start.spec.cs === roomCs`、`b.start.spec.version === act3…`、浏览器发回的 `b.result.cs === roomCs`）。展开 `...this._opts` 后重放结果仍与 AI 记录逐数相等（下方 [3]）。

实际输出（默认队列，前 3 条 + 2 条 mini 队列跑到跑完）：
```
[1] AI queue tools\ai\rl\layout-worst-queue-ai.json: 20 entries · arm chess · 20 AI games / 226 rounds; first a01 seed 1100 R11 AI leaks 47
[2] awaiting=true round=11 board=9 pieces (== AI board) funds=0 level=5 lp=11 band=band_bonus test=true queue.aiLeaks=47 arm=chess
[3] result: leaks=47 killed=17/19 layerGains=12 damage=360816  (AI record: leaks=47 killed=17/19 layerGains=12 damage=360816)
[4] accept → entry 2 handover: seed=1030 R12 board=8 pieces (== AI board) funds=0 level=5 queue.aiLeaks=28
[5] moved uid 51 chess_char_2_07_a → (12,5) UP; result attempt #2: leaks=28 killed=27/55 layerGains=0 damage=1375761  (AI had leaks=28 killed=27/55 damage=1386838 → changed)
    rearrange ok: digestOk=true ms=5641 round=12; awaiting=true attempts=2 board restored (8 pieces)
[6] entry 3 handover: a03 seed=1100 R12 board=8 pieces (== AI board) queue.aiLeaks=26; result #2 leaks=28 damage=1375761
[7] lab-ai-queue-*.jsonl: queue-open=1 handover=4 ready=3 result=3 decision=3 attempt=3 rearrange=1 next=2
    attempts: #1 a01 seed 1100 R11 accepted=true leaks=47 | #2 a02 seed 1030 R12 accepted=false leaks=28 | #3 a02 seed 1030 R12 accepted=true leaks=28
[8] after last accept: advanced=false exhausted=true ended=true queue.exhausted=true position=2/2 awaiting=false; mini result leaks (entry 2) = 28 == AI record
ALL OK — AI-queue lab: entry 1 (a01) replayed to the AI's board → Ready unchanged → result == AI record → accept → entry 2 (a02) → move → Ready → result changed → rearrange(digestOk, board restored) → move → Ready → accept → entry 3 (a03) → mini 2-entry queue exhausted.
```
断言：(1) 队列本身 `source:'ai'`、每条 `aiLeaks>0` 且有 `ai.board`、按 `aiLeaks` 降序；(2) 第一条 a01（seed 1100 R11，AI leaks 47）handover：
`mode:'ai-queue'`、`awaiting`、round/seed、`arm==='chess'`、`queue.{id,source:'ai',seed,round,arm,aiLeaks=47,position=1,total=20}`、`test.on=true`、
`m.private.board`==`entry.ai.board`（9 子，预置）、`m.public` `round 11 PREP` + `test` + `lab` + `aiLab.mode='layout'`、funds/level/lp 与 AI 记录一致；
(3) **不改盘直接 Ready → 结果与 `entry.aiFight` 五数全等**（leaks 47、killed 17/19、layerGains 12、damage 360816）；
(4) 接受 → a02（1030 R12，board 8 子，aiLeaks 28）handover，棋盘==其 AI record board；
(5) 第二条：`g.move`（uid 51 → (12,5) UP）→ Ready → 结果 **变了**（leaks 28 相同但 killed 27/55 同、damage 1375761 vs AI 1386838；killed/layerGains/damage
    任一不同即算变）→ `POST /__lab/rearrange` → `{ok:true,digestOk:true,ms:5641,round:12,entry:'a02'}`、awaiting、pending 清空、新 m.public/m.private、
    棋盘回到 AI 原盘、attempts 仍 2；再动 → Ready → 结果 → 接受 → a03（1100 R12，board 8 子，aiLeaks 26）handover；
(6) JSONL 行数/attempt 的 accepted=[true,false,true]、queue.id=[a01,a02,a02]、attempt#2 layout 含移动后的 uid 51、handover 行 replay.arm/readySwallowedAtRound；
(7) 2 条 mini 队列（同一 a01/a02）跑到尾：最后一条接受 `{advanced:false, exhausted:true}`、`live.ended=true`、`queue.exhausted=true`、`position 2/2`、
    `awaiting=false`、`queue-end` 行 1 条，且第二条不改盘的结果 leaks 28 == AI 记录。
回归：`layout-lab-queue.selftest.mjs`（人类录制队列，§8）仍 ALL OK（14 s）；`layout-lab.selftest.mjs --seed 1011`（普通布局台）仍 ALL OK（26.5 s）；
`node tools/i18n.mjs check --all --strict` 0 missing；`aiLabDock.js`/新文件 `node --check` 通过。

### 9.6 限制

- 队列是 **前 20 个 seed 的 AI 对局**（226 回合，`--arm chess` + legacy 布阵/rehearsal，复奏）；换更多 seed 用 `--seeds 0`（全 70，预计 ~6 分钟）
  或 `--seed-list`；换臂 `--arm all|same-kind|off`（会写进队列的 arm/policy；host 按条目的 arm 重放，须与生成时一致）。生成器 ~108 s / 20 局。
- 每条题 = **重新跑一遍那局 AI 对局** 到该回合（虚拟时钟，含 rehearsal；重放一条 ~3–6 s，第一次进题/重新摆放都是这个量级）。它不依赖人类录制，
  但依赖：`out/unit-score-integration/model.json`（unit-score 模型，`out/` 不进仓库——本机有；换机器要带模型或重训）、版本数据 act3。
- 「接受」打开队列下一条，不继续原局后续；原局后续未录。同一回合的 `aiFight` 是生成时的记录（arm/band/默认 rehearsal/数据版本相同 → 重放确定性一致）。
- 跳过战斗仍只支持 `kind==='normal'`；boss/hidden 回合只能打完或重摆。测试 dock 改状态后「重新摆放」会 `STATE_MISMATCH`（同 §5）。
- 没做真浏览器自动化：dock 文案只做了 `node --check` + i18n 检查；队列握手/改盘/重摆/下一题/跑完由 ws + simClient 的无头 selftest 覆盖。
  `--host ::` 远程由 launcher 原样支持。

- **同步重放的代价（可能解释玩家「卡死」的那一次）**：`_openEntry` 的虚拟时钟循环（`while (guard++ < 5e6) { if (readyCalls > 0) break; … sched.runNext(); }`）在 **match-host 子进程**里同步跑完一整局 AI 对局到该回合（含 rehearsal）：a01 约 4.1 s（玩家日志 handover 4116 ms）、a02 重新摆放 ms≈5.2 s。这期间 host 子进程不处理任何消息：`/__lab/status` 轮询、`g.move`、`labAccept/labRearrange` 的 `_request` 都排队到重放结束才回（浏览器渲染进程与 server 主进程不受影响；15000 ms 的 `REQUEST_TIMEOUT_MS` 内一般能回，但慢机器上若单次重放 >15 s 会得到 `INTERNAL: the match host did not answer`，状态/按钮短暂报错或「像卡住」，重放本身跑完后仍会落地）。内存：每次重放新建一个完整 Match + 若干 rehearsal 战斗，换进去后旧 inner/sched 已 `dispose()`；跨条目累积的只有队列条目与 handover view（几 KB/条），没看到泄漏迹象；主要是单核 CPU 峰值与事件循环阻塞。**优化方向（未做；需要 server 侧配合）**：`server/match/host/entry.js` 的 `call` 分发是同步 `fn.apply` + `plain(result)`（`JSON.parse(JSON.stringify(...))`），返回 Promise 的 match 方法会变成 `{}`，所以 tools 里没法在 `_openEntry` 里 `await` 让出；要切分得让 host 支持 await 异步方法（改 server，本任务禁止），或把 `start()`（返回值无人等待）先改成 `setImmediate` 分片 + `labInfo` 加 `replaying` 标志，并把 `labAccept/labRearrange` 改成「先回 accepted、下一题在后台分片重放」。当前结论：卡顿是真实的（4–6 s 级，慢机器更久），但不是状态损坏。

### 9.7 复跑

```powershell
node tools/ai/rl/ai-worst-queue.mjs                             # → layout-worst-queue-ai.json（20 条；~108 s；默认 --version act3autochess@V3_1_1）
node tools/ai/rl/layout-lab-ai-queue.selftest.mjs               # → out/layout-lab-ai-queue-selftest/（47.7 s；ALL OK）
node tools/ai/rl/layout-lab.mjs --ai-queue                      # 主用法（= --queue tools/ai/rl/layout-worst-queue-ai.json）
node tools/ai/rl/layout-lab.mjs --queue tools/ai/rl/layout-worst-queue.json   # §8 人类录制队列（保留）；--host :: 远程
```

## 10. 莱塔尼亚线（`--focus lethaniaShip`，默认）：让 AI 的 **plan focus = 莱塔尼亚**，再选「AI 最漏」的回合

玩家反馈（2026-xx / 真浏览器试玩 a01=47 漏之后）：那个 a01「完全没有任何办法」——**AI 根本没用莱塔尼亚**。unit-score 臂只换了
**购买**：focus 仍是 legacy `selfPlan` 的 `botIntent.focus`；复奏 `band_bonus` 的 `bandBondIds` 为空 → 走 `focusBond` 启发式
（owned counts）→ 选了萨尔贡/乌萨斯等。AI 既不玩莱塔尼亚、抓的干员也和玩家不同，拿这些状态让玩家摆没有意义。
→ §10 改成**莱塔尼亚线**并重跑最漏队列；§9 的旧（非莱塔尼亚）生成能力/文件保留。

### 10.1 怎么强制 focus（tools 侧；未改 `server/**`）

- `tools/ai/rl/lab/ai-arm.mjs`：`AI_FOCUS_DEFAULT='lethaniaShip'`、`AI_STRATEGY_DEFAULT='lethania'`、`normalizeFocus(v)`
  （`auto/none/off/'' → null`）、`forcePrepFocus(ps, focus, round)`、`focusStats(m, ps, focus)`、`chessHasBond(gd, id, bond)`。
- `buildAiOpponent(arm = 'chess', { focus = 'lethaniaShip' } = {})`：`createUnitScoreBot({ id:'unit-score-'+arm, band:'band_bonus',
  rerank:arm, base:'legacy' })` 照旧；若 `focus` 非空，用 `defineBotStrategy({ id: base.id + '-' + focus 小写, base, prepBegin })`
  包一层：`prepBegin(m, ps, options) { forcePrepFocus(ps, forced, m.round); return base.prepBegin(m, ps, options); }`
  （其余钩子 `pickBand` 等仍继承 base → band_bonus 不变；`stats` 同一个）。`focus:null` = 旧行为（不拦截）。
- `forcePrepFocus`：在该 `PlayerState` 实例上把 `ps._botSelf` 换成属性访问器（`Object.defineProperty`，可枚举/configurable，
  删掉类字段后自建；只改这个实例，不动原型、不改 server）。`botPrepBeginSteps` 里 `selfPlan(m, ps)` 会先 `ps._botSelf = null`，
  再（若启发式 focus 非 null）`ps._botSelf = { round, plan: { bonds: [{ id: focus, priority: 5 }] } }`——**R1–R2 启发式 focus 是 null
  （还没拥有任何核心盟约成员），旧 bot 一开始根本没有 plan**。访问器的 setter 把 `selfPlan` 的每一次赋值（null 或 plan 对象）都
  改写成这一回合的强制 plan：`{ round: 本回合(由 prepBegin 传入的 m.round), plan: { bonds: [{ id: 'lethaniaShip', priority: 5 }] } }`。
  引擎里只有 `selfPlan` 写 `_botSelf`（bot.js:776/779），所以拦截是彻底的、幂等的；`aiPlan.planOf → advisorPlan(m,ps)` 直接返回
  `ps._botSelf.plan`（round 匹配时）→ `planMain` 的 primary core bond = lethaniaShip（core ✓、mode 未禁 ✓、种子目录保证三核心不被 ban）
  → `bot.js bondPlan`：`main = planMain ?? bandMain`、`if (main) focus = main` → focus / second / commit 都按莱塔尼亚；
  `planUnitWeight`（plan bonds priority×6 → 买 +30 / 阵容 +7.5）、`planBuyTarget/planCopyUseful`、unit-score `buyScoreOf`、
  legacy 购买循环/refresh/freeze/sell/升星/布阵/rehearsal/层数全部读同一个 plan。**不是** autoplay、不是手改 `_botFocus`；`--focus auto`
  时完全不装访问器（走旧 `focusBond` 启发式）。
- `--focus` CLI：`ai-worst-queue.mjs --focus lethaniaShip`（默认）| `--focus auto`（= 旧 non-lethania 线）；`--arm` 仍 `chess`。

### 10.2 重跑结果（默认 `--arm chess --focus lethaniaShip`，act3autochess@V3_1_1、coop1:ABYSS、复奏 band_bonus）

命令：`node tools/ai/rl/ai-worst-queue.mjs --seeds 20 --top 20 --per-seed 2`（脚本自己补 `--version act3autochess@V3_1_1`；~91 s）。
种子目录前 20 个 seed（同 §9.1）。**20 局 → 217 回合（1 胜 19 负；0 errors；唯一胜局 seed 1316 / R14）**；全 217 回合 leaks 合计
**588**（旧非莱塔尼亚线：20 局 226 回合 3 胜 17 负、496 漏）；有漏回合 71 个。**强制的莱塔尼亚线明显更弱**（1 胜 vs 3 胜、多漏 92 个）。
逐回合 dump：`out/ai-worst-queue/matches.json`（旧线的 dump 另存 `out/ai-worst-queue/matches-nonlethania.json`，均 gitignore）。

**新队列** `tools/ai/rl/layout-worst-queue-ai.json`（`sp-layout-worst-queue-ai/1`，`source:'ai'`，`arm:'chess'`，**`focus:'lethaniaShip'`，
`strategy:'lethania'`**，`policy` 含「强制 plan focus = lethaniaShip（莱塔尼亚线）」+ `lethaniaStats` 汇总；每条新增
`focus:'lethaniaShip'`, `strategy:'lethania'`, `why` 以「AI（莱塔尼亚线 · …）」开头，`ai.focus` 与 `ai.lethania`
（ready 时快照：`focus, ownedChess, lethaniaOwned, deployChess, lethaniaDeploy, lethaniaBases, lethaniaLayers, lethaniaTier, lethaniaActive`））。
**AI（莱塔尼亚线）最漏 top 10**（seed / 回合 / AI leaks / killed-total / layerGains / damage / deploy；ready-time 的莱塔尼亚占部署/n）：

| rank | id | seed | round | AI leaks | killed/total | layerGains | damage | 莱塔尼亚 deployed/owned (tier) |
|---|---|---|---|---|---|---|---|---|
| 1 | a01 | 1030 | 12 | **38** | 17/55 | 11 | 905440 | 6/8 部署 · 7/14 拥有 (tier 2 active) |
| 2 | a02 | 1196 | 12 | **34** | 21/55 | 19 | 1410823 | 6/9 部署 · 8/15 拥有 (tier 2 active) |
| 3 | a03 | 1100 | 11 | **29** | 28/19 | 10 | 468672 | 6/8 部署 · 8/15 拥有 (tier 2 active) |
| 4 | a04 | 1399 | 12 | **28** | 63/34 | 16 | 1612842 | 6/8 部署 · 10/14 拥有 (tier 2 active) |
| 5 | a05 | 1326 | 13 | **26** | 8/34 | 30 | 1704802 | 6/8 部署 · 8/15 拥有 (tier 2 active) |
| 6 | a06 | 1472 | 9 | **23** | 13/15 | 8 | 546185 | 4/8 部署 · 4/15 拥有 (tier 1 active) |
| 7 | a07 | 1326 | 7 | **21** | 4/25 | 8 | 114454 | 5/8 部署 · 5/11 拥有 (tier 1 active) |
| 8 | a08 | 1399 | 13 | **19** | 27/46 | 30 | 3163515 | 7/8 部署 · 9/15 拥有 (tier 2 active) |
| 9 | a09 | 1492 | 12 | **18** | 7/25 | 37 | 850871 | 6/8 部署 · 7/16 拥有 (tier 2 active) |
| 10 | a10 | 1389 | 8 | **17** | 12/29 | 14 | 268064 | 2/8 部署 · 2/10 拥有 (tier 0) |

- 读法：a01 = **seed 1030 R12，AI 漏 38**（killed 17/55、layerGains 11、damage 905440、deploy 8；ready 盘 6/8 部署 + 7/14 拥有 是莱塔尼亚，
  5 个不同 base、tier 2 active、layers 21、lp 5）；a02 = 1196 R12 漏 34（6/9 部署、8/15 拥有、tier 2）；a03 = 1100 R11 漏 29；
  a04 = 1399 R12 漏 28；a05 = 1326 R13 漏 26；a06 = 1472 R9 漏 23；a07 = 1326 R7 漏 21；a08 = 1399 R13 漏 19；a09 = 1492 R12 漏 18；
  a10 = 1389 R8 漏 17；a11 1303 R12 15；a12 1435 R10 15；a13 1284 R7 14；a14 1371 R7 14；a15 1030 R11 13；a16 1264 R11 13；
  a17 1196 R11 12；a18 1420 R8 12；a19 1338 R9 11；a20 1420 R7 10。20 条覆盖 15 个 seed。很多 top 条目的 `lpAfter=0` 是「被淘汰的那一回合」
  （handover 仍停在它摆好盘、未 Ready 的时刻，盘还在）。

### 10.3 核对：AI 确实在买/用莱塔尼亚干员（ready-time 快照，217 回合 / 20 局）

- `focus`：**217/217 回合** `ps._botSelf.plan.bonds[0].id === 'lethaniaShip'`（旧线：启发式，日志里是 `sargonShip` 等）。
- 拥有（owned chess）中莱塔尼亚占比：**平均 22.5%**（平均 2.61 个、2.25 个不同 base；tier≥1 active 78/217 回合，tier≥2 34/217 回合，
  层数平均 20.5）。分回合 owned 占比：R1 7% → R3 9% → R5 16% → R7 24% → R9 30% → R11 44% → R12 50% → R13 58% → R14 71%。
- 部署（ready 盘上的 chess）中莱塔尼亚占比：**平均 30.7%**（合并 514/1518 = **33.9%**；R1 7% → R5 20% → R8 37% → R11 65% → R12 72% →
  R13 75%）。对照：**旧的启发式（非莱塔尼亚）线** 合并部署莱塔尼亚 293/1593 = **18.4%**（且 R1–R8 更少）；数据里 156 个 chess base 中
  莱塔尼亚 10 个 = 6.4%（随机基线）。→ 强制后莱塔尼亚在部署里约为旧线的 1.8 倍、基线的 5.3 倍，且随回合上升。
- **买进的干员**：全 20 局 `purchases.chess = 448`，其中 **莱塔尼亚 120 个 = 26.8%**（items 仅 5 个）；逐局见 `lethaniaStats.matches`
  （`bought: [莱塔尼亚, chess 总, items]`、`endOwned: [莱塔尼亚, owned]`）。赢/撑到后期的局 end 盘：seed 1316 胜 R14 end owned 6/10（tier 2）、
  seed 1466 end 9/11（tier 2 active）。
- 结论：`--focus lethaniaShip` 生效且是实质性的（focus、购买、部署、tier/层数都沿莱塔尼亚走），不是只改了一个标签。但这条线比启发式线弱：
  1 胜 19 负；top 漏数仍高（38 / 34 / 29…）。

### 10.4 保留旧队列 / 启动

- 旧非莱塔尼亚队列：`tools/ai/rl/layout-worst-queue-ai-nonlethania.json`（前一版的 `layout-worst-queue-ai.json` 原样保存：`arm chess`、
  无 `focus/strategy` 字段；a01 = seed 1100 R11、47 漏，20 条）。host 读 `entry.focus ?? queue.focus ?? null` → null → `buildAiOpponent(arm, {focus:null})`
  → 不装拦截（旧启发式）→ 重放仍是旧结果。用 `node tools/ai/rl/layout-lab.mjs --ai-queue tools/ai/rl/layout-worst-queue-ai-nonlethania.json`
  或 `--queue tools/ai/rl/layout-worst-queue-ai-nonlethania.json`（自动识别 `source:'ai'`）。
- 重新生成旧线：`node tools/ai/rl/ai-worst-queue.mjs --focus auto --out tools/ai/rl/layout-worst-queue-ai-nonlethania.json`
  （实测 `--focus auto --seeds 1` 的 seed 1492 与旧 dump 全等：14 回合、0,0,…,1,2,2,0 漏、胜；日志 focus 显示 `sargonShip`）。
- **默认 `--ai-queue` = 新的莱塔尼亚队列** `tools/ai/rl/layout-worst-queue-ai.json`（launcher `AI_QUEUE_DEFAULT` 不变，文件已换成莱塔尼亚版；
  启动时打印 `策略臂: chess · 莱塔尼亚线（focus lethaniaShip）· strategy lethania`）。dock：AI 行变成
  「为什么是这题：a01 · 排名 1/20 · **莱塔尼亚线 · AI 当时漏了 38 个**（策略臂 chess · focus lethaniaShip · seed 1030 · R12）」；
  等待行「最漏局面 1/20 · seed 1030 · 第 12 回合：莱塔尼亚线 · AI 当时买好并摆好的局面，棋盘已按 AI 原盘预置（8 个棋子）…」
  （`Q.focus === 'lethaniaShip'` → 「莱塔尼亚线 · 」；`Q.focus` 其它值 → `focus X · `；null/缺 → 不显示，旧线文案不变）。
  `labInfo` 新增 `focus` / `strategy`，`queue.{focus,strategy}`，handover 行 `replay.{focus,botStrategyId}`（如 `unit-score-chess-lethaniash`）。
- `--help` 已列出非莱塔尼亚旧队列路径。

### 10.5 验证

- `node tools/ai/rl/layout-lab-ai-queue.selftest.mjs` → **ALL OK（47.4 s）**（默认队列 = 莱塔尼亚）：
  `[1] AI queue … 20 entries · arm chess · 20 AI games / 217 rounds; first a01 seed 1030 R12 AI leaks 38`
  `line: focus=lethaniaShip strategy=lethania arm=chess · record 1/20 wins · 莱塔尼亚 evidence: plan focus 217/217 rounds, owned share avg 0.225, deployed share avg 0.307, bought 120/448 chess (27%), active 78 rounds, tier>=2 34`
  `[2] a01 handover: live board: 6/8 deployed chess are 莱塔尼亚 (5 distinct ids); record: owned 7/14, tier 2, layers 21`；`awaiting=true round=12 board=8 pieces (== AI board) funds=3 level=5 lp=5 band=band_bonus test=true queue.aiLeaks=38 arm=chess`；
  内容身份断言照旧过（`cs=ad731026… == opts.cs == room.content.cs; version=act3autochess@V3_1_1 == opts.version; requireCs=true`；`b.start.spec.cs/version`、`b.result.cs` 同上）。
  `[3] 不改盘 Ready → 结果 == AI 记录：leaks=38 killed=17/55 layerGains=11 damage=905440`（AI 记录同）。
  `[4] accept → a02 seed 1196 R12 AI leaks 34, board 9`。
  `[5] move uid 55 → (12,5) UP → Ready → leaks=35 killed=20/55 layerGains=16 damage=1244981`（AI 记录 34 / 21/55 / 1410823 → 变了）→ `rearrange ok: digestOk=true ms=5216 round=12; awaiting=true attempts=2 board restored (9 pieces)`。
  `[6] entry 3 a03 seed 1100 R11 board 8 queue.aiLeaks=29`；`[7] JSONL queue-open=1 handover=4 ready=3 result=3 decision=3 attempt=3 rearrange=1 next=2`（accepted [true,false,true]）；
  `[8] mini 2 条队列跑完 → advanced=false exhausted=true ended=true position 2/2 awaiting=false; leaks=34 == AI record`。
  selftest 新增断言：`queue.focus==='lethaniaShip'`、`queue.strategy==='lethania'`、每条 `focus==='lethaniaShip'`、每条 `ai.lethania.focus==='lethaniaShip'`
  且 `ai.lethania.lethaniaDeploy>=1`、a01 `lethaniaDeploy>=3 && lethaniaTier>=1`、`lethaniaStats` 里 focus 全回合 + 购买占比 ≥ 0.2；
  `labInfo.focus/strategy`、`labInfo.queue.focus/strategy`；handover 的 live 棋盘里带 lethaniaShip 的 chess 数 == `entry.ai.lethania.lethaniaDeploy` 且 ≥3；
  `handover.replay.focus==='lethaniaShip'`、`replay.botStrategyId` 含 `lethania`、`attempt.queue.focus==='lethaniaShip'`。
- `node tools/ai/rl/layout-lab-queue.selftest.mjs`（人类录制队列）与 `layout-lab.selftest.mjs --seed 1011` 仍应 ALL OK（本轮只改了 AI 线）。
- 生成器回归：`--focus auto --seeds 1` 的 seed 1492 与旧 dump 逐回合相等（14 回合、胜、leaks `0,0,0,0,0,0,0,0,0,0,1,2,2,0`）；`focus`/`strategy` 头为 `null`/`auto`。
- `node --check`：ai-arm.mjs / ai-worst-queue.mjs / layout-lab-ai-queue-match.mjs / layout-lab.mjs / aiLabDock.js 全过。

### 10.6 限制 / 备注

- 莱塔尼亚线弱（1 胜 19 负、588 漏）是这条线的实测战绩：强制 focus 换来的不是强度而是「像玩家的莱塔尼亚阵容」。若要更强，可另调
  购买/刷新策略或 plan 的其它字段（`buy/keep/economy` 等），本轮只做了 focus（`bonds:[{id:'lethaniaShip',priority:5}]`）。
- 逐回合的 `lethania` 指标是 **ready 时快照**（`ps.setReady(true)` 之前），不是 settle 后（战败清算会清空棋盘）；`ai.lethania` 同。`ai.board` 仍是
  ready 盘。逐局 `end` 是比赛结束时（多数是战败后 0/0）；看 `endOwned` 只对活到最后的局有意义。
- `--focus` 与 `--arm` 只在生成时决定；队列文件带 `focus/strategy`，host 按条目重放（旧文件无字段 → 旧线）。两队列表的 `botStrategyId` 不同
  （`unit-score-chess` vs `unit-score-chess-lethaniash`），所以不要把两个队列的 benchmark 互相当成同一条线。

## 11. 第三轮玩家反馈：失败记录 / 自选编队空 / **莱塔尼亚线 v2**（目标序 莱3 → 奥3 → 精3 → 莱6；人类升本节奏；核心齐了才升）

玩家用 §10 的队列（focus-only 的莱塔尼亚线：1 胜 19 负）试玩后反馈三件事：① 失败（LP 掉 0、对局结束、界面离开游戏屏）后
dock 的「接受 / 重新摆放」点不到 → `ready → result` 之后没有 `decision/attempt`；② AI 回放座位是 bot → 自选编队（DIY）是 bot 自己
选的，而人类录制是 `g.diyBring { slots: [] }`；③ 策略本身不对：不是单推 莱塔尼亚6，人类的真实顺序是
**莱塔尼亚3（人数，tier 1）→ 奥术3（tier 2）→ 精准3（tier 2）→ 莱塔尼亚6（tier 2）**，而且升本更晚、看核心。§11 是这一轮的实现。

### 11.1 失败也落盘 attempt / decision；结算屏仍可「重新摆放」「接受 → 下一个」（`layout-lab-ai-queue-match.mjs`）

- **原因**：旧代码只在 `_decide`（按钮/放弃）时写 `attempt`；阵亡后 `finish()` → `onEnd`，`_onEnd` 只补了 `pending.result`
  没有定案，界面已切到结算屏（`game.js` 的 `<AiLabDock active=${!hasResult && mode !== 'result'}>`，结算屏 `active=false` →
  `LayoutLabDock` 不渲染），所以 `result` 行之后再无 `decision/attempt`。证据：`lab-ai-queue-1797848678099.jsonl`（skip→result 后无记录）、
  `lab-ai-queue-1797849125388.jsonl`（ready→result 后无记录）。
- **`_autoFinalize(reason)`**（新）：结算后 `_afterSettle` 发现 `!ps.alive`（阵亡）或 `inner.ended`；或 `_onEnd(summary)`（含
  `'defeat' / 'victory' / 'ended'`）→ 若 `_lab.pending` 还在：先把没落盘的 result 补上（`result` 行，幂等），然后
  `_decide('defeat', 'auto', { reason })` → 写 **`decision` 行** `{accepted:false, by:'auto', decision:'defeat', reason:'defeat', result, queue}`
  \+ **`attempt` 行**（完整：`id, sampleId, seed, round, arm, layout`（ready 时快照，含棋子位置/方向/装备）, `result`, `accepted:false`,
  `reason:'defeat'`, `decidedBy:'auto', decidedAt, decision:'defeat', queue`）。同时 `_lab.autoDecided = {qi, entryId, attemptId, round,
  sampleId, reason, result, layout, queue}`。幂等（pending 已清即返回）。
- **`labInfo`**：没有 pending 但当前条目的 `autoDecided` 在且队列未跑完 → `pending` 仍给出那次结果
  `{id, sampleId, round, hasResult:true, result, layout, queue, decided:'defeat', auto:true, accepted:false, reason:'defeat'}`，另有
  `autoDecided:{attempt, reason}`。→ dock 的 `pendingResult` 仍为真，显示 leaks/killed/layerGains/damage + 两个按钮。
- **`labAccept`**：有 pending → 照旧 `_decide('accept')`；无 pending 但有 `autoDecided`（阵亡自动定案）且未耗尽 →
  `{ok:true, accepted:false, attempt, round, alreadyDecided:'defeat'}` 并继续 `_openEntry(i+1)`（`next` 行）；耗尽/无 pending → `NO_PENDING`。
  → 阵亡后点「接受 → 下一个最漏局面」能进下一条（attempt 仍是 `accepted:false, reason:'defeat'`，不会被改写成 accepted）。
- **`labRearrange`**：本来就不需要 pending；清掉 `autoDecided` → 同一条重放 + digest 校验（`handoverDigests` 是条目级的，阵亡不影响）→
  `resync` → awaiting 回到同一题挂起。`_openEntry` 成功时重置 `autoDecided = null`。
- **public view**：`aiLab: { ...publicAiLab('layout', ['accept','rearrange','skip']), queue: true }`（标记队列模式）。
- **dock（`public/js/ui/aiLabDock.js`）**：① `AiLabDock`：`mode === 'layout'` 时 `active || pub?.aiLab?.queue === true` → 队列模式在**结算屏也保留**
  「布局」dock（`game.js` 没改）；② `LayoutPanel.post()` 返回 `j`；AI 队列（`j.info.live.mode === 'ai-queue'`）且
  `j.advanced === true`（接受）或 `j.round != null` 的 `/__lab/rearrange` 成功 → 若 `store.get().match.result` 还在则
  `store.patch('match', { result: null })` → 界面离开结算屏回到游戏屏（host 已 resync 新的 m.public/m.private：下一条 / 同一题的原盘）；
  ③ 状态行：`pendingResult` 且 `matchEnded` → 「这次摆放的结果（a01）（本局已结束 · 阵亡 —— 已记入 attempt；仍可「重新摆放（同一状态）」重试这一题，
  或「接受 → 下一个最漏局面」）：」。`skipped`（耗尽）时不显示 pending（`!this._exhausted`），照旧「队列已跑完」。
- **验证**（selftest [3]/[4]/[7]/[8]）：a01（seed 1196 R13，AI 当时 LP→0 的回合）不改盘 Ready → 结果 == AI 记录（leaks 31、killed 15/46、
  layerGains 0、damage 2470397）→ **阵亡自动定案**：`attempt#1 accepted=false reason=defeat (decision by=auto)`，attempt 行带 9 个棋子的
  ready layout + result；`labInfo.pending.decided==='defeat'`；随后 `POST /__lab/accept` → `{ok:true, accepted:false, alreadyDecided:'defeat',
  advanced:true}` → a02（1100 R11）handover；a02 改盘 → result 变了 → rearrange（`digestOk:true ms≈3.3 s`，board 还原）→ 再改 → Ready → 接受 → a03；
  JSONL：`queue-open=1 handover=4 ready=3 result=3 decision=3 attempt=3 rearrange=1 next=2`，3 个 attempt 全带 result 与 ready layout，
  `accepted=false` 的分别带 `decidedBy:'auto', reason:'defeat'`（阵亡那次）或 `decidedBy:'button', decision:'rearrange'`；mini 2 条队列跑完
  `advanced=false exhausted=true ended=true`。

### 11.2 自选编队（DIY）= 人类同款空列表（`g.diyBring { slots: [] }`）

- `lab/ai-arm.mjs` 新增 `forceEmptyDiyBring(inner, pid)`：把 `inner._diyChoice` 包一层 → 本座位恒返回 `[]`。`enterCustomCheck` →
  `_applyDiyBring(ps, [])` → `ps.diyBring = []` → `buildDiyStock(off)` → `diyStock.entries` 空、`diyBanned` 空；`_diyChoice` 的 bot 分支
  （`synthesizeBotRoster` + `botPickDiy` 自选名册）不再执行 → `ps.diy` / `_diyRecords` 保持空。副作用（正好）：`bot.diyOpensAt(ps, lv+1)` 恒 false →
  bot 不再为了「开自选的下一级槽位」而提前升本（`levelUp()` 里的 `diyOpensAt` 分支）。
- **两处都用**：生成器 `ai-worst-queue.mjs`（`new Match(...)` 后 `forceEmptyDiyBring(m, pid)`）与 AI 队列重放
  `layout-lab-ai-queue-match.mjs` 的 `_openEntry`（`forceEmptyDiyBring(inner, this._pid)`，在 `inner.start()` 之前）。第一次只改了重放 → 生成器的
  记录里 bot 自选进了盘 → 重放 `BOARD_MISMATCH`（同一批 uid、位置/朝向不同，seed 1466 R13）→ 才发现生成器也要打同一个补丁。**此后两边同构。**
  **只对莱塔尼亚线**（`FOCUS === 'lethaniaShip'` / 条目 `focus === 'lethaniaShip'`）：旧的非莱塔尼亚队列文件是带 bot 自选录的，不打补丁 → 实测
  `--ai-queue tools/ai/rl/layout-worst-queue-ai-nonlethania.json` 仍是 a01 seed 1100 R11、aiLeaks 47、board 9、awaiting（`focus:null`、`diag.diy={bring:4,roster:4,stock:4}` 原样）；
  `--focus auto` 也保持旧行为（不装 plan/闸门/bias、bot 自选），所以旧线仍可原样重建。
- `labInfo.diag.diy = { bring: <diyBring.length>, roster: Object.keys(ps.diy).length, stock: diyStock.entries.size, banned: diyBanned.length }`；
  selftest [2] 断言全 0：`DIY: bring=0 slots, roster=0, stock=0, banned=0 (human-style 禁用自选)`。
- **其它 auto pick 的核对**：引擎里座位是 bot 时的自动项只有「自选编队」（已按人类改成空）与两类「草案」：
  `autoPickPersonalChoice(ps,'bot')`（机变悬赏卡，`botPickCard`；prepBegin 开头 / prepEnd 结尾各调一次）与 `autoPickCommands()`（战术令草案随机选，
  `rngMeta.int`）。这两类是** AI 自己那一局的草案选择**（生成器与重放都走同一引擎同一策略、同一 rng → 一致；它们属于「AI 当时的状态」），
  而人类录制队列（§8）重放的是人类自己的 `g.choice / g.command` intent。除 DIY 外没有发现别的 bot 专属自选进入盘/库存的路径
  （`takeOffers`/`offer` 是奖励三选一，legacy 一直按自己的规则拿；`pickBand` 固定 band_bonus）。
- 效果（生成器同 20 seeds，其他不变）：seed 1466 的 R13 漏数 37 → 22，整队列 1 胜 → 0 胜（见 11.4）。

### 11.3 策略：**目标序 plan（莱3 → 奥3 → 精3 → 莱6）+ 人类升本节奏 + 核心卫冕 + 购买偏置**（`lab/ai-arm.mjs`、`bot-unit-score.mjs`）

人类规格（8 局胜局 `finals.jsonl` 的 bonds.count 与 shopLevel，lead 给的，tier 口径来自 data）：莱塔尼亚 `lethaniaShip` thresholds [3,6]（3= tier 1，
countMode BOARD、不算手牌）、`isCore true`；奥术 `arcaneShip` thresholds [2,3]（**人数 3 = tier 2**）、`preciShip` [2,3]（人数 3 = tier 2）、二者
`isCore false`。8 局首次达到：莱3 R4–6 中位 R5 8/8；奥3 R6–9 中位 R8 8/8；精3 R4–10 中位 R7 7/8；莱6 仅 3/8（R8/R12/R14）→ 不必须。
商铺等级：L2 中位 R3（R2–4）8/8；L3 R6（R4–7）8/8；L4 R9（R7–10）8/8；L5 仅 4/8（R11–13）；L6 3/8。复奏 = 二重奏（band_bonus，不变）。

- **计划内计数** `lineCounts(ps)` = 自己拥有的（allChess：盘+手+temp）chess 的**不同 base** 中带该盟约的个数（`gd.baseIdOf`）；`lineBoardCounts(ps)` 另记
  引擎计数的盘上数（`ps.bonds[id].count`，人类 finals 口径）。生成器每回合 `lethania.line = { counts, board, plan }`。
- **`linePlan(ps)`**（每次读 `_botSelf` 时现算，随买卖/布阵变化）：按目标序找到**第一个未达标**的目标 → 该盟约 priority 5；其后未达标目标的盟约 4、3；
  已达标盟约从 plan 里退出（直到轮为下一个目标：莱塔尼亚只有在 奥3、精3 都到了才回来冲 6）。全达标 → 固定 `莱5、奥4、精3`。例：开局
  `莱塔尼亚5, 奥术4, 精准3`；莱3 达标后 `奥术5, 精准4, 莱塔尼亚3`（…奥3 达标后 `精准5, 莱塔尼亚4`，…之后 `莱塔尼亚5`）。→ `aiPlan.planUnitWeight`（每个 plan bond 的
  priority×6 买人权重 / +7.5 阵容）与 `bondPlan` 的 `planMain → focus/second` 都跟着这个顺序走；`_botSelf` 的访问器（§10.1）把 getter 换成
  `{ round, plan: linePlan(ps) }`（selfPlan 的写入被忽略）。
- **购买偏置** `lineBuyBias(m, ps, c)`：unit-score 的 `scoreShop` 之后、argmax 之前给每个候选 chess 的 `c.score` 加上：当前目标盟约的**新 base**
  `+1.2`；后面未达标目标的盟约新 base `+0.2`；某盟约目标已达标而当前目标是别的盟约时，它的新 base `−0.8`（别在没凑齐前追 莱塔尼亚4/5/6）；
  已有 base 的复制/升星 `0`。`bot-unit-score.mjs`：`createUnitScoreBot({ ... , bias = null })`，`ctx.bias` 在 `rerankBuy` 里应用（`stats.biasErrors`
  兜底）；无 bias 的其它调用者（所有旧实验）不受影响。模型自己给三个盟约的 one-hot 权重：莱 +1.131、奥 +0.794、精 +0.849（本来就有偏好），偏置是在其上
  加**顺序/门槛**。
- **升本** `LINE_LEVEL_TARGET = [1,2,2,2,2,3,3,3,4,4,5,5,5,5,5,5]`（回合→商铺等级上限：L2 R2+、L3 R6+、L4 R9+、L5 R11+、**不升 L6**）+
  **核心闸门** `lineLevelAllowed(m, ps)`（`next = shop.level+1`，`next ≤ target(round)`，且 →L3 要 莱塔尼亚 count≥3；→L4 要 莱3 + 奥术 count≥3；
  →L5 要 莱3 + 奥3 + 精准 count≥3；被模式禁用的盟约跳过）。`installLineLevelGate(ps, m)` 把该座位的 `ps.levelUp` 包一层：不允许时返回
  `{ok:false,error:'LINE_LEVEL_GATE'}` → legacy `levelUp()` 的 `tryDo(() => ps.levelUp())` 失败即停止本次 prep 的升本（免费升本也拦）；
  legacy 自己的 `boardReady / 资金 / spare` 条件照旧在闸门之上生效（闸门只收紧，不放宽）。L1→L2 不设盟约闸门（人类 R2–4 就首升）。
- 数据记录：每回合 `lethania` 增 `line: { counts, board, plan }`；队列头 `lethaniaStats.milestones = { firstRoundOverall, matchesReaching,
  medianFirstRound, perMatch:[{firstLethania3, firstArcane3, firstPreci3, firstLethania6, firstLevel2..5, maxLevel}] }`，生成器结尾打印。
- `--focus auto`（旧非莱塔尼亚线）不装这些（无 bias、无闸门、静态 plan），行为与 §10.4 一样。

### 11.4 新队列（默认 `--arm chess --focus lethaniaShip`，act3autochess@V3_1_1 · coop1:ABYSS · 复奏 band_bonus · 自选空）

`node tools/ai/rl/ai-worst-queue.mjs --seeds 20 --top 20 --per-seed 2`（~104 s）→ **20 局、234 回合：0 胜 20 负**；leaks 合计 **540**，有漏回合 76。
（对照：§9 的启发式 focus 线 3 胜 17 负 / 226 回合 / 496 漏；§10 的 focus-only 线 1 胜 19 负 / 217 回合 / 588 漏；人类同一批 8 局 8 胜。）
**AI（莱塔尼亚线 v2）最漏 top 10**（seed / 回合 / AI leaks / killed-total / layerGains / damage / deploy；a01 = 1196 R13）：

| rank | id | seed | round | AI leaks | killed/total | layerGains | damage | deploy |
|---|---|---|---|---|---|---|---|---|
| 1 | a01 | 1196 | 13 | **31** | 15/46 | 0 | 2470397 | 9 |
| 2 | a02 | 1100 | 11 | **25** | 35/19 | 8 | 532611 | 8 |
| 3 | a03 | 1483 | 12 | **24** | 11/35 | 10 | 2021175 | 8 |
| 4 | a04 | 1381 | 13 | **23** | 68/40 | 32 | 1900215 | 8 |
| 5 | a05 | 1466 | 13 | **22** | 12/18 | 38 | 1616445 | 8 |
| 6 | a06 | 1435 | 12 | **21** | 17/38 | 8 | 551591 | 8 |
| 7 | a07 | 1435 | 13 | **19** | 18/37 | 8 | 1848372 | 8 |
| 8 | a08 | 1472 | 9 | **19** | 7/15 | 22 | 360357 | 8 |
| 9 | a09 | 1030 | 11 | **15** | 17/28 | 16 | 756009 | 8 |
| 10 | a10 | 1196 | 11 | **15** | 4/19 | 0 | 373478 | 9 |

（a01 1196 R13：ready 盘 9 子、6/9 是莱塔尼亚（6 个不同 id）、owned 7/13、tier 2 active、layers 110、L3、lp 7→0；
a02 1100 R11：5/8 部署、L4；a03 1483 R12：6/8、L3 …；完整 20 条与 `ai.lethania.line` 在 `layout-worst-queue-ai.json`。
12/20 条的 `ai.lpAfter=0` 是死亡回合（handover 仍在它摆好未 Ready 时）。）
`lethaniaStats`：plan 以莱塔尼亚领头 138/234 回合（其余回合领头的是当前目标 奥术/精准）；owned 莱塔尼亚占比 avg **29%**（3.76 个、3.13 个 base），
deployed avg **41.2%**，购买 197/603 chess = **33%**，tier≥1 active 131/234 回合、tier≥2 52/234、层数 avg 26.5。

**策略节奏验收**（`lethaniaStats.milestones`，20 局）：达到 **莱3 20/20**（首次 R5，中位 **R6**）· 奥3 15/20（中位 **R8**）· 精3 19/20（中位 **R6**）·
莱6 15/20（中位 R10）；商铺等级 **L2 20/20**（中位 R4）· **L3 20/20**（中位 R7）· **L4 11/20**（中位 R11）· **L5 3/20**（中位 R11）。
人类：莱3 R5（中位）· 奥3 R8 · 精3 R7 · 莱6 3/8；L2 R3 · L3 R6 · L4 R9（8/8）· L5 4/8（R11–13）。→ **盟约达成节奏与人类接近**（莱3/奥3/精3 的中位都在
人类区间；莱6 多数也到了 6 人但不该是「硬追」）。**升本**：L2/L3 节奏接近人类（稍晚一回合），**L4 只有 11/20、L5 只有 3/20**（比人类少且更晚）——
闸门「核心齐了才升」生效了（没再出现「L5 但核心没齐」：a01 1196 R13 → L3；……带 L5 的只有 3 局），代价是 bot 的升级被卡在 L3/L4，单位池/人数上限更小。
**结论（如实）**：这一版把「AI 在按人类的盟约次序和升本逻辑打」这件事做对了（莱3 → 奥3 → 精3 → 莱6；核心齐了才升；自选空），**但这条线仍然打不出像样的盘**：
0/20 胜（比 focus-only 的 1/20 还差；人类 8/8），234 回合只撑到中位 R9–R10 死亡，top 漏数 31/25/24… 仍高。根因不在盟约顺序或升本（两者已对齐人类），
而在 bot 自己的经济/购买/阵容强度（legacy 购买循环 + unit-score 重排远不如人类抓干员与滚雪球；它买进 603 个 chess 才 33% 是莱塔尼亚，owned 仅
29%，40%+ 的钱花在非本线棋子和刷新上）。→ **这条队列目前没有布局训练价值**；保留它作为「莱塔尼亚线 v2 的 AI 最漏回放」，但若要当训练题，需要先有
更强的经济/采购臂（不是本轮的 plan 顺序能解决的）。旧的非莱塔尼亚队列 `layout-worst-queue-ai-nonlethania.json` 仍在（§10.4），`--focus auto` 可重建。

### 11.5 验证

- `node tools/ai/rl/layout-lab-ai-queue.selftest.mjs` → **ALL OK（52.5 s）**：
  `[1] … 20 entries · arm chess · 20 AI games / 234 rounds; first a01 seed 1196 R13 AI leaks 31`；`record 0/20 wins`；goals：reached 莱3 20/20 · 奥3 15 · 精3 19 · 莱6 15 · levels L2 20 L3 20 L4 11 L5 3。
  `[2] a01 handover: live board: 6/9 deployed chess are 莱塔尼亚 (6 distinct ids); record: owned 7/13, tier 2, layers 110`；`DIY: bring=0 slots, roster=0, stock=0, banned=0`；
  `inner identity: cs=ad731026eef5… == opts.cs == room.content.cs; version=act3autochess@V3_1_1 == opts.version; requireCs=true; vs=null; rules=0 offers=0`；`awaiting=true round=13 board=9 pieces (== AI board) funds=0 level=3 lp=7 band=band_bonus test=true queue.aiLeaks=31 arm=chess`。
  `[3] 不改盘 Ready → 结果 == AI 记录：leaks=31 killed=15/46 layerGains=0 damage=2470397`；**defeat (LP → 0): auto-finalized attempt#1 accepted=false reason=defeat (decision by=auto) · ready layout 9 pieces + result leaks=31 are in the attempt row; pending still shown (decided:defeat)**；`b.start spec.cs/version`、`b.result.cs` 同上。
  `[4] accept after defeat → advanced → a02 seed 1100 R11 AI leaks 25, board 8`；`[5] move uid 46 → (12,5) UP → Ready → leaks=29 killed=30/19 layerGains=8 damage=560673（AI 25/35-19/532611 → 变了）→ rearrange digestOk=true ms=3299 round=11, awaiting, attempts=2, board restored (8)`；`[6] a03 seed 1483 R12 board 8 queue.aiLeaks=24`；`[7] JSONL queue-open=1 handover=4 ready=3 result=3 decision=3 attempt=3 rearrange=1 next=2`（3 个 attempt 全有 result+layout；`accepted` 全 false：分别是 defeat(auto) / rearrange(button) / defeat(auto)）；`[8] mini 2 条跑到尾：advanced=false exhausted=true ended=true queue.exhausted=true position=2/2 awaiting=false; leaks=25 == AI record`。
- selftest 新增断言：§11.1 的 `pending.decided==='defeat' / auto / accepted===false / reason==='defeat'`、`decision` 行 `by='auto', accepted:false, reason:'defeat', attempt:1`、`attempt` 行 `accepted:false, reason:'defeat', decidedBy:'auto'` 且带 ready layout + result；
  `labAccept` 的 `alreadyDecided:'defeat'`、`accepted:false`；所有 attempt 带 result 与 layout；`decision` 行 auto ⇒ defeat；`diag.diy` 全 0；
  队列级：`queue.focus==='lethaniaShip'` / `strategy==='lethania'`、每条 `ai.lethania.line.plan` 非空且 bonds ⊂ {lethaniaShip, arcaneShip, preciShip}、
  `plan[0] === ai.lethania.focus`、`line.counts` 三键齐、`lethaniaDeploy>=1`、a01 `lethaniaDeploy>=3 && tier>=1`、`milestones.matchesReaching.lethania3 === seedsRun`、购买莱塔尼亚占比 ≥0.2。
- 回归：`layout-lab-queue.selftest.mjs`（人类录制队列）ALL OK（14.3 s）；`layout-lab.selftest.mjs --seed 1011`（普通布局台）ALL OK（27.5 s）；
  `node tools/i18n.mjs check --all --strict` 0 missing；全部改动 `node --check` 过。未改 `server/**`，未做 git。
- 文件：`tools/ai/rl/lab/ai-arm.mjs`（line goals/counts/plan/bias/level gate/`forceEmptyDiyBring`/`focusStats.line`）、`tools/ai/rl/bot-unit-score.mjs`（可选 `bias`）、
  `tools/ai/rl/ai-worst-queue.mjs`（DIY 补丁、`lethania.line`、`milestones`、打印）、`tools/ai/rl/layout-lab-ai-queue-match.mjs`（`_autoFinalize` / `autoDecided` /
  `labAccept` / `_onEnd` / `aiLab.queue` / `diag.diy` / `forceEmptyDiyBring`）、`tools/ai/rl/layout-lab-ai-queue.selftest.mjs`（§11 断言）、
  `public/js/ui/aiLabDock.js`（结算屏保留 dock + 清 `match.result` + 文案）、`tools/ai/rl/layout-worst-queue-ai.json`（重新生成，0 胜 20 负版）、本文件。

### 11.6 附带发现：同步重放 ~7 s，撞上 match-host 10 s 看门狗 → worker 被杀（「队列卡住 / 像卡死」）

- 复现：本轮 `layout-lab-ai-queue.selftest.mjs` 的一次 [8]（mini 2 条队列）等 `mini awaiting 1` 180 s 超时，`/__lab/status` 的 `live:null`，
  而 mini 的 JSONL 只有一行 `queue-open`（`_openEntry(0)` 的 `handover`/`error` 都没写）→ 子进程是被**外部杀掉**的，不是逻辑错。
- 原因：`_openEntry` 在 match-host **worker 子进程**里同步跑完整局重放（本轮 a01 = seed 1196 R13：生成器 4.7 s，重放/进入题目 ~7.4–7.5 s
  （`handover` 行 ms / detprobe 计时）；比 §10 时的 4.1 s 长，因为现在多打到 R13 且 rehearsal 候选更多）。worker 的心跳是 1 s 一次的
  `setInterval`（`server/match/host/index.js`：`heartbeatMs 1000`、`watchdogMs 10_000`）——重放期间事件循环被同步循环占住，心跳停发 →
  超过 10 s 没心跳 → 看门狗 `h.stop(R.hang)` 杀掉 worker（对局被结束、房间的 match 变成“无 worker” → `live:null`）。玩家电脑较慢/负载高时，
  重放 >10 s 就会在「接受 / 重新摆放」时遇到：旧的对局条目还挂着、dock 状态读不到（看起来卡住）。这是这条队列的**真实脆弱点**（与 §9.6 的
  "同步重放阻塞" 同一根因，现在有了更硬的证据：不是慢，而是会被看门狗杀）。
- 本轮可做的缓解（tools 侧，已做）：`layout-lab.mjs` 启动服务器时 `matchHost: { matchModule, ...(queue ? { watchdogMs: 120000 } : {}) }`
  —— 仅队列模式的 lab 服务器把 worker 看门狗放宽到 120 s（`server/index.js` 的 `matchHost` 选项原样支持；正常服务器/其它 lab 不变）。
  重放期间 `/__lab/status`（proxy `requestTimeoutMs` 15 s）仍可能短暂拿到 `INTERNAL`（`live:null`）——dock 下一次轮询恢复。
- 真正的解法仍是 §9.6 写的：把重放切成可 `await` 的分片（需要 host 协议支持返回 Promise 的 match 方法 = server 改动，或 `start()` 用
  `setImmediate` 分片 + `labAccept/labRearranged` 改成先回 accepted 再后台重放）；或者缩短重放（不可能，rehearsal 决定盘面）。
- 另外修了 selftest [8] 的一个竞态：mini 队列第二条的 `m.private` 取到的是上一条留在 ws 日志里的旧卡片（状态 `awaiting` 先于 ws 帧到达）→
  现在等「新的 m.private」（不同对象）再比 board（`lastMiniPriv`）。最终 `node tools/ai/rl/layout-lab-ai-queue.selftest.mjs` → **ALL OK（51.8 s）**。
