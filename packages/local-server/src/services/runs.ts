import {
  isOrphaned,
  NotFound,
  planCompensation,
  ValidationError,
  type AgentRun,
  type CompensationScope,
  type LeaseFence,
  type RunStatus,
} from '@hennesey/core';
import type { Ctx, Q } from '../context.js';
import { fromJson, json, toIso } from '../db.js';
import { audit } from './audit.js';
import { latestCheckpoint, findCheckpointByLabel } from './checkpoints.js';
import { listEntries, rowToEntry } from './journal.js';
import { getLease, latestLeaseForRun, withFence } from './leases.js';
import { cleanupStaleLocks } from './workspace.js';

export function rowToRun(r: Record<string, unknown>): AgentRun {
  return {
    run_id: r.run_id as string,
    status: r.status as RunStatus,
    current_lease_id: (r.current_lease_id as string) ?? null,
    halted_reason: (r.halted_reason as string) ?? null,
    compensation_status: r.compensation_status as AgentRun['compensation_status'],
    compensation_scope: (fromJson<CompensationScope | null>(r.compensation_scope) ?? null) as CompensationScope | null,
    authority_version: Number(r.authority_version),
    journal_seq: Number(r.journal_seq),
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

export async function ensureRun(ctx: Ctx, q: Q, runId: string): Promise<void> {
  await q.query(
    `insert into hennesey.runs (project_id, run_id, created_at, updated_at) values ($1, $2, $3::timestamptz, $3::timestamptz)
     on conflict (project_id, run_id) do nothing`,
    [ctx.projectId, runId, ctx.nowIso()],
  );
}

export async function loadRun(ctx: Ctx, q: Q, runId: string, forUpdate = false): Promise<AgentRun> {
  const rows = await q.query(`select * from hennesey.runs where project_id = $1 and run_id = $2 ${forUpdate ? 'for update' : ''}`, [
    ctx.projectId,
    runId,
  ]);
  if (!rows[0]) throw new NotFound(`Run ${runId} not found`, { run_id: runId });
  return rowToRun(rows[0]);
}

export async function setRunStatus(ctx: Ctx, q: Q, runId: string, status: RunStatus): Promise<void> {
  await q.query(`update hennesey.runs set status = $3, updated_at = $4::timestamptz where project_id = $1 and run_id = $2`, [
    ctx.projectId,
    runId,
    status,
    ctx.nowIso(),
  ]);
}

/** Halt a run by policy: further sandbox-touching calls get AuthorityRevoked; compensation becomes pending. */
export async function haltRun(ctx: Ctx, q: Q, runId: string, reason: string, scope: CompensationScope | null, actor: string | null): Promise<void> {
  await q.query(
    `update hennesey.runs set status = 'halted_by_policy', halted_reason = $3,
       compensation_status = case when $4::jsonb is null then compensation_status else 'pending' end,
       compensation_scope = coalesce($4::jsonb, compensation_scope),
       authority_version = authority_version + 1, updated_at = $5::timestamptz
     where project_id = $1 and run_id = $2`,
    [ctx.projectId, runId, reason, json(scope), ctx.nowIso()],
  );
  await audit(ctx, q, runId, 'run_halted_by_policy', actor, { reason, compensation_scope: scope });
}

async function resolveScopeSeq(ctx: Ctx, q: Q, runId: string, scope: CompensationScope | null): Promise<{ sinceSeq: number; ids: string[] | null; resolved: boolean }> {
  if (!scope) return { sinceSeq: Number.MAX_SAFE_INTEGER, ids: null, resolved: true };
  if (scope.entry_ids?.length) return { sinceSeq: 0, ids: scope.entry_ids, resolved: true };
  if (scope.all) return { sinceSeq: 0, ids: null, resolved: true };
  if (scope.since_checkpoint) {
    const cp = await findCheckpointByLabel(ctx, q, runId, scope.since_checkpoint);
    if (!cp) return { sinceSeq: Number.MAX_SAFE_INTEGER, ids: null, resolved: false };
    return { sinceSeq: cp.journal_seq, ids: null, resolved: true };
  }
  return { sinceSeq: Number.MAX_SAFE_INTEGER, ids: null, resolved: true };
}

/**
 * Recovery after takeover: every entry still `pending` from a previous owner becomes
 * `unknown`; stale resource locks are released (partial-writes report); returns what
 * the new worker must reconcile.
 */
export async function recover(ctx: Ctx, fence: LeaseFence | null, runId: string) {
  return withFence(ctx, fence, { runId, allowHalted: true }, async (q, lease, run) => {
    const pending = await q.query(
      `select * from hennesey.journal_entries where project_id = $1 and run_id = $2 and state = 'pending' order by seq for update`,
      [ctx.projectId, runId],
    );
    const orphaned = pending.map(rowToEntry).filter((e) =>
      isOrphaned(e, { lease_id: lease.lease_id, worker_id: lease.owner.worker_id, owner_since_version: lease.owner_since_version }),
    );
    for (const e of orphaned) {
      await q.query(
        `update hennesey.journal_entries set state = 'unknown', error = $3, updated_at = $4::timestamptz
         where project_id = $1 and entry_id = $2`,
        [ctx.projectId, e.entry_id, `Worker ${e.worker_id} lost its lease before recording the outcome`, ctx.nowIso()],
      );
    }
    const partial_writes = await cleanupStaleLocks(ctx, q, {});
    const unknownRows = await q.query(
      `select * from hennesey.journal_entries where project_id = $1 and run_id = $2 and state = 'unknown' order by seq`,
      [ctx.projectId, runId],
    );
    if (orphaned.length || partial_writes.length) {
      await audit(ctx, q, runId, 'recovery', lease.owner.worker_id, {
        lease_id: lease.lease_id,
        marked_unknown: orphaned.map((e) => e.entry_id),
        partial_writes,
      });
    }
    return {
      run,
      lease,
      marked_unknown: orphaned.length,
      unknown: unknownRows.map(rowToEntry),
      partial_writes,
      checkpoint: await latestCheckpoint(ctx, q, runId),
    };
  });
}

export async function completeRun(ctx: Ctx, fence: LeaseFence | null, runId: string, status: unknown) {
  if (status !== 'completed' && status !== 'failed') throw new ValidationError('status must be completed or failed');
  return withFence(ctx, fence, { runId }, async (q) => {
    await setRunStatus(ctx, q, runId, status);
    await audit(ctx, q, runId, `run_${status}`, fence!.worker_id, {});
    return loadRun(ctx, q, runId);
  });
}

/** Build the reverse-order compensation plan for a scope (defaults to the run's pending policy scope). */
export async function compensationPlan(ctx: Ctx, fence: LeaseFence | null, runId: string, scopeIn: unknown) {
  return withFence(ctx, fence, { runId, allowHalted: true }, async (q, _lease, run) => {
    const scope = (scopeIn as CompensationScope | null) ?? run.compensation_scope ?? { all: true };
    const { sinceSeq, ids, resolved } = await resolveScopeSeq(ctx, q, runId, scope);
    const rows = await q.query(`select * from hennesey.journal_entries where project_id = $1 and run_id = $2 order by seq`, [ctx.projectId, runId]);
    let entries = rows.map(rowToEntry);
    if (ids) entries = entries.filter((e) => ids.includes(e.entry_id));
    const plan = planCompensation(entries, ids ? 0 : sinceSeq);
    if (!resolved) {
      await audit(ctx, q, runId, 'compensation_scope_unresolved', fence!.worker_id, { scope, note: 'Checkpoint not found; nothing compensated' });
    }
    for (const e of plan.irreversible) {
      await audit(ctx, q, runId, 'compensation_skipped_irreversible', fence!.worker_id, {
        entry_id: e.entry_id,
        name: e.name,
        warning: `"${e.name}" is irreversible and cannot be undone automatically. A human must handle it.`,
      });
    }
    for (const e of plan.noCompensator) {
      await audit(ctx, q, runId, 'compensation_missing', fence!.worker_id, {
        entry_id: e.entry_id,
        name: e.name,
        warning: `"${e.name}" has no declared inverse; it was left in place.`,
      });
    }
    await q.query(
      `update hennesey.runs set compensation_status = 'pending', compensation_scope = $3::jsonb, updated_at = $4::timestamptz
       where project_id = $1 and run_id = $2`,
      [ctx.projectId, runId, json(scope), ctx.nowIso()],
    );
    return {
      scope,
      to_compensate: plan.toCompensate,
      irreversible: plan.irreversible,
      no_compensator: plan.noCompensator,
      unknown: plan.unknown,
    };
  });
}

export async function compensationDone(ctx: Ctx, fence: LeaseFence | null, runId: string, summary: unknown) {
  return withFence(ctx, fence, { runId, allowHalted: true }, async (q) => {
    await q.query(
      `update hennesey.runs set compensation_status = 'done', updated_at = $3::timestamptz where project_id = $1 and run_id = $2`,
      [ctx.projectId, runId, ctx.nowIso()],
    );
    await audit(ctx, q, runId, 'compensation_completed', fence!.worker_id, summary ?? {});
    return loadRun(ctx, q, runId);
  });
}

export async function getRunView(ctx: Ctx, runId: string) {
  const run = await loadRun(ctx, ctx.db, runId);
  const latest = await latestLeaseForRun(ctx, ctx.db, runId);
  const lease = latest ? await getLease(ctx, latest.lease_id) : null;
  const checkpoint = await latestCheckpoint(ctx, ctx.db, runId);
  const counts = await ctx.db.query<{ state: string; n: number }>(
    `select state, count(*)::int as n from hennesey.journal_entries where project_id = $1 and run_id = $2 group by state`,
    [ctx.projectId, runId],
  );
  const pendingApprovals = await ctx.db.query<{ approval_id: string; action: string }>(
    `select approval_id, action from hennesey.approvals where project_id = $1 and run_id = $2 and state = 'pending'`,
    [ctx.projectId, runId],
  );
  return {
    run,
    lease,
    checkpoint,
    journal: Object.fromEntries(counts.map((c) => [c.state, Number(c.n)])),
    pending_approvals: pendingApprovals,
    unknown: (await listEntries(ctx, { run_id: runId, state: 'unknown' })).length,
  };
}

export async function listRuns(ctx: Ctx, f: { status?: string; limit?: number }) {
  const params: unknown[] = [ctx.projectId];
  let where = 'project_id = $1';
  if (f.status) {
    params.push(f.status);
    where += ` and status = $2`;
  }
  params.push(Math.min(Math.max(f.limit ?? 50, 1), 500));
  const rows = await ctx.db.query(`select * from hennesey.runs where ${where} order by updated_at desc limit $${params.length}`, params);
  return rows.map(rowToRun);
}
