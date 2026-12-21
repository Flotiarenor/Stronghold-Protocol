# NOTES-unit-score-v0（+ §SHORT4）— 候选打分：买谁 / 领谁

> **§SHORT4（最新，本次）**：用 `out/short4/runs` 的 9 个 stopped（round-limit）短局（4 回合、真人控全部经济）的
> **90 个 g.buy** 与 8 局整局（388 buy）做重训/对照；并做 levelUp 时机统计。见下面 **§SHORT4**。
> 之后依次是 **§V2**（v2，6 局整局，1036 已并入）、**§V1**（5 局）、**§1–§8**（v0，4 局旧表存档）。

---

# §SHORT4 — 短局（short4）人类购买行为对照

数据/代码：`py/unit_score_short4.py`（state 特征 + 实验）、`out/unit-score-short4/`（`short4-exp.json`、`summary.txt`、
`levelup.json`、`structure` 等）。全部数字为本次实测。

## SHORT4.1 数据与口径

**short4 是 4 回合的工具房**：9 个 `status=='stopped'`（reason round-limit）的 run，每个 run 的 seed：

| run | 001 | 005 | 007 | 011 | 012 | 013 | 016 | 017 | 019 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| seed | 1011 | 1012 | 1216 | 1059 | 1028 | 1250 | 1451 | 1440 | 1141 |

- 其余 10 个 run（run-002/008 running、003/004/006/009/010/014/015/018 aborted）**没有用**。
- 过滤 `kind=='intent' and accepted and replayable`：9 局共 **385** 条 intent，其中 **g.buy 90 条**
  （R1 18 / R2 27 / R3 20 / R4 25；每局 8-11 次），g.levelUp 10、g.refresh 6、g.ready 36、g.equip 17、g.move 204。
  候选数 K：{2:13, 3:32, 4:35, 5:10}（无 6 槽），共 312 个候选行。
- 原有整局数据 **8 局 × 388 g.buy**（1080 1012 1035 1011 1025 1036 1018 1037；1946 个候选行）保留不变。
  MIX = 478 个 buy；按 seed 分组共 15 个 seed（1011、1012 两局在两边都出现，**留一时该 seed 的整局行和 short4 行同时剔出训练**）。
- **short4 的 intent 没有 `obs`**（只有 `state` = `m.private`）。`unit_score_short4.py` 用 state 直接复算了
  `unit_score_v0.featurize` 的 **76 列候选特征**（列名/列序完全相同）：用 `state.shop.slots` + 数据表 v3_1_1
  + `state.bonds` / `board`+`hand`+`temp`，数值槽按 obs.mjs 的 pushShop 公式（tier=rec.tier/6、price=basePrice/6、
  merges=upgradeNum/3、count=1/6、live=1、sell_price=copies=0）复算，`completes_merge` 按引擎
  `completesChessMerge` 的逻辑复算（非 golden、同 base 非 golden 份数+1 ≥ upgradeNum）。
- **对拍**（FULL 388 buy / 1946 候选 / 76 列 × 1946 = 147,896 格）：state 特征 vs obs 特征
  **max|Δ| = 2.0e-6，超阈值(1e-4)格 0/147,896**，特征名一致、mask/chosen 一致。唯一一开始不一致的是
  `slot_pos`：必须用**原始槽位下标 / (K-1)**（含已售/空槽的洞），不是候选在过滤后列表里的序号——已修。
  short4 的 312 个候选 `dt_known` 全部 =1（无缺表）。
- **上下文**：short4 没有 obs 的 globals 48，所以 MLP 变体用从 state+intent.round 重建的 **sctx（32 维）**：
  round_norm、is_r1..r4、is_early(≤4)、funds/12、shop.level/6、maxLevel/6、upgradePrice/12、refreshPrice/2、
  freeRefreshes/3、frozen、specialRefresh(Armed)、lp/32、hand/temp/stash 计数、deployCount/Cap、bonds_with_members/23、
  bonds_active/23、sigma_tiers/40、effects_count/8、personal_choice、ready、lg(dmgDealt/kills/leaks)、owned_units/10、n_cands/6。
  FULL 与 SHORT 用同一套 sctx。上一轮 8 局 + obs54 ctx 的 MLP（round-exp `base` = 0.768）仅作参照，不混用。
- **模型/配方**（与 round-exp 一致）：`linear76` = 76 维候选特征上的线性打分（无 ctx，300 epoch、**1 个种子**、
  FitCfg 默认 lr 3e-3 wd 0.05 batch 16，= 部署口径）；`linear_round10` = 再过 `round_exp.round_cand` 加
  **10 列候选×round 交互**（is_item×r1..r4、×early、×late、×rnorm、completes_merge×r1、owned_base×r1、price×r1）
  的线性（86 列）；`mlp_ctx` = MLP（130→64→64→1，200 epoch，dropout 0.2，**3 个初始化种子取平均**）输入 76 候选 + sctx。
  线性/MLP 的标准差统计按训练折算。全部在 CPU（4 线程）上跑：GPU 被别的 lane 占着时每折要 27-30s，CPU 每折 4-9s。
- **复现校验**：FULL-only 上 `linear76 = 0.760`、`linear_round10 = 0.765`，与 round-exp（obs 特征）的
  0.760 / 0.765 完全一致 → 说明 state 复算的特征与训练配方等价。

## SHORT4.2 主结果（按 seed 留一）

**FULL-only（8 折，n=388）**

| 变体 | top-1 [95% CI] | R1 | R2 | R3 | R4 | R5-8 | R9+ | 每折 min..max |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| linear76（部署口径） | 0.760 [.715,.800] | .500 (16) | .750 (20) | .500 (18) | .875 (24) | .680 (100) | .829 (210) | .708..849 |
| linear_round10 | 0.765 [.721,.805] | .812 (16) | .700 (20) | .556 (18) | .875 (24) | .670 (100) | .819 (210) | .704..849 |
| mlp_ctx（sctx 32） | **0.778** [.734,.817] | .938 (16) | .600 (20) | .944 (18) | .875 (24) | .630 (100) | .829 (210) | .729..887 |

**SHORT-only（9 折，n=90）**

| 变体 | top-1 [95% CI] | R1 (18) | R2 (27) | R3 (20) | R4 (25) | 每折 min..max |
| --- | --- | --- | --- | --- | --- | --- |
| linear76 | **0.600** [.497,.695] | .444 | .667 | .700 | .560 | .400..750 |
| linear_round10 | 0.556 [.453,.654] | .389 | .556 | .700 | .560 | .300..727 |
| mlp_ctx | 0.578 [.475,.675] | .556 | .481 | .800 | .520 | .400..818 |

**MIXED（full+short4 一起训，15 折，n=478；整体 / full 行 / short 行）**

| 变体 | 整体 top-1 [CI] | full 388 行 | short 90 行 | 整体 R1..R4 |
| --- | --- | --- | --- | --- |
| linear76 | 0.707 [.665,.746] | 0.735 [.688,.776] | 0.589 [.486,.685] | .500 / .553 / .632 / .837 |
| **linear_round10** | **0.753** [.713,.790] | 0.786 [.743,.824] | 0.611 [.508,.705] | .559 / .596 / .684 / .796 |
| mlp_ctx | 0.701 [.658,.740] | 0.729 [.683,.771] | 0.578 [.475,.675] | .647 / .574 / .632 / .694 |
| linear76_w3（short4 ×3 加权） | 0.674 [.630,.714] | 0.698 [.651,.742] | 0.567 [.464,.664] | .471 / .553 / .579 / .816 |
| linear_round10_w3 | 0.738 [.697,.776] | 0.771 [.726,.810] | 0.600 [.497,.695] | .618 / .532 / .684 / .755 |

MIXED short 行的 R1..R4：linear76 .500/.481/.600/.760；linear_round10 .444/.556/.650/.760；mlp_ctx .500/.556/.650/.600。
MIXED 每折 top-1 范围：linear76 .400..787、linear_round10 .400..887、mlp_ctx .250..887（15 个 seed 里有 7 个只有 8-11 个 short 决策，
单独看它们的 acc 没有意义，只作 spread 参考）。

**跨数据集（非 LOTO，诊断）**：

| 训练 → 测试 | linear76 | linear_round10 | mlp_ctx |
| --- | --- | --- | --- |
| full（全 8 局）→ short（90） | 0.533 [.431,.633] | 0.589 [.486,.685] | 0.522 [.420,.622] |
| short（全 9 run）→ full（388） | 0.472 [.422,.521] | 0.459 [.410,.509] | 0.361 [.315,.410] |

## SHORT4.3 和「只用 8 局整局」比：有没有提升？

**把 short4 混进训练，对整局行基本没有提升（按变体方向不一致，都是噪声量级）**：

| 变体 | full-only（8 局训） | mixed 的 full 行 | Δ | short-only | mixed 的 short 行 | Δ |
| --- | --- | --- | --- | --- | --- | --- |
| linear76 | 0.760 | 0.735 | **−0.025** | 0.600 | 0.589 | −0.011 |
| linear_round10 | 0.765 | 0.786 | +0.021 | 0.556 | 0.611 | +0.055 |
| mlp_ctx | 0.778 | 0.729 | **−0.049** | 0.578 | 0.578 | 0.000 |

- full 行 Δ 从 −0.049 到 +0.021 横跳、方向随变体翻转 → n=388、CI ±0.04，**读不出「short4 让整局模型变好」**。
- short 行：MIXED（0.589/0.611/0.578）与 short-only（0.600/0.556/0.578）差不多，都高于「整局训 → short 测」的
  纯迁移（0.533/0.589/0.522）：linear76 +0.056、mlp_ctx +0.056、round10 +0.022。也就是说 short4 数据对 short4 本身有用，
  但作为整局模型的补充只有边际收益。
- **short4-only 的表现比整局差一截**（0.56-0.60 vs 0.76-0.78）：只有 90 个决策、每折 8-11 个验证决策；R1/R2 尤其差（.39-.66）。
  不是「short4 更难」的直接证据，主要是样本太少 + 4 回合里能学的偏好（早买干员、别买道具）在全表里占比高但方差大。
- **short4 ×3 加权反而更差**（linear76_w3 full .698 / short .567；round10_w3 full .771 / short .600）→ 不要按「short4 重要」去加权。

## SHORT4.4 人类 R1–R4 选 chess / item 的分布，以及模型是否学到

**人类**（90 个 short4 buy vs 78 个整局 R1-R4 buy）：

| | R1 | R2 | R3 | R4 | R1-R4 合计 item |
| --- | --- | --- | --- | --- | --- |
| short4（n=90） | 18 chess / **0 item** | 18 / 9（33%） | 15 / 5（25%） | 24 / 1（4%） | 15/90 = 16.7% |
| full 8 局（n=78） | 16 / **0** | 12 / 8（40%） | 16 / 2（11%） | 19 / 5（21%） | 15/78 = 19.2% |

- **「前 4 回合 0 道具」不成立**：只有 **R1 是 0 道具**（short4 0/18、整局 0/16）；人类从 R2 起就会买道具
  （short4 R2 33%、R3 25%、R4 4%；整局 R2 40%、R3 11%、R4 21%）。short4 的 R4 几乎不买道具（1/25），整局 R4 还是 21%。
- **模型选的 item 数（MIXED，模型 argmax 的 kind）**：

| 变体 | R1 (human 0) | R2 (human 17) | R3 (human 7) | R4 (human 6) |
| --- | --- | --- | --- | --- |
| linear76 | **11/34**（把道具当第一选择） | 20/47 | 11/38 | 10/49 |
| linear_round10 | **0/34** | 17/47 | 6/38 | 4/49 |
| mlp_ctx | 1/34 | 19/47 | 7/38 | 8/49 |

  → 不做回合交互的 `linear76` 会在 R1 预测买道具（11/34 = 32%，而人类 0/34；整个 full-only 也是 6/16 而人类 0/16）——
  这和老问题一致。`linear_round10` 用 10 个交互列把这个修掉了（0/34），且 R2-R4 的 item 数与人类几乎一致；
  `mlp_ctx` 靠 round 特征基本也修掉（1/34）。**short4 的人类 R1 同样是全 chess（18/18）**，与整局一致。

## SHORT4.5 levelUp 时机（短局 / 整局）

`out/unit-score-short4/levelup.json` + `levelup.txt`。对每个 accepted intent 取动作前的 state（short4 还要求 replayable），
只看 PREP；`can_upgrade = shop.level < maxLevel 且 funds >= upgradePrice`。

- **SHORT（9 run）：10 次 g.levelUp**（每局 1-2 次：run-017=1440 有 2 次）。**全部在 R3（7 次）或 R4（3 次）**；
  8 局在 R3 升（level 1→2）、1059/1028 在 R4 升、1440 在 R3 与 R4 各一次（R4 那次 2→3）。
  升级时：funds 3-8（中位 6）、upgradePrice 2-3（中位 3）、商店等级全是 1（除 1440 R4 的 2→3）、
  已拥有 4-7 个干员（中位 5）、deploy 3-7/8、kills 8-26。
- **FULL（8 局）：31 次**，每局 3-5 次；回合分布 R2 2、R3 5、R4 2、R5 1、R6 5、R7 3、R8 1、R9 3、R10 2、R11 1、R12 2、R13 3、R14 1。
  每局**第一次升级**：R2 ×2（1011、1018）、R3 ×5、R4 ×1 → 整局也是「R3 左右第一次升级」居多。
  升级时中位：funds 9、upgradePrice 7、商店等级 2、owned 12、round 7。
- **机会率**：full 里 can_upgrade 的 PREP intent 358/2580（13.9%），其中只有 31 次真的 levelUp（8.7%）；
  short 里 44/385（11.4%），其中 10 次 levelUp（22.7%）。can_upgrade 时人类最常做的仍是 g.buy
  （short：buy 27 / levelUp 10 / move 7；full：buy 119 / refresh 70 / move 68 / levelUp 31 / equip 21 / unitStats 21 / reward 13 / sell 11 / freeze 4）
  → **「钱够升级」远不等于「这时候该升级」**。
- can_upgrade 状态里「这个 intent 是 levelUp」的概率（描述性）：
  - short：R2 0/11=0.00，R3 7/18=0.39，R4 3/15=0.20。
  - full：R2 2/10=.20、R3 5/12=.42、R4 2/14=.14、R5 1/15=.07、R6 5/13=.38、R7 3/10=.30、R8 1/20=.05、R9 3/15=.20、
    R10 2/52=.04、R11 1/26=.04、R12 2/54=.04、R13 3/46=.07、R14 1/71=.01。
- **小模型「是否该升级」**（只在 can_upgrade 的 PREP intent 上，22 个特征：round one-hot+norm、funds、upgradePrice、
  slack、shopLevel、refreshPrice、freeRefreshes、owned/hand/temp/deploy 计数、lp、lg kills/dmg、bonds_active、round 内位置；
  16 隐层 MLP，LOTO 按 seed）：

| 数据 | n | 正例 | 基础率 | AUC | acc@0.5 |
| --- | --- | --- | --- | --- | --- |
| 全部（full+short） | 402 | 41 | 0.102 | 0.566 | 0.746（=全判「不升」） |
| full | 358 | 31 | 0.087 | 0.616 | 0.807（=全判「不升」） |
| short | 44 | 10 | 0.227 | 0.603 | 0.682 |

  → AUC 只比随机好 0.07-0.12；acc@0.5 完全靠「多数是不升级」。**数据量不足**（全库正例 41 个；short 只有 10 个）。
- **能给的只有描述性规则**（不是学出来的模型）：短局里把升级放在 **R3（funds≈upgradePrice，level 1→2）** 与已有 10/10 一致，
  但「R3 且 can_upgrade」时也只有 7/18 是真的升；整局则在 R3 与 R6 两个窗口概率最高（~0.4），R10 以后即使钱够也很少升（<0.05）。
  不建议现在把它做成一个打分头/时机分类器——正例太少。

## SHORT4.6 结论与建议

1. **short4 数据可用且与整局同口径**：state 复算的 76 列特征与 obs 逐格一致（2e-6）。9 个 stopped run 共 90 个 buy（R1-R4）。
2. **short4-only：top-1 0.556-0.600**（linear76 0.600 [.497,.695] 最高，mlp_ctx 0.578、round10 0.556）——样本小，
   **差距远小于 CI**，不能据此说哪个模型更好。纯用 8 局训的模型直接测 short4 只有 0.52-0.59，混入 short4 后 short 行回到 0.58-0.61。
3. **对 8 局整局模型没有可靠提升**：mixed vs full-only 的 full 行 Δ 在 −0.049..+0.021 之间翻转；加权 ×3 更差。
   建议：**整局部署模型继续只用整局数据训**；short4 数据作为「早段 / 短局」的独立数据源保存，若要用，按 short4 单独建模或只做评估。
4. **线性 + 10 列 round 交互（linear_round10）是这批实验里最值得注意的变体**：FULL-only 0.765（vs linear76 0.760）、
   MIXED 0.753（full 行 0.786、short 行 0.611）均为三个变体最高或并列；**并且它把「R1 买道具」的毛病修掉了**
   （R1 选 item：linear76 11/34 → round10 0/34，人类 0/34）；代价只是加 10 个由 `round` 门控的乘积列，
   JS 侧只需 `round`（match/obs 里已有）与 4 个候选特征（is_item、completes_merge、owned_base、price）。
   **如果要给 JS 加一个「卡片概率/购买臂」的升级，优先考虑 round10 线性**：导入 86 列（76 + 10 交互）的线性权重即可，
   **不需要 sctx**。MLP+ctx（需要 32 维 sctx）在 mixed 上没赢过 linear_round10，不推荐现在上。
5. **levelUp**：short4 的 10 次全在 R3/R4；整局 31 次多在 R3 与 R6 两个窗口，「钱够」时只有 8.7%/22.7% 真的升：
   时机主要由回合与「刚够钱」决定，现有 41 个正例不足以训分类器（AUC 0.57-0.62）。先按描述性规则（R3 优先、R6 次之）写死，
   等有 more runs 再学。

## SHORT4.7 复跑

```powershell
$py = "D:\project\html\.venvs\sp-rl\Scripts\python.exe"
cd D:\project\html\Stronghold-Protocol\tools\ai\rl\py
# 主实验（CPU 4 线程约 12 分钟；GPU 被占时更慢）：linear76 / linear_round10 / mlp_ctx × {full_only, short_only, mixed} + cross
$env:OMP_NUM_THREADS="4"
& $py unit_score_short4.py --variants linear76,linear_round10,mlp_ctx --seed-count 3 --device cpu `
    --out ..\out\unit-score-short4\short4-exp.json
# 注意：上面的 linear 是 3 个种子平均的旧跑法；最终 JSON 的 linear 已替换为 1 种子配方（= round-exp）：
& $py unit_score_short4.py --variants linear76,linear_round10 --seed-count 1 --device cpu `
    --out ..\out\unit-score-short4\short4-exp-linear1.json
cd ..\out\unit-score-short4
& $py merge_linear1.py ; & $py summarize_short4.py
& $py levelup_analysis.py ; & $py human_stats.py
```

产物：`out/unit-score-short4/short4-exp.json`（合并后的最终结果）、`summary.txt`（本次所有表）、
`short4-exp-*.json/log`（各次原始跑）、`levelup.json/.txt`、`human_kind_by_round.json`、`human-stats.txt`、
`explore_short4.py`（run/计数）、`summarize_short4.py`、`merge_linear1.py`、`merge_w3.py`、`short4-exp-w3.json`。

---

# 以下为 v2 / v1 / v0 的存档

> **v2**：并入第 6 局 seed-1036 → **6 折 LOTO**，buy 235+53=**288**、reward 85+19=**104**；
> 数据表沿用 `data/versions/act3autochess-v3_1_1`；另导出 `out/unit-score-v0/model-export.json`
> （linear + small MLP 权重 + 特征定义，给接进 bot 用）。见下面 **§V2**。
> **§V1** 是 5 局（v3_1_1）的记录；**§1–§8** 是 v0（4 局、错用旧数据表）的存档，数字已过时。

---

## V2. 6 局（+ seed-1036）

### V2.1 数据与样本量

新局 `seed-1036/attempts/attempt-001.jsonl`：manifest `act3autochess@V3_1_1`（胜、LP18、14 回合、层数 722、0 漏怪），
按同一过滤得到 **376** 条 accepted intent（manifest：retainedSteps 376 / accepted 465，89 条被回退丢弃、4 次 rollback）。
数据表不变（`data/versions/act3autochess-v3_1_1`：312 chess / 116 items / 26 bonds；6 局候选的 `dt_known` 全为 1，
buy 1452 个候选、reward 312 个候选，0 缺失）。脚本对每局 manifest 断言 `version == act3autochess@V3_1_1`。

| seed | buy | reward | 入选 intent | 备注 |
| --- | --- | --- | --- | --- |
| 1080 | 47 | 16 | 270 | |
| 1012 | 48 | 18 | 323 | |
| 1035 | 45 | 15 | 331 | attempt-002 |
| 1011 | 51 | 20 | 393 | |
| 1025 | 44 | 16 | 314 | v1 新增 |
| **1036（新）** | **53** | **19** | **376** | v2 新增 |
| **合计** | **288**（235+53） | **104**（85+19） | 2007 | |

K 分布：buy {2:5, 3:24, 4:50, 5:84, 6:125}（均值 5.05）；reward 104 条全 K=3。
**口径与 v1 完全一致**：200 epoch 固定（不在验证集上调）、mlp/obs 3 个初始化种子、linear/lin5 单种子（300 epoch）、
候选特征 76 维 + 上下文 54 维（globals 48 + 6 派生）、`lin5` 的 5 个特征同 v1、按 seed 留一 6 折（5 训 1 验）、
OOF = 6 折 seed-0 预测拼接；CI 用 Wilson 95%，与基线的差用逐决策配对 bootstrap（3000 次）。

### V2.2 购买选择（buy，n=288，6 折 LOTO）

| 模型 | OOF top-1 | 95% Wilson CI | 1080 (47) | 1012 (48) | 1035 (45) | 1011 (51) | 1025 (44) | **1036 (53)** |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `linear` | 0.726 | [0.671, 0.774] | 0.723 | 0.688 | 0.778 | 0.686 | 0.682 | 0.792 |
| `lin5` | 0.639 | [0.582, 0.692] | 0.638 | 0.583 | 0.622 | 0.588 | 0.636 | 0.755 |
| `mlp` | 0.747 | [0.693, 0.793] | 0.745±0.037 | 0.688±0.055 | 0.770±0.026 | 0.699±0.011 | 0.705±0.023 | 0.855±0.022 |
| `obs` | **0.757** | [0.704, 0.803] | 0.695±0.033 | 0.708±0.036 | 0.859±0.013 | 0.673±0.030 | 0.765±0.013 | 0.830±0.033 |

**基线（6 局；期望准确率）**：uniform 0.211、majority_slot 0.285、cheapest 0.307、most_expensive 0.198、
highest_tier 0.233、bond_active 0.334、bond_gap/gap_small 0.218、owned_base 0.413、**owned_id 0.440（最佳）**、
completes_merge 0.338、prefer_item 0.386、merges_low 0.386、atk 0.177、maxhp 0.123、block 0.151、cost 0.215、rarity 0.215。

**配对 bootstrap Δ（seed-0 − 基线）**：linear vs owned_id +0.285 [+0.223,+0.346]；lin5 +0.198 [+0.146,+0.249]；
mlp +0.306 [+0.246,+0.365]；obs +0.317 [+0.253,+0.376]。lin5 vs block +0.488；linear vs block +0.575。

### V2.3 奖励选择（reward，n=104，6 折 LOTO）

| 模型 | OOF top-1 | 95% Wilson CI | 1080 (16) | 1012 (18) | 1035 (15) | 1011 (20) | 1025 (16) | **1036 (19)** |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `linear` | 0.673 | [0.578, 0.756] | 0.750 | 0.722 | 0.800 | 0.550 | 0.625 | 0.632 |
| `lin5` | 0.490 | [0.396, 0.585] | 0.438 | 0.444 | 0.467 | 0.550 | 0.438 | 0.579 |
| `mlp` | **0.702** | [0.608, 0.781] | 0.812±0.000 | 0.667±0.096 | 0.733±0.067 | 0.683±0.104 | 0.646±0.095 | 0.737±0.053 |
| `obs` | 0.673 | [0.578, 0.756] | 0.792±0.036 | 0.556±0.000 | 0.733±0.000 | 0.733±0.029 | 0.562±0.062 | 0.684±0.053 |

**基线（6 局）**：uniform/cheapest/most_expensive 0.333、majority_slot 0.413、highest_tier 0.340、**bond_active 0.534（最佳）**、
bond_gap/gap_small 0.409、owned_base 0.500、owned_id 0.502、completes_merge 0.388、prefer_item/merges_low 0.333、
atk 0.244、maxhp 0.292、block 0.212、cost 0.287、rarity 0.329。

**配对 bootstrap Δ**：linear vs bond_active +0.139 [+0.040,+0.232]；**lin5 −0.043 [−0.144,+0.061]**（仍低于基线）；
mlp +0.168 [+0.080,+0.252]；obs +0.139 [+0.043,+0.234]。vs owned_id：linear +0.171、lin5 −0.011、mlp +0.200、obs +0.171。
vs block：linear +0.462、lin5 +0.279、mlp +0.490、obs +0.462。

### V2.4 和 v1（5 局）比：涨还是跌

| 任务 | 指标 | linear | lin5 | mlp | obs | 最强基线 |
| --- | --- | --- | --- | --- | --- | --- |
| buy | v1（n=235） | 0.702 | 0.613 | 0.689 | 0.698 | owned_id 0.438 |
| buy | **v2（n=288）** | **0.726** | **0.639** | **0.747** | **0.757** | owned_id 0.440 |
| buy | Δ | +0.024 | +0.026 | +0.057 | +0.059 | +0.002 |
| reward | v1（n=85） | 0.671 | 0.471 | 0.682 | 0.635 | bond_active 0.504 |
| reward | **v2（n=104）** | **0.673** | **0.490** | **0.702** | **0.673** | bond_active 0.534 |
| reward | Δ | +0.002 | +0.020 | +0.020 | +0.038 | **+0.030** |

- **buy：涨**。四个模型都涨（+0.02 ~ +0.06），基线 owned_id 几乎没动（0.438 → 0.440），所以相对优势也扩大
  （对 owned_id 的 Δ：linear +0.264 → +0.285、lin5 +0.174 → +0.198、mlp +0.251 → +0.306、obs +0.260 → +0.317）。
  涨的来源主要是新的 1036 这一折特别好（linear 0.792 / mlp 0.855 / obs 0.830 / lin5 0.755），
  同时其他旧折也普遍略高（linear 在 1011 从 0.647→0.686、mlp 在 1025 从 0.636→0.705）。
- **reward：几乎持平、略涨**。三个学习模型 +0.002~+0.038，**但最强单规则 bond_active 也涨了 +0.030**
  （0.504 → 0.534），所以「相对最佳基线的优势」没扩大反而略缩：linear +0.167→+0.139、mlp +0.178→+0.168、
  obs +0.131→+0.139、lin5 −0.033→−0.043。**reward 的结论不变：模型高于最好单规则但 lin5 规则仍不如基线。**
- 其它基线变动（v1 → v2）：reward majority_slot 0.435→0.413、bond_gap 0.465→0.409、majority 因 1036 的 idx 分布改变；
  buy majority_slot 0.268→0.285、prefer_item 0.371→0.386（1036 买道具率 45.3%，最高）。
  这些是加一局后「真人习惯的统计」在动，不是模型在动。
- 注意：6 折和 5 折的 OOF 不是同一批决策上的配对比，只是各自的无偏估计；0.02 级差异不要当显著。

### V2.5 新局 1036 的结构（顺带）

`out/unit-score-v0/structure-1036.txt`：

| 指标 | 1036 | 之前 5 局合计/范围 |
| --- | --- | --- |
| accepted intent | 376 | 270-393 |
| 类型占比 | move 34.0%、buy 14.1%、unitStats 13.3%、refresh 11.2%、equip 10.4%、sell 5.1%、reward 5.1% | move 31.3%、buy 14.4%、unitStats 12.3%、refresh 12.6%、equip 9.3% |
| buy | 53；K 均值 5.02；槽位 {0:6,1:4,2:9,3:11,4:4,5:19} | 44-51；K 4.85-5.16 |
| 有道具可选时选道具 | 24/53 = **45.3%** | 31.1%-44.4% |
| 选中 completes_merge / owned_base≥1 | 17% / 32% | 17%-18% / 34%-40% |
| reward idx 分布 | {0:8, 1:5, 2:6} → **最常选 idx0（42%）** | 总计 {0:28, 1:20, 2:37}（idx2 43.5%）→ 多数槽位基线降到 0.413 |
| freeze / levelUp | 3 / 3（0.8% / 0.8%） | 4-9 / 3-5 |

→ 1036 的 buy **没有特殊结构**（买得多一点 53 次、道具率略高、更爱点最右/槽 5），是新局里最容易学的一折；
它在 reward 上的选择与之前相反（偏 idx0），这也解释了 reward 基线 bond_active 的波动。

### V2.6 泄漏对照（6 局重跑）

`leak_control.py`（mlp 200 epoch，seed 0，同样 6 折）：真标签 buy 0.747 / reward 0.702；
打乱训练折标签 0.264 / 0.288；全打乱 0.243 / 0.337（均匀机会 0.211 / 0.333）。打乱后回到机会水平 → 信号真实、无切分泄漏。
（`leak-control-5seeds.log` 是 v1 的旧记录；`sensitivity-v0.txt`/`ablation-v0.txt` 仍是 v0 的，v1/v2 没有重跑。）

### V2.7 权重导出：`out/unit-score-v0/model-export.json`（567 KiB）

`export_model.py` 训练（**全部 6 局**，不做留一 —— 给接进 bot 的部署权重，无偏性能看 §V2.2/§V2.3 的 LOTO）并导出：

- **候选抽取口径**：buy = `state.shop.slots` 中非空且未售出的下标（等价纯 obs 规则：`kind=='shopSlot'` 且 `nums[7]>0.5`，按 `aux[0]` 升序）；
  reward = obs 中 `kind=='offer'` 的**前 3 个实体**（顺序即槽位序）。真人标签买为 `args.slot`、奖为 `args.idx`。
- **特征定义**：每个任务 76 个候选特征的名字 + 逐条定义（顺序 = 向量顺序）：
  14 个 obs 统一数值槽/类型标志、`completes_merge`、`slot_pos`、7 个任务专属槽（buy：`frozen/affordable/shop_level/shop_chess_slots/shop_item_slots/base_price/slot_price`；
  reward：`source_merge/offer_tier/due_in/picks/queued/is_choice/slot_index`）、`dt_known/rarity/dt_price/dt_sellprice/n_bonds`、
  8 个 `st_*`（`log1p(dt.stats.*)/log1p(2500)`）、26 个 `bond_*` one-hot、8 个 `prof_*` one-hot、
  10 个候选×上下文交互（`carried_active/carried_members/gap_min/carried_tier/owned_base/owned_id/owned_golden/funds_after/requires_bond_ok/give_bond_ok`）。
  数据表 = `data/versions/act3autochess-v3_1_1`（chess.json / items.json / bonds.json）。
- **上下文** 54 维 = `globals[0..47]`（列出每个下标的 obs.mjs 名称）+ 6 个派生（`n_active_bonds, n_owned_units, n_owned_bases, n_cands, funds_over_10, n_obs_entities_over_64`）。
- **归一化**：`(x − mean)/std`，mean/std 是 6 局全部数据上的训练统计（候选特征在 mask 内统计）；`standardization.feat_mean/feat_std/ctx_mean/ctx_std` 原样给出。
- **前向**：linear `score_k = b + Σ w_j zf_k[j]`（76 维候选特征，**不用上下文**）；mlp `x_k = concat(zf_k, zc)` 130 维 →
  `h0 = GELU_exact(W0 x + b0)`（64）→ `h1 = GELU_exact(W1 h0 + b1)`（64）→ `score_k = W2 h1 + b2`（1）；`argmax_k score_k`（softmax 可给概率）；
  GELU = `0.5x(1+erf(x/√2))`，推理关闭 dropout。
- **权重**：`tasks.buy/reward.models.linear.{w,b}`（76+1）、`models.mlp.layers[0..2].{W,b}`（[64,130]、[64,64]、[1,64]）。
- **自检**（`export_check`）：用 numpy 按 JSON 重放前向，与 torch 模型逐决策 `argmax` **全部一致**；
  最大分差 buy linear 3.6e-2（分数范围 −35.8..−1.0）、mlp 1.6e-2，reward 1.2e-5 / 4.6e-6（float32 vs float64 舍入）。
- **全数据训练精度（不是泛化估计）**：buy linear 0.802 / mlp 1.000；reward linear 0.990 / mlp 1.000。**LOTO 才是部署性能的预期**（§V2.2/§V2.3）。

### V2.8 v2 结论

- **buy**：6 局、288 条，`obs` 0.757 / `mlp` 0.747 / `linear` 0.726 / `lin5` 0.639，全部显著高于最强单规则 owned_id 0.440
  （Δ +0.20~+0.32，CI 不含 0）；6 折最低 0.673（obs@1011）、最高 0.859（obs@1035）。相对 v1 全线小幅上涨，数据在帮忙。
- **reward**：6 局、104 条，`mlp` 0.702 / `linear`= `obs` 0.673 / `lin5` 0.490，最强单规则 `bond_active` 0.534。
  模型对基线仅领先 +0.14~+0.17（CI 下限刚过 0），**lin5 仍低于基线**；相对 v1 基本持平，优势没有扩大。
  104 条、每折 15-20 条，CI ±0.09 左右，结论仍然脆弱。
- **没有稳定胜出的模型**：buy 里 obs/mlp 略高但 CI 与 linear 重叠；reward 里 mlp 略高。obs 小 Transformer 这次在 buy 上
  略好于 linear（0.757 vs 0.726），但差距在一次折间波动之内（1035 折 obs 0.859 高于 mlp 0.770，1011 折又 0.673 低于 mlp 0.699）。
- **下一步**：继续攒局（reward 尤其缺；要 ~200 条才能把 CI 收到 ±0.06）；reward 的强信号是 bond_active/owned_id，
  围绕「携带盟约的激活/阈值缺口 + 已有份数」补特征；导出已就绪（`model-export.json`），可以接到 bot 做在线推理验证，
  但记住导出的权重是 6 局全量训练的，不是无偏模型。价值侧（任务 4）仍未做。

---

## V1. 增量重跑（5 局 + 正确数据表）

> （以下 V1 为上一版记录，数字是 5 局时的。）

### V1.1 改了什么

| 项 | v0（4 局） | v1（5 局） |
| --- | --- | --- |
| 录制局 | 1080 / 1012 / 1035 / 1011 | + **1025**（314 条 accepted intent：buy 44、reward 16） |
| 数据表 | `data/*.json`（**错**：旧版本，266 chess / 115 items / 23 bonds） | `data/versions/act3autochess-v3_1_1/*.json`（312 chess / 116 items / **26** bonds） |
| LOTO | 4 折（3 训 1 验） | **5 折**（4 训 1 验） |
| 特征 | 候选 73 维 | 候选 **76** 维（盟约 one-hot 23 → 26；缺数据表的候选不再全 0） |
| 模型 | linear / mlp / obs | + **lin5**（5 特征可解释线性规则，进主表、同折同预算） |

**数据表版本是怎么确认的**：5 局 `attempt-*.manifest.json` 的 `version` 全部是 `act3autochess@V3_1_1`；
`unit_score_v0.py` 现在读 manifest 并断言与数据表版本一致，不一致直接抛错。顶层 `data/chess.json` 是旧版
（例：`chess_char_5_09_a` 的 atk 旧 306 → v3_1_1 640；maxHp 1221 → 1754），旧表里没有的 27 个候选 id 在
v3_1_1 里 **27/27 全部存在**。修复后候选查数据表：buy **0/1186** 缺失（原 124/959 = 12.9%），
reward **0/255** 缺失（原 22/207 = 10.6%）。

### V1.2 新样本量

| seed | buy | reward | 入选 intent |
| --- | --- | --- | --- |
| 1080 | 47 | 16 | 270 |
| 1012 | 48 | 18 | 323 |
| 1035 | 45 | 15 | 331 |
| 1011 | 51 | 20 | 393 |
| **1025（新）** | **44** | **16** | **314** |
| **合计** | **235**（原 191） | **85**（原 69） | 1631（原 1317） |

K 分布：buy {2:4, 3:20, 4:40, 5:68, 6:103}；reward 85 条全 K=3。
训练/验证口径不变：200 epoch（预先固定，没在验证集上调）、mlp/obs 3 个初始化种子、linear/lin5 1 个种子
（300 epoch 线性）；按 seed 留一，候选特征/上下文按训练折标准化；OOF = 5 折 seed-0 预测拼接。

### V1.3 结果 — 购买选择（buy，n=235，5 折 LOTO）

| 模型 | OOF top-1 | 95% Wilson CI | 1080 (47) | 1012 (48) | 1035 (45) | 1011 (51) | 1025 (44) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `linear` | **0.702** | [0.641, 0.757] | 0.723 | 0.688 | 0.778 | 0.647 | 0.682 |
| `lin5` | 0.613 | [0.549, 0.673] | 0.638 | 0.583 | 0.622 | 0.588 | 0.636 |
| `mlp` | 0.689 | [0.628, 0.745] | 0.723±0.021 | 0.715±0.024 | 0.733±0.044 | 0.634±0.023 | 0.636±0.000 |
| `obs` | 0.698 | [0.636, 0.753] | 0.709±0.012 | 0.681±0.067 | 0.793±0.090 | 0.621±0.088 | 0.773±0.000 |

（linear/lin5 单种子；mlp/obs 是 3 个初始化种子的 mean±std，括号内为验证折 n_val。）

**基线（5 局，正确数据表；期望准确率）**：

| 基线 | acc | 基线 | acc | 基线 | acc |
| --- | --- | --- | --- | --- | --- |
| uniform | 0.210 | **owned_id（最佳）** | **0.438** | owned_base | 0.419 |
| majority_slot | 0.268 | prefer_item | 0.371 | merges_low | 0.371 |
| cheapest | 0.296 | most_expensive | 0.204 | highest_tier | 0.243 |
| completes_merge | 0.337 | bond_active | 0.335 | bond_gap / gap_small | 0.225 |
| atk | 0.185 | maxhp | 0.132 | block | 0.159 |
| cost | 0.217 | rarity | 0.213 | | |

**与基线（owned_id 0.438）的配对 bootstrap 差**：linear +0.264 [+0.198, +0.331]；
lin5 +0.174 [+0.122, +0.232]；mlp +0.251 [+0.185, +0.317]；obs +0.260 [+0.189, +0.330]。
lin5 相对 bond_active +0.278 [+0.205, +0.355]、相对 block +0.454 [+0.372, +0.532]。
（train fit：linear 0.78-0.82、lin5 0.61、mlp/obs 1.000。）

### V1.4 结果 — 奖励选择（reward，n=85，5 折 LOTO）

| 模型 | OOF top-1 | 95% Wilson CI | 1080 (16) | 1012 (18) | 1035 (15) | 1011 (20) | 1025 (16) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `linear` | 0.671 | [0.565, 0.761] | 0.688 | 0.722 | 0.800 | 0.500 | 0.688 |
| `lin5` | 0.471 | [0.368, 0.576] | 0.438 | 0.444 | 0.467 | 0.550 | 0.438 |
| `mlp` | **0.682** | [0.577, 0.772] | 0.708±0.036 | 0.648±0.085 | 0.667±0.000 | 0.600±0.050 | 0.667±0.036 |
| `obs` | 0.635 | [0.529, 0.730] | 0.688±0.062 | 0.630±0.064 | 0.711±0.038 | 0.567±0.029 | 0.625±0.062 |

**基线（5 局，正确数据表）**：

| 基线 | acc | 基线 | acc | 基线 | acc |
| --- | --- | --- | --- | --- | --- |
| uniform | 0.333 | **bond_active（最佳）** | **0.504** | owned_id | 0.502 |
| owned_base | 0.500 | bond_gap / gap_small | 0.465 | majority_slot | 0.435 |
| completes_merge | 0.384 | highest_tier | 0.341 | rarity | 0.337 |
| cheapest / most_expensive / prefer_item / merges_low | 0.333 | cost | 0.316 | maxhp | 0.298 |
| atk | 0.251 | **block** | **0.227** | | |

**与最佳基线 bond_active 0.504 的配对 bootstrap 差**：linear +0.167 [+0.059, +0.276]；
lin5 **−0.033 [−0.147, +0.082]**（不如基线）；mlp +0.178 [+0.073, +0.280]；obs +0.131 [+0.024, +0.235]。
与 owned_id（0.502）：linear +0.169 [+0.071, +0.273]、mlp +0.180 [+0.076, +0.284]、
obs +0.133 [+0.035, +0.235]、lin5 −0.031 [−0.110, +0.053]。
与 block（0.227）：linear +0.443、mlp +0.455、obs +0.408、lin5 +0.243。

### V1.5 和上一次（4 局）比：涨还是跌

同一份脚本、同样 200 epoch，三种设置：

| 设置 | buy linear | buy lin5 | buy mlp | buy obs | reward linear | reward lin5 | reward mlp | reward obs | 最佳基线 buy / reward |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| **v0**：4 局 · 旧表 | 0.602 | 0.607* | 0.681 | 0.675 | 0.725 | 0.623* | 0.696 | 0.681 | owned_id 0.435 / block 0.531 |
| 4 局 · v3_1_1 表 | 0.670 | 0.607 | 0.660 | 0.675 | 0.623 | 0.478 | 0.536 | 0.681 | owned_id 0.435 / bond_active 0.524 |
| **v1**：5 局 · v3_1_1 表 | **0.702** | 0.613 | 0.689 | 0.698 | 0.671 | 0.471 | 0.682 | 0.635 | owned_id 0.438 / bond_active 0.504 |

（v0 的 lin5 是当时事后手算的单种子数字，*；其余为对应 OOF。v1 的 lin5 为同折同预算的正式结果。
完整对照表在 `out/unit-score-v0/v1-summary.txt`，4 局新表结果在 `results-4seeds.json`。）

- **buy 涨**：v0 → v1，linear 0.602 → 0.702（+0.100）、mlp 0.681 → 0.689（+0.008）、obs 0.675 → 0.698（+0.023）、
  lin5 0.607 → 0.613（+0.006）；最佳基线 owned_id 0.435 → 0.438（没动）。
- **reward 跌**：v0 → v1，linear 0.725 → 0.671（−0.054）、mlp 0.696 → 0.682（−0.014）、obs 0.681 → 0.635（−0.046）、
  lin5 0.623 → 0.471（−0.152）。
- **拆开看是两件事**（v0 → 4 局新表 → 5 局新表）：
  - **换数据表**（4 局旧表 → 4 局 v3_1_1）：buy linear +0.068、mlp −0.021、obs 0.000；
    reward linear **−0.102**、mlp **−0.160**、obs 0.000、lin5 −0.145。
    即 v0 的 reward 高分有相当一部分建立在旧数据表的属性值上（旧表给 reward 的单属性基线
    block 0.531/atk 0.382/maxhp 0.411 显得很强；正确表下 block 0.213、atk 0.251、maxhp 0.280 全部低于或接近均匀 0.333）。
  - **加 1025**（4 局新表 → 5 局新表）：buy linear +0.032、mlp +0.029、obs +0.023、lin5 +0.006；
    reward linear +0.048、mlp **+0.146**、obs −0.046、lin5 −0.007。
  - 结论：**加一局本身没让 reward 变差（linear/mlp 还涨了），跌主要是把数据表换对之后 v0 的虚高没了**。
    但 reward 每折只有 15-20 条，±0.10 的折间摆动很常见；0.05 量级的差异不应过度解读。
- **基线也换了天**：reward 最佳单规则由旧表的 `block 0.531` 变成 `bond_active 0.504`
  （旧表下 bond_active 0.415；26 盟约 + 27 个缺失 id 修复后它涨到 0.504）。buy 的 `bond_active` 也从 0.236 → 0.335。
  所以 v0 说「reward 的最佳基线是阻挡数」**是错的**，v1 更正为「与已激活盟约挂钩」。
  `lin5`（含 `st_blockCnt`）在 reward 上因此从 0.623 掉到 0.471，**低于 bond_active/owned_id（≈0.50）**——
  这条 v0 里看起来最稳的可解释规则在新数据上不成立，不要再引用它当强基线。

**泄漏对照（5 局 · v3_1_1，mlp 200 epoch，seed 0，`leak_control.py` → `leak-control.log`）**：
真标签 buy 0.689 / reward 0.682；打乱训练折标签后 buy 0.213 / reward 0.376；全部打乱 buy 0.289 / reward 0.388
（均匀机会 0.210 / 0.333）。打乱后基本回到机会水平（略高来自标签边缘分布的先验：位置/下标本身有偏），
真标签与打乱的差（buy ≈0.48、reward ≈0.31）就是学到的「特征→选择」配对信号，不是 seed 切分失误。
（`sensitivity*.txt` / `ablation*.txt` 还是 v0（4 局旧表）的旧文件，文件名带 `-v0`；v1 没有重跑这两项。）

### V1.6 1025 的 buys 有没有特别之处

**没有显著异常，落在原四局的范围内**（数据在 `out/unit-score-v0/structure-1025.txt`）：

| 指标 | 1025 | 原四局范围 / 合计 |
| --- | --- | --- |
| 保留 intent | 314 | 270 / 323 / 331 / 393 |
| 类型占比 | move 31.5%、buy 14.0%、refresh 13.4%、unitStats 11.1%、equip 9.6% | move 31.2%、buy 14.5%、refresh 12.4%、unitStats 12.6%、equip 9.3% |
| buy 次数 / 可用候选 K 均值 | 44 / 5.16 | 47/48/45/51；K 均值 4.85-5.12 |
| 选中槽位分布 | {0:4, 1:7, 2:10, 3:5, 4:6, 5:12} | 其他局也是右端多 |
| 有道具可选时选道具 | 16/44 = 36.4% | 其他局 31.1%-44.4% |
| 选中的候选带 completes_merge | 8/44 = 18.2% | 其他局 16.7%-18.2% |
| 选中的候选已有同 base | 17/44 = 38.6% | 其他局 34.0%-40.0% |

倒是 **reward 的选择模式跟其他四局不一样**：1025 选 idx 的分布是 {0:3, 1:7, 2:6}，
最常选的是 **idx 1（7/16 = 44%）**；原四局合计 idx1 只有 13/69 = 19%（其余三局都是 idx2 最多）。
所以「多数槽位下标」基线从 0.449 降到 0.435，这一局也会拉低依赖 idx 先验的数。
此外 1025 的 `g.levelUp` 5 次（原四局 3/4/3/5，并列最多）、`g.freeze` 8 次（原四局 9/7/5/4）——绝对值很小。
`g.move` 99 次反而比 1011 的 144 少，整体没有「某类动作暴涨」的情况。

### V1.7 v1 结论（读这一节即可）

- **样本量**：buy 235（5 折，每折验 44-51）、reward 85（每折验 15-20）。accepted intent 1631。
- **buy**：still 能学，且比 v0 更稳。最好的是 `linear` 0.702 [0.641, 0.757]，mlp 0.689、obs 0.698 在同一水平；
  相对最佳单规则 owned_id（0.438）领先 **+0.25~+0.26（CI 都不含 0）**；linear/mlp/obs 的每折 seed-0 准确率
  全部 ≥0.62（最低 0.621），没有某一折塌掉；lin5 0.613 也仍高于 owned_id +0.174。
- **reward**：mlp 0.682 [0.577, 0.772]、linear 0.671、obs 0.635，相对最佳单规则 **bond_active 0.504** 领先
  +0.13~+0.18（CI 都不含 0）；但 **lin5 0.471 低于基线**，说明 reward 的可学信号更依赖数据表/盟约的组合
  而不是简单 5 特征；每折样本太少（15-20），CI ±0.10。
- **没有哪个模型稳定最好**：buy linear ≈ obs ≈ mlp；reward mlp ≈ linear > obs；三类模型差距都在噪声里。
  `obs` 小 Transformer（21.6 万参数）仍然没有超过 74 参数的 linear 或 12k 的 mlp，与 v0/bc_v0 一致。
- **v0 → v1 的涨跌**：buy 涨、reward 跌；拆解后主要是数据表版本修正（reward 的旧表基线/特征虚高被去掉），
  加第 5 局本身对 linear/mlp 是正贡献、对 obs 是 −0.046。**不要把 ±0.05 的变动当趋势**——
  reward 的折间波动就有 ±0.10。
- **修正记录**：v0 的 `block` reward 基线（0.531）与 `lin5` reward 规则（0.623）都是用错数据表 + 4 局的结果，
  v1 用正确表后分别变成 0.227 与 0.471，均已失效。`data/*.json` 顶层旧表不要再用于这两个任务的评估。
- **下一步**：① 继续攒局（reward 尤其缺：要 200 条左右才能把 CI 收到 ±0.06）；② 数据表版本以后必须从
  manifest 校验（脚本里已经做），特征/基线都要用 v3_1_1；③ reward 的最强信号是 bond_active/owned_id，
  值得据此补特征（例如携带盟约的阈值缺口、已有份数的合成进度）；④ 小特征集的 lin5 在新数据上不稳定，
  不要再拿它当「可解释强基线」；⑤ 价值侧（任务 4）仍未做，理由同 §6。

---

**以下是 v0（4 局、旧数据表）的原始记录，保留作对比；数字已过时，以 §V1 为准。**

---

**一句话（v0，已过时）**：在 4 局（buy 191 条、reward 69 条）上，用 obs 派生的候选特征 + 小模型对「商店槽位 / 奖励候选」打分，
按 seed 留一能做到 **buy 0.68、reward 0.70-0.73 top-1**，明显高于最好的单条启发式基线
（buy 0.435 = 已有同名 copy；reward 0.531 = 按阻挡数最高）。这是**能学出东西**的：它学到的是「
优先凑已有份数/能合成、买得起的、偏爱某类职业/盟约的干员」这类复合偏好；单条规则最多到 0.44-0.53。
但样本只有 4 局、全胜、同一玩家同一路线，置信区间宽（±0.06-0.11）、折间波动大（buy 0.60-0.76），
**不要**把它当成「已经会打分」。

原始结果：`tools/ai/rl/out/unit-score-v0/`（`results.json`、`run-full.log` 等）。

---

## 1. 数据与决策抽取

| seed | 文件 | accepted intent | 本任务用到的 |
| --- | --- | --- | --- |
| 1080 | `attempt-001.jsonl` | 270 | buy 47、reward 16 |
| 1012 | `attempt-001.jsonl` | 323 | buy 48、reward 18 |
| 1035 | `attempt-002.jsonl` | 331 | buy 45、reward 15 |
| 1011 | `attempt-001.jsonl` | 393（新局） | buy 51、reward 20 |
| **合计** | | 1317 | **buy 191、reward 69** |

- 过滤：`kind=='intent' && accepted && !discarded`（与 bc_v0 一致）。1022 未使用。
- **购买（`g.buy`）**：候选 = 该 intent 的 `state.shop.slots` 里非空且 `sold==false` 的槽位，按槽位下标排序；
  标签 = `args.slot` 对应的那个候选。核对过：191/191 的 `args.slot` 都指向可用候选；每个候选与
  obs 里的 `shopSlot` 实体按 `aux[0]==slot 下标` 且 `id` 相同一一对上（obs 也包含已售出的槽，
  `nums[SHOP.sold]` 标出，被排除）。`state.shop.slots` 里会出现 `None`（空槽，8 条 intent），跳过。
- **奖励（`g.reward`）**：候选 = obs 的**前 3 个 `offer` 实体**（已核对：69/69 的 id 与顺序和
  `state.shop.rewardOffer.slots` 完全一致；obs 有时有 6 个 offer 实体 = 两组，后一组是别的待选奖励）。
  标签 = `args.idx`。69/69 的 idx ∈ {0,1,2}。
- 候选数 K：buy {2:3, 3:17, 4:34, 5:56, 6:81}；reward 恒为 3。
- 真人选择分布：buy 选中的槽位下标 {0:34, 1:24, 2:22, 3:37, 4:23, 5:51}；
  reward 选中的 idx {0:25, 1:13, 2:31}。

### 特征（每条候选 73 维 + 上下文 54 维）

- **候选来自 obs 实体**（`shopSlot` / `offer` 的 nums）：统一的 `tier/golden/price/sellPrice/copies/merges/count/live`；
  `completesMerge`；候选在列表里的相对位置 `slot_pos`；买：`frozen/affordable/shopLevel/chessSlots/itemSlots/basePrice/slot_price`；
  奖励：`sourceMerge/offerTier/dueIn/picks/queued/isChoice/slotIndex`。
- **数据表属性**（`data/chess.json` / `items.json`）：`rarity, price, sellPrice, n_bonds`，
  8 个数值属性 `maxHp, atk, def, res, blockCnt, bat, aspd, cost`（log1p 后按 log1p(2500) 归一），
  23 个盟约 one-hot（`bonds`；道具用 `giveBondId`），8 个职业 one-hot。
  **数据表缺口**：buy 候选 124/959（12.9%，25 个不同 id）、reward 22/207（10.6%，6 个 id）在
  `data/chess.json` / `items.json` 里**查不到**（例如 `chess_char_2_20_a`、`chess_item_1_07_e_a`），
  这些候选的盟约/属性特征全 0，只多加了一个 `dt_known` 标志。见 §6。
- **候选 × 上下文的交互**（从该 intent 的 obs 现场算）：`carried_active`（候选携带的盟约里当前已激活的个数）、
  `carried_members`（这些盟约的成员数之和）、`gap_min`（离下一档阈值最近的差距）、`carried_tier`、
  `copies_owned_same_base` / `copies_owned_same_id`（手牌+棋盘+暂存里同 baseId / 同 id 的份数）、
  `owned_golden`、`funds_after`（当前资金减该候选价格）、`requires_bond_ok` / `give_bond_ok`（道具）。
  盟约 active 用 obs 的 `bond` 实体 `nums[7]`（live）；会员数 = `nums[8]*12`，离下一档 = `nums[19]*12`。
- **上下文向量**（54 维）：obs 的 `globals` 48 维原样 + 6 个派生量（已激活盟约数、已拥有单位数、
  不同 baseId 数、候选数、资金/10、obs 实体数/64）。

## 2. 模型与训练口径

| 名称 | 结构 | 输入 | 参数量 |
| --- | --- | --- | --- |
| `linear` | 候选特征 → 线性标量（logistic ranker） | 73 维候选特征 | 74 |
| `mlp` | `[f_k ‖ ctx]` → 64 → 64 → 1（GELU, dropout 0.2） | 73 + 54 维 | 12,417 |
| `obs` | `bc_v0.ObsEncoder`（d=64, 1 层, 4 头）对整条 obs 实体序列出 CLS 向量 z，再 `[f_k ‖ z]` → 64 → 64 → 1 | 73 维候选 + 学出来的 obs 表示 | 216,065 |

- 每条决策：对 K 个候选打分，`softmax`，CE 对真人选择。候选特征与上下文都按**训练折**的 mean/std 标准化。
- 预先固定的超参（没有在验证集上调）：`mlp/obs` — AdamW lr 3e-3、wd 0.05、batch 16、dropout 0.2、
  **200 epoch**、3 个初始化种子；`linear` — AdamW lr 3e-2、wd 0.02、batch 64、300 epoch、1 个种子。
- 设备：RTX 4090（torch 2.11.0+cu128）。整轮 4 折 × 3 模型（mlp/obs 各 3 种子）耗时 215 s。
- 评估：**按 seed 留一（LOTO）4 折**，3 局训、第 4 局验；OOF = 4 折 seed-0 模型的预测拼起来
  （buy n=191、reward n=69）；mlp/obs 的每折再报 3 个种子 mean±std。CI 用 Wilson 95%；
  与基线的差异用**逐决策配对 bootstrap**（3000 次重采样）。

## 3. 基线（确定性规则；并列时按均匀随机打破 → 期望准确率）

- `uniform`：候选上均匀（= 平均 1/K）。
- `majority_slot`：训练折里真人最常点的**绝对槽位下标**（buy 是 5；reward 是 2）。
- `cheapest` / `most_expensive`：价格最低 / 最高（reward 的候选 price 都是 0 → 退化为 uniform）。
- `highest_tier`：obs `tier` 最高。
- `bond_active`：候选携带的、当前已激活的盟约数最多。
- `bond_gap` / `gap_small`：更接近下一档盟约阈值（gap 越小越好）。
- `owned_base` / `owned_id`：手牌+棋盘+暂存里同 baseId / 同 chessId 的份数最多（"优先已有 1 张的"）。
- `completes_merge`：能凑出合成（obs `completesMerge`）。
- `prefer_item`：商店里优先买道具。`merges_low`：`upgradeNum` 越小越优先。
- `atk` / `maxhp` / `block` / `cost` / `rarity`：数据表的攻击 / 生命 / 阻挡数 / 部署费用 / 稀有度最高。

## 4. 结果

### 4.1 购买选择（buy，n=191）

**模型（200 epoch，按 seed 留一 OOF）：**

| 模型 | OOF top-1 acc | 95% Wilson CI | 每折（seed-0）acc | 每折 3 种子 mean±std（1080/1012/1035/1011） | train fit |
| --- | --- | --- | --- | --- | --- |
| `linear` | 0.602 | [0.531, 0.669] | 0.681 / 0.625 / 0.644 / 0.471 | 单种子 | 0.752 |
| `mlp` | **0.681** | [0.612, 0.743] | 0.738 / 0.757 / 0.659 / 0.601 | 0.738±0.025 / 0.757±0.043 / 0.659±0.046 / 0.601±0.011 | 1.000 |
| `obs` | 0.675 | [0.606, 0.738] | 0.674 / 0.715 / 0.652 / 0.667 | 0.674±0.054 / 0.715±0.052 / 0.652±0.013 / 0.667±0.020 | 1.000 |

**基线（同一批 191 条决策，期望准确率）：**

| 基线 | acc | 基线 | acc |
| --- | --- | --- | --- |
| uniform | 0.211 | highest_tier | 0.248 |
| majority_slot | 0.267 | bond_active | 0.236 |
| cheapest | 0.304 | bond_gap / gap_small | 0.201 |
| most_expensive | 0.204 | owned_base | 0.412 |
| **owned_id**（最佳） | **0.435** | completes_merge | 0.332 |
| prefer_item | 0.373 | merges_low | 0.373 |
| atk | 0.228 | maxhp | 0.225 |
| block | 0.202 | cost | 0.235 |
| rarity | 0.257 | | |

**与最佳基线 `owned_id`（0.435）的配对 bootstrap 差（95% CI）：**

| 模型 | Δ | 95% CI |
| --- | --- | --- |
| linear | +0.167 | [+0.093, +0.237] |
| mlp | **+0.245** | [+0.163, +0.319] |
| obs | +0.240 | [+0.160, +0.314] |

### 4.2 奖励选择（reward，n=69）

**模型：**

| 模型 | OOF top-1 acc | 95% Wilson CI | 每折（seed-0）acc | 每折 3 种子 mean±std（1080/1012/1035/1011） | train fit |
| --- | --- | --- | --- | --- | --- |
| `linear` | **0.725** | [0.610, 0.816] | 0.812 / 0.611 / 0.800 / 0.700 | 单种子 | 1.000 |
| `mlp` | 0.696 | [0.579, 0.792] | 0.771 / 0.611 / 0.733 / 0.667 | 0.771±0.036 / 0.611±0.056 / 0.733±0.067 / 0.667±0.058 | 1.000 |
| `obs` | 0.681 | [0.564, 0.779] | 0.812 / 0.537 / 0.733 / 0.650 | 0.812±0.000 / 0.537±0.085 / 0.733±0.000 / 0.650±0.000 | 1.000 |

**基线：**

| 基线 | acc | 基线 | acc |
| --- | --- | --- | --- |
| uniform | 0.333 | cheap/expensive | 0.333 |
| majority_slot | 0.449 | highest_tier | 0.343 |
| bond_active | 0.415 | bond_gap / gap_small | 0.362 |
| owned_base | 0.495 | **owned_id** | 0.498 |
| completes_merge | 0.391 | prefer_item / merges_low | 0.333 |
| atk | 0.382 | maxhp | 0.411 |
| **block**（最佳） | **0.531** | cost | 0.476 |
| rarity | 0.406 | | |

**与最佳基线 `block`（0.531）的配对 bootstrap 差：**

| 模型 | Δ | 95% CI |
| --- | --- | --- |
| linear | +0.193 | [+0.072, +0.316] |
| mlp | +0.164 | [+0.039, +0.285] |
| obs | +0.150 | [+0.036, +0.263] |

### 4.3 泄漏对照（标签打乱）与训练预算敏感性

**打乱标签对照**（mlp，200 epoch，seed 0，同样的 4 折）：

| 任务 | 真标签 | 打乱训练折标签 | 全部打乱 | 均匀机会 |
| --- | --- | --- | --- | --- |
| buy | 0.681 | 0.215 | 0.204 | 0.211 |
| reward | 0.696 | 0.362 | 0.290 | 0.333 |

→ 打乱后掉回随机/多数类水平：学到的信号来自特征-标签的真实关联，不是按 seed 切分失误或
特征里的答案泄漏。**epoch=0（随机初始化未训练）**：buy 0.283 / reward 0.304，也≈随机。

**epoch 预算敏感性**（mlp，seed 0，探索性——不是选模依据）：

| epoch | 0 | 1 | 2 | 5 | 10 | 20 | 50 | 100 | 200 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| buy | 0.283 | 0.450 | 0.675 | 0.707 | 0.702 | 0.702 | 0.702 | 0.696 | 0.681 |
| reward | 0.304 | 0.652 | 0.768 | 0.739 | 0.768 | 0.739 | 0.725 | 0.696 | 0.696 |

→ 两个任务都在 **1-2 个 epoch 就达到最好**，之后震荡/回落（train fit 一过几个 epoch 就到 1.000）。
说明在 143/51 条训练决策上这个 MLP 立刻过拟合，能泛化的只是低阶组合规则。
本 lane 的主表固定用 200 epoch（预先定的），2/5/10 epoch 的数字是事后看的，不能当结论。

**消融（mlp 200 epoch，seed 0）**：去掉位置类特征后不降——

| 去掉的特征 | buy | reward |
| --- | --- | --- |
| 无 | 0.681 | 0.696 |
| `slot_pos` | 0.686 | 0.681 |
| `slot_pos` + `slot_index` | 0.686 | 0.696 |
| 再去掉 `is_item` + `slot_price` | 0.696 | 0.681 |

→ 模型**不是**靠「记住最右边那个槽」的点击习惯（单看 `slot_pos` 规则 buy 0.372、`is_item` 0.373，
和「优先道具」基本等价，因为道具槽本来就在最右边）。去掉位置特征后仍有 0.68+。

**可读的小规则**（linear，seed 0）：只用 5 个特征 `owned_id + owned_base + completes_merge + is_item + merges`
→ buy **0.607**（特征全开 0.602）；reward 只用 `owned_id + owned_base + completes_merge` → 0.522，
再加 `block`（阻挡数）+ `tier` → 0.623（全特征 0.725）。
即：**大部分可学的信号是「已有同名/同 base → 优先拿」「能合成 → 优先」「买得起」「优先道具」，加上一些
职业/盟约/属性偏好**；MLP 在全特征上比这个 5 特征规则 buy 多 0.07、reward 多 0.10。

**linear 权重 top 几（全数据拟合、标准化后；只作可解释性参考，n 太小，别逐条当结论）**：
- buy：`affordable +2.28`、`bond_sargonShip −1.76`、`bond_yanShip −1.58`、`prof_WARRIOR +1.08`、
  `bond_kjeragShip −0.83`、`prof_CASTER −0.69`、`tier +0.66`、`owned_id +0.49`、`owned_base +0.39`。
- reward：`tier +1.08`、`bond_maniShip +0.81`、`bond_lateranoShip +0.78`、`bond_sargonShip +0.75`、
  `prof_WARRIOR +0.70`、`carried_members +0.65`、`st_res −0.62`、`prof_TANK +0.56`、`owned_id +0.56`。

## 5. 结论：能给干员打分吗？

**能，但只是「v0 级别的复合偏好打分器」，离「策略价值」还很远：**

1. **有信号，且不是泄漏/位置伪影**：三个模型（含一个 74 参数的线性打分器）都超过所有 16-18 条单规则基线；
   打乱标签后掉回随机；去掉位置特征不掉。buy 相对最佳基线 +0.17~+0.25，reward +0.15~+0.19。
2. **学到的内容比较朴素**：优先已有份数/能合成（owned_id / owned_base / completes_merge）、买得起（affordable）、
   道具偏好，以及一些职业/盟约偏好。一个 5 特征的线性规则已经能拿到 buy 0.61 / reward 0.62。
   「对干员本身强度/配合的深层估值」没有证据——数据也不够（4 局全是胜局、同一玩家）。
3. **没有哪个模型稳定更好**：buy 是 mlp ≈ obs > linear；reward 是 linear ≈ mlp ≈ obs（都在 0.68-0.73，
   CI 大面积重叠）。`obs` Transformer（21.6 万参数，其中 13 万是 2048 桶的 id embedding）没有超过
   74 参数的线性打分器 —— 与 bc_v0 的结论一致：
   在百级样本上，学出来的实体表示没有收益，手工候选特征才是主力。
4. **方差**：buy 折间 0.60-0.76，reward 0.61-0.81（mlp）；reward 只有 69 条（每折验 15-20 条），
   一个样本就是 0.05-0.07 的准确率。CI 已按决策独立算（偏乐观），不宜按小数点后两位比较模型。

## 6. 限制与威胁

1. **数据量**：4 局、1 个玩家、同一条莱塔尼亚线、全胜（LP 18/16/8/13）；没有败局/逆风局（1022 未用）。
   学到的偏好可能只是这个玩家的习惯，换个玩家/路线/难度不保证。
2. **数据表缺口**：约 11-13% 的候选 id 在 `data/chess.json` / `data/items.json` 里没有条目
   （buy 25 个不同 id、reward 6 个，并集 27 个；如 `chess_char_2_20_a`/`chess_char_3_26_a`/`chess_item_1_07_e_a`）。
   它们的 `bonds`/属性全 0，`bond_active`/`bond_gap` 这类特征对它们无效（`dt_known=0`）。
   可能来自复奏 `band_bonus` 的特殊池或更新的数据版本；需要数据侧确认/补齐，否则盟约类特征被系统性削弱。
3. **每折独立评估、口径固定但预算事后看过**：200 epoch 是预先定的；§4.3 的 2/5/10 epoch 更好，
   但没有用验证集去「选」——如果真选了，就是拿 4 局验收集合拟合超参，数字会更虚。
4. **reward 的候选只有 3 个**、标签偏 idx 2（45%）；买候选 K=2..6。buy 的 `args.slot` 是原始槽位下标
   （含已售/空洞位），候选是过滤后的列表——已核对映射无误会。
5. **没有做价值侧回归**（任务 4 可选）：`battle-rebuild` 只有 1080/1012/1035 三局（缺 1011），
   `characterTotals` 是整局结束后的 per-character 聚合（dmg/kills/layerTotal），它取决于**购买之后**的
   回合、装备、盟约成长，不是购买时能从 obs 推出来的量；每局只有 ~24 个角色，LOTO 后每折训练只有 ~46 个角色。
   目标定义与样本量都不成立，v0 不做；建议先定一个「买这一张带来的可观测增量」类目标再谈回归。
6. 所有模型 train fit = 1.000（除 linear buy 0.75），验证不随 epoch 增长 —— 这是**过拟合**，不是欠拟合；
   加参数不会更好。

## 7. 下一步建议（按性价比）

1. **攒局**：4 局 → 20-30 局（换玩家/路线/难度、保留败局）。buy 每局约 48 条、reward 约 17 条；
   按现在的折间方差，要把 buy 的 CI 从 ±0.065 收到 ±0.03 需要 ~4 倍决策数（~16 局），reward 需要更多。
2. **不要急着换模型**：候选特征 + linear/小 MLP 已是当前数据下的合理容量；obs 实体 Transformer 不占优。
   若加数据后仍要上 obs，可试试只用 CLS（globals）+ 候选特征，或用 bc_v0 的 `obs` 编码器接更小学习率。
3. **补数据表**：先把缺的 27 个 id 的 `bonds`/属性补进数据（或在导出时用引擎里的数据表），
   这直接决定盟约类特征/基线是否可信。
4. **扩充候选特征**：现在只有「回合内静态量」。值得加：(a) 场上同职业/同盟约的当前人数（不只是 active/tier）；
   (b) 该干员升到金卡后的属性（`goldenId` 的数据表行）；(c) 已有同 baseId 时的合成进度（`owned_id` 已有，可再加
   `merges - owned`）；(d) 商店本次刷新内之前买过的槽位（连续购买的模式）；(e) round 内已经花掉的钱（globals 有
   `roundSpent`，上下文里已有原样 48 维）。
5. **与 rule baseline 做消融对照**：把 §4.3 的 5 特征线性规则作为「可解释基线」写进评估脚本，
   新模型只有超过它才有意义。
6. **reward 的候选只有 3 个且人类偏 idx 2**：先把它当成「三选一偏好」问题；等局数多了再考虑跨 reward 的
   排序一致性（同一个干员在不同局面下的选择变化）。
7. **要验证「策略价值」得换目标**：把「预测人类点击」换成「同一局面多个候选打分后，取 argmax 的决策能赢/接近人类」，
   需要模拟器/`act.mjs` 在重放状态枚举候选并回放结果（这在训练栈 lane 里属于下一阶段）。

## 8. 复跑与产物（v2 更新）

```powershell
$py = "D:\project\html\.venvs\sp-rl\Scripts\python.exe"
cd D:\project\html\Stronghold-Protocol\tools\ai\rl\py
# v2 = 6 局（1080/1012/1035/1011/1025/1036）、数据表 data/versions/act3autochess-v3_1_1、6 折 LOTO（~1251 s，4090）
& $py unit_score_v0.py --epochs 200 --seeds 0,1,2           # → ../out/unit-score-v0/results.json
& $py unit_score_v0.py --epochs 1 --seeds 0 --out ..\out\unit-score-v0\smoke.json     # 冒烟
# 权重导出（全 6 局训练，非留一）+ 特征定义 → ../out/unit-score-v0/model-export.json
cd ..\out\unit-score-v0
$env:PYTHONPATH = "D:\project\html\Stronghold-Protocol\tools\ai\rl\py"
& $py export_model.py ; & $py leak_control.py ; & $py v2_summary.py ; & $py structure_v2.py
```

`tools/ai/rl/out/unit-score-v0/` 里的产物：
- `results.json` / `run-full.log` — **v2（6 局，v3_1_1）全量结果与日志**（每模型 OOF、每折、每基线逐决策正确向量、bootstrap CI、特征名、data_version）
- `model-export.json` / `export_model.py` / `export-model.log` — **权重导出**（linear + small MLP，特征定义/归一化/前向口径，§V2.7）
- `v2_summary.py` / `v2-summary.txt` / `v2-summary.md` — **v1（5 局）vs v2（6 局）对比**
- `structure_v2.py` / `structure-1036.txt` — 6 局逐局 intent/buy/reward 结构（§V2.5）
- `results-5seeds.json` / `run-5seeds.log` — **v1 存档**（5 局，v3_1_1）
- `results-4seeds.json` / `run-4seeds.log` — 4 局、v3_1_1 的对照；`results-4seeds-oldtables.json` / `run-4seeds-oldtables.log` — **v0 存档**（4 局旧表）
- `v1_summary.py` / `v1-summary.txt` / `v1-summary.md` — v0 → 4 局新表 → 5 局的对比
- `leak_control.py` / `leak-control.log` — 打乱标签对照（6 局已重跑）；`leak-control-5seeds.log`、`leak-control-v0.log` 为旧记录
- `sensitivity.py` / `sensitivity-v0.txt`、`ablation.py` / `ablation-v0.txt` — v0 的 epoch 敏感性与位置特征消融（v1/v2 未重跑）
- `structure_1025.py` / `structure-1025.txt` — v1 时 1025 的结构分析；`explore1.py` / `explore2.py` — 候选与 obs/state 的核对脚本

数据表版本：脚本固定读 `data/versions/act3autochess-v3_1_1`，并对每局 manifest 断言 `version == act3autochess@V3_1_1`；
顶层 `data/chess.json` 等是旧版，**不要**用于这两个任务。`--data-dir` / 环境变量 `SP_UNIT_SCORE_DATA_DIR` 可覆盖。
`--seed-subset` 可跑任意子集（v1/v0 的对照用它复现）。
