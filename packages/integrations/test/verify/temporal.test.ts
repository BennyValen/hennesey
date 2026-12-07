/**
 * Verification: Temporal + a real sandbox (default E2B; VERIFY_PAIR_TEMPORAL=<sandbox> to change).
 * A real Temporal worker runs a workflow whose Activity holds a Hennesey lease on the sandbox, writes
 * a receipt into it and charges a card; the worker is killed (SIGKILL) right after the charge.
 * Temporal retries the Activity on a second worker, which claims the lease. Runs against the
 * Temporal dev server, and also against Temporal Cloud when TEMPORAL_CLOUD_ADDRESS,
 * TEMPORAL_CLOUD_NAMESPACE and TEMPORAL_CLOUD_API_KEY are set.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey } from 'hennesey';
import { spawnWorker } from '../../../../tests/failure-injection/helpers.js';
import { fenceFrom, lateCall, log, meta, pairingFor, requested, sandboxBlocker, SANDBOXES, startPayments, sweepSandboxes } from '../../../../tests/verification/harness.js';

const SLOW = 600_000;
const WORKER = fileURLToPath(new URL('./temporal/worker.ts', import.meta.url));
const pair = pairingFor('temporal');
const sandbox = SANDBOXES[pair];

type Result = { chargeId: string; attempt: number; sandboxId: string; receipt: string | null };
type Target = { label: string; address: () => string; namespace: string; apiKey?: string; client: () => Client };
let env: TestWorkflowEnvironment | undefined;
const targets: Target[] = [
  { label: 'Temporal dev server', address: () => env!.connection.options.address as string, namespace: 'default', client: () => env!.client },
];
const cloud = { address: process.env.TEMPORAL_CLOUD_ADDRESS, namespace: process.env.TEMPORAL_CLOUD_NAMESPACE, apiKey: process.env.TEMPORAL_CLOUD_API_KEY };
let cloudClient: Client | undefined;
if (cloud.address && cloud.namespace && cloud.apiKey) {
  targets.push({ label: 'Temporal Cloud', address: () => cloud.address!, namespace: cloud.namespace, apiKey: cloud.apiKey, client: () => cloudClient! });
}

describe.skipIf(!requested('temporal'))('verify temporal', () => {
  let cp: LocalControlPlane;
  let payments: Awaited<ReturnType<typeof startPayments>>;
  let blocked: string | null = null;
  const results: Record<string, { fence: { status: number; code: string | null }; result: Result; sandboxA: string; runId: string; ledger: string; workers: string[] }> = {};

  beforeAll(async () => {
    blocked = await sandboxBlocker(pair);
    meta('temporal', {
      pairing: `Temporal + ${sandbox.name}`,
      runtime: targets.map((t) => t.label).join(' and '),
      blocked,
      notes: targets.length === 1 ? ['Temporal Cloud not run yet: no Temporal Cloud account is connected (TEMPORAL_CLOUD_* not set)'] : [],
    });
    if (blocked) return log('temporal', `blocked: ${blocked}`);
    env = await TestWorkflowEnvironment.createLocal();
    if (targets.length > 1) {
      const connection = await Connection.connect({ address: cloud.address!, tls: true, apiKey: cloud.apiKey });
      cloudClient = new Client({ connection, namespace: cloud.namespace });
    }
    cp = await startLocalControlPlane({ dataDir: null });
    payments = await startPayments();
    log('temporal', `control plane, payments stand-in and ${targets.map((t) => t.label).join(' + ')} up; sandbox ${sandbox.name}`);
  }, 300_000);

  afterAll(async () => {
    await sweepSandboxes(cp, 'temporal');
    payments?.close();
    await cp?.close();
    await env?.teardown();
  }, SLOW);

  async function run(t: Target) {
    const ledger = join(mkdtempSync(join(tmpdir(), 'hennesey-ledger-')), 'ledger.txt');
    writeFileSync(ledger, '');
    const go = join(mkdtempSync(join(tmpdir(), 'hennesey-go-')), 'go');
    const shared = {
      TEMPORAL_ADDRESS: t.address(),
      TEMPORAL_NAMESPACE: t.namespace,
      TEMPORAL_API_KEY: t.apiKey ?? '',
      TASK_QUEUE: `hennesey-verify-${Date.now()}`,
      HENNESEY_URL: cp.url,
      HENNESEY_API_KEY: cp.apiKey,
      PROVIDER: sandbox.provider,
      PAYMENTS_URL: payments.url,
      LEDGER: ledger,
    };
    const before = payments.created();
    const a = spawnWorker(WORKER, { ...shared, WORKER_ID: 'temporal-worker-a', CRASH: '1' });
    await a.waitFor(/WORKER_READY/, 120_000);
    const handle = await t.client().workflow.start('verifyCheckout', { taskQueue: shared.TASK_QUEUE, workflowId: `verify-order-${Date.now()}`, args: ['o-7', 4200] });
    const runId = handle.firstExecutionRunId;
    const startLine = await a.waitFor(/ACTIVITY_START attempt=1 \S+ sandbox=(\S+)/, SLOW);
    log('temporal', `[${t.label}] workflow ${handle.workflowId} started; worker a holds the lease on ${sandbox.name} sandbox ${startLine[1]}`);
    await a.waitFor(/CHARGED_NOW_CRASHING/, SLOW);
    await a.exited;
    const fence = fenceFrom(a.lines);
    log('temporal', `[${t.label}] worker a charged the card and was killed (SIGKILL) before recording it`);

    const b = spawnWorker(WORKER, { ...shared, WORKER_ID: 'temporal-worker-b', GO_FILE: go });
    await b.waitFor(/WORKER_READY/, 120_000);
    await b.waitFor(/CLAIMED/, SLOW);
    log('temporal', `[${t.label}] Temporal retried the Activity on worker b, which claimed the lease`);
    const late = await lateCall(cp, fence, runId);
    log('temporal', `[${t.label}] late call with worker a's fence (version ${fence.version}): HTTP ${late.status} ${late.code}`);
    writeFileSync(go, 'go');
    const result = (await handle.result()) as Result;
    log('temporal', `[${t.label}] workflow completed on attempt ${result.attempt}: charge ${result.chargeId}, receipt read back from the sandbox`);
    await b.kill();
    const workers = (await new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false }).leases({ runId })).map((l) => l.owner.worker_id);
    results[t.label] = { fence: late, result, sandboxA: startLine[1], runId, ledger, workers };
    return { result, created: payments.created() - before };
  }

  const need = (ctx: { skip: (note?: string) => void }) => {
    if (blocked) ctx.skip(`not run: ${blocked}`);
  };
  const created: Record<string, number> = {};

  it('kill-worker: the Temporal worker is killed mid-Activity; Temporal retries on another worker, which takes over the lease on the same sandbox', async (ctx) => {
    need(ctx);
    for (const t of targets) {
      const r = await run(t);
      created[t.label] = r.created;
      const x = results[t.label];
      expect(x.result.attempt).toBeGreaterThanOrEqual(2);
      expect(x.result.sandboxId).toBe(x.sandboxA);
      expect(x.result.receipt).toBe('order o-7: 4200');
    }
  }, SLOW * 2);

  it('stale-fence: a late call carrying the killed worker\'s fence is refused while the retry holds the lease', (ctx) => {
    need(ctx);
    for (const t of targets) {
      const f = results[t.label]?.fence;
      expect(f?.status).toBe(409);
      expect(f?.code).toBe('LeaseLost');
    }
  });

  it('unknown-outcome: the charge cut off by the crash is reconciled with the payment API, not repeated', async (ctx) => {
    need(ctx);
    const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false });
    for (const t of targets) {
      const entry = (await hn.journal(results[t.label].runId)).find((e) => e.name === 'charge-card')!;
      log('temporal', `[${t.label}] charge-card journal entry: ${entry.state}, resolved by ${entry.resolved_by}`);
      expect(entry.state).toBe('confirmed');
      expect(entry.resolved_by).toBe('reconciler');
    }
  });

  it('duplicate-effect: one charge and one receipt write, across both attempts', (ctx) => {
    need(ctx);
    for (const t of targets) {
      const writes = readFileSync(results[t.label].ledger, 'utf8').split('\n').filter((x) => x === 'write-receipt').length;
      log('temporal', `[${t.label}] charges created: ${created[t.label]}; receipt writes executed: ${writes}`);
      expect(created[t.label]).toBe(1);
      expect(writes).toBe(1);
    }
  });
});
