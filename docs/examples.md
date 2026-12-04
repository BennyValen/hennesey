# Examples

Short, complete examples for each sandbox provider and framework Hennesey is tested with. Each one assumes `HENNESEY_URL` and `HENNESEY_API_KEY` are set; `npx @hennesey/cli init` writes them to `.env.local`. Provider keys stay in your environment: the control plane never sees them.

The repository also has runnable examples:

- `examples/quickstart/agent.mjs`: run with `pnpm example`.
- `examples/quickstart/agent.py`: the same in Python.
- [the playground](/playground): leases and effects in your browser, with no install.

## E2B

```ts
import { Hennesey } from 'hennesey';
import { E2BAdapter } from '@hennesey/adapters';

const hn = new Hennesey({ adapter: new E2BAdapter({ apiKey: process.env.E2B_API_KEY }) });
const run = await hn.startRun();                       // creates a sandbox and leases it
await run.writeFile('main.py', 'print("hello")\n');    // journaled, fenced by the lease version
const out = await run.exec('python main.py');
await run.checkpoint('after-hello');                   // a snapshot any provider can restore (tar inside the sandbox)
await run.complete();
```

Verified live on E2B: the contract suite, failure scenarios 1, 2, 4 and 6, and failover from E2B to Sprites ([provider notes](/docs/providers)).

## Fly Sprites

```ts
import { Hennesey } from 'hennesey';
import { E2BAdapter, FlySpritesAdapter } from '@hennesey/adapters';

const sprites = new FlySpritesAdapter({ token: process.env.SPRITES_TOKEN });
// Run on E2B; if the sandbox or E2B dies, fail over to a fresh sprite with the workspace restored.
const hn = new Hennesey({ adapter: new E2BAdapter(), failoverAdapters: [sprites] });
const run = await hn.startRun();
run.startHealthMonitor({ intervalMs: 5000, failuresBeforeFailover: 2 });
```

The token is the Sprites token shown by `sprite keyring`, not a Fly.io `FlyV1` token. Measured E2B → Sprites failover: about 5.6 s ([benchmarks](/docs/benchmarks)).

## Daytona and Docker

```ts
import { DaytonaAdapter, DockerAdapter } from '@hennesey/adapters';

new Hennesey({ adapter: new DaytonaAdapter({ apiKey: process.env.DAYTONA_API_KEY }) }); // verified live
new Hennesey({ adapter: new DockerAdapter() });                                         // verified in CI
```

## Temporal

```ts
import { Hennesey } from 'hennesey';
import { henneseyActivity } from '@hennesey/integrations/temporal';

const hn = new Hennesey();
export const chargeCard = henneseyActivity(hn, async ({ httpEffect }, orderId: string, amount: number) => {
  const res = await httpEffect('charge-card', { url: PAYMENTS_URL, body: { orderId, amount } });
  return res.body.id;
});
// Register chargeCard with your Temporal worker as usual. A retry after the worker dies
// claims the dead attempt's lease and returns the recorded charge instead of charging again.
```

Tested against the real Temporal dev server, with the worker killed after the charge ([with Temporal](/docs/with-temporal)).

## Inngest

```ts
import { henneseyStep } from '@hennesey/integrations/inngest';

inngest.createFunction({ id: 'charge' }, { event: 'order/paid' }, async ({ event, step, runId }) => {
  const charge = await henneseyStep(hn, { step, runId }, 'charge', ({ httpEffect }) =>
    httpEffect('charge-card', { url: PAYMENTS_URL, body: { amount: event.data.amount } }));
});
```

## OpenAI Agents SDK

```ts
import { tool } from '@openai/agents';
import { openAIAgentsTool } from '@hennesey/integrations';

const sendInvoice = tool(openAIAgentsTool(run, {
  name: 'send_invoice',
  description: 'Send an invoice to a customer',
  parameters: z.object({ orderId: z.string(), customer: z.string() }),
  execute: async ({ orderId, customer }) => invoices.send(orderId, customer),
}, { idempotencyKey: (i) => `invoice:${i.orderId}`, irreversible: true }));
```

## LangGraph / LangChain

```ts
import { tool } from '@langchain/core/tools';
import { langChainTool } from '@hennesey/integrations';

const search = tool(langChainTool(run, 'web_search', async ({ q }) => searchApi(q), { idempotencyKey: (i) => `search:${i.q}` }), {
  name: 'web_search', description: 'Search the web', schema: z.object({ q: z.string() }),
});
```

The OpenAI Agents and LangChain wrappers are unit-tested with the real libraries; they journal each tool call and de-duplicate by key.
