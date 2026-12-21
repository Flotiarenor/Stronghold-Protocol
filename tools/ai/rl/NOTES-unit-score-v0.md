# NOTES-unit-score-v0 — 候选打分 v0：买谁 / 领谁

**一句话**：在 4 局（buy 191 条、reward 69 条）上，用 obs 派生的候选特征 + 小模型对「商店槽位 / 奖励候选」打分，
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

## 8. 复跑与产物

```powershell
$py = "D:\project\html\.venvs\sp-rl\Scripts\python.exe"
cd D:\project\html\Stronghold-Protocol\tools\ai\rl\py
& $py unit_score_v0.py --epochs 200 --seeds 0,1,2          # → ../out/unit-score-v0/results.json（~215 s，4090）
& $py unit_score_v0.py --epochs 2 --seeds 0 --out ..\out\unit-score-v0\smoke.json   # 冒烟（~8 s）
```

`tools/ai/rl/out/unit-score-v0/` 里的产物：
- `results.json` — 全量结果（每模型 OOF、每折、每基线的逐决策正确向量、bootstrap CI、特征名）
- `run-full.log` — 完整运行日志（含逐折打印）
- `leak_control.py` / `leak-control.log` — 打乱标签对照（mlp 200 epoch）
- `sensitivity.py` / `sensitivity.txt` — epoch 预算敏感性 + linear 权重
- `ablation.py` / `ablation.txt` — 去掉位置类特征的消融
- `explore1.py` / `explore2.py` — 候选与 obs/state 的核对脚本（映射、None 槽、reward 分组）
