// Local counterfactual worker: same squad/layers/items/round (1011 R10), changed enemy wave and/or map.
// Not a training env; used only for zero-shot generalisation probes of a saved layout_min policy.
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { initEngine, readRecord, buildOpts, makeStateEnv, rollout, VERSION } from '../rl-layout-env.mjs';
import { richState, TILES } from './serve_min.mjs';

const BASE_SEED = 1011;
const SOURCE_SEED = 1036; // at R10 shares stage act3autochess_m06 with 1018 but has a different enemy wave from 1011
const ROUND = 10;

function liveMap(env) {
  const m = new Map();
  for (const [, p] of env.ps.board) if (p.kind === 'chess') m.set(p.uid, p);
  for (const zone of [env.ps.hand, env.ps.temp]) for (const p of zone) if (p && p.kind === 'chess') m.set(p.uid, p);
  return m;
}

function recomputeTiles(env) {
  env.ps.invalidateDeployMap();
  const live = liveMap(env);
  for (const pc of env.pieces) {
    const p = live.get(pc.uid);
    pc.tiles = [];
    if (!p) continue;
    for (const [r, c] of TILES) {
      try { if (env.ps._legal(p, r, c)) pc.tiles.push([r, c]); } catch { /* not legal */ }
    }
  }
  env.tokens = [];
}

function makeEnv(E, seed) {
  const rec = readRecord(seed);
  const ctx = buildOpts(seed, rec, E);
  return makeStateEnv(seed, ROUND, rec, ctx, E).env;
}

async function main() {
  const E = await initEngine();
  const srcEnv = makeEnv(E, SOURCE_SEED);
  const srcStageId = srcEnv.m.stageId;
  const srcWave = structuredClone(srcEnv.m.wave);
  const defs = [
    { name: 'original', enemy: false, map: false, label: '原图 m10 + 原敌人 1011' },
    { name: 'enemy_only', enemy: true, map: false, label: '原图 m10 + 换敌人 1036' },
    { name: 'map_only', enemy: false, map: true, label: '换图 m06 + 原敌人 1011' },
    { name: 'both', enemy: true, map: true, label: '换图 m06 + 换敌人 1036' },
  ];
  const variants = new Map();
  const states = [];
  for (const d of defs) {
    const env = makeEnv(E, BASE_SEED);
    const wave = structuredClone(env.m.wave);
    if (d.enemy) {
      wave.spawns = structuredClone(srcWave.spawns);
      // Keep the original map's routes for enemy-only; with both changed, use the target stage's routes.
      if (d.map) wave.routes = structuredClone(srcWave.routes);
      env.m.wave = wave;
    }
    if (d.map) {
      env.m.wave = env.m.wave || wave;
      env.m.wave.routes = structuredClone(srcWave.routes);
      env.m.stageId = srcStageId;
      env.m.stage = env.gd.stage(srcStageId);
      recomputeTiles(env);
    }
    variants.set(d.name, { ...d, env });
    const st = richState(env, E);
    states.push({ ...st, variant: d.name, label: d.label, origStageId: 'act3autochess_m10', variantStageId: env.m.stageId });
  }
  const ready = { ready: true, version: VERSION, n: states.length, variants: defs.map((d) => d.name), sourceSeed: SOURCE_SEED, targetStageId: srcStageId };
  process.stdout.write(JSON.stringify(ready) + '\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req; try { req = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ id: null, error: 'bad json' }) + '\n'); return; }
    try {
      if (req.op === 'quit') { rl.close(); return; }
      if (req.op === 'states') { process.stdout.write(JSON.stringify({ id: req.id, states }) + '\n'); return; }
      const v = variants.get(req.variant); if (!v) throw new Error(`no variant ${req.variant}`);
      const layouts = Array.isArray(req.layouts) ? req.layouts : [req.layout];
      const results = layouts.map((layout) => rollout(v.env, layout || []));
      process.stdout.write(JSON.stringify({ id: req.id, results }) + '\n');
    } catch (e) { process.stdout.write(JSON.stringify({ id: req.id, error: String(e && e.stack || e) }) + '\n'); }
  }).on('close', () => { for (const v of variants.values()) { try { v.env.m.dispose(); v.env.sched.dispose(); } catch { /* ignore */ } } try { srcEnv.m.dispose(); srcEnv.sched.dispose(); } catch { /* ignore */ } process.exit(0); });
}
main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
