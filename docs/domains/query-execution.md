# Query Execution: domain and application

This page describes the core of the Query Execution bounded context: the code in `src/execution/domain` and `src/execution/application` that runs one registered query from admission to proven cleanup. Read it before you change lifecycle, admission, deadline, publication, cancellation or source-ownership behaviour. The adapters that plug into this core are on [execution adapters](execution-adapters.md), the control plane is on [coordination](coordination.md), and the [context map](README.md) shows how the contexts fit together.

## Purpose and scope

The core is query-agnostic. A consumer context such as [Catalog](catalog.md) or [Work Items](work-items.md) registers a query; the core decides everything about how it runs:

- whether a request is admitted, in two steps (preparation, then execution), and how much memory it may hold;
- every deadline, measured on one injected monotonic clock;
- the order and validity of published events: one `initial`, at most one `patch` per optional group, one `complete`;
- who owns each source call, and when its capacity may be released;
- what happens to work that cannot be proven stopped (debt and quarantine).

It does not own business meaning (prices, visibility, authorization rules), HTTP status codes, NDJSON framing, sockets, SQL, HTTP clients or token verification. Those belong to the consumer contexts and to the adapters. It does not clear debt: recovery belongs to [coordination](coordination.md).

## Where the code is

| Files                                                                                                                                                                                                                                                 | Role                                                                                          | Described on                          |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- | ------------------------------------- |
| `domain/query-model.ts`, `domain/json-structure.ts`                                                                                                                                                                                                   | Policy and limit schemas, plain-value checks, cell outcomes, the `QueryPublication` aggregate | this page                             |
| `domain/query-modes.ts`, `application/query-explanation.ts`                                                                                                                                                                                           | The modes, the limits calculated from them, and the effective settings of every query         | this page                             |
| `application/generic-engine.ts`, `application/execution-owner.ts`                                                                                                                                                                                     | `GenericQueryEngine` (entry point, readiness) and `ExecutionOwner` (one request's lifecycle)  | this page                             |
| `application/admission.ts`, `application/request-scopes.ts`, `application/memory-plan.ts`                                                                                                                                                             | `FairAdmission`, `RequestScopes`, `MemoryBudget` and the memory allowance formulas            | this page                             |
| `application/source-facade.ts`, `application/source-failure.ts`, `application/source-operation-settlement.ts`                                                                                                                                         | `SourceFacades`: the engine-side owner of every source call                                   | this page                             |
| `application/bounded-event-channel.ts`, `application/task-boundary.ts`, `application/ssr.ts`                                                                                                                                                          | Bounded event queue, deadline boundaries, direct server-side execution                        | this page                             |
| `application/query-definition.ts`, `application/generic-contracts.ts`, `application/terminal-record.ts`, `application/query-rejection.ts`, `application/error-report.ts`                                                                              | `defineQuery`, `QueryRegistry`, the port and contract types, rejection codes                  | this page                             |
| `application/physical-operations.ts`, `domain/physical-failure.ts`                                                                                                                                                                                    | Ownership of adapter startup, cancel and probe work                                           | this page                             |
| `domain/control-contracts.ts`, `domain/physical-budget.ts`, `application/coordination-service.ts`, `application/authority-error.ts`, `application/control-admission.ts`, `application/control-dispatch-budget.ts`, `application/distributed-ports.ts` | Control commands, connection budgets, the coordination service                                | [coordination](coordination.md)       |
| `application/ports.ts`                                                                                                                                                                                                                                | Monotonic clock, lease and cancellable delay                                                  | Shared by the engine and its adapters |

The composition root is `createReferenceRuntime` in `src/reference/runtime.ts` (see [reference runtime](reference-runtime.md)). The public package surface is `src/exports/server.ts`.

## Language

The [glossary](glossary.md) is the full list. These are the terms this page depends on.

| Term                | Meaning                                                                                                                     | Defined in                                                     |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Registered query    | A validated, frozen `RuntimeQuery` produced by `defineQuery` and held in a `QueryRegistry`                                  | `application/query-definition.ts`                              |
| Required root       | The one page load every execution needs; without it there is no response body. A query that only enriches IDs may have none | `QueryDefinition.root` in `application/generic-contracts.ts`   |
| Optional group      | An enrichment batch for the page, requested by name in the envelope field `defer`; it may fail without failing the response | `GroupDefinition` in `application/generic-contracts.ts`        |
| Query mode          | The shape of a screen that a contract names: `page`, `card` or `enrich`. It sets the limits and the policy                  | `queryModes` in `domain/query-modes.ts`                        |
| Execution           | One request, owned by one `ExecutionOwner`                                                                                  | `application/execution-owner.ts`                               |
| Preparation         | Reading the envelope, resolving identity and authorizing, before any root work                                              | `ExecutionOwner` in `application/execution-owner.ts`           |
| Authorized context  | The validated, frozen output of the query's `authorize`, passed to its loaders                                              | `TaskContext.authorized` in `application/generic-contracts.ts` |
| t0                  | The monotonic instant at which preparation succeeded; execution deadlines count from it                                     | `ExecutionOwner` in `application/execution-owner.ts`           |
| Business call       | One call to a source through `TaskContext.call`, counted against the task's call budget                                     | `SourceFacades.context` in `application/source-facade.ts`      |
| Task boundary       | A child abort signal with its own deadline timer and timeout code                                                           | `boundary` in `application/task-boundary.ts`                   |
| Logical outcome     | What the client was told: `full`, `partial`, `failed`, `cancelled` or `preinitial_failed`                                   | `LogicalOutcome` in `application/generic-engine.ts`            |
| Physical lease      | A held unit of capacity: an admission slot, a memory reservation or a source slot                                           | `Lease` in `application/ports.ts`                              |
| Settlement          | An adapter's report that the physical work of one call has ended: `settled` or `debt`                                       | `SourceSettlement` in `application/generic-contracts.ts`       |
| Debt                | Physical work whose end is not proven; its capacity stays charged and readiness stays closed                                | `SourceFacades` in `application/source-facade.ts`              |
| Quarantine          | An execution whose cleanup was not confirmed in time; it keeps its leases                                                   | `ExecutionOwner` in `application/execution-owner.ts`           |
| Operation authority | The durable record of intent, acquisition and settlement for each source call                                               | `OperationAuthority` in `application/generic-contracts.ts`     |

## Model

### Execution lifecycle

The code has no state enumeration. The lifecycle is the control flow of the private methods `#run` and `#clean` of `ExecutionOwner`; the stage names below are descriptive, and the last column gives the state name used in section 8.1 of the specification.

| Stage                  | What the code does                                                                                                                                                                    | Who triggers it                                                                      | Specification state           |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------- |
| Creation               | `GenericQueryEngine.execute` or `enrich` checks readiness and the owner count, validates `requestId`, creates the owner and starts it. A refusal throws synchronously                 | The presentation adapter (`QueryServer`) or `executeSsr`                             | none                          |
| Preparation admission  | Takes a lease from `engine.preparations`, then reserves envelope memory                                                                                                               | The owner                                                                            | `PREPARATION_ADMISSION`       |
| Preparing              | Reads and validates the envelope, grows the memory reservation, resolves identity, takes a place under the request limits, runs the query's `authorize`                               | The owner; it calls the readers given by the caller, the identity port and the query | `PREPARING`                   |
| Execution admission    | Records t0, takes a lease from `engine.executions`, resizes the memory reservation, then releases the preparation lease                                                               | The owner                                                                            | `ADMISSION_QUEUED`            |
| Root                   | One root loader call under its own boundary                                                                                                                                           | The owner                                                                            | `ROOT_QUEUED`, `ROOT_RUNNING` |
| Streaming              | Publishes `initial`, then runs the requested groups in their [start order](#start-order-of-groups) on at most `maxConcurrentGroups` workers; each group publishes at most one `patch` | The owner                                                                            | `INITIAL_READY`, `STREAMING`  |
| Terminal event         | Publishes `complete`, or a failed `complete` after a defect, or nothing after a cancellation                                                                                          | The owner                                                                            | `TERMINALIZING`               |
| Logical finish         | Resolves `finished` with the logical outcome                                                                                                                                          | The owner, always                                                                    | `LOGICALLY_FINISHED`          |
| Cleanup                | Waits for every tracked promise, every source settlement and the transport acknowledgement, up to `cleanupGraceMs`                                                                    | The owner; the caller must call `transportClosed()`; adapters must settle            | `CLEANUP / QUARANTINE`        |
| Released or quarantine | Resolves `cleanupDone`. Released: leases returned, owner removed from the engine. Quarantined: leases kept (see below)                                                                | The owner                                                                            | `DISPOSED`                    |

An enrichment request (`enrich`) follows the same stages but replaces root and streaming with group calls for the supplied IDs and returns one `result` instead of events.

Only these events may stop work before it finishes. All except the boundary timers abort the owner's single `AbortController`, where the first reason wins.

| Trigger                                                  | Who                                                  | Internal code                                                                                                                                                                             |
| -------------------------------------------------------- | ---------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `handle.cancel(reason)`                                  | The presentation adapter                             | `DEADLINE_EXCEEDED` for `deadline`, `SERVER_SHUTDOWN` for `server_shutdown`, else `CANCELLED`                                                                                             |
| `return()` on the `handle.events` iterator               | The consumer of the events                           | `CANCELLED`; queued events are discarded                                                                                                                                                  |
| Abort of `ExecutionInput.signal`                         | The caller                                           | `CANCELLED`                                                                                                                                                                               |
| `transportClosed()` before cleanup has started           | The presentation adapter                             | `CANCELLED`; queued events are discarded                                                                                                                                                  |
| `GenericQueryEngine.drain()`                             | `QueryServer` and the reference runtime, at shutdown | `SERVER_SHUTDOWN` on every owner, and every admission queue is rejected with `DRAINING`. `drain(false)` only closes the two engine gates; accepted executions keep their remaining budget |
| A boundary timer (preparation, total, root, group, call) | The clock                                            | The boundary's timeout code; it aborts only that boundary and its children                                                                                                                |
| An error that escapes `#run`                             | The owner                                            | The error itself                                                                                                                                                                          |

Cancellations for `write_failed` and `internal_error` keep the `CANCELLED` code but reach telemetry with their own reasons.

The logical outcome follows from where the run ended:

| Status              | When                                                                                                                                                            |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `full`, `partial`   | `complete` was published. `partial` means at least one cell is `error` or `skipped`. A total deadline or a shutdown after `initial` still ends this way         |
| `failed`            | A defect after `initial`. The owner tries to publish `complete` with status `failed`, reason `internal_error` and every pending group resolved `INTERNAL_ERROR` |
| `cancelled`         | The owner's signal was aborted when the run ended with an error, before or after `initial`. No `complete` is published                                          |
| `preinitial_failed` | Any other failure before `initial` was accepted                                                                                                                 |

### Modes and defaults

A contract may name a mode. `limitsForMode` takes its rows and value sizes and calculates the byte budgets that hold the largest answer; the `limits` of the contract replace single values before and after that calculation. `policyForMode` does the same for the policy. The result passes `limitsSchema` and `policySchema` like raw values. The mode travels in the public contract, because the browser checks answers against the same limits.

`defineQuery` fills in what follows from the contract and the policy:

| Field left out                                          | Value                                        |
| ------------------------------------------------------- | -------------------------------------------- |
| `policy`                                                | The policy of the mode, or `referencePolicy` |
| `root.timeoutMs`                                        | `requiredDeadlineMs`                         |
| `groups.*.timeoutMs`                                    | `maxDurationMs − requiredDeadlineMs`         |
| `maxBatchSize`, `pageSize`                              | `maxPageSize`                                |
| `maxBusinessCalls`                                      | 1                                            |
| `authorizationSources`, `authorizationMaxBusinessCalls` | None; 0 without sources, 1 with them         |

`streamedTogether` in `domain/query-model.ts` says how many groups of the largest page the event channel can hold at once. With a mode, `defineQuery` refuses a query that reaches fewer than its policy allows (`GROUPS_CANNOT_RUN_TOGETHER`). Without one it accepts the combination as before, and only `explainQueries` shows it.

A query with `enrichment: true` may leave out `root`. A stream or JSON request for it is rejected with `QUERY_NOT_FOUND` before the identity is resolved, exactly like an unknown query. The reasons are in [ADR 009](../adr/009-create-pqe-and-modes.md).

### Start order of groups

`RuntimeQuery.startOrder` sorts the requested groups. Names in the optional `groupOrder` of the query come first, in that order. The others follow by `timeoutMs`, the shortest first, and with equal timeouts in the order of the request. Streams and enrichment use it alike. `pendingGroups`, the groups given to `authorize` and the enrichment answer keep the order of the request.

All group deadlines run from the acceptance of `initial`. With `w` groups running at once, the group at position `n` therefore starts at the latest when the timeout at position `n − w` ends, unless it waits behind a listed one. `w` can be smaller than `maxConcurrentGroups`: each group first reserves its largest possible patch in the event channel, and with the reference sizes at 50 rows only one fits. [ADR 007](../adr/007-server-chosen-group-order.md) has the measurements.

### Two admissions and the transfer between them

Both gates are instances of `FairAdmission`. It grants at once when nobody is queued and capacity is free. Otherwise it queues up to its bound and refuses with `OVERLOADED`, subject to the source reserve rule below. Before every grant it removes expired waiters, then picks tenants round robin and, within a tenant, the earliest deadline. `drain()` rejects every waiter with `DRAINING`.

**Preparation admission** happens before the request body is read and before any identity or authorization I/O. The tenant is not known yet, so all requests share one tenant label. With the lease held, the owner reserves a small envelope allowance from the engine's `MemoryBudget`; after the envelope validates it grows that reservation to the authorization allowance, and only then calls the identity port and the authorizer. A failed reservation or growth is `OVERLOADED` and starts no I/O.

**Request limits** apply between identity and authorization. `RequestScopes` (`engine.scopes`) counts the active requests of each verified tenant and of each principal inside it. With `tenantRequests` or `principalRequests` set, a request above the limit fails at once with `RATE_LIMITED` and causes no further call. The owner returns the place in the same step as its leases and memory, so requests in cleanup or quarantine still count. `engine.scopes.snapshot()` returns counts and never a name. [ADR 006](../adr/006-active-request-limit-per-tenant.md) records the reasons and how to choose the number.

**Execution admission** waits for both preparation scopes to close and all outstanding identity and authorization calls to settle. A winning host decision may leave a source call in flight. The preparation lease remains held while the engine awaits proof. Debt prevents admission. The queue uses the verified tenant and the earlier of the preparation and admission deadlines. After a grant the owner checks preparation expiry and cancellation again before transferring memory.

**The transfer** is ordered so that the request is never unaccounted for:

1. The execution lease is taken while the preparation lease and the preparation memory are still held.
2. `MemoryReservation.transfer` resizes the same reservation to the execution plan in one synchronous step. It either succeeds completely or changes nothing.
3. Only then is the preparation lease released, with no `await` between steps 2 and 3.

If step 1 or 2 fails, the owner keeps what it holds and goes to cleanup, which releases it only after the proof described below. A preparation that timed out therefore keeps its slot until its readers and source calls have settled and the transport is acknowledged.

Each source also has its own `FairAdmission`, built from the adapter's `capacity`, `rootReserve` and `maxQueuedTasks`. Under root priority a queueing root can take a free slot when a full queue contains only ineligible waiters. This leaves the queue bound intact. Immediate requests still cannot bypass a waiter. Group calls are the optional class and cannot use the root reserve; identity, authorization and root calls are the required class. An adapter registered with `optionalAdmission: "reject_if_busy"` refuses a group call at once instead of queueing it. `tenantCapacity` limits what one tenant holds: its lease, optional, preparation and queue bounds are those of the source scaled down, and a call waiting only for its own tenant's share does not hold up the others. Identity calls all carry the placeholder tenant `preparation`, so `SourceFacades` marks them with `tenantShare: false` and they stay outside every share. Registration in the `SourceFacades` constructor rejects a PostgreSQL adapter whose capacity scope is not `local_and_remote`, and an HTTP adapter that claims `local_and_remote` without a positive `remoteSettlement` bound (`INVALID_SOURCE_REGISTRATION`).

The event channel encodes each initial event and patch before accepting it. The owner rechecks the task and total deadlines at that point, including patches containing only unavailable cells. A late initial result fails before publication. A late business patch becomes a timeout for the whole group. The total deadline takes precedence when both deadlines have passed.

### Logical outcome and physical lease

`finished` and `cleanupDone` are separate promises on purpose. `finished` says what the client was told. It says nothing about whether a SQL statement or an HTTP request is still running. Only `cleanupDone` speaks about physical work, and an execution's leases are released only through it.

The execution tracks each accepted `context.call` from entry, including the admission wait. A loader can exit early when a separate promise fails or wins a race. Closing the loader scope cancels outstanding calls, removes their waiters and prevents dispatch after a late admission or intent grant. If the authority already committed the intent, cleanup still waits for the settlement acknowledgement or records debt.

Inside one source call (`SourceFacades`, private method `#dispatch`) the same split exists. The logical wait ends when the result arrives, the boundary times out or the task is cancelled. The physical observation continues regardless: it waits for both the adapter's result and its settlement. The source lease is released only when all three hold: the adapter's settlement parses and says `settled`; the operation authority acknowledged `settle`; and releasing a local reservation did not throw. A successful call returns its value only after that settlement, otherwise it fails with `SOURCE_DEBT`.

Registration snapshots the adapter's declared properties, including class getters, and binds methods to the original instance. A claim of settlement must match the registered or acquired binding. A conflict retains debt against the original identity. An explicit debt report still carries its own evidence to the authority for conflict validation. If timer setup fails after intent acknowledgement, the owner settles the unstarted operation before returning capacity.

The order of a source call is fixed: source admission, an optional local reservation (`SourceAdapter.reserve`), a durable intent (`OperationAuthority.begin` or `beginRegistered`), a fresh deadline check, one `start`, `acquired` when the adapter reports the resource identity, then settlement and `settle`. The intent is recorded before the adapter starts any I/O, so the authority knows of every piece of work that may exist.

### Debt, quarantine and why a timeout proves nothing

A timeout is a timer firing in this process. It shows that the engine stopped waiting. It does not show that the database backend stopped executing or that the remote service dropped the request, and neither does an abort signal, a `Promise.race`, a closed socket or a rejected promise. `untilAborted` in `application/task-boundary.ts` therefore bounds only the wait: the original promise stays tracked by its owner.

**Source debt** is a counter per source in `SourceFacades`. It is incremented when the end of the work is not proven: the settlement is missing, invalid or says `debt`; the `settle` acknowledgement failed; a local reservation could not be released; or `begin` failed with anything other than a definite `not_started` answer. Nothing in this layer decrements it. While any source has debt, `SourceFacades.healthy` is false, every new source call on every source fails with `SOURCE_DEBT`, the engine is not ready and new requests are refused. The lease of the indebted call stays held. The same closure applies while the operation authority or an adapter reports itself unhealthy.

**Contained debt** is the exception for an adapter registered with `failureScope: "source"`. Its debt closes only that source, provided that ownership is certain:

| Cause                                                                                      | Closes                                  |
| ------------------------------------------------------------------------------------------ | --------------------------------------- |
| A valid, acknowledged report says `debt`, or strict HTTP reports an unknown remote outcome | The source, for the life of the process |
| The adapter reports itself unhealthy                                                       | The source, until it is healthy again   |
| The report is missing, invalid or names another resource                                   | The engine                              |
| `begin` or `settle` is not acknowledged, or the authority is unhealthy                     | The engine                              |
| A local reservation could not be released                                                  | The engine                              |

A closed source keeps its leases and debt, drains its queue and starts no intent or I/O. Its group cells, including those of calls that were queued, are `skipped / circuit_open`; the call in which the debt arose keeps its own outcome. `SourceFacades.snapshot()` shows `closed: true`. `GenericQueryEngine` refuses such a source for root, identity and authorization calls (`REQUIRED_SOURCE_CANNOT_CONTAIN_FAILURE`), so an optional group needs its own registered source to be protected. Two PostgreSQL sources that share one `PhysicalOperations` also share its health. [ADR 004](../adr/004-optional-source-containment.md) records the reasons.

**Quarantine** applies to a whole execution. Cleanup releases it only if, within `cleanupGraceMs`, every tracked promise has settled, every source call reported `settled`, and the caller acknowledged the transport with `transportClosed()`. Otherwise the execution is quarantined: it keeps its admission leases and its memory, it stays in the engine's owner set, and it counts against `limits.quarantine`; at that count the engine stops being ready. If the missing proofs arrive later and every settlement is `settled`, the execution is released late. If any settlement is an uncontained `debt`, it stays quarantined for the life of the process. A contained debt belongs to its closed source, so it does not hold the execution: the report then says `released` with a non-zero `cancellationDebt`.

`CleanupReport.cancellationDebt` counts the debt reports plus the source calls that had not reported at all when the report was written. `unknownRemoteOutcomes` counts source calls whose remote completion is unknown. A source with capacity scope `local_io` may report one together with a `settled` state: that is recorded and creates no debt, because such a source never claimed to prove remote shutdown. For `local_and_remote`, the facade converts that combination to `debt` before the authority sees the report. It preserves the identity and unknown count, withholds the value and retains the lease.

`PhysicalOperations` applies the same rule to adapter work outside business calls (startup, cancel, probe): each has its own intent and settlement, and unproven work becomes debt that makes `PhysicalOperations.healthy` false. The first failure is kept as a `PhysicalFailure` diagnostic.

### No retries, hedging or hidden fan-out

The core never repeats, duplicates or splits business work. The code enforces part of this:

- A root and each group have a call budget of exactly one (`defineQuery` rejects any other value); identity and authorization have zero or one. A further call fails with `BUSINESS_CALL_BUDGET`.
- A task may call only the sources declared for it, and its context is closed when its loader returns (`TASK_CLOSED`).
- `SourceFacades` calls `start` once per call. A failed call is reported; it is not re-run. A half-open circuit breaker probe is the next real call, not a replay. The breaker counts a call as failed for `transport` and `server`, for `UPSTREAM_TIMEOUT` and when the time of its group or root ran out before an answer arrived. A call that the client cancelled counts as nothing, and a rejected request as a working service.
- At engine construction every planned call must fit the adapter's `maxBatchSize` and `maxDurationMs` (`SOURCE_PLAN_EXCEEDS_CAPABILITY`), so a page is never split into several calls.

By convention, loaders reach sources only through `TaskContext.call`; nothing stops trusted loader code from importing a client directly, so review must. The single approved exception to "no repeat" is [metadata redispatch](coordination.md#metadata-redispatch), which lives in the coordination adapter and repeats a bookkeeping command, never business work.

### Rejections and error codes

The core raises typed errors and never chooses an HTTP status. The presentation adapter maps them (`publicProblem`, see [execution adapters](execution-adapters.md)).

| Error class      | File                                       | Codes                                                                                             | Meaning                                                                                                                                                         |
| ---------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `QueryRejection` | `application/query-rejection.ts`           | Nine codes, closed union                                                                          | A trusted refusal before `initial`. The core raises the request, registry and result-validation codes; queries and identity adapters raise the rest             |
| `AdmissionError` | `application/admission.ts`                 | `OVERLOADED`, `DEADLINE_EXCEEDED`, `CANCELLED`, `DRAINING`                                        | A gate or the memory budget refused                                                                                                                             |
| `TaskFailure`    | `application/task-boundary.ts`             | Open string                                                                                       | Internal failure: a deadline, a cancellation, a request bound, a source-ownership refusal such as `SOURCE_DEBT` or `CIRCUIT_OPEN`, or a channel limit           |
| `SourceFailure`  | `application/source-failure.ts`            | Category `transport`, `server`, `invalid_response` or `rejected`, plus one of four upstream codes | Raised by source adapters. In the circuit breaker only `transport`, `server` and timeouts count as failures                                                     |
| `AuthorityError` | `application/authority-error.ts`           | Disposition `not_started` or `uncertain`, plus a code                                             | Raised by the operation authority. Only `not_started` proves that nothing began; see [coordination](coordination.md)                                            |
| Cell `Failure`   | `failureSchema` in `domain/query-model.ts` | `error` with one of eight codes, or `skipped` with one of three reasons                           | What a client sees for a failed group cell. `failureFor` in `application/execution-owner.ts` maps internal errors to it; unknown errors become `INVALID_RESULT` |

**Reports to the host.** `ExecutionOwner` keeps the current stage and hands each failure to `GenericQueryEngine.report`. `expectedFailure` in `application/error-report.ts` is a closed list of the codes that a correct application also produces; everything else goes to `EngineOptions.onError`, so a new code is reported until someone lists it. An `UPSTREAM_ERROR` counts as expected only without a `cause`. A late error, after a timeout or a cancellation, is not reported, because the outcome is already decided. Decision: [ADR 010](../adr/010-errors-of-host-code.md).

## Invariants

Each is enforced at run time in the named place. The tests are in the fast suite (`node --test tests/<name>.test.ts`).

| #   | Invariant                                                                                                                                                | Enforced in                                                                          | Test file                                                                                                             |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------- |
| 1   | One `initial` first, at most one `patch` per pending group, one `complete`, nothing after it, contiguous `seq`                                           | `QueryPublication` in `domain/query-model.ts`; the reducer check in `ExecutionOwner` | `tests/pro-engine.test.ts`                                                                                            |
| 2   | Page IDs are unique; a group batch has exactly the page's IDs; duplicates are rejected, never merged                                                     | `exactIds` in `domain/query-model.ts`; `defineQuery`                                 | `tests/pro-engine.test.ts`                                                                                            |
| 3   | Values crossing a boundary are plain JSON within byte and structure bounds, copied and frozen                                                            | `assertPlain`, `snapshot` in `domain/query-model.ts`                                 | `tests/pro-plain-dto.test.ts`, `tests/pro-public-structure.test.ts`                                                   |
| 4   | Preparation admission and envelope memory come before the request is read and before identity or authorization I/O                                       | `ExecutionOwner`                                                                     | `tests/pro-engine.test.ts`                                                                                            |
| 5   | The execution lease and the memory transfer precede release of the preparation lease; the transfer is all or nothing                                     | `ExecutionOwner`; `MemoryBudget` in `application/admission.ts`                       | `tests/pro-engine.test.ts`                                                                                            |
| 6   | A result that arrives after its deadline is rejected, even if its promise resolved in time                                                               | `throwIfExpired` calls in `ExecutionOwner` and `SourceFacades`                       | `tests/pro-engine.test.ts`, `tests/pro-preparation-deadline-code.test.ts`, `tests/pro-source-breaker.test.ts`         |
| 7   | A source call succeeds only after physical settlement and a durable `settle` acknowledgement                                                             | `SourceFacades`                                                                      | `tests/pro-engine.test.ts`, `tests/pro-source-settlement-telemetry.test.ts`                                           |
| 8   | A source lease is released only on proven settlement; otherwise it becomes debt and closes the engine, or only its source under `failureScope: "source"` | `SourceFacades`; `GenericQueryEngine.ready`                                          | `tests/pro-engine.test.ts`, `tests/pro-registered-source-reservation.test.ts`, `tests/pro-source-containment.test.ts` |
| 9   | An execution is released only with settled work and a transport acknowledgement; otherwise it is quarantined and never released by elapsed time          | `ExecutionOwner`                                                                     | `tests/pro-engine.test.ts`, `tests/pro-instrumentation.test.ts`                                                       |
| 10  | One business call per root and per group, only to declared sources, never after the loader returned                                                      | `SourceFacades.context`; `defineQuery`                                               | `tests/pro-source-breaker.test.ts`, `tests/pro-registration.test.ts`                                                  |
| 11  | A group's deadline is fixed when `initial` is accepted, so waiting for a worker or a source slot uses the group's own budget                             | `ExecutionOwner`                                                                     | `tests/pro-engine.test.ts`                                                                                            |
| 12  | A failing telemetry observer never changes a grant, a deadline or a settlement                                                                           | `emitTelemetryPhase` in `application/generic-contracts.ts`                           | `tests/pro-instrumentation.test.ts`                                                                                   |
| 13  | Every lease release is idempotent                                                                                                                        | `FairAdmission`, `MemoryBudget`, `RequestScopes`, `BoundedEventChannel`              | `tests/pro-engine.test.ts` (memory reservation)                                                                       |
| 14  | Startup, cancel and probe work that is not proven settled becomes debt                                                                                   | `PhysicalOperations`                                                                 | `tests/pro-physical-settlement-identity.test.ts`                                                                      |
| 15  | A request holds one place per verified tenant and principal until its execution is released; names never leave the engine                                | `RequestScopes`; `ExecutionOwner`                                                    | `tests/pro-tenant-limit.test.ts`                                                                                      |
| 16  | The client's order of groups decides only between groups that the server ranks equal                                                                     | `defineQuery`; `ExecutionOwner`                                                      | `tests/pro-group-order.test.ts`                                                                                       |
| 17  | A query without a root answers only enrichment; its other routes look like an unknown query                                                              | `ExecutionOwner`; `defineQuery`                                                      | `tests/pro-create-pqe.test.ts`, `tests/pro-query-modes.test.ts`                                                       |
| 18  | The largest answer of a mode fits its calculated byte budgets, whatever single values are replaced                                                       | `limitsForMode`; `validatePublicationBudget`                                         | `tests/pro-query-modes.test.ts`                                                                                       |

## Ports and adapters

| Port                                                                               | Defined in                                                                | Purpose                                                                                                                                  | Implemented by                                                                                                                                                                     |
| ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Clock`                                                                            | `application/ports.ts`                                                    | Monotonic `now()` and a cancellable `schedule()`                                                                                         | `systemClock` in `src/execution/infrastructure/clock.ts` ([execution adapters](execution-adapters.md)); `ManualClock` in `tests/helpers.ts`                                        |
| `IdentityPort`                                                                     | `application/generic-engine.ts`                                           | Turns host authentication evidence into a `VerifiedIdentity`, with zero or one business call                                             | `OidcIdentityPort` in `src/execution/infrastructure/identity/oidc.ts` ([execution adapters](execution-adapters.md))                                                                |
| `SourceAdapter`, `SourceReservation`, `SourceOperation`                            | `application/generic-contracts.ts`                                        | One physical data source: its capacity, limits, capacity scope, and `start`, which returns a result and a settlement                     | `PostgresSource` in `src/execution/infrastructure/postgres/source.ts`, `HttpSource` in `src/execution/infrastructure/http/source.ts` ([execution adapters](execution-adapters.md)) |
| `OperationAuthority`                                                               | `application/generic-contracts.ts`                                        | Durable `begin`, `beginRegistered`, `acquired`, `settle`, and `healthy`                                                                  | `AuthorityClient` in `src/execution/infrastructure/coordination/client.ts` ([coordination](coordination.md))                                                                       |
| `Telemetry`                                                                        | `application/generic-contracts.ts`                                        | Bounded events, spans, phases and HTTP terminal observations. Observer failures stay local                                               | `BoundedTelemetry` in `src/telemetry/bounded.ts` ([shared and telemetry](shared-and-telemetry.md))                                                                                 |
| `ErrorObserver`                                                                    | `application/error-report.ts`                                             | Optional: receives errors of host code and other defects. Observer failures stay local                                                   |
| `ExecutionTracing`                                                                 | `application/execution-tracing.ts`                                        | Optional execution and logical source span lifetimes with bounded attributes                                                             | `openTelemetryTracing` in `src/telemetry/opentelemetry-tracing.ts`                                                                                                                 |
| `EventEncoder`                                                                     | `application/bounded-event-channel.ts`                                    | Encodes one event to bytes; framing is the adapter's choice                                                                              | `ndjsonEncoder` in `src/execution/presentation/protocol/ndjson.ts` ([execution adapters](execution-adapters.md))                                                                   |
| `ExecutionInput`                                                                   | `application/generic-engine.ts`                                           | Driving port: `requestId`, an optional signal and delivery mode, and the readers `readRequest` and `readIdentity`                        | `QueryServer` in `src/execution/presentation/node/query-server.ts` ([execution adapters](execution-adapters.md)); callers of `executeSsr`                                          |
| `QueryDefinition`                                                                  | `application/generic-contracts.ts`                                        | Driving port for query authors: contract, authorization, root, groups, policy. `QueryOptions` is the same with the optional fields above | `defineCatalogQuery` ([Catalog](catalog.md)), `defineWorkItemsQuery` ([Work Items](work-items.md))                                                                                 |
| `SharedControlStore`, `ControlEndpoint` and the fencing and settlement-probe ports | `application/coordination-service.ts`, `application/distributed-ports.ts` | Control-plane ports                                                                                                                      | See [coordination](coordination.md)                                                                                                                                                |

## Dependencies

- `domain/` imports only `zod` and sibling domain files. `application/` imports `zod`, the domain and three protocol modules (`src/protocol/progressive.ts`, `enrichment.ts`, `contract.ts`). Neither imports a Node built-in.
- Enforced by `scripts/check-architecture.mjs` (run by `npm run check:architecture`): a file under `domain/` may not import Node built-ins, React, or anything under `application/`, `infrastructure/`, `presentation/`, `server/`, `web/` or `protocol/`; a file under `application/` may not import Node built-ins, React, or anything under `infrastructure/`, `presentation/`, `server/` or `web/`; nothing under `src/execution/` may import Catalog, Work Items or the reference directories. `eslint.config.mjs` repeats a narrower form of the first two rules.
- Convention only: no wall clock in these two directories (none is used today; no tool checks it), and no third-party package other than `zod`.
- The protocol modules import this core back (`domain/query-model.ts`, `domain/json-structure.ts`, types from `application/generic-contracts.ts`), so the two directories depend on each other. The tooling allows it; see [protocol and clients](protocol-and-clients.md).
- Importers: the execution adapters, `src/protocol`, `src/catalog`, `src/work-items`, the three reference directories, `src/telemetry`, `src/browser`, `src/react`, `src/shared` and `src/exports`.

## Bounds, deadlines and ownership

All time comes from the injected `Clock`. Deadlines are absolute monotonic instants, "expired" means `now >= deadline`, and a deadline is never restarted. Timers may fire late, so every acceptance point also compares the clock with the deadline itself.

| Deadline or bound                       | Value in code                                                                                                   | Default                      | Set by                                                                                                          |
| --------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Preparation deadline                    | creation time + `preparationTimeoutMs`; code `PREPARATION_TIMEOUT`                                              | 200 ms                       | `referenceEngineLimits` in `application/generic-engine.ts`; each query's policy value must be at least as large |
| Execution admission wait                | t0 + `admissionTimeoutMs`, and no later than the preparation deadline                                           | 25 ms                        | `referencePolicy` in `domain/query-model.ts`                                                                    |
| Total deadline                          | t0 + `maxDurationMs`; code `DEADLINE_EXCEEDED`                                                                  | 1500 ms                      | `referencePolicy`                                                                                               |
| Root deadline                           | the earlier of t0 + `requiredDeadlineMs` and now + `root.timeoutMs`                                             | 800 ms, and per query        | `referencePolicy`; the query definition                                                                         |
| Group deadline                          | the earlier of the total deadline and now + `group.timeoutMs`, taken once after `initial`; code `GROUP_TIMEOUT` | per query                    | the query definition                                                                                            |
| Source call deadline                    | the earlier of the task deadline and now + `maxDurationMs`; code `UPSTREAM_TIMEOUT`                             | per adapter                  | `SourceAdapter.maxDurationMs`                                                                                   |
| Cleanup grace                           | `cleanupGraceMs`; then quarantine                                                                               | 1000 ms                      | `referencePolicy`                                                                                               |
| Concurrent groups per execution         | `maxConcurrentGroups`                                                                                           | 2 (at most 4)                | `referencePolicy`                                                                                               |
| Preparation slots and queue             | `preparations`, `preparationQueue`                                                                              | 32 and 0                     | `referenceEngineLimits`                                                                                         |
| Execution slots and queue               | `executions`, `executionQueue`                                                                                  | 128 and 64                   | `referenceEngineLimits`                                                                                         |
| Engine memory budget                    | `memoryBytes`, with `materializationOverheadFactor` copies                                                      | 128 MiB, factor 4            | `referenceEngineLimits`                                                                                         |
| Quarantined executions before not ready | `quarantine`                                                                                                    | 4                            | `referenceEngineLimits`                                                                                         |
| Request envelope, identity evidence     | byte caps checked during preparation                                                                            | 16384 and 8192 bytes         | constants in `application/execution-owner.ts`                                                                   |
| Page, groups, event, response, buffer   | `maxPageSize`, `maxGroups`, `maxEventBytes`, `maxResponseBytes`, `maxBufferedBytes`                             | 50, 4, 65536, 524288, 131072 | `referenceLimits`, capped by `limitsSchema`, in `domain/query-model.ts`                                         |
| Registry size                           | registered queries                                                                                              | 1 to 64                      | `QueryRegistry`                                                                                                 |
| Physical operations in flight           | `maxActive`                                                                                                     | 13                           | `PhysicalOperations` constructor                                                                                |

### Response limits

The event queue (`BoundedEventChannel`) accepts exactly one consumer. Registration checks that a full response fits. Before starting a group, the owner requests `patchByteBudget(limits, itemCount)` bytes for its patch. Each nonterminal event leaves `terminalReserveBytes` free. Temporary buffer pressure can delay a reservation until space becomes available or the deadline expires.

- If `reserve` rejects with `RESPONSE_LIMIT`, the loader never runs. The owner resolves the group in `complete.pendingResolution`.
- If a source reports `RESPONSE_LIMIT` after the grant, the owner can publish an error patch within the deadlines. In both cases each affected cell carries `RESPONSE_LIMIT` and ordinary completion is `partial / finished`.
- If the encoder produces more bytes than the grant, the owner treats the overflow as a defect. The rejected patch consumes no sequence number. Earlier patches remain valid. The owner attempts `failed / internal_error` with `INTERNAL_ERROR` for every pending group.

The [v1 completion rules](protocol-and-clients.md#sequence-completion-and-interruption) also allow `resource_limit` for a partial response. The generic engine does not emit it. See [§12.2](../Progressive-Query-Engine-Production-Design.md#section-12) and the [boundary tests](../../tests/pro-engine.test.ts).

The writer timeouts `writeIdleTimeoutMs` and `terminalWriteGraceMs` are part of the policy schema but are applied only by the presentation adapter. The general ownership rules are on [resource ownership](../engineering/resource-ownership.md).

### Memory planning

Call [`engine.memoryPlan`](../../packages/README.md#planning-memory) with the registered query ID, the requested page size and the selected groups. Use `aggregate` for JSON, enrichment and direct SSR. The engine uses the same allowances for planning and admission. A short result does not retroactively lower the reservation.

The JSON charge in `application/memory-plan.ts` is `copies × (2 × bytes + 128 × nodes + 64 × keys)`. Execution adds `maxBufferedBytes + 2 × maxEventBytes + 32768` and, for aggregate delivery, `copies × maxResponseBytes`. `nodes` and `keys` are the snapshot allowance of the requested page and groups, reduced to what the declared `maxBaseItemBytes` and `maxGroupValueBytes` can hold: `valueStructureWithin` in `domain/json-structure.ts` allows a value of `b` bytes `min(256, ceil((b + 1) / 2))` nodes and `min(64, ceil(b / 5))` keys. Validation still applies the full value profile. The reasoning is in [ADR 005](../adr/005-memory-charge-by-declared-size.md).

Each request replaces its reservation atomically. The reference envelope and authorization phases cost 2.5 and 10 MiB respectively.

With the reference value sizes, 1,024 bytes per base item and 768 per group value:

| Requested rows | Groups | Stream bytes | Stream ceiling | Aggregate bytes | Aggregate ceiling |
| -------------: | -----: | -----------: | -------------: | --------------: | ----------------: |
|              1 |      0 |    4,969,472 |             25 |       7,066,624 |                18 |
|             18 |      4 |   18,548,736 |              7 |      20,645,888 |                 6 |
|             50 |      0 |   12,445,696 |             10 |      14,542,848 |                 9 |
|             50 |      2 |   27,703,296 |              4 |      29,800,448 |                 4 |
|             50 |      4 |   42,960,896 |              3 |      45,058,048 |                 2 |

Smaller declared values admit more. For four groups:

| Requested rows | Base / group bytes | Stream bytes | Stream ceiling | Aggregate bytes | Aggregate ceiling |
| -------------: | -----------------: | -----------: | -------------: | --------------: | ----------------: |
|             50 |          512 / 256 |   29,341,696 |              4 |      31,438,848 |                 4 |
|             50 |          256 / 128 |   18,052,096 |              7 |      20,149,248 |                 6 |
|             18 |          256 / 128 |    9,581,568 |             13 |      11,678,720 |                11 |

These ceilings assume an idle engine with the reference settings and identical requests admitted one by one while earlier executions remain held. The last entrant needs enough room for its largest phase. For a single row with no groups, dividing 128 MiB by the stream charge gives 27, but the 26th entrant cannot reserve 10 MiB for authorization alongside 25 held executions. Bursts and mixed workloads can reject earlier. The [memory profile](../engineering/testing.md#npm-run-profilememory) measures process usage separately.

## How to change it

| Change                                       | Read first                                                                                                | Fast tests that cover it                                                                                                                                                        |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A lifecycle step, a deadline or cancellation | `application/execution-owner.ts`, `application/task-boundary.ts`, `policySchema`                          | `tests/pro-engine.test.ts`, `tests/pro-preparation-deadline-code.test.ts`, `tests/pro-instrumentation.test.ts`, `tests/pro-system-clock.test.ts`                                |
| Admission or scheduling                      | `application/admission.ts`, the source gate in `application/source-facade.ts`                             | `tests/pro-engine.test.ts`, `tests/pro-optional-admission.test.ts`                                                                                                              |
| Source ownership, settlement or the breaker  | `application/source-facade.ts`, `SourceAdapter` and `OperationAuthority`                                  | `tests/pro-source-breaker.test.ts`, `tests/pro-registered-source-reservation.test.ts`, `tests/pro-settlement-identity.test.ts`, `tests/pro-source-settlement-telemetry.test.ts` |
| Limits or value validation                   | `domain/query-model.ts`, `domain/json-structure.ts`, `application/memory-plan.ts`                         | `tests/pro-plain-dto.test.ts`, `tests/pro-public-structure.test.ts`, `tests/pro-registration.test.ts`                                                                           |
| A mode, a default or the parallel groups     | `domain/query-modes.ts`, `streamedTogether` in `domain/query-model.ts`, `application/query-definition.ts` | `tests/pro-query-modes.test.ts`, `tests/pro-create-pqe.test.ts`                                                                                                                 |
| What the host learns about a failure         | `application/error-report.ts`, `#report` and `#stage` in `application/execution-owner.ts`                 | `tests/pro-error-report.test.ts`                                                                                                                                                |
| The registration API                         | `application/query-definition.ts`, then both consumers' `registered-query.ts`                             | `tests/pro-registration.test.ts`, `tests/pro-engine.test.ts`                                                                                                                    |
| Publication order or channel accounting      | `QueryPublication`, `application/bounded-event-channel.ts`, `src/protocol/progressive.ts`                 | `tests/pro-engine.test.ts`                                                                                                                                                      |
| Startup, cancel or probe ownership           | `application/physical-operations.ts`, `domain/physical-failure.ts`                                        | `tests/pro-physical-settlement-identity.test.ts`, `tests/pro-physical-startup-diagnostic.test.ts`                                                                               |

Tests exercise `ExecutionOwner` through `GenericQueryEngine`. The channel also has a direct byte-limit and cancellation check in `tests/core.test.ts`. Behaviour against a real database, proxy or provider is covered only by the long suites under `tests/pro/`; read [the suite reference](../engineering/testing.md) before running any of them. These files are part of the frozen source of a qualification candidate ([AGENTS.md](../../AGENTS.md)).

## Specification sections

In [the production design](../Progressive-Query-Engine-Production-Design.md): 4.2 (correctness invariants), 5.1 and 5.2 (contexts and ownership), 7.1 to 7.5 (definitions, validation, registration, packages), 8 (lifecycle and state machines), 9 (clock, deadlines, boundary races, physical capacity), 10 (limits, the two admission gates, scheduling, call budgets, breakers and retries, ownership), 11.4 to 11.6 (cell outcomes, complete, sequence), 12 (limits, accounting, backpressure), 13 (errors), 16 (cancellation, cleanup, shutdown) and Appendix A (reference contracts).
