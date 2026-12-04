/**
 * One run's timeline on the local server: the run, its journal, its checkpoints, its approvals, and
 * its lease history as events. Same response shape as the hosted route; the hosted service adds the
 * audit log to `events`, the local server derives them from `lease_history` (append-only).
 */
import { NotFound } from '@hennesey/core';
import type { Ctx } from '../context.js';
import { fromJson, toIso, toIsoOrNull } from '../db.js';
import { rowToEntry } from './journal.js';

const EVENT: Record<string, string> = {
  acquired: 'lease_acquired',
  failover_acquired: 'lease_claimed',
  transfer_started: 'lease_transfer_started',
  released: 'lease_released',
  failover_released: 'lease_released',
  expired: 'lease_expired',
};

export async function runTimeline(ctx: Ctx, runId: string) {
  const p = [ctx.projectId, runId];
  const [run, entries, history, checkpoints, approvals] = await Promise.all([
    ctx.db.query(`select * from hennesey.runs where project_id = $1 and run_id = $2`, p),
    ctx.db.query(`select * from hennesey.journal_entries where project_id = $1 and run_id = $2 order by seq`, p),
    ctx.db.query(
      `select history_id, event, worker_id, lease_id, version, lease, at from hennesey.lease_history
        where project_id = $1 and lease->'owner'->>'agent_run_id' = $2 and event <> 'heartbeat' order by at, version`,
      p,
    ),
    ctx.db.query(`select label, journal_seq, created_at from hennesey.checkpoints where project_id = $1 and run_id = $2 order by created_at`, p),
    ctx.db.query(`select approval_id, action, state, quorum, created_at, resolved_at from hennesey.approvals where project_id = $1 and run_id = $2 order by created_at`, p),
  ]);
  if (!run[0]) throw new NotFound(`Run ${runId} not found`);
  const r = run[0];
  const events: Array<{ event_id: string; run_id: string; type: string; actor: string | null; data: Record<string, unknown>; created_at: string }> = history.map((h) => {
    const lease = fromJson<{ sandbox_id?: string }>(h.lease);
    return {
      event_id: h.history_id as string,
      run_id: runId,
      type: EVENT[h.event as string] ?? `lease_${h.event as string}`,
      actor: h.worker_id as string,
      data: { lease_id: h.lease_id as string, worker_id: h.worker_id as string, version: Number(h.version), sandbox_id: lease.sandbox_id ?? null, ...(String(h.event).startsWith('failover') ? { failover: true } : {}) },
      created_at: toIso(h.at),
    };
  });
  if (history.some((h) => h.event === 'failover_acquired')) events.push({ event_id: 'failover', run_id: runId, type: 'failover', actor: null, data: {}, created_at: events.at(-1)!.created_at });
  return {
    run: {
      run_id: r.run_id as string,
      status: r.status as string,
      current_lease_id: (r.current_lease_id as string) ?? null,
      halted_reason: (r.halted_reason as string) ?? null,
      compensation_status: r.compensation_status as string,
      created_at: toIso(r.created_at),
      updated_at: toIso(r.updated_at),
    },
    entries: entries.map(rowToEntry),
    events,
    checkpoints: checkpoints.map((c) => ({ label: c.label as string, journal_seq: Number(c.journal_seq), created_at: toIso(c.created_at) })),
    approvals: approvals.map((a) => ({ approval_id: a.approval_id as string, action: a.action as string, state: a.state as string, quorum: Number(a.quorum), created_at: toIso(a.created_at), resolved_at: toIsoOrNull(a.resolved_at) })),
  };
}
