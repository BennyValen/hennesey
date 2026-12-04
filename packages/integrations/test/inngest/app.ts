// An Inngest app (real HTTP server using the Inngest SDK) whose step is wrapped with henneseyStep.
import { createServer } from 'node:http';
import { LocalAdapter } from '@hennesey/adapters';
import { Hennesey } from 'hennesey';
import { Inngest } from 'inngest';
import { serve } from 'inngest/node';
import { henneseyStep } from '../../src/inngest.js';

const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

const hn = new Hennesey({
  url: env('HENNESEY_URL'),
  apiKey: env('HENNESEY_API_KEY'),
  config: false,
  adapter: new LocalAdapter({ root: env('SANDBOX_ROOT') }),
  workerId: process.env.WORKER_ID,
  pollIntervalMs: 100,
});

const inngest = new Inngest({ id: 'hennesey-inngest-test' });

const checkout = inngest.createFunction(
  { id: 'checkout', retries: 10, triggers: { event: 'shop/checkout' } },
  async ({ event, step, runId, attempt }) => {
    const charge = await henneseyStep(
      hn,
      { step, runId },
      'charge',
      async ({ run, httpEffect }) => {
        process.stdout.write(`STEP_START attempt=${attempt} run=${runId}\n`);
        if (process.env.CRASH_ON_FIRST === '1' && attempt === 0) {
          run.faults.afterExecute = () => {
            process.stdout.write('CHARGED_NOW_CRASHING\n');
            process.kill(process.pid, 'SIGKILL');
          };
        }
        const res = await httpEffect<{ id: string }>('charge-card', { url: env('PAYMENTS_URL'), body: event.data });
        return { chargeId: res.body.id, attempt };
      },
      { lease: { ttlMs: 2000, heartbeatIntervalMs: 500, transferGracePeriodMs: 30_000 } },
    );
    process.stdout.write(`FUNCTION_DONE ${JSON.stringify(charge)}\n`);
    return charge;
  },
);

const handler = serve({ client: inngest, functions: [checkout] });
const server = createServer((req, res) => {
  if (req.url?.startsWith('/api/inngest')) return handler(req, res);
  res.writeHead(404).end();
});
server.listen(Number(env('APP_PORT')), '127.0.0.1', () => process.stdout.write('APP_READY\n'));
