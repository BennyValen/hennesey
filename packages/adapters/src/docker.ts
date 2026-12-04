/**
 * Docker adapter (optional, local): one container per sandbox, driven through the
 * `docker` CLI. No SDK dependency. Requires Docker to be installed and running.
 * Its contract test runs automatically when `docker` is available on PATH.
 */
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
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

const run = promisify(execFile);

export interface DockerAdapterOptions {
  image?: string;
  /** Path to the docker binary. */
  docker?: string;
}

function sh(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export class DockerAdapter implements SandboxAdapter {
  readonly provider = 'docker' as const;
  private image: string;
  private bin: string;

  constructor(opts: DockerAdapterOptions = {}) {
    this.image = opts.image ?? 'alpine:3.20';
    this.bin = opts.docker ?? 'docker';
  }

  static async available(bin = 'docker'): Promise<boolean> {
    try {
      await run(bin, ['info', '--format', '{{.ServerVersion}}'], { timeout: 10_000 });
      return true;
    } catch {
      return false;
    }
  }

  private name(id: string) {
    return `hennesey-${id}`;
  }

  private async docker(args: string[], input?: Uint8Array): Promise<{ stdout: Buffer; stderr: string; code: number }> {
    return new Promise((ok, fail) => {
      const child = spawn(this.bin, args, { windowsHide: true });
      const out: Buffer[] = [];
      let err = '';
      child.stdout.on('data', (d) => out.push(d));
      child.stderr.on('data', (d) => (err += d));
      child.on('error', (e) => fail(new ProviderUnavailable(`docker not available: ${e.message}`)));
      child.on('close', (code) => ok({ stdout: Buffer.concat(out), stderr: err, code: code ?? -1 }));
      if (input) child.stdin.end(Buffer.from(input));
      else child.stdin.end();
    });
  }

  async create(opts: CreateSandboxOptions = {}): Promise<SandboxHandle> {
    const id = opts.id ?? newId('sbx');
    const workspacePath = opts.workspacePath ?? '/workspace';
    const env = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const r = await this.docker(['run', '-d', '--name', this.name(id), '-w', workspacePath, ...env, opts.template ?? this.image, 'sleep', 'infinity']);
    if (r.code !== 0) throw new ProviderUnavailable(`docker run failed: ${r.stderr.trim()}`);
    await this.docker(['exec', this.name(id), 'mkdir', '-p', workspacePath]);
    return { id, provider: 'docker', workspacePath, metadata: { container: this.name(id) } };
  }

  async pause(id: string): Promise<SnapshotRef> {
    const ref = `hennesey-snap:${newId('d').toLowerCase()}`;
    const r = await this.docker(['commit', this.name(id), ref]);
    if (r.code !== 0) throw new ProviderUnavailable(`docker commit failed: ${r.stderr.trim()}`);
    await this.docker(['stop', '-t', '1', this.name(id)]);
    return { provider: 'docker', ref, created_at: new Date().toISOString(), sandbox_id: id };
  }

  async resume(id: string, snap: SnapshotRef): Promise<void> {
    const started = await this.docker(['start', this.name(id)]);
    if (started.code === 0) return;
    const r = await this.docker(['run', '-d', '--name', this.name(id), snap.ref, 'sleep', 'infinity']);
    if (r.code !== 0) throw new ProviderUnavailable(`docker resume failed: ${r.stderr.trim()}`);
  }

  async getState(id: string): Promise<ProcessManifest> {
    const r = await this.docker(['exec', this.name(id), 'sh', '-c', 'ps -o pid= 2>/dev/null || ls /proc | grep -E "^[0-9]+$"']);
    const pids = r.stdout
      .toString()
      .split(/\s+/)
      .filter((x) => /^\d+$/.test(x))
      .map(Number);
    return { open_files: [], running_pids: pids, browser_sessions: [] };
  }

  async isAlive(id: string): Promise<boolean> {
    try {
      const r = await this.docker(['inspect', '-f', '{{.State.Running}}', this.name(id)]);
      return r.code === 0 && r.stdout.toString().trim() === 'true';
    } catch {
      return false;
    }
  }

  async exec(id: string, cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const env = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    const cwd = opts.cwd ? ['-w', opts.cwd] : [];
    if (opts.background) {
      const r = await this.docker(['exec', '-d', ...env, ...cwd, this.name(id), 'sh', '-c', cmd]);
      return { exitCode: r.code, stdout: '', stderr: r.stderr };
    }
    const r = await this.docker(['exec', ...env, ...cwd, this.name(id), 'sh', '-c', cmd]);
    return { exitCode: r.code, stdout: r.stdout.toString(), stderr: r.stderr };
  }

  async readFile(id: string, path: string): Promise<Uint8Array | null> {
    const r = await this.docker(['exec', this.name(id), 'sh', '-c', `test -f ${sh(path)} && base64 ${sh(path)}`]);
    if (r.code !== 0) {
      if (!(await this.isAlive(id))) throw new ProviderUnavailable(`Sandbox ${id} is not running`);
      return null;
    }
    return new Uint8Array(Buffer.from(r.stdout.toString().replace(/\s/g, ''), 'base64'));
  }

  async writeFile(id: string, path: string, data: Uint8Array | string): Promise<void> {
    const dir = path.replace(/\/[^/]*$/, '') || '/';
    const r = await this.docker(['exec', '-i', this.name(id), 'sh', '-c', `mkdir -p ${sh(dir)} && cat > ${sh(path)}`], toBytes(data));
    if (r.code !== 0) throw new ProviderUnavailable(`docker write failed: ${r.stderr.trim()}`);
  }

  async deleteFile(id: string, path: string): Promise<void> {
    await this.docker(['exec', this.name(id), 'rm', '-f', path]);
  }

  async listDir(id: string, path: string): Promise<DirEntry[]> {
    const r = await this.docker(['exec', this.name(id), 'sh', '-c', `cd ${sh(path)} 2>/dev/null && for f in * .[!.]*; do [ -e "$f" ] || continue; if [ -d "$f" ]; then echo "d $f"; else echo "f $f"; fi; done`]);
    if (r.code !== 0 && !(await this.isAlive(id))) throw new NotFound(`Sandbox ${id} is not running`);
    const base = path.replace(/\/+$/, '');
    return r.stdout
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const name = line.slice(2);
        return { name, path: `${base}/${name}`, type: line[0] === 'd' ? ('dir' as const) : ('file' as const) };
      });
  }

  async snapshotWorkspace(id: string, path: string): Promise<PortableSnapshot> {
    return snapshotViaFiles(this, id, path, { provider: 'docker', sandbox_id: id });
  }

  async restoreWorkspace(id: string, path: string, snap: PortableSnapshot): Promise<void> {
    await restoreViaFiles(this, id, path, snap);
  }

  async listSandboxes(): Promise<import('@hennesey/core').ListedSandbox[]> {
    const r = await this.docker(['ps', '-a', '--filter', 'name=hennesey-', '--format', '{{.Names}}|{{.State}}|{{.CreatedAt}}']);
    return r.stdout
      .toString()
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [name, state, created] = line.split('|');
        return { id: name.replace(/^hennesey-/, ''), provider: 'docker' as const, createdAt: created ?? null, state: state ?? null };
      });
  }

  async destroy(id: string): Promise<void> {
    await this.docker(['rm', '-f', this.name(id)]);
  }
}
