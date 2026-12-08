/**
 * Throw this from an effect function when you cannot tell whether the action happened: the
 * request was sent, but the answer never came back (a timeout, a reset connection). The journal
 * entry is marked `unknown` and the effect's reconciler decides; without a reconciler, a human
 * is asked. Recording a failure instead would make a retry run the action a second time.
 * @example
 * ```ts
 * await run.effect('charge', order, async () => {
 *   try {
 *     return await payments.charge(order);
 *   } catch (e) {
 *     if (isTimeout(e)) throw new EffectUncertain('the payment API did not answer');
 *     throw e;
 *   }
 * }, { effectType: 'payment', idempotencyKey: `${order.id}:charge` });
 * ```
 */
export class EffectUncertain extends Error {
  readonly uncertain = true;
  constructor(message = 'the outcome of this effect is unknown', options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'EffectUncertain';
  }
}

/** True for `EffectUncertain`, and for any error that sets `uncertain: true` (for libraries that cannot import the class). */
export function isUncertain(err: unknown): boolean {
  return err instanceof EffectUncertain || (typeof err === 'object' && err !== null && (err as { uncertain?: unknown }).uncertain === true);
}
