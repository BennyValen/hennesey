// Activities for the Temporal integration test, wrapped with henneseyActivity.
import { LocalAdapter } from '@hennesey/adapters';
import { Hennesey } from 'hennesey';
import { henneseyActivity } from '../../src/temporal.js';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

export const hn = new Hennesey({
  url: env('HENNESEY_URL'),
  apiKey: env('HENNESEY_API_KEY'),
  config: false,
  adapter: new LocalAdapter({ root: env('SANDBOX_ROOT') }),
  workerId: process.env.WORKER_ID,
  pollIntervalMs: 100,
});

export const chargeCard = henneseyActivity(
  hn,
  async ({ run, info, httpEffect }, orderId: string, amount: number) => {
    process.stdout.write(`ACTIVITY_START attempt=${info.attempt} run=${info.workflowRunId}\n`);
    if (process.env.CRASH_AFTER_CHARGE === '1' && info.attempt === 1) {
      run.faults.afterExecute = () => {
        process.stdout.write('CHARGED_NOW_CRASHING\n');
        process.kill(process.pid, 'SIGKILL'); // the worker dies after the charge, before recording it
      };
    }
    const res = await httpEffect<{ id: string }>('charge-card', { url: env('PAYMENTS_URL'), body: { orderId, amount } });
    return { chargeId: res.body.id, attempt: info.attempt };
  },
  { lease: { ttlMs: 2000, heartbeatIntervalMs: 500, transferGracePeriodMs: 30_000 }, temporalHeartbeatMs: 500 },
);
