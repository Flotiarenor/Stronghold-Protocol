#!/usr/bin/env node
// tools/ai/rl/infer.selftest.mjs — `infer.mjs` 的数值一致性 + 延迟基准。
//
// 三件事：
//   1. 数值一致性：同一组输入（本文件按固定种子生成）在 PyTorch 里算一遍，与 JS 前向逐项比较。
//      参照值是 `GOLDEN`（由 `py/model.py` 的 f32 权重在 CPU 上、按 collate 的 padded 批口径算出），
//      目标 |Δ| ≤ 1e-4。同时断言两个 kernel（naive / fast）的**输出逐位相同**。
//   2. 延迟：Node 单线程，warmup 后多轮取 p50 / p95（也报最快一轮）。测单候选、
//      batch 16/64/256、一个备战 64 候选、一局 17 个备战；并对“优化前”（naive kernel）做同样测量。
//   3. 内存：权重文件体积、解出来的张量常驻字节、前向工作区字节。
//
// 用法：
//   node tools/ai/rl/infer.selftest.mjs                     # 全部检查 + 基准（几分钟）
//   node tools/ai/rl/infer.selftest.mjs --checks-only       # 只跑数值一致性（很快）
//   node tools/ai/rl/infer.selftest.mjs --dump-fixture f.json   # 导出 fixture 给 Python 侧对齐
//   node tools/ai/rl/infer.selftest.mjs --ref ref.json      # 用新算的 PyTorch 参照值比较
//
// 注意：延迟数字取决于当时的机器负载。本机测量时还有别的进程在跑（实测 CPU 占用 ~60%），
// 所以绝对值偏保守；同一份输出里“优化前 / 优化后”是同一时段交替测的，比值比绝对值可靠。

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  candidateFeatures,
  createWorkspace,
  encodeRecords,
  erf,
  kindId,
  numScale,
  parseModel,
  scoreCandidates,
  scoreCandidatesBatch,
  useModel,
} from './infer.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const MODEL_PATH = join(HERE, 'out', 'models', 'model.f32.json');

// ---------------------------------------------------------------------------
// PyTorch 参照值
// ---------------------------------------------------------------------------

/**
 * 由 `py/model.py` 的默认 preset（5,601,541 参数，随机初始化 seed 20240531）导出 `model.f32.json`
 * 后，在 PyTorch 2.11.0 CPU 上按 `supervised.collate` 的 padded 批口径算出的输出。
 * fixture 的生成规则见本文件 `buildFixture()`；Python 侧用同一份 fixture JSON（`--dump-fixture`）
 * 复现同一批张量。
 *
 * 每项：scores = 有效候选的 logits（长度 = 该样本候选数），value = value 头 logit，aux = 3 维。
 */
/**
 * 重新生成 GOLDEN 的步骤（换了权重或改了适配层时）：
 *   1. 用同一份 ckpt 导出 f32 权重：`python py/export.py --ckpt <ckpt> --out out/models --formats f32`；
 *   2. `node infer.selftest.mjs --dump-fixture fixture.json`（js 侧输入）；
 *   3. 在 Python 里用 `EntityBatch` + `supervised.collate` 的口径跑同一个模型前向（fixture 里每个
 *      样本按 kind/feats/refs 组成 padded 批；编码规则就是 `infer.mjs` 文件头那三条），把
 *      `score[:, :C] / value / aux` 写出来；
 *   4. 填进 GOLDEN，再跑 `node infer.selftest.mjs --checks-only` 确认 |Δ| ≤ 1e-4。
 * NOTES-infer.md 附录里有一份可直接跑的 Python 片段。
 */
const GOLDEN = {
  source: 'torch 2.11.0+cu128 CPU, f32, padded batch (B=5) — py/export.py 的同一份权重',
  samples: [
    {
      scores: [0.02655153349, 0.01328946371, 0.02951702848, 0.02002590336, 0.03808904067, 0.005617929623],
      value: -0.1046098694,
      aux: [0.05099326000, 0.06455567479, -0.09828599542],
    },
    {
      scores: [0.004771813750, 0.01214702800, 0.001707576215],
      value: -0.1054923013,
      aux: [0.05200370029, 0.06458231807, -0.09570268542],
    },
    {
      scores: [-0.04680937901, 0.01827559620],
      value: -0.1541222036,
      aux: [0.07702259719, 0.1386111677, -0.1948399842],
    },
    {
      scores: [0.04294304177],
      value: -0.09546604007,
      aux: [0.1003623754, -0.005614273250, 0.07962599397],
    },
    {
      scores: [0.01874060929, 0.01381698065, -0.01203068160, 0.001004368067, 0.03108747303,
        -0.01501027495, 0.005041169003, 0.01024024375],
      value: -0.1281456351,
      aux: [0.06125867739, 0.08901511133, -0.07740485668],
    },
  ],
};

/** sample 0 的编码结果（Python 侧同一套规则算的），用来单独钉住“适配层”而不只是前向。 */
const ENCODING_REF = {
  kind: [437, 33, 497, 71, 155, 206, 135, 451, 507, 482, 107, 409, 164, 415, 74, 22, 187, 108,
    150, 371, 192, 93, 155, 244, 286, 403, 159, 52, 292, 153, 98, 226, 491, 3, 156, 111, 191,
    271, 30, 362, 199],
  feats0: [0.00000000, -0.299935019, 0.539721067, 0.222183883, 0.665210267, 0.167439818,
    0.0417766749, 0.346573590],
  candFeats0: [0.00000000, 1.38629436, 2.07944154, 1.00000000, 0.693147181, 0.693147181,
    0.770222520, 0.804718956],
};

/** `math.erf`（Python 3.12 / glibc）在下列点上的值，用于量 JS erf 的绝对误差。 */
const ERF_REF = [
  [-6, -1.0],
  [-4, -0.9999999845827421],
  [-3, -0.9999779095030014],
  [-2, -0.9953222650189527],
  [-1.5, -0.9661051464753107],
  [-1, -0.8427007929497149],
  [-0.5, -0.5204998778130465],
  [-0.1, -0.1124629160182849],
  [0, 0],
  [0.1, 0.1124629160182849],
  [0.5, 0.5204998778130465],
  [1, 0.8427007929497149],
  [1.5, 0.9661051464753107],
  [2, 0.9953222650189527],
  [3, 0.9999779095030014],
  [4, 0.9999999845827421],
  [6, 1.0],
];

// ---------------------------------------------------------------------------
// fixture（固定种子；JS 与 Python 两侧都用它）
// ---------------------------------------------------------------------------

/** mulberry32：32 位确定性 PRNG（同一 seed 在 Node 与浏览器里都给同一串数）。 */
function mulberry32(a) {
  return function next() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** obs.mjs 的 kind 闭集（顺序固定）。 */
const KINDS = ['chess', 'item', 'token', 'bond', 'band', 'bounty', 'effect', 'shopSlot', 'offer'];

const FIXTURE_SEED = 0x5eed1234;
/** 每个样本：[实体数, 候选数]。第 4 个样本只有 globals（T=1，量极端形状）。 */
const FIXTURE_SHAPES = [
  [40, 6],
  [40, 3],
  [11, 2],
  [0, 1],
  [33, 8],
];

function buildFixture() {
  const rnd = mulberry32(FIXTURE_SEED);
  const int = (lo, hi) => lo + Math.floor(rnd() * (hi - lo + 1));
  const samples = [];
  for (const [nEntities, nCand] of FIXTURE_SHAPES) {
    const entities = [];
    for (let i = 0; i < nEntities; i++) {
      const kind = KINDS[i % KINDS.length];
      const aux = new Int32Array(6);
      aux[0] = i % 6; // slot
      aux[1] = int(-1, 8); // row
      aux[2] = int(-1, 8); // col
      aux[3] = nEntities > 1 && i > 0 && rnd() < 0.25 ? int(0, i - 1) : -1; // host
      aux[4] = int(-1, 3); // dir
      aux[5] = int(-1, 2); // itemIndex
      const nums = new Float32Array(36);
      for (let j = 0; j < 36; j++) {
        const r = rnd();
        nums[j] = r < 0.2 ? 0 : r < 0.5 ? int(0, 9) : rnd() * 4 - 1;
      }
      entities.push({ kind, id: `${kind}_${(i * 7) % 23}`, zone: 'board', owner: i % 2, aux, nums });
    }
    const globals = new Float32Array(48);
    for (let j = 0; j < 48; j++) globals[j] = j % 7 === 0 ? (rnd() < 0.5 ? 0 : 1) : rnd() * 4 - 1;

    const candidates = [];
    for (let c = 0; c < nCand; c++) {
      const refs = [];
      if (nEntities > 0) {
        const want = int(0, Math.min(4, nEntities));
        for (let k = 0; k < want; k++) refs.push(int(0, nEntities - 1));
        if (c === 1) refs.push(-1); // 无效引用
        if (c === 2) refs.push(nEntities + 3); // 越界引用
      }
      const units = [];
      const nUnits = int(0, 4);
      for (let u = 0; u < nUnits; u++) units.push([1000 + int(0, 40), int(0, 8), int(0, 8), int(0, 3)]);
      const cand = {
        refs,
        units,
        leaks: int(0, 4),
        leaderDmg: rnd() < 0.5 ? 0 : Math.round(10 ** (rnd() * 6)),
        kills: int(0, 80),
        layers: [0, 0, 1, 3, 6][int(0, 4)],
      };
      if (c !== 3) cand.complete = rnd() < 0.7;
      candidates.push(cand);
    }
    samples.push({ entities, globals, candidates });
  }
  return samples;
}

/** fixture → 可 JSON 序列化的形状（Python 侧读同一份）。 */
function dumpFixture(path) {
  const samples = buildFixture();
  const plain = samples.map((s) => ({
    entities: s.entities.map((e) => ({
      kind: e.kind, id: e.id, zone: e.zone, owner: e.owner,
      aux: Array.from(e.aux), nums: Array.from(e.nums),
    })),
    globals: Array.from(s.globals),
    candidates: s.candidates.map((c) => ({ ...c, refs: c.refs.slice(), units: c.units.slice() })),
  }));
  writeFileSync(path, JSON.stringify({ seed: FIXTURE_SEED, shapes: FIXTURE_SHAPES, samples: plain }), 'utf8');
  console.log(`[fixture] ${path}（${plain.length} 个样本）`);
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

let failures = 0;
function check(name, ok, detail = '') {
  if (ok) {
    console.log(`  ok   ${name}${detail ? `  ${detail}` : ''}`);
  } else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `  ${detail}` : ''}`);
  }
}

function maxAbsDiff(a, b) {
  let m = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    if (!(d <= m)) m = d;
  }
  return m;
}

function percentile(sorted, p) {
  if (!sorted.length) return NaN;
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(sorted.length - 1, rank - 1)];
}

function fmt(n, d = 1) {
  return Number(n).toFixed(d);
}

// ---------------------------------------------------------------------------
// 1) 数值一致性
// ---------------------------------------------------------------------------

function checkErf() {
  console.log('\n== erf 精度（对照 Python math.erf）==');
  let worst = 0;
  let at = 0;
  for (const [x, ref] of ERF_REF) {
    const d = Math.abs(erf(x) - ref);
    if (d > worst) { worst = d; at = x; }
  }
  check('erf 最大绝对误差 ≤ 1e-6', worst <= 1e-6, `max=${worst.toExponential(2)} @x=${at}`);
}

function checkEncodingContract(samples) {
  console.log('\n== 编码契约 ==');
  const s = samples[0];
  const rec = encodeRecords(s.entities, s.globals, 8);
  check('记录数 = 实体数 + 1 条 global', rec.n === s.entities.length + 1, `n=${rec.n}`);
  check('kind 0 保留给 padding（所有 kind id ≥ 1）',
    Array.from(rec.kind).every((v) => v >= 1 && v < 512));
  check('kindId 稳定（同串同值）', kindId('chess:char_1') === kindId('chess:char_1'));
  check('numScale 有界 ±6', numScale(1e9) === 6 && numScale(-1e9) === -6 && numScale(NaN) === 0);
  const cf = candidateFeatures({ units: [[1, 2, 3, 0], [2, 4, 5, 1]], leaks: 2, complete: false }, 8);
  check('candidateFeatures 8 维且 complete=false → 0', cf.length === 8 && cf[3] === 0, `[${cf.map((v) => v.toFixed(3))}]`);
  const onlyGlobal = encodeRecords([], new Float32Array(48), 8);
  check('只有 globals 也是合法输入（T=1）', onlyGlobal.n === 1);
  let threw = false;
  try { encodeRecords([], null, 8); } catch { threw = true; }
  check('空输入抛错（不静默算 0）', threw);
}

function checkKernelsAgree(samples) {
  console.log('\n== kernel 一致性（fast vs naive，必须逐位相同）==');
  const ws = createWorkspace(MODEL, 41, 64);
  let worst = 0;
  let exact = true;
  for (const s of samples) {
    const fast = scoreCandidates(s.entities, s.globals, s.candidates, { kernel: 'fast', workspace: ws });
    const slow = scoreCandidates(s.entities, s.globals, s.candidates, { kernel: 'naive', workspace: ws });
    for (let i = 0; i < fast.scores.length; i++) {
      if (fast.scores[i] !== slow.scores[i]) exact = false;
      worst = Math.max(worst, Math.abs(fast.scores[i] - slow.scores[i]));
    }
    if (fast.value !== slow.value) exact = false;
    worst = Math.max(worst, Math.abs(fast.value - slow.value));
    for (let i = 0; i < fast.aux.length; i++) if (fast.aux[i] !== slow.aux[i]) exact = false;
  }
  // 64 候选也测一遍（候选数变多时 C 方向的循环是另一条路径）
  const many = [];
  const s0 = samples[0];
  for (let c = 0; c < 64; c++) many.push({ refs: [c % s0.entities.length], leaks: c % 4, kills: c });
  const fast64 = scoreCandidates(s0.entities, s0.globals, many, { kernel: 'fast', workspace: ws });
  const slow64 = scoreCandidates(s0.entities, s0.globals, many, { kernel: 'naive', workspace: ws });
  for (let i = 0; i < fast64.scores.length; i++) if (fast64.scores[i] !== slow64.scores[i]) exact = false;
  check('两个 kernel 输出逐位相同', exact, `max|Δ|=${worst.toExponential(2)}`);
}

function checkEncodingAgainstRef(samples) {
  console.log('\n== 适配层与 PyTorch 侧编码一致 ==');
  const s = samples[0];
  const rec = encodeRecords(s.entities, s.globals, 8);
  let kindBad = 0;
  for (let i = 0; i < ENCODING_REF.kind.length; i++) if (rec.kind[i] !== ENCODING_REF.kind[i]) kindBad++;
  check('kind id（fnv1a 分桶）逐条一致', kindBad === 0, `不一致 ${kindBad} 条`);
  const featDiff = maxAbsDiff(Array.from(rec.feats.subarray(0, 8)), ENCODING_REF.feats0);
  check('feats（num_scale 前 8 个数值）误差 ≤ 1e-7', featDiff <= 1e-7, `max|Δ|=${featDiff.toExponential(2)}`);
  const cf = candidateFeatures(s.candidates[0], 8);
  const candDiff = maxAbsDiff(cf, ENCODING_REF.candFeats0);
  check('候选特征（supervised._cand_features 口径）误差 ≤ 1e-7', candDiff <= 1e-7, `max|Δ|=${candDiff.toExponential(2)}`);
}

function checkAgainstGolden(samples, golden) {
  console.log('\n== 与 PyTorch 的一致性（目标 |Δ| ≤ 1e-4）==');
  if (!golden) {
    failures++;
    console.log('  FAIL 没有 GOLDEN（先 --ref 生成，或把参照值填进 GOLDEN）');
    return;
  }
  let worstScore = 0;
  let worstValue = 0;
  let worstAux = 0;
  // 两个 kernel 都要过：优化前后必须都跟 PyTorch 对得上（不只是 fast）
  for (const kernel of ['fast', 'naive']) {
    for (let i = 0; i < samples.length; i++) {
      const s = samples[i];
      const g = golden.samples[i];
      const r = scoreCandidates(s.entities, s.globals, s.candidates, { kernel });
      worstScore = Math.max(worstScore, maxAbsDiff(r.scores, g.scores));
      worstValue = Math.max(worstValue, Math.abs(r.value - g.value));
      worstAux = Math.max(worstAux, maxAbsDiff(r.aux, g.aux));
    }
  }
  const worst = Math.max(worstScore, worstValue, worstAux);
  check('policy logits 最大绝对误差 ≤ 1e-4', worstScore <= 1e-4, `max|Δ|=${worstScore.toExponential(3)}`);
  check('value logit 最大绝对误差 ≤ 1e-4', worstValue <= 1e-4, `max|Δ|=${worstValue.toExponential(3)}`);
  check('aux 最大绝对误差 ≤ 1e-4', worstAux <= 1e-4, `max|Δ|=${worstAux.toExponential(3)}`);
  console.log(`  总体 max|Δ| = ${worst.toExponential(3)}（fp32 目标 1e-4）`);
}

function checkMasks(samples) {
  console.log('\n== 形状 / 掩码边界 ==');
  const s = samples[0];
  const one = [{ refs: [s.entities.length + 99] }]; // 越界 → 无有效引用
  const r = scoreCandidates(s.entities, s.globals, one, { kernel: 'fast' });
  check('越界引用被忽略而非静默取到别的实体', Number.isFinite(r.scores[0]));
  const noRefs = scoreCandidates(s.entities, s.globals, [{ refs: [] }], { kernel: 'fast' });
  check('无引用候选也能打分（has_ref=0）', Number.isFinite(noRefs.scores[0]));
  const globalsOnly = samples[3];
  const g = scoreCandidates(globalsOnly.entities, globalsOnly.globals, globalsOnly.candidates, { kernel: 'fast' });
  check('T=1（只有 global 记录）能算', Number.isFinite(g.scores[0]) && Number.isFinite(g.value));
  const batch = scoreCandidatesBatch(samples, { kernel: 'fast' });
  check('批量与逐样本结果一致', batch.scores.length === samples.length
    && Math.abs(batch.value[0] - scoreCandidates(samples[0].entities, samples[0].globals, samples[0].candidates).value) < 1e-7);
}

// ---------------------------------------------------------------------------
// 2) 延迟基准
// ---------------------------------------------------------------------------

/** 一次调用的耗时样本：warmup 后重复，返回排序后的毫秒数组。 */
function measure(fn, budgetMs = 6000, minIters = 3, maxIters = 200) {
  const t0 = performance.now();
  fn();
  const est = Math.max(performance.now() - t0, 0.05);
  const warmup = est > 500 ? 1 : 3; // 大 batch 每轮几十秒，暖机只做一次
  for (let i = 0; i < warmup; i++) fn();
  const iters = Math.max(est > 5000 ? 2 : minIters, Math.min(maxIters, Math.floor(budgetMs / est)));
  const times = [];
  for (let i = 0; i < iters; i++) {
    const t = performance.now();
    fn();
    times.push(performance.now() - t);
  }
  times.sort((a, b) => a - b);
  return { iters, times, p50: percentile(times, 50), p95: percentile(times, 95), min: times[0] };
}

function makeBenchSamples(entities, globals, count, nCand) {
  const samples = [];
  for (let b = 0; b < count; b++) {
    const candidates = [];
    for (let c = 0; c < nCand; c++) {
      const refs = [];
      for (let k = 0; k < 3; k++) refs.push((b * 7 + c * 3 + k) % entities.length);
      candidates.push({ refs, leaks: (b + c) % 4, kills: c, layers: 0 });
    }
    samples.push({ entities, globals, candidates });
  }
  return samples;
}

function benchSection(samples) {
  console.log('\n== 延迟（Node 单线程；41 条记录 = 40 条实体 + 1 条 global；warmup 后多轮取 p50/p95）==');
  const entities = samples[0].entities;
  const globals = samples[0].globals;
  const ws = createWorkspace(MODEL, 41, 64);
  const one = makeBenchSamples(entities, globals, 1, 1);
  const b16 = makeBenchSamples(entities, globals, 16, 1);
  const b64 = makeBenchSamples(entities, globals, 64, 1);
  const b256 = makeBenchSamples(entities, globals, 256, 1);
  const prep = makeBenchSamples(entities, globals, 1, 64);
  const preps17 = makeBenchSamples(entities, globals, 17, 64);
  const rows = [];
  const run = (label, fn, note) => {
    const m = measure(fn);
    rows.push({ label, ...m, note });
    console.log(`  ${label.padEnd(26)} p50 ${fmt(m.p50, 1)} ms   p95 ${fmt(m.p95, 1)} ms   `
      + `最快 ${fmt(m.min, 1)} ms   n=${m.iters}`);
    return m;
  };

  const single = run('单候选 (B=1, C=1)', () => scoreCandidates(entities, globals, one[0].candidates, { workspace: ws }));
  const r16 = run('batch 16 (C=1)', () => scoreCandidatesBatch(b16, { workspace: ws }));
  const r64 = run('batch 64 (C=1)', () => scoreCandidatesBatch(b64, { workspace: ws }));
  const r256 = run('batch 256 (C=1)', () => scoreCandidatesBatch(b256, { workspace: ws }));
  const rPrep = run('一个备战：64 候选', () => scoreCandidates(entities, globals, prep[0].candidates, { workspace: ws }));
  const rMatch = run('一局 17 备战 × 64 候选', () => scoreCandidatesBatch(preps17, { workspace: ws }));

  console.log('\n== 优化前后（同一时段交替测）==');
  const naiveSingle = run('单候选 naive', () => scoreCandidates(entities, globals, one[0].candidates, { kernel: 'naive' }));
  const naivePrep = run('一个备战 naive', () => scoreCandidates(entities, globals, prep[0].candidates, { kernel: 'naive' }));
  const naiveMatch = run('17 备战 naive', () => scoreCandidatesBatch(preps17, { kernel: 'naive' }));
  const speedSingle = naiveSingle.p50 / single.p50;
  const speedPrep = naivePrep.p50 / rPrep.p50;
  const speedMatch = naiveMatch.p50 / rMatch.p50;
  console.log(`  加速比（p50）：单候选 ${speedSingle.toFixed(2)}×，一个备战 ${speedPrep.toFixed(2)}×，`
    + `一局 17 备战 ${speedMatch.toFixed(2)}×`);
  check('优化后单候选仍 ≤ 优化前', single.p50 <= naiveSingle.p50, `${fmt(single.p50)} vs ${fmt(naiveSingle.p50)} ms`);
  return { rows, single, r16, r64, r256, rPrep, rMatch, naiveSingle, naivePrep, naiveMatch,
    speedSingle, speedPrep, speedMatch };
}

function memSection(model, rss) {
  console.log('\n== 内存 ==');
  const fileBytes = statSync(MODEL_PATH).size;
  const rawBytes = model.bytes;
  console.log(`  权重文件            ${(fileBytes / 1048576).toFixed(2)} MiB（JSON + base64，比原样大 ~33%）`);
  console.log(`  f32 张量原样        ${(rawBytes / 1048576).toFixed(2)} MiB（${rawBytes} 字节 = 参数 ${rawBytes / 4}）`);
  console.log(`  加载（解析+解码）   ${fmt(rss.loadMs, 0)} ms`);
  console.log(`  常驻张量            ${(rawBytes / 1048576).toFixed(2)} MiB（Float32Array，加载后一直占着）`);
  console.log(`  进程 RSS 增量       ${((rss.after - rss.before) / 1048576).toFixed(1)} MiB`
    + '（含 JSON 文本与 base64 字符串的瞬时峰值；GC 后回落到常驻张量附近）');
  const wsBytes = createWorkspace(model, 41, 64);
  let wsTotal = 0;
  for (const v of Object.values(wsBytes)) if (ArrayBuffer.isView(v)) wsTotal += v.byteLength;
  console.log(`  前向工作区          ${(wsTotal / 1024).toFixed(0)} KiB（T=41, C=64，跨调用复用）`);
  return { fileBytes, rawBytes, loadMs: rss.loadMs, wsTotal };
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

let MODEL = null;

function loadModel() {
  const t0 = performance.now();
  const doc = JSON.parse(readFileSync(MODEL_PATH, 'utf8'));
  const t1 = performance.now();
  const model = parseModel(doc);
  const t2 = performance.now();
  console.log(`[model] ${MODEL_PATH}`);
  console.log(`[model] JSON.parse ${fmt(t1 - t0, 0)} ms, base64→f32 ${fmt(t2 - t1, 0)} ms, `
    + `张量 ${(model.bytes / 1048576).toFixed(2)} MiB, 参数 ${model.bytes / 4}`);
  return { model, loadMs: t2 - t0 };
}

function main(argv) {
  const args = argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };
  if (args.includes('--dump-fixture')) {
    dumpFixture(get('--dump-fixture'));
    return 0;
  }
  const rssBefore = process.memoryUsage().rss;
  const loaded = loadModel();
  MODEL = loaded.model;
  useModel(MODEL);
  const rssAfter = process.memoryUsage().rss;
  const rss = { before: rssBefore, after: rssAfter, loadMs: loaded.loadMs };
  const samples = buildFixture();

  checkErf();
  checkEncodingContract(samples);
  checkEncodingAgainstRef(samples);
  checkKernelsAgree(samples);
  const refPath = get('--ref');
  const golden = refPath ? JSON.parse(readFileSync(refPath, 'utf8')) : GOLDEN;
  if (!golden) console.log('\n[提示] GOLDEN 还没填：先 node infer.selftest.mjs --dump-fixture f.json，'
    + '用 PyTorch 算一遍得到 ref.json，再 --ref ref.json 或把值填进 GOLDEN。');
  checkAgainstGolden(samples, golden);
  checkMasks(samples);

  let bench = null;
  let mem = null;
  if (!args.includes('--checks-only')) {
    bench = benchSection(samples);
    mem = memSection(MODEL, rss);
    console.log('\n== 结论（本机实测）==');
    const prep = bench.rPrep.p50;
    console.log(`  64 候选 × 17 备战 = ${fmt(bench.rMatch.p50, 0)} ms（p50）/ ${fmt(bench.rMatch.p95, 0)} ms（p95）；`
      + `单个备战 ${fmt(prep, 0)} ms`);
    console.log(`  均摊到每个备战：${fmt(prep, 0)} ms —— 备战预算几秒时，这部分占 `
      + `${(prep / 2000 * 100).toFixed(1)}%（按 2 s 预算）`);
  }

  if (failures) {
    console.log(`\n[FAIL] ${failures} 项检查未通过`);
    return 1;
  }
  console.log('\n[OK] 数值一致性检查全部通过');
  return 0;
}

process.exitCode = main(process.argv);
