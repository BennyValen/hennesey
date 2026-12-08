/**
 * pnpm bench:chaos: randomized fault-injection trials against the real local control plane.
 *
 *   pnpm bench:chaos                                   50 trials on PGlite (a quick local check)
 *   pnpm bench:chaos --trials 2000 --db postgres --pg-url postgres://postgres:postgres@127.0.0.1:5432/postgres
 *   pnpm bench:chaos --seeds bench/chaos/regressions.json      replay every kept failing seed
 *
 * Options: --trials N, --seed BASE (trial i uses BASE + i), --shard K/M, --concurrency C,
 * --db pglite|postgres, --pg-url URL (or --pg embedded for a local smoke), --pg-container NAME (enables the db-restart class),
 * --classes kill,pause,..., --uncertain fail|uncertain, --default-ttl-share 0.05, --out DIR.
 * Writes trials.csv, summary.json, env.json and failing/seed-N folders (full histories) to --out.
 */
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { startLocalControlPlane } from '@hennesey/local-server/node';
import { benchEnv } from '../lib/env.js';
import type { Sabotage } from '../lib/faultproxy.js';
import { createBenchPg, ensureDatabase, resetSchema } from '../lib/pg.js';
import { clopperPearson, percentile, zeroFailureUpperBound } from '../lib/stats.js';
import { drawPlan, FAULT_CLASSES, type FaultClass } from './plan.js';
import { dockerRestart, runTrial, type Slot, type TrialResult } from './trial.js';

function arg(name: string, d?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
}

const trials = Number(arg('trials', '50'));
const today = new Date();
const base = Number(arg('seed', String(today.getUTCFullYear() * 10_000 + (today.getUTCMonth() + 1) * 100 + today.getUTCDate()) + '000000'));
const [shardK, shardM] = (arg('shard', '1/1') as string).split('/').map(Number);
const concurrency = Number(arg('concurrency', '2'));
const dbKind = arg('db', 'pglite') as 'pglite' | 'postgres';
let pgUrl = arg('pg-url', process.env.BENCH_PG_URL);
const pgContainer = arg('pg-container', process.env.BENCH_PG_CONTAINER);
const out = arg('out', join('bench', 'results', 'chaos', `local-${Date.now()}`))!;
const uncertain = arg('uncertain', 'uncertain') as 'fail' | 'uncertain';
const defaultTtlShare = Number(arg('default-ttl-share', '0.05'));
const seedsFile = arg('seeds');
const sabotage = arg('sabotage', 'none') as Sabotage;
let classes = (arg('classes') ?? '').split(',').filter(Boolean) as FaultClass[];
if (!classes.length) classes = FAULT_CLASSES.filter((c) => (c !== 'db' || dbKind === 'postgres') && (c !== 'dbrestart' || !!pgContainer)) as FaultClass[];

async function makeSlot(i: number): Promise<Slot> {
  const offset = { ms: 0 };
  const clock = () => Date.now() + offset.ms;
  if (dbKind === 'pglite') {
    const cp = await startLocalControlPlane({ dataDir: null, clock });
    return { cp, offset };
  }
  if (!pgUrl) throw new Error('--db postgres needs --pg-url (or BENCH_PG_URL)');
  const url = await ensureDatabase(pgUrl, `chaos_${i}`);
  await resetSchema(url);
  const app = `hennesey-chaos-${i}`;
  const db = createBenchPg(url, { max: 8, applicationName: app });
  const cp = await startLocalControlPlane({ db, clock });
  const admin = createBenchPg(pgUrl, { max: 1, applicationName: `hennesey-chaos-admin-${i}` });
  return {
    cp,
    offset,
    killDbConnections: async () => {
      const rows = await admin.sql`select pg_terminate_backend(pid) as k from pg_stat_activity where application_name = ${app}`;
      return rows.length;
    },
    restartDb: pgContainer ? () => dockerRestart(pgContainer) : undefined,
  };
}

async function main() {
  mkdirSync(join(out, 'failing'), { recursive: true });
  let seeds: number[];
  if (seedsFile) {
    seeds = (JSON.parse(readFileSync(seedsFile, 'utf8')) as Array<{ seed: number }>).map((s) => s.seed);
  } else {
    const all = Array.from({ length: trials }, (_, i) => base + i);
    seeds = all.filter((_, i) => i % shardM === shardK - 1);
  }
  let stopPg: (() => Promise<void>) | null = null;
  if (dbKind === 'postgres' && !pgUrl && arg('pg') === 'embedded') {
    const { startEmbeddedPg } = await import('../lib/embedded-pg.js');
    const { tmpdir } = await import('node:os');
    const pg = await startEmbeddedPg(join(tmpdir(), `hn-chaos-pg-${Date.now()}`));
    pgUrl = pg.url;
    stopPg = pg.stop;
  }
  const env = await benchEnv();
  writeFileSync(join(out, 'env.json'), JSON.stringify({ ...env, db: dbKind, concurrency, classes, uncertain, sabotage, default_ttl_share: defaultTtlShare, seeds: seedsFile ? seedsFile : `${base}+i, shard ${shardK}/${shardM}` }, null, 2));
  const csv = join(out, 'trials.csv');
  writeFileSync(csv, 'seed,scenario,classes,mode,default_ttl,ok,completed,linearizable,violations,invariants,known_limits,duration_ms,epochs,workers_spawned,unknown_resolved,flagged_unknown,lease_ops,faults\n');
  console.log(`chaos: ${seeds.length} trials, ${dbKind}, concurrency ${concurrency}, classes ${classes.join(',')}, out ${out}`);

  const slots = await Promise.all(Array.from({ length: concurrency }, (_, i) => makeSlot(i)));
  const results: TrialResult[] = [];
  let next = 0;
  const t0 = Date.now();
  await Promise.all(
    slots.map(async (slot) => {
      while (next < seeds.length) {
        const seed = seeds[next++];
        const plan = drawPlan(seed, { classes, uncertain, defaultTtlShare });
        let res: TrialResult;
        try {
          res = await runTrial(plan, slot, { keepDir: join(out, 'failing'), sabotage });
        } catch (e) {
          res = { seed, scenario: plan.scenario, classes: plan.classes, mode: plan.mode, defaultTtl: plan.defaultTtl, ok: false, completed: false, linearizable: 'inconclusive', violations: [], knownLimits: [], durationMs: 0, faults: {}, epochs: 0, workersSpawned: 0, unknownResolved: 0, flaggedUnknown: 0, leaseOps: 0, error: String((e as Error).stack ?? e) };
        }
        results.push(res);
        // One JSON line per trial (details trimmed), so shards can be merged into one summary (merge.ts).
        appendFileSync(join(out, 'results.jsonl'), JSON.stringify({ ...res, violations: res.violations.map((v) => ({ invariant: v.invariant, message: v.message })), knownLimits: res.knownLimits.map((k) => ({ kind: k.kind, message: k.message })) }) + '\n');
        const inv = [...new Set(res.violations.map((v) => v.invariant))].join('|');
        appendFileSync(
          csv,
          [res.seed, res.scenario, res.classes.join('|'), res.mode, res.defaultTtl, res.ok, res.completed, res.linearizable, res.violations.length, inv, res.knownLimits.length, res.durationMs, res.epochs, res.workersSpawned, res.unknownResolved, res.flaggedUnknown, res.leaseOps, JSON.stringify(res.faults).replace(/,/g, ';')].join(',') + '\n',
        );
        if (!res.ok) console.log(`  seed ${seed} (${res.scenario}; ${res.classes.join('+')}): ${res.error ? 'ERROR ' + res.error.split('\n')[0] : res.violations.map((v) => `[${v.invariant}] ${v.message}`).slice(0, 3).join(' | ')}`);
        if (results.length % 25 === 0) console.log(`  ${results.length}/${seeds.length} trials, ${results.filter((x) => !x.ok).length} with violations, ${Math.round((Date.now() - t0) / 1000)} s`);
      }
    }),
  );
  await Promise.all(slots.map((s) => s.cp.close()));
  if (stopPg) await stopPg();

  const summary = summarize(results);
  writeFileSync(join(out, 'summary.json'), JSON.stringify({ env, ...summary }, null, 2) + '\n');
  console.log(JSON.stringify(summary.headline, null, 2));
  process.exit(0);
}

export function summarize(results: TrialResult[]) {
  const n = results.length;
  const bad = results.filter((r) => r.violations.length > 0);
  const errored = results.filter((r) => r.error);
  const byInvariant: Record<string, number> = {};
  for (const r of bad) for (const i of new Set(r.violations.map((v) => v.invariant))) byInvariant[i] = (byInvariant[i] ?? 0) + 1;
  const group = (key: (r: TrialResult) => string[]) => {
    const m: Record<string, { trials: number; violations: number; not_completed: number }> = {};
    for (const r of results)
      for (const k of key(r)) {
        m[k] ??= { trials: 0, violations: 0, not_completed: 0 };
        m[k].trials++;
        if (r.violations.length) m[k].violations++;
        if (!r.completed) m[k].not_completed++;
      }
    return m;
  };
  const faults: Record<string, number> = {};
  for (const r of results) for (const [k, v] of Object.entries(r.faults)) faults[k] = (faults[k] ?? 0) + v;
  const k = bad.length;
  // The zombie window, per terminal mode: only an API that neither dedupes nor checks fences shows it.
  const limits: Record<string, { trials: number; with_zombie_window_duplicate: number; rate_95: unknown }> = {};
  for (const mode of [...new Set(results.map((r) => r.mode))]) {
    const ts = results.filter((r) => r.mode === mode);
    const z = ts.filter((r) => r.knownLimits.some((l) => l.kind === 'zombie-window')).length;
    limits[mode] = { trials: ts.length, with_zombie_window_duplicate: z, rate_95: z === 0 ? { upper: zeroFailureUpperBound(ts.length) } : { interval: clopperPearson(z, ts.length) } };
  }
  return {
    headline: {
      trials: n,
      trials_with_violations: k,
      errored: errored.length,
      not_completed_by_deadline: results.filter((r) => !r.completed).length,
      linearizable: { yes: results.filter((r) => r.linearizable === 'yes').length, no: results.filter((r) => r.linearizable === 'no').length, inconclusive: results.filter((r) => r.linearizable === 'inconclusive').length },
      failure_rate_95: k === 0 ? { upper: zeroFailureUpperBound(n), method: 'one-sided 95%, zero failures: 1 - 0.05^(1/n)' } : { interval: clopperPearson(k, n), method: 'Clopper-Pearson exact 95%' },
    },
    known_limits_by_terminal_mode: limits,
    by_invariant: byInvariant,
    by_scenario: group((r) => [r.scenario]),
    by_fault_class: group((r) => r.classes),
    by_mode: group((r) => [r.mode]),
    default_ttl: group((r) => [r.defaultTtl ? 'default 20 s' : 'short']),
    faults_applied: faults,
    lease_ops_checked: results.reduce((a, r) => a + r.leaseOps, 0),
    takeovers: results.reduce((a, r) => a + Math.max(0, r.epochs - 1), 0),
    unknown_outcomes_resolved_by_reconciler: results.reduce((a, r) => a + r.unknownResolved, 0),
    flagged_unknown: results.reduce((a, r) => a + r.flaggedUnknown, 0),
    duration_ms: { p50: percentile(results.map((r) => r.durationMs), 50), p95: percentile(results.map((r) => r.durationMs), 95) },
    failing_seeds: bad.map((r) => ({ seed: r.seed, scenario: r.scenario, classes: r.classes, invariants: [...new Set(r.violations.map((v) => v.invariant))], first: r.violations[0]?.message })),
  };
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('bench/chaos/run.ts')) await main();
