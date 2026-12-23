"""A-side outbound worker daemon for the reverse broker.

For each slot: connect outbound to B broker, send the reverse_worker handshake, then
connect to the local remote_pool_server and pipe both streams.  Reconnects with backoff.
No inbound firewall rule is required on A.
"""
from __future__ import annotations
import argparse, asyncio, json, sys, time
from pathlib import Path

try:
    import ctypes
    _WIN = sys.platform.startswith('win')
except Exception:
    _WIN = False


def keep_awake(enable=True):
    if not _WIN:
        return
    try:
        ctypes.windll.kernel32.SetThreadExecutionState(0x80000000 | 0x00000001 if enable else 0x80000000)
    except Exception:
        pass


async def pipe(a_r, a_w, b_r, b_w):
    async def one(src, dst):
        try:
            while True:
                data = await src.read(65536)
                if not data:
                    break
                dst.write(data)
                await dst.drain()
        except Exception:
            pass
        finally:
            try:
                dst.write_eof()
            except Exception:
                pass
    tasks = [asyncio.create_task(one(a_r, b_w)), asyncio.create_task(one(b_r, a_w))]
    done, pend = await asyncio.wait(tasks, return_when=asyncio.FIRST_COMPLETED)
    for t in pend:
        t.cancel()
    for t in tasks:
        try:
            await t
        except BaseException:
            pass
    for w in (a_w, b_w):
        try:
            w.close()
        except Exception:
            pass


async def slot(i, args):
    while True:
        rw = rr = None
        try:
            rr, rw = await asyncio.open_connection(args.broker_host, args.broker_port)
            rw.write((json.dumps({'op': 'reverse_worker', 'name': args.name}) + '\n').encode())
            await rw.drain()
            lr, lw = await asyncio.open_connection(args.local_host, args.local_port)
            await pipe(rr, rw, lr, lw)
        except Exception as e:
            print(f"[daemon {args.name}#{i}] {time.strftime('%H:%M:%S')} {type(e).__name__}: {e}", flush=True)
            if rw is not None and not rw.is_closing():
                rw.close()
        await asyncio.sleep(args.retry_sec)


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--broker-host', default='192.168.31.4')
    ap.add_argument('--broker-port', type=int, default=47852)
    ap.add_argument('--local-host', default='127.0.0.1')
    ap.add_argument('--local-port', type=int, default=9321)
    ap.add_argument('--workers', type=int, default=16)
    ap.add_argument('--name', default='laptopA')
    ap.add_argument('--retry-sec', type=float, default=2.0)
    ap.add_argument('--log', default='')
    args = ap.parse_args()
    keep_awake(True)
    if args.log:
        Path(args.log).parent.mkdir(parents=True, exist_ok=True)
        sys.stdout = open(args.log, 'a', encoding='utf8', buffering=1)
        sys.stderr = sys.stdout
    print(f"[daemon {args.name}] start workers={args.workers} broker={args.broker_host}:{args.broker_port} local={args.local_host}:{args.local_port}", flush=True)
    try:
        await asyncio.gather(*(slot(i, args) for i in range(args.workers)))
    finally:
        keep_awake(False)


if __name__ == '__main__':
    asyncio.run(main())
