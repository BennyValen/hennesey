/**
 * Approvals on the local server: one local approver (whoever holds the project key), quorum 1, lazy
 * expiry. Approver identities, quorum above 1, escalation, approval webhooks and resolution proposals
 * are part of the hosted service; asking for them here is answered with HostedOnly.
 */
import {
  HostedOnly,
  InvalidTransition,
  matchPolicy,
  newId,
  normalizePolicy,
  NotFound,
  ValidationError,
  type Approval,
  type ApprovalState,
  type LeaseFence,
  type NormalizedPolicy,
  type PolicyConfig,
  type UserConfig,
} from '@hennesey/core';
import type { Ctx, Q } from '../context.js';
import { fromJson, json, toIso, toIsoOrNull } from '../db.js';
import { withFence } from './leases.js';
import { haltRun, setRunStatus } from './runs.js';

/** The identity recorded for votes cast with the local project key. */
export const LOCAL_APPROVER = { approver_id: 'local', user_id: 'local', roles: ['local'] };

export async function loadSettings(ctx: Ctx, q: Q): Promise<{ version: number; users: Record<string, UserConfig> }> {
  const rows = await q.query(`select * from hennesey.policy_settings where project_id = $1`, [ctx.projectId]);
  if (!rows[0]) return { version: 0, users: {} };
  return { version: Number(rows[0].version), users: fromJson<Record<string, UserConfig>>(rows[0].users) ?? {} };
}

async function loadPolicies(ctx: Ctx, q: Q): Promise<NormalizedPolicy[]> {
  const rows = await q.query(`select config from hennesey.policies where project_id = $1 order by name`, [ctx.projectId]);
  return rows.map((r) => fromJson<NormalizedPolicy>(r.config));
}

/** What the local server does not run: refuse it plainly instead of ignoring it. */
function refuseHostedOnly(p: NormalizedPolicy): void {
  if (p.quorum > 1) throw new HostedOnly(`Policy "${p.name}" needs ${p.quorum} approvers. The local server has a single approver (quorum 1); quorum approvals are part of the hosted service.`, { feature: 'quorum', policy: p.name });
  if (p.escalate_after_ms !== null || p.escalate_to.length) throw new HostedOnly(`Policy "${p.name}" escalates. Escalation is part of the hosted service.`, { feature: 'escalation', policy: p.name });
}

/** Replace the project's policy set (synced from hennesey.config.yaml by the SDK/CLI). */
export async function putPolicies(ctx: Ctx, body: Record<string, unknown>) {
  const raw = (body.policies as PolicyConfig[]) ?? [];
  const users = (body.users as Record<string, UserConfig>) ?? {};
  if (!Array.isArray(raw)) throw new ValidationError('policies must be an array');
  if (body.webhook_url) throw new HostedOnly('Approval webhooks are part of the hosted service.', { feature: 'webhooks' });
  const normalized = raw.map(normalizePolicy);
  const names = new Set<string>();
  for (const p of normalized) {
    if (names.has(p.name)) throw new ValidationError(`Duplicate policy name "${p.name}"`);
    names.add(p.name);
    refuseHostedOnly(p);
  }
  return ctx.db.tx(async (q) => {
    const prev = await loadSettings(ctx, q);
    const version = prev.version + 1;
    const now = ctx.nowIso();
    await q.query(`delete from hennesey.policies where project_id = $1`, [ctx.projectId]);
    for (const p of normalized) {
      await q.query(
        `insert into hennesey.policies (project_id, name, action, config, version, updated_at) values ($1, $2, $3, $4::jsonb, $5, $6::timestamptz)`,
        [ctx.projectId, p.name, p.action, json(p), version, now],
      );
    }
    await q.query(
      `insert into hennesey.policy_settings (project_id, version, users, webhook_url, updated_at) values ($1, $2, $3::jsonb, null, $4::timestamptz)
       on conflict (project_id) do update set version = excluded.version, users = excluded.users, webhook_url = null, updated_at = excluded.updated_at`,
      [ctx.projectId, version, json(users), now],
    );
    return { version, policies: normalized, users, webhook_url: null, warnings: [] as string[] };
  });
}

export async function getPolicies(ctx: Ctx) {
  const settings = await loadSettings(ctx, ctx.db);
  return { version: settings.version, policies: await loadPolicies(ctx, ctx.db), users: settings.users, webhook_url: null, warnings: [] as string[] };
}

/** Lock the run row first, then the approval: the same order fenced calls use (lease -> run -> approval). */
async function lockRunOf(ctx: Ctx, q: Q, approvalId: string): Promise<void> {
  const rows = await q.query<{ run_id: string }>(`select run_id from hennesey.approvals where project_id = $1 and approval_id = $2`, [ctx.projectId, approvalId]);
  if (rows[0]) await q.query(`select 1 from hennesey.runs where project_id = $1 and run_id = $2 for update`, [ctx.projectId, rows[0].run_id]);
}

async function loadApproval(ctx: Ctx, q: Q, id: string, forUpdate = false): Promise<Approval & { policy: NormalizedPolicy }> {
  const rows = await q.query(`select * from hennesey.approvals where project_id = $1 and approval_id = $2 ${forUpdate ? 'for update' : ''}`, [ctx.projectId, id]);
  if (!rows[0]) throw new NotFound(`Approval ${id} not found`, { approval_id: id });
  const votes = await q.query(`select * from hennesey.approval_votes where approval_id = $1 order by created_at`, [id]);
  const r = rows[0];
  return {
    approval_id: r.approval_id as string,
    run_id: r.run_id as string,
    action: r.action as string,
    context: fromJson(r.context) ?? null,
    policy_name: r.policy_name as string,
    policy: fromJson<NormalizedPolicy>(r.policy),
    approvers: fromJson<string[]>(r.approvers) ?? [],
    quorum: Number(r.quorum),
    state: r.state as ApprovalState,
    approvals: votes.filter((v) => v.decision === 'approve').map((v) => ({ user_id: v.user_id as string, at: toIso(v.created_at) })),
    denials: votes.filter((v) => v.decision === 'deny').map((v) => ({ user_id: v.user_id as string, at: toIso(v.created_at), reason: (v.reason as string) ?? null })),
    escalated: false,
    expires_at: toIso(r.expires_at),
    escalate_at: null,
    created_at: toIso(r.created_at),
    resolved_at: toIsoOrNull(r.resolved_at),
  };
}

/** Reserved namespace: "ask a human whether this unknown effect happened". */
export const RECONCILE_PREFIX = 'hennesey.reconcile.';
export const isReconcileAction = (action: string) => action.startsWith(RECONCILE_PREFIX);

/** Used when no configured policy covers hennesey.reconcile.* actions. */
export const DEFAULT_RECONCILE_POLICY: NormalizedPolicy = {
  name: 'hennesey-reconcile-default',
  action: 'hennesey.reconcile.**',
  approvers: ['role:admin', 'role:operator'],
  quorum: 1,
  expires_in_ms: 7 * 86_400_000,
  escalate_after_ms: null,
  escalate_to: [],
  on_deny: null,
  on_expire: null,
};

/** Lazy evaluation of expiry (no background jobs). */
async function evaluate(ctx: Ctx, q: Q, a: Approval & { policy: NormalizedPolicy }): Promise<void> {
  if (a.state !== 'pending' || ctx.now() < Date.parse(a.expires_at)) return;
  await q.query(`update hennesey.approvals set state = 'expired', resolved_at = $3::timestamptz, resolution_reason = 'expired' where project_id = $1 and approval_id = $2`, [
    ctx.projectId,
    a.approval_id,
    ctx.nowIso(),
  ]);
  if (!isReconcileAction(a.action)) await haltRun(ctx, q, a.run_id, `Approval for ${a.action} expired`, a.policy.on_expire, null);
}

export async function getApproval(ctx: Ctx, id: string) {
  return ctx.db.tx(async (q) => {
    await lockRunOf(ctx, q, id);
    await evaluate(ctx, q, await loadApproval(ctx, q, id, true));
    return loadApproval(ctx, q, id);
  });
}

export async function listApprovals(ctx: Ctx, f: { state?: string; run_id?: string }) {
  const params: unknown[] = [ctx.projectId];
  let where = 'project_id = $1';
  if (f.run_id) {
    params.push(f.run_id);
    where += ` and run_id = $${params.length}`;
  }
  const ids = await ctx.db.query<{ approval_id: string }>(`select approval_id from hennesey.approvals where ${where} order by created_at desc limit 200`, params);
  const out = [];
  for (const { approval_id } of ids) out.push(await getApproval(ctx, approval_id));
  return f.state ? out.filter((a) => a.state === f.state) : out;
}

/** Durable approval request. Idempotent per (run, request_key): a worker that resumes after a crash gets the same approval. */
export async function requestApproval(ctx: Ctx, fence: LeaseFence | null, body: Record<string, unknown>) {
  const runId = body.run_id as string;
  const action = body.action as string;
  if (!runId) throw new ValidationError('run_id is required');
  if (!action) throw new ValidationError('action is required');
  const requestKey = (body.request_key as string) || action;
  return withFence(ctx, fence, { runId }, async (q, lease) => {
    const policy = matchPolicy(await loadPolicies(ctx, q), action) ?? (isReconcileAction(action) ? DEFAULT_RECONCILE_POLICY : null);
    if (!policy) return { required: false as const, approval: null, existing: false };
    const existing = await q.query(`select approval_id from hennesey.approvals where project_id = $1 and run_id = $2 and request_key = $3 for update`, [ctx.projectId, runId, requestKey]);
    if (existing[0]) {
      const a = await loadApproval(ctx, q, existing[0].approval_id as string, true);
      await evaluate(ctx, q, a);
      return { required: true as const, approval: await loadApproval(ctx, q, a.approval_id), existing: true };
    }
    const id = newId('apr');
    const now = ctx.now();
    await q.query(
      `insert into hennesey.approvals (approval_id, project_id, run_id, action, context, request_key, policy_name, policy, approvers, quorum, state,
         expires_at, escalate_at, lease_id, worker_id, created_at)
       values ($1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9::jsonb, 1, 'pending', $10::timestamptz, null, $11, $12, $13::timestamptz)`,
      [id, ctx.projectId, runId, action, json(body.context ?? null), requestKey, policy.name, json(policy), json(policy.approvers), new Date(now + policy.expires_in_ms).toISOString(), lease.lease_id, fence!.worker_id, new Date(now).toISOString()],
    );
    if (!isReconcileAction(action)) await setRunStatus(ctx, q, runId, 'waiting_approval');
    return { required: true as const, approval: await loadApproval(ctx, q, id), existing: false };
  });
}

/** A vote by the local approver (the holder of the project key). */
async function vote(ctx: Ctx, id: string, body: Record<string, unknown>, decision: 'approve' | 'deny' | 'revoke') {
  const user = LOCAL_APPROVER.user_id;
  return ctx.db.tx(async (q) => {
    await lockRunOf(ctx, q, id);
    await evaluate(ctx, q, await loadApproval(ctx, q, id, true));
    const cur = await loadApproval(ctx, q, id);
    const now = ctx.nowIso();
    if (decision === 'revoke') {
      if (cur.state !== 'approved' && cur.state !== 'pending') throw new InvalidTransition(`Approval is ${cur.state}; nothing to revoke`);
      await q.query(`update hennesey.approvals set state = 'revoked', resolved_at = $3::timestamptz, resolution_reason = $4 where project_id = $1 and approval_id = $2`, [
        ctx.projectId,
        id,
        now,
        (body.reason as string) ?? 'revoked',
      ]);
      if (!isReconcileAction(cur.action)) await haltRun(ctx, q, cur.run_id, `Approval for ${cur.action} revoked`, cur.policy.on_deny, user);
      return loadApproval(ctx, q, id);
    }
    if (cur.state !== 'pending') throw new InvalidTransition(`Approval is already ${cur.state}`, { approval_id: id, state: cur.state });
    await q.query(
      `insert into hennesey.approval_votes (approval_id, user_id, decision, reason, created_at) values ($1, $2, $3, $4, $5::timestamptz) on conflict (approval_id, user_id) do nothing`,
      [id, user, decision, (body.reason as string) ?? (body.comment as string) ?? null, now],
    );
    if (decision === 'deny') {
      await q.query(`update hennesey.approvals set state = 'denied', resolved_at = $3::timestamptz, resolution_reason = $4 where project_id = $1 and approval_id = $2`, [
        ctx.projectId,
        id,
        now,
        (body.reason as string) ?? 'denied',
      ]);
      if (!isReconcileAction(cur.action)) await haltRun(ctx, q, cur.run_id, `Approval for ${cur.action} denied`, cur.policy.on_deny, user);
    } else {
      await q.query(`update hennesey.approvals set state = 'approved', resolved_at = $3::timestamptz where project_id = $1 and approval_id = $2`, [ctx.projectId, id, now]);
      await q.query(`update hennesey.runs set status = 'running', updated_at = $3::timestamptz where project_id = $1 and run_id = $2 and status = 'waiting_approval'`, [ctx.projectId, cur.run_id, now]);
    }
    return loadApproval(ctx, q, id);
  });
}

export const approve = (ctx: Ctx, id: string, body: Record<string, unknown>) => vote(ctx, id, body, 'approve');
export const deny = (ctx: Ctx, id: string, body: Record<string, unknown>) => vote(ctx, id, body, 'deny');
export const revoke = (ctx: Ctx, id: string, body: Record<string, unknown>) => vote(ctx, id, body, 'revoke');
