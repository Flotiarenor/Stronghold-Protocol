// tools/ai/rl/export-round-finals.mjs — 从 browser-recorder 的 attempt JSONL 导出「每回合恰好一条」的准备前有效记录。
//
// 用法：
//   node tools/ai/rl/export-round-finals.mjs <attempt.jsonl> [--out <finals.jsonl|目录>] [--seed <n>]
//
// 输入：browser-recorder-match.mjs 写的 attempt JSONL（schema sp-browser/1），只读，不改输入。
// 输出：JSONL，每行
//   { seed, attempt, round, readyStep, finalBoard, hand, temp, funds, shopLevel, bonds, roundStartRef }
//   - 新录制优先用 kind:"roundFinal" 行（g.ready(ready=true) 被接受时写下的派生记录）；
//   - 旧录制（没有 roundFinal 行，例如改动前录的 seed-1080 attempt-001）回退为按保留路径上的
//     g.ready(ready=true) intent 派生（同一回合取最后一条）；
//   - 两种来源都和 readyStep 指向的那条保留 g.ready intent 的 state 逐字段核对
//     （board/hand/temp/funds/shop.level/bonds），不一致直接抛错、不写输出；
//   - 回合回退丢弃的行（discarded）与被后一次 Ready 取代的 roundFinal（superseded）都不导出；
//   - 中间的 g.move / g.buy / g.sell / g.equip … 一概不进输出。每回合只有一行。
//
// 默认输出：<attempt 所在目录的上一级>/finals.jsonl，即
//   tools/ai/rl/out/browser-recorder/seed-1080/finals.jsonl（输入 .../seed-1080/attempts/attempt-001.jsonl）。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

/** 把 state.bonds 压成摘要：只保留 bondId/count/active/tier/layers（含层数）。 */
export function summarizeBonds(bonds) {
  if (!Array.isArray(bonds)) return [];
  return bonds.map((b) => ({ bondId: b.bondId, count: b.count, active: !!b.active, tier: b.tier, layers: b.layers }));
}

function projectBond(b) {
  return { bondId: b.bondId, count: b.count, active: !!b.active, tier: b.tier, layers: b.layers };
}

/** 解析 attempt JSONL 文本。空行跳过；坏行抛错（带行号）。 */
export function parseAttempt(text) {
  const rows = [];
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (!row || typeof row !== 'object' || Array.isArray(row)) throw new Error('not a JSON object');
      rows.push(row);
    } catch (e) {
      throw new Error(`attempt JSONL line ${i + 1}: ${String((e && e.message) || e)}`);
    }
  }
  return rows;
}

/** 当前保留路径上 round 回合的第一个 checkpoint（与 browser-recorder-match.mjs 的 canonicalCheckpoint 同口径）。 */
function firstCheckpoint(rows, round) {
  for (const r of rows) {
    if (r.kind === 'checkpoint' && !r.discarded && r.round === round && r.digest && r.state) return r;
  }
  return null;
}

/**
 * 从 attempt 行导出每回合一条的有效记录。
 * @param {any[]} rows  attempt JSONL 解析后的行
 * @param {{ seed?: number|null }} [opts]  seed 覆盖（缺省：roundFinal 行的 seed → 调用方需另行提供 manifest seed）
 * @returns {{ seed: number, attempt: number, rows: any[] }}
 */
export function buildRoundFinals(rows, opts = {}) {
  assert.ok(Array.isArray(rows) && rows.length > 0, 'attempt has no rows');
  const attempts = [...new Set(rows.map((r) => r.attempt).filter((v) => v != null))];
  assert.equal(attempts.length, 1, `attempt rows must belong to one attempt (found: ${attempts.join(', ')})`);
  const attempt = attempts[0];
  let seed = opts.seed != null ? Number(opts.seed) : null;
  if (seed == null) {
    for (const r of rows) {
      if (r.kind === 'roundFinal' && r.seed != null) { seed = Number(r.seed); break; }
    }
  }
  assert.ok(seed != null && Number.isFinite(seed), 'cannot determine seed: pass --seed <n> or keep the sibling *.manifest.json');

  // 1) 新录制：保留且未被取代的 roundFinal；同一回合多于一条（且都未标 superseded）视为录制器 bug，直接报错。
  const finals = new Map();
  for (const r of rows) {
    if (r.kind !== 'roundFinal' || r.discarded || r.superseded) continue;
    if (finals.has(r.round)) {
      throw new Error(`round ${r.round}: more than one retained roundFinal row (readyStep ${finals.get(r.round).readyStep} and ${r.readyStep})`);
    }
    finals.set(r.round, r);
  }

  // 2) 旧录制回退：保留路径上的 g.ready(ready=true) intent，同一回合取最后一条。
  const readyIntents = new Map();
  for (const r of rows) {
    if (r.kind !== 'intent' || !r.accepted || r.discarded) continue;
    if (r.t !== 'g.ready') continue;
    const want = r.args && typeof r.args === 'object' ? r.args.ready : (r.msg ? r.msg.ready : undefined);
    if (!want) continue;
    if (!r.state || typeof r.state !== 'object') continue;
    readyIntents.set(r.round, r);
  }

  const rounds = [...new Set([...finals.keys(), ...readyIntents.keys()])].sort((a, b) => a - b);
  const out = [];
  for (const round of rounds) {
    const fin = finals.get(round);
    let intent = null;
    let finalBoard, hand, temp, funds, shopLevel, bonds, roundStartRef;
    if (fin) {
      intent = rows.find((r) => r.kind === 'intent' && r.accepted && !r.discarded && r.step === fin.readyStep) || null;
      if (!intent) throw new Error(`round ${round}: roundFinal.readyStep ${fin.readyStep} does not point to a retained accepted intent`);
      if (intent.t !== 'g.ready') throw new Error(`round ${round}: roundFinal.readyStep ${fin.readyStep} points to ${intent.t}, not g.ready`);
      if (intent.round !== round) throw new Error(`round ${round}: roundFinal.readyStep ${fin.readyStep} is a round ${intent.round} intent`);
      assert.equal(intent.step, fin.readyStep, `round ${round}: readyStep mismatch`);
      finalBoard = fin.finalBoard;
      hand = fin.hand;
      temp = fin.temp;
      funds = fin.funds;
      shopLevel = fin.shopLevel;
      bonds = Array.isArray(fin.bonds) ? fin.bonds.map(projectBond) : summarizeBonds(intent.state.bonds);
      roundStartRef = fin.roundStartRef ?? null;
    } else {
      intent = readyIntents.get(round);
      finalBoard = intent.state.board ?? [];
      hand = intent.state.hand ?? [];
      temp = intent.state.temp ?? [];
      funds = intent.state.funds ?? null;
      shopLevel = intent.state.shop && typeof intent.state.shop === 'object' ? (intent.state.shop.level ?? null) : null;
      bonds = summarizeBonds(intent.state.bonds);
      const cp = firstCheckpoint(rows, round);
      roundStartRef = cp ? { kind: 'checkpoint', round: cp.round, phase: cp.phase, branch: cp.branch, digest: cp.digest } : null;
    }
    const st = intent.state;
    const where = `round ${round} (readyStep ${intent.step})`;
    assert.deepStrictEqual(finalBoard, st.board, `${where}: finalBoard !== g.ready intent state.board`);
    assert.deepStrictEqual(hand, st.hand, `${where}: hand !== g.ready intent state.hand`);
    assert.deepStrictEqual(temp, st.temp, `${where}: temp !== g.ready intent state.temp`);
    assert.deepStrictEqual(funds, st.funds, `${where}: funds !== g.ready intent state.funds`);
    assert.deepStrictEqual(shopLevel, st.shop && typeof st.shop === 'object' ? (st.shop.level ?? null) : null, `${where}: shopLevel !== g.ready intent state.shop.level`);
    assert.deepStrictEqual(bonds, summarizeBonds(st.bonds), `${where}: bonds summary !== g.ready intent state.bonds`);
    for (const item of finalBoard) {
      // 最终 board 必须带位置/朝向/装备（与 privateView 一致）。
      assert.ok(item && typeof item === 'object', `${where}: finalBoard item is not an object`);
      assert.ok(Number.isInteger(item.row) && Number.isInteger(item.col), `${where}: finalBoard item uid=${item.uid} lacks row/col`);
      assert.ok(typeof item.dir === 'string' && item.dir.length > 0, `${where}: finalBoard item uid=${item.uid} lacks dir`);
      assert.ok(Array.isArray(item.items), `${where}: finalBoard item uid=${item.uid} lacks items[]`);
    }
    if (roundStartRef && roundStartRef.digest) {
      const cp = rows.find((r) => r.kind === 'checkpoint' && !r.discarded && r.round === round && r.phase === roundStartRef.phase && r.digest === roundStartRef.digest);
      assert.ok(cp, `${where}: roundStartRef ${roundStartRef.phase}@${roundStartRef.digest} does not match a retained checkpoint`);
    }
    out.push({
      seed, attempt, round, readyStep: intent.step,
      finalBoard, hand, temp, funds, shopLevel,
      bonds,
      roundStartRef,
    });
  }
  return { seed, attempt, rows: out };
}

const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch { /* ignore */ } };

/** 读 attempt 文件：录制器可能正在 append / 回退重写，读到坏行或文件在读取期间变化就短暂重试。 */
export function readAttemptFile(file, tries = 8) {
  let lastErr = null;
  for (let i = 0; i < tries; i++) {
    try {
      const before = fs.statSync(file);
      const text = fs.readFileSync(file, 'utf8');
      const after = fs.statSync(file);
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) {
        lastErr = new Error('attempt file changed while being read');
        sleepSync(25);
        continue;
      }
      return parseAttempt(text);
    } catch (e) {
      lastErr = e;
      sleepSync(25);
    }
  }
  throw lastErr;
}

function manifestSeed(input) {
  const abs = path.resolve(input);
  const mf = abs.replace(/\.jsonl$/i, '.manifest.json');
  if (mf === abs) return null;
  try {
    const j = JSON.parse(fs.readFileSync(mf, 'utf8'));
    return j && j.seed != null ? j.seed : null;
  } catch { return null; }
}

function defaultOut(input) {
  const abs = path.resolve(input);
  const dir = path.dirname(abs);
  if (path.basename(dir) === 'attempts') return path.join(path.dirname(dir), 'finals.jsonl');
  return path.join(dir, 'finals.jsonl');
}

function resolveOut(input, out) {
  if (!out) return defaultOut(input);
  const abs = path.resolve(out);
  let isDir = false;
  try { isDir = fs.statSync(abs).isDirectory(); } catch { /* not existing yet */ }
  if (isDir || /[\\/]$/.test(out)) return path.join(abs, 'finals.jsonl');
  return abs;
}

function writeTextAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text);
  try { fs.renameSync(tmp, file); }
  catch { fs.writeFileSync(file, text); try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}

function parseArgs(argv) {
  const o = { input: null, out: null, seed: null, help: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') o.help = true;
    else if (a === '--out') o.out = argv[++i] ?? null;
    else if (a.startsWith('--out=')) o.out = a.slice('--out='.length);
    else if (a === '--seed') o.seed = Number(argv[++i]);
    else if (a.startsWith('--seed=')) o.seed = Number(a.slice('--seed='.length));
    else if (a.startsWith('--')) throw new Error(`unknown argument ${a}`);
    else if (o.input == null) o.input = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  return o;
}

const HELP = [
  '用法: node tools/ai/rl/export-round-finals.mjs <attempt.jsonl> [--out <finals.jsonl|目录>] [--seed <n>]',
  '',
  '从 browser-recorder 的 attempt JSONL 只读导出每回合恰好一条的准备前有效记录。',
  '每行: {seed, attempt, round, readyStep, finalBoard, hand, temp, funds, shopLevel, bonds, roundStartRef}',
  '优先用 kind:"roundFinal"（新录制）；没有时从保留路径的 g.ready(ready=true) intent 派生（旧录制）。',
  '每条都与 readyStep 指向的 g.ready intent 的 state.board/hand/temp/funds/shop.level/bonds 逐字段核对。',
  '默认输出: <attempt 目录的上一级>/finals.jsonl（…/seed-1080/finals.jsonl）；--out - 写到 stdout 不落盘。',
].join('\n');

function main(argv) {
  let a;
  try { a = parseArgs(argv); }
  catch (e) { console.error(e.message); process.exitCode = 2; return; }
  if (a.help) { console.log(HELP); return; }
  if (!a.input) { console.error(HELP); process.exitCode = 2; return; }
  if (a.seed != null && !Number.isFinite(a.seed)) { console.error('--seed 必须是数字'); process.exitCode = 2; return; }
  const input = path.resolve(a.input);
  const rows = readAttemptFile(input);
  const seed = a.seed != null ? a.seed : (manifestSeed(input) ?? undefined);
  const built = buildRoundFinals(rows, { seed });
  const text = built.rows.map((r) => JSON.stringify(r)).join('\n') + (built.rows.length ? '\n' : '');
  if (a.out === '-') {
    process.stdout.write(text);
    return;
  }
  const outFile = resolveOut(input, a.out);
  writeTextAtomic(outFile, text);
  console.log(`export: ${input}`);
  for (const r of built.rows) {
    const active = r.bonds.filter((b) => b.active).map((b) => `${b.bondId}${b.tier ? `T${b.tier}` : ''}`).join(',') || '-';
    console.log(`  R${r.round} readyStep=${r.readyStep} board=${r.finalBoard.length} hand=${r.hand.filter(Boolean).length}/${r.hand.length} temp=${r.temp.filter(Boolean).length}/${r.temp.length} funds=${r.funds} shopLevel=${r.shopLevel} bonds=${r.bonds.length} active=${active} roundStart=${r.roundStartRef ? `${r.roundStartRef.phase}@${String(r.roundStartRef.digest).slice(0, 10)}` : '-'}`);
  }
  console.log(`OK: ${built.rows.length} round(s) -> ${outFile} (seed ${built.seed}, attempt ${built.attempt}); finalBoard/hand/temp/funds/shopLevel/bonds all verified against the referenced g.ready intent state`);
}

const isEntry = (() => {
  try { return process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url); } catch { return false; }
})();
if (isEntry) {
  try { main(process.argv.slice(2)); }
  catch (e) { console.error('[export-round-finals] FAILED:', String((e && e.stack) || e)); process.exitCode = 1; }
}
