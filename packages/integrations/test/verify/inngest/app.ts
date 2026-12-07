// Verification Inngest app: a real HTTP server using the Inngest SDK, whose step holds a Hennesey lease
// on a REAL sandbox (PROVIDER), writes a receipt into it and charges a card. With CRASH=1 the app dies
// right after the charge on the first attempt. On a retry with GO_FILE set it prints CLAIMED once it
// holds the lease and waits for GO_FILE (the suite sends its late call meanwhile).
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { createAdapter } from '@hennesey/adapters';
import { sha256Hex, type ProviderName } from '@hennesey/core';
import { Hennesey } from 'hennesey';
import { Inngest } from 'inngest';
import { serve } from 'inngest/node';
import { henneseyStep } from '../../../src/inngest.js';
import { waitForFile } from '../../../../../tests/verification/harness.js';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
const say = (s: string) => process.stdout.write(`${s}\n`);

const hn = new Hennesey({
  url: env('HENNESEY_URL'),
  apiKey: env('HENNESEY_API_KEY'),
  config: false,
  adapter: createAdapter(env('PROVIDER') as ProviderName, {}),
  workerId: process.env.WORKER_ID,
  pollIntervalMs: 200,
});

const inngest = new Inngest({ id: 'hennesey-verify' });

const checkout = inngest.createFunction(
  { id: 'verify-checkout', retries: 10, triggers: { event: 'verify/checkout' } },
  async ({ event, step, runId, attempt }) => {
    const out = await henneseyStep(
      hn,
      { step, runId },
      'charge',
      async ({ run, effect, httpEffect }) => {
        say(`STEP_START attempt=${attempt} run=${runId} sandbox=${run.sandbox.id} provider=${run.sandbox.provider}`);
        say(`FENCE ${JSON.stringify(run.fence)}`);
        if (attempt > 0 && process.env.GO_FILE) {
          say('CLAIMED');
          await waitForFile(process.env.GO_FILE, 120_000);
        }
        const { orderId, amount } = event.data as { orderId: string; amount: number };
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
        if (process.env.CRASH === '1' && attempt === 0) {
          run.faults.afterExecute = () => {
            say('CHARGED_NOW_CRASHING');
            process.kill(process.pid, 'SIGKILL');
          };
        }
        const res = await httpEffect<{ id: string }>('charge-card', { url: `${env('PAYMENTS_URL')}/charges`, body: { orderId, amount } });
        const back = await run.adapter.readFile(run.sandbox.id, path);
        return { chargeId: res.body.id, attempt, sandboxId: run.sandbox.id, receipt: back ? new TextDecoder().decode(back) : null };
      },
      { lease: { ttlMs: 6000, heartbeatIntervalMs: 1200, transferGracePeriodMs: 60_000 }, claimTimeoutMs: 120_000 },
    );
    say(`FUNCTION_DONE ${JSON.stringify(out)}`);
    return out;
  },
);

const handler = serve({ client: inngest, functions: [checkout] });
const server = createServer((req, res) => {
  if (req.url?.startsWith('/api/inngest')) return handler(req, res);
  res.writeHead(404).end();
});
server.listen(Number(env('APP_PORT')), '127.0.0.1', () => say('APP_READY'));
