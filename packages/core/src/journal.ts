/**
 * Intent Journal rules. An intent is written BEFORE an external effect runs and
 * its outcome is recorded afterwards. If the worker dies in between, the entry
 * is left `pending`; recovery turns it into `unknown` and a reconciler decides.
 *
 * Hennesey does NOT promise exactly-once execution of arbitrary external
 * actions. It gives a tracked unknown-outcome window, idempotency-key
 * enforcement, reconciliation, and compensation.
 */

import { canonicalJSON, sha256Hex } from './crypto.js';
import { InvalidTransition } from './errors.js';
import type { JournalEntry, JournalState, ReconcileResult } from './types.js';

export const JOURNAL_TRANSITIONS: Record<JournalState, readonly JournalState[]> = {
  pending: ['confirmed', 'failed', 'unknown'],
  // unknown -> unknown happens when a reconciler answers "cannot_tell".
  unknown: ['confirmed', 'failed', 'unknown'],
  confirmed: ['compensated'],
  // failed -> pending: a retry reusing the same idempotency key.
  failed: ['pending'],
  // compensated -> pending: the effect was undone (by an inverse, or by restoring a
  // checkpoint), so doing it again under the same idempotency key is legitimate.
  compensated: ['pending'],
};

export function canTransition(from: JournalState, to: JournalState): boolean {
  return JOURNAL_TRANSITIONS[from].includes(to);
}

export function assertJournalTransition(from: JournalState, to: JournalState): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransition(`Journal entry cannot go from ${from} to ${to}`, { from, to });
  }
}

export function stateForReconcileResult(result: ReconcileResult): JournalState {
  switch (result) {
    case 'happened':
      return 'confirmed';
    case 'not_happened':
      return 'failed';
    case 'cannot_tell':
      return 'unknown';
  }
}

/**
 * Which pending entries belong to a dead (or superseded) owner?
 * An entry written under an older ownership epoch than the current one is orphaned.
 */
export function isOrphaned(entry: Pick<JournalEntry, 'state' | 'lease_id' | 'lease_version' | 'worker_id'>, current: {
  lease_id: string;
  worker_id: string;
  owner_since_version: number;
}): boolean {
  if (entry.state !== 'pending') return false;
  if (entry.lease_id !== current.lease_id) return true;
  if (entry.worker_id !== current.worker_id) return true;
  return (entry.lease_version ?? 0) < current.owner_since_version;
}

export interface CompensationPlan {
  /** Entries to compensate, in the order to run them (newest first). */
  toCompensate: JournalEntry[];
  /** Confirmed entries that cannot be undone (email sent, payment made). */
  irreversible: JournalEntry[];
  /** Confirmed entries with no declared inverse that are not flagged irreversible. */
  noCompensator: JournalEntry[];
  /** Entries whose outcome is still unknown: they cannot be safely compensated. */
  unknown: JournalEntry[];
}

/** Build a reverse-order compensation plan for the entries with seq > sinceSeq. */
export function planCompensation(entries: JournalEntry[], sinceSeq = 0): CompensationPlan {
  const inScope = entries.filter((e) => e.seq > sinceSeq).sort((a, b) => b.seq - a.seq);
  const plan: CompensationPlan = { toCompensate: [], irreversible: [], noCompensator: [], unknown: [] };
  for (const e of inScope) {
    if (e.state === 'unknown' || e.state === 'pending') plan.unknown.push(e);
    if (e.state !== 'confirmed') continue;
    if (e.irreversible) plan.irreversible.push(e);
    else if (e.compensable) plan.toCompensate.push(e);
    else plan.noCompensator.push(e);
  }
  return plan;
}

/**
 * Hash used to detect an idempotency key reused with different parameters.
 * The reserved top-level key `$observed` (state observed just before the effect,
 * e.g. a file's previous hash, used by reconcilers) is excluded: it legitimately
 * differs between the original attempt and a retry.
 */
export function paramsHash(params: unknown): string {
  let p = params ?? null;
  if (p && typeof p === 'object' && !Array.isArray(p) && '$observed' in (p as Record<string, unknown>)) {
    const { $observed: _o, ...rest } = p as Record<string, unknown>;
    p = rest;
  }
  return sha256Hex(canonicalJSON(p));
}
