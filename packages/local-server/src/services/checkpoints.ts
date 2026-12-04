import { newId, ValidationError, type Checkpoint, type LeaseFence, type ProviderName, type SnapshotRef } from '@hennesey/core';
import type { Ctx, Q } from '../context.js';
import { fromJson, json, toIso } from '../db.js';
import { audit } from './audit.js';
import { withFence } from './leases.js';

export function rowToCheckpoint(r: Record<string, unknown>): Checkpoint {
  return {
    checkpoint_id: r.checkpoint_id as string,
    run_id: r.run_id as string,
    label: r.label as string,
    lease_id: (r.lease_id as string) ?? null,
    sandbox_id: (r.sandbox_id as string) ?? null,
    provider: (r.provider as ProviderName) ?? null,
    snapshot_ref: (fromJson<SnapshotRef | null>(r.snapshot_ref) ?? null) as SnapshotRef | null,
    portable_snapshot_id: (r.portable_snapshot_id as string) ?? null,
    journal_seq: Number(r.journal_seq),
    state: 'confirmed',
    created_at: toIso(r.created_at),
  };
}

/** Record a confirmed checkpoint: provider snapshot ref + portable snapshot + journal position. */
export async function createCheckpoint(ctx: Ctx, fence: LeaseFence | null, body: Record<string, unknown>): Promise<Checkpoint> {
  const runId = body.run_id as string;
  const label = body.label as string;
  if (!runId) throw new ValidationError('run_id is required');
  if (!label || typeof label !== 'string') throw new ValidationError('label is required');
  const portable = (body.portable_snapshot_id as string) || null;
  return withFence(ctx, fence, { runId }, async (q, lease, run) => {
    if (portable) {
      const rows = await q.query<{ state: string }>(`select state from hennesey.workspace_snapshots where project_id = $1 and snapshot_id = $2`, [
        ctx.projectId,
        portable,
      ]);
      if (!rows[0]) throw new ValidationError(`Portable snapshot ${portable} not found`);
      if (rows[0].state !== 'ready') throw new ValidationError(`Portable snapshot ${portable} is ${rows[0].state}, not ready (upload incomplete?)`);
    }
    const rows = await q.query(
      `insert into hennesey.checkpoints (checkpoint_id, project_id, run_id, label, lease_id, sandbox_id, provider, snapshot_ref,
         portable_snapshot_id, journal_seq, state, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, 'confirmed', $11::timestamptz) returning *`,
      [
        newId('chk'),
        ctx.projectId,
        runId,
        label,
        lease.lease_id,
        lease.sandbox_id,
        lease.provider,
        json(body.snapshot_ref ?? null),
        portable,
        run.journal_seq,
        ctx.nowIso(),
      ],
    );
    const cp = rowToCheckpoint(rows[0]);
    await audit(ctx, q, runId, 'checkpoint', fence!.worker_id, { checkpoint_id: cp.checkpoint_id, label, journal_seq: cp.journal_seq, portable_snapshot_id: portable });
    return cp;
  });
}

export async function latestCheckpoint(ctx: Ctx, q: Q, runId: string): Promise<Checkpoint | null> {
  const rows = await q.query(
    `select * from hennesey.checkpoints where project_id = $1 and run_id = $2 and state = 'confirmed' order by created_at desc, checkpoint_id desc limit 1`,
    [ctx.projectId, runId],
  );
  return rows[0] ? rowToCheckpoint(rows[0]) : null;
}

export async function findCheckpointByLabel(ctx: Ctx, q: Q, runId: string, label: string): Promise<Checkpoint | null> {
  const rows = await q.query(
    `select * from hennesey.checkpoints where project_id = $1 and run_id = $2 and label = $3 order by created_at desc, checkpoint_id desc limit 1`,
    [ctx.projectId, runId, label],
  );
  return rows[0] ? rowToCheckpoint(rows[0]) : null;
}

export async function listCheckpoints(ctx: Ctx, f: { run_id?: string; label?: string }): Promise<Checkpoint[]> {
  if (!f.run_id) throw new ValidationError('run_id is required');
  const params: unknown[] = [ctx.projectId, f.run_id];
  let where = 'project_id = $1 and run_id = $2';
  if (f.label) {
    params.push(f.label);
    where += ' and label = $3';
  }
  const rows = await ctx.db.query(`select * from hennesey.checkpoints where ${where} order by created_at desc, checkpoint_id desc`, params);
  return rows.map(rowToCheckpoint);
}
