// tools/ai/rl/lab/battle.mjs — "skip battle" by handing the running client battle to the server's headless runner.
//
// Moved from layout-lab-match.mjs labSkip(). The engine stays untouched: this follows the existing
// _runOnServer -> headless job -> _fieldDone path, so the normal settle flow records the same result as a
// browser-reported battle. Only normal, client-authoritative, still-running fields of this seat are supported.

const now = () => Date.now();

/**
 * What the dock may offer. Display-only; skipNormalBattle re-checks the live state before acting.
 * @returns {{available:number, other:string[], done:number}|null}
 */
export function skipAvailability(inner, pid, done = 0) {
  if (!inner) return null;
  const all = inner.fields || [];
  return {
    available: all.filter((f) => f && f.cc && !f.done && f.mode === 'client' && f.authority === pid && f.kind === 'normal').length,
    other: all.filter((f) => f && f.cc && !f.done && f.kind !== 'normal').map((f) => f.kind),
    done,
  };
}

/**
 * Finish this seat's running normal battle(s) synchronously on the server, using the same BattleSpec.
 * Does not abandon the match and does not call settle() itself: _fieldDone() releases the engine's normal flow.
 *
 * @returns {{ok:boolean, skipped?:number, ms?:number, round?:number, phase?:string, fields?:object[], error?:string, detail?:string}}
 */
export function skipNormalBattle(inner, pid, { onError = null } = {}) {
  if (!inner || inner.ended || inner.disposed) {
    return { ok: false, error: 'WRONG_PHASE', detail: 'no running match' };
  }
  const fields = (inner.fields || []).filter((f) => f && f.cc && !f.done && f.mode === 'client' && f.authority === pid);
  if (!fields.length) {
    return { ok: false, error: 'WRONG_PHASE', detail: 'no battle to skip (the battle is over or already reported)' };
  }
  const other = fields.filter((f) => f.kind !== 'normal');
  if (other.length) {
    return { ok: false, error: 'UNSUPPORTED', detail: `skip covers normal fields only (this battle: ${other.map((f) => f.kind).join(',')})` };
  }
  const t0 = now();
  const savedSlice = inner.headlessSliceMs;
  const results = [];
  let skipped = 0;
  try {
    // Run the headless job to its end synchronously (the engine's !Number.isFinite(headlessSliceMs) branch),
    // then release the field immediately instead of waiting for the field clock.
    inner.headlessSliceMs = Infinity;
    for (const f of fields) {
      const elapsed = Math.max(0, (inner._clockNow ? inner._clockNow() : inner.sched.now()) - f.startAt);
      inner._runOnServer(f, 'lab-skip');
      if (f.job || !f.result) continue;          // not completed synchronously -> engine's normal release applies
      if (!f.done) inner._fieldDone(f);           // cancels release timer -> _finishCombat -> ... -> settle()
      if (f.done) {
        skipped++;
        results.push({ field: f.fieldId, kind: f.kind, resultSource: f.resultSource, endGt: f.endGt ?? null, elapsedMs: elapsed });
      }
    }
  } catch (e) {
    try { onError?.(e); } catch { /* ignore */ }
    return { ok: false, error: 'INTERNAL', detail: String((e && e.message) || e).slice(0, 400) };
  } finally {
    inner.headlessSliceMs = savedSlice;
  }
  const out = { ok: skipped > 0, skipped, ms: now() - t0, round: inner.round, phase: inner.phase, fields: results };
  if (!out.ok) out.detail = 'the headless run did not complete';
  return out;
}
