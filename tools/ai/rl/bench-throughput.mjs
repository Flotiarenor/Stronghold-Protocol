#!/usr/bin/env node
// tools/ai/rl/bench-throughput.mjs — the measurement harness behind tools/ai/rl/NOTES-throughput.md.
//
// It answers "which knob buys throughput" by measuring it: CPU affinity (P cores vs E cores), thread pool vs process
// pool, the worker-count curve, memory bandwidth, GC/allocation volume, the rehearsal preview's structuredClone
// hotspot, and Node/V8 GC flags. Every episode is a real seeded solo match played through tools/ai/rl/env.mjs
// (`createEnv` -> `reset` -> `step(null)` until done), i.e. the same workload as `env.mjs --bench`.
//
// The measured workload uses the env's own read-only snapshot (`fallbackObservation`) and skips `intents()`
// (`--intents` adds it back): ./obs.mjs + ./act.mjs are ~1.8 % of an episode (NOTES-env.md §5), and a throughput
// experiment wants the engine's cost, not the contract's. Say which one a table used.
//
// SUITES (one per invocation; nothing in the repo is written or modified):
//   --suite single     one process, sequential episodes.  --config --seeds --rehearsal --warmup --reps
//   --suite threads    N worker_threads, whole episodes per worker.  --jobs --episodes --warmup
//   --suite procs      N node processes, whole episodes per process.  --jobs --episodes --warmup
//   --suite rawcpu     one child process per logical CPU, a fixed integer loop -> Mops/s per CPU
//   --suite httest     two pinned copies of that loop at once: which logical CPUs share a physical core (SMT pairs)
//   --suite mem        copy / read / write bandwidth on 1..N worker threads (GB/s)
//   --suite gca        one child under --trace-gc-nvp; allocated / promoted / GC pause per episode (alias: gctrace)
//   --suite hotspot    counts and times globalThis.structuredClone calls (the `_normalOpts` preview clone)
//
// COMMON FLAGS: --config solo:FUNNY|solo:ABYSS, --seeds N, --seed0 S, --rehearsal 0|6, --warmup N, --json (one
//   machine-readable JSON line per row), --label NAME (prefix on the RATE row).
// AFFINITY: --affinity 0xFFFF (hex or decimal) sets this process's CPU affinity through PowerShell and reads the mask
//   back; it is inherited by worker threads and child processes, and every result line prints it. Example masks on a
//   13900K: P logical 0-15 = 0xFFFF, E logical 16-31 = 0xFFFF0000, P physical only (one thread per core) =
//   0x00FF00FF... check `--suite rawcpu` on this machine before trusting any split.
// NODE FLAGS: pass them on the node command line (`node --max-semi-space-size=64 tools/ai/rl/bench-throughput.mjs
//   --suite single ...`); every suite prints process.execArgv so a row records the flags it ran with.
//
// MEASUREMENT RULES this harness follows:
//   - every timing window starts after `--warmup` discarded episodes (default 2: data load, V8 warm-up, JIT);
//   - wall clock per episode (performance.now()) plus process CPU time (cpuUsage) for a load-insensitive figure;
//   - rates are totals / wall over the whole window, never a mean of per-episode rates (one slow episode must not hide);
//   - a thread/process pool reports the aggregate from the parent's own wall (spawn -> all participants done) *and*
//     the per-worker rates and spans, because they answer different questions (see NOTES-throughput.md).

import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import process from 'node:process';
import os from 'node:os';

const SELF = fileURLToPath(import.meta.url);

// ---- argument parsing ----------------------------------------------------------------------------------------------
const opt = {};
{
  const argv = isMainThread ? process.argv.slice(2) : (workerData && workerData.argv) || [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    opt[key] = next && !next.startsWith('--') ? argv[++i] : true;
  }
}
const num = (v, d) => (v == null || v === true ? d : Number(v));
const csv = (v, d) => (v == null || v === true ? d : String(v).split(',').map((s) => s.trim()).filter(Boolean));

// ---- affinity ------------------------------------------------------------------------------------------------------
const affinityNote = { requested: null, readBack: null };

/** Set this process's CPU affinity through PowerShell and return the mask it reads back (null when unsupported). */
function affinityMask(mask) {
  if (process.platform !== 'win32') return null;
  const value = BigInt(String(mask).trim().toLowerCase().startsWith('0x') ? String(mask).trim() : String(mask).trim());
  const script = `$p = Get-Process -Id ${process.pid}; $p.ProcessorAffinity = [IntPtr]${value.toString()}; ` +
    `"$($p.ProcessorAffinity.ToInt64())"`;
  const run = (exe) => execFileSync(exe, ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' }).trim();
  try { return run('powershell'); } catch { return run('pwsh'); }
}
if (opt.affinity && isMainThread) {
  affinityNote.requested = String(opt.affinity);
  affinityNote.readBack = affinityMask(opt.affinity);
}

// ---- the episode ---------------------------------------------------------------------------------------------------
const loadEnv = () => import('./env.mjs');

/** Play one episode and return its wall time in ms (see the header for what is inside the timing window). */
function playEpisode(mod, { config, rehearsal, seed, withIntents }) {
  const t0 = performance.now();
  const env = mod.createEnv({
    seed, mode: config, seat: 0, rehearsal,
    observation: mod.fallbackObservation, // the env's own snapshot, not ./obs.mjs (see the header)
    intents: () => [],                    // a collector's ./act.mjs call is added back by --intents
  });
  env.reset();
  let guard = 0;
  while (!env.done) {
    if (env.stalled) break;
    if (withIntents && env.decision) env.intents();
    env.step(null);
    if (++guard > 1e6) break;
  }
  const ms = performance.now() - t0;
  env.dispose();
  return ms;
}

/** Seeds of one participant: `episodes` seeds strided by `stride` from `seed0 + offset` (round-robin over a pool). */
function seedList({ seed0, stride, offset, episodes }) {
  const out = [];
  for (let k = 0; k < episodes; k++) out.push(seed0 + offset + k * stride);
  return out;
}

/** Warm up (discarded), then time this participant's episodes. */
async function timeEpisodes({ config, rehearsal, warmup, seeds, withIntents }) {
  const mod = await loadEnv();
  for (let i = 0; i < warmup; i++) playEpisode(mod, { config, rehearsal, seed: 200000 + i, withIntents });
  const cpu0 = process.cpuUsage();
  const t0 = performance.now();
  const samples = seeds.map((seed) => playEpisode(mod, { config, rehearsal, seed, withIntents }));
  const spanMs = performance.now() - t0;
  const cpu = process.cpuUsage(cpu0);
  return { n: seeds.length, spanMs, cpuMs: (cpu.user + cpu.system) / 1000, samples };
}

// ---- statistics ----------------------------------------------------------------------------------------------------
const sum = (xs) => xs.reduce((a, b) => a + b, 0);
const mean = (xs) => (xs.length ? sum(xs) / xs.length : 0);
const pct = (xs, p) => {
  if (!xs.length) return 0;
  const s = xs.slice().sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1))];
};
const f = (x, d = 2) => Number(x).toFixed(d);
const label = () => (opt.label ? String(opt.label) : '');

/**
 * Pull the `RESULT {...}` line out of a child's stdout. It is not necessarily at a line start: V8's
 * `--trace-gc-nvp` writes its events into the same stream without a trailing newline, so the marker can land in the
 * middle of a trace line.
 */
function parseResult(out) {
  const at = String(out).lastIndexOf('RESULT ');
  if (at < 0) return null;
  const rest = String(out).slice(at + 7);
  const end = rest.lastIndexOf('}');
  if (end < 0) return null;
  try { return JSON.parse(rest.slice(0, end + 1)); } catch { return null; }
}

function printRow(tag, extra, json) {
  console.log(`${tag}\t${extra}`);
  if (opt.json) process.stdout.write(`JSON ${JSON.stringify({ tag, ...json })}\n`);
}
function printHeader(suite, extra = '') {
  console.log(`# suite=${suite}${extra} node=${process.version} cpus=${os.cpus().length} ` +
    `affinity=${affinityNote.readBack ?? 'all'} execArgv=${JSON.stringify(process.execArgv)}`);
}

// ---- suite: single --------------------------------------------------------------------------------------------------
async function suiteSingle() {
  const config = String(opt.config || 'solo:FUNNY');
  const seeds = num(opt.seeds, 8);
  const warmup = num(opt.warmup, 2);
  const reps = num(opt.reps, 1);
  const rehearsal = num(opt.rehearsal, 0);
  const withIntents = !!opt.intents;
  const seed0 = num(opt.seed0, 1);
  printHeader('single', ` config=${config} rehearsal=${rehearsal} warmup=${warmup} reps=${reps} intents=${withIntents}`);
  const all = [];
  for (let r = 0; r < reps; r++) {
    // reps shift the seed window: a rep is a different set of episodes, not a rerun of the same ones
    const s = seedList({ seed0: seed0 + r * 100000, stride: 1, offset: 0, episodes: seeds });
    const t = await timeEpisodes({ config, rehearsal, warmup, seeds: s, withIntents });
    all.push(t);
    console.log(`  rep ${r + 1}: n=${t.n} wall=${f(t.spanMs / 1000)} s rate=${f((1000 * t.n) / t.spanMs, 3)} match/s ` +
      `mean=${f(mean(t.samples), 0)} ms p50=${f(pct(t.samples, 50), 0)} p95=${f(pct(t.samples, 95), 0)} ` +
      `cpu=${f(t.cpuMs / t.n, 0)} cpu ms/match`);
  }
  const n = sum(all.map((t) => t.n));
  const wall = sum(all.map((t) => t.spanMs));
  const samples = all.flatMap((t) => t.samples);
  const cpu = sum(all.map((t) => t.cpuMs));
  printRow(`RATE (${label() || 'single'})`,
    `suite=single\tconfig=${config}\trehearsal=${rehearsal}\tn=${n}\twall_s=${f(wall / 1000, 2)}\t` +
    `rate=${f((1000 * n) / wall, 3)}\tmean_ms=${f(mean(samples), 0)}\tp50_ms=${f(pct(samples, 50), 0)}\t` +
    `p95_ms=${f(pct(samples, 95), 0)}\tcpu_ms_per_match=${f(cpu / n, 0)}\taffinity=${affinityNote.readBack}`,
    { suite: 'single', config, rehearsal, n, wallMs: wall, rate: (1000 * n) / wall, meanMs: mean(samples),
      p50Ms: pct(samples, 50), p95Ms: pct(samples, 95), cpuMsPerMatch: cpu / n, affinity: affinityNote.readBack,
      execArgv: process.execArgv });
}

// ---- suite: threads / procs ---------------------------------------------------------------------------------------
function threadWorker() {
  const w = workerData;
  timeEpisodes({ config: w.config, rehearsal: w.rehearsal, warmup: w.warmup, seeds: w.seeds, withIntents: w.withIntents })
    .then((t) => parentPort.postMessage({ idx: w.idx, ...t }))
    .catch((e) => parentPort.postMessage({ idx: w.idx, error: String((e && e.stack) || e) }));
}

async function suiteThreads() {
  const jobs = num(opt.jobs, 8);
  const episodes = num(opt.episodes, 6);
  const config = String(opt.config || 'solo:FUNNY');
  const rehearsal = num(opt.rehearsal, 0);
  const warmup = num(opt.warmup, 1);
  const seed0 = num(opt.seed0, 1);
  const withIntents = !!opt.intents;
  printHeader('threads', ` config=${config} rehearsal=${rehearsal} jobs=${jobs} episodes/participant=${episodes} warmup=${warmup}`);
  const t0 = performance.now();
  const results = await Promise.all(Array.from({ length: jobs }, (_, j) => new Promise((resolve, reject) => {
    const w = new Worker(SELF, {
      workerData: {
        kind: 'threads', idx: j, config, rehearsal, warmup, withIntents,
        seeds: seedList({ seed0, stride: jobs, offset: j, episodes }),
      },
    });
    w.on('message', (m) => (m.error ? reject(new Error(m.error)) : resolve(m)));
    w.on('error', reject);
  })));
  reportPool('threads', { results, parentWall: performance.now() - t0, jobs, config, rehearsal, episodes });
}

function runChildProcesses({ jobs, episodes, config, rehearsal, warmup, seed0, withIntents, nodeFlags = [] }) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const results = new Array(jobs).fill(null);
    let pending = jobs;
    for (let j = 0; j < jobs; j++) {
      const args = [...nodeFlags, SELF, '--role', 'child', '--config', config, '--rehearsal', String(rehearsal),
        '--episodes', String(episodes), '--warmup', String(warmup), '--seed0', String(seed0),
        '--stride', String(jobs), '--offset', String(j), ...(withIntents ? ['--intents'] : [])];
      const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      let err = '';
      child.stdout.on('data', (b) => { out += b; });
      child.stderr.on('data', (b) => { err += b; });
      child.on('exit', (code) => {
        const rec = parseResult(out);
        results[j] = rec ? rec : { error: `exit ${code}: ${err.slice(-500)}`, n: 0, spanMs: 1, samples: [] };
        if (--pending === 0) resolve({ results, parentWall: performance.now() - t0 });
      });
    }
  });
}

async function suiteProcs() {
  const jobs = num(opt.jobs, 8);
  const episodes = num(opt.episodes, 6);
  const config = String(opt.config || 'solo:FUNNY');
  const rehearsal = num(opt.rehearsal, 0);
  const warmup = num(opt.warmup, 1);
  const seed0 = num(opt.seed0, 1);
  printHeader('procs', ` config=${config} rehearsal=${rehearsal} jobs=${jobs} episodes/participant=${episodes} warmup=${warmup}`);
  const { results, parentWall } = await runChildProcesses({ jobs, episodes, config, rehearsal, warmup, seed0, withIntents: !!opt.intents });
  const bad = results.find((r) => r.error);
  if (bad) { console.error(bad.error); process.exitCode = 1; return; }
  reportPool('procs', { results, parentWall, jobs, config, rehearsal, episodes });
}

/** Shared report of a thread/process pool. */
function reportPool(kind, { results, parentWall, jobs, config, rehearsal, episodes }) {
  const n = sum(results.map((r) => r.n));
  const spans = results.map((r) => r.spanMs);
  const perWorker = results.map((r) => (1000 * r.n) / r.spanMs);
  const rate = (1000 * n) / parentWall;                 // what the pool delivers, start-up included
  const rateOverlap = n / (Math.max(...spans) / 1000);  // the same with the staggered starts removed
  console.log(`  per-participant match/s: ${perWorker.map((x) => f(x, 3)).join(' ')}`);
  console.log(`  spans s: ${spans.map((x) => f(x / 1000)).join(' ')} (mean ${f(mean(spans) / 1000, 2)}, max ${f(Math.max(...spans) / 1000, 2)})`);
  printRow(`RATE (${label() || kind})`,
    `suite=${kind}\tconfig=${config}\trehearsal=${rehearsal}\tjobs=${jobs}\tepisodes=${episodes}\ttotal=${n}\t` +
    `parent_wall_s=${f(parentWall / 1000, 2)}\trate=${f(rate, 2)}\trate_overlap=${f(rateOverlap, 2)}\t` +
    `per_participant=${f(rateOverlap / jobs, 2)}\taffinity=${affinityNote.readBack}`,
    { suite: kind, config, rehearsal, jobs, episodes, n, parentWallMs: parentWall, rate, rateOverlap,
      perParticipant: rateOverlap / jobs, perWorkerRates: perWorker, spans, affinity: affinityNote.readBack });
}

// ---- suite: rawcpu -------------------------------------------------------------------------------------------------
const RAW_ITERS = 100000000;

/**
 * A fixed integer loop: identical work on every logical CPU, so ops/s is that CPU's own speed. Two independent
 * chains keep the loop throughput-bound instead of latency-bound on one dependent multiply-add.
 */
function rawLoop(iters) {
  let x = 1;
  let y = 3;
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    x = (x * 1103515245 + 12345) | 0;
    y = (y * 1103515245 + 12345) | 0;
  }
  return { ms: performance.now() - t0, x: x ^ y };
}

function rawCpuChild() {
  const mask = String(opt.cpu || '0xffffffff');
  const iters = num(opt.iters, RAW_ITERS);
  const readBack = affinityMask(mask);
  const a = rawLoop(iters); // two reps, keep the faster: scheduler noise only makes a run slower
  const b = rawLoop(iters);
  const best = Math.min(a.ms, b.ms);
  process.stdout.write(`RESULT ${JSON.stringify({ mask, readBack, bestMs: best, mops: iters / best / 1000, a: a.ms, b: b.ms })}\n`);
}

async function suiteRawcpu() {
  const list = csv(opt.cpus, null) || Array.from({ length: os.cpus().length }, (_, i) => String(i));
  const iters = num(opt.iters, RAW_ITERS);
  printHeader('rawcpu', ` iters=${iters} cpus=${list.length}`);
  const rows = [];
  for (const i of list) {
    const mask = '0x' + (1n << BigInt(i)).toString(16);
    const out = execFileSync(process.execPath, [SELF, '--role', 'cpu', '--cpu', mask, '--iters', String(iters)], { encoding: 'utf8' });
    const row = parseResult(out);
    rows.push({ cpu: Number(i), ...row });
    console.log(`  cpu ${String(i).padStart(2)} mask ${mask.padEnd(10)} readBack ${String(row.readBack).padEnd(10)} ` +
      `Mops/s ${f(row.mops, 1)} (${f(row.bestMs, 0)} ms)`);
  }
  printRow(`RAWCPU (${label() || 'per-logical-cpu'})`, `n=${rows.length} best=${f(Math.max(...rows.map((r) => r.mops)), 1)} ` +
    `worst=${f(Math.min(...rows.map((r) => r.mops)), 1)} Mops/s`, { suite: 'rawcpu', rows });
}

// ---- suite: mem ----------------------------------------------------------------------------------------------------
const MiB = 1024 ** 2;
const GB = 1024 ** 3;

/** One thread's bandwidth on `bytesMb` buffers: copy (read+write), strided read, write-only fill. */
function memSweep(bytesMb, passes) {
  const bytes = bytesMb * MiB;
  const n = bytes / 8;
  const a = new Float64Array(n);
  const b = new Float64Array(n);
  for (let i = 0; i < n; i++) a[i] = i;
  const time = (fn) => { const t0 = performance.now(); fn(); return performance.now() - t0; };
  b.set(a); // first touch of b's pages, outside the timing window
  const copyMs = time(() => { for (let p = 0; p < passes; p++) b.set(a); });
  let sink = 0;
  // a sequentially-read sum with eight accumulators: one add per element, so the loop is bandwidth- and not
  // dependency-latency-bound (a single accumulator reads at a third of the achievable rate)
  const readMs = time(() => {
    for (let p = 0; p < passes; p++) {
      let s0 = 0, s1 = 0, s2 = 0, s3 = 0, s4 = 0, s5 = 0, s6 = 0, s7 = 0;
      for (let i = 0; i < n; i += 8) {
        s0 += a[i]; s1 += a[i + 1]; s2 += a[i + 2]; s3 += a[i + 3];
        s4 += a[i + 4]; s5 += a[i + 5]; s6 += a[i + 6]; s7 += a[i + 7];
      }
      sink += s0 + s1 + s2 + s3 + s4 + s5 + s6 + s7;
    }
  });
  const writeMs = time(() => { for (let p = 0; p < passes; p++) b.fill(p); });
  return {
    bytesMb, passes, sink: sink & 1,
    copyGbs: (2 * bytes * passes) / (copyMs / 1000) / GB,  // one read + one write per pass
    readGbs: (bytes * passes) / (readMs / 1000) / GB,
    writeGbs: (bytes * passes) / (writeMs / 1000) / GB,
    copyMs, readMs, writeMs,
  };
}

function memBenchWorker() {
  try { parentPort.postMessage(memSweep(workerData.bytesMb, workerData.passes)); } catch (e) { parentPort.postMessage({ error: String((e && e.stack) || e) }); }
}

async function suiteMem() {
  const bytesMb = num(opt.bytes, 64);
  const passes = num(opt.passes, 6);
  const threadsList = csv(opt.threads, ['1', '2', '4', '8', '12', '16']).map(Number);
  printHeader('mem', ` bytes=${bytesMb} MiB/thread passes=${passes}`);
  for (const t of threadsList) {
    let results;
    if (t === 1) results = [memSweep(bytesMb, passes)];
    else {
      results = await Promise.all(Array.from({ length: t }, () => new Promise((resolve, reject) => {
        const w = new Worker(SELF, { workerData: { kind: 'mem', bytesMb, passes } });
        w.on('message', (m) => (m.error ? reject(new Error(m.error)) : resolve(m)));
        w.on('error', reject);
      })));
    }
    const aggCopy = sum(results.map((r) => r.copyGbs));
    console.log(`  threads ${String(t).padStart(2)}: per-thread copy ${f(mean(results.map((r) => r.copyGbs)), 1)} GB/s · ` +
      `aggregate copy ${f(aggCopy, 1)} GB/s · read ${f(sum(results.map((r) => r.readGbs)), 1)} · ` +
      `write ${f(sum(results.map((r) => r.writeGbs)), 1)} GB/s · resident ${f((t * 2 * bytesMb) / 1024, 2)} GiB`);
    printRow(`MEM (${label() || 'copy'})`, `threads=${t} bytes_mb=${bytesMb} passes=${passes} ` +
      `per_thread_copy_gbs=${f(mean(results.map((r) => r.copyGbs)), 2)} aggregate_copy_gbs=${f(aggCopy, 2)} ` +
      `aggregate_read_gbs=${f(sum(results.map((r) => r.readGbs)), 2)} aggregate_write_gbs=${f(sum(results.map((r) => r.writeGbs)), 2)}`,
    { suite: 'mem', threads: t, bytesMb, passes, perThreadCopyGbs: mean(results.map((r) => r.copyGbs)),
      aggregateCopyGbs: aggCopy, aggregateReadGbs: sum(results.map((r) => r.readGbs)),
      aggregateWriteGbs: sum(results.map((r) => r.writeGbs)) });
  }
}

// ---- suite: gca (GC + allocation per episode) ----------------------------------------------------------------------
/** Child body used by `procs` and `gca`: warm up, then time this participant's episodes, print one RESULT line. */
async function roleChild() {
  const t = await timeEpisodes({
    config: String(opt.config || 'solo:FUNNY'),
    rehearsal: num(opt.rehearsal, 0),
    warmup: num(opt.warmup, 2),
    seeds: seedList({ seed0: num(opt.seed0, 1), stride: num(opt.stride, 1), offset: num(opt.offset, 0), episodes: num(opt.episodes, 6) }),
    withIntents: !!opt.intents,
  });
  process.stdout.write(`RESULT ${JSON.stringify(t)}\n`);
}

function gctraceRun({ config, rehearsal, episodes, warmup, seed0 }) {
  const child = spawnSync(process.execPath, ['--trace-gc-nvp', SELF, '--role', 'child', '--config', config,
    '--rehearsal', String(rehearsal), '--episodes', String(episodes), '--warmup', String(warmup),
    '--seed0', String(seed0), '--stride', '1', '--offset', '0'], { encoding: 'utf8', maxBuffer: 1 << 30 });
  // --trace-gc-nvp writes to stdout, into the same stream as the RESULT line
  const out = String(child.stdout || '') + String(child.stderr || '');
  const t = parseResult(out);
  const events = [];
  for (const l of out.split(/\r?\n/)) {
    if (!l.includes('pause=')) continue;
    const numOf = (re) => { const x = l.match(re); return x ? Number(x[1]) : 0; };
    const wordOf = (re) => { const x = l.match(re); return x ? x[1] : ''; };
    events.push({
      kind: wordOf(/\bgc=(\w+)/), pause: numOf(/\bpause=([\d.]+)/), allocated: numOf(/\ballocated=(\d+)/),
      promoted: numOf(/\bpromoted=(\d+)/), survived: numOf(/\bnew_space_survived=(\d+)/),
    });
  }
  return { t, events };
}

async function suiteGca() {
  const episodes = num(opt.episodes, 6);
  const warmup = num(opt.warmup, 2);
  const config = String(opt.config || 'solo:FUNNY');
  const rehearsals = csv(opt.rehearsal, ['0']).map(Number);
  const seed0 = num(opt.seed0, 1);
  printHeader('gca', ` config=${config} rehearsal=${rehearsals.join(',')} episodes=${episodes} warmup=${warmup}`);
  for (const rehearsal of rehearsals) {
    const { t, events } = gctraceRun({ config, rehearsal, episodes, warmup, seed0 });
    if (!t) { console.error('gca: the child printed no RESULT'); process.exitCode = 1; return; }
    const allocated = sum(events.map((e) => e.allocated));
    const promoted = sum(events.map((e) => e.promoted));
    const survived = sum(events.map((e) => e.survived));
    const pauseMs = sum(events.map((e) => e.pause));
    const scavenges = events.filter((e) => e.kind === 's').length;
    const marks = events.length - scavenges;
    const epWall = sum(t.samples);
    const perEp = (x) => x / episodes;
    const row = {
      suite: 'gca', config, rehearsal, episodes,
      meanMs: mean(t.samples),
      allocatedMbPerEp: perEp(allocated) / MiB, promotedMbPerEp: perEp(promoted) / MiB,
      survivedMbPerEp: perEp(survived) / MiB, gcPauseMsPerEp: perEp(pauseMs),
      gcSharePct: (100 * pauseMs) / epWall, scavengesPerEp: perEp(scavenges),
      scavengeCopyRateMbs: perEp(survived) / (perEp(pauseMs) / 1000) / MiB,
      allocGbs: allocated / (t.spanMs / 1000) / GB, affinity: affinityNote.readBack,
    };
    console.log(`  rehearsal ${rehearsal}: episodes=${t.n} wall=${f(t.spanMs / 1000)} s mean=${f(mean(t.samples), 0)} ms · ` +
      `allocated=${f(row.allocatedMbPerEp, 1)} MiB/ep promoted=${f(row.promotedMbPerEp, 1)} MiB/ep ` +
      `survivor_copy=${f(row.survivedMbPerEp, 1)} MiB/ep · gc pause=${f(row.gcPauseMsPerEp, 1)} ms/ep ` +
      `(${f(row.gcSharePct, 1)} % of wall) · scavenges=${f(row.scavengesPerEp, 0)}/ep marks=${f(perEp(marks), 1)}/ep · ` +
      `alloc throughput=${f(row.allocGbs, 2)} GB/s · survivor copy ≈ ${f(row.scavengeCopyRateMbs, 0)} MiB/s of pause`);
    printRow(`GCA (${label() || config})`, `rehearsal=${rehearsal} episodes=${t.n} mean_ms=${f(row.meanMs, 0)} ` +
      `allocated_mb_per_ep=${f(row.allocatedMbPerEp, 1)} promoted_mb_per_ep=${f(row.promotedMbPerEp, 1)} ` +
      `survivor_mb_per_ep=${f(row.survivedMbPerEp, 1)} gc_pause_ms_per_ep=${f(row.gcPauseMsPerEp, 1)} ` +
      `gc_share_pct=${f(row.gcSharePct, 1)} scavenges_per_ep=${f(row.scavengesPerEp, 0)} alloc_gbs=${f(row.allocGbs, 2)}`,
    row);
  }
}

// ---- suite: hotspot ------------------------------------------------------------------------------------------------
async function suiteHotspot() {
  const config = String(opt.config || 'solo:FUNNY');
  const episodes = num(opt.episodes, 6);
  const warmup = num(opt.warmup, 2);
  const rehearsals = csv(opt.rehearsal, ['0', '6']).map(Number);
  const seed0 = num(opt.seed0, 1);
  printHeader('hotspot', ` config=${config} rehearsal=${rehearsals.join(',')} episodes=${episodes} warmup=${warmup}`);
  const mod = await loadEnv();
  // Instrument the global that the preview path calls: server/match/match/combat.js:51 does
  // `structuredClone(this.wave)` only when `preview`, i.e. once per rehearsal candidate. Wrapping the global measures
  // it at runtime without touching that file (the deliverable forbids editing it).
  const orig = globalThis.structuredClone;
  const isWave = (v) => !!v && typeof v === 'object' && Array.isArray(v.spawns);
  const stats = { calls: 0, waveCalls: 0, waveMs: 0, spawns: 0, otherCalls: 0, otherMs: 0 };
  const reset = () => Object.assign(stats, { calls: 0, waveCalls: 0, waveMs: 0, spawns: 0, otherCalls: 0, otherMs: 0 });
  globalThis.structuredClone = function (v, o) {
    const t0 = performance.now();
    const r = orig.call(globalThis, v, o);
    const dt = performance.now() - t0;
    stats.calls++;
    if (isWave(v)) { stats.waveCalls++; stats.waveMs += dt; stats.spawns += v.spawns.length; } else { stats.otherCalls++; stats.otherMs += dt; }
    return r;
  };
  try {
    for (const rehearsal of rehearsals) {
      for (let i = 0; i < warmup; i++) playEpisode(mod, { config, rehearsal, seed: 200000 + i, withIntents: false });
      reset();
      const samples = [];
      for (let k = 0; k < episodes; k++) samples.push(playEpisode(mod, { config, rehearsal, seed: seed0 + k, withIntents: false }));
      const wall = sum(samples);
      const row = {
        suite: 'hotspot', config, rehearsal, episodes: samples.length, meanMs: mean(samples),
        clonesPerEp: stats.calls / episodes, waveClonesPerEp: stats.waveCalls / episodes,
        waveCloneMsPerEp: stats.waveMs / episodes, waveCloneSharePct: (100 * stats.waveMs) / wall,
        spawnsPerWave: stats.waveCalls ? stats.spawns / stats.waveCalls : 0,
        otherClonesPerEp: stats.otherCalls / episodes, otherCloneMsPerEp: stats.otherMs / episodes,
        otherCloneSharePct: (100 * stats.otherMs) / wall, affinity: affinityNote.readBack,
      };
      console.log(`  rehearsal ${rehearsal}: ${samples.length} episodes, mean ${f(row.meanMs, 0)} ms · ` +
        `structuredClone ${f(row.clonesPerEp, 1)}/ep (wave ${f(row.waveClonesPerEp, 1)}, other ${f(row.otherClonesPerEp, 2)}) · ` +
        `wave clone ${f(row.waveCloneMsPerEp, 2)} ms/ep = ${f(row.waveCloneSharePct, 3)} % of wall · ` +
        `all clones ${f((stats.waveMs + stats.otherMs) / episodes, 2)} ms/ep · ` +
        `${f(row.spawnsPerWave, 1)} spawns/clone`);
      printRow(`HOTSPOT (${label() || config})`, `rehearsal=${rehearsal} episodes=${samples.length} mean_ms=${f(row.meanMs, 0)} ` +
        `clones_per_ep=${f(row.clonesPerEp, 1)} wave_clones_per_ep=${f(row.waveClonesPerEp, 1)} ` +
        `wave_clone_ms_per_ep=${f(row.waveCloneMsPerEp, 3)} wave_clone_share_pct=${f(row.waveCloneSharePct, 3)} ` +
        `spawns_per_wave=${f(row.spawnsPerWave, 1)} other_clones_per_ep=${f(row.otherClonesPerEp, 2)}`, row);
    }
  } finally {
    globalThis.structuredClone = orig;
  }
}

// ---- suite: httest (logical CPU topology) --------------------------------------------------------------------------
/**
 * Which logical CPUs share a physical core: run two copies of the fixed loop at the same time, one pinned to each CPU.
 * Two SMT siblings split one core's execution ports, so both fall well below their solo speed; two different physical
 * cores do not. This is how a P-core / E-core split is verified instead of assumed from the numbering.
 */
function runPinned(mask, iters) {
  return spawn(process.execPath, [SELF, '--role', 'cpu', '--cpu', mask, '--iters', String(iters)], { windowsHide: true });
}
async function suiteHttest() {
  const iters = num(opt.iters, 50000000);
  const pairs = csv(opt.pairs, ['0:1', '0:2', '8:9', '16:17', '0:16']);
  printHeader('httest', ` iters=${iters} pairs=${pairs.join(',')}`);
  const soloCache = new Map();
  const solo = (cpu) => {
    if (!soloCache.has(cpu)) {
      const out = execFileSync(process.execPath, [SELF, '--role', 'cpu', '--cpu', '0x' + (1n << BigInt(cpu)).toString(16), '--iters', String(iters)], { encoding: 'utf8' });
      soloCache.set(cpu, parseResult(out).mops);
    }
    return soloCache.get(cpu);
  };
  const rows = [];
  for (const pair of pairs) {
    const [x, y] = pair.split(':').map(Number);
    const a = runPinned('0x' + (1n << BigInt(x)).toString(16), iters);
    const b = runPinned('0x' + (1n << BigInt(y)).toString(16), iters);
    const read = (child) => new Promise((resolve) => {
      let out = '';
      child.stdout.on('data', (d) => { out += d; });
      child.on('exit', () => resolve(parseResult(out).mops));
    });
    const [mx, my] = await Promise.all([read(a), read(b)]);
    const sx = solo(x);
    const sy = solo(y);
    const ratio = (mx / sx + my / sy) / 2;
    rows.push({ pair: `${x}:${y}`, soloX: sx, soloY: sy, bothX: mx, bothY: my, ratio: mean([mx / sx, my / sy]) });
    console.log(`  cpus ${pair.padEnd(6)} solo ${f(sx, 1)} / ${f(sy, 1)} → together ${f(mx, 1)} / ${f(my, 1)} Mops/s ` +
      `= ${f(100 * ratio, 0)} % of solo each ${ratio < 0.8 ? '· SMT siblings (same physical core)' : '· separate physical cores'}`);
  }
  printRow(`HTTEST (${label() || 'topology'})`, rows.map((r) => `${r.pair}:${f(100 * r.ratio, 0)}%`).join(' '),
    { suite: 'httest', rows, solo: [...soloCache.entries()] });
}

// ---- dispatch ------------------------------------------------------------------------------------------------------
const entry = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (!isMainThread && workerData && workerData.kind === 'threads') threadWorker();
else if (!isMainThread && workerData && workerData.kind === 'mem') memBenchWorker();
else if (isMainThread && entry) {
  const suites = {
    single: suiteSingle, threads: suiteThreads, procs: suiteProcs, rawcpu: suiteRawcpu, mem: suiteMem,
    gca: suiteGca, gctrace: suiteGca, hotspot: suiteHotspot, httest: suiteHttest,
  };
  const role = String(opt.role || '');
  const run = role === 'child' ? roleChild : role === 'cpu' ? rawCpuChild : suites[String(opt.suite || 'single')];
  if (!run) { console.error(`unknown --suite ${opt.suite}; one of ${Object.keys(suites).join(', ')}`); process.exitCode = 2; }
  else Promise.resolve(run()).catch((e) => { console.error(e); process.exitCode = 1; });
}
