// Verification workflow. Pure Temporal: nothing Hennesey-specific here.
import { proxyActivities } from '@temporalio/workflow';
import type * as activities from './activities.js';

const { checkout } = proxyActivities<typeof activities>({
  startToCloseTimeout: '5m',
  // A killed worker stops heartbeating; Temporal notices within 5 s and retries the Activity elsewhere.
  heartbeatTimeout: '5s',
  retry: { initialInterval: '500ms', backoffCoefficient: 1, maximumAttempts: 5 },
});

export async function verifyCheckout(orderId: string, amount: number): Promise<{ chargeId: string; attempt: number; sandboxId: string; receipt: string | null }> {
  return checkout(orderId, amount);
}
