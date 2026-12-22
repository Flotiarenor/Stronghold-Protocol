// Deterministic enemy skill quantifier for the layout RL prototype.
//
// Reads data/versions/act3autochess-v3_1_1/enemies.json, resolves every skill prefabKey through the static
// enemy_skill_registry.mjs (which quotes the deterministic battle-sim source lines that implement it), and writes
// tools/ai/rl/out/layout-min/enemy-quantification-report.json. No clocks, randomness, network, or engine imports.
//
// Run: node tools/ai/rl/layout_min/enemy_quantify.mjs
// Test: node --test tools/ai/rl/layout_min/enemy_quantify.selftest.mjs
//
// Output contract (schemaVersion enemy-quantification-v1):
//   * per-target numbers never include damage to other allies. `perTargetCoef` / `burstCoef` are the most ONE target
//     can take from one cast; `aoe` is a separate descriptor (shape, radius, per-hit/per-target coefficient). Team
//     damage is NOT stored: it depends on how many allies the AOE covers.
//   * `hits`/`times` are damage instances on one target per cast (upper bound for engine caps).
//   * status: exact | partial | unknown. An enemy is `full` only if every skill is exact; `partial` if some skill is
//     partial and none unknown; `unknown` if any skill is unknown. An enemy without skills is `full` (nothing to miss).
//   * Unknown skills are never dropped and never treated as no-skill: the record keeps its bb, sets
//     unknownSkillFlag=1, has null coefficients, and the aggregate fills `fallback` from attrPower / panel stats.
//   * Deterministic: no timestamps, stable insertion order, stable JSON.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SKILL_REGISTRY } from './enemy_skill_registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../../../..');
export const ENEMIES_REL = 'data/versions/act3autochess-v3_1_1/enemies.json';
export const ENEMIES_PATH = path.join(REPO_ROOT, ENEMIES_REL);
export const REPORT_REL = 'tools/ai/rl/out/layout-min/enemy-quantification-report.json';
export const REPORT_PATH = path.join(REPO_ROOT, REPORT_REL);
export const REGISTRY_REL = 'tools/ai/rl/layout_min/enemy_skill_registry.mjs';
export const SCHEMA_VERSION = 'enemy-quantification-v1';

const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const uniq = (xs) => [...new Set(xs)];
const emptyBb = (skill) => !skill.bb || Object.keys(skill.bb).length === 0;

/** Engine attack interval: bat × 100 / aspd (aspd clamped 20..600), rounded to whole 30 Hz frames, at least one. */
export function attackIntervalSec(stats) {
  const bat = num(stats && stats.bat, 0);
  const aspd = clamp(num(stats && stats.aspd, 100), 20, 600);
  if (!(bat > 0) || !(aspd > 0)) return null;
  return Math.max(1, Math.round((bat * 100 / aspd) * 30)) / 30;
}

/**
 * skillRate is an ESTIMATE of steady-state casts per second:
 *   timingKind 'cooldown'    -> 1 / cooldown.sec               (ignores cast clip / initial cooldown)
 *   timingKind 'sp-attacks'  -> 1 / ((spCost+1) * attackInterval) (engine nthOf(sk): SP>0 charges every attack)
 *   timingKind 'manual'/'none' -> null (ammo, timers, talent-driven or passive triggers)
 * The chosen method is reported next to the number; this is not a simulation of that skill's trigger conditions.
 */
export function skillRateOf(skillInfo, stats) {
  const timingKind = skillInfo.timingKind || (skillInfo.cooldown > 0 ? 'cooldown' : skillInfo.spCost > 0 ? 'sp-attacks' : 'none');
  if (timingKind === 'cooldown' && skillInfo.cooldown > 0) return { skillRate: 1 / skillInfo.cooldown, skillRateMethod: 'cooldown' };
  if (timingKind === 'sp-attacks' && skillInfo.spCost > 0) {
    const iv = attackIntervalSec(stats);
    if (!iv) return { skillRate: null, skillRateMethod: 'sp-attacks-unavailable' };
    return { skillRate: 1 / ((skillInfo.spCost + 1) * iv), skillRateMethod: 'sp-attacks' };
  }
  return { skillRate: null, skillRateMethod: timingKind === 'manual' ? 'manual' : 'none' };
}

function computeAoe(entry, base, scale, times) {
  if (!entry || entry === true) {
    return base ? { shape: 'circle', radius: scale, perHitCoef: null, perTargetBurstCoef: null, maxTargets: base, teamTotalCoef: null, note: 'area of effect' } : null;
  }
  const aoe = { ...entry };
  if (aoe.teamTotalCoef === undefined) aoe.teamTotalCoef = null;
  if (aoe.radius === undefined) aoe.radius = null;
  if (aoe.perHitCoef === undefined) aoe.perHitCoef = null;
  if (aoe.perTargetBurstCoef === undefined) aoe.perTargetBurstCoef = null;
  if (aoe.maxTargets === undefined) aoe.maxTargets = null;
  return aoe;
}

/** Resolve one skill record into the structured signature. Exported for tests. */
export function quantifySkill(skill, enemy, index) {
  const prefabKey = skill.prefabKey;
  const entry = SKILL_REGISTRY[prefabKey];
  const ctx = { enemy, enemyKey: enemy.key, prefabKey, skillIndex: index, skills: enemy.skills || [] };
  let res;
  if (!entry) {
    res = { status: 'unknown', category: 'unknown', unknownReason: `prefabKey "${prefabKey}" has no registry entry (no engine implementation mapped)` };
  } else {
    try {
      res = entry.resolve(skill, ctx) || {};
    } catch (err) {
      res = { status: 'unknown', category: 'unknown', unknownReason: `registry resolver threw: ${err && err.message ? err.message : String(err)}` };
    }
  }
  const status = res.status === 'exact' || res.status === 'partial' ? res.status : 'unknown';
  if (status === 'unknown') {
    // Never let an unknown skill carry a usable coefficient: only its raw data and reason survive.
    res = {
      status,
      category: 'unknown',
      unknownReason: res.unknownReason || 'unresolved',
      perHitCoef: null,
      hits: null,
      perTargetBurstCoef: null,
      maxTargets: null,
      damageTypes: [],
      targetMode: [],
      aoe: null,
      unblockedOnly: false,
      alignedOnly: false,
      silenceable: false,
      blockedBehavior: null,
      unblockedDamageReduction: 0,
      control: null,
      heal: false,
      special: {},
      assumptions: res.assumptions || [],
      notes: res.notes || '',
    };
  }
  const perHitCoef = typeof res.perHitCoef === 'number' && Number.isFinite(res.perHitCoef) ? res.perHitCoef : null;
  const hits = typeof res.hits === 'number' && Number.isFinite(res.hits) ? res.hits : null;
  const perTargetCoef = status === 'unknown' ? null : (typeof res.perTargetBurstCoef === 'number' && Number.isFinite(res.perTargetBurstCoef) ? res.perTargetBurstCoef : null);
  const timingKind = res.timingKind || null;
  const info = {
    index,
    prefabKey,
    priority: num(skill.priority, 0),
    cooldown: num(skill.cooldown, 0),
    initCooldown: num(skill.initCooldown, 0),
    spCost: num(skill.spCost, 0),
    status,
    category: res.category || (status === 'unknown' ? 'unknown' : 'damage'),
    perHitCoef,
    hits,
    times: hits,
    perTargetCoef,
    burstCoef: perTargetCoef,
    maxTargets: typeof res.maxTargets === 'number' && Number.isFinite(res.maxTargets) ? res.maxTargets : null,
    damageTypes: Array.isArray(res.damageTypes) ? res.damageTypes : [],
    targetMode: Array.isArray(res.targetMode) ? res.targetMode : [],
    isAoe: status !== 'unknown' && !!res.aoe,
    aoe: computeAoe(res.aoe, null),
    unblockedOnly: !!res.unblockedOnly,
    alignedOnly: !!res.alignedOnly,
    silenceable: !!res.silenceable,
    blockedBehavior: res.blockedBehavior || null,
    unblockedDamageReduction: num(res.unblockedDamageReduction, 0),
    control: res.control || null,
    heal: !!res.heal,
    overTime: !!res.overTime,
    special: res.special || {},
    assumptions: res.assumptions || [],
    notes: res.notes || '',
    unknownSkillFlag: status === 'unknown' ? 1 : 0,
    partialSkillFlag: status === 'partial' ? 1 : 0,
    emptyBb: emptyBb(skill),
    timingKind,
    provenance: {
      data: {
        skillIndex: index,
        prefabKey,
        cooldown: num(skill.cooldown, 0),
        initCooldown: num(skill.initCooldown, 0),
        spCost: num(skill.spCost, 0),
        priority: num(skill.priority, 0),
        bb: skill.bb || {},
        bbStr: skill.bbStr || {},
        bbKeysUsed: res.bbKeysUsed || [],
        talentKeysUsed: res.talentKeysUsed || [],
        emptyBb: emptyBb(skill),
      },
      registry: {
        file: REGISTRY_REL,
        prefabKey,
        declaredStatus: entry ? entry.status || null : null,
        resolvedStatus: status,
      },
      engine: res.engine || (entry && entry.engine) || [],
      assumptions: res.assumptions || [],
      unknownReason: status === 'unknown' ? res.unknownReason : null,
      sources: status === 'unknown'
        ? ['data.skills[].prefabKey', 'data.skills[].bb']
        : uniq(['data.skills[].bb', 'registry:' + prefabKey, ...((res.engine || (entry && entry.engine) || []).length ? ['engine-source'] : [])]),
    },
  };
  const rate = skillRateOf(info, enemy.stats || {});
  info.skillRate = rate.skillRate;
  info.skillRateMethod = rate.skillRateMethod;
  return info;
}

function aggregateEnemy(enemy, skills) {
  const exactCount = skills.filter((s) => s.status === 'exact').length;
  const partialCount = skills.filter((s) => s.status === 'partial').length;
  const unknownCount = skills.filter((s) => s.status === 'unknown').length;
  const coverage = unknownCount > 0 ? 'unknown' : partialCount > 0 ? 'partial' : 'full';
  const known = skills.filter((s) => s.status !== 'unknown');
  const damageSkills = known.filter((s) => typeof s.perTargetCoef === 'number' && s.perTargetCoef > 0 && s.damageTypes.length > 0);
  const primary = [...damageSkills].sort((a, b) => b.perTargetCoef - a.perTargetCoef || a.index - b.index)[0]
    || [...known].sort((a, b) => (a.category === 'presentation' ? 1 : 0) - (b.category === 'presentation' ? 1 : 0) || a.index - b.index)[0]
    || skills[0] || null;
  const instantDamageSkills = damageSkills.filter((s) => !s.overTime);
  const instantPrimary = [...instantDamageSkills].sort((a, b) => b.perTargetCoef - a.perTargetCoef || a.index - b.index)[0] || null;
  const atk = num(enemy.stats && enemy.stats.atk, 0);
  const burstCoef = primary && typeof primary.perTargetCoef === 'number' && primary.perTargetCoef > 0 && primary.damageTypes.length > 0 ? primary.perTargetCoef : null;
  const burstRawDamage = burstCoef == null ? null : atk * burstCoef;
  const instantBurstCoef = instantPrimary ? instantPrimary.perTargetCoef : null;
  const instantBurstRawDamage = instantBurstCoef == null ? null : atk * instantBurstCoef;
  const numericMaxTargets = known.map((s) => s.maxTargets).filter((v) => typeof v === 'number' && Number.isFinite(v));
  const aoeSkills = known.filter((s) => s.aoe).map((s) => ({
    prefabKey: s.prefabKey, shape: s.aoe.shape, radius: s.aoe.radius, perHitCoef: s.aoe.perHitCoef,
    perTargetBurstCoef: s.aoe.perTargetBurstCoef, maxTargets: s.aoe.maxTargets, teamTotalCoef: null,
  }));
  const rankedAoe = [...aoeSkills].sort((a, b) => num(b.radius, -1) - num(a.radius, -1));
  const aoe = rankedAoe.length ? {
    shape: rankedAoe[0].shape,
    radius: rankedAoe[0].radius,
    perHitCoef: rankedAoe[0].perHitCoef,
    perTargetBurstCoef: rankedAoe[0].perTargetBurstCoef,
    teamTotalCoef: null,
    skills: aoeSkills,
    note: 'per-target coefficient; team total depends on covered allies and is intentionally not stored',
  } : null;
  const controlDetails = known.filter((s) => s.control).map((s) => ({ prefabKey: s.prefabKey, ...s.control }));
  const controlFlags = uniq(controlDetails.flatMap((c) => Object.keys(c).filter((k) => k !== 'prefabKey')));
  const specialFlags = uniq(known.flatMap((s) => Object.keys(s.special || {}).filter((k) => {
    const v = s.special[k];
    return v !== null && v !== undefined && v !== false && k !== 'note';
  })));
  const cooldowns = known.map((s) => s.cooldown).filter((v) => v > 0);
  const rates = known.map((s) => s.skillRate).filter((v) => typeof v === 'number' && Number.isFinite(v));
  return {
    skillCount: skills.length,
    exactSkillCount: exactCount,
    partialSkillCount: partialCount,
    unknownSkillCount: unknownCount,
    coverage,
    unknownSkillFlag: unknownCount > 0 ? 1 : 0,
    partialSkillFlag: partialCount > 0 ? 1 : 0,
    effectiveAtk: atk,
    burstCoef,
    burstRawDamage,
    burstRawDamageFormula: 'stats.atk * burstCoef (no wave mods; per-target, not AOE team total)',
    primarySkill: primary ? primary.prefabKey : null,
    primarySkillIndex: primary ? primary.index : null,
    primarySkillOverTime: primary ? primary.overTime : null,
    instantBurstCoef,
    instantBurstRawDamage,
    instantBurstSkill: instantPrimary ? instantPrimary.prefabKey : null,
    overTimeSkills: known.filter((s) => s.overTime).map((s) => s.prefabKey),
    instantBurstNote: 'burstCoef/instantBurstCoef are per-target totals for one cast; overTime skills sum all ticks/fragments of one cast, so instantBurstCoef excludes them',
    hits: burstCoef != null ? primary.hits ?? null : null,
    times: burstCoef != null ? primary.hits ?? null : null,
    cooldown: primary ? primary.cooldown : null,
    initCooldown: primary ? primary.initCooldown : null,
    skillRate: primary ? primary.skillRate : null,
    skillRateMethod: primary ? primary.skillRateMethod : null,
    minCooldown: cooldowns.length ? Math.min(...cooldowns) : null,
    maxSkillRate: rates.length ? Math.max(...rates) : null,
    maxTargets: numericMaxTargets.length ? Math.max(...numericMaxTargets) : null,
    damageTypes: uniq(known.flatMap((s) => s.damageTypes)).sort(),
    targetModes: uniq(known.flatMap((s) => s.targetMode)).sort(),
    hasAoe: aoeSkills.length > 0,
    aoe,
    aoeSkills,
    unblockedOnly: known.some((s) => s.unblockedOnly),
    alignedOnly: known.some((s) => s.alignedOnly),
    unblockedOnlySkills: known.filter((s) => s.unblockedOnly).map((s) => s.prefabKey),
    alignedOnlySkills: known.filter((s) => s.alignedOnly).map((s) => s.prefabKey),
    silenceable: known.some((s) => s.silenceable),
    silenceableSkills: known.filter((s) => s.silenceable).map((s) => s.prefabKey),
    blockedBehavior: uniq(known.map((s) => s.blockedBehavior).filter(Boolean)),
    unblockedDamageReduction: known.reduce((m, s) => Math.max(m, s.unblockedDamageReduction || 0), 0),
    control: { flags: controlFlags, details: controlDetails },
    controlFlags,
    heal: known.some((s) => s.heal),
    specialFlags,
    unknownSkills: skills.filter((s) => s.status === 'unknown').map((s) => ({
      index: s.index, prefabKey: s.prefabKey, emptyBb: s.emptyBb,
      reason: s.provenance.unknownReason,
    })),
    partialSkills: skills.filter((s) => s.status === 'partial').map((s) => ({ index: s.index, prefabKey: s.prefabKey, assumptions: s.assumptions })),
    fallback: {
      used: coverage === 'unknown',
      unknownSkillFlag: unknownCount > 0 ? 1 : 0,
      strengthSource: 'attrPower',
      attrPower: num(enemy.attrPower, 0),
      panel: {
        maxHp: num(enemy.stats && enemy.stats.maxHp, 0),
        atk,
        def: num(enemy.stats && enemy.stats.def, 0),
        res: num(enemy.stats && enemy.stats.res, 0),
      },
      note: unknownCount > 0
        ? 'Some skills have no engine-resolved signature; keep unknownSkillFlag=1 and use attrPower/panel as the strength fallback. Known-skill coefficients (if any) are reported separately and must not be mistaken for full coverage.'
        : 'No fallback needed.',
    },
  };
}

/** Build one enemy record. Exported for tests. */
export function quantifyEnemy(enemy) {
  const skills = (enemy.skills || []).map((skill, i) => quantifySkill(skill, enemy, i));
  const aggregate = aggregateEnemy(enemy, skills);
  const st = enemy.stats || {};
  const base = {
    key: enemy.key,
    name: enemy.name,
    rank: enemy.rank,
    applyWay: enemy.applyWay,
    level: enemy.level,
    tags: enemy.tags || [],
    stats: {
      maxHp: num(st.maxHp, 0), atk: num(st.atk, 0), def: num(st.def, 0), res: num(st.res, 0),
      moveSpeed: num(st.moveSpeed, 0), bat: num(st.bat, 0), aspd: num(st.aspd, 100),
      rangeRadius: num(st.rangeRadius, 0), rawRangeRadius: num(st.rawRangeRadius, 0),
      blockCnt: num(st.blockCnt, 0), dmgType: st.dmgType || null, dmgTypes: st.dmgTypes || [],
      immunities: st.immunities || {}, attackIntervalSec: attackIntervalSec(st),
    },
    attrPower: num(enemy.attrPower, 0),
    be: num(enemy.be, 0),
    beFactor: num(enemy.beFactor, 1),
    isFlyEnemy: !!enemy.isFlyEnemy,
    hasSkills: skills.length > 0,
    skillCount: skills.length,
    skills,
    aggregate,
  };
  return base;
}

/** Build the complete deterministic report object. Exported for tests. */
export function buildReport(enemies, { registry = SKILL_REGISTRY } = {}) {
  const enemyList = Object.values(enemies);
  const records = enemyList.map(quantifyEnemy);
  const allSkills = records.flatMap((e) => e.skills.map((s) => ({ ...s, enemyKey: e.key })));
  const counts = { full: 0, partial: 0, unknown: 0 };
  for (const e of records) counts[e.aggregate.coverage] += 1;
  const withSkills = records.filter((e) => e.hasSkills);
  const wsCounts = { full: 0, partial: 0, unknown: 0 };
  for (const e of withSkills) wsCounts[e.aggregate.coverage] += 1;
  const skillCounts = { exact: 0, partial: 0, unknown: 0 };
  for (const s of allSkills) skillCounts[s.status === 'exact' ? 'exact' : s.status] += 1;
  const emptyBbSkills = allSkills.filter((s) => s.emptyBb);
  const nonEmptyBbSkills = allSkills.filter((s) => !s.emptyBb);
  const byBb = (list) => {
    const o = { total: list.length, exact: 0, partial: 0, unknown: 0 };
    for (const s of list) o[s.status] += 1;
    return o;
  };
  const emptyBbSummary = { ...byBb(emptyBbSkills), unknownWithNumericCoef: emptyBbSkills.filter((s) => s.status === 'unknown' && s.perTargetCoef != null).length };
  const nonEmptyBbSummary = byBb(nonEmptyBbSkills);

  const prefabMap = new Map();
  for (const s of allSkills) {
    if (!prefabMap.has(s.prefabKey)) {
      prefabMap.set(s.prefabKey, {
        prefabKey: s.prefabKey,
        inRegistry: !!registry[s.prefabKey],
        skillRecords: 0, enemies: [], exact: 0, partial: 0, unknown: 0,
        emptyBb: 0, numericCoefResolved: 0, reasons: [], engine: [],
      });
    }
    const p = prefabMap.get(s.prefabKey);
    p.skillRecords += 1;
    if (!p.enemies.includes(s.enemyKey)) p.enemies.push(s.enemyKey);
    p[s.status] += 1;
    if (s.emptyBb) p.emptyBb += 1;
    if (s.perTargetCoef != null) p.numericCoefResolved += 1;
    if (s.status === 'unknown') {
      const reason = s.provenance.unknownReason || 'unresolved';
      if (!p.reasons.includes(reason)) p.reasons.push(reason);
    }
    for (const src of s.provenance.engine || []) {
      if (!p.engine.some((x) => x.file === src.file && x.fn === src.fn && String(x.lines) === String(src.lines))) p.engine.push(src);
    }
  }
  const prefabAudit = [...prefabMap.values()].sort((a, b) =>
    b.unknown - a.unknown || b.skillRecords - a.skillRecords || String(a.prefabKey).localeCompare(String(b.prefabKey)));
  const unknownPrefabs = prefabAudit.filter((p) => p.unknown > 0).map((p) => ({
    prefabKey: p.prefabKey, unknownOccurrences: p.unknown, skillRecords: p.skillRecords,
    enemies: p.enemies, reasons: p.reasons, inRegistry: p.inRegistry,
  }));

  return {
    schemaVersion: SCHEMA_VERSION,
    inputs: {
      enemiesPath: ENEMIES_REL,
      registryPath: REGISTRY_REL,
      enemyCount: enemyList.length,
      skillRecordCount: allSkills.length,
      enemiesWithSkills: withSkills.length,
      enemiesWithoutSkills: enemyList.length - withSkills.length,
      distinctPrefabKeys: prefabMap.size,
      emptyBbSkillRecords: emptyBbSkills.length,
    },
    policy: {
      perTargetOnly: 'perTargetCoef/burstCoef are per-target caps for one cast; aoe is separate and team total is never summed into burst',
      coverage: 'full = every skill exact (or no skills); partial = at least one partial and no unknown; unknown = at least one unresolved skill',
      unknown: 'unknown skills keep raw bb, unknownSkillFlag=1, null coefficients; aggregate.fallback uses attrPower/panel stats',
      skillRate: 'estimate: 1/cooldown, or 1/((spCost+1)*attackIntervalSec) for attack-SP skills; else null with method recorded',
      overTime: 'overTime=true means perTargetCoef sums every tick/fragment of one cast (channel, zone, orbiting fragment); instantBurstCoef excludes those skills',
      aggregateBooleans: 'unblockedOnly / alignedOnly / silenceable / hasAoe are OR over known skills; use per-skill fields for precise gating. unknownSkillFlag=1 means the aggregate is incomplete',
      engine: 'engine source lines are 1-based inclusive ranges in the current checkout; comments and constants are quoted in the registry',
    },
    coverage: {
      enemies: {
        total: records.length,
        full: counts.full,
        partial: counts.partial,
        unknown: counts.unknown,
        noSkills: records.filter((e) => !e.hasSkills).length,
        withSkills: withSkills.length,
        withSkillsFull: wsCounts.full,
        withSkillsPartial: wsCounts.partial,
        withSkillsUnknown: wsCounts.unknown,
        unknownEnemies: records.filter((e) => e.aggregate.coverage === 'unknown').map((e) => e.key),
        partialEnemies: records.filter((e) => e.aggregate.coverage === 'partial').map((e) => e.key),
      },
      skills: {
        total: allSkills.length,
        exact: skillCounts.exact,
        partial: skillCounts.partial,
        unknown: skillCounts.unknown,
        emptyBb: emptyBbSummary,
        nonEmptyBb: nonEmptyBbSummary,
      },
      registry: {
        entries: Object.keys(registry).length,
        prefabsInData: prefabMap.size,
        prefabsWithAnyExact: prefabAudit.filter((p) => p.exact > 0).length,
        prefabsWithAnyPartial: prefabAudit.filter((p) => p.partial > 0).length,
        prefabsWithAnyUnknown: prefabAudit.filter((p) => p.unknown > 0).length,
      },
      unknownPrefabs,
    },
    prefabAudit,
    enemies: records,
  };
}

export function readEnemies(file = ENEMIES_PATH) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** Read source data + build; optionally write the pretty report (no timestamps, so reruns are byte-identical). */
export function generate({ enemiesPath = ENEMIES_PATH, outPath = REPORT_PATH, write = true } = {}) {
  const enemies = readEnemies(enemiesPath);
  const report = buildReport(enemies);
  const json = JSON.stringify(report, null, 2) + '\n';
  if (write) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json, 'utf8');
  }
  return { report, json };
}

function main() {
  const { report, json } = generate();
  const c = report.coverage;
  process.stdout.write(JSON.stringify({
    report: REPORT_REL,
    bytes: Buffer.byteLength(json),
    enemies: c.enemies,
    skills: c.skills,
    registry: c.registry,
    unknownPrefabs: c.unknownPrefabs.map((p) => `${p.prefabKey}x${p.unknownOccurrences}`),
  }, null, 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
