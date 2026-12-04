# Contributing

Thank you for looking. Right now:

- **Issues are welcome**: bugs, confusing docs, a provider or framework you want supported, a failure mode we do not handle.
- **Sign the contributor license agreement.** The CLA check (`.github/workflows/cla.yml`) comments on your first pull request; reply with the sentence it gives ([CLA.md](CLA.md)). A pull request is merged only after its author has signed.
- **Security problems:** report them privately, as [SECURITY.md](SECURITY.md) explains. Do not open a public issue.

## Working on the code

You need Node.js 22.12+, pnpm, and Python 3.10+ for the Python SDK.

```bash
pnpm install
pnpm build
pnpm test          # TypeScript unit tests, the failure-injection suite, and the Python tests
pnpm lint
pnpm typecheck
```

Rules the codebase follows:

- ESM only. Import local files with `.js` extensions in TypeScript.
- Tests use the sources directly through the `hennesey-src` export condition; no build is needed to test.
- Every error crossing HTTP is a `HenneseyError` with an entry in `packages/core/src/error-catalog.ts` (`why`, `fix`, `retry_safe`). A test checks this.
- A route change means regenerating the protocol files: `pnpm protocol`. CI fails if they are out of date.
- A test that injects a failure kills a real process (`spawnWorker` in `tests/failure-injection/helpers.ts`). Keep lease timings short (`FAST_LEASE`).
- Never claim exactly-once execution. We do not promise it.
- Line endings are LF.

## What belongs here

This repository holds the SDKs, the CLI, the protocol, the local development server, adapters, integrations and docs. Multi-tenant hosting, the dashboard, billing and team governance are part of the hosted service and live elsewhere; a pull request that adds them here will be closed with an explanation. If you are unsure, open an issue first.
