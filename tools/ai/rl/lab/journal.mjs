// tools/ai/rl/lab/journal.mjs — run journals for the AI lab.
//
// New drivers (short4/eval) write the small sp-ai/1 envelope below. The two established formats
// (sp-browser/1 recorder attempts and sp-layout-lab/1 layout files) keep their own writers, file names
// and fields; readJournal() exposes all three through one read-only index. Do not migrate old files.

import fs from 'node:fs';
import path from 'node:path';

export const AI_ROW_SCHEMA = 'sp-ai/1';

export function writeJsonAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n');
  try { fs.renameSync(tmp, file); }
  catch { fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n'); try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ } }
}

/** Read JSONL while tolerating an incomplete final line (a writer may still be appending). */
export function readRows(file) {
  const lines = fs.readFileSync(file, 'utf8').split('\n');
  const rows = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    try { rows.push(JSON.parse(line)); }
    catch (e) { if (i === lines.length - 1) break; throw e; }
  }
  return rows;
}

function attemptName(n) {
  return String(n).padStart(3, '0');
}

/**
 * Append-only journal for one run in the new format. A run is one Match instance; a layout trial is
 * identified by trialId inside it. The envelope is common to every kind; payload fields keep the same
 * meaning and algorithms as their established counterparts (digest/state/obs are not transformed).
 */
export class RunJournal {
  constructor({ dir, sessionId, runId, meta = {}, fd }) {
    this.dir = dir;
    this.sessionId = sessionId;
    this.runId = runId;
    this.meta = meta;
    this.fd = fd;
    this.file = path.join(dir, `run-${attemptName(runId)}.jsonl`);
    this.manifestFile = path.join(dir, `run-${attemptName(runId)}.manifest.json`);
    this.rows = [];
    this.seq = 0;
    this.finalized = false;
    this.manifest = {
      schema: AI_ROW_SCHEMA,
      sessionId,
      runId,
      profile: meta.profile ?? null,
      seed: meta.seed ?? null,
      version: meta.version ?? null,
      setup: meta.setup ?? null,
      policies: meta.policies ?? null,
      startedAt: meta.startedAt ?? Date.now(),
      status: 'running',
      files: { jsonl: path.basename(this.file), manifest: path.basename(this.manifestFile) },
    };
    writeJsonAtomic(this.manifestFile, this.manifest);
  }

  append(kind, payload = {}) {
    if (this.finalized) return null;
    const row = {
      schema: AI_ROW_SCHEMA,
      sessionId: this.sessionId,
      runId: this.runId,
      seq: this.seq++,
      at: Date.now(),
      kind,
      ...payload,
    };
    this.rows.push(row);
    fs.writeSync(this.fd, JSON.stringify(row) + '\n');
    return row;
  }

  finish({ status = 'ended', outcome = null, reason = null } = {}) {
    if (this.finalized) return this.manifest;
    this.append('run-end', { status, outcome, reason });
    this.finalized = true;
    this.manifest.status = status;
    this.manifest.endedAt = Date.now();
    this.manifest.outcome = outcome;
    if (reason) this.manifest.reason = reason;
    this.manifest.counts = this.rows.reduce((acc, row) => {
      acc[row.kind] = (acc[row.kind] || 0) + 1;
      return acc;
    }, {});
    writeJsonAtomic(this.manifestFile, this.manifest);
    try { fs.closeSync(this.fd); } catch { /* ignore */ }
    return this.manifest;
  }
}

/** Allocate `runs/run-NNN.jsonl` and its manifest. */
export function openRunJournal({ outDir, sessionId = null, meta = {} } = {}) {
  const dir = path.join(outDir, 'runs');
  fs.mkdirSync(dir, { recursive: true });
  const sid = sessionId || `s-${Date.now().toString(36)}-${process.pid}`;
  let n = 0;
  let fd = null;
  for (let i = 1; i < 100000; i++) {
    const file = path.join(dir, `run-${attemptName(i)}.jsonl`);
    try { fd = fs.openSync(file, 'wx'); n = i; break; }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  if (fd == null) throw new Error('journal: cannot allocate a run number');
  return new RunJournal({ dir, sessionId: sid, runId: n, meta, fd });
}

function readManifest(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; }
}

/**
 * Read-only index over the three on-disk layouts. No conversion is written back.
 *
 * Every entry: { format, unit, runId, file, manifest, rows, seed }
 *   sp-browser/1    unit 'run'         runId = old attempt
 *   sp-layout-lab/1 unit 'trial-file'  one Match per file; each row's `attempt` is a trial id
 *   sp-ai/1         unit 'run'         runId = new run
 *
 * @returns {{outDir:string, entries:object[]}}
 */
export function readJournal(outDir) {
  const entries = [];
  const attemptsDir = path.join(outDir, 'attempts');
  try {
    for (const name of fs.readdirSync(attemptsDir)) {
      if (!/^attempt-\d+\.manifest\.json$/.test(name)) continue;
      const manifest = readManifest(path.join(attemptsDir, name));
      if (!manifest) continue;
      const jsonl = path.join(attemptsDir, String(manifest.files?.jsonl || name.replace(/\.manifest\.json$/, '.jsonl')));
      if (!fs.existsSync(jsonl)) continue;
      entries.push({
        format: 'sp-browser/1', unit: 'run', runId: manifest.attempt ?? null, file: jsonl,
        manifest, rows: readRows(jsonl), seed: manifest.seed ?? null,
      });
    }
  } catch { /* no attempts directory */ }

  try {
    for (const name of fs.readdirSync(outDir)) {
      if (!/^lab-.*\.jsonl$/.test(name)) continue;
      const file = path.join(outDir, name);
      const rows = readRows(file);
      const seedRow = rows.find((r) => r && r.seed != null);
      entries.push({
        format: 'sp-layout-lab/1', unit: 'trial-file', runId: null, file, manifest: null,
        rows, seed: seedRow ? seedRow.seed : null,
      });
    }
  } catch { /* ignore */ }

  const runsDir = path.join(outDir, 'runs');
  try {
    for (const name of fs.readdirSync(runsDir)) {
      if (!/^run-\d+\.manifest\.json$/.test(name)) continue;
      const manifest = readManifest(path.join(runsDir, name));
      if (!manifest) continue;
      const jsonl = path.join(runsDir, String(manifest.files?.jsonl || name.replace(/\.manifest\.json$/, '.jsonl')));
      if (!fs.existsSync(jsonl)) continue;
      entries.push({
        format: AI_ROW_SCHEMA, unit: 'run', runId: manifest.runId ?? null, file: jsonl,
        manifest, rows: readRows(jsonl), seed: manifest.seed ?? null,
      });
    }
  } catch { /* no new-format runs */ }

  entries.sort((a, b) => String(a.file).localeCompare(String(b.file)));
  return { outDir, entries };
}
