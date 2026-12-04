import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DaytonaAdapter, E2BAdapter, FlySpritesAdapter, MockAdapter, unpackPortableSnapshot } from '../src/index.js';
import { parseSpritesExecOutput } from '../src/fly.js';
import { entriesFromSandboxArchive, restoreViaShell, snapshotViaFiles, snapshotViaShell, type ShellOps } from '../src/portable.js';

describe('portable snapshots built by the sandbox itself (fast path)', () => {
  // Does this machine have a tar that can write the format sandboxes use? Relative paths only:
  // GNU tar reads "C:\..." as host:path.
  const tarIn = (cwd: string, args: string[]) => spawnSync('tar', args, { cwd });
  const probeDir = mkdtempSync(join(tmpdir(), 'hennesey-tar-probe-'));
  writeFileSync(join(probeDir, 'x'), 'x');
  const hasTar = tarIn(probeDir, ['--format=pax', '-czf', 'probe.tgz', 'x']).status === 0;

  it.skipIf(!hasTar)('reads a real tar archive: nested dirs, long paths, binary data, bookkeeping dropped', () => {
    const base = mkdtempSync(join(tmpdir(), 'hennesey-tar-'));
    const root = join(base, 'ws');
    const long = `${'deep/'.repeat(30)}file.txt`; // > 100 chars: needs pax/prefix headers
    mkdirSync(join(root, 'src', 'empty'), { recursive: true });
    mkdirSync(join(root, ...long.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(root, long), 'long path');
    writeFileSync(join(root, 'blob.bin'), Buffer.from([0, 1, 2, 255, 254]));
    writeFileSync(join(root, '.hennesey-sandbox.json'), '{}');
    const out = join(base, 'w.tgz');
    expect(tarIn(base, ['--format=pax', '-C', 'ws', '-czf', 'w.tgz', '.']).status).toBe(0);
    const entries = entriesFromSandboxArchive(new Uint8Array(readFileSync(out)));
    const files = Object.fromEntries(entries.filter((e) => e.type === 'file').map((e) => [e.path, Buffer.from(e.data!).toString('latin1')]));
    expect(Object.keys(files).sort()).toEqual(['blob.bin', long, 'src/a.ts'].sort());
    expect(files['src/a.ts']).toBe('export const a = 1;\n');
    expect(files[long]).toBe('long path');
    expect([...Buffer.from(files['blob.bin'], 'latin1')]).toEqual([0, 1, 2, 255, 254]);
    expect(entries.some((e) => e.type === 'dir' && e.path === 'src/empty')).toBe(true);
    expect(entries.every((e) => !e.path.startsWith('./') && e.path !== '.')).toBe(true);
  });

  it('falls back to file-by-file when the sandbox has no usable tar, and gives the same snapshot contents', async () => {
    const m = new MockAdapter();
    const h = await m.create();
    await m.writeFile(h.id, `${h.workspacePath}/a.txt`, 'A');
    await m.writeFile(h.id, `${h.workspacePath}/d/b.txt`, 'B');
    const noTar: ShellOps = {
      listDir: (id, p) => m.listDir(id, p),
      readFile: (id, p) => m.readFile(id, p),
      writeFile: (id, p, d) => m.writeFile(id, p, d),
      deleteFile: (id, p) => m.deleteFile(id, p),
      exec: async () => ({ exitCode: 127, stdout: '', stderr: 'tar: not found' }),
    };
    const fast = await snapshotViaShell(noTar, h.id, h.workspacePath, { provider: 'mock', sandbox_id: h.id });
    const slow = await snapshotViaFiles(noTar, h.id, h.workspacePath, { provider: 'mock', sandbox_id: h.id });
    expect(fast.manifest.files).toEqual(slow.manifest.files);
    const target = await m.create();
    await m.writeFile(target.id, `${target.workspacePath}/stale.txt`, 'old');
    await restoreViaShell(noTar, target.id, target.workspacePath, fast);
    expect(new TextDecoder().decode((await m.readFile(target.id, `${target.workspacePath}/d/b.txt`))!)).toBe('B');
    expect(await m.readFile(target.id, `${target.workspacePath}/stale.txt`)).toBeNull();
  });

  it('refuses to wipe a dangerous restore root and uses the careful path instead', async () => {
    const calls: string[] = [];
    const m = new MockAdapter();
    const h = await m.create();
    await m.writeFile(h.id, `${h.workspacePath}/a.txt`, 'A');
    const snap = await snapshotViaFiles(m, h.id, h.workspacePath, { provider: 'mock', sandbox_id: h.id });
    const ops: ShellOps = {
      listDir: async () => [],
      readFile: async () => null,
      writeFile: async (_id, p) => void calls.push(`write ${p}`),
      deleteFile: async () => undefined,
      exec: async (_id, cmd) => (calls.push(`exec ${cmd}`), { exitCode: 0, stdout: '', stderr: '' }),
    };
    await restoreViaShell(ops, 'x', '/', snap);
    expect(calls.some((c) => c.startsWith('exec') && c.includes('rm -rf'))).toBe(false);
    expect(calls).toContain('write /a.txt');
  });
});

describe('mock adapter failure injection', () => {
  it('kill makes a sandbox dead; provider outage fails every call', async () => {
    const m = new MockAdapter();
    const h = await m.create();
    await m.writeFile(h.id, '/workspace/a', 'x');
    m.kill(h.id);
    expect(await m.isAlive(h.id)).toBe(false);
    await expect(m.readFile(h.id, '/workspace/a')).rejects.toThrow(/dead/);
    const h2 = await m.create();
    m.setProviderDown(true);
    expect(await m.isAlive(h2.id)).toBe(false);
    await expect(m.create()).rejects.toThrow(/down/);
    m.setProviderDown(false);
    expect(await m.isAlive(h2.id)).toBe(true);
  });

  it('detects a corrupted portable snapshot', async () => {
    const m = new MockAdapter();
    const h = await m.create();
    await m.writeFile(h.id, '/workspace/a.txt', 'A');
    const snap = await m.snapshotWorkspace(h.id, '/workspace');
    snap.manifest.files[0].sha256 = '0'.repeat(64);
    expect(() => unpackPortableSnapshot(snap)).toThrow(/checksum/);
  });
});

describe('daytona adapter (offline)', () => {
  it('explains how to get a key when DAYTONA_API_KEY is missing', async () => {
    const prev = process.env.DAYTONA_API_KEY;
    delete process.env.DAYTONA_API_KEY;
    try {
      await expect(new DaytonaAdapter().create()).rejects.toThrow(/DAYTONA_API_KEY/);
    } finally {
      if (prev) process.env.DAYTONA_API_KEY = prev;
    }
  });
});

describe('fly sprites adapter request shapes (offline, fake fetch)', () => {
  it('maps operations to the documented endpoints', async () => {
    const calls: Array<{ method: string; url: string; body?: unknown; auth?: string }> = [];
    const fakeFetch = (async (url: URL, init: RequestInit) => {
      calls.push({ method: init.method!, url: url.toString(), body: init.body, auth: (init.headers as Record<string, string>).Authorization });
      const path = url.pathname;
      if (path === '/v1/sprites' && init.method === 'POST') return new Response(JSON.stringify({ id: 'id1', name: 'box1', status: 'cold' }), { status: 201 });
      // Real wire format captured from api.sprites.dev on 2026-11-23: 01 = stdout, 02 = stderr, 03 <code> = exit.
      if (path.endsWith('/exec')) return new Response(new Uint8Array([0x01, ...Buffer.from('hello\n'), 0x03, 0x00]));
      if (path.endsWith('/fs/read')) return url.searchParams.get('path')?.endsWith('missing') ? new Response('nope', { status: 404 }) : new Response('data');
      if (path.endsWith('/fs/write')) return new Response(JSON.stringify({ path: 'x', size: 4, mode: '0644' }));
      if (path.endsWith('/fs/list')) return new Response(JSON.stringify({ entries: [{ name: 'a.txt', isDir: false, size: 1 }, { name: 'd', isDir: true }] }));
      if (path.endsWith('/checkpoint')) return new Response('{"type":"info","data":"Creating checkpoint..."}\n{"type":"info","data":"Checkpoint created successfully"}\n{"type":"info","data":"  ID: v8"}\n');
      if (path === '/v1/sprites/box1' && init.method === 'GET') return new Response(JSON.stringify({ status: 'warm' }));
      return new Response('{}');
    }) as unknown as typeof fetch;
    const a = new FlySpritesAdapter({ token: 't0k', fetch: fakeFetch });
    const h = await a.create({ id: 'box1' });
    expect(h.id).toBe('box1');
    expect((await a.exec('box1', 'echo hello')).stdout).toBe('hello\n');
    expect(new TextDecoder().decode((await a.readFile('box1', '/w/a'))!)).toBe('data');
    expect(await a.readFile('box1', '/w/missing')).toBeNull();
    await a.writeFile('box1', '/w/a', 'data');
    expect((await a.listDir('box1', '/w')).map((e) => `${e.type}:${e.path}`)).toEqual(['file:/w/a.txt', 'dir:/w/d']);
    expect((await a.pause('box1')).ref).toBe('v8');
    expect(await a.isAlive('box1')).toBe(true); // warm sprites count as alive
    expect(calls.every((c) => c.auth === 'Bearer t0k')).toBe(true);
    expect(calls.find((c) => c.url.includes('/exec') && c.url.includes('echo'))?.url).toContain('cmd=sh&cmd=-c&cmd=echo+hello');
    expect(calls.find((c) => c.url.includes('/fs/write'))?.url).toContain('mkdir=true');
  });

  it('decodes the exec stream: stdout/stderr chunks and the exit code', () => {
    // Captured from api.sprites.dev for `sh -c 'echo out; echo err 1>&2; exit 3'`.
    const body = new Uint8Array([0x02, ...Buffer.from('err\n'), 0x01, ...Buffer.from('out\n'), 0x03, 0x03]);
    expect(parseSpritesExecOutput(body)).toEqual({ exitCode: 3, stdout: 'out\n', stderr: 'err\n' });
    const multi = new Uint8Array([0x01, ...Buffer.from('a\nb\n'), 0x01, ...Buffer.from('ü\n'), 0x03, 0x00]);
    expect(parseSpritesExecOutput(multi)).toEqual({ exitCode: 0, stdout: 'a\nb\nü\n', stderr: '' });
  });

  it('explains how to get a token when missing', async () => {
    const prev = process.env.SPRITES_TOKEN;
    delete process.env.SPRITES_TOKEN;
    await expect(new FlySpritesAdapter().create()).rejects.toThrow(/SPRITES_TOKEN/);
    if (prev) process.env.SPRITES_TOKEN = prev;
  });

  it('says plainly when SPRITES_TOKEN is a Fly.io token instead of a Sprites token', async () => {
    const unauthorized = (async () => new Response('{"error":"authentication failed"}', { status: 401 })) as unknown as typeof fetch;
    const fake = 'FlyV1 fm2_' + 'x'.repeat(20); // hennesey-allow-secret (fake value for the test)
    await expect(new FlySpritesAdapter({ token: fake, fetch: unauthorized }).create()).rejects.toThrow(/Fly\.io token.*Sprites token.*sprite login/s);
    // A Sprites-style token that is simply wrong keeps the provider's own message.
    await expect(new FlySpritesAdapter({ token: 'org/123/tok/val', fetch: unauthorized }).create()).rejects.toThrow(/HTTP 401.*authentication failed/);
  });
});

describe('e2b adapter with an injected fake SDK', () => {
  it('maps to Sandbox.create/connect/commands/files', async () => {
    const files = new Map<string, Uint8Array>();
    const fakeSandbox = {
      sandboxId: 'e2b-1',
      isRunning: async () => true,
      pause: async () => true,
      commands: { run: async (cmd: string) => ({ exitCode: 0, stdout: `${cmd.replace('echo ', '')}\n`, stderr: '' }), list: async () => [{ pid: 7 }] },
      files: {
        makeDir: async () => true,
        exists: async (p: string) => files.has(p),
        read: async (p: string) => files.get(p)!,
        write: async (p: string, d: Uint8Array) => void files.set(p, d),
        remove: async (p: string) => void files.delete(p),
        list: async () => [...files.keys()].map((p) => ({ name: p.split('/').pop(), path: p, type: 'file', size: files.get(p)!.length })),
      },
    };
    const Sandbox = { create: async () => fakeSandbox, connect: async () => fakeSandbox, kill: async () => true };
    const a = new E2BAdapter({ sdk: { Sandbox }, apiKey: 'k' });
    const h = await a.create();
    expect(h.id).toBe('e2b-1');
    expect((await a.exec(h.id, 'echo hi')).stdout.trim()).toBe('hi');
    await a.writeFile(h.id, '/home/user/workspace/x', 'y');
    expect(new TextDecoder().decode((await a.readFile(h.id, '/home/user/workspace/x'))!)).toBe('y');
    expect((await a.getState(h.id)).running_pids).toEqual([7]);
    expect((await a.pause(h.id)).ref).toBe('e2b-1');
  });
});

describe('cleanup guard', () => {
  it('the janitor destroys every sandbox created through a watched adapter', async () => {
    const { SandboxJanitor } = await import('../src/index.js');
    const base = new MockAdapter();
    const janitor = new SandboxJanitor();
    const watched = janitor.watch(base);
    const a = await watched.create();
    const b = await watched.create();
    expect(janitor.count).toBe(2);
    expect(await base.isAlive(a.id)).toBe(true);
    expect(await janitor.destroyAll()).toEqual([]);
    expect(await base.isAlive(a.id)).toBe(false);
    expect(await base.isAlive(b.id)).toBe(false);
    expect(janitor.count).toBe(0);
  });

  it('cleanupSandboxes keeps sandboxes with an active lease and destroys the rest', async () => {
    const { cleanupSandboxes } = await import('../src/index.js');
    const m = new MockAdapter();
    const keep = await m.create();
    const orphan = await m.create();
    const dry = await cleanupSandboxes(m, new Set([keep.id]), { dryRun: true });
    expect(dry.destroyed).toEqual([]);
    expect(await m.isAlive(orphan.id)).toBe(true);
    const r = await cleanupSandboxes(m, new Set([keep.id]));
    expect(r.destroyed).toEqual([orphan.id]);
    expect(r.kept.map((k) => k.id)).toEqual([keep.id]);
    expect(await m.isAlive(keep.id)).toBe(true);
  });
});
