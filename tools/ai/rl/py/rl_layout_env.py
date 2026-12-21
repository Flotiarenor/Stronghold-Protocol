"""Async client for the Node single-round layout env workers (`tools/ai/rl/rl-layout-env.mjs --serve`).

One worker process replays a shard of (seed, round) states once and then answers rollout requests on stdin/stdout:
    request  {"id": n, "state": <global idx>, "layouts": [[{uid,row,col,dir}, ...], ...]}
    response {"id": n, "results": [{leaks, killed, total, layerGainSum, layerGains, damageDealt, ...}, ...]}

Only the Python standard library is used here; the training code adds torch.
"""
import asyncio
import json
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
RL_DIR = HERE.parent
REPO = RL_DIR.parents[2]
ENV_SCRIPT = RL_DIR / 'rl-layout-env.mjs'


class Worker:
    def __init__(self, wid, state_idxs, node='node'):
        self.wid = wid
        self.state_idxs = list(state_idxs)
        self.node = node
        self.proc = None
        self.pending = {}
        self.next_id = 0
        self.ready = None
        self.reader = None
        self.stderr_tail = []

    async def start(self):
        args = [self.node, str(ENV_SCRIPT), '--serve', '--only', ','.join(str(i) for i in self.state_idxs)]
        self.proc = await asyncio.create_subprocess_exec(
            *args, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, cwd=str(REPO), limit=64 * 1024 * 1024)
        # drain stderr in the background so the pipe never blocks
        self._err_task = asyncio.create_task(self._drain_stderr())
        line = await self.proc.stdout.readline()
        if not line:
            raise RuntimeError(f'worker {self.wid} died during startup: {b"".join(self.stderr_tail).decode(errors="replace")[-2000:]}')
        self.ready = json.loads(line.decode())
        self.reader = asyncio.create_task(self._read_loop())

    async def _drain_stderr(self):
        while True:
            line = await self.proc.stderr.readline()
            if not line:
                break
            self.stderr_tail.append(line)
            if len(self.stderr_tail) > 50:
                self.stderr_tail = self.stderr_tail[-25:]

    async def _read_loop(self):
        while True:
            line = await self.proc.stdout.readline()
            if not line:
                for fut in self.pending.values():
                    if not fut.done():
                        fut.set_exception(RuntimeError(f'worker {self.wid} exited'))
                self.pending.clear()
                return
            try:
                msg = json.loads(line.decode())
            except Exception as e:  # pragma: no cover - protocol corruption
                for fut in self.pending.values():
                    if not fut.done():
                        fut.set_exception(RuntimeError(f'worker {self.wid} bad line: {e}'))
                self.pending.clear()
                return
            fut = self.pending.pop(msg.get('id'), None)
            if fut is not None and not fut.done():
                fut.set_result(msg)

    async def request(self, payload):
        rid = self.next_id
        self.next_id += 1
        payload['id'] = rid
        fut = asyncio.get_running_loop().create_future()
        self.pending[rid] = fut
        self.proc.stdin.write((json.dumps(payload, separators=(',', ':')) + '\n').encode())
        await self.proc.stdin.drain()
        msg = await fut
        if 'error' in msg:
            raise RuntimeError(f'worker {self.wid} error: {msg["error"]}')
        return msg

    async def close(self):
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


class NodePool:
    """N persistent Node workers; each owns a round-robin shard of the state indices."""

    def __init__(self, workers=16, node='node'):
        self.n_workers = workers
        self.node = node
        self.workers = []
        self.owner = {}      # state idx -> Worker
        self.start_ms = {}

    async def start(self, state_idxs):
        state_idxs = list(state_idxs)
        n = max(1, min(self.n_workers, len(state_idxs)))
        shards = [state_idxs[i::n] for i in range(n)]
        self.workers = [Worker(i, shard, self.node) for i, shard in enumerate(shards) if shard]
        for w in self.workers:
            for si in w.state_idxs:
                self.owner[si] = w
        loop = asyncio.get_running_loop()
        t0 = loop.time()
        await asyncio.gather(*(w.start() for w in self.workers))
        self.start_ms = (loop.time() - t0) * 1000

    async def rollout_groups(self, groups):
        """groups: {state_idx: [placements, ...]} -> {state_idx: [metrics, ...]} (same order)."""
        tasks = {}
        for si, layouts in groups.items():
            w = self.owner.get(si)
            if w is None:
                raise KeyError(f'state {si} is not owned by any worker')
            tasks[si] = asyncio.create_task(w.request({'state': si, 'layouts': layouts}))
        out = {}
        for si, task in tasks.items():
            msg = await task
            out[si] = msg['results']
        return out

    async def close(self):
        await asyncio.gather(*(w.close() for w in self.workers), return_exceptions=True)


async def _bench():
    import time
    states_file = RL_DIR / 'out' / 'rl-layout' / 'states.json'
    states = json.loads(states_file.read_text(encoding='utf8'))['states']
    n_workers = int(sys.argv[1]) if len(sys.argv) > 1 else 16
    idxs = [s['idx'] for s in states]
    pool = NodePool(workers=n_workers)
    t0 = time.time()
    await pool.start(idxs)
    print(f'workers={len(pool.workers)} start={pool.start_ms:.0f}ms wall={time.time()-t0:.1f}s')
    # one human-layout rollout per state per round for 3 rounds
    groups = {s['idx']: [s['human']] for s in states}
    for rnd in range(3):
        t1 = time.time()
        res = await pool.rollout_groups(groups)
        dt = time.time() - t1
        n = sum(len(v) for v in res.values())
        print(f'round {rnd}: {n} rollouts in {dt:.2f}s -> {n/dt:.1f}/s, wall included start {time.time()-t0:.1f}s')
    await pool.close()


if __name__ == '__main__':
    asyncio.run(_bench())
