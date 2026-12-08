/**
 * What every baseline worker shares: configuration from the environment, the fault points, and the
 * two actions of each step (charge the card terminal, write a file into the sandbox sink).
 *
 * The job has STEPS steps; step i = charge(i), then STEP_MS of tool work, then write(i). Each worker
 * prints one line per event (OWNER, ACT, LOST, DONE, PAUSE) so the harness can follow it, but the
 * results are read from the terminal's log and the sink, never from what workers say.
 *
 * Terminal modes (TERMINAL_MODE):
 *   idempotent  the API dedupes by Idempotency-Key; every implementation sends one
 *   lookup      every POST charges, but GET /charges?ref= says whether a charge exists; the
 *               baselines look before every charge (the careful pattern), Hennesey looks only
 *               when an outcome is unknown (its reconciler)
 *   none        every POST charges and there is no way to ask (email, SMS, many internal APIs)
 */
export const env = (k: string, d?: string): string => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};

export type TerminalMode = 'idempotent' | 'lookup' | 'none';
/**
 * before-step:   before the implementation's own safety check for this step (lease check, fenced intent)
 * before-charge: after that check, right before the side effect (the window every lease has)
 * after-charge:  the charge happened, nothing recorded yet (the crash window)
 */
export type Point = 'before-step' | 'before-charge' | 'after-charge' | 'before-write' | 'after-write';
export interface Fault {
  at: Point;
  step: number;
  action: 'kill' | 'pause';
  ms?: number;
}

export const cfg = {
  worker: env('WORKER_ID'),
  job: env('JOB_ID'),
  steps: Number(env('STEPS', '4')),
  stepMs: Number(env('STEP_MS', '100')),
  terminal: env('TERMINAL_URL'),
  sink: env('SINK_URL'),
  mode: env('TERMINAL_MODE', 'idempotent') as TerminalMode,
  ttlMs: Number(env('TTL_MS', '2000')),
  hbMs: Number(env('HB_MS', '500')),
  fault: JSON.parse(env('FAULT', 'null')) as Fault | null,
};

export const now = () => performance.timeOrigin + performance.now();
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
export const say = (line: string) => process.stdout.write(`${line}\n`);

let fired = false;
/** Fire this worker's fault if it is due here: kill itself, or block its whole event loop. */
export function point(at: Point, step: number): void {
  const f = cfg.fault;
  if (!f || fired || f.at !== at || f.step !== step) return;
  fired = true;
  say(`FAULT ${f.action} ${at} ${step} ${now()}`);
  if (f.action === 'kill') process.kill(process.pid, 'SIGKILL');
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, f.ms ?? 1000); // no heartbeats, no I/O
  say(`RESUMED ${now()}`);
}

export const chargeRef = (i: number) => `${cfg.job}:charge:${i}`;

/** A thrown error that means "the request may or may not have happened". */
export class Uncertain extends Error {
  readonly uncertain = true;
}

/** Does the terminal already have a charge for step i? (only in lookup mode) */
export async function chargeExists(i: number): Promise<{ id: string } | null> {
  const res = await fetch(`${cfg.terminal}/charges?ref=${encodeURIComponent(chargeRef(i))}`);
  const { charges } = (await res.json()) as { charges: Array<{ id: string }> };
  return charges[0] ?? null;
}

/** Charge step i. A lost answer throws Uncertain. */
export async function charge(i: number, token: number | null): Promise<{ id: string }> {
  let res: Response;
  try {
    res = await fetch(`${cfg.terminal}/charges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': chargeRef(i) },
      body: JSON.stringify({ ref: chargeRef(i), amount: 100 * i, worker: cfg.worker, fence: token }),
    });
  } catch (e) {
    throw new Uncertain(`terminal did not answer: ${(e as Error).message}`);
  }
  if (!res.ok) throw new Error(`terminal said ${res.status}`);
  say(`ACT charge ${i}`);
  return (await res.json()) as { id: string };
}

export class StaleToken extends Error {}

/** Write step i's file into the sandbox sink. A fenced sink refuses a stale token (StaleToken). */
export async function write(i: number, token: number | null): Promise<void> {
  const res = await fetch(`${cfg.sink}/write`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ job: cfg.job, path: `step-${i}.txt`, worker: cfg.worker, token }),
  });
  if (res.status === 409) throw new StaleToken('the sink refused a stale token');
  if (!res.ok) throw new Error(`sink said ${res.status}`);
  say(`ACT write ${i}`);
}

export class Lost extends Error {}

/**
 * A lease the baseline implements itself. Tokens increase with every new holder.
 * `record(token, k)` stores "k actions done" only if the token still holds the lease.
 */
export interface HandRolledLease {
  acquire(): Promise<number | null>;
  renew(token: number): Promise<boolean>;
  check(token: number): Promise<boolean>;
  progress(): Promise<number>;
  record(token: number, k: number): Promise<boolean>;
  finish(token: number): Promise<void>;
  isFinished(): Promise<boolean>;
  close(): Promise<void>;
}

/**
 * The job loop for the hand-rolled baselines, written the way a careful team would: heartbeat the
 * lease, check it before every action, keep progress next to the lease (updated only while the token
 * holds), look up before charging when the API allows it, and go back to waiting on loss.
 */
export async function runHandRolled(lease: HandRolledLease, o: { fencedSink: boolean; pollMs?: number; lookup?: boolean } = { fencedSink: false }): Promise<never> {
  const lookup = (o.lookup ?? true) && cfg.mode === 'lookup';
  const total = cfg.steps * 2; // action a: even = charge(a/2+1), odd = write((a-1)/2+1)
  for (;;) {
    try {
      if (await lease.isFinished()) {
        say('DONE');
        await lease.close();
        process.exit(0);
      }
      const token = await lease.acquire();
      if (token === null) {
        await sleep(o.pollMs ?? 100);
        continue;
      }
      say(`OWNER ${token}`);
      let lost = false;
      const hb = setInterval(() => {
        lease.renew(token).then(
          (ok) => (lost ||= !ok),
          () => undefined,
        );
      }, cfg.hbMs);
      try {
        for (let a = await lease.progress(); a < total; a++) {
          const i = Math.floor(a / 2) + 1;
          if (a % 2 === 0) point('before-step', i);
          if (lost || !(await lease.check(token))) throw new Lost();
          if (a % 2 === 0) {
            point('before-charge', i);
            const existing = lookup ? await chargeExists(i) : null;
            if (!existing) await charge(i, o.fencedSink ? token : null);
            point('after-charge', i);
          } else {
            point('before-write', i);
            await write(i, o.fencedSink ? token : null);
            point('after-write', i);
          }
          if (!(await lease.record(token, a + 1))) throw new Lost();
          if (a % 2 === 0) await sleep(cfg.stepMs);
        }
        await lease.finish(token);
        say('DONE');
        await lease.close();
        process.exit(0);
      } finally {
        clearInterval(hb);
      }
    } catch (e) {
      if (e instanceof Lost || e instanceof StaleToken) say('LOST');
      else say(`RETRY ${(e as Error).message}`);
      await sleep(o.pollMs ?? 100);
    }
  }
}
