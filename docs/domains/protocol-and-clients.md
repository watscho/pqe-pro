# Protocol and clients

This page describes wire protocol v1 as the code implements it, the runtime schemas that define every public DTO, the browser store with its React, Vue and Angular bindings, and the package entries. Read it before changing anything under `src/protocol`, `src/browser`, `src/react`, `src/vue`, `src/angular` or `src/exports`, and before writing a client of the engine. The fixed short form of the protocol rule is in [AGENTS.md](../../AGENTS.md) under "Invariants"; this page is the detail.

## Purpose and scope

- `src/protocol` is the published language between Query Execution and its clients. It decides whether a sequence of events is valid, complete or broken. It performs no I/O and decides no deadline, admission, HTTP status or rendering.
- `src/browser` is the client SDK. It owns one run of one registered query at a time: the run generation, the client time budget, cancellation, the local reader, and the mapping of failures to client error codes.
- `src/react`, `src/vue` and `src/angular` bind stores and scoped clients to each framework.
- `src/exports` is the package surface: one barrel file per package entry, with no logic.

See [query execution](query-execution.md) for publication and the event channel, [execution adapters](execution-adapters.md) for the HTTP boundary and [the delivery comparison](delivery-comparison.md) for the local use of the shared browser transports.

## Where the code is

None of these directories has layer subfolders, and none is a composition root.

| Path                                     | Contents                                                                                                                                     |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/protocol/contract.ts`               | `defineContract`: builds and freezes a public contract, with the limits of its [mode](query-execution.md#modes-and-defaults) if it names one |
| `src/protocol/progressive.ts`            | Event schemas and types, `summarize`, and the state machine `ProgressiveReducer`                                                             |
| `src/protocol/snapshot.ts`               | `validatePublicSnapshot`, `serializePublicSnapshot`                                                                                          |
| `src/protocol/enrichment.ts`             | `validateEnrichment` for the second response of the two-request control                                                                      |
| `src/protocol/byte-parser.ts`            | `parseNdjson` (bytes to unknown values) and `PqeFramingError`                                                                                |
| `src/browser/client.ts`                  | `createPqeClient` shares fetch configuration while creating independent query stores                                                         |
| `src/browser/store.ts`                   | `QueryStore`, `createQueryStore`, the `BrowserTransport` port, `ClientError`                                                                 |
| `src/browser/fetch-transport.ts`         | `fetchTransport`: one request, stream or aggregate JSON                                                                                      |
| `src/browser/comparison-transport.ts`    | `twoRequestTransport`: root JSON, then enrichment JSON, re-synthesized as events                                                             |
| `src/react/hooks.ts`                     | `useQueryStore`, `useOwnedQuery`                                                                                                             |
| `src/vue/`                               | Vue composables and the component-scoped client provider                                                                                     |
| `src/angular/`                           | Angular signals and injector-scoped client providers                                                                                         |
| `src/exports/*.ts`                       | The public entry points listed under [Package entries](#package-entries)                                                                     |
| `src/execution/domain/query-model.ts`    | Shared with the server: cell schema, limits, `exactIds`, `snapshot`, `plainBytes`                                                            |
| `src/execution/domain/json-structure.ts` | Shared with the server: `publicValueStructure`, `publicEnvelopeStructure`                                                                    |

The server uses the same validators on its own output: `ExecutionOwner` feeds every event it publishes through a `ProgressiveReducer`, `executeSsr` (`src/execution/application/ssr.ts`) returns only a reducer snapshot, and the aggregate route of `QueryServer` calls `validatePublicSnapshot` before writing.

## Language

| Term             | Meaning                                                                                                    | Defined in                                 |
| ---------------- | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| Public contract  | The client-safe half of a registered query: `id`, `input`, `base`, `groups`, `limits`                      | `PublicContract` in `generic-contracts.ts` |
| Group            | A named optional enrichment of the root page, with its own value schema                                    | `contract.groups`                          |
| Requested groups | The ordered, unique subset of contract groups one execution asked for (`defer` in the request)             | `ProgressiveReducer.requested`             |
| Cell             | The outcome of one group for one root item                                                                 | `LoaderResult` in `query-model.ts`         |
| Pending group    | A requested group that has neither a patch nor a resolution yet                                            | `ProgressiveReducer`                       |
| Public snapshot  | Immutable state with `initial`, `patches`, `completion`, `phase` and an optional `interruption`            | `PublicSnapshot` in `progressive.ts`       |
| Run              | One call of `QueryStore.run`: one request (two for control D) under one abort signal and one client budget | `ClientRun` in `store.ts`                  |
| Generation       | The run number of a store, starting at 0 and incremented by each `run`                                     | `StoreSnapshot.generation`                 |
| Owner            | A holder registered with `retainOwner`; the store disposes itself after the last one releases              | `QueryStore.retainOwner`                   |
| Controls B, C, D | B: one aggregate JSON response. C: progressive stream. D: root JSON, then a separately authorized request  | Specification section 24.3                 |

The [glossary](glossary.md) holds the project-wide vocabulary.

## Wire protocol v1

### Events

Every event is a strict object (unknown keys are rejected) that carries `protocolVersion` (literal `1`), `requestId` (1 to 64 characters) and `seq` (integer 0 to 5).

| Event      | Position       | Other fields                                                                                               |
| ---------- | -------------- | ---------------------------------------------------------------------------------------------------------- |
| `initial`  | First, `seq` 0 | `query` (the contract id), `page` (`items`, `pageInfo.endCursor`, `pageInfo.hasNextPage`), `pendingGroups` |
| `patch`    | Zero or more   | `group`, `items`: one `{id, result}` row for every item of the initial page                                |
| `complete` | Last           | `status`, `reason`, `pendingResolution`, `summary`, `elapsedMs`                                            |

A cell (`result`) is one of four outcomes.

| `status`      | Carries                                                                                                                                                     |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ready`       | `value`, validated by the group schema; optional `observedAt` (ISO date-time)                                                                               |
| `unavailable` | `reason`: `not_found` or `not_applicable`                                                                                                                   |
| `error`       | `code`: `GROUP_TIMEOUT`, `DEADLINE_EXCEEDED`, `UPSTREAM_TIMEOUT`, `UPSTREAM_ERROR`, `INVALID_RESULT`, `RESPONSE_LIMIT`, `SERVER_SHUTDOWN`, `INTERNAL_ERROR` |
| `skipped`     | `reason`: `overloaded`, `circuit_open` or `feature_disabled`                                                                                                |

`complete.status` is `full`, `partial` or `failed`; `complete.reason` is `finished`, `deadline`, `resource_limit`, `server_shutdown` or `internal_error`. `pendingResolution` closes every group that received no patch with one `error` or `skipped` cell that applies to all its items. `summary` counts `entities`, `requestedCells` (entities times the pending groups of the initial event), `ready`, `unavailable`, `error` and `skipped`.

### Sequence, completion and interruption

The v1 reducer accepts `resource_limit` only with a valid `partial` completion. The [generic engine](query-execution.md#response-limits) uses `finished` when a group hits `RESPONSE_LIMIT` and the execution otherwise finishes normally. Read the patch and `pendingResolution` entries for individual errors. An encoded patch that exceeds its reservation triggers the engine defect path. The [reducer tests](../../tests/pro-progressive-reducer.test.ts) cover both accepted and rejected completion reasons.

`ProgressiveReducer.accept` validates one event against the contract and everything accepted before it. The state is replaced only after the whole event passes, and every accepted event is deeply frozen, so a rejected event leaves the previous snapshot intact.

- The order is `initial`, then at most one `patch` per requested group in any order, then `complete`. `seq` starts at 0 and increases by exactly 1. A stream has at most requested groups plus 2 events, so at most 6.
- A stream is complete only when a valid `complete` event has been accepted (`phase: "complete"`). Nothing is accepted after it.
- `full` requires reason `finished`, no resolution and no `error` or `skipped` cell. `partial` requires at least one `error` or `skipped` cell and a reason other than `internal_error`. `failed` requires reason `internal_error`, and every resolution must be `error` with code `INTERNAL_ERROR`.
- If the stream ends between events before `complete`, the store calls `ProgressiveReducer.interrupt()`. It preserves accepted data and records the unresolved groups in `interruption.pendingGroups` with `CLIENT_INTERRUPTED`. The reducer rejects subsequent events. A partial final line fails framing with `TRUNCATED_EVENT`.
- There is no heartbeat, retry, replay or resume. A new run is a new request with a new request id.

### Framing

`parseNdjson` turns byte chunks into unknown values and knows nothing about events. One JSON value per line, each terminated by LF; CRLF is accepted; a line may be split across chunks at any byte. It rejects an empty line, a byte-order mark, invalid UTF-8, a line or a response over its limit, more values than `maxEvents`, trailing bytes without LF, and JSON that is malformed or has duplicate object keys (checked on the raw text by `parseBoundedJson` before `JSON.parse`). Failures are `PqeFramingError` with a `code` from `FramingErrorCode`.

### Four delivery forms, one reducer

| Form       | Server route (`QueryServer`)                                       | Body                                                                         | Client side                                                               |
| ---------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| C, stream  | `POST /v1/query/ndjson`                                            | `application/x-ndjson`, one event per line                                   | `fetchTransport` with `format: "ndjson"`                                  |
| B, JSON    | `POST /v1/query/json`                                              | One completed public snapshot                                                | `fetchTransport` with `format: "json"`: validates, then re-encodes events |
| D, control | `POST /v1/query/json` with `defer: []`, then `POST /v1/enrichment` | Snapshot, then an `EnrichmentResponse`                                       | `twoRequestTransport`: synthesizes `patch` and `complete` events          |
| SSR        | None: `executeSsr` runs in process                                 | `serializePublicSnapshot` output inside an `application/json` script element | `initialSnapshot` option of the store                                     |

Every form ends in the same `ProgressiveReducer`, so one set of rules judges all of them. In form B the snapshot's request id must also equal the `x-pqe-request-id` header (`RESPONSE_ID_MISMATCH`). `serializePublicSnapshot` validates first and escapes `<`, `>`, `&`, U+2028 and U+2029.

In control D the enrichment request body is the root request plus the root page's `ids`. The enrichment response's `requestId` must equal that response's own `x-pqe-request-id` header; the synthesized `patch` and `complete` events are then stamped with the root request id, so the reducer sees one stream. The synthesized `complete` carries `elapsedMs` as the sum of the two server answers' own `elapsedMs`, never client-measured time.

## Runtime schemas

The contract supplies the item and group value schemas (any object with a `parse` method; the reference contracts use zod). The protocol supplies the envelopes.

| DTO                          | Schema or validator                                                                                | File                            |
| ---------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------- |
| Public contract              | `defineContract` with `identifier`, `groupIdentifier`, `limitsSchema`, `validatePublicationBudget` | `contract.ts`, `query-model.ts` |
| `initial`, `patch` envelopes | `initialEnvelope`, `patchEnvelope` (module-private)                                                | `progressive.ts`                |
| `complete`                   | `completeSchema`, with `summarySchema`                                                             | `progressive.ts`                |
| Root page                    | `rawPageSchema`, `pageInfoSchema`, then `contract.base` through `snapshot`                         | `query-model.ts`                |
| Patch rows and cells         | `rawBatchSchema`, `exactIds`, then `parseCell` with the group schema                               | `query-model.ts`                |
| Completed public snapshot    | `validatePublicSnapshot`: envelope check, then replay through a new reducer                        | `snapshot.ts`                   |
| Enrichment response          | `validateEnrichment`                                                                               | `enrichment.ts`                 |
| Byte framing                 | `parseNdjson` with `FramingLimits`                                                                 | `byte-parser.ts`                |

`snapshot` checks the byte size before parsing, after parsing and after a JSON round trip, so a schema transformation cannot hide or create an oversized value.

**One check for each value.** `snapshot`, `parseCell` and `freezePlain` freeze what they accept and mark the object itself, in a private field, with its size and the schema that returned it unchanged. Meeting the same object again, they compare that size with the limits of the caller and leave out the walk and the schema. So the reducer in the server does not repeat the checks of the loaders, and `ProgressiveReducer.group` returns the same cells each time. Copies, parts of a value and everything read from JSON carry no mark: a client checks each event in full. A schema that changes its own result on the next reading gets no mark either. The condition for all this is that a schema gives the same answer for the same value.

## Invariants

| #   | Statement                                                                                                                                                                        | Enforced in (thrown code)                                                                                          | Covered by                                                                                                        |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| 1   | A contract has a valid id and group names, limits within the reference maxima, at most `maxGroups` groups and a publication budget that fits                                     | `defineContract` (`TOO_MANY_GROUPS`, `INSUFFICIENT_PUBLICATION_BUDGET`)                                            | `tests/pro-registration.test.ts`                                                                                  |
| 2   | An event has the request id of its transport and the next sequence number; nothing follows `complete`                                                                            | `ProgressiveReducer.accept` (`INVALID_SEQUENCE`)                                                                   | Accepted sequences only: `tests/pro-engine.test.ts`                                                               |
| 3   | There is one `initial`; its `query` is the contract id; every item passes the base schema within `maxBaseItemBytes`; ids are unique, 1 to 128 UTF-8 bytes, no control characters | `accept` (`INVALID_INITIAL`), `snapshot` (`DTO_BYTE_LIMIT`), `exactIds` (`INVALID_ENTITY_ID`, `INVALID_BATCH_IDS`) | `tests/pro-engine.test.ts`, `tests/pro-public-structure.test.ts`                                                  |
| 4   | `pendingGroups` equals the requested set when the page has items and is empty when it has none; an empty page cannot claim a next page                                           | `accept` (`INVALID_INITIAL_GROUPS`)                                                                                | Accepted sequences only: `tests/pro-engine.test.ts`                                                               |
| 5   | A patch follows `initial`, names a requested group that is still pending, and carries exactly the initial ids (any order); every cell passes the group schema                    | `accept` (`MISSING_INITIAL`, `DUPLICATE_OR_UNREQUESTED_PATCH`), `exactIds`, `parseCell`                            | `tests/pro-engine.test.ts` (accepted orders; an invalid cell value)                                               |
| 6   | `complete` resolves exactly the still-pending groups; its summary equals a recomputation; status and reason are consistent                                                       | `accept` (`INVALID_PENDING_RESOLUTION`, `INVALID_SUMMARY`, `INVALID_COMPLETION`)                                   | Accepted sequences only: `tests/pro-engine.test.ts`                                                               |
| 7   | A rejected event changes nothing; accepted state is deeply frozen                                                                                                                | `accept` assigns state last; `freezePlain`                                                                         | `tests/pro-engine.test.ts`                                                                                        |
| 8   | The event value, re-serialized as JSON, plus one byte for the line feed fits `maxEventBytes`, within the structure limits of an event                                            | `accept` (`EVENT_TOO_LARGE`), `plainBytes`                                                                         | Structure limits: `tests/pro-public-structure.test.ts`; the byte limit has no named test                          |
| 9   | An incomplete stream cannot produce a completed snapshot                                                                                                                         | `ProgressiveReducer.end` (`MISSING_COMPLETE`) and `interrupt` (`CLIENT_INTERRUPTED`)                               | `tests/pro-engine.test.ts`, `tests/pro-browser-store.test.ts`                                                     |
| 10  | Framing is bounded and rejects duplicate keys, a byte-order mark and truncation                                                                                                  | `parseNdjson`                                                                                                      | `tests/core.test.ts`, `tests/pro-public-structure.test.ts`                                                        |
| 11  | A public snapshot is accepted only when complete, within `maxResponseBytes`, and valid when replayed event by event                                                              | `validatePublicSnapshot` (`SNAPSHOT_BYTE_LIMIT`)                                                                   | Replay: `tests/pro-browser-store.test.ts`, `tests/pro-public-structure.test.ts`; the byte limit has no named test |
| 12  | An enrichment response names the contract and the request id, carries exactly the requested groups and ids, and its summary and status equal a recomputation                     | `validateEnrichment`                                                                                               | `tests/pro-public-structure.test.ts`                                                                              |
| 13  | Only the current generation of a store changes its state                                                                                                                         | `isCurrent` checks in `QueryStore.run`                                                                             | `tests/pro-browser-store.test.ts`                                                                                 |
| 14  | A run stays owned until the transport's `close` has settled                                                                                                                      | `finally` block of `QueryStore.run`                                                                                | `tests/pro-browser-store.test.ts`                                                                                 |
| 15  | At most two transports are open, one input waits, no input is sent twice and the last one is always sent unless it is cancelled                                                  | `#openWaiting` in `QueryStore`                                                                                     | `tests/pro-browser-store.test.ts`, `tests/browser/typing.test.ts`                                                 |

These are enforced at run time by the named functions; no static tool checks them. Where the last column says "accepted sequences only", the test proves that every legal combination is accepted and no test asserts the rejection.

## Browser store

`createQueryStore({contract, groups, transport, clientBudgetMs, initialSnapshot?, previousData?})` returns a `QueryStore`. Its snapshot is `{generation, status, execution, previousData?, error, rejection}`, where `execution` is the current generation's `PublicSnapshot` and `status` is one of the following.

| `status`      | Meaning                                                                                                  |
| ------------- | -------------------------------------------------------------------------------------------------------- |
| `idle`        | Created without an initial snapshot; nothing has run                                                     |
| `running`     | A run is open; `execution` advances with each accepted event                                             |
| `complete`    | The reducer accepted `complete` and the stream ended, or the store was created from a completed snapshot |
| `interrupted` | The stream ended before `complete`. Accepted data is preserved and `error` is `CLIENT_INTERRUPTED`       |
| `cancelled`   | The run was aborted; `error` is `CANCELLED` or `CLIENT_DEADLINE`                                         |
| `error`       | The run failed with `REJECTED`, `PROTOCOL_ERROR` or `TRANSPORT_ERROR`                                    |
| `disposed`    | Terminal; `run`, `subscribe` and `retainOwner` throw                                                     |

**Generations.** `run(input, options?)` checks disposal before and after validating input. It publishes a fresh `running` snapshot and registers the new generation before aborting previous runs or calling `open`. A synchronous callback can cancel the new run, dispose the store or wait for its cleanup via `settled()`. The store checks the generation, disposal and cancellation again after validating each response event. A stale run only closes its transport. `run` returns `{generation, settled, cancel}`.

**Latest input only.** At most two transports are open, and an aborted run counts until its `close` has settled. A run that finds both taken waits without a request; the next free place opens it. A newer run replaces the waiting one, so a burst sends its last input and skips those between. `run(input, { delayMs })` also waits until no newer run has started for that time; it must be an integer from 0 to below `clientBudgetMs`, otherwise `INVALID_RUN_OPTIONS`. The default is the rest of the contract's mode: 300 for `search`, otherwise 0. A store whose budget is not longer than that rest is refused with `INVALID_STORE_OPTIONS`. The replaced run is aborted at once in every case. While a run waits, the status is `running`, `previousData` stays visible and the client budget counts. Cancel, disposal, a newer run and the budget end it without a request. [ADR 008](../adr/008-latest-input-in-the-browser-store.md) and [ADR 013](../adr/013-search-and-patient-modes.md) record the decisions.

**Error classification.** An aborted run reports `CLIENT_DEADLINE` if the client budget expired and `CANCELLED` otherwise. A `TransportRejection` sets `REJECTED` and exposes the public HTTP status and code in `rejection`. Other failures before the store accepts the response and request ID are transport errors. During parsing, EOF or a `TransportInterruption` preserves a completed execution or interrupts an incomplete one. Invalid framing and reducer errors produce `PROTOCOL_ERROR`. A rejected `close` on a run that was not aborted produces `TRANSPORT_ERROR`, even after `complete`.

**Ownership.** The store implements `subscribe`, `getSnapshot` and `getServerSnapshot` for `useSyncExternalStore`. The server snapshot is fixed at construction. Each notification microtask visits only subscriptions present at its start and skips any removed before their turn. A throwing subscriber does not interrupt delivery. `retainOwner` returns a release function. The store disposes itself in the microtask after the last release unless another owner arrives in the same turn (React StrictMode). `dispose` marks the store as terminal and drops listeners before aborting runs.

**Hydration.** `initialSnapshot` must pass `validatePublicSnapshot`. The store then starts as `complete` at generation 0 and never fetches by itself; a refresh is an explicit `run`.

**Previous page.** The default refresh clears the view. With [`previousData: true`](../../packages/README.md#keeping-the-previous-page-visible), the store exposes one immutable `PublicSnapshot` by reference while the current generation connects. A `full` or `partial` result in a `complete` store qualifies, including a validated SSR seed. Replacing a connecting run carries the same reference forward. A streaming, failed or interrupted page never qualifies. The option introduces no extra requests, history or shared cache.

The first accepted `initial` clears `previousData` in the same update, even for zero rows. Rejection, error, interruption and disposal also clear it. Cancellation and deadline clear the page synchronously on abort while the run still owns its transport. Its abort listener checks the generation and is removed at settlement. The frozen server snapshot stays fixed. Render previous data with a refresh indicator and keep actions and cursors tied to `execution`. Dispose the store and mount a new one whenever the identity, tenant, access scope or endpoint changes.

**Transports.** `BrowserTransport.open(request, signal)` returns `{requestId, chunks, close}`. `fetchTransport` sends `POST` with `{protocolVersion: 1, query, input, defer}`, `credentials: "same-origin"`, `cache: "no-store"` and `redirect: "error"`; it writes `content-type` and `accept` after the caller-supplied headers, so a caller's lowercase keys of those names are replaced. It requires a 2xx status, the exact media type and `x-pqe-protocol-version: 1` (otherwise `UNSUPPORTED_PROTOCOL_VERSION` before the body is read), reads the request id from the `x-pqe-request-id` response header, and releases its reader exactly once. For a non-2xx response, the transport reads a bounded `application/problem+json` body and checks its status and request ID. It cancels any unread body on failure. `twoRequestTransport` requires the root response to complete as `full`, skips the second request when the page is empty or no group was requested, and uses the same signal and budget for both requests.

## React binding

- `useQueryStore(store)` only subscribes. The caller keeps `run`, `cancel` and `dispose`.
- `useOwnedQuery(create)` creates the store once per component instance, retains ownership in an effect and returns `{store, snapshot}`. Unmounting releases ownership, which disposes the store and aborts its run. It never calls `run`.

`react` is a peer dependency of `@pqe-pro/react` (`packages/react/package.json`). The hooks have no unit test: they are exercised through the packed packages under React 18 and 19 (`tests/consumers`) and by the reference workspace.

## Next.js App Router

[The Next.js example](../../packages/README.md#nextjs-app-router) uses separate server and client entries. In a Node Server Component, `executeNextQuery` waits for the host's `connection()`, creates a fresh execution input and delegates to `executeSsr`. Only selected group names and a completed validated public snapshot cross the boundary. The host owns authentication, the shared engine and its drain. Each request needs a distinct ID.

**Refresh route.** A route handler passes its request to `Pqe.fetch` ([adapter page](execution-adapters.md#the-facade)), so no second server is needed.

**One instance.** Next.js evaluates a module once per route, page and `instrumentation.ts`. `sharedPqe` keeps the instance under a global symbol. It creates it at the first use, repeats a failed start, and during `next build` calls `connection()`, which makes the page dynamic. In development the newest evaluation wins: an edited module and its copy for another route look the same, so both replace the instance, and the old one drains.

**Packages outside of the bundle.** Two copies of the core do not recognize each other's errors, and Turbopack cannot load the PostgreSQL driver. `serverPackages` names the packages for `serverExternalPackages`.

The client entry retains its `"use client"` directive. `NextQueryBoundary` scopes descendants to the server request ID, query, same-origin endpoint, client budget and `previousData` setting. `useNextQuery` validates the server state through the browser store. Each hook owns a store and releases it on unmount. A new server ID remounts that subtree with its own seed, even with `previousData` enabled. Hydration performs no fetch. Only an explicit call to `store.run` starts an NDJSON request.

## Vue binding

- `useQueryStore(store)` returns a read-only shallow ref. It reads the current snapshot in setup, subscribes on mount, and unsubscribes before unmount. It leaves store ownership with the caller.
- `useOwnedQuery(create)` creates one store in component setup and returns `{ store, snapshot }`. Mounting retains ownership. Unmounting releases it so the browser store can dispose and abort its runs after the last owner leaves.
- SSR and the first client render read the same seeded snapshot. Subscribing and retaining ownership happen only on the client. An explicit `run` is required to fetch again.

Vue is a peer dependency of `@pqe-pro/vue` (`>=3.5.47 <4`). The packed consumer test renders twice on the server and hydrates in both Chromium and WebKit.

## Angular binding

- `providePqeClient(client)` exposes the browser client in an Angular injector. `injectPqeClient()` reads the nearest provision.
- `injectQuerySignal(store)` gives a read-only snapshot signal and leaves store ownership with the caller. `injectOwnedQuery(create)` creates a store in the current injection context and releases its owner through `DestroyRef`.
- Both functions read the seed during SSR and the first browser render. They subscribe in `afterNextRender`. The owned helper also retains ownership at that point. Starting a query requires an explicit call to `run`.

`@pqe-pro/angular` declares Angular Core 22.3.2 or later within major 22 as a peer. Its CI job uses Node 24.16.0 and boots a real zoneless Angular app with SSR and hydration in Chromium and WebKit.

## Package entries

The library is split into public `@pqe-pro` packages on npm. They are ES modules; CommonJS applications load them with `require()`. Each package subpath is backed by one barrel file `src/exports/<entry>.ts` that only re-exports. The full list of packages, their dependencies and what each entry exposes is in [the public package surface](package-surface.md); this page owns the client entries and the entry mechanism.

| Entry                                                                                                                                                                                     | Contents described in                           |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `@pqe-pro/core/protocol`, `@pqe-pro/browser`, `@pqe-pro/react`, `@pqe-pro/next`, `@pqe-pro/next/client`, `@pqe-pro/vue`, `@pqe-pro/angular`                                               | This page                                       |
| `@pqe-pro/core`                                                                                                                                                                           | [Query execution](query-execution.md)           |
| `@pqe-pro/node`, `@pqe-pro/oidc`, `@pqe-pro/source-postgres`, `@pqe-pro/source-http`, `@pqe-pro/source-grpc`, `@pqe-pro/source-redis`, `@pqe-pro/source-mysql`, `@pqe-pro/source-mongodb` | [Execution adapters](execution-adapters.md)     |
| `@pqe-pro/coordination`                                                                                                                                                                   | [Coordination](coordination.md)                 |
| `@pqe-pro/core/telemetry`                                                                                                                                                                 | [Shared and telemetry](shared-and-telemetry.md) |

- `@pqe-pro/core/protocol` publishes `defineContract`, `ProgressiveReducer`, `summarize`, `validatePublicSnapshot`, `serializePublicSnapshot`, `validateEnrichment`, `parseNdjson`, `PqeFramingError`, `publicValueStructure`, `publicEnvelopeStructure`, `PublicProblemCode` and the event, snapshot, contract and model types.
- `@pqe-pro/browser` publishes `createPqeClient`, `createQueryStore`, `QueryStore`, `fetchTransport`, `defineContract` and the store and transport types.
- `@pqe-pro/react` and `@pqe-pro/vue` publish `useQueryStore`, `useOwnedQuery`, `PqeProvider` and `usePqeClient` for their respective frameworks.
- `@pqe-pro/angular` publishes `providePqeClient`, `injectPqeClient`, `injectQuerySignal` and `injectOwnedQuery`.
- `twoRequestTransport` is in no package. The reference workspace (`src/reference/presentation/query-panel.tsx`) and the performance harness import it from source.
- The package program (`tsconfig.package.json`) also compiles three process entries that are in no package: `src/reference/main.ts`, `src/reference-control/main.ts` and `src/reference-provider/main.ts`.

The build guards that keep test code out of the package and server code out of browser bundles are listed in [the domain map](layering.md). The packed consumer suite adds checks of its own:

| Guard                                                                                                                                                                       | Enforced by                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| Every explicit subpath of each installed `@pqe-pro` package imports in an isolated consumer and exports at least one name (`EMPTY_PACKAGE_FACET`)                           | `tests/consumers/imports.mjs`                   |
| The browser declarations type-check with DOM libraries only and pull in no `@types/node` and no `infrastructure` module                                                     | `scripts/test-consumers.mjs`                    |
| A consumer browser bundle contains no `node:` module, no `infrastructure` or `reference-provider` file, and none of `generic-engine`, `query-definition` or `source-facade` | `scripts/test-consumers.mjs`                    |
| The hooks work in packed consumers under React 18, React 19 and Vue 3.5                                                                                                     | `scripts/test-consumers.mjs`, `tests/consumers` |

## Dependencies

- `src/protocol` imports `zod`, `src/execution/domain` (values), `PublicContract` from `src/execution/application` (types only) and `parseBoundedJson` from `src/shared/application`.
- `src/browser` imports `src/protocol`, the same execution modules and `parseBoundedJson`, and uses the platform Fetch, stream, abort and timer APIs. `src/react` imports `react` and types. `src/vue` imports `vue` and types.
- Enforced by `scripts/check-architecture.mjs` and `eslint.config.mjs`: a `domain` file may not import `src/protocol`. Application code may, and `ExecutionOwner` does.
- Convention, not checked by a tool: protocol and browser code import no Node API, database driver or source adapter. The architecture script classifies files by a `domain` or `application` path segment, so it applies no rule to these four directories.
- `src/execution` and `src/protocol` import each other at directory level. The context map in [README.md](README.md) records this as a known tension.

## Bounds, deadlines and cancellation

| Bound                                              | Value                                                                                   | Set by                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Events per stream                                  | Requested groups plus 2, at most 6                                                      | `ProgressiveReducer.accept`, `parseNdjson`                     |
| Event bytes, response bytes                        | `maxEventBytes` 65,536; `maxResponseBytes` 524,288                                      | `referenceLimits`; hard caps in `parseNdjson`                  |
| Page size, groups                                  | `maxPageSize` 50; `maxGroups` 4                                                         | `referenceLimits`, `limitsSchema`                              |
| Base item bytes, group value bytes                 | 1,024; 768                                                                              | `referenceLimits`                                              |
| Public value structure                             | Depth 6, 64 keys, 200 array items, 256 nodes                                            | `publicValueStructure`                                         |
| Framing JSON structure                             | Depth 12, 4,096 keys, 200 array items                                                   | `parseNdjson`                                                  |
| Client budget                                      | Integer 1 to 30,000 ms, required; aborts with `CLIENT_DEADLINE`                         | `StoreOptions.clientBudgetMs`                                  |
| Open transports, waiting runs, subscribers, owners | 2; 1; 64; 64                                                                            | `QueryStore` (`STORE_SUBSCRIPTION_LIMIT`, `STORE_OWNER_LIMIT`) |
| Input rest before a request                        | `delayMs`, 0 to below the client budget; default 300 for the mode `search`, otherwise 0 | `ClientRunOptions` of `QueryStore.run`                         |
| Run input                                          | 16,384 bytes                                                                            | `QueryStore.run`                                               |
| Endpoint                                           | Same-origin path or `https://` URL, at most 2,048 characters                            | `fetchTransport`, `twoRequestTransport`                        |

The client budget uses the browser timer and is cleared when the run settles. Cancelling a run aborts the fetch and cancels the local reader; it proves nothing about the server. The general rules are in [resource ownership](../engineering/resource-ownership.md).

## How to change it

| Change                                                  | Read first                                                                                                            | Tests that cover it                                                                |
| ------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| An event field or a completion rule                     | `progressive.ts`, `QueryPublication` in `query-model.ts`, `execution-owner.ts`                                        | `tests/pro-engine.test.ts`, `tests/pro-public-structure.test.ts`                   |
| The cell vocabulary                                     | `failureSchema` and `parseCell` in `query-model.ts`; `src/telemetry/phase.ts`                                         | `tests/pro-engine.test.ts`, `tests/pro-telemetry.test.ts`                          |
| A size or structure limit                               | `limitsSchema`, `json-structure.ts`, the caps in `parseNdjson`                                                        | `tests/pro-public-structure.test.ts`, `tests/pro-registration.test.ts`             |
| Framing                                                 | `byte-parser.ts`, `src/shared/application/bounded-json.ts`                                                            | `tests/core.test.ts`, `tests/pro-public-structure.test.ts`                         |
| Store status, generations, error mapping, waiting input | `store.ts`                                                                                                            | `tests/pro-browser-store.test.ts`, `tests/browser/typing.test.ts`                  |
| A transport                                             | `fetch-transport.ts`, `comparison-transport.ts`, `enrichment.ts`                                                      | `tests/pro-public-structure.test.ts`                                               |
| A symbol of an entry or a new entry                     | `src/exports/<entry>.ts`, `packages/<name>/package.json` `exports`, `tests/qualification/package-boundaries.test.mjs` | The packed consumer suite; see [testing](../engineering/testing.md) before running |

Protocol v1 is fixed: a change to event shapes or sequence rules is a new protocol version and needs a human decision, not an edit. Every file named here is frozen source in the PRO qualification ([AGENTS.md](../../AGENTS.md), "PRO qualification").

## Specification sections

In [the design specification](../Progressive-Query-Engine-Production-Design.md): 6.3 and 6.4 (headers, aggregate control), 7.5 (packages), 11 (wire protocol v1), 12.1 (reference bounds), 17 (browser SDK, reducer, React), 24.3 (the four controls), 28 (repository and build), Appendix A (reference contracts) and Appendix B (bounded framing parser).

## Known divergences

1. **Event size is measured on re-serialized JSON** of the parsed value, not on received bytes; received bytes are bounded separately by `parseNdjson`. No document states the reason.
