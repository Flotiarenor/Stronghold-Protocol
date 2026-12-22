// Deterministic map quantifier for the layout RL prototype.
//
// Reads the act3autochess-v3_1_1 data (stages.json, waves.json, config.json), resolves every stage tile/mechanism
// through the static map_semantics_registry.mjs (data field + deterministic engine source lines), overlays the wave
// routes/spawns on the stage's 36-tile layout domain (rows 9..12, cols 2..10), and writes a deterministic report to
// tools/ai/rl/out/layout-min/map-quantification-report.json.
//
// Run:  node tools/ai/rl/layout_min/map_quantify.mjs
// Test: node --test tools/ai/rl/layout_min/map_quantify.selftest.mjs
//
// Rules used by the report (schemaVersion map-quantification-v1):
//   * Layout coordinates are stage coordinates on the normal field: rows 9..12, cols 2..10, 36 tiles. Rows are
//     bottom-first as in stages.json / server/sim (row 9 is the player's bottom row, not screen top).
//   * Static tile fields come from the stage legend. `deployClass` comes from stages[id].deployTiles.normal
//     (authoritative: equals server/match/board.js buildDeployMap with active devices; melee tiles accept melee+ranged,
//     rangedOnly tiles accept ranged only). Whole-map counts are in stage.deploy.counts.
//   * Route tile overlay: WALK uses the stage's build-time groundPathsWithDevices[start->end] (fallback groundPaths);
//     if neither exists the route is marked pathKnown=false and NOT folded into coverage. FLY uses deterministic
//     sampled straight segments (not the sim's runtime pathing) and is labelled 'fly-sampled'. Missing paths are
//     never silently replaced by straight lines.
//   * Tile `routeExposure` aggregates every DISTINCT normal (non-boss) wave reachable by a mode that lists this
//     stage (13 waves in this version). It is a static season-normal exposure, not the current round. `reference`
//     is the single reference context (mode_single_13 R10 -> act3autochess_h03) and `waveOverlays[waveId]` has the
//     per-wave figures for any actual waveId. Boss/hidden waves route on the boss field (stage rows 1..5) and are
//     reported in `waves` but not projected onto the normal 36-tile layout: this is recorded as an explicit unknown.
//   * Unknown tile keys / special names / device roles / missing waves / missing paths are listed in
//     stage.unknowns and top-level coverage.unknown; they are never guessed.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SPECIAL_MECHANISMS, DEVICE_ROLES, KNOWN_TILE_KEYS, TILE_SPECIAL_KEYS, TERRAIN_BY_TILE_KEY, aspdOf,
} from './map_semantics_registry.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '../../../..');
export const VERSION_DIR_REL = 'data/versions/act3autochess-v3_1_1';
export const STAGES_REL = `${VERSION_DIR_REL}/stages.json`;
export const WAVES_REL = `${VERSION_DIR_REL}/waves.json`;
export const CONFIG_REL = `${VERSION_DIR_REL}/config.json`;
export const STAGES_PATH = path.join(REPO_ROOT, STAGES_REL);
export const WAVES_PATH = path.join(REPO_ROOT, WAVES_REL);
export const CONFIG_PATH = path.join(REPO_ROOT, CONFIG_REL);
export const REPORT_REL = 'tools/ai/rl/out/layout-min/map-quantification-report.json';
export const REPORT_PATH = path.join(REPO_ROOT, REPORT_REL);
export const REGISTRY_REL = 'tools/ai/rl/layout_min/map_semantics_registry.mjs';
export const SCHEMA_VERSION = 'map-quantification-v1';
export const LAYOUT_DOMAIN = Object.freeze({ r0: 9, r1: 12, c0: 2, c1: 10, rows: 4, cols: 9, count: 36 });
export const REFERENCE = Object.freeze({ modeId: 'mode_single_13', round: 10 });

const num = (v, d = 0) => (typeof v === 'number' && Number.isFinite(v) ? v : (typeof v === 'string' && v.trim() !== '' && Number.isFinite(+v) ? +v : d));
const uniq = (xs) => [...new Set(xs)];
const keyOf = (r, c) => `${r},${c}`;
const round3 = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 1000) / 1000 : v);
const inLayout = (r, c) => r >= LAYOUT_DOMAIN.r0 && r <= LAYOUT_DOMAIN.r1 && c >= LAYOUT_DOMAIN.c0 && c <= LAYOUT_DOMAIN.c1;

export function layoutCells() {
  const out = [];
  for (let r = LAYOUT_DOMAIN.r0; r <= LAYOUT_DOMAIN.r1; r++) for (let c = LAYOUT_DOMAIN.c0; c <= LAYOUT_DOMAIN.c1; c++) out.push([r, c]);
  return out;
}
const LAYOUT_CELLS = layoutCells();
const LAYOUT_KEYS = LAYOUT_CELLS.map(([r, c]) => keyOf(r, c));

// ---------------------------------------------------------------------------------------------------------------
// tile / special reading

export function tileTerrain(tile) {
  if (!tile) return null;
  if (tile.special && Object.prototype.hasOwnProperty.call(SPECIAL_MECHANISMS, tile.special)) return tile.special;
  const fromKey = TERRAIN_BY_TILE_KEY[tile.tileKey];
  return fromKey || null;
}
export function tileSpecial(tile) {
  if (!tile) return null;
  if (tile.special && Object.prototype.hasOwnProperty.call(SPECIAL_MECHANISMS, tile.special)) return tile.special;
  const k = KNOWN_TILE_KEYS[tile.tileKey];
  if (k && k.special) return k.special;
  return null;
}

/** One layout tile's static + route-exposure vector. Pure and exported for tests. */
export function tileVector(stage, r, c, ctx) {
  const rows = stage.rows || [];
  const line = typeof rows[r] === 'string' ? rows[r] : '';
  const glyph = line[c] ?? null;
  const legend = stage.tiles || {};
  const tile = glyph != null ? legend[glyph] : null;
  const key = keyOf(r, c);
  const meleeSet = ctx.meleeSet;
  const rangedOnlySet = ctx.rangedOnlySet;
  const meleeDeployable = meleeSet.has(key);
  const rangedDeployable = meleeDeployable || rangedOnlySet.has(key);
  const terrain = tileTerrain(tile);
  const special = tileSpecial(tile);
  const knownTile = !!(tile && KNOWN_TILE_KEYS[tile.tileKey]);
  const unknownTileKey = !!(tile && !KNOWN_TILE_KEYS[tile.tileKey]);
  const unknownTileSpecial = !!(tile && tile.special && !Object.prototype.hasOwnProperty.call(SPECIAL_MECHANISMS, tile.special));
  const flags = {
    mire: terrain === 'mire', infection: terrain === 'infection', smog: terrain === 'smog', deepsea: terrain === 'deepsea',
    speedup: terrain === 'speedup', duelGrass: terrain === 'duelGrass',
    start: special === 'start', end: special === 'end', telin: special === 'telin', telout: special === 'telout',
    road: tile ? tile.tileKey === 'tile_road' : false,
    floor: tile ? tile.tileKey === 'tile_floor' : false,
    wall: tile ? tile.tileKey === 'tile_wall' : false,
    fenceBound: tile ? tile.tileKey === 'tile_fence_bound' : false,
    forbidden: tile ? tile.tileKey === 'tile_forbidden' : false,
    hand: tile ? tile.tileKey === 'tile_achand' : false,
    bag: tile ? tile.tileKey === 'tile_acbag' : false,
    blower: !!ctx.blowerCover.get(key),
    device: (ctx.devicesAt.get(key) || []).some((d) => d.active),
  };
  const blower = ctx.blowerCover.get(key) || null;
  const exposure = ctx.normalExposure[key] || null;
  const reference = ctx.referenceExposure[key] || null;
  return {
    row: r,
    col: c,
    key,
    glyph,
    tileKey: tile ? tile.tileKey : null,
    knownTile,
    unknownTileKey,
    unknownTileSpecial,
    height: tile ? tile.height : null,
    buildable: tile ? tile.buildable : null,
    passable: tile ? tile.passable : null,
    groundPassable: tile ? tile.groundPassable === true : null,
    flyPassable: tile ? tile.flyPassable === true : null,
    terrain,
    special,
    rawSpecial: tile && tile.special != null ? tile.special : null,
    deployClass: meleeDeployable ? 'melee' : rangedOnlySet.has(key) ? 'ranged' : 'none',
    meleeDeployable,
    rangedDeployable,
    rangedOnly: rangedOnlySet.has(key),
    changedByDevices: ctx.changedByDevices.has(key),
    flags,
    blower,
    devices: ctx.devicesAt.get(key) || [],
    routeExposure: exposure,
    reference,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// route normalisation / geometry

function pairOf(v) {
  if (Array.isArray(v)) return [num(v[0], 0), num(v[1], 0)];
  if (v && typeof v === 'object') return [num(v.r ?? v.row ?? v[0], 0), num(v.c ?? v.col ?? v[1], 0)];
  return null;
}
function cpType(t) {
  const s = String(t ?? 'MOVE').toUpperCase();
  if (s.includes('DISAPPEAR')) return 'DISAPPEAR';
  if (s.includes('APPEAR')) return 'APPEAR';
  if (s.includes('WAIT')) return 'WAIT';
  return 'MOVE';
}

/** Mirror of server/sim/simdata.js normalizeRoute for the data shape (steps win over checkpoints). */
export function normalizeRouteSummary(route) {
  const m = String(route.motion ?? route.m ?? 'W').toUpperCase();
  const motion = m.startsWith('F') ? 'FLY' : 'WALK';
  const start = pairOf(route.start ?? route.s ?? route.startPosition);
  const end = pairOf(route.end ?? route.e ?? route.endPosition);
  let cps = [];
  let source = 'checkpoints';
  if (Array.isArray(route.steps) && route.steps.length) {
    source = 'steps';
    cps = route.steps.map((st) => {
      const t = cpType(st.t ?? st.type);
      return { type: t, pos: t === 'MOVE' || t === 'APPEAR' ? pairOf(st.p ?? st.pos) : null, time: num(st.s ?? st.time, 0) };
    });
  } else {
    for (const cp of route.checkpoints ?? route.cp ?? []) {
      if (Array.isArray(cp) && typeof cp[0] === 'number') cps.push({ type: 'MOVE', pos: [num(cp[0]), num(cp[1])], time: 0 });
      else if (Array.isArray(cp)) cps.push({ type: cpType(cp[0]), pos: [num(cp[1]), num(cp[2])], time: num(cp[3], 0) });
      else if (cp && typeof cp === 'object') cps.push({ type: cpType(cp.type), pos: pairOf(cp.pos ?? cp.position ?? [cp.row, cp.col]), time: num(cp.time ?? cp.t, 0) });
    }
  }
  return { motion, start, end, checkpoints: cps, checkpointSource: source, hasSteps: Array.isArray(route.steps) && route.steps.length > 0 };
}

/** Movement legs of a normalized route. APPEAR teleports the current point (no connecting leg); MOVE and final end add legs. */
function routeLegs(norm) {
  const legs = [];
  let cur = norm.start;
  for (const cp of norm.checkpoints) {
    if ((cp.type === 'MOVE' || cp.type === 'APPEAR') && cp.pos) {
      if (cp.type === 'MOVE') legs.push([cur, cp.pos]);
      cur = cp.pos;
    }
  }
  if (norm.end) legs.push([cur, norm.end]);
  return legs;
}
function routeWaypointMetrics(norm) {
  const legs = routeLegs(norm);
  const nonzero = legs.filter(([a, b]) => a && b && (a[0] !== b[0] || a[1] !== b[1]));
  let length = 0;
  let turns = 0;
  let prev = null;
  for (const [a, b] of nonzero) {
    length += Math.hypot(b[0] - a[0], b[1] - a[1]);
    const dir = [Math.sign(b[0] - a[0]), Math.sign(b[1] - a[1])];
    if (prev && (prev[0] !== dir[0] || prev[1] !== dir[1])) turns += 1;
    prev = dir;
  }
  const eventCounts = {};
  for (const cp of norm.checkpoints) eventCounts[cp.type] = (eventCounts[cp.type] || 0) + 1;
  return {
    waypointLengthTiles: round3(length),
    waypointTurns: turns,
    movementLegs: legs.length,
    nonzeroLegs: nonzero.length,
    eventCounts,
    checkpointCount: norm.checkpoints.length,
    moveCheckpointCount: eventCounts.MOVE || 0,
    waitCount: eventCounts.WAIT || 0,
    disappearCount: eventCounts.DISAPPEAR || 0,
    appearCount: eventCounts.APPEAR || 0,
    hasTeleport: (eventCounts.DISAPPEAR || 0) + (eventCounts.APPEAR || 0) > 0,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// stage-specific route tile paths

function bfsGroundPath(stage, from, to) {
  const rows = stage.rows || [];
  const R = rows.length;
  const C = R ? String(rows[0]).length : 0;
  if (!R || !C) return null;
  const blocked = new Set();
  for (const d of stage.devices || []) {
    if (!d || d.active === false || d.hidden || !Array.isArray(d.pos)) continue;
    if (['platform', 'mound'].includes(d.role)) blocked.add(keyOf(d.pos[0], d.pos[1]));
  }
  const passable = (r, c) => {
    if (r < 0 || r >= R || c < 0 || c >= C) return false;
    if (blocked.has(keyOf(r, c))) return false;
    const g = String(rows[r])[c];
    const t = g && stage.tiles ? stage.tiles[g] : null;
    return !!(t && t.groundPassable === true);
  };
  const startK = keyOf(from[0], from[1]);
  const goalK = keyOf(to[0], to[1]);
  if (!passable(from[0], from[1]) || !passable(to[0], to[1])) return null;
  const q = [from];
  const prev = new Map([[startK, null]]);
  const DIRS = [[-1, 0], [0, 1], [1, 0], [0, -1]];
  let found = false;
  for (let qi = 0; qi < q.length && !found; qi++) {
    const [r, c] = q[qi];
    for (const [dr, dc] of DIRS) {
      const nr = r + dr;
      const nc = c + dc;
      const nk = keyOf(nr, nc);
      if (prev.has(nk) || !passable(nr, nc)) continue;
      prev.set(nk, [r, c]);
      if (nk === goalK) { found = true; break; }
      q.push([nr, nc]);
    }
  }
  if (!found) return null;
  const out = [];
  let cur = to;
  while (cur) {
    out.push([cur[0], cur[1]]);
    cur = prev.get(keyOf(cur[0], cur[1]));
  }
  out.reverse();
  return out;
}

function sampleLineTiles(a, b) {
  const dr = b[0] - a[0];
  const dc = b[1] - a[1];
  if (dr === 0 && dc === 0) return [[a[0], a[1]]];
  const steps = Math.max(1, Math.max(Math.abs(dr), Math.abs(dc)) * 4);
  const out = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = [Math.round(a[0] + dr * t), Math.round(a[1] + dc * t)];
    const last = out[out.length - 1];
    if (!last || last[0] !== p[0] || last[1] !== p[1]) out.push(p);
  }
  return out;
}

/**
 * Tile path of one route on one stage. WALK legs use stage.groundPathsWithDevices then stage.groundPaths (keys
 * 'r,c->r,c') and finally a clearly-labelled derived BFS; FLY legs use sampled straight lines. If any leg cannot be
 * resolved, pathKnown=false and `tiles` is empty (the route is excluded from coverage, never approximated silently).
 */
export function routePathForStage(stage, route) {
  const norm = normalizeRouteSummary(route);
  const legs = routeLegs(norm);
  const gp = stage.groundPathsWithDevices || {};
  const gpPlain = stage.groundPaths || {};
  const sources = [];
  const missingLegs = [];
  const legPaths = [];
  let unknown = false;
  // Fast path: the build-time whole-route ground path exists and visits every MOVE checkpoint in order.
  // (Most normal waves carry a checkpoint such as (9,9) that lies on the straight shortest path; the whole-route
  // groundPaths entry is the engine's build-time path, so use it instead of re-deriving per-leg paths.)
  if (norm.motion === 'WALK' && norm.start && norm.end) {
    const teleports = norm.checkpoints.some((c) => c.type === 'DISAPPEAR' || c.type === 'APPEAR');
    const fullKey = `${norm.start.join(',')}->${norm.end.join(',')}`;
    const full = !teleports ? (Array.isArray(gp[fullKey]) ? gp[fullKey] : (Array.isArray(gpPlain[fullKey]) ? gpPlain[fullKey] : null)) : null;
    if (full) {
      const moves = norm.checkpoints.filter((c) => c.type === 'MOVE' && c.pos).map((c) => c.pos);
      let ok = true;
      let pos = 0;
      for (const cp of moves) {
        let at = -1;
        for (let i = pos; i < full.length; i++) if (full[i][0] === cp[0] && full[i][1] === cp[1]) { at = i; break; }
        if (at < 0) { ok = false; break; }
        pos = at;
      }
      if (ok) {
        const tiles = [];
        const seen = new Set();
        for (const p of full) {
          const k = keyOf(p[0], p[1]);
          if (!seen.has(k)) { seen.add(k); tiles.push([p[0], p[1]]); }
        }
        const source = Array.isArray(gp[fullKey]) ? 'stage.groundPathsWithDevices[whole]' : 'stage.groundPaths[whole]';
        return { pathKnown: true, tiles, pathSources: [source], missingLegs: [], motion: 'WALK', approx: false, legCount: legs.length };
      }
    }
  }
  for (const [a, b] of legs) {
    if (!a || !b) { missingLegs.push({ from: a, to: b, reason: 'missing endpoint' }); unknown = true; continue; }
    if (a[0] === b[0] && a[1] === b[1]) { legPaths.push([[a[0], a[1]]]); sources.push('zero-length'); continue; }
    if (norm.motion === 'FLY') {
      legPaths.push(sampleLineTiles(a, b));
      sources.push('fly-sampled');
      continue;
    }
    const k = `${a.join(',')}->${b.join(',')}`;
    if (Array.isArray(gp[k])) { legPaths.push(gp[k].map((p) => [p[0], p[1]])); sources.push('stage.groundPathsWithDevices'); continue; }
    if (Array.isArray(gpPlain[k])) { legPaths.push(gpPlain[k].map((p) => [p[0], p[1]])); sources.push('stage.groundPaths'); continue; }
    const bfs = bfsGroundPath(stage, a, b);
    if (bfs) { legPaths.push(bfs); sources.push('derived-bfs-approx'); continue; }
    missingLegs.push({ from: a, to: b, reason: 'no groundPaths entry and BFS found no ground-passable path' });
    unknown = true;
  }
  if (unknown) {
    return { pathKnown: false, tiles: [], pathSources: uniq(sources), missingLegs, motion: norm.motion, approx: false, legCount: legs.length };
  }
  const tiles = [];
  const seen = new Set();
  for (const lp of legPaths) for (const p of lp) {
    const k = keyOf(p[0], p[1]);
    if (!seen.has(k)) { seen.add(k); tiles.push([p[0], p[1]]); }
  }
  return {
    pathKnown: true,
    tiles,
    pathSources: uniq(sources),
    missingLegs: [],
    motion: norm.motion,
    approx: sources.includes('derived-bfs-approx'),
    legCount: legs.length,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// wave reports (stage-independent) and stage overlays

function buildModes(config) {
  const modes = [];
  const modeById = new Map();
  const usageByWave = new Map();
  for (const [modeId, m] of Object.entries(config.modes || {})) {
    const rounds = Object.keys(m.rounds || {}).map(Number).sort((a, b) => a - b).map((n) => {
      const rd = m.rounds[n] || {};
      const bossTemplates = rd.bossTemplates && typeof rd.bossTemplates === 'object' ? { ...rd.bossTemplates } : null;
      return {
        round: n,
        template: typeof rd.template === 'string' ? rd.template : null,
        bossTemplates,
        isBoss: !!rd.isBoss,
        isHidden: !!rd.isHidden,
        combatTimeLimit: rd.combatTimeLimit ?? null,
        levelMaxPlayTime: rd.levelMaxPlayTime ?? null,
        prepTimeData: rd.prepTimeData ?? null,
      };
    });
    const waveIds = uniq(rounds.flatMap((r) => [r.template, ...(r.bossTemplates ? Object.values(r.bossTemplates) : [])]).filter(Boolean));
    const rep = {
      modeId, name: m.name ?? null, type: m.type ?? null, difficulty: m.difficulty ?? null, inScope: m.inScope !== false,
      lastRound: m.lastRound ?? null, bossRound: m.bossRound ?? null, hiddenRound: m.hiddenRound ?? null,
      stageIds: Array.isArray(m.stages) ? [...m.stages] : [],
      rounds, waveIds,
    };
    modes.push(rep);
    modeById.set(modeId, rep);
    for (const r of rounds) {
      if (r.template) {
        if (!usageByWave.has(r.template)) usageByWave.set(r.template, []);
        usageByWave.get(r.template).push({ modeId, round: r.round, isBoss: r.isBoss, isHidden: r.isHidden, bossId: null });
      }
      for (const [bossId, wid] of Object.entries(r.bossTemplates || {})) {
        if (!wid) continue;
        if (!usageByWave.has(wid)) usageByWave.set(wid, []);
        usageByWave.get(wid).push({ modeId, round: r.round, isBoss: true, isHidden: r.isHidden, bossId });
      }
    }
  }
  return { modes, modeById, usageByWave };
}

function routeSpawnStats(wave) {
  const routeStats = new Map();
  const extraStats = new Map();
  const ensure = (map, i) => {
    if (!map.has(i)) map.set(i, { groups: [], units: 0 });
    return map.get(i);
  };
  for (let i = 0; i < (wave.spawns || []).length; i++) {
    const s = wave.spawns[i];
    const ri = Number.isInteger(s.routeIndex) ? s.routeIndex : 0;
    const st = ensure(routeStats, ri);
    st.groups.push({ spawnIndex: i, time: num(s.time), key: s.enemyKey ?? s.key ?? null, count: Math.max(1, num(s.count, 1)) });
    st.units += Math.max(1, num(s.count, 1));
  }
  for (const [name, phases] of Object.entries(wave.branches || {})) {
    for (let pi = 0; pi < (phases || []).length; pi++) {
      for (let si = 0; si < (phases[pi] || []).length; si++) {
        const s = phases[pi][si];
        const ri = Number.isInteger(s.routeIndex) ? s.routeIndex : 0;
        const st = ensure(extraStats, ri);
        st.groups.push({ branch: name, phase: pi, spawnIndex: si, time: num(s.time), key: s.enemyKey ?? s.key ?? null, count: Math.max(1, num(s.count, 1)) });
        st.units += Math.max(1, num(s.count, 1));
      }
    }
  }
  return { routeStats, extraStats };
}

function routeIndexInfo(idx, route) {
  return route ? {
    valid: true, index: idx, motion: route.motion ?? null, start: route.start ?? null, end: route.end ?? null,
  } : { valid: false, index: idx, motion: null, start: null, end: null };
}

/** Stage-independent wave report: route geometry, spawn group -> routeIndex linkage, branch -> extraRoutes linkage. */
export function buildWaveReport(waveId, wave, usage = []) {
  const routes = Array.isArray(wave.routes) ? wave.routes : [];
  const extras = Array.isArray(wave.extraRoutes) ? wave.extraRoutes : [];
  const { routeStats, extraStats } = routeSpawnStats(wave);
  const summarize = (route, index, source, stats) => {
    const norm = normalizeRouteSummary(route);
    const metrics = routeWaypointMetrics(norm);
    const st = stats || { groups: [], units: 0 };
    return {
      source, index, motion: norm.motion, start: norm.start, end: norm.end,
      checkpointSource: norm.checkpointSource,
      rawCheckpointCount: Array.isArray(route.checkpoints) ? route.checkpoints.length : 0,
      rawStepsCount: Array.isArray(route.steps) ? route.steps.length : 0,
      checkpoints: norm.checkpoints.map((c) => ({ type: c.type, pos: c.pos, time: c.time })),
      ...metrics,
      spawnGroupCount: st.groups.length,
      spawnUnits: st.units,
      spawnGroups: st.groups,
    };
  };
  const routeSummaries = routes.map((r, i) => summarize(r, i, 'routes', routeStats.get(i)));
  const extraSummaries = extras.map((r, i) => summarize(r, i, 'extraRoutes', extraStats.get(i)));
  const spawnGroups = (wave.spawns || []).map((s, i) => {
    const ri = Number.isInteger(s.routeIndex) ? s.routeIndex : 0;
    const idx = ri >= 0 && ri < routes.length ? ri : 0;
    const route = routes[idx];
    return {
      index: i, time: num(s.time), key: s.enemyKey ?? s.key ?? null, count: Math.max(1, num(s.count, 1)),
      interval: num(s.interval), routeIndex: ri, routeIndexValid: ri >= 0 && ri < routes.length,
      resolvedRouteIndex: route ? idx : null, resolvedVia: ri >= 0 && ri < routes.length ? 'routes[routeIndex]' : (route ? 'fallback routes[0]' : 'no routes'),
      route: routeIndexInfo(idx, route),
      slot: s.slot ?? null, group: s.group ?? null,
    };
  });
  const branches = Object.entries(wave.branches || {}).map(([name, phases]) => ({
    name,
    phaseCount: Array.isArray(phases) ? phases.length : 0,
    phaseSpawnCounts: (phases || []).map((p) => (p || []).length),
    spawnGroups: (phases || []).flatMap((phase, pi) => (phase || []).map((s, si) => {
      const ri = Number.isInteger(s.routeIndex) ? s.routeIndex : 0;
      const valid = ri >= 0 && ri < extras.length;
      return {
        phase: pi, spawnIndex: si, time: num(s.time), key: s.enemyKey ?? s.key ?? null, count: Math.max(1, num(s.count, 1)),
        interval: num(s.interval), routeIndex: ri, routeIndexValid: valid,
        routeSource: 'extraRoutes', resolvedVia: valid ? 'extraRoutes[routeIndex]' : (extras.length ? 'fallback extraRoutes[0]' : 'no extraRoutes'),
        route: routeIndexInfo(valid ? ri : 0, extras[valid ? ri : 0]),
        slot: s.slot ?? null,
      };
    })),
  }));
  const branchSpawnGroups = branches.flatMap((b) => b.spawnGroups);
  const directUnits = spawnGroups.reduce((n, s) => n + s.count, 0);
  const branchUnits = branchSpawnGroups.reduce((n, s) => n + s.count, 0);
  const lengths = (list, motion) => list.filter((r) => r.motion === motion).map((r) => r.waypointLengthTiles);
  const stat = (arr) => arr.length ? { min: Math.min(...arr), max: Math.max(...arr), mean: round3(arr.reduce((a, b) => a + b, 0) / arr.length) } : null;
  return {
    waveId,
    bossId: wave.bossId ?? null,
    kind: wave.bossId != null ? 'boss' : 'normal',
    solo: wave.solo ?? null,
    maxPlayTime: wave.maxPlayTime ?? null,
    characterLimit: wave.characterLimit ?? null,
    dp: wave.dp ?? null,
    usedBy: (wave.usedBy || []).map((u) => ({ modeId: u.modeId, round: u.round, bossId: u.bossId ?? null, isBoss: usage.some((x) => x.modeId === u.modeId && x.round === u.round && x.isBoss) })),
    usage: usage.map((u) => ({ ...u })),
    routes: routeSummaries,
    extraRoutes: extraSummaries,
    spawnGroups,
    branches,
    counts: {
      routes: routes.length, extraRoutes: extras.length, spawnGroups: spawnGroups.length, branchGroups: branches.length,
      branchSpawnGroups: branchSpawnGroups.length,
      directEnemyUnits: directUnits, branchEnemyUnits: branchUnits, declaredTotalCount: wave.totalCount ?? null,
      spawnRouting: { total: spawnGroups.length, valid: spawnGroups.filter((s) => s.routeIndexValid).length, invalidIndices: spawnGroups.filter((s) => !s.routeIndexValid).map((s) => s.routeIndex) },
      branchRouting: { total: branchSpawnGroups.length, valid: branchSpawnGroups.filter((s) => s.routeIndexValid).length, invalidIndices: branchSpawnGroups.filter((s) => !s.routeIndexValid).map((s) => s.routeIndex) },
      routesByMotion: { WALK: routeSummaries.filter((r) => r.motion === 'WALK').length, FLY: routeSummaries.filter((r) => r.motion === 'FLY').length },
      extraRoutesByMotion: { WALK: extraSummaries.filter((r) => r.motion === 'WALK').length, FLY: extraSummaries.filter((r) => r.motion === 'FLY').length },
      waypointLengthTiles: {
        groundRoutes: stat(lengths(routeSummaries, 'WALK')), airRoutes: stat(lengths(routeSummaries, 'FLY')),
        groundExtraRoutes: stat(lengths(extraSummaries, 'WALK')), airExtraRoutes: stat(lengths(extraSummaries, 'FLY')),
      },
      waypointTurns: { ground: routeSummaries.filter((r) => r.motion === 'WALK').reduce((n, r) => n + r.waypointTurns, 0), air: routeSummaries.filter((r) => r.motion === 'FLY').reduce((n, r) => n + r.waypointTurns, 0) },
    },
    overrides: wave.overrides && typeof wave.overrides === 'object' ? Object.keys(wave.overrides) : [],
    waveDevices: Array.isArray(wave.devices) ? wave.devices.length : 0,
    slotCounts: wave.slotCounts ?? null,
  };
}

function makeEmptyTileCoverage() {
  return {
    groundRouteRecords: 0, airRouteRecords: 0, groundExtraRouteRecords: 0, airExtraRouteRecords: 0,
    groundUnitWeight: 0, airUnitWeight: 0, branchGroundUnitWeight: 0, branchAirUnitWeight: 0,
    groundRouteIndices: [], airRouteIndices: [], groundExtraRouteIndices: [], airExtraRouteIndices: [],
  };
}

/**
 * One wave overlaid on one stage's 36-tile layout domain. Only tiles inside the domain are stored/weighted; WALK
 * paths use the stage's build-time paths. Unknown route paths are excluded from coverage and listed in
 * pathCoverage.unknownRefs.
 */
export function buildWaveOverlay(stage, waveId, wave, waveReport) {
  const routes = Array.isArray(wave.routes) ? wave.routes : [];
  const extras = Array.isArray(wave.extraRoutes) ? wave.extraRoutes : [];
  const directWeight = new Map();
  for (const s of wave.spawns || []) {
    const ri = Number.isInteger(s.routeIndex) ? s.routeIndex : 0;
    directWeight.set(ri, (directWeight.get(ri) || 0) + Math.max(1, num(s.count, 1)));
  }
  const extraWeight = new Map();
  for (const phases of Object.values(wave.branches || {})) for (const phase of phases || []) for (const s of phase || []) {
    const ri = Number.isInteger(s.routeIndex) ? s.routeIndex : 0;
    extraWeight.set(ri, (extraWeight.get(ri) || 0) + Math.max(1, num(s.count, 1)));
  }
  const pathInfo = [];
  const unknownRefs = [];
  const coverage = Object.fromEntries(LAYOUT_KEYS.map((k) => [k, makeEmptyTileCoverage()]));
  // index -> set of layout keys
  const addPath = (source, index, route, weight) => {
    const p = routePathForStage(stage, route);
    const motion = p.motion;
    const layoutTiles = p.tiles.filter(([r, c]) => inLayout(r, c));
    if (!p.pathKnown) {
      unknownRefs.push({ source, index, motion, missingLegs: p.missingLegs });
      pathInfo.push({ source, index, motion, pathKnown: false, tiles: [], pathSources: p.pathSources, missingLegs: p.missingLegs });
      return;
    }
    pathInfo.push({ source, index, motion, pathKnown: true, tiles: layoutTiles, pathSources: p.pathSources, approx: p.approx, weight });
    for (const [r, c] of layoutTiles) {
      const cov = coverage[keyOf(r, c)];
      if (source === 'routes') {
        if (motion === 'WALK') { cov.groundRouteRecords += 1; cov.groundUnitWeight += weight; cov.groundRouteIndices.push(index); }
        else { cov.airRouteRecords += 1; cov.airUnitWeight += weight; cov.airRouteIndices.push(index); }
      } else if (motion === 'WALK') { cov.groundExtraRouteRecords += 1; cov.branchGroundUnitWeight += weight; cov.groundExtraRouteIndices.push(index); }
      else { cov.airExtraRouteRecords += 1; cov.branchAirUnitWeight += weight; cov.airExtraRouteIndices.push(index); }
    }
  };
  routes.forEach((r, i) => addPath('routes', i, r, directWeight.get(i) || 0));
  extras.forEach((r, i) => addPath('extraRoutes', i, r, extraWeight.get(i) || 0));
  const anyHit = Object.values(coverage).some((c) => c.groundRouteRecords + c.airRouteRecords + c.groundExtraRouteRecords + c.airExtraRouteRecords > 0);
  return {
    waveId,
    kind: wave.bossId != null ? 'boss' : 'normal',
    overlapsLayoutDomain: anyHit,
    layoutDomainOnly: true,
    routePaths: pathInfo.filter((p) => p.pathKnown && p.tiles.length > 0),
    pathCoverage: {
      routesTotal: routes.length, routesKnown: pathInfo.filter((p) => p.source === 'routes' && p.pathKnown).length,
      routesUnknown: pathInfo.filter((p) => p.source === 'routes' && !p.pathKnown).length,
      extraRoutesTotal: extras.length, extraRoutesKnown: pathInfo.filter((p) => p.source === 'extraRoutes' && p.pathKnown).length,
      extraRoutesUnknown: pathInfo.filter((p) => p.source === 'extraRoutes' && !p.pathKnown).length,
      unknownRefs,
    },
    tileCoverage: anyHit ? coverage : {},
    notes: anyHit ? '' : 'No route tile intersects the normal layout domain rows 9..12 x cols 2..10 in native stage coordinates; boss-field routes are not projected here (see report policy/unknowns).',
  };
}

function aggregateOverlays(overlays) {
  const acc = {};
  for (const key of LAYOUT_KEYS) acc[key] = makeEmptyTileCoverage();
  const meta = {};
  for (const key of LAYOUT_KEYS) {
    meta[key] = { waveHits: 0, groundPathSignatures: new Set(), airPathSignatures: new Set() };
  }
  const motionTiles = { WALK: new Set(), FLY: new Set() };
  let waveCountWithLayoutRoutes = 0;
  for (const ov of overlays) {
    if (!ov || !ov.overlapsLayoutDomain) continue;
    waveCountWithLayoutRoutes += 1;
    for (const key of LAYOUT_KEYS) {
      const c = ov.tileCoverage[key];
      if (!c) continue;
      const a = acc[key];
      a.groundRouteRecords += c.groundRouteRecords;
      a.airRouteRecords += c.airRouteRecords;
      a.groundExtraRouteRecords += c.groundExtraRouteRecords;
      a.airExtraRouteRecords += c.airExtraRouteRecords;
      a.groundUnitWeight += c.groundUnitWeight;
      a.airUnitWeight += c.airUnitWeight;
      a.branchGroundUnitWeight += c.branchGroundUnitWeight;
      a.branchAirUnitWeight += c.branchAirUnitWeight;
      a.groundRouteIndices = uniq([...a.groundRouteIndices, ...c.groundRouteIndices]).sort((x, y) => x - y);
      a.airRouteIndices = uniq([...a.airRouteIndices, ...c.airRouteIndices]).sort((x, y) => x - y);
      a.groundExtraRouteIndices = uniq([...a.groundExtraRouteIndices, ...c.groundExtraRouteIndices]).sort((x, y) => x - y);
      a.airExtraRouteIndices = uniq([...a.airExtraRouteIndices, ...c.airExtraRouteIndices]).sort((x, y) => x - y);
      if (c.groundRouteRecords + c.airRouteRecords + c.groundExtraRouteRecords + c.airExtraRouteRecords > 0) meta[key].waveHits += 1;
    }
    for (const p of ov.routePaths || []) {
      const sig = p.tiles.map((t) => t.join(',')).join(';');
      for (const [r, c] of p.tiles) {
        const k = keyOf(r, c);
        if (p.motion === 'WALK') meta[k].groundPathSignatures.add(sig); else meta[k].airPathSignatures.add(sig);
        motionTiles[p.motion].add(k);
      }
    }
  }
  const maxGroundShapes = Math.max(0, ...LAYOUT_KEYS.map((k) => meta[k].groundPathSignatures.size));
  const maxAirShapes = Math.max(0, ...LAYOUT_KEYS.map((k) => meta[k].airPathSignatures.size));
  const distToSet = (r, c, set) => {
    let best = null;
    for (const k of set) {
      const [pr, pc] = k.split(',').map(Number);
      const d = Math.hypot(pr - r, pc - c);
      if (best === null || d < best) best = d;
    }
    return best === null ? null : round3(best);
  };
  const out = {};
  for (const [r, c] of LAYOUT_CELLS) {
    const k = keyOf(r, c);
    const a = acc[k];
    out[k] = {
      ...a,
      groundUniquePathShapes: meta[k].groundPathSignatures.size,
      airUniquePathShapes: meta[k].airPathSignatures.size,
      waveHits: meta[k].waveHits,
      bottleneckScore: maxGroundShapes > 0 ? round3(meta[k].groundPathSignatures.size / maxGroundShapes) : 0,
      airOverlapScore: maxAirShapes > 0 ? round3(meta[k].airPathSignatures.size / maxAirShapes) : 0,
      nearestGroundDistance: distToSet(r, c, motionTiles.WALK),
      nearestAirDistance: distToSet(r, c, motionTiles.FLY),
    };
  }
  return { tiles: out, waveCountWithLayoutRoutes, maxGroundShapes, maxAirShapes };
}

// ---------------------------------------------------------------------------------------------------------------
// stage report

function deviceSummaries(stage, layoutKeySet) {
  const list = [];
  const byRole = {};
  const unknownRoles = [];
  const at = new Map();
  (stage.devices || []).forEach((d, i) => {
    const active = d.active !== false && !d.hidden;
    const role = d.role ?? null;
    const rec = {
      index: i, key: d.key ?? null, alias: d.alias ?? null, role, name: d.name ?? null,
      pos: Array.isArray(d.pos) ? d.pos : null, dir: d.dir ?? null, active, hidden: !!d.hidden,
      onLayout: Array.isArray(d.pos) && inLayout(d.pos[0], d.pos[1]),
      roleKnown: !!DEVICE_ROLES[role],
      rangeTiles: Array.isArray(d.rangeTiles) ? d.rangeTiles : [],
      skillId: d.skill ? d.skill.skillId ?? null : null,
    };
    list.push(rec);
    if (!byRole[role]) byRole[role] = { total: 0, active: 0, roleKnown: !!DEVICE_ROLES[role], description: DEVICE_ROLES[role] ? DEVICE_ROLES[role].description : null };
    byRole[role].total += 1;
    if (active) byRole[role].active += 1;
    if (!DEVICE_ROLES[role] && !unknownRoles.includes(role)) unknownRoles.push(role);
    if (Array.isArray(d.pos)) {
      const k = keyOf(d.pos[0], d.pos[1]);
      if (!at.has(k)) at.set(k, []);
      at.get(k).push({ key: rec.key, alias: rec.alias, role, active, hidden: rec.hidden, dir: rec.dir, index: i });
    }
  });
  return {
    total: list.length,
    active: list.filter((d) => d.active).length,
    byRole,
    unknownRoles,
    list,
    at,
    layoutActiveDeviceCount: list.filter((d) => d.onLayout && d.active).length,
  };
}

function blowerTileCover(stage) {
  const out = new Map();
  const bbDefault = (stage.special && stage.special.blower && stage.special.blower.bb) || {};
  for (const d of stage.devices || []) {
    if (!d || d.role !== 'blower' || d.active === false || d.hidden) continue;
    const dir = String(d.dir || 'UP').toUpperCase();
    const bb = { ...(d.skill && d.skill.bb ? d.skill.bb : {}), ...(Object.keys(bbDefault).length ? bbDefault : {}) };
    const value = (k, fallback) => num(bb[k], fallback);
    const rel = {
      atkByRelation: {
        equal: value('blower_s_character[equal].atk', 0.3),
        opposite: value('blower_s_character[opposite].atk', -0.3),
        vertical: value('blower_s_character[vertical].atk', 0),
      },
      moveMulByRelation: {
        equal: 1 + value('blower_s_enemy[equal].move_speed', 0.5),
        opposite: 1 + value('blower_s_enemy[opposite].move_speed', -0.5),
        vertical: 1,
      },
    };
    for (const p of d.rangeTiles || []) {
      if (!Array.isArray(p)) continue;
      const r = num(p[0], -1);
      const c = num(p[1], -1);
      if (!inLayout(r, c)) continue;
      const k = keyOf(r, c);
      if (!out.has(k)) out.set(k, { covered: true, dirs: [], dirByDevice: [], atkByRelation: rel.atkByRelation, moveMulByRelation: rel.moveMulByRelation, sourceDeviceAliases: [] });
      const rec = out.get(k);
      if (!rec.dirs.includes(dir)) rec.dirs.push(dir);
      rec.dirByDevice.push({ alias: d.alias ?? null, dir });
      if (d.alias && !rec.sourceDeviceAliases.includes(d.alias)) rec.sourceDeviceAliases.push(d.alias);
    }
  }
  return out;
}

function specialTileCounts(stage) {
  const whole = {};
  const layout = {};
  const bump = (obj, name) => { obj[name] = (obj[name] || 0) + 1; };
  for (let r = 0; r < (stage.rows || []).length; r++) {
    const line = String(stage.rows[r] || '');
    for (let c = 0; c < line.length; c++) {
      const t = stage.tiles ? stage.tiles[line[c]] : null;
      const terrain = tileTerrain(t);
      const special = tileSpecial(t);
      if (terrain) bump(whole, terrain);
      else if (special) bump(whole, special);
      if (inLayout(r, c)) {
        if (terrain) bump(layout, terrain);
        else if (special) bump(layout, special);
      }
    }
  }
  return { whole, layout };
}

/** Full stage report, including 36 layout tile vectors and per-wave overlays. */
export function buildStageReport(stageId, stage, { modes, waves, waveReports, referenceWaveId }) {
  const rows = stage.rows || [];
  const width = rows.length ? String(rows[0]).length : 0;
  const normal = stage.deployTiles && stage.deployTiles.normal ? stage.deployTiles.normal : { melee: [], rangedOnly: [], changedByDevices: [] };
  const meleeSet = new Set((normal.melee || []).map(([r, c]) => keyOf(r, c)));
  const rangedOnlySet = new Set((normal.rangedOnly || []).map(([r, c]) => keyOf(r, c)));
  const changedByDevices = new Set((normal.changedByDevices || []).map(([r, c]) => keyOf(r, c)));
  const stageModes = modes.filter((m) => m.stageIds.includes(stageId));
  const inScopeModes = stageModes.filter((m) => m.inScope);
  // Current-phase coverage: only in-scope modes' rounds. (The training mode still lists m01; its waves are not folded
  // into the layout exposure and remain available in top-level waves for reference.)
  const waveModes = inScopeModes;
  const normalWaveIds = [];
  const bossWaveIds = [];
  for (const m of waveModes) {
    for (const r of m.rounds) {
      if (r.isBoss) { for (const wid of Object.values(r.bossTemplates || {})) if (wid && !bossWaveIds.includes(wid)) bossWaveIds.push(wid); }
      else if (r.template && !normalWaveIds.includes(r.template)) normalWaveIds.push(r.template);
    }
  }
  normalWaveIds.sort();
  bossWaveIds.sort();
  const reachableWaveIds = [...normalWaveIds, ...bossWaveIds];
  const missingWaves = reachableWaveIds.filter((id) => !waves[id]);
  const overlays = {};
  const missingOverlayWaves = [];
  for (const id of reachableWaveIds) {
    const wave = waves[id];
    if (!wave) { missingOverlayWaves.push(id); continue; }
    overlays[id] = buildWaveOverlay(stage, id, wave, waveReports[id]);
  }
  const normalOverlays = normalWaveIds.filter((id) => overlays[id]);
  const normalExposureAgg = aggregateOverlays(normalOverlays.map((id) => overlays[id]));
  const referenceId = referenceWaveId && overlays[referenceWaveId] ? referenceWaveId : null;
  const referenceAgg = referenceId ? aggregateOverlays([overlays[referenceId]]) : { tiles: {}, waveCountWithLayoutRoutes: 0 };
  const referenceExposure = {};
  for (const k of LAYOUT_KEYS) referenceExposure[k] = referenceAgg.tiles[k] || makeEmptyTileCoverage();

  const specialParams = {};
  for (const [name, def] of Object.entries(SPECIAL_MECHANISMS)) {
    const got = def.read(stage);
    if (got) specialParams[name] = got;
  }
  const specialFlags = Object.keys(specialParams);
  const unknownSpecialKeys = Object.keys(stage.special || {}).filter((k) => !SPECIAL_MECHANISMS[k]);
  const specialCounts = specialTileCounts(stage);
  const devices = deviceSummaries(stage, new Set(LAYOUT_KEYS));
  const blowerCover = blowerTileCover(stage);
  const ctx = {
    meleeSet, rangedOnlySet, changedByDevices, devicesAt: devices.at, blowerCover,
    normalExposure: normalExposureAgg.tiles, referenceExposure,
  };
  const tiles = LAYOUT_CELLS.map(([r, c]) => tileVector(stage, r, c, ctx));
  // blower coverage is device-driven, not a terrain glyph; add its counts to the special mechanism totals.
  {
    const wholeBlower = new Set();
    for (const d of stage.devices || []) {
      if (!d || d.role !== 'blower' || d.active === false || d.hidden) continue;
      for (const p of d.rangeTiles || []) if (Array.isArray(p)) wholeBlower.add(keyOf(p[0], p[1]));
    }
    if (wholeBlower.size) specialCounts.whole.blower = wholeBlower.size;
    const layoutBlower = tiles.filter((t) => t.flags.blower).length;
    if (layoutBlower) specialCounts.layout.blower = layoutBlower;
  }

  // static tile legend summary used by the stage
  const legendUsed = {};
  for (const g of Object.keys(stage.tiles || {})) {
    const t = stage.tiles[g];
    legendUsed[g] = {
      tileKey: t.tileKey, height: t.height ?? null, buildable: t.buildable ?? null, passable: t.passable ?? null,
      groundPassable: t.groundPassable === true, flyPassable: t.flyPassable === true,
      special: t.special ?? null, terrain: tileTerrain(t), known: !!KNOWN_TILE_KEYS[t.tileKey], bb: t.bb || {},
    };
  }
  // counts on the whole map and layout
  let wholeLow = 0;
  let wholeHigh = 0;
  for (let r = 0; r < rows.length; r++) for (const g of String(rows[r])) {
    const t = stage.tiles ? stage.tiles[g] : null;
    if (!t) continue;
    if (t.height === 'LOW') wholeLow += 1; else if (t.height === 'HIGH') wholeHigh += 1;
  }
  const layoutTiles = tiles;
  const layoutLow = layoutTiles.filter((t) => t.height === 'LOW').length;
  const layoutHigh = layoutTiles.filter((t) => t.height === 'HIGH').length;

  const unknownTileKeys = uniq(layoutTiles.filter((t) => t.unknownTileKey).map((t) => t.tileKey));
  const unknownTileSpecials = uniq(layoutTiles.filter((t) => t.unknownTileSpecial).map((t) => t.rawSpecial));

  // route / overlay coverage stats
  const normalPath = { routesTotal: 0, routesKnown: 0, routesUnknown: 0, extraRoutesTotal: 0, extraRoutesKnown: 0, extraRoutesUnknown: 0 };
  const bossPath = { routesTotal: 0, routesKnown: 0, routesUnknown: 0, extraRoutesTotal: 0, extraRoutesKnown: 0, extraRoutesUnknown: 0 };
  for (const id of normalWaveIds) if (overlays[id]) for (const k of ['routesTotal', 'routesKnown', 'routesUnknown', 'extraRoutesTotal', 'extraRoutesKnown', 'extraRoutesUnknown']) normalPath[k] += overlays[id].pathCoverage[k];
  for (const id of bossWaveIds) if (overlays[id]) for (const k of ['routesTotal', 'routesKnown', 'routesUnknown', 'extraRoutesTotal', 'extraRoutesKnown', 'extraRoutesUnknown']) bossPath[k] += overlays[id].pathCoverage[k];

  const groundLengths = [];
  const airLengths = [];
  for (const id of normalWaveIds) {
    const wr = waveReports[id];
    if (!wr) continue;
    for (const r of wr.routes) (r.motion === 'WALK' ? groundLengths : airLengths).push(r.waypointLengthTiles);
  }
  const stat = (arr) => arr.length ? { min: Math.min(...arr), max: Math.max(...arr), mean: round3(arr.reduce((a, b) => a + b, 0) / arr.length) } : null;
  const multiGroundTiles = LAYOUT_KEYS.filter((k) => (normalExposureAgg.tiles[k]?.groundRouteRecords || 0) >= 2);
  const topBottleneckTiles = LAYOUT_CELLS.map(([r, c]) => {
    const k = keyOf(r, c);
    const e = normalExposureAgg.tiles[k];
    return { row: r, col: c, key: k, bottleneckScore: e.bottleneckScore, groundUniquePathShapes: e.groundUniquePathShapes, groundRouteRecords: e.groundRouteRecords, groundUnitWeight: e.groundUnitWeight };
  }).filter((x) => x.groundRouteRecords > 0).sort((a, b) => b.bottleneckScore - a.bottleneckScore || b.groundRouteRecords - a.groundRouteRecords || a.key.localeCompare(b.key)).slice(0, 6);

  return {
    stageId,
    id: stage.id ?? stageId,
    name: stage.name ?? null,
    active: stage.active !== false,
    weight: stage.weight ?? null,
    modes: Array.isArray(stage.modes) ? [...stage.modes] : [],
    inScopeModes: inScopeModes.map((m) => m.modeId),
    modeCount: stageModes.length,
    size: { rows: rows.length, cols: width, declared: stage.size ?? null },
    layoutDomain: { ...LAYOUT_DOMAIN },
    legend: legendUsed,
    deploy: {
      normal: { melee: normal.melee || [], rangedOnly: normal.rangedOnly || [], changedByDevices: normal.changedByDevices || [] },
      layout: {
        meleeTiles: (normal.melee || []).map(([r, c]) => keyOf(r, c)).filter((k) => LAYOUT_KEYS.includes(k)),
        rangedOnlyTiles: (normal.rangedOnly || []).map(([r, c]) => keyOf(r, c)).filter((k) => LAYOUT_KEYS.includes(k)),
        meleeCount: layoutTiles.filter((t) => t.meleeDeployable).length,
        rangedOnlyCount: layoutTiles.filter((t) => t.rangedOnly).length,
        rangedDeployableCount: layoutTiles.filter((t) => t.rangedDeployable).length,
        changedByDevicesCount: layoutTiles.filter((t) => t.changedByDevices).length,
      },
      counts: { wholeLow, wholeHigh, layoutLow, layoutHigh },
    },
    specialFlags,
    specialParams,
    specialTileCounts: specialCounts,
    runes: Array.isArray(stage.runes) ? stage.runes.length : 0,
    runeKeys: Array.isArray(stage.runes) ? stage.runes.map((r) => r && r.key).filter(Boolean) : [],
    globalBuffs: Array.isArray(stage.globalBuffs) ? stage.globalBuffs.length : 0,
    mapChars: {
      total: (stage.mapChars || []).length,
      hidden: (stage.mapChars || []).filter((c) => c && c.hidden).length,
      visible: (stage.mapChars || []).filter((c) => c && !c.hidden).length,
    },
    options: stage.options ?? {},
    devices: {
      total: devices.total, active: devices.active, byRole: devices.byRole, unknownRoles: devices.unknownRoles,
      layoutActive: devices.layoutActiveDeviceCount, list: devices.list,
    },
    routes: {
      normalWaveIds, bossWaveIds,
      reachableWaveIds,
      missingWaves,
      normal: {
        routeRecords: normalPath.routesTotal, routePathsKnown: normalPath.routesKnown, routePathsUnknown: normalPath.routesUnknown,
        extraRouteRecords: normalPath.extraRoutesTotal, extraRoutePathsKnown: normalPath.extraRoutesKnown, extraRoutePathsUnknown: normalPath.extraRoutesUnknown,
        groundRouteRecords: normalOverlays.reduce((n, id) => n + (waveReports[id]?.counts.routesByMotion.WALK || 0), 0),
        airRouteRecords: normalOverlays.reduce((n, id) => n + (waveReports[id]?.counts.routesByMotion.FLY || 0), 0),
        groundWaypointLength: stat(groundLengths), airWaypointLength: stat(airLengths),
        wavesWithLayoutRoutes: normalExposureAgg.waveCountWithLayoutRoutes,
        pathsKnownByStage: normalOverlays.length - normalOverlays.filter((id) => overlays[id].pathCoverage.routesUnknown || overlays[id].pathCoverage.extraRoutesUnknown).length,
      },
      boss: {
        routeRecords: bossPath.routesTotal, routePathsKnown: bossPath.routesKnown, routePathsUnknown: bossPath.routesUnknown,
        extraRouteRecords: bossPath.extraRoutesTotal, extraRoutePathsKnown: bossPath.extraRoutesKnown, extraRoutePathsUnknown: bossPath.extraRoutesUnknown,
        projectedOntoNormalLayout: false,
      },
      junctions: {
        maxGroundRouteRecordsOnTile: Math.max(0, ...LAYOUT_KEYS.map((k) => normalExposureAgg.tiles[k]?.groundRouteRecords || 0)),
        maxGroundUniquePathShapesOnTile: normalExposureAgg.maxGroundShapes,
        maxAirUniquePathShapesOnTile: normalExposureAgg.maxAirShapes,
        tilesWithMultipleGroundRouteRecords: multiGroundTiles.length,
        bottleneckDefinition: 'bottleneckScore = unique ground path shapes through this tile / max over the 36 layout tiles, across distinct normal waves; groundRouteRecords counts ALL route records through the tile (duplicates included)',
        topBottleneckTiles,
      },
    },
    tiles: layoutTiles,
    waveOverlays: overlays,
    reference: {
      modeId: REFERENCE.modeId, round: REFERENCE.round, waveId: referenceId, stageId,
      referenceIncludedInModeStages: inScopeModes.some((m) => m.modeId === REFERENCE.modeId),
      note: 'reference is one concrete current context (act3autochess_h03); read waveOverlays[actual waveId] for another round',
    },
    unknowns: {
      specialKeys: unknownSpecialKeys,
      tileKeys: unknownTileKeys,
      tileSpecials: unknownTileSpecials,
      deviceRoles: devices.unknownRoles,
      waves: missingWaves,
      normalRoutePaths: { routesUnknown: normalPath.routesUnknown, extraRoutesUnknown: normalPath.extraRoutesUnknown },
      bossRoutePaths: { routesUnknown: bossPath.routesUnknown, extraRoutesUnknown: bossPath.extraRoutesUnknown },
      bossRoundLayoutProjection: bossWaveIds.length > 0 ? 'not implemented: boss routes are in boss-field coordinates (stage rows 1..5); normal 36-tile layout exposure excludes them' : null,
      notes: [
        'Unknown tile keys/specials/device roles are reported, not guessed; their flags remain false/0 in tile vectors.',
        'Boss/hidden waves are summarised in top-level waves and stage.waveOverlays but their routes do not intersect the normal layout domain (rows 9..12) and are not projected.',
      ],
    },
  };
}

// ---------------------------------------------------------------------------------------------------------------
// report assembly

function resolveReference(config) {
  const m = config.modes && config.modes[REFERENCE.modeId];
  const rd = m && m.rounds && m.rounds[String(REFERENCE.round)];
  return { modeId: REFERENCE.modeId, round: REFERENCE.round, waveId: rd && typeof rd.template === 'string' ? rd.template : null };
}

/** Build the complete deterministic map report object. Exported for tests. */
export function buildMapReport({ stages, waves, config }) {
  const modeInfo = buildModes(config);
  const ref = resolveReference(config);
  // waves used by any configured mode
  const usedWaveIds = [];
  for (const m of modeInfo.modes) for (const id of m.waveIds) if (!usedWaveIds.includes(id)) usedWaveIds.push(id);
  usedWaveIds.sort();
  const waveReports = {};
  const missingWaveIds = [];
  for (const id of usedWaveIds) {
    const wave = waves[id];
    if (!wave) { missingWaveIds.push(id); continue; }
    waveReports[id] = buildWaveReport(id, wave, modeInfo.usageByWave.get(id) || []);
  }
  const activeStageIds = Object.keys(stages).filter((id) => stages[id].active !== false);
  const inactiveStageIds = Object.keys(stages).filter((id) => stages[id].active === false);
  const availableStageIds = uniq(modeInfo.modes.filter((m) => m.inScope).flatMap((m) => m.stageIds));
  const stageReports = {};
  for (const id of Object.keys(stages)) {
    stageReports[id] = buildStageReport(id, stages[id], { modes: modeInfo.modes, waves, waveReports, referenceWaveId: ref.waveId });
  }
  const stageList = activeStageIds.map((id) => stageReports[id]);
  const specialFlagStages = {};
  for (const name of Object.keys(SPECIAL_MECHANISMS)) specialFlagStages[name] = stageList.filter((s) => s.specialFlags.includes(name)).map((s) => s.stageId);
  const specialLayoutTotals = {};
  const specialWholeTotals = {};
  for (const name of Object.keys(SPECIAL_MECHANISMS)) {
    specialLayoutTotals[name] = stageList.reduce((n, s) => n + (s.specialTileCounts.layout[name] || 0), 0);
    specialWholeTotals[name] = stageList.reduce((n, s) => n + (s.specialTileCounts.whole[name] || 0), 0);
  }
  const unknownTileKeys = uniq(stageList.flatMap((s) => s.unknowns.tileKeys));
  const unknownTileSpecials = uniq(stageList.flatMap((s) => s.unknowns.tileSpecials));
  const unknownDeviceRoles = uniq(stageList.flatMap((s) => s.unknowns.deviceRoles));
  const unknownSpecialKeys = uniq(stageList.flatMap((s) => s.unknowns.specialKeys));
  const normalUnknownPaths = stageList.reduce((n, s) => n + s.unknowns.normalRoutePaths.routesUnknown + s.unknowns.normalRoutePaths.extraRoutesUnknown, 0);
  const bossUnknownPaths = stageList.reduce((n, s) => n + s.unknowns.bossRoutePaths.routesUnknown + s.unknowns.bossRoutePaths.extraRoutesUnknown, 0);
  const waveList = Object.values(waveReports);
  const spawnGroupsTotal = waveList.reduce((n, w) => n + w.counts.spawnGroups, 0);
  const spawnGroupsValid = waveList.reduce((n, w) => n + w.counts.spawnRouting.valid, 0);
  const branchGroupsTotal = waveList.reduce((n, w) => n + w.counts.branchSpawnGroups, 0);
  const branchGroupsValid = waveList.reduce((n, w) => n + w.counts.branchRouting.valid, 0);
  const allRouteSummaries = waveList.flatMap((w) => w.routes);
  const allExtraSummaries = waveList.flatMap((w) => w.extraRoutes);
  const inScopeModes = modeInfo.modes.filter((m) => m.inScope);

  return {
    schemaVersion: SCHEMA_VERSION,
    version: config.version ?? null,
    inputs: {
      stagesPath: STAGES_REL, wavesPath: WAVES_REL, configPath: CONFIG_REL, registryPath: REGISTRY_REL,
      stageCount: Object.keys(stages).length, activeStageCount: activeStageIds.length, inactiveStageCount: inactiveStageIds.length,
      waveCount: Object.keys(waves).length, usedWaveCount: usedWaveIds.length, modeCount: modeInfo.modes.length, inScopeModeCount: inScopeModes.length,
    },
    policy: {
      coordinateSystem: 'stage coordinates on the normal field, rows bottom-first; layout domain rows 9..12, cols 2..10 (36 tiles); board tile == stage tile',
      tileSemantics: 'terrain/special/height/passable come from stages.json legend; known tile keys/terrain engine mapping in map_semantics_registry.mjs; unknown names are reported in unknowns and never guessed',
      deployClass: 'from stages[id].deployTiles.normal (authoritative; buildDeployMap with active devices): melee = low ground buildable ALL/MELEE, ranged = rangedOnly (melee tiles also accept ranged units); changedByDevices tracked separately',
      routeOverlay: 'WALK: stage.groundPathsWithDevices[start->end] then stage.groundPaths[start->end], else derived BFS (approx) or pathKnown=false; FLY: deterministic sampled straight line (labelled fly-sampled); unknown route paths are excluded from coverage and listed',
      routeIndex: 'wave.spawns[].routeIndex indexes wave.routes (server/sim/battle/spawns.js _routeFor; buildNormalWave routes = tpl.routes); branch spawns routeIndex index wave.extraRoutes (server/sim/content/bosses.js branchSpawn)',
      routeExposure: 'stage.tiles[].routeExposure aggregates DISTINCT normal (non-boss) waves reachable via in-scope modes listing the stage; static season-normal exposure, NOT the current round. Per-wave figures: stage.waveOverlays[waveId]; reference: mode_single_13 R10 act3autochess_h03',
      bottleneck: 'bottleneckScore = unique ground path shapes through tile / max unique ground path shapes over 36 layout tiles across distinct normal waves; groundRouteRecords counts duplicate route records too',
      units: 'groundUnitWeight/airUnitWeight sum template spawn counts (count per group) of direct wave.spawns whose route index passes the tile; branch* fields use branches->extraRoutes counts; placeholders/count changes at runtime are not applied',
      bossWaves: 'boss/hidden waves use the boss field (stage rows 1..5) and are summarised in waves/waveOverlays but NOT projected onto the normal 36-tile layout; recorded in unknowns',
      determinism: 'no timestamps, sorted wave ids, stable insertion order, byte-identical JSON on re-run',
    },
    layoutDomain: { ...LAYOUT_DOMAIN, keys: LAYOUT_KEYS },
    phase: {
      versionId: config.version && config.version.id ? config.version.id : null,
      season: config.season ?? null, seasonName: config.seasonName ?? null,
      availableStageIds: availableStageIds.filter((id) => stages[id] && stages[id].active !== false).sort(),
      activeStageIds: [...activeStageIds].sort(), inactiveStageIds: [...inactiveStageIds].sort(),
      inScopeModeIds: inScopeModes.map((m) => m.modeId),
      includesM06: activeStageIds.includes('act3autochess_m06'),
    },
    referenceContext: {
      ...ref,
      stageId: 'act3autochess_m06',
      includedInModeStages: !!config.modes && Array.isArray(config.modes[REFERENCE.modeId]?.stages) && config.modes[REFERENCE.modeId].stages.includes('act3autochess_m06'),
      note: 'Concrete current-round example: mode_single_13 R10 uses act3autochess_h03 and lists act3autochess_m06 among its stages. Use stage.waveOverlays[actual waveId] for other rounds.',
    },
    modes: modeInfo.modes,
    coverage: {
      stages: {
        total: Object.keys(stages).length, active: activeStageIds.length, inactive: inactiveStageIds.length,
        inScopeAvailable: availableStageIds.length,
        specialFlagStages,
      },
      tiles: {
        layoutTileVectors: stageList.length * LAYOUT_DOMAIN.count,
        layoutTilesPerStage: LAYOUT_DOMAIN.count,
        stagesWith36Tiles: stageList.filter((s) => s.tiles.length === LAYOUT_DOMAIN.count).length,
        specialLayoutTotals, specialWholeTotals,
        unknownTileKeys, unknownTileSpecials, unknownSpecialKeys, unknownDeviceRoles,
      },
      routes: {
        usedWaves: waveList.length, missingWaveIds,
        routeRecords: allRouteSummaries.length, extraRouteRecords: allExtraSummaries.length,
        routeRecordsByMotion: { WALK: allRouteSummaries.filter((r) => r.motion === 'WALK').length, FLY: allRouteSummaries.filter((r) => r.motion === 'FLY').length },
        spawnGroups: spawnGroupsTotal, spawnGroupsWithValidRouteIndex: spawnGroupsValid,
        branchSpawnGroups: branchGroupsTotal, branchSpawnGroupsWithValidExtraRouteIndex: branchGroupsValid,
        normalStageRoutePathsUnknown: normalUnknownPaths, bossStageRoutePathsUnknown: bossUnknownPaths,
        stageRouteOverlays: stageList.reduce((n, s) => n + Object.keys(s.waveOverlays).length, 0),
      },
      unknowns: {
        specialKeys: unknownSpecialKeys, tileKeys: unknownTileKeys, tileSpecials: unknownTileSpecials, deviceRoles: unknownDeviceRoles,
        missingWaves: missingWaveIds, normalRoutePathsUnknown: normalUnknownPaths, bossRoutePathsUnknown: bossUnknownPaths,
        bossRoundLayoutProjection: 'not implemented; boss waves are not folded into normal-layout tile exposure',
        missingStageIds: usedWaveIds.filter((id) => !waveReports[id]),
      },
    },
    waves: waveReports,
    stages: stageReports,
    compactFeatureLayout: {
      tile: ['terrain one-hot (mire/infection/speedup/duelGrass/smog/deepsea/none)', 'deployClass one-hot or (meleeDeployable, rangedDeployable)', 'height low/high', 'groundPassable/flyPassable', 'devicePresent + device role bits', 'blowerCovered', 'routeExposure.groundRouteRecords', 'routeExposure.airRouteRecords', 'routeExposure.groundUnitWeight', 'routeExposure.nearestGroundDistance', 'routeExposure.bottleneckScore', 'reference wave threat (optional per current wave)'],
      stage: ['layout deployable counts (melee/rangedOnly/changedByDevices)', 'special flags one-hot + special params (mire stacks/heavyWeight, infection damage/aspd, speedup multiplers, duelGrass restoreSec, blower equal/opposite values)', 'device role counts (crate/platform/mireController/blower/coldWind/cannon)', 'layout low/high counts', 'normal wave route count ground/air', 'normal route length mean', 'maxGroundRouteRecordsOnTile', 'maxGroundUniquePathShapesOnTile', 'map weight'],
      routeToken: ['motion (walk/fly)', 'start row/col normalized', 'end row/col normalized', 'waypointLengthTiles', 'waypointTurns', 'checkpointCount', 'spawnGroupCount or spawnUnits', 'isExtraRoute + branch flag'],
    },
    unknownPolicy: 'See coverage.unknowns and each stage.unknowns; unknown values are null/absent or 0 with explicit unknown list, never fabricated from names.',
    coverageNote: 'Route overlay is static (normal waves). For the live round use waveReports[waveId].spawnGroups + stages[stageId].waveOverlays[waveId] + tiles. Boss-round layout projection is explicitly not implemented.',
  };
}

export function readData() {
  return {
    stages: JSON.parse(fs.readFileSync(STAGES_PATH, 'utf8')),
    waves: JSON.parse(fs.readFileSync(WAVES_PATH, 'utf8')),
    config: JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')),
  };
}

/** Read data + build; optionally write pretty JSON (no timestamps => byte-identical reruns). */
export function generate({ outPath = REPORT_PATH, write = true } = {}) {
  const { stages, waves, config } = readData();
  const report = buildMapReport({ stages, waves, config });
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
    schemaVersion: report.schemaVersion,
    phase: report.phase,
    stages: c.stages,
    tiles: c.tiles,
    routes: c.routes,
    unknowns: c.unknowns,
  }, null, 2) + '\n');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
