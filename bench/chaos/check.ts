/**
 * The invariants, checked on one trial's recorded history after the trial ends.
 *
 *   1  at most one valid holder per sandbox at a time (a new ownership epoch starts only after the
 *      previous one ended, and the server never expires a lease before the expiry it promised)
 *   2  fence numbers (ownership epochs) strictly increase per sandbox
 *   3  no fenced operation was accepted from a superseded epoch
 *   4  every journaled intent ends confirmed, failed, compensated or flagged unknown (none left
 *      pending once the run completed), and the journal never contradicts the external system
 *   5  no duplicate charge at the card terminal for any reference
 *   8  lease operations are linearizable (linearize.ts)
 *
 * Invariants 6 (no silently lost write) and 7 (approval policy never bypassed) are checked by the
 * workspace and approval trial families.
 */
import type { ForwardRecord } from '../lib/faultproxy.js';
import type { LeaseSummary } from '../lib/summarize.js';
import type { Charge } from '../lib/terminal.js';
import { checkLinearizable, type LeaseOp, type LinearizeResult } from './linearize.js';

export interface LeaseHistoryRow {
  lease_id: string;
  event: string;
  version: number;
  worker_id: string;
  state: string;
  osv: number;
  expires_at: number;
  at: number;
}

export interface JournalRow {
  entry_id: string;
  name: string;
  state: string;
  idempotency_key: string | null;
  resolved_by: string | null;
  attempts: number;
}

export interface Violation {
  invariant: 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8;
  message: string;
  detail?: unknown;
}

export interface TrialData {
  sandboxId: string;
  runId: string;
  forwards: ForwardRecord[];
  leaseHistory: LeaseHistoryRow[];
  journal: JournalRow[];
  runStatus: string | null;
  charges: Charge[];
  /** Monotonic timestamp -> server clock. */
  toServer: (t: number) => number;
  epsMs?: number;
  /** How the card terminal treats repeats: dedupes by key, checks fences, or charges every time. */
  terminalMode?: 'non-idempotent' | 'idempotent' | 'fenced';
  /** The leases' transfer grace period (acquire is refused until expiry + grace). */
  graceMs?: number;
}

/** Something the guarantees do not cover, measured and reported separately (never as a pass). */
export interface KnownLimit {
  kind: 'zombie-window';
  message: string;
  detail?: unknown;
}

export interface CheckResult {
  violations: Violation[];
  knownLimits: KnownLimit[];
  linearizable: LinearizeResult;
  completed: boolean;
  epochs: number;
  unknownResolved: number;
  flaggedUnknown: number;
}

interface Epoch {
  lease: string;
  leaseOrder: number;
  osv: number;
  worker: string;
  start: number;
  end: number | null;
  endEvent: string | null;
}

const isLease = (o: unknown): o is LeaseSummary => !!o && typeof (o as LeaseSummary).lease_id === 'string' && typeof (o as LeaseSummary).osv === 'number';

export function leaseOpsFrom(forwards: ForwardRecord[]): LeaseOp[] {
  const ops: LeaseOp[] = [];
  for (const f of forwards) {
    if (f.method !== 'POST') continue;
    const m = /^\/v1\/leases(?:\/(claim)|\/([^/]+)\/(heartbeat|release))?$/.exec(f.path);
    if (!m) continue;
    const kind = m[1] === 'claim' ? 'claim' : m[3] === 'heartbeat' ? 'heartbeat' : m[3] === 'release' ? 'release' : m[2] ? null : 'acquire';
    if (!kind) continue;
    const definite = f.status !== null && f.status < 500;
    ops.push({
      id: `${f.op ?? '?'}#${f.n}`,
      kind,
      worker: String(f.body?.worker_id ?? ''),
      leaseId: m[2] ?? null,
      version: typeof f.body?.version === 'number' ? (f.body.version as number) : null,
      inv: f.inv,
      ret: definite && f.ret !== null ? f.ret : Infinity,
      status: f.status,
      out: (f.out as LeaseOp['out']) ?? null,
      optional: !definite,
    });
  }
  return ops;
}

export function checkTrial(d: TrialData): CheckResult {
  const eps = d.epsMs ?? 10;
  const v: Violation[] = [];

  // ------------------------------------------------ epochs from the server's lease history
  const rows = [...d.leaseHistory].sort((a, b) => a.at - b.at || a.version - b.version);
  const leaseOrder = new Map<string, number>();
  const epochs: Epoch[] = [];
  const byToken = new Map<string, Epoch>();
  for (const r of rows) {
    if (!leaseOrder.has(r.lease_id)) leaseOrder.set(r.lease_id, leaseOrder.size);
    const token = `${r.lease_id}:${r.osv}`;
    if (r.state === 'active' && !byToken.has(token)) {
      const e: Epoch = { lease: r.lease_id, leaseOrder: leaseOrder.get(r.lease_id)!, osv: r.osv, worker: r.worker_id, start: r.at, end: null, endEvent: null };
      byToken.set(token, e);
      epochs.push(e);
    } else if (r.state !== 'active') {
      // released / expired / transferring end the epoch that was current for this lease
      const e = [...epochs].reverse().find((x) => x.lease === r.lease_id && x.osv <= r.osv && x.end === null);
      if (e) {
        e.end = r.at;
        e.endEvent = r.event;
      }
    }
  }
  epochs.sort((a, b) => a.start - b.start);

  // invariant 2: strictly increasing fences
  for (let i = 1; i < epochs.length; i++) {
    const a = epochs[i - 1];
    const b = epochs[i];
    if (!(b.leaseOrder > a.leaseOrder || (b.leaseOrder === a.leaseOrder && b.osv > a.osv))) {
      v.push({ invariant: 2, message: `fence did not increase: ${a.lease}#${a.osv} then ${b.lease}#${b.osv}`, detail: { a, b } });
    }
  }

  // promised expiry per epoch, from every lease the server handed out
  const promised = new Map<string, number>();
  for (const f of d.forwards) {
    if (f.status !== null && f.status < 300 && isLease(f.out)) {
      const t = `${f.out.lease_id}:${f.out.osv}`;
      promised.set(t, Math.max(promised.get(t) ?? 0, f.out.expires_at));
    }
  }
  for (const r of rows) {
    const t = `${r.lease_id}:${r.osv}`;
    if (r.state === 'active') promised.set(t, Math.max(promised.get(t) ?? 0, r.expires_at));
  }

  // invariant 1: one holder at a time
  for (let i = 1; i < epochs.length; i++) {
    const prev = epochs[i - 1];
    const cur = epochs[i];
    if (prev.end === null || prev.end > cur.start + eps) {
      v.push({ invariant: 1, message: `${cur.worker} became holder (${cur.lease}#${cur.osv}) while ${prev.worker} (${prev.lease}#${prev.osv}) had not lost the lease`, detail: { prev, cur } });
    }
  }
  for (const e of epochs) {
    if (e.endEvent === 'expired' && e.end !== null) {
      const p = promised.get(`${e.lease}:${e.osv}`) ?? 0;
      if (e.end + eps < p) v.push({ invariant: 1, message: `lease ${e.lease}#${e.osv} expired at ${e.end}, before the expiry the server promised (${p})`, detail: e });
    }
  }

  // invariant 3: no fenced operation accepted from a superseded epoch
  for (const f of d.forwards) {
    if (!f.fence || f.status === null || f.status >= 300 || f.ret === null) continue;
    const cands = epochs.filter((e) => e.lease === f.fence!.lease_id && e.worker === f.fence!.worker && e.osv <= f.fence!.version);
    const e = cands.sort((a, b) => b.osv - a.osv)[0];
    const lo = d.toServer(f.inv) - eps;
    const hi = d.toServer(f.ret) + eps;
    if (!e) {
      v.push({ invariant: 3, message: `${f.method} ${f.path} accepted with a fence that matches no ownership epoch`, detail: f });
      continue;
    }
    const next = epochs.find((x) => x.start > e.start);
    const end = Math.min(e.end ?? Infinity, next?.start ?? Infinity);
    if (hi < e.start || lo > end) v.push({ invariant: 3, message: `${f.method} ${f.path} from ${e.worker} (epoch ${e.osv}) accepted after the epoch ended`, detail: { forward: f, epoch: e, end } });
  }

  // A charge sent by a worker whose epoch had already ended (it froze inside the effect, after its fenced
  // intent, and woke up after a takeover): the zombie window. See invariant 5.
  const knownLimits: KnownLimit[] = [];
  const staleCharge = (c: Charge): boolean => {
    if (c.worker === null || c.fence === null) return false;
    const e = epochs.filter((x) => x.worker === c.worker && x.osv <= c.fence!).sort((a, b) => b.osv - a.osv)[0];
    if (!e) return false;
    const next = epochs.find((x) => x.start > e.start);
    const end = Math.min(e.end ?? Infinity, next?.start ?? Infinity);
    return d.toServer(c.at) > end + eps;
  };

  // invariant 4: journal states, and agreement with the terminal
  const completed = d.runStatus === 'completed';
  const chargesByRef = new Map<string, Charge[]>();
  for (const c of d.charges) chargesByRef.set(c.ref, [...(chargesByRef.get(c.ref) ?? []), c]);
  let flaggedUnknown = 0;
  let unknownResolved = 0;
  for (const j of d.journal) {
    if (j.state === 'unknown') flaggedUnknown++;
    if (j.resolved_by === 'reconciler') unknownResolved++;
    if (completed && j.state === 'pending') v.push({ invariant: 4, message: `journal entry ${j.name} still pending after the run completed`, detail: j });
    if (j.name.startsWith('charge-') && j.idempotency_key) {
      const n = chargesByRef.get(j.idempotency_key)?.length ?? 0;
      if (j.state === 'confirmed' && n === 0) v.push({ invariant: 4, message: `journal says ${j.name} happened but the terminal has no charge`, detail: j });
      if (j.state === 'failed' && n > 0) {
        const list = chargesByRef.get(j.idempotency_key) ?? [];
        // The reconciler said "not happened", then a frozen previous owner's request arrived. Against an API
        // that checks fences this is a violation (the fenced lookup must make the API refuse it); against
        // one that does not, nothing on our side can stop a request already sent: a known limit.
        if (d.terminalMode !== 'fenced' && list.every(staleCharge)) {
          knownLimits.push({ kind: 'zombie-window', message: `journal says ${j.name} failed, but a worker whose lease had ended charged it later`, detail: { entry: j, charges: list } });
          continue;
        }
        v.push({ invariant: 4, message: `journal says ${j.name} failed but the terminal charged it`, detail: { entry: j, charges: chargesByRef.get(j.idempotency_key) } });
      }
    }
  }

  // invariant 5: no duplicate charge. A duplicate where one charge came from a worker whose epoch had
  // already ended (it froze inside the effect, after its fenced intent, and woke up after a takeover) is
  // the documented zombie window: Hennesey cannot stop a side effect in an API that neither dedupes
  // nor checks fences. It is counted as a known limit, not hidden; with a fence-checking API it would
  // be a violation.
  for (const [ref, list] of chargesByRef) {
    if (list.length <= 1) continue;
    if (d.terminalMode === 'non-idempotent' && list.some(staleCharge)) knownLimits.push({ kind: 'zombie-window', message: `${list.length} charges for ${ref}; one from a worker whose lease had ended`, detail: list });
    else v.push({ invariant: 5, message: `${list.length} charges for ${ref}`, detail: list });
  }

  // invariant 8: linearizable lease operations
  const lin = checkLinearizable(leaseOpsFrom(d.forwards), { toServer: d.toServer, epsMs: eps, graceMs: d.graceMs ?? 0 });
  if (!lin.ok) v.push({ invariant: 8, message: 'lease operations are not linearizable', detail: { stuck: lin.stuck, explained: lin.explained?.length } });

  return { violations: v, knownLimits, linearizable: lin, completed, epochs: epochs.length, unknownResolved, flaggedUnknown };
}
