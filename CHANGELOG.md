# Changelog

All `@pqe-pro/*` packages are released together at one version. Versions follow [semantic versioning](https://semver.org); before 1.0 a minor version may change the public API.

## 0.9.0

This version reads from MongoDB and GraphQL services, answers sooner and admits more requests with the same memory. Protocol v1 is unchanged. Three defaults behave differently; the [migration guide](website/guides.md#from-08-to-09) lists what to check when upgrading from 0.8. All 16 packages have this version, and `@pqe-pro/source-mongodb` is new.

- **Add the package `@pqe-pro/source-mongodb`.** `MongodbSource` reads from MongoDB 7.0, 8.0, 8.3 and 9.0 through [queries that you register at startup](packages/README.md#mongodb). Every tenant has its own database user, cancelling stops the query on the server, and a slot is free only when the server has answered. `param` marks the place of a value, so an object from a browser never becomes an operator. The package has its own small client; its only new dependency is `bson` ([ADR 016](docs/adr/016-mongodb-source.md)). `SourceAdapter.kind` has the new value `mongodb`: add it if you list all kinds.
- **Add `GraphqlSource` to `@pqe-pro/source-http`.** It reads from a [GraphQL service](packages/README.md#a-graphql-service) through queries that you register at startup; values travel as variables, and mutations are refused. An error in the answer fails the call, even with status 200, so failed data never looks like missing data. With `partial: true` a loader keeps the rows that arrived and finds the failed ones with `graphqlErrorAt`. Throttling and outages with status 200 count for the breaker. `RestSource` did not change ([ADR 015](docs/adr/015-graphql-source.md)).
- **Run up to four groups of a request at once while their sources are free.** `page`, `enrich` and `search` always run two groups; a third and fourth now start early when their source has a free place and nobody waits for it. A `page` with four groups [took 416 instead of 617 ms](docs/adr/017-more-groups-while-the-source-is-free.md), and a full source or one with the profile `scarce` returned as many values as before. **Check when upgrading** that a service can take four calls of one request at the same moment, or keep two with `policy: { extraGroups: 0 }`. Queries without a mode, and those that set `maxConcurrentGroups`, do not change. The new optional policy value `extraGroups` controls it.
- **Check each value once.** The server walked through a value 16 times between the service and the client, now 6 times: a checked and frozen value [keeps its result](docs/performance-analysis.md#2-values-are-checked-many-times). A `page` takes 2.7 instead of 4.0 ms of the main thread, and 29 instead of 68 ms with many small objects. Accepted values, limits and error codes are the same, and a browser still checks every event in full. **Check when upgrading** that your schemas give the same answer for the same value: one that looks at a clock or a counter is now asked less often. `ProgressiveReducer.group` returns the same cell objects each time instead of new copies.
- **Reserve half as much memory per request.** The default `materializationOverheadFactor` is 2 instead of 4, because requests [really kept](docs/memory-profiles.md) less than a fifth of their reservation. The same `memoryBytes` now admits about twice as many requests, and 25 instead of 12 can have their rights checked at once with 128 MiB. **Check when upgrading** that your databases and services can take more requests at a time, or keep the old admission with `limits: { materializationOverheadFactor: 4 }`. `engine.memoryPlan` and `pqe.explain()` report the new numbers.
- **Accept larger answers from services for small pages.** An answer for a page or a group may hold 4096 object keys and 16384 values, whatever the number of rows. Before, the limits grew with the rows, so a `card` could not read a list of 33 orders with ten fields each. The other limits stay: 64 KiB, 200 elements per list, and smaller answers for `identity` and `authorize`.
- An answer from a REST or HTTP service with too many keys is reported as `JSON_KEY_LIMIT` in the `cause` instead of `INVALID_JSON`.
- Describe [how to choose `memoryBytes`](packages/README.md#choosing-memorybytes) for each mode, from [a measurement](docs/memory-profiles.md) that `npm run profile:modes` repeats.
- Measure [where the time of a request goes](docs/performance-analysis.md) with `npm run profile:stages`.
- CI: run the thirty-minute delivery soak and the browser benchmark on request, in [a workflow of their own](docs/engineering/continuous-integration.md#measurements). Both passed on 0.8.2.

## 0.8.2

This version repairs the breaker of the sources. The public exports, protocol v1 and the defaults are unchanged.

- **Count every timeout for the breaker.** A call whose time ran out was sometimes not counted as a failure, so a source that never answered could be called longer than its `breaker` allows. It depended on which of two timers with the same deadline ran first, and happened more often on a busy server. Every source with a `breaker` or `profile: "scarce"` was affected, in 0.8.0 and 0.8.1. A breaker can now open earlier than before, as its configuration says.
- Describe [how CommonJS applications load the packages](packages/README.md#commonjs-and-typescript) and which TypeScript settings find the types. The packages did not change; CI now loads every entry with `require()` on Node 22.12, 22, 24 and 26 and runs the Board example with a CommonJS server.
- CI: run the short form of the delivery soak on every push: a warmup, two cycles of 20 seconds and three checkpoints with native cancellations, memory and database sessions. It is a preflight of the thirty-minute soak and no soak result.

## 0.8.1

This version repairs the installation with npm and the shutdown of servers. The public exports, protocol v1 and the defaults are unchanged. When you upgrade, keep your own `zod` at 4.4.0 or newer; the [migration guide](website/guides.md#from-07-to-08) says why.

- **Fix the installation of a single package with npm.** `npm install @pqe-pro/node` left out `@pqe-pro/core`, and the first import failed with `ERR_MODULE_NOT_FOUND`. The same happened with every package that needs another one, in all earlier releases. The packages no longer contain an `npm-shrinkwrap.json`, which npm took as the complete list of dependencies. Your own lockfile now fixes the versions, as with other libraries ([ADR 014](docs/adr/014-one-copy-of-zod.md)).
- **One copy of `zod`.** With npm, every package brought its own. The packages now accept `zod` from 4.4.0 up to the next major version and share the copy of your application. `@pqe-pro/core`, `@pqe-pro/node` and `@pqe-pro/source-http` together take 10 MB instead of 18. The browser code of the Board example shrinks from 193 to 101 KB with esbuild and gzip, and to 35 KB if your contract also uses `import * as z from "zod"`.
- `@pqe-pro/source-postgres`, `@pqe-pro/coordination` and `@pqe-pro/provider-http` name the tested versions of `pg-pool` and `pg-protocol`. Before, the next release of either would have made their import fail in new installations with pnpm.
- Stop servers without waiting for open connections. A client that kept its connection after the last answer held `pqe.close()` and `QueryServer.close()` until the hard cutoff, 5 seconds by default, although every request had been answered. A connection that a browser or load balancer had opened in advance and never used held it for 3 seconds, and `grace_expired` was reported. Both now close at once, also in `ControlServer` and in the server of `@pqe-pro/provider-http`. Running requests keep their time, and a request that has just arrived is still refused with 503 `OVERLOADED`.

## 0.8.0

This version makes PQE easier to integrate: `createPqe()`, modes for common screens, handlers for existing servers and Next.js, and sources with defaults. Protocol v1 and the raw API stay. Some defaults behave differently; the [migration guide](website/guides.md#from-07-to-08) lists what to check when upgrading from 0.7.

- Add `createPqe()` to `@pqe-pro/node`. It builds the engine from your queries, sources, identity and a memory budget, verifies the sources, and closes them at the end. `pqe.handler` answers the query routes inside an existing Node server, for example as Express middleware; `pqe.listen()` starts an own HTTPS server. `identity` can be a function of the request, so a cookie session works. `pqe.explain()` shows the effective settings, how many groups really run at once and how many requests fit in memory. The raw classes stay as they are.
- Add `pqe.fetch` to `createPqe()`. It takes a Web `Request` and returns a `Response`, so a Next.js route handler streams a query without a second server. The request type of your `identity` function decides whether the instance has `fetch` or `handler`. A chunk counts as delivered when the host asks for the next one; a response that the host does not read for 250 ms is interrupted and its work cancelled.
- Add `sharedPqe` to `@pqe-pro/next`: one instance per process although Next.js copies the module for every route and page. It never starts during a build, repeats a failed start and replaces the instance after an edit in development. Add `serverPackages` to the new entry `@pqe-pro/next/config` for `serverExternalPackages`; without it, Turbopack cannot load the PostgreSQL source.
- Add `onError` to the engine options and to `createPqe()`. It receives every error of your own code (`identity`, `authorize`, loaders), every result that PQE refused and every defect, once per request or failed group, with the request ID, query, stage and group. Before, such an error left no trace on the server. Refusals, overload, deadlines and failed upstreams are not reported. Without `onError`, the engine stays silent and `createPqe()` writes messages and stacks to `console.error`, at most three per place in ten seconds. Clients see the same codes as before.
- Add `RestSource` to `@pqe-pro/source-http`. It reads JSON from an ordinary HTTPS service through routes such as `GET /products/{id}` that you register at startup. Values are encoded and never change the route, 404 gives `null`, the token may come from a function, other headers such as `x-api-key` work, and public certificates need no `ca`.
- Give the sizes of all packaged sources a default. An `HttpSource` needs 4 fields instead of 11, a `PostgresSource` 9 instead of 17. `HttpSource` and `PostgresSource` also accept the argument that `createPqe()` passes to `sources`; `PostgresSource` then needs no `PhysicalOperations`. Complete configurations and the exported schemas work as before.
- Add `profile: "scarce"` to all packaged sources, for an optional service that is slow, small or often down: two calls at once, no queue, a breaker, and `failureScope: "source"`. All packaged sources also accept `breaker` and `optionalAdmission` on their own.
- **The breaker counts timeouts.** A call whose group or page ran out of time, or whose adapter reports `UPSTREAM_TIMEOUT`, now counts as a failure of the source. Before, a service that never answered did not open the breaker. A call that the client cancelled still counts as nothing. This also applies to a `breaker` of your own `SourceAdapter`.
- Sources say why a request was wrong: `UPSTREAM_ERROR` gets a `cause` for HTTP 3xx and 4xx except 408 and 429, a refused certificate, wrong SQL or access in MySQL, four gRPC statuses and four Redis errors, and `onError` receives it. 408 and 429 now count as failures of the service. `POSTGRES_STARTUP_UNCONFIRMED` gets a `cause` too: a connection error, a wrong password or database, or the names of the settings that differ.
- Fix `HttpSource` reporting `INVALID_JSON` instead of `RESPONSE_LIMIT` when the last part of an answer exceeded the limit. A list with more than 200 elements is now reported as `JSON_ARRAY_LIMIT` in the `cause`.
- Documentation site: show the lists, tables and subheadings of the guides, which appeared as raw Markdown, and add [the SQL statements that a PostgreSQL database needs](website/guides.md#prepare-the-database).
- `QueryRejection` and `SourceFailure` accept a `cause`. The packaged sources use it to say why they refused a row, a message or an input, and PostgreSQL also for invalid SQL.
- Add the modes `page`, `card` and `enrich` to `defineContract`. A mode sets rows, value sizes and policy, and the byte budgets follow from them; `limits` then replaces single values. A mode whose groups cannot run together as its policy says is refused with `GROUPS_CANNOT_RUN_TOGETHER`. Contracts without a mode are unchanged.
- Add the mode `search` for a field that follows typing: 10 rows, two groups at once, and the browser store sends an input only after it has rested for 300 ms. Pass `{ delayMs: 0 }` for Enter, the first page and the next page. A `clientBudgetMs` of 300 or less is refused with `INVALID_STORE_OPTIONS`. `QueryModeDefinition` has the new field `restMs`; it is 0 for the other modes.
- The [package guide](packages/README.md#in-an-existing-server) shows how to mount `pqe.handler` in Express 5 and Fastify 5. Both setups are tested.
- Add the mode `patient` for a card with one part that takes seconds, such as an AI summary: the page keeps its 800 ms, the whole answer may take 20 seconds, and the other groups do not wait. The [package guide](packages/README.md#a-part-that-takes-seconds) says what it needs from the browser, the proxy and the source.
- `RestSource`, `HttpSource` and `GrpcSource` accept a `maxDurationMs` of up to 20,000 instead of 1500. The default stays 1500, and so do the maximum for PostgreSQL, MySQL, Redis and an `HttpSource` with the scope `local_and_remote`.
- `clientBudgetMs` accepts up to 30,000 instead of 10,000.
- The HTTPS server of `QueryServer` and `pqe.listen()` closed every connection that was silent for 3 seconds, also while a query was still running. A connection now waits as long as its query may take plus one second. Queries with the usual policy see no difference.
- `defineQuery` accepts definitions without the fields that follow from the rest, such as `policy`, `maxBusinessCalls` or `pageSize`. Complete definitions give the same result as before.
- A query with `enrichment: true` may leave out `root`. Its two page routes answer 404. In TypeScript `RuntimeQuery.root` is now optional; check it if your code reads it.
- Add the option `evidence` to `QueryServer`: a function of the request that supplies the identity evidence instead of the `Authorization` header. Export the types `EngineLimits`, `DrainOptions` and `DrainRecord`.
- The browser store now always sends the last input. `run` used to throw `STORE_RUN_LIMIT` when two earlier runs were still closing, so three runs in one turn of the event loop lost the last one. Now the latest input waits and is sent when a transport closes. At most two are open, as before. `STORE_RUN_LIMIT` remains for a disposed store. If you catch it to try again later, remove that code.
- Add `run(input, { delayMs })` to the browser store: the input is sent only after it has rested for that time. The default is 0, which sends at once. A value that is not an integer from 0 to below `clientBudgetMs` throws `INVALID_RUN_OPTIONS`. `store.diagnostics()` also reports `waitingRuns`. React, Vue, Angular and Next.js use the same store.
- The server now chooses which optional group of a request starts first: the one with the shortest `timeoutMs`. Before, the order of `defer` decided, and a fast group requested after slow ones could time out without ever starting. If your groups have different timeouts, patches can arrive in another order; groups with equal timeouts keep the client's order.
- Add `groupOrder` to `defineQuery`: groups that start before all others whatever their timeout. An unknown or repeated name throws `INVALID_GROUP_ORDER`.
- Add the engine limits `tenantRequests` and `principalRequests`: the active requests of one verified tenant, and of one user inside it. A request above a limit is refused with 429 `RATE_LIMITED` before authorization, and a place is returned only when the cleanup of its request is proven. Both are optional; without them nothing changes.
- Add `tenantCapacity` to `SourceAdapter` and to the configuration of all five packaged sources: the share of the source that one tenant may use at most. The root reserve and the queue scale with it. The default is the whole capacity.
- Add `engine.scopes.snapshot()` with the numbers of active tenants and users and of refusals, and the telemetry reason `rate_limited`. If you validate the reasons of phase records yourself, accept the new one.
- Add `failureScope: "source"` to `SourceAdapter` and to the configuration of all five packaged sources. When the end of a call to such a source stays unproven, only that source closes: its groups are `skipped / circuit_open`, while pages and other groups continue. Before, one such call made the whole process refuse every request until it was replaced. The unproven work keeps its capacity in both cases. The default, `"engine"`, keeps the old behaviour. A source used for identity, authorization or the page itself cannot select it. Alert on `pqe_source_cancellation_debt`, because `/health/ready` stays 200.
- `engine.sources.snapshot()` reports `closed` for every source.
- Charge memory by the value sizes a contract declares. Admission used to reserve room for 256 JSON nodes and 64 keys per value whatever `maxBaseItemBytes` and `maxGroupValueBytes` said. A stream of 50 rows and four groups that declares 256 and 128 bytes now reserves 17.2 MiB instead of 41 MiB, so seven fit in the default 128 MiB instead of three. Contracts with the reference sizes reserve exactly what they did. Validation and the limits themselves are unchanged.
- CI: run the eight load and fault scenarios of the delivery comparison through Nginx against PostgreSQL 17 on every push, including pool saturation, 120 SQL cancellations, backpressure and a database restart. A second step checks the kept debt, the cleanup and the report.
- CI: run the fleet suite on every push: three workers behind Nginx under one connection limit, 90 SQL and 120 HTTP cancellations, graceful shutdown, a killed worker and a stopped PostgreSQL backend. New tests show that the watchdog alone resumes a stopped backend.
- CI: run the coordinator recovery suite after the fleet suite on every push: eleven scenarios with killed coordinators, lost database sessions, two contenders and debt that survives until the old sessions are gone.

## 0.7.2

- In `@pqe-pro/coordination`, an unexpected update count during a generation transition now yields `not_started / CONTROL_REJECTED` after rollback instead of `GENERATION_FENCED`. Missing, fenced and retired generations still yield `not_started / GENERATION_FENCED`. A failed rollback still yields `uncertain / CONTROL_UNAVAILABLE`. If you branch on `GENERATION_FENCED` after a transition, handle `CONTROL_REJECTED` too and read the current generation before deciding.
- The public exports, protocol v1, default limits and all other outcome codes are unchanged.
- Clarify when a group reports `RESPONSE_LIMIT` and when an oversized encoded patch fails the execution. Protocol v1 accepts `resource_limit` for partial completions. The generic engine continues to use `finished` for ordinary group errors.
- Reference catalog: return optional HTTPS `imageUrl` values. The server and browser validate the same allowed host and 512-byte limit. The example pages make no image requests.
- Repository: retire the separate local catalog engine and client. The delivery comparison and integration suites now use the registered engine, PQE v1 routes and browser transports. Standalone reports go under `artifacts/delivery/`.
- CI: run all eight delivery comparison journeys in Chromium and WebKit through Nginx against PostgreSQL 17. Exercise progressive delivery, cancellation, HTTP/2 multiplexing, upstream TLS verification and private metrics through a real loopback Nginx.
- CI: run the fleet takeover, lost acknowledgement and destructive transport cutoff tests on disposable PostgreSQL and worker containers.
- CI: fix the causes of the intermittent coordination, reference UI and Next.js test failures, and limit the time of every package and browser installation. Assertions on product behaviour, deadlines and limits are unchanged.

## 0.7.1

- Link all package homepages and the npm README to the [documentation site](https://watscho.github.io/pqe-pro), including runnable examples and method-level error guidance. No runtime or protocol changes.

## 0.7.0

- Add `engine.memoryPlan()` for per-query admission estimates and `engine.memory.snapshot()` for logical usage, peak and rejection counts. The reference limits are unchanged.
- Add opt-in `previousData` to browser stores and `NextQueryBoundary`. Clients can show the last completed page while waiting for a new initial event. The current execution stays separate.
- Add optional `Telemetry.terminal(record)` and export `TerminalRecord` from `@pqe-pro/core`. `QueryServer` now reports HTTP outcomes to the engine's collector automatically. An explicit `onTerminal` callback takes precedence to prevent double counting.
- Extend hosted CI to cover resource counter validation, PostgreSQL cursor rollback, coordinator recovery, failed worker startup, HTTPS admission, optional work containment and mass cancellation on PostgreSQL 17 and 18.
- Add direct regression checks for 21 error codes across the execution adapters, coordination, HTTP provider, reference runtimes and catalog.
- Improve contrast, focus recovery and keyboard scrolling in the reference workspace and delivery lab. CI checks both pages in Chromium and WebKit at desktop and phone widths.
- Reject empty tenant IDs in new PostgreSQL source fixtures for Catalog and Work Items. Row-level security treats an empty or reset tenant setting as missing.
- Allow multiple board memberships per principal in new Work Items fixtures. CI checks that cursors and enrichment requests stay within the selected board.

## 0.6.0

- Add `@pqe-pro/next` and its `./client` entry for Next.js App Router server rendering, hydration and explicit query refresh.
- Add `@pqe-pro/source-redis` with tenant-scoped GET and HMGET over TLS. Exhaustive switches over `SourceAdapter.kind` must handle `"redis"`.
- Add `@pqe-pro/provider-http` for typed, runtime-owned HTTPS handlers with durable cancellation and settlement receipts.

## 0.5.3

- Release the HTTP source slot and detach the abort listener before reporting settlement. A rejected acquisition always skips decoding, including when it has no rejection reason.
- Keep browser requests cancellable from the moment the transport opens through response cleanup. Preserve disposal during validation and replacement, and deliver each notification only to subscriptions present when it began.

## 0.5.2

- Keep the preparation deadline in force through execution admission. Wait for outstanding identity and authorization calls to settle before starting execution.
- Recheck root, group and total deadlines after event encoding, including patches containing only unavailable results.
- Preserve adapter settings supplied by class getters. Settle unstarted intents if timer setup fails and hold capacity when the final resource identity conflicts with the original binding.
- Remove directly cancelled PostgreSQL waiters from the local session queue immediately.

- Treat unknown remote outcomes as debt for sources that require remote settlement.
- Discard a completed PostgreSQL result when direct cancellation or shutdown wins before delivery.
- Cancel outstanding source calls on loader exit and track the admission wait through execution cleanup.
- Keep a free root slot usable when a full source queue contains only ineligible waiters.
- Hold MySQL capacity through the original acquisition acknowledgement when cancellation interrupts registration.
- Count HTTPS business requests from the emission attempt. Proven pre-emission failures settle locally with zero unknown remote outcomes.

## 0.5.1

- Link all twelve packages in the shared npm README.

## 0.5.0

- `@pqe-pro/core/telemetry` adds `openTelemetryTracing` for the optional engine `tracing` port. It links execution and logical source call spans with bounded attributes and separate query and cleanup outcomes. The host SDK owns sampling and export.

## 0.4.0

- Add `@pqe-pro/vue` with Vue 3 composables for browser-store subscriptions and component-owned queries. The packed consumer verifies SSR hydration and cancellation on unmount in Chromium and WebKit.
- Add `@pqe-pro/source-mysql` for MySQL 8.4 with tenant-specific TLS credentials, bounded result streaming and cancellation verified by an independent session.
- `@pqe-pro/core`: `SourceAdapter.kind` also accepts `"mysql"`. Update exhaustive switches that inspect source kinds.
- Add `@pqe-pro/source-grpc` for bounded unary gRPC calls over TLS and HTTP/2. Extend `SourceAdapter.kind` with `"grpc"` for consumers that switch on source kind.
- Add `createPqeClient`, `PqeProvider` and `usePqeClient` to share transport configuration in React and Vue. Each query keeps a separately owned store.
- Add `@pqe-pro/angular` with scoped client injection, read-only signals and component-owned queries for Angular 22.

## 0.3.2

- CI: the native PostgreSQL adapter test closes the source after early assertion failures so the test process can exit and report the failure.
- CI: the packed React consumer test waits until React attaches the hydrated store before checking its initial state.
- Release: GitHub Actions publishes through npm Trusted Publishing with provenance for the public packages.

## 0.3.1

Fixed:

- `@pqe-pro/source-postgres`: the absence proof after a destroyed session repeats its query every 25 ms within its existing 500 ms deadline instead of asking once. A backend that was still exiting when the client closed no longer leaves the operation as debt; a backend still present at the deadline is debt as before.

## 0.3.0

Added, without breaking changes:

- `@pqe-pro/coordination` exports the control ledger DDL: `controlLedgerInstallSql` (`pro-control-ledger-v1`) and `controlLedgerDigest` create the `pqe_control` tables, indexes and grants that the store and its functions use, and `controlInstallationSteps` lists the ledger and the seven function installations in their order. Before, the tables existed only in the repository's test fixtures. CI checks on PostgreSQL 17 and 18 that the exported steps build the same schema as the qualified fixture chain.
- `@pqe-pro/core/telemetry`: `BoundedTelemetry` takes an optional `{ exporter }` and mirrors every accepted aggregate into it; `openTelemetryMetrics(meter)` is the exporter for an OpenTelemetry `Meter` from `@opentelemetry/api` 1.7 or later. Instruments follow OpenTelemetry naming (`pqe_requests`, `pqe_phase` in seconds) with the same bounded attributes as the Prometheus text; a failing exporter is counted by `exportFailures()` and never reaches execution. The packages gain no dependency.

Changed:

- `@pqe-pro/core`, `@pqe-pro/node`, `@pqe-pro/browser`: the fixed public problem codes gain `NOT_FOUND`, and `QueryServer` answers a request for an unknown route with 404 `NOT_FOUND` instead of 404 `QUERY_NOT_FOUND`, which now names only an unregistered query. Code that switches exhaustively over `PublicProblemCode` must handle the new value; a 0.2.0 or older client reads a `NOT_FOUND` document as `INVALID_PROBLEM`.

## 0.2.0

Breaking:

- `@pqe-pro/source-postgres`: the startup guard `POSTGRES_FORCE_RLS_GUARD` now also checks policy content. Every relation in `rlsRelations` needs at least one permissive `SELECT` or `ALL` policy that applies to the session role, and every such policy must read `current_setting('pqe.tenant_id', …)` and must not be literally `true`. A schema whose policies ignore the tenant setting, or that has no applicable policy, now fails `verify()` with `POSTGRES_STARTUP_UNCONFIRMED`. Restrictive policies are not inspected.
- `@pqe-pro/browser`: `fetchTransport` refuses a successful response without `X-PQE-Protocol-Version: 1` with `UNSUPPORTED_PROTOCOL_VERSION` before reading its body; the store reports `TRANSPORT_ERROR`. Every published `QueryServer` sends the header, so this affects only custom servers and test doubles.
- `@pqe-pro/core`: a root that fails because only its own deadline passed, when that deadline is earlier than the total deadline, now fails with the internal code `ROOT_TIMEOUT` instead of `DEADLINE_EXCEEDED`. The public answer is unchanged (504 `ROOT_TIMEOUT`), and source adapters still see the `DEADLINE_EXCEEDED` abort.
- `@pqe-pro/core`: the telemetry reason set gains `internal_error`; a cancellation the host reports as `write_failed` or `internal_error` reaches telemetry with that reason instead of `client_closed`. Code that switches exhaustively over the reasons must handle the new value.

Fixed and changed:

- Signed cursors verify the MAC against every key of the keyring before the payload is decoded or parsed, require the payload's `kid` to name the verifying key, and answer `INVALID_CURSOR` for any malformed signed payload.
- The `QueryServer` write, terminal-write and drain timers use the engine's injected clock; `sendTlsCancel` and the control write coalescer take a clock as well. `writeBounded` accepts an optional trailing clock argument.
- `@pqe-pro/coordination`: `retire` accepts a generation in the `fenced` state, with the same verified receipt and settlement proofs, so a manually fenced generation no longer holds its reservation forever.
- The specification gains a section on the coordination owner path (10.7) and describes the packaged catalog model, the scope of `reconcile()` and of per-ID authorization, the shipped client state and the missing `previousData` mode.

## 0.1.2

- Node 22.12.0 or later is supported (`engines` is `>=22.12.0`, was `>=24.13.0 <25`). CI runs the packed packages on Node 22.12.0 and on the latest 22, 24 and 26; the fast suite passes on 22, 24 and 26.
- `@pqe-pro/source-postgres`: a local pool queue timeout is classified as overload on Node 22 as on Node 24. It used `Error.isError`, which Node 22 lacks, and fell back to fencing the pool; it now uses the equivalent `util.types.isNativeError` brand check where `Error.isError` is missing.
- The server example of the npm README registers a real source (`HttpSource`); the 0.1.1 example failed at engine construction with `UNREGISTERED_SOURCE`.
- CI runs the PRO coordination and domains suites against TLS PostgreSQL 17, 18 and a control database, besides the source adapter suites.
- `examples/board` in the repository: a runnable application with an HTTPS query server over an upstream HTTP service, a Node client and a React component, installed from the packed tarballs and run in CI.

## 0.1.1

- The npm page of every package shows a user README with installation, a query contract, a Node server and a React client example; a test type-checks the examples against the published declarations.
- Package manifests declare `keywords`, `homepage`, `repository` and `bugs`.
- No change to the compiled code or the public API.

## 0.1.0

- First publication: `@pqe-pro/core`, `@pqe-pro/node`, `@pqe-pro/oidc`, `@pqe-pro/source-postgres`, `@pqe-pro/source-http`, `@pqe-pro/coordination`, `@pqe-pro/browser` and `@pqe-pro/react`, under the MIT licence.
