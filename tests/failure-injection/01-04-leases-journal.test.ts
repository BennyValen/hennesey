/**
 * Failure-injection scenarios 1-4: real process kills, the crash window, a 50-way race,
 * and a zombie worker.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LocalAdapter, MockAdapter } from '@hennesey/adapters';
import type { LocalControlPlane } from '@hennesey/local-server/node';
import { LeaseConflict, LeaseLost, type JournalEntry } from 'hennesey';
import { client, FAST_LEASE, proof, sleep, spawnWorker, startControlPlane, tempDir } from './helpers.js';
import { runJob } from './workers/common.js';

let cp: LocalControlPlane;
beforeAll(async () => {
  cp = await startControlPlane();
});
afterAll(async () => {
  await cp?.close();
});

const workerEnv = (extra: Record<string, string>) => ({ HENNESEY_URL: cp.url, HENNESEY_API_KEY: cp.apiKey, ...extra });
const ledgerCounts = (ledger: string) =>
  readFileSync(ledger, 'utf8')
    .split('\n')
    .filter(Boolean)
    .reduce<Record<string, number>>((acc, s) => ((acc[s] = (acc[s] ?? 0) + 1), acc), {});

describe('scenario 1: worker killed mid-run', () => {
  it('another worker claims within the grace window and resumes from the last confirmed checkpoint', async () => {
    const root = tempDir('s1');
    const ledger = join(root, 'ledger.txt');
    writeFileSync(ledger, '');
    const runId = `run-s1-${Date.now()}`;
    const a = spawnWorker('job-worker.ts', workerEnv({ RUN_ID: runId, SANDBOX_ROOT: root, LEDGER: ledger, WORKER_ID: 'worker-a' }));
    await a.waitFor(/CHECKPOINT_DONE/);
    await a.waitFor(/STEP3_STARTED/);
    await a.kill(); // SIGKILL: no cleanup, no lease release, step 3 left half-written
    const killedAt = Date.now();
    const adapter = new LocalAdapter({ root });
    const sandboxId = (await a.waitFor(/RUN_STARTED \S+ (\S+)/))[1];
    expect(new TextDecoder().decode((await adapter.readFile(sandboxId, '/workspace/step3.txt'))!)).toBe('PARTIAL');

    const hnB = client(cp, { adapter, workerId: 'worker-b' });
    const run = await hnB.resumeRun(runId);
    const recoverMs = Date.now() - killedAt;
    const info = run.resumeInfo!;
    expect(info.previousOwner).toBe('worker-a');
    expect(info.claimedWithinGrace).toBe(true);
    expect(info.checkpoint?.label).toBe('after-step-2');
    expect(info.restored).toBe(true);
    // The restore rolled the half-written step 3 back to the checkpoint state.
    expect(await adapter.readFile(sandboxId, '/workspace/step3.txt')).toBeNull();
    expect(info.recovery.markedUnknown).toBe(1);

    await runJob(run, ledger); // re-run the job: confirmed steps are memoized, step 3 retries
    const counts = ledgerCounts(ledger);
    expect(counts.step1).toBe(1); // NOT re-executed
    expect(counts.step2).toBe(1); // NOT re-executed
    expect(counts.step3).toBe(2); // the killed attempt + the resumed attempt
    for (const n of [1, 2, 3]) expect(new TextDecoder().decode((await adapter.readFile(sandboxId, `/workspace/step${n}.txt`))!)).toBe(['one', 'two', 'three'][n - 1]);
    const journal = await hnB.journal(runId);
    const step3 = journal.find((e) => e.name === 'step3')!;
    expect(step3.state).toBe('confirmed');
    expect(step3.attempts).toBe(2);
    let filesWrong = 0;
    for (const n of [1, 2, 3]) if (new TextDecoder().decode((await adapter.readFile(sandboxId, `/workspace/step${n}.txt`)) ?? new Uint8Array()) !== ['one', 'two', 'three'][n - 1]) filesWrong++;
    proof(1, { recover_ms: recoverMs, duplicate_effects: counts.step1 - 1 + (counts.step2 - 1), data_lost: filesWrong, steps_reexecuted: counts.step1 - 1 + (counts.step2 - 1) });
    await run.complete();
    const view = (await hnB.getRun(runId)) as { run: { status: string } };
    expect(view.run.status).toBe('completed');
  });
});

describe('scenario 2: crash after the effect executes but before the outcome is recorded', () => {
  let payments: Server;
  let paymentsUrl: string;
  const charges: Array<{ key: string; amount: number }> = [];
  const byKey = new Map<string, unknown>();
  beforeAll(async () => {
    // A fake payment provider that honours Idempotency-Key, like Stripe does.
    payments = createServer((req, res) => {
      let body = '';
      req.on('data', (d) => (body += d));
      req.on('end', () => {
        const key = String(req.headers['idempotency-key'] ?? '');
        if (!byKey.has(key)) {
          const charge = { id: `ch_${charges.length + 1}`, amount: JSON.parse(body).amount, status: 'succeeded' };
          charges.push({ key, amount: charge.amount });
          byKey.set(key, charge);
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(byKey.get(key)));
      });
    });
    await new Promise<void>((r) => payments.listen(0, '127.0.0.1', () => r()));
    paymentsUrl = `http://127.0.0.1:${(payments.address() as AddressInfo).port}/charges`;
  });
  afterAll(() => payments?.close());

  it('http effect: entry becomes unknown, the reconciler resolves it, and the charge is NOT duplicated', async () => {
    const root = tempDir('s2a');
    const runId = `run-s2a-${Date.now()}`;
    const a = spawnWorker('crash-window-worker.ts', workerEnv({ RUN_ID: runId, SANDBOX_ROOT: root, MODE: 'http', PAYMENTS_URL: paymentsUrl, WORKER_ID: 'worker-a' }));
    await a.waitFor(/EXECUTED_NOW_CRASHING/);
    await a.exited;
    const crashedAt = Date.now();
    expect(charges).toHaveLength(1); // the charge really happened...
    const hn = client(cp, { adapter: new LocalAdapter({ root }), workerId: 'worker-b' });
    const pendingBefore = await hn.journal(runId, { state: 'pending' });
    expect(pendingBefore).toHaveLength(1); // ...but the journal never heard back

    const run = await hn.resumeRun(runId, { restore: 'none' });
    const recoverMs = Date.now() - crashedAt;
    const rec = run.resumeInfo!.recovery;
    expect(rec.markedUnknown).toBe(1);
    expect(rec.reconciled).toHaveLength(1);
    expect(rec.reconciled[0].result).toBe('happened');
    const entry = (await hn.journal(runId)).find((e) => e.name === 'charge-card') as JournalEntry;
    expect(entry.state).toBe('confirmed');
    expect(entry.resolved_by).toBe('reconciler');
    expect((entry.outcome as { body: { id: string } }).body.id).toBe('ch_1');

    // The agent's code runs the same step again: the recorded outcome comes back, no new charge.
    const again = await run.httpEffect<{ id: string }>('charge-card', { url: paymentsUrl, body: { amount: 4200, currency: 'usd' }, idempotencyKey: 'order-42' });
    expect(again.body.id).toBe('ch_1');
    expect(charges).toHaveLength(1);
    proof(2, { recover_ms: recoverMs, duplicate_effects: charges.length - 1, data_lost: 0, charges: charges.length });
    await run.complete();
  });

  it('fs.write effect: the reconciler checks the sandbox file hash and confirms it', async () => {
    const root = tempDir('s2b');
    const runId = `run-s2b-${Date.now()}`;
    const a = spawnWorker('crash-window-worker.ts', workerEnv({ RUN_ID: runId, SANDBOX_ROOT: root, MODE: 'fs', WORKER_ID: 'worker-a' }));
    await a.waitFor(/EXECUTED_NOW_CRASHING/);
    await a.exited;
    const hn = client(cp, { adapter: new LocalAdapter({ root }), workerId: 'worker-b' });
    const run = await hn.resumeRun(runId, { restore: 'none' });
    expect(run.resumeInfo!.recovery.reconciled.map((r) => r.result)).toEqual(['happened']);
    const entry = (await hn.journal(runId))[0];
    expect(entry.effect_type).toBe('fs.write');
    expect(entry.state).toBe('confirmed');
    expect(await run.readText('report.txt')).toBe('quarterly numbers');
    await run.complete();
  });
});

describe('scenario 3: 50 concurrent acquires on one sandbox', () => {
  it('exactly one winner; 49 LeaseConflict with the current expires_at; never two active leases', async () => {
    const adapter = new MockAdapter();
    const sandbox = await adapter.create();
    const raceStart = Date.now();
    const results = await Promise.allSettled(
      Array.from({ length: 50 }, (_, i) =>
        client(cp, { adapter, workerId: `racer-${i}` }).startRun({ runId: `run-s3-${i}`, sandbox: { id: sandbox.id }, lease: FAST_LEASE }),
      ),
    );
    const winners = results.filter((r) => r.status === 'fulfilled');
    const losers = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(49);
    const winner = (winners[0] as PromiseFulfilledResult<Awaited<ReturnType<ReturnType<typeof client>['startRun']>>>).value;
    for (const l of losers) {
      expect(l.reason).toBeInstanceOf(LeaseConflict);
      expect(l.reason.details.expires_at).toBeTruthy();
    }
    const active = await cp.db.query<{ n: number }>(`select count(*)::int as n from hennesey.leases where sandbox_id = $1 and state in ('active','transferring')`, [sandbox.id]);
    expect(Number(active[0].n)).toBe(1);
    proof(3, { recover_ms: null, decide_ms: Date.now() - raceStart, duplicate_effects: winners.length - 1, owners: winners.length, conflicts: losers.length, data_lost: 0 });
    winner.stop();
  });
});

describe('scenario 4: zombie worker', () => {
  it('a worker that was paused and lost its lease has every call rejected with LeaseLost', async () => {
    const adapter = new MockAdapter();
    const hnA = client(cp, { adapter, workerId: 'zombie-a' });
    const a = await hnA.startRun({ runId: `run-s4-${Date.now()}`, lease: { ttlMs: 1000, heartbeatIntervalMs: 250, transferGracePeriodMs: 5000 } });
    await a.writeFile('before.txt', 'written while alive');
    const lostEvents: unknown[] = [];
    a.on('leaseLost', (e) => lostEvents.push(e));

    a.__freezeForTest(); // the process stalls (GC pause, VM suspend, laptop lid)
    await sleep(1300);
    const hnB = client(cp, { adapter, workerId: 'rescuer-b' });
    const takeoverStart = Date.now();
    const b = await hnB.resumeRun(a.id, { restore: 'none' });
    const takeoverMs = Date.now() - takeoverStart;
    a.__thawForTest(); // the zombie wakes up and carries on as if nothing happened

    const sideEffect = vi.fn(async () => 'should never run');
    await expect(a.effect('send-email', { to: 'x@example.com' }, sideEffect)).rejects.toBeInstanceOf(LeaseLost);
    expect(sideEffect).not.toHaveBeenCalled();
    expect(lostEvents).toHaveLength(1);
    proof(4, { recover_ms: takeoverMs, duplicate_effects: sideEffect.mock.calls.length, stale_actions_accepted: sideEffect.mock.calls.length, data_lost: 0 });
    // Once lost, everything fails fast with LeaseLost:
    await expect(a.writeFile('zombie.txt', 'no')).rejects.toBeInstanceOf(LeaseLost);
    await expect(a.checkpoint('zombie')).rejects.toBeInstanceOf(LeaseLost);
    await expect(a.requireApproval('deploy.production')).rejects.toBeInstanceOf(LeaseLost);
    await expect(a.workspace('ws-s4').lock('src/**')).rejects.toBeInstanceOf(LeaseLost);
    await expect(a.exec('echo hi')).rejects.toBeInstanceOf(LeaseLost);
    // ...including direct server calls that bypass the local fast-fail (fencing is enforced server-side):
    const raw = await fetch(`${cp.url}/v1/journal`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${cp.apiKey}`,
        'content-type': 'application/json',
        'x-hennesey-lease-id': a.lease.lease_id,
        'x-hennesey-worker-id': 'zombie-a',
        'x-hennesey-lease-version': String(a.lease.version),
      },
      body: JSON.stringify({ run_id: a.id, name: 'sneaky' }),
    });
    expect(raw.status).toBe(409);
    expect((await raw.json()).error.code).toBe('LeaseLost');
    const hb = await fetch(`${cp.url}/v1/leases/${a.lease.lease_id}/heartbeat`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cp.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ worker_id: 'zombie-a', version: a.lease.version }),
    });
    expect((await hb.json()).error.code).toBe('LeaseLost');

    // The rightful owner is unaffected.
    expect(await b.effect('real-work', {}, async () => 'ok')).toBe('ok');
    expect(await b.readText('before.txt')).toBe('written while alive');
    await b.complete();
  });
});
