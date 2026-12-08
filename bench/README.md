# Hennesey benchmarks

Everything behind the numbers on [hennesey's proof page](https://hennesey-udsr.vercel.app/proof):
the fault-injection suite, the comparison with other ways of doing the same job, the performance
suite, and the raw results. How and why it is done this way, and what it does not cover:
[docs/benchmarks/methodology.md](../docs/benchmarks/methodology.md).

Found a flaw in our method? [Open an issue](https://github.com/BennyValen/hennesey/issues/new?title=Benchmark%20method:%20).

## Run it

Needs Node 22.12+ and pnpm. Docker is needed only for the published configuration (Postgres and Redis);
every suite also has a small local mode without it.

```sh
pnpm install
pnpm bench:chaos                      # 50 random fault trials, embedded database (a few minutes)
pnpm bench:baselines --trials 3       # every system it can reach, small
pnpm bench:perf --smoke --pg embedded # every performance suite, tiny counts
```

The published configuration (what CI runs on Linux):

```sh
docker compose -f bench/docker-compose.yml up -d --wait
export BENCH_PG_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres
export BENCH_REDIS_URL=redis://127.0.0.1:56379
export BENCH_PG_CONTAINER=hennesey-bench-pg   # enables the database-restart fault

pnpm bench:chaos --trials 2000 --db postgres --concurrency 4
pnpm bench:chaos --seeds bench/chaos/regressions.json --db postgres   # every seed that once failed
pnpm bench:baselines --trials 20 --concurrency 3
pnpm bench:perf --suites rtt,leases,hot,capacity,journal,e2e,recovery,false-takeovers --pg-url "$BENCH_PG_URL" --reps 5
```

The k6 load suites run only when the `k6` binary is on your PATH (CI installs it); without it they are
skipped and the result file says so.

A deployed control plane (the key is read from the environment and never printed):

```sh
HENNESEY_API_KEY=hk_... pnpm bench:hosted --url https://your-control-plane --label "where this runs" --capacity
```

## What is here

| Folder | What |
|---|---|
| `chaos/` | random fault trials: `plan.ts` draws a trial from its seed, `trial.ts` runs it, `check.ts` and `linearize.ts` decide, `run.ts` runs many and writes the summary, `merge.ts` merges CI shards, `regressions.json` keeps every seed that once failed |
| `baselines/` | the same job on Hennesey, Temporal, a hand-rolled Postgres lease, a Redis lease with and without fencing tokens, and plain retry; one folder per system, configured the way its own docs recommend |
| `perf/` | open-loop load (k6 scripts in `perf/k6/`), journal overhead, a 50-step run, recovery against lease TTL, false takeovers, soak, and the hosted probe |
| `lib/` | the seeded fault proxy, the simulated card terminal and sandbox sink, statistics, the Postgres adapter, machine details for `env.json` |
| `test/` | tests of the checkers and statistics (`pnpm vitest run bench/test`) |
| `results/` | raw results of published runs: `<suite>/<date>-linux/` with `summary.json`, per-trial CSV, `env.json`, and the full record of any failing trial |

## Reading a result folder

- `env.json`: machine (CPU, cores, memory, OS, kernel), Node and Postgres versions, commit, date, the
  exact options.
- `summary.json`: what the website reads. For chaos: trials, violations by invariant, the 95 %
  bound on the failure rate, counts per scenario, fault class and card-terminal mode, known limits,
  failing seeds.
- `trials.csv` / `results.jsonl`: one line per trial.
- `failing/seed-N/`: everything about a failing trial (its plan, every request and answer, the lease
  history, the journal, the charges, the worker logs). Replay it with `pnpm bench:chaos --seed N --trials 1`.

## Rules we hold ourselves to

- Published numbers come only from Linux runners and from the files in `results/`. Laptop runs are
  for development.
- Every violation is a bug: fixed, its seed kept in `regressions.json`, and listed in the methodology.
- Zero failures in N trials is reported as an upper bound (about 3/N), never as "100 %".
- Baselines are configured the way their own docs recommend; where they win, we say so.
- We do not promise exactly-once execution of external actions.

## Not measured, and what would need funding

See [methodology §6–7](../docs/benchmarks/methodology.md#6-what-is-not-measured): a multi-region
control plane, replica failover, workspaces and approvals under random faults, paid-plan capacity, a
24-hour soak, and clients in more regions. Everything here runs for $0 on GitHub Actions and free tiers.
