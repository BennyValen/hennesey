# Benchmarks

Every number on this page was measured by `pnpm bench` (`scripts/bench.ts`), which writes the raw results to [benchmarks.json](benchmarks.json). Nothing here is an estimate. Where something was not measured, the page says so and says why.

**Machine:** AMD Ryzen 7 7435HS (16 logical cores), 15.8 GB RAM, Windows 11 (10.0.26300), Node.js v24.11.1. Measured 2026-11-23.

**Method in one line:** each number is wall-clock time seen by the client (the SDK's HTTP client), after 5 warm-up calls that are not counted. p50 is the median, p95 is the value 95% of calls beat.

## 1. Lease acquire latency

How long it takes to get exclusive ownership of a sandbox (one `POST /v1/leases`).

| Where the control plane ran | Database | Acquire p50 | p95 | p99 | Release p50 | Calls |
|---|---|---|---|---|---|---|
| Same machine, in-process | PGlite (Postgres in WebAssembly) | **2.4 ms** | 3.4 ms | 5.3 ms | 2.5 ms | 300 |
| Same machine, cloud handler | Real PostgreSQL 18, postgres.js | **2.8 ms** | 4.0 ms | 5.2 ms | 2.9 ms | 300 |
| **Live: Vercel Hobby + Supabase free, functions in the database's region** | Supabase (transaction pooler) | **138 ms** | 205 ms | 206 ms | 132 ms | 50 |

The live number has a history worth telling, because the first measurement was bad:

| Live deployment | Function region | SQL round trips per acquire | Acquire p50 | p95 |
|---|---|---|---|---|
| commit a8df20a | Washington, D.C. (iad1, Vercel's default) | 8 | 2969 ms | 3318 ms |
| commit 10db2e3 | Washington, D.C. (iad1) | 4 | 2152 ms | 2588 ms |
| commit 3fa9130 | Mumbai (bom1), the same region as the database | 4 | **138 ms** | **205 ms** |

1. **Distance was the main cause.** The Supabase database is in ap-south-1 (Mumbai), but Vercel ran the functions in its default region on the other side of the world, so every SQL round trip crossed it. Pinning the functions to `bom1` (the Vercel region setting of the hosted control plane) cut the median from 2152 ms to 138 ms. The region each run used is taken from the `x-vercel-id` response header and stored in benchmarks.json.
2. **Round trips mattered too.** Cutting an acquire from 8 to 4 SQL round trips (section 5) took about 0.8 s off while the distance was large.

What the 138 ms includes: the client's own network trip to Vercel and back, the serverless function, and 4 round trips to the database through Supabase's connection pooler. It was measured from one development machine; clients farther from Mumbai will see more. A deployment should put its functions in its database's region. Roughly 57 times the local latency, and fine for leases that are taken once per task and renewed every few seconds.

## 2. Worker killed → lease recovered

A real worker process holds a lease and heartbeats. The benchmark kills it with `SIGKILL` at a random point in its heartbeat cycle, and a second worker immediately calls `resumeRun`. Measured from the kill until the second worker owns the lease and has finished recovery (journal reconciliation included; no checkpoint restore).

| Lease TTL | Heartbeat every | Kill → recovered p50 | p95 | min | max | Rounds |
|---|---|---|---|---|---|---|
| 2000 ms | 400 ms | **1880 ms** | 1996 ms | 1670 ms | 1996 ms | 8 |
| 5000 ms | 1000 ms | **4392 ms** | 5010 ms | 3834 ms | 5010 ms | 5 |

Recovery time is the lease TTL minus the time since the dead worker's last heartbeat, plus a few milliseconds. That is by design: Hennesey cannot tell a dead worker from a slow one, so it waits for the lease to expire. Shorter TTLs recover faster but cost more heartbeats. The default TTL is 20 s (heartbeat every 10 s), so with defaults expect recovery in roughly 10 to 20 s. Measured against the local control plane; over the network, add one claim call's latency (section 1).

## 3. Portable snapshots

A portable snapshot is a tar.gz of the workspace plus a manifest with a SHA-256 per file. Local adapter, local control plane.

| Workspace | Files | Raw size | Snapshot size | Ratio | Build snapshot | Upload | Download | Restore |
|---|---|---|---|---|---|---|---|---|
| small (source code) | 100 | 68.6 KB | 3.3 KB | 20.6× | 150 ms | 9 ms | 4 ms | 148 ms |
| medium (code + CSV) | 1020 | 1.43 MB | 0.32 MB | 4.5× | 1286 ms | 26 ms | 6 ms | 1404 ms |
| large (code + 16 MB random binaries) | 1008 | 17.49 MB | 16.82 MB | 1.04× | 1649 ms | 64 ms | 59 ms | 1467 ms |

- Build and restore time grows with the **number of files** (each file is one adapter call), not with bytes. On a remote provider that is one network request per file, which is why the E2B adapter now lets the sandbox build the archive itself (section 6).
- Upload and download went over loopback, so they show the control plane's overhead, not real network transfer.
- The large snapshot (16.8 MB) is over Vercel's ~4.5 MB request body limit. In the cloud it needs Supabase Storage (direct upload with a signed URL), which is written but **unverified**.

## 4. Failover

Failover = create a new sandbox, move the lease, download the portable snapshot, restore it. Measured end to end inside `run.failover()`.

| From → to | Workspace | Failover p50 | p95 | Rounds |
|---|---|---|---|---|
| mock → local (simulated provider outage) | 50 files, ~22 KB | **82.7 ms** | 89.7 ms | 10 |
| local → local | small (100 files) | 159 ms | | 1 |
| local → local | medium (1020 files) | 1379 ms | | 1 |
| local → local | large (1008 files, 17.5 MB) | 1527 ms | | 1 |
| E2B → local (real E2B sandbox) | 20 files, ~8 KB | **56 ms** | 60 ms (max) | 3 |
| Fly Sprites → local (real sprite) | 20 files, ~8 KB | **62 ms** | 63 ms (max) | 3 |
| **E2B → Fly Sprites (real sandbox to a new real sprite)** | 20 files, ~8 KB | **5587 ms** | 6402 ms (max); min 3052 ms | 3 |

Failover to local is fast because it only downloads the snapshot and writes it to disk. The portable snapshot was built earlier, at the checkpoint, inside the source sandbox (section 6 has what that costs).

**E2B → Sprites takes about 5.6 s**, and most of it is the destination provider: creating a sprite took 2.8 s (median) on its own, and restoring a workspace into it about 1.9 s. The test version of this (scenario 8) also checks that the restored files match. With only 3 rounds, the spread (3.1 to 6.4 s) is wide; treat it as "a few seconds", not a precise number.

## 5. SQL round trips per call

Counted by `scripts/roundtrips.ts`, which wraps the database driver and counts every query sent. Fewer round trips matter most when the database is far away (section 1).

| Call | Before | After |
|---|---|---|
| acquire | 8 | 4 |
| heartbeat | 4 | 4 |
| intent (journal write) | 7 | 5 |
| outcome | 6 | 5 |
| release | 7 | 4 |

The reduction came from sending independent statements in one pipelined batch inside the transaction, folding the journal sequence update into the insert, and locking the lease and run rows in one query. The scenario tests and the real-Postgres suite pass unchanged after it. Local latency moved from 2.6 → 2.4 ms (PGlite) and 3.3 → 2.8 ms (real Postgres), which is small because local round trips are cheap.

## 6. Real providers: E2B and Fly Sprites

Measured on 2026-11-23 with `pnpm bench --providers` (E2B's default template; Fly Sprites on a $1 trial account), from the same development machine. Every sandbox created was destroyed. E2B was measured twice; both runs are in benchmarks.json and the table shows the second.

| Operation | E2B p50 (max) | Fly Sprites p50 (max) | Runs |
|---|---|---|---|
| Create a sandbox | 1052 ms (2669) | 2829 ms (5261) | 5 |
| Native pause (VM snapshot / sprite checkpoint) | 450 ms (524) | 641 ms (700) | 3 |
| Native resume | 463 ms (507) | 1664 ms (1961) | 3 |
| Write one file (100 sequential writes) | ~401 ms each (40.1 s in total) | ~538 ms each (53.8 s in total) | 100 |

With 3 to 5 runs per row these are indications, not distributions; the raw values are in benchmarks.json (`provider_runs`).

Portable snapshot of the "small" workspace (100 source files, 68.6 KB):

| How the snapshot is built | Build snapshot | Restore on a new sandbox of the same provider |
|---|---|---|
| E2B, file by file (one API call per file and per directory) | **98,008 ms** | **42,185 ms** |
| E2B, by the sandbox itself (`tar` inside the sandbox, one download / one upload) | **1,894 ms** (second run: 2,164 ms) | **1,145 ms** (second run: 1,098 ms) |
| Fly Sprites, by the sprite itself (`tar`) | **1,638 ms** | **1,918 ms** |

**The first number was bad, so we changed the adapter.** Walking 100 files through the E2B API took 98 seconds. The adapter now runs `tar` inside the sandbox and downloads one archive. It is re-encoded with Hennesey's own tar writer, so the snapshot format is unchanged and any provider can restore it. If the sandbox has no usable `tar`, the adapter falls back to the file-by-file path (tested). Restore works the same way in reverse.

What these numbers say about the providers themselves, not Hennesey: every file operation is a network round trip (about 0.4 s on E2B and 0.5 s on Sprites from this machine), so an agent that writes many small files through the SDK pays that per file. E2B creates and resumes sandboxes faster; Sprites took about 2.8 s to create and 1.7 s to resume.

## What these numbers do not tell you

- E2B and Fly Sprites were measured as real providers. Daytona (passes the same tests, added 2026-11-24) and Docker (CI only) were not benchmarked. The Sprites numbers come from a trial account, which caps concurrent sprites at 3; paid accounts may behave differently.
- The local numbers are one fast laptop with no network between client, server and database.
- The live numbers are one deployment, one afternoon, 50 calls per row, measured from one development machine. They are not a statement about Vercel or Supabase in general, and serverless cold starts were excluded by the warm-up calls.
- No load test was run (many clients at once). The 50-way concurrent acquire test in the scenario suite checks correctness (one winner), not throughput.
