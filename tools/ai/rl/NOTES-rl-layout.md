# NOTES-rl-layout — 单回合布阵 RL 原型（contextual bandit，REINFORCE）

lane: layout-rl · 2026-12-21 · 只新增 `tools/ai/rl/` 下文件（`server/**` 未动，未做 git）

## TL;DR

- **env**：96 个可重放状态各 replay 一次到「人类按下 Ready 之后的战斗起点」，之后每次 rollout 走引擎自己的
  preview Battle 路径（legacy rehearsal 用的同一条）：`m._normalOpts(ps, {preview:true, board})` → `m.newBattle(opts,{preview:true})`
  → `step()` 到结束。**单进程战斗 median 59.5 ms / mean 64.6 ms**（p90 118.5，max 185.7）；**24 进程常驻池 ≈ 100–117 rollout/s**
  （576 rollouts ≈ 5–6 s，池启动 ≈ 10 s）。
- **保真**：人类布局用 env 打，96/96 与录制的 `humanFight` 完全一致（leaks/killed/damage/layerGains）；
  同 lineup 编辑（转向/换位/交换）走真实 `g.move` + `g.ready` 的引擎战斗，**73/73 与 env 一致**（23 个带召唤物状态跳过）。
  legacy 布局在 env 里与录制的 `legacyFight` 70/96 一致（见 §1.4 的偏差来源：env 固定了人类 Ready 时的 prep-end 状态）。
- **状态集**：96 = 8 seeds × R2–R13。**train 6 seeds（1011,1012,1018,1025,1035,1080）= 72 状态；test 2 seeds（1036,1037）= 24 状态**。
- **动作**：从人类布局出发的**一步编辑 token**：ROT / MOVE / SWAP / BENCH / SUB / DEPLOY / STOP（§3）。覆盖谁上场、放哪、朝向。
  每状态动作表 121–914 个编辑 + STOP，均值 549 + 1。
- **策略网络**：token 打分 MLP **113→128→128→1，35,218 参数**（含 embedding 与 STOP bias），零初始化 → 初始对编辑均匀、STOP 先验 0.5。
- **reward**：`r = −1.0·leaks + 0.02·layerGainSum + 1e-6·damageDealt`；advantage = `clip(r − r_human, −3, +5)`，baseline 就是该状态人类布局自己的 reward。
- **算法**：REINFORCE（contextual bandit，无 critic）；每状态每 iter 采 K=8 个非 STOP 编辑 token（全分布 log-prob），
  loss = `−mean(adv·logπ) − 0.005·H(π(·|s))`；Adam lr 0.01；60 iters；3 个训练 seed（0/1/2）；每 seed 34,560 条训练 rollout。
- **held-out（24 状态）**：human leaks 1 / gain 715 / dmg 16.47M；**RL-greedy（3 seed 均值）leaks 1.33±0.47 / gain 718.0±3.6 / dmg 16.43M±0.35M**；
  legacy（env）leaks 34 / gain 626 / dmg 14.83M（录制 legacy 32 / 624 / 14.86M）。**RL ≈ human，远好于 rehearsal；没有稳定超过人类**
  （reward vs human：seed0 7W/13T/4L，seed1 1W/23T/0L，seed2 6W/15T/3L）。
- **train（72 状态）**：RL-greedy leaks **15.3±0.5 vs human 19**，gain 1876.7±6.1 vs 1847，dmg 60.08M vs 59.98M → 训练状态上确实比人类略好。
- **headroom**：held-out 上「所有单步编辑」的 oracle = leaks 0 / gain 913 / dmg 16.51M（17/24 状态存在严格更好的单步编辑）→ RL 只吃到一小部分，
  学到的编辑几乎全是**把人类布局中一个棋子原地转向**（§7）。
- **seed0 可信**：初始化无人类监督（人类盘只是 env base）、初始化全零 + STOP 先验；同 seed 重跑结果逐位一致；
  RL-greedy 从未抄 legacy（与 legacy 完全相同 0/96、同 lineup 19/72、5/24、同格 0.7–1.0 个）；与人类同 lineup 100%，
  平均只改 1 个棋子的朝向（同格 7.24/7.24 train、7.42/7.42 test，同格同朝向 6.26/7.24、6.42/7.42，见 §7）。

## 1. fast env — `tools/ai/rl/rl-layout-env.mjs`

用法：
```
node tools/ai/rl/rl-layout-env.mjs --bench                       # 保真 + 计时（96 状态）
node tools/ai/rl/rl-layout-env.mjs --serve --only 0,1,2 --out …  # 常驻 worker（JSONL stdin/stdout）
node tools/ai/rl/rl-layout-verify.mjs                            # 同 lineup 编辑：真实引擎 vs env，73/73
```

### 1.1 state 重建（每状态一次，≈256 ms median / 1068 ms max）

1. `readRecord(seed)` + `buildOpts` 与 `human-vs-legacy-layout.mjs` 相同；`replayPrefix` 逐条重放该 round `g.ready` 之前的 accepted intent
   （用 `PacedScheduler(instantCombat:true)`，与录制同一 Match/PlayerState）。
2. **再喂入人类那条 `g.ready` 并驱动 scheduler 到 `phase===COMBAT`**：这样 `maybeEndPrep → endPrep`（`resolveTemp`、`onPrepEnd` 特质、
   `ps.endPrep`）与 `startCombat`（live `onBattleStart`、真实 Battle 已构造）都跑过，停在 runner 还未 step 那场真实战斗的地方。
   留下的是「人类按下 Ready 后的战斗起点」状态（`ps.board`、bonds、layers、effects 都已是引擎算好的值）。
   ⚠ 直接拿 pre-ready 状态打会错：例如 1011 R8 人类布局会从 leaks 5/24 kills 变成 7/22 kills（onPrepEnd 改了层数）。
3. 从该 `ps` 快照 roster：board 上的 chess（`zone='board'`）+ `hand`/`temp` 里的 chess（`zone='hand'`），
   用 `ps._legal(piece, r, c)` 对 `r∈9..12, c∈2..10`（36 格）求每个棋子的合法格；`cap=ps.deployCap`（96 状态全是 8）；
   记录原本的 1 个召唤物（23 个状态）与 `m.wave.timeLimit`。

### 1.2 布局替换与 rollout

- 输入 `placements=[{uid,row,col,dir}, ...]`（只含上场的 chess；不在列表里的 chess 视为下场）。
- `buildBoard`：对每个 placement 取该棋子的 live piece 拷贝（保留 id/items/等级等），设 `dir` 放到目标格；
  目标格必须在该棋子的合法格集合里（`pc.tiles`）。录制的召唤物保留在原格，条件是格空且其 owner 仍上场；否则丢弃（召唤物不参与动作）。
- `m._normalOpts(ps, {preview:true, board})`：引擎自己用 `previewPlayer` 克隆棋盘、重算 bonds、生成 Battle opts；
  再 `m.newBattle(opts, {preview:true})`；然后 `while(!battle.finished && steps<cap) battle.step()`，
  `cap = ceil(((timeLimit||60)+5)*30)` ticks（`rehearsalCap` 同款上限），没打完则 `forceEnd('timeout')`。
- 返回：`{leaks(只数 counted!==false), killed, total, perfect, layerGainSum, layerGains, damageDealt, coins, bossDamage, ticks, reason, finished, ms}`，
  出错返回 `{error, ms}`。完全不改 live Match/ps（`preview:true` 走隔离 context + rng 克隆）。

### 1.3 计时（`--bench`，单进程，96 状态 ×（human ×3 + legacy ×1）= 384 场）

- 战斗：**p10 14.6 / median 59.5 / mean 64.6 / p90 118.5 / max 185.7 ms**；单进程 ≈ 15 rollout/s。
- 状态 replay：**median 256.5 ms / max 1067.7 ms**（一次性，之后任意次 rollout 复用同一 Match）。
- 96 状态 bench 总 57 s。带 `--workers 16–24` 的常驻池：**576 rollouts/iter 用 4.9–6.2 s ≈ 93–117 rollout/s**，启动 9–11 s；
  oracle 扫 13,980 个编辑 rollout 用 184 s（16 workers）。

### 1.4 env 与真实引擎的偏差（如实）

- 人类布局：env 96/96 == 录制 `humanFight`（leaks、killed 完全相等，damage 差 <0.5，layerGainSum 差 <1e-6）。
- 同 lineup 编辑（ROT + SWAP + 再 ROT，经真实 `ps.move` → `g.ready` → 真实 Battle → `m.lastResults`）：**73/73 相等**
  （`rl-layout-verify.mjs`；23 个带召唤物状态因为 chess 移动会让真实引擎把超范围召唤物收回、env 不模拟而跳过）。
- legacy 布局（含换人）：env 与录制 `legacyFight` 70/96 一致；96 状态汇总 env legacy leaks 102 vs 录制 96。
  原因：env 的 prep-end 状态是「人类布局按 Ready」时的（`onPrepEnd` 特质/激活 bond 在换 lineup 时会变），之后只换棋盘打 Battle。
  所以跨 arm 比较以 **env 内同状态重打**的数字为准（本文所有 legacy 数字都是 env 内重打，录制值另行注明）。
- 召唤物只按「原格 + owner 仍上场」保留，未校验 owner 新位置下的 ownerRange（真实 `g.move` 会校验并可能收回）。原型已知简化。

## 2. 状态集

- 来源 `tools/ai/rl/out/human-vs-legacy-layout/result-8x12.json` 对应的 96 个 (seed, round)，`states.json` 导出全部 skeleton（含每棋子合法格）。
- seeds（按 seed 划分，绝不交叉）：**train {1011,1012,1018,1025,1035,1080} = 72**；**test {1036,1037} = 24**；每 seed R2–R13 共 12 个状态。
- 每状态可用 chess：2–18 个（board 上 2–8 个 ≤ cap 8；hand 里 0–10 个），piece base id 共 78 种；23 个状态有 1 个召唤物。
- 状态上下文（`states.json`）：`cap, pieces[{uid,id,base,zone,golden,row,col,dir,tiles,options}], human[], tokens[], wave`。
- 训练集人类总 leaks 19（7 个泄漏状态里的 6 个在 train）；test 人类总 leaks 1（仅 1037 R4）。

## 3. 动作空间：从人类布局出发的「一步编辑 token」

base layout = 该状态录制的人类最终盘（`human` placements）。**动作 = 在 base 上施加且仅施加 1 个编辑 token；STOP = 不改，保留人类盘**。
初始盘即人类盘是 env 的状态定义（不是策略权重里的监督）；之后策略自己选编辑。选择理由：从零摆（16 选 8 × 每格 4 朝向 ≈ 10^15）
随机布局一场漏 8–37 个、gain/dmg 大幅低于人类（probe），bandit 在 96 状态 × 3e4 rollout 预算内从零学不到；一步编辑的
奖励信号密（probe 中随机单编辑 0–11/36 优于 human），且能直接表达 谁上场/放哪/朝向。

| token | 含义 | 合法条件 | 改什么 |
|---|---|---|---|
| ROT | 场上棋子原地转向 | 新 dir ≠ 当前 dir | 朝向 |
| MOVE | 场上棋子移到空合法格并给朝向 | 目标格在棋子 tiles 内、空、≠原格 | 格 + 朝向 |
| SWAP | 两个场上棋子交换格（各自保留朝向） | 两格对两棋子都合法 | 格 |
| BENCH | 场上棋子下场 | 已上场 | 谁上场 |
| SUB | 把 bench（hand/temp）棋子放到一个场上棋子的格并给朝向，被替者下场 | bench 棋子的 tiles 含该格 | 谁上场 + 朝向 |
| DEPLOY | 把 bench 棋子放到空合法格（new dir） | `fielded < cap`、格空且合法 | 谁上场 + 格 + 朝向 |
| STOP | 不编辑（=人类盘） | 总是 | — |

- 每状态 token 数（含 STOP）：**mean 550，min 122，max 915**。
- 动作表只依赖状态（T=1），每 iter 对每状态一次打分/采样；动作语义在 `rl_layout_train.py: enumerate_tokens/apply_token`。
- `rl-layout-env.mjs --serve` 只接收 placements；token 枚举/合法性在 Python 侧镜像（verify 证明合法）。

## 4. 策略网络（PyTorch，`PolicyNet`）

- token 特征（**113 维**）：state embedding 16（零初始化，按状态 idx，test 状态未见 → 保持 0）+ 手工状态特征 6
  （round/13, (round/13)², n_pieces/18, cap/8, n_fielded/8, n_tokens/1500）
  + token kind one-hot 7
  + 主棋子 embedding 24（78 种 id，零初始化）+ 4 flag（a 是否上场 / a 是否 golden / 是否位移类 MOVE|DEPLOY|SUB / 常数 1）
  + 第二棋子 embedding 24（SWAP/SUB 的 b，否则 0）+ 4 flag（b 存在 / b 上场 / 是否 SWAP / 是否 SUB）
  + 目标格 embedding 16（36 格，零初始化）+ 6 tile 特征（valid, dr/4（MOVE 位移）, dc/9, |dr|, |dc|, same_dir）
  + dir one-hot 5（4 朝向 + n/a）+ same_dir 1。
- MLP `113 → 128 → ReLU → 128 → ReLU → 1`（最后一层权重/偏置零初始化）；**35,218 参数**。
- `stop_bias`：可学习标量，初值 **+0.5**，只加到 STOP 的 logit 上。零初始化使初始所有编辑 logit=0（均匀），STOP 先验 +0.5 →
  **初始 greedy 策略 = STOP = 人类布局**；只有某个编辑的 logit 超过 STOP 才会被 greedy 采纳。三个 seed 的初始权重完全相同，只是 torch/numpy RNG 不同（采样轨迹不同）。
- 设备：策略网络在 **CUDA（RTX 4090）**；耗时全在 Node 的 CPU 战斗模拟（每 token 打分 ~µs 级）。

## 5. reward 与算法

- **reward**：`r = −1.0·leaks + 0.02·layerGainSum + 1e-6·damageDealt`
  （1 个 leak ≈ 1e6 伤害；1 层 bond ≈ 2e4 伤害；leaks 是主目标但不是不可逾越的墙，layerGain/damage 提供连续梯度）。
- **baseline**：`r_human(s)` = 人类布局在同一状态的 reward（env 精确打一次，缓存 `baselines.json`）；
  `advantage = clip(r − r_human, −3, +5)`。STOP 的 advantage ≡ 0。无 critic / 无 learned baseline（纯 REINFORCE with human-layout baseline）。
- **采样**：每 iter 每 train 状态从**非 STOP 编辑的条件分布**里采 K=8 个 token（替换采样），按全分类分布（含 STOP 的 log-prob）计 `logπ`。
  STOP 零 advantage 故其梯度贡献为零，条件采样不引入偏差（只差一个正常数尺度）。
- **loss**：`−mean(adv·logπ(a|s)) − β·H(π(·|s))`，H 是含 STOP 的完整分类熵，**β=0.005**；梯度范数 clip 5.0。
- **优化**：Adam，**lr=0.01 常数**；**60 iterations**；每 iter = 72 状态 × 8 采样 = **576 rollouts**；每 seed 34,560 条训练 rollout；
  **3 seeds（0,1,2）**。确定性：seed=0 用同一配置重跑（dev2 → 正式）最终数字逐位相同（leaks 15/1，gain 1877/716，dmg 60081951/16385702）。
- 训练初期（it 1）随机编辑：mean Δreward（clipped）**−0.91**，只 **18.2%** 比人类好，平均 Δleaks **+0.83**/rollout；
  it 60：mean Δreward **+0.065**，**24.3%** 更好，Δleaks **−0.056**/rollout。
- 失败先导（`out/rl-layout/ablation-v0-nostop.json`，lr 1e-3、ent 0.02、40 iters、无 STOP bias）：greedy 把任意 ROT 当默认（STOP 从不 argmax），
  train leaks 30（human 19）、test leaks 2（human 1）→ 加入 STOP 先验 + lr 0.01 后才变成下面的结果。

## 6. 最终结果（env 内同状态重打；3 个训练 seed 的 greedy 策略）

**train（72 状态；同 seed 训练集）**

| arm | leaks | layerGainSum | damageDealt | killed |
|---|---|---|---|---|
| human（= env 基线） | 19 | 1847 | 59,979,820 | 1739 |
| legacy rehearsal（env 重打；录制 64 leaks/1818/58,650,325） | 68 | 1818 | 58,642,534 | 1710 |
| **RL-greedy seed0** | 15 | 1877 | 60,081,951 | 1757 |
| **RL-greedy seed1** | 16 | 1869 | 60,058,068 | 1743 |
| **RL-greedy seed2** | 15 | 1884 | 60,103,059 | 1748 |
| **RL-greedy mean±sd** | **15.3±0.5** | **1876.7±6.1** | **60,081,026±18,379** | 1749.3±5.8 |
| RL-sampled（8 draws/state = 576 rollouts，按 rollout 均值） | 0.208–0.224/rollout | 25.96–26.14/rollout | 834k/rollout | — |
| random single edit（it1 采样基线） | human+0.83/rollout | −2.4/rollout | — | — |

- RL-greedy vs human（reward）：seed0 **17W/51T/4L**，seed1 13W/53T/6L，seed2 19W/48T/5L；leaks 2W/70T/0L（3 seed 相同）。

**test（24 状态；held-out seeds 1036,1037）**

| arm | leaks | layerGainSum | damageDealt | killed |
|---|---|---|---|---|
| human | 1 | 715 | 16,469,398 | 626 |
| legacy rehearsal（env 重打；录制 32 leaks/624/14,859,344） | 34 | 626 | 14,832,834 | 585 |
| **RL-greedy seed0** | 1 | 716 | 16,385,702 | 619 |
| **RL-greedy seed1** | 1 | 715 | 16,470,042 | 626 |
| **RL-greedy seed2** | 2 | 723 | 16,445,555 | 624 |
| **RL-greedy mean±sd** | **1.33±0.47** | **718.0±3.6** | **16,433,766±35,426** | 623.0±2.9 |
| RL-sampled（8 draws/state = 192 rollouts） | 8 / 20 / 19 总 leaks（0.042–0.104/rollout） | 5727/5714/5760（29.83/29.76/30.00 per rollout） | 131.1M/131.5M/131.3M（683k–685k per rollout） | — |

- RL-greedy vs human（reward）：seed0 **7W/13T/4L**，seed1 **1W/23T/0L**，seed2 **6W/15T/3L**；
  leaks：seed0 1W/22T/1L，seed1 0W/24T/0L，seed2 0W/23T/1L。
- 具体：seed0 修好 **1037 R4**（human leaks 1 → 0，reward −0.724 → +0.281），但在 **1036 R12** 把 `char_2_17_b` 转向 UP 引了 1 个 leak
  （reward 2.138 → 1.092）；seed1 24 个状态全部只是等收益转向（human 水平）；seed2 也在 1036 R12 引 1 个 leak。
- **RL-sampled ≈ human 水平**（test avg leaks 0.042/0.104/0.099 per rollout vs human 0.042；gain/rollout 29.8–30.0 vs 29.8；dmg/rollout 683–685k vs 686k）→ 随机策略没有劣化，greedy 的方差来自单 token 的 argmax。
- 结论：**held-out 上 RL-greedy ≈ human（leaks +0.33，gain +3，dmg −0.2%），显著优于 legacy rehearsal（leaks 34 vs 1.3，gain 626 vs 718，dmg 14.83M vs 16.43M）；没有稳定超过人类。**
  训练状态上 RL 超过人类（leaks −3.7，gain +30，dmg +0.1M）。

**单步编辑 oracle（held-out 24 状态全动作表 13,980 条 rollout，`oracle-test.json`）**：
`leaks 0 / gain 913 / dmg 16,509,087`；17/24 状态有严格优于 human reward 的单步编辑，最佳编辑多为 SUB（换人）/MOVE。
→ 单步空间的 headroom 是真实存在的（leaks 还能 −1，gain 还能 +198），RL-greedy 只拿到 gain +3（≈3/198），dmg 反而略低。

## 7. seed0 结果可信吗？RL 到底学到了什么？（`rl_layout_similarity.py`）

- **没有在初始化上做手脚**：所有 embedding 与输出层零初始化（所有编辑 logit=0），只加了一个可学习 `stop_bias=+0.5` 让初始 greedy=STOP（人类盘）；
  policy 从未见过人类布局的监督目标（人类盘只是 env base）；3 个 seed 初始权重相同、只差 RNG。seed0 的配置（lr 0.01 / ent 0.005 / k 8 / 60 iters）
  在同一机器上重跑得到相同数字。
- **没抄 legacy**：greedy 布局 vs legacy——完全相同 **0/72（train）、0/24（test）**；同 lineup 19/72、5/24；同格平均 0.69/1.00 个；
  同格且同朝向 0.38/0.50 个。
- **是「人类盘 + 改 1 个棋子的朝向」**：greedy token 种类 train={rot 70, stop 2}（seed0）、{rot 72}（seed1）、{rot 71, stop 1}（seed2）；
  test 三个 seed 都是 **rot 24/24**。vs human：同 lineup **72/72、24/24**；同格 **7.24/7.24（train）、7.42/7.42（test）**（所有上场棋子都在原格）；
  同格同朝向 6.26/7.24（train）、6.42/7.42（test）= **平均恰好 1 个棋子的朝向不同**；与 human 完全相同：train 2/72（seed0 的 STOP 状态），
  test **0/24**。没有任何一个 greedy 布局移动过棋子到别的格（0/72、0/24），也没有 BENCH/SUB/DEPLOY 被 greedy 选中。
- 因此：**RL 学到的是「按状态给某个棋子挑一个更优朝向」**（主要靠 state embedding 记住 train 状态，以及 piece×dir 的共享权重泛化到 test）；
  test 上它修一个 leak 又可能引入一个（seed0/seed2），总体与人类持平。它没有学回人类原盘（test 0/24 相同，全是转向），也不是 legacy。
- 可信度评级：数字可信、可复现；但**结论要按「一步编辑 + STOP 先验」的口径解读**——它是人类布局的 RL 改进算子，held-out 泛化≈无提升，
  不是从零学会布阵。原因：test 状态没参与训练 → 其 state embedding 恒为 0，只有共享的 piece/tile/dir 权重可迁移；大部分提升是 per-state 记忆（train 上 leaks 19→15）。

## 8. 可行性与下一步

- 可行：env 够快（单进程 60 ms/场，池化 ~100/s），96 状态可整集放内存，REINFORCE bandit 在 3×6 min 内跑完 3 seed；无 server 改动。
- 结论：**这条「人类盘出发的一步编辑」原型能稳定不劣于人类（held-out 均值 leaks 1.33 vs 1、gain 718 vs 715、dmg 16.43M vs 16.47M）、远超 rehearsal（34 leaks）**，
  但在这 2 个 held-out seed 上**没有超过人类**；oracle 显示单步空间还有空间（leaks 0 / gain 913）。
- 下一步建议：(1) T>1 编辑（组合移动/换人），并把 SUB（oracle 最常胜出）的探索做上去（当前 STOP 先验 + 零初始化让 ROT 先饱和）；
  (2) 把 state 上下文换成可泛化的组成特征（fielded 棋子 embedding 池化、bonds），不要只靠 per-state embedding；
  (3) 更大 held-out（现在只有 24 状态，1 个 leak 的摆动决定结论）；(4) 若允许做「策略从零摆 + BC 先验」或 value-based（fitted Q over token）可对比；
  (5) 若要换 lineup 的动作同时保真，需对每个候选重跑 prep-end 或把 onPrepEnd 的有效层差补上（当前 env 固定人类 Ready 状态，legacy 70/96 一致）；
  召唤物 ownerRange 合法性同理。
- 已知局限：env 固定 post-Ready 状态（换 lineup 时 onPrepEnd/bond 激活不随布局重算）；召唤物仅按原格保留；reward 权重是手工定的（未 sweep）；
  held-out 只有 2 seeds；每 seed 60 iters（未收敛曲线早平）。

## 9. 文件与复现

- env：`tools/ai/rl/rl-layout-env.mjs`（`--bench` / `--serve --only … --out …`）、`tools/ai/rl/rl-layout-verify.mjs`
- Python（venv `D:\project\html\.venvs\sp-rl\Scripts\python.exe`，torch 2.11+cu128）：
  - `tools/ai/rl/py/rl_layout_env.py`（Node 常驻池异步客户端；`python … 24` 可做吞吐 bench）
  - `tools/ai/rl/py/rl_layout_train.py`（状态/token 表/网络/训练/评估；参数 `--seed --iters --k --lr --ent --stop-bias --hidden --workers --out-dir`）
  - `tools/ai/rl/py/rl_layout_oracle.py`（held-out 全动作表 oracle）、`rl_layout_report.py`（汇总）、`rl_layout_analyze.py`（逐状态 greedy/描述）、`rl_layout_similarity.py`（vs human/legacy 相似度）
- 产物 `tools/ai/rl/out/rl-layout/`：`states.json`（96 状态 skeleton）、`baselines.json`（human + legacy_env 每状态指标）、
  `train-seed{0,1,2}.json`（config/history/每状态评估/聚合）、`train-seed{0,1,2}.log`、`policy-seed{0,1,2}.pt`、
  `oracle-test.json`、`ablation-v0-nostop.json`。
- 复现：
```
python tools/ai/rl/py/rl_layout_train.py --seed 0 --iters 60 --k 8 --workers 16 --ent 0.005 --lr 0.01 --stop-bias 0.5 --log-every 10
python tools/ai/rl/py/rl_layout_report.py
python tools/ai/rl/py/rl_layout_oracle.py --split test --workers 16
python tools/ai/rl/py/rl_layout_similarity.py
node   tools/ai/rl/rl-layout-verify.mjs
```
（`states.json` 由 `node tools/ai/rl/rl-layout-env.mjs --serve --out tools/ai/rl/out/rl-layout/states.json` 生成；需要 `out/browser-recorder/seed-*` 原始录制。）

---

## 10. CPU profile：单场 preview Battle 的时间去向（2026-12-21 追加，仅诊断、未做优化）

工具：`tools/ai/rl/rl-layout-profile.mjs`（阶段计时 + Node inspector `Profiler` 采样）、
`tools/ai/rl/rl-layout-profile-truncate.mjs`（截断潜力）、`tools/ai/rl/py/rl_layout_profile_report.py`（汇总打印）。
产物 `out/rl-layout/profile-*.json`。不改 `server/**`：只读/计时、包 `m._normalOpts`/`m.newBattle` 调用。

### 10.1 复现命令

```
node tools/ai/rl/rl-layout-profile.mjs --mode phases-selected --reps 7     # 7 个代表状态 × human/legacy × 7 次
node tools/ai/rl/rl-layout-profile.mjs --mode phases-all --reps 3          # 全部 96 状态 × human/legacy × 3 次（锚定 59.5 ms）
node tools/ai/rl/rl-layout-profile.mjs --mode hotspots --segment construct --reps 6
node tools/ai/rl/rl-layout-profile.mjs --mode hotspots --segment step,full --reps 6
node tools/ai/rl/rl-layout-profile-truncate.mjs --n 12
python tools/ai/rl/py/rl_layout_profile_report.py
```
（inspector `Profiler.setSamplingInterval` 请求 100 µs；实测约 0.5 ms/样本。`Profiler.start` 的 await 在采样窗口内、
被记到 `node:inspector post` 上（每 chunk ~80 ms），汇总时按 url 丢弃并在 `inspectorAwaitUsExcluded` 里单列；
`profile-raw-*.cpuprofile` 是各 segment 第一个 chunk 的原始 V8 profile，含这个 artifact。）

### 10.2 总耗时分解（96 状态 × human 布局 × 3 reps = 288 rollouts；中位数；`profile-phases-all.json`）

两次完整运行的 median 分别是 **59.5 ms / 60.1 ms**（run-to-run 抖动 ~1%），下表取后一次：

| 阶段 | median ms | 占 total |
|---|---|---|
| `buildBoard`（env：克隆棋子、放板、token 处理） | 0.017 | 0.0% |
| `previewOpts` = `m._normalOpts(ps,{preview:true,board})`：previewPlayer（structuredClone board/hand/temp、computeBonds）→ battleInput → withBounties/extraEnemies → `onBattleStart` preview dispatch（previewContext + rng 克隆） | 0.91 | 1.5% |
| `newBattle` = Battle 构造：Grid、players/_addPlayer、queueSpawn、installContent、_setupUnit | 0.52 | 0.9% |
| **= env 固定成本（每次 rollout）** | **1.44** | **2.4%** |
| `step()` 第 1 次（含 `start()` 初始部署 / battleStart） | 0.27 | 0.4% |
| `step()` 其余（到 finished 或 cap） | 58.22 | 96.9% |
| **= 战斗 step 循环** | **58.49** | **97.3%** |
| 收尾：`forceEnd`（timeout 时）+ `result()`/指标提取 | 0.002 | 0.0% |
| **合计** | **60.085** | 100% |
| 其中 GC 暂停（PerformanceObserver，wall 窗口内） | 0.79（median）| 1.18%（按求和） |

- median ticks = **2325**（30 Hz → 77.5 s 游戏时间），step 循环 **0.0252 ms/tick**。
- legacy 布局（env 内）：288 rollouts，median total 60.5 ms、2513 ticks、0.0235 ms/tick、env 固定 2.1%、step 97.5%、GC 0.71 ms (0.94%)。
- 结论：**每个 rollout 的 97% 都花在 tick 循环里**；env 的固定开销（preview opts + Battle 构造）只占 2.4%（≈1.4 ms）。
  状态 replay（median 256 ms）一次性、不在 rollout 里。收尾≈0（`_finish` 里的 `_buildResult` 发生在最后一个 step 内）。
- 7 个代表状态 × human/legacy × 7 次（`profile-phases-selected.json`；median，ms）：

| seed | R | arm | ticks | total | previewOpts | newBattle | firstStep | restSteps | ms/tick |
|---|---|---|---|---|---|---|---|---|---|
| 1011 | 2 | human | 1342 | 11.3 | 0.6 | 0.4 | 0.1 | 9.6 | 0.007 |
| 1011 | 2 | legacy | 1550 | 10.2 | 0.5 | 0.3 | 0.1 | 9.2 | 0.006 |
| 1011 | 6 | human | 1902 | 42.1 | 0.7 | 0.7 | 0.3 | 40.5 | 0.021 |
| 1011 | 6 | legacy | 2474 | 42.3 | 0.6 | 0.6 | 0.2 | 40.9 | 0.017 |
| 1011 | 10 | human | 2413 | 64.2 | 1.2 | 0.7 | 0.3 | 62.0 | 0.026 |
| 1011 | 10 | legacy | 2767 | 66.2 | 0.9 | 0.6 | 0.3 | 64.3 | 0.023 |
| 1011 | 13 | human | 2748 | 106.4 | 1.2 | 0.7 | 0.4 | 103.7 | 0.038 |
| 1011 | 13 | legacy | 2891 | 106.1 | 1.0 | 0.7 | 0.3 | 103.8 | 0.036 |
| 1037 | 10 | human | 3340 | 84.0 | 1.2 | 0.7 | 0.3 | 81.9 | 0.025 |
| 1037 | 10 | legacy | 2739 | 47.0 | 1.0 | 0.6 | 0.3 | 45.0 | 0.017 |
| 1036 | 12 | human | 2209 | 89.0 | 1.3 | 0.8 | 0.6 | 86.2 | 0.039 |
| 1036 | 12 | legacy | 2283 | 77.7 | 1.2 | 0.7 | 0.3 | 75.5 | 0.033 |
| 1080 | 13 | human | 2844 | 120.7 | 1.0 | 0.8 | 0.3 | 118.4 | 0.042 |
| 1080 | 13 | legacy | 2649 | 100.6 | 1.0 | 0.7 | 0.3 | 98.6 | 0.037 |

（`buildBoard` ≤0.02 ms、finish ≤0.01 ms 全部省略；human 7 个状态 median 84.0 ms / GC 0.71 ms，legacy median 66.2 ms / GC 0.69 ms。）

### 10.3 函数级热点（Node inspector CPU profile，self time）

**step 窗口**（只 profile `step()` 循环，battle 在窗口外构造；7 状态 × 2 arm × 6 reps = 84 rollouts，6856 ms 采样，
`profile-hotspots-step.json`）。按源文件归类（self time % of all samples）：

| 系统（源文件归类） | % | 系统 | % |
|---|---|---|---|
| ai 单位逐 tick 更新（ai.js） | 22.1 | events 事件/hook 派发（battle/hooks.js、events.js） | 4.3 |
| lifecycle step/start/result（含 step 内循环闭包 + `_phase`） | 17.3 | content 其他（tokens/devices/bosses…） | 4.3 |
| skills 技能框架（skills.js：tick/sp/gainSp） | 7.8 | attack 伤害/治疗结算（attack/*） | 3.8 |
| status/buff 状态（battle/status.js：_tickBuffs/addBuff/aggregateMods） | 7.6 | bonds 羁绊（content/bonds） | 3.5 |
| units 单位/属性（units.js：`get s`/`get canAct`/`_recalc`） | 6.0 | kits 干员/技能实现（content/kits） | 2.3 |
| blocking 阻挡（battle/blocking.js：`_checkBlock`） | 4.9 | sim 其他 2.1 · enemies 1.9 · targeting 1.9 · GC 1.3 · deploy 1.1 · tools(env) 1.0 · shared 0.9 | |
| queries 索引/查询（battle/queries.js：`_buildEnemyIndex`/`enemiesInKeys`） | 4.3 | spawns 0.3 · grid 0.2 · combat 0.2 · native 0.2 · VM/program 0.2 · players 0.2 · economy 0.1 · math/rng 0.0 | |

**step 窗口 top 20 函数（self time % / ms）**：

| # | % | 函数 | 类别 | 文件:行 |
|---|---|---|---|---|
| 1 | 6.1 | `effectiveProfile` | ai | server/sim/ai.js:54 |
| 2 | 5.9 | (anonymous) — step() 内 allies 循环闭包 | lifecycle | server/sim/battle/lifecycle.js:102 |
| 3 | 4.5 | `updateEnemy` | ai | server/sim/ai.js:778 |
| 4 | 4.1 | `_checkBlock` | blocking | server/sim/battle/blocking.js:26 |
| 5 | 4.0 | `_tickBuffs` | status/buff | server/sim/battle/status.js:90 |
| 6 | 3.7 | `tick`（Skill.tick） | skills | server/sim/skills.js:467 |
| 7 | 2.8 | `emit`（hook 派发） | events | server/sim/battle/hooks.js:57 |
| 8 | 2.7 | `updateAlly` | ai | server/sim/ai.js:180 |
| 9 | 2.7 | `_phase`（每 phase 的 try/catch 包装） | lifecycle | server/sim/battle/lifecycle.js:153 |
| 10 | 2.6 | (anonymous) — step() 内 enemies 循环闭包 | lifecycle | server/sim/battle/lifecycle.js:86 |
| 11 | 2.6 | `advanceRoute` | ai | server/sim/ai.js:887 |
| 12 | 2.1 | `get s`（懒重算 getter） | units | server/sim/units.js:148 |
| 13 | 1.9 | `_buildEnemyIndex` | queries | server/sim/battle/queries.js:19 |
| 14 | 1.7 | `get spCost` | skills | server/sim/skills.js:246 |
| 15 | 1.6 | `get canAct` | units | server/sim/units.js:232 |
| 16 | 1.4 | `acquireTargets` | ai | server/sim/ai.js:324 |
| 17 | 1.4 | `noteAttackCommit` | ai | server/sim/ai.js:275 |
| 18 | 1.4 | `enemyAttack` | ai | server/sim/ai.js:1072 |
| 19 | 1.3 | `(garbage collector)` | GC | — |
| 20 | 1.3 | (anonymous) — step() 内 dp 循环闭包 | lifecycle | server/sim/battle/lifecycle.js:88 |

其后：`aggregateMods` 1.2%（buffs.js:209）、`_recalc` 1.2%（units.js:156）、`enemiesInKeys` 1.1%、`canTargetEnemy` 1.1%、
`gainSp` 1.1%、`addBuff` 1.1%。**full 窗口**（整个 rollout，6604 ms / 84 rollouts）排序几乎相同：ai 22.4%、
lifecycle 17.2%、status/buff 7.9%、skills 7.9%、units 5.9%、blocking 4.7%、content 4.3%、events 4.1%、queries 4.1%、
attack 3.9%、bonds 3.2%、targeting 2.2%、GC 1.0%、node 内部 0.7%、match 层 0.4%（env 固定成本只占 full 采样 2% 量级）。

**construct 窗口**（`buildBoard`+`previewOpts`+`newBattle`，84 rollouts，132 ms 采样，`profile-hotspots-construct.json`）：
`structuredClone` **31.7%**（其中 node:internal/worker/js_transferable 31.7% + native 1.9%）、preview `dispatch` 5.3%、
GC 2.7%、`makeCtx` 2.1%、`previewContext` 1.9%、`dispatch`(effectsMeta) 1.8%、`metaBonds` 1.6%、`Grid.info` 1.6%、
`previewPlayer` 1.3%、`commandMetaHandler` 1.2%、`Battle` 构造 1.2%、`Unit` 1.1%、`_normalOpts` 1.1%、`pieceBonds` 1.1%。
→ env 固定成本里 **previewPlayer 的 structuredClone（board/hand/temp + 每个 effect 数据视图）和 preview dispatch 的克隆/上下文**占大头
（match 层 21.6% + node 内部 31.7% + content 其他 13.5%）；Battle 真正构造（Grid/Unit/installContent/_setupUnit）只占其中约 1/3。
GC/分配：construct 窗口 GC 2.7% 采样（每单位时间分配最密），step 窗口 1.3%，全窗口 1.0%；PerformanceObserver 记到的
每场 GC 暂停中位 **0.8 ms**（占墙钟 1.18%）。分配压力不算大（V8 的 minor GC 为主），没有明显的大对象/日志问题。

### 10.4 最值得优化的 3 个点（只诊断，未动手；% 为 step 窗口 self time，按 step 占 97% 折算到全时几乎相同）

1. **per-tick 驱动/闭包/getter 微优化 → 预计 −6~9% 全程（低风险）**。`_phase(name, closure)` 每 tick ~20 个 phase 各一次
   调用+闭包+try/catch（self 2.7%）；`step()` 的 allies/enemies/dp 循环闭包（5.9+2.6+1.3+1.3≈11.1%）里每 tick 重复读
   `u.s`、`u.canAct`、`skill.spCost` 等 getter（`get s` 2.1% + `get canAct` 1.6% + `get spCost` 1.7%）。把 phase 闭包内联、
   一次外层 try/catch、循环内用局部变量缓存 `u.alive/u.deployed/u.s/u.canAct`，可收回其中 30–45%。不改语义，golden 可回归。
2. **技能档案 / buff 属性重算的缓存 → 预计 −4~7% 全程（中风险）**。`effectiveProfile(u)` 占 **6.1%**：只要技能有
   `attackOverride()/targetingOverride()`，每次调用都 `Object.assign({}, base)` 再遍历覆盖键；`updateAlly` 每 tick 会调用
   1–3 次。按技能状态版本（cast/end/切换时 bump）缓存 profile 对象即可几乎全消。另 `_tickBuffs` 4.0% 每 tick 遍历所有
   单位的 buff 快照并调 onTick/到期；`_recalc` 1.2% + `aggregateMods` 1.2% 在任一 buff 变动时重建 ~50 个字段与 add/mul/flags
   聚合对象——同一 tick 多次 dirty 可合并到 tick 末一次重算（注意 onTick 期间的 s 读取时序）。合计可省 4–7%。
3. **目标/阻挡/索引的每 tick 全量重算 → 预计 −2~4% 全程（低–中风险）**。`_checkBlock` 4.1%（每个未阻挡敌人每 tick 扫 3×3 格 +
   距离，未移动时可跳过/缓存）；`_buildEnemyIndex` 1.9% + `enemiesInKeys` 1.1%（索引每 tick 全量重建，可改 dirty flag，只在敌人
   移动/增减时重建）；`acquireTargets` 1.4% + `noteAttackCommit` 1.4% + `enemyAttack` 1.4% + targeting 1.9%。改动集中在
   blocking.js/queries.js/ai.js 的缓存失效逻辑。

**更大的结构性杠杆（不在这 3 个之列、供决策）**：tick 循环占 97%，真正减少 tick 数或把热点循环编成 WASM 才是数量级收益——
事件驱动跳过「无事发生」的 tick 有机会 ×1.5–2，但会改 step 语义/确定性（golden 风险大）；WASM 化 ai/skills/buffs 热点理论上
2–4×（工作量大、难以保持与 JS 逐位一致，需先做语义等价测试）。**RL-only 截断实测收益很小**（`rl-layout-profile-truncate.mjs`，
7 状态 × 12 个均匀随机编辑 = 84 rollouts）：若在「live leaks 已超过人类基线 leaks」的 tick 停掉，平均只省 **3.5%** 的 tick
（20/84 个编辑会触发，触发者平均省 14.7%；因为多数随机编辑不 leak、只是打得更慢）。所以不值得为 RL 做 leaks 截断；
RL 吞吐更现实的提升来自上面 1+2 的引擎微优化（−10~15% 总时）或直接加 CPU 并行。

---

## 11. 引擎热点优化尝试（2026-12-22，玩家批准改 `server/sim`；最终只保留 1 处）

**保留：`server/sim/ai.js` `effectiveProfile()` — `Object.assign({}, base)` → `{ ...base }`（+2 行注释）。**
- 依据：真实 profile（24 个字段的形状）上 `Object.assign({}, base)` 663.7 ns/次，`{...base}` 30.5 ns/次（V8 CloneObjectIC）。
  临时插桩计数：`effectiveProfile` 调用中走「有 override → 复制」路径的占 14–26%（1011 R2 683/2752、1011 R10 4880/23325、
  1080 R13 8009/30239、1037 R10 4909/35690，均为每场一次 rollout 的调用数）。语义：克隆一个同形新对象，自有可枚举属性
  与 `Object.assign({}, base)` 相同，后续 override 代码不变。
- 改前/改后（同一天、同机、同一脚本 `rl-layout-profile.mjs --mode phases-all --reps 3`，各跑两轮；96 状态 × human/legacy × 3）：
  - human 中位 total：baseline 59.55 / 58.93 ms（均值 59.24）→ final 56.06 / 57.20 ms（均值 56.63）→ **−4.4%**；
    step 循环 57.75 → 55.11 ms（**−4.6%**）；env 固定成本 1.44 ms 不变；**ticks 2325 逐数不变**；ms/tick 0.0248 → 0.0237。
  - legacy 中位 total：58.75 → 56.95 ms（**−3.1%**）；ticks 2513 不变。
  - GC 暂停中位 0.80 → 0.80 ms（不变）。
- 复现命令：`node tools/ai/rl/rl-layout-profile.mjs --mode phases-all --reps 3`；对比文件
  `out/rl-layout/profile-phases-all-{base1,base2,final1,final2}.json`。数值等价用 `node tools/ai/rl/rl-layout-digest.mjs --out …` +
  `--compare baseline,after`（`out/rl-layout/digest-{baseline,step1,step2,step2b,step2c,final}.json`）。

**试过但回退（有同进程 A/B 数字，收益不如预期 → 不留）**
1. `step()` 内联（`_phase(name, closure)` 20 个/ tick 的闭包+调用、allies/enemies/dp 循环闭包、局部缓存 `u.skill`）：
   改动 110 行；用 `rl-layout-stepbench.mjs`（同进程交替 `Battle.prototype.step`：内联版 vs `out/rl-layout/step-orig.mjs` 原版，
   5 个场景：perf-h05-wave、perf-70-alive、3 个 RL preview Battle）21 轮加权 **−0.8%**（场景 −0.7/−3.0/−1.2/+0.2/+0.7%）；
   在改 spread 之前的引擎上曾测到 +1.9%（7 轮），最终引擎上不复现 → 回退（且 diff 大）。
2. `_recalc` 内 `a()/m()` 闭包内联 + `get canAct` 内联 + `Skill.spCost` 缓存（按 unit.s 对象身份 + baseSpCost/spCostMul 值）+ `_tickBuffs`
   里局部 `us = u.s`：用 `rl-layout-funcbench.mjs`（同进程交替 `Unit.prototype._recalc` / `get canAct` / `SkillRuntime.prototype.spCost`
   的原版，5 场景 15 轮）平均 **−0.2%**（+0.6…−1.0%）→ 回退。
3. `_checkBlock` 跳过 / `_buildEnemyIndex` dirty / 目标候选缓存：**没做**。原因：`_buildEnemyIndex` 每 tick 重建是因为敌人在动，
   「没有移动就不建」不成立（增量维护复杂）；`updateEnemy` 里每 tick 的 `_checkBlock` 是「新部署的阻挡者落在静止敌人旁边」的
   唯一发现途径（除一处 bond addon 外没有其它调用点），跳过需要全局 blockers-changed 信号（deploy/retreat/death/buff 多处），
   为 ≤4% 引入语义风险不划算。

**逐位不变 + 测试（最终状态 = 只改 ai.js）**
- `rl-layout-digest.mjs`：96 状态 × 4 布局（human、legacy、2 个固定随机合法布局）= **384/384 条完全相等**
  （leaks/killed/total/perfect/layerGainSum/layerGains/damageDealt/coins/bossDamage/ticks/reason/finished），每步改动后都重跑。
- `node tools/golden.mjs`：**ok**（roster/bonds/fields/matches/standins/diy 全部 match，≈80 s）。
- `node --test test/sim/*.test.js`（除 *.browser）：**1435 tests · 1432 pass · 0 fail · 3 skipped**。
- `node --test test/match/*.test.js`（除 *.browser）：**1731 tests · 1729 pass · 0 fail · 2 skipped**。
- `test/content` + `test/kits` + `test/bonds` + `test/items` + `test/bands` + `test/garrisons`：**3307 pass · 0 fail**。
- `node tools/ai/rl/browser-recorder-digest.selftest.mjs`：**DIGEST SELFTEST OK**。
- `node --test test/sim/perf.test.js`：bench wave 3235 ticks **36.8 µs/tick**，worst 1200 ticks **68.9 µs/tick**（阈值 500 µs）。
- 其他：`server/sim` 只改了 `ai.js` 一个表达式（无 Node API / 无随机数 / 无时钟）；`server/**` 其余未动。新增工具
  `tools/ai/rl/rl-layout-digest.mjs`、`rl-layout-stepbench.mjs`、`rl-layout-funcbench.mjs`（均只在 tools 侧计时/比对）。
- 遗留可做的（未做）：`effectiveProfile` 的 override 路径现在仍有 1 次 `{...base}` + 若干 for-in，自 hot 6.1% → 2.2%（profile 采样）；
  下一步的大头在 ai 主循环（updateEnemy/updateAlly）、`_checkBlock`、`_tickBuffs`、`emit`/技能 tick，都需要先做「状态变更代次/
  dirty 信号」类语义工作；WASM/事件驱动跳过空 tick 仍是数量级方案（风险高）。
