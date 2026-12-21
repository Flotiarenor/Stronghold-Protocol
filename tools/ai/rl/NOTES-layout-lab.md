# NOTES-layout-lab — 「布局采集台」v0：本地浏览器里不用重启的「摆阵 → Ready → 结果 → 接受 / 重摆」循环

一个本地服务：打开游戏页（正常 UI）→ 机器人先用 unit-score 购买臂把这一回合买好 → 你在棋盘上**重新摆放**（g.move /
g.equip 等正常布阵交互）→ 点 Ready → 这一场 Battle 正常打（浏览器侧 clientCombat）→ 服务端读出结果
（leaks / layerGains / damageDealt / killed）→ 面板上「**接受 → 下一回合**」或「**重新摆放（同一状态）**」。
重摆是服务端用重放 + 给浏览器重发 m.public/m.private 完成的（同 browser-recorder 的 rollback/resume），**不需要重启、
不需要刷新页面、不需要命令行**。质量标签就是 Battle 结果本身，没有人工打分；不做「微调」模式，只有「重摆」。

## 1. 启动 / 玩家步骤

```powershell
node tools/ai/rl/layout-lab.mjs                         # http://127.0.0.1:3000/
node tools/ai/rl/layout-lab.mjs --port 3010 --seeds 1011,1012,1018,1025,1035,1036,1037,1080 --arm all
```

参数：`--port`（0 = 随机）/ `--host` / `--seeds`（每开一局取下一个 seed，默认就是上面这 8 个莱塔尼亚线种子）/
`--arm`（unit-score 购买臂：`all`（默认，干员+道具）/ `chess` / `same-kind` / `off`）/ `--band`（默认 `band_bonus`=复奏）/
`--out`（数据目录，默认 `tools/ai/rl/out/layout-lab`）。版本固定 `act3autochess@V3_1_1`、`coop1:ABYSS`
（`mode_multi_abyss`、1 个座位、无 AI 队友，与 botbench/run-unit-score-ab 的 coop1:ABYSS 同构）。

玩家：
1. 打开 `http://127.0.0.1:<port>/`（右下角会出现「布局采集台」浮层；游戏界面照常用），**创建房间：同盟 → 终极（ABYSS）→ 开始**。
   机器人自动答完 INFO_CHECK / 策略选择（复奏）/ 自选编队（不带）/ 机变选牌，并替你买好这一回合的东西；
   中间的「确认本局信息 / 选策略」界面会一闪而过（不用点）。
2. 到第 1 回合 PREP，棋盘/手牌/商店是你的；面板显示「第 R 回合：机器人已买好（资金 X，手牌 Y）→ 在棋盘上摆好阵容，点准备」。
3. 摆阵（拖拽/朝向/装备都是游戏本身的布阵交互），点游戏里的「准备 / Ready」。战斗在浏览器里照常打（可看完；中途不想看
   就直接点面板的「重新摆放」，会丢弃这一场回到同一状态）。
4. 战斗结算后（SETTLE 起 `m.lastResults` 有结果），面板显示这次尝试的结果：
   `leaks / killed/total / layerGains / damageDealt`，两个按钮：「接受 → 下一回合」「重新摆放（同一状态）」。
   - 接受：这一尝试记为 accepted=true；对局继续，**下一回合**（机器人重新买东西）的面板状态会自动出现。
   - 重新摆放：这一尝试记为 accepted=false；服务端把**同一回合摆阵前**的状态重建出来（见 §2）并推给浏览器，棋盘回到摆阵前
     （你的摆法被丢弃），可以再摆、再 Ready；每次尝试（含弃掉的）都落盘。
5. 对局打完（最终攻势结束）→ 面板显示「本局结束」；在游戏界面再开一局即可（下一个 seed 由 `--seeds` 轮转）。

控制接口（给脚本/调试）：`GET /__lab/status`（= 服务端 `labInfo()`）、`POST /__lab/accept`、
`POST /__lab/rearrange {"round":R}`（R 可省：默认当前 pending / 最近一次结算的回合）、`POST /__lab/shutdown`。
`/__lab/` 是被注入脚本的独立页面（备用），`/__lab/panel.js` 是浮层脚本——启动器把 `<script src="/__lab/panel.js" defer>`
注入到 `GET /` 的 HTML 里（对响应做缓冲改写，不改 public/ 文件）。

## 2. 样本从哪来 / 循环怎么转（`layout-lab-match.mjs`，match host 模块）

match host 子进程里跑的是自定义的 `Match` 外观（像 `browser-recorder-match.mjs`），内部是真正的 `server/match/Match.js`
+ 版本数据（host 已经 setData）。对局只有**一个人类座位**（浏览器的会话）。除了摆阵，一切都由服务端按 unit-score 购买臂
（`bot-unit-score.mjs` + `createBotPrepSteps`）替玩家做：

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
  m.public + m.private（= 浏览器回到同一状态，不用刷新）。实测该重建 **9–10 ms**（虚拟时间）。
  重建后的新实例的 `_battleSeq` 被抬高（+1000×代数）：否则重打的这一回合会拿到**已经打过的同一个 battleId**，测试用
  simClient（以及按 battleId 记住已结束战斗的客户端）会把它当重发而不回 b.result（页面 runner 在相位离开 COMBAT 时
  会丢弃旧条目，所以真浏览器未必受影响；抬高 seq 后两者都没问题）。battleId 不进状态 digest。
- 每次尝试（`ready` → `result` → `decision`）都落盘；`attempt` 行是它最终记录。`g.ready {ready:false}`（未开打就取消准备）
  → 记 accepted=false、`discarded:true`。

> 说明：样本的对局不是「回放某个固定的 bot 对局」，而是**一局活的对局**：机器人在每回合替你买（同 unit-score 臂的规则），
> 你摆阵，打出来的结果累积到后面的回合（LP / 层数 / 经济）。所以「样本从哪来」= 购买来自 unit-score 臂（`--arm`）、
> 种子来自 `--seeds` 轮转、每回合的摆阵前状态由上面那条管线产生。

## 3. 数据格式与落盘（`--out`，默认 `tools/ai/rl/out/layout-lab/`）

每局一个 JSONL：`lab-<seed>-<startedAt>.jsonl`（`startedAt` = 本进程时钟毫秒；同一局还有一个 `outFile` 在 status 里）。
一行一个事件（追加写）：

| kind | 字段 | 含义 |
|---|---|---|
| `handover` | `round, digest, ts` | 摆阵前状态交给玩家（bot 已买好）；digest = `snapshotState` 的 sha256 |
| `ready` | `attempt, sampleId, round, ts, layout` | 玩家按 Ready：**布局标签** `layout = {board:[{key,uid,kind,id,golden,row,col,dir,items[]}], deploy, cap, tiers, activeBonds, layers, funds, level, hand[], temp[]}`（board 含 chess+token，排序按 uid） |
| `result` | `attempt, round, ts, result` | **战斗标签** `{leaks, killed, total, perfect, layerGains:{bondId:n}, layerGainSum, damageDealt, coins, lpAfter}`（leaks = counted，来自 `m.lastResults`） |
| `decision` | `attempt, accepted:true|false, by: button|auto-next|unready, result` | 接受 / 重新摆放 / 取消准备 |
| `attempt` | `id, sampleId, seed, round, arm, ts, layout, result, accepted, decidedBy, decidedAt` | 该尝试的最终记录（一局里 attempt 自增） |
| `rearrange` | `round, ok, digestOk, ms, detail` | 一次重建（含丢弃后重摆、以及退回更早回合） |

`sampleId = "<seed>:R<round>"`（不是全局唯一：同一回合多次尝试用 attempt id 区分）；meta（arm / band / 版本）在 status 里。

## 4. 验证（无头 ws + 共享 sim 当「浏览器」）

`node tools/ai/rl/layout-lab.selftest.mjs --seed 1011`（26 s，含子进程启动）——脚本起 `layout-lab.mjs` 子进程，
用 `test/helpers/wsClient.js` 的 `TestClient` + `test/match/simClient.js` 的 `attachWsSimClient`（与浏览器一样按 b.start 模拟
战斗并回报 b.result）：

1. 游戏页 HTML 已被注入 `/__lab/panel.js`，面板脚本 200、带两个按钮；无对局时 status.live = null；
2. ws：`room.create coop/ABYSS/act3` → `room.contentReady` → `room.start` → **自己到达第 1 回合 PREP**（INFO_CHECK / BAND_DRAFT /
   CUSTOM_CHECK 全是服务端答的：auto.infoReady=1、auto.band=1、auto.diy=1、auto.economy=1；m.private: bandId=band_bonus、lp=18、
   hand=1、funds=0 → bot 买了东西）；`labInfo.awaiting=true`、`handoverRound=1`；
3. `g.move` 把手里那个 chess 放到 (12,5) UP（ok）→ `g.ready` → 战斗（simClient 秒回）→ `pending.hasResult=true`：
   **attempt #1 结果：leaks=4 killed=0/4 layerGains=0 damage=1696**；
4. `POST /__lab/rearrange {round:1}` → `{ok:true, digestOk:true, round:1, ms:8–10}`（重放状态 == 当初摆阵前快照）；
   浏览器收到新的 m.public(R1 PREP) 与 m.private，**棋盘/手牌/资金与摆阵前逐项相同**（摆放被丢弃），`awaiting=true`、`pending=null`；
5. 再摆（g.move ok）→ `g.ready` → 结果（attempt #2）→ `POST /__lab/accept` → `accepted:true`；对局继续 →
   **第 2 回合 awaiting**（bot 又买了：funds=0 board=1）；
6. 已进入第 2 回合后再 `POST /__lab/rearrange {round:1}`（迟到的重摆）→ `digestOk:true`、ms=9–10，回到第 1 回合 awaiting，
   已记录的 attempt 仍是 2；
7. JSONL：`ready=2 result=2 decision=2 attempt=2 rearrange=2`；attempt#1 `accepted:false`、attempt#2 `accepted:true`，
   各自带 layout 与 result；`rearrange` 行 `ok:true digestOk:true`；
8. 继续：R1 第三次 Ready+接受 → R2 Ready+接受 → **R3 awaiting**（`auto.card=1`：R3 是机变回合，g.choice 也是服务端按
   legacy pickCard 答的）；最终 4 条 attempt 的 accepted = [false,true,true,true]。

同一进程、同一对局、matchNo 不变（没有重启、没有重新建房）。

## 5. 限制 / 没做的（v0）

- 没有用真浏览器自动化验证：页面注入与面板脚本只验证了 HTTP 层（HTML 里出现 script 标签、脚本 200、含两个按钮）；
  循环本身用 ws + simClient 跑通。浮层用的是普通 DOM/fetch（每 700 ms 拉 `/__lab/status`）。
- 只支持单人类座位的 coop1:ABYSS + act3autochess@V3_1_1（与 unit-score 臂同一套配置）；solo、多座位、其它版本没做。
- 购买由 bot 做、**装备（g.equip）与摆位由玩家做**；bot 的自动装备（equipItems）被跳过——手牌里的道具要玩家自己装。
- 「接受」只是记账；对局在 SETTLE 之后就自动进入下一回合的购买（面板会在你还没点接受时就看到下一回合的 awaiting）。在
  新回合里动棋子会把上一回合的尝试自动记为 accepted。重摆总是回到**指定回合的摆阵前**（默认 pending / 最近结算的回合），
  即使对局已经走到后面——后面的购买/摆放全部丢弃。
- 一局打完（最终攻势/淘汰）→ 房间回大厅；要下一局在游戏界面重新开始（seed 按 `--seeds` 轮转）。没有自动开下一局。
- 结果只取玩家自己的 `lastResults` 那几项（leaks counted / killed / total / layerGains / damageDealt / perfect / coins）；
  没有存每单位伤害、obs、整局汇总网页、断点续存（进程重启后不能恢复对局，只能重新开一局）——记录文件是全量落盘的。
- 样本是用「人类座位 + 购买时临时 isBot=true」模拟 bot 臂的：与 `run-unit-score-ab.mjs` 的 all/chess 臂同一套
  buy 钩子/selfPlan/focus，但没有跑 bot 的 autoPickCommands 差异之外的其他臂逻辑（臂里也是 legacy 的默认），
  购买结果与臂的规则一致；若以后臂的 prep 骨架改了（例如把 equipItems 挪到 arrange 之前），这里的「停在 arrange 之前」需要跟着改。

## 6. 文件

- `tools/ai/rl/layout-lab.mjs` — 启动器：`startServer` + `matchHost.matchModule = layout-lab-match.mjs`，控制路由 `/__lab/*`，
  把面板脚本注入 `GET /`，`seedFn` 轮转 `--seeds`。
- `tools/ai/rl/layout-lab-match.mjs` — match host 模块（`Match` 外观）：自动作答非 PREP 阶段、PREP 跑 bot 购买到 arrange 之前、
  结果读取、`labInfo/labAccept/labRearrange`、虚拟重放重建 + resync、JSONL 落盘；`bot-unit-score.mjs` 新增导出
  `armUnitScoreBuyHook(m, ps, opts)`（只装 ps.buy 钩子、不建完整 strategy）供它用。
- `tools/ai/rl/layout-lab.selftest.mjs` — 上面的验证。
- 复跑：`node tools/ai/rl/layout-lab.selftest.mjs --seed 1011`（out 目录 `tools/ai/rl/out/layout-lab-selftest/` 每次重建）。
