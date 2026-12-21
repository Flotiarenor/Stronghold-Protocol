// tools/ai/rl/lab/result.mjs — the battle label shared by the layout lab and short4.
//
// "damageDealt" is rounded so a browser-reported battle and the same battle computed headlessly by
// skipNormalBattle produce the same label. Keep this definition stable for exported samples.

/** @param {any} pp one player's result entry from Match.lastResults */
export function summarizeResult(pp) {
  if (!pp) return null;
  const leaked = (pp.leaked || []).filter((l) => l && l.counted !== false);
  const gains = pp.layerGains && typeof pp.layerGains === 'object' ? pp.layerGains : {};
  return {
    leaks: leaked.length,
    killed: Number(pp.killed) || 0,
    total: Number(pp.total) || 0,
    perfect: !!pp.perfect,
    layerGains: gains,
    layerGainSum: Object.values(gains).reduce((s, v) => s + (Number(v) || 0), 0),
    damageDealt: Math.round(Number(pp.damageDealt) || 0),
    coins: Number(pp.coins) || 0,
  };
}
