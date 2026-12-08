/**
 * A seeded HTTP fault proxy that sits between workers and the control plane. For each request it may:
 *
 *   drop      close the connection before forwarding (the server never sees the request)
 *   delay     forward after a pause
 *   cut       forward, let the server finish, then close the connection before the answer reaches
 *             the worker (the worker cannot tell whether the call happened)
 *   duplicate forward the same request twice (a retrying load balancer, a replayed packet)
 *   reorder   hold the request long enough that requests sent after it overtake it
 *   partition while a partition window is open, every request is dropped
 *
 * Every decision comes from the seeded generator, and every applied fault is logged, so a trial's fault
 * plan is reproducible. Thread interleavings are not: two runs of one seed can order concurrent
 * requests differently, which is why the invariants are checked on the recorded history.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Rng } from './prng.js';
import { summarize } from './summarize.js';

/** One request the proxy forwarded to the server, with the server's real answer (or none). */
export interface ForwardRecord {
  /** The worker's operation id (x-chaos-op), so client and server views can be joined. */
  op: string | null;
  /** 1 for the forward the worker asked for, 2 for a duplicate the proxy injected. */
  n: number;
  method: string;
  path: string;
  body: Record<string, unknown> | null;
  fence: { lease_id: string; worker: string; version: number } | null;
  inv: number;
  ret: number | null;
  status: number | null;
  out: unknown;
  /** True when the answer never reached the worker (cut) or the worker never asked for it (duplicate). */
  hidden: boolean;
}

export interface ProxyFaults {
  drop: number;
  delay: number;
  maxDelayMs: number;
  cut: number;
  duplicate: number;
  reorder: number;
}

export const NO_FAULTS: ProxyFaults = { drop: 0, delay: 0, maxDelayMs: 0, cut: 0, duplicate: 0, reorder: 0 };

export interface ProxyEvent {
  at: number;
  kind: 'drop' | 'delay' | 'cut' | 'duplicate' | 'reorder' | 'partition';
  method: string;
  path: string;
  ms?: number;
}

export interface FaultProxy {
  url: string;
  events: ProxyEvent[];
  forwards: ForwardRecord[];
  setFaults(f: Partial<ProxyFaults>): void;
  /** Drop every request for `ms`. */
  partition(ms: number): void;
  close(): Promise<void>;
}

const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/**
 * Sabotage, for testing the checkers themselves: 'fence-bypass' rewrites every stale fence (headers and
 * heartbeat/release bodies) to the current holder's, so the server accepts what it should refuse. A
 * suite that reports no violations under sabotage is not looking.
 */
export type Sabotage = 'none' | 'fence-bypass';

export async function startFaultProxy(target: string, rand: Rng, faults: ProxyFaults = NO_FAULTS, sabotage: Sabotage = 'none'): Promise<FaultProxy> {
  let f = { ...faults };
  let partitionUntil = 0;
  const events: ProxyEvent[] = [];
  const forwards: ForwardRecord[] = [];
  const upstream = new URL(target);
  const latest = new Map<string, { worker: string; version: number }>();

  const forward = async (method: string, path: string, headers: Record<string, string>, body: Buffer | null, n: number) => {
    let parsed: Record<string, unknown> | null;
    try {
      parsed = body && body.length ? JSON.parse(body.toString('utf8')) : null;
    } catch {
      parsed = null;
    }
    let sendHeaders = headers;
    let sendBody = body;
    if (sabotage === 'fence-bypass') {
      const fenceLease = headers['x-hennesey-lease-id'];
      const pathLease = /^\/v1\/leases\/([^/]+)\/(heartbeat|release)$/.exec(path)?.[1];
      const cur = latest.get(fenceLease ?? pathLease ?? '');
      if (cur && fenceLease) sendHeaders = { ...headers, 'x-hennesey-worker-id': cur.worker, 'x-hennesey-lease-version': String(cur.version) };
      if (cur && pathLease && parsed) sendBody = Buffer.from(JSON.stringify({ ...parsed, worker_id: cur.worker, version: cur.version }));
    }
    const rec: ForwardRecord = {
      op: headers['x-chaos-op'] ?? null,
      n,
      method,
      path,
      body: parsed,
      fence: headers['x-hennesey-lease-id']
        ? { lease_id: headers['x-hennesey-lease-id'], worker: headers['x-hennesey-worker-id'] ?? '', version: Number(headers['x-hennesey-lease-version']) }
        : null,
      inv: now(),
      ret: null,
      status: null,
      out: null,
      hidden: n > 1,
    };
    forwards.push(rec);
    const res = await fetch(new URL(path, upstream), { method, headers: sendHeaders, body: sendBody && sendBody.length ? new Uint8Array(sendBody) : undefined });
    const buf = Buffer.from(await res.arrayBuffer());
    rec.ret = now();
    rec.status = res.status;
    rec.out = summarize(res.status, buf.toString('utf8'));
    const o = rec.out as { lease_id?: string; worker?: string; version?: number } | null;
    if (res.status < 300 && o?.lease_id && o.worker && typeof o.version === 'number') {
      const prev = latest.get(o.lease_id);
      if (!prev || o.version >= prev.version) latest.set(o.lease_id, { worker: o.worker, version: o.version });
    }
    return { status: res.status, headers: res.headers, body: buf, rec };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const method = req.method ?? 'GET';
    const path = req.url ?? '/';
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined || k === 'host' || k === 'content-length' || k === 'connection') continue;
      headers[k] = Array.isArray(v) ? v.join(', ') : v;
    }
    const log = (kind: ProxyEvent['kind'], ms?: number) => events.push({ at: now(), kind, method, path, ...(ms !== undefined ? { ms } : {}) });

    if (now() < partitionUntil) {
      log('partition');
      req.socket.destroy();
      return;
    }
    if (rand.chance(f.drop)) {
      log('drop');
      req.socket.destroy();
      return;
    }
    if (rand.chance(f.reorder)) {
      const ms = rand.int(20, Math.max(40, f.maxDelayMs));
      log('reorder', ms);
      await sleep(ms);
    } else if (rand.chance(f.delay)) {
      const ms = rand.int(1, Math.max(1, f.maxDelayMs));
      log('delay', ms);
      await sleep(ms);
    }
    const dup = rand.chance(f.duplicate);
    const cut = rand.chance(f.cut);
    let out;
    try {
      out = await forward(method, path, headers, body, 1);
      if (dup) {
        log('duplicate');
        await sleep(rand.int(0, 30));
        await forward(method, path, headers, body, 2).catch(() => undefined);
      }
    } catch {
      res.writeHead(502, { 'content-type': 'application/json' });
      res.end('{"error":{"code":"BadGateway","message":"fault proxy could not reach the control plane"}}');
      return;
    }
    if (cut) {
      log('cut');
      out.rec.hidden = true;
      req.socket.destroy();
      return;
    }
    const h: Record<string, string> = {};
    out.headers.forEach((v, k) => {
      if (k !== 'content-length' && k !== 'transfer-encoding' && k !== 'connection' && k !== 'content-encoding') h[k] = v;
    });
    res.writeHead(out.status, h);
    res.end(out.body);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => req.socket.destroy());
  });
  server.keepAliveTimeout = 1000;
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    events,
    forwards,
    setFaults: (p) => {
      f = { ...f, ...p };
    },
    partition: (ms) => {
      partitionUntil = Math.max(partitionUntil, now() + ms);
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}
