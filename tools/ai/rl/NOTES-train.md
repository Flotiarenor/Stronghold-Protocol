# RL 训练栈：环境、实测数字、训练时间估算

本 lane 只交付 `tools/ai/rl/py/` 下的四个 Python 文件和本文档；没有改动仓库里任何既有文件。
吞吐/显存数字来自 `smoke.py` 自造的合成数据（真数据由别的 lane 产出，见 §9 的抽查）。

## 1. 环境怎么建的

系统 Python 是 3.15，但 torch 的 CUDA 轮子以 3.12 为基准最稳，所以用 uv 建 3.12 虚拟环境。
本机已有 CPython 3.12.6，`uv venv` 直接复用它（没有就先 `uv python install 3.12`）：

```powershell
uv venv --python 3.12 D:\project\html\.venvs\sp-rl
uv pip install --python D:\project\html\.venvs\sp-rl\Scripts\python.exe `
  --index-url https://download.pytorch.org/whl/cu128 torch
uv pip install --python D:\project\html\.venvs\sp-rl\Scripts\python.exe numpy
```

- venv **放在仓库外**（`D:\project\html\.venvs\sp-rl`）：本 lane 的硬规则是只新建
  `tools/ai/rl/py/**` 与本文档，所以不往仓库里放 `.venv`（`.gitignore` 其实也忽略 `.venv*/`）。
- torch 轮子 2.6 GiB，下载约 4 分钟。
- 实测装出来：`torch 2.11.0+cu128`、CUDA build 12.8、`numpy 2.5.5`。
- 显卡：RTX 4090 24564 MiB，驱动 616.92，compute capability (8, 9)；cu128 轮子开箱可用，
  不需要另装 CUDA Toolkit。

装完的验证（必须过，否则后面所有数字都不算数）：

```powershell
D:\project\html\.venvs\sp-rl\Scripts\python.exe -c "import torch; print(torch.__version__, torch.cuda.is_available(), torch.version.cuda, torch.cuda.get_device_name(0)); x=torch.randn(2048,2048,device='cuda'); y=(x@x).relu().sum(); torch.cuda.synchronize(); print(torch.cuda.get_device_capability(0), float(y))"
```

本次实测：`2.11.0+cu128 True 12.8 NVIDIA GeForce RTX 4090`，capability `(8, 9)`，
2048×2048 矩阵乘加前向得 `75724256.0`，分配 24.1 MiB —— 4090 在工作。

## 2. 交付物与职责

| 文件 | 作用 |
| --- | --- |
| `py/model.py` | 实体记录 Transformer 编码器（默认 6 层 / 256 宽 / 4 头 / pre-norm）+ 候选打分器 + policy / value / aux 三头；`python model.py` 直接打印三档参数量 |
| `py/supervised.py` | JSONL 流式读、局面→实体记录适配器、候选效用与标签、Bradley-Terry 排序损失 + 单边 hinge、按 `matchSeed` 切分、多进程数据供给、`--self-test`（CPU 自洽） |
| `py/export.py` | 权重导出成 JS 可前向的 JSON+base64，给出 f32 / f16 / int8 体积与回读误差 |
| `py/smoke.py` | 合成数据 → 训练 → 验证 → 导出全链路，打印 samples/s、每 epoch 耗时、显存峰值 |

参数量（`python model.py` 实测）：

| preset | 结构 | 参数量 |
| --- | --- | --- |
| `3m` | d=192, 6 层, 4 头 | 3,193,541 |
| `default`（spec 默认） | d=256, 6 层, 4 头 | 5,601,541 |
| `10m` | d=320, 7 层, 8 头 | 9,914,245 |

## 3. 实测吞吐与显存

合成数据形状（`smoke.py`，`--matches 8000 --rounds 3`）：24,000 行 / 174.5 MiB（每行 ~7.6 KiB），
每局 3 轮，每行 72-90 条实体记录、2-10 个候选、其中约 25% 是 `complete=false`；
按 `matchSeed` 切分后 train=20,325 / val=3,675。
训练口径：fp16 autocast + GradScaler + TF32、AdamW、batch 64、6 个数据进程、2 个 epoch。

| preset | 参数量 | ms/step (bs=64) | 纯计算 samples/s | 端到端 samples/s（含读 JSONL） | 显存峰值 allocated / reserved | epoch 耗时 |
| --- | --- | --- | --- | --- | --- | --- |
| `3m` | 3.19 M | 33.2 | 1,930 | 953 | 486 MiB / 620 MiB | 18.8 s、21.3 s |
| `10m` | 9.91 M | 34.1 | 1,878 | 1,165 | 965 MiB / 1,210 MiB | 23.4 s、17.4 s |

- 「纯计算」= batch 预置显存后反复前向+反向（`smoke.py --bench-batches`），不含数据管道；
  「端到端」= 真实训练循环，含 JSONL 解析、collate、H2D。epoch 0 还包含 6 个数据进程的
  spawn 启动（每个都要 import torch），所以看 epoch 1 更接近稳态。
- 显存只用了不到 1.3 GiB / 24 GiB：模型很小，瓶颈在算力和数据管道，不在显存。
  要压榨 4090 应该加大 batch 而不是加层。
- batch 越大越划算（独立进程、预热后测的纯计算）：

| preset | bs=64 | bs=128 | bs=256 |
| --- | --- | --- | --- |
| `3m` | 1,322 | 2,711 | 4,939 |
| `10m` | 1,446 | 2,412 | 2,999 |

  正式训练建议 `--batch-size 128`（3M 档可到 256）；smoke 默认 64 只是为了和显存口径对齐。
- **数字有波动**：同一配置重复 4 次，`3m@bs128` 2,643–3,050（中位 2,665），
  `10m@bs128` 2,273–2,544（中位 2,418）。这台机器上还并行跑着别的 lane 的活，跨进程的
  热身状态也影响 boost 频率，跨次比较按 ±20-40% 读，别抠小数点。
- 两个 preset 的端到端数字互相接近（953 vs 1,165 samples/s）也印证了瓶颈不在 GPU：
  同一台机器上 3m 那一轮刚好赶在更忙的时候。

CPU 自测（`python supervised.py --self-test`，d=48/2 层小模型，600 行合成数据，3 epoch）：
loss 1.057 → 0.701，验证集 pair 准确率 0.897，CPU 上 960-1,160 samples/s。
这是唯一一条**不依赖 GPU、也不依赖别人数据**的回归测试（脚本里带断言：损失必须下降、
验证排序必须好于随机）。

## 4. 1e6 / 1e7 / 1e8 样本的训练时间估算

按「一遍数据 = 1 个 epoch」外推（纯计算是乐观下界，端到端是当前实现的真实速度）：

| preset | 口径 | 1e6 | 1e7 | 1e8 |
| --- | --- | --- | --- | --- |
| `3m` | 纯计算 1,930 sps | 0.14 h | 1.44 h | 14.4 h |
| `3m` | 端到端 953 sps | 0.29 h | 2.9 h | 29 h |
| `10m` | 纯计算 1,878 sps | 0.15 h | 1.48 h | 14.8 h |
| `10m` | 端到端 1,165 sps | 0.24 h | 2.4 h | 24 h |

结论：**1e7 量级在单张 4090 上是「几小时」的事**（1.4-2.9 h），第一阶段完全不需要多卡；
1e8 才值得认真做数据管道（现在 8 个 worker 能供到 4,300 samples/s，那时瓶颈回到算力和
数据量本身）。上表不含验证集前向（按 `--val-frac` 另加 15-30%），也不含多 epoch ——
若跑 3 个 epoch 就乘 3。

## 5. 数据管道的坑（实测记录，改前 → 改后）

真数据接入时同样的坑会再来一遍，所以留档：

1. **逐元素建张量**：`collate` 里 `t[i, j] = torch.tensor(...)` 每批建几千个小张量，
   310 ms/batch → 先攒 Python list 一次转换，15.7 ms。
2. **记录用 numpy 而不是 dataclass 对象**：`Sample` 的记录从 `list[Record]` 改成
   `(kind int64[N], feats float32[N,F], uid int64[N])` 后，collate 变成整段向量化拷贝
   （15.7 ms → 1.2 ms/batch）；也让跨进程传样本按字节 pickle（对象图会慢十倍）。
   **并行化前必须先把样本换成数组**：先用「每记录一个对象」的形状试多进程，
   6 进程只从 414 涨到 629 samples/s，全被 IPC 吃掉了。
3. **数值提取里别拼路径字符串、别做多余 `float()`**：一行跑上千条记录 × 近十个字段，
   `"prefix." + key` 占这一层 20%+，改后单线程 build 从 698 → 1,940 samples/s。
4. **线程池没用**：CPython 的 GIL 让 prefetch 线程只把 414 → 439 samples/s。要并行只能用
   进程（`mp_iter_samples`，spawn，顺序保持确定）。
5. **多进程参数比进程数更重要**：`chunk_lines=512, depth=6` 时 4 进程只有 805 samples/s；
   改成 `chunk_lines=128, depth>=2×workers` 后 4 进程 2,440、8 进程 4,325 samples/s。
   块太大时主进程在串行反序列化，worker 反而闲着。
6. 仍然剩下的开销：主进程还要做 shuffle buffer + collate + H2D。真上 1e8 时单文件 100+ GiB，
   应先把 JSONL 落成 memmap 的紧凑二进制（解析费只付一次，之后每 epoch 只读二进制）。

## 6. 导出给 JS：体积对比

`python export.py --ckpt <ckpt> --out out/rl-export` 写 `model.f32.json` / `model.f16.json` /
`model.int8.json`（JSON + base64 小端张量，附一页 `compute` 说明精确口径：LN eps、GELU 用精确
erf、sdpa 缩放、padding 语义、refs 池化方式、`y = x @ W.T + b` 的 matmul 约定）。

| preset | f32 张量 / 文件 | f16 张量 / 文件 | int8 张量 / 文件 |
| --- | --- | --- | --- |
| `3m` | 12.2 MiB / 16.3 MiB (100%) | 6.1 MiB / 8.2 MiB (50.3%) | 3.1 MiB / 4.2 MiB (25.8%) |
| `10m` | 37.8 MiB / 50.4 MiB (100%) | 19.0 MiB / 25.3 MiB (50.2%) | 9.6 MiB / 12.9 MiB (25.5%) |

- base64 比裸二进制大 33%，所以两个数都报；要省带宽就改 `.bin` + 一个 JSON 头。
- int8 是**按输出行**（`axis=0`）对称量化，bias / LayerNorm 参数保留 f32（占比极小）。
- 回读误差（随机输入下 policy 分数的相对 L2，基准 f32）：f16 约 `3-5e-4`，int8 约 `9e-3`
  （两次实测 3.3e-4 / 8.6e-3 与 5.1e-4 / 9.6e-3，随初始化不同）。
  f16 可直接用；int8 建议只用于浏览器侧，Node 自对弈用 f16。
- 3M 模型的 f16 导出 8.2 MiB，对网页首屏仍偏大；真上浏览器前应裁掉推理用不到的 aux 头
  并做逐层量化，这一版先不优化。

## 7. 标签规格的缺口（需要数据 lane 补）

按影响从大到小。第 1 条是**实测发现的硬问题**，不修就没有排序监督信号：

1. **候选的 outcome 字段不是「这个候选的结果」**。抽查别的 lane 产出的
   `tools/ai/rl/out/*.jsonl`：180 行里 150 行（83%）、70 行里 55 行（79%）的候选
   `(leaks, leaderDmg, kills)` **完全相同**，而候选的 `units` 100% 不同。
   也就是说同一行里多个候选共享一份模拟结果，候选之间没有可学的偏好 ——
   现在 pairwise 损失在这些行上是空的（只有 9/56 与 23/153 的样本还有可比的对）。
   需要：每个候选独立模拟，或明确「这些字段是本轮实际结果、不是候选结果」，
   并把候选的选择信息用别的字段（`chosen` / `planHash`）表达。
2. **没有「实际执行了哪个候选」**。辅助头（预测本轮结果）只能用代理口径：默认取所有
   `complete` 候选的均值（`aux_from` 可切 `best` / `none`）。建议加
   `chosen: <candidateIndex>` 或 `result: {leaks, leaderDmg, kills}`（本轮真实结果）。
3. **value 标签与排序标签不在同一层级**。`winner` 是整局结果、`seat` 是座位，而候选打分
   是逐轮决策；用「3 轮之后的整局胜负」当某一轮的 value 标签噪声很大。建议每行加
   `roundWinner` / `matchOver`，或确认 value 就该按局训练。
4. **`complete=false` 缺「为什么截断」和「截断到哪」**。现在只按「观测值是下界」处理
   （从 pairwise 剔除 + 单边 hinge）。若能给 `stoppedReason`（超时/步数上限/崩溃）和
   `progress`（tick 进度或已模拟步数比例），就能做成生存/删失回归，标签利用率高得多。
5. **候选 `units` 不足以描述方案**。`[[uid,row,col,dir],...]` 只表达「谁在哪朝哪」，而一回合
   的决策常还包括买/卖/升级/技能顺序；两个在这些维度不同的方案编码后完全相同。
   建议加 `actions: [...]` 或至少 `planHash`。
6. **效用函数没定义**。`leaks / leaderDmg / kills` 怎么加权、谁好谁坏是建模假设
   （`UTILITY_W = {leaks:-1.0, leaderDmg:+0.1, kills:+0.3}`，见 `supervised.py`）。
   尤其 `leaderDmg` 的方向（打对面 leader 还是自己 leader 受伤）必须先确定，否则符号会错。
7. **字段量纲没有约定**。真数据实测 `leaderDmg` 跨 0 .. 2.1e6、`kills` 1 .. 115、`leaks` 0 .. 4：
   第一版按线性加权写，utility 最大到 2.6e3，真数据上排序损失直接炸到 40+。现在每个分量
   先过 `sign(x)*log1p(|x|)/2` 再加权（区间 ±6），utility 实测落在 -0.13 .. 0.52。
   如果规格能给定各字段的取值范围/分位数，就该换成固定归一化。
8. **`state` 没有 schema 版本，也没有阵营映射**。没有 `stateVersion`、没有 seat→玩家/阵营的
   对应、没有「本轮商店/阶段」的明确定义。现在的 `state_to_records` 是通用压平器
   （任意 `list[dict]` 元素变成一条实体记录，数值特征按 key 字典序取前 8 个，`uid/id` 建索引），
   **只保证形状对，不保证语义对**；schema 定下来后应换成逐字段手工编码。
9. **`winner` 的类型语义**：座位号？平局怎么表达？建议 `winner: int | null` 或
   `outcome: "seat0" | "seat1" | "draw"`。
10. 每行候选数不定、顺序无意义、不保证有 `complete=true` 的候选。代码能跑（无可比对时排序项
    自动跳过），但整批都这样时排序项梯度为 0；若常见，数据侧应保证每局至少 2 个完整候选。

## 8. 怎么跑

```powershell
$py = "D:\project\html\.venvs\sp-rl\Scripts\python.exe"
cd tools\ai\rl\py
& $py model.py                                     # 三档参数量
& $py supervised.py --self-test                    # CPU 合成数据自测（不需要 GPU/真数据）
& $py smoke.py --presets 3m,10m --matches 8000 --rounds 3 --epochs 2 --workers 6
& $py supervised.py --data <真数据.jsonl> --workers 6 --batch-size 128
& $py export.py --ckpt <ckpt.pt> --out out/rl-export   # 导出 + 体积表 + 回读误差
```

`smoke.py` 把汇总写成 `smoke-summary.json`（默认系统临时目录，`--out/--json-out` 可改）。

## 9. 真实数据抽查（顺带发现并修掉的两个真 bug）

用别的 lane 已产出的 `tools/ai/rl/out/solo-HARD-seed1-5.jsonl`（70 行）和
`solo-FUNNY-seed1-20.jsonl`（180 行）跑了一遍适配器（键名与 spec 完全一致：
`matchSeed / round / seat / state / candidates / winner`）：

- 切分后 train 样本 56 / 153；平均每样本 37-43 条实体记录，最大 61；候选 281 / 838 个，
  **100% 的候选都能按 `uid` 解析到状态里的实体记录**（refs 全命中）。
- 暴露 bug ①：一个 batch 里一对可比候选都没有时，`score.sum() * 0.0` 因为 padding 候选是
  `-inf` 而得到 NaN，整批训练变 NaN。已改成 `score.masked_fill(~cand_mask, 0).sum() * 0.0`
  （可微且有限），见 `ranking_loss.safe_zero`。合成数据里几乎不会触发，真数据一跑就中。
- 暴露 bug ②：`leaderDmg` 的 6 个数量级跨度把效用拉满，排序损失炸到 40+。已按 §7-7 做对数压缩。
- 修完后在同一份真数据上 2 epoch × 6 步（batch 16，lr 1e-3）跑通，无 NaN，验证集
  pair 准确率 0.84 / value 准确率 0.74 —— 但这两个数**没有意义**，因为 §7-1：候选标签
  本身是退化的，大部分行没有排序信号。真数据要能训，得先修 §7-1。
