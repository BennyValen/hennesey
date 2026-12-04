/**
 * OpenAPI 3.1 description of the control plane, generated from the route table and the same zod
 * schemas that validate requests, so it can never drift from the code. Served at /openapi.json.
 */
import { ERROR_CATALOG } from '@hennesey/core';
import { routeList, SERVER_VERSION } from './handler.js';
import { z } from './schemas.js';

const AUTH_TEXT: Record<string, string> = {
  project: 'Project API key (hk_…). On the local server, the project key is also the single approver.',
  approver: 'Approver token (hka_…); votes only.',
  any: 'Project API key or approver token.',
  none: 'No authentication.',
  account: 'Dashboard session (Supabase Auth access token).',
  admin: 'Dashboard session of an admin email.',
};

const FENCED = new Set(['/v1/journal', '/v1/checkpoints', '/v1/approvals', '/v1/runs/{id}/recover', '/v1/runs/{id}/complete', '/v1/runs/{id}/compensation', '/v1/runs/{id}/compensation/done']);

function toJson(schema: z.ZodType): Record<string, unknown> {
  try {
    const js = z.toJSONSchema(schema, { unrepresentable: 'any', io: 'input' }) as Record<string, unknown>;
    delete js.$schema;
    return js;
  } catch {
    return { type: 'object' };
  }
}

function tagFor(path: string): string {
  const seg = path.split('/')[2] ?? 'misc';
  const map: Record<string, string> = { leases: 'Leases', runs: 'Runs', journal: 'Journal', checkpoints: 'Snapshots', snapshots: 'Snapshots', workspaces: 'Workspaces', queues: 'Tasks', tasks: 'Tasks', messages: 'Messages', agents: 'Messages', policies: 'Approvals', approvals: 'Approvals', approvers: 'Approvals', keys: 'Keys', audit: 'Audit', health: 'Health', whoami: 'Health' };
  return map[seg] ?? 'Other';
}

export function buildOpenApi(origin: string): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const r of routeList()) {
    const path = r.path.replace(/:([a-zA-Z_]+)/g, '{$1}');
    const params = [...r.path.matchAll(/:([a-zA-Z_]+)/g)].map((m) => ({ name: m[1], in: 'path', required: true, schema: { type: 'string' } }));
    const query: unknown[] = [];
    if (r.query) {
      const js = toJson(r.query) as { properties?: Record<string, unknown>; required?: string[] };
      for (const [name, schema] of Object.entries(js.properties ?? {})) query.push({ name, in: 'query', required: (js.required ?? []).includes(name), schema });
    }
    const fenced = FENCED.has(path) || /\/workspaces\/\{ws\}\/(locks|files)$/.test(path);
    const headers = fenced
      ? ['x-hennesey-lease-id', 'x-hennesey-worker-id', 'x-hennesey-lease-version'].map((name) => ({ name, in: 'header', required: r.method !== 'GET', schema: { type: 'string' }, description: 'Fence: the lease you act under.' }))
      : [];
    const op: Record<string, unknown> = {
      operationId: `${r.method.toLowerCase()}${path.replace(/[{}]/g, '').replace(/\/(\w)/g, (_m, c: string) => c.toUpperCase()).replace(/[^a-zA-Z0-9]/g, '')}`,
      tags: [tagFor(r.path)],
      summary: `${r.method} ${r.path}`,
      description: [AUTH_TEXT[r.auth] ?? '', r.hosted ? `Hosted service only (${r.hosted}); the local server answers HostedOnly.` : ''].filter(Boolean).join(' '),
      security: r.auth === 'none' ? [] : [{ bearer: [] }],
      parameters: [...params, ...query, ...headers],
      responses: {
        '200': { description: 'Success (JSON).' },
        default: { description: 'Error. See /docs/errors.', content: { 'application/json': { schema: { $ref: '#/components/schemas/Error' } } } },
      },
    };
    if (r.raw) op.requestBody = { required: true, content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } } };
    else if (r.body && r.method !== 'GET') op.requestBody = { required: true, content: { 'application/json': { schema: toJson(r.body) } } };
    (paths[path] ??= {})[r.method.toLowerCase()] = op;
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'Hennesey API',
      version: SERVER_VERSION,
      description:
        'Durable sandbox leases, an intent journal, workspace conflict control and human approvals for AI agents. The same contract is served by the open-source local server (hennesey dev) and by the hosted control plane; routes marked "Hosted service only" exist only there. Every error has the shape in components.schemas.Error. Generated from the route table; see ' +
        `${origin}/docs/protocol for the protocol.`,
      license: { name: 'Apache-2.0' },
    },
    servers: [{ url: origin }],
    components: {
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', description: 'Authorization: Bearer <key or token>' } },
      schemas: {
        Error: {
          type: 'object',
          required: ['error'],
          properties: {
            error: {
              type: 'object',
              required: ['code', 'message', 'why', 'fix', 'retry_safe', 'docs_url', 'details'],
              properties: {
                code: { type: 'string', enum: Object.keys(ERROR_CATALOG) },
                message: { type: 'string' },
                why: { type: 'string' },
                fix: { type: 'string' },
                retry_safe: { type: 'boolean' },
                docs_url: { type: 'string', format: 'uri' },
                details: { type: 'object' },
              },
            },
          },
        },
      },
    },
    paths,
  };
}
