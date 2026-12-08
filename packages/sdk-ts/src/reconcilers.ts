/**
 * Built-in reconcilers. A reconciler looks at the world after a crash and decides
 * whether an effect whose outcome is unknown actually happened.
 */
import { sha256Hex, type JournalEntry, type LeaseFence, type ReconcileResult, type SandboxAdapter } from '@hennesey/core';

export type ReconcileOutcome = ReconcileResult | { result: ReconcileResult; outcome?: unknown; note?: string };

export interface ReconcileContext {
  adapter: SandboxAdapter;
  sandboxId: string;
  fetch: typeof fetch;
  /** Secret headers (e.g. Authorization) to add when re-sending an HTTP effect; never stored in the journal. */
  httpHeaders?: (url: string) => Record<string, string> | undefined;
  /**
   * The current owner's fence. For an API that checks fences, present it to the API *before* looking up
   * (for example a lookup that carries the fence and makes the API refuse anything older). Otherwise a
   * frozen previous owner can still deliver its request after the lookup said "not happened".
   */
  fence?: LeaseFence;
}

export type Reconciler = (entry: JournalEntry, ctx: ReconcileContext) => Promise<ReconcileOutcome>;

export interface FsEffectParams {
  path: string;
  sandbox_path?: string;
  sha256?: string;
  /** State observed just before the effect (excluded from idempotency comparison). */
  $observed?: { previous_sha256?: string | null };
  /** Accepted for compatibility; prefer $observed.previous_sha256. */
  previous_sha256?: string | null;
}

const previousHash = (p: FsEffectParams) => p.$observed?.previous_sha256 ?? p.previous_sha256 ?? null;

/** fs.write: compare the file in the sandbox with the hash we intended to write. */
export const fsWriteReconciler: Reconciler = async (entry, ctx) => {
  const p = entry.params as FsEffectParams;
  const data = await ctx.adapter.readFile(ctx.sandboxId, p.sandbox_path ?? p.path);
  const h = data ? sha256Hex(data) : null;
  if (h && h === p.sha256) return { result: 'happened', outcome: { path: p.path, sha256: h }, note: 'file has exactly the intended content' };
  if (h === previousHash(p)) return { result: 'not_happened', note: data ? 'file still has its previous content' : 'file was never written' };
  return { result: 'cannot_tell', note: 'file has unexpected content (partial write, or another writer)' };
};

/** fs.delete: the file is gone (happened) or still has its old content (not happened). */
export const fsDeleteReconciler: Reconciler = async (entry, ctx) => {
  const p = entry.params as FsEffectParams;
  const data = await ctx.adapter.readFile(ctx.sandboxId, p.sandbox_path ?? p.path);
  if (!data) return { result: 'happened', note: 'file no longer exists' };
  if (previousHash(p) && sha256Hex(data) === previousHash(p)) return { result: 'not_happened', note: 'file still exists unchanged' };
  return { result: 'cannot_tell', note: 'file exists with different content' };
};

export interface HttpEffectParams {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  idempotency_key?: string;
  idempotency_header?: string;
}

/**
 * http: re-send the request with the SAME idempotency key. A provider that honours
 * idempotency keys either performs it now (it never happened) or replays the stored
 * response (it already happened); either way it has now happened once.
 * Without a key we cannot safely re-send, so the answer is cannot_tell.
 */
export const httpReconciler: Reconciler = async (entry, ctx) => {
  const p = entry.params as HttpEffectParams;
  const key = p.idempotency_key ?? entry.idempotency_key;
  if (!key) return { result: 'cannot_tell', note: 'no idempotency key, so re-sending could duplicate the call' };
  const res = await ctx.fetch(p.url, {
    method: p.method ?? 'POST',
    headers: {
      'content-type': 'application/json',
      ...(p.headers ?? {}),
      ...(ctx.httpHeaders?.(p.url) ?? {}),
      [p.idempotency_header ?? 'Idempotency-Key']: key,
    },
    body: p.body === undefined ? undefined : JSON.stringify(p.body),
  });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* keep text */
  }
  if (res.ok) return { result: 'happened', outcome: { status: res.status, body }, note: `re-sent with idempotency key ${key}; provider answered ${res.status}` };
  return { result: 'cannot_tell', note: `re-send answered HTTP ${res.status}` };
};

export const BUILTIN_RECONCILERS: Record<string, Reconciler> = {
  'fs.write': fsWriteReconciler,
  'fs.delete': fsDeleteReconciler,
  http: httpReconciler,
};

export function normalizeOutcome(o: ReconcileOutcome): { result: ReconcileResult; outcome?: unknown; note?: string } {
  return typeof o === 'string' ? { result: o } : o;
}
