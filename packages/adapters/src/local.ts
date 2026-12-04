/**
 * Local adapter: each sandbox is a directory on this machine; commands run as child
 * processes inside it. State lives on disk, so several worker processes can share a
 * sandbox (that is what makes kill-the-worker tests real). Not an isolation boundary:
 * use it for development and tests, not for untrusted code.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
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
import { restoreViaFiles, snapshotViaFiles, toBytes } from './portable.js';

interface Meta {
  id: string;
  state: 'running' | 'paused' | 'dead';
  workspacePath: string;
  pids: number[];
  created_at: string;
}

export interface LocalAdapterOptions {
  /** Where sandboxes live. Default: <os tmp>/hennesey-sandboxes */
  root?: string;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export class LocalAdapter implements SandboxAdapter {
  readonly provider = 'local' as const;
  readonly root: string;

  constructor(opts: LocalAdapterOptions = {}) {
    this.root = resolve(opts.root ?? join(tmpdir(), 'hennesey-sandboxes'));
    mkdirSync(this.root, { recursive: true });
  }

  private dir(id: string): string {
    if (!/^[A-Za-z0-9._-]+$/.test(id)) throw new NotFound(`Invalid sandbox id ${id}`);
    return join(this.root, id);
  }
  private metaFile(id: string) {
    return join(this.dir(id), '.hennesey-sandbox.json');
  }
  private readMeta(id: string): Meta | null {
    try {
      return JSON.parse(readFileSync(this.metaFile(id), 'utf8')) as Meta;
    } catch {
      return null;
    }
  }
  private writeMeta(m: Meta) {
    writeFileSync(this.metaFile(m.id), JSON.stringify(m, null, 2));
  }
  private requireAlive(id: string): Meta {
    const m = this.readMeta(id);
    if (!m) throw new NotFound(`Sandbox ${id} not found under ${this.root}`);
    if (m.state === 'dead') throw new ProviderUnavailable(`Sandbox ${id} is dead`);
    return m;
  }
  /** Map a sandbox path like /workspace/a.txt to a real path, refusing to escape the sandbox. */
  fsPath(id: string, p: string): string {
    const base = this.dir(id);
    const full = resolve(base, `.${p.startsWith('/') ? p : `/${p}`}`);
    if (full !== base && !full.startsWith(base + sep)) throw new NotFound(`Path ${p} escapes sandbox ${id}`);
    return full;
  }

  /** Simulate the machine dying (test helper). */
  kill(id: string): void {
    const m = this.readMeta(id);
    if (!m) return;
    for (const pid of m.pids) {
      try {
        process.kill(pid);
      } catch {
        /* already gone */
      }
    }
    this.writeMeta({ ...m, state: 'dead', pids: [] });
  }

  async create(opts: CreateSandboxOptions = {}): Promise<SandboxHandle> {
    const id = opts.id ?? newId('sbx');
    const workspacePath = opts.workspacePath ?? '/workspace';
    await mkdir(this.fsPath(id, workspacePath), { recursive: true });
    this.writeMeta({ id, state: 'running', workspacePath, pids: [], created_at: new Date().toISOString() });
    return { id, provider: 'local', workspacePath, metadata: { dir: this.dir(id) } };
  }

  async pause(id: string): Promise<SnapshotRef> {
    const m = this.requireAlive(id);
    const snap = await this.snapshotWorkspace(id, m.workspacePath);
    const ref = newId('lsnap');
    const snapDir = join(this.root, '.snapshots');
    await mkdir(snapDir, { recursive: true });
    await writeFile(join(snapDir, `${ref}.tar.gz`), snap.data);
    await writeFile(join(snapDir, `${ref}.json`), JSON.stringify(snap.manifest));
    for (const pid of m.pids) {
      try {
        process.kill(pid);
      } catch {
        /* gone */
      }
    }
    this.writeMeta({ ...m, state: 'paused', pids: [] });
    return { provider: 'local', ref, created_at: new Date().toISOString(), sandbox_id: id };
  }

  async resume(id: string, snap: SnapshotRef): Promise<void> {
    const snapDir = join(this.root, '.snapshots');
    const dataFile = join(snapDir, `${snap.ref}.tar.gz`);
    if (!existsSync(dataFile)) throw new NotFound(`Local snapshot ${snap.ref} not found`);
    let m = this.readMeta(id);
    if (!m) {
      await this.create({ id });
      m = this.readMeta(id)!;
    }
    const manifest = JSON.parse(await readFile(join(snapDir, `${snap.ref}.json`), 'utf8'));
    this.writeMeta({ ...m, state: 'running' });
    await this.restoreWorkspace(id, m.workspacePath, { manifest, data: new Uint8Array(await readFile(dataFile)) });
  }

  async getState(id: string): Promise<ProcessManifest> {
    const m = this.requireAlive(id);
    const alive = m.pids.filter(pidAlive);
    if (alive.length !== m.pids.length) this.writeMeta({ ...m, pids: alive });
    return { open_files: [], running_pids: alive, browser_sessions: [] };
  }

  async isAlive(id: string): Promise<boolean> {
    const m = this.readMeta(id);
    return Boolean(m && m.state === 'running' && existsSync(this.dir(id)));
  }

  async exec(id: string, cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const m = this.requireAlive(id);
    const cwd = this.fsPath(id, opts.cwd ?? m.workspacePath);
    await mkdir(cwd, { recursive: true });
    const env = { ...process.env, ...opts.env, HENNESEY_SANDBOX_ID: id };
    if (opts.background) {
      const child = spawn(cmd, { cwd, env, shell: true, detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      const pid = child.pid ?? -1;
      this.writeMeta({ ...m, pids: [...m.pids, pid] });
      return { exitCode: 0, stdout: String(pid), stderr: '', pid };
    }
    return new Promise<ExecResult>((ok) => {
      const child = spawn(cmd, { cwd, env, shell: true, windowsHide: true });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.stderr.on('data', (d) => (stderr += d));
      const timer = opts.timeoutMs ? setTimeout(() => child.kill(), opts.timeoutMs) : null;
      child.on('close', (code) => {
        if (timer) clearTimeout(timer);
        ok({ exitCode: code ?? -1, stdout, stderr });
      });
      child.on('error', (e) => {
        if (timer) clearTimeout(timer);
        ok({ exitCode: 127, stdout, stderr: stderr + e.message });
      });
    });
  }

  async readFile(id: string, path: string): Promise<Uint8Array | null> {
    this.requireAlive(id);
    try {
      return new Uint8Array(await readFile(this.fsPath(id, path)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  async writeFile(id: string, path: string, data: Uint8Array | string): Promise<void> {
    this.requireAlive(id);
    const p = this.fsPath(id, path);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, toBytes(data));
  }

  async deleteFile(id: string, path: string): Promise<void> {
    this.requireAlive(id);
    await rm(this.fsPath(id, path), { force: true });
  }

  async listDir(id: string, path: string): Promise<DirEntry[]> {
    this.requireAlive(id);
    const p = this.fsPath(id, path);
    let names: string[];
    try {
      names = await readdir(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw e;
    }
    const out: DirEntry[] = [];
    const base = path.replace(/\/+$/, '') || '';
    for (const name of names.sort()) {
      const s = await stat(join(p, name));
      out.push({ name, path: `${base}/${name}`, type: s.isDirectory() ? 'dir' : 'file', size: s.isDirectory() ? undefined : s.size });
    }
    return out;
  }

  async snapshotWorkspace(id: string, path: string): Promise<PortableSnapshot> {
    this.requireAlive(id);
    return snapshotViaFiles(this, id, path, { provider: 'local', sandbox_id: id });
  }

  async restoreWorkspace(id: string, path: string, snap: PortableSnapshot): Promise<void> {
    this.requireAlive(id);
    await mkdir(this.fsPath(id, path), { recursive: true });
    await restoreViaFiles(this, id, path, snap);
  }

  async listSandboxes(): Promise<import('@hennesey/core').ListedSandbox[]> {
    const out: import('@hennesey/core').ListedSandbox[] = [];
    for (const name of await readdir(this.root).catch(() => [] as string[])) {
      if (name.startsWith('.')) continue;
      const m = this.readMeta(name);
      if (m) out.push({ id: m.id, provider: 'local', createdAt: m.created_at, state: m.state });
    }
    return out;
  }

  async destroy(id: string): Promise<void> {
    const m = this.readMeta(id);
    for (const pid of m?.pids ?? []) {
      try {
        process.kill(pid);
      } catch {
        /* gone */
      }
    }
    await rm(this.dir(id), { recursive: true, force: true });
  }
}
