"""Async client for the local minimal snapshot/rollout worker (not tracked)."""
import asyncio
import json
import shlex
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[4]
ENV_SCRIPT = ROOT / 'tools' / 'ai' / 'rl' / 'layout_min' / 'serve_min.mjs'
CLEAR_SCRIPT = ROOT / 'tools' / 'ai' / 'rl' / 'layout_min' / 'serve_clear.mjs'


class Worker:
    def __init__(self, wid, state_idxs, node='node', remote_host='', remote_dir='/opt/stronghold-rl', remote_tcp='', dataset=''):
        self.wid = wid
        self.state_idxs = list(state_idxs)
        self.node = node
        self.remote_host = remote_host
        self.remote_dir = remote_dir
        self.remote_tcp = remote_tcp
        self.dataset = dataset
        self.proc = None
        self.writer = None
        self._stream_reader = None
        self.pending = {}
        self.next_id = 0
        self.ready = None
        self.reader = None
        self.stderr_tail = []

    async def start(self, seeds, rounds):
        if self.remote_tcp:
            host, port = self.remote_tcp.rsplit(':', 1)
            # state/rollout responses are single JSONL lines much larger than asyncio's
            # 64 KiB default StreamReader limit (a 6-8-state worker is already >64 KiB).
            self._stream_reader, self.writer = await asyncio.open_connection(
                host, int(port), limit=64 * 1024 * 1024)
            init = {'op': 'init', 'only': ','.join(str(i) for i in self.state_idxs), 'seeds': seeds, 'rounds': rounds}
            if self.dataset:
                init['dataset'] = self.dataset
                init['mode'] = 'clear'
            self.writer.write((json.dumps(init, separators=(',', ':')) + '\n').encode())
            await self.writer.drain()
            try:
                # A sleeping/disconnected laptop can accept a TCP connection without
                # ever answering init; do not hold a whole training start for a minute.
                # 117-state workers can take ~30s on a busy laptop to load; allow ample time
                # before declaring the remote dead.
                line = await asyncio.wait_for(self._stream_reader.readline(), timeout=90)
            except Exception:
                line = b''
            if not line:
                try:
                    self.writer.close()
                except Exception:
                    pass
                raise RuntimeError(f'worker {self.wid}: remote TCP worker died during startup')
            self.ready = json.loads(line.decode())
            self.reader = asyncio.create_task(self._read_loop())
            return
        only_arg = ','.join(str(i) for i in self.state_idxs)
        if self.remote_host:
            if self.dataset:
                remote_args = ['node', 'tools/ai/rl/layout_min/serve_clear.mjs', '--serve', '--only', only_arg, '--dataset', self.dataset]
            else:
                remote_args = ['node', 'tools/ai/rl/layout_min/serve_min.mjs', '--serve', '--only', only_arg,
                               '--seeds', seeds, '--rounds', rounds]
            remote_cmd = f"cd {shlex.quote(self.remote_dir)} && exec {shlex.join(remote_args)}"
            args = ['ssh', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=30', self.remote_host, remote_cmd]
        elif self.dataset:
            args = [self.node, str(CLEAR_SCRIPT), '--serve', '--only', only_arg, '--dataset', self.dataset]
        else:
            args = [self.node, str(ENV_SCRIPT), '--serve', '--only', only_arg,
                    '--seeds', seeds, '--rounds', rounds]
        self.proc = await asyncio.create_subprocess_exec(
            *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, cwd=str(ROOT), limit=64 * 1024 * 1024)
        self._err_task = asyncio.create_task(self._drain_stderr())
        self._stream_reader = self.proc.stdout
        line = await self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f'worker {self.wid} died: {b"".join(self.stderr_tail).decode(errors="replace")[-2000:]}')
        self.ready = json.loads(line.decode())
        self.reader = asyncio.create_task(self._read_loop())

    async def _drain_stderr(self):
        while True:
            line = await self.proc.stderr.readline()
            if not line:
                break
            self.stderr_tail.append(line)
            if len(self.stderr_tail) > 40:
                self.stderr_tail = self.stderr_tail[-20:]

    async def _read_loop(self):
        try:
            while True:
                line = await self._stream_reader.readline()
                if not line:
                    rc = None
                    if self.proc is not None:
                        try:
                            rc = await asyncio.wait_for(self.proc.wait(), timeout=1.0)
                        except Exception:
                            rc = self.proc.returncode
                    tail = b''.join(self.stderr_tail).decode(errors='replace')
                    message = f'worker {self.wid} exited (rc={rc})' + (f': {tail[-2000:]}' if tail else '')
                    for fut in self.pending.values():
                        if not fut.done():
                            fut.set_exception(RuntimeError(message))
                    self.pending.clear()
                    return
                msg = json.loads(line.decode())
                fut = self.pending.pop(msg.get('id'), None)
                if fut is not None and not fut.done():
                    fut.set_result(msg)
        except BaseException as e:
            message = f'worker {self.wid} read loop failed: {type(e).__name__}: {e}'
            for fut in self.pending.values():
                if not fut.done():
                    fut.set_exception(RuntimeError(message))
            self.pending.clear()

    async def request(self, payload):
        rid = self.next_id
        self.next_id += 1
        payload['id'] = rid
        fut = asyncio.get_running_loop().create_future()
        self.pending[rid] = fut
        w = self.writer if self.writer is not None else self.proc.stdin
        w.write((json.dumps(payload, separators=(',', ':')) + '\n').encode())
        await w.drain()
        msg = await fut
        if 'error' in msg:
            raise RuntimeError(f'worker {self.wid}: {msg["error"]}')
        return msg

    async def close(self):
        if self.writer is not None:
            try:
                self.writer.close()
                await asyncio.wait_for(self.writer.wait_closed(), timeout=1.0)
            except Exception:
                pass
            self.writer = None
            return
        try:
            if self.proc and self.proc.returncode is None:
                self.proc.stdin.write(b'{"op":"quit"}\n')
                await self.proc.stdin.drain()
                await asyncio.wait_for(self.proc.wait(), timeout=5)
        except Exception:
            pass
        try:
            if self.proc and self.proc.returncode is None:
                self.proc.kill()
        except Exception:
            pass


class MinPool:
    def __init__(self, workers=1, node='node', remote_host='', remote_workers=0,
                 remote_dir='/opt/stronghold-rl', remote_tcp='', chunk_size=0, dataset=''):
        self.n_workers = workers
        self.node = node
        self.remote_host = remote_host
        self.remote_workers = remote_workers
        self.remote_dir = remote_dir
        self.remote_tcp = remote_tcp
        self.chunk_size = chunk_size
        self.dataset = dataset
        self.workers = []
        self.owners = {}
        self.ready = None

    async def start(self, state_idxs, seeds, rounds):
        state_idxs = list(state_idxs)
        n = max(0, min(self.n_workers, len(state_idxs)))
        shards = [state_idxs[i::n] for i in range(n)]
        self.workers = [Worker(i, shard, self.node, dataset=self.dataset) for i, shard in enumerate(shards) if shard]
        if (self.remote_tcp or self.remote_host) and self.remote_workers > 0:
            rn = min(self.remote_workers, len(state_idxs))
            rshards = [state_idxs[i::rn] for i in range(rn)]
            for j, shard in enumerate(rshards):
                if self.remote_tcp:
                    self.workers.append(Worker(n + j, shard, remote_tcp=self.remote_tcp, dataset=self.dataset))
                else:
                    self.workers.append(Worker(n + j, shard, remote_host=self.remote_host, remote_dir=self.remote_dir, dataset=self.dataset))
        for w in self.workers:
            for si in w.state_idxs:
                self.owners.setdefault(si, []).append(w)
        local_ws = [w for w in self.workers if not w.remote_host and not w.remote_tcp]
        remote_ws = [w for w in self.workers if w.remote_host or w.remote_tcp]
        try:
            await asyncio.gather(*(w.start(seeds, rounds) for w in local_ws))
            # SSH needs small batches (sshd MaxStartups); plain LAN TCP can start concurrently.
            batch_size = 4 if any(w.remote_host for w in remote_ws) else max(1, len(remote_ws))
            failed = []
            for i in range(0, len(remote_ws), batch_size):
                batch = remote_ws[i:i + batch_size]
                async def start_retry(w):
                    for attempt in range(2):
                        try:
                            await w.start(seeds, rounds)
                            return
                        except Exception:
                            try:
                                if w.proc and w.proc.returncode is None:
                                    w.proc.kill()
                            except Exception:
                                pass
                            if attempt == 1:
                                raise
                            await asyncio.sleep(0.75 * (attempt + 1))
                results = await asyncio.gather(*(start_retry(w) for w in batch), return_exceptions=True)
                for w, result in zip(batch, results):
                    if isinstance(result, Exception):
                        failed.append(w)
                        try:
                            await w.close()
                        except Exception:
                            pass
                if i + batch_size < len(remote_ws):
                    await asyncio.sleep(0.25)
            if failed:
                self.workers = [w for w in self.workers if w not in failed]
                self.owners = {}
                for w in self.workers:
                    for si in w.state_idxs:
                        self.owners.setdefault(si, []).append(w)
                if not local_ws:
                    raise RuntimeError(f'all remote workers failed to start ({len(failed)})')
        except Exception:
            await self.close()
            raise
        if not self.workers:
            raise RuntimeError('no workers available')
        self.ready = self.workers[0].ready
        return self.ready

    async def states(self):
        msgs = await asyncio.gather(*(w.request({'op': 'states'}) for w in self.workers))
        out = {}
        for msg in msgs:
            for s in msg['states']:
                out[s['idx']] = s
        return sorted(out.values(), key=lambda s: s['idx'])

    async def rollout_groups(self, groups):
        async def run_one(si, layouts):
            ws = self.owners.get(si)
            if not ws:
                raise KeyError(f'state {si} not owned')
            if self.chunk_size <= 0 or len(ws) == 1 or len(layouts) <= 1:
                msg = await ws[0].request({'state': si, 'layouts': layouts})
                return si, msg['results']
            # Small-chunk dynamic pull: local fast workers and remote slower workers both contribute;
            # whichever replica finishes next takes the next chunk. No static half-split straggler.
            results = [None] * len(layouts)
            next_start = 0
            async def pull(w):
                nonlocal next_start
                while next_start < len(layouts):
                    start = next_start
                    next_start = min(len(layouts), start + self.chunk_size)
                    msg = await w.request({'state': si, 'layouts': layouts[start:next_start]})
                    for j, r in enumerate(msg['results']):
                        results[start + j] = r
            await asyncio.gather(*(pull(w) for w in ws))
            return si, results
        pairs = await asyncio.gather(*(run_one(si, layouts) for si, layouts in groups.items()))
        return {si: results for si, results in pairs}

    async def close(self):
        await asyncio.gather(*(w.close() for w in self.workers), return_exceptions=True)
