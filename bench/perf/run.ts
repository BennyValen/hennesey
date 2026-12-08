/**
 * pnpm bench:perf: latency, throughput, overhead, recovery and soak.
 *
 *   pnpm bench:perf --smoke --pg embedded                     everything, tiny counts, local
 *   pnpm bench:perf --suites leases,hot,capacity --pg-url $BENCH_PG_URL --reps 5      (CI, Linux)
 *   HENNESEY_URL=https://... HENNESEY_API_KEY=hk_... BENCH_REGION=us-east pnpm bench:perf --target hosted --suites rtt,journal,e2e
 *
 * Suites: rtt, leases, hot, capacity (k6), journal, e2e, recovery, false-takeovers, soak (SDK).
 * k6 suites run only if the `k6` binary is on PATH (CI installs it); otherwise they are skipped and
 * the reason is written to the results. Writes env.json, <suite>.json and summary.json to --out.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { benchEnv } from '../lib/env.js';
import { percentile } from '../lib/stats.js';
import { endToEnd, falseTakeovers, journalOverhead, recovery, rtt, soak, type Target } from './sdk.js';
import { startPerfServer } from './serve.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function arg(name: string, d?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : d;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

const smoke = flag('smoke');
const ALL = ['rtt', 'leases', 'hot', 'capacity', 'journal', 'e2e', 'recovery', 'false-takeovers'];
const suites = (arg('suites') ?? ALL.join(',')).split(',');
const reps = Number(arg('reps', smoke ? '1' : '5'));
const out = resolve(arg('out', join('bench', 'results', 'perf', `local-${Date.now()}`))!);
const target = arg('target', 'local') as 'local' | 'hosted';

function k6Available(): Promise<boolean> {
  return new Promise((r) => {
    const c = spawn('k6', ['version'], { stdio: 'ignore', windowsHide: true });
    c.on('error', () => r(false));
    c.on('exit', (code) => r(code === 0));
  });
}

async function k6(script: string, env: Record<string, string | number>, file: string): Promise<Record<string, unknown>> {
  const args = ['run', '--quiet', '--no-color'];
  for (const [k, v] of Object.entries({ ...env, OUT: file })) args.push('-e', `${k}=${v}`);
  args.push(join(HERE, 'k6', script));
  await new Promise<void>((res, rej) => {
    const c = spawn('k6', args, { stdio: ['ignore', 'ignore', 'inherit'], windowsHide: true });
    c.on('error', rej);
    c.on('exit', (code) => (code === 0 || existsSync(file) ? res() : rej(new Error(`k6 ${script} exited ${code}`))));
  });
  return JSON.parse(readFileSync(file, 'utf8'));
}

/** Median of the per-repetition p99s, and their range: with 5 repetitions, the honest summary. */
function acrossReps(runs: Array<Record<string, unknown>>, path: (r: Record<string, unknown>) => number | null | undefined) {
  const xs = runs.map(path).filter((x): x is number => typeof x === 'number');
  if (!xs.length) return null;
  return { median: Math.round(percentile(xs, 50) * 10) / 10, min: Math.round(Math.min(...xs) * 10) / 10, max: Math.round(Math.max(...xs) * 10) / 10, reps: xs.length };
}

async function main() {
  mkdirSync(out, { recursive: true });
  let t: Target;
  let close = async () => undefined as void;
  let pgUrl: string | undefined;
  if (target === 'hosted') {
    const url = process.env.HENNESEY_URL;
    const apiKey = process.env.HENNESEY_API_KEY;
    if (!url || !apiKey) throw new Error('--target hosted needs HENNESEY_URL and HENNESEY_API_KEY');
    t = { url: url.replace(/\/$/, ''), apiKey };
  } else {
    const s = await startPerfServer({ port: 0, pgUrl: arg('pg-url', process.env.BENCH_PG_URL), embedded: arg('pg') === 'embedded', pool: Number(arg('pool', '20')) });
    t = { url: s.cp.url, apiKey: s.cp.apiKey };
    close = s.close;
    pgUrl = s.pgUrl;
  }
  const env = await benchEnv();
  const hasK6 = await k6Available();
  writeFileSync(join(out, 'env.json'), JSON.stringify({ ...env, target, target_url: target === 'hosted' ? t.url : 'local control plane on Postgres', smoke, reps, suites, k6: hasK6 }, null, 2));
  const summary: Record<string, unknown> = { env, target, smoke };
  const save = (name: string, v: unknown) => {
    writeFileSync(join(out, `${name}.json`), JSON.stringify(v, null, 2) + '\n');
    summary[name] = v;
    console.log(`${name}: done`);
  };
  const dur = smoke ? { WARMUP: 3, DURATION: 10 } : { WARMUP: 30, DURATION: 180 };

  for (const suite of suites) {
    console.log(`suite ${suite}...`);
    if (suite === 'rtt') save('rtt', await rtt(t, smoke ? 20 : 200));
    if (['leases', 'hot', 'capacity'].includes(suite) && !hasK6) {
      save(suite, { skipped: 'k6 is not installed here; CI runs this suite (grafana/setup-k6-action)' });
      continue;
    }
    if (suite === 'leases') {
      const levels = smoke ? [10, 100] : [10, 100, 1_000, 10_000];
      const res: Record<string, unknown> = {};
      for (const active of levels) {
        const runs: Array<Record<string, unknown>> = [];
        for (let r = 0; r < reps; r++) runs.push(await k6('leases.js', { BASE: t.url, KEY: t.apiKey, ACTIVE: active, MEASURE_RATE: 20, RUN_TAG: `l${active}r${r}${Date.now()}`, ...dur }, join(out, `leases-${active}-rep${r}.json`)));
        const lat = (op: string) => (x: Record<string, unknown>) => ((x.latency_ms as Record<string, { p99: number } | null>)[op]?.p99 ?? null);
        res[`${active}`] = {
          active_leases: active,
          reps: runs,
          p99_ms_across_reps: { acquire: acrossReps(runs, lat('acquire')), heartbeat: acrossReps(runs, lat('heartbeat')), release: acrossReps(runs, lat('release')), claim: acrossReps(runs, lat('claim')), background_heartbeat: acrossReps(runs, lat('background_heartbeat')) },
          error_rate_across_reps: acrossReps(runs, (x) => x.error_rate as number),
        };
      }
      save('leases', res);
    }
    if (suite === 'hot') {
      const runs: Array<Record<string, unknown>> = [];
      for (let r = 0; r < reps; r++) runs.push(await k6('hot.js', { BASE: t.url, KEY: t.apiKey, CONTENDERS: smoke ? 100 : 1_000, ...dur }, join(out, `hot-rep${r}.json`)));
      save('hot', { reps: runs, wrong_winners_total: runs.reduce((a, x) => a + Number(x.wrong_winners), 0), conflict_p99_across_reps: acrossReps(runs, (x) => (x.latency_ms as Record<string, { p99: number } | null>).conflict?.p99) });
    }
    if (suite === 'capacity') {
      // Step the measured rate up at 1,000 active leases until p99 > 50 ms or errors > 0.1 %.
      const steps = smoke ? [20, 40] : [50, 100, 200, 400, 800, 1_600, 3_200];
      const rows: Array<Record<string, unknown>> = [];
      let knee: number | null = null;
      for (const rate of steps) {
        const x = await k6('leases.js', { BASE: t.url, KEY: t.apiKey, ACTIVE: smoke ? 100 : 1_000, MEASURE_RATE: rate, RUN_TAG: `cap${rate}${Date.now()}`, WARMUP: smoke ? 3 : 20, DURATION: smoke ? 8 : 60 }, join(out, `capacity-${rate}.json`));
        const lat = x.latency_ms as Record<string, { p99: number } | null>;
        const worst = Math.max(...['acquire', 'heartbeat', 'release'].map((k) => lat[k]?.p99 ?? Infinity));
        const opsPerS = Math.round(((x.ops_ok as number) + (x.ops_error as number)) / (smoke ? 8 : 60));
        rows.push({ measured_rate: rate, total_ops_per_s: opsPerS, worst_p99_ms: worst, error_rate: x.error_rate, dropped_iterations: x.dropped_iterations });
        if (worst > 50 || (x.error_rate as number) > 0.001) {
          knee = rate;
          break;
        }
      }
      save('capacity', { active_leases: smoke ? 100 : 1_000, rows, first_rate_over_goal: knee, goal: 'p99 <= 50 ms and error rate <= 0.1 %' });
    }
    if (suite === 'journal') save('journal', await journalOverhead(t, smoke ? { durations: [500, 2_000], reps: () => 3 } : {}));
    if (suite === 'e2e') save('e2e', await endToEnd(t, smoke ? { reps: 1 } : {}));
    if (suite === 'recovery') save('recovery', await recovery(t, smoke ? { ttls: [1_500, 5_000], trials: () => 2 } : {}));
    if (suite === 'false-takeovers') save('false_takeovers', await falseTakeovers(t, smoke ? { ttls: [1_500], workers: 4, minutes: 0.5 } : {}));
    if (suite === 'soak') {
      const minutes = Number(arg('minutes', smoke ? '1' : '360'));
      let dbSize: (() => Promise<number>) | undefined;
      if (pgUrl) {
        const { default: postgres } = await import('postgres');
        const sql = postgres(pgUrl, { max: 1, onnotice: () => undefined });
        dbSize = async () => Number((await sql`select pg_database_size(current_database()) as b`)[0].b);
      }
      await soak(t, { minutes, leases: smoke ? 50 : 1_000, windowS: smoke ? 20 : 300, out: join(out, 'soak.jsonl'), dbSize });
      summary.soak = { minutes, windows: join(out, 'soak.jsonl') };
    }
  }
  writeFileSync(join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n');
  await close();
  console.log(`results in ${out}`);
  process.exit(0);
}

if (process.argv[1]?.replace(/\\/g, '/').endsWith('bench/perf/run.ts')) await main();
