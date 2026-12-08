import {
  assertJournalTransition,
  AuthorityRevoked,
  IdempotencyConflict,
  InvalidTransition,
  newId,
  NotFound,
  paramsHash,
  stateForReconcileResult,
  ValidationError,
  type JournalEntry,
  type JournalState,
  type LeaseFence,
  type ReconcileResult,
} from '@hennesey/core';
import type { Ctx, Q } from '../context.js';
import { fromJson, isUniqueViolation, json, toIso } from '../db.js';
import { audit } from './audit.js';
import { withFence } from './leases.js';
import { meter } from './usage.js';

export function rowToEntry(r: Record<string, unknown>): JournalEntry {
  return {
    entry_id: r.entry_id as string,
    run_id: r.run_id as string,
    seq: Number(r.seq),
    name: r.name as string,
    effect_type: r.effect_type as string,
    params: fromJson(r.params),
    params_hash: r.params_hash as string,
    idempotency_key: (r.idempotency_key as string) ?? null,
    state: r.state as JournalState,
    outcome: fromJson(r.outcome) ?? null,
    error: (r.error as string) ?? null,
    compensable: Boolean(r.compensable),
    irreversible: Boolean(r.irreversible),
    worker_id: r.worker_id as string,
    lease_id: (r.lease_id as string) ?? null,
    lease_version: r.lease_version === null || r.lease_version === undefined ? null : Number(r.lease_version),
    approval_id: (r.approval_id as string) ?? null,
    attempts: Number(r.attempts),
    resolved_by: (r.resolved_by as JournalEntry['resolved_by']) ?? null,
    created_at: toIso(r.created_at),
    updated_at: toIso(r.updated_at),
  };
}

export async function loadEntry(ctx: Ctx, q: Q, entryId: string, forUpdate = false): Promise<JournalEntry> {
  const rows = await q.query(`select * from hennesey.journal_entries where project_id = $1 and entry_id = $2 ${forUpdate ? 'for update' : ''}`, [
    ctx.projectId,
    entryId,
  ]);
  if (!rows[0]) throw new NotFound(`Journal entry ${entryId} not found`, { entry_id: entryId });
  return rowToEntry(rows[0]);
}

/** An effect acting under an approval may only proceed while that approval stands. */
export async function assertApprovalStands(ctx: Ctx, q: Q, approvalId: string, runId: string): Promise<void> {
  const rows = await q.query<{ state: string; run_id: string; expires_at: unknown }>(
    `select state, run_id, expires_at from hennesey.approvals where project_id = $1 and approval_id = $2`,
    [ctx.projectId, approvalId],
  );
  const a = rows[0];
  if (!a) throw new ValidationError(`Approval ${approvalId} not found`);
  if (a.run_id !== runId) throw new ValidationError(`Approval ${approvalId} belongs to another run`);
  if (a.state !== 'approved') {
    throw new AuthorityRevoked(`Approval ${approvalId} is ${a.state}; the agent no longer has authority for this action`, {
      approval_id: approvalId,
      state: a.state,
    });
  }
}

export interface IntentResult {
  entry: JournalEntry;
  existing: boolean;
  retry: boolean;
}

export async function createIntent(ctx: Ctx, fence: LeaseFence | null, body: Record<string, unknown>): Promise<IntentResult> {
  const runId = body.run_id as string;
  const name = body.name as string;
  if (!runId) throw new ValidationError('run_id is required');
  if (!name || typeof name !== 'string') throw new ValidationError('name is required');
  const key = (body.idempotency_key as string) || null;
  const params = body.params ?? null;
  const paramsHashValue = paramsHash(params);
  const effectType = (body.effect_type as string) || 'generic';
  const compensable = Boolean(body.compensable);
  const irreversible = Boolean(body.irreversible);
  const approvalId = (body.approval_id as string) || null;
  try {
    return await withFence(ctx, fence, { runId }, async (q, lease) => {
      if (approvalId) await assertApprovalStands(ctx, q, approvalId, runId);
      if (key) {
        const rows = await q.query(`select * from hennesey.journal_entries where project_id = $1 and idempotency_key = $2 for update`, [ctx.projectId, key]);
        if (rows[0]) {
          const existing = rowToEntry(rows[0]);
          if (existing.run_id !== runId) throw new IdempotencyConflict(`Idempotency key "${key}" is already used by run ${existing.run_id}`, { idempotency_key: key });
          if (existing.params_hash !== paramsHashValue) {
            throw new IdempotencyConflict(`Idempotency key "${key}" was used before with different parameters`, {
              idempotency_key: key,
              entry_id: existing.entry_id,
            });
          }
          if (existing.state === 'failed' || existing.state === 'compensated') {
            const upd = await q.query(
              `update hennesey.journal_entries set state = 'pending', attempts = attempts + 1, worker_id = $3, lease_id = $4,
                 lease_version = $5, error = null, outcome = null, resolved_by = null, updated_at = $6::timestamptz
               where project_id = $1 and entry_id = $2 returning *`,
              [ctx.projectId, existing.entry_id, fence!.worker_id, lease.lease_id, fence!.version, ctx.nowIso()],
            );
            await meter(ctx, q, 'effects', 1);
            return { entry: rowToEntry(upd[0]), existing: true, retry: true };
          }
          return { entry: existing, existing: true, retry: false };
        }
      }
      const now = ctx.nowIso();
      // Bump the run's journal sequence and insert the entry in one statement (one round trip).
      const rows = await q.query(
        `with s as (
           update hennesey.runs set journal_seq = journal_seq + 1, updated_at = $15::timestamptz
            where project_id = $2 and run_id = $3 returning journal_seq
         )
         insert into hennesey.journal_entries (entry_id, project_id, run_id, seq, name, effect_type, params, params_hash,
           idempotency_key, state, compensable, irreversible, worker_id, lease_id, lease_version, approval_id, attempts,
           created_at, updated_at)
         select $1, $2, $3, s.journal_seq, $4, $5, $6::jsonb, $7, $8, 'pending', $9, $10, $11, $12, $13, $14, 1, $15::timestamptz, $15::timestamptz
           from s
         returning *`,
        [
          newId('jrn'),
          ctx.projectId,
          runId,
          name,
          effectType,
          json(params),
          paramsHashValue,
          key,
          compensable,
          irreversible,
          fence!.worker_id,
          lease.lease_id,
          fence!.version,
          approvalId,
          now,
        ],
      );
      await meter(ctx, q, 'effects', 1);
      return { entry: rowToEntry(rows[0]), existing: false, retry: false };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw new IdempotencyConflict(`Idempotency key "${key}" is already in use`, { idempotency_key: key });
    throw e;
  }
}

export async function recordOutcome(ctx: Ctx, fence: LeaseFence | null, entryId: string, body: Record<string, unknown>): Promise<JournalEntry> {
  const state = body.state as JournalState;
  // 'unknown': the executor sent the action but got no answer, so it cannot say what happened; a reconciler decides.
  if (state !== 'confirmed' && state !== 'failed' && state !== 'unknown') throw new ValidationError('state must be confirmed, failed or unknown');
  return withFence(ctx, fence, { allowHalted: true }, async (q, lease) => {
    const entry = await loadEntry(ctx, q, entryId, true);
    if (entry.run_id !== lease.owner.agent_run_id) throw new ValidationError('Entry belongs to another run');
    if (entry.state === state) return entry; // idempotent repeat
    if (entry.state !== 'pending') throw new InvalidTransition(`Entry is ${entry.state}, not pending`, { entry_id: entryId, state: entry.state });
    if (entry.worker_id !== fence!.worker_id || (entry.lease_version ?? 0) < lease.owner_since_version) {
      throw new InvalidTransition('Entry was written by a previous owner; reconcile it instead of recording an outcome', { entry_id: entryId });
    }
    assertJournalTransition(entry.state, state);
    const rows = await q.query(
      `update hennesey.journal_entries set state = $3, outcome = $4::jsonb, error = $5, resolved_by = $7, updated_at = $6::timestamptz
       where project_id = $1 and entry_id = $2 returning *`,
      [ctx.projectId, entryId, state, json(body.outcome ?? null), (body.error as string) ?? null, ctx.nowIso(), state === 'unknown' ? null : 'executor'],
    );
    const updated = rowToEntry(rows[0]);
    if (updated.irreversible && state === 'confirmed') {
      await audit(ctx, q, updated.run_id, 'irreversible_effect_confirmed', fence!.worker_id, {
        entry_id: entryId,
        name: updated.name,
        warning: `"${updated.name}" cannot be undone by compensation.`,
      });
    }
    return updated;
  });
}

export async function reconcile(ctx: Ctx, fence: LeaseFence | null, entryId: string, body: Record<string, unknown>): Promise<JournalEntry> {
  const result = body.result as ReconcileResult;
  if (!['happened', 'not_happened', 'cannot_tell'].includes(result)) throw new ValidationError('result must be happened, not_happened or cannot_tell');
  const by = body.by === 'human' ? 'human' : 'reconciler';
  return withFence(ctx, fence, { allowHalted: true }, async (q, lease) => {
    const entry = await loadEntry(ctx, q, entryId, true);
    if (entry.run_id !== lease.owner.agent_run_id) throw new ValidationError('Entry belongs to another run');
    if (entry.state !== 'unknown') throw new InvalidTransition(`Only unknown entries can be reconciled (this one is ${entry.state})`, { entry_id: entryId });
    const next = stateForReconcileResult(result);
    assertJournalTransition(entry.state, next);
    const rows = await q.query(
      `update hennesey.journal_entries set state = $3, outcome = coalesce($4::jsonb, outcome), error = $5, resolved_by = $6,
         updated_at = $7::timestamptz
       where project_id = $1 and entry_id = $2 returning *`,
      [
        ctx.projectId,
        entryId,
        next,
        json(body.outcome ?? null),
        result === 'happened' ? null : result === 'not_happened' ? 'Reconciled: the effect did not happen' : 'Reconciler could not tell; awaiting a human',
        by,
        ctx.nowIso(),
      ],
    );
    await audit(ctx, q, entry.run_id, 'effect_reconciled', fence!.worker_id, { entry_id: entryId, name: entry.name, result, by, note: body.note ?? null });
    return rowToEntry(rows[0]);
  });
}

export async function markCompensated(ctx: Ctx, fence: LeaseFence | null, entryId: string, body: Record<string, unknown>): Promise<JournalEntry> {
  return withFence(ctx, fence, { allowHalted: true }, async (q, lease) => {
    const entry = await loadEntry(ctx, q, entryId, true);
    if (entry.run_id !== lease.owner.agent_run_id) throw new ValidationError('Entry belongs to another run');
    if (entry.state === 'compensated') return entry;
    assertJournalTransition(entry.state, 'compensated');
    const rows = await q.query(
      `update hennesey.journal_entries set state = 'compensated', resolved_by = 'compensator', updated_at = $3::timestamptz
       where project_id = $1 and entry_id = $2 returning *`,
      [ctx.projectId, entryId, ctx.nowIso()],
    );
    await audit(ctx, q, entry.run_id, 'effect_compensated', fence!.worker_id, { entry_id: entryId, name: entry.name, result: body.result ?? null });
    return rowToEntry(rows[0]);
  });
}

export async function compensationFailed(ctx: Ctx, fence: LeaseFence | null, entryId: string, body: Record<string, unknown>) {
  return withFence(ctx, fence, { allowHalted: true }, async (q) => {
    const entry = await loadEntry(ctx, q, entryId);
    await audit(ctx, q, entry.run_id, 'compensation_failed', fence!.worker_id, { entry_id: entryId, name: entry.name, error: body.error ?? null });
    return entry;
  });
}

export async function listEntries(ctx: Ctx, f: { run_id?: string; state?: string; since_seq?: number; limit?: number }): Promise<JournalEntry[]> {
  const params: unknown[] = [ctx.projectId];
  let where = 'project_id = $1';
  if (f.run_id) {
    params.push(f.run_id);
    where += ` and run_id = $${params.length}`;
  }
  if (f.state) {
    params.push(f.state);
    where += ` and state = $${params.length}`;
  }
  if (f.since_seq !== undefined && Number.isFinite(f.since_seq)) {
    params.push(f.since_seq);
    where += ` and seq > $${params.length}`;
  }
  params.push(Math.min(Math.max(f.limit ?? 500, 1), 5000));
  const rows = await ctx.db.query(
    `select * from hennesey.journal_entries where ${where} order by run_id, seq limit $${params.length}`,
    params,
  );
  return rows.map(rowToEntry);
}

export async function getEntry(ctx: Ctx, entryId: string): Promise<JournalEntry> {
  return loadEntry(ctx, ctx.db, entryId);
}
