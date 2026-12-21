# NOTES-bc-v1 — 行为克隆 v1（action-level）：给定 state 预测人类下一步动作类型

**一句话**：把全部人类示范（8 局整局 2629 条 + 9 个 short4 run 385 条 = **3014 条** accepted intent，14 个动作类型）
做成「state → 下一个动作类型」数据集。按 seed 留一（LOTO）：

- FULL-only（8 折，n=2629）：**线性 softmax(state 74 + 历史 30 维) = 0.526** [CI .507-.545]，
  最好的 MLP（96×96）默认配置 0.447、调过的配置 0.497 —— **都高于多数类 0.308 / round+phase 条件化 0.316 /「复制上一个动作」0.404**，
  但 **MLP 没赢过线性**。
- SHORT-only（9 折，n=385）：线性 0.629、MLP 0.584（多数类/上一个动作 0.530）。
- MIX 训练（15 折，n=3014）：线性 0.559（full 行 0.532 / short 行 **0.743**）、MLP 0.489（0.454 / 0.727）。
- 所以：**动作类型确实是可学的（比多数类高 +0.22，比「复制上一个动作」高 +0.12），但在这个数据量下神经网络的非线性没有带来增益——
  线性在多类 softmax 上更强。** 数据量仍不足（学习曲线在 7 局训练数据时还在上升：1 局 .335 → 7 局 .528）。
- buy 槽位（在 g.buy 上）：沿用 unit-score-short4 同折结果，linear76 full-only 0.760、short-only 0.600、mixed full 行 0.735 / short 行 0.589；
  MLP+ctx 分别为 0.778 / 0.578 / 0.729 / 0.578；最佳是 linear+round 交互（0.765 / 0.556 / 0.786 / 0.611）。

代码 `tools/ai/rl/py/bc_v1.py`，结果与 OOF 概率在 `tools/ai/rl/out/bc-v1/`（`bc-v1.json`、`summary.txt`、`oof-*.npy` 等）。

---

## 1. 数据

| 来源 | 局/run | accepted intent | 备注 |
| --- | --- | --- | --- |
| 8 局整局 browser-recorder（1080 1012 1035 1011 1025 1036 1018 1037） | 8 | **2629**（270/323/331/393/314/376/266/356） | 取 retained accepted（`accepted && !discarded`），带 obs（本文件不用 obs） |
| 9 个 short4 stopped run（run-001/005/007/011/012/013/016/017/019） | 9 | **385**（58/35/43/54/44/42/36/38/35） | `accepted && replayable`；seed 1011/1012/1216/1059/1028/1250/1451/1440/1141 |
| **合计** | 17 | **3014** | 2629 full + 385 short |

- 动作类型（14 类，与 bc_v0.TYPES 同序）总计：g.move 1013、g.buy 478、g.unitStats 336、g.refresh 316、g.equip 277、
  g.reward 153、g.sell 150、g.ready 148、g.freeze 54、g.levelUp 41、g.choice 24、g.infoReady 8、g.band 8、g.diyBring 8。
  FULL-only：move 809 / buy 388 / refresh 310 / unitStats 336 / equip 260 / sell 147 / reward 143 / ready 112 /
  freeze 45 / levelUp 31 / choice 24 / infoReady 8 / band 8 / diyBring 8。
  SHORT-only：move 204 / buy 90 / refresh 6 / equip 17 / sell 3 / reward 10 / ready 36 / freeze 9 / levelUp 10（其余 0）。
- FULL 的 phase：PREP 2580、SP_DRAFT 24、INFO_CHECK/BAND_DRAFT/CUSTOM_CHECK 各 8、ROUND_START 1（那条是 g.unitStats）。
  SHORT 全是 PREP。
- **标签** = 该 intent 的 `t`（人类下一步真实动作）；**输入** = 该 intent 的 `state`（动作前的 m.private）+ round/phase + 之前已发生的动作序列。
  没有任何 obs 实体特征（short4 无 obs）；`state` 与 `obs` 的数值槽口径已在 unit_score_short4 里验证过等价，但本任务不需要。
- 两个数据集共有的 seed：1011、1012（15 个 seed 中）。**MIX 的留一**：某 seed 被留出时，它名下的整局行和 short4 行
  一起从训练里去掉（不会同 seed 跨 train/val）。full-only / short-only 各自只用自己的行（训练也不碰另一组）。

## 2. 特征（104 维 = state 74 + 历史 30）

- **state 74 维**（`bc_v1.state_features`；全部有名字、可在 JS 侧从 m.private 复算）：
  - 回合/阶段：round_norm, is_r1..r4, is_r5plus（6），phase 六类 one-hot（6）
  - 资源：funds/12、lp/32、alive、ready、can_ready、personal_choice（6）
  - 商店：level/6、maxLevel/6、upgradePrice/12、refreshPrice/2、freeRefreshes/3、frozen、specialRefresh、specialRefreshArmed（8）
  - 槽位摘要：slots_n、avail、avail_chess、avail_item、affordable、has_item、any_completes_merge、min_price、sum_price、any_frozen（10）
  - rewardOffer：has、tier、n、is_merge、queued（5）
  - 已拥有：hand_n、hand_golden、temp_n、stash、deploy_count、deploy_cap、board_n、board_chess、board_golden、
    equipped_items、owned_total、owned_distinct_base、owned_pairs、owned_triples、owned_max_tier（15）
  - 盟约：with_members、active、tier_sum、max_tier、layers_log、near_next（6）
  - 效果/敌人预览：effects_n、enemies_n、enemies_total、enemies_fly、enemies_boss（5）
  - 累计：lg_dmgDealt、lg_kills、lg_leaks、stats_gold、stats_refreshes、stats_merges（6），has_command（1）
- **历史 30 维**（`history_features`，只依赖之前已发生的 accepted intent）：
  本回合各动作类型已发生次数（14，截到 6 再 /5）、本回合内位置 pos_in_round（log1p/ln(41)）、
  上一个动作类型 one-hot（14）、has_prev（1）。
- 特征与标签的关系：`history` 的「上一个动作」本身就给出了「复制上一个动作」这个强基线（0.404），线性/MLP 都要在它之上。

## 3. 模型与评估

- **`linear`**：softmax 线性分类器，输入 104 维（state+hist）；AdamW lr 3e-3、wd 0.05、batch 64、300 epoch、label smoothing 0.05、2 个种子。
- **`mlp`**（主神经模型）：104 → 96 → 96 → 14，GELU、dropout 0.2；AdamW lr 1e-3、wd 0.05、batch 64、150 epoch、
  label smoothing 0.05、2 个初始化种子（softmax 概率平均）。
- **`bigmlp`**：同 mlp 但 hidden 256、dropout 0.3。
- **`mlp_state`**：只用 state 74 维（去掉历史）的 MLP —— 消融。
- 标准化按训练折；评估按 seed 留一（FULL 8 折 / SHORT 9 折 / MIX 15 折）；CPU（4 线程）训练，全部 3014 条 4 个变体 × 3 设置共 1364 s。
- 基线（每折只用训练折统计）：**多数类**、**(round,phase) 条件化多数**（样本 <5 回退 round，再回退全局）、**复制上一个动作**
  （同一 run 内上一条 accepted intent 的 t；没有上一条则回退条件化多数）。
- 指标：OOF top-1 + Wilson 95% CI、macro recall、逐类 P/R/F1、混淆矩阵、逐折、MIX 的 full/short 子集。

## 4. 结果（top-1 [95% CI]，macro recall）

| 设置 | 模型 | n | top-1 | 95% CI | macro recall |
| --- | --- | --- | --- | --- | --- |
| FULL-only（8 折） | majority | 2629 | 0.308 | [.290,.326] | 0.071 |
| | round+phase 条件化 | 2629 | 0.316 | [.298,.334] | 0.360 |
| | 复制上一个动作 | 2629 | 0.404 | [.385,.422] | 0.258 |
| | **linear**（state+hist） | 2629 | **0.526** | [.507,.545] | 0.583 |
| | mlp | 2629 | 0.447 | [.428,.466] | 0.571 |
| | mlp_state（无历史） | 2629 | 0.385 | [.366,.403] | 0.545 |
| | bigmlp | 2629 | 0.414 | [.395,.433] | 0.550 |
| SHORT-only（9 折） | majority / 条件化 / 上一个动作 | 385 | 0.530 | [.480,.579] | 0.111 / 0.111 / 0.192 |
| | **linear** | 385 | **0.629** | [.579,.675] | 0.457 |
| | mlp | 385 | 0.584 | [.535,.633] | 0.431 |
| | mlp_state | 385 | 0.525 | [.475,.574] | 0.364 |
| | bigmlp | 385 | 0.584 | [.535,.633] | 0.468 |
| MIX（15 折） | majority / 条件化 / 上一个动作 | 3014 | 0.336 / 0.343 / 0.420 | — | — |
| | **linear** | 3014 | **0.559** | [.541,.576] | 0.594（full 0.532，short **0.743**） |
| | mlp | 3014 | 0.489 | [.471,.507] | 0.583（full 0.454，short 0.727） |
| | mlp_state | 3014 | 0.420 | [.403,.438] | 0.562（full 0.389，short 0.634） |
| | bigmlp | 3014 | 0.465 | [.448,.483] | 0.574（full 0.434，short 0.683） |

- 逐折 top-1 范围：FULL-only linear .469-.586、mlp .369-.489；SHORT-only linear .368-.795、mlp .448-.841；
  MIX linear .486-.841、mlp .424-.818。short 的 9 折每折只有 35-58 条，折间很宽。
- **历史特征很重要**：mlp_state（无历史）0.385 只比「复制上一个」0.404 低一点点；加上历史（上一动作 one-hot + 回合内计数）
  到 0.447（mlp）/0.526（linear）。所以这个任务很大一部分是「序列惯性」。
- **MLP 没有超过线性**：同一套 104 维特征下 linear 0.526 vs mlp 0.447 / bigmlp 0.414（full-only），
  short-only、mixed 同样 linear 更高。原因看诊断（§5）：MLP 的 train acc 0.78-0.89，OOF 只有 0.43-0.50 ——
  它有容量但在这 2,600 条上泛化不如一个多类线性；特征里大量 one-hot/稀疏计数本来就是线性友好的。

### 逐类 recall（FULL-only，best=linear vs mlp）

| 类型 | n | linear recall | mlp recall | 说明 |
| --- | --- | --- | --- | --- |
| g.move | 809 | 0.717 | 0.452 | 数量最多；linear 主要靠它撑总 acc（precision 0.639） |
| g.buy | 388 | 0.655 | 0.691 | 都能学；易被 predicted 成 refresh/equip 等 |
| g.refresh | 310 | 0.377 | 0.365 | 中等；最常被误判成 buy（linear 96/310） |
| g.unitStats | 336 | 0.205 | 0.104 | 查看单位——几乎是 UI 噪声，学不会 |
| g.equip | 260 | 0.288 | 0.323 | 弱；常被误判为 move/refresh |
| g.sell | 147 | 0.340 | 0.401 | 弱 |
| g.reward | 143 | **0.944** | 0.972 | 由 rewardOffer/offer 存在直接决定，白给 |
| g.ready | 112 | 0.411 | 0.482 | 中等 |
| g.freeze | 45 | 0.156 | 0.133 | 基本学不会 |
| g.levelUp | 31 | 0.065 | 0.065 | 学不会（见 §7 与 levelUp 分析） |
| g.choice / infoReady / band / diyBring | 24/8/8/8 | 1.000 | 1.000 | 各是一次流程/阶段事件，8 折里都在训练出现过；样本极少，数字不可靠 |

- 线性在 FULL-only 的混淆（行=真实，列=预测；只列主要错法）：`move→unitStats 50 / equip 41 / ready 36`、
  `buy→refresh 53 / sell 16 / levelUp 12`、`refresh→buy 96 / equip 44`、`unitStats→move 139`、
  `equip→move 51 / refresh 54 / unitStats 24`、`sell→move 30`、`ready→move 41`、`freeze→move 12`、`levelUp→buy 23`。
  完整矩阵在 `out/bc-v1/summary.txt`。
- **能学的**：move、buy、reward（界面线索）、equip/sell/ready 弱信号；
  **学不会的**：unitStats（查看）、freeze、levelUp（时机依赖回合与资金，样本 31/41 个）、以及所有 <30 条的稀有类。

## 5. MLP 调参探测与学习曲线

- **MLP 超参探测**（`mlp_probe.py`，FULL-only 8 折，1 个种子，7 组配置）：0.434-0.497；最好的是
  `h96, dropout .3, lr 3e-4, wd .05, 300 epoch` → **0.497**（train acc 0.784）；默认配置 0.453（同 1 seed）。
  其它（h64/h128/h256、lr 1e-3/3e-3/5e-4、wd .01-.1、bs64/128）都在 0.434-0.453。
  → 即使挑到最好的 MLP，仍低于线性 0.526。**没有找到「神经网络超过线性」的配置**。
- **学习曲线**（`learning_curve.py`，linear state+hist，FULL-only 8 折 OOF，训练局数 k=1..7）：

| 训练局数 k | 1 | 2 | 3 | 4 | 5 | 6 | 7 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| OOF top-1 | 0.335 | 0.405 | 0.440 | 0.468 | 0.491 | 0.504 | **0.528** |

  单调上升、k=7 时还没看到平台（6→7 仍 +0.024）。粗略按 log 拟合（0.335 + 0.099·ln k）：k=16（~16 局）→ ~0.61，
  k=32 → ~0.68 —— 外推很不可靠，但方向是「再加 2-4 倍数据还有明显空间」。
- **与 BC v0 对比**（BC v0：3 局 924 条，14 类）：多数类 0.289；只用 obs globals 的 MLP 0.373 [.343,.405]；
  obs 实体 Transformer 0.351。现在 8 局 2629 条、特征更强（104 维 state+hist）：linear 0.526、MLP 0.447-0.497。
  对多数类的优势从 **+0.084 → +0.22**（linear），MLP 从 +0.084（v0 的 globals-only）到 +0.14~+0.19。
  注意 v0 与 v1 的特征不同（v0 只有 54 维 obs globals；v1 是 state 74 + 历史 30），且 v0 只 3 折；
  数字不能直接相减当「数据的作用」。
- **short4 的作用**：MIX 里 short 行的 0.743 明显高于 short-only 的 0.629（多了整局数据）；
  但 FULL 行从 full-only 0.526 变成 MIX 0.532（+0.006，噪声）→ short4 反哺整局模型没有证据（与 unit-score 的结论一致）。

## 6. buy 槽位（在 g.buy 行上）

动作类型头之外，买哪个槽位沿用 unit-score-short4 的同折结果（同一套 state 候选特征，LOTO）：

| 设置 | linear76（部署口径） | linear_round10 | mlp_ctx（32 sctx） |
| --- | --- | --- | --- |
| FULL-only（388 个 buy） | 0.760 [.715,.800] | 0.765 [.721,.805] | **0.778** [.734,.817] |
| SHORT-only（90） | **0.600** [.497,.695] | 0.556 [.453,.654] | 0.578 [.475,.675] |
| MIXED · full 行（388） | 0.735 [.688,.776] | **0.786** [.743,.824] | 0.729 [.683,.771] |
| MIXED · short 行（90） | 0.589 [.486,.685] | **0.611** [.508,.705] | 0.578 [.475,.675] |

- 组合起来的近似上限：动作类型头在 full-only 对 g.buy 的 recall = 0.655（linear）/0.691（mlp），
  若只在「类型判对 = buy」时再判槽位（槽位头 0.76），联合命中 ≈ 0.655 × 0.76 ≈ 0.50（未直接测 joint）；
  这也说明动作类型头是当前联合策略的最大短板（buy 召回 0.66）。
- 槽位头最好的仍是 **linear + 10 列 round 交互**（见 unit-score-short4 的 §SHORT4.6）；MLP+ctx 没有更好。

## 7. 启发式 legacy AI 的摆放作为「低质量数据」（lead 补充方向）

在人类数据不足的现状下，先看原本的启发式 legacy AI 在同一批 seed/回合里怎么摆（复用了
`out/human-vs-legacy-layout/result-8x12-hybrid.json`：8 seed × R2-R13 = 96 个状态，每个状态有
人类实际棋盘和 legacy 对同一单位的摆放；`legacy_layout_stats.py` → `legacy-layout-stats.json`）：

| 指标（96 状态，699 个「人类上场单位」） | 数值 |
| --- | --- |
| 平均上场数 | 人类 7.52 / legacy 7.39（722 / 709 个棋子） |
| legacy 选到**同一个单位（uid）** | 521 / 699 = **74.5%**（legacy 自己的 703 个里 74.1%） |
| 同 uid 中**同一格 (row,col)** | 74 / 521 = **14.2%**（占全部人类上场单位 10.6%） |
| 同 uid 中**同一朝向** | 218 / 521 = **41.8%**（占人类上场单位 31.2%） |
| 行分布（人类） | row 9:136, 10:206, 11:239, 12:141（集中 10-11） |
| 行分布（legacy） | row 9:152, 10:252, 11:202, 12:103（更偏 9-10） |
| 列分布（人类） | col 3:60, 4:192, 5:260, 6:164, 7:40, 8:6（集中在 4-6，尤其 5） |
| 列分布（legacy） | col 3:133, 4:190, 5:174, 6:137, 7:48, 8:27（铺得更宽） |
| 朝向（人类） | RIGHT 515 / DOWN 130 / UP 72 / LEFT 5（71% RIGHT） |
| 朝向（legacy） | RIGHT 300 / DOWN 273 / LEFT 112 / UP 24（RIGHT 42%、DOWN 38%） |

读数与建议：

1. **legacy 的「选谁上场」与人类有 75% 重合，但「摆哪一格」只有 14% 重合、朝向 42%**。
   它是「同一份弹药的另一种摆法」：可以用作**选谁（buy/上谁）**的低质量参考，但直接拿它的格子/朝向当
   g.move 的伪标签会教出与人类不一致的布局（同一格仅 14%）。
2. 如果把它当低质量数据来用，方式应当是：① **预训练/行为先验**（先用 legacy 摆法训一个摆放头，再用人类微调）；
   ② **辅助目标**（与人类 BC loss 一起加的 placement/position 辅助回归或排序，而不是硬伪标签）；
   ③ 若目标是「能打的神经策略」而不是「像人」，legacy 自对弈可以无限生成（确定性引擎重放），
   比人类 3014 条多几个量级——但它是「能赢的规则」不是「人类模仿」，两者要分开汇报。
3. 本文件**还没有把 legacy 摆放混进 BC v1 训练**；这里只给出规模与吻合度的第一张表。
   下一步若要试，先试 ①：用 96 状态的 legacy 摆放做预训练再在人类数据上微调，
   在 g.move 行上比较「只人类 BC」 vs 「legacy 预训练 + 人类微调」；基线已有（人类 g.move recall 0.717 linear / 0.452 mlp）。
4. 也可用仿真器批量生成 legacy 的**动作流**（buy/levelUp/refresh/move 的 intent 序列）作为低质量模仿数据；
   现有 `out/human-vs-legacy-layout` 只有每回合的终局摆放，没有动作流——需要另一个 lane 导出（用
   `server/ai/bot` + 录制器即可），这会是下一步最值得做的数据扩充。

## 8. 结论：神经网络 / 数据量判断

- **动作类型 BC 是可学的**：FULL-only linear 0.526 vs 多数类 0.308（+0.218）vs「复制上一个动作」0.404（+0.122）；
  SHORT-only linear 0.629 vs 0.530（+0.099）；MIX 0.559 vs 0.336（+0.223）/上一个动作 0.420（+0.139）。
- **神经网络（MLP 96×96）没有超过线性**：默认 0.447、最佳调参 0.497，仍 < 线性 0.526；
  short/mixed 同样。原因：特征以稀疏 one-hot/计数为主（上一个动作、回合内计数），线性对它们更合适，MLP 在 2.6k 样本上过拟合/泛化差。
  要「真·神经」更好的话，需要更多数据（至少 2-4 倍）或换输入表示（实体序列 Transformer，此前 bc_v0 上也没有赢）。
- **数据量**：线性学习曲线 1→7 局：0.335→0.528 单调上升且未饱和。粗略 log 外推：每翻倍数据约 +0.06-0.07；
  想要稳定 >0.60 的量级，可能需要 ~25-30 局整局数据（现在是 8 局）。短期最便宜的增量是
  ① 更多人类整局录制（每局 ~330 条，最干净）；② legacy 自对弈的弱监督动作流（量大但质量低，见 §7）。
- **哪些头值得继续**：(a) g.move/g.buy/g.reward 已可学；(b) g.levelUp/freeze/unitStats 仍不可学；
  (c) buy 槽位头（unit-score）已成熟（linear76 0.760 full-only、linear_round10 0.765），可以跟动作类型头串成两段式策略：
  先判「现在做什么」（类型），若 buy 再判槽位——联合命中约 0.50（full-only）；要提升先补 buy 的类型召回（0.655→0.69 用 MLP）。
- 没有接进 bot、没有改 server。

## 9. 复跑与产物

```powershell
$py = "D:\project\html\.venvs\sp-rl\Scripts\python.exe"
cd D:\project\html\Stronghold-Protocol\tools\ai\rl\py
$env:OMP_NUM_THREADS="4"
& $py bc_v1.py --variants linear,mlp,mlp_state,bigmlp --seed-count 2 --device cpu --out ..\out\bc-v1\bc-v1.json   # ~1364s
cd ..\out\bc-v1
& $py summarize_bc_v1.py > $null       # → summary.txt
& $py mlp_probe.py                     # MLP 超参探测 → mlp_probe.json/log
& $py learning_curve.py                # 学习曲线 → learning_curve.json/log
& $py legacy_layout_stats.py           # 启发式摆放对照 → legacy-layout-stats.json / legacy-layout.txt
```

`out/bc-v1/` 产物：`bc-v1.json`（全部指标/混淆/特征名/每行标签）、`summary.txt`、`oof-<setting>-<variant>.npy`
（OOF 概率，行序 = `pool-<setting>.npy`）、`pred-<setting>-<baseline>.npy`、`y-<setting>.npy`、
`bc-v1.log`、`mlp_probe.{py,json,log}`、`learning_curve.{py,json,log}`、`legacy_layout_stats.py`、`legacy-layout-stats.json`、`legacy-layout.txt`。
