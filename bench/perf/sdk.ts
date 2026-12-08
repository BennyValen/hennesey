/**
 * Performance measurements that need the SDK (k6 cannot run it):
 *
 *   journalOverhead  what run.effect() adds to a tool call of 500 ms, 2 s and 10 s
 *   endToEnd         a 50-step run (effect + file write per step) with and without Hennesey
 *   recovery         SIGKILL a worker; time until a standby worker's first effect, per lease TTL
 *   falseTakeovers   healthy workers through a jittery network: how often do they lose the lease anyway
 *   soak             steady mixed load for a long time, sampled per window
 *
 * All timings use the shared monotonic clock (performance.timeOrigin + performance.now()).
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalAdapter } from '@hennesey/adapters';
import { Hennesey } from 'hennesey';
import { startFaultProxy } from '../lib/faultproxy.js';
import { rng } from '../lib/prng.js';
import { percentile, mean } from '../lib/stats.js';
import { openLoop } from './openloop.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const dist = (xs: number[]) => (xs.length ? { n: xs.length, p50: round(percentile(xs, 50)), p95: round(percentile(xs, 95)), p99: round(percentile(xs, 99)), max: round(Math.max(...xs)), mean: round(mean(xs)) } : null);
const round = (x: number) => Math.round(x * 10) / 10;

export interface Target {
  url: string;
  apiKey: string;
}

function client(t: Target, root: string, workerId: string): Hennesey {
  return new Hennesey({ url: t.url, apiKey: t.apiKey, config: false, adapter: new LocalAdapter({ root }), workerId, pollIntervalMs: 50 });
}

/** Plain round trip to the control plane (GET /v1/health), the floor for any call. */
export async function rtt(t: Target, n = 50): Promise<ReturnType<typeof dist>> {
  const xs: number[] = [];
  for (let i = 0; i < n; i++) {
    const t0 = now();
    const res = await fetch(`${t.url}/v1/health`);
    await res.text();
    xs.push(now() - t0);
  }
  return dist(xs.slice(5));
}

export async function journalOverhead(t: Target, o: { durations?: number[]; reps?: (d: number) => number } = {}) {
  const durations = o.durations ?? [500, 2_000, 10_000];
  const root = mkdtempSync(join(tmpdir(), 'hn-perf-j-'));
  const hn = client(t, root, `perf-j-${process.pid}`);
  const run = await hn.startRun({ lease: { ttlMs: 20_000, heartbeatIntervalMs: 10_000 } });
  const out: Record<string, unknown> = {};
  for (const d of durations) {
    const reps = o.reps ? o.reps(d) : d <= 500 ? 40 : d <= 2_000 ? 20 : 6;
    const overhead: number[] = [];
    for (let i = 0; i < reps; i++) {
      let fnMs = 0;
      const t0 = now();
      await run.effect(`tool-${d}-${i}`, { d }, async () => {
        const s = now();
        await sleep(d);
        fnMs = now() - s;
        return { ok: true };
      });
      overhead.push(now() - t0 - fnMs);
    }
    const s = dist(overhead)!;
    out[`${d}ms`] = { tool_ms: d, reps, overhead_ms: s, overhead_pct_of_tool_p50: round((s.p50 / d) * 100) };
  }
  await run.complete();
  return out;
}

export async function endToEnd(t: Target, o: { steps?: number; reps?: number } = {}) {
  const steps = o.steps ?? 50;
  const reps = o.reps ?? 5;
  const withHn: number[] = [];
  const without: number[] = [];
  for (let r = 0; r < reps; r++) {
    // Without Hennesey: the same work, directly (a no-op tool call and a local file write per step).
    const plainRoot = mkdtempSync(join(tmpdir(), 'hn-perf-plain-'));
    const p0 = now();
    for (let i = 0; i < steps; i++) {
      await Promise.resolve({ step: i });
      writeFileSync(join(plainRoot, `step-${i}.txt`), `step ${i}\n`);
    }
    without.push(now() - p0);

    const root = mkdtempSync(join(tmpdir(), 'hn-perf-e2e-'));
    const hn = client(t, root, `perf-e2e-${process.pid}-${r}`);
    const t0 = now();
    const run = await hn.startRun({ lease: { ttlMs: 20_000, heartbeatIntervalMs: 10_000 } });
    for (let i = 0; i < steps; i++) {
      await run.effect(`step-${i}`, { i }, async () => ({ step: i }));
      await run.writeFile(`step-${i}.txt`, `step ${i}\n`);
    }
    await run.complete();
    withHn.push(now() - t0);
  }
  const w = dist(withHn)!;
  return { steps, reps, with_hennesey_ms: w, without_ms: dist(without), added_per_step_ms_p50: round((w.p50 - percentile(without, 50)) / steps), calls_per_step: 4 };
}

function spawnSteady(env: Record<string, string>) {
  const child = spawn(process.execPath, ['--conditions=hennesey-src', '--import', 'tsx', join(HERE, 'workers', 'steady.ts')], { cwd: ROOT, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  const lines: string[] = [];
  const waiters: Array<{ re: RegExp; res: (m: RegExpMatchArray) => void }> = [];
  let buf = '';
  child.stdout!.on('data', (d) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      lines.push(line);
      for (const w of [...waiters]) {
        const m = w.re.exec(line);
        if (m) {
          waiters.splice(waiters.indexOf(w), 1);
          w.res(m);
        }
      }
    }
  });
  child.stderr!.on('data', (d) => lines.push(`stderr: ${String(d).trim().slice(0, 200)}`));
  const exit = new Promise<number | null>((r) => child.on('exit', (c) => r(c)));
  const waitFor = (re: RegExp, ms: number) =>
    new Promise<RegExpMatchArray>((res, rej) => {
      for (const l of lines) {
        const m = re.exec(l);
        if (m) return res(m);
      }
      const timer = setTimeout(() => rej(new Error(`timeout waiting for ${re}; last lines: ${lines.slice(-5).join(' | ')}`)), ms);
      waiters.push({ re, res: (m) => (clearTimeout(timer), res(m)) });
    });
  return { child, lines, exit, waitFor };
}

/**
 * Kill the active worker at a random moment; a standby worker polls for the run every 50 ms.
 * recovery = kill -> standby's first confirmed effect. hb = ttl / 2 (the SDK's default ratio).
 */
export async function recovery(t: Target, o: { ttls?: number[]; trials?: (ttl: number) => number; seed?: number } = {}) {
  const ttls = o.ttls ?? [1_500, 5_000, 10_000, 20_000, 60_000];
  const r = rng(o.seed ?? 42);
  const out: Record<string, unknown> = {};
  for (const ttl of ttls) {
    const n = o.trials ? o.trials(ttl) : ttl >= 60_000 ? 5 : ttl >= 20_000 ? 10 : 20;
    const xs: number[] = [];
    const claimXs: number[] = [];
    const failures: string[] = [];
    for (let i = 0; i < n; i++) {
      const root = mkdtempSync(join(tmpdir(), 'hn-perf-rec-'));
      const sandbox = await new LocalAdapter({ root }).create();
      const env = { HENNESEY_URL: t.url, HENNESEY_API_KEY: t.apiKey, RUN_ID: `rec-${ttl}-${i}-${Date.now()}`, SANDBOX_ID: sandbox.id, SANDBOX_ROOT: root, TTL_MS: String(ttl), HB_MS: String(Math.round(ttl / 2)) };
      const a = spawnSteady({ ...env, MODE: 'active' });
      try {
        await a.waitFor(/^STEADY/, 30_000);
        const b = spawnSteady({ ...env, MODE: 'standby' });
        await sleep(r.int(0, ttl)); // kill at a random point of the heartbeat cycle
        const killedAt = now();
        a.child.kill('SIGKILL');
        const m = await b.waitFor(/^FIRST_EFFECT (\S+)/, ttl * 3 + 30_000);
        const c = await b.waitFor(/^CLAIMED (\S+)/, 1_000);
        xs.push(Number(m[1]) - killedAt);
        claimXs.push(Number(c[1]) - killedAt);
        await b.exit;
      } catch (e) {
        failures.push((e as Error).message);
        a.child.kill('SIGKILL');
      }
    }
    out[`${ttl}ms`] = { ttl_ms: ttl, heartbeat_ms: Math.round(ttl / 2), trials: n, recovery_ms: dist(xs), claimed_ms: dist(claimXs), recovery_over_ttl_p50: xs.length ? round(percentile(xs, 50) / ttl) : null, failures };
  }
  return out;
}

/**
 * Healthy workers (never paused, never killed) talking to the control plane through a proxy that
 * delays a share of requests. Any lease they lose is a false takeover risk: another worker could
 * have taken over a worker that was fine. Jitter model: `delayShare` of requests delayed uniformly
 * up to `maxDelayMs` (defaults: 2 % up to 2 s).
 */
export async function falseTakeovers(t: Target, o: { ttls?: number[]; workers?: number; minutes?: number; delayShare?: number; maxDelayMs?: number; seed?: number } = {}) {
  const ttls = o.ttls ?? [1_500, 5_000, 10_000, 20_000, 60_000];
  const workers = o.workers ?? 20;
  const minutes = o.minutes ?? 3;
  const out: Record<string, unknown> = {};
  for (const ttl of ttls) {
    const proxy = await startFaultProxy(t.url, rng((o.seed ?? 7) + ttl), { drop: 0, delay: o.delayShare ?? 0.02, maxDelayMs: o.maxDelayMs ?? 2_000, cut: 0, duplicate: 0, reorder: 0 });
    const procs = await Promise.all(
      Array.from({ length: workers }, async (_, w) => {
        const root = mkdtempSync(join(tmpdir(), 'hn-perf-ft-'));
        const sandbox = await new LocalAdapter({ root }).create();
        return spawnSteady({ HENNESEY_URL: proxy.url, HENNESEY_API_KEY: t.apiKey, RUN_ID: `ft-${ttl}-${w}-${Date.now()}`, SANDBOX_ID: sandbox.id, SANDBOX_ROOT: root, TTL_MS: String(ttl), HB_MS: String(Math.round(ttl / 2)), MODE: 'healthy', HEALTHY_MS: String(minutes * 60_000) });
      }),
    );
    await Promise.all(procs.map((p) => p.exit));
    await proxy.close();
    const lost = procs.reduce((a, p) => a + p.lines.filter((l) => l.startsWith('LOST')).length, 0);
    const hours = (workers * minutes) / 60;
    out[`${ttl}ms`] = { ttl_ms: ttl, heartbeat_ms: Math.round(ttl / 2), workers, minutes, worker_hours: Math.round(hours * 1000) / 1000, leases_lost: lost, lost_per_worker_hour: round(lost / hours), jitter: { delay_share: o.delayShare ?? 0.02, max_delay_ms: o.maxDelayMs ?? 2_000 } };
  }
  return out;
}

/**
 * Steady load for `minutes`: `leases` leases heartbeating (every 10 s), plus one short run per second
 * (5 effects and complete). Every window: latency percentiles, errors, process memory, database size.
 */
export async function soak(t: Target, o: { minutes: number; leases?: number; windowS?: number; out: string; dbSize?: () => Promise<number> }) {
  const leases = o.leases ?? 1_000;
  const windowS = o.windowS ?? 300;
  const headers = { authorization: `Bearer ${t.apiKey}`, 'content-type': 'application/json' };
  const tag = `soak-${Date.now()}`;
  const held: Array<{ id: string; worker: string; version: number }> = [];
  for (let i = 0; i < leases; i++) {
    const res = await fetch(`${t.url}/v1/leases`, { method: 'POST', headers, body: JSON.stringify({ sandbox_id: `${tag}-${i}`, provider: 'mock', worker_id: `sw-${i}`, agent_run_id: `${tag}-run-${i}`, ttl_ms: 20_000, heartbeat_interval_ms: 10_000 }) });
    const { lease } = (await res.json()) as { lease: { lease_id: string; owner: { worker_id: string }; owner_since_version: number } };
    held.push({ id: lease.lease_id, worker: lease.owner.worker_id, version: lease.owner_since_version });
  }
  const rows: SoakRow[] = [];
  const root = mkdtempSync(join(tmpdir(), 'hn-perf-soak-'));
  const hn = client(t, root, `soak-${process.pid}`);
  writeFileSync(o.out, '');
  const end = Date.now() + o.minutes * 60_000;
  let w = 0;
  while (Date.now() < end) {
    const durationMs = Math.min(windowS * 1000, end - Date.now());
    const runLat: number[] = [];
    let runErrors = 0;
    const runs = (async () => {
      const stop = Date.now() + durationMs;
      while (Date.now() < stop) {
        const t0 = now();
        try {
          const run = await hn.startRun({ lease: { ttlMs: 20_000, heartbeatIntervalMs: 10_000 } });
          for (let i = 0; i < 5; i++) await run.effect(`s-${i}`, {}, async () => i);
          await run.complete();
          runLat.push(now() - t0);
        } catch {
          runErrors++;
        }
        await sleep(Math.max(0, 1000 - (now() - t0)));
      }
    })();
    const hb = await openLoop({
      rate: leases / 10,
      durationMs,
      fn: async (i) => {
        const l = held[i % held.length];
        const res = await fetch(`${t.url}/v1/leases/${l.id}/heartbeat`, { method: 'POST', headers, body: JSON.stringify({ worker_id: l.worker, version: l.version }) });
        await res.text();
        if (res.status !== 200) throw Object.assign(new Error(`HTTP ${res.status}`), { code: `HTTP_${res.status}` });
      },
    });
    await runs;
    const row: SoakRow = { window: w++, at: new Date().toISOString(), heartbeats: hb.latencies.length + hb.errors, heartbeat_ms: dist(hb.latencies), heartbeat_errors: hb.errors, heartbeat_error_kinds: hb.errorKinds, runs: runLat.length + runErrors, run_5_effects_ms: dist(runLat), run_errors: runErrors, rss_mb: Math.round(process.memoryUsage().rss / 1e6), db_bytes: o.dbSize ? await o.dbSize() : null };
    rows.push(row);
    appendFileSync(o.out, JSON.stringify(row) + '\n');
    console.log(`  soak window ${row.window}: hb p99 ${row.heartbeat_ms?.p99} ms, errors ${row.heartbeat_errors}+${runErrors}, rss ${row.rss_mb} MB`);
  }
  return summarizeSoak(rows, o.minutes, windowS, leases);
}

export interface SoakRow {
  window: number;
  at: string;
  heartbeats: number;
  heartbeat_ms: ReturnType<typeof dist>;
  heartbeat_errors: number;
  heartbeat_error_kinds: unknown;
  runs: number;
  run_5_effects_ms: ReturnType<typeof dist>;
  run_errors: number;
  rss_mb: number;
  db_bytes: number | null;
}

/** The soak in a few numbers: totals, and the first and last window side by side (drift). */
export function summarizeSoak(rows: SoakRow[], minutes: number, windowS: number, leases: number) {
  if (!rows.length) return { minutes, windows: 0 };
  const first = rows[0];
  const last = rows[rows.length - 1];
  const hbTotal = rows.reduce((a, r) => a + r.heartbeats, 0);
  const hbErr = rows.reduce((a, r) => a + r.heartbeat_errors, 0);
  const runsTotal = rows.reduce((a, r) => a + r.runs, 0);
  const runErr = rows.reduce((a, r) => a + r.run_errors, 0);
  const p99s = rows.map((r) => r.heartbeat_ms?.p99).filter((x): x is number => typeof x === 'number');
  return {
    minutes,
    window_s: windowS,
    windows: rows.length,
    active_leases: leases,
    heartbeats: hbTotal,
    heartbeat_errors: hbErr,
    heartbeat_error_rate: hbTotal ? hbErr / hbTotal : 0,
    runs: runsTotal,
    run_errors: runErr,
    heartbeat_p99_ms: { first_window: first.heartbeat_ms?.p99 ?? null, last_window: last.heartbeat_ms?.p99 ?? null, worst_window: p99s.length ? Math.max(...p99s) : null, median_window: p99s.length ? percentile(p99s, 50) : null },
    rss_mb: { first_window: first.rss_mb, last_window: last.rss_mb, max: Math.max(...rows.map((r) => r.rss_mb)) },
    db_bytes: { first_window: first.db_bytes, last_window: last.db_bytes },
  };
}
