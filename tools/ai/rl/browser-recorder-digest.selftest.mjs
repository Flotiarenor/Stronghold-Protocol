// tools/ai/rl/browser-recorder-digest.selftest.mjs — 规范化 digest + 旧 checkpoint 兼容的回归测试。
//
// 1) 合成「旧算法」checkpoint（没有 digestAlgo，digest 含未归一的 stats.dmgDealt）：
//    view/extra 全等、只有 stats.dmgDealt ±1 → compareCheckpoint 通过（legacy 路径）；
//    lp / funds / uidSeq / pool / rng / board 任一变化 → 必须失败。
// 2) 合成「新算法」checkpoint（digestAlgo = DIGEST_ALGO）：digest 是规范化视图的哈希（dmgDealt 不参与）。
//    dmgDealt ±1 → digest 相同 → 通过；其它字段变化 → digest 变 → 失败；原 view 仍保留 dmgDealt。
// 3) 真实 attempt-003 的 6 条 rollback-failed：expectedState/actualState 逐字段 diff 只有 stats.dmgDealt。
// 4) 若 seed-1022 的 attempt-001/002/003 在 out 目录里：用 replayToRound 离线重放（只读文件、不起服务器、不碰正在
//    运行的 recorder）每个回合的 canonical checkpoint，断言新 compareCheckpoint 对旧 checkpoint 全部通过、
//    view 差异只有 stats.dmgDealt、且改 lp/funds/uidSeq 后失败。
//
// 运行：node tools/ai/rl/browser-recorder-digest.selftest.mjs [--no-replay]

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { stableStringify, canonicalView, compareCheckpoint, snapshotState, DIGEST_ALGO } from './browser-recorder-match.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const VERSION = 'act3autochess@V3_1_1';
const DIR = path.join(HERE, 'out', 'browser-recorder', 'seed-1022', 'attempts');
const noReplay = process.argv.includes('--no-replay');
const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const clone = (v) => JSON.parse(JSON.stringify(v));
const results = { ok: false };

function readRows(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    if (!l) continue;
    try { out.push(JSON.parse(l)); }
    catch (e) { if (i === lines.length - 1) break; throw e; } // 正在被 recorder 追加的文件：忽略末尾未写完的一行
  }
  return out;
}

/** 递归列出两个 JSON 值不同的叶子路径。 */
function diffPaths(a, b, p = '') {
  if (a === b) return [];
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return [{ path: p, expected: a, actual: b }];
  const out = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out.push(...diffPaths(a[k], b[k], p ? `${p}.${k}` : k));
  return out;
}

// ---- 1)/2) 合成夹具 ------------------------------------------------------------------------------------------

const fx = (() => {
  const view = {
    t: 'm.private', playerId: 'p_digest_test', seat: 0, lp: 11, funds: 13,
    board: [{ uid: 1, id: 'chess_a', row: 11, col: 5, dir: 'UP', items: [] }],
    hand: [null, { uid: 2, id: 'chess_b' }],
    shop: { level: 7, slots: [null, { kind: 'chess', id: 'chess_c', price: 3 }] },
    stats: { dmgDealt: 5073098, kills: 239, leaks: 7, gold: 134, refreshes: 24, merges: 6 },
  };
  const extra = {
    round: 13, phase: 'PREP', uidSeq: 79, deadline: 0,
    rng: { rngSetup: 1, rngShop: 2, rngWaves: 3, rngDraft: 4, rngBots: 5, rngMeta: 6 },
    pool: { chess_a: 3, chess_b: 5 }, itemDebt: [['item_x', 2]], teamLp: null, bossPool: null,
  };
  const summary = {
    round: 13, phase: 'PREP', funds: 13, lp: 11, board: 1, hand: 1, uidSeq: 79, deadline: 0,
    teamLp: null, bossPool: null, rngDigest: sha256(stableStringify(extra.rng)).slice(0, 16),
  };
  return { view, extra, summary, oldDigest: sha256(stableStringify({ view, ...extra })) };
})();

const expectedOld = { kind: 'checkpoint', round: 13, phase: 'PREP', digest: fx.oldDigest, state: clone(fx.view), summary: clone(fx.summary) };

/** 由合成夹具派生 actual 快照（新算法 digest），可改 view/extra。 */
function actualFrom(mutView, mutExtra) {
  const view = clone(fx.view);
  const extra = clone(fx.extra);
  const summary = clone(fx.summary);
  if (mutView) mutView(view, summary);
  if (mutExtra) mutExtra(extra, summary);
  return {
    view, extra, rng: extra.rng, digestAlgo: DIGEST_ALGO,
    digest: sha256(stableStringify({ view: canonicalView(view), ...extra })),
    summary,
  };
}

// 1) 旧 checkpoint：只差 dmgDealt ±1 → 通过。
{
  assert.equal(canonicalView(fx.view).stats.dmgDealt, undefined, 'canonicalView removes dmgDealt');
  assert.equal(fx.view.stats.dmgDealt, 5073098, 'canonicalView does not mutate the input view');
  for (const delta of [1, -1, 0]) {
    const actual = actualFrom((v) => { v.stats.dmgDealt += delta; });
    const cmp = compareCheckpoint(expectedOld, actual);
    assert.equal(cmp.ok, true, `legacy checkpoint + dmgDealt ${delta} must pass: ${JSON.stringify(cmp)}`);
    assert.equal(cmp.legacy, true);
    assert.equal(cmp.canonicalViewEqual, true);
    assert.equal(cmp.summaryEqual, true);
    assert.equal(cmp.legacyDigestEqual, true, 'old digest recomputed with the checkpoint dmgDealt must equal the recorded digest');
    assert.notEqual(actual.digest, expectedOld.digest, 'new-algo digest differs from the legacy digest string (hence the compat branch)');
  }
  results.legacyDmgTolerated = true;
}

// intent 行只有 digest+state（没有 summary），compareCheckpoint 也必须兼容（rebuild-battles.mjs 用它校验逐步 intent）。
{
  const intentRow = { kind: 'intent', digest: fx.oldDigest, state: clone(fx.view) };
  assert.equal(compareCheckpoint(intentRow, actualFrom((v) => { v.stats.dmgDealt += 1; })).ok, true, 'legacy intent row (no summary) + dmgDealt 1 must pass');
  assert.equal(compareCheckpoint(intentRow, actualFrom(null, (e) => { e.uidSeq += 1; })).ok, false, 'legacy intent row + uidSeq change must fail');
  results.legacyIntentRow = true;
}

// 其它字段真变了 → 必须失败。
const negatives = [
  ['lp', (v, s) => { v.lp += 1; s.lp += 1; }, false],
  ['funds', (v, s) => { v.funds -= 1; s.funds -= 1; }, false],
  ['board', (v) => { v.board[0].uid += 1; }, false],
  ['stats.kills', (v) => { v.stats.kills += 1; }, false],
  ['uidSeq', (v, s, e) => { e.uidSeq += 1; s.uidSeq += 1; }, true],
  ['deadline', (v, s, e) => { e.deadline += 1; s.deadline += 1; }, true],
  ['pool', (v, s, e) => { e.pool.chess_a += 1; }, true],
  ['rng', (v, s, e) => { e.rng.rngShop += 1; s.rngDigest = sha256(stableStringify(e.rng)).slice(0, 16); }, true],
  ['teamLp', (v, s, e) => { e.teamLp = 18; }, true],
];
for (const [name, mutate, extraOnly] of negatives) {
  const actual = actualFrom((v, s) => { if (!extraOnly) mutate(v, s); }, (e, s) => { if (extraOnly) mutate(undefined, s, e); });
  const cmp = compareCheckpoint(expectedOld, actual);
  assert.equal(cmp.ok, false, `legacy checkpoint with changed ${name} must fail: ${JSON.stringify(cmp)}`);
  if (extraOnly) {
    assert.equal(cmp.canonicalViewEqual, true, `${name}: view itself unchanged`);
    assert.equal(cmp.legacyDigestEqual, false, `${name}: old digest recomputation catches extra-only change`);
  }
}
results.legacyNegatives = negatives.map(([n]) => n);

// 2) 新算法：规范化 digest 忽略 dmgDealt；其它字段变化仍失败。
{
  const expectedNew = { kind: 'checkpoint', digestAlgo: DIGEST_ALGO, digest: actualFrom().digest, state: clone(fx.view), summary: clone(fx.summary) };
  const plusOne = actualFrom((v) => { v.stats.dmgDealt += 1; });
  assert.equal(plusOne.digest, expectedNew.digest, 'new digest ignores stats.dmgDealt');
  assert.equal(plusOne.view.stats.dmgDealt, 5073099, 'recorded view still carries dmgDealt');
  const cmpPlus = compareCheckpoint(expectedNew, plusOne);
  assert.equal(cmpPlus.ok, true, 'new checkpoint + dmgDealt 1 must pass');
  assert.equal(cmpPlus.legacy, false);
  assert.equal(cmpPlus.digestEqual, true);
  for (const [name, mutView, mutExtra] of [
    ['lp', (v, s) => { v.lp += 1; s.lp += 1; }, null],
    ['funds', (v, s) => { v.funds += 1; s.funds += 1; }, null],
    ['uidSeq', null, (e, s) => { e.uidSeq += 1; s.uidSeq += 1; }],
  ]) {
    const bad = actualFrom(mutView, mutExtra);
    assert.notEqual(bad.digest, expectedNew.digest, `new digest changes when ${name} changes`);
    assert.equal(compareCheckpoint(expectedNew, bad).ok, false, `new checkpoint with changed ${name} must fail`);
  }
  const summaryMinus = actualFrom((v) => { v.stats.dmgDealt += 1; });
  assert.equal(compareCheckpoint(expectedNew, { ...summaryMinus, digest: 'tampered' }).ok, false, 'new checkpoint requires the digest string to match');
  results.newAlgoNegatives = ['lp', 'funds', 'uidSeq', 'digest-string'];
}

// 3) 真实 attempt-003 的 rollback-failed 记录。
const attempts = ['001', '002', '003'].map((n) => ({
  n, file: path.join(DIR, `attempt-${n}.jsonl`), manifest: path.join(DIR, `attempt-${n}.manifest.json`),
}));
const haveData = attempts.every((a) => fs.existsSync(a.file) && fs.existsSync(a.manifest));
if (haveData) {
  const rows = readRows(attempts[2].file);
  const fails = rows.filter((r) => r.kind === 'rollback-failed' && r.expectedState && r.actualState);
  assert.ok(fails.length >= 6, `attempt-003 has at least six recorded rollback-failed events with states (${fails.length})`);
  const failDiffs = [];
  for (const f of fails) {
    const diffs = diffPaths(f.expectedState, f.actualState);
    assert.deepEqual(diffs.map((d) => d.path), ['stats.dmgDealt'], `rollback-failed target ${f.targetRound}: only stats.dmgDealt differs`);
    failDiffs.push({ targetRound: f.targetRound, fromRound: f.fromRound, expected: diffs[0].expected, actual: diffs[0].actual });
    assert.equal(stableStringify(canonicalView(f.expectedState)), stableStringify(canonicalView(f.actualState)), 'canonical views equal');
    assert.equal(stableStringify(f.expectedSummary), stableStringify(f.actualSummary), 'summaries equal');
  }
  results.recordedFailures = failDiffs;
  console.log('recorded rollback-failed (attempt-003):', failDiffs.map((d) => `R${d.targetRound}: ${d.expected}->${d.actual}`).join(', '));
} else {
  console.log('seed-1022 attempt files not found; skipping recorded-failure checks');
}

// 4) 离线重放 attempt-001/002/003 的旧 checkpoint。
if (haveData && !noReplay) {
  const { getVersionData, setData } = await import('../../../server/data.js');
  const { installOfficialBounds, officialBoundsOf } = await import('../../../shared/plugins/officialBounds.js');
  const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
  const VERSION_DATA = getVersionData(VERSION, { log: quietLog });
  setData(VERSION_DATA);
  installOfficialBounds(officialBoundsOf(VERSION_DATA));
  const { replayToRound } = await import('./browser-recorder-match.mjs');
  results.replayed = {};
  for (const a of attempts) {
    const rows = readRows(a.file);
    const manifest = JSON.parse(fs.readFileSync(a.manifest, 'utf8'));
    const pathRows = rows.filter((r) => r.kind === 'intent' && r.accepted && !r.discarded).sort((x, y) => x.step - y.step);
    const playerId = rows.find((r) => r.kind === 'intent' && r.state).state.playerId;
    const rec = { meta: { startedAt: manifest.startedAt }, path: pathRows };
    const baseOpts = {
      seed: 1022, version: VERSION, mode: 'coop', difficulty: 'ABYSS', modeId: 'mode_multi_abyss',
      roomCode: manifest.roomCode, matchNo: manifest.matchNo,
      seats: [{ seat: 0, playerId, name: 'reno', isBot: false, connected: true }],
      data: VERSION_DATA, log: quietLog,
    };
    const retained = rows.filter((r) => r.kind === 'checkpoint' && !r.discarded && r.digest);
    const canonical = [];
    const seen = new Set();
    for (const c of retained) { if (seen.has(c.round)) continue; seen.add(c.round); canonical.push(c); }
    const summary = [];
    for (const c of canonical) {
      assert.equal(c.digestAlgo, undefined, `attempt-${a.n} R${c.round} is a legacy checkpoint (no digestAlgo)`);
      const built = replayToRound(baseOpts, rec, c.round);
      try {
        const ps = [...built.fresh.players.values()].find((p) => !p.isBot);
        const snap = snapshotState(built.fresh, ps);
        const cmp = compareCheckpoint(c, snap);
        const diffs = diffPaths(c.state, snap.view);
        assert.deepEqual(diffs.map((d) => d.path).filter((p) => p !== 'stats.dmgDealt'), [], `attempt-${a.n} R${c.round}: replay view differs only in stats.dmgDealt`);
        assert.equal(cmp.ok, true, `attempt-${a.n} R${c.round}: legacy checkpoint must pass, got ${JSON.stringify(cmp)}`);
        assert.equal(cmp.legacy, true);
        assert.equal(cmp.canonicalViewEqual, true);
        assert.equal(cmp.summaryEqual, true);
        assert.equal(cmp.legacyDigestEqual, true, `attempt-${a.n} R${c.round}: legacy digest recomputed with checkpoint dmgDealt equals expected.digest`);
        assert.notEqual(snap.digest, c.digest, `attempt-${a.n} R${c.round}: the raw digest strings differ (legacy vs canonical algorithm)`);
        summary.push({ round: c.round, phase: c.phase, dmgExpected: c.state.stats.dmgDealt, dmgActual: snap.view.stats.dmgDealt, ok: true });
        if (a.n === '003' && c.round === 13) {
          // 真实失败场景的负样本：lp/funds/uidSeq 真变了 → 必须失败。
          for (const [name, mutate] of [
            ['lp', (s) => ({ ...s, view: { ...s.view, lp: s.view.lp + 1 }, summary: { ...s.summary, lp: s.summary.lp + 1 } })],
            ['funds', (s) => ({ ...s, view: { ...s.view, funds: s.view.funds + 1 }, summary: { ...s.summary, funds: s.summary.funds + 1 } })],
            ['uidSeq', (s) => ({ ...s, extra: { ...s.extra, uidSeq: s.extra.uidSeq + 1 }, summary: { ...s.summary, uidSeq: s.summary.uidSeq + 1 } })],
          ]) {
            assert.equal(compareCheckpoint(c, mutate(snap)).ok, false, `attempt-003 R13 legacy checkpoint with changed ${name} must fail`);
          }
        }
      } finally {
        try { built.fresh.dispose(); } catch { /* ignore */ }
        try { built.sched.dispose(); } catch { /* ignore */ }
      }
    }
    results.replayed[a.n] = summary;
    console.log(`attempt-${a.n} offline replay (${canonical.length} canonical checkpoints): ` + summary.map((s) => `R${s.round}${s.dmgExpected === s.dmgActual ? '' : `(dmg ${s.dmgExpected}->${s.dmgActual})`}`).join(' '));
  }
  const r13 = results.replayed['003'].find((s) => s.round === 13);
  assert.deepEqual([r13.dmgExpected, r13.dmgActual], [5073098, 5073099], 'attempt-003 R13: live 5073098 vs replay 5073099');
}

results.ok = true;
console.log('DIGEST SELFTEST OK', JSON.stringify(results));
