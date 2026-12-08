/**
 * pnpm bench:baselines: the same job, the same faults, six implementations.
 *
 *   pnpm bench:baselines --trials 20                       every implementation it can reach
 *   pnpm bench:baselines --impls hennesey,pg-lease --scenarios zombie --modes lookup --trials 5
 *
 * Implementations: hennesey, temporal, pg-lease, redis-nofence, redis-fence, retry (the floor).
 * Scenarios:
 *   killed        the worker is SIGKILLed at a random point; a supervisor starts a replacement
 *   crash-window  killed right after the terminal charged, before the implementation recorded it
 *   race          20 workers start the same job at the same moment
 *   zombie        the worker freezes (whole event loop) for 2.5 TTLs at a random point; a supervisor
 *                 replaces a worker silent for one TTL; the frozen one then wakes up and carries on
 * Terminal modes: idempotent | lookup | none (bench/baselines/common.ts).
 *
 * Results come from the terminal's fsynced log and the sandbox sink, never from what workers report.
 * Needs: BENCH_PG_URL (pg-lease; or --pg embedded for a local smoke), BENCH_REDIS_URL (redis-*),
 * Temporal's dev server is started by @temporalio/testing. Missing services are skipped and listed.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LocalAdapter } from '@hennesey/adapters';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { benchEnv } from '../lib/env.js';
import { rng, type Rng } from '../lib/prng.js';
import { startSink, type SinkWrite } from '../lib/sink.js';
import { percentile, zeroFailureUpperBound, clopperPearson } from '../lib/stats.js';
import { startTerminal, type Charge } from '../lib/terminal.js';
import type { Fault, Point, TerminalMode } from './common.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
export const IMPLS = ['hennesey', 'temporal', 'pg-lease', 'redis-nofence', 'redis-fence', 'retry'] as const;
export const SCENARIOS = ['killed', 'crash-window', 'race', 'zombie'] as const;
export const MODES = ['idempotent', 'lookup', 'none'] as const;
type Impl = (typeof IMPLS)[number];
type Scenario = (typeof SCENARIOS)[number];

const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

export interface Shared {
  cp?: LocalControlPlane;
  pgUrl?: string;
  redisUrl?: string;
  temporal?: { address: string; bundle: string; client: import('@temporalio/client').Client };
}

export interface Cell {
  impl: Impl;
  scenario: Scenario;
  mode: TerminalMode;
}

export interface BaselineTrial extends Cell {
  seed: number;
  steps: number;
  ttlMs: number;
  fault: Fault | null;
  completed: boolean;
  needsHuman: boolean;
  duplicateCharges: number;
  missingCharges: number;
  zombieActions: number;
  refusedStaleWrites: number;
  actingWorkers: number;
  recoveryMs: number | null;
  durationMs: number;
  workersSpawned: number;
  error?: string;
}

/** Which actions came from a worker after a newer worker had already acted (the zombie count). */
export function zombieActions(actions: Array<{ worker: string; at: number }>): number {
  const first = new Map<string, number>();
  for (const a of [...actions].sort((x, y) => x.at - y.at)) if (!first.has(a.worker)) first.set(a.worker, a.at);
  let n = 0;
  for (const a of actions) {
    const mine = first.get(a.worker)!;
    for (const [w, t] of first) if (w !== a.worker && t > mine && t < a.at) {
      n++;
      break;
    }
  }
  return n;
}

export function scoreTrial(o: { charges: Charge[]; writes: SinkWrite[]; job: string; steps: number; faultAt: number | null; faultWorker: string | null }) {
  const byRef = new Map<string, number>();
  for (const c of o.charges) byRef.set(c.ref, (byRef.get(c.ref) ?? 0) + 1);
  let duplicates = 0;
  let missing = 0;
  for (let i = 1; i <= o.steps; i++) {
    const n = byRef.get(`${o.job}:charge:${i}`) ?? 0;
    duplicates += Math.max(0, n - 1);
    if (n === 0) missing++;
  }
  const accepted = o.writes.filter((w) => w.accepted);
  const actions = [...o.charges.map((c) => ({ worker: c.worker ?? '?', at: c.at })), ...accepted.map((w) => ({ worker: w.worker, at: w.at }))];
  const after = o.faultAt === null ? [] : actions.filter((a) => a.at > o.faultAt! && a.worker !== o.faultWorker).sort((x, y) => x.at - y.at);
  return {
    duplicateCharges: duplicates,
    missingCharges: missing,
    zombieActions: zombieActions(actions),
    refusedStaleWrites: o.writes.filter((w) => !w.accepted).length,
    actingWorkers: new Set(actions.map((a) => a.worker)).size,
    recoveryMs: after.length ? Math.round(after[0].at - o.faultAt!) : null,
  };
}

function drawFault(r: Rng, scenario: Scenario, steps: number, ttlMs: number): Fault | null {
  const step = r.int(1, steps);
  if (scenario === 'killed') return { at: r.pick<Point>(['before-charge', 'before-write', 'after-write']), step, action: 'kill' };
  if (scenario === 'crash-window') return { at: 'after-charge', step, action: 'kill' };
  if (scenario === 'zombie') return { at: r.pick<Point>(['before-step', 'before-charge', 'after-charge', 'before-write']), step, action: 'pause', ms: Math.round(ttlMs * 2.5) };
  return null;
}

const WORKER: Record<Impl, string> = {
  hennesey: 'hennesey/worker.ts',
  temporal: 'temporal/worker.ts',
  'pg-lease': 'pg-lease/worker.ts',
  'redis-nofence': 'redis-lease/worker.ts',
  'redis-fence': 'redis-lease/worker.ts',
  retry: 'retry/worker.ts',
};

interface Proc {
  child: ChildProcess;
  id: string;
  lines: string[];
  exit: Promise<number | null>;
  done: boolean;
}

export async function runBaselineTrial(cell: Cell, seed: number, shared: Shared, o: { steps?: number; stepMs?: number; ttlMs?: number; raceWorkers?: number; deadlineMs?: number } = {}): Promise<BaselineTrial> {
  const r = rng(seed);
  const steps = o.steps ?? 4;
  const stepMs = o.stepMs ?? 150;
  const ttlMs = o.ttlMs ?? 2000;
  const hbMs = Math.round(ttlMs / 4);
  const fault = drawFault(r, cell.scenario, steps, ttlMs);
  const t0 = now();
  const dir = mkdtempSync(join(tmpdir(), `hn-base-${cell.impl}-`));
  const job = `job-${cell.impl}-${cell.scenario}-${cell.mode}-${seed}-${Math.random().toString(36).slice(2, 7)}`;
  const terminal = await startTerminal({ logFile: join(dir, 'terminal.log'), idempotent: cell.mode === 'idempotent' });
  const sink = await startSink({ fenced: cell.impl === 'redis-fence' });
  const procs: Proc[] = [];
  let finished = false;
  let needsHuman = false;
  let faultAt: number | null = null;
  let faultWorker: string | null = null;
  const deadline = Date.now() + (o.deadlineMs ?? 60_000);
  let sandboxId = '';
  if (cell.impl === 'hennesey') sandboxId = (await new LocalAdapter({ root: dir }).create()).id;
  const taskQueue = `bench-${job}`;
  let n = 0;

  const extraEnv = (): Record<string, string> => {
    switch (cell.impl) {
      case 'hennesey':
        return { HENNESEY_URL: shared.cp!.url, HENNESEY_API_KEY: shared.cp!.apiKey, SANDBOX_ID: sandboxId, SANDBOX_ROOT: dir };
      case 'temporal':
        return { TEMPORAL_ADDRESS: shared.temporal!.address, TASK_QUEUE: taskQueue, WORKFLOW_BUNDLE: shared.temporal!.bundle };
      case 'pg-lease':
        return { BENCH_PG_URL: shared.pgUrl! };
      case 'redis-nofence':
        return { BENCH_REDIS_URL: shared.redisUrl!, FENCING: '0' };
      case 'redis-fence':
        return { BENCH_REDIS_URL: shared.redisUrl!, FENCING: '1' };
      default:
        return {};
    }
  };

  const spawnWorker = (withFault: boolean): Proc => {
    const id = `w${n++}`;
    const child = spawn(process.execPath, ['--conditions=hennesey-src', '--import', 'tsx', join(HERE, WORKER[cell.impl])], {
      cwd: ROOT,
      env: {
        ...process.env,
        WORKER_ID: id,
        JOB_ID: job,
        STEPS: String(steps),
        STEP_MS: String(stepMs),
        TERMINAL_URL: terminal.url,
        SINK_URL: sink.url,
        TERMINAL_MODE: cell.mode,
        TTL_MS: String(ttlMs),
        HB_MS: String(hbMs),
        FAULT: JSON.stringify(withFault ? fault : null),
        ...extraEnv(),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const p: Proc = { child, id, lines: [], exit: new Promise((res) => child.on('exit', (code) => res(code))), done: false };
    let buf = '';
    child.stdout!.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        p.lines.push(line);
        if (p.lines.length > 100) p.lines.shift();
        if (line === 'DONE') finished = true;
        if (line.startsWith('NEEDS_HUMAN')) needsHuman = true;
        if (line.startsWith('FAULT ')) {
          faultAt = Number(line.split(' ')[4]);
          faultWorker = id;
          // The supervisor replaces a worker that went silent for one TTL (a frozen one), or at once if it died.
          if (line.startsWith('FAULT pause')) setTimeout(() => !finished && !needsHuman && Date.now() < deadline && procs.push(spawnWorker(false)), ttlMs);
        }
      }
    });
    child.stderr!.on('data', (d) => p.lines.push(`stderr: ${String(d).trim().slice(0, 200)}`));
    p.exit.then((code) => {
      p.done = true;
      if (code !== 0 && code !== 4 && !finished && !needsHuman && Date.now() < deadline) procs.push(spawnWorker(false));
    });
    return p;
  };

  let error: string | undefined;
  try {
    if (cell.impl === 'pg-lease' && !shared.pgUrl) throw new Error('no Postgres');
    if (cell.impl.startsWith('redis') && !shared.redisUrl) throw new Error('no Redis');
    const count = cell.scenario === 'race' ? (o.raceWorkers ?? 20) : 1;
    for (let i = 0; i < count; i++) procs.push(spawnWorker(i === 0));
    if (cell.impl === 'temporal') {
      const client = shared.temporal!.client;
      const args = { steps, stepMs, ttlMs };
      // In the race, every worker's caller tries to start the same workflow id at once.
      const starts = await Promise.allSettled(Array.from({ length: count }, () => client.workflow.start('job', { taskQueue, workflowId: job, args: [args] })));
      if (!starts.some((s) => s.status === 'fulfilled')) throw new Error(`could not start the workflow: ${(starts[0] as PromiseRejectedResult).reason}`);
      const result = client.workflow.getHandle(job).result().then(() => (finished = true));
      await Promise.race([result, sleep(Math.max(0, deadline - Date.now()))]);
    } else {
      while (!finished && !needsHuman && Date.now() < deadline) await sleep(50);
    }
    // Let a frozen worker wake up and do whatever it does next, then stop everything.
    if (fault?.action === 'pause' && faultAt !== null) {
      const wake = faultAt + (fault.ms ?? 0) + 2_500 - now();
      if (wake > 0) await sleep(wake);
    } else await sleep(300);
  } catch (e) {
    error = String((e as Error).message ?? e);
  } finally {
    for (const p of procs) if (!p.done) p.child.kill('SIGKILL');
    await Promise.all(procs.map((p) => p.exit));
    if (cell.impl === 'temporal' && shared.temporal) await shared.temporal.client.workflow.getHandle(job).terminate('bench trial over').catch(() => undefined);
  }
  const charges = terminal.charges();
  const writes = [...sink.writes];
  await terminal.close();
  await sink.close();
  const score = scoreTrial({ charges, writes, job, steps, faultAt, faultWorker });
  if (process.env.BENCH_KEEP) writeFileSync(join(dir, 'workers.txt'), procs.map((p) => `--- ${p.id}\n${p.lines.join('\n')}`).join('\n'));
  return { ...cell, seed, steps, ttlMs, fault, completed: finished, needsHuman, ...score, durationMs: Math.round(now() - t0), workersSpawned: procs.length, error };
}

// ------------------------------------------------------------------ CLI

function arg(name: string, d?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
}

async function setup(impls: Impl[], log: (s: string) => void): Promise<{ shared: Shared; skipped: Record<string, string>; close: () => Promise<void> }> {
  const shared: Shared = {};
  const skipped: Record<string, string> = {};
  const closers: Array<() => Promise<unknown>> = [];
  if (impls.includes('hennesey')) {
    shared.cp = await startLocalControlPlane({ dataDir: null, port: 0 });
    closers.push(() => shared.cp!.close());
  }
  if (impls.includes('pg-lease')) {
    let url = arg('pg-url', process.env.BENCH_PG_URL);
    if (!url && arg('pg') === 'embedded') {
      const { startEmbeddedPg } = await import('../lib/embedded-pg.js');
      const pg = await startEmbeddedPg(join(tmpdir(), `hn-bench-pg-${Date.now()}`));
      url = pg.url;
      closers.push(pg.stop);
    }
    if (url) {
      const { default: postgres } = await import('postgres');
      const sql = postgres(url, { max: 1, onnotice: () => undefined });
      await sql`create table if not exists bench_leases (job text primary key, holder text not null, token bigint not null, expires_at timestamptz not null)`;
      await sql`create table if not exists bench_progress (job text primary key, done integer not null, finished boolean not null default false)`;
      await sql.end();
      shared.pgUrl = url;
    } else skipped['pg-lease'] = 'no BENCH_PG_URL (or --pg embedded)';
  }
  if (impls.some((i) => i.startsWith('redis'))) {
    const url = arg('redis-url', process.env.BENCH_REDIS_URL);
    if (url) shared.redisUrl = url;
    else for (const i of impls.filter((x) => x.startsWith('redis'))) skipped[i] = 'no BENCH_REDIS_URL';
  }
  if (impls.includes('temporal')) {
    try {
      const { TestWorkflowEnvironment } = await import('@temporalio/testing');
      const { bundleWorkflowCode } = await import('@temporalio/worker');
      log('starting the Temporal dev server and bundling the workflow...');
      const env = await TestWorkflowEnvironment.createLocal();
      const { code } = await bundleWorkflowCode({ workflowsPath: join(HERE, 'temporal', 'workflows.ts') });
      const bundle = join(tmpdir(), `hn-bench-wf-${Date.now()}.js`);
      writeFileSync(bundle, code);
      shared.temporal = { address: env.address, bundle, client: env.client };
      closers.push(() => env.teardown());
    } catch (e) {
      skipped.temporal = `Temporal dev server did not start: ${(e as Error).message}`;
    }
  }
  return { shared, skipped, close: async () => void (await Promise.allSettled(closers.map((c) => c()))) };
}

export function summarizeBaselines(results: BaselineTrial[]) {
  const cells: Record<string, unknown> = {};
  const key = (t: BaselineTrial) => `${t.impl}|${t.scenario}|${t.mode}`;
  const groups = new Map<string, BaselineTrial[]>();
  for (const t of results) groups.set(key(t), [...(groups.get(key(t)) ?? []), t]);
  for (const [k, ts] of groups) {
    const [impl, scenario, mode] = k.split('|');
    const n = ts.length;
    const withDup = ts.filter((t) => t.duplicateCharges > 0).length;
    const withZombie = ts.filter((t) => t.zombieActions > 0).length;
    const rate = (x: number) => (x === 0 ? { upper_95: zeroFailureUpperBound(n) } : { ci_95: clopperPearson(x, n) });
    const rec = ts.map((t) => t.recoveryMs).filter((x): x is number => x !== null);
    cells[k] = {
      impl,
      scenario,
      mode,
      trials: n,
      errored: ts.filter((t) => t.error).length,
      completed: ts.filter((t) => t.completed).length,
      needs_human: ts.filter((t) => t.needsHuman).length,
      trials_with_duplicate_charges: withDup,
      duplicate_charge_rate: rate(withDup),
      duplicate_charges_total: ts.reduce((a, t) => a + t.duplicateCharges, 0),
      trials_with_zombie_actions: withZombie,
      zombie_action_rate: rate(withZombie),
      zombie_actions_total: ts.reduce((a, t) => a + t.zombieActions, 0),
      refused_stale_writes: ts.reduce((a, t) => a + t.refusedStaleWrites, 0),
      trials_with_two_acting_workers: scenario === 'race' ? ts.filter((t) => t.actingWorkers > 1).length : undefined,
      recovery_ms: rec.length ? { p50: percentile(rec, 50), p95: percentile(rec, 95), n: rec.length } : null,
      missing_charges_in_completed_runs: ts.filter((t) => t.completed).reduce((a, t) => a + t.missingCharges, 0),
      // Where the fault landed matters: a freeze before the safety check vs after it.
      by_fault_point: ts.reduce<Record<string, { trials: number; with_duplicates: number; with_zombie_actions: number }>>((m, t) => {
        if (!t.fault) return m;
        const p = (m[t.fault.at] ??= { trials: 0, with_duplicates: 0, with_zombie_actions: 0 });
        p.trials++;
        if (t.duplicateCharges) p.with_duplicates++;
        if (t.zombieActions) p.with_zombie_actions++;
        return m;
      }, {}),
    };
  }
  return cells;
}

async function main() {
  const impls = (arg('impls', IMPLS.join(','))!.split(',') as Impl[]).filter((i) => IMPLS.includes(i));
  const scenarios = arg('scenarios', SCENARIOS.join(','))!.split(',') as Scenario[];
  const modes = arg('modes', MODES.join(','))!.split(',') as TerminalMode[];
  const trials = Number(arg('trials', '5'));
  const base = Number(arg('seed', '1'));
  const concurrency = Number(arg('concurrency', '2'));
  const out = arg('out', join('bench', 'results', 'baselines', `local-${Date.now()}`))!;
  mkdirSync(out, { recursive: true });
  const { shared, skipped, close } = await setup(impls, console.log);
  const env = await benchEnv();
  const cellsToRun: Cell[] = [];
  for (const impl of impls) if (!skipped[impl]) for (const scenario of scenarios) for (const mode of modes) cellsToRun.push({ impl, scenario, mode });
  writeFileSync(join(out, 'env.json'), JSON.stringify({ ...env, impls, scenarios, modes, trials, seed: base, skipped }, null, 2));
  const csv = join(out, 'trials.csv');
  writeFileSync(csv, 'impl,scenario,mode,seed,completed,needs_human,duplicate_charges,missing_charges,zombie_actions,refused_stale_writes,acting_workers,recovery_ms,duration_ms,workers_spawned,fault,error\n');
  const queue = cellsToRun.flatMap((c) => Array.from({ length: trials }, (_, i) => ({ c, seed: base + i })));
  console.log(`baselines: ${queue.length} trials (${cellsToRun.length} cells x ${trials}), skipped: ${JSON.stringify(skipped)}`);
  const results: BaselineTrial[] = [];
  let next = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (next < queue.length) {
        const { c, seed } = queue[next++];
        const t = await runBaselineTrial(c, seed, shared, { raceWorkers: Number(arg('race-workers', '20')) });
        results.push(t);
        appendFileSync(csv, [t.impl, t.scenario, t.mode, t.seed, t.completed, t.needsHuman, t.duplicateCharges, t.missingCharges, t.zombieActions, t.refusedStaleWrites, t.actingWorkers, t.recoveryMs ?? '', t.durationMs, t.workersSpawned, t.fault ? `${t.fault.action}@${t.fault.at}#${t.fault.step}` : '', JSON.stringify(t.error ?? '').replace(/,/g, ';')].join(',') + '\n');
        if (results.length % 10 === 0 || t.error) console.log(`  ${results.length}/${queue.length}${t.error ? ` ERROR ${t.impl} ${t.scenario}: ${t.error}` : ''}`);
      }
    }),
  );
  await close();
  const summary = { env, skipped, cells: summarizeBaselines(results) };
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  for (const c of Object.values(summary.cells) as Array<Record<string, unknown>>)
    console.log(`${String(c.impl).padEnd(14)} ${String(c.scenario).padEnd(13)} ${String(c.mode).padEnd(11)} n=${c.trials} done=${c.completed} dup=${c.trials_with_duplicate_charges} zombie=${c.trials_with_zombie_actions} human=${c.needs_human} rec=${JSON.stringify(c.recovery_ms)}`);
  process.exit(0);
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('bench/baselines/run.ts')) await main();
