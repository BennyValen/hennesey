# Benchmark plan (brief 15)

Status: plan, written 2026-12-08 before any big run. Every number we publish will come from a run
described here, with its raw files, commit, date and machine. Nothing below is a result.

## 0. What is wrong today, and what replaces it

| Today on /proof | Why it is weak | Replaced by |
|---|---|---|
| 9 scenarios × 3 rounds on one Windows laptop, 1.5 s leases | Medians of 3 prove nothing; laptop numbers are not reproducible | ≥ 20,000 randomized fault trials on Linux GitHub Actions runners, plus a nightly 2,000; exact confidence bounds |
| "54 duplicates" against our own naive loop (49 of them from scenario 03 by construction) | A strawman, and one scenario dominates | Four real baselines with best-practice settings (Temporal, a Postgres lease, a Redis lease with and without fencing, plain retry labelled "the floor"), per-scenario results, including where they win |
| One latency figure (138 ms) | No distribution, no load, no overhead | Open-loop load at 10 to 10,000 active leases, p50/p95/p99/p99.9, throughput, error rate, journal overhead, a 50-step run, a soak, hosted percentiles from several regions |
| Point faults only | Easy to pass by accident | Seeded random faults at every protocol step, 8 fault classes, invariants and a linearizability check on every recorded history |
| "4 of 4 passed" next to 8 integrations; Fly "HTTP 402" on a proof page; scenario 04 says 6 in a table and 5 in the text | A reader catches these and stops trusting the page | Every number on /proof is read from the result files; a build check fails if the page and the data disagree |
| "Recovery 1.5 s" | The default lease is 20 s | A recovery-vs-TTL curve with the false-takeover rate; the headline uses the 20 s default |

## 1. System under test

- **Control plane:** the open-source local server (`packages/local-server`), whose lease, journal,
  workspace and approval services are the same source as the hosted service (a CI check diffs
  `services/leases.ts` and `services/journal.ts` against the hosted copy and fails if they differ).
- **Database:** real Postgres 16 in Docker for every published chaos and performance run (a small
  `postgres.js` connection adapter in `bench/lib/`, used only by the benchmarks; the hosted service's
  tenancy, auth and billing stay private). PGlite is used for quick local smoke runs only, and never for
  a published number.
- **Workers:** real OS processes using the TypeScript SDK (`hennesey`), started and killed by the harness.
- **External effect sink:** a simulated card terminal, a separate process with its own durable
  append-only log (fsync per write). It can run as *non-idempotent* (every POST charges) or
  *idempotent* (honours `Idempotency-Key`). Hennesey is always tested against the non-idempotent mode,
  the harder case; baselines are tested against both.
- **Hosted:** production (`hennesey-udsr.vercel.app`: Vercel Hobby functions in Mumbai `bom1`, Supabase
  free tier in `ap-south-1`, transaction pooler), only for the latency and capacity measurements in §4.6.

## 2. Workstream A: correctness at scale (`bench/chaos/`)

### 2.1 Trial

One trial = one seed. From the seed the harness draws: the scenario (one of the nine, plus a mixed
"many workers, many steps" job), 2 to 6 workers, 3 to 12 steps per job, lease TTL (mostly short so that
expiry and takeover happen often; a fixed share of trials at the 20 s default), and a fault schedule.
A trial ends when every job is done, compensated or flagged, or at a hard deadline (counted as a
liveness failure and reported separately; it is not an invariant violation, and it is not hidden).

### 2.2 Fault model (all times drawn from the seeded generator)

| Fault | How | Where it can land |
|---|---|---|
| Kill | SIGKILL of a worker process | any protocol step: acquire, heartbeat, step start, intent write, side effect, outcome write, release, handoff |
| Pause | SIGSTOP, then SIGCONT after 0.1 to 3 × TTL (Linux) | same; this is the "zombie" (GC pause, VM freeze) case |
| Network, worker ↔ control plane | a seeded TCP fault proxy in `bench/lib/faultproxy.ts`: drop, delay (0 to 2 × TTL), cut mid-response, duplicate a request, reorder two requests | every HTTP call |
| Network, control plane ↔ Postgres | the same proxy on the database link | inside lease and journal transactions |
| Clock skew | worker clocks offset by −10 s to +10 s (a preload that shifts `Date.now`); control-plane clock jumps forward (injectable server clock) | whole trial |
| DB connection kill | `pg_terminate_backend` on the control plane's connections | random |
| DB restart | `docker restart` of the Postgres container (failover simulation: every connection lost, in-flight transactions aborted) | random |
| Duplicate delivery / reorder | the proxy resends a completed request, or holds one back and sends it after the next | every HTTP call |

We use our own seeded proxy rather than toxiproxy so that every fault is reproducible from the seed and
the suite also runs on a developer machine; it is about 200 lines and is part of the published suite.

### 2.3 History and invariants

Every trial records one history (JSON lines): each client operation with invoke and return time
(monotonic clock) and result, the server's `lease_history` and journal rows, the card terminal's log,
workspace file versions and approval records. After the trial a checker decides:

1. At most one valid holder per sandbox for any fence number.
2. Fence numbers strictly increase per sandbox.
3. No operation carrying a stale fence was accepted by the control plane or the sandbox stand-in.
4. Every journaled intent ends confirmed, compensated or explicitly flagged unknown.
5. The card terminal shows no duplicate charge for any idempotency key (charges are keyed by the
   journal intent id, so a second charge for one intent is a duplicate even in non-idempotent mode).
6. No silently lost write in workspace scenarios (every committed version is either the latest or was
   superseded by a write that saw it, or a conflict was reported).
7. Approval policy never bypassed: no gated action ran without an approved, unexpired approval.
8. **Linearizability** of lease operations: a Wing–Gong / Porcupine-style search over acquire, renew,
   release, handoff and refusal against a model of a lease register (holder, fence, expiry) using the
   server time each response reports. Any non-linearizable history is shrunk to a minimal repro and
   printed with its seed.

### 2.4 Scale and statistics

- Nightly: 2,000 trials on GitHub Actions (public repo, free runners), seed = date.
- Big run: ≥ 20,000 trials across all nine scenarios and every fault class, in 20 parallel shards.
- Reporting: with 0 violations in N trials, the 95% upper bound on the per-trial failure rate is
  1 − 0.05^(1/N) (≈ 3/N, the rule of three); with k > 0, the exact Clopper–Pearson interval. Counts per
  scenario and per fault class are published, so a reader can see where the trials went. We never
  write "100% reliable".
- Every violation found is a bug: we fix it, keep its seed as a regression test in
  `bench/chaos/regressions.json` (run in CI on every push), and list it on /proof with the fix commit.

### 2.5 Known limits we will state, not test away

No exactly-once guarantee for arbitrary external actions (we do not promise exactly-once). An unknown
outcome window exists between "effect sent" and "outcome recorded"; without a reconciler that can ask
the external system, the entry is flagged unknown for a human. Scenarios that need a human or a
reconciler are listed by name.

## 3. Workstream C: real baselines (`bench/baselines/`)

Each baseline lives in its own folder with its configuration written down and is run through the same
scenarios, the same seeds and the same load as Hennesey.

| Baseline | Best-practice configuration | Expected to be as good as Hennesey at | Expected to fail at |
|---|---|---|---|
| Temporal alone (dev server) | activity retries with backoff, heartbeat timeout, start-to-close timeout, idempotency key = workflow id + activity id passed to the API | duplicates against an idempotent API; worker death recovery | non-idempotent effects after a crash; zombie writes to the sandbox after takeover (the sandbox does not know Temporal's attempt number); approvals across crashes need custom code |
| Postgres lease, hand-rolled | `UPDATE … SET owner, version = version + 1, expires_at WHERE id = $1 AND (owner IS NULL OR expires_at < now()) RETURNING version`; version used as a fence on its own table writes | mutual exclusion; fencing of its own database | zombie actions on the sandbox (nothing checks the version there); the unknown-outcome window; recovery of half-done steps |
| Redis `SET NX PX` | (a) plain; (b) with a fencing token from `INCR`, checked by the sink | (b) fencing where the sink checks the token; latency | (a) zombies after expiry; both: unknown outcomes, durability across Redis restart without AOF |
| Plain retry loop | retry on error with backoff; labelled "the floor", never the headline comparison | nothing | everything above |

I review each baseline for fairness; the page has a "How we configured the baselines" section and asks
for corrections in GitHub issues. Where a baseline wins (Redis is faster; Temporal with idempotent APIs
avoids duplicates; a hand-rolled lease is simpler), the page says so and says what Hennesey costs.

## 4. Workstream B: performance and scale (`bench/perf/`)

Load: k6 with the `constant-arrival-rate` executor (open loop, so a slow server does not slow the
offered load and hide its own latency), 30 s warm-up excluded, fixed 3-minute measurement windows,
5 repetitions per point; percentiles from full HDR histograms, with a bootstrap 95% interval for p99.
Runs on a GitHub Actions Linux runner (machine details recorded per run) against the local server on
Postgres 16 in Docker on the same runner, and separately against the hosted service (§4.6).

1. **Lease operations** (acquire, renew, release, handoff, refusal): p50 / p95 / p99 / p99.9,
   throughput and error rate at 10, 100, 1,000 and 10,000 active leases (each renewed at the default
   cadence), and with 1,000 contenders on one hot sandbox.
2. **Journal overhead:** latency added per side effect (intent write + outcome write) against calling
   the effect directly; shown as a share of a 500 ms, 2 s and 10 s tool call.
3. **End to end:** a 50-step agent run with and without Hennesey: total and per-step difference.
4. **Recovery vs TTL:** TTL 1.5, 5, 10, 20 (default) and 60 s; for each, ≥ 200 kills for time to
   recover, and injected pauses / slow heartbeats of varying length for the false-takeover rate. The
   headline is the 20 s default. The docs say what to set for fast failure detection and what it costs
   (heartbeat traffic, false takeovers).
5. **Soak:** 6 hours at moderate load on a GitHub Actions runner (the job limit): memory, connections,
   p99 drift, error rate, database size, autovacuum activity. A 24-hour soak needs a machine that stays
   up that long; see §7.
6. **Hosted:** production, from several regions, cold and warm separately: p50/p95/p99 of acquire,
   renew and journal write, plus the server's own time from a `Server-Timing` header (that number
   excludes the client's network and is the best in-region estimate we can make for $0). Regions: the
   GitHub Actions runner (US, Azure; GitHub does not let us choose), and small probe functions on
   Vercel Hobby in other regions if the existing Vercel login allows creating them (else a founder
   step). If p99 misses the goals below, we optimize before publishing (one-round-trip lease changes in
   a stored function, pooler settings, fewer statements per request, batched heartbeats) and report
   before and after.
7. **Capacity:** a bounded step-up load against production (stop at 1% errors or p99 > 1 s; a few
   tens of thousands of requests in total, within the free tiers' limits, at a quiet hour) to find the
   free plan's saturation point. Paid plans are not measured (no paid capacity); their limits on the
   pricing page stay the plan quotas and are not presented as measured.

Engineering goals (goals, not promises; we publish what we measure, hit or miss): in-region p99
acquire/renew ≤ 50 ms warm; journal write ≤ 30 ms p99 added; error rate ≤ 0.1% at 1,000 active leases.

## 5. Workstream D: reproducibility

- `bench/README.md`, `bench/docker-compose.yml` (Postgres, Redis, Temporal dev server), one command per
  suite: `pnpm bench:chaos`, `pnpm bench:perf`, `pnpm bench:baselines`; small defaults for a laptop,
  flags for the published sizes.
- Raw results committed under `bench/results/<suite>/<run id>/`: histories of failing trials, per-trial
  CSV, histograms, `env.json` (CPU model, cores, RAM, OS, kernel, Node, Postgres version and settings,
  region, network path, commit, date) and the exact command. A `summary.json` per suite is what the
  website reads; the chart scripts are in `bench/charts/`.
- Published numbers come from Linux runners only; laptop runs are for development and never appear in
  a public claim.
- `docs/benchmarks/methodology.md`: fault model, invariants, statistics, baseline configuration,
  threats to validity, and what is not measured (multi-region control plane, leases longer than an
  hour, real provider outages beyond the injected faults, paid-plan capacity).

## 6. Workstream E: /proof

Rebuilt from the summary files only: a headline strip of at most four numbers, each linking to its raw
data; correctness (invariants in plain words, trials per scenario and per fault, bugs found and fixed);
performance charts on honest axes with the same scales across systems; baselines side by side,
including where we do not win; integrations as one table, "Verified · date" only for a passing run and
"Not verified" with a plain reason otherwise (the same words in the badges site-wide, so no two pages
disagree); copy-paste reproduce blocks; "Found a flaw in our method? Open an issue." A build check reads
every figure rendered on the page and fails the build if any differs from the result files. Home,
llms.txt, docs, README and pricing switch to the new figures, and any claim the data does not support
is removed. Preview first, production after the check passes; the JS, accessibility, text-size,
contrast and reduced-motion gates still apply.

## 7. Where it runs, how long, what it costs

| Suite | Where | Wall time (estimate) | Cost |
|---|---|---|---|
| Smoke (all suites, tiny counts) | laptop (PGlite, no Docker) | minutes | $0 |
| Chaos nightly 2,000 trials | GitHub Actions, public repo | ~30 min | $0 |
| Chaos big run ≥ 20,000 trials | GitHub Actions, 20 shards | ~1 hour | $0 |
| Perf + baselines | GitHub Actions | ~2 to 3 hours | $0 |
| Soak | GitHub Actions | 6 hours | $0 |
| Hosted latency and capacity | GitHub Actions + Vercel probes → production | ~1 hour | $0 (free tiers) |

Needs funding or a founder step (not run unless that changes): a 24-hour soak (a VM that stays up; a
free-tier VM needs an account with a card on file), paid-plan capacity, more client regions if Vercel
probes are not possible. Running the suites on GitHub Actions means pushing a `benchmarks` branch to the
public repository, which needs the founder's yes.

## 7b. Changes since this plan was written (2026-12-08)

The method as built is in `docs/benchmarks/methodology.md`; where it differs from this plan:

- **Card terminal modes.** Hennesey is not always tested against the non-idempotent terminal: each
  trial draws non-idempotent (60 %), idempotent (20 %) or *fenced* (20 %: refuses a lease number
  lower than one it has seen).
- **The zombie window is a stated limit.** A worker frozen after its intent is recorded but before its
  request leaves the machine can, after a takeover, deliver a late request. Against a non-idempotent
  API whose second charge provably came from a stale lease, this is reported as a known limit with its
  own rate; against an idempotent or fenced API any duplicate is a violation.
- **Invariants 6 and 7** (workspaces, approvals) are not yet exercised by the random suite; they are
  covered by the fixed scenario tests and listed as not measured.
- **Trial sizes:** 2 to 4 workers (4 to 6 in races), 2 to 6 steps, TTL 0.6 to 2 s or the 20 s default
  (5 % of trials), grace period 8 s, 30 s deadline (longer for slow plans).
- **Database client:** postgres.js 4.1.1, the hosted version (3.4.7 crashed after a database restart).
- **Shards:** 10 shards of 2,000 trials, not 20.
- **Checker sensitivity** is shown by a sabotage job on every benchmark push.

## 8. Order of work

1. This plan. 2. Harness, fault proxy, history checker, invariants, linearizability checker; smoke
on the laptop. 3. Baselines; smoke. 4. Perf scripts; smoke. 5. CI workflows on the public
`benchmarks` branch; first nightly-size run; fix every bug found (each seed kept). 6. Big runs, perf,
soak, hosted. 7. Methodology doc, raw data, charts. 8. /proof rebuild with the data check; preview;
production after the founder's go-live.
