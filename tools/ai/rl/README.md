# AI RL 项目地图与整理说明

> 盘点基线：`feat/ai-rl`，`e8023b22`。这份文档先回答“东西在哪、哪些还在用、哪些被忽略、哪些别混用”，不搬文件、不删数据。
> 旧的 `PROGRESS.md`、`DESIGN-refactor.md` 和各个 `NOTES-*.md` 主要是历史研究记录，不能直接当作当前主线状态。

## 1. 先看结论

当前真正的主线是：

```text
人类录制/固定启发式状态生成
        ↓
状态池（human / heuristic-clear / heuristic-clear-granted）
        ↓
布局策略（Encoder + 选择头 + 位置/方向头）
        ↓
BC / selection-static / position-only / full RL 训练
        ↓
真实 exact-replay 评估 + 浏览器截图
```

三条最容易混淆的结论：

1. **`heuristic-clear` / `heuristic-clear-granted` 都不是人类教师数据**，`notForBC=true`，里面的 `heuristicLayout` / `heuristicSelected` 只是轨迹元信息，不能当 human/teacher 标签做模仿。
2. **NORMAL 与 ABYSS 不混**。ABYSS 只有 9 张图；`m01` 只在 NORMAL 难度池出现。
3. **完整三步（选人+位置+方向）、固定选人的位置-only、选择头-only 是三种不同实验**，结果不能互相冒充进步。
   - `selection-static-*` 只训练选择头，位置/方向完全没变；
   - `position-only-*` 固定 `heuristicSelected`，只训练位置/方向；
   - `rl_global` / 旧 floor RL 才是完整三步或带选择头的 RL。

## 2. 目录入口

| 位置 | 作用 | 状态 |
|---|---|---|
| `tools/ai/rl/README.md` | 本文件：项目地图/清理说明 | 当前 |
| `tools/ai/rl/layout_min/` | 当前布局策略的 worker、回放、观测、奖励工具 | **当前主线**（名字带 min 是历史） |
| `tools/ai/rl/layout_min/py/` | 当前 Python 训练/推理/远程脚本，也混有旧脚本 | 当前与历史混放 |
| `tools/ai/rl/lab/` | 固定 `ai-arm`、引擎驱动、回放辅助 | 当前，状态生成核心 |
| `tools/ai/rl/out/` | 数据池、权重、日志、评估、截图、旧实验 | **完全 ignored，约 2.5GB / 6280 文件** |
| `tools/ai/rl/PROGRESS.md` | 旧的“候选布局打分器”方向记录，已证否 | 历史 |
| `tools/ai/rl/NOTES-*.md` | 旧实验/设计笔记，混合多代方案 | 历史，按需查 |
| `tools/ai/rl/DESIGN-refactor.md` | 旧的重构设计 | 历史 |
| `tools/ai/rl/layout_min/NOTES-layout-min.md` | `layout_min` 早期 RL 说明，很多旧实验结论 | 历史，当前实现看脚本 |
| `.dsh/` | 本地 commit 规范等，已被 `.git/info/exclude` 忽略 | 本机，不入库 |

### `layout_min/` 当前核心文件

- `serve_min.mjs`：人类状态/录制的精简 worker；回放到 PREP，真实 rollout；返回 bond/underfill/selected/target 等。
- `serve_clear.mjs`：固定启发式通关状态 worker，支持 `dataset=heuristic-clear-abyss`、`heuristic-granted`；带前缀缓存。
- `remote_pool_server.mjs`：远程 A 端 worker 入口，按 dataset spawn serve_min/serve_clear。
- `clear_replay.mjs`：固定 ai-arm 的精确回放、布局替换、grants 注入、前缀快照会话、缓存。
- `state_snapshot.mjs`：缓存用的原地快照/恢复，保持 Match/PlayerState/scheduler 对象身份。
- `bond_reward.mjs`：全盟约静态分，所有 active 盟约（含协防 emptyShip）都计分，原始分归一上限 1000。
- `operator_quantify.mjs` / `enemy_quantify.mjs` / `map_quantify.mjs`：观测量化特征与报告。
- `teacher-overrides.json`：人类布局台 accepted override；影响人类教师状态。
- `make_worker_artifact.py`：给 A 端打包/依赖清单的脚本。

### `layout_min/py/` 当前与旧脚本

**当前主线：**

- `min_env.py`：MinPool / 远程 worker 客户端；dataset 透传。
- `min_model.py` / `global_model.py`：策略网络与特征/布局解码。
- `bc_min.py`：人类 BC 训练、oracle-selection 评估。
- `selection_static.py`：只训练 `group_count_head`，静态 underfill+bond 奖励。
- `position_only_rl.py`：固定 selected UID，只训练 `pos_unit/pos_tile/dir_head`。
- `rl_global.py`：完整三步 RL；支持 dataset、anchor=0 时跳过 BC/CE、clear eval。
- `reverse_broker.py` / `reverse_worker_daemon.py`：B↔A 反向连接。
- `eval_min.py`：旧/基础评估入口，仍在。
- `inspect_policy.py`、`generalize_min.py`、`sel_bc.py`：辅助/历史训练脚本，先查清再复用。
- `mix_train.py`、`unit_test_kongxian.py`：混合训练/专项测试历史代码，非当前默认主线。

### `tools/ai/rl/` 顶层旧工具

这些大多服务更早的“候选打分器/重放/布局台”研究，不是当前布局策略主线：

- `bot-unit-score.mjs`、`unit-score-v0.mjs`、`run-unit-score-ab.mjs`、`unit-score-*`：旧/并存策略组件；`bot-unit-score.mjs` 仍被当前 ai-arm/unit-score 臂依赖（不要随意删）。
- `ai-worst-queue.mjs`、`layout-lab*.mjs`、`browser-recorder*.mjs`、`human-recorder*.mjs`：状态/录制/布局台工具。
- `layout-lab-ai-queue-match.mjs`：支持 `grants` 与 `displayLayout` 后，可以做真实浏览器截图队列。
- `out/models`、`rl-layout`、`heuristic-teacher`、`coop-teacher` 等旧方向：见数据/归档表。
- 大量 `NOTES-*`、selftest、旧日志：历史，不作为当前结论。

## 3. 数据池：谁是谁

### 人类教师（稀缺、最高质量）

- 原始录制：`out/browser-recorder/`（约 143MB，113 个有效录制/attempt 文件；多 seed 多局）。
- 训练/评估缓存：`out/layout-min/human-states-head-fa56e4aa.json`（约 2.7MB，117 个 R5–R13 状态）。
- 来源：13 个可用人类 seed；`1085/1086` 目录没有有效 `g.ready`，不能算有效样本。
- 严格 held-out：**1492、1483、1338**，各 R5–R13 共 **27 状态**；不能训练、不能调参。
- 内部 human val：seed 1011/1025/1041 共 27 状态；BC 基座见过这些 seed，**不是干净泛化集**，只能内部监控。
- 人类教师基线（heldout 27）：3 漏 / 24 zero；强基线。

### `heuristic-clear`（自然固定启发式通关池）

- 主文件：`out/heuristic-clear/cleared-states-r5-r13.jsonl`（**被强制 tracked**，A端 git clone 也有）。
- ABYSS：497 seeds 中 7 胜（1.41%），63 个 R5–R13 状态；7 个 seed：1055、1083、1168、1222、1348、1432、1476。
- NORMAL：`out/heuristic-clear/normal/`，282/497 胜，约 2538 个 R5–R13 状态，**难度不同，不得混入 ABYSS**。
- 性质：固定 `unit-score-chess + lethaniaShip` 的真实通关轨迹；**低质量基线/状态池，不是 BC 教师，不能把它的买人当高质量策略**。
- 生成器：`out/heuristic-clear/` 下 clear 脚本；固定策略定义在 `tools/ai/rl/lab/ai-arm.mjs`。
- 自然 ABYSS 通关地图：m02/m03/m06/m10（4/9）；granted 批次额外覆盖 m04（合计5/9）。

### `heuristic-clear-granted`（补手牌的固定启发式，当前重点）

- **实际目录是 `out/heuristic-clear-granted/`，不是 `out/heuristic-granted/`**；脚本/以前的提示里出现过错误简称。
- 主文件：`out/heuristic-clear-granted/cleared-states-r5-r13.jsonl`（135 状态，非 tracked/ignored）。
- 小批量：18 seeds × 9 variants = 162 attempts，15 胜（9.26%）；15 个通关局 × 14 回合 = 210 全回合，R5–R13 = 135 状态。
- 对比：自然 fixed ai-arm 在这 18 seeds 是 0/18；grant 明显改善进程，但仍是合成补发池。
- 发牌：T3/T4/T5 在 R6/R9/R11 的 roundNode，通过 `ps.acquireChess(..., {source:'heuristic-grant'})`；**已在 hand/board/temp 拥有即跳过**（`skippedExisting`）。
- 变体：T3 空弦/卡涅利安；T4 霍尔海雅/艾雅法拉/两者；T5 纯烬艾雅法拉/薇薇安娜/艾雅法拉/组合。
- 字段：`source='heuristic-granted'`，`usage='rl-clear-state-pool'`，`notForBC=true`；`heuristicLayout`/`heuristicSelected` 仅轨迹元信息。
- `out/heuristic-clear-granted/shop-tier/`：按商店升阶触发的对照池（4/162 胜），只作对照。
- 当前验证：选择头静态训练用了它；完整三步/position-only 仍远落后启发式；不能把它当泛化证明。

### 已弃用/容易误用的数据

| 位置 | 内容 | 处理 |
|---|---|---|
| `out/heuristic-teacher/` | 旧 plain legacy/动态 focus 的 teacher 数据，方向错误；README 明确 deprecated | **不要用于当前 BC/RL**，归档候选 |
| `out/heuristic-teacher/trainable-states-r5-r13.jsonl` | 旧 trainable 池，约 368 states/58 seeds | 仅历史 |
| `out/coop-teacher/` | 双人教学/导入研究数据 | 历史归档候选 |
| `out/coop1-abyss-v2/`（约 913MB） | 早期候选/重放大规模数据 | 归档候选，不删直到确认 |
| `out/coop1-abyss/`、`out/abyss/`、`out/wide-pool/`、`out/wide-pool-reeval/`、`out/models/` | 旧候选打分/ranker/listwise/搜索方向 | 历史归档候选 |
| `out/rl-layout/` | 早期最小 RL 原型 | 历史；当前是 `layout_min` |
| `out/_probe/`、`out/*-smoke/`、`out/*-selftest/` | 探测/测试 | 可压缩/归档 |
| `out/layout-min/worker-smoke/` | worker 测试时复制的整份仓库（含 NOTES/server 等） | **不是源码，不要编辑**；归档候选 |

### 旧输出中的主要权重（都在 ignored out 下）

- **BC 基座/人类初始化**：`out/layout-min/bc-global-all117-skillfix-v3.pt`（约 0.7MB；还有 -base/-base2/-eval 变体）。
- **选择头静态**：
  - `selection-static-v1-best.pt`（epoch75）
  - `selection-static-v2-best.pt`（epoch175，推荐最佳）
  - final epoch600/过拟合文件不要用。
- **位置-only**：
  - `position-only-v1-best.pt`（iter22，推荐）
  - `position-only-v1.pt`（iter36，过拟合，不要用）
- **旧 floor/full RL**：`rl-global-all117-floor-v1/v2/v3-best.pt`、`rl-global-clear-abyss-v1-best.pt` 等；目前未超过 BC/不能证明泛化，保留作历史对照。
- `out/models/` 下 `ranker-*`、`listwise-*`：另一条旧“候选评分/排序”路线，不是当前布局策略。

> 所有权重都不在 git 中；`tools/ai/rl/out/` 只强制 tracked 两个文件：
> `out/heuristic-clear/cleared-states-r5-r13.jsonl` 和 `out/unit-score-integration/model.json`。
> 其余权重/数据/日志只在当前机器（或A本机手工复制）里，git pull 不会带到A。

## 4. 被忽略（ignored）的东西

规则：

- `tools/ai/rl/.gitignore`：
  ```text
  out/
  __pycache__/
  *.pyc
  ```
- 仓库根的忽略还包含 `/out/`、`test/e2e/out/` 等；`public/assets` 不入库。
- 已强制 tracked 的 out 文件只有上面两个；`git status --ignored` 才能看到被忽略内容。

当前 `out/` 盘点（约 **2.5GB / 6280 文件**，会随实验增加）：

| 目录 | 大小（约） | 建议 |
|---|---:|---|
| `out/layout-min/` | 435MB / 1268 文件 | **当前工作区**：保留 best/关键评估/配置；旧 `_` 探测、旧 RL 日志、`worker-smoke` 归档候选 |
| `out/heuristic-clear/` | 398MB / 3063 文件 | 保留 `cleared-states-r5-r13.jsonl`、eval 中当前结果；attempts/logs 可归归档 |
| `out/heuristic-clear-granted/` | 49MB / 775 文件 | **当前重点**：保留主池、summary、verify、README；shop-tier 留对照 |
| `out/browser-recorder/` | 143MB / 113 文件 | 人类录制源，保留；A端 clone 没有，需复制 |
| `out/coop1-abyss-v2/` | **913MB** | 旧大批量数据，归档/压缩候选 |
| `out/models/` | 265MB | 旧 ranker/listwise，归档候选 |
| `out/heuristic-teacher/` | 34MB | 已弃用方向，归档候选 |
| `out/coop1-abyss/` | 40MB | 旧数据，归档候选 |
| `out/wide-pool*/` | 约 48MB | 旧候选实验，归档候选 |
| `out/layout-lab/` | 0.5MB | 当前截图/队列调试可保留 |
| 其它 `*-smoke` / `_probe` / `selftest` | 零散 | 可归档/删除候选，先确认无引用 |

**不要先直接删。** 这些 out 数据和权重是当前唯一副本，先做清单/校验/移动归档；是否删除由用户确认。

## 5. 本机外部环境（不在仓库里）

- Python 环境：`D:\project\html\.venvs\sp-rl\Scripts\python.exe`（torch/CUDA，用户本机）。
- 远程 A 笔记本：`C:\stronghold-rl-git`（git clone，branch feat/ai-rl）；A 的 `out/browser-recorder` 是从旧 zip 复制，clone 不会自带。
- A/B 通信端口（会随进程变化，不写死 PID）：
  - B bridge 约 47850 / HTTP 47851 / broker 47852 → 本地 9322；
  - A remote_pool_server 9321 / reverse daemon 16 条连接。
- A 端 `serve_clear` 当前支持 `dataset=heuristic-clear-abyss`；A 端暂时没有 granted dataset（granted 评估/训练在 B 本地 cached replay）。
- 这些路径/端口只属于本机 setup，不要写进项目运行逻辑或新数据 schema 的必需字段。

## 6. 当前实验结论（避免误读）

### 已确认

- 人类教师 heldout 27：3 漏/24 zero；BC v3：161 漏/11 zero；远未泛化。
- 自然 fixed ai-arm ABYSS：7/497 胜（1.41%），63 状态；低质量基线。
- granted 小批量：15/162 胜（9.26%），135 状态，5/9 ABYSS 图；不是自然分布。
- **固定同一 selected UID** 的真实位置对比：
  - granted 135：启发式 149/88 vs 模型 293/79（+144 leaks）；
  - clear 63：41/52 vs 125/47（+84 leaks）；
  - human heldout 27：3/24 vs 78/15（+75 leaks）；
  - human val 27：1/26 vs 1/26（旧 seed 已见过，非干净泛化）。
  → 位置/方向是独立主因；选择头差异在完整三步中额外贡献一部分。
- `selection-static-v2-best`：只动选择头，位置/方向不变。granted/clear 完整三步有改善，但 human heldout 无改善。
- `position-only-v1-best`：只动位置/方向（11,860参数），固定 heuristicSelected；granted全部 293→274漏、zero79→82，granted val 73→68；clear val 23→24；human heldout 78→81；**小幅局部改善，泛化仍未解决**。
- `position-only-v1` final iter36 过拟合，不要用；用 `-best.pt`。
- 最近没有训练/评估进程；A端已更新到 `0b8e32d0`（已含性能缓存与数据集字段；仅比当前B少新增的position-only训练脚本）。

### 当前建议的下一步（文档层面）

1. 先整理数据和输出目录，再在大数据量上重训；不要在135个小池上继续调参。
2. 位置-only、选择头、完整三步分别报告；固定选人的对比表保留。
3. heldout 1492/1483/1338 只读；NORMAL 单独课程；granted 标清来源。

## 7. 建议的整理/重构顺序（非破坏式）

### Phase 0（已完成）

- 新增本 README：入口、数据、权重、忽略、历史、坑、清理顺序。

### Phase 1：只做清单，不移动

- 生成 `out/` 清单：路径、大小、mtime、是否被引用、sha256（至少当前权重/主池）。
- 给每个数据池写短 README：来源、种子、状态数、难度、是否 notForBC、生成脚本、验证结果。
- 把“当前主线/对照/历史/弃用”标签写进清单；本 README 的表格作为初稿。

### Phase 2：归档旧 out（先移动后压缩，不直接删）

建议目标结构：

```text
tools/ai/rl/out/
  current/                 # 仅当前候选 best/核心 eval/主数据入口
  experiments/<name>/      # 每次实验 config + metrics + best/final + log
  data/human/              # human states/cache/recordings（或软链）
  data/heuristic-clear/    # ABYSS/NORMAL 分开放
  data/heuristic-granted/  # granted 主池
  archive/                 # 旧 ranker/listwise/coop-teacher/deprecated/old probe
```

优先归档候选（必须用户确认/校验引用后）：

- `out/coop1-abyss-v2/`（913MB）
- `out/models/`（265MB 旧候选评分）
- `out/heuristic-teacher/`（34MB 已弃用方向）
- `out/coop1-abyss/`、`out/abyss/`、`out/wide-pool*`、`out/_probe/`
- `out/layout-min/worker-smoke/` 及大量 `_` 探测、旧 `min-rl-*` 大日志/权重
- `out/heuristic-clear` 的 attempts/logs（保留 `cleared-states-r5-r13.jsonl` 与当前 eval）

保留/隔离：

- 人类录制 `browser-recorder`、human states；
- heuristic-clear ABYSS 主状态与当前 eval；
- heuristic-clear-granted 主状态/summary/verify；
- 当前 BC/selection-v2/position-only best；
- layout-lab 截图/队列调试产出。

### Phase 3：整理代码（先加 wrapper，后移动）

当前 `layout_min/py` 同时放模型、训练、评估、旧实验、远程进程。建议按职责拆，但**不要同时改路径和逻辑**：

```text
tools/ai/rl/
  core/          # env/obs/model/shared features
  train/         # bc, selection_static, position_only_rl, rl_global
  workers/       # serve_min, serve_clear, remote broker/daemon
  datasets/      # state generators + schema
  tools/         # layout-lab, recorder, screenshots
  legacy/        # mix_train, old min_*/bc-min/ranker/listwise research
```

过渡办法：保留旧路径的薄 wrapper（import 新实现），先迁移脚本参数/日志目录，最后确认没有引用再移动旧文件。当前不要为了让名字好看重命名 `layout_min` 而破坏 A端路径。

### Phase 4：统一实验输出规范

以后每次训练只产出：

```text
out/experiments/<name>/
  config.json       # commit, data seed/source, command, reward args, split
  metrics.json      # history, best iter, val by source
  best.pt / final.pt
  eval/             # fixed-selection / full-three-step / heldout摘要
  train.log
```

并在 `out/experiments/INDEX.md` 只维护一行一个当前结论/best。禁止再把结果散落在 `out/layout-min` 顶层用 `_` 前缀混放。

### Phase 5：确认后清理

- 在 sha256/清单/引用确认后，删除/压缩 `archive/` 中旧大文件；
- 任何“删除权重/数据集”都要用户确认；当前不自动删。

## 8. 常见坑（给下一个代理）

- 看到 `heuristicLayout` 不要叫它 human/teacher；granted/clear 里都是轨迹元信息。
- `heuristic-clear-granted` 不要写成 `heuristic-granted` 目录；报告中的简称常与真实路径不一致。
- `selection-static` 只改选择头；`position-only` 固定`heuristicSelected`；两者不能混合对比。
- 固定选人后 underfill/bond 相等，是正常的；位置-only reward 不计 bond/选择。
- 不要用 final checkpoint 代替 best；很多 final 明显过拟合。
- `out/models` 是旧候选评分 ranker，不是当前布局策略；`out/rl-layout` 是更早 RL。
- `out/layout-min/worker-smoke` 是复制出来的 worker repo，不是源码。
- A端 clone 不包含 ignored 数据；A需要人工复制 browser-recorder；granted 数据目前只在B。
- 读取大目录先看 `README.md` / `summary.json` / 本文件，不要直接翻 6000 个 log。

## 9. 最短入口

- **看当前主线代码**：`tools/ai/rl/layout_min/` + `tools/ai/rl/layout_min/py/`。
- **看当前数据/权重**：`out/layout-min/`、`out/heuristic-clear/`、`out/heuristic-clear-granted/`、`out/browser-recorder/`。
- **看历史/弃用**：`out/models/`、`out/heuristic-teacher/`、`out/coop1-abyss-v2/`、`out/rl-layout/`。
- **看真实UI**：`out/layout-min/browser-shot-*.png` / `out/layout-min/sel-v2-*.png`。
- **看当前实验摘要**：
  - `out/layout-min/eval-selection-static-v2-summary.json`
  - `out/layout-min/eval-position-only-v1-summary.json`
  - `out/heuristic-clear-granted/summary.json`
  - `out/heuristic-clear/summary.json`
