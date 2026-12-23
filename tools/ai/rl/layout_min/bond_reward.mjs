// Static bond reward shared by human-state serve_min and heuristic-clear replay.
// Raw values follow the user's table (highest achieved tier, not cumulative):
//   Lethania 3/6 = 300/600, Precision 2/3 = 400/800,
//   Arcane 2/3 = 400/600 (800 total when a stealth enemy is present),
//   every other active bond = 200 (including emptyShip/协防干员).
// The RL scalar uses a bounded effective score (raw / 3, capped at 1000) so
// many small bond bonuses cannot dominate the leak penalty; raw stays logged.
export const BOND_RAW_REF = 3000;
export const BOND_EFFECTIVE_CAP = 1000;

export function rawBondValue(bondId, count, stealthEnemy = false) {
  const n = Math.max(0, Number(count) || 0);
  if (bondId === 'lethaniaShip') return n >= 6 ? 600 : n >= 3 ? 300 : 0;
  if (bondId === 'preciShip') return n >= 3 ? 800 : n >= 2 ? 400 : 0;
  if (bondId === 'arcaneShip') return n >= 3 ? (stealthEnemy ? 800 : 600) : n >= 2 ? 400 : 0;
  return 0; // non-key bonds are scored only when active, see scoreBondCounts
}

export function effectiveBondScore(raw) {
  return Math.min(BOND_EFFECTIVE_CAP, Math.max(0, Number(raw) || 0) / 3);
}

/**
 * Score all bonds from distinct-base counts keyed by bondId.
 * A non-key bond receives 200 only when its first threshold is reached.
 */
export function scoreBondCounts(data, counts, stealthEnemy = false) {
  const bonds = data?.bonds || {};
  const parts = {};
  let raw = 0;
  for (const [bid, b] of Object.entries(bonds)) {
    if (!b || typeof b !== 'object') continue;
    const count = Math.max(0, Number(counts?.[bid] || 0));
    if (bid === 'lethaniaShip' || bid === 'preciShip' || bid === 'arcaneShip') {
      const value = rawBondValue(bid, count, stealthEnemy);
      parts[bid] = { count, value, key: true };
      raw += value;
      continue;
    }
    const th = Array.isArray(b.thresholds) && b.thresholds.length ? b.thresholds.slice().sort((x, y) => x - y) : [b.activeCount || 1];
    const active = count >= Number(th[0] || 1);
    const value = active ? 200 : 0;
    parts[bid] = { count, value, key: false, active, thresholds: th };
    raw += value;
  }
  return { raw, effective: effectiveBondScore(raw), parts };
}
