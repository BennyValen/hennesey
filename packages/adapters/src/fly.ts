/**
 * Fly.io Sprites adapter, written against the Sprites OpenAPI spec v0.1.12
 * (https://docs.fly.io/sprites/api/openapi.json, read 2026-11-23). Plain fetch, no SDK.
 *   POST   /v1/sprites {name}                     create (status: cold | warm | running)
 *   GET    /v1/sprites/{name}                     get
 *   DELETE /v1/sprites/{name}                     destroy
 *   POST   /v1/sprites/{name}/exec?cmd=..&dir=..  run a command (non-TTY)
 *   GET    /v1/sprites/{name}/fs/read?path=       read bytes
 *   PUT    /v1/sprites/{name}/fs/write?path=&mkdir=true   write bytes (max 16 MiB)
 *   GET    /v1/sprites/{name}/fs/list?path=       list
 *   DELETE /v1/sprites/{name}/fs/delete {path, workingDir, recursive, asRoot}
 *   POST   /v1/sprites/{name}/checkpoint {comment}            -> NDJSON stream
 *   POST   /v1/sprites/{name}/checkpoints/{id}/restore        -> NDJSON stream
 * Sprites sleep when idle (warm/cold) and wake on the next request, so "alive" means
 * "exists", not "status = running".
 * UNVERIFIED items (no live account was available) are marked inline and in PROGRESS.md.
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
import { restoreViaShell, shq, snapshotViaShell, toBytes } from './portable.js';

/**
 * Decode the body of `POST /v1/sprites/{name}/exec` (verified 2026-11-23, not in the OpenAPI spec):
 * a stream of chunks, each starting with a marker byte: 0x01 = stdout, 0x02 = stderr,
 * 0x03 = exit code (the single byte that follows). Chunks carry no length, so output that itself
 * contains bytes 0x01-0x03 cannot be told apart; text output is unaffected.
 */
export function parseSpritesExecOutput(body: Uint8Array): ExecResult {
  const out: number[] = [];
  const err: number[] = [];
  let stream: number[] | null = null;
  let exitCode: number | null = null;
  for (let i = 0; i < body.length; i++) {
    const b = body[i];
    if (b === 0x01) stream = out;
    else if (b === 0x02) stream = err;
    else if (b === 0x03 && i + 1 < body.length) {
      exitCode = body[++i];
      stream = null;
    } else (stream ?? out).push(b);
  }
  const dec = new TextDecoder();
  return { exitCode: exitCode ?? 0, stdout: dec.decode(new Uint8Array(out)), stderr: dec.decode(new Uint8Array(err)) };
}

export interface FlySpritesAdapterOptions {
  /** Sprites API token. Default: env SPRITES_TOKEN (our chosen name; Fly documents no standard one). */
  token?: string;
  /** Default https://api.sprites.dev (or env SPRITES_API_URL). */
  baseUrl?: string;
  fetch?: typeof fetch;
}

export class FlySpritesAdapter implements SandboxAdapter {
  readonly provider = 'fly' as const;
  private base: string;
  private token: string;
  private f: typeof fetch;

  constructor(o: FlySpritesAdapterOptions = {}) {
    this.base = (o.baseUrl ?? process.env.SPRITES_API_URL ?? 'https://api.sprites.dev').replace(/\/$/, '');
    this.token = o.token ?? process.env.SPRITES_TOKEN ?? '';
    this.f = o.fetch ?? fetch;
  }

  private async req(method: string, path: string, init: { query?: Array<[string, string]>; body?: BodyInit; json?: unknown } = {}): Promise<Response> {
    if (!this.token) throw new ProviderUnavailable('Fly Sprites adapter needs a token: set SPRITES_TOKEN (create one with the `sprite` CLI: `sprite login`, then `sprite keyring`)');
    const url = new URL(`${this.base}${path}`);
    for (const [k, v] of init.query ?? []) url.searchParams.append(k, v);
    const headers: Record<string, string> = { Authorization: `Bearer ${this.token}` }; // bearerAuth per OpenAPI
    let body = init.body;
    if (init.json !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(init.json);
    } else if (body !== undefined) headers['content-type'] = 'application/octet-stream';
    let res: Response;
    try {
      res = await this.f(url, { method, headers, body });
    } catch (e) {
      throw new ProviderUnavailable(`Sprites API unreachable: ${(e as Error).message}`);
    }
    if (res.status >= 500) throw new ProviderUnavailable(`Sprites API ${method} ${path} -> HTTP ${res.status}`);
    return res;
  }

  private async ok(res: Response, what: string): Promise<Response> {
    if (res.status === 404) throw new NotFound(`Sprites: ${what} not found`);
    if (res.status === 401 && /^(FlyV1\s|fm\d_)/.test(this.token)) {
      // Verified 2026-11-23: api.sprites.dev rejects Fly.io org tokens in every header form.
      throw new ProviderUnavailable(
        'Sprites: SPRITES_TOKEN is a Fly.io token (starts with "FlyV1"/"fm2_"), but the Sprites API only accepts a Sprites token. ' +
          'Create one with the `sprite` CLI: `sprite login`, then `sprite keyring` (press v to show the token).',
      );
    }
    if (!res.ok) throw new ProviderUnavailable(`Sprites: ${what} failed (HTTP ${res.status}): ${await res.text()}`);
    return res;
  }

  private static async drainNdjson(res: Response): Promise<Array<Record<string, unknown>>> {
    const text = await res.text();
    const events = text
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => {
        try {
          return JSON.parse(l) as Record<string, unknown>;
        } catch {
          return { type: 'info', raw: l };
        }
      });
    const err = events.find((e) => e.type === 'error');
    if (err) throw new ProviderUnavailable(`Sprites: ${String(err.error ?? 'operation failed')}`);
    return events;
  }

  async create(opts: CreateSandboxOptions = {}): Promise<SandboxHandle> {
    // Names start with `hn-` so cleanup can find sprites Hennesey created.
    const name = (opts.id ? `hn-${opts.id}` : newId('hn')).toLowerCase().replace(/[^a-z0-9-]/g, '-');
    const res = await this.ok(await this.req('POST', '/v1/sprites', { json: { name } }), 'create sprite');
    const body = (await res.json()) as { name: string; id: string; url?: string };
    const workspacePath = opts.workspacePath ?? '/home/sprite/workspace'; // home is /home/sprite (verified 2026-11-23)
    await this.exec(body.name, `mkdir -p ${workspacePath}`).catch(() => undefined);
    return { id: body.name, provider: 'fly', workspacePath, metadata: { sprite_id: body.id, url: body.url } };
  }

  /** Sprites checkpoint the whole machine; the checkpoint id (e.g. "v7") is the ref. */
  async pause(id: string): Promise<SnapshotRef> {
    const res = await this.ok(await this.req('POST', `/v1/sprites/${encodeURIComponent(id)}/checkpoint`, { json: { comment: 'hennesey' } }), 'checkpoint');
    const events = await FlySpritesAdapter.drainNdjson(res);
    // Verified 2026-11-23: the stream has an info event whose data reads "  ID: v2".
    let ref = events.map((e) => /\bID:\s*(v\d+)\b/.exec(String(e.data ?? ''))?.[1]).find(Boolean);
    if (!ref) {
      // The list also contains a pseudo-entry "Current" with the same timestamp: pick the highest vN.
      const list = (await (await this.ok(await this.req('GET', `/v1/sprites/${encodeURIComponent(id)}/checkpoints`), 'list checkpoints')).json()) as Array<{ id: string }>;
      ref = list
        .map((c) => c.id)
        .filter((cid) => /^v\d+$/.test(cid))
        .sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)))[0];
    }
    if (!ref) throw new ProviderUnavailable('Sprites: could not determine checkpoint id');
    return { provider: 'fly', ref, created_at: new Date().toISOString(), sandbox_id: id };
  }

  async resume(id: string, snap: SnapshotRef): Promise<void> {
    const res = await this.ok(
      await this.req('POST', `/v1/sprites/${encodeURIComponent(id)}/checkpoints/${encodeURIComponent(snap.ref)}/restore`), // UNVERIFIED: request body
      'restore checkpoint',
    );
    await FlySpritesAdapter.drainNdjson(res);
  }

  async getState(id: string): Promise<ProcessManifest> {
    const r = await this.exec(id, 'ps -eo pid= 2>/dev/null || true');
    return {
      open_files: [],
      running_pids: r.stdout
        .split(/\s+/)
        .filter((x) => /^\d+$/.test(x))
        .map(Number),
      browser_sessions: [],
    };
  }

  async isAlive(id: string): Promise<boolean> {
    try {
      const res = await this.req('GET', `/v1/sprites/${encodeURIComponent(id)}`);
      if (!res.ok) return false;
      const body = (await res.json()) as { status?: string };
      return ['cold', 'warm', 'running'].includes(body.status ?? '');
    } catch {
      return false;
    }
  }

  async exec(id: string, cmd: string, opts: ExecOptions = {}): Promise<ExecResult> {
    // `sh -c`, not `bash -lc`: the sprite's .bashrc prints warnings on stderr (verified 2026-11-23).
    const script = opts.background ? `nohup sh -c ${shq(cmd)} >/dev/null 2>&1 & echo $!` : cmd;
    const query: Array<[string, string]> = [
      ['cmd', 'sh'],
      ['cmd', '-c'],
      ['cmd', script],
    ];
    if (opts.cwd) query.push(['dir', opts.cwd]);
    for (const [k, v] of Object.entries(opts.env ?? {})) query.push(['env', `${k}=${v}`]);
    const res = await this.ok(await this.req('POST', `/v1/sprites/${encodeURIComponent(id)}/exec`, { query }), 'exec');
    const r = parseSpritesExecOutput(new Uint8Array(await res.arrayBuffer()));
    const pid = opts.background ? Number(r.stdout.trim()) : undefined;
    return { ...r, ...(pid ? { pid } : {}) };
  }

  async readFile(id: string, path: string): Promise<Uint8Array | null> {
    const res = await this.req('GET', `/v1/sprites/${encodeURIComponent(id)}/fs/read`, { query: [['path', path]] });
    if (res.status === 404) return null;
    await this.ok(res, `read ${path}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  async writeFile(id: string, path: string, data: Uint8Array | string): Promise<void> {
    const res = await this.req('PUT', `/v1/sprites/${encodeURIComponent(id)}/fs/write`, {
      query: [
        ['path', path],
        ['mkdir', 'true'],
      ],
      body: toBytes(data) as unknown as BodyInit,
    });
    await this.ok(res, `write ${path}`);
  }

  async deleteFile(id: string, path: string): Promise<void> {
    const res = await this.req('DELETE', `/v1/sprites/${encodeURIComponent(id)}/fs/delete`, { json: { path, workingDir: '/', recursive: false, asRoot: false } });
    if (res.status === 404) return;
    await this.ok(res, `delete ${path}`);
  }

  async listDir(id: string, path: string): Promise<DirEntry[]> {
    const res = await this.req('GET', `/v1/sprites/${encodeURIComponent(id)}/fs/list`, { query: [['path', path]] });
    if (res.status === 404) return [];
    await this.ok(res, `list ${path}`);
    const body = (await res.json()) as { entries?: Array<{ name: string; path?: string; isDir?: boolean; type?: string; size?: number }> };
    const base = path.replace(/\/+$/, '');
    return (body.entries ?? []).map((e) => ({
      name: e.name,
      path: e.path ?? `${base}/${e.name}`,
      type: e.isDir || e.type === 'dir' || e.type === 'directory' ? ('dir' as const) : ('file' as const),
      size: e.size,
    }));
  }

  async snapshotWorkspace(id: string, path: string): Promise<PortableSnapshot> {
    // Sprites have GNU tar (verified): the sprite builds the archive itself; file-by-file fallback.
    return snapshotViaShell(this, id, path, { provider: 'fly', sandbox_id: id });
  }

  async restoreWorkspace(id: string, path: string, snap: PortableSnapshot): Promise<void> {
    await restoreViaShell(this, id, path, snap);
  }

  async listSandboxes(): Promise<import('@hennesey/core').ListedSandbox[]> {
    const out: import('@hennesey/core').ListedSandbox[] = [];
    let token: string | undefined;
    do {
      const query: Array<[string, string]> = [['prefix', 'hn-'], ['max_results', '500']];
      if (token) query.push(['continuation_token', token]);
      const res = await this.ok(await this.req('GET', '/v1/sprites', { query }), 'list sprites');
      const body = (await res.json()) as { sprites?: Array<{ name: string; status?: string; created_at?: string }>; next_continuation_token?: string; has_more?: boolean };
      for (const s of body.sprites ?? []) out.push({ id: s.name, provider: 'fly', createdAt: s.created_at ?? null, state: s.status ?? null });
      token = body.has_more ? body.next_continuation_token : undefined;
    } while (token);
    return out;
  }

  async destroy(id: string): Promise<void> {
    const res = await this.req('DELETE', `/v1/sprites/${encodeURIComponent(id)}`);
    if (res.status === 404) return;
    await this.ok(res, 'delete sprite');
  }
}
