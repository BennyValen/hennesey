/**
 * The sandbox stand-in for the baseline comparison: every implementation writes its step files here,
 * so writes are observed the same way for all of them.
 *
 *   POST /write  {job, path, worker, token?}   -> 200 accepted | 409 refused (fenced mode, stale token)
 *
 * Unfenced (default): every write is accepted, like a filesystem or a provider's file API.
 * Fenced: the sink keeps the highest token it has seen per job and refuses lower ones. This is the
 * textbook fencing-token setup (the resource itself checks the token); it is what the "Redis with
 * fencing tokens" baseline needs to be safe, and it is code a team would have to write and run.
 *
 * Every request is recorded with a timestamp on the shared monotonic clock (performance.timeOrigin +
 * performance.now()), the same clock the card terminal and the workers use.
 */
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SinkWrite {
  job: string;
  path: string;
  worker: string;
  token: number | null;
  accepted: boolean;
  at: number;
}

export interface Sink {
  url: string;
  writes: SinkWrite[];
  close(): Promise<void>;
}

const now = () => performance.timeOrigin + performance.now();

export async function startSink(o: { fenced: boolean }): Promise<Sink> {
  const writes: SinkWrite[] = [];
  const highest = new Map<string, number>();
  const server: Server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/write') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      const p = JSON.parse(body || '{}') as { job: string; path: string; worker: string; token?: number | null };
      const token = typeof p.token === 'number' ? p.token : null;
      let accepted = true;
      if (o.fenced) {
        const top = highest.get(p.job) ?? -Infinity;
        if (token === null || token < top) accepted = false;
        else highest.set(p.job, token);
      }
      writes.push({ job: p.job, path: p.path, worker: p.worker, token, accepted, at: now() });
      res.writeHead(accepted ? 200 : 409, { 'content-type': 'application/json' });
      res.end(JSON.stringify(accepted ? { ok: true } : { error: 'stale token' }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    writes,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
