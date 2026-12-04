// Temporal workflow for the Hennesey integration test. Pure Temporal: nothing Hennesey-specific here.
import { proxyActivities } from '@temporalio/workflow';
import type * as activities from './activities.js';

const { chargeCard } = proxyActivities<typeof activities>({
  startToCloseTimeout: '60s',
  // A crashed worker stops heartbeating; Temporal notices within 3s and retries the Activity elsewhere.
  heartbeatTimeout: '3s',
  retry: { initialInterval: '200ms', backoffCoefficient: 1, maximumAttempts: 5 },
});

export async function checkout(orderId: string, amount: number): Promise<{ chargeId: string; attempt: number }> {
  return chargeCard(orderId, amount);
}
