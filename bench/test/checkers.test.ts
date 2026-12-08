/**
 * The checkers must catch what they claim to catch: each invariant has a history that passes and a
 * history that must fail. (A checker that always says "fine" would make every chaos number worthless.)
 */
import { describe, expect, it } from 'vitest';
import { checkTrial, type TrialData } from '../chaos/check.js';
import { checkLinearizable, type LeaseOp } from '../chaos/linearize.js';
import type { ForwardRecord } from '../lib/faultproxy.js';
import { clopperPearson, percentile, zeroFailureUpperBound, bootstrap } from '../lib/stats.js';

const L = 'lse_1';
const lease = (worker: string, osv: number, version: number, acquired: number, expires: number, prev: string | null = null) => ({
  lease_id: L,
  sandbox_id: 'sbx',
  state: 'active',
  version,
  osv,
  ttl_ms: 1000,
  worker,
  acquired_at: acquired,
  expires_at: expires,
  previous_owner: prev,
});
let n = 0;
const op = (o: Partial<LeaseOp> & Pick<LeaseOp, 'kind' | 'worker' | 'inv' | 'ret'>): LeaseOp => ({ id: `op${++n}`, leaseId: null, version: null, status: 200, out: null, optional: false, ...o });

describe('statistics', () => {
  it('rule of three and exact intervals', () => {
    expect(zeroFailureUpperBound(1000)).toBeCloseTo(0.002991, 5);
    expect(zeroFailureUpperBound(20000)).toBeCloseTo(0.0001498, 6);
    const [lo, hi] = clopperPearson(0, 10);
    expect(lo).toBe(0);
    expect(hi).toBeCloseTo(0.3085, 3);
    const [a, b] = clopperPearson(5, 10);
    expect(a).toBeCloseTo(0.187, 2);
    expect(b).toBeCloseTo(0.813, 2);
  });
  it('nearest-rank percentiles and a seeded bootstrap', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 99)).toBe(99);
    expect(percentile(xs, 100)).toBe(100);
    const ci1 = bootstrap(xs, (s) => percentile(s, 50), { seed: 7 });
    const ci2 = bootstrap(xs, (s) => percentile(s, 50), { seed: 7 });
    expect(ci1).toEqual(ci2);
    expect(ci1[0]).toBeLessThanOrEqual(50);
    expect(ci1[1]).toBeGreaterThanOrEqual(50);
  });
});

describe('linearizability of lease operations', () => {
  it('accepts a legal history: acquire, heartbeats, expiry, takeover', () => {
    const ops = [
      op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 201, out: lease('a', 1, 1, 5, 1005) }),
      op({ kind: 'heartbeat', worker: 'a', leaseId: L, version: 1, inv: 400, ret: 410, out: lease('a', 1, 2, 5, 1405) }),
      op({ kind: 'acquire', worker: 'b', inv: 500, ret: 510, status: 409, out: { code: 'LeaseConflict', details: null } }),
      op({ kind: 'claim', worker: 'b', inv: 1500, ret: 1510, out: lease('b', 4, 4, 1505, 2505, 'a') }),
      op({ kind: 'heartbeat', worker: 'a', leaseId: L, version: 2, inv: 1600, ret: 1610, status: 409, out: { code: 'LeaseLost', details: null } }),
    ];
    expect(checkLinearizable(ops).ok).toBe(true);
  });

  it('finds the order when concurrent operations overlap', () => {
    const ops = [
      op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 201, out: lease('a', 1, 1, 5, 1005) }),
      // the heartbeat was sent before the conflict but answered after it
      op({ kind: 'heartbeat', worker: 'a', leaseId: L, version: 1, inv: 100, ret: 700, out: lease('a', 1, 2, 600, 1600) }),
      op({ kind: 'acquire', worker: 'b', inv: 200, ret: 300, status: 409, out: { code: 'LeaseConflict', details: null } }),
      op({ kind: 'claim', worker: 'b', inv: 1700, ret: 1710, out: lease('b', 4, 4, 1705, 2705, 'a') }),
    ];
    expect(checkLinearizable(ops).ok).toBe(true);
  });

  it('rejects a takeover while the first holder was still valid', () => {
    const ops = [
      op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 201, out: lease('a', 1, 1, 5, 1005) }),
      op({ kind: 'heartbeat', worker: 'a', leaseId: L, version: 1, inv: 400, ret: 410, out: lease('a', 1, 2, 405, 1405) }),
      op({ kind: 'claim', worker: 'b', inv: 1100, ret: 1110, out: lease('b', 3, 3, 1105, 2105, 'a') }),
    ];
    const r = checkLinearizable(ops);
    expect(r.ok).toBe(false);
    expect(r.stuck?.some((s) => /still held a valid lease/.test(s.why))).toBe(true);
  });

  it('rejects a zombie heartbeat accepted after a takeover', () => {
    const ops = [
      op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 201, out: lease('a', 1, 1, 5, 1005) }),
      op({ kind: 'claim', worker: 'b', inv: 1100, ret: 1110, out: lease('b', 3, 3, 1105, 2105, 'a') }),
      op({ kind: 'heartbeat', worker: 'a', leaseId: L, version: 1, inv: 1200, ret: 1210, out: lease('a', 1, 4, 1205, 2205) }),
    ];
    expect(checkLinearizable(ops).ok).toBe(false);
  });

  it('accepts an acquire refused after expiry but inside the grace period', () => {
    const grace = { code: 'LeaseConflict', details: { reason: 'grace_period' } };
    const ops = [
      op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 201, out: lease('a', 1, 1, 5, 1005) }),
      op({ kind: 'acquire', worker: 'b', inv: 1500, ret: 1510, status: 409, out: grace }),
    ];
    expect(checkLinearizable(ops, { graceMs: 8000 }).ok).toBe(true);
    // Without a grace period the same refusal is unjustified.
    expect(checkLinearizable(ops).ok).toBe(false);
    // And after the grace period ends it is unjustified too.
    const late = [ops[0], op({ kind: 'acquire', worker: 'b', inv: 9500, ret: 9510, status: 409, out: grace })];
    expect(checkLinearizable(late, { graceMs: 8000 }).ok).toBe(false);
  });

  it('rejects a fresh acquire inside the grace period', () => {
    const ops = [
      op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 201, out: { ...lease('a', 1, 1, 5, 1005), lease_id: 'lse_a' } }),
      op({ kind: 'acquire', worker: 'b', inv: 1500, ret: 1510, status: 201, out: { ...lease('b', 1, 1, 1505, 2505), lease_id: 'lse_b' } }),
    ];
    expect(checkLinearizable(ops, { graceMs: 8000 }).ok).toBe(false);
    expect(checkLinearizable(ops).ok).toBe(true);
  });

  it('rejects a refusal when nothing held the sandbox', () => {
    const ops = [op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 409, out: { code: 'LeaseConflict', details: null } })];
    expect(checkLinearizable(ops).ok).toBe(false);
  });

  it('treats an operation with no definite answer as optional', () => {
    const ops = [
      op({ kind: 'acquire', worker: 'a', inv: 0, ret: 10, status: 201, out: lease('a', 1, 1, 5, 1005) }),
      op({ kind: 'heartbeat', worker: 'a', leaseId: L, version: 1, inv: 900, ret: Infinity, status: null, optional: true }),
      op({ kind: 'claim', worker: 'b', inv: 1100, ret: 1110, out: lease('b', 3, 3, 1105, 2105, 'a') }),
    ];
    expect(checkLinearizable(ops).ok).toBe(true);
  });
});

describe('trial invariants', () => {
  const fwd = (o: Partial<ForwardRecord>): ForwardRecord => ({ op: 'x', n: 1, method: 'POST', path: '/v1/journal', body: null, fence: null, inv: 0, ret: 1, status: 201, out: {}, hidden: false, ...o });
  const base = (): TrialData => ({
    sandboxId: 'sbx',
    runId: 'run',
    forwards: [fwd({ path: '/v1/leases', body: { worker_id: 'a' }, inv: 0, ret: 10, out: lease('a', 1, 1, 5, 1005) })],
    leaseHistory: [{ lease_id: L, event: 'acquired', version: 1, worker_id: 'a', state: 'active', osv: 1, expires_at: 1005, at: 5 }],
    journal: [{ entry_id: 'j1', name: 'charge-1', state: 'confirmed', idempotency_key: 'run:charge:1', resolved_by: null, attempts: 1 }],
    runStatus: 'completed',
    charges: [{ id: 'ch_1', ref: 'run:charge:1', key: 'run:charge:1', amount: 100, worker: 'a', fence: 1, at: 20 }],
    toServer: (t) => t,
  });

  it('a clean trial has no violations', () => {
    expect(checkTrial(base()).violations).toEqual([]);
  });

  it('invariant 5: a duplicate charge', () => {
    const d = base();
    d.charges.push({ ...d.charges[0], id: 'ch_2', worker: 'b' });
    expect(checkTrial(d).violations.map((v) => v.invariant)).toContain(5);
  });

  it('invariant 4: a pending entry after completion, and a failed entry the terminal charged', () => {
    const d = base();
    d.journal.push({ entry_id: 'j2', name: 'write x', state: 'pending', idempotency_key: null, resolved_by: null, attempts: 1 });
    d.journal[0].state = 'failed';
    const inv = checkTrial(d).violations.map((v) => v.invariant);
    expect(inv.filter((i) => i === 4)).toHaveLength(2);
  });

  it('invariant 3: a fenced write accepted after the epoch ended', () => {
    const d = base();
    d.leaseHistory.push({ lease_id: L, event: 'expired', version: 2, worker_id: 'a', state: 'expired', osv: 1, expires_at: 1005, at: 1100 });
    d.leaseHistory.push({ lease_id: L, event: 'claimed', version: 3, worker_id: 'b', state: 'active', osv: 3, expires_at: 2100, at: 1100 });
    d.forwards.push(fwd({ fence: { lease_id: L, worker: 'a', version: 1 }, inv: 1300, ret: 1310 }));
    expect(checkTrial(d).violations.map((v) => v.invariant)).toContain(3);
  });

  it('invariant 1 and 2: two holders at once, and a fence that went backwards', () => {
    const d = base();
    d.leaseHistory.push({ lease_id: L, event: 'claimed', version: 3, worker_id: 'b', state: 'active', osv: 3, expires_at: 2100, at: 500 });
    d.leaseHistory.push({ lease_id: L, event: 'claimed', version: 2, worker_id: 'c', state: 'active', osv: 2, expires_at: 2200, at: 600 });
    const inv = checkTrial(d).violations.map((v) => v.invariant);
    expect(inv).toContain(1);
    expect(inv).toContain(2);
  });

  it('a duplicate from a worker whose lease had ended is the zombie window (a known limit) with a plain API, a violation with a fence-checking one', () => {
    const d = base();
    d.leaseHistory.push({ lease_id: L, event: 'expired', version: 2, worker_id: 'a', state: 'expired', osv: 1, expires_at: 1005, at: 1100 });
    d.leaseHistory.push({ lease_id: L, event: 'claimed', version: 3, worker_id: 'b', state: 'active', osv: 3, expires_at: 2100, at: 1100 });
    d.charges = [
      { id: 'ch_1', ref: 'run:charge:1', key: 'run:charge:1', amount: 100, worker: 'b', fence: 3, at: 1200 },
      { id: 'ch_2', ref: 'run:charge:1', key: 'run:charge:1', amount: 100, worker: 'a', fence: 1, at: 1500 }, // woke up and charged
    ];
    const plain = checkTrial({ ...d, terminalMode: 'non-idempotent' });
    expect(plain.violations.map((v) => v.invariant)).not.toContain(5);
    expect(plain.knownLimits.map((k) => k.kind)).toEqual(['zombie-window']);
    const fenced = checkTrial({ ...d, terminalMode: 'fenced' });
    expect(fenced.violations.map((v) => v.invariant)).toContain(5);
    // Two charges by the current holder are never a known limit.
    d.charges[1] = { ...d.charges[1], worker: 'b', fence: 4 };
    expect(checkTrial({ ...d, terminalMode: 'non-idempotent' }).violations.map((v) => v.invariant)).toContain(5);
  });

  it('a "failed" entry charged later by a worker whose lease had ended: zombie window with a plain API, invariant 4 with a fence-checking one', () => {
    const d = base();
    d.leaseHistory.push({ lease_id: L, event: 'expired', version: 2, worker_id: 'a', state: 'expired', osv: 1, expires_at: 1005, at: 1100 });
    d.leaseHistory.push({ lease_id: L, event: 'claimed', version: 3, worker_id: 'b', state: 'active', osv: 3, expires_at: 2100, at: 1100 });
    d.journal[0].state = 'failed';
    d.runStatus = 'running';
    d.charges = [{ id: 'ch_1', ref: 'run:charge:1', key: 'run:charge:1', amount: 100, worker: 'a', fence: 1, at: 1500 }];
    const plain = checkTrial({ ...d, terminalMode: 'non-idempotent' });
    expect(plain.violations.map((v) => v.invariant)).not.toContain(4);
    expect(plain.knownLimits.map((k) => k.kind)).toEqual(['zombie-window']);
    expect(checkTrial({ ...d, terminalMode: 'fenced' }).violations.map((v) => v.invariant)).toContain(4);
    // A charge from the current holder is never excused.
    d.charges[0] = { ...d.charges[0], worker: 'b', fence: 3 };
    expect(checkTrial({ ...d, terminalMode: 'non-idempotent' }).violations.map((v) => v.invariant)).toContain(4);
  });

  it('invariant 1: the server expired a lease before the expiry it promised', () => {
    const d = base();
    d.forwards.push(fwd({ path: `/v1/leases/${L}/heartbeat`, body: { worker_id: 'a', version: 1 }, inv: 400, ret: 410, out: lease('a', 1, 2, 5, 1405) }));
    d.leaseHistory.push({ lease_id: L, event: 'expired', version: 3, worker_id: 'a', state: 'expired', osv: 1, expires_at: 1005, at: 1100 });
    expect(checkTrial(d).violations.map((v) => v.invariant)).toContain(1);
  });
});
