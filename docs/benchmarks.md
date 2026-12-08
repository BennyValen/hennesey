# Benchmarks

The published benchmark numbers live in one place: **[/proof](https://hennesey-udsr.vercel.app/proof)**, drawn from the result folders in [`bench/results/`](../bench/results) of this repository. Every number there links to its raw data, and a build check fails if the page and the data disagree.

- **What is measured, how, and what is not:** [Benchmark method](benchmarks/methodology.md) (fault model, the eight invariants, statistics, baseline settings, the bugs the suite found, threats to validity).
- **Run it yourself:** [`bench/README.md`](../bench/README.md). One command per suite (`pnpm bench:chaos`, `pnpm bench:perf`, `pnpm bench:baselines`, `pnpm bench:hosted`), Docker Compose for the databases.
- **Only Linux runs are published**, from a clean checkout, with the machine, commit and settings in each run's `env.json`.

## Not published yet

Portable snapshots, failover between providers, and timings against real providers (E2B, Fly Sprites, Daytona) were measured once on a Windows laptop in November 2026. They are kept in the history of this file but are not part of the published results until they are re-measured on Linux. Until then, see [provider notes](provider-notes.md) for what each provider did in practice.

## Hosted latency, in short

A hosted call costs the network trip to the control plane's region (Mumbai) plus the server's own time, which includes several sequential database round trips per call. The measured numbers, from each place we could measure from, are on [/proof](https://hennesey-udsr.vercel.app/proof#hosted). Put your workers near the region, or run the open-source local server next to them for development.
