// tools/ai/rl/lab/session.mjs — the live-Match hand-over shared by the recorder and layout facades.
//
// A replay verifies a shadow InnerMatch while it runs on a PacedScheduler in virtual time. Once the driver has
// decided the shadow is valid, it must become the live match without losing callbacks, runtime flags, timers,
// deadlines or the browser's view state. That hand-over used to be copy-pasted into four call sites. This module
// centralises only that part. Drivers still decide whether a replay is valid, what the journal says and how the
// branch changes.

/**
 * Turn an already validated virtual match into the live one.
 *
 * `old` is the current live inner instance. The caller installs `inner` as its live match after this returns.
 * This function does not dispose `old` (the caller decides when it is safe), does not compare digests and does not
 * touch journal state or the layout lab's `_battleSeq` offset.
 */
export class SessionRuntime {
  /**
   * @param {object} opts the Match options the facade was constructed with
   * @param {{ onEnd?: Function|null }} [hooks] pass the facade's wrapped onEnd only when it wraps the engine's end
   *   callback; layout constructs its inner with a closure and keeps that closure after swaps.
   */
  constructor(opts, { onEnd = null } = {}) {
    this.opts = opts;
    this.onEnd = onEnd;
  }

  liveify({ inner, scheduler, old }) {
    const oldVirtualNow = scheduler.t;
    const resumedAt = Date.now();
    scheduler.resume(resumedAt);
    if (inner.deadline) inner.deadline = resumedAt + Math.max(0, inner.deadline - oldVirtualNow);
    inner.sendFn = this.opts.send;
    inner.broadcastFn = this.opts.broadcast;
    if (this.onEnd) {
      inner.onEndFn = this.onEnd;
      inner.opts = { ...this.opts, onEnd: this.onEnd };
    }
    // Keep the live runtime behaviour that the engine/facade negotiated at construction (client combat, verify,
    // bot/headless slice budgets). These are properties of the outer Match, not of the virtual replay instance.
    inner.clientCombat = old.clientCombat;
    inner.verifyMode = old.verifyMode;
    inner.botSliceMs = old.botSliceMs;
    inner.headlessSliceMs = old.headlessSliceMs;
    // A virtual replay clock can be ahead of the wall clock. Public-state throttling must restart from "now".
    inner._lastPubAt = -Infinity;
    inner._pubTimer = null;
    return { oldVirtualNow, resumedAt };
  }

  /** Send a full public + private view to every connected human, clearing the private dedup marker first. */
  resync(inner) {
    let any = false;
    for (const p of inner.players.values()) {
      if (p.isBot || p.left || !p.connected) continue;
      p._lastPriv = null;
      inner._resync(p);
      any = true;
    }
    return any;
  }
}

export const FACADE_DELEGATES = Object.freeze([
  'setLoadout', 'setSkins', 'setHost', 'requestSetupReroll', 'cancelSetupReroll', 'aiHandoverView',
  'acceptAiHandover', 'onDisconnect', 'onReconnect', 'onLeave', 'addSpectator', 'removeSpectator',
]);

export const FACADE_GETTERS = Object.freeze([
  'phase', 'round', 'ended', 'disposed', 'cs', 'vs', 'modeId', 'version', 'errorCount', 'errors', 'verifyStats',
  'simErrors', 'fields', 'players', 'order', 'seed', 'difficulty', 'roomCode', 'clientCombat', 'lastResultMsg',
  'opts', 'scheduler',
]);

/** Install the method/property forwarding that match-host's stable facade needs. */
export function installFacade(MatchCtor, { delegates = FACADE_DELEGATES, getters = FACADE_GETTERS } = {}) {
  for (const name of delegates) {
    MatchCtor.prototype[name] = function delegate(...args) {
      const fn = this._inner?.[name];
      return typeof fn === 'function' ? fn.apply(this._inner, args) : undefined;
    };
  }
  for (const prop of getters) {
    Object.defineProperty(MatchCtor.prototype, prop, {
      get() { return this._inner?.[prop]; },
      configurable: true,
    });
  }
}
