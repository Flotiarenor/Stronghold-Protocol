# 人机同种子对照：coop1:ABYSS 的 legacy 种子套件（机器部分）

本文件记录 `coop1:ABYSS`（团队模拟 / 同盟模拟，单座位，终极难度）legacy 种子的实测结果、机器部分产出和
给真人的用法建议。**这里所有数字都来自本机实跑**（i9-13900KF、Node v24.22.3、Windows 11、2026-12-21），
不是估计。本次只新增了 `tools/ai/rl/` 下的文件，没有修改 `server/**`、`tools/botbench.mjs`、既有 NOTES/数据/py，
没有做 git、没有装依赖、没有联网。

## 0. 结论先行

| 项 | 实测 |
|---|---|
| botbench 能否跑 `coop1:ABYSS` | **能**。`node tools/botbench.mjs --configs coop1:ABYSS …` 直接跑完，退出码 0，`errors=0`，`--json` 输出可用（标准 botbench 记录数组） |
| 格式验证 | seed 1001–1004 共 4 场（`--jobs 4`）：1 胜 3 负、errors 0、墙钟 **15.13 s** |
| 种子集合 | **60 个**：`seed 1001..1060` 连续（按任务建议从 1001 起；未按结果挑种子） |
| legacy 胜负 | **6 胜 / 54 负 = 10.00 %**；Wilson 95 % CI 4.7 %–20.1 % |
| 胜的种子 | 1003, 1008, 1030, 1032, 1033, 1040 |
| roundsPassed | 均值 **10.80**，中位 11，p25 9 / p75 13，范围 7–14；直方图 7:4, 8:7, 9:6, 10:12, 11:6, 12:7, 13:12, 14:6 |
| lpLeft | 均值 **3.88**，中位 0；胜局均值 13.33（3–24） |
| 最终攻势 | 18 / 60 进入第 14 回合：6 胜 + 12 个 `roundsPassed=13`、`lpLeft` 3–25 的最终攻势失利；其余 42 个第 13 回合前阵亡（`lpLeft=0`）；隐秘核心 0 局 |
| 一轮墙钟 | **56.78 s** 跑完 60 场（`--jobs 12`，含 Node 启动与 worker 启动） |
| 原始数据 | `tools/ai/rl/out/human-seeds/legacy-coop1-abyss.json`（botbench `--json` 直接写出，60 条，343,560 字节） |
| 清单 | `tools/ai/rl/out/human-seeds/seeds.md`（每个种子一行：胜负、轮次、LP、band、stage/boss 与关键统计） |

**真人部分的一个前置事实**：普通启动方式（`npm start` / `node server/index.js`）和网页界面没有种子输入，
大厅每局由 `Lobby.seedFn` 抽种子（默认 `randomInt(2**32)`）。要打清单里的固定种子，启动服务时必须固定
`seedFn`，并且版本必须是 `act2autochess`（第二期下半）——见 §6。否则真人拿到的是随机种子，无法与这张表配对。

## 1. 确认 `coop1:ABYSS` 能通过 botbench 跑

### 1.1 格式验证（4 个种子）

命令（先建目录后的第一次真实运行）：

```powershell
node tools/botbench.mjs --configs coop1:ABYSS --seeds 4 --seed 1001 --jobs 4 `
  --json tools/ai/rl/out/human-seeds/_smoke.json
```

- 4 场全部完成，退出码 0，`errors=0`，`--json` 产出 4 条记录；stderr 的逐场行：
  - seed 1001：loss，rounds 13，lp 25，9061 ms
  - seed 1002：loss，rounds 12，lp 0，6701 ms
  - seed 1003：**WIN**，rounds 14，lp 7，9808 ms
  - seed 1004：loss，rounds 13，lp 7，13846 ms
- 1 胜 3 负；整条命令墙钟 **15.13 s**（`--jobs 4`，`--rehearsal` 未传 = 默认 6）。
- stdout 是 botbench 的正常表格（outcome 汇总、轮次泄漏、悬赏标定、prep/机变计时等）；完整输出见
  `tools/ai/rl/out/human-seeds/_smoke.log`。

记录结构（每条 `--json` 记录）：顶层
`config, botStrategy, seed, stageId, bossId, preps, economy, picks, rounds, bounties, strategyMetrics, ms, errors,
victory, roundsPassed, hidden, bossRound, lpLeft, players`。因为用的就是默认版本 `act2autochess`（`toolVersion`
=== `DEFAULT_VERSION`），记录里不写 `version` 字段（botbench 只在非默认版本时写）。`rounds[]` 每行有
`round`、`players.ai_0` 的 `lp/alive/level/units/bonds/tiers/layers/value/elites/items/lost/killed/total/leaks/
bountyLeaks/bountyKeys`；`players[0]` 有 `pid/band/rounds/merges/spent`；`strategyMetrics[0]` 有
`seat/strategy/survivalRound/roundsPassed/finalLP/damageDealt/leaderDamage/wins/external`。`--json` 可直接使用，
最终文件就是 botbench 的原始数组，未做二次加工。

### 1.2 全量运行

```powershell
node tools/botbench.mjs --configs coop1:ABYSS --seeds 60 --seed 1001 --jobs 12 `
  --json tools/ai/rl/out/human-seeds/legacy-coop1-abyss.json
```

- 退出码 0；60 条记录按 seed 1001..1060 升序；逐条 `errors=0`，无 `errorMessages`，无 `matchErrors`。
- 墙钟（`Stopwatch` 包住整条 node 命令）**56.78 s**，含 Node 启动、数据加载和 12 个 worker 的启动。
- 固定项：`--configs coop1:ABYSS`；`--seeds 60`；`--seed 1001`；`--jobs 12`；`--bot` 未传（= `legacy`）；
  `--rehearsal` 未传（= `Match` 默认 6，`server/match/Match.js` 的 `BOT_REHEARSAL_DEFAULT = 6`）；
  `--version` 未传（= `act2autochess`）；没有设置 `SP_BOT_STRATEGY*` 等环境变量；无插件。
- `--jobs` 只影响吞吐、不影响结果（botbench 头部说明；本套件的实证见 §5）；botbench 把 jobs 夹在 1–16。

## 2. 种子选择

- **60 个，seed 1001..1060 连续**。理由：任务建议从 1001 起连续；一条命令可复现；没有按胜负或任何结果做筛选，
  避免选择偏差。seed 1..20 已用于 `baseline.json`（solo:FUNNY / solo:ABYSS），这里不沿用。
- 每个种子的 `stageId` / `bossId` 都是该种子和版本下的抽取结果，分布在 7 张地图和 7 个首领上（见
  `seeds.md` 第 4 节每一行的 `stageId` / `bossId`）；`bossRound` 恒为 14。

## 3. 全量实测结果（60 场）

### 3.1 结果与轮次

| 指标 | 实测值 |
|---|---|
| 场数 / 胜 / 负 | 60 / **6** / **54**（10.00 %）；Wilson 95 % CI（z=1.96）4.7 %–20.1 % |
| 胜的种子 | 1003（LP 7）、1008（LP 19）、1030（LP 24）、1032（LP 8）、1033（LP 3）、1040（LP 19） |
| roundsPassed 均值 / 中位 | 10.80 / 11；p25 9 / p75 13；最小 7 / 最大 14 |
| roundsPassed 直方图 | 7:4 · 8:7 · 9:6 · 10:12 · 11:6 · 12:7 · 13:12 · 14:6 |
| lpLeft 均值 / 中位 / 范围 | 3.88 / 0 / 0–25 |
| 胜局 lpLeft | 均值 13.33，范围 3–24 |
| 到第 14 回合（roundsPassed ≥ bossRound−1 = 13） | 18 / 60（30 %）：6 胜 + 12 负 |
| 最终攻势失利（负、roundsPassed=13、lpLeft>0） | 12：1001(25) 1005(23) 1059(22) 1039(17) 1055(16) 1046(14) 1052(12) 1004(7) 1038(7) 1035(4) 1015(3) 1041(3)（括号 = lpLeft） |
| 第 13 回合前阵亡（负、lpLeft=0） | 42；死亡回合（survivalRound）= roundsPassed+1：R8 4 个、R9 7 个、R10 6 个、R11 12 个、R12 6 个、R13 7 个 |
| hidden（进隐秘核心） | 0 |
| errors | 0（60 条逐条检查） |

说明：`roundsPassed` 是 botbench 顶层的“通过回合数”。输掉最终攻势的 12 局 `roundsPassed=13`，但顶层
`lpLeft` 仍有 3–25（botbench 头部定义：终局存活者的 LP；日志行也打 `lp 25` 等），`victory=false`。
不要把 `lpLeft > 0` 误读成胜利。`strategyMetrics[0].finalLP` 在这些败局里是 0，与顶层 `lpLeft` 不是同一个量；
本套件结果表统一用顶层 `lpLeft`。

### 3.2 其它关键统计（全量均值 / 范围，来自同一 JSON）

| 指标 | 实测 |
|---|---|
| 累计漏怪 / 场（各回合 `leaks` 之和） | 均值 **47.00**，中位 45，范围 2–95 |
| 悬赏卡 / 场（`bounties.length`） | 合计 144，均值 2.40；`bountyLeaks` 合计 5 |
| merges / 场（`players[0].merges`） | 均值 4.22 |
| spent / 场（`players[0].spent`） | 均值 114.60，范围 62–155 |
| damageDealt / 场（`strategyMetrics[0].damageDealt`） | 均值 4,523,227 |
| leaderDamage / 场（`strategyMetrics[0].leaderDamage`） | 均值 685,227 |
| 最后一次 `alive && units>0` 快照的棋盘价值 | 均值 37.52；Σ羁绊层 均值 6.08；部署数 均值 7.97；商店等级 均值 4.82 |
| band 选择 | `band_sarkazb` 31/60（仅 1 胜）；其余 29 局分散在 13 个 band，其中 5 个 band 各 1 胜（amiya、ioleta、quintus、malkie、qalaisa） |

`seeds.md` 第 5 节给出每个 seed 的：快照回合、棋盘价值、部署、Σ羁绊层、商店等级、累计漏怪、悬赏卡、merges、
spent、damageDealt、leaderDamage。快照取“最后一条 `alive && units>0` 的回合行”：早退局的 JSON 末行是阵亡后的
清零记录（units 0），不能当棋盘统计。`botbench` 自带汇总表还打印了 leaks/match 47.0、bounties 144 (leaked 5)、
merges/bot 4.22、refreshes/prep 2.36、funds lost/prep 0.14、prep CPU 均值 100.93 s/场等，原始表在 `_run.log`。

## 4. 计时（实测，仅作参考）

| 运行 | 场数 | jobs | 墙钟（整条命令） |
|---|---|---|---|
| 格式验证（seed 1001–1004） | 4 | 4 | **15.13 s** |
| 全量（seed 1001–1060） | 60 | 12 | **56.78 s** |

全量记录里的单场 `ms`（botbench 在 worker 内用 `performance.now()` 包住 `m.start()` 到结束）：

- 合计 524,251 ms；均值 8,738 ms；p50 8,058 ms；p95 15,663 ms；最大 22,045 ms（seed 1046/1004 等重局）。
- `--jobs 12` 时并行负载会放大每场 `ms`（任务本身只说用 `--jobs N` 并如实报墙钟）；这些数**不是单核成本**，
  也不能跨运行比较（同 NOTES-eval §3.2、§3.8）。要单核计时请用 `--jobs 1` 在空闲机器上重跑，本次没有做。
- 全量聚合吞吐 = 60 / 56.78 ≈ **1.06 场/s**（含启动）。
- 墙钟只测了这一次全量；运行期间机器上可能还有别的 agent 进程，因此墙钟按实测值报，不承诺复现到同一秒数。

## 5. 复现性与一致性检查

- **同种子、不同并行度结果一致**：seed 1001–1004 在第一次验证（`--jobs 4`）与全量（`--jobs 12`）两次运行中，
  `victory / roundsPassed / lpLeft / band / stageId / bossId` 逐条相同（1001: 负/13/25；1002: 负/12/0；
  1003: 胜/14/7；1004: 负/13/7），只有时间字段不同。这与 NOTES-eval 的既有结论一致（`--jobs` 不改结果）。
- 全量 60 场只独立跑了一遍（没有为重复性再跑一遍 60 场）；确定性依据是固定 seed + 固定版本/内容，以及上面的
  4 场跨并行度重合。
- JSON 顺序：seed 1001..1060 升序；数组长度 60；`config` 全为 `coop1:ABYSS`；`botStrategy` 全为 `legacy`；
  `errors` 全 0；`bossRound` 全 14；`hidden` 全 false。
- 复现命令即 §1.2；预期关键值：6 胜（种子见 §3.1）、`roundsPassed` 均值 10.80、`lpLeft` 均值 3.88、errors 0。

## 6. 真人怎么用：固定种子、版本和房间

### 6.1 种子从哪来（必须固定 `seedFn`）

代码事实：

- `server/lobby.js:592`：`this.seedFn = seedFn || (() => randomInt(2 ** 32));`
- `server/lobby.js:2207`：`try { seed = this.seedFn() >>> 0; } catch { seed = randomInt(2 ** 32); }`
- `server/lobby.js:2264`：开始一局时日志打印 `[lobby] <room> match #<n> starting (<mode>/<difficulty>, <seats> seats, seed <seed>…)`。
- `server/index.js:128/188` 的 `startServer(opts)` → `createSessionStack(opts, …)` → `server/http/websocket.js:74`
  把 `opts.seedFn` 传给 `Lobby`。
- 普通启动入口（`server/index.js` 末尾）只传了 `roomCode`，**没有种子输入选项或环境变量**；网页大厅也没有种子输入框
  （`public/js` 里没有对应控件；测试房间可以“重刷本局”，但也不能指定种子）。

可用的固定种子启动方式（PowerShell；`startServer` 的 `seedFn` 与 `versions` 选项已在临时端口上探针验证，
见 §8 局限）：

```powershell
node --input-type=module -e "import { startServer } from './server/index.js'; const seed=1030; const s=await startServer({ seedFn:()=>seed, versions:{ enabled:['act2autochess'] } }); console.log(s.url)"
```

- 把 `const seed=1030` 换成清单里的种子，重启命令即可（每次 `seedFn()` 都返回同一个数，所以该服务器上的每一局
  都是这个种子；换种子请重启）。打开打印的 URL，按 §6.2 建房开局；服务器日志里的 `[lobby] … seed <N>` 和
  结算记录里的 seed 都应等于清单值。
- 探针实测（`startServer({ port: 0, host:'127.0.0.1', seedFn: () => 1030, versions:{ enabled:['act2autochess'] },
  quiet:true, studio:false, assetIndex:false })`）：返回 `url=http://127.0.0.1:<临时端口>`、
  `lobby.seedFn()=1030`、`versions.ids=["act2autochess"]`、`versions.defaultId="act2autochess"`。**没有**由我完成
  “浏览器建房→开局→结算”的整条真人流程；如果组织者另有真人采集器/启动器，以那个为准，只要 `seedFn` 固定且版本是
  `act2autochess`。

### 6.2 版本：必须是 `act2autochess`（第二期下半）

- botbench 用的版本是 `toolVersion` = `DEFAULT_VERSION` = **`act2autochess`**（第二期下半）。`--version` 未传，
  记录里因此没有 `version` 字段；卡池、stage/boss 都按这个版本的数据。
- 服务器不设 `SP_VERSIONS` 时五个版本都开着，大厅默认预选的是 **`act3autochess@V3_1_1`**（第三期；`shared/versions.js`
  的 `LOBBY_DEFAULT_VERSION`，不是 `DEFAULT_VERSION`）——所以用普通方式启动后直接开局会打到别的版本上，**不是同一局**。
  两种做法：在启动器里设 `versions: { enabled: ['act2autochess'] }`（上面的命令已做，这样大厅只剩第二期下半），
  或在大厅右上角「版本」按钮手动切到「第二期下半」。用 `SP_VERSIONS=act2autochess` 的普通启动也能收窄版本，但
  普通启动不能固定种子。
- 内容保持 vanilla：不启用玩法插件、不改干员调配（legacy 用默认练度/持有）、不用测试面板改资金/血量/回合。

### 6.3 房间：同盟模拟（团队模拟）、单座位、终极

- 大厅 → **同盟模拟** → 选择同盟方式里「创建同盟」（不需要输入密钥）→ 等待室 **不要添加 AI 队友**（`addBot`
  只由房主在等待室点；不加就只有你一个座位）→ 难度改成 **终极模拟**（`mode_multi_abyss`，`coop/ABYSS`）→ 开始模拟。
- 这样 `seats.length = 1`，就是 `coop1`。按 `server/lobby.js` 的 `start()` 校验，同盟房只需 `humans.length ≥ 1`
  （只有 solo 房要求恰好 1 人且无 bot），所以“1 个真人、0 个 AI 队友”的同盟房合法；这也与 botbench 的
  `coop1`（1 个 bot 座位）对应——**真人局里没有 legacy bot 队友**，对照的是 botbench 里 legacy 坐同一座位、
  同种子的那次独立对局。
- 只有你一名玩家的同盟模拟：选策略、机变与休整期都不限时（`docs/PLAYING.md`），方便思考；没有时间压力也是
  它与 botbench（虚拟时钟）不同的地方——botbench 的结果不依赖真实计时。
- 本套件没有验证 `seedFn` 固定后、浏览器真人局的 `stageId/bossId` 必然等于表里值；按代码它们由 match 的
  `setup` 从种子/模式/座位数产生（`server/match/Match.js:478,481`）。**开局后请先核对“本局信息/结算”的
  stageId、bossId（或地图、首领）与 seeds.md 第 4 节是否一致**；不一致就说明种子、版本或座位数没对上，这局不能
  与 legacy 行配对。

### 6.4 同种子对照的边界

- 同 seed、同版本、同 `coop1:ABYSS` ⇒ 同一开局随机流；但真人若在策略（band）、购买、刷新、机变、占点等决策上
  与 legacy 不同，后面的商店/抽取随机流就会分叉。因此这是“同种子配对”（同一道题的初始条件与随机源），**不是**
  “同一局重放”。表里的 `band` 是 legacy 自己的选择，真人不必照选；想更接近可以照选。`stageId/bossId` 是种子的
  开局抽取，适合作为配对是否对上的检查点。
- 建议每局结束后记下：`seed`、胜/负、`roundsPassed`、`lpLeft`、所选 band、`stageId`/`bossId`（如界面可见）、
  录像或截图。然后与 `seeds.md` 第 4 节同一 seed 的 legacy 行并排；18 个“到最终攻势”的种子再加上 42 个早退种子
  就是完整的人机对照表。

## 7. 给真人的建议：先打哪几个、打多少局

**先打 3 个 legacy 胜局找手感**：`1030`（legacy 最干净的一胜：LP 24、只漏 2 怪、band_qalaisa、Σ羁绊 9）→
`1040`（LP 19、漏 12）→ `1008`（LP 19、漏 10）。都是第 14 回合通关，人类赢了有成就感，也能确认同种子对局
“人类也能拿下 legacy 能拿下的局”。

**再打 5 个“惜败”**（α 的核心：legacy 打到最终攻势但输了，且败后 LP 还很多）：`1001`（败后 LP 25、只漏 5 怪）→
`1005`（LP 23）→ `1059`（LP 22、只漏 5 怪）→ `1039`（LP 17）→ `1055`（LP 16）。这 5 个最可能变成
“人类赢而 bot 输”的种子。

**最后加 2 个早退对照**：`1006`（第 8 回合阵亡、LP 0、漏 42）与 `1009`（第 10 回合阵亡、LP 0、漏 64）——
用来看 legacy 崩在哪。以上正好 **首批 10 局**，顺序见 `seeds.md` 第 2 节。

**首局不要选** `1051` / `1043` / `1053` / `1007`（第 8 回合左右就阵亡）或 `1042`（漏 95 怪），除非就是想看早退。

**接着打**：

- A 组（legacy 全部 6 个胜局）：已打 1030/1040/1008；补 `1003`（LP 7）、`1032`（LP 8，漏 63 的惊险胜）、
  `1033`（LP 3，但击杀 381 的薄胜）。
- B 组（全部 12 个最终攻势失利，按败后 LP 降序）：已打 1001/1005/1059/1039/1055；补 `1046`（14）、`1052`（12）、
  `1004`（7）、`1038`（7）、`1035`（4）、`1015`（3）、`1041`（3）。
- C 组（42 个第 13 回合前阵亡）：先挑轮次/漏怪不同的代表——`1042`（R12 阵亡、漏 95，最多）、`1014`（R12 阵亡、
  漏 77）、`1021`（R13 阵亡、漏 74）、`1047`（R13 阵亡、漏 74）、`1051`（R8 阵亡、漏 55）、`1043`（R8 阵亡、漏 49）；
  其余 36 个按 `seeds.md` 第 4 节挑选。

**打多少局够**（建议，不是实测的“最低局数”）：

| 目标 | 种子 | 局数 |
|---|---|---|
| 先尝一口（3 胜 + 3 惜败） | 1030, 1040, 1008, 1001, 1005, 1059 | 6 |
| 首批体验（3 胜 + 5 惜败 + 2 早退） | 上面首批 10 局 | 10 |
| **α 最小对照集** = legacy 所有进入第 14 回合的种子（6 胜 + 12 最终攻势失利） | 1003, 1008, 1030, 1032, 1033, 1040, 1001, 1004, 1005, 1015, 1035, 1038, 1039, 1041, 1046, 1052, 1055, 1059 | 18 |
| 完整 α/β 表（legacy 逐 seed 全配对，含 42 个早退种子） | 1001..1060 | 60 |

18 局覆盖了 legacy 全部 18 个“进到最终攻势”的种子，是能支持“同种子人机对照”的最小完整层；要估计“人类赢而
legacy 输”的总体比例、或做行为克隆的正/负样本分层，建议打满 60 局。真人的胜率/用时不是本次机器部分的数字，
由真人打完另行统计；本套件不预填任何真人结果。

## 8. 局限与未做

- 真人结果未产生（真人部分由玩家自己完成）；本套件只有 legacy 的机器基线。
- legacy 只跑了这一个 60 种子连续区间、一个版本（`act2autochess`）、一个难度/座位（`coop1:ABYSS`）、默认
  rehearsal 6；没有跑其他 bot、其他 rehearsal、`--layers` 追踪或重复 60 场。
- 计时只有一次全量（`--jobs 12`）与一次 4 场验证（`--jobs 4`）的墙钟；`--jobs 12` 的单场 `ms` 受并行负载放大，
  不能当单核耗时，也没有做 `--jobs 1` 的 60 场测量。
- 固定种子路径只验证到 `startServer` 选项层（临时端口探针返回 `seed=1030`、`versions=['act2autochess']`）；
  我没有启动浏览器真人局，也没有验证整条“建房→开局→结算”的 seed/stage/boss 一致性。启动器一行命令与探针
  只是“怎么把种子固定下来”的可操作入口；如组织者有现成真人采集器，以采集器为准。
- 机器上可能同时有别的 agent 进程，墙钟与 `ms` 受当时的负载影响；结果字段（胜负/轮次/LP/统计）按固定 seed
  与随机源，不受并行度影响（已用 4 个种子跨 `--jobs` 核对）。
- `lpLeft` 与 `strategyMetrics.finalLP` 不是同一个量（见 §3.1 说明）；跨表比较请统一用顶层 `lpLeft`。

## 9. 本次新增的文件（全部在 `tools/ai/rl/` 下）

| 文件 | 说明 |
|---|---|
| `tools/ai/rl/out/human-seeds/legacy-coop1-abyss.json` | **交付**：botbench `--json` 原样输出，60 条记录（seed 1001–1060），343,560 字节 |
| `tools/ai/rl/out/human-seeds/seeds.md` | **交付**：真人打局清单（每 seed 一行：胜负/轮次/LP/band/stage/boss + 关键统计、建议顺序、口径） |
| `tools/ai/rl/NOTES-human-seed-suite.md` | **交付**：本文件 |
| `tools/ai/rl/out/human-seeds/_smoke.json` / `_smoke.log` | 4 场格式验证的原始 JSON 与完整输出（证据） |
| `tools/ai/rl/out/human-seeds/_run.log` | 60 场全量运行 stderr 逐场行 + botbench 汇总表（证据） |
| `tools/ai/rl/out/human-seeds/_gen-docs.mjs` | 从 `legacy-coop1-abyss.json` 生成 `seeds.md` 的本地脚本（表格数字由 JSON 计算，避免手抄） |

没有修改任何既有文件；没有做 git、没有安装依赖、没有联网。
