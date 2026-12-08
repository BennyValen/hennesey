/**
 * Draws one trial's plan from its seed: how many workers, how many steps, lease timings, which fault
 * classes, and exactly when and where each fault lands. The plan is written next to the result so a
 * failing seed can be read before it is replayed.
 */
import { NO_FAULTS, type ProxyFaults } from '../lib/faultproxy.js';
import { rng } from '../lib/prng.js';

export const FAULT_CLASSES = ['kill', 'pause', 'net', 'dup', 'skew', 'clock', 'unknown', 'db', 'dbrestart'] as const;
export type FaultClass = (typeof FAULT_CLASSES)[number];

/** Points in the job where an in-process fault can land. */
export const POINTS = ['after-acquire', 'before-charge', 'in-charge', 'after-charge', 'before-file', 'before-complete'] as const;

export interface WorkerFault {
  at: (typeof POINTS)[number];
  step: number;
  action: 'kill' | 'pause';
  ms?: number;
}

export interface HarnessFault {
  atMs: number;
  kind: 'kill' | 'stop' | 'clock' | 'partition' | 'db-kill' | 'db-restart';
  ms?: number;
  /** Index into the worker list (kill, stop). */
  target?: number;
}

export interface TrialPlan {
  seed: number;
  family: 'job';
  /** Which of the nine failure scenarios this trial exercises most (for the per-scenario counts). */
  scenario: string;
  workers: number;
  steps: number;
  stepMs: number;
  ttlMs: number;
  hbMs: number;
  graceMs: number;
  defaultTtl: boolean;
  /** The card terminal: charges every time, dedupes by key, or refuses stale fence numbers. */
  mode: 'non-idempotent' | 'idempotent' | 'fenced';
  uncertain: 'fail' | 'uncertain';
  classes: FaultClass[];
  proxy: ProxyFaults;
  terminalLoss: number;
  workerFaults: WorkerFault[][][];
  skews: number[];
  harness: HarnessFault[];
  restartDelayMs: [number, number];
  maxLives: number;
  deadlineMs: number;
}

export interface PlanOptions {
  /** Fault classes allowed in this run (each trial draws a subset). */
  classes?: FaultClass[];
  /** Share of trials that use the default 20 s lease instead of a short one. */
  defaultTtlShare?: number;
  /**
   * How the job reports a lost answer from the terminal: 'uncertain' throws EffectUncertain (the
   * documented way); 'fail' throws a plain error, which shows what happens to code that does not.
   */
  uncertain?: 'fail' | 'uncertain';
  /** Force the terminal mode (default: drawn, mostly non-idempotent). */
  mode?: 'non-idempotent' | 'idempotent' | 'fenced';
}

export function drawPlan(seed: number, o: PlanOptions = {}): TrialPlan {
  const r = rng(seed);
  const allowed = (o.classes ?? FAULT_CLASSES.filter((c) => c !== 'db' && c !== 'dbrestart')) as FaultClass[];
  const defaultTtl = r.chance(o.defaultTtlShare ?? 0.05);
  const ttlMs = defaultTtl ? 20_000 : r.pick([600, 900, 1200, 1500, 2000]);
  const hbMs = defaultTtl ? 10_000 : Math.max(100, Math.floor(ttlMs / r.pick([3, 4, 5])));
  const graceMs = 8_000;
  const race = r.chance(0.2);
  const workers = race ? r.int(4, 6) : r.int(2, 4);
  const steps = r.int(2, 6);
  // Work per step (the tool call itself): long enough that faults land mid-job.
  const stepMs = defaultTtl ? r.int(500, 3_000) : r.int(50, ttlMs);

  // 1 to 3 fault classes per trial, so every class is seen alone and in combination.
  const k = Math.min(allowed.length, r.weighted([
    [1, 4],
    [2, 3],
    [3, 2],
  ] as const));
  const pool = [...allowed];
  const classes: FaultClass[] = [];
  for (let i = 0; i < k; i++) classes.push(pool.splice(r.int(0, pool.length - 1), 1)[0]);
  const has = (c: FaultClass) => classes.includes(c);

  const proxy: ProxyFaults = { ...NO_FAULTS };
  if (has('net')) Object.assign(proxy, { drop: r.pick([0.01, 0.03, 0.08]), delay: r.pick([0.05, 0.15, 0.3]), maxDelayMs: Math.round(ttlMs * r.pick([0.3, 0.8, 1.5])), cut: r.pick([0.01, 0.03, 0.08]) });
  if (has('dup')) Object.assign(proxy, { duplicate: r.pick([0.02, 0.05, 0.15]), reorder: r.pick([0.02, 0.05, 0.1]), maxDelayMs: Math.max(proxy.maxDelayMs, Math.round(ttlMs * 0.5)) });

  const maxLives = 4;
  const workerFaults: WorkerFault[][][] = [];
  for (let w = 0; w < workers; w++) {
    const lives: WorkerFault[][] = [];
    for (let life = 0; life < maxLives; life++) {
      const list: WorkerFault[] = [];
      if (has('kill') && r.chance(0.35)) list.push({ at: r.pick(POINTS), step: r.int(1, steps), action: 'kill' });
      if (has('pause') && r.chance(0.35)) list.push({ at: r.pick(POINTS), step: r.int(1, steps), action: 'pause', ms: Math.round(ttlMs * r.pick([0.3, 0.9, 1.2, 2, 3])) });
      for (const f of list) if (f.at === 'after-acquire') f.step = 0;
      for (const f of list) if (f.at === 'before-complete') f.step = steps;
      lives.push(list);
    }
    workerFaults.push(lives);
  }

  const skews = Array.from({ length: workers }, () => (has('skew') ? r.int(-10_000, 10_000) : 0));

  const span = Math.max(1_500, steps * (stepMs + 150) + ttlMs * 2);
  const harness: HarnessFault[] = [];
  const at = () => r.int(200, span);
  if (has('kill')) for (let i = r.int(0, 2); i > 0; i--) harness.push({ atMs: at(), kind: 'kill', target: r.int(0, workers - 1) });
  if (has('pause')) for (let i = r.int(0, 2); i > 0; i--) harness.push({ atMs: at(), kind: 'stop', target: r.int(0, workers - 1), ms: Math.round(ttlMs * r.pick([0.5, 1.2, 2.5])) });
  if (has('net') && r.chance(0.5)) harness.push({ atMs: at(), kind: 'partition', ms: Math.round(ttlMs * r.pick([0.5, 1, 2])) });
  if (has('clock')) harness.push({ atMs: at(), kind: 'clock', ms: Math.round(ttlMs * r.pick([0.5, 1.1, 2, 5])) });
  if (has('db')) for (let i = r.int(1, 3); i > 0; i--) harness.push({ atMs: at(), kind: 'db-kill' });
  if (has('dbrestart')) harness.push({ atMs: at(), kind: 'db-restart' });
  harness.sort((a, b) => a.atMs - b.atMs);

  const scenario = race
    ? '03-race'
    : has('pause') || has('clock')
      ? '04-zombie'
      : has('unknown')
        ? '02-crash-window'
        : has('kill')
          ? '01-worker-killed'
          : 'mixed';

  return {
    seed,
    family: 'job',
    scenario,
    workers,
    steps,
    stepMs,
    ttlMs,
    hbMs,
    graceMs,
    defaultTtl,
    mode: o.mode ?? r.weighted([
      ['non-idempotent', 6],
      ['idempotent', 2],
      ['fenced', 2],
    ] as const),
    uncertain: o.uncertain ?? 'uncertain',
    classes,
    proxy,
    terminalLoss: has('unknown') ? r.pick([0.05, 0.15, 0.3]) : 0,
    workerFaults,
    skews,
    harness,
    restartDelayMs: [50, Math.max(100, Math.round(ttlMs / 2))],
    maxLives,
    deadlineMs: Math.max(30_000, ttlMs * 8 + steps * (stepMs + 2_000)),
  };
}
