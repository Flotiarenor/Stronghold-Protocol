// Assertions for the deterministic map quantifier.
// Run: node --test tools/ai/rl/layout_min/map_quantify.selftest.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  buildMapReport, buildStageReport, buildWaveReport, buildWaveOverlay, routePathForStage,
  normalizeRouteSummary, layoutCells, generate, readData, LAYOUT_DOMAIN, REPORT_PATH,
} from './map_quantify.mjs';

const data = readData();
const report = buildMapReport(data);
const activeIds = report.phase.activeStageIds;
const stage = (id) => report.stages[id];
const wave = (id) => report.waves[id];
const pos = (id, flag) => stage(id).tiles.filter((t) => t.flags[flag]).map((t) => `${t.row},${t.col}`);
const approx = (a, b, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

test('current phase (act3autochess@V3_1_1) exposes the 10 active stages including every special stage and m06', () => {
  assert.equal(report.schemaVersion, 'map-quantification-v1');
  assert.equal(report.version.id, 'act3autochess@V3_1_1');
  assert.equal(report.phase.season, 'act3autochess');
  assert.equal(report.phase.includesM06, true);
  assert.deepEqual(report.phase.activeStageIds, [
    'act3autochess_m01', 'act3autochess_m02', 'act3autochess_m03', 'act3autochess_m04', 'act3autochess_m05',
    'act3autochess_m06', 'act3autochess_m09', 'act3autochess_m10', 'act3autochess_m11', 'act3autochess_m12',
  ]);
  assert.deepEqual(report.phase.availableStageIds, report.phase.activeStageIds);
  assert.deepEqual(report.phase.inactiveStageIds.sort(), ['act3autochess_escaped_multi', 'act3autochess_escaped_single']);
  for (const id of ['act3autochess_m04', 'act3autochess_m05', 'act3autochess_m06', 'act3autochess_m09', 'act3autochess_m12']) {
    assert.ok(report.phase.availableStageIds.includes(id), `${id} must be in the current available set`);
  }
  assert.equal(report.coverage.stages.total, 12);
  assert.equal(report.coverage.stages.active, 10);
  assert.equal(report.coverage.stages.inactive, 2);
  assert.equal(report.coverage.stages.inScopeAvailable, 10);
  // m06 is offered by all in-scope modes at NORMAL/HARD/ABYSS levels (single_5..20 + multi normal/hard/abyss)
  assert.ok(stage('act3autochess_m06').inScopeModes.includes('mode_single_13'));
  assert.ok(stage('act3autochess_m06').inScopeModes.includes('mode_multi_normal'));
  assert.equal(stage('act3autochess_m01').modes.includes('mode_training_2'), true);
  assert.ok(report.coverage.stages.specialFlagStages.mire.includes('act3autochess_m06'));
});

test('every active stage has 36 stable layout tiles with coordinates rows 9..12 x cols 2..10', () => {
  const expected = [];
  for (let r = 9; r <= 12; r++) for (let c = 2; c <= 10; c++) expected.push([r, c]);
  assert.equal(expected.length, 36);
  assert.equal(layoutCells().length, 36);
  assert.deepEqual(LAYOUT_DOMAIN, { r0: 9, r1: 12, c0: 2, c1: 10, rows: 4, cols: 9, count: 36 });
  assert.equal(report.coverage.tiles.stagesWith36Tiles, 10);
  assert.equal(report.coverage.tiles.layoutTileVectors, 360);
  for (const id of activeIds) {
    const s = stage(id);
    assert.equal(s.active, true);
    assert.equal(s.size.rows, 19);
    assert.equal(s.size.cols, 21);
    assert.equal(s.tiles.length, 36, `${id} must have exactly 36 layout tiles`);
    const keys = new Set();
    let i = 0;
    for (let r = 9; r <= 12; r++) for (let c = 2; c <= 10; c++) {
      const t = s.tiles[i++];
      assert.equal(t.row, r);
      assert.equal(t.col, c);
      assert.equal(t.key, `${r},${c}`);
      keys.add(t.key);
      assert.ok(t.tileKey, `${id} ${r},${c} tileKey`);
      assert.ok(['LOW', 'HIGH'].includes(t.height));
      assert.ok(['ALL', 'NONE', 'MELEE', 'RANGED'].includes(t.buildable));
      assert.ok(['ALL', 'FLY', 'NONE', 'FLY_ONLY'].includes(t.passable));
      assert.equal(typeof t.deployClass, 'string');
      assert.ok(['melee', 'ranged', 'none'].includes(t.deployClass));
      assert.equal(t.rangedDeployable, t.deployClass !== 'none');
      assert.equal(t.meleeDeployable, t.deployClass === 'melee');
      assert.ok(t.flags && typeof t.flags === 'object');
      assert.ok(t.routeExposure && t.reference, `${id} ${t.key} exposure`);
    }
    assert.equal(keys.size, 36);
    // deploy lists match the authoritative stage.deployTiles.normal lists (subset of layout)
    const meleeFromTiles = s.tiles.filter((t) => t.meleeDeployable).map((t) => t.key).sort();
    assert.deepEqual(meleeFromTiles, [...s.deploy.layout.meleeTiles].sort());
    const rangedOnlyFromTiles = s.tiles.filter((t) => t.rangedOnly).map((t) => t.key).sort();
    assert.deepEqual(rangedOnlyFromTiles, [...s.deploy.layout.rangedOnlyTiles].sort());
  }
});

test('m04 infection / m05 blower / m06 mire / m09 duelGrass / m12 speedup flags, parameters and tile positions come from data+engine', () => {
  // --- m04 infection (stage.special.infection.bb; devices.js touchInfection)
  const m04 = stage('act3autochess_m04');
  assert.deepEqual(m04.specialFlags, ['infection']);
  assert.deepEqual(m04.specialParams.infection, {
    present: true, paramsSource: 'stage.special.infection.bb', damagePerSec: 70, damageType: 'true', atk: 0.2,
    attackSpeed: 20, aspdFlat: 20, durationSec: 300, affects: ['allies', 'groundEnemies'],
    persistsAfterLeavingForEnemies: true, tileRule: 'glyph i -> tile_infection; grid terrain infection',
  });
  assert.deepEqual(pos('act3autochess_m04', 'infection'), ['10,6', '11,6']);
  assert.deepEqual(m04.specialTileCounts.layout, { end: 1, start: 2, infection: 2 });
  assert.equal(m04.specialTileCounts.whole.infection, 8);
  assert.equal(m04.tiles.find((t) => t.key === '10,6').terrain, 'infection');
  assert.equal(m04.tiles.find((t) => t.key === '10,6').special, 'infection');

  // --- m05 blower (8 active devices; stage.special.blower.bb; devices.js initStage/tickAirflow)
  const m05 = stage('act3autochess_m05');
  assert.deepEqual(m05.specialFlags, ['blower']);
  const bl = m05.specialParams.blower;
  assert.equal(bl.present, true);
  assert.equal(bl.paramsSource, 'stage.special.blower.bb');
  assert.equal(bl.deviceCount, 8);
  assert.deepEqual(bl.directions, ['DOWN']);
  assert.equal(bl['blower_s_character[equal].atk'], 0.3);
  assert.equal(bl['blower_s_character[vertical].atk'], 0);
  assert.equal(bl['blower_s_character[opposite].atk'], -0.3);
  assert.equal(bl['blower_s_enemy[equal].move_speed'], 0.5);
  assert.equal(bl['blower_s_enemy[opposite].move_speed'], -0.5);
  assert.equal(bl.rangeTileCount, 32);
  assert.equal(m05.devices.byRole.blower.total, 8);
  assert.equal(m05.devices.byRole.blower.active, 8);
  assert.deepEqual(pos('act3autochess_m05', 'blower'), ['10,5', '10,9', '11,5', '11,9', '12,5', '12,9']);
  assert.equal(m05.specialTileCounts.layout.blower, 6);
  assert.equal(m05.specialTileCounts.whole.blower, 32);
  const bt = m05.tiles.find((t) => t.key === '11,5');
  assert.deepEqual(bt.blower.dirs, ['DOWN']);
  assert.deepEqual(bt.blower.atkByRelation, { equal: 0.3, opposite: -0.3, vertical: 0 });
  assert.deepEqual(bt.blower.moveMulByRelation, { equal: 1.5, opposite: 0.5, vertical: 1 });
  assert.equal(m05.tiles.find((t) => t.key === '10,4').flags.blower, false);
  assert.equal(m05.tiles.find((t) => t.key === '10,4').rangedOnly, true);

  // --- m06 mire (stage.special.mire; devices.js tickMire)
  const m06 = stage('act3autochess_m06');
  assert.deepEqual(m06.specialFlags, ['mire']);
  assert.deepEqual(m06.specialParams.mire, {
    present: true, paramsSource: 'stage.special.mire', intervalSec: 1, aspdPerStack: -0.05, aspdFlatPerStack: -5,
    moveMulPerStack: -0.05, maxStacks: 10, heavyWeight: 3, heavyLayers: 2, clearedOnLeave: true,
    affects: ['allies', 'groundEnemies'], tileRule: 'glyph m -> tile_mire; ground terrain ignored by flying/hidden units (terrainFor)',
  });
  assert.deepEqual(pos('act3autochess_m06', 'mire'), ['10,7', '11,7', '12,7']);
  assert.equal(m06.specialTileCounts.layout.mire, 3);
  assert.equal(m06.specialTileCounts.whole.mire, 12);
  assert.equal(m06.devices.byRole.mireController.total, 2);
  assert.equal(m06.devices.byRole.crate.total, 4);
  assert.equal(m06.tiles.find((t) => t.key === '10,7').terrain, 'mire');
  assert.equal(m06.tiles.find((t) => t.key === '10,7').deployClass, 'melee');

  // --- m09 duelGrass (stage.special.duelGrass; devices.js enterTerrain)
  const m09 = stage('act3autochess_m09');
  assert.deepEqual(m09.specialFlags, ['duelGrass']);
  assert.deepEqual(m09.specialParams.duelGrass, {
    present: true, paramsSource: 'stage.special.duelGrass', rule: 'groundUnitsGainStealth', clearedOnLeave: true,
    enemyStealthRestoreSec: 0, affects: ['alliedGroundUnits', 'groundEnemies'], tileRule: 'glyph w -> tile_duel_grassland; grid terrain duelGrass',
  });
  assert.deepEqual(pos('act3autochess_m09', 'duelGrass'), ['9,7', '10,7', '11,6', '11,7']);
  assert.equal(m09.specialTileCounts.layout.duelGrass, 4);
  assert.equal(m09.specialTileCounts.whole.duelGrass, 16);

  // --- m12 speedup (stage.special.speedup; devices.js grantSpeedup)
  const m12 = stage('act3autochess_m12');
  assert.deepEqual(m12.specialFlags, ['speedup']);
  assert.deepEqual(m12.specialParams.speedup, {
    present: true, paramsSource: 'stage.special.speedup', attackSpeed: 25, aspdFlat: 25, moveMul: 1.5,
    allyProfessions: ['PIONEER', 'WARRIOR', 'TANK', 'SNIPER', 'CASTER', 'MEDIC', 'SUPPORT', 'SPECIAL', 'TOKEN'],
    affects: ['alliedGroundUnits', 'groundEnemies'], flyersSkip: true, persistentAfterLeaving: true,
    tileRule: 'glyph z -> tile_speedup; grid terrain speedup',
  });
  assert.deepEqual(pos('act3autochess_m12', 'speedup'), ['9,7', '11,7', '12,7']);
  assert.equal(m12.specialTileCounts.layout.speedup, 3);
  assert.equal(m12.specialTileCounts.whole.speedup, 12);

  // other active stages have no terrain special (m10 has cannons/runes, not terrain flags)
  for (const id of ['act3autochess_m01', 'act3autochess_m02', 'act3autochess_m03', 'act3autochess_m10', 'act3autochess_m11']) assert.deepEqual(stage(id).specialFlags, [], id);
  assert.deepEqual(report.coverage.tiles.specialLayoutTotals, { mire: 3, infection: 2, speedup: 3, duelGrass: 4, smog: 0, deepsea: 0, blower: 6 });
  assert.deepEqual(report.coverage.tiles.specialWholeTotals.mire, 12);
  assert.deepEqual(report.coverage.stages.specialFlagStages, {
    mire: ['act3autochess_m06'], infection: ['act3autochess_m04'], speedup: ['act3autochess_m12'],
    duelGrass: ['act3autochess_m09'], smog: [], deepsea: [], blower: ['act3autochess_m05'],
  });
});

test('m06 current-round reference: mode_single_13 R10 -> act3autochess_h03 route summary and spawn routeIndex linkage', () => {
  assert.deepEqual(report.referenceContext, {
    modeId: 'mode_single_13', round: 10, waveId: 'act3autochess_h03', stageId: 'act3autochess_m06',
    includedInModeStages: true,
    note: 'Concrete current-round example: mode_single_13 R10 uses act3autochess_h03 and lists act3autochess_m06 among its stages. Use stage.waveOverlays[actual waveId] for other rounds.',
  });
  const mode = report.modes.find((m) => m.modeId === 'mode_single_13');
  assert.ok(mode);
  assert.equal(mode.rounds.find((r) => r.round === 10).template, 'act3autochess_h03');
  assert.ok(mode.stageIds.includes('act3autochess_m06'));
  const m06 = stage('act3autochess_m06');
  assert.equal(m06.reference.waveId, 'act3autochess_h03');
  assert.equal(m06.routes.normalWaveIds.length, 13);
  assert.ok(m06.routes.normalWaveIds.includes('act3autochess_h03'));
  assert.equal(m06.routes.normal.routePathsUnknown, 0);
  assert.equal(m06.routes.normal.extraRoutePathsUnknown, 0);
  assert.equal(m06.routes.normal.groundRouteRecords, 93);
  assert.equal(m06.routes.normal.airRouteRecords, 90);

  const w = wave('act3autochess_h03');
  assert.equal(w.kind, 'normal');
  assert.equal(w.counts.routes, 17);
  assert.equal(w.counts.extraRoutes, 2);
  assert.equal(w.counts.spawnGroups, 17);
  assert.equal(w.counts.directEnemyUnits, 41);
  assert.equal(w.counts.declaredTotalCount, 41);
  assert.equal(w.counts.branchSpawnGroups, 2);
  assert.equal(w.counts.routesByMotion.WALK, 9);
  assert.equal(w.counts.routesByMotion.FLY, 8);
  assert.equal(w.counts.spawnRouting.valid, 17);
  assert.equal(w.counts.branchRouting.valid, 2);

  // spawn 0: routeIndex 0 -> wave.routes[0], WALK [9,10]->[9,2], 3 lrsldr spawned 5s apart from t=3
  const s0 = w.spawnGroups[0];
  assert.equal(s0.index, 0);
  assert.equal(s0.time, 3);
  assert.equal(s0.key, 'enemy_1422_lrsldr');
  assert.equal(s0.count, 3);
  assert.equal(s0.interval, 5);
  assert.equal(s0.routeIndex, 0);
  assert.equal(s0.routeIndexValid, true);
  assert.equal(s0.resolvedRouteIndex, 0);
  assert.equal(s0.resolvedVia, 'routes[routeIndex]');
  assert.deepEqual(s0.route, { valid: true, index: 0, motion: 'WALK', start: [9, 10], end: [9, 2] });

  const r0 = w.routes[0];
  assert.equal(r0.motion, 'WALK');
  assert.deepEqual(r0.start, [9, 10]);
  assert.deepEqual(r0.end, [9, 2]);
  assert.equal(r0.rawCheckpointCount, 1);
  assert.equal(r0.checkpointCount, 1);
  assert.equal(r0.waypointLengthTiles, 8);
  assert.equal(r0.waypointTurns, 0);
  assert.equal(r0.spawnGroupCount, 1);
  assert.equal(r0.spawnUnits, 3);

  // m06 overlay: the build-time ground path is used (not a guessed straight line / BFS)
  const ov = m06.waveOverlays['act3autochess_h03'];
  assert.equal(ov.kind, 'normal');
  assert.equal(ov.overlapsLayoutDomain, true);
  assert.equal(ov.pathCoverage.routesUnknown, 0);
  const p0 = ov.routePaths.find((p) => p.source === 'routes' && p.index === 0);
  assert.ok(p0);
  assert.equal(p0.pathKnown, true);
  assert.equal(p0.approx, false);
  assert.deepEqual(p0.pathSources, ['stage.groundPathsWithDevices[whole]']);
  assert.deepEqual(p0.tiles, [[9, 10], [9, 9], [9, 8], [9, 7], [9, 6], [9, 5], [9, 4], [9, 3], [9, 2]]);
  assert.equal(p0.weight, 3);

  // branches map to wave.extraRoutes (server/sim/content/bosses.js branchSpawn)
  const b0 = w.branches[0].spawnGroups[0];
  assert.equal(b0.routeSource, 'extraRoutes');
  assert.equal(b0.routeIndex, 0);
  assert.equal(b0.routeIndexValid, true);
  assert.equal(b0.resolvedVia, 'extraRoutes[routeIndex]');
  assert.equal(b0.route.valid, true);
  assert.equal(b0.route.motion, 'FLY');

  // tile (9,7) on m06 under the reference wave: direct 9 ground + 4 air route records, 23 ground + 9 air units
  const t97 = m06.tiles.find((t) => t.key === '9,7');
  assert.equal(t97.routeExposure.waveHits, 13);
  assert.equal(t97.reference.waveHits, 1);
  assert.equal(t97.reference.groundRouteRecords, 9);
  assert.equal(t97.reference.airRouteRecords, 4);
  assert.equal(t97.reference.groundUnitWeight, 23);
  assert.equal(t97.reference.airUnitWeight, 9);
  assert.equal(t97.reference.branchAirUnitWeight, 1);
  assert.equal(t97.reference.nearestGroundDistance, 0);
  assert.equal(t97.reference.nearestAirDistance, 0);
  assert.deepEqual(t97.reference.groundRouteIndices, [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  const t95 = m06.tiles.find((t) => t.key === '9,5');
  assert.equal(t95.reference.groundUnitWeight, 23);
  assert.equal(t95.reference.airUnitWeight, 14);
  assert.equal(t95.routeExposure.groundUnitWeight, 236);
  assert.equal(t95.routeExposure.airUnitWeight, 199);
  assert.equal(t95.routeExposure.bottleneckScore, 1);
  assert.equal(t95.routeExposure.waveHits, 13);
  assert.ok(t95.routeExposure.groundUniquePathShapes <= t95.routeExposure.groundRouteRecords);
});

test('route/spawn/branch routeIndex audit is complete and boss routes are explicitly not projected', () => {
  const c = report.coverage.routes;
  assert.equal(c.usedWaves, 48);
  assert.equal(c.routeRecords, 867);
  assert.equal(c.extraRouteRecords, 218);
  assert.equal(c.routeRecordsByMotion.WALK, 485);
  assert.equal(c.routeRecordsByMotion.FLY, 382);
  assert.equal(c.spawnGroups, 686);
  assert.equal(c.spawnGroupsWithValidRouteIndex, 686);
  assert.equal(c.branchSpawnGroups, 218);
  assert.equal(c.branchSpawnGroupsWithValidExtraRouteIndex, 218);
  assert.equal(c.normalStageRoutePathsUnknown, 0);
  assert.ok(c.bossStageRoutePathsUnknown > 0, 'boss extra routes without a stage path must be recorded as unknown');
  assert.equal(c.stageRouteOverlays, 450);
  // every spawn group resolves either directly to wave.routes[routeIndex] (all data here) and never silently drops
  for (const w of Object.values(report.waves)) {
    assert.equal(w.counts.spawnRouting.invalidIndices.length, 0, `${w.waveId} invalid spawn route index`);
    assert.equal(w.counts.branchRouting.invalidIndices.length, 0, `${w.waveId} invalid branch route index`);
    for (const s of w.spawnGroups) {
      assert.equal(s.routeIndexValid, true);
      assert.equal(s.resolvedVia, 'routes[routeIndex]');
      assert.equal(s.resolvedRouteIndex, s.routeIndex);
      assert.ok(s.route.motion === 'WALK' || s.route.motion === 'FLY');
    }
  }
  const m06 = stage('act3autochess_m06');
  assert.equal(m06.routes.boss.routePathsUnknown > 0, true);
  assert.equal(m06.routes.boss.projectedOntoNormalLayout, false);
  assert.match(m06.unknowns.bossRoundLayoutProjection, /not implemented/);
  const bossId = m06.routes.bossWaveIds.find((id) => id.startsWith('act3autochess_h07_06'));
  assert.ok(bossId, 'm06 must reach a boss_6 wave');
  const bov = m06.waveOverlays[bossId];
  assert.equal(bov.kind, 'boss');
  assert.equal(bov.overlapsLayoutDomain, false);
  assert.deepEqual(bov.tileCoverage, {});
  assert.ok(bov.pathCoverage.routesUnknown + bov.pathCoverage.extraRoutesUnknown > 0 || bov.pathCoverage.routesTotal > 0);
  // an unknown path is listed with its missing leg, not filled with a made-up line
  const refs = Object.values(m06.waveOverlays).flatMap((o) => o.pathCoverage.unknownRefs || []);
  assert.ok(refs.length > 0);
  for (const u of refs) assert.ok(Array.isArray(u.missingLegs) && u.missingLegs.length > 0);
});

test('unrecognised tile key / special / device role / missing route path are explicit unknowns, never guessed', () => {
  const rows = Array.from({ length: 19 }, () => '#'.repeat(21));
  rows[9] = '#'.repeat(2) + 'r'.repeat(9) + '#'.repeat(10);
  rows[10] = '#'.repeat(7) + '?' + '#'.repeat(13);
  const syntheticStage = {
    id: 'synthetic', name: 'synthetic', active: true, weight: 1, modes: ['mode_single_13'], size: [19, 21],
    rows,
    tiles: {
      '#': { tileKey: 'tile_forbidden', height: 'HIGH', buildable: 'NONE', passable: 'FLY_ONLY', groundPassable: false, flyPassable: true, special: null, bb: {} },
      r: { tileKey: 'tile_road', height: 'LOW', buildable: 'ALL', passable: 'ALL', groundPassable: true, flyPassable: true, special: null, bb: {} },
      '?': { tileKey: 'tile_mystery', height: 'LOW', buildable: 'ALL', passable: 'ALL', groundPassable: false, flyPassable: true, special: 'mystery', bb: {} },
    },
    devices: [{ key: 'trap_x', alias: 'trap_x#1', role: 'mysteryRole', pos: [10, 7], dir: 'UP', active: true, hidden: false }],
    special: { mystery: { some: 1 } },
    deployTiles: { normal: { melee: [[9, 2], [9, 3]], rangedOnly: [[10, 7]], changedByDevices: [] }, bossLeft: { melee: [], rangedOnly: [], changedByDevices: [] }, bossRight: { melee: [], rangedOnly: [], changedByDevices: [] } },
    groundPaths: {}, groundPathsWithDevices: {},
    runes: [], globalBuffs: [], mapChars: [], options: {},
  };
  const syntheticWave = {
    id: 'w1', maxPlayTime: 30, routes: [
      { motion: 'WALK', start: [9, 10], end: [9, 2], checkpoints: [] },
      { motion: 'WALK', start: [9, 10], end: [0, 0], checkpoints: [] },
    ],
    extraRoutes: [{ motion: 'WALK', start: [18, 20], end: [0, 0], checkpoints: [] }],
    spawns: [
      { time: 0, key: 'enemy_a', count: 2, interval: 1, routeIndex: 0 },
      { time: 5, key: 'enemy_b', count: 1, interval: 0, routeIndex: 9 },
    ],
    branches: { b: [[{ time: 0, key: 'enemy_c', count: 3, routeIndex: 0 }]] },
    overrides: {}, devices: [], totalCount: 6, slotCounts: {}, usedBy: [{ modeId: 'mode_single_13', round: 10 }],
  };
  const syntheticConfig = {
    season: 'synthetic', seasonName: 'synthetic', version: { id: 'synthetic@1' },
    modes: { mode_single_13: { name: 's', type: 'SINGLE', difficulty: 'HARD', inScope: true, lastRound: 14, bossRound: 14, hiddenRound: null, stages: ['synthetic'], rounds: { 10: { template: 'w1', isBoss: false, isHidden: false, bossTemplates: null } } } },
  };
  const sr = buildMapReport({ stages: { synthetic: syntheticStage }, waves: { w1: syntheticWave }, config: syntheticConfig });
  const s = sr.stages.synthetic;
  const w = sr.waves.w1;
  // unknown special key / unknown tile key / unknown tile special / unknown device role are recorded
  assert.deepEqual(s.unknowns.specialKeys, ['mystery']);
  assert.deepEqual(s.unknowns.tileKeys, ['tile_mystery']);
  assert.deepEqual(s.unknowns.tileSpecials, ['mystery']);
  assert.deepEqual(s.unknowns.deviceRoles, ['mysteryRole']);
  assert.deepEqual(sr.coverage.unknowns.specialKeys, ['mystery']);
  assert.deepEqual(sr.coverage.unknowns.tileKeys, ['tile_mystery']);
  assert.deepEqual(sr.coverage.unknowns.deviceRoles, ['mysteryRole']);
  // the unknown tile is kept, not dropped, and its mechanism flags stay false (no guessed terrain)
  const unknownTile = s.tiles.find((t) => t.key === '10,7');
  assert.ok(unknownTile);
  assert.equal(unknownTile.knownTile, false);
  assert.equal(unknownTile.unknownTileKey, true);
  assert.equal(unknownTile.unknownTileSpecial, true);
  assert.equal(unknownTile.terrain, null);
  assert.equal(unknownTile.special, null);
  assert.equal(unknownTile.flags.mystery, undefined);
  assert.equal(Object.values(unknownTile.flags).some((v) => v === true && ['mire', 'infection', 'speedup', 'duelGrass', 'smog', 'deepsea'].includes(v)), false);
  // route path: route 0 resolves by derived BFS (all-row-9 road), route 1 and extra route 0 are impossible -> unknown, excluded
  const ov = s.waveOverlays.w1;
  const p0 = ov.routePaths.find((p) => p.source === 'routes' && p.index === 0);
  assert.ok(p0 && p0.pathKnown === true && p0.approx === true);
  assert.deepEqual(p0.pathSources, ['derived-bfs-approx']);
  assert.deepEqual(p0.tiles, [[9, 10], [9, 9], [9, 8], [9, 7], [9, 6], [9, 5], [9, 4], [9, 3], [9, 2]]);
  assert.equal(ov.pathCoverage.routesKnown, 1);
  assert.equal(ov.pathCoverage.routesUnknown, 1);
  assert.equal(ov.pathCoverage.extraRoutesKnown, 0);
  assert.equal(ov.pathCoverage.extraRoutesUnknown, 1);
  assert.equal(ov.pathCoverage.unknownRefs.length, 2);
  for (const u of ov.pathCoverage.unknownRefs) assert.ok(u.missingLegs.length > 0);
  assert.equal(s.unknowns.normalRoutePaths.routesUnknown, 1);
  assert.equal(s.unknowns.normalRoutePaths.extraRoutesUnknown, 1);
  assert.equal(sr.coverage.routes.normalStageRoutePathsUnknown, 2);
  // unknown path is NOT counted in tile coverage: tile (9,5) gets only route 0 (weight 2), not route 1
  const t95 = s.tiles.find((t) => t.key === '9,5');
  assert.equal(t95.reference.groundRouteRecords, 1);
  assert.equal(t95.reference.groundUnitWeight, 2);
  // invalid spawn routeIndex falls back to routes[0] per engine _routeFor, recorded explicitly
  const bad = w.spawnGroups.find((x) => x.index === 1);
  assert.equal(bad.routeIndex, 9);
  assert.equal(bad.routeIndexValid, false);
  assert.equal(bad.resolvedRouteIndex, 0);
  assert.equal(bad.resolvedVia, 'fallback routes[0]');
  assert.equal(w.counts.spawnRouting.invalidIndices.length, 1);
  assert.equal(w.counts.spawnRouting.invalidIndices[0], 9);
  // branch routeIndex indexes extraRoutes and is valid even when its path is unknown
  assert.equal(w.branches[0].spawnGroups[0].routeSource, 'extraRoutes');
  assert.equal(w.branches[0].spawnGroups[0].routeIndexValid, true);
  assert.equal(w.branches[0].spawnGroups[0].resolvedVia, 'extraRoutes[routeIndex]');
});

test('deliverable report is fresh and deterministic', () => {
  const a = generate({ write: false }).json;
  const b = generate({ write: false }).json;
  assert.equal(a, b, 'two builds must be byte-identical');
  assert.ok(fs.existsSync(REPORT_PATH), 'report file must exist');
  const onDisk = fs.readFileSync(REPORT_PATH, 'utf8');
  assert.equal(onDisk, a, 'report is stale: rerun node tools/ai/rl/layout_min/map_quantify.mjs');
  assert.ok(!a.includes('generatedAt'), 'no timestamps in the deterministic report');
  assert.equal(report.schemaVersion, 'map-quantification-v1');
  assert.ok(report.policy && /bottom-first/.test(report.policy.coordinateSystem));
  assert.ok(report.compactFeatureLayout.tile.length >= 8);
  assert.ok(report.compactFeatureLayout.stage.length >= 8);
  assert.ok(report.compactFeatureLayout.routeToken.length >= 8);
});

test('route normalisation / waypoint metrics handle steps, checkpoints and teleports', () => {
  const r = normalizeRouteSummary({ motion: 'FLY', start: [11, 7], end: [9, 2], checkpoints: [[10, 7], [10, 3]] });
  assert.equal(r.motion, 'FLY');
  assert.equal(r.checkpointSource, 'checkpoints');
  assert.equal(r.checkpoints.length, 2);
  const metrics = buildWaveReport('x', { routes: [{ motion: 'WALK', start: [9, 10], end: [9, 2], checkpoints: [] }], extraRoutes: [], spawns: [{ time: 0, key: 'k', count: 1, routeIndex: 0 }], branches: {}, totalCount: 1 }, []);
  assert.equal(metrics.routes[0].waypointLengthTiles, 8);
  assert.equal(metrics.routes[0].waypointTurns, 0);
  assert.equal(metrics.routes[0].spawnUnits, 1);
  // steps win over checkpoints exactly as simdata.normalizeRoute; WAIT/DISAPPEAR/APPEAR are kept as events
  const stepped = normalizeRouteSummary({
    motion: 'WALK', start: [2, 10], end: [1, 3],
    checkpoints: [[9, 9]],
    steps: [{ t: 'move', p: [1, 17] }, { t: 'disappear' }, { t: 'wait', s: 3 }, { t: 'appear', p: [5, 10] }, { t: 'move', p: [5, 11] }],
  });
  assert.equal(stepped.checkpointSource, 'steps');
  assert.deepEqual(stepped.checkpoints.map((c) => c.type), ['MOVE', 'DISAPPEAR', 'WAIT', 'APPEAR', 'MOVE']);
  assert.equal(stepped.start[0], 2);
  assert.equal(stepped.end[1], 3);
  // an engine-style route with steps and a missing leg path is marked unknown rather than silently drawn
  const stageWithNoPaths = { rows: Array.from({ length: 19 }, () => '#'.repeat(21)), tiles: { '#': { tileKey: 'tile_forbidden', groundPassable: false } }, devices: [], groundPaths: {}, groundPathsWithDevices: {} };
  const p = routePathForStage(stageWithNoPaths, { motion: 'WALK', start: [9, 10], end: [9, 2], checkpoints: [] });
  assert.equal(p.pathKnown, false);
  assert.deepEqual(p.tiles, []);
  assert.ok(p.missingLegs.length > 0);
});
