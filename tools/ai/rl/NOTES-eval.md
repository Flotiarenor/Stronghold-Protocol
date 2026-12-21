# 公平 A/B 协议：legacy 基线 vs 训练出来的策略

配套文件：`tools/ai/rl/baseline.json`（legacy 的 botbench `--json` 输出，seed 1..20）、
`tools/ai/rl/NOTES-env.md`（环境吞吐）。本文件只讲"怎么比才不算自欺"。

## 0. 基线文件是什么

```
node tools/botbench.mjs --configs solo:FUNNY,solo:ABYSS --seeds 20 --seed 1 --rehearsal 6 \
  --json tools/ai/rl/baseline.json
```

- 40 条记录 = 2 个 config × seed 1..20；`botStrategy = "legacy"`；`errors = 0`。
- `--rehearsal 6` 是 Match 的默认值（`BOT_REHEARSAL_DEFAULT`），这里显式写出来，因为 **JSON 里没有记录它**。
- 实测结果（20 seed）：`solo:FUNNY` 20/20 胜、9.00 回合、LP 30.8；`solo:ABYSS` 7/20 胜、12.75 回合、LP 14.1、
  到最终攻势 15/20、进隐秘核心 2/20。策略选择分布也在 JSON 里（`players[].band`）：FUNNY 分散 13 种，
  ABYSS 主要 `band_jesica`(11) / `band_sarkazb`(5)。
- **这个文件的胜率已经饱和**（FUNNY 100 %）：FUNNY 只能证明"没变差"，不能证明"变好了"。强度对比看 ABYSS。

## 1. 种子怎么固定

- 一局一个 seed，一局内所有随机都从它派生（`server/sim/rng.js` `deriveSeed(seed, name)`）；sim 里没有
  `Math.random`、没有时钟（`AGENTS.md` 的硬规则，ESLint 与 `test/sim/detmath.test.js` 守着）。
  所以 **同 seed 同代码 = 同一局**，与机器的负载、线程数、运行时间无关。
- 固定住的东西：`--configs`、`--seeds`、`--seed`、`--rehearsal`、`--version`（默认 `act2autochess`）、
  内容集（不装插件 ⇒ 没有 `cs`/`vs`）、环境变量（`SP_BOT_STRATEGY` / `SP_BOT_STRATEGY_SEATS` / `SP_STRATEGY*`
  一律不设，`botbench` 与 `env.mjs` 都是显式传 strategy，不读 env）。
- 固定 seed 集合就够了吗？**不够，还要固定 seed 的条数**：20 个 seed 的胜率分辨率是 5 %。
- 已验证：同一命令跑两遍（一次在机器被占满时、一次在空闲时），40 条记录的**全部结果字段逐条相同**
  （victory / roundsPassed / lpLeft / hidden / bossRound / players / 每回合的 board/economy/leaks / bounties /
  strategyMetrics），只有时间字段不同。见 §4。

## 2. 比哪些指标

分三层，**不要混着看**：

**A. 结果（策略强度）**

| 指标 | 来源 | 注意 |
|---|---|---|
| 胜率 | `victory` | n=20 时分辨率 5 %；FUNNY 已饱和 |
| `roundsPassed` | 同名字段 | 主要强度信号（ABYSS 上 12.75 是基线） |
| 到最终攻势 / 进隐秘核心 | `roundsPassed >= bossRound − 1` / `hidden` | 是 `roundsPassed` 的派生量，不是独立证据 |
| `lpLeft` | 同名字段 | solo 赢局取值几乎恒定，别当强度梯度 |
| leaks / 场、bounty 泄漏 | `rounds[].players[].leaks` / `bountyLeaks` | 条件于存活：活得久才有机会漏 |

**B. 经济与棋盘（为什么强/弱）**

`rounds[].players[]` 的 `value`（R4/7/10/13）、`tiers`（Σ 羁绊层数）、`layers`、`elites`、`level`、`items`、
`units`、`bonds`，以及 `economy[]` 的 `refreshes` / `lost`（休整期结束时作废的资金）、`players[].merges` / `spent`。
这层用于解释差异，**不能单独当强度**：钱多、价值高不等于赢。

**C. 成本（只回答"这个策略负担得起吗"）**

`preps[].ms` / `cpu` / `rehMs` 的 p50/p95、`picks[].ms`、每场 CPU 秒。**永远不要跨运行比较这些数字**（见 §3.2）。

## 3. 哪些指标会骗人

1. **rehearsal 不是"性能旋钮"，是强度旋钮。** 同一个 legacy 在 rehearsal 0 与 6 下的胜负不同（本机实测
   seed 1..10：FUNNY 8/10 → 10/10，ABYSS 2/10 → 5/10；且 6 的每场 CPU 是 5–7 倍）。A/B 两侧 rehearsal 必须相同；
   一个"猜布局"的神经网络策略对 rehearsal 6 的 legacy 比胜负，输赢里混着"legacy 会重演 6 个布局"这件事。
   建议：策略侧 rehearsal 0，legacy 侧同时给 r0（同条件）与 r6（历史基线）两张表。
2. **`baseline.json` 里的时间字段不可用。** 生成它时机器上有别的 agent 的进程与我的并行 benchmark：
   每场 wall 8.6 s，远高于同配置的空闲机器（r6 单核约 7.5 s，r0 约 1.4 s）。`botbench --compare` 会把这些
   时间列并排打印 —— 那张表只能用于**同一次运行内**的相对比较。要时间就重跑。
3. **`roundsPassed` 会截断样本。** 更强的策略活得久 ⇒ 采样到更多昂贵的后期回合 ⇒ 每场 prep CPU 更高。
   botbench 的 `early`（R1–R10）分组就是为这个准备的；跨策略比较 prep 时间只用 early。
4. **条件于存活的指标。** leaks、bounty 标定、`funds lost/prep`（钱多的人"作废"得更多）、`board value`
   在后期回合都只在活着的座位上取样。
5. **`lpLeft` 在 solo 里对胜负不敏感。** 赢局取终局 LP，几乎是个常数；别用它做奖励或强度比较。
6. **n=20 的均值不可靠。** 胜率 70 % vs 80 % 在 20 局里分不开（σ≈10 %）。用**逐 seed 配对**（同 seed 同
   stage/boss 抽取）+ 符号检验，或把 seed 数提到 100 以上（且 `--rehearsal 0` 便宜时才可行）。
7. **bot 自报的指标会静默消失。** `bountyKillChance` 返回 `null` 时，标定表直接丢掉那些行
   （`botbench` 过滤 `p == null`）："标定很准"可能只是样本被筛过。
8. **`--jobs > 1` 不改结果、只膨胀时间。** 结果与 `--jobs 1` 逐位相同（同 seed），但每场 ms 会被并行负载放大
   2–4 倍。并行只用于吞吐，不用于计时。
9. **换 `--version` 或内容插件就换了对局。** `cs`/`vs` 不同、或版本 registry id 不同，stage/boss/池子都可能不同，
   这种比较毫无意义。
10. **环境里换 `obs.mjs`/`act.mjs` 应该只改成本、不改结果。** 同一 seed 下 `tools/ai/rl/env.mjs` 产生的决策序列
    与对局结果必须完全一致；如果变了，是环境（观察/动作）把状态改了，那是 bug 不是"策略进步"。

## 4. 可复现性证据

- **`baseline.json` 两次独立生成逐条相同（结果字段）**：40 条记录的 outcome/回合/经济/策略选择字段全部一致，
  只有 `ms`（时间）不同。第二次运行的平均每场 wall 8622 ms 对第一次 11929 ms —— 时间差 38 %，结果差 0。
- **`tools/ai/rl/env.mjs` 同 seed 两遍**：决策序列（`band/0`、`prep/1..9`）、回合数、胜负完全一致。
- **env 的 legacy 腿与 `botbench` 基线逐条相同**：`createEnv({ policy: 'legacy', rehearsal: 6 })` 跑
  `baseline.json` 的 seed 1..3，`victory` / `roundsPassed` / `hidden` 与 botbench 记录全部一致
  （FUNNY 1–3：胜/9 回合；ABYSS 1：胜/14，2：负/13，3：负/13），`errors = 0`。
  所以"env 里的 legacy"就是 botbench 的 legacy，两条腿可以放在同一个实现里比。
- 结论：**固定 seed 的 legacy 基线稳定可复现**；不稳定的是时间字段，以及机器负载。

## 5. 一个新策略怎么进这张表

`botbench --compare` 只吃**两个同格式的 botbench `--json` 数组**。所以新策略必须能被 botbench 选到：

1. 首选：把策略注册成 `botStrategyContract.js` 里的 strategy（`--bot <id>`），然后
   `node tools/botbench.mjs --bot <id> --configs solo:FUNNY,solo:ABYSS --seeds 20 --seed 1 --rehearsal <同基线> --json new.json`
   再 `node tools/botbench.mjs --compare tools/ai/rl/baseline.json new.json`。注册策略要改既有文件，不在本方向范围内。
2. 没有注册时：用 `tools/ai/rl/env.mjs` 跑同 seed 集合自建一张表，但**格式与 botbench 记录不同**，不能直接
   `--compare`；要么自己写聚合，要么在两边都改成 env 的记录格式。env 的 `runToEnd()` 加 `policy:'legacy'`
   可以在同一套 seed 上复现 legacy 的对局（实测 seed 1 FUNNY：10 个决策点、9 回合、胜利，与基线一致），
   所以"同一实现里的 legacy vs 策略"是可行的 A/B 方式 —— 前提是**两条腿都用 env 跑**。

## 6. 推荐的对比流程（最省事且不骗人）

1. 定 seed 集合：`--seed 1 --seeds 20`（便宜时 100）。
2. 固定 `--configs solo:ABYSS`（FUNNY 已饱和，只留作回归哨兵）。
3. 策略侧 rehearsal 0；legacy 侧同时跑 r0（同条件）与 r6（历史基线）。
4. 先看逐 seed 配对：胜/负/平计数，再做符号检验；不要只看均值。
5. 再解释差异：board value、Σ 羁绊层数、activated layers、refreshes、lost。
6. 时间只在最后一步看，且必须**同一次运行内**测量（`--jobs 1`，机器空闲）。
7. 变了结果又说不清原因的，先查环境契约（§3.10），别急着归因给策略。
