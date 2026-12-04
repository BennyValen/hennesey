/**
 * Daytona adapter, written against the official SDK `@daytonaio/sdk` 0.231 (type definitions read
 * 2026-11-24) and verified live with the shared contract suite and the real-provider scenarios.
 *   new Daytona({ apiKey }).create({ labels, envVars }) -> Sandbox { id, state, labels, createdAt }
 *   daytona.get(id), daytona.list({ labels }) (async iterator), sandbox.delete()
 *   sandbox.process.executeCommand(cmd, cwd?, env?, timeoutSec?) -> { exitCode, result }
 *   sandbox.fs.uploadFile(Buffer, path), downloadFile(path) -> Buffer, listFiles(path), deleteFile, createFolder
 *   sandbox.stop() / sandbox.start(): Daytona keeps the filesystem of a stopped sandbox (native pause/resume)
 * Requires the optional peer dependency `@daytonaio/sdk` and DAYTONA_API_KEY.
 */
import {
  ProviderUnavailable,
  type CreateSandboxOptions,
  type DirEntry,
  type ExecOptions,
  type ExecResult,
  type ListedSandbox,
  type PortableSnapshot,
  type ProcessManifest,
  type SandboxAdapter,
  type SandboxHandle,
  type SnapshotRef,
} from '@hennesey/core';
import { restoreViaShell, shq, snapshotViaShell, toBytes } from './portable.js';

type DaytonaClient = any;
type DaytonaSandbox = any;

export interface DaytonaAdapterOptions {
  apiKey?: string;
  apiUrl?: string;
  /** Inject the SDK module (tests); default: dynamic import('@daytonaio/sdk'). */
  sdk?: { Daytona: any };
}

const LABEL = { 'created-by': 'hennesey' };

export class DaytonaAdapter implements SandboxAdapter {
  readonly provider = 'daytona' as const;
  private client: Promise<DaytonaClient> | null = null;
  private cache = new Map<string, DaytonaSandbox>();

  constructor(readonly options: DaytonaAdapterOptions = {}) {}

  private async daytona(): Promise<DaytonaClient> {
    this.client ??= (async () => {
      const apiKey = this.options.apiKey ?? process.env.DAYTONA_API_KEY;
      if (!apiKey) throw new ProviderUnavailable('The Daytona adapter needs DAYTONA_API_KEY (create one at https://app.daytona.io -> API Keys)');
      const mod = this.options.sdk ?? ((await import('@daytonaio/sdk' as string).catch(() => {
        throw new ProviderUnavailable('The Daytona adapter needs the "@daytonaio/sdk" package: run `pnpm add @daytonaio/sdk` (or npm i @daytonaio/sdk)');
      })) as { Daytona: any });
      return new mod.Daytona({ apiKey, ...(this.options.apiUrl ?? process.env.DAYTONA_API_URL ? { apiUrl: this.options.apiUrl ?? process.env.DAYTONA_API_URL } : {}) });
    })();
    return this.client;
  }

  private async box(id: string): Promise<DaytonaSandbox> {
    const hit = this.cache.get(id);
    if (hit) return hit;
    try {
      const sbx = await (await this.daytona()).get(id);
      this.cache.set(id, sbx);
      return sbx;
    } catch (e) {
      throw new ProviderUnavailable(`Daytona: cannot reach sandbox ${id}: ${(e as Error).message}`);
    }
  }

  async create(opts: CreateSandboxOptions = {}): Promise<SandboxHandle> {
    const sbx = await (await this.daytona()).create({ labels: { ...LABEL, ...(opts.metadata as Record<string, string> | undefined) }, envVars: opts.env });
    this.cache.set(sbx.id, sbx);
    const workspacePath = opts.workspacePath ?? '/home/daytona/workspace';
    await this.exec(sbx.id, `mkdir -p ${shq(workspacePath)}`);
    return { id: sbx.id, provider: 'daytona', workspacePath };
  }

  /** Daytona keeps a stopped sandbox's filesystem; the sandbox id is the resume handle. */
  async pause(id: string): Promise<SnapshotRef> {
    await (await this.box(id)).stop();
    return { provider: 'daytona', ref: id, created_at: new Date().toISOString(), sandbox_id: id };
  }

  async resume(id: string, snap: SnapshotRef): Promise<void> {
    await (await this.box(snap.ref ?? id)).start();
  }

  async getState(id: string): Promise<ProcessManifest> {
    const r = await this.exec(id, 'ps -eo pid= 2>/dev/null || true');
    return { open_files: [], running_pids: r.stdout.split(/\s+/).filter((x) => /^\d+$/.test(x)).map(Number), browser_sessions: [] };
  }

  async isAlive(id: string): Promise<boolean> {
    try {
      const sbx = await (await this.daytona()).get(id);
      this.cache.set(id, sbx);
      return sbx.state === 'started';
    } catch {
      return false;
    }
  }

  async exec(id: string, cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const sbx = await this.box(id);
    // executeCommand returns stdout and stderr together in `result`; we split nothing and report it as stdout.
    const script = opts.background ? `nohup sh -c ${shq(cmd)} >/dev/null 2>&1 & echo $!` : cmd;
    const timeoutSec = opts.timeoutMs ? Math.ceil(opts.timeoutMs / 1000) : undefined;
    const r = await sbx.process.executeCommand(`sh -c ${shq(script)}`, opts.cwd, opts.env, timeoutSec);
    const stdout = String(r.result ?? '');
    const pid = opts.background ? Number(stdout.trim()) : undefined;
    return { exitCode: Number(r.exitCode ?? 0), stdout, stderr: '', ...(pid ? { pid } : {}) };
  }

  async readFile(id: string, path: string): Promise<Uint8Array | null> {
    const sbx = await this.box(id);
    const exists = await this.exec(id, `test -f ${shq(path)} && echo yes || echo no`);
    if (exists.stdout.trim() !== 'yes') return null;
    return new Uint8Array(await sbx.fs.downloadFile(path));
  }

  async writeFile(id: string, path: string, data: Uint8Array | string): Promise<void> {
    const sbx = await this.box(id);
    const dir = path.replace(/\/[^/]*$/, '');
    if (dir) await this.exec(id, `mkdir -p ${shq(dir)}`);
    await sbx.fs.uploadFile(Buffer.from(toBytes(data)), path);
  }

  async deleteFile(id: string, path: string): Promise<void> {
    await this.exec(id, `rm -f ${shq(path)}`);
  }

  async listDir(id: string, path: string): Promise<DirEntry[]> {
    const sbx = await this.box(id);
    let entries: Array<{ name: string; isDir?: boolean; size?: number }>;
    try {
      entries = await sbx.fs.listFiles(path);
    } catch {
      return [];
    }
    const base = path.replace(/\/+$/, '');
    return entries.map((e) => ({ name: e.name, path: `${base}/${e.name}`, type: e.isDir ? ('dir' as const) : ('file' as const), size: e.size }));
  }

  async snapshotWorkspace(id: string, path: string): Promise<PortableSnapshot> {
    return snapshotViaShell(this, id, path, { provider: 'daytona', sandbox_id: id });
  }

  async restoreWorkspace(id: string, path: string, snap: PortableSnapshot): Promise<void> {
    await restoreViaShell(this, id, path, snap);
  }

  async listSandboxes(): Promise<ListedSandbox[]> {
    const out: ListedSandbox[] = [];
    for await (const s of (await this.daytona()).list({ labels: LABEL })) {
      out.push({ id: s.id, provider: 'daytona', createdAt: s.createdAt ?? null, state: s.state ?? null });
    }
    return out;
  }

  /** Idempotent: a sandbox that is already gone counts as destroyed. */
  async destroy(id: string): Promise<void> {
    this.cache.delete(id);
    let sbx: DaytonaSandbox;
    try {
      sbx = await (await this.daytona()).get(id);
    } catch {
      return;
    }
    await sbx.delete();
  }
}
