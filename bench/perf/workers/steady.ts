/**
 * A worker for the recovery and false-takeover measurements.
 *
 *   MODE=active   start the run and keep doing small effects (one every 100 ms) until killed
 *   MODE=standby  try to take the run over every 50 ms; once it has it, do one effect, print
 *                 FIRST_EFFECT <t> (shared monotonic clock), complete the run and exit
 *   MODE=healthy  start its own run and do small effects for HEALTHY_MS; print LOST <t> every time
 *                 the lease is lost (a healthy worker should never lose it), then exit
 *
 * Env: HENNESEY_URL, HENNESEY_API_KEY, RUN_ID, SANDBOX_ID, SANDBOX_ROOT, TTL_MS, HB_MS.
 */
import { LocalAdapter } from '@hennesey/adapters';
import { Hennesey, isHenneseyError } from 'hennesey';

const env = (k: string, d?: string) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};
const now = () => performance.timeOrigin + performance.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (s: string) => process.stdout.write(`${s}\n`);

const MODE = env('MODE');
const RUN_ID = env('RUN_ID');
const lease = { ttlMs: Number(env('TTL_MS')), heartbeatIntervalMs: Number(env('HB_MS')), transferGracePeriodMs: 8_000 };
const hn = new Hennesey({ url: env('HENNESEY_URL'), apiKey: env('HENNESEY_API_KEY'), config: false, adapter: new LocalAdapter({ root: env('SANDBOX_ROOT') }), workerId: `${MODE}-${process.pid}`, pollIntervalMs: 50 });

if (MODE === 'active') {
  const run = await hn.startRun({ runId: RUN_ID, sandbox: { id: env('SANDBOX_ID'), provider: 'local' }, lease });
  say(`STARTED ${now()}`);
  for (let i = 0; ; i++) {
    await run.effect(`tick-${i}`, { i }, async () => i);
    if (i === 3) say(`STEADY ${now()}`);
    await sleep(100);
  }
}

if (MODE === 'standby') {
  for (;;) {
    try {
      const run = await hn.resumeRun(RUN_ID, { wait: false, restore: 'none' });
      say(`CLAIMED ${now()}`);
      await run.effect('after-takeover', {}, async () => 'ok');
      say(`FIRST_EFFECT ${now()}`);
      await run.complete();
      process.exit(0);
    } catch (e) {
      if (!isHenneseyError(e, 'LeaseConflict') && !isHenneseyError(e, 'LeaseNotClaimable') && !isHenneseyError(e, 'NotFound')) say(`RETRY ${(e as Error).message}`);
      await sleep(50);
    }
  }
}

if (MODE === 'healthy') {
  const until = Date.now() + Number(env('HEALTHY_MS'));
  let i = 0;
  while (Date.now() < until) {
    try {
      const run = await hn.startRun({ runId: `${RUN_ID}-${i}`, sandbox: { id: env('SANDBOX_ID'), provider: 'local' }, lease });
      while (Date.now() < until && !run.isLost) {
        await run.effect(`tick-${i++}`, {}, async () => 1);
        await sleep(200);
      }
      if (run.isLost) say(`LOST ${now()}`);
      else await run.complete();
      run.stop();
    } catch (e) {
      if (isHenneseyError(e, 'LeaseLost')) say(`LOST ${now()}`);
      else say(`RETRY ${(e as Error).message}`);
      await sleep(200);
    }
  }
  say('END');
  process.exit(0);
}
