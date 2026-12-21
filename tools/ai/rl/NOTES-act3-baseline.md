# act3autochess@V3_1_1 · coop1:ABYSS：强制「复奏」vs legacy 自然选策略（同种子 60 局）

本文件记录 `act3autochess@V3_1_1`（第三期下半，大厅默认版本）`coop1:ABYSS`（团队模拟、单座位、终极）下的一组实测：
固定开局策略 `band_bonus`（**复奏**，18 LP）的 legacy bot vs 不强制（legacy 自己选策略）的 legacy bot，两者跑**同一批
seed 1001..1060**。任务由 lead 在 2026 年的会话中下达；此前 act2 的全策略 40×20 扫描已按指示作废，本文件不引用它的数字。
所有数字均来自本机实跑（Windows 11，Node v24.22.3，i9-13900KF：8 P + 16 E，96 GB），不是估计。

**只新增了 `tools/ai/rl/` 下的文件**；没有修改 `server/**`、`tools/botbench.mjs`、既有 NOTES / 数据 / py 脚本；
没有做 git、装依赖或联网。

## 0. 结论先行

| 项 | 实测 |
|---|---|
| 强制开局是否可行 | **可行**。新 runner `tools/ai/rl/run-act3-resonance.mjs` 用 `Match` + `defineBotStrategy({ id, base: m.bot, pickBand: () => 'band_bonus' })` 包装 legacy，coop1 的 `scheduleBandBot` 会调用 `this.botFor(ps).pickBand`，所以 60/60 局 `players[0].band === 'band_bonus'`。未改 `server/**`、未改 `tools/botbench.mjs` |
| `--version act3autochess@V3_1_1` 是否生效 | **生效**。botbench 全量 60 条自然基线记录与强制 runner 的 60 条记录都带 `version: "act3autochess@V3_1_1"`；stageId 全部是 `act3autochess_m*`、bossId 含 act3 新增的 `boss_11/12/13/17`；同种子下 stageId 与 act2 旧基线 0/60 相同、bossId 3/60 相同、胜负 9/60 不同。botbench 默认仍是 `act2autochess`（没有复奏） |
| 复奏强制（`band_bonus`，18 LP） | **6 胜 / 60 = 10.00 %**；Wilson 95 % CI 4.66–20.15 %；平均轮次 **10.05**（中位 10）；平均 LP **3.07**（中位 0）；到最终攻势 **18/60 = 30.0 %**；血池完成率均值 21.75 %；errors 0 |
| 不强制 legacy 自然选策略 | **5 胜 / 60 = 8.33 %**；Wilson 95 % CI 3.61–18.07 %；平均轮次 **11.32**（中位 12）；平均 LP **4.58**（中位 0）；到最终攻势 **22/60 = 36.67 %**；血池完成率均值 23.06 %；errors 0 |
| 同种子配对胜负 | 都胜 2（1030, 1035）；仅复奏胜 4（1002, 1011, 1047, 1060）；仅自然胜 3（1004, 1027, 1034）；都负 51。不一致 7 对，符号检验 p = 1.0；胜率差 +1.67 个百分点在 60 局噪声内 |
| 墙钟（Stopwatch 包住整条命令，含 Node 启动/数据加载/子进程启动） | 强制复奏 60 局（12 个 OS 进程）：**62.26 s**（manifest 主进程计时 61.56 s）；自然基线 60 局（botbench `--jobs 12`）：**76.07 s**。两条命令先后运行，主机可能有其它负载 |
| 结论/建议 | 用 **`band_bonus`（复奏）+ `act3autochess@V3_1_1` + `coop1:ABYSS`** 作为单策略固定路线；legacy 强制复奏只有 6/60 胜、平均 10.05 轮，是一个可复现的弱基线，RL 有明确提升空间。真人同种子对照先打 1035、1011、1002，再打惜败 1025、1010、1034、1036、1001，早退对照 1012、1022 |

## 1. 强制开局怎么实现（以及为什么不用 botbench 的 `--band`）

`tools/botbench.mjs` 第 100 行：

```js
if (opt.band && cfg.mode === 'solo') m.bot = defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => String(opt.band) });
```

`--band` 只在 `cfg.mode === 'solo'` 时套用（帮助文本也写明 "solo configs only"），所以直接跑
`node tools/botbench.mjs --band band_bonus --configs coop1:ABYSS` 不会强制复奏。`--bot` 是注册 id，也不能在命令行注入。

但钩子本身在 cooperative 里通用：`server/match/match/phases.js` 的 `scheduleBandBot()` 用 `this.botFor(ps)`，对
AI 座位调用 `bot.pickBand(this, ps)`。所以自己的 runner 直接构造与 botbench 相同的 `Match`（`mode:'coop'`,
`modeId` 由 `officialModeId(data.config,'coop','ABYSS')` 得出 = `mode_multi_abyss`, `difficulty: 'ABYSS'`, 1 个 bot 座位，
`botStrategy: 'legacy'`, `botStrategySeats: {}`），再在 `m.start()` 之前套用与 botbench solo 分支**完全相同**的包装：

```js
m.bot = defineBotStrategy({ id: m.bot.id, base: m.bot, pickBand: () => 'band_bonus' });
```

`run-act3-resonance.mjs` 的 `runOne` 复制了 botbench `runOne` 的记录逻辑（preps/economy/picks/rounds/bounties/
strategyMetrics 及结果字段），所以强制侧 JSON 与 botbench 同构，另加 `forcedBand`, `leaderDamage`, `poolHp`,
`reachedBoss`, `faShare`。`server/**` 与 `tools/botbench.mjs` 均未修改。

**口径坑（与 botbench `--band` 文档一致）**：强制 `pickBand` 直接返回常量，跳过了 legacy 加权选择器消耗的那次
`m.rngBots()`；自然基线（无 `--band`）会正常抽一次。所以两侧是**同 seed、同版本、同模式**，但从策略选择之后的
RNG 流不同，不能把「强制复奏 seed X」与「自然 legacy seed X」当成除策略外其余随机流完全相同的一对；配对胜负只应
理解为结果层面的对照。若要与自然抽到同一策略的局严格比较 RNG，需要保留抽签消费再覆盖返回值，本次没有做。

自然基线直接使用未修改的 botbench：

```powershell
node tools/botbench.mjs --version act3autochess@V3_1_1 --configs coop1:ABYSS --seeds 60 --seed 1001 --jobs 12 `
  --json tools/ai/rl/out/human-seeds/legacy-act3-abyss-natural.json
```

## 2. 版本与数据核验（为什么必须用 act3 v3_1_1）

- `shared/versions.js`：`DEFAULT_VERSION = 'act2autochess'`，`LOBBY_DEFAULT_VERSION = 'act3autochess@V3_1_1'`。botbench 默认取
  `toolVersion` = 默认版本；不传 `--version` 会跑 act2（40 个策略，`data/bands.json` 里没有 `band_bonus`）。
- `data/versions/act3autochess-v3_1_1/bands.json` 共 **61** 个策略；`band_bonus` = **复奏**，`totalHp = 18`，
  `modeTypeList` 缺省（`bandAllowed` 对缺省列表放行），`bondIds = []`，desc【二重奏】每回合首次晋升精锐干员时获得 1 次额外晋升奖励。
  v3_1 目录（`act3autochess-v3_1`）同样有复奏但 `totalHp = 24`，本次没有用它。
- 第三期与第二期对比：act2 40 个策略、act3 v3_1_1 61 个；同 id 的只有 17 个、其中 3 个初始 LP 不同
  （歌利亚 45→40、变形者集群 29→22、玛恩纳 24→28），另有 44 个新 id；复奏只存在于第三期数据。
- 版本数据里 `mode_multi_abyss` 存在，`difficulty: 'ABYSS'`，`bossHpScale.bloodPointKey = 'bloodPointAbyss'`，与 act2 的
  ABYSS 模式 key 相同；`bossRound` 实测全部为 14。本次只用 `mode_multi_abyss`，没有走任何规程单人模式或训练模式。act3 的不同主要是**内容**：
  新 stage/boss 池、新策略与新数值；本批种子 stageId 全为 `act3autochess_m*`，bossId 出现 `boss_11/12/13/17`。
- 版本字段核验：全量自然基线 60 条与强制复奏 60 条每一条都有 `version === 'act3autochess@V3_1_1'`；botbench 只在
  `toolVersion !== DEFAULT_VERSION` 时写该字段（`tools/botbench.mjs` 第 102 行），因此它出现也证明版本切换生效。
  2 局冒烟（seed 1001–1002）同样带该字段，见 `out/act3-baseline/_smoke-botbench.json` 与 `_smoke-botbench.log`；
  强制 runner 对错误的 `--version` 直接抛错（`this runner needs --version act3autochess@V3_1_1`）。

## 3. 命令与计时

种子固定连续 **1001..1060**（60 个），两侧同批；没有按结果挑种子。均未设 `--rehearsal`（Match 默认 6）、未设 `SP_BOT_*`
环境变量、未用 `--layers`、`--bot` 未传（legacy）。

```powershell
# 强制复奏（60 局，12 个 OS 进程，seed 轮转分配；每个进程写自己的 part-*.jsonl，主进程合并并校验）
node tools/ai/rl/run-act3-resonance.mjs --version act3autochess@V3_1_1 --seed 1001 --seeds 60 --procs 12 `
  --outdir tools/ai/rl/out/human-seeds --tag legacy-act3-abyss-resonance

# 自然 legacy 基线（botbench 原样，不加 --band）
node tools/botbench.mjs --version act3autochess@V3_1_1 --configs coop1:ABYSS --seeds 60 --seed 1001 --jobs 12 `
  --json tools/ai/rl/out/human-seeds/legacy-act3-abyss-natural.json

# 从两份 JSON 重新生成 seeds-act3.md / 汇总 / CSV
node tools/ai/rl/report-act3-baseline.mjs
```

| 运行 | 场数 | 并行 | 墙钟（整条命令） | 说明 |
|---|---|---|---|---|
| 强制复奏 | 60 | 12 OS 进程 | **62.26 s** | 12 个进程各 5 场，子进程墙钟约 57–62 s；主进程 `performance.now` 61.56 s |
| 自然基线 | 60 | botbench `--jobs 12` | **76.07 s** | botbench 逐场 ms 合计 776.5 s（并行负载放大，不是单核成本） |

计时是 Stopwatch 包住整条 node 命令（含 Node 启动、数据加载、worker/子进程启动）；两条命令先后运行，不是同时并发。
墙钟只测了一次，主机上可能有其它 agent 进程，按实测值报告，不承诺复现到同一秒数。胜负/轮次/LP 只依赖固定 seed、版本、
数据和调度，不依赖并行度（`--jobs` 只改吞吐，见 tools/botbench.mjs 头部；强制 runner 每个进程独立跑自己的种子）。

## 4. 实测结果

### 4.1 总表（同为 seed 1001..1060，各 60 局）

| 组 | 策略 | 胜/60 | 胜率 | Wilson 95 % CI | 平均轮次 | 中位轮次 | 平均 LP | 到最终攻势 | 血池完成率均值 | errors |
|---|---|---|---|---|---|---|---|---|---|---|
| 强制 | 复奏 `band_bonus`（18 LP） | **6** | **10.00 %** | 4.66–20.15 % | **10.05** | 10 | **3.07** | 18/60 (30.0 %) | 21.75 % | 0 |
| 不强制 | legacy 自然选策略 | 5 | 8.33 % | 3.61–18.07 % | 11.32 | 12 | 4.58 | 22/60 (36.67 %) | 23.06 % | 0 |

- 复奏强制胜局（6）：**1002**（LP 12）、**1011**（LP 16）、**1030**（LP 2）、**1035**（LP 17）、**1047**（LP 12）、**1060**（LP 2）。
- 自然 legacy 胜局（5）：1004（大帝，LP 1）、1027（Touch，LP 22）、1030（坎诺特，LP 4）、1034（缪尔赛思，LP 13）、1035（歌利亚，LP 2）。
- 复奏强制：轮次均值 10.05，中位 10，p25 8 / p75 13，范围 5–14；直方图 5:1, 6:3, 7:10, 8:9, 9:4, 10:7, 11:4, 12:4, 13:12, 14:6。
- 自然 legacy：轮次均值 11.32，中位 12，p25 10 / p75 13，范围 6–14；直方图 6:1, 7:3, 8:2, 9:6, 10:5, 11:11, 12:10, 13:17, 14:5。
- 复奏强制 LP：均值 3.07、中位 0、范围 0–18；胜局 LP 均值 10.17（2–17）。
- 自然 legacy LP：均值 4.58、中位 0、范围 0–40；胜局 LP 均值 8.40（1–22）。
- 最终攻势：复奏强制到 18 局 = 6 胜 + 12 个最终攻势失利（1001 LP12、1007 LP5、1010 LP16、1014 LP6、1019 LP11、1024 LP6、1025 LP18、1027 LP10、1034 LP15、1036 LP13、1038 LP6、1039 LP5），其余 42 局在到达前阵亡。
  自然 legacy 到 22 局 = 5 胜 + 17 个最终攻势失利，其余 38 局在到达前阵亡；逐 seed 明细见 `seeds-act3.md` 与 `legacy-act3-baseline-summary.json`。
- 隐秘核心 hidden 两侧均 0；`bossRound` 两侧均 14；errors、fatal 两侧均 0；60 个种子无缺、stageId/bossId 两侧逐 seed 完全相同（同一版本同一 seed 的开局抽取）。

### 4.2 同种子配对（7 处不一致）

| 配对 | 数量 | seed |
|---|---|---|
| 都胜 | 2 | 1030, 1035 |
| 仅复奏胜 | 4 | 1002, 1011, 1047, 1060 |
| 仅自然胜 | 3 | 1004, 1027, 1034 |
| 都负 | 51 | — |

不一致 7 对，二项符号检验（双侧）p = 1.0；胜率差 10.00 % − 8.33 % = **+1.67 个百分点**（配对方向 4 比 3），在 n=60 下
远不显著（两个 Wilson CI 大幅重叠）。逐 seed 配对差（复奏 − 自然）：平均轮次 **−1.27**，平均 LP **−1.52**。也就是说：
这批种子下强制复奏的**胜局数略多 1 个**，但平均轮次、平均 LP、到 FA 比例与血池完成率都**更低**；复奏局死得更早/更短，
几乎没有提高整体通关稳定性。胜率差异不能据此判定「复奏比自然 legacy 强」。

### 4.3 其它诊断（同两份 JSON）

| 指标（均值/场） | 复奏强制 | 自然 legacy |
|---|---|---|
| 最终攻势首领伤害 `strategyMetrics[0].leaderDamage` | 1,057,155 | 1,106,419 |
| 血池完成率（`faShare`，上限 1，未到 FA 记 0） | 21.75 % | 23.06 % |
| 累计漏怪（各回合 `leaks` 之和） | 20.75 | 41.42 |
| merges（`players[0].merges`） | 3.87 | 4.00 |
| spent（`players[0].spent`） | 102.8 | 117.7 |
| `damageDealt`（`strategyMetrics[0]`） | 5,535,793 | 6,492,619 |
| 最后一次 `alive && units>0` 快照：棋盘价值 / Σ羁绊层 / 部署 / 商店等级 | 36.88 / 6.02 / 8.00 / 4.67 | 38.12 / 5.98 / 8.02 / 4.92 |

说明：`roundsPassed` 是「通过的回合数」；输掉最终攻势时 `roundsPassed = 13` 且顶层 `lpLeft > 0`（不是胜利；顶层
`lpLeft` 是终局存活者 LP 或团队 LP），输在最终攻势前则 `lpLeft = 0`，阵亡回合 = `roundsPassed + 1`。`strategyMetrics[0].finalLP`
与顶层 `lpLeft` 不是同一个量，本表统一用顶层 `lpLeft`。`faShare` 定义见 §6。

### 4.4 自然 legacy 所选策略分布（60 局）

| 策略 | bandId | 初始 LP | 局数 | 胜 | 胜率 | 平均轮次 | 平均 LP | 胜的种子 |
|---|---|---|---|---|---|---|---|---|
| 歌利亚 | band_sarkazb | 40 | 25 | 1 | 4.0 % | 11.92 | 7.28 | 1035 |
| 阿米娅 | band_amiya | 25 | 5 | 0 | 0.0 % | 10.80 | 4.80 | — |
| 坎诺特 | band_cannot | 27 | 4 | 1 | 25.0 % | 12.00 | 4.00 | 1030 |
| 妮芙 | band_dance | 28 | 3 | 0 | 0.0 % | 12.67 | 5.67 | — |
| 渡桥 | band_high | 30 | 3 | 0 | 0.0 % | 8.33 | 0.00 | — |
| Touch | band_amedic | 28 | 2 | 1 | 50.0 % | 12.50 | 11.00 | 1027 |
| Mechanist | band_equipment | 29 | 2 | 0 | 0.0 % | 10.50 | 0.00 | — |
| 森蚺 | band_mech | 29 | 2 | 0 | 0.0 % | 12.00 | 0.00 | — |
| 卡莱莎 | band_qalaisa | 26 | 2 | 0 | 0.0 % | 11.00 | 0.00 | — |
| 百炼嘉维尔 | band_survive | 27 | 2 | 0 | 0.0 % | 10.00 | 0.00 | — |
| 其余 10 种（各 1 局） | 大帝/缪尔赛思/鸭爵/大嘴莫布/伊奥莱塔/玛恩纳/天空盒/琳琅诗怀雅/桑葚/奥达 | — | 10 | 2 | — | — | — | 1004, 1034 |

自然侧共选了 20 种不同策略；歌利亚 25/60（41.7 %，比 act2 旧套件的 31/60 少）、阿米娅 5、坎诺特 4。**复奏自然选中 0 次**：
legacy 的 `BAND_STRENGTH` 表没有第三期条目（按均值 38.3 算），复奏 18 LP 的 LP 权重 `(18−18)^3` 取 `max(1, …) = 1`，相对
歌利亚的 `(40−18)^3 = 10648` 几乎抽不到。复奏只能用强制开局测。自然侧的 5 个胜局分别来自 5 种不同策略
（歌利亚、坎诺特、大帝、缪尔赛思、Touch），均是各 1 胜。

## 5. 与 act2 旧基线的关系（不能当对照）

旧 `out/human-seeds/seeds.md` / `legacy-coop1-abyss.json` 是 `act2autochess` + 自然 legacy 的 60 局（6 胜 = 10.0 %，
平均轮次 10.80，平均 LP 3.88）。本次 act3 自然基线 5 胜 = 8.33 %、平均轮次 11.32、平均 LP 4.58。同 seed 1001..1060 下：
stageId **0/60** 与 act2 相同、bossId **3/60** 相同、胜负 **51/60** 相同（9 局不同）。act2 的 40 个策略里没有复奏；
act3 的新 stage/boss 池与新策略/数值使旧清单不可复用，真人必须在 act3 上重打（旧文件保持不动，新清单为 `seeds-act3.md`）。

## 6. 口径与校验

- 强制侧 60/60：`players[0].band === 'band_bonus'`、`forcedBand === 'band_bonus'`；自然侧 60/60 的 `players[0].band` 为
  legacy 自选。两侧每条 `errors === 0`、无 `fatalError`，`version === 'act3autochess@V3_1_1'`，无重复种子、无缺失，
  同一 seed 两侧 stageId/bossId 完全一致；`hidden` 全 false，`bossRound` 全 14。
- 强制侧 manifest（`legacy-act3-abyss-resonance-manifest.json`）记录：12 个 part、各 part 5 条记录、墙钟、命令、版本、校验结果；
  part 日志在 `legacy-act3-abyss-resonance.parts/part-NN.log`。
- 血池完成率 `faShare`：`leaderDamage / gd.bossPoolHp(bossId, 1)`，上限 1；未到最终攻势记 0，胜局记 1。coop1 在最终攻势
  开战时只有 1 个存活座位，所以用 `aliveCount = 1`（poolHp 实测 3,000,000–7,600,000，按 boss 不同）。该口径对应
  `docs/history/0.4.0.md` 的「血池完成率 / FAshare」与 solo `BAND_STRENGTH` 的含义；它**不是**胜率。自然 side 的 poolHp
  复用同 seed 强制记录的 poolHp（同 bossId、同版本，已校验）。
- `ms` 是单场墙钟（并行下被放大），不能当单核成本；本文件汇报的计时以整条命令 Stopwatch 为准。
- 未做：没有跑 act3 的 solo/其他难度、其他 bot、其他 rehearsal、`--layers`、重复跑第二遍 60 局；没有验证浏览器真人流程
  （stage/boss 以开局界面/结算为准）；没有扩展 40 个策略（任务变更后只做复奏与自然基线）。

## 7. 产出文件（全部为新增）

| 文件 | 说明 |
|---|---|
| `tools/ai/rl/NOTES-act3-baseline.md` | 本文件 |
| `tools/ai/rl/run-act3-resonance.mjs` | 强制复奏 runner（Match + defineBotStrategy pickBand 覆盖；多 OS 进程、part 文件、manifest） |
| `tools/ai/rl/report-act3-baseline.mjs` | 从两份原始 JSON 生成 seeds 清单 / 汇总 / CSV 的分析脚本 |
| `tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance.json` | **交付**：强制复奏原始记录 60 条（botbench 同构字段 + forcedBand/poolHp/leaderDamage/faShare/reachedBoss） |
| `tools/ai/rl/out/human-seeds/legacy-act3-abyss-natural.json` | **交付**：botbench `--json` 原样输出，自然 legacy 60 条 |
| `tools/ai/rl/out/human-seeds/seeds-act3.md` | **交付**：真人同种子清单（复奏强制 vs 自然 legacy 逐 seed 对照、建议顺序、口径） |
| `tools/ai/rl/out/human-seeds/legacy-act3-baseline-summary.json` | 汇总统计 + 配对 + 自然策略分布 + 校验 + act2 背景 |
| `tools/ai/rl/out/human-seeds/legacy-act3-seeds.csv` | 机器可读逐 seed 对照表 |
| `tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance-manifest.json` | 强制运行 manifest（命令、版本、种子、进程、墙钟、校验） |
| `tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance.parts/` | 12 个 part-*.jsonl 与 part-*.log |
| `tools/ai/rl/out/act3-baseline/_forced-run.log` / `_natural-run.log` | 两次全量运行的完整 stdout/stderr（含 botbench 表） |
| `tools/ai/rl/out/act3-baseline/timings.json` | 外部 Stopwatch 计时与机器信息 |
| `tools/ai/rl/out/act3-baseline/_smoke-*` | 版本/强制冒烟证据（1–2 局） |
| `tools/ai/rl/sweep-band.mjs` | 作废方向（act2 40 策略强制扫描）的探索 runner，仅保留文件，不用于本文件任何数字 |
