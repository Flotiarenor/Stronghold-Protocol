// tools/ai/rl/rl-layout-funcbench.mjs — same-process A/B of the stat getter / recalc micro-optimizations.
//
// Alternates the current Unit.prototype._recalc, Unit.prototype get canAct and SkillRuntime.prototype get spCost with
// their pre-change implementations (assigned to the prototypes at run time; engine files are not touched) on the same
// five scenarios as rl-layout-stepbench.mjs. Measures the combined effect of the `_recalc` accessor inlining +
// `canAct` inline + `spCost` cache. (The ai.js spread is a module-local binding and is not patchable here; it is
// measured by rl-layout-profile.mjs phases.)
//
// Usage: node tools/ai/rl/rl-layout-funcbench.mjs [--rounds 15] [--tag name]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { Battle } from '../../../server/sim/Battle.js';
import { Unit, frameInterval } from '../../../server/sim/units.js';
import { SkillRuntime } from '../../../server/sim/skills.js';
import { aggregateMods } from '../../../server/sim/buffs.js';
import { ASPD_MIN, ASPD_MAX } from '../../../server/sim/constants.js';
import { getDefaultSource, spawnsFromTemplate } from '../../../server/sim/simdata.js';
import { initEngine, readRecord, buildOpts, makeStateEnv, buildBoard } from './rl-layout-env.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
}
const ROUNDS = Number(opt.rounds) || 15;

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const EMPTY = Object.freeze({});
const NO_MUL = Object.freeze({ atk: 1, def: 1, hp: 1 });
const fin = (v, d) => (Number.isFinite(v) ? v : d);

/** The pre-change `_recalc` (closure accessors a()/m() over the aggregated mods). */
function origRecalc() {
  const prevMax = this._s ? this._s.maxHp : this.base.maxHp;
  const { add, mul, flags, shield, permRangeExtend } = aggregateMods(this.buffs);
  const a = (k) => add[k] ?? 0;
  const m = (k) => mul[k] ?? 1;
  const b = this.base;
  const cm = this.cultMul || NO_MUL;
  const bHp = fin(b.maxHp, 1) > 0 ? fin(b.maxHp, 1) : 1;
  const maxHp = Math.max(1, fin((bHp + a('hpFlat')) * Math.max(0, 1 + a('hpPct')) * m('hpMul') * cm.hp, bHp));
  const atk = Math.max(0, fin(((b.atk + a('atkFlat')) * Math.max(0, 1 + a('atkPct')) + a('atkFinal')) * m('atkMul') * cm.atk, fin(b.atk, 0)));
  const def = Math.max(0, fin((b.def + a('defFlat')) * Math.max(0, 1 + a('defPct')) * m('defMul') * cm.def, fin(b.def, 0)));
  const res = clamp(fin((b.res + a('resFlat')) * m('resMul'), fin(b.res, 0)), 0, 100);
  const aspd = clamp(fin((b.aspd + a('aspd')) * m('aspdMul'), 100), ASPD_MIN, ASPD_MAX);
  const bBat = fin(b.bat, 1) > 0 ? fin(b.bat, 1) : 1;
  const bat = fin(bBat * Math.max(0.1, 1 + a('batPct')), bBat);
  const s = {
    maxHp, atk, def, res, aspd, bat,
    interval: frameInterval((bat * 100) / aspd),
    intervalExact: (bat * 100) / aspd,
    blockCnt: Math.max(0, fin(Math.round(b.blockCnt + a('blockCnt')), 0)),
    moveSpeed: Math.max(this.mem.moveSpeedFloor ?? 0, fin((b.moveSpeed + a('moveFlat')) * m('moveMul'), fin(b.moveSpeed, 0))),
    rangeExtend: Math.max(0, Math.round(a('rangeExtend'))),
    blockRadiusScale: Math.max(0, fin(a('blockRadiusScale'), 0)),
    baseRangeExtend: Math.max(0, fin(Math.round(permRangeExtend), 0)),
    massLevel: Math.max(0, fin(fin(b.massLevel, 0) + a('massFlat'), 0)),
    maxTargets: a('maxTargets'),
    taunt: (Number.isFinite(b.tauntLevel) ? b.tauntLevel : 0) + a('taunt') + (flags.taunt === true ? 1 : 0),
    dodgePhys: clamp(a('dodgePhys'), 0, 1),
    dodgeArts: clamp(a('dodgeArts'), 0, 1),
    defIgnoreFlat: a('defIgnoreFlat'),
    defIgnorePct: clamp(a('defIgnorePct'), 0, 1),
    resIgnoreFlat: a('resIgnoreFlat'),
    resIgnorePct: clamp(a('resIgnorePct'), 0, 1),
    dmgDealtMul: m('dmgDealtMul'),
    physDealtMul: m('physDealtMul'),
    artsDealtMul: m('artsDealtMul'),
    dmgTakenMul: m('dmgTakenMul'),
    physTakenMul: m('physTakenMul'),
    artsAttackAddition: a('artsAttackAddition'),
    artsTakenMul: m('artsTakenMul'),
    trueTakenMul: m('trueTakenMul'),
    elemTakenMul: m('elemTakenMul'),
    elementalTakenMul: m('elementalTakenMul'),
    healingDealtMul: m('healingDealtMul'),
    healingTakenMul: m('healingTakenMul'),
    atkScaleMul: m('atkScaleMul'),
    spRecovery: Math.max(0, fin((b.spRecovery + a('spRecoveryFlat')) * m('spRecoveryMul'), 0)),
    spCostFlat: a('spCostFlat'),
    redeployMul: m('redeployMul'),
    costMul: m('costMul'),
    hpRegen: fin((b.hpRecoveryPerSec + a('hpRegen') + a('hpRegenRatio') * maxHp) * m('hpRegenMul'), 0),
    shield,
    flags: flags || EMPTY,
  };
  s.flags.stun = !!(flags.stun || flags.freeze || flags.sleep || flags.levitate || flags.exile || flags.nightmare);
  if (!this._s || Math.abs(this._s.interval - s.interval) > 1e-9) this._rateDirty = true;
  this._s = s;
  this._flyS = null;
  this._dirty = false;
  if (this.alive && prevMax > 0 && Math.abs(prevMax - maxHp) > 1e-9) {
    this.hp = clamp(fin(this.hp * (maxHp / prevMax), maxHp), 0, maxHp);
  }
}
function origCanAct() { return this.alive && this.deployed && !this.hidden && !this.s.flags.stun; }
function origSpCost() {
  const c = Math.floor(this.baseSpCost * this.spCostMul + (this.unit.s ? this.unit.s.spCostFlat : 0));
  return Number.isFinite(c) ? Math.max(0, c) : this.baseSpCost;
}
const NEW = {
  canAct: Object.getOwnPropertyDescriptor(Unit.prototype, 'canAct'),
  spCost: Object.getOwnPropertyDescriptor(SkillRuntime.prototype, 'spCost'),
  recalc: Unit.prototype._recalc,
};
function installOld() {
  Object.defineProperty(Unit.prototype, 'canAct', { get: origCanAct, configurable: true });
  Object.defineProperty(SkillRuntime.prototype, 'spCost', { get: origSpCost, configurable: true });
  Unit.prototype._recalc = origRecalc;
}
function installNew() {
  Object.defineProperty(Unit.prototype, 'canAct', NEW.canAct);
  Object.defineProperty(SkillRuntime.prototype, 'spCost', NEW.spCost);
  Unit.prototype._recalc = NEW.recalc;
}

const quiet = { error() {}, warn() {} };
const LINEUP = [
  ['chess_char_1_02_a', 9, 7], ['chess_char_2_09_a', 9, 4], ['chess_char_4_09_a', 12, 5], ['chess_char_3_08_a', 12, 7],
  ['chess_char_1_01_a', 10, 4], ['chess_char_1_03_a', 11, 4], ['chess_char_2_02_a', 12, 4], ['chess_char_2_14_a', 10, 5],
  ['chess_char_5_12_a', 11, 5], ['chess_char_6_13_a', 9, 8],
];
function fixedBattle(spawns, routes, timeLimit, seed) {
  return new Battle({
    seed, kind: 'normal', stageId: 'act2autochess_m01', routes, spawns, timeLimit, logger: quiet, quiet: true,
    players: [{ playerId: 'p', units: LINEUP.map(([chessId, row, col], i) => ({ uid: i + 1, kind: 'chess', chessId, row, col, abs: true })) }],
  });
}
const ds = getDefaultSource();
const scenarios = [];
{
  const tpl = ds.getWave('act1autochess_h05');
  const { routes, spawns, maxPlayTime } = spawnsFromTemplate(tpl, { mods: { hpMul: 3 } });
  scenarios.push({ name: 'perf-h05-wave', make: (i) => fixedBattle(spawns, routes, maxPlayTime, i + 1), n: 3 });
  const { routes: r2 } = spawnsFromTemplate(tpl);
  const keys = ['enemy_1422_lrsldr', 'enemy_1427_lrnazg', 'enemy_1005_yokai', 'enemy_1042_frostd', 'enemy_1425_lrcmra', 'enemy_1040_bombd'];
  const sp2 = [];
  for (let i = 0; i < 70; i++) sp2.push({ time: (i % 10) * 0.2, enemyKey: keys[i % keys.length], routeIndex: i % r2.length, mods: { hpMul: 10 } });
  scenarios.push({ name: 'perf-70-alive', make: (i) => { const b = fixedBattle(sp2, r2, 60, i + 1); b._dbgTimeCap = 40; return b; }, n: 3 });
}
{
  const E = await initEngine();
  const recCache = new Map();
  for (const [seed, round] of [[1011, 10], [1037, 10], [1080, 13]]) {
    if (!recCache.has(seed)) { const rec = readRecord(seed); recCache.set(seed, { rec, ctx: buildOpts(seed, rec, E) }); }
    const { rec, ctx } = recCache.get(seed);
    const { env } = makeStateEnv(seed, round, rec, ctx, E);
    const human = env.human.placements;
    scenarios.push({ name: `rl-${seed}-R${round}`, n: 3, make: () => { const board = buildBoard(env, human); const opts = env.m._normalOpts(env.ps, { preview: true, board }); return env.m.newBattle(opts, { preview: true }); } });
    scenarios._envs = scenarios._envs || []; scenarios._envs.push(env);
  }
}
function runBattle(b) {
  let steps = 0;
  while (!b.finished && steps < 100000 && (!b._dbgTimeCap || b.time < b._dbgTimeCap)) { b.step(); steps++; }
  if (!b.finished) b.forceEnd('timeout');
  return steps;
}
const med = (a) => { const s = a.slice().sort((x, y) => x - y); return s[Math.floor((s.length - 1) / 2)]; };
const report = [];
for (const sc of scenarios) {
  for (let i = 0; i < 2; i++) { installNew(); runBattle(sc.make(0)); installOld(); runBattle(sc.make(0)); }
  const rn = [], ro = [];
  for (let r = 0; r < ROUNDS; r++) {
    const order = r % 2 === 0 ? [['new', installNew], ['old', installOld]] : [['old', installOld], ['new', installNew]];
    for (const [tag, install] of order) {
      install();
      let ms = 0, steps = 0;
      for (let k = 0; k < sc.n; k++) { const b = sc.make(k); const t0 = performance.now(); steps += runBattle(b); ms += performance.now() - t0; }
      (tag === 'new' ? rn : ro).push(ms / steps);
    }
  }
  const n = med(rn) * 1000, o = med(ro) * 1000;
  report.push({ name: sc.name, newUsPerStep: n, origUsPerStep: o, gainPct: 100 * (1 - n / o) });
  console.log(`${sc.name.padEnd(16)} micro-new ${n.toFixed(2)} µs/step · micro-old ${o.toFixed(2)} µs/step · gain ${(100 * (1 - n / o)).toFixed(1)}%`);
}
installNew();
const avgGain = report.reduce((s, r) => s + r.gainPct, 0) / report.length;
console.log(`mean gain over scenarios: ${avgGain.toFixed(1)}%`);
fs.writeFileSync(path.join(HERE, 'out', 'rl-layout', `profile-funcbench-${typeof opt.tag === 'string' ? opt.tag : 'current'}.json`),
  JSON.stringify({ generatedAt: new Date().toISOString(), rounds: ROUNDS, report, meanGainPct: avgGain }, null, 1));
for (const e of scenarios._envs || []) { try { e.m.dispose(); e.sched.dispose(); } catch { /* ignore */ } }
