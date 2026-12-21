# tools/ai/rl/env.mjs —— 训练环境的实测吞吐与决策点统计

本文件里的每个数字都来自 `node tools/ai/rl/env.mjs --bench`（同一台机器上跑的实测，不是估算）。
被测对象是 `tools/ai/rl/env.mjs` 的 `createEnv/reset/step/observe` 骨架：一场完整的 seed 化 solo 对局，
真实 Match + 真实战斗 sim + VirtualScheduler 虚拟时间，actor 座位在每个决策点停下等 `step(intent)`，
其余逻辑（economy、rehearsal、combat、settle）全是引擎自己的。

## 0. 结论先行

| 指标 | solo:FUNNY | solo:ABYSS |
|---|---|---|
| 决策点 / 场（rehearsal 0） | **10.00**（144 个 seed 全是 10） | **16.8–17.9**（取决于活到哪些机变轮） |
| 决策点 / 场（rehearsal 6） | 10.00 | 16.8–17.9 |
| 虚拟调度器回调 / 场 | 76.4 | 115–123 |
| 单核 场/s（r0） | 0.71–0.98 | 0.35–0.40 |
| 单核 决策/s（r0） | 7.1–9.8 | 5.8–7.1 |
| 单核 场/s（r6） | 0.13 | 0.07 |
| 单核 决策/s（r6） | 1.3 | 1.3 |
| 12 worker 场/s（r0） | **6.1–7.3** | **3.5–3.7** |
| 12 worker 决策/s（r0） | **61–73** | **60–63** |
| 12 worker 场/s（r6） | 1.41 | 0.66 |
| 12 worker 决策/s（r6） | 14 | 12 |

区间是两个测量窗口的实测范围（见 §2 的负载说明：一个窗口机器被别的 agent 占着，另一个窗口较空）。
决策点构成（求和）：`band` 每场 1 个（策略选择）；`prep` 每回合 1 个（存活回合数，FUNNY 均值 9.0 /
ABYSS 12.1–13.9）；`card` 每场 ABYSS 3 个（机变轮 3/9/11，早死则更少），FUNNY 0 个（`spRounds = []`）。
solo 里没有 `offer` 决策（`opts.offers = []`，没有插件窗口）。

**生成 N 个决策要多久（12 worker，实测速率，训练用 rehearsal 0）**

| 训练配置 | 决策/s | 1e7 决策 | 1e8 决策 |
|---|---|---|---|
| solo:FUNNY，rehearsal 0 | 61–73 | 38–46 h（1.6–1.9 天） | 381–455 h（**16–19 天**） |
| solo:ABYSS，rehearsal 0 | 60–63 | 44–46 h（1.8–1.9 天） | 441–463 h（**18–19 天**） |
| solo:FUNNY，rehearsal 6（仅复现基线） | 14 | 198 h（8.3 天） | 1984 h（82.7 天） |
| solo:ABYSS，rehearsal 6（仅复现基线） | 12 | 231 h（9.6 天） | 2315 h（96.5 天） |

- **训练一律用 rehearsal 0**：策略自己选布局，legacy 的 6 个候选布局重演只是替策略做决定，没有信息价值，却贵 5–7×。
  rehearsal 6 只用来复现 `tools/ai/rl/baseline.json`（那是 legacy 的实力基线）。
- **1e8 决策在这台机器上是 16–19 天**，1e7 是 1.6–1.9 天。差一个数量级，排期必须先定预算。
- 决策粒度不是瓶颈：每个决策摊到 ~100–150 ms（FUNNY r0 1016–1408 ms / 10；ABYSS r0 2532–2895 ms / 16.8–17.9），
  几乎全是整场模拟的 CPU。想让 1e8 变成 1–2 天只有两条路：约 10 个同等规模的采集池，或把每场模拟成本降下来。

## 1. 什么算一个决策点

`env.mjs` 不自造协议：它在 actor 座位挂一个 `botStrategyContract.js` 的 strategy，其 `decide(m, ps, decision)`
返回 `true`，于是引擎把相位留在原地、回到调度器；solo 没有相位计时器（`Match.soloUntimed`），队列排空后整局就停在那里。
`step(intent)` 应用动作后再把调度器推到下一个决策点。所以决策点 == 引擎自己会向策略要决定的次数，与
`server/match/externalAI.js` 用的是同一套 hook：

| kind | 何时 | 每场次数 |
|---|---|---|
| `band` | BAND_DRAFT，策略选择 | 1 |
| `card` | SP_DRAFT，机变三选一 | ABYSS 3 / FUNNY 0 |
| `prep` | PREP，经济 + 布局 + 准备 | 存活回合数（FUNNY 9.0 / ABYSS 13.9） |
| `offer` | 插件交互窗口 | 0（无插件） |

不计入决策点的子决策：教鞭（`ps.personalChoice`）在 PREP 内部，由 prep 的宏动作（引擎 `fallback`）一起解决；
商店购买/升级/刷新都不经过 `decide`，属于同一个 `prep` 决策点内部的微动作（`env.step` 允许一个决策点连续
step 多次，`info.decisionOpen` 会告诉你它还没结束）。

## 2. 计时口径（重要）

- **一场 = 一个 episode**：`createEnv` → `reset()`（新建 Match、`m.start()`）→ 走到 RESULT（`runToEnd()` 或
  `while (!env.done) { env.intents(); env.step(null); }`，两者等价）→ `dispose()`。`ms` 包含 Match 构造与数据
  加载之后的全部工作，`reset ms` 单列（实测 1–3 ms，Match 构造便宜）。
- **wall clock**：`performance.now()` 包住整个 episode，进程内测量。
- **每进程先跑 2 个 warmup episode 并丢弃**（`--warmup`，默认 1；本文数据用 2）。前几场明显偏慢（本机实测：
  只跑 3 场时均值 2028 ms，跑 10 场时均值 1408 ms），不丢弃就是把冷启动算进"每场成本"。
- **单核数据**：`--jobs 1`。**并行数据**：`--jobs N` 起 N 个 worker 线程，每个 worker 拿到自己的整场列表
  （`i % jobs` 轮转，与 `tools/botbench.mjs` 同构），速率 = 总场数 / worker 自己的墙钟（不含主进程启动，
  但含每个 worker 一次性的数据加载）。
- **cpu ms 不等于核秒**：`process.cpuUsage()` 会算上 V8 并行 GC 线程，FUNNY r0 实测 1862 ms CPU vs 1408 ms wall。
  排期请用 wall。
- 机器：i9-13900KF（8 P 核 + 16 E 核，24 核 32 线程）、96 GB、Node v24.22.3、Windows。
- 本文的数字来自两个测量窗口，负载不同，所以给区间而不是单值：
  - **窗口 A（负载 35–57 %）**：机器上有别的 agent 的 node 进程（约 1 核）以及我自己的并行 benchmark 同时在跑。
    同一配置连测三次 wall 偏差 < 3 %（1453 / 1447 / 1456 ms）。
  - **窗口 B（较空）**：同一 workload 单核 1016 ms（FUNNY r0），12 worker 聚合 7.34 场/s。
  - 结论：**单核数字按 ±30 % 取用；并行聚合数字在两个窗口内各自可复现**，差 ~20 %。

## 3. 实测表

命令（单核）：

```
node tools/ai/rl/env.mjs --bench --configs solo:FUNNY,solo:ABYSS --seeds 10 --rehearsal 0,6 --warmup 2
```

窗口 A，seed 1..10：

| config | rehearsal | 场数 | 决策/场 | 场/s（1 核） | 决策/s（1 核） | 中间件去掉后 场/s | 回调/场 | 平均 ms | p50 ms | p95 ms | 胜 | 回合 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| solo:FUNNY | 0 | 10 | 10.00 | 0.71 | 7.1 | 0.72 | 76.4 | 1408 | 1241 | 2037 | 8/10 | 8.8 |
| solo:FUNNY | 6 | 10 | 10.00 | 0.13 | 1.3 | 0.13 | 76.0 | 7469 | 7206 | 10809 | 10/10 | 9.0 |
| solo:ABYSS | 0 | 10 | 17.90 | 0.40 | 7.1 | 0.40 | 122.7 | 2532 | 2590 | 2989 | 2/10 | 13.0 |
| solo:ABYSS | 6 | 10 | 17.90 | 0.07 | 1.3 | 0.07 | 122.2 | 13752 | 12026 | 21134 | 5/10 | 13.3 |

窗口 B 对照（seed 1..4，同一命令换 `--obs fallback`）：FUNNY r0 平均 **1016 ms**（p50 926，0.98 场/s，9.8 决策/s）。

"中间件去掉后" = 从每场时间里减去实测的 `encodeObservation` + `enumerateIntents` 时间。

命令（并行）：

```
node tools/ai/rl/env.mjs --bench --configs solo:FUNNY --seeds 144 --rehearsal 0 --jobs 12 --warmup 2
```

| config | rehearsal | worker | 场数 | 场/s | 决策/s | 每场 ms（worker 内） | 窗口 |
|---|---|---|---|---|---|---|---|
| solo:FUNNY | 0 | 1 | 12 | 0.71 | 7 | 1405 | A |
| solo:FUNNY | 0 | 4 | 48 | 2.41 | 24 | 1566 | A |
| solo:FUNNY | 0 | 8 | 96 | 4.58 | 46 | 1665 | A |
| solo:FUNNY | 0 | 12 | 144 | **6.14** | **61** | 1879 | A |
| solo:FUNNY | 0 | 16 | 192 | 5.56 | 56 | 2612 | A |
| solo:FUNNY | 0 | 24 | 288 | 6.02 | 60 | 3532 | A |
| solo:FUNNY | 0 | 12 | 144 | **7.34** | **73** | 1531 | B |
| solo:ABYSS | 0 | 12 | 144 | 3.54 | 60 | 3025 | A |
| solo:ABYSS | 0 | 12 | 144 | 3.74 | 63 | 2895 | B |
| solo:FUNNY | 6 | 12 | 48 | 1.41 | 14 | 7375 | A |
| solo:ABYSS | 6 | 12 | 48 | 0.66 | 12 | 13519 | A |

两种难度在 rehearsal 0 下决策/s 基本相同（FUNNY 61–73，ABYSS 60–63）：ABYSS 每场多 1.7× 的决策，但也贵 1.9×。
所以选难度是选轨迹质量（ABYSS 有 15 回合 + 3 个机变），不是选吞吐。

## 4. 并行扩展：24 线程只能拿到 ~10×

- 这台机器**纯 CPU 循环**在 24 个 worker 上能跑到 **18.8×**（同机实测，1.5 s 忙等基准）。
- 同一台机器跑本 workload，**12 worker 就饱和在 ~10–11×**：每场从 1405 ms 涨到 1879 ms（12 worker，窗口 A）
  到 3532 ms（24 worker，窗口 A），聚合吞吐 12 worker ≈ 24 worker ≈ 6 场/s。
- 也就是说**多开线程不会更快**：24 worker 和 12 一样，16 worker 实测还更低（5.56 场/s < 6.14）。
  原因是 Match/sim 是大量分配的 workload（每个隔离堆各自 GC，内存带宽与 cache 竞争），不是算力瓶颈。
- 排期建议：**每个采集进程池用 12 个 worker**（≈ 6–7 场/s，60–73 决策/s），要更多吞吐就再开一个池（多进程），
  而不是把一个池加到 24 线程。
- 对照组：`node tools/botbench.mjs --jobs 16`（同一 workload，带 botbench 自己的计时包装）实测 2.53 场/s；
  `env.mjs` 在同 16 worker 下 4.19 场/s —— 环境骨架本身不是瓶颈。

## 5. 观察/动作契约的实测成本

`./obs.mjs`、`./act.mjs`（同目录，另一个方向交付）存在时 env 会自动用它们：

| 项 | 每次调用 | 每场（FUNNY r0） |
|---|---|---|
| `encodeObservation`（obs.mjs） | ~0.8 ms | 7.9 ms |
| `enumerateIntents`（act.mjs） | ~1.3 ms | 12.6 ms |
| fallback 只读快照（env 自带） | ~0.07 ms | 0.7 ms |

合计约占 FUNNY r0 每场成本的 1.8 %（1408 ms 中的 20.5 ms）。**采集循环要不要每步都调 `intents()` 是可选成本**：
本 bench 为了测真实的 collector 成本每步都调了；只调 `step(null)` 时这部分降到 0。

**同目录模块当时的状态（2026-12-07 15:0x，测量窗口内）**：
- `obs.mjs`：`encodeObservation(m, ps)` 返回 `{ entities, globals }`，`globals` 是 48 维 `Float32Array`
  （与 env 自带的 20 维快照不同，但形状相同，env 直接用）。
- `act.mjs`：`enumerateIntents(m, ps)` 在 `prep` 决策点返回 8 个 intent，但在 `band`（BAND_DRAFT）决策点返回
   **空数组**。所以 `env.intents()` 先问模块，**空列表就退回 env 自带的通用列表**（band：40 个 band id，
   card：可选的机变卡，prep/offer：引擎自己的 fallback 宏动作）。否则策略在开局第一个决策点就无动作可做。
   这是"动作模块尚未覆盖全部决策类型"的兜底，不是契约变更。

## 6. 复现命令

```
# 单核表（本文 §3 上半）
node tools/ai/rl/env.mjs --bench --configs solo:FUNNY,solo:ABYSS --seeds 10 --rehearsal 0,6 --warmup 2

# 并行曲线（本文 §3 下半 / §4）
node tools/ai/rl/env.mjs --bench --configs solo:FUNNY --seeds 144 --rehearsal 0 --jobs 12 --warmup 2
node tools/ai/rl/env.mjs --bench --configs solo:ABYSS --seeds 144 --rehearsal 0 --jobs 12 --warmup 2
node tools/ai/rl/env.mjs --bench --configs solo:FUNNY --seeds 48 --rehearsal 6 --jobs 12 --warmup 1
node tools/ai/rl/env.mjs --bench --configs solo:ABYSS --seeds 48 --rehearsal 6 --jobs 12 --warmup 1

# 只用 env 自带快照，排除 obs.mjs 的影响
node tools/ai/rl/env.mjs --bench --configs solo:FUNNY --seeds 10 --rehearsal 0 --obs fallback

# legacy 基线（baseline.json 的来源，见 NOTES-eval.md）
node tools/botbench.mjs --configs solo:FUNNY,solo:ABYSS --seeds 20 --seed 1 --rehearsal 6 \
  --json tools/ai/rl/baseline.json
```

`solo:FUNNY` / `solo:ABYSS` 的写法与 `tools/botbench.mjs --configs` 一致（`solo`、`coop4` … + 难度或官方 modeId）。
co-op 模式下 actor 之外的座位照旧跑 legacy，环境同样能跑（决策点里 `prep`/`card` 只会落在 actor 座位上）。

## 7. 契约需要修正的地方

1. `createEnv({ seed, mode, seat })` 的 `mode` 没说清是 `'solo'` 还是 `'solo:FUNNY'`。本实现接受
   `tools/botbench.mjs --configs` 的写法（`solo:FUNNY`、`coop4:HARD`），因为"难度"必须能被表达，否则两个
   `solo` 环境没法区分。
2. `step(intent)` 的返回值、`intent` 的形状、以及"一个决策点可以 step 多次"都没有定义。本实现返回
   `{ obs, reward, done, info }`（常规 RL 形状），`intent` 只要有 `apply(m, ps)` 就行，`intent = null` 表示
   用引擎自己的 legacy fallback 解决当前决策点（这是 `runToEnd()` 的实现，也是复现 legacy 基线的方式）。
   `info.decisionOpen` 说明同一个决策点是否还没结束。
3. `observe()` 没说是否包含"当前决策点的合法动作"；本实现把动作查询单独放在 `env.intents()`，`observe()` 只
   返回 `{ entities, globals }`（obs.mjs）或同形状的只读快照。
4. `reward` 契约缺失。本实现返回本步的 LP 差值（占位），终局信息在 `info.summary`；训练循环应自己从 `info`
   算奖励，不要依赖这个占位值。
5. 建议给 `tools/botbench.mjs` 的 `--json` 记录补一个 `rehearsal` 字段（现在只写 `version`，且仅当非默认版本）：
   `baseline.json` 不记录它是用哪种 rehearsal 生成，是本轮 A/B 协议里最容易出错的地方。这是建议，我没有改既有文件。
6. 动作空间与决策点绑定的事实需要写进契约：`prep` 决策点内部是**多个微动作**（买/卖/升级/刷新/上阵/准备），
   一个决策点可以 step 多次；`intents()` 在同一个决策点上会被反复调用，所以它必须是纯查询（不能改状态）。
   `obs.mjs` 的 `encodeObservation` 同理。本实现只读，不改 match。注意 `prep` 里还有一个不经过 `decide` 的
   子决策（教鞭的 `personalChoice`），它由 prep 的宏动作（引擎 fallback）解决；如果策略要自己选，需要在
   `enumerateIntents` 里显式建模，否则这个决策始终是 legacy 的。
7. 建议 `act.mjs` 覆盖 `band`/`card`：它们是每个 episode 前两个决策点，也是策略最影响长期的一步；现在只有 env
   的通用兜底列表，动作编码（entity/one-hot）与 `obs.mjs` 对不上。
