# Performance, 2026-12-08 (published on the site)

GitHub Actions run [48152596771](https://github.com/BennyValen/hennesey/actions/runs/48152596771),
commit `11327d2`, clean checkout. Two CI jobs, merged with `bench/perf/merge.ts`; `envs.json` names
each job's machine.

| Job | Machine | Suites |
|---|---|---|
| `sdk` | AMD EPYC 7763, 4 cores | journal overhead, 50-step run, recovery vs lease length, false takeovers |
| `k6` (attempt 1) | AMD EPYC 9V74, 4 cores | lease operations at 10 to 10,000 active leases, one sandbox with 1,000 contenders, capacity |

## Load (k6, open loop, 5 runs per level, median of the runs' p99)

| Active leases | Heartbeat p99 | Not sent on time (5 runs) |
|---|---|---|
| 10 | 157.8 ms | 1 |
| 100 | 258.7 ms | 19 |
| 1,000 | 237.5 ms | 139 |
| 10,000 | 4,277 ms | 124,569 |

- Errors: median 0 at every level; one of the five runs at 10,000 leases had 0.1 %.
- Capacity with 1,000 active leases: p99 was already over 50 ms at the lowest rate tried (249 requests
  per second, p99 408.7 ms). The goal is missed on this machine.
- One sandbox, 1,000 contenders a second: 0 wrong winners; refusal p99 5,095 ms; 186,077 attempts
  could not be sent on time over the five runs (the machine could not drive the load).

This attempt stalled for 100 to 400 ms on about one request in twenty while the medians stayed at
2 to 3 ms. It is the worse of two attempts at the same commit, and the site shows it by a rule written
before the second attempt finished (`docs/benchmarks/methodology.md` §5). The second attempt is in
`../20261209-linux-k6-rerun`.

## SDK suites

- Journal: a median 7.8 ms added per effect on a 500 ms tool call (p99 14.3 ms, 40 calls).
- 50-step run: 12 ms longer per step than without Hennesey (4 calls to the control plane per step).
- Recovery after the worker is killed, median (p95): 1.5 s lease 1.2 s (1.5 s); 5 s lease 4.2 s
  (4.8 s); 10 s lease 7.3 s (9.0 s); 20 s lease, the default, 14.1 s (19.4 s); 60 s lease 48.9 s (58.5 s).
- False takeovers behind a jittery network: 57 per worker-hour with a 1.5 s lease, 0 with 5 s and longer.
