/**
 * A Run is one agent run holding a durable lease on one sandbox. Every
 * sandbox-touching call carries the lease fence; if the lease is lost the Run
 * stops acting (loudly) and every further call throws LeaseLost.
 */
import {
  ApprovalDenied,
  ApprovalExpired,
  AuthorityRevoked,
  HenneseyError,
  IdempotencyConflict,
  isHenneseyError,
  LeaseLost,
  OutcomeUnknown,
  ProviderUnavailable,
  sha256Hex,
  ValidationError,
  type AgentRun,
  type Approval,
  type Checkpoint,
  type CompensationScope,
  type JournalEntry,
  type LeaseFence,
  type PartialWrite,
  type PortableSnapshot,
  type SandboxAdapter,
  type SandboxHandle,
  type SandboxLease,
} from '@hennesey/core';
import type { Hennesey } from './client.js';
import { Emitter } from './events.js';
import type { HttpClient, RequestOptions } from './http.js';
import { normalizeOutcome, type HttpEffectParams, type Reconciler } from './reconcilers.js';
import { isUncertain } from './uncertain.js';
import { Workspace, type WorkspaceOptions } from './workspace.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface EffectContext {
  entry: JournalEntry;
  idempotencyKey: string | null;
  attempt: number;
}

export interface EffectOptions<T = unknown> {
  /** Same key = same effect: a repeated call returns the recorded outcome instead of running again. */
  idempotencyKey?: string;
  /** Inverse action used by compensation. In-process only; use hn.registerEffect(name, ...) to survive worker death. */
  compensate?: (entry: JournalEntry, outcome: T) => Promise<void> | void;
  /** Mark as impossible to undo (email sent, payment made). Shown with a warning in the audit trail. */
  irreversible?: boolean;
  /** Selects the reconciler after a crash: fs.write | fs.delete | http | generic | your own type. */
  effectType?: string;
  /** Run under an approval: the effect is rejected (AuthorityRevoked) if that approval is revoked or expired. */
  approvalId?: string;
}

export interface Faults {
  /** Called after the effect ran but BEFORE its outcome is recorded (crash-window injection for tests). */
  afterExecute?: (entry: JournalEntry) => void | Promise<void>;
}

export interface RecoveryReport {
  markedUnknown: number;
  reconciled: Array<{ entry: JournalEntry; result: string; note?: string }>;
  stillUnknown: JournalEntry[];
  humanApprovals: string[];
  partialWrites: PartialWrite[];
  checkpoint: Checkpoint | null;
}

export interface CompensationReport {
  compensated: JournalEntry[];
  failed: Array<{ entry: JournalEntry; error: string }>;
  irreversible: JournalEntry[];
  noCompensator: JournalEntry[];
  unknown: JournalEntry[];
}

export interface ApprovalGrant {
  required: boolean;
  approvalId: string | null;
  approval: Approval | null;
}

export interface RequireApprovalOptions {
  /** Distinguishes several approvals for the same action within one run. Default: the action name. */
  requestKey?: string;
  pollIntervalMs?: number;
  timeoutMs?: number;
  /** Run the policy's compensation scope automatically when denied/expired (default true). */
  compensateOnDeny?: boolean;
}

export interface FailoverResult {
  from: { sandboxId: string; provider: string };
  to: { sandboxId: string; provider: string };
  restoredFrom: Checkpoint | null;
}

export interface ResumeInfo {
  claimedAt: string;
  previousOwner: string;
  claimedWithinGrace: boolean;
  checkpoint: Checkpoint | null;
  restored: boolean;
  failedOver: FailoverResult | null;
  recovery: RecoveryReport;
}

type RunEvents = {
  leaseLost: (err: HenneseyError) => void;
  heartbeat: (lease: SandboxLease) => void;
  halted: (err: HenneseyError) => void;
  sandboxDead: (info: { sandboxId: string; consecutiveFailures: number }) => void;
  failover: (r: FailoverResult) => void;
  approvalResolved: (a: Approval) => void;
  log: (msg: string) => void;
};

export interface RunInit {
  client: Hennesey;
  http: HttpClient;
  runId: string;
  workerId: string;
  lease: SandboxLease;
  adapter: SandboxAdapter;
  sandbox: SandboxHandle;
  pollIntervalMs: number;
}

export class Run {
  readonly id: string;
  readonly workerId: string;
  lease: SandboxLease;
  adapter: SandboxAdapter;
  sandbox: SandboxHandle;
  readonly events = new Emitter<RunEvents>();
  faults: Faults = {};
  resumeInfo: ResumeInfo | null = null;

  private client: Hennesey;
  private http: HttpClient;
  private pollMs: number;
  private lost: HenneseyError | null = null;
  private halted: HenneseyError | null = null;
  private hbTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setTimeout> | null = null;
  private frozen = false;
  private ended = false;
  private beating: Promise<void> | null = null;
  private inlineCompensators = new Map<string, (entry: JournalEntry) => Promise<void>>();
  private inflight = new Set<Promise<unknown>>();
  /**
   * What this process knows about its own effects, so a lost answer from the control plane never
   * leaves an entry stuck in `pending`: `running` (the function is executing here), or `done` with
   * the outcome still to be recorded if the recording call was lost.
   */
  private local = new Map<string, { phase: 'running' } | { phase: 'done'; state: 'confirmed' | 'failed' | 'unknown'; outcome: unknown; error: string | null }>();
  /** Idempotency keys whose intent was sent but never answered: the function has not run for them. */
  private unansweredIntents = new Set<string>();

  constructor(i: RunInit) {
    this.client = i.client;
    this.http = i.http;
    this.id = i.runId;
    this.workerId = i.workerId;
    this.lease = i.lease;
    this.adapter = i.adapter;
    this.sandbox = i.sandbox;
    this.pollMs = i.pollIntervalMs;
  }

  // ------------------------------------------------------------------ basics

  /**
   * The lease fence sent with every sandbox-touching call (lease id, worker id, version).
   * @example
   * ```ts
   * const { version } = run.fence;
   * ```
   */
  get fence(): LeaseFence {
    return { lease_id: this.lease.lease_id, worker_id: this.workerId, version: this.lease.version };
  }
  /**
   * The workspace path inside the sandbox.
   * @example
   * ```ts
   * console.log(run.workspacePath);
   * ```
   */
  get workspacePath(): string {
    return this.sandbox.workspacePath;
  }
  /**
   * True once this worker lost its lease: stop acting.
   * @example
   * ```ts
   * if (run.isLost) process.exit(1);
   * ```
   */
  get isLost(): boolean {
    return this.lost !== null;
  }
  /**
   * True once a policy halted the run (denied, expired or revoked approval).
   * @example
   * ```ts
   * if (run.isHalted) console.log('halted');
   * ```
   */
  get isHalted(): boolean {
    return this.halted !== null;
  }

  /**
   * Listen to run events: leaseLost, failover, halted, heartbeat.
   * @example
   * ```ts
   * run.on('leaseLost', () => process.exit(1));
   * ```
   */
  on<K extends keyof RunEvents>(event: K, fn: RunEvents[K]): () => void {
    return this.events.on(event, fn);
  }

  private log(msg: string) {
    this.events.emit('log', msg);
    this.client.log(`[run ${this.id}] ${msg}`);
  }

  /**
   * Throws if this worker must not act any more.
   * @internal
   */
  assertActive(): void {
    if (this.lost) throw this.lost;
    if (this.halted) throw this.halted;
  }

  private markLost(err: HenneseyError): void {
    if (this.lost) return;
    this.lost = err;
    this.stopTimers();
    const delivered = this.events.emit('leaseLost', err);
    if (!delivered) {
      process.stderr.write(
        `\n!!! HENNESEY: LEASE LOST for run ${this.id} on sandbox ${this.sandbox.id} (worker ${this.workerId}).\n` +
          `!!! ${err.message}\n!!! This worker must stop acting now; every further call will throw LeaseLost.\n\n`,
      );
    }
  }

  private markHalted(err: HenneseyError): void {
    if (this.halted) return;
    this.halted = err;
    this.events.emit('halted', err);
  }

  /** Fenced control-plane call. Lease loss and authority revocation are recorded and re-thrown. */
  async call<T = Record<string, unknown>>(method: string, path: string, body?: unknown, o: Omit<RequestOptions, 'body' | 'fence'> & { unfenced?: boolean } = {}): Promise<T> {
    try {
      return await this.http.request<T>(method, path, { ...o, body, fence: o.unfenced ? null : this.fence });
    } catch (e) {
      if (isHenneseyError(e, 'LeaseLost')) this.markLost(e);
      else if (isHenneseyError(e, 'AuthorityRevoked') && !(e.details as { approval_id?: string }).approval_id) this.markHalted(e);
      throw e;
    }
  }

  // ------------------------------------------------------------------ heartbeats

  /** @internal */
  startHeartbeat(): void {
    if (this.hbTimer || this.ended) return;
    const tick = () => {
      this.hbTimer = setTimeout(async () => {
        if (this.frozen || this.lost || this.ended) return;
        this.beating = this.beat();
        await this.beating;
        this.beating = null;
        if (!this.lost && !this.ended && !this.frozen) tick();
      }, this.lease.heartbeat_interval_ms);
      this.hbTimer.unref?.();
    };
    tick();
  }

  /**
   * Send one heartbeat now.
   * @internal
   */
  async beat(): Promise<void> {
    if (this.lost) return;
    // A heartbeat can still be in flight when failover moves the run to a new lease (or the run
    // ends). Its answer is about a lease we no longer use and must not touch the current one.
    // Found on real E2B -> Sprites failover (2026-11-23): the stale LeaseLost marked a healthy run lost.
    const leaseId = this.lease.lease_id;
    const stale = () => this.ended || this.lease.lease_id !== leaseId;
    try {
      let manifest;
      try {
        manifest = await this.adapter.getState(this.sandbox.id);
      } catch {
        manifest = undefined;
      }
      const res = await this.http.request<{ lease: SandboxLease }>('POST', `/v1/leases/${this.lease.lease_id}/heartbeat`, {
        body: { worker_id: this.workerId, version: this.lease.version, process_manifest: manifest },
        retries: 1,
      });
      if (stale()) return;
      this.lease = res.lease;
      this.events.emit('heartbeat', res.lease);
    } catch (e) {
      if (stale()) return;
      if (isHenneseyError(e, 'LeaseLost') || isHenneseyError(e, 'LeaseNotFound')) {
        this.markLost(e instanceof LeaseLost ? e : new LeaseLost(e.message, e.details));
        return;
      }
      // Network trouble: self-fence once our lease must have expired.
      if (Date.now() >= Date.parse(this.lease.owner.expires_at)) {
        this.markLost(new LeaseLost(`Could not renew the lease before it expired (${(e as Error).message})`, { lease_id: this.lease.lease_id }));
      } else this.log(`heartbeat failed, will retry: ${(e as Error).message}`);
    }
  }

  private stopTimers(): void {
    if (this.hbTimer) clearTimeout(this.hbTimer);
    if (this.healthTimer) clearTimeout(this.healthTimer);
    this.hbTimer = null;
    this.healthTimer = null;
  }

  /** TEST HOOK: freeze this worker (no heartbeats), simulating a long GC pause or a suspended VM. */
  __freezeForTest(): void {
    this.frozen = true;
    this.stopTimers();
  }
  /** TEST HOOK: unfreeze; the worker carries on as if nothing happened (a zombie). */
  __thawForTest(): void {
    this.frozen = false;
  }

  // ------------------------------------------------------------------ effects (intent journal)

  /**
   * Run an external side effect through the intent journal:
   * intent (pending) -> execute -> outcome (confirmed | failed).
   * If this worker dies in between, the entry becomes `unknown` and a reconciler
   * decides after recovery. This does NOT give exactly-once execution of arbitrary
   * external actions; idempotency keys make repeats safe where providers support them.
   * If you sent a request but got no answer (so it may or may not have happened), throw
   * `EffectUncertain`: the entry is marked `unknown` and the reconciler decides, instead of
   * recording a failure that a retry would run again.
   * @example
   * ```ts
   * const charge = await run.effect('charge-card', order, () => payments.charge(order), {
   *   idempotencyKey: `${order.id}:charge`,
   * });
   * ```
   */
  effect<T>(name: string, params: unknown, fn: (params: any, ctx: EffectContext) => Promise<T> | T, opts: EffectOptions<T> = {}): Promise<T> {
    const p = this.effectInner(name, params, fn, opts);
    this.inflight.add(p);
    p.finally(() => this.inflight.delete(p)).catch(() => undefined);
    return p;
  }

  /**
   * Number of effects currently executing in this worker.
   * @example
   * ```ts
   * console.log(run.inflightCount);
   * ```
   */
  get inflightCount(): number {
    return this.inflight.size;
  }

  private async effectInner<T>(name: string, params: unknown, fn: (params: any, ctx: EffectContext) => Promise<T> | T, opts: EffectOptions<T>): Promise<T> {
    this.assertActive();
    const def = this.client.effectDefinition(name);
    const compensable = Boolean(opts.compensate || def?.compensate);
    const irreversible = Boolean(opts.irreversible ?? def?.irreversible);
    const key = opts.idempotencyKey ?? null;
    let intent: { entry: JournalEntry; existing: boolean; retry: boolean };
    try {
      intent = await this.call<{ entry: JournalEntry; existing: boolean; retry: boolean }>('POST', '/v1/journal', {
        run_id: this.id,
        name,
        effect_type: opts.effectType ?? def?.effectType ?? 'generic',
        params: params ?? null,
        idempotency_key: key,
        compensable,
        irreversible,
        approval_id: opts.approvalId ?? null,
      });
    } catch (e) {
      // The intent may have been written even though no answer came back; the function has not run.
      if (key && (!isHenneseyError(e) || isHenneseyError(e, 'ProviderUnavailable'))) this.unansweredIntents.add(key);
      throw e;
    }
    const entry = intent.entry;
    const wasUnanswered = key !== null && this.unansweredIntents.delete(key);
    if (intent.existing && !intent.retry && entry.state === 'pending') {
      const mine = this.local.get(entry.entry_id);
      if (mine?.phase === 'done') {
        // The function already ran here; only the recording of its outcome was lost. Record it again.
        this.log(`effect "${name}": recording the outcome again (the first answer was lost)`);
        return this.settle(entry, name, params, fn, opts, mine.state, mine.outcome, mine.error);
      }
      // Our own intent, written in this lease epoch, whose answer never arrived: the function never ran.
      // (A pending entry from another worker or an earlier epoch is an orphan: recovery decides it.)
      if (!mine && wasUnanswered && entry.worker_id === this.workerId && (entry.lease_version ?? -1) >= this.lease.owner_since_version) {
        this.log(`effect "${name}": the intent was written but its answer was lost; running it now`);
        return this.execute(entry, name, params, fn, opts);
      }
    }
    if (intent.existing && !intent.retry) {
      if (entry.state === 'confirmed') {
        this.log(`effect "${name}" already confirmed (key ${entry.idempotency_key}); returning the recorded outcome without running it again`);
        return entry.outcome as T;
      }
      if (entry.state === 'unknown') {
        const r = await this.reconcileEntry(entry);
        if (r.result === 'happened') return (r.entry.outcome ?? null) as T;
        if (r.result === 'not_happened') return this.effect(name, params, fn, opts);
        throw new OutcomeUnknown(`Outcome of "${name}" is unknown and could not be reconciled automatically; a human was asked`, { entry_id: entry.entry_id });
      }
      if (entry.state === 'pending') {
        throw new OutcomeUnknown(`"${name}" (key ${entry.idempotency_key}) is already in flight or was left pending; run recover() first`, { entry_id: entry.entry_id });
      }
      throw new IdempotencyConflict(`Idempotency key ${entry.idempotency_key} is in state ${entry.state}`, { entry_id: entry.entry_id });
    }
    if (intent.retry && entry.attempts > 1) {
      // A retry of an effect that failed, or that a reconciler said did not happen. A frozen earlier owner
      // may have sent its request since then, so look again right before running (found by the chaos suite).
      const seen = await this.lookBeforeRetry<T>(entry, name);
      if (seen) return seen.outcome;
    }
    return this.execute(entry, name, params, fn, opts);
  }

  /** Ask the effect's reconciler, just before a retry, whether it happened after all. Null: run it. */
  private async lookBeforeRetry<T>(entry: JournalEntry, name: string): Promise<{ outcome: T } | null> {
    const reconciler: Reconciler | undefined = this.client.effectDefinition(entry.name)?.reconcile ?? this.client.reconcilerFor(entry.effect_type);
    if (!reconciler) return null;
    let verdict: { result: 'happened' | 'not_happened' | 'cannot_tell'; outcome?: unknown; note?: string };
    try {
      verdict = normalizeOutcome(await reconciler(entry, { adapter: this.adapter, sandboxId: this.sandbox.id, fetch, httpHeaders: this.client.httpHeaders, fence: this.fence }));
    } catch {
      return null; // the lookup itself failed: the retry runs as before
    }
    if (verdict.result !== 'happened') return null;
    this.log(`effect "${name}": its reconciler says it happened after all (${verdict.note ?? 'no note'}); not running it again`);
    await this.recordOutcome(entry, 'confirmed', verdict.outcome ?? null, null);
    return { outcome: (verdict.outcome ?? null) as T };
  }

  private async execute<T>(entry: JournalEntry, name: string, params: unknown, fn: (params: any, ctx: EffectContext) => Promise<T> | T, opts: EffectOptions<T>): Promise<T> {
    const id = entry.entry_id;
    if (opts.compensate) {
      const c = opts.compensate;
      this.inlineCompensators.set(id, async (e) => c(e, e.outcome as T));
    }
    this.local.set(id, { phase: 'running' });
    let result: T;
    try {
      result = await fn(params, { entry, idempotencyKey: entry.idempotency_key, attempt: entry.attempts });
    } catch (err) {
      const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      if (isUncertain(err)) {
        this.local.set(id, { phase: 'done', state: 'unknown', outcome: null, error: msg });
        return this.settle(entry, name, params, fn, opts, 'unknown', null, msg);
      }
      this.local.set(id, { phase: 'done', state: 'failed', outcome: null, error: msg });
      await this.recordOutcome(entry, 'failed', null, msg).then(
        () => this.local.delete(id),
        (e2) => {
          if (isHenneseyError(e2, 'LeaseLost')) throw e2;
        },
      );
      throw err;
    }
    this.local.set(id, { phase: 'done', state: 'confirmed', outcome: result, error: null });
    if (this.faults.afterExecute) await this.faults.afterExecute(entry);
    await this.recordOutcome(entry, 'confirmed', result, null);
    this.local.delete(id);
    return result;
  }

  /** Record an outcome this process already knows (again, if the first answer was lost). */
  private async settle<T>(
    entry: JournalEntry,
    name: string,
    params: unknown,
    fn: (params: any, ctx: EffectContext) => Promise<T> | T,
    opts: EffectOptions<T>,
    state: 'confirmed' | 'failed' | 'unknown',
    outcome: unknown,
    error: string | null,
  ): Promise<T> {
    const id = entry.entry_id;
    if (state === 'confirmed') {
      await this.recordOutcome(entry, 'confirmed', outcome, null);
      this.local.delete(id);
      return outcome as T;
    }
    if (state === 'failed') {
      // The caller is retrying a failed effect: record the failure, then run it again.
      await this.recordOutcome(entry, 'failed', null, error);
      this.local.delete(id);
      return this.effect(name, params, fn, opts);
    }
    // No answer came back, so nobody knows whether it happened: mark it unknown and ask its reconciler.
    const marked = await this.recordOutcome(entry, 'unknown', null, error);
    this.local.delete(id);
    this.log(`effect "${name}": the outcome is unknown (${error}); asking its reconciler`);
    const r = await this.reconcileEntry(marked);
    if (r.result === 'happened') return (r.entry.outcome ?? null) as T;
    if (r.result === 'not_happened') return this.effect(name, params, fn, opts);
    throw new OutcomeUnknown(`Outcome of "${name}" is unknown and could not be reconciled automatically; a human was asked`, { entry_id: id });
  }

  private async recordOutcome(entry: JournalEntry, state: 'confirmed' | 'failed' | 'unknown', outcome: unknown, error: string | null): Promise<JournalEntry> {
    let safe: unknown;
    try {
      safe = outcome === undefined ? null : JSON.parse(JSON.stringify(outcome));
    } catch {
      safe = { note: 'outcome was not JSON-serializable' };
    }
    const res = await this.call<{ entry: JournalEntry }>('POST', `/v1/journal/${entry.entry_id}/outcome`, { state, outcome: safe, error }, { retries: 3 });
    return res.entry;
  }

  /**
   * An HTTP call through the journal, re-sendable with the same idempotency key after a crash.
   * @example
   * ```ts
   * const res = await run.httpEffect('charge-card', { url: PAYMENTS_URL, body: { amount: 4200 }, idempotencyKey: 'order-42' });
   * ```
   */
  async httpEffect<T = unknown>(
    name: string,
    req: { url: string; method?: string; headers?: Record<string, string>; body?: unknown; idempotencyKey: string; idempotencyHeader?: string },
    opts: Omit<EffectOptions<{ status: number; body: T }>, 'effectType' | 'idempotencyKey'> = {},
  ): Promise<{ status: number; body: T }> {
    const params: HttpEffectParams = {
      url: req.url,
      method: req.method ?? 'POST',
      headers: req.headers,
      body: req.body,
      idempotency_key: req.idempotencyKey,
      idempotency_header: req.idempotencyHeader,
    };
    return this.effect<{ status: number; body: T }>(
      name,
      params,
      async () => {
        const res = await fetch(req.url, {
          method: params.method,
          headers: {
            'content-type': 'application/json',
            ...(req.headers ?? {}),
            ...(this.client.httpHeaders?.(req.url) ?? {}),
            [req.idempotencyHeader ?? 'Idempotency-Key']: req.idempotencyKey,
          },
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
        });
        const text = await res.text();
        let body: unknown = text;
        try {
          body = JSON.parse(text);
        } catch {
          /* text */
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`);
        return { status: res.status, body: body as T };
      },
      { ...opts, effectType: 'http', idempotencyKey: req.idempotencyKey },
    );
  }

  // ------------------------------------------------------------------ sandbox helpers (journaled writes)

  private abs(path: string): string {
    return path.startsWith('/') ? path : `${this.workspacePath}/${path}`;
  }

  /**
   * Read a file from the workspace (bytes, or null if missing).
   * @example
   * ```ts
   * const bytes = await run.readFile('data.csv');
   * ```
   */
  async readFile(path: string): Promise<Uint8Array | null> {
    this.assertActive();
    return this.adapter.readFile(this.sandbox.id, this.abs(path));
  }

  /**
   * Read a text file from the workspace (null if missing).
   * @example
   * ```ts
   * const text = await run.readText('notes.md');
   * ```
   */
  async readText(path: string): Promise<string | null> {
    const b = await this.readFile(path);
    return b ? new TextDecoder().decode(b) : null;
  }

  /**
   * List a workspace directory.
   * @example
   * ```ts
   * const entries = await run.listDir('src');
   * ```
   */
  async listDir(path = ''): Promise<import('@hennesey/core').DirEntry[]> {
    this.assertActive();
    return this.adapter.listDir(this.sandbox.id, this.abs(path || this.workspacePath));
  }

  /**
   * Journaled file write (effect type fs.write, reconcilable by content hash).
   * @example
   * ```ts
   * await run.writeFile('report.txt', 'quarterly numbers', { idempotencyKey: `${run.id}:report` });
   * ```
   */
  async writeFile(path: string, data: Uint8Array | string, opts: { idempotencyKey?: string; name?: string } = {}): Promise<{ path: string; sha256: string }> {
    const target = this.abs(path);
    const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
    const prev = await this.adapter.readFile(this.sandbox.id, target);
    const sha = sha256Hex(bytes);
    return this.effect(
      opts.name ?? `write ${path}`,
      { path: target, sandbox_path: target, sha256: sha, size: bytes.length, $observed: { previous_sha256: prev ? sha256Hex(prev) : null } },
      async () => {
        await this.adapter.writeFile(this.sandbox.id, target, bytes);
        return { path: target, sha256: sha };
      },
      {
        effectType: 'fs.write',
        idempotencyKey: opts.idempotencyKey,
        compensate: async () => {
          if (prev) await this.adapter.writeFile(this.sandbox.id, target, prev);
          else await this.adapter.deleteFile(this.sandbox.id, target);
        },
      },
    );
  }

  /**
   * Delete a file in the sandbox as a journaled effect.
   * @example
   * ```ts
   * await run.deleteFile('tmp.txt');
   * ```
   */
  async deleteFile(path: string, opts: { idempotencyKey?: string } = {}): Promise<void> {
    const target = this.abs(path);
    const prev = await this.adapter.readFile(this.sandbox.id, target);
    await this.effect(
      `delete ${path}`,
      { path: target, sandbox_path: target, $observed: { previous_sha256: prev ? sha256Hex(prev) : null } },
      async () => {
        await this.adapter.deleteFile(this.sandbox.id, target);
        return { path: target };
      },
      {
        effectType: 'fs.delete',
        idempotencyKey: opts.idempotencyKey,
        compensate: prev ? async () => this.adapter.writeFile(this.sandbox.id, target, prev) : undefined,
      },
    );
  }

  /**
   * Journaled command execution. Generic effects need a custom reconciler or a human after a crash.
   * @example
   * ```ts
   * const { stdout } = await run.exec('python main.py', { timeoutMs: 60_000 });
   * ```
   */
  async exec(cmd: string, opts: { cwd?: string; env?: Record<string, string>; timeoutMs?: number; idempotencyKey?: string; journal?: boolean } = {}) {
    if (opts.journal === false) {
      this.assertActive();
      return this.adapter.exec(this.sandbox.id, cmd, opts);
    }
    return this.effect(`exec: ${cmd.slice(0, 80)}`, { cmd, cwd: opts.cwd ?? null }, () => this.adapter.exec(this.sandbox.id, cmd, opts), {
      effectType: 'exec',
      idempotencyKey: opts.idempotencyKey,
    });
  }

  /**
   * A shared workspace for several agents: locks, versioned writes and a merge policy.
   * @example
   * ```ts
   * const ws = run.workspace('repo', { mergePolicy: 'three-way-text-merge' });
   * await ws.lock('src/**', 'write');
   * ```
   */
  workspace(id = 'default', opts: Partial<WorkspaceOptions> = {}): Workspace {
    return new Workspace(this, this.http, id, {
      agentId: opts.agentId ?? this.workerId,
      mergePolicy: opts.mergePolicy ?? this.client.config.workspaces[id]?.merge_policy,
      resolver: opts.resolver,
      root: opts.root ?? this.workspacePath,
    });
  }

  // ------------------------------------------------------------------ checkpoints

  /**
   * Store a portable workspace snapshot (+ optional provider snapshot ref) and the journal position.
   * @example
   * ```ts
   * await run.checkpoint('after-step-2');
   * ```
   */
  async checkpoint(label: string, opts: { portable?: boolean; providerSnapshot?: boolean } = {}): Promise<Checkpoint> {
    this.assertActive();
    let portableId: string | null = null;
    if (opts.portable !== false) {
      const snap = await this.adapter.snapshotWorkspace(this.sandbox.id, this.workspacePath);
      portableId = (await this.client.uploadSnapshot(this.id, this.sandbox, snap)).snapshot_id;
    }
    let snapshotRef = null;
    if (opts.providerSnapshot) {
      snapshotRef = await this.adapter.pause(this.sandbox.id);
      await this.adapter.resume(this.sandbox.id, snapshotRef);
    }
    const res = await this.call<{ checkpoint: Checkpoint }>('POST', '/v1/checkpoints', { run_id: this.id, label, snapshot_ref: snapshotRef, portable_snapshot_id: portableId });
    this.log(`checkpoint "${label}" at journal position ${res.checkpoint.journal_seq}`);
    return res.checkpoint;
  }

  /**
   * The newest checkpoint of this run (optionally by label).
   * @example
   * ```ts
   * const cp = await run.latestCheckpoint();
   * ```
   */
  async latestCheckpoint(): Promise<Checkpoint | null> {
    const res = await this.http.request<{ checkpoints: Checkpoint[] }>('GET', '/v1/checkpoints', { query: { run_id: this.id } });
    return res.checkpoints[0] ?? null;
  }

  /**
   * Restore the workspace to a checkpoint's portable snapshot. Workspace file effects
   * recorded after the checkpoint were rolled back by the restore, so they are marked
   * compensated (or not_happened if their outcome was unknown) and will re-run.
   * @example
   * ```ts
   * await run.restoreCheckpoint('after-step-2');
   * ```
   */
  async restoreCheckpoint(cp?: Checkpoint | null): Promise<{ checkpoint: Checkpoint; rolledBack: string[] } | null> {
    this.assertActive();
    const checkpoint = cp === undefined ? await this.latestCheckpoint() : cp;
    if (!checkpoint?.portable_snapshot_id) return null;
    const snap = await this.client.downloadSnapshot(checkpoint.portable_snapshot_id);
    await this.adapter.restoreWorkspace(this.sandbox.id, this.workspacePath, snap);
    const later = (await this.http.request<{ entries: JournalEntry[] }>('GET', '/v1/journal', { query: { run_id: this.id, since_seq: checkpoint.journal_seq } })).entries;
    const rolledBack: string[] = [];
    for (const e of later) {
      if (e.effect_type !== 'fs.write' && e.effect_type !== 'fs.delete') continue;
      if (e.state === 'confirmed') {
        await this.call('POST', `/v1/journal/${e.entry_id}/compensated`, { result: 'rolled back by checkpoint restore' });
        rolledBack.push(e.entry_id);
      } else if (e.state === 'unknown') {
        await this.call('POST', `/v1/journal/${e.entry_id}/reconcile`, { result: 'not_happened', note: `rolled back by restoring checkpoint "${checkpoint.label}"` });
        rolledBack.push(e.entry_id);
      }
    }
    this.log(`restored workspace to checkpoint "${checkpoint.label}" (${rolledBack.length} later file effect(s) rolled back)`);
    return { checkpoint, rolledBack };
  }

  // ------------------------------------------------------------------ recovery & reconciliation

  /**
   * Server side of recovery: orphaned pending entries become unknown; stale locks are released.
   * @internal
   */
  async markOrphans(): Promise<{ marked_unknown: number; unknown: JournalEntry[]; partial_writes: PartialWrite[]; checkpoint: Checkpoint | null; run: AgentRun }> {
    return this.call('POST', `/v1/runs/${this.id}/recover`, {});
  }

  /**
   * Decide one unknown entry with its reconciler; "cannot_tell" asks a human (approval request).
   * @example
   * ```ts
   * const { result } = await run.reconcileEntry(entry);
   * ```
   */
  async reconcileEntry(entry: JournalEntry): Promise<{ entry: JournalEntry; result: string; note?: string; approvalId?: string }> {
    const reconciler: Reconciler | undefined = this.client.effectDefinition(entry.name)?.reconcile ?? this.client.reconcilerFor(entry.effect_type);
    let verdict: { result: 'happened' | 'not_happened' | 'cannot_tell'; outcome?: unknown; note?: string } = { result: 'cannot_tell', note: 'no reconciler for this effect type' };
    if (reconciler) {
      try {
        verdict = normalizeOutcome(
          await reconciler(entry, { adapter: this.adapter, sandboxId: this.sandbox.id, fetch, httpHeaders: this.client.httpHeaders, fence: this.fence }),
        );
      } catch (e) {
        verdict = { result: 'cannot_tell', note: `reconciler failed: ${(e as Error).message}` };
      }
    }
    if (verdict.result !== 'cannot_tell') {
      const res = await this.call<{ entry: JournalEntry }>('POST', `/v1/journal/${entry.entry_id}/reconcile`, { result: verdict.result, outcome: verdict.outcome ?? null, note: verdict.note ?? null });
      this.log(`reconciled "${entry.name}": ${verdict.result}${verdict.note ? ` (${verdict.note})` : ''}`);
      return { entry: res.entry, result: verdict.result, note: verdict.note };
    }
    // Ask a human. Approve = "it happened", deny = "it did not happen".
    const ask = await this.call<{ required: boolean; approval: Approval | null }>('POST', '/v1/approvals', {
      run_id: this.id,
      action: `hennesey.reconcile.${entry.name}`,
      request_key: `reconcile:${entry.entry_id}`,
      context: {
        question: `Did "${entry.name}" actually happen? Approve = yes it happened; deny = no it did not.`,
        entry_id: entry.entry_id,
        params: entry.params,
        reconciler_note: verdict.note ?? null,
      },
    });
    this.log(`could not tell whether "${entry.name}" happened; asked a human (approval ${ask.approval?.approval_id})`);
    return { entry, result: 'cannot_tell', note: verdict.note, approvalId: ask.approval?.approval_id };
  }

  /**
   * Apply human answers to "did this happen?" approvals. Returns entries resolved.
   * @internal
   */
  async applyHumanReconciliations(): Promise<JournalEntry[]> {
    const approvals = (await this.http.request<{ approvals: Approval[] }>('GET', '/v1/approvals', { query: { run_id: this.id } })).approvals.filter((a) =>
      a.action.startsWith('hennesey.reconcile.'),
    );
    const resolved: JournalEntry[] = [];
    for (const a of approvals) {
      if (a.state !== 'approved' && a.state !== 'denied') continue;
      const entryId = (a.context as { entry_id?: string })?.entry_id;
      if (!entryId) continue;
      const entry = (await this.http.request<{ entry: JournalEntry }>('GET', `/v1/journal/${entryId}`)).entry;
      if (entry.state !== 'unknown') continue;
      const res = await this.call<{ entry: JournalEntry }>('POST', `/v1/journal/${entryId}/reconcile`, {
        result: a.state === 'approved' ? 'happened' : 'not_happened',
        by: 'human',
        note: `answered by ${(a.state === 'approved' ? a.approvals : a.denials).map((v) => v.user_id).join(', ')}`,
      });
      resolved.push(res.entry);
    }
    return resolved;
  }

  /**
   * Full recovery: mark orphans unknown, then reconcile every unknown entry.
   * @example
   * ```ts
   * const report = await run.recover();
   * ```
   */
  async recover(): Promise<RecoveryReport> {
    const r = await this.markOrphans();
    return this.reconcileUnknown(r.marked_unknown, r.partial_writes, r.checkpoint);
  }

  /**
   * Reconcile every entry with an unknown outcome.
   * @example
   * ```ts
   * const report = await run.reconcileUnknown();
   * ```
   */
  async reconcileUnknown(markedUnknown = 0, partialWrites: PartialWrite[] = [], checkpoint: Checkpoint | null = null): Promise<RecoveryReport> {
    await this.applyHumanReconciliations();
    const unknown = (await this.http.request<{ entries: JournalEntry[] }>('GET', '/v1/journal', { query: { run_id: this.id, state: 'unknown' } })).entries;
    const report: RecoveryReport = { markedUnknown, reconciled: [], stillUnknown: [], humanApprovals: [], partialWrites, checkpoint };
    for (const e of unknown) {
      const r = await this.reconcileEntry(e);
      if (r.result === 'cannot_tell') {
        report.stillUnknown.push(r.entry);
        if (r.approvalId) report.humanApprovals.push(r.approvalId);
      } else report.reconciled.push({ entry: r.entry, result: r.result, note: r.note });
    }
    return report;
  }

  // ------------------------------------------------------------------ compensation

  /**
   * Run declared inverses in reverse order for the scope (default: the run's pending policy scope, else everything).
   * @example
   * ```ts
   * await run.compensate({ since_checkpoint: 'before-deploy' });
   * ```
   */
  async compensate(scope?: CompensationScope): Promise<CompensationReport> {
    if (this.lost) throw this.lost;
    const plan = await this.call<{ to_compensate: JournalEntry[]; irreversible: JournalEntry[]; no_compensator: JournalEntry[]; unknown: JournalEntry[] }>(
      'POST',
      `/v1/runs/${this.id}/compensation`,
      { scope: scope ?? null },
    );
    const report: CompensationReport = { compensated: [], failed: [], irreversible: plan.irreversible, noCompensator: plan.no_compensator, unknown: plan.unknown };
    for (const entry of plan.to_compensate) {
      const fn = this.inlineCompensators.get(entry.entry_id) ?? this.client.effectDefinition(entry.name)?.compensate;
      if (!fn) {
        const error = 'No compensator registered in this worker (register it with hn.registerEffect so recovering workers have it)';
        await this.call('POST', `/v1/journal/${entry.entry_id}/compensation-failed`, { error });
        report.failed.push({ entry, error });
        continue;
      }
      try {
        await fn(entry, entry.outcome);
        const res = await this.call<{ entry: JournalEntry }>('POST', `/v1/journal/${entry.entry_id}/compensated`, {});
        report.compensated.push(res.entry);
        this.log(`compensated "${entry.name}"`);
      } catch (e) {
        if (isHenneseyError(e, 'LeaseLost')) throw e;
        await this.call('POST', `/v1/journal/${entry.entry_id}/compensation-failed`, { error: (e as Error).message }).catch(() => undefined);
        report.failed.push({ entry, error: (e as Error).message });
      }
    }
    for (const e of plan.irreversible) this.log(`WARNING: "${e.name}" is irreversible and was NOT undone`);
    await this.call('POST', `/v1/runs/${this.id}/compensation/done`, {
      compensated: report.compensated.map((e) => e.entry_id),
      failed: report.failed.map((f) => f.entry.entry_id),
      irreversible: report.irreversible.map((e) => e.entry_id),
    });
    return report;
  }

  // ------------------------------------------------------------------ human authority

  /**
   * Durably pause until the action is approved. The wait survives worker death: a new
   * worker calling requireApproval with the same action/requestKey resumes the same wait.
   * Denied/expired: the policy's compensation scope runs and ApprovalDenied/ApprovalExpired is thrown.
   * @example
   * ```ts
   * await run.requireApproval('deploy.production', { version: '1.4.2' });
   * ```
   */
  async requireApproval(action: string, context?: unknown, opts: RequireApprovalOptions = {}): Promise<ApprovalGrant> {
    const handle = await this.requestApproval(action, context, { ...opts, watch: false });
    if (!handle.required) return { required: false, approvalId: null, approval: null };
    return handle.wait();
  }

  /**
   * Non-blocking variant: returns immediately; with `watch` (default) a denial triggers compensation in the background.
   * @example
   * ```ts
   * const approval = await run.requestApproval('deploy.production', { version });
   * await approval.wait();
   * ```
   */
  async requestApproval(action: string, context?: unknown, opts: RequireApprovalOptions & { watch?: boolean } = {}): Promise<ApprovalHandle> {
    this.assertActive();
    const res = await this.call<{ required: boolean; approval: Approval | null; existing: boolean }>('POST', '/v1/approvals', {
      run_id: this.id,
      action,
      context: context ?? null,
      request_key: opts.requestKey ?? null,
    });
    const handle = new ApprovalHandle(this, this.http, res.required ? res.approval : null, opts);
    if (res.required && opts.watch !== false) handle.watchInBackground();
    return handle;
  }

  /** @internal Called when an approval is denied/expired/revoked. */
  async onPolicyHalt(approval: Approval, compensate: boolean): Promise<CompensationReport | null> {
    const err =
      approval.state === 'expired'
        ? new ApprovalExpired(`Approval for ${approval.action} expired`, { approval_id: approval.approval_id })
        : new AuthorityRevoked(`Run halted by policy: approval for ${approval.action} was ${approval.state}`, { approval_id: approval.approval_id });
    this.markHalted(err);
    // Let effects already in flight finish and record their outcomes first, so they are compensated too.
    if (this.inflight.size) await Promise.race([Promise.allSettled([...this.inflight]), sleep(30_000)]);
    if (!compensate || this.lost) return null;
    const view = await this.http.request<{ run: AgentRun }>('GET', `/v1/runs/${this.id}`);
    if (view.run.compensation_status !== 'pending') return null;
    return this.compensate(view.run.compensation_scope ?? undefined);
  }

  // ------------------------------------------------------------------ failover & health

  /**
   * Move this run to a fresh sandbox (optionally on another provider) and restore the
   * latest checkpoint's portable snapshot there. Process/browser state is NOT carried
   * across providers; on the same provider a provider-native snapshot is tried best-effort.
   * @example
   * ```ts
   * const r = await run.failover({ reason: 'provider outage' });
   * ```
   */
  async failover(opts: { adapter?: SandboxAdapter; reason?: string } = {}): Promise<FailoverResult> {
    this.assertActive();
    const candidates = [opts.adapter, ...this.client.failoverAdapters(this.adapter)].filter(Boolean) as SandboxAdapter[];
    if (candidates.length === 0) candidates.push(this.adapter);
    let target: SandboxAdapter | null = null;
    let fresh: SandboxHandle | null = null;
    const errors: string[] = [];
    for (const a of candidates) {
      try {
        fresh = await a.create({ workspacePath: this.client.workspacePathFor(a.provider) });
        target = a;
        break;
      } catch (e) {
        errors.push(`${a.provider}: ${(e as Error).message}`);
      }
    }
    if (!target || !fresh) throw new ProviderUnavailable(`Failover failed: no provider could create a sandbox (${errors.join('; ')})`);
    const from = { sandboxId: this.sandbox.id, provider: this.adapter.provider };
    await this.beating; // let an in-flight heartbeat finish so the failover uses the latest lease version
    const res = await this.call<{ lease: SandboxLease }>('POST', `/v1/leases/${this.lease.lease_id}/failover`, {
      worker_id: this.workerId,
      version: this.lease.version,
      sandbox_id: fresh.id,
      provider: target.provider,
      reason: opts.reason ?? 'sandbox unavailable',
    });
    const sameProvider = target.provider === this.adapter.provider;
    this.lease = res.lease;
    this.adapter = target;
    this.sandbox = fresh;
    const cp = await this.latestCheckpoint();
    if (sameProvider && cp?.snapshot_ref) {
      await target.resume(fresh.id, cp.snapshot_ref).catch((e) => this.log(`provider-native restore skipped: ${(e as Error).message}`));
    }
    const restored = await this.restoreCheckpoint(cp);
    const result: FailoverResult = { from, to: { sandboxId: fresh.id, provider: target.provider }, restoredFrom: restored?.checkpoint ?? null };
    this.log(`failed over from ${from.provider}/${from.sandboxId} to ${target.provider}/${fresh.id}`);
    this.events.emit('failover', result);
    return result;
  }

  /**
   * Ping adapter.isAlive periodically; after N consecutive failures, fail over (unless auto=false).
   * @example
   * ```ts
   * run.startHealthMonitor({ intervalMs: 5000, failuresBeforeFailover: 2 });
   * ```
   */
  startHealthMonitor(o: { intervalMs?: number; failuresBeforeFailover?: number; auto?: boolean } = {}): void {
    const interval = o.intervalMs ?? this.client.config.failover.health_check_interval_ms;
    const threshold = o.failuresBeforeFailover ?? this.client.config.failover.failures_before_failover;
    let failures = 0;
    const tick = () => {
      this.healthTimer = setTimeout(async () => {
        if (this.lost || this.ended || this.frozen) return;
        let alive: boolean;
        try {
          alive = await this.adapter.isAlive(this.sandbox.id);
        } catch {
          alive = false;
        }
        failures = alive ? 0 : failures + 1;
        if (failures >= threshold) {
          this.events.emit('sandboxDead', { sandboxId: this.sandbox.id, consecutiveFailures: failures });
          if (o.auto !== false) {
            try {
              await this.failover({ reason: `health check failed ${failures} times` });
              failures = 0;
            } catch (e) {
              this.log(`automatic failover failed: ${(e as Error).message}`);
            }
          }
        }
        if (!this.lost && !this.ended) tick();
      }, interval);
      this.healthTimer.unref?.();
    };
    tick();
  }

  /**
   * Stop the health monitor.
   * @example
   * ```ts
   * run.stopHealthMonitor();
   * ```
   */
  stopHealthMonitor(): void {
    if (this.healthTimer) clearTimeout(this.healthTimer);
    this.healthTimer = null;
  }

  // ------------------------------------------------------------------ lifecycle

  /**
   * Planned handoff to another worker, which must call hn.claimTransfer / resumeRun.
   * @example
   * ```ts
   * await run.transfer('worker-b');
   * ```
   */
  async transfer(targetWorkerId: string): Promise<SandboxLease> {
    this.assertActive();
    const res = await this.call<{ lease: SandboxLease }>('POST', `/v1/leases/${this.lease.lease_id}/transfer`, {
      worker_id: this.workerId,
      version: this.lease.version,
      target_worker_id: targetWorkerId,
    });
    this.lease = res.lease;
    this.ended = true;
    this.stopTimers();
    return res.lease;
  }

  /**
   * Release the lease without completing the run.
   * @example
   * ```ts
   * await run.release();
   * ```
   */
  async release(reason?: string): Promise<void> {
    this.stopTimers();
    if (this.lost || this.ended) return;
    await this.beating;
    await this.call('POST', `/v1/leases/${this.lease.lease_id}/release`, { worker_id: this.workerId, version: this.lease.version, reason: reason ?? null });
    this.ended = true;
  }

  /**
   * Mark the run completed (or failed) and release the lease.
   * @example
   * ```ts
   * await run.complete(); // or run.complete('failed')
   * ```
   */
  async complete(status: 'completed' | 'failed' = 'completed'): Promise<void> {
    this.assertActive();
    await this.call('POST', `/v1/runs/${this.id}/complete`, { status });
    await this.release(`run ${status}`);
  }

  /**
   * Stop background timers without releasing (the lease will expire).
   * @example
   * ```ts
   * run.stop();
   * ```
   */
  stop(): void {
    this.ended = true;
    this.stopTimers();
  }
}

/** Handle on a pending approval. */
export class ApprovalHandle {
  readonly required: boolean;
  private watching = false;
  private final: Promise<ApprovalGrant> | null = null;

  constructor(
    private run: Run,
    private http: HttpClient,
    public approval: Approval | null,
    private opts: RequireApprovalOptions,
  ) {
    this.required = approval !== null;
  }

  /**
   * The run id.
   * @example
   * ```ts
   * console.log(run.id);
   * ```
   */
  get id(): string | null {
    return this.approval?.approval_id ?? null;
  }

  /**
   * The approval status of a requested approval.
   * @example
   * ```ts
   * const state = await approval.status();
   * ```
   */
  async status(): Promise<Approval | null> {
    if (!this.approval) return null;
    this.approval = (await this.http.request<{ approval: Approval }>('GET', `/v1/approvals/${this.approval.approval_id}`)).approval;
    return this.approval;
  }

  /**
   * Wait until approved (returns) or denied/expired/revoked (compensates per policy, then throws).
   * @example
   * ```ts
   * const grant = await approval.wait();
   * ```
   */
  wait(): Promise<ApprovalGrant> {
    if (!this.approval) return Promise.resolve({ required: false, approvalId: null, approval: null });
    this.final ??= this.loop();
    return this.final;
  }

  /**
   * Keep watching the approval and halt the run if it is denied while work continues.
   * @example
   * ```ts
   * approval.watchInBackground();
   * ```
   */
  watchInBackground(): void {
    if (this.watching) return;
    this.watching = true;
    this.wait().catch(() => undefined);
  }

  private async loop(): Promise<ApprovalGrant> {
    const poll = this.opts.pollIntervalMs ?? 1000;
    const deadline = this.opts.timeoutMs ? Date.now() + this.opts.timeoutMs : Infinity;
    for (;;) {
      if (this.run.isLost) throw new LeaseLost('Lease lost while waiting for approval');
      const a = await this.status();
      if (!a) throw new ValidationError('approval vanished');
      if (a.state === 'approved') {
        this.run.events.emit('approvalResolved', a);
        return { required: true, approvalId: a.approval_id, approval: a };
      }
      if (a.state !== 'pending') {
        this.run.events.emit('approvalResolved', a);
        await this.run.onPolicyHalt(a, this.opts.compensateOnDeny !== false);
        if (a.state === 'expired') throw new ApprovalExpired(`Approval for ${a.action} expired`, { approval_id: a.approval_id });
        if (a.state === 'revoked') throw new AuthorityRevoked(`Approval for ${a.action} was revoked`, { approval_id: a.approval_id });
        throw new ApprovalDenied(`Approval for ${a.action} was denied${a.denials[0]?.reason ? `: ${a.denials[0].reason}` : ''}`, {
          approval_id: a.approval_id,
          denied_by: a.denials.map((d) => d.user_id),
        });
      }
      if (Date.now() > deadline) throw new ApprovalExpired(`Gave up waiting for approval of ${a.action} (still pending)`, { approval_id: a.approval_id, still_pending: true });
      await sleep(poll);
    }
  }
}

export type { PortableSnapshot };
