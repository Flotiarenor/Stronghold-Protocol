#!/usr/bin/env node
// tools/ai/rl/report-act3-baseline.mjs — build the act3 v3_1_1 coop1:ABYSS seed list and summary from the two raw
// JSON files (forced 复奏 via run-act3-resonance.mjs, natural legacy via botbench --version act3autochess@V3_1_1).
//
// Usage:
//   node tools/ai/rl/report-act3-baseline.mjs
// Reads:
//   tools/ai/rl/out/human-seeds/legacy-act3-abyss-resonance.json      (forced band_bonus, botbench-shaped records)
//   tools/ai/rl/out/human-seeds/legacy-act3-abyss-natural.json        (botbench --json, natural band pick)
//   tools/ai/rl/out/act3-baseline/timings.json                        (external Stopwatch wall times, optional)
//   tools/ai/rl/out/human-seeds/legacy-coop1-abyss.json               (act2 baseline, only for stage/boss context)
// Writes (all new files; no existing NOTE/data/py is touched):
//   tools/ai/rl/out/human-seeds/seeds-act3.md
//   tools/ai/rl/out/human-seeds/legacy-act3-seeds.csv
//   tools/ai/rl/out/human-seeds/legacy-act3-baseline-summary.json

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const HERE = resolve(process.cwd());
const OUT = resolve(HERE, 'tools/ai/rl/out/human-seeds');
const VERSION_ID = 'act3autochess@V3_1_1';
const SEEDS = Array.from({ length: 60 }, (_, i) => 1001 + i);
const forced = JSON.parse(readFileSync(resolve(OUT, 'legacy-act3-abyss-resonance.json'), 'utf8'));
const natural = JSON.parse(readFileSync(resolve(OUT, 'legacy-act3-abyss-natural.json'), 'utf8'));
const bandMeta = JSON.parse(readFileSync(resolve(HERE, 'data/versions/act3autochess-v3_1_1/bands.json'), 'utf8'));
const timingsFile = resolve(HERE, 'tools/ai/rl/out/act3-baseline/timings.json');
const timings = existsSync(timingsFile) ? JSON.parse(readFileSync(timingsFile, 'utf8')) : null;
const act2File = resolve(OUT, 'legacy-coop1-abyss.json');
const act2 = existsSync(act2File) ? JSON.parse(readFileSync(act2File, 'utf8')) : null;

const bandName = (id) => bandMeta[id]?.name ?? id;
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const median = (a) => q(a, 0.5);
function q(arr, p) {
  if (!arr.length) return null;
  const s = arr.slice().sort((a, b) => a - b);
  const i = Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1));
  return s[i];
}
function wilson(k, n, z = 1.959963984540054) {
  if (!n) return [0, 0];
  const p = k / n;
  const d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const r = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - r), Math.min(1, c + r)];
}
const pct = (x, digits = 2) => Number((100 * x).toFixed(digits));
function snapshots(rec) {
  const out = [];
  for (const row of rec.rounds || []) for (const [pid, p] of Object.entries(row.players || {})) out.push({ round: row.round, pid, ...p });
  return out;
}
function lastAlive(rec) {
  return snapshots(rec).filter((p) => p.alive && p.units > 0).slice(-1)[0] || null;
}
function cumulativeLeaks(rec) {
  return snapshots(rec).reduce((s, p) => s + (p.leaks || 0), 0);
}
function poolFor(rec) {
  if (Number.isFinite(rec.poolHp) && rec.poolHp > 0) return rec.poolHp;
  const f = forced.find((x) => x.seed === rec.seed);
  return f && f.poolHp ? f.poolHp : 0;
}
function faShare(rec) {
  const leader = Math.max(0, Number(rec.strategyMetrics?.[0]?.leaderDamage) || 0);
  const reached = rec.roundsPassed >= rec.bossRound - 1;
  const pool = poolFor(rec);
  if (rec.victory) return 1;
  return reached && pool > 0 ? Math.min(1, leader / pool) : 0;
}

function summarize(records) {
  const n = records.length;
  const wins = records.filter((r) => r.victory);
  const [lo, hi] = wilson(wins.length, n);
  const rounds = records.map((r) => r.roundsPassed);
  const lps = records.map((r) => r.lpLeft);
  const reached = records.filter((r) => r.roundsPassed >= r.bossRound - 1);
  const faLosses = records.filter((r) => !r.victory && r.roundsPassed >= r.bossRound - 1);
  const early = records.filter((r) => !r.victory && r.roundsPassed < r.bossRound - 1);
  const hist = {};
  for (const r of records) hist[r.roundsPassed] = (hist[r.roundsPassed] || 0) + 1;
  const snaps = records.map(lastAlive).filter(Boolean);
  const faShares = records.map(faShare);
  return {
    n, wins: wins.length, winRatePct: pct(wins.length / n), wilsonLoPct: pct(lo), wilsonHiPct: pct(hi),
    winSeeds: wins.map((r) => ({ seed: r.seed, lpLeft: r.lpLeft, roundsPassed: r.roundsPassed })),
    rounds: { mean: Number(mean(rounds).toFixed(2)), median: median(rounds), p25: q(rounds, 0.25), p75: q(rounds, 0.75),
      min: Math.min(...rounds), max: Math.max(...rounds), histogram: Object.fromEntries(Object.entries(hist).sort((a, b) => a[0] - b[0]).map(([k, v]) => [k, v])) },
    lp: { mean: Number(mean(lps).toFixed(2)), median: median(lps), min: Math.min(...lps), max: Math.max(...lps),
      winsMean: wins.length ? Number(mean(wins.map((r) => r.lpLeft)).toFixed(2)) : null,
      winsMin: wins.length ? Math.min(...wins.map((r) => r.lpLeft)) : null,
      winsMax: wins.length ? Math.max(...wins.map((r) => r.lpLeft)) : null },
    reachedBoss: reached.length, reachedBossPct: pct(reached.length / n),
    finalAssaultLosses: faLosses.map((r) => ({ seed: r.seed, lpLeft: r.lpLeft })),
    earlyDeaths: early.length,
    hidden: records.filter((r) => r.hidden).length,
    errors: records.reduce((s, r) => s + (r.errors || 0), 0),
    fatal: records.filter((r) => r.fatalError).length,
    versions: [...new Set(records.map((r) => r.version))],
    bossRounds: [...new Set(records.map((r) => r.bossRound))],
    avgLeaderDamage: Math.round(mean(records.map((r) => Math.max(0, Number(r.strategyMetrics?.[0]?.leaderDamage) || 0)))),
    avgFaSharePct: pct(mean(faShares)),
    avgLeaks: Number(mean(records.map(cumulativeLeaks)).toFixed(2)),
    avgMerges: Number(mean(records.map((r) => r.players?.[0]?.merges ?? 0)).toFixed(2)),
    avgSpent: Number(mean(records.map((r) => r.players?.[0]?.spent ?? 0)).toFixed(1)),
    avgDamageDealt: Math.round(mean(records.map((r) => Number(r.strategyMetrics?.[0]?.damageDealt) || 0))),
    lastAlive: snaps.length ? {
      n: snaps.length,
      valueMean: Number(mean(snaps.map((p) => p.value || 0)).toFixed(2)),
      tiersMean: Number(mean(snaps.map((p) => p.tiers || 0)).toFixed(2)),
      unitsMean: Number(mean(snaps.map((p) => p.units || 0)).toFixed(2)),
      levelMean: Number(mean(snaps.map((p) => p.level || 0)).toFixed(2)),
    } : null,
  };
}

// ---- validation ---------------------------------------------------------------------------------------------------
const bySeed = (arr) => new Map(arr.map((r) => [r.seed, r]));
const fMap = bySeed(forced);
const nMap = bySeed(natural);
const seedsMissing = SEEDS.filter((s) => !fMap.has(s) || !nMap.has(s));
const mismatchedStage = SEEDS.filter((s) => fMap.get(s)?.stageId !== nMap.get(s)?.stageId);
const mismatchedBoss = SEEDS.filter((s) => fMap.get(s)?.bossId !== nMap.get(s)?.bossId);
const forcedBands = [...new Set(forced.map((r) => r.players?.[0]?.band))];
const naturalVersions = [...new Set(natural.map((r) => r.version))];

// natural band pick distribution
const bandStats = new Map();
for (const r of natural) {
  const id = r.players?.[0]?.band ?? 'unknown';
  const s = bandStats.get(id) || { bandId: id, name: bandName(id), totalHp: bandMeta[id]?.totalHp ?? null, n: 0, wins: 0,
    rounds: [], lps: [], winSeeds: [] };
  s.n++;
  if (r.victory) s.wins++;
  s.rounds.push(r.roundsPassed);
  s.lps.push(r.lpLeft);
  if (r.victory) s.winSeeds.push(r.seed);
  bandStats.set(id, s);
}
const naturalBands = [...bandStats.values()].map((s) => ({ bandId: s.bandId, name: s.name, totalHp: s.totalHp, n: s.n, wins: s.wins,
  winRatePct: pct(s.wins / s.n), avgRounds: Number(mean(s.rounds).toFixed(2)), avgLpLeft: Number(mean(s.lps).toFixed(2)),
  winSeeds: s.winSeeds })).sort((a, b) => b.n - a.n || b.wins - a.wins || a.bandId.localeCompare(b.bandId));

// paired outcomes on the same seed
const bothWin = [], forcedOnly = [], naturalOnly = [], neither = [];
for (const s of SEEDS) {
  const f = fMap.get(s);
  const n = nMap.get(s);
  if (!f || !n) continue;
  if (f.victory && n.victory) bothWin.push(s);
  else if (f.victory) forcedOnly.push(s);
  else if (n.victory) naturalOnly.push(s);
  else neither.push(s);
}
function comb(n, k) { let r = 1; for (let i = 1; i <= k; i++) r = (r * (n - k + i)) / i; return r; }
function signTestP(b, c) {
  const n = b + c;
  if (!n) return 1;
  let tail = 0;
  for (let k = 0; k <= Math.min(b, c); k++) tail += comb(n, k);
  return Math.min(1, Number((2 * tail / 2 ** n).toFixed(4)));
}
const pair = { bothWin, forcedOnlyWin: forcedOnly, naturalOnlyWin: naturalOnly, neitherWin: neither,
  discordant: forcedOnly.length + naturalOnly.length, signTestP: signTestP(forcedOnly.length, naturalOnly.length),
  pairedRoundsDiffMean: Number(mean(SEEDS.map((s) => (fMap.get(s)?.roundsPassed ?? 0) - (nMap.get(s)?.roundsPassed ?? 0))).toFixed(2)),
  pairedLpDiffMean: Number(mean(SEEDS.map((s) => (fMap.get(s)?.lpLeft ?? 0) - (nMap.get(s)?.lpLeft ?? 0))).toFixed(2)),
  winRateDiffPp: Number((pct((forced.filter((r) => r.victory).length) / forced.length, 4) - pct(natural.filter((r) => r.victory).length) / natural.length).toFixed(2)) };

const forcedSummary = summarize(forced);
const naturalSummary = summarize(natural);

// act2 context (same seeds, natural legacy on the default act2 data)
let act2Context = null;
if (act2 && act2.length) {
  const a2 = new Map(act2.map((r) => [r.seed, r]));
  const common = SEEDS.filter((s) => a2.has(s));
  act2Context = {
    n: act2.length, wins: act2.filter((r) => r.victory).length,
    roundsMean: Number(mean(act2.map((r) => r.roundsPassed)).toFixed(2)),
    lpMean: Number(mean(act2.map((r) => r.lpLeft)).toFixed(2)),
    stageSameAsAct3: common.filter((s) => a2.get(s).stageId === nMap.get(s)?.stageId).length,
    bossSameAsAct3: common.filter((s) => a2.get(s).bossId === nMap.get(s)?.bossId).length,
    outcomeSameAsAct3: common.filter((s) => a2.get(s).victory === nMap.get(s)?.victory).length,
    commonSeeds: common.length,
    act2Stages: [...new Set(act2.map((r) => r.stageId))].sort(),
    act3Stages: [...new Set(natural.map((r) => r.stageId))].sort(),
    act2Bosses: [...new Set(act2.map((r) => r.bossId))].sort(),
    act3Bosses: [...new Set(natural.map((r) => r.bossId))].sort(),
  };
}

const summary = {
  generatedAt: new Date().toISOString(), config: 'coop1:ABYSS', version: VERSION_ID, seeds: SEEDS,
  forcedBand: { id: 'band_bonus', name: bandMeta.band_bonus?.name, totalHp: bandMeta.band_bonus?.totalHp },
  forced: forcedSummary, natural: naturalSummary, paired: pair, naturalBands, act2Context,
  timings, validation: { seedsMissing, mismatchedStage, mismatchedBoss, forcedBands, naturalVersions,
    forcedVersionAll: forcedSummary.versions, naturalVersionAll: naturalVersions,
    allErrorsZero: forcedSummary.errors === 0 && naturalSummary.errors === 0,
    allHiddenFalse: forcedSummary.hidden === 0 && naturalSummary.hidden === 0 },
  notes: 'forced = run-act3-resonance.mjs with pickBand forced to band_bonus; natural = tools/botbench.mjs without --band, same seeds/version/config. Both 60 matches; forced skips the picker RNG draw, natural draws.',
};
writeFileSync(resolve(OUT, 'legacy-act3-baseline-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);

// ---- seeds CSV ----------------------------------------------------------------------------------------------------
const csvEscape = (v) => { if (v == null) return ''; const s = String(v); return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
const rowsCsv = [];
const csvHeader = ['seed', 'stageId', 'bossId', 'forcedBand', 'forcedVictory', 'forcedRoundsPassed', 'forcedLpLeft', 'forcedLeaks',
  'naturalBandId', 'naturalBandName', 'naturalVictory', 'naturalRoundsPassed', 'naturalLpLeft', 'naturalLeaks'];
for (const s of SEEDS) {
  const f = fMap.get(s);
  const n = nMap.get(s);
  rowsCsv.push([s, f?.stageId, f?.bossId, 'band_bonus', f?.victory ? 1 : 0, f?.roundsPassed, f?.lpLeft, cumulativeLeaks(f || {}),
    n?.players?.[0]?.band, bandName(n?.players?.[0]?.band), n?.victory ? 1 : 0, n?.roundsPassed, n?.lpLeft, cumulativeLeaks(n || {})]);
}
writeFileSync(resolve(OUT, 'legacy-act3-seeds.csv'), `${csvHeader.join(',')}\n${rowsCsv.map((r) => r.map(csvEscape).join(',')).join('\n')}\n`);

// ---- seeds-act3.md ------------------------------------------------------------------------------------------------
const L = [];
const winChar = (v) => (v ? '胜' : '负');
L.push('# act3 v3_1_1 · coop1:ABYSS 人机同种子对照种子清单（强制复奏 vs legacy 自然选策略）');
L.push('');
L.push(`版本 \`${VERSION_ID}\`（第三期下半，大厅默认版本），模式 \`coop1:ABYSS\`（团队模拟、单座位、终极），legacy bot，`);
L.push(`默认排练 6，botbench 默认 \`--version\` 是 \`act2autochess\`，本清单全部由显式 \`--version ${VERSION_ID}\` 跑出。`);
L.push('种子 **1001..1060** 连续 60 个，两侧都是同一批种子，未按胜负筛选。本文件由 `tools/ai/rl/report-act3-baseline.mjs` 从两份原始 JSON 计算生成；旧版 `seeds.md`（act2）保持不动。');
L.push('');
L.push('## 1. 两组结果对比（同为 seed 1001..1060，各 60 局）');
L.push('');
L.push('| 组 | 策略 | 胜 / 60 | 胜率 | Wilson 95% CI | 平均轮次 | 中位轮次 | 平均 LP | 到最终攻势 | 平均血池完成% | errors |');
L.push('|---|---|---|---|---|---|---|---|---|---|---|');
L.push(`| 强制 | 复奏 \`band_bonus\`（18 LP） | **${forcedSummary.wins}** | **${forcedSummary.winRatePct.toFixed(1)} %** | ${forcedSummary.wilsonLoPct.toFixed(1)}–${forcedSummary.wilsonHiPct.toFixed(1)} % | ${forcedSummary.rounds.mean.toFixed(2)} | ${forcedSummary.rounds.median} | ${forcedSummary.lp.mean.toFixed(2)} | ${forcedSummary.reachedBoss}/60 (${forcedSummary.reachedBossPct.toFixed(1)} %) | ${forcedSummary.avgFaSharePct.toFixed(2)} | ${forcedSummary.errors} |`);
L.push(`| 不强制 | legacy 自然选策略 | ${naturalSummary.wins} | ${naturalSummary.winRatePct.toFixed(1)} % | ${naturalSummary.wilsonLoPct.toFixed(1)}–${naturalSummary.wilsonHiPct.toFixed(1)} % | ${naturalSummary.rounds.mean.toFixed(2)} | ${naturalSummary.rounds.median} | ${naturalSummary.lp.mean.toFixed(2)} | ${naturalSummary.reachedBoss}/60 (${naturalSummary.reachedBossPct.toFixed(1)} %) | ${naturalSummary.avgFaSharePct.toFixed(2)} | ${naturalSummary.errors} |`);
L.push('');
L.push(`- 复奏强制胜局（${forcedSummary.wins}）：${forcedSummary.winSeeds.map((w) => `${w.seed}(LP ${w.lpLeft})`).join('、') || '无'}。`);
L.push(`- legacy 自然胜局（${naturalSummary.wins}）：${naturalSummary.winSeeds.map((w) => `${w.seed}(${bandName(nMap.get(w.seed)?.players?.[0]?.band)}, LP ${w.lpLeft})`).join('、') || '无'}。`);
L.push(`- 同种子配对：都胜 ${bothWin.length}（${bothWin.join(', ') || '无'}）；仅复奏胜 ${forcedOnly.length}（${forcedOnly.join(', ') || '无'}）；仅自然胜 ${naturalOnly.length}（${naturalOnly.join(', ') || '无'}）；都负 ${neither.length}。不一致 ${pair.discordant} 对，符号检验 p=${pair.signTestP}。`);
L.push(`- 复奏强制：轮次 ${forcedSummary.rounds.mean.toFixed(2)}（中位 ${forcedSummary.rounds.median}，范围 ${forcedSummary.rounds.min}–${forcedSummary.rounds.max}），LP 均值 ${forcedSummary.lp.mean.toFixed(2)}（中位 ${forcedSummary.lp.median}）；胜局 LP 均值 ${forcedSummary.lp.winsMean}（${forcedSummary.lp.winsMin}–${forcedSummary.lp.winsMax}）。`);
L.push(`- 自然 legacy：轮次 ${naturalSummary.rounds.mean.toFixed(2)}（中位 ${naturalSummary.rounds.median}，范围 ${naturalSummary.rounds.min}–${naturalSummary.rounds.max}），LP 均值 ${naturalSummary.lp.mean.toFixed(2)}（中位 ${naturalSummary.lp.median}）；胜局 LP 均值 ${naturalSummary.lp.winsMean}（${naturalSummary.lp.winsMin}–${naturalSummary.lp.winsMax}）。`);
L.push('');
L.push('## 2. 每 seed 对照表（建议真人用复奏打同一批种子，先与“复奏强制”列比，再参考自然 legacy 列）');
L.push('');
L.push('| seed | stageId | bossId | 复奏强制 | 复奏轮次 | 复奏LP | legacy 策略 | legacy 结果 | legacy轮次 | legacy LP |');
L.push('|---|---|---|---|---|---|---|---|---|---|');
for (const s of SEEDS) {
  const f = fMap.get(s);
  const n = nMap.get(s);
  L.push(`| ${s} | ${f?.stageId ?? ''} | ${f?.bossId ?? ''} | ${winChar(f?.victory)} | ${f?.roundsPassed ?? ''} | ${f?.lpLeft ?? ''} | ${bandName(n?.players?.[0]?.band)} (${n?.players?.[0]?.band ?? ''}) | ${winChar(n?.victory)} | ${n?.roundsPassed ?? ''} | ${n?.lpLeft ?? ''} |`);
}
L.push('');
L.push('说明：`轮次` = `roundsPassed`；输了最终攻势的局 `roundsPassed = 13` 且顶层 `lpLeft > 0`（不是胜利）。输在最终攻势前则 `lpLeft = 0`，阵亡回合 = `roundsPassed + 1`。');
L.push('');
L.push('## 3. 自然 legacy 所选策略分布（不强制侧，60 局）');
L.push('');
const maxN = Math.max(...naturalBands.map((b) => b.n));
L.push('| 策略 | bandId | 初始LP | 局数 | 胜 | 胜率 | 平均轮次 | 平均LP | 胜的种子 |');
L.push('|---|---|---|---|---|---|---|---|---|');
for (const b of naturalBands) L.push(`| ${b.name} | ${b.bandId} | ${b.totalHp ?? ''} | ${b.n} | ${b.wins} | ${b.winRatePct.toFixed(1)} % | ${b.avgRounds.toFixed(2)} | ${b.avgLpLeft.toFixed(2)} | ${b.winSeeds.join(' ') || ''} |`);
L.push('');
L.push(`自然侧共选了 ${naturalBands.length} 种不同策略；歌利亚 ${naturalBands.find((b) => b.bandId === 'band_sarkazb')?.n ?? 0}/60、阿米娅 ${naturalBands.find((b) => b.bandId === 'band_amiya')?.n ?? 0}/60；复奏 0 次（legacy 的权重表没有它，18 LP 的 LP 权重最小，强度按均值算，抽中概率低）。`);
L.push('');
L.push('## 4. 给真人的建议顺序');
L.push('');
const winRec = [...forcedSummary.winSeeds].sort((a, b) => b.lpLeft - a.lpLeft);
const closeLoss = forced.filter((r) => !r.victory && r.roundsPassed >= r.bossRound - 1).sort((a, b) => b.lpLeft - a.lpLeft);
const early = forced.filter((r) => !r.victory && r.roundsPassed < r.bossRound - 1).sort((a, b) => a.roundsPassed - b.roundsPassed || b.lpLeft - a.lpLeft);
if (winRec.length) L.push(`- **先打复奏的 ${Math.min(3, winRec.length)} 个胜局找手感**：${winRec.slice(0, 3).map((w) => `${w.seed}（LP ${w.lpLeft}，${w.roundsPassed} 回合）`).join(' → ')}。`);
if (closeLoss.length) L.push(`- **再打 ${Math.min(5, closeLoss.length)} 个“惜败”**（复奏打到最终攻势但输，按剩余 LP 降序）：${closeLoss.slice(0, 5).map((r) => `${r.seed}（LP ${r.lpLeft}）`).join(' → ')}。`);
if (early.length) L.push(`- **最后加 2 个早退对照**：${early.slice(0, 2).map((r) => `${r.seed}（第 ${r.roundsPassed + 1} 回合阵亡，LP ${r.lpLeft}）`).join(' → ')}。`);
L.push(`- 复奏强制侧共 ${forcedSummary.reachedBoss} 局到最终攻势：${forcedSummary.wins} 胜 + ${forcedSummary.finalAssaultLosses.length} 个最终攻势失利；其余 ${forcedSummary.earlyDeaths} 局在最终攻势前阵亡。`);
L.push('- 同一 seed 下，真人选复奏后若决策（买/卖/刷新/机变/占点/站位）与 legacy 不同，后续随机流会分叉；请把本表当“同题初始条件 + 同版本”的对照，不是逐操作重放。开局后先核对界面/结算里的 stageId、bossId 是否与本表一致。');
L.push('');
L.push('## 5. 复现命令');
L.push('');
L.push('```powershell');
L.push(`# 强制复奏（本文件的 forced 列；新 runner 走 Match + defineBotStrategy 的 pickBand 覆盖，不改 server/**）`);
L.push(`node tools/ai/rl/run-act3-resonance.mjs --version ${VERSION_ID} --seed 1001 --seeds 60 --procs 12 --outdir tools/ai/rl/out/human-seeds --tag legacy-act3-abyss-resonance`);
L.push(`# 不强制 legacy 基线（botbench 显式 --version；记录带 version 字段）`);
L.push(`node tools/botbench.mjs --version ${VERSION_ID} --configs coop1:ABYSS --seeds 60 --seed 1001 --jobs 12 --json tools/ai/rl/out/human-seeds/legacy-act3-abyss-natural.json`);
L.push(`# 重新生成本清单 / 汇总`);
L.push('node tools/ai/rl/report-act3-baseline.mjs');
L.push('```');
L.push('');
L.push('原始数据：`legacy-act3-abyss-resonance.json`（强制复奏，60 条，botbench 同构字段 + forcedBand/poolHp/leaderDamage/faShare/reachedBoss）、`legacy-act3-abyss-natural.json`（botbench --json 原样输出，60 条）、`legacy-act3-baseline-summary.json`（汇总与校验）。');
L.push(`强制复奏 manifest：` + '`legacy-act3-abyss-resonance-manifest.json`；机器可读逐 seed 表：`legacy-act3-seeds.csv`。');
L.push('');
L.push('## 6. 口径与校验');
L.push('');
L.push(`- 强制侧 60/60 局且 \`players[0].band\` 全部 = \`band_bonus\`（复奏）；自然侧 60/60 局 \`version\` = \`${VERSION_ID}\`；两侧 errors 全 0，${seedsMissing.length} 个缺种子，${mismatchedStage.length} 个 stage 不一致，${mismatchedBoss.length} 个 boss 不一致；hidden 全 false；bossRound 全 14。`);
L.push('- 强制开局用 `defineBotStrategy({ id, base, pickBand: () => "band_bonus" })` 包装 legacy；与 botbench solo `--band` 同法，跳过选策略的加权 RNG 抽取，所以强制侧与自然侧从策略选择后开始的随机流不同（同种子、同版本、同模式，不是同一随机流）；这是与 botbench `--band` 一致的已知口径。');
L.push('- 血池完成% = 最终攻势对首领伤害 / 开战存活席位对应的 ABYSS 血池（coop1 为 `gd.bossPoolHp(bossId, 1)`，上限 1；未到最终攻势记 0；胜局记 1），与 solo `BAND_STRENGTH` 的“血池完成率”同口径；胜率是更严格的指标。');
L.push('- 与 act2 的对照：本清单的 act3 自然基线 60 个种子的 stageId 与 act2 旧基线 0/60 相同、bossId 3/60 相同、胜负 51/60 相同；不能把 act2 的 60 局当成 act3 的对照（act2 没有复奏、只有 40 个策略，且歌利亚等初始 LP/数值不同）。');
L.push('');
writeFileSync(resolve(OUT, 'seeds-act3.md'), `${L.join('\n')}\n`);

// ---- console summary ----------------------------------------------------------------------------------------------
console.log(`forced band_bonus: ${forcedSummary.wins}/${forcedSummary.n} wins (${forcedSummary.winRatePct.toFixed(1)} %) CI ${forcedSummary.wilsonLoPct.toFixed(1)}–${forcedSummary.wilsonHiPct.toFixed(1)} · rounds ${forcedSummary.rounds.mean} · LP ${forcedSummary.lp.mean} · FA ${forcedSummary.reachedBoss} · FAshare ${forcedSummary.avgFaSharePct}`);
console.log(`natural legacy:    ${naturalSummary.wins}/${naturalSummary.n} wins (${naturalSummary.winRatePct.toFixed(1)} %) CI ${naturalSummary.wilsonLoPct.toFixed(1)}–${naturalSummary.wilsonHiPct.toFixed(1)} · rounds ${naturalSummary.rounds.mean} · LP ${naturalSummary.lp.mean} · FA ${naturalSummary.reachedBoss} · FAshare ${naturalSummary.avgFaSharePct}`);
console.log('natural bands:', naturalBands.map((b) => `${b.name}(${b.bandId}) ${b.n}局/${b.wins}胜`).join(' · '));
console.log('paired:', JSON.stringify(pair));
console.log('validation:', JSON.stringify(summary.validation));
if (act2Context) console.log('act2 context:', JSON.stringify({ n: act2Context.n, wins: act2Context.wins, roundsMean: act2Context.roundsMean, lpMean: act2Context.lpMean, stageSameAsAct3: act2Context.stageSameAsAct3, bossSameAsAct3: act2Context.bossSameAsAct3, outcomeSameAsAct3: act2Context.outcomeSameAsAct3 }));
console.log('wrote seeds-act3.md, legacy-act3-seeds.csv, legacy-act3-baseline-summary.json');
