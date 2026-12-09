# Chaos run after the fix (2026-12-08): the published headline

20,020 trials on GitHub Actions Linux runners (10 shards of 2,000 random trials, plus the 20 kept
failing seeds of `bench/chaos/regressions.json`), commit d7ca2d0, run 48136114385, Postgres 16.

- **0 trials broke a guarantee.** One-sided 95% upper bound with zero failures: 1.5 per 10,000
  trials. This is not "100% reliable": it says the failure rate is very likely below that bound,
  for the faults this suite injects (methodology, sections 2.2 and 2.5).
- Lease histories: 20,016 linearizable, 0 not, 4 inconclusive (the checker's search limit).
- 572 trials did not finish by their 30 s deadline. They are still checked for every safety rule;
  they count as "not completed", never as passed (methodology, section 2.1).
- Known limit, the zombie window: against a card API that neither dedupes nor checks lease numbers,
  38 of 11,898 trials charged twice because a worker frozen after its recorded intent sent its
  request after a takeover (0.22%–0.44%, Clopper–Pearson 95%, rounded outwards). Against an idempotent or fenced API:
  0 of 4,113 and 0 of 4,009.

The run before the fix (11 failures) is kept in [`../20261208-linux-first`](../20261208-linux-first).

Files: `summary.json` (the merged summary), `env.json` (the first shard's machine), `envs.json`
(every shard's machine), `trials.csv` (one row per trial). The per-trial results file
(`results.jsonl`, 6.8 MB) is in the CI artifact `chaos-shard-*` of run 48136114385 (kept 90 days).

The CI merge step of this run stopped on a seed that appeared twice: a replayed kept seed (numbered
from the same date) and a random trial. Both are separate executions of the same plan and both are
counted; `bench/chaos/merge.ts` now allows that overlap and still refuses overlapping random shards.
This folder was merged with that fixed script from the downloaded shard artifacts.
