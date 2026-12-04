/**
 * Hennesey-portable workspace snapshots: a gzip'd tar of the workspace directory plus
 * a manifest (path, size, sha256 per file). Built only from file operations, so any
 * adapter can produce one and any other adapter (even on another provider) can restore it.
 * Process and browser state are NOT part of a portable snapshot.
 */
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  decodeTar,
  encodeTar,
  sha256Hex,
  ValidationError,
  type DirEntry,
  type PortableSnapshot,
  type ProviderName,
  type SnapshotManifest,
  type TarEntry,
} from '@hennesey/core';

export interface FileOps {
  listDir(id: string, path: string): Promise<DirEntry[]>;
  readFile(id: string, path: string): Promise<Uint8Array | null>;
  writeFile(id: string, path: string, data: Uint8Array | string): Promise<void>;
  deleteFile(id: string, path: string): Promise<void>;
}

/** Files/dirs never included in snapshots (adapter bookkeeping). */
export const SNAPSHOT_IGNORE = new Set(['.hennesey-sandbox.json', '.hennesey-dead']);

export function joinPath(a: string, b: string): string {
  if (!b) return a;
  return `${a.replace(/\/+$/, '')}/${b.replace(/^\/+/, '')}`;
}

export function relativeTo(root: string, p: string): string {
  const r = root.replace(/\/+$/, '');
  if (p === r) return '';
  if (!p.startsWith(`${r}/`)) throw new ValidationError(`${p} is outside ${root}`);
  return p.slice(r.length + 1);
}

async function walk(fs: FileOps, id: string, root: string, dir: string, out: TarEntry[]): Promise<void> {
  const entries = (await fs.listDir(id, dir)).sort((a, b) => a.path.localeCompare(b.path));
  for (const e of entries) {
    if (SNAPSHOT_IGNORE.has(e.name)) continue;
    const rel = relativeTo(root, e.path);
    if (e.type === 'dir') {
      out.push({ path: rel, type: 'dir' });
      await walk(fs, id, root, e.path, out);
    } else {
      const data = await fs.readFile(id, e.path);
      if (data) out.push({ path: rel, type: 'file', data });
    }
  }
}

export function buildPortableSnapshot(entries: TarEntry[], root: string, source: { provider: ProviderName; sandbox_id: string }): PortableSnapshot {
  const manifest: SnapshotManifest = {
    format: 'hennesey-portable-v1',
    root,
    files: entries
      .filter((e) => e.type === 'file')
      .map((e) => ({ path: e.path, size: e.data?.length ?? 0, sha256: sha256Hex(e.data ?? new Uint8Array()) })),
    created_at: new Date().toISOString(),
    source,
  };
  return { manifest, data: new Uint8Array(gzipSync(encodeTar(entries))) };
}

export async function snapshotViaFiles(fs: FileOps, id: string, root: string, source: { provider: ProviderName; sandbox_id: string }): Promise<PortableSnapshot> {
  const entries: TarEntry[] = [];
  await walk(fs, id, root, root, entries);
  return buildPortableSnapshot(entries, root, source);
}

/** Decode and integrity-check a portable snapshot against its manifest. */
export function unpackPortableSnapshot(snap: PortableSnapshot): TarEntry[] {
  if (snap.manifest?.format !== 'hennesey-portable-v1') throw new ValidationError('Not a hennesey-portable-v1 snapshot');
  const entries = decodeTar(new Uint8Array(gunzipSync(snap.data)));
  const byPath = new Map(entries.filter((e) => e.type === 'file').map((e) => [e.path, e]));
  for (const f of snap.manifest.files) {
    const e = byPath.get(f.path);
    if (!e) throw new ValidationError(`Snapshot is corrupt: ${f.path} listed in manifest but missing from archive`);
    if (sha256Hex(e.data ?? new Uint8Array()) !== f.sha256) throw new ValidationError(`Snapshot is corrupt: checksum mismatch for ${f.path}`);
  }
  return entries;
}

/** Make `root` exactly match the snapshot: write its files, delete files it does not contain. */
export async function restoreViaFiles(fs: FileOps, id: string, root: string, snap: PortableSnapshot): Promise<void> {
  const entries = unpackPortableSnapshot(snap);
  const keep = new Set(entries.filter((e) => e.type === 'file').map((e) => e.path));
  const existing: TarEntry[] = [];
  try {
    await walk(fs, id, root, root, existing);
  } catch {
    // root may not exist yet on a fresh sandbox
  }
  for (const e of existing) {
    if (e.type === 'file' && !keep.has(e.path)) await fs.deleteFile(id, joinPath(root, e.path));
  }
  for (const e of entries) {
    if (e.type === 'file') await fs.writeFile(id, joinPath(root, e.path), e.data ?? new Uint8Array());
  }
}

// ---------------------------------------------------------------- fast path for remote sandboxes
//
// Walking a workspace file by file costs one network call per file and per directory; on E2B a
// 100-file workspace took 98 s to snapshot (measured 2026-11-23). When the sandbox has a shell and
// GNU tar, it builds the archive itself: one command plus one download. The result is decoded and
// re-encoded with our own tar writer, so the snapshot format is identical to the slow path and any
// adapter can restore it. Any failure falls back to the file-by-file path.

export interface ShellOps extends FileOps {
  exec(id: string, cmd: string, opts?: { cwd?: string; timeoutMs?: number }): Promise<{ exitCode: number; stdout: string; stderr: string }>;
}

/** Quote for POSIX sh. */
export function shq(s: string): string {
  return `'${s.split("'").join(`'"'"'`)}'`;
}

/** Turn a gzip'd tar made by `tar -C root -czf - .` into snapshot entries (relative paths, bookkeeping dropped). */
export function entriesFromSandboxArchive(gz: Uint8Array): TarEntry[] {
  const out: TarEntry[] = [];
  for (const e of decodeTar(new Uint8Array(gunzipSync(gz)))) {
    const path = e.path.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
    if (!path || path === '.') continue;
    if (path.split('/').some((seg) => SNAPSHOT_IGNORE.has(seg))) continue;
    out.push({ ...e, path });
  }
  // Same order as the slow path: deterministic archives for identical workspaces.
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/** A workspace root we are willing to wipe and re-extract into (never `/`, never a top-level directory). */
const SAFE_ROOT = /^\/[^/\0]+\/[^\0]+$/;

export async function snapshotViaShell(ops: ShellOps, id: string, root: string, source: { provider: ProviderName; sandbox_id: string }): Promise<PortableSnapshot> {
  const tmp = `/tmp/hennesey-snap-${Date.now()}-${Math.random().toString(36).slice(2)}.tar.gz`;
  try {
    const r = await ops.exec(id, `tar --format=pax -C ${shq(root)} -czf ${shq(tmp)} .`, { timeoutMs: 300_000 });
    if (r.exitCode !== 0) throw new Error(r.stderr || `tar exited ${r.exitCode}`);
    const gz = await ops.readFile(id, tmp);
    if (!gz) throw new Error('archive missing');
    return buildPortableSnapshot(entriesFromSandboxArchive(gz), root, source);
  } catch {
    return snapshotViaFiles(ops, id, root, source);
  } finally {
    await ops.exec(id, `rm -f ${shq(tmp)}`).catch(() => undefined);
  }
}

export async function restoreViaShell(ops: ShellOps, id: string, root: string, snap: PortableSnapshot): Promise<void> {
  unpackPortableSnapshot(snap); // integrity check before touching the sandbox
  const clean = root.replace(/\/+$/, '');
  if (!SAFE_ROOT.test(clean)) return restoreViaFiles(ops, id, root, snap);
  const tmp = `/tmp/hennesey-restore-${Date.now()}-${Math.random().toString(36).slice(2)}.tar.gz`;
  try {
    await ops.writeFile(id, tmp, snap.data);
    const keep = [...SNAPSHOT_IGNORE].map((n) => `! -name ${shq(n)}`).join(' ');
    const cmd = [
      `mkdir -p ${shq(clean)}`,
      // make root match the snapshot exactly: remove everything except adapter bookkeeping
      `find ${shq(clean)} -mindepth 1 -maxdepth 1 ${keep} -exec rm -rf {} +`,
      `tar -xzf ${shq(tmp)} -C ${shq(clean)}`,
    ].join(' && ');
    const r = await ops.exec(id, cmd, { timeoutMs: 300_000 });
    if (r.exitCode !== 0) throw new Error(r.stderr || `restore exited ${r.exitCode}`);
  } catch {
    await restoreViaFiles(ops, id, root, snap);
  } finally {
    await ops.exec(id, `rm -f ${shq(tmp)}`).catch(() => undefined);
  }
}

export function toBytes(data: Uint8Array | string): Uint8Array {
  return typeof data === 'string' ? new TextEncoder().encode(data) : data;
}
