# Roadmap

The current baseline is [0.7.1](../CHANGELOG.md#071), a documentation release with the same runtime code as [0.7.0](https://github.com/watscho/pqe-pro/releases/tag/v0.7.0). The [unreleased changes](../CHANGELOG.md#unreleased) include the coordination rejection fix, retirement of Legacy Lab, catalog image validation, response limit clarifications and the new control, Nginx and browser checks. They are the starting point for the next release.

**Next decision.** Choose a scope below. The recommended starting point is item 1, [Resilience](#reliability-and-ci). For the first change, run the existing `npm run test:resilience` suite on an isolated PostgreSQL 17 runner with Nginx. Keep its cluster restart separate from the browser and fleet checks. No next item or release has been approved. Estimates are in hours for one person, including implementation, verification and documentation. They exclude waiting for approval, runner queues and unexpected repairs.

## Release options

| Choice | Scope                                                                   |    Hours |
| ------ | ----------------------------------------------------------------------- | -------: |
| A      | Release the existing changes after compatibility and publication checks |      1–2 |
| **B**  | **Recommended.** Finish items 1–5, then release the reliability fixes   | **8–17** |
| C      | Finish items 1–7 including the full soak and benchmark, then release    |    12–25 |
| D      | Finish items 1–13 including the architecture work, then release         |    19–40 |
| E      | Start with MongoDB (17), with publication planned separately            |     8–16 |
| F      | Start with GraphQL (18), with publication planned separately            |     5–10 |

### Proposed sequence for option B

| Candidate | Bundle                                                                                      | When to release                                                                                                                                                               | Hours |
| --------- | ------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----: |
| 0.7.2     | Existing changes and [1–5](#reliability-and-ci)                                             | After the fault scenarios pass on disposable runners and the public API review confirms patch compatibility. Highlight the change to `CONTROL_REJECTED` in the release notes. |  8–17 |
| 0.8.0     | [6–7](#reliability-and-ci), [8–13](#architecture) and [MongoDB](#source-adapters) (17)      | Once the measurement workflows are separate from routine CI and the selected adapter passes its real-service and package checks.                                              | 20–41 |
| 0.9.0     | [14–16](#performance-and-memory), GraphQL (18) and **one** of search (19) or analytics (20) | Choose the second adapter from a concrete application need. Publish when the workload guidance is reproducible and both adapters pass integration tests.                      | 21–43 |
| 1.0.0     | Stable public contracts                                                                     | Review compatibility, migration paths, support commitments and real application results. Decide scope after that review.                                                      |   TBD |

The versions are proposals. Each of the first three estimates includes 1–2 hours for a joint release. Recalculate the remaining work if items move earlier. Architecture changes can be reviewed and merged independently. **Ask first** before updating `main` or publishing.

For each release, follow [the release procedure](engineering/releasing.md). Review public exports, behavior and pinned sibling versions. Run branch and main CI, compare the dry run and publication archives, then verify registry tags, integrity, provenance and clean imports for every package. Obtain explicit owner approval for publication, the tag push and the public GitHub Release. Register any new package and its Trusted Publisher with separate approval.

## Reliability and CI

Items 1–5 take **7–14 hours**. Items 6–7 add **4–8 hours**. Keep the existing budgets, timeouts and assertions. Use project-owned, disposable PostgreSQL and Nginx processes and respect the [shared run lock](engineering/testing.md#run-lock).

|  ID | Work                                                                     | Hours | Completion check                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| --: | ------------------------------------------------------------------------ | ----: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1 | [Resilience](engineering/testing.md#test-resilience)                     |   1–2 | Run all eight scenarios in CI, including pool saturation, SQL and stream cancellation, backpressure and database restart. Check retained debt during the outage, backend cleanup and the report.                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
|   2 | [Fleet](engineering/testing.md#test-fleet)                               |   2–4 | Exercise three workers behind Nginx, worker death, graceful coordinator restart and a paused backend. Verify the watchdog, the connection envelope and zero reservations in the journal at teardown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
|   3 | [Coordinator recovery](engineering/testing.md#test-coordinator-recovery) |   2–4 | Run **after 2** using the journal that Fleet created. Cover all eleven scenarios, including competing owners and session loss. Prove that debt survives process death until the original backends are gone.                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
|   4 | [Soak smoke](engineering/testing.md#local-soak)                          |   1–2 | Exercise startup, two short cycles, checkpoints, report generation and teardown in routine CI. Label the result as a preflight.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
|   5 | Intermittent CI failures                                                 |   1–2 | The coordination job's control pool, mass cancellation, optional containment and reference UI failures are [diagnosed and fixed](qualification/state.md) on `codex/coordination-stability`. Still open: reproduce and diagnose the [Next.js refresh cancellation](https://github.com/watscho/pqe-pro/actions/runs/49533517337), which may also explain the [latest Next.js failure](https://github.com/watscho/pqe-pro/actions/runs/51279942851), and bound the browser installation that hung for 29 minutes in the `postgres` job of the same run. Record the cause and verify fixes with the original assertions. A successful rerun alone leaves the issue open. |
|   6 | [Full delivery soak](soak-plan.md)                                       |   2–4 | After 4, run the 30-minute active profile manually or on a schedule. Retain all checkpoints and review heap drift, scheduling lag, cancellation and zero backends at teardown.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
|   7 | [Browser benchmark](engineering/testing.md#benchmark)                    |   2–4 | Agree on the browser environment first. Run separately from routine CI, rotate JSON, NDJSON and two requests, and record versions, sample counts and timing distributions. Keep reference measurements separate.                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

## Architecture

Allow **7–15 hours**. Pair 8 with 9 and 12 with 13. Keep public imports working throughout. Run the [architecture checks](development-workflow.md#static-checks) and exercise the affected packages and adapters after each change.

|  ID | Work                                                                | Hours | Completion check                                                                                                                                                                                                 |
| --: | ------------------------------------------------------------------- | ----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   8 | [SQL variant dependency](domains/README.md)                         |   1–2 | Catalog and Work Items consume the contract through a port. Retain the public `SqlVariant` export and verify both domains on PostgreSQL.                                                                         |
|   9 | [Catalog layering](domains/catalog.md)                              |   1–3 | Move SQL row shapes out of `domain/registered-model.ts`. Verify authorization, both sort orders, prices and nullable image URLs.                                                                                 |
|  10 | [PostgreSQL target guard](engineering/security.md#database-targets) |   1–2 | Separate local selection from the pinned qualification identity in `tests/postgres/target.ts`. Preserve all refusal paths using isolated test directories. **Ask first** before touching a stand or its scripts. |
|  11 | [Reference runtime](domains/reference-runtime.md)                   |   1–2 | Assign `metrics-summary.ts`, `startup-diagnostic.ts` and `optional-policy.ts` to their layers. Verify startup, metrics access and optional admission.                                                            |
|  12 | [Shared code](domains/shared-and-telemetry.md)                      |   2–4 | Move single-consumer code to its owner. Check the package graph and browser bundles for accidental dependencies.                                                                                                 |
|  13 | Architecture rules                                                  |   1–2 | After 12, cover `src/shared/infrastructure` in `scripts/check-architecture.mjs`. Test both an allowed import and a forbidden dependency.                                                                         |

## Performance and memory

Allow **7–15 hours** for measurement and analysis. Item 14 is the open memory decision in the [divergence review](qualification/divergences-v8.md). Items 15 and 16 are proposed follow-ups. Estimate any implementation changes after the measurements.

|  ID | Work                                                        | Hours | Completion check                                                                                                                                                                                                                                     |
| --: | ----------------------------------------------------------- | ----: | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  14 | [Memory budget](domains/query-execution.md#memory-planning) |   3–6 | Measure representative stream and aggregate workloads. Compare logical reservations, actual process memory, rejection counts and cleanup. The current 128 MiB admits three maximum streams or two aggregates. **Ask first** before changing a limit. |
|  15 | Workload profiles                                           |   2–4 | Use 14 to document reproducible examples with payload sizes, concurrency and resource costs. State where each recommendation applies.                                                                                                                |
|  16 | Performance analysis                                        |   2–5 | Use 6, 7 and 14 to separate scheduling, source, transport and rendering time. Rank measured bottlenecks and propose a verification case for each.                                                                                                    |

## Source adapters

Existing [adapters](domains/execution-adapters.md) cover PostgreSQL, HTTP, MySQL 8.4, unary gRPC and Redis. All entries below are **candidates**. Select a use case and agree on the supported service and client versions before implementation. **Ask first** before adding or upgrading a dependency.

Each estimate includes types, documentation, package tests and CI against a real service. Validate tenant isolation, response limits, deadlines, cancellation and [physical settlement](engineering/resource-ownership.md). Document which work remains outstanding after a local abort and how it is accounted for.

|  ID | Candidate                   | Hours | Distinct application case to prove                                                          |
| --: | --------------------------- | ----: | ------------------------------------------------------------------------------------------- |
|  17 | MongoDB                     |  8–16 | Read tenant-scoped documents and bound cursor and pool use during cancellation.             |
|  18 | GraphQL                     |  5–10 | Execute registered operations and validate responses containing both data and field errors. |
|  19 | Elasticsearch or OpenSearch |  8–16 | Pick one service first. Verify scoped search, pagination and partial shard failures.        |
|  20 | ClickHouse                  |  8–16 | Bound analytic result streams and account for long-running queries after disconnect.        |
|  21 | SQLite                      |   4–8 | Verify local reads, lock contention and interruption with a real database file.             |
|  22 | Microsoft SQL Server        | 10–20 | Exercise parameterized reads, cancellation and safe reuse of pooled sessions.               |

## Parked qualification

Items 23–25 require an explicit decision to resume the [PRO programme](qualification/README.md). Estimate them after an authorized assessment of the stands. They are outside routine npm release checks.

|  ID | Work                                                                                   | Prerequisite                                                                                                                                            |
| --: | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  23 | Formal 69-stage qualification, candidate freeze and review receipts                    | Owner approval and a ready reference stand from 24.                                                                                                     |
|  24 | [Reference stand and certificates](qualification/stands.md#known-gaps)                 | The documented rc12 certificate window ended around 12 December 2026. Decide how to handle certificates and pinned host paths before reusing the stand. |
|  25 | [PostgreSQL 17 and 18 qualification soaks](engineering/testing.md#qualification-soaks) | Run inside 23 only. Each requires an uninterrupted two-hour window on the reference host.                                                               |

The host paths are in `scripts/qualification/m5-profile-seal.mjs`, `scripts/qualification/docker-host.mjs`, `ops/ci/runner-contract.json` and `tests/qualification/m5-reference-host.test.mjs`. Leave them untouched while qualification is parked.

## Maintaining the plan

Keep task IDs stable when work moves between releases. Remove completed work from the open list and update the release estimates. Record results in [current state](qualification/state.md), decisions in [the owner log](qualification/decisions.md) and release changes in the [changelog](../CHANGELOG.md). Check [domain divergences](domains/README.md), [CI coverage](engineering/testing.md#continuous-integration) and the [v9 plan](qualification/v9-plan.md) when revising scope. Follow [AGENTS.md](../AGENTS.md) for all approval boundaries.

## Published milestones

[Version 0.7.1](../CHANGELOG.md#071) links all package homepages to the [documentation site](https://watscho.github.io/pqe-pro) with runnable examples and error guidance.

[Version 0.7.0](../CHANGELOG.md#070) adds memory planning and diagnostics, opt-in `previousData` and HTTP terminal observations.

[Version 0.6.0](../CHANGELOG.md#060) adds the HTTP Provider SDK, Redis source and Next.js App Router integration.

[Version 0.5.0](../CHANGELOG.md#050) adds optional [execution and source tracing](operations/telemetry.md#execution-traces) through the host OpenTelemetry SDK.

[Version 0.4.0](../CHANGELOG.md#040) ships Vue 3 and Angular 22 bindings, MySQL 8.4 and unary gRPC sources, and scoped client providers for React and Vue. Configuration and verification are described in [execution adapters](domains/execution-adapters.md) and [protocol and clients](domains/protocol-and-clients.md).
