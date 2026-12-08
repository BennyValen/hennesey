/**
 * Lost answers (found by the chaos suite, bench/chaos; the failing seeds are kept in
 * bench/chaos/regressions.json):
 *
 *  - The effect's own answer is lost (the payment API took the request but the reply never came):
 *    recording "failed" made a retry charge the card twice. Now the function throws EffectUncertain,
 *    the entry becomes `unknown`, and the reconciler decides.
 *  - The control plane's answer is lost (to the intent, or to the outcome): the entry stayed
 *    `pending` and every retry was refused until the run timed out. Now the SDK knows what it did
 *    in this process and finishes the entry.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { MockAdapter } from '@hennesey/adapters';
import type { LocalControlPlane } from '@hennesey/local-server/node';
import { EffectUncertain, OutcomeUnknown, type Hennesey } from 'hennesey';
import { client, FAST_LEASE, startControlPlane } from './helpers.js';

let cp: LocalControlPlane;
beforeAll(async () => {
  cp = await startControlPlane();
});
afterAll(async () => {
  await cp?.close();
});

/**
 * A fetch that fails the next `times` matching calls: 'answer' delivers the request and throws away
 * the reply; 'request' never delivers it. The caller sees the same error either way.
 */
function losingFetch(match: (method: string, path: string) => boolean, times: number, lose: 'answer' | 'request' = 'answer'): { fetch: typeof fetch; lost: () => number } {
  let left = times;
  let lost = 0;
  const f: typeof fetch = async (input, init) => {
    const path = new URL(String(input instanceof Request ? input.url : input)).pathname;
    const hit = left > 0 && match(init?.method ?? 'GET', path);
    if (hit) {
      left--;
      lost++;
    }
    if (hit && lose === 'request') throw new TypeError('fetch failed (the request was lost)');
    const res = await fetch(input, init);
    if (hit) {
      await res.text();
      throw new TypeError('fetch failed (the answer was lost)');
    }
    return res;
  };
  return { fetch: f, lost: () => lost };
}

/** A card terminal with a ledger, whose replies can be lost after it has charged. */
function terminal() {
  const charges: string[] = [];
  let loseNext = 0;
  return {
    charges,
    loseNextReplies: (n: number) => void (loseNext = n),
    charge(ref: string): { id: string } {
      charges.push(ref);
      if (loseNext > 0) {
        loseNext--;
        throw new EffectUncertain('the terminal did not answer');
      }
      return { id: `ch_${charges.length}` };
    },
  };
}

function withReconciler(hn: Hennesey, t: ReturnType<typeof terminal>): Hennesey {
  hn.registerReconciler('card', async (entry) =>
    t.charges.includes(entry.idempotency_key ?? '') ? { result: 'happened', outcome: { id: 'reconciled' } } : { result: 'not_happened' },
  );
  return hn;
}

describe('the effect\'s answer is lost (EffectUncertain)', () => {
  it('the charge happened: the reconciler says so and nothing runs twice', async () => {
    const t = terminal();
    const hn = withReconciler(client(cp, { adapter: new MockAdapter() }), t);
    const run = await hn.startRun({ lease: FAST_LEASE });
    t.loseNextReplies(1);
    const out = await run.effect('charge', { amount: 5 }, () => t.charge('order-1:charge'), { effectType: 'card', idempotencyKey: 'order-1:charge' });
    expect(out).toEqual({ id: 'reconciled' });
    expect(t.charges).toEqual(['order-1:charge']);
    // A later retry of the same effect returns the reconciled outcome without charging.
    await run.effect('charge', { amount: 5 }, () => t.charge('order-1:charge'), { effectType: 'card', idempotencyKey: 'order-1:charge' });
    expect(t.charges).toHaveLength(1);
    const [entry] = await hn.journal(run.id);
    expect(entry.state).toBe('confirmed');
    expect(entry.resolved_by).toBe('reconciler');
    await run.complete();
  });

  it('the charge did not happen: the reconciler says so and it runs once more', async () => {
    const hn = client(cp, { adapter: new MockAdapter() });
    let calls = 0;
    hn.registerReconciler('card', async () => ({ result: 'not_happened' }));
    const run = await hn.startRun({ lease: FAST_LEASE });
    const out = await run.effect(
      'charge',
      {},
      () => {
        calls++;
        if (calls === 1) throw new EffectUncertain('connection reset before the request was sent');
        return { id: 'ch_1' };
      },
      { effectType: 'card', idempotencyKey: 'order-2:charge' },
    );
    expect(out).toEqual({ id: 'ch_1' });
    expect(calls).toBe(2);
    await run.complete();
  });

  it('no reconciler: the entry stays unknown and a human is asked', async () => {
    const hn = client(cp, { adapter: new MockAdapter() });
    const run = await hn.startRun({ lease: FAST_LEASE });
    await expect(
      run.effect('charge', {}, () => {
        throw new EffectUncertain('no answer');
      }, { effectType: 'payment-without-reconciler', idempotencyKey: 'order-3:charge' }),
    ).rejects.toBeInstanceOf(OutcomeUnknown);
    const [entry] = await hn.journal(run.id);
    expect(entry.state).toBe('unknown');
    const approvals = await hn.listApprovals({ runId: run.id });
    expect(approvals.map((a) => a.action)).toEqual(['hennesey.reconcile.charge']);
    run.stop();
  });
});

describe('the control plane\'s answer is lost', () => {
  it('lost outcome answers: a retry records the known outcome instead of being refused, and nothing runs twice', async () => {
    const t = terminal();
    // The outcome call is tried 4 times (1 + 3 retries); none of them arrives, so the entry stays pending.
    const lf = losingFetch((m, p) => m === 'POST' && p.endsWith('/outcome'), 4, 'request');
    const hn = client(cp, { adapter: new MockAdapter(), fetch: lf.fetch });
    const run = await hn.startRun({ lease: FAST_LEASE });
    const go = () => run.effect('charge', {}, () => t.charge('order-4:charge'), { effectType: 'card', idempotencyKey: 'order-4:charge' });
    await expect(go()).rejects.toThrow(/Cannot reach/);
    expect(lf.lost()).toBe(4);
    expect((await hn.journal(run.id))[0].state).toBe('pending');
    expect(await go()).toEqual({ id: 'ch_1' });
    expect(t.charges).toEqual(['order-4:charge']);
    const [entry] = await hn.journal(run.id);
    expect(entry.state).toBe('confirmed');
    await run.complete();
  });

  it('a lost intent answer: the retry runs the effect once (it never ran) instead of being refused', async () => {
    const t = terminal();
    const lf = losingFetch((m, p) => m === 'POST' && p === '/v1/journal', 1);
    const hn = client(cp, { adapter: new MockAdapter(), fetch: lf.fetch });
    const run = await hn.startRun({ lease: FAST_LEASE });
    const go = () => run.effect('charge', {}, () => t.charge('order-5:charge'), { effectType: 'card', idempotencyKey: 'order-5:charge' });
    await expect(go()).rejects.toThrow(/Cannot reach/);
    expect(t.charges).toEqual([]);
    expect((await hn.journal(run.id))[0].state).toBe('pending'); // the intent was written
    expect(await go()).toEqual({ id: 'ch_1' });
    expect(t.charges).toEqual(['order-5:charge']);
    await run.complete();
  });

  it('a pending entry this process did not write is still refused (recovery decides it)', async () => {
    const t = terminal();
    const hn = client(cp, { adapter: new MockAdapter() });
    const run = await hn.startRun({ lease: FAST_LEASE });
    let release!: () => void;
    const first = run.effect('slow', {}, () => new Promise<string>((r) => (release = () => r('done'))), { idempotencyKey: 'order-6:slow' });
    await new Promise((r) => setTimeout(r, 50));
    // Same key while the first is still running in this process: refused, not run twice.
    await expect(run.effect('slow', {}, () => t.charge('x'), { idempotencyKey: 'order-6:slow' })).rejects.toBeInstanceOf(OutcomeUnknown);
    release();
    expect(await first).toBe('done');
    expect(t.charges).toEqual([]);
    await run.complete();
  });
});

describe('a frozen previous owner (found by the chaos suite, 2026-12-08)', () => {
  it('the reconciler receives the current owner\'s fence, to present to a fence-checking API before it looks up', async () => {
    const hn = client(cp, { adapter: new MockAdapter() });
    let seen: { lease_id: string; worker_id: string; version: number } | undefined;
    hn.registerReconciler('card', async (_entry, ctx) => {
      seen = ctx.fence;
      return { result: 'happened', outcome: { id: 'ch_1' } };
    });
    const run = await hn.startRun({ lease: FAST_LEASE });
    await run.effect('charge', {}, () => {
      throw new EffectUncertain('no answer');
    }, { effectType: 'card', idempotencyKey: 'order-9:charge' });
    expect(seen).toBeDefined();
    expect(seen!.lease_id).toBe(run.fence.lease_id);
    expect(seen!.worker_id).toBe(run.fence.worker_id);
    expect(seen!.version).toBeGreaterThan(0);
    await run.complete();
  });

  it('a retry asks the reconciler first: a late charge from a frozen earlier owner is not repeated', async () => {
    const t = terminal();
    const hn = withReconciler(client(cp, { adapter: new MockAdapter() }), t);
    const run = await hn.startRun({ lease: FAST_LEASE });
    let calls = 0;
    const fail = () => {
      calls++;
      throw new Error('terminal said 500');
    };
    await expect(run.effect('charge', {}, fail, { effectType: 'card', idempotencyKey: 'order-10:charge' })).rejects.toThrow(/500/);
    t.charges.push('order-10:charge'); // the late request of a frozen earlier owner arrives
    const out = await run.effect('charge', {}, fail, { effectType: 'card', idempotencyKey: 'order-10:charge' });
    expect(out).toEqual({ id: 'reconciled' });
    expect(calls).toBe(1);
    expect((await hn.journal(run.id))[0].state).toBe('confirmed');
    await run.complete();
  });
});
