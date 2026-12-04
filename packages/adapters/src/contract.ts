/**
 * The shared adapter contract suite. Every SandboxAdapter must pass it.
 * Usage (in a vitest file):
 *   import { adapterContract } from '@hennesey/adapters/contract';
 *   adapterContract('local', () => new LocalAdapter());
 */
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { SandboxAdapter } from '@hennesey/core';

export interface ContractOptions {
  /** Skip the whole suite (e.g. no credentials). */
  skip?: boolean | string;
  /** Provider-native pause/resume can be slow or billable; allow skipping. */
  skipPause?: boolean;
  timeoutMs?: number;
}

const text = (b: Uint8Array | null) => (b ? new TextDecoder().decode(b) : null);

export { realProvidersRequested } from './real-providers.js';

export function adapterContract(name: string, factory: () => SandboxAdapter | Promise<SandboxAdapter>, opts: ContractOptions = {}): void {
  const d = opts.skip ? describe.skip : describe;
  const timeout = opts.timeoutMs ?? 60_000;
  d(`adapter contract: ${name}${typeof opts.skip === 'string' ? ` (skipped: ${opts.skip})` : ''}`, () => {
    const created: Array<{ adapter: SandboxAdapter; id: string }> = [];
    // Destroy after EACH test: trial accounts cap concurrent sandboxes (Fly's $1 trial: 3 sprites).
    const destroyCreated = async () => {
      for (const c of created.splice(0)) await c.adapter.destroy(c.id).catch(() => undefined);
    };
    afterEach(destroyCreated);
    afterAll(destroyCreated);
    const make = async () => {
      const adapter = await factory();
      const h = await adapter.create({});
      created.push({ adapter, id: h.id });
      return { adapter, h };
    };

    it('creates a live sandbox with a workspace path', { timeout }, async () => {
      const { adapter, h } = await make();
      expect(h.id).toBeTruthy();
      expect(h.provider).toBe(adapter.provider);
      expect(h.workspacePath.startsWith('/')).toBe(true);
      expect(await adapter.isAlive(h.id)).toBe(true);
    });

    it('writes, reads, lists and deletes files (binary safe)', { timeout }, async () => {
      const { adapter, h } = await make();
      const p = `${h.workspacePath}/dir/hello.txt`;
      await adapter.writeFile(h.id, p, 'hello world');
      expect(text(await adapter.readFile(h.id, p))).toBe('hello world');
      const bin = new Uint8Array([0, 1, 2, 250, 255]);
      await adapter.writeFile(h.id, `${h.workspacePath}/bin.dat`, bin);
      expect([...((await adapter.readFile(h.id, `${h.workspacePath}/bin.dat`)) ?? [])]).toEqual([...bin]);
      const root = await adapter.listDir(h.id, h.workspacePath);
      expect(root.map((e) => e.name).sort()).toEqual(expect.arrayContaining(['bin.dat', 'dir']));
      expect(root.find((e) => e.name === 'dir')?.type).toBe('dir');
      const sub = await adapter.listDir(h.id, `${h.workspacePath}/dir`);
      expect(sub.map((e) => e.name)).toEqual(['hello.txt']);
      await adapter.deleteFile(h.id, p);
      expect(await adapter.readFile(h.id, p)).toBeNull();
      expect(await adapter.readFile(h.id, `${h.workspacePath}/missing.txt`)).toBeNull();
    });

    it('executes commands', { timeout }, async () => {
      const { adapter, h } = await make();
      const ok = await adapter.exec(h.id, 'echo hello');
      expect(ok.exitCode).toBe(0);
      expect(ok.stdout.trim()).toBe('hello');
      const state = await adapter.getState(h.id);
      expect(Array.isArray(state.running_pids)).toBe(true);
    });

    it('portable snapshot restores onto a different sandbox (exact contents)', { timeout }, async () => {
      const a = await make();
      const b = await make();
      const ws = a.h.workspacePath;
      await a.adapter.writeFile(a.h.id, `${ws}/a.txt`, 'A');
      await a.adapter.writeFile(a.h.id, `${ws}/nested/b.txt`, 'B');
      const snap = await a.adapter.snapshotWorkspace(a.h.id, ws);
      expect(snap.manifest.format).toBe('hennesey-portable-v1');
      expect(snap.manifest.files.map((f) => f.path).sort()).toEqual(['a.txt', 'nested/b.txt']);
      await b.adapter.writeFile(b.h.id, `${b.h.workspacePath}/stale.txt`, 'should be removed');
      await b.adapter.restoreWorkspace(b.h.id, b.h.workspacePath, snap);
      expect(text(await b.adapter.readFile(b.h.id, `${b.h.workspacePath}/a.txt`))).toBe('A');
      expect(text(await b.adapter.readFile(b.h.id, `${b.h.workspacePath}/nested/b.txt`))).toBe('B');
      expect(await b.adapter.readFile(b.h.id, `${b.h.workspacePath}/stale.txt`)).toBeNull();
    });

    it.skipIf(Boolean(opts.skipPause))('pause returns a snapshot ref and resume brings files back', { timeout }, async () => {
      const { adapter, h } = await make();
      await adapter.writeFile(h.id, `${h.workspacePath}/keep.txt`, 'kept');
      const ref = await adapter.pause(h.id);
      expect(ref.provider).toBe(adapter.provider);
      expect(ref.ref).toBeTruthy();
      await adapter.resume(h.id, ref);
      expect(await adapter.isAlive(h.id)).toBe(true);
      expect(text(await adapter.readFile(h.id, `${h.workspacePath}/keep.txt`))).toBe('kept');
    });

    it('destroy makes the sandbox not alive', { timeout }, async () => {
      const adapter = await factory();
      const h = await adapter.create({});
      await adapter.destroy(h.id);
      expect(await adapter.isAlive(h.id)).toBe(false);
    });
  });
}
