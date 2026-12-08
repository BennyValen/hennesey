# Hennesey

**Open-source SDKs, protocol and CLI. Hosted control plane for teams.**

Hennesey sits between your agent code (plain scripts, Temporal, Inngest, LangGraph, the OpenAI Agents SDK) and the sandbox your agent works in (E2B, Fly.io Sprites, Daytona, Docker, or a local folder). It treats the agent's computer as a durable object with one owner, a history, and conflict rules, so that a crashed or duplicated worker does not charge a card twice, overwrite another agent's files, or act after a human said stop.

This repository is the open-source part, under the [Apache License 2.0](LICENSE). It runs entirely on your machine with no account.

## What is in this repository

| Path | What it is |
|---|---|
| [`packages/sdk-ts`](packages/sdk-ts) (`hennesey` on npm) | TypeScript SDK: runs, leases, `effect()` with the intent journal, checkpoints, workspaces, approvals. |
| [`packages/sdk-py`](packages/sdk-py) (`hennesey` on PyPI) | Python SDK, same API in snake_case. |
| [`packages/cli`](packages/cli) (`@hennesey/cli`) | The `hennesey` command: `dev`, `demo`, `status`, `journal`, `doctor`, `init`, and more. |
| [`packages/local-server`](packages/local-server) (`@hennesey/local-server`) | The protocol in one process for local development (PGlite, one project). `hennesey dev` runs it. |
| [`packages/protocol`](packages/protocol) (`@hennesey/protocol`) | The protocol as data: [specification](docs/protocol.md), OpenAPI 3.1, JSON Schemas, the error catalog. |
| [`packages/core`](packages/core) (`@hennesey/core`) | Pure TypeScript: the lease state machine, journal rules, glob locks, diff3 merge, error classes. |
| [`packages/adapters`](packages/adapters) (`@hennesey/adapters`) | The `SandboxAdapter` interface, the shared contract suite, and adapters for local folders, Docker, E2B, Fly.io Sprites and Daytona. |
| [`packages/integrations`](packages/integrations) | OpenAI Agents SDK, LangChain/LangGraph, Temporal and Inngest wrappers. |
| [`packages/mcp`](packages/mcp) (`@hennesey/mcp`) | An MCP server so a coding agent can read runs and unknown outcomes. |
| [`tests/failure-injection`](tests/failure-injection) | The nine failure scenarios, with real processes killed mid-effect. Reproduce them with `pnpm test:failure`. |
| [`examples`](examples), [`docs`](docs) | A quickstart in TypeScript and Python, and the documentation source. |

## Quickstart (5 minutes, no account)

You need [Node.js 22.12+](https://nodejs.org) and [pnpm](https://pnpm.io/installation).

```bash
git clone https://github.com/BennyValen/hennesey.git
cd hennesey
pnpm install
pnpm build
pnpm hennesey demo        # a worker is killed mid-payment; another recovers; the card is charged once
```

Run your own agent against the local server:

```bash
pnpm hennesey dev         # terminal 1: the local server
pnpm example              # terminal 2: examples/quickstart/agent.mjs
```

```js
import { Hennesey } from 'hennesey';

const hn = new Hennesey();            // local by default; set HENNESEY_URL and HENNESEY_API_KEY for the hosted service
const run = await hn.startRun();      // creates a sandbox and takes a durable lease on it

await run.effect('send-welcome-email', { to: 'ada@example.com' },
  async () => sendEmail(/* ... */),   // your real side effect, recorded before it runs
  { idempotencyKey: `${run.id}:welcome-email`, irreversible: true });
await run.checkpoint('after-email');
await run.complete();
```

Python: `pip install -e packages/sdk-py`, then `python examples/quickstart/agent.py` while `hennesey dev` runs.

Hennesey does not promise exactly-once execution of arbitrary actions. It tracks the window in which an outcome is unknown, enforces idempotency keys, reconciles, and compensates. See [docs/limitations.md](docs/limitations.md).

## Local server and hosted service

The same SDK code runs against both. Change two environment variables to switch.

| | Local server (this repo, `hennesey dev`) | Hosted control plane |
|---|---|---|
| Leases, fencing, failover, the intent journal, reconcilers, compensation, checkpoints, workspaces, locks, merge policies, task queues, inboxes | Yes | Yes |
| Approvals | One local approver (the project key), quorum 1, expiry | Named approvers with verified identities, quorum, escalation, one-click links, webhooks |
| Audit log, dashboard, organizations, teams, SSO, usage metering, billing | No: these routes answer `HostedOnly` | Yes |
| Database | PGlite in one process (in memory or a folder) | Managed Postgres |

Every route the hosted service adds is listed in [`packages/protocol/openapi.json`](packages/protocol/openapi.json) as "Hosted service only". The local server is for development and tests. It is not a supported way to run Hennesey in production for a team; for that, use the [hosted service](https://hennesey-udsr.vercel.app) or [contact us](COMMERCIAL.md).

## Develop

| Task | Command |
|---|---|
| Build | `pnpm build` |
| All tests (TypeScript and Python) | `pnpm test` |
| Unit tests / the failure suite / Python | `pnpm test:unit` · `pnpm test:failure` · `pnpm test:py` |
| Lint, types | `pnpm lint` · `pnpm typecheck` |
| Regenerate protocol files | `pnpm protocol` (CI checks them with `pnpm check:generated`) |
| Real sandbox providers (keys in `.env`) | `pnpm test:providers` |
| Benchmarks: random faults, load, baselines, hosted latency ([how](bench/README.md), [method](docs/benchmarks/methodology.md), [results](bench/results)) | `pnpm bench:chaos` · `pnpm bench:perf` · `pnpm bench:baselines` · `pnpm bench:hosted` |

## Benchmarks

Measured on Linux in GitHub Actions, raw data in [`bench/results`](bench/results), shown with confidence intervals on [/proof](https://hennesey-udsr.vercel.app/proof). The suite kills, freezes and cuts off real worker processes at random, checks eight invariants after every trial, and compares Hennesey with Temporal, a hand-rolled Postgres lease, Redis leases with and without fencing, and plain retries, including where those do as well. Found a flaw in the method? [Open an issue](https://github.com/BennyValen/hennesey/issues).

## License, contributions, trademark

- Code: [Apache License 2.0](LICENSE). See [NOTICE](NOTICE).
- Hosted service, support, and commercial terms: [COMMERCIAL.md](COMMERCIAL.md).
- Contributing: [CONTRIBUTING.md](CONTRIBUTING.md). Outside pull requests are not accepted until the [CLA](CLA.md) check is live; issues are welcome now.
- The Hennesey name and logo: [TRADEMARK.md](TRADEMARK.md).
- Security reports: [SECURITY.md](SECURITY.md). Conduct: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).
