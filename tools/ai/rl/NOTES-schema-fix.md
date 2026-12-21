# schema 修复记录：`sp-teacher/2`、`winner` 复现率、正式数据集

本文件记录一次契约修复：`tools/ai/rl/teacher.mjs` 的标签缺三个字段（`layerGains` / boss 轮标志 /
截断原因），加上 `winner` 被 Python 侧当成座位号、输出只在最后写一次、并行用 worker_threads。
行契约的权威定义见 [`SCHEMA.md`](SCHEMA.md)；本文只记录**改了什么、验证了什么、花了多少**。

## 0. 结论摘要

| 问题 | 处理 | 证据 |
|---|---|---|
| 缺 `layerGains`，~30 % 的行由它决定胜负 | 每候选补 `layerGains`（明细）+ `layers`（Σ，引擎的第 3 个 tiebreak） | 同一份正式数据：三字段 85.46 % → 补 `layers` 99.24 % → 再加 boss 规则 **100 %**（R5+）；v1 数据的上限 87.13 % |
| 缺 boss 轮标志 | 每行补 `rule` / `bossRound` / `hiddenRound` | boss 规则改变选择的行占 0.5–1.8 %（探针/正式数据） |
| 缺截断原因 | 每候选补 `truncated: null\|"stop"\|"cap"` + `scored` | 探针：stop 26.5 %、cap 2.8 %；两者处理方式不同（§4） |
| `winner` 语义错 | `supervised.py` 按**候选下标**解释；行级目标改成「被选中的方案零漏怪」 | 自测断言 + `--verify-data` |
| `dir` 类型 | 一直是 `DIRS` 数字下标，未改；补进文档 | `SCHEMA.md` §3 |
| 崩溃丢整批 | 每行 prep 结束时立即 `writeSync` | kill 一个进程后分片完好、可合并（§5） |
| `--jobs` 用 worker_threads | 换成 `--procs N` 独立 node 进程；`--jobs` 退化为别名 | 12 进程跑了正式数据（§6） |

改动的文件（全部在 `tools/ai/rl/` 下，没有动 `server/**` 或 `tools/botbench.mjs`）：

- `teacher.mjs`：新字段、逐行写入、进程级编排、`--verify`、`--merge-only`、manifest
- `py/supervised.py`：读取适配、排序标签、截断处理、boss 规则、`--verify-data`、`--band`
- `run-parallel.mjs`：调用改成 `--procs 1`（它现在是 teacher 自带并行的旧包装）
- `SCHEMA.md`（新）、本文件（新）；`NOTES-teacher.md` 顶部加了「v1 历史」指针

## 1. `teacher.mjs` 的改动

1. **补字段**（定义见 `SCHEMA.md` §3）：
   - `layerGains`：`perPlayer.layerGains` 原样（按 bond id 的层数），`layers` = `Σ`，
     用**引擎自己的表达式**算（`Object.values(...).reduce((s,n)=>s+(Number(n)||0),0)`），
     所以和 `RehearsalScore.note` 里的 `gain` 逐位相同。
   - `rule` / `bossRound` / `hiddenRound`：`rule` 取自候选 Battle 的 `opts.kind`
     （就是引擎 `bossField()` 读的那个字段），`bossRound` / `hiddenRound` 取自 `m.gd` 与该行的 `round`。
   - `truncated` / `scored`：`complete = wasFin || fin`；`ended = battle.finished`（cap 时 rehearsal 会
     `forceEnd`，所以 cap 候选的 `ended` 为真、stop 候选为假）；`scored = ended && !synthetic && pp`。
     于是 `truncated = complete ? null : (scored ? "cap" : "stop")`。
   - `roundBand`：`round ≤ 4` → `"early"`，否则 `"main"`（R1–R4 保留但打标）。
   - `leaderDmg` 不再 `round3`：改成引擎比较用的精确值（钳到 ≥ 0）。
2. **逐行写入**：`openSync(out, 'w')` 一次，之后每个 prep 结束 `writeSync(fd, JSON.stringify(row) + '\n')`。
   一行一次 write，进程被 kill 时已写出的行都在 OS 里。
3. **进程级编排**：`--procs N` 把 seed 区间切成 N 段连续任务，spawn N 个 `node teacher.mjs --procs 1`
   子进程（各自一个分片文件 + 日志），父进程每 60 s 打一次心跳，最后流式合并（按分片顺序，
   不排序也不吃内存）、检查 `(matchSeed, round, seat)` 重复、写 manifest、跑 `--verify`。
   没有给线程池设 CPU 亲和掩码。
4. **崩溃恢复**：`--merge-only` 只扫描磁盘上已有的 `<tag>-part*-s<a>-<b>.jsonl`（区间写在文件名里），
   合并时检查文件是否以换行结尾——不以换行结尾说明是"写到一半被杀"的那一行，显式丢弃并告警。

## 2. `supervised.py` 的改动

| 位置 | 改动 |
|---|---|
| `cand_flags` / `row_band` / `row_boss` | 读 v2 字段；**v1 行**按 §8 的默认值兼容（缺 `scored` 时 `= truncated != "stop"`，缺 `layers` 时 `= 0`） |
| `row_utilities` | 排序标签：普通场 `-leaks/max_leaks`，boss 场 `key/(1+key)`（`key = leaderDmg·(1−leaks/150)`，行内严格单调）；`layers` → 队长伤害 → 击杀作为 tiebreak，按 `TIE_EPS=1e-3` 加权 |
| `winner_from_row` | 引擎完整排序链的**独立 Python 复现**（供 `--verify-data` 与自测断言） |
| `build_sample` | `winner` = 候选下标；`value_target` = 「`candidates[winner]` 被引擎排序、完整、`leaks == 0`」；`aux_from` 默认 `"winner"`；`band` 过滤 |
| `Sample` | `+winner`、`+round_band`、`+rule`；`complete` → `rankable`（`EntityBatch.complete` 保留名字，语义收敛为"可 pairwise"） |
| `collate` | `comp` 掩码取 `rankable`；`utility` 允许 NaN（表示"没有任何可用排序标签"，损失里整体掩掉） |
| `ranking_loss` | stop → **单边 hinge 方向修正**为 `relu(pred − upper)`；cap → 照常 pairwise；NaN 候选两边都不进 |
| `--verify-data` | 只体检一份 JSONL：截断分布、`winner` 复现率（完整规则 / 三分组规则）、winner 不完整的行数 |
| `--band` / `--aux-from` | 训练时按回合段过滤 / 选辅助目标 |
| 自测 | 合成数据改写成 v2 形状（含 stop/cap/boss 场/`layerGains`），并断言每行 `winner` 可复算、`rankable` 非空 |

**为什么 `truncated:"stop"` 用"上界"方向的 hinge**：效用随 `leaks` 递减，而早停候选的 `leaks` 只是
下界 ⇒ 观测效用只是**上界**。所以只该惩罚"预测高于上界"。v1 的 `relu(lower − pred)` 把观测值当下界
往上推，方向是反的。**为什么 `"cap"` 反而进 pairwise**：引擎对 cap 候选**执行了 `note()`**，它就是用
这些下界数字做的选择；训练目标是复现 rehearsal 的选择，把这些对丢掉等于丢标签。

## 3. `winner` 复现率：前后对比

复现方法：只用行里的字段、按 `SCHEMA.md` §4 的完整排序链重算 `winner`，与记录的 `winner` 比。
JS（`teacher.mjs --verify`）和 Python（`supervised.py --verify-data`）是两份独立实现，结论一致。

| 数据 | 规则 | 行数（R5+） | 复现率（全部） | 复现率（R5+） |
|---|---|---|---|---|
| **v1** `coop1-abyss-300-merged.jsonl`（300 局） | 三字段 + 序号（= v1 能做到的全部） | 3559（2369） | 91.21 % | **87.13 %** ← 任务书里的 87.1 % |
| v1（Python 的 v1 兼容口径：`complete=false` 一律当未排序） | 三字段 | 3559（2369） | 89.80 % | 85.01 % |
| **v2 正式数据** `coop1-abyss-v2.jsonl`（6300 局） | 三字段（无 `layers`、无 boss 规则） | 75000（49976） | 89.97 % | **85.46 %** |
| **v2 正式数据** | 完整规则（含 `layers` + boss 规则） | 75000（49976） | **100.00 %** | **100.00 %** |
| v2 探针 `out/_probe/kill2.jsonl`（16 局） | 三字段 | 193（130） | 90.16 % | 86.15 % |
| v2 探针 | 完整规则 | 193（130） | 100.00 % | 100.00 % |

**结论：同一份数据，补上 `layers` 与 boss 规则后 `winner` 从 85.5 % 复现到 100 %**（JS 与 Python
两份独立实现给出同一组数字）。v1 数据只给到三字段，因此 87.1 % 就是它的上限。

拆开看缺的是哪一项（v2 正式数据，75000 行）：

- 只用三字段：67,477/75,000 = 89.97 %（R5+ 42,711/49,976 = 85.46 %）；
- 加上 `layers`（仍然对 boss 场用普通规则）：**74,433/75,000 = 99.24 %**；
- 再加上 boss 规则：**75,000/75,000 = 100 %**。

另外三个直接读数（同一份正式数据）：

- **44.6 %（33,447 行）**的三个旧字段在**所有被排序的候选上完全相同**（同一局 6 个候选 leaks/kills/leaderDmg
  全平），这些行的 `winner` 只能由 `layers` / 序号决定；
- **9.3 %（6,956 行）**"只看 `layers` 就会改变选择"（即加上 `layers` 后复算结果变了）；
- **0.76 %（567 行）**"boss 规则会改变选择"。

一处必须记住的细节：`leaderDmg` 一开始沿用 v1 的 3 位小数，探针里立刻出现 **1/123 行**无法复现——
那是 R14 上一个被所有候选打空的 boss 池，候选之间只在浮点求和的末位上不同，而引擎就用末位决定胜者。
改成精确浮点后复现率到 100 %。这条写进了 `SCHEMA.md` §3。

## 4. 截断分布与处理

探针（16 局、1182 个候选）：`stop` 313（26.5 %）、`cap` 33（2.8 %）、完整 836（70.7 %）。
正式数据的分布见 §6（候选级计数在 manifest 的 `truncated` 里）。

处理约定（`SCHEMA.md` §5）：

- `complete`：完整结果 → pairwise + 辅助目标；
- `truncated:"stop"`：早停放弃、引擎未排序、观测值只是上界 → **不进 pairwise**，只用单边 hinge
  `relu(pred − upper)`；
- `truncated:"cap"`：到 tick 上限被 `forceEnd`、**引擎照常排序** → 进 pairwise；
- 两者都不算"完整"，所以都不进辅助回归的目标池。

## 5. 分片写入 / 崩溃验证（实测）

```
# 16 局、2 进程，跑到一半强杀 part1 的 node 进程
teacher: part 1 seeds 2009..2016 FAILED (exit 4294967295) · 2 matches · 20 rows · 16.0 s
teacher: part 0 seeds 2001..2008 done · 8 matches · 94 rows · 73.2 s
teacher: 1 part(s) failed; the merge keeps what exists
teacher --verify: ... rows | 123 (schema sp-teacher/2 · R5+ 80 · boss rounds 3)
| winner reproduction, full engine rule | 122 / 123 = 99.19 % |   ← 那一行是 §3 的 leaderDmg 舍入，已修
```

- 被杀进程已经写出的 **20 行（169,497 B）完好**，合并后的文件 123 行全部可解析、`--verify` 通过、
  `contract violations | none`；
- 分片文件不以换行结尾时，合并会**显式丢弃半行并告警**（`--merge-only` 同样处理）；
- `--merge-only` 可以只拿磁盘上的分片重出正式文件，不需要重跑。

## 6. 成本实测（正式数据集）

配置：`coop1:ABYSS`、`--rehearsal 6`、seeds 1001–7300（6300 局）、`--procs 12`（12 个独立 node 进程，
单进程内单线程，未设 CPU 亲和掩码）。

| 量 | 值 |
|---|---|
| 局数 | **6300**（638 胜 / 6300 = 10.1 %，0 reported errors） |
| 行数（全部 / R5+ / early） | **75,000 / 49,976 / 25,024** |
| 行/局 | 11.9（min 5、max 14） |
| 候选数 / 候选密度 | 456,249 / 6.08 |
| 体积 | **477,760,724 B = 0.478 GB**（6,370 B/行；`state` 仍占约 76 %，约 4.8 KB/行） |
| 墙钟 | **7,366 s = 2.05 h**（12 进程；sum of match time 84,459 s → 13.4 s/局） |
| 吞吐 | **0.855 局/s**、10.2 行/s（含另一个 agent 的 12 进程基准抢 CPU 的时段） |
| 截断（候选级） | `stop` 129,760（28.4 %）· `cap` 17,311（3.8 %）· 合计 32.2 % |
| `winner` 复现率 | 完整规则 **100.00 %**（R5+ 49,976/49,976）· 三字段 89.97 %（R5+ 85.46 %） |
| 应用棋盘自检 | match 73,281 · **mismatch 10** · ambiguous 1,709 · inconclusive 0 |
| 按轮次行数 | R1 6166 · R2 6264 · R3 6299 · R4 6295 · R5 6299 · R6 6300 · R7 6299 · R8 6253 · R9 5992 · R10 5397 · R11 4780 · R12 3787 · R13 2779 · **R14 2090** |

作为参照，300 局的 v1 是 20.5 MB / 3559 行（5.8 KB/行）；v2 因为多了 `layerGains` 与 `scored` 等字段，
实测 **6.37 KB/行**。跑这段时间机器上还有另一个 agent 的 12 进程基准在抢 CPU（同时有 25–28 个 node 进程），
所以吞吐低于 `run-parallel` 早先独占机器时的 0.76 局/s（那次的 `wallSeconds` 是 393 s / 300 局）——
这个损耗已经包含在上面的 2.05 h 里。

### 那 10 行"应用棋盘对不上"是什么

`winner` 与应用棋盘的自检在 73,281 行上一致、1,709 行 ambiguous（同格子不同朝向的候选，自检故意不比朝向），
10 行 mismatch。用 `--debug-board` 抓了一例（seed 6575、R8）：winner 的布局是
`19@11,5 12@10,4 18@10,5 15@10,6 21@10,8 3@9,3 11@9,4 17@9,5`，实际棋盘是
`22@9,6 12@10,4 18@10,5 3@9,3 19@11,5 11@9,4 21@10,8 17@9,5`——7 颗棋子完全一致，只有 uid 15（计划里
在 10,6）不见了、uid 22 出现在 9,6。也就是说**备战过程中棋子集合变了**（合卡/临时棋子），而候选布局是
更早那个棋子的快照。这不影响 `winner`（引擎的选择，字段复现 100 %），只是"计划里的落点"与"最终棋盘"
在同一 uid 上无法对齐；0.013 % 的行属于这一类。

## 7. 剩下的问题

1. **`hiddenRound` 在 `coop1:ABYSS` 里没有样本**：R15 需要 R14 通关且 `hiddenEligible`（层数 > 阈值、
   队伍 LP > 阈值），legacy bot 在 6300 局里一次都没达到。字段已经写好、真实值为 `false`；
   要拿到 R15 的行需要换 bot 策略或放宽 `hiddenEligible`（那属于改 `server/**`，本任务不能碰）。
2. **`scored` 依赖"无界 rehearsal"**：它按 `stage == 0`、无 `tickBudget` 推导。`--bot adaptive`
   （`m.botRehearsal > 1` 时用 `stage:3` + `tickBudget`）会改变谁被 `note`，此时 `scored` 只是近似——
   `teacher.mjs` 对这类 bot 会打警告。要用 adaptive 出数据，得把 `stage`/`tickBudget` 也写进行里。
3. **行级 0/1 目标仍是代理**：数据里没有"这局谁赢"，`value_target` 定义成"被选中的方案零漏怪"。
   正式数据里 **1,592 行（2.12 %）**的 winner 是 cap 候选或不完整，这个标签对它们是未知的（现在记 0，
   `--verify-data` 会报数）。要真值需要在结算时回填，那要新增一个字段和一次延后写（会破坏"每行 prep
   结束即写"的崩溃安全性）。
4. **`state` 没有行级版本号**：`schema` 只标契约版本，`privateView()` 的字段随游戏版本变；manifest 里
   有 `toolVersion`，行里没有。跨版本混用数据时 `state_to_records` 会静默漂移（`SCHEMA.md` §10 已写明）。
5. **候选特征丢了平均朝向**：`cand_features` 的 8 维里把 `mean(dir)` 换成了 `layers`；位置信息只剩
   平均行列。真正的布局信息（每颗棋子的行列朝向）目前根本没有进网络——`refs` 只引用 `state` 里的棋子
   记录，而那条记录不带候选的落点。这是下一版观测设计要解决的，不是标签契约的问题。
6. **boss 场的软目标近似**：`key/(1+key)` 是行内单调变换，但 `TIE_EPS=1e-3` 的 tiebreak 会翻转
   "主序相对差 < 0.1 %"的近似平局；`winner` 标签本身仍然精确（复现率 100 %），只是 pairwise 的软目标
   在那些对上可能与引擎顺序相反。
7. **`--procs > 1` 只支持一个 config**：多 config 需要按列拆开跑（脚本会拒绝并说明）。
   `run-parallel.mjs` 保留为旧命令的薄包装，两套编排没有合并成一套。

## 8. 复现命令

```bash
# 正式数据（12 进程；崩了就用 --merge-only 收尾）
node tools/ai/rl/teacher.mjs --configs coop1:ABYSS --seed 1001 --seeds 6300 --rehearsal 6 --procs 12 \
  --out tools/ai/rl/out/coop1-abyss-v2/coop1-abyss-v2.jsonl

# 标签自检：两份独立实现都算一遍复现率
node tools/ai/rl/teacher.mjs --verify tools/ai/rl/out/coop1-abyss-v2/coop1-abyss-v2.jsonl
python tools/ai/rl/py/supervised.py --verify-data tools/ai/rl/out/coop1-abyss-v2/coop1-abyss-v2.jsonl

# Python 侧自测（合成数据，CPU，不需要 GPU/真数据）
python tools/ai/rl/py/supervised.py --self-test

# 真数据上跑两步（确认训练路径能读 v2）
python tools/ai/rl/py/supervised.py --data <数据>.jsonl --band main --epochs 1 --max-batches 4 --workers 2
```
