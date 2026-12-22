// Static, auditable semantics registry for the deterministic map quantifier.
//
// It maps the special-mechanism names that appear in data/versions/act3autochess-v3_1_1/stages.json and the tile
// glyphs / device roles the battle sim actually reads to the deterministic engine implementation that gives them
// meaning. Every entry names its data field, engine source (file + 1-based inclusive line range + function/comment)
// and the engine defaults used when a stage/device omits a blackboard value. No clocks, randomness, I/O or imports.
//
// Sources used here:
//   server/sim/grid.js                 tile legend -> height/build/pass/terrain (DEFAULT_LEGEND / TERRAIN_BY_KEY)
//   server/sim/content/devices.js      terrain + blower runtime semantics, stage.special readers, engine defaults
//   server/match/board.js              deployment legality classes and device effects (crate/platform/mound/...)
//   server/sim/groundPaths.js          groundPaths / groundPathsWithDevices build-time paths and deployTiles lists

const num = (v, d) => {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v)) return +v;
  return d;
};
/** devices.js aspdOf: |v| < 1 is a fraction ×100 ASPD, otherwise a flat value. */
const aspdOf = (v) => (Math.abs(v) < 1 ? v * 100 : v);

const DEVICES = 'server/sim/content/devices.js';
const GRID = 'server/sim/grid.js';
const BOARD = 'server/match/board.js';
const GPATHS = 'server/sim/groundPaths.js';

/** Count tiles in a stage (whole 19x21 map) whose legend entry carries terrain/special `name`. */
function countTerrain(stage, name) {
  let n = 0;
  for (const line of stage.rows || []) {
    for (const g of String(line)) {
      const t = stage.tiles && stage.tiles[g];
      if (!t) continue;
      const terrain = t.special || TERRAIN_BY_TILE_KEY[t.tileKey] || null;
      if (terrain === name) n += 1;
    }
  }
  return n;
}
function deviceList(stage) {
  return (stage.devices || []).filter((d) => d && d.active !== false && !d.hidden);
}

const TERRAIN_BY_TILE_KEY = {
  tile_mire: 'mire',
  tile_smog: 'smog',
  tile_deepsea: 'deepsea',
  tile_deepwater: 'deepsea',
  tile_infection: 'infection',
  tile_speedup: 'speedup',
  tile_duel_grassland: 'duelGrass',
};

/**
 * special mechanisms present in stages.json `special` and/or terrain tiles.
 * read(stage) returns the effective parameters (data value wins; engine default when the block is absent) or null
 * when the mechanism is absent from the stage.
 */
export const SPECIAL_MECHANISMS = {
  mire: {
    kind: 'terrain',
    dataKey: 'mire',
    tileKeys: ['tile_mire'],
    glyphs: ['m'],
    description: '沼泽：站在其上的我方与地面敌人每次触发陷入沼泽；敌人每层 ASPD −5% 且移速 ×(1−0.05×层)，重量≥3 时每跳+2层，最多10层；我方只吃 ASPD 部分；离开清除。',
    engine: [
      { file: DEVICES, lines: [12, 15], fn: 'header: mire' },
      { file: DEVICES, lines: [309, 320], fn: 'initStage: st.mire from stage.special.mire / device skill bb / RESEARCH.mire' },
      { file: DEVICES, lines: [436, 456], fn: 'tickMire: 1 trigger on entering then every intervalSec; 2 layers at massLevel >= heavyWeight' },
      { file: GRID, lines: [87, 87], fn: 'DEFAULT_LEGEND m: tile_mire, terrain mire' },
    ],
    defaults: { intervalSec: 1, aspdPerStack: -0.05, moveMulPerStack: -0.05, maxStacks: 10, heavyWeight: 3 },
    read(stage) {
      const sp = stage.special && stage.special.mire;
      if (!sp && countTerrain(stage, 'mire') === 0) return null;
      const v = (k, d) => num(sp && sp[k], d);
      const aspdRaw = v('aspdPerStack', this.defaults.aspdPerStack);
      return {
        present: true,
        paramsSource: sp ? 'stage.special.mire' : 'engine-default (tiles present without stage.special.mire)',
        intervalSec: v('intervalSec', this.defaults.intervalSec),
        aspdPerStack: aspdRaw,
        aspdFlatPerStack: aspdOf(aspdRaw),
        moveMulPerStack: v('moveMulPerStack', this.defaults.moveMulPerStack),
        maxStacks: Math.max(1, Math.floor(v('maxStacks', this.defaults.maxStacks))),
        heavyWeight: v('heavyWeight', this.defaults.heavyWeight),
        heavyLayers: 2,
        clearedOnLeave: sp ? sp.clearedOnLeave !== false : true,
        affects: ['allies', 'groundEnemies'],
        tileRule: 'glyph m -> tile_mire; ground terrain ignored by flying/hidden units (terrainFor)',
      };
    },
  },
  infection: {
    kind: 'terrain',
    dataKey: 'infection',
    tileKeys: ['tile_infection'],
    glyphs: ['i'],
    description: '活性源石：站在其上的我方与经过的地面敌人持续获得持续 duration 秒的效果——每秒 true damage、ATK +atk×ATK、ASPD +attack_speed；离开后对敌人仍保留到时间结束；同名只刷新时间。格子在关卡中始终开启。',
    engine: [
      { file: DEVICES, lines: [20, 22], fn: 'header: infection 活性源石' },
      { file: DEVICES, lines: [328, 337], fn: 'initStage: st.infection from stage.special.infection.bb / RESEARCH.infection' },
      { file: GRID, lines: [90, 90], fn: 'DEFAULT_LEGEND i: tile_infection, terrain infection' },
      { file: DEVICES, lines: [414, 434], fn: 'touchInfection: timed effect, true damage per second tagged terrain; refreshes duration' },
    ],
    defaults: { damage: 70, atk: 0.2, attack_speed: 20, duration: 300 },
    read(stage) {
      const sp = stage.special && stage.special.infection;
      const bb = sp && sp.bb ? sp.bb : sp || null;
      if (!bb && countTerrain(stage, 'infection') === 0) return null;
      const v = (k, d) => num(bb && bb[k], d);
      const aspdRaw = v('attack_speed', this.defaults.attack_speed);
      return {
        present: true,
        paramsSource: bb ? 'stage.special.infection.bb' : 'engine-default (tiles present without stage.special.infection.bb)',
        damagePerSec: v('damage', this.defaults.damage),
        damageType: 'true',
        atk: v('atk', this.defaults.atk),
        attackSpeed: aspdRaw,
        aspdFlat: aspdOf(aspdRaw),
        durationSec: v('duration', this.defaults.duration),
        affects: ['allies', 'groundEnemies'],
        persistsAfterLeavingForEnemies: true,
        tileRule: 'glyph i -> tile_infection; grid terrain infection',
      };
    },
  },
  speedup: {
    kind: 'terrain',
    dataKey: 'speedup',
    tileKeys: ['tile_speedup'],
    glyphs: ['z'],
    description: '加速地块：站在其上的我方地面单位（PIONEER/WARRIOR/TANK/SNIPER/CASTER/MEDIC/SUPPORT/SPECIAL/TOKEN）攻速 +attack_speed；地面敌人移速 ×move_speed；飞行单位跳过；同一单位不叠加；离开后子效果保留到重生/离场。',
    engine: [
      { file: DEVICES, lines: [23, 27], fn: 'header: 加速 z' },
      { file: DEVICES, lines: [65, 66], fn: 'SPEEDUP_PROFESSIONS' },
      { file: DEVICES, lines: [338, 340], fn: 'initStage: st.speedup from stage.special.speedup (fallbacks 25 / 1.5)' },
      { file: DEVICES, lines: [375, 386], fn: 'grantSpeedup: enemy moveMul; listed allied professions aspd' },
      { file: GRID, lines: [91, 94], fn: 'DEFAULT_LEGEND z: tile_speedup, terrain speedup' },
    ],
    defaults: { attack_speed: 25, move_speed: 1.5 },
    read(stage) {
      const sp = stage.special && stage.special.speedup;
      if (!sp && countTerrain(stage, 'speedup') === 0) return null;
      const v = (k, d) => num(sp && sp[k], d);
      const aspdRaw = v('attack_speed', this.defaults.attack_speed);
      return {
        present: true,
        paramsSource: sp ? 'stage.special.speedup' : 'engine-default (tiles present without stage.special.speedup)',
        attackSpeed: aspdRaw,
        aspdFlat: aspdOf(aspdRaw),
        moveMul: v('move_speed', this.defaults.move_speed),
        allyProfessions: ['PIONEER', 'WARRIOR', 'TANK', 'SNIPER', 'CASTER', 'MEDIC', 'SUPPORT', 'SPECIAL', 'TOKEN'],
        affects: ['alliedGroundUnits', 'groundEnemies'],
        flyersSkip: true,
        persistentAfterLeaving: true,
        tileRule: 'glyph z -> tile_speedup; grid terrain speedup',
      };
    },
  },
  duelGrass: {
    kind: 'terrain',
    dataKey: 'duelGrass',
    tileKeys: ['tile_duel_grassland'],
    glyphs: ['w'],
    description: '隐匿草丛：站在其上的双方地面单位获得隐匿；敌人被阻挡期间隐匿被压制，解除后按 stage.special.duelGrass.enemyStealthRestoreSec 恢复（本版为0即立即）；离开清除。',
    engine: [
      { file: DEVICES, lines: [31, 33], fn: 'header: 隐匿 w' },
      { file: DEVICES, lines: [341, 343], fn: 'initStage: st.duelGrass from stage.special.duelGrass' },
      { file: DEVICES, lines: [404, 406], fn: 'enterTerrain duelGrass: stealth buff with stealthRestore' },
      { file: GRID, lines: [93, 95], fn: 'DEFAULT_LEGEND w: tile_duel_grassland, terrain duelGrass' },
    ],
    defaults: { enemyStealthRestoreSec: 0 },
    read(stage) {
      const sp = stage.special && stage.special.duelGrass;
      if (!sp && countTerrain(stage, 'duelGrass') === 0) return null;
      return {
        present: true,
        paramsSource: sp ? 'stage.special.duelGrass' : 'engine-default (tiles present without stage.special.duelGrass)',
        rule: (sp && sp.rule) || 'groundUnitsGainStealth',
        clearedOnLeave: sp ? sp.clearedOnLeave !== false : true,
        enemyStealthRestoreSec: num(sp && sp.enemyStealthRestoreSec, this.defaults.enemyStealthRestoreSec),
        affects: ['alliedGroundUnits', 'groundEnemies'],
        tileRule: 'glyph w -> tile_duel_grassland; grid terrain duelGrass',
      };
    },
  },
  // Registered for completeness (grid.js recognises these terrains); no active act3autochess-v3_1_1 stage uses them.
  smog: {
    kind: 'terrain',
    dataKey: 'smog',
    tileKeys: ['tile_smog'],
    glyphs: ['g'],
    description: '烟雾：其上的我方不能被敌方远程攻击选中（隐匿 flag；阻挡者仍可攻击，自制投石机除外）；只帮助我方。',
    engine: [
      { file: DEVICES, lines: [16, 17], fn: 'header: 烟雾 g' },
      { file: DEVICES, lines: [403, 403], fn: 'enterTerrain smog: stealth flag' },
      { file: GRID, lines: [88, 88], fn: 'DEFAULT_LEGEND g: tile_smog, terrain smog' },
    ],
    defaults: {},
    read(stage) {
      if (countTerrain(stage, 'smog') === 0) return null;
      return { present: true, paramsSource: 'engine-rule (no stage.special block)', affects: ['allies'], tileRule: 'glyph g -> tile_smog' };
    },
  },
  deepsea: {
    kind: 'terrain',
    dataKey: 'deepsea',
    tileKeys: ['tile_deepsea', 'tile_deepwater'],
    glyphs: ['d'],
    description: '深水区：地面敌人每秒受到 sea_drown[enemy].damage 无来源 true 持续伤害，ASPD +attack_speed、移速 ×move_speed；我方不触发；飞行单位跳过；引擎部署层拒绝部署（DEPLOY_REFUSED_TILES）。',
    engine: [
      { file: DEVICES, lines: [18, 19], fn: 'header: 深水 d' },
      { file: DEVICES, lines: [322, 327], fn: 'initStage: st.deepsea from stage.special.deepsea.bb / RESEARCH.deepsea' },
      { file: DEVICES, lines: [407, 410], fn: 'enterTerrain deepsea: enemy-only dot and mods' },
      { file: GRID, lines: [99, 105], fn: 'DEPLOY_REFUSED_TILES tile_deepsea' },
      { file: GRID, lines: [89, 89], fn: 'DEFAULT_LEGEND d: tile_deepsea, terrain deepsea' },
    ],
    defaults: { 'sea_drown[enemy].damage': 40, 'sea_drown[enemy].attack_speed': -0.6, 'sea_drown[enemy].move_speed': 0.6 },
    read(stage) {
      if (countTerrain(stage, 'deepsea') === 0) return null;
      const sp = stage.special && stage.special.deepsea;
      const bb = sp && sp.bb ? sp.bb : sp || {};
      const v = (k, d) => num(bb && bb[k], d);
      const aspdRaw = v('sea_drown[enemy].attack_speed', this.defaults['sea_drown[enemy].attack_speed']);
      return {
        present: true,
        paramsSource: bb && Object.keys(bb).length ? 'stage.special.deepsea.bb' : 'engine-default',
        damagePerSec: v('sea_drown[enemy].damage', this.defaults['sea_drown[enemy].damage']),
        damageType: 'true',
        attackSpeed: aspdRaw,
        aspdFlat: aspdOf(aspdRaw),
        moveMul: v('sea_drown[enemy].move_speed', this.defaults['sea_drown[enemy].move_speed']),
        affects: ['groundEnemies'],
        deployRefused: true,
        tileRule: 'glyph d -> tile_deepsea / tile_deepwater',
      };
    },
  },
  blower: {
    kind: 'deviceMechanic',
    dataKey: 'blower',
    tileKeys: [],
    glyphs: [],
    deviceRole: 'blower',
    description: '气流发生装置：对 rangeTiles 覆盖的格子，我方朝向与气流同向/反向/垂直分别获得 ATK +equal/opposite/vertical；敌人移动方向与气流同向/反向获得移速 ×(1+equal/opposite)；垂直无修正；装置可被 deviceOverrides 关闭。',
    engine: [
      { file: DEVICES, lines: [8, 11], fn: 'header: 气流 blower' },
      { file: DEVICES, lines: [344, 358], fn: 'initStage: flow map from active blower devices, rangeTiles and dir' },
      { file: DEVICES, lines: [458, 513], fn: 'airflowRelation / tickAirflowAlly / tickAirflowEnemy' },
    ],
    defaults: {
      'blower_s_character[equal].atk': 0.3,
      'blower_s_character[vertical].atk': 0,
      'blower_s_character[opposite].atk': -0.3,
      'blower_s_enemy[equal].move_speed': 0.5,
      'blower_s_enemy[opposite].move_speed': -0.5,
    },
    read(stage) {
      const active = deviceList(stage).filter((d) => d.role === 'blower');
      const sp = stage.special && stage.special.blower;
      if (!active.length && !sp) return null;
      const bb = (sp && sp.bb && Object.keys(sp.bb).length ? sp.bb : null)
        || (active[0] && active[0].skill && active[0].skill.bb) || {};
      const keys = ['blower_s_character[equal].atk', 'blower_s_character[vertical].atk', 'blower_s_character[opposite].atk', 'blower_s_enemy[equal].move_speed', 'blower_s_enemy[opposite].move_speed'];
      const out = {};
      for (const k of keys) out[k] = num(bb[k], this.defaults[k]);
      const dirs = [...new Set(active.map((d) => String(d.dir || 'UP').toUpperCase()))].sort();
      const rangeTiles = active.flatMap((d) => Array.isArray(d.rangeTiles) ? d.rangeTiles : []);
      return {
        present: true,
        paramsSource: sp && sp.bb && Object.keys(sp.bb).length ? 'stage.special.blower.bb' : 'device.skill.bb',
        deviceCount: active.length,
        directions: dirs,
        rangeTileCount: rangeTiles.length,
        ...out,
        affects: ['allies', 'groundEnemies'],
        verticalForEnemies: 'no effect',
      };
    },
  },
};

/** Device roles the engine knows how to treat in the stage data. Unknown roles are reported, never guessed. */
export const DEVICE_ROLES = {
  crate: {
    description: '阻隔工事：阻挡敌人，敌人攻击破坏；active 时移除该格部署资格（OBSTACLE_ROLES）。',
    deployEffect: 'removesDeployable',
    engine: [{ file: BOARD, lines: [59, 59], fn: 'OBSTACLE_ROLES = crate, mound' }, { file: BOARD, lines: [121, 133], fn: 'buildDeployMap device handling' }, { file: DEVICES, lines: [5, 6], fn: 'header: crate destroys after attack interval' }],
  },
  platform: {
    description: '射击台/高台装置：active 时把该格设为 ranged-only（PLATFORM_ROLES）；默认单位不可站，地图卡可开关。',
    deployEffect: 'rangedOnly',
    engine: [{ file: BOARD, lines: [60, 60], fn: 'PLATFORM_ROLES' }, { file: BOARD, lines: [121, 133], fn: 'buildDeployMap: platform -> ranged' }],
  },
  mound: {
    description: '土堆/高台障碍：active 时移除该格部署资格（OBSTACLE_ROLES，elevates operators per devices header）。',
    deployEffect: 'removesDeployable',
    engine: [{ file: BOARD, lines: [59, 59], fn: 'OBSTACLE_ROLES' }, { file: DEVICES, lines: [3, 4], fn: 'header: mound obstacle + elevation' }],
  },
  waterPlatform: {
    description: '特制水上平台（本版无活跃 stage 使用）：active 时该格可部署任意单位（melee class）。',
    deployEffect: 'melee',
    engine: [{ file: BOARD, lines: [61, 62], fn: 'WATER_PLATFORM_ROLES' }, { file: BOARD, lines: [121, 133], fn: 'buildDeployMap: waterPlatform -> melee' }],
  },
  blower: {
    description: '气流发生装置：见 SPECIAL_MECHANISMS.blower；覆盖其 rangeTiles，按 dir 决定气流方向。',
    deployEffect: 'none',
    engine: [{ file: DEVICES, lines: [344, 358], fn: 'initStage blower flow' }],
  },
  mireController: {
    description: '沼泽控制器（装置）：stage.special.mire 缺省时其 skill.bb 提供 mire 参数（本版 m06 stage.special 已给全，故仅作来源）。',
    deployEffect: 'none',
    engine: [{ file: DEVICES, lines: [308, 320], fn: 'devSkill(mireController) fallback for st.mire' }],
  },
  coldWind: {
    description: '盟约寒风装置（谢拉格 bond 相关）：由 bond helper 驱动，不是静态地形；不改变部署资格。',
    deployEffect: 'none',
    engine: [{ file: DEVICES, lines: [37, 37], fn: 'header: 盟约寒风 startColdWind / kjeragColdWind' }],
  },
  cannon: {
    description: '盐坨子炮（规程 trap_196_cnnon）：stage 上方的独立装置，每 6SP×char_skill_cd_mul 秒发射；不占 layout 36 格（位置行 13+），不影响 tile 部署语义。',
    deployEffect: 'none',
    engine: [{ file: DEVICES, lines: [28, 30], fn: 'header: 盐坨子炮' }],
  },
};

/** tile keys the active act3autochess-v3_1_1 stages use, with the engine height/build/passage meaning. */
export const KNOWN_TILE_KEYS = Object.freeze({
  tile_forbidden: { height: 'HIGH', build: 'NONE', pass: 'NONE/FLY', note: '边界/不可站立' },
  tile_achand: { height: 'HIGH', build: 'NONE', pass: 'FLY_ONLY', note: '高台/手牌装饰位' },
  tile_acbag: { height: 'HIGH', build: 'ALL', pass: 'FLY_ONLY', note: '高台可部署位' },
  tile_end: { height: 'LOW', build: 'NONE', pass: 'ALL', special: 'end', note: '我方终点/目标点' },
  tile_start: { height: 'LOW', build: 'NONE', pass: 'ALL', special: 'start', note: '敌人出生点' },
  tile_telin: { height: 'LOW', build: 'NONE', pass: 'ALL', special: 'telin', note: '传送入口' },
  tile_telout: { height: 'LOW', build: 'NONE', pass: 'ALL', special: 'telout', note: '传送出口' },
  tile_road: { height: 'LOW', build: 'ALL', pass: 'ALL', note: '道路，可部署' },
  tile_fence_bound: { height: 'LOW', build: 'ALL', pass: 'FLY_ONLY', note: '围栏，地面不可通行' },
  tile_floor: { height: 'LOW', build: 'NONE', pass: 'ALL', note: '地板，可通行但不可部署' },
  tile_wall: { height: 'HIGH', build: 'RANGED', pass: 'FLY_ONLY', note: '高墙/高台，可远程部署' },
  tile_mire: { height: 'LOW', build: 'ALL', pass: 'ALL', terrain: 'mire' },
  tile_infection: { height: 'LOW', build: 'ALL', pass: 'ALL', terrain: 'infection' },
  tile_speedup: { height: 'LOW', build: 'ALL', pass: 'ALL', terrain: 'speedup' },
  tile_duel_grassland: { height: 'LOW', build: 'ALL', pass: 'ALL', terrain: 'duelGrass' },
  tile_smog: { height: 'LOW', build: 'ALL', pass: 'ALL', terrain: 'smog' },
  tile_deepsea: { height: 'LOW', build: 'NONE', pass: 'ALL', terrain: 'deepsea', note: 'DEPLOY_REFUSED_TILES' },
  tile_deepwater: { height: 'LOW', build: 'NONE', pass: 'ALL', terrain: 'deepsea', note: 'DEPLOY_REFUSED_TILES' },
});

export const TILE_SPECIAL_KEYS = Object.freeze(['start', 'end', 'telin', 'telout']);
export const TERRAIN_KEY_BY_SPECIAL = Object.freeze({ mire: 'mire', infection: 'infection', speedup: 'speedup', duelGrass: 'duelGrass', smog: 'smog', deepsea: 'deepsea' });

export { aspdOf, TERRAIN_BY_TILE_KEY };
export default { SPECIAL_MECHANISMS, DEVICE_ROLES, KNOWN_TILE_KEYS, TILE_SPECIAL_KEYS, TERRAIN_BY_TILE_KEY };
