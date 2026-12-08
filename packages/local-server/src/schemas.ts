/**
 * Input validation for every API route (zod). Unknown fields are stripped; optional fields
 * accept null because the SDKs send explicit nulls.
 */
import { z } from 'zod';

const id = z.string().min(1).max(200);
const name = z.string().min(1).max(500);
const opt = <T extends z.ZodType>(t: T) => t.nullish();
const int = z.number().int();
const anyJson = z.unknown().optional();
const provider = z.enum(['e2b', 'fly', 'daytona', 'local', 'docker', 'mock']);
const obj = z.record(z.string(), z.unknown());

const fence = { worker_id: id, version: int.min(0) };

export const bodies = {
  acquire: z.object({
    sandbox_id: id,
    provider: opt(provider),
    worker_id: id,
    agent_run_id: id,
    ttl_ms: opt(int.min(100).max(86_400_000)),
    heartbeat_interval_ms: opt(int.min(50).max(86_400_000)),
    transfer_grace_period_ms: opt(int.min(0).max(86_400_000)),
    snapshot_ref: opt(obj),
    process_manifest: opt(obj),
  }),
  heartbeat: z.object({ ...fence, process_manifest: opt(obj), snapshot_ref: opt(obj) }),
  transfer: z.object({ ...fence, target_worker_id: id }),
  claim: z.object({ worker_id: id, lease_id: opt(id), sandbox_id: opt(id), agent_run_id: opt(id) }),
  release: z.object({ ...fence, reason: opt(z.string().max(1000)) }),
  failover: z.object({ ...fence, sandbox_id: id, provider: opt(provider), reason: opt(z.string().max(1000)) }),
  runComplete: z.object({ status: opt(z.enum(['completed', 'failed'])) }),
  compensation: z.object({ scope: opt(z.object({ since_checkpoint: opt(name), all: opt(z.boolean()), entry_ids: opt(z.array(id).max(1000)) })) }),
  compensationDone: z.looseObject({}),
  intent: z.object({
    run_id: id,
    name,
    effect_type: opt(z.string().min(1).max(100)),
    params: anyJson,
    idempotency_key: opt(z.string().min(1).max(500)),
    compensable: opt(z.boolean()),
    irreversible: opt(z.boolean()),
    approval_id: opt(id),
  }),
  outcome: z.object({ state: z.enum(['confirmed', 'failed', 'unknown']), outcome: anyJson, error: opt(z.string().max(10_000)) }),
  reconcile: z.object({ result: z.enum(['happened', 'not_happened', 'cannot_tell']), outcome: anyJson, note: opt(z.string().max(2000)), by: opt(z.enum(['reconciler', 'human'])) }),
  compensated: z.object({ result: anyJson }),
  compensationFailed: z.object({ error: opt(z.string().max(10_000)) }),
  checkpoint: z.object({ run_id: id, label: name, snapshot_ref: opt(obj), portable_snapshot_id: opt(id) }),
  snapshot: z.object({
    run_id: opt(id),
    sandbox_id: id,
    provider,
    manifest: z.object({ format: z.literal('hennesey-portable-v1'), root: z.string().max(1000), files: z.array(z.unknown()).max(200_000), created_at: z.string(), source: obj }).loose(),
    size_bytes: opt(int.min(0)),
  }),
  snapshotComplete: z.object({ size_bytes: opt(int.min(0)) }),
  workspace: z.object({ merge_policy: opt(z.enum(['last-write-wins', 'block-and-notify', 'three-way-text-merge', 'custom'])), sandbox_id: opt(id), root: opt(z.string().max(1000)) }),
  lock: z.object({ agent_id: id, pattern: z.string().min(1).max(1000), mode: z.enum(['read', 'write']) }),
  lockRelease: z.object({ agent_id: opt(id) }),
  commit: z.object({
    path: z.string().min(1).max(4096),
    base_version: opt(int.min(0)),
    content_hash: z.string().min(1).max(128),
    content: opt(z.string()),
    agent_id: id,
    force: opt(z.boolean()),
  }),
  enqueue: z.object({
    tasks: z
      .array(
        z.object({
          payload: anyJson,
          resources: opt(z.array(z.object({ pattern: z.string().min(1).max(1000), mode: z.enum(['read', 'write']) })).max(100)),
          depends_on: opt(z.array(id).max(500)),
          max_attempts: opt(int.min(1).max(100)),
          task_id: opt(id),
        }),
      )
      .min(1)
      .max(500),
    group_id: opt(id),
    conflict_mode: opt(z.enum(['serialize', 'reject'])),
  }),
  claimTask: z.object({ agent_id: id, visibility_timeout_ms: opt(int.min(100).max(86_400_000)) }),
  completeTask: z.object({ agent_id: id, claim_token: int, result: anyJson }),
  failTask: z.object({ agent_id: id, claim_token: int, error: opt(z.string().max(10_000)), retry: opt(z.boolean()) }),
  extendTask: z.object({ agent_id: id, claim_token: int, visibility_timeout_ms: opt(int.min(100).max(86_400_000)) }),
  message: z.object({ to: id, from: id, body: anyJson, run_id: opt(id) }),
  receive: z.object({ max: opt(int.min(1).max(100)), visibility_timeout_ms: opt(int.min(100).max(86_400_000)) }),
  ack: z.object({ agent_id: opt(id) }),
  policies: z.object({
    policies: z.array(z.looseObject({ action: z.string().min(1).max(200), approvers: z.array(z.string().min(1).max(200)).min(1).max(100) })).max(500),
    users: opt(z.record(z.string().max(128), z.object({ roles: opt(z.array(z.string().max(64)).max(50)) }).loose())),
    webhook_url: opt(z.string().url().max(2000)),
    actor: opt(z.string().max(200)),
  }),
  approvalRequest: z.object({ run_id: id, action: z.string().min(1).max(300), context: anyJson, request_key: opt(z.string().min(1).max(500)) }),
  vote: z.object({ reason: opt(z.string().max(2000)), comment: opt(z.string().max(2000)), user_id: opt(z.string().max(200)) }),
  approverCreate: z.object({ user_id: z.string().min(1).max(128), roles: opt(z.array(z.string().min(1).max(64)).max(50)), label: opt(z.string().max(200)), webhook_url: opt(z.string().url().max(2000)) }),
  linkCreate: z.object({ approver_id: id, decision: z.enum(['approve', 'deny']) }),
  keyCreate: z.object({ label: opt(z.string().max(200)) }),
  empty: z.looseObject({}),
};

const limit = z.coerce.number().int().min(1).max(5000).optional();
const optStr = z.string().max(500).optional();

export const queries = {
  leases: z.object({ agent_run_id: optStr, sandbox_id: optStr, state: z.enum(['active', 'transferring', 'expired', 'released']).optional(), limit }),
  runs: z.object({ status: optStr, limit }),
  journal: z.object({ run_id: optStr, state: z.enum(['pending', 'confirmed', 'failed', 'unknown', 'compensated']).optional(), since_seq: z.coerce.number().int().min(0).optional(), limit }),
  checkpoints: z.object({ run_id: z.string().min(1).max(200), label: optStr }),
  snapshots: z.object({ run_id: optStr }),
  files: z.object({ path: z.string().max(4096).optional() }),
  fileContent: z.object({ path: z.string().min(1).max(4096), version: z.coerce.number().int().min(1).optional() }),
  tasks: z.object({ queue: optStr, group_id: optStr, state: z.enum(['queued', 'claimed', 'completed', 'failed', 'dead']).optional() }),
  approvals: z.object({ state: z.enum(['pending', 'approved', 'denied', 'expired', 'revoked']).optional(), run_id: optStr }),
  audit: z.object({ run_id: optStr, type: optStr, limit }),
  none: z.object({}),
};

export type Schema = z.ZodType<Record<string, unknown>>;
export { z };
