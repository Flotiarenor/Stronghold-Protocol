# 吞吐到底卡在哪：逐项实测（单核核型 / 进程池 / worker 曲线 / 带宽 / XMP / 后台 / Node 旋钮 / 分配热点）

本文件是 `tools/ai/rl/bench-throughput.mjs` 的实测记录。所有数字来自那一个脚本（命令见 §12），
被测对象与 `NOTES-env.md` 相同：一场完整的 seed 化 solo 对局（真实 Match + 真实战斗 sim + VirtualScheduler），
用 `createEnv({observation: fallbackObservation, intents: () => []})` 跑，即**不含 `./obs.mjs` + `./act.mjs`**
（那两项约占 1.8 %，见 NOTES-env §5；本节所有"场/s"都是引擎本身）。`--intents` 能把它们加回来。

## 0. 结论先行

1. **这台机器只有一个真旋钮：并发形态。** 单核 1.15 场/s → 12 个 worker 8.1 场/s（7.0×）→ 16 个反而 6.8 → 24 个 5.8。
   **拐点在 12**，越过就掉头。
2. **"16 比 12 慢"与 E 核无关。** 把整池钉死在 16 个 P 逻辑核上跑 16 worker（6.79）与不钉（6.78）**一模一样**；
   丢掉的 16 % 是线程数本身的争用，不是被调到了 E 核。E 核在 12 worker 下只值 +9 %，在 16 worker 下值 0 %。
3. **同并发下进程池比线程池快 14 %**（8 worker：7.35 vs 6.42 场/s，两轮交错同向）。这是最干净的一个"改了就赚"的旋钮。
4. **不是内存带宽受限**：12 worker 达到的平台期只需 ~11–12 GB/s 的新分配写流量，而实测 12 线程 copy 是 66 GB/s
   （16 线程 70 GB/s，理论峰值 89.6 GB/s 的 78 %）。GC 的 STW 只有 2.6 %（单 worker）/ 4.2 %（12 worker）。
   慢的是延迟与 LLC/隔离堆争用，不是通道打满。
5. 因此 **XMP 对这套 workload 不值**（预测：12 worker 最多 +5–8 %，1–4 worker 约 0，见 §7 的假设）。
6. Node/V8 的 GC 旋钮（`--max-semi-space-size`、`--max-old-space-size`、`--single-threaded-gc`）**全部在噪声带内**（±10 %）；
   `--single-threaded` 稳定有害（−9 %）。
7. 后台常驻（MuMu / GameViewer / RayLink / Todesk / Meta 虚拟显示器）**空闲 CPU = 0.0 ms / 10 s**。关掉拿回 ~0。
8. `_normalOpts` 的 `structuredClone`：rehearsal 6 下一局 **90 次**，合计 **12–14 ms / 局 ≈ 0.2 %**。不是热点。

**排序后的「改这个能换多少」表**（机器旋钮，按本次实测收益排序；第 0 行是训练设计，不是机器旋钮）

| # | 改什么 | 换多少（实测，除非标"预测"） | 置信度 / 依据 |
|---|---|---|---|
| 0 | 训练用 rehearsal 0（而不是 6） | 单核 1.15 → r6 的 ~0.16 场/s，**7×** | 实测（§10 的 r6 单局 5.6–6.6 s） |
| 1 | 线程池 → 进程池（同并发 8） | **+14 %** 稳态聚合（6.42 → 7.35），含启动 +18 % | 高：两轮交错，同向 |
| 2 | 并发定在 12（不要 16 / 24） | 12 → 16 **−16 %**，12 → 24 **−29 %** | 高：与 NOTES-env 同向，本轮复现 |
| 3 | 单线程 / 交互任务钉 P 核（`--affinity 0xFFFF`） | 单核 **+12 %**（1.06 → 1.18 场/s） | 高：3 轮交错，P/E 稳定 |
| 4 | 不要给整个池设固定核掩码 | 钉 12 个物理核 **−18 %**（6.35 → 5.18） | 高：两轮交错 |
| 5 | 开 XMP | **0 ~ +8 %**（12 worker），1–4 worker 约 0 | **预测**，见 §7 |
| 6 | `--max-semi-space-size=64` / `--max-old-space-size` / `--single-threaded-gc` | **0 ± 噪声**（±10 %） | 中：单核 ±2 %；多 worker 两种符号都出现过 |
| 7 | `--single-threaded` | **−9 %** | 中高 |
| 8 | 关掉后台虚拟显示器 / 远程桌面常驻 | **~0**（0.008 核） | 高：直接量 CPU 时间 |
| 9 | 改 `_normalOpts` 的 preview clone | **0.2 %**（r6）、r0 下为 0 | 高：计数器 + 计时 |

## 1. 方法、口径与测量窗口（先说可信度）

- 脚本：`tools/ai/rl/bench-throughput.mjs`，一个 suite 一次进程。每个测量窗**先丢 2 局 warmup**（单核）
  或 2 局/worker（多 worker），再计时。统计量：窗口内 `总场数 / 墙钟`（不是单局均值），另外报 p50/p95 单局毫秒
  与 `process.cpuUsage()`（V8 并行 GC 线程也算 CPU，所以 cpu ms > wall ms 是正常的）。
- 负载记录：测量窗口内有**别的 agent 在跑 10 进程的 `tools/ai/rl/run-parallel.mjs`（teacher.mjs，300 seeds）**，
  另有 DSH 自己的几个 node 进程。每个测量块前后各采样一次"忙碌核数"（3 s 内所有进程 CPU 时间增量之和 / 3 s），
  范围 **1.3 – 21 核**（32 逻辑核）。这意味着：
  - **同一配置跨窗口的绝对值可以差 ±15 %**；只有**同一窗口内交错（A/B/A/B）测出来的配对**才可信。
    §3/§4/§6 的关键结论全部来自交错配对。
  - 本文件的绝对值低于"机器很空"时的值：NOTES-env 窗口 B 单核 0.98、12 worker 7.34；本轮单核 1.06–1.15、
    12 worker 7.5–8.1。两者一致（本轮机器更空一些、且不含 obs/act）。
  - 交叉校验：同一窗口 `node tools/ai/rl/env.mjs --bench --configs solo:FUNNY --seeds 144 --rehearsal 0 --jobs 12 --warmup 2`
    实测 **7.53 场/s**，与本脚本 12 worker 的 7.5–8.1 一致（差值是 obs.mjs+act.mjs 与 warmup 口径）。
- **一个必须写下来的坑**：每 worker 只跑 6 局时，同一个 8 worker 配置会被测得 **3.8 场/s**，
  每 worker 12 局时是 **6.6**。差 40 %+ 全部来自每 worker 的起步成本（模块/数据/JIT）没有被摊薄。
  **任何 worker 曲线都必须让每 worker ≥12 局**，本轮 §5 的正式曲线用 12 局/worker。

## 2. 机器拓扑与内存（先把"P 核是哪几个"钉死）

| 证据 | 结果 |
|---|---|
| `Win32_Processor` | 24 cores / 32 logical → 8 个 P 核开了超线程 |
| `Win32_PerfFormattedData_Counters_ProcessorInformation`（满载时逐逻辑 CPU） | 逻辑 `0,0`–`0,15`：`PercentProcessorPerformance` **96 %**；`0,16`–`0,31`：**73 %**（96/73 = 1.31×） |
| `bench-throughput --suite rawcpu`（逐逻辑 CPU 钉死跑固定整数环，50 M 迭代 ×2 取快的一次） | 0–15：118–140 Mops/s；16–31：115.6–120.4 Mops/s |
| 结论 | **逻辑 0–15 = 8 个 P 核（含 SMT），16–31 = 16 个 E 核**。掩码：P = `0xFFFF`，E = `0xFFFF0000`，全部 = `0xFFFFFFFF` |
| 内存 | 2 × 48 GB DDR5，`Speed` = 5600、`ConfiguredClockSpeed` = **5600**（JEDEC，未开 XMP）→ 理论峰值 **89.6 GB/s** |

（附带一句：`--suite httest` 想用"两个逻辑 CPU 同时跑是否互相拖慢"来找 SMT 兄弟核，在 21 核被占的窗口里
没测出可信的配对结果，所以上表的 P/E 划分只用频率计数器和 rawcpu 两条证据；SMT 的存在由"24 核 / 32 线程"直接推出。）

## 3. Q1：P 核组 vs E 核组（单核，3 轮交错）

单进程、`--seeds 8 --warmup 2`、每轮种子 1–8，三轮交错（all → P → E，各三轮）。solo:FUNNY，rehearsal 0。

| 掩码 | 第 1 轮 | 第 2 轮 | 第 3 轮 | 均值 场/s | cpu ms/场（3 轮） |
|---|---|---|---|---|---|
| 全部 32 逻辑（`0xFFFFFFFF`） | 0.977 | 1.039 | 1.160 | **1.06** | 1297 / 1445 / 1543 |
| P only（`0xFFFF`） | 1.132 | 1.209 | 1.199 | **1.18** | 1217 / 1285 / 1229 |
| E only（`0xFFFF0000`） | 0.630 | 0.637 | 0.606 | **0.62** | 2158 / 2223 / 2193 |

- **P / E = 1.89×**（墙钟），按进程 CPU 时间是 1.76×。E 组三轮极稳（0.606–0.637），P 组 1.13–1.21。
- **P-only 比"随便调度"还快 12 %**：同一个单线程 + 它的 GC 线程被钉在 P 核上，比让 Windows 自己分配给
  P/E 混合要快。说明单线程跑分的落核位置本来就在丢分。
- 有意思的是固定整数环只差 1.13×（rawcpu），而这个 workload 差 1.89×：E 核损失的远超频率差，
  与"这套 workload 对缓存/内存延迟敏感"一致（§6）。

**池子层面（交错，12 / 16 worker，e12，窗口负载 2.1–2.8 核）**

| 池 | 12 worker 场/s | 每 worker | 16 worker 场/s | 每 worker |
|---|---|---|---|---|
| 全部 32 逻辑 | 7.79 / 7.46（均 7.63） | 0.65 / 0.62 | **6.78** | 0.42 |
| P only（`0xFFFF`） | 7.12 / 6.83（均 6.98） | 0.59 / 0.57 | **6.79** | 0.42 |

- 12 worker：E 核值 **+9 %**（7.63 / 6.98）。16 worker：E 核值 **0 %**（6.78 / 6.79）。
- 同一块里另测（窗口负载 7.5 核，只做块内比较）：P-only 12 = 6.63，E-only 12 = 5.44 → **P 比 E 高 22 %**；
  P-only 16 = 6.84，E-only 16 = 5.43。
- **所以"16 比 12 慢"的机制是**：12 个线程时池子还没吃满 8 个物理 P 核（有 SMT + 少量 E 核可用），
  16 个线程时已经在 SMT 兄弟核上互相踩，而每个 isolate 的热堆远大于 36 MB L3，新增线程只增加
  内存子系统排队、不增加吞吐。把掩码钉死成 16 个 P 逻辑核后 16 与 12 同样掉下来（6.84 vs 6.63），
  这排除了"被调度到 E 核"这个解释。
- **不要给整个池设固定掩码**（两个方向都试过）：12 worker 钉在 12 个**物理**核（P0–7 + E0–3 = `0x000F00FF`）
  只有 5.32 / 5.03（均 5.18），同一块里不钉是 6.53 / 6.16（均 6.35），**−18 %**。原因：钉死以后
  连 GC 辅助线程也挤在同样 12 个逻辑 CPU 上，而且 4 个 worker 被强制放在 E 核。

## 4. Q2：进程池 vs 线程池（8 worker，两轮交错，e12）

| 池 | 第 1 轮 场/s | 第 2 轮 场/s | 均值 | 每 worker | 含启动的 rate（parent wall） |
|---|---|---|---|---|---|
| worker_threads（8） | 6.35 | 6.48 | **6.42** | 0.79 / 0.81 | 4.37 / 4.74 |
| 8 个 node 进程 | 7.23 | 7.46 | **7.35** | 0.90 / 0.93 | 5.28 / 5.52 |

- **进程池 +14 % 稳态**（含各自的启动与数据加载则 +18 %）。另一块（负载 7.5 核）同向：7.03 vs 6.69（+5 %）。
- 原因写在数字里：两者都是"每 worker 一个 isolate"，区别是线程池共享同一个进程的 V8 worker 池
  （并行 scavenge 任务要排队），进程池各有各的。这与 `--single-threaded-gc` 的作用方向一致（§9），
  也解释了为什么线程池在 12 worker 时更快撞墙。
- 代价：进程池的启动更贵（8 进程 × 数据加载 ≈ 4.9 s 的错峰启动；线程池 ≈ 7.6 s，因为 12 个 worker
  同时解析数据会互相抢）。长跑取稳态用进程池，短测（<1 分钟）用线程池更省事。
- 12 worker 的进程池没测（时间预算），按 8 worker 的差值**外推**：8.1 × 1.14 ≈ **9.2 场/s**（标注为外推）。

## 5. Q3：worker 数曲线与拐点（e12，warmup 2，负载 4.1–5.1 核）

| worker | 总 场/s | 每 worker 场/s | 相对单核加速 |
|---|---|---|---|
| 1 | 1.154 | 1.154 | 1.00× |
| 4 | 4.00 | 1.00 | 3.47× |
| 8 | 6.61 | 0.83 | 5.73× |
| **12** | **8.09** | 0.67 | **7.01×** |
| 16 | 6.79 | 0.42 | 5.88× |
| 24 | 5.77 | 0.24 | 5.00× |

- **拐点 = 12 worker（7.0×）**。16 掉 16 %，24 掉 29 %。12 的重复测量：7.79 / 7.46（负载 2–3 核）、
  `env.mjs --bench` 7.53 → 平台值取 **7.5–8.1 场/s**（≈75–81 决策/s，FUNNY r0 每场 10 决策）。
- 每 worker 吞吐**一路下降**（1.15 → 1.00 → 0.83 → 0.67 → 0.42 → 0.24）：这是争用，不是"核不够"。
  拐点之后总量下降说明越过 12 以后加线程是**负收益**（争用 > 新增核）。
- 与 NOTES-env §4 的关系：那条"24 线程只能拿 ~10×"的说法太乐观——本轮 24 worker 相对单核只有 5.0×
  （那 10–11× 是把 12 worker 的 6.1–7.3 除以更低的单核 0.6–0.7 得到的）；但"12 是甜点、别开 24"的结论一致。
- 已知不可比项：本文的 12 worker 值（8.1）比 NOTES-env 窗口 A（6.1）高，比窗口 B（7.34）略高，
  是窗口负载差别 + 不含 obs/act，不是算法变化。

## 6. Q4：内存带宽 —— 真的受限吗（用数字说话）

**实测带宽**（`--suite mem --bytes 256 --passes 4`，每线程独立 256 MiB buffer 对，即 512 MiB 工作集/线程，
远超 36 MB L3；copy = `Float64Array.set`（memcpy），read = 8 累加器顺序求和，write = `fill`）。
窗口负载 1.3–1.6 核（较空）：

| 线程 | copy（读+写） | read | write | copy 占 89.6 GB/s 峰值 |
|---|---|---|---|---|
| 1 | 24.1 | 8.9 | 12.5 | 27 % |
| 2 | 42.9 | 17.8 | 22.3 | 48 % |
| 4 | 57.5 | 32.4 | 37.2 | 64 % |
| 8 | 62.2 | 50.7 | 46.9 | 69 % |
| 12 | **66.2** | 52.3 | 65.1 | 74 % |
| 16 | **70.0** | 52.9 | 70.6 | 78 % |

（同一测试在 11 核被占的窗口：单线程 21.3、12 线程 59.3 —— 后台负载能吃掉 10 % 带宽，这就是要交错测的原因。）

**workload 实际用掉多少带宽**（`--suite gca`，解析 `--trace-gc-nvp` 的 `allocated=` 求和）：

| 配置 | 每局新分配 | 每局 GC STW | STW 占比 | scavenge 次数/局 |
|---|---|---|---|---|
| solo:FUNNY r0 | **1.35–1.64 GiB** | 27–28 ms | **2.6–2.7 %** | 13–16 |
| solo:ABYSS r0 | 3.0 GiB | 52.5 ms | 2.2 % | 28 |
| solo:FUNNY r6 | 6.5 GiB | 92 ms | 1.4 % | 65 |

- 平台期（12 worker，每 worker 0.67 场/s）的**新分配写流量** = 0.67 × 1.35–1.64 GiB ≈ **0.9–1.1 GB/s / worker**，
  12 个 worker 合计 **11–13 GB/s**。这是实测 12 线程 copy 66 GB/s 的 **17–20 %**；就算每一行新写都要
  read-for-ownership（×2）= 34–40 %，仍然远没到顶。
- GC 存活对象拷贝是**噪声级**：每 130 ms 一次 scavenge，`new_space_survived` 只有 1–2 MB（存活率 <5 %），
  即 ~10 MB/s/worker。
- 12 worker 的 GC 全量：948 次 GC，STW 合计 3.53 s / 83.2 s worker 墙钟 = **4.2 %**（单次 3.7 ms，
  单 worker 时 2.0–2.5 ms——争用让每次 GC 也变慢了）；另有 2.4 s 并行 scavenge + 0.6 s 后台 GC 在别的核上跑（占 3.7 %）。
- **结论：不是 DRAM 带宽受限。** 12 worker 掉到每 worker 0.67 场的直接原因是**延迟**（每个 isolate 的活堆
  55–190 MB，远大于共享的 36 MB L3，指针追逐基本都走 DRAM）+ **GC/线程池争用**（4.2 % STW + 3.7 % 辅助线程 + 进程池比线程池快 14 %）。
- **诚实边界**：本机没有 MSR/性能计数器访问，我**没有**直接读到 LLC miss 数；"不是带宽受限"是
  "需求 vs 实测上限"的算术 + GC 计时 + 进程/线程对比三条证据的结论，不是 miss counter。
  如果谁要更硬的证据，需要 `Intel PCM` / `VTune` 一类的 LLC-miss 计数。

## 7. Q5：开 XMP 值不值（**预测**，不是实测）

事实部分：内存跑在 **5600 MT/s**（`Speed` 与 `ConfiguredClockSpeed` 都是 5600，两根 48 GB），
理论峰值 89.6 GB/s，实测 12 线程 copy 已到 66 GB/s（74 % 峰值）、16 线程 70 GB/s（78 %）。

**预测：不值。12 worker 最多 +5–8 %，1–4 worker 约 0。**

推理链和它依赖的假设（这是预测，逐条可驳）：

1. XMP（例如 5600 → 6400/7000，时序收紧）大约能把**可达带宽**提高 15–25 %（实测 copy 66 → 76–82 GB/s），
   **延迟**降 10–15 %。假设 A：带宽基本随频率线性、时序改善集中体现在延迟上。
2. 这套 workload 的带宽占用只有可达上限的 **17–20 %（保守算上 RFO 也 ≤40 %）**。
   假设 B：收益 ≈ 带宽提升 × 带宽占比。0.25 × 0.34 = **8.5 % 的上限**；按 17–20 % 算只有 4–5 %。
3. 它剩下的时间花在延迟上（活堆 ≫ L3），而延迟主要由内存频率/时序决定 → 这是唯一可能给到
   上限附近的部分，假设 C：延迟每降 10 %，这套 workload 的每场时间降 2–4 %（**未测**，无法验证）。
4. 台面：12 个 worker 若都能保持单核速度应是 12 × 1.154 ≈ 13.8 场/s，实测 8.1（每 worker −42 %）。
   这部分损失主要来自 GC 与线程池排队（进程池比线程池快 14 % 就是证据），换内存救不回来。

**要把它变成实测**：开 XMP 后重跑 `--suite threads --jobs 12 --episodes 12` 与 `--suite mem --bytes 256 --threads 12`，
两组数字一起看——如果 copy 升了 20 % 而场/s 只升 3 %，就坐实"不是带宽受限"。

## 8. Q6：后台常驻进程（空闲 CPU，10 s 采样）

| 进程 / 服务 | 状态 | 10 s 内 CPU 时间 |
|---|---|---|
| MuMuRemoteService / MuMuRemoteBackend / MumuRemoteHealthd | Running | **0.0 ms** |
| GameViewerService | Running | **0.0 ms** |
| RayLinkWatch | Running | **0.0 ms** |
| RayLinkService / ToDesk_Service | **Stopped** | 0 |
| 虚拟显示适配器 | 已装 4 个：MuMu / GameViewer / Meta / Todesk Virtual Display（+ RTX 4090） | 驱动不占用户态 CPU |
| 桌面栈合计：dwm 0.0 / explorer 62 ms / SearchHost 16 ms / 其余 0 | — | **78 ms / 10 s = 0.008 核（整机 0.0002 %）** |

**手感数字：全关掉拿回 0.00–0.01 核，对 12 worker 的 8 场/s 没有可测影响（<0.1 %）。**
它们真正的风险不是 CPU 而是显示链路/驱动（本节没测 GPU 侧，不作断言）。

## 9. Q7：Node / V8 旋钮（谁有用）

**单核**（P-only，8 局 + 2 warmup）：

| flags | 场/s | 相对基线 |
|---|---|---|
| 基线 | 1.155 | — |
| `--max-semi-space-size=64` | 1.150 | −0.4 % |
| `--max-semi-space-size=16` | 1.150 | −0.4 % |
| `--max-semi-space-size=4` | 1.135 | −1.7 % |
| `--max-old-space-size=8192` | 1.162 | +0.6 % |
| `--single-threaded-gc` | 1.147 | −0.7 % |

单核上**全部在 ±2 % 噪声带内**（符合 §6：GC STW 只占 2.6 %，最多也就省这么多）。

**12 worker（e8，同一块内负载 1.8–1.9 核，稳定）**：

| flags | 稳态场/s（rate_overlap） | 每 worker 场/s | 判读 |
|---|---|---|---|
| 基线（块首） | 7.58 | 0.63 | — |
| `--max-semi-space-size=64` | 7.69 | 0.64 | +1 %，噪声内 |
| `--max-semi-space-size=16` | 7.59 | 0.63 | 0 |
| `--single-threaded-gc` | 8.19 | 0.68 | 本块 +8 %，但交错复测时符号翻转（7.39→6.85、5.75→6.35）→ **不可信** |
| `--max-old-space-size=8192` | 8.11 | 0.68 | +7 %，只测了一次，**不可信**；单核无变化，机制上也说不通 |
| `--single-threaded` | **6.99** | 0.58 | **−9 %**，机制明确：scavenge 不能与 mutator 重叠 |

- 更早一轮（负载 11 核、每 worker 6 局）里 `--max-semi-space-size=64` 曾显示 +13 %；把每 worker 局数提到 12、
  并把基线/实验交错之后，这个收益就消失了。**结论：GC 旋钮没有可复现收益**，不要动它们；
  真要动就动"进程池"（§4）和"12 个 worker"（§5）。
- `--single-threaded-gc` 是本轮唯一有机制解释的候选（减少同一进程内多个 isolate 抢 V8 worker 池），
  但需要 ≥5 轮交错才能定符号，本轮没做到——**标记为未定**。

## 10. Q8：`_normalOpts` 的 `structuredClone`（只量化，未改文件）

`server/match/match/combat.js:51`：`const wave = preview ? structuredClone(this.wave) : this.wave;`。
preview 只在 `bot.js:2027`（rehearsal 候选的 BattleSpec）里为 true。用 `--suite hotspot` 在运行时包一层
`globalThis.structuredClone` 计数 + 计时（不改该文件；按"参数带 `spawns` 数组"识别 wave）：

| 配置 | 一局总 clone 次数 | 其中 wave clone（`_normalOpts`） | 每次 wave clone | wave clone 合计 | 占一局墙钟 | 每次 clone 的 spawns |
|---|---|---|---|---|---|---|
| rehearsal 0 | **0** | **0** | — | 0 ms | 0 % | — |
| rehearsal 6 | 2198–2550 | **90–91.5** | 0.13–0.16 ms | **12–14 ms** | **0.22–0.24 %** | 4.6–4.7 |

- rehearsal 6 下一局 **90 次**（= 9 个 prep × 每 prep 10 个候选 spec），每局 5.6–6.6 s，所以占总成本 **0.2 %**。
- 同一局里更大的 clone 来源是 `server/match/preview.js`（每局 ~2100–2450 次，约 20–34 ms/局，0.3–0.6 %），
  也远不到热点。
- 训练用 rehearsal 0 时，这条路径**一次都不会走**（表第一行）。**不值得为它改代码或改数据。**
  （按硬规则：没有修改 `server/**` 下任何文件，本项只是运行时计数器。）

## 11. 与 NOTES-env.md 的关系（一句更正）

- NOTES-env §4 把 12 worker 的 `6.1–7.3 场/s` 与"纯 CPU 18.8×"对比，得出"12 worker 饱和在 ~10–11×"。
  本轮的对照更清楚：**12 worker = 7.0× 单核**（8.09 / 1.154），24 worker = 5.0×。
  "24 线程只能拿 ~10×"应更正为 **~5×（相对同一窗口的单核）**；"12 是甜点，要更多吞吐再加一个进程池"这个结论不变。
- NOTES-env §4 的归因"分配/GC 与内存带宽"只对了一半：**GC 不是**（STW 2.6 %→4.2 %），
  **DRAM 带宽也不是**（需求 11–13 GB/s vs 上限 66 GB/s），是**延迟 + 每进程内多个 isolate 的 GC/线程池争用**，
  所以"进程池 +14 %"和"12 个 worker"才是对症的旋钮。

## 12. 复现命令

```bash
# 机器拓扑（逐逻辑 CPU 固定整数环；找 P/E 分界）
node tools/ai/rl/bench-throughput.mjs --suite rawcpu --iters 50000000

# Q1 单核 P vs E（三轮交错；0xFFFF = P 逻辑 0-15，0xFFFF0000 = E 逻辑 16-31）
node tools/ai/rl/bench-throughput.mjs --suite single --seeds 8 --warmup 2 --affinity 0xFFFFFFFF
node tools/ai/rl/bench-throughput.mjs --suite single --seeds 8 --warmup 2 --affinity 0xFFFF
node tools/ai/rl/bench-throughput.mjs --suite single --seeds 8 --warmup 2 --affinity 0xFFFF0000

# Q1/Q3 池层面（每 worker 必须 >=12 局，否则单局成本被起步开销拉高 40 %+）
node tools/ai/rl/bench-throughput.mjs --suite threads --jobs 12 --episodes 12 --warmup 2 --affinity 0xFFFF

# Q2 进程池 vs 线程池（同一块内交错跑两次）
node tools/ai/rl/bench-throughput.mjs --suite threads --jobs 8 --episodes 12 --warmup 2
node tools/ai/rl/bench-throughput.mjs --suite procs   --jobs 8 --episodes 12 --warmup 2

# Q4 带宽 + Q4/Q8 分配与 GC
node tools/ai/rl/bench-throughput.mjs --suite mem --bytes 256 --passes 4 --threads 1,2,4,8,12,16
node tools/ai/rl/bench-throughput.mjs --suite gca --episodes 6 --warmup 2 --rehearsal 0
node tools/ai/rl/bench-throughput.mjs --suite gca --episodes 3 --warmup 1 --rehearsal 6

# Q7 Node 旋钮（flags 放在 node 之后、脚本之前）
node --max-semi-space-size=64 tools/ai/rl/bench-throughput.mjs --suite threads --jobs 12 --episodes 12 --warmup 2

# Q8 分配热点
node tools/ai/rl/bench-throughput.mjs --suite hotspot --episodes 6 --warmup 2 --rehearsal 0,6
```

每个 suite 都会打印 `# suite=... affinity=... execArgv=...` 头，`--json` 让每行额外输出一条可解析的 JSON。
`--affinity` 通过 PowerShell 设置并**回读**掩码（回读值写在每一行里），所以一行结果永远能自己说明它跑在哪些核上。
