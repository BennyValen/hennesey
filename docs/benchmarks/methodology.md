# Benchmark methodology

This page says how every benchmark number about Hennesey is produced, what it covers and what it
does not. The code is in [`bench/`](../../bench), the raw results are in
[`bench/results/`](../../bench/results), and every run can be repeated with one command
([`bench/README.md`](../../bench/README.md)). If you find a flaw in the method, please
[open an issue](https://github.com/BennyValen/hennesey/issues/new?title=Benchmark%20method:%20).

We do not promise exactly-once execution of external actions, and nothing here claims it.

## 1. What is tested

- **Control plane:** the open-source local server (`packages/local-server`). Its lease and journal
  services are the same source files as the hosted service: a CI check in the hosted repository diffs
  `services/leases.ts` and `services/journal.ts` against this copy and fails if they differ.
- **Database:** Postgres 16 in Docker (`bench/docker-compose.yml`), reached through `postgres.js`
  4.1.1, the client and version the hosted service uses. PGlite (embedded Postgres) is used only for
  quick local checks, never for a published number.
- **Workers:** real operating-system processes running the TypeScript SDK, started, frozen
  (`SIGSTOP`) and killed (`SIGKILL`) by the harness.
- **The outside world:** a simulated card terminal in its own process, with a durable append-only log.
  Each trial draws how it treats a repeated request:
  - *non-idempotent* (60 % of trials): every request charges. This is the hardest case.
  - *idempotent* (20 %): a repeated idempotency key returns the first charge.
  - *fenced* (20 %): the terminal refuses a request carrying a lease number lower than one it has
    already seen for that run, the way a storage system checks a fencing token.
- **Hosted:** the production service (Vercel functions in Mumbai, Supabase Postgres in `ap-south-1`)
  only for latency and the bounded capacity test (§5.5).

Published numbers come from Linux machines (GitHub Actions `ubuntu-latest` runners), and each result
folder records the machine in `env.json`: CPU model, cores, memory, OS and kernel, Node, Postgres
version, commit and date. Laptop runs are for development only.

## 2. Correctness under random faults (`bench/chaos`)

### 2.1 One trial

One trial is one seed. From the seed the harness draws everything else, so a seed replays the same
plan (the timing of real processes still varies a little between replays):

- 2 to 4 workers (4 to 6 in the 20 % of trials that are races), each running the same job of 2 to 6
  steps. A step charges the card terminal (an effect in the journal), waits for the tool call, then
  writes a file to the sandbox.
- A lease TTL of 0.6 to 2 s, so that expiry and takeover happen often, or (5 % of trials) the 20 s
  default. The heartbeat is a third to a fifth of the TTL; the transfer grace period is 8 s.
- 1 to 3 fault classes, and the exact time and place of every fault (below).
- A supervisor restarts a dead worker after a short delay (each worker has up to four lives).

A trial ends when the job is complete, or at a 30 s deadline. A trial that misses the deadline is
counted as **not completed**. That is a liveness result, reported separately, never a pass, and it is
not an invariant violation (for example, a 100 s server clock jump with a 20 s lease can legitimately
outlast the deadline).

### 2.2 Fault classes

| Class | What the harness does |
|---|---|
| `kill` | `SIGKILL` a worker at a chosen point of its job (after acquiring, before / during / after the charge, before the file write, before completing) or at a random time |
| `pause` | `SIGSTOP` a worker for 0.3 to 3 TTLs, then `SIGCONT`: the frozen "zombie" that wakes up after losing its lease |
| `net` | a seeded HTTP proxy between workers and the control plane drops requests, delays them (up to 1.5 TTLs), cuts answers after the server acted, and partitions everyone for up to 2 TTLs |
| `dup` | the proxy sends a request twice, or holds one back and sends it after a later one |
| `skew` | each worker's clock is offset by up to ±10 s |
| `clock` | the control plane's clock jumps forward by 0.5 to 5 TTLs |
| `unknown` | the card terminal charges, then its answer is lost (5 to 30 % of requests), so the worker cannot tell whether the charge happened |
| `db` | the control plane's database connections are terminated (`pg_terminate_backend`) 1 to 3 times |
| `dbrestart` | the Postgres container is restarted (CI only): every connection drops and open transactions abort |

We wrote our own proxy (about 200 lines, in `bench/lib/faultproxy.ts`) instead of using toxiproxy, so
every network fault comes from the seed and the suite runs on any machine.

Several trials run at once against one Postgres server, each with its own database. A `dbrestart`
therefore also drops the connections of the trials running beside it. Those trials see an extra fault
that is not in their plan; that can only make them harder, and the harness retries its own reads of
the results after a trial.

### 2.3 What is checked after every trial

The harness records every request the server answered (through the proxy, so an answer that was cut
off on its way back still counts as executed), the server's lease history and journal, and the card
terminal's log. Then it checks:

1. At most one valid holder per sandbox for any lease number.
2. Lease numbers only increase.
3. No request with a stale lease number was accepted.
4. Every journaled effect ends confirmed, failed, or flagged for a person or a reconciler.
5. No duplicate charge: at most one charge per idempotency key in the terminal's log.
6. *(workspaces)* no silently lost write. **Not yet exercised by the random suite**; covered by the
   deterministic scenario tests only.
7. *(approvals)* no gated action without an approval. **Not yet exercised by the random suite**;
   covered by the deterministic scenario tests only.
8. **Linearizability** of the lease operations: a search, in the style of Wing & Gong and Porcupine,
   for one order of all acquire, claim, heartbeat and release calls (and their refusals) that respects
   real time and that a single lease register would produce. The register model knows the grace
   period: after a lease expires, a fresh acquire is refused until expiry + grace, and only a claim may
   take the sandbox. A request whose answer never arrived may or may not have taken effect, and the
   search tries both.

A failing trial keeps its full record in `failing/seed-N/` (plan, every request, lease history,
journal, charges, worker logs) so it can be read before it is replayed.

### 2.4 The one duplicate we report but do not count as a violation

If a worker is frozen after the control plane accepted its intent but before its request reaches the
outside API, and stays frozen past its lease, a new worker takes over, finds the intent without an
outcome, and asks the reconciler (or a person). If the frozen worker then wakes and its request goes
through, the API sees two requests. Nothing on our side can stop a request that has already left the
worker's process; the API has to refuse it.

- With a **fenced** terminal (it refuses a lease number lower than the highest it has seen), the late
  request is refused, provided the new owner showed the terminal its fence first: the reconciler's
  lookup carries it. A duplicate here **is counted as a violation**. (Before this was in place, the
  first full run found 10; see 2.6.)
- With an **idempotent** terminal, the second request returns the first charge. A duplicate here is
  counted as a violation.
- With a **non-idempotent** terminal, the duplicate can happen. When the checker can show that one of
  the two charges came from a worker whose lease had already ended, it is reported as a **known limit**
  (`known_limits_by_terminal_mode` in `summary.json`), with its own rate and confidence interval. Any
  other duplicate is a violation. The same goes for a journal that says "failed" for a charge such a
  worker made after the reconciler had looked.

This is the reason the docs recommend idempotency keys or fencing tokens for every external action.

### 2.5 Statistics

- With 0 violations in N trials, we report the one-sided 95 % upper bound on the per-trial failure
  rate, 1 − 0.05^(1/N) (about 3/N, the "rule of three").
- With k > 0 violations, the exact Clopper–Pearson 95 % interval.
- Counts per scenario, fault class and terminal mode are published, so a reader can see where the
  trials went. We never write "100 % reliable".
- The bound is per trial **of this fault model**. It says nothing about faults the model does not
  contain (§6).
- Where a bound is rounded for display, it is rounded outwards: an upper bound up, a lower bound
  down. The raw files keep every digit.

### 2.6 Bugs found, and regression seeds

Every violation is a bug in the product or in the checker. Each is fixed and its seed kept in
`bench/chaos/regressions.json`, replayed on every big run. Bugs found so far:

| Found by | What | Fix |
|---|---|---|
| seeds 1002, 1005, 1017, 1028, 1029 | the card terminal charged, its answer was lost, the SDK recorded a failure, and the retry charged again | `EffectUncertain`: the effect reports "I don't know"; the SDK records `unknown` and asks the reconciler, or a person |
| seeds 1003, 1018, 1020, 1021 | the control plane recorded an outcome but the answer was lost; the run stayed pending | the SDK keeps the outcome in memory and re-sends it; a lost intent answer is retried by the worker that owns it |
| seed 777008 (checker) | the linearizability model did not know the grace period and flagged a legal refusal | the model now includes the grace period, and also flags an acquire that succeeds inside it |
| first CI run (harness) | `postgres.js` 3.4.7 crashed the whole process after a database restart | the suite uses 4.1.1, the hosted version |
| first 20,009-trial run, 2026-12-08: 10 seeds against the fence-checking API (`reconciler-before-fence` in `regressions.json`) | a worker froze after its intent and before its charge; the new owner's reconciler asked the API, heard "not happened", and the frozen worker's charge then arrived with its old fence. The API had not yet seen the new fence, so it accepted the charge, and the new owner's retry charged again. Re-run locally with the old reconciler: 7 duplicates in 20 trials | the reconcile context carries the new owner's fence (`ctx.fence`; Python `run.fence`) and the lookup presents it, so the API refuses the late request (0 in 30 trials on the same seeds); and a retry asks the reconciler again right before it runs (TS and Python SDKs). Documented in docs/limitations.md |
| same run, 1 seed against an API that neither dedupes nor checks fences | the same freeze, so the journal said "failed" while the API had charged | nothing on our side can stop a request already sent: now counted as a zombie-window case (section 2.4), not a violation |
| first baselines run (harness) | the Hennesey baseline did not look the charge up inside the action before charging in *lookup* mode, as every other implementation does, so a worker that froze there charged again on waking (7 of 20 zombie trials) | the same rule for all implementations; 0 of 20 afterwards |
| first k6 run (harness) | the hot-sandbox test reported about 140 "wrong winners" per run: k6 runs a script's top level once per virtual user, and the sandbox name came from `Date.now()` there, so users that started in a different millisecond each contended for their own sandbox and won it once. The holder's heartbeats never failed | the name is chosen once in `setup()` and handed to every user; the run was repeated |
| second 20,000-trial run (harness) | the CI merge stopped: a kept seed from that morning was replayed, and a random trial of the same day had the same number (seeds are numbered from the date) | the merge counts both, since they are separate executions of the same plan, and still refuses overlapping random shards; the run was merged from its shard artifacts with the fixed script |

## 3. Baselines (`bench/baselines`)

The same job (charge, then write to a shared sandbox, per step) and the same faults run on:

| System | How it is set up | Where it should do well |
|---|---|---|
| **Hennesey** | effects in the journal; `EffectUncertain` for a lost answer; a reconciler that asks the API in *lookup* mode, re-sends with the same key in *idempotent* mode, and none (flag for a person) in *none* mode | |
| **Temporal** (dev server, TypeScript SDK 1.26.0) | one workflow per job, one activity per step; heartbeat timeout = TTL, sticky-queue timeout = TTL (the default 10 s slowed its recovery), retries with backoff, an idempotency key per job and step sent to the API, a lookup before charging when the API allows it | worker death; duplicates against an API that dedupes |
| **Postgres lease, hand-rolled** | `UPDATE … WHERE expires_at < now() RETURNING version`, version checked on its own progress table before each action | mutual exclusion inside its own database; simplicity |
| **Redis lease** | `SET NX PX` with a Lua compare-and-delete release; (a) plain, (b) with a fencing token from `INCR` that the sandbox checks | speed; (b) stops stale writes to a sink that checks the token |
| **Plain retry** | retry on error with backoff, no lease. **The floor**, never the headline comparison | nothing |

Each runs against three API behaviours (*idempotent*, *lookup*: the API can be asked whether a
charge exists, *none*: neither) and four scenarios (worker killed, crash between charge and record,
20 workers starting the same job at once, a worker frozen for 2.5 TTLs that wakes after it was
replaced), with faults at four points
(before the step, before the charge, after the charge, before the write).

Measured per cell: duplicate charges, zombie actions (an action by a worker after a newer worker
acted), stale writes the sink refused, time to recover, and runs that ended with a person asked.

**Fairness.** Each baseline is written the way its own documentation recommends, in its own folder,
and we would like corrections: open an issue and we will re-run. Where a baseline does as well or
better (Redis is faster; Temporal with an idempotent API has no duplicates; a hand-rolled lease is
simpler and has no extra service), the results page says so, and says what Hennesey costs in latency.

## 4. Hosted service

`pnpm bench:hosted` measures a deployed control plane from wherever it runs:

- the first request of the process (a new connection; it may meet a cold function, but we only call
  it a cold start when the idle time before it is known),
- each operation on a fresh TCP + TLS connection, and on one kept-alive connection,
- what `run.effect()` adds to a 500 ms tool call,
- optionally a bounded capacity step test: open-loop heartbeats at 5, 10, 20 and 40 per second for 30
  seconds each, stopping at the first step with more than 1 % errors or a p99 above one second.

The hosted service returns `Server-Timing: app;dur=…`, its own time per request, so client latency
splits into network and server time. The server time is the best estimate of in-region latency we can
make without a client in the same region.

## 5. Performance (`bench/perf`)

All load is **open loop** (requests are sent on a fixed schedule whatever the server does, and latency
is measured from the scheduled start), so a slow server cannot slow the load and hide its own
latency. Measured after a 30 s warm-up, over fixed windows, with 5 repetitions; we report the median
and range of p99 across repetitions.

1. **Lease operations** with 10, 100, 1,000 and 10,000 active leases, each heartbeating at the
   default rhythm (k6, `constant-arrival-rate`), and 1,000 contenders on one sandbox.
2. **Journal overhead**: what `run.effect()` adds to a 500 ms, 2 s and 10 s tool call.
3. **End to end**: a 50-step run with and without Hennesey.
4. **Recovery vs TTL**: kill the holder; time until a standby's first effect, for TTL 1.5, 5, 10, 20
   (default) and 60 s. Alongside, the **false-takeover rate**: healthy workers behind a jittery network,
   and how often they lose the lease anyway. The headline uses the 20 s default.
5. **Soak**: steady mixed load for up to 6 hours (the GitHub Actions job limit), sampled per window:
   latency drift, errors, memory.
6. **Capacity**: the step-up load at which the local server saturates.

Engineering goals, published hit or miss: p99 acquire and heartbeat at most 50 ms in-region; at most
30 ms added by the journal; at most 0.1 % errors at 1,000 active leases.

**Two attempts of the load suites, and the worse one is shown.** The k6 job of run 48152596771
(commit 11327d2) landed on an AMD EPYC 9V74 runner and stalled for 100 to 400 ms on about one request
in twenty (heartbeat p99 158 ms at 10 leases), with the same medians and the same 0.7 ms database
round trip as an earlier run on an EPYC 7763. No server code changed between the two. We re-ran the
job once at the same commit, and wrote down before seeing the result that both attempts are
published with their machines and that the site shows the attempt with the higher p99. The second
attempt ran on an EPYC 9V45 and was clean (heartbeat p99 3.6 ms at 1,000 leases, against 237.5 ms).
So the site shows the first attempt (`bench/results/perf/20261208-linux`) and the second
(`bench/results/perf/20261209-linux-k6-rerun`) next to it. The SDK suites (journal, end to end,
recovery, false takeovers) ran once, in a separate job on an EPYC 7763. Which processor a GitHub job
gets is not ours to choose, and on these machines it changes the tail by a factor of 50.

## 6. What is not measured

- A control plane spread over several regions, or a Postgres failover to a replica (we restart one
  Postgres; we do not promote a replica).
- Leases longer than an hour, runs longer than a few minutes inside the chaos suite.
- Real provider outages (E2B, Daytona, Fly, Docker) beyond the injected faults; those are covered by the
  separate weekly verification against real providers.
- Workspaces (invariant 6) and approvals (invariant 7) under random faults.
- Faults inside the worker's own code beyond kill and freeze (for example memory corruption, or a
  worker that lies about its lease number).
- Byzantine behaviour of the database (lost committed writes, fsync that lies).
- Paid-plan capacity. The hosted capacity test runs on the free tiers; plan limits on the pricing page
  are quotas, not measurements.
- A 24-hour soak, and clients in more regions than we can reach for free.
- Portable snapshots, failover between providers, and real-provider timings (E2B, Fly Sprites,
  Daytona) on Linux. They were measured once on a Windows laptop in November 2026 (in the history of
  `docs/benchmarks.md`) and are not part of the published runs until they are re-measured on Linux.

## 7. Needs funding

- A machine that stays up for a 24-hour soak (about $5 to $20 a month for a small VM).
- Probe clients in more regions, and a paid database plan for a realistic capacity test.
- An independent review of the method.

## 8. Threats to validity

- GitHub runners are shared machines; latency on them is noisier than on dedicated hardware. We
  report ranges across repetitions, not single numbers. Between jobs the tail differs by far more than
  between repetitions in one job (§5: 237.5 ms against 3.6 ms heartbeat p99 at the same commit), so
  the load numbers describe a machine as much as the server.
- The card terminal is a stand-in for a real API; a real API has its own failure modes.
- The fault model is ours. A bound of "fewer than x failures per trial" holds for these faults, at
  these sizes, on this setup.
- The harness and the checkers are code too, and have had bugs (§2.6). The checkers have their own
  tests (`bench/test/checkers.test.ts`). To show they can see a real failure, every chaos run also
  runs a sabotage job (`--sabotage fence-bypass`: the proxy strips the lease number check out of
  requests); the job fails unless the checkers flag violations.
