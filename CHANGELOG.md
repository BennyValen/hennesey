# Changelog

## Unreleased

- `@hennesey/protocol` declares its repository (the 0.5.0 package on npm lacks the link).

## 0.5.0 (2026-12-05): the open-source repository

- This repository now holds the open-source part of Hennesey under Apache-2.0: the SDKs, the CLI, the protocol, the local development server, adapters, integrations, the MCP server, the failure-injection suite and the docs. The hosted control plane (teams, dashboard, billing, approver identities, audit log) is a separate service; see [COMMERCIAL.md](COMMERCIAL.md).
- New `@hennesey/local-server`: the protocol in one process (PGlite), used by `hennesey dev`, `hennesey demo` and the tests. It replaces `@hennesey/server` as the CLI's dependency.
- New `@hennesey/protocol`: OpenAPI 3.1, a JSON Schema per request body, the error catalog and the specification, generated from the code.
- New error code `HostedOnly` (HTTP 501): a route or option the local server does not provide.
- On the local server the project key is the single approver: `hennesey approve --token <project key>` and `hn.approve(id, projectKey)` work there. Quorum above 1 and escalation answer `HostedOnly`.
- `GET /v1/runs/:id/timeline` on the local server: the run, its journal, checkpoints, approvals and lease history (used by the MCP server's `explain_run`).
- CLI: `migrate` and `keys create` (self-hosting a database) are removed. `hennesey demo --json` reports `lease_events` instead of `audit_events`.
- The failure suite moved to `tests/failure-injection`. Scenario 9 runs with quorum 1 here; the hosted service's suite keeps the two-person quorum.
