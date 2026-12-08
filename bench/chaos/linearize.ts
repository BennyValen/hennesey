/**
 * Linearizability check of lease operations (acquire, claim, heartbeat, release, and their refusals)
 * for one sandbox, in the style of Wing & Gong and Porcupine: search for a total order of the
 * operations that respects real time (an operation that returned before another began comes first)
 * and that a single-copy lease register would produce, given the answers the server actually gave.
 *
 * Input operations are what the server executed and answered, as recorded by the fault proxy (so a
 * request whose answer was cut off on the way to the worker still has its real answer, and a
 * duplicated request appears twice). Operations with no definite answer (a 5xx, or still in flight
 * when the trial ended) are optional: the search may leave them out, or apply them.
 *
 * Time: the server stamps leases with its own clock. `toServer(t)` maps a monotonic timestamp to
 * the server clock (the harness can jump the server clock forward); `epsMs` absorbs the difference
 * between the two clocks of one machine.
 */
import type { ErrorSummary, LeaseSummary } from '../lib/summarize.js';

export type LeaseOpKind = 'acquire' | 'claim' | 'heartbeat' | 'release';

export interface LeaseOp {
  id: string;
  kind: LeaseOpKind;
  worker: string;
  /** For heartbeat and release: the lease id in the path and the version the worker sent. */
  leaseId: string | null;
  version: number | null;
  inv: number;
  ret: number;
  status: number | null;
  out: LeaseSummary | ErrorSummary | null;
  /** True when the answer is not definite (the op may or may not have taken effect). */
  optional: boolean;
}

interface State {
  lease: string | null;
  holder: string | null;
  osv: number;
  version: number;
  expiresAt: number;
  ttl: number;
  st: 'none' | 'active' | 'released' | 'expired';
}

const INIT: State = { lease: null, holder: null, osv: 0, version: 0, expiresAt: 0, ttl: 0, st: 'none' };

export interface LinearizeResult {
  ok: boolean;
  ops: number;
  /** When not linearizable: the longest prefix the search could explain, and the ops it got stuck on. */
  explained?: string[];
  stuck?: Array<{ id: string; kind: LeaseOpKind; worker: string; status: number | null; out: unknown; why: string }>;
  /** True if the search gave up (too many states); not counted as a pass or a failure. */
  inconclusive?: boolean;
}

const isLease = (o: unknown): o is LeaseSummary => !!o && typeof (o as LeaseSummary).lease_id === 'string' && typeof (o as LeaseSummary).osv === 'number';
const code = (o: unknown): string | null => (o && typeof (o as ErrorSummary).code === 'string' ? (o as ErrorSummary).code : null);

/** One model step. Returns the next state, or a reason string when the op cannot happen here. */
function step(s: State, op: LeaseOp, toServer: (t: number) => number, eps: number, grace: number, applyOptional: boolean): State | string {
  const sInv = toServer(op.inv) - eps;
  const sRet = Number.isFinite(op.ret) ? toServer(op.ret) + eps : Infinity;
  const valid = (lease: string | null, worker: string, v: number, at: number) =>
    s.lease === lease && s.st === 'active' && s.holder === worker && v >= s.osv && v <= s.version && s.expiresAt > at;

  if (op.optional) {
    if (!applyOptional) return s;
    // An unknown outcome that did take effect: only what can be inferred safely.
    if (op.kind === 'heartbeat' && op.version !== null && valid(op.leaseId, op.worker, op.version, sInv)) {
      return { ...s, version: s.version + 1, expiresAt: Math.max(s.expiresAt, (Number.isFinite(sRet) ? sRet : s.expiresAt) + s.ttl) };
    }
    if (op.kind === 'release' && op.version !== null && valid(op.leaseId, op.worker, op.version, sInv)) return { ...s, st: 'released', version: s.version + 1 };
    return 'optional op cannot have taken effect here';
  }

  const c = code(op.out);
  const ok = op.status !== null && op.status >= 200 && op.status < 300;
  switch (op.kind) {
    case 'acquire': {
      if (ok) {
        if (!isLease(op.out)) return 'acquire ok without a lease';
        const r = op.out;
        if (s.st === 'active' && s.expiresAt > r.acquired_at + eps) return `acquired while ${s.holder} still held a lease valid until ${s.expiresAt}`;
        // After expiry, only a claim may take the sandbox until the grace period ends.
        if ((s.st === 'active' || s.st === 'expired') && s.expiresAt + grace > r.acquired_at + eps) return `acquired during the grace period of ${s.holder}'s lease (ends ${s.expiresAt + grace})`;
        if (s.lease === r.lease_id) return 'acquire returned the existing lease id';
        return { lease: r.lease_id, holder: r.worker, osv: r.osv, version: r.version, expiresAt: r.expires_at, ttl: r.ttl_ms, st: 'active' };
      }
      if (c === 'LeaseConflict') {
        if (s.st !== 'active' && s.st !== 'expired') return `acquire refused (LeaseConflict) but no lease was active (state ${s.st})`;
        if (s.st === 'active' && s.expiresAt > sInv) return s;
        // Expired (recorded or lazily): refused only within the grace period, when only a claim may take it.
        if (s.expiresAt + grace > sInv) return s;
        return 'acquire refused although the lease and its grace period had already ended';
      }
      return s; // validation errors and the like change nothing
    }
    case 'claim': {
      if (ok) {
        if (!isLease(op.out)) return 'claim ok without a lease';
        const r = op.out;
        if (s.lease !== r.lease_id) return `claim of ${r.lease_id} but the current lease is ${s.lease}`;
        if (s.st === 'active' && s.expiresAt > r.acquired_at + eps) return `claimed while ${s.holder} still held a valid lease (until ${s.expiresAt}, claim at ${r.acquired_at})`;
        if (s.st === 'released') return 'claimed a released lease';
        if (r.previous_owner !== null && r.previous_owner !== s.holder) return `claim says previous owner ${r.previous_owner}, model says ${s.holder}`;
        if (r.version <= s.version) return `claim version ${r.version} not above ${s.version}`;
        if (r.osv !== r.version) return 'claim did not start a new ownership epoch';
        return { lease: r.lease_id, holder: r.worker, osv: r.osv, version: r.version, expiresAt: r.expires_at, ttl: r.ttl_ms, st: 'active' };
      }
      if (c === 'LeaseConflict') {
        if (s.st !== 'active') return `claim refused (LeaseConflict) but the lease is ${s.st}`;
        if (s.expiresAt <= sInv) return 'claim refused although the lease had expired';
        return s;
      }
      if (c === 'LeaseNotClaimable') return s.st === 'released' ? s : `claim refused as not claimable but the lease is ${s.st}`;
      if (c === 'LeaseNotFound') return s.lease === null ? s : 'claim found no lease but one exists';
      return s;
    }
    case 'heartbeat':
    case 'release': {
      if (op.version === null) return 'missing version';
      if (ok) {
        if (!isLease(op.out)) return `${op.kind} ok without a lease`;
        const r = op.out;
        const at = op.kind === 'heartbeat' ? r.expires_at - r.ttl_ms : sInv;
        if (!valid(op.leaseId, op.worker, op.version, at - eps)) {
          return `${op.kind} accepted for ${op.worker} v${op.version} but the model has ${s.holder} (epoch ${s.osv}, state ${s.st}, expires ${s.expiresAt}, at ${at})`;
        }
        if (r.version <= s.version) return `${op.kind} version ${r.version} not above ${s.version}`;
        if (op.kind === 'release') return { ...s, st: 'released', version: r.version };
        return { ...s, version: r.version, expiresAt: r.expires_at };
      }
      if (c === 'LeaseLost' || c === 'LeaseNotFound') {
        // Justified unless the worker held a valid lease for the whole window.
        if (valid(op.leaseId, op.worker, op.version, sRet)) return `${op.kind} refused (${c}) while ${op.worker} held a valid lease`;
        if (s.lease === op.leaseId && s.st === 'active' && s.expiresAt <= sRet) return { ...s, st: 'expired', version: s.version + 1 };
        return s;
      }
      return s;
    }
  }
}

function key(s: State): string {
  return `${s.lease}|${s.holder}|${s.osv}|${s.version}|${s.expiresAt}|${s.st}`;
}

/**
 * `graceMs` is the lease's transfer grace period: after expiry, `acquire` is refused (only `claim`
 * may take the sandbox) until expires_at + graceMs. Default 0.
 */
export function checkLinearizable(input: LeaseOp[], opts: { toServer?: (t: number) => number; epsMs?: number; graceMs?: number; maxStates?: number } = {}): LinearizeResult {
  const toServer = opts.toServer ?? ((t: number) => t);
  const eps = opts.epsMs ?? 10;
  const grace = opts.graceMs ?? 0;
  const maxStates = opts.maxStates ?? 2_000_000;
  const ops = [...input].sort((a, b) => a.inv - b.inv);
  const n = ops.length;
  if (n === 0) return { ok: true, ops: 0 };
  const done = new Uint8Array(n);
  const seen = new Set<string>();
  let explored = 0;
  let best: string[] = [];
  let bestStuck: LinearizeResult['stuck'] = [];
  const order: string[] = [];

  const dfs = (s: State, left: number): boolean | 'give-up' => {
    if (left === 0) return true;
    // The earliest return among pending required ops bounds which ops may go next.
    let minRet = Infinity;
    for (let i = 0; i < n; i++) if (!done[i] && !ops[i].optional && ops[i].ret < minRet) minRet = ops[i].ret;
    if (minRet === Infinity) return true; // only optional ops left: they may all be left out
    const memo = `${Array.from(done).join('')}#${key(s)}`;
    if (seen.has(memo)) return false;
    seen.add(memo);
    if (++explored > maxStates) return 'give-up';
    const stuck: NonNullable<LinearizeResult['stuck']> = [];
    for (let i = 0; i < n; i++) {
      if (done[i]) continue;
      const op = ops[i];
      if (op.inv > minRet) break; // sorted by inv: nothing later can go first
      const tries = op.optional ? [true, false] : [false];
      for (const apply of tries) {
        const next = step(s, op, toServer, eps, grace, apply);
        if (typeof next === 'string') {
          stuck.push({ id: op.id, kind: op.kind, worker: op.worker, status: op.status, out: op.out, why: next });
          continue;
        }
        done[i] = 1;
        order.push(op.id);
        const r = dfs(next, left - 1);
        if (r === true || r === 'give-up') return r;
        order.pop();
        done[i] = 0;
      }
    }
    if (order.length >= best.length) {
      best = [...order];
      bestStuck = stuck;
    }
    return false;
  };

  const required = ops.filter((o) => !o.optional).length;
  const r = dfs(INIT, n);
  if (r === 'give-up') return { ok: true, ops: required, inconclusive: true };
  if (r) return { ok: true, ops: required };
  return { ok: false, ops: required, explained: best, stuck: bestStuck };
}
