/**
 * A chaos worker: a real OS process that competes for one run and works through its job.
 *
 * The job has STEPS steps. Each step charges the card terminal once (through the intent journal, keyed
 * by the run and step) and writes a file into the sandbox (a journaled fs.write). A worker that loses
 * its lease goes back to waiting; a worker that is killed is restarted by the harness as a new "life".
 *
 * Every control-plane request is recorded in HISTORY (one JSON line when it is sent and one when it
 * returns, with a monotonic timestamp shared across processes), which the checker replays.
 *
 * In-process faults (CHAOS_FAULTS): at a named point of the protocol the worker kills itself
 * (SIGKILL) or blocks its whole event loop for some milliseconds (a GC pause or a frozen VM: no
 * heartbeats, no I/O), then carries on as if nothing happened.
 */
import { appendFileSync } from 'node:fs';
import { LocalAdapter } from '@hennesey/adapters';
import { EffectUncertain, Hennesey, isHenneseyError, type Run } from 'hennesey';
import { summarize } from '../lib/summarize.js';

const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

const W = env('WORKER_ID');
const LIFE = Number(env('LIFE', '1'));
const RUN_ID = env('RUN_ID');
const SANDBOX_ID = env('SANDBOX_ID');
const TERMINAL = env('TERMINAL_URL');
const STEPS = Number(env('STEPS', '3'));
const STEP_MS = Number(env('STEP_MS', '0'));
const HISTORY = env('HISTORY');
const DEADLINE = Number(env('DEADLINE'));
const LEASE = { ttlMs: Number(env('TTL_MS', '1500')), heartbeatIntervalMs: Number(env('HB_MS', '300')), transferGracePeriodMs: Number(env('GRACE_MS', '8000')) };
const UNCERTAIN = env('CHAOS_UNCERTAIN', 'uncertain'); // how a lost terminal answer is reported: 'uncertain' (EffectUncertain) | 'fail'

type Fault = { at: string; step: number; action: 'kill' | 'pause'; ms?: number };
const faults: Fault[] = JSON.parse(env('CHAOS_FAULTS', '[]'));
const fired = new Set<number>();

const now = () => performance.timeOrigin + performance.now();
const say = (s: string) => process.stdout.write(`${s}\n`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.max(0, ms)));
const hist = (o: Record<string, unknown>) => appendFileSync(HISTORY, JSON.stringify({ w: W, life: LIFE, ...o }) + '\n');

function point(at: string, step: number): void {
  faults.forEach((f, i) => {
    if (fired.has(i) || f.at !== at || f.step !== step) return;
    fired.add(i);
    hist({ t: 'fault', kind: f.action, at: now(), point: at, step, ms: f.ms ?? null });
    if (f.action === 'kill') process.kill(process.pid, 'SIGKILL');
    if (f.action === 'pause') {
      say(`PAUSE ${f.ms}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, f.ms ?? 1000); // blocks the event loop
    }
  });
}

// ------------------------------------------------------------------ recorded fetch

let seq = 0;

const recordedFetch: typeof fetch = async (input, init) => {
  const url = new URL(typeof input === 'string' || input instanceof URL ? String(input) : input.url);
  if (!url.pathname.startsWith('/v1/')) return fetch(input, init);
  const id = `${W}.${LIFE}.${++seq}`;
  const h = new Headers(init?.headers);
  h.set('x-chaos-op', id);
  let body: Record<string, unknown> | null;
  try {
    body = init?.body ? JSON.parse(String(init.body)) : null;
  } catch {
    body = null;
  }
  const fence = h.get('x-hennesey-lease-id') ? { lease_id: h.get('x-hennesey-lease-id'), worker: h.get('x-hennesey-worker-id'), version: Number(h.get('x-hennesey-lease-version')) } : null;
  hist({
    t: 'inv',
    id,
    m: init?.method ?? 'GET',
    p: url.pathname,
    fence,
    b: body ? { worker_id: body.worker_id ?? null, version: body.version ?? null, sandbox_id: body.sandbox_id ?? null, agent_run_id: body.agent_run_id ?? null, ttl_ms: body.ttl_ms ?? null, state: body.state ?? null } : null,
    at: now(),
  });
  try {
    const res = await fetch(input, { ...init, headers: h });
    const text = await res.clone().text();
    hist({ t: 'ret', id, s: res.status, r: summarize(res.status, text), at: now() });
    return res;
  } catch (e) {
    hist({ t: 'ret', id, err: String((e as Error).message ?? e), at: now() });
    throw e;
  }
};

// ------------------------------------------------------------------ the job

const hn = new Hennesey({ url: env('HENNESEY_URL'), apiKey: env('HENNESEY_API_KEY'), config: false, adapter: new LocalAdapter({ root: env('SANDBOX_ROOT') }), workerId: W, pollIntervalMs: 50, fetch: recordedFetch });

// After a crash, ask the terminal whether the charge for this reference exists. The lookup carries the
// new owner's fence: a fence-checking API then refuses a frozen previous owner's late request, so "not
// happened" stays true (the pattern docs/journal.md recommends for such APIs; other APIs ignore it).
hn.registerReconciler('card', async (entry, ctx) => {
  const fence = ctx.fence ? `&fence=${ctx.fence.version}` : '';
  const res = await fetch(`${TERMINAL}/charges?ref=${encodeURIComponent(entry.idempotency_key ?? '')}${fence}`);
  const { charges } = (await res.json()) as { charges: unknown[] };
  return charges.length ? { result: 'happened', outcome: charges[0], note: 'the terminal has a charge for this reference' } : { result: 'not_happened', note: 'the terminal has no charge for this reference' };
});

const chargeKey = (i: number) => `${RUN_ID}:charge:${i}`;

async function job(run: Run): Promise<void> {
  point('after-acquire', 0);
  for (let i = 1; i <= STEPS; i++) {
    point('before-charge', i);
    await run.effect(
      `charge-${i}`,
      { ref: chargeKey(i), amount: 100 * i },
      async (_p, ctx) => {
        point('in-charge', i);
        let res: Response;
        try {
          res = await fetch(`${TERMINAL}/charges`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'idempotency-key': ctx.idempotencyKey ?? chargeKey(i) },
            body: JSON.stringify({ ref: chargeKey(i), amount: 100 * i, worker: W, fence: run.fence.version }),
          });
        } catch (e) {
          // The request may or may not have reached the terminal.
          if (UNCERTAIN === 'uncertain') throw new EffectUncertain(`terminal did not answer: ${(e as Error).message}`);
          throw e;
        }
        if (!res.ok) throw new Error(`terminal said ${res.status}`);
        const out = await res.json();
        point('after-charge', i);
        return out;
      },
      { effectType: 'card', idempotencyKey: chargeKey(i) },
    );
    await sleep(STEP_MS); // the tool call's own work; heartbeats keep running
    point('before-file', i);
    await run.writeFile(`step-${i}.txt`, `step ${i} of ${RUN_ID}\n`, { idempotencyKey: `${RUN_ID}:file:${i}` });
  }
  point('before-complete', STEPS);
  await run.complete();
}

async function main() {
  say(`START ${W} life ${LIFE}`);
  let run: Run | null = null;
  while (now() < DEADLINE) {
    if (!run || run.isLost) {
      run = null;
      try {
        const view = (await hn.getRun(RUN_ID).catch((e) => (isHenneseyError(e, 'NotFound') ? null : Promise.reject(e)))) as { run: { status: string } } | null;
        if (view?.run.status === 'completed') {
          say('DONE');
          process.exit(0);
        }
        run = view ? await hn.resumeRun(RUN_ID, { wait: false, restore: 'none' }) : await hn.startRun({ runId: RUN_ID, sandbox: { id: SANDBOX_ID, provider: 'local' }, lease: LEASE });
        say(`OWNER ${W} version ${run.fence.version}`);
      } catch {
        await sleep(20 + Math.floor(Math.random() * 120));
        continue;
      }
    }
    try {
      await job(run);
      say('DONE');
      process.exit(0);
    } catch (e) {
      if (isHenneseyError(e, 'LeaseLost')) {
        say(`LOST ${W}`);
        run.stop();
        run = null;
      } else {
        say(`RETRY ${W}: ${(e as Error).name}: ${(e as Error).message.slice(0, 160)}`);
        await sleep(20 + Math.floor(Math.random() * 80));
      }
    }
  }
  say('DEADLINE');
  process.exit(3);
}

main().catch((e) => {
  say(`FATAL ${(e as Error).stack ?? e}`);
  process.exit(2);
});
