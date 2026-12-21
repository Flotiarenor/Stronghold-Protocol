// tools/ai/rl/lab/digest.mjs — deterministic snapshots and digest comparison shared by the AI lab drivers.
//
// Moved verbatim from browser-recorder-match.mjs. The digest algorithm and the legacy compatibility rules are
// part of the recorded-data contract; do not "improve" them here.

import { createHash } from 'node:crypto';

const RNG_STREAMS = ['rngSetup', 'rngShop', 'rngWaves', 'rngDraft', 'rngBots', 'rngMeta'];

/**
 * Digest algorithm version. Rows without it (attempt-001/002/003) use the old algorithm: digest =
 * sha256(stableStringify({view, ...extra})) with un-normalised stats.dmgDealt. The current algorithm hashes the
 * canonical view (canonicalView, without stats.dmgDealt).
 */
export const DIGEST_ALGO = 'sp-browser/digest-v2-canonical';

export function stableStringify(value) {
  if (value === undefined) return 'null';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Canonical view used for digest comparison: drop stats.dmgDealt, keep every other field. Returns a new object;
 * the recorded view keeps its original value. Only for hashing/comparison.
 */
export function canonicalView(view) {
  if (!view || typeof view !== 'object' || Array.isArray(view)) return view;
  const stats = view.stats;
  if (!stats || typeof stats !== 'object' || Array.isArray(stats) || !Object.prototype.hasOwnProperty.call(stats, 'dmgDealt')) return view;
  const { dmgDealt: _omit, ...restStats } = stats;
  return { ...view, stats: restStats };
}

/** Same authority-state summary as human-recorder.mjs snapshotState (digest over the canonical view). */
export function snapshotState(m, ps) {
  const view = ps.privateView();
  const rng = {};
  for (const k of RNG_STREAMS) rng[k] = typeof m[k]?.state === 'function' ? m[k].state() : null;
  const itemDebt = [...m.itemPool.debt.entries()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const extra = {
    round: m.round, phase: m.phase, uidSeq: m.uidSeq, deadline: m.deadline, rng,
    pool: m.pool.snapshot(), itemDebt, teamLp: m.teamLp ?? null,
    bossPool: m.bossPool ? { hp: m.bossPool.hp, maxHp: m.bossPool.maxHp } : null,
  };
  return {
    view, rng, extra, digestAlgo: DIGEST_ALGO,
    digest: sha256(stableStringify({ view: canonicalView(view), ...extra })),
    summary: {
      round: m.round, phase: m.phase, funds: ps.funds, lp: ps.lp, board: ps.board ? ps.board.size : null,
      hand: Array.isArray(ps.hand) ? ps.hand.filter(Boolean).length : null, uidSeq: m.uidSeq, deadline: m.deadline,
      teamLp: m.teamLp ?? null, bossPool: extra.bossPool,
      rngDigest: sha256(stableStringify(rng)).slice(0, 16),
    },
  };
}

/**
 * Rollback check: expected = the recorded checkpoint row, actual = snapshotState() of the replay.
 * - New checkpoint (expected.digestAlgo === DIGEST_ALGO): the digests must match.
 * - Legacy checkpoint (no digestAlgo): canonical view, summary (if present), and the re-hashed legacy digest with
 *   expected.dmgDealt substituted must all match. Other fields may not differ.
 */
export function compareCheckpoint(expected, actual) {
  const newAlgo = !!expected && expected.digestAlgo === DIGEST_ALGO;
  const digestEqual = !!expected && !!actual && actual.digest === expected.digest;
  const hasState = !!(expected && expected.state && typeof expected.state === 'object');
  const canonicalViewEqual = hasState && !!actual && actual.view && typeof actual.view === 'object'
    ? stableStringify(canonicalView(expected.state)) === stableStringify(canonicalView(actual.view))
    : false;
  // intent rows keep only digest+state (no summary): compare summary only when expected has one.
  const summaryEqual = !!expected && expected.summary != null
    ? (!!actual && stableStringify(expected.summary) === stableStringify(actual.summary ?? null))
    : true;
  let legacyDigestEqual = false;
  if (!newAlgo && hasState && actual && actual.view && typeof actual.view === 'object' && actual.extra && typeof actual.extra === 'object') {
    const expDmg = expected.state.stats && typeof expected.state.stats === 'object' ? expected.state.stats.dmgDealt : undefined;
    let view = actual.view;
    if (expDmg !== undefined && view.stats && typeof view.stats === 'object') view = { ...view, stats: { ...view.stats, dmgDealt: expDmg } };
    legacyDigestEqual = sha256(stableStringify({ view, ...actual.extra })) === expected.digest;
  }
  const legacyOk = hasState ? (canonicalViewEqual && summaryEqual && legacyDigestEqual) : digestEqual;
  const ok = newAlgo ? digestEqual : legacyOk;
  return { ok, legacy: !newAlgo, digestEqual, canonicalViewEqual, summaryEqual, legacyDigestEqual };
}

/**
 * Resume snapshot: the checkpoint digest includes the seat playerId (a process/session id). Replace only
 * view.playerId in the actual snapshot with the recorded id and recompute the canonical digest; then compare.
 */
export function normalizeResumeSnapshot(snap, recordedPlayerId) {
  if (!snap || typeof snap !== 'object' || !snap.view || typeof snap.view !== 'object' || !snap.extra || recordedPlayerId == null) return snap;
  const view = snap.view.playerId === recordedPlayerId ? snap.view : { ...snap.view, playerId: recordedPlayerId };
  return { ...snap, view, digest: sha256(stableStringify({ view: canonicalView(view), ...snap.extra })) };
}

export function compareResumeCheckpoint(expected, actual, recordedPlayerId) {
  return compareCheckpoint(expected, normalizeResumeSnapshot(actual, recordedPlayerId));
}
