import { errorFromJSON, ProviderUnavailable, type LeaseFence } from '@hennesey/core';

export interface HttpOptions {
  url: string;
  apiKey: string;
  timeoutMs?: number;
  fetch?: typeof fetch;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | undefined | null>;
  fence?: LeaseFence | null;
  raw?: Uint8Array;
  /** Retries on network errors / 502-504. Default: 3 for GET, 0 otherwise. */
  retries?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Thin JSON-over-HTTP client for the control plane. Errors come back as typed HenneseyErrors. */
export class HttpClient {
  readonly baseUrl: string;
  private apiKey: string;
  private timeoutMs: number;
  private f: typeof fetch;

  constructor(o: HttpOptions) {
    this.baseUrl = o.url.replace(/\/+$/, '');
    this.apiKey = o.apiKey;
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.f = o.fetch ?? fetch;
  }

  private url(path: string, query?: RequestOptions['query']): string {
    const u = new URL(path.startsWith('http') ? path : `${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    return u.toString();
  }

  async request<T = Record<string, unknown>>(method: string, path: string, o: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.apiKey}` };
    let body: BodyInit | undefined;
    if (o.raw) {
      headers['content-type'] = 'application/octet-stream';
      body = o.raw as unknown as BodyInit;
    } else if (o.body !== undefined) {
      headers['content-type'] = 'application/json';
      body = JSON.stringify(o.body);
    }
    if (o.fence) {
      headers['x-hennesey-lease-id'] = o.fence.lease_id;
      headers['x-hennesey-worker-id'] = o.fence.worker_id;
      headers['x-hennesey-lease-version'] = String(o.fence.version);
    }
    const retries = o.retries ?? (method === 'GET' ? 3 : 0);
    let lastErr: unknown;
    let rateLimitRetries = 0;
    for (let attempt = 0; attempt <= retries; attempt++) {
      let res: Response;
      try {
        res = await this.f(this.url(path, o.query), { method, headers, body, signal: AbortSignal.timeout(this.timeoutMs) });
      } catch (e) {
        lastErr = e;
        if (attempt < retries) {
          await sleep(100 * 2 ** attempt);
          continue;
        }
        throw new ProviderUnavailable(`Cannot reach the Hennesey control plane at ${this.baseUrl}: ${(e as Error).message}. Is it running? (try: hennesey dev)`, {
          url: this.baseUrl,
        });
      }
      if ((res.status === 502 || res.status === 503 || res.status === 504) && attempt < retries) {
        await sleep(100 * 2 ** attempt);
        continue;
      }
      // Rate limited: the request was rejected before doing anything, so retrying is always safe.
      if (res.status === 429 && rateLimitRetries < 6) {
        rateLimitRetries++;
        const retryAfter = Number(res.headers.get('retry-after') ?? '1');
        await res.text().catch(() => '');
        await sleep(Math.min(5000, Math.max(50, (Number.isFinite(retryAfter) ? retryAfter : 1) * 1000 * (0.5 + Math.random()))));
        attempt--;
        continue;
      }
      const text = await res.text();
      let parsed: unknown = {};
      if (text) {
        try {
          parsed = JSON.parse(text);
        } catch {
          parsed = { error: { code: 'InternalError', message: `Non-JSON response (HTTP ${res.status}): ${text.slice(0, 200)}` } };
        }
      }
      if (!res.ok) throw errorFromJSON(parsed, res.status);
      return parsed as T;
    }
    throw lastErr;
  }

  /** Raw bytes transfer (snapshot blobs). `url` may be absolute (signed storage URL) or a control-plane path. */
  async bytes(method: 'GET' | 'PUT' | 'POST', url: string, o: { body?: Uint8Array; headers?: Record<string, string> } = {}): Promise<Uint8Array> {
    const isControlPlane = url.startsWith('/');
    const headers: Record<string, string> = { ...(o.headers ?? {}) };
    if (isControlPlane) headers.authorization = `Bearer ${this.apiKey}`;
    if (o.body && !headers['content-type']) headers['content-type'] = 'application/gzip';
    const res = await this.f(isControlPlane ? `${this.baseUrl}${url}` : url, {
      method,
      headers,
      body: o.body as unknown as BodyInit | undefined,
      signal: AbortSignal.timeout(Math.max(this.timeoutMs, 120_000)),
    });
    const buf = new Uint8Array(await res.arrayBuffer());
    if (!res.ok) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder().decode(buf));
      } catch {
        parsed = { error: { code: 'ProviderUnavailable', message: `Blob transfer failed (HTTP ${res.status})` } };
      }
      throw errorFromJSON(parsed, res.status);
    }
    return buf;
  }
}
