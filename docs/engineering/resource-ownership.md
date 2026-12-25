# Resource ownership and bounds

The rules a change must respect when it touches timers, promises, leases, pools, buffers, queues, deadlines or cancellation. Read this page before editing `src/execution`, a source adapter, a response writer or any code that waits for something. Each rule gives its reason and, where one exists, the file that implements it; the mechanisms are described in [query execution](../domains/query-execution.md) and [execution adapters](../domains/execution-adapters.md).

The short form of these rules is the "Settlement needs proof" and "Everything is owned and bounded" invariants in [AGENTS.md](../../AGENTS.md).

## Terms

| Term              | Meaning                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Logical outcome   | What the caller is told: a value, a timeout, a cancellation. It can be decided while the work is still running.                                                          |
| Physical work     | What actually occupies a resource: a PostgreSQL backend running a statement, an open HTTPS exchange, a pending reader.                                                   |
| Settlement        | Positive proof that the physical work has ended: the original promise settled, the transaction ended, or an independent probe saw the backend gone.                      |
| Lease             | A granted unit of bounded capacity with a `release()` method (`Lease` in `src/execution/application/ports.ts`).                                                          |
| Admission         | The bounded gate that grants leases: a capacity, a bounded queue and a deadline (`FairAdmission` in `src/execution/application/admission.ts`).                           |
| Debt              | Capacity that stays charged because settlement was not proven. Debt makes the owner not ready and is never cleared by time.                                              |
| Quarantine        | An execution whose cleanup did not finish inside its grace period. It keeps its leases and counts against a bounded quarantine limit.                                    |
| Business call     | One call from a query task to a registered source: one SQL statement or one HTTPS request.                                                                               |
| Source capability | What an adapter declares when it is registered: capacity, queue, batch size, maximum duration and capacity scope (`SourceAdapter` in `generic-contracts.ts`, see below). |

The [glossary](../domains/glossary.md) has the full vocabulary.

## Every resource has an owner and an idempotent release

Each promise, timer, abort listener, source lease, stream reader, buffer and request belongs to exactly one owner, and that owner releases it on every path: success, failure, timeout and cancellation. Calling the release twice must be harmless, because cancellation and normal completion often race.

Reason: an unowned promise or listener outlives its request, and a release that is not idempotent either leaks capacity or returns it twice.

| What is owned                     | Owner and release path                                                                                                                                                                                                                                                                                                                           |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Timers                            | `Clock.schedule` returns a cancel function that is idempotent (`src/execution/application/ports.ts`).                                                                                                                                                                                                                                            |
| Deadline timer, abort listener    | `boundary()` in `src/execution/application/task-boundary.ts`; `dispose()` cancels the timer and removes the listener once.                                                                                                                                                                                                                       |
| Loader and reader promises        | `ExecutionOwner.#track` in `src/execution/application/execution-owner.ts` records every promise; cleanup awaits all of them.                                                                                                                                                                                                                     |
| Admission leases                  | `FairAdmission.acquire` in `admission.ts`; every lease release is guarded by a `released` flag.                                                                                                                                                                                                                                                  |
| Memory reservation                | `MemoryBudget.reserve` in `admission.ts`; `release()` is idempotent.                                                                                                                                                                                                                                                                             |
| Event buffer reservation          | `BoundedEventChannel.reserve` in `bounded-event-channel.ts`; the reservation is a lease.                                                                                                                                                                                                                                                         |
| Source call                       | `SourceFacades` in `source-facade.ts` registers a settlement observation before dispatch and releases the source lease only after settlement.                                                                                                                                                                                                    |
| PostgreSQL session slot           | `PostgresSessionInventory` in `src/execution/infrastructure/postgres/session-inventory.ts`; a borrowed slot returns only after settlement.                                                                                                                                                                                                       |
| Response writer listeners         | `writeBounded` and `finish` in `src/execution/presentation/node/node-exchange.ts` remove their `drain`, `close` and `error` listeners and their timer on every outcome.                                                                                                                                                                          |
| Requests in progress              | `RequestDrain` in `src/execution/presentation/node/request-drain.ts` holds every handler promise until it settles. Its `close` cancels, cuts and awaits them, and clears its two timers.                                                                                                                                                         |
| Connections of a listener         | `ListenerConnections` in `src/shared/infrastructure/listener-connections.ts` holds both sides of each connection until it closes. Its `close` ends unused connections at once and the others after their running answer.                                                                                                                         |
| Web response and request body     | `WebExchange` in `web-exchange.ts` holds at most one chunk that the host has not asked for, one timer per write and the listener on `request.signal`; the end of the response, a cancelled reader, the write limit or `destroy()` releases them, and `releaseRequest` cancels the reader of the body.                                            |
| Sources of `createPqe`            | `createPqe` in `src/execution/presentation/node/create-pqe.ts` closes each source once: after a failed start, or at the end when the engine owns nothing. Unproven work leaves them open.                                                                                                                                                        |
| Instance of a Next.js application | `sharedPqe` in `src/next/shared.ts` keeps one per name and process and drops a failed start. In development it closes the instance that an edit replaced; the host closes the last one.                                                                                                                                                          |
| Browser run                       | `QueryStore.run` in `src/browser/store.ts` owns one `AbortController` and one client-deadline timer per run and closes the response in `finally`. A run that waits for its `delayMs` or for one of the two transports also owns that timer and no request; starting, cancelling, replacing or disposing it clears the timer. See [ui.md](ui.md). |

A promise that nobody awaits is rejected by lint. Enforced by `@typescript-eslint/no-floating-promises`, part of the `strictTypeChecked` preset in `eslint.config.mjs`. Everything else in this table is a convention kept by review and by the tests named on the domain pages.

Local deadlines use the injected monotonic `Clock`, never wall time. Application and domain code cannot import Node built-ins, so they cannot reach `node:timers` directly. Enforced by `scripts/check-architecture.mjs` (run with `npm run check:architecture`); using the global `setTimeout` there is prevented only by review. Infrastructure and presentation timers (`QueryServer` write, terminal and drain timers, `sendTlsCancel`, `ControlWriteCoalescer`) also go through the injected `Clock`. `HttpSource` sends the provider an absolute expiry computed from `Date.now()`: a deadline handed to another process, which a monotonic clock cannot express, so the configured `guardMs` covers clock skew (§15.1).

## Admission comes before expensive work

1. **Acquire preparation admission before reading the request.** `ExecutionOwner.#run` takes a lease from the bounded preparation gate and reserves envelope memory before it reads the body, resolves identity or runs authorization. Reason: parsing and authorization I/O are the cheapest way to exhaust a server, so they must be refused before they start, not after.
2. **Grow the reservation before authorization I/O.** After the envelope is validated, the memory reservation grows to the authorization allowance (`preparationMemoryAllowance` in `memory-plan.ts`); if it does not fit, the request is refused as overloaded.
3. **Authorization uses registered sources and its own call budget.** Identity and authorization run in their own task contexts, limited to the sources and the number of calls that the identity port and the query declared (`IdentityPort.sources` and `maxBusinessCalls` in `generic-engine.ts`; `authorizationSources` and `authorizationMaxBusinessCalls` on the registered query). Reason: preparation work is physical work too and must be counted, not hidden inside the request.
4. **Transfer ownership atomically to execution admission.** The execution lease is acquired and the memory reservation is resized by `MemoryReservation.transfer` (all or nothing) before the preparation lease is released. Reason: there must be no interval in which accepted work is charged to nobody.

The preparation deadline, the admission wait and the execution deadline are separate budgets. Their defaults are in `referenceEngineLimits` (`generic-engine.ts`) and `referencePolicy` (`src/execution/domain/query-model.ts`).

<a id="timeout-is-not-settlement"></a>

## A logical timeout never proves physical cancellation

A deadline, an `AbortSignal`, a `Promise.race`, a closed socket or a rejected driver call ends the logical wait. None of them shows that the database statement or the remote request has stopped. Capacity that was charged for the physical work stays charged until settlement is proven.

What a change must keep true:

- **Keep observing the original promise.** `untilAborted` in `task-boundary.ts` bounds only the logical wait; the original promise remains owned and is awaited in cleanup.
- **Return a value only after settlement.** `SourceFacades` waits for both the adapter's result and its settlement report, then for the durable settle acknowledgement. A call whose settlement is not `settled` fails with `SOURCE_DEBT` even if it produced a value.
- **Hold the lease or move it to debt.** A source lease is released only for a settled report. Anything else increments the source's debt, which makes the engine not ready (`SourceFacades.healthy`), or closes only the source when it is registered with `failureScope: "source"` and the debt is attributed to it. Nothing in `src/execution/application` decrements debt, and `PostgresSource` has no reconcile path, so its debt lasts for the life of the process. Only the local PostgreSQL test reader has an explicit `reconcile()` that releases a lease after a positive absence check (`tests/postgres/reader.ts`).
- **Cleanup has a grace period, then quarantine.** `ExecutionOwner.#clean` waits for all tracked work, every physical settlement and the transport-closed acknowledgement for `cleanupGraceMs`. If any of them is missing, the execution is quarantined and keeps its leases. A quarantined execution is released later only if every settlement turns out to be `settled`.
- **Quarantine is bounded.** When the number of quarantined executions reaches `quarantine` in the engine limits, the engine reports not ready and refuses new work.
- **Cancelling is itself physical work.** Startup, cancel and probe operations are owned by `PhysicalOperations` in `physical-operations.ts`, with their own concurrency limit and their own debt.

For PostgreSQL, settlement after a cancelled or failed operation is a positive absence check of the exact backend by a separate probe connection (`PostgresSource` in `src/execution/infrastructure/postgres/source.ts`). A cancel transport that closed, or a driver read timeout, is not that proof. [security.md](security.md#cancellation-adapters) describes the two cancellation adapters.

Never release debt by elapsed time, heartbeat, process death, a fresh owner token, or by editing a journal. Recovering debt is an explicit operation by the infrastructure owner: concurrent reconciliations are coalesced, the database, role and server version are verified first, and it is never a public action or a hidden background retry loop. The documented recovery paths are in [the coordination page](../domains/coordination.md) and [stands.md](../qualification/stands.md).

## Sources declare their capacity scope

Every source adapter declares `capacityScope`, and the declaration decides what a released lease is allowed to mean.

| Scope              | Meaning                                                                                                    | Who may declare it                                                         |
| ------------------ | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| `local_io`         | The lease covers only local sockets and buffers. The remote side may still be working after a local abort. | HTTP and gRPC sources.                                                     |
| `local_and_remote` | The lease is released only when the remote work is proven finished.                                        | PostgreSQL sources (required) and HTTP sources with a settlement contract. |

Rules:

- **Aborting a request does not prove that the remote service stopped.** A `local_io` HTTP call that fails after dispatch is settled locally and reported with one unknown remote outcome (`HttpSource` in `src/execution/infrastructure/http/source.ts`). Counters and dashboards must name the scope they measured.
- **A strict remote claim needs a tested settlement bound on the service side.** A `local_and_remote` HTTP configuration must name the provider, its conformance digest, `remoteDurationMs` and `guardMs` (`httpSourceConfigSchema` in `src/execution/infrastructure/http/source.ts`), and `SourceFacades` rejects an HTTP adapter that claims the scope without a positive `remoteSettlement` bound (`INVALID_SOURCE_REGISTRATION`). At startup the adapter verifies the provider's capabilities, including durable tombstones and a maximum duration no longer than `remoteDurationMs`. After a failure it asks the provider to cancel and polls for a matching settled receipt until the call's deadline plus `remoteDurationMs` plus `guardMs`; without that receipt the call stays as debt.
- **A strict remote claim needs an allocation in the fleet budget.** The reference composition refuses to start unless the control-plane grant holds the expected allocation for the PostgreSQL server and, for a strict HTTP source, for the provider (`src/reference/runtime.ts`).
- **PostgreSQL is always `local_and_remote`.** `SourceFacades` rejects a PostgreSQL adapter that declares anything else.

## Bounds that must exist

Every input, queue, pool and response has an explicit limit that is checked before the expensive step. A new feature that adds a buffer, a list or a wait adds its bound in the same change. The table lists where each kind of bound lives; default values are in the named constants and on the domain pages, and the specification's section 12 gives the reasoning.

| What is bounded                          | Where                                                                                                                                                           |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Request body bytes                       | `readJsonBody` in `request-body.ts` stops reading at the limit, for Node and Web requests; `ExecutionOwner` rechecks the parsed value.                          |
| JSON depth, keys, array items            | `parseBoundedJson` in `src/shared/application/bounded-json.ts`, which scans before `JSON.parse` so duplicate keys cannot vanish.                                |
| Structure of values                      | `preparationStructure`, `publicValueStructure` and `internalDtoStructure` in `src/execution/domain/json-structure.ts`, applied by `snapshot` and `plainBytes`.  |
| Identity evidence and result             | Byte checks in `ExecutionOwner` before and after `IdentityPort.resolve`.                                                                                        |
| Page size and group count                | `limitsSchema` in `query-model.ts` (`maxPageSize`, `maxGroups`).                                                                                                |
| Batch size                               | `SourceAdapter.maxBatchSize`; `SourceFacades.validate` rejects a query plan that exceeds the adapter's capability.                                              |
| Source result bytes                      | `SourceFacades.context` (separate budgets for preparation and execution results).                                                                               |
| HTTP source body                         | `boundedHttps` in `src/execution/infrastructure/http/bounded-https.ts` counts decoded bytes, so compression cannot hide size.                                   |
| PostgreSQL frames and rows               | `PostgresFrameGuard` in `bounded-client.ts` rejects an oversized frame before the driver allocates it; `SqlVariant.maxRows` and `maxBytes` bound the result.    |
| Event and response bytes                 | `maxEventBytes`, `maxResponseBytes` and `terminalReserveBytes` in `limitsSchema`; `validatePublicationBudget` proves at registration that a full response fits. |
| Buffered (queued) event bytes            | `BoundedEventChannel`: a reservation is granted before the optional work starts, and the terminal event always keeps its reserve.                               |
| Active preparations and executions       | `engineLimitsSchema` in `generic-engine.ts`, including both queues and the total engine memory.                                                                 |
| Active requests per tenant and principal | `tenantRequests` and `principalRequests` in `engineLimitsSchema`, counted by `RequestScopes` until the execution is released. No default.                       |
| Source concurrency and queue             | `capacity`, `rootReserve`, `tenantCapacity` and `maxQueuedTasks` in `postgresSourceConfigSchema` and `httpSourceConfigSchema`.                                  |
| Physical operations                      | `PhysicalOperations` (`maxActive`); the connection budget arithmetic is in `src/execution/domain/physical-budget.ts`.                                           |
| Concurrent groups                        | `maxConcurrentGroups` and `extraGroups` in `policySchema`, together at most four.                                                                               |
| Writer buffers                           | See the next section.                                                                                                                                           |
| Telemetry records                        | Strict schemas with bounded identifiers and enumerated labels in `src/telemetry/bounded.ts`.                                                                    |
| Browser runs and subscribers             | `QueryStore` in `src/browser/store.ts`; the NDJSON parser limits are passed to `parseNdjson` in `src/protocol/byte-parser.ts`.                                  |

**Count writer buffers as well as application buffers.** Bytes handed to `response.write()` are still in memory until the socket takes them. `executionMemoryAllowance` in `memory-plan.ts` therefore reserves the channel buffer and two further event-sized copies in addition to the materialized result (and, on the JSON and enrichment routes, copies of the whole response), and `writeBounded` reports the writer's buffered length to telemetry. Node's high-water mark is a threshold for backpressure, not a hard memory cap.

## Backpressure

- **A Web stream has no buffer of ours.** Its high-water mark is 0, so the chunk of a write is the only one in memory until the host asks for the next. What the host itself buffers is outside of PQE.
- **After `write()` returns `false`, stop writing.** Wait for `drain`, for `close` or `error`, or for the write-idle timeout, whichever comes first, and write nothing else in the meantime. Implemented by `writeBounded` in `src/execution/presentation/node/node-exchange.ts`, with `writeIdleTimeoutMs` and `terminalWriteGraceMs` from the query policy. Reason: a slow or stalled client must cost a bounded amount of memory and time.
- **One writer owns the response.** Events reach the writer through the single-consumer `BoundedEventChannel`; a second consumer is refused.
- **Never hold a database transaction while waiting for the browser.** A source call returns its value only after the adapter has ended the transaction and reported settlement, so publication and socket writes happen with no transaction open. `PostgresSource` runs each operation as `BEGIN READ ONLY`, transaction-local settings, one statement and `ROLLBACK` on one client; the connection's start-up options and the transaction-local settings add transaction and idle-in-transaction timeouts as a backstop. Reason: a stalled reader must not pin a backend, a snapshot or locks.

## One call per task; no retries or replay

- **One business call per root and per group.** `defineQuery` in `src/execution/application/query-definition.ts` accepts only `maxBusinessCalls: 1` for the root and for each group, and the task context refuses a second call or a call to a source the task did not declare (`BUSINESS_CALL_BUDGET` in `source-facade.ts`). After its loader returns, the context is closed.
- **Preparation calls and transaction control statements are counted separately.** Identity and authorization have their own budget of zero or one call. Transaction control statements (`BEGIN`, settings, `ROLLBACK`) are not business calls; adapters count them on their own counter and the reference metrics report both.
- **No retries, hedging, hidden fan-out, arbitrary task graphs, shared caches, replay or resume.** A retry doubles physical work exactly when the system is slowest, and a replayed stream breaks the "one initial, at most one patch per group, one complete" protocol. A failed optional group ends as a failed group; a manual retry by the user is a new request.

The one approved exception is [metadata redispatch](../domains/coordination.md#metadata-redispatch): after a definite "not started" rejection of a control-plane metadata command, the coordination client may send it once more, serially. It is off by default (`MetadataRedispatch` in `src/execution/infrastructure/coordination/metadata-redispatch.ts`) and only the reference composition turns it on. It never applies to business calls or to an uncertain outcome.

## Known divergences

- **The old rule named only HTTP sources.** The capacity-scope declaration applies to every source adapter, and PostgreSQL adapters are required to declare `local_and_remote`.
