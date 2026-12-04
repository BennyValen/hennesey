# hennesey

TypeScript SDK for [Hennesey](https://github.com/BennyValen/hennesey): durable sandbox leases, an intent journal for side effects, multi-agent workspace conflict control, and human approval policies for AI agents.

> Existing orchestrators treat the sandbox as an external side effect. We own the sandbox-to-orchestrator contract.

```bash
npm install hennesey
npx @hennesey/cli dev        # local control plane, zero accounts
```

```ts
import { Hennesey } from 'hennesey';

const hn = new Hennesey();                 // HENNESEY_URL / HENNESEY_API_KEY or hennesey.config.yaml
const run = await hn.startRun();           // create a sandbox and lease it
const charge = await run.effect('charge', order, () => stripe.charge(order), { idempotencyKey: `charge:${order.id}` });
await run.checkpoint('charged');
await run.requireApproval('deploy.production');
await run.complete();

// After a crash, on another worker:
const resumed = await hn.resumeRun(runId);  // claim, restore checkpoint, reconcile unknown outcomes
```

Hennesey does not promise exactly-once execution of arbitrary external actions; it tracks the unknown-outcome window, enforces idempotency keys, reconciles and compensates. See the repository for docs, the protocol spec and honest limitations.
