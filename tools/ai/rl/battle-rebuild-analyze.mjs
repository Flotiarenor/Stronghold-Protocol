// tools/ai/rl/battle-rebuild-analyze.mjs — aggregation for rebuild-battles.mjs (pure function over its raw output).
//
// Everything here is a measurement, not a model:
//  * combat: Unit.stats (dmg / heal / taken / kills / attacks + elem gauge) and hpChanged events (damage by type);
//  * layers: the value Battle.addLayers / PlayerState.addLayers actually returned (clamped by the engine), attributed
//    to the source unit the engine itself passes (`opts.source` / dispatcher source.piece / item source.holder);
//  * equipment and positions: the recorded g.ready privateView (board/hand/temp) per round.

const r4 = (v) => Math.round((Number(v) || 0) * 1e4) / 1e4;
const add = (o, k, v) => { o[k] = (o[k] || 0) + v; };
const uniq = (a) => [...new Set(a)].sort((x, y) => x - y);

export function buildAggregates(out, DATA) {
  const U = new Map();
  const r0 = r4;
  const chessOf = (id) => (id && DATA.chess && DATA.chess[id]) || null;

  function ensure(uid, defId, kindHint) {
    if (!Number.isInteger(uid)) return null;
    let u = U.get(uid);
    if (u) {
      if (!u.defId && defId) u.defId = defId;
      return u;
    }
    const rec = chessOf(defId);
    const itemDef = defId && String(defId).startsWith('chess_item_');
    u = {
      uid, defId: defId ?? null, name: rec?.name ?? (itemDef ? (DATA.items?.[defId]?.name ?? defId) : defId),
      baseId: rec?.baseId ?? null, isGolden: !!rec?.isGolden, tier: rec?.tier ?? null, bonds: rec?.bonds ? [...rec.bonds] : [],
      kind: kindHint ?? (rec ? 'op' : itemDef ? 'item' : String(defId || '').startsWith('token_') ? 'token' : 'unknown'),
      onBoardRounds: [], handRounds: [], tempRounds: [], itemsByRound: {}, battleItems: {},
      directDmg: 0, ownedTokenDmg: 0, ownedTokenDmgByType: {}, ownedTokenKills: 0, ownedTokens: [], dmg: 0, dmgByType: {}, elemGauge: 0,
      heal: 0, healByKind: {}, taken: 0, kills: 0, attacks: 0,
      layerTotal: 0, layerByBond: {}, layerByCategory: {}, layerByEffect: {}, layerByRound: {}, itemLayers: 0,
      garrisons: (rec?.garrisonIds || []).map((gid) => {
        const g = DATA.garrisons?.[gid];
        return { garrisonId: gid, effectKey: g?.effectKey ?? null, eventType: g?.eventType ?? null, desc: g?.desc ?? null };
      }),
      battles: [],
    };
    U.set(uid, u);
    return u;
  }

  function notePiece(p, round, zone) {
    if (!p || !Number.isInteger(p.uid)) return;
    if (String(p.id || '').startsWith('chess_item_') || p.kind === 'item') return;
    const rec = chessOf(p.id);
    const u = ensure(p.uid, p.id, rec ? 'op' : 'token');
    if (!u) return;
    const key = zone === 'board' ? 'onBoardRounds' : zone === 'hand' ? 'handRounds' : 'tempRounds';
    if (!u[key].includes(round)) u[key].push(round);
    if (Array.isArray(p.items) && p.items.length) u.itemsByRound[round] = [...new Set([...(u.itemsByRound[round] || []), ...p.items])];
  }

  // ---- positions and equipment from the recorded ready frames ----
  for (const f of out.readyFrames || []) {
    for (const p of f.board || []) notePiece(p, f.round, 'board');
    for (const p of f.hand || []) notePiece(p, f.round, 'hand');
    for (const p of f.temp || []) notePiece(p, f.round, 'temp');
  }

  // ---- battles: per-unit combat stats; ownerless / uid-less tokens go to tokenTotals ----
  const tokenTotals = new Map();
  const layerRecon = [];
  for (const b of out.battles) {
    const p = b.perPlayer?.[out.pid] || null;
    if (p) {
      const byBond = {};
      for (const e of b.layerLog || []) if (e.added > 0) add(byBond, e.bondId, e.added);
      const gains = p.layerGains || {};
      const bonds = new Set([...Object.keys(byBond), ...Object.keys(gains)]);
      const ok = [...bonds].every((k) => Math.abs((byBond[k] || 0) - (gains[k] || 0)) < 1e-9);
      layerRecon.push({ round: b.round, battleIndex: b.index, ok, logged: byBond, result: gains });
    }
    for (const row of b.units || []) {
      const isBoardPiece = row.kind === 'op' || (row.kind === 'token' && row.uid != null);
      if (isBoardPiece) {
        const u = ensure(row.uid, row.defId, row.kind);
        if (!u) continue;
        const byType = {};
        for (const [t, v] of Object.entries(row.dmgByType || {})) byType[t] = r4(v);
        const detail = {
          round: b.round, battleIndex: b.index, kind: row.kind, defId: row.defId, name: row.name ?? u.name,
          dmg: r4(row.dmg), dmgByType: byType, elemGauge: r4(row.elemGauge), heal: r4(row.heal), healByKind: row.healByKind || {},
          taken: r4(row.taken), kills: row.kills ?? 0, attacks: row.attacks ?? 0, items: [...(row.items || [])],
          battleUnitId: row.battleUnitId, aliveEnd: row.alive, maxHp: row.baseMaxHp,
        };
        u.battles.push(detail);
        if (row.kind === 'op') {
          u.directDmg = r0(u.directDmg + row.dmg);
          u.dmg = r0(u.dmg + row.dmg);
          for (const [t, v] of Object.entries(row.dmgByType || {})) add(u.dmgByType, t, v);
          u.elemGauge = r0(u.elemGauge + (row.elemGauge || 0));
          u.heal = r0(u.heal + (row.heal || 0));
          for (const [k, v] of Object.entries(row.healByKind || {})) add(u.healByKind, k, v);
          u.taken = r0(u.taken + (row.taken || 0));
          u.kills += row.kills || 0;
          u.attacks += row.attacks || 0;
        }
        if (row.items && row.items.length) u.battleItems[b.round] = [...row.items];
      } else if (row.ownerUnitId != null) {
        // a token that the engine links to its owner operator (ownerUnit); its output is reported separately below
        const owner = ensure(row.ownerUid, row.ownerDefId, 'op');
        if (owner) {
          owner.ownedTokenDmg = r0(owner.ownedTokenDmg + (row.dmg || 0));
          owner.ownedTokenKills += row.kills || 0;
          for (const [t, v] of Object.entries(row.dmgByType || {})) add(owner.ownedTokenDmgByType, t, v);
          owner.ownedTokens.push({ defId: row.defId, name: row.name, dmg: r4(row.dmg), kills: row.kills ?? 0, round: b.round });
        }
      } else if (row.side === 'ally' && row.ownerId === out.pid) {
        // ownerless ally token: the 莱塔尼亚 bond summons (enemy_9025_aclts / enemy_9026_acltm in both matches)
        const key = `${row.kind}|${row.defId}`;
        let t = tokenTotals.get(key);
        if (!t) {
          t = {
            kind: row.kind, defId: row.defId, name: row.name ?? DATA.tokens?.[row.defId]?.name ?? row.defId,
            dmg: 0, dmgByType: {}, kills: 0, heal: 0, taken: 0, attacks: 0, rounds: [], unitInstances: 0,
          };
          tokenTotals.set(key, t);
        }
        t.dmg = r0(t.dmg + row.dmg);
        for (const [ty, v] of Object.entries(row.dmgByType || {})) add(t.dmgByType, ty, v);
        t.kills += row.kills || 0; t.heal = r0(t.heal + row.heal); t.taken = r0(t.taken + row.taken);
        t.attacks += row.attacks || 0; t.unitInstances++;
        if (!t.rounds.includes(b.round)) t.rounds.push(b.round);
      }
    }
  }

  // ---- layers: in-battle gains (Battle.addLayers) ----
  function addUnitLayer(uid, defId, kindHint, bondId, added, category, effect, round) {
    const u = ensure(uid, defId, kindHint);
    if (!u) return false;
    u.layerTotal += added;
    add(u.layerByBond, bondId, added);
    add(u.layerByCategory, category, added);
    add(u.layerByEffect, effect, added);
    add(u.layerByRound, round, added);
    if (category === 'item') u.itemLayers += added;
    return true;
  }
  const unattributed = [];
  for (const b of out.battles) {
    for (const e of b.layerLog || []) {
      if (!(e.added > 0)) continue;
      const reason = e.reason || '';
      const category = reason === 'garrison' ? 'trait' : reason === 'item' ? 'item' : reason === 'bond' ? 'bond' : reason === 'band' ? 'band' : reason === 'choice' ? 'choice' : `other:${reason}`;
      const src = e.source;
      if (!src || !Number.isInteger(src.uid)) { unattributed.push({ source: 'battle', round: b.round, bondId: e.bondId, added: e.added, reason, category }); continue; }
      addUnitLayer(src.uid, src.defId, 'op', e.bondId, e.added, category, `battle:${reason}`, b.round);
    }
  }
  // ---- layers: prep-side gains (PlayerState.addLayers), attributed to the garrison piece / item holder ----
  for (const e of out.metaLayerEvents || []) {
    if (!(e.added > 0)) continue;
    const src = e.source || {};
    const reason = e.reason || '';
    let uid = null, defId = null, category = 'other', effect = reason;
    if (src.kind === 'item' && src.holder) {
      uid = src.holder.uid; defId = src.holder.id; category = 'item'; effect = src.key || `item:${src.piece?.id ?? ''}`;
    } else if (src.piece) {
      uid = src.piece.uid; defId = src.piece.id;
      category = src.kind === 'item' ? 'item' : src.kind === 'garrison' ? 'trait' : (src.kind || 'other');
      if (src.garrisonId) effect = `${reason}#${src.garrisonId}`;
    } else if (src.kind === 'band') { category = 'band'; effect = `band:${src.bandId ?? ''}`; }
    if (!Number.isInteger(uid)) {
      const cat = category === 'other' && ['choice', 'band', 'item', 'bond'].includes(reason) ? reason : category;
      unattributed.push({ source: 'meta', round: e.round, bondId: e.bondId, added: e.added, reason, category: cat, srcKind: src.kind ?? null });
      continue;
    }
    addUnitLayer(uid, defId, 'op', e.bondId, e.added, category, effect, e.round);
  }

  // ---- finalize unit rows ----
  const units = [...U.values()].map((u) => {
    const itemsEver = new Set();
    for (const its of Object.values(u.itemsByRound)) for (const it of its) itemsEver.add(it);
    for (const its of Object.values(u.battleItems)) for (const it of its) itemsEver.add(it);
    const battlesOnBoard = new Set(u.battles.filter((d) => d.kind === 'op').map((d) => d.round));
    const layerRounds = Object.keys(u.layerByRound).map(Number).sort((a, b) => a - b);
    return {
      ...u,
      onBoardRounds: uniq(u.onBoardRounds), handRounds: uniq(u.handRounds), tempRounds: uniq(u.tempRounds),
      appearedRounds: uniq([...u.onBoardRounds, ...u.handRounds, ...u.tempRounds]),
      battlesOnBoardRounds: uniq([...battlesOnBoard]), battleRounds: uniq(u.battles.map((d) => d.round)), layerRounds,
      layerByRound: Object.fromEntries(layerRounds.map((r) => [r, u.layerByRound[r]])),
      itemsEver: [...itemsEver], itemNamesEver: [...itemsEver].map((id) => DATA.items?.[id]?.name ?? id),
      name: u.name ?? u.defId,
    };
  }).sort((a, b) => a.uid - b.uid);

  // ---- character-level totals (a golden upgrade / a second copy is a new uid but the same character) ----
  const C = new Map();
  for (const u of units) {
    if (u.kind !== 'op' || !u.defId || !chessOf(u.defId)) continue;
    const rec = chessOf(u.defId);
    const key = rec.baseId || u.defId.replace(/_b$/, '_a');
    let c = C.get(key);
    if (!c) {
      c = {
        baseId: key, name: rec.name ?? u.defId, defIds: [], uids: [], layerTotal: 0, layerByBond: {}, layerByCategory: {}, layerByEffect: {},
        dmg: 0, directDmg: 0, ownedTokenDmg: 0, ownedTokenDmgByType: {}, dmgByType: {}, kills: 0, heal: 0, taken: 0, attacks: 0,
        onBoardRounds: [], handRounds: [], itemsEver: [],
        garrisons: [],
      };
      C.set(key, c);
    }
    c.defIds.push(u.defId); c.uids.push(u.uid); c.uids.sort((a, b) => a - b);
    c.layerTotal += u.layerTotal;
    for (const [k, v] of Object.entries(u.layerByBond)) add(c.layerByBond, k, v);
    for (const [k, v] of Object.entries(u.layerByCategory)) add(c.layerByCategory, k, v);
    for (const [k, v] of Object.entries(u.layerByEffect)) add(c.layerByEffect, k, v);
    c.dmg = r0(c.dmg + u.dmg); c.directDmg = r0(c.directDmg + u.directDmg); c.ownedTokenDmg = r0(c.ownedTokenDmg + u.ownedTokenDmg);
    for (const [k, v] of Object.entries(u.dmgByType)) add(c.dmgByType, k, v);
    for (const [k, v] of Object.entries(u.ownedTokenDmgByType || {})) add(c.ownedTokenDmgByType, k, v);
    c.kills += u.kills; c.heal = r0(c.heal + u.heal); c.taken = r0(c.taken + u.taken); c.attacks += u.attacks;
    c.onBoardRounds = uniq([...c.onBoardRounds, ...u.onBoardRounds]); c.handRounds = uniq([...c.handRounds, ...u.handRounds]);
    c.itemsEver = [...new Set([...c.itemsEver, ...u.itemsEver])];
    for (const g of u.garrisons || []) if (!c.garrisons.some((x) => x.garrisonId === g.garrisonId)) c.garrisons.push(g);
  }
  const characters = [...C.values()].map((c) => ({
    ...c, defIds: [...new Set(c.defIds)], itemNamesEver: c.itemsEver.map((id) => DATA.items?.[id]?.name ?? id),
  })).sort((a, b) => b.layerTotal - a.layerTotal || b.dmg - a.dmg);

  // ---- ledger ----
  const layerByBond = {}, layerByCategory = {}, layerByEffect = {}, layerByRound = {}, layerByUid = {};
  let attributed = 0;
  for (const u of units) {
    if (u.layerTotal > 0) layerByUid[u.uid] = u.layerTotal;
    attributed += u.layerTotal;
    for (const [k, v] of Object.entries(u.layerByBond)) add(layerByBond, k, v);
    for (const [k, v] of Object.entries(u.layerByCategory)) add(layerByCategory, k, v);
    for (const [k, v] of Object.entries(u.layerByEffect)) add(layerByEffect, k, v);
    for (const [k, v] of Object.entries(u.layerByRound)) add(layerByRound, k, v);
  }
  const unattributedLayers = unattributed.reduce((s, x) => s + x.added, 0);
  const unattributedByBond = {}, unattributedByCategory = {}, unattributedByRound = {};
  for (const e of unattributed) {
    add(unattributedByBond, e.bondId, e.added);
    add(unattributedByCategory, e.category || 'other', e.added);
    add(unattributedByRound, e.round, e.added);
  }
  const byBondAll = { ...layerByBond };
  for (const [k, v] of Object.entries(unattributedByBond)) add(byBondAll, k, v);
  const byCategoryAll = { ...layerByCategory };
  for (const [k, v] of Object.entries(unattributedByCategory)) add(byCategoryAll, k, v);
  const battleLayerTotal = out.battles.reduce((s, b) => s + (b.layerLog || []).reduce((x, e) => x + (e.added || 0), 0), 0);
  const metaLayerTotal = out.metaLayerEvents.reduce((s, e) => s + (e.added || 0), 0);
  const tokens = [...tokenTotals.values()].sort((a, b) => b.dmg - a.dmg);
  const layersFinal = out.meta.bondsFinal || {};
  const ledgerOk = attributed + unattributedLayers === out.meta.layersTotal
    && Math.abs(battleLayerTotal + metaLayerTotal - out.meta.layersTotal) < 1e-9
    && Object.keys(layersFinal).every((k) => Math.abs((byBondAll[k] || 0) - layersFinal[k]) < 1e-9)
    && [...Object.keys(byBondAll)].every((k) => Math.abs((layersFinal[k] || 0) - byBondAll[k]) < 1e-9);

  out.units = units;
  out.unitTotals = units;
  out.characterTotals = characters;
  out.tokenTotals = tokens;
  out.layerLedger = {
    finalBonds: layersFinal, finalTotal: out.meta.layersTotal, finalActive: out.meta.layersActive,
    battleTotal: battleLayerTotal, metaTotal: metaLayerTotal, attributed, unattributed: unattributedLayers,
    unattributedEvents: unattributed, unattributedByBond, unattributedByCategory, unattributedByRound,
    byBond: byBondAll, byCategory: byCategoryAll, unitByBond: layerByBond, unitByCategory: layerByCategory,
    byEffect: layerByEffect, byRound: layerByRound, byUid: layerByUid, reconciles: ledgerOk,
    layerLogMatchesBattleResult: layerRecon,
  };

  // ---- layer timeline: does the event ledger reproduce every recorded ready-frame bond layer snapshot? ----
  // Every intent and every scheduler callback is ordered by out._clock; readyClock[R] is the clock just before the
  // recorded g.ready of round R was handled. Events up to that clock are exactly what the recorded ready state shows
  // (an onPrepEnd gain fired BY the g.ready, and battle R's gains, come after the snapshot).
  {
    const metaEvents = [], battleEvents = [], battleByRound = {}, metaByRound = {};
    for (const e of out.metaLayerEvents || []) {
      if (!(e.added > 0)) continue;
      metaEvents.push({ clock: e.clock ?? null, round: e.round, bondId: e.bondId, added: e.added });
      (metaByRound[e.round] ||= {});
      add(metaByRound[e.round], e.bondId, e.added);
    }
    for (const b of out.battles || []) {
      for (const e of b.layerLog || []) {
        if (!(e.added > 0)) continue;
        battleEvents.push({ clock: e.clock ?? null, round: b.round, bondId: e.bondId, added: e.added });
        (battleByRound[b.round] ||= {});
        add(battleByRound[b.round], e.bondId, e.added);
      }
    }
    const timeline = [];
    for (const f of (out.readyFrames || []).slice().sort((a, b) => a.round - b.round)) {
      const R = f.round;
      const threshold = out.readyClock ? out.readyClock[R] : null;
      const cum = {};
      for (const e of [...metaEvents, ...battleEvents]) if (threshold != null && e.clock != null && e.clock <= threshold) add(cum, e.bondId, e.added);
      const readyRecorded = {};
      for (const bb of f.bonds || []) readyRecorded[bb.bondId] = bb.layers;
      const computedAtReady = Object.fromEntries(Object.entries(cum).sort((a, b) => b[1] - a[1]));
      const bonds = new Set([...Object.keys(readyRecorded), ...Object.keys(computedAtReady)]);
      const diffs = [];
      for (const k of bonds) if ((readyRecorded[k] || 0) !== (computedAtReady[k] || 0)) diffs.push({ bondId: k, recorded: readyRecorded[k] || 0, computed: computedAtReady[k] || 0 });
      const metaBefore = {};
      for (const e of metaEvents) if (e.round === R && threshold != null && e.clock != null && e.clock <= threshold) add(metaBefore, e.bondId, e.added);
      timeline.push({
        round: R, ok: diffs.length === 0, diffs, readyRecorded, computedAtReady,
        metaGainedBeforeReady: metaBefore, battleGainedInRound: battleByRound[R] || {},
      });
    }
    out.layerTimeline = timeline;
    out.validation.layerTimelineOk = timeline.filter((x) => x.ok).length;
    out.validation.layerTimelineCount = timeline.length;
  }

  // ---- tops ----
  const ops = units.filter((u) => u.kind === 'op');
  const strip = (x, fields) => Object.fromEntries(fields.map((f) => [f, x[f]]));
  const sortTop = (arr, key, n) => [...arr].filter((x) => (x[key] || 0) > 0).sort((a, b) => (b[key] || 0) - (a[key] || 0) || (a.uid || 0) - (b.uid || 0)).slice(0, n);
  const LF = ['uid', 'defId', 'name', 'isGolden', 'layerTotal', 'layerByBond', 'layerByCategory', 'layerByEffect', 'layerRounds', 'onBoardRounds', 'handRounds', 'battlesOnBoardRounds', 'itemsEver', 'itemNamesEver'];
  const DF = ['uid', 'defId', 'name', 'isGolden', 'dmg', 'directDmg', 'ownedTokenDmg', 'ownedTokenDmgByType', 'dmgByType', 'kills', 'heal', 'taken', 'attacks', 'battleRounds', 'onBoardRounds', 'battlesOnBoardRounds', 'itemsEver', 'itemNamesEver'];
  const CF = ['baseId', 'name', 'uids', 'defIds', 'layerTotal', 'layerByBond', 'layerByCategory', 'dmg', 'ownedTokenDmg', 'ownedTokenDmgByType', 'dmgByType', 'kills', 'heal', 'taken', 'onBoardRounds', 'itemsEver', 'itemNamesEver'];
  out.tops = {
    layersByUid: sortTop(ops, 'layerTotal', 15).map((x) => strip(x, LF)),
    layersByCharacter: [...characters].filter((c) => c.layerTotal > 0).sort((a, b) => b.layerTotal - a.layerTotal).slice(0, 15).map((c) => strip(c, CF)),
    dmgByUid: sortTop(ops, 'dmg', 15).map((x) => strip(x, DF)),
    dmgByCharacter: [...characters].filter((c) => c.dmg > 0).sort((a, b) => b.dmg - a.dmg).slice(0, 15).map((c) => strip(c, CF)),
    healingByUid: sortTop(ops, 'heal', 10).map((x) => ({ uid: x.uid, defId: x.defId, name: x.name, heal: x.heal })),
    killsByUid: sortTop(ops, 'kills', 10).map((x) => ({ uid: x.uid, defId: x.defId, name: x.name, kills: x.kills })),
    takenByUid: sortTop(ops, 'taken', 10).map((x) => ({ uid: x.uid, defId: x.defId, name: x.name, taken: x.taken })),
  };
  out.rounds = (out.readyFrames || []).map((f) => ({
    round: f.round, readyStep: f.step, funds: f.funds, bondsAtReady: f.bonds, board: f.board, hand: f.hand, temp: f.temp,
    battleIndex: (out.battles.find((b) => b.round === f.round) || {}).index ?? null,
    battleKind: (out.battles.find((b) => b.round === f.round) || {}).kind ?? null,
  }));
  // verification: battle layer log == result layerGains, ledger reconciles with the recorded final layer totals
  out.validation.layerLogReconciles = layerRecon.every((x) => x.ok);
  out.validation.layerLedgerReconciles = ledgerOk;
  out.validation.tokenDamage = { tokenDmgTotal: r0(tokens.reduce((s, t) => s + t.dmg, 0)), tokens };
  out.validation.unitDmgSum = r0(ops.reduce((s, u) => s + u.directDmg, 0));
  out.validation.playerDamageRaw = r0(out.battles.reduce((s, b) => s + (b.perPlayer?.[out.pid]?.damageDealt || 0), 0));
  out.validation.playerDamageRoundedPerRound = out.battles.reduce((s, b) => s + Math.round(b.perPlayer?.[out.pid]?.damageDealt || 0), 0);
}
