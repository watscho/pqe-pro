# Operations qualification exercises

Status: authored checklist; no native exercise was executed by the operations chat. The parent owns the exclusive qualification queue. Run only after editors reach a checkpoint and one candidate/configuration/threshold set is frozen. Preserve source hashes, commands, versions, exact targets, offered/admitted/outcome counts, raw observations and all failures in an English evidence bundle.

## Execution ownership

The parent runs `npm run check`, `npm test`, `npm run build` and relevant existing serial suites. The operations chat ran only `node --test tests/pro-telemetry.test.ts` and file-scoped ESLint/Prettier. No Docker, PostgreSQL, Nginx, browser, load, native fault, migration or monitoring service action is implied by this checklist. Do not bypass `.runtime/resilience.lock`, start preview during native tests, edit frozen sources or reuse a role slot to shorten a run.

## Required campaigns and acceptance

| Exercise                | Evidence and invariant                                                                                                                                                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Private metrics         | Verified-TLS success with authorized bearer; missing/invalid bearer denied; no credential echo, no cache; public proxy denies JSON and text metrics; oversize/malformed sample fails without zero substitution                                          |
| Terminal correlation    | A real request has a server-generated request ID, logical status, transport result, cleanup disposition and source logical/physical operation records; no identity/token/raw body/SQL in records or text labels                                         |
| Scrape/cardinality      | All routes/queries/source IDs remain within registered domains; repeated new request/operation IDs do not grow series; max-registry payload remains within writer body cap; no raw rings in text metrics                                                |
| Monitor failure         | Scrape outage raises unknown/unavailable; does not create healthy zero gauges; dashboard distinguishes missing instrumentation; evaluator uses actual expressions and notification routing in the owned operations environment                          |
| Drain / slow reader     | Readiness removed before new dispatch; actual old proxy workers exit before backend stop; blocked/padded TCP writer is measured separately from small paused response; cleanup owns original source work; exact short-cutoff/destructive outcomes saved |
| Debt / abort storm      | Saturated original physical operations, controlled cancels, logical and physical outcomes separately observed; debt retains capacity and fails readiness; alert observes nonzero debt; no timer-only release                                            |
| Coordinator restart     | Real compiled controller SIGKILL; old epoch cannot mutate; existing worker generation reservations survive election; lost ACK resolved by committed outcome lookup without business replay; alert/ownership continuity recorded                         |
| Orphan/surge            | Three active plus fourth shared slot; orphan blocks a second replacement; forged/foreign/incomplete receipts rejected; only trusted runtime fencing plus positive original source settlement retires                                                    |
| Strict provider restart | Original operation hashes/outcomes persist; missing dispatch/cancel ACK does not replay; provider status unavailable remains charged; local-only unknowns remain distinct                                                                               |
| Rollback                | Exact compatible frozen prior artifact/config; route new requests after readiness/admission; active streams retain version; keys remain verifiable for approved TTL; no DDL rollback, journal reset or debt loss                                        |
| Isolation containment   | Simulated fixture-only isolation/protocol alert stops affected admission and preserves sanitized evidence; actual tenant/header/D revocation native suites pass before reopen                                                                           |
| Long-run monitoring     | Two uninterrupted active hours per PG17/TLS and PG18/TLS, complete timeseries, no forced active GC, independent final backends/transactions/debt and quiescent retained heap; alert evaluation does not change frozen gates                             |

Existing component runner selectors include `startup`, `application`, `boundary`, `browser`, `control`, `control-pool`, `coordination`, `provider` and `ssr` under `node tests/pro/run.mjs <selector>`. They share one lock and are not the complete exercise matrix. In particular the existing controller crash component is metadata-only until the parent's real-worker distributed-fault additions pass. Neither this checklist nor an existing graceful pass certifies destructive cutoff, full rolling upgrade, alert delivery or a frozen soak.

## Evidence review

For every row record pass/fail/unexecuted, immutable target/artifact/source hashes, raw log/time-series paths, exact commands and independent observer proof. Compare metrics against observer identities instead of trusting the counters under test. Preserve intended cancellation separately from actual terminal outcome. Hash dashboard/rules/runbooks and pinned monitoring tool versions with the candidate. Real `promtool` rule parsing/evaluation, private scrape integration, monitored fault exercises and on-call delivery remain explicit gates until executed.
