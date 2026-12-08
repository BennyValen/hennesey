/**
 * Node.js host for the local server: `hennesey dev`, `hennesey demo`, the failure-injection suite and
 * `pnpm proof`. One process: PGlite (Postgres in WebAssembly, in memory or in a folder), snapshot blobs
 * in memory or on disk, and an HTTP listener. No accounts.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { InternalError } from '@hennesey/core';
import { ensureProjectWithKey } from './auth.js';
import { MemoryBlobStore, type BlobStore } from './blob.js';
import type { ServerOptions } from './context.js';
import type { Db } from './db.js';
import { createHandler, type HandlerExtras } from './handler.js';
import { runMigrations } from './migrations.js';
import { createPgliteDb } from './pglite.js';

export class FsBlobStore implements BlobStore {
  readonly kind = 'fs' as const;
  constructor(private root: string) {}
  private file(key: string) {
    const p = resolve(this.root, key);
    if (!p.startsWith(resolve(this.root))) throw new Error('Invalid blob key');
    return p;
  }
  async put(key: string, data: Uint8Array) {
    const p = this.file(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, data);
  }
  async get(key: string) {
    try {
      return new Uint8Array(await readFile(this.file(key)));
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
  async delete(key: string) {
    await rm(this.file(key), { force: true });
  }
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

/** Adapt a Fetch-API handler to a Node http listener. */
export function nodeListener(handler: (req: Request) => Promise<Response>) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      const host = req.headers.host ?? 'localhost';
      const url = `http://${host}${req.url ?? '/'}`;
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        if (Array.isArray(v)) v.forEach((x) => headers.append(k, x));
        else if (v !== undefined) headers.set(k, v);
      }
      const method = req.method ?? 'GET';
      const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(req);
      const response = await handler(new Request(url, { method, headers, body: body as unknown as BodyInit | undefined }));
      const out = Buffer.from(await response.arrayBuffer());
      const h: Record<string, string> = {};
      response.headers.forEach((v, k) => (h[k] = v));
      h['content-length'] = String(out.length);
      res.writeHead(response.status, h);
      res.end(out);
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify(new InternalError((e as Error).message).toJSON()));
    }
  };
}

export async function startServer(handler: (req: Request) => Promise<Response>, port = 0, host = '127.0.0.1'): Promise<{ server: Server; url: string; close: () => Promise<void> }> {
  const server = createServer(nodeListener(handler));
  server.keepAliveTimeout = 5_000;
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(port, host, () => ok());
  });
  const addr = server.address() as AddressInfo;
  const url = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${addr.port}`;
  return {
    server,
    url,
    close: () =>
      new Promise<void>((ok) => {
        server.closeAllConnections?.();
        server.close(() => ok());
      }),
  };
}

export const LOCAL_PROJECT_ID = 'prj_local';
export const DEFAULT_LOCAL_API_KEY = 'hk_local_dev_key_not_secret';

export interface LocalControlPlaneOptions {
  port?: number;
  host?: string;
  /** Directory for the PGlite database and snapshot blobs. null/undefined = fully in memory. */
  dataDir?: string | null;
  apiKey?: string;
  signingSecret?: string;
  log?: (msg: string) => void;
  clock?: () => number;
  /** Extra server options (snapshot retention, body limits). */
  server?: Partial<ServerOptions & HandlerExtras>;
  /** Start from an empty database (deletes dataDir/pgdata). */
  reset?: boolean;
  /** Use this database instead of PGlite (the benchmarks use real Postgres). close() closes it. */
  db?: Db;
}

export interface LocalControlPlane {
  url: string;
  apiKey: string;
  db: Db;
  handler: (req: Request) => Promise<Response>;
  close: () => Promise<void>;
}

function localSecret(dataDir: string | null | undefined): string {
  if (process.env.HENNESEY_SIGNING_SECRET) return process.env.HENNESEY_SIGNING_SECRET;
  if (!dataDir) return randomBytes(32).toString('hex');
  const f = join(dataDir, 'signing-secret');
  if (existsSync(f)) return readFileSync(f, 'utf8').trim();
  mkdirSync(dataDir, { recursive: true });
  const s = randomBytes(32).toString('hex');
  writeFileSync(f, s, { mode: 0o600 });
  return s;
}

/** Start a complete local server (PGlite + local blobs + HTTP). Zero accounts needed. */
export async function startLocalControlPlane(o: LocalControlPlaneOptions = {}): Promise<LocalControlPlane> {
  const dataDir = o.dataDir ? resolve(o.dataDir) : null;
  if (dataDir && o.reset) rmSync(join(dataDir, 'pgdata'), { recursive: true, force: true });
  if (dataDir) mkdirSync(dataDir, { recursive: true });
  const db = o.db ?? (await createPgliteDb(dataDir ? join(dataDir, 'pgdata') : undefined));
  await runMigrations(db, o.log);
  const apiKey = o.apiKey ?? process.env.HENNESEY_API_KEY ?? DEFAULT_LOCAL_API_KEY;
  await ensureProjectWithKey(db, LOCAL_PROJECT_ID, 'Local development', apiKey);
  const handler = createHandler({
    db,
    signingSecret: o.signingSecret ?? localSecret(dataDir),
    blobStore: dataDir ? new FsBlobStore(join(dataDir, 'blobs')) : new MemoryBlobStore(),
    clock: o.clock,
    log: o.log,
    ...o.server,
  });
  const srv = await startServer(handler, o.port ?? 0, o.host ?? '127.0.0.1');
  return {
    url: srv.url,
    apiKey,
    db,
    handler,
    close: async () => {
      await srv.close();
      await db.close();
    },
  };
}
