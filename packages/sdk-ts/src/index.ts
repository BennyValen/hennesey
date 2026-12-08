/**
 * hennesey — TypeScript SDK.
 *
 * Existing orchestrators treat the sandbox as an external side effect. We own the
 * sandbox-to-orchestrator contract. Temporal can't easily absorb this without
 * breaking their abstraction model.
 */
export { Hennesey, type HenneseyOptions, type StartRunOptions, type ResumeRunOptions, type EffectDefinition, type ApproverInfo, type ApiKeyInfo } from './client.js';
export {
  Run,
  ApprovalHandle,
  type EffectOptions,
  type EffectContext,
  type Faults,
  type RecoveryReport,
  type CompensationReport,
  type ApprovalGrant,
  type RequireApprovalOptions,
  type FailoverResult,
  type ResumeInfo,
} from './run.js';
export { Workspace, type MergeResolver, type MergeInput, type LockHandle, type WriteResult, type WorkspaceOptions } from './workspace.js';
export { TaskQueue, Inbox, fanOut, fanIn, type TaskInput } from './coordination.js';
export { LeaseWatcher, type LeaseExpiredEvent, type WatchOptions } from './watcher.js';
export {
  loadConfig,
  resolveConfig,
  configProblems,
  findConfigFile,
  interpolate,
  defaultWorkspacePath,
  CONFIG_FILENAME,
  DEFAULT_LOCAL_URL,
  DEFAULT_LOCAL_API_KEY,
  type HenneseyConfig,
} from './config.js';
export { HttpClient } from './http.js';
export { EffectUncertain, isUncertain } from './uncertain.js';
export { BUILTIN_RECONCILERS, fsWriteReconciler, fsDeleteReconciler, httpReconciler, type Reconciler, type ReconcileContext, type ReconcileOutcome } from './reconcilers.js';

// Errors and core types, re-exported so apps only depend on `hennesey`.
export {
  HenneseyError,
  LeaseConflict,
  LeaseLost,
  LeaseNotFound,
  LeaseNotClaimable,
  WriteConflict,
  ResourceLocked,
  AuthorityRevoked,
  ApprovalDenied,
  ApprovalExpired,
  TaskLost,
  IdempotencyConflict,
  OutcomeUnknown,
  ProviderUnavailable,
  ValidationError,
  Unauthorized,
  Forbidden,
  RateLimited,
  PlanLimitExceeded,
  isHenneseyError,
  type SandboxLease,
  type SandboxAdapter,
  type SandboxHandle,
  type JournalEntry,
  type Approval,
  type Checkpoint,
  type Task,
  type AgentMessage,
  type PolicyConfig,
  type MergePolicy,
  type ProviderName,
} from '@hennesey/core';
