/**
 * Verification: Inngest + a real sandbox (default Daytona; VERIFY_PAIR_INNGEST=<sandbox> to change).
 * A real Inngest app runs a function whose step holds a Hennesey lease on the sandbox, writes a
 * receipt into it and charges a card; the app process is killed (SIGKILL) right after the charge.
 * Inngest's real dev server (`inngest dev`) retries the step on a restarted app, which claims the lease.
 * Inngest Cloud is not run: it must reach the app over the internet (see docs/verification.md).
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { Hennesey } from 'hennesey';
import { spawnWorker } from '../../../../tests/failure-injection/helpers.js';
import { fenceFrom, lateCall, log, meta, pairingFor, requested, sandboxBlocker, SANDBOXES, startPayments, sweepSandboxes } from '../../../../tests/verification/harness.js';

const SLOW = 600_000;
const APP = fileURLToPath(new URL('./inngest/app.ts', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url));
const pair = pairingFor('inngest');
const sandbox = SANDBOXES[pair];

/** The inngest-cli binary installed by pnpm (public repo or the private workspace around it). */
function inngestBinary(): string | null {
  for (const root of [repoRoot, join(repoRoot, '..')]) {
    const pnpmDir = join(root, 'node_modules', '.pnpm');
    if (!existsSync(pnpmDir)) continue;
    const dir = readdirSync(pnpmDir).find((d) => d.startsWith('inngest-cli@'));
    if (!dir) continue;
    const bin = join(pnpmDir, dir, 'node_modules', 'inngest-cli', 'bin', process.platform === 'win32' ? 'inngest.exe' : 'inngest');
    if (existsSync(bin)) return bin;
  }
  return null;
}

const freePort = () =>
  new Promise<number>((resolve) => {
    const s = createNetServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as AddressInfo).port;
      s.close(() => resolve(p));
    });
  });

type Out = { chargeId: string; attempt: number; sandboxId: string; receipt: string | null };

describe.skipIf(!requested('inngest'))('verify inngest', () => {
  let cp: LocalControlPlane;
  let payments: Awaited<ReturnType<typeof startPayments>>;
  let blocked: string | null = null;
  const children: ChildProcess[] = [];
  const st: { late?: { status: number; code: string | null }; out?: Out; sandboxA?: string; inngestRunId?: string; ledger?: string; created?: number; status?: string } = {};

  beforeAll(async () => {
    const bin = inngestBinary();
    blocked = (await sandboxBlocker(pair)) ?? (bin ? null : 'inngest-cli binary not installed');
    meta('inngest', { pairing: `Inngest + ${sandbox.name}`, runtime: 'Inngest dev server (inngest-cli)', blocked, notes: ['Inngest Cloud not run: it needs a public URL for the app'] });
    if (blocked) return log('inngest', `blocked: ${blocked}`);
    cp = await startLocalControlPlane({ dataDir: null });
    payments = await startPayments();
  }, 120_000);

  afterAll(async () => {
    for (const c of children) if (c.exitCode === null) c.kill('SIGKILL');
    await sweepSandboxes(cp, 'inngest');
    payments?.close();
    await cp?.close();
  }, SLOW);

  const need = (ctx: { skip: (note?: string) => void }) => {
    if (blocked) ctx.skip(`not run: ${blocked}`);
  };

  it('kill-worker: the Inngest app is killed mid-step; Inngest retries the step on a new app process, which takes over the lease on the same sandbox', async (ctx) => {
    need(ctx);
    const bin = inngestBinary()!;
    const ledger = join(mkdtempSync(join(tmpdir(), 'hennesey-ledger-')), 'ledger.txt');
    writeFileSync(ledger, '');
    const go = join(mkdtempSync(join(tmpdir(), 'hennesey-go-')), 'go');
    const [appPort, devPort, gw, gwGrpc, exGrpc] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()]);
    const devUrl = `http://127.0.0.1:${devPort}`;
    const appEnv = {
      HENNESEY_URL: cp.url,
      HENNESEY_API_KEY: cp.apiKey,
      PROVIDER: sandbox.provider,
      PAYMENTS_URL: payments.url,
      LEDGER: ledger,
      APP_PORT: String(appPort),
      INNGEST_DEV: '1',
      INNGEST_BASE_URL: devUrl,
    };
    const a = spawnWorker(APP, { ...appEnv, WORKER_ID: 'inngest-app-a', CRASH: '1' });
    await a.waitFor(/APP_READY/, 120_000);
    const dev = spawn(
      bin,
      ['dev', '--no-discovery', '-u', `http://127.0.0.1:${appPort}/api/inngest`, '--port', String(devPort), '--retry-interval', '2', '--poll-interval', '1',
        '--connect-gateway-port', String(gw), '--connect-gateway-grpc-port', String(gwGrpc), '--connect-executor-grpc-port', String(exGrpc)],
      { stdio: 'ignore', windowsHide: true },
    );
    children.push(dev);
    const deadline = Date.now() + 90_000;
    for (;;) {
      try {
        if (JSON.stringify(await fetch(`${devUrl}/dev`).then((r) => r.json())).includes('verify-checkout')) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error('Inngest dev server never synced the app');
      await new Promise((r) => setTimeout(r, 500));
    }
    log('inngest', 'Inngest dev server up and synced with the app');
    const before = payments.created();
    const sent = (await fetch(`${devUrl}/e/test`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ name: 'verify/checkout', data: { orderId: 'o-9', amount: 900 } }) }).then((r) => r.json())) as { ids: string[] };
    const start = await a.waitFor(/STEP_START attempt=0 run=(\S+) sandbox=(\S+)/, SLOW);
    st.inngestRunId = start[1];
    st.sandboxA = start[2];
    log('inngest', `function run ${st.inngestRunId} started; app a holds the lease on ${sandbox.name} sandbox ${st.sandboxA}`);
    await a.waitFor(/CHARGED_NOW_CRASHING/, SLOW);
    await a.exited;
    const fence = fenceFrom(a.lines);
    log('inngest', 'app a charged the card and was killed (SIGKILL) before the step returned');

    const b = spawnWorker(APP, { ...appEnv, WORKER_ID: 'inngest-app-b', GO_FILE: go });
    await b.waitFor(/CLAIMED/, SLOW);
    log('inngest', 'Inngest retried the step on app b, which claimed the lease');
    st.late = await lateCall(cp, fence, `inngest:${st.inngestRunId}`);
    log('inngest', `late call with app a's fence (version ${fence.version}): HTTP ${st.late.status} ${st.late.code}`);
    writeFileSync(go, 'go');
    const done = await b.waitFor(/FUNCTION_DONE (.*)/, SLOW);
    st.out = JSON.parse(done[1]) as Out;
    let status = '';
    const until = Date.now() + 60_000;
    while (Date.now() < until) {
      const runs = (await fetch(`${devUrl}/v1/events/${sent.ids[0]}/runs`).then((r) => r.json())) as { data?: Array<{ status: string }> };
      status = runs.data?.[0]?.status ?? '';
      if (status === 'Completed') break;
      await new Promise((r) => setTimeout(r, 500));
    }
    st.status = status;
    st.ledger = ledger;
    st.created = payments.created() - before;
    log('inngest', `function run ${status}; step finished on attempt ${st.out.attempt} with charge ${st.out.chargeId}, receipt read back from the sandbox`);
    await b.kill();
    expect(status).toBe('Completed');
    expect(st.out.attempt).toBeGreaterThanOrEqual(1);
    expect(st.out.sandboxId).toBe(st.sandboxA);
    expect(st.out.receipt).toBe('order o-9: 900');
  }, SLOW);

  it("stale-fence: a late call carrying the killed app's fence is refused while the retry holds the lease", (ctx) => {
    need(ctx);
    expect(st.late?.status).toBe(409);
    expect(st.late?.code).toBe('LeaseLost');
  });

  it('unknown-outcome: the charge cut off by the crash is reconciled with the payment API, not repeated', async (ctx) => {
    need(ctx);
    const entry = (await new Hennesey({ url: cp.url, apiKey: cp.apiKey, config: false }).journal(`inngest:${st.inngestRunId}`)).find((e) => e.name === 'charge-card')!;
    log('inngest', `charge-card journal entry: ${entry.state}, resolved by ${entry.resolved_by}`);
    expect(entry.state).toBe('confirmed');
    expect(entry.resolved_by).toBe('reconciler');
  });

  it('duplicate-effect: one charge and one receipt write, across both attempts', (ctx) => {
    need(ctx);
    const writes = readFileSync(st.ledger!, 'utf8').split('\n').filter((x) => x === 'write-receipt').length;
    log('inngest', `charges created: ${st.created}; receipt writes executed: ${writes}`);
    expect(st.created).toBe(1);
    expect(writes).toBe(1);
  });
});
