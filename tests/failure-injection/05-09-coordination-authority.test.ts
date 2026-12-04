/**
 * Failure-injection scenarios 5-9: write conflicts and merge policies, a lock owner that
 * dies, approval denial mid-flight, provider failure with failover, and an approval wait
 * that survives worker death.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LocalAdapter, MockAdapter } from '@hennesey/adapters';
import type { LocalControlPlane } from '@hennesey/local-server/node';
import { ApprovalDenied, AuthorityRevoked, ResourceLocked, WriteConflict, type FailoverResult, type Run } from 'hennesey';
import { client, proof, FAST_LEASE, sleep, spawnWorker, startControlPlane, tempDir } from './helpers.js';

let cp: LocalControlPlane;
beforeAll(async () => {
  cp = await startControlPlane();
});
afterAll(async () => {
  await cp?.close();
});
const workerEnv = (extra: Record<string, string>) => ({ HENNESEY_URL: cp.url, HENNESEY_API_KEY: cp.apiKey, ...extra });

describe('scenario 5: two agents write the same file', () => {
  async function setup(policy: 'block-and-notify' | 'last-write-wins' | 'three-way-text-merge' | 'custom', resolver?: Parameters<Run['workspace']>[1]['resolver']) {
    const adapter = new MockAdapter();
    const hn = client(cp, { adapter });
    const run = await hn.startRun({ lease: FAST_LEASE });
    const wsId = `ws-s5-${policy}-${Date.now()}`;
    const a = run.workspace(wsId, { agentId: 'agent-a', mergePolicy: policy, resolver });
    await a.ensure();
    const b = run.workspace(wsId, { agentId: 'agent-b', resolver });
    return { hn, run, a, b, adapter };
  }

  it('block-and-notify (default): WriteConflict for the second writer, and the first writer is notified', async () => {
    const { hn, run, a, b } = await setup('block-and-notify');
    await a.read('README.md');
    await b.read('README.md');
    await a.write('README.md', 'A was here\n');
    const err = await b.write('README.md', 'B was here\n').catch((e) => e);
    expect(err).toBeInstanceOf(WriteConflict);
    expect(err.details).toMatchObject({ base_version: 0, current_version: 1, updated_by: 'agent-a' });
    expect(await run.readText('README.md')).toBe('A was here\n');
    proof(5, { recover_ms: null, duplicate_effects: 0, data_lost: 0, conflicts_detected: 1, silent_overwrites: 0 });
    const inbox = await hn.inbox('agent-a').receive();
    expect(inbox).toHaveLength(1);
    expect(inbox[0].body).toMatchObject({ type: 'write_conflict', path: 'README.md', from_agent: 'agent-b' });
    run.stop();
  });

  it('last-write-wins: both writes land, the last one wins', async () => {
    const { run, a, b } = await setup('last-write-wins');
    await a.read('config.json');
    await b.read('config.json');
    await a.write('config.json', '{"owner":"a"}');
    const r = await b.write('config.json', '{"owner":"b"}');
    expect(r.version).toBe(2);
    expect(await run.readText('config.json')).toBe('{"owner":"b"}');
    run.stop();
  });

  it('three-way-text-merge: non-overlapping edits merge cleanly; overlapping edits raise WriteConflict with markers', async () => {
    const { run, a, b } = await setup('three-way-text-merge');
    await a.write('notes.md', 'line 1\nline 2\nline 3\n');
    await a.read('notes.md');
    await b.read('notes.md');
    await a.write('notes.md', 'line 1 (edited by A)\nline 2\nline 3\n');
    const merged = await b.write('notes.md', 'line 1\nline 2\nline 3 (edited by B)\n');
    expect(merged.merged).toBe(true);
    expect(merged.version).toBe(3);
    expect(await run.readText('notes.md')).toBe('line 1 (edited by A)\nline 2\nline 3 (edited by B)\n');

    await a.read('notes.md');
    await b.read('notes.md');
    await a.write('notes.md', 'line 1 (edited by A)\nline 2 by A\nline 3 (edited by B)\n');
    const err = await b.write('notes.md', 'line 1 (edited by A)\nline 2 by B\nline 3 (edited by B)\n').catch((e) => e);
    expect(err).toBeInstanceOf(WriteConflict);
    expect(err.details.conflicts).toBe(1);
    expect(err.details.merged_with_conflicts).toContain('<<<<<<< ours');
    run.stop();
  });

  it('custom resolver: the user-supplied function decides', async () => {
    const { run, a, b } = await setup('custom', ({ ours, theirs }) => [...new Set([...theirs.split('\n'), ...ours.split('\n')])].filter(Boolean).sort().join('\n') + '\n');
    await a.read('deps.txt');
    await b.read('deps.txt');
    await a.write('deps.txt', 'lodash\nzod\n');
    const r = await b.write('deps.txt', 'express\nzod\n');
    expect(r.merged).toBe(true);
    expect(await run.readText('deps.txt')).toBe('express\nlodash\nzod\n');
    run.stop();
  });

  it('resource locks: write locks are exclusive and overlapping globs conflict', async () => {
    const { run, a, b } = await setup('block-and-notify');
    await a.lock('src/**', 'write');
    await expect(b.lock('src/index.ts', 'read')).rejects.toBeInstanceOf(ResourceLocked);
    await expect(b.lock('src/{a,b}/*.ts', 'write')).rejects.toBeInstanceOf(ResourceLocked);
    const docs = await b.lock('docs/**', 'write');
    await expect(b.write('src/x.ts', 'nope')).rejects.toBeInstanceOf(ResourceLocked);
    await b.write('docs/guide.md', '# guide\n');
    await docs.release();
    run.stop();
  });
});

describe('scenario 6: lock owner dies holding a write lock', () => {
  it('the lock is released and a partial-writes report is produced', async () => {
    const root = tempDir('s6');
    const wsId = `ws-s6-${Date.now()}`;
    const runId = `run-s6-${Date.now()}`;
    const a = spawnWorker('lock-holder-worker.ts', workerEnv({ RUN_ID: runId, SANDBOX_ROOT: root, WORKSPACE_ID: wsId, WORKER_ID: 'worker-a' }));
    await a.waitFor(/MID_WRITE_CRASH/);
    await a.exited;
    const diedAt = Date.now();

    const hn = client(cp, { adapter: new MockAdapter(), workerId: 'worker-b' });
    const b = await hn.startRun({ lease: FAST_LEASE });
    const ws = b.workspace(wsId, { agentId: 'agent-b' });
    // While A's lease is still within its TTL, the lock holds.
    await expect(ws.lock('src/**', 'write')).rejects.toBeInstanceOf(ResourceLocked);
    await sleep(1700); // A's lease expires (nobody heartbeats it any more)
    const { locks, partial_writes } = await ws.locks();
    expect(locks).toHaveLength(0);
    expect(partial_writes).toHaveLength(1);
    expect(partial_writes[0]).toMatchObject({ path: 'src/half-done.ts', agent_id: 'agent-a', worker_id: 'worker-a' });
    const entry = (await hn.journal(runId)).find((e) => e.entry_id === partial_writes[0].entry_id)!;
    expect(entry.state).toBe('unknown'); // flagged in the journal
    const lock = await ws.lock('src/**', 'write'); // the stale lock was released: B can take it now
    expect(lock.lock.agent_id).toBe('agent-b');
    proof(6, { recover_ms: Date.now() - diedAt, duplicate_effects: 0, data_lost: 0, partial_writes_reported: partial_writes.length, lock_stuck: false });
    await b.complete();
  });
});

describe('scenario 7: approval denied while work is in flight', () => {
  it('runs the compensation scope in reverse order and the run ends halted_by_policy', async () => {
    const hn = client(cp, { adapter: new MockAdapter() });
    await hn.syncPolicies(
      [{ action: 'deploy.production', approvers: ['role:admin'], quorum: 1, on_deny: { compensate: { since_checkpoint: 'before-deploy' } } }],
      { alice: { roles: ['admin'] }, bob: { roles: ['admin'] } },
    );
    const undone: string[] = [];
    const step = (run: Run, name: string, extra: { irreversible?: boolean } = {}) =>
      run.effect(name, {}, async () => ({ done: name }), { compensate: extra.irreversible ? undefined : async () => void undone.push(name), irreversible: extra.irreversible });

    const run = await hn.startRun({ lease: FAST_LEASE });
    await step(run, 'provision-db'); // before the checkpoint: out of scope
    await run.checkpoint('before-deploy');
    const approval = await run.requestApproval('deploy.production', { version: '2.0.0' }); // non-blocking, watched
    expect(approval.required).toBe(true);
    await step(run, 'build-image');
    await step(run, 'push-image');
    await step(run, 'notify-customers', { irreversible: true });
    let release!: () => void;
    const inFlight = run.effect('warm-cache', {}, () => new Promise<string>((r) => (release = () => r('warm'))), { compensate: async () => void undone.push('warm-cache') });
    await sleep(50);

    // On the local server the project key is the single approver (approver identities are hosted).
    const deniedAt = Date.now();
    await hn.deny(approval.id!, cp.apiKey, 'not during business hours');
    for (let i = 0; i < 100 && !run.isHalted; i++) await sleep(50);
    expect(run.isHalted).toBe(true);
    await expect(step(run, 'new-work-after-denial')).rejects.toBeInstanceOf(AuthorityRevoked);
    release(); // the in-flight effect finishes after the denial...
    expect(await inFlight).toBe('warm');
    await expect(approval.wait()).rejects.toBeInstanceOf(ApprovalDenied);

    // ...and is compensated too, newest first; the irreversible step is skipped and flagged.
    expect(undone).toEqual(['warm-cache', 'push-image', 'build-image']);
    proof(7, { recover_ms: Date.now() - deniedAt, duplicate_effects: 0, data_lost: 0, effects_undone: undone.length, effects_to_undo: 3, irreversible_flagged: 1 });
    const view = (await hn.getRun(run.id)) as { run: { status: string; compensation_status: string } };
    expect(view.run.status).toBe('halted_by_policy');
    expect(view.run.compensation_status).toBe('done');
    const journal = await hn.journal(run.id);
    expect(journal.find((e) => e.name === 'provision-db')!.state).toBe('confirmed');
    expect(journal.find((e) => e.name === 'notify-customers')!.state).toBe('confirmed');
    expect(journal.filter((e) => e.state === 'compensated').map((e) => e.name).sort()).toEqual(['build-image', 'push-image', 'warm-cache']);
    const approvals = await hn.listApprovals({ runId: run.id });
    expect(approvals.map((a) => a.state)).toEqual(['denied']);
    run.stop();
  });
});

describe('scenario 8: provider failure', () => {
  it('sandbox death: the health monitor fails over and restores the workspace on a fresh sandbox', async () => {
    const mock = new MockAdapter({ name: 'mock-primary' });
    const hn = client(cp, { adapter: mock, failoverAdapters: [mock] });
    const run = await hn.startRun({ lease: FAST_LEASE });
    const oldSandbox = run.sandbox.id;
    await run.writeFile('app/main.py', 'print("hello")\n');
    await run.writeFile('app/data.csv', 'a,b\n1,2\n');
    await run.checkpoint('cp-1');
    const failedOver = new Promise<FailoverResult>((r) => run.on('failover', r));
    run.startHealthMonitor({ intervalMs: 100, failuresBeforeFailover: 2 });
    const deathAt = Date.now();
    mock.kill(oldSandbox); // the machine dies
    const result = await failedOver;
    const failoverMs = Date.now() - deathAt;
    expect(result.from.sandboxId).toBe(oldSandbox);
    expect(result.to.sandboxId).not.toBe(oldSandbox);
    expect(result.restoredFrom?.label).toBe('cp-1');
    expect(await run.readText('app/main.py')).toBe('print("hello")\n');
    expect(await run.readText('app/data.csv')).toBe('a,b\n1,2\n');
    proof(8, { recover_ms: failoverMs, duplicate_effects: 0, data_lost: 0, files_restored: 2, files_total: 2 });
    const leases = await hn.leases({ runId: run.id });
    expect(leases.find((l) => l.state === 'active')!.sandbox_id).toBe(result.to.sandboxId);
    expect(leases.find((l) => l.sandbox_id === oldSandbox)!.state).toBe('released');
    expect(await run.effect('keep-working', {}, async () => 'still going')).toBe('still going');
    await run.complete();
  });

  it('provider outage: failover moves the workspace to a different provider (portable snapshot)', async () => {
    const mock = new MockAdapter({ name: 'mock-provider' });
    const local = new LocalAdapter({ root: tempDir('s8') });
    const hn = client(cp, { adapter: mock, failoverAdapters: [mock, local] });
    const run = await hn.startRun({ lease: FAST_LEASE });
    await run.writeFile('src/index.ts', 'export const answer = 42;\n');
    await run.checkpoint('cp-portable');
    await run.writeFile('src/after-checkpoint.ts', 'lost with the provider\n');
    mock.setProviderDown(true); // the whole provider is down
    const result = await run.failover({ reason: 'provider outage' });
    expect(result.from.provider).toBe('mock');
    expect(result.to.provider).toBe('local');
    expect(run.adapter.provider).toBe('local');
    expect(await run.readText('src/index.ts')).toBe('export const answer = 42;\n');
    expect(await run.readText('src/after-checkpoint.ts')).toBeNull();
    // The write after the checkpoint was rolled back with the restore, so it is re-runnable.
    const journal = await hn.journal(run.id);
    expect(journal.find((e) => e.name === 'write src/after-checkpoint.ts')!.state).toBe('compensated');
    const leases = await hn.leases({ runId: run.id });
    expect(leases.find((l) => l.state === 'active')!.sandbox_id).toBe(result.to.sandboxId);
    await run.complete();
  });
});

describe('scenario 9: approval requested, worker dies, another worker resumes the wait', () => {
  it('the new worker picks up the same approval and proceeds when it arrives', async () => {
    const root = tempDir('s9');
    const runId = `run-s9-${Date.now()}`;
    const hn = client(cp, { adapter: new LocalAdapter({ root }), workerId: 'worker-b' });
    // One local approver: the project key. (Quorum approvals and approver identities are hosted; the
    // hosted test suite runs this scenario with quorum 2 and three identities.)
    await hn.syncPolicies([{ action: 'deploy.*', approvers: ['role:admin'], quorum: 1, expires_in: '1h' }], { alice: { roles: ['admin'] } });
    const a = spawnWorker('approval-worker.ts', workerEnv({ RUN_ID: runId, SANDBOX_ROOT: root, WORKER_ID: 'worker-a' }));
    const approvalId = (await a.waitFor(/WAITING (\S+)/))[1];
    await a.kill();
    const s9Killed = Date.now();

    const run = await hn.resumeRun(runId, { restore: 'none' });
    const s9Recover = Date.now() - s9Killed;
    const waiting = run.requireApproval('deploy.production', { version: '1.4.2' }, { requestKey: 'deploy-1', pollIntervalMs: 100 });
    await sleep(300);
    const pending = await hn.listApprovals({ runId });
    expect(pending.map((p) => p.state)).toEqual(['pending']); // still one request: the new worker reused it
    const granted = await hn.approve(approvalId, cp.apiKey);
    expect(granted.state).toBe('approved');
    const grant = await waiting;
    expect(grant.approvalId).toBe(approvalId); // same approval, wait resumed
    expect(await run.effect('deploy', { version: '1.4.2' }, async () => 'deployed', { approvalId })).toBe('deployed');
    const requests = (await hn.listApprovals({ runId })).length;
    expect(requests).toBe(1);
    proof(9, { recover_ms: s9Recover, duplicate_effects: requests - 1, data_lost: 0, approval_requests: requests });

    // Stale authority: once the approval is revoked, effects acting under it are rejected.
    await hn.revoke(approvalId, cp.apiKey, 'incident in progress');
    await expect(run.effect('deploy-again', {}, async () => 'x', { approvalId })).rejects.toBeInstanceOf(AuthorityRevoked);
    run.stop();
  });
});
