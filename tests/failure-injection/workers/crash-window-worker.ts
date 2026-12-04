// Scenario 2 worker: performs an effect, then crashes AFTER it executed but BEFORE the
// outcome is recorded (the worst window for side effects).
import { crash, env, FAST_LEASE, say, workerClient } from './common.js';

const hn = workerClient();
const run = await hn.startRun({ runId: env('RUN_ID'), lease: FAST_LEASE });
say(`RUN_STARTED ${run.id}`);
run.faults.afterExecute = () => {
  say('EXECUTED_NOW_CRASHING');
  crash();
};
if (env('MODE') === 'http') {
  await run.httpEffect('charge-card', { url: env('PAYMENTS_URL'), body: { amount: 4200, currency: 'usd' }, idempotencyKey: 'order-42' });
} else {
  // Keys are unique per project: include the run id so several runs (e.g. one per provider) can share a control plane.
  await run.writeFile('report.txt', 'quarterly numbers', { idempotencyKey: `${run.id}:write-report` });
}
say('UNREACHABLE');
