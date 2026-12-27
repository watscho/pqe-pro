# Local mixed-load soak plan

Date: 26 October 2026. This plan and the run manifest fix the method and gates before the full soak starts. Results belong in `docs/evidence/soak/`; a short smoke run is preflight only.

## Workload and isolation

- Two minutes of warmup, followed by six five-minute active cycles: 30 minutes of main offered traffic. Cleanup/checkpoint pauses are additional, not counted as active load.
- Open-loop 30 logical queries/s, equal ordinary JSON (B), progressive NDJSON (C), and root plus independently authorized enrichment (D). Main target: 54,000 logical attempts, 18,000 per variant.
- Deterministic 30% cancellation intent, balanced per variant, at 100 ms from the first fetch. Intent, actual firing, cancelled outcomes and any early partial completion are separate counters. Every variant must actually cancel requests in every phase.
- All variants share a 1500 ms first-fetch budget. D includes both HTTP and authorization boundaries. Client in-flight cap 64; no retries, hidden generator queue or catch-up burst. Rejections, generator drops, unexpected protocol/transport errors or lateness beyond the client budget fail the run.
- Same PostgreSQL data/ports/adapters as the accepted slice, using the separate owned `127.0.0.1:55432/pqe_local_test` database. No database shutdown, reset, migration or external service is part of this soak. Fixed trusted tenant A drives HTTP traffic; independent checkpoint probes verify tenant B after native SQL cancellations.
- Delivery remains the 600 ms HTTP simulator. Its `local_io` unknown remote outcomes are observed and kept separate from PostgreSQL `local_and_remote` cancellation debt. A cancelled fetch does not impose a provider-wide concurrency limit.

The application and simulator share one dedicated Node process, matching the lab composition. The generator, independent PostgreSQL observer, evidence writers and offline analysis are in separate processes. Real Nginx owns 9580; application/source own 9581/9582. A shared exclusive `.runtime/resilience.lock` excludes concurrent resilience/soak runs. The ordinary preview and other suites are kept out of the measurement interval.

## Observation and predeclared gates

| Boundary            | Method and gate                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Memory scope        | Child-process RSS, V8 heap used/total, external/ArrayBuffers, resource high-water RSS, CPU and event-loop p99; generator memory recorded separately                                                     |
| Resident memory     | Application RSS high-water mark at most 768 MiB; child V8 old-space limit 512 MiB is a separate guard                                                                                                   |
| Heap during traffic | Sampled heap used at most 384 MiB; natural GC only during active load                                                                                                                                   |
| Retained heap       | Explicit GC only after independently settled checkpoints; final growth at most 16 MiB over post-warmup baseline; OLS slope at most 0.5 MiB/min over seven checkpoint points                             |
| Sampling            | Every five seconds, bounded one-in-flight IPC/database observation; raw data retained, not only a terminal snapshot                                                                                     |
| Pool/connections    | Application pool at most 20; independent own-application `pg_stat_activity` count, active/idle transaction states and ages; persistent idle transaction older than one second fails                     |
| Cancellation debt   | Any unexpected PostgreSQL debt or unhealthy source fails; no automatic reconciliation masks it                                                                                                          |
| Cleanup             | After each phase all original client/source work must settle within 10 seconds; then 12 seconds quiescence to age out pool/keepalive timers, without releasing leases by timer alone                    |
| Checkpoint baseline | Zero owned requests, source/execution/preparation/quarantine activity, remote simulator work, accepted app/source sockets, pool clients/waiters and independently observed application DB backends      |
| Native cancellation | Four independently observed PgSleep queries aborted at each checkpoint; original promises settle, cancelled clients destroyed, physical lease/debt zero, next tenant B read correct, source pool closed |
| Final teardown      | Application exits naturally after all servers/pools close; no owned TCP servers/sockets or observed soak DB backends; run lock released                                                                 |
| Failures            | Any unhandled rejection, MaxListeners warning, lost observer, unsafe resource bound, evidence/source drift, or failed cleanup makes the run fail                                                        |
| Disk                | At least 512 MiB free before and during the run; append-only bounded raw records, no unrelated cleanup                                                                                                  |

The retained-heap slope is a local regression gate, not statistical proof of zero leaks. Peak heap remains sampled; RSS high-water is taken from process resource usage. Pauses/forced GC make the qualification a defined cyclic envelope, not 30 minutes without any idle interval. The main offered load itself totals 30 minutes.

## Evidence and limits

Each run has its own immutable folder containing the manifest/source hashes, request JSONL, telemetry JSONL/CSV, checkpoint/phase JSON, result/analysis JSON, English Markdown report and memory/connection SVG charts. Failed and smoke runs are retained. The report must distinguish configured traffic, executed traffic, controlled cancellation, partial overload, unexpected failures and generator losses.

This stage does not qualify multi-day soak, multiple replicas/fleet debt, application process death, representative large tenants/plans, real authentication/providers, PgBouncer/TLS/PG18, packet-loss/failover, maximum sustainable capacity, browser paint or production SLO/release gates. Earlier native, browser, benchmark and local fault evidence remain separate.

## Executed result (recorded after completion)

Run `2026-10-26T02-18-17.628Z-soak` passed the unchanged predeclared runtime/profile gates. The [English report](evidence/soak/report.md) and append-only raw evidence separate 30 active main minutes from warmup/checkpoint time, controlled cancellations from completed results, and sampled/provider-owned peaks from PostgreSQL debt. The reporting-only review is preserved separately from the source/criteria manifest.

### Run in CI on 25 December 2026

Run `2026-12-25T05-07-40.449Z-soak` of commit `4083c71` passed the same gates on a GitHub-hosted runner with four processors, Node 24.13.0 and PostgreSQL 17.12, in workflow run 51729332389. That run and its artifact were deleted on 27 December 2026 with the other old workflow runs; the table below is what remains of it.

| Gate or count                   | Observed                                                                   | Limit                  |
| ------------------------------- | -------------------------------------------------------------------------- | ---------------------- |
| Requests, warmup included       | 57,600 offered: 40,320 full, 17,280 cancelled as planned, no other outcome | No unexpected error    |
| Latest start of a request       | 2.1 ms                                                                     | 200 ms                 |
| Requests in flight              | 16                                                                         | 64                     |
| Resident memory                 | 271 MiB                                                                    | 768 MiB                |
| Heap used during traffic        | 78 MiB                                                                     | 384 MiB                |
| Retained heap over seven points | 18.7 to 19.4 MiB, growth 0.7 MiB, slope 0.019 MiB per minute               | 16 MiB, 0.5 per minute |
| Native cancellations            | 4 at each of 7 checkpoints, no database session left at any of them        | The same               |
| Teardown                        | 2.0 s, no database session, no warning, no unhandled rejection             | 10 s                   |

References: [Node 24.13.0 process metrics](https://nodejs.org/download/release/v24.13.0/docs/api/process.html#processmemoryusage), [event-loop delay](https://nodejs.org/download/release/v24.13.0/docs/api/perf_hooks.html#perf_hooksmonitoreventloopdelayoptions), [PostgreSQL 17 activity observation](https://www.postgresql.org/docs/17/monitoring-stats.html).
