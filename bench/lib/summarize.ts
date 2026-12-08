/** Shrinks a control-plane response to the fields the checkers need (shared by worker and proxy). */
export interface LeaseSummary {
  lease_id: string;
  sandbox_id: string;
  state: string;
  version: number;
  osv: number;
  ttl_ms: number;
  worker: string;
  acquired_at: number;
  expires_at: number;
  previous_owner: string | null;
}

export interface ErrorSummary {
  code: string | null;
  details: Record<string, unknown> | null;
}

export function summarize(status: number, text: string): LeaseSummary | ErrorSummary | Record<string, unknown> | null {
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(text);
  } catch {
    return null;
  }
  if (status >= 400) {
    const e = j.error as { code?: string; details?: Record<string, unknown> } | undefined;
    return { code: e?.code ?? null, details: e?.details ?? null };
  }
  const lease = (j.lease ?? null) as null | {
    lease_id: string;
    sandbox_id: string;
    state: string;
    version: number;
    owner_since_version: number;
    ttl_ms: number;
    owner: { worker_id: string; acquired_at: string; expires_at: string };
  };
  if (lease) {
    return {
      lease_id: lease.lease_id,
      sandbox_id: lease.sandbox_id,
      state: lease.state,
      version: lease.version,
      osv: lease.owner_since_version,
      ttl_ms: lease.ttl_ms,
      worker: lease.owner.worker_id,
      acquired_at: Date.parse(lease.owner.acquired_at),
      expires_at: Date.parse(lease.owner.expires_at),
      previous_owner: (j.previous_owner as string) ?? null,
    } satisfies LeaseSummary;
  }
  const entry = (j.entry ?? null) as null | { entry_id: string; state: string; idempotency_key: string | null; attempts: number };
  if (entry) return { entry_id: entry.entry_id, state: entry.state, key: entry.idempotency_key, attempts: entry.attempts, existing: j.existing ?? null, retry: j.retry ?? null };
  return {};
}
