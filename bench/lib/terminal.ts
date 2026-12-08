/**
 * A simulated card terminal: the external system whose side effects must not happen twice.
 * Every charge is appended to its own log file and fsynced before it answers, so the log is the
 * ground truth of what happened, whatever the workers believe.
 *
 *   POST /charges  {ref, amount, worker, fence}   charge (header Idempotency-Key)
 *   GET  /charges?ref=R[&fence=F]                 look up charges for a reference (for reconcilers); in fenced
 *                                                 mode a fence first raises the run's highest fence, so a
 *                                                 request from an older owner that arrives later is refused
 *
 * Modes:
 *   idempotent      a repeated Idempotency-Key returns the first charge and charges nothing (like Stripe)
 *   non-idempotent  every POST charges (many real APIs: email, SMS, most internal services)
 *   fenced          (with either) refuses a fence number lower than the highest it has seen for the run
 *
 * `responseLoss` is the chance that a charge is made and logged but the connection is closed before
 * the answer is sent: the caller cannot tell whether it happened (the "unknown outcome" case).
 */
import { appendFileSync, closeSync, fsyncSync, openSync, readFileSync, existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Rng } from './prng.js';

export interface Charge {
  id: string;
  ref: string;
  key: string | null;
  amount: number;
  worker: string | null;
  fence: number | null;
  at: number;
}

export interface Terminal {
  url: string;
  logFile: string;
  /** How many answers were deliberately lost after the charge was made. */
  lost(): number;
  /** How many charges a fence-checking terminal refused (stale fence). */
  refused(): number;
  charges(): Charge[];
  close(): Promise<void>;
}

const now = () => performance.timeOrigin + performance.now();

export function readCharges(logFile: string): Charge[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Charge);
}

export async function startTerminal(o: { logFile: string; idempotent: boolean; fenced?: boolean; responseLoss?: number; rand?: Rng }): Promise<Terminal> {
  const byKey = new Map<string, Charge>();
  const highest = new Map<string, number>();
  let n = 0;
  let lostCount = 0;
  let refusedCount = 0;
  const fd = openSync(o.logFile, 'a');
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://terminal');
    if (req.method === 'GET' && url.pathname === '/charges') {
      const ref = url.searchParams.get('ref');
      const f = Number(url.searchParams.get('fence'));
      if (o.fenced && ref && Number.isFinite(f) && url.searchParams.has('fence')) {
        // A fenced read: the new owner presents its fence before it decides "not happened".
        const scope = ref.split(':charge:')[0];
        highest.set(scope, Math.max(highest.get(scope) ?? -Infinity, f));
      }
      const list = readCharges(o.logFile).filter((c) => c.ref === ref);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ charges: list }));
      return;
    }
    if (req.method !== 'POST' || url.pathname !== '/charges') {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      let p: { ref?: string; amount?: number; worker?: string; fence?: number };
      try {
        p = JSON.parse(body);
      } catch {
        res.writeHead(400).end('{"error":"bad json"}');
        return;
      }
      const key = (req.headers['idempotency-key'] as string | undefined) ?? null;
      if (o.idempotent && key && byKey.has(key)) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ...byKey.get(key), replayed: true }));
        return;
      }
      if (o.fenced) {
        // A fence-checking API: refuse a fence lower than the highest seen for this run.
        const scope = String(p.ref ?? '').split(':charge:')[0];
        const top = highest.get(scope) ?? -Infinity;
        if (typeof p.fence !== 'number' || p.fence < top) {
          refusedCount++;
          res.writeHead(409, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: 'stale fence' }));
          return;
        }
        highest.set(scope, p.fence);
      }
      const charge: Charge = { id: `ch_${++n}`, ref: String(p.ref ?? ''), key, amount: Number(p.amount ?? 0), worker: p.worker ?? null, fence: p.fence ?? null, at: now() };
      appendFileSync(fd, JSON.stringify(charge) + '\n');
      fsyncSync(fd);
      if (key) byKey.set(key, charge);
      if (o.responseLoss && o.rand?.chance(o.responseLoss)) {
        lostCount++;
        req.socket.destroy(); // charged and logged, but the caller never hears back
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(charge));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    logFile: o.logFile,
    lost: () => lostCount,
    refused: () => refusedCount,
    charges: () => readCharges(o.logFile),
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => {
          closeSync(fd);
          r();
        });
      }),
  };
}
