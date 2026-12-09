# Soak, 2026-12-08

GitHub Actions run [48152596771](https://github.com/BennyValen/hennesey/actions/runs/48152596771),
commit `11327d2`, clean checkout, AMD EPYC 9V74, 4 cores (the same machine type as the first k6
attempt in `../../perf/20261208-linux`). `soak.jsonl` has one line per 5-minute window.

- 340 minutes (the job limit is 6 hours), 1,000 active leases heartbeating, plus short runs.
- 2,034,069 heartbeats, 0 errors; 20,408 runs, 0 errors.
- Heartbeat p99 per window: first 5.9 ms, last 27.2 ms, median window 6.2 ms, worst window 142 ms.
- Server memory: 368 MB in the first window, 410 MB in the last (the highest).
- Database size: 12 MB in the first window, 124 MB in the last.

The tail rose while the database grew. We have not found the cause, and nothing has been changed for
it. This machine type also produced the stalls in the first k6 attempt, so part of the rise may be
the machine; that is not shown either way. A 24-hour soak needs a machine that stays up
(`docs/benchmarks/methodology.md` §7).
