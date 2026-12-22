// Assertions for the deterministic operator quantifier.
// Run: node --test tools/ai/rl/layout_min/operator_quantify.selftest.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildOperatorReport, quantifyOperator, resolveSelectedSkill, readData, generate, looseNumber,
  keyLeaf, REPORT_PATH, SCHEMA_VERSION,
} from './operator_quantify.mjs';
import { TEXT_RULES_VERSION } from './operator_semantics_registry.mjs';

const { chess, garrisons } = readData();
const report = buildOperatorReport({ chess, garrisons });
const byId = new Map(report.operators.map((o) => [o.chessId, o]));
const op = (id) => {
  const o = byId.get(id);
  assert.ok(o, `missing operator ${id}`);
  return o;
};
const approx = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('all 312 chess records are covered; selected skills 288 and 24 no-skill DIY placeholders', () => {
  assert.equal(report.schemaVersion, 'operator-quantification-v1');
  assert.equal(SCHEMA_VERSION, 'operator-quantification-v1');
  assert.equal(report.operators.length, 312);
  assert.equal(Object.keys(chess).length, 312);
  assert.equal(new Set(report.operators.map((o) => o.chessId)).size, 312);
  assert.equal(report.inputs.chessRecords, 312);
  assert.equal(report.inputs.withSelectedSkill, 288);
  assert.equal(report.inputs.withoutSkill, 24);
  assert.equal(report.inputs.distinctCharIds, 144);
  assert.equal(report.inputs.distinctSelectedSkillIds, 142);
  assert.deepEqual(report.inputs.byChessType, { PRESET: 154, NORMAL: 134, DIY: 24 });
  assert.equal(report.operators.filter((o) => o.hasSkill).length, 288);
  const noSkill = report.operators.filter((o) => !o.hasSkill);
  assert.equal(noSkill.length, 24);
  for (const o of noSkill) {
    assert.equal(o.chessType, 'DIY');
    assert.equal(o.stats, null);
    assert.equal(o.coverage, 'unknown', `${o.chessId} must stay unknown (DIY placeholder without stats/skill)`);
    assert.equal(o.selectedSkill.skillKind, 'none');
    assert.equal(o.selectedSkill.burstCoef, null);
    assert.equal(o.unknownSkillFlag, 0);
  }
  for (const o of report.operators) {
    assert.ok(o.name, `${o.chessId} name`);
    assert.ok(o.selectedSkill, `${o.chessId} selectedSkill`);
    assert.ok(['exact', 'partial', 'unknown'].includes(o.coverage));
    assert.ok(['exact', 'partial', 'unknown'].includes(o.mechanisms.status));
  }
});

test('coverage audit counters are consistent (skill exact/partial/unknown and mechanism counts)', () => {
  const c = report.coverage;
  assert.equal(c.operators.total, 312);
  assert.deepEqual(
    { exact: c.operators.exact, partial: c.operators.partial, unknown: c.operators.unknown },
    { exact: 102, partial: 186, unknown: 24 },
  );
  assert.deepEqual(
    { withSkillExact: c.operators.withSkillExact, withSkillPartial: c.operators.withSkillPartial, withSkillUnknown: c.operators.withSkillUnknown },
    { withSkillExact: 102, withSkillPartial: 186, withSkillUnknown: 0 },
  );
  assert.deepEqual(
    { noSkillExact: c.operators.noSkillExact, noSkillPartial: c.operators.noSkillPartial, noSkillUnknown: c.operators.noSkillUnknown },
    { noSkillExact: 0, noSkillPartial: 0, noSkillUnknown: 24 },
  );
  assert.equal(c.operators.exact + c.operators.partial + c.operators.unknown, 312);
  assert.equal(c.operators.withSkillExact + c.operators.withSkillPartial + c.operators.withSkillUnknown, 288);
  assert.equal(c.operators.unknownChessIds.length, 24);
  assert.equal(c.operators.partialChessIds.length, 186);
  assert.equal(c.skills.selectedRecords, 288);
  assert.equal(c.skills.exact, 102);
  assert.equal(c.skills.partial, 186);
  assert.equal(c.skills.unknown, 0);
  assert.equal(c.skills.overrideRecords, 8);
  assert.equal(c.skills.genericRecords, 280);
  assert.deepEqual(c.skills.byKind, { damage: 240, utility: 16, heal: 32 });
  assert.deepEqual(c.skills.byDamageType, { phys: 160, arts: 80, none: 16, heal: 32 });
  assert.deepEqual(c.mechanisms, {
    exact: 29, partial: 283, unknown: 0,
    talents: { total: 484, exact: 267, partial: 217, unknown: 0 },
    activeModulesNotModelled: 139, inactiveModules: 144,
    unmodeledGarrisonEntries: 329, missingGarrisonEntries: 0, operatorsWithUnmodeledGarrisons: 278,
  });
  assert.deepEqual(c.layers, {
    operatorsWithLayerRules: 10, rules: 10,
    ruleTypes: { SERVER_GAIN_BOND_LAYER_BY_REFRESH_CNT: 2, SERVER_ADD_BOND_POSITION: 8 },
    exactRules: 10, partialRules: 0,
    affectedChessIds: ['chess_char_2_07_a', 'chess_char_2_07_b', 'chess_char_2_17_a', 'chess_char_2_17_b', 'chess_char_3_16_a', 'chess_char_3_16_b', 'chess_char_3_26_a', 'chess_char_3_26_b', 'chess_char_6_20_a', 'chess_char_6_20_b'],
  });
  assert.equal(c.textRules.version, 'operator-text-rules-v1');
  assert.equal(TEXT_RULES_VERSION, 'operator-text-rules-v1');
  assert.ok(c.textRules.applications['hits-lianji'] >= 2, 'Chinese numeral 三连击 must be parsed by the centralized rule');
  assert.ok(c.textRules.applications['aoe-all-enemies'] > 0);
  assert.ok(c.textRules.applications['talent:shield-yiceng'] >= 2);
  // selected skill prefabs: no unresolved skill prefab; the only unknown key is the no-skill placeholder
  assert.equal(c.skills.unknown, 0);
  assert.deepEqual(c.unknownPrefabs.map((p) => p.prefabId), ['(none)']);
  assert.equal(c.unknownPrefabs[0].unknownRecords, 24);
  for (const o of report.operators.filter((x) => x.hasSkill)) {
    assert.equal(o.unknownSkillFlag, 0);
    assert.equal(o.selectedSkill.status === 'unknown' ? 1 : 0, 0);
    if (o.status === 'partial') assert.equal(o.partialSkillFlag, 1);
    if (o.status === 'exact') assert.equal(o.partialSkillFlag, 0);
  }
  // partial reasons are never silent: every partial skill carries at least one reason
  for (const o of report.operators.filter((x) => x.hasSkill && x.status === 'partial')) {
    assert.ok(o.selectedSkill.reasons.length > 0, `${o.chessId} partial without reason`);
  }
});

test('艾雅法拉 S3 火山: high arts burst, target count 4, no heal/control, per-target vs total separated', () => {
  const a = op('chess_char_4_02_a');
  const s = a.selectedSkill;
  assert.equal(a.name, '艾雅法拉');
  assert.equal(s.skillId, 'skchr_amgoat_3');
  assert.equal(s.name, '火山');
  assert.equal(s.status, 'exact');
  assert.equal(s.skillKind, 'damage');
  assert.deepEqual(s.damageTypes, ['arts']);
  assert.equal(s.perHitCoef, 1.7);
  assert.equal(s.hitsPerTarget, 1);
  assert.equal(s.targetsPerAttack, 4);
  assert.equal(s.pattern, 'multiTargetEachHit');
  assert.equal(s.targetModeCode, 4);
  assert.equal(s.aoe, null);
  assert.equal(s.isAoe, false);
  assert.equal(s.burstCoefPerTarget, 1.7);
  assert.equal(s.burstCoefTotal, 6.8);
  assert.equal(s.burstRawDamagePerTarget, a.stats.atk * 1.7);
  assert.equal(s.burstRawDamageTotal, a.stats.atk * 6.8);
  assert.equal(s.heal, null);
  assert.deepEqual(s.control, []);
  assert.equal(s.durationSec, 15);
  assert.equal(s.spCost, 80);
  assert.equal(s.initSp, 33);
  assert.equal(s.uptimeMethod, 'duration / (duration + spCost/spRecovery=80/1)');
  approx(s.uptime, 15 / 95, 1e-3);
  assert.equal(s.modelSource, 'registry-override');
  assert.ok(s.engine.length >= 3);
  assert.ok(s.engine.some((e) => e.file.endsWith('op-amgoat.js')));
  assert.equal(a.coverage, 'exact');
  // elite form has the data's rank-7 blackboard (targets 5, atk +85%), resolved dynamically from data
  const b = op('chess_char_4_02_b');
  assert.equal(b.selectedSkill.status, 'exact');
  assert.equal(b.selectedSkill.perHitCoef, 1.85);
  assert.equal(b.selectedSkill.targetsPerAttack, 5);
  assert.equal(b.selectedSkill.burstCoefTotal, 9.25);
  assert.equal(b.coverage, 'exact');
  // talent 炎息 aura +16% caster ATK, 乱火 SP range 10..20
  assert.equal(a.mechanisms.talents[0].effects.atkPct, 0.16);
  assert.equal(a.mechanisms.talents[0].aura.affectsProfession, 'CASTER');
  assert.equal(a.mechanisms.talents[1].effects.spMin, 10);
  assert.equal(a.mechanisms.talents[1].effects.spMax, 20);
  assert.equal(a.mechanisms.module.active, false);
});

test('空弦 S3 箭矢·暴风: 3 hits on the same target × 2 targets, physical, 6.6× total, no heal/control', () => {
  const a = op('chess_char_3_16_a');
  const s = a.selectedSkill;
  assert.equal(a.name, '空弦');
  assert.equal(s.skillId, 'skchr_archet_3');
  assert.equal(s.name, '箭矢·暴风');
  assert.equal(s.status, 'exact');
  assert.equal(s.skillKind, 'damage');
  assert.deepEqual(s.damageTypes, ['phys']);
  assert.equal(s.perHitCoef, 1.1);
  assert.equal(s.hitsPerTarget, 3, '3连击 = 3 hits on the SAME target');
  assert.equal(s.targetsPerAttack, 2, '2 targets attacked per swing');
  assert.equal(s.pattern, 'multiTargetHitsEach');
  assert.equal(s.targetModeCode, 2);
  assert.equal(s.aoe, null);
  assert.equal(s.burstCoefPerTarget, 3.3);
  assert.equal(s.burstCoefTotal, 6.6);
  approx(s.burstRawDamagePerTarget, a.stats.atk * 3.3);
  approx(s.burstRawDamageTotal, a.stats.atk * 6.6);
  assert.equal(s.heal, null);
  assert.deepEqual(s.control, []);
  assert.equal(s.durationSec, 20);
  assert.equal(s.spCost, 37);
  assert.ok(s.uptime > 0 && s.uptime < 1);
  assert.ok(s.uptimeMethod.includes('INCREASE_WHEN_ATTACK') || s.uptimeMethod.includes('attackIntervalSec'));
  // talent 兰登战术: attack-SP snipers +1 SP / 2.5 s; 铁弦: one-hit shield, +9 SP on break
  assert.equal(a.mechanisms.talents[0].effects.spGain, 1);
  assert.equal(a.mechanisms.talents[0].effects.intervalSec, 2.5);
  assert.equal(a.mechanisms.talents[0].aura.affectsProfession, 'SNIPER');
  assert.equal(a.mechanisms.talents[1].shield.hits, 1);
  assert.equal(a.mechanisms.talents[1].shield.amount, null);
  assert.equal(a.mechanisms.talents[1].effects.spGain, 9);
  assert.equal(a.mechanisms.status, 'exact');
  assert.equal(a.mechanisms.module.active, false);
  // layer rule from garrisons.json: SERVER_PREP_START self+front +3, requires board
  assert.equal(a.layerRules.length, 1);
  const r = a.layerRules[0];
  assert.equal(r.garrisonId, 'garrison_93_a');
  assert.equal(r.eventType, 'SERVER_PREP_START');
  assert.equal(r.effectKey, 'SERVER_ADD_BOND_POSITION');
  assert.equal(r.requiresBoard, true);
  assert.equal(r.positionRelation, 'self+front');
  assert.equal(r.amount, 3);
  assert.equal(r.targetBonds, 'allActiveBondsOfEachTargetUnit');
  assert.equal(r.status, 'exact');
  // elite has +6 and an active (unmodelled) module
  const b = op('chess_char_3_16_b');
  assert.equal(b.layerRules[0].amount, 6);
  assert.equal(b.mechanisms.module.active, true);
  assert.equal(b.mechanisms.status, 'partial');
  assert.equal(b.selectedSkill.status, 'exact');
});

test('霍尔海雅 S2 群星逶迤: 9 random shots × 0.27, total 2.43 (not 0.27); levitate 1s@10%; talents silence/weightless', () => {
  const a = op('chess_char_4_18_a');
  const s = a.selectedSkill;
  assert.equal(a.name, '霍尔海雅');
  assert.equal(s.skillId, 'skchr_heyak_2');
  assert.equal(s.status, 'exact');
  assert.equal(s.skillKind, 'damage');
  assert.deepEqual(s.damageTypes, ['arts']);
  assert.equal(s.perHitCoef, 0.27);
  assert.equal(s.hitsPerTarget, 9);
  assert.equal(s.targetsPerAttack, 9);
  assert.equal(s.shots, 9);
  assert.equal(s.pattern, 'randomShots');
  assert.equal(s.targetModeCode, 9);
  assert.equal(s.burstCoefPerTarget, 2.43);
  assert.equal(s.burstCoefTotal, 2.43, 'random shots total = perHit * shots, not shots*shots and not 0.27 alone');
  assert.equal(s.burstCoef, 2.43);
  approx(s.burstRawDamageTotal, a.stats.atk * 2.43);
  assert.equal(s.heal, null);
  assert.equal(s.control.length, 1);
  const lev = s.control[0];
  assert.equal(lev.control, 'levitate');
  assert.equal(lev.durationSec, 1);
  assert.equal(lev.probability, 0.1);
  assert.equal(lev.perHit, true);
  assert.equal(lev.source, 'skill.bb:attack@levitate');
  assert.equal(s.controlStatus, 'exact');
  assert.equal(s.maxControlDurationSec, 1);
  assert.equal(s.engine.length >= 4, true);
  assert.ok(s.engine.some((e) => e.file.endsWith('op-heyak.js') && String(e.lines) === '58,58'));
  assert.equal(s.durationSec, 16);
  assert.equal(s.spCost, 36);
  approx(s.uptime, 16 / 52, 1e-3);
  // talents: 传承终焉 atk_scale 1.23 + silence 3s on airborne targets; 曾有羽翼 weightless above 80% HP in range
  const t0 = a.mechanisms.talents[0];
  assert.equal(t0.effects.atkScale, 1.23);
  assert.equal(t0.control.length, 1);
  assert.equal(t0.control[0].control, 'silence');
  assert.equal(t0.control[0].durationSec, 3);
  assert.ok(t0.conditions.includes('airborneTarget'));
  const t1 = a.mechanisms.talents[1];
  assert.equal(t1.effects.hpRatioThreshold, 0.8);
  assert.equal(t1.control.length, 1);
  assert.equal(t1.control[0].control, 'weightless');
  assert.equal(t1.control[0].condition, 'hpRatio > 0.8');
  assert.equal(t1.control[0].persistentCondition, true);
  // elite form: data carries 0.35 per hit and 12% probability -> 3.15 total
  const b = op('chess_char_4_18_b');
  assert.equal(b.selectedSkill.perHitCoef, 0.35);
  assert.equal(b.selectedSkill.burstCoefTotal, 3.15);
  assert.equal(b.selectedSkill.control[0].probability, 0.12);
});

test('纯烬艾雅法拉 S3 火山回响: heal skill, 5 shots × 0.35, zero damage DPS, HoT/shield-like talent data', () => {
  const a = op('chess_char_5_01_a');
  const s = a.selectedSkill;
  assert.equal(a.name, '纯烬艾雅法拉');
  assert.equal(a.healOperator, true);
  assert.equal(s.skillId, 'skchr_agoat2_3');
  assert.equal(s.name, '火山回响');
  assert.equal(s.status, 'exact');
  assert.equal(s.skillKind, 'heal');
  assert.deepEqual(s.damageTypes, []);
  assert.equal(s.perHitCoef, 0.35);
  assert.equal(s.hitsPerTarget, 5);
  assert.equal(s.targetsPerAttack, 5);
  assert.equal(s.shots, 5);
  assert.equal(s.pattern, 'randomShots');
  assert.equal(s.targetModeCode, 5);
  assert.equal(s.burstCoefTotal, null);
  assert.equal(s.burstRawDamage, null);
  assert.equal(s.normalDps, 0, 'heal operator normal attack must not count as damage DPS');
  assert.equal(s.skillDpsPerTarget, 0);
  assert.equal(s.skillDpsTotal, 0);
  assert.ok(s.heal);
  assert.equal(s.heal.skillHeal, true);
  assert.equal(s.heal.healScale, 0.35);
  approx(s.heal.healPerHit, a.stats.atk * 0.35);
  approx(s.heal.healBurstPerTarget, a.stats.atk * 0.35 * 5);
  approx(s.heal.healBurstTotal, a.stats.atk * 0.35 * 5);
  assert.ok(s.heal.healDpsPerTarget > 0);
  assert.equal(s.control.length, 0);
  assert.equal(s.durationSec, 50);
  assert.equal(s.spCost, 75);
  approx(s.uptime, 50 / 125, 1e-3);
  assert.equal(s.engine.length >= 3, true);
  // 氤氲 HoT: 10% per stack, 6 s, max 3 stacks
  const t0 = a.mechanisms.talents[0];
  assert.ok(t0.healOverTime);
  assert.equal(t0.healOverTime.healScale, 0.1);
  assert.equal(t0.healOverTime.durationSec, 6);
  assert.equal(t0.healOverTime.maxStacks, 3);
  const t1 = a.mechanisms.talents[1];
  assert.equal(t1.effects.maxHpPct, 0.08);
  assert.equal(t1.effects.epDamageResistance, 0.12);
  // elite form data: 0.45 heal scale, 5 shots
  const b = op('chess_char_5_01_b');
  assert.equal(b.selectedSkill.status, 'exact');
  assert.equal(b.selectedSkill.heal.healScale, 0.45);
  approx(b.selectedSkill.heal.healBurstTotal, b.stats.atk * 0.45 * 5);
});

test('塞雷娅 S1 急救: non-medic operator with a heal skill -> heal flag/skillHeal, no damage DPS from the heal', () => {
  const a = op('chess_char_5_17_a');
  const s = a.selectedSkill;
  assert.equal(a.name, '塞雷娅');
  assert.equal(a.healOperator, false, 'old operator-level heal flag stays MEDIC/heal-type only');
  assert.equal(s.skillId, 'skchr_demkni_1');
  assert.equal(s.status, 'exact');
  assert.equal(s.skillKind, 'heal');
  assert.deepEqual(s.damageTypes, []);
  assert.equal(s.normalDps > 0, true, 'TANK still has a physical normal attack');
  assert.equal(s.skillDpsPerTarget, 0);
  assert.equal(s.skillDpsTotal, 0);
  assert.ok(s.heal && s.heal.skillHeal);
  assert.equal(s.heal.healScale, 1.3);
  approx(s.heal.healPerHit, a.stats.atk * 1.3);
  approx(s.heal.healBurstPerTarget, a.stats.atk * 1.3);
  assert.equal(s.burstCoef, null);
  assert.equal(s.control.length, 0);
});

test('no-skill synthetic operator and unresolved synthetic skill are explicit, never guessed', () => {
  const base = {
    chessId: 'synthetic_plain', name: '无技能测试', charId: 'synthetic', chessType: 'NORMAL', stats: {
      maxHp: 1200, atk: 500, def: 200, res: 10, blockCnt: 1, bat: 1, aspd: 100, spRecovery: 1, cost: 10, respawnTime: 30,
    },
    dmgType: 'phys', attackKind: 'melee', profession: 'WARRIOR', canHitFly: false, rangeGrid: [[0, 0]], bonds: [], garrisonIds: [], talents: [],
  };
  const plain = quantifyOperator(base, {});
  assert.equal(plain.hasSkill, false);
  assert.equal(plain.coverage, 'exact');
  assert.equal(plain.selectedSkill.skillKind, 'none');
  assert.equal(plain.selectedSkill.exists, false);
  assert.equal(plain.selectedSkill.status, 'none');
  assert.equal(plain.selectedSkill.burstCoef, null);
  assert.equal(plain.selectedSkill.skillDpsPerTarget, 0);
  assert.equal(plain.selectedSkill.normalDps, 500);
  assert.equal(plain.selectedSkill.heal, null);
  assert.deepEqual(plain.selectedSkill.control, []);
  assert.equal(plain.mechanisms.status, 'exact');

  const mysterious = quantifyOperator({
    ...base, chessId: 'synthetic_unknown', name: '未知技能测试',
    skill: { skillId: 'sk_synthetic_unknown', prefabId: 'sk_synthetic_unknown', name: '未知', desc: '神秘的未知效果', skillType: 'MANUAL', duration: 10, spCost: 10, initSp: 0, spType: 'INCREASE_WITH_TIME', bb: { mystery: 1 } },
  }, {});
  const us = mysterious.selectedSkill;
  assert.equal(us.status, 'unknown');
  assert.equal(us.skillKind, 'unknown');
  assert.equal(us.unknownSkillFlag, 1);
  assert.equal(us.perHitCoef, null);
  assert.equal(us.burstCoefTotal, null);
  assert.equal(us.skillDpsPerTarget, null);
  assert.ok(us.reasons.some((r) => /no recognized damage\/heal\/utility effect/.test(r)));

  const textControl = quantifyOperator({
    ...base, chessId: 'synthetic_text_control', name: '文本控制测试',
    skill: { skillId: 'sk_synthetic_text_control', prefabId: 'sk_synthetic_text_control', name: '测试', desc: '攻击力提升至150%，命中时使目标晕眩2秒', skillType: 'MANUAL', duration: 10, spCost: 10, initSp: 0, spType: 'INCREASE_WITH_TIME', bb: { atk_scale: 1.5 } },
  }, {});
  const ts = textControl.selectedSkill;
  assert.equal(ts.skillKind, 'damage');
  assert.equal(ts.perHitCoef, 1.5);
  assert.equal(ts.status, 'partial');
  assert.equal(ts.control.length, 1);
  assert.equal(ts.control[0].control, 'stun');
  assert.equal(ts.control[0].durationSec, 2);
  assert.equal(ts.control[0].textDerived, true);
  assert.equal(ts.controlStatus, 'partial');
  assert.equal(ts.unknownSkillFlag, 0);
  assert.equal(ts.partialSkillFlag, 1);
});

test('layer-rule extraction: 空弦/渡桥/复奏 and other exact position/refresh garrisons', () => {
  const q = op('chess_char_2_17_a'); // 渡桥
  assert.equal(q.name, '渡桥');
  assert.equal(q.layerRules.length, 1);
  assert.equal(q.layerRules[0].eventType, 'SERVER_PREP_FIN');
  assert.equal(q.layerRules[0].effectKey, 'SERVER_ADD_BOND_POSITION');
  assert.equal(q.layerRules[0].amount, 2);
  assert.equal(q.layerRules[0].requiresBoard, true);
  assert.equal(q.layerRules[0].positionRelation, 'self+front');
  assert.equal(q.layerRules[0].status, 'exact');
  const qb = op('chess_char_2_17_b');
  assert.equal(qb.layerRules[0].amount, 4);

  const f = op('chess_char_2_07_a'); // 复奏
  assert.equal(f.name, '复奏');
  assert.equal(f.layerRules.length, 1);
  const fr = f.layerRules[0];
  assert.equal(fr.eventType, 'SERVER_REFRESH_SHOP');
  assert.equal(fr.effectKey, 'SERVER_GAIN_BOND_LAYER_BY_REFRESH_CNT');
  assert.equal(fr.amount, 3);
  assert.equal(fr.requiresBoard, false, '复奏 works in the preparation area (off-board)');
  assert.equal(fr.offBoardAlsoWorks, true);
  assert.deepEqual(fr.targetBonds, ['siracusaShip', 'lethaniaShip']);
  assert.equal(fr.refreshCount, 1);
  assert.equal(fr.positionRelation, 'none (board or preparation area/hand)');
  assert.equal(fr.status, 'exact');
  assert.ok(fr.engine.some((e) => e.file.endsWith('garrisons/meta.js')));
  const fb = op('chess_char_2_07_b');
  assert.equal(fb.layerRules[0].amount, 6);

  // all layer rules are exact in this version; every operator has no missing garrison IDs
  assert.equal(report.coverage.layers.partialRules, 0);
  assert.equal(report.coverage.mechanisms.missingGarrisonEntries, 0);
  // non-layer garrisons are listed as unmodeled, not silently dropped
  const amgoat = op('chess_char_4_02_a');
  assert.ok(amgoat.mechanisms.unmodeledGarrisons.length > 0);
  assert.ok(amgoat.mechanisms.unmodeledGarrisons.some((x) => x.effectKey === 'act1autochess_gar_eff_attrByBond'));
});

test('centralized text rules and helpers: Chinese numerals, extra-strike/unmodeled hints -> partial', () => {
  assert.equal(looseNumber('三'), 3);
  assert.equal(looseNumber('十'), 10);
  assert.equal(looseNumber('十二'), 12);
  assert.equal(looseNumber('二十'), 20);
  assert.equal(looseNumber('4'), 4);
  assert.equal(keyLeaf('attack@atk_scale'), 'atk_scale');
  assert.equal(keyLeaf('attack@s2_atk_scale'), 's2_atk_scale');
  assert.equal(keyLeaf('pasngr_s_1.max_target'), 'max_target');
  // 伺夜 desc "攻击变为三连击" has no attack@times key -> centralized Chinese-numeral rule -> partial, hits=3
  const vigil = op('chess_char_3_14_a').selectedSkill;
  assert.equal(vigil.hitsPerTarget, 3);
  assert.equal(vigil.status, 'partial');
  assert.ok(vigil.textRuleApplications.some((a) => a.ruleId === 'hits-lianji'));
  // 水灯心 desc "额外斩击目标4次" is not folded into hits silently: partial with reason
  const bridget = op('chess_char_3_15_a').selectedSkill;
  assert.equal(bridget.status, 'partial');
  assert.ok(bridget.reasons.some((r) => /extra strikes/.test(r)));
  // 星源 chain.max_target alongside max_target -> multiple target candidates -> partial
  const halo = op('chess_char_2_22_a').selectedSkill;
  assert.equal(halo.status, 'partial');
  assert.ok(halo.reasons.some((r) => /multiple max_target candidates/.test(r)));
  // 黍 desc mentions healing alongside damage; only damage model resolved -> partial
  const shu = op('chess_char_5_05_a').selectedSkill;
  assert.equal(shu.status, 'partial');
  assert.ok(shu.reasons.some((r) => /healing alongside a damage skill/.test(r)));
});

test('deliverable report is fresh and deterministic', () => {
  const a = generate({ write: false }).json;
  const b = generate({ write: false }).json;
  assert.equal(a, b, 'two builds must be byte-identical');
  assert.ok(fs.existsSync(REPORT_PATH), 'report file must exist');
  const onDisk = fs.readFileSync(REPORT_PATH, 'utf8');
  assert.equal(onDisk, a, 'report is stale: rerun node tools/ai/rl/layout_min/operator_quantify.mjs');
  assert.ok(!a.includes('generatedAt'), 'no timestamps in the deterministic report');
  assert.equal(report.schemaVersion, 'operator-quantification-v1');
  assert.ok(report.policy && /10 = AOE\/unbounded/.test(report.policy.targetModeCode));
  assert.ok(report.compactFeatureLayout.compactUnitFeatures.includes('targetModeCode'));
  assert.ok(report.policy.textRulesVersion);
});
