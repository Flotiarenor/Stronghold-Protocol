# JS 侧前向：数值一致性、延迟、内存

本 lane 只新建 `tools/ai/rl/` 下的三个文件和一个权重文件，没有改动 `server/**`、`tools/botbench.mjs`、
`obs.mjs`、`py/**` 的既有内容，没有装依赖、没有联网、没有 WASM/原生插件。

| 文件 | 作用 |
| --- | --- |
| `infer.mjs` | 纯 JS ESM 前向（无第三方依赖、无 Node API，浏览器与 Node 通用）。导出 `scoreCandidates(entities, globals, candidates)` / `scoreCandidatesBatch` / `parseModel` / `encodeRecords` / `candidateFeatures` |
| `infer.selftest.mjs` | 数值一致性（对照 PyTorch）+ 延迟基准 + 内存报告 |
| `out/models/model.f32.json` | 随机初始化（seed 20240531，`py/model.py` 默认 preset，5,601,541 参数）的 f32 权重，`py/export.py` 格式 |
| `NOTES-infer.md` | 本文 |

```powershell
cd tools\ai\rl
node infer.selftest.mjs               # 全部检查 + 基准（约 5 分钟）
node infer.selftest.mjs --checks-only # 只跑数值一致性（约 1 秒）
```

## 1. 结论先说

- **数值一致性：通过。** 与 PyTorch f32 的最大绝对误差 `1.56e-7`（目标 ≤ 1e-4，余量 ~640×）。
  分项：policy logits `4.10e-8`、value `5.21e-8`、aux `1.56e-7`。
- **延迟（Node 单线程，41 条记录 = 40 条实体 + 1 条 global；两次完整测量）：**
  单候选 **131–136 ms**（p50）；batch 16 / 64 / 256 分别 **约 2.1 s / 8.3 s / 33–34 s**
  （≈ 130 ms/样本，**批不摊销编码**）；**一个备战按 64 候选打分 148–165 ms**；
  **一局 17 个备战 × 64 候选 2.5–2.7 s**（p50；p95 同量级 +2~6%）。
- **搜索宽度的边际成本很便宜**：6 → 64 个候选只多 `58 × 0.3 ms ≈ 18 ms/备战`，
  因为 64 个候选**共享同一次实体编码**。真正的成本是那一次编码（≈130 ms/备战）。
- **来不来得及：取决于口径。** 如果「一局 17 个备战」的推理分散在 17 个备战的几秒预算里
  （每个备战 150–165 ms ≈ 2 s 预算的 7–8%），**来得及**；如果要求一次性在同一个备战里把 17×64 全算完
  （2.5–2.7 s 一个卡顿块），那就只能放在离线/自对弈/训练数据生成里，不能塞进实时备战。
  **最致命的假设是：候选共用一份实体集**。若每个候选的布局不同、必须各自编码一次实体
  （64 × 131 ms = 8.4 s/备战），这条路在实时里直接不成立 —— 这也是模型侧 `refs` 设计的意义所在。
- **瓶颈：编码器里的 6 层 matmul（≈94 ms，占单候选前向的 72%、占一个 64 候选备战的约 63%）**。
  纯 JS 标量循环实测 ~2.0 G MAC/s，而 MKL/oneDNN 是每核 20–50 G MAC/s 量级；没有 SIMD
  （本任务禁用 WASM）是根本原因。次要瓶颈：attention（≈18 ms，14%）、候选 MLP（≈20 ms/64 候选）、
  GELU 的 erf（≈6 ms，在“其余”19 ms 里）。

## 2. 输入契约（`obs.mjs` → 模型张量）

`infer.mjs` 吃的是 `obs.mjs` 的 `encodeObservation(m, ps)` 输出，**不改 obs 的形状**：

```js
entities = [{ kind, id, zone, owner, aux: Int32Array(6), nums: Float32Array(36) }, ...]
globals  = Float32Array(48)
candidates = [{ refs: [entityIndex, ...], units: [[uid,row,col,dir], ...],
                leaks, leaderDmg, kills, complete, layers }]
```

适配规则（`py/model.py` 只吃「kind id + 8 维数值」，所以必须有一条确定的压平规则）：

| 模型输入 | 规则 | 与 Python 侧的关系 |
| --- | --- | --- |
| `kind` | `1 + fnv1a32("kind:id") % 511` | 与 `py/supervised.py` 的 `stable_hash`→`kind_id` 同一算法（FNV-1a 32 位，UTF-8 字节） |
| `feats`（8 维） | `num_scale(前 8 个数值)`，顺序 `aux[0..5]` → `nums[0..]` | 与 `_feat_vector` 同规则（取前 8 个数值叶子）；selftest 逐值比对，差 ≤ 2e-8 |
| `globals` | 额外插一条 `kind='global'` 的记录，feats = `num_scale(globals[0..7])` | 编码器没有单独的 global 输入口；`py/supervised.py` 的 `state_to_records` 也是把顶层数值压成一条 `global` 记录 |
| 候选特征（8 维） | `[leaks, leaderDmg, kills, complete, layers, 单位数, 平均行, 平均列]` 过 `num_scale` | 逐项 = `py/supervised.py:_cand_features` |
| `refs` | **entities 的下标**（不含 global 记录），内部 +1；`-1`/越界/非整数 = 无效引用 | = `CandidateScorer` 的 `valid & safe` 掩码语义 |

三条要注意的地方（属于**训练侧要拍板**的，不是本 lane 能定的）：

1. **`num_features = 8` 装不下「位置 + 经济」两套信息。** 现在的规则（aux 6 列 + nums 2 列）
   把棋子位置（`aux.row/col/dir`）塞进了前 6 维，`nums` 只用到 `tier/golden`；价格、份数、层数
   全丢。摆位是这个游戏的核心决策，建议训练侧把 `num_features` 提到 12–16（或把 aux 单独接一个
   小 embedding），JS 侧只需改 `encodeRecords` 的取值顺序，前向代码不用动。
2. **`kind_vocab = 512` 是哈希桶。** `kind:id` 的 id 空间是几千个，必然碰撞；这与 `supervised.py`
   的 512 桶一致，是模型本身的取舍，不是适配层引入的。
3. **`globals` 的 48 维里只有前 8 维进网络**，而且它是「一条记录」而不是特征向量 —— 与 py 侧一致。

## 3. 数值一致性

方法：`infer.selftest.mjs` 用固定种子（mulberry32，`0x5eed1234`）生成 5 个样本（40/40/11/0/33 条实体、
共 20 个候选，含**越界引用、`-1` 引用、空引用、只有 globals 的 T=1 样本**）→ `--dump-fixture` 交给
Python → Python 用 **padded 批**（`supervised.collate` 口径，B=5, Nmax=41, Cmax=8）跑同一个模型 →
参照值填回 `GOLDEN`。JS 侧则**按样本独立编码、完全不 padding**，所以这条比对同时验证了「padding 不影响
有效位置的结果」。

| 项 | 最大绝对误差 | 目标 |
| --- | --- | --- |
| policy logits | `4.10e-8` | ≤ 1e-4 |
| value logit | `5.21e-8` | ≤ 1e-4 |
| aux（3 维） | `1.56e-7` | ≤ 1e-4 |
| erf（对 `math.erf`，17 个点） | `1.38e-7` | — |

误差来源与口径细节（这些是「差一点就对不上」的地方，都已对齐）：

- **GELU 用精确 erf 版**（`0.5·x·(1+erf(x/√2))`），erf 用 Abramowitz-Stegun 7.1.26，最大绝对误差
  ~1.4e-7；经 6 层残差后只放大到 1e-7 量级，所以不需要更高精度的 erf 实现。
- **matmul 用 `y = x·Wᵀ + b`，累加在 f64 里做、结果写回 f32**；PyTorch CPU 是 f32 累加，差异在
  1e-7 量级，与实测一致。
- **LayerNorm**：有偏方差（/d），eps 从导出文件的 `compute.layernorm_eps` 读（1e-5），均值/方差用 f64 累加。
- **attention**：`softmax(q·kᵀ/√head_dim)·v`，head 连续切分（等价 `reshape(b,n,3,H,hd).permute`），
  scale 在点积之后乘（与 sdpa 一致）。
- **池化**：全局向量 = 所有记录 hidden 的算术平均；候选的引用池化 = 有效引用记录的算术平均，
  无有效引用时为 0（`w.sum().clamp(min=1)` 语义）。
- **无效候选**：分数 `-Infinity`（对齐 `masked_fill(~cand_mask, -inf)`），`valueProb` 只对 value 头做 sigmoid。

## 4. 延迟

环境：Windows 11，Node v24.22.3，i9-13900KF（8P+16E / 32 线程），96 GB，CPU-only（没用 4090）。
**测量时机器上还有别的进程在跑，CPU 占用约 60%**，所以绝对值偏保守；同一份输出里「优化前/后」是
同一时段交替测的，比值比绝对值可靠。

方法：每个 case 先 warmup（小 case 3 次，单轮 > 0.5 s 的大 batch 只 1 次），然后跑 n 轮，
每轮 `performance.now()` 记时，取 **p50 / p95**（最近秩）与最快一轮。
记录数固定 **41**（40 条实体 + 1 条 global，实测一局 33–48 条）。
同一台机器上重复测量的波动约 ±10–30%（别的 lane 在跑训练/自对弈），跨次比较按区间读，别抠小数点。

| case | p50 第 1 次 | p50 第 2 次 | p95（第 1 / 第 2） | 最快（第 1 / 第 2） | n |
| --- | --- | --- | --- | --- | --- |
| 单候选（B=1, C=1） | **131.0** | **136.3** | 137.4 / 145.1 | 128.1 / 127.3 | 45 / 44 |
| batch 16（C=1） | **2101.8** | **2084.2** | 2142.6 / 2088.2 | 2044.2 / 2064.4 | 3 / 3 |
| batch 64（C=1） | **8240.9** | **8328.1** | 8274.4 / 8416.1 | 8240.9 / 8328.1 | 2 / 2 |
| batch 256（C=1） | **34250** | **33065** | 34666 / 33667 | 34250 / 33065 | 2 / 2 |
| **一个备战：64 候选** | **164.5** | **148.2** | 174.2 / 152.1 | 151.0 / 145.6 | 38 / 40 |
| **一局 17 备战 × 64 候选** | **2706.1** | **2523.0** | 2721.4 / 2532.1 | 2688.3 / 2521.9 | 3 / 3 |

- batch 是**线性**的：16/64/256 摊到每样本 131.4 / 128.8 / 133.8 ms（第一次）与
  130.3 / 130.1 / 129.2 ms（第二次）—— 单线程 JS 里批不会让编码变便宜，批只省掉模型解析和工作区分配。
  **真正摊薄成本的是「64 个候选共享一次编码」**。
- 一个备战 64 候选 ≈ 编码（≈130 ms）+ 64 个候选的 MLP（≈20 ms，单独量过：C=1→64 多 19.8 ms）。
  两次测出来的差（164.5 vs 148.2）主要是机器负载波动。
- 均摊到每个备战：`2706 / 17 = 159 ms`（第一次）、`2523 / 17 = 148 ms`（第二次）。
  按备战预算 2 s 算占 **7–8%**；按 1 s 算 15–16%。

### 成本拆解（把 `n_layers` 改成 0/1/2/3/6 扫出来的斜率）

| 部分 | 单候选前向 (C=1) | 占 131 ms | 一个备战（C=64） | 占 ≈150 ms |
| --- | --- | --- | --- | --- |
| 6 层编码器的 matmul | ≈94 ms | 72% | ≈94 ms | 63% |
| attention（QK + AV） | ≈18 ms | 14% | ≈18 ms | 12% |
| 候选 MLP | ≈0.5 ms | — | ≈20 ms | 13% |
| 其余（GELU/erf、LayerNorm、嵌入、池化、残差加、value/aux 头） | ≈19 ms | 14% | ≈19 ms | 13% |
| **合计** | **131 ms** | | **≈150 ms**（实测 148–165） | |

## 5. 优化前后

**优化前**（`kernel: 'naive'`）：逐 token、逐输出写点积 —— 每个输出元素要重读一遍 W 的行，
且 acc 只有一条依赖链。**优化后**（默认 `kernel: 'fast'`）：**4 输出 × 4 token 分块 + 16 个标量累加器**，
内层每读 4 个 W 元素 + 4 个 x 元素摊出 16 个乘加（loads/MAC 从 2 降到 0.5），16 条独立累加链
打断 add 的依赖。实测上限：同一形状的裸 matmul 从 0.59 涨到 **2.05 G MAC/s**（8-token 展开只有 1.38，
4o×4t 是最大收益点，8o×4t 因为寄存器溢出反而更慢）。

| case | 优化前 p50（第 1 / 第 2 次） | 优化后 p50（第 1 / 第 2 次） | 加速（第 1 / 第 2 次） |
| --- | --- | --- | --- |
| 单候选 | 369.7 / 359.2 ms | 131.0 / 136.3 ms | **2.82× / 2.64×** |
| 一个备战（64 候选） | 444.4 / 417.7 ms | 164.5 / 148.2 ms | **2.70× / 2.82×** |
| 一局 17 备战 | 7159.8 / 7394.2 ms | 2706.1 / 2523.0 ms | **2.65× / 2.93×** |

两个 kernel **对每个输出都按 i 递增累加、最后加 bias，累加顺序完全相同**，所以输出**逐位相同**：
selftest 断言 `max|Δ| = 0.00e+0`（不是近似相等），并且两者都跑同一份 `GOLDEN` 比对（均 ≤1e-4）。

## 6. 内存

| 项 | 数值 |
| --- | --- |
| 权重文件（JSON+base64） | **28.50 MiB**（base64 比裸字节大 33%） |
| f32 张量原样 | **21.37 MiB**（22,406,164 B = 5,601,541 参数 × 4） |
| 加载（JSON.parse + base64→f32） | **~200 ms**（解析 ~80 + 解码 ~115） |
| 常驻（Float32Array） | 21.37 MiB |
| 加载期 RSS 峰值增量 | +110 MiB（JSON 文本 + base64 字符串的瞬时占用，GC 后回落） |
| 前向工作区（T=41, C=64，可复用） | **843 KiB** |

浏览器首屏要 28.5 MiB 仍然偏大：正式上线前应裁掉推理用不到的 aux 头、换 `.bin` 头（省 33% base64），
或用 f16（体积一半，但 JS 没有 f16 运算，只会省带宽、不会省 MAC）。

## 7. 下一步（如果要更快）

按性价比排序，都是**不改模型结构**的：

1. **attention 也用分块 kernel**（现在还是 naive 点积）：它占 14%，按 matmul 同样的办法能拿回一半
   （≈9 ms/备战，5%）。
2. **换 3m preset**（d=192）：MAC 数按 (192/256)² = 0.56 缩放 → 编码约 73 ms、一个备战约 85–95 ms、
   17 备战约 1.4–1.6 s（**估算值，未实测**）。
3. **WASM SIMD**（本任务按规则不做）：这类标量 matmul 通常能快 2–4×，17 备战可到 ~0.9 s。
   迁移时 `infer.mjs` 的 kernel 是唯一的替换点，数值口径不变。
4. **多线程**：17 个备战是串行的，但**一次搜索内**的 64 个候选在编码之后可以拆到 Web Worker
   （候选 MLP 只有 33 ms，收益有限）；要并行编码得按层切分，代价更高。真正的并行收益在
   自对弈/数据生成（多局并行），不在单个备战。
5. **不要把 64 个候选各编码一遍**。如果训练/推理流程里每个候选的实体集不同（例如把摆放差异编码进
   entities 而不是 `cand_feats`），成本立刻变成 64×131 ms = **8.4 s/备战**，实时里不可用。

## 附录：重新生成 GOLDEN 的 Python 片段

换了权重或改了适配层时：先 `python py/export.py --ckpt <ckpt> --out out/models --formats f32`，
再 `node infer.selftest.mjs --dump-fixture fixture.json`，然后用下面这段跑出新的参照值
（`EntityBatch` / `ModelConfig` 来自 `py/model.py`；编码规则见 §2 的表）。

```python
import json, math, sys, torch
sys.path.insert(0, 'tools/ai/rl/py')
from model import EntityBatch, ModelConfig, build_model

def fnv1a32(t):
    h = 0x811C9DC5
    for b in t.encode('utf-8'):
        h = ((h ^ b) * 0x01000193) & 0xFFFFFFFF
    return h

def num_scale(x):
    v = float(x)
    if not math.isfinite(v):
        return 0.0
    s = math.copysign(math.log1p(abs(v)), v) / 2.0
    return 6.0 if s > 6.0 else (-6.0 if s < -6.0 else s)

blob = torch.load('ckpt.pt', map_location='cpu', weights_only=False)
cfg = ModelConfig.from_dict(blob['cfg'])
model = build_model(cfg); model.load_state_dict(blob['model']); model.eval()
fx = json.load(open('fixture.json', encoding='utf-8'))['samples']
nf, cf = cfg.num_features, cfg.cand_features
enc = []
for s in fx:                       # kind / feats / refs 的规则与 infer.mjs 文件头完全一致
    g = s['globals']; kinds, feats = [], []
    if g:
        kinds.append(1 + fnv1a32('global') % 511)
        feats.append([num_scale(g[j]) for j in range(nf)])
    for e in s['entities']:
        kinds.append(1 + fnv1a32(f"{e['kind']}:{e['id']}") % 511)
        seq = list(e['aux']) + list(e['nums'])
        feats.append([num_scale(seq[j]) for j in range(nf)])
    off, n = (1 if g else 0), len(s['entities'])
    refs = [[v + off if isinstance(v, int) and 0 <= v < n else -1 for v in (c.get('refs') or [])]
            for c in s['candidates']]
    enc.append((kinds, feats, refs, s['candidates']))
# 之后按 supervised.collate 的 padded 批组成 EntityBatch（kind/feats/rec_mask/refs/cand_feats/
# cand_mask），model(batch) 取 score[:, :C] / value / aux，写回 GOLDEN。
```

`infer.selftest.mjs --ref ref.json` 可以直接拿新算出的参照值比对（不必先改文件里的常量），
用来在换权重时快速确认 JS 前向仍然对得上。
