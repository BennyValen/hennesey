import { appendFileSync } from 'node:fs';
import { createAdapter, LocalAdapter } from '@hennesey/adapters';
import type { ProviderName } from '@hennesey/core';
import { sha256Hex } from '@hennesey/core';
import { Hennesey, type Run } from 'hennesey';

export { sha256Hex };

export const env = (k: string): string => {
  const v = process.env[k];
  if (!v) throw new Error(`missing env ${k}`);
  return v;
};

/** PROVIDER=local (default) | e2b | fly: the same worker scripts drive real providers. */
export function workerAdapter() {
  const provider = (process.env.PROVIDER ?? 'local') as ProviderName;
  return provider === 'local' ? new LocalAdapter({ root: env('SANDBOX_ROOT') }) : createAdapter(provider, {});
}

export function workerClient(): Hennesey {
  return new Hennesey({
    url: env('HENNESEY_URL'),
    apiKey: env('HENNESEY_API_KEY'),
    config: false,
    adapter: workerAdapter(),
    workerId: process.env.WORKER_ID,
    pollIntervalMs: 100,
  });
}

const TTL = Number(process.env.LEASE_TTL_MS ?? 1500); // real providers are slower: the provider suite raises this
export const FAST_LEASE = { ttlMs: TTL, heartbeatIntervalMs: Math.max(100, Math.floor(TTL / 5)), transferGracePeriodMs: 8000 };

export function say(line: string): void {
  process.stdout.write(`${line}\n`);
}

/** Hard crash, the way a power cut or OOM kill looks to the system. */
export function crash(): never {
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

export const enc = (s: string) => new TextEncoder().encode(s);

/**
 * The 3-step job used by scenario 1. Each step is a file write through the intent
 * journal (effect type fs.write) and appends to an external ledger so the test can
 * count how many times each step really executed.
 */
export async function runJob(run: Run, ledger: string, o: { hangInStep3?: boolean } = {}): Promise<void> {
  const step = async (n: number, content: string) => {
    const path = `${run.workspacePath}/step${n}.txt`;
    const prev = await run.adapter.readFile(run.sandbox.id, path);
    await run.effect(
      `step${n}`,
      { path, sandbox_path: path, sha256: sha256Hex(enc(content)), $observed: { previous_sha256: prev ? sha256Hex(prev) : null } },
      async () => {
        appendFileSync(ledger, `step${n}\n`);
        if (n === 3 && o.hangInStep3) {
          await run.adapter.writeFile(run.sandbox.id, path, 'PARTIAL');
          say('STEP3_STARTED');
          await new Promise(() => {}); // hang until killed
        }
        await run.adapter.writeFile(run.sandbox.id, path, content);
        return { step: n };
      },
      { idempotencyKey: `${run.id}:step${n}`, effectType: 'fs.write' },
    );
    say(`STEP${n}_DONE`);
  };
  await step(1, 'one');
  await step(2, 'two');
  await run.checkpoint('after-step-2');
  say('CHECKPOINT_DONE');
  await step(3, 'three');
}
