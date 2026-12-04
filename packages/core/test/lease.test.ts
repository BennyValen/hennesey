import { describe, expect, it } from 'vitest';
import {
  assertAcquirable,
  assertLeaseSignature,
  assertLeaseTransition,
  checkFence,
  claim,
  createLease,
  evaluateExpiry,
  heartbeat,
  LeaseConflict,
  LeaseLost,
  LeaseNotClaimable,
  LeaseTampered,
  release,
  signLease,
  transfer,
  ValidationError,
  verifyLease,
  type SandboxLease,
} from '../src/index.js';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const base = () =>
  createLease(
    { lease_id: 'lse_1', sandbox_id: 'sbx_1', provider: 'mock', worker_id: 'w1', agent_run_id: 'run_1', ttl_ms: 20_000, heartbeat_interval_ms: 10_000, transfer_grace_period_ms: 30_000 },
    T0,
  );
const fence = (l: SandboxLease, worker = l.owner.worker_id) => ({ lease_id: l.lease_id, worker_id: worker, version: l.version });

describe('lease state machine', () => {
  it('creates an active lease at version 1 with defaults', () => {
    const l = createLease({ lease_id: 'a', sandbox_id: 's', provider: 'mock', worker_id: 'w', agent_run_id: 'r' }, T0);
    expect(l.state).toBe('active');
    expect(l.version).toBe(1);
    expect(l.owner_since_version).toBe(1);
    expect(l.ttl_ms).toBe(20_000);
    expect(l.heartbeat_interval_ms).toBe(10_000);
    expect(l.transfer_grace_period_ms).toBe(30_000);
    expect(l.owner.expires_at).toBe(new Date(T0 + 20_000).toISOString());
  });

  it('rejects nonsensical timings', () => {
    expect(() => createLease({ lease_id: 'a', sandbox_id: 's', provider: 'mock', worker_id: 'w', agent_run_id: 'r', ttl_ms: 1000, heartbeat_interval_ms: 1000 }, T0)).toThrow(ValidationError);
    expect(() => createLease({ lease_id: 'a', sandbox_id: '', provider: 'mock', worker_id: 'w', agent_run_id: 'r' }, T0)).toThrow(ValidationError);
  });

  it('heartbeat renews expiry and bumps version', () => {
    const l = base();
    const h = heartbeat(l, fence(l), T0 + 5000, { process_manifest: { open_files: ['a'], running_pids: [1], browser_sessions: [] } });
    expect(h.version).toBe(2);
    expect(h.owner.expires_at).toBe(new Date(T0 + 25_000).toISOString());
    expect(h.process_manifest?.open_files).toEqual(['a']);
  });

  it('expires lazily once ttl passes', () => {
    const l = base();
    expect(evaluateExpiry(l, T0 + 19_999).state).toBe('active');
    const e = evaluateExpiry(l, T0 + 20_000);
    expect(e.state).toBe('expired');
    expect(e.version).toBe(2);
  });

  it('acquire is blocked while active and during the grace period, then allowed', () => {
    const l = base();
    expect(() => assertAcquirable(l, T0 + 1000)).toThrow(LeaseConflict);
    try {
      assertAcquirable(l, T0 + 1000);
    } catch (e) {
      expect((e as LeaseConflict).details.expires_at).toBe(l.owner.expires_at);
    }
    const expired = evaluateExpiry(l, T0 + 21_000);
    expect(() => assertAcquirable(expired, T0 + 21_000)).toThrow(/grace period/);
    expect(() => assertAcquirable(expired, T0 + 50_001)).not.toThrow();
    expect(() => assertAcquirable(null, T0)).not.toThrow();
  });

  it('claim after expiry changes owner, continues version, and fences the old owner', () => {
    const l = heartbeat(base(), fence(base()), T0 + 1000);
    const oldFence = fence(l);
    const expired = evaluateExpiry(l, T0 + 30_000);
    const c = claim(expired, { worker_id: 'w2' }, T0 + 30_000);
    expect(c.state).toBe('active');
    expect(c.owner.worker_id).toBe('w2');
    expect(c.owner.agent_run_id).toBe('run_1');
    expect(c.version).toBe(expired.version + 1);
    expect(c.owner_since_version).toBe(c.version);
    // zombie: old worker with its old version
    expect(() => checkFence(c, oldFence)).toThrow(LeaseLost);
    // even if the zombie forges its worker id, its version is stale
    expect(() => checkFence(c, { ...oldFence, worker_id: 'w2' })).toThrow(/Stale lease version/);
    expect(() => checkFence(c, fence(c))).not.toThrow();
  });

  it('claim on an active lease conflicts; on a released lease is not claimable', () => {
    const l = base();
    expect(() => claim(l, { worker_id: 'w2' }, T0 + 1)).toThrow(LeaseConflict);
    const r = release(l, fence(l));
    expect(r.state).toBe('released');
    expect(() => claim(r, { worker_id: 'w2' }, T0 + 1)).toThrow(LeaseNotClaimable);
  });

  it('claim checks agent_run_id when given', () => {
    const e = evaluateExpiry(base(), T0 + 99_000);
    expect(() => claim(e, { worker_id: 'w2', agent_run_id: 'other' }, T0 + 99_000)).toThrow(ValidationError);
  });

  it('planned transfer: only the target can claim before the grace deadline', () => {
    const l = base();
    const t = transfer(l, fence(l), 'w2', T0 + 1000);
    expect(t.state).toBe('transferring');
    expect(() => checkFence(t, fence(t, 'w1'))).toThrow(LeaseLost); // old owner must stop
    expect(() => claim(t, { worker_id: 'w3' }, T0 + 2000)).toThrow(LeaseConflict);
    const c = claim(t, { worker_id: 'w2' }, T0 + 2000);
    expect(c.owner.worker_id).toBe('w2');
    expect(c.transfer_target).toBeNull();
  });

  it('an unaccepted transfer expires after the grace period', () => {
    const l = base();
    const t = transfer(l, fence(l), 'w2', T0);
    expect(evaluateExpiry(t, T0 + 29_999).state).toBe('transferring');
    const e = evaluateExpiry(t, T0 + 30_000);
    expect(e.state).toBe('expired');
    expect(claim(e, { worker_id: 'w3' }, T0 + 30_000).owner.worker_id).toBe('w3');
  });

  it('transfer to self is rejected', () => {
    const l = base();
    expect(() => transfer(l, fence(l), 'w1', T0)).toThrow(ValidationError);
  });

  it('heartbeats from a non-owner or after expiry are LeaseLost', () => {
    const l = base();
    expect(() => heartbeat(l, fence(l, 'intruder'), T0)).toThrow(LeaseLost);
    const e = evaluateExpiry(l, T0 + 20_000);
    expect(() => heartbeat(e, fence(l), T0 + 20_000)).toThrow(/expired/);
  });

  it('rejects a version from the future', () => {
    const l = base();
    expect(() => checkFence(l, { ...fence(l), version: 99 })).toThrow(/future/);
  });

  it('signs and verifies; detects tampering', () => {
    const secret = 'test-secret';
    const s = signLease(base(), secret);
    expect(s.signature).toMatch(/^[0-9a-f]{64}$/);
    expect(verifyLease(s, secret)).toBe(true);
    expect(verifyLease(s, 'other-secret')).toBe(false);
    const tampered = { ...s, owner: { ...s.owner, worker_id: 'evil' } };
    expect(verifyLease(tampered, secret)).toBe(false);
    expect(() => assertLeaseSignature(tampered, secret)).toThrow(LeaseTampered);
  });

  it('signature is independent of key order (canonical JSON)', () => {
    const secret = 'k';
    const s = signLease(base(), secret);
    const reordered = JSON.parse(JSON.stringify(s, Object.keys(s).reverse())) as SandboxLease;
    expect(verifyLease({ ...reordered, owner: { ...s.owner } }, secret)).toBe(true);
  });

  it('enforces the transition table', () => {
    expect(() => assertLeaseTransition('released', 'active')).toThrow();
    expect(() => assertLeaseTransition('expired', 'active')).not.toThrow();
  });
});
