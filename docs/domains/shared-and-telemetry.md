# Shared and telemetry

This page describes the two technical modules that serve every context: `src/shared` (bounded JSON parsing, the cursor port and a set of infrastructure helpers) and `src/telemetry` (the bounded adapter of the engine's `Telemetry` port and the worker resource gauges). Read it before changing anything in either directory, before adding a metric or a label, and before reaching for a "shared" helper from a new context. How operators scrape and read the metrics is in the [telemetry runbook](../operations/telemetry.md).

## Purpose and scope

- `src/shared` owns no business decision and is not a bounded context. Its `application/` folder holds the only two pure, cross-context pieces: `parseBoundedJson` and the `CursorCodec` port. Its `infrastructure/` folder holds Node-bound helpers that the reference runtimes and the PostgreSQL and coordination adapters reuse: the signed cursor, UUIDv7 identifiers, the process shell, the private configuration reader, the private metrics listener and sanitized database diagnostics. The [domain map](README.md) calls the module a shared kernel; only the `application/` half fits that name.
- `src/telemetry` decides metric names, label domains, ring sizes and which first records are retained. It turns observer calls from the engine and the host into strict, frozen, bounded records and fixed-label Prometheus text. It owns no grant, lease, timer, retry or settlement, and an observer failure never changes execution.

Not covered here: the `Telemetry` port and its phase, outcome and reason vocabularies, which belong to [query execution](query-execution.md); the authenticated metrics routes of the worker ([execution adapters](execution-adapters.md)) and the composition that wires them ([reference runtime](reference-runtime.md)); the meaning of each metric for operators, dashboards and alerts ([telemetry runbook](../operations/telemetry.md)).

## Where the code is

Neither directory is a composition root. `src/telemetry` has no layer subfolders.

| Path                                                      | Contents                                                                                            |
| --------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| `src/shared/application/bounded-json.ts`                  | `parseBoundedJson`, `JsonLimits`                                                                    |
| `src/shared/application/cursor.ts`                        | `CursorCodec<T>`: `seal(payload, binding)`, `open(token, binding)`                                  |
| `src/shared/infrastructure/signed-cursor.ts`              | `signedCursor`: HMAC-SHA-256 implementation of `CursorCodec`                                        |
| `src/shared/infrastructure/uuid-v7.ts`                    | `uuidV7`, `encodeUuidV7`                                                                            |
| `src/shared/infrastructure/runtime-process.ts`            | `runConfiguredRuntime`: configuration, listen, signals, ready line, exit code                       |
| `src/shared/infrastructure/private-configuration.ts`      | `readPrivateConfiguration`                                                                          |
| `src/shared/infrastructure/listener-connections.ts`       | `ListenerConnections`: closes an HTTPS server without waiting for connections that carry no request |
| `src/shared/infrastructure/private-metrics.ts`            | `PrivateMetricsServer`, `privateMetricsConfigSchema`                                                |
| `src/shared/infrastructure/component-metrics.ts`          | `processMetrics`, `poolMetrics` for the control and provider processes                              |
| `src/shared/infrastructure/postgres-durability.ts`        | Durability facts schema, SQL projection and the `synchronous_commit=on` connection option           |
| `src/shared/infrastructure/database-diagnostic.ts`        | `FirstDatabaseFailure`, `createDatabaseFailure`, `databaseDiagnosticNow`                            |
| `src/shared/infrastructure/database-query-observation.ts` | `DatabaseQueryObservation`: per-checkout backend correlation                                        |
| `src/shared/infrastructure/database-timing.ts`            | `BoundedDatabaseTimings`: slow-statement ring                                                       |
| `src/shared/infrastructure/startup-diagnostic.ts`         | `providerStartupDiagnostic`                                                                         |
| `src/execution/application/terminal-record.ts`            | `terminalRecordSchema` and its inferred `TerminalRecord` type                                       |
| `src/telemetry/bounded.ts`                                | `BoundedTelemetry`, `sourceTraceSchema` and terminal re-exports                                     |
| `src/telemetry/phase.ts`                                  | `phaseRecordSchema`, `timedPhases`                                                                  |
| `src/telemetry/resources.ts`                              | `ResourceMetrics`, `workerMetricsSchema`                                                            |
| `src/telemetry/metrics.ts`                                | `metricLine`, `Histogram`, `durationBucketsSeconds`, `increment`                                    |
| `src/telemetry/export.ts`                                 | `TelemetryMetricsExporter` and the exported metric names                                            |
| `src/telemetry/opentelemetry.ts`                          | `openTelemetryMetrics`, `openTelemetryInstruments`, the structural `OpenTelemetryMeter`             |
| `src/telemetry/opentelemetry-tracing.ts`                  | `openTelemetryTracing`, the structural adapter over the host's tracer and context                   |
| `src/telemetry/validation.ts`                             | `plainFields`, `plainTelemetryTree`: accessor-safe input guards                                     |
| `src/telemetry/pre-dispatch-debt.ts`                      | `preDispatchDebtSchema`                                                                             |
| `src/telemetry/preparation-diagnostic.ts`                 | `PreparationDiagnostics`: per-operation identity and authorization diagnostics                      |

## What `src/shared` exports, and to whom

The four kinds of abstraction a shared module usually offers, as they exist here:

| Kind        | What exists                                                                                                                                                                                                                 | Production users                                                                                                                                                                                                     |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clock       | None. The `Clock` port is in `src/execution/application/ports.ts` and `systemClock` in `src/execution/infrastructure/clock.ts`. `databaseDiagnosticNow` is only a validated `performance.now()` read for diagnostic records | `databaseDiagnosticNow`: the fenced pool, the coordination store and write coalescer, the provider store                                                                                                             |
| Identifiers | `uuidV7()` (wall-clock timestamp plus 16 random bytes); `encodeUuidV7` is exported for tests                                                                                                                                | `QueryServer` (request ids), `AuthorityClient` (command ids)                                                                                                                                                         |
| Errors      | No error classes. Functions throw `new Error("CODE")` with a fixed code. Sanitized diagnostic projections: `FirstDatabaseFailure`, `providerStartupDiagnostic`                                                              | Database failures: the fenced pool, the coordination store, the provider store. Startup diagnostic: `src/reference-provider/runtime.ts` only                                                                         |
| Limits      | No shared numeric constants. `JsonLimits` is an interface; each caller passes its own numbers to `parseBoundedJson`                                                                                                         | `parseBoundedJson`: Modules in `src/browser`, `src/protocol`, the execution adapters, servers and coordination files, the provider server, `src/reference`, `src/shared/infrastructure`, and the comparison fixtures |

Other exports and their users: `CursorCodec` (Catalog and Work Items application code); `signedCursor` (`src/reference/runtime.ts` only); `runConfiguredRuntime` (the three `main.ts` entries); `PrivateMetricsServer`, `processMetrics` and `poolMetrics` (the control and provider runtimes); `durablePostgresConnectionOption` and the durability facts (the coordination and provider stores); `BoundedDatabaseTimings` (the fenced pool); `DatabaseQueryObservation` (the coordination store). How the runtimes use the process shell and the private configuration is in [reference runtime](reference-runtime.md).

## Language

| Term                            | Meaning                                                                                                                     | Defined in                              |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| JSON limits                     | Depth, total object keys in the document, items per array and optional total nodes, checked on the raw text before parsing  | `bounded-json.ts`                       |
| Cursor binding                  | A server-computed string a cursor is sealed against; `open` succeeds only with the same binding                             | `cursor.ts`                             |
| Keyring, `kid`                  | One to four HMAC keys selected by key id; only the active key seals                                                         | `signed-cursor.ts`                      |
| Terminal record                 | One HTTP request's final observation: route, transport, logical status, cleanup, elapsed and root elapsed time, group count | `terminalRecordSchema`                  |
| Route                           | `stream`, `json` or `enrichment`: the transport variant C, B or D. Rendered as the label `operation`                        | `bounded.ts`                            |
| Source span                     | One source operation's `logical` (`success`, `failed`) or `physical` (`settled`, `debt`) outcome                            | `sourceTraceSchema`                     |
| Phase record                    | A generic lifecycle observation: phase, kind, outcome, reason, elapsed time and amount, with cross-field rules              | `phaseRecordSchema`                     |
| Timed phase                     | One of the 14 phases that feed the `pqe_phase_seconds` histogram                                                            | `timedPhases`                           |
| Rejected telemetry              | Count of observer inputs that failed validation; the payload is not kept                                                    | `BoundedTelemetry`                      |
| First group admission rejection | The first `group` record rejected as `overloaded` at `source_queue` or `source_intent_ack`, kept for the process lifetime   | `BoundedTelemetry.phase`                |
| First pre-dispatch debt         | The first record of a source operation whose durable begin or settlement was unconfirmed before dispatch                    | `preDispatchDebtSchema`                 |
| Worker metrics sample           | Host-supplied readiness, ownership, memory and per-source gauges for one scrape                                             | `workerMetricsSchema`                   |
| Capacity scope                  | `local_io` or `local_and_remote`: what a source's cancellation proves                                                       | `resources.ts`, [glossary](glossary.md) |

## Telemetry model

`BoundedTelemetry` implements `Telemetry` from `src/execution/application/generic-contracts.ts`. The constructor takes the registered query ids (1 to 64, distinct) and adds the synthetic label `unregistered`. It has five observer methods and two read methods.

| Method            | Accepts                                               | Effect                                                                                                                                        |
| ----------------- | ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `emit`            | `execution_terminal` with labels `query` and `status` | Counts `pqe_requests_total`; a query label that is neither a registered id nor `unregistered` is rejected                                     |
| `terminal`        | A terminal record                                     | Ring of 128 records, transport counter and duration histograms by route                                                                       |
| `span`            | A source span                                         | Ring of 32; source phase counter                                                                                                              |
| `phase`           | A phase record                                        | Ring of 32; phase counter; timed histogram; reason, cell, dispatch and byte counters; writer high-water mark; first group admission rejection |
| `preDispatchDebt` | A pre-dispatch debt record                            | Keeps the first valid record only                                                                                                             |
| `snapshot()`      | -                                                     | Frozen copies of counters, the three rings, the rejection count, both first records and the preparation diagnostics                           |
| `prometheus()`    | -                                                     | Prometheus text of the aggregates only; rings and correlation ids never appear                                                                |

`EngineOptions.tracing` accepts the independent `ExecutionTracing` port. `openTelemetryTracing({ tracer, context, trace })` uses the caller's active OpenTelemetry context as the parent of `pqe.execution`. Each budgeted source call has a `pqe.source.call` child linked by explicit context. A child ends on logical completion or when the task closes. The parent ends with both the logical outcome and the first cleanup disposition, which can record quarantine while capacity is still owned. Attributes contain only registered query and source names and closed vocabularies. The host SDK owns sampling, export, buffering and shutdown.

Families rendered by `BoundedTelemetry.prometheus()`, with the upper bound of their label sets:

| Family                                                                                                                                                                  | Label domains                                                                                     | Label sets                                               |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `pqe_requests_total{query,outcome}`                                                                                                                                     | registered ids plus `unregistered`; `full`, `partial`, `failed`, `cancelled`, `preinitial_failed` | 325, all rendered, zero-filled                           |
| `pqe_transport_terminals_total{operation,transport,cleanup}`                                                                                                            | route; `finished`, `interrupted`; `released`, `quarantined`                                       | 12, rendered once observed                               |
| `pqe_source_phase_outcomes_total{task,phase,outcome}`                                                                                                                   | seven source kinds; `logical` or `physical` with two outcomes each                                | 28                                                       |
| `pqe_http_terminal_seconds{operation}`, `pqe_execution_initial_seconds{operation}`                                                                                      | route                                                                                             | 3 each                                                   |
| `pqe_phase_observations_total{stage,outcome}`                                                                                                                           | 26 phases, 12 outcomes, restricted by the phase rules                                             | at most 312                                              |
| `pqe_phase_seconds{stage}`                                                                                                                                              | the 14 timed phases                                                                               | 14                                                       |
| `pqe_cell_results_total{outcome,reason}`                                                                                                                                | cell outcome and its allowed reasons                                                              | 22                                                       |
| `pqe_phase_reasons_total{reason}`                                                                                                                                       | the 23 reasons except `none`                                                                      | 22                                                       |
| `pqe_source_dispatch_attempts_total{task}`                                                                                                                              | seven source kinds                                                                                | 7                                                        |
| `pqe_telemetry_rejected_total`, `pqe_publication_bytes_total`, `pqe_output_bytes_total`, `pqe_writer_buffer_high_water_bytes`, `pqe_http_remote_outcomes_unknown_total` | none                                                                                              | 1 each; all but the first only after a first observation |

Histograms use the fixed buckets in `durationBucketsSeconds` (5 ms to 5 s, plus `+Inf`) and accept observations from 0 to 86,400 seconds.

`ResourceMetrics` is built with the host's source ids (1 to 16, distinct) and renders one `WorkerMetrics` sample per scrape: the gauges `pqe_ready`, `pqe_draining`, `pqe_ownership_units`, `pqe_preparations_active`, `pqe_executions_active`, `pqe_reserved_memory_bytes`, `pqe_quarantine_units`, `pqe_process_rss_bytes`, `pqe_process_heap_used_bytes`; per source `pqe_source_operations_active`, `pqe_source_operations_queued` and `pqe_source_cancellation_debt` labelled `{source,capacity_scope}`; optionally `pqe_process_event_loop_delay_seconds`; and, for sources that report them, the counters `pqe_source_business_calls_total`, `pqe_db_control_statements_total` and `pqe_source_remote_outcomes_unknown_total`. The worker serves `telemetry.prometheus()` followed by this text (`src/reference/runtime.ts`).

The control and provider processes do not use `BoundedTelemetry`. They render `pqe_component_cpu_seconds_total{component,mode}`, `pqe_component_rss_bytes{component}`, `pqe_component_heap_bytes{component}` and six `pqe_component_store_*{component}` pool gauges through `src/shared/infrastructure/component-metrics.ts`, served by `PrivateMetricsServer`.

<a id="bounded-cardinality"></a>

## Bounded-cardinality rules

Every rule below is enforced by the named code at run time; no static tool checks metric names or labels.

1. **Label values come from fixed enumerations or startup registries.** Routes, statuses, kinds, phases, outcomes and reasons are zod enums; query and source ids must be in the registry passed to the constructor. Enforced by `terminalRecordSchema`, `sourceTraceSchema`, `phaseRecordSchema`, the registry check in `BoundedTelemetry.emit` and the source check in `ResourceMetrics.render`.
2. **Correlation ids never become labels.** Request, operation and source ids of spans and records live only in the rings and the snapshot. Enforced by construction: `prometheus()` reads only the aggregate maps.
3. **A scrape fails rather than invents.** A resource sample with a missing, duplicate or foreign source, or an unknown field, throws `INVALID_RESOURCE_METRICS` instead of rendering zeros.
4. **The text is bounded.** `prometheus()` throws `BOUNDED_TELEMETRY_TEXT_LIMIT` above 196,608 bytes.
5. **Inputs are plain data.** `plainFields` and `plainTelemetryTree` reject accessors, symbols, exotic prototypes and oversized trees before any schema runs, so no caller getter executes.
6. **Label values are escaped.** `metricLine` escapes backslash, line feed and double quote; callers pass fixed metric names and label keys.

A new label needs a fixed domain or a registry fixed at startup. A label whose values come from requests, users, products, cursors, URLs, SQL or error text is forbidden (specification section 22; [security](../engineering/security.md)).

## Invariants

| #   | Statement                                                                                                                                                        | Enforced in                                                  | Covered by                                                                     |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------------------------------------------ |
| 1   | Duplicate object keys, including escaped duplicates, are rejected before `JSON.parse`; trailing data is rejected                                                 | `parseBoundedJson`                                           | `tests/core.test.ts`, `tests/pro-public-structure.test.ts`                     |
| 2   | A cursor opens only with a valid MAC from a known key, the same binding and an unexpired `expiresAt`; payloads are at most 768 bytes                             | `signedCursor`                                               | `tests/pro-identity-cursor.test.ts`                                            |
| 3   | A UUIDv7 has a timestamp in the 48-bit range, version 7 and variant 10; the caller's entropy is not mutated                                                      | `encodeUuidV7`                                               | `tests/uuid-v7.test.ts`                                                        |
| 4   | A private configuration file is a regular, non-symlink file without group or other permissions, at most 131,072 bytes, unchanged during the read, without BOM    | `readPrivateConfiguration`                                   | `tests/pro-private-configuration.test.ts`                                      |
| 5   | A failed startup or drain prints only a fixed marker and sets exit code 2                                                                                        | `runConfiguredRuntime`                                       | No unit test                                                                   |
| 6   | The private metrics listener compares the bearer as SHA-256 digests in constant time before any route or store work, and runs at most one store sample at a time | `PrivateMetricsServer`                                       | `tests/pro/metrics.test.ts`                                                    |
| 7   | Durability facts pass only when `fsync`, `full_page_writes` and `synchronous_commit` are all `on`                                                                | `postgresDurabilitySchema`                                   | `tests/pro-postgres-durability.test.ts`                                        |
| 8   | A database failure keeps fixed categories and SQLSTATE only, at most two causes and 1,536 bytes; the first failure is never replaced                             | `createDatabaseFailure`, `FirstDatabaseFailure`              | `tests/pro-database-diagnostic.test.ts`                                        |
| 9   | An observer method never throws into its caller; an invalid input only increments the rejection count                                                            | `try`/`catch` in every `BoundedTelemetry` observer           | `tests/pro-telemetry.test.ts`, `tests/pro-instrumentation.test.ts`             |
| 10  | A phase record satisfies the phase, kind, outcome, reason and amount matrix                                                                                      | `phaseRecordSchema`                                          | `tests/pro-telemetry.test.ts`, `tests/pro-instrumentation.test.ts`             |
| 11  | Rings keep 128 terminals, 32 spans and 32 phases, evicting the oldest; records are frozen copies                                                                 | `BoundedTelemetry`                                           | `tests/pro-telemetry.test.ts`                                                  |
| 12  | The first group admission rejection and the first pre-dispatch debt are retained once and never replaced                                                         | `BoundedTelemetry.phase`, `BoundedTelemetry.preDispatchDebt` | `tests/pro-telemetry.test.ts`, `tests/pro-pre-dispatch-debt-telemetry.test.ts` |
| 13  | Preparation diagnostics keep at most 128 pending and 6 retained operations, and a snapshot of at most 12,288 bytes                                               | `PreparationDiagnostics`                                     | `tests/pro-preparation-telemetry.test.ts`                                      |
| 14  | Counters and histogram counts saturate at `Number.MAX_SAFE_INTEGER`                                                                                              | `increment`, `Histogram.observe`                             | No dedicated test                                                              |

## Ports and adapters

| Port             | Defined in                                       | Implemented by                                                 |
| ---------------- | ------------------------------------------------ | -------------------------------------------------------------- |
| `CursorCodec<T>` | `src/shared/application/cursor.ts`               | `signedCursor` in `src/shared/infrastructure/signed-cursor.ts` |
| `Telemetry`      | `src/execution/application/generic-contracts.ts` | `BoundedTelemetry` in `src/telemetry/bounded.ts`               |

The engine calls the optional `phase` method through `emitTelemetryPhase`, which contains observer exceptions. The [Node query server](execution-adapters.md#presentation) calls the optional `terminal` method after the logical result and the first cleanup report are available. An explicit `onTerminal` callback replaces this default. Both paths run synchronously and observer errors stay local. The reference worker uses the default. The [package example](../../packages/README.md#http-terminal-observations) shows a custom observer.

External systems touched by `src/shared/infrastructure` include Node crypto, the file system, an HTTPS listener, process signals and PostgreSQL setting names. `src/telemetry` uses only `TextEncoder` from the platform.

## Dependencies

- `src/shared/application` imports nothing. Enforced by `scripts/check-architecture.mjs`, which applies the application-layer rule to any path containing `/application/`.
- `src/shared/infrastructure` imports Node built-ins, `zod`, `src/shared/application`, `snapshot` from `src/execution/domain/query-model.ts` (in `signed-cursor.ts`) and `metricLine` from `src/telemetry/metrics.ts` (in `component-metrics.ts`). No tool restricts this folder.
- `src/telemetry` imports `zod`, the vocabularies and the `Telemetry` type from `src/execution/application/generic-contracts.ts`, the terminal schema from `terminal-record.ts`, the authority error schemas from `authority-error.ts` and `assertPlain` from `src/execution/domain/query-model.ts`. The architecture check excludes Node, presentation and infrastructure dependencies.
- `src/telemetry` is imported by `src/exports/telemetry.ts`, `src/reference/runtime.ts`, `src/reference/metrics-summary.ts`, the control and provider runtimes (`metricLine`) and `component-metrics.ts`. `src/execution` does not import it.

## Bounds

| Bound                                | Value                                                                                                                                                          | Set by                                      |
| ------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------- |
| Cursor keys, key size, lifetime      | 1 to 4 keys of 32 to 64 bytes; 1 ms to 24 h (`ttlMs`)                                                                                                          | `signedCursor` options                      |
| Cursor token, payload, envelope JSON | 2,048 characters; 768 bytes; depth 6, 32 keys, 16 items                                                                                                        | `signedCursor`                              |
| Private configuration                | 131,072 bytes; JSON depth 16, 4,096 keys, 256 items                                                                                                            | `readPrivateConfiguration`                  |
| Private metrics listener             | 8 connections, 16 requests per socket, 16 handlers in flight, 1-second timeouts, 4,096-byte headers, 131,072-byte responses; a request with a body is rejected | `PrivateMetricsServer`                      |
| Database failure record              | 2 causes, 128-character strings, 1,536 bytes                                                                                                                   | `database-diagnostic.ts`                    |
| Slow statement ring                  | 8 statements of at least 50 ms, plus the maximum                                                                                                               | `BoundedDatabaseTimings`                    |
| Query registry, source registry      | 1 to 64 ids; 1 to 16 ids                                                                                                                                       | `BoundedTelemetry`, `ResourceMetrics`       |
| Terminal, span and phase rings       | 128, 32, 32                                                                                                                                                    | `BoundedTelemetry`                          |
| Elapsed time, phase amount           | 0 to 86,400,000 ms; 0 to 1,048,576                                                                                                                             | `terminalRecordSchema`, `phaseRecordSchema` |
| Plain input tree                     | 512 nodes, depth 4, 64 array items, 32 keys per object                                                                                                         | `plainTelemetryTree`                        |
| Prometheus text                      | 196,608 bytes                                                                                                                                                  | `BoundedTelemetry.prometheus`               |

Neither module starts a timer that owns business work. The private metrics listener's per-response timer is cleared on every path. The general ownership rules are in [resource ownership](../engineering/resource-ownership.md).

## How to change it

| Change                                   | Read first                                                                                                         | Tests that cover it                                                                        |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| JSON parsing bounds                      | `bounded-json.ts` and every caller listed above                                                                    | `tests/core.test.ts`, `tests/pro-public-structure.test.ts`                                 |
| Cursor format, rotation or lifetime      | `signed-cursor.ts`, `cursor.ts`, the keyring in `src/reference/runtime.ts`, the bindings in Catalog and Work Items | `tests/pro-identity-cursor.test.ts`                                                        |
| A phase, outcome or reason               | the vocabularies in `generic-contracts.ts`, the matrix in `phase.ts`, `timedPhases`                                | `tests/pro-telemetry.test.ts`, `tests/pro-instrumentation.test.ts`                         |
| A metric family or label                 | the rules above, `bounded.ts` or `resources.ts`, the [runbook](../operations/telemetry.md), `ops/observability/`   | `tests/pro-telemetry.test.ts`, `tests/qualification/operations.test.mjs`                   |
| Ring sizes or first-record retention     | `bounded.ts`, `src/reference/metrics-summary.ts`, which mirrors the ring sizes                                     | `tests/pro-telemetry.test.ts`, `tests/reference-metrics-summary.test.ts`                   |
| Pre-dispatch debt or preparation records | `pre-dispatch-debt.ts`, `preparation-diagnostic.ts`, `authority-error.ts`                                          | `tests/pro-pre-dispatch-debt-telemetry.test.ts`, `tests/pro-preparation-telemetry.test.ts` |
| Database diagnostics or timings          | `database-diagnostic.ts`, `database-timing.ts` (statement allowlist)                                               | `tests/pro-database-diagnostic.test.ts`, `tests/database-timing.test.ts`                   |

Every file on this page is frozen source in the PRO qualification ([AGENTS.md](../../AGENTS.md), "PRO qualification"). A new metric that dashboards or alert rules read also changes files under `ops/`.

## Specification sections

In [the design specification](../Progressive-Query-Engine-Production-Design.md): 9.1 (monotonic and wall clocks), 18.1 (keyset cursor), 20 (security), 22 (observability and the metric table), 28 (repository layout and durability settings), Appendix B (bounded parser limits).

## Known divergences

1. **Cursor lifetime.** Section 18.1 names a 15-minute reference lifetime with current and previous keys. The reference worker enforces it (`referenceRuntimeConfigSchema`: at most 2 keys and 900,000 ms); `signedCursor` itself, as a package API, accepts up to 24 hours and four keys so that a host can choose its own policy.
2. **"Shared" holds single-user code.** `database-timing.ts` and `database-query-observation.ts` name control statements of the coordination adapter, and `signed-cursor.ts` has one caller.
3. **Layer checks.** `scripts/check-architecture.mjs` has rules for `src/telemetry` and `src/shared/application` but none for `src/shared/infrastructure`, and `src/shared` is not a leaf module (see the known tensions in [the domain map](README.md)).
