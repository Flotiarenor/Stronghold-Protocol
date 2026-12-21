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
