/**
 * The local server has no plans and no metering: these are the protocol services' hooks, and they do
 * nothing here. (The hosted service meters lease time, effects, approvals and snapshot storage.)
 */
import type { Ctx, Q } from '../context.js';

export async function enforceNewWork(_ctx: Ctx, _q: Q, _metrics: string[], _message: string): Promise<void> {}
export async function meter(_ctx: Ctx, _q: Q, _metric: string, _amount: number): Promise<void> {}
export async function meterLeaseTime(_ctx: Ctx, _q: Q, _leaseId: string, _until: string): Promise<void> {}
export async function enforceSnapshotStorage(_ctx: Ctx, _bytes: number): Promise<void> {}
