/**
 * Failure scenarios 1, 2, 4, 6 and 8 against REAL sandbox providers.
 *
 * Which providers run (nothing in plain `pnpm test`):
 *   - `pnpm test:providers` (HENNESEY_REAL_PROVIDERS=auto): E2B when E2B_API_KEY is set, Fly Sprites
 *     when SPRITES_TOKEN is set (both read from .env too); or name them: HENNESEY_REAL_PROVIDERS=e2b;
 *   - HENNESEY_REAL_PROVIDERS=local runs the identical suite against the local adapter
 *     (a dry run that proves the harness itself; used in CI and on machines without keys).
 * Scenario 8 (cross-provider failover) needs two providers: e2b -> fly when both keys exist,
 * mock -> local in the dry run.
 *
 * Every sandbox created here (by this process or by the worker processes) is destroyed in
 * afterAll, and on Ctrl+C. `hennesey doctor --cleanup` is the backstop.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createAdapter, LocalAdapter, MockAdapter, realProvidersRequested, SandboxJanitor } from '@hennesey/adapters';
import type { ProviderName, SandboxAdapter } from '@hennesey/core';
import type { LocalControlPlane } from '@hennesey/local-server/node';
import { defaultWorkspacePath, Hennesey, LeaseLost, ResourceLocked } from 'hennesey';
import { sleep, spawnWorker, startControlPlane } from '../failure-injection/helpers.js';
import { runJob } from '../failure-injection/workers/common.js';

// Off unless HENNESEY_REAL_PROVIDERS is set (`pnpm test:providers` sets it to "auto"), so `pnpm test` stays offline.
const available = realProvidersRequested() as ProviderName[];
const TTL = available.every((p) => p === 'local') ? 1500 : 6000;
const LEASE = { ttlMs: TTL, heartbeatIntervalMs: Math.floor(TTL / 5), transferGracePeriodMs: 30_000 };
const SLOW = 600_000;

let cp: LocalControlPlane;
const janitor = new SandboxJanitor();
const roots = new Map<ProviderName, string>();

function adapterFor(p: ProviderName): SandboxAdapter {
  if (p === 'local') {
    if (!roots.has(p)) roots.set(p, mkdtempSync(join(tmpdir(), 'hennesey-real-local-')));
    return janitor.watch(new LocalAdapter({ root: roots.get(p)! }));
  }
  return janitor.watch(createAdapter(p, {}));
}

const workerEnv = (p: ProviderName, extra: Record<string, string>) => ({
  HENNESEY_URL: cp.url,
  HENNESEY_API_KEY: cp.apiKey,
  PROVIDER: p,
  SANDBOX_ROOT: roots.get('local') ?? mkdtempSync(join(tmpdir(), 'hennesey-real-')),
  LEASE_TTL_MS: String(TTL),
  ...extra,
});

const client = (p: ProviderName, workerId: string, extra: Partial<Record<ProviderName, SandboxAdapter>> = {}) =>
  new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false, adapters: { [p]: adapterFor(p), ...extra }, workerId, pollIntervalMs: 200 });

beforeAll(async () => {
  if (available.length === 0) return;
  janitor.installExitHooks();
  roots.set('local', mkdtempSync(join(tmpdir(), 'hennesey-real-local-'))); // shared by workers and this process
  cp = await startControlPlane();
}, 120_000);

/** Destroy every sandbox created so far. Sandboxes created by worker processes are known only through their leases. */
async function sweep() {
  if (!cp) return;
  const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false });
  for (const lease of await hn.leases({ limit: 500 })) {
    const p = lease.provider;
    if (p === 'mock') continue;
    janitor.track(p === 'local' ? new LocalAdapter({ root: roots.get('local')! }) : createAdapter(p, {}), lease.sandbox_id);
  }
  const failed = await janitor.destroyAll();
  if (failed.length) console.error(`[real-providers] could NOT destroy: ${failed.join('; ')} -- run \`hennesey doctor --cleanup\``);
}

// After EACH scenario: trial accounts cap concurrent sandboxes (Fly's $1 trial: 3 sprites).
afterEach(sweep, SLOW);

afterAll(async () => {
  await sweep();
  await cp?.close();
}, SLOW);

describe.skipIf(available.length === 0)(`real providers: ${available.join(', ') || 'none (run `pnpm test:providers` with E2B_API_KEY / SPRITES_TOKEN in .env)'}`, () => {
  for (const p of available) {
    describe(p, () => {
      const ws = defaultWorkspacePath(p);
      const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null);

      it('scenario 1: worker killed while its real sandbox runs; second worker resumes from the checkpoint', async () => {
        const ledger = join(mkdtempSync(join(tmpdir(), 'hennesey-ledger-')), 'ledger.txt');
        writeFileSync(ledger, '');
        const runId = `real1-${p}-${Date.now()}`;
        const a = spawnWorker('job-worker.ts', workerEnv(p, { RUN_ID: runId, LEDGER: ledger, WORKER_ID: `${p}-a` }));
        const sandboxId = (await a.waitFor(/RUN_STARTED \S+ (\S+)/, SLOW))[1];
        await a.waitFor(/STEP3_STARTED/, SLOW);
        await a.kill();
        const hn = client(p, `${p}-b`);
        const run = await hn.resumeRun(runId, { timeoutMs: SLOW });
        expect(run.resumeInfo!.claimedWithinGrace).toBe(true);
        expect(run.resumeInfo!.checkpoint?.label).toBe('after-step-2');
        expect(await run.adapter.readFile(sandboxId, `${ws}/step3.txt`)).toBeNull();
        await runJob(run, ledger);
        const counts = readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
        expect(counts.filter((s) => s === 'step1')).toHaveLength(1);
        expect(counts.filter((s) => s === 'step3')).toHaveLength(2);
        expect(text(await run.adapter.readFile(sandboxId, `${ws}/step3.txt`))).toBe('three');
        await run.complete();
      }, SLOW);

      it('scenario 2: crash after a real file write, before the outcome is recorded; reconciled by file hash', async () => {
        const runId = `real2-${p}-${Date.now()}`;
        const a = spawnWorker('crash-window-worker.ts', workerEnv(p, { RUN_ID: runId, MODE: 'fs', WORKER_ID: `${p}-a` }));
        await a.waitFor(/EXECUTED_NOW_CRASHING/, SLOW);
        await a.exited;
        const hn = client(p, `${p}-b`);
        const run = await hn.resumeRun(runId, { restore: 'none', timeoutMs: SLOW });
        expect(run.resumeInfo!.recovery.reconciled.map((r) => r.result)).toEqual(['happened']);
        expect(await run.readText('report.txt')).toBe('quarterly numbers');
        await run.complete();
      }, SLOW);

      it('scenario 4: a zombie worker on a real sandbox is fenced', async () => {
        const hnA = client(p, `${p}-zombie`);
        const a = await hnA.startRun({ lease: LEASE });
        await a.writeFile('alive.txt', 'yes');
        a.__freezeForTest();
        await sleep(TTL + 500);
        const b = await client(p, `${p}-rescuer`).resumeRun(a.id, { restore: 'none', timeoutMs: SLOW });
        a.__thawForTest();
        let ran = false;
        await expect(a.effect('late', {}, async () => (ran = true))).rejects.toBeInstanceOf(LeaseLost);
        expect(ran).toBe(false);
        expect(await b.readText('alive.txt')).toBe('yes');
        await b.complete();
      }, SLOW);

      it('scenario 6: lock owner dies mid-write on a real sandbox; lock released with a partial-writes report', async () => {
        const runId = `real6-${p}-${Date.now()}`;
        const wsId = `real-ws-${p}-${Date.now()}`;
        const a = spawnWorker('lock-holder-worker.ts', workerEnv(p, { RUN_ID: runId, WORKSPACE_ID: wsId, WORKER_ID: `${p}-a` }));
        await a.waitFor(/MID_WRITE_CRASH/, SLOW);
        await a.exited;
        const b = await client(p, `${p}-b`).startRun({ lease: LEASE });
        const handle = b.workspace(wsId, { agentId: 'agent-b' });
        await expect(handle.lock('src/**')).rejects.toBeInstanceOf(ResourceLocked);
        await sleep(TTL + 500);
        const { partial_writes } = await handle.locks();
        expect(partial_writes.map((w) => w.path)).toEqual(['src/half-done.ts']);
        await handle.lock('src/**');
        await b.complete();
      }, SLOW);
    });
  }

  const pair: [ProviderName, ProviderName] | null =
    available.includes('e2b') && available.includes('fly') ? ['e2b', 'fly'] : available.includes('local') ? ['mock', 'local'] : null;
  it.skipIf(!pair)(`scenario 8: workspace fails over ${pair ? `${pair[0]} -> ${pair[1]}` : 'between providers (needs both E2B_API_KEY and SPRITES_TOKEN)'} via the portable snapshot`, async () => {
    const [from, to] = pair!;
    const fromAdapter = from === 'mock' ? new MockAdapter() : adapterFor(from);
    const toAdapter = adapterFor(to);
    const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false, adapter: fromAdapter, failoverAdapters: [toAdapter], workerId: 'failover', pollIntervalMs: 200 });
    const run = await hn.startRun({ lease: LEASE });
    await run.writeFile('app/main.py', 'print("hello from the old provider")\n');
    await run.writeFile('app/data.json', JSON.stringify({ rows: Array.from({ length: 200 }, (_, i) => i) }));
    await run.checkpoint('before-failover');
    const t0 = Date.now();
    const result = await run.failover({ reason: `test failover ${from} -> ${to}` });
    const ms = Date.now() - t0;
    expect(result.to.provider).toBe(to);
    expect(await run.readText('app/main.py')).toBe('print("hello from the old provider")\n');
    console.log(`[real-providers] failover ${from} -> ${to}: ${ms} ms`);
    await run.complete();
  }, SLOW);
});
