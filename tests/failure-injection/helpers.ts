import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey, type HenneseyOptions } from 'hennesey';


export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const WORKERS = join(dirname(fileURLToPath(import.meta.url)), 'workers');

/** Fast lease timings so failure scenarios finish in seconds. */
export const FAST_LEASE = { ttlMs: 1500, heartbeatIntervalMs: 300, transferGracePeriodMs: 8000 };

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Proof page data. When HENNESEY_PROOF_OUT is set (by `pnpm proof`), scenarios append what they
 * measured as JSON lines; normal test runs write nothing. Keys: recover_ms (null when the scenario
 * has no recovery), duplicate_effects, data_lost, plus scenario-specific counts.
 */
export function proof(scenario: number, metrics: Record<string, number | string | boolean | null>): void {
  const out = process.env.HENNESEY_PROOF_OUT;
  if (!out) return;
  appendFileSync(out, JSON.stringify({ scenario, at: new Date().toISOString(), ...metrics }) + '\n');
}

export function tempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), `hennesey-${prefix}-`));
}

/** Server for a scenario: the open-source local server (PGlite, in memory), started fresh for each test file. */
export async function startControlPlane(): Promise<LocalControlPlane> {
  return startLocalControlPlane({ dataDir: null, port: 0 });
}

export function client(cp: LocalControlPlane, o: Omit<HenneseyOptions, 'url' | 'apiKey' | 'config'> = {}): Hennesey {
  return new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false, pollIntervalMs: 100, ...o });
}

export interface WorkerProcess {
  child: ChildProcess;
  lines: string[];
  waitFor(re: RegExp, timeoutMs?: number): Promise<RegExpMatchArray>;
  kill(): Promise<void>;
  exited: Promise<number | null>;
}

/** Spawn a TypeScript worker script as a real OS process (so we can really kill it). */
export function spawnWorker(script: string, env: Record<string, string>): WorkerProcess {
  const child = spawn(process.execPath, ['--conditions=hennesey-src', '--import', 'tsx', isAbsolute(script) ? script : join(WORKERS, script)], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const lines: string[] = [];
  const waiters: Array<{ re: RegExp; resolve: (m: RegExpMatchArray) => void }> = [];
  let buf = '';
  let stderr = '';
  child.stdout!.on('data', (d) => {
    buf += d;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).replace(/\r$/, '');
      buf = buf.slice(i + 1);
      lines.push(line);
      for (const w of [...waiters]) {
        const m = line.match(w.re);
        if (m) {
          waiters.splice(waiters.indexOf(w), 1);
          w.resolve(m);
        }
      }
    }
  });
  child.stderr!.on('data', (d) => (stderr += d));
  const exited = new Promise<number | null>((r) => child.on('exit', (code) => r(code)));
  return {
    child,
    lines,
    exited,
    waitFor(re, timeoutMs = 30_000) {
      for (const l of lines) {
        const m = l.match(re);
        if (m) return Promise.resolve(m);
      }
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timed out waiting for ${re} from ${script}.\nstdout:\n${lines.join('\n')}\nstderr:\n${stderr}`)), timeoutMs);
        waiters.push({
          re,
          resolve: (m) => {
            clearTimeout(t);
            resolve(m);
          },
        });
        exited.then((code) => {
          clearTimeout(t);
          reject(new Error(`${script} exited (code ${code}) before printing ${re}.\nstdout:\n${lines.join('\n')}\nstderr:\n${stderr}`));
        });
      });
    },
    async kill() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await exited;
    },
  };
}
