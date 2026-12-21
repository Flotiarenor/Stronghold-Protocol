# AI 采集与试验工具的通用重构设计

本文只讨论 `tools/ai/rl/` 的录制器、布局采集台，以及它们依赖的客户端 AI 运行面板。目标不是把运行时重写成框架，而是把已经被两份 Match 外观、两套 HTTP 控制面和多个面板重复实现的东西收回到稳定边界里，让 `short4` 这样的新流程只写配置和少量差异。

先纠正三处与任务背景不一致的事实（以当前工作树为准）：

- **游戏内的录制器 Dock 已经存在**：`public/js/ui/testConsole.js:380` 的 `RecorderDock` 由 `public/js/screens/game.js:263` 按 `m.public.recorder === true` 挂载，已能换种子、重开、回合回退、从旧 attempt 续跑。`/__rec/resume` 与 `/__rec/attempts` 也已实现（`browser-recorder.mjs:695`、`:683`）。`browser-recorder-dock.selftest.mjs` 验证的是服务端续跑协议，不启动浏览器，不验证 DOM。
- **布局采集台不只是「用一下」录制器的工具**：`layout-lab-match.mjs:42` 直接从 `browser-recorder-match.mjs` 导入 `PacedScheduler`、`snapshotState`、`canonicalView`、`stableStringify`，反向依赖已经形成。`human-vs-legacy-layout.mjs:49` 也从录制器导入调度器。
- **`m.public.test` 不是 AI 面板的开关**：它表示引擎的测试房间，`TestConsole` 只在测试房且为房主时出现，并发送 WebSocket 的 `g.test`；`layout-lab` 通过 `SP_TEST_MODE=1` 让测试房和布局台同时存在，所以一局里会同时看到 `test:true` 和 `lab:true`。

结论先说：**值得抽的是 `PacedScheduler`、digest/快照、活的 Match 替换（含计时器与重同步）、跳过战斗、Journal/控制读模型和一个 Dock 外壳；不值得抽的是统一的回放算法、统一的引擎模式、测试指令面板和一个可配置 UI 的按钮 DSL。**

## 0. 实施状态（本次落地）

本次按第 4 节步骤 1–7 落地到可用状态；下面记录实际边界与设计稿的差异，避免把「已实现」和「原计划」混在一起。

### 0.1 已完成

- **步骤 1**：新增 `lab/clock.mjs`、`lab/digest.mjs`，原样搬移 `PacedScheduler` 与 digest/快照/比较函数；`browser-recorder-match.mjs` 保留旧导出（re-export），`layout-lab-match.mjs`、`human-vs-legacy-layout.mjs` 改为直接导入新模块。
- **步骤 2**：新增 `lab/session.mjs`。`SessionRuntime.liveify/resync` 收拢了录制器回退、录制器续跑、布局台 `start`/`_rebuildTo` 四处虚拟→真实收尾；`installFacade` 收拢两份委托方法和 getter。布局台的 `_battleSeq += epoch * 1000` 仍留在布局台调用处；两种 digest 比较策略未统一。
- **步骤 3**：新增 `lab/battle.mjs`（`skipAvailability`、`skipNormalBattle`）；布局台 `labSkip` 和 `labInfo.skip` 改用它。修复了 `snapBoard` 的 `activeBonds`：`ps.bonds` 是按 bondId 索引的对象、值里没有 `id` 也没有 `bondId`，因此正确修法是用 `Object.entries(ps.bonds)` 的键生成 ID（直接改成 `b.bondId` 仍是 undefined）；旧样本文件未改。
- **步骤 4**：新增 `lab/journal.mjs`。`RunJournal`/`openRunJournal` 写 `sp-ai/1`（`runs/run-NNN.jsonl` + manifest）；`readJournal` 只读索引三种格式（`sp-browser/1` 的 attempt、`sp-layout-lab/1` 的 trial、`sp-ai/1` 的 run），不转换、不改写旧产物。新增 `journal.selftest.mjs`。
- **步骤 5**：新增 `lab/control.mjs`；录制器与布局台改用共享的 `sendJson/readBody/callMatch`，并同时挂 `/__ai/status`、`/__ai/action`（旧 `/__rec/*`、`/__lab/*` 与旧字段全部保留）。`m.public` 新增 `aiLab`（mode + 静态 actions），`public.test` 和 `TestConsole` 未改。录制器 dock selftest 与布局台 selftest 各加了一条 `public.aiLab` + `/__ai/status` 协议断言。
- **步骤 6**：新增 `public/js/ui/aiLabDock.js`。`DockFrame` 统一了字段面板几何、拖拽、页签、复位、Escape、localStorage key 和展开/收起；现有 `RecorderDock`/`LayoutLabDock` 搬到该文件并改用外壳，`game.js` 只挂一个 `AiLabDock`，`TestConsole` 仍独立挂载。旧的两个 Dock localStorage key（`sp.recorderDock*`、`sp.layoutLab*`）和 data-testid 保留。
- **步骤 7**：新增 `lab/result.mjs`（布局台与 short4 共用的战果标签）、`short4-match.mjs`、`short4.mjs`、`Short4Dock` 和 `short4.selftest.mjs`。short4 首版：真人控制买/卖/刷新/升级/装备/摆阵（`g.*` 走正常游戏 UI 和引擎），驱动只自动答非经济阶段（复奏、DIY 空、机变 `pickCard`）；战斗默认浏览器打，可 `/__ai/action {action:'skip'}` 让同一个 BattleSpec 在服务端算完；R4 结算后的 `afterSettle` 拦下并写 `stop`，不进入 R5，不调用 `finish({victory:true})`，不改奖励/段位。新 run 写 `sp-ai/1`。

### 0.2 与设计稿的差异 / 尚未完成

- **`SeatHost`/`createSeatMatch` 没有抽成通用工厂**：short4 是一个独立但较薄的驱动外观，复用了 `SessionRuntime`、`battle`、`result`、`journal`、`control` 和 `DockFrame`；布局台类仍是单独实现。下一轮若再出现第三个 layout-like 驱动，再把两者的自动应答/购买策略收进 `SeatHost` 更有收益，当前不做第二次大搬移。
- **`AttemptRecorder` 没有搬进 `journal.mjs`**：它依赖录制器专用的 `SKIP_TYPES/FORBID_TYPES`、`snapshotState`、`encodeObs` 才能写 intent；强行走会让日志模块反过来依赖录制器。它仍留在 `browser-recorder-match.mjs`，`journal.mjs` 提供新格式和只读索引。
- **`eval` 没有实现**：没有 `profiles.mjs`，也不承诺离线评测器；现有 `run-*.mjs` 均未改。
- **旧面板仍走旧路由**：`RecorderPanel`/`LayoutPanel` 保留 `/__rec/*`、`/__lab/*` 请求；只有 `Short4Dock` 和新协议断言使用 `/__ai`。这样旧 selftest 和旧控制页无需切换；`/__ai/action` 是旁路，不是唯一入口。
- **没有跑真实浏览器 UI 自动化**：Dock 改动通过了 `public/js` 静态解析、`test/client-static.test.js`、`test/test-mode.test.js` 和手工代码核对，未启动真实 Chrome 手点；这是本次遗留的 UI 验证缺口。
- **short4 不是正式游戏模式**：工具房驱动可以停在 SETTLE 并显示完成，但没有正式胜利结算界面/奖励/匹配规则；`g.test lp` 只用于 short4 selftest 的测试房保活夹具（把 LP 调高以走到 R4），不是产品行为或开局默认值。

### 0.3 本次验证结果

| 命令 | 结果 |
|---|---|
| `node tools/ai/rl/browser-recorder-digest.selftest.mjs` | OK（含旧 attempt 离线重放） |
| `node tools/ai/rl/browser-recorder.selftest.mjs` | SELFTEST OK |
| `node tools/ai/rl/browser-recorder-resume.selftest.mjs` | RESUME SELFTEST OK（含旧 JSONL 字节不变） |
| `node tools/ai/rl/layout-lab.selftest.mjs` | ALL OK |
| `node tools/ai/rl/layout-lab-dryrun.mjs --seed 1001 --rounds 3` | 完成（R1–R3 dry run 输出） |
| `node tools/ai/rl/browser-recorder-dock.selftest.mjs` | DOCK SELFTEST OK（含新增 `aiLab`/`/__ai` 断言） |
| `node tools/ai/rl/card-prob.selftest.mjs` | CARD-PROB SELFTEST OK |
| `node tools/ai/rl/browser-recorder-friends.selftest.mjs` | FRIENDS SELFTEST OK |
| `node tools/ai/rl/journal.selftest.mjs` | JOURNAL SELFTEST OK |
| `node tools/ai/rl/short4.selftest.mjs --seed 1011` | SHORT4 SELFTEST OK（真实 ws + 测试房保活） |
| `node --test test/client-static.test.js test/test-mode.test.js` | 920 pass / 0 fail |

### 0.4 short4 怎么开

```text
node tools/ai/rl/short4.mjs --seed 1011 --port 3000
```

打开终端打印的游戏地址 → 创建房间（同盟 / 终极，一个真人座位）→ 开始；驱动会自动完成 INFO/BAND 等非经济阶段。真人用正常商店购买、刷新、升级（`g.levelUp`），摆阵后点「准备」；`短局` Dock 在战斗期提供「跳过战斗」，也可以在回合结束后重开/换 seed。R4 结算后 Dock 显示完成、不再进入下一回合。输出在 `tools/ai/rl/out/short4/runs/run-NNN.jsonl` 与同名 manifest；`--out <dir>` 可改。要复现本仓库的 ws selftest（需要引擎测试房以调高 LP），用 `node tools/ai/rl/short4.selftest.mjs --seed 1011`，不要把这个夹具当成正常开局步骤。

### 0.5 试用反馈修复（后续）

- **Short4Dock 加可打种子清单**：新增 `lab/seeds.mjs` 复用 `browser-recorder-seeds.json` 的 `order/played/untried` 和可选的
  `out/human-seeds/seeds-act3.md` 复奏结果；`/__ai/status` 增加 `seeds`（每项含 `seed/played`，有表时还有
  `stageId/bossId/forcedResult/forcedRounds/forcedLp`）和 `seedLine`。`Short4Panel` 的 seed 行现在是输入框 + 下拉，
  展示「（已打）/（未打）」及「复奏胜/负 R…」，选择后仍需点「用这个 seed 开新局」。字段说明见 `NOTES-short4.md`。
- **输入框不再删不掉**：`RecorderPanel` 与 `Short4Panel` 都改为用 `seedAutoRef` 记住上次自动填入值、`seedDirtyRef` 记住
  用户是否编辑；依赖只有派生的初始 seed，清空输入框不会再被轮询填回。只有真正切换到不同 seed 时自动值才更新；
  成功开新局时用响应里的 seed 回填。
- 回归：`node tools/ai/rl/short4.selftest.mjs --seed 1011`（新增 status.seeds 断言）通过；
  `node --test test/client-static.test.js test/test-mode.test.js` 920 pass / 0 fail；`node --check` 相关模块通过。

### 0.6 种子目录与筛选（后续）

- `lab/seeds.mjs` 新增 `loadSeedCatalog`：优先读 `tools/ai/rl/seeds-catalog.json`（顶层 `order` + `seeds[]`；条目字段
  `{seed,stage,boss,coreThree,forced:{victory,roundsPassed,lpLeft},bucket,played:{full,short4}}`，缺失 bucket 时由 forced
  推），读取失败/文件尚未生成时退回 `browser-recorder-seeds.json` + `seeds-act3.md`。每次 `/__ai/status` 重读，所以 catalog
  晚出现无需重启。
- Recorder `/__rec/status` 保留旧 `seeds` 形状（兼容 CLI/轮转清单），新增 `seedCatalog` 给筛选 UI；short4 的
  `/__ai/status` 同时给 `seeds`/`seedCatalog`、`seedLine`、`seedSource`。前端统一读 `seedCatalog ?? seeds`。
- `Short4Dock`/`RecorderDock` 的 seed 行上方新增筛选：模式（整局录制 / short4）、复奏难度（全部 / 胜 / ≥13 / <13 /
  <10 / <7）、已打（全部 / 已打 / 未打，按所选模式的 `played.full`/`played.short4`）、地图 stage；最终下拉只显示筛选后
  的种子。纯筛选逻辑在 `public/js/ui/aiLabSeedFilter.js`，可脱离 Preact 测试。
- 新增 `tools/ai/rl/seeds.selftest.mjs`（catalog 解析、回退、bucket 推导）与 `tools/ai/rl/seed-filter.selftest.mjs`
  （模式/已打/bucket/stage 过滤、标签）。
- **已打实时叠加**：`loadSeedCatalog()` 在 catalog 静态 `played` 上 OR 实时数据。short4 读 `out/short4/runs` 的
  `stopped/ended` manifest；full 读 `out/browser-recorder/**/attempts`，要求未 discarded 且有进度（finished 看
  manifest.counts，running 且无 counts 时看 JSONL 首个 accepted/checkpoint）。完成一局 short4 后下一次 status 就能
  筛到「已打 short4」，无需重建 catalog。
- **Dock 指针/滚动**：`DockFrame` 的 `<aside>` 不再内联 `pointerEvents:'none'`，三个 AI Dock 正常接收指针；按钮/
  输入/select/列表上为穿透加的 inline `pointer-events:auto` 已移除。`game.css` 的 `.testconsole__body` 保留
  `overscroll-behavior:contain`、`overflow:auto` 和打开时 flex/min-height 约束（移动端 48vh）；默认位置/尺寸和关键
  按钮避让未改。

## 1. 现状盘点

### 1.1 文件与职责

| 位置 | 现在做什么 |
|---|---|
| `tools/ai/rl/browser-recorder-match.mjs` | 录制器的 worker 侧 Match 外观；`AttemptRecorder`（:342）写 `sp-browser/1`；`PacedScheduler`（:209）；digest/快照（:86–179）；`replayCore`（:588）、`replayToRound`（:647）；断点续跑的读校验、准备、落盘（:660–942）；`:976` 的 `Match` 负责记录、回退、续跑、`recCardProb`、重开/收尾。 |
| `tools/ai/rl/browser-recorder.mjs` | 启动器。固定/轮转种子、玩家、输出目录、版本与 match host；包一层 HTTP request 路由挂 `/__rec/*`（:625–726）；`callMatch`（:585）；重开/续跑（`:493`、`:563`）；写 `session.json`、`sessions.jsonl`、`rooms/<code>.json`。 |
| `tools/ai/rl/layout-lab-match.mjs` | 布局台外观。`Match`（:104）；自动应答和「机器人买/升级到摆阵前」的 `_runBotEconomy`（:200）；Ready 时抓 layout（:303）；记录/接受/丢弃样本（:336）；跳过战斗 `labSkip`（:363）；同状态重建 `_rebuildTo`（:501）；`labInfo`（:567）。 |
| `tools/ai/rl/layout-lab.mjs` | 启动器；设置测试房和种子；挂 `/__lab/*`；`callMatch`（:110）。 |
| `tools/ai/rl/browser-recorder-resume-check.mjs` | 独立只读子进程，调用 `preflightResume`；启动器通过 `runResumePreflight`（`browser-recorder.mjs:210`）调用。 |
| `tools/ai/rl/bot-unit-score.mjs`、`unit-score-v0.mjs`、`card-prob.mjs` | 购买臂和概率模型。布局台用 `armUnitScoreBuyHook`/`createBotPrepSteps`，录制器用 `shopPickProbabilities`；模型与特征不在本次重构范围内。 |
| `public/js/ui/testConsole.js` | `TestConsole`（:91）、经典 `CommandEditor`；`RecorderDock`（:380）；`LayoutLabDock`（:660）。 |
| `public/js/ui/testDock.js` | Dock 的纯几何：`DOCK_REM`、`dockHome`、`dockObstacles`、`clampDock`、位置存取。三块面板共用它，但它不管理面板状态或拖动逻辑。 |
| `public/js/screens/game.js` | 同时挂三个组件（:261–263）；卡面提示另由 `pub?.recorder === true` 传入（:2183）。 |

### 1.2 真正重复、且已经危险的地方

**第一，虚拟实例转活的收尾逻辑重复了四次，字段多且顺序敏感。** 录制器在回退（`browser-recorder-match.mjs:1357–1385`）和续跑（`:1058–1079`）各写一遍；布局台在 `_rebuildTo`（`layout-lab-match.mjs:530–557`）和首次 `start`（`:612–623`）各写一遍。重复内容包括：把 `sendFn/broadcastFn/onEndFn/opts` 换回来，复制 `clientCombat/verifyMode/botSliceMs/headlessSliceMs`，`sched.resume(now)`，把 `deadline` 按虚拟时钟与墙钟的差平移，重置 `_lastPubAt`/`_pubTimer`，清理 `_lastPriv` 后 `_resync`，再释放旧实例。漏一个字段的表现不是断言失败，而是浏览器收不到后续 public、阶段卡死或主控把结果交给错误的实例。两份外观的委托方法（`DELEGATE`）和属性 getter 也几乎一样。

这里还有一个不能抽错的差异：布局台重建时会把 `_battleSeq` 增加 `epoch * 1000`（`layout-lab-match.mjs:537–538`），让浏览器把重建后的战斗当成新的 `b.start`；录制器不这么做。共享「转活」函数时这个差异必须留在布局台/新驱动里，不能塞进公共函数或删掉。

**第二，确定性原语放错了层，比较策略已经开始漂移。** `PacedScheduler`、`stableStringify`、`canonicalView`、`snapshotState`、`compareCheckpoint` 都在录制器文件里，布局台反向导入。录制器要求 digest 逐字符串相等；布局台 `_rebuildTo` 在 digest 不等时还接受「规范化 view 相等」，并返回 `ok:true, digestOk:false`（`layout-lab-match.mjs:518–524`）。前者是对的严格校验，后者是布局样本的现有行为；重构时共享原语，但不要把两者的比较策略强行统一。另一处可见漂移在布局标签：`snapBoard` 用 `b.id` 生成 `activeBonds`（`layout-lab-match.mjs:75–78`），而 `roundFinal` 用 `b.bondId`；现有样本 `out/layout-lab/lab-1001-1797830040407.jsonl` 的 `activeBonds` 已是 `[null]`。这属于重复实现同一概念后产生的漂移，应记录，不应在纯搬移中顺手改输出。

**第三，控制面与面板各有两份。** 两个启动器都复制了 `callMatch`、`status`、请求监听器改写、JSON 读取和错误包装（`browser-recorder.mjs:585–623,625–726`；`layout-lab.mjs:110–127,129–168`）。客户端 `RecorderDock` 和 `LayoutLabDock` 各自实现定位、拖拽、复位、Escape、轮询和 `fetch`（`testConsole.js:380–639`、`:660–873`），连位置/开关的 localStorage key 都各有一套。动作来自两条 HTTP 前缀，卡面提示又直接从 `ShopCanvas.js:517` 请求 `/__rec/cardprob`；`browser-recorder-control.html` 是录制器动作的第四个入口。

**不能误删的差异：** `replayCore`（精确回放人类意图，只为恢复状态）与布局台 `_driveVirtual`（每个回合重新运行机器人经济并自动答阶段，目标是停在「摆阵前」）语义不同，不应合成一个「通用回放器」。可共享的是时钟、创建影子实例、单步预算、比较原语和转活，不是回放循环。

**还有一个语义冲突：** 录制器的 `attempt` 是「一次真实 Match 启停」（续跑也会新开 attempt，旧 attempt 标 discarded）；布局台的 `attempt` 是「一局里的一个布局样本」（`_lab.attempts`、`id` 从 1 递增）。同一个词在两种 JSONL 中不是同一单位，不能直接让统一 Store 用 `attempt` 当公共主键。下文新 schema 用 `run` 表示前者、`trial` 表示后者。

### 1.3 现有数据格式

| 格式 | 文件 | 单位与关键字段 |
|---|---|---|
| `sp-browser/1` | `<out>/attempts/attempt-NNN.jsonl` + `.manifest.json`，以及 `session.json`、`sessions.jsonl`、`rooms/<code>.json` | `attempt`=一次 Match 实例；`branch`=同一实例内的回退分支。行 kind：`intent`、`checkpoint`、`roundFinal`、`rollback`、`rollback-failed`、`resume`、`abandon`。intent 含 `step`（仅保留路径）、`msg`、`accepted`、`replayable`、digest、state、可选 obs；checkpoint/roundFinal 见 `browser-recorder-match.mjs:410–473`。manifest 才有 `discarded/supersededBy/resumedBy/outcome/counts`。 |
| `sp-layout-lab/1` | `<out>/lab-<seed>-<startedAt>.jsonl` | 一个文件对应一次 Match；行里的 `attempt` 是布局样本（trial）。kind：`handover`、`ready`、`result`、`decision`、`attempt`（样本终态，非运行实例）、`rearrange`、`skip`、`test-timers-on`。布局、战果由 `snapBoard`/`summarizeResult` 内联；没有 manifest，也没有 digestAlgo 字段。 |
| 派生文件 | `finals.jsonl`（`export-round-finals.mjs`）等 | 由 `roundFinal`/intent 派生，不是新的源格式，不参与迁移。 |

`obs` 本身是 `sp-obs/1`（`obs.mjs`），卡面概率是 `sp-card-prob/1`（`card-prob.mjs`），都只是 payload，不应纳入 Journal 的公共 envelope。`out/` 被 gitignore，历史产物不能假设在干净检出中存在。

### 1.4 当前入口

HTTP 控制面有两套，共 16 个前缀/子路径：

- `/__rec/`（控制页）、`/__rec/status`、`/__rec/cardprob`、`/__rec/rollback`、`/__rec/player`、`/__rec/seed`、`/__rec/attempts`、`/__rec/resume`、`/__rec/new-match`（及别名 `/__rec/restart`）、`/__rec/shutdown`；另有 `GET /?player=&seed=` 的副作用入口（`browser-recorder.mjs:633`）。
- `/__lab/status`、`/__lab/accept`、`/__lab/rearrange`、`/__lab/skip`、`/__lab/shutdown`；没有 `/__lab/` 页面，`layout-lab.selftest.mjs:135–136` 明确断言这一点，也断言不改游戏页 HTML。
- 测试指令不是 HTTP：走 WebSocket `g.test`（`TestConsole` 和 `CommandEditor`），与 AI 控制动作无关。
- UI 呈现入口：游戏内 `TestConsole`、`RecorderDock`、`LayoutLabDock`、独立 `browser-recorder-control.html`，以及 `ShopCanvas` 的卡面概率提示。共五种，不宣称它们应该合成一个组件。

`TestConsole` 不能随 AI 面板一起搬走：`test/client-static.test.js:1455–1469` 会直接读取 `public/js/ui/testConsole.js` 的源码并检查 `cmd === 'choice'` 到「执行」按钮是否在同一行容器里。搬走经典编辑器会破坏这条现有测试；这不是代码洁癖，是实际护栏。

### 1.5 必须保留的行为契约

以下不是实现细节，而是旧 selftest、回退正确性和未来数据可训练性的前提。搬移时函数行为必须逐字节等价，尤其不能「顺手优化」。

**digest/快照。** `snapshotState` 取人类座位的 `privateView()`、六路 RNG、按 key 排序的 itemDebt、`round/phase/uidSeq/deadline/pool/teamLp/bossPool` 等 extra；digest 是 `sha256(stableStringify({view: canonicalView(view), ...extra}))`。`canonicalView` 只剔除 `stats.dmgDealt`，不剔除其它 stats，也不改落盘 view 中的原值。新算法标记为 `sp-browser/digest-v2-canonical`，`compareCheckpoint` 对新行必须 digest 相等；无标记的旧行必须同时满足规范化 view、summary（若存在）和把 actual 的 dmgDealt 换成 expected 值后重算的旧 digest。续跑只允许把 `view.playerId` 归一为录制时的值再比较（`normalizeResumeSnapshot`），其它字段不能容忍。不要改 `DIGEST_ALGO` 字符串、字段顺序或序列化。

**回合回退（录制器）。** 只支持单人类座位、无 AI 队友、`coop / mode_multi_abyss / act3autochess@V3_1_1`；只在 `PREP` 或 `SP_DRAFT` 可发；目标是 `1..live.round` 且有 checkpoint 的回合。重放只喂 accepted、未 discarded、`round < target` 的意图；`g.emote/g.watch/g.peek/g.unitStats/g.bandFocus/g.pause` 不改变持久状态、跳过但不改变等待状态；前缀出现 `g.autoplay/g.leave/g.test` 就不可重放。失败必须保持 live 实例、不换、不截断保留路径，只写 failed 事件。成功才：校验 digest → 丢弃 target 及以后的行并 `branch++` → 虚拟时钟恢复成真实计时、平移 deadline、重置 public 节流起点 → 用新实例替换 live 并挂新 checkpoint → 释放旧实例 → 给浏览器完整 public/private（`_lastPriv=null` 后 `_resync`）。录制器必须继续严格比较 digest。

**断点续跑（录制器）。** `inspectResumeSource` 要求保留路径 step 连续、目标回合有未丢弃的交互边界 checkpoint、前缀无禁止消息；`prepareResumeAttempt` 还要求一个人类、无 bot 和目标配置匹配。重放按新浏览器座位进行，只有比较时把 playerId 归一；新 attempt 的 playerId 是新会话的。**校验失败不分配新 attempt、不写新文件、不改旧 JSONL**；启动时 preflight 在动端口和任何文件前完成，运行中 `/__rec/resume` 则先跑独立 `browser-recorder-resume-check.mjs` 子进程。成功后旧 manifest 才标 `discarded/supersededBy/resumedBy/resumeRound`，旧 JSONL 必须字节不变；新 attempt 写重新生成的前缀、checkpoint、intent、roundFinal，全部用当前 digest 算法和新 playerId，然后从目标边界继续。`--resume-attempt` 的失败不能让进程静默退回 R1。

**跳过战斗（布局台，未来 short4 复用）。** 只处理 `fields` 中 `cc && !done && mode==='client' && authority===pid` 的 normal 战斗；有 boss/hidden/联防等非 normal 字段就返回 UNSUPPORTED。它不放弃本局，而是沿引擎已有的 `_runOnServer(f,'lab-skip')` 路径，在同一个 BattleSpec 上让服务端同步算完，并立即 `_fieldDone(f)` 让正常结算继续，所以结果走与浏览器报告相同的 `settle → lastResults`。要恢复被临时改掉的 `headlessSliceMs`。按钮只由状态里的可跳过数量驱动，浏览器不能伪造「跳过」。selftest 断言「跳过」与客户端打完的 leaks/killed/layerGainSum/damageDealt 等一致（`layout-lab.selftest.mjs:229–231`）；`summarizeResult` 对 damageDealt 做四舍五入也是这个契约的一部分。

**布局台的接受/重新摆放。** 机器人在每回合 `enterPrep` 之后、第一次 `arrangeSteps` 之前停下；期间临时把座位标成 bot，使 only-bot 的购买/出售规则与 `--arm` 一致，随后必须恢复 `isBot` 和购买 hook。Ready 被接受才产出一个样本；`g.ready(false)` 丢弃未出结果的 pending；进入下一回合隐式接受上一回合。`labRearrange(round)` 重建的是该回合「机器人经济做完、尚未摆阵」的 handover 状态，不是任一回退点；可以重建已接受过的旧回合，已记录样本不删。`labAccept` 只改 pending 的接受标记，不改变对局。状态比较沿用布局台的 digest 优先、规范化 view 兜底，不改它的宽松返回。`g.test` 不进回放历史（`SKIP_TYPES` 包含它），所以玩家用测试面板改过状态后再重建应失败并保留 live，这是已知行为，不能为了「让测试命令也可回放」扩大范围。

**UI 契约。** `TestConsole` 仍只由 `public.test && hostId===me` 可见；`public.recorder`/`public.lab` 在迁移期继续存在；`layout-lab.selftest` 断言游戏页 HTML 不被注入、没有 `/__lab/` 独立页面、`test:true` 与 `lab:true` 同时为真；`testDock.js` 的几何数值和 `test-mode.test.js` 的纯函数测试不改。面板的显示能力只是展示，不能作为服务端授权：真正是否可回退/跳过由 match host 的当前状态决定。

### 1.6 现有 selftest 护栏

| 文件 | 锁住的东西 |
|---|---|
| `browser-recorder.selftest.mjs` | 正常买房/摆人/Ready、R1–R3 的 checkpoint、回退到 R2/R3/R4、回退后公开/私有视图与 digest、分支与 discarded 行、roundFinal 与导出器一致、重启 attempt 编号与旧 manifest、离开和新房间。它还制造 dmgDealt 差 1 的情况，证明新算法能过。 |
| `browser-recorder-digest.selftest.mjs` | 新旧 digest 的正反例：只容忍旧行的 dmgDealt ±1；lp/funds/uidSeq/pool/rng/board 任一变化必须失败；有真实旧 attempt 时离线重放校验。 |
| `browser-recorder-resume.selftest.mjs` | 独立 preflight、缺少 checkpoint 时启动失败且不留 attempt、R11（SP_DRAFT）与 R13（旧算法、dmgDealt 差 1）续跑、新 attempt 的前缀重写、旧 JSONL 字节不变、续跑后还能回退、最终导出与全路径重放。依赖被忽略的 `out/browser-recorder/seed-1022` 夹具。 |
| `browser-recorder-dock.selftest.mjs` | `m.public.recorder` 门、attempt 列表及回合、运行中 `/__rec/resume` 到 R1/R2、非法目标不产生新 attempt。只测协议，不测 Dock DOM。 |
| `browser-recorder-friends.selftest.mjs` | `--host ::`/`0.0.0.0` 下 HTTP/WS、玩家标识、种子轮转/选择/URL、attempt 递增。 |
| `card-prob.selftest.mjs` | 概率和为 1、argmax 等于最高分、与录制 obs 重算一致，且 `public.recorder` 是客户端门。改概率接口时必须继续过。 |
| `layout-lab.selftest.mjs` | 机器人买/升级后停在摆阵前、`public.test` 与 `public.lab` 并存、测试日志关闭、摆阵/Ready/结果、重建同一状态（digestOk）且同一 Match 继续、跳过结果等价、接受/继续/回退到旧回合、机变自动选牌、测试面板改状态不被回放。 |
| `layout-lab-dryrun.mjs` | 无摆阵技能的脚本跑若干回合，用于观察购买/升级节奏；它是使用脚本，不是完整护栏，但不应因接口改动失效。 |
| `test/client-static.test.js`、`test/test-mode.test.js` | 前者锁 TestConsole 源码行结构；后者锁 Dock 几何纯函数。 |

## 2. 目标架构

### 2.1 对「四层」想法的判断

| 提议 | 判断 | 改成什么 |
|---|---|---|
| `Session/Timeline`：seed/version/setup、保留意图、checkpoint、step/rollback/resume/restart/snapshot/digest | **对，且是核心。** | 把它落成「运行时原语 + 每个驱动自己的时间线策略」，不做一个包办所有逻辑的 God Session。回放入口由驱动保留：录制器精确回放；布局台重跑机器人经济和自动应答。 |
| `Driver`：record/lab/short4/eval 四层之一 | **方向对，但别把 Driver 做成运行时插件框架。** | Driver 是「策略配置 + 两个扩展点」：谁决定什么、何时停；实现由 `record` 的既有外观和通用的 `SeatHost` 提供。没有动态注册表、没有 DSL、没有可序列化脚本。 |
| `Store`：统一事件 schema 与 attempts/branches，兼容旧两种 JSONL | **一半对。** 统一读模型、事件词汇、追加/终态工具值得做；**重写旧格式不值得。** | 新驱动只写一个 `sp-ai/1` envelope；旧 `sp-browser/1` 和 `sp-layout-lab/1` 继续由各自写者原样产出，统一读取侧用适配器映射成 `run/trial`。不改旧文件名，不批量转换产物。 |
| 一个通用 Dock，按 capabilities 出按钮 | **外壳值得统一，按钮渲染不值得。** | 一个 `AiLabDock` 入口 + 公共 `DockFrame`（几何、拖拽、位置、轮询、错误）；每个模式仍是显式的面板组件，有各自的 JSX/htm 结构。能力只决定「显不显示」，不生成控件。 |
| 一个 `/__ai/status`、`/__ai/action`，`public.test/lab/recorder` 合成 `public.aiLab` | **`/__ai` 可做薄适配层；合并 `public.test` 错。** | 新路由加在旧路由旁并委托同一处理器，旧路径和旧字段在迁移期保留。`public.aiLab` 是**新增**；`public.test` 留给引擎测试房，不合并。 |

最大的过度设计有两条：**把 Driver 做成新的可扩展层**，以及**为了统一 Store 重写两套已经通过严格回归的数据。** 它们都会把「减少重复」变成「先证明框架正确才能继续用旧工具」。本设计不这么做。

### 2.2 目标模块划分

新增目录 `tools/ai/rl/lab/`（名字只表示 AI 实验基础设施，不进入 `server/`）：

```
tools/ai/rl/lab/
  clock.mjs        PacedScheduler（从 browser-recorder-match.mjs 原样搬出）
  digest.mjs       stableStringify/canonicalView/snapshotState/compareCheckpoint/
                   normalizeResumeSnapshot/compareResumeCheckpoint/DIGEST_ALGO 等
  session.mjs      SessionRuntime：包装生命周期、影子实例、虚拟→真实转活、
                   重同步、释放；以及 Match 外观的委托安装
  seat-host.mjs    createSeatMatch(profile)：从 layout-lab-match.mjs 抽出的
                   「浏览器占一个座位」通用外观（自动应答、购买策略、布局交接、停止）
  battle.mjs       skipAvailability / skipNormalBattle（从 labSkip 抽出）
  journal.mjs      sp-ai/1 的 RunJournal；旧 sp-browser/1、sp-layout-lab/1 的兼容读写
  control.mjs      JSON body、mount/wrap listener、status/action 结果形状；
                   共用 callMatch，不规定每个驱动的路由表
  profiles.mjs     record/layout/short4/eval 的策略常量与组装（纯配置，无 I/O）
```

现有文件在目标状态：

- `browser-recorder-match.mjs` 仍然导出 `Match`，但只保留录制器独有的：记录每条人类意图、roundFinal、rollback/resume、`recInfo`、`recCardProb`。`PacedScheduler`、digest 函数、`AttemptRecorder`、转活块改为从 `lab/` 导入；旧导出名继续 re-export，供现有 selftest、`human-vs-legacy-layout.mjs` 等调用方无感使用。
- `layout-lab-match.mjs` 仍是 `matchModule`，但变成 `export default createSeatMatch(layoutProfile)` 的薄模块；`labInfo/labAccept/labRearrange/labSkip` 中只属于布局样本的部分保留在 profile 绑定的处理函数里。若一次抽完风险大，可先保留类，仅替换转活、调度器、digest 和跳过实现，再逐块收进去。
- `layout-lab.mjs` 保留 CLI 和种子/测试房逻辑；只把 `callMatch`、路由包装、状态信封换成 `lab/control.mjs`。不强行做一个能同时启动录制器和布局台的 `startLabServer`，两者在种子轮转、玩家、远程访问上差异太大，共用启动函数反而会引入钩子迷宫。
- 新驱动：`tools/ai/rl/short4-match.mjs`（`createSeatMatch(short4Profile)`）和 `tools/ai/rl/short4.mjs`（启动器/默认种子）。`eval` 在本次只保留 profile 形状与 Journal 支持，先不承诺实现一个离线评测器；已有 `run-*.mjs` 不改。
- 客户端新增 `public/js/ui/aiLabDock.js`（`AiLabDock`、`DockFrame`、状态轮询 hook）和 `public/js/ui/aiLab/{recordPanel,layoutPanel,short4Panel}.js`。`testConsole.js` 中 `TestConsole` 与 `CommandEditor` 原样留下；把 `RecorderDock`/`LayoutLabDock` 的函数体搬到新文件，`game.js` 改导入新文件（若保留旧导入路径，可让 `testConsole.js` 只留 re-export）。`game.js` 把 AI 的两个挂载合成 `<AiLabDock />`，`TestConsole` 的挂载保留。旧 localStorage 位置 key 按模式保留，避免升级后所有面板跳回默认位置。

### 2.3 关键接口

下面是拟新增的接口形状；已有函数名保持原样，新名字明确标为设计。

**时钟与 digest（原样搬移，不重写）**

```js
// lab/clock.mjs
export class PacedScheduler { /* 现有方法 now/setTimeout/advanceTo/resume/dispose 等不变 */ }

// lab/digest.mjs
export function stableStringify(value) {}
export function canonicalView(view) {}
export function snapshotState(m, ps) {}
export function compareCheckpoint(expected, actual) {}
export function normalizeResumeSnapshot(snap, recordedPlayerId) {}
export function compareResumeCheckpoint(expected, actual, recordedPlayerId) {}
export const DIGEST_ALGO = 'sp-browser/digest-v2-canonical';
```

`browser-recorder-match.mjs` 的旧 import 路径全部 re-export；`layout-lab-match.mjs` 改为直接从 `lab/` 导入。`SKIP_TYPES`/`FORBID_TYPES` 不是纯粹的基础设施：录制器的两个集合适用于「精确回放」，布局台的集合还包含 `g.test/g.autoplay`。它们留在各自驱动，不放进 `digest.mjs`。

**SessionRuntime：只接管「活的 Match」这一段**

```js
// 设计接口，不是现有导出
export class SessionRuntime {
  constructor(opts, {
    marker = null,        // 例如 { recorder: true } 或 { lab: true }；只加在 publicView 上
    hooks = {},           // afterEnterPrep / afterEnterSpDraft / afterSettle / afterSettleTimer
    onEnd = null,
    onHookError = null,
  });

  // 创建同 opts 的影子 InnerMatch；默认虚拟时钟、服务端跑战斗、不发送。
  // 返回 { inner, sched }；驱动可以用 beforeStart 风格的 hook 包装它。
  newShadow({ clientCombat = false, silent = true, now = Date.now } = {}) {}

  // 给某个 inner 安装 marker、hooks 和一次性的包装；对同一个 inner 幂等。
  attach(inner) {}

  // 只做「校验已经通过之后」的转活：保存旧实例的 clientCombat/verify 等运行档位，
  // sched.resume(now)，平移 deadline，重置 _lastPubAt/_pubTimer，接回回调，
  // 补发 public/private，最后释放旧实例。绝不比较 digest，也绝不改 journal。
  adopt({ inner, sched, resyncSeat = null, now = Date.now }) {}

  resync(ps) {}
  dispose() {}
}
```

`adopt` 不碰 `_battleSeq`、不决定 `branch++`、不决定驱动是否启用客户端战斗，也不调用 `finish`；它只恢复旧实例的 `clientCombat/verify` 等运行档位。这些仍由调用方负责；这样录制器回退和布局台重建不会因为共用函数而被强行同化。`attach` 负责的是现在两处 `_hook` 都在做的「包 publicView、包 enterPrep/enterSpDraft、出错不影响引擎」。注意 `onEnd` 必须在创建影子实例时就传入同一个包装，因为 `opts.onEnd` 会被引擎保存；不在 `adopt` 时才补。

**SeatHost：布局台和 short4 共用的外观**

```js
// 设计接口
export function createSeatMatch(profile) { /* returns class Match */ }

// profile 字段是可执行的策略对象，不是从 URL/JSON 解析的字符串 DSL
{
  id: 'layout' | 'short4' | 'eval',
  marker: { lab: true } | { recorder: true } | null, // 旧 public 标记；public.aiLab 由宿主机另外生成
  auto: { info: true, band: 'band_bonus', diySlots: [], spCard: 'legacy-bot' },
  economy: null | { kind: 'unit-score', arm: 'chess', stopAt: 'before-arrange' | 'before-upgrade' },
  arrange: 'human' | 'bot',
  battle: 'browser' | 'server' | 'browser-or-skip',
  layoutLabel: true | false,
  accept: boolean,          // 是否产出 trial 并等待接受
  stopAfterSettle: null | 4,
  capabilities: ['accept','rearrange','skip'],
}
```

`createSeatMatch` 从 `layout-lab-match.mjs` 的既有逻辑抽出，但把「买/升级到哪」和「是否记录 trial」作为分支，而不是用一堆 if 复制类。第一版只需要两个实例：layout（`economy.stopAt:'before-arrange'`、`arrange:'human'`、`accept:true`）和 short4（`economy:null`、`arrange:'human'`、`accept:false`、`stopAfterSettle:4`）。`eval` 的 `arrange:'bot'`、`battle:'server'` 先只保证能表达，不在这次实现。

这里不主张把 `SeatHost` 的购买策略做成通用「AI 动作总线」。它有明确职责：真人占一个座位，其余动作由 profile 决定；购买臂仍然是 `bot-unit-score.mjs`/`bot.js` 的现有函数。

**Journal：新写入一个 envelope，旧读取两种适配**

新驱动写 `sp-ai/1`，仍是一 run 一个文件，便于回退和崩溃标记：

```js
// <out>/runs/run-NNN.jsonl + run-NNN.manifest.json
// 每一行都有同一个 envelope；kind 决定 payload；seq 是文件内单调行号。
{
  schema: 'sp-ai/1',
  sessionId: '…', runId: 3, seq: 17, at: 179…, kind: 'intent',
  // payload 按 kind，字段语义沿用现有种类，不改 digest/obs 的算法
}
```

首批 kind 只保留必要集合：`run`（seed/version/setup/profile/policies）、`checkpoint`、`intent`、`trial`（取代旧布局台 `ready`）、`result`、`decision`、`skip`、`rollback`、`resume`、`stop`、`run-end`。`runId` 对应旧录制的 attempt；`trialId` 对应旧布局台的 attempt；`branch` 只在支持回退的驱动里有意义，布局台的同状态重建不增加 branch。`run-end.status` 至少区分 `ended`（引擎自然结束）、`stopped`（驱动停止条件）、`aborted`（收尾/进程死掉），`outcome.reason` 不被当成胜利。manifest 只放索引和终态摘要，不能成为 replay 的输入。

旧格式不换壳：

```js
// 设计接口
export function readJournal(outDir) {}
// 自动识别：
//  sp-browser/1  -> { unit:'run', runId: attempt, trialId:null, rows }
//  sp-layout-lab/1 -> { unit:'file', runId:null, trialId:attempt, rows }
//  sp-ai/1       -> 直接读
export function openRunJournal({ outDir, profile, meta }) {}
```

`AttemptRecorder` 可以搬进 `journal.mjs` 做共享的「追加、rewrite、manifest 原子写、尾部半行容错」，但它**仍然写 `sp-browser/1`**；布局台现有写者仍写 `sp-layout-lab/1`。只有 `short4`/`eval` 的新写者使用 `sp-ai/1`。这是有意的：两套旧格式被大量断言按行核对，而且字段名字已经是训练/导出脚本的输入；为了整齐改名只会制造一次没有收益的数据迁移。统一发生在读模型：消费者拿到的语义都是 `run/trial/checkpoint/intent/result/decision`，不再关心旧字段的歧义。

**跳过战斗与能力**

```js
// lab/battle.mjs
export function skipAvailability(inner, pid) {
  // 返回 { available, other:[kind...], done }，与现有 labInfo.skip 同口径
}
export function skipNormalBattle(inner, pid) {
  // 仅 normal / client / authority===pid；同步跑完同一个 BattleSpec，
  // 调 _fieldDone 让正常结算继续；返回 { ok, skipped, ms, fields, ... }
}
```

`labSkip` 只剩一层「调用 `skipNormalBattle` → 写 journal/status」。short4 用同一个函数，不复制引擎接管代码。`skipAvailability` 只用于展示；动作实现再检查一次。

**控制读模型和公共标记**

旧 HTTP 路由继续存在，新加一个薄层：

```js
// lab/control.mjs
export async function callMatch(roomGetter, method, args) {}

// 新的公共标记（保持旧键并存）
public.aiLab = {
  schema: 'sp-ai-public/1',
  mode: 'record' | 'layout' | 'short4' | 'eval',
  actions: ['seed','restart','rollback','resume','cardprob'], // 静态可选性，仅展示
};

// GET /__ai/status → 运行时能力，服务端计算
{
  schema: 'sp-ai-status/1', mode, sessionId, seed, outDir,
  live: { runId, seed, round, phase, ended, lineage },
  timeline: { checkpoints: [{ round, phase }] },
  can: { rollback: false, resume: true, accept: false, skip: { available: 2, other: [] } },
  completed: null | { reason: 'round-limit', afterRound: 4 },
}

// POST /__ai/action { action:'rollback', args:{ round:2 } }
// → { ok:true, ... } 或旧形状 { error:'BAD_TARGET', detail:'…' }
```

`public.aiLab` 只是「此局由哪个驱动启动、UI 可显示哪些控件」的标记；`can` 仍是状态查询。服务端对每个 action 重新校验模式、阶段和座位，不能因为 `actions` 来自浏览器就信任。`/__ai/action` 只是把 action 名映射到现有方法（`rollbackToRound`、`recCardProb`、`labAccept`、`skipNormalBattle` 对应的 host 方法等）；旧 `/__rec/*`、`/__lab/*` 保留为别名/原路由，不先删旧测试依赖的路径。权限模型不在这次重构里改变：`--host` 暴露到什么网络仍由用户决定，新入口不得比旧入口更宽。

### 2.4 数据流

```
真实浏览器 g.* ──► facade.handle
                     ├─ 是否记录/试次采样（驱动）
                     ├─ InnerMatch.handle（真正改状态）
                     └─ checkpoint/enter 边界 hook、settle/result hook
                         └─ Journal（旧格式或 sp-ai/1）+ status
browser ◄── public/private/_resync ── SessionRuntime

校验/重建：newShadow（虚拟 PacedScheduler）
  → 驱动自己的回放/自动步进（不进共享层）
  → compareCheckpoint / 布局台比较
  → 失败：dispose 影子，live 不动
  → 成功：SessionRuntime.adopt（真实计时器、deadline、重同步）
```

## 3. 模式即配置

### 3.1 四个 profile

| | record | layout | short4 | eval（本次只设计） |
|---|---|---|---|---|
| INFO/BAND/DIY/机变 | 真人 | bot 自动（`band_bonus`、`g.diyBring []`、`pickCard`） | bot 自动，沿用 layout 的默认；真人不被这些阶段阻塞 | bot/指定策略 |
| 买/卖/刷新 | 真人 | bot（unit-score，`arm:chess`） | **真人**，用现有商店与 `g.*` | bot/策略 |
| 升级 | 真人 | bot（生成器会执行 `levelUp`） | **真人**（现有商店升级按钮/快捷键，发送 `g.levelUp`） | bot/策略 |
| 布局/装备/Ready | 真人 | 真人（`arrangeSteps` 停在第一次调用前） | 真人 | bot/策略 |
| 战斗 | 浏览器 | 浏览器；可用服务端接管跳过 | 浏览器；可用服务端接管跳过 | 服务端无头 |
| 停止 | 引擎自然结束 / 用户重开 | 不自动停；接受后继续，直到引擎结束 | 第 4 回合结算完成后，不进入 R5 | 第 N 回合结算后或自然结束 |
| UI capabilities | seed、restart、rollback、resume、cardprob | accept、rearrange、skip | skip、restart、seed（首版不做 rollback/resume） | 无 |
| 数据 | `sp-browser/1` 原样 | `sp-layout-lab/1` 原样 | `sp-ai/1` | `sp-ai/1`（未来） |

说明：

- **record 不是 layout 的一个配置分支。** 它的历史是完整的人类意图，需要严格 digest、roundFinal、续跑时重写前缀；这些不放进 `SeatHost`。record 只用共享的 clock/digest/session/journal/control/Dock。
- **layout 的 `buy` 和 `upgrade` 都归 bot。** `createBotPrepSteps` 的顺序是 takeOffers → sellJunk → fillOnly buy → levelUp → buy/refresh → spare levelUp → planSpend → arrange；layout 的 `arrangeSteps` 生成器永远停住，所以机器人已经买过也升级过，真人只接管摆阵及之后。不要在重构中把 `levelUp` 变成人类步骤，除非同时改 layout 的 selftest 和它采集的样本含义。
- **short4 首版真人控制全部经济。** 这样「可选升级」是真正的选择，不依赖机器人给玩家剩余资金；只用现有 `public/js/ui/gameActions.js` 的 `levelUp` / 商店控件，不需要新增升级弹窗，也不复制购买逻辑。若以后要「机器人先买、只把升级留给真人」，那是新的购买策略，必须确保给玩家留下升级资金并用测试定义；不属于此次首版。
- **short4 不记录布局样本的接受/重新摆放。** 它可以记 `run`、意图、checkpoint、结果和 `skip`，但不产出 layout 的训练标签，也不暴露 `accept/rearrange`。以后若要把 short4 当布局采集来源，再打开 `accept:true`，而不是先合进去。

### 3.2 short4 的具体流程

1. 启动器沿用 `layout-lab` 的方式，用真实引擎 + 自定义 `matchHost.matchModule` 启动 `short4-match.mjs`；建一个真人座位的房间。测试房不是这个驱动的必要条件，它只决定要不要附带 `TestConsole`。非经济的阶段自动答（`g.infoReady`、`g.band` 复奏、`g.diyBring []`、机变 `pickCard`），并且只做现有 layout 已做的那些动作。
2. PREP 不由机器人碰商店。真人正常买/卖/刷新/升级（`g.levelUp` 走既有引擎），摆阵并 Ready；`handle` 记录意图，但不生成 trial。若需要检查点，只在 PREP/SP_DRAFT 边界取快照；是否把 short4 的 checkpoint 当可回退目标，首版不开放。
3. Ready 后照常走浏览器战斗；`skipNormalBattle` 可用时 `/__ai/action {action:'skip'}` 或 Dock 的「跳过战斗」让同一份 BattleSpec 在服务端算完。跳过与实打都通过 `settle` 收尾，结果记录同一口径；不对 boss/hidden/联防承诺跳过。
4. 第 4 回合的结算结果写入后，包住 `afterSettle`：条件满足就写 `stop {reason:'round-limit', afterRound:4}`、把 runtime 标记 `completed`，**不调用原 `afterSettle`，因此不执行 `startRound(5)`**。也不调用 `Match.finish({victory:true})` 伪造胜利，不碰奖励、段位或 `m.result` 的结算规则。对局停在 SETTLE；Dock 状态显示「4 回合完成」，提供「重开/换种子」，由启动器走现有的终止旧局 + 新开流程。
5. 真要在游戏里把它做成玩家可选择的正式短局（结算界面、奖励、房间选项、匹配规则、数据/图鉴兼容），需要引擎模式元数据和正式结算定义；那是另一个产品改动，不是本次工具重构的配置项。本文给的是工具房里的 short4 driver。

这里「停止」的判定点是结算之后而不是 `startRound(5)` 之后：结果必须已经能从 `lastResults` 取到，但 R5 的 prep 不能开始（否则商店/刷新已经抽了 RNG，再停就晚了）。这个时机由 `SeatHost` 的定时器包装统一提供，驱动只在 profile 里给 `stopAfterSettle:4`。

## 4. 迁移步骤

原则：每一步都保留旧路径和旧产物的可读性；先加新模块和 re-export，再改调用方，不同时改数据格式和运行时行为。每一步结束都应能跑通对应的旧 selftest；第 7 步还要跑新驱动的 selftest。验证命令（按受影响范围选；有本地夹具时才跑依赖 `out/` 的两项）：

```text
node tools/ai/rl/browser-recorder-digest.selftest.mjs --no-replay
node tools/ai/rl/browser-recorder.selftest.mjs
node tools/ai/rl/browser-recorder-dock.selftest.mjs
node tools/ai/rl/card-prob.selftest.mjs
node tools/ai/rl/layout-lab.selftest.mjs
node tools/ai/rl/browser-recorder-friends.selftest.mjs
node tools/ai/rl/browser-recorder-resume.selftest.mjs   # 需要 out/browser-recorder/seed-1022 夹具
node --test test/client-static.test.js test/test-mode.test.js
```

| 步 | 改动 | 旧护栏/验收 | 回滚 | 量级 |
|---|---|---|---|---|
| 1 | 新建 `lab/clock.mjs`、`lab/digest.mjs`，原样移动 `PacedScheduler` 和 digest/快照族；`browser-recorder-match.mjs` 只 import 并 re-export 旧名；`layout-lab-match.mjs`、`human-vs-legacy-layout.mjs` 改导入新模块。先不动任何逻辑、字段、JSONL。 | digest selftest（先 `--no-replay`）、layout selftest；`node --check` 新模块；确认旧导入名仍可用。 | 调用方改回旧文件导入即可，这一步无数据变化。 | 小 |
| 2 | 新建 `lab/session.mjs`。先搬 `attach` 的 publicView/hook 包装与 `DELEGATE`/getter 安装；再把四处虚拟→真实收尾（录制器回退、录制器续跑、布局台 `start`/`_rebuildTo`）改为调用 `adopt`。保持 `_battleSeq` 仅布局台处理，保持 `rollbackToRound` 的严格比较和布局台的宽松比较。 | 录制器、续跑（或至少 dock 续跑 + 本地 resume 夹具）、布局台 selftest；手工看回退后 public/private 和定时器继续；布局台重复「重新摆放」后仍能进入下一战斗。 | 迁移期间保留旧收尾代码的调用路径，验证后再删；发现问题即切回旧路径，无格式回滚。 | 中 |
| 3 | 新建 `lab/battle.mjs`，从 `layout-lab-match.mjs` 抽出 `skipAvailability`/`skipNormalBattle`（或只抽 `labSkip` 的实际执行部分，状态返回先留）。布局台 `labSkip` 调它；short4 后续复用。 | layout selftest 中「同结果」「只接受 normal」「无进度时拒绝」部分，特别检查跳过与客户端打完的结果相等。 | 布局台恢复原方法体；不改引擎，无状态迁移。 | 小 |
| 4 | 新建 `lab/journal.mjs`：先搬 `AttemptRecorder` 及原子写/尾部半行工具，供录制器 import；record 仍写 `sp-browser/1`。新增 `RunJournal` 写 `sp-ai/1`（`runs/run-NNN.jsonl` + manifest）和只读的 `readJournal` 适配。旧的 lab 写者先不动。 | 录制器、续跑断言旧 JSONL 的字段和字节行为；新增一个纯函数的 journal 读写测试，覆盖旧两格式映射到 `run/trial` 和新 run 的终态；不要为了测试去转换现有 out 目录。 | 不启用新写者；删除/回退 `RunJournal` 的调用点，旧格式完全不受影响。 | 中 |
| 5 | 新建 `lab/control.mjs`，抽出 `callMatch`、JSON/body、监听器包装和新 status 形状。录制器/布局台先只换这些辅助函数，保留原路由表；生成 `public.aiLab` 并由状态接口给出 `can`，旧的 `public.test/recorder/lab` 一个都不删。`cardprob` 门可以先继续用旧标记。 | `/__rec/*`、`/__lab/*` 全部旧 selftest（含 friends、dock、layout）；新增对 `/__ai/status` 的最小协议断言；确认普通对局没有 `public.aiLab`、测试房行为不变。 | 旧路由仍可直接指向原处理器；`aiLab` 是新增字段，删掉它/新路由不影响旧流程。 | 中 |
| 6 | 客户端提取 `AiLabDock`/`DockFrame`：先让现有 `RecorderDock` 与 `LayoutLabDock` 共用几何/拖动/复位/轮询外壳，保留各自面板 HTML、旧 data-testid、旧 localStorage key、旧 `/__rec`、`/__lab` 请求；再把 `game.js` 中这两个 AI 挂载合成一个入口，`TestConsole` 的挂载保留。`TestConsole` 和 `CommandEditor` 不搬，`testDock.js` 数值不改。 | 手工在普通对局、测试房、`?lab=1`、远程采集页各看一次：显示条件、按钮动作、可拖动/复位、Escape、结果浮层；`test/client-static.test.js` 与 `test/test-mode.test.js` 继续过；旧 `/__lab/` 404 不变。Dock 无 DOM 自动化，不硬造一套 Preact 测试框架。 | 保留旧两个组件文件/导出，`game.js` 一行切回；位置 key 不丢。 | 中 |
| 7 | 加 `short4`：用 `createSeatMatch(short4Profile)` 实现 `tools/ai/rl/short4-match.mjs`，启动器复用 control/Journal/Dock；按第 3.2 节跑通「真人买/升级/摆阵 → 战斗 → 可选跳过 → R4 结算停止」。新增一个基于 ws 的 `short4.selftest.mjs`（不要求真浏览器），断言：R1–R4 均可操作、g.levelUp 被真人意图接受并改变等级、跳过与实打同结果、R4 后没有 R5 PREP、重启生成新 run。 | 新 selftest；同时回归 layout、recorder、control 的旧 selftest，证明新消费者没有改旧驱动。 | short4 是可选启动器，不影响旧工具；删新驱动/入口即可回滚，不迁移任何旧数据。 | 中 |

**风险与处理。**

1. **计时器/实例替换是最高风险。** `adopt` 漏掉 `_lastPubAt`、`_pubTimer`、deadline 或 `_lastPriv` 会导致「逻辑正确但浏览器不动」。所以第 2 步必须先只做等价搬移，并以真实续跑路径和布局台的连续多回合测试为准；不要在第 2 步顺便改比较策略或增加新驱动。
2. **不要把布局台的 `_battleSeq` 修进公共函数。** 录制器不需要这个偏移；布局台依赖它让浏览器将重建后的战斗视为新的 `b.start`。它是 `adopt` 调用前的驱动行为，selftest 必须覆盖「重建后再次 Ready 仍能完成战斗」。
3. **digest 有两种合法比较策略。** 共享函数不等于统一调用方式。录制器严格 digest，布局台保留 digest 优先 + canonical view 兜底；改其中任何一个都要单独写行为变更说明和回归，不混入搬移。
4. **旧数据不能碰。** `resume` 的要求包括旧 attempt JSONL 字节不变、失败不产生新 attempt；`rewrite`/补 manifest 的代码要留在原驱动并先过 selftest。Journal 读取旧目录应是只读的，不自动「升级」旧文件。
5. **UI 门是安全问题不是样式问题。** `public.aiLab` 只由 match host 注入，不能从 URL/客户端消息设置；`/__ai/action` 只接受该运行时允许的动作。保持当前 bind 语义，不把新入口加到更广的接口上；本次不另造鉴权系统，也不允许新 action 绕过旧路由已有的校验。
6. **不要把测试面板变成 AI 控制台。** `public.test`、`g.test`、`TestConsole` 的源码形状和现有静态测试保持不变。若未来确实要让测试指令进入回放，那要单独定义可审计/可重放的语义，不能用「统一 Dock」当理由。

## 5. 不做什么（非目标）

- 不改 `server/sim/**`、`server/match/**` 的玩法、平衡、奖励、段位、随机数或确定性规则；不新增模式元数据、房间选项或正式短局结算。`short4` 首版只是工具房驱动。
- 不把四类驱动的回放算法统一。录制器重放人类意图；布局台和 short4 的机器人经济/自动应答是另一种重建，必须各自可读、可测。
- 不重写现有 `sp-browser/1`、`sp-layout-lab/1` JSONL，不迁移、不批量重命名、不删除旧产物；不为统一 schema 造转换脚本。
- 不把 `TestConsole`/`g.test` 并入 AI Dock，不删除测试房或把 `public.test` 改为由 `public.aiLab` 代替。
- 不统一 `browser-recorder-control.html` 的控制页与游戏内 Dock 的信息架构；控制页保留，Dock 只共享实现外壳。
- 不做通用模型/训练管线、obs 编码、卡面概率模型、`rebuild-battles`、`human-vs-legacy-layout`、`unit-score` 的改造；它们继续作为调用方或策略。`eval` 只定义接口，不在本次新增离线评测器。
- 不引入依赖、构建器、服务器框架、动态插件注册；不新增网络访问，不改变远程好友采集的 host/端口语义，不扩建一套权限系统。

## 6. 工作量粗估

单位是熟悉该代码的单个工程师的净工作日，包含搬移后的针对性回归，不含等待评审。大小是相对本仓库的尺度，不是承诺。

| 步骤 | 粗估 |
|---|---|
| 1. clock + digest 搬移与 re-export | 小（约 0.5 天） |
| 2. SessionRuntime（含三处转活替换、真实续跑验证） | 中（约 1.5–2 天） |
| 3. skip 抽取 | 小（约 0.25–0.5 天） |
| 4. Journal 工具与旧格式兼容适配（不改旧写入） | 中（约 1–1.5 天） |
| 5. control/`public.aiLab` 兼容层 | 中（约 1 天） |
| 6. Dock 外壳与两套旧面板迁移 | 中（约 1 天） |
| 7. short4 首个新消费者 + selftest | 中（约 1.5–2 天） |

**总计约 6–8.5 人日，属于中等规模。** 如果只做最痛的运行时/跳过/控制抽离（步骤 1–3、5），不合并旧 Dock、不写 `sp-ai/1`、不落 short4，约 3–4 人日，且已能阻止新驱动复制最危险的转活与跳过逻辑。步骤 4、6 是对未来可维护性的投资，不是让现有录制器继续工作的前置条件；若排期紧，先做 1–3，保留 Record/Layout 当前的文件格式和面板，等第二个需要 layout-like 的驱动再继续。这一步的优先级判断本身就是本次重构的范围控制：**先消灭会出错的重复，再整理不容易出错的重复。**
