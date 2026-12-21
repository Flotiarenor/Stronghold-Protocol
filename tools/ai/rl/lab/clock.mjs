// tools/ai/rl/lab/clock.mjs — deterministic virtual scheduler shared by the AI lab drivers.
//
// This is the PacedScheduler that used to live in browser-recorder-match.mjs. The implementation is unchanged:
// replay drives it in virtual time, then resume() turns every pending timer into a real timer with the remaining delay.

const MAX_DELAY = 2 ** 31 - 1;
const clampDelay = (ms) => {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_DELAY, n);
};

export class PacedScheduler {
  constructor({ start = Date.now(), instantCombat = true, onError = null } = {}) {
    this.virtual = true;
    this.instant = instantCombat !== false;
    this.live = false;
    this.t = Number(start) || Date.now();
    this._seq = 0;
    /** @type {Array<{ id:number, at:number, seq:number, fn:Function, every:number, cancelled:boolean, real:any }>} */
    this._q = [];
    this._onError = onError;
    this.disposed = false;
    this.executed = 0;
    this.errors = [];
  }

  now() { return this.live ? Date.now() : this.t; }

  _push(fn, ms, every) {
    if (this.disposed || typeof fn !== 'function') return null;
    const e = { id: ++this._seq, at: this.now() + clampDelay(ms), seq: this._seq, fn, every, cancelled: false, real: null };
    let lo = 0;
    let hi = this._q.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const o = this._q[mid];
      if (o.at < e.at || (o.at === e.at && o.seq < e.seq)) lo = mid + 1; else hi = mid;
    }
    this._q.splice(lo, 0, e);
    if (this.live) this._arm(e);
    return e;
  }

  setTimeout(fn, ms) { return this._push(fn, ms, 0); }
  clearTimeout(h) {
    if (!h || typeof h !== 'object') return;
    h.cancelled = true;
    if (h.real) { clearTimeout(h.real); h.real = null; }
  }
  setInterval(fn, ms) { return this._push(fn, Math.max(1, clampDelay(ms)), Math.max(1, clampDelay(ms))); }
  clearInterval(h) { this.clearTimeout(h); }

  _prune() { while (this._q.length && this._q[0].cancelled) this._q.shift(); }

  nextAt() { this._prune(); return this._q.length ? this._q[0].at : null; }
  pending() { let n = 0; for (const e of this._q) if (!e.cancelled) n++; return n; }

  _call(e) {
    this.executed++;
    try { e.fn(); }
    catch (err) {
      this.errors.push(err);
      if (this._onError) this._onError(err); else console.error('[paced scheduler] callback threw', err);
    }
  }

  /** Virtual mode: execute the earliest callback (advancing the clock to it). */
  runNext() {
    this._prune();
    const e = this._q.shift();
    if (!e) return false;
    if (e.at > this.t) this.t = e.at;
    if (e.every > 0) { e.at = this.t + e.every; e.seq = ++this._seq; this._reinsert(e); }
    this._call(e);
    return true;
  }

  _reinsert(e) {
    let lo = 0;
    let hi = this._q.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      const o = this._q[mid];
      if (o.at < e.at || (o.at === e.at && o.seq < e.seq)) lo = mid + 1; else hi = mid;
    }
    this._q.splice(lo, 0, e);
  }

  /** Virtual mode: advance to `time` (running every callback due at or before it). */
  advanceTo(time) {
    for (;;) {
      const at = this.nextAt();
      if (at == null || at > time) break;
      this.runNext();
    }
    if (time > this.t) this.t = time;
  }

  /** Live mode: arm one queue entry with a real timer. */
  _arm(e) {
    if (e.real || e.cancelled || this.disposed) return;
    const delay = Math.max(0, e.at - Date.now());
    e.real = setTimeout(() => {
      e.real = null;
      if (e.cancelled || this.disposed) return;
      const now = Date.now();
      if (now < e.at - 1) { this._arm(e); return; }
      if (e.every > 0) e.at = now + e.every;
      this._call(e);
      if (e.every === 0) {
        const i = this._q.indexOf(e);
        if (i >= 0) this._q.splice(i, 1);
      }
      if (e.every > 0 && !e.cancelled && !this.disposed) this._arm(e);
    }, delay);
    e.real.unref?.();
  }

  /** Virtual -> live: shift every pending timer's due time to now + remaining delay, then run in real time. */
  resume(now = Date.now()) {
    if (this.live) return now;
    const oldT = this.t;
    const delta = now - oldT;
    const pending = this._q.filter((e) => !e.cancelled);
    this._q = [];
    for (const e of pending) { e.at += delta; e.seq = ++this._seq; this._q.push(e); }
    this._q.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq - b.seq));
    this.t = now;
    this.live = true;
    this.virtual = false;
    this.instant = false;
    for (const e of pending) this._arm(e);
    return now;
  }

  dispose() {
    this.disposed = true;
    for (const e of this._q) { e.cancelled = true; if (e.real) { clearTimeout(e.real); e.real = null; } }
    this._q = [];
  }
}
