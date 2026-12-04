/**
 * Inngest integration: run an Inngest step under the Hennesey lease of the function run,
 * with its external effects journaled under idempotency keys that are stable across step
 * retries (`<inngest run id>:<step id>:<effect name>`).
 *
 * Inngest memoizes a step only once it returns. If the process dies inside a step (after
 * the side effect, before the return), Inngest retries the step; Hennesey's journal turns
 * that window into an `unknown` entry, reconciles it, and does not execute it twice.
 *
 *   inngest.createFunction({ id: 'checkout' }, { event: 'shop/checkout' }, async ({ event, step, runId }) => {
 *     const charge = await henneseyStep(hn, { step, runId }, 'charge', ({ httpEffect }) =>
 *       httpEffect('charge-card', { url: PAYMENTS_URL, body: { amount: event.data.amount } }));
 *   });
 */
import type { EffectOptions, Hennesey, Run } from 'hennesey';
import { acquireRunLease, forgetRunLease, releaseRunLease, type RunLeaseOptions } from './runlease.js';

export interface InngestStepTools {
  run<T>(id: string, fn: () => Promise<T> | T): Promise<unknown>;
}

export interface HenneseyStepContext {
  run: Run;
  stepId: string;
  inngestRunId: string;
  effect<T>(name: string, params: unknown, fn: (params: any) => Promise<T> | T, opts?: EffectOptions<T>): Promise<T>;
  httpEffect<T = unknown>(name: string, req: { url: string; method?: string; headers?: Record<string, string>; body?: unknown; idempotencyKey?: string }): Promise<{ status: number; body: T }>;
}

export interface HenneseyStepOptions extends RunLeaseOptions {
  /** Prefix for the Hennesey run id (default "inngest:"). */
  runIdPrefix?: string;
}

export async function henneseyStep<T>(
  hn: Hennesey,
  tools: { step: InngestStepTools; runId: string },
  stepId: string,
  fn: (ctx: HenneseyStepContext) => Promise<T>,
  o: HenneseyStepOptions = {},
): Promise<T> {
  const runId = `${o.runIdPrefix ?? 'inngest:'}${tools.runId}`;
  return (await tools.step.run(stepId, async () => {
    let ok = false;
    try {
      const run = await acquireRunLease(hn, runId, o);
      const key = (name: string) => `${tools.runId}:${stepId}:${name}`;
      const result = await fn({
        run,
        stepId,
        inngestRunId: tools.runId,
        effect: (name, params, f, eo = {}) => run.effect(name, params, f, { idempotencyKey: key(name), ...eo }),
        httpEffect: (name, req) => run.httpEffect(name, { ...req, idempotencyKey: req.idempotencyKey ?? key(name) }),
      });
      ok = true;
      return result;
    } finally {
      if (ok) await releaseRunLease(runId);
      else forgetRunLease(runId);
    }
  })) as T;
}

export type { RunLeaseOptions };
