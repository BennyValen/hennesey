/**
 * pnpm bench:hosted: latency of a deployed control plane, as seen from where this runs.
 *
 *   HENNESEY_API_KEY=hk_... pnpm bench:hosted --url https://example.com --label "github us-east" --out DIR
 *
 * The key is read from the environment and never printed or written. What it measures, in order:
 *
 *   first      the very first request of this process (new connection; may hit a cold function,
 *              which is not guaranteed: say "first request", not "cold start", unless idle time is known)
 *   fresh      each request on a new TCP + TLS connection (what a short-lived worker pays)
 *   warm       requests on one kept-alive connection (what a long-running SDK client pays)
 *   journal    what run.effect() adds to a 500 ms tool call (through the SDK, kept-alive)
 *   capacity   (--capacity) open-loop heartbeats at increasing rates, bounded (stops at the first
 *              step with > 1 % errors or p99 > 1 s, and never above --max-rps, default 40)
 *
 * For each request it also records the server's own time from the Server-Timing header
 * (app;dur=…), so client latency splits into network and server time. Writes hosted.json.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { request, Agent } from 'node:https';
import { request as requestHttp, Agent as AgentHttp } from 'node:http';
import { join } from 'node:path';
import { benchEnv } from '../lib/env.js';
import { dist, journalOverhead } from './sdk.js';

function arg(name: string, d?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
}

let url = (arg('url') ?? process.env.HENNESEY_URL ?? '').replace(/\/$/, '');
let key = process.env.HENNESEY_API_KEY ?? '';
// --local: an in-process local control plane (PGlite), to check the probe itself.
if (process.argv.includes('--local')) {
  const { startLocalControlPlane } = await import('@hennesey/local-server/node');
  const cp = await startLocalControlPlane({ dataDir: null });
  url = cp.url.replace(/\/$/, '');
  key = cp.apiKey;
}
const label = arg('label', 'unlabelled')!;
const out = arg('out', join('bench', 'results', 'hosted', `local-${Date.now()}`))!;
const n = Number(arg('n', '100'));
const capacity = process.argv.includes('--capacity');
const maxRps = Number(arg('max-rps', '40'));
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

interface Sample {
  ms: number;
  server: number | null;
  status: number;
}

const isHttps = url.startsWith('https:');
const keepAlive = isHttps ? new Agent({ keepAlive: true, maxSockets: 64 }) : new AgentHttp({ keepAlive: true, maxSockets: 64 });

function call(method: string, path: string, body: unknown, fresh: boolean): Promise<Sample & { json: unknown }> {
  return new Promise((resolve) => {
    const t0 = now();
    const u = new URL(url + path);
    const data = body === undefined ? undefined : JSON.stringify(body);
    const req = (isHttps ? request : requestHttp)(
      u,
      {
        method,
        agent: fresh ? false : keepAlive,
        headers: { authorization: `Bearer ${key}`, ...(data ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) } : {}) },
        timeout: 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          const st = String(res.headers['server-timing'] ?? '');
          const m = /app;dur=([\d.]+)/.exec(st);
          let json: unknown = null;
          try {
            json = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            /* not JSON */
          }
          resolve({ ms: now() - t0, server: m ? Number(m[1]) : null, status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve({ ms: now() - t0, server: null, status: 0, json: null }));
    if (data) req.write(data);
    req.end();
  });
}

const summarize = (xs: Sample[]) => {
  const ok = xs.filter((x) => x.status >= 200 && x.status < 300);
  const servers = ok.map((x) => x.server).filter((x): x is number => x !== null);
  return {
    client_ms: dist(ok.map((x) => x.ms)),
    server_ms: servers.length ? dist(servers) : null,
    network_ms: servers.length === ok.length && ok.length ? dist(ok.map((x) => x.ms - (x.server as number))) : null,
    requests: xs.length,
    errors: xs.length - ok.length,
    statuses: Object.fromEntries([...new Set(xs.map((x) => x.status))].map((s) => [s, xs.filter((x) => x.status === s).length])),
  };
};

type LeaseJson = { lease?: { lease_id: string; owner: { worker_id: string }; version: number; owner_since_version: number } };

/** acquire, heartbeat, release on one connection mode; returns per-op samples. */
async function leaseOps(fresh: boolean, reps: number, tag: string) {
  const ops: Record<'health' | 'acquire' | 'heartbeat' | 'release', Sample[]> = { health: [], acquire: [], heartbeat: [], release: [] };
  for (let i = 0; i < reps; i++) {
    ops.health.push(await call('GET', '/v1/health', undefined, fresh));
    const sandbox = `bench-hosted-${tag}-${process.pid}-${i}`;
    const a = await call('POST', '/v1/leases', { sandbox_id: sandbox, provider: 'mock', worker_id: `hb-${i}`, agent_run_id: `${sandbox}-run`, ttl_ms: 20_000, heartbeat_interval_ms: 10_000 }, fresh);
    ops.acquire.push(a);
    const l = (a.json as LeaseJson)?.lease;
    if (!l) continue;
    const h = await call('POST', `/v1/leases/${l.lease_id}/heartbeat`, { worker_id: l.owner.worker_id, version: l.owner_since_version }, fresh);
    ops.heartbeat.push(h);
    const v = ((h.json as LeaseJson)?.lease?.version ?? l.version) as number;
    ops.release.push(await call('POST', `/v1/leases/${l.lease_id}/release`, { worker_id: l.owner.worker_id, version: v }, fresh));
  }
  return Object.fromEntries(Object.entries(ops).map(([k, v]) => [k, summarize(v)]));
}

/** Open-loop heartbeats on a handful of leases, stepping the rate up until it degrades. */
async function capacityTest() {
  const leases: Array<{ id: string; worker: string; version: number }> = [];
  for (let i = 0; i < 10; i++) {
    const s = `bench-hosted-cap-${process.pid}-${i}`;
    const a = await call('POST', '/v1/leases', { sandbox_id: s, provider: 'mock', worker_id: `cap-${i}`, agent_run_id: `${s}-run`, ttl_ms: 60_000, heartbeat_interval_ms: 20_000 }, false);
    const l = (a.json as LeaseJson)?.lease;
    if (l) leases.push({ id: l.lease_id, worker: l.owner.worker_id, version: l.owner_since_version });
  }
  if (!leases.length) return { error: 'could not acquire leases for the capacity test' };
  const steps: unknown[] = [];
  for (const rps of [5, 10, 20, 40, 80].filter((r) => r <= maxRps)) {
    const samples: Sample[] = [];
    const pending: Promise<void>[] = [];
    const t0 = now();
    const total = rps * 30;
    for (let i = 0; i < total; i++) {
      const at = t0 + (i * 1000) / rps;
      await sleep(at - now());
      const l = leases[i % leases.length];
      const scheduled = at;
      pending.push(
        call('POST', `/v1/leases/${l.id}/heartbeat`, { worker_id: l.worker, version: l.version }, false).then((s) => {
          // open loop: latency from the scheduled start, so a slow server cannot slow the sender
          samples.push({ ...s, ms: now() - scheduled });
        }),
      );
    }
    await Promise.all(pending);
    const s = summarize(samples);
    const errRate = s.errors / Math.max(1, s.requests);
    steps.push({ rps, ...s, error_rate: errRate });
    if (errRate > 0.01 || (s.client_ms?.p99 ?? Infinity) > 1000) break;
  }
  for (const l of leases) await call('POST', `/v1/leases/${l.id}/release`, { worker_id: l.worker, version: l.version }, false);
  return { steps, note: 'heartbeats on 10 leases, 30 s per step; stops at the first step with > 1 % errors or p99 > 1 s' };
}

async function main() {
  if (!url || !key) throw new Error('needs --url (or HENNESEY_URL) and HENNESEY_API_KEY');
  mkdirSync(out, { recursive: true });
  const first = await call('GET', '/v1/health', undefined, true);
  const firstLease = await call('POST', '/v1/leases', { sandbox_id: `bench-hosted-first-${process.pid}`, provider: 'mock', worker_id: 'first', agent_run_id: `bench-hosted-first-${process.pid}-run`, ttl_ms: 20_000, heartbeat_interval_ms: 10_000 }, true);
  const fl = (firstLease.json as LeaseJson)?.lease;
  if (fl) await call('POST', `/v1/leases/${fl.lease_id}/release`, { worker_id: fl.owner.worker_id, version: fl.version }, false);
  console.log(`first request: health ${first.ms.toFixed(0)} ms (status ${first.status}), acquire ${firstLease.ms.toFixed(0)} ms (status ${firstLease.status})`);
  const fresh = await leaseOps(true, Math.max(10, Math.round(n / 5)), 'fresh');
  console.log('fresh connections done');
  const warm = await leaseOps(false, n, 'warm');
  console.log('kept-alive connection done');
  let journal: unknown;
  try {
    journal = await journalOverhead({ url, apiKey: key }, { durations: [500], reps: () => 20 });
  } catch (e) {
    journal = { error: (e as Error).message };
  }
  console.log('journal overhead done');
  const cap = capacity ? await capacityTest() : null;
  const env = await benchEnv();
  const result = {
    label,
    target: new URL(url).host,
    measured_at: new Date().toISOString(),
    env,
    first_request: { health: { ms: first.ms, server_ms: first.server, status: first.status }, acquire: { ms: firstLease.ms, server_ms: firstLease.server, status: firstLease.status } },
    fresh_connection: fresh,
    kept_alive: warm,
    journal_overhead: journal,
    capacity: cap,
  };
  writeFileSync(join(out, 'hosted.json'), JSON.stringify(result, null, 2) + '\n');
  const w = warm as Record<string, ReturnType<typeof summarize>>;
  console.log(JSON.stringify({ label, heartbeat_warm: w.heartbeat.client_ms, heartbeat_server: w.heartbeat.server_ms, acquire_warm: w.acquire.client_ms }, null, 2));
  process.exit(0);
}

await main();
