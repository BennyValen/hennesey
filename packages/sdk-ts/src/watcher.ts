/**
 * LeaseWatcher: tells workers subscribed to an agent run when its lease expires.
 * Expiry is lazy (no background jobs on free tiers), so the watcher's poll is itself
 * what triggers expiry evaluation. When `realtime` is configured and
 * @supabase/supabase-js is installed, it also listens for the control plane's
 * Realtime broadcast (push) of LeaseExpired.
 */
import type { SandboxLease } from '@hennesey/core';
import type { Hennesey } from './client.js';

export interface LeaseExpiredEvent {
  lease_id: string;
  sandbox_id: string;
  agent_run_id: string;
  worker_id: string;
  expires_at: string;
  version: number;
  via: 'poll' | 'realtime';
}

export interface WatchOptions {
  onExpired: (e: LeaseExpiredEvent) => void;
  intervalMs?: number;
  onError?: (err: Error) => void;
}

export class LeaseWatcher {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private seen = new Map<string, string>();
  private stopped = false;
  private unsubscribe: (() => void) | null = null;
  private delivered = new Set<string>();

  constructor(
    private hn: Hennesey,
    readonly runId: string,
    private o: WatchOptions,
  ) {}

  /**
   * Start polling for lease expiry.
   * @example
   * ```ts
   * watcher.start();
   * ```
   */
  start(): void {
    this.stopped = false;
    void this.poll();
    void this.subscribeRealtime();
  }

  /**
   * Stop polling.
   * @example
   * ```ts
   * watcher.stop();
   * ```
   */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.unsubscribe?.();
  }

  private emit(e: LeaseExpiredEvent) {
    const key = `${e.lease_id}:${e.version}`;
    if (this.delivered.has(key)) return;
    this.delivered.add(key);
    this.o.onExpired(e);
  }

  private async poll(): Promise<void> {
    if (this.stopped) return;
    try {
      const leases: SandboxLease[] = await this.hn.leases({ runId: this.runId });
      for (const l of leases) {
        const prev = this.seen.get(l.lease_id);
        this.seen.set(l.lease_id, l.state);
        if (l.state === 'expired' && prev !== 'expired' && prev !== undefined) {
          this.emit({
            lease_id: l.lease_id,
            sandbox_id: l.sandbox_id,
            agent_run_id: l.owner.agent_run_id,
            worker_id: l.owner.worker_id,
            expires_at: l.owner.expires_at,
            version: l.version,
            via: 'poll',
          });
        }
      }
    } catch (e) {
      this.o.onError?.(e as Error);
    }
    if (!this.stopped) {
      this.timer = setTimeout(() => void this.poll(), this.o.intervalMs ?? 2000);
      this.timer.unref?.();
    }
  }

  /** UNVERIFIED against a live Supabase project: optional push path. */
  private async subscribeRealtime(): Promise<void> {
    const rt = this.hn.config.realtime;
    if (!rt) return;
    try {
      const mod = (await import('@supabase/supabase-js' as string)) as { createClient: (url: string, key: string) => any };
      const { project_id } = await this.hn.whoami();
      const client = mod.createClient(rt.url, rt.key);
      const channel = client
        .channel(`hennesey:${project_id}:run:${this.runId}`)
        .on('broadcast', { event: 'LeaseExpired' }, (msg: { payload: Omit<LeaseExpiredEvent, 'via'> }) => this.emit({ ...msg.payload, via: 'realtime' }))
        .subscribe();
      this.unsubscribe = () => void client.removeChannel(channel);
    } catch (e) {
      this.o.onError?.(new Error(`Realtime unavailable, polling only: ${(e as Error).message}`));
    }
  }
}
