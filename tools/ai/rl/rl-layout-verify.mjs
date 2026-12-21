// tools/ai/rl/rl-layout-verify.mjs — fidelity check for the RL layout env on same-lineup edits.
//
// For states whose recorded board carries no summon: take the human layout, apply a deterministic same-lineup edit to
// the LIVE pre-ready PlayerState through the engine's own g.move (`ps.move`), press Ready and let the engine run the
// real Battle to SETTLE (`m.lastResults`). The RL env (rl-layout-env.mjs) fights the same edited placements from the
// post-Ready state through the preview path. The two must agree: that is the env's whole claim (a layout -> battle
// outcome), for actions that keep the same lineup.
//
// Usage: node tools/ai/rl/rl-layout-verify.mjs [--limit 20]

import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const LIMIT = Number(opt.limit) || 96;

const E = await import('./rl-layout-env.mjs');
const { initEngine, readRecord, buildOpts, replayPrefix, makeStateEnv, rollout, DIRS } = E;
const engine = await initEngine();
const seeds = [1011, 1012, 1018, 1025, 1035, 1036, 1037, 1080];
const rounds = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];

function resultOf(pp) {
  if (!pp) return null;
  const leaked = (pp.leaked || []).filter((l) => l.counted !== false);
  const gains = pp.layerGains && typeof pp.layerGains === 'object' ? pp.layerGains : {};
  return { leaks: leaked.length, killed: pp.killed ?? null, total: pp.total ?? null,
    layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0), damageDealt: pp.damageDealt ?? null };
}

function sameEditPlan(env) {
  // deterministic same-lineup edit: rotate the lowest-uid fielded chess to the next facing; optionally swap the two
  // lowest-uid fielded chess when both tiles are legal for both pieces (a swap never changes the lineup).
  const placed = env.human.placements.slice().sort((a, b) => a.uid - b.uid);
  const plan = { ops: [], final: new Map(placed.map((p) => [p.uid, { row: p.row, col: p.col, dir: p.dir }])) };
  if (placed.length === 0) return plan;
  const a = placed[0];
  const newDir = DIRS[(DIRS.indexOf(a.dir) + 1) % 4];
  plan.ops.push({ kind: 'rot', uid: a.uid, dir: newDir });
  plan.final.get(a.uid).dir = newDir;
  if (placed.length > 1) {
    const b = placed[1];
    const pa = env.pieces.find((p) => p.uid === a.uid), pb = env.pieces.find((p) => p.uid === b.uid);
    const la = plan.final.get(a.uid), lb = plan.final.get(b.uid);
    const legal = (pc, r, c) => pc.tiles.some(([tr, tc]) => tr === r && tc === c);
    if (legal(pa, lb.row, lb.col) && legal(pb, la.row, la.col)) {
      plan.ops.push({ kind: 'swap', a: a.uid, b: b.uid });
      const tmp = { row: la.row, col: la.col };
      la.row = lb.row; la.col = lb.col;
      lb.row = tmp.row; lb.col = tmp.col;
      plan.ops.push({ kind: 'rotB', uid: b.uid, dir: DIRS[(DIRS.indexOf(lb.dir) + 3) % 4] });
      lb.dir = DIRS[(DIRS.indexOf(lb.dir) + 3) % 4];
    }
  }
  return plan;
}

function applyOps(ps, ops) {
  for (const op of ops) {
    let res;
    if (op.kind === 'rot' || op.kind === 'rotB') {
      const loc = ps.find(op.uid);
      const [r, c] = String(loc.key).split(',').map(Number);
      res = ps.move(op.uid, { area: 'board', row: r, col: c }, op.dir);
    } else if (op.kind === 'swap') {
      // move a onto b's tile: board->board swaps; both keep their own facing
      const loc = ps.find(op.a);
      const lb = ps.find(op.b);
      const [r, c] = String(lb.key).split(',').map(Number);
      res = ps.move(op.a, { area: 'board', row: r, col: c }, loc.piece.dir ?? 'RIGHT');
    }
    if (!res || !res.ok) throw new Error(`move op failed ${JSON.stringify(op)}: ${JSON.stringify(res)}`);
  }
}

let n = 0, match = 0, mismatch = 0, skipped = 0, err = 0;
for (const seed of seeds) {
  const rec = readRecord(seed);
  const ctx = buildOpts(seed, rec, engine);
  for (const round of rounds) {
    if (n >= LIMIT) break;
    const readyRow = rec.pathRows.find((r) => r.t === 'g.ready' && r.round === round);
    if (!readyRow) continue;
    const prefix = rec.pathRows.filter((r) => r.round < round || (r.round === round && r.step < readyRow.step));
    // state with tokens: same-lineup moves can lift summons out of range (env keeps them) -> skip
    let hasToken = false;
    {
      const probe = replayPrefix(ctx, prefix, engine);
      hasToken = [...probe.ps.board.values()].some((p) => p.kind === 'token');
      probe.m.dispose(); probe.sched.dispose();
    }
    if (hasToken) { skipped++; continue; }
    try {
      const { env } = makeStateEnv(seed, round, rec, ctx, engine);
      const plan = sameEditPlan(env);
      const envRes = rollout(env, [...plan.final].map(([uid, l]) => ({ uid, ...l })));
      // real arm: fresh replay, same ops through g.move, then Ready, then the engine's own settle
      const A = replayPrefix(ctx, prefix, engine);
      applyOps(A.ps, plan.ops);
      // the live board after the ops must be exactly the env's edited placements
      const live = [...A.ps.board].filter(([, p]) => p.kind === 'chess').map(([k, p]) => `${p.uid}@${k}:${p.dir}`).sort();
      const want = [...plan.final].map(([uid, l]) => `${uid}@${l.row},${l.col}:${l.dir}`).sort();
      if (JSON.stringify(live) !== JSON.stringify(want)) throw new Error(`live board != plan\n live ${live}\n want ${want}`);
      const rr = A.m._handle(A.ps, readyRow.msg);
      if (rr && rr.error) throw new Error(`ready rejected ${rr.error}`);
      let steps = 0;
      while (A.m.phase !== engine.PHASE.SETTLE && A.m.phase !== engine.PHASE.RESULT && !A.m.ended && steps++ < 200000) {
        if (!A.sched.runNext()) break;
      }
      const real = resultOf(A.m.lastResults.get(ctx.pid));
      const ok = real && Math.abs(real.leaks - envRes.leaks) < 1e-9 && (real.killed ?? -1) === (envRes.killed ?? -2)
        && Math.abs((real.damageDealt ?? 0) - (envRes.damageDealt ?? 0)) < 0.5 && Math.abs(real.layerGainSum - envRes.layerGainSum) < 1e-6;
      n++;
      if (ok) match++;
      else {
        mismatch++;
        console.log(`MISMATCH ${seed} R${round}: real leaks=${real && real.leaks} killed=${real && real.killed} dmg=${real && real.damageDealt} gains=${real && real.layerGainSum} | env leaks=${envRes.leaks} killed=${envRes.killed} dmg=${envRes.damageDealt} gains=${envRes.layerGainSum}`);
      }
      env.m.dispose(); env.sched.dispose(); A.m.dispose(); A.sched.dispose();
    } catch (e) {
      err++;
      console.log(`ERROR ${seed} R${round}: ${String(e && e.message || e)}`);
    }
  }
}
console.log(`same-lineup edits verified: match ${match}/${n}, mismatch ${mismatch}, errors ${err}, skipped(token states) ${skipped}`);
