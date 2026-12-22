// Static, hand-audited enemy skill registry for the layout RL enemy quantifier.
//
// Every entry maps one data `prefabKey` to the enemy kit that actually implements it in the deterministic battle sim.
// The registry is data + small pure resolvers only: no file I/O, no clocks, no randomness, no imports. All numbers come
// from the enemy record's skill/talent blackboards (bb) or from named engine constants quoted in `engine[].lines`.
//
// Conventions used by enemy_quantify.mjs:
//   perHitCoef      coefficient of ONE damage instance on ONE target, in units of the caster's ATK (null if not ATK-scaled)
//   hits            number of damage instances one cast can put on ONE target (upper bound; engine caps/durations included)
//   perTargetBurst  perHitCoef * hits: the most ONE target can take from one cast. Never a sum over a team.
//   aoe             separate spatial descriptor. Team damage = aoe.perTargetBurstCoef * covered allies, which depends on
//                   placement and is intentionally NOT collapsed into perTargetBurst.
//   status          'exact'   every coefficient/flag in the engine is reproduced from bb or a named engine constant
//                   'partial' some values are engine [ASSUMED] constants, missing blackboard keys, or talent-driven
//                   'unknown' no engine kit reads this skill for this enemy (never silently treated as "no skill")
//
// Enemy-specific overrides live in the resolver: the same prefabKey can mean different things for different enemies
// (e.g. CrossAttack is 3 physical bolts for 速射劲弩手, one arts bolt + stun for 重弩突袭者, an arts cross for 自在).

const num = (v, d) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v)) return +v;
  return d;
};
const bb = (skill, key, d = null) => num(skill && skill.bb ? skill.bb[key] : undefined, d);
const hasBb = (skill, key) => !!(skill && skill.bb && Object.prototype.hasOwnProperty.call(skill.bb, key));
const talentBb = (ctx, key, d = null) => num(ctx.enemy && ctx.enemy.talents && ctx.enemy.talents.bb ? ctx.enemy.talents.bb[key] : undefined, d);
const talentStr = (ctx, key, d = '') => {
  const v = ctx.enemy && ctx.enemy.talents && ctx.enemy.talents.bbStr ? ctx.enemy.talents.bbStr[key] : undefined;
  return typeof v === 'string' && v ? v : d;
};
const str = (skill, key, d = '') => {
  const v = skill && skill.bbStr ? skill.bbStr[key] : undefined;
  return typeof v === 'string' && v ? v : d;
};

function R(o) {
  return {
    status: 'exact',
    category: 'damage',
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
    overTime: false,
    special: {},
    assumptions: [],
    notes: '',
    bbKeysUsed: [],
    talentKeysUsed: [],
    timingKind: null,
    ...o,
  };
}
const UNKNOWN = (reason, o = {}) => R({
  status: 'unknown',
  category: 'unknown',
  unknownReason: reason,
  ...o,
});

const REG = 'server/sim/content/enemies/regulation.js';
const LEAD = 'server/sim/content/enemies/leaders.js';
const SPEC = 'server/sim/content/enemies/special.js';
const INVI = 'server/sim/content/enemies/invisible.js';
const ELEM = 'server/sim/content/enemies/element.js';
const TIMES = 'server/sim/content/enemies/times.js';
const DOT = 'server/sim/content/enemies/dot.js';
const FLY = 'server/sim/content/enemies/fly.js';
const ARCH = 'server/sim/content/enemies/archetypes.js';
const HELP = 'server/sim/content/enemies/helpers.js';
const BOSS = 'server/sim/content/bosses.js';
const RBOSS = 'server/sim/content/regulation-bosses.js';

const CROSS_ATTACK = {
  status: 'exact',
  category: 'damage',
  perHitCoef: 1,
  hits: 3,
  perTargetBurstCoef: 3,
  maxTargets: 1,
  damageTypes: ['phys'],
  targetMode: ['line', 'firstOnLine', 'alignedOnly', 'unblockedOnly', 'attackTurn'],
  unblockedOnly: true,
  alignedOnly: true,
  silenceable: true,
  blockedBehavior: 'cannotCastWhileBlocked',
  special: {
    shotGap: 0.1,
    projectileSpeed: 5,
    attackClip: 1.567,
    shots: 3,
    targetCountPerBolt: 1,
    allBoltsMayHitSameTarget: true,
  },
  notes: '未被阻挡且同行/同列有可选目标时发射3支弩箭；每支命中该方向首个可选目标，1×ATK 物理，无AOE；3支可命中同一目标。',
  engine: [{ file: REG, lines: [1024, 1069], fn: 'kitGunsho', note: 'GUNSHO_SHOTS=3, GUNSHO_GAP=0.1, GUNSHO_CLIP=1.567, GUNSHO_BOLT_SPEED=5; cond !blockedBy && target; turn atk' }],
};

const CROSS_BOMB = {
  status: 'exact',
  category: 'damage',
  perHitCoef: 0.4,
  hits: 2,
  perTargetBurstCoef: 0.8,
  maxTargets: null,
  damageTypes: ['phys'],
  targetMode: ['line', 'firstOnLine', 'alignedOnly', 'unblockedOnly', 'aoeOnHit'],
  aoe: {
    shape: 'circle',
    radius: 1.1,
    perHitCoef: 0.4,
    perTargetBurstCoef: 0.8,
    maxTargets: null,
    maxTargetsSemantics: 'all allies inside each 1.1 explosion radius',
    teamTotalCoef: null,
    note: '每枚爆破弹命中直线上首个可选目标后，在命中位置对半径1.1内所有我方造成0.4×ATK物理；两枚可覆盖同一目标，单目标上限0.8×ATK，团队总伤害取决于覆盖人数。',
  },
  unblockedOnly: true,
  alignedOnly: true,
  silenceable: true,
  blockedBehavior: 'cannotCastWhileBlocked; damageResistanceOnlyWhileUnblocked',
  unblockedDamageReduction: 0.4,
  special: {
    gapSec: 0.1,
    projectileSpeed: 5,
    timesMin: 1,
    timesMax: 4,
    damageResistanceAppliesTo: ['phys', 'arts'],
    damageResistanceOnlyWhileUnblocked: true,
    teamTotalCoef: null,
  },
  notes: '未被阻挡才触发；同行/同列最近可选目标决定方向；times=2枚爆破弹间隔0.1s，每枚对命中点半径1.1内所有我方造成0.4×ATK物理。未被阻挡时物理/法术受伤×0.6（DmgResist 0.4）。',
  engine: [{ file: REG, lines: [248, 311], fn: 'kitBdguad', note: 'BDGUAD_GAP=0.1, BDGUAD_SPEED=5; bb projectile_range/times/atk_scale; hitIn: while !blockedBy, phys/arts mul *= 1 - DmgResist.damage_resistance' }],
};

export const SKILL_REGISTRY = {
  CrossAttack: {
    status: 'exact',
    engine: [{ file: REG, lines: [1024, 1069], fn: 'kitGunsho' }, { file: INVI, lines: [17, 53], fn: 'kitCrossbow' }, { file: LEAD, lines: [474, 520], fn: 'kitXi' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey === 'enemy_1404_msnip') {
        const hasScale = hasBb(skill, 'atk_scale');
        const scale = bb(skill, 'atk_scale', 1);
        const stun = bb(skill, 'stun', 0);
        return R({
          status: hasScale ? 'exact' : 'partial',
          perHitCoef: scale,
          hits: 1,
          perTargetBurstCoef: scale,
          maxTargets: 1,
          damageTypes: ['arts'],
          targetMode: ['line', 'firstOnLine', 'alignedOnly', 'unblockedOnly', 'attackTurn'],
          unblockedOnly: true,
          alignedOnly: true,
          silenceable: true,
          blockedBehavior: 'cannotCastWhileBlocked',
          control: stun > 0 ? { stun: { duration: stun, onHit: true } } : null,
          special: { chargeSec: 1.4, skillClipSec: 2.5, projectileSpeed: 5, revealsStealthForSkill: true },
          assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
          bbKeysUsed: ['atk_scale', 'stun', 'duration'],
          notes: '重弩突袭者特化：直线选首个目标，1支弩箭，×atk_scale 法术伤害并眩晕 stun 秒；蓄力1.4s，技能2.5s。',
          engine: [{ file: INVI, lines: [17, 53], fn: 'kitCrossbow' }],
        });
      }
      if (ctx.enemyKey === 'enemy_1517_xi') {
        const hasScale = hasBb(skill, 'atk_scale');
        const scale = bb(skill, 'atk_scale', 1);
        return R({
          status: hasScale ? 'exact' : 'partial',
          perHitCoef: scale,
          hits: 1,
          perTargetBurstCoef: scale,
          maxTargets: 2,
          damageTypes: ['arts'],
          targetMode: ['nearest', 'farthestForm2', 'crossPlus', 'attackTurn'],
          aoe: { shape: 'plus', radius: 2, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '以目标格为中心的十字（目标行/列 ±2 格）；形态2再对最远目标施放一次。' },
          silenceable: false,
          special: { maxCastTargets: 2, form2AddsFarthestTarget: true, doubleHitForm2: true },
          assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
          bbKeysUsed: ['atk_scale'],
          notes: '“自在”【纬地经天】：对最近目标十字范围 arts×atk_scale；第二形态再对最远目标施放一次；占用攻击回合。',
          engine: [{ file: LEAD, lines: [474, 520], fn: 'kitXi', note: 'XI_CROSS_REACH=2 at line 67' }],
        });
      }
      return R({ ...CROSS_ATTACK });
    },
  },

  CrossBomb: {
    status: 'exact',
    engine: [{ file: REG, lines: [248, 311], fn: 'kitBdguad' }],
    resolve(skill, ctx) {
      const hasScale = hasBb(skill, 'atk_scale');
      const hasTimes = hasBb(skill, 'times');
      const hasRadius = hasBb(skill, 'projectile_range');
      const scale = bb(skill, 'atk_scale', 0.5);
      const times = Math.max(1, Math.min(4, bb(skill, 'times', 2)));
      const radius = bb(skill, 'projectile_range', 1.1);
      const hasDr = !!(ctx.enemy.talents && ctx.enemy.talents.bb && Object.prototype.hasOwnProperty.call(ctx.enemy.talents.bb, 'DmgResist.damage_resistance'));
      const dr = talentBb(ctx, 'DmgResist.damage_resistance', 0.4);
      const assumptions = [];
      if (!hasScale) assumptions.push('atk_scale missing; engine fallback 0.5 (act3 data carries it)');
      if (!hasTimes) assumptions.push('times missing; engine fallback 2');
      if (!hasRadius) assumptions.push('projectile_range missing; engine fallback 1.1');
      if (!hasDr) assumptions.push('DmgResist.damage_resistance missing; engine fallback 0.4');
      return R({
        status: assumptions.length ? 'partial' : 'exact',
        perHitCoef: scale,
        hits: times,
        perTargetBurstCoef: scale * times,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['line', 'firstOnLine', 'alignedOnly', 'unblockedOnly', 'aoeOnHit'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale * times, maxTargets: null, teamTotalCoef: null, maxTargetsSemantics: 'all allies inside each explosion radius', note: '每枚在命中位置爆炸，半径内全体受到 atk_scale×ATK 物理；团队总伤害不可由倍率直接相加。' },
        unblockedOnly: true,
        alignedOnly: true,
        silenceable: true,
        blockedBehavior: 'cannotCastWhileBlocked; damageResistanceOnlyWhileUnblocked',
        unblockedDamageReduction: dr,
        special: { gapSec: 0.1, projectileSpeed: 5, timesMin: 1, timesMax: 4, damageResistanceAppliesTo: ['phys', 'arts'], damageResistanceOnlyWhileUnblocked: true, teamTotalCoef: null },
        assumptions,
        bbKeysUsed: ['atk_scale', 'times', 'projectile_range'],
        talentKeysUsed: ['DmgResist.damage_resistance'],
        notes: '未被阻挡才触发；2枚爆破弹、每枚1.1半径AOE×0.4ATK物理；单目标上限0.8ATK，不是团队总系数。未被阻挡时物理/法术受伤×0.6。',
        engine: [{ file: REG, lines: [248, 311], fn: 'kitBdguad' }],
      });
    },
  },

  stuncombat: {
    status: 'exact',
    engine: [{ file: ARCH, lines: [655, 668], fn: 'kitStun3', note: 'nthAttackStatus(nthOf(sk), stun, bb.stun, sil=true)' }],
    resolve(skill) {
      const stun = bb(skill, 'stun', 0);
      return R({
        category: 'control',
        perHitCoef: 0,
        hits: 0,
        perTargetBurstCoef: 0,
        maxTargets: 1,
        damageTypes: [],
        targetMode: ['nthAttack', 'normalAttackTargets'],
        silenceable: true,
        control: { stun: { duration: stun, everyNAttacks: num(skill.spCost, 0) + 1 } },
        special: { addsNoDirectDamage: true, attacksPerCast: num(skill.spCost, 0) + 1 },
        bbKeysUsed: ['stun'],
        notes: '每 spCost+1 次普通攻击使本次攻击目标眩晕 stun 秒；技能本身不增加伤害，沉默会阻止触发。',
      });
    },
  },

  StunAttack: {
    status: 'exact',
    engine: [{ file: REG, lines: [600, 645], fn: 'kitDfat' }, { file: LEAD, lines: [244, 256], fn: 'kitLeaderMisc enemy_2003_rockman' }, { file: LEAD, lines: [356, 365], fn: 'kitLeaderMisc enemy_2052_smgia' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      const stun = bb(skill, 'stun', 0);
      if (key === 'enemy_2003_rockman') {
        const hasScale = hasBb(skill, 'atk_scale');
        const scale = bb(skill, 'atk_scale', 1);
        return R({
          status: hasScale ? 'exact' : 'partial',
          perHitCoef: scale,
          hits: 1,
          perTargetBurstCoef: scale,
          maxTargets: 1,
          damageTypes: ['phys'],
          targetMode: ['highestPriorityTarget', 'ranged', 'singleTarget', 'attackTurn'],
          silenceable: false,
          control: { stun: { duration: stun, onHit: true } },
          special: { rangeTiles: num(ctx.enemy.stats.rawRangeRadius, 0) > 0 ? num(ctx.enemy.stats.rawRangeRadius) : 2.5 },
          assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
          bbKeysUsed: ['atk_scale', 'stun'],
          notes: '迷路的巨像：对2.5范围内优先级最高目标造成 atk_scale×ATK 物理并眩晕 stun 秒。',
          engine: [{ file: LEAD, lines: [244, 256], fn: 'kitLeaderMisc enemy_2003_rockman' }],
        });
      }
      if (key === 'enemy_2052_smgia') {
        return R({
          category: 'control',
          perHitCoef: 0,
          hits: 0,
          perTargetBurstCoef: 0,
          maxTargets: 1,
          damageTypes: [],
          targetMode: ['nthAttack', 'normalAttackTargets'],
          silenceable: false,
          control: { stun: { duration: stun, everyNAttacks: num(skill.spCost, 0) + 1 } },
          special: { addsNoDirectDamage: true, attacksPerCast: num(skill.spCost, 0) + 1 },
          bbKeysUsed: ['stun'],
          notes: '纠缠藤蔓：每 spCost+1 次攻击眩晕目标 stun 秒，本身不增伤；engine 传入 sil=false，沉默不阻止。',
          engine: [{ file: LEAD, lines: [356, 365], fn: 'kitLeaderMisc enemy_2052_smgia' }],
        });
      }
      if (key === 'enemy_1362_dfat' || key === 'enemy_1362_dfat_2') {
        return R({
          perHitCoef: 1,
          hits: 1,
          perTargetBurstCoef: 1,
          maxTargets: null,
          damageTypes: ['phys'],
          targetMode: ['selfRadius', 'everyNAttacks', 'attackTurnReplacement'],
          aoe: { shape: 'circle', radius: 1, perHitCoef: 1, perTargetBurstCoef: 1, maxTargets: null, teamTotalCoef: null, note: '以自身为中心半径1的所有我方。' },
          silenceable: true,
          blockedBehavior: 'needsAllyWithinRadius1; silenced cannotCast but still charges',
          control: { stun: { duration: stun, onHit: true } },
          special: { radius: 1, attacksToCharge: num(skill.spCost, 0) + 1, castReplacesAttack: true, chargingNotBlockedBySilence: true },
          notes: '萨卡兹子裔责罚者/惩戒者：每 spCost+1 次攻击蓄满后，下一次攻击在自身半径1内有人时改为范围物理100%ATK+眩晕 stun 秒。',
          engine: [{ file: REG, lines: [600, 645], fn: 'kitDfat', note: 'PUNISH_RADIUS=1 at line 601' }],
        });
      }
      return UNKNOWN(`StunAttack: no enemy-specific resolver for ${key}`);
    },
  },

  PowerAttack: {
    status: 'exact',
    engine: [{ file: ARCH, lines: [152, 159], fn: 'nthAttackPower' }, { file: SPEC, lines: [338, 338], fn: 'faceCrshd enemy_1183_mlasrt' }, { file: SPEC, lines: [503, 506], fn: 'faceCrshd enemy_10118_ymgprc' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      const n = num(skill.spCost, 0) + 1;
      if (key === 'enemy_1183_mlasrt') {
        const hasScale = hasBb(skill, 'atk_scale');
        const scale = bb(skill, 'atk_scale', 1);
        return R({
          status: hasScale ? 'exact' : 'partial',
          perHitCoef: scale,
          hits: 1,
          perTargetBurstCoef: scale,
          maxTargets: 1,
          damageTypes: ['phys'],
          targetMode: ['nthAttack', 'normalAttackTarget'],
          silenceable: false,
          special: { attacksPerCast: n, multipliesNormalAttack: true },
          assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
          bbKeysUsed: ['atk_scale'],
          notes: '无胄盟清扫小队：每 spCost+1 次普通攻击倍率×atk_scale（nthAttackPower 不检查沉默）。',
          engine: [{ file: SPEC, lines: [338, 338], fn: 'faceCrshd enemy_1183_mlasrt' }],
        });
      }
      if (key === 'enemy_10118_ymgprc') {
        const hasScale = hasBb(skill, 'atk_scale');
        const scale = bb(skill, 'atk_scale', 1);
        return R({
          status: hasScale ? 'exact' : 'partial',
          perHitCoef: scale,
          hits: 2,
          perTargetBurstCoef: scale * 2,
          maxTargets: 1,
          damageTypes: ['phys'],
          targetMode: ['nthAttack', 'doubleHit', 'normalAttackTarget'],
          silenceable: false,
          special: { attacksPerCast: n, doubleHitEveryAttack: true, normalAttackDoubleHitCoef: 2, powerAttackHits: 2 },
          assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
          bbKeysUsed: ['atk_scale'],
          notes: '澪：普攻恒为二连击；每 spCost+1 次攻击的倍率段为两段各×atk_scale，单目标上限 2×atk_scale。',
          engine: [{ file: SPEC, lines: [503, 506], fn: 'faceCrshd enemy_10118_ymgprc' }],
        });
      }
      return UNKNOWN(`PowerAttack: no engine kit reads it for ${key} (仅其它敌人的 nthAttackPower 实现不适用于该敌人)`);
    },
  },

  PowerHit: {
    status: 'exact',
    engine: [{ file: REG, lines: [76, 89], fn: 'kitChghmr' }],
    resolve(skill, ctx) {
      const atk = bb(skill, 'atk', 0.8);
      const hasSheltr = !!(ctx.enemy.talents && ctx.enemy.talents.bb && Object.prototype.hasOwnProperty.call(ctx.enemy.talents.bb, 'DmgUp.sheltr_atk_scale'));
      const sheltr = talentBb(ctx, 'DmgUp.sheltr_atk_scale', 2.5);
      return R({
        status: hasSheltr ? 'exact' : 'partial',
        perHitCoef: sheltr * (1 + atk),
        hits: 1,
        perTargetBurstCoef: sheltr * (1 + atk),
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['blockedBy', 'firstAttackAfterBlock'],
        silenceable: true,
        special: { sheltrAtkScale: sheltr, bbAtk: atk, requiresBlock: true },
        assumptions: hasSheltr ? [] : ['DmgUp.sheltr_atk_scale missing; engine fallback 2.5'],
        bbKeysUsed: ['atk'],
        talentKeysUsed: ['DmgUp.sheltr_atk_scale'],
        notes: '战线推进者：每次被阻挡后的第一次攻击 ×sheltr(2.5)×(1+atk)=4.5×ATK 物理；PowerHit 不是冷却技能。',
        engine: [{ file: REG, lines: [76, 89], fn: 'kitChghmr', note: 'DmgUp.sheltr_atk_scale fallback 2.5' }],
      });
    },
  },

  AOEAttack: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [184, 203], fn: 'kitFirstAoe' }],
    resolve(skill, ctx) {
      // kitFirstAoe reads T(ab, 'AOEAttack.atk_scale') from the ENEMY TALENT blackboard (not the skill bb).
      const hasTalent = !!(ctx.enemy.talents && ctx.enemy.talents.bb && Object.prototype.hasOwnProperty.call(ctx.enemy.talents.bb, 'AOEAttack.atk_scale'));
      const hasScale = hasTalent || hasBb(skill, 'atk_scale');
      const scale = hasTalent ? talentBb(ctx, 'AOEAttack.atk_scale', 0) : bb(skill, 'atk_scale', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: Math.max(1, scale),
        hits: 1,
        perTargetBurstCoef: Math.max(1, scale),
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['firstAttackOnce', 'splashAroundTarget', 'ignoreSelect'],
        aoe: { shape: 'circle', radius: 1, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '主目标吃普通攻击100%ATK；目标半径1内其余我方吃atk_scale×ATK物理（ignoreSelect）。' },
        silenceable: false,
        special: { oncePerBattle: true, primaryCoef: 1, splashCoef: scale, ignoreSelectSplash: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: hasTalent ? [] : ['atk_scale'],
        talentKeysUsed: hasTalent ? ['AOEAttack.atk_scale'] : [],
        notes: '萨卡兹悖谬暴虐兵长：首次攻击附带目标半径1溅射×atk_scale（1.5）物理；主目标为普通攻击1.0×ATK。',
      });
    },
  },

  aoe: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1152, 1198], fn: 'lucienCore / kitLucien' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_2016_csphtm' && ctx.enemyKey !== 'enemy_2017_csphts') return UNKNOWN(`aoe: no kit reads it for ${ctx.enemyKey}`);
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const ep = bb(skill, 'ep_damage_ratio', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['selfRadius', 'attackTurn', 'aoe'],
        aoe: { shape: 'circle', radius: 2, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '以自身为中心半径2内所有我方；物理×atk_scale，另附神经损伤×ep_damage_ratio。' },
        silenceable: false,
        special: { radius: 2, element: 'neural', elementRatio: ep, elementDamageIsGaugeNotHp: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale', 'ep_damage_ratio'],
        notes: '卢西恩/不祥幻影：以自身半径2范围物理×atk_scale + 神经损伤×ep_damage_ratio；占用攻击回合。',
      });
    },
  },

  attackTwoTarget: {
    status: 'exact',
    engine: [{ file: REG, lines: [1502, 1539], fn: 'kitLtnhor' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_1373_ltnhor' && ctx.enemyKey !== 'enemy_1373_ltnhor_2') return UNKNOWN(`attackTwoTarget: no kit reads it for ${ctx.enemyKey}`);
      return R({
        perHitCoef: 1,
        hits: 1,
        perTargetBurstCoef: 1,
        maxTargets: 2,
        damageTypes: [ctx.enemy.stats.dmgType || 'phys'],
        targetMode: ['nthAttack', 'multiTarget', 'normalAttack'],
        silenceable: true,
        blockedBehavior: 'silenced: back to one normal-attack target and counter not consumed',
        special: { attacksPerCast: num(skill.spCost, 0) + 1, maxTargetsWhenReady: 2, maxTargetsWhenSilenced: 1 },
        notes: '残党乐团圆号手：每 spCost+1（3）次攻击改为同时攻击2个目标；沉默时只有1个目标且不消耗计数。每目标仍是普通攻击1×ATK。',
      });
    },
  },

  AtkDesWeaken: {
    status: 'exact',
    engine: [{ file: REG, lines: [705, 726], fn: 'kitLfkght' }],
    resolve(skill) {
      const atk = bb(skill, 'atk', -0.5);
      const duration = bb(skill, 'duration', 25);
      return R({
        category: 'debuff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: 1,
        damageTypes: [],
        targetMode: ['highestAtkAlly'],
        silenceable: true,
        control: { attackPct: { value: atk, duration } },
        special: { targetsHighestAtkAlly: true, atkPct: atk, duration },
        bbKeysUsed: ['atk', 'duration'],
        notes: '“左手”泰特斯：对场上攻击力最高的1名我方施加 atkPct=atk(-50%)、持续 duration 秒；可被沉默。',
      });
    },
  },

  SummonToken: {
    status: 'exact',
    engine: [{ file: REG, lines: [747, 765], fn: 'kitHarchn' }],
    resolve(skill) {
      const cnt = bb(skill, 'cnt', 1);
      const key = str(skill, 'enemy_key', 'deathrattle.enemy_key');
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['selfLocation', 'summon'],
        silenceable: true,
        special: { summonCount: cnt, summonKeyFrom: key || 'deathrattle.enemy_key', summonAtSelf: true, summonRoute: 'remainingRoute' },
        bbKeysUsed: ['cnt'],
        notes: '变异巨岩蛛：冷却技能在自身位置按剩余路径召唤 cnt 只 bs.enemy_key；可被沉默。',
      });
    },
  },

  InvisibleShield: {
    status: 'exact',
    engine: [{ file: TIMES, lines: [50, 61], fn: 'kitInvisShield' }],
    resolve(skill, ctx) {
      const fromTalent = ctx.enemy.talents && ctx.enemy.talents.bb && Object.prototype.hasOwnProperty.call(ctx.enemy.talents.bb, 'InvisibleShield.duration');
      const duration = fromTalent ? talentBb(ctx, 'InvisibleShield.duration', bb(skill, 'duration', 0)) : bb(skill, 'duration', 0);
      const radius = num(ctx.enemy.stats.rawRangeRadius, 2) || 2;
      return R({
        category: 'buff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['selfRadius', 'alliesEnemiesOnly'],
        silenceable: false,
        special: { grantsStealthToEnemies: true, radius, durationSec: duration, durationSource: fromTalent ? 'talents.bb InvisibleShield.duration (overrides skill.bb)' : 'skill.bb duration', stealthRestoreSec: 0 },
        bbKeysUsed: fromTalent ? [] : ['duration'],
        talentKeysUsed: fromTalent ? ['InvisibleShield.duration'] : [],
        notes: '清明/堂皇：给半径内其他敌人施加隐匿 duration 秒；持续时间取天赋 InvisibleShield.duration（覆盖技能 bb，如清明技能5但天赋3）。',
      });
    },
  },

  InvisibleCombat: {
    status: 'exact',
    engine: [{ file: INVI, lines: [55, 72], fn: 'kitShadowKiller' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['blockedBy', 'stealthMark', 'normalAttack'],
        silenceable: false,
        special: { multipliesNormalAttack: true, requiresStealthMark: true, markFromStealth: true, consumesMark: true, attacksPerMark: 1 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale'],
        notes: '山海众头目/秘使【破隐一击】：隐匿生效后获得强击标记，下一次普攻×atk_scale（200%）物理并消耗标记；不可沉默。',
      });
    },
  },

  PollutedRangedAtk: {
    status: 'exact',
    engine: [{ file: DOT, lines: [56, 90], fn: 'kitTank', note: 'TANK_ZONE_RADIUS=1.7 at dot.js:12' }, { file: ARCH, lines: [583, 599], fn: 'pollution' }],
    resolve(skill, ctx) {
      const low = bb(skill, 'polluted_damage_low', 0);
      const high = bb(skill, 'polluted_damage_high', 0);
      const life = bb(skill, 'projectile_life_time', 0);
      const sp = ctx.enemy.sp || {};
      const maxSp = Math.max(1, num(sp.maxSp, 0) || num(skill.spCost, 0) || 2);
      return R({
        perHitCoef: 1,
        hits: 1,
        perTargetBurstCoef: 1,
        maxTargets: 1,
        damageTypes: ['phys', 'true'],
        targetMode: ['normalAttackTarget', 'skillOnFullSp', 'zoneDot'],
        silenceable: false,
        control: null,
        aoe: { shape: 'circle', radius: 1.7, perHitCoef: null, perTargetBurstCoef: null, maxTargets: null, teamTotalCoef: null, note: '目标位置生成持续 projectile_life_time 秒的污染秽蚀区，每秒对区内全部我方造成真实伤害：低地 low、飞行/高地 high（不是ATK倍率）。' },
        special: {
          primaryDamageCoef: 1,
          zoneRadius: 1.7,
          zoneDurationSec: life,
          zoneTickIntervalSec: 1,
          zoneTrueDamagePerTick: { ground: low, air: high },
          zoneTickIsAtkScaled: false,
          sp: { type: sp.type || null, maxSp, initSp: num(sp.initSp, 0), increment: sp.increment ?? 1 },
          firstAttackIsSkillWithFullInitSp: num(sp.initSp, 0) >= maxSp,
          targetFilter: 'groundOnlyNonFlying',
          blockedMeleeCoef: 2,
        },
        bbKeysUsed: ['polluted_damage_low', 'polluted_damage_high', 'projectile_life_time', 'range_radius', 'projectile_delay_time'],
        notes: '萨卡兹枯朽战车：满SP的普通攻击为秽蚀轰击，目标吃100%ATK物理并在其位置生成半径1.7、持续10s的污染区（低地50/s、高地/飞行25/s真实伤害，每秒1跳）；被阻挡近战×2。',
      });
    },
  },

  Laser: {
    status: 'partial',
    engine: [{ file: REG, lines: [313, 418], fn: 'kitLrwzrd', note: 'SOUL_CAP=3 at line 314, LASER_STEP=1 at line 316' }],
    resolve(skill) {
      const scale = bb(skill, 'atk_scale', 0.4);
      const ladder = bb(skill, 'atk_ladder', 0.25);
      const step = bb(skill, 'atk_step', 0.4);
      const cap = ladder * 3; // SOUL_CAP
      const ticks = Math.max(1, Math.ceil(cap / step - 1e-9));
      const lastRamp = cap;
      const maxPerTick = scale * (1 + lastRamp);
      return R({
        status: 'partial',
        perHitCoef: maxPerTick,
        hits: ticks,
        perTargetBurstCoef: maxPerTick * ticks,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['line', 'lockedTargetLine', 'channelRamp', 'requiresSoulStacks'],
        aoe: { shape: 'line', radius: null, perHitCoef: maxPerTick, perTargetBurstCoef: maxPerTick * ticks, maxTargets: null, teamTotalCoef: null, note: '锁定目标确定的整行/整列上所有我方；每1s一跳，倍率随魂灵层数 ramp。' },
        silenceable: false,
        overTime: true,
        special: { soulCap: 3, tickIntervalSec: 1, atkLadder: ladder, atkStep: step, maxRamp: cap, maxStacksUsed: 3, stacksAreBattleState: true, channelEndsAtRampCap: true, maxTicksWith3Stacks: ticks, perTickCoefAtCap: maxPerTick },
        assumptions: ['魂灵层数由战斗内拾取决定；这里按 SOUL_CAP=3 的上限计算最大倍率，不是每次必定达到', 'pickup radius [ASSUMED] = attack rangeRadius'],
        bbKeysUsed: ['atk_ladder', 'atk_scale', 'atk_step'],
        notes: '聚焦/棱镜魂灵残迹：消耗魂灵层数，沿锁定目标整行/列每秒arts×atk_scale×(1+ramp)；ramp上限atk_ladder×3，按atk_step递增。',
      });
    },
  },

  summonFireball: {
    status: 'exact',
    engine: [{ file: REG, lines: [420, 453], fn: 'kitLrmzrd' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      const maxN = bb(skill, 'max_projectile_count', 3);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: maxN,
        perTargetBurstCoef: scale * maxN,
        maxTargets: 1,
        damageTypes: ['arts'],
        targetMode: ['orbitingFragments', 'contact', 'singleTargetPerFragment'],
        aoe: { shape: 'circle', radius: 0.4, perHitCoef: scale, perTargetBurstCoef: scale * maxN, maxTargets: 1, teamTotalCoef: null, note: '每枚环绕碎片接触0.4范围内首个我方后消失并造成arts×atk_scale；上限max_projectile_count枚。' },
        silenceable: false,
        overTime: true,
        special: { maxFragments: maxN, fragmentHitCoef: scale, fragmentHitRadius: 0.4, fragmentsPersistUntilContact: true, castFillsOneFragment: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale', 'max_projectile_count'],
        notes: '注能/粹影魂灵法骸：每次技能追加1枚环绕碎片（最多3），碎片碰到0.4内一名我方后造成arts×atk_scale并消失；单目标上限为3×scale。',
      });
    },
  },

  triggerAnim: {
    status: 'exact',
    category: 'presentation',
    engine: [{ file: SPEC, lines: [49, 78], fn: 'kitChimera', note: 'castSlot(ab.sk.triggerAnim) is display only; the pollution aura is talent-driven' }],
    resolve() {
      return R({
        category: 'presentation',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['displayOnly'],
        silenceable: false,
        special: { displayOnly: true, drivesCombat: false, note: '孽罪/渎罪奇美拉的污染光环来自天赋 OrigAura，非此技能槽。' },
        notes: 'triggerAnim 仅作客户端技能槽展示（castSlot display only），不直接产生战斗数值。',
      });
    },
  },

  blink: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [132, 135], fn: 'kitLeaderMisc enemy_1502_crowns' }, { file: BOSS, lines: [1186, 1198], fn: 'kitLucien' }, { file: RBOSS, lines: [701, 780], fn: 'kitTail / tailBlink' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      if (key === 'enemy_1502_crowns') {
        const dist = bb(skill, 'dist', 1.5);
        return R({
          status: hasBb(skill, 'dist') ? 'exact' : 'partial',
          category: 'mobility',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: [],
          targetMode: ['blockedBy', 'blinkThroughBlocker'],
          silenceable: true,
          special: { blinkDistanceTiles: dist, requiresBlocked: true, passesThroughBlocker: true },
          assumptions: hasBb(skill, 'dist') ? [] : ['dist missing; engine fallback 1.5'],
          bbKeysUsed: ['dist'],
          notes: '弑君者：被阻挡时向前闪现 dist 格越过阻挡者；可被沉默。',
        });
      }
      if (key === 'enemy_2016_csphtm') {
        const dist = bb(skill, 'dist', 1.5);
        return R({
          status: hasBb(skill, 'dist') ? 'exact' : 'partial',
          category: 'mobility',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: [],
          targetMode: ['blockedBy', 'blinkThroughBlocker', 'summon'],
          silenceable: false,
          special: { blinkDistanceTiles: dist, requiresBlocked: true, leavesPhantom: 'enemy_2017_csphts', summonAtBlinkOrigin: true },
          assumptions: hasBb(skill, 'dist') ? [] : ['dist missing; engine fallback 1.5'],
          bbKeysUsed: ['dist'],
          notes: '卢西恩：被阻挡时闪现越过阻挡者并在起点留下一个不祥幻影。',
        });
      }
      if (key === 'enemy_2123_dyjsww') {
        const allyDur = bb(skill, 'enemy_dyjsww_blink_buff[ally].duration', 30);
        const enemyDur = bb(skill, 'enemy_dyjsww_blink_buff[enemy].duration', 30);
        const allyAspd = bb(skill, 'enemy_dyjsww_blink_buff[ally].attack_speed', -50);
        const enemyMove = bb(skill, 'enemy_dyjsww_blink_buff[enemy].move_speed', 2);
        return R({
          status: 'partial',
          category: 'mobility',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: [],
          targetMode: ['timed', 'blink', 'directionalDebuff', 'directionalEnemyBuff'],
          silenceable: false,
          control: { attackSpeed: { value: allyAspd, duration: allyDur, condition: 'ally facing against blink direction' } },
          special: { blinkDistanceTiles: 2, blinkDistanceIsAssumed: true, allyAspd: allyAspd, allyBuffDurationSec: allyDur, enemyMoveMul: 1 + enemyMove, enemyBuffDurationSec: enemyDur },
          assumptions: ['blink distance 2 is engine [ASSUMED] (BLINK_DIST, no bb key)'],
          bbKeysUsed: ['enemy_dyjsww_blink_buff[ally].duration', 'enemy_dyjsww_blink_buff[enemy].duration', 'enemy_dyjsww_blink_buff[ally].attack_speed', 'enemy_dyjsww_blink_buff[enemy].move_speed'],
          notes: '后兽：定时闪现约2格（[ASSUMED]）；对朝向相反的我方攻速 allyAspd 持续 allyDur，对同向敌人移速×(1+enemyMove) 持续 enemyDur。',
        });
      }
      return UNKNOWN(`blink: no engine kit reads it for ${key}`);
    },
  },

  Blink: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [522, 575], fn: 'kitMace', note: 'skill(ab.sk.Blink, blink..., {cond: !form2 && blockedBy})' }, { file: RBOSS, lines: [701, 780], fn: 'kitTail' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      if (key === 'enemy_1525_blkswb') {
        const hasScale = hasBb(skill, 'atk_scale');
        const scale = bb(skill, 'atk_scale', 1);
        const dist = bb(skill, 'dist', 1.5);
        return R({
          status: hasScale ? 'exact' : 'partial',
          perHitCoef: scale,
          hits: 1,
          perTargetBurstCoef: scale,
          maxTargets: null,
          damageTypes: ['phys'],
          targetMode: ['blockedBy', 'blinkThroughBlocker', 'pathAoe'],
          aoe: { shape: 'lineSegment', radius: 0.5, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '闪现路径两侧0.5内、除原阻挡者外的可选我方；各受到1次atk_scale×ATK物理。' },
          silenceable: false,
          special: { blinkDistanceTiles: dist, requiresBlocked: true, excludesOriginalBlocker: true, form: 1, doubleHitForm2: true },
          assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
          bbKeysUsed: ['atk_scale', 'dist'],
          notes: '锏（第一形态）：被阻挡时闪现越过阻挡者，对路径两侧0.5内我方造成atk_scale×ATK物理；原阻挡者不吃该段。',
        });
      }
      if (key === 'enemy_2123_dyjsww') {
        return R({
          status: 'partial',
          category: 'mobility',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: [],
          targetMode: ['timed', 'blink', 'directionalDebuff', 'directionalEnemyBuff'],
          silenceable: false,
          control: { attackSpeed: { value: bb(skill, 'enemy_dyjsww_blink_buff[ally].attack_speed', -50), duration: bb(skill, 'enemy_dyjsww_blink_buff[ally].duration', 30), condition: 'ally facing against blink direction' } },
          special: { blinkDistanceTiles: 2, blinkDistanceIsAssumed: true, allyAspd: bb(skill, 'enemy_dyjsww_blink_buff[ally].attack_speed', -50), allyBuffDurationSec: bb(skill, 'enemy_dyjsww_blink_buff[ally].duration', 30), enemyMoveMul: 1 + bb(skill, 'enemy_dyjsww_blink_buff[enemy].move_speed', 2), enemyBuffDurationSec: bb(skill, 'enemy_dyjsww_blink_buff[enemy].duration', 30) },
          assumptions: ['blink distance 2 is engine [ASSUMED] (BLINK_DIST, no bb key)'],
          bbKeysUsed: ['enemy_dyjsww_blink_buff[enemy].duration', 'enemy_dyjsww_blink_buff[ally].duration', 'enemy_dyjsww_blink_buff[enemy].move_speed', 'enemy_dyjsww_blink_buff[ally].attack_speed'],
          notes: '后兽：定时闪现约2格([ASSUMED])并施加方向性攻速/移速修正。',
          engine: [{ file: RBOSS, lines: [701, 780], fn: 'kitTail / tailBlink' }],
        });
      }
      return UNKNOWN(`Blink: no engine kit reads it for ${key}`);
    },
  },

  Blink2: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [522, 575], fn: 'kitMace' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_1525_blkswb') return UNKNOWN(`Blink2: no engine kit reads it for ${ctx.enemyKey}`);
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      const dist = bb(skill, 'dist', 1.5);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['blockedBy', 'blinkThroughBlocker', 'pathAoe'],
        aoe: { shape: 'lineSegment', radius: 0.5, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '闪现路径两侧0.5内、除原阻挡者外的可选我方。' },
        silenceable: false,
        special: { blinkDistanceTiles: dist, requiresBlocked: true, excludesOriginalBlocker: true, form: 2 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale', 'dist'],
        notes: '锏（第二形态）：被阻挡时闪现并伤害路径两侧可选我方；与Blink同倍率。',
      });
    },
  },

  Doom: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1044, 1150], fn: 'kitQuintus' }, { file: BOSS, lines: [1299, 1358], fn: 'kitDeer' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      const loss = Math.abs(num(skill.bb && skill.bb.value, 0));
      if (key === 'enemy_1521_dslily') {
        return R({
          category: 'special',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: [],
          targetMode: ['wholeField', 'lpLoss', 'attackTurn'],
          silenceable: false,
          special: { lpLoss: loss, delaySec: 4, dealsHpDamageToOperators: false, stage: 2, boss: true },
          notes: '昆图斯：延迟4s后扣除 |value|=100 目标生命，不对我方造成伤害。',
        });
      }
      if (key === 'enemy_9033_acdeer') {
        const scale = bb(skill, 'atk_scale', 0);
        return R({
          status: hasBb(skill, 'atk_scale') ? 'exact' : 'partial',
          perHitCoef: scale,
          hits: 1,
          perTargetBurstCoef: scale,
          maxTargets: null,
          damageTypes: ['arts'],
          targetMode: ['wholeField', 'lpLoss', 'attackTurn'],
          aoe: { shape: 'wholeField', radius: null, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: scale, teamTotalCoefMeaning: 'single cast hits every ally for the same coefficient (whole-field), not an area-radius sum', note: '全场所有可被 fieldAllies 选中的我方各吃 arts×atk_scale。' },
          silenceable: false,
          special: { lpLoss: loss, dealsHpDamageToOperators: true, wholeField: true, boss: true },
          assumptions: hasBb(skill, 'atk_scale') ? [] : ['atk_scale missing; engine fallback 0'],
          bbKeysUsed: ['value', 'atk_scale'],
          notes: '萨米的意志【物种爆发】：全场我方 arts×atk_scale(1.5) 并扣除 |value|=30 目标生命。',
        });
      }
      return UNKNOWN(`Doom: no engine kit reads it for ${key}`);
    },
  },

  boomb: {
    status: 'exact',
    engine: [{ file: FLY, lines: [142, 218], fn: 'kitBombd' }],
    resolve(skill) {
      const ms = bb(skill, 'move_speed', 0);
      return R({
        perHitCoef: 1,
        hits: 1,
        perTargetBurstCoef: 1,
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['singleTarget', 'splash8', 'oneTime'],
        aoe: { shape: 'box', radius: 1, perHitCoef: 1, perTargetBurstCoef: 1, maxTargets: null, teamTotalCoef: null, note: '主目标+周围8格（tiles box 1）各受到100%ATK物理；主目标为普通伤害，其余为溅射伤害。' },
        silenceable: false,
        special: { oneTime: true, cannotBeSilenced: true, splashTiles: 1, moveMulAfterDrop: 1 + ms, releaseDelaySec: 8 / 30, postDelaySec: 0.667 },
        bbKeysUsed: ['move_speed'],
        notes: '暴鸰：仅一次投弹，主目标+8格各100%ATK物理；不可沉默；投弹后移速×(1+move_speed)=2。',
      });
    },
  },

  Cannon: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [26, 31], fn: 'CANNON_EVERY=0.5, CANNON_SHOTS=10' }, { file: SPEC, lines: [339, 362], fn: 'faceCrshd enemy_1273_stmgun_2' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 10,
        perTargetBurstCoef: scale * 10,
        maxTargets: 1,
        damageTypes: ['arts'],
        targetMode: ['lockedHighestMaxHp', 'areaBox', 'attackTurn'],
        aoe: { shape: 'box', radius: 1, perHitCoef: scale, perTargetBurstCoef: scale * 10, maxTargets: 1, maxTargetsSemantics: 'each of the 10 shots picks ONE highest-HP% ally inside the 3x3 box', teamTotalCoef: null, note: '锁定范围内最高maxHp单位的3x3格；每0.5s对其中当前HP%最高1人造成arts×atk_scale；10发可重复命中同一人。' },
        silenceable: false,
        special: { shots: 10, shotIntervalSec: 0.5, lockRadiusTiles: 1, eachShotTargets: 1, areaSelection: true, immuneDuringCast: ['stun', 'freeze', 'cold', 'levitate', 'sleep'] },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale'],
        notes: '高准度伦蒂尼姆城防自行炮：锁定最高maxHp单位周围9格，10发每0.5s各对格内当前最高HP%的1名我方 arts×atk_scale(0.55)，单目标上限5.5×ATK，占用攻击回合。',
      });
    },
  },

  DeathEye: {
    status: 'exact',
    engine: [{ file: ELEM, lines: [79, 110], fn: 'kitDeathEye' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const dur = bb(skill, 'hit_duration', 0);
      const ep = bb(skill, 'ep_damage_ratio', 0);
      const ticks = Math.max(0, Math.round(dur));
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: ticks,
        perTargetBurstCoef: scale * ticks,
        maxTargets: 1,
        damageTypes: ['arts'],
        targetMode: ['lockedTarget', 'channel', 'attackTurn', 'finalBurstArea'],
        aoe: { shape: 'circle', radius: 1, perHitCoef: null, perTargetBurstCoef: null, maxTargets: null, teamTotalCoef: null, note: '引导结束时对锁定目标及周围半径1内所有我方附加一次神经损伤×ep_damage_ratio（元素损伤，非HP倍率）。' },
        silenceable: true,
        overTime: true,
        blockedBehavior: 'silence/stun/target death interrupts channel; cooldown restarts at channel end',
        special: { channelSec: dur, tickIntervalSec: 1, ticks, perTickArtsCoef: scale, finalElement: 'apoptosis', finalElementRatio: ep, finalElementDamageIsGaugeNotHp: true, finalBurstRadius: 1, attackClipSec: 1.8 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['hit_duration', 'atk_scale', 'ep_damage_ratio'],
        notes: '萨卡兹王庭军精锐术师【死亡之眼】：锁定目标引导8s，每秒 arts×atk_scale(0.4)；结束时对目标及半径1内附加凋亡损伤×ep_damage_ratio(2)。可被沉默/眩晕打断。',
      });
    },
  },

  BornBugs: {
    status: 'exact',
    engine: [{ file: FLY, lines: [45, 45], fn: 'BUGS_PER_CAST=3' }, { file: FLY, lines: [263, 263], fn: 'enemy_1321_wdarft' }],
    resolve() {
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['summon', 'selfLocation'],
        silenceable: false,
        special: { summonKey: 'enemy_1269_nhfly', summonCount: 3, spawnAtSelf: true },
        notes: '枯朽萃聚使徒：冷却技能在自身位置召唤3只枯朽之种 enemy_1269_nhfly；skill() 未传 sil，沉默不阻止。',
      });
    },
  },

  C4: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [58, 58], fn: 'C4_FUSE=1, C4_RADIUS=1' }, { file: LEAD, lines: [136, 148], fn: 'kitLeaderMisc enemy_1504_cqbw' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 2,
        perTargetBurstCoef: scale * 2,
        maxTargets: 2,
        damageTypes: ['phys'],
        targetMode: ['priorityTargets', 'delayedBlast', 'area', 'attackTurn'],
        aoe: { shape: 'circle', radius: 1, perHitCoef: scale, perTargetBurstCoef: scale * 2, maxTargets: null, teamTotalCoef: null, note: '每个C4以目标位置为中心半径1；每目标1.8×ATK，生命<50%时放2个C4，两个爆炸都覆盖同一目标时单目标上限3.6×ATK。' },
        silenceable: false,
        special: { fuseSec: 1, radius: 1, c4CountBelowHalfHp: 2, c4CountAtOrAboveHalfHp: 1, rangeTiles: bb(skill, 'range_radius', 0), attackTurn: true, conditionalMaxHits: 'hpRatio<0.5 adds a second target; overlap gives a 2-hit cap' },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale', 'range_radius'],
        notes: 'W：对范围内优先目标放C4（生命<50%时2个），1s后爆炸半径1内物理×atk_scale(1.8)；单目标通常1段，残血重叠上限2段=3.6×ATK。',
      });
    },
  },

  DriftSand: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [61, 61], fn: 'DRIFT_REACH=1' }, { file: LEAD, lines: [149, 176], fn: 'kitLeaderMisc enemy_1509_mousek' }],
    resolve(skill) {
      const dmg = bb(skill, 'damage', 0);
      return R({
        perHitCoef: null,
        hits: 1,
        perTargetBurstCoef: null,
        flatDamage: dmg,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['highestMaxHpAlly', 'crossPlus', 'flatDamage', 'attackTurn'],
        aoe: { shape: 'plus', radius: 1, perHitCoef: null, perTargetBurstCoef: null, maxTargets: null, teamTotalCoef: null, note: '目标格+上下左右各1格（十字）内全部我方各受固定 flatDamage 物理（非ATK倍率）；可无视迷彩。' },
        silenceable: false,
        special: { flatDamagePerTarget: dmg, damageIsAtkScaled: false, radiusTiles: 1, shape: 'plus', attackTurn: true, ignoreCamouflage: true },
        bbKeysUsed: ['damage'],
        notes: '鼠王【唱沙】：对全场maxHp最高目标所在格十字（±1）内所有我方造成固定 damage=800 物理；非倍率伤害。',
      });
    },
  },

  SandStorm: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [61, 62], fn: 'SANDSTORM_RADIUS=1' }, { file: LEAD, lines: [149, 176], fn: 'kitLeaderMisc enemy_1509_mousek' }],
    resolve(skill) {
      const dmg = bb(skill, 'damage', 0);
      const atkPct = bb(skill, 'atk', 0);
      const dur = bb(skill, 'duration', 0);
      return R({
        category: 'zone',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        flatDamage: dmg,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['lowestMaxHpAlly', 'persistentZone', 'attackTurn'],
        aoe: { shape: 'circle', radius: 1, perHitCoef: null, perTargetBurstCoef: null, maxTargets: null, teamTotalCoef: null, note: '目标位置半径1持续 duration 秒；每秒对范围内所有我方造成固定 damage=70 法术，并降低攻击力 atk=-70%（固定值，非倍率）。' },
        silenceable: false,
        overTime: true,
        control: { attackPct: { value: atkPct, duration: dur, refresh: 'replace' } },
        special: { flatDamagePerSecond: dmg, damageIsAtkScaled: false, tickIntervalSec: 1, durationSec: dur, radius: 1, attackPct: atkPct, attackTurn: true, zonePulsesEverySec: true },
        bbKeysUsed: ['damage', 'atk', 'duration'],
        notes: '鼠王【沙狱】：对全场maxHp最低目标所在半径1放15s沙狱，每秒固定70法术伤害并攻击力-70%；非倍率伤害。',
      });
    },
  },

  RefreshShield: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [177, 188], fn: 'kitLeaderMisc enemy_1511_mdrock' }],
    resolve(skill) {
      return R({
        category: 'buff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['self', 'shieldRefresh'],
        silenceable: false,
        special: { shieldAmount: bb(skill, 'dynamic', 0), shieldType: 'arts', whileUpHpPct: bb(skill, 'max_hp', 0), whileUpAspd: bb(skill, 'attack_speed', 0), durationSec: null, persistentUntilBroken: true },
        bbKeysUsed: ['dynamic', 'max_hp', 'attack_speed'],
        notes: '泥岩：周期性刷新吸收法术伤害的护盾 dynamic=5500；护盾存在时生命上限+50%、攻速+50。',
      });
    },
  },

  'bomb[reborning]': {
    status: 'exact',
    engine: [{ file: LEAD, lines: [48, 64], fn: 'combat constants' }, { file: LEAD, lines: [389, 425], fn: 'kitUglyThing' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const stun = bb(skill, 'stun', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['onKo', 'delayedSelfBlast', 'area'],
        aoe: { shape: 'circle', radius: 3, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '死亡后2.17s自爆，以自身为中心半径3内所有我方受 atk_scale×ATK 物理并眩晕 stun 秒。' },
        control: stun > 0 ? { stun: { duration: stun, onHit: true } } : null,
        silenceable: false,
        special: { triggerOnKo: true, delaySec: 2.17, radius: 3, selfDestruct: true, trueDamagePerSecondAfterReborn: 0 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale', 'stun'],
        notes: '“巨大的丑东西”重生时自爆：半径3内所有我方物理×atk_scale(1.5)并眩晕16s；随后大祭司形态无法攻击、不可阻挡。',
      });
    },
  },

  ChargeAttack: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [189, 205], fn: 'kitLeaderMisc enemy_1513_dekght' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'dekght[aoe].atk_scale');
      const scale = bb(skill, 'dekght[aoe].atk_scale', bb(skill, 'atk_scale', 1));
      const delay = bb(skill, 'duration', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['blockedBlocker', 'chargedAoe', 'crossPlus', 'attackTurn'],
        aoe: { shape: 'plus', radius: 1, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '以被阻挡目标格为中心的十字（目标格+上下左右邻格）；蓄力 duration 秒后对十字内全部我方造成 atk_scale×ATK 物理。' },
        silenceable: false,
        special: { chargeSec: delay, radiusTiles: 1, shape: 'plus', requiresBlockerForSwing: true, disarmWhileCharging: true, normalAttackAlsoSplashesPlus1: true },
        assumptions: hasScale ? [] : ['dekght[aoe].atk_scale missing; falls back to atk_scale then 1'],
        bbKeysUsed: ['dekght[aoe].atk_scale', 'atk_scale', 'duration'],
        notes: '腐败骑士【蓄力锤】：蓄力4s后对阻挡目标十字范围造成 atk_scale×ATK 物理（3×ATK）；普攻也溅射目标十字。',
      });
    },
  },

  TripleAttack: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [206, 223], fn: 'kitLeaderMisc enemy_1513_dekght_2' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'dekght_2[aoe].atk_scale');
      const scale = bb(skill, 'dekght_2[aoe].atk_scale', 1);
      const delay = bb(skill, 'dekght_2[aoe].interval', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: 3,
        damageTypes: ['arts'],
        targetMode: ['multiTarget', 'delayedAoe', 'crossPlus', 'attackTurn'],
        aoe: { shape: 'plus', radius: 1, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '对最多3个目标各延迟 interval 秒后在目标格十字（±1）内造成 arts×atk_scale；每目标只吃自己那一段。' },
        silenceable: false,
        special: { targets: 3, delaySec: delay, radiusTiles: 1, shape: 'plus', normalAttackTargets: 2, attackTurn: true },
        assumptions: hasScale ? [] : ['dekght_2[aoe].atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['dekght_2[aoe].interval', 'dekght_2[aoe].atk_scale'],
        notes: '凋零骑士【爆炸箭】：选最多3个目标，2.5s后在各自十字范围造成 arts×1.6 ATK（单目标1段）；普攻同时攻击2人。',
      });
    },
  },

  ironsandstorm: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [430, 472], fn: 'kitWarden' }],
    resolve(skill) {
      const stun = bb(skill, 'stun', 0);
      return R({
        category: 'control',
        perHitCoef: 0,
        hits: 0,
        perTargetBurstCoef: 0,
        maxTargets: bb(skill, 'max_target', 1),
        damageTypes: [],
        targetMode: ['nthAttack', 'multiTarget', 'range'],
        silenceable: false,
        control: { stun: { duration: stun, everyNAttacks: num(skill.spCost, 0) + 1, maxTargets: bb(skill, 'max_target', 1) } },
        special: { attacksPerCast: num(skill.spCost, 0) + 1, addsNoDirectDamage: true, requiresForm: 'warden (first form)' },
        bbKeysUsed: ['stun', 'max_target'],
        notes: '杰斯顿·威廉姆斯（狱警形态）：每 spCost+1=4次攻击随机选范围内最多 max_target=2 名我方眩晕 stun=3s；不附加直接伤害。',
      });
    },
  },

  armorpiercing: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [430, 472], fn: 'kitWarden', note: 'pierceTimes = min(times, bbCap); extra hits use e.s.atk with defIgnorePct=def_penetrate' }],
    resolve(skill) {
      const times = Math.max(1, bb(skill, 'times', 1));
      const pen = bb(skill, 'def_penetrate', 0);
      return R({
        perHitCoef: 1,
        hits: times,
        perTargetBurstCoef: times,
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['nthAttack', 'multiHit', 'singleTarget'],
        silenceable: false,
        special: { attacksPerCast: num(skill.spCost, 0) + 1, hitsPerCast: times, extraHitsAtFullAtk: true, defIgnorePct: pen, requiresForm: 'killer (after rebirth)' },
        bbKeysUsed: ['times', 'def_penetrate'],
        notes: '杰斯顿（杀手形态）：每 spCost+1=4次攻击共 times=2 段、每段100%ATK物理并忽略 def_penetrate=60% 防御；单目标上限2×ATK。',
      });
    },
  },

  ShieldBurst: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [474, 520], fn: 'kitXi' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const radius = bb(skill, 'range_radius', 0);
      const dur = bb(skill, 'duration', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['selfRadius', 'barrierExpiryBlast', 'attackTurn'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '护盾自然到期（未提前击破）时，以自身为中心 radius 内所有我方 arts×atk_scale。' },
        silenceable: false,
        special: { barrierAmount: bb(skill, 'dynamic', 0), barrierDurationSec: dur, blastRadius: radius, blastOnlyIfBarrierExpiresUnbroken: true, form: 1, attackTurn: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['duration', 'dynamic', 'atk_scale', 'range_radius'],
        notes: '“自在”【破桎而出】（第一形态）：获得护盾 duration 秒；若护盾到期未破则对半径 range_radius 内造成 arts×atk_scale(6)。',
      });
    },
  },

  ShieldBurstReborn: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [474, 520], fn: 'kitXi' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const radius = bb(skill, 'range_radius', 0);
      const dur = bb(skill, 'duration', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['selfRadius', 'barrierExpiryBlast', 'attackTurn'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '护盾自然到期（未提前击破）时，以自身为中心 radius 内所有我方 arts×atk_scale。' },
        silenceable: false,
        special: { barrierAmount: bb(skill, 'dynamic', 0), barrierDurationSec: dur, blastRadius: radius, blastOnlyIfBarrierExpiresUnbroken: true, form: 2, attackTurn: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['duration', 'dynamic', 'atk_scale', 'range_radius'],
        notes: '“自在”【破桎而出】（第二形态）：护盾3000、15s；到期未破时对半径3内造成 arts×atk_scale(8)。',
      });
    },
  },

  Tidewater: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1044, 1150], fn: 'kitQuintus / QUINTUS.Tidewater' }],
    resolve(skill, ctx) {
      const stage = ctx.prefabKey === 'Tidewater' ? 0 : ctx.prefabKey === 'TidewaterG1' ? 1 : 2;
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const ep = bb(skill, 'ep_damage_ratio', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['wholeField', 'attackTurn'],
        aoe: { shape: 'wholeField', radius: null, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: scale, teamTotalCoefMeaning: 'whole-field: every selectable ally takes the same coefficient', note: '全场所有可被 fieldAllies 选中的我方各吃 arts×atk_scale + 神经损伤×ep_damage_ratio。' },
        silenceable: false,
        special: { stage, element: 'neural', elementRatio: ep, elementDamageIsGaugeNotHp: true, attackTurn: true, attackClipSec: 1.667 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale', 'ep_damage_ratio'],
        notes: `昆图斯【大潮】形态${stage}：全场 arts×atk_scale + 神经损伤×ep_damage_ratio；占用攻击回合。`,
      });
    },
  },

  Rockfall: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [140, 142], fn: 'ROCKFALL_DELAY=1, ROCKFALL_TARGETS=[2,4,8]' }, { file: BOSS, lines: [1044, 1150], fn: 'kitQuintus / QUINTUS.Rockfall' }],
    resolve(skill, ctx) {
      const stage = ctx.prefabKey === 'Rockfall' ? 0 : ctx.prefabKey === 'RockfallG1' ? 1 : 2;
      const n = [2, 4, 8][stage];
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: n,
        damageTypes: ['phys'],
        targetMode: ['highestDefTargets', 'delayedStrike', 'attackTurn'],
        silenceable: false,
        special: { stage, targets: n, delaySec: 1, perTargetOnlyOnce: true, attackTurn: true, attackClipSec: 3 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale'],
        notes: `昆图斯【崩坍】形态${stage}：延迟1s，对防御最高的${n}名我方各造成 phys×atk_scale(1.4)；每目标1段。`,
      });
    },
  },

  SummonTentac: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [140, 140], fn: 'TENTACLE_STUN=5, TENTACLE_RADIUS=1' }, { file: BOSS, lines: [1044, 1150], fn: 'kitQuintus / QUINTUS.SummonTentac' }],
    resolve(skill, ctx) {
      const stage = ctx.prefabKey === 'SummonTentac' ? 0 : ctx.prefabKey === 'SummonTentacG1' ? 1 : 2;
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['summonTentacle', 'stunArea'],
        silenceable: false,
        control: { stun: { duration: 5, condition: 'allies within radius 1 of each spawned tentacle' } },
        special: { stage, tentacleStunSec: 5, tentacleRadius: 1, phaseLimited: true, branchId: (skill.bbStr && skill.bbStr.branch_id) || 'dslily_dstnta', attackClipSec: 2, attackTurn: false },
        notes: `昆图斯【断裂生殖】形态${stage}：按关卡分支在模板装置位置生成触手，半径1内我方眩晕5s；无伤害；受分支剩余数量限制。`,
      });
    },
  },

  CircleAttack: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [522, 575], fn: 'kitMace' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      const radius = bb(skill, 'range_radius', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['selfRadius', 'aoe', 'attackTurn'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '以自身为中心 radius 内所有我方各受 atk_scale×ATK 物理。' },
        silenceable: false,
        special: { radius, form: 1, requiresAllyInRadius: true, attackTurn: true, attackClipSec: 2.067 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale', 'range_radius'],
        notes: '锏（第一形态）【肆虐风雪】：自身半径 range_radius(1.5) 内所有我方 phys×atk_scale(1)；占用攻击回合。',
      });
    },
  },

  CircleAttack2: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [522, 575], fn: 'kitMace' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      const radius = bb(skill, 'range_radius', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['selfRadius', 'aoe', 'attackTurn'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '以自身为中心 radius 内所有我方各受 atk_scale×ATK 物理。' },
        silenceable: false,
        special: { radius, form: 2, requiresAllyInRadius: true, attackTurn: true, attackClipSec: 2.067 },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale', 'range_radius'],
        notes: '锏（第二形态）【肆虐风雪】：自身半径 range_radius 内所有我方 phys×atk_scale(1)。',
      });
    },
  },

  FearCage: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [578, 661], fn: 'kitWolfLord' }],
    resolve(skill) {
      const maxTarget = bb(skill, 'max_target', 3);
      const aspd = bb(skill, 'attack_speed', 0);
      const peak = bb(skill, 'hp_ratio', 0);
      const bleed = bb(skill, 'duration_bleed', 40);
      const offset = Math.abs(bb(skill, 'hp_ratio_offset', 0.2));
      return R({
        category: 'debuff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: maxTarget,
        damageTypes: [],
        targetMode: ['randomOperators', 'persistentDebuff', 'hpLossRamp', 'attackTurn'],
        silenceable: false,
        control: { attackSpeed: { value: aspd, duration: null, untilCured: true }, retreatBlock: { value: null, untilCured: true }, hpLossRamp: { peakPerSec: peak, rampSeconds: bleed, duration: null } },
        special: { maxTargets: maxTarget, attackSpeed: aspd, hpLossPeakFractionPerSec: peak, hpLossRampSeconds: bleed, hpLossTargets: 'allies with ab:fearCage', cureOnBossHpLossFraction: offset, spRefundPerEndedEffect: bb(skill, 'sp', 5), bossSilenceWaitSec: bb(skill, 'duration_wait', 7), spCost: num(skill.spCost, 0), spUsedAsCooldown: true, attackTurn: true, firstFormOnly: true },
        bbKeysUsed: ['max_target', 'attack_speed', 'duration_s', 'sp', 'hp_ratio', 'duration_bleed', 'hp_ratio_offset', 'duration_wait'],
        notes: '扎罗【溶血骇惧】：最多3名我方攻速-70、无法撤退，生命每秒流失峰值30%maxHp/秒并线性递增（40s达峰）；扎罗累计损失20%生命解除；期间扎罗静默。HP流失非ATK倍率伤害。',
      });
    },
  },

  Rush: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [224, 243], fn: 'kitLeaderMisc enemy_1539_reid' }],
    resolve(skill) {
      const dur = bb(skill, 'duration', 0);
      const move = bb(skill, 'move_speed', 0);
      return R({
        category: 'mobility',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['timed', 'unblockedOnly', 'pathTargets'],
        unblockedOnly: true,
        silenceable: false,
        special: { durationSec: dur, moveMul: 1 + move, requiresUnblocked: true, targetRadius: 3, requiresAllyAheadOnOwnPath: true },
        bbKeysUsed: ['duration', 'move_speed'],
        notes: '“复仇者”【冲锋】：未被阻挡且下个检查点前路径3.0半径内有可选我方时，移速×(1+move_speed=3) 持续4.5s；无伤害。',
      });
    },
  },

  TakeOff: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [257, 270], fn: 'kitLeaderMisc enemy_2004_balloon' }],
    resolve(skill) {
      return R({
        category: 'mobility',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['blockedBy', 'selfBuff', 'flight'],
        silenceable: false,
        special: { durationSec: bb(skill, 'duration', 0), flyMoveMul: 1 + bb(skill, 'balloon_s[fly].move_speed', 0), becomesFlying: true, unblockable: true, float: true, noDisplace: true, initialBrakeSec: 1.5, initialBrakeMoveMul: 0.1, landingSec: 1.333, landingMoveMul: 0.1 },
        bbKeysUsed: ['duration', 'balloon_s[fly].move_speed'],
        notes: '喷气人：被阻挡时升空 duration=7s，飞行/不可阻挡/失衡免疫，移速×(1+0.5)=1.5；起飞前1.5s与落地1.333s移速×0.1。',
      });
    },
  },

  refreshshield: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [282, 302], fn: 'kitLeaderMisc enemy_2008_flking' }],
    resolve(skill) {
      return R({
        category: 'buff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['self', 'shield'],
        silenceable: false,
        special: { shieldAmount: 'hp_ratio * maxHp', hpRatio: bb(skill, 'hp_ratio', 0), shieldPersistent: true, shieldRefresh: true, talentUnblockedRangedSplashTiles: 1, talentRangedAtkScale: talentBb({ enemy: null }, 'atkdown.atk_scale', null) },
        bbKeysUsed: ['hp_ratio'],
        notes: '“墓碑”：周期性获得正比于自身最大生命的防护屏障 hp_ratio=10%；其远程溅射/减益来自天赋，不属于此技能槽。',
      });
    },
  },

  ChainBuff: {
    status: 'exact',
    engine: [{ file: LEAD, lines: [320, 355], fn: 'kitLeaderMisc enemy_2050_smsha' }],
    resolve(skill) {
      const max = bb(skill, 'chain.max_target', 3);
      const dur = bb(skill, 'duration', 0);
      const move = bb(skill, 'move_speed', 0);
      const aspd = bb(skill, 'attack_speed', 0);
      const jump = bb(skill, 'projectile_range', 1.6);
      return R({
        category: 'buff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: max,
        damageTypes: [],
        targetMode: ['chain', 'otherEnemies', 'support'],
        aoe: { shape: 'chain', radius: jump, perHitCoef: null, perTargetBurstCoef: null, maxTargets: max, teamTotalCoef: null, note: '从自身出发在敌人之间按 projectile_range 跳跃，最多 chain.max_target 个其他敌人。' },
        silenceable: true,
        special: { maxChainTargets: max, jumpRadius: jump, durationSec: dur, enemyMoveMul: 1 + move, enemyAspd: aspd, doesNotDamageOperators: true },
        bbKeysUsed: ['duration', 'move_speed', 'attack_speed', 'chain.max_target', 'projectile_range'],
        notes: '陷落雪祀【反自然馈赠】：选择并强化最多3个其他敌人（移速×2、攻速+100）持续10s；不直接伤害我方（普攻连锁来自天赋）。',
      });
    },
  },

  CombatAoe: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [613, 673], fn: 'kitBeast' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_2124_dyjsfg') return UNKNOWN(`CombatAoe: no engine kit reads it for ${ctx.enemyKey}`);
      const hasScale = hasBb(skill, 'combat_atk_scale');
      const scale = bb(skill, 'combat_atk_scale', 2);
      const radius = bb(skill, 'range_radius', 1.6);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['blockedOnly', 'selfRadius', 'aoe', 'timed'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '被阻挡期间每 cooldown(2s) 对自身半径 range_radius(1.6) 内所有我方造成 atk_scale×ATK 物理。' },
        blockedBehavior: 'onlyWhileBlocked',
        silenceable: false,
        special: { radius, requiresBlocked: true, cooldownSecFromData: num(skill.cooldown, 0), periodic: true },
        assumptions: hasScale ? [] : ['combat_atk_scale missing; engine fallback 2'],
        bbKeysUsed: ['combat_atk_scale', 'range_radius'],
        notes: '矩兽【自化】：被阻挡时每2s对自身半径1.6内所有我方造成 phys×combat_atk_scale(2)。',
      });
    },
  },

  Punishment: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [782, 796], fn: 'tailPunish' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_2123_dyjsww') return UNKNOWN(`Punishment: no engine kit reads it for ${ctx.enemyKey}`);
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['sameRowNearest', 'targetedAoeCircle'],
        aoe: { shape: 'circle', radius: 1.5, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '同行最近我方所在位置半径1.5内所有我方各受 arts×atk_scale(1)。' },
        silenceable: false,
        special: { radius: 1.5, sameRowNearestTarget: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale'],
        notes: '后兽【并济】：锁定同行最近我方，其位置半径1.5内全部我方 arts×atk_scale(1)。',
      });
    },
  },

  GlobalDoom: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [745, 751], fn: 'kitTail' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_2123_dyjsww') return UNKNOWN(`GlobalDoom: no engine kit reads it for ${ctx.enemyKey}`);
      const loss = Math.abs(num(skill.bb && skill.bb.value, 0));
      return R({
        category: 'special',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['global', 'lpLoss', 'selfRemove'],
        silenceable: false,
        special: { lpLoss: loss, selfKilled: true, dealsHpDamageToOperators: false },
        notes: '后兽【终末】：立即扣除 |value|=50 目标生命并移出自身；不伤害我方干员。',
      });
    },
  },

  KillOthers: {
    status: 'exact',
    engine: [{ file: FLY, lines: [42, 42], fn: 'GRAB_RADIUS_SCALE=2.5, GRAB_MAX_PREY=3, GRAB_DELAY=0.5' }, { file: FLY, lines: [58, 107], fn: 'kitBlackCloud' }],
    resolve(skill) {
      const spGain = bb(skill, 'sp', 1);
      const dur = bb(skill, 'duration', 4);
      const grabR = bb(skill, 'range_radius', 1.5) * 2.5;
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: 3,
        damageTypes: [],
        targetMode: ['enemyFlyingTargets', 'grab', 'noDamageToOperators'],
        silenceable: true,
        special: { maxPrey: 3, grabRadiusTiles: grabR, bindDurationSec: dur, delaySec: 0.5, killsCapturedEnemies: true, spGainPerKill: spGain, requiresEnemyFlyingNormalTargets: true, rangeTiles: bb(skill, 'range_radius', 1.5) },
        bbKeysUsed: ['range_radius', 'duration', 'sp'],
        notes: '假想敌：黑云【抓取】：抓最多3个半径3.75内敌方飞行普通单位，0.5s后束缚4s再击杀，每个给自身+1SP（上限取自sp.maxSp）；不伤害我方。',
      });
    },
  },

  FireWeapon: {
    status: 'exact',
    engine: [{ file: FLY, lines: [42, 42], fn: 'GRAB_MAX_PREY / maxAmmo from enemy.sp.maxSp' }, { file: FLY, lines: [94, 105], fn: 'kitBlackCloud' }],
    resolve(skill, ctx) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      const ammoCap = Math.max(1, num(ctx.enemy.sp && ctx.enemy.sp.maxSp, 3));
      const hits = Math.min(ammoCap, Math.floor(ammoCap));
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits,
        perTargetBurstCoef: scale * hits,
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['randomAllyPerHit', 'wholeField', 'attackTurn', 'ammoDependent'],
        aoe: null,
        silenceable: true,
        special: { hitsPerCast: hits, hitsEqualStoredAmmoUpToMaxSp: true, maxAmmo: ammoCap, ammoSource: 'enemy.sp.maxSp', spCost: num(skill.spCost, 0), eachHitPicksRandomAlly: true, hitCountIsUpperBound: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale', 'sp'],
        notes: '假想敌：黑云【全弹发射】：消耗全部弹药（上限=sp.maxSp=3），每发随机全场1名我方 phys×atk_scale(1.3)；单目标上限3发=3.9×ATK，实际发数取决于抓取获得的弹药。',
      });
    },
  },

  Launch: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [242, 244], fn: 'kitArmor' }],
    resolve(skill) {
      return R({
        category: 'mobility',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['spSelfBuff', 'flightLaunch'],
        silenceable: false,
        special: { setsRegLaunchFlag: true, spCost: num(skill.spCost, 0), spEverySkill: true, noDirectDamage: true },
        notes: '冲击之械【威光冲击】：SP满45后标记自身进入飞行滑行（regLaunch）；本身不造成伤害；滑行撞击由 FalldownImpl 结算。',
      });
    },
  },

  FalldownImpl: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [31, 33], fn: 'SLAM_RADIUS=0.9' }, { file: RBOSS, lines: [172, 245], fn: 'kitArmor' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['flightSlam', 'areaAroundSelf', 'passOrEdgeTriggered'],
        aoe: { shape: 'circle', radius: 0.9, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '滑行穿过5名我方或到达地图边缘时坠落，自身位置半径0.9内所有我方受 phys×atk_scale。' },
        silenceable: false,
        special: { radius: 0.9, maxPassStacks: 5, triggerOnEdge: true, atkScale: scale },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1'],
        bbKeysUsed: ['atk_scale'],
        notes: '冲击之械：滑行穿过5人或到边缘时坠落，半径0.9内 phys×atk_scale(1)。',
      });
    },
  },

  Bound: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [247, 270], fn: 'applyBound' }],
    resolve(skill) {
      const aspd = bb(skill, 'attack_speed', -100);
      return R({
        category: 'debuff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['auraBetweenLaunchedArmors', 'passive'],
        silenceable: false,
        control: { attackSpeed: { value: aspd, duration: 0.35, refresh: 'replace' } },
        special: { attackSpeed: aspd, requiresTwoLaunchedArmors: true, affectsAlliesBetweenMinAndMaxX: true, tickRefreshSec: 0.35, notACooldownSkill: true },
        bbKeysUsed: ['attack_speed'],
        notes: '冲击之械 Bound：至少2个已升空冲击之械之间的所有我方攻速-100（每0.35s刷新）；1000000s冷却不是实际施放。',
      });
    },
  },

  LaunchArmor: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [272, 344], fn: 'kitMech' }],
    resolve(skill) {
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['timed', 'setFlagOnOwnedArmors'],
        silenceable: false,
        special: { setsRegLaunchOnLivingArmors: true, noDirectDamage: true, cooldownSecFromData: num(skill.cooldown, 0) },
        notes: '假想敌：械(隐秘核心) LaunchArmor：定时令场上己方冲击之械进入上升发射状态；无直接伤害。',
      });
    },
  },

  SkSummonArmor: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [326, 329], fn: 'spEvery(ab.sk.SkSummonArmor)' }, { file: RBOSS, lines: [100, 150], fn: 'spawnArmorPair / killArmors' }],
    resolve(skill) {
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['spEvery', 'summon'],
        silenceable: false,
        special: { spCost: num(skill.spCost, 0), summonKey: str(skill, 'enemy_key', 'enemy_9027_acfnca'), killsOldArmorsThenSpawnsPair: true, pairCount: 2, damageScale: bb(skill, 'damage_scale', 0) },
        bbKeysUsed: ['damage_scale'],
        notes: '假想敌：械(隐秘核心) SkSummonArmor：每 spCost=45 点技力（攻击回复）清除旧冲击之械并在左右生成一对新冲击之械；无直接伤害。',
      });
    },
  },

  SommonSquad: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [272, 344], fn: 'kitMech / squadTargets' }],
    resolve(skill, ctx) {
      const cnt = bb(skill, 'cnt', 4);
      const batch = bb(skill, 'batch_max_target', 2);
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: batch,
        damageTypes: [],
        targetMode: ['summonAroundTargets', 'spEveryOrCooldown'],
        silenceable: false,
        special: { summonKey: str(skill, 'enemy_key', 'enemy_9028_acfncb'), gearCountPerTargetSide: cnt, targetFields: batch, maxTargetsPerField: bb(skill, 'max_target', 1), spCost: num(skill.spCost, 0), pairsPerTarget: cnt, skipUnwalkableSides: true },
        bbKeysUsed: ['cnt', 'batch_max_target', 'max_target', 'offset_bound'],
        notes: '假想敌：械【洪流攻势】：每 spCost=25 点技力（或隐秘核心形态 cd45）对最高阻挡的我方所在格四侧各召唤1个量变之械，最多选中2名我方；共 cnt=4 个。',
      });
    },
  },

  Net: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [349, 372], fn: 'pickByHp' }, { file: RBOSS, lines: [388, 440], fn: 'kitSpider' }],
    resolve(skill) {
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: bb(skill, 'max_target', 2),
        damageTypes: [],
        targetMode: ['highestHpPerOwner', 'summonAtTarget'],
        silenceable: false,
        special: { maxTargetsPerOwner: bb(skill, 'max_target', 2), totalBatchMax: bb(skill, 'batch_max_target', 4), summonKey: str(skill, 'enemy_key', 'enemy_9036_acweb'), spawnsAtTargetTile: true, noDirectDamage: true },
        bbKeysUsed: ['max_target', 'batch_max_target'],
        notes: '假想敌：茧 Net：每名玩家按血量从高到低至多 max_target 个我方（总上限 batch_max_target），每个目标格生成1个蚀网蛛 enemy_9036_acweb；无直接伤害。',
      });
    },
  },

  AcidRain: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [442, 468], fn: 'acidRain' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_9035_acspider_2') return UNKNOWN(`AcidRain: no engine kit reads it for ${ctx.enemyKey}`);
      const dur = bb(skill, 'duration', 25);
      const iv = Math.max(0.05, bb(skill, 'interval', 0.5));
      const dmg = bb(skill, 'damage', 75);
      const aspd = bb(skill, 'attack_speed', -50);
      const ticks = Math.floor(dur / iv + 1e-9);
      return R({
        category: 'zone',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        flatDamage: dmg,
        maxTargets: null,
        damageTypes: ['true'],
        targetMode: ['ownerBoardWide', 'persistentDebuff', 'flatDamage'],
        silenceable: false,
        overTime: true,
        control: { attackSpeed: { value: aspd, duration: iv + 0.15, refresh: 'replace' } },
        special: { targetsPlayerBoardWithMostOperators: true, allOwnedOperators: true, flatTrueDamagePerTick: dmg, tickIntervalSec: iv, durationSec: dur, ticks, attackSpeed: aspd, damageIsAtkScaled: false },
        bbKeysUsed: ['interval', 'damage', 'duration', 'attack_speed'],
        notes: '假想敌：茧(带酸雨)：选干员最多的玩家，全场其所有干员每0.5s受固定75真实伤害并攻速-50，持续25s；固定伤害非ATK倍率。',
      });
    },
  },

  Discharge: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [572, 581], fn: 'kitEel' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_9037_aceel' && ctx.enemyKey !== 'enemy_9037_aceel_2') return UNKNOWN(`Discharge: no engine kit reads it for ${ctx.enemyKey}`);
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 1.25);
      const radius = bb(skill, 'range_radius', 1.5);
      const ep = bb(skill, 'ep_damage_ratio', 0.4);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['selfRadius', 'aoe', 'timed'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '以自身为中心 radius 内所有我方各受 arts×atk_scale + 神经损伤×ep_damage_ratio。' },
        silenceable: true,
        special: { radius, element: 'neural', elementRatio: ep, elementDamageIsGaugeNotHp: true, cooldownSecFromData: num(skill.cooldown, 0) },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 1.25'],
        bbKeysUsed: ['range_radius', 'atk_scale', 'ep_damage_ratio'],
        notes: '假想敌：鳍 Discharge：每24s以自身半径1.5内所有我方 arts×atk_scale(1.25) 并附神经损伤×0.4；可被沉默。',
      });
    },
  },

  ShieldGen: {
    status: 'exact',
    engine: [{ file: RBOSS, lines: [504, 583], fn: 'kitEel' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_9037_aceel' && ctx.enemyKey !== 'enemy_9037_aceel_2') return UNKNOWN(`ShieldGen: no engine kit reads it for ${ctx.enemyKey}`);
      const dr = bb(skill, 'damage_resistance', 0.4);
      const next = bb(skill, 'damage_scale', 1.5);
      return R({
        category: 'buff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['passive', 'whileUnblocked'],
        silenceable: false,
        unblockedDamageReduction: dr,
        special: { damageResistance: dr, appliesWhileUnblocked: true, reducesTypes: ['phys', 'arts'], shieldDroppedOnBlock: true, nextAttackScaleAfterShieldBreak: next, passiveNotACast: true },
        bbKeysUsed: ['damage_resistance', 'damage_scale'],
        notes: '假想敌：鳍 ShieldGen：未被阻挡时获得物理/法术受伤×(1-dr)=0.6的护盾；被阻挡时护盾破碎，下一次攻击倍率×damage_scale(1.5)。',
      });
    },
  },

  Skill: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [926, 944], fn: 'kitEcho' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_9023_acdums') return UNKNOWN(`Skill: no engine kit reads it for ${ctx.enemyKey} (kitEcho only covers enemy_9023_acdums)`);
      const gold = 0.8, dark = 1.6;
      const goldRatio = talentBb(ctx, '4.ep_damage_ratio_passion', 0);
      const darkRatio = talentBb(ctx, '4.ep_damage_ratio_depassion', 0);
      return R({
        status: 'exact',
        perHitCoef: 1,
        hits: 1,
        perTargetBurstCoef: 1,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['selfRadius', 'aoe', 'formDependent'],
        aoe: { shape: 'circle', radius: null, perHitCoef: 1, perTargetBurstCoef: 1, maxTargets: null, teamTotalCoef: null, note: '合奏：以自身为中心 AoE，半径按形态 gold=0.8 / dark=1.6；arts×1.0 并附凋亡损伤。' },
        silenceable: false,
        special: { goldRadius: gold, darkRadius: dark, element: 'apoptosis', goldElementRatio: goldRatio, darkElementRatio: darkRatio, elementDamageIsGaugeNotHp: true, formChangesByHitCount: true },
        bbKeysUsed: [],
        talentKeysUsed: ['4.ep_damage_ratio_passion', '4.ep_damage_ratio_depassion'],
        notes: '“余音”【合奏】：暗形态半径1.6/金形态0.8，arts×ATK 并对范围内全员附加凋亡损伤×天赋比例；由受击次数切换形态。',
      });
    },
  },

  equip: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1200, 1294], fn: 'kitLion / decree' }],
    resolve(skill, ctx) {
      const scale = bb(skill, 'atk_scale', 0);
      return R({
        status: hasBb(skill, 'atk_scale') ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['randomTargetInRange', 'plusAoe', 'spBased', 'attackTurn'],
        aoe: { shape: 'plus', radius: 1, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '随机目标格为中心的十字（目标格+上下左右）内全部我方受 phys×atk_scale(2)。' },
        silenceable: false,
        special: { spCost: num(skill.spCost, 0), spRegenPerSec: 1, shape: 'plus', radiusTiles: 1, alsoSpawnsRandomEquipment: true, beforeHalfHpForm: 'equip', attackClipSec: 3.667, attackTurn: true },
        assumptions: hasBb(skill, 'atk_scale') ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale'],
        notes: '阿利斯泰尔【王权号令】equip：SP满25时对范围内随机目标十字造成 phys×atk_scale(2)，并在附近生成随机装备；对应≤50%前形态。',
      });
    },
  },

  equipA: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1200, 1294], fn: 'kitLion / decree' }],
    resolve(skill) {
      const scale = bb(skill, 'atk_scale', 0);
      return R({
        status: hasBb(skill, 'atk_scale') ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['randomTargetInRange', 'plusAoe', 'spBased', 'attackTurn'],
        aoe: { shape: 'plus', radius: 1, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: null, note: '随机目标格为中心的十字内全部我方受 phys×atk_scale(2)。' },
        silenceable: false,
        special: { spCost: num(skill.spCost, 0), spRegenPerSec: 1, shape: 'plus', radiusTiles: 1, alsoSpawnsRandomEquipment: true, afterHalfHp: true, maxTarget: num(skill.bb && skill.bb.max_target, 1), attackClipSec: 3.667, attackTurn: true },
        assumptions: hasBb(skill, 'atk_scale') ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale', 'max_target'],
        notes: '阿利斯泰尔【王权号令】equipA：≤50%后的同一十字攻击 phys×atk_scale(2)；data.max_target=1（engine 以 P.adv 的真假选择 equipA，不在 decree 里用 max_target 决定命中数）。',
      });
    },
  },

  store: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1200, 1294], fn: 'kitLion / animate' }],
    resolve(skill) {
      return R({
        category: 'mixed',
        perHitCoef: bb(skill, 'atk_scale', 0),
        hits: 0,
        perTargetBurstCoef: bb(skill, 'atk_scale', 0),
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['equipmentAnimation', 'triggeredByTimer'],
        silenceable: false,
        special: {
          displaySlot: true,
          triggersLatestEquipment: 1,
          swordPhysicalCoef: bb(skill, 'atk_scale', 0),
          shieldAmount: bb(skill, 'dynamic', 0),
          shieldDamageResistance: bb(skill, 'damage_resistance', 0),
          atkScale: bb(skill, 'atk_scale', 0),
          summonTriggerAttachedSkill: true,
          cooldownIsNotCastTimer: true,
        },
        bbKeysUsed: ['atk_scale', 'damage_resistance', 'dynamic'],
        notes: '阿利斯泰尔 store【莫非王土】：装备在场后每25s动画化最新1件装备——刀→对随机目标 phys×atk_scale(2)；盾→自身吸收伤害护盾 dynamic=5000 且同侧受伤×(1-0.8)；杖→下次攻击转法术并缴械。',
      });
    },
  },

  storeA: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1200, 1294], fn: 'kitLion / animate' }],
    resolve(skill) {
      return R({
        category: 'mixed',
        perHitCoef: bb(skill, 'atk_scale', 0),
        hits: 0,
        perTargetBurstCoef: bb(skill, 'atk_scale', 0),
        maxTargets: 2,
        damageTypes: ['phys'],
        targetMode: ['equipmentAnimation', 'triggeredByTimer'],
        silenceable: false,
        special: {
          displaySlot: true,
          triggersLatestEquipment: num(skill.bb && skill.bb.max_target, 2),
          maxTarget: num(skill.bb && skill.bb.max_target, 2),
          swordPhysicalCoef: bb(skill, 'atk_scale', 0),
          shieldAmount: bb(skill, 'dynamic', 0),
          shieldDamageResistance: bb(skill, 'damage_resistance', 0),
          atkScale: bb(skill, 'atk_scale', 0),
          summonTriggerAttachedSkill: true,
          cooldownIsNotCastTimer: true,
        },
        bbKeysUsed: ['atk_scale', 'damage_resistance', 'dynamic', 'max_target'],
        notes: '阿利斯泰尔 storeA【莫非王土】：≤50%后同时动画化最新2件装备，各装备效果同 store。',
      });
    },
  },

  Suicide: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1281, 1288], fn: 'kitLion' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const loss = Math.abs(num(skill.bb && skill.bb.value, 0));
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: null,
        damageTypes: ['arts'],
        targetMode: ['wholeField', 'lpLoss', 'attackTurn'],
        aoe: { shape: 'wholeField', radius: null, perHitCoef: scale, perTargetBurstCoef: scale, maxTargets: null, teamTotalCoef: scale, teamTotalCoefMeaning: 'whole-field: every selectable ally takes the same coefficient', note: '对全场所有可被 fieldAllies 选中的我方 arts×atk_scale。' },
        silenceable: false,
        special: { lpLoss: loss, dealsHpDamageToOperators: true, wholeField: true, attackClipSec: 5.667, attackTurn: true, cooldownSecFromData: num(skill.cooldown, 0) },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale', 'value'],
        notes: '阿利斯泰尔【斥退】：对全场我方 arts×atk_scale(1) 并扣除 |value|=100 目标生命；cd/init 999s。',
      });
    },
  },

  Lasso: {
    status: 'exact',
    engine: [{ file: BOSS, lines: [1296, 1358], fn: 'kitDeer' }, { file: BOSS, lines: [131, 131], fn: 'naturalSurge tick interval 1' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_9033_acdeer') return UNKNOWN(`Lasso: no engine kit reads it for ${ctx.enemyKey}`);
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const dur = bb(skill, 'projectile_life_time', 0);
      const baseMax = bb(skill, 'max_target', 1);
      const madMax = talentBb(ctx, 'Madness.enemy_smdeer_mad[skill].max_target', 2);
      const ticks = Math.floor(dur);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: ticks,
        perTargetBurstCoef: scale * ticks,
        maxTargets: madMax,
        damageTypes: ['arts'],
        targetMode: ['multiTarget', 'stun', 'dotPerSecond', 'attackTurn'],
        silenceable: false,
        control: { stun: { duration: dur, onCast: true } },
        special: { baseMaxTargets: baseMax, maxTargetsBelowHalfHp: madMax, durationSec: dur, tickIntervalSec: 1, ticks, attackClipSec: 0, attackTurn: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['atk_scale', 'projectile_life_time', 'max_target'],
        talentKeysUsed: ['Madness.enemy_smdeer_mad[skill].max_target'],
        notes: '“萨米的意志”【自然涌动】：选最多1名（<50%生命时2名）我方眩晕10s，并每秒 arts×atk_scale(0.2)，共2.0×ATK/目标。',
      });
    },
  },

  Critical: {
    status: 'partial',
    engine: [{ file: REG, lines: [455, 469], fn: 'kitAccrit' }],
    resolve(skill, ctx) {
      const scale = talentBb(ctx, 'CriticalHit.damage_scale', 2);
      const dur = talentBb(ctx, 'CriticalHit.duration', 5);
      return R({
        status: 'partial',
        category: 'debuff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: 1,
        damageTypes: [],
        targetMode: ['firstDamageToEachTarget', 'passive'],
        silenceable: false,
        special: { firstDamageTakenMul: scale, healBlockDurationSec: dur, perTargetOnce: true, talentDrivenNotSkillCast: true },
        assumptions: ['skill.bb is empty; numbers come from enemy.talents.bb CriticalHit.damage_scale/duration', 'applies to every first damage instance per target, not an ATK-scaled cast'],
        talentKeysUsed: ['CriticalHit.damage_scale', 'CriticalHit.duration'],
        notes: '假想敌：丛生：每名我方首次受到的伤害×2且5s内无法被治疗；纯天赋驱动，技能 bb 为空，不是ATK倍率技能。',
      });
    },
  },

  StartRun: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [410, 413], fn: 'faceCrshd enemy_10001_trslim' }],
    resolve(skill) {
      return R({
        category: 'mobility',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['belowHalfHp', 'selfBuff', 'unblockable'],
        silenceable: true,
        blockedBehavior: 'silence blocks the trigger; below 50% HP condition',
        special: { moveMul: 1 + bb(skill, 'move_speed', 0), blockFreeSec: bb(skill, 'block_free_time', 0), unblockable: true, requiresHpBelowPct: 50, noDamage: true },
        bbKeysUsed: ['move_speed', 'block_free_time'],
        notes: '简饲源石虫：生命<50%时移速×+move_speed并获得 block_free_time 秒不可阻挡；可被沉默。',
      });
    },
  },

  Appear: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [414, 443], fn: 'faceCrshd enemy_10027_vtsk' }],
    resolve(skill) {
      const hasTimes = hasBb(skill, 'times');
      const times = bb(skill, 'times', 0);
      return R({
        status: hasTimes ? 'exact' : 'partial',
        perHitCoef: 1,
        hits: times,
        perTargetBurstCoef: times,
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['highestHpAlly', 'entranceBarrage', 'areaSelectionBox', 'oneTime'],
        aoe: { shape: 'box', radius: 1, perHitCoef: 1, perTargetBurstCoef: times, maxTargets: 1, maxTargetsSemantics: 'each of the times shots hits one highest-HP ally inside the same 3x3 box', teamTotalCoef: null, note: '锁定开局最高HP我方所在3x3；每次对当前HP最高的1名我方phys×ATK；可重复命中同一目标。' },
        silenceable: false,
        special: { shots: times, delaySec: 0.5, areaBoxTiles: 1, oneTime: true, eachShotTargets: 1 },
        assumptions: hasTimes ? [] : ['times missing; engine fallback 0'],
        bbKeysUsed: ['times'],
        notes: '“帝国的甲胄”【入场弹幕】：0.5s后对锁定3x3内当前HP最高我方连续 times=8 发、每发100%ATK物理；单目标上限8×ATK。',
      });
    },
  },

  MultiCombat: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [414, 443], fn: 'faceCrshd enemy_10027_vtsk' }],
    resolve(skill) {
      const times = bb(skill, 'times', 1);
      return R({
        perHitCoef: 1,
        hits: times,
        perTargetBurstCoef: times,
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['multiHit', 'singleTarget', 'normalAttack'],
        silenceable: false,
        special: { hitsPerCast: times, attacksPerCastFormula: 'cooldown (not SP): fires every cd/icd and the next attack deals times hits', cooldownSecFromData: num(skill.cooldown, 0), initCooldownSecFromData: num(skill.initCooldown, 0) },
        bbKeysUsed: ['times'],
        notes: '“帝国的甲胄”【三连击】：每15s（cd）使下次攻击对同一目标造成 times=3 段、每段100%ATK物理；单目标3×ATK。',
      });
    },
  },

  fire: {
    status: 'exact',
    engine: [{ file: INVI, lines: [74, 118], fn: 'kitJazz' }],
    resolve(skill) {
      const dur = bb(skill, 'enemy_cnvsax[cd].duration', 0);
      const iv = bb(skill, 'hit_interval', 0.5);
      const ticks = Math.max(1, Math.floor(dur / iv + 1e-9));
      const hasScale = hasBb(skill, 'atk_scale');
      const scale = bb(skill, 'atk_scale', 0);
      const ep = bb(skill, 'ep_damage_ratio', 0);
      return R({
        status: hasScale ? 'exact' : 'partial',
        perHitCoef: scale,
        hits: ticks,
        perTargetBurstCoef: scale * ticks,
        maxTargets: 1,
        damageTypes: ['arts'],
        targetMode: ['lockedTarget', 'channel', 'attackTurn', 'requiresRevealed'],
        silenceable: true,
        overTime: true,
        blockedBehavior: 'silence/stun/target death ends channel; starts only when not stealthed',
        special: { channelSec: dur, tickIntervalSec: iv, ticks, perTickArtsCoef: scale, element: 'burn', elementRatio: ep, elementDamageIsGaugeNotHp: true, singleLockedTarget: true, requiresRevealed: true, attackTurn: true, cooldownFromChannelEnd: true },
        assumptions: hasScale ? [] : ['atk_scale missing; engine fallback 0'],
        bbKeysUsed: ['enemy_cnvsax[cd].duration', 'hit_interval', 'atk_scale', 'ep_damage_ratio', 'enemy_cnvsax[cd].cooldown'],
        notes: '节日爵士乐手【狂欢式演奏】：隐解除后可对半径rawRangeRadius内1个目标持续施法10.6s，每0.5s arts×0.2 + 灼燃损伤×0.1，共21跳=4.2×ATK；沉默/眩晕/目标倒下中断。',
      });
    },
  },

  BlockedBoom: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [444, 466], fn: 'faceCrshd enemy_10044_wintun' }, { file: SPEC, lines: [38, 39], fn: 'BARREL_RADIUS=1.5 [ASSUMED]' }],
    resolve(skill) {
      const hasScale = hasBb(skill, 'blockee_atk_scale');
      const scale = bb(skill, 'blockee_atk_scale', 1);
      const dur = bb(skill, 'fixed_duration', 0);
      return R({
        status: 'partial',
        perHitCoef: scale,
        hits: 1,
        perTargetBurstCoef: scale,
        maxTargets: 1,
        damageTypes: ['phys'],
        targetMode: ['firstAttack', 'normalAttack', 'thenZone'],
        aoe: { shape: 'circle', radius: 1.5, perHitCoef: null, perTargetBurstCoef: null, maxTargets: null, teamTotalCoef: null, note: '首次攻击后在自己位置留下半径1.5([ASSUMED])桶区持续 fixed_duration 秒，每0.5s给区内其他敌人+attack_speed攻速与 prob 物理闪避；不是伤害区。' },
        silenceable: true,
        special: { firstAttackMultiplier: scale, barrelRadius: 1.5, barrelRadiusIsAssumed: true, zoneDurationSec: dur, zonePulseIntervalSec: 0.5, enemyAspdBuff: bb(skill, 'attack_speed', 0), enemyDodgePhys: bb(skill, 'prob', 0), once: true, silencedKeepsBarrelUntilUnsilencedAttack: true },
        assumptions: ['barrel radius 1.5 is engine [ASSUMED] (BARREL_RADIUS, no bb key)'],
        bbKeysUsed: ['blockee_atk_scale', 'fixed_duration', 'attack_speed', 'prob'],
        notes: '咸鳞汁推荐者【桶爆】：首次普攻×blockee_atk_scale(2.8)物理；产生持续30s半径1.5的桶区，每0.5s给其他敌人攻速+100、物理闪避80%。',
      });
    },
  },

  Roar: {
    status: 'exact',
    engine: [{ file: FLY, lines: [131, 140], fn: 'kitRoar' }],
    resolve(skill) {
      const dur = bb(skill, 'duration', 0);
      const aspd = bb(skill, 'attack_speed', 0);
      return R({
        category: 'debuff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['wholeField', 'nonFlyingAllies'],
        silenceable: true,
        control: { attackSpeed: { value: aspd, duration: dur } },
        special: { attackSpeed: aspd, durationSec: dur, wholeField: true, excludesFlyingAllies: true, noDamage: true },
        bbKeysUsed: ['duration', 'attack_speed'],
        notes: '“萨科塔昂首”【祈祷邀约】：全场非飞行我方攻速-30、持续15s；可沉默。',
      });
    },
  },

  ForeverEnhance: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [468, 477], fn: 'faceCrshd enemy_10087_hlchgr' }],
    resolve(skill, ctx) {
      const interval = talentBb(ctx, 'SkillTrigger.interval', 6);
      return R({
        category: 'buff',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['periodicSelfBuff', 'stacking'],
        silenceable: false,
        special: { intervalSec: interval, maxStacks: 5, atkPctPerStack: bb(skill, 'atk_add', 0), moveFlatPerStack: bb(skill, 'move_speed_add', 0), moveFlatIsRelativeToBase: true, persistent: true, actualSpNotUsed: true },
        bbKeysUsed: ['move_speed_add', 'atk_add'],
        notes: '圣堂剑士：每6s（天赋 SkillTrigger.interval）获得1层永久增强，最多5层；每层 atkPct+0.2、移速+0.2×base。skill.spCost 不参与触发。',
      });
    },
  },

  SwitchModeTrigger: {
    status: 'exact',
    engine: [{ file: SPEC, lines: [486, 501], fn: 'faceCrshd enemy_10116_ymgtop' }],
    resolve(skill, ctx) {
      const dur = talentBb(ctx, 'EndRotate.rotate_duration', 0);
      const iv = talentBb(ctx, 'RotateDamage.interval', 1);
      const radius = talentBb(ctx, 'RotateDamage.attack@range_radius', 1);
      const scale = talentBb(ctx, 'RotateDamage.attack@atk_scale', 1);
      const ticks = Math.max(0, Math.floor(dur / iv + 1e-9));
      return R({
        status: 'exact',
        perHitCoef: scale,
        hits: ticks,
        perTargetBurstCoef: scale * ticks,
        maxTargets: null,
        damageTypes: ['phys'],
        targetMode: ['selfRadius', 'channelPulse', 'noAirTargets', 'noNormalAttacks'],
        aoe: { shape: 'circle', radius, perHitCoef: scale, perTargetBurstCoef: scale * ticks, maxTargets: null, teamTotalCoef: null, note: '旋转持续旋转期间每 interval 秒对自身半径1内所有非飞行我方造成phys×1.2；不攻击空中单位。' },
        silenceable: true,
        overTime: true,
        special: { rotateDurationSec: dur, pulseIntervalSec: iv, radius, perTickPhysCoef: scale, ticks, silenceableStart: true, stopsOnStunSleepDisarm: true, noNormalAttackWhileSpinning: true, ignoresFlying: true },
        bbKeysUsed: [],
        talentKeysUsed: ['EndRotate.rotate_duration', 'RotateDamage.interval', 'RotateDamage.attack@range_radius', 'RotateDamage.attack@atk_scale'],
        notes: '水遁忍者【旋转】：每60s进入持续60s旋转（沉默可打断），每1s对半径1内非飞行我方phys×1.2；旋转中不普攻；眩晕/冻结/浮空/沉睡/缴械暂停伤害。',
      });
    },
  },

  switch: {
    status: 'exact',
    category: 'presentation',
    engine: [{ file: LEAD, lines: [843, 845], fn: 'kitElk', note: 'castSlot(ab.sk.switch) display only' }],
    resolve() {
      return R({
        category: 'presentation',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['displayOnly'],
        silenceable: false,
        special: { displayOnly: true, drivesCombat: false },
        notes: '拥霜羽兽 switch：仅 castSlot 客户端展示（失去卵形态），无直接战斗数值。',
      });
    },
  },

  '1': {
    status: 'exact',
    engine: [{ file: BOSS, lines: [196, 206], fn: 'ATTACK_SKILL_CLIP' }, { file: BOSS, lines: [445, 503], fn: 'kitHelm' }, { file: BOSS, lines: [563, 660], fn: 'kitBlade' }, { file: BOSS, lines: [661, 755], fn: 'kitGun' }, { file: BOSS, lines: [757, 882], fn: 'kitSpring' }, { file: BOSS, lines: [985, 1039], fn: 'kitPipe / kitString' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      if (key === 'enemy_9013_acstmk' || key === 'enemy_9013_acstmk_2') {
        return R({
          category: 'summon',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: 1,
          damageTypes: [],
          targetMode: ['highestAtkOperator', 'summonShell', 'attackTurn'],
          silenceable: false,
          special: { summonsShell: 'enemy_9016_acstmr', oneShellPerCast: false, oneShellPerCastNote: 'one shell per cast (PRTS correction; no second shell)', attackClipSec: 2.333, selectsHighestAtk: true, boss: true, attackTurn: true },
          notes: '假想敌：胄【灭顶之灾】：攻击回合内对攻击力最高的1名我方发射1枚刺胄之弹；伤害由刺胄之弹到达后的3x3眩晕+物理DoT结算。',
        });
      }
      if (key === 'enemy_9014_acstma' || key === 'enemy_9015_acstmb') {
        const stun = bb(skill, 'stun', 0);
        const dotDur = bb(skill, 'dot_duration', 0);
        const dot = bb(skill, 'dot_damage', 0);
        const hits = bb(skill, 'max_hit_cnt', 0);
        return R({
          category: 'special',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: ['phys'],
          targetMode: ['dive', 'landingStunDot', 'hitCountPhase'],
          silenceable: false,
          control: { stun: { duration: stun, onLanding: true } },
          special: { stunSec: stun, landingDoT: { damagePerSec: dot, type: 'phys', durationSec: dotDur, cannotDodge: true }, hitsToStunDown: hits, specialStunDurationSec: bb(skill, 'special_stun_duration', 0), damageTakenScaleDuringDown: bb(skill, 'damage_scale', 1), hoverInvulnerable: true, diveTargetsLowestAtk: true, attackClipSec: key === 'enemy_9014_acstma' ? 0 : 0, attackTurn: false, notADamageCast: true },
          bbKeysUsed: ['damage_scale', 'special_stun_duration', 'max_hit_cnt', 'stun', 'dot_duration', 'dot_damage'],
          notes: '“斩胄之剑”/“破胄之锤”技能1【掷剑/掷锤】：进入出击模式（非瞬间伤害）；到达目标格后3x3眩晕10s并每秒200物理DoT持续10s；累计15次受击进入瘫痪（21s/10s）。',
        });
      }
      if (key === 'enemy_9017_achunt' || key === 'enemy_9017_achunt_2') {
        const contactCoef = talentBb(ctx, '3.atk_scale', 1);
        return R({
          category: 'mobility',
          perHitCoef: contactCoef,
          hits: 1,
          perTargetBurstCoef: contactCoef,
          maxTargets: null,
          damageTypes: ['phys'],
          targetMode: ['chargeAtHighestDefGround', 'dash', 'contactDamage'],
          aoe: { shape: 'pathContactCircle', radius: 0.35, perHitCoef: contactCoef, perTargetBurstCoef: contactCoef, maxTargets: null, teamTotalCoef: null, note: '冲锋期间自身路过处0.35半径内每名我方各受1次 phys×3.atk_scale（每目标只结算一次）。' },
          silenceable: false,
          special: { dashDurationSec: talentBb(ctx, '3.duration', 0), chargeRadius: 0.35, contactDamageCoef: contactCoef, targetsHighestDefGroundAlly: true, eachAllyHitOnce: true, attackClipSec: 2.333, disarmsDuringCharge: true, movespeedBonus: talentBb(ctx, '3.move_speed', 0) },
          bbKeysUsed: [],
          talentKeysUsed: ['3.duration', '3.atk_scale', '3.move_speed'],
          notes: '假想敌：铳【最终之罚】：目标为防御最高的地面我方，冲锋期间自身攻速/移速加成，接触0.35半径内每名我方各受1次 phys×3.atk_scale（天赋值）；每目标1段。',
        });
      }
      if (key === 'enemy_9019_actrpb') {
        const times = bb(skill, 'times', 1);
        const ratio = bb(skill, 'ep_damage_ratio', 0);
        return R({
          category: 'element',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: times,
          damageTypes: [],
          targetMode: ['bouncingElement', 'nthAttack', 'singleTargetPerBounce'],
          silenceable: false,
          special: { attacksPerCast: num(skill.spCost, 0) + 1, bounces: times, element: 'erosion', elementRatio: ratio, bounceFalloff: 0.85, bounceRange: 2, elementOnlyNoHpDamage: true, sameTargetOncePerCast: true },
          bbKeysUsed: ['times', 'ep_damage_ratio'],
          notes: '“碎铳之簧”元素护盾形态技能1：每 spCost+1=5次攻击发射侵蚀元素弹，最多 times=4 次弹跳、每次×0.85衰减；只造成元素损伤，无HP伤害。',
        });
      }
      if (key === 'enemy_9020_actrpc') {
        const scale = bb(skill, 'atk_scale', 0);
        return R({
          perHitCoef: scale,
          hits: 10,
          perTargetBurstCoef: scale * 10,
          maxTargets: 1,
          damageTypes: ['phys'],
          targetMode: ['nthAttack', 'multiHit', 'singleTarget'],
          silenceable: false,
          special: { attacksPerCast: num(skill.spCost, 0) + 1, hitsPerCast: 10, comboHits: 10, perHitCoef: scale, attackClipSec: 3.333 },
          bbKeysUsed: ['atk_scale'],
          notes: '“碎铳之簧”频次护盾形态技能1【十连击】：每 spCost+1=3次攻击对当前目标连打10段、每段 phys×atk_scale(0.5)，单目标5.0×ATK。',
        });
      }
      if (key === 'enemy_9021_acduml' || key === 'enemy_9021_acduml_2') {
        const r = bb(skill, 'range_radius', 0);
        const ep = bb(skill, 'ep_damage_ratio', 0);
        return R({
          perHitCoef: 1,
          hits: 3,
          perTargetBurstCoef: 3,
          maxTargets: 1,
          damageTypes: ['arts'],
          targetMode: ['echoAnchoredAoe', 'multiStrike', 'attackTurn'],
          aoe: { shape: 'circle', radius: r, perHitCoef: 1, perTargetBurstCoef: 3, maxTargets: null, teamTotalCoef: null, note: '每次对每个暗形态余音位置半径 range_radius(0.8) 内所有我方 arts×ATK，共3段；每个余音3段。' },
          silenceable: false,
          special: { strikes: 3, strikeGapSec: 0.4, echoRadius: r, element: 'apoptosis', elementRatio: ep, perEcho: true, targetEchoForm: 'dark', attackClipSec: 4.167, attackTurn: true },
          bbKeysUsed: ['range_radius', 'ep_damage_ratio'],
          notes: '假想敌：管【裂管之奏】：对每个暗形态余音位置半径0.8内全体造成3段 arts×ATK，并附凋亡损伤×ep_damage_ratio；单目标3段（每个余音）。',
        });
      }
      if (key === 'enemy_9022_acdumm') {
        const r = bb(skill, 'range_radius', 0);
        const ep = bb(skill, 'ep_damage_ratio', 0);
        return R({
          perHitCoef: 1,
          hits: 1,
          perTargetBurstCoef: 1,
          maxTargets: null,
          damageTypes: ['arts'],
          targetMode: ['echoAnchoredAoe', 'formSwitch', 'attackTurn'],
          aoe: { shape: 'circle', radius: r, perHitCoef: 1, perTargetBurstCoef: 1, maxTargets: null, teamTotalCoef: null, note: '对每个金形态余音位置半径1.6内所有我方 arts×ATK，并把该余音转为暗形态。' },
          silenceable: false,
          special: { radius: r, strikESPerEcho: 1, element: 'apoptosis', elementRatio: ep, targetEchoForm: 'gold', turnsEchoDark: true, attackClipSec: 3.333, attackTurn: true },
          bbKeysUsed: ['range_radius', 'ep_damage_ratio'],
          notes: '假想敌：弦【断弦之奏】：对每个金形态余音位置半径1.6内全体 arts×ATK 并附凋亡损伤，随后余音转暗；单目标1段。',
        });
      }
      return UNKNOWN(`1: no enemy-specific resolver for ${key}`);
    },
  },

  '2': {
    status: 'exact',
    engine: [{ file: BOSS, lines: [477, 501], fn: 'kitHelm' }, { file: BOSS, lines: [736, 752], fn: 'kitGun' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      if (key === 'enemy_9013_acstmk' || key === 'enemy_9013_acstmk_2') {
        const ratio = bb(skill, 'hp_ratio', 0.02);
        return R({
          category: 'summon',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: [],
          targetMode: ['summonOnBranch', 'droneLink'],
          silenceable: false,
          special: { summonKeyFromBs: str(skill, 'enemy_key', 'enemy_1005_yokai'), branchId: str(skill, 'branch_id', 'boss_summon_enemy'), hpRatioLossPerDroneKilled: ratio, droneKilled: true, summonHpRatio: bb(skill, 'summon.hp_ratio', null), maxHpKeyIsNotRead: true, boss: true },
          bbKeysUsed: ['hp_ratio', 'max_hp', 'summon.hp_ratio'],
          notes: '假想敌：胄【死亡集群】：在分支路径召唤无人机；每架被击倒时首领损失 hp_ratio(2%) 最大生命（池），击杀者归属击杀干员；不直接伤害我方。',
        });
      }
      if (key === 'enemy_9017_achunt_2') {
        return R({
          category: 'summon',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: [],
          targetMode: ['supportBuff', 'dashEnemies'],
          silenceable: false,
          special: { dogDurationSec: bb(skill, 'dog_duration', 0), moveSpeed: bb(skill, 'move_speed', 0), makesSpringsDashAtGun: true, springsInvulnerableDuringDash: true, springsUnblockable: true, springsDisarmed: true, springsContactRadius: 0.35, springsContactCoef: 1, attackClipSec: 2.333, attackTurn: false },
          bbKeysUsed: ['dog_duration', 'move_speed'],
          notes: '假想敌：铳(隐秘核心)技能2【末日布道】：令全场碎铳之簧向自身追逐 dog_duration=5s、移速×(1+8)，期间无敌/不可阻挡/缴械；追逐中接触0.35半径每个我方各1次100%ATK物理（由碎铳之簧结算）。',
        });
      }
      return UNKNOWN(`2: no engine kit reads it for ${key}`);
    },
  },

  '3': {
    status: 'exact',
    engine: [{ file: BOSS, lines: [722, 735], fn: 'kitGun (hidden gun: s3 links)' }],
    resolve(skill, ctx) {
      const key = ctx.enemyKey;
      if (key === 'enemy_9017_achunt_2') {
        const value = bb(skill, 'value', 0);
        const iv = bb(skill, 'interval', 1);
        return R({
          category: 'dot',
          perHitCoef: null,
          hits: 0,
          perTargetBurstCoef: null,
          maxTargets: null,
          damageTypes: ['phys'],
          targetMode: ['lineBetweenGunAndSprings', 'periodic', 'ignoreSelect'],
          aoe: { shape: 'lineSegmentBetweenUnits', radius: 0.35, perHitCoef: null, perTargetBurstCoef: null, maxTargets: null, teamTotalCoef: null, note: '铳与其每个存活碎铳之簧连线（半宽0.35）上的所有我方每 interval 秒受固定 value 物理伤害。' },
          silenceable: false,
          special: { flatDamagePerTick: value, tickIntervalSec: iv, perLivingSpring: true, ignoreSelect: true, lineWidth: 0.35, fixedDamageNotAtkScaled: true, cooldownIsTimerNotCast: true },
          bbKeysUsed: ['value', 'interval'],
          notes: '假想敌：铳(隐秘核心)技能3【盲信之誓】：每条与存活碎铳之簧的连线（半宽0.35）上所有我方每秒受固定100物理（每簧独立），持续到簧被击毁。',
        });
      }
      return UNKNOWN(`3: no engine kit reads it for ${key}`);
    },
  },

  '0': {
    status: 'exact',
    engine: [{ file: REG, lines: [1345, 1379], fn: 'kitDsdivi' }],
    resolve(skill, ctx) {
      if (ctx.enemyKey !== 'enemy_1436_dsdivi' && ctx.enemyKey !== 'enemy_1436_dsdivi_2') return UNKNOWN(`0: no engine kit reads it for ${ctx.enemyKey}`);
      return R({
        category: 'summon',
        perHitCoef: null,
        hits: 0,
        perTargetBurstCoef: null,
        maxTargets: null,
        damageTypes: [],
        targetMode: ['selfSummon', 'triggeredOnDamage', 'belowHalfHp'],
        silenceable: true,
        special: { triggerHpBelowPct: talentBb(ctx, '0.hp_ratio', 0.5), offsetBound: bb(skill, 'offset_bound', 0.3), summonKey: str(skill, 'enemy_key', ctx.enemyKey), copyHpRatio: true, once: true, silentBlocksTrigger: true, noDirectDamage: true },
        bbKeysUsed: ['offset_bound'],
        talentKeysUsed: ['0.hp_ratio'],
        notes: '诡核集养者/异光体集养者【应激分裂】：受到伤害后若生命<50%（天赋0.hp_ratio）且未沉默，在自身地块±0.3偏移召唤1只同生命比例的复制体，仅一次；无直接伤害。',
      });
    },
  },
};

// Quintus's three forms use suffixed prefabKeys (TidewaterG1/G2, RockfallG1/G2, SummonTentacG1/G2) that share the
// same resolver; the resolver reads ctx.prefabKey to pick the stage-dependent target count / branch phase.
for (const base of ['Tidewater', 'Rockfall', 'SummonTentac']) {
  for (const suffix of ['G1', 'G2']) {
    if (!SKILL_REGISTRY[base + suffix]) SKILL_REGISTRY[base + suffix] = SKILL_REGISTRY[base];
  }
}

// Prefabs that exist in act3 autochess data but that no enemy kit in server/sim/content reads for the listed enemies
// (verified by searching ab.sk.<prefabKey> / ab.sk['<prefabKey>'] in server/sim/content/**). They stay explicitly
// UNKNOWN: the generator must not treat them as "no skill" or invent a multiplier from the name.
const UNIMPLEMENTED_PREFABS = {
  BornAnim: 'no enemy kit reads BornAnim (likely presentation/animation only); engine has no handler',
  Show: 'no enemy kit reads Show; engine has no handler',
  read: 'no enemy kit reads read; engine has no handler',
  BuildBridge: 'no enemy kit reads BuildBridge; the two bridge builders only receive kitStealth (bridges not modelled)',
  charge_gunctrl: 'no enemy kit reads charge_gunctrl; engine has no handler',
  Flame: 'no enemy kit reads Flame; engine has no handler',
  attackTwoTarget_enthu: 'no enemy kit reads the *_enthu variation (concert variation not modelled; only attackTwoTarget Default mode is used)',
  aoeAttack: 'no enemy kit reads aoeAttack for 残党/巫王乐团鼓手; engine has no handler',
  aoeAttack_enthu: 'no enemy kit reads aoeAttack_enthu; engine has no handler',
  WildCalling: 'no enemy kit reads WildCalling; engine has no handler',
  SummonBranchEnemy: 'no enemy kit reads SummonBranchEnemy for 后兽 (kitTail does not use it)',
  DyjswwSwitch: 'no enemy kit reads DyjswwSwitch; engine has no handler',
  CrossAttackMark: 'no enemy kit reads CrossAttackMark; display-only mark slot not implemented',
  CrossAttackMarkReborn: 'no enemy kit reads CrossAttackMarkReborn; display-only mark slot not implemented',
  Mark: 'no enemy kit reads Mark; engine has no handler',
  occupy: 'no enemy kit reads occupy; engine has no handler',
  cuttree: 'no enemy kit reads cuttree; engine has no handler',
  PowerAtk: 'kitEel charges through talent Charge.attack@* and never reads ab.sk.PowerAtk',
  Boom: 'no enemy kit reads Boom for 刺胄之弹 (kitShell reads talents killed.duration/value only)',
  ChangeToB: 'kitTranslator changes form from talent damage counters; it never reads ab.sk.ChangeToB',
  ChangeToC: 'kitTranslator changes form from talent damage counters; it never reads ab.sk.ChangeToC',
  ChangeToD: 'kitTranslator changes form from talent damage counters; it never reads ab.sk.ChangeToD',
  ThrowEnemy: 'no enemy kit reads ThrowEnemy (吉兆飞鳞 carrying needs a level checkpoint; not modelled)',
  onfire: 'no enemy kit reads onfire for 卷心籽 (kitIgnitable is talent-driven)',
  M1Start: 'no enemy kit reads M1Start; engine has no handler',
  EndAnim: 'no enemy kit reads EndAnim; engine has no handler',
  BeginAnim: 'no enemy kit reads BeginAnim; engine has no handler',
  Skill_2: 'no enemy kit reads Skill_2 for enemy_9012_acloon; engine has no handler',
  Devour: 'no enemy kit reads Devour; engine has no handler',
  Eat: 'no enemy kit reads Eat; engine has no handler',
  InitEat: 'no enemy kit reads InitEat; engine has no handler',
  Spawn: 'no enemy kit reads Spawn for enemy_10077_mpbarr; engine has no handler',
  Sk1: 'no enemy kit reads Sk1 for enemy_9026_acltm; engine has no handler',
  Attract: 'no enemy kit reads Attract for enemy_9024_acsgnt; engine has no handler',
  Switch2Snowy: 'no enemy kit reads Switch2Snowy for enemy_9024_acsgnt; engine has no handler',
  Switch2Giant: 'no enemy kit reads Switch2Giant for enemy_9024_acsgnt; engine has no handler',
  SkyProjectile: 'no enemy kit reads SkyProjectile for enemy_10123_uareap; engine has no handler',
  '5': 'no enemy kit reads numeric prefab 5; engine has no handler',
};
for (const [key, reason] of Object.entries(UNIMPLEMENTED_PREFABS)) {
  if (!SKILL_REGISTRY[key]) {
    SKILL_REGISTRY[key] = {
      status: 'unknown',
      engine: [],
      resolve: () => UNKNOWN(reason),
    };
  }
}

Object.freeze(SKILL_REGISTRY);
for (const entry of Object.values(SKILL_REGISTRY)) Object.freeze(entry);

export default SKILL_REGISTRY;
