// tools/ai/rl/infer.mjs — 纯 JS 前向：实体记录编码器 + 候选打分 + value / aux 头。
//
// 没有第三方依赖、没有 WASM、没有 Node API：同一个文件在浏览器（普通 ESM）和 Node 里都能跑。
// 权重来自 `py/export.py` 的 `model.f32.json`（format `sp-rl-model/1`，JSON + base64 小端 f32）。
//
// 前向口径逐项对齐 `py/export.py` 写进导出文件的 `compute` 段：
//   * token = kind_emb[kind] + feat_mlp(feats) + pos_emb[position]，再过 ln_in；
//   * pre-norm 层：x = x + attn(ln1(x))，x = x + mlp(ln2(x))；
//   * 前向 = y = x @ W.T + b（W 存 [out, in]）；GELU 用精确 erf 版；
//   * sdpa：softmax(q·kᵀ/√head_dim) · v；本实现按样本独立编码（不 padding），所以没有 mask；
//   * ln_out 后全局向量 = 记录 hidden 的算术平均（所有记录都有效）；
//   * 候选输入 = [被引用记录池化 | 全局向量 | 候选特征 | log1p(有效引用数) | 有引用]；
//   * 无效候选的分数 = -Infinity（和 PyTorch 的 masked_fill 一致）。
//
// 输入形状 = `obs.mjs` 的合同（`encodeObservation` 的输出）：
//   entities: [{ kind: string, id: string, zone: string, owner: number, aux: Int32Array(6), nums: Float32Array(36) }]
//   globals:  Float32Array(48)
// 记录 → 模型输入的适配规则（**训练侧必须用同一条规则**，见 NOTES-infer.md 的“契约”一节）：
//   kind id  = 1 + fnv1a32(`${kind}:${id}`) % (kind_vocab - 1)      （哈希分桶，0 留给 padding）
//   feats    = num_scale(前 num_features 个数值)，顺序 aux[0..5] → nums[0..]，与 py/supervised.py
//              的“取前 8 个数值叶子”同规则；
//   globals  → 额外一条 kind='global' 的记录，feats = num_scale(globals[0..7])。
// 为什么 globals 走一条记录而不是单独一个向量：编码器只吃记录序列，没有 global 输入口；py 侧
// `state_to_records` 也是把顶层数值字段压成一条 `global` 记录。这样两侧口径一致。
//
// 矩阵乘有两个 kernel（`opts.kernel`）：
//   * 'naive' —— 逐 token、逐输出做点积。先写的版本，留作“优化前”的对照。
//   * 'fast'（默认）—— 4 输出 × 4 token 的 2×2 分块 + 16 个标量累加器。W 的行和 x 的 token 行
//     各只读一次就摊到 16 个乘加上，实测 ~2.0 G MAC/s（naive ~0.6 G MAC/s）。
// 两者对每个输出都按 i 递增累加、最后加 bias，**累加顺序完全相同**，所以结果逐位一致：
// `infer.selftest.mjs` 断言 `Float32Array` 逐元素相等（不是“近似相等”）。

/** 导出文件格式号；不认识就直接抛错，而不是静默算错。 */
export const MODEL_FORMAT = 'sp-rl-model/1';

/** obs.mjs 的定长常量（这里复刻一份，避免 import 一个会拉进 server/** 的模块）。 */
export const AUX_DIM = 6;
export const NUM_DIM = 36;
export const GLOBAL_DIM = 48;

const MAX_KIND = 512 - 1; // kind id ∈ [1, 511]，0 是 padding

// ---------------------------------------------------------------------------
// 数值工具（与 py/supervised.py 的 num_scale / stable_hash 逐位一致）
// ---------------------------------------------------------------------------

const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;

const UTF8 = typeof TextEncoder === 'function' ? new TextEncoder() : null;

/** 字符串 → UTF-8 字节（浏览器/Node 都有 TextEncoder；退化路径只为极老环境兜底）。 */
function utf8Bytes(text) {
  if (UTF8) return UTF8.encode(text);
  const out = [];
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return out;
}

/** FNV-1a 32-bit；`Math.imul` 保证 32 位乘法精确（和 Python 的 `& 0xFFFFFFFF` 等价）。 */
export function fnv1a32(text) {
  let h = FNV_OFFSET;
  const bytes = utf8Bytes(String(text));
  for (let i = 0; i < bytes.length; i++) {
    h ^= bytes[i];
    h = Math.imul(h, FNV_PRIME) >>> 0;
  }
  return h >>> 0;
}

/** 稳定哈希分桶：kind 字符串 → kind id ∈ [1, 511]。 */
export function kindId(name) {
  return 1 + (fnv1a32(name) % MAX_KIND);
}

/** 单调、有界、符号保持的数值缩放：sign(x)·log1p(|x|)/2，截到 ±6；非有限 → 0。 */
export function numScale(x) {
  const v = Number(x);
  if (!Number.isFinite(v)) return 0;
  const s = Math.sign(v) * Math.log1p(Math.abs(v)) * 0.5;
  return s > 6 ? 6 : s < -6 ? -6 : s;
}

// ---------------------------------------------------------------------------
// base64 → f32
// ---------------------------------------------------------------------------

const B64_LUT = (() => {
  const lut = new Int16Array(128).fill(-1);
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  for (let i = 0; i < chars.length; i++) lut[chars.charCodeAt(i)] = i;
  return lut;
})();

const HOST_LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

/** base64（标准字母表，可带 '=' 填充）→ Uint8Array；expectedBytes 用来验形状。 */
function decodeBase64ToBytes(b64, expectedBytes) {
  let end = b64.length;
  while (end > 0) {
    const c = b64.charCodeAt(end - 1);
    if (c === 61 || c === 10 || c === 13 || c === 32 || c === 9) end--;
    else break;
  }
  if ((end & 3) === 1) throw new Error('base64 长度非法');
  const size = (end * 3) >> 2;
  if (expectedBytes !== undefined && size !== expectedBytes) {
    throw new Error(`base64 载荷 ${size} 字节，与 shape 期望的 ${expectedBytes} 不符`);
  }
  const bytes = new Uint8Array(size);
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < end; i++) {
    const v = B64_LUT[b64.charCodeAt(i) & 127];
    if (v < 0) throw new Error(`base64 非法字符 @${i}`);
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes[o++] = (acc >> bits) & 0xff;
    }
  }
  return bytes;
}

/** 一个 f32 张量 → Float32Array（小端；非小端机就地翻转）。 */
function decodeF32(desc) {
  const shape = desc.shape;
  let numel = 1;
  for (let i = 0; i < shape.length; i++) numel *= shape[i];
  const bytes = decodeBase64ToBytes(desc.data, numel * 4);
  if (!HOST_LITTLE_ENDIAN) {
    const u = new Uint32Array(bytes.buffer, 0, numel);
    for (let i = 0; i < numel; i++) {
      const v = u[i];
      u[i] = ((v & 0xff) << 24) | ((v & 0xff00) << 8) | ((v >>> 8) & 0xff00) | ((v >>> 24) & 0xff);
    }
  }
  return new Float32Array(bytes.buffer, 0, numel);
}

// ---------------------------------------------------------------------------
// 模型解析
// ---------------------------------------------------------------------------

/** 前向需要的张量名：缺一个就在加载期报错，而不是算到一半变 NaN。 */
function requiredTensorNames(cfg) {
  const names = [
    'encoder.kind_emb.weight',
    'encoder.feat_mlp.0.weight', 'encoder.feat_mlp.0.bias',
    'encoder.feat_mlp.2.weight', 'encoder.feat_mlp.2.bias',
    'encoder.pos_emb.weight', 'encoder.ln_in.weight', 'encoder.ln_in.bias',
  ];
  const norms = ['ln1', 'ln2'].flatMap((n) => [`${n}.weight`, `${n}.bias`]);
  const attn = ['qkv.weight', 'qkv.bias', 'proj.weight', 'proj.bias'];
  const mlp = ['mlp.0.weight', 'mlp.0.bias', 'mlp.3.weight', 'mlp.3.bias'];
  for (let i = 0; i < cfg.n_layers; i++) {
    for (const part of [...norms, ...attn, ...mlp]) names.push(`encoder.blocks.${i}.${part}`);
  }
  names.push('encoder.ln_out.weight', 'encoder.ln_out.bias');
  names.push('scorer.mlp.0.weight', 'scorer.mlp.0.bias',
    'scorer.mlp.3.weight', 'scorer.mlp.3.bias',
    'scorer.mlp.6.weight', 'scorer.mlp.6.bias');
  names.push('value_head.0.weight', 'value_head.0.bias', 'value_head.2.weight', 'value_head.2.bias');
  if (cfg.aux_dim > 0) {
    names.push('aux_head.0.weight', 'aux_head.0.bias', 'aux_head.2.weight', 'aux_head.2.bias');
  }
  return names;
}

/**
 * 导出文件（已 JSON.parse 的对象）→ 前向用的模型对象。纯函数，不碰文件系统。
 * @param {object} doc `py/export.py` 写出的 model.f32.json
 * @returns {{cfg: object, tensors: Record<string, {data: Float32Array, shape: number[]}>, compute: object|null, bytes: number}}
 */
export function parseModel(doc) {
  if (!doc || doc.format !== MODEL_FORMAT) {
    throw new Error(`不是 ${MODEL_FORMAT} 文件（format=${doc && doc.format}）`);
  }
  if (doc.dtype !== 'f32') {
    throw new Error(`infer.mjs 只支持 f32 权重（dtype=${doc.dtype}）；用 export.py --formats f32 导出`);
  }
  const cfg = doc.cfg || {};
  for (const key of ['d_model', 'n_layers', 'n_heads', 'kind_vocab', 'num_features', 'cand_features',
    'value_hidden', 'aux_dim', 'max_records']) {
    if (!(key in cfg)) throw new Error(`导出文件缺少 cfg.${key}`);
  }
  if (cfg.d_model % cfg.n_heads !== 0) {
    throw new Error(`d_model=${cfg.d_model} 不是 n_heads=${cfg.n_heads} 的整数倍`);
  }
  const tensors = Object.create(null);
  let bytes = 0;
  for (const desc of doc.tensors || []) {
    const t = { data: decodeF32(desc), shape: desc.shape };
    tensors[desc.name] = t;
    bytes += t.data.byteLength;
  }
  for (const name of requiredTensorNames(cfg)) {
    if (!tensors[name]) throw new Error(`导出文件缺少张量 ${name}`);
  }
  const d = cfg.d_model;
  const ffn = Math.round((cfg.ffn_mult || 4) * d);
  const hidden = cfg.cand_hidden || 2 * d;
  const expectShape = (name, shape) => {
    const got = tensors[name].shape.join('x');
    const want = shape.join('x');
    if (got !== want) throw new Error(`张量 ${name} 形状 ${got}，期望 ${want}`);
  };
  expectShape('encoder.kind_emb.weight', [cfg.kind_vocab, d]);
  expectShape('encoder.pos_emb.weight', [cfg.max_records, d]);
  expectShape('encoder.feat_mlp.0.weight', [d, cfg.num_features]);
  expectShape('encoder.blocks.0.qkv.weight', [3 * d, d]);
  expectShape('encoder.blocks.0.mlp.0.weight', [ffn, d]);
  expectShape('scorer.mlp.0.weight', [hidden, 2 * d + cfg.cand_features + 2]);

  return { cfg, tensors, compute: doc.compute || null, bytes, dtype: doc.dtype };
}

/** 设为 `scoreCandidates` 的默认模型（浏览器里初始化一次即可）。 */
let activeModel = null;
export function useModel(model) {
  activeModel = model;
  return model;
}
export function currentModel() {
  return activeModel;
}

// ---------------------------------------------------------------------------
// 记录 → 模型输入
// ---------------------------------------------------------------------------

/**
 * 一批实体记录（`obs.mjs` 形状）→ `{ n, kind: Int32Array, feats: Float32Array(n×num_features) }`。
 * 给了 globals 就在最前面插一条 `kind='global'` 的记录（模型没有单独的全局输入口）。
 *
 * @param {Array<{kind: string, id: string, aux?: Int32Array, nums?: Float32Array}>} entities
 * @param {Float32Array|number[]|null} globals
 * @param {number} [numFeatures] 默认 8（= ModelConfig.num_features）
 */
export function encodeRecords(entities, globals, numFeatures = 8) {
  const list = entities || [];
  const hasGlobals = !!globals && globals.length > 0;
  const n = list.length + (hasGlobals ? 1 : 0);
  if (n === 0) throw new Error('encodeRecords: 没有实体记录（至少 1 条，否则 attention 全空）');
  const kind = new Int32Array(n);
  const feats = new Float32Array(n * numFeatures);
  let row = 0;
  if (hasGlobals) {
    kind[0] = kindId('global');
    for (let j = 0; j < numFeatures; j++) {
      feats[j] = numScale(j < globals.length ? globals[j] : 0);
    }
    row = 1;
  }
  for (let i = 0; i < list.length; i++, row++) {
    const e = list[i];
    if (!e || typeof e.kind !== 'string' || typeof e.id !== 'string') {
      throw new TypeError(`encodeRecords: 第 ${i} 条记录缺少字符串 kind/id（obs.mjs 合同）`);
    }
    kind[row] = kindId(`${e.kind}:${e.id}`);
    const aux = e.aux;
    const nums = e.nums;
    const base = row * numFeatures;
    let j = 0;
    for (; j < AUX_DIM && j < numFeatures; j++) feats[base + j] = numScale(aux ? aux[j] : 0);
    for (let k = 0; j < numFeatures; k++, j++) feats[base + j] = numScale(nums ? nums[k] : 0);
  }
  return { n, kind, feats };
}

/**
 * 候选自身特征，逐项对齐 `py/supervised.py:_cand_features`：
 * `[num_scale(leaks), num_scale(leaderDmg), num_scale(kills), complete, num_scale(layers),
 *   num_scale(单位数), num_scale(平均行), num_scale(平均列)]`
 *
 * @param {object} cand {units?, leaks?, leaderDmg?, kills?, complete?, layers?}
 * @param {number} [candFeatures] 默认 8
 */
export function candidateFeatures(cand, candFeatures = 8) {
  const c = cand || {};
  const units = Array.isArray(c.units) ? c.units : [];
  let n = 0;
  let rows = 0;
  let cols = 0;
  for (const u of units) {
    if (Array.isArray(u) && u.length >= 4) {
      n++;
      rows += Number(u[1]) || 0;
      cols += Number(u[2]) || 0;
    }
  }
  const m = Math.max(n, 1);
  const complete = c.complete === undefined || c.complete === null ? 1 : (c.complete ? 1 : 0);
  const full = [
    numScale(c.leaks || 0),
    numScale(c.leaderDmg || 0),
    numScale(c.kills || 0),
    complete,
    numScale(c.layers || 0),
    numScale(n),
    n ? numScale(rows / m) : 0,
    n ? numScale(cols / m) : 0,
  ];
  if (full.length === candFeatures) return full;
  const out = new Array(candFeatures).fill(0);
  for (let i = 0; i < Math.min(candFeatures, full.length); i++) out[i] = full[i];
  return out;
}

// ---------------------------------------------------------------------------
// 矩阵乘 / 激活 / 归一化
//
// 两个 kernel 对每个输出都按 i 递增累加、最后加 bias，**累加顺序完全相同**，
// 所以结果逐位一致 —— 这是“优化版不改变数值结果”的硬保证，selftest 里有断言。
// ---------------------------------------------------------------------------

/** 朴素写法（优化前）：逐 token、逐输出做点积，W 的每一行每个 token 都要重读一遍。 */
function linearNaive(x, T, dIn, W, b, dOut, out) {
  for (let t = 0; t < T; t++) {
    const xb = t * dIn;
    const ob = t * dOut;
    for (let o = 0; o < dOut; o++) {
      const wb = o * dIn;
      let s = 0;
      for (let i = 0; i < dIn; i++) s += W[wb + i] * x[xb + i];
      out[ob + o] = s + (b ? b[o] : 0);
    }
  }
}

/**
 * 优化写法（默认）：4 输出 × 4 token 分块，16 个标量累加器。
 * 内层每读 4 个 W 元素 + 4 个 x 元素就摊出 16 个乘加（loads/MAC 从 2 降到 0.5），
 * 且 16 个累加器互相独立，打断 add 的 4 拍依赖链。dOut / T 不是 4 的倍数时剩下的走朴素循环。
 */
function linearFast(x, T, dIn, W, b, dOut, out) {
  const oMain = dOut - (dOut & 3);
  const tMain = T - (T & 3);
  for (let o = 0; o < oMain; o += 4) {
    const w0 = o * dIn;
    const w1 = w0 + dIn;
    const w2 = w1 + dIn;
    const w3 = w2 + dIn;
    const b0 = b ? b[o] : 0;
    const b1 = b ? b[o + 1] : 0;
    const b2 = b ? b[o + 2] : 0;
    const b3 = b ? b[o + 3] : 0;
    let t = 0;
    for (; t < tMain; t += 4) {
      const x0 = t * dIn;
      const x1 = x0 + dIn;
      const x2 = x1 + dIn;
      const x3 = x2 + dIn;
      let a00 = 0, a01 = 0, a02 = 0, a03 = 0;
      let a10 = 0, a11 = 0, a12 = 0, a13 = 0;
      let a20 = 0, a21 = 0, a22 = 0, a23 = 0;
      let a30 = 0, a31 = 0, a32 = 0, a33 = 0;
      for (let i = 0; i < dIn; i++) {
        const c0 = W[w0 + i];
        const c1 = W[w1 + i];
        const c2 = W[w2 + i];
        const c3 = W[w3 + i];
        const y0 = x[x0 + i];
        const y1 = x[x1 + i];
        const y2 = x[x2 + i];
        const y3 = x[x3 + i];
        a00 += c0 * y0; a01 += c0 * y1; a02 += c0 * y2; a03 += c0 * y3;
        a10 += c1 * y0; a11 += c1 * y1; a12 += c1 * y2; a13 += c1 * y3;
        a20 += c2 * y0; a21 += c2 * y1; a22 += c2 * y2; a23 += c2 * y3;
        a30 += c3 * y0; a31 += c3 * y1; a32 += c3 * y2; a33 += c3 * y3;
      }
      const base = t * dOut + o;
      out[base] = a00 + b0; out[base + 1] = a10 + b1; out[base + 2] = a20 + b2; out[base + 3] = a30 + b3;
      const base1 = base + dOut;
      out[base1] = a01 + b0; out[base1 + 1] = a11 + b1; out[base1 + 2] = a21 + b2; out[base1 + 3] = a31 + b3;
      const base2 = base1 + dOut;
      out[base2] = a02 + b0; out[base2 + 1] = a12 + b1; out[base2 + 2] = a22 + b2; out[base2 + 3] = a32 + b3;
      const base3 = base2 + dOut;
      out[base3] = a03 + b0; out[base3 + 1] = a13 + b1; out[base3 + 2] = a23 + b2; out[base3 + 3] = a33 + b3;
    }
    // 剩不到 4 个 token：这一组输出用逐 token 的点积
    for (; t < T; t++) {
      const xb = t * dIn;
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0;
      for (let i = 0; i < dIn; i++) {
        const y = x[xb + i];
        s0 += W[w0 + i] * y;
        s1 += W[w1 + i] * y;
        s2 += W[w2 + i] * y;
        s3 += W[w3 + i] * y;
      }
      out[t * dOut + o] = s0 + b0;
      out[t * dOut + o + 1] = s1 + b1;
      out[t * dOut + o + 2] = s2 + b2;
      out[t * dOut + o + 3] = s3 + b3;
    }
  }
  // 剩不到 4 个输出（value / aux 头这类 1~3 维输出）
  for (let o = oMain; o < dOut; o++) {
    const wb = o * dIn;
    const bias = b ? b[o] : 0;
    for (let t = 0; t < T; t++) {
      const xb = t * dIn;
      let s = 0;
      for (let i = 0; i < dIn; i++) s += W[wb + i] * x[xb + i];
      out[t * dOut + o] = s + bias;
    }
  }
}

const KERNELS = { fast: linearFast, naive: linearNaive };
function pickKernel(name) {
  const k = KERNELS[name || 'fast'];
  if (!k) throw new Error(`未知 kernel: ${name}（可用: ${Object.keys(KERNELS).join(', ')}）`);
  return k;
}

const SQRT_HALF = 0.7071067811865476; // 1/√2
const ERF_P = 0.3275911;
const ERF_A = [0.254829592, -0.284496736, 1.421413741, -1.453152027, 1.061405429];

/**
 * erf（Abramowitz-Stegun 7.1.26，最大绝对误差 ~1.5e-7；selftest 对着 Python `math.erf` 量过）。
 * 精度只需撑住 GELU：erf 差 1.5e-7 → gelu 差 ≤ 0.5·|x|·1.5e-7，远小于 1e-4 的目标。
 */
export function erf(x) {
  const ax = x < 0 ? -x : x;
  const t = 1 / (1 + ERF_P * ax);
  const y = 1 - (((((ERF_A[4] * t + ERF_A[3]) * t + ERF_A[2]) * t + ERF_A[1]) * t + ERF_A[0]) * t)
    * Math.exp(-ax * ax);
  return x < 0 ? -y : y;
}

/** 精确 GELU（erf 版），逐元素就地替换。 */
function geluInPlace(buf, len) {
  for (let i = 0; i < len; i++) {
    const v = buf[i];
    buf[i] = 0.5 * v * (1 + erf(v * SQRT_HALF));
  }
}

/** LayerNorm（对最后一维；方差用有偏估计 /d，eps 来自导出文件的 compute 段）。 */
function layerNorm(x, T, d, gamma, beta, eps, out) {
  const inv = 1 / d;
  for (let t = 0; t < T; t++) {
    const base = t * d;
    let mean = 0;
    for (let i = 0; i < d; i++) mean += x[base + i];
    mean *= inv;
    let varSum = 0;
    for (let i = 0; i < d; i++) {
      const dv = x[base + i] - mean;
      varSum += dv * dv;
    }
    const invStd = 1 / Math.sqrt(varSum * inv + eps);
    for (let i = 0; i < d; i++) {
      out[base + i] = (x[base + i] - mean) * invStd * gamma[i] + beta[i];
    }
  }
}

// ---------------------------------------------------------------------------
// 工作区：按 (模型, token 数, 候选数) 复用，避免每次前向都分配几十个 buffer
// ---------------------------------------------------------------------------

function makeWorkspace(model, T, C) {
  const cfg = model.cfg;
  const d = cfg.d_model;
  const ffn = Math.round((cfg.ffn_mult || 4) * d);
  const hidden = cfg.cand_hidden || 2 * d;
  const inDim = 2 * d + cfg.cand_features + 2;
  const vh = cfg.value_hidden;
  return {
    model, T, C,
    capT: T, capC: C,
    d, ffn, hidden, inDim,
    lnEps: (model.compute && model.compute.layernorm_eps) || 1e-5,
    kernel: linearFast,
    featIn: new Float32Array(T * cfg.num_features),
    x: new Float32Array(T * d),
    tmp: new Float32Array(T * d),
    tmp2: new Float32Array(T * d),
    qkv: new Float32Array(T * 3 * d),
    mlpHidden: new Float32Array(T * ffn),
    heads: new Float32Array(T * d),
    scores: new Float64Array(T),
    attnProbs: new Float64Array(T),
    pooled: new Float32Array(d),
    refPool: new Float32Array(d),
    candIn: new Float32Array(C * inDim),
    candHidden: new Float32Array(C * Math.max(hidden, vh)),
    candHidden2: new Float32Array(C * Math.max(hidden, vh)),
    out: new Float32Array(Math.max(C, 1)),
    valueHidden: new Float32Array(vh),
    valueOut: new Float32Array(1),
    auxHidden: new Float32Array(vh),
    auxOut: new Float32Array(Math.max(cfg.aux_dim, 1)),
  };
}

/** 工作区能装下 (T, C) 就复用，否则按新尺寸重建（capT/capC 是分配时的容量，T/C 是本次尺寸）。 */
function ensureWorkspace(model, T, C, ws) {
  if (ws && ws.model === model && ws.capT >= T && ws.capC >= C) return ws;
  return makeWorkspace(model, T, C);
}

// ---------------------------------------------------------------------------
// 前向
// ---------------------------------------------------------------------------

/** 多头注意力：sdpa = softmax(q·kᵀ/√head_dim)·v，head 之间连续切分（对齐 permute(2,0,3,1,4)）。 */
function attention(qkv, T, d, H, hd, ws) {
  const scale = 1 / Math.sqrt(hd);
  const out = ws.heads;
  const scores = ws.scores;
  const probs = ws.attnProbs;
  for (let h = 0; h < H; h++) {
    const off = h * hd;
    for (let ti = 0; ti < T; ti++) {
      const qb = ti * 3 * d + off;
      let maxS = -Infinity;
      for (let u = 0; u < T; u++) {
        const kb = u * 3 * d + d + off;
        let s = 0;
        for (let i = 0; i < hd; i++) s += qkv[qb + i] * qkv[kb + i];
        s *= scale;
        scores[u] = s;
        if (s > maxS) maxS = s;
      }
      let sum = 0;
      for (let u = 0; u < T; u++) {
        const e = Math.exp(scores[u] - maxS);
        probs[u] = e;
        sum += e;
      }
      const invSum = 1 / sum;
      const ob = ti * d + off;
      for (let i = 0; i < hd; i++) out[ob + i] = 0;
      for (let u = 0; u < T; u++) {
        const p = probs[u] * invSum;
        if (p === 0) continue;
        const vb = u * 3 * d + 2 * d + off;
        for (let i = 0; i < hd; i++) out[ob + i] += p * qkv[vb + i];
      }
    }
  }
}

/**
 * 编码一条样本：N 条记录 → 每记录 hidden（落在 ws.x 里，已过 ln_out）+ 全局向量（ws.pooled）。
 * JS 侧按样本独立编码、不 padding，与 PyTorch 的 padded 批在有效位置上等价（selftest 用 padded
 * 批做参照验证过这一点）。
 */
function encodeSample(model, rec, ws) {
  const { cfg, tensors: t } = model;
  const d = cfg.d_model;
  const H = cfg.n_heads;
  const hd = d / H;
  const ffn = ws.ffn;
  const T = rec.n;
  const eps = ws.lnEps;
  const kernel = ws.kernel;
  const { x, tmp, tmp2, qkv, mlpHidden, heads, featIn } = ws;

  // 1) token = kind_emb[kind] + feat_mlp(feats) + pos_emb[pos]
  featIn.set(rec.feats.subarray(0, T * cfg.num_features));
  kernel(featIn, T, cfg.num_features, t['encoder.feat_mlp.0.weight'].data,
    t['encoder.feat_mlp.0.bias'].data, d, tmp);
  geluInPlace(tmp, T * d);
  kernel(tmp, T, d, t['encoder.feat_mlp.2.weight'].data, t['encoder.feat_mlp.2.bias'].data, d, tmp2);
  const kindEmb = t['encoder.kind_emb.weight'].data;
  const posEmb = t['encoder.pos_emb.weight'].data;
  for (let i = 0; i < T; i++) {
    const kb = rec.kind[i] * d;
    const b = i * d;
    for (let j = 0; j < d; j++) x[b + j] = kindEmb[kb + j] + tmp2[b + j] + posEmb[b + j];
  }
  layerNorm(x, T, d, t['encoder.ln_in.weight'].data, t['encoder.ln_in.bias'].data, eps, tmp);

  // 2) n_layers × pre-norm block
  for (let layer = 0; layer < cfg.n_layers; layer++) {
    const p = `encoder.blocks.${layer}.`;
    // x = x + attn(ln1(x))
    layerNorm(tmp, T, d, t[`${p}ln1.weight`].data, t[`${p}ln1.bias`].data, eps, tmp2);
    kernel(tmp2, T, d, t[`${p}qkv.weight`].data, t[`${p}qkv.bias`].data, 3 * d, qkv);
    attention(qkv, T, d, H, hd, ws);
    kernel(heads, T, d, t[`${p}proj.weight`].data, t[`${p}proj.bias`].data, d, tmp2);
    for (let i = 0; i < T * d; i++) tmp[i] += tmp2[i];
    // x = x + mlp(ln2(x))
    layerNorm(tmp, T, d, t[`${p}ln2.weight`].data, t[`${p}ln2.bias`].data, eps, tmp2);
    kernel(tmp2, T, d, t[`${p}mlp.0.weight`].data, t[`${p}mlp.0.bias`].data, ffn, mlpHidden);
    geluInPlace(mlpHidden, T * ffn);
    kernel(mlpHidden, T, ffn, t[`${p}mlp.3.weight`].data, t[`${p}mlp.3.bias`].data, d, tmp2);
    for (let i = 0; i < T * d; i++) tmp[i] += tmp2[i];
  }
  // 3) ln_out
  layerNorm(tmp, T, d, t['encoder.ln_out.weight'].data, t['encoder.ln_out.bias'].data, eps, x);
  // 4) 全局向量 = 所有记录 hidden 的算术平均
  const pooled = ws.pooled;
  pooled.fill(0);
  for (let i = 0; i < T; i++) {
    const b = i * d;
    for (let j = 0; j < d; j++) pooled[j] += x[b + j];
  }
  const invT = 1 / T;
  for (let j = 0; j < d; j++) pooled[j] *= invT;
}

/** 候选打分 + value / aux 头（记录 hidden 用完即弃，只有全局向量进两个头）。 */
function scoreWithHidden(model, ws, refs, K, C, candFeats, kernel) {
  const { cfg, tensors: t } = model;
  const d = cfg.d_model;
  const cf = cfg.cand_features;
  const inDim = ws.inDim;
  const hidden = ws.x;
  const T = ws.T;
  const pooled = ws.pooled;
  const { candIn, candHidden, candHidden2 } = ws;
  const refPool = ws.refPool;

  for (let c = 0; c < C; c++) {
    // 被引用记录的 masked mean（无效引用不参与；没有有效引用时池化为 0）
    refPool.fill(0);
    let cnt = 0;
    for (let k = 0; k < K; k++) {
      const r = refs[c * K + k];
      if (r < 0 || r >= T) continue;
      cnt++;
      const b = r * d;
      for (let j = 0; j < d; j++) refPool[j] += hidden[b + j];
    }
    if (cnt > 0) {
      const inv = 1 / cnt;
      for (let j = 0; j < d; j++) refPool[j] *= inv;
    }
    const rowBase = c * inDim;
    for (let j = 0; j < d; j++) candIn[rowBase + j] = refPool[j];
    for (let j = 0; j < d; j++) candIn[rowBase + d + j] = pooled[j];
    const fb = c * cf;
    for (let j = 0; j < cf; j++) candIn[rowBase + 2 * d + j] = candFeats[fb + j];
    candIn[rowBase + 2 * d + cf] = Math.log1p(cnt);
    candIn[rowBase + 2 * d + cf + 1] = cnt > 0 ? 1 : 0;
  }
  const hiddenDim = ws.hidden;
  kernel(candIn, C, inDim, t['scorer.mlp.0.weight'].data, t['scorer.mlp.0.bias'].data,
    hiddenDim, candHidden);
  geluInPlace(candHidden, C * hiddenDim);
  kernel(candHidden, C, hiddenDim, t['scorer.mlp.3.weight'].data, t['scorer.mlp.3.bias'].data,
    hiddenDim, candHidden2);
  geluInPlace(candHidden2, C * hiddenDim);
  kernel(candHidden2, C, hiddenDim, t['scorer.mlp.6.weight'].data, t['scorer.mlp.6.bias'].data,
    1, ws.out);

  // value / aux 头：只吃全局向量
  const vh = cfg.value_hidden;
  kernel(pooled, 1, d, t['value_head.0.weight'].data, t['value_head.0.bias'].data, vh, ws.valueHidden);
  geluInPlace(ws.valueHidden, vh);
  kernel(ws.valueHidden, 1, vh, t['value_head.2.weight'].data, t['value_head.2.bias'].data,
    1, ws.valueOut);
  let aux = null;
  if (cfg.aux_dim > 0) {
    kernel(pooled, 1, d, t['aux_head.0.weight'].data, t['aux_head.0.bias'].data, vh, ws.auxHidden);
    geluInPlace(ws.auxHidden, vh);
    kernel(ws.auxHidden, 1, vh, t['aux_head.2.weight'].data, t['aux_head.2.bias'].data,
      cfg.aux_dim, ws.auxOut);
    aux = ws.auxOut.slice(0, cfg.aux_dim);
  }
  const scores = new Float32Array(C);
  for (let c = 0; c < C; c++) scores[c] = ws.out[c];
  return { scores, value: ws.valueOut[0], aux };
}

// ---------------------------------------------------------------------------
// 对外 API
// ---------------------------------------------------------------------------

/**
 * 候选列表 → 定长 refs [C,K]（-1 = 无效）+ 候选特征 [C,cf]。
 * `refs` 的语义是 **entities 的下标**（不含最前面那条 global 记录），所以这里统一加 `refOffset`
 * = 1（有 globals 时）；越界 / 非整数 / 负数一律判为无效引用。
 */
function normalizeCandidates(candidates, cf, nEntities, refOffset) {
  const list = candidates || [];
  const C = list.length;
  let K = 1;
  for (const c of list) {
    const r = c && c.refs;
    if (r && r.length > K) K = r.length;
  }
  const refs = new Int32Array(C * K).fill(-1);
  const feats = new Float32Array(C * cf);
  for (let c = 0; c < C; c++) {
    const cand = list[c] || {};
    const r = cand.refs;
    if (r) {
      for (let k = 0; k < r.length && k < K; k++) {
        const v = r[k];
        refs[c * K + k] = Number.isInteger(v) && v >= 0 && v < nEntities ? v + refOffset : -1;
      }
    }
    const explicit = cand.feats;
    const row = Array.isArray(explicit) || ArrayBuffer.isView(explicit)
      ? explicit
      : candidateFeatures(cand, cf);
    for (let j = 0; j < cf; j++) feats[c * cf + j] = j < row.length ? Number(row[j]) || 0 : 0;
  }
  return { C, K, refs, feats };
}

/** 新建一块前向工作区（批量调用想复用 buffer 时传进 opts.workspace）。 */
export function createWorkspace(model, nRecords, nCandidates) {
  return makeWorkspace(model, Math.max(1, nRecords), Math.max(1, nCandidates));
}

/**
 * 对一条局面打分：`obs.mjs` 形状的实体记录 + globals + 候选 → 每候选一个标量 + value。
 *
 * @param {Array<object>} entities `encodeObservation(m, ps).entities`
 * @param {Float32Array|number[]|null} globals `encodeObservation(m, ps).globals`
 * @param {Array<{refs?: (number[]|Int32Array), feats?: number[], units?: number[][], leaks?: number,
 *   leaderDmg?: number, kills?: number, complete?: boolean, layers?: number}>} candidates
 *   `refs` 是 entities 的下标（-1 / 越界 = 无效引用）；不给 `feats` 时按 `candidateFeatures()`
 *   （= py/supervised.py 的 8 维口径）从候选字段算。
 * @param {{model?: object, kernel?: 'fast'|'naive', workspace?: object}} [opts]
 * @returns {{scores: Float32Array, value: number, valueProb: number, aux: Float32Array|null,
 *   nRecords: number, nCandidates: number}}
 */
export function scoreCandidates(entities, globals, candidates, opts = {}) {
  const model = opts.model || activeModel;
  if (!model) throw new Error('scoreCandidates: 没有模型（先 useModel(parseModel(doc))，或传 opts.model）');
  const cfg = model.cfg;
  const rec = encodeRecords(entities, globals, cfg.num_features);
  if (rec.n > cfg.max_records) {
    throw new Error(`记录数 ${rec.n} 超过 cfg.max_records=${cfg.max_records}`);
  }
  const { C, K, refs, feats } = normalizeCandidates(candidates, cfg.cand_features,
    (entities || []).length, globals && globals.length > 0 ? 1 : 0);
  const ws = ensureWorkspace(model, rec.n, Math.max(C, 1), opts.workspace || null);
  ws.T = rec.n;
  ws.C = Math.max(C, 1);
  ws.kernel = pickKernel(opts.kernel || 'fast');
  if (C === 0) {
    return { scores: new Float32Array(0), value: NaN, valueProb: NaN, aux: null,
      nRecords: rec.n, nCandidates: 0 };
  }
  encodeSample(model, rec, ws);
  const res = scoreWithHidden(model, ws, refs, K, C, feats, ws.kernel);
  return {
    scores: res.scores,
    value: res.value,
    valueProb: 1 / (1 + Math.exp(-res.value)),
    aux: res.aux,
    nRecords: rec.n,
    nCandidates: C,
  };
}

/**
 * 批版：B 个独立样本（各自的实体集与候选）。权重共享，编码按样本独立做（等价于 PyTorch 的
 * padded 批，见文件头）。注意：单线程 JS 里批不会让编码变便宜 —— B 个样本就是 B 倍编码量，
 * 它省掉的只是模型解析与工作区分配。
 *
 * @param {Array<{entities: Array<object>, globals: Float32Array|number[]|null, candidates: Array<object>}>} samples
 * @param {{model?: object, kernel?: 'fast'|'naive', workspace?: object}} [opts]
 */
export function scoreCandidatesBatch(samples, opts = {}) {
  const model = opts.model || activeModel;
  if (!model) throw new Error('scoreCandidatesBatch: 没有模型（先 useModel(parseModel(doc))，或传 opts.model）');
  const list = samples || [];
  const B = list.length;
  const auxDim = model.cfg.aux_dim;
  const out = {
    scores: new Array(B),
    value: new Float64Array(B),
    valueProb: new Float64Array(B),
    aux: auxDim > 0 ? new Float32Array(B * auxDim) : null,
    nRecords: new Int32Array(B),
    nCandidates: new Int32Array(B),
  };
  const ws = opts.workspace || null;
  for (let b = 0; b < B; b++) {
    const s = list[b] || {};
    const r = scoreCandidates(s.entities, s.globals, s.candidates, { ...opts, model, workspace: ws });
    out.scores[b] = r.scores;
    out.value[b] = r.value;
    out.valueProb[b] = r.valueProb;
    out.nRecords[b] = r.nRecords;
    out.nCandidates[b] = r.nCandidates;
    if (out.aux && r.aux) out.aux.set(r.aux, b * auxDim);
  }
  return out;
}
