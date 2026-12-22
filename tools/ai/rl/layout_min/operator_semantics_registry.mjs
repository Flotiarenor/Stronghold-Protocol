// Static, auditable semantics registry for the deterministic operator quantifier.
//
// Scope: mechanics that are read from data/versions/act3autochess-v3_1_1/chess.json (selected skill/talents/garrisons)
// plus the deterministic engine kits under server/sim/content/kits/ops/ and the garrison meta implementation. Text
// rules are centralized and versioned here (TEXT_RULES_VERSION) so every description-keyword judgement is auditable.
// Nothing here uses clocks, randomness, I/O or imports.

const num = (v, d) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v)) return +v;
  return d;
};
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

export const TEXT_RULES_VERSION = 'operator-text-rules-v1';

/**
 * Ordered description keyword rules. Each use is recorded in provenance as {ruleId, field, match, derived}.
 * Numeric blackboard keys always win over these rules; when a rule is the only source the skill is partial.
 */
export const TEXT_RULES = Object.freeze({
  // ("N连发" is a volley; "N连击" is N hits on the same target unless the engine kit says otherwise.)
  hits: Object.freeze([
    Object.freeze({ id: 'hits-lianfa', regex: /([一二两三四五六七八九十\d]+)连发/, field: 'shots', kind: 'shots' }),
    Object.freeze({ id: 'hits-lianji', regex: /([一二两三四五六七八九十\d]+)连击/, field: 'hitsPerTarget', kind: 'hits' }),
  ]),
  targets: Object.freeze([
    Object.freeze({ id: 'targets-zhiduo', regex: /至多([一二两三四五六七八九十\d]+)个(?:敌人|目标)/, field: 'targets' }),
    Object.freeze({ id: 'targets-tongshi', regex: /同时攻击([一二两三四五六七八九十\d]+)个/, field: 'targets' }),
    Object.freeze({ id: 'targets-meici', regex: /每次可以攻击([一二两三四五六七八九十\d]+)个/, field: 'targets' }),
    Object.freeze({ id: 'targets-gongji', regex: /攻击([一二两三四五六七八九十\d]+)个(?:敌人|目标)/, field: 'targets' }),
    Object.freeze({ id: 'targets-jian', regex: /最多在([一二两三四五六七八九十\d]+)个目标间/, field: 'targets' }),
  ]),
  aoe: Object.freeze([
    Object.freeze({ id: 'aoe-all-enemies', regex: /所有敌人|全部敌人|范围内的所有|范围内所有(?:敌人|目标)|周围所有(?:敌人|目标)|附近所有(?:敌人|目标)|阻挡的所有(?:敌人|目标)/ }),
    Object.freeze({ id: 'aoe-blocked-all', regex: /阻挡的所有/ }),
    Object.freeze({ id: 'aoe-surrounding', regex: /周围(?:四格|八格)?(?:的)?所有/ }),
    Object.freeze({ id: 'aoe-whole-field', regex: /整个战场|全场/ }),
  ]),
  scale: Object.freeze([
    Object.freeze({ id: 'scale-cheng', regex: /造成(?:相当于)?攻击力(\d+(?:\.\d+)?)%的/ }),
    Object.freeze({ id: 'scale-tisheng', regex: /攻击力提升至(\d+(?:\.\d+)?)%/ }),
    Object.freeze({ id: 'scale-bianwei', regex: /攻击变为攻击力(\d+(?:\.\d+)?)%/ }),
    Object.freeze({ id: 'scale-damage', regex: /攻击力(\d+(?:\.\d+)?)%的(?:物理|法术|真实)伤害/ }),
  ]),
  heal: Object.freeze([
    Object.freeze({ id: 'heal-huifu', regex: /恢复(?:相当于)?攻击力(\d+(?:\.\d+)?)%的生命/ }),
  ]),
  shieldHits: Object.freeze([
    Object.freeze({ id: 'shield-yiceng', regex: /([一二三\d]+)层护盾/, map: { 一: 1, 二: 2, 三: 3 } }),
  ]),
  supportProfession: Object.freeze([
    Object.freeze({ id: 'support-profession', regex: /【([^】]+)】/ }),
  ]),
});

/** Chinese profession names used in talent descriptions -> data profession ids. */
export const PROFESSION_CN = Object.freeze({
  先锋: 'PIONEER', 近卫: 'WARRIOR', 重装: 'TANK', 狙击: 'SNIPER', 术师: 'CASTER', 医疗: 'MEDIC', 辅助: 'SUPPORT', 特种: 'SPECIAL',
});

/** control leaf -> canonical control key. `force` is displacement magnitude, not a duration. */
export const CONTROL_LEAF_MAP = Object.freeze({
  stun: 'stun', sluggish: 'sluggish', levitate: 'levitate', cold: 'cold', frozen: 'frozen', frozen_duration: 'frozen',
  sleep: 'sleep', silence: 'silence', bind: 'bind', force: 'force', tremble: 'tremble', fear: 'fear', disarm: 'disarm',
  weightless: 'weightless', fragile: 'fragile', artsFragile: 'artsFragile',
});
/** Ordered text labels for control keywords (longer before shorter). */
export const CONTROL_TEXT = Object.freeze([
  Object.freeze({ key: 'artsFragile', label: '法术脆弱' }),
  Object.freeze({ key: 'fragile', label: '脆弱' }),
  Object.freeze({ key: 'levitate', label: '浮空' }),
  Object.freeze({ key: 'sluggish', label: '停顿' }),
  Object.freeze({ key: 'stun', label: '晕眩' }),
  Object.freeze({ key: 'stun', label: '眩晕' }),
  Object.freeze({ key: 'cold', label: '寒冷' }),
  Object.freeze({ key: 'frozen', label: '冻结' }),
  Object.freeze({ key: 'sleep', label: '睡眠' }),
  Object.freeze({ key: 'silence', label: '沉默' }),
  Object.freeze({ key: 'bind', label: '束缚' }),
  Object.freeze({ key: 'tremble', label: '战栗' }),
  Object.freeze({ key: 'fear', label: '恐惧' }),
  Object.freeze({ key: 'disarm', label: '缴械' }),
  Object.freeze({ key: 'weightless', label: '失重' }),
  Object.freeze({ key: 'force', label: '推力' }),
  Object.freeze({ key: 'force', label: '拉力' }),
]);

/** Controls that are status effects rather than damage; all are exposed as flags with duration/probability. */
export const CONTROL_KEYS = Object.freeze([...new Set(Object.values(CONTROL_LEAF_MAP))]);

/**
 * Skills whose exact combat model is stated by a named operator kit in server/sim/content/kits/ops/ (or by the data
 * blackboard plus that kit). Each returns the per-attack model consumed by operator_quantify.mjs.
 */
export const SKILL_OVERRIDES = Object.freeze({
  skchr_amgoat_3: (chess, skill) => {
    const bb = skill.bb || {};
    const hasAtk = Object.prototype.hasOwnProperty.call(bb, 'atk');
    const hasTargets = Object.prototype.hasOwnProperty.call(bb, 'attack@max_target');
    const atk = num(bb.atk, 0);
    const targets = clamp(Math.floor(num(bb['attack@max_target'], 4)), 1, 9);
    const reasons = [];
    if (!hasAtk) reasons.push('atk missing; engine fallback 0');
    if (!hasTargets) reasons.push('attack@max_target missing; kit maxLava fallback 1 (data normally 4)');
    return {
      kind: 'damage', status: reasons.length ? 'partial' : 'exact', damageTypes: [chess.dmgType || 'arts'],
      perHitCoef: 1 + atk, hitsPerTarget: 1, targetsPerAttack: targets,
      pattern: targets > 1 ? 'multiTargetEachHit' : 'singleTarget', targetModeCode: targets, aoe: null,
      targetCountExact: hasTargets, reasons,
      engine: [
        { file: 'server/sim/content/kits/ops/op-amgoat.js', lines: [37, 42], fn: 'file header: S3 火山', note: 'ATK +atk, attack interval -1.1s, x-3 range, each attack throws lava at attack@max_target random enemies (one projectile each, no splash)' },
        { file: 'server/sim/content/kits/ops/op-amgoat.js', lines: [95, 95], fn: 'maxLava', note: "Math.max(1, floor(num(b3['attack@max_target'], 1)))" },
        { file: 'server/sim/content/kits/ops/op-amgoat.js', lines: [130, 135], fn: 'skills[S3]', note: 'mods atkPct=bb.atk, batPct=batMod(bb.base_attack_time); targeting allInRange' },
        { file: 'server/sim/content/kits/ops/op-amgoat.js', lines: [183, 188], fn: 'beforeAttack', note: 'shuffle then slice(0, maxLava): at most attack@max_target targets per attack' },
      ],
      notes: 'S3 火山：每次攻击最多4个目标，每个目标1次命中，倍率=(1+atk)=1.7×ATK（无 attack@atk_scale，不额外乘）；无溅射/AOE。',
    };
  },

  skchr_archet_3: (chess, skill) => {
    const bb = skill.bb || {};
    const hasAtk = Object.prototype.hasOwnProperty.call(bb, 'atk');
    const hasTimes = Object.prototype.hasOwnProperty.call(bb, 'attack@times');
    const hasTargets = Object.prototype.hasOwnProperty.call(bb, 'attack@max_target');
    const atk = num(bb.atk, 0);
    const hits = Math.max(1, Math.floor(num(bb['attack@times'], 1)));
    const targets = Math.max(1, Math.floor(num(bb['attack@max_target'], 1)));
    const reasons = [];
    if (!hasAtk) reasons.push('atk missing; engine fallback 0');
    if (!hasTimes) reasons.push('attack@times missing; kit fallback 1');
    if (!hasTargets) reasons.push('attack@max_target missing; kit fallback 1');
    return {
      kind: 'damage', status: reasons.length ? 'partial' : 'exact', damageTypes: [chess.dmgType || 'phys'],
      perHitCoef: 1 + atk, hitsPerTarget: hits, targetsPerAttack: targets,
      pattern: targets > 1 && hits > 1 ? 'multiTargetHitsEach' : hits > 1 ? 'singleTargetMultiHit' : targets > 1 ? 'multiTargetEachHit' : 'singleTarget',
      targetModeCode: targets, aoe: null, targetCountExact: hasTimes && hasTargets, reasons,
      engine: [
        { file: 'server/sim/content/kits/ops/chess_char_3_21-archet.js', lines: [26, 31], fn: 'file header', note: 'S3 箭矢·暴风: ATK +, range +1, 3 hits × 2 targets' },
        { file: 'server/sim/content/kits/ops/chess_char_3_21-archet.js', lines: [36, 44], fn: 'chess_char_3_21_a skill', note: 'kind duration; mods atkPct=bb.atk; attack.hits=attack@times; targeting.maxTargets=attack@max_target; rangeExtend=ability_range_forward_extend' },
      ],
      notes: 'S3 箭矢·暴风：物理，atkPct +10%，3连击（同目标3段）×每次最多2个目标；每段100%ATK×1.1；单目标3.3×ATK，双目标合计6.6×ATK。',
    };
  },

  skchr_heyak_2: (chess, skill) => {
    const bb = skill.bb || {};
    const hasScale = Object.prototype.hasOwnProperty.call(bb, 'attack@atk_scale');
    const desc = String(skill.desc || '');
    const m = /(\d+)连发/.exec(desc);
    const shots = Math.max(1, Math.floor(num(m ? m[1] : 9, 9)));
    const hasShotsText = !!m;
    const reasons = [];
    if (!hasScale) reasons.push('attack@atk_scale missing; engine fallback 1');
    if (!hasShotsText) reasons.push('description has no N连发; kit SHOTS fallback 9');
    return {
      kind: 'damage', status: reasons.length ? 'partial' : 'exact', damageTypes: [chess.dmgType || 'arts'],
      perHitCoef: num(bb['attack@atk_scale'], 1), hitsPerTarget: shots, targetsPerAttack: Math.min(9, shots),
      pattern: 'randomShots', shots, targetModeCode: shots > 9 ? 10 : shots, aoe: null,
      targetCountExact: hasShotsText, reasons,
      engine: [
        { file: 'server/sim/content/kits/ops/op-heyak.js', lines: [32, 34], fn: 'file header: S2 群星逶迤', note: 'SHOTS (9, the text "9连发"; no blackboard key) shots per attack, each attack@atk_scale × ATK at a random enemy of range, each with attack@prob to lift attack@levitate s' },
        { file: 'server/sim/content/kits/ops/op-heyak.js', lines: [58, 58], fn: 'SHOTS', note: 'const SHOTS = 9' },
        { file: 'server/sim/content/kits/ops/op-heyak.js', lines: [102, 102], fn: 'shots', note: "textCount(String(s2?.desc ?? ''), /(\\d+)连发/, SHOTS, 'burst')" },
        { file: 'server/sim/content/kits/ops/op-heyak.js', lines: [152, 155], fn: 'skills[S2]', note: 'kind duration, attack.atkScale=attack@atk_scale' },
        { file: 'server/sim/content/kits/ops/op-heyak.js', lines: [236, 252], fn: 'S2 install', note: 'nine random targets; each hit rolls attack@prob for levitate attack@levitate s' },
      ],
      notes: 'S2 群星逶迤：每发0.27×ATK，共9发随机目标（每次攻击可重复选中同一目标）；每发10%概率浮空1s。单目标理论上限9×0.27=2.43×ATK；不能把0.27当总伤害。',
    };
  },

  skchr_agoat2_3: (chess, skill) => {
    const bb = skill.bb || {};
    const hasHeal = Object.prototype.hasOwnProperty.call(bb, 'attack@heal_scale');
    const desc = String(skill.desc || '');
    const m = /(\d+)连发/.exec(desc);
    const shots = Math.max(1, Math.floor(num(m ? m[1] : 1, 1)));
    const hasShotsText = !!m;
    const reasons = [];
    if (!hasHeal) reasons.push('attack@heal_scale missing; engine fallback 1');
    if (!hasShotsText) reasons.push('description has no N连发; kit fallback 1');
    return {
      kind: 'heal', status: reasons.length ? 'partial' : 'exact', damageTypes: [],
      perHitCoef: null, hitsPerTarget: shots, targetsPerAttack: Math.min(9, shots),
      pattern: 'randomShots', shots, targetModeCode: shots > 9 ? 10 : shots, aoe: null,
      healScale: num(bb['attack@heal_scale'], 1), targetCountExact: hasShotsText, reasons,
      engine: [
        { file: 'server/sim/content/kits/ops/chess_char_6_20-agoat2.js', lines: [14, 17], fn: 'agoat2', note: "hs = attack@heal_scale (0.35); shots = textCount(desc, /(\\d+)连发/, 1)" },
        { file: 'server/sim/content/kits/ops/chess_char_6_20-agoat2.js', lines: [88, 97], fn: 'skill', note: 'kind duration, heal true, targeting whole field maxTargets=shots, attack.healScale=hs' },
        { file: 'server/sim/content/kits/ops/chess_char_6_20-agoat2.js', lines: [98, 107], fn: 'talents[0]', note: 'S3: repeat base heal targets until shots (5) — different targets first, duplicates when fewer targets' },
      ],
      notes: 'S3 火山回响：治疗5连发，每发35%治疗量（0.35×ATK），优先治疗不同目标；最多5目标/5段，单目标上限5×0.35=1.75×ATK；不造成伤害。',
    };
  },
});

/** Skill ids with a registry override (data key = selected skill.prefabId/skillId). */
export const OVERRIDE_SKILL_IDS = Object.freeze(Object.keys(SKILL_OVERRIDES));

export { num, clamp };
export default { TEXT_RULES, TEXT_RULES_VERSION, CONTROL_LEAF_MAP, CONTROL_TEXT, CONTROL_KEYS, SKILL_OVERRIDES, PROFESSION_CN };
