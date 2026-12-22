// Deterministic operator quantifier for the layout RL prototype.
//
// Reads data/versions/act3autochess-v3_1_1/chess.json (+ garrisons.json for layer rules), resolves the SELECTED
// skill (chess.skill) from the data blackboard and centralized/versioned text rules, adds talent/garrison mechanism
// summaries, and writes tools/ai/rl/out/layout-min/operator-quantification-report.json.
//
// Run:  node tools/ai/rl/layout_min/operator_quantify.mjs
// Test: node --test tools/ai/rl/layout_min/operator_quantify.selftest.mjs
//
// Contract (schemaVersion operator-quantification-v1):
//   * `burstCoefTotal` is atk_scale × hitsPerTarget × targetsPerAttack for one attack/combo when targets are finite.
//     `burstCoefPerTarget` is atk_scale × hitsPerTarget. For random N-shot volleys (rounds of N independent shots,
//     e.g. 霍尔海雅 S2) total = perHit × shots and per-target cap = perHit × shots, NOT shots×shots.
//     For AOE/unbounded targetModeCode=10, team total is unknown: burstCoefTotal=null, burstCoef=per-target cap.
//   * hitsPerTarget (multiple hits on the SAME target) and targetsPerAttack (different targets) are separate.
//   * targetModeCode: 10 = AOE / unbounded, otherwise the actual target count (1..9; >9 is encoded 10).
//   * sustained: normalDps (normal attacks), skillDpsPerTarget / skillDpsTotal (while skill active), uptime estimate
//     from SP/attack-interval (method recorded; approximate), averageDps*. Burst and sustained are different fields.
//   * heal: heal flag from the same rule as serve_min (dmgType heal / attackKind heal / profession MEDIC); skill-level
//     healing is also detected from heal_scale / attack@heal_scale / atk_to_hp_recovery_ratio and description rules.
//     Heal skills never contribute damage DPS; they get heal* fields.
//   * control: canonical keys from skill/talent blackboard leaves; text-only control is explicit partial (duration/
//     probability may be null). No fabricated durations.
//   * coverage.status is the selected-skill resolution: exact | partial | unknown | none (no skill). Mechanism
//     coverage (talents/garrisons/module) is reported separately, so a fully resolved skill is not downgraded by an
//     unmodelled non-combat garrison text.
//   * deterministic: no timestamps, stable key order, byte-identical reruns.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  TEXT_RULES, TEXT_RULES_VERSION, CONTROL_LEAF_MAP, CONTROL_TEXT, CONTROL_KEYS, SKILL_OVERRIDES, PROFESSION_CN,
} from './operator_semantics_registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../../../..');
export const VERSION_DIR_REL = 'data/versions/act3autochess-v3_1_1';
export const CHESS_REL = `${VERSION_DIR_REL}/chess.json`;
export const GARRISONS_REL = `${VERSION_DIR_REL}/garrisons.json`;
export const CHESS_PATH = path.join(REPO_ROOT, CHESS_REL);
export const GARRISONS_PATH = path.join(REPO_ROOT, GARRISONS_REL);
export const REPORT_REL = 'tools/ai/rl/out/layout-min/operator-quantification-report.json';
export const REPORT_PATH = path.join(REPO_ROOT, REPORT_REL);
export const REGISTRY_REL = 'tools/ai/rl/layout_min/operator_semantics_registry.mjs';
export const SCHEMA_VERSION = 'operator-quantification-v1';

const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v) ? +v : d));
const hasNum = (v) => typeof v === 'number' && Number.isFinite(v);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const uniq = (xs) => [...new Set(xs)];
const round3 = (v) => (hasNum(v) ? Math.round(v * 1000) / 1000 : v);

/** Last semantic segment of a blackboard key: `attack@atk_scale` -> atk_scale, `a.b.atk` -> atk, `attack@s2_atk_scale` -> s2_atk_scale. */
export function keyLeaf(key) {
  const last = key.includes('.') ? key.slice(key.lastIndexOf('.') + 1) : key;
  return last.includes('@') ? last.slice(last.lastIndexOf('@') + 1) : last;
}
function entriesOf(bb) {
  return Object.entries(bb || {}).filter(([, v]) => hasNum(v)).map(([key, value]) => ({ key, value, leaf: keyLeaf(key), bracket: key.includes('[') }));
}

const SAFE_UTILITY_LEAVES = new Set([
  'atk', 'def', 'max_hp', 'magic_resistance', 'block_cnt', 'attack_speed', 'base_attack_time', 'duration', 'interval', 'cost',
  'sp', 'hp_ratio', 'sp_min', 'sp_max', 'max_stack_cnt', 'value', 'cnt', 'prob', 'probability', 'talent_scale', 'talent_range_flag',
  'shield_scale_skill', 'shield_scale', 'dynamic', 'damage_resistance', 'taunt_level', 'respawn_time', 'move_speed', 'lifepoint',
  'hp_recovery_per_sec_by_max_hp_ratio', 'atk_to_hp_recovery_ratio', 'max_hp_ratio', 'dynamic_dec_per_sec', 'overwrite_ratio',
  'change_cnt', 'damage_scale_display', 'cost_reduce_max', 'max_trigger_cnt', 'bonus_duration', 'not_combat', 'skill_max_trigger_time',
  'sp_recovery_ratio', 'hp_recovery_per_sec_ratio', 'trigger_time', 'max_target_cnt', 'ep_damage_resistance', 'attack_speed_add',
  'move_speed_add', 'atk_add', 'max_hp_add', 'def_add', 'res_add', 'attack_speed_per_stack', 'max_attack_speed', 'damage_scale_per_stack',
  'max_damage_scale', 'shield', 'barrier', 'ep_heal_ratio', 'element_heal_ratio', 'max_target', 'atk_scale', 'talent_range_flag',
]);
const SECONDARY_RELEVANT_RE = /(atk_scale|damage_scale|heal_scale|extra_ep|ep_damage_ratio|atk_to_hp|max_target|times|stun|sluggish|levitate|cold|frozen|sleep|silence|bind|force|tremble|fear|disarm|weightless|fragile)/;

function pickPreferred(cands, preferred) {
  if (!cands.length) return null;
  for (const p of preferred) {
    const hit = cands.find((e) => e.key === p);
    if (hit) return hit;
  }
  return [...cands].sort((a, b) => a.key.localeCompare(b.key))[0];
}

/** Recognised primary damage/heal inputs from the numeric blackboard. */
function scanPrimary(bb) {
  const entries = entriesOf(bb);
  const noBracket = entries.filter((e) => !e.bracket);
  const scaleCands = noBracket.filter((e) => e.leaf.endsWith('atk_scale') && !/(_1|_2|_ep|extra_ep)$/.test(e.leaf));
  const timesCands = noBracket.filter((e) => e.leaf === 'times');
  const targetCands = noBracket.filter((e) => e.leaf === 'max_target');
  const healCands = noBracket.filter((e) => e.leaf.endsWith('heal_scale') || e.leaf === 'atk_to_hp_recovery_ratio');
  const probCands = noBracket.filter((e) => e.leaf === 'prob' || e.leaf === 'probability');
  const epCands = noBracket.filter((e) => e.leaf.endsWith('ep_damage_ratio') || e.leaf === 'extra_ep_damage_scale');
  const atkBuffEntry = entries.find((e) => e.key === 'atk');
  const batEntry = entries.find((e) => e.key === 'base_attack_time');
  const aspdEntry = entries.find((e) => e.key === 'attack_speed');
  return {
    entries,
    scale: pickPreferred(scaleCands, ['atk_scale', 'attack@atk_scale']),
    scaleCandidates: scaleCands,
    times: pickPreferred(timesCands, ['attack@times', 'times']),
    timesCandidates: timesCands,
    target: pickPreferred(targetCands, ['attack@max_target', 'max_target']),
    targetCandidates: targetCands,
    heal: pickPreferred(healCands, ['attack@heal_scale', 'heal_scale', 'attack@atk_to_hp_recovery_ratio']),
    healCandidates: healCands,
    prob: pickPreferred(probCands, ['attack@prob', 'prob', 'probability']),
    ep: epCands.length ? epCands : [],
    atkBuff: atkBuffEntry || null,
    baseAttackTime: batEntry || null,
    attackSpeed: aspdEntry || null,
  };
}

/** Chinese/Arabic small counts used by description rules (e.g. 三连击, 同时攻击两个). */
export function looseNumber(s) {
  if (typeof s === 'number' && Number.isFinite(s)) return s;
  const t = String(s ?? '').trim();
  if (/^\d+(?:\.\d+)?$/.test(t)) return +t;
  const d = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  if (t === '十') return 10;
  if (/^十[一二三四五六七八九]$/.test(t)) return 10 + d[t[1]];
  if (/^[一二两三四五六七八九]十$/.test(t)) return d[t[0]] * 10;
  if (/^[一二两三四五六七八九]十[一二三四五六七八九]$/.test(t)) return d[t[0]] * 10 + d[t[2]];
  return d[t] != null ? d[t] : null;
}

function textMatch(rules, desc) {
  for (const r of rules) {
    const m = r.regex.exec(desc);
    if (m) {
      const v = m[1] != null ? looseNumber(m[1]) : null;
      return { rule: r, match: m[0], value: v != null && Number.isFinite(v) ? v : null };
    }
  }
  return null;
}

/** Control entries from numeric leaves plus centralized text rules. */
export function extractControls(bb, desc, { sourcePrefix = 'skill.bb', allowText = true, hpRatio = null } = {}) {
  const entries = entriesOf(bb);
  const probEntry = entries.find((e) => e.leaf === 'prob' || e.leaf === 'probability');
  const list = [];
  const textApps = [];
  const partialReasons = [];
  const byKey = new Map();
  for (const e of entries) {
    const key = CONTROL_LEAF_MAP[e.leaf];
    if (!key) continue;
    const isForce = key === 'force';
    const rec = {
      control: key,
      durationSec: isForce ? null : e.value,
      magnitude: isForce ? e.value : null,
      probability: probEntry ? probEntry.value : null,
      probabilityIsDefaultOne: !probEntry && !isForce,
      perHit: sourcePrefix.startsWith('skill'),
      textDerived: false,
      source: `${sourcePrefix}:${e.key}`,
      ruleId: null,
    };
    list.push(rec);
    byKey.set(key, rec);
    if (e.bracket) partialReasons.push(`control ${key} comes from a bracket secondary key ${e.key}`);
  }
  if (allowText) {
    for (const term of CONTROL_TEXT) {
      const key = term.key;
      if (byKey.has(key)) continue;
      const idx = desc.indexOf(term.label);
      if (idx < 0) continue;
      if (key === 'weightless' && hasNum(hpRatio)) {
        // Aura-style weightless conditioned on an HP threshold (e.g. 霍尔海雅 曾有羽翼): no duration; the rule is exact.
        const rec = {
          control: key, durationSec: null, probability: null, condition: `hpRatio > ${hpRatio}`, persistentCondition: true,
          perHit: false, textDerived: true, exactRule: true, source: `${sourcePrefix}:description-rule:weightless-hp-ratio`,
          ruleId: 'talent-weightless-hp-ratio',
        };
        list.push(rec);
        byKey.set(key, rec);
        textApps.push({ ruleId: rec.ruleId, field: 'control.weightless', match: term.label, value: hpRatio, source: sourcePrefix });
        continue;
      }
      const around = desc.slice(Math.max(0, idx - 20), idx + 32);
      const dm = /(\d+(?:\.\d+)?)\s*秒/.exec(around);
      const pm = /(\d+(?:\.\d+)?)\s*%\s*的?概率|概率[^0-9]{0,6}(\d+(?:\.\d+)?)\s*%/.exec(around);
      const duration = dm ? +dm[1] : null;
      const probability = pm ? +(pm[1] ?? pm[2]) : null;
      const rec = {
        control: key, durationSec: duration, probability, probabilityIsDefaultOne: probability == null && false,
        condition: null, persistentCondition: false, perHit: sourcePrefix.startsWith('skill'), textDerived: true, exactRule: false,
        source: `${sourcePrefix}:description-rule:${term.label}`, ruleId: `control-text-${key}`,
      };
      list.push(rec);
      byKey.set(key, rec);
      textApps.push({ ruleId: rec.ruleId, field: `control.${key}`, match: term.label, durationSec: duration, probability, source: sourcePrefix });
      if (duration == null) partialReasons.push(`control ${key} only from description (no bb duration)`);
      else partialReasons.push(`control ${key} from description rule (text-derived duration)`);
    }
  }
  return { list, textApps, partialReasons };
}

function edgeKeys() {
  return {
    overlay: [
      { file: 'server/sim/content/kits/ops/op-amgoat.js', lines: [37, 42], fn: 'S3 火山' },
      { file: 'server/sim/content/kits/ops/chess_char_3_21-archet.js', lines: [36, 44], fn: 'S3 箭矢·暴风' },
      { file: 'server/sim/content/kits/ops/op-heyak.js', lines: [152, 155], fn: 'S2 群星逶迤' },
      { file: 'server/sim/content/kits/ops/chess_char_6_20-agoat2.js', lines: [88, 97], fn: 'S3 火山回响' },
    ],
    layerPosition: [{ file: 'server/sim/content/garrisons/meta.js', lines: [210, 223], fn: 'H.SERVER_ADD_BOND_POSITION' }],
    layerRefresh: [{ file: 'server/sim/content/garrisons/meta.js', lines: [245, 266], fn: 'H.SERVER_GAIN_BOND_LAYER_BY_REFRESH_CNT' }],
  };
}

function computeUptime(chess, skill, bb) {
  const type = skill.skillType || null;
  const spType = skill.spType || null;
  const duration = hasNum(skill.duration) && skill.duration > 0 ? skill.duration : (hasNum(bb.duration) && bb.duration > 0 && type === 'PASSIVE' ? bb.duration : 0);
  const spCost = Math.max(0, num(skill.spCost, 0));
  const st = chess.stats || {};
  const bat = Math.max(0.1, num(st.bat, 1));
  const aspd = clamp(num(st.aspd, 100), 20, 600);
  const interval = Math.max(1, Math.round((bat * 100 / aspd) * 30)) / 30;
  if (type === 'PASSIVE' || spType === 'ON_DEPLOY') {
    return { durationSec: duration, uptime: null, method: 'passive-or-on-deploy: no sustained uptime (duration/one-shot only)' };
  }
  if (duration <= 0) return { durationSec: 0, uptime: null, method: 'duration<=0: instant/charge skill, no sustained uptime' };
  if (spType === 'INCREASE_WITH_TIME') {
    const rate = Math.max(0.001, num(st.spRecovery, 1));
    const downtime = spCost / rate;
    return { durationSec: duration, uptime: duration / (duration + downtime), method: `duration / (duration + spCost/spRecovery=${spCost}/${rate})` };
  }
  if (spType === 'INCREASE_WHEN_ATTACK') {
    const per = Math.max(1, num(skill.increment, 1));
    const attacks = spCost > 0 ? Math.ceil(spCost / per) : 0;
    const downtime = attacks * interval;
    return { durationSec: duration, uptime: duration / (duration + downtime), method: `duration / (duration + ceil(spCost/increment)*attackIntervalSec=${attacks}*${round3(interval)})` };
  }
  if (spType === 'INCREASE_WHEN_TAKEN_DAMAGE') {
    return { durationSec: duration, uptime: null, method: 'INCREASE_WHEN_TAKEN_DAMAGE: uptime depends on incoming damage' };
  }
  return { durationSec: duration, uptime: null, method: `unhandled spType ${spType}` };
}

/**
 * Resolve one operator's selected skill. Exported for tests.
 * Returns { skill: detailed, applications, reasons } where skill.status is exact|partial|unknown.
 */
export function resolveSelectedSkill(chess, skill) {
  if (!skill || !skill.skillId) {
    const st = chess.stats || {};
    const healOperator = chess.dmgType === 'heal' || chess.attackKind === 'heal' || chess.profession === 'MEDIC';
    const atk = num(st.atk, 0);
    const bat = Math.max(0.1, num(st.bat, 1));
    const aspd = num(st.aspd, 100);
    const normalDps = healOperator ? 0 : atk * (aspd / 100) / bat;
    return {
      skill: {
        exists: false, skillId: null, prefabId: null, name: null, skillKind: 'none', status: 'none', coverage: 'none',
        damageTypes: [], perHitCoef: null, hitsPerTarget: null, targetsPerAttack: null, pattern: null, targetModeCode: null,
        burstCoefPerTarget: null, burstCoefTotal: null, burstCoef: null, burstRawDamagePerTarget: null, burstRawDamageTotal: null,
        burstRawDamage: null, normalDps: round3(normalDps), skillDpsPerTarget: 0, skillDpsTotal: 0, skillDps: 0, durationSec: 0, uptime: null,
        uptimeMethod: null, averageDpsPerTarget: round3(normalDps), averageDpsTotal: round3(normalDps), control: [], controlFlags: [], heal: null,
        reasons: [], textRuleApplications: [], engine: [], notes: 'no selected skill (DIY/placeholder or plain operator): normal-attack DPS only', provenance: { source: 'chess.skill=null' },
      },
      applications: [], reasons: [], skillKind: 'none', status: 'none',
    };
  }
  const bb = skill.bb || {};
  const desc = String(skill.desc || '');
  const prime = scanPrimary(bb);
  const st = chess.stats || {};
  const atk = num(st.atk, 0);
  const bat = Math.max(0.1, num(st.bat, 1));
  const aspd = num(st.aspd, 100);
  const healOperator = chess.dmgType === 'heal' || chess.attackKind === 'heal' || chess.profession === 'MEDIC';
  const overrideFn = SKILL_OVERRIDES[skill.skillId || skill.prefabId] || null;
  const override = overrideFn ? (overrideFn(chess, skill) || null) : null;
  const reasons = [];
  const applications = [];
  const usedKeys = new Set();

  // ------- control (skill blackboard + centralized text rules) -------
  const controlRes = extractControls(bb, desc, { sourcePrefix: 'skill.bb', allowText: true });
  for (const r of controlRes.partialReasons) reasons.push(r);
  for (const a of controlRes.textApps) applications.push({ ...a, scope: 'skill' });

  // ------- text rules for damage/heal shape -------
  const textHits = prime.times ? null : textMatch(TEXT_RULES.hits, desc);
  const textTargets = prime.target ? null : textMatch(TEXT_RULES.targets, desc);
  const textScale = prime.scale ? null : textMatch(TEXT_RULES.scale, desc);
  const textHeal = prime.heal ? null : textMatch(TEXT_RULES.heal, desc);
  const textAoe = textMatch(TEXT_RULES.aoe, desc);
  const healAoe = /所有友方|范围内所有友方|范围内所有单位|全体友方/.test(desc);

  // ------- primary model selection -------
  let model;
  if (override) {
    model = { ...override };
    for (const r of model.reasons || []) reasons.push(r);
  } else {
    const hasDamageSignals = !!(prime.scale || prime.times || prime.target || prime.atkBuff || prime.baseAttackTime || prime.attackSpeed || textScale || textHits || textAoe || /造成.{0,12}伤害|攻击造成|攻击变为/.test(desc));
    const hasHealSignals = !!(prime.heal || textHeal || healOperator);
    const stopsAttack = /停止攻击|不进行(?:普通)?攻击|无法攻击|不再攻击/.test(desc);
    let kind;
    if (healOperator) kind = 'heal';
    else if (hasHealSignals && !hasDamageSignals) kind = 'heal';
    else if (hasDamageSignals) kind = 'damage';
    else kind = 'utility';
    if (kind === 'damage' || kind === 'heal') {
      const shotsRule = textHits && textHits.rule.kind === 'shots';
      const hitsRule = textHits && textHits.rule.kind === 'hits';
      const hitsPerTarget = prime.times ? Math.max(1, Math.floor(prime.times.value)) : textHits ? Math.max(1, Math.floor(textHits.value)) : 1;
      const targetsText = textTargets ? Math.max(1, Math.floor(textTargets.value)) : null;
      let targets = prime.target ? Math.max(1, Math.floor(prime.target.value)) : targetsText;
      let targetModeCode;
      let aoe = null;
      let targetCountExact = !!(prime.target || textTargets);
      let randomShots = shotsRule;
      let shots = shotsRule ? Math.max(1, Math.floor(textHits.value)) : null;
      if (targets != null) targetModeCode = targets > 9 ? 10 : targets;
      else if (randomShots) {
        targets = Math.min(9, shots);
        targetModeCode = shots > 9 ? 10 : shots;
      } else if (textAoe || (kind === 'heal' && healAoe)) {
        targetModeCode = 10;
        aoe = {
          shape: /周围|附近/.test(textAoe ? desc : '') ? 'around' : /直线|整行|整列/.test(desc) ? 'line' : 'area',
          radius: null,
          source: `description-rule:${textAoe ? textAoe.rule.id : 'heal-all-allies'}`,
        };
        const radiusKey = prime.entries.find((e) => e.leaf === 'range_radius' || e.leaf === 'projectile_range');
        if (radiusKey) { aoe.radius = radiusKey.value; aoe.radiusSource = radiusKey.key; }
      } else { targets = 1; targetModeCode = 1; }
      if (!prime.target && !textTargets && (textAoe || randomShots || (kind === 'heal' && healAoe))) targetCountExact = false;
      if (kind === 'damage') {
        const scale = prime.scale ? prime.scale.value : textScale ? textScale.value / 100 : 1;
        const atkMod = 1 + (prime.atkBuff ? prime.atkBuff.value : 0);
        const perHitCoef = atkMod * scale;
        let pattern;
        if (randomShots) pattern = 'randomShots';
        else if (targetModeCode === 10) pattern = 'aoe';
        else if (targets > 1 && hitsPerTarget > 1) pattern = 'multiTargetHitsEach';
        else if (targets > 1) pattern = 'multiTargetEachHit';
        else if (hitsPerTarget > 1) pattern = 'singleTargetMultiHit';
        else pattern = 'singleTarget';
        model = {
          kind: 'damage', damageTypes: [chess.dmgType || 'phys'], perHitCoef, hitsPerTarget, targetsPerAttack: targets,
          shots, pattern, targetModeCode, aoe, targetCountExact, randomShots,
        };
        if (prime.scale) usedKeys.add(prime.scale.key);
        if (prime.times) usedKeys.add(prime.times.key);
        if (prime.target) usedKeys.add(prime.target.key);
        if (prime.atkBuff) usedKeys.add(prime.atkBuff.key);
        if (!prime.scale && textScale) { applications.push({ ruleId: textScale.rule.id, field: 'atkScale', match: textScale.match, value: textScale.value / 100, scope: 'skill' }); reasons.push(`atk scale from description rule ${textScale.rule.id}`); }
        if (!prime.times && textHits) { applications.push({ ruleId: textHits.rule.id, field: textHits.rule.field, match: textHits.match, value: textHits.value, scope: 'skill' }); reasons.push(`hits from description rule ${textHits.rule.id}`); }
        if (!prime.target && textTargets) { applications.push({ ruleId: textTargets.rule.id, field: 'targets', match: textTargets.match, value: textTargets.value, scope: 'skill' }); reasons.push(`target count from description rule ${textTargets.rule.id}`); }
        if (!prime.target && !textTargets && textAoe) { applications.push({ ruleId: textAoe.rule.id, field: 'aoe', match: textAoe.match, scope: 'skill' }); reasons.push(`target mode (AOE/unbounded) from description rule ${textAoe.rule.id}`); }
        if (!prime.scale && !textScale && /造成.{0,12}伤害|攻击造成|攻击变为/.test(desc)) reasons.push('damage description without a parsed multiplier; base 1 used');
        if (!prime.scale && !prime.times && !prime.atkBuff && !prime.baseAttackTime && !prime.attackSpeed && !textScale && !textHits) reasons.push('damage skill model uses normal-attack defaults (no modifier key)');
      } else {
        let healScale = prime.heal ? prime.heal.value : textHeal ? textHeal.value / 100 : (healOperator ? 1 : null);
        const atkMod = 1 + (prime.atkBuff ? prime.atkBuff.value : 0);
        const perHitHeal = healScale != null ? atkMod * healScale : null;
        let pattern;
        if (randomShots) pattern = 'randomShots';
        else if (targetModeCode === 10) pattern = 'aoeHeal';
        else if (targets > 1) pattern = 'multiTargetHeal';
        else pattern = 'singleTargetHeal';
        model = {
          kind: 'heal', damageTypes: [], perHitCoef: null, hitsPerTarget, targetsPerAttack: targets, shots, pattern,
          targetModeCode, aoe, targetCountExact, randomShots, healScale, healPerHitCoef: perHitHeal,
          healPeriodic: !!(prime.heal && prime.heal.leaf === 'atk_to_hp_recovery_ratio') || /每秒|持续回复/.test(desc),
        };
        if (prime.heal) usedKeys.add(prime.heal.key);
        if (prime.times) usedKeys.add(prime.times.key);
        if (prime.target) usedKeys.add(prime.target.key);
        if (prime.atkBuff) usedKeys.add(prime.atkBuff.key);
        if (!prime.heal && textHeal) { applications.push({ ruleId: textHeal.rule.id, field: 'healScale', match: textHeal.match, value: textHeal.value / 100, scope: 'skill' }); reasons.push(`heal scale from description rule ${textHeal.rule.id}`); }
        if (!prime.heal && textHeal == null && healOperator) reasons.push('heal operator without heal_scale/attack@heal_scale; base heal 1×ATK assumed');
        if (!prime.times && textHits) { applications.push({ ruleId: textHits.rule.id, field: textHits.rule.field, match: textHits.match, value: textHits.value, scope: 'skill' }); reasons.push(`heal hits from description rule ${textHits.rule.id}`); }
        if (!prime.target && textTargets) { applications.push({ ruleId: textTargets.rule.id, field: 'targets', match: textTargets.match, value: textTargets.value, scope: 'skill' }); reasons.push(`heal target count from description rule ${textTargets.rule.id}`); }
        if (textAoe && targetModeCode === 10) { applications.push({ ruleId: textAoe.rule.id, field: 'aoe', match: textAoe.match, scope: 'skill' }); reasons.push(`heal target mode from description rule ${textAoe.rule.id}`); }
        if (healAoe && targetModeCode === 10) reasons.push('heal targets all allies in range/field from description rule heal-all-allies');
        if (healScale == null) reasons.push('heal skill without numeric heal scale');
      }
      if (prime.baseAttackTime) usedKeys.add(prime.baseAttackTime.key);
      if (prime.attackSpeed) usedKeys.add(prime.attackSpeed.key);
    } else {
      const recognizedUtilityKey = prime.entries.some((e) => !e.bracket && SAFE_UTILITY_LEAVES.has(e.leaf) && !['prob', 'probability', 'atk_scale', 'max_target'].includes(e.leaf));
      const descUtility = /攻击力|防御力|生命上限|法术抗性|阻挡数|部署费用|技力|攻击速度|治疗|护盾|屏障|嘲讽|抵抗|免疫/.test(desc);
      const kindIsUnknown = !recognizedUtilityKey && !descUtility && !stopsAttack;
      model = {
        kind: kindIsUnknown ? 'unknown' : 'utility', damageTypes: [], perHitCoef: null, hitsPerTarget: null, targetsPerAttack: null,
        shots: null, pattern: null, targetModeCode: null, aoe: null, targetCountExact: false, stopsAttack,
      };
      if (kindIsUnknown) reasons.push('no recognized damage/heal/utility effect in blackboard or description; mechanism unresolved');
      if (prime.atkBuff) usedKeys.add(prime.atkBuff.key);
      if (prime.baseAttackTime) usedKeys.add(prime.baseAttackTime.key);
      if (prime.attackSpeed) usedKeys.add(prime.attackSpeed.key);
      if (stopsAttack) reasons.push('skill stops normal attacks (description rule)');
    }
  }

  // ------- secondary / unmodelled combat-relevant bb keys -------
  // Registry overrides state the exact model from the named engine kit, so the generic unmodeled-key scan is skipped
  // for them (their consumed keys are documented in the override's engine refs).
  if (!override) for (const e of prime.entries) {
    if (usedKeys.has(e.key)) continue;
    if (CONTROL_LEAF_MAP[e.leaf]) continue;
    if (e.leaf === 'prob' || e.leaf === 'probability') continue;
    if (e.key === 'atk' || e.key === 'base_attack_time' || e.key === 'attack_speed' || e.key === 'duration') continue;
    if (SAFE_UTILITY_LEAVES.has(e.leaf) && !e.bracket) continue;
    if (SECONDARY_RELEVANT_RE.test(e.leaf) || (e.bracket && /(atk|damage|heal|stun|sluggish|levitate|force|prob)/.test(e.key))) {
      reasons.push(`secondary/unmodeled combat bb key ${e.key}=${e.value}`);
    }
  }
  // second primary candidates (e.g. atk_scale_1 + atk_scale_2) are not folded into one number
  if (!override) {
    if (prime.scaleCandidates.length > 1) reasons.push(`multiple primary atk_scale candidates: ${prime.scaleCandidates.map((e) => e.key).join(',')}`);
    if (prime.timesCandidates.length > 1) reasons.push(`multiple times candidates: ${prime.timesCandidates.map((e) => e.key).join(',')}`);
    if (prime.targetCandidates.length > 1) reasons.push(`multiple max_target candidates (e.g. chain/bounce targets): ${prime.targetCandidates.map((e) => e.key).join(',')}`);
    if (prime.healCandidates.length > 1) reasons.push(`multiple heal_scale candidates: ${prime.healCandidates.map((e) => e.key).join(',')}`);
  }
  // Description hints that are not modelled: extra strikes, healing on a damage skill, chain/bounce beyond max_target.
  const extraStrike = /额外(?:斩击|攻击|命中|造成)[^。；\n]{0,12}?([一二两三四五六七八九十\d]+)次/.exec(desc);
  if (extraStrike && !override) reasons.push(`description mentions extra strikes (${extraStrike[0]}); extra hits not modelled`);
  if (!override && model.kind === 'damage' && /治疗|恢复.{0,8}生命|回复.{0,8}生命/.test(desc)) {
    reasons.push('description mentions healing alongside a damage skill; only damage model resolved');
  }
  if (!override && model.kind === 'utility' && /造成.{0,12}伤害|攻击力提升至|攻击变为|同时攻击|连击|连发/.test(desc)) {
    reasons.push('description mentions attack/damage behavior but no damage model was resolved (utility fallback)');
  }

  // ------- derived numbers -------
  if (model.kind === 'heal' && !hasNum(model.healPerHitCoef) && hasNum(model.healScale)) {
    model.healPerHitCoef = (1 + (prime.atkBuff ? prime.atkBuff.value : 0)) * model.healScale;
  }
  const atkScale = model.kind === 'damage' ? model.perHitCoef : null;
  const perHit = model.kind === 'damage' ? model.perHitCoef : (model.kind === 'heal' ? model.healPerHitCoef : null);
  const hitsPerTarget = model.hitsPerTarget;
  const targets = model.targetsPerAttack;
  const isRandom = model.pattern === 'randomShots';
  const aoeUnbounded = model.targetModeCode === 10;
  const perTargetFactor = isRandom ? (model.shots || hitsPerTarget || 1) : (hitsPerTarget || 1);
  const burstCoefPerTarget = model.kind === 'damage' && hasNum(perHit) ? perHit * perTargetFactor : (model.kind === 'heal' && hasNum(perHit) ? null : null);
  let burstCoefTotal = null;
  if (model.kind === 'damage') {
    if (aoeUnbounded) burstCoefTotal = null;
    else if (isRandom) burstCoefTotal = perHit * (model.shots || 1);
    else if (hasNum(targets)) burstCoefTotal = perHit * (hitsPerTarget || 1) * targets;
    else burstCoefTotal = burstCoefPerTarget;
  }
  const burstCoef = burstCoefTotal != null ? burstCoefTotal : burstCoefPerTarget;

  const baseDps = healOperator ? 0 : atk * (aspd / 100) / bat;
  const newBat = Math.max(0.2, bat + (prime.baseAttackTime ? prime.baseAttackTime.value : 0));
  const aspdMul = Math.max(0.05, 1 + (prime.attackSpeed ? prime.attackSpeed.value : 0) / 100);
  const rateFactor = (bat / newBat) * aspdMul;
  const hitsFactor = model.kind === 'damage' || model.kind === 'heal' ? perTargetFactor : 1;
  let skillDpsPerTarget = 0;
  let skillDpsTotal = 0;
  if (model.kind === 'damage') {
    skillDpsPerTarget = baseDps * atkScale * hitsFactor * rateFactor;
    skillDpsTotal = isRandom ? skillDpsPerTarget : (aoeUnbounded ? null : skillDpsPerTarget * (targets || 1));
  } else if (model.kind === 'heal') {
    skillDpsPerTarget = 0;
    skillDpsTotal = 0;
  } else if (model.kind === 'utility') {
    skillDpsPerTarget = model.stopsAttack ? 0 : baseDps * rateFactor;
    skillDpsTotal = aoeUnbounded ? null : skillDpsPerTarget;
  } else {
    skillDpsPerTarget = null;
    skillDpsTotal = null;
  }
  const uptimeInfo = computeUptime(chess, skill, bb);
  const averageDpsPerTarget = uptimeInfo.uptime != null
    ? baseDps * (1 - uptimeInfo.uptime) + (skillDpsPerTarget || 0) * uptimeInfo.uptime
    : baseDps;
  const averageDpsTotal = uptimeInfo.uptime != null
    ? (skillDpsTotal == null || aoeUnbounded || isRandom ? averageDpsPerTarget : baseDps * (1 - uptimeInfo.uptime) + skillDpsTotal * uptimeInfo.uptime)
    : baseDps;

  // ------- heal fields -------
  let heal = null;
  if (model.kind === 'heal') {
    const healPerHitRaw = atk * (model.healPerHitCoef ?? 0);
    const healBurstPerTarget = healPerHitRaw * perTargetFactor;
    const healBurstTotal = (isRandom || aoeUnbounded) ? healBurstPerTarget : (hasNum(targets) ? healPerHitRaw * (hitsPerTarget || 1) * targets : null);
    const healDpsPerTarget = healBurstPerTarget === null ? null : healBurstPerTarget * (bat / newBat) * aspdMul / bat;
    // skill attacks replace normal attacks while active (medics have no damaging normal attack)
    const healDpsTotal = aoeUnbounded ? null : (isRandom ? healDpsPerTarget : (targets ? healDpsPerTarget * targets : null));
    heal = {
      skillHeal: true,
      healScale: model.healScale,
      healPerHit: healPerHitRaw,
      hitsPerTarget: hitsPerTarget || 1,
      targetsPerAttack: targets ?? null,
      targetModeCode: model.targetModeCode,
      healBurstPerTarget: round3(healBurstPerTarget),
      healBurstTotal: healBurstTotal == null ? null : round3(healBurstTotal),
      healDpsPerTarget: healDpsPerTarget == null ? null : round3(healDpsPerTarget),
      healDpsTotal: healDpsTotal == null ? null : round3(healDpsTotal),
      periodic: !!model.healPeriodic,
      averageHealDpsPerTarget: uptimeInfo.uptime != null && healDpsPerTarget != null ? round3(healDpsPerTarget * uptimeInfo.uptime) : null,
      method: 'healPerHit=atk*(1+atkPct)*healScale; skill attack interval factor=(bat/newBat)*(1+attack_speed/100); targets unbounded => total null',
    };
  }

  // ------- shield/self-heal flags from skill -------
  const shieldKey = prime.entries.find((e) => !e.bracket && /(shield|barrier)/.test(e.leaf));
  const shieldText = /护盾|屏障/.test(desc);
  let shield = null;
  if (shieldKey || shieldText) {
    const hitsRule = textMatch(TEXT_RULES.shieldHits, desc);
    shield = {
      present: true,
      amount: shieldKey ? shieldKey.value : null,
      amountKey: shieldKey ? shieldKey.key : null,
      hits: hitsRule ? (hitsRule.rule.map && hitsRule.rule.map[hitsRule.value] != null ? hitsRule.rule.map[hitsRule.value] : hitsRule.value) : null,
      textDerived: !shieldKey,
      source: shieldKey ? `skill.bb:${shieldKey.key}` : 'skill.description-rule:shield',
    };
    if (!shieldKey && shield.hits == null) reasons.push('shield keyword in description without numeric shield amount/hits');
  }
  const selfHealKey = prime.entries.find((e) => e.key === 'attack@hp_ratio' || e.key === 'hp_recovery_per_sec_max_hp_ratio');
  const selfHeal = selfHealKey ? { ratio: selfHealKey.value, key: selfHealKey.key } : null;

  // ------- status -------
  let status = 'exact';
  if (reasons.length) status = 'partial';
  if (!model.kind || model.kind === 'unknown') status = 'unknown';
  if (model.kind === 'heal' && (!hasNum(model.healScale) || model.healScale == null)) status = 'unknown';
  if (override && override.status) status = override.status === 'unknown' ? 'unknown' : (reasons.length || override.status === 'partial' ? 'partial' : 'exact');

  const damageTypes = model.damageTypes || [];
  const control = controlRes.list;
  const derived = {
    skill: {
      exists: true,
      skillId: skill.skillId ?? null,
      prefabId: skill.prefabId ?? skill.skillId ?? null,
      name: skill.name ?? null,
      skillKind: model.kind,
      status,
      coverage: status,
      unknownSkillFlag: status === 'unknown' ? 1 : 0,
      partialSkillFlag: status === 'partial' ? 1 : 0,
      skillType: skill.skillType ?? null,
      durationType: skill.durationType ?? null,
      durationSec: uptimeInfo.durationSec,
      durationSource: hasNum(skill.duration) && skill.duration > 0 ? 'skill.duration' : (uptimeInfo.durationSec > 0 ? 'bb.duration' : 'none'),
      spType: skill.spType ?? null,
      spCost: num(skill.spCost, 0),
      initSp: num(skill.initSp, 0),
      increment: num(skill.increment, 1),
      maxChargeTime: num(skill.maxChargeTime, 1),
      damageTypes,
      elementDamage: prime.ep.length ? { ratios: prime.ep.map((e) => ({ key: e.key, ratio: e.value })), maxRatio: Math.max(...prime.ep.map((e) => e.value)), type: null, ratioSource: 'skill.bb', textDerived: false } : null,
      perHitCoef: perHit,
      atkPct: prime.atkBuff ? prime.atkBuff.value : 0,
      hitsPerTarget,
      targetsPerAttack: targets ?? null,
      shots: model.shots ?? null,
      pattern: model.pattern ?? null,
      targetModeCode: model.targetModeCode != null ? model.targetModeCode : null,
      targetMode: model.kind === 'damage' ? uniq([
        model.pattern || 'single',
        ...(model.pattern === 'randomShots' ? ['randomShots'] : []),
        ...(model.targetModeCode === 10 ? ['aoeOrUnbounded'] : []),
        ...(model.targetModeCode === 10 ? ['area'] : model.targetModeCode > 1 ? ['multiTarget'] : ['singleTarget']),
      ]) : [],
      targetCountExact: !!model.targetCountExact,
      aoe: model.aoe || null,
      isAoe: model.targetModeCode === 10,
      burstCoefPerTarget: burstCoefPerTarget == null ? null : round3(burstCoefPerTarget),
      burstCoefTotal: burstCoefTotal == null ? null : round3(burstCoefTotal),
      burstCoef: burstCoef == null ? null : round3(burstCoef),
      burstRawDamagePerTarget: burstCoefPerTarget == null ? null : round3(atk * burstCoefPerTarget),
      burstRawDamageTotal: burstCoefTotal == null ? null : round3(atk * burstCoefTotal),
      burstRawDamage: burstCoef == null ? null : round3(atk * burstCoef),
      burstIsPerTargetOnly: model.kind === 'damage' && (burstCoefTotal == null || aoeUnbounded),
      normalDps: round3(baseDps),
      skillDpsPerTarget: skillDpsPerTarget == null ? null : round3(skillDpsPerTarget),
      skillDpsTotal: skillDpsTotal == null ? null : round3(skillDpsTotal),
      skillDps: skillDpsPerTarget == null ? null : round3(skillDpsPerTarget),
      skillDpsMethod: 'baseDps=atk*(aspd/100)/bat; perTarget=baseDps*perHit*hits*rateFactor where rateFactor=(bat/max(0.2,bat+base_attack_time))*(1+attack_speed/100); total=perTarget*targets when finite, randomShots total=perTarget, unbounded total=null',
      uptime: uptimeInfo.uptime == null ? null : round3(uptimeInfo.uptime),
      uptimeMethod: uptimeInfo.method,
      uptimeApprox: true,
      averageDpsPerTarget: round3(averageDpsPerTarget),
      averageDpsTotal: averageDpsTotal == null ? null : round3(averageDpsTotal),
      heal,
      shield,
      selfHeal,
      control,
      controlFlags: uniq(control.map((c) => c.control)),
      maxControlDurationSec: control.reduce((m, c) => Math.max(m, hasNum(c.durationSec) ? c.durationSec : 0), 0) || null,
      controlStatus: controlRes.partialReasons.length ? 'partial' : (control.length ? 'exact' : 'none'),
      stopsAttack: !!model.stopsAttack,
      reasons: uniq(reasons),
      textRuleApplications: applications,
      engine: (override && override.engine) || [],
      notes: model.notes || '',
      modelSource: override ? 'registry-override' : 'generic-bb-v1',
      provenance: {
        data: { chessId: chess.chessId, skillId: skill.skillId, fields: ['chess.skill', 'chess.stats', 'chess.dmgType', 'chess.attackKind', 'chess.profession'] },
        registry: { file: REGISTRY_REL, override: !!override, textRulesVersion: TEXT_RULES_VERSION },
        engine: (override && override.engine) || [],
        reasons: uniq(reasons),
      },
    },
    applications,
    reasons,
    skillKind: model.kind,
    status,
  };
  return derived;
}

// ---------------------------------------------------------------------------------------------------------------
// talents / garrisons

function analyzeTalent(chess, t, index) {
  const bb = t.bb || {};
  const desc = String(t.desc || '');
  const entries = entriesOf(bb);
  const controlRes = extractControls(bb, desc, { sourcePrefix: `talent:${index}:bb`, allowText: true, hpRatio: hasNum(bb.hp_ratio) ? bb.hp_ratio : null });
  const reasons = [...controlRes.partialReasons];
  const applications = controlRes.textApps.map((a) => ({ ...a, scope: `talent:${index}` }));
  const effects = {};
  const used = new Set();
  const mapLeaf = {
    atk: 'atkPct', def: 'defPct', max_hp: 'maxHpPct', magic_resistance: 'magicResistance', block_cnt: 'blockCnt', attack_speed: 'aspd',
    sp: 'spGain', interval: 'intervalSec', sp_min: 'spMin', sp_max: 'spMax', heal_scale: 'healScale', duration: 'durationSec',
    max_stack_cnt: 'maxStacks', hp_ratio: 'hpRatioThreshold', ep_damage_resistance: 'epDamageResistance', atk_scale: 'atkScale',
    damage_scale: 'damageScale', magic_resist_penetrate_fixed: 'resPenetrateFixed', attack_speed_min: 'aspdMin', attack_speed_max: 'aspdMax',
    hp_ratio_offset: 'hpRatioOffset', sp_recovery_ratio: 'spRecoveryRatio', atk_to_hp_recovery_ratio: 'healScale', ep_heal_ratio: 'epHealRatio',
    attack_speed_add: 'aspd', max_hp_add: 'maxHpPct', atk_add: 'atkPct',
  };
  for (const e of entries) {
    if (CONTROL_LEAF_MAP[e.leaf]) continue;
    if (e.leaf === 'prob' || e.leaf === 'probability') continue;
    const mapped = mapLeaf[e.leaf];
    if (mapped) {
      if (effects[mapped] === undefined) effects[mapped] = e.value;
      used.add(e.key);
    }
  }
  // desc-derived shield (one-hit shield etc.) and HoT
  const shieldHitsMatch = /([一二三\d]+)层护盾/.exec(desc);
  const shieldHitsRule = /护盾|屏障/.test(desc) ? textMatch(TEXT_RULES.shieldHits, desc) : null;
  const shieldHits = shieldHitsMatch
    ? (shieldHitsRule && shieldHitsRule.rule.map && shieldHitsRule.rule.map[shieldHitsMatch[1]] != null
      ? shieldHitsRule.rule.map[shieldHitsMatch[1]]
      : (Number.isFinite(+shieldHitsMatch[1]) ? +shieldHitsMatch[1] : null))
    : null;
  const shield = /护盾|屏障/.test(desc) || entries.some((e) => /(shield|barrier)/.test(e.leaf))
    ? {
      present: true,
      hits: shieldHits,
      amount: (() => { const e = entries.find((x) => /(shield|barrier)/.test(x.leaf)); return e ? e.value : null; })(),
      textDerived: !entries.some((e) => /(shield|barrier)/.test(e.leaf)),
      source: shieldHitsRule ? `description-rule:${shieldHitsRule.rule.id}` : 'description-keyword',
    }
    : null;
  if (shieldHitsRule) applications.push({ ruleId: shieldHitsRule.rule.id, field: 'talent.shield.hits', match: shieldHitsRule.match, value: shieldHits, scope: `talent:${index}` });
  if (shield && shieldHitsRule == null && shield.amount == null) reasons.push('talent shield keyword without numeric shield amount/hits');
  const hot = (effects.healScale != null && effects.durationSec != null && /治疗|恢复/.test(desc))
    ? { present: true, healScale: effects.healScale, durationSec: effects.durationSec, maxStacks: effects.maxStacks ?? 1, tickIntervalSec: 1, source: 'talent.bb heal_scale/duration/max_stack_cnt + description 治疗/恢复' }
    : null;
  const aura = /在场时|所有友方|攻击范围内|周围|友方单位|友方【/.test(desc)
    ? {
      present: true,
      affectsProfession: (() => { const m = /【([^】]+)】/.exec(desc); return m && PROFESSION_CN[m[1]] ? PROFESSION_CN[m[1]] : null; })(),
      affectsAllies: /友方|所有友方|攻击范围内|在场时/.test(desc),
      note: 'presence/aura decoded only to flags; exact targeting not simulated',
    }
    : null;
  const conditions = uniq([
    ...(/空中|飞行/.test(desc) ? ['airborneTarget'] : []),
    ...(/部署后|登场/.test(desc) ? ['onDeploy'] : []),
    ...(/被击倒|倒下|阵亡/.test(desc) ? ['onDeath'] : []),
    ...(/技能结束|结束时/.test(desc) ? ['onSkillEnd'] : []),
    ...(hasNum(bb.hp_ratio) ? [`hpRatio>${bb.hp_ratio}`] : []),
  ]);
  // unknown relevant keywords for honesty
  const keywordNoModel = [];
  if (/免疫/.test(desc) && !/免疫/.test(JSON.stringify(bb))) keywordNoModel.push('immunity');
  if (/闪避/.test(desc)) keywordNoModel.push('dodge');
  if (/嘲讽/.test(desc)) keywordNoModel.push('taunt');
  if (/抵抗/.test(desc) && !/抵抗/.test(JSON.stringify(bb))) keywordNoModel.push('resist');
  if (keywordNoModel.length) reasons.push(`talent description mentions ${keywordNoModel.join('/')} without a modelled numeric effect`);
  for (const e of entries) {
    if (used.has(e.key)) continue;
    if (CONTROL_LEAF_MAP[e.leaf] || e.leaf === 'prob' || e.leaf === 'probability') continue;
    if (!SAFE_UTILITY_LEAVES.has(e.leaf) || e.bracket) reasons.push(`unmodeled talent bb key ${e.key}=${e.value}`);
  }
  const status = reasons.length ? 'partial' : 'exact';
  return {
    index, name: t.name ?? null, desc, bb, bbStr: t.bbStr || {},
    effects, control: controlRes.list, controlFlags: uniq(controlRes.list.map((c) => c.control)),
    shield, healOverTime: hot, aura, conditions,
    textRuleApplications: applications,
    unmodeledKeywords: keywordNoModel,
    status, reasons: uniq(reasons),
    provenance: { data: `chess.talents[${index}]`, registry: { file: REGISTRY_REL, textRulesVersion: TEXT_RULES_VERSION } },
  };
}

function splitBonds(s) {
  return String(s || '').split(',').map((x) => x.trim()).filter(Boolean);
}

/** Extract the two auditable layer-rule shapes; every other garrison is listed as unmodeled, never guessed. */
export function extractGarrisonRules(chess, garrisons) {
  const layerRules = [];
  const unmodeled = [];
  const missing = [];
  for (const gid of chess.garrisonIds || []) {
    const g = garrisons[gid];
    if (!g) { missing.push(gid); continue; }
    const bb = g.bb || {};
    const bs = g.bbStr || {};
    if (g.effectKey === 'SERVER_ADD_BOND_POSITION') {
      const dir = bs.dir === 'behind' ? 'behind' : 'front';
      const hasCount = hasNum(bb.count);
      const reasons = [];
      if (!hasCount) reasons.push('bb.count missing');
      if (!bs.dir) reasons.push('bbStr.dir missing; engine defaults to front');
      layerRules.push({
        kind: 'layer', garrisonId: gid, eventType: g.eventType ?? null, effectKey: g.effectKey,
        requiresBoard: true,
        positionRelation: dir === 'behind' ? 'self+behind' : 'self+front',
        relationSource: `garrison.bbStr.dir=${bs.dir ?? '(missing, default front)'}`,
        targetUnits: dir === 'behind' ? ['self', 'behind'] : ['self', 'front'],
        amount: hasCount ? bb.count : null,
        targetBonds: 'allActiveBondsOfEachTargetUnit',
        condition: 'each target bond must be active (requireActive); each operator target counted separately; a bond on both units gains amount twice',
        trigger: g.eventType ?? null,
        status: reasons.length ? 'partial' : 'exact',
        reasons,
        engine: [{ file: 'server/sim/content/garrisons/meta.js', lines: [210, 223], fn: 'H.SERVER_ADD_BOND_POSITION' }],
        desc: g.desc ?? null,
      });
    } else if (g.effectKey === 'SERVER_GAIN_BOND_LAYER_BY_REFRESH_CNT') {
      const bonds = splitBonds(bs.bond);
      const reasons = [];
      if (!hasNum(bb.layer)) reasons.push('bb.layer missing');
      if (!bonds.length) reasons.push('bbStr.bond missing/empty');
      layerRules.push({
        kind: 'layer', garrisonId: gid, eventType: g.eventType ?? null, effectKey: g.effectKey,
        requiresBoard: false, offBoardAlsoWorks: true,
        positionRelation: 'none (board or preparation area/hand)',
        targetBonds: bonds,
        amount: hasNum(bb.layer) ? bb.layer : null,
        refreshCount: num(bb.refresh_cnt, 1),
        trigger: 'own manual refresh counter reaches refresh_cnt (first manual refresh for that copy this round); auto refreshes do not count',
        condition: 'only active target bonds; each copy keeps its own refresh counter',
        status: reasons.length ? 'partial' : 'exact',
        reasons,
        engine: [{ file: 'server/sim/content/garrisons/meta.js', lines: [245, 266], fn: 'H.SERVER_GAIN_BOND_LAYER_BY_REFRESH_CNT' }],
        desc: g.desc ?? null,
      });
    } else {
      unmodeled.push({ garrisonId: gid, eventType: g.eventType ?? null, effectKey: g.effectKey ?? null, effectType: g.effectType ?? null, desc: g.desc ?? null });
    }
  }
  const status = missing.length ? 'unknown' : unmodeled.length || layerRules.some((r) => r.status !== 'exact') ? 'partial' : 'exact';
  return { layerRules, unmodeled, missing, status };
}

// ---------------------------------------------------------------------------------------------------------------
// operator assembly

function analyzeMechanisms(chess, garrisons, skillResult) {
  const talents = (chess.talents || []).map((t, i) => analyzeTalent(chess, t, i));
  const gar = extractGarrisonRules(chess, garrisons);
  const module = chess.module ? {
    id: chess.module.id ?? null, name: chess.module.name ?? null, type: chess.module.type ?? null,
    level: num(chess.module.level, 0), active: !!chess.module.active, modelled: false,
    note: chess.module.active ? 'active module effects are not modelled by this quantifier; they may alter stats/talents' : 'inactive module',
  } : null;
  const reasons = [];
  if (talents.some((t) => t.status === 'unknown')) reasons.push('a talent record is unresolved');
  if (garrisons && gar.status !== 'exact') reasons.push(`garrison rules: ${gar.status}${gar.unmodeled.length ? ` (${gar.unmodeled.length} unmodeled)` : ''}${gar.missing.length ? ` (${gar.missing.length} missing)` : ''}`);
  if (module && module.active) reasons.push('active module effects not modelled');
  if (skillResult && skillResult.skill.controlStatus === 'partial') reasons.push('skill control includes text-derived entries');
  if (skillResult && skillResult.skill.controlStatus === 'unknown') reasons.push('skill control unresolved');
  let status = 'exact';
  if (skillResult && skillResult.skill.controlStatus === 'unknown') status = 'unknown';
  else if (talents.some((t) => t.status === 'unknown') || garrisons.status === 'unknown') status = 'unknown';
  else if (reasons.length) status = 'partial';
  return {
    status,
    talents,
    garrisonRules: gar.layerRules,
    unmodeledGarrisons: gar.unmodeled,
    missingGarrisons: gar.missing,
    garrisonStatus: gar.status,
    module,
    reasons: uniq(reasons),
  };
}

/** Build one operator record. Exported for tests. */
export function quantifyOperator(chess, garrisons) {
  const skillRes = resolveSelectedSkill(chess, chess.skill || null);
  const mechanisms = analyzeMechanisms(chess, garrisons, skillRes.skill.exists ? skillRes : null);
  const st = chess.stats || {};
  const isHealOperator = chess.dmgType === 'heal' || chess.attackKind === 'heal' || chess.profession === 'MEDIC';
  const hasSkill = !!(chess.skill && chess.skill.skillId);
  let coverage;
  if (!hasSkill) coverage = st && hasNum(st.atk) && hasNum(st.maxHp) ? 'exact' : 'unknown';
  else coverage = skillRes.status;
  const status = hasSkill ? skillRes.status : coverage;
  return {
    chessId: chess.chessId,
    name: chess.name ?? null,
    charId: chess.charId ?? null,
    chessType: chess.chessType ?? null,
    isGolden: !!chess.isGolden,
    tier: chess.tier ?? null,
    rarity: chess.rarity ?? null,
    profession: chess.profession ?? null,
    subProfessionName: chess.subProfessionName ?? null,
    position: chess.position ?? null,
    dmgType: chess.dmgType ?? null,
    attackKind: chess.attackKind ?? null,
    canHitFly: !!chess.canHitFly,
    rangeCells: Array.isArray(chess.rangeGrid) ? chess.rangeGrid.length : 0,
    bonds: Array.isArray(chess.bonds) ? [...chess.bonds] : [],
    garrisonIds: Array.isArray(chess.garrisonIds) ? [...chess.garrisonIds] : [],
    stats: chess.stats ? {
      maxHp: num(st.maxHp), atk: num(st.atk), def: num(st.def), res: num(st.res), blockCnt: num(st.blockCnt),
      bat: num(st.bat), aspd: num(st.aspd), spRecovery: num(st.spRecovery, 1), cost: num(st.cost), respawnTime: num(st.respawnTime),
    } : null,
    hasSkill,
    healOperator: isHealOperator,
    selectedSkill: skillRes.skill,
    coverage,
    status,
    unknownSkillFlag: hasSkill ? (skillRes.status === 'unknown' ? 1 : 0) : 0,
    partialSkillFlag: hasSkill ? (skillRes.status === 'partial' ? 1 : 0) : 0,
    mechanisms: {
      ...mechanisms,
      coverage: mechanisms.status,
      unknownMechanismFlag: mechanisms.status === 'unknown' ? 1 : 0,
      partialMechanismFlag: mechanisms.status === 'partial' ? 1 : 0,
    },
    talentHealOverTime: mechanisms.talents.map((t) => t.healOverTime).filter(Boolean),
    talentShields: mechanisms.talents.map((t) => t.shield).filter(Boolean),
    layerRules: mechanisms.garrisonRules,
    provenance: {
      data: { file: CHESS_REL, chessId: chess.chessId, chosenSkill: chess.skill ? chess.skill.skillId : null, garrisonsFile: GARRISONS_REL },
      registry: { file: REGISTRY_REL, textRulesVersion: TEXT_RULES_VERSION, overrideSkill: SKILL_OVERRIDES[chess.skill?.skillId] ? chess.skill.skillId : null },
    },
  };
}

/** Build full report from loaded data. Exported for tests. */
export function buildOperatorReport({ chess, garrisons }) {
  const list = Object.values(chess);
  const operators = list.map((c) => quantifyOperator(c, garrisons));
  const withSkill = operators.filter((o) => o.hasSkill);
  const noSkill = operators.filter((o) => !o.hasSkill);
  const skillCounts = { exact: 0, partial: 0, unknown: 0 };
  for (const o of withSkill) skillCounts[o.status] += 1;
  const noSkillCounts = { exact: 0, partial: 0, unknown: 0 };
  for (const o of noSkill) noSkillCounts[o.coverage] += 1;
  const mechCounts = { exact: 0, partial: 0, unknown: 0 };
  for (const o of operators) mechCounts[o.mechanisms.status] += 1;
  const prefabMap = new Map();
  for (const o of operators) {
    const s = o.selectedSkill;
    const key = s.prefabId || s.skillId || '(none)';
    if (!prefabMap.has(key)) prefabMap.set(key, { prefabId: key, records: 0, enemies: [], exact: 0, partial: 0, unknown: 0, override: false, reasons: [], modelSources: [] });
    const p = prefabMap.get(key);
    p.records += 1;
    p.enemies.push(o.chessId);
    if (o.hasSkill) p[o.status] += 1; else p.unknown += 1;
    if (s.modelSource === 'registry-override') p.override = true;
    if (!p.modelSources.includes(s.modelSource)) p.modelSources.push(s.modelSource);
    if (o.status === 'unknown' || o.status === 'partial') for (const r of s.reasons || []) if (!p.reasons.includes(r)) p.reasons.push(r);
  }
  const prefabAudit = [...prefabMap.values()].sort((a, b) => b.unknown - a.unknown || b.partial - a.partial || b.records - a.records || String(a.prefabId).localeCompare(String(b.prefabId)));
  const unknownPrefabs = prefabAudit.filter((p) => p.unknown > 0).map((p) => ({ prefabId: p.prefabId, unknownRecords: p.unknown, records: p.records, chessIds: p.enemies, reasons: p.reasons }));
  const partialPrefabs = prefabAudit.filter((p) => p.partial > 0).map((p) => ({ prefabId: p.prefabId, partialRecords: p.partial, records: p.records, chessIds: p.enemies, reasons: p.reasons.slice(0, 5) }));
  const textRuleCounts = {};
  for (const o of operators) for (const a of o.selectedSkill.textRuleApplications || []) textRuleCounts[a.ruleId] = (textRuleCounts[a.ruleId] || 0) + 1;
  for (const o of operators) for (const t of o.mechanisms.talents) for (const a of t.textRuleApplications || []) {
    const k = `talent:${a.ruleId}`;
    textRuleCounts[k] = (textRuleCounts[k] || 0) + 1;
  }
  const layerRules = operators.flatMap((o) => o.layerRules.map((r) => ({ chessId: o.chessId, name: o.name, ...r })));
  const unmodeledGarrisonCount = operators.reduce((n, o) => n + o.mechanisms.unmodeledGarrisons.length, 0);
  const missingGarrisonCount = operators.reduce((n, o) => n + o.mechanisms.missingGarrisons.length, 0);
  const activeModules = operators.filter((o) => o.mechanisms.module && o.mechanisms.module.active).length;
  const talentCounts = { total: 0, exact: 0, partial: 0, unknown: 0 };
  for (const o of operators) for (const t of o.mechanisms.talents) { talentCounts.total += 1; talentCounts[t.status] += 1; }
  const overrideCount = operators.filter((o) => o.selectedSkill.modelSource === 'registry-override').length;
  return {
    schemaVersion: SCHEMA_VERSION,
    inputs: {
      chessPath: CHESS_REL, garrisonsPath: GARRISONS_REL, registryPath: REGISTRY_REL,
      chessRecords: operators.length, withSelectedSkill: withSkill.length, withoutSkill: noSkill.length,
      distinctCharIds: new Set(operators.map((o) => o.charId).filter(Boolean)).size,
      distinctSelectedSkillIds: new Set(withSkill.map((o) => o.selectedSkill.skillId)).size,
      distinctSelectedPrefabIds: new Set(withSkill.map((o) => o.selectedSkill.prefabId)).size,
      byChessType: operators.reduce((acc, o) => { const k = o.chessType || 'UNKNOWN'; acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
    },
    policy: {
      scope: 'selected skill only (chess.skill / chess.skill.prefabId); chess.skills[] other options are not quantified in detail',
      burst: 'burstCoefTotal=atk_scale*hitsPerTarget*targetsPerAttack (one attack/combo, finite targets); burstCoefPerTarget=atk_scale*hitsPerTarget; random N-shot volley: total=perHit*N, per-target cap=perHit*N; AOE/unbounded: total null and burstCoef is per-target cap',
      targetModeCode: '10 = AOE/unbounded (also >9 defined targets); otherwise actual target count 1..9. hitsPerTarget (same target) and targetsPerAttack (different targets) are separate',
      sustained: 'normalDps and skillDps* are derived from ATK/BAT/ASPD and skill modifiers; uptime is an estimate from spCost/spType/duration and is null for instant/passive/on-deploy/damage-taken SP; method recorded per skill',
      heal: 'operator heal flag matches serve_min (dmgType heal / attackKind heal / profession MEDIC); skill-level healing detected from heal_scale/attack@heal_scale/atk_to_hp_recovery_ratio or description rule; heal skills contribute zero damage DPS',
      control: 'numeric control from blackboard leaves (stun/sluggish/levitate/cold/frozen/sleep/silence/bind/force/tremble/fear/disarm/weightless/fragile/artsFragile) with probability from prob keys; text-only control uses centralized versioned rules and is partial; unknown controls are listed, never guessed',
      textRulesVersion: TEXT_RULES_VERSION,
      coverage: 'coverage.status is the selected-skill resolution; mechanisms.status separately covers talents/garrisons/module/control; active module is recorded as unmodelled (mechanism partial)',
      layerRules: 'only SERVER_ADD_BOND_POSITION and SERVER_GAIN_BOND_LAYER_BY_REFRESH_CNT are extracted (eventType/effectKey/bb/bbStr + engine source); every other garrison is listed as unmodeled',
      determinism: 'no timestamps, stable insertion order, byte-identical reruns',
    },
    coverage: {
      operators: {
        total: operators.length, withSkill: withSkill.length, withoutSkill: noSkill.length,
        exact: operators.filter((o) => o.status === 'exact').length,
        partial: operators.filter((o) => o.status === 'partial').length,
        unknown: operators.filter((o) => o.status === 'unknown').length,
        withSkillExact: skillCounts.exact, withSkillPartial: skillCounts.partial, withSkillUnknown: skillCounts.unknown,
        noSkillExact: noSkillCounts.exact, noSkillPartial: noSkillCounts.partial, noSkillUnknown: noSkillCounts.unknown,
        noSkillChessIds: noSkill.map((o) => o.chessId),
        unknownChessIds: operators.filter((o) => o.status === 'unknown').map((o) => o.chessId),
        partialChessIds: operators.filter((o) => o.status === 'partial').map((o) => o.chessId),
      },
      skills: {
        selectedRecords: withSkill.length, exact: skillCounts.exact, partial: skillCounts.partial, unknown: skillCounts.unknown,
        overrideRecords: overrideCount, genericRecords: withSkill.length - overrideCount,
        byKind: withSkill.reduce((acc, o) => { const k = o.selectedSkill.skillKind || 'unknown'; acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
        byDamageType: withSkill.reduce((acc, o) => { const k = o.selectedSkill.skillKind === 'heal' ? 'heal' : (o.selectedSkill.damageTypes.join('+') || 'none'); acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
      },
      mechanisms: {
        exact: mechCounts.exact, partial: mechCounts.partial, unknown: mechCounts.unknown,
        talents: talentCounts, activeModulesNotModelled: activeModules, inactiveModules: operators.filter((o) => o.mechanisms.module && !o.mechanisms.module.active).length,
        unmodeledGarrisonEntries: unmodeledGarrisonCount, missingGarrisonEntries: missingGarrisonCount,
        operatorsWithUnmodeledGarrisons: operators.filter((o) => o.mechanisms.unmodeledGarrisons.length > 0).length,
      },
      layers: {
        operatorsWithLayerRules: operators.filter((o) => o.layerRules.length > 0).length,
        rules: layerRules.length, ruleTypes: layerRules.reduce((acc, r) => { acc[r.effectKey] = (acc[r.effectKey] || 0) + 1; return acc; }, {}),
        exactRules: layerRules.filter((r) => r.status === 'exact').length, partialRules: layerRules.filter((r) => r.status !== 'exact').length,
        affectedChessIds: uniq(layerRules.map((r) => r.chessId)),
      },
      textRules: { version: TEXT_RULES_VERSION, applications: textRuleCounts },
      unknownPrefabs,
      partialPrefabs: partialPrefabs.slice(0, 80),
    },
    prefabAudit,
    operators,
    compactFeatureLayout: {
      appendToExisting21: 'keep serve_min.pieceFeature() old 21 dims in exact order; append the following',
      compactUnitFeatures: [
        'hasSkill (1)', 'skillKind damage/heal/utility one-hot or (isDamageSkill, isHealSkill, isUtilitySkill) (3)',
        'damageType one-hot: phys, arts, true, heal, element (5, or explicit list)',
        'burstCoefTotal (log1p or clamp/10)', 'burstCoefPerTarget', 'hitsPerTarget/10', 'targetModeCode/10 (10=AOE/unbounded)', 'isAoe',
        'skillDpsTotal (log1p / 20000)', 'skillDpsPerTarget', 'normalDps (log1p / 2000)', 'uptime', 'averageDpsPerTarget',
        'control flags: stun/sluggish/levitate/silence/other or (hasControl, maxControlDuration/30)',
        'healFlag: isHealOperator, skillHeal, healDpsPerTarget, healOverTime, shield',
        'uncertainty: unknownSkillFlag, partialSkillFlag, mechanismUnknownFlag, mechanismPartialFlag',
      ].join('; '),
      note: 'a 10-14 dim compact subset: [isDamageSkill, isHealSkill(operator or skill), phys, arts, burstCoefTotalNorm, skillDpsTotalNorm, normalDpsNorm, targetModeCode/10, hitsPerTargetNorm, hasControl, controlDurationNorm, skillHealOrShield, unknownFlag, partialFlag]',
    },
  };
}

export function readData() {
  return {
    chess: JSON.parse(fs.readFileSync(CHESS_PATH, 'utf8')),
    garrisons: JSON.parse(fs.readFileSync(GARRISONS_PATH, 'utf8')),
  };
}

export function generate({ outPath = REPORT_PATH, write = true } = {}) {
  const { chess, garrisons } = readData();
  const report = buildOperatorReport({ chess, garrisons });
  const json = JSON.stringify(report, null, 2) + '\n';
  if (write) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, json, 'utf8');
  }
  return { report, json };
}

function main() {
  const { report, json } = generate();
  process.stdout.write(JSON.stringify({
    report: REPORT_REL,
    bytes: Buffer.byteLength(json),
    inputs: report.inputs,
    coverage: {
      operators: report.coverage.operators,
      skills: report.coverage.skills,
      mechanisms: report.coverage.mechanisms,
      layers: report.coverage.layers,
      textRules: report.coverage.textRules,
      unknownPrefabs: report.coverage.unknownPrefabs,
    },
  }, null, 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
