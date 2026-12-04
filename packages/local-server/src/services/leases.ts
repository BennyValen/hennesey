import {
  assertAcquirable,
  AuthorityRevoked,
  checkFence,
  claim as claimTransition,
  createLease,
  evaluateExpiry,
  heartbeat as heartbeatTransition,
  LeaseConflict,
  LeaseLost,
  LeaseNotClaimable,
  LeaseNotFound,
  LeaseTampered,
  newId,
  PROVIDERS,
  release as releaseTransition,
  signLease,
  transfer as transferTransition,
  ValidationError,
  verifyLease,
  type AgentRun,
  type LeaseFence,
  type ProcessManifest,
  type ProviderName,
  type SandboxLease,
  type SnapshotRef,
} from '@hennesey/core';
import type { Ctx, Q } from '../context.js';
import { fromJson, isUniqueViolation, json, toIso } from '../db.js';
import { audit } from './audit.js';
import { enforceNewWork, meterLeaseTime } from './usage.js';
import { loadRun, rowToRun } from './runs.js';

export function rowToLease(r: Record<string, unknown>): SandboxLease {
  return {
    lease_id: r.lease_id as string,
    sandbox_id: r.sandbox_id as string,
    provider: r.provider as ProviderName,
    owner: {
      worker_id: r.worker_id as string,
      agent_run_id: r.agent_run_id as string,
      acquired_at: toIso(r.acquired_at),
      expires_at: toIso(r.expires_at),
    },
    state: r.state as SandboxLease['state'],
    heartbeat_interval_ms: Number(r.heartbeat_interval_ms),
    ttl_ms: Number(r.ttl_ms),
    transfer_grace_period_ms: Number(r.transfer_grace_period_ms),
    snapshot_ref: (fromJson<SnapshotRef | null>(r.snapshot_ref) ?? null) as SnapshotRef | null,
    process_manifest: (fromJson<ProcessManifest | null>(r.process_manifest) ?? null) as ProcessManifest | null,
    transfer_target: (r.transfer_target as string) ?? null,
    owner_since_version: Number(r.owner_since_version),
    version: Number(r.version),
    signature: r.signature as string,
  };
}

function verified(ctx: Ctx, lease: SandboxLease): SandboxLease {
  if (!ctx.verifySecrets.some((s) => verifyLease(lease, s))) {
    throw new LeaseTampered(`Lease ${lease.lease_id} failed signature verification (modified outside Hennesey, or the signing secret changed)`, {
      lease_id: lease.lease_id,
    });
  }
  return lease;
}

export async function loadLease(ctx: Ctx, q: Q, leaseId: string, forUpdate = false): Promise<SandboxLease> {
  const rows = await q.query(
    `select * from hennesey.leases where project_id = $1 and lease_id = $2 ${forUpdate ? 'for update' : ''}`,
    [ctx.projectId, leaseId],
  );
  if (!rows[0]) throw new LeaseNotFound(`Lease ${leaseId} not found`, { lease_id: leaseId });
  return verified(ctx, rowToLease(rows[0]));
}

async function latestBy(ctx: Ctx, q: Q, column: 'sandbox_id' | 'agent_run_id', value: string, forUpdate: boolean): Promise<SandboxLease | null> {
  const rows = await q.query(
    `select * from hennesey.leases where project_id = $1 and ${column} = $2
     order by created_at desc, lease_id desc limit 1 ${forUpdate ? 'for update' : ''}`,
    [ctx.projectId, value],
  );
  return rows[0] ? verified(ctx, rowToLease(rows[0])) : null;
}

export const latestLeaseForSandbox = (ctx: Ctx, q: Q, sandboxId: string, forUpdate = false) => latestBy(ctx, q, 'sandbox_id', sandboxId, forUpdate);
export const latestLeaseForRun = (ctx: Ctx, q: Q, runId: string, forUpdate = false) => latestBy(ctx, q, 'agent_run_id', runId, forUpdate);

/** Persist a lease transition with a compare-and-swap on version, and append to lease_history. */
export async function writeLease(ctx: Ctx, q: Q, prev: SandboxLease | null, next: SandboxLease, event: string): Promise<SandboxLease> {
  const signed = signLease(next, ctx.signSecret);
  const now = ctx.nowIso();
  const cols = [
    signed.sandbox_id,
    signed.provider,
    signed.owner.worker_id,
    signed.owner.agent_run_id,
    signed.owner.acquired_at,
    signed.owner.expires_at,
    signed.state,
    signed.heartbeat_interval_ms,
    signed.ttl_ms,
    signed.transfer_grace_period_ms,
    json(signed.snapshot_ref),
    json(signed.process_manifest),
    signed.transfer_target,
    signed.owner_since_version,
    signed.version,
    signed.signature,
    now,
  ];
  const history =
    event === 'heartbeat'
      ? Promise.resolve()
      : q.query(
          `insert into hennesey.lease_history (history_id, project_id, lease_id, sandbox_id, event, version, worker_id, state, lease, at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::timestamptz)`,
          [newId('lh'), ctx.projectId, signed.lease_id, signed.sandbox_id, event, signed.version, signed.owner.worker_id, signed.state, json(signed), now],
        );
  // The lease write and its history row are independent: send them together (one pipelined round trip).
  if (!prev) {
    const insert = q.query(
      `insert into hennesey.leases (sandbox_id, provider, worker_id, agent_run_id, acquired_at, expires_at, state,
         heartbeat_interval_ms, ttl_ms, transfer_grace_period_ms, snapshot_ref, process_manifest, transfer_target,
         owner_since_version, version, signature, updated_at, created_at, lease_id, project_id)
       values ($1, $2, $3, $4, $5::timestamptz, $6::timestamptz, $7, $8, $9, $10, $11::jsonb, $12::jsonb, $13, $14, $15, $16,
         $17::timestamptz, $17::timestamptz, $18, $19)`,
      [...cols, signed.lease_id, ctx.projectId],
    );
    await Promise.all([insert, history]);
  } else {
    const update = q.query(
      `update hennesey.leases set sandbox_id = $1, provider = $2, worker_id = $3, agent_run_id = $4,
         acquired_at = $5::timestamptz, expires_at = $6::timestamptz, state = $7, heartbeat_interval_ms = $8, ttl_ms = $9,
         transfer_grace_period_ms = $10, snapshot_ref = $11::jsonb, process_manifest = $12::jsonb, transfer_target = $13,
         owner_since_version = $14, version = $15, signature = $16, updated_at = $17::timestamptz
       where project_id = $18 and lease_id = $19 and version = $20
       returning lease_id`,
      [...cols, ctx.projectId, signed.lease_id, prev.version],
    );
    const [rows] = await Promise.all([update, history]);
    if (rows.length === 0) {
      throw new LeaseConflict('Lease was modified concurrently; retry', { lease_id: signed.lease_id });
    }
    // Lease-hours: bill the time the lease was held up to this change (never past its expiry).
    if (ctx.org && (prev.state === 'active' || prev.state === 'transferring')) await meterLeaseTime(ctx, q, prev.lease_id, prev.owner.expires_at);
  }
  return signed;
}

type Outcome<T> = { ok: T; err?: undefined } | { ok?: undefined; err: unknown };

/** Create the run if needed and point it at its current lease, in one statement. */
function upsertRunLease(ctx: Ctx, q: Q, runId: string, leaseId: string) {
  return q.query(
    `insert into hennesey.runs (project_id, run_id, current_lease_id, created_at, updated_at) values ($1, $2, $3, $4::timestamptz, $4::timestamptz)
     on conflict (project_id, run_id) do update set current_lease_id = excluded.current_lease_id, updated_at = excluded.updated_at`,
    [ctx.projectId, runId, leaseId, ctx.nowIso()],
  );
}

/** Run a lease mutation in a transaction; lazy expiry is committed even when the mutation is rejected. */
async function mutate<T>(ctx: Ctx, fn: (q: Q, expired: SandboxLease[]) => Promise<Outcome<T>>): Promise<T> {
  const expired: SandboxLease[] = [];
  let res: Outcome<T>;
  try {
    res = await ctx.db.tx((q) => {
      expired.length = 0; // a retried transaction starts over
      return fn(q, expired);
    });
  } catch (e) {
    expired.length = 0;
    throw e;
  }
  for (const l of expired) await ctx.notifier.leaseExpired(ctx.projectId, l);
  if (res.err !== undefined) throw res.err;
  return res.ok as T;
}

async function applyExpiry(ctx: Ctx, q: Q, lease: SandboxLease, expired: SandboxLease[]): Promise<SandboxLease> {
  const ev = evaluateExpiry(lease, ctx.now());
  if (ev === lease) return lease;
  const saved = await writeLease(ctx, q, lease, ev, 'expired');
  // Resource locks held under this lease are released lazily by workspace cleanup,
  // which also produces the partial-writes report.
  await audit(ctx, q, lease.owner.agent_run_id, 'lease_expired', lease.owner.worker_id, { lease_id: lease.lease_id, sandbox_id: lease.sandbox_id, version: saved.version });
  expired.push(saved);
  return saved;
}

function str(body: Record<string, unknown>, key: string, required = true): string | undefined {
  const v = body[key];
  if (v === undefined || v === null || v === '') {
    if (required) throw new ValidationError(`${key} is required`);
    return undefined;
  }
  if (typeof v !== 'string') throw new ValidationError(`${key} must be a string`);
  return v;
}

function int(body: Record<string, unknown>, key: string): number | undefined {
  const v = body[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v)) throw new ValidationError(`${key} must be an integer`);
  return v;
}

export function fenceFromBody(body: Record<string, unknown>, leaseId: string): LeaseFence {
  const version = int(body, 'version');
  if (version === undefined) throw new ValidationError('version is required');
  return { lease_id: leaseId, worker_id: str(body, 'worker_id')!, version };
}

async function liveLeaseForSandbox(ctx: Ctx, sandboxId: string): Promise<SandboxLease | null> {
  const rows = await ctx.db.query(
    `select * from hennesey.leases where project_id = $1 and sandbox_id = $2 and state in ('active','transferring') limit 1`,
    [ctx.projectId, sandboxId],
  );
  return rows[0] ? rowToLease(rows[0]) : null;
}

async function conflictFromUnique(ctx: Ctx, sandboxId: string): Promise<LeaseConflict> {
  const live = await liveLeaseForSandbox(ctx, sandboxId);
  return new LeaseConflict(`Sandbox ${sandboxId} is leased by another worker`, {
    sandbox_id: sandboxId,
    lease_id: live?.lease_id ?? null,
    expires_at: live?.owner.expires_at ?? null,
    state: live?.state ?? null,
  });
}

// ------------------------------------------------------------ operations

export async function acquire(ctx: Ctx, body: Record<string, unknown>): Promise<SandboxLease> {
  const sandbox_id = str(body, 'sandbox_id')!;
  const provider = (str(body, 'provider', false) ?? 'mock') as ProviderName;
  if (!PROVIDERS.includes(provider)) throw new ValidationError(`provider must be one of ${PROVIDERS.join(', ')}`);
  const worker_id = str(body, 'worker_id')!;
  const agent_run_id = str(body, 'agent_run_id')!;
  const req = {
    lease_id: newId('lse'),
    sandbox_id,
    provider,
    worker_id,
    agent_run_id,
    ttl_ms: int(body, 'ttl_ms'),
    heartbeat_interval_ms: int(body, 'heartbeat_interval_ms'),
    transfer_grace_period_ms: int(body, 'transfer_grace_period_ms'),
    snapshot_ref: (body.snapshot_ref as SnapshotRef) ?? null,
    process_manifest: (body.process_manifest as ProcessManifest) ?? null,
  };
  try {
    return await mutate(ctx, async (q, expired) => {
      const now = ctx.now();
      let current = await latestLeaseForSandbox(ctx, q, sandbox_id, true);
      if (current) current = await applyExpiry(ctx, q, current, expired);
      try {
        assertAcquirable(current, now);
      } catch (err) {
        return { err };
      }
      // Billing never touches running work: only NEW leases are refused at a plan limit.
      try {
        await enforceNewWork(ctx, q, ['lease_hours', 'effects'], 'New leases are paused');
      } catch (err) {
        return { err };
      }
      const lease = createLease(req, now);
      const [saved] = await Promise.all([
        writeLease(ctx, q, null, lease, 'acquired'),
        upsertRunLease(ctx, q, agent_run_id, lease.lease_id),
        audit(ctx, q, agent_run_id, 'lease_acquired', worker_id, { lease_id: lease.lease_id, sandbox_id, provider }),
      ]);
      return { ok: saved };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw await conflictFromUnique(ctx, sandbox_id);
    throw e;
  }
}

export async function heartbeat(ctx: Ctx, leaseId: string, body: Record<string, unknown>): Promise<SandboxLease> {
  const fence = fenceFromBody(body, leaseId);
  return mutate(ctx, async (q, expired) => {
    const lease = await applyExpiry(ctx, q, await loadLease(ctx, q, leaseId, true), expired);
    try {
      const next = heartbeatTransition(lease, fence, ctx.now(), {
        process_manifest: body.process_manifest as ProcessManifest | undefined,
        snapshot_ref: body.snapshot_ref as SnapshotRef | undefined,
      });
      return { ok: await writeLease(ctx, q, lease, next, 'heartbeat') };
    } catch (err) {
      return { err };
    }
  });
}

export async function transfer(ctx: Ctx, leaseId: string, body: Record<string, unknown>): Promise<SandboxLease> {
  const fence = fenceFromBody(body, leaseId);
  const target = str(body, 'target_worker_id')!;
  return mutate(ctx, async (q, expired) => {
    const lease = await applyExpiry(ctx, q, await loadLease(ctx, q, leaseId, true), expired);
    let next: SandboxLease;
    try {
      next = transferTransition(lease, fence, target, ctx.now());
    } catch (err) {
      return { err };
    }
    const saved = await writeLease(ctx, q, lease, next, 'transfer_started');
    await audit(ctx, q, lease.owner.agent_run_id, 'lease_transfer_started', fence.worker_id, { lease_id: leaseId, target_worker_id: target });
    return { ok: saved };
  });
}

export interface ClaimResult {
  lease: SandboxLease;
  previous_owner: string;
  previous_state: SandboxLease['state'];
  previous_expires_at: string;
  claimed_within_grace: boolean;
}

export async function claim(ctx: Ctx, body: Record<string, unknown>): Promise<ClaimResult> {
  const worker_id = str(body, 'worker_id')!;
  const lease_id = str(body, 'lease_id', false);
  const sandbox_id = str(body, 'sandbox_id', false);
  const agent_run_id = str(body, 'agent_run_id', false);
  if (!lease_id && !sandbox_id && !agent_run_id) throw new ValidationError('Provide lease_id, sandbox_id or agent_run_id');
  let sandboxForError = sandbox_id ?? '';
  try {
    return await mutate(ctx, async (q, expired) => {
      let lease = lease_id
        ? await loadLease(ctx, q, lease_id, true)
        : sandbox_id
          ? await latestLeaseForSandbox(ctx, q, sandbox_id, true)
          : await latestLeaseForRun(ctx, q, agent_run_id!, true);
      if (!lease) return { err: new LeaseNotFound('No lease found to claim', { lease_id, sandbox_id, agent_run_id }) };
      sandboxForError = lease.sandbox_id;
      lease = await applyExpiry(ctx, q, lease, expired);
      const newest = await latestLeaseForSandbox(ctx, q, lease.sandbox_id, false);
      if (newest && newest.lease_id !== lease.lease_id) {
        return { err: new LeaseNotClaimable('A newer lease exists for this sandbox', { lease_id: lease.lease_id, newer_lease_id: newest.lease_id }) };
      }
      let next: SandboxLease;
      try {
        next = claimTransition(lease, { worker_id, agent_run_id }, ctx.now());
      } catch (err) {
        return { err };
      }
      const event = lease.state === 'transferring' ? 'transferred' : 'claimed';
      const [saved] = await Promise.all([
        writeLease(ctx, q, lease, next, event),
        upsertRunLease(ctx, q, next.owner.agent_run_id, next.lease_id),
        audit(ctx, q, next.owner.agent_run_id, event === 'transferred' ? 'lease_transferred' : 'lease_claimed', worker_id, {
          lease_id: next.lease_id,
          from_worker: lease.owner.worker_id,
          to_worker: worker_id,
          version: next.version,
        }),
      ]);
      const withinGrace = ctx.now() <= Date.parse(lease.owner.expires_at) + lease.transfer_grace_period_ms;
      return {
        ok: { lease: saved, previous_owner: lease.owner.worker_id, previous_state: lease.state, previous_expires_at: lease.owner.expires_at, claimed_within_grace: withinGrace },
      };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw await conflictFromUnique(ctx, sandboxForError);
    throw e;
  }
}

export async function release(ctx: Ctx, leaseId: string, body: Record<string, unknown>): Promise<SandboxLease> {
  const fence = fenceFromBody(body, leaseId);
  return mutate(ctx, async (q, expired) => {
    const lease = await applyExpiry(ctx, q, await loadLease(ctx, q, leaseId, true), expired);
    let next: SandboxLease;
    try {
      next = releaseTransition(lease, fence);
    } catch (err) {
      return { err };
    }
    const [saved] = await Promise.all([
      writeLease(ctx, q, lease, next, 'released'),
      q.query(
        `update hennesey.resource_locks set state = 'released', released_at = $3::timestamptz, release_reason = 'lease_released'
         where project_id = $1 and lease_id = $2 and state = 'held'`,
        [ctx.projectId, leaseId, ctx.nowIso()],
      ),
      audit(ctx, q, lease.owner.agent_run_id, 'lease_released', fence.worker_id, { lease_id: leaseId, reason: body.reason ?? null }),
    ]);
    return { ok: saved };
  });
}

/** Move a run to a new sandbox (possibly on another provider) atomically: release old lease, acquire new. */
export async function failover(ctx: Ctx, leaseId: string, body: Record<string, unknown>): Promise<{ lease: SandboxLease; previous: SandboxLease }> {
  const fence = fenceFromBody(body, leaseId);
  const sandbox_id = str(body, 'sandbox_id')!;
  const provider = (str(body, 'provider', false) ?? 'mock') as ProviderName;
  if (!PROVIDERS.includes(provider)) throw new ValidationError(`provider must be one of ${PROVIDERS.join(', ')}`);
  try {
    return await mutate(ctx, async (q, expired) => {
      const now = ctx.now();
      const old = await applyExpiry(ctx, q, await loadLease(ctx, q, leaseId, true), expired);
      let released: SandboxLease;
      try {
        released = releaseTransition(old, fence);
      } catch (err) {
        return { err };
      }
      let target = await latestLeaseForSandbox(ctx, q, sandbox_id, true);
      if (target) target = await applyExpiry(ctx, q, target, expired);
      try {
        assertAcquirable(target, now);
      } catch (err) {
        return { err };
      }
      const prevSaved = await writeLease(ctx, q, old, released, 'failover_released');
      const fresh = createLease(
        {
          lease_id: newId('lse'),
          sandbox_id,
          provider,
          worker_id: fence.worker_id,
          agent_run_id: old.owner.agent_run_id,
          ttl_ms: old.ttl_ms,
          heartbeat_interval_ms: old.heartbeat_interval_ms,
          transfer_grace_period_ms: old.transfer_grace_period_ms,
        },
        now,
      );
      const saved = await writeLease(ctx, q, null, fresh, 'failover_acquired');
      await q.query(`update hennesey.resource_locks set lease_id = $3 where project_id = $1 and lease_id = $2 and state = 'held'`, [
        ctx.projectId,
        leaseId,
        saved.lease_id,
      ]);
      await q.query(`update hennesey.runs set current_lease_id = $3, updated_at = $4::timestamptz where project_id = $1 and run_id = $2`, [
        ctx.projectId,
        old.owner.agent_run_id,
        saved.lease_id,
        ctx.nowIso(),
      ]);
      await audit(ctx, q, old.owner.agent_run_id, 'failover', fence.worker_id, {
        from: { lease_id: old.lease_id, sandbox_id: old.sandbox_id, provider: old.provider },
        to: { lease_id: saved.lease_id, sandbox_id, provider },
        reason: body.reason ?? null,
      });
      return { ok: { lease: saved, previous: prevSaved } };
    });
  } catch (e) {
    if (isUniqueViolation(e)) throw await conflictFromUnique(ctx, sandbox_id);
    throw e;
  }
}

/** Re-evaluate one lease for expiry (lazy) and return its current state. */
export async function getLease(ctx: Ctx, leaseId: string): Promise<SandboxLease> {
  return mutate(ctx, async (q, expired) => ({ ok: await applyExpiry(ctx, q, await loadLease(ctx, q, leaseId, true), expired) }));
}

export async function listLeases(ctx: Ctx, f: { agent_run_id?: string; sandbox_id?: string; state?: string; limit?: number }): Promise<SandboxLease[]> {
  const params: unknown[] = [ctx.projectId];
  let where = 'project_id = $1';
  for (const key of ['agent_run_id', 'sandbox_id', 'state'] as const) {
    if (f[key]) {
      params.push(f[key]);
      where += ` and ${key} = $${params.length}`;
    }
  }
  params.push(Math.min(Math.max(f.limit ?? 100, 1), 500));
  const rows = await ctx.db.query(`select * from hennesey.leases where ${where} order by created_at desc limit $${params.length}`, params);
  const out: SandboxLease[] = [];
  const now = ctx.now();
  for (const r of rows) {
    const l = rowToLease(r);
    if ((l.state === 'active' || l.state === 'transferring') && now >= Date.parse(l.owner.expires_at)) {
      out.push(await getLease(ctx, l.lease_id));
    } else out.push(verified(ctx, l));
  }
  return f.state ? out.filter((l) => l.state === f.state) : out;
}

export async function leaseHistory(ctx: Ctx, leaseId: string) {
  // 404 for an unknown lease (not an empty list), consistent with every other lookup by id.
  const exists = await ctx.db.query(`select 1 from hennesey.leases where project_id = $1 and lease_id = $2`, [ctx.projectId, leaseId]);
  if (!exists[0]) throw new LeaseNotFound(`Lease ${leaseId} not found`, { lease_id: leaseId });
  const rows = await ctx.db.query(
    `select * from hennesey.lease_history where project_id = $1 and lease_id = $2 order by at asc, version asc`,
    [ctx.projectId, leaseId],
  );
  return rows.map((r) => ({
    history_id: r.history_id,
    lease_id: r.lease_id,
    event: r.event,
    version: Number(r.version),
    worker_id: r.worker_id,
    state: r.state,
    lease: fromJson(r.lease),
    at: toIso(r.at),
  }));
}

export interface FenceOptions {
  runId?: string;
  /** Allow the call even if the run was halted by policy (compensation, outcome recording). */
  allowHalted?: boolean;
}

/**
 * The fencing gate for every sandbox-touching call: the caller must prove it is the
 * current owner of an active lease (and the run must not be halted by policy).
 * `fn` runs in the same transaction, with the lease row locked.
 */
export async function withFence<T>(
  ctx: Ctx,
  fence: LeaseFence | null,
  opts: FenceOptions,
  fn: (q: Q, lease: SandboxLease, run: AgentRun) => Promise<T>,
): Promise<T> {
  if (!fence) {
    throw new ValidationError(
      'This call touches a sandbox and must carry the lease fence (headers x-hennesey-lease-id, x-hennesey-worker-id, x-hennesey-lease-version)',
    );
  }
  return mutate(ctx, async (q, expired) => {
    // One round trip locks both the lease row and its run row (same lock order everywhere: lease -> run).
    const both = await q.query<{ lease: Record<string, unknown>; run: Record<string, unknown> }>(
      `select to_jsonb(l.*) as lease, to_jsonb(r.*) as run
         from hennesey.leases l join hennesey.runs r on r.project_id = l.project_id and r.run_id = l.agent_run_id
        where l.project_id = $1 and l.lease_id = $2
        for update of l, r`,
      [ctx.projectId, fence.lease_id],
    );
    const lease = await applyExpiry(ctx, q, both[0] ? verified(ctx, rowToLease(fromJson(both[0].lease))) : await loadLease(ctx, q, fence.lease_id, true), expired);
    try {
      checkFence(lease, fence);
    } catch (err) {
      return { err };
    }
    if (opts.runId && opts.runId !== lease.owner.agent_run_id) {
      return { err: new ValidationError(`Lease ${lease.lease_id} belongs to run ${lease.owner.agent_run_id}, not ${opts.runId}`) };
    }
    const run = both[0] ? rowToRun(fromJson(both[0].run)) : await loadRun(ctx, q, lease.owner.agent_run_id, true);
    if (run.status === 'halted_by_policy' && !opts.allowHalted) {
      return {
        err: new AuthorityRevoked(`Run ${run.run_id} was halted by policy (${run.halted_reason ?? 'no reason'}); its agents must stop acting`, {
          run_id: run.run_id,
          halted_reason: run.halted_reason,
          authority_version: run.authority_version,
        }),
      };
    }
    return { ok: await fn(q, lease, run) };
  });
}

export function leaseLostForMissing(leaseId: string): LeaseLost {
  return new LeaseLost(`Lease ${leaseId} is not active`, { lease_id: leaseId });
}
