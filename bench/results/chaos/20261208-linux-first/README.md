# First full chaos run (2026-12-08), published as found

20,009 trials (10 shards of 2,000 plus the 9 regression seeds of that day) on GitHub Actions Linux
runners, commit 9deb54a. **11 trials broke a guarantee.** All 11 were a worker frozen between its
recorded intent and its charge:

- 10 against the card API that checks lease numbers: the new owner's reconciler asked the API before
  the API had seen the new lease number, heard "not happened", and the frozen worker's charge then got
  through; the new owner's retry charged again (invariant 5).
- 1 against a plain API: the journal said "failed" for a charge the frozen worker made later
  (invariant 4). The checker now counts this as the zombie window (methodology, section 2.4).

The fix and its evidence are in [the methodology's bugs table](../../../../docs/benchmarks/methodology.md)
and the seeds in [`bench/chaos/regressions.json`](../../../chaos/regressions.json). This run is kept
because it is what the suite found; the published headline is the run after the fix.

Files: `summary.json` (the merged summary), `trials.csv` (one row per trial), `envs.json` (each
shard's machine), `failing/seed-*/` (plan, result, charges, journal and lease history of each failing
trial; the full request histories were left out for size and are in the CI artifact of run
48088795977).
