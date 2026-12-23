"""B-side reverse worker broker.

A daemon opens N outbound connections to this broker.  Existing MinPool trainers connect
to the broker's local port using the unchanged remote_tcp JSONL protocol.  Each local
trainer connection is paired FIFO with an already-connected reverse worker and then
piped raw (the A daemon forwards to its local serve_min/remote_pool_server).
"""
from __future__ import annotations
import argparse, asyncio, json, time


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


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--listen-host', default='0.0.0.0')
    ap.add_argument('--listen-port', type=int, default=47852)
    ap.add_argument('--local-host', default='127.0.0.1')
    ap.add_argument('--local-port', type=int, default=9322)
    ap.add_argument('--pair-timeout', type=float, default=15.0)
    args = ap.parse_args()
    queue: asyncio.Queue = asyncio.Queue()
    stats = {'paired': 0, 'reverse_connections': 0}

    async def handle_reverse(reader, writer):
        item = None
        try:
            line = await asyncio.wait_for(reader.readline(), timeout=5.0)
            msg = json.loads(line.decode())
            if msg.get('op') != 'reverse_worker':
                writer.close()
                return
            item = {'r': reader, 'w': writer, 'name': msg.get('name', 'A'), 'ready': asyncio.Event(), 'at': time.time()}
            stats['reverse_connections'] += 1
            await queue.put(item)
            print(f"[broker] reverse worker connected name={item['name']} waiting={queue.qsize()}", flush=True)
            await item['ready'].wait()
        except Exception as e:
            print(f"[broker] reverse error {e!r}", flush=True)
            if item is None:
                try:
                    writer.close()
                except Exception:
                    pass

    async def handle_local(reader, writer):
        try:
            item = await asyncio.wait_for(queue.get(), timeout=args.pair_timeout)
            item['ready'].set()
            stats['paired'] += 1
            print(f"[broker] paired trainer<->{item['name']} count={stats['paired']}", flush=True)
            await pipe(reader, writer, item['r'], item['w'])
        except Exception as e:
            print(f"[broker] local pairing failed: {e!r}", flush=True)
            try:
                writer.close()
            except Exception:
                pass

    ext = await asyncio.start_server(handle_reverse, args.listen_host, args.listen_port)
    loc = await asyncio.start_server(handle_local, args.local_host, args.local_port)
    print(f"[broker] external={args.listen_host}:{args.listen_port} trainer_local={args.local_host}:{args.local_port}", flush=True)
    async with ext, loc:
        await asyncio.gather(ext.serve_forever(), loc.serve_forever())


if __name__ == '__main__':
    asyncio.run(main())
