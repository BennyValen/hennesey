/**
 * Shared pieces of the verification suite (brief 14). One standard, "Verified": the four failure
 * scenarios below pass against the real product, in a recorded run.
 *
 *   kill-worker       the worker is killed (SIGKILL) mid-task; the next worker takes over the lease
 *   stale-fence       a late call carrying the old worker's fence is refused by the server
 *   unknown-outcome   an effect that ran just before the crash is reconciled with the real system
 *   duplicate-effect  no side effect ran twice
 *
 * Off unless HENNESEY_VERIFY is set (`pnpm verify` sets it), so plain `pnpm test` never touches a
 * provider. HENNESEY_VERIFY=all runs every integration whose keys are present; or name them:
 * HENNESEY_VERIFY=e2b,temporal. Results: `pnpm verify` turns the vitest report and the lines written
 * here into verification.json (scripts/verify.ts). Guide: docs/verification.md.
 */
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { createAdapter, SandboxJanitor } from '@hennesey/adapters';
import type { ProviderName } from '@hennesey/core';
import type { LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey } from 'hennesey';

export type IntegrationId = 'e2b' | 'fly-sprites' | 'daytona' | 'docker' | 'temporal' | 'inngest' | 'langgraph' | 'openai-agents';
export type SandboxId = 'e2b' | 'fly-sprites' | 'daytona' | 'docker';

export const SCENARIOS = {
  'kill-worker': 'Worker killed mid-task; the next worker takes over the lease',
  'stale-fence': 'A late call with the old fence is refused',
  'unknown-outcome': 'An effect cut off by the crash is reconciled with the real system',
  'duplicate-effect': 'No side effect ran twice',
} as const;
export type ScenarioId = keyof typeof SCENARIOS;

/** Sandbox integration id -> adapter name and the key it needs. */
export const SANDBOXES: Record<SandboxId, { provider: ProviderName; name: string; key: string | null }> = {
  e2b: { provider: 'e2b', name: 'E2B', key: 'E2B_API_KEY' },
  'fly-sprites': { provider: 'fly', name: 'Fly Sprites', key: 'SPRITES_TOKEN' },
  daytona: { provider: 'daytona', name: 'Daytona', key: 'DAYTONA_API_KEY' },
  docker: { provider: 'docker', name: 'Docker', key: null },
};

/** Which real sandbox each orchestrator or framework is paired with (override: VERIFY_PAIR_TEMPORAL=fly-sprites). */
export const DEFAULT_PAIRING: Record<'temporal' | 'inngest' | 'langgraph' | 'openai-agents', SandboxId> = {
  temporal: 'e2b',
  inngest: 'daytona',
  langgraph: 'e2b',
  'openai-agents': 'daytona',
};

export function pairingFor(id: keyof typeof DEFAULT_PAIRING): SandboxId {
  const v = process.env[`VERIFY_PAIR_${id.toUpperCase().replace(/-/g, '_')}`] as SandboxId | undefined;
  return v && v in SANDBOXES ? v : DEFAULT_PAIRING[id];
}

let dockerOk: boolean | null = null;
/** Is a Docker daemon reachable? (`docker info`, async: never spawnSync next to a control plane.) */
export async function dockerAvailable(): Promise<boolean> {
  if (dockerOk !== null) return dockerOk;
  dockerOk = await new Promise<boolean>((resolve) => {
    const c = spawn('docker', ['info', '--format', '{{.ServerVersion}}'], { stdio: 'ignore', windowsHide: true });
    c.on('error', () => resolve(false));
    c.on('exit', (code) => resolve(code === 0));
  });
  return dockerOk;
}

/**
 * A provider that refuses to create sandboxes for account reasons (free credit used up, no payment
 * method, quota) blocks the run: it says nothing about Hennesey, so the integration is reported as
 * "not run" with this reason, never as failing. Any other error is left to fail the scenarios.
 */
const ACCOUNT_REFUSAL = /HTTP 40[23]|HTTP 429|payment|trial|credit|quota|billing|insufficient/i;
const preflights = new Map<SandboxId, Promise<string | null>>();

async function preflight(s: SandboxId): Promise<string | null> {
  const adapter = createAdapter(SANDBOXES[s].provider, {});
  let id: string | null = null;
  try {
    id = (await adapter.create({ metadata: { purpose: 'hennesey-verify-preflight' } })).id;
    return null;
  } catch (e) {
    const msg = String((e as Error)?.message ?? e);
    if (!ACCOUNT_REFUSAL.test(msg)) return null;
    // A fixed, plain sentence (it is shown on the website): provider messages can carry account names
    // and checkout links, and a status code means nothing to most readers.
    return `${SANDBOXES[s].name} would not create a sandbox for our account (its free usage is used up or it needs a payment method), so the tests could not run`;
  } finally {
    if (id) await adapter.destroy(id).catch(() => undefined);
  }
}

/** Why a sandbox cannot run here, or null if it can: a missing key or daemon, or an account refusal. */
export async function sandboxBlocker(s: SandboxId): Promise<string | null> {
  const k = SANDBOXES[s].key;
  if (k && !process.env[k]) return `${k} is not set`;
  if (!k && !(await dockerAvailable())) return 'no Docker daemon reachable';
  if (!preflights.has(s)) preflights.set(s, preflight(s));
  return preflights.get(s)!;
}

/** Requested integrations: HENNESEY_VERIFY=all | comma list. Empty: the suite is skipped. */
export function requested(id: IntegrationId): boolean {
  const v = (process.env.HENNESEY_VERIFY ?? '').trim();
  if (!v) return false;
  if (v === 'all') return true;
  return v.split(',').map((s) => s.trim()).includes(id);
}

// ------------------------------------------------------------------ the record of the run

const OUT = process.env.HENNESEY_VERIFY_OUT;
if (OUT && !existsSync(OUT)) mkdirSync(OUT, { recursive: true });

/** One line of the published run log. Never pass a secret here. */
export function log(id: IntegrationId, line: string): void {
  const text = `${new Date().toISOString()} [${id}] ${line}`;
  console.log(text);
  if (OUT) appendFileSync(join(OUT, 'log.txt'), text + '\n');
}

/** What ran, on what: read by scripts/verify.ts for the detail view. */
export function meta(id: IntegrationId, data: { pairing?: string; runtime?: string; model?: string | null; blocked?: string | null; notes?: string[] }): void {
  if (OUT) appendFileSync(join(OUT, 'meta.jsonl'), JSON.stringify({ id, ...data }) + '\n');
}

// ------------------------------------------------------------------ a stand-in payment provider

/**
 * A tiny payment API that honours idempotency keys, like Stripe does: POST /charges creates one
 * charge per Idempotency-Key, GET /charges/<key> looks one up. It counts real creations, which is
 * how the suite proves a charge happened once. (The integration under test is real; the payee is
 * this stand-in so a run costs nothing.)
 */
export async function startPayments(): Promise<{ url: string; created: () => number; close: () => void }> {
  const charges = new Map<string, { id: string; amount: unknown }>();
  let created = 0;
  const server: Server = createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      const send = (code: number, body: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      if (req.method === 'GET' && req.url?.startsWith('/charges/')) {
        const c = charges.get(decodeURIComponent(req.url.slice('/charges/'.length)));
        return c ? send(200, c) : send(404, { error: 'not found' });
      }
      const key = String(req.headers['idempotency-key'] ?? '');
      if (!key) return send(400, { error: 'Idempotency-Key required' });
      if (!charges.has(key)) charges.set(key, { id: `ch_${++created}`, amount: (JSON.parse(b || '{}') as { amount?: unknown }).amount ?? null });
      send(200, charges.get(key));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, created: () => created, close: () => server.close() };
}

// ------------------------------------------------------------------ the late call

export interface Fence {
  lease_id: string;
  worker_id: string;
  version: number;
}

/**
 * Send a write the old worker could have had in flight: a journal intent carrying its fence. The
 * server must refuse it, because another worker now holds the lease.
 */
export async function lateCall(cp: LocalControlPlane, fence: Fence, runId: string): Promise<{ status: number; code: string | null }> {
  const res = await fetch(`${cp.url}/v1/journal`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${cp.apiKey}`,
      'content-type': 'application/json',
      'x-hennesey-lease-id': fence.lease_id,
      'x-hennesey-worker-id': fence.worker_id,
      'x-hennesey-lease-version': String(fence.version),
    },
    body: JSON.stringify({ run_id: runId, name: 'late-charge', effect_type: 'http', params: { amount: 4200 }, idempotency_key: `${runId}:late-charge` }),
  });
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: string } };
  return { status: res.status, code: body.error?.code ?? null };
}

/** Parse "FENCE {...}" printed by a worker. */
export function fenceFrom(lines: string[]): Fence {
  const line = lines.find((l) => l.startsWith('FENCE '));
  if (!line) throw new Error('worker never printed its fence');
  return JSON.parse(line.slice('FENCE '.length)) as Fence;
}

// ------------------------------------------------------------------ cleanup

/** Destroy every sandbox a control plane's leases point at (workers create sandboxes in their own processes). */
export async function sweepSandboxes(cp: LocalControlPlane | undefined, label: IntegrationId): Promise<void> {
  if (!cp) return;
  const janitor = new SandboxJanitor();
  const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false });
  const seen = new Set<string>();
  for (const lease of await hn.leases()) {
    if (lease.provider === 'mock' || lease.provider === 'local' || seen.has(lease.sandbox_id)) continue;
    seen.add(lease.sandbox_id);
    janitor.track(createAdapter(lease.provider, {}), lease.sandbox_id);
  }
  const failed = await janitor.destroyAll();
  log(label, failed.length ? `cleanup: could NOT destroy ${failed.join('; ')}` : `cleanup: destroyed ${seen.size} sandbox(es)`);
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait for a file to exist (a worker pauses on it while the suite sends the late call). */
export async function waitForFile(path: string, timeoutMs: number): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (!existsSync(path)) {
    if (Date.now() > until) throw new Error(`timed out waiting for ${path}`);
    await sleep(100);
  }
}
