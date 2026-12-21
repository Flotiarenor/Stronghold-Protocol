// AI lab dock shell and its mode panels. TestConsole (g.test) deliberately stays in testConsole.js.
//
// DockFrame owns only the bits RecorderDock and LayoutLabDock had copied: the field-panel geometry from
// testDock.js, open/position storage, dragging and the per-mode status polling hook contract. Each mode still
// owns its explicit body; capability flags only decide which controls are shown.

import { useEffect, useRef, useState } from '../../vendor/hooks.module.js';
import { html } from './components.js';
import { store, useStore } from '../store.js';
import { clampDock, dockHome, dockMetricsFromStyle, DOCK_REM } from './testDock.js';
import { seedOptionLabel, seedStages, filterSeedItems } from './aiLabSeedFilter.js';

const cx = (...p) => p.flat().filter(Boolean).join(' ');

function storageGet(key) {
  try { return globalThis.localStorage?.getItem(key) ?? null; } catch { return null; }
}
function storageSet(key, value) {
  try { globalThis.localStorage?.setItem(key, String(value)); } catch { /* private mode */ }
}
function storageRemove(key) {
  try { globalThis.localStorage?.removeItem(key); } catch { /* private mode */ }
}

function readStoredPos(key) {
  try {
    const raw = storageGet(key);
    if (!raw) return null;
    const p = JSON.parse(raw);
    return Number.isFinite(Number(p?.x)) && Number.isFinite(Number(p?.y)) ? { x: Number(p.x), y: Number(p.y) } : null;
  } catch { return null; }
}

/**
 * Shared floating field panel. `storagePrefix` keeps the legacy keys ('sp.recorderDock', 'sp.layoutLab', ...).
 * `children` is a render function called with { open } so a panel can poll only while it is open.
 */
export function DockFrame({
  allowed, storagePrefix, testId, title, tabLabel, closeLabel = '收起',
  posKey = `${storagePrefix}Pos`, openKey = `${storagePrefix}Open`, children,
}) {
  const [open, setOpenState] = useState(() => storageGet(openKey) === '1');
  const [sheet, setSheet] = useState(false);
  const [pos, setPos] = useState(null);
  const [anchor, setAnchor] = useState(null);
  const posRef = useRef(null);
  posRef.current = pos;
  const dock = useRef(null);
  const dragRef = useRef(null);
  const suppressClickRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;

  const setOpen = (next) => {
    setOpenState((cur) => {
      const value = typeof next === 'function' ? next(cur) : next;
      storageSet(openKey, value ? '1' : '0');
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
    const stored = readStoredPos(posKey);
    if (stored) setPos(stored);
  }, [allowed, posKey]);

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

  const resetPos = () => {
    dragRef.current = null;
    storageRemove(posKey);
    setPos(null);
  };
  const onTabContextMenu = (e) => { e.preventDefault(); resetPos(); };
  const beginDrag = (e) => {
    if (sheet || (e.button != null && e.button !== 0)) return;
    const rect = dock.current?.getBoundingClientRect();
    if (!rect) return;
    suppressClickRef.current = false;
    dragRef.current = {
      id: e.pointerId, dx: e.clientX - rect.left, dy: e.clientY - rect.top,
      w: rect.width, h: rect.height, sx: e.clientX, sy: e.clientY, moved: false,
    };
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
    if (d.p) storageSet(posKey, JSON.stringify({ x: d.p.x, y: d.p.y }));
  };
  const onTabClick = () => {
    if (suppressClickRef.current) { suppressClickRef.current = false; return; }
    setOpen(!open);
  };

  if (!allowed) return null;
  const style = {
    ...(sheet || !anchor ? {} : pos ? { left: `${pos.x}px`, top: `${pos.y}px` } : { left: `${anchor.x}px`, top: `${anchor.y}px` }),
    ...(!sheet && anchor && open ? { width: `${Math.max(anchor.width, 280)}px` } : {}),
  };
  return html`<aside class=${cx('testconsole', open && 'is-open', sheet && 'is-sheet')} data-testid=${testId} ref=${dock} style=${style}>
    <button type="button" class="testconsole__tab" aria-expanded=${open ? 'true' : 'false'}
      title=${`${title}（可拖动 · 右键复位）`} onPointerDown=${onTabDown} onPointerMove=${onDragMove} onPointerUp=${onDragUp}
      onPointerCancel=${onDragUp} onContextMenu=${onTabContextMenu} onClick=${onTabClick}>
      ${open ? closeLabel : tabLabel}
    </button>
    ${open ? html`<div class="testconsole__body">
      <header class="testconsole__head" onPointerDown=${onHeadDown} onPointerMove=${onDragMove} onPointerUp=${onDragUp} onPointerCancel=${onDragUp}>
        <span class="testmark" data-testid="test-mark">测试</span>
        <b>${title}</b>
        <button type="button" onClick=${resetPos} title="复位到默认位置（也可右键页签）">↺ 复位</button>
      </header>
      ${typeof children === 'function' ? children({ open }) : children}
    </div>` : null}
  </aside>`;
}

function useSeedFilter(items, defaultMode) {
  const [mode, setMode] = useState(defaultMode);
  const [played, setPlayed] = useState('all');
  const [bucket, setBucket] = useState('all');
  const [stage, setStage] = useState('all');
  const stages = seedStages(items);
  const activeStage = stage === 'all' || stages.includes(stage) ? stage : 'all';
  const filtered = filterSeedItems(items, { mode, played, bucket, stage: activeStage });
  return { mode, setMode, played, setPlayed, bucket, setBucket, stage: activeStage, setStage, stages, filtered };
}

function SeedFilterRows({ filters }) {
  const f = filters;
  return html`<div class="testconsole__row">
      <label class="testconsole__field">模式
        <select value=${f.mode} onChange=${(e) => f.setMode(e.target.value)}>
          <option value="full">整局录制</option>
          <option value="short4">short4</option>
        </select>
      </label>
      <label class="testconsole__field">复奏难度
        <select value=${f.bucket} onChange=${(e) => f.setBucket(e.target.value)}>
          <option value="all">全部</option>
          <option value="win">胜</option>
          <option value="ge13">≥13 轮</option>
          <option value="lt13">&lt;13 轮</option>
          <option value="lt10">&lt;10 轮</option>
          <option value="lt7">&lt;7 轮</option>
        </select>
      </label>
    </div>
    <div class="testconsole__row">
      <label class="testconsole__field">已打
        <select value=${f.played} onChange=${(e) => f.setPlayed(e.target.value)}>
          <option value="all">全部</option>
          <option value="played">已打</option>
          <option value="unplayed">未打</option>
        </select>
      </label>
      <label class="testconsole__field">地图
        <select value=${f.stage} onChange=${(e) => f.setStage(e.target.value)}>
          <option value="all">全部</option>
          ${f.stages.map((s) => html`<option value=${s}>${s}</option>`)}
        </select>
      </label>
      <span class="t-dim">筛出 ${f.filtered.length} 个</span>
    </div>`;
}

function SeedSelect({ items, value, mode, onChange }) {
  return html`<select style="max-width:190px"
      value=${items.some((x) => x.seed === Number(value)) ? String(value) : ''}
      onChange=${(e) => { if (e.target.value) onChange(e.target.value); }}
      title="从可打种子清单选择（已打/未打；可先按模式/难度/地图筛选）">
    <option value="">${items.length ? '清单…' : '（无符合条件的种子）'}</option>
    ${items.map((it) => html`<option value=${String(it.seed)}>${seedOptionLabel(it, mode)}</option>`)}
  </select>`;
}

function allowedMode(pub, mode, legacyKey) {
  return pub?.aiLab?.mode === mode || pub?.[legacyKey] === true;
}

/** @param {{ api?: string }} [props] */
export function RecorderDock({ api = '' } = {}) {
  const pub = useStore((s) => s.match.public);
  const allowed = allowedMode(pub, 'record', 'recorder');
  return html`<${DockFrame} allowed=${allowed} storagePrefix="sp.recorderDock" testId="recorder-dock"
      title="采集台" tabLabel="采集">
    ${({ open }) => html`<${RecorderPanel} open=${open} api=${api} />`}
  </${DockFrame}>`;
}

function RecorderPanel({ open, api }) {
  const [status, setStatus] = useState(null);
  const [attempts, setAttempts] = useState([]);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [seedText, setSeedText] = useState('');
  const [showResume, setShowResume] = useState(false);
  const [tick, setTick] = useState(0);
  const seedDirtyRef = useRef(false);
  const seedAutoRef = useRef(null);
  const initialSeed = status?.selectedSeed ?? status?.live?.seed ?? status?.seed ?? null;
  const seedFilter = useSeedFilter(status?.seedCatalog ?? status?.seeds ?? [], 'full');

  const pullStatus = () => fetch(api + '/__rec/status', { cache: 'no-store' })
    .then((r) => r.json()).then((s) => setStatus(s))
    .catch(() => setStatus({ error: 'unreachable' }));
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const tickStatus = () => {
      fetch(api + '/__rec/status', { cache: 'no-store' }).then((r) => r.json()).then((s) => { if (alive) setStatus(s); })
        .catch(() => { if (alive) setStatus({ error: 'unreachable' }); });
    };
    tickStatus();
    const timer = setInterval(tickStatus, 1500);
    return () => { alive = false; clearInterval(timer); };
  }, [open, api]);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const tickAttempts = () => {
      fetch(api + '/__rec/attempts', { cache: 'no-store' }).then((r) => r.json())
        .then((j) => { if (alive) setAttempts(Array.isArray(j?.attempts) ? j.attempts : []); })
        .catch(() => { if (alive) setAttempts([]); });
    };
    tickAttempts();
    const timer = setInterval(tickAttempts, 5000);
    return () => { alive = false; clearInterval(timer); };
  }, [open, api, tick]);
  useEffect(() => {
    if (initialSeed == null) return;
    const s = String(initialSeed);
    if (seedAutoRef.current === s) return;
    seedAutoRef.current = s;
    seedDirtyRef.current = false;
    setSeedText(s);
  }, [initialSeed]);

  const post = async (path, body, describe) => {
    if (busy) return;
    setBusy(true);
    setMsg('…');
    try {
      const r = await fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok) {
        setMsg(describe ? describe(j) : '完成');
        if (j.seed != null && j.seed !== '') { setSeedText(String(j.seed)); seedDirtyRef.current = false; }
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
  const L = status?.live || null;
  const items = seedFilter.filtered;
  const wantSeed = Number(seedText) || Number(status?.seed) || 0;
  const oldAttempts = attempts.filter((a) => Number(a.seed) === wantSeed);
  const rounds = L?.rounds || [];
  const state = !status ? '读取状态…'
    : status.error ? '控制接口不可用（browser-recorder 启动器还在运行吗？）'
      : L ? `seed ${L.seed} · attempt ${L.attempt} · 第 ${L.round} 回合 · ${L.phase}${L.branch ? ` · 分支 ${L.branch}` : ''}${L.steps != null ? ` · 步骤 ${L.steps}` : ''}`
        : `当前没有进行中的对局${status.last ? ` · 上一个 attempt-${String(status.last.attempt).padStart(3, '0')}（seed ${status.last.seed}，${status.last.status}）` : ''}`;
  return html`<div class="testconsole__row" data-testid="recorder-dock-state">${state}</div>
    <${SeedFilterRows} filters=${seedFilter} />
    <div class="testconsole__row">
      <label class="testconsole__field">seed
        <input type="text" inputmode="numeric" value=${seedText} style="width:92px"
          onInput=${(e) => { seedDirtyRef.current = true; setSeedText(String(e.target.value || '').replace(/[^\d]/g, '')); }}
          onKeyDown=${(e) => { if (e.key === 'Enter') { e.preventDefault(); const n = Number(seedText); if (n > 0) confirmDo(`用 seed ${n} 开新局？当前对局会被结束并保留。`, () => post('/__rec/new-match', { seed: n }, (j) => `已开新局：seed ${j.seed}，attempt ${j.attempt}`)); } }} />
      </label>
      <${SeedSelect} items=${items} value=${seedText} mode=${seedFilter.mode}
        onChange=${(v) => { seedDirtyRef.current = true; setSeedText(String(v)); }} />
    </div>
    <div class="testconsole__row">
      <button type="button" disabled=${busy} onClick=${() => {
        const n = Number(seedText);
        if (!(Number.isInteger(n) && n > 0)) { setMsg('请输入/选择清单里的 seed'); return; }
        confirmDo(`用 seed ${n} 开新局？当前对局会被结束并保留（旧 attempt 标 discarded）。`, () => post('/__rec/new-match', { seed: n }, (j) => `已开新局：seed ${j.seed}，attempt ${j.attempt}`));
      }}>用这个 seed 开新局</button>
      <button type="button" disabled=${busy} onClick=${() => confirmDo('重开当前 seed？当前对局会被结束并保留（旧 attempt 标 discarded）。', () => post('/__rec/new-match', { mode: 'same' }, (j) => `重开当前 seed ${j.seed}：attempt ${j.attempt}`))}>
        重开当前 seed
      </button>
    </div>
    <div class="testconsole__row">⟲ 回合回退：
      ${rounds.length ? rounds.map((c) => html`<button type="button" disabled=${busy || !L.canRollback}
        title=${c.round === L.round ? '回到当前回合开始（机变前/休整期）' : `回到第 ${c.round} 回合开始`}
        onClick=${() => confirmDo(`回到第 ${c.round} 回合开始？第 ${c.round} 回合之后的当前分支会标 discarded。`, () => post('/__rec/rollback', { round: c.round }, (j) => `已回到 R${j.round}（${j.phase}），分支 ${j.branch}；重放 ${j.replayMs} ms，digest 一致`))}>
        R${c.round}${c.round === L.round ? '·当前' : ''}${c.phase === 'SP_DRAFT' ? '·机变前' : ''}
      </button>`) : html`<span class="t-dim">还没有 checkpoint（先打完第 1 回合的准备阶段）</span>`}
      ${L && !L.canRollback ? html`<span class="t-dim">（回到休整期/机变阶段才可回退）</span>` : null}
    </div>
    <div class="testconsole__row">
      <button type="button" onClick=${() => { setShowResume(!showResume); setTick((x) => x + 1); }}>
        ${showResume ? '▲ 收起旧 attempt' : '▼ 从旧 attempt 的回合续跑'}
      </button>
      ${status?.player ? html`<span class="t-dim">玩家 ${status.player}</span>` : null}
    </div>
    ${showResume ? html`<div data-testid="recorder-dock-attempts" style="max-height:190px;overflow:auto">
      <div class="t-dim">seed ${wantSeed || '-'} 的 attempt（点回合按钮 = 从该 attempt 的该回合 checkpoint 重放续跑，新开一个 attempt）：</div>
      ${oldAttempts.length ? oldAttempts.map((a) => html`<div class="testconsole__row">
        <b>attempt-${String(a.attempt).padStart(3, '0')}</b>
        <span class="t-dim">seed ${a.seed}${a.player ? ` · ${a.player}` : ''} · ${a.status || ''}${a.discarded ? ' · 旧' : ''}${a.outcome?.victory === true ? ' · 胜' : a.outcome?.reason ? ` · ${a.outcome.reason}` : ''}</span>
        ${(a.rounds || []).map((r) => html`<button type="button" disabled=${busy}
          title=${`从 attempt ${a.attempt} 的第 ${r.round} 回合（${r.phase}）重启：服务端重放该 attempt 的已确认前缀并校验 checkpoint`}
          onClick=${() => confirmDo(`从 attempt-${String(a.attempt).padStart(3, '0')} 的第 ${r.round} 回合重新开始？当前对局会被结束，新的一局会从该回合的 ${r.phase} 继续。`, () => post('/__rec/resume', { attempt: a.attempt, round: r.round }, (j) => `已从 attempt-${String(a.attempt).padStart(3, '0')} R${j.round} 续跑：新 attempt ${j.attempt}，seed ${j.seed}`))}>
          R${r.round}${r.phase === 'SP_DRAFT' ? '·机变前' : ''}
        </button>`)}
      </div>`) : html`<div class="testconsole__row t-dim">这个 seed 还没有旧 attempt（开过一局后这里会出现）。</div>`}
    </div>` : null}
    ${msg ? html`<div class="testconsole__row"><span class="t-dim">${msg}</span></div>` : null}`;
}

/** @param {{ api?: string }} [props] */
export function LayoutLabDock({ api = '' } = {}) {
  const pub = useStore((s) => s.match.public);
  const allowed = allowedMode(pub, 'layout', 'lab');
  return html`<${DockFrame} allowed=${allowed} storagePrefix="sp.layoutLab" testId="layout-lab"
      title="布局采集台" tabLabel="布局">
    ${({ open }) => html`<${LayoutPanel} open=${open} api=${api} />`}
  </${DockFrame}>`;
}

function LayoutPanel({ open, api }) {
  const [status, setStatus] = useState(null);
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const tick = () => {
      fetch(api + '/__lab/status').then((r) => r.json()).then((s) => { if (alive) setStatus(s); }).catch(() => { if (alive) setStatus({ live: null, error: 'unreachable' }); });
    };
    tick();
    const timer = setInterval(tick, 700);
    return () => { alive = false; clearInterval(timer); };
  }, [open, api]);
  const post = async (path, body) => {
    if (busy) return;
    setBusy(true);
    setMsg('…');
    try {
      const r = await fetch(api + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok) setMsg(`完成${j.ms != null ? ` (${j.ms} ms${j.digestOk ? '，状态一致' : ''})` : ''}`);
      else setMsg(`${(j && (j.detail || j.error)) || '失败'}`);
      // AI 最漏局面队列：阵亡/对局结束后点「重新摆放（同一状态）」或「接受 → 下一个最漏局面」时，本地 store 里还留着上一场的
      // match.result（界面因此一直停在结算屏；队列 host 已把同一题/下一条重放并 resync 成新的 m.public）。这里清掉本地的
      // result，界面就回到游戏屏（题目盘已预置，可继续摆）。
      if (j && j.ok && j.info && j.info.live && j.info.live.mode === 'ai-queue'
        && (j.advanced === true || (j.round != null && String(path).endsWith('/__lab/rearrange')))) {
        try { if (store.get().match.result) store.patch('match', { result: null }); } catch { /* ignore */ }
      }
      return j;
    } catch (e) { setMsg(`请求失败: ${e}`); return null; }
    finally { setBusy(false); }
  };
  const L = status?.live || null;
  // 「最漏局面队列」 mode (layout-lab.mjs --queue): live.queue carries the current entry { id, rank, seed, round,
  // leaks:{legacy,human}, position, total, why, boardPreset, exhausted }. Normal bot-economy sessions have no queue.
  const Q = L && L.queue && L.queue.id ? L.queue : null;
  // AI-worst queue entries (layout-lab-ai-queue-match.mjs): source 'ai' / aiLeaks — 「AI 当时漏了 N 个」 is the reason;
  // the human-recorded queue entries carry leaks {human, legacy} instead.
  const AQ = !!(Q && (Q.source === 'ai' || Q.aiLeaks != null));
  // 莱塔尼亚线: queue.focus 'lethaniaShip' = the AI's plan focus was forced to 莱塔尼亚; absent/null = legacy heuristic focus
  const QLINE = Q && Q.focus === 'lethaniaShip' ? '莱塔尼亚线 · ' : (Q && Q.focus ? 'focus ' + Q.focus + ' · ' : '');
  const pendingResult = !!(L && !L.ended && L.pending && L.pending.hasResult && L.pending.result);
  const canSkip = !!(L && !L.ended && L.skip && L.skip.available > 0);
  const state = !L
    ? (status && status.error ? '控制接口不可用（layout-lab 启动器在运行吗？）' : '还没有对局：在大厅创建房间（同盟 → 终极，勾选「测试房间」）并开始。')
    : Q && L.queue.exhausted ? `最漏局面队列已跑完（${L.queue.position}/${L.queue.total}）。可在游戏界面再开一局。`
      : L.ended ? `本局结束：${L.summary?.victory ? '胜利' : '结束'}。可在游戏界面再开一局（下一个 seed）。`
        : pendingResult ? (Q ? `这次摆放的结果（${Q.id}）${L.matchEnded && AQ ? `（本局已结束 · ${L.summary?.victory ? '胜利' : '阵亡'} —— 已记入 attempt；仍可「重新摆放（同一状态）」重试这一题，或「接受 → 下一个最漏局面」）` : ''}：` : '这次摆放的结果：')
          : Q && L.awaiting ? `最漏局面 ${Q.position}/${Q.total} · seed ${Q.seed} · 第 ${Q.round} 回合：${AQ ? QLINE + 'AI 当时买好并摆好的局面，棋盘已按 AI 原盘预置' : '人类当时买好的局面，棋盘已按人类原盘预置'}（${Q.boardPreset?.pieces ?? '?'} 个棋子）→ 直接在棋盘上改，改完点游戏里的「准备」。`
            : L.awaiting ? `第 ${L.round} 回合：机器人已买好（资金 ${L.funds}，手牌 ${L.hand}）→ 在棋盘上摆好阵容，点游戏里的「准备」。`
              : canSkip ? `第 ${L.round} 回合 · ${L.phase} — 战斗中：等它打完（默认），或点「跳过战斗」由服务端把这一场算完并直接结算（结果照常记录）。`
                : `第 ${L.round} 回合 · ${L.phase}${L.ready ? ' · 已准备' : ''}`;
  return html`${Q ? html`<div class="testconsole__row">
      <span class="t-dim">${AQ
        ? html`为什么是这题：${Q.id} · 排名 ${Q.position}/${Q.total} · <b>${QLINE}AI 当时漏了 ${Q.aiLeaks ?? '?'} 个</b>（策略臂 ${Q.arm ?? '?'}${Q.focus ? ' · focus ' + Q.focus : ''} · seed ${Q.seed} · R${Q.round}）`
        : html`为什么是这题：${Q.id} · 排名 ${Q.position}/${Q.total} · <b>人类当时漏了 ${Q.leaks?.human ?? '?'} 个</b>（legacy 当时漏 ${Q.leaks?.legacy ?? '?'}）· seed ${Q.seed} · R${Q.round}${Q.source ? ' · ' + Q.source : ''}`}</span>
    </div>` : null}
    <div class="testconsole__row">${state}</div>
    ${pendingResult ? html`<div class="testconsole__row">
      <span>leaks: <b>${L.pending.result.leaks}</b></span>
      <span>killed: <b>${L.pending.result.killed}/${L.pending.result.total}</b></span>
      <span>layerGains: <b>${L.pending.result.layerGainSum}</b></span>
      <span>damageDealt: <b>${L.pending.result.damageDealt}</b></span>
    </div>
    <div class="testconsole__row">
      <button type="button" disabled=${busy} onClick=${() => post('/__lab/accept')}>${Q ? '接受 → 下一个最漏局面' : '接受 → 下一回合'}</button>
      <button type="button" disabled=${busy} onClick=${() => post('/__lab/rearrange')}>重新摆放（同一状态）</button>
    </div>` : null}
    ${canSkip ? html`<div class="testconsole__row">
      <button type="button" disabled=${busy} onClick=${() => post('/__lab/skip')}
        title="由服务端把当前这场战斗（同一份 BattleSpec）算到结束，结果照常记录">⏭ 跳过战斗</button>
      <span class="t-dim">看完仍是默认</span>
    </div>` : null}
    ${msg ? html`<span class="t-dim">${msg}</span>` : null}`;
}

/**
 * Single game-page entry for AI sessions. TestConsole is intentionally not rendered here: a test room may
 * carry both TEST and AI-lab controls, and the engine test dock is not a lab capability.
 */
export function AiLabDock({ api = '', active = true } = {}) {
  const pub = useStore((s) => s.match.public);
  const mode = pub?.aiLab?.mode || (pub?.recorder === true ? 'record' : (pub?.lab === true ? 'layout' : null));
  // The old recorder dock stayed available on the result screen (restart after a loss); the layout dock did not.
  if (mode === 'record') return html`<${RecorderDock} api=${api} />`;
  if (mode === 'layout') {
    // AI 最漏局面队列（pub.aiLab.queue）：结算屏也保留「布局」dock —— 阵亡/对局结束后 host 已把这次摆放自动定案
    // （attempt + decision，accepted:false, reason:'defeat'），玩家在结算屏仍要点「重新摆放（同一状态）」或
    // 「接受 → 下一个最漏局面」；点成功后 LayoutPanel 清掉本地 match.result，界面回到游戏屏继续摆盘。
    const queued = pub?.aiLab?.queue === true;
    return active || queued ? html`<${LayoutLabDock} api=${api} />` : null;
  }
  if (mode === 'short4') return active ? html`<${Short4Dock} api=${api} />` : null;
  return null;
}

// i18n-ignore: developer tool dock of tools/ai/rl/short4.mjs (not a player-facing screen)
/** @param {{ api?: string }} [props] */
export function Short4Dock({ api = '' } = {}) {
  const pub = useStore((s) => s.match.public);
  const allowed = pub?.aiLab?.mode === 'short4';
  return html`<${DockFrame} allowed=${allowed} storagePrefix="sp.short4" testId="short4-dock"
      title="短局（前 4 回合）" tabLabel="短局">
    ${({ open }) => html`<${Short4Panel} open=${open} api=${api} />`}
  </${DockFrame}>`;
}

function Short4Panel({ open, api }) {
  const [status, setStatus] = useState(null);
  const [seedText, setSeedText] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const seedDirtyRef = useRef(false);
  const seedAutoRef = useRef(null);
  const initialSeed = status?.seed ?? null;
  const seedFilter = useSeedFilter(status?.seedCatalog ?? status?.seeds ?? [], 'short4');
  useEffect(() => {
    if (!open) return undefined;
    let alive = true;
    const tick = () => {
      fetch(api + '/__ai/status', { cache: 'no-store' }).then((r) => r.json())
        .then((s) => { if (alive) setStatus(s); })
        .catch(() => { if (alive) setStatus({ error: 'unreachable' }); });
    };
    tick();
    const timer = setInterval(tick, 1000);
    return () => { alive = false; clearInterval(timer); };
  }, [open, api]);
  useEffect(() => {
    if (initialSeed == null) return;
    const s = String(initialSeed);
    if (seedAutoRef.current === s) return;
    seedAutoRef.current = s;
    seedDirtyRef.current = false;
    setSeedText(s);
  }, [initialSeed]);
  const act = async (action, args, describe, confirmText) => {
    if (busy) return;
    if (confirmText) {
      try { if (globalThis.confirm && !globalThis.confirm(confirmText)) return; } catch { /* ignore */ }
    }
    setBusy(true);
    setMsg('…');
    try {
      const r = await fetch(api + '/__ai/action', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, args: args || {} }),
      });
      const j = await r.json().catch(() => ({}));
      if (j && j.ok) {
        setMsg(describe ? describe(j) : '完成');
        if (j.seed != null && j.seed !== '') { setSeedText(String(j.seed)); seedDirtyRef.current = false; }
      }
      else setMsg(`${(j && (j.detail || j.error)) || '失败'}`);
    } catch (e) { setMsg(`请求失败: ${e}`); }
    finally { setBusy(false); }
  };
  const L = status?.live || null;
  const comp = status?.completed || null;
  const canSkip = !!(status?.can?.skip && status.can.skip.available > 0);
  const items = seedFilter.filtered;
  const state = !status ? '读取状态…'
    : status.error ? '控制接口不可用（short4 启动器还在运行吗？）'
      : comp ? `第 ${comp.afterRound ?? 4} 回合结算完成，已停止（不会进入下一回合）。`
        : L ? `seed ${L.seed} · R${L.round} ${L.phase} · 资金 ${L.funds ?? '-'} · 调度中心 Lv${L.level ?? '-'}（升级 ${L.upgradePrice ?? '-'}）`
          : '还没有对局：在游戏页创建房间（同盟 → 终极，一个真人座位）并开始。';
  return html`<div class="testconsole__row" data-testid="short4-dock-state">${state}</div>
    ${L ? html`<div class="testconsole__row">
      <span>棋子 <b>${L.owned ?? '-'}</b></span>
      <span>${L.ready ? '已准备' : '未准备'}</span>
      ${status?.lastResult ? html`<span>上回合 damage <b>${status.lastResult.damageDealt}</b></span>` : null}
    </div>` : null}
    ${canSkip ? html`<div class="testconsole__row">
      <button type="button" disabled=${busy} onClick=${() => act('skip', {}, (j) => `服务端已算完战斗（${j.skipped} 场）`)}>⏭ 跳过战斗</button>
      <span class="t-dim">同一份 BattleSpec 由服务端结算，结果照常记录</span>
    </div>` : null}
    <${SeedFilterRows} filters=${seedFilter} />
    <div class="testconsole__row">
      <label class="testconsole__field">seed
        <input type="text" inputmode="numeric" value=${seedText} style="width:92px"
          onInput=${(e) => { seedDirtyRef.current = true; setSeedText(String(e.target.value || '').replace(/[^\d]/g, '')); }} />
      </label>
      <${SeedSelect} items=${items} value=${seedText} mode=${seedFilter.mode}
        onChange=${(v) => { seedDirtyRef.current = true; setSeedText(String(v)); }} />
      <button type="button" disabled=${busy} onClick=${() => {
        const n = Number(seedText);
        if (!(Number.isInteger(n) && n > 0)) { setMsg('请输入正整数 seed'); return; }
        act('seed', { seed: n }, (j) => `已用 seed ${j.seed} 开新局`);
      }}>用这个 seed 开新局</button>
    </div>
    <div class="testconsole__row">
      <button type="button" disabled=${busy}
        onClick=${() => act('restart', {}, (j) => `已重开 seed ${j.seed}`, '重开当前 seed？当前对局会结束并保留为 aborted run。')}>重开当前 seed</button>
    </div>
    ${msg ? html`<div class="testconsole__row"><span class="t-dim">${msg}</span></div>` : null}`;
}
