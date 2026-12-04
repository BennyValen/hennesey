/**
 * The local server's HTTP handler, built on the Fetch API: `(Request) => Promise<Response>`.
 * It speaks the same protocol as the hosted service for leases, runs, the journal, checkpoints,
 * snapshots, workspaces, locks, tasks, messages, policies and approvals (one local approver), so code
 * written against `hennesey dev` runs unchanged against the hosted control plane.
 *
 * Routes that only the hosted service implements (API keys, approver identities, approval links, the
 * audit log, resolution proposals) are listed so the OpenAPI document covers them, and answer HostedOnly.
 */
import { HenneseyError, HostedOnly, InternalError, NotFound, PROTOCOL_VERSION, redactSecrets, Unauthorized, ValidationError, type LeaseFence } from '@hennesey/core';
import { ApiKeyCache } from './auth.js';
import { makeCtx, type Ctx, type ServerOptions } from './context.js';
import { pendingMigrations } from './migrations.js';
import { bodies, queries, type Schema } from './schemas.js';
import * as approvals from './services/approvals.js';
import * as checkpoints from './services/checkpoints.js';
import * as journal from './services/journal.js';
import * as leases from './services/leases.js';
import * as runs from './services/runs.js';
import * as snapshots from './services/snapshots.js';
import * as tasks from './services/tasks.js';
import * as timeline from './services/timeline.js';
import * as workspace from './services/workspace.js';

export const SERVER_VERSION = '0.5.0';

type Auth = 'project' | 'any' | 'none';

interface RouteInput {
  ctx: Ctx;
  params: Record<string, string>;
  query: Record<string, any>;
  body: Record<string, any>;
  raw: Uint8Array | null;
  fence: LeaseFence | null;
}
type RouteFn = (i: RouteInput) => Promise<unknown>;
interface RouteOpts {
  body?: Schema;
  query?: Schema;
  auth?: Auth;
  raw?: boolean;
  /** Implemented only by the hosted service. */
  hosted?: string;
}
interface Route extends RouteOpts {
  method: string;
  parts: string[];
  fn: RouteFn;
}

const created = (body: unknown) => ({ __status: 201, body });

function routes(): Route[] {
  const r: Route[] = [];
  const add = (method: string, path: string, opts: RouteOpts, fn: RouteFn) => void r.push({ method, parts: path.split('/').filter(Boolean), fn, ...opts });
  const hosted = (method: string, path: string, opts: RouteOpts, feature: string) =>
    add(method, path, { ...opts, hosted: feature }, async () => {
      throw new HostedOnly(`${feature} is part of the hosted service; the local server does not provide it.`, { feature });
    });
  const B = bodies;
  const Qs = queries;

  add('GET', '/v1/whoami', { auth: 'any' }, async ({ ctx }) => ({ project_id: ctx.projectId, protocol: PROTOCOL_VERSION, server: SERVER_VERSION, approver: null, local: true }));
  hosted('GET', '/v1/keys', {}, 'API key management');
  hosted('POST', '/v1/keys', { body: B.keyCreate }, 'API key management');
  hosted('POST', '/v1/keys/:id/revoke', { body: B.empty }, 'API key management');
  hosted('POST', '/v1/approvers', { body: B.approverCreate }, 'Approver identities');
  hosted('GET', '/v1/approvers', {}, 'Approver identities');
  hosted('POST', '/v1/approvers/:id/revoke', { body: B.empty }, 'Approver identities');

  // ---------------------------------------------------------------- leases
  add('POST', '/v1/leases', { body: B.acquire }, async ({ ctx, body }) => created({ lease: await leases.acquire(ctx, body) }));
  add('GET', '/v1/leases', { query: Qs.leases }, async ({ ctx, query }) => ({ leases: await leases.listLeases(ctx, query) }));
  add('POST', '/v1/leases/claim', { body: B.claim }, async ({ ctx, body }) => leases.claim(ctx, body));
  add('GET', '/v1/leases/:id', {}, async ({ ctx, params }) => ({ lease: await leases.getLease(ctx, params.id) }));
  add('GET', '/v1/leases/:id/history', {}, async ({ ctx, params }) => ({ events: await leases.leaseHistory(ctx, params.id) }));
  add('POST', '/v1/leases/:id/heartbeat', { body: B.heartbeat }, async ({ ctx, params, body }) => ({ lease: await leases.heartbeat(ctx, params.id, body) }));
  add('POST', '/v1/leases/:id/transfer', { body: B.transfer }, async ({ ctx, params, body }) => ({ lease: await leases.transfer(ctx, params.id, body) }));
  add('POST', '/v1/leases/:id/release', { body: B.release }, async ({ ctx, params, body }) => ({ lease: await leases.release(ctx, params.id, body) }));
  add('POST', '/v1/leases/:id/failover', { body: B.failover }, async ({ ctx, params, body }) => leases.failover(ctx, params.id, body));

  // ---------------------------------------------------------------- runs
  add('GET', '/v1/runs', { query: Qs.runs }, async ({ ctx, query }) => ({ runs: await runs.listRuns(ctx, query) }));
  add('GET', '/v1/runs/:id', {}, async ({ ctx, params }) => runs.getRunView(ctx, params.id));
  add('GET', '/v1/runs/:id/timeline', {}, async ({ ctx, params }) => timeline.runTimeline(ctx, params.id));
  add('POST', '/v1/runs/:id/recover', { body: B.empty }, async ({ ctx, params, fence }) => runs.recover(ctx, fence, params.id));
  add('POST', '/v1/runs/:id/complete', { body: B.runComplete }, async ({ ctx, params, fence, body }) => ({ run: await runs.completeRun(ctx, fence, params.id, body.status ?? 'completed') }));
  add('POST', '/v1/runs/:id/compensation', { body: B.compensation }, async ({ ctx, params, fence, body }) => runs.compensationPlan(ctx, fence, params.id, body.scope ?? null));
  add('POST', '/v1/runs/:id/compensation/done', { body: B.compensationDone }, async ({ ctx, params, fence, body }) => ({ run: await runs.compensationDone(ctx, fence, params.id, body) }));

  // ---------------------------------------------------------------- journal
  add('POST', '/v1/journal', { body: B.intent }, async ({ ctx, fence, body }) => created(await journal.createIntent(ctx, fence, body)));
  add('GET', '/v1/journal', { query: Qs.journal }, async ({ ctx, query }) => ({ entries: await journal.listEntries(ctx, query) }));
  add('GET', '/v1/journal/:id', {}, async ({ ctx, params }) => ({ entry: await journal.getEntry(ctx, params.id) }));
  add('POST', '/v1/journal/:id/outcome', { body: B.outcome }, async ({ ctx, params, fence, body }) => ({ entry: await journal.recordOutcome(ctx, fence, params.id, body) }));
  add('POST', '/v1/journal/:id/reconcile', { body: B.reconcile }, async ({ ctx, params, fence, body }) => ({ entry: await journal.reconcile(ctx, fence, params.id, body) }));
  add('POST', '/v1/journal/:id/compensated', { body: B.compensated }, async ({ ctx, params, fence, body }) => ({ entry: await journal.markCompensated(ctx, fence, params.id, body) }));
  add('POST', '/v1/journal/:id/compensation-failed', { body: B.compensationFailed }, async ({ ctx, params, fence, body }) => ({ entry: await journal.compensationFailed(ctx, fence, params.id, body) }));
  hosted('POST', '/v1/journal/:id/proposals', { body: B.empty }, 'Resolution proposals');

  // ---------------------------------------------------------------- checkpoints & snapshots
  add('POST', '/v1/checkpoints', { body: B.checkpoint }, async ({ ctx, fence, body }) => created({ checkpoint: await checkpoints.createCheckpoint(ctx, fence, body) }));
  add('GET', '/v1/checkpoints', { query: Qs.checkpoints }, async ({ ctx, query }) => ({ checkpoints: await checkpoints.listCheckpoints(ctx, query) }));
  add('POST', '/v1/snapshots', { body: B.snapshot }, async ({ ctx, body }) => created(await snapshots.createSnapshot(ctx, body)));
  add('GET', '/v1/snapshots', { query: Qs.snapshots }, async ({ ctx, query }) => ({ snapshots: await snapshots.listSnapshots(ctx, query) }));
  add('GET', '/v1/snapshots/:id', {}, async ({ ctx, params }) => snapshots.getSnapshot(ctx, params.id));
  add('PUT', '/v1/snapshots/:id/blob', { raw: true }, async ({ ctx, params, raw }) => {
    if (!raw || raw.length === 0) throw new ValidationError('Empty snapshot body');
    return { snapshot: await snapshots.putSnapshotBlob(ctx, params.id, raw) };
  });
  add('POST', '/v1/snapshots/:id/complete', { body: B.snapshotComplete }, async ({ ctx, params, body }) => ({ snapshot: await snapshots.completeSnapshot(ctx, params.id, body) }));
  add('GET', '/v1/snapshots/:id/blob', {}, async ({ ctx, params }) => {
    const data = await snapshots.getSnapshotBlob(ctx, params.id);
    return new Response(data as unknown as BodyInit, { status: 200, headers: { 'content-type': 'application/gzip', 'content-length': String(data.length) } });
  });

  // ---------------------------------------------------------------- workspaces
  add('PUT', '/v1/workspaces/:ws', { body: B.workspace }, async ({ ctx, params, body }) => ({ workspace: await workspace.upsertWorkspace(ctx, params.ws, body) }));
  add('GET', '/v1/workspaces/:ws', {}, async ({ ctx, params }) => ({ workspace: await workspace.getWorkspace(ctx, params.ws) }));
  add('POST', '/v1/workspaces/:ws/locks', { body: B.lock }, async ({ ctx, params, fence, body }) => created({ lock: await workspace.acquireLock(ctx, fence, params.ws, body) }));
  add('GET', '/v1/workspaces/:ws/locks', {}, async ({ ctx, params }) => workspace.listLocks(ctx, params.ws));
  add('POST', '/v1/workspaces/:ws/locks/:lock/release', { body: B.lockRelease }, async ({ ctx, params, body }) => ({ lock: await workspace.releaseLock(ctx, params.ws, params.lock, body) }));
  add('POST', '/v1/workspaces/:ws/cleanup', { body: B.empty }, async ({ ctx, params }) => workspace.cleanup(ctx, params.ws));
  add('GET', '/v1/workspaces/:ws/files', { query: Qs.files }, async ({ ctx, params, query }) => (query.path ? { file: await workspace.getFile(ctx, params.ws, query.path) } : { files: await workspace.listFiles(ctx, params.ws) }));
  add('GET', '/v1/workspaces/:ws/files/content', { query: Qs.fileContent }, async ({ ctx, params, query }) => workspace.getFileContent(ctx, params.ws, query.path, query.version));
  add('POST', '/v1/workspaces/:ws/files', { body: B.commit }, async ({ ctx, params, fence, body }) => ({ file: await workspace.commitFile(ctx, fence, params.ws, body) }));

  // ---------------------------------------------------------------- tasks & messages
  add('POST', '/v1/queues/:queue/tasks', { body: B.enqueue }, async ({ ctx, params, body }) => created(await tasks.enqueue(ctx, params.queue, body)));
  add('POST', '/v1/queues/:queue/claim', { body: B.claimTask }, async ({ ctx, params, body }) => ({ task: await tasks.claimTask(ctx, params.queue, body) }));
  add('GET', '/v1/tasks', { query: Qs.tasks }, async ({ ctx, query }) => ({ tasks: await tasks.listTasks(ctx, query) }));
  add('GET', '/v1/tasks/:id', {}, async ({ ctx, params }) => ({ task: await tasks.getTask(ctx, params.id) }));
  add('POST', '/v1/tasks/:id/complete', { body: B.completeTask }, async ({ ctx, params, body }) => ({ task: await tasks.completeTask(ctx, params.id, body) }));
  add('POST', '/v1/tasks/:id/fail', { body: B.failTask }, async ({ ctx, params, body }) => ({ task: await tasks.failTask(ctx, params.id, body) }));
  add('POST', '/v1/tasks/:id/extend', { body: B.extendTask }, async ({ ctx, params, body }) => ({ task: await tasks.extendTask(ctx, params.id, body) }));
  add('POST', '/v1/messages', { body: B.message }, async ({ ctx, body }) => created({ message: await tasks.sendMessage(ctx, body) }));
  add('POST', '/v1/agents/:agent/inbox/receive', { body: B.receive }, async ({ ctx, params, body }) => ({ messages: await tasks.receiveMessages(ctx, params.agent, body) }));
  add('POST', '/v1/messages/:id/ack', { body: B.ack }, async ({ ctx, params, body }) => ({ message: await tasks.ackMessage(ctx, params.id, body) }));

  // ---------------------------------------------------------------- human authority (one local approver)
  add('PUT', '/v1/policies', { body: B.policies }, async ({ ctx, body }) => approvals.putPolicies(ctx, body));
  add('GET', '/v1/policies', {}, async ({ ctx }) => approvals.getPolicies(ctx));
  add('POST', '/v1/approvals', { body: B.approvalRequest }, async ({ ctx, fence, body }) => approvals.requestApproval(ctx, fence, body));
  add('GET', '/v1/approvals', { query: Qs.approvals }, async ({ ctx, query }) => ({ approvals: await approvals.listApprovals(ctx, query) }));
  add('GET', '/v1/approvals/:id', {}, async ({ ctx, params }) => ({ approval: await approvals.getApproval(ctx, params.id) }));
  add('POST', '/v1/approvals/:id/approve', { body: B.vote }, async ({ ctx, params, body }) => ({ approval: await approvals.approve(ctx, params.id, body) }));
  add('POST', '/v1/approvals/:id/deny', { body: B.vote }, async ({ ctx, params, body }) => ({ approval: await approvals.deny(ctx, params.id, body) }));
  add('POST', '/v1/approvals/:id/revoke', { body: B.vote }, async ({ ctx, params, body }) => ({ approval: await approvals.revoke(ctx, params.id, body) }));
  hosted('POST', '/v1/approvals/:id/links', { body: B.linkCreate }, 'Signed approval links');
  hosted('GET', '/v1/audit', { query: Qs.audit }, 'The audit log');
  return r;
}

/** Every route, with its auth mode and whether only the hosted service implements it (for the OpenAPI document). */
export function routeList(): Array<{ method: string; path: string; auth: Auth; raw: boolean; hosted?: string; body?: Schema; query?: Schema }> {
  return routes().map((r) => ({ method: r.method, path: '/' + r.parts.join('/'), auth: r.auth ?? 'project', raw: Boolean(r.raw), hosted: r.hosted, body: r.body, query: r.query }));
}

function match(route: Route, method: string, parts: string[]): Record<string, string> | null {
  if (route.method !== method || route.parts.length !== parts.length) return null;
  const params: Record<string, string> = {};
  for (let i = 0; i < parts.length; i++) {
    const p = route.parts[i];
    if (p.startsWith(':')) params[p.slice(1)] = decodeURIComponent(parts[i]);
    else if (p !== parts[i]) return null;
  }
  return params;
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'x-hennesey-protocol': PROTOCOL_VERSION, 'cache-control': 'no-store' } });
}

function fenceFromHeaders(h: Headers): LeaseFence | null {
  const lease_id = h.get('x-hennesey-lease-id');
  const worker_id = h.get('x-hennesey-worker-id');
  const version = h.get('x-hennesey-lease-version');
  if (!lease_id && !worker_id && !version) return null;
  if (!lease_id || !worker_id || !version || !/^\d+$/.test(version) || lease_id.length > 200 || worker_id.length > 200) {
    throw new ValidationError('Incomplete lease fence: send x-hennesey-lease-id, x-hennesey-worker-id and x-hennesey-lease-version together');
  }
  return { lease_id, worker_id, version: Number(version) };
}

function parseWith(schema: Schema | undefined, input: unknown, what: string): Record<string, unknown> {
  if (!schema) return (input as Record<string, unknown>) ?? {};
  const res = schema.safeParse(input);
  if (!res.success) {
    const issues = res.error.issues.slice(0, 10).map((i) => ({ path: i.path.join('.'), message: i.message }));
    throw new ValidationError(`Invalid ${what}: ${issues.map((i) => `${i.path || '(root)'}: ${i.message}`).join('; ')}`, { issues });
  }
  return res.data;
}

export interface HandlerExtras {
  /** Max accepted request body for raw uploads (bytes). Default 64 MiB. */
  maxBodyBytes?: number;
  /** Max JSON body (bytes). Default 1 MiB. */
  maxJsonBytes?: number;
}

export function createHandler(opts: ServerOptions & HandlerExtras): (req: Request) => Promise<Response> {
  const keyCache = new ApiKeyCache(10_000);
  const table = routes();
  const maxRaw = opts.maxBodyBytes ?? 64 * 1024 * 1024;
  const maxJson = Math.min(opts.maxJsonBytes ?? 1024 * 1024, maxRaw);
  const log = (m: string) => (opts.log ?? (() => {}))(redactSecrets(m));

  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    const path = url.pathname.replace(/\/+$/, '') || '/';
    try {
      if (path === '/' || path === '/v1' || path === '/v1/health' || path === '/health') {
        let db = 'ok';
        let pending: string[] = [];
        try {
          pending = await pendingMigrations(opts.db);
        } catch (e) {
          db = `error: ${redactSecrets((e as Error).message)}`;
        }
        return jsonResponse(db === 'ok' ? 200 : 503, { ok: db === 'ok' && pending.length === 0, service: 'hennesey-local-server', server: SERVER_VERSION, protocol: PROTOCOL_VERSION, db, migrations_pending: pending });
      }
      const parts = path.split('/').filter(Boolean);
      let found: { route: Route; params: Record<string, string> } | null = null;
      let pathMatched = false;
      for (const route of table) {
        const params = match(route, req.method, parts);
        if (params) {
          found = { route, params };
          break;
        }
        if (route.parts.length === parts.length && match({ ...route, method: req.method }, req.method, parts)) pathMatched = true;
      }
      if (!found) return jsonResponse(pathMatched ? 405 : 404, new NotFound(pathMatched ? `${req.method} not allowed on ${path}` : `No route for ${req.method} ${path}`).toJSON());
      const route = found.route;

      // ---- authentication: the local project key (it is also the single local approver)
      let projectId = '';
      if ((route.auth ?? 'project') !== 'none') {
        const authz = req.headers.get('authorization') ?? '';
        const token = authz.startsWith('Bearer ') ? authz.slice(7).trim() : '';
        if (!token) throw new Unauthorized('Missing credentials. Send "Authorization: Bearer <HENNESEY_API_KEY>".');
        if (token.length > 200) throw new Unauthorized('Invalid credentials.');
        const resolved = await keyCache.resolve(opts.db, token);
        if (!resolved) throw new Unauthorized('Invalid or revoked API key.');
        projectId = resolved;
      }

      // ---- body & query
      const len = Number(req.headers.get('content-length') ?? '0');
      const cap = route.raw ? maxRaw : maxJson;
      if (len > cap) return jsonResponse(413, new ValidationError(`Body too large (${len} > ${cap} bytes)`, { limit_bytes: cap }).toJSON());
      let body: Record<string, unknown> = {};
      let raw: Uint8Array | null = null;
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        const buf = new Uint8Array(await req.arrayBuffer());
        if (buf.length > cap) return jsonResponse(413, new ValidationError(`Body too large (${buf.length} > ${cap} bytes)`, { limit_bytes: cap }).toJSON());
        if (route.raw) raw = buf;
        else if (buf.length) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(new TextDecoder().decode(buf));
          } catch {
            throw new ValidationError('Request body must be valid JSON');
          }
          if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw new ValidationError('Request body must be a JSON object');
          body = parsed as Record<string, unknown>;
        }
      }
      body = route.raw ? {} : parseWith(route.body ?? bodies.empty, body, 'request body');
      const query = parseWith(route.query ?? queries.none, Object.fromEntries(url.searchParams), 'query parameters');

      const ctx = makeCtx({ ...opts, log }, projectId, { origin: url.origin });
      const result = await route.fn({ ctx, params: found.params, query, body, raw, fence: fenceFromHeaders(req.headers) });
      if (result instanceof Response) return result;
      if (result && typeof result === 'object' && '__status' in (result as object)) {
        const r = result as { __status: number; body: unknown };
        return jsonResponse(r.__status, r.body);
      }
      return jsonResponse(200, result ?? {});
    } catch (e) {
      if (e instanceof HenneseyError) return jsonResponse(e.status, e.toJSON());
      log(`[hennesey] ${req.method} ${path} failed: ${(e as Error)?.stack ?? String(e)}`);
      return jsonResponse(500, new InternalError(`Internal error: ${redactSecrets((e as Error)?.message ?? 'unknown')}`).toJSON());
    }
  };
}
