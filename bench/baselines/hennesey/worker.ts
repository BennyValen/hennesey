/**
 * Hennesey running the same job as the baselines, written the documented way: each charge and each
 * sandbox write is an effect in the intent journal (fenced by the lease at the control plane), a lost
 * terminal answer throws EffectUncertain, and in lookup mode a 'card' reconciler asks the terminal
 * after a crash. In 'none' mode there is no reconciler: an unknown charge is flagged to a human.
 *
 * Env: HENNESEY_URL, HENNESEY_API_KEY, SANDBOX_ID, SANDBOX_ROOT, plus the common ones.
 */
import { LocalAdapter } from '@hennesey/adapters';
import { EffectUncertain, Hennesey, isHenneseyError, type Run } from 'hennesey';
import { cfg, charge, chargeExists, chargeRef, env, now, point, say, sleep, write, type Uncertain } from '../common.js';

const lease = { ttlMs: cfg.ttlMs, heartbeatIntervalMs: cfg.hbMs, transferGracePeriodMs: 8_000 };
// The sandbox itself is the shared sink (common.ts); the local adapter only holds the run's sandbox record.
const hn = new Hennesey({ url: env('HENNESEY_URL'), apiKey: env('HENNESEY_API_KEY'), config: false, adapter: new LocalAdapter({ root: env('SANDBOX_ROOT') }), workerId: cfg.worker, pollIntervalMs: 50 });

const stepOf = (key: string | null) => Number(String(key).split(':').pop());
if (cfg.mode === 'lookup') {
  // Ask the API whether the charge exists.
  hn.registerReconciler('card', async (entry) => {
    const found = await chargeExists(stepOf(entry.idempotency_key));
    return found ? { result: 'happened', outcome: found } : { result: 'not_happened' };
  });
} else if (cfg.mode === 'idempotent') {
  // The API dedupes by key: re-sending with the same key is safe and returns the original charge
  // (what the built-in http reconciler does for httpEffect).
  hn.registerReconciler('card', async (entry) => ({ result: 'happened', outcome: await charge(stepOf(entry.idempotency_key), null) }));
}
// 'none': no way to tell, so no reconciler; an unknown charge goes to a human.

async function job(run: Run): Promise<void> {
  for (let i = 1; i <= cfg.steps; i++) {
    point('before-step', i); // before the fenced intent
    await run.effect(
      `charge-${i}`,
      { ref: chargeRef(i) },
      async () => {
        point('before-charge', i);
        try {
          // The same rule as every other implementation here: look up first when the API allows it.
          const existing = cfg.mode === 'lookup' ? await chargeExists(i) : null;
          if (existing) {
            point('after-charge', i);
            return existing;
          }
          const out = await charge(i, run.fence.version);
          point('after-charge', i);
          return out;
        } catch (e) {
          if ((e as Uncertain).uncertain) throw new EffectUncertain((e as Error).message);
          throw e;
        }
      },
      { effectType: 'card', idempotencyKey: chargeRef(i) },
    );
    await sleep(cfg.stepMs);
    await run.effect(
      `write-${i}`,
      { path: `step-${i}.txt` },
      async () => {
        point('before-write', i);
        await write(i, run.fence.version);
        point('after-write', i);
        return { ok: true };
      },
      { effectType: 'fs.write', idempotencyKey: `${cfg.job}:write:${i}` },
    );
  }
  await run.complete();
}

for (;;) {
  try {
    const view = (await hn.getRun(cfg.job).catch(() => null)) as { run?: { status: string } } | null;
    if (view?.run?.status === 'completed') {
      say('DONE');
      process.exit(0);
    }
    let run: Run;
    try {
      run = view?.run ? await hn.resumeRun(cfg.job, { wait: false, restore: 'none' }) : await hn.startRun({ runId: cfg.job, sandbox: { id: env('SANDBOX_ID'), provider: 'local' }, lease });
    } catch (e) {
      if (isHenneseyError(e, 'LeaseConflict') || isHenneseyError(e, 'LeaseNotClaimable')) {
        await sleep(100);
        continue;
      }
      throw e;
    }
    say(`OWNER ${run.fence.version} ${now()}`);
    try {
      await job(run);
      say('DONE');
      process.exit(0);
    } finally {
      run.stop();
    }
  } catch (e) {
    if (isHenneseyError(e, 'LeaseLost')) say('LOST');
    else if (isHenneseyError(e, 'OutcomeUnknown')) {
      // No way to tell whether the charge happened: a human was asked. Do not guess.
      say(`NEEDS_HUMAN ${(e as Error).message}`);
      process.exit(4);
    } else say(`RETRY ${(e as Error).message}`);
    await sleep(100);
  }
}
