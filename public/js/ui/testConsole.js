// Host test console (DESIGN §34.8 phase 2). Shown only when m.public.test is true and the viewer is the
// room host. Commands go out as g.test; the server applies them. The studio battle sandbox is a different
// page and does not touch this match.
//
// [ASSUMED] The panel is a floating field panel, collapsed to a 测试 button until the host opens it. The open
// state and the dragged position are remembered in this browser (localStorage, try/catch). Backquote toggles
// it and is ignored while typing and when that key is bound to a game shortcut. Escape closes it. Enter in a
// field runs the command. The host drags it by the header. The default sits on the field only (right of the
// team roster, below the bond strip, above the hand) at 1280×720 and 1920×1080. At ≤720px it stays the top sheet.

import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import { html } from './components.js';
import { useStore } from '../store.js';
import { data, useData } from '../data.js';
import { net } from '../net.js';
import { toast } from './toasts.js';
import { t } from '../../../shared/i18n.js';
import { actionForKey } from './gameLogic/shortcuts.js';
import { settingsStore } from './settings.js';
import { formatAuditLine, newestFirst, testRefusalText } from './testAudit.js';
import { clampDock, dockHome, dockMetricsFromStyle, DOCK_REM, readDockPos, writeDockPos } from './testDock.js';

const cx = (...p) => p.flat().filter(Boolean).join(' ');
const DOCK_KEY = 'sp.testConsoleOpen';

function storedOpen() {
  try { return globalThis.localStorage?.getItem(DOCK_KEY) === '1'; } catch { return false; }
}
function rememberOpen(open) {
  try { globalThis.localStorage?.setItem(DOCK_KEY, open ? '1' : '0'); } catch { /* private mode */ }
}

/** The amber 测试 mark on a room card, the HUD, the step header and the result. */
export function TestMark({ class: cls = '' }) {
  return html`<span class=${cx('testmark', cls)} data-testid="test-mark">${t('测试')}</span>`;
}

function num(raw) {
  if (typeof raw !== 'string' || !/^-?\d+$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/** `chess:id,item:id` → slots, or null when the text is not that shape. */
function shopSlots(raw) {
  const parts = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return null;
  const slots = [];
  for (const part of parts) {
    const i = part.indexOf(':');
    if (i <= 0) return null;
    const kind = part.slice(0, i);
    const id = part.slice(i + 1).trim();
    if ((kind !== 'chess' && kind !== 'item') || !id) return null;
    slots.push({ kind, id });
  }
  return slots;
}

function typingTarget(el) {
  const tag = el && typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el?.isContentEditable;
}

function pieceName(id) {
  const rec = (data.get('chess') || {})[id] || (data.get('tokens') || {})[id];
  return data.localeName(rec?.name || id || '');
}

/** Placeable tokens of chess the host already holds. Suggestions only; the server still checks. */
function ownedTokenIds(owned) {
  const chess = data.get('chess') || {};
  const tokens = data.get('tokens') || {};
  const ids = [];
  const seen = new Set();
  for (const p of owned) {
    const rec = chess[p?.id];
    for (const tid of rec?.tokens || []) {
      const tok = tokens[tid];
      if (!tok || tok.kind !== 'summon' || tok.placeable !== true || seen.has(tid)) continue;
      seen.add(tid);
      ids.push(tid);
    }
  }
  return ids;
}

/**
 * Collapsible host dock. Returns null unless this match is a test match and the viewer commands it.
 */
// Keep the full command editor available for the existing commands and audit log.
export function TestConsole() {
  const allowed = useStore(s => s.match.public?.test === true && !!s.me.playerId && s.room?.hostId === s.me.playerId);
  const [classic, setClassic] = useState(false);
  const [Panel, setPanel] = useState(null);
  useEffect(() => {
    if (!allowed || Panel) return;
    let active = true;
    import('./testSidebar/panel.js').then(module => {
      if (active) setPanel(() => module.Panel);
    }, () => { if (active) setClassic(true); });
    return () => { active = false; };
  }, [allowed, Panel]);
  if (!allowed) return null;
  if (classic) return html`<${CommandEditor} sidebar=${() => setClassic(false)}/>`;
  return Panel ? html`<${Panel} classic=${() => setClassic(true)}/>` : null;
}

function CommandEditor({sidebar}) {
  const pub = useStore((s) => s.match.public);
  useData('chess', 'items', 'tokens', 'bonds', 'bands', 'enemies');
  const mine = useStore((s) => s.match.private);
  const myId = useStore((s) => s.me.playerId);
  const hostId = useStore((s) => s.room && s.room.hostId);
  const [open, setOpenState] = useState(storedOpen);
  const [cmd, setCmd] = useState('funds');
  const [amount, setAmount] = useState('0');
  const [id, setId] = useState('');
  const [ownerUid, setOwnerUid] = useState('');
  const [layers, setLayers] = useState('0');
  const [resetLp, setResetLp] = useState(false);
  const [round, setRound] = useState('1');
  const [count, setCount] = useState('0');
  const [shop, setShop] = useState('');
  const [choiceIdx, setChoiceIdx] = useState('0');
  const [choiceId, setChoiceId] = useState('');
  const dock = useRef(null);
  const [sheet, setSheet] = useState(false);
  const [box, setBox] = useState(null);
  const boxRef = useRef(null);
  boxRef.current = box;
  const dragRef = useRef(null);
  useEffect(() => {
    const place = () => {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      if (vw <= 720) { setSheet(true); setBox(null); return; }
      let metrics = DOCK_REM;
      try {
        const host = document.querySelector('.gm') || dock.current;
        if (host) metrics = dockMetricsFromStyle(getComputedStyle(host));
      } catch { metrics = DOCK_REM; }
      // the real layout root (界面大小's --sp-ui and the 异形屏适配 box included), as fieldHost.js / settle.js read it
      let rem;
      try { rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 0; } catch { rem = 0; }
      const home = dockHome({ width: vw, height: vh, rem }, metrics);
      if (home.sheet) { setSheet(true); setBox(null); return; }
      setSheet(false);
      const stored = readDockPos(globalThis.localStorage);
      const pos = clampDock(stored || { x: home.x, y: home.y }, { width: vw, height: vh }, home);
      setBox({ x: pos.x, y: pos.y, width: home.width, height: home.height });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, []);
  const setOpen = (next) => {
    setOpenState((cur) => {
      const value = typeof next === 'function' ? next(cur) : next;
      rememberOpen(value);
      return value;
    });
  };
  const runRef = useRef(() => {});
  const openRef = useRef(open);
  openRef.current = open;
  useEffect(() => {
    const onKey = (e) => {
      if (!e || e.ctrlKey || e.metaKey || e.altKey) return;
      const el = e.target;
      const typing = typingTarget(el);
      if (e.key === 'Escape') {
        if (!openRef.current) return;
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
        return;
      }
      if (typing) {
        if (e.key === 'Enter' && dock.current && dock.current.contains(el) && el.tagName !== 'TEXTAREA') {
          e.preventDefault();
          e.stopPropagation();
          runRef.current();
        }
        return;
      }
      if (e.repeat || e.code !== 'Backquote') return;
      if (actionForKey(e, settingsStore.get()?.keys)) return;
      e.preventDefault();
      e.stopPropagation();
      setOpen((v) => !v);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  if (!pub || pub.test !== true || !myId || myId !== hostId) return null;
  const table = { chess: 'chess', item: 'items', token: 'tokens', bond: 'bonds', strategy: 'bands', bounty: 'enemies' }[cmd];
  const owned = [...(mine?.hand || []), ...(mine?.temp || []), ...(mine?.board || []).map((x) => x.piece || x)].filter((x) => x?.kind === 'chess');
  const tokenIds = cmd === 'token' ? ownedTokenIds(owned) : null;
  const choices = tokenIds
    ? tokenIds.map((key) => [key, (data.get('tokens') || {})[key] || {}])
    : Object.entries(table ? data.get(table) || {} : {});
  const names = new Map((pub.players || []).map((p) => [p.playerId, p.name]));
  const log = newestFirst(pub.testLog);
  const send = (command, args) => {
    const fields = { cmd: command };
    if (args && Object.keys(args).length) fields.args = args;
    return net.request('g.test', fields).catch((err) => {
      toast(testRefusalText(err), 'error');
    });
  };
  // send is used by run(), which closed over the previous send. Rebind by calling the latest via ref.
  runRef.current = () => {
    const go = send;
    if (cmd === 'funds' || cmd === 'lp' || cmd === 'hp' || cmd === 'teamLp') {
      const n = num(amount);
      if (n == null) return toast(t('无效的目标'), 'error');
      return go(cmd, { [cmd === 'funds' ? 'amount' : 'value']: n });
    }
    if (cmd === 'chess' || cmd === 'item' || cmd === 'bounty') {
      if (!id.trim()) return toast(t('无效的目标'), 'error');
      return go(cmd, { [cmd === 'bounty' ? 'enemyKey' : 'id']: id.trim() });
    }
    if (cmd === 'token') {
      const uid = num(ownerUid);
      if (!id.trim() || uid == null) return toast(t('无效的目标'), 'error');
      return go('token', { id: id.trim(), ownerUid: uid });
    }
    if (cmd === 'bond') {
      const n = num(layers);
      const extra = num(count);
      if (!id.trim() || n == null || extra == null) return toast(t('无效的目标'), 'error');
      return go('bond', { id: id.trim(), layers: n, count: extra });
    }
    if (cmd === 'strategy') {
      if (!id.trim()) return toast(t('无效的目标'), 'error');
      const args = { id: id.trim() };
      if (resetLp) args.resetLp = true;
      return go('strategy', args);
    }
    if (cmd === 'round') {
      const n = num(round);
      if (n == null) return toast(t('无效的目标'), 'error');
      return go('round', { round: n });
    }
    if (cmd === 'shop') {
      const slots = shopSlots(shop);
      if (!slots) return toast(t('无效的目标'), 'error');
      return go('shop', { slots });
    }
    if (cmd === 'choice') {
      const n = num(choiceIdx);
      if (n == null) return toast(t('无效的目标'), 'error');
      const args = { idx: n };
      if (choiceId.trim()) args.choiceId = choiceId.trim();
      return go('choice', args);
    }
    if (cmd === 'level') return go('level', {});
    return null;
  };
  const style = !sheet && box ? {
    left: `${box.x}px`, top: `${box.y}px`,
    ...(open ? { width: `${box.width}px`, maxHeight: `${box.height}px` } : {}),
  } : undefined;
  const onHeadDown = (e) => {
    if (sheet || !boxRef.current || (e.button != null && e.button !== 0)) return;
    const target = e.target;
    if (target && typeof target.closest === 'function' && target.closest('button, a, input, select, textarea')) return;
    const rect = dock.current?.getBoundingClientRect();
    if (!rect) return;
    dragRef.current = { id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  };
  const onHeadMove = (e) => {
    const d = dragRef.current;
    const cur = boxRef.current;
    if (!d || e.pointerId !== d.id || !cur) return;
    const height = dock.current?.offsetHeight || cur.height;
    const pos = clampDock(
      { x: e.clientX - d.dx, y: e.clientY - d.dy },
      { width: window.innerWidth, height: window.innerHeight },
      { width: cur.width, height },
    );
    setBox({ ...cur, x: pos.x, y: pos.y });
  };
  const onHeadUp = (e) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.id) return;
    dragRef.current = null;
    const cur = boxRef.current;
    if (cur) writeDockPos(cur, globalThis.localStorage);
  };
  return html`<aside class=${cx('testconsole', open && 'is-open', sheet && 'is-sheet')} data-testid="test-console" ref=${dock} style=${style}>
    <button type="button" class="testconsole__tab" aria-expanded=${open ? 'true' : 'false'} title=${t('按反引号键（Backquote）开关测试面板')} onClick=${() => setOpen(!open)}>
      ${open ? t('收起') : t('测试')}
    </button>
    ${open ? html`<div class="testconsole__body">
      <header class="testconsole__head" onPointerDown=${onHeadDown} onPointerMove=${onHeadMove} onPointerUp=${onHeadUp} onPointerCancel=${onHeadUp}>
        <${TestMark} />
        <b>${t('测试指令')}</b>
        <button type="button" onClick=${sidebar}>${t('测试面板')}</button>
        <span class="t-dim">${t('已执行 {n} 次', { n: pub.testActions | 0 })}</span>
      </header>
      <div class="testconsole__row">
        <button type="button" onClick=${() => send('timers', { on: false })}>${t('关闭计时')}</button>
        <button type="button" onClick=${() => send('timers', { on: true })}>${t('开启计时')}</button>
        <span class="t-dim">${pub.testTimers === false ? t('计时已关闭') : t('计时进行中')}</span>
      </div>
      <div class="testconsole__row">
        <button type="button" onClick=${() => send('phase', { name: 'advance' })}>${t('继续被暂停的阶段')}</button>
        <button type="button" onClick=${() => send('phase', { name: 'battleCheck' })}>${t('结束策略选择')}</button>
        <button type="button" onClick=${() => send('phase', { name: 'prep' })}>${t('进入休整')}</button>
        <button type="button" onClick=${() => send('phase', { name: 'sp' })}>${t('进入机变')}</button>
        <button type="button" onClick=${() => send('phase', { name: 'combat' })}>${t('开始作战')}</button>
      </div>
      <label class="testconsole__field">${t('测试指令')}
        <select value=${cmd} onChange=${(e) => setCmd(e.target.value)}>
          <option value="funds">${t('资金')}</option>
          <option value="chess">${t('干员')}</option>
          <option value="item">${t('装备')}</option>
          <option value="token">${t('召唤物')}</option>
          <option value="lp">${t('目标生命')}</option>
          <option value="hp">${t('领袖生命')}</option>
          <option value="teamLp">${t('队伍生命')}</option>
          <option value="round">${t('回合')}</option>
          <option value="shop">${t('下一轮商店')}</option>
          <option value="bond">${t('盟约')}</option>
          <option value="strategy">${t('策略')}</option>
          <option value="level">${t('升级调度中心')}</option>
          <option value="bounty">${t('悬赏目标')}</option>
          <option value="choice">${t('机变')}</option>
        </select>
      </label>
      <div class="testconsole__row">
      ${cmd === 'funds' || cmd === 'lp' || cmd === 'hp' || cmd === 'teamLp' ? html`<label class="testconsole__field">${cmd === 'funds' ? t('资金') : cmd === 'lp' ? t('目标生命') : cmd === 'hp' ? t('领袖生命') : t('队伍生命')}
        <input value=${amount} onInput=${(e) => setAmount(e.target.value)} inputmode="numeric" />
      </label>` : null}
      ${cmd === 'chess' || cmd === 'item' || cmd === 'bond' || cmd === 'strategy' || cmd === 'bounty' || cmd === 'token' ? html`<label class="testconsole__field">${cmd === 'item' ? t('装备') : cmd === 'bond' ? t('盟约') : cmd === 'strategy' ? t('策略') : cmd === 'bounty' ? t('悬赏目标') : cmd === 'token' ? t('召唤物') : t('干员')}
        <input list="test-content-ids" value=${id} onInput=${(e) => setId(e.target.value)} />
      </label>` : null}
      ${cmd === 'token' ? html`<label class="testconsole__field">${t('所属棋子 uid')}
        <input list="test-owner-uids" value=${ownerUid} onInput=${(e) => setOwnerUid(e.target.value)} inputmode="numeric" />
      </label>` : null}
      ${cmd === 'bond' ? html`<label class="testconsole__field">${t('额外盟约人数')}<input value=${count} onInput=${(e) => setCount(e.target.value)} inputmode="numeric" /></label><label class="testconsole__field">${t('层数')}
        <input value=${layers} onInput=${(e) => setLayers(e.target.value)} inputmode="numeric" />
      </label>` : null}
      ${cmd === 'strategy' ? html`<label class="testconsole__check"><input type="checkbox" checked=${resetLp} onChange=${(e) => setResetLp(e.target.checked)} />${t('重置为目标生命初始值')}</label>` : null}
      ${cmd === 'round' ? html`<label class="testconsole__field">${t('回合')}
        <input value=${round} onInput=${(e) => setRound(e.target.value)} inputmode="numeric" />
      </label>` : null}
      ${cmd === 'shop' ? html`<label class="testconsole__field">${t('下一轮商店')}
        <input value=${shop} placeholder="chess:id,item:id" onInput=${(e) => setShop(e.target.value)} />
      </label>` : null}
      ${cmd === 'choice' ? html`<label class="testconsole__field">${t('机变序号')}
        <input value=${choiceIdx} onInput=${(e) => setChoiceIdx(e.target.value)} inputmode="numeric" aria-label=${t('机变序号')} />
      </label><label class="testconsole__field">${t('机变选项')}
        <input value=${choiceId} onInput=${(e) => setChoiceId(e.target.value)} aria-label=${t('机变选项')} />
      </label>` : null}
      <button type="button" class="testconsole__run" onClick=${() => runRef.current()}>${t('执行')}</button>
      </div>
      <datalist id="test-content-ids">${choices.map(([key, rec]) => html`<option key=${key} value=${key}>${data.localeName(rec.name || key)}</option>`)}</datalist>
      <datalist id="test-owner-uids">${owned.map((p) => html`<option key=${p.uid} value=${p.uid}>${pieceName(p.id)} ${p.uid}</option>`)}</datalist>
      <ul class="testconsole__log">
        ${log.length ? log.map((e) => html`<li key=${e.seq} class=${e.ok ? 'is-ok' : 'is-bad'}>${formatAuditLine(e, names.get(e.playerId))}</li>`) : html`<li class="t-dim">${t('尚无测试指令')}</li>`}
      </ul>
    </div>` : null}
  </aside>`;
}

// ---- recorder dock -----------------------------------------------------------------------------------------
// tools/ai/rl/browser-recorder.mjs 的远程采集版：游戏内悬浮的「采集台」（与 LayoutLabDock 同样的 .testconsole 样式/
// 拖拽/位置记忆/穿透）。显示条件是 m.public.recorder === true（browser-recorder-match 的 publicView 加的标记），
// 普通对局不显示。动作全是同源相对路径：/__rec/status、/__rec/attempts、/__rec/new-match、/__rec/rollback、
// /__rec/resume；不需要 /__rec 页面，也不在页面里写死 127.0.0.1。open 状态/位置存在自己的 localStorage key。
// i18n-ignore: developer tool dock of tools/ai/rl/browser-recorder.mjs (not a player-facing screen)
const REC_POS_KEY = 'sp.recorderDockPos';
const REC_OPEN_KEY = 'sp.recorderDockOpen';

/** @param {{ api?: string }} [props] `api`: base of the control routes (default same origin) */
export function RecorderDock({ api = '' } = {}) {
  const pub = useStore((s) => s.match.public);
  const allowed = pub?.recorder === true;
  const [open, setOpenState] = useState(() => labStorage(REC_OPEN_KEY) === '1');
  const [status, setStatus] = useState(null);
  const [attempts, setAttempts] = useState([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [seedText, setSeedText] = useState('');
  const [showResume, setShowResume] = useState(false);
  const [tick, setTick] = useState(0);
  const dock = useRef(null);
  const [sheet, setSheet] = useState(false);
  const [pos, setPos] = useState(null);
  const posRef = useRef(null);
  posRef.current = pos;
  const [anchor, setAnchor] = useState(null);
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const setOpen = (next) => {
    setOpenState((cur) => {
      const value = typeof next === 'function' ? next(cur) : next;
      labStorage(REC_OPEN_KEY, value ? '1' : '0');
      return value;
    });
  };
  const pullStatus = () => fetch(api + '/__rec/status', { cache: 'no-store' })
    .then((r) => r.json()).then((s) => setStatus(s))
    .catch(() => setStatus({ error: 'unreachable' }));
  useEffect(() => {
    if (!allowed) return undefined;
    const place = () => {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      if (vw <= 720) { setSheet(true); setAnchor(null); return; }
      let metrics = DOCK_REM;
      try {
        const host = document.querySelector('.gm') || dock.current;
        if (host) metrics = dockMetricsFromStyle(getComputedStyle(host));
      } catch { metrics = DOCK_REM; }
      let rem;
      try { rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 0; } catch { rem = 0; }
      const home = dockHome({ width: vw, height: vh, rem }, metrics);
      if (home.sheet) { setSheet(true); setAnchor(null); return; }
      setSheet(false);
      const root = home.rem || rem || 40;
      const gap = Math.max(metrics.margin, 0.12) * root;
      const width = Math.min(home.width, vw * 0.28);
      const x0 = Math.min(home.x + home.width + gap, Math.max(0, vw - width));
      setAnchor({ x: x0, y: home.y, width });
      const cur = posRef.current;
      if (cur) {
        const p = clampDock(cur, { width: vw, height: vh }, { width: 0, height: 0 });
        if (p.x !== cur.x || p.y !== cur.y) setPos(p);
      }
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [allowed]);
  useEffect(() => {
    if (!allowed) return;
    let stored = null;
    try {
      const raw = labStorage(REC_POS_KEY);
      if (raw) { const p = JSON.parse(raw); if (Number.isFinite(Number(p?.x)) && Number.isFinite(Number(p?.y))) stored = { x: Number(p.x), y: Number(p.y) }; }
    } catch { stored = null; }
    if (stored) setPos(stored);
  }, [allowed]);
  useEffect(() => {
    if (!allowed || !open) return undefined;
    let alive = true;
    const tickStatus = () => {
      fetch(api + '/__rec/status', { cache: 'no-store' }).then((r) => r.json()).then((s) => { if (alive) setStatus(s); })
        .catch(() => { if (alive) setStatus({ error: 'unreachable' }); });
    };
    tickStatus();
    const timer = setInterval(tickStatus, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [allowed, open, api]);
  useEffect(() => {
    if (!allowed || !open) return undefined;
    let alive = true;
    const tickAttempts = () => {
      fetch(api + '/__rec/attempts', { cache: 'no-store' }).then((r) => r.json())
        .then((j) => { if (alive) setAttempts(Array.isArray(j?.attempts) ? j.attempts : []); })
        .catch(() => { if (alive) setAttempts([]); });
    };
    tickAttempts();
    const timer = setInterval(tickAttempts, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, [allowed, open, api, tick]);
  useEffect(() => {
    const onKey = (e) => {
      if (!e || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape' && openRef.current) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  useEffect(() => {
    if (allowed && status && !seedText) {
      const s = status.selectedSeed ?? status.live?.seed ?? status.seed;
      if (s != null) setSeedText(String(s));
    }
  }, [allowed, status, seedText]);
  const resetPos = () => {
    dragRef.current = null;
    try { globalThis.localStorage?.removeItem(REC_POS_KEY); } catch { /* private mode */ }
    setPos(null);
    setMsg('位置已复位');
  };
  const onTabContextMenu = (e) => { e.preventDefault(); resetPos(); };
  const beginDrag = (e) => {
    if (sheet || (e.button != null && e.button !== 0)) return;
    const rect = dock.current?.getBoundingClientRect();
    if (!rect) return;
    suppressClickRef.current = false;
    dragRef.current = { id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top,
      w: rect.width, h: rect.height, sx: e.clientX, sy: e.clientY, moved: false };
  };
  const onHeadDown = (e) => {
    const target = e.target;
    if (target && typeof target.closest === 'function' && target.closest('button, a, input, select, textarea')) return;
    beginDrag(e);
    e.preventDefault();
  };
  const onTabDown = (e) => { beginDrag(e); };
  const onDragMove = (e) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.id) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) < 4) return;
      d.moved = true;
      try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    }
    const p = clampDock({ x: e.clientX - d.dx, y: e.clientY - d.dy }, { width: window.innerWidth, height: window.innerHeight }, { width: d.w, height: d.h });
    d.p = p;
    setPos(p);
  };
  const onDragUp = (e) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.id) return;
    dragRef.current = null;
    if (!d.moved) return;
    suppressClickRef.current = true;
    if (d.p) labStorage(REC_POS_KEY, JSON.stringify({ x: d.p.x, y: d.p.y }));
  };
  const onTabClick = () => {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    setOpen(!open);
  };
  if (!allowed) return null;
  const L = status?.live || null;
  const post = async (path, body, describe) => {
    if (busy) return;
    setBusy(true);
    setMsg('…');
    try {
      const r = await fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok) {
        setMsg(describe ? describe(j) : '完成');
        if (j.seed != null && j.seed !== '') setSeedText(String(j.seed));
      } else setMsg(`${(j && (j.detail || j.error)) || '失败'}`);
      setTick((x) => x + 1);
      pullStatus();
    } catch (e) { setMsg(`请求失败: ${e}`); }
    finally { setBusy(false); }
  };
  const confirmDo = (text, fn) => {
    try { if (globalThis.confirm && !globalThis.confirm(text)) return; } catch { /* ignore */ }
    fn();
  };
  const style = {
    pointerEvents: 'none',
    ...(sheet || !anchor ? {} : pos ? { left: `${pos.x}px`, top: `${pos.y}px` } : { left: `${anchor.x}px`, top: `${anchor.y}px` }),
    ...(!sheet && anchor && open ? { width: `${Math.max(anchor.width, 280)}px` } : {}),
  };
  const items = status?.seeds || [];
  const wantSeed = Number(seedText) || Number(status?.seed) || 0;
  const oldAttempts = attempts.filter((a) => Number(a.seed) === wantSeed);
  const rounds = L?.rounds || [];
  const state = !status ? '读取状态…'
    : status.error ? '控制接口不可用（browser-recorder 启动器还在运行吗？）'
      : L ? `seed ${L.seed} · attempt ${L.attempt} · 第 ${L.round} 回合 · ${L.phase}${L.branch ? ` · 分支 ${L.branch}` : ''}${L.steps != null ? ` · 步骤 ${L.steps}` : ''}`
        : `当前没有进行中的对局${status.last ? ` · 上一个 attempt-${String(status.last.attempt).padStart(3, '0')}（seed ${status.last.seed}，${status.last.status}）` : ''}`;
  return html`<aside class=${cx('testconsole', open && 'is-open', sheet && 'is-sheet')} data-testid="recorder-dock" ref=${dock} style=${style}>
    <button type="button" class="testconsole__tab" style="pointer-events:auto" aria-expanded=${open ? 'true' : 'false'}
      title="采集台（换 seed / 重开 / 回合回退 / 从旧 attempt 续跑）· 可拖动 · 右键复位"
      onPointerDown=${onTabDown} onPointerMove=${onDragMove} onPointerUp=${onDragUp} onPointerCancel=${onDragUp}
      onContextMenu=${onTabContextMenu} onClick=${onTabClick}>
      ${open ? '收起' : '采集'}
    </button>
    ${open ? html`<div class="testconsole__body">
      <header class="testconsole__head" onPointerDown=${onHeadDown} onPointerMove=${onDragMove} onPointerUp=${onDragUp} onPointerCancel=${onDragUp}>
        <${TestMark} />
        <b>采集台</b>
        <span class="t-dim">${L ? `seed ${L.seed} · attempt ${L.attempt} · R${L.round} · ${L.phase}` : (status?.player ? `玩家 ${status.player}` : '')}</span>
        <button type="button" style="pointer-events:auto" onClick=${resetPos} title="复位到默认位置（也可右键「采集」按钮）">↺ 复位</button>
      </header>
      <div class="testconsole__row" data-testid="recorder-dock-state">${state}</div>
      <div class="testconsole__row">
        <label class="testconsole__field">seed
          <input type="text" inputmode="numeric" value=${seedText} style="pointer-events:auto;width:92px"
            onInput=${(e) => setSeedText(String(e.target.value || '').replace(/[^\d]/g, ''))}
            onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); const n = Number(seedText); if (n > 0) confirmDo(`用 seed ${n} 开新局？当前对局会被结束并保留。`, () => post('/__rec/new-match', { seed: n }, (j) => `已开新局：seed ${j.seed}，attempt ${j.attempt}`)); } }} />
        </label>
        <select style="pointer-events:auto;max-width:190px" value=${items.some((x) => x.seed === Number(seedText)) ? String(seedText) : ''}
          onChange=${(e) => { if (e.target.value) setSeedText(String(e.target.value)); }} title="从可打种子清单选择（已打/未打）">
          <option value="">清单…</option>
          ${items.map((it) => html`<option value=${String(it.seed)}>${it.seed}${it.played ? '（已打）' : '（未打）'}${it.forcedResult ? ` · 复奏${it.forcedResult} R${it.forcedRounds}` : ''}</option>`)}
        </select>
      </div>
      <div class="testconsole__row">
        <button type="button" style="pointer-events:auto" disabled=${busy} onClick=${() => {
          const n = Number(seedText);
          if (!(Number.isInteger(n) && n > 0)) { setMsg('请输入/选择清单里的 seed'); return; }
          confirmDo(`用 seed ${n} 开新局？当前对局会被结束并保留（旧 attempt 标 discarded）。`, () => post('/__rec/new-match', { seed: n }, (j) => `已开新局：seed ${j.seed}，attempt ${j.attempt}`));
        }}>用这个 seed 开新局</button>
        <button type="button" style="pointer-events:auto" disabled=${busy} onClick=${() => confirmDo('重开当前 seed？当前对局会被结束并保留（旧 attempt 标 discarded）。', () => post('/__rec/new-match', { mode: 'same' }, (j) => `重开当前 seed ${j.seed}：attempt ${j.attempt}`))}>
          重开当前 seed
        </button>
      </div>
      <div class="testconsole__row">⟲ 回合回退：
        ${rounds.length ? rounds.map((c) => html`<button type="button" style="pointer-events:auto" disabled=${busy || !L.canRollback}
          title=${c.round === L.round ? '回到当前回合开始（机变前/休整期）' : `回到第 ${c.round} 回合开始`}
          onClick=${() => confirmDo(`回到第 ${c.round} 回合开始？第 ${c.round} 回合之后的当前分支会标 discarded。`, () => post('/__rec/rollback', { round: c.round }, (j) => `已回到 R${j.round}（${j.phase}），分支 ${j.branch}；重放 ${j.replayMs} ms，digest 一致`))}>
          R${c.round}${c.round === L.round ? '·当前' : ''}${c.phase === 'SP_DRAFT' ? '·机变前' : ''}
        </button>`) : html`<span class="t-dim">还没有 checkpoint（先打完第 1 回合的准备阶段）</span>`}
        ${L && !L.canRollback ? html`<span class="t-dim">（回到休整期/机变阶段才可回退）</span>` : null}
      </div>
      <div class="testconsole__row">
        <button type="button" style="pointer-events:auto" onClick=${() => { setShowResume(!showResume); setTick((x) => x + 1); }}>
          ${showResume ? '▲ 收起旧 attempt' : '▼ 从旧 attempt 的回合续跑'}
        </button>
        ${status?.player ? html`<span class="t-dim">玩家 ${status.player}</span>` : null}
      </div>
      ${showResume ? html`<div data-testid="recorder-dock-attempts" style="pointer-events:auto;max-height:190px;overflow:auto">
        <div class="t-dim">seed ${wantSeed || '-'} 的 attempt（点回合按钮 = 从该 attempt 的该回合 checkpoint 重放续跑，新开一个 attempt）：</div>
        ${oldAttempts.length ? oldAttempts.map((a) => html`<div class="testconsole__row" style="pointer-events:auto">
          <b>attempt-${String(a.attempt).padStart(3, '0')}</b>
          <span class="t-dim">seed ${a.seed}${a.player ? ` · ${a.player}` : ''} · ${a.status || ''}${a.discarded ? ' · 旧' : ''}${a.outcome?.victory === true ? ' · 胜' : a.outcome?.reason ? ` · ${a.outcome.reason}` : ''}</span>
          ${(a.rounds || []).map((r) => html`<button type="button" style="pointer-events:auto" disabled=${busy}
            title=${`从 attempt ${a.attempt} 的第 ${r.round} 回合（${r.phase}）重启：服务端重放该 attempt 的已确认前缀并校验 checkpoint`}
            onClick=${() => confirmDo(`从 attempt-${String(a.attempt).padStart(3, '0')} 的第 ${r.round} 回合重新开始？当前对局会被结束，新的一局会从该回合的 ${r.phase} 继续。`, () => post('/__rec/resume', { attempt: a.attempt, round: r.round }, (j) => `已从 attempt-${String(a.attempt).padStart(3, '0')} R${j.round} 续跑：新 attempt ${j.attempt}，seed ${j.seed}`))}>
            R${r.round}${r.phase === 'SP_DRAFT' ? '·机变前' : ''}
          </button>`)}
        </div>`) : html`<div class="testconsole__row t-dim">这个 seed 还没有旧 attempt（开过一局后这里会出现）。</div>`}
      </div>` : null}
      ${msg ? html`<div class="testconsole__row"><span class="t-dim">${msg}</span></div>` : null}
    </div>` : null}
  </aside>`;
}

// ---- layout lab dock ----------------------------------------------------------------------------------------
// tools/ai/rl/layout-lab.mjs (the 「布局采集台」): a host dock of the same kind as the classic test console —
// the same .testconsole / __tab / __body / __head classes, the same field-panel home, drag by the header,
// Escape closes, open state and position remembered per browser (own keys, so the two docks keep their spots).
// Shown only when the server marks the match as a layout-lab session: m.public.lab === true (the lab's match
// host adds that key to publicView; it is not a test-mode field). The lab's two actions — 「接受 → 下一回合」 and
// 「重新摆放（同一状态）」 — are plain HTTP calls to the lab launcher (/__lab/accept, /__lab/rearrange); the status
// is polled from /__lab/status. Test mode itself (m.public.test / the 测试 dock) stays as it was.
const LAB_POS_KEY = 'sp.layoutLabPos';
const LAB_OPEN_KEY = 'sp.layoutLabOpen';
function labStorage(key, value) {
  try {
    if (value === undefined) return globalThis.localStorage?.getItem(key) ?? null;
    globalThis.localStorage?.setItem(key, String(value));
  } catch { /* private mode */ }
  return null;
}

/** @param {{ api?: string }} [props] `api`: base of the lab control routes (default same origin) */
export function LayoutLabDock({ api = '' } = {}) {
  const pub = useStore((s) => s.match.public);
  const allowed = pub?.lab === true;
  const [open, setOpenState] = useState(() => labStorage(LAB_OPEN_KEY) === '1');
  const [status, setStatus] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const dock = useRef(null);
  const [sheet, setSheet] = useState(false);
  // null = the default home: anchored to the viewport's bottom-right (right/bottom CSS), above the hand strip and
  // the shop bar, below the ready button (dockHome / dockObstacles in testDock.js give the HUD boxes and rems).
  // {x, y} = a dragged position (top-left in px), remembered in sp.layoutLabPos; 「复位」 clears it.
  const [pos, setPos] = useState(null);
  const posRef = useRef(null);
  posRef.current = pos;
  const [anchor, setAnchor] = useState(null);   // {x, y, width} in px for the default home (no stored/dragged position)
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const setOpen = (next) => {
    setOpenState((cur) => {
      const value = typeof next === 'function' ? next(cur) : next;
      labStorage(LAB_OPEN_KEY, value ? '1' : '0');
      return value;
    });
  };
  useEffect(() => {
    if (!allowed) return undefined;
    const place = () => {
      const vw = window.innerWidth || 0;
      const vh = window.innerHeight || 0;
      if (vw <= 720) { setSheet(true); setAnchor(null); return; }
      let metrics = DOCK_REM;
      try {
        const host = document.querySelector('.gm') || dock.current;
        if (host) metrics = dockMetricsFromStyle(getComputedStyle(host));
      } catch { metrics = DOCK_REM; }
      let rem;
      try { rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 0; } catch { rem = 0; }
      const home = dockHome({ width: vw, height: vh, rem }, metrics);
      if (home.sheet) { setSheet(true); setAnchor(null); return; }
      setSheet(false);
      const root = home.rem || rem || 40;
      // default home: right of the test dock's home (the same row on the field, below the top bar, above the hand) —
      // the left-top strip the classic 测试 console leaves free. NOT the bottom-right: the player reported that the
      // bottom-right is where 「开始对局 / 准备」 sits. The dock is click-through anyway (see the aside style below):
      // only its own buttons take pointer events, everything else falls through to the game underneath.
      const gap = Math.max(metrics.margin, 0.12) * root;
      const width = Math.min(home.width, vw * 0.28);
      const x0 = Math.min(home.x + home.width + gap, Math.max(0, vw - width));
      setAnchor({ x: x0, y: home.y, width });
      // a remembered position (or a drag in progress) wins; keep it on screen when the window shrinks
      const cur = posRef.current;
      if (cur) {
        const p = clampDock(cur, { width: vw, height: vh }, { width: 0, height: 0 });
        if (p.x !== cur.x || p.y !== cur.y) setPos(p);
      }
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [allowed]);
  // a remembered position from an earlier session (sp.layoutLabPos) — the old default was left of the field
  useEffect(() => {
    if (!allowed) return;
    let stored = null;
    try {
      const raw = labStorage(LAB_POS_KEY);
      if (raw) { const p = JSON.parse(raw); if (Number.isFinite(Number(p?.x)) && Number.isFinite(Number(p?.y))) stored = { x: Number(p.x), y: Number(p.y) }; }
    } catch { stored = null; }
    if (stored) setPos(stored);
  }, [allowed]);
  useEffect(() => {
    if (!allowed) return undefined;
    let alive = true;
    const tick = () => {
      fetch(api + '/__lab/status').then((r) => r.json()).then((s) => { if (alive) setStatus(s); }).catch(() => { if (alive) setStatus({ live: null, error: 'unreachable' }); });
    };
    tick();
    const timer = setInterval(tick, 700);
    return () => { alive = false; clearInterval(timer); };
  }, [allowed, api]);
  useEffect(() => {
    const onKey = (e) => {
      if (!e || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Escape' && openRef.current) {
        e.preventDefault();
        e.stopPropagation();
        setOpen(false);
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  const post = async (path, body) => {
    if (busy) return;
    setBusy(true);
    setMsg('…');
    try {
      const r = await fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok) setMsg(`完成${j.ms != null ? ` (${j.ms} ms${j.digestOk ? '，状态一致' : ''})` : ''}`);
      else setMsg(`${(j && (j.detail || j.error)) || '失败'}`);
    } catch (e) { setMsg(`请求失败: ${e}`); }
    finally { setBusy(false); }
  };
  // back to the default bottom-right home: forget the stored position (also clears an old one from before the move)
  const resetPos = () => {
    dragRef.current = null;
    try { globalThis.localStorage?.removeItem(LAB_POS_KEY); } catch { /* private mode */ }
    setPos(null);
    setMsg('位置已复位');
  };
  const onTabContextMenu = (e) => {
    e.preventDefault();
    resetPos();
  };
  // drag by the header (open) or by the 「布局」 tab itself (closed or open); a click without movement still toggles
  const beginDrag = (e) => {
    if (sheet || (e.button != null && e.button !== 0)) return;
    const rect = dock.current?.getBoundingClientRect();
    if (!rect) return;
    suppressClickRef.current = false;
    dragRef.current = { id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top,
      w: rect.width, h: rect.height, sx: e.clientX, sy: e.clientY, moved: false };
  };
  const onHeadDown = (e) => {
    const target = e.target;
    if (target && typeof target.closest === 'function' && target.closest('button, a, input, select, textarea')) return;
    beginDrag(e);
    e.preventDefault();
  };
  const onTabDown = (e) => {
    beginDrag(e);
  };
  const onDragMove = (e) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.id) return;
    if (!d.moved) {
      if (Math.abs(e.clientX - d.sx) + Math.abs(e.clientY - d.sy) < 4) return;
      d.moved = true;
      try { e.currentTarget.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
    }
    const p = clampDock({ x: e.clientX - d.dx, y: e.clientY - d.dy }, { width: window.innerWidth, height: window.innerHeight }, { width: d.w, height: d.h });
    d.p = p;
    setPos(p);
  };
  const onDragUp = (e) => {
    const d = dragRef.current;
    if (!d || e.pointerId !== d.id) return;
    dragRef.current = null;
    if (!d.moved) return;
    suppressClickRef.current = true;
    if (d.p) labStorage(LAB_POS_KEY, JSON.stringify({ x: d.p.x, y: d.p.y }));
  };
  const onTabClick = () => {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    setOpen(!open);
  };
  const L = status?.live || null;
  if (!allowed) return null;
  const pendingResult = !!(L && !L.ended && L.pending && L.pending.hasResult && L.pending.result);
  // click-through: the dock container never takes pointer events — only its own buttons do (each button sets
  // pointer-events:auto inline). So the dark body and the gaps around it pass clicks to the game underneath
  // (棋盘 / 准备 / 开始对局 / 手牌). The collapsed 「布局」 tab is the one small button that is clickable.
  const style = {
    pointerEvents: 'none',
    ...(sheet || !anchor ? {} : pos ? { left: `${pos.x}px`, top: `${pos.y}px` } : { left: `${anchor.x}px`, top: `${anchor.y}px` }),
    ...(!sheet && anchor && open ? { width: `${anchor.width}px` } : {}),
  };
  const canSkip = !!(L && !L.ended && L.skip && L.skip.available > 0);
  // i18n-ignore: developer tool dock of tools/ai/rl/layout-lab.mjs (not a player-facing screen)
  const state = !L
    ? (status && status.error ? '控制接口不可用（layout-lab 启动器在运行吗？）' : '还没有对局：在大厅创建房间（同盟 → 终极，勾选「测试房间」）并开始。')
    : L.ended ? `本局结束：${L.summary?.victory ? '胜利' : '结束'}。可在游戏界面再开一局（下一个 seed）。`
      : pendingResult ? '这次摆放的结果：'
        : L.awaiting ? `第 ${L.round} 回合：机器人已买好（资金 ${L.funds}，手牌 ${L.hand}）→ 在棋盘上摆好阵容，点游戏里的「准备」。`
          : canSkip ? `第 ${L.round} 回合 · ${L.phase} — 战斗中：等它打完（默认），或点「跳过战斗」由服务端把这一场算完并直接结算（结果照常记录）。`
            : `第 ${L.round} 回合 · ${L.phase}${L.ready ? ' · 已准备' : ''}`;
  return html`<aside class=${cx('testconsole', open && 'is-open', sheet && 'is-sheet')} data-testid="layout-lab" ref=${dock} style=${style}>
    <button type="button" class="testconsole__tab" style="pointer-events:auto" aria-expanded=${open ? 'true' : 'false'}
      title="布局采集台（接受 / 重新摆放 / 跳过战斗）· 可拖动 · 右键复位"
      onPointerDown=${onTabDown} onPointerMove=${onDragMove} onPointerUp=${onDragUp} onPointerCancel=${onDragUp}
      onContextMenu=${onTabContextMenu} onClick=${onTabClick}>
      ${open ? '收起' : '布局'}
    </button>
    ${open ? html`<div class="testconsole__body">
      <header class="testconsole__head" onPointerDown=${onHeadDown} onPointerMove=${onDragMove} onPointerUp=${onDragUp} onPointerCancel=${onDragUp}>
        <${TestMark} />
        <b>布局采集台</b>
        <span class="t-dim">${L ? `seed ${L.seed} · R${L.round} · ${L.phase} · 已尝试 ${L.attempts}` : ''}</span>
        <button type="button" style="pointer-events:auto" onClick=${resetPos} title="复位到默认位置（也可右键「布局」按钮）">↺ 复位</button>
      </header>
      <div class="testconsole__row">${state}</div>
      ${pendingResult ? html`<div class="testconsole__row">
        <span>leaks: <b>${L.pending.result.leaks}</b></span>
        <span>killed: <b>${L.pending.result.killed}/${L.pending.result.total}</b></span>
        <span>layerGains: <b>${L.pending.result.layerGainSum}</b></span>
        <span>damageDealt: <b>${L.pending.result.damageDealt}</b></span>
      </div>
      <div class="testconsole__row">
        <button type="button" style="pointer-events:auto" disabled=${busy} onClick=${() => post('/__lab/accept')}>接受 → 下一回合</button>
        <button type="button" style="pointer-events:auto" disabled=${busy} onClick=${() => post('/__lab/rearrange')}>重新摆放（同一状态）</button>
      </div>` : null}
      ${canSkip ? html`<div class="testconsole__row">
        <button type="button" style="pointer-events:auto" disabled=${busy} onClick=${() => post('/__lab/skip')}
          title="由服务端把当前这场战斗（同一份 BattleSpec）算到结束，结果照常记录">⏭ 跳过战斗</button>
        <span class="t-dim">看完仍是默认</span>
      </div>` : null}
      ${msg ? html`<span class="t-dim">${msg}</span>` : null}
    </div>` : null}
  </aside>`;
}
