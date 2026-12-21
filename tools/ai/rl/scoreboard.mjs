#!/usr/bin/env node
// tools/ai/rl/scoreboard.mjs
// 生成 tools/ai/rl/scoreboard.html（自包含：内联 CSS + 内联 SVG，无脚本、无外部资源）。
//
// 数据来源：
//   * out/wide-pool/eval.json               —— 宽池 K 曲线、CI、成本、数据规模（实时读取）
//   * out/wide-pool/wide-pool-manifest.json —— 宽池真跑与保真（实时读取）
//   * out/models/listwise-report.json       —— pairwise / ridge 的 top-1、τ、Δ(rank)（实时读取）
//   * out/wide-pool-reeval/reeval.json      —— pairwise 复核：交付 pair / 宽池重训 / 宽池微调 / 修正 ridge 的 K 曲线（实时读取）
//   * NOTES-*.md / PROGRESS.md              —— 只有 NOTES 才有的基准与成本数字（常量，见 NOTES_CONST）
//
// 用法：node tools/ai/rl/scoreboard.mjs
// 规则：本脚本只读既有产物、只写 scoreboard.html，不训练、不改数据、不联网。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_FILE = path.join(HERE, 'scoreboard.html');

// listwise-report.json 是按 Python json 的默认行为写出的，含裸 NaN（例如纯 pairwise 的 MAE）；
// 标准 JSON.parse 不接受 NaN，这里只在数字位置把它转成 null（与 Python 读回的含义一致：无此读数）。
const readJson = (rel) => {
  const text = fs.readFileSync(path.join(HERE, rel), 'utf8')
    .replace(/([:[,]\s*)NaN(?=\s*[,}\]])/g, '$1null')
    .replace(/([:[,]\s*)-?Infinity(?=\s*[,}\]])/g, '$1null');
  return JSON.parse(text);
};

const ev = readJson('out/wide-pool/eval.json');
const lw = readJson('out/models/listwise-report.json');
const manifest = readJson('out/wide-pool/wide-pool-manifest.json');
const ree = readJson('out/wide-pool-reeval/reeval.json');

const report = ev.report;
const table = report.table;
const diag = report.diag;
const budget = report.budget;
const dataset = ev.dataset;
const split = ev.split;
const b6 = report.b6;
const perfect = diag.perfectScreener;

const pair = lw.runs.pair.selectors.mu;
const reg = lw.runs.reg.selectors.mu;
const ridgeBase = lw.ridge.base;
const ridgeRel2 = lw.ridge['base+rel2'];

// 复核：K=5 起才进入决策区（K=1/2/4 所有变体都显著为正、更差），图上只画 5–16。
const rePair = ree.report.pair;
const reRidge = ree.report.ridgeCorrected;
const reRetrained = ree.report.pairRetrainedWide;
const reFinetuned = ree.report.pairFinetunedWide;
const reRel2 = ree.report.pairRel2;
const reStats = ree.ablations.teacherStats;
const reTau = ree.ablations.pair;

// ---------------------------------------------------------------------------
// 只在 NOTES / PROGRESS 里出现的数字：原样引用，不在本脚本重算。
// 改动 NOTES 时同步这里；带 % 的为百分数数值（15.28 = 15.28%）。
// ---------------------------------------------------------------------------
const NOTES_CONST = {
  // NOTES-encoder-v2 §5（同一份 val，7,742 行 / 53,535 候选）
  top1Random: 15.28,   // 随机 1/C
  top1Cand0: 26.79,    // 永远选候选 0
  // NOTES-tabular-probe §3（报告集 3,990 判别行）
  top1V1: 14.78,       // Transformer v1 base，判别行；全行 16.84%
  top1RidgeOld: 36.0,  // 岭回归 primary（299 维，α=1e5）
  regretRidgeOld: 0.879, // ΔN rankable
  regretEngine: 0.030,   // 引擎跑 ~6.9 场真 Battle
  regretCand0: 2.767,    // ΔN rankable
  // PROGRESS §2.1 / §2：Transformer v2 的 argmin 修正后读数
  top1V2: 13.3,
  // PROGRESS §1.4（teacher 数据）
  trainRows: 75000,
  trainCandidates: 456249,
  trainMatches: 6300,
  trainMainRows: 49976,
  trainEarlyRows: 25024,
  trainGbs: 0.478,
  trainHours: 2.05,
  // PROGRESS §1.5（推理与训练栈）
  jsMs64: 8.48,
  weightsMib: 21.37,
  jsMaxErr: '1.56e-7',
  trainSecs: 180,
  trainEpochs: 12,
  trainEpochRows: 42000,
  trainVramGbs: 1.5,
  // PROGRESS §1.2（宽度本身有回报）
  best64RandomPct: -26.0,
  best64GreedyPct: -37.8,
  // NOTES-wide-pool §6（误差来源）
  muLeaksOrigin: 8.617,
  muLeaksMutant: 9.400,
  mutantSharePct: 86,
};

// ---------------------------------------------------------------------------
// 小工具与自检
// ---------------------------------------------------------------------------
const fmt = (x, d = 3) => Number(x).toFixed(d);
const sign = (x, d = 3) => {
  if (Math.abs(x) < 0.5 * 10 ** -d) return `±${Math.abs(x).toFixed(d)}`;
  return `${x > 0 ? '+' : '−'}${Math.abs(x).toFixed(d)}`;
};
const pct1 = (x) => `${(x * 100).toFixed(1)}%`;
const esc = (s) => String(s)
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;');

function expectClose(actual, expected, tol, label) {
  if (!(Math.abs(actual - expected) <= tol)) {
    throw new Error(`[scoreboard] ${label}: 读到 ${actual}，预期约 ${expected}（容差 ${tol}）`);
  }
}

// 防止 JSON 变了下游数字却静默变化：对关键读数做一次校验。
expectClose(pair.tau_mean, 0.2666, 0.0002, 'pairwise τ');
expectClose(pair.top1_minleaks_disc * 100, 35.54, 0.05, 'pairwise top-1①');
expectClose(pair.top1_rank_minleaks_disc * 100, 63.73, 0.05, 'pairwise top-1②');
expectClose(pair.delta_rank, 0.7189, 0.0005, 'pairwise Δ(rank)');
expectClose(b6, 5.7037, 0.001, 'wide-pool B6');
expectClose(perfect, 4.2936, 0.001, 'wide-pool 完美筛选器');
expectClose(table['5'].deltaNet, 0.2661, 0.0005, 'K=5 Δ');
expectClose(table['6'].deltaNet, 0.0947, 0.0005, 'K=6 Δ');
expectClose(table['7'].deltaNet, -0.1043, 0.0005, 'K=7 Δ');
expectClose(diag.kendallTauMean, 0.1867, 0.0005, 'wide-pool ridge τ');
expectClose(ridgeBase.tau_mean, 0.2195, 0.0005, 'ridge base τ');

// 复核读数（NOTES-wide-pool-reeval.md §3、§6）：防止 reeval.json 变了看板却静默走样。
expectClose(rePair.table['5'].deltaNet, 0.4252, 0.0005, '复核 交付 pair K=5 Δ');
expectClose(rePair.table['5'].ci95Net[0], 0.2209, 0.0005, '复核 交付 pair K=5 CI 下界');
expectClose(rePair.table['6'].deltaNet, 0.2359, 0.0005, '复核 交付 pair K=6 Δ');
expectClose(rePair.table['6'].ci95Net[0], 0.0412, 0.0005, '复核 交付 pair K=6 CI 下界');
expectClose(rePair.diag.kendallTauMean, 0.0661, 0.0005, '复核 交付 pair 宽池 τ');
expectClose(reFinetuned.table['5'].deltaNet, 0.1591, 0.0005, '复核 微调 pair K=5 Δ');
expectClose(reFinetuned.table['6'].deltaNet, -0.0508, 0.0005, '复核 微调 pair K=6 Δ');
expectClose(reFinetuned.table['7'].deltaNet, -0.1523, 0.0005, '复核 微调 pair K=7 Δ');
expectClose(reFinetuned.table['8'].deltaNet, -0.2305, 0.0005, '复核 微调 pair K=8 Δ');
expectClose(reFinetuned.table['16'].deltaNet, -0.823, 0.0005, '复核 微调 pair K=16 Δ');
expectClose(reFinetuned.diag.kendallTauMean, 0.193, 0.0005, '复核 微调 pair 宽池 τ');
expectClose(reRidge.table['5'].deltaNet, 0.2661, 0.0005, '复核 ridge K=5 Δ');
expectClose(reRidge.table['6'].deltaNet, 0.0947, 0.0005, '复核 ridge K=6 Δ');
expectClose(reRidge.table['7'].deltaNet, -0.1043, 0.0005, '复核 ridge K=7 Δ');
expectClose(reRidge.diag.kendallTauMean, 0.1867, 0.0005, '复核 ridge τ');
expectClose(reTau.origOnlyTeacherRankable.tauMean, 0.3893, 0.0005, '复核 orig-only τ');
expectClose(reTau.origOnlyTeacherRankable.top1MinLeaks * 100, 79.42, 0.05, '复核 orig-only top-1');
expectClose(reStats.teacherStop / reStats.origCandidates * 100, 39.8, 0.05, '复核 teacher stop 占比');

// 修正 ridge 必须与上一轮宽池逐位一致（NOTES-wide-pool-reeval §0.3、§3.7）。
if (ree.fidelity.maxAbsDiffVsPrevious !== 0) {
  throw new Error(`[scoreboard] 复核 ridge 与上一轮不一致：maxAbsDiffVsPrevious=${ree.fidelity.maxAbsDiffVsPrevious}`);
}
for (const k of Object.keys(reRidge.table)) {
  expectClose(reRidge.table[k].deltaNet, table[k].deltaNet, 1e-9, `复核 ridge 复现 K=${k} Δ`);
  expectClose(reRidge.table[k].ci95Net[0], table[k].ci95Net[0], 1e-9, `复核 ridge 复现 K=${k} CI 下界`);
  expectClose(reRidge.table[k].ci95Net[1], table[k].ci95Net[1], 1e-9, `复核 ridge 复现 K=${k} CI 上界`);
}

// ---------------------------------------------------------------------------
// SVG：阶梯图（top-1①）
// ---------------------------------------------------------------------------
function svgLadder(rows) {
  const W = 1120;
  const H = 392;
  const x0 = 272;
  const x1 = 1076;
  const top = 48;
  const rowH = 42;
  const barH = 20;
  const plotBottom = top + rows.length * rowH;
  const sx = (v) => x0 + (v / 100) * (x1 - x0);
  const p = [];
  const desc = rows.map((r) => `${r.label} ${r.disp}`).join('，');
  p.push(`<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="ladderTitle ladderDesc">`);
  p.push('<title id="ladderTitle">top-1① 阶梯图：在约 6 个候选里挑中最好那个的比例</title>');
  p.push(`<desc id="ladderDesc">${esc(desc)}</desc>`);
  for (const t of [0, 25, 50, 75, 100]) {
    const dash = t === 0 || t === 100 ? '' : ' stroke-dasharray="3 5"';
    p.push(`<line x1="${sx(t)}" y1="${top - 8}" x2="${sx(t)}" y2="${plotBottom}" stroke="#22314f" stroke-width="1"${dash}/>`);
    p.push(`<text x="${sx(t)}" y="${plotBottom + 20}" text-anchor="middle" class="ax">${t}%</text>`);
  }
  p.push(`<text x="${x0}" y="24" class="cap">top-1① · 命中本行最小漏怪的比例（越高越好）</text>`);
  p.push(`<text x="${x1}" y="24" text-anchor="end" class="cap">每行约 6 个候选，全部真跑过 Battle</text>`);
  rows.forEach((row, i) => {
    if (i === 2 || i === 4 || i === 6) {
      const ySep = top + i * rowH - 7;
      p.push(`<line x1="14" y1="${ySep}" x2="${x1}" y2="${ySep}" stroke="#1e2a44" stroke-width="1" stroke-dasharray="2 6"/>`);
    }
    const yc = top + i * rowH + rowH / 2;
    const w = Math.max(2, (row.value / 100) * (x1 - x0));
    p.push(`<circle cx="15" cy="${yc}" r="4" fill="${row.color}"/>`);
    p.push(`<text x="26" y="${yc + 4.6}" class="lbl">${esc(row.label)}</text>`);
    p.push(`<text x="260" y="${yc + 4.6}" text-anchor="end" class="val">${esc(row.disp)}</text>`);
    p.push(`<rect x="${x0}" y="${yc - barH / 2}" width="${x1 - x0}" height="${barH}" rx="5" fill="#12203a"/>`);
    p.push(`<rect x="${x0}" y="${yc - barH / 2}" width="${w.toFixed(1)}" height="${barH}" rx="5" fill="${row.color}" fill-opacity="0.92"/>`);
  });
  p.push('</svg>');
  return p.join('\n');
}

// ---------------------------------------------------------------------------
// SVG：τ / 两两比较（同序比例）
// ---------------------------------------------------------------------------
function svgTauBars(rows) {
  const W = 560;
  const H = 206;
  const x0 = 166;
  const x1 = 532;
  const top = 22;
  const rowH = 48;
  const barH = 22;
  const plotBottom = top + rows.length * rowH;
  const sx = (v) => x0 + (v / 100) * (x1 - x0);
  const p = [];
  const desc = rows.map((r) => `${r.label} ${r.disp}`).join('，');
  p.push(`<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="tauTitle tauDesc">`);
  p.push('<title id="tauTitle">两两比较：候选对同序的比例</title>');
  p.push(`<desc id="tauDesc">${esc(desc)}</desc>`);
  for (const t of [0, 50, 100]) {
    p.push(`<line x1="${sx(t)}" y1="${top - 4}" x2="${sx(t)}" y2="${plotBottom}" stroke="#22314f" stroke-width="1" stroke-dasharray="3 5"/>`);
    p.push(`<text x="${sx(t)}" y="${plotBottom + 18}" text-anchor="middle" class="ax">${t}%</text>`);
  }
  rows.forEach((row, i) => {
    const yc = top + i * rowH + rowH / 2;
    const w = (row.value / 100) * (x1 - x0);
    const inside = row.value > 88;
    p.push(`<text x="10" y="${yc + 4.6}" class="lbl">${esc(row.label)}</text>`);
    p.push(`<rect x="${x0}" y="${yc - barH / 2}" width="${x1 - x0}" height="${barH}" rx="5" fill="#12203a"/>`);
    p.push(`<rect x="${x0}" y="${yc - barH / 2}" width="${w.toFixed(1)}" height="${barH}" rx="5" fill="${row.color}" fill-opacity="0.92"/>`);
    if (inside) {
      p.push(`<text x="${(x0 + w - 9).toFixed(1)}" y="${yc + 4.6}" text-anchor="end" class="val inside">${esc(row.disp)}</text>`);
    } else {
      p.push(`<text x="${(x0 + w + 9).toFixed(1)}" y="${yc + 4.6}" class="val">${esc(row.disp)}</text>`);
    }
  });
  p.push('</svg>');
  return p.join('\n');
}

// ---------------------------------------------------------------------------
// SVG：漏怪代价（模型 top-1 比本行最好的候选多漏多少）
// ---------------------------------------------------------------------------
function svgRegretBars(rows) {
  const W = 640;
  const H = 232;
  const x0 = 176;
  const x1 = 604;
  const top = 30;
  const rowH = 42;
  const barH = 20;
  const maxV = 3.0;
  const plotBottom = top + rows.length * rowH;
  const sx = (v) => x0 + (v / maxV) * (x1 - x0);
  const p = [];
  const desc = rows.map((r) => `${r.label} ${r.disp} 个漏怪`).join('，');
  p.push(`<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="regretTitle regretDesc">`);
  p.push('<title id="regretTitle">漏怪代价：模型挑的候选平均比本行最好的候选多漏多少</title>');
  p.push(`<desc id="regretDesc">${esc(desc)}</desc>`);
  for (const t of [0, 1, 2, 3]) {
    p.push(`<line x1="${sx(t)}" y1="${top - 6}" x2="${sx(t)}" y2="${plotBottom}" stroke="#22314f" stroke-width="1" stroke-dasharray="${t === 0 ? '' : '3 5'}"/>`);
    p.push(`<text x="${sx(t)}" y="${plotBottom + 18}" text-anchor="middle" class="ax">${t}</text>`);
  }
  p.push(`<text x="${x0}" y="20" class="cap">平均多漏的怪（漏怪数，越低越好）</text>`);
  rows.forEach((row, i) => {
    const yc = top + i * rowH + rowH / 2;
    const w = Math.max(2, (row.value / maxV) * (x1 - x0));
    const inside = row.value > 2.45;
    p.push(`<circle cx="15" cy="${yc}" r="4" fill="${row.color}"/>`);
    p.push(`<text x="26" y="${yc + 4.6}" class="lbl">${esc(row.label)}</text>`);
    p.push(`<rect x="${x0}" y="${yc - barH / 2}" width="${x1 - x0}" height="${barH}" rx="5" fill="#12203a"/>`);
    p.push(`<rect x="${x0}" y="${yc - barH / 2}" width="${w.toFixed(1)}" height="${barH}" rx="5" fill="${row.color}" fill-opacity="0.92"/>`);
    if (inside) {
      p.push(`<text x="${(x0 + w - 9).toFixed(1)}" y="${yc + 4.6}" text-anchor="end" class="val inside">${esc(row.disp)}</text>`);
    } else {
      p.push(`<text x="${(x0 + w + 9).toFixed(1)}" y="${yc + 4.6}" class="val">${esc(row.disp)}</text>`);
    }
  });
  p.push('</svg>');
  return p.join('\n');
}

// ---------------------------------------------------------------------------
// SVG：宽池 K 曲线（Δ vs B6，带 95% CI）
// ---------------------------------------------------------------------------
function svgKCurve(points, opts) {
  const { b6v, perfectV } = opts;
  const W = 1120;
  const H = 436;
  const L = 74;
  const R = 36;
  const T = 50;
  const B = 92;
  const x1 = W - R;
  const yTop = T;
  const yBot = H - B;
  const yMin = -1.6;
  const yMax = 3.0;
  const sy = (v) => yTop + ((yMax - v) / (yMax - yMin)) * (yBot - yTop);
  const xs = points.map((_, i) => L + 36 + (i * (x1 - L - 72)) / (points.length - 1));
  const p = [];
  p.push(`<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="kTitle kDesc">`);
  p.push('<title id="kTitle">宽池筛选 K 曲线：模型 top-K 与 B6 的漏怪差</title>');
  p.push('<desc id="kDesc">K 从 1 到 16（取 1、4、5、6、7、8、16），纵轴为模型 top-K 漏怪减去 B6。该曲线使用修正后的岭回归筛选器：K=6 与 K=7 的 95% 置信区间跨 0；K=8 与 K=16 显著更好但要更多时间。换成 pairwise 的复核见第 05 块，结论不变：网络筛选不值。</desc>');
  p.push(`<text x="${L}" y="24" class="cap">Δ 漏怪 vs B6（负 = 比 B6 少漏；0 = 与 B6 打平）</text>`);
  p.push(`<text x="${x1}" y="24" text-anchor="end" class="cap">报告半 729 行 / 96 场 · B6 = ${b6v.toFixed(3)}</text>`);
  for (const tv of [-1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2, 2.5, 3]) {
    const y = sy(tv);
    p.push(`<line x1="${L}" y1="${y.toFixed(1)}" x2="${x1}" y2="${y.toFixed(1)}" stroke="#1c2a45" stroke-width="1" stroke-dasharray="${tv === 0 ? '' : '2 5'}"/>`);
    const label = tv > 0 ? `+${tv}` : `${tv}`;
    p.push(`<text x="${L - 10}" y="${(y + 3.8).toFixed(1)}" text-anchor="end" class="ax">${label}</text>`);
  }
  p.push(`<line x1="${L}" y1="${sy(0).toFixed(1)}" x2="${x1}" y2="${sy(0).toFixed(1)}" stroke="#8fa3bf" stroke-width="1.4"/>`);
  p.push(`<text x="${L + 6}" y="${(sy(0) - 6).toFixed(1)}" class="cap">B6 基线 0</text>`);

  const yPerfect = sy(perfectV - b6v);
  p.push(`<line x1="${L}" y1="${yPerfect.toFixed(1)}" x2="${x1}" y2="${yPerfect.toFixed(1)}" stroke="#34d399" stroke-width="1.3" stroke-dasharray="7 5" opacity="0.75"/>`);
  p.push(`<text x="${L + 8}" y="${(yPerfect + 15).toFixed(1)}" class="cap" style="fill:#6ee7b7">完美筛选器 ${perfectV.toFixed(3)}（Δ ${sign(perfectV - b6v, 3)}）</text>`);

  // 同预算不筛：前缀 best-of-K
  const prePts = points.map((pt, i) => `${xs[i].toFixed(1)},${sy(pt.prefixDelta).toFixed(1)}`).join(' ');
  p.push(`<polyline points="${prePts}" fill="none" stroke="#7b8daa" stroke-width="1.6" stroke-dasharray="6 5" opacity="0.9"/>`);
  points.forEach((pt, i) => {
    p.push(`<circle cx="${xs[i].toFixed(1)}" cy="${sy(pt.prefixDelta).toFixed(1)}" r="3.2" fill="#7b8daa"/>`);
  });

  // 模型线
  const linePts = points.map((pt, i) => `${xs[i].toFixed(1)},${sy(pt.delta).toFixed(1)}`).join(' ');
  p.push(`<polyline points="${linePts}" fill="none" stroke="#b6c6dd" stroke-width="1.5" opacity="0.75"/>`);

  const statusColor = (ci) => (ci[0] > 0 ? '#fb7185' : ci[1] < 0 ? '#34d399' : '#fbbf24');
  points.forEach((pt, i) => {
    const x = xs[i];
    const y = sy(pt.delta);
    const col = statusColor(pt.ci);
    const yLo = sy(pt.ci[0]);
    const yHi = sy(pt.ci[1]);
    p.push(`<line x1="${x.toFixed(1)}" y1="${yHi.toFixed(1)}" x2="${x.toFixed(1)}" y2="${yLo.toFixed(1)}" stroke="${col}" stroke-width="2" opacity="0.9"/>`);
    p.push(`<line x1="${(x - 5).toFixed(1)}" y1="${yHi.toFixed(1)}" x2="${(x + 5).toFixed(1)}" y2="${yHi.toFixed(1)}" stroke="${col}" stroke-width="2"/>`);
    p.push(`<line x1="${(x - 5).toFixed(1)}" y1="${yLo.toFixed(1)}" x2="${(x + 5).toFixed(1)}" y2="${yLo.toFixed(1)}" stroke="${col}" stroke-width="2"/>`);
    if (pt.ci[0] <= 0 && pt.ci[1] >= 0) {
      p.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="10" fill="none" stroke="#fbbf24" stroke-width="1.3" opacity="0.85"/>`);
    }
    p.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="5.5" fill="${col}" stroke="#0b1220" stroke-width="1.5"/>`);
    const above = pt.delta > 0;
    const ly = above ? y - 14 : y + 22;
    p.push(`<text x="${x.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" class="kval" style="fill:${col}">${sign(pt.delta, 3)}</text>`);
    p.push(`<text x="${x.toFixed(1)}" y="${(yBot + 24).toFixed(1)}" text-anchor="middle" class="ax" style="fill:#cbd5e1;font-size:12px">K=${pt.k}</text>`);
    if (pt.cost) {
      p.push(`<text x="${x.toFixed(1)}" y="${(yBot + 43).toFixed(1)}" text-anchor="middle" class="ax" style="fill:${pt.costColor}">${esc(pt.cost)}</text>`);
    }
  });

  const i6 = points.findIndex((pt) => pt.k === 6);
  const i7 = points.findIndex((pt) => pt.k === 7);
  if (i6 >= 0 && i7 >= 0) {
    const cx = ((xs[i6] + xs[i7]) / 2).toFixed(1);
    p.push(`<rect x="${(Number(cx) - 102).toFixed(1)}" y="118" width="204" height="28" rx="8" fill="#2a2312" stroke="#a17a1f" stroke-width="1"/>`);
    p.push(`<text x="${cx}" y="136.5" text-anchor="middle" class="cap" style="fill:#fde68a;font-size:12.5px">K=6 / K=7：CI 跨 0 → 打平</text>`);
    p.push(`<text x="${cx}" y="${(yBot + 62).toFixed(1)}" text-anchor="middle" class="ax" style="fill:#fbbf24">等预算点 K ≈ ${budget.kAtEqualBudget.toFixed(2)}</text>`);
  }
  p.push('</svg>');
  return p.join('\n');
}

// ---------------------------------------------------------------------------
// SVG：pairwise 复核森林图（K=5–16，每列一档 K；点 = Δ vs B6，横线 = 95% CI）
// ---------------------------------------------------------------------------
function svgPairwiseForest(rows, ks, opts) {
  const { b6v, vMin = -1.05, vMax = 0.85 } = opts;
  const W = 1120;
  const left = 228;
  const right = 16;
  const top = 56;
  const rowH = 62;
  const H = top + rows.length * rowH + 10;
  const colW = (W - left - right) / ks.length;
  const pad = 12;
  const sx = (ci, v) => left + ci * colW + pad + ((v - vMin) / (vMax - vMin)) * (colW - 2 * pad);
  const statusColor = (ci) => (ci[0] > 0 ? '#fb7185' : ci[1] < 0 ? '#34d399' : '#fbbf24');
  const p = [];
  const descParts = rows.map((r) => `${r.label}：${r.cells.map((c) => `K=${c.k} ${sign(c.delta, 3)} [${sign(c.ci[0], 3)}, ${sign(c.ci[1], 3)}]`).join('，')}`);
  p.push(`<svg viewBox="0 0 ${W} ${H}" role="img" aria-labelledby="forestTitle forestDesc">`);
  p.push('<title id="forestTitle">pairwise 复核森林图：K=5 到 K=16 的 Δ 漏怪与 95% 置信区间</title>');
  p.push(`<desc id="forestDesc">${esc(descParts.join('；'))}。Δ 为正表示比 B6 多漏，CI 下界大于 0 记为显著为正（更差）。</desc>`);
  p.push('<text x="16" y="21" class="cap">Δ 漏怪 vs B6（负 = 比 B6 少漏；正 = 多漏 = 更差）</text>');
  p.push(`<text x="${W - right}" y="21" text-anchor="end" class="cap">B6 = ${b6v.toFixed(3)} · 点 = Δ，横线 = 95% bootstrap CI</text>`);
  ks.forEach((k, ci) => {
    const cx = left + ci * colW + colW / 2;
    p.push(`<rect x="${(left + ci * colW + 2).toFixed(1)}" y="28" width="${(colW - 4).toFixed(1)}" height="${H - 38}" rx="9" fill="${ci % 2 ? '#0c1830' : '#0b1528'}" opacity="0.75"/>`);
    p.push(`<text x="${cx.toFixed(1)}" y="47" text-anchor="middle" class="ax" style="fill:#cbd5e1;font-size:12.5px;font-weight:700">K=${k}</text>`);
  });
  rows.forEach((row, ri) => {
    const yRow = top + ri * rowH;
    const yc = yRow + 38;
    p.push(`<circle cx="15" cy="${yc - 6}" r="4" fill="${row.color}"/>`);
    p.push(`<text x="26" y="${yc - 2}" class="lbl" style="font-size:12.5px">${esc(row.label)}</text>`);
    p.push(`<text x="26" y="${yc + 15}" class="ax">${esc(row.sub)}</text>`);
    ks.forEach((k, ci) => {
      const cell = row.cells.find((c) => c.k === k);
      const col = statusColor(cell.ci);
      const x = sx(ci, cell.delta);
      const xa = sx(ci, cell.ci[0]);
      const xb = sx(ci, cell.ci[1]);
      const xZero = sx(ci, 0);
      p.push(`<line x1="${xZero.toFixed(1)}" y1="${(yRow + 8).toFixed(1)}" x2="${xZero.toFixed(1)}" y2="${(yRow + rowH - 4).toFixed(1)}" stroke="#2a3d5e" stroke-width="1" stroke-dasharray="2 4"/>`);
      p.push(`<line x1="${xa.toFixed(1)}" y1="${yc}" x2="${xb.toFixed(1)}" y2="${yc}" stroke="${col}" stroke-width="2" opacity="0.95"/>`);
      p.push(`<line x1="${xa.toFixed(1)}" y1="${yc - 5}" x2="${xa.toFixed(1)}" y2="${yc + 5}" stroke="${col}" stroke-width="2"/>`);
      p.push(`<line x1="${xb.toFixed(1)}" y1="${yc - 5}" x2="${xb.toFixed(1)}" y2="${yc + 5}" stroke="${col}" stroke-width="2"/>`);
      p.push(`<circle cx="${x.toFixed(1)}" cy="${yc}" r="4.6" fill="${col}" stroke="#0b1220" stroke-width="1.4"/>`);
      p.push(`<text x="${x.toFixed(1)}" y="${yc - 13}" text-anchor="middle" class="kval" style="fill:${col};font-size:11.5px">${sign(cell.delta, 3)}</text>`);
    });
    if (ri < rows.length - 1) {
      p.push(`<line x1="14" y1="${yRow + rowH - 3}" x2="${W - right}" y2="${yRow + rowH - 3}" stroke="#1b2a45" stroke-width="1" stroke-dasharray="2 6"/>`);
    }
  });
  p.push(`<text x="${left}" y="${H - 3}" class="ax">每列独立零线；横线触不到零线右侧 = CI 全 &gt; 0（显著为正、更差）；穿过零线 = 跨 0（打平）；全在零线左侧 = 显著为负（更好）</text>`);
  p.push('</svg>');
  return p.join('\n');
}

// ---------------------------------------------------------------------------
// 组装数据视图
// ---------------------------------------------------------------------------
const ladderRows = [
  { label: '随机 1/C', value: NOTES_CONST.top1Random, disp: `${NOTES_CONST.top1Random.toFixed(1)}%`, color: '#64748b' },
  { label: '永远选候选 0', value: NOTES_CONST.top1Cand0, disp: `${NOTES_CONST.top1Cand0.toFixed(1)}%`, color: '#94a3b8' },
  { label: 'Transformer v1', value: NOTES_CONST.top1V1, disp: `${NOTES_CONST.top1V1.toFixed(1)}%`, color: '#fb7185' },
  { label: 'Transformer v2（argmin 修正）', value: NOTES_CONST.top1V2, disp: `${NOTES_CONST.top1V2.toFixed(1)}%`, color: '#fb7185' },
  { label: '岭回归（295 维手工特征）', value: NOTES_CONST.top1RidgeOld, disp: '≈36%', color: '#38bdf8' },
  { label: 'pairwise（当前最强排序器）', value: pair.top1_minleaks_disc * 100, disp: `${(pair.top1_minleaks_disc * 100).toFixed(1)}%`, color: '#fbbf24' },
  { label: '引擎真模拟（跑完取最小）', value: 100, disp: '≈100%', color: '#34d399' },
];

const tauPairAcc = ((1 + pair.tau_mean) / 2) * 100;
const tauRows = [
  { label: '引擎按真值排序', value: 100, disp: '100%', color: '#34d399' },
  { label: 'pairwise（换算）', value: tauPairAcc, disp: `${tauPairAcc.toFixed(1)}%`, color: '#fbbf24' },
  { label: '随机', value: 50, disp: '50%', color: '#64748b' },
];

const regretRows = [
  { label: '引擎真模拟', value: NOTES_CONST.regretEngine, disp: sign(NOTES_CONST.regretEngine, 3), color: '#34d399' },
  { label: 'pairwise（rankable）', value: pair.delta_rank, disp: sign(pair.delta_rank, 3), color: '#fbbf24' },
  { label: '岭回归（rankable）', value: NOTES_CONST.regretRidgeOld, disp: sign(NOTES_CONST.regretRidgeOld, 3), color: '#38bdf8' },
  { label: '永远选候选 0', value: NOTES_CONST.regretCand0, disp: sign(NOTES_CONST.regretCand0, 3), color: '#94a3b8' },
];

const KS = [1, 4, 5, 6, 7, 8, 16];
const kPoints = KS.map((k) => {
  const t = table[String(k)];
  const costMs = budget.perK[String(k)];
  const costPct = (costMs / budget.b6Ms - 1) * 100;
  const costLabel = ['6', '7', '8', '16'].includes(String(k))
    ? `${sign(costPct, 0)}% 墙钟`
    : '';
  const costColor = costPct > 0 ? '#fca5a5' : '#86efac';
  return {
    k,
    net: t.net,
    delta: t.deltaNet,
    ci: t.ci95Net,
    better: t.netBetter,
    equal: t.netEqual,
    worse: t.netWorse,
    prefixDelta: t.prefix - b6,
    randomDelta: t.deltaRandom,
    costMs,
    costPct,
    cost: costLabel,
    costColor,
    reachesMin: t.reachesMinRate,
  };
});

// 复核块：五个模型里取四个对照（ridge 修正 / 交付 pair / 宽池重训 / 宽池微调，适配最好）。
const REEVAL_KS = [1, 2, 4, 5, 6, 7, 8, 16];
const reStatus = (ci) => (ci[0] > 0 ? 'bad' : ci[1] < 0 ? 'good' : 'tie');
const reBadgeText = { bad: '显著为正（更差）', tie: 'CI 跨 0（打平）', good: '显著为负（更好）' };
const reModels = [
  { short: 'ridge 修正', data: reRidge },
  { short: '交付 pair', data: rePair },
  { short: '重训 pair', data: reRetrained },
  { short: '微调 pair', data: reFinetuned },
];
const reTableRows = REEVAL_KS.map((k) => {
  const cells = reModels.map(({ data }) => {
    const t = data.table[String(k)];
    const st = reStatus(t.ci95Net);
    return `<td>
              <span class="re-delta ${st}">${sign(t.deltaNet, 3)}</span> <span class="badge ${st}">${reBadgeText[st]}</span>
              <span class="re-ci">[${sign(t.ci95Net[0], 3)}, ${sign(t.ci95Net[1], 3)}]</span>
            </td>`;
  }).join('');
  return `          <tr class="${k === 5 || k === 6 ? 'row-key' : ''}">
            <td><b>K=${k}</b></td>${cells}
          </tr>`;
}).join('\n');

const FOREST_KS = [5, 6, 7, 8, 16];
const forestRows = [
  { label: '岭回归（修正对照）', sub: `48 候选 τ ${fmt(reRidge.diag.kendallTauMean, 3)} · 复现上一轮`, color: '#38bdf8', data: reRidge },
  { label: '交付 pair（原样）', sub: `48 候选 τ ${fmt(rePair.diag.kendallTauMean, 3)} · 训练分布不匹配`, color: '#fbbf24', data: rePair },
  { label: 'pair 重训（12 步）', sub: `48 候选 τ ${fmt(reRetrained.diag.kendallTauMean, 3)} · 随机初始化`, color: '#a78bfa', data: reRetrained },
  { label: 'pair 微调（120 步，最好）', sub: `48 候选 τ ${fmt(reFinetuned.diag.kendallTauMean, 3)} · 从交付权重`, color: '#34d399', data: reFinetuned },
].map((r) => ({
  label: r.label,
  sub: r.sub,
  color: r.color,
  cells: FOREST_KS.map((k) => {
    const t = r.data.table[String(k)];
    return { k, delta: t.deltaNet, ci: t.ci95Net };
  }),
}));
const forestSvg = svgPairwiseForest(forestRows, FOREST_KS, { b6v: rePair.b6 });
const reNet8 = reFinetuned.table['8'].deltaNet - reFinetuned.table['8'].deltaPrefix;
const reNet16 = reFinetuned.table['16'].deltaNet - reFinetuned.table['16'].deltaPrefix;

const kSvg = svgKCurve(kPoints, { b6v: b6, perfectV: perfect });
const ladderSvg = svgLadder(ladderRows);
const tauSvg = svgTauBars(tauRows);
const regretSvg = svgRegretBars(regretRows);

const kStatus = (ci) => (ci[0] > 0 ? 'bad' : ci[1] < 0 ? 'good' : 'tie');
const kTableRows = kPoints.map((pt) => {
  const st = kStatus(pt.ci);
  const tag = st === 'tie' ? ' <span class="badge tie">跨 0</span>' : st === 'good' ? ' <span class="badge good">显著更好</span>' : ' <span class="badge bad">显著更差</span>';
  const costPct = pt.costPct;
  return `          <tr class="${st === 'tie' ? 'row-tie' : ''}">
            <td><b>K=${pt.k}</b></td>
            <td>${fmt(pt.net, 3)}</td>
            <td class="${st}">${sign(pt.delta, 3)}${tag}</td>
            <td>[${sign(pt.ci[0], 3)}, ${sign(pt.ci[1], 3)}]</td>
            <td>${pt.better} / ${pt.equal} / ${pt.worse}</td>
            <td>${sign(pt.prefixDelta, 3)}</td>
            <td>${pt.costMs.toFixed(1)} ms（${sign(costPct, 0)}%）</td>
          </tr>`;
}).join('\n');

const k8 = kPoints.find((p) => p.k === 8);
const k16 = kPoints.find((p) => p.k === 16);
const netGain8 = k8.delta - k8.prefixDelta;
const netGain16 = k16.delta - k16.prefixDelta;
const netGain8Pct = Math.round((Math.abs(netGain8) / Math.abs(perfect - b6)) * 100);
const netGain16Pct = Math.round((Math.abs(netGain16) / Math.abs(perfect - b6)) * 100);
const cost6Pct = (budget.perK['6'] / budget.b6Ms - 1) * 100;
const cost7Pct = (budget.perK['7'] / budget.b6Ms - 1) * 100;
const cost8Pct = (budget.perK['8'] / budget.b6Ms - 1) * 100;
const cost16Pct = (budget.perK['16'] / budget.b6Ms - 1) * 100;
const cost5Pct = (budget.perK['5'] / budget.b6Ms - 1) * 100;
const screenMeasured = diag.featureCostMsPerRow + diag.scoreCostMsPerRow;
const b6ZeroPct = (1 - diag.rowsWithHeadroom / diag.reportRows) * 100; // 256/729
const roomPct = (diag.rowsWithRoom / diag.reportRows) * 100;

const regretRatioPair = pair.delta_rank / NOTES_CONST.regretEngine;
const regretRatioRidge = NOTES_CONST.regretRidgeOld / NOTES_CONST.regretEngine;

const generatedAt = (() => {
  const d = new Date();
  const p2 = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
})();

const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>候选打分器看板 · Stronghold Protocol</title>
<meta name="description" content="Stronghold Protocol AI 候选打分器看板：top-1① 阶梯、pairwise τ、漏怪代价、宽池 K 曲线与 pairwise 复核定论（K=5/6 没有任何变体显著为负，网络筛选不值）、数据规模与成本、已证否清单。">
<style>
:root{
  --bg:#080d18;--panel:#0f1729;--panel2:#111c33;--line:#1e2a44;--line2:#243554;
  --text:#e6edf7;--muted:#9fb2cd;--dim:#7488a5;--faint:#5b6d88;
  --cyan:#38bdf8;--teal:#34d399;--amber:#fbbf24;--rose:#fb7185;--violet:#a78bfa;--slate:#94a3b8;
  --mono:ui-monospace,SFMono-Regular,"Cascadia Code",Consolas,"Liberation Mono",monospace;
  --sans:-apple-system,BlinkMacSystemFont,"Segoe UI","Microsoft YaHei UI","Microsoft YaHei","PingFang SC","Noto Sans CJK SC","Source Han Sans SC",sans-serif;
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{
  margin:0;padding:0;color:var(--text);font-family:var(--sans);font-size:15px;line-height:1.65;
  background:
    radial-gradient(1100px 620px at 12% -12%,rgba(56,189,248,.16),transparent 58%),
    radial-gradient(900px 560px at 92% -6%,rgba(52,211,153,.10),transparent 55%),
    radial-gradient(900px 700px at 50% 112%,rgba(167,139,250,.08),transparent 60%),
    var(--bg);
  background-attachment:fixed;
  -webkit-font-smoothing:antialiased;
}
.wrap{max-width:1220px;margin:0 auto;padding:34px 22px 64px}
a{color:var(--cyan)}
code{font-family:var(--mono);font-size:.88em;background:#0a1425;border:1px solid #1b2b46;border-radius:5px;padding:1px 5px;color:#b9d4f5;word-break:break-word}
strong{color:#fff}
.hero{
  position:relative;border:1px solid var(--line2);border-radius:22px;padding:34px 36px 30px;
  background:linear-gradient(135deg,rgba(17,31,56,.96),rgba(10,17,32,.96) 58%,rgba(13,24,42,.96));
  box-shadow:0 24px 70px rgba(0,0,0,.38), inset 0 1px 0 rgba(255,255,255,.04);
  overflow:hidden;
}
.hero::after{content:"";position:absolute;inset:0;pointer-events:none;background:radial-gradient(620px 240px at 88% 4%,rgba(56,189,248,.12),transparent 70%)}
.kicker{display:flex;align-items:center;gap:10px;color:#8ec5e8;font-size:12px;letter-spacing:.16em;text-transform:uppercase;font-weight:700}
.kicker .dot{width:8px;height:8px;border-radius:50%;background:var(--teal);box-shadow:0 0 0 4px rgba(52,211,153,.14)}
h1{margin:16px 0 0;font-size:clamp(30px,4.6vw,46px);line-height:1.18;letter-spacing:-.015em;font-weight:850;color:#f8fbff}
h1 .thin{font-weight:500;color:#b8cbe4}
.verdict{
  margin:18px 0 0;font-size:clamp(19px,2.5vw,27px);line-height:1.5;font-weight:750;color:#f4f8ff;max-width:30em;
  border-left:4px solid var(--amber);padding:4px 0 4px 18px;
}
.verdict .no{color:#fda4af}
.verdict .maybe{color:#fde68a;white-space:nowrap}
.verdict .yes{color:#86efac}
.subverdict{margin:12px 0 0 22px;color:#9fb2cd;font-size:14.5px}
.chips{display:flex;flex-wrap:wrap;gap:8px;margin-top:22px}
.chip{display:inline-flex;align-items:center;gap:6px;border:1px solid #263b5c;background:#0c1729;color:#a9c0dd;border-radius:999px;padding:5px 12px;font-size:12.5px;white-space:nowrap}
.chip b{color:#e6edf7;font-weight:650}
.kpis{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:12px;margin-top:24px}
.kpi{border:1px solid #213453;background:rgba(9,16,30,.72);border-radius:14px;padding:14px 16px}
.kpi .k{font-size:11.5px;letter-spacing:.08em;color:#8197b5;text-transform:uppercase;font-weight:700}
.kpi .v{font-size:clamp(23px,2.5vw,30px);font-weight:850;line-height:1.25;margin-top:6px;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.kpi .d{font-size:12px;color:#8296b3;margin-top:3px;line-height:1.55}
.kpi.amber .v{color:var(--amber)}
.kpi.cyan .v{color:var(--cyan)}
.kpi.teal .v{color:var(--teal)}
.kpi.rose .v{color:var(--rose)}

.panel{
  margin-top:24px;border:1px solid var(--line);border-radius:20px;padding:28px 30px 26px;
  background:linear-gradient(180deg,rgba(16,27,49,.94),rgba(10,17,32,.94));
  box-shadow:0 16px 46px rgba(0,0,0,.24);
}
.panel-head{display:flex;align-items:center;gap:12px;flex-wrap:wrap}
.panel-head .num{font-family:var(--mono);font-size:13px;font-weight:700;color:#0a1425;background:linear-gradient(135deg,#7dd3fc,#34d399);border-radius:8px;padding:3px 8px;letter-spacing:.03em}
.panel-head h2{margin:0;font-size:clamp(20px,2.2vw,25px);line-height:1.32;letter-spacing:-.01em;font-weight:800;color:#f3f8ff}
.tag{margin-left:auto;font-size:12px;font-weight:700;border:1px solid #2a4266;color:#9fd0f5;background:#0b1a2e;border-radius:999px;padding:4px 11px;white-space:nowrap}
.lead{color:#b4c6de;margin:12px 0 0;font-size:15px;line-height:1.8;max-width:96ch}
.lead b{color:#e9f2ff}
.chart-wrap{margin-top:16px;overflow-x:auto;border:1px solid #1a2944;border-radius:14px;background:linear-gradient(180deg,#0b1528,#0a1324);padding:9px 8px 6px}
.chart-wrap svg{display:block;width:100%;min-width:760px;height:auto}
.chart-wrap.narrow svg{min-width:480px}
.grid2{display:grid;grid-template-columns:1.3fr 1fr;gap:22px;align-items:center}
.grid2-even{display:grid;grid-template-columns:1fr 1fr;gap:18px}
.notes{display:grid;grid-template-columns:repeat(auto-fit,minmax(250px,1fr));gap:12px;margin-top:16px}
.note{border:1px solid #1d2d4a;background:#0b1425;border-radius:13px;padding:14px 16px}
.note h3{margin:0 0 6px;font-size:12px;letter-spacing:.07em;text-transform:uppercase;color:#7f96b5;font-weight:800}
.note p{margin:0;color:#b7c8df;font-size:13.5px;line-height:1.75}
.note p + p{margin-top:6px}
.note b{color:#eaf2ff}
.note .hl-amber{color:var(--amber)}
.note .hl-teal{color:var(--teal)}
.note .hl-rose{color:var(--rose)}
.fine{margin:16px 0 0;padding-top:12px;border-top:1px dashed #21324f;color:#7589a6;font-size:12.5px;line-height:1.8}
.fine b{color:#9fb2cd;font-weight:650}

.hero-num{display:flex;align-items:baseline;gap:10px;flex-wrap:wrap}
.hero-num .tau{font-family:var(--mono);font-size:clamp(40px,5vw,58px);font-weight:800;line-height:1;color:var(--amber);letter-spacing:-.02em}
.hero-num .sub{color:#94a9c5;font-size:13.5px}
.tau-copy p{margin:0 0 10px;color:#b7c8df;font-size:14px;line-height:1.8}
.tau-copy p:last-child{margin-bottom:0}
.pill-row{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px}
.pill{display:inline-flex;align-items:baseline;gap:7px;border:1px solid #223756;background:#0a1628;border-radius:10px;padding:6px 11px;font-size:12.5px;color:#93a9c6}
.pill b{font-family:var(--mono);font-size:14.5px;color:#f1f6ff;font-weight:750}

.warn{
  display:flex;gap:13px;align-items:flex-start;margin:16px 0 0;padding:14px 17px;border-radius:12px;
  border:1px solid rgba(251,191,36,.42);border-left:4px solid var(--amber);
  background:linear-gradient(90deg,rgba(251,191,36,.11),rgba(251,191,36,.04));
  color:#fde68a;font-size:15px;line-height:1.7;font-weight:650;
}
.warn .icon{font-size:19px;line-height:1.25;color:var(--amber);flex:none}
.warn small{display:block;margin-top:4px;color:#c8b98e;font-size:12.5px;font-weight:500;line-height:1.7}

.settled{
  display:flex;gap:13px;align-items:flex-start;margin:16px 0 0;padding:14px 17px;border-radius:12px;
  border:1px solid rgba(52,211,153,.42);border-left:4px solid var(--teal);
  background:linear-gradient(90deg,rgba(52,211,153,.11),rgba(52,211,153,.035));
  color:#d5f5e6;font-size:15px;line-height:1.7;font-weight:650;
}
.settled .icon{font-size:19px;line-height:1.25;color:var(--teal);flex:none}
.settled .no{color:#fda4af}
.settled small{display:block;margin-top:4px;color:#a8c9bf;font-size:12.5px;font-weight:500;line-height:1.7}

.legend{display:flex;flex-wrap:wrap;gap:8px 18px;margin-top:12px;color:#93a9c6;font-size:12.5px;align-items:center}
.legend .item{display:inline-flex;align-items:center;gap:7px}
.legend .swatch{display:inline-block;width:22px;height:0;border-top:2px solid var(--slate)}
.legend .swatch.dash{border-top:2px dashed #7b8daa}
.legend .swatch.perfect{border-top:2px dashed var(--teal)}
.legend .dot{display:inline-block;width:9px;height:9px;border-radius:50%}
.legend .dot.red{background:var(--rose)}
.legend .dot.amber{background:var(--amber)}
.legend .dot.green{background:var(--teal)}

.table-scroll{margin-top:14px;overflow-x:auto;border:1px solid #1c2c48;border-radius:12px;background:#0a1425}
table{border-collapse:collapse;width:100%;font-size:13px;min-width:760px}
th,td{padding:9px 11px;border-bottom:1px solid #182842;text-align:right;white-space:nowrap;font-variant-numeric:tabular-nums}
th:first-child,td:first-child{text-align:left;padding-left:15px}
th:last-child,td:last-child{padding-right:15px}
thead th{background:#0d1a2f;color:#8198b7;font-size:11.5px;letter-spacing:.03em;font-weight:700;position:sticky;top:0}
tbody tr:last-child td{border-bottom:none}
tbody tr:hover td{background:rgba(56,189,248,.035)}
tr.row-tie td{background:rgba(251,191,36,.045)}
tr.row-key td{background:rgba(56,189,248,.055)}
td.bad{color:#fda4af;font-weight:650}
td.good{color:#6ee7b7;font-weight:650}
td.tie{color:#fde68a;font-weight:650}
.re-delta{font-family:var(--mono);font-weight:750;font-size:13.5px}
.re-delta.bad{color:#fda4af}
.re-delta.good{color:#6ee7b7}
.re-delta.tie{color:#fde68a}
.re-ci{display:block;color:#8298b6;font-family:var(--mono);font-size:11px;margin-top:1px}
table.re-table{min-width:980px}
.badge{display:inline-block;font-size:10.5px;font-weight:700;border-radius:999px;padding:1px 6px;margin-left:5px;vertical-align:1px;letter-spacing:.01em}
.badge.tie{color:#fde68a;background:rgba(251,191,36,.12);border:1px solid rgba(251,191,36,.3)}
.badge.good{color:#86efac;background:rgba(52,211,153,.1);border:1px solid rgba(52,211,153,.28)}
.badge.bad{color:#fda4af;background:rgba(251,113,133,.1);border:1px solid rgba(251,113,133,.28)}

.bullets{margin:14px 0 0;padding:0 0 0 0;list-style:none;display:grid;grid-template-columns:1fr 1fr;gap:9px 22px}
.bullets li{position:relative;padding-left:18px;color:#b7c8df;font-size:13.8px;line-height:1.75}
.bullets li::before{content:"";position:absolute;left:2px;top:.68em;width:6px;height:6px;border-radius:50%;background:#3f5f88}
.bullets li b{color:#eef5ff}
.bullets li.bad::before{background:var(--rose)}
.bullets li.good::before{background:var(--teal)}
.bullets li.tie::before{background:var(--amber)}

.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(205px,1fr));gap:12px;margin-top:16px}
.stat{border:1px solid #1e304e;background:linear-gradient(180deg,#0c182c,#0a1424);border-radius:14px;padding:16px 17px 15px;min-height:150px}
.stat .s-label{font-size:11.5px;letter-spacing:.07em;text-transform:uppercase;color:#7f96b5;font-weight:750}
.stat .big{font-family:var(--mono);font-size:clamp(24px,2.4vw,31px);font-weight:800;line-height:1.22;margin-top:8px;color:#f5f9ff;font-variant-numeric:tabular-nums;letter-spacing:-.01em}
.stat .big .unit{font-family:var(--sans);font-size:12.5px;font-weight:600;color:#90a6c4;letter-spacing:0}
.stat .sub{font-size:12.5px;color:#a9bcd6;margin-top:2px;font-weight:600}
.stat p{margin:9px 0 0;color:#8297b4;font-size:12px;line-height:1.7}
.stat.cyan .big{color:#7dd3fc}
.stat.amber .big{color:#fcd34d}
.stat.teal .big{color:#6ee7b7}
.stat.violet .big{color:#c4b5fd}

.two-col{display:grid;grid-template-columns:1.08fr .92fr;gap:20px;margin-top:16px}
.box{border:1px solid #1e304e;border-radius:14px;padding:18px 20px;background:#0b1425}
.box.bad-box{background:linear-gradient(180deg,rgba(60,20,32,.34),rgba(11,20,37,.85));border-color:#3a2434}
.box.good-box{background:linear-gradient(180deg,rgba(12,45,40,.28),rgba(11,20,37,.85));border-color:#1d3d42}
.box h3{margin:0 0 10px;font-size:15px;display:flex;align-items:center;gap:8px;color:#f1f6ff;letter-spacing:-.005em}
.box h3 .glyph{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border-radius:7px;font-size:13px;font-weight:800;flex:none}
.box.bad-box h3 .glyph{background:rgba(251,113,133,.14);color:#fda4af;border:1px solid rgba(251,113,133,.3)}
.box.good-box h3 .glyph{background:rgba(52,211,153,.12);color:#6ee7b7;border:1px solid rgba(52,211,153,.28)}
.xlist{list-style:none;margin:0;padding:0;display:grid;gap:8px}
.xlist li{position:relative;padding-left:20px;color:#b6c7de;font-size:13.3px;line-height:1.72}
.xlist li::before{content:"✕";position:absolute;left:1px;top:0;color:#fb7185;font-size:11px;font-weight:800;line-height:1.95}
.box.good-box .xlist li::before{content:"✓";color:#34d399;font-size:12px}
.xlist b{color:#f0f6ff}
.next{list-style:none;counter-reset:step;margin:0;padding:0;display:grid;gap:10px}
.next li{counter-increment:step;position:relative;padding-left:30px;color:#b6c7de;font-size:13.3px;line-height:1.72}
.next li::before{content:counter(step);position:absolute;left:0;top:.15em;width:20px;height:20px;border-radius:50%;background:rgba(52,211,153,.13);border:1px solid rgba(52,211,153,.3);color:#6ee7b7;font-family:var(--mono);font-size:11px;font-weight:700;display:flex;align-items:center;justify-content:center}
.next b{color:#f0f6ff}
.box .box-foot{margin:12px 0 0;padding-top:10px;border-top:1px dashed #22344f;color:#7c91ae;font-size:12px;line-height:1.7}

.case-link{margin-top:16px;display:flex;gap:14px;align-items:center;flex-wrap:wrap;border:1px solid #233b5d;border-radius:13px;background:linear-gradient(90deg,rgba(56,189,248,.07),rgba(52,211,153,.04));padding:13px 16px;color:#b8cbe4;font-size:13.3px;line-height:1.7}
.case-link .lead-in{font-weight:750;color:#e9f3ff}
.case-link .stat-inline{font-family:var(--mono);font-weight:750;color:#7dd3fc}
.case-link .sep{color:#3d5577}

footer{margin-top:34px;border-top:1px solid var(--line);padding-top:22px;color:#7589a6;font-size:12.5px;line-height:1.85}
footer h3{margin:0 0 8px;font-size:12px;letter-spacing:.09em;text-transform:uppercase;color:#8aa1bf;font-weight:800}
footer .foot-grid{display:grid;grid-template-columns:1fr 1fr;gap:24px}
footer ul{margin:0;padding-left:18px}
footer li{margin:2px 0}
footer .stamp{margin-top:16px;padding-top:12px;border-top:1px dashed #1f2f4b;display:flex;flex-wrap:wrap;gap:6px 18px;justify-content:space-between;color:#607590;font-size:12px}
footer code{font-size:11.5px;padding:0 4px;white-space:normal}
.sr-only{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}

svg text{font-family:var(--sans)}
svg .lbl{fill:#d3e0f2;font-size:13px}
svg .val{fill:#f6f9fe;font-size:13.5px;font-weight:750}
svg .val.inside{fill:#06101d}
svg .ax{fill:#7e93b0;font-size:11px;font-variant-numeric:tabular-nums}
svg .cap{fill:#8fa3bf;font-size:12px}
svg .kval{font-family:var(--mono);font-size:12.5px;font-weight:750;font-variant-numeric:tabular-nums}

@media (max-width:1000px){
  .kpis{grid-template-columns:repeat(2,minmax(0,1fr))}
  .grid2{grid-template-columns:1fr}
  .two-col{grid-template-columns:1fr}
  .bullets{grid-template-columns:1fr}
  footer .foot-grid{grid-template-columns:1fr}
}
@media (max-width:640px){
  .wrap{padding:20px 13px 46px}
  .hero{padding:24px 19px 22px;border-radius:17px}
  .panel{padding:21px 16px 19px;border-radius:16px}
  .kpis{grid-template-columns:1fr}
  .verdict{padding-left:13px}
  .subverdict{margin-left:17px}
}
@media print{
  body{background:#fff;color:#111}
  .panel,.hero,.chart-wrap,.note,.stat,.box,.kpi{box-shadow:none}
}
</style>
</head>
<body>
<div class="wrap">

<header class="hero">
  <div class="kicker"><span class="dot"></span>Stronghold Protocol · 卫戍协议重制 · AI 研究看板</div>
  <h1>候选打分器：<span class="thin">神经网络策略现在训练到什么水平？</span></h1>
  <p class="verdict">网络<span class="yes">能排序</span>，但<span class="no">挑不准</span>；引擎真模拟<span class="yes">仍远强于</span>任何已训模型；<span class="no" style="white-space:nowrap">「网络筛选」已复核：不值</span>。</p>
  <p class="subverdict">说白了：现在还不能拿它替代模拟，也不该拿它来筛模拟候选 —— 换成最强 pairwise 模型后，这个结论没有变。</p>
  <div class="chips">
    <span class="chip">对象 <b>coop1:ABYSS</b> · 单座位团队模拟 · 终极难度</span>
    <span class="chip">阶段 <b>R5 起</b>（R1–R4 未训、R15 无样本）</span>
    <span class="chip">数据截至 <b>2026-12-21</b>（含 pairwise 复核）</span>
    <span class="chip">复核状态 <b>已完成 · 定论：不值</b></span>
    <span class="chip">所有数字来自 <b>已有 NOTES / JSON</b>，不新跑实验</span>
  </div>
  <div class="kpis">
    <div class="kpi amber">
      <div class="k">排序质量 · pairwise</div>
      <div class="v">τ ${fmt(pair.tau_mean, 4)}</div>
      <div class="d">两两同序 ≈ ${tauPairAcc.toFixed(1)}%；随机 50%；当前最强排序器</div>
    </div>
    <div class="kpi cyan">
      <div class="k">top-1② · 只在引擎排过序的候选里挑</div>
      <div class="v">${fmt(pair.top1_rank_minleaks_disc * 100, 2)}%</div>
      <div class="d">pairwise；岭回归 ${fmt(ridgeBase.top1_rank_minleaks_disc * 100, 2)}% · reg ${fmt(reg.top1_rank_minleaks_disc * 100, 2)}%</div>
    </div>
    <div class="kpi">
      <div class="k">top-1① · 在约 6 个候选里挑中最好那个</div>
      <div class="v" style="color:#fb7185">${fmt(pair.top1_minleaks_disc * 100, 2)}%</div>
      <div class="d">pairwise；永远选候选 0 是 ${NOTES_CONST.top1Cand0.toFixed(1)}%，随机 1/C 是 ${NOTES_CONST.top1Random.toFixed(1)}%</div>
    </div>
    <div class="kpi teal">
      <div class="k">漏怪代价 · 比最好的多漏</div>
      <div class="v">+${fmt(pair.delta_rank, 3)} <span style="font-size:14px;color:#8197b5;font-weight:600">vs 引擎 +${NOTES_CONST.regretEngine.toFixed(3)}</span></div>
      <div class="d">pairwise rankable 口径，约 ${Math.round(regretRatioPair)} 倍差距</div>
    </div>
  </div>
</header>

<section class="panel" id="ladder">
  <div class="panel-head">
    <span class="num">01</span>
    <h2>阶梯图：在约 6 个候选里挑中最好的那个</h2>
    <span class="tag">top-1① · 越高越好</span>
  </div>
  <p class="lead">口径①：模型给本行<b>所有</b>候选打分，取分数最好的那个，看它的真实漏怪是否等于这一行的最小值。每行平均约 <b>6.8 个候选</b>，全部是真跑过 Battle 的布局；<b>不是</b>「从 48 个里挑」（宽池的 1-of-48 更难，单独见第 04 块）。</p>
  <div class="chart-wrap">
${ladderSvg}
  </div>
  <div class="notes">
    <div class="note">
      <h3>旁边放着的口径②</h3>
      <p>只在引擎真排过序的（<code>complete | cap</code>）候选里挑，命中该行最小漏怪：<b class="hl-teal">pairwise ${fmt(pair.top1_rank_minleaks_disc * 100, 2)}%</b>；ridge ${fmt(ridgeBase.top1_rank_minleaks_disc * 100, 2)}%；reg ${fmt(reg.top1_rank_minleaks_disc * 100, 2)}%。口径②更贴近「搜索时谁更好」，但只覆盖引擎已排序的候选。</p>
    </div>
    <div class="note">
      <h3>τ / 两两比较（下一块细看）</h3>
      <p>pairwise <b>τ = ${fmt(pair.tau_mean, 4)}</b>，换算候选对同序约 <b class="hl-amber">${tauPairAcc.toFixed(1)}%</b>；ridge base τ = ${fmt(ridgeBase.tau_mean, 4)}；在宽池 48 选 1 上，ridge 的 τ 只有 <b class="hl-amber">${fmt(diag.kendallTauMean, 4)}</b>。</p>
    </div>
    <div class="note">
      <h3>为什么说「挑不准」</h3>
      <p>最强的 pairwise 在口径①也只有 <b class="hl-rose">${fmt(pair.top1_minleaks_disc * 100, 2)}%</b>：约 2/3 的行会把「最好的那个」错过去。它的 top-1① 与 ridge（${NOTES_CONST.top1RidgeOld.toFixed(1)}%）几乎同级，真正的提升只在 τ 与口径②。</p>
    </div>
  </div>
  <p class="fine"><b>行集与口径提醒：</b>随机 1/C 与「永远选候选 0」是同一份 val 全部 7,742 行（NOTES-encoder-v2 §5）；Transformer v1 ${NOTES_CONST.top1V1.toFixed(2)}% 与岭回归 ${NOTES_CONST.top1RidgeOld.toFixed(1)}% 是判别行（NOTES-tabular-probe §3；v1 全行为 16.84%）；pairwise ${fmt(pair.top1_minleaks_disc * 100, 2)}% 是 listwise val 的 5,608 判别行；Transformer v2 ${NOTES_CONST.top1V2.toFixed(1)}% 取自 PROGRESS §2.1 的 argmin 修正后读数（NOTES-listwise §1.1 在 783 行子集上另给「全行」20.31%，不是同一分母，未在本页重算）。换种子的噪声尺：top-1① ±0.8 pt（NOTES-listwise §0.2）。口径①本身有偏：36.3% 的候选是 <code>stop</code> 下界、44% 的 argmin 选择落在它们身上，所以 listwise 报告建议主看 τ + 口径② + Δ(rankable)。</p>
</section>

<section class="panel" id="tau">
  <div class="panel-head">
    <span class="num">02</span>
    <h2>τ / 两两比较：排序有一点点信号，离「挑准」还很远</h2>
    <span class="tag">Kendall τ-b · 行内</span>
  </div>
  <div class="grid2" style="margin-top:14px">
    <div class="chart-wrap narrow" style="margin-top:0">
${tauSvg}
    </div>
    <div class="tau-copy">
      <div class="hero-num"><span class="tau">τ ${fmt(pair.tau_mean, 4)}</span><span class="sub">pairwise · 5,604 行 · ${fmt(pair.tau_mean * 100, 2)} 个百分点</span></div>
      <p style="margin-top:14px">Kendall τ-b 衡量「模型分与真实漏怪」的行内同序程度。τ = ${fmt(pair.tau_mean, 4)} 表示：在<b>可比较的候选对上</b>，同序对减逆序对占 ${fmt(pair.tau_mean * 100, 2)}%，等价于约 <b class="hl-amber">(1 + τ) / 2 = ${tauPairAcc.toFixed(1)}%</b> 的候选对同序（有并列时 τ-b 会修正，这里是换算示意）。</p>
      <p>对照：随机排序 <b>50%</b>；引擎把候选全跑完、按真实漏怪排序 <b>100%</b>。也就是说网络的两两判断比抛硬币好，但每 3 对里仍有约 1 对排反。</p>
      <div class="pill-row">
        <span class="pill">pairwise top-1② <b>${fmt(pair.top1_rank_minleaks_disc * 100, 2)}%</b></span>
        <span class="pill">ridge base τ <b>${fmt(ridgeBase.tau_mean, 4)}</b></span>
        <span class="pill">ridge base+rel2 τ <b>${fmt(ridgeRel2.tau_mean, 4)}</b></span>
        <span class="pill">宽池 48 选 1 · ridge τ <b>${fmt(diag.kendallTauMean, 4)}</b></span>
      </div>
    </div>
  </div>
  <p class="fine"><b>出处：</b>pairwise τ 与 top-1② 来自 <code>out/models/listwise-report.json</code>（<code>runs.pair.selectors.mu</code>，val 7,742 行 / 53,535 候选，其中 5,608 判别行）；ridge base 与 base+rel2 来自同文件 <code>ridge</code>；宽池 τ 来自 <code>out/wide-pool/eval.json</code>（report 半 729 行，其中 713 行可算）。<b>提醒：</b>PROGRESS §3 写「ridge 修正后 τ 只有 0.230」，0.230 是 <code>base+rel2</code> 的数；不带 rel2 的 ridge base 是 ${fmt(ridgeBase.tau_mean, 4)}（NOTES-listwise §1.3 表）。pairwise 是纯 pairwise 目标、没有绝对刻度，所以只有 τ / top-1 / Δ 有意义，不能拿它的预测值当漏怪数。</p>
</section>

<section class="panel" id="regret">
  <div class="panel-head">
    <span class="num">03</span>
    <h2>漏怪代价：模型挑的平均比最好的多漏 0.72 个</h2>
    <span class="tag">rankable 口径 · 越低越好</span>
  </div>
  <p class="lead">同一行里，把「模型挑的候选的真实漏怪」减掉「本行最好的候选的漏怪」，再取平均。引擎只差 <b>${NOTES_CONST.regretEngine.toFixed(3)}</b>，因为引擎就是真跑约 6.9 场取最好；模型要付的则是 <b>+${fmt(pair.delta_rank, 3)}（约 ${Math.round(regretRatioPair)} 倍）</b>。</p>
  <div class="grid2-even" style="margin-top:16px">
    <div class="chart-wrap" style="margin-top:0">
${regretSvg}
    </div>
    <div class="tau-copy" style="align-self:center">
      <p><b class="hl-amber">pairwise：+${fmt(pair.delta_rank, 3)} 个漏怪</b>，约为引擎 +${NOTES_CONST.regretEngine.toFixed(3)} 的 <b>${Math.round(regretRatioPair)} 倍</b>。它已经是当前最强排序器，τ ${fmt(pair.tau_mean, 4)}、口径② ${fmt(pair.top1_rank_minleaks_disc * 100, 2)}% 都是真的，但「平均多付 0.72 个漏怪」就是它为这份排序能力付的代价。</p>
      <p>岭回归（旧报告口径）是 <b class="hl-cyan">+${NOTES_CONST.regretRidgeOld.toFixed(3)}</b>，约引擎的 <b>${Math.round(regretRatioRidge)} 倍</b>（PROGRESS §0 / §1.6 说的「29 倍差距」）；永远选候选 0 是 <b>+${NOTES_CONST.regretCand0.toFixed(3)}</b>。三者都远高于引擎。</p>
      <p style="color:#8296b3;font-size:12.5px">口径说明：pairwise 的 +${fmt(pair.delta_rank, 3)} 是 <code>delta_rank</code>（只在引擎真排过序的 <code>complete | cap</code> 候选里比，val 全量）；引擎 +${NOTES_CONST.regretEngine.toFixed(3)}、岭回归 +${NOTES_CONST.regretRidgeOld.toFixed(3)}、候选 0 +${NOTES_CONST.regretCand0.toFixed(3)} 来自 NOTES-tabular-probe §3 的 ΔN rankable（报告集 3,990 行）。</p>
    </div>
  </div>
  <p class="fine"><b>不要把这行读成「模型在宽池里也只差 0.72」：</b>宽池 48 选 1 更宽也更难，ridge 的 top-1 比 B6 多 <b>+${fmt(table['1'].deltaNet, 3)}</b> 个漏怪（K=1：${fmt(table['1'].net, 3)} vs B6 ${fmt(b6, 3)}）。上图的 +0.72 是「在引擎已经排过序的约 6 个候选里挑」的口径，两者不要混。</p>
</section>

<section class="panel" id="kcurve">
  <div class="panel-head">
    <span class="num">04</span>
    <h2>K 曲线：从 48 个候选里筛 K 个去真模拟，比直接跑 B6 更好吗？</h2>
    <span class="tag">宽池 report 半 · 729 行 / 96 场 · 岭回归原曲线</span>
  </div>
  <div class="settled" role="note">
    <span class="icon" aria-hidden="true">✓</span>
    <div>复核完成 · 定论：<span class="no">网络筛选不值</span>。换成最强 pairwise 模型后结论不变：K=5 / K=6 没有任何 pairwise 变体显著为负，等预算 K ≈ ${budget.kAtEqualBudget.toFixed(2)} 仍落在 K=6 / K=7 的打平区。
      <small>本块是原 K 曲线（岭回归筛选器）；修正后的 ridge 与上一轮逐位一致（max |diff| = ${ree.fidelity.maxAbsDiffVsPrevious}）：K=5 ${sign(reRidge.table['5'].deltaNet, 3)}（CI [${sign(reRidge.table['5'].ci95Net[0], 3)}, ${sign(reRidge.table['5'].ci95Net[1], 3)}]，显著为正、更差）、K=6 ${sign(reRidge.table['6'].deltaNet, 3)}（CI 跨 0）、K=7 ${sign(reRidge.table['7'].deltaNet, 3)}。交付 pair 原样上 48 池 K=5 ${sign(rePair.table['5'].deltaNet, 3)}、K=6 ${sign(rePair.table['6'].deltaNet, 3)}，均显著为正（更差）；适配最好的微调 pair K=5 ${sign(reFinetuned.table['5'].deltaNet, 3)}、K=6 ${sign(reFinetuned.table['6'].deltaNet, 3)}，均跨 0。pairwise 的完整对照见下一块 05；PROGRESS §3 已把「不值」写为定论。</small>
    </div>
  </div>
  <p class="lead" style="margin-top:14px">池子：每行 <b>48 个候选</b>（bot 自己造的 ${fmt(dataset.meanOrigPerRow, 3)} 个 + 一次编辑变异），<b>全部真跑过 Battle</b>。岭回归给 48 个候选打分，选预测漏怪最小的 K 个真模拟，记它们真实漏怪的最小值；B6 是「只跑 bot 自己的候选」能拿到的最好结果（report 半均值 <b>${fmt(b6, 3)}</b>）。纵轴是「模型 top-K 漏怪 − B6」，负 = 比 B6 少漏。</p>
  <div class="chart-wrap">
${kSvg}
  </div>
  <div class="legend">
    <span class="item"><span class="swatch" style="border-top-color:#b6c6dd"></span>模型 top-K（岭回归）</span>
    <span class="item"><span class="swatch dash"></span>同预算不筛：前缀 best-of-K（多模拟随机邻居）</span>
    <span class="item"><span class="swatch perfect"></span>完美筛选器 ${fmt(perfect, 3)}（整池最小）</span>
    <span class="item"><span class="dot red"></span>CI 全 &gt; 0：显著更差</span>
    <span class="item"><span class="dot amber"></span>CI 跨 0：打平</span>
    <span class="item"><span class="dot green"></span>CI 全 &lt; 0：显著更好</span>
    <span class="item">竖线 = 95% bootstrap CI</span>
  </div>
  <div class="table-scroll">
    <table>
      <thead>
        <tr>
          <th>K</th>
          <th>模型 top-K 漏怪</th>
          <th>Δ vs B6</th>
          <th>95% CI</th>
          <th>好 / 平 / 差（行数）</th>
          <th>不筛·多模拟 Δ</th>
          <th>筛选 + K 次模拟（vs B6 墙钟）</th>
        </tr>
      </thead>
      <tbody>
${kTableRows}
      </tbody>
    </table>
  </div>
  <ul class="bullets">
    <li class="tie"><b>等预算点 K ≈ ${budget.kAtEqualBudget.toFixed(2)} 打平。</b>K=6 漏 ${fmt(table['6'].net, 3)}（Δ ${sign(table['6'].deltaNet, 3)}，CI [${sign(table['6'].ci95Net[0], 3)}, ${sign(table['6'].ci95Net[1], 3)}]），比 B6 便宜约 ${Math.abs(cost6Pct).toFixed(0)}%；K=7 漏 ${fmt(table['7'].net, 3)}（Δ ${sign(table['7'].deltaNet, 3)}，CI [${sign(table['7'].ci95Net[0], 3)}, ${sign(table['7'].ci95Net[1], 3)}]），比 B6 贵约 ${cost7Pct.toFixed(0)}%。两个 CI 都跨 0。</li>
    <li class="bad"><b>K=5 显著更差。</b>Δ ${sign(table['5'].deltaNet, 3)}，CI [${sign(table['5'].ci95Net[0], 3)}, ${sign(table['5'].ci95Net[1], 3)}]，比 B6 多漏 ${fmt(table['5'].deltaNet, 3)}；虽然只要 ${budget.perK['5'].toFixed(1)} ms（比 B6 便宜约 ${Math.abs(cost5Pct).toFixed(0)}%）。任务书字面问的「挑 5 个」不成立。</li>
    <li class="good"><b>K=8 / K=16 更好，但收益主要来自「多模拟」。</b>Δ ${sign(table['8'].deltaNet, 3)} / ${sign(table['16'].deltaNet, 3)}，代价是墙钟约 +${cost8Pct.toFixed(0)}% / +${cost16Pct.toFixed(0)}%；同预算「不筛、只多模拟随机邻居」（前缀列）已经拿到 ${sign(k8.prefixDelta, 3)} / ${sign(k16.prefixDelta, 3)}。网络净贡献仅 ${sign(netGain8, 3)} / ${sign(netGain16, 3)}（可挖空间的约 ${netGain8Pct}% / ${netGain16Pct}%）。</li>
    <li><b>池子本来就没多少空间。</b>B6 = ${fmt(b6, 3)}，完美筛选器（整池 48 个里最小）= ${fmt(perfect, 3)}，整个 48 池只值 <b>${sign(perfect - b6, 3)}</b>；<b>${b6ZeroPct.toFixed(1)}%</b> 的行 B6 已经是 0 漏怪（${diag.reportRows - diag.rowsWithHeadroom}/${diag.reportRows}）；只有 <b>${roomPct.toFixed(1)}%</b> 的行存在比 B6 更好的候选（${diag.rowsWithRoom}/${diag.reportRows}）。</li>
    <li><b>误差是双峰的，排序信号弱。</b>行内 τ 只有 ${fmt(diag.kendallTauMean, 4)}；模型 top-1 摸到全池最优 <b>${pct1(diag.top1TrueBestRate)}</b>（并列算摸到；乱抽 1/48 = 2.1%），top-1 相对名次中位 <b>${diag.pickRankMedian} / 48</b>、均值 ${diag.pickRankMean.toFixed(1)}。top-1 是 bot 原始候选的比例 ${pct1(diag.top1IsOriginShare)}，而真实最优有 51% 是 bot 原始候选。</li>
    <li><b>不是训练不足。</b>用 teacher 的 bot 原始候选训练的对照筛选器（同一特征空间），在 train-select 上每个 K 都更差（K=6：${ev.model.teacherBaseline.selectCurveTeacherTrained['6']} vs 宽池训练的 ${ev.model.teacherBaseline.selectCurveWideTrained['6']}；行数 ${ev.model.teacherBaseline.rows}，只用 train 半）。</li>
  </ul>
  <p class="fine"><b>读表：</b>K ∈ {1, 4, 5, 6, 7, 8, 16} 取自任务书要求（NOTES-wide-pool §3 还含 K=2）。B6 = report 半 ${split.reportRows} 行 / 96 场（matchSeed ≥ ${split.cut}；train 半 ${split.trainRows} 行）里 originals 的最小漏怪均值；Δ 的 CI 是逐行配对差的 4,000 次 bootstrap（seed 0x5EED）。「筛选 + K 次模拟」= 8.5 ms + K × 130 ms（任务书成本假设；B6 = ${budget.b6Sims.toFixed(3)} × 130 = ${budget.b6Ms.toFixed(1)} ms，等预算 K = ${budget.kAtEqualBudget.toFixed(3)}）。实测每候选 ${dataset.battleMsPerCandidate.toFixed(1)} ms、特征+打分 ${screenMeasured.toFixed(2)} ms/行时，等预算点仍是约 ${budget.kAtEqualBudget.toFixed(2)}（NOTES-wide-pool §4）。<b>注意：</b>${dataset.fidelityAgree}/${dataset.fidelityCompared} 个 bot 原始候选重跑与记录完全一致；不完整的 ${dataset.fidelityIncomplete} 条重跑全部 ≥ 记录。另：N=64 的宽度收益来自 <code>NOTES-candidate-ceiling</code>，与这里的 48 池筛选是两回事。</p>
</section>

<section class="panel" id="reeval">
  <div class="panel-head">
    <span class="num">05</span>
    <h2>复核：换成最强 pairwise，结论不变——网络筛选不值</h2>
    <span class="tag">定论 · 宽池 report 半 729 行 / 96 场</span>
  </div>
  <p class="lead">同一批 729 行、同一个 B6 = <b>${fmt(b6, 3)}</b>、同一种 4,000 次逐行 bootstrap。交付的 <code>listwise-pair.pt</code> 原样给 48 个候选打分；另在宽池 <b>train 半 740 行</b>上重训 12 步 / 从交付权重微调 120 步做分布内适配（步数只用 train-select 选，report 半不参与）。<b>结果：K=5 / K=6 没有任何 pairwise 变体显著为负；等预算 K ≈ ${budget.kAtEqualBudget.toFixed(2)} 仍落在 K=6 / K=7 的打平区。</b>上一轮「不值」的结论没有被推翻，PROGRESS §3 已写为定论。</p>
  <div class="chart-wrap">
${forestSvg}
  </div>
  <div class="legend">
    <span class="item"><span class="dot red"></span>CI 全 &gt; 0：Δ 显著为正 = 比 B6 多漏（更差）</span>
    <span class="item"><span class="dot amber"></span>CI 跨 0：打平</span>
    <span class="item"><span class="dot green"></span>CI 全 &lt; 0：显著为负 = 更好</span>
    <span class="item">每列一档 K；点 = Δ，横线 = 95% CI</span>
  </div>
  <div class="table-scroll">
    <table class="re-table">
      <thead>
        <tr>
          <th>K</th>
          <th>ridge 修正（对照）</th>
          <th>交付 pair（原样上 48 池）</th>
          <th>pair 重训（12 步）</th>
          <th>pair 微调（120 步，适配最好）</th>
        </tr>
      </thead>
      <tbody>
${reTableRows}
      </tbody>
    </table>
  </div>
  <ul class="bullets">
    <li class="bad"><b>K=5：交付 pair ${sign(rePair.table['5'].deltaNet, 3)}（CI [${sign(rePair.table['5'].ci95Net[0], 3)}, ${sign(rePair.table['5'].ci95Net[1], 3)}]）显著为正（更差）</b>，比修正 ridge 的 ${sign(reRidge.table['5'].deltaNet, 3)} 还差；重训 pair ${sign(reRetrained.table['5'].deltaNet, 3)}（[${sign(reRetrained.table['5'].ci95Net[0], 3)}, ${sign(reRetrained.table['5'].ci95Net[1], 3)}]）也显著为正。最好的微调 pair ${sign(reFinetuned.table['5'].deltaNet, 3)}（[${sign(reFinetuned.table['5'].ci95Net[0], 3)}, ${sign(reFinetuned.table['5'].ci95Net[1], 3)}]）跨 0、点估计仍为正 —— <b>没有任何变体在 K=5 显著为负</b>；交付 pair-rel2 ${sign(reRel2.table['5'].deltaNet, 3)}（[${sign(reRel2.table['5'].ci95Net[0], 3)}, ${sign(reRel2.table['5'].ci95Net[1], 3)}]）同样显著更差。</li>
    <li class="tie"><b>K=6：交付 pair ${sign(rePair.table['6'].deltaNet, 3)}（[${sign(rePair.table['6'].ci95Net[0], 3)}, ${sign(rePair.table['6'].ci95Net[1], 3)}]）显著为正（更差）</b>；修正 ridge ${sign(reRidge.table['6'].deltaNet, 3)}（[${sign(reRidge.table['6'].ci95Net[0], 3)}, ${sign(reRidge.table['6'].ci95Net[1], 3)}]）跨 0，重训 pair ${sign(reRetrained.table['6'].deltaNet, 3)}（[${sign(reRetrained.table['6'].ci95Net[0], 3)}, ${sign(reRetrained.table['6'].ci95Net[1], 3)}]）跨 0；最好的微调 pair 点估计转负 ${sign(reFinetuned.table['6'].deltaNet, 3)}（[${sign(reFinetuned.table['6'].ci95Net[0], 3)}, ${sign(reFinetuned.table['6'].ci95Net[1], 3)}]）但跨 0。<b>没有任何变体在 K=6 显著为负</b>。微调 pair 的 K=7 ${sign(reFinetuned.table['7'].deltaNet, 3)}（[${sign(reFinetuned.table['7'].ci95Net[0], 3)}, ${sign(reFinetuned.table['7'].ci95Net[1], 3)}]）勉强触 0，NOTES 提醒适配模型只有单种子 / 740 行，不宜过度解读。</li>
    <li class="tie"><b>等预算点没变：K ≈ ${budget.kAtEqualBudget.toFixed(2)}，仍落在 K=6 / K=7 之间。</b>修正 ridge 的 K=5 / K=6 / K=7 = ${sign(reRidge.table['5'].deltaNet, 3)} / ${sign(reRidge.table['6'].deltaNet, 3)} / ${sign(reRidge.table['7'].deltaNet, 3)}，与上一轮逐位一致（max |diff| = ${ree.fidelity.maxAbsDiffVsPrevious}）。K=8 / K=16 的数值收益（微调 pair ${sign(reFinetuned.table['8'].deltaNet, 3)} / ${sign(reFinetuned.table['16'].deltaNet, 3)}）主要来自多模拟：同批行的前缀 best-of-K 已拿 ${sign(reFinetuned.table['8'].deltaPrefix, 3)} / ${sign(reFinetuned.table['16'].deltaPrefix, 3)}，网络净贡献仅 ${sign(reNet8, 3)} / ${sign(reNet16, 3)}，却要多付 +${cost8Pct.toFixed(0)}% / +${cost16Pct.toFixed(0)}% 的墙钟。最优选择仍是 K=0：不筛，直接模拟 bot 自己的 ~${budget.b6Sims.toFixed(2)} 个。</li>
    <li><b>为什么交付 pair 反而不如 ridge：不是目标坏了，是分布不匹配。</b>pair 只在 teacher 的 rankable 候选对上训练；宽池 report 的 ${reStats.origCandidates.toLocaleString('en-US')} 个 originals 里 ${reStats.teacherStop.toLocaleString('en-US')} 个（${(reStats.teacherStop / reStats.origCandidates * 100).toFixed(1)}%）在 teacher 是 stop、从未进入训练对；每行 48 个候选中约 ${Math.round(dataset.meanCandidatesPerRow - dataset.meanOrigPerRow)} 个是交付权重从未见过的一次编辑变异候选。它在训练见过的 teacher-rankable originals 上仍强（orig-only 布局：τ ${fmt(reTau.origOnlyTeacherRankable.tauMean, 3)} / top-1 ${(reTau.origOnlyTeacherRankable.top1MinLeaks * 100).toFixed(1)}%），但在全部 48 候选上 τ 只有 ${fmt(rePair.diag.kendallTauMean, 3)}；分布内微调也只到 τ ${fmt(reFinetuned.diag.kendallTauMean, 3)} ≈ ridge ${fmt(reRidge.diag.kendallTauMean, 3)}，远低于它在 teacher val 上的 ${fmt(pair.tau_mean, 3)}。</li>
  </ul>
  <p class="fine"><b>出处：</b><code>tools/ai/rl/NOTES-wide-pool-reeval.md</code> §0.3、§1–§4、§6、§7 与 <code>tools/ai/rl/out/wide-pool-reeval/reeval.json</code>（<code>report.pair</code>、<code>report.ridgeCorrected</code>、<code>report.pairRetrainedWide</code>、<code>report.pairFinetunedWide</code>、<code>report.pairRel2</code>、<code>comparison</code>、<code>ablations</code>、<code>fidelity</code>）。四个模型同一批 report 729 行 / 96 场、B6 = ${fmt(b6, 4)}、完美筛选器 = ${fmt(perfect, 4)}；Δ 的 CI 是逐行配对差的 4,000 次 bootstrap。<b>口径：</b>「交付 pair / pair-rel2」是原样给 48 池打分；「重训 / 微调」只在宽池 train 半（${ree.meta.split.trainRows} 行）上做，步数只用 train-select 选、report 半不参与，适配模型只有单随机种子（0），所以对适配版只下「与 ridge 同级、未显著更优」的结论。K=8/16 的墙钟按 8.5 ms + K × 130 ms 与 B6 = ${budget.b6Ms.toFixed(1)} ms 计算，与第 04 块同口径。</p>
</section>

<section class="panel" id="scale">
  <div class="panel-head">
    <span class="num">06</span>
    <h2>数据规模与成本：实验已经不便宜，便宜的是迭代</h2>
    <span class="tag">实测 / 引用</span>
  </div>
  <p class="lead">这些数字回答「这一堆实验到底跑了多少、还要花多少」：teacher 数据是 6,300 局的 <b>75,000 行 / 456,249 个候选</b>；宽池把 <b>70,512 个候选全部真跑</b>了一遍，花 34.5 分钟；而网络前向是 <b>64 个候选 8.48 ms</b>、训练一轮约 <b>3 分钟</b> —— 所以贵的是<b>真模拟</b>，不是网络本身。</p>
  <div class="stats">
    <div class="stat">
      <div class="s-label">Teacher 数据</div>
      <div class="big">${NOTES_CONST.trainRows.toLocaleString('en-US')} <span class="unit">行</span></div>
      <div class="sub">${NOTES_CONST.trainCandidates.toLocaleString('en-US')} 个候选</div>
      <p>${NOTES_CONST.trainMatches.toLocaleString('en-US')} 局 · R5+ ${NOTES_CONST.trainMainRows.toLocaleString('en-US')} 行 / R1–R4 ${NOTES_CONST.trainEarlyRows.toLocaleString('en-US')} 行 · ${NOTES_CONST.trainGbs} GB · 采集 ${NOTES_CONST.trainHours} h</p>
    </div>
    <div class="stat cyan">
      <div class="s-label">宽池：全部真跑 Battle</div>
      <div class="big">${dataset.candidates.toLocaleString('en-US')} <span class="unit">个候选</span></div>
      <div class="sub">${dataset.rows.toLocaleString('en-US')} 行 × ${dataset.meanCandidatesPerRow.toFixed(0)} / ${dataset.matches} 场</div>
      <p>墙钟 ${(dataset.wallSeconds / 60).toFixed(1)} min · 实测 ${dataset.battleMsPerCandidate.toFixed(1)} ms/候选（任务参考 130 ms）· 聚合 34.0 场/秒（12 进程）</p>
    </div>
    <div class="stat teal">
      <div class="s-label">JS 推理</div>
      <div class="big">${NOTES_CONST.jsMs64.toFixed(2)} <span class="unit">ms / 64 候选</span></div>
      <div class="sub">v2 编码一次 + 纯 JS 前向</div>
      <p>与 PyTorch 最大误差 ${NOTES_CONST.jsMaxErr} · 权重 f32 ${NOTES_CONST.weightsMib} MiB · 浏览器 / Node 通用（infer.mjs）</p>
    </div>
    <div class="stat violet">
      <div class="s-label">训练成本</div>
      <div class="big">≈${Math.round(NOTES_CONST.trainSecs / 60)} <span class="unit">分钟 / 一轮</span></div>
      <div class="sub">${NOTES_CONST.trainEpochs} epoch / ${Math.round(NOTES_CONST.trainEpochRows / 1000)}k 行 ≈ ${NOTES_CONST.trainSecs} s</div>
      <p>显存 ≤ ${NOTES_CONST.trainVramGbs} GB（RTX 4090）· 迭代极便宜：贵的是标签（真跑）和真模拟，不是训练。</p>
    </div>
    <div class="stat amber">
      <div class="s-label">筛选成本 · 别把两个 8.5 ms 混用</div>
      <div class="big">${screenMeasured.toFixed(2)} <span class="unit">ms / 行（实测）</span></div>
      <div class="sub">Python 特征 ${diag.featureCostMsPerRow.toFixed(3)} + 打分 ${diag.scoreCostMsPerRow.toFixed(3)} ms</div>
      <p>上面的 8.48 ms 是 JS 给 64 个候选做 Transformer 前向；宽池筛选是 Python 手工特征 + 岭回归，实测约 ${screenMeasured.toFixed(1)} ms/行（NOTES-wide-pool §8 记 14.4 ms/行）。任务书成本账里假设的是 8.5 ms；用实测重算等预算点仍是约 ${budget.kAtEqualBudget.toFixed(2)} 次模拟，结论不变。</p>
    </div>
  </div>
  <p class="fine"><b>成本账（B6 vs 筛 48）：</b>B6 = ${budget.b6Sims.toFixed(3)} 次 × 130 ms = <b>${budget.b6Ms.toFixed(1)} ms</b>；筛 48 取 K = 8.5 + K×130 ms：K=5 ${budget.perK['5'].toFixed(1)} ms（便宜约 ${Math.abs(cost5Pct).toFixed(0)}% 但更差）、K=6 ${budget.perK['6'].toFixed(1)} ms（−${Math.abs(cost6Pct).toFixed(0)}%）、K=7 ${budget.perK['7'].toFixed(1)} ms（+${cost7Pct.toFixed(0)}%）、K=8 ${budget.perK['8'].toFixed(1)} ms（+${cost8Pct.toFixed(0)}%）、K=16 ${budget.perK['16'].toFixed(1)} ms（+${cost16Pct.toFixed(0)}%）。实测每候选 ${budget.measuredBattleMs.toFixed(1)} ms 时，等预算 K = ${budget.b6Sims.toFixed(2)} − ${(budget.measuredFeatureMsPerRow + budget.measuredScoreMsPerRow).toFixed(1)}/${budget.measuredBattleMs.toFixed(1)} ≈ 6.72（NOTES-wide-pool §4）。</p>
</section>

<section class="panel" id="rejected">
  <div class="panel-head">
    <span class="num">07</span>
    <h2>已证否清单：这些路不要再试；还成立的只有宽度与生成器</h2>
    <span class="tag">不要再试 / 下一步</span>
  </div>
  <div class="two-col">
    <div class="box bad-box">
      <h3><span class="glyph">✕</span>已证否（不要再试）</h3>
      <ul class="xlist">
        <li><b>网络筛选宽池候选：已复核，定论不值。</b>换成最强 pairwise 重跑宽池 K 曲线：K=5 / K=6 没有任何 pairwise 变体显著为负（交付 pair ${sign(rePair.table['5'].deltaNet, 3)} / ${sign(rePair.table['6'].deltaNet, 3)} 显著为正、更差；最好的微调 pair ${sign(reFinetuned.table['5'].deltaNet, 3)} / ${sign(reFinetuned.table['6'].deltaNet, 3)} 都跨 0）；等预算 K ≈ ${budget.kAtEqualBudget.toFixed(2)} 仍打平，K=8/16 的收益主要来自多模拟。最优仍是 K=0：不筛，直接模拟 bot 自己的 ~${budget.b6Sims.toFixed(2)} 个。</li>
        <li><b>网络替代模拟：不行。</b>最好的手工特征模型 rankable 遗憾 +${NOTES_CONST.regretRidgeOld.toFixed(3)}，引擎 +${NOTES_CONST.regretEngine.toFixed(3)}（约 ${Math.round(regretRatioRidge)} 倍）；Transformer v2 修正方向后也仍是 +0.953。</li>
        <li><b>Transformer v1 / v2：不过关。</b>top-1① ${NOTES_CONST.top1V1.toFixed(2)}% / ${NOTES_CONST.top1V2.toFixed(1)}%，都低于「永远选候选 0」的 ${NOTES_CONST.top1Cand0.toFixed(2)}%。</li>
        <li><b>用 ΔN &lt; 0 判优劣：不可能。</b>这份数据的候选池就是引擎跑过的约 6.92 个，完美排序器下限也只有 −0.0296，ΔN 指标已废弃。</li>
        <li><b>预测「会被早停」：不行。</b>分类头 64.1% vs 常数基线 63.7%，只学到先验。</li>
        <li><b>加空间几何特征：救不了。</b>+118 维只让 ΔN 从 +0.848 变 +0.879（Δ0.03，约等于噪声）。缺的是战斗动力学。</li>
        <li><b>候选序号 / 行内相对：假信号。</b>84.5% 的行里「最后一个活着的候选」就是最优，是早停副作用；rel2 修掉并列泄漏后，6 个神经目标全部变差。</li>
        <li><b>纯 listwise 交叉熵：最差一组。</b>τ 0.0769、Δ(all) +1.280；<code>winner</code> 在 27.6% 的全平行上是随机 tiebreak。</li>
        <li><b>带宽 / 后台进程 / GC：都不是瓶颈。</b>12 线程拷贝 66 GB/s，workload 只用 11–13 GB/s；并发甜点 12。</li>
      </ul>
    </div>
    <div class="box good-box">
      <h3><span class="glyph">✓</span>还成立：宽度本身有回报；下一步做分级预算</h3>
      <ul class="xlist">
        <li><b>搜索宽度真的有回报。</b>best-of-64 的平均最优漏怪比当前 6.09 个候选：随机邻居 −${Math.abs(NOTES_CONST.best64RandomPct).toFixed(1)}%、贪心局部搜索 −${Math.abs(NOTES_CONST.best64GreedyPct).toFixed(1)}%，到 64 仍未饱和；同 64 次评估下贪心比一次性随机邻居多 45% 收益。</li>
        <li><b>杠杆在候选生成器，不在打分器。</b>宽池 86% 是变异候选，平均漏怪 ${NOTES_CONST.muLeaksMutant.toFixed(3)} vs bot 原候选 ${NOTES_CONST.muLeaksOrigin.toFixed(3)}；奖金集中在 5–10% 的尾部。</li>
      </ul>
      <p class="box-foot" style="border-top:1px dashed #22344f;padding-top:11px;margin-top:12px"><b style="color:#a9c0dd">下一步顺序（PROGRESS §5）：</b></p>
      <ol class="next" style="margin-top:8px">
        <li><b>分级预算（先做）：</b>${b6ZeroPct.toFixed(0)}% 的备战 B6 已是 0 漏怪，可直接跳过；先测「宽度 6→8/16」在真实对局里的收益与 CPU 代价（R10–R13 最值钱：B6 ${report.bands['R10-R13'].b6.toFixed(3)} vs R5–R9 ${report.bands['R5-R9'].b6.toFixed(3)}）。若预算被迫加宽，K=8 是唯一单位时间收益还解释得通的点，但主要收益来自加宽本身，不是 pairwise 打分器（NOTES-wide-pool-reeval §6）。</li>
        <li><b>真正的杠杆：候选生成器，不是打分器。</b>宽池 ${NOTES_CONST.mutantSharePct}% 是变异候选，平均漏怪 ${NOTES_CONST.muLeaksMutant.toFixed(3)} vs bot 原候选 ${NOTES_CONST.muLeaksOrigin.toFixed(3)}；奖金集中在 5–10% 的尾部。缺的是「造出更多好的」，不是「从 48 个里挑出好的」（PROGRESS §5.2）。</li>
        <li><b>ML 的剩余位置：</b>学「提议」而不是「打分」—— 直接产出布局，再用真模拟验收；只在分级预算与候选生成器两条路做完之后再考虑（PROGRESS §5.3）。</li>
      </ol>
    </div>
  </div>
</section>

<div class="case-link">
  <span class="lead-in">配套真实案例：</span>
  <span><code>tools/ai/rl/NOTES-examples.md</code></span>
  <span>report 半 8 行（48 个候选全真跑）：<span class="stat-inline">2</span> 行模型命中唯一最优，<span class="stat-inline">6</span> 行挑错（其中 2 行仍优于 B6、4 行劣于 B6）。</span>
  <span style="flex-basis:100%;color:#8fa6c4">例子：R5 · seed 1310 真最优 0 漏，模型 top-1 挑到 18 漏；R9 · seed 1454 模型挑到 2 漏，但同一父本的 swap 变异只有 0 漏。</span>
</div>

<footer>
  <div class="foot-grid">
    <div>
      <h3>数据日期</h3>
      <p>截至 <b style="color:#b9cbe3">2026-12-21</b>（PROGRESS / NOTES / 产物文件的最后修改日期，含 pairwise 复核定论）。<br>页面生成：${generatedAt}，由 <code>tools/ai/rl/scoreboard.mjs</code> 读取已有 JSON 生成。</p>
      <p>本页为单文件离线页面：内联 CSS + 内联 SVG，<b>无脚本、无外部字体、无图片、无网络请求</b>。标注 ≈、×、% 的换算均由原始数字直接计算。</p>
    </div>
    <div>
      <h3>所有数字的出处</h3>
      <ul>
        <li><code>tools/ai/rl/PROGRESS.md</code> §0、§1.2–1.6、§2、§2.1、§3、§5</li>
        <li><code>tools/ai/rl/NOTES-listwise.md</code> §0.1、§0.2、§1.1、§1.3、§3、§4.1、§9、§10</li>
        <li><code>tools/ai/rl/NOTES-wide-pool.md</code> §1.3、§2、§3、§4、§6、§7、§8</li>
        <li><code>tools/ai/rl/NOTES-wide-pool-reeval.md</code> §0.3、§1–§4、§6、§7；<code>tools/ai/rl/out/wide-pool-reeval/reeval.json</code>（pairwise 复核：交付 pair / 重训 / 微调 / 修正 ridge）</li>
        <li><code>tools/ai/rl/NOTES-tabular-probe.md</code> §3、§4、§5、§6</li>
        <li><code>tools/ai/rl/NOTES-encoder-v2.md</code> §4、§5；<code>NOTES-candidate-ceiling.md</code> §2</li>
        <li><code>tools/ai/rl/out/wide-pool/eval.json</code> · <code>wide-pool-manifest.json</code></li>
        <li><code>tools/ai/rl/out/models/listwise-report.json</code></li>
        <li>案例数据：<code>tools/ai/rl/out/wide-pool/wide-pool.jsonl</code>（report 半）→ <code>tools/ai/rl/NOTES-examples.md</code></li>
      </ul>
    </div>
  </div>
  <div class="stamp">
    <span>Stronghold Protocol · AI 研究看板 · 只消费已有产物，不产生新实验结论</span>
    <span>已复核，定论：网络能排序但挑不准；「网络筛选」不值（K=5 / K=6 无变体显著为负）</span>
  </div>
</footer>

</div>
</body>
</html>
`;

fs.writeFileSync(OUT_FILE, html, 'utf8');
const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
console.log(`[scoreboard] wrote ${OUT_FILE} (${kb} KB)`);
console.log(`[scoreboard] pair τ=${fmt(pair.tau_mean, 4)} top1①=${fmt(pair.top1_minleaks_disc * 100, 2)}% top1②=${fmt(pair.top1_rank_minleaks_disc * 100, 2)}% Δrank=${fmt(pair.delta_rank, 3)}`);
console.log(`[scoreboard] wide-pool B6=${fmt(b6, 4)} perfect=${fmt(perfect, 4)} K6=${sign(table['6'].deltaNet, 3)} K7=${sign(table['7'].deltaNet, 3)}`);
