# Provider notes: docs vs. reality

This page records, provider by provider, what the adapter assumes, where each assumption came from, and whether it was checked against the live service. When a live run finds a difference from the docs, it goes in the "Differences found" table for that provider with the date.

**Status on 2026-11-23:**

- **E2B: verified live.** Every assumption E1–E8 held. Contract suite 6/6, real-provider failure scenarios 1, 2, 4, 6: 4/4.
- **Fly Sprites: verified live.** Contract suite 6/6, scenarios 1, 2, 4, 6: 4/4. Three assumptions were wrong (exec output format, checkpoint id, the shell) and are fixed.
- **E2B → Sprites failover (scenario 8): passes live.** The workspace moved from a real E2B sandbox to a new real sprite, and its files were checked.
- One full `pnpm test:providers` run: 33 passed, 6 skipped (Docker).
- **Daytona: verified live (2026-11-24).** Contract suite 6/6, scenarios 1, 2, 4, 6: 4/4. **Docker:** verified in CI (see below).

## How to verify

1. Put the keys in a file named `.env` in the repository root (it is git-ignored and checked by the secret scanner):
   ```
   E2B_API_KEY=e2b_...
   SPRITES_TOKEN=<a Sprites token: `sprite login`, then `sprite keyring`>
   ```
2. Run `pnpm test:providers`. Plain `pnpm test` never touches real providers, even when `.env` has keys, so it stays free and offline. `pnpm test:providers` runs:
   - the adapter contract suite (6 tests per provider: create, file write/read/list/delete, exec, portable snapshot onto a second sandbox, native pause/resume, destroy);
   - the real-provider failure scenarios 1, 2, 4 and 6 on each provider whose key is present;
   - scenario 8 (failover E2B → Sprites) when both keys are present.

   Run only one provider: `$env:HENNESEY_REAL_PROVIDERS="e2b"; pnpm test:providers` (PowerShell).
3. Run `pnpm bench --providers` for provider timings, including E2B → Sprites failover once both keys work.
4. Every sandbox a test or benchmark creates is tracked by a cleanup guard and destroyed when it ends, even when a test fails. If a run is killed hard, run `pnpm hennesey doctor --cleanup --dry-run` to see leftovers, then run it without `--dry-run` to destroy them.
   - It only touches sandboxes Hennesey created (E2B: metadata `created-by=hennesey`; Sprites: names starting with `hn-`).
   - It skips sandboxes with an active lease, and sandboxes created in the last 10 minutes, because a worker creates its sandbox a moment before taking the lease. `--older-than 0` and `--include-active` override these, and `--provider e2b` limits it to one provider.

The same suite also runs against the local adapter (`pnpm test:providers:dry`, 5/5), so CI exercises the test logic without keys.

## Which key blocks which test

| Missing | Blocks |
|---|---|
| Docker installed and running | Docker contract suite (6 tests) |
| Two different providers for scenario 8 | Only E2B → Sprites is tested; other pairs (including Daytona) are not |

## E2B

Written against the E2B JS SDK v2.64.0 reference (docs.e2b.dev, read 2026-11-23). Verified live on 2026-11-23 with a probe of each item plus the contract suite and the real-provider scenarios.

| # | Assumption | Source | Status (live, 2026-11-23) |
|---|---|---|---|
| E1 | `Sandbox.create(template?, { apiKey, timeoutMs, envs, metadata })` accepts an explicit `apiKey` option | docs show only the `E2B_API_KEY` environment variable | **Verified** |
| E2 | `envs` and `metadata` are the option names for environment variables and tags | reference lists them on `SandboxOpts` without examples | **Verified** (`envs` visible to commands; `metadata` returned by `list`) |
| E3 | `commands.run()` resolves to `{ exitCode, stdout, stderr }` | reference names the type `CommandResult` without listing fields | **Verified** (fields: `exitCode`, `error`, `stdout`, `stderr`) |
| E4 | A non-zero exit throws an error that carries `exitCode`, `stdout`, `stderr` | reference mentions `CommandExitError` | **Verified** (`CommandExitError`; the three values are readable properties) |
| E5 | `Sandbox.list({ query: { metadata } })` returns a paginator (`hasNext`, `nextItems()`) filtered by metadata | docs confirm list + state filter only | **Verified** (items carry `sandboxId`, `startedAt`, `state`, `metadata`) |
| E6 | `pause()` snapshots the VM and `Sandbox.connect(id)` resumes it; the sandbox id is the snapshot handle | documented | **Verified** (files survive; resume about 0.5 s) |
| E7 | Default workspace `/home/user/workspace` is writable | documented home directory `/home/user` | **Verified** |
| E8 | `files.read(path, { format: 'bytes' })` returns bytes; `files.list` entries have `type: 'file' \| 'dir'` | documented | **Verified** (binary safe) |

### Differences found

| Date | What | Effect | Fix |
|---|---|---|---|
| 2026-11-23 | `Sandbox.kill(id)` on a sandbox that is already gone returns `false` | The adapter threw `NotFound`, so the cleanup guard reported sandboxes it had already destroyed as failures (false alarms; nothing was left running) | `destroy()` is idempotent; the cleanup guard forgets sandboxes destroyed through it and treats `NotFound` as done |
| 2026-11-23 | Every file operation is a network round trip (about 0.4 s from the build machine) | A portable snapshot of 100 files took 98 s, and restoring it took 42 s | The sandbox builds and unpacks the archive itself with `tar` (one transfer each way): 1.9 s and 1.1 s. Falls back to file by file without `tar`. See docs/benchmarks.md section 6 |
| 2026-11-23 | (our bug, not E2B's) The `doctor --cleanup` test included every provider with a key | During a full test run it destroyed real E2B sandboxes that another test was using | Tests pass an explicit provider list; cleanup keeps sandboxes younger than 10 minutes by default; plain `pnpm test` no longer uses real providers |

## Fly Sprites

Written against the Sprites OpenAPI spec v0.1.12 (https://docs.fly.io/sprites/api/openapi.json, read 2026-11-23). Plain `fetch`, no SDK. Verified live on 2026-11-23 (contract suite, scenarios, raw probes of each response), on a $1 trial account.

| # | Assumption | Source | Status (live, 2026-11-23) |
|---|---|---|---|
| S1 | Base URL `https://api.sprites.dev`, auth header `Authorization: Bearer <token>` | OpenAPI declares `bearerAuth` | **Verified**, with the whole Sprites token string (`org-slug/org-id/token-id/token-value`) after `Bearer`. Fly.io tokens are rejected |
| S2 | Token environment variable `SPRITES_TOKEN` | our choice; Fly documents no standard name | Our convention |
| S3 | `POST /v1/sprites/{name}/exec` (non-TTY) returns either JSON `{stdout, stderr, exit_code}` or raw stdout | response schema undocumented | **Wrong** (fixed): a binary stream, see below |
| S4 | The checkpoint id (like `v8`) can be read from the `complete` event of the NDJSON stream | event text format undocumented | **Wrong** (fixed): there is no `complete` event; an `info` event reads `  ID: v2` |
| S5 | `POST /checkpoints/{id}/restore` needs no request body | spec shows no body | **Verified** |
| S6 | Default home directory `/home/sprite` (workspace `/home/sprite/workspace`) | inferred | **Verified** (user `sprite`) |
| S7 | Sprites sleep when idle and wake on the next request, so "alive" means status `cold`, `warm` or `running` | documented | **Verified** (new sprites report `cold` and answer immediately) |
| S8 | `GET /v1/sprites?prefix=hn-` lists sprites by name prefix | spec lists a `prefix` query parameter | **Verified** (items include `created_at`, which the cleanup's 10-minute rule needs) |
| S9 | `PUT /fs/write` accepts up to 16 MiB per file | documented | Documented; files up to a few KB tested |

### Differences found

| Date | What | Effect | Fix |
|---|---|---|---|
| 2026-11-23 | `api.sprites.dev` rejects Fly.io organization tokens (`FlyV1 fm2_…`) with HTTP 401 `authentication failed`, in every header form | No Sprites call works with a Fly.io token | Needs a Sprites token (`sprite login`, then `sprite keyring`). The adapter says this in plain English when it sees a Fly.io token |
| 2026-11-23 | **Exec returns a binary stream**, not JSON: chunks that start with a marker byte, `01` = stdout, `02` = stderr, `03` followed by one byte = the exit code | stdout contained marker bytes and stderr text; exit codes were always reported as 0 | `parseSpritesExecOutput` decodes the stream (tested with captured bytes). Chunks carry no length, so output that itself contains bytes 01–03 cannot be told apart from markers; text output is unaffected |
| 2026-11-23 | `bash -l` in a sprite prints `.bashrc` warnings (`bind: warning: line editing not enabled`) | Noise on stderr for every command | Commands run with `sh -c` |
| 2026-11-23 | The checkpoint stream has no `complete` event; the id is in an `info` event (`  ID: v2`). The checkpoint list contains a pseudo-entry `Current` with the same timestamp as the newest real checkpoint | The fallback "newest by time" could have picked `Current` | Parse `ID: vN`; the fallback picks the highest `vN` |
| 2026-11-23 | The $1 Fly.io trial allows **3 sprites at a time** (HTTP 402 `dollar_trial_limit` above that) | The test suites kept sandboxes until the end and hit the limit | Contract tests and real-provider scenarios now destroy their sandboxes after each test |
| 2026-11-23 | (not Sprites-specific) A heartbeat still in flight during failover came back `LeaseLost` for the old lease | **SDK bug:** a successful failover could mark its own run as lost (seen in scenario 8) | Both SDKs ignore heartbeat answers about a lease the run no longer uses; regression tests in TypeScript and Python reproduce it without the fix |

Sprites have GNU tar, so portable snapshots use the same in-sandbox `tar` path as E2B (100 files: 1.6 s to build, 1.9 s to restore).

## Docker

Uses the local `docker` CLI (default image `alpine:3.20`). Not installed on the build machine, but GitHub Actions' Linux runners have Docker: the contract suite passes there (6/6, seen in the CI log of 2026-11-23), and since 2026-11-24 CI also runs the real-provider failure scenarios 1, 2, 4, 6 against Docker (`pnpm test:providers:docker`): 4/4 passed in the first run. Portable snapshots stay file by file: Alpine's BusyBox `tar` does not support the archive format the fast path uses, and local `docker exec` calls are cheap.

## Daytona

Written against the official SDK `@daytonaio/sdk` 0.231 (its type definitions, read 2026-11-24) and verified live the same day: contract suite 6/6 (create, files, exec, portable snapshot onto a second sandbox, stop/start as native pause/resume, destroy) and failure scenarios 1, 2, 4, 6 (4/4). Workspace `/home/daytona/workspace`. Known gap: `executeCommand` returns output as one `result` string, so Daytona commands report everything as stdout and stderr stays empty. Sandboxes are tagged with the label `created-by=hennesey` for `doctor --cleanup`. Not benchmarked yet.

## Not provider adapters, but also unverified

| Item | What would verify it |
|---|---|
| Supabase Storage blob store (signed upload URL `{url, token}`, `expiresIn` in seconds) | A cloud run with `SUPABASE_URL` + `SUPABASE_SECRET_KEY` set on Vercel and a snapshot over 4 MB |
| Supabase Realtime push for `LeaseExpired` | Setting `realtime` in `hennesey.config.yaml` against the live project |
