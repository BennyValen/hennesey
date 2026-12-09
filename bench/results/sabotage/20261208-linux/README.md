# Checker sabotage run (2026-12-08)

The same chaos suite run against a control plane with the fence check deliberately switched off
(`--sabotage fence-bypass`), to prove the checkers can see a broken fence. 100 trials on a GitHub
Actions Linux runner, commit d7ca2d0, run 48136114337.

**37 of 100 trials were flagged** (invariant 3, a stale holder's write accepted: 29; invariant 8, lease
operations not linearizable: 35). A run with the fence check on and the same checkers is the
published headline. If this run had flagged nothing, the headline would mean nothing.

Files: `summary.json`, `env.json`, `trials.csv` (one row per trial) and `failing/seed-*/` (plan,
result, charges, journal, lease history and worker logs of each flagged trial). The request
histories (`history.jsonl`) and forwarded-request logs (`forwards.json`) were left out for size; they
are in the CI artifact of run 48136114337 (kept 90 days).
