// The job as a Temporal workflow: durable progress, activity retries, heartbeat timeouts.
import { proxyActivities, sleep } from '@temporalio/workflow';
import type * as activities from './activities.js';

export interface JobArgs {
  steps: number;
  stepMs: number;
  ttlMs: number;
}

export async function job(a: JobArgs): Promise<string> {
  // Best practice for side-effecting activities: heartbeat, a heartbeat timeout equal to the lease TTL
  // used by the other implementations, and retries that never give up.
  const acts = proxyActivities<typeof activities>({
    startToCloseTimeout: '10 minutes',
    heartbeatTimeout: a.ttlMs,
    retry: { initialInterval: 100, backoffCoefficient: 1.5, maximumInterval: 1000 },
  });
  for (let i = 1; i <= a.steps; i++) {
    await acts.chargeStep(i);
    await sleep(a.stepMs);
    await acts.writeStep(i);
  }
  return 'done';
}
