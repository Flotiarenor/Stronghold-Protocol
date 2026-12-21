# `tools/ai/rl/SCHEMA.md` — teacher JSONL 的行契约 `sp-teacher/2`

本文件是**唯一事实来源**：行里每个字段的定义、单位、标签语义，以及「不完整标签」的处理约定。
`tools/ai/rl/teacher.mjs` 负责写出它，`tools/ai/rl/py/supervised.py`（以及任何新的训练/分析脚本）
按它读取。两者冲突时以本文件为准，并同步改两边。

- 生产方：`tools/ai/rl/teacher.mjs`（`--verify` 自检本文件的全部不变式）
- 消费方（已实现）：`tools/ai/rl/py/supervised.py`（`--verify-data` 独立复算 `winner`）
- 正式数据集：`tools/ai/rl/out/coop1-abyss-v2/`（`coop1-abyss-v2.jsonl` + `-manifest.json`）
- 旧契约（`sp-teacher/1`，没有 `schema` 字段）见 §8；它的读取方在下面每个字段都给了默认值。

---

## 1. 行 = 一次 bot 备战结束时的候选布局比较

一局有 N 次备战（轮 1…N）就写 N 行；同一局的行 `matchSeed` 相同。行按 `(matchSeed, round, seat)` 排序。

```json
{"schema":"sp-teacher/2","matchSeed":1001,"round":14,"roundBand":"main","seat":0,
 "rule":"boss","bossRound":true,"hiddenRound":false,
 "state":{ "...": "该座位 privateView() 的原始 JSON" },
 "candidates":[
   {"units":[[17,12,4,2],[22,11,4,2]],"leaks":0,"leaderDmg":3980000.0000000005,"kills":6,
    "layerGains":{"sargonShip":6},"layers":6,"complete":true,"truncated":null,"scored":true},
   {"units":[[17,12,4,1],[6,12,6,1]],"leaks":1,"leaderDmg":0,"kills":4,
    "layerGains":{},"layers":0,"complete":false,"truncated":"stop","scored":false}
 ],
 "winner":0}
```

`candidates` 的**顺序就是 rehearsal 的顺序**，不能重排：引擎最后一个 tiebreak 是候选下标
（越早越好），所以顺序本身是标签的一部分。

---

## 2. 顶层字段

| 字段 | 类型 | 单位 / 取值 | 含义 |
|---|---|---|---|
| `schema` | string | 固定 `"sp-teacher/2"` | 行契约版本。旧数据没有这个字段。 |
| `matchSeed` | int | 对局种子 | `Match.seed`（`(opts.seed >>> 0) ‖ 1`）。同一局的样本必须整体落在一个 split 里。 |
| `round` | int | 回合号，1 起 | 这次备战所在回合。 |
| `roundBand` | string | `"early"` \| `"main"` | `"early"` = `round ≤ 4`，`"main"` = `round ≥ 5`。**R1–R4 保留但打标**：实测那里候选之间几乎没有区分度（判别率 15–18 %），下游默认用 `main`（`supervised.py --band main`）。 |
| `seat` | int | 座位号，0 起 | `PlayerState.seat`。coopN 一局有 N 行前缀各不同。 |
| `rule` | string | `"normal"` \| `"boss"` | 本行的排序规则。`"boss"` = 引擎的 `bossField`（最终攻势 **R14** 与隐秘核心 **R15**，两者同规则）。等价于引擎 `battle.kind === "boss" \|\| "hidden"`。 |
| `bossRound` | bool | | `round === gd.bossRound`（ABYSS 是 R14，最终攻势）。 |
| `hiddenRound` | bool | | `round === gd.hiddenRound && round !== gd.bossRound`（ABYSS 是 R15，隐秘核心）。只有在 R14 通关且满足 `hiddenEligible` 时才会出现，所以 `coop1:ABYSS` 现在的数据里全是 `false`。 |
| `state` | object | 原始 JSON | 该座位 `ps.privateView()`（`server/match/player/views.js`）在**候选 Battle 被构造时**的快照，即 `applyPlanSteps` **之前**的棋盘。棋盘 / 手牌 / 临时区里的棋子都带 `uid`，候选的 `units` 用 `uid` 引用它们。这里不做任何编码，编码属于读取方。 |
| `candidates` | array | ≥ 2 且 ≤ 16 | 见 §3。 |
| `winner` | int | `0 ≤ winner < |candidates|` | **`candidates` 的下标**（不是座位号）。引擎 `RehearsalScore.index` 的复算结果，也就是这次备战真正应用的布局。 |

### `rule` / `bossRound` / `hiddenRound` 三者的一致性

`rule == "boss"` ⟺ `bossRound || hiddenRound`。三者都写出来是为了让读取方不必知道具体模式的
回合编号：**排序规则只看 `rule`**，`bossRound`/`hiddenRound` 只用于分析（"这条是 R14 还是 R15"）。

---

## 3. 候选字段

| 字段 | 类型 | 单位 / 取值 | 含义 |
|---|---|---|---|
| `units` | array | `[uid, row, col, dir]` | 候选布局里**上场的棋子**（只有 chess）。`uid` 指向 `state` 里的棋子；`row`/`col` 是格子；`dir` 是 `server/sim/dir.js` `DIRS` 的**数字下标**：`0` UP / `1` RIGHT / `2` DOWN / `3` LEFT。 |
| `leaks` | int | 个（敌人） | 该座位在那个候选战斗里的**计数漏怪**：`perPlayer.leaked` 里 `counted !== false` 的条数。 |
| `leaderDmg` | number | 伤害点 | 该座位对首领池的伤害 `perPlayer.bossDamage`，**钳到 ≥ 0 且不做舍入**。普通场是 `0`。不做舍入是刻意的：一个被所有候选打空的 boss 池结束时是同一个整数，候选之间只在浮点求和的末位上有差别，而引擎就用那个差别决定胜者（`R14` 上实测约 1 % 的行）。 |
| `kills` | int | 个（敌人） | 该座位在那个候选战斗里的击杀数 `perPlayer.killed`。 |
| `layerGains` | object | `{bondId: layers}` | 该场战斗里这个座位获得的 IN_BATTLE 层数（`perPlayer.layerGains`，§37.37），按 bond/特质 id 聚合。`{}` 表示没有。数值是层数（一般为整数）。 |
| `layers` | number | 层 | **`Σ layerGains`** = 引擎的第三个 tiebreak（`RehearsalScore.note` 里的 `gain`）。它和 `layerGains` 是冗余的（一个是标量、一个是明细），但标量是排序用的，明细是诊断用的，两边都必须能互相验证。 |
| `complete` | bool | | 候选战斗是否**按自身规则**结束（引擎的 `complete = battle.finished`）。 |
| `truncated` | string \| null | `null` \| `"stop"` \| `"cap"` | 不完整的原因，见 §5。`complete === (truncated === null)`。 |
| `scored` | bool | | 引擎的 `RehearsalScore.note()` 是否对这个候选做过决定，即它有没有进入排序。`scored === (truncated !== "stop")`。 |

### `dir` 为什么是数字

与 `tools/ai/rl/obs.mjs` 的 `DIRS.indexOf(pieceDir(piece))` 同一编码，也直接就是模型要的离散特征；
`supervised.py` 用它算候选的平均行/列，不需要再做字符串映射。（v1 的这条约定不变。）

### `leaderDmg` / `layers` 的量纲

`leaderDmg` 是首领池 HP 上的伤害点（ABYSS 的池子约 4e6 量级），`layers` 是层数（个位数到几十）。
两者**不要**再压缩/四舍五入：读取方自己决定怎么归一化（`supervised.py` 用 `log1p` 压缩）。

---

## 4. 引擎的排序链（`winner` 的定义）

`server/sim/rehearsal.js` 的 `RehearsalScore.note()`，按候选出现顺序逐个 `note`：

```
对每个 scored 候选 c（下标 i）：
  leaks = c.leaks, boss = max(0, c.leaderDmg), gain = Σ c.layerGains, score = -1000·leaks + kills - 0.01·i

  if rule == "boss" 且 已有一个候选 且 (boss > 0 或 当前最优 boss > 0):
      value = boss · max(0, 1 - leaks/150)          # FA_LEAK_SECONDS = 150
      best  = 当前最优 boss · max(0, 1 - 当前最优 leaks/150)
      if |value - best| > 1e-6:
          value < best → 不换；否则换
          （换完直接进入下一个候选）
  # 普通场（以及 boss 场 value 打平时）的比较，严格字典序：
  if leaks < 当前最优 leaks
     or (leaks 相同 and boss > 当前最优 boss)
     or (leaks 相同 and boss 相同 and gain > 当前最优 gain)
     or (leaks、boss、gain 全相同 and score > 当前最优 score):
      换
```

初始 `当前最优 = { leaks: +∞, boss: -∞, gain: -∞, score: -∞, index: 0 }`，所以**第一个 scored 候选
一定会成为当前最优**；如果一个 scored 候选都没有（理论上不发生：早停的前提是已经有一个最优），
`winner` 就是 `0`。

要点：

* **`leaks` 优先**：一次计数漏怪比任何队长伤害差都重要（普通场）。
* **boss 场不再先比 leaks**：先比 `leaderDmg × (1 − leaks/150)`，且差值在 `1e-6` 以内视为打平、
  落回上面的字典序。
* **`layers` 是第三个 tiebreak**：v1 没有这个字段，所以 v1 的行里约 13 % 的 `winner` 无法复现
  （`coop1:ABYSS` R5+：87.1 %）。补上后实测 100 %（见 `NOTES-schema-fix.md`）。
* **序号（`-0.01·i`）只在完全打平时起作用**：所以候选顺序不能重排。
* `scored === false` 的候选不在上面这段循环里（它们可能让其他候选"看起来更好"，见 §5）。

---

## 5. 不完整标签：`truncated` 的三种值与处理约定

一次 rehearsal 里，候选的战斗有三种收尾方式。**区分它们靠 `truncated`，不要靠数值推断**
（v1 只能靠 `complete` + 数值关系猜，这就是缺陷之一）。

| `truncated` | `complete` | `scored` | 引擎怎么做的 | 标签性质 | 训练侧约定 |
|---|---|---|---|---|---|
| `null` | true | true | 正常 `note` | 完整结果 | 正常 pairwise，辅助目标可用 |
| `"stop"` | false | false | **早停**：它的计数漏怪已经超过当时最优，rehearsal 当场放弃它，没有 `note` | 观测值全是**下界**（`leaks` 只会更多）⇒ 效用只是**上界** | **排除 pairwise**；只用单边 hinge `pred ≤ utility_upper + margin` |
| `"cap"` | false | true | 到 tick 上限（场地时限 + 5 s；boss 场是 `faRehearsalTicks` 的倒计时）被 `forceEnd('timeout')`，然后**照常 `note`** | 观测值是下界，但**引擎就是用它排的序** | 照常 pairwise（训练目标是复现 rehearsal 的选择）；辅助回归只用完整候选 |

关于方向的说明（这是 v2 相对 v1 的一个修正）：效用随 `leaks` **递减**，所以「`leaks` 是下界」
推出「观测效用是**上界**」。正确的一边是 `pred ≤ upper`；v1 的 `relu(lower - pred)` 把观测效用
当下界往上推，方向是反的。

`leaks` 是下界 ⇒ `value_target` 里"零漏怪"这件事对 `cap` 候选是未知的（见 §6）。

---

## 6. 行级训练目标（读取方的约定，不是行里的字段）

行里**没有**"这局谁赢"这种对局结果（teacher 在备战结束时取标签，那时本轮还没打完）。
所以行级 0/1 目标只能是可观测的代理，`supervised.py` 的定义是：

```
value_target = 1  当且仅当  candidates[winner] 满足：
                     scored 且 truncated == null 且 leaks == 0
              = 0   其它情况（含"winner 是 cap 候选/不完整"，这类行数在 --verify-data 里单独报）
```

含义是"**被选中的那个方案零漏怪**"（干净守住本轮 / boss 场不掉 LP）。它是真实观测到的战斗结果，
不是编造的对局胜负。`coop1:ABYSS` 正式数据里 winner 不完整的行约 1.5 %。

`aux_target`（辅助头回归）默认取 `candidates[winner]` 的 `(leaks, leaderDmg, kills)`，标准化后
3 维；winner 不可用时退回所有 `scored` 候选的均值（`supervised.py --aux-from`）。

---

## 7. 不变式（`teacher.mjs --verify` 逐行检查）

一份合格的 `sp-teacher/2` 数据必须满足：

1. `schema == "sp-teacher/2"`。
2. `|candidates| ≥ 2`；`winner` 是 `[0, |candidates|)` 内的整数（`supervised.py` 另外接受 `-1` = 无效）。
3. `complete == (truncated is null)`。
4. `scored == (truncated != "stop")`。
5. `layers == Σ layerGains`（误差 < 1e-9）。
6. `roundBand == ("early" if round ≤ 4 else "main")`。
7. `rule == "boss"` ⟹ `bossRound || hiddenRound`；`bossRound == (round == 该模式的 bossRound)`，
   `hiddenRound == (round == 该模式的 hiddenRound 且 != bossRound)`。
8. `candidates[winner].scored`（唯一例外是"一个 scored 候选都没有"的行，此时 `winner == 0`）。
9. 行按 `(matchSeed, round, seat)` 严格递增，`(matchSeed, round, seat)` 不重复（合并时强制）。
10. `candidates` 顺序 = rehearsal 顺序（无外部可验证的判据，属于生产方的承诺）。

`teacher.mjs --verify FILE` 会打印违反计数（正常应为 `none`）与两个复现率：

* **full engine rule**：用 §4 的完整规则从行里复算 `winner`，应当接近 **100 %**；
* **three fields only**：只用 `leaks`/`leaderDmg`/`kills` + 序号（v1 能做到的全部），
  这就是"缺字段时"的复现率，用来量化 §3 那几个字段值多少钱。

---

## 8. 与 v1（`sp-teacher/1`，无 `schema` 字段）的差异

| 变化 | v1 | v2 |
|---|---|---|
| `winner` 语义 | 一直是候选下标，但 `supervised.py` 误当座位号用 | 候选下标，读取方按 `candidates` 下标解释 |
| `layers` / `layerGains` | 缺 | 有（第 3 个 tiebreak） |
| `rule` / `bossRound` / `hiddenRound` | 缺（无法知道该用哪套排序规则） | 有 |
| 截断原因 | 只有 `complete`，两种截断要靠数值关系猜 | `truncated` 明确区分 `"stop"` / `"cap"` |
| 候选是否被引擎排序 | 缺 | `scored` |
| `leaderDmg` | 3 位小数 | 精确浮点（不做舍入） |
| `roundBand` | 缺 | `"early"` / `"main"` |
| 写出方式 | 整个批次结束后一次性写文件 | 每行 prep 结束时立即 append（崩溃不丢已写部分） |
| 并行 | 单进程内 worker_threads | 独立 node 进程（`--procs`），各自一个分片文件 |

读取方对 v1 行的默认值（`supervised.py` 已实现）：`layers = 0`、`rule = "normal"`、
`truncated = null if complete else "stop"`、`scored = (truncated != "stop")`、
`roundBand` 由 `round ≤ 4` 推出。**v1 的 cap 候选会被当成 stop**，这是 v1 无法精确复现的一部分。

---

## 9. 生产与复现

```bash
# 正式数据集（12 个 OS 进程；每个进程写自己的分片，最后合并）
node tools/ai/rl/teacher.mjs --configs coop1:ABYSS --seed 1001 --seeds 6300 \
  --rehearsal 6 --procs 12 --out tools/ai/rl/out/coop1-abyss-v2/coop1-abyss-v2.jsonl

# 单进程直接写出（跑一个分片，或调试）
node tools/ai/rl/teacher.mjs --configs solo:FUNNY --seeds 20 --out /tmp/x.jsonl

# 崩了之后只合并已有分片（分片名里带 seed 区间）
node tools/ai/rl/teacher.mjs --merge-only --out tools/ai/rl/out/coop1-abyss-v2/coop1-abyss-v2.jsonl \
  --wall-seconds <原 run 打印的墙钟>

# 自检
node tools/ai/rl/teacher.mjs --verify tools/ai/rl/out/coop1-abyss-v2/coop1-abyss-v2.jsonl
python tools/ai/rl/py/supervised.py --verify-data tools/ai/rl/out/coop1-abyss-v2/coop1-abyss-v2.jsonl
```

输出目录里：

| 文件 | 内容 |
|---|---|
| `<tag>.jsonl` | 合并后的正式数据（本文件描述的行） |
| `<tag>-part<i>-s<a>-<b>.jsonl` | 每个进程的分片（崩溃安全的单位；`--merge-only` 的输入） |
| `logs/<tag>-part<i>-s<a>-<b>.log` | 该进程的逐局进度与汇总表 |
| `<tag>-manifest.json` | 配置、seed 区间、行数、体积、按轮次/规则分布、截断分布、winner 复现率、每个分片的耗时 |

`manifest.json` 的 `winnerReproduction` 是 `teacher --verify` 的结果（`full` / `threeField` /
`rowsMain`），`truncated` 是候选级计数（`stop` / `cap`）。

---

## 10. 不在契约里的东西

* `state` 的**内容**：它是 `privateView()` 原样，字段随游戏版本变。读取方必须容忍未知字段
  （`supervised.py` 的 `state_to_records` 是通用压平器）。行里只有 `schema` 标出契约版本，
  数据集的 `toolVersion` 与配置在 manifest 里。
* 候选的**战场种子**、`battle.result()` 的其余字段、preview 的 logger 输出：都不写出。
* "实际应用的棋盘与 `candidates[winner]` 一致"这个检查发生在**采集时**（`teacher.mjs` 的
  `checks`，写入日志与 stdout 的汇总表，不进 JSONL）。遇到"同格子不同朝向"的候选会记为
  `ambiguous`（不是错误：`distinctPlans` 的签名含朝向）。
* 模型的观测编码（记录 / 候选特征的维数）：属于 `supervised.py` 与 `model.py`，不属于行契约。
