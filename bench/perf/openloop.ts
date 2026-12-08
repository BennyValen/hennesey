/**
 * An open-loop load generator: requests start on a fixed schedule (constant arrival rate), whether or
 * not earlier ones have finished, and each latency is measured from the moment the request was
 * SCHEDULED to start. A slow server therefore shows up as queueing delay instead of quietly lowering
 * the request rate (the "coordinated omission" mistake of closed-loop benchmarks).
 *
 * k6's constant-arrival-rate executor does the same for the large lease tests in CI; this runner is
 * for local smoke runs and for measurements that need the SDK.
 */
const now = () => performance.now();

export interface OpenLoopResult {
  /** Milliseconds from scheduled start to completion, successful requests only. */
  latencies: number[];
  ok: number;
  errors: number;
  errorKinds: Record<string, number>;
  /** Requests that could not even start on time because maxInFlight was reached. */
  dropped: number;
  achievedRate: number;
  wallMs: number;
}

export async function openLoop(o: { rate: number; durationMs: number; warmupMs?: number; maxInFlight?: number; fn: (i: number) => Promise<void> }): Promise<OpenLoopResult> {
  const interval = 1000 / o.rate;
  const warm = o.warmupMs ?? 0;
  const total = Math.floor(((o.durationMs + warm) / 1000) * o.rate);
  const res: OpenLoopResult = { latencies: [], ok: 0, errors: 0, errorKinds: {}, dropped: 0, achievedRate: 0, wallMs: 0 };
  const t0 = now();
  let inFlight = 0;
  const pending: Array<Promise<void>> = [];
  for (let i = 0; i < total; i++) {
    const scheduled = t0 + i * interval;
    const wait = scheduled - now();
    if (wait > 1) await new Promise((r) => setTimeout(r, wait));
    const measured = scheduled - t0 >= warm;
    if (o.maxInFlight && inFlight >= o.maxInFlight) {
      if (measured) res.dropped++;
      continue;
    }
    inFlight++;
    pending.push(
      o
        .fn(i)
        .then(
          () => {
            if (!measured) return;
            res.ok++;
            res.latencies.push(now() - scheduled);
          },
          (e: unknown) => {
            if (!measured) return;
            res.errors++;
            const k = (e as { code?: string })?.code ?? (e as Error)?.name ?? 'Error';
            res.errorKinds[k] = (res.errorKinds[k] ?? 0) + 1;
          },
        )
        .finally(() => inFlight--),
    );
  }
  await Promise.all(pending);
  res.wallMs = now() - t0 - warm;
  res.achievedRate = (res.ok + res.errors) / (o.durationMs / 1000);
  return res;
}
