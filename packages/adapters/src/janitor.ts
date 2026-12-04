/**
 * Never leave paid sandboxes running.
 *
 * - SandboxJanitor: wraps adapters so every sandbox created through them is recorded, and
 *   destroys all of them on demand (test afterAll) and on process exit / Ctrl+C.
 * - cleanupSandboxes: lists the sandboxes an adapter created for Hennesey and destroys the
 *   ones no active lease is using (used by `hennesey doctor --cleanup`).
 */
import type { ListedSandbox, SandboxAdapter } from '@hennesey/core';

export class SandboxJanitor {
  private created = new Map<string, { adapter: SandboxAdapter; id: string }>();
  private hooked = false;

  /** Returns a proxy of `adapter` whose create() records the sandbox for later destruction. */
  watch<A extends SandboxAdapter>(adapter: A): A {
    const track = (target: SandboxAdapter, id: string) => this.track(target, id);
    const untrack = (target: SandboxAdapter, id: string) => this.created.delete(`${target.provider}:${id}`);
    return new Proxy(adapter, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver);
        if (prop === 'create' && typeof value === 'function') {
          return async (...args: unknown[]) => {
            const handle = await (value as (...a: unknown[]) => Promise<{ id: string }>).apply(target, args);
            track(target, handle.id);
            return handle;
          };
        }
        if (prop === 'destroy' && typeof value === 'function') {
          // Destroyed through the proxy: nothing left to clean up later.
          return async (id: string) => {
            await (value as (id: string) => Promise<void>).call(target, id);
            untrack(target, id);
          };
        }
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  track(adapter: SandboxAdapter, id: string): void {
    this.created.set(`${adapter.provider}:${id}`, { adapter, id });
  }

  get count(): number {
    return this.created.size;
  }

  ids(): string[] {
    return [...this.created.values()].map((c) => `${c.adapter.provider}/${c.id}`);
  }

  /** Destroy everything recorded. Never throws; returns what could not be destroyed. */
  async destroyAll(): Promise<string[]> {
    const failed: string[] = [];
    await Promise.all(
      [...this.created.entries()].map(async ([key, { adapter, id }]) => {
        try {
          await adapter.destroy(id);
          this.created.delete(key);
        } catch (e) {
          // Already gone (destroyed elsewhere, or expired at the provider) is the outcome we wanted.
          if ((e as { code?: string }).code === 'NotFound') this.created.delete(key);
          else failed.push(`${adapter.provider}/${id}: ${(e as Error).message}`);
        }
      }),
    );
    return failed;
  }

  /** Best-effort destruction on Ctrl+C / termination (paid sandboxes must not outlive a test). */
  installExitHooks(): void {
    if (this.hooked) return;
    this.hooked = true;
    const handler = (signal: NodeJS.Signals) => {
      void this.destroyAll().finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    };
    process.once('SIGINT', handler);
    process.once('SIGTERM', handler);
  }
}

export interface CleanupResult {
  provider: string;
  listed: number;
  destroyed: string[];
  kept: Array<{ id: string; reason: string }>;
  failed: Array<{ id: string; error: string }>;
}

/**
 * Destroy Hennesey-created sandboxes that no active lease uses.
 * `inUse` = sandbox ids with an active/transferring lease (from the control plane).
 */
export async function cleanupSandboxes(
  adapter: SandboxAdapter,
  inUse: Set<string>,
  o: { dryRun?: boolean; includeActive?: boolean; olderThanMs?: number; now?: number } = {},
): Promise<CleanupResult> {
  const result: CleanupResult = { provider: adapter.provider, listed: 0, destroyed: [], kept: [], failed: [] };
  if (!adapter.listSandboxes) {
    result.kept.push({ id: '*', reason: `the ${adapter.provider} adapter cannot list sandboxes` });
    return result;
  }
  const list: ListedSandbox[] = await adapter.listSandboxes();
  result.listed = list.length;
  const now = o.now ?? Date.now();
  for (const s of list) {
    if (!o.includeActive && inUse.has(s.id)) {
      result.kept.push({ id: s.id, reason: 'an active lease is using it' });
      continue;
    }
    if (o.olderThanMs && !s.createdAt) {
      result.kept.push({ id: s.id, reason: 'creation time unknown, so it may be new' });
      continue;
    }
    if (o.olderThanMs && s.createdAt && now - Date.parse(s.createdAt) < o.olderThanMs) {
      result.kept.push({ id: s.id, reason: 'created too recently' });
      continue;
    }
    if (o.dryRun) {
      result.kept.push({ id: s.id, reason: 'dry run' });
      continue;
    }
    try {
      await adapter.destroy(s.id);
      result.destroyed.push(s.id);
    } catch (e) {
      result.failed.push({ id: s.id, error: (e as Error).message });
    }
  }
  return result;
}
