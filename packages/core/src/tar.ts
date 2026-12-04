/**
 * Minimal, dependency-free POSIX tar (ustar + PAX long names) encoder/decoder.
 * Used for Hennesey-portable workspace snapshots. Compression (gzip) is done by
 * the caller so this module stays pure.
 */

export interface TarEntry {
  path: string;
  type: 'file' | 'dir';
  data?: Uint8Array;
  mode?: number;
  mtime?: number; // seconds
}

const enc = new TextEncoder();
const dec = new TextDecoder();

function writeString(buf: Uint8Array, offset: number, len: number, s: string) {
  const bytes = enc.encode(s);
  buf.set(bytes.subarray(0, len), offset);
}

function writeOctal(buf: Uint8Array, offset: number, len: number, n: number) {
  const s = n.toString(8).padStart(len - 1, '0') + '\0';
  writeString(buf, offset, len, s);
}

function header(name: string, size: number, type: string, mode: number, mtime: number): Uint8Array {
  const h = new Uint8Array(512);
  writeString(h, 0, 100, name);
  writeOctal(h, 100, 8, mode);
  writeOctal(h, 108, 8, 0);
  writeOctal(h, 116, 8, 0);
  writeOctal(h, 124, 12, size);
  writeOctal(h, 136, 12, mtime);
  h.fill(0x20, 148, 156); // checksum placeholder = spaces
  writeString(h, 156, 1, type);
  writeString(h, 257, 6, 'ustar\0');
  writeString(h, 263, 2, '00');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  writeString(h, 148, 8, sum.toString(8).padStart(6, '0') + '\0 ');
  return h;
}

function pad512(n: number): number {
  return (512 - (n % 512)) % 512;
}

function paxRecord(key: string, value: string): Uint8Array {
  const body = ` ${key}=${value}\n`;
  const len = enc.encode(body).length;
  let total = len + String(len).length;
  if (String(total).length !== String(len).length) total = len + String(total).length;
  return enc.encode(`${total}${body}`);
}

export function encodeTar(entries: TarEntry[]): Uint8Array {
  const chunks: Uint8Array[] = [];
  const now = Math.floor(Date.now() / 1000);
  for (const e of entries) {
    const name = e.type === 'dir' && !e.path.endsWith('/') ? `${e.path}/` : e.path;
    const data = e.type === 'file' ? (e.data ?? new Uint8Array()) : new Uint8Array();
    const mtime = e.mtime ?? now;
    if (enc.encode(name).length > 100) {
      const rec = paxRecord('path', name);
      chunks.push(header('PaxHeader', rec.length, 'x', 0o644, mtime), rec, new Uint8Array(pad512(rec.length)));
    }
    chunks.push(header(name.slice(0, 100), data.length, e.type === 'dir' ? '5' : '0', e.mode ?? (e.type === 'dir' ? 0o755 : 0o644), mtime));
    if (data.length) chunks.push(data, new Uint8Array(pad512(data.length)));
  }
  chunks.push(new Uint8Array(1024));
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

function readString(buf: Uint8Array, offset: number, len: number): string {
  const slice = buf.subarray(offset, offset + len);
  const nul = slice.indexOf(0);
  return dec.decode(nul === -1 ? slice : slice.subarray(0, nul));
}

function readOctal(buf: Uint8Array, offset: number, len: number): number {
  const s = readString(buf, offset, len).trim();
  return s ? parseInt(s, 8) : 0;
}

export function decodeTar(buf: Uint8Array): TarEntry[] {
  const out: TarEntry[] = [];
  let off = 0;
  let paxPath: string | null = null;
  while (off + 512 <= buf.length) {
    const h = buf.subarray(off, off + 512);
    if (h.every((b) => b === 0)) break;
    const size = readOctal(h, 124, 12);
    const type = String.fromCharCode(h[156] || 48);
    const prefix = readString(h, 345, 155);
    let name = readString(h, 0, 100);
    if (prefix) name = `${prefix}/${name}`;
    const dataStart = off + 512;
    const data = buf.slice(dataStart, dataStart + size);
    off = dataStart + size + pad512(size);
    if (type === 'x') {
      const text = dec.decode(data);
      const m = /\d+ path=([^\n]*)\n/.exec(text);
      if (m) paxPath = m[1];
      continue;
    }
    if (paxPath) {
      name = paxPath;
      paxPath = null;
    }
    if (type === '5') out.push({ path: name.replace(/\/$/, ''), type: 'dir', mode: readOctal(h, 100, 8) });
    else if (type === '0' || type === '\0' || type === '7') out.push({ path: name, type: 'file', data, mode: readOctal(h, 100, 8), mtime: readOctal(h, 136, 12) });
    // other types (symlinks, devices) are intentionally skipped
  }
  return out;
}
