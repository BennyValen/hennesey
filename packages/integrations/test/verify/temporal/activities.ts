// Verification activities: henneseyActivity on a REAL sandbox (PROVIDER = e2b | fly | daytona | docker).
// The activity writes a receipt into the sandbox and charges a card. On attempt 1 (CRASH=1) the worker
// dies right after the charge, before recording it. On a retry with GO_FILE set, the worker prints
// CLAIMED once it holds the lease and waits for GO_FILE, so the suite can send a late call meanwhile.
import { appendFileSync } from 'node:fs';
import { createAdapter } from '@hennesey/adapters';
import { sha256Hex, type ProviderName } from '@hennesey/core';
import { Hennesey } from 'hennesey';
import { henneseyActivity } from '../../../src/temporal.js';
import { waitForFile } from '../../../../../tests/verification/harness.js';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
const say = (s: string) => process.stdout.write(`${s}\n`);

export const hn = new Hennesey({
  url: env('HENNESEY_URL'),
  apiKey: env('HENNESEY_API_KEY'),
  config: false,
  adapter: createAdapter(env('PROVIDER') as ProviderName, {}),
  workerId: process.env.WORKER_ID,
  pollIntervalMs: 200,
});

export const checkout = henneseyActivity(
  hn,
  async ({ run, info, effect, httpEffect }, orderId: string, amount: number) => {
    say(`ACTIVITY_START attempt=${info.attempt} run=${info.workflowRunId} sandbox=${run.sandbox.id} provider=${run.sandbox.provider}`);
    say(`FENCE ${JSON.stringify(run.fence)}`);
    if (info.attempt > 1 && process.env.GO_FILE) {
      say('CLAIMED');
      await waitForFile(process.env.GO_FILE, 120_000);
    }
    const path = `${run.workspacePath}/receipt-${orderId}.txt`;
    const content = `order ${orderId}: ${amount}`;
    await effect(
      'write-receipt',
      { path, sandbox_path: path, sha256: sha256Hex(new TextEncoder().encode(content)) },
      async () => {
        appendFileSync(env('LEDGER'), 'write-receipt\n');
        await run.adapter.writeFile(run.sandbox.id, path, content);
        return { path };
      },
      { effectType: 'fs.write' },
    );
    if (process.env.CRASH === '1' && info.attempt === 1) {
      run.faults.afterExecute = () => {
        say('CHARGED_NOW_CRASHING');
        process.kill(process.pid, 'SIGKILL'); // the worker dies after the charge, before recording it
      };
    }
    const res = await httpEffect<{ id: string }>('charge-card', { url: `${env('PAYMENTS_URL')}/charges`, body: { orderId, amount } });
    const back = await run.adapter.readFile(run.sandbox.id, path);
    return { chargeId: res.body.id, attempt: info.attempt, sandboxId: run.sandbox.id, receipt: back ? new TextDecoder().decode(back) : null };
  },
  { lease: { ttlMs: 6000, heartbeatIntervalMs: 1200, transferGracePeriodMs: 60_000 }, temporalHeartbeatMs: 500, claimTimeoutMs: 120_000 },
);
