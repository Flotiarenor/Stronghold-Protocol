# NOTES-layout-lab — 「布局采集台」v0：本地浏览器里不用重启的「摆阵 → Ready → 结果 → 接受 / 重摆」循环

一个本地服务：打开游戏页（正常 UI，**测试房间**）→ 机器人先用 unit-score 购买臂把这一回合买好 → 你在棋盘上**重新摆放**
（g.move / g.equip 等正常布阵交互）→ 点 Ready → 这一场 Battle 正常打（浏览器侧 clientCombat）→ 服务端读出结果
（leaks / layerGains / damageDealt / killed）→ 游戏页里的**「布局」悬浮 dock**（和内置「测试」dock 同一套样式/交互）上
「**接受 → 下一回合**」或「**重新摆放（同一状态）**」。重摆由服务端用重放 + 给浏览器重发 m.public/m.private 完成（同
browser-recorder 的 rollback/resume），**不需要重启、不需要刷新页面、不需要命令行**。质量标签就是 Battle 结果本身，
没有人工打分；不做「微调」模式，只有「重摆」。

> v1 改动（本版）：界面不再用启动器注入的自绘浮层/单独页面，而是**复用测试模式**——服务以 `SP_TEST_MODE=1` 启动
> （`lobby.testEnabled=true`），页面以 `?lab=1` 打开时大厅预勾「测试房间」→ `room.create { test: true }` →
> `match.test` / `m.public.test === true` → **内置「测试」悬浮 dock 自动出现**（房主可见，`public/js/ui/testConsole.js`）；
> 两个 lab 动作做成**测试 dock 风格的第二个悬浮 dock**：`LayoutLabDock`（同文件，同 `.testconsole` 的 CSS 类、
> 同样的拖动/收起/Esc/位置记忆做法），只在 `m.public.lab === true`（lab 的 match host 给 publicView 加的标记）时出现，
> 收起是一个琥珀色小按钮「布局」，展开显示 leaks/killed/layerGains/damageDealt + 两个按钮。没有 HTML 注入、没有
> `/__lab/` 页面、没有 `/__lab/panel.js`；`/__lab/{status,accept,rearrange,shutdown}` 这几个 HTTP 控制接口保留（dock 在用）。

## 1. 启动 / 玩家步骤

```powershell
node tools/ai/rl/layout-lab.mjs                         # http://127.0.0.1:3000/?lab=1
node tools/ai/rl/layout-lab.mjs --port 3010 --seeds 1011,1012,1018,1025,1035,1036,1037,1080 --arm all
```

参数：`--port`（0 = 随机）/ `--host`（**必须是回环 127.0.0.1**，测试房间的闸门 `server/testMode.js` 对回环/私有监听才放行
`SP_TEST_MODE=1`；给了公网/LAN 地址时 testEnabled=false，启动器会打印警告，此时房间不是 test 房、内置「测试」dock 不出现，
但布局 dock 仍显示）/ `--seeds`（每开一局取下一个 seed，默认上面 8 个莱塔尼亚线种子）/ `--arm`（unit-score 购买臂：`all`
（默认）/ `chess` / `same-kind` / `off`）/ `--band`（默认 `band_bonus`=复奏）/ `--out`（数据目录，默认
`tools/ai/rl/out/layout-lab`）。版本固定 `act3autochess@V3_1_1`、`coop1:ABYSS`（`mode_multi_abyss`、1 个座位无 AI 队友）。

玩家：
1. 打开启动器打印的 `http://127.0.0.1:<port>/?lab=1`。`?lab=1` 只做一件事：大厅的「测试房间」勾选框默认勾上
   （`public/js/screens/lobby.js` 的 `asTest` 初值；勾选框本身还是测试模式那个，可以手动取消）。没有 `?lab=1` 时行为不变。
2. **创建房间：同盟 → 终极（ABYSS）→ 开始**。测试模式开着 → `welcome.testMode=true` → 大厅出现「测试房间」勾选项（已预勾）
   → 客户端 `room.create` 带 `test: true`。机器人自动答完 INFO_CHECK / 策略选择（复奏）/ 自选编队（不带）/ 机变选牌，
   并替你买好这一回合的东西；中间那些界面会一闪而过（不用点）。
3. 到第 1 回合 PREP，棋盘/手牌/商店是你的。游戏页右下/左侧出现**两个测试风格的悬浮 dock**：
   - 内置**「测试」**dock（`public/js/ui/testConsole.js` 的 `TestConsole` / `testSidebar/panel.js`，`m.public.test===true` 且房主时出现）：
     状态（LP/队伍生命/无限资金/跳到回合…）、干员、装备、盟约、敌人、木桩；反引号键开关、拖动；
   - **「布局」**dock（同一个 `testConsole.js` 里的 `LayoutLabDock`，`m.public.lab===true` 时出现）：收起时是一个琥珀色小
     按钮「布局」（和「测试」按钮同一套 `.testconsole__tab` 样式，默认停靠在测试 dock 右侧，可拖到任意位置，
     位置和开合状态存在 localStorage `sp.layoutLabPos` / `sp.layoutLabOpen`，Escape 收起）。点开后显示：
     当前状态行（如「第 R 回合：机器人已买好（资金 X，手牌 Y）→ 在棋盘上摆好阵容，点游戏里的「准备」」）、
     结算后的 `leaks / killed / layerGains / damageDealt` 四个数、两个按钮：「**接受 → 下一回合**」「**重新摆放（同一状态）**」。
4. 摆阵（拖拽/朝向/装备都是游戏本身的布阵交互），点游戏里的「准备 / Ready」。战斗在浏览器里照常打（可看完；中途不想看
   就直接点布局 dock 的「重新摆放」，会丢弃这一场回到同一状态）。
5. 战斗结算后（SETTLE 起 `m.lastResults` 有结果），布局 dock 显示结果 + 两个按钮：
   - 接受：这一尝试记为 accepted=true；对局继续，**下一回合**（机器人重新买东西）的状态自动出现。
   - 重新摆放：这一尝试记为 accepted=false；服务端把**同一回合摆阵前**的状态重建出来（见 §2）并推给浏览器，棋盘回到摆阵前
     （你的摆法被丢弃），可以再摆、再 Ready；每次尝试（含弃掉的）都落盘。
6. 对局打完 → dock 显示「本局结束」；在游戏界面再开一局（下一个 seed 由 `--seeds` 轮转）。

控制接口（给 dock / 脚本）：`GET /__lab/status`（= 服务端 `labInfo()`）、`POST /__lab/accept`、
`POST /__lab/rearrange {"round":R}`（R 可省：默认当前 pending / 最近一次结算的回合）、`POST /__lab/shutdown`。

## 2. 样本从哪来 / 循环怎么转（`layout-lab-match.mjs`，match host 模块）

match host 子进程里跑的是自定义的 `Match` 外观（像 `browser-recorder-match.mjs`），内部是真正的 `server/match/Match.js`
+ 版本数据（host 已经 setData）。对局只有**一个人类座位**（浏览器的会话），`opts.test === true`（房间是测试房）。
除了摆阵，一切都由服务端按 unit-score 购买臂（`bot-unit-score.mjs` + `createBotPrepSteps`）替玩家做：

- **非 PREP 的等待**（INFO_CHECK / BAND_DRAFT / CUSTOM_CHECK / SP_DRAFT）由外观自动作答：
  `g.infoReady`（带 setupRevision）、`g.band band_bonus`、`g.diyBring []`、机变 `g.choice { idx = legacy botPickCard(...) }`
  ——与 botbench / run-unit-score-ab 的 coop1 臂会做的选择一致（复奏）。
- **PREP 的购买**：外观钩住 `inner.enterPrep`，在引擎刚进入 PREP 时把 **bot 的 prep 生成器跑到「第一次 arrange 之前」**：
  `createBotPrepSteps({ arrangeSteps = 停住的生成器, equipItems = noop }).prepBegin(...)`；依次执行
  `takeOffers / sellJunk / buyLoopSteps(fillOnly) / levelUp / buyLoopSteps / levelUp(spare) / planSpendSteps / spendDown /
  maybeFreeze`，然后骨架第一次调用 `arrangeSteps` 时生成器**挂起**、永不恢复（= bot 原本要开始摆阵的位置）。
  跑之前：`ps.autoPickCommands()`、`botUseCommand(...)`、按 `bot.js selfPlan` 设 `ps._botSelf`（focus 主盟约）；
  并用 `armUnitScoreBuyHook(m, ps, { rerank: arm })` 装上 unit-score 的 `ps.buy` 重排钩子；这期间把 `ps.isBot` 临时置 true
  （bot 专用的道具/奖励规则与 bot 臂完全一致，同步恢复）。**equipItems 被跳过**（bot 的自动装备在它第一次 arrange 之后）——
  **装备由玩家在浏览器里决定**；引擎的 `arrangeSteps` 一次也没跑，所以棋盘保持上一回合玩家摆的样子、新买的棋子在手里。
- 购买完成后 `markPublic/markPrivate/flush(true)` → 浏览器收到这一回合摆阵前的 m.public + m.private。此时 `awaiting=true`。
- 玩家 `g.ready` → 引擎 endPrep → clientCombat 开战（b.start）→ 浏览器打 → b.result → SETTLE；外观钩住 `inner.settle`，
  从 `m.lastResults.get(pid)` 取 `leaks`（counted）/ `killed` / `total` / `layerGains`(={bondId:n}, 另给 layerGainSum) /
  `damageDealt` / `perfect` / `coins` → `lastResult` + 这次尝试的 result。
- **接受**：只是记账（accepted=true）。对局本来就继续：SETTLE 之后下一回合的 enterPrep 又会跑上面那步（机器人买下一回合）。
  如果玩家没点接受、直接在新回合里动了棋子，则上一回合的尝试在收到第一个 g.* 时自动记为 accepted（`by: auto-next`）。
- **重新摆放**：`labRearrange(round)` → `_rebuildTo(round)`：新建一个真正的 `Match`，用 `PacedScheduler`（虚拟时钟、
  `clientCombat:false`，战斗由服务端即时算完）从 LOBBY 重来：自动作答非 PREP 阶段 → 每个回合的 enterPrep 钩子再跑一遍
  同一个 bot 购买生成器（确定性）→ 把**玩家在本回合之前已接受的 g.\* intent** 按记录顺序喂给引擎（`handle(pid, msg)`；
  跳过 g.emote 等）；到「round R PREP 且 bot 购买已跑完」停下；`snapshotState()` 的 sha256 digest 必须等于当初摆阵前
  记下的 digest（不同则放弃、保留旧实例）；一致才把调度器 `resume()` 成真实计时器、换掉旧实例、`_resync(ps)` 重发
  m.public + m.private（= 浏览器回到同一状态，不用刷新）。实测该重建 **8–12 ms**（虚拟时间）。
  重建后的新实例的 `_battleSeq` 被抬高（+1000×代数）：否则重打的这一回合会拿到**已经打过的同一个 battleId**，测试用
  simClient（以及按 battleId 记住已结束战斗的客户端）会把它当重发而不回 b.result（页面 runner 在相位离开 COMBAT 时
  会丢弃旧条目，所以真浏览器未必受影响；抬高 seq 后两者都没问题）。battleId 不进状态 digest。
- 每次尝试（`ready` → `result` → `decision`）都落盘；`attempt` 行是它最终记录。`g.ready {ready:false}`（未开打就取消准备）
  → 记 accepted=false、`discarded:true`。
- **客户端标记**：外观在 `_hook` 里包了一层 `inner.publicView()`，给公共视图多加一个 `lab: true` 键（引擎自己的 test 字段
  `test / testTimers / testLog / testActions` 原样保留）——`LayoutLabDock` 只在 `m.public.lab === true` 时渲染。

> 说明：样本的对局不是「回放某个固定的 bot 对局」，而是**一局活的对局**：机器人在每回合替你买（同 unit-score 臂的规则），
> 你摆阵，打出来的结果累积到后面的回合（LP / 层数 / 经济）。所以「样本从哪来」= 购买来自 unit-score 臂（`--arm`）、
> 种子来自 `--seeds` 轮转、每回合的摆阵前状态由上面那条管线产生。

### 2.1 测试模式对流程的影响（已核对，含最小处理）

`room.create test:true` → `Match.test = true`；引擎里 `this.test` 的分支逐项看过：
- **deadline / 计时**：`setDeadline` 在 test 下默认与普通局相同（`testTimers !== false`）；`phases.js startDraftTurn` 的
  `if (this.test) this.setDeadline(0)` + `setDeadline(ms...)` 只影响**有计时的**策略/机变回合——我们是 coop1 单人
  （`loneHuman` → `soloUntimed`），这些回合本来就没计时，行为一致。`prepDeadline / settle` 的推进计时在 test 下默认照常。
  **唯一要处理的**：测试 dock 里的「关闭计时」（`g.test timers off`）会把 `setDeadline(秒, fn)` 的回调**挂起**
  （`testTimers=false` → 钩子 `_testHeld`；SETTLE 的 `afterSettle` 也是这种 deadline）→ 打完这一场后回合不会推进、
  「接受 → 下一回合」会卡住。**最小处理**：外观的 `settle` 钩子里若发现 `test===true && testTimers===false`，就通过引擎
  自己的 `applyTestCommand(ps, {t:'g.test', cmd:'timers', args:{on:true}})` 把计时重新打开（= 测试 dock 的「开启计时」，
  会记录一条 `test-timers-on` JSONL 行；默认 timers 是开的，这条分支实测从未触发）。测试 dock 的其它按钮（无限资金/加干员/
  加装备/改盟约/跳回合/改敌人/木桩…）都只改对局状态。**`g.test` 不进重放历史**（`SKIP_TYPES` 里加了 `g.test`）：它的限流
  按调度器时间计数，虚拟重放里可能拒绝 live 接受过的命令、重放会发散而不是对上；所以**在摆阵前用测试 dock 改过状态，
  之后点「重新摆放」会在状态校验处失败（`STATE_MISMATCH`，旧对局原样保留、不换实例）**——要么别用测试 dock 改状态，
  要么改了就在这一局继续打、不重摆。只读地看一下测试 dock 不受影响。
- **journal / trace**：test 且 `opts.journal !== false` 时引擎会 `installTestTrace`（把 `m.sched` 换成带日志的包装、
  把 `handle/start/...` 也包住，把每个 timer/input 写成 `[test-input]` 日志，上限 4096 行）。lab 的 match host 在构造
  InnerMatch 时传 `journal: false` → 不装 trace（`m.sched` 保持同一个 PacedScheduler，重放/resume 路径不受影响，
  也没有每回合几十行 `[test-input]` 日志）。`g.test` 指令的校验/审计、`m.testLog` / `m.testTimers` / `m.testActions` 都不依赖它。
  `labInfo.test.journal` 恒为 false 可查。
- **其它**：`prep.js endPrep` 的 `if (this.test) beginPractice(this)` 只在 `ps.practiceMode` 被 `g.test practice` 设过时才有
  作用（默认没有）；`afterSettle` 的 `jumpPending`（`g.test round`）只有主动跳回合才会触发；`finish` 里 test 只多写
  `result.test/testActions`。`m.public.test === true`、`m.public.testTimers === true`、`m.public.testLog` 会出现在公共视图里
  （内置测试 dock 用）；`m.public.lab === true` 是 lab 的标记。
- 结论：**test 模式下 `摆 → Ready → 打 → 重摆 → 接受 → 下一回合` 与之前一致**（selftest 在 test 房里整套跑通，见 §4）。

## 3. 数据格式与落盘（`--out`，默认 `tools/ai/rl/out/layout-lab/`）

每局一个 JSONL：`lab-<seed>-<startedAt>.jsonl`（status 里的 `outFile`；`startedAt` = 本进程时钟毫秒）。一行一个事件（追加写）：

| kind | 字段 | 含义 |
|---|---|---|
| `handover` | `round, digest, ts` | 摆阵前状态交给玩家（bot 已买好）；digest = `snapshotState` 的 sha256 |
| `ready` | `attempt, sampleId, round, ts, layout` | 玩家按 Ready：**布局标签** `layout = {board:[{key,uid,kind,id,golden,row,col,dir,items[]}], deploy, cap, tiers, activeBonds, layers, funds, level, hand[], temp[]}`（board 含 chess+token，排序按 uid） |
| `result` | `attempt, round, ts, result` | **战斗标签** `{leaks, killed, total, perfect, layerGains:{bondId:n}, layerGainSum, damageDealt, coins, lpAfter}`（leaks = counted，来自 `m.lastResults`） |
| `decision` | `attempt, accepted:true|false, by: button|auto-next|unready, result` | 接受 / 重新摆放 / 取消准备 |
| `attempt` | `id, sampleId, seed, round, arm, ts, layout, result, accepted, decidedBy, decidedAt` | 该尝试的最终记录（一局里 attempt 自增） |
| `rearrange` | `round, ok, digestOk, ms, detail` | 一次重建（含丢弃后重摆、以及退回更早回合） |
| `test-timers-on` | `round, ok, ts` | 仅当测试 dock 关过计时并被 lab 在 settle 处重新打开时才有（实测未出现） |

`sampleId = "<seed>:R<round>"`（不是全局唯一：同一回合多次尝试用 attempt id 区分）；meta（arm / band / 版本 / test）在 status 里。
记录格式与 v0 相同（未改）。

## 4. 验证（无头 ws + 共享 sim 当「浏览器」）

`node tools/ai/rl/layout-lab.selftest.mjs --seed 1011`（27 s，含子进程启动）——脚本起 `layout-lab.mjs` 子进程（`--port 0 --seeds 1011 --out tools/ai/rl/out/layout-lab-selftest --arm all`），
用 `test/helpers/wsClient.js` 的 `TestClient` + `test/match/simClient.js` 的 `attachWsSimClient`（与浏览器一样按 b.start 模拟
战斗并回报 b.result）：

1. `GET /__lab/status`：`testEnabled: true`（启动器设了 `SP_TEST_MODE=1`），无对局时 live=null；游戏页 HTML **不被改动**
   （不含 `__lab` 字样 → 没有注入），`GET /__lab/` 返回 404（没有单独页面）；
2. ws：`room.create coop/ABYSS/act3` **带 `test: true`** → `room.contentReady` → `room.start` → **自己到达第 1 回合 PREP**
   （INFO_CHECK / BAND_DRAFT / CUSTOM_CHECK 全是服务端答的：auto.infoReady=1、auto.band=1、auto.diy=1、auto.economy=1；
   m.private: bandId=band_bonus、lp=18、hand=1、funds=0 → bot 买了东西）；`labInfo.awaiting=true`、`handoverRound=1`；
   **m.public 帧：`test === true`（内置「测试」dock 的条件）、`lab === true`（布局 dock 的条件）、`testTimers === true`**；
   `labInfo.test = {on:true, timers:true, journal:false}`；
3. `g.move` 把手里那个 chess 放到 (12,5) UP（ok）→ `g.ready` → 战斗（simClient 秒回）→ `pending.hasResult=true`：
   **attempt #1 结果：leaks=4 killed=0/4 layerGains=0 damage=1696**；
4. `POST /__lab/rearrange {round:1}` → `{ok:true, digestOk:true, round:1, ms:8–12}`（重放状态 == 当初摆阵前快照）；
   浏览器收到新的 m.public(R1 PREP) 与 m.private，**棋盘/手牌/资金与摆阵前逐项相同**（摆放被丢弃），`awaiting=true`、`pending=null`；
5. 再摆（g.move ok）→ `g.ready` → 结果（attempt #2）→ `POST /__lab/accept` → `accepted:true`；对局继续 →
   **第 2 回合 awaiting**（bot 又买了：funds=0 board=1）；
6. 已进入第 2 回合后再 `POST /__lab/rearrange {round:1}`（迟到的重摆）→ `digestOk:true`、ms≈10，回到第 1 回合 awaiting，
   已记录的 attempt 仍是 2；
7. JSONL：`ready=2 result=2 decision=2 attempt=2 rearrange=2`；attempt#1 `accepted:false`、attempt#2 `accepted:true`，
   各自带 layout 与 result；`rearrange` 行 `ok:true digestOk:true`；
8. 继续：R1 第三次 Ready+接受 → R2 Ready+接受 → **R3 awaiting**（`auto.card=1`：R3 是机变回合，g.choice 也是服务端按
   legacy pickCard 答的）；最终 4 条 attempt 的 accepted = [false,true,true,true]；
9. 测试房里的内置测试指令可用：ws 发 `g.test funds {amount:9999}` → ok，`m.public.testLog` 出现一条 `funds/ok`，
   `m.public.testActions` 变 1、m.private.funds 变 9999（放在最后一步，不影响前面的重摆）。

同一进程、同一对局、matchNo 不变（没有重启、没有重新建房）。`node --check` 过了改过的三个 `public/js` 文件，
`node tools/i18n.mjs check --all --strict` 仍 0 missing（新 dock 的文案是写死的开发工具文字，不走 `t()`，i18n-ignore）。

## 5. 限制 / 没做的（v1）

- 没有用真浏览器自动化验证 dock 的渲染/拖动（无头验证到 `m.public.test/lab` 帧与服务器循环；`LayoutLabDock` 只做了
  语法检查 + 按 `CommandEditor`/`TestPanel` 的同一套写法与 CSS 类实现）。`--host` 不是回环时测试闸门会关，内置「测试」
  dock 不出现（启动器会提示），布局 dock 仍会显示、循环仍可跑。
- 兼容的是单人类座位 coop1:ABYSS + act3autochess@V3_1_1；solo、多座位、其它版本没做。
- 购买由 bot 做、**装备（g.equip）与摆位由玩家做**；bot 的自动装备（equipItems）被跳过。测试 dock 的「关闭计时」会被 lab
  在 settle 处自动重新打开（见 §2.1）；摆阵前用测试 dock 改过状态的话，之后「重新摆放」会失败在状态校验（`STATE_MISMATCH`，旧对局保留）。
- 「接受」只是记账；对局在 SETTLE 之后就自动进入下一回合的购买（布局 dock 会在你还没点接受时就看到下一回合的 awaiting）。
  在新回合里动棋子会把上一回合的尝试自动记为 accepted。重摆总是回到**指定回合的摆阵前**（默认 pending / 最近结算的回合），
  即使对局已经走到后面——后面的购买/摆放全部丢弃。
- 一局打完 → 房间回大厅；要下一局在游戏界面重新开始（seed 按 `--seeds` 轮转）。没有自动开下一局。
- 结果只取玩家自己的 `lastResults` 那几项（leaks counted / killed / total / layerGains / damageDealt / perfect / coins）；
  没有存每单位伤害、obs、整局汇总；进程重启后不能恢复对局（记录文件是全量落盘的）。

## 6. 文件

- `tools/ai/rl/layout-lab.mjs` — 启动器：`SP_TEST_MODE=1`、`startServer` + `matchHost.matchModule = layout-lab-match.mjs`、
  只加 `/__lab/{status,accept,rearrange,shutdown}` 四个 HTTP 路由；不再注入/提供任何页面。打印 `/?lab=1` 的地址。
- `tools/ai/rl/layout-lab-match.mjs` — match host 模块（`Match` 外观）：`journal:false`；给 `publicView` 加 `lab:true`；
  自动作答非 PREP 阶段；PREP 跑 bot 购买到 arrange 之前；结果读取；`labInfo/labAccept/labRearrange`；虚拟重放重建 + resync；
  settle 处 timers 兜底；JSONL 落盘。用的 `armUnitScoreBuyHook` 是 `bot-unit-score.mjs` 的新导出。
- `tools/ai/rl/layout-lab.selftest.mjs` — 上面的验证（test 房）。
- `public/js/ui/testConsole.js` — 新增导出 `LayoutLabDock`（和 `TestConsole` 同一文件、同一套 `.testconsole` 类/拖动/位置记忆）；
  `public/js/screens/game.js` 在 `<TestConsole/>` 旁渲染 `<LayoutLabDock/>`；`public/js/screens/lobby.js` 的 `asTest` 初值读 `?lab=1`。
- 复跑：`node tools/ai/rl/layout-lab.selftest.mjs --seed 1011`（out 目录 `tools/ai/rl/out/layout-lab-selftest/` 每次重建）。
