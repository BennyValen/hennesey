/**
 * The MCP server against a real local control plane: protocol handshake, read-only by default,
 * explain_run, and propose_resolution creating a pending approval that only a human can turn into
 * a resolution. Plus one round trip over the real stdio transport.
 */
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startLocalControlPlane, type LocalControlPlane } from '@hennesey/local-server/node';
import { createMcpServer } from '../src/index.js';

let cp: LocalControlPlane;
let runId = '';
let entryId = '';

async function api(method: string, path: string, body?: unknown, token = cp.apiKey, headers: Record<string, string> = {}) {
  const r = await fetch(`${cp.url}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, json: (await r.json()) as Record<string, any> };
}

beforeAll(async () => {
  cp = await startLocalControlPlane({ dataDir: null });
  runId = `mcp-run-${Date.now()}`;
  const lease = (await api('POST', '/v1/leases', { sandbox_id: 'mcp-sbx', provider: 'mock', worker_id: 'w1', agent_run_id: runId })).json.lease;
  const fence = { 'x-hennesey-lease-id': lease.lease_id, 'x-hennesey-worker-id': 'w1', 'x-hennesey-lease-version': String(lease.version) };
  const intent = await api('POST', '/v1/journal', { run_id: runId, name: 'charge card $42.00', params: { amount: 4200 }, idempotency_key: 'order-42' }, cp.apiKey, fence);
  entryId = intent.json.entry.entry_id;
  // The worker died between the charge and recording it: the entry's outcome is unknown.
  await cp.db.query(`update hennesey.journal_entries set state = 'unknown' where entry_id = $1`, [entryId]);
});
afterAll(async () => {
  await cp?.close();
});

const call = async (s: ReturnType<typeof createMcpServer>, name: string, args: Record<string, unknown> = {}) => (await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }))!.result as any;

describe('hennesey MCP server', () => {
  it('handshakes, and is read-only by default', async () => {
    const s = createMcpServer({ url: cp.url, apiKey: cp.apiKey });
    const init = (await s.handle({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } } }))!.result as any;
    expect(init.protocolVersion).toBe('2025-06-18');
    expect(init.serverInfo.name).toBe('hennesey');
    expect(await s.handle({ jsonrpc: '2.0', method: 'notifications/initialized' })).toBeNull();
    const list = (await s.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' }))!.result as any;
    expect(list.tools.map((t: { name: string }) => t.name).sort()).toEqual(['explain_run', 'get_lease', 'get_run', 'list_runs', 'list_unknown_outcomes']);
    expect(list.tools.every((t: { annotations: { readOnlyHint: boolean } }) => t.annotations.readOnlyHint)).toBe(true);
    const refused = await call(s, 'propose_resolution', { entry_id: entryId, action: 'happened', reason: 'x' });
    expect(refused.isError).toBe(true);
    expect(refused.content[0].text).toMatch(/HENNESEY_MCP_SCOPE=propose/);
  });

  it('reads runs, unknown outcomes and leases, and explains a run in plain English', async () => {
    const s = createMcpServer({ url: cp.url, apiKey: cp.apiKey });
    const runs = await call(s, 'list_runs');
    expect(runs.structuredContent.runs.some((r: { run_id: string }) => r.run_id === runId)).toBe(true);
    const unknown = await call(s, 'list_unknown_outcomes');
    expect(unknown.structuredContent.count).toBe(1);
    expect(unknown.structuredContent.entries[0]).toMatchObject({ entry_id: entryId, idempotency_key: 'order-42' });
    const ex = await call(s, 'explain_run', { run_id: runId });
    expect(ex.structuredContent.summary).toContain('Needs attention: "charge card $42.00"');
    expect(ex.structuredContent.summary).toContain('order-42');
    const bad = await call(s, 'get_lease', { lease_id: 'lse_nope' });
    expect(bad.isError).toBe(true);
    expect(bad.structuredContent.error.fix).toBeTruthy();
  });

  it('propose_resolution on the local server: a plain HostedOnly answer, and nothing changes', async () => {
    // Proposals (a human approves a resolution an agent proposed) are part of the hosted service; the
    // hosted test suite covers the full flow. Locally the tool says so and leaves the entry unknown.
    const s = createMcpServer({ url: cp.url, apiKey: cp.apiKey, scope: 'propose' });
    const r = await call(s, 'propose_resolution', { entry_id: entryId, action: 'happened', reason: 'provider shows ch_1 for key order-42' });
    expect(r.isError).toBe(true);
    expect(JSON.stringify(r.structuredContent ?? r.content)).toMatch(/HostedOnly|hosted/);
    expect((await api('GET', `/v1/journal/${entryId}`)).json.entry.state).toBe('unknown');
  });

  it('speaks newline-delimited JSON-RPC over stdio', async () => {
    const child = spawn(process.execPath, ['--conditions=hennesey-src', '--import', 'tsx', join(__dirname, '..', 'src', 'bin.ts')], {
      cwd: join(__dirname, '..'),
      env: { ...process.env, HENNESEY_URL: cp.url, HENNESEY_API_KEY: cp.apiKey },
    });
    const lines: string[] = [];
    let buf = '';
    const got = new Promise<void>((resolve) => {
      child.stdout.on('data', (d) => {
        buf += d;
        const parts = buf.split('\n');
        buf = parts.pop()!;
        lines.push(...parts.filter(Boolean));
        if (lines.length >= 2) resolve();
      });
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } })}\n`);
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'list_unknown_outcomes', arguments: {} } })}\n`);
    await got;
    child.kill();
    const [init, res] = lines.map((l) => JSON.parse(l));
    expect(init.result.protocolVersion).toBe('2024-11-05');
    expect(res.id).toBe(2);
    expect(res.result.structuredContent).toHaveProperty('count');
  }, 30_000);
});
