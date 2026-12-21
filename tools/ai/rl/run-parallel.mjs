#!/usr/bin/env node
// tools/ai/rl/run-parallel.mjs — run tools/ai/rl/teacher.mjs as N SEPARATE OS PROCESSES over disjoint seed ranges, then
// merge their JSONL into one seed-ordered file and report throughput.
//
// NOTE (schema v2): teacher.mjs now does this itself (`--procs N` writes one part file per process, merges and writes a
// manifest) and appends every row as its prep closes, so a killed run loses nothing. This script is kept as the older,
// thinner wrapper for the commands already written down in NOTES-*.md; new runs can call teacher.mjs directly:
//   node tools/ai/rl/teacher.mjs --configs coop1:ABYSS --seed 1001 --seeds 6300 --procs 12 --out <dir>/<tag>.jsonl
// It spawns teacher.mjs with `--procs 1`, so each child here is one OS process, as before.
//
// Why processes and not `--jobs`: teacher.mjs's own `--jobs N` spawns worker_threads inside ONE node process. That is
// still one OS process on one scheduler slot and its V8 isolates contend for the same heap/GC pressure. This machine is
// an i9-13900KF (8 P-cores + 16 E-cores / 32 threads): the sweet spot for CPU-bound, memory-hungry matches is 8–12 OS
// processes, each single-threaded (teacher's own default `--jobs 1`), which is what this script does.
//
// Each child gets a contiguous, non-overlapping seed range and writes its own file, so a child that dies only costs its
// own chunk — teacher.mjs buffers the whole export in memory and writes it once at the end, which is exactly the failure
// mode this avoids (see NOTES-abyss-signal.md). The merge re-sorts by (matchSeed, round, seat) and checks that no
// (matchSeed, round, seat) record appears twice, so a range overlap can never pass silently.
//
// Usage:
//   node tools/ai/rl/run-parallel.mjs --configs solo:ABYSS --from 1 --to 300 --procs 10 --outdir tools/ai/rl/out/abyss
//   node tools/ai/rl/run-parallel.mjs --configs solo:HARD  --seeds 150 --seed 1 --procs 6 --tag hard
//   node tools/ai/rl/run-parallel.mjs --configs solo:ABYSS --from 1 --to 300 --procs 1     # single-process baseline
//   node tools/ai/rl/run-parallel.mjs --merge-only --outdir tools/ai/rl/out/abyss --tag abyss
//
//   --configs C    exactly ONE `<solo|coopN>:<DIFFICULTY>` (teacher.mjs supports a list; this script does not, because
//                  one seed range maps to one column of results)
//   --from A       first seed (default 1)          --to B   last seed, inclusive (or use --seeds N)
//   --seeds N      seed count starting at --from/--seed (teacher-compatible; --to wins if both are given)
//   --procs N      number of OS processes, clamped to 1..32 (default 8)
//   --outdir D     output directory (default tools/ai/rl/out)
//   --tag T        file prefix (default: the config with ':' → '-', e.g. solo-ABYSS)
//   --rehearsal N  forwarded to teacher.mjs (default: teacher's own default)
//   --bot ID       forwarded to teacher.mjs
//   --merge-only   skip running, just merge the part files already in --outdir (scanned from the file names, so a
//                  stale manifest cannot mislead it); no throughput is reported, because nothing is timed
//   --wall-seconds S  with --merge-only: restate the wall time the original run printed, so the manifest keeps its
//                  real throughput instead of a rate computed over a 0 s timer
//   --quiet        no per-part progress on stderr
//
// Files written (all inside --outdir):
//   <tag>-part<i>-s<a>-<b>.jsonl   one per process, teacher's own output
//   <tag>-merged.jsonl             all parts concatenated, sorted by (matchSeed, round, seat)
//   logs/<tag>-part<i>-s<a>-<b>.log  that child's stdout (teacher's summary table) + stderr (per-match progress)
//   <tag>-run.json                 manifest: chunks, per-part wall time, merged totals (what the NOTES table cites)

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TEACHER = join(HERE, 'teacher.mjs');
/** A rehearsal candidate's battle is O(100k) steps; 32 children would only add GC pressure to the P-cores. */
const MAX_PROCS = 32;

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const k = a.slice(2);
  // `--merge-only` must be readable as `opt.mergeOnly`; a hyphenated key that silently did not match its flag
  // re-ran the whole range once and overwrote the merged file, so every key is stored under both spellings.
  const camel = k.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[k] = v;
  opt[camel] = v;
}

const num = (v, d) => (v == null || v === true ? d : Number(v));
const configs = String(opt.configs || 'solo:ABYSS');
if (configs.includes(',')) throw new Error(`--configs takes ONE config here (got "${configs}"): one seed range = one column`);
const from = Math.max(0, Math.trunc(num(opt.from ?? opt.seed, 1)));
const to = opt.to != null && opt.to !== true
  ? Math.trunc(Number(opt.to))
  : from + Math.max(1, Math.trunc(num(opt.seeds, 1))) - 1;
if (!(to >= from)) throw new Error(`empty seed range: --from ${from} --to ${to}`);
const outdir = resolve(process.cwd(), typeof opt.outdir === 'string' ? opt.outdir : 'tools/ai/rl/out');
const tag = typeof opt.tag === 'string' ? opt.tag : configs.replace(/[^A-Za-z0-9_.-]+/g, '-');
const quiet = !!opt.quiet;
const mergeOnly = !!opt.mergeOnly;
// `--merge-only` measures nothing, so it reports no throughput unless the run's own wall time is handed back with
// `--wall-seconds` (the value the original run printed) — never a made-up rate from a 0 s timer.
const wallOverride = Number.isFinite(Number(opt.wallSeconds)) && opt.wallSeconds != null && opt.wallSeconds !== true
  ? Number(opt.wallSeconds) : null;
const procs = Math.max(1, Math.min(MAX_PROCS, Math.trunc(num(opt.procs, 8))));

/** The disjoint chunks: contiguous seed ranges, largest first so the last child does not own the long tail. */
function chunks(from, to, n) {
  const total = to - from + 1;
  const count = Math.min(n, total);
  const base = Math.floor(total / count);
  const rem = total % count;
  const out = [];
  let s = from;
  for (let i = 0; i < count; i++) {
    const len = base + (i < rem ? 1 : 0);
    out.push({ i, from: s, to: s + len - 1, seeds: len });
    s += len;
  }
  return out;
}

const parts = chunks(from, to, procs);
const partFile = (p) => join(outdir, `${tag}-part${p.i}-s${p.from}-${p.to}.jsonl`);
const partLog = (p) => join(outdir, 'logs', `${tag}-part${p.i}-s${p.from}-${p.to}.log`);
const mergedFile = join(outdir, `${tag}-merged.jsonl`);
const manifestFile = join(outdir, `${tag}-run.json`);

const say = (s) => { if (!quiet) process.stderr.write(`${s}\n`); };

/** One OS process: teacher.mjs, single-threaded, its own seed range and its own output file. */
function runPart(p) {
  const log = partLog(p);
  const fd = openSync(log, 'w');
  const args = [TEACHER, '--configs', configs, '--seed', String(p.from), '--seeds', String(p.seeds),
    '--procs', '1', '--out', partFile(p)];
  if (opt.rehearsal != null && opt.rehearsal !== true) args.push('--rehearsal', String(opt.rehearsal));
  if (typeof opt.bot === 'string') args.push('--bot', opt.bot);
  const t0 = performance.now();
  return new Promise((done) => {
    // No pipes: the child's stdout and stderr go straight into the log file descriptor. (Piped stdio is also blocked
    // under a confined Windows sandbox, and a file descriptor keeps the child's writes from being buffered in us.)
    const child = spawn(process.execPath, args, { stdio: ['ignore', fd, fd], windowsHide: true });
    child.on('error', (e) => { done({ ok: false, code: -1, error: String(e && e.message), ms: performance.now() - t0 }); });
    child.on('exit', (code, signal) => {
      done({ ok: code === 0, code, signal: signal || null, ms: performance.now() - t0 });
    });
  });
}

/** Matches and per-match wall time the child reported on stderr (teacher prints one line per match with its ms). */
function readLog(log) {
  let text = '';
  try { text = readFileSync(log, 'utf8'); } catch { return { matches: 0, ms: 0, wins: 0, samples: 0, errors: 0, lines: 0 }; }
  let matches = 0;
  let ms = 0;
  let wins = 0;
  let samples = 0;
  let errors = 0;
  for (const line of text.split('\n')) {
    const m = /^(?:coop\d*|solo):\S+ seed \d+: (WIN |loss) rounds \d+ · (\d+) samples · (\d+) ms(?: · (\d+) errors)?/.exec(line);
    if (!m) continue;
    matches += 1;
    if (m[1].trim() === 'WIN') wins += 1;
    samples += Number(m[2]);
    ms += Number(m[3]);
    errors += Number(m[4] || 0);
  }
  return { matches, ms, wins, samples, errors, lines: text.split('\n').length };
}

/** Concatenate the parts, sort by (matchSeed, round, seat), refuse duplicate keys. */
function merge(present) {
  const records = [];
  const seen = new Map();
  const perPart = [];
  for (const p of present) {
    const file = partFile(p);
    if (!existsSync(file)) { perPart.push({ part: p.i, from: p.from, to: p.to, lines: 0, bytes: 0 }); continue; }
    const text = readFileSync(file, 'utf8');
    let lines = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line);
      const key = `${rec.matchSeed}:${rec.round}:${rec.seat}`;
      if (seen.has(key)) throw new Error(`duplicate record ${key} (part ${seen.get(key)} and part ${p.i}): seed ranges overlap`);
      seen.set(key, p.i);
      records.push(rec);
      lines += 1;
    }
    perPart.push({ part: p.i, from: p.from, to: p.to, lines, bytes: text.length });
  }
  records.sort((a, b) => a.matchSeed - b.matchSeed || a.round - b.round || a.seat - b.seat);
  const payload = records.length ? `${records.map((r) => JSON.stringify(r)).join('\n')}\n` : '';
  writeFileSync(mergedFile, payload);
  return { records, perPart, bytes: payload.length };
}

/**
 * `--merge-only`: the chunks are the `<tag>-part*` files actually on disk (the file names carry the ranges), so a
 * re-merge never depends on a manifest that a previous run may have rewritten. The union is checked for coverage:
 * a hole in `from..to` is reported, and an overlap is caught by merge()'s duplicate-key check.
 */
function partsFromDisk() {
  const found = [];
  for (const name of existsSync(outdir) ? readdirSync(outdir) : []) {
    const m = new RegExp(`^${tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-part(\\d+)-s(\\d+)-(\\d+)\\.jsonl$`).exec(name);
    if (m) found.push({ i: Number(m[1]), from: Number(m[2]), to: Number(m[3]) });
  }
  found.sort((a, b) => a.from - b.from);
  if (!found.length) throw new Error(`--merge-only: no ${tag}-part*.jsonl in ${outdir}`);
  const lo = found[0].from;
  const hi = found[found.length - 1].to;
  let expect = lo;
  for (const p of found) {
    if (p.from !== expect) say(`${tag}: WARNING seed coverage gap or overlap at ${expect}..${p.from - 1} (part ${p.i})`);
    expect = p.to + 1;
  }
  say(`${tag}: merging ${found.length} part file(s), seeds ${lo}..${hi} (${found.reduce((s, p) => s + p.to - p.from + 1, 0)} seeds)`);
  return found.map((p) => ({ ...p, log: readLog(partLog(p)) }));
}

const started = performance.now();
const partsOut = [];
if (!mergeOnly) {
  mkdirSync(join(outdir, 'logs'), { recursive: true });
  say(`${tag}: ${configs} seeds ${from}..${to} (${to - from + 1} matches) as ${parts.length} OS process(es) → ${outdir}`);
  await Promise.all(parts.map(async (p) => {
    const r = await runPart(p);
    const rec = { ...p, ...r, log: readLog(partLog(p)) };
    partsOut[p.i] = rec;
    say(`${tag}: part ${p.i} seeds ${p.from}..${p.to} ${r.ok ? 'done' : `FAILED (exit ${r.code}${r.signal ? ` ${r.signal}` : ''}${r.error ? ` ${r.error}` : ''})`}`
      + ` · ${rec.log.matches} matches · ${(r.ms / 1000).toFixed(1)} s process · ${(rec.log.ms / 1000).toFixed(1)} s in matches`);
  }));
}
const wall = (performance.now() - started) / 1000;

const present = mergeOnly
  ? partsFromDisk()
  : partsOut.filter(Boolean);
const failed = present.filter((p) => p.ok === false);
if (failed.length) {
  say(`${tag}: ${failed.length} part(s) failed; merging what exists (rerun the failed ranges)`);
}
const merged = merge(present);
const matches = present.reduce((s, p) => s + (p.log ? p.log.matches : 0), 0);
const busy = present.reduce((s, p) => s + (p.log ? p.log.ms : 0), 0);
const wins = present.reduce((s, p) => s + (p.log ? p.log.wins : 0), 0);
const errorsN = present.reduce((s, p) => s + (p.log ? p.log.errors : 0), 0);
const matchSeeds = new Set(merged.records.map((r) => r.matchSeed));
const wallReported = mergeOnly ? wallOverride : wall;
// how many processes the run really used: the part files found on disk in merge-only mode (not the --procs default)
const procsReported = mergeOnly ? present.length : parts.length;
const timingSource = mergeOnly ? (wallOverride == null ? 'none (merge-only)' : 'override') : 'measured';
const manifest = {
  config: configs, tag, outdir, from, to, procs: procsReported, mergeOnly,
  wallSeconds: wallReported == null ? null : Number(wallReported.toFixed(3)),
  timingSource,
  matchesSeenInLogs: matches, distinctMatchSeeds: matchSeeds.size, wins, errors: errorsN,
  records: merged.records.length, mergedBytes: merged.bytes, busyMatchSeconds: Number((busy / 1000).toFixed(1)),
  matchesPerSecondWall: wallReported > 0 ? Number((matches / wallReported).toFixed(3)) : null,
  efficiency: wallReported > 0 && procsReported ? Number(((busy / 1000) / (wallReported * procsReported)).toFixed(3)) : null,
  parts: present.map((p) => ({ part: p.part ?? p.i, from: p.from, to: p.to, ok: p.ok ?? null, wallSeconds: p.ms != null ? Number((p.ms / 1000).toFixed(2)) : null,
    matches: p.log?.matches ?? null, matchesPerSecondWall: p.ms ? Number((p.log.matches / (p.ms / 1000)).toFixed(3)) : null,
    wins: p.log?.wins ?? null, records: merged.perPart.find((x) => x.part === (p.part ?? p.i))?.lines ?? null })),
};
mkdirSync(outdir, { recursive: true });
writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);

const f1 = (x) => (x == null ? 'n/a' : x.toFixed(1));
console.log(`run-parallel: ${tag} · ${configs} seeds ${from}..${to} · ${procsReported} process(es)${mergeOnly ? ' · merge-only' : ''}`);
console.log(`| quantity | value |`);
console.log(`|---|---|`);
const wallText = wallReported == null
  ? "n/a (merge-only; pass --wall-seconds to restate the run's)"
  : `${f1(wallReported)} s`;
console.log(`| wall time | ${wallText} |`);
console.log(`| matches | ${matches} (${matchSeeds.size} distinct matchSeed, ${wins} won, ${errorsN} reported errors) |`);
console.log(`| throughput (aggregate) | ${manifest.matchesPerSecondWall ?? 'n/a'} matches/s over ${procsReported} proc(s) → ${f1(manifest.matchesPerSecondWall ? manifest.matchesPerSecondWall / procsReported : null)} matches/s per proc (effective) |`);
console.log(`| busy match time | ${f1(busy / 1000)} s in ${matches} matches → ${f1(matches ? (busy / 1000) / matches : null)} s/match, efficiency ${manifest.efficiency ?? 'n/a'} |`);
console.log(`| records | ${merged.records.length} lines, ${merged.bytes} B → ${mergedFile} |`);
console.log(`| manifest | ${manifestFile} (timing: ${timingSource}) |`);
if (failed.length) process.exitCode = 1;
