import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { loadConfig } from 'hennesey';
import { runDemo, runDoctor, runInit } from '../src/index.js';

const strip = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, ''); // eslint-disable-line no-control-regex
const capture = () => {
  const lines: string[] = [];
  return { out: (l = '') => void lines.push(strip(l)), text: () => lines.join('\n') };
};

describe('hennesey demo', () => {
  it('shows a worker dying mid-payment and a second worker recovering with exactly one charge', async () => {
    const cap = capture();
    const r = await runDemo({
      out: cap.out,
      fast: true,
      workerCommand: [process.execPath, '--conditions=hennesey-src', '--import', 'tsx', join(__dirname, '..', 'src', 'bin.ts'), 'demo-worker'],
    });
    expect(r.charges).toBe(1);
    expect(r.emails).toBe(1);
    expect(r.zombieRejected).toBe(true);
    expect(r.journal.every((e) => e.state === 'confirmed')).toBe(true);
    const text = cap.text();
    expect(text).toContain('KILLED');
    expect(text).toContain('LeaseExpired');
    expect(text).toContain('reconciled "charge card $42.00" -> happened');
    expect(text).toContain('NOT run again');
    expect(text.indexOf('replaying ch_1')).toBeGreaterThan(text.indexOf('UNKNOWN'));
  }, 90_000);
});

describe('hennesey init + doctor', () => {
  let cp: LocalControlPlane;
  beforeAll(async () => {
    cp = await startLocalControlPlane({ dataDir: null });
  });
  afterAll(async () => {
    await cp?.close();
  });

  it('init writes a config that loads, and doctor passes against a running control plane', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hennesey-cli-'));
    const cap = capture();
    const file = runInit(cap.out, dir);
    expect(readFileSync(file, 'utf8')).toContain('control_plane:');
    process.env.HENNESEY_URL = cp.url;
    try {
      const cfg = loadConfig(file);
      expect(cfg.control_plane.url).toBe(cp.url);
      expect(cfg.policies).toHaveLength(2);
      const doc = capture();
      const res = await runDoctor({ config: file, out: doc.out });
      expect(doc.text()).toContain('Control plane reachable');
      expect(doc.text()).toContain('API key accepted');
      expect(doc.text()).toContain('not synced'); // config policies not pushed yet: a suggestion, not a failure
      expect(res.failures).toEqual([]);
      expect(res.ok).toBe(true);
    } finally {
      delete process.env.HENNESEY_URL;
    }
  });

  it('doctor explains an unreachable control plane in plain English', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'hennesey-cli-'));
    const file = runInit(() => {}, dir);
    process.env.HENNESEY_URL = 'http://127.0.0.1:1';
    try {
      const doc = capture();
      const res = await runDoctor({ config: file, out: doc.out });
      expect(res.ok).toBe(false);
      expect(doc.text()).toContain('Cannot reach the control plane');
      expect(doc.text()).toContain('hennesey dev');
    } finally {
      delete process.env.HENNESEY_URL;
    }
  });
});

describe('hennesey doctor latency check', () => {
  it('warns when control plane calls are slow and names the Vercel function region', async () => {
    const { createServer } = await import('node:http');
    const srv = createServer((req, res) => {
      setTimeout(() => {
        res.writeHead(req.url === '/v1/health' ? 200 : 401, { 'content-type': 'application/json', 'x-vercel-id': 'bom1::iad1::abc-123' });
        res.end(req.url === '/v1/health' ? JSON.stringify({ ok: true, db: 'ok', migrations_pending: [] }) : JSON.stringify({ error: { code: 'Unauthorized', message: 'no', details: {} } }));
      }, 600);
    });
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as { port: number }).port;
    const dir = mkdtempSync(join(tmpdir(), 'hennesey-cli-slow-'));
    const file = runInit(() => {}, dir);
    process.env.HENNESEY_URL = `http://127.0.0.1:${port}`;
    try {
      const doc = capture();
      const res = await runDoctor({ config: file, out: doc.out });
      const w = res.warnings.find((x) => x.includes('Control plane calls are slow'));
      expect(w).toBeTruthy();
      expect(w).toContain('Vercel function region iad1');
      expect(doc.text()).toContain('vercel.json');
    } finally {
      delete process.env.HENNESEY_URL;
      srv.close();
    }
  }, 30_000);
});

describe('hennesey approve on the local server (one local approver: the project key)', () => {
  it('approve --token <project key> resolves a request; approver and key management answer HostedOnly', async () => {
    const { writeFileSync } = await import('node:fs');
    const { MockAdapter } = await import('@hennesey/adapters');
    const { Hennesey } = await import('hennesey');
    const { runApproversCreate, runKeysRotate, runVote } = await import('../src/commands/misc.js');
    const cpl = await startLocalControlPlane({ dataDir: null });
    const dir = mkdtempSync(join(tmpdir(), 'hennesey-approve-'));
    const file = join(dir, 'hennesey.config.yaml');
    writeFileSync(
      file,
      `control_plane:
  url: ${cpl.url}
  api_key: ${cpl.apiKey}
policies:
  - action: deploy.production
    approvers: [role:admin]
    quorum: 1
    expires_in: 1h
users:
  alice: { roles: [admin] }
`,
    );
    try {
      const hn = new Hennesey({ config: file, adapter: new MockAdapter() });
      await hn.syncPolicies();
      const run = await hn.startRun();
      const first = await run.requestApproval('deploy.production', { version: '1' });
      const vote = capture();
      await runVote(vote.out, 'approve', first.approval!.approval_id, { config: file, token: cpl.apiKey });
      expect(vote.text()).toContain('approved');
      await expect(runApproversCreate(() => {}, { config: file, user: 'alice', roles: 'admin' })).rejects.toThrow(/hosted/i);
      await expect(runKeysRotate(() => {}, { config: file, revokeCurrent: true })).rejects.toThrow(/hosted/i);
      run.stop();
    } finally {
      await cpl.close();
    }
  }, 30_000);
});

describe('hennesey doctor --cleanup', () => {
  it('destroys local sandboxes no active lease uses, keeps the rest, and refuses without a control plane', async () => {
    const { mkdtempSync: mk, writeFileSync } = await import('node:fs');
    const { LocalAdapter } = await import('@hennesey/adapters');
    const { Hennesey } = await import('hennesey');
    const { runCleanup } = await import('../src/index.js');
    const cpl = await startLocalControlPlane({ dataDir: null });
    const dir = mk(join(tmpdir(), 'hennesey-cleanup-'));
    const root = join(dir, 'sandboxes');
    const file = join(dir, 'hennesey.config.yaml');
    const yamlRoot = root.split(sep).join('/');
    writeFileSync(file, `control_plane:\n  url: ${cpl.url}\n  api_key: ${cpl.apiKey}\nsandbox:\n  provider: local\nproviders:\n  local:\n    root: ${yamlRoot}\n`);
    try {
      const local = new LocalAdapter({ root });
      const hn = new Hennesey({ url: cpl.url, apiKey: cpl.apiKey, config: false, adapter: local });
      const run = await hn.startRun({ lease: { ttlMs: 60_000, heartbeatIntervalMs: 10_000, transferGracePeriodMs: 1000 } });
      const orphan = await local.create();
      // Never touch real providers from a test, even when .env has their keys.
      const young = capture();
      const r0 = await runCleanup({ config: file, out: young.out, providers: ['local'] });
      expect(r0.destroyed).toBe(0); // a brand-new sandbox may be about to get its lease
      expect(young.text()).toContain('created too recently');
      const cap = capture();
      const r = await runCleanup({ config: file, out: cap.out, providers: ['local'], olderThanMinutes: 0 });
      expect(r.destroyed).toBe(1);
      expect(await local.isAlive(orphan.id)).toBe(false);
      expect(await local.isAlive(run.sandbox.id)).toBe(true);
      expect(cap.text()).toContain('an active lease is using it');
      run.stop();
      writeFileSync(file, `control_plane:\n  url: http://127.0.0.1:1\nsandbox:\n  provider: local\nproviders:\n  local:\n    root: ${yamlRoot}\n`);
      const cap2 = capture();
      const r2 = await runCleanup({ config: file, out: cap2.out, providers: ['local'], olderThanMinutes: 0 });
      expect(r2.destroyed).toBe(0);
      expect(cap2.text()).toContain('Nothing was destroyed');
      expect(await local.isAlive(run.sandbox.id)).toBe(true);
    } finally {
      await cpl.close();
    }
  });
});
