// Local-only minimal layout snapshot + exact rollout worker (not tracked).
// Base state is the tracked exact act3 replay env; this adds only the compact input schema for the first policy.
// Run: node .dsh/layout-policy/env/serve_min.mjs --serve --only 0 --seeds 1011 --rounds 13
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  initEngine, readRecord, buildOpts, makeStateEnv, rollout, VERSION,
} from '../rl-layout-env.mjs';
import { pieceBonds } from '../../../../server/match/bondsMeta.js';
import { quantifyOperator, readData as readOperatorQuantData } from './operator_quantify.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TARGET_BONDS = ['lethaniaShip', 'preciShip', 'arcaneShip', 'visiShip'];
// Raw reward points of member-count tiers (index = tier-1). Base activation tiers carry 0; only the explicit
// upgrade milestones are paid. Lethania 6 is 300, precision 3 is 1000, arcane 3 is 800 (+1200 vs stealth).
const BOND_TIER_VALUE = {
  lethaniaShip: [0.0, 300.0], // 6 members = big-section chance/ASPD/summon cap
  preciShip: [0.0, 1000.0],   // 3 members = ALL ranged + 30% DEF/RES penetration
  arcaneShip: [0.0, 800.0],   // 3 members = low-HP amp + stacking RES shred (cap up to -100) + stealth reveal
  visiShip: [0.0, 0.0],
};
const STEALTH_ARCANE_BONUS = 1200.0;
const TILES = [];
for (let r = 9; r <= 12; r++) for (let c = 2; c <= 10; c++) TILES.push([r, c]);
function num(v, d = 0) { const x = Number(v); return Number.isFinite(x) ? x : d; }
function nextGap(cur, list) {
  const xs = (Array.isArray(list) ? list : []).map(Number).filter(Number.isFinite).sort((a, b) => a - b);
  const x = xs.find((v) => v > cur);
  return x == null ? 0 : x - cur;
}
function mean(xs) { return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0; }
const DIR_D = { UP: [-1, 0], RIGHT: [0, 1], DOWN: [1, 0], LEFT: [0, -1] };
const ENEMY_VOCAB = 1024;
const ENEMY_DIM = 42;
const ENEMY_QUANT = JSON.parse(fs.readFileSync(path.join(HERE, 'enemy_quant_features.json'), 'utf8')).enemies;
const OPERATOR_QUANT = JSON.parse(fs.readFileSync(path.join(HERE, 'operator_quant_features.json'), 'utf8')).operators;
const MAP_QUANT = JSON.parse(fs.readFileSync(path.join(HERE, 'map_quant_features.json'), 'utf8')).stages;
let OPERATOR_QUANT_RAW = null;
const CHOSEN_QUANT_CACHE = new Map();

/** Quantifier features for the skill actually selected by the recorded loadout. */
function chosenOperatorQuant(row, skillIndex) {
  const chosen = Array.isArray(row.skills) ? row.skills[skillIndex] : null;
  if (!chosen || !chosen.skillId) return null;
  const key = `${row.chessId || row.id || ''}|${skillIndex}|${chosen.skillId}`;
  if (CHOSEN_QUANT_CACHE.has(key)) return CHOSEN_QUANT_CACHE.get(key);
  if (!OPERATOR_QUANT_RAW) OPERATOR_QUANT_RAW = readOperatorQuantData();
  let out = null;
  try {
    const q = quantifyOperator({ ...row, skill: chosen }, OPERATOR_QUANT_RAW.garrisons);
    const s = q.selectedSkill || {};
    const dt = Array.isArray(s.damageTypes) ? s.damageTypes : [];
    const ctrl = Array.isArray(s.control) ? s.control : [];
    const ctrlDur = ctrl.reduce((mx, c) => Math.max(mx, num(c.durationSec)), 0);
    out = {
      hasDamageSkill: s.skillKind === 'damage' ? 1 : 0,
      hasHealSkill: s.skillKind === 'heal' ? 1 : 0,
      phys: dt.includes('phys') ? 1 : 0,
      arts: dt.includes('arts') ? 1 : 0,
      true: dt.includes('true') ? 1 : 0,
      burst: num(s.burstCoefTotal),
      skillDps: num(s.skillDpsTotal ?? s.skillDps),
      targetModeCode: num(s.targetModeCode),
      hitsPerTarget: num(s.hitsPerTarget),
      hasControl: ctrl.length || (Array.isArray(s.controlFlags) && s.controlFlags.length) ? 1 : 0,
      maxControlDurationSec: num(s.maxControlDurationSec, ctrlDur),
      partial: s.status === 'exact' ? 0 : 1,
    };
  } catch { out = null; }
  CHOSEN_QUANT_CACHE.set(key, out);
  return out;
}

const TILE_INDEX = new Map(TILES.map(([r, c], i) => [`${r},${c}`, i]));
const CHARGE_THREAT_MUL = new Map([
  ['enemy_1072_dlancer', 1.5], // 萨卡兹穿刺手
  ['enemy_1309_mhboar_2', 1.5], // 狂暴凶豕兽
  ['enemy_1413_mmstck', 1.5], // 赏金猎人“骑士”
]);
const INFECTION_THREAT_MUL = 1.44; // ATK+20%, ASPD+20 flat at base 100
const SPEEDUP_THREAT_MUL = 1.1; // heuristic arrival/overlap pressure
const ELITE_MELEE_THREAT_MUL = 1.15;
const CANNON_TILE_RISK = 25;

/** Add the current-field salt-cannon 3x3 landing risk. Other quadrants are filtered by the 36-tile domain. */
function addCannonRisk(env, out) {
  for (const d of env.m.stage?.devices || []) {
    if (d.role !== 'cannon' || d.active === false || d.hidden) continue;
    const dv = DIR_D[String(d.dir || '').toUpperCase()];
    const distance = num(d.cannon?.distance, 0);
    const pos = d.pos || [d.row, d.col];
    if (!dv || !(distance > 0) || pos == null) continue;
    const tr = num(pos[0]) + dv[0] * distance;
    const tc = num(pos[1]) + dv[1] * distance;
    if (!TILE_INDEX.has(`${tr},${tc}`)) continue;
    for (let i = 0; i < 36; i++) {
      const [r, c] = TILES[i];
      if (Math.abs(r - tr) <= 1 && Math.abs(c - tc) <= 1) out[i] += CANNON_TILE_RISK;
    }
  }
}

/**
 * Per-enemy path wave: red gate 100 -> blue exit 0 linearly along that enemy's actual path.
 * Melee contributes only on its path. Ranged coverage is binary (no distance falloff):
 * ordinary range is a full-strength footprint, aligned attacks cover the whole constrained row/column.
 * Terrain/path state is then applied per enemy group: infection/active-originium is 1.44x and persists;
 * speedup is a persistent 1.1x heuristic; mire layers are event-driven from actual move speed, weight>=3
 * gains 2 layers per trigger, and layers clear on leaving mire. Charge/contact kits get 1.5x and other
 * elite melee get 1.15x. Each enemy group contributes once per tile (max over its path positions), then
 * fields are weighted by count * effective base DPS * archetype multiplier. No secondary red/blue
 * normalization is applied.
 */
function waveDanger(env, E, stageMap, waveId) {
  const out = new Array(36).fill(0);
  const overlay = stageMap?.waves?.[waveId];
  if (!overlay) { addCannonRisk(env, out); return out; }
  const routes = new Map();
  for (const p of overlay.routePaths || []) {
    if (p.pathKnown && Array.isArray(p.tiles) && p.tiles.length) routes.set(`${p.source}:${p.index}`, p.tiles);
  }
  const acc = new Array(36).fill(0);
  let denom = 0;
  for (const sp of env.m.wave?.spawns || []) {
    const path = routes.get(`routes:${sp.routeIndex}`);
    if (!path) continue;
    const er = E.DATA.enemies?.[sp.enemyKey] || {};
    const st = er.stats || {};
    const mods = sp.mods || {};
    const q = ENEMY_QUANT[sp.enemyKey] || null;
    const atk = num(st.atk) * num(mods.atkMul, 1);
    const bat = Math.max(0.1, num(st.bat, 1));
    const dps = atk * (num(st.aspd, 100) / 100) / bat;
    const archetypeMul = CHARGE_THREAT_MUL.get(sp.enemyKey)
      || (er.rank === 'ELITE' && er.applyWay === 'MELEE' ? ELITE_MELEE_THREAT_MUL : 1.0);
    const weight = Math.max(0, num(sp.count, 1)) * dps * archetypeMul;
    if (!(weight > 0)) continue;
    const dist = [0];
    for (let i = 1; i < path.length; i++) {
      dist.push(dist[i - 1] + Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]));
    }
    const total = dist[dist.length - 1] || 1;
    const baseAspd = Math.max(1, num(st.aspd, 100));
    const baseSpeed = Math.max(0.05, num(st.moveSpeed, 1) * num(mods.speedMul, 1));
    const mirePer = num(st.massLevel, 0) >= 3 ? 2 : 1;
    const isFlying = !!(sp.preview?.fly || er.isFlyEnemy);
    const pathStrength = new Array(path.length).fill(0);
    let elapsed = 0;
    let mireLayers = 0;
    let mireNextSec = 0;
    let infectionUntil = -Infinity;
    let speedupActive = false;
    let prevMire = false;
    for (let j = 0; j < path.length; j++) {
      const [pr, pc] = path[j];
      const fl = stageMap?.tiles?.[`${pr},${pc}`] || {};
      const isMire = !isFlying && !!fl.mire;
      if (!isFlying && fl.infection) infectionUntil = Math.max(infectionUntil, elapsed + 300);
      if (!isFlying && fl.speedup) speedupActive = true;
      const stepDist = j + 1 < path.length
        ? Math.hypot(path[j + 1][0] - pr, path[j + 1][1] - pc)
        : (j > 0 ? Math.hypot(pr - path[j - 1][0], pc - path[j - 1][1]) : 1);
      const speedBase = baseSpeed * (speedupActive ? 1.5 : 1);
      let mireDpsMul = 1;
      if (isMire) {
        if (!prevMire) {
          mireLayers = 0;
          mireNextSec = 1;
          mireLayers = Math.min(10, mireLayers + mirePer); // entry trigger
        }
        let rem = stepDist;
        let dwellTotal = 0;
        let layerIntegral = 0;
        while (rem > 1e-9 && stepDist > 0) {
          const moveMul = Math.max(0.05, 1 - 0.05 * mireLayers);
          const speed = Math.max(0.05, speedBase * moveMul);
          const dt = Math.min(rem / speed, mireNextSec);
          layerIntegral += mireLayers * dt;
          dwellTotal += dt;
          rem -= speed * dt;
          mireNextSec -= dt;
          elapsed += dt;
          if (mireNextSec <= 1e-9) {
            mireLayers = Math.min(10, mireLayers + mirePer);
            mireNextSec = 1;
          }
        }
        const avgLayers = dwellTotal > 0 ? layerIntegral / dwellTotal : mireLayers;
        mireDpsMul = Math.max(0.05, (baseAspd - 5 * avgLayers) / baseAspd);
      } else {
        mireLayers = 0;
        mireNextSec = 0;
        elapsed += stepDist / Math.max(0.05, speedBase);
      }
      let terrainDpsMul = mireDpsMul;
      if (infectionUntil > elapsed - 1e-9) terrainDpsMul *= INFECTION_THREAT_MUL;
      if (speedupActive) terrainDpsMul *= SPEEDUP_THREAT_MUL;
      pathStrength[j] = 100 * (1 - dist[j] / total) * terrainDpsMul;
      prevMire = isMire;
    }
    const aligned = !!q?.alignedOnly;
    const hasAoe = !!q?.hasAoe;
    const aoeR = num(q?.aoeRadius);
    const rangeR = num(st.rangeRadius);
    const isRanged = er.applyWay === 'RANGED' || er.applyWay === 'ALL' || rangeR > 0 || aligned || hasAoe;
    const field = new Array(36).fill(0);
    for (let ti = 0; ti < 36; ti++) {
      const [tr, tc] = TILES[ti];
      let best = 0;
      for (let j = 0; j < path.length; j++) {
        const val = pathStrength[j];
        if (val <= 0) continue;
        const dr = Math.abs(path[j][0] - tr);
        const dc = Math.abs(path[j][1] - tc);
        const d = Math.hypot(dr, dc);
        let k = 0;
        if (dr === 0 && dc === 0) k = 1;
        else if (isRanged) {
          if (aligned && (dr === 0 || dc === 0)) {
            const lineDist = dr === 0 ? dc : dr;
            if (rangeR <= 0 || lineDist <= rangeR) k = 1;
          }
          if (hasAoe && aoeR > 0 && d <= aoeR) k = 1;
          if (!aligned && rangeR > 0 && d <= rangeR) k = 1;
        }
        if (val * k > best) best = val * k;
      }
      field[ti] = best;
    }
    for (let i = 0; i < 36; i++) acc[i] += weight * field[i];
    denom += weight;
  }
  if (denom > 0) for (let i = 0; i < 36; i++) out[i] = acc[i] / denom;
  addCannonRisk(env, out);
  return out;
}

function enemyHash(key) {
  let h = 2166136261;
  for (const ch of String(key || '')) { h ^= ch.codePointAt(0); h = Math.imul(h, 16777619) >>> 0; }
  return h % ENEMY_VOCAB;
}

function enemyTokens(env, E) {
  return (env.m.wave?.spawns || []).map((sp) => {
    const er = E.DATA.enemies?.[sp.enemyKey] || {};
    const st = er.stats || {};
    const mods = sp.mods || {};
    const pv = sp.preview || {};
    const text = JSON.stringify([er.desc, er.tags, er.abilities, er.talents, er.skills]).toLowerCase();
    const hp = num(st.maxHp, 0) * num(mods.hpMul, 1);
    const atk = num(st.atk, 0) * num(mods.atkMul, 1);
    const ranged = er.applyWay === 'RANGED' || num(st.rangeRadius) > 0 ? 1 : 0;
    const stealth = /invis|hidden|stealth|隐匿|隐身/.test(text) ? 1 : 0;
    const unblock = /unblock|不可阻挡/.test(text) ? 1 : 0;
    const frequent = num(st.aspd, 100) >= 150 || num(st.bat, 1) <= 0.8 || /连击|连射/.test(text) ? 1 : 0;
    const q = ENEMY_QUANT[sp.enemyKey] || null;
    const burstCoef = q && Number.isFinite(Number(q.burstCoef)) ? Number(q.burstCoef) : 0;
    const hits = q && Number.isFinite(Number(q.hits)) ? Number(q.hits) : 0;
    const maxTargets = q && Number.isFinite(Number(q.maxTargets)) ? Number(q.maxTargets) : 0;
    const hasAoe = q?.hasAoe ? 1 : 0;
    const aoeRadius = q?.aoeRadius || 0;
    const cooldown = q?.cooldown || 0;
    const initCooldown = q?.initCooldown || 0;
    const skillRate = q?.skillRate || 0;
    const damageTypes = q?.damageTypes || [];
    const dmgType = st.dmgType || '';
    // Append-only 18-dim compact skill signature. First 24 dims stay byte-for-byte compatible with old checkpoints.
    const quant = [
      Math.log1p(Math.max(0, num(q?.attrPower ?? er.attrPower))) / Math.log1p(1e6),
      Math.min(4, burstCoef) / 4,
      Math.log1p(Math.max(0, atk * burstCoef)) / Math.log1p(50000),
      Math.min(20, hits) / 20,
      Math.min(10, maxTargets) / 10,
      hasAoe,
      Math.min(12, aoeRadius) / 12,
      Math.min(60, cooldown) / 60,
      Math.min(30, initCooldown) / 30,
      Math.min(0.5, skillRate) / 0.5,
      q?.unblockedOnly ? 1 : 0,
      q?.alignedOnly ? 1 : 0,
      num(q?.unblockedDamageReduction),
      damageTypes.includes('phys') || dmgType === 'phys' ? 1 : 0,
      damageTypes.includes('arts') || dmgType === 'arts' ? 1 : 0,
      q?.heal ? 1 : 0,
      q?.hasControl ? 1 : 0,
      (!q || q.unknownSkillFlag) ? 1 : 0,
    ];
    return {
      id: enemyHash(sp.enemyKey), key: sp.enemyKey,
      features: [
        num(sp.count) / 10, num(sp.time) / 120, num(sp.interval) / 15, num(sp.routeIndex) / 12,
        Math.log1p(Math.max(0, hp)) / Math.log1p(100000), Math.log1p(Math.max(0, atk)) / Math.log1p(5000),
        num(st.def) / 1000, num(st.res) / 100, Math.log1p(num(st.moveSpeed)) / Math.log1p(5),
        num(st.bat) / 4, num(st.aspd) / 200, num(st.rangeRadius) / 6, num(st.blockCnt) / 5, num(st.lpr) / 5,
        pv.fly || er.isFlyEnemy ? 1 : 0, pv.elite ? 1 : 0, pv.boss ? 1 : 0, ranged,
        stealth, unblock, frequent, num(mods.hpMul, 1) / 20, num(mods.atkMul, 1) / 10, num(mods.speedMul, 1) / 3,
        ...quant,
      ],
    };
  });
}

function livePieces(env) {
  const m = new Map();
  for (const [, p] of env.ps.board) if (p.kind === 'chess') m.set(p.uid, p);
  for (const zone of [env.ps.hand, env.ps.temp]) for (const p of zone) if (p && p.kind === 'chess') m.set(p.uid, p);
  return m;
}

/** Layout-controllable layers paid at the NEXT prep start by positional traits (e.g. 空弦's self + front tile). */
function prepPositionalLayerGains(env, E, placements) {
  const out = {};
  const byKey = new Map();
  for (const pl of placements || []) {
    const key = `${pl.row},${pl.col}`;
    byKey.set(key, pl);
  }
  const live = livePieces(env);
  for (const pl of byKey.values()) {
    const piece = live.get(pl.uid);
    if (!piece) continue;
    const row = E.DATA.chess[piece.id] || E.DATA.chess[E.DATA.chess[piece.id]?.baseId] || {};
    for (const gid of row.garrisonIds || []) {
      const g = E.DATA.garrisons?.[gid];
      if (!g || (g.eventType !== 'SERVER_PREP_START' && g.eventType !== 'SERVER_PREP_FIN') || g.effectKey !== 'SERVER_ADD_BOND_POSITION') continue;
      const n = num(g.bb?.count);
      if (!n) continue;
      const targets = [pl];
      if (g.bbStr?.dir === 'front') {
        const dd = DIR_D[pl.dir] || DIR_D.RIGHT;
        const t = byKey.get(`${pl.row + dd[0]},${pl.col + dd[1]}`);
        if (t) targets.push(t);
      }
      for (const t of targets) {
        const tp = live.get(t.uid);
        if (!tp) continue;
        let eff = [];
        try { eff = pieceBonds(env.gd, tp, env.m.rules ?? env.ps.m?.rules ?? null) || []; } catch { /* none */ }
        for (const bid of eff) if (env.ps.bonds?.[bid]?.active) out[bid] = (out[bid] || 0) + n;
      }
    }
  }
  return out;
}

const AIR_ARCHER_BASES = new Set(['chess_char_3_16_a', 'chess_char_3_16_b']);
const BRIDGE_BASES = new Set(['chess_char_2_17_a', 'chess_char_2_17_b']);

/** Dense shaping for 空弦 only: she must be on board and have an ally in her front tile.
 *  The reward grows with the number of that front ally's currently ACTIVE effective bonds. */
function airArcherShaping(env, E, placements) {
  let total = 0;
  const details = [];
  const byKey = new Map();
  for (const pl of placements || []) byKey.set(`${pl.row},${pl.col}`, pl);
  const live = livePieces(env);
  for (const pl of byKey.values()) {
    const piece = live.get(pl.uid);
    if (!piece) continue;
    const base = piece.base || piece.id;
    if (!AIR_ARCHER_BASES.has(base)) continue;
    const dd = DIR_D[pl.dir] || DIR_D.RIGHT;
    const front = byKey.get(`${pl.row + dd[0]},${pl.col + dd[1]}`);
    if (!front || front.uid === pl.uid) continue;
    const fp = live.get(front.uid);
    if (!fp) continue;
    let eff = [];
    try { eff = pieceBonds(env.gd, fp, env.m.rules ?? env.ps.m?.rules ?? null) || []; } catch { /* none */ }
    const active = eff.filter((b) => env.ps.bonds?.[b]?.active);
    if (!active.length) continue;
    total += active.length;
    details.push({ uid: pl.uid, row: pl.row, col: pl.col, dir: pl.dir, frontUid: front.uid, frontBonds: active, bonus: active.length });
  }
  return { airShaping: total, airShapingDetails: details };
}

/** Same dense shaping for 渡桥: on board, ally in the front tile, reward grows with that ally's active effective bonds. */
function bridgeShaping(env, E, placements) {
  let total = 0;
  const details = [];
  const byKey = new Map();
  for (const pl of placements || []) byKey.set(`${pl.row},${pl.col}`, pl);
  const live = livePieces(env);
  for (const pl of byKey.values()) {
    const piece = live.get(pl.uid);
    if (!piece) continue;
    if (!BRIDGE_BASES.has(piece.base || piece.id)) continue;
    const dd = DIR_D[pl.dir] || DIR_D.RIGHT;
    const front = byKey.get(`${pl.row + dd[0]},${pl.col + dd[1]}`);
    if (!front || front.uid === pl.uid) continue;
    const fp = live.get(front.uid);
    if (!fp) continue;
    let eff = [];
    try { eff = pieceBonds(env.gd, fp, env.m.rules ?? env.ps.m?.rules ?? null) || []; } catch { /* none */ }
    const active = eff.filter((b) => env.ps.bonds?.[b]?.active);
    if (!active.length) continue;
    total += active.length;
    details.push({ uid: pl.uid, row: pl.row, col: pl.col, dir: pl.dir, frontUid: front.uid, frontBonds: active, bonus: active.length });
  }
  return { bridgeShaping: total, bridgeShapingDetails: details };
}

/** Human 空弦 placements are demonstrations: +1 for every placed 空弦 that matches a human
 *  (row, col, facing) slot for this exact state. Only 空弦 is matched; no other unit is imitated. */
function airArcherDemo(env, E, placements) {
  const live = livePieces(env);
  const isAir = (uid) => { const p = live.get(uid); return !!p && AIR_ARCHER_BASES.has(p.base || p.id); };
  const humanSlots = new Set((env.human?.placements || []).filter((p) => isAir(p.uid)).map((p) => `${p.row},${p.col},${p.dir}`));
  const details = [];
  for (const pl of placements || []) {
    if (!isAir(pl.uid)) continue;
    const dir = String(pl.dir || '').toUpperCase();
    if (humanSlots.has(`${pl.row},${pl.col},${dir}`)) details.push({ uid: pl.uid, row: pl.row, col: pl.col, dir });
  }
  return { demoShaping: details.length, demoShapingDetails: details };
}

function bridgeDemo(env, E, placements) {
  const live = livePieces(env);
  const isBridge = (uid) => { const p = live.get(uid); return !!p && BRIDGE_BASES.has(p.base || p.id); };
  const humanSlots = new Set((env.human?.placements || []).filter((p) => isBridge(p.uid)).map((p) => `${p.row},${p.col},${p.dir}`));
  const details = [];
  for (const pl of placements || []) {
    if (!isBridge(pl.uid)) continue;
    const dir = String(pl.dir || '').toUpperCase();
    if (humanSlots.has(`${pl.row},${pl.col},${dir}`)) details.push({ uid: pl.uid, row: pl.row, col: pl.col, dir });
  }
  return { bridgeDemoShaping: details.length, bridgeDemoShapingDetails: details };
}

/** Recompute each target bond from the FINAL candidate board (not the human pre-ready state).
 *  Distinct base chess count; BOARD_AND_DECK bonds also count hand/temp members. */
const STEALTH_CACHE = new WeakMap();
function hasStealthEnemy(env, E) {
  let v = STEALTH_CACHE.get(env);
  if (v === undefined) { v = enemyTokens(env, E).some((t) => t.features[18] > 0); STEALTH_CACHE.set(env, v); }
  return v;
}

function candidateBondSummary(env, E, placements) {
  const live = livePieces(env);
  const sets = Object.fromEntries(TARGET_BONDS.map((b) => [b, new Set()]));
  const rules = env.m.rules ?? env.ps.m?.rules ?? null;
  const add = (p) => {
    if (!p || p.kind !== 'chess') return;
    let eff = [];
    try { eff = pieceBonds(env.gd, p, rules) || []; } catch { /* none */ }
    const base = env.gd.baseIdOf ? env.gd.baseIdOf(p.id) : (p.base || p.id);
    for (const bid of TARGET_BONDS) if (eff.includes(bid)) sets[bid].add(base);
  };
  for (const pl of placements || []) add(live.get(pl.uid));
  // 远见 counts board + bench (BOARD_AND_DECK): candidate placement does not remove ownership.
  for (const bid of TARGET_BONDS) {
    if (E.DATA.bonds?.[bid]?.countMode !== 'BOARD_AND_DECK') continue;
    sets[bid].clear();
    for (const [, p] of env.ps.board) addFor(p, sets, bid, rules, env);
    // BOARD_AND_DECK counts board + hand (整备区); the temporary slots do not count.
    for (const p of env.ps.hand) addFor(p, sets, bid, rules, env);
  }
  const summary = {};
  let score = 0;
  for (const bid of TARGET_BONDS) {
    const b = E.DATA.bonds?.[bid] || {};
    const th = Array.isArray(b.thresholds) && b.thresholds.length ? b.thresholds.slice().sort((a, c) => a - c) : [b.activeCount || 1];
    const count = sets[bid].size;
    let tier = 0;
    for (const n of th) if (count >= n) tier++;
    const next = th.find((n) => count < n);
    summary[bid] = { count, tier, thresholds: th, active: tier >= 1, nextThreshold: next ?? null, gap: next == null ? 0 : next - count };
    const values = BOND_TIER_VALUE[bid] || [0, 0];
    score += tier > 0 ? (values[Math.min(tier, values.length) - 1] || 0) : 0;
  }
  const stealthEnemy = hasStealthEnemy(env, E);
  const stealthArcaneBonus = stealthEnemy && summary.arcaneShip.tier >= 2 ? STEALTH_ARCANE_BONUS : 0;
  score += stealthArcaneBonus;
  return { candidateBonds: summary, bondTierBonus: score, stealthEnemy, stealthArcaneBonus };
}

function addFor(p, sets, bid, rules, env) {
  if (!p || p.kind !== 'chess') return;
  let eff = [];
  try { eff = pieceBonds(env.gd, p, rules) || []; } catch { /* none */ }
  if (eff.includes(bid)) sets[bid].add(env.gd.baseIdOf ? env.gd.baseIdOf(p.id) : (p.base || p.id));
}

function rolloutWithLayerSplit(env, E, layout) {
  const r = rollout(env, layout || []);
  if (r.error) return r;
  const prep = prepPositionalLayerGains(env, E, layout || []);
  const controllable = {};
  for (const [bid, n] of Object.entries(r.layerGains || {})) controllable[bid] = (controllable[bid] || 0) + num(n);
  for (const [bid, n] of Object.entries(prep)) controllable[bid] = (controllable[bid] || 0) + num(n);
  const air = airArcherShaping(env, E, layout || []);
  const demo = airArcherDemo(env, E, layout || []);
  const bridge = bridgeShaping(env, E, layout || []);
  const bridgeDemoResult = bridgeDemo(env, E, layout || []);
  const bond = candidateBondSummary(env, E, layout || []);
  return {
    ...r,
    airShaping: air.airShaping,
    airShapingDetails: air.airShapingDetails,
    demoShaping: demo.demoShaping,
    demoShapingDetails: demo.demoShapingDetails,
    bridgeShaping: bridge.bridgeShaping,
    bridgeShapingDetails: bridge.bridgeShapingDetails,
    bridgeDemoShaping: bridgeDemoResult.bridgeDemoShaping,
    bridgeDemoShapingDetails: bridgeDemoResult.bridgeDemoShapingDetails,
    candidateBonds: bond.candidateBonds,
    bondTierBonus: bond.bondTierBonus,
    stealthEnemy: bond.stealthEnemy,
    stealthArcaneBonus: bond.stealthArcaneBonus,
    prepPositionalLayerGains: prep,
    controllableLayerGains: controllable,
    controllableLayerGainSum: Object.values(controllable).reduce((s, n) => s + n, 0),
    fixedLayerSnapshot: { ...(env.ps.layers || {}) },
    fixedLayerSum: Object.values(env.ps.layers || {}).reduce((s, n) => s + num(n), 0),
  };
}

function pieceFeature(env, E, pc, live) {
  const row = E.DATA.chess[pc.id] || E.DATA.chess[pc.base] || {};
  const loadout = env.ps?.loadout || {};
  const lo = loadout[pc.base] || loadout[pc.id] || null;
  const skillIndex = lo && Number.isInteger(Number(lo.skill)) ? Number(lo.skill) : null;
  const chosenSkill = skillIndex != null && Array.isArray(row.skills) ? row.skills[skillIndex] : null;
  const skill = chosenSkill || row.skill || {};
  const st = row.stats || {};
  const block = Math.max(0, Math.trunc(num(st.blockCnt)));
  const hp = num(st.maxHp), def = num(st.def), res = num(st.res);
  const cells = Array.isArray(row.rangeGrid) ? row.rangeGrid.length : 0;
  let range = 0; // melee
  if (row.attackKind === 'ranged' || row.position === 'RANGED') {
    range = cells <= 3 ? 1 : cells <= 8 ? 2 : 3; // short / medium / long
  } else if (cells > 3) range = 1;
  const heal = row.dmgType === 'heal' || row.attackKind === 'heal' || row.profession === 'MEDIC' ? 1 : 0;
  // Coarse hold tiers derived from base body stats. Raw stats never enter the network.
  const hold = [
    block >= 1 && hp >= 800 ? 1 : 0, // small mobs / emergency block (even backline)
    block >= 2 && hp >= 1600 ? 1 : 0, // normal line holder
    block >= 3 && hp >= 2000 ? 1 : 0, // elite-capable main blocker
    block >= 3 && hp >= 2400 ? 1 : 0, // boss-capable main blocker
  ];
  let eff = [];
  try { eff = pieceBonds(env.gd, live, env.m.rules ?? env.ps.m?.rules ?? null) || []; } catch { eff = []; }
  const effMask = TARGET_BONDS.map((b) => (eff.includes(b) ? 1 : 0));
  const rangeOh = [0, 0, 0, 0].map((_, i) => (range === i ? 1 : 0));
  const blockOh = [block >= 1 ? 1 : 0, block >= 2 ? 1 : 0, block >= 3 ? 1 : 0];
  // Rule-derived output potential. Base DPS is only a starting point: the selected skill's multiplier/hits/targets
  // and the CURRENT target-bond layers multiply it. No hard-coded "carry" / role label is stored.
  const bat = Math.max(0.1, num(st.bat, 1));
  const aspd = num(st.aspd, 100);
  const atk = num(st.atk);
  const baseDps = heal ? 0 : atk * (aspd / 100) / bat;
  const bb = skill.bb || {};
  const desc = skill.desc || '';
  const atkMod = Math.max(0.05, 1 + num(bb.atk, 0));
  let scale = num(bb.atk_scale, num(bb['attack@atk_scale'], 1));
  if (!(scale > 0)) scale = 1;
  let times = num(bb['attack@times'], num(bb.times, 1));
  if (!(times >= 1)) times = 1;
  const multi = /(\d+)连(?:发|击)/.exec(desc);
  if (multi) times = Math.max(times, Number(multi[1]));
  let targets = num(bb['attack@max_target'], num(bb.max_target, 1));
  if (targets < 1) targets = 1;
  const newBat = Math.max(0.2, bat + num(bb.base_attack_time, 0));
  const aspdMul = Math.max(0.05, 1 + num(bb.attack_speed, 0) / 100);
  const skillDps = heal ? 0 : baseDps * atkMod * Math.max(0.05, scale) * times * targets * (bat / newBat) * aspdMul;
  const layers = (bid) => num(env.ps.bonds?.[bid]?.layers);
  const tierOf = (bid) => num(env.ps.bonds?.[bid]?.tier);
  const ranged = row.attackKind === 'ranged' || row.position === 'RANGED';
  let mult = 1;
  if (eff.includes('lethaniaShip')) mult *= 1 + 0.3 + 0.01 * layers('lethaniaShip');
  if (eff.includes('preciShip') || (ranged && tierOf('preciShip') >= 2)) mult *= 1 + 0.1 + 0.012 * layers('preciShip');
  if (eff.includes('arcaneShip')) mult *= 1 + 0.2 + 0.004 * layers('arcaneShip');
  const effectiveDps = skillDps * mult;
  const outputFeatures = [
    Math.log1p(baseDps) / Math.log1p(2000),
    Math.log1p(skillDps) / Math.log1p(20000),
    Math.log1p(effectiveDps) / Math.log1p(100000),
    Math.min(5, mult) / 5,
  ];
  let oq = OPERATOR_QUANT[pc.id] || OPERATOR_QUANT[pc.base] || null;
  if (chosenSkill && chosenSkill !== row.skill) {
    const sq = chosenOperatorQuant(row, skillIndex);
    if (sq) oq = oq ? { ...oq, ...sq } : { ...sq };
  }
  const targetMode = num(oq?.targetModeCode);
  const operatorQuant = [
    oq?.hasDamageSkill ? 1 : 0,
    oq?.hasHealSkill ? 1 : 0,
    oq?.phys ? 1 : 0,
    oq?.arts ? 1 : 0,
    Math.log1p(Math.max(0, num(oq?.burst))) / Math.log1p(10),
    Math.log1p(Math.max(0, num(oq?.skillDps))) / Math.log1p(20000),
    Math.min(10, targetMode) / 10,
    Math.min(10, num(oq?.hitsPerTarget)) / 10,
    oq?.hasControl ? 1 : 0,
    Math.min(10, num(oq?.maxControlDurationSec)) / 10,
    oq?.healOrShield ? 1 : 0,
    (!oq || oq.partial) ? 1 : 0,
  ];
  return {
    uid: pc.uid, id: pc.id, base: pc.base, name: row.name || pc.id,
    skillId: skill.skillId || null, skillIndex, moduleId: lo?.module ?? row.module?.id ?? null,
    features: [...blockOh, ...hold, row.canHitFly ? 1 : 0, heal, ...rangeOh, ...effMask, ...outputFeatures, ...operatorQuant],
    effectiveBonds: eff, block, hold, canHitFly: !!row.canHitFly, heal, range,
    output: { baseDps: Math.round(baseDps * 10) / 10, skillDps: Math.round(skillDps * 10) / 10, effectiveDps: Math.round(effectiveDps * 10) / 10, mult: Math.round(mult * 1000) / 1000 },
    legal: TILES.map(([r, c]) => pc.tiles.some(([tr, tc]) => tr === r && tc === c)),
    zone: pc.zone,
  };
}

function richState(env, E) {
  const ps = env.ps;
  const liveByUid = new Map();
  for (const [key, p] of ps.board) if (p.kind === 'chess') liveByUid.set(p.uid, p);
  for (const zone of [ps.hand, ps.temp]) for (const p of zone) if (p && p.kind === 'chess') liveByUid.set(p.uid, p);
  const pieces = env.pieces.map((pc) => pieceFeature(env, E, pc, liveByUid.get(pc.uid)));
  const legalCount = Array(36).fill(0);
  for (const p of pieces) for (let i = 0; i < 36; i++) if (p.legal[i]) legalCount[i]++;
  const stageId = env.m.stageId || env.m.gd?.stageId;
  const waveId = env.m.wave?.templateId || env.m.wave?.id;
  const stageMap = MAP_QUANT[stageId];
  const danger = waveDanger(env, E, stageMap, waveId);
  const tiles = TILES.map(([r, c], i) => {
    const tm = stageMap?.tiles?.[`${r},${c}`] || {};
    const mapQuant = [
      tm.mire ? 1 : 0,
      tm.infection ? 1 : 0,
      tm.speedup ? 1 : 0,
      tm.duelGrass ? 1 : 0,
      tm.blower ? 1 : 0,
      tm.melee ? 1 : 0,
      tm.ranged ? 1 : 0,
      tm.high ? 1 : 0,
      Math.log1p(Math.max(0, num(tm.groundW))) / Math.log1p(300),
      Math.log1p(Math.max(0, num(tm.airW))) / Math.log1p(300),
      Math.max(0, Math.min(1, num(tm.bottleneck))),
      1 - Math.min(8, Math.max(0, num(tm.nearG))) / 8,
      danger[i] / 100,
      tm.mire ? 0.5 : 1.0,
    ];
    return {
      idx: i, row: r, col: c,
      features: [r / 12, c / 10, legalCount[i] / Math.max(1, pieces.length), legalCount[i] > 0 ? 1 : 0, ...mapQuant],
      danger: Math.round(danger[i] * 100) / 100,
    };
  });
  const bonds = TARGET_BONDS.map((bid) => {
    const b = E.DATA.bonds[bid] || {};
    const s = ps.bonds?.[bid] || {};
    const thresholds = Array.isArray(b.thresholds) ? b.thresholds : [];
    const phases = Array.isArray(b.phaseCounts) ? b.phaseCounts : [];
    const miles = (b.layerMilestones || []).map((m) => m.layer);
    const layers = num(s.layers), count = num(s.count);
    const nextPhaseGap = b.phaseType === 'STACK_COUNT' ? nextGap(layers, phases) : 0;
    const nextMilestoneGap = nextGap(layers, miles);
    const nextCountGap = nextGap(count, thresholds);
    return {
      id: bid, layers, count, active: !!s.active, tier: num(s.tier), thresholds, phaseType: b.phaseType || 'NONE', phaseCounts: phases, layerMilestones: miles,
      nextCountGap, nextPhaseGap, nextMilestoneGap,
      features: [
        layers / 200, Math.log1p(Math.max(0, layers)) / Math.log1p(1000), count / 6, s.active ? 1 : 0, num(s.tier) / 2,
        nextCountGap / 6, nextPhaseGap / 150, nextMilestoneGap / 150,
      ],
    };
  });
  const spawns = env.m.wave?.spawns || [];
  const enemies = enemyTokens(env, E);
  const counts = { total: 0, groups: spawns.length, fly: 0, elite: 0, boss: 0, ranged: 0 };
  for (const sp of spawns) {
    counts.total += num(sp.count); counts.groups++;
    if (sp.preview?.fly) counts.fly += num(sp.count);
    if (sp.preview?.elite) counts.elite += num(sp.count);
    if (sp.preview?.boss) counts.boss += num(sp.count);
    const er = E.DATA.enemies?.[sp.enemyKey] || {};
    if (er.applyWay === 'RANGED' || num(er.stats?.rangeRadius) > 0) counts.ranged += num(sp.count);
  }
  const deployed = pieces.filter((p) => p.zone === 'board').length;
  const global = [env.round / 15, num(ps.lp) / 40, env.cap / 9, deployed / Math.max(1, env.cap), pieces.length / 20,
    counts.groups / 32, counts.total / 200, counts.fly / 100, counts.elite / 100, counts.boss / 10, counts.ranged / 100,
    mean(pieces.map((p) => p.block)) / 3];
  return {
    idx: env.idx, seed: env.seed, round: env.round, version: VERSION, cap: env.cap,
    pieces, tiles, bonds, enemies, global, enemyCounts: counts,
    human: env.human.placements.map((p) => ({ uid: p.uid, row: p.row, col: p.col, dir: p.dir })),
    fixedLayerSnapshot: { ...(ps.layers || {}) },
    dims: { unit: pieces[0]?.features.length || 0, tile: tiles[0]?.features.length || 0, bond: 8, enemy: ENEMY_DIM, enemy_vocab: ENEMY_VOCAB, global: global.length, bonds: bonds.length, tiles: 36, dirs: 4 },
  };
}

function parseArgs(argv) {
  const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]; if (!a.startsWith('--')) continue;
    opt[a.slice(2)] = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true;
  }
  return opt;
}

async function main() {
  const opt = parseArgs(process.argv.slice(2));
  if (!opt.serve) { console.error('use --serve'); process.exit(2); }
  const E = await initEngine();
  const seeds = opt.seeds ? String(opt.seeds).split(',').map(Number) : [1011, 1012, 1018, 1025, 1035, 1036, 1037, 1080];
  const rounds = opt.rounds ? String(opt.rounds).split(',').map(Number) : [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
  const only = opt.only ? String(opt.only).split(',').map(Number) : null;
  const envs = [], states = [];
  let globalIdx = -1;
  for (const seed of seeds) {
    let rec, ctx;
    try { rec = readRecord(seed); ctx = buildOpts(seed, rec, E); } catch (e) { console.error(`skip seed ${seed}: ${e.message}`); continue; }
    for (const round of rounds) {
      globalIdx++;
      if (only && !only.includes(globalIdx)) continue;
      let made;
      try { made = makeStateEnv(seed, round, rec, ctx, E); } catch (e) { console.error(`skip ${seed} R${round}: ${e.message}`); continue; }
      if (!made) continue;
      const env = { ...made.env, seed, round, idx: globalIdx };
      envs.push(env); states.push(richState(env, E));
    }
  }
  const envBy = new Map(envs.map((e) => [e.idx, e]));
  const stateBy = new Map(states.map((s) => [s.idx, s]));
  process.stdout.write(JSON.stringify({ ready: true, n: states.length, version: VERSION, dims: states[0]?.dims, loadMs: Math.round(performance.now()) }) + '\n');
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let req; try { req = JSON.parse(line); } catch { process.stdout.write(JSON.stringify({ id: null, error: 'bad json' }) + '\n'); return; }
    try {
      if (req.op === 'quit') { rl.close(); return; }
      if (req.op === 'states') { process.stdout.write(JSON.stringify({ id: req.id, states }) + '\n'); return; }
      if (req.op === 'state') { process.stdout.write(JSON.stringify({ id: req.id, state: stateBy.get(req.state) }) + '\n'); return; }
      const env = envBy.get(req.state); if (!env) throw new Error(`no state ${req.state}`);
      const layouts = Array.isArray(req.layouts) ? req.layouts : [req.layout];
      const results = layouts.map((layout) => rolloutWithLayerSplit(env, E, layout || []));
      process.stdout.write(JSON.stringify({ id: req.id, results }) + '\n');
    } catch (e) { process.stdout.write(JSON.stringify({ id: req.id, error: String(e && e.stack || e) }) + '\n'); }
  }).on('close', () => { for (const e of envs) { try { e.m.dispose(); e.sched.dispose(); } catch { /* ignore */ } } process.exit(0); });
}

export { richState, TILES, TARGET_BONDS };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { console.error(e && e.stack || e); process.exit(1); });
}
