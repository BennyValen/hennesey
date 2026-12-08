/**
 * A seeded TCP fault proxy for links that are not HTTP: control plane <-> Postgres, and the baselines'
 * links to Postgres, Redis and the Temporal server. Faults are per connection and per chunk:
 *
 *   reset      close a connection at a random moment (the peer sees a reset mid-conversation)
 *   delay      hold each chunk for up to maxDelayMs (order within a connection is kept)
 *   blackhole  while a window is open, new connections hang and existing ones stop passing data
 *
 * Every applied fault is logged with a timestamp.
 */
import { createServer, connect, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';
import type { Rng } from './prng.js';

export interface TcpFaults {
  /** Chance per chunk that the connection is reset after passing it. */
  reset: number;
  /** Chance per chunk of a delay. */
  delay: number;
  maxDelayMs: number;
}

export interface TcpProxy {
  host: string;
  port: number;
  events: Array<{ at: number; kind: 'reset' | 'delay' | 'blackhole' | 'kill-all'; ms?: number }>;
  setFaults(f: Partial<TcpFaults>): void;
  /** Stop passing data for `ms` (a network partition). */
  blackhole(ms: number): void;
  /** Reset every open connection now. */
  killAll(): void;
  close(): Promise<void>;
}

const now = () => performance.timeOrigin + performance.now();

export async function startTcpProxy(targetHost: string, targetPort: number, rand: Rng, faults: TcpFaults = { reset: 0, delay: 0, maxDelayMs: 0 }): Promise<TcpProxy> {
  let f = { ...faults };
  let holeUntil = 0;
  const events: TcpProxy['events'] = [];
  const open = new Set<Socket>();

  const pipe = (from: Socket, to: Socket) => {
    let chain = Promise.resolve();
    from.on('data', (chunk) => {
      chain = chain.then(async () => {
        while (now() < holeUntil) await new Promise((r) => setTimeout(r, 20));
        if (rand.chance(f.delay)) {
          const ms = rand.int(1, Math.max(1, f.maxDelayMs));
          events.push({ at: now(), kind: 'delay', ms });
          await new Promise((r) => setTimeout(r, ms));
        }
        if (!to.destroyed) to.write(chunk);
        if (rand.chance(f.reset)) {
          events.push({ at: now(), kind: 'reset' });
          from.destroy();
          to.destroy();
        }
      });
    });
    from.on('error', () => to.destroy());
    from.on('close', () => to.destroy());
  };

  const server: Server = createServer((client) => {
    const upstream = connect(targetPort, targetHost);
    open.add(client);
    open.add(upstream);
    client.on('close', () => open.delete(client));
    upstream.on('close', () => open.delete(upstream));
    pipe(client, upstream);
    pipe(upstream, client);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address() as AddressInfo;
  return {
    host: '127.0.0.1',
    port: addr.port,
    events,
    setFaults: (p) => {
      f = { ...f, ...p };
    },
    blackhole: (ms) => {
      holeUntil = Math.max(holeUntil, now() + ms);
      events.push({ at: now(), kind: 'blackhole', ms });
    },
    killAll: () => {
      events.push({ at: now(), kind: 'kill-all' });
      for (const s of open) s.destroy();
    },
    close: () =>
      new Promise<void>((r) => {
        for (const s of open) s.destroy();
        server.close(() => r());
      }),
  };
}
