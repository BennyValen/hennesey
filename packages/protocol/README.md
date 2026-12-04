# @hennesey/protocol

The Hennesey protocol as data, Apache-2.0.

| File | What it is |
|---|---|
| `PROTOCOL.md` | The prose specification: leases, fencing, the intent journal, workspaces, approvals, recovery. |
| `openapi.json` | OpenAPI 3.1 for every HTTP route. Routes marked "Hosted service only" exist only on the hosted control plane; the open-source local server answers them with the `HostedOnly` error. |
| `schemas/*.json` | One JSON Schema (draft 2020-12) per request body, named by `operationId`. |
| `errors.json` | Every error code with `why`, `fix`, `retry_safe` and `docs_url`. |

All four are generated from the code that serves them (`packages/local-server` and `packages/core`), so they cannot drift. Regenerate with `pnpm protocol`; CI fails if they are out of date (`pnpm check:generated`).

The same contract is served by `hennesey dev` (the open-source local server, one process, one project) and by the hosted control plane for teams.
