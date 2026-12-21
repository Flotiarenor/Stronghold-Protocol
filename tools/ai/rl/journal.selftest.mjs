// tools/ai/rl/journal.selftest.mjs — pure filesystem check of the new run journal and the read-only legacy index.
// Run: node tools/ai/rl/journal.selftest.mjs
// Output: tools/ai/rl/out/journal-selftest/ (ignored generated test data; no real recording is touched).

import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { openRunJournal, readJournal, readRows } from './lab/journal.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT = path.join(HERE, 'out', 'journal-selftest');
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// ---- old formats: write miniature examples only in the test's own ignored directory --------------------------
fs.mkdirSync(path.join(OUT, 'attempts'), { recursive: true });
const legacyRows = [
  { schema: 'sp-browser/1', kind: 'checkpoint', attempt: 2, round: 1, phase: 'PREP', digest: 'old-digest' },
  { schema: 'sp-browser/1', kind: 'intent', attempt: 2, branch: 0, step: 0, accepted: true, t: 'g.ready' },
];
const oldFile = path.join(OUT, 'attempts', 'attempt-002.jsonl');
fs.writeFileSync(oldFile, legacyRows.map((r) => JSON.stringify(r)).join('\n') + '\n');
fs.writeFileSync(path.join(OUT, 'attempts', 'attempt-002.manifest.json'), JSON.stringify({
  schema: 'sp-browser/1', attempt: 2, seed: 123, status: 'ended', files: { jsonl: 'attempt-002.jsonl' }, discarded: false,
}, null, 2));
fs.writeFileSync(path.join(OUT, 'lab-123-456.jsonl'), [
  { kind: 'handover', round: 1, digest: 'd' },
  { kind: 'ready', attempt: 1, round: 1, layout: { board: [] } },
  { kind: 'attempt', id: 1, seed: 123, round: 1, layout: { board: [] }, accepted: true },
  { kind: 'attempt', id: 2, seed: 123, round: 2, layout: { board: [] }, accepted: false },
].map((r) => JSON.stringify(r)).join('\n') + '\n');

// ---- new format ---------------------------------------------------------------------------------------------
const j = openRunJournal({
  outDir: OUT, sessionId: 'selftest-session',
  meta: { profile: 'short4', seed: 123, version: 'test-version', setup: { test: true }, policies: { upgrade: 'human' } },
});
assert.equal(j.runId, 1);
const runRow = j.append('run', { profile: 'short4', seed: 123, version: 'test-version', setup: { test: true }, policies: { upgrade: 'human' } });
const cp = j.append('checkpoint', { round: 1, phase: 'PREP', digest: 'd1', digestAlgo: 'sp-browser/digest-v2-canonical' });
const tr = j.append('trial', { trialId: 2, round: 1, layout: { board: [] } });
j.finish({ status: 'stopped', reason: 'round-limit', outcome: { reason: 'round-limit' } });
assert.equal(runRow.kind, 'run');
assert.equal(cp.kind, 'checkpoint');
assert.equal(tr.trialId, 2);
assert.equal(readRows(j.file).length, 4, 'run/checkpoint/trial/run-end were written');
assert.equal(j.manifest.status, 'stopped');
assert.equal(j.manifest.reason, 'round-limit');
assert.equal(j.manifest.counts.run, 1);

const idx = readJournal(OUT);
const rec = idx.entries.find((e) => e.format === 'sp-browser/1');
assert.ok(rec && rec.unit === 'run' && rec.runId === 2 && rec.seed === 123, 'legacy recorder attempt indexed without conversion');
assert.equal(rec.rows.length, 2);
const lab = idx.entries.find((e) => e.format === 'sp-layout-lab/1');
assert.ok(lab && lab.unit === 'trial-file' && lab.rows.length === 4, 'legacy layout file indexed as trials');
assert.equal(lab.seed, 123);
const ai = idx.entries.find((e) => e.format === 'sp-ai/1');
assert.ok(ai && ai.runId === 1 && ai.rows[0].sessionId === 'selftest-session');
assert.deepEqual(ai.rows.map((r) => r.seq), [0, 1, 2, 3], 'new journal sequence is contiguous');
assert.equal(ai.rows.at(-1).kind, 'run-end');
assert.equal(ai.manifest.status, 'stopped');
assert.deepEqual(fs.readdirSync(OUT).sort(), ['attempts', 'lab-123-456.jsonl', 'runs'].sort(), 'old files are not rewritten or replaced');

console.log('JOURNAL SELFTEST OK', JSON.stringify({
  ok: true, formats: idx.entries.map((e) => e.format), newRunRows: ai.rows.length, legacyAttemptRunId: rec.runId, legacyLabTrials: lab.rows.filter((r) => r.kind === 'attempt').length,
}));
