/**
 * The local server keeps no audit log (an audit trail with export is part of the hosted service).
 * The protocol services call this hook; locally it records nothing. Lease history, which is part of
 * the protocol, is kept separately by the lease service.
 */
import type { Ctx, Q } from '../context.js';

export async function audit(_ctx: Ctx, _q: Q, _runId: string | null, _type: string, _actor: string | null, _data: object = {}): Promise<void> {}
