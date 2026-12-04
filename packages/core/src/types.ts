/** Shared domain types for the Hennesey protocol (control plane <-> SDKs <-> adapters). */

export type ProviderName = 'e2b' | 'fly' | 'daytona' | 'local' | 'docker' | 'mock';
export const PROVIDERS: readonly ProviderName[] = ['e2b', 'fly', 'daytona', 'local', 'docker', 'mock'];

// ---------------------------------------------------------------- leases

export type LeaseState = 'active' | 'transferring' | 'expired' | 'released';

export interface ProcessManifest {
  open_files: string[];
  running_pids: number[];
  browser_sessions: string[];
}

export interface SnapshotRef {
  provider: ProviderName;
  /** Provider-native snapshot id (NOT portable across providers). */
  ref: string;
  created_at: string;
  sandbox_id?: string;
}

export interface LeaseOwner {
  worker_id: string;
  agent_run_id: string;
  acquired_at: string;
  expires_at: string;
}

export interface SandboxLease {
  lease_id: string;
  sandbox_id: string;
  provider: ProviderName;
  owner: LeaseOwner;
  state: LeaseState;
  heartbeat_interval_ms: number;
  ttl_ms: number;
  transfer_grace_period_ms: number;
  snapshot_ref: SnapshotRef | null;
  process_manifest: ProcessManifest | null;
  /** Worker a planned transfer is addressed to (only while state = transferring). */
  transfer_target: string | null;
  /**
   * Fencing token: the `version` at which the current owner took ownership.
   * Any call carrying a version lower than this comes from a previous owner and is rejected.
   */
  owner_since_version: number;
  /** +1 on every change. */
  version: number;
  /** HMAC-SHA256 (hex) of the canonical lease body, keyed with the server secret. */
  signature: string;
}

/** Proof of ownership sent with every sandbox-touching call. */
export interface LeaseFence {
  lease_id: string;
  worker_id: string;
  version: number;
}

export const LEASE_DEFAULTS = {
  heartbeat_interval_ms: 10_000,
  ttl_ms: 20_000,
  transfer_grace_period_ms: 30_000,
} as const;

// ---------------------------------------------------------------- runs

export type RunStatus = 'running' | 'waiting_approval' | 'halted_by_policy' | 'completed' | 'failed';

export interface CompensationScope {
  /** Compensate confirmed entries recorded after this checkpoint label. */
  since_checkpoint?: string;
  /** Compensate everything in the run. */
  all?: boolean;
  /** Compensate these specific entries. */
  entry_ids?: string[];
}

export interface AgentRun {
  run_id: string;
  status: RunStatus;
  current_lease_id: string | null;
  halted_reason: string | null;
  compensation_status: 'none' | 'pending' | 'done';
  compensation_scope: CompensationScope | null;
  authority_version: number;
  journal_seq: number;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------- journal

export type JournalState = 'pending' | 'confirmed' | 'failed' | 'unknown' | 'compensated';
export type ReconcileResult = 'happened' | 'not_happened' | 'cannot_tell';

export interface JournalEntry {
  entry_id: string;
  run_id: string;
  seq: number;
  name: string;
  /** Selects the reconciler: 'fs.write' | 'fs.delete' | 'http' | 'generic' | custom. */
  effect_type: string;
  params: unknown;
  params_hash: string;
  idempotency_key: string | null;
  state: JournalState;
  outcome: unknown;
  error: string | null;
  compensable: boolean;
  irreversible: boolean;
  worker_id: string;
  lease_id: string | null;
  lease_version: number | null;
  approval_id: string | null;
  attempts: number;
  resolved_by: 'executor' | 'reconciler' | 'human' | 'compensator' | null;
  created_at: string;
  updated_at: string;
}

// ---------------------------------------------------------------- workspace

export type MergePolicy = 'last-write-wins' | 'block-and-notify' | 'three-way-text-merge' | 'custom';
export type LockMode = 'read' | 'write';

export interface Workspace {
  workspace_id: string;
  merge_policy: MergePolicy;
  sandbox_id: string | null;
  root: string;
  created_at: string;
}

export interface ResourceLock {
  lock_id: string;
  workspace_id: string;
  pattern: string;
  mode: LockMode;
  agent_id: string;
  worker_id: string;
  lease_id: string | null;
  state: 'held' | 'released' | 'expired';
  created_at: string;
  released_at: string | null;
}

export interface FileVersion {
  workspace_id: string;
  path: string;
  version: number;
  content_hash: string;
  updated_by: string | null;
  updated_at: string;
}

export interface PartialWrite {
  path: string;
  entry_id: string | null;
  agent_id: string | null;
  worker_id: string;
  lock_id: string | null;
}

// ---------------------------------------------------------------- tasks & messages

export type TaskState = 'queued' | 'claimed' | 'completed' | 'failed' | 'dead';

export interface ResourceClaim {
  pattern: string;
  mode: LockMode;
}

export interface Task {
  task_id: string;
  queue: string;
  group_id: string | null;
  payload: unknown;
  state: TaskState;
  claimed_by: string | null;
  claim_token: number;
  visible_at: string;
  attempts: number;
  max_attempts: number;
  resources: ResourceClaim[];
  depends_on: string[];
  result: unknown;
  error: string | null;
  created_at: string;
  updated_at: string;
}

export interface AgentMessage {
  message_id: string;
  to_agent: string;
  from_agent: string;
  run_id: string | null;
  body: unknown;
  state: 'pending' | 'delivered' | 'acked';
  delivery_count: number;
  visible_at: string;
  created_at: string;
  acked_at: string | null;
}

// ---------------------------------------------------------------- approvals

export type ApprovalState = 'pending' | 'approved' | 'denied' | 'expired' | 'revoked';

export interface PolicyConfig {
  /** Optional name; defaults to the action pattern. */
  name?: string;
  /** Dot-separated action pattern, e.g. `deploy.production`, `payment.*`. */
  action: string;
  /** User ids, or `role:<name>` entries. */
  approvers: string[];
  /** How many distinct approvals are needed (default 1). */
  quorum?: number;
  /** e.g. "30m", "1h", "2d", or milliseconds. Default 24h. */
  expires_in?: string | number;
  escalate_after?: string | number;
  escalate_to?: string[];
  on_deny?: { compensate?: CompensationScope | 'none' };
  on_expire?: { compensate?: CompensationScope | 'none' };
}

export interface UserConfig {
  roles?: string[];
}

export interface Approval {
  approval_id: string;
  run_id: string;
  action: string;
  context: unknown;
  policy_name: string;
  approvers: string[];
  quorum: number;
  state: ApprovalState;
  approvals: Array<{ user_id: string; at: string }>;
  denials: Array<{ user_id: string; at: string; reason: string | null }>;
  escalated: boolean;
  expires_at: string;
  escalate_at: string | null;
  created_at: string;
  resolved_at: string | null;
}

export interface AuditEvent {
  event_id: string;
  run_id: string | null;
  type: string;
  actor: string | null;
  data: unknown;
  created_at: string;
}

// ---------------------------------------------------------------- checkpoints & snapshots

export interface Checkpoint {
  checkpoint_id: string;
  run_id: string;
  label: string;
  lease_id: string | null;
  sandbox_id: string | null;
  provider: ProviderName | null;
  snapshot_ref: SnapshotRef | null;
  portable_snapshot_id: string | null;
  journal_seq: number;
  state: 'confirmed';
  created_at: string;
}

export interface SnapshotManifestFile {
  path: string;
  size: number;
  sha256: string;
}

export interface SnapshotManifest {
  format: 'hennesey-portable-v1';
  root: string;
  files: SnapshotManifestFile[];
  created_at: string;
  source: { provider: ProviderName; sandbox_id: string };
}

export interface PortableSnapshot {
  manifest: SnapshotManifest;
  /** gzip-compressed tar of the workspace directory. */
  data: Uint8Array;
}

export interface WorkspaceSnapshotRecord {
  snapshot_id: string;
  run_id: string | null;
  sandbox_id: string;
  provider: ProviderName;
  storage_key: string;
  size_bytes: number;
  manifest: SnapshotManifest;
  state: 'pending' | 'ready' | 'pruned';
  created_at: string;
  expires_at: string | null;
}

// ---------------------------------------------------------------- adapters

export interface SandboxHandle {
  id: string;
  provider: ProviderName;
  /** Absolute path of the workspace directory inside the sandbox. */
  workspacePath: string;
  metadata?: Record<string, unknown>;
}

export interface CreateSandboxOptions {
  /** Request a specific id (adapters may ignore this). */
  id?: string;
  template?: string;
  workspacePath?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  metadata?: Record<string, string>;
}

export interface ExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  /** Start in the background and return immediately (pid in stdout). */
  background?: boolean;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  pid?: number;
}

export interface DirEntry {
  name: string;
  path: string;
  type: 'file' | 'dir';
  size?: number;
}

/**
 * Every sandbox provider implements this interface and must pass the shared
 * adapter contract suite (`@hennesey/adapters/contract`).
 */
export interface SandboxAdapter {
  readonly provider: ProviderName;
  create(opts?: CreateSandboxOptions): Promise<SandboxHandle>;
  pause(id: string): Promise<SnapshotRef>;
  resume(id: string, snap: SnapshotRef): Promise<void>;
  getState(id: string): Promise<ProcessManifest>;
  isAlive(id: string): Promise<boolean>;
  exec(id: string, cmd: string, opts?: ExecOptions): Promise<ExecResult>;
  /** Returns null when the file does not exist. */
  readFile(id: string, path: string): Promise<Uint8Array | null>;
  writeFile(id: string, path: string, data: Uint8Array | string): Promise<void>;
  /** Extension to the brief's interface: needed by the fs.delete effect and reconciler. */
  deleteFile(id: string, path: string): Promise<void>;
  listDir(id: string, path: string): Promise<DirEntry[]>;
  snapshotWorkspace(id: string, path: string): Promise<PortableSnapshot>;
  restoreWorkspace(id: string, path: string, snap: PortableSnapshot): Promise<void>;
  destroy(id: string): Promise<void>;
  /** Optional: sandboxes this adapter created for Hennesey (used by cleanup / `hennesey doctor --cleanup`). */
  listSandboxes?(): Promise<ListedSandbox[]>;
}

export interface ListedSandbox {
  id: string;
  provider: ProviderName;
  createdAt?: string | null;
  state?: string | null;
}
