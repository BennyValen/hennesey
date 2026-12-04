# Hennesey with Temporal (and Inngest)

Short version: **keep Temporal.** Hennesey does not replace it and does not try to. It adds a contract for the one thing Temporal deliberately leaves opaque: what happens *inside* an Activity, on the agent's computer, when the worker running it dies.

## What Temporal already does well

If your agent is a Temporal workflow, Temporal gives you durable workflow state, replay, timers, retries with backoff, Activity timeouts and heartbeats, signals and queries, visibility, and years of production hardening. Hennesey does none of that. Nothing on this page is a reason to move workflow logic out of Temporal.

## The gap

Temporal runs Activities **at least once**. Its documentation says so plainly, and asks you to make Activities idempotent. That is the right design for an orchestrator, and it leaves three problems to you when the Activity drives a sandbox:

1. **The unknown-outcome window.** A worker charges a card, then dies before the Activity returns. Temporal retries the Activity. The retry cannot tell whether the charge happened, so either you wrote your own idempotency layer, or the card is charged twice.
2. **Zombie attempts.** When a worker misses its heartbeat timeout, Temporal schedules a retry on another worker. The first worker may still be running (a long GC pause, a network partition). Temporal stops accepting its result, but it cannot stop its side effects. For a while, two attempts can drive the same sandbox.
3. **Who owns the sandbox.** Temporal knows about workflows and Activities, not about the sandbox a run is using. Which worker may touch it, which files it changed, and what state it was in when the worker died are outside Temporal's model.

You can solve all three with Temporal alone: an idempotency table, a mutex workflow, provider idempotency keys, careful heartbeat handling. Many teams do. Hennesey packages those solutions as one tested contract plus an audit trail. If you are happy maintaining your own, you may not need us.

## What Hennesey adds inside an Activity

`henneseyActivity` (from `@hennesey/integrations/temporal`) wraps an Activity function:

```ts
import { henneseyActivity } from '@hennesey/integrations/temporal';

export const chargeCard = henneseyActivity(hn, async ({ httpEffect }, orderId: string, amount: number) => {
  const res = await httpEffect('charge-card', { url: PAYMENTS_URL, body: { orderId, amount } });
  return res.body.id;
});
// Register chargeCard with your Temporal Worker as usual. The workflow code does not change.
```

- **A lease per workflow run.** The Hennesey run id is the Temporal workflow run id. A retry on another worker claims the dead worker's lease, so the sandbox moves with the run.
- **Fencing.** A zombie attempt's calls carry an old lease version and are rejected with `LeaseLost`, including the side effect it was about to start.
- **Journaled effects with stable keys.** Each effect gets the idempotency key `<workflow run id>:<activity id>:<effect name>`, identical on every attempt. A retry finds the entry `unknown`, reconciles it (here: re-sends with the same idempotency key, so the payment provider de-duplicates), and returns the recorded result.
- **Temporal heartbeats are sent for you** (default every second) so you can set a short `heartbeatTimeout`.
- **Approvals, compensation and audit**, if you use them, work as everywhere else in Hennesey.

## What it costs you

- **Another service and database** to run (free tiers work, but it is one more thing).
- **Latency per effect.** Each effect writes an intent before it runs and an outcome after. Locally that is a few milliseconds. On our free-tier Vercel + Supabase deployment a control-plane call takes about 135 ms when the function runs in the database's region, and seconds when it does not (docs/benchmarks.md). Journal calls were not measured separately on the live deployment, so treat roughly 0.3 s per effect as an estimate, not a measurement.
- **It fails closed.** If the control plane is unreachable, an effect does not start. That is the point, but it is a new way for an Activity to fail.
- **Recovery waits for the lease TTL.** A retry can claim the lease only after the dead worker's lease expires (2 s TTL in the test; 20 s by default).

## How this was tested

`packages/integrations/test/temporal.test.ts` (it doubles as the runnable example):

- A real Temporal dev server (Temporal CLI 1.10.1 via `@temporalio/testing`), a real Temporal Worker in a child process, the workflow and Activity in `packages/integrations/test/temporal/`.
- The Activity charges a fake payment server, which honours idempotency keys, and the worker kills itself with `SIGKILL` right after the charge, before recording it.
- Temporal notices the missed heartbeat and retries the Activity on a second worker. The test checks: the charge was created once, the workflow result came from attempt 2 or later, the journal entry is `confirmed` with `resolved_by: reconciler`, and the audit trail shows `lease_acquired`, `lease_claimed`, `effect_reconciled`.

Run it with `pnpm vitest run packages/integrations/test/temporal.test.ts` (about 30 s; downloads the Temporal CLI the first time).

**Not tested:** Temporal Cloud, the Temporal Python SDK (there is no Python integration yet), workflows with many concurrent Activities sharing one sandbox, and Activity cancellation.

## Inngest

The same idea for Inngest steps. Inngest memoizes a step's result once it returns; if the process dies inside the step, the step runs again.

```ts
import { henneseyStep } from '@hennesey/integrations/inngest';

inngest.createFunction({ id: 'checkout', triggers: { event: 'shop/checkout' } }, async ({ event, step, runId }) => {
  const charge = await henneseyStep(hn, { step, runId }, 'charge', ({ httpEffect }) =>
    httpEffect('charge-card', { url: PAYMENTS_URL, body: { amount: event.data.amount } }));
});
```

The Hennesey run id is `inngest:<Inngest run id>`, and effect keys are `<run id>:<step id>:<effect name>`.

**Tested** in `packages/integrations/test/inngest.test.ts` against the real Inngest dev server (inngest-cli 1.53.0) with the app in a child process that kills itself after the charge: Inngest retries the step, Hennesey reconciles, the run completes, and the card is charged once. **Not tested:** Inngest Cloud, `step.sleep`/`step.waitForEvent` around Hennesey steps, parallel steps.

One honest difference: Inngest marks the run "Failed" in its UI between the crash and the retry. That is Inngest's attempt status, not a Hennesey error.
