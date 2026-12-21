# 浏览器真人录制器（固定种子 + 回合级回退）

> 目标配置：`act3autochess@V3_1_1`（第三期下半）、`mode_multi_abyss`（同盟模拟 / 终极 / `coop1:ABYSS`）、
> 1 个真人座位、不加 AI 队友、策略「复奏」= `band_bonus`（18 LP）。
> 只新增了 `tools/ai/rl/` 下的 4 个文件与本 NOTES；**没有修改 `server/**`、`public/**`、模拟器、规则、数据、既有 NOTES**，
> 没有 git、没有装依赖、没有联网。Node v24.22.3 / Windows 11。
>
> 与旧终端原型（`human-recorder.mjs` + `NOTES-human-recorder.md`）的关系：只借鉴了 `privateView` / RNG /
> `pool.snapshot()` 的状态摘要口径与 `band_bonus` 的选择；交互完全不同——真人用现有浏览器游戏 UI 打，回退是
> **回合级**的（不是终端逐步 undo），由服务端自动重放已确认前缀。

> **2026-12 增补：远程好友采集版。** 启动器新增 `--host ::` / `0.0.0.0` 非回环监听、`--player`、`--seeds` 轮转、
> `--allow-any-seed`，控制页（`browser-recorder-control.html`）新增「重开当前 seed / 用下一个 seed / 用所选 seed 开新局 /
> 保存昵称 / 状态」，接口新增 `/__rec/new-match`、`/__rec/seed`、`/__rec/player` 与 `GET /?seed=&player=`；manifest 与每行
> JSONL 多了 `player`（以及 manifest 的 `playerId`/`playerName`/`playerSource`）。回合回退、digest、resume 行为不变，
> `--seed` 单独给出时仍是旧的固定 seed 行为。**远程启动、朋友操作、种子分配、数据布局、自测与网络限制见
> `NOTES-friends-collect.md`**（本文件以下 §1–§8 仍适用于单机固定 seed 用法；其中默认输出目录的旧说法在有 `--player` 时以
> 新文档为准：`players/<player>/`）。
>
> **2026-12 再增补：游戏内悬浮「采集台」dock。** `public/js/ui/testConsole.js` 新增导出 `RecorderDock`，`public/js/screens/game.js`
> 在 `m.public.recorder === true` 时渲染（含 RESULT 结算画面；普通对局不显示）。dock 可拖动/位置记忆/穿透，直接同源相对
> fetch `/__rec/status`、`/__rec/attempts`、`/__rec/rollback`、`/__rec/new-match`、`/__rec/resume`：选/输入 seed 开新局、
> 重开当前 seed、回合回退、列出旧 attempt 的各回合并从该 checkpoint 续跑（新增运行中 resume：房间映射里带 `resume`，worker
> 的 `_startResume` 以 runtime 模式执行，不改 CLI 的 `--resume-attempt` 行为），显示 seed/attempt/round/phase/分支/步骤。
> 说明与自测见 `NOTES-friends-collect.md` §9；协议级验证 `node tools/ai/rl/browser-recorder-dock.selftest.mjs`。
>
> **2026-12 再增补：双人同房 + 四盟约种子。** `browser-recorder-seeds.json` 的默认 `order` 改为 **四盟约 35 个**
> （`lethaniaShip/arcaneShip/preciShip/visiShip` 都未被 ban，来自 `seeds-catalog.json` 70 个里筛出；`threeBondOrder` 保留旧 14 个）。
> 同一个 recorder 房间可坐 **1–4 个真人**（`--seats 2` 只是提示；两人在同一 Match，seat 0/1）：每个 `g.*` intent 行带
> `player/seat/playerId/playerName` 与**操作者自己的** `privateView(state)`/obs；每回合边界**每个座位各一条** checkpoint；
> 回退/续跑按 seat 重放两人的前缀并逐座位校验（coop 限时阶段的 `deadline` 比较时归一化，新行多 `deadline` 字段；算法/旧兼容不变）；
> `--rec/resume` 也支持双人旧 attempt（同座位集合）。自测：`node tools/ai/rl/browser-recorder-coop.selftest.mjs`
> （`COOP SELFTEST OK`）。多人下 `cardprob` 返回 `multi-seat` 不显示角标；详见 `NOTES-friends-collect.md` §10。

## 0. 结论先行

| 项 | 做法 / 实测 |
|---|---|
| 启动 | `node tools/ai/rl/browser-recorder.mjs --seed 1080 [--port 3000] [--host 127.0.0.1] [--out <dir>] [--no-obs]` |
| 玩家怎么玩 | 浏览器打开 `http://127.0.0.1:3000/` → 创建同盟 → 终极 → 1 个座位（不加 AI）→ 开始对局 → 确认本局信息 → 选「复奏」→ 确认「选择自编」→ 正常买/卖/刷新/移动/装备/Ready |
| 录制 | 服务端 `Match.handle` 的每个玩家 `g.*` 意图：`t` + 参数 + 当时 `round/phase` + 意图前完整 `privateView` + `obs.mjs` 的 `sp-obs/1` 编码 + digest + accepted；每个回合边界一个 checkpoint |
| 回合回退 | 另一个标签页打开 `http://127.0.0.1:3000/__rec/`，点「回到第 N 回合开始」。服务端同 seed 重建 Match，自动重放已确认的前缀到第 N 回合开始，比对 checkpoint digest；一致才替换并给浏览器重发 `m.public`/`m.private`；不一致则保留原局并记 `rollback-failed` |
| 重开同一 seed 新一局 | 对局结束后在同一房间再点开始 / 重新创建房间 / 关掉脚本后同 seed 再跑：`seedFn` 恒返回 CLI 的 seed；每次新 Match 自动 `attempt`+1，旧 attempt 的 manifest 标 `discarded` |
| 断点续跑 | 旧进程 Ctrl+C 后 `node tools/ai/rl/browser-recorder.mjs --seed 1022 --resume-attempt 3 --round 13`。启动时只读重放旧 attempt 的保留前缀到第 13 回合开始并 `compareCheckpoint` 校验；浏览器刷新后照常「创建同盟 → 终极 → 1 个座位 → 开始」，会直接落在 R13（复奏等已带出）。新对局写成 `attempt-004`，前缀 R1–R12 一并写入（canonical v2、新座位 playerId），旧 attempt-003 标 discarded/supersededBy。详见 §9 |
| 回退粒度 | **只有回合级**（PREP/SP_DRAFT 阶段可用，回到目标回合的第一个可交互边界：机变回合是选牌之前，其余是休整期开始）。没有步级 undo / goto |
| 验证 | `node tools/ai/rl/browser-recorder.selftest.mjs`（seed 1080 通过，failures=0）：真实 `startServer` + 第三期 version host 子进程 + ws `/ws` + `test/match/simClient.js`（与浏览器同一条 sim 跑 `b.start` 战斗并回报 `b.result`）；4 次回退（R2、R3、R4、再回 R3）digest 全部一致；回退后浏览器收到的 `m.private` 与该回合 checkpoint 状态逐字段相同；回退后继续打完 R2→R3、R3→R4 仍能与重放一致 |
| 改了哪些 server 文件 | **零**。用的都是既有接口：`startServer({ seedFn, versions, matchHost: { matchModule } })`、`MatchProxy._request` 的通用 `call`、`server/http/boot.js` 的 `isProcessEntry`。撤销 = 删除 `tools/ai/rl/browser-recorder*.mjs` 与它们的 out 目录 |

## 1. 怎么启动

```powershell
# 仓库根目录。--seed 必填（32 位无符号整数）。默认监听 127.0.0.1:3000，默认输出
# tools/ai/rl/out/browser-recorder/seed-<seed>/
node tools/ai/rl/browser-recorder.mjs --seed 1080

# 其它选项
node tools/ai/rl/browser-recorder.mjs --seed 1080 --port 3100 --host 127.0.0.1 `
  --out tools/ai/rl/out/my-session          # 默认输出目录；同目录多次启动会继续 attempt 编号
node tools/ai/rl/browser-recorder.mjs --seed 1080 --no-obs   # 不写 obs（只写 privateView + digest，行更小）
node tools/ai/rl/browser-recorder.mjs --help
```

启动器打印游戏地址、录制控制台地址、输出目录。它调用的是真实的 `startServer()`：

- `seedFn: () => seed`（恒返回 CLI seed）→ 大厅每次 `startMatch` 取的 `lobby.seedFn()` 都是同一个数。
- `versions: { enabled: ['act3autochess@V3_1_1'], default: 'act3autochess@V3_1_1' }` → 只启用第三期下半并设为默认；
  浏览器创建的房间就是 `act3autochess@V3_1_1`。
- `matchHost: { matchModule: <tools/ai/rl/browser-recorder-match.mjs 的绝对路径> }` → 第三期本来就在 version match host
  子进程里跑（`server/match/host/entry.js` 的既有 `matchModule` 选项），子进程改为加载本工具导出的 `Match` 外观：
  它内部仍是真正的 `server/match/Match.js`，只是包一层录制 / 回退；**server 代码零改动**。
- 设环境变量 `SP_REC_OUT=<out>`、`SP_REC_OBS=1|0` 供 version host 子进程（fork 时继承）使用。
- HTTP server 启动后把它的 `request` 监听器包一层：`/__rec/*` 由启动器处理，其余原样交给 server。

不要用 `npm start` / `node server/index.js`：那样没有固定 seed、没有录制、没有控制台。

## 2. 玩家操作步骤（现有浏览器 UI）

1. 打开 `http://127.0.0.1:<port>/`（与平时一样的游戏主页）。
2. 创建同盟（coop）→ 难度选 **终极**（ABYSS）→ 只留 **1 个座位**，**不加 AI 队友** → 开始对局。
3. 对局开局界面：先点「准备就绪 / 确认本局信息」（服务端收到 `g.infoReady`）。
4. 策略选 **复奏**（`band_bonus`）→ 确认（`g.band`）。
5. 第三期规程接着是 **「选择自编」**（`CUSTOM_CHECK`，配置里有 `diyBringLimits`）：按界面默认确认或自己选，服务端收到
   `g.diyBring { slots: [...] }`。这是浏览器流程里真实存在的一步；不确认不会进入第 1 回合。它和别的意图一样被录制、被重放。
6. 进入休整期（PREP）后正常玩：买 / 卖 / 刷新 / 冻结 / 升级 / 移动 / 装备 / 用牌 / 领取奖励 / 机变选牌（`g.choice`）/
   Ready（`g.ready`）。
7. 想重开：打完当前局（或中途离开/结束对局）后在同一个或新的房间里重新开始；也可以关掉脚本，用同一个 `--seed`
   （和同一个 `--out`）再启动。每次都是同一 seed 的新一局，自动成为下一个 `attempt`。
8. 想回退：保持游戏标签页开着，在**另一个标签页**打开 `http://127.0.0.1:<port>/__rec/`。页面每秒刷新状态，列出已到达的
   每个回合边界按钮「回到第 N 回合开始」。点击 → 弹出确认 → 服务端自动重放并切换，游戏标签页会收到新的
   `m.public` / `m.private`（无需刷新；若页面本地还有旧弹窗/旧战斗画面未消，按 F5 重连也能拿到同样的重同步）。
   按钮只在当前阶段是 **休整期（PREP）或机变阶段（SP_DRAFT）** 时可用；作战/结算/最终攻势中会禁用并提示。

回退的含义：**同一 attempt 内** 回到第 N 回合的开始。第 N 回合已做的操作、之后回合的一切（含它们的 checkpoint）都标
`discarded`，保留在文件里；分支号 `branch`+1，从第 N 回合重新开始。前 N-1 回合不用重做（服务端自动重放已确认前缀）。
这不是重开整局：同一 `attempt` 不变；只有"重开新一局"才 `attempt`+1。

## 3. 录制数据在哪、格式

```
<out>/
  session.json                  本次启动：seed/version/url/controlUrl/outDir/obs/matchModule…
  sessions.jsonl                每次启动追加一行
  attempts/
    attempt-001.jsonl           一个 attempt 的追加事件流（回退时整体重写以更新 discarded 标记）
    attempt-001.manifest.json   该 attempt 的元数据/结束结果/计数/discarded
    attempt-002.jsonl …
```

`attempt` 在每次新 Match 创建时分配（扫描已有 `attempt-NNN.jsonl` 取下一个）。新 attempt 开始时把之前所有 attempt 的
manifest 标 `discarded: true, discardedAt, supersededBy: N`；它们自己的 JSONL 保持不动（旧局被保留）。

`attempt-NNN.jsonl` 一行一个 JSON 对象，`schema: "sp-browser/1"`，`kind` 区分：

| kind | 字段 | 说明 |
|---|---|---|
| `intent` | `attempt, branch, step, round, phase, at, t, args, msg, accepted, replayable, error?, detail?, digest, state, obs?, obsSchema?, obsError?` | 玩家座位经 `Match.handle` 的每个 `g.*` 消息（含被引擎拒绝的：`accepted:false, step:null`）。`t` 如 `g.buy`；`args` 是去掉 `t`/`rid` 的参数；`msg` 是去掉 `rid` 的完整消息（回退重放用）。`replayable:false` = 不改变持久状态的查询类消息（`g.emote/g.watch/g.peek/g.unitStats/g.bandFocus/g.pause`，以及 `g.autoplay/g.leave/g.test`），重放会跳过它们；BC 读取方可按它只保留真正的操作。`digest` 是意图前权威状态摘要（下面 §3.1）；`state` 是意图前 `ps.privateView()` 原始 JSON；`obs` 是 `tools/ai/rl/obs.mjs` 的 `sp-obs/1` 编码（`entities[].{kind,id,zone,owner,aux[],nums[]}` + `globals[]`，数值保留 6 位小数；`SP_REC_OBS=0` 时无 obs）。接受的意图 `step` = 当时保留路径上的下标，回退截断后新意图从这个下标继续。 |
| `checkpoint` | `attempt, branch, round, phase, at, digest, summary, state, error?` | 每个回合第一个可交互边界：机变回合（第 3/9/11 回合…）是 `SP_DRAFT` 进场，其余是 `PREP` 进场。`summary` = `{round, phase, funds, lp, board, hand, uidSeq, deadline, teamLp, bossPool, rngDigest}`；`state` = 边界 `privateView()`；`digest` 用于重放校验。同一回合后来进入的 PREP 也会记一条 checkpoint（非该回合的"起点"）。 |
| `roundFinal` | `attempt, branch, seed, playerId, round, phase, at, readyStep, readyDigest, funds, shopLevel, finalBoard, hand, temp, bonds, roundStartRef, superseded?` | **准备前有效记录**：`g.ready {ready:true}` 被接受、且意图前 `state.ready !== true` 时，紧跟在该 intent 之后追加的派生行。`finalBoard` = 点击 Ready 之前的 `state.board`（含 row/col/dir/items）；`hand/temp` 为同一次意图前 `privateView` 原样；`shopLevel = state.shop.level`；`bonds` = `{bondId,count,active,tier,layers}[]` 摘要；`readyStep` 指向该 `g.ready` intent 的 `step`；`roundStartRef` 指向该回合起点 checkpoint `{kind,round,phase,branch,digest}`（无则 `null`）。回合回退时同样标 `discarded`；同一回合 un-ready 调整后再 Ready 时旧行标 `superseded`。导出/训练约定见 `NOTES-prepfinal.md`。 |
| `rollback` | `status:"ok", targetRound, fromRound, fromPhase, branch, retainedSteps, discardedIntents, discardedCheckpoints, fromSteps, expectedDigest, actualDigest, digestOk, boundaryRound, boundaryPhase, replayMs, resumedAt, at` | 成功的回合级回退。 |
| `rollback-failed` | `status:"failed", targetRound, fromRound, fromPhase, reason, digestOk?, expectedDigest?, actualDigest?, expectedSummary?, actualSummary?, viewEqual?, expectedState?, actualState?, actualRng?, actualLastResults?, liveLastResults?, actualBattleSeq?, liveBattleSeq?` | 重放被拒 / 引擎提前结束 / digest 不一致。**旧局原样保留**；这些诊断字段只在失败时写（可能较大）。 |

`discarded` 标记：`intent`（仅 `accepted:true`）与 `checkpoint` 行在回合回退时被标 `discarded:true,
discardedByRollbackTo: N, discardedAt`。**行为克隆的示范路径**：

```js
const rows = fs.readFileSync('attempts/attempt-001.jsonl','utf8').trim().split('\n').map(JSON.parse);
const path = rows.filter(r => r.kind === 'intent' && r.accepted && !r.discarded).sort((a,b) => a.step - b.step);
// path[0..n-1] 的 step 应连续为 0..n-1；每行都有 t/args、意图前 state(privateView) 和 obs
```

只取 manifest `discarded:false`（最高 attempt）的保留路径即可；旧 attempt 全部是 discarded。`manifest` 里还有
`status`（`running`/`ended`/`aborted`）、`outcome`（对局 `m.result` 的 summary，结束时写入）、`final {round, phase}`、
`counts {intents, accepted, rejected, retainedSteps, discardedIntents, checkpoints, roundFinals, roundFinalsRetained, rollbacks, branch}`。自然结束的对局由
`finish → onEnd` 写 `status:"ended"` + `outcome`；脚本关闭（`/__rec/shutdown` 或 Ctrl+C）或上次进程被杀时，启动器/收尾逻辑
把仍 `running` 的 manifest 写成 `status:"aborted", abortedReason:"shutdown"|"restart"`（关闭前先经 worker 的 `recFinalize`
写 counts；若 worker 没响应则只标 aborted，counts 可能缺失），并清理 `.tmp-*` 残留。

### 3.1 digest 口径

与 `human-recorder.mjs` 的 `snapshotState()` 相同：SHA-256(stableStringify({ view: `ps.privateView()`, round, phase,
uidSeq, deadline, rng:{rngSetup,rngShop,rngWaves,rngDraft,rngBots,rngMeta 各自 state()}, pool:`m.pool.snapshot()`,
itemDebt:`m.itemPool.debt` 排序后的 entries, teamLp, bossPool:{hp,maxHp} }))。回退时重建实例同样计算，与目标回合
checkpoint 的 digest 逐字符串比较。

## 4. 回合级回退的实现（`browser-recorder-match.mjs`）

`server/match/host/entry.js` 在子进程里 `await import(matchModule)` 并 `new MatchClass(opts)`，之后把该对象存进自己的
`matches` Map，通过 `call` 调方法。所以导出的 `Match` 是一个**身份稳定的外观**（facade），内部 `this._inner` 是真正的
`server/match/Match.js` 实例；所有宿主/大厅会调用的方法（`handle, start, dispose, setLoadout, setSkins, setHost,
requestSetupReroll, cancelSetupReroll, aiHandoverView, acceptAiHandover, onDisconnect, onReconnect, onLeave,
addSpectator, removeSpectator`）与 `diag()` 读取的属性都转发到当前内部实例。回退只替换 `this._inner`。

`rollbackToRound(N)`（只在 live phase ∈ {PREP, SP_DRAFT}、1 ≤ N ≤ 当前 round 时可调用）：

1. 用同一份构造参数（`seed/version/mode/modeId/difficulty/seats/matchNo/cs/requireCs/data/...`）新建一个真正的 Match，
   scheduler 换成 `PacedScheduler`（本文件）：初始是**虚拟时钟**（同 `VirtualScheduler`：`setTimeout/clearTimeout/
   setInterval/clearInterval/now/runNext`，`instant:true`），`clientCombat:false`（服务端跑战斗，虚拟时间下立即结算；
   不发任何帧），`verify:'off'`，`send/broadcast/onEnd` 先捕获不转发。`fresh.start()` 进入 INFO_CHECK。
2. 取录制器当前保留路径（`accepted && !discarded`）中 `round < N` 的意图，按顺序重放：每次先 `sched.runNext()` 直到
   `fresh.round === rec.round && fresh.phase === rec.phase`，再 `fresh._handle(ps, msg)`（与 `act.mjs` 的 apply 同路，即
   `Match._handle` → `PlayerState` 方法）。被引擎拒绝/引擎提前结束/没有 timer 可推进 → 失败。跳过不改变持久状态的
   `g.emote / g.watch / g.peek / g.unitStats / g.bandFocus / g.pause`；前缀里若有 `g.autoplay / g.leave / g.test` 则拒绝回退。
3. 继续 `runNext()` 直到 `fresh.round === N && fresh.phase ∈ {PREP, SP_DRAFT}`——第 N 回合的第一个可交互边界（机变回合是
   选牌之前；其余是休整期开始）。这一步会自动走完上一回合的 Ready → 服务端战斗（虚拟时间立即）→ SETTLE→ROUND_START
   等 timer；单人同盟的 INFO_CHECK/BAND_DRAFT/SP_DRAFT/PREP 都是**不限时**（`soloUntimed = loneHuman`），所以没有
   "玩家等到超时" 的分支需要复现；仍保留 `deadline` 在 digest 里（这些阶段为 0）。
4. `snapshotState(fresh, ps)` 与第 N 回合 checkpoint 的 digest 比较。不一致 → dispose 新实例、写 `rollback-failed`、
   返回 `{error:'INTERNAL', detail:'replay digest mismatch — live match kept'}`，**不碰 live**。
5. 一致 → 在录制器里：`round ≥ N` 的已接受 intent 与 checkpoint 标 discarded、`path` 截断、`branch+1`、重写
   attempt JSONL；`dispose()` 旧内部实例；把新实例的回调换回宿主传入的 `send/broadcast/onEnd`，恢复 `clientCombat`
   （live 的 `true`）、`verifyMode`、`botSliceMs`、`headlessSliceMs`、`opts`；`sched.resume(Date.now())` 把虚拟时钟切换为
   真实计时器（未到期 timer 的 due 平移到"现在 + 剩余"=从回合开始重新计时；`deadline` 若非 0 同样平移）；`this._inner = fresh`；
   挂 checkpoint hook；记录新分支的边界 checkpoint 与 `rollback` 事件；对每个真人座位 `_resync(ps)`（发完整
   `m.public`、强制 `m.private`，以及当前战场如有——PREP/SP_DRAFT 下没有进行中的战斗）。
6. 返回 `{ok:true, round, phase, branch, attempt, retainedSteps, discardedIntents, discardedCheckpoints, digestOk,
   expectedDigest, actualDigest, replayMs, resumedAt}`。

控制页的触发路径：`POST /__rec/rollback {"round":N}` →（启动器进程）`room.match._request('rollbackToRound', [N])`
（`MatchProxy` 已有的通用 `call`）→ version host 子进程 `entry.js` 的 `call` 分支 `match[m.method](...args)` →
facade 的同步 `rollbackToRound(N)`（虚拟时间重放约 20–60 ms）→ 回复 → 控制页显示结果。`GET /__rec/status` 同理用
`recInfo`（facade 返回当前 attempt/branch/round/phase/steps/canRollback/rounds[]）。启动器把 `request` 监听器包了一层，
`/__rec/*` 自己处理，其余（静态页、`/ws` upgrade、`/healthz` 等）原样交给 server。

为什么重放是确定的（与旧 NOTES 的 VirtualScheduler 结论一致，且这次在真实服务端上验证到 R4）：

- seed 相同 + 同一 intent 前缀 → 六条 RNG 流 / 池 / itemDebt / uidSeq 相同（digest 覆盖）；服务端虚拟时间跑战斗与
  浏览器 `simClient` 用同一份 `server/sim` 与同一份第三期数据和 `officialBounds`（见 §6 的 bounds 注意点）。
- 单人同盟（`loneHuman`）下 INFO_CHECK / BAND_DRAFT / SP_DRAFT / PREP 全部不限时；没有 AI 队友 → 没有按墙钟切片的
  bot 排练（`rngBots` 不被消耗）；只有固定演出 timer（BATTLE_CHECK / ROUND_START / SETTLE 等）与战斗，它们都在虚拟
  时间里被逐步推进。`PacedScheduler` 在 `resume()` 之前不会跑任何真实计时器。
- live 与重放在回合边界的 digest 已实测逐字符串相等（§5）。

## 5. 验证：最小 ws 端到端（种子 1080）

```powershell
node tools/ai/rl/browser-recorder.selftest.mjs
# 可选 --seed <n>
```

它做的是：

1. `spawn node tools/ai/rl/browser-recorder.mjs --seed 1080 --port 0 ...`（启动器是**子进程**；本测试进程只当"浏览器"，把
   `server/data.js` 的 singleton 设为第三期数据 `setData(getVersionData(...))` 并安装该版本的 `officialBounds`，与真实页面
   加载版本数据后的环境一致）。
2. ws `hello` → `room.create {mode:'coop', difficulty:'ABYSS', version:'act3autochess@V3_1_1'}` → `room.state` 的
   `content.cs` → `room.contentReady {cs, ok:true}` → `room.start` → 挂 `test/match/simClient.js`（`attachWsSimClient`，
   收到 `b.start` 用共享 sim 跑到结束并回 `b.progress`/`b.result`，`withCs:true`）→ `g.infoReady` → `g.band {bandId:'band_bonus'}`
   → `g.diyBring {slots: []}` → 断言 R1 PREP 且 `privateView.bandId='band_bonus'`、`lp=18`。
3. 第 1 回合：`g.buy` 第 0 格 → 试格 `g.move ... dir:'UP'` 上人 → `g.ready` → 等到 R2 PREP（client-combat 真打）。
4. 第 2 回合：`g.refresh` → `g.buy` → 上人 → `g.ready` → 等到 R3 SP_DRAFT（第 3 回合是机变回合）。
5. `POST /__rec/rollback {round:2}`：断言 `ok, digestOk, round:2, phase:'PREP', branch:1`，并且 ws 收到新的
   `m.public(R2 PREP)` + `m.private`，且该 `m.private` 与 attempt 里 R2 的 checkpoint `state` 去掉 `playerId` 后 JSON 完全相同。
6. 再打一次第 2 回合（不同：不刷新）→ 回到 R3 SP_DRAFT → `rollback {round:3}` 成功（回到当前回合开始，机变选牌之前）。
7. 打第 3 回合（`g.choice idx:0` + 买/上人/Ready）→ R4 PREP → `rollback {round:4}` 成功（重放前缀包含 `g.choice`，即
   SP_DRAFT 决策也被重放）→ 再 `rollback {round:3}` 成功（重新打开机变选牌，之前 R3 的 7 条意图被 discarded）。
8. 读 attempt-001：26 条 intent（全部 accepted，0 被拒）、其中 retained 12 / discarded 14；checkpoint 10 条；成功
   rollback 4 条；保留路径 step 连续 0..11；每条 intent 都有 digest、state（privateView）、obs（entities/globals）。
   `attempt-001.jsonl` 289,211 字节（26 条 intent 均带 obs，含 discarded 分支与 4 条 rollback 事件；每条 obs 行约 8–10 KB 量级）。
9. `POST /__rec/shutdown` → 同一 seed、同一 out 目录重启启动器 → 新房间/新对局成为 `attempt-002`，`attempt-001.manifest.discarded=true,
   supersededBy=2`；`attempt-002` 的 R1 PREP checkpoint 状态与 `attempt-001` 的 R1 checkpoint 状态（去掉 `playerId`）完全相同
   ——固定 seed 跨新房间/重启生效的证据。结果写到 `out/browser-recorder-selftest/selftest-result.json`。
10. 同一启动器进程内：`g.leave` 离开对局 → 新建房间重新开局 → `attempt-003`（`attempt-002` manifest 标 discarded,
    supersededBy=3）；`attempt-003` 的 R1 checkpoint 状态同样与 `attempt-001` 完全相同——同一进程/新房间也是同一 seed。

最近一次实跑结果（摘要）：

```
rollbackTo2 digestOk=true replayMs=47 discardedIntents=7 discardedCheckpoints=2
rollbackTo3 digestOk=true replayMs=50 discardedIntents=0 discardedCheckpoints=1
rollbackTo4 digestOk=true replayMs=59 discardedIntents=0 discardedCheckpoints=1
rollbackTo3again digestOk=true replayMs=24 discardedIntents=7 discardedCheckpoints=3
privateMatchesCheckpoint=true
recording: intents=26 accepted=26 kept=12 discarded=14 checkpoints=10 rollbacks=4
attempt2: attempt=2 oldDiscarded=true supersededBy=2 sameRound1State=true seed=1080 version=act3autochess@V3_1_1
attempt3: attempt=3 oldDiscarded=true supersededBy=3 sameRound1State=true seed=1080
failures=0
SELFTEST OK
```

注意点（排查验证时踩过）：`startServer()` 的 `getData()` 会在**当前进程**执行 `rememberOfficialBounds(vanilla)`，会把
先前 `installOfficialBounds(版本 bounds)` 覆盖掉；而 `server/data.js` 的 singleton 也会影响同进程里 sim 的全局数据读取。
所以 selftest 把"服务器"与"浏览器 sim"分进程：服务器子进程里由 version host `entry.js` 自己安装第三期 bounds；本进程
（浏览器）先 `setData(第三期数据)` 再 `installOfficialBounds(第三期 bounds)`。真实浏览器页面在进入版本房间时也是加载该
版本数据并安装该版本 bounds 的（`public/js/battle/simLoader.js`）。这只影响无头验证脚本，不影响录制器/服务器。

## 6. 固定 seed 怎么贯穿

- `Lobby.seedFn` 在每次 `startMatch` 调用一次（`server/lobby.js:2207`）；启动器传 `seedFn: () => seed`，所以
  同一房间打完后再次开始、创建新房间、重启脚本，拿到的都是同一 seed（只要 CLI `--seed` 相同）。
- 浏览器里没有 seed 输入；不需要。不同的 `--seed` 是不同的对局（脚本默认输出目录也按 seed 分开）。
- 版本固定 `act3autochess@V3_1_1`（`versions.enabled/default`）；不设置 `SP_VERSIONS` / `SP_VERSION_DEFAULT`。
- 重开新一局 = 新 Match = 新 `attempt`（旧 attempt manifest 标 discarded）。同一局内的回合回退不增加 attempt，只加
  `branch` 并把放弃的行标 discarded。

## 7. 已知限制 / 边界

1. **只录 `Match.handle` 收到的玩家座位 `g.*` 消息**（`t` 以 `g.` 开头）。不录 `b.progress`/`b.result`（浏览器战斗回报，
   不是玩家意图；回退重放用服务端 `clientCombat:false` 自己跑战斗，不依赖它们）；也不录 `room.*`（`room.create/start/ready/
   loadout/skins/card/ownership/setDifficulty/addBot…`）。第三期的"选择自编"是 `g.diyBring`，属于 `g.*`，已录；大厅里的
   "准备"（`room.ready`）不录。
2. **回退只支持目标配置**：1 个真人、0 个 AI 座位、`mode_multi_abyss`、`act3autochess@V3_1_1`（facade 的 `_supported`
   检查）。其它配置仍可录制，但 `rollbackToRound` 返回 `BAD_TARGET`。`g.autoplay`（托管）为 true 前缀、
   `g.leave`、`g.test` 出现在前缀时拒绝回退（实时 bot 切片/离开/测试命令不可复现）。
   另外 `room.loadout`（对局中 `Match.setLoadout` 的干员调配）、`room.skins`、`room.rerollSetup/cancelReroll`（对局中的
   开局重抽票）、`room.chat/emote` 等 room.* / 非 `handle` 的 match 方法**不录也不重放**；若真人在简报里改了干员调配或
   用了对局内开局重抽，回退时 checkpoint digest 大概率不一致 → 安全失败（原局保留），需要重开新 attempt 才能继续收集。
3. **回退只在 live phase = PREP 或 SP_DRAFT 可用**（服务端强制 + 控制页禁用按钮）。正在作战（COMBAT/FINAL_ASSAULT/
   HIDDEN_CORE）时不能点；等回到休整期再点。
4. **未验证的边界**：只实测到第 4 回合（seed 1080 的简单脚本）。未用真实第三期数据跑到第 9/11 机变回合、第 14 回合
   **最终攻势（boss）/第 15 回合隐秘核心**：boss 回合在 `clientCombat` 下走 `b.progress`/`b.result` 的"共享 boss 池
   按累计伤害记账"（`_creditBoss`/预算等），与服务端虚拟时间 `clientCombat:false` 的一口气模拟是否在回合边界逐字段
   相同**尚未验证**。若在那些回合回退时 digest 不一致，录制器会安全地失败（`rollback-failed`，旧局保留）；不保证能用。
   同理未验证：AI 队友、其它 band（复奏是 PASSIVE，没有主动指挥技能）、其它模式/难度、插件房间、隐藏机制。
5. **真实浏览器 UI 的重同步未做 Chrome e2e**：协议层已用 ws + `m.private` 与 checkpoint 完全相等验证；但浏览器在收到新的
   `m.public`/`m.private` 时是否总能干净重绘（例如旧回合的本地动画/模态未消）没有自动化验证。若页面显示残留，刷新页面
   （重连 resync）即可；服务端状态已经切换。未给前端加任何代码或按钮（回合回退按钮在独立控制页 `/__rec/`）。
6. **attempt JSONL 在回退时整文件重写**（为了更新 discarded 标记）：先关闭 fd 再 `fs.writeFileSync` 全量写。若进程在
   重写的瞬间被强杀，该文件可能截断（manifest 仍在；之前的行只存在内存里）。正常使用不会；要恢复可重跑同 seed。
   intent 行每条都带完整 `state` 与（默认）obs，文件较大（一局约 30–300 步 → 几 MB 到几十 MB）。`--no-obs` 可减小。
7. **回退重放的 `PacedScheduler` 与默认 RealScheduler 的差别**：重放期间 `virtual=true, instant=true`；`resume()` 之后
   `virtual=false, instant=false` 并改用真实 `setTimeout`。live 的 `botSliceMs` / `headlessSliceMs` 在构造时按 `virtual`
   取无穷（无 AI 队友时无影响，已恢复旧值）。`scheduler.resume` 时未到期 timer 的 due 平移到"现在+剩余"（不是让它们
   在虚拟时间旧值上触发），所以回到回合开始后会重新获得完整阶段计时。
8. 没有步级 undo、没有终端交互下棋、没有在录制器里存候选枚举（`act.mjs` 的 candidates 未写入；
   需要时可用 `state`/`obs` + 离线 `enumerateIntents` 在重建 Match 后补）。断点续跑是独立的显式入口
   `--resume-attempt A --round R`（见 §9），不是自动恢复：不给这两个参数时行为与旧版相同（新 attempt 从 R1）。
   `obs` 的数值做了 6 位小数舍入（`aux` 是整数原样）。
9. 控制接口没有鉴权（仅 `--host` 指定地址，默认 `127.0.0.1`）。不要把 `--host 0.0.0.0` 暴露到不可信网络。
10. 没有手动修改任何 server/public 文件；`/__rec/*` 路由和版本/种子注入都在启动器进程里完成。

## 8. 文件与复现命令

| 文件 | 说明 |
|---|---|
| `tools/ai/rl/browser-recorder.mjs` | 启动器 CLI + `startBrowserRecorder()`（固定 seed/版本、`matchHost.matchModule`、`/__rec/` 控制页与 status/rollback/shutdown、session 元数据） |
| `tools/ai/rl/browser-recorder-match.mjs` | version host 内的 `Match` 外观：录制 intent/checkpoint、attempt 文件/manifest、`PacedScheduler`、`replayToRound`、`rollbackToRound`、`recInfo`、`dispose`；断点续跑的 `inspectResumeSource` / `prepareResumeAttempt` / `materializeResumePrefix` / `compareResumeCheckpoint` / `preflightResume`（§9） |
| `tools/ai/rl/browser-recorder.selftest.mjs` | 无头 ws 端到端验证（见 §5） |
| `tools/ai/rl/browser-recorder-resume-check.mjs` | 续跑的启动前只读校验子进程（由启动器在 `--resume-attempt` 时 spawn；加载 V3_1_1 数据 → 重放旧前缀 → `compareCheckpoint`；stdout 最后一行 JSON） |
| `tools/ai/rl/browser-recorder-resume.selftest.mjs` | 断点续跑的端到端验证（真实 attempt-003 的副本；见 §9 末尾） |
| `tools/ai/rl/export-round-finals.mjs` | 从 attempt JSONL 只读导出每回合一条的准备前有效记录（默认写 `…/seed-<seed>/finals.jsonl`；旧的没有 `roundFinal` 的 attempt 自动回退到 `g.ready` intent 派生，并逐字段校验） |
| `tools/ai/rl/NOTES-prepfinal.md` | `roundFinal` 的格式、写入时机、导出器用法、为什么保留中间 intent、训练样本约定 |
| `tools/ai/rl/out/browser-recorder-selftest/` | selftest 产物：`attempts/attempt-001.jsonl`（含 obs、discarded、4 次 rollback）、`attempt-001.manifest.json`、`attempt-002.jsonl/.manifest.json`（无 obs）、`session.json`、`sessions.jsonl`、`selftest-result.json` |
| `tools/ai/rl/NOTES-browser-recorder.md` | 本文件 |

```powershell
# 实跑启动（然后按 §2 操作）
node tools/ai/rl/browser-recorder.mjs --seed 1080

# 最小验证（约 20–40 秒；输出到 tools/ai/rl/out/browser-recorder-selftest/）
node tools/ai/rl/browser-recorder.selftest.mjs
node tools/ai/rl/browser-recorder.selftest.mjs --seed 1021

# 撤销
#   Remove-Item tools/ai/rl/browser-recorder.mjs, tools/ai/rl/browser-recorder-match.mjs,
#               tools/ai/rl/browser-recorder.selftest.mjs, tools/ai/rl/NOTES-browser-recorder.md
#   Remove-Item -Recurse tools/ai/rl/out/browser-recorder-selftest
#   （server/** 与 public/** 从未被本工具修改，无需还原）
```

## 9. 断点续跑（`--resume-attempt A --round R`，从旧 attempt 的某个 checkpoint 接着打）

玩家最终命令（**旧 recorder 先 Ctrl+C**；端口沿用默认 3000，旧进程用了别的 `--port`/`--out` 就照抄）：

```powershell
node tools/ai/rl/browser-recorder.mjs --seed 1022 --resume-attempt 3 --round 13
```

之后浏览器步骤：

1. 旧标签页里的对局随旧服务进程消失；**刷新** `http://127.0.0.1:3000/`（或重开该页）。
2. 照常「创建同盟（coop）→ 终极（ABYSS）→ 只留 1 个座位（不加 AI 队友）→ 开始对局」。必须与录制时一致；否则这次开局
   会报 `resume target mismatch ...`（重新按正确配置建房即可，不必重启脚本）。
3. 开始后**不会**出现「确认本局信息 / 选复奏 / 选择自编」——重放前缀时已经做过；页面直接收到第 13 回合（R13 PREP）的
   `m.public` / `m.private`，复奏与当时局面都带过来了，继续买/卖/移动/装备/Ready 即可。
4. `http://127.0.0.1:3000/__rec/` 控制页照常：显示 attempt 4、当前 R13，按钮列出 R1..R13；之后任何回退都按新的
   canonical v2 checkpoint 校验（`matchedBy: "digest"`，不再走 legacy）。

启动时发生什么：

- 启动器先 spawn 只读的 `browser-recorder-resume-check.mjs` 子进程：加载 V3_1_1 数据，读旧 attempt-A 的保留路径
  （`accepted && !discarded` 的 intents），用**录制时的**座位 playerId 重放 `round < R` 的前缀到 R 回合第一个可交互
  边界（PREP；机变回合是 SP_DRAFT；与 checkpoint 同口径），与 R 回合 checkpoint 走 `compareCheckpoint`（旧算法
  checkpoint 按 legacy 兼容 dmgDealt ±1）。结果写入 `/__rec/status` 的 `resume` 字段并打印；失败则启动器非零退出，
  **不会**静默从 R1 开新局，也不写任何文件/不占端口。
- 浏览器点「开始对局」、version host 里 facade 构造时，用**新会话的座位**按同一前缀重放到同一 R 回合边界：每一步
  意图前与边界都对照录制行校验（边界 `compareResumeCheckpoint`：只把 `view.playerId` 换回录制时的会话 id 并重算
  digest，其余字段原样；旧 checkpoint 走 legacy 兼容，新 checkpoint 仍要求 digest 严格相等）。通过后才
  `nextAttempt()` 分配新 attempt（seed-1022 当前是 attempt-004），旧 attempt 的 manifest 被标 `discarded: true,
  supersededBy: 4, resumedBy: 4, resumeRound: 13, resumedAt`（旧 JSONL 一个字节都不改），然后：
  - 把这次重放产生的前缀写进新 attempt：R1..R(R-1) 的 checkpoint（seed-1022 的 R1..R12 共 15 条边界，R3/R9/R11 各有
    SP_DRAFT 与 PREP）、前缀意图（R0..R12 共 250 条，`step` 0..249，全部 `accepted: true`、`digestAlgo:
    "sp-browser/digest-v2-canonical"`、`state`/`obs` 来自重放、`state.playerId` 是新会话 id），以及每条
    `g.ready(true)` 之后的 `roundFinal`（R1..R12，由重放 state 派生，`roundStartRef` 指向新 attempt 的 checkpoint）。
    旧 attempt 的意图/checkpoint/roundFinal 行不直接复制，全部用新座位重算，保证整份记录同一位 playerId、同一 digest 口径。
  - 在目标边界给新 attempt 写 R 回合的 canonical v2 checkpoint，并追加一条 `kind:"resume"` 事件（fromAttempt、round、
    phase、sourceDigest、replayDigest、newCheckpointDigest、matchedBy、legacyCheckpoint、prefixSteps、…）。
  - 把重放实例换上 live（与回退同口径恢复 send/broadcast/onEnd/clientCombat/verifyMode/slice 预算/opts；
    `PacedScheduler.resume()` 成真实计时器；deadline 平移剩余时间）。`Match.start()` 对续跑实例不再调用
    `inner.start()`（已在目标回合），而是 `flush(true)` 首帧 `m.public`（广播）+ 每个在线人类的 `m.private`
    （清 `_lastPriv` 强制单播）。
- 新 attempt 从 R1 起完整可重放：`node tools/ai/rl/export-round-finals.mjs <attempt-004.jsonl>` 导出 R1..R14；
  attempt-004 的保留路径（单一新 playerId）用 `replayToRound` 从 R1 重放到 R1..R14 每个 checkpoint 都 canonical digest 相等。

限制 / 注意：

- 只支持目标配置（coop1:ABYSS、`act3autochess@V3_1_1`、单个真人座位、无 AI 队友）；新房间必须与源 manifest 的
  seed/version/mode/difficulty/modeId 一致（`--seed` 也给对）。座位设置（干员调配/自选等）来自新房间的 `opts.seats`；
  与录制时不同的话重放状态会对不上 → 校验失败（安全失败，不写新 attempt）。seed-1022 的 attempt-003 在默认座位设置下
  离线可复现（与 digest selftest 同口径）。
- 前缀只取 `round < R` 的保留意图；目标回合及以后已录的意图不写进新 attempt（旧文件里仍在）。R 必须是已有保留
  checkpoint 的回合（`--round 99` 之类会在启动前被拒）。机变回合（SP_DRAFT）也可作为目标。
- 续跑请求只作用于**本进程第一个 Match**：成功后在本进程再开新局就是普通的新 attempt（从 R1）；若首局校验失败，
  该进程之后不再接受开局（避免悄悄回退到 R1），需重新执行命令。若只是房间配置不对（`resume target mismatch`），
  可以重新建房重试。
- 不要与仍在写同一个 out 目录的旧进程并行；先 Ctrl+C。旧 attempt-003 manifest 会先被启动器标 aborted（若尚未收尾），
  再在续跑成功时标 discarded/supersededBy；旧 JSONL 不动。
- 控制页「回到第 N 回合」也可回到重放出来的 R1..R13：新 attempt 前缀的每条意图/checkpoint 都是 canonical v2 且用
  同一个新 playerId，回退按 digest 精确命中。
- **public 节流起点修复**：回退/续跑换上的新实例会把 `_lastPubAt = -Infinity`、`_pubTimer = null`（按墙钟重新起算）。
  原因：虚拟时钟重放到 R13 已按游戏时长推进（实测可比墙钟快数十秒）；若沿用虚拟时刻的 `_lastPubAt`，真实计时下的
  `m.public` 会被节流到「未来」。实测（修复前）：回退到 R13 后状态已到 R14、浏览器 60 s 内收不到任何后续 `m.public`。
  此修复对普通回退同样生效（回退后下一次 flush 立即广播 public；`_resync` 仍先单播当前状态）。
- 真实浏览器 UI 未做 Chrome e2e（同 §7.5）：协议层用 ws + simClient 验证；若页面有旧弹窗残留，刷新页面即可。

验证命令与结果（`node tools/ai/rl/browser-recorder-resume.selftest.mjs`；把 attempt-001..003 只读复制到自己的
`tools/ai/rl/out/browser-recorder-resume-selftest/`，`out/browser-recorder/seed-1022` 的字节未变；ws + `test/match/simClient.js`
当浏览器，b.result 的 damageDealt +1 模拟舍入漂移）：

- 启动前校验：R13 PREP 旧算法 checkpoint 通过（`legacy-canonical-view+summary+digest`，expectedDmgDealt=5073098 /
  actualDmgDealt=5073099，250 前缀步，15 checkpoint，12 roundFinal，nextAttempt=4）；R11（SP_DRAFT）也通过；
  `--round 99` 非零退出且不生成 attempt-004，缺 `--round` / 缺 `--resume-attempt` 退出码 2。
- 续跑后：`/__rec/status` live = attempt 4 / R13 PREP / steps 250 / branch 0 / rounds R1..R13；浏览器收到首帧
  `m.public` R13 PREP，`m.private` 的 bandId=band_bonus、lp=11，与旧 R13 checkpoint 视图去掉 playerId 后逐字段相等
  （stats.dmgDealt 差 1，旧算法兼容通过）。
- attempt-004 前缀：250 条 canonical v2 intent（step 0..249、state.playerId=新会话 id、obs 重新生成）+ 15 checkpoint
  + 12 roundFinal；R13 checkpoint canonical v2；旧 attempt-003 manifest `discarded=true, supersededBy=4`，旧 JSONL 哈希不变。
- 继续操作：打 R13 → R14 PREP；`POST /__rec/rollback {round:13}` → `ok:true`、`matchedBy:"digest"`、
  `legacyCheckpoint:false`、`expectedDigest == actualDigest`、`branch:1`（discardedIntents=6、discardedCheckpoints=2、
  discardedRoundFinals=1）；再打 R13 → R14 → 脚本在 R14 Ready 后以 defeat 结束（outcome.roundsPassed=13）。
- 导出与重放：`buildRoundFinals` 与 `export-round-finals.mjs` CLI 导出的 finals 都恰好 R1..R14 共 14 行（seed 1022、
  attempt 4）；attempt-004 完整保留路径从 R1 重放到 R1..R14 每个 checkpoint 全部 `compareCheckpoint().ok === true` 且
  `legacy:false`、`digestEqual:true`。结果写在 `tools/ai/rl/out/browser-recorder-resume-selftest/selftest-result.json`。
- 回归：`browser-recorder.selftest.mjs`（seed 1080）`SELFTEST OK`；`browser-recorder-digest.selftest.mjs`
  `DIGEST SELFTEST OK`（真实 attempt-001/002/003 的旧 checkpoint 重放仍全部通过）。未指定 `--resume-attempt` 的启动
  路径与旧版相同（新 attempt 从 R1，旧 attempt 标 discarded）。
