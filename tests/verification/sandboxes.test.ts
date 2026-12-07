/**
 * Verification, sandbox providers: E2B, Fly Sprites, Daytona and Docker, each against the real
 * provider (Docker: a real Docker daemon). Workers are real OS processes killed with SIGKILL.
 * See harness.ts for the four scenarios and docs/verification.md for how to run it.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createAdapter } from '@hennesey/adapters';
import { sha256Hex } from '@hennesey/core';
import type { LocalControlPlane } from '@hennesey/local-server/node';
import { defaultWorkspacePath, Hennesey, LeaseLost, type Run } from 'hennesey';
import { spawnWorker, startControlPlane } from '../failure-injection/helpers.js';
import { runJob } from '../failure-injection/workers/common.js';
import { log, meta, requested, sandboxBlocker, SANDBOXES, sleep, sweepSandboxes, type SandboxId } from './harness.js';

const SLOW = 600_000;
const TTL = 6000; // real providers are slower than the local adapter
const LEASE = { ttlMs: TTL, heartbeatIntervalMs: Math.floor(TTL / 5), transferGracePeriodMs: 30_000 };
const WORKER = fileURLToPath(new URL('./workers/effect-worker.ts', import.meta.url));
const enc = (s: string) => new TextEncoder().encode(s);

for (const id of Object.keys(SANDBOXES) as SandboxId[]) {
  const s = SANDBOXES[id];
  const p = s.provider;
  describe.skipIf(!requested(id))(`verify ${id}`, () => {
    let cp: LocalControlPlane;
    let blocked: string | null = null;
    const client = (workerId: string) => new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false, adapter: createAdapter(p, {}), workerId, pollIntervalMs: 200 });
    const workerEnv = (extra: Record<string, string>) => ({
      HENNESEY_URL: cp.url,
      HENNESEY_API_KEY: cp.apiKey,
      PROVIDER: p,
      SANDBOX_ROOT: mkdtempSync(join(tmpdir(), 'hennesey-verify-')),
      LEASE_TTL_MS: String(TTL),
      ...extra,
    });

    beforeAll(async () => {
      blocked = await sandboxBlocker(id);
      meta(id, { pairing: `${s.name} (real sandboxes)`, runtime: id === 'docker' ? 'Docker daemon' : `${s.name} API`, blocked });
      if (blocked) {
        log(id, `blocked: ${blocked}`);
        return;
      }
      cp = await startControlPlane();
      log(id, `control plane up; provider ${p}`);
    }, 120_000);
    afterAll(async () => {
      await sweepSandboxes(cp, id);
      await cp?.close();
    }, SLOW);

    const need = (ctx: { skip: (note?: string) => void }) => {
      if (blocked) ctx.skip(`not run: ${blocked}`);
    };

    it('kill-worker: worker killed mid-job on a real sandbox; the next worker takes the lease and resumes from the checkpoint', async (ctx) => {
      need(ctx);
      const ledger = join(mkdtempSync(join(tmpdir(), 'hennesey-ledger-')), 'ledger.txt');
      writeFileSync(ledger, '');
      const runId = `verify-kill-${id}-${Date.now()}`;
      const a = spawnWorker('job-worker.ts', workerEnv({ RUN_ID: runId, LEDGER: ledger, WORKER_ID: `${id}-a` }));
      const sandboxId = (await a.waitFor(/RUN_STARTED \S+ (\S+)/, SLOW))[1];
      log(id, `worker a started run ${runId} on sandbox ${sandboxId}`);
      await a.waitFor(/STEP3_STARTED/, SLOW);
      await a.kill();
      log(id, 'worker a killed (SIGKILL) inside step 3');
      const run = await client(`${id}-b`).resumeRun(runId, { timeoutMs: SLOW });
      log(id, `worker b claimed the lease (fence version ${run.fence.version}); checkpoint ${run.resumeInfo?.checkpoint?.label}`);
      expect(run.sandbox.id).toBe(sandboxId);
      expect(run.resumeInfo!.checkpoint?.label).toBe('after-step-2');
      await runJob(run, ledger);
      const counts = readFileSync(ledger, 'utf8').split('\n').filter(Boolean);
      expect(counts.filter((x) => x === 'step1')).toHaveLength(1);
      expect(counts.filter((x) => x === 'step2')).toHaveLength(1);
      const step3 = await run.adapter.readFile(sandboxId, `${defaultWorkspacePath(p)}/step3.txt`);
      expect(step3 ? new TextDecoder().decode(step3) : null).toBe('three');
      log(id, 'worker b finished the job; steps 1 and 2 ran once, step 3 completed on the same sandbox');
      await run.complete();
    }, SLOW);

    it('stale-fence: a frozen worker wakes after losing the lease; its late call is refused and its effect never runs', async (ctx) => {
      need(ctx);
      const a = await client(`${id}-zombie`).startRun({ lease: LEASE });
      await a.writeFile('alive.txt', 'yes');
      const oldVersion = a.fence.version;
      a.__freezeForTest();
      log(id, `worker a froze holding fence version ${oldVersion}`);
      await sleep(TTL + 500);
      const b = await client(`${id}-rescuer`).resumeRun(a.id, { restore: 'none', timeoutMs: SLOW });
      log(id, `worker b took the lease (fence version ${b.fence.version})`);
      a.__thawForTest();
      let ran = false;
      await expect(a.effect('late', {}, async () => (ran = true))).rejects.toBeInstanceOf(LeaseLost);
      expect(ran).toBe(false);
      expect(await b.readText('alive.txt')).toBe('yes');
      log(id, 'worker a woke and tried an effect with the old fence: refused (LeaseLost), the effect did not run');
      await b.complete();
    }, SLOW);

    let resumed: Run | null = null;
    let ledger = '';
    let runIdU = '';
    it('unknown-outcome: worker dies after a real file write, before recording it; the next worker reconciles it by the file in the sandbox', async (ctx) => {
      need(ctx);
      ledger = join(mkdtempSync(join(tmpdir(), 'hennesey-ledger-')), 'ledger.txt');
      writeFileSync(ledger, '');
      runIdU = `verify-unknown-${id}-${Date.now()}`;
      const a = spawnWorker(WORKER, workerEnv({ RUN_ID: runIdU, LEDGER: ledger, WORKER_ID: `${id}-a` }));
      await a.waitFor(/EXECUTED_NOW_CRASHING/, SLOW);
      await a.exited;
      log(id, 'worker a wrote report.txt in the sandbox and died before recording the outcome');
      resumed = await client(`${id}-b`).resumeRun(runIdU, { restore: 'none', timeoutMs: SLOW });
      const rec = resumed.resumeInfo!.recovery.reconciled;
      log(id, `worker b reconciled ${rec.length} unknown effect(s): ${rec.map((r) => r.result).join(', ')}`);
      expect(rec.map((r) => r.result)).toEqual(['happened']);
      expect(await resumed.readText('report.txt')).toBe('quarterly numbers');
    }, SLOW);

    it('duplicate-effect: the retried job asks for the same write again; it is not executed a second time', async (ctx) => {
      need(ctx);
      expect(resumed).not.toBeNull();
      const run = resumed!;
      const path = `${run.workspacePath}/report.txt`;
      await run.effect(
        'send-report',
        { path, sandbox_path: path, sha256: sha256Hex(enc('quarterly numbers')) },
        async () => {
          writeFileSync(ledger, readFileSync(ledger, 'utf8') + 'send-report\n');
          await run.adapter.writeFile(run.sandbox.id, path, 'quarterly numbers');
          return { path };
        },
        { idempotencyKey: `${runIdU}:send-report`, effectType: 'fs.write' },
      );
      const runs = readFileSync(ledger, 'utf8').split('\n').filter((x) => x === 'send-report').length;
      const entries = (await new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false }).journal(run.id)).filter((e) => e.name === 'send-report');
      log(id, `send-report executed ${runs} time(s); journal entries: ${entries.length} (${entries.map((e) => `${e.state} by ${e.resolved_by}`).join(', ')})`);
      expect(runs).toBe(1);
      expect(entries).toHaveLength(1);
      expect(entries[0].state).toBe('confirmed');
      await run.complete();
    }, SLOW);
  });
}
