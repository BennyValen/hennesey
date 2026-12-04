import { hostname } from 'node:os';
import { createAdapter } from '@hennesey/adapters';
import {
  isHenneseyError,
  LeaseConflict,
  newId,
  ValidationError,
  type Approval,
  type AuditEvent,
  type JournalEntry,
  type PolicyConfig,
  type PortableSnapshot,
  type ProviderName,
  type SandboxAdapter,
  type SandboxHandle,
  type SandboxLease,
  type UserConfig,
  type WorkspaceSnapshotRecord,
} from '@hennesey/core';
import { fanIn, fanOut, Inbox, TaskQueue, type TaskInput } from './coordination.js';
import { defaultWorkspacePath, loadConfig, resolveConfig, type HenneseyConfig } from './config.js';
import { HttpClient } from './http.js';
import { BUILTIN_RECONCILERS, type Reconciler } from './reconcilers.js';
import { Run } from './run.js';
import { LeaseWatcher, type WatchOptions } from './watcher.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ApproverInfo {
  approver_id: string;
  user_id: string;
  roles: string[];
  token_prefix: string;
  label: string | null;
  webhook_url: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface ApiKeyInfo {
  key_id: string;
  key_prefix: string;
  label: string | null;
  created_at: string;
  revoked_at: string | null;
}

export interface EffectDefinition {
  /** Inverse action, available to every worker (survives worker death). */
  compensate?: (entry: JournalEntry, outcome: unknown) => Promise<void> | void;
  /** Decide whether an unknown-outcome entry happened. */
  reconcile?: Reconciler;
  irreversible?: boolean;
  effectType?: string;
}

export interface HenneseyOptions {
  /** Control plane URL. Default: HENNESEY_URL, then hennesey.config.yaml, then http://127.0.0.1:7070. */
  url?: string;
  apiKey?: string;
  /** Path to hennesey.config.yaml, a config object, or false to ignore config files. */
  config?: string | Record<string, unknown> | false;
  /** Adapter used for new runs (default: built from config `sandbox.provider`). */
  adapter?: SandboxAdapter;
  /** Adapters by provider (used when resuming runs that live on other providers). */
  adapters?: Partial<Record<ProviderName, SandboxAdapter>>;
  /** Ordered fallbacks for failover (default: config `failover.providers`). */
  failoverAdapters?: SandboxAdapter[];
  workerId?: string;
  pollIntervalMs?: number;
  log?: (msg: string) => void;
  /** Secret headers for HTTP effects (added at send and re-send time, never journaled). */
  httpHeaders?: (url: string) => Record<string, string> | undefined;
  fetch?: typeof fetch;
}

export interface StartRunOptions {
  runId?: string;
  /** Use an existing sandbox instead of creating one. */
  sandbox?: { id: string; provider?: ProviderName; workspacePath?: string };
  adapter?: SandboxAdapter;
  lease?: { ttlMs?: number; heartbeatIntervalMs?: number; transferGracePeriodMs?: number };
  workspacePath?: string;
  /** Start the sandbox health monitor (auto-failover). Default false. */
  healthMonitor?: boolean | { intervalMs?: number; failuresBeforeFailover?: number; auto?: boolean };
}

export interface ResumeRunOptions {
  /** Wait for the previous owner's lease to expire (default true). */
  wait?: boolean;
  timeoutMs?: number;
  /** 'checkpoint' (default): restore the workspace to the latest checkpoint. 'none': keep the sandbox as it is. */
  restore?: 'checkpoint' | 'none';
  workspacePath?: string;
  healthMonitor?: StartRunOptions['healthMonitor'];
}

/**
 * The Hennesey client. One per worker process.
 *
 *   const hn = new Hennesey();                 // reads hennesey.config.yaml + env
 *   const run = await hn.startRun();           // creates a sandbox and leases it
 *   await run.effect('charge', params, fn, { idempotencyKey: 'order-42' });
 */
export class Hennesey {
  readonly config: HenneseyConfig;
  readonly http: HttpClient;
  readonly workerId: string;
  readonly httpHeaders?: (url: string) => Record<string, string> | undefined;
  private adapters = new Map<ProviderName, SandboxAdapter>();
  private defaultAdapterOverride?: SandboxAdapter;
  private failover?: SandboxAdapter[];
  private effects = new Map<string, EffectDefinition>();
  private reconcilers = new Map<string, Reconciler>(Object.entries(BUILTIN_RECONCILERS));
  private logFn: (msg: string) => void;
  readonly pollIntervalMs: number;
  private fetchImpl?: typeof fetch;

  constructor(o: HenneseyOptions = {}) {
    this.config = o.config === false ? resolveConfig({}) : typeof o.config === 'object' ? resolveConfig(o.config) : loadConfig(o.config);
    this.fetchImpl = o.fetch;
    this.http = new HttpClient({ url: o.url ?? this.config.control_plane.url, apiKey: o.apiKey ?? this.config.control_plane.api_key, fetch: o.fetch });
    this.workerId = o.workerId ?? `${hostname().toLowerCase().replace(/[^a-z0-9-]/g, '')}-${process.pid}-${newId('w').slice(-6)}`;
    this.logFn = o.log ?? (() => {});
    this.pollIntervalMs = o.pollIntervalMs ?? 1000;
    this.httpHeaders = o.httpHeaders;
    if (o.adapter) {
      this.defaultAdapterOverride = o.adapter;
      this.adapters.set(o.adapter.provider, o.adapter);
    }
    for (const [p, a] of Object.entries(o.adapters ?? {})) if (a) this.adapters.set(p as ProviderName, a);
    this.failover = o.failoverAdapters;
  }

  log(msg: string): void {
    this.logFn(msg);
  }

  /** The adapter for a provider (built from config on first use). */
  adapterFor(provider: ProviderName): SandboxAdapter {
    let a = this.adapters.get(provider);
    if (!a) {
      a = createAdapter(provider, this.config.providers[provider] ?? {});
      this.adapters.set(provider, a);
    }
    return a;
  }

  get defaultAdapter(): SandboxAdapter {
    return this.defaultAdapterOverride ?? this.adapterFor(this.config.sandbox.provider);
  }

  /** Fallback adapters for failover, excluding none (the same provider is allowed: a fresh sandbox there). */
  failoverAdapters(current: SandboxAdapter): SandboxAdapter[] {
    if (this.failover) return this.failover;
    const list = this.config.failover.providers.map((p) => this.adapterFor(p));
    return list.length ? list : [current];
  }

  workspacePathFor(provider: ProviderName): string {
    return this.config.sandbox.workspace_path ?? defaultWorkspacePath(provider);
  }

  /**
   * Register compensation / reconciliation for an effect name, available to every worker of this app.
   * @example
   * ```ts
   * hn.registerEffect('create-invoice', {
   *   compensate: async (entry) => billing.void(entry.outcome.id),
   *   reconcile: async (entry) => ((await billing.find(entry.params.orderId)) ? 'happened' : 'not_happened'),
   * });
   * ```
   */
  registerEffect(name: string, def: EffectDefinition): void {
    this.effects.set(name, def);
  }
  effectDefinition(name: string): EffectDefinition | undefined {
    return this.effects.get(name);
  }
  /**
   * Register a reconciler for a whole effect type (for example every `http` effect).
   * @example
   * ```ts
   * hn.registerReconciler('http', async (entry) => ((await provider.lookup(entry.idempotency_key)) ? 'happened' : 'not_happened'));
   * ```
   */
  registerReconciler(effectType: string, fn: Reconciler): void {
    this.reconcilers.set(effectType, fn);
  }
  reconcilerFor(effectType: string): Reconciler | undefined {
    return this.reconcilers.get(effectType);
  }

  // ------------------------------------------------------------------ runs

  /**
   * Create a sandbox (or use an existing one) and acquire its lease. Heartbeats run in the background.
   * @example
   * ```ts
   * const run = await hn.startRun();
   * await run.writeFile('notes.md', '# plan\n');
   * await run.complete();
   * ```
   */
  async startRun(o: StartRunOptions = {}): Promise<Run> {
    const runId = o.runId ?? newId('run');
    const adapter = o.adapter ?? (o.sandbox?.provider ? this.adapterFor(o.sandbox.provider) : this.defaultAdapter);
    const workspacePath = o.workspacePath ?? o.sandbox?.workspacePath ?? this.workspacePathFor(adapter.provider);
    const sandbox: SandboxHandle = o.sandbox?.id
      ? { id: o.sandbox.id, provider: adapter.provider, workspacePath }
      : await adapter.create({ workspacePath, template: this.config.sandbox.template ?? undefined });
    const { lease } = await this.http.request<{ lease: SandboxLease }>('POST', '/v1/leases', {
      body: {
        sandbox_id: sandbox.id,
        provider: adapter.provider,
        worker_id: this.workerId,
        agent_run_id: runId,
        ttl_ms: o.lease?.ttlMs ?? this.config.lease.ttl_ms,
        heartbeat_interval_ms: o.lease?.heartbeatIntervalMs ?? this.config.lease.heartbeat_interval_ms,
        transfer_grace_period_ms: o.lease?.transferGracePeriodMs ?? this.config.lease.transfer_grace_period_ms,
      },
    });
    const run = new Run({ client: this, http: this.http, runId, workerId: this.workerId, lease, adapter, sandbox, pollIntervalMs: this.pollIntervalMs });
    run.startHeartbeat();
    if (o.healthMonitor) run.startHealthMonitor(typeof o.healthMonitor === 'object' ? o.healthMonitor : {});
    this.log(`run ${runId}: leased sandbox ${adapter.provider}/${sandbox.id} (lease ${lease.lease_id})`);
    return run;
  }

  /**
   * Take over a run whose worker died (or that was transferred to this worker):
   * claim the lease (first claim wins), mark orphaned effects unknown, restore the latest
   * checkpoint (fail over if the sandbox is dead), and reconcile unknown effects.
   * @example
   * ```ts
   * const run = await hn.resumeRun(runId);
   * console.log(run.resumeInfo?.recovery.reconciled);
   * ```
   */
  async resumeRun(runId: string, o: ResumeRunOptions = {}): Promise<Run> {
    const deadline = Date.now() + (o.timeoutMs ?? 120_000);
    let claimed: { lease: SandboxLease; previous_owner: string; previous_state: string; previous_expires_at: string; claimed_within_grace: boolean };
    for (;;) {
      try {
        claimed = await this.http.request('POST', '/v1/leases/claim', { body: { agent_run_id: runId, worker_id: this.workerId } });
        break;
      } catch (e) {
        if (e instanceof LeaseConflict && o.wait !== false && Date.now() < deadline) {
          const exp = Date.parse(String(e.details.expires_at ?? ''));
          const waitMs = Number.isFinite(exp) ? Math.min(Math.max(exp - Date.now() + 25, 50), 2_000) : 500;
          await sleep(waitMs);
          continue;
        }
        throw e;
      }
    }
    const lease = claimed.lease;
    const adapter = this.adapterFor(lease.provider);
    const sandbox: SandboxHandle = { id: lease.sandbox_id, provider: lease.provider, workspacePath: o.workspacePath ?? this.workspacePathFor(lease.provider) };
    const run = new Run({ client: this, http: this.http, runId, workerId: this.workerId, lease, adapter, sandbox, pollIntervalMs: this.pollIntervalMs });
    run.startHeartbeat();
    const claimedAt = lease.owner.acquired_at;
    this.log(`run ${runId}: claimed lease from ${claimed.previous_owner} (was ${claimed.previous_state})`);

    const orphans = await run.markOrphans();
    let alive: boolean;
    try {
      alive = await adapter.isAlive(sandbox.id);
    } catch {
      alive = false;
    }
    let failedOver = null;
    let restored = false;
    if (!alive) {
      failedOver = await run.failover({ reason: 'sandbox not alive at resume' });
      restored = failedOver.restoredFrom !== null;
    } else if ((o.restore ?? 'checkpoint') === 'checkpoint' && orphans.checkpoint) {
      restored = (await run.restoreCheckpoint(orphans.checkpoint)) !== null;
    }
    const recovery = await run.reconcileUnknown(orphans.marked_unknown, orphans.partial_writes, orphans.checkpoint);
    run.resumeInfo = {
      claimedAt,
      previousOwner: claimed.previous_owner,
      claimedWithinGrace: claimed.claimed_within_grace,
      checkpoint: orphans.checkpoint,
      restored,
      failedOver,
      recovery,
    };
    if (o.healthMonitor) run.startHealthMonitor(typeof o.healthMonitor === 'object' ? o.healthMonitor : {});
    return run;
  }

  /**
   * Watch a run's leases and get told when one expires (polling; Supabase Realtime push when configured).
   * @example
   * ```ts
   * const w = hn.watch(runId, { onExpired: (e) => console.log('lease expired', e.lease_id) });
   * w.start();
   * ```
   */
  watch(runId: string, o: WatchOptions): LeaseWatcher {
    const w = new LeaseWatcher(this, runId, o);
    w.start();
    return w;
  }

  // ------------------------------------------------------------------ coordination

  /**
   * A task queue: claim, complete, fail, extend, with visibility timeouts.
   * @example
   * ```ts
   * await hn.queue('builds').enqueue([{ payload: { ref: 'main' } }]);
   * ```
   */
  queue(name: string): TaskQueue {
    return new TaskQueue(this.http, name);
  }
  /**
   * An agent inbox: at-least-once messages with redelivery.
   * @example
   * ```ts
   * await hn.inbox('reviewer').send('builder', { done: true });
   * ```
   */
  inbox(agentId: string): Inbox {
    return new Inbox(this.http, agentId);
  }
  /**
   * Fan tasks out to a queue as one group; overlapping write resources are serialized or rejected.
   * @example
   * ```ts
   * const { group_id } = await hn.fanOut('jobs', [{ payload: 1 }, { payload: 2 }]);
   * ```
   */
  fanOut(queue: string, items: TaskInput[], o: { groupId?: string; conflictMode?: 'serialize' | 'reject' } = {}) {
    return fanOut(this.queue(queue), items, o);
  }
  /**
   * Wait for every task in a fan-out group and return their results in order.
   * @example
   * ```ts
   * const results = await hn.fanIn('jobs', group_id, { timeoutMs: 60_000 });
   * ```
   */
  fanIn(queue: string, groupId: string, o: { pollMs?: number; timeoutMs?: number } = {}) {
    return fanIn(this.queue(queue), groupId, o);
  }

  // ------------------------------------------------------------------ policies & approvals

  /**
   * Push policies (default: from hennesey.config.yaml) to the control plane.
   * @example
   * ```ts
   * await hn.syncPolicies([{ action: 'deploy.production', approvers: ['role:admin'], quorum: 2 }], { alice: { roles: ['admin'] } });
   * ```
   */
  async syncPolicies(policies: PolicyConfig[] = this.config.policies, users: Record<string, UserConfig> = this.config.users, webhookUrl = this.config.notifications.webhook_url) {
    return this.http.request('PUT', '/v1/policies', { body: { policies, users, webhook_url: webhookUrl } });
  }
  /**
   * List approval requests.
   * @example
   * ```ts
   * const pending = await hn.listApprovals({ state: 'pending' });
   * ```
   */
  async listApprovals(f: { state?: string; runId?: string } = {}): Promise<Approval[]> {
    return (await this.http.request<{ approvals: Approval[] }>('GET', '/v1/approvals', { query: { state: f.state, run_id: f.runId } })).approvals;
  }
  /**
   * Votes go out with an approver token (hka_..., hosted) or, on the local server (`hennesey dev`),
   * with the local project key (hk_...), which is the single local approver there. The hosted service
   * refuses project-key votes; the server decides.
   */
  private approverHttp(approverToken: string): HttpClient {
    if (!approverToken?.startsWith('hka_') && !approverToken?.startsWith('hk_')) {
      throw new ValidationError('Votes need an approver token (hka_...) from `hennesey approvers create`, or the project key on the local server; user ids are no longer accepted.');
    }
    return new HttpClient({ url: this.http.baseUrl, apiKey: approverToken, fetch: this.fetchImpl });
  }
  /**
   * Vote as the verified identity bound to `approverToken`.
   * @example
   * ```ts
   * await hn.approve(approvalId, process.env.HENNESEY_APPROVER_TOKEN!, 'checked the diff');
   * ```
   */
  async approve(approvalId: string, approverToken: string, comment?: string): Promise<Approval> {
    return (await this.approverHttp(approverToken).request<{ approval: Approval }>('POST', `/v1/approvals/${approvalId}/approve`, { body: { comment } })).approval;
  }
  /**
   * Deny with an approver token. The run is halted and the policy compensation runs.
   * @example
   * ```ts
   * await hn.deny(approvalId, process.env.HENNESEY_APPROVER_TOKEN!, 'not during business hours');
   * ```
   */
  async deny(approvalId: string, approverToken: string, reason?: string): Promise<Approval> {
    return (await this.approverHttp(approverToken).request<{ approval: Approval }>('POST', `/v1/approvals/${approvalId}/deny`, { body: { reason } })).approval;
  }
  /**
   * Revoke an approval (halts the run).
   * @example
   * ```ts
   * await hn.revoke(approvalId, process.env.HENNESEY_APPROVER_TOKEN!, 'changed my mind');
   * ```
   */
  async revoke(approvalId: string, approverToken: string, reason?: string): Promise<Approval> {
    return (await this.approverHttp(approverToken).request<{ approval: Approval }>('POST', `/v1/approvals/${approvalId}/revoke`, { body: { reason } })).approval;
  }

  // ------------------------------------------------------------------ admin: approvers & API keys (project key)

  /**
   * Issue an approver token bound to a user id and roles. The token is returned once.
   * @example
   * ```ts
   * const { token } = await hn.createApprover({ userId: 'alice', roles: ['admin'] });
   * ```
   */
  async createApprover(o: { userId: string; roles?: string[]; label?: string; webhookUrl?: string }): Promise<{ approver: ApproverInfo; token: string }> {
    return this.http.request('POST', '/v1/approvers', { body: { user_id: o.userId, roles: o.roles ?? [], label: o.label, webhook_url: o.webhookUrl } });
  }
  /**
   * List approvers (tokens are never shown again).
   * @example
   * ```ts
   * const approvers = await hn.listApprovers();
   * ```
   */
  async listApprovers(): Promise<ApproverInfo[]> {
    return (await this.http.request<{ approvers: ApproverInfo[] }>('GET', '/v1/approvers')).approvers;
  }
  /**
   * Revoke an approver token and their outstanding links.
   * @example
   * ```ts
   * await hn.revokeApprover(approverId);
   * ```
   */
  async revokeApprover(approverId: string): Promise<ApproverInfo> {
    return (await this.http.request<{ approver: ApproverInfo }>('POST', `/v1/approvers/${approverId}/revoke`, { body: {} })).approver;
  }
  /**
   * A signed, single-use one-click link for one approver and one decision.
   * @example
   * ```ts
   * const url = await hn.createApprovalLink(approvalId, approverId, 'approve');
   * ```
   */
  async createApprovalLink(approvalId: string, approverId: string, decision: 'approve' | 'deny'): Promise<string> {
    return (await this.http.request<{ url: string }>('POST', `/v1/approvals/${approvalId}/links`, { body: { approver_id: approverId, decision } })).url;
  }
  /**
   * List this project's API keys.
   * @example
   * ```ts
   * const keys = await hn.listKeys();
   * ```
   */
  async listKeys(): Promise<ApiKeyInfo[]> {
    return (await this.http.request<{ keys: ApiKeyInfo[] }>('GET', '/v1/keys')).keys;
  }
  /**
   * Create an extra API key (rotation step 1). Shown once.
   * @example
   * ```ts
   * const { key } = await hn.createKey('ci');
   * ```
   */
  async createKey(label?: string): Promise<{ key: string; info: ApiKeyInfo }> {
    return this.http.request('POST', '/v1/keys', { body: { label } });
  }
  /**
   * Revoke an API key by id or prefix.
   * @example
   * ```ts
   * await hn.revokeKey('key_01h...');
   * ```
   */
  async revokeKey(keyIdOrPrefix: string): Promise<ApiKeyInfo> {
    return (await this.http.request<{ key: ApiKeyInfo }>('POST', `/v1/keys/${encodeURIComponent(keyIdOrPrefix)}/revoke`, { body: {} })).key;
  }

  // ------------------------------------------------------------------ inspection

  /**
   * Control plane health (database, pending migrations).
   * @example
   * ```ts
   * const h = await hn.health();
   * ```
   */
  async health(): Promise<Record<string, unknown>> {
    return this.http.request('GET', '/v1/health');
  }
  /**
   * Which project this API key belongs to.
   * @example
   * ```ts
   * const { project_id } = await hn.whoami();
   * ```
   */
  async whoami(): Promise<{ project_id: string; protocol: string; server: string }> {
    return this.http.request('GET', '/v1/whoami');
  }
  /**
   * One run with its status.
   * @example
   * ```ts
   * const { run } = await hn.getRun(runId);
   * ```
   */
  async getRun(runId: string) {
    return this.http.request<Record<string, unknown>>('GET', `/v1/runs/${encodeURIComponent(runId)}`);
  }
  /**
   * A run's journal: every side effect, its state and idempotency key.
   * @example
   * ```ts
   * const unknown = await hn.journal(runId, { state: 'unknown' });
   * ```
   */
  async journal(runId: string, f: { state?: string } = {}): Promise<JournalEntry[]> {
    return (await this.http.request<{ entries: JournalEntry[] }>('GET', '/v1/journal', { query: { run_id: runId, state: f.state } })).entries;
  }
  /**
   * The append-only audit trail (optionally for one run).
   * @example
   * ```ts
   * const events = await hn.audit(runId);
   * ```
   */
  async audit(runId?: string): Promise<AuditEvent[]> {
    return (await this.http.request<{ events: AuditEvent[] }>('GET', '/v1/audit', { query: { run_id: runId } })).events;
  }
  /**
   * List sandbox leases.
   * @example
   * ```ts
   * const active = await hn.leases({ state: 'active' });
   * ```
   */
  async leases(f: { runId?: string; sandboxId?: string; state?: string } = {}): Promise<SandboxLease[]> {
    return (await this.http.request<{ leases: SandboxLease[] }>('GET', '/v1/leases', { query: { agent_run_id: f.runId, sandbox_id: f.sandboxId, state: f.state } })).leases;
  }

  // ------------------------------------------------------------------ portable snapshots

  async uploadSnapshot(runId: string | null, sandbox: SandboxHandle, snap: PortableSnapshot): Promise<WorkspaceSnapshotRecord> {
    const created = await this.http.request<{ snapshot: WorkspaceSnapshotRecord; upload: { method: 'PUT' | 'POST'; url: string; headers: Record<string, string> } }>(
      'POST',
      '/v1/snapshots',
      { body: { run_id: runId, sandbox_id: sandbox.id, provider: sandbox.provider, manifest: snap.manifest, size_bytes: snap.data.length } },
    );
    const { upload, snapshot } = created;
    if (upload.url.startsWith('/')) {
      const r = await this.http.request<{ snapshot: WorkspaceSnapshotRecord }>('PUT', upload.url, { raw: snap.data });
      return r.snapshot;
    }
    await this.http.bytes(upload.method, upload.url, { body: snap.data, headers: upload.headers });
    return (await this.http.request<{ snapshot: WorkspaceSnapshotRecord }>('POST', `/v1/snapshots/${snapshot.snapshot_id}/complete`, { body: { size_bytes: snap.data.length } })).snapshot;
  }

  async downloadSnapshot(snapshotId: string): Promise<PortableSnapshot> {
    const r = await this.http.request<{ snapshot: WorkspaceSnapshotRecord; download: { url: string; headers: Record<string, string> } }>('GET', `/v1/snapshots/${snapshotId}`);
    const data = await this.http.bytes('GET', r.download.url, { headers: r.download.headers });
    return { manifest: r.snapshot.manifest, data };
  }
}

export { isHenneseyError };
