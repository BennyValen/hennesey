/**
 * Inngest + Hennesey, against Inngest's real dev server (`inngest dev`). The app process
 * charges a card inside a step and is killed (SIGKILL) before the step returns. Inngest
 * retries the step on a restarted app; Hennesey claims the lease, reconciles the
 * unknown-outcome entry with the payment provider, and the card is charged once.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey } from 'hennesey';

const here = dirname(fileURLToPath(import.meta.url));
const pkgDir = join(here, '..');
const repoRoot = join(pkgDir, '..', '..');

function inngestBinary(): string | null {
  const pnpmDir = join(repoRoot, 'node_modules', '.pnpm');
  if (!existsSync(pnpmDir)) return null;
  const dir = readdirSync(pnpmDir).find((d) => d.startsWith('inngest-cli@'));
  if (!dir) return null;
  const bin = join(pnpmDir, dir, 'node_modules', 'inngest-cli', 'bin', process.platform === 'win32' ? 'inngest.exe' : 'inngest');
  return existsSync(bin) ? bin : null;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

const bin = inngestBinary();
const children: ChildProcess[] = [];
let cp: LocalControlPlane;
let payments: Server;
let paymentsUrl: string;
let devUrl: string;
let appPort: number;
const charges = new Map<string, { id: string }>();
let created = 0;

function proc(cmd: string, args: string[], env: Record<string, string>, cwd: string) {
  const child = spawn(cmd, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  children.push(child);
  const lines: string[] = [];
  const onData = (d: Buffer) => lines.push(...String(d).split('\n').filter(Boolean));
  child.stdout!.on('data', onData);
  child.stderr!.on('data', onData);
  const exited = new Promise<void>((r) => child.on('exit', () => r()));
  const waitFor = async (text: string, ms = 60_000) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (lines.some((l) => l.includes(text))) return;
      if (child.exitCode !== null) throw new Error(`process exited before "${text}":\n${lines.slice(-30).join('\n')}`);
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`timeout waiting for "${text}":\n${lines.slice(-30).join('\n')}`);
  };
  return { child, lines, waitFor, exited };
}

beforeAll(async () => {
  if (!bin) return;
  cp = await startLocalControlPlane({ dataDir: null });
  payments = createHttpServer((req, res) => {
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
  appPort = await freePort();
}, 120_000);

afterAll(async () => {
  for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
  payments?.close();
  await cp?.close();
});

describe.skipIf(!bin)('Inngest integration (real Inngest dev server)', () => {
  it('the app dies mid-step; Inngest retries the step; Hennesey reconciles; the card is charged once', async () => {
    const shared = {
      HENNESEY_URL: cp.url,
      HENNESEY_API_KEY: cp.apiKey,
      SANDBOX_ROOT: mkdtempSync(join(tmpdir(), 'hennesey-inngest-')),
      PAYMENTS_URL: paymentsUrl,
      APP_PORT: String(appPort),
    };
    const [devPort, gw, gwGrpc, exGrpc] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
    devUrl = `http://127.0.0.1:${devPort}`;
    const appEnv = { ...shared, INNGEST_DEV: '1', INNGEST_BASE_URL: devUrl };
    const appArgs = ['--conditions=hennesey-src', '--import', 'tsx', join(here, 'inngest', 'app.ts')];

    const a = proc(process.execPath, appArgs, { ...appEnv, WORKER_ID: 'inngest-app-a', CRASH_ON_FIRST: '1' }, pkgDir);
    await a.waitFor('APP_READY');
    const dev = proc(
      bin!,
      ['dev', '--no-discovery', '-u', `http://127.0.0.1:${appPort}/api/inngest`, '--port', String(devPort), '--retry-interval', '2', '--poll-interval', '1',
        '--connect-gateway-port', String(gw), '--connect-gateway-grpc-port', String(gwGrpc), '--connect-executor-grpc-port', String(exGrpc)],
      {},
      pkgDir,
    );
    // Wait until the dev server has synced the app's function.
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        const fns = await fetch(`${devUrl}/dev`).then((r) => r.json());
        if (JSON.stringify(fns).includes('checkout')) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`Inngest dev server never synced the app:\n${dev.lines.slice(-30).join('\n')}`);
      await new Promise((r) => setTimeout(r, 500));
    }

    const sent = (await fetch(`${devUrl}/e/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'shop/checkout', data: { orderId: 'o-9', amount: 900 } }) }).then((r) => r.json())) as { ids: string[] };
    expect(sent.ids).toHaveLength(1);
    await a.waitFor('CHARGED_NOW_CRASHING');
    await a.exited;
    expect(created).toBe(1); // the charge really happened before the crash

    const b = proc(process.execPath, appArgs, { ...appEnv, WORKER_ID: 'inngest-app-b' }, pkgDir);
    await b.waitFor('APP_READY');

    let run: { run_id: string; status: string; ended_at: string | null } | undefined;
    const until = Date.now() + 90_000;
    while (Date.now() < until) {
      const runs = (await fetch(`${devUrl}/v1/events/${sent.ids[0]}/runs`).then((r) => r.json())) as { data: typeof run[] };
      run = runs.data?.[0];
      // A failed attempt shows status Failed with ended_at null while the retry is pending.
      if (run && (run.status === 'Completed' || (run.status === 'Failed' && run.ended_at))) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    expect(run?.status).toBe('Completed');
    // The dev server's runs API returns an empty output field, so the app logs its result.
    await b.waitFor('FUNCTION_DONE');
    const output = JSON.parse(b.lines.find((l) => l.startsWith('FUNCTION_DONE'))!.slice('FUNCTION_DONE '.length)) as { chargeId: string; attempt: number };
    expect(output.chargeId).toBe('ch_1');
    expect(output.attempt).toBeGreaterThanOrEqual(1); // Inngest retried the step
    expect(created).toBe(1); // charged once

    const hn = new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false });
    const entry = (await hn.journal(`inngest:${run!.run_id}`)).find((e) => e.name === 'charge-card')!;
    expect(entry.state).toBe('confirmed');
    expect(entry.resolved_by).toBe('reconciler');
  }, 240_000);
});
