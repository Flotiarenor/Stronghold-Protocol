#!/usr/bin/env node
// tools/ai/rl/human-recorder.selftest.mjs — 用一条确定性的脚本策略跑完一局 coop1:ABYSS，然后验证「回退 = 重放」：
//   1. 录一局（HumanRecorder），写出 JSONL + manifest；
//   2. structuredClone(Match / PlayerState) 是否可行；
//   3. 对每个前缀长度 K：新建 Match + 重放前 K 个意图，比较 digest（视图 + RNG + 共享池 …）与候选集合；
//   4. 重放到整局结束：比较最终结果（m.result）与最终 digest；
//   5. 实际调用一次 rollback()（带被放弃分支的 discarded 行）并检查 JSONL。
// 注意：脚本策略很弱（只会买/升级/上人/装备/用牌/刷新），不是强玩家；写出的 JSONL 是冒烟夹具，不是训练数据。
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import {
  HumanRecorder, RecorderMatch, replayPrefix, stableStringify, prepareVersion, preparedVersion, LOBBY_DEFAULT_VERSION,
} from './human-recorder.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function parseArgv(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    opt[key] = next && !next.startsWith('--') ? argv[++i] : true;
  }
  return opt;
}

/**
 * 脚本策略：只从当前合法候选里挑，绝不猜规则。返回候选下标；-1 = 放弃。
 * blocked 是本状态下被引擎拒绝过的候选下标（例如 art/consume-on-equip 的效果层拒绝）。
 */
function policyIndex(rec, blocked) {
  const live = rec.live;
  const { ps } = live;
  const d = live.decision;
  const cands = rec._stage().full;
  const idx = (pred) => cands.findIndex((c, i) => !blocked.has(i) && pred(c));
  if (d.kind === 'band') {
    // 只用候选本身做选择（不能调 m.bot.pickBand：那会消耗引擎的 rngBots，录下来的意图重放时不会消耗，digest 就对不上）。
    const want = process.env.SP_HUMAN_TEST_BAND || 'band_bonus'; // 目标配置：「复奏」；selftest 夹具固定用它
    const i = cands.findIndex((c) => c.args.id === want);
    return i >= 0 ? i : 0;
  }
  if (d.kind === 'card') return 0;
  if (d.kind !== 'prep') return -1;
  let i = idx((c) => c.type === 'choice' && c.args.choiceId !== undefined);
  if (i >= 0) return i;
  i = idx((c) => c.type === 'reward');
  if (i >= 0) return i;
  i = idx((c) => c.type === 'levelUp');
  if (i >= 0 && ps.funds >= ps.shop.upgradePrice + 8) return i;
  i = idx((c) => c.type === 'buy');
  if (i >= 0) return i;
  i = idx((c) => c.type === 'equip');
  if (i >= 0) return i;
  i = idx((c) => c.type === 'art');
  if (i >= 0) return i;
  const unplaced = new Set();
  for (const p of ps.hand) if (p && p.kind === 'chess') unplaced.add(p.uid);
  for (const p of ps.temp) if (p && p.kind === 'chess') unplaced.add(p.uid);
  i = idx((c) => c.type === 'move' && c.args.to && c.args.to.area === 'board'
    && unplaced.has(c.args.uid) && !ps.board.has(`${c.args.to.row},${c.args.to.col}`));
  if (i >= 0) return i;
  i = idx((c) => c.type === 'refresh');
  if (i >= 0 && state.refreshesInPrep < 2 && ps.funds >= live.m.gd.refreshPrice + 8) return i;
  i = idx((c) => c.type === 'ready');
  if (i >= 0) return i;
  return cands.findIndex((c, j) => !blocked.has(j));
}

const state = { refreshesInPrep: 0, lastRound: -1 };

function recordWithPolicy(rec, { label = '' } = {}) {
  let steps = 0;
  let blocked = new Set();
  let rejected = 0;
  const rejectsByType = {};
  const kinds = {};
  while (!rec.done && !rec.live.stalled && steps < 5000) {
    const d = rec.decision;
    if (!d) break;
    kinds[d.kind] = (kinds[d.kind] || 0) + 1;
    if (d.kind === 'prep' && rec.live.m.round !== state.lastRound) {
      state.lastRound = rec.live.m.round;
      state.refreshesInPrep = 0;
      blocked = new Set();
      if (label) process.stdout.write(`  ${label}R${String(d.round).padStart(2)} funds=${rec.live.ps.funds} lv=${rec.live.ps.shop.level} lp=${rec.live.ps.lp} board=${rec.live.ps.board.size}/${rec.live.ps.deployCap}\n`);
    }
    const staged = rec._stage();
    if (!staged.full.length) break;
    const i = policyIndex(rec, blocked);
    if (i < 0 || i >= staged.full.length) break;
    const r = rec.choose(i);
    if (!r.ok) {
      rejected++;
      rejectsByType[staged.full[i].type] = (rejectsByType[staged.full[i].type] || 0) + 1;
      blocked.add(i);
      continue;
    }
    blocked = new Set();
    if (staged.full[i].type === 'refresh') state.refreshesInPrep++;
    steps++;
  }
  return { steps, rejected, rejectsByType, kinds };
}

function bytes(p) { return fs.existsSync(p) ? fs.statSync(p).size : 0; }
const fmt = (n, d = 1) => Number(n).toFixed(d);
const mb = (n) => `${(n / 1024 / 1024).toFixed(2)} MB`;

function check(cond, msg, results) {
  results.push({ ok: !!cond, msg });
  console.log(`  ${cond ? 'PASS' : 'FAIL'}  ${msg}`);
  return !!cond;
}

async function main() {
  const opt = parseArgv(process.argv.slice(2));
  const version = String(opt.version || LOBBY_DEFAULT_VERSION);
  await prepareVersion(version);
  const seed = Number(opt.seed ?? 1080) >>> 0 || 1;
  const mode = String(opt.mode || 'coop1:ABYSS');
  const rehearsal = opt.rehearsal != null ? Math.max(0, Math.floor(Number(opt.rehearsal) || 0)) : 0;
  const outDir = path.resolve(String(opt['out-dir'] || path.join(HERE, 'out', 'human-recorder-selftest')));
  fs.mkdirSync(outDir, { recursive: true });
  const safe = (s) => String(s).replace(/[^a-z0-9_-]/gi, '-');
  const base = path.join(outDir, `${safe(version)}-${safe(mode)}-s${seed}`);
  const out = `${base}.jsonl`;
  const results = [];
  let failed = 0;
  const tAll = performance.now();
  console.log(`human-recorder selftest: version=${version} (prepared ${preparedVersion()}) seed=${seed} mode=${mode} rehearsal=${rehearsal}\n  out=${out}\n`);

  // ---- 1. structuredClone 可行性 -------------------------------------------------------------------------------------
  console.log('[1] structuredClone on a live match at a decision point');
  {
    const probe = new RecorderMatch({ seed, mode, seat: 0, rehearsal });
    probe.start();
    console.log(`  version=${probe.version} modeId=${probe.modeId} bands=${probe.m.gd.bandIds().length} hasBand_bonus=${probe.m.gd.bandIds().includes('band_bonus')} bandName=${probe.m.gd.band('band_bonus')?.name} totalHp=${probe.m.gd.band('band_bonus')?.totalHp} hasMode=${!!probe.data.config?.modes?.mode_multi_abyss}`);
    for (const [name, obj] of [['Match', probe.m], ['PlayerState', probe.ps], ['PlayerState.privateView()', probe.ps.privateView()]]) {
      try {
        structuredClone(obj);
        console.log(`  structuredClone(${name}): OK`);
      } catch (error) {
        console.log(`  structuredClone(${name}): ${error.name} — ${String(error.message).slice(0, 120)}`);
      }
    }
    probe.dispose();
  }

  // ---- 2. 录一局 --------------------------------------------------------------------------------------------------
  console.log('\n[2] record (scripted policy, NOT a human demonstration)');
  let rec = new HumanRecorder({ seed, mode, seat: 0, rehearsal, out, force: true, version });
  const tRecord0 = performance.now();
  rec.start();
  const summaryOf = (r) => (r.live.summary ? stableStringify(r.live.summary) : null);
  const play = recordWithPolicy(rec, { label: '' });
  const recordMs = performance.now() - tRecord0;
  console.log(`  steps=${play.steps} rejected=${play.rejected} ${JSON.stringify(play.rejectsByType)} kinds=${JSON.stringify(play.kinds)}`);
  console.log(`  ended=${rec.live.done} stalled=${rec.live.stalled} round=${rec.live.m.round} phase=${rec.live.m.phase} ` +
    `victory=${rec.live.summary?.victory} reason=${rec.live.summary?.reason} roundsPassed=${rec.live.summary?.roundsPassed} errors=${rec.live.m.errorCount}`);
  console.log(`  wall=${fmt(recordMs, 0)} ms  rows=${rec.rows.length} retained=${rec.path.length} discarded=${rec.rows.length - rec.path.length}`);
  const recordedFinalDigest = rec.live.snapshotState().digest;
  const recordedSummary = summaryOf(rec);
  const retained = rec.rows.filter((r) => !r.discarded).sort((a, b) => a.step - b.step);
  const intents = retained.map((r) => r.intent);
  const N = intents.length;
  console.log(`  jsonl=${mb(bytes(rec.out))} journal=${mb(bytes(rec.journalPath))} manifest=${mb(bytes(rec.manifestPath))}`);
  {
    const sizes = retained.map((r) => Buffer.byteLength(JSON.stringify(r)));
    const stateSizes = retained.map((r) => Buffer.byteLength(JSON.stringify(r.state)));
    const candSizes = retained.map((r) => Buffer.byteLength(JSON.stringify(r.candidates)));
    const avg = (xs) => xs.reduce((a, b) => a + b, 0) / Math.max(1, xs.length);
    console.log(`  avg row=${fmt(avg(sizes) / 1024)} KB (state ${fmt(avg(stateSizes) / 1024)} KB + candidates ${fmt(avg(candSizes) / 1024)} KB)  ` +
      `max row=${fmt(Math.max(...sizes) / 1024)} KB  max candidates=${Math.max(...retained.map((r) => r.candidates.length))}`);
  }
  failed += check(N > 10 && rec.live.done, `recorded a completed match with ${N} retained steps`, results) ? 0 : 1;

  // ---- 2b. JSONL 回读不变式 ----------------------------------------------------------------------------------------
  console.log('\n[3] JSONL round-trip invariants');
  {
    const lines = fs.readFileSync(rec.out, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const kept = lines.filter((r) => !r.discarded);
    let ok = lines.length === rec.rows.length && kept.length === N;
    for (const r of lines) {
      if (r.schema !== 'sp-human/1' || !r.state || !Array.isArray(r.candidates) || !r.intent) { ok = false; break; }
      if (r.version !== version) { ok = false; break; }
      if (r.chosen < 0 || r.chosen >= r.candidates.length) { ok = false; break; }
      if (stableStringify(r.candidates[r.chosen]) !== stableStringify(r.intent)) { ok = false; break; }
      if (r.seed !== (Number(seed) >>> 0 || 1)) { ok = false; break; }
    }
    for (let i = 0; i < kept.length; i++) if (kept[i].step !== i || kept[i].discarded !== false) ok = false;
    const bandRow = kept.find((r) => r.kind === 'band');
    const bandOk = !!bandRow && bandRow.intent.type === 'band' && bandRow.intent.args.id === (process.env.SP_HUMAN_TEST_BAND || 'band_bonus');
    check(ok, `every row: version=${version}, candidates[chosen] === intent; retained steps are 0..${N - 1} and discarded=false`, results);
    check(bandOk, `recorded band pick is 「复奏」 band_bonus (got ${bandRow?.intent?.args?.id})`, results);
    failed += ok ? 0 : 1;
    failed += bandOk ? 0 : 1;
  }

  // ---- 3. 每个前缀 K 的重放一致性 + 耗时 -------------------------------------------------------------------------------
  console.log('\n[4] replay every prefix K = 0..N (new Match + same intents): compare digest & candidate set');
  const all = N <= (Number(opt['max-prefix-checks']) || 200) || opt['all-steps'] === true;
  const ks = all ? Array.from({ length: N + 1 }, (_, k) => k) : [...new Set([0, 1, 2, 4, 8, 16, 32, 64, Math.floor(N / 4), Math.floor(N / 2), Math.floor(3 * N / 4), N])].filter((k) => k >= 0 && k <= N).sort((a, b) => a - b);
  const timings = [];
  let mismatches = 0;
  let candidateMismatches = 0;
  let summaryMismatch = false;
  let finalDigestMismatch = false;
  for (const k of ks) {
    const r = replayPrefix({ seed, mode, seat: 0, rehearsal, version }, intents.slice(0, k));
    const snap = r.live.snapshotState();
    let digestOk;
    if (k < N) {
      digestOk = snap.digest === retained[k].digest;
      const c = r.live.candidates().map((x) => ({ type: x.type, args: x.args }));
      if (stableStringify(c) !== stableStringify(retained[k].candidates)) candidateMismatches++;
    } else {
      digestOk = snap.digest === recordedFinalDigest;
      if (stableStringify(r.live.summary ?? null) !== recordedSummary) summaryMismatch = true;
      if (snap.digest !== recordedFinalDigest) finalDigestMismatch = true;
    }
    if (!digestOk) mismatches++;
    timings.push({ k, constructMs: r.timings.constructMs, startMs: r.timings.startMs, replayMs: r.timings.replayMs, totalMs: r.timings.totalMs });
    r.live.dispose();
    if (k === N || k % Math.max(1, Math.floor(N / 10)) === 0) {
      console.log(`  K=${String(k).padStart(3)}  construct=${fmt(r.timings.constructMs, 0)}  start=${fmt(r.timings.startMs, 0)}  ` +
        `replay=${fmt(r.timings.replayMs, 0)}  total=${fmt(r.timings.totalMs, 0)} ms  digest=${digestOk ? 'OK' : 'MISMATCH'}${k < N ? `  candidates=${candidateMismatches ? 'MISMATCH' : 'OK'}` : ''}`);
    }
  }
  failed += check(mismatches === 0, `${ks.length} prefixes: state+RNG digest identical (${mismatches} mismatches)`, results) ? 0 : 1;
  failed += check(candidateMismatches === 0, `${ks.filter((k) => k < N).length} prefixes: serialized candidate list identical (${candidateMismatches} mismatches)`, results) ? 0 : 1;
  failed += check(!summaryMismatch && !finalDigestMismatch, `full replay: final digest identical and m.result byte-identical (summaryMismatch=${summaryMismatch}, finalDigestMismatch=${finalDigestMismatch})`, results) ? 0 : 1;
  {
    const t0 = timings[0];
    const tn = timings[timings.length - 1];
    const xs = timings.map((t) => t.k);
    const ys = timings.map((t) => t.replayMs);
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0, den = 0;
    for (let i = 0; i < xs.length; i++) { num += (xs[i] - mx) * (ys[i] - my); den += (xs[i] - mx) ** 2; }
    const slope = den ? num / den : 0;
    console.log(`  timing: K=0 total=${fmt(t0.totalMs, 1)} ms; K=N=${N} total=${fmt(tn.totalMs, 1)} ms (construct ${fmt(tn.constructMs, 1)} + start ${fmt(tn.startMs, 1)} + replay ${fmt(tn.replayMs, 1)})`);
    console.log(`  timing: least-squares slope ${fmt(slope, 3)} ms/step over K=${ks[0]}..${ks[ks.length - 1]} (replay phase only; battles between rounds are re-simulated when a prefix crosses them)`);
  }

  // ---- 4. 真实调用 rollback()：被放弃分支进 JSONL，discarded:true -----------------------------------------------------
  console.log('\n[5] HumanRecorder.rollback(): rebuild + verify + discarded rows');
  {
    const out2 = `${base}.rollback-check.jsonl`;
    const rec2 = new HumanRecorder({ seed, mode, seat: 0, rehearsal, out: out2, force: true, version });
    rec2.start();
    const target = Math.max(1, Math.min(N - 2, Number(opt['rollback-at']) || Math.floor(N / 2)));
    // 重放前 target 步（用同一策略，经 rec2.choose 走完整录制路径）
    let blocked2 = new Set();
    state.lastRound = -1; state.refreshesInPrep = 0;
    for (let s = 0; s < target; ) {
      const staged = rec2._stage();
      const i = policyIndex(rec2, blocked2);
      const r = rec2.choose(i);
      if (!r.ok) { blocked2.add(i); continue; }
      blocked2 = new Set(); s++;
    }
    const before = { steps: rec2.path.length, rows: rec2.rows.length, chosen: rec2.path[target - 1].chosen };
    const backTo = target - 1;
    const st = rec2.rollback(backTo);
    console.log(`  replayed ${target} steps then rollback(${backTo}): prefix=${st.prefixIntents} replay=${fmt(st.replayMs, 1)} ms total=${fmt(st.totalMs, 1)} ms ` +
      `discarded=${st.discarded.length} digestOk=${st.digestOk} candidatesOk=${st.candidatesOk}`);
    failed += check(st.digestOk === true && st.discarded.length === 1, 'rollback verified digest and marked 1 abandoned row', results) ? 0 : 1;
    // 选中除原选择外的另一个合法候选（跳过被拒绝的），再从那里继续几步
    const staged = rec2._stage();
    let alt = -1;
    for (let j = 1; j <= staged.full.length; j++) {
      const cand = (before.chosen + j) % staged.full.length;
      if (cand === before.chosen) continue; // 只有 1 个候选时没有「另一个」可选
      const r = rec2.choose(cand);
      if (r.ok) { alt = cand; break; }
    }
    failed += check(alt >= 0, `picked a different legal candidate (${alt} vs original ${before.chosen}) after rollback`, results) ? 0 : 1;
    // 用策略继续直到下一个 ready/回合变化（最多 8 步）
    blocked2 = new Set();
    for (let s = 0; s < 8 && !rec2.done && !rec2.live.stalled; s++) {
      const r = rec2.choose(policyIndex(rec2, blocked2));
      if (!r.ok) { blocked2.add(0); break; }
      if (r.row.kind !== 'prep') break;
    }
    rec2.dispose();
    rec2.materialize();
    const rows = fs.readFileSync(out2, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const discarded = rows.filter((r) => r.discarded);
    const kept = rows.filter((r) => !r.discarded).sort((a, b) => a.step - b.step);
    const manifest = JSON.parse(fs.readFileSync(`${base}.rollback-check.manifest.json`, 'utf8'));
    let contiguous = true;
    for (let i = 0; i < kept.length; i++) if (kept[i].step !== i) contiguous = false;
    const ok = discarded.length === 1 && discarded[0].discardedByRollbackTo === backTo && discarded[0].intent !== undefined
      && kept.length >= backTo + 1 && contiguous && manifest.rows.discarded === 1 && manifest.rows.retained === kept.length;
    console.log(`  jsonl rows=${rows.length} kept=${kept.length} discarded=${discarded.length} (step=${discarded[0]?.step}, rollbackTo=${discarded[0]?.discardedByRollbackTo}) contiguous=${contiguous}`);
    failed += check(ok, 'JSONL keeps the abandoned row with discarded:true; retained steps contiguous; manifest counts agree', results) ? 0 : 1;
    rec2.dispose();
  }

  // ---- 4b. gotoRow：跳到已放弃分支上的一行，它的祖先（同样被丢弃过）应恢复为 retained -------------------------------
  console.log('\n[5b] HumanRecorder.gotoRow(): jump to a row of an abandoned branch, revive its discarded ancestors');
  {
    const out3 = `${base}.goto-check.jsonl`;
    const rec3 = new HumanRecorder({ seed, mode, seat: 0, rehearsal, out: out3, force: true, version });
    rec3.start();
    const K1 = Math.min(10, N);
    let replayOk = true;
    for (let s = 0; s < K1; s++) {
      const staged = rec3._stage();
      const idx = staged.candidates.findIndex((c) => stableStringify(c) === stableStringify(intents[s]));
      const r = rec3.choose(idx);
      if (!r.ok) { replayOk = false; break; }
    }
    failed += check(replayOk, `replayed first ${K1} recorded intents into a fresh recorder`, results) ? 0 : 1;
    const cutIndex = Math.min(7, K1 - 1);
    const cutRow = rec3.rows[cutIndex];
    const deepRow = rec3.rows[K1 - 1];
    const st1 = rec3.gotoRow(cutRow.rowId);
    const ok1 = st1.to === cutIndex && st1.discarded.length === K1 - cutIndex && rec3.path.length === cutIndex && st1.digestOk === true;
    failed += check(ok1, `gotoRow(step ${cutIndex} row): verifies digest, path truncated to ${cutIndex}, ${st1.discarded.length} rows discarded`, results) ? 0 : 1;
    // 在 cutIndex 处选一个不同的候选，制造一条真正的替代分支
    const staged = rec3._stage();
    let alt = -1;
    for (let j = 1; j <= staged.full.length; j++) {
      const cand = (cutRow.chosen + j) % staged.full.length;
      if (cand === cutRow.chosen) continue;
      const r = rec3.choose(cand);
      if (r.ok) { alt = cand; break; }
    }
    const st2 = rec3.gotoRow(deepRow.rowId);
    const ok2 = alt >= 0 && st2.digestOk === true && st2.candidatesOk === true
      && st2.revived.length === K1 - 1 - cutIndex // 原分支上 step cutIndex..K1-2 的祖先被恢复
      && rec3.path.length === K1 - 1
      && rec3.path.every((r, i) => r.step === i && r.discarded === false);
    console.log(`  gotoRow(deep row step ${K1 - 1}): revived=${st2.revived.length} discarded=${st2.discarded.length} path=${rec3.path.length} digestOk=${st2.digestOk} candidatesOk=${st2.candidatesOk}`);
    failed += check(ok2, `gotoRow into the old branch revives its ancestors and discards the alternative branch`, results) ? 0 : 1;
    rec3.materialize();
    const rows3 = fs.readFileSync(out3, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const kept3 = rows3.filter((r) => !r.discarded).sort((a, b) => a.step - b.step);
    const manifest3 = JSON.parse(fs.readFileSync(`${base}.goto-check.manifest.json`, 'utf8'));
    const ok3 = kept3.length === rec3.path.length && kept3.every((r, i) => r.step === i)
      && manifest3.rows.retained === kept3.length && manifest3.rows.discarded === rows3.length - kept3.length;
    failed += check(ok3, `goto-check JSONL: ${kept3.length} retained + ${rows3.length - kept3.length} discarded, contiguous, manifest agrees`, results) ? 0 : 1;
    rec3.dispose();
  }

  // ---- 5. 报告 -----------------------------------------------------------------------------------------------------
  console.log('\n[6] summary');
  console.log(`  steps=${N} rounds=${rec.live.m.round} outcome=${rec.live.summary?.victory ? 'victory' : rec.live.summary?.reason}`);
  console.log(`  replay cost: construct ${fmt(timings[timings.length - 1].constructMs, 1)} ms + start ${fmt(timings[timings.length - 1].startMs, 1)} ms + replay ${fmt(timings[timings.length - 1].replayMs, 1)} ms for all ${N} steps`);
  console.log(`  total selftest wall ${fmt(performance.now() - tAll, 0)} ms; failures=${failed}`);
  const report = {
    schema: 'sp-human-selftest/1', at: new Date().toISOString(), version, seed, mode, rehearsal,
    record: { steps: N, rounds: rec.live.m.round, outcome: rec.live.summary ?? null, ms: recordMs, rows: rec.rows.length, retained: rec.path.length, discarded: rec.rows.length - rec.path.length,
      jsonlBytes: bytes(out), journalBytes: bytes(rec.journalPath), play },
    replayChecks: { ks, mismatches, candidateMismatches, summaryMismatch, finalDigestMismatch, timings },
    rollbackCheck: true,
    results, failures: failed,
  };
  fs.writeFileSync(`${base}.selftest.json`, `${JSON.stringify(report, null, 2)}\n`);
  rec.dispose();
  console.log(`  report: ${base}.selftest.json`);
  if (failed) process.exitCode = 1;
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  main().catch((error) => { console.error(error); process.exitCode = 1; });
}
