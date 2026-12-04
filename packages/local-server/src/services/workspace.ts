import {
  findLockConflict,
  globMatch,
  isMergePolicy,
  newId,
  normalizePath,
  NotFound,
  ResourceLocked,
  ValidationError,
  WriteConflict,
  type FileVersion,
  type LeaseFence,
  type LockMode,
  type MergePolicy,
  type PartialWrite,
  type ResourceLock,
  type Workspace,
} from '@hennesey/core';
import type { Ctx, Q } from '../context.js';
import { fromJson, toIso, toIsoOrNull } from '../db.js';
import { audit } from './audit.js';
import { withFence } from './leases.js';

function rowToWorkspace(r: Record<string, unknown>): Workspace {
  return {
    workspace_id: r.workspace_id as string,
    merge_policy: r.merge_policy as MergePolicy,
    sandbox_id: (r.sandbox_id as string) ?? null,
    root: r.root as string,
    created_at: toIso(r.created_at),
  };
}

function rowToLock(r: Record<string, unknown>): ResourceLock {
  return {
    lock_id: r.lock_id as string,
    workspace_id: r.workspace_id as string,
    pattern: r.pattern as string,
    mode: r.mode as LockMode,
    agent_id: r.agent_id as string,
    worker_id: r.worker_id as string,
    lease_id: (r.lease_id as string) ?? null,
    state: r.state as ResourceLock['state'],
    created_at: toIso(r.created_at),
    released_at: toIsoOrNull(r.released_at),
  };
}

function rowToFile(r: Record<string, unknown>): FileVersion {
  return {
    workspace_id: r.workspace_id as string,
    path: r.path as string,
    version: Number(r.version),
    content_hash: r.content_hash as string,
    updated_by: (r.updated_by as string) ?? null,
    updated_at: toIso(r.updated_at),
  };
}

export async function upsertWorkspace(ctx: Ctx, wsId: string, body: Record<string, unknown>): Promise<Workspace> {
  const policy = (body.merge_policy as string) ?? 'block-and-notify';
  if (!isMergePolicy(policy)) throw new ValidationError('merge_policy must be last-write-wins, block-and-notify, three-way-text-merge or custom');
  const rows = await ctx.db.query(
    `insert into hennesey.workspaces (project_id, workspace_id, merge_policy, sandbox_id, root, created_at)
     values ($1, $2, $3, $4, $5, $6::timestamptz)
     on conflict (project_id, workspace_id) do update set merge_policy = excluded.merge_policy,
       sandbox_id = coalesce(excluded.sandbox_id, hennesey.workspaces.sandbox_id), root = excluded.root
     returning *`,
    [ctx.projectId, wsId, policy, (body.sandbox_id as string) ?? null, (body.root as string) ?? '/workspace', ctx.nowIso()],
  );
  return rowToWorkspace(rows[0]);
}

async function lockWorkspaceRow(ctx: Ctx, q: Q, wsId: string): Promise<Workspace> {
  await q.query(
    `insert into hennesey.workspaces (project_id, workspace_id, created_at) values ($1, $2, $3::timestamptz)
     on conflict (project_id, workspace_id) do nothing`,
    [ctx.projectId, wsId, ctx.nowIso()],
  );
  const rows = await q.query(`select * from hennesey.workspaces where project_id = $1 and workspace_id = $2 for update`, [ctx.projectId, wsId]);
  return rowToWorkspace(rows[0]);
}

export async function getWorkspace(ctx: Ctx, wsId: string): Promise<Workspace> {
  const rows = await ctx.db.query(`select * from hennesey.workspaces where project_id = $1 and workspace_id = $2`, [ctx.projectId, wsId]);
  if (!rows[0]) throw new NotFound(`Workspace ${wsId} not found`, { workspace_id: wsId });
  return rowToWorkspace(rows[0]);
}

/**
 * Release resource locks whose owner no longer holds its worker lease (expired by time,
 * released, or claimed by another worker). Returns the partial-writes report: file
 * effects the dead owner started but never confirmed (they are flagged `unknown`).
 */
export async function cleanupStaleLocks(ctx: Ctx, q: Q, f: { workspace_id?: string }): Promise<PartialWrite[]> {
  const params: unknown[] = [ctx.projectId, ctx.nowIso()];
  let extra = '';
  if (f.workspace_id) {
    params.push(f.workspace_id);
    extra = ` and l.workspace_id = $3`;
  }
  const stale = await q.query(
    `select l.* from hennesey.resource_locks l
       left join hennesey.leases s on s.project_id = l.project_id and s.lease_id = l.lease_id
     where l.project_id = $1 and l.state = 'held' and l.lease_id is not null ${extra}
       and (s.lease_id is null or s.state not in ('active') or s.expires_at <= $2::timestamptz or s.worker_id <> l.worker_id)
     for update of l`,
    params,
  );
  const report: PartialWrite[] = [];
  for (const lock of stale.map(rowToLock)) {
    const entries = await q.query(
      `select * from hennesey.journal_entries where project_id = $1 and lease_id = $2 and worker_id = $3
         and effect_type in ('fs.write','fs.delete') and state in ('pending','unknown')`,
      [ctx.projectId, lock.lease_id, lock.worker_id],
    );
    const partial: PartialWrite[] = [];
    for (const e of entries) {
      const params = fromJson<{ workspace_id?: string; path?: string }>(e.params) ?? {};
      if (params.workspace_id && params.workspace_id !== lock.workspace_id) continue;
      if (!params.path || !globMatch(lock.pattern, params.path)) continue;
      if (e.state === 'pending') {
        await q.query(
          `update hennesey.journal_entries set state = 'unknown', error = $3, updated_at = $4::timestamptz where project_id = $1 and entry_id = $2`,
          [ctx.projectId, e.entry_id, `Partial write: lock owner ${lock.agent_id} died mid-write`, ctx.nowIso()],
        );
      }
      partial.push({ path: params.path, entry_id: e.entry_id as string, agent_id: lock.agent_id, worker_id: lock.worker_id, lock_id: lock.lock_id });
    }
    await q.query(
      `update hennesey.resource_locks set state = 'expired', released_at = $3::timestamptz, release_reason = 'owner_lease_lost'
       where project_id = $1 and lock_id = $2`,
      [ctx.projectId, lock.lock_id, ctx.nowIso()],
    );
    await audit(ctx, q, null, 'lock_released_stale', lock.worker_id, { lock, partial_writes: partial });
    report.push(...partial);
  }
  return report;
}

export async function acquireLock(ctx: Ctx, fence: LeaseFence | null, wsId: string, body: Record<string, unknown>): Promise<ResourceLock> {
  const agent_id = body.agent_id as string;
  const pattern = body.pattern as string;
  const mode = body.mode as LockMode;
  if (!agent_id) throw new ValidationError('agent_id is required');
  if (!pattern || typeof pattern !== 'string') throw new ValidationError('pattern is required');
  if (mode !== 'read' && mode !== 'write') throw new ValidationError('mode must be read or write');
  return withFence(ctx, fence, {}, async (q, lease) => {
    await lockWorkspaceRow(ctx, q, wsId);
    await cleanupStaleLocks(ctx, q, { workspace_id: wsId });
    const held = (await q.query(`select * from hennesey.resource_locks where project_id = $1 and workspace_id = $2 and state = 'held'`, [ctx.projectId, wsId])).map(
      rowToLock,
    );
    const same = held.find((l) => l.agent_id === agent_id && l.pattern === pattern && l.mode === mode);
    if (same) return same;
    const conflict = findLockConflict({ agent_id, pattern, mode }, held);
    if (conflict) {
      throw new ResourceLocked(`"${pattern}" (${mode}) overlaps "${conflict.pattern}" (${conflict.mode}) held by agent ${conflict.agent_id}`, {
        workspace_id: wsId,
        requested: { pattern, mode },
        holder: { agent_id: conflict.agent_id, worker_id: conflict.worker_id, pattern: conflict.pattern, mode: conflict.mode, lock_id: conflict.lock_id },
      });
    }
    const rows = await q.query(
      `insert into hennesey.resource_locks (lock_id, project_id, workspace_id, pattern, mode, agent_id, worker_id, lease_id, state, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'held', $9::timestamptz) returning *`,
      [newId('lck'), ctx.projectId, wsId, pattern, mode, agent_id, fence!.worker_id, lease.lease_id, ctx.nowIso()],
    );
    return rowToLock(rows[0]);
  });
}

export async function releaseLock(ctx: Ctx, wsId: string, lockId: string, body: Record<string, unknown>): Promise<ResourceLock> {
  const agent = body.agent_id as string;
  return ctx.db.tx(async (q) => {
    const rows = await q.query(`select * from hennesey.resource_locks where project_id = $1 and workspace_id = $2 and lock_id = $3 for update`, [
      ctx.projectId,
      wsId,
      lockId,
    ]);
    if (!rows[0]) throw new NotFound(`Lock ${lockId} not found`);
    const lock = rowToLock(rows[0]);
    if (agent && lock.agent_id !== agent) throw new ValidationError(`Lock ${lockId} belongs to agent ${lock.agent_id}`);
    if (lock.state !== 'held') return lock;
    const upd = await q.query(
      `update hennesey.resource_locks set state = 'released', released_at = $3::timestamptz, release_reason = 'released'
       where project_id = $1 and lock_id = $2 returning *`,
      [ctx.projectId, lockId, ctx.nowIso()],
    );
    return rowToLock(upd[0]);
  });
}

export async function listLocks(ctx: Ctx, wsId: string): Promise<{ locks: ResourceLock[]; partial_writes: PartialWrite[] }> {
  return ctx.db.tx(async (q) => {
    const partial_writes = await cleanupStaleLocks(ctx, q, { workspace_id: wsId });
    const locks = (await q.query(`select * from hennesey.resource_locks where project_id = $1 and workspace_id = $2 and state = 'held' order by created_at`, [
      ctx.projectId,
      wsId,
    ])).map(rowToLock);
    return { locks, partial_writes };
  });
}

export async function cleanup(ctx: Ctx, wsId: string | undefined): Promise<{ partial_writes: PartialWrite[] }> {
  return ctx.db.tx(async (q) => ({ partial_writes: await cleanupStaleLocks(ctx, q, { workspace_id: wsId }) }));
}

export async function getFile(ctx: Ctx, wsId: string, path: string): Promise<FileVersion | null> {
  const p = normalizePath(path);
  const rows = await ctx.db.query(`select * from hennesey.workspace_files where project_id = $1 and workspace_id = $2 and path = $3`, [ctx.projectId, wsId, p]);
  return rows[0] ? rowToFile(rows[0]) : null;
}

export async function getFileContent(ctx: Ctx, wsId: string, path: string, version?: number) {
  const p = normalizePath(path);
  const rows = version
    ? await ctx.db.query(`select * from hennesey.workspace_file_versions where project_id = $1 and workspace_id = $2 and path = $3 and version = $4`, [
        ctx.projectId,
        wsId,
        p,
        version,
      ])
    : await ctx.db.query(
        `select * from hennesey.workspace_file_versions where project_id = $1 and workspace_id = $2 and path = $3 order by version desc limit 1`,
        [ctx.projectId, wsId, p],
      );
  if (!rows[0]) throw new NotFound(`No stored version ${version ?? '(latest)'} of ${p}`);
  return { path: p, version: Number(rows[0].version), content_hash: rows[0].content_hash as string, content: (rows[0].content as string) ?? null };
}

/**
 * Optimistic versioning: commit a new version of `path` only if the caller based its
 * change on the current version. Otherwise WriteConflict (the SDK applies the merge policy).
 */
export async function commitFile(ctx: Ctx, fence: LeaseFence | null, wsId: string, body: Record<string, unknown>): Promise<FileVersion> {
  const path = normalizePath((body.path as string) ?? '');
  const agent = body.agent_id as string;
  const hash = body.content_hash as string;
  const base = body.base_version === null || body.base_version === undefined ? 0 : Number(body.base_version);
  const force = Boolean(body.force);
  if (!path) throw new ValidationError('path is required');
  if (!agent) throw new ValidationError('agent_id is required');
  if (!hash) throw new ValidationError('content_hash is required');
  const content = typeof body.content === 'string' ? body.content : null;
  const maxBytes = ctx.opts.maxStoredFileBytes ?? 256 * 1024;
  return withFence(ctx, fence, {}, async (q) => {
    await lockWorkspaceRow(ctx, q, wsId);
    await cleanupStaleLocks(ctx, q, { workspace_id: wsId });
    const held = (await q.query(`select * from hennesey.resource_locks where project_id = $1 and workspace_id = $2 and state = 'held' and mode = 'write'`, [
      ctx.projectId,
      wsId,
    ])).map(rowToLock);
    const blocker = held.find((l) => l.agent_id !== agent && globMatch(l.pattern, path));
    if (blocker) {
      throw new ResourceLocked(`${path} is write-locked by agent ${blocker.agent_id} ("${blocker.pattern}")`, {
        workspace_id: wsId,
        path,
        holder: { agent_id: blocker.agent_id, pattern: blocker.pattern, lock_id: blocker.lock_id },
      });
    }
    const cur = await q.query(`select * from hennesey.workspace_files where project_id = $1 and workspace_id = $2 and path = $3 for update`, [
      ctx.projectId,
      wsId,
      path,
    ]);
    const current = cur[0] ? rowToFile(cur[0]) : null;
    const curVersion = current?.version ?? 0;
    if (!force && base !== curVersion) {
      throw new WriteConflict(`${path} changed since version ${base} (now version ${curVersion}, last written by ${current?.updated_by ?? 'nobody'})`, {
        workspace_id: wsId,
        path,
        base_version: base,
        current_version: curVersion,
        current_hash: current?.content_hash ?? null,
        updated_by: current?.updated_by ?? null,
      });
    }
    const version = curVersion + 1;
    const now = ctx.nowIso();
    const rows = await q.query(
      `insert into hennesey.workspace_files (project_id, workspace_id, path, version, content_hash, updated_by, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7::timestamptz)
       on conflict (project_id, workspace_id, path) do update set version = excluded.version, content_hash = excluded.content_hash,
         updated_by = excluded.updated_by, updated_at = excluded.updated_at
       returning *`,
      [ctx.projectId, wsId, path, version, hash, agent, now],
    );
    await q.query(
      `insert into hennesey.workspace_file_versions (project_id, workspace_id, path, version, content_hash, content, updated_by, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
      [ctx.projectId, wsId, path, version, hash, content !== null && content.length <= maxBytes ? content : null, agent, now],
    );
    return rowToFile(rows[0]);
  });
}

export async function listFiles(ctx: Ctx, wsId: string): Promise<FileVersion[]> {
  const rows = await ctx.db.query(`select * from hennesey.workspace_files where project_id = $1 and workspace_id = $2 order by path`, [ctx.projectId, wsId]);
  return rows.map(rowToFile);
}
