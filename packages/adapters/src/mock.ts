/**
 * In-memory sandbox adapter for tests and demos. Fully working, zero accounts.
 * Includes failure-injection controls: kill a sandbox, take the whole provider down,
 * add latency.
 */
import {
  newId,
  NotFound,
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
import { joinPath, restoreViaFiles, snapshotViaFiles, toBytes } from './portable.js';

interface MockSandbox {
  files: Map<string, Uint8Array>;
  alive: boolean;
  paused: boolean;
  pids: Map<number, string>;
  workspacePath: string;
}

function norm(p: string): string {
  const parts: string[] = [];
  for (const seg of p.replace(/\\/g, '/').split('/')) {
    if (!seg || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
  }
  return `/${parts.join('/')}`;
}

export interface MockAdapterOptions {
  latencyMs?: number;
  /** Label used in error messages (e.g. "mock-us-east"). */
  name?: string;
}

export class MockAdapter implements SandboxAdapter {
  readonly provider = 'mock' as const;
  readonly name: string;
  private boxes = new Map<string, MockSandbox>();
  private snapshots = new Map<string, Map<string, Uint8Array>>();
  private providerDown = false;
  private nextPid = 1000;
  latencyMs: number;

  constructor(opts: MockAdapterOptions = {}) {
    this.latencyMs = opts.latencyMs ?? 0;
    this.name = opts.name ?? 'mock';
  }

  // -------------------------------------------------------------- failure injection
  /** Simulate the sandbox machine dying. */
  kill(id: string): void {
    const b = this.boxes.get(id);
    if (b) {
      b.alive = false;
      b.pids.clear();
    }
  }
  /** Simulate a provider-wide outage: every call fails with ProviderUnavailable. */
  setProviderDown(down: boolean): void {
    this.providerDown = down;
  }
  get sandboxIds(): string[] {
    return [...this.boxes.keys()];
  }

  private async gate(): Promise<void> {
    if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
    if (this.providerDown) throw new ProviderUnavailable(`${this.name} provider is down (simulated outage)`);
  }
  private box(id: string, requireAlive = true): MockSandbox {
    const b = this.boxes.get(id);
    if (!b) throw new NotFound(`Sandbox ${id} not found on ${this.name}`);
    if (requireAlive && !b.alive) throw new ProviderUnavailable(`Sandbox ${id} on ${this.name} is dead`);
    return b;
  }

  // -------------------------------------------------------------- SandboxAdapter
  async create(opts: CreateSandboxOptions = {}): Promise<SandboxHandle> {
    await this.gate();
    const id = opts.id ?? newId('sbx');
    const workspacePath = opts.workspacePath ?? '/workspace';
    this.boxes.set(id, { files: new Map(), alive: true, paused: false, pids: new Map(), workspacePath });
    return { id, provider: 'mock', workspacePath, metadata: { name: this.name } };
  }
  async pause(id: string): Promise<SnapshotRef> {
    await this.gate();
    const b = this.box(id);
    const ref = newId('msnap');
    this.snapshots.set(ref, new Map([...b.files].map(([k, v]) => [k, new Uint8Array(v)])));
    b.paused = true;
    b.pids.clear();
    return { provider: 'mock', ref, created_at: new Date().toISOString(), sandbox_id: id };
  }
  async resume(id: string, snap: SnapshotRef): Promise<void> {
    await this.gate();
    const files = this.snapshots.get(snap.ref);
    if (!files) throw new NotFound(`Mock snapshot ${snap.ref} not found`);
    const existing = this.boxes.get(id);
    this.boxes.set(id, {
      files: new Map([...files].map(([k, v]) => [k, new Uint8Array(v)])),
      alive: true,
      paused: false,
      pids: new Map(),
      workspacePath: existing?.workspacePath ?? '/workspace',
    });
  }
  async getState(id: string): Promise<ProcessManifest> {
    await this.gate();
    const b = this.box(id);
    return { open_files: [], running_pids: [...b.pids.keys()], browser_sessions: [] };
  }
  async isAlive(id: string): Promise<boolean> {
    if (this.providerDown) return false;
    if (this.latencyMs) await new Promise((r) => setTimeout(r, this.latencyMs));
    const b = this.boxes.get(id);
    return Boolean(b && b.alive && !b.paused);
  }
  /** Tiny command interpreter: echo, cat, ls, true, false, exit N, sleep N, pwd, write <file> <text>. */
  async exec(id: string, cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    await this.gate();
    const b = this.box(id);
    const cwd = norm(opts.cwd ?? b.workspacePath);
    if (opts.background) {
      const pid = this.nextPid++;
      b.pids.set(pid, cmd);
      return { exitCode: 0, stdout: String(pid), stderr: '', pid };
    }
    const [head, ...rest] = cmd.trim().split(/\s+/);
    const arg = rest.join(' ');
    switch (head) {
      case 'echo':
        return { exitCode: 0, stdout: `${arg.replace(/^["']|["']$/g, '')}\n`, stderr: '' };
      case 'pwd':
        return { exitCode: 0, stdout: `${cwd}\n`, stderr: '' };
      case 'true':
        return { exitCode: 0, stdout: '', stderr: '' };
      case 'false':
        return { exitCode: 1, stdout: '', stderr: '' };
      case 'exit':
        return { exitCode: Number(rest[0] ?? 0), stdout: '', stderr: '' };
      case 'sleep':
        await new Promise((r) => setTimeout(r, Number(rest[0] ?? 0) * 1000));
        return { exitCode: 0, stdout: '', stderr: '' };
      case 'cat': {
        const data = b.files.get(norm(arg.startsWith('/') ? arg : joinPath(cwd, arg)));
        if (!data) return { exitCode: 1, stdout: '', stderr: `cat: ${arg}: No such file or directory\n` };
        return { exitCode: 0, stdout: new TextDecoder().decode(data), stderr: '' };
      }
      case 'ls': {
        const entries = await this.listDir(id, arg ? (arg.startsWith('/') ? arg : joinPath(cwd, arg)) : cwd);
        return { exitCode: 0, stdout: entries.map((e) => e.name).join('\n') + (entries.length ? '\n' : ''), stderr: '' };
      }
      default:
        return { exitCode: 127, stdout: '', stderr: `mock: command not found: ${head}\n` };
    }
  }
  async readFile(id: string, path: string): Promise<Uint8Array | null> {
    await this.gate();
    const data = this.box(id).files.get(norm(path));
    return data ? new Uint8Array(data) : null;
  }
  async writeFile(id: string, path: string, data: Uint8Array | string): Promise<void> {
    await this.gate();
    this.box(id).files.set(norm(path), new Uint8Array(toBytes(data)));
  }
  async deleteFile(id: string, path: string): Promise<void> {
    await this.gate();
    this.box(id).files.delete(norm(path));
  }
  async listDir(id: string, path: string): Promise<DirEntry[]> {
    await this.gate();
    const b = this.box(id);
    const dir = norm(path);
    const prefix = dir === '/' ? '/' : `${dir}/`;
    const seen = new Map<string, DirEntry>();
    for (const [p, data] of b.files) {
      if (!p.startsWith(prefix)) continue;
      const rest = p.slice(prefix.length);
      const [first, ...more] = rest.split('/');
      const child = `${prefix}${first}`;
      if (more.length) seen.set(first, { name: first, path: child, type: 'dir' });
      else if (!seen.has(first)) seen.set(first, { name: first, path: child, type: 'file', size: data.length });
    }
    return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
  }
  async snapshotWorkspace(id: string, path: string): Promise<PortableSnapshot> {
    await this.gate();
    this.box(id);
    return snapshotViaFiles(this, id, norm(path), { provider: 'mock', sandbox_id: id });
  }
  async restoreWorkspace(id: string, path: string, snap: PortableSnapshot): Promise<void> {
    await this.gate();
    this.box(id);
    await restoreViaFiles(this, id, norm(path), snap);
  }
  async listSandboxes(): Promise<import('@hennesey/core').ListedSandbox[]> {
    return [...this.boxes.entries()].map(([id, b]) => ({ id, provider: 'mock' as const, createdAt: null, state: b.alive ? 'running' : 'dead' }));
  }

  async destroy(id: string): Promise<void> {
    await this.gate();
    this.boxes.delete(id);
  }
}
