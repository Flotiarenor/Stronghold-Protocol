// tools/ai/rl/layout-lab-dryrun.mjs — headless dry run of the layout lab over the first rounds: no arrangement
// skill required (it just readies whatever is on the board), used to check the SHOPPING / LEVEL rhythm of the
// buying arm (R1 fixed opening, then --arm), e.g. seed 1001:
//
//   node tools/ai/rl/layout-lab-dryrun.mjs --seed 1001 --rounds 5 [--arm chess] [--out tools/ai/rl/out/layout-lab-dryrun]
//
// Spawns layout-lab.mjs as a child process (port 0), connects as the browser with the shared ws test client and the
// sim client (battles simulated client-side like the page), creates a TEST room (room.create test:true), starts, and
// for every round: waits for the handover (labInfo.awaiting), records
//   round, funds, level, upgradePrice, owned (allChess), board (deployCount), hand (chess + items), opening (R1)
// then sends g.ready, waits for the battle result, POSTs /__lab/accept, and continues. It never rearranges.
// Prints a markdown table and the JSON path.

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { TestClient } from '../../../test/helpers/wsClient.js';
import { attachWsSimClient } from '../../../test/match/simClient.js';
import { getVersionData, setData } from '../../../server/data.js';
import { DataSource } from '../../../server/sim/simdata.js';
import { installOfficialBounds, officialBoundsOf } from '../../../shared/plugins/officialBounds.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../../..');
const CLI = path.join(HERE, 'layout-lab.mjs');
const VERSION = 'act3autochess@V3_1_1';
const argv = process.argv.slice(2);
const arg = (name, d) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : d; };
const SEED = Math.trunc(Number(arg('seed', 1001))) >>> 0;
const ROUNDS = Math.max(1, Math.trunc(Number(arg('rounds', 5))));
const ARM = String(arg('arm', 'chess'));
const OUT = path.resolve(arg('out', path.join(HERE, 'out', 'layout-lab-dryrun')));

const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
const VERSION_DATA = getVersionData(VERSION, { log: quietLog });
setData(VERSION_DATA);
installOfficialBounds(officialBoundsOf(VERSION_DATA));
const DS = new DataSource(VERSION_DATA, null);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(...a);

let child = null;
process.on('exit', () => { try { child?.kill(); } catch { /* ignore */ } });

async function ok(c, msg, label) {
  const r = await c.request(msg);
  if (r.t !== 'ok') throw new Error(`${label || msg.t} refused: ${JSON.stringify(r).slice(0, 300)}`);
  return r;
}
const latest = (c, type) => { for (let i = c.log.length - 1; i >= 0; i--) if (c.log[i].t === type) return c.log[i]; return null; };
const latestPrivate = (c) => latest(c, 'm.private');
const latestPublic = (c) => latest(c, 'm.public');
async function waitFor(fn, what, timeout = 40000) {
  const t0 = Date.now();
  for (;;) {
    let v; try { v = await fn(); } catch { v = null; }
    if (v) return v;
    if (Date.now() - t0 > timeout) throw new Error(`timeout waiting for ${what}`);
    await sleep(30);
  }
}

const TILES = [];
for (let r = 12; r >= 9; r--) for (const col of [5, 4, 6, 3, 7, 2, 8, 9, 10]) TILES.push([r, col]);
/** Put every chess/token of the hand onto a free board tile (any legal tile/dir); returns how many were moved. */
async function deployHand(c) {
  let priv = latestPrivate(c);
  let moved = 0;
  for (let guard = 0; guard < 24; guard++) {
    const piece = (priv.hand || []).find((p) => p && (p.kind === 'chess' || p.kind === 'token'));
    if (!piece) break;
    let done = false;
    for (const [row, col] of TILES) {
      for (const dir of ['DOWN', 'RIGHT', 'LEFT', 'UP']) {
        const r = await c.request({ t: 'g.move', uid: piece.uid, to: { area: 'board', row, col }, dir });
        if (r.t === 'ok') { done = true; moved++; break; }
      }
      if (done) break;
    }
    if (!done) break;
    await sleep(40);
    priv = latestPrivate(c);
  }
  return moved;
}

async function startLauncher() {
  child = spawn(process.execPath, [CLI, '--port', '0', '--host', '127.0.0.1', '--seeds', String(SEED), '--out', OUT, '--arm', ARM], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let stdout = ''; let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  let port = null;
  const t0 = Date.now();
  while (!port) {
    const m = /http:\/\/127\.0\.0\.1:(\d+)\//.exec(stdout);
    if (m) port = Number(m[1]);
    if (child.exitCode != null) throw new Error(`launcher exited early (${child.exitCode})\n${stdout}\n${stderr}`);
    if (Date.now() - t0 > 30000) throw new Error(`launcher did not print its URL\n${stdout}\n${stderr}`);
    await sleep(50);
  }
  return { port, base: `http://127.0.0.1:${port}`, output: () => ({ stdout, stderr }) };
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const srv = await startLauncher();
  const getStatus = async () => (await fetch(srv.base + '/__lab/status')).json();
  const post = async (p, body) => (await fetch(srv.base + p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body || {}) })).json();
  const c = await TestClient.connect(`ws://127.0.0.1:${srv.port}/ws`);
  c.id = (await c.hello('DryRun')).playerId;
  c.sim = attachWsSimClient(c, { ds: DS, pace: 'instant', speed: 40, withCs: true });
  await ok(c, { t: 'room.create', mode: 'coop', difficulty: 'ABYSS', version: VERSION, test: true }, 'room.create');
  const rs = await c.waitFor('room.state', (m) => m && m.code, 5000);
  await ok(c, { t: 'room.contentReady', cs: rs.content && rs.content.cs, ok: true }, 'room.contentReady');
  await waitFor(() => { const s = latest(c, 'room.state'); return s && s.seats[0] && s.seats[0].content === 'ready'; }, 'content ready');
  await ok(c, { t: 'room.start' }, 'room.start');

  const rows = [];
  for (let guard = 0; guard < 60; guard++) {
    const st = await waitFor(async () => { const s = await getStatus(); return s.live && (s.live.awaiting || s.live.ended) ? s : null; }, 'awaiting/ended', 60000);
    const L = st.live;
    if (L.ended || L.round > ROUNDS) break;
    const row = { round: L.round, funds: L.funds, level: L.level, upgradePrice: L.upgradePrice, owned: L.owned, deployCap: L.deployCap,
      board: L.board, hand: L.hand, opening: L.opening ? { bought: L.opening.bought, picks: L.opening.picks.map((p) => `${p.id}(cls${p.cls})@${p.price}`), frozen: L.opening.frozen, why: L.opening.freezeWhy } : null,
      handKinds: null };
    // the handover's m.private may still be in flight when the HTTP status already says awaiting
    const priv = await waitFor(() => { const p = latestPrivate(c); return p && p.playerId === c.id && p.hand !== undefined ? p : null; }, `R${L.round} m.private`, 10000);
    row.handKinds = (priv?.hand || []).filter(Boolean).map((p) => `${p.kind}:${p.id}`);
    const moved = await deployHand(c);
    row.placed = moved;
    await ok(c, { t: 'g.ready', ready: true }, `g.ready R${L.round}`);
    const st2 = await waitFor(async () => { const s = await getStatus(); return s.live && s.live.pending && s.live.pending.hasResult ? s : null; }, `R${L.round} result`, 60000);
    row.result = st2.live.pending.result;
    rows.push(row);
    const acc = await post('/__lab/accept', {});
    if (!acc.ok) throw new Error(`accept failed: ${JSON.stringify(acc).slice(0, 200)}`);
    log(`R${L.round}: funds ${row.funds} → level ${row.level} (upgrade ${row.upgradePrice}) owned ${row.owned}/${row.deployCap} hand ${row.hand} ` +
      `leaks ${row.result.leaks} layerGains ${row.result.layerGainSum} dmg ${row.result.damageDealt}` +
      (row.opening ? ` | opening bought ${row.opening.bought}: ${row.opening.picks.join(', ')} frozen=${row.opening.frozen} (${row.opening.why})` : ''));
  }
  const outFile = path.join(OUT, `dryrun-${SEED}-${ARM}-${Date.now()}.json`);
  fs.writeFileSync(outFile, JSON.stringify({ seed: SEED, arm: ARM, version: VERSION, rounds: rows }, null, 1));
  log('');
  log('| round | funds at handover | shop level | upgradePrice | owned chess | deployCap | hand (chess+items) | leaks | layerGains |');
  log('|---|---|---|---|---|---|---|---|---|');
  for (const r of rows) log(`| R${r.round} | ${r.funds} | ${r.level} | ${r.upgradePrice} | ${r.owned} | ${r.deployCap} | ${r.handKinds.join(' ') || '0'} | ${r.result.leaks} | ${r.result.layerGainSum} |`);
  log(`\nsaved ${outFile}`);
  try { await post('/__lab/shutdown', {}); } catch { /* ignore */ }
  for (let i = 0; i < 100 && child.exitCode == null; i++) await sleep(50);
  await c.close().catch(() => {});
}

main().catch((e) => { console.error(e && e.stack || e); process.exitCode = 1; }).finally(() => { try { child?.kill(); } catch { /* ignore */ } });
