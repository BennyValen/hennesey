/**
 * Temporal integration: wrap an Activity so that
 *   - it holds the Hennesey lease of the workflow run (agent_run_id = Temporal workflow run id),
 *     surviving Activity retries on other workers (the retry claims the dead worker's lease);
 *   - its external effects go through the intent journal with an idempotency key that is
 *     stable across Activity attempts (`<workflowRunId>:<activityId>:<effect name>`), so a
 *     retry after a crash reconciles the unknown outcome instead of executing it twice.
 *
 * What Temporal already gives you (durable workflow state, Activity retries, timeouts) is
 * untouched. Hennesey adds the sandbox lease contract and the unknown-outcome window
 * INSIDE an Activity, which Temporal deliberately treats as opaque.
 *
 *   export const chargeCard = henneseyActivity(hn, async ({ run, effect }, orderId: string) =>
 *     effect('charge-card', { orderId }, () => stripe.charges.create(...)));
 */
import type { EffectOptions, Hennesey, Run } from 'hennesey';
import { acquireRunLease, forgetRunLease, releaseRunLease, type RunLeaseOptions } from './runlease.js';

export interface TemporalActivityInfo {
  workflowId: string;
  workflowRunId: string;
  activityId: string;
  activityType: string;
  attempt: number;
}

export interface HenneseyActivityContext {
  run: Run;
  info: TemporalActivityInfo;
  /** run.effect with a default idempotency key that is stable across Activity attempts. */
  effect<T>(name: string, params: unknown, fn: (params: any) => Promise<T> | T, opts?: EffectOptions<T>): Promise<T>;
  /** run.httpEffect with the same stable default key. */
  httpEffect<T = unknown>(name: string, req: { url: string; method?: string; headers?: Record<string, string>; body?: unknown; idempotencyKey?: string }): Promise<{ status: number; body: T }>;
}

export interface HenneseyActivityOptions extends RunLeaseOptions {
  /** Send Temporal Activity heartbeats this often (needed when the Activity has a heartbeatTimeout). Default 1000 ms. */
  temporalHeartbeatMs?: number;
  /** Keep the lease after the Activity returns (default false: release it for the next Activity). */
  keepLease?: boolean;
}

interface ActivityModule {
  Context: { current(): { info: any; heartbeat(details?: unknown): void } };
}

let activityModule: ActivityModule | null = null;
async function temporalActivity(): Promise<ActivityModule> {
  activityModule ??= (await import('@temporalio/activity' as string)) as ActivityModule;
  return activityModule;
}

export function henneseyActivity<A extends unknown[], R>(
  hn: Hennesey,
  fn: (ctx: HenneseyActivityContext, ...args: A) => Promise<R>,
  o: HenneseyActivityOptions = {},
): (...args: A) => Promise<R> {
  return async (...args: A): Promise<R> => {
    const { Context } = await temporalActivity();
    const actx = Context.current();
    const i = actx.info;
    const info: TemporalActivityInfo = {
      workflowId: i.workflowExecution.workflowId,
      workflowRunId: i.workflowExecution.runId,
      activityId: i.activityId,
      activityType: i.activityType,
      attempt: i.attempt,
    };
    const beat = setInterval(() => {
      try {
        actx.heartbeat({ hennesey: true });
      } catch {
        /* activity already completing */
      }
    }, o.temporalHeartbeatMs ?? 1000);
    beat.unref?.();
    const runId = info.workflowRunId;
    let ok = false;
    try {
      const run = await acquireRunLease(hn, runId, o);
      const key = (name: string) => `${info.workflowRunId}:${info.activityId}:${name}`;
      const ctx: HenneseyActivityContext = {
        run,
        info,
        effect: (name, params, f, eo = {}) => run.effect(name, params, f, { idempotencyKey: key(name), ...eo }),
        httpEffect: (name, req) => run.httpEffect(name, { ...req, idempotencyKey: req.idempotencyKey ?? key(name) }),
      };
      const result = await fn(ctx, ...args);
      ok = true;
      return result;
    } finally {
      clearInterval(beat);
      if (!o.keepLease) {
        if (ok) await releaseRunLease(runId);
        else forgetRunLease(runId); // keep the lease row: the retry claims it and reconciles
      }
    }
  };
}

export type { RunLeaseOptions };
