# Running Hennesey yourself

## For development and tests: the local server

`hennesey dev` runs the whole protocol in one process on your machine: leases, fencing, failover, the intent journal, reconcilers, compensation, checkpoints, workspaces, locks, task queues, inboxes and approvals. The database is PGlite (Postgres compiled to WebAssembly), in memory or in a folder. No account, no Docker, no Postgres to install.

```bash
npx @hennesey/cli dev                 # http://127.0.0.1:7070, data in .hennesey/dev
npx @hennesey/cli dev --memory        # nothing written to disk
```

The SDKs talk to it by default: with `HENNESEY_URL` unset they use `http://127.0.0.1:7070` and the local development key. To embed the server in a test:

```ts
import { startLocalControlPlane } from '@hennesey/local-server/node';

const cp = await startLocalControlPlane({ dataDir: null, port: 0 });   // in memory, a free port
// ... new Hennesey({ url: cp.url, apiKey: cp.apiKey }) ...
await cp.close();
```

This is how the failure-injection suite in this repository runs: `pnpm test:failure`.

What the local server does not do (these routes answer `HostedOnly`, HTTP 501, with a plain explanation):

- more than one approver, quorum above 1, escalation, approval webhooks and one-click links: locally the project key is the single approver;
- the audit log, API key management, and agent-proposed resolutions (`propose_resolution` in the MCP server);
- organizations, teams, sign-in, usage limits and billing.

It is one project in one process. It is not built or supported for a team's production agents: there is no multi-tenancy, no access control beyond one key, and no high availability.

## For a team in production: the hosted control plane

The [hosted service](https://hennesey-udsr.vercel.app) runs the same protocol on managed Postgres, with the dashboard, teams, approver identities, the audit log and support. Point your workers at it with two environment variables; no code changes:

```bash
export HENNESEY_URL=https://hennesey-udsr.vercel.app
export HENNESEY_API_KEY=hk_...        # from the dashboard, or `npx @hennesey/cli init`
```

## On your own infrastructure

We do not offer a self-hosted version of the hosted control plane today. If you need one (data residency, an isolated network, a regulator), [contact us](https://hennesey-udsr.vercel.app/contact) and tell us why; it decides what we build next.
