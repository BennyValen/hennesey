/**
 * Acquire the durable lease for an orchestrator-owned run (a Temporal workflow run, an
 * Inngest function run). Activities/steps of the same run may execute on different
 * workers and may be retried after a crash, so "acquire" means:
 *   - no lease yet for this run          -> start a run (creates a sandbox)
 *   - the run's last lease was released  -> start again on the SAME sandbox
 *   - a lease is active/expired/transferring -> claim it (waits for a dead worker's lease
 *     to expire), mark orphaned effects unknown and reconcile them
 * A run already held by this process is reused.
 */
import type { Hennesey, Run } from 'hennesey';

export interface RunLeaseOptions {
  lease?: { ttlMs?: number; heartbeatIntervalMs?: number; transferGracePeriodMs?: number };
  /** Max time to wait for a dead worker's lease to expire. Default 60s. */
  claimTimeoutMs?: number;
}

const held = new Map<string, Run>();

export async function acquireRunLease(hn: Hennesey, runId: string, o: RunLeaseOptions = {}): Promise<Run> {
  const cached = held.get(runId);
  if (cached && !cached.isLost && !cached.isHalted) return cached;
  held.delete(runId);
  const latest = (await hn.leases({ runId }))[0];
  let run: Run;
  if (!latest) run = await hn.startRun({ runId, lease: o.lease });
  else if (latest.state === 'released') run = await hn.startRun({ runId, lease: o.lease, sandbox: { id: latest.sandbox_id, provider: latest.provider } });
  else run = await hn.resumeRun(runId, { restore: 'none', timeoutMs: o.claimTimeoutMs ?? 60_000 });
  held.set(runId, run);
  return run;
}

/** Release the lease so the next activity/step (possibly on another worker) can take it at once. */
export async function releaseRunLease(runId: string): Promise<void> {
  const run = held.get(runId);
  held.delete(runId);
  if (run && !run.isLost) await run.release('activity finished').catch(() => undefined);
}

export function forgetRunLease(runId: string): void {
  held.get(runId)?.stop();
  held.delete(runId);
}
