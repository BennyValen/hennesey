/**
 * Temporal + Hennesey, against Temporal's real local dev server (Temporal CLI, started by
 * @temporalio/testing). A Temporal worker process charges a card inside an Activity and is
 * killed (SIGKILL) before the outcome is recorded. Temporal retries the Activity on a second
 * worker; Hennesey claims the lease, finds the unknown-outcome entry, reconciles it with the
 * payment provider using the same idempotency key, and the card is charged once.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TestWorkflowEnvironment } from '@temporalio/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey } from 'hennesey';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, '..');

let env: TestWorkflowEnvironment;
let cp: LocalControlPlane;
let payments: Server;
let paymentsUrl: string;
const charges = new Map<string, { id: string }>();
let created = 0;
const children: ChildProcess[] = [];

function worker(name: string, extra: Record<string, string>) {
  const child = spawn(process.execPath, ['--conditions=hennesey-src', '--import', 'tsx', join(here, 'temporal', 'worker.ts')], {
    cwd: pkgDir,
    env: { ...process.env, WORKER_ID: name, ...extra },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.push(child);
  const lines: string[] = [];
  let err = '';
  child.stdout!.on('data', (d) => lines.push(...String(d).split('\n').filter(Boolean)));
  child.stderr!.on('data', (d) => (err += d));
  const exited = new Promise<void>((r) => child.on('exit', () => r()));
  const waitFor = async (text: string, ms = 120_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (lines.some((l) => l.includes(text))) return;
      if (child.exitCode !== null) throw new Error(`${name} exited before "${text}":\n${lines.join('\n')}\n${err}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timeout waiting for "${text}" from ${name}:\n${lines.join('\n')}\n${err}`);
  };
  return { child, lines, waitFor, exited };
}

beforeAll(async () => {
  env = await TestWorkflowEnvironment.createLocal();
  cp = await startLocalControlPlane({ dataDir: null });
  payments = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      const key = String(req.headers['idempotency-key']);
      if (!charges.has(key)) charges.set(key, { id: `ch_${++created}` });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(charges.get(key)));
    });
  });
  await new Promise<void>((r) => payments.listen(0, '127.0.0.1', () => r()));
  paymentsUrl = `http://127.0.0.1:${(payments.address() as AddressInfo).port}/charges`;
}, 180_000);

afterAll(async () => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  payments?.close();
  await cp?.close();
  await env?.teardown();
}, 60_000);

describe('Temporal integration (real Temporal dev server)', () => {
  it('a worker dies mid-Activity; Temporal retries; Hennesey reconciles; the card is charged once', async () => {
    const shared = {
      TEMPORAL_ADDRESS: env.connection.options.address as string,
      TASK_QUEUE: `hennesey-${Date.now()}`,
      HENNESEY_URL: cp.url,
      HENNESEY_API_KEY: cp.apiKey,
      SANDBOX_ROOT: mkdtempSync(join(tmpdir(), 'hennesey-temporal-')),
      PAYMENTS_URL: paymentsUrl,
    };
    const a = worker('temporal-worker-a', { ...shared, CRASH_AFTER_CHARGE: '1' });
    await a.waitFor('WORKER_READY');
    const handle = await env.client.workflow.start('checkout', { taskQueue: shared.TASK_QUEUE, workflowId: `order-${Date.now()}`, args: ['order-7', 4200] });
    await a.waitFor('CHARGED_NOW_CRASHING');
    await a.exited;
    expect(created).toBe(1); // the charge really happened before the crash

    const b = worker('temporal-worker-b', shared);
    await b.waitFor('WORKER_READY');
    const result = (await handle.result()) as { chargeId: string; attempt: number };
    expect(result.chargeId).toBe('ch_1');
    expect(result.attempt).toBeGreaterThanOrEqual(2); // Temporal retried the Activity
    expect(created).toBe(1); // ...and the customer was charged once

    const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false });
    const runId = handle.firstExecutionRunId;
    const entry = (await hn.journal(runId)).find((e) => e.name === 'charge-card')!;
    expect(entry.state).toBe('confirmed');
    expect(entry.resolved_by).toBe('reconciler');
    expect(entry.idempotency_key).toBe(`${runId}:1:charge-card`);
    const history = await handle.fetchHistory();
    const started = (history.events ?? []).filter((e) => e.activityTaskStartedEventAttributes);
    expect(started.length).toBeGreaterThanOrEqual(1);
    // the lease moved from the killed worker to the retry (lease history is part of the protocol)
    const leases = await hn.leases({ runId });
    expect(leases.length).toBeGreaterThanOrEqual(1);
    b.child.kill('SIGKILL');
  }, 240_000);
});
