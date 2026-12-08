/**
 * Runs one chaos trial: a sandbox, a card terminal, a fault proxy, and 2 to 6 worker processes that
 * compete for one run while faults land on them; then reads the server's tables and checks the
 * invariants on the recorded history.
 */
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { LocalAdapter } from '@hennesey/adapters';
import type { LocalControlPlane } from '@hennesey/local-server/node';
import { startFaultProxy, type Sabotage } from '../lib/faultproxy.js';
import { rng } from '../lib/prng.js';
import { startTerminal } from '../lib/terminal.js';
import { checkTrial, type CheckResult, type JournalRow, type LeaseHistoryRow } from './check.js';
import type { TrialPlan } from './plan.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..', '..');
const WORKER = join(HERE, 'worker.ts');
const SKEW = pathToFileURL(join(HERE, 'skew.mjs')).href;
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

/** A control plane reused by consecutive trials, with a server clock the harness can move forward. */
export interface Slot {
  cp: LocalControlPlane;
  /** Server clock = Date.now() + offset; the offset only ever grows. */
  offset: { ms: number };
  /** Kill this slot's database connections (Postgres only). */
  killDbConnections?: () => Promise<number>;
  /** Restart the database (docker restart; Postgres in CI only). */
  restartDb?: () => Promise<void>;
}

export interface TrialResult {
  seed: number;
  scenario: string;
  classes: string[];
  mode: string;
  defaultTtl: boolean;
  ok: boolean;
  completed: boolean;
  linearizable: 'yes' | 'no' | 'inconclusive';
  violations: CheckResult['violations'];
  knownLimits: CheckResult['knownLimits'];
  durationMs: number;
  faults: Record<string, number>;
  epochs: number;
  workersSpawned: number;
  unknownResolved: number;
  flaggedUnknown: number;
  leaseOps: number;
  error?: string;
}

interface Life {
  child: ChildProcess;
  worker: number;
  life: number;
  lines: string[];
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

export async function runTrial(plan: TrialPlan, slot: Slot, o: { keepDir?: string; log?: (s: string) => void; sabotage?: Sabotage } = {}): Promise<TrialResult> {
  const t0 = now();
  const dir = mkdtempSync(join(tmpdir(), `hn-chaos-${plan.seed}-`));
  const r = rng(plan.seed);
  const faults: Record<string, number> = {};
  const count = (k: string) => (faults[k] = (faults[k] ?? 0) + 1);
  const runId = `run-chaos-${plan.seed}-${Math.random().toString(36).slice(2, 8)}`;
  const adapter = new LocalAdapter({ root: dir });
  const sandbox = await adapter.create();
  const terminal = await startTerminal({ logFile: join(dir, 'terminal.log'), idempotent: plan.mode === 'idempotent', fenced: plan.mode === 'fenced', responseLoss: plan.terminalLoss, rand: r.fork('terminal') });
  const proxy = await startFaultProxy(slot.cp.url, r.fork('proxy'), plan.proxy, o.sabotage ?? 'none');
  const history = join(dir, 'history.jsonl');
  writeFileSync(history, '');
  const clockLog: Array<{ at: number; offset: number }> = [{ at: 0, offset: slot.offset.ms }];
  const deadline = Date.now() + plan.deadlineMs;
  const lives: Life[] = [];
  const livesPerWorker = new Array(plan.workers).fill(0);
  let finished = false;
  let spawned = 0;
  const delays = r.fork('restart');

  const spawnLife = (w: number) => {
    const life = ++livesPerWorker[w];
    spawned++;
    const args = ['--conditions=hennesey-src', '--import', 'tsx'];
    if (plan.skews[w]) args.push('--import', SKEW);
    args.push(WORKER);
    const child = spawn(process.execPath, args, {
      cwd: ROOT,
      env: {
        ...process.env,
        HENNESEY_URL: proxy.url,
        HENNESEY_API_KEY: slot.cp.apiKey,
        WORKER_ID: `w${w}`,
        LIFE: String(life),
        RUN_ID: runId,
        SANDBOX_ID: sandbox.id,
        SANDBOX_ROOT: dir,
        TERMINAL_URL: terminal.url,
        STEPS: String(plan.steps),
        STEP_MS: String(plan.stepMs),
        HISTORY: history,
        DEADLINE: String(performance.timeOrigin + performance.now() + plan.deadlineMs),
        TTL_MS: String(plan.ttlMs),
        HB_MS: String(plan.hbMs),
        GRACE_MS: String(plan.graceMs),
        CHAOS_FAULTS: JSON.stringify(plan.workerFaults[w][life - 1] ?? []),
        CHAOS_SKEW_MS: String(plan.skews[w]),
        CHAOS_UNCERTAIN: plan.uncertain,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const lines: string[] = [];
    let buf = '';
    child.stdout!.on('data', (d) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        lines.push(line);
        if (lines.length > 200) lines.shift();
        if (line === 'DONE') finished = true;
        if (line.startsWith('PAUSE')) count('pause-in-process');
      }
    });
    child.stderr!.on('data', (d) => {
      lines.push(`stderr: ${String(d).trim().slice(0, 300)}`);
    });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((res) => child.on('exit', (code, signal) => res({ code, signal })));
    const l: Life = { child, worker: w, life, lines, exited };
    lives.push(l);
    exited.then(async ({ code }) => {
      if (code === 0 || finished || Date.now() > deadline) return;
      if (code === null || code === 137 || code === 1) {
        // killed (by a fault or by itself): a supervisor restarts it, as an orchestrator would
        if (livesPerWorker[w] < plan.maxLives) {
          await sleep(delays.int(plan.restartDelayMs[0], plan.restartDelayMs[1]));
          if (!finished && Date.now() < deadline) spawnLife(w);
        }
      }
    });
  };

  const current = (w: number) => [...lives].reverse().find((l) => l.worker === w && l.child.exitCode === null && l.child.signalCode === null);

  // harness faults
  const timers: NodeJS.Timeout[] = [];
  for (const f of plan.harness) {
    timers.push(
      setTimeout(async () => {
        if (finished) return;
        try {
          if (f.kind === 'kill') {
            const l = current(f.target ?? 0);
            if (l) {
              l.child.kill('SIGKILL');
              count('kill-harness');
            }
          } else if (f.kind === 'stop') {
            const l = current(f.target ?? 0);
            if (l && process.platform !== 'win32') {
              l.child.kill('SIGSTOP');
              count('sigstop');
              setTimeout(() => l.child.kill('SIGCONT'), f.ms ?? 1000);
            } else if (process.platform === 'win32') count('sigstop-skipped-windows');
          } else if (f.kind === 'partition') {
            proxy.partition(f.ms ?? 1000);
            count('partition');
          } else if (f.kind === 'clock') {
            slot.offset.ms += f.ms ?? 1000;
            clockLog.push({ at: now(), offset: slot.offset.ms });
            count('clock-jump');
          } else if (f.kind === 'db-kill' && slot.killDbConnections) {
            await slot.killDbConnections();
            count('db-kill');
          } else if (f.kind === 'db-restart' && slot.restartDb) {
            await slot.restartDb();
            count('db-restart');
          }
        } catch (e) {
          o.log?.(`fault ${f.kind} failed: ${(e as Error).message}`);
        }
      }, f.atMs),
    );
  }

  let error: string | undefined;
  try {
    for (let w = 0; w < plan.workers; w++) spawnLife(w);
    while (!finished && Date.now() < deadline) await sleep(50);
    // Let the others notice the run is complete, then stop everything.
    const grace = Date.now() + Math.min(plan.ttlMs * 3, 15_000);
    while (lives.some((l) => l.child.exitCode === null && l.child.signalCode === null) && Date.now() < grace) await sleep(50);
  } catch (e) {
    error = String((e as Error).stack ?? e);
  } finally {
    for (const t of timers) clearTimeout(t);
    for (const l of lives) {
      if (l.child.exitCode === null && l.child.signalCode === null) {
        if (process.platform !== 'win32') l.child.kill('SIGCONT');
        l.child.kill('SIGKILL');
      }
    }
    await Promise.all(lives.map((l) => l.exited));
  }
  // faults applied inside the workers
  for (const line of (await import('node:fs')).readFileSync(history, 'utf8').split('\n')) {
    if (!line.includes('"t":"fault"')) continue;
    const f = JSON.parse(line) as { kind: string };
    count(`${f.kind}-in-process`);
  }
  for (const e of proxy.events) count(`net-${e.kind}`);
  if (terminal.lost()) faults['terminal-answer-lost'] = terminal.lost();
  await proxy.close();
  await terminal.close();

  // server tables (read with retries: a database restart in another concurrent trial on the same
  // Postgres can drop this connection too; the reads are the harness's, not part of the trial)
  const raw = slot.cp.db;
  const db = {
    async query<T>(sql: string, params: unknown[]): Promise<T[]> {
      for (let i = 0; ; i++) {
        try {
          return await raw.query<T & Record<string, unknown>>(sql, params);
        } catch (e) {
          if (i >= 9) throw e;
          await sleep(1000);
        }
      }
    },
  };
  const lh = await db.query<Record<string, unknown>>(
    `select lease_id, event, version, worker_id, state, lease, at from hennesey.lease_history where sandbox_id = $1 order by at, version`,
    [sandbox.id],
  );
  const leaseHistory: LeaseHistoryRow[] = lh.map((x) => {
    const lease = (typeof x.lease === 'string' ? JSON.parse(x.lease) : x.lease) as { owner_since_version: number; owner: { expires_at: string } };
    return {
      lease_id: String(x.lease_id),
      event: String(x.event),
      version: Number(x.version),
      worker_id: String(x.worker_id),
      state: String(x.state),
      osv: Number(lease.owner_since_version),
      expires_at: Date.parse(lease.owner.expires_at),
      at: new Date(x.at as string).getTime(),
    };
  });
  const journal = (await db.query<Record<string, unknown>>(`select entry_id, name, state, idempotency_key, resolved_by, attempts from hennesey.journal_entries where run_id = $1`, [runId])).map(
    (x) => ({ entry_id: String(x.entry_id), name: String(x.name), state: String(x.state), idempotency_key: (x.idempotency_key as string) ?? null, resolved_by: (x.resolved_by as string) ?? null, attempts: Number(x.attempts) }),
  ) as JournalRow[];
  const runRow = await db.query<{ status: string }>(`select status from hennesey.runs where run_id = $1`, [runId]);
  const toServer = (t: number) => {
    let off = clockLog[0].offset;
    for (const c of clockLog) if (c.at <= t) off = c.offset;
    return t + off;
  };
  const check = checkTrial({ sandboxId: sandbox.id, runId, forwards: proxy.forwards, leaseHistory, journal, runStatus: runRow[0]?.status ?? null, charges: terminal.charges(), toServer, terminalMode: plan.mode, graceMs: plan.graceMs });
  const lin = check.linearizable.inconclusive ? 'inconclusive' : check.linearizable.ok ? 'yes' : 'no';
  const result: TrialResult = {
    seed: plan.seed,
    scenario: plan.scenario,
    classes: plan.classes,
    mode: plan.mode,
    defaultTtl: plan.defaultTtl,
    ok: check.violations.length === 0 && !error,
    completed: check.completed,
    linearizable: lin,
    violations: check.violations,
    knownLimits: check.knownLimits,
    durationMs: Math.round(now() - t0),
    faults,
    epochs: check.epochs,
    workersSpawned: spawned,
    unknownResolved: check.unknownResolved,
    flaggedUnknown: check.flaggedUnknown,
    leaseOps: check.linearizable.ops,
    ...(error ? { error } : {}),
  };
  if (o.keepDir && (!result.ok || !result.completed || result.knownLimits.length)) {
    const out = join(o.keepDir, `seed-${plan.seed}`);
    mkdirSync(out, { recursive: true });
    writeFileSync(join(out, 'plan.json'), JSON.stringify(plan, null, 2));
    writeFileSync(join(out, 'result.json'), JSON.stringify(result, null, 2));
    writeFileSync(join(out, 'forwards.json'), JSON.stringify(proxy.forwards, null, 1));
    writeFileSync(join(out, 'lease-history.json'), JSON.stringify(leaseHistory, null, 1));
    writeFileSync(join(out, 'journal.json'), JSON.stringify(journal, null, 1));
    writeFileSync(join(out, 'charges.json'), JSON.stringify(terminal.charges(), null, 1));
    writeFileSync(join(out, 'workers.txt'), lives.map((l) => `--- w${l.worker} life ${l.life}\n${l.lines.join('\n')}`).join('\n'));
    const { copyFileSync } = await import('node:fs');
    copyFileSync(history, join(out, 'history.jsonl'));
  }
  rmSync(dir, { recursive: true, force: true });
  return result;
}

/** docker restart, for the DB-restart fault class (CI only). */
export function dockerRestart(container: string): Promise<void> {
  return new Promise((res, rej) => execFile('docker', ['restart', '-t', '0', container], (e) => (e ? rej(e) : res())));
}
