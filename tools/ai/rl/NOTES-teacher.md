# teacher.mjs — 把 rehearsal 变成排序标签

> **本文档记录的是 v1（`sp-teacher/1`）的实现与实测**，保留作历史与对照。
> 现在唯一的事实来源是 [`SCHEMA.md`](SCHEMA.md)（行契约 `sp-teacher/2`：`layerGains` / `layers`、
> `rule` / `bossRound` / `hiddenRound`、`truncated` / `scored`；逐行写入 + 进程级并行），
> v2 的改动与验证见 [`NOTES-schema-fix.md`](NOTES-schema-fix.md)。下文 §5 列的契约缺陷已全部修掉，
> 其中的数字（如 87.1 % 的复现率）现在是 v2 的对照基线。

`tools/ai/rl/teacher.mjs` 把每一局 bot 备战结束时**已经算过、但没有保存**的布局比较抓下来：局面快照 +
候选布局 + 每个候选真实战斗的结果 + 谁赢。用途是给 Python 侧做 learning-to-rank 的监督数据。

**只新建文件**，没有改动 `server/` 下任何一行（钩子见 §2）。

```bash
# 默认参数就是方向里要的那组：solo:FUNNY，20 局，rehearsal 6
node tools/ai/rl/teacher.mjs --seeds 20 --jobs 4 --out tools/ai/rl/out/solo-FUNNY-seed1-20.jsonl
# 另一档难度（对比用；早停在 HARD 上才真的会触发）
node tools/ai/rl/teacher.mjs --configs solo:HARD --seeds 5 --jobs 5 --out tools/ai/rl/out/solo-HARD-seed1-5.jsonl
```

`--rehearsal` 默认 6（`Match.botRehearsal` 上限 8），`--bot` 默认 `legacy` 与 `tools/botbench.mjs` 一致。

---

## 1. 标签规格（契约）

一行 = **一次备战结束时的候选布局比较**（一局 N 个备战 → N 行；同一局每行 `matchSeed` 相同）：

```json
{"matchSeed":1,"round":5,"seat":0,
 "state":{...},
 "candidates":[{"units":[[23,11,4,1],[15,11,7,3]],"leaks":0,"leaderDmg":0,"kills":27,"complete":true}, ...],
 "winner":1}
```

| 字段 | 含义 | 取自 |
|---|---|---|
| `matchSeed` | 对局种子（`Match.seed`，`(opts.seed>>>0)‖1`） | 工具参数 |
| `round` | 备战所在轮次 | `Match.round` |
| `seat` | 座位号 | `PlayerState.seat` |
| `state` | 该座位 `privateView()` 的原始稀疏 JSON（`server/match/player/views.js`），**不编码** | `ps.privateView()` |
| `candidates[].units` | 候选布局：`[uid,row,col,dir]`，只含 chess | 候选 Battle 的 `opts.players[<本座位>].units`（`PlayerState.battleInput`） |
| `candidates[].leaks` | 该座位在该候选战斗里的**计数漏怪**（`leaked` 里 `counted!==false` 的条数） | `battle.result().perPlayer[pid]` |
| `candidates[].leaderDmg` | 该座位对首领池的伤害（`perPlayer.bossDamage`，保留 3 位小数）；普通场为 0 | 同上 |
| `candidates[].kills` | 该座位击杀数（`perPlayer.killed`） | 同上 |
| `candidates[].complete` | `false` = 这一场**没有按战斗自身规则结束**，`leaks` 只是下界（见 §3.3） | 见 §2 的 `battle.step` 观察位 |
| `winner` | **`candidates` 的下标**：rehearsal 选中的那个布局 | 用引擎自己的 `RehearsalScore` 对抓到的战果复算 |

几处约定（都是"值"的约定，不改形状）：

* **`dir` 是数字**：`server/sim/dir.js` 的 `DIRS` 下标（0 UP / 1 RIGHT / 2 DOWN / 3 LEFT），
  与 `tools/ai/rl/obs.mjs` 的 `DIRS.indexOf(pieceDir(piece))` 同一编码。
  ⚠️ `py/supervised.py` 的 `_cand_features` 直接 `float(u[3])`，传字符串会抛 `ValueError`；这一版已按数字输出。
* **`state` 的时点**：候选 Battle 被构造的那一刻，也就是 `arrangeSteps` 里 `applyPlanSteps` **之前** ——
  棋盘还是"计划要摆之前"的样子，候选的 `uid` 能在 `state.board / state.hand / state.temp` 里找到。
  这也意味着 `state.board` 不等于最终上场的棋盘；要与实际上场棋盘对齐，用 `winner` 指向的 `units`。
* **`winner` 不是"这局谁赢"**，是候选下标。`py/supervised.py` 目前写成
  `value_target = 1 if winner == seat`（并按这个口径造了合成数据），与契约冲突，见 §5。
* `units` 里只有 chess：`plannedBoard` 只放计划里的干员，召唤物/装置不在候选布局里。

**`winner` 的自检**：每个备战 flush 时（`ps.endPrep` 里，`applyPlanSteps` 已生效），把实际棋盘
`uid → "r,c"` 与每个候选的 `units` 比对，应当**唯一**匹配一个候选，且就是复算的 `winner`。
20 局 FUNNY 的结果：`match 179 / mismatch 0 / ambiguous 1 / inconclusive 0`
（那 1 例是两个候选**格子完全相同、只有朝向不同** —— `distinctPlans` 的签名含朝向，所以它们是两个合法候选；
比对时我没比朝向，于是"看棋盘"无法区分。不是标签错误。）

## 2. 钩子：只观察，不参与决策

三个包装点，全部**原样透传**、都包在 `try/catch` 里（标签失败绝不影响对局，计入 `capture problems`）：

1. `Match.newBattle`（实例属性覆盖，地址：`server/match/match/combat.js`）
   候选 Battle 的判据是 `fieldId`：`r:<playerId>`（普通轮，`bot.js candidateOpts`）或
   `rb:<playerId>`（最终攻势/隐秘核心，`bot.js bossCandidateOpts`）。这是这两个 id 的唯一产地；
   实战栏位是 `n:`/`b:`，不进标签。包装函数用**同样的参数**调用原函数（含 `{preview:true}`，
   所以 preview 的 logger / `resourceNumbers` 都不变），原样返回，只额外挂两个观察点。
2. 候选的 `battle.step` → 转发函数：记一次 tick 数、记"这一步之后战斗是否已结束"，然后原样调用。
   这一个 bit 就是事后分辨 rehearsal 的 `complete = battle.finished` 与"被 cap 强制结束"的唯一依据。
3. `ps.endPrep`（实例属性覆盖，`MatchPrep.endPrep` 里调用）：flush 该座位的记录并做棋盘自检。只读。

**没有因此改变原有行为**（已确认）：

* 不额外跑任何 Battle：标签全部来自对局本来就在跑的候选战斗；候选的种子、顺序、评分都是引擎自己的。
* 同一 seed 与 `tools/botbench.mjs` 结果一致（胜负 / 轮数 / 错误数）：solo:FUNNY seeds 1–5，两边都是
  `WIN 9 轮 / 0 error`；20 局全部 `WIN 9 轮 / 0 reported errors`。
* 复算的 `winner` 与实际应用的棋盘 179/180 一致（见 §1），即候选战斗的结果确实驱动了同一个选择。
* `--jobs 1` 与 `--jobs 4` 的输出**逐字节相同**（2 局 18 行前缀已核对）。
* 未改动 `bot.js` / `rehearsal.js` / 任何既有文件；`--rehearsal` 默认 6 未改。

## 3. 三个量化事实（20 局 solo:FUNNY，另加 5 局 solo:HARD 作对照）

### 3.1 每局能产出多少样本

**FUNNY：9 个样本/局**（round 1–8 各一次普通备战 + round 9 的最终攻势备战）。
20 局 = **180 个样本 = 914,759 B**（约 894 KiB，平均 5,081 B/行）。
`state` 平均 4,228 B（p50 4,587 / p95 5,555 / max 5,982），其余是候选与标签。
HARD：**14 个样本/局**（13 个普通轮 + 最终攻势），5 局 = 70 样本 = 408,271 B（5,831 B/行，`state` 平均 5,029 B）。
每局 6–12 s 的单机耗时（`--jobs` 并行不改变输出）。

样本数 = "候选 ≥ 2 的备战数"：`distinctPlans(plans).length < 2` 或 `m.botRehearsal === 0` 时不比较、也不产生样本。
20 局 FUNNY 里每一个备战都产生了样本（没有空备战），所以是恒定 9。

### 3.2 去重后的候选数分布

FUNNY（180 个样本，单位=候选数）：

| 候选数 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 | 13 | 14 | 16 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 样本数 | 1 | 3 | 26 | 117 | 14 | 2 | 1 | 3 | 6 | 1 | 1 | 2 | 1 | 2 |

均值 5.5 / p50 5 / p95 10 / min 2 / max 16。HARD（70 样本）：2:1, 3:6, 4:14, 5:40, 6:4, 9:1, 10:3, 11:1，均值 5.0。

* 普通轮：`min(maxCandidates, candidateLimit)` = `min(16, 6 + extra + more)`，所以 **5–6 个**是常态
  （`REHEARSAL_VARIANTS` 5 个变体去重后常留 4–5 个，再加上位置/连锁/伤害站位候选），
  场上干员少的开局轮只有 2–4 个。
* 最终攻势备战：`extra`/`more`（`leaderChainPlan`、body plans、`faDamageLineups`、strike、devour 变体）
  把上限抬到 16（`REHEARSAL_MAX_CANDIDATES`），实际 9–16 个。
* **去重是真的**：180 个样本里 0 个样本出现两个 (uid, 格子) 完全相同的候选。
* **去重前的候选数无法从外面观测**：`plans` 数组只活在 `arrangeSteps` 内部，`distinctPlans` 也没导出，
  只能看到"去重 + 截断之后"的列表。要报"去掉了几个重复"，需要在 `bot.js` 加一个只读计数导出
  （例如 `createRehearsalSteps` 的 `stats` 里带 `plans.length` / `distinct.length`）。这属于 §5 的契约补充。
  间接证据：候选中存在"格子全同、只有朝向不同"的对（FUNNY 里 3 例），说明去重签名含朝向，
  且"格子相同"并不等于重复。

### 3.3 早停 / 截断导致的不完整标签比例

| | FUNNY 20 局 | HARD 5 局 |
|---|---|---|
| 候选总数 | 988 | 350 |
| `complete=false` | **51 (5.2 %)** | **16 (4.6 %)** |
| ├ 早停（漏怪数已超过当前最优） | **0 (0.0 %)** | 4 (1.1 %) |
| └ tick cap（时限 + 5 s，boss 场是倒计时） | 51 (5.2 %) | 12 (3.4 %) |
| 从未跑（job 被丢弃） | 0 | 0 |

关键事实：**FUNNY 上早停一次都没有触发**。直接探针（同参数跑满一局，包住
`RehearsalScore.prototype.alive`）显示 `alive()` 被调用 2765 次、返回 false 0 次。原因：
早停只在"第 64k 个 tick 检查点"上、且当前漏怪数 **已经超过** 当前最优时才成立；而 FUNNY 上
953/988 个候选漏怪 0，有漏怪的候选其漏怪几乎都落在战斗的最后 ~64 tick 内（最后一个敌人漏掉时战斗就结束了），
检查点根本看不到。HARD 上早停确实会触发（4 次），且每次都满足 `leaks > 当前最优`（1 > 0），语义与引擎一致。
→ 处理方案：**按事实分开记**。契约只有一个 `complete` 布尔，但两个子类可以从数上分开：

* 早停截断的候选，其 `leaks` 一定 **大于** 最终最优的完整候选的 `leaks`（这正是早停的判据 `alive()`）；
* tick cap 截断的候选没有这个性质（它可能是 0）。

所以 Python 侧可以 `complete=false && leaks > min(complete leaks)` ⇒ 早停（下界很松、直接丢弃或只做单边 hinge），
否则 ⇒ cap 截断（下界较紧）。本节表格里的 split 就是这么数出来的。若想彻底不依赖这条推断，
契约应加一个 `truncated: "stop"|"cap"|"none"` 字段（见 §5）。

另外：不完整的 51 个 FUNNY 标签**全部来自最终攻势备战**（round 9；`faRehearsalTicks` = 240 s 游戏时间的倒计时，
boss 场本身没有时限），HARD 的 12 个 cap 截断也都在 round 14 的 boss 备战里，4 个早停在普通轮（round 8/13）。
即"不完整标签"基本是 boss 轮现象，普通轮的标签 99% 以上完整。

### 3.4（必须知道）四字段常常分辨不出 winner：`layerGains` 缺在契约外

引擎的排序链是 **漏怪数 → 队长伤害 → `layerGains` 之和（§37.37）→ 旧 score（击杀、序号）**，
其中 `layerGains` 不在契约里。实测：

* 只用契约四个字段、按引擎的字典序取 argmax，与记录里的 `winner` 不一致的比例：
  **FUNNY 普通轮 40/160 (25 %)**、HARD 普通轮 12/65 (18.5 %)；boss 轮更高（FUNNY 15/20、HARD 4/5）。
* 直接探针（10 局 FUNNY + 5 局 HARD，包住 `RehearsalScore.prototype.note`）显示：最后一次"换人"是
  **`layerGains` 打平后由它决定**的比例 16/90 = **17.8 %**（FUNNY）、12/70 = **17.1 %**（HARD）；
  由队长伤害决定的 7.8 % / 7.1 %；由击杀/序号决定的只有 1.1 % / 1.4 %。
* `winner` 落在下标 0（默认计划）的比例 121/180 = 67 %（FUNNY）、47/70 = 67 %（HARD）。
* FUNNY 的 180 个样本里 **150 个（83 %）**全部候选的 (leaks, leaderDmg, kills) 完全相同 ——
  普通场 leaks 几乎恒为 0、leaderDmg 恒为 0，能区分的只有 `layerGains` / 击杀。
  也就是说：**FUNNY 的标签大部分是"没有偏好"**，真正带排序信息的是少数样本。

结论：想训练"预测 rehearsal 的选择"，光有 4 个字段学不到 1/6 的标签；`layerGains` 需要进契约（§5）。
若目标是"预测战斗结果"（leaks/leaderDmg/kills 回归）而不是"预测选择"，四字段仍可用，只是 FUNNY 的可分性很差。

## 4. 多随机种子标签分布方案（建议，本次未实现）

### 4.1 为什么需要

rehearsal 每个候选**只跑一个种子**，而这个种子是引擎固定的：

* 普通轮：`deriveSeed(match.seed, 'n:<round>:<seat>')` —— 同一候选跨对局会换种子，但**同一局同一轮的
  所有候选共用一个种子**（配对比较，方差比独立抽样小很多）；
* 最终攻势/隐秘核心：`deriveSeed(0xA11CE, 'fa:<round>:<seat>')` —— **与 `matchSeed` 无关**。
  所以 20 局里 round 9 的 20 个 boss 备战，候选打的是**同一场战斗**（波次 RNG 完全一样）；
  跨局重复的 boss 标签几乎是同一条信息。

于是"这个布局好不好"本身就是一个分布（漏怪数对波次 RNG 敏感），单种子标签是有噪声的样本，
而 boss 轮连噪声都不换。

### 4.2 建议的形状（加法式，不破坏现有读取方）

保留现有字段（对局自己那次跑，`seed` 就是引擎给的），**新增**每个候选的多次结果：

```json
{"matchSeed":1,"round":9,"seat":0,"state":{...},
 "candidates":[{"units":[...],"leaks":0,"leaderDmg":200000,"kills":14,"complete":true,
                "seed":271828,
                "runs":[{"seed":271828,"leaks":0,"leaderDmg":200000,"kills":14,"complete":true},
                        {"seed":314159,"leaks":1,"leaderDmg":181002.5,"kills":12,"complete":false},
                        {"seed":161803,"leaks":0,"leaderDmg":200000,"kills":17,"complete":true}]}],
 "winner":3,
 "repeats":3}
```

`runs[0]` 恒等于该候选在对局里的那一次（与顶层字段一致），`winner` 仍按下标指向"对局里实际选中的候选"；
另外给一个 `repeatWinner`（同一种子集合下按均值/多数重新排出来的胜者），Python 侧可以二选一当目标。

训练侧两种用法（推荐第一种）：

1. **配对比较**：同一候选集合、同一个 `seed` 下取两个候选的差 —— 方差被公共波次消掉，
   这是 rehearsal 自己就在用的比较方式；`runs` 可以展开成 K 组 pair。
2. **均值 + 方差**：把 K 次 (leaks, leaderDmg, kills) 的均值当回归目标，方差当样本权重
   （或做 heteroscedastic loss），用于 value head。

### 4.3 实现路径（不需要改 `bot.js`）

候选 Battle 的 `opts` 是自包含的普通对象（`_normalOpts` 里 `structuredClone(this.wave)`），
只有 boss 场的 `sharedBoss` 是活的 `SharedBossPool`；而 `opts.boss = {poolHp, poolMax}` 已经带上了重建它所需的一切。
所以 `teacher.mjs` 里可以：

1. `consider()` 时留一份 `opts`（不 clone `sharedBoss`，只留 `boss.poolHp`）；
2. 该备战 flush 时（对局还活着、`m.dispose()` 之前）用
   `m.newBattle({ ...opts, seed: deriveSeed(base, 'x:<i>'), fieldId: 'x:<pid>', sharedBoss: <boss 场用 new SharedBossPool(poolHp) 重建> }, { preview: true })`
   再跑 K−1 次，用与 rehearsal 相同的 cap（普通轮 `rehearsalCap(wave.timeLimit)`、boss 轮 `faRehearsalTicks`）步进到底；
   `fieldId` 用 `x:` 前缀，`consider()` 就不会把额外战斗当成候选；
3. 每次按 `battle.result().perPlayer[pid]` 取三元组写进 `runs`（截断的也记 `complete:false`，下界语义不变）。

守则：**额外战斗只写标签，绝不能回灌到对局**（不在 `job` 的工厂里、不改 `job.best`、不改 `ps`）。
成本约 K × 候选数 × 单候选步进耗时（本数据里一局 6–12 s，其中包含全部非 rehearsal 的 bot 决策，
rehearsal 只占一部分），所以默认 `K=1`、`--repeats K` 显式开，
建议 K=3（`runs` 的存储增量约 3× 的标签部分，`state` 不重复）。

先做的一步测量：用 K=3 只跑一个难度、100 个备战，报 `P(两候选在某个 seed 下排序翻转)` ——
这个数直接决定 K 要多大；它也能量化"boss 轮跨局同种子"造成的标签重复率（本文件 §4.1 已指出结构，
但没实测翻转率，留作下一步）。

## 5. 契约需要修正的地方（按影响排序）

1. **`winner` 语义冲突（必须定）**：本文的 `winner` = 候选下标；`py/supervised.py` 现有代码
   `value_target = 1.0 if winner == seat`、`py/smoke.py` 的合成数据 `"winner": seat` 把它当成"座位号 /
   这局该座位赢"。两种含义不能共用同一个键。建议：`winner` 保持=候选下标（rehearsal 的唯一产物，
   也是排序学习的直接标签），另加 `seatWon: bool` 表示对局结果；或把 Python 侧的 `value_target`
   改成 `winner == argmax(utility)` 并让 `candidate_utility` 对齐引擎排序链。
2. **缺 `layerGains`**：引擎第 3 个 tiebreak，实测 17–18 % 的 winner 由它决定（§3.4），
   只给 4 个字段时约 25 % 的样本无法从标签复现选择。建议加 `layers: int`（`Σ perPlayer.layerGains`，与
    `RehearsalScore.note` 的 `gain` 完全同源）。
3. **缺"是否 boss 场"标志**：boss 场的排序规则不同（`§37.61` 先比
   `leaderDmg × (1 − leaks/150)`，且**不做早停**），普通场才是"先比漏怪数"。Python 侧没有 `bossRound`
   信息就无法用对规则。建议加 `boss: bool`（或直接给 `rule: "normal"|"boss"`）。
4. **`dir` 的值编码**：定为 `DIRS` 的数字下标（与 `tools/ai/rl/obs.mjs` 一致）；`supervised.py`
   的 `float(u[3])` 依赖这一点，若改回字符串需要同步改。
5. **`state` 没有版本/单位**：`state` 是 `privateView` 原样，字段会随游戏版本变；建议每行加
   `version`（`toolVersion`）与 `stateSchema` 版本号，否则 Python 的 `state_to_records` 会在数据版本变化后
   静默漂移。
6. **去重前候选数不可观测**（§3.2）：需要在 `bot.js` 暴露一个只读计数（例如 `createRehearsalSteps` 的
   `job.stats` 加 `plans` / `distinct` 两个数），否则"候选常常重复"这件事只能定性描述。
7. 可选：`truncated: "stop"|"cap"|"none"` 明确区分两种下界（§3.3 现在用数值关系推断）。

## 6. 复现与产物

| 文件 | 内容 |
|---|---|
| `tools/ai/rl/teacher.mjs` | 导出工具（本文件 §2 的钩子） |
| `tools/ai/rl/NOTES-teacher.md` | 本文件 |
| `tools/ai/rl/out/solo-FUNNY-seed1-20.jsonl` | 20 局 solo:FUNNY，180 行，914,759 B |
| `tools/ai/rl/out/solo-HARD-seed1-5.jsonl` | 5 局 solo:HARD，70 行，408,271 B |

工具在 stderr 逐局打印进度，stdout 打一张汇总表（样本数、候选数分布、不完整标签分类、winner 自检、字节数）。
`--quiet` 关掉逐局进度。数据文件放在 `tools/ai/rl/out/`，如需留在本机，可加进 `.git/info/exclude`。
