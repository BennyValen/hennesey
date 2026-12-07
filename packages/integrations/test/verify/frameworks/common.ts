// Shared by the LangGraph and OpenAI Agents verification workers: the Hennesey client on a REAL sandbox,
// the two tool bodies (write a file into the sandbox; send an invoice through a payment API) and the
// reconciler that asks the payment API whether an invoice whose outcome was lost really went out.
import { appendFileSync } from 'node:fs';
import { createAdapter } from '@hennesey/adapters';
import type { ProviderName } from '@hennesey/core';
import { Hennesey, type Run } from 'hennesey';
import { waitForFile } from '../../../../../tests/verification/harness.js';

export const env = (k: string) => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};
export const say = (s: string) => process.stdout.write(`${s}\n`);

export const ORDER = { orderId: 'o-77', amount: 4200 };
export const FILE = { name: 'invoice-o-77.txt', content: 'invoice o-77: 4200' };
export const PROMPT = 'Write the invoice file for order o-77, then send the invoice.';
export const FINAL = 'Invoice o-77 written and sent.';

export async function startOrResume(): Promise<Run> {
  const hn = new Hennesey({
    url: env('HENNESEY_URL'),
    apiKey: env('HENNESEY_API_KEY'),
    config: false,
    adapter: createAdapter(env('PROVIDER') as ProviderName, {}),
    workerId: process.env.WORKER_ID,
    pollIntervalMs: 200,
  });
  // After a crash, ask the payment API (by idempotency key) whether the invoice went out.
  hn.registerReconciler('invoice', async (entry) => {
    const r = await fetch(`${env('PAYMENTS_URL')}/charges/${encodeURIComponent(entry.idempotency_key ?? '')}`);
    if (r.status === 404) return 'not_happened';
    const c = (await r.json()) as { id: string };
    return { result: 'happened', outcome: `invoice ${ORDER.orderId} sent as ${c.id}` };
  });
  const lease = { ttlMs: 6000, heartbeatIntervalMs: 1200, transferGracePeriodMs: 60_000 };
  const run = process.env.RESUME === '1' ? await hn.resumeRun(env('RUN_ID'), { restore: 'none', timeoutMs: 120_000 }) : await hn.startRun({ runId: env('RUN_ID'), lease });
  say(`RUN ${run.id} sandbox=${run.sandbox.id} provider=${run.sandbox.provider}`);
  say(`FENCE ${JSON.stringify(run.fence)}`);
  if (process.env.RESUME === '1') {
    say(`RECONCILED ${JSON.stringify(run.resumeInfo?.recovery.reconciled.map((r) => r.result) ?? [])}`);
    if (process.env.GO_FILE) {
      say('CLAIMED');
      await waitForFile(process.env.GO_FILE, 120_000);
    }
  }
  return run;
}

/** Tool body: write a file into the run's sandbox. */
export function writeFileTool(run: Run) {
  return async ({ name, content }: { name: string; content: string }) => {
    appendFileSync(env('LEDGER'), 'write_file\n');
    await run.adapter.writeFile(run.sandbox.id, `${run.workspacePath}/${name}`, content);
    return `wrote ${name}`;
  };
}

/** Tool body: send the invoice (a charge on the payment API). With CRASH=1 the worker dies right after. */
export function sendInvoiceTool(run: Run) {
  return async ({ orderId, amount }: { orderId: string; amount: number }) => {
    appendFileSync(env('LEDGER'), 'send_invoice\n');
    const res = await fetch(`${env('PAYMENTS_URL')}/charges`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'idempotency-key': invoiceKey(run, orderId) },
      body: JSON.stringify({ orderId, amount }),
    });
    const c = (await res.json()) as { id: string };
    if (process.env.CRASH === '1') {
      run.faults.afterExecute = () => {
        say('INVOICE_SENT_NOW_CRASHING');
        process.kill(process.pid, 'SIGKILL'); // mid tool call: the invoice went out, its result was never recorded
      };
    }
    return `invoice ${orderId} sent as ${c.id}`;
  };
}

export const invoiceKey = (run: Run, orderId: string) => `${run.id}:invoice:${orderId}`;
export const fileKey = (run: Run, name: string) => `${run.id}:write:${name}`;

export async function finish(run: Run, final: string): Promise<void> {
  const back = await run.adapter.readFile(run.sandbox.id, `${run.workspacePath}/${FILE.name}`);
  say(`DONE ${JSON.stringify({ final, file: back ? new TextDecoder().decode(back) : null, sandboxId: run.sandbox.id })}`);
  await run.complete();
}
