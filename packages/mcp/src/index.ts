/**
 * @hennesey/mcp — a Model Context Protocol server for Hennesey (stdio, JSON-RPC 2.0, no dependencies).
 *
 * Read-only by default: list_runs, get_run, list_unknown_outcomes, explain_run, get_lease.
 * With HENNESEY_MCP_SCOPE=propose it also offers propose_resolution, which never changes anything by
 * itself: it creates a pending approval that a human decides in the dashboard (or with an approver
 * token). State-changing actions (resolve, compensate, transfer, release) always go through that
 * human-authority path.
 */

export const MCP_VERSION = '0.4.0';
const PROTOCOL_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

export type Scope = 'read' | 'propose';
export interface McpOptions {
  url: string;
  apiKey: string;
  scope?: Scope;
  fetch?: typeof fetch;
}

type Json = Record<string, unknown>;
type Tool = { name: string; title: string; description: string; inputSchema: Json; readOnly: boolean; run: (args: Json) => Promise<unknown> };

class ApiError extends Error {
  constructor(
    public status: number,
    public body: { code?: string; message?: string; why?: string; fix?: string; retry_safe?: boolean; docs_url?: string },
  ) {
    super(body.message ?? `HTTP ${status}`);
  }
}

export function createMcpServer(o: McpOptions) {
  const f = o.fetch ?? fetch;
  const base = o.url.replace(/\/+$/, '');
  const scope: Scope = o.scope ?? 'read';
  const api = async <T = Json>(method: string, path: string, body?: unknown): Promise<T> => {
    const res = await f(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${o.apiKey}`, ...(body !== undefined ? { 'content-type': 'application/json' } : {}), 'user-agent': `hennesey-mcp/${MCP_VERSION}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new ApiError(res.status, json?.error ?? {});
    return json as T;
  };
  const str = (v: unknown, name: string): string => {
    if (typeof v !== 'string' || !v) throw new ApiError(400, { code: 'ValidationError', message: `${name} is required`, fix: `Pass "${name}" as a string.` });
    return v;
  };
  const q = (params: Record<string, unknown>) => {
    const s = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') s.set(k, String(v));
    const t = s.toString();
    return t ? `?${t}` : '';
  };

  const tools: Tool[] = [
    {
      name: 'list_runs',
      title: 'List runs',
      description: 'Recent agent runs in this Hennesey project, newest first, with their status (running, waiting_approval, completed, failed, halted_by_policy).',
      inputSchema: { type: 'object', properties: { status: { type: 'string', description: 'Only runs with this status' }, limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 } } },
      readOnly: true,
      run: async (a) => api('GET', `/v1/runs${q({ status: a.status, limit: a.limit ?? 20 })}`),
    },
    {
      name: 'get_run',
      title: 'Get a run',
      description: 'One run with its journal entries (every side effect: intent, outcome, state, idempotency key).',
      inputSchema: { type: 'object', required: ['run_id'], properties: { run_id: { type: 'string' } } },
      readOnly: true,
      run: async (a) => {
        const id = str(a.run_id, 'run_id');
        const [run, journal] = await Promise.all([api('GET', `/v1/runs/${encodeURIComponent(id)}`), api<{ entries: unknown[] }>('GET', `/v1/journal${q({ run_id: id })}`)]);
        return { ...run, journal: journal.entries };
      },
    },
    {
      name: 'list_unknown_outcomes',
      title: 'List unknown outcomes',
      description:
        'Side effects whose outcome is unknown: a worker died after starting them and before recording the result. They may or may not have happened and must be reconciled, never blindly retried.',
      inputSchema: { type: 'object', properties: { run_id: { type: 'string', description: 'Only this run (default: the whole project)' } } },
      readOnly: true,
      run: async (a) => {
        const r = await api<{ entries: Array<Json> }>('GET', `/v1/journal${q({ run_id: a.run_id, state: 'unknown', limit: 200 })}`);
        return { count: r.entries.length, entries: r.entries, next_step: r.entries.length ? (scope === 'propose' ? 'Investigate each one (e.g. ask the provider with the idempotency key), then call propose_resolution.' : 'Investigate each one, then resolve it in the dashboard (Runs → the run → Needs attention).') : 'Nothing to reconcile.' };
      },
    },
    {
      name: 'explain_run',
      title: 'Explain a run',
      description: 'A plain-English account of what happened in a run: lease owners and handoffs, effects and their outcomes, approvals, and what needs attention.',
      inputSchema: { type: 'object', required: ['run_id'], properties: { run_id: { type: 'string' } } },
      readOnly: true,
      run: async (a) => explain(await api('GET', `/v1/runs/${encodeURIComponent(str(a.run_id, 'run_id'))}/timeline`)),
    },
    {
      name: 'get_lease',
      title: 'Get a lease',
      description: 'A sandbox lease: current owner (worker), version (the fence), expiry, and its full history.',
      inputSchema: { type: 'object', required: ['lease_id'], properties: { lease_id: { type: 'string' } } },
      readOnly: true,
      run: async (a) => {
        const id = encodeURIComponent(str(a.lease_id, 'lease_id'));
        const [lease, history] = await Promise.all([api('GET', `/v1/leases/${id}`), api('GET', `/v1/leases/${id}/history`)]);
        return { ...lease, ...history };
      },
    },
  ];
  if (scope === 'propose') {
    tools.push({
      name: 'propose_resolution',
      title: 'Propose a resolution (needs human approval)',
      description:
        'Propose how to resolve an effect with an unknown outcome: happened, not_happened, retry (same idempotency key) or compensate. This does NOT change anything: it creates a pending approval; a human approves or denies it, and only then is it applied.',
      inputSchema: {
        type: 'object',
        required: ['entry_id', 'action', 'reason'],
        properties: {
          entry_id: { type: 'string' },
          action: { type: 'string', enum: ['happened', 'not_happened', 'retry', 'compensate'] },
          reason: { type: 'string', description: 'The evidence, e.g. "the payment provider shows charge ch_123 for idempotency key order-42"' },
        },
      },
      readOnly: false,
      run: async (a) => {
        const r = await api<{ approval: Json; existing: boolean }>('POST', `/v1/journal/${encodeURIComponent(str(a.entry_id, 'entry_id'))}/proposals`, { action: str(a.action, 'action'), reason: str(a.reason, 'reason'), proposed_by: 'mcp agent' });
        return { status: 'pending_approval', approval: r.approval, already_proposed: r.existing, note: 'Nothing has changed yet. A human must approve this in the dashboard (Approvals) or with an approver token.' };
      },
    });
  }

  async function handle(msg: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Json }): Promise<Json | null> {
    const reply = (result: unknown) => ({ jsonrpc: '2.0', id: msg.id ?? null, result });
    const fail = (code: number, message: string) => ({ jsonrpc: '2.0', id: msg.id ?? null, error: { code, message } });
    const isNotification = msg.id === undefined || msg.id === null;
    try {
      switch (msg.method) {
        case 'initialize': {
          const asked = String((msg.params as Json | undefined)?.protocolVersion ?? '');
          return reply({
            protocolVersion: PROTOCOL_VERSIONS.includes(asked) ? asked : PROTOCOL_VERSIONS[0],
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'hennesey', title: 'Hennesey', version: MCP_VERSION },
            instructions:
              'Hennesey records every side effect of agent runs. Use list_unknown_outcomes to find effects that may or may not have happened; never retry them blindly.' +
              (scope === 'propose' ? ' propose_resolution creates a pending approval for a human; it never applies anything itself.' : ' This server is read-only.'),
          });
        }
        case 'notifications/initialized':
        case 'notifications/cancelled':
          return null;
        case 'ping':
          return reply({});
        case 'tools/list':
          return reply({ tools: tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.readOnly, destructiveHint: false, idempotentHint: true, openWorldHint: false } })) });
        case 'tools/call': {
          const name = String(msg.params?.name ?? '');
          const tool = tools.find((t) => t.name === name);
          if (!tool) {
            const hint = name === 'propose_resolution' ? ' It is off in read-only mode; the human can enable it with HENNESEY_MCP_SCOPE=propose.' : '';
            return reply({ isError: true, content: [{ type: 'text', text: `Unknown tool "${name}".${hint}` }] });
          }
          try {
            const data = await tool.run((msg.params?.arguments as Json) ?? {});
            return reply({ content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data });
          } catch (e) {
            const err = e instanceof ApiError ? { code: e.body.code ?? 'Error', message: e.message, why: e.body.why, fix: e.body.fix, retry_safe: e.body.retry_safe ?? false, docs_url: e.body.docs_url } : { code: 'Error', message: (e as Error).message };
            return reply({ isError: true, content: [{ type: 'text', text: JSON.stringify({ error: err }, null, 2) }], structuredContent: { error: err } });
          }
        }
        default:
          return isNotification ? null : fail(-32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      return isNotification ? null : fail(-32603, (e as Error).message);
    }
  }

  return { handle, tools: () => tools.map((t) => t.name), scope };
}

/** Turn a run timeline into a short plain-English account. */
export function explain(t: Json): Json {
  const run = (t.run ?? {}) as Json;
  const entries = (t.entries ?? []) as Array<Json>;
  const events = (t.events ?? []) as Array<Json>;
  const approvals = (t.approvals ?? []) as Array<Json>;
  const lines: string[] = [];
  lines.push(`Run ${run.run_id} is ${run.status}.${run.halted_reason ? ` Halted: ${run.halted_reason}.` : ''}`);
  const owners = events.filter((e) => /lease_(acquired|claimed|transferred)/.test(String(e.type))).map((e) => `${e.type === 'lease_acquired' ? 'acquired by' : e.type === 'lease_claimed' ? 'claimed by' : 'transferred to'} ${String((e.data as Json)?.worker_id ?? e.actor ?? '?')}`);
  if (owners.length) lines.push(`Lease: ${owners.join(', then ')}.`);
  const by = (s: string) => entries.filter((e) => e.state === s);
  lines.push(`Effects: ${entries.length} recorded (${by('confirmed').length} confirmed, ${by('unknown').length} unknown, ${by('failed').length} failed, ${by('compensated').length} compensated, ${by('pending').length} in flight).`);
  for (const e of by('unknown')) lines.push(`Needs attention: "${e.name}" (entry ${e.entry_id}) started but its outcome was never recorded. Check with the provider${e.idempotency_key ? ` using idempotency key ${e.idempotency_key}` : ''} before doing anything.`);
  for (const e of entries.filter((x) => x.resolved_by === 'reconciler')) lines.push(`"${e.name}" was reconciled: it ${e.state === 'confirmed' ? 'had happened, so it was not repeated' : 'had not happened'}.`);
  for (const a of approvals) lines.push(`Approval ${a.approval_id} for ${a.action}: ${a.state}.`);
  if (events.some((e) => e.type === 'failover')) lines.push('The run failed over to a new sandbox during its life.');
  return { summary: lines.join('\n'), run, unknown_entries: by('unknown').map((e) => ({ entry_id: e.entry_id, name: e.name, idempotency_key: e.idempotency_key ?? null })) };
}

/** Stdio transport: newline-delimited JSON-RPC on stdin/stdout; logs go to stderr. */
export function serveStdio(server: ReturnType<typeof createMcpServer>, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): void {
  let buf = '';
  input.setEncoding?.('utf8');
  input.on('data', (chunk: string) => {
    buf += chunk;
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg: Json;
      try {
        msg = JSON.parse(line);
      } catch {
        output.write(`${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`);
        continue;
      }
      void server.handle(msg as never).then((res) => {
        if (res) output.write(`${JSON.stringify(res)}\n`);
      });
    }
  });
}
