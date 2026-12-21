# NOTES-bot-integration — 把「给干员打分」接进 bot 的购买环节，整局 A/B

`act3autochess@V3_1_1` · `coop1:ABYSS`（`mode_multi_abyss`，1 个 bot 座位）· 两侧都强制 `band_bonus`（复奏，
6 局人类示范用的策略）· 同种子配对。所有数字来自本机实跑（`tools/ai/rl/run-unit-score-ab.mjs`），不是估计。

## 0. 结论先行

| 项 | 结果 |
|---|---|
| 可行性 | **可行，且只动了 tools 侧。** 新 strategy 在 legacy 的 `buyLoopSteps → buyOffer` 要买槽位时，用 unit-score `linear` 模型对**所有可负担的未售出槽位** re-rank，其余全部走 legacy。`server/**` 未改；`botbench --bot <id>` 用不了（`--bot` 只接受 `build` 里注册的 id），所以 A/B 用自带的 runner（同 Match 构造、同 `--version` 数据、同 seed）。 |
| 模型 | unit_score_v0 的 `linear`（76 维候选特征），导出见 `py/unit_score_export.py` → `out/unit-score-integration/model.json`。窗口内 `py-trainer` 的 `out/unit-score-v0/model-export.json` **未出现**，故自行全量重训导出。数据已从 5 局涨到 **6 局**（+ seed 1036，53 buys）：288 条 buy 决策、6 折 LOTO OOF top-1 复算 **0.7257**（笔记的 0.702 是 5 局版本）；train fit 0.8021。 |
| JS 特征一致性 | `node tools/ai/rl/unit-score-v0.mjs --selftest`：288/288 决策，76 维特征最大差 **5.2e-7**（fixture 六位小数），argmax 不一致 **0/288**，in-sample top-1 0.80208 = Python 0.80208。 |
| **整局 A/B（n=140 个 seed / 臂，seed 1001..1080 + 2001..2060）** | legacy 复奏 **9/140 胜（6.43 %）**、平均 9.87 回合、到最终攻势 32/140；`all` **2/140（1.43 %）**、8.62 回合、boss 8/140；`chess` **4/140（2.86 %）**、9.03 回合、boss 20/140；`same-kind`（仅 seed 1001..1080，n=80）**1/80（1.25 %）**、8.94 回合、boss 12/80。 |
| 显著性（同 seed 配对） | 存活回合数：`all` 28 长 / 81 短，符号检验 **p=3.8e-7**；`chess` 36/66 **p=3.9e-3**；`same-kind` 15/38 **p=2.2e-3**。到最终攻势（仅臂过、仅 legacy 过）：`all` 5/29 **p=3.9e-5**；`chess` 9/21 **p=0.043**；`same-kind` 4/14 **p=0.031**。胜率差方向一致（全为负），但 ~6 % 的基线胜率下 n=140 不足以单独显著；存活回合与到 boss 率显著为负。 |
| 决定一致性 | 模型与 legacy 每场分歧 **9.4–13.9 次**购买（`all` 59.4 %、`chess` 47.7 %、`same-kind` 44.9 % 的 buy 调用被改写）；引擎接受率 100 %（pick 无一被拒，fallback=0）。 |
| **结论** | **接进去是变差，不是变好。** 人类 6 局学到的「买谁」模仿器，接到 bot 的购买上会稳定地缩短存活、降低到 boss 率、降低胜率。它不是「买这张会赢」的价值函数；legacy 的 `buyScore` 是针对 bot 自己的打法/阵容/节奏调过的复合打分，人类的购买偏好（更爱买道具、偏爱某些盟约/职业、已有份数优先）不在 bot 的状态分布里。三条变体（全部槽位 / 只干员 / 同类）都变差，不只是「乱买道具」造成的。 |

**诊断（§8，30 seed × 4 臂，`--diag`）**：模型买的人只有 **13–14 %** 带当回合 legacy 的 focus 盟约
（legacy 自己买的人 33–42 %），**买当回合就上场 50–58 %**（对照 78–85 %），R7 起羁绊层数掉到一半上下
（38/45 vs 57；整局均值 29.5/45.2 vs 82.8），leaks/回合 1.79 → 2.90/2.45；道具反而 64 % 被装备上。
「布局加强」救不回来：`botRehearsal` 6→8 逐位不变（饱和），换 `adaptive` 的几何布局搜索后模型臂相对对照仍
−0.8~−1.0 回合、层数 29/45 vs 63、模型买的人的当回合上场率仍是 54–58 %。
→ **主因在「买」（选的人不在 legacy 的 plan/focus 里），「没上场/层数掉」是它的表现。**

**同状态布局对照（§9，8 局 × 12 回合 = 96 状态；同 seed 战斗）**：人类的最终棋盘 vs legacy 的布局器（同状态、
`arrange(final:true)`）：阵容集合只 **24/96** 相同（单位重合 74.5 %），站位同格 14 %、同向 42 %、token 23 vs 6；
同一场战斗里 **leaks 20 vs 96**（22 个状态人类更少、3 个更多、71 平）、层数增益 2562 vs 2442、伤害 76.45 M vs
73.51 M。**按阵容是否相同分解**：阵容相同的 24 个状态打平（leaks 0 vs 7、层数 151 vs 152）；不同的 72 个状态
leaks 20 vs 89。hybrid（人类阵容 + legacy 的 `planLayout`）leaks 107 更差。
→ **值得学「谁上场」的布局器，不是「摆哪/朝哪」**：差距来自阵容（legacy 换掉约 1/4 的上场单位），摆位/朝向在
同阵容下无战斗差异；附带可学的是召唤物/token 摆放（23 vs 6）。

## 1. 模型与导出

- 特征 = `tools/ai/rl/py/unit_score_v0.py: featurize()` 的 buy 版 76 维（`feature_names` 写在导出里）：
  obs 数值槽（tier/golden/price/sell_price/copies/merges/count/live/completes_merge/slot_pos + frozen/affordable/
  shop_level/chess_slots/item_slots/base_price/slot_price）+ 数据表属性（rarity/price/sellPrice/n_bonds、
  8 个数值属性 log1p、26 个盟约 one-hot、8 个职业 one-hot）+ obs 现场算的交互（carried_active/members/gap_min/
  carried_tier/owned_base/owned_id/owned_golden/funds_after/requires_bond_ok/give_bond_ok）。
- 导出（`py/unit_score_export.py`，新文件）：读 6 局录制 → `build_decisions` → `featurize` → 按训练折
  （全量）mean/std 标准化 → `LinearRanker`（300 epoch、lr 3e-2、wd 0.02、batch 64、seed 0）→ JSON：
  `feature_names, mean, std, w, b`（另给 `w_raw/b_raw`，但 JS 用标准化形式算）。
  - 6 折 LOTO OOF（导出脚本现场复算，和笔记同口径）：**0.7257**（n=288）。
  - 训练只用 235 条时的笔记数字（5 局 0.702）已过时，差值来自新增的 seed 1036。
- 部署守卫（两处，都写进了 `unit-score-v0.mjs` 并在 `--selftest` 里验证过）：
  1. `count` 特征在训练数据里**恒为 1/6**（std 1.67e-6）。它的权重 7.53 是 float32 噪声，不是信号：JS 对它 z=0
     （等于给所有候选加同一个常数；记录数据上 argmax 288/288 不变，实测 `maxScoreDiff` 恒为 7.5324 即这个常数）。
  2. |z| clamp 到 12（训练候选里最大 |z|=8.93），只在分布外生效（记录数据上 0 次触发）。

## 2. 集成点（为什么这样接，代价）

- legacy 的购买：`server/match/bot.js: buyLoopSteps()` 对每个可负担槽位算 `buyScore(m, ps, id, ctx) - price`
  取最大 `best`，`buyOffer(m, ps, best)` → `ps.buy(best)`；`ps.buy` 自己再校验 funds / 手牌 / 槽位（失败返回 `{error}`）。
  `ps.buy` 在 bot.js 只有两个调用点：`buyOffer`（主购买循环）和 `faItemHunt`（定向买伤害道具后立刻装备）。
- `tools/ai/rl/bot-unit-score.mjs: createUnitScoreBot({ id, band, rerank })`：
  `defineBotStrategy({ id, base: legacy, pickBand: () => band, prepBegin })`；`prepBegin` 先给该 `PlayerState`
  装上一次性的 `ps.buy` 钩子，再 `yield* botPrepBeginSteps(...)`（legacy 本体，含 `autoPickCommands`/`selfPlan`/
  `pagerUse` 等 preamble，一处没少）。
  - 钩子只在调用栈同时含 `buyLoopSteps` 和 `buyOffer` 时改写（`faItemHunt` 原样通过）。实测栈：
    `bot.js:2512 < tryDo < buyOffer < Object.buyLoopSteps` / `bot.js:4782 < tryDo < faItemHunt < resolveTemp`。
  - 改写规则：`scoreShop(m, ps, model)` 给**所有未售出槽位**打分（候选集与训练一致：K 含买不起的槽），
    在 `priceOf(slot) <= funds` 且符合 `rerank` 模式的候选中取 argmax；`ps.buy(pick)` 成功 → 完成；被引擎拒 →
    回到 legacy 的槽位再买一次。**没有一次被拒**（140+60 局里 fallback=0），所以模型选的槽位在引擎看来都合法。
  - 模式：`all` = 所有可负担槽位（干员 + 道具）；`chess` = 只 re-rank 干员（legacy 本来要买道具时不动）；
    `same-kind` = 只在同类里换（干员→干员、道具→道具）。`all` 是训练分布（人类的 buy 决策里 31–44 % 选道具）。
- `tools/ai/rl/run-unit-score-ab.mjs`：每臂每 seed 起一个 Match（同 botbench：`mode:'coop'`、`modeId =
  officialModeId(data.config,'coop','ABYSS')`、1 个 bot 座位、`VirtualScheduler` + `runMatch`，`--version` 数据由
  `tools/versions/runtime.mjs` 安装），记录 victory/roundsPassed/lpLeft/hidden/reachedBoss/errors/stageId/bossId/band
  + 购买统计。`--jobs` 是 worker 线程，每 worker 整局。
  - **接线校验**：legacy 臂在 seed 1001..1060 的胜局 =
    `{1002, 1011, 1030, 1035, 1047, 1060}` = 6/60，与 `NOTES-act3-baseline.md` 的独立记录**逐条相同**；
    两臂 240/240 条的 `stageId`/`bossId` 与 legacy 相同、`band` 全是 `band_bonus`、`version` 全是
    `act3autochess@V3_1_1`、errors 0、没有未完局。

## 3. A/B 数字（同 seed 配对，band_bonus）

**块 1：seed 1001..1080（n=80/臂，10 workers，408.6 s）**

| arm | n | 胜 | 胜率（95 % Wilson） | 平均回合 | 平均 LP | 到最终攻势 | errors | 平均 ms/局 |
|---|---|---|---|---|---|---|---|---|
| legacy | 80 | 7 | 8.8 % (4.3–17.0) | 9.89 | 0.93 | 22 | 0 | 14002 |
| all | 80 | 1 | 1.3 % (0.2–6.7) | 8.49 | 0.09 | 4 | 0 | 8695 |
| chess | 80 | 3 | 3.8 % (1.3–10.5) | 8.95 | 0.65 | 12 | 0 | 10417 |
| same-kind | 80 | 1 | 1.3 % (0.2–6.7) | 8.94 | 0.23 | 12 | 0 | 10124 |

| arm | 同胜 | 同负 | 仅臂胜 | 仅 legacy 胜 | 不一致 | 符号检验 p | 回合均差（配对） | 回合符号检验 | boss：仅臂/仅 legacy |
|---|---|---|---|---|---|---|---|---|---|
| all | 0 | 72 | 1 | 7 | 8 | 0.070 | −1.40 | 16/48，p=0.0001 | 2/20，p=0.0001 |
| chess | 1 | 71 | 2 | 6 | 8 | 0.289 | −0.94 | 16/38，p=0.0038 | 4/14，p=0.031 |
| same-kind | 1 | 73 | 0 | 6 | 6 | 0.031 | −0.95 | 15/38，p=0.0022 | 4/14，p=0.031 |

**块 2（复现）：seed 2001..2060（n=60/臂，legacy/all/chess，10 workers）**

| arm | n | 胜 | 胜率 | 平均回合 | 到最终攻势 | 回合符号检验 | boss 符号检验 |
|---|---|---|---|---|---|---|---|
| legacy | 60 | 2 | 3.3 % (0.9–11.4) | 9.85 | 10 | — | — |
| all | 60 | 1 | 1.7 % (0.3–8.9) | 8.80（Δ −1.05） | 4 | 12/33，p=0.0025 | 3/9，p=0.146 |
| chess | 60 | 1 | 1.7 % (0.3–8.9) | 9.13（Δ −0.72） | 8 | 20/28，p=0.312 | 5/7，p=0.77 |

方向在第二块复现（`all` 的回合数显著更差），`chess` 的点估计仍更差但 n=60 下不显著。

**合并（两块的同 seed 对照，legacy/all/chess n=140；same-kind 只有块 1 n=80）**

| arm | n | 胜 | 胜率（95 % Wilson） | 平均回合 | 回合均差 | 回合更长/更短 | 符号检验 p | 到 boss | boss：仅臂/仅 legacy | 符号检验 p |
|---|---|---|---|---|---|---|---|---|---|---|
| legacy | 140 | 9 | 6.43 % (3.4–11.8) | 9.87 | — | — | — | 32 | — | — |
| all | 140 | 2 | 1.43 % (0.4–5.1) | 8.62 | **−1.25** | 28/81 | **3.8e-7** | 8 | 5/29 | **3.9e-5** |
| chess | 140 | 4 | 2.86 % (1.1–7.1) | 9.03 | **−0.84** | 36/66 | **3.9e-3** | 20 | 9/21 | **0.043** |
| same-kind | 80 | 1 | 1.25 % (0.2–6.7) | 8.94 | **−0.95** | 15/38 | **2.2e-3** | 12 | 4/14 | **0.031** |

读法：胜率本身样本太少（legacy 在 `coop1:ABYSS` 复奏下只有 ~6–9 %），所以「胜率差」的 CI 很宽；用**配对**的
存活回合数与「到最终攻势」看，三条臂都比 legacy 差，`all` 最差（p 都在 1e-6–1e-2 量级）。
`errors` 全 0，`unfinished` 全 0，`fallback` 全 0 —— 变差不是集成出错，是选择本身变差了。

## 4. 决定一致性（模型选的和 legacy 选的不同）

| arm | buy 调用/局 | ≥2 候选可 re-rank/局 | 被改写/局 | 被改写占 buy 调用 | 平均分差（模型−legacy） | 改写后接受 / 被拒 | 模型选到的种类 |
|---|---|---|---|---|---|---|---|
| all（块 1，n=80） | 21.8 | 20.7 | 12.6 | 58.0 % | +3.45 | 1011 / 0 | 干员 599、道具 412 |
| all（块 2，n=60） | 22.7 | 21.9 | 13.9 | 61.1 % | — | 833 / 0 | 干员 503、道具 330 |
| chess（块 1） | 21.1 | 18.9 | 9.7 | 46.1 % | +3.51 | 779 / 0 | 干员 779 |
| same-kind（块 1） | 21.0 | 18.6 | 9.4 | 44.9 % | +3.72 | 755 / 0 | 干员 755 |

- 「一致率」约 42–55 %：在每局 ~21–23 次 legacy 购买里，模型有 ~9–14 次会改。80 局**全部**至少被改过一次。
- `all` 里约 41 % 的改写把购买换成了**道具**（412/1011）：人类确实常买道具（5 局笔记里 31–44 % 的 buy 选道具），
  但 legacy 几乎不买道具（只在能合成/计划需要时才买），把钱花在道具上挤掉了升级/刷新/合成。
- 但 `chess`（一次道具都不多买）和 `same-kind` 同样变差 → **不只是道具**：模型对「买哪个干员」的偏好本身和
  bot 的打法不匹配。
- 例（`all`，seed 1001 R1，钱 2）：legacy 选槽 1 `chess_char_1_10_a`（−19.1），模型选槽 3 道具
  `chess_item_1_06_e_a`（−15.6）；同局 R9（钱 10）模型把 legacy 的 `chess_char_2_03_a`（−4.3）换成
  `chess_char_2_01_a`（+4.5，差 8.8，都是干员）。完整例子在 `out/unit-score-integration/ab-80.txt`。

## 5. OOD：模型在人类状态上训练，bot 自己的状态

- 特征空间越界很轻：候选标准化后 |z| 的最大值在 bot 对局里是 **10.2**（训练候选最大 8.93）；越界决策数
  `all` 2/1742（块 1）+ 0/1364（块 2）、`chess` 12/1691 + 10/1325、`same-kind` 10/1682（块 1），
  合计 34/9411 次 buy 调用 ≈ 0.36 %。即：**数值上不是 OOD 崩了**（没有 NaN/爆炸，clamp 也几乎不触发）。
- 真正的 OOD 是**分布**：训练只有 6 局、一个玩家、一条莱塔尼亚线、全胜（LP 18/16/8/13/…），buy 决策 288 条；
  bot 的钱/商店/棋盘/策略（强制复奏 + legacy 自己的花费节奏）不在那里面。模型学到的复合偏好（已有同名/同 base
  优先、能合成优先、买得起、偏道具、职业/盟约口味）在人类手里是共识，在 bot 的经济里不成立——例如 bot 的
  `buyScore` 还会算阵容增益、合成后位、核心盟约缺口、留钱刷新，这些模型全都没有（它只有静态候选特征）。
- 所以「OOF top-1 0.726（预测人类点哪个）」与「整局更强」是两件事：前者在人类状态分布上成立，后者**本次实测为负**。

## 6. 局限与没做的事

1. 样本：每臂 140 个 seed（`same-kind` 80）。胜率本身在 ~6 % 量级，单个臂的胜率 CI 宽；结论主要靠配对的
   存活回合 / 到 boss 率（p 都 < 0.05，`all` 的 < 1e-6）。
2. 只接了**商店买哪个槽位（g.buy）**。`g.reward`（三选一）没接——笔记里 reward 也是 linear/mlp ~0.67。
   没接的还有：买不买（legacy 决定）、买完之后的卖/合成/布局。
3. 只用 `linear`。`mlp`（12k 参数）OOF 0.689、`obs` 0.698 在笔记里与 linear 同噪声；本次没有导出它们。
4. 没有调阈值/置信度：模型每次与 legacy 分歧都照改。一个自然的下一步是**只在分差小/大时覆盖**（例如只换
   `gap < 1` 的、或只在 legacy 也犹豫时），或者只把模型当 `buyScore` 的一个加分项（`ctx.policy.buyBonus`
   是引擎现成的钩子，但走 `policy` 会同时换掉合并/升级等分支，本次没用）。
5. 没有随机臂（随机换槽）对照：不能排除「任何改动都会变差」；但三条不同粒度的臂一致变差，且
   `chess` 与 `same-kind` 的改写都经过引擎校验，方向一致。
6. 主机在测量窗口有其它 agent 的进程；A/B 比的是对局结果（与机器负载无关），墙钟只作参考。

## 7. 复现

```powershell
# 1) 导出模型（linear，6 局 288 条 buy 决策）+ 特征一致性 fixture
& D:\project\html\.venvs\sp-rl\Scripts\python.exe tools/ai/rl/py/unit_score_export.py `
    --out tools/ai/rl/out/unit-score-integration
# 2) JS 特征 ↔ Python 特征
node tools/ai/rl/unit-score-v0.mjs --selftest
# 3) A/B（自建 runner，同 seed 配对；两臂都强制 band_bonus）
node tools/ai/rl/run-unit-score-ab.mjs --version act3autochess@V3_1_1 --seed 1001 --seeds 80 `
    --jobs 10 --arms legacy,all,chess,same-kind --out tools/ai/rl/out/unit-score-integration/ab-80.json
node tools/ai/rl/run-unit-score-ab.mjs --version act3autochess@V3_1_1 --seed 2001 --seeds 60 `
    --jobs 10 --arms legacy,all,chess --out tools/ai/rl/out/unit-score-integration/ab-60-rep.json
```

`tools/ai/rl/out/` 被 `.gitignore` 忽略；要重跑先跑第 1 步（否则 `unit-score-v0.mjs` 会报「model not found」并给命令）。
交付脚本：`py/unit_score_export.py`、`unit-score-v0.mjs`、`bot-unit-score.mjs`、`run-unit-score-ab.mjs`、本文件。
没有修改 `server/**`、`tools/botbench.mjs`、`py/unit_score_v0.py`、别人的 NOTES/数据。
（`py/unit_score_v0.py` 在本次测量窗口正被 py-trainer 改成 v2（+seed 1036、6 折），`git status` 里它是 M，
不是我改的；`py/unit_score_export.py` 只是 import 它并读 6 局数据。）

---

## 8. 诊断：模型买的人，legacy 的布局/规划接住了吗？

**被检验的假设**：模型买的人不差，但 legacy 不懂「买这些人的意图」（不在 bond focus、不知道怎么摆/给装备），
所以胜率掉了。做法：给 runner 加 `--diag`，在**每个 SETTLE 行**（以及 boss 的 RESULT 行）采样，并把每一笔
`buyLoopSteps` 成交记下来；`rerank='off'` 是「带仪表但完全不改选择」的 legacy 对照。

命令（30 seed，seed 1001..1030，`--version act3autochess@V3_1_1`，`coop1:ABYSS`，band_bonus，rehearsal 6）：

```powershell
node tools/ai/rl/run-unit-score-ab.mjs --version act3autochess@V3_1_1 --seed 1001 --seeds 30 --jobs 10 `
     --arms legacy,off,all,chess --diag --out tools/ai/rl/out/unit-score-integration/diag-30.json
node tools/ai/rl/run-unit-score-ab.mjs --version act3autochess@V3_1_1 --seed 1001 --seeds 30 --jobs 10 `
     --arms legacy:8,all:8,chess:8 --diag --out tools/ai/rl/out/unit-score-integration/diag-30-r8.json
node tools/ai/rl/run-unit-score-ab.mjs --version act3autochess@V3_1_1 --seed 1001 --seeds 30 --jobs 10 `
     --arms adaptive,adaptive+off,adaptive+all,adaptive+chess --diag `
     --out tools/ai/rl/out/unit-score-integration/diag-30-adaptive.json
```

采样内容（每行）：`ps.deployCount`（场上 chess 数）、棋盘价值（Σ 商店价，金卡 × goldCopies）、Σ 激活羁绊 tier、
`ps.activatedLayers()`、已装备道具数、`leaks`（`lastResults.leaked` 里 counted 的）、`killed`、`funds`、等级、
legacy 的 `botIntent(m, ps, 'prep').focus / second`（主盟约 / 次盟约）、棋盘 uid/id/base、手牌/暂存/已装备 uid。
每笔买入：`round, slot, id, kind, uid, byModel`（`byModel` = 槽位是模型选的；`uid` 为 null 表示当场合成了金卡，
没有独立新棋子）。买入的「结局」：在**买入回合及之后**任一 SETTLE 行上过棋盘（uid 或 baseId）、买当回合就上场、
买入后还剩 ≥3 个 SETTLE 行时是否上过场（对「局短、机会少」的删失做修正）、结束时在不在棋盘/还持不持有；
道具是否曾出现在某个棋子的 `items` 里或手牌/暂存里。

### 8.1 对照有效性

- `off` 与 `legacy` **逐项相同**（30 局：3/30 胜、10.40 回合、11 次到最终攻势、339 个 SETTLE 行、deployCount 6.58、
  layers 82.75、leaks 1.79 …）→ 仪表不改对局。`adaptive` 与 `adaptive+off` 也逐项相同（30/30）。
- 这批 30 个 seed：legacy 3/30（10.0 %，Wilson 3.5–25.6）、off 3/30、`all` **0/30**、`chess` 2/30；
  平均回合 10.40 / 10.40 / 8.70 / 8.90；到最终攻势 11 / 11 / 1 / 4。

### 8.2 模型买的人上场了吗（chess，按「谁选的槽位」分组）

| 臂 | 买家 | 买了 | 终局前上过棋盘 | **买当回合就上场** | ≥3 行余量时上过场 | 结束时在棋盘 |
|---|---|---|---|---|---|---|
| off | legacy | 631 | 79.6 % | 77.5 % | 85.2 % (n=532) | 9.8 % |
| all | **model** | 246 | 58.9 % | **58.1 %** | 81.2 % (n=165) | 0.4 % |
| all | legacy | 268 | 84.7 % | 84.7 % | 93.9 % (n=231) | 1.5 % |
| chess | **model** | 280 | 55.4 % | **50.4 %** | 72.1 % (n=204) | 1.1 % |
| chess | legacy | 334 | 83.2 % | 82.6 % | 89.5 % (n=285) | 5.4 % |

- 粗看「终局前上过场」：模型 55–59 % vs legacy 买的人 80–85 %；但这里**有删失**——模型臂的局更短、买入后剩的
  回合更少。按机会修正（只看买入后还有 ≥3 个 SETTLE 行的）：模型 **72–81 % 最终都上过场** → 「买了永远不用」不成立。
- **稳的差异是「买当回合就上场」**：模型 50–58 % vs legacy 买的人 78–85 %（差 22–32 个百分点）——
  模型买的人要被 legacy 的阵容/布局**消化得更晚**。
- 同一臂里，legacy 自己选的人照样 84–85 % 当回合上场 → 不是「这一局状态差」而是「这一批人不被优先上场」。
- 道具（`all` 臂）：模型买 165 件，**64.2 %** 曾装备到棋子或还在手牌/暂存里（对照 `off` 臂 legacy 的 8 件 37.5 %）；
  每 SETTLE 行已装备数 0.52 → **1.91**。道具侧不是「买了没用」，反而被大量装备上了。

### 8.3 羁绊 / 层数 / 漏怪 / 伤害（每 SETTLE 行均值）

| 臂 | 行数 | deployCount | 棋盘价值 | Σ 羁绊 tier | activatedLayers | 已装备 | leaks/回合 | kills/回合 | damageDealt/局 | boss 伤害/局 |
|---|---|---|---|---|---|---|---|---|---|---|
| legacy / off | 339 | 6.58 | 23.4 | 3.59 | 82.75 | 0.52 | 1.79 | 19 | 6.17 M | 1.23 M |
| all | 291 | 5.77 | 17.3 | 2.51 | **29.54** | 1.91 | **2.90** | 16 | 2.26 M | 0.013 M |
| chess | 295 | 6.18 | 19.1 | 2.97 | **45.17** | 0.49 | **2.45** | 17 | 3.24 M | 0.25 M |

分回合（均值 R4 / R7 / R10；括号 n 为该回合有记录的局数）：

| 臂 | R4 deploy / tier / layers / leaks | R7 | R10 |
|---|---|---|---|
| legacy | 8.00 / 2.53 / 10.3 / 0.27 (30) | 7.45 / 4.72 / 56.7 / 4.59 (29) | 7.60 / 5.70 / 154.7 / 1.80 (20) |
| all | 8.00 / 1.87 / 11.0 / 0.17 (30) | 7.17 / 3.83 / 38.4 / 6.07 (29) | 5.00 / 4.00 / 78.7 / 5.00 (16) |
| chess | 8.00 / 2.50 / 11.8 / 0.30 (30) | 6.90 / 3.97 / 45.4 / 6.24 (29) | 6.29 / 5.21 / 120.4 / 3.14 (14) |

→ R4 还看不出来（deploy 都 8.0、leaks 都 ~0.2）；**R7 起分层数只有对照的 68–80 %，R10 只有 51–78 %**，
deployCount 在 R10 掉到 5.0 / 6.3（对照 7.6），leaks 在 R7 起是 1.3–1.4 倍。全局伤害 −63 %（all）/ −48 %（chess），
boss 伤害 −99 %（all）/ −80 %（chess）。**层数确实掉、漏怪确实多。**

### 8.4 bond 错位：模型买的人带不带当回合的 focus 盟约

| 臂 | 买家 | 买了 | 带当回合 legacy focus 盟约 | 买的人最常见的盟约（前 5） |
|---|---|---|---|---|
| off | legacy | 631 | **41.8 %**（n=586 有已知 focus） | skillfulShip 107、steadShip 99、ursusShip 83、indomShip 75、arcaneShip 62 |
| all | **model** | 246 | **13.1 %**（n=176） | skillfulShip 57、preciShip 43、miraShip 38、lethaniaShip 34、swiftShip 29 |
| all | legacy | 268 | 33.2 %（n=220） | skillfulShip 48、indomShip 42、sargonShip 40、soloShip 40、emptyShip 39 |
| chess | **model** | 280 | **13.6 %**（n=228） | skillfulShip 67、preciShip 50、lethaniaShip 40、arcaneShip 39、miraShip 35 |
| chess | legacy | 334 | 36.9 %（n=287） | skillfulShip 52、steadShip 43、indomShip 43、ursusShip 41、soloShip 37 |

→ 同一局同一回合里，legacy 自己买的人有 33–42 % 带 focus 盟约，**模型买的人只有 13–14 %**；
模型偏爱 preciShip / miraShip / lethaniaShip / swiftShip，而 legacy 的 focus 多在 sargonShip / ursusShip /
indomShip / steadShip 一带。**「买的人不在 legacy 的 bond focus 里」成立。**

### 8.5 「把布局加强」能不能救回来

1. **`botRehearsal` 6 → 8：完全没有变化。** `legacy:8 / all:8 / chess:8` 的 30 局与 r6 的 90/90 条记录**逐位相同**
   （胜负、回合、SETTLE 行数 291/295、deployCount 5.77/6.18、layers 29.54/45.17、每笔买入的结局、focus 比例全同）。
   原因写在 `Match.js` §37.47：6 已经覆盖全部不同布局变体（位置方案 + 5 个 REHEARSAL_VARIANTS），8 重演的是同样的局。
   这个旋钮饱和，不能再加候选。
2. **换一个布局搜索：`adaptive` 基座**（注册 strategy `adaptive`：摆位用几何候选 `adaptiveCandidatePlansSteps` +
   adaptive rehearsal，采购仍是 legacy 的）。同一批 30 seed、`--diag`：

| 臂 | 胜 | 平均回合 | 到最终攻势 | deployCount | layers | leaks/回合 | damageDealt/局 |
|---|---|---|---|---|---|---|---|
| legacy | 3/30 | 10.40 | 11 | 6.58 | 82.75 | 1.79 | 6.17 M |
| adaptive（对照） | 0/30 | 9.93 | 6 | 6.41 | 63.17 | 1.99 | 4.92 M |
| adaptive+off（= adaptive） | 0/30 | 9.93 | 6 | 6.41 | 63.17 | 1.99 | 4.92 M |
| adaptive+all | 0/30 | **8.97** | 1 | 5.83 | 29.08 | 2.79 | 2.72 M |
| adaptive+chess | 2/30 | **9.10** | 4 | 6.21 | 44.96 | 2.47 | 2.96 M |

   - 相对自己的对照（adaptive 9.93 回合）模型臂仍然 −0.96 / −0.83 回合，layers 63 → 29/45，leaks 1.99 → 2.79/2.47。
   - 模型买的人「买当回合就上场」：adaptive+all **57.6 %**、adaptive+chess **53.7 %**（同臂 legacy 买的人 83.9 % / 85.6 %）；
     带 focus 盟约 12.4 % / 16.0 %（同臂 legacy 30.4 % / 34.2 %）。**换布局搜索没有让模型买的人更容易被用上。**
   - 而且 adaptive 自己在这组种子上也不比 legacy 强（0/30 胜 vs 3/30，9.93 vs 10.40 回合，layers 63 vs 83）——
     它是另一个布局搜索，不是「更强的布局」；但在这条对照里也没把模型臂救回来。

### 8.6 结论：买的问题，摆的表现是结果

- **假设里「legacy 接不住」的部分是真的**：模型买的人只有 13–14 % 带当回合 focus（legacy 自己买的人 33–42 %），
  买当回合上场 50–58 %（对照 78–85 %），R7 起羁绊层数掉到一半上下、deployCount 掉、leaks 涨 1.3–1.6 倍、
  damageDealt −48~−63 %、boss 伤害 −80~−99 %，道具则 64 % 被装备上了、每行装备数 0.52 → 1.91。
- **但「把摆加强」救不回来**：`botRehearsal` 6→8 逐位不变（饱和）；换 adaptive 的几何布局搜索后模型臂相对对照
  仍然 −0.8~−1.0 回合、层数 29/45 vs 63、模型买的人的当回合上场率与 focus 占比几乎没动。
- **所以主因在「买」**：模型选出的人本身就不在 legacy 的 plan / bond focus 里（它在人类数据上学到的是另一套
  盟约/职业/道具口味），legacy 的布局与阵容按自己的 focus 排，自然不会优先给这些人位置 —— 「没上场/层数掉」
  是买错的**表现**，不是布局搜索不够强的**原因**。反证也没有支持「买了没用」的说法（≥3 回合余量时 72–81 % 上过场、
  道具 64–66 % 被用上）。
- 想继续的话方向是「让买和 plan 对齐」而不是「加强布局」：例如只接受与 focus 兼容的模型偏好（把 focus 当硬约束
  或大加分项）、只在与 legacy 分差小的决策上覆盖、或把模型分当 `buyScore` 的一个小加分项（`ctx.policy.buyBonus`
  是引擎现成的钩子，但走 `policy` 会同时换掉合并/升级分支，本次没用）。这些都没有实测，不要当结论。

---

## 9. 同一状态下：人类的布局 vs legacy 的布局器（同 seed 战斗对照）

问题：「布局器不也应该学习我的布局思路？」—— §8 只证明了「换 adaptive / 加 rehearsal 没用」，没有证明
legacy 的布局 == 人类的布局。本节在**同一个状态**上把两者各摆一次，并且把两份棋盘放进**同一场战斗**（同 seed、
同敌人）里比 leaks / 层数增益 / 伤害。工具：`tools/ai/rl/human-vs-legacy-layout.mjs`（新文件，只读录制）。

### 9.1 怎么做

对每个 (seed, 回合)：把录制保留路径（`accepted && !discarded` 的 intent）重放到**该回合 `g.ready` 之前**
（排除 g.ready 及其后的行），得到与人类按 Ready 时逐字段相同的 Match/PlayerState 状态；核对重放出来的棋盘
与 `finals.jsonl` 的 `finalBoard`（uid / id / row / col / dir / items，含 token）—— **96/96 一致**。

- **人类臂**：在这个状态上直接 `g.ready` → 引擎跑到 SETTLE → 读 `m.lastResults`（leaks=counted、killed、
  layerGains 之和、damageDealt）。
- **legacy 臂**：同一状态，先按 `bot.js` 的 `selfPlan` 设 `ps._botSelf`（主盟约 = `botIntent(m, ps, 'prep').focus`，
  priority 5），再 `arrange(m, ps, { final: true })`：`chooseLineup` → `planLayout` 默认 + 5 个
  `REHEARSAL_VARIANTS` → `rehearse`（候选在真实 sim 里各打一场）→ `applyPlanSteps`（摆位 + 朝向）。相当于 bot
  最后的布局（同步形态；没跑 prepBegin 里的 `autoPickCommands`/`equipItems`，它们不属于布局）。之后再 `g.ready`。
- **hybrid 臂（分解用）**：保留人类的阵容，只把它交给 legacy 的 `planLayout`（把人类场上的 chess 用
  `ps.move` 挪到 legacy 计划的位置与朝向；token 不动）→ 再 `g.ready`。

样本：**8 局 × 12 回合 = 96 个状态**（seed 1080/1012/1035/1011/1025/1036/1018/1037 × 回合 2..13；1022 all-ban
排除）。重放 96/96 与 finals 一致，0 个错误。

```powershell
node tools/ai/rl/human-vs-legacy-layout.mjs --seeds 1080,1012,1035,1011,1025,1036,1018,1037 `
     --rounds 2,3,4,5,6,7,8,9,10,11,12,13 --hybrid `
     --out tools/ai/rl/out/human-vs-legacy-layout/result-8x12-hybrid.json --verbose
```

### 9.2 两份棋盘差在哪（96 个状态合计）

| 项 | 人类（按 Ready 的盘面） | legacy 的布局器（同一状态） |
|---|---|---|
| 上阵人数（chess） | 699 | 703（92/96 个状态人数相同） |
| **阵容集合完全一致** | — | **24/96**；单位重合 **521/699 = 74.5 %**（legacy 换掉/坐板凳约 1/4 的人类上场单位） |
| 重合单位的站位 | — | **同格 74/521 = 14.2 %**，同朝向 218/521 = 41.8 % |
| 重合单位的装备 | — | 100 % 相同（521/521） |
| 场上 chess 的装备件数 | 334 | 278（legacy 把带装备的人按在板凳上） |
| 场上的召唤物 / token | **23** | **6**（人类放得更多） |
| 棋盘价格和（Σ 商店价×金卡份数） | 2854 | **3150**（legacy 更爱贵的） |
| 只在一方上场的单位均 tier | 仅人类 178 个：**2.78** | 仅 legacy 182 个：**2.54** |
| Σ 激活羁绊 tier | 528 | 498 |

→ legacy 的布局器**不是**人类的布局：阵容只 1/4 状态一样（重合 74.5 %），站位只 14 % 同格、朝向 42 % 同向，
token 只放 1/4；它更偏贵、tier 略低，人类更多放召唤物。装备在共同单位上没差别。

### 9.3 同一场战斗里谁更好（同状态、同 seed、同敌人）

| 指标（96 个状态合计） | 人类 | legacy | 逐状态：人类更好 / legacy 更好 / 平 |
|---|---|---|---|
| **leaks** | **20** | **96** | **22 / 3 / 71** |
| 层数增益 layerGains 之和 | **2562** | 2442 | 32 / 20 / 44 |
| killed | 2365 | 2302 | 23 / 7 / 66 |
| damageDealt | 76.45 M | 73.51 M | 54 / 37 / 5 |

- 人类布局只在 3 个状态漏得比 legacy 多（且只多 1–4 个）：1012/R8 H2:L1、1011/R8 H5:L1、1037/R4 H1:L0；
  人类漏得少的状态有 22 个（多数到 R9–R13 才出现：1035/R13 0:15、1037/R10 0:8、1037/R11 0:7、1011/R3 0:5……）。
- 按回合看：R2–R6 基本打平（leaks 人类 1 / legacy 10），**R7 起拉开**（R10 人类 4 / legacy 21，R11 0/10，
  R13 2/21）；层数增益人类在 R7–R11 更高（R9 248 vs 182、R11 461 vs 406），R12/R13 legacy 略高。
- **分解：差异来自「谁上场」，不是「摆哪」**：

| 子集 | 状态数 | leaks 人类 / legacy | layerGains 人类 / legacy | killed | damageDealt |
|---|---|---|---|---|---|
| 阵容集合相同（只是站位/朝向不同） | 24 | **0 / 7** | **151 / 152** | 308 / 309 | 7.533 M / 7.495 M |
| 阵容集合不同 | 72 | **20 / 89** | 2411 / 2290 | 2057 / 1993 | 68.92 M / 66.02 M |

  阵容相同时，站位只有 12/127 同格、60/127 同向，但战斗结果**打平**（legacy 只在 2 个状态漏了 7 个）。
  阵容不同的 72 个状态里，人类漏得更少 20 个、legacy 更少 3 个、其余平；层数增益人类更多 32 / 更少 19 / 平 21。
- **hybrid 臂**（人类的阵容 + legacy 的 `planLayout` 站位，token 不动）：leaks **107**、层数增益 **2093**、
  killed 2256、伤害 72.59 M —— **比人类（20 / 2562）和 legacy（96 / 2442）都差**；在这 24 个「阵容相同」的状态里
  hybrid 是 10 leaks / 114 gains（人类 0/151、legacy 7/152）。即 legacy 的摆法是给 legacy 自己选的阵容调的，
  硬套到人类阵容上会更糟（且这个 hybrid 只用了 planLayout，没搬 token / 位置特化那几步）。

### 9.4 结论：值不值得训练一个「模仿人类布局」的布局器

**值得，但第一刀应该学「谁上场」（lineup selection），不是「摆哪 / 朝哪」：**

1. 同一状态下，人类的最终棋盘相对 legacy 的布局器：leaks 总数 20 vs 96（22 个状态更好、3 个更差、其余平），
   层数增益 +5 %，killed +3 %，伤害 +4 %。**有可学的差距，且不是靠更强的 legacy 搜索能补的**（§8）。
2. 这个差距几乎全部来自**阵容集合**：阵容相同的 24 个状态打平（leaks 0 vs 7、层数 151 vs 152），阵容不同的
   72 个状态贡献了几乎全部差异（leaks 20 vs 89）。legacy 的阵容只 24/96 与人类一致、重合 74.5 %。
3. 摆位/朝向不是第一优先：同阵容下人类与 legacy 站位只 9–14 % 同格、42–47 % 同向，结果却打平；而 hybrid
   说明「legacy 摆法 + 人类阵容」更差 → 摆法与阵容是耦合的，先别单独学摆位。
4. 附带的可学项：**召唤物/token 摆放**（人类 23 vs legacy 6，场上召唤物可能是人类阵容的一部分）；装备在
   共同单位上 100 % 相同（**不是**差异来源，暂不用学）。
5. 下一步建议（按性价比）：① 在「按 Ready 前的 owned chess（上场 8 + 板凳）」上学一个**上场/不上场的候选打分
   器**（标签 = finalBoard 的单位集合；96 个状态 × 8 个上场、约 200+ 个板凳，规模与 unit-score 的 288 条 buy
   接近；特征用 obs 的 chess 实体 + 羁绊 + tier/是否带装备/是否金卡/是否人类手上已有同 base），先在 held-out
   局上看 top-k 命中与阵容重合率；② 通过后再学 token 摆放；③ 摆位/朝向放到最后，并且要和模型阵容一起学（不要
   直接套 legacy 的 planLayout，hybrid 已示更差）。
6. 局限：8 局、一个玩家、一条莱塔尼亚线、全胜；战斗是**单回合反事实**（同状态同 seed，只重打该回合，不含
   「这一回合漏得少 → 之后多活几轮」的下游效应，也不改之后的商店 RNG）；legacy 臂是 `arrange(final:true)`
   的同步形态，未跑 `equipItems`/`autoPickCommands`（不属于布局）。数字都在
   `out/human-vs-legacy-layout/result-8x12{,-hybrid}.json`（每个状态含两份棋盘、比较与战斗结果）。
