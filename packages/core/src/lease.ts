/**
 * The lease state machine. Pure functions: given the current lease (or null),
 * the clock, and a request, they return the next lease or throw a typed error.
 * The control plane persists the result with a compare-and-swap on `version`.
 *
 *            acquire                transfer(target)
 *   (none) ──────────▶ active ─────────────────────▶ transferring
 *                       │  ▲  ╲                         │   │
 *             release   │  │   ╲ ttl passes              │   │ target claims
 *                       ▼  │    ▼                        │   ▼
 *                  released │  expired ◀── grace passes ─┘  active (new owner)
 *                           │    │
 *                           └────┘ claim (any worker; first one wins)
 */

import { InvalidTransition, LeaseConflict, LeaseLost, LeaseNotClaimable, LeaseTampered, ValidationError } from './errors.js';
import { canonicalJSON, hmacSha256Hex, safeEqual } from './crypto.js';
import {
  LEASE_DEFAULTS,
  type LeaseFence,
  type ProcessManifest,
  type ProviderName,
  type SandboxLease,
  type SnapshotRef,
} from './types.js';

export interface AcquireRequest {
  lease_id: string;
  sandbox_id: string;
  provider: ProviderName;
  worker_id: string;
  agent_run_id: string;
  ttl_ms?: number;
  heartbeat_interval_ms?: number;
  transfer_grace_period_ms?: number;
  snapshot_ref?: SnapshotRef | null;
  process_manifest?: ProcessManifest | null;
}

export interface HeartbeatUpdate {
  process_manifest?: ProcessManifest | null;
  snapshot_ref?: SnapshotRef | null;
}

const iso = (ms: number) => new Date(ms).toISOString();
const ms = (s: string) => new Date(s).getTime();

function bump(lease: SandboxLease, patch: Partial<SandboxLease>): SandboxLease {
  return { ...lease, ...patch, version: lease.version + 1, signature: '' };
}

export function validateLeaseTimings(t: { ttl_ms: number; heartbeat_interval_ms: number; transfer_grace_period_ms: number }): void {
  if (!Number.isInteger(t.ttl_ms) || t.ttl_ms < 100) throw new ValidationError('ttl_ms must be an integer >= 100');
  if (!Number.isInteger(t.heartbeat_interval_ms) || t.heartbeat_interval_ms < 50)
    throw new ValidationError('heartbeat_interval_ms must be an integer >= 50');
  if (t.heartbeat_interval_ms >= t.ttl_ms)
    throw new ValidationError('heartbeat_interval_ms must be smaller than ttl_ms, or every lease would expire between heartbeats');
  if (!Number.isInteger(t.transfer_grace_period_ms) || t.transfer_grace_period_ms < 0)
    throw new ValidationError('transfer_grace_period_ms must be an integer >= 0');
}

/** Lazy expiry: if the lease's time is up, return it in the `expired` state (version bumped). */
export function evaluateExpiry(lease: SandboxLease, now: number): SandboxLease {
  if ((lease.state === 'active' || lease.state === 'transferring') && now >= ms(lease.owner.expires_at)) {
    return bump(lease, { state: 'expired', transfer_target: null });
  }
  return lease;
}

/** End of the window during which only `claim` (not `acquire`) may take the sandbox. */
export function graceEndsAt(lease: SandboxLease): number {
  return ms(lease.owner.expires_at) + lease.transfer_grace_period_ms;
}

/**
 * Decide whether a fresh lease may be created for a sandbox whose latest lease is `current`
 * (already passed through `evaluateExpiry`). Throws LeaseConflict if not.
 */
export function assertAcquirable(current: SandboxLease | null, now: number): void {
  if (!current) return;
  if (current.state === 'active' || current.state === 'transferring') {
    throw new LeaseConflict(`Sandbox ${current.sandbox_id} is leased by worker ${current.owner.worker_id}`, {
      lease_id: current.lease_id,
      sandbox_id: current.sandbox_id,
      expires_at: current.owner.expires_at,
      state: current.state,
    });
  }
  if (current.state === 'expired' && now < graceEndsAt(current)) {
    throw new LeaseConflict(
      `Sandbox ${current.sandbox_id} is in its grace period: only a claim can take it until ${iso(graceEndsAt(current))}`,
      {
        lease_id: current.lease_id,
        sandbox_id: current.sandbox_id,
        expires_at: current.owner.expires_at,
        claimable_until: iso(graceEndsAt(current)),
        state: current.state,
        reason: 'grace_period',
      },
    );
  }
}

export function createLease(req: AcquireRequest, now: number): SandboxLease {
  const timings = {
    ttl_ms: req.ttl_ms ?? LEASE_DEFAULTS.ttl_ms,
    heartbeat_interval_ms: req.heartbeat_interval_ms ?? LEASE_DEFAULTS.heartbeat_interval_ms,
    transfer_grace_period_ms: req.transfer_grace_period_ms ?? LEASE_DEFAULTS.transfer_grace_period_ms,
  };
  validateLeaseTimings(timings);
  if (!req.sandbox_id) throw new ValidationError('sandbox_id is required');
  if (!req.worker_id) throw new ValidationError('worker_id is required');
  if (!req.agent_run_id) throw new ValidationError('agent_run_id is required');
  return {
    lease_id: req.lease_id,
    sandbox_id: req.sandbox_id,
    provider: req.provider,
    owner: {
      worker_id: req.worker_id,
      agent_run_id: req.agent_run_id,
      acquired_at: iso(now),
      expires_at: iso(now + timings.ttl_ms),
    },
    state: 'active',
    ...timings,
    snapshot_ref: req.snapshot_ref ?? null,
    process_manifest: req.process_manifest ?? null,
    transfer_target: null,
    owner_since_version: 1,
    version: 1,
    signature: '',
  };
}

/**
 * The fencing rule. Throws LeaseLost unless `fence` proves current ownership.
 * `lease` must already have been passed through `evaluateExpiry`.
 */
export function checkFence(lease: SandboxLease, fence: LeaseFence): void {
  const details = {
    lease_id: lease.lease_id,
    state: lease.state,
    current_owner: lease.owner.worker_id,
    current_version: lease.version,
    owner_since_version: lease.owner_since_version,
    your_version: fence.version,
  };
  if (fence.lease_id !== lease.lease_id) throw new LeaseLost('Lease id does not match', details);
  if (lease.state !== 'active') {
    throw new LeaseLost(`Lease is ${lease.state}; worker ${fence.worker_id} must stop acting on sandbox ${lease.sandbox_id}`, details);
  }
  if (lease.owner.worker_id !== fence.worker_id) {
    throw new LeaseLost(`Lease is now owned by worker ${lease.owner.worker_id}, not ${fence.worker_id}`, details);
  }
  if (!Number.isInteger(fence.version) || fence.version < lease.owner_since_version) {
    throw new LeaseLost(`Stale lease version ${fence.version}: ownership was re-established at version ${lease.owner_since_version}`, details);
  }
  if (fence.version > lease.version) {
    throw new LeaseLost(`Lease version ${fence.version} is from the future (current is ${lease.version})`, details);
  }
}

export function heartbeat(lease: SandboxLease, fence: LeaseFence, now: number, update: HeartbeatUpdate = {}): SandboxLease {
  checkFence(lease, fence);
  return bump(lease, {
    owner: { ...lease.owner, expires_at: iso(now + lease.ttl_ms) },
    ...(update.process_manifest !== undefined ? { process_manifest: update.process_manifest } : {}),
    ...(update.snapshot_ref !== undefined ? { snapshot_ref: update.snapshot_ref } : {}),
  });
}

/** Planned handoff: the lease waits up to `transfer_grace_period_ms` for `target` to claim it. */
export function transfer(lease: SandboxLease, fence: LeaseFence, target: string, now: number): SandboxLease {
  checkFence(lease, fence);
  if (!target) throw new ValidationError('target_worker_id is required');
  if (target === lease.owner.worker_id) throw new ValidationError('Cannot transfer a lease to its current owner');
  return bump(lease, {
    state: 'transferring',
    transfer_target: target,
    owner: { ...lease.owner, expires_at: iso(now + Math.max(lease.transfer_grace_period_ms, 1)) },
  });
}

export interface ClaimOptions {
  worker_id: string;
  agent_run_id?: string;
}

/**
 * Take ownership of a lease that is expired (unplanned takeover) or transferring
 * to this worker (planned handoff). The version continues, so every call from the
 * previous owner becomes stale. `lease` must already have passed `evaluateExpiry`.
 */
export function claim(lease: SandboxLease, opts: ClaimOptions, now: number): SandboxLease {
  if (!opts.worker_id) throw new ValidationError('worker_id is required');
  if (opts.agent_run_id && opts.agent_run_id !== lease.owner.agent_run_id) {
    throw new ValidationError(`Lease belongs to run ${lease.owner.agent_run_id}, not ${opts.agent_run_id}`);
  }
  if (lease.state === 'active') {
    throw new LeaseConflict(`Lease is still active (owned by ${lease.owner.worker_id})`, {
      lease_id: lease.lease_id,
      expires_at: lease.owner.expires_at,
      state: lease.state,
    });
  }
  if (lease.state === 'transferring' && lease.transfer_target !== opts.worker_id) {
    throw new LeaseConflict(`Lease is being transferred to ${lease.transfer_target}`, {
      lease_id: lease.lease_id,
      expires_at: lease.owner.expires_at,
      state: lease.state,
      transfer_target: lease.transfer_target,
    });
  }
  if (lease.state === 'released') {
    throw new LeaseNotClaimable('Lease was released; acquire the sandbox instead', { lease_id: lease.lease_id });
  }
  const version = lease.version + 1;
  return {
    ...lease,
    state: 'active',
    transfer_target: null,
    owner: {
      worker_id: opts.worker_id,
      agent_run_id: lease.owner.agent_run_id,
      acquired_at: iso(now),
      expires_at: iso(now + lease.ttl_ms),
    },
    owner_since_version: version,
    version,
    signature: '',
  };
}

export function release(lease: SandboxLease, fence: LeaseFence): SandboxLease {
  checkFence(lease, fence);
  return bump(lease, { state: 'released', transfer_target: null });
}

/** Explicit transition table, used by tests and the protocol spec. */
export const LEASE_TRANSITIONS: Record<string, readonly string[]> = {
  active: ['active', 'transferring', 'expired', 'released'],
  transferring: ['active', 'expired'],
  expired: ['active'],
  released: [],
};

export function assertLeaseTransition(from: SandboxLease['state'], to: SandboxLease['state']): void {
  if (!LEASE_TRANSITIONS[from]?.includes(to)) {
    throw new InvalidTransition(`Lease cannot go from ${from} to ${to}`);
  }
}

// ---------------------------------------------------------------- signing

export function leaseSigningPayload(lease: SandboxLease): string {
  const { signature: _sig, ...body } = lease;
  return canonicalJSON(body);
}

export function signLease(lease: SandboxLease, secret: string): SandboxLease {
  if (!secret) throw new ValidationError('Signing secret is empty');
  return { ...lease, signature: hmacSha256Hex(secret, leaseSigningPayload(lease)) };
}

export function verifyLease(lease: SandboxLease, secret: string): boolean {
  return safeEqual(lease.signature, hmacSha256Hex(secret, leaseSigningPayload(lease)));
}

export function assertLeaseSignature(lease: SandboxLease, secret: string): void {
  if (!verifyLease(lease, secret)) {
    throw new LeaseTampered(`Lease ${lease.lease_id} failed signature verification; it was modified outside Hennesey`, {
      lease_id: lease.lease_id,
    });
  }
}
