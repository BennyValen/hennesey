/**
 * E2B adapter, written against the E2B JS SDK v2.64.0 reference (docs.e2b.dev, read 2026-11-23):
 *   Sandbox.create(template?, opts) -> sandbox.sandboxId
 *   Sandbox.connect(id)             -> resumes a paused sandbox
 *   sandbox.pause()                 -> Promise<boolean>; the paused sandbox id is the snapshot handle
 *   sandbox.isRunning(), sandbox.kill()
 *   sandbox.commands.run(cmd, { cwd, envs, timeoutMs, background }), commands.list() -> [{ pid, ... }]
 *   sandbox.files.read(path, { format: 'bytes' }), files.write, files.list -> [{ name, path, type, size }],
 *   files.remove, files.exists
 * Requires the optional peer dependency `e2b` and an E2B_API_KEY.
 * Items marked UNVERIFIED were not confirmed by the docs and are listed in PROGRESS.md.
 */
import {
  ProviderUnavailable,
  type CreateSandboxOptions,
  type DirEntry,
  type ExecOptions,
  type ExecResult,
  type PortableSnapshot,
  type ProcessManifest,
  type SandboxAdapter,
  type SandboxHandle,
  type SnapshotRef,
} from '@hennesey/core';
import { restoreViaShell, snapshotViaShell, toBytes } from './portable.js';

 
type E2BSandbox = any;

export interface E2BAdapterOptions {
  apiKey?: string;
  /** Template name or id. Default: E2B's base template. */
  template?: string;
  /** Sandbox lifetime in ms (E2B caps this by plan). */
  timeoutMs?: number;
  /** Inject the SDK module (tests); default: dynamic import('e2b'). */
  sdk?: { Sandbox: any };
}

export class E2BAdapter implements SandboxAdapter {
  readonly provider = 'e2b' as const;
  private cache = new Map<string, E2BSandbox>();
  private sdkPromise: Promise<{ Sandbox: any }> | null = null;

  constructor(private o: E2BAdapterOptions = {}) {}

  private async sdk(): Promise<{ Sandbox: any }> {
    if (this.o.sdk) return this.o.sdk;
    this.sdkPromise ??= (import('e2b' as string) as Promise<{ Sandbox: any }>).catch(() => {
      throw new ProviderUnavailable('The E2B adapter needs the "e2b" package: run `pnpm add e2b` (or npm i e2b)');
    });
    return this.sdkPromise;
  }

  private opts() {
    const apiKey = this.o.apiKey ?? process.env.E2B_API_KEY;
    return apiKey ? { apiKey } : {}; // UNVERIFIED: apiKey option name (docs confirm only E2B_API_KEY env usage)
  }

  private async box(id: string): Promise<E2BSandbox> {
    const hit = this.cache.get(id);
    if (hit) return hit;
    const { Sandbox } = await this.sdk();
    try {
      const sbx = await Sandbox.connect(id, this.opts());
      this.cache.set(id, sbx);
      return sbx;
    } catch (e) {
      throw new ProviderUnavailable(`E2B: cannot connect to sandbox ${id}: ${(e as Error).message}`);
    }
  }

  async create(opts: CreateSandboxOptions = {}): Promise<SandboxHandle> {
    const { Sandbox } = await this.sdk();
    // Tagged so `hennesey doctor --cleanup` can find sandboxes Hennesey created. UNVERIFIED: envs/metadata option names.
    const createOpts = { ...this.opts(), timeoutMs: opts.timeoutMs ?? this.o.timeoutMs, envs: opts.env, metadata: { ...opts.metadata, 'created-by': 'hennesey' } };
    const template = opts.template ?? this.o.template;
    const sbx = template ? await Sandbox.create(template, createOpts) : await Sandbox.create(createOpts);
    const id: string = sbx.sandboxId;
    this.cache.set(id, sbx);
    const workspacePath = opts.workspacePath ?? '/home/user/workspace';
    await sbx.files.makeDir(workspacePath).catch(() => undefined);
    return { id, provider: 'e2b', workspacePath };
  }

  /** E2B snapshots the whole VM on pause; the sandbox id itself is the resume handle. */
  async pause(id: string): Promise<SnapshotRef> {
    const sbx = await this.box(id);
    await sbx.pause();
    this.cache.delete(id);
    return { provider: 'e2b', ref: id, created_at: new Date().toISOString(), sandbox_id: id };
  }

  async resume(id: string, snap: SnapshotRef): Promise<void> {
    const { Sandbox } = await this.sdk();
    const sbx = await Sandbox.connect(snap.ref ?? id, this.opts()); // connect() resumes paused sandboxes
    this.cache.set(id, sbx);
  }

  async getState(id: string): Promise<ProcessManifest> {
    const sbx = await this.box(id);
    const procs: Array<{ pid: number }> = await sbx.commands.list();
    return { open_files: [], running_pids: procs.map((p) => p.pid), browser_sessions: [] };
  }

  async isAlive(id: string): Promise<boolean> {
    try {
      const sbx = await this.box(id);
      return Boolean(await sbx.isRunning());
    } catch {
      return false;
    }
  }

  async exec(id: string, cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const sbx = await this.box(id);
    const runOpts = { cwd: opts.cwd, envs: opts.env, timeoutMs: opts.timeoutMs, background: opts.background };
    try {
      const r = await sbx.commands.run(cmd, runOpts);
      if (opts.background) return { exitCode: 0, stdout: String(r?.pid ?? ''), stderr: '', pid: r?.pid };
      // UNVERIFIED: CommandResult field names (exitCode/stdout/stderr) are not spelled out in the reference.
      return { exitCode: r.exitCode ?? 0, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    } catch (e) {
      // UNVERIFIED: non-zero exits are assumed to throw an error carrying exitCode/stdout/stderr.
      const err = e as { exitCode?: number; stdout?: string; stderr?: string; message?: string };
      if (typeof err.exitCode === 'number') return { exitCode: err.exitCode, stdout: err.stdout ?? '', stderr: err.stderr ?? '' };
      throw new ProviderUnavailable(`E2B exec failed: ${err.message}`);
    }
  }

  async readFile(id: string, path: string): Promise<Uint8Array | null> {
    const sbx = await this.box(id);
    if (!(await sbx.files.exists(path))) return null;
    const data = await sbx.files.read(path, { format: 'bytes' });
    return new Uint8Array(data);
  }

  async writeFile(id: string, path: string, data: Uint8Array | string): Promise<void> {
    const sbx = await this.box(id);
    await sbx.files.write(path, toBytes(data));
  }

  async deleteFile(id: string, path: string): Promise<void> {
    const sbx = await this.box(id);
    if (await sbx.files.exists(path)) await sbx.files.remove(path);
  }

  async listDir(id: string, path: string): Promise<DirEntry[]> {
    const sbx = await this.box(id);
    if (!(await sbx.files.exists(path))) return [];
    const entries: Array<{ name: string; path: string; type?: string; size?: number }> = await sbx.files.list(path);
    return entries
      .filter((e) => e.type === 'file' || e.type === 'dir')
      .map((e) => ({ name: e.name, path: e.path, type: e.type as 'file' | 'dir', size: e.size }));
  }

  async snapshotWorkspace(id: string, path: string): Promise<PortableSnapshot> {
    // The sandbox builds the archive itself (one command + one download); falls back to file-by-file.
    return snapshotViaShell(this, id, path, { provider: 'e2b', sandbox_id: id });
  }

  async restoreWorkspace(id: string, path: string, snap: PortableSnapshot): Promise<void> {
    await restoreViaShell(this, id, path, snap);
  }

  /** UNVERIFIED: Sandbox.list paginator with a metadata query (docs confirm list + state filter only). */
  async listSandboxes(): Promise<import('@hennesey/core').ListedSandbox[]> {
    const { Sandbox } = await this.sdk();
    const pager = Sandbox.list({ ...this.opts(), query: { metadata: { 'created-by': 'hennesey' } } });
    const out: import('@hennesey/core').ListedSandbox[] = [];
    while (pager.hasNext) {
      for (const s of (await pager.nextItems()) as Array<{ sandboxId: string; startedAt?: Date; state?: string; metadata?: Record<string, string> }>) {
        if (s.metadata && s.metadata['created-by'] !== 'hennesey') continue;
        out.push({ id: s.sandboxId, provider: 'e2b', createdAt: s.startedAt ? new Date(s.startedAt).toISOString() : null, state: s.state ?? null });
      }
    }
    return out;
  }

  async destroy(id: string): Promise<void> {
    const { Sandbox } = await this.sdk();
    this.cache.delete(id);
    // Idempotent: a sandbox that is already gone counts as destroyed (verified: kill() returns false then).
    await Sandbox.kill(id, this.opts());
  }
}
