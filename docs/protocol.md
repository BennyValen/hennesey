# Hennesey protocol specification

Protocol version `2026-11-01` (returned in the `x-hennesey-protocol` header and by `GET /v1/whoami`).

This document describes the contract between workers (via the SDKs or raw HTTP), the control plane, and sandbox adapters. The reference implementation is `packages/core` (pure state machines) and `packages/local-server` (HTTP + PGlite, the open-source single-project server). The hosted control plane implements the same contract on Postgres, plus the routes marked "Hosted service only" in the OpenAPI document (`packages/protocol/openapi.json`).

## 1. Objects

### 1.1 SandboxLease

```
SandboxLease {
  lease_id, sandbox_id, provider ("e2b"|"fly"|"daytona"|"local"|"docker"|"mock"),
  owner { worker_id, agent_run_id, acquired_at, expires_at },
  state: "active" | "transferring" | "expired" | "released",
  heartbeat_interval_ms (default 10000), ttl_ms (default 20000),
  transfer_grace_period_ms (default 30000),
  snapshot_ref?, process_manifest? { open_files[], running_pids[], browser_sessions[] },
  transfer_target,              // worker a planned transfer is addressed to
  owner_since_version,          // the fencing token (see 2.2)
  version,                      // +1 on every change
  signature                     // HMAC-SHA256 (hex) of the canonical lease body
}
```

`signature` is computed over the canonical JSON of every field except `signature` (object keys sorted, `undefined` dropped) with the server secret `HENNESEY_SIGNING_SECRET`. The server verifies it on every load; a mismatch raises `LeaseTampered`. A comma-separated secret list allows rotation (first signs, all verify).

### 1.2 Run

`{ run_id, status: running | waiting_approval | halted_by_policy | completed | failed, current_lease_id, halted_reason, compensation_status: none | pending | done, compensation_scope, authority_version, journal_seq }`. Created implicitly by the first acquire for an `agent_run_id`.

### 1.3 JournalEntry

`{ entry_id, run_id, seq, name, effect_type, params, params_hash, idempotency_key, state, outcome, error, compensable, irreversible, worker_id, lease_id, lease_version, approval_id, attempts, resolved_by }`.

`params_hash` is SHA-256 of the canonical JSON of `params` **excluding the reserved top-level key `$observed`** (state observed just before the effect, e.g. a file's previous hash; it legitimately differs between an attempt and its retry).

### 1.4 Others

Checkpoint `{ label, journal_seq, snapshot_ref, portable_snapshot_id }`; portable snapshot manifest `{ format: "hennesey-portable-v1", root, files: [{ path, size, sha256 }], source }`; ResourceLock `{ pattern, mode: read|write, agent_id, worker_id, lease_id, state }`; Task; AgentMessage; Approval; AuditEvent. Field lists are in `packages/core/src/types.ts`.

## 2. Leases

### 2.1 State machine

```
            acquire                transfer(target)
   (none) ──────────▶ active ─────────────────────▶ transferring
                       │  ▲  ╲                         │   │
             release   │  │   ╲ ttl passes             │   │ target claims
                       ▼  │    ▼                       │   ▼
                  released │  expired ◀── grace passes ┘  active (new owner)
                           │    │
                           └────┘ claim (any worker; first one wins)
```

| Operation | Allowed from | Effect |
|---|---|---|
| `acquire` | no live lease on the sandbox, and not inside a grace period | new lease, `version = owner_since_version = 1` |
| `heartbeat` | `active`, caller passes the fence | `expires_at = now + ttl`, version+1, may update `process_manifest`/`snapshot_ref` |
| `transfer(target)` | `active`, fence | `transferring`, `transfer_target = target`, `expires_at = now + grace` |
| `claim` | `expired` (any worker) or `transferring` to the caller | new owner, version+1, `owner_since_version = version` |
| `release` | `active`, fence | `released` |
| `failover` | `active`, fence | old lease `released`, new lease on another sandbox for the same run |

**One live lease per sandbox** is enforced by a unique partial index: `UNIQUE (project_id, sandbox_id) WHERE state IN ('active','transferring')`. Two simultaneous acquires: one INSERT wins; the other violates the index and gets `LeaseConflict` with the winner's `expires_at`.

**Grace period.** After a lease expires, for `transfer_grace_period_ms` only a `claim` (continuation of the run) can take the sandbox; a fresh `acquire` gets `LeaseConflict` with `reason: "grace_period"` and `claimable_until`. After the grace period the sandbox is free. A claim remains possible after the grace period as long as no newer lease exists for the sandbox.

**Lazy expiry.** A lease whose `expires_at` has passed is transitioned to `expired` (and appended to `lease_history`) by the next operation that loads it: acquire, claim, heartbeat, any fenced call, or a read (`GET /v1/leases...`). The transition is committed even when the triggering request is then rejected.

**History.** Every transition except heartbeats is appended to `lease_history`, which rejects UPDATE, DELETE and TRUNCATE at the database level.

### 2.2 Fencing rule

Every sandbox-touching call carries a fence: `{ lease_id, worker_id, version }` (HTTP headers `x-hennesey-lease-id`, `x-hennesey-worker-id`, `x-hennesey-lease-version`). The server accepts it only if, after lazy expiry:

1. the lease id matches and the lease is `active`,
2. `owner.worker_id == worker_id`,
3. `owner_since_version <= version <= lease.version`.

Otherwise the call fails with `LeaseLost`. Because a claim sets `owner_since_version` to a version the previous owner never saw, a zombie worker is rejected even if it forges the new owner's worker id. Using `owner_since_version` (rather than requiring the exact latest version) means a worker's concurrent calls are not invalidated by its own heartbeats.

The fence check and the operation run in one transaction with the lease row locked (`SELECT ... FOR UPDATE`), so a claim cannot interleave between check and write.

**Halted runs.** If the run is `halted_by_policy`, fenced calls fail with `AuthorityRevoked`, except those needed to clean up: recording outcomes of effects already in flight, reconciliation, compensation, and release.

**SDK duty.** On `LeaseLost` the SDK stops heartbeats, marks the run lost, emits `leaseLost` (or prints a loud warning to stderr if nobody listens), and every further call throws `LeaseLost` immediately. If it cannot renew before `expires_at` passes on its own clock, it treats the lease as lost (self-fencing).

## 3. Intent journal

```
pending ──▶ confirmed ──▶ compensated ──▶ pending (retry with same key)
   │  ╲
   │   ▶ failed ──▶ pending (retry with same key)
   ▼
unknown ──▶ confirmed | failed | unknown ("cannot tell")
```

1. **Intent** (`POST /v1/journal`, fenced): written before execution, `state = pending`, `seq` = next per-run sequence number. With an `idempotency_key` (unique per project): an existing `confirmed` entry is returned (the SDK returns its `outcome` without executing); `failed`/`compensated` entries are reset to `pending` with `attempts + 1`; the same key with a different `params_hash` is `IdempotencyConflict`. If `approval_id` is given and that approval is not `approved`, the intent is rejected with `AuthorityRevoked`.
2. **Execute** in the worker.
3. **Outcome** (`POST /v1/journal/:id/outcome`, fenced, allowed while halted): `confirmed` with `outcome`, `failed` with `error`, or `unknown` with `error` when the worker sent the action but got no answer (the SDKs' `EffectUncertain`); an `unknown` entry is then decided by a reconciler or a human, as after a crash. Only the worker and ownership epoch that wrote the intent may record its outcome. Repeating the same outcome is a no-op, so a client whose answer was lost can send it again.

**Recovery** (`POST /v1/runs/:id/recover`, by the new owner): every `pending` entry written under a previous ownership (different lease, different worker, or `lease_version < owner_since_version`) becomes `unknown`. Stale resource locks are released and the partial-writes report is returned.

**Reconciliation** (`POST /v1/journal/:id/reconcile`): `happened → confirmed`, `not_happened → failed`, `cannot_tell → unknown`. Built-in reconcilers: `fs.write` / `fs.delete` (hash of the file in the sandbox vs. intended and previous hash), `http` (re-send with the same idempotency key). Otherwise the SDK creates an approval request with action `hennesey.reconcile.<effect name>` (approve = happened, deny = not happened). Reconcile approvals use a default policy (`role:admin`, `role:operator`, quorum 1, 7 days) unless one is configured, and never halt the run.

**Compensation** (`POST /v1/runs/:id/compensation` returns the plan): confirmed entries in scope, newest first. Scope: `{ since_checkpoint: label }` (entries with `seq` greater than that checkpoint's `journal_seq`), `{ all: true }`, or `{ entry_ids }`. Irreversible entries and entries with no inverse are listed separately and audited with a warning. The SDK runs inverses and marks each `compensated`, then `POST .../compensation/done`.

## 4. Workspaces

- **Locks** (`POST /v1/workspaces/:ws/locks`, fenced): `{ agent_id, pattern, mode }`. Write locks conflict with any overlapping lock of another agent; read locks conflict with overlapping write locks. Overlap of two globs is decided by a conservative intersection test (supports `**`, `*`, `?`, `{a,b}`, `[...]`; character classes are treated as "any char", so it may report an overlap that cannot happen but never misses one). Acquisition is serialized per workspace (`SELECT ... FOR UPDATE` on the workspace row).
- **Stale locks**: a lock whose lease is no longer active (expired by time, released, or claimed by another worker) is released by the next lock operation. Unconfirmed `fs.write`/`fs.delete` entries of that owner under the lock's pattern are marked `unknown` and returned as the `partial_writes` report; an audit event `lock_released_stale` is written.
- **Versions** (`POST /v1/workspaces/:ws/files`, fenced): `{ path, base_version, content_hash, content?, agent_id, force? }`. Commits version `current + 1` only if `base_version == current` (or `force`); otherwise `WriteConflict { current_version, current_hash, updated_by }`. A write to a path covered by another agent's write lock is `ResourceLocked`. Text content up to 256 KB is stored per version for merging.
- **Merge policy** per workspace: `block-and-notify` (default: raise `WriteConflict` and send a `write_conflict` message to the other agent's inbox), `last-write-wins` (commit with `force`), `three-way-text-merge` (diff3 against the stored base; clean merges are committed, conflicts raise `WriteConflict` with markers), `custom` (resolver function in the SDK). Merging happens in the SDK; the server only provides compare-and-swap and stored versions.

## 5. Tasks and messages

- **Tasks**: `enqueue` (a batch is a fan-out group; tasks declaring overlapping write resources are serialized with `depends_on`, or rejected with `conflict_mode: reject`), `claim` (oldest ready task whose dependencies completed; `FOR UPDATE SKIP LOCKED`; sets `visible_at = now + visibility_timeout` and increments `claim_token`), `complete` / `fail` / `extend` (require the current `claim_token`, otherwise `TaskLost`). A claimed task whose visibility timeout passes can be claimed again; after `max_attempts` it is `dead`.
- **Messages**: per-agent inbox, at-least-once. `receive` delivers and hides messages for a visibility timeout; unacknowledged messages are redelivered with `delivery_count + 1`.

## 6. Human authority

Policies (`PUT /v1/policies`): `{ action (dot pattern, e.g. payment.*), approvers (user ids or role:<name>), quorum, expires_in, escalate_after, escalate_to, on_deny.compensate, on_expire.compensate }` plus `users: { id: { roles } }` and a webhook URL. The most specific matching pattern wins. A policy whose quorum cannot be reached by the configured users plus the active approvers is accepted with a `warnings` entry (so you can create approvers afterwards); `hennesey doctor` shows these warnings.

**Approver identity.** Votes (approve, deny, revoke) require an **approver token** (`hka_…`), not the project API key. `POST /v1/approvers {user_id, roles?, label?, webhook_url?}` (project key) creates an approver and returns its token once; the server stores only a SHA-256 hash. The token's `user_id` is the voter, and its `roles` are merged with the roles in the policy's `users` map. A project key sent to a vote endpoint gets `Forbidden` (403); an approver token sent to any other project endpoint also gets `Forbidden`. An authenticated approver who is not in the approval's approver list gets `Forbidden`, and the attempt is audited as `approval_vote_rejected`. `POST /v1/approvers/:id/revoke` disables a token immediately.

**One-click links.** `POST /v1/approvals/:id/links {approver_id, decision}` returns a URL `/v1/links/<link_id>.<hmac>`. The HMAC (keyed by the signing secret) covers `link_id | approval_id | approver_id | decision | expires_at`. A link expires at the earlier of the approval's expiry and 24 hours, works once, and stops working if its approver is revoked. `GET` on a link only shows a confirmation page and never changes anything (chat apps prefetch links); `POST` records the vote. When an approval is requested or escalated, approvers with a `webhook_url` receive their personal links automatically. Audit events record `via: token | link` and the `approver_id`.

`POST /v1/approvals` (fenced, idempotent per `(run_id, request_key)`): returns `{ required: false }` if no policy matches, otherwise the approval (new or existing). A worker that resumes a dead worker's run calls it again with the same `request_key` and keeps waiting on the same approval. States: `pending → approved | denied | expired | revoked`. Approve needs `quorum` distinct authorized users; one authorized deny denies. Expiry and escalation are evaluated lazily. Deny, expiry and revoke set the run `halted_by_policy` with the policy's compensation scope (`compensation_status = pending`); the SDK waits for in-flight effects to finish and then runs the compensation. On the hosted service, every request, vote, rejected vote, grant, denial, escalation, expiry and revocation is an `audit_events` row (append-only at the database level), and notifications go to the webhook as Slack-compatible `{ "text": ... }` JSON. The local server has neither (see 7.1).

## 7. HTTP API

All endpoints except health and links are under `/v1`, require `Authorization: Bearer <token>` (project keys `hk_…` or approver tokens `hka_…`, both stored as SHA-256 hashes; on the hosted service also dashboard sessions, see 7.1), take and return JSON, and return errors as `{ "error": { "code", "message", "details" } }`. "F" = requires the fence headers; "H" = hosted service only (see 7.1).

Limits: every request body and query string is validated with a schema (missing, mistyped or oversized fields → `ValidationError` 400 listing the bad paths; unknown fields are dropped). JSON bodies are capped at 1 MiB and raw snapshot uploads at 64 MiB (4 MiB on the Vercel deployment, which itself refuses bodies over ~4.5 MB); larger bodies get 413. On the hosted service each token is rate-limited (token bucket, default 50 requests/second sustained with bursts of 200; `HENNESEY_RATE_LIMIT_RPS` changes it, 0 disables) and link pages are rate-limited per IP address. Over the limit → `RateLimited` 429 with a `retry-after` header; the SDKs wait and retry automatically. The limit is kept in memory per server instance (see limitations). Server logs pass through a redaction filter that removes tokens, keys and database passwords.

| Method & path | F | Purpose |
|---|---|---|
| `GET /v1/health` (no auth) | | health, database, pending migrations |
| `GET /v1/whoami` | | project id, protocol version |
| `POST /v1/leases` | | acquire |
| `GET /v1/leases?agent_run_id&sandbox_id&state` | | list (lazy expiry applied) |
| `GET /v1/leases/:id`, `GET /v1/leases/:id/history` | | read, history |
| `POST /v1/leases/:id/heartbeat` · `/transfer` · `/release` · `/failover` | body | fence in body: `worker_id`, `version` |
| `POST /v1/leases/claim` | | claim by `lease_id`, `sandbox_id` or `agent_run_id` |
| `GET /v1/runs`, `GET /v1/runs/:id` | | runs |
| `POST /v1/runs/:id/recover` · `/complete` · `/compensation` · `/compensation/done` | F | recovery, completion, compensation |
| `POST /v1/journal` | F | intent |
| `GET /v1/journal?run_id&state&since_seq`, `GET /v1/journal/:id` | | read |
| `POST /v1/journal/:id/outcome` · `/reconcile` · `/compensated` · `/compensation-failed` | F | outcomes |
| `POST /v1/checkpoints`, `GET /v1/checkpoints?run_id&label` | F / | checkpoints |
| `POST /v1/snapshots`, `PUT /v1/snapshots/:id/blob`, `POST /v1/snapshots/:id/complete`, `GET /v1/snapshots/:id`, `GET /v1/snapshots/:id/blob` | | portable snapshots |
| `PUT/GET /v1/workspaces/:ws` | | workspace + merge policy |
| `POST /v1/workspaces/:ws/locks`, `GET .../locks`, `POST .../locks/:lock/release`, `POST .../cleanup` | F / | locks |
| `GET /v1/workspaces/:ws/files?path`, `GET .../files/content?path&version`, `POST .../files` | / F | versions |
| `POST /v1/queues/:q/tasks`, `POST /v1/queues/:q/claim`, `GET /v1/tasks`, `POST /v1/tasks/:id/complete|fail|extend` | | tasks |
| `POST /v1/messages`, `POST /v1/agents/:agent/inbox/receive`, `POST /v1/messages/:id/ack` | | messages |
| `PUT/GET /v1/policies` | | policies |
| `POST /v1/approvals` | F | request |
| `GET /v1/approvals`, `GET /v1/approvals/:id` | | approvals (project key or approver token) |
| `POST /v1/approvals/:id/approve|deny|revoke` | | votes: approver token on the hosted service; the project key on the local server |
| `POST /v1/approvals/:id/links` | H | create a signed one-click link for one approver and decision |
| `GET /v1/links/:token` · `POST /v1/links/:token` (no auth header; the link is the credential) | | confirmation page · vote |
| `POST /v1/approvers`, `GET /v1/approvers`, `POST /v1/approvers/:id/revoke` | H | approver tokens |
| `GET /v1/keys`, `POST /v1/keys`, `POST /v1/keys/:id/revoke` | H | project API keys (revoking the last active key is refused) |
| `GET /v1/audit?run_id&type` | H | audit trail |

### 7.1 Hosted service only

Routes marked **H** in the table above, and the dashboard, organization, team and billing routes, exist only on the hosted control plane. The open-source local server answers the marked routes with `HostedOnly` (HTTP 501) and has no dashboard routes. The OpenAPI document (`packages/protocol/openapi.json`) marks every hosted-only route.

**Approvals on the local server:** there is one approver, the project key. A policy with `quorum` above 1 or with escalation is refused with `HostedOnly`; expiry works as described in section 6. Votes are recorded in `approval_votes` with the user id `local`.

## 8. Error codes

| Code | HTTP | Meaning |
|---|---|---|
| `LeaseConflict` | 409 | Another worker holds (or is in the grace period of) the lease. `details.expires_at`. |
| `LeaseLost` | 409 | You do not own this lease any more. Stop acting. |
| `LeaseNotFound` / `LeaseNotClaimable` | 404 / 409 | |
| `LeaseTampered` | 500 | Signature mismatch: the row was modified outside Hennesey. |
| `WriteConflict` | 409 | File changed since your base version. |
| `ResourceLocked` | 409 | Overlapping lock held by another agent. |
| `AuthorityRevoked` | 403 | Run halted by policy, or the approval you act under is no longer `approved`. |
| `ApprovalDenied` / `ApprovalExpired` | 403 | (raised by the SDK while waiting) |
| `TaskLost` | 409 | Task no longer owned by you. |
| `IdempotencyConflict` | 409 | Key reused with different params, or by another run. |
| `OutcomeUnknown` | 409 | (SDK) effect is in flight or unknown and needs reconciliation. |
| `InvalidTransition` | 409 | State machine violation. |
| `ProviderUnavailable` | 503 | Sandbox provider or control plane unreachable. |
| `Forbidden` | 403 | Authenticated, but this token may not do this (project key voting, approver token on a project route, approver not in the approver list, expired/used/revoked link). |
| `PlanLimitExceeded` | 402 | The organization's plan does not allow this new work (limit reached, or a feature not in the plan). `details`: `metric`, `limit`, `used`, `plan`, `upgrade_url`. Running work is not affected. |
| `RateLimited` | 429 | Too many requests for this token or IP. `retry-after` header and `details.retry_after_ms`. |
| `ValidationError` / `Unauthorized` / `NotFound` | 400 / 401 / 404 | A body over the size limit is `ValidationError` with HTTP 413. |

## 9. Adapter interface

```ts
interface SandboxAdapter {
  create(opts): Promise<SandboxHandle>
  pause(id): Promise<SnapshotRef>
  resume(id, snap): Promise<void>
  getState(id): Promise<ProcessManifest>
  isAlive(id): Promise<boolean>
  exec(id, cmd, opts?): Promise<ExecResult>
  readFile(id, path): Promise<Uint8Array | null>
  writeFile(id, path, data): Promise<void>
  deleteFile(id, path): Promise<void>          // extension: used by fs.delete and restores
  listDir(id, path): Promise<DirEntry[]>
  snapshotWorkspace(id, path): Promise<PortableSnapshot>
  restoreWorkspace(id, path, snap): Promise<void>
  destroy(id): Promise<void>
}
```

Every adapter must pass `adapterContract()` from `@hennesey/adapters/contract`.
