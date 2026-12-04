import { newId, NotFound, PROVIDERS, ValidationError, type ProviderName, type SnapshotManifest, type WorkspaceSnapshotRecord } from '@hennesey/core';
import type { TransferTarget } from '../blob.js';
import type { Ctx } from '../context.js';
import { fromJson, json, toIso, toIsoOrNull } from '../db.js';
import { enforceSnapshotStorage } from './usage.js';

const DAY = 86_400_000;

function rowToSnapshot(r: Record<string, unknown>): WorkspaceSnapshotRecord {
  return {
    snapshot_id: r.snapshot_id as string,
    run_id: (r.run_id as string) ?? null,
    sandbox_id: r.sandbox_id as string,
    provider: r.provider as ProviderName,
    storage_key: r.storage_key as string,
    size_bytes: Number(r.size_bytes),
    manifest: fromJson<SnapshotManifest>(r.manifest),
    state: r.state as WorkspaceSnapshotRecord['state'],
    created_at: toIso(r.created_at),
    expires_at: toIsoOrNull(r.expires_at),
  };
}

async function load(ctx: Ctx, id: string): Promise<WorkspaceSnapshotRecord> {
  const rows = await ctx.db.query(`select * from hennesey.workspace_snapshots where project_id = $1 and snapshot_id = $2`, [ctx.projectId, id]);
  if (!rows[0]) throw new NotFound(`Snapshot ${id} not found`, { snapshot_id: id });
  return rowToSnapshot(rows[0]);
}

export async function createSnapshot(ctx: Ctx, body: Record<string, unknown>): Promise<{ snapshot: WorkspaceSnapshotRecord; upload: TransferTarget }> {
  const sandbox_id = body.sandbox_id as string;
  const provider = body.provider as ProviderName;
  const manifest = body.manifest as SnapshotManifest;
  if (!sandbox_id) throw new ValidationError('sandbox_id is required');
  if (!PROVIDERS.includes(provider)) throw new ValidationError(`provider must be one of ${PROVIDERS.join(', ')}`);
  if (!manifest || manifest.format !== 'hennesey-portable-v1' || !Array.isArray(manifest.files)) {
    throw new ValidationError('manifest must be a hennesey-portable-v1 manifest');
  }
  await enforceSnapshotStorage(ctx, Number(body.size_bytes ?? 0));
  const id = newId('snp');
  const runId = (body.run_id as string) || null;
  const key = `${ctx.projectId}/${runId ?? 'adhoc'}/${id}.tar.gz`;
  const maxAge = ctx.opts.snapshotMaxAgeMs ?? 7 * DAY;
  const rows = await ctx.db.query(
    `insert into hennesey.workspace_snapshots (snapshot_id, project_id, run_id, sandbox_id, provider, storage_key, size_bytes, manifest, state, created_at, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, 'pending', $9::timestamptz, $10::timestamptz) returning *`,
    [id, ctx.projectId, runId, sandbox_id, provider, key, Number(body.size_bytes ?? 0), json(manifest), ctx.nowIso(), new Date(ctx.now() + maxAge).toISOString()],
  );
  const upload = (await ctx.blob.uploadTarget?.(key)) ?? { method: 'PUT' as const, url: `/v1/snapshots/${id}/blob`, headers: { 'content-type': 'application/gzip' } };
  return { snapshot: rowToSnapshot(rows[0]), upload };
}

export async function putSnapshotBlob(ctx: Ctx, id: string, data: Uint8Array): Promise<WorkspaceSnapshotRecord> {
  const snap = await load(ctx, id);
  if (snap.state === 'pruned') throw new ValidationError('Snapshot was pruned');
  await ctx.blob.put(snap.storage_key, data);
  return markReady(ctx, snap, data.length);
}

export async function completeSnapshot(ctx: Ctx, id: string, body: Record<string, unknown>): Promise<WorkspaceSnapshotRecord> {
  const snap = await load(ctx, id);
  if (snap.state === 'ready') return snap;
  return markReady(ctx, snap, Number(body.size_bytes ?? snap.size_bytes));
}

async function markReady(ctx: Ctx, snap: WorkspaceSnapshotRecord, size: number): Promise<WorkspaceSnapshotRecord> {
  const rows = await ctx.db.query(
    `update hennesey.workspace_snapshots set state = 'ready', size_bytes = $3 where project_id = $1 and snapshot_id = $2 returning *`,
    [ctx.projectId, snap.snapshot_id, size],
  );
  await pruneSnapshots(ctx, snap.run_id);
  return rowToSnapshot(rows[0]);
}

export async function getSnapshot(ctx: Ctx, id: string): Promise<{ snapshot: WorkspaceSnapshotRecord; download: TransferTarget }> {
  const snap = await load(ctx, id);
  if (snap.state !== 'ready') throw new ValidationError(`Snapshot ${id} is ${snap.state}`);
  const download = (await ctx.blob.downloadTarget?.(snap.storage_key)) ?? { method: 'GET' as const, url: `/v1/snapshots/${id}/blob`, headers: {} };
  return { snapshot: snap, download };
}

export async function getSnapshotBlob(ctx: Ctx, id: string): Promise<Uint8Array> {
  const snap = await load(ctx, id);
  if (snap.state !== 'ready') throw new ValidationError(`Snapshot ${id} is ${snap.state}`);
  const data = await ctx.blob.get(snap.storage_key);
  if (!data) throw new NotFound(`Snapshot ${id} data is missing from storage`);
  return data;
}

/**
 * Retention: keep the newest N ready snapshots per run (default 5) and anything a
 * run's latest checkpoint points at; prune the rest and anything past max age.
 * Rows are kept (state = pruned) for the audit trail; only the blob is deleted.
 */
export async function pruneSnapshots(ctx: Ctx, runId: string | null): Promise<number> {
  const keep = ctx.opts.snapshotRetain ?? 5;
  const protectedRows = await ctx.db.query<{ portable_snapshot_id: string }>(
    `select distinct on (run_id) portable_snapshot_id from hennesey.checkpoints
     where project_id = $1 and portable_snapshot_id is not null order by run_id, created_at desc`,
    [ctx.projectId],
  );
  const protectedIds = new Set(protectedRows.map((r) => r.portable_snapshot_id));
  const candidates = await ctx.db.query(
    `select * from hennesey.workspace_snapshots where project_id = $1 and state = 'ready'
       and (run_id is not distinct from $2 or expires_at < $3::timestamptz)
     order by created_at desc`,
    [ctx.projectId, runId, ctx.nowIso()],
  );
  let kept = 0;
  let pruned = 0;
  for (const r of candidates.map(rowToSnapshot)) {
    const expired = r.expires_at !== null && Date.parse(r.expires_at) < ctx.now();
    const sameRun = r.run_id === runId;
    if (protectedIds.has(r.snapshot_id)) {
      if (sameRun) kept++; // counts toward the limit, but is never pruned
      continue;
    }
    if (!expired && sameRun && kept < keep) {
      kept++;
      continue;
    }
    if (!expired && !sameRun) continue;
    try {
      await ctx.blob.delete(r.storage_key);
    } catch (e) {
      ctx.log(`snapshot prune: could not delete ${r.storage_key}: ${(e as Error).message}`);
      continue;
    }
    await ctx.db.query(`update hennesey.workspace_snapshots set state = 'pruned' where project_id = $1 and snapshot_id = $2`, [ctx.projectId, r.snapshot_id]);
    pruned++;
  }
  return pruned;
}

export async function listSnapshots(ctx: Ctx, f: { run_id?: string }): Promise<WorkspaceSnapshotRecord[]> {
  const rows = f.run_id
    ? await ctx.db.query(`select * from hennesey.workspace_snapshots where project_id = $1 and run_id = $2 order by created_at desc`, [ctx.projectId, f.run_id])
    : await ctx.db.query(`select * from hennesey.workspace_snapshots where project_id = $1 order by created_at desc limit 200`, [ctx.projectId]);
  return rows.map(rowToSnapshot);
}
