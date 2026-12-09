# Performance, k6 second attempt, 2026-12-09

The same k6 job as `../20261208-linux`, re-run once at the same commit (`11327d2`, clean checkout) in
GitHub Actions run [48152596771](https://github.com/BennyValen/hennesey/actions/runs/48152596771),
attempt 2. Machine: AMD EPYC 9V45, 4 cores.

| Active leases | Heartbeat p99 | Not sent on time (5 runs) |
|---|---|---|
| 10 | 2.6 ms | 0 |
| 100 | 3.3 ms | 0 |
| 1,000 | 3.6 ms | 0 |
| 10,000 | 13.6 ms | 2,378 |

- Errors: 0 at every level.
- Capacity with 1,000 active leases: p99 within 50 ms up to 700 requests per second (p99 13.6 ms); at
  1,301 requests per second it was 55.9 ms.
- One sandbox, 1,000 contenders a second: 0 wrong winners; refusal p99 8.5 ms; every attempt sent on time.

The site shows the first attempt, which had the higher p99, and this one next to it. The rule was
written before this attempt finished (`docs/benchmarks/methodology.md` §5).
