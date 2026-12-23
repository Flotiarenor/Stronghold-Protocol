// In-place snapshot/restore of a reachable mutable object graph (Match + PlayerState + scheduler).
//
// captureState(roots, { skip }) walks every object reachable from roots and records, for each mutable object, the
// identity-preserving contents of its own properties / Map entries / Set values / array elements. restoreState()
// writes those recorded contents back INTO the same objects, so closures that captured `m`, `ps`, scheduler callbacks
// or piece references keep observing the restored state (prototypes, functions and external roots are never replaced).
//
// Deliberately skipped (treated as immutable / external):
//   - primitives and functions (kept by reference)
//   - frozen objects (the version data is deep-frozen; Object.freeze'd player fields such as loadout/standIns)
//   - objects in the caller's skip set (shared DataSource, registry, bot strategy singletons, Match.opts, ...)
//   - accessor properties (kept as installed; their closures belong to the live match)
// Only plain data properties are written back; properties added after the snapshot are deleted when configurable.

export function captureState(roots, { skip = [] } = {}) {
  const skipSet = new Set(skip);
  const seen = new Map();
  const records = [];
  const work = [];
  const visit = (v) => {
    if (v === null) return;
    const t = typeof v;
    if (t !== 'object') return;
    if (seen.has(v) || skipSet.has(v) || Object.isFrozen(v)) return;
    let kind = 'object';
    if (Array.isArray(v)) kind = 'array';
    else if (v instanceof Map) kind = 'map';
    else if (v instanceof Set) kind = 'set';
    else if (ArrayBuffer.isView(v) && !(v instanceof DataView)) kind = 'typed';
    const rec = { obj: v, kind };
    seen.set(v, rec);
    records.push(rec);
    work.push(rec);
  };
  for (const r of roots) visit(r);
  while (work.length) {
    const rec = work.pop();
    const v = rec.obj;
    if (rec.kind === 'array') {
      const n = v.length;
      rec.length = n;
      rec.items = new Array(n);
      for (let i = 0; i < n; i++) { rec.items[i] = v[i]; visit(v[i]); }
      rec.props = [];
      rec.keys = new Set();
      for (const key of Object.getOwnPropertyNames(v)) {
        if (key === 'length' || /^(0|[1-9]\d*)$/.test(key)) continue;
        const desc = Object.getOwnPropertyDescriptor(v, key);
        if (!desc) continue;
        rec.keys.add(key);
        if ('value' in desc) {
          rec.props.push({ key, value: desc.value, writable: desc.writable, enumerable: desc.enumerable, configurable: desc.configurable });
          visit(desc.value);
        }
      }
    } else if (rec.kind === 'map') {
      rec.entries = [];
      for (const [k, val] of v) { rec.entries.push([k, val]); visit(k); visit(val); }
    } else if (rec.kind === 'set') {
      rec.values = [];
      for (const val of v) { rec.values.push(val); visit(val); }
    } else if (rec.kind === 'typed') {
      rec.copy = typeof v.slice === 'function' ? v.slice() : new v.constructor(v);
    } else {
      rec.props = [];
      rec.keys = new Set();
      for (const key of Object.getOwnPropertyNames(v)) {
        const desc = Object.getOwnPropertyDescriptor(v, key);
        if (!desc) continue;
        if ('value' in desc) {
          rec.keys.add(key);
          rec.props.push({ key, value: desc.value, writable: desc.writable, enumerable: desc.enumerable, configurable: desc.configurable });
          visit(desc.value);
        } else {
          // Accessor (e.g. PlayerState._botSelf): keep the live descriptor; just remember that it belongs here.
          rec.keys.add(key);
        }
      }
    }
  }
  return { records, count: records.length };
}

export function restoreState(snapshot) {
  const { records } = snapshot;
  for (const rec of records) {
    const v = rec.obj;
    if (rec.kind === 'array') {
      if (v.length !== rec.length) v.length = rec.length;
      for (let i = 0; i < rec.length; i++) if (v[i] !== rec.items[i]) v[i] = rec.items[i];
      for (const key of Object.keys(v)) {
        if (key === 'length' || /^(0|[1-9]\d*)$/.test(key)) continue;
        if (!rec.keys.has(key)) {
          const desc = Object.getOwnPropertyDescriptor(v, key);
          if (!desc || desc.configurable) delete v[key];
        }
      }
      for (const p of rec.props) {
        const cur = Object.getOwnPropertyDescriptor(v, p.key);
        if (cur && 'value' in cur && cur.value === p.value && cur.writable === p.writable && cur.enumerable === p.enumerable && cur.configurable === p.configurable) continue;
        if (!cur && !p.writable && !p.configurable) continue;
        Object.defineProperty(v, p.key, { value: p.value, writable: p.writable, enumerable: p.enumerable, configurable: p.configurable });
      }
    } else if (rec.kind === 'map') {
      v.clear();
      for (const [k, val] of rec.entries) v.set(k, val);
    } else if (rec.kind === 'set') {
      v.clear();
      for (const val of rec.values) v.add(val);
    } else if (rec.kind === 'typed') {
      if (typeof v.set === 'function') v.set(rec.copy);
    } else {
      for (const key of Object.keys(v)) {
        if (rec.keys.has(key)) continue;
        const desc = Object.getOwnPropertyDescriptor(v, key);
        if (!desc || desc.configurable) delete v[key];
      }
      for (const p of rec.props) {
        const cur = Object.getOwnPropertyDescriptor(v, p.key);
        if (cur && 'value' in cur && cur.value === p.value && cur.writable === p.writable && cur.enumerable === p.enumerable && cur.configurable === p.configurable) continue;
        if (!cur && !p.writable && !p.configurable) continue;
        Object.defineProperty(v, p.key, { value: p.value, writable: p.writable, enumerable: p.enumerable, configurable: p.configurable });
      }
      // Accessor keys present at snapshot time: leave the live descriptor untouched.
    }
  }
}
