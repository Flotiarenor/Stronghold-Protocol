// Assertions for the deterministic enemy quantifier.
// Run: node --test tools/ai/rl/layout_min/enemy_quantify.selftest.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildReport, generate, readEnemies, attackIntervalSec,
  ENEMIES_PATH, REPORT_PATH,
} from './enemy_quantify.mjs';

const enemies = readEnemies(ENEMIES_PATH);
const report = buildReport(enemies);
const byKey = new Map(report.enemies.map((e) => [e.key, e]));
const allSkills = report.enemies.flatMap((e) => e.skills.map((s) => ({ ...s, enemyKey: e.key })));
const skillOf = (enemyKey, prefabKey) => {
  const e = byKey.get(enemyKey);
  assert.ok(e, `missing enemy ${enemyKey}`);
  const s = e.skills.find((x) => x.prefabKey === prefabKey);
  assert.ok(s, `missing skill ${prefabKey} on ${enemyKey}`);
  return s;
};
const approx = (actual, expected, eps = 1e-9) => assert.ok(Math.abs(actual - expected) <= eps, `${actual} != ${expected}`);

test('all 342 enemies have a stable record with base fields', () => {
  assert.equal(report.enemies.length, 342);
  assert.equal(report.inputs.enemyCount, 342);
  assert.equal(new Set(report.enemies.map((e) => e.key)).size, 342);
  for (const e of report.enemies) {
    assert.equal(typeof e.key, 'string');
    assert.ok(e.key.length > 0);
    assert.equal(typeof e.name, 'string');
    assert.ok(e.rank, `${e.key} rank`);
    assert.ok(e.applyWay, `${e.key} applyWay`);
    assert.ok(e.stats && typeof e.stats.maxHp === 'number' && typeof e.stats.atk === 'number', `${e.key} stats`);
    assert.equal(typeof e.attrPower, 'number');
    assert.ok(e.attrPower > 0, `${e.key} attrPower must be non-zero`);
    assert.equal(typeof e.be, 'number');
    assert.equal(typeof e.beFactor, 'number');
    assert.equal(e.skillCount, e.skills.length);
    assert.equal(e.aggregate.skillCount, e.skills.length);
    assert.ok(['full', 'partial', 'unknown'].includes(e.aggregate.coverage));
  }
  // enemies.json has 222 skill-less enemies; they are full trivially.
  assert.equal(report.enemies.filter((e) => !e.hasSkills).length, 222);
  assert.equal(report.enemies.filter((e) => e.hasSkills).length, 120);
});

test('inventory matches enemies.json (skills, prefabs, empty bb)', () => {
  const raw = Object.values(enemies);
  assert.equal(raw.length, 342);
  assert.equal(raw.filter((e) => (e.skills || []).length > 0).length, 120);
  assert.equal(raw.reduce((n, e) => n + (e.skills || []).length, 0), 185);
  assert.equal(report.inputs.skillRecordCount, 185);
  assert.equal(new Set(allSkills.map((s) => s.prefabKey)).size, 125);
  assert.equal(report.inputs.distinctPrefabKeys, 125);
  assert.equal(allSkills.filter((s) => s.emptyBb).length, 52);
  assert.equal(report.inputs.emptyBbSkillRecords, 52);
  // per-record raw data is preserved in provenance
  for (const e of raw) for (const s of e.skills || []) {
    const rec = skillOf(e.key, s.prefabKey);
    assert.deepEqual(rec.provenance.data.bb, s.bb || {});
    assert.equal(rec.cooldown, s.cooldown);
    assert.equal(rec.initCooldown, s.initCooldown);
    assert.equal(rec.spCost, s.spCost);
    assert.ok(Array.isArray(rec.provenance.engine));
    assert.ok(rec.provenance.registry.file.endsWith('enemy_skill_registry.mjs'));
    assert.ok(rec.provenance.sources.includes('registry:' + s.prefabKey) || rec.status === 'unknown');
  }
});

test('CrossAttack (速射劲弩手/速射轻弩手): 3 phys bolts, 1x ATK each, no AOE, unblocked+aligned, cd5/init2', () => {
  for (const key of ['enemy_1403_gunsho', 'enemy_1403_gunsho_2']) {
    const s = skillOf(key, 'CrossAttack');
    assert.equal(s.status, 'exact');
    assert.equal(s.perHitCoef, 1);
    assert.equal(s.hits, 3);
    assert.equal(s.times, 3);
    assert.equal(s.perTargetCoef, 3);
    assert.equal(s.burstCoef, 3);
    assert.equal(s.aoe, null);
    assert.deepEqual(s.damageTypes, ['phys']);
    assert.equal(s.unblockedOnly, true);
    assert.equal(s.alignedOnly, true);
    assert.equal(s.silenceable, true);
    assert.equal(s.maxTargets, 1);
    assert.equal(s.cooldown, 5);
    assert.equal(s.initCooldown, 2);
    for (const mode of ['line', 'firstOnLine', 'alignedOnly', 'unblockedOnly', 'attackTurn']) assert.ok(s.targetMode.includes(mode), mode);
    assert.equal(s.unknownSkillFlag, 0);
    assert.equal(s.partialSkillFlag, 0);
    assert.equal(s.emptyBb, true);
    // coefficients come from named engine constants (GUNSHO_SHOTS), not from invented blackboard values
    assert.equal(s.provenance.data.bbKeysUsed.length, 0);
    assert.ok(s.provenance.engine.some((src) => src.file.endsWith('regulation.js') && src.lines[0] <= 1024 && src.lines[1] >= 1068));
    assert.equal(s.assumptions.length, 0);
    const e = byKey.get(key);
    assert.equal(e.aggregate.coverage, 'full');
    assert.equal(e.aggregate.burstCoef, 3);
    assert.equal(e.aggregate.burstRawDamage, e.stats.atk * 3);
    assert.equal(e.aggregate.unblockedOnly, true);
    assert.equal(e.aggregate.alignedOnly, true);
    assert.equal(e.aggregate.aoe, null);
    assert.equal(e.aggregate.fallback.used, false);
  }
});

test('CrossAttack enemy-specific overrides: 重弩突袭者 arts+stun bolt, 自在 arts cross', () => {
  const m = skillOf('enemy_1404_msnip', 'CrossAttack');
  assert.equal(m.status, 'exact');
  assert.equal(m.hits, 1);
  assert.equal(m.perHitCoef, 1);
  assert.equal(m.perTargetCoef, 1);
  assert.deepEqual(m.damageTypes, ['arts']);
  assert.equal(m.aoe, null);
  assert.equal(m.unblockedOnly, true);
  assert.equal(m.alignedOnly, true);
  assert.equal(m.control.stun.duration, 5);
  assert.equal(m.cooldown, 8);
  assert.equal(m.initCooldown, 2);
  assert.equal(m.special.chargeSec, 1.4);

  const x = skillOf('enemy_1517_xi', 'CrossAttack');
  assert.equal(x.status, 'exact');
  assert.equal(x.perHitCoef, 1);
  assert.equal(x.hits, 1);
  assert.deepEqual(x.damageTypes, ['arts']);
  assert.equal(x.aoe.shape, 'plus');
  assert.equal(x.aoe.radius, 2);
  assert.equal(x.maxTargets, 2);
  assert.equal(x.unblockedOnly, false);
  assert.equal(x.alignedOnly, false);
  // xi's unknown skill slots keep the whole enemy out of "full"
  assert.equal(byKey.get('enemy_1517_xi').aggregate.coverage, 'unknown');
});

test('CrossBomb (马特奥的近卫): 2 bombs, 0.4 each, radius 1.1 AOE, per-target cap 0.8, unblocked-only, DR 0.4', () => {
  const s = skillOf('enemy_1409_bdguad_2', 'CrossBomb');
  assert.equal(s.status, 'exact');
  assert.equal(s.hits, 2);
  assert.equal(s.times, 2);
  assert.equal(s.perHitCoef, 0.4);
  assert.equal(s.perTargetCoef, 0.8);
  assert.equal(s.burstCoef, 0.8);
  approx(s.perHitCoef * s.hits, 0.8);
  assert.ok(s.aoe, 'CrossBomb must carry an AOE descriptor');
  assert.equal(s.aoe.shape, 'circle');
  approx(s.aoe.radius, 1.1);
  assert.equal(s.aoe.perHitCoef, 0.4);
  assert.equal(s.aoe.perTargetBurstCoef, 0.8);
  assert.equal(s.aoe.teamTotalCoef, null, 'team total must not be stored as a coefficient');
  assert.equal(s.special.teamTotalCoef, null);
  assert.equal(s.special.teamTotalCoef, null);
  assert.deepEqual(s.damageTypes, ['phys']);
  assert.equal(s.unblockedOnly, true);
  assert.equal(s.alignedOnly, true);
  assert.equal(s.silenceable, true);
  assert.equal(s.unblockedDamageReduction, 0.4);
  assert.equal(s.cooldown, 15);
  assert.equal(s.initCooldown, 2);
  assert.equal(s.special.gapSec, 0.1);
  assert.equal(s.special.damageResistanceOnlyWhileUnblocked, true);
  for (const mode of ['line', 'firstOnLine', 'alignedOnly', 'unblockedOnly', 'aoeOnHit']) assert.ok(s.targetMode.includes(mode), mode);
  assert.deepEqual(s.provenance.data.bbKeysUsed.sort(), ['atk_scale', 'projectile_range', 'times']);
  assert.ok(s.provenance.data.talentKeysUsed.includes('DmgResist.damage_resistance'));
  assert.ok(s.provenance.engine.some((src) => src.file.endsWith('regulation.js') && src.fn === 'kitBdguad' && src.lines[0] <= 263 && src.lines[1] >= 300));
  assert.equal(s.assumptions.length, 0);
  const e = byKey.get('enemy_1409_bdguad_2');
  assert.equal(e.aggregate.coverage, 'full');
  assert.equal(e.aggregate.burstCoef, 0.8);
  assert.equal(e.aggregate.burstRawDamage, e.stats.atk * 0.8);
  assert.equal(e.aggregate.unblockedDamageReduction, 0.4);
  assert.equal(e.aggregate.aoe.radius, 1.1);
  assert.equal(e.aggregate.aoe.perTargetBurstCoef, 0.8);
  // per-target cap is NOT a multi-target sum: 0.8 stays 0.8 even though AOE can hit several allies
  assert.equal(e.aggregate.aoe.teamTotalCoef, null);
});

test('empty bb skills are never silently given a guessed precise multiplier', () => {
  const empty = allSkills.filter((s) => s.emptyBb);
  assert.equal(empty.length, 52);
  assert.equal(report.coverage.skills.emptyBb.total, 52);
  assert.deepEqual(
    {
      exact: empty.filter((s) => s.status === 'exact').length,
      partial: empty.filter((s) => s.status === 'partial').length,
      unknown: empty.filter((s) => s.status === 'unknown').length,
    },
    { exact: report.coverage.skills.emptyBb.exact, partial: report.coverage.skills.emptyBb.partial, unknown: report.coverage.skills.emptyBb.unknown },
  );
  assert.ok(report.coverage.skills.emptyBb.unknown > 0, 'some empty-bb prefabs are unimplemented and must stay unknown');
  assert.equal(report.coverage.skills.emptyBb.unknownWithNumericCoef, 0);
  for (const s of empty.filter((x) => x.status === 'unknown')) {
    assert.equal(s.unknownSkillFlag, 1);
    assert.equal(s.partialSkillFlag, 0);
    assert.equal(s.perTargetCoef, null, `${s.enemyKey}:${s.prefabKey} must not invent a coefficient`);
    assert.equal(s.perHitCoef, null);
    assert.equal(s.hits, null);
    assert.equal(s.aoe, null);
    assert.deepEqual(s.damageTypes, []);
    assert.ok(s.provenance.unknownReason && s.provenance.unknownReason.length > 0);
  }
  // Any empty-bb skill that DOES carry a coefficient must cite engine source/talent bb instead of a guessed bb number.
  for (const s of empty.filter((x) => x.status !== 'unknown' && x.perTargetCoef != null)) {
    assert.equal(s.unknownSkillFlag, 0);
    assert.ok(s.provenance.engine.length > 0, `${s.enemyKey}:${s.prefabKey} exact without engine provenance`);
    assert.ok(s.provenance.data.talentKeysUsed.length > 0 || s.provenance.data.bbKeysUsed.length === 0, `${s.enemyKey}:${s.prefabKey}`);
  }
  // 重弩突袭者 has a non-empty bb atk_scale; its CrossAttack is resolved from that bb.
  const m = skillOf('enemy_1404_msnip', 'CrossAttack');
  assert.equal(m.emptyBb, false);
  assert.ok(m.provenance.data.bbKeysUsed.includes('atk_scale'));
  // A concrete empty-bb unknown: BornAnim on 深池逐火战士 has no engine handler.
  const born = skillOf('enemy_1288_duskls', 'BornAnim');
  assert.equal(born.status, 'unknown');
  assert.equal(born.unknownSkillFlag, 1);
  assert.match(born.provenance.unknownReason, /no enemy kit reads BornAnim/);
  assert.equal(byKey.get('enemy_1288_duskls').aggregate.unknownSkillFlag, 1);
  assert.equal(byKey.get('enemy_1288_duskls').aggregate.fallback.used, true);
});

test('unknown/partial audit counters, prefab audit and fallback are consistent', () => {
  const c = report.coverage;
  assert.deepEqual(
    {
      total: c.enemies.total, full: c.enemies.full, partial: c.enemies.partial, unknown: c.enemies.unknown,
      noSkills: c.enemies.noSkills, withSkills: c.enemies.withSkills,
      withSkillsFull: c.enemies.withSkillsFull, withSkillsPartial: c.enemies.withSkillsPartial,
      withSkillsUnknown: c.enemies.withSkillsUnknown,
    },
    {
      total: 342, full: 295, partial: 4, unknown: 43,
      noSkills: 222, withSkills: 120,
      withSkillsFull: 73, withSkillsPartial: 4, withSkillsUnknown: 43,
    },
  );
  assert.deepEqual(
    { total: c.skills.total, exact: c.skills.exact, partial: c.skills.partial, unknown: c.skills.unknown },
    { total: 185, exact: 123, partial: 5, unknown: 57 },
  );
  assert.equal(c.enemies.full + c.enemies.partial + c.enemies.unknown, 342);
  assert.equal(c.enemies.full, c.enemies.noSkills + c.enemies.withSkillsFull);
  assert.equal(c.enemies.partial, c.enemies.withSkillsPartial);
  assert.equal(c.enemies.unknown, c.enemies.withSkillsUnknown);
  assert.equal(c.enemies.unknownEnemies.length, c.enemies.unknown);
  assert.equal(c.enemies.partialEnemies.length, c.enemies.partial);
  assert.equal(c.skills.exact + c.skills.partial + c.skills.unknown, 185);
  assert.equal(c.skills.emptyBb.total + c.skills.nonEmptyBb.total, 185);
  assert.equal(c.skills.emptyBb.exact + c.skills.emptyBb.partial + c.skills.emptyBb.unknown, 52);
  assert.equal(c.skills.nonEmptyBb.exact + c.skills.nonEmptyBb.partial + c.skills.nonEmptyBb.unknown, 133);

  // every skill status matches its flags and the aggregate counts
  for (const e of report.enemies) {
    const exact = e.skills.filter((s) => s.status === 'exact').length;
    const partial = e.skills.filter((s) => s.status === 'partial').length;
    const unknown = e.skills.filter((s) => s.status === 'unknown').length;
    assert.equal(e.aggregate.exactSkillCount, exact);
    assert.equal(e.aggregate.partialSkillCount, partial);
    assert.equal(e.aggregate.unknownSkillCount, unknown);
    assert.equal(e.aggregate.coverage, unknown > 0 ? 'unknown' : partial > 0 ? 'partial' : 'full');
    assert.equal(e.aggregate.unknownSkillFlag, unknown > 0 ? 1 : 0);
    assert.equal(e.aggregate.partialSkillFlag, partial > 0 ? 1 : 0);
    assert.equal(e.aggregate.unknownSkills.length, unknown);
    assert.equal(e.aggregate.partialSkills.length, partial);
    assert.equal(e.aggregate.fallback.used, unknown > 0);
    assert.equal(e.aggregate.fallback.unknownSkillFlag, unknown > 0 ? 1 : 0);
    assert.equal(e.aggregate.fallback.strengthSource, 'attrPower');
    assert.equal(e.aggregate.fallback.attrPower, e.attrPower);
    assert.equal(e.aggregate.effectiveAtk, e.stats.atk);
    if (unknown > 0) assert.ok(e.aggregate.fallback.attrPower > 0);
    if (e.aggregate.coverage === 'full' && e.hasSkills && e.aggregate.burstCoef != null) {
      assert.equal(e.aggregate.burstRawDamage, e.stats.atk * e.aggregate.burstCoef);
    }
  }
  for (const s of allSkills) {
    assert.equal(s.unknownSkillFlag, s.status === 'unknown' ? 1 : 0);
    assert.equal(s.partialSkillFlag, s.status === 'partial' ? 1 : 0);
    if (s.status === 'unknown') {
      assert.equal(s.perTargetCoef, null);
      assert.equal(s.perHitCoef, null);
      assert.equal(s.aoe, null);
      assert.ok(s.provenance.unknownReason);
    }
    if (s.status === 'partial') {
      assert.ok(s.assumptions.length > 0, `${s.enemyKey}:${s.prefabKey} partial without assumptions`);
    }
  }

  // prefab audit sums to the overall skill counts
  assert.equal(report.prefabAudit.length, 125);
  assert.equal(report.prefabAudit.reduce((n, p) => n + p.skillRecords, 0), 185);
  assert.equal(report.prefabAudit.reduce((n, p) => n + p.exact, 0), c.skills.exact);
  assert.equal(report.prefabAudit.reduce((n, p) => n + p.partial, 0), c.skills.partial);
  assert.equal(report.prefabAudit.reduce((n, p) => n + p.unknown, 0), c.skills.unknown);
  assert.equal(c.unknownPrefabs.reduce((n, p) => n + p.unknownOccurrences, 0), c.skills.unknown);
  assert.deepEqual(
    c.unknownPrefabs.map((p) => p.prefabKey).sort(),
    report.prefabAudit.filter((p) => p.unknown > 0).map((p) => p.prefabKey).sort(),
  );
  for (const p of c.unknownPrefabs) assert.ok(p.reasons.length > 0, `${p.prefabKey} needs a reason`);
  const born = c.unknownPrefabs.find((p) => p.prefabKey === 'BornAnim');
  assert.ok(born);
  assert.equal(born.unknownOccurrences, 4);
  assert.equal(born.inRegistry, true);
  // an enemy with only unknown skills is still counted, not dropped and not "full"
  const drum = byKey.get('enemy_1376_ltndru');
  assert.equal(drum.aggregate.coverage, 'unknown');
  assert.equal(drum.aggregate.unknownSkillCount, 2);
  assert.equal(drum.aggregate.burstCoef, null);
  assert.equal(drum.aggregate.burstRawDamage, null);
  assert.equal(drum.aggregate.fallback.used, true);
  assert.ok(drum.aggregate.fallback.attrPower > 0);
  // partially-known enemies keep known coefficients while flagging fallback
  const ugly = byKey.get('enemy_1512_mcmstr');
  assert.equal(ugly.aggregate.coverage, 'unknown');
  assert.equal(ugly.aggregate.unknownSkillCount, 1);
  assert.equal(ugly.aggregate.fallback.used, true);
  assert.equal(ugly.skills.find((s) => s.prefabKey === 'bomb[reborning]').perTargetCoef, 1.5);
  assert.equal(ugly.aggregate.burstCoef, 1.5);
  const partial = byKey.get('enemy_1429_lrwzrd');
  assert.equal(partial.aggregate.coverage, 'partial');
  assert.equal(partial.aggregate.unknownSkillFlag, 0);
  assert.equal(partial.aggregate.partialSkillFlag, 1);
  assert.ok(partial.skills[0].assumptions.some((a) => /魂灵层数/.test(a)));
});

test('deliverable report file is fresh and deterministic', () => {
  const a = generate({ write: false }).json;
  const b = generate({ write: false }).json;
  assert.equal(a, b, 'two builds must be byte-identical');
  assert.ok(fs.existsSync(REPORT_PATH), 'report file must exist');
  const onDisk = fs.readFileSync(REPORT_PATH, 'utf8');
  assert.equal(onDisk, a, 'report file is stale: rerun node tools/ai/rl/layout_min/enemy_quantify.mjs');
  assert.ok(!a.includes('generatedAt'), 'no timestamps in the deterministic report');
  assert.equal(report.schemaVersion, 'enemy-quantification-v1');
  assert.ok(report.policy && /per-target/.test(report.policy.perTargetOnly));
});

test('engine timing helpers: attack interval frames and skillRate method', () => {
  assert.equal(attackIntervalSec({ bat: 1, aspd: 100 }), 1);
  assert.equal(attackIntervalSec({ bat: 1.3, aspd: 120 }), 33 / 30);
  assert.equal(attackIntervalSec({ bat: 0, aspd: 100 }), null);
  const cross = skillOf('enemy_1403_gunsho_2', 'CrossAttack');
  assert.equal(cross.skillRate, 1 / 5);
  assert.equal(cross.skillRateMethod, 'cooldown');
  const dfat = skillOf('enemy_1362_dfat', 'StunAttack');
  assert.equal(dfat.skillRateMethod, 'sp-attacks');
  assert.ok(dfat.skillRate > 0);
});
