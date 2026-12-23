// Remote worker for heuristic-clear (fixed ai-arm) states + exact layout counterfactual rollout.
// Speaks the same JSONL protocol as serve_min.mjs so MinPool can use it:
//   first line on stdout: {"ready":true,"n":...,"dims":...,"dataset":...}
//   requests: {"op":"states"} -> {"id","states":[...richState...]}
//             {"op":"state","state":idx} -> {"id","state":{...}}
//             {"state":idx,"layouts":[layout,...]} -> {"id","results":[metrics,...]}
// Each layout evaluation replays the fixed-strategy Match to the state's round and replaces the
// final PREP board with the candidate full layout (selection+positions+directions) before combat.
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CLEAR_VERSION_ID, ClearReplayCache, evaluateLayoutOnState } from './clear_replay.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const v = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  opt[a.slice(2)] = v;
}
if (!opt.serve) { console.error('use --serve'); process.exit(2); }
const DATASETS = {
  'heuristic-clear-abyss': path.resolve(HERE, '../out/heuristic-clear/cleared-states-r5-r13.jsonl'),
  'heuristic-clear-normal': path.resolve(HERE, '../out/heuristic-clear/normal/cleared-states-r5-r13.jsonl'),
  'heuristic-granted': path.resolve(HERE, '../out/heuristic-clear-granted/cleared-states-r5-r13.jsonl'),
  'heuristic-clear-granted': path.resolve(HERE, '../out/heuristic-clear-granted/cleared-states-r5-r13.jsonl'),
};
const dataset = typeof opt.dataset === 'string' ? opt.dataset : 'heuristic-clear-abyss';
const statesPath = typeof opt.states === 'string' ? path.resolve(process.cwd(), opt.states) : DATASETS[dataset];
if (!statesPath || !fs.existsSync(statesPath)) {
  process.stdout.write(JSON.stringify({ error: `clear states file not found: ${statesPath} (dataset ${dataset})` }) + '\n');
  process.exit(3);
}
const onlyRaw = opt.only === undefined || opt.only === true ? '' : String(opt.only);
const onlySet = onlyRaw ? new Set(onlyRaw.split(',').map((x) => Number(x.trim())).filter((x) => Number.isFinite(x))) : null;
const t0 = Date.now();
const all = fs.readFileSync(statesPath, 'utf8').split(/\r?\n/).filter((l) => l.trim()).map((l) => JSON.parse(l));
const trimmed = [];
const KEEP = ['idx', 'seed', 'round', 'version', 'cap', 'stage', 'stageId', 'bossId', 'config', 'difficulty', 'modeId', 'band', 'bandId',
  'strategy', 'strategyId', 'arm', 'focus', 'source', 'usage', 'notForBC', 'state_ref', 'sampledAt', 'sampledBeforeBattle', 'sampledPhase',
  'pieces', 'tiles', 'bonds', 'enemies', 'global', 'enemyCounts', 'dims', 'fixedLayerSnapshot',
  'heuristicLayout', 'heuristicSelected', 'roundResult', 'quality', 'outcome',
  'variant', 'variantKey', 'variantSpec', 'grantTiming'];
for (const s of all) {
  if (onlySet && !onlySet.has(Number(s.idx))) continue;
  const o = {};
  for (const k of KEEP) if (s[k] !== undefined) o[k] = s[k];
  trimmed.push(o);
}
const byIdx = new Map(trimmed.map((s) => [Number(s.idx), s]));
const dims = trimmed[0]?.dims || null;
// One prefix cache per worker process: a state's full replay to its target round is built once and its paused
// Match/PlayerState snapshot is restored before every layout, so a {state, layouts:[...]} batch and later requests
// for the same state only run the target round per layout. Bounded LRU; any anomaly falls back to the full replay.
const cache = new ClearReplayCache({
  maxStates: opt['cache-states'] != null ? Number(opt['cache-states']) : undefined,
  maxLayouts: opt['cache-layouts'] != null ? Number(opt['cache-layouts']) : undefined,
});
process.stdout.write(JSON.stringify({ ready: true, n: trimmed.length, version: CLEAR_VERSION_ID, dims, dataset, difficulty: trimmed[0]?.difficulty || null, loadMs: Date.now() - t0, cacheStates: cache.maxStates, cacheLayouts: cache.maxLayouts }) + '\n');

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let req;
  try { req = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ id: null, error: 'bad json' }) + '\n'); return; }
  try {
    if (req.op === 'quit') { rl.close(); return; }
    if (req.op === 'states') { process.stdout.write(JSON.stringify({ id: req.id, states: trimmed }) + '\n'); return; }
    if (req.op === 'state') {
      const st = byIdx.get(Number(req.state));
      if (!st) throw new Error(`no clear state ${req.state}`);
      process.stdout.write(JSON.stringify({ id: req.id, state: st }) + '\n'); return;
    }
    const st = byIdx.get(Number(req.state));
    if (!st) throw new Error(`no clear state ${req.state}`);
    const layouts = Array.isArray(req.layouts) ? req.layouts : [req.layout];
    const results = layouts.map((layout) => {
      try { return evaluateLayoutOnState(st, layout || [], cache); }
      catch (e) { return { error: String(e && e.stack || e), ok: false, leaks: null, finished: false, state_ref: st.state_ref, seed: st.seed, round: st.round }; }
    });
    process.stdout.write(JSON.stringify({ id: req.id, results }) + '\n');
  } catch (e) {
    process.stdout.write(JSON.stringify({ id: req.id, error: String(e && e.stack || e) }) + '\n');
  }
}).on('close', () => { try { cache.dispose(); } catch { /* ignore */ } process.exit(0); });
