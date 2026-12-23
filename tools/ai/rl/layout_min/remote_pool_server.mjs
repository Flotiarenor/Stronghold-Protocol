// Plain-TCP LAN worker server for the local RL layout lab (no encryption: trusted LAN only).
// Each connection: first line {op:"init",only,seeds,rounds}; then the existing serve_min JSONL protocol is proxied.
import net from 'node:net';
import { spawn } from 'node:child_process';

const argv = process.argv.slice(2);
const opt = {};
for (let i = 0; i < argv.length; i++) if (argv[i].startsWith('--')) opt[argv[i].slice(2)] = argv[i + 1] ?? true;
const HOST = String(opt.host || '0.0.0.0');
const PORT = Number(opt.port || 9321);
const CWD = String(opt.cwd || '/opt/stronghold-rl');
const ENTRY = 'tools/ai/rl/layout_min/serve_min.mjs';
const CLEAR_ENTRY = 'tools/ai/rl/layout_min/serve_clear.mjs';

const server = net.createServer((sock) => {
  sock.setNoDelay(true);
  let child = null;
  let buf = '';
  const spawnWorker = (init) => {
    const dataset = typeof init.dataset === 'string' ? init.dataset : '';
    const isClear = dataset.startsWith('heuristic-clear') || init.mode === 'clear';
    const args = isClear
      ? [CLEAR_ENTRY, '--serve', '--only', String(init.only ?? ''), '--dataset', dataset || 'heuristic-clear-abyss']
      : [ENTRY, '--serve', '--only', String(init.only ?? '0'),
         '--seeds', String(init.seeds ?? '1018'), '--rounds', String(init.rounds ?? '5')];
    child = spawn(process.execPath, args, { cwd: CWD, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdout.on('data', (d) => sock.write(d));
    child.stderr.on('data', (d) => process.stderr.write(d));
    child.on('exit', () => { try { sock.end(); } catch { /* closed */ } });
  };
  sock.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    for (;;) {
      const at = buf.indexOf('\n');
      if (at < 0) break;
      const line = buf.slice(0, at).trim();
      buf = buf.slice(at + 1);
      if (!line) continue;
      try {
        if (!child) {
          const init = JSON.parse(line);
          if (init.op !== 'init') { sock.write(JSON.stringify({ error: 'expected init' }) + '\n'); continue; }
          spawnWorker(init);
        } else {
          child.stdin.write(line + '\n');
        }
      } catch (e) { sock.write(JSON.stringify({ error: String(e && e.message || e) }) + '\n'); }
    }
  });
  sock.on('close', () => { try { child?.kill(); } catch { /* ignore */ } });
  sock.on('error', () => { try { child?.kill(); } catch { /* ignore */ } });
});
server.listen(PORT, HOST, () => console.log(`stronghold-rl worker server on ${HOST}:${PORT}`));
