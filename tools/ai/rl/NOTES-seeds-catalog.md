# NOTES-seeds-catalog —— 莱塔尼亚 + 奥术 + 精准 三条全可用的复奏种子目录

目录文件：`tools/ai/rl/seeds-catalog.json`（`schema: sp-seed-catalog/1`，28,892 字节，70 条种子 + `order` /
`orderShort4`）。前端 dock 已经在用的 `tools/ai/rl/lab/seeds.mjs` 的 `loadSeedCatalog()` 会直接读它（读 `seeds[]`
或 `items`/`entries`/`catalog`、按 `order` 排序、`coreThree === false` 跳过），本次没有改 `lab/seeds.mjs`。
本文件里的数字全部来自 2026-12-21 的本机实测（i9-13900KF / Node v24.22.3 / Windows 11），不是估计。

## 0. 结论

| 项 | 实测 |
|---|---|
| 扫描范围 | `seed 1001..1500`，**500 个**（`act3autochess@V3_1_1` + `coop1:ABYSS`） |
| 三条盟约全可用的种子 | **70 / 500 = 14.0 %** |
| 复奏（强制 `band_bonus`、legacy）基线 | 70 个候选全部有：13 个复用已有 1001–1060 基线，**57 个新跑** |
| 分档（各档互斥） | **win 7 · ge13 9 · lt13 20 · lt10 30 · lt7 4**（合计 70） |
| 已打：整局录制（`played.full`） | 目录内 **5** 个：1012, 1018, 1035, 1036, 1037；目录外还有 1011, 1022, 1025, 1080（见 §4） |
| 已打：short4（`played.short4`） | 目录内 **0** 个；short4 目前唯一有进度的 seed **1011** 因 `arcaneShip` 被 ban，不在三条全可用的候选里 |
| 扫描耗时 | **0.83 s**（500 个种子，`seed-bans.mjs` 一条命令） |
| 新基线耗时 | **52.94 s** 墙钟（57 场，16 个 `--single` 子进程并发；run-list 内部 `wallSeconds = 52.74`）；5 胜、errors 0、band 全为 `band_bonus` |
| 重建目录 | 读取上述文件并重写 `seeds-catalog.json`，瞬时（Node 启动级） |

目录 `order` 的第 1 个种子是 **1492**（win、LP 10、未打），前 5 个是这次新跑出的 5 个复奏胜局：1492, 1466, 1483,
1196, 1338，第 6 个是 1030（win、LP 2）；已打整局的 5 个排在最后（1035, 1036, 1018, 1037, 1012）。

## 1. 三条盟约的 id（从 v3.1.1 数据实测）

| 中文名 | `bonds[].bondId` | 类型 |
|---|---|---|
| 莱塔尼亚 | `lethaniaShip` | core |
| 奥术 | `arcaneShip` | addon |
| 精准 | `preciShip` | addon |

`act3autochess@V3_1_1` 的 `mode_multi_abyss.activeBondIds` 共 26 条，三条都在其中；`staticOff` 在 500 个种子上全为空。
每个种子的 `drawn` 是 10 条被禁盟约的 bondId。500 个种子里三条各自被禁的次数：莱塔尼亚 250、奥术 222、精准 231
（同一种子可同时禁多条）。旧清单只按「莱塔尼亚可用」筛，本次三条都要不在 `drawn` 里：
`CORE.every(b => !row.drawn.includes(b) && !row.staticOff.includes(b))` → **70 / 500**。

## 2. 扫描（stage / boss / drawn bans）

命令（复用已有 `tools/ai/rl/out/seed-bans.mjs`，没有改它；它用 `--version` 切换 v3.1.1 数据后每个 seed 构造一个
`Match`，读出 `stageId` / `bossId` / `disabledBonds` / `staticInactiveBonds`）：

```powershell
node tools/ai/rl/out/seed-bans.mjs --version act3autochess@V3_1_1 --from 1001 --to 1500 `
  > tools/ai/rl/out/seed-bans-act3-1500.json
```

- 实测墙钟 **0.83 s**（含 Node 启动与加载 v3.1.1 数据）；输出 `version: act3autochess@V3_1_1`、
  `modeId: mode_multi_abyss`、500 行（1001..1500），104,720 字节。
- 与已有的 `seed-bans-act3-120.json`（1001–1120）逐条比对：**0 处不一致**（同 seed 完全相同的 stage/boss/drawn）。

## 3. 复奏基线（legacy + 强制 `band_bonus`）

- 已有基线 `out/human-seeds/legacy-act3-abyss-resonance.json` 覆盖 1001–1060（60 条，6 胜、errors 0）；
  其中属于三条全可用候选的是 **13 个**：1009, 1012, 1018, 1028, 1030, 1035, 1036, 1037, 1041, 1043, 1046, 1054, 1059。
- 缺基线的 **57 个**（全在 1061–1500）：
  1065, 1072, 1076, 1083, 1100, 1104, 1107, 1122, 1129, 1135, 1141, 1166, 1170, 1192, 1195, 1196, 1197, 1216,
  1228, 1240, 1250, 1257, 1260, 1262, 1263, 1264, 1282, 1284, 1287, 1288, 1303, 1310, 1316, 1325, 1326, 1328,
  1334, 1338, 1347, 1371, 1381, 1383, 1384, 1389, 1399, 1401, 1406, 1420, 1432, 1435, 1440, 1451, 1461, 1466,
  1472, 1483, 1492。
- 跑法：没有改 `run-act3-resonance.mjs`（它的 `--seed/--seeds` 只能连续区间）；新写
  `tools/ai/rl/out/seeds-catalog/run-list.mjs`，对缺的每个种子调用一次现有的
  `run-act3-resonance.mjs --version act3autochess@V3_1_1 --single --seed S --json ...`，最多 16 个子进程并发，
  合并记录。实际运行的就是这条命令：

```powershell
node tools/ai/rl/out/seeds-catalog/run-list.mjs `
  --seeds-file tools/ai/rl/out/seeds-catalog/seeds-need-baseline.json `
  --out tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance-extra.json `
  --manifest tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance-extra-manifest.json `
  --tmp tools/ai/rl/out/seeds-catalog/single --procs 16
```

- 实测：**57/57 条记录**，`errors 0`、`failures 0`、`wrongBand []`、`wrongVersion []`、`missing []`；
  57 场里 **5 胜**：1196（LP 6）、1338（LP 5）、1466（LP 8）、1483（LP 8）、1492（LP 10）；
  墙钟 **52.94 s**（PowerShell `Stopwatch` 包住整条命令；run-list manifest 的 `wallSeconds = 52.74 s`，
  单个子进程 5.1–24.9 s，含各自 Node 启动）。产物：`legacy-act3-abyss-resonance-extra.json`（311,630 字节，
  57 条完整记录，字段同 `run-act3-resonance.mjs`：`version/seed/stageId/bossId/.../forcedBand/leaderDamage/...`）、
  `...-extra-manifest.json`、`out/seeds-catalog/single/seed-<N>.json` 与 `.log`（57+57 个文件，568,313 字节）、
  `out/seeds-catalog/run-list.log`。
- 合并后 60 + 57 = 117 条基线；所有 70 个候选的基线与扫描的 `stageId` / `bossId` **逐条相同（0 处不一致）**，
  `version` 都是 `act3autochess@V3_1_1`，`players[0].band` 与 `forcedBand` 都是 `band_bonus`。
- 顺带核对：`run-list.mjs` 的 `--out` 现在按 seed 累加（已有记录保留，同一 seed 的新结果覆盖旧的），方便以后扩范围；
  本次 57 场是在加入累加逻辑之前跑的，manifest 记录的是那次实际运行（`matches: 57`, `mergedRecords` 字段当时还没有）。

## 4. 「已打」标记（每次重建目录都从真实 manifest 现算）

### 4.1 整局录制（`played.full`）

扫描 `out/browser-recorder/seed-*/attempts/attempt-*.manifest.json`。口径：`discarded !== true` 且
`status ∈ {ended, stopped}` 且 `outcome.roundsPassed ≥ 1`（有进度）。命中的 attempt：

| seed | attempt | 结果 | 备注 |
|---|---|---|---|
| 1011 | 1 | R14 胜 | 在目录外（`arcaneShip` 被 ban） |
| 1012 | 1 | R14 胜 | 目录内 |
| 1018 | 1 | R14 胜 | 目录内 |
| 1022 | 4 | R14 胜 | 在目录外（三条全被 ban）；a1–a3 是 discarded，不计 |
| 1025 | 1 | R14 胜 | 在目录外（`arcaneShip` 被 ban） |
| 1035 | 2 | R14 胜 | 目录内；a1 是 discarded（R0 abandoned），不计 |
| 1036 | 1 | R14 胜 | 目录内 |
| 1037 | 1 | R14 胜 | 目录内 |
| 1080 | 1 | R14 胜 | 在目录外（`preciShip` 被 ban） |

不计：1085（status aborted、无 outcome）、1086（status running、无 outcome）——都没有进度。
所以目录内 `played.full = true` 的 5 个是 **1012, 1018, 1035, 1036, 1037**（与 `counts.playedFull` 一致）；
目录外还有 4 个（`counts.playedFullOutsideCatalog = [1011, 1022, 1025, 1080]`）。

### 4.2 short4（`played.short4`）

扫描 `out/short4/runs/run-*.manifest.json`。口径（与 `lab/seeds.mjs` 的 `readShort4PlayedSeeds` 对齐，另要求有进度）：
`profile === 'short4'` 且 `status ∈ {stopped, ended}` 且（`counts.checkpoint > 0` 或有 `outcome`）。

- `run-001.manifest.json`：seed **1011**，status `stopped`，`counts.checkpoint = 5`，`outcome.afterRound = 4` → 命中。
- `run-002.manifest.json`：seed 1011，status `running`，无 counts/outcome → 不计。

**注意：1011 因 `arcaneShip` 被 ban 不在三条全可用的目录里**，所以目录内 70 个种子的 `played.short4` 目前全为
`false`（`counts.playedShort4 = []`），1011 记在 `counts.playedShort4OutsideCatalog = [1011]`。之后 short4 打
目录内任何种子，重建目录后对应条目的 `played.short4` 会自动变 `true`（`orderShort4` 也会更新）。

## 5. 分档与各档数量（70 个候选，复奏 legacy 结果）

分档规则（互斥；与 `lab/seeds.mjs` 的 `bucketFor()` 实测一致）：

| bucket | 条件 | 数量 | 种子 |
|---|---|---|---|
| `win` | `victory === true` | **7** | 1030, 1035, 1196, 1338, 1466, 1483, 1492 |
| `ge13` | 负 且 `roundsPassed ≥ 13` | **9** | 1036, 1100, 1264, 1371, 1381, 1399, 1401, 1435, 1472 |
| `lt13` | 负 且 `10 ≤ roundsPassed ≤ 12` | **20** | 1018, 1037, 1065, 1129, 1166, 1195, 1228, 1260, 1263, 1284, 1288, 1303, 1316, 1326, 1328, 1347, 1383, 1389, 1406, 1420 |
| `lt10` | 负 且 `7 ≤ roundsPassed ≤ 9` | **30** | 1009, 1041, 1043, 1046, 1054, 1072, 1076, 1083, 1104, 1107, 1122, 1135, 1141, 1170, 1192, 1197, 1216, 1240, 1257, 1262, 1282, 1287, 1310, 1325, 1334, 1384, 1432, 1440, 1451, 1461 |
| `lt7` | 负 且 `roundsPassed < 7` | **4** | 1012, 1028, 1059, 1250 |

- 7 个胜局与败后 LP：1030（LP 2）、1035（LP 17）、1196（LP 6）、1338（LP 5）、1466（LP 8）、1483（LP 8）、
  1492（LP 10）。70 个候选的复奏总胜率 7/70 = 10.0 %（仅这三个盟约全可用的子集，不代表全部种子）。
- `roundsPassed` 直方图（70 个候选）：5:1 · 6:3 · 7:13 · 8:10 · 9:7 · 10:7 · 11:5 · 12:8 · 13:9 · 14:7。
- 13 个复用基线的候选贡献：win 2、ge13 1、lt13 2、lt10 5、lt7 3；57 个新跑贡献：win 5、ge13 8、lt13 18、lt10 25、lt7 1。
- `played.full` 的 5 个落在：1012（lt7）、1018（lt13）、1035（win）、1036（ge13）、1037（lt13）；
  其余 **65** 个整局未打、70 个 short4 都未打。

## 6. `seeds-catalog.json` 的字段

顶层（节选；完整见文件）：

| 字段 | 含义 |
|---|---|
| `schema` | `sp-seed-catalog/1`（`seeds.selftest.mjs` 用的同名字符串） |
| `line` | `莱塔尼亚 + 奥术 + 精准（复奏 = band_bonus）` |
| `generatedAt` | 本次构建的 ISO 时间（2026-12-21T07:21:08.405Z） |
| `version` / `mode` / `modeId` / `band` / `botStrategy` | `act3autochess@V3_1_1` / `coop1:ABYSS` / `mode_multi_abyss` / `band_bonus` / `legacy` |
| `coreBonds` / `coreBondNames` | `["lethaniaShip","arcaneShip","preciShip"]` 与中文名 |
| `filter` / `bucketRule` / `orderRule` | 筛选、分档、排序规则（字符串，便于前端/人读） |
| `counts` | 扫描数、候选数、各档数量、`playedFull` / `playedShort4` 及其目录外清单 |
| `source` | 数据来源：扫描文件与命令、基线文件与命令、played 的规则与命中的 attempt/run |
| `order` | 整局录制视角的种子顺序（数组，seed 数字） |
| `orderShort4` | short4 视角的种子顺序（额外提供；`order` 是主顺序） |
| `seeds` | 70 个条目，按 seed 升序 |

每个种子条目（实际样例，seed 1492）：

```json
{"seed":1492,"stage":"act3autochess_m11","boss":"boss_11",
 "drawnBans":["deputShip","egirShip","raidShip","siracusaShip","skillfulShip","swiftShip","ursusShip","victoriaShip","visiShip","yanShip"],
 "coreThree":true,"forced":{"victory":true,"roundsPassed":14,"lpLeft":10},"bucket":"win",
 "played":{"full":false,"short4":false}}
```

- `drawnBans`：该 seed 完整的 10 条被禁盟约 bondId（不是只列三条核心）；三条核心盟约保证不在其中。70 条全部是
  10 条。
- `forced`：`victory` / `roundsPassed` / `lpLeft` 来自强制 `band_bonus` 的 legacy 记录顶层（与 botbench 同名字段）。
- `bucket`：`win` / `ge13` / `lt13` / `lt10` / `lt7`，按 §5 规则。
- `played`：`full` = 整局录制已打（§4.1），`short4` = short4 已打（§4.2），两套标记独立。
- 排序（`order`）：先 `played.full === false`，再按难度档 `win → ge13 → lt13 → lt10 → lt7`（对 legacy 由易到难），
  同档内 `roundsPassed` 降序、`lpLeft` 降序、`seed` 升序。`orderShort4` 用同一规则、首键换成 `played.short4`。
  当前 `order` 开头：1492, 1466, 1483, 1196, 1338, 1030, 1472, 1381, 1264, 1100, 1435, 1401, 1371, 1399, 1284,
  1303, 1316, 1326, 1389, 1420, …；结尾（已打）：1035, 1036, 1018, 1037, 1012。
- 与前端加载器联调：`node tools/ai/rl/seeds.selftest.mjs` 通过（`SEEDS SELFTEST OK`）；实际
  `loadSeedCatalog()` 返回 `source: 'catalog'`、70 个 items、首项 `1492:win:胜 R14`、`coreThree` 全 true、
  `bucket` 全有值。

## 7. 怎么刷新

```powershell
# 1) 重新扫描（范围可改 --from/--to；文件名随之改，步骤 4 用 --scan 指向它）
node tools/ai/rl/out/seed-bans.mjs --version act3autochess@V3_1_1 --from 1001 --to 1500 `
  > tools/ai/rl/out/seed-bans-act3-1500.json

# 2) 列出三条全可用、但还没有复奏基线的种子
node tools/ai/rl/build-seeds-catalog.mjs `
  --needs-out tools/ai/rl/out/seeds-catalog/seeds-need-baseline.json --needs-only

# 3) 若上一步写出的 seeds 非空：只跑缺的那些；结果按 seed 累加进 extra 文件
node tools/ai/rl/out/seeds-catalog/run-list.mjs `
  --seeds-file tools/ai/rl/out/seeds-catalog/seeds-need-baseline.json `
  --out tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance-extra.json `
  --manifest tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance-extra-manifest.json `
  --tmp tools/ai/rl/out/seeds-catalog/single --procs 16

# 4) 重建目录（重新读扫描、两个基线文件、recorder/short4 manifests；重算 bucket、played、order、generatedAt）
node tools/ai/rl/build-seeds-catalog.mjs
```

- 第 2 步之后如果 `seeds` 为空，跳过第 3 步（`run-list.mjs` 对空列表会报 `no seeds`）。本次补完后
  `out/seeds-catalog/seeds-need-baseline.json` 是 `{"seeds":[]}`；57 个 seed 的原始清单在
  `legacy-act3-abyss-resonance-extra-manifest.json` 的 `seeds` 与 `run-list.log` 里。
- 扫描范围超出 1500：`--from 1001 --to <N> > out/seed-bans-act3-<N>.json`，然后
  `node tools/ai/rl/build-seeds-catalog.mjs --scan tools/ai/rl/out/seed-bans-act3-<N>.json`；或直接覆盖默认文件。
- 基线文件名变了/多了：`node tools/ai/rl/build-seeds-catalog.mjs --baseline <f1>,<f2>,<f3>`。默认读两个：
  `legacy-act3-abyss-resonance.json`（1001–1060）和 `legacy-act3-abyss-resonance-extra.json`（新跑的）。
- 已打标记不需要手改任何清单：`browser-recorder` 的 attempt manifest 和 `short4` 的 run manifest 每次重建都会
  重新扫描；`browser-recorder-seeds.json` 里旧的 `played`/`untried` 不参与本目录（该文件没有改）。
- 如果候选缺少基线且不想跑，`build-seeds-catalog.mjs --allow-missing` 会跳过它们并照常构建（`counts.missingBaseline`
  记录数量）；正常刷新建议跑完再建。构建时还会校验：基线版本、`band_bonus`、`errors === 0`、以及
  `stageId/bossId` 与扫描一致，任一不符直接报错而不是写入错误条目。

## 8. 局限与注意

- 仅覆盖 `seed 1001..1500`、`act3autochess@V3_1_1`、`coop1:ABYSS`、legacy + 强制 `band_bonus`、`Match` 默认
  rehearsal 6；没有扩到 1500 以外，也没有换版本/座位/其他 bot。
- 复奏基线是「强制 band_bonus + legacy」的机器对局，不是真人结果。`played.full` / `played.short4` 只回答
  “有没有非 discarded 且有进度的 attempt/run”，与胜负无关（例如 1035 已打且复奏胜；1012 已打但复奏 R5 负）。
- 同一个 seed 的 `stage/boss/drawn` 来自 v3.1.1 的 `coop1`（1 个座位）Match 构造；旧 1001–1120 扫描与本次
  1001–1500 扫描在 1001–1120 区间 0 处不一致。`bossId` 不等于对局里的最终首领名称时以记录为准。
- 新基线的 57 场是 16 个并发 Node 子进程跑的（每个子进程各加载一次数据），墙钟 52.94 s 含子进程启动与调度；
  换机器/负载不同，墙钟会变，结果字段由固定 seed + 固定版本/内容决定。本次没有重复跑第二遍做逐条复现性验证
  （同 seed 的确定性由 `run-act3-resonance.mjs` / NOTES-act3-baseline 的既有证据与既有基线支撑）；
  57 条记录与扫描的 stage/boss 逐条一致、所有 band 都为 `band_bonus`。
- short4 目前唯一有进度的 1011 不在目录里（`arcaneShip` 被 ban）；如果希望目录里出现 `played.short4 = true`，
  需要先在目录内某个种子上用 short4 打一局，再重建目录即可。

## 9. 本次新增 / 改动的文件

| 文件 | 说明 |
|---|---|
| `tools/ai/rl/seeds-catalog.json` | **交付**：70 条目录 + order / orderShort4 / counts / source，28,892 字节 |
| `tools/ai/rl/NOTES-seeds-catalog.md` | **交付**：本文件 |
| `tools/ai/rl/build-seeds-catalog.mjs` | 新增：扫描+基线+manifest → 目录（含 `--needs-out` / `--needs-only` / `--scan` / `--baseline`） |
| `tools/ai/rl/out/seeds-catalog/run-list.mjs` | 新增：按任意 seed 列表并发调用 `run-act3-resonance.mjs --single` 并合并基线 |
| `tools/ai/rl/out/seeds-catalog/seeds-need-baseline.json` | 新增：本次补基线前的 57 个 seed 清单（补完后重算为 0 个） |
| `tools/ai/rl/out/seeds-catalog/run-list.log` | 新增：57 场运行进度与汇总 |
| `tools/ai/rl/out/seeds-catalog/single/seed-*.json` / `.log` | 新增：57 个子进程各自的原始记录与日志 |
| `tools/ai/rl/out/seed-bans-act3-1500.json` | 新增：1001–1500 的 stage/boss/drawn 扫描（104,720 字节） |
| `tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance-extra.json` | 新增：57 条新复奏基线（311,630 字节） |
| `tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance-extra-manifest.json` | 新增：57 场运行 manifest（procs、wall、checks） |

没有修改 `server/**`、`tools/botbench.mjs`、既有 NOTES/数据/脚本；没有做 git、没有装依赖、没有联网。
运行 `node tools/ai/rl/seeds.selftest.mjs` 只重建了它自己的 `out/seeds-selftest/` 测试夹具（既有脚本行为）。
