# Roadmap

The current baseline is [0.8.2](../CHANGELOG.md#082). It contains items 26 to 40 of the [high-level API work](#high-level-api) and [CI work](#reliability-and-ci).

**Release scope.** Choose a scope below. Items 1 to 7, the [reliability and CI work](#reliability-and-ci), items 8 to 13, the [architecture work](#architecture), items 14 to 16, 42 and 43, the [memory and performance work](#performance-and-memory), and items 17 and 18, [MongoDB and GraphQL](#source-adapters), are done. No further item and no release after 0.8.2 has been approved. Estimates are in hours for one person, including implementation, verification and documentation. They exclude waiting for approval, runner queues and unexpected repairs.

## Release options

| Choice | Scope                                                                                                   | Hours |
| ------ | ------------------------------------------------------------------------------------------------------- | ----: |
| D      | **Done.** The architecture work (8–13)                                                                  |     – |
| E      | **Done.** MongoDB (17), [ADR 016](adr/016-mongodb-source.md)                                            |     – |
| F      | Release 0.9.0 with the finished items 8 to 13, 17, 18, 42 and 43. The owner does not want a release yet |   1–2 |
| G      | The three bottlenecks inside PQE (44–46), each on its own if wanted                                     |  6–13 |

### Proposed releases

| Candidate | Bundle                                                                                                                                           | When to release                                                                                                          | Hours |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------ | ----: |
| 0.9.0     | [8–13](#architecture), [42–43](#performance-and-memory), [GraphQL](adr/015-graphql-source.md) (18) and [MongoDB](adr/016-mongodb-source.md) (17) | All done. The release waits for the owner. The new MongoDB package first needs its entry and Trusted Publisher in npm.   |   1–2 |
| 0.10.0    | **One** of search (19) or analytics (20), and what the owner chooses of [items 44 to 46](#performance-and-memory), 6–13 hours more               | Choose the adapter from a concrete application need. Publish when it passes its integration tests.                       |  9–18 |
| 1.0.0     | Stable public contracts                                                                                                                          | Review compatibility, migration paths, support commitments and real application results. Decide scope after that review. |   TBD |

The versions are proposals. Each estimate includes 1–2 hours for a joint release. Recalculate the remaining work if items move earlier. **Ask first** before updating `main` or publishing.

For each release, follow [the release procedure](engineering/releasing.md). Review public exports, behavior and pinned sibling versions. Run branch and main CI, compare the dry run and publication archives, then verify registry tags, integrity, provenance and clean imports for every package. Obtain explicit owner approval for publication, the tag push and the public GitHub Release. Register any new package and its Trusted Publisher with separate approval.

## Reliability and CI

Items 1–7, 37 and 41 are done. Keep the existing budgets, timeouts and assertions. Use project-owned, disposable PostgreSQL and Nginx processes and respect the [shared run lock](engineering/testing.md#run-lock).

|  ID | Work                                                                     | Hours | Completion check                                                                                                                                                                                                                                                                                                                                                                                          |
| --: | ------------------------------------------------------------------------ | ----: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|   1 | [Resilience](engineering/testing.md#test-resilience)                     |  Done | All eight scenarios run on every push in [a CI job of their own](engineering/continuous-integration.md), with unchanged limits. A second step checks the debt kept during the outage, the cleanup of the database sessions and the report.                                                                                                                                                                |
|   2 | [Fleet](engineering/testing.md#test-fleet)                               |  Done | The six scenarios run on every push in [a CI job of their own](engineering/continuous-integration.md), with unchanged limits. The tests check the connection envelope every 100 ms; the report confirms zero reservations in the journal and no session left. Two new tests show that the watchdog alone resumes a stopped backend.                                                                       |
|   3 | [Coordinator recovery](engineering/testing.md#test-coordinator-recovery) |  Done | All eleven scenarios run on every push [after Fleet in the same CI job](engineering/continuous-integration.md), with unchanged limits. The report confirms that no reservation and no session is left, and now shows the date and versions of its own run.                                                                                                                                                |
|   4 | [Soak smoke](engineering/testing.md#local-soak)                          |  Done | Startup, warmup, two short cycles, three checkpoints, the report and the teardown run on every push in [a CI job of their own](engineering/continuous-integration.md), with unchanged limits. A second step checks the written result, which calls itself a preflight.                                                                                                                                    |
|   5 | Intermittent CI failures                                                 |  Done | Causes and fixes are in [the state history](archive/2026-12-23-state.md): control pool, mass cancellation, optional containment, reference UI, the Next.js refresh report and unbounded browser installations. A new failure needs its own cause; a successful rerun alone does not close it.                                                                                                             |
|   6 | [Full delivery soak](soak-plan.md)                                       |  Done | Runs on request in [a workflow of its own](engineering/continuous-integration.md#measurements), with unchanged limits. The [run of 25 December 2026](soak-plan.md#run-in-ci-on-25-december-2026) passed: no error in 57,600 requests, 0.7 of 16 MiB heap growth, no debt and no database session left.                                                                                                    |
|   7 | [Browser benchmark](engineering/testing.md#benchmark)                    |  Done | Runs on request in [a workflow of its own](engineering/continuous-integration.md#measurements), in stock Chromium on three machines with 100 rounds each; reference results stay separate. On 25 December 2026 the median of the first cards was 611–614 ms with JSON, 7–10 ms with NDJSON and 7–9 ms with two requests. The complete answer took 609–620 ms in all three. All 900 answers were complete. |
|  37 | Open connections at shutdown                                             |  Done | In 0.8.1. Unused connections and those that a client keeps after its last answer no longer hold `pqe.listen()`, `QueryServer`, `ControlServer` and the provider server for 2 to 5 seconds. `tests/listener-shutdown.test.ts` checks it over real TLS.                                                                                                                                                     |
|  41 | Breaker missed some timeouts                                             |  Done | In 0.8.2. A call that runs out of time counts as a failure of the service whichever of the two timers with the same deadline runs first, that of the group or that of the source. `tests/pro-source-breaker.test.ts` fixes the order.                                                                                                                                                                     |

## Architecture

All items are done. The public exports did not change: every package has the same entries and types. The [layering checks](domains/layering.md) keep the result.

|  ID | Work                                                                | Status | Completion check                                                                                                                                                                                                         |
| --: | ------------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
|   8 | [SQL variant dependency](domains/relationships.md)                  | Done   | `SqlVariant` is a port of the engine in `src/execution/application/sql-variant.ts`; Catalog and Work Items no longer import the PostgreSQL adapter. `@pqe-pro/source-postgres` exports it as before.                     |
|   9 | [Catalog layering](domains/catalog.md)                              | Done   | The row shapes with SQL column names are in `application/source-rows.ts`, for Work Items as well. The shapes, the statements and the behaviour are the same.                                                             |
|  10 | [PostgreSQL target guard](engineering/security.md#database-targets) | Done   | `tests/postgres/qualification-target.ts` names the pinned set and guards its paths; `target.ts` only selects. Every refusal keeps its code and is tested in isolated directories. No stand was touched.                  |
|  11 | [Reference runtime](domains/reference-runtime.md)                   | Done   | `optional-policy.ts` is application code; `metrics-summary.ts` and `startup-diagnostic.ts` are infrastructure of the worker.                                                                                             |
|  12 | [Shared code](domains/shared-and-telemetry.md)                      | Done   | The signed cursor moved to the worker, the statement timings to the fenced pool, and the Prometheus line to `src/shared/application`. The browser, React, Vue, Angular and Next.js packages are identical byte for byte. |
|  13 | [Architecture rules](domains/layering.md)                           | Done   | `scripts/check-architecture.mjs` keeps shared code free of every context, and Catalog and Work Items free of adapters and of each other. Tests cover allowed and forbidden imports.                                      |

## Performance and memory

Items 14 to 16, 42 and 43 are done. Items 44 to 46 are proposals from the [performance analysis](performance-analysis.md); none is approved.

|  ID | Work                                                                                                      | Hours | Completion check                                                                                                                                                                                                                                                                                            |
| --: | --------------------------------------------------------------------------------------------------------- | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  14 | [Memory budget](memory-profiles.md)                                                                       |  Done | Measured on 25 December 2026 for every mode over real HTTP: requests kept at most 19 % of what 0.8.2 reserves for them, and nothing is left afterwards.                                                                                                                                                     |
|  15 | [Workload profiles](../packages/README.md#choosing-memorybytes)                                           |  Done | The package guide has a rule and an example load for each mode, checked with random arrivals. `npm run profile:modes` repeats the measurement.                                                                                                                                                              |
|  16 | [Performance analysis](performance-analysis.md)                                                           |  Done | Measured on 25 December 2026 for `page`, `card`, `enrich` and `search`: the time of the services, scheduling, PQE, transport and React in Chromium. Five bottlenecks in order, each with a verification case; items 44 to 46 follow from the first three. `npm run profile:stages` repeats the measurement. |
|  42 | [Halve the memory charge](memory-profiles.md#before-and-after)                                            |  Done | The default `materializationOverheadFactor` is 2 instead of 4. The same `memoryBytes` holds twice as many requests and rights checks, and live memory stays below half of the reservation. Not released yet.                                                                                                |
|  43 | [Larger source answers](memory-profiles.md#the-largest-answers-of-a-service)                              |  Done | 4096 keys and 16384 values for every page size, raw and parsed. Memory and processor time of the largest answers are measured. Not released yet.                                                                                                                                                            |
|  44 | [All groups at once](performance-analysis.md#1-groups-wait-for-their-turn)                                |   1–3 | Proposed. `page`, `enrich` and `search` run up to four groups at once, as `card` does. A `page` with four groups answered in 415 instead of 617 ms, and the same memory served half as many again. Changes a default, so it needs an owner decision and a load test with one busy source.                   |
|  45 | [Check each value once](performance-analysis.md#2-values-are-checked-many-times)                          |   3–6 | Proposed. Remove the repeated walks over the same value. A prototype needed 20 % less processor time for ordinary values and 35 % less for many small objects. The old and the new code must accept and refuse the same values with the same codes.                                                         |
|  46 | [Faster reading of source answers](performance-analysis.md#3-large-answers-of-services-block-the-process) |   2–4 | Proposed. A simpler loop read five answers of 64 KB in 2.1 instead of 6.3 ms. The old and the new reader must accept, refuse and name the same texts alike.                                                                                                                                                 |

## High-level API

The goal, the use cases and the draft modes are in [the proposal](high-level-api.md). Items 26 to 30 repair behaviour that the modes would otherwise expose. The owner asked for items 32 to 35 together with item 31; each needs its own design first. **Ask first** before starting an item that changes documented behaviour or a limit.

|  ID | Work                                                                                                                                                                       | Status         | Completion check                                                                                                                                            |
| --: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  26 | [Memory charge by declared size](adr/005-memory-charge-by-declared-size.md)                                                                                                | Done, in 0.8.0 | Reference numbers unchanged, admission equals the plan, heap growth stays below the reservation.                                                            |
|  27 | [Containment of an optional source](adr/004-optional-source-containment.md)                                                                                                | Done, in 0.8.0 | Six unproven calls close one source and nothing else; uncertain ownership still closes the engine; PostgreSQL case.                                         |
|  28 | [Active request limit per tenant](adr/006-active-request-limit-per-tenant.md)                                                                                              | Done, in 0.8.0 | One busy tenant cannot hold every lease of a source; small tenants keep full pages beside it.                                                               |
|  29 | [Group start order chosen by the server](adr/007-server-chosen-group-order.md)                                                                                             | Done, in 0.8.0 | A fast group is not delayed by slow ones because of the client's order.                                                                                     |
|  30 | [Latest input only in the browser store](adr/008-latest-input-in-the-browser-store.md)                                                                                     | Done, in 0.8.0 | A burst of inputs never throws `STORE_RUN_LIMIT` and never repeats a dispatched request.                                                                    |
|  31 | [`createPqe()`, a mountable request handler and the modes `page`, `card`, `enrich`](adr/009-create-pqe-and-modes.md)                                                       | Done, in 0.8.0 | The Board example loses its manual wiring and keeps its behaviour.                                                                                          |
|  32 | [Report errors thrown by host code](adr/010-errors-of-host-code.md) (loaders, `authorize`, `identity`) to the host                                                         | Done, in 0.8.0 | A programming error reaches the host's log with its stack and never the client.                                                                             |
|  33 | [Defaults for sources, `RestSource`, the `scarce` profile and reasons for wrong requests](adr/011-simpler-sources.md)                                                      | Done, in 0.8.0 | A source needs only its address and credentials; `GET` with a path works.                                                                                   |
|  34 | [A handler for Web `Request` and `Response`, first for Next.js route handlers](adr/012-web-request-handler.md)                                                             | Done, in 0.8.0 | Backpressure and proven delivery or cancellation over Web streams, in a real Next.js build.                                                                 |
|  35 | [The modes `search` and `patient`](adr/013-search-and-patient-modes.md)                                                                                                    | Done, in 0.8.0 | `search`: one request per rested input, in two browsers. `patient`: a slow group arrives while fast requests keep their time, also in browsers over HTTP/2. |
|  36 | Tests of the handler in Express and Fastify                                                                                                                                | Done           | The documented setup works in both, from the first event to shutdown.                                                                                       |
|  38 | [Complete installation with one copy of `zod`](adr/014-one-copy-of-zod.md)                                                                                                 | Done, in 0.8.1 | Every package works when it is installed alone, on four Node versions. The Board example has one `zod` and 35 KB of browser code with gzip instead of 193.  |
|  39 | [A short README](../README.md): first a `createPqe()` example and when PQE is not needed, then packages and versions; the rest is in [the repository guide](repository.md) | Done           | A test type-checks its examples.                                                                                                                            |
|  40 | [`require()` and the supported TypeScript settings](../packages/README.md#commonjs-and-typescript)                                                                         | Done, in CI    | Every entry gives the same instance with `require()` and `import` on four Node versions; Board runs with a CommonJS server.                                 |

## Source adapters

Existing [adapters](domains/execution-adapters.md) cover PostgreSQL, HTTP, GraphQL, MySQL 8.4, MongoDB, unary gRPC and Redis. All open entries below are **candidates**. Select a use case and agree on the supported service and client versions before implementation. **Ask first** before adding or upgrading a dependency.

Each estimate includes types, documentation, package tests and CI against a real service. Validate tenant isolation, response limits, deadlines, cancellation and [physical settlement](engineering/resource-ownership.md). Document which work remains outstanding after a local abort and how it is accounted for.

|  ID | Candidate                                                    | Hours | Distinct application case to prove                                                          |
| --: | ------------------------------------------------------------ | ----: | ------------------------------------------------------------------------------------------- |
|  17 | [MongoDB](adr/016-mongodb-source.md), **done**, not released |     – | Read tenant-scoped documents and bound cursor and pool use during cancellation.             |
|  18 | [GraphQL](adr/015-graphql-source.md), **done**, not released |     – | Execute registered operations and validate responses containing both data and field errors. |
|  19 | Elasticsearch or OpenSearch                                  |  8–16 | Pick one service first. Verify scoped search, pagination and partial shard failures.        |
|  20 | ClickHouse                                                   |  8–16 | Bound analytic result streams and account for long-running queries after disconnect.        |
|  21 | SQLite                                                       |   4–8 | Verify local reads, lock contention and interruption with a real database file.             |
|  22 | Microsoft SQL Server                                         | 10–20 | Exercise parameterized reads, cancellation and safe reuse of pooled sessions.               |

## Parked qualification

Items 23–25 require an explicit decision to resume the [PRO programme](qualification/README.md). Estimate them after an authorized assessment of the stands. They are outside routine npm release checks.

|  ID | Work                                                                                   | Prerequisite                                                                                                                                            |
| --: | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
|  23 | Formal 69-stage qualification, candidate freeze and review receipts                    | Owner approval and a ready reference stand from 24.                                                                                                     |
|  24 | [Reference stand and certificates](qualification/stands.md#known-gaps)                 | The documented rc12 certificate window ended around 12 December 2026. Decide how to handle certificates and pinned host paths before reusing the stand. |
|  25 | [PostgreSQL 17 and 18 qualification soaks](engineering/testing.md#qualification-soaks) | Run inside 23 only. Each requires an uninterrupted two-hour window on the reference host.                                                               |

The host paths are in `scripts/qualification/m5-profile-seal.mjs`, `scripts/qualification/docker-host.mjs`, `ops/ci/runner-contract.json` and `tests/qualification/m5-reference-host.test.mjs`. Leave them untouched while qualification is parked.

## Maintaining the plan

Keep task IDs stable when work moves between releases. Remove completed work from the open list and update the release estimates. Record results here or in the page they concern, the new position in [current state](qualification/state.md), decisions in [the owner log](qualification/decisions.md) and release changes in the [changelog](../CHANGELOG.md). Check [domain divergences](domains/README.md), [CI coverage](engineering/continuous-integration.md) and the [v9 plan](qualification/v9-plan.md) when revising scope. Follow [AGENTS.md](../AGENTS.md) for all approval boundaries.

## Published milestones

[Version 0.8.2](../CHANGELOG.md#082) repairs the breaker, which missed some timeouts since 0.8.0, and describes the use from CommonJS.

[Version 0.8.1](../CHANGELOG.md#081) repairs the installation of a single package with npm, shares one `zod` with the application and stops servers without waiting for open connections.

[Version 0.8.0](../CHANGELOG.md#080) adds `createPqe()`, modes, handlers for existing servers and Next.js, `RestSource`, limits per tenant and the containment of optional sources.

[Version 0.7.2](../CHANGELOG.md#072) corrects the outcome code of an unexpected generation transition and extends CI through Nginx, both browsers and the control fault scenarios.

[Version 0.7.1](../CHANGELOG.md#071) links all package homepages to the [documentation site](https://watscho.github.io/pqe-pro) with runnable examples and error guidance.

[Version 0.7.0](../CHANGELOG.md#070) adds memory planning and diagnostics, opt-in `previousData` and HTTP terminal observations.

[Version 0.6.0](../CHANGELOG.md#060) adds the HTTP Provider SDK, Redis source and Next.js App Router integration.

[Version 0.5.0](../CHANGELOG.md#050) adds optional [execution and source tracing](operations/telemetry.md#execution-traces) through the host OpenTelemetry SDK.

[Version 0.4.0](../CHANGELOG.md#040) ships Vue 3 and Angular 22 bindings, MySQL 8.4 and unary gRPC sources, and scoped client providers for React and Vue. Configuration and verification are described in [execution adapters](domains/execution-adapters.md) and [protocol and clients](domains/protocol-and-clients.md).
