/**
 * Workspace conflict layer: resource locks (globs, read/write), optimistic versioning
 * of files (content hash + version), and a pluggable merge policy per workspace.
 */
import {
  isHenneseyError,
  normalizePath,
  ResourceLocked,
  sha256Hex,
  threeWayMerge,
  WriteConflict,
  type FileVersion,
  type LockMode,
  type MergePolicy,
  type PartialWrite,
  type ResourceLock,
  type Workspace as WorkspaceRecord,
} from '@hennesey/core';
import type { HttpClient } from './http.js';
import type { Run } from './run.js';

export interface MergeInput {
  path: string;
  base: string;
  ours: string;
  theirs: string;
  baseVersion: number;
  currentVersion: number;
}

/** Return merged content, or null to give up (WriteConflict is thrown). */
export type MergeResolver = (input: MergeInput) => Promise<string | null> | string | null;

export interface WorkspaceOptions {
  agentId: string;
  mergePolicy?: MergePolicy;
  resolver?: MergeResolver;
  root: string;
}

export interface LockHandle {
  lock: ResourceLock;
  /**
   * Release this lock.
   * @example
   * ```ts
   * await lock.release();
   * ```
   */
  release(): Promise<void>;
}

export interface WriteResult {
  path: string;
  version: number;
  sha256: string;
  merged: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const dec = new TextDecoder();

export class Workspace {
  private policyCache: MergePolicy | null = null;
  private readVersions = new Map<string, number>();
  private ensured = false;

  constructor(
    private run: Run,
    private http: HttpClient,
    readonly id: string,
    private o: WorkspaceOptions,
  ) {}

  /**
   * The agent id this workspace handle writes as.
   * @example
   * ```ts
   * console.log(ws.agentId);
   * ```
   */
  get agentId(): string {
    return this.o.agentId;
  }

  private sandboxPath(rel: string): string {
    return `${this.o.root.replace(/\/+$/, '')}/${normalizePath(rel)}`;
  }

  /**
   * Create the workspace if it does not exist (with this handle's merge policy).
   * @example
   * ```ts
   * await ws.ensure();
   * ```
   */
  async ensure(): Promise<WorkspaceRecord> {
    if (this.o.mergePolicy || !this.ensured) {
      let rec: WorkspaceRecord;
      if (this.o.mergePolicy) {
        rec = (
          await this.http.request<{ workspace: WorkspaceRecord }>('PUT', `/v1/workspaces/${encodeURIComponent(this.id)}`, {
            body: { merge_policy: this.o.mergePolicy, sandbox_id: this.run.sandbox.id, root: this.o.root },
          })
        ).workspace;
      } else {
        try {
          rec = (await this.http.request<{ workspace: WorkspaceRecord }>('GET', `/v1/workspaces/${encodeURIComponent(this.id)}`)).workspace;
        } catch (e) {
          if (!isHenneseyError(e, 'NotFound')) throw e;
          rec = (
            await this.http.request<{ workspace: WorkspaceRecord }>('PUT', `/v1/workspaces/${encodeURIComponent(this.id)}`, {
              body: { merge_policy: 'block-and-notify', sandbox_id: this.run.sandbox.id, root: this.o.root },
            })
          ).workspace;
        }
      }
      this.policyCache = rec.merge_policy;
      this.ensured = true;
      this.o.mergePolicy = undefined;
      return rec;
    }
    return { workspace_id: this.id, merge_policy: this.policyCache!, sandbox_id: this.run.sandbox.id, root: this.o.root, created_at: '' };
  }

  /**
   * Change the merge policy.
   * @example
   * ```ts
   * await ws.policy('last-write-wins');
   * ```
   */
  async policy(): Promise<MergePolicy> {
    if (!this.policyCache) await this.ensure();
    return this.policyCache!;
  }

  /**
   * Lease a path or glob. Write locks are exclusive; overlapping globs conflict.
   * @example
   * ```ts
   * const lock = await ws.lock('src/billing/**', 'write');
   * ```
   */
  async lock(pattern: string, mode: LockMode = 'write', o: { waitMs?: number; pollMs?: number } = {}): Promise<LockHandle> {
    await this.ensure();
    const deadline = Date.now() + (o.waitMs ?? 0);
    for (;;) {
      try {
        const res = await this.run.call<{ lock: ResourceLock }>('POST', `/v1/workspaces/${encodeURIComponent(this.id)}/locks`, { agent_id: this.agentId, pattern, mode });
        const lock = res.lock;
        return {
          lock,
          release: async () => {
            await this.http.request('POST', `/v1/workspaces/${encodeURIComponent(this.id)}/locks/${lock.lock_id}/release`, { body: { agent_id: this.agentId } });
          },
        };
      } catch (e) {
        if (!(e instanceof ResourceLocked) || Date.now() >= deadline) throw e;
        await sleep(o.pollMs ?? 200);
      }
    }
  }

  /**
   * Current locks and partial writes left by dead lock owners.
   * @example
   * ```ts
   * const { locks, partial_writes } = await ws.locks();
   * ```
   */
  async locks(): Promise<{ locks: ResourceLock[]; partial_writes: PartialWrite[] }> {
    return this.http.request('GET', `/v1/workspaces/${encodeURIComponent(this.id)}/locks`);
  }

  /**
   * Release locks of dead owners now; returns the partial-writes report.
   * @example
   * ```ts
   * await ws.cleanup();
   * ```
   */
  async cleanup(): Promise<PartialWrite[]> {
    return (await this.http.request<{ partial_writes: PartialWrite[] }>('POST', `/v1/workspaces/${encodeURIComponent(this.id)}/cleanup`, { body: {} })).partial_writes;
  }

  /**
   * The current version of a file.
   * @example
   * ```ts
   * const v = await ws.version('README.md');
   * ```
   */
  async version(path: string): Promise<FileVersion | null> {
    return (await this.http.request<{ file: FileVersion | null }>('GET', `/v1/workspaces/${encodeURIComponent(this.id)}/files`, { query: { path: normalizePath(path) } })).file;
  }

  /**
   * Read a file's content (from the sandbox) and its version (from the control plane).
   * @example
   * ```ts
   * const text = await ws.read('README.md');
   * ```
   */
  async read(path: string): Promise<{ content: string | null; version: number; sha256: string | null }> {
    this.run.assertActive();
    const [data, v] = await Promise.all([this.run.adapter.readFile(this.run.sandbox.id, this.sandboxPath(path)), this.version(path)]);
    const version = v?.version ?? 0;
    this.readVersions.set(normalizePath(path), version);
    return { content: data ? dec.decode(data) : null, version, sha256: data ? sha256Hex(data) : null };
  }

  private async storedContent(path: string, version: number): Promise<string | null> {
    if (version === 0) return '';
    try {
      const r = await this.http.request<{ content: string | null }>('GET', `/v1/workspaces/${encodeURIComponent(this.id)}/files/content`, {
        query: { path: normalizePath(path), version },
      });
      return r.content;
    } catch {
      return null;
    }
  }

  /**
   * Write `content` only if the file is still at `baseVersion` (default: the version you
   * last read through this handle, or 0 for a new file). On conflict the workspace merge
   * policy applies: last-write-wins | block-and-notify (default) | three-way-text-merge | custom.
   * @example
   * ```ts
   * await ws.write('README.md', updated);
   * ```
   */
  async write(path: string, content: string, baseVersion?: number | null, o: { maxMergeAttempts?: number } = {}): Promise<WriteResult> {
    const rel = normalizePath(path);
    const policy = await this.policy();
    let base = baseVersion ?? this.readVersions.get(rel) ?? 0;
    let ours = content;
    let merged = false;
    const attempts = o.maxMergeAttempts ?? 3;
    for (let i = 0; ; i++) {
      try {
        const r = await this.commitAndWrite(rel, ours, base, policy === 'last-write-wins');
        this.readVersions.set(rel, r.version);
        return { ...r, merged };
      } catch (e) {
        if (!(e instanceof WriteConflict)) throw e;
        const currentVersion = Number(e.details.current_version ?? 0);
        if (policy === 'block-and-notify' || i >= attempts) {
          const other = e.details.updated_by as string | null;
          if (other && other !== this.agentId) {
            await this.http
              .request('POST', '/v1/messages', {
                body: {
                  to: other,
                  from: this.agentId,
                  run_id: this.run.id,
                  body: { type: 'write_conflict', workspace_id: this.id, path: rel, base_version: base, current_version: currentVersion, from_agent: this.agentId },
                },
              })
              .catch(() => undefined);
          }
          throw e;
        }
        const [baseText, theirs] = await Promise.all([this.storedContent(rel, base), this.storedContent(rel, currentVersion)]);
        const theirsText = theirs ?? dec.decode((await this.run.adapter.readFile(this.run.sandbox.id, this.sandboxPath(rel))) ?? new Uint8Array());
        if (policy === 'three-way-text-merge') {
          if (baseText === null) throw new WriteConflict(`${rel}: cannot three-way merge, base version ${base} content is not stored`, { ...e.details });
          const m = threeWayMerge(baseText, ours, theirsText);
          if (!m.clean) throw new WriteConflict(`${rel}: three-way merge has ${m.conflicts} conflict(s)`, { ...e.details, merged_with_conflicts: m.content, conflicts: m.conflicts });
          ours = m.content;
        } else if (policy === 'custom') {
          if (!this.o.resolver) throw new WriteConflict(`${rel}: merge policy is "custom" but no resolver was given to run.workspace()`, { ...e.details });
          const resolved = await this.o.resolver({ path: rel, base: baseText ?? '', ours, theirs: theirsText, baseVersion: base, currentVersion });
          if (resolved === null) throw e;
          ours = resolved;
        }
        base = currentVersion;
        merged = true;
      }
    }
  }

  private async commitAndWrite(rel: string, content: string, base: number, force: boolean): Promise<Omit<WriteResult, 'merged'>> {
    const target = this.sandboxPath(rel);
    const bytes = new TextEncoder().encode(content);
    const sha = sha256Hex(bytes);
    const prev = await this.run.adapter.readFile(this.run.sandbox.id, target);
    return this.run.effect(
      `workspace write ${rel}`,
      { workspace_id: this.id, path: rel, sandbox_path: target, sha256: sha, base_version: base, $observed: { previous_sha256: prev ? sha256Hex(prev) : null } },
      async () => {
        const commit = await this.run.call<{ file: FileVersion }>('POST', `/v1/workspaces/${encodeURIComponent(this.id)}/files`, {
          path: rel,
          base_version: base,
          content_hash: sha,
          content,
          agent_id: this.agentId,
          force,
        });
        await this.run.adapter.writeFile(this.run.sandbox.id, target, bytes);
        return { path: rel, version: commit.file.version, sha256: sha };
      },
      { effectType: 'fs.write' },
    );
  }
}
