# Legacy lab

This page gathers the historical lab stack in one place: the first hand-wired vertical slice of progressive delivery, with its own Node server, delivery simulator, browser client, wire schema, engine classes, local fleet and local PostgreSQL database. Read it before touching any file it names, before running a lab command or suite, and whenever a lab name (`Session`, `Publication`, `EventChannel`, `Budgets`, `OperationError`, `TrustedScope`) turns up in a search. The packaged engine is described in the other pages of [the domain map](README.md); the side-by-side comparison of the two stacks is in [Two stacks](README.md#two-stacks).

## Purpose and scope

The lab runs one query, the catalog's `products.list.v1` with an optional `delivery` group, on loopback only. It exists to compare the delivery variants B (one JSON response), C (progressive NDJSON) and D (root JSON, then a separate enrichment request) in a browser behind a local Nginx, against a real local PostgreSQL database and a delivery simulator whose latency can be scripted.

It is kept because local commands and several qualification stages still run it (see [What still uses it](#what-still-uses-it)). It is not the product: the package build excludes it, and new features go into the packaged stack. Do not add features to the lab; repair it only when a suite that uses it needs the repair. The old rule "leave unrelated legacy code untouched" still applies: do not reformat or restyle these files as a side effect of other work.

Not covered here: the file-by-file split of the catalog's lab slice, which [Catalog](catalog.md) owns; the lab database's roles and policies in detail ([data model](data-model.md)); the rules of the lab's browser page ([UI rules](../engineering/ui.md)).

## Where the code is

| Path                                                                                             | Contents                                                                                                                                      |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/server/main.ts`                                                                             | Composition root: reads `PQE_APP_PORT`, `PQE_SOURCE_PORT`, `PQE_CATALOG`; verifies the catalog; starts the app and the simulator on 127.0.0.1 |
| `src/server/app.ts`                                                                              | `createApplication`: routes, Host and Origin guard, problem bodies, drain and cancel hooks, the lab status snapshot                           |
| `src/server/body.ts`, `writer.ts`                                                                | `readJson` (bounded request body); `writeChunk`, `finishResponse`, `aggregate` (backpressure-aware writes, the B container)                   |
| `src/server/catalog-runtime.ts`                                                                  | `CatalogRuntime` with `fixtureCatalogFactory` and `postgresCatalogFactory`                                                                    |
| `src/server/lifecycle.ts`                                                                        | `installGracefulShutdown`, `shutdownPolicy`                                                                                                   |
| `src/server/simulator.ts`                                                                        | `createSimulator`: the fake delivery endpoint `POST /batch`, its scenario profiles and latch release                                          |
| `src/web/client.ts`, `src/web/main.ts`, `public/index.html`, `public/styles.css`                 | The lab browser client (`runQuery`, `RunResult`) and page; `scripts/build.mjs` bundles `src/web/main.ts` into the generated `public/app.js`   |
| `src/protocol/catalog.ts`, `reducer.ts`, `lab.ts`                                                | Lab wire schemas (`eventSchema`, `aggregatedSchema`, `enrichmentSchema`, `validateBatch`), `ProtocolReducer`, lab status schemas              |
| `src/execution/application/session.ts`, `event-channel.ts`, most of `ports.ts`                   | The lab engine: `Session`, `EventChannel`, `Budgets`, `Gate`, `OperationError`, `policy`, `delay`, the lab `TaskContext`                      |
| `src/execution/domain/publication.ts`, `src/execution/infrastructure/resources.ts`               | `Publication`; `BoundedGate`, `LocalMetrics`, `createBudgets`, and a re-export of `systemClock`                                               |
| `src/execution/domain/fleet.ts`                                                                  | Local fleet schemas and `connectionEnvelope`                                                                                                  |
| `src/catalog/...` (lab slice)                                                                    | `CatalogQueryService`, `FixtureCatalog`, `PostgresExecutor`, `HttpDelivery`, the local fleet persistence; listed in [Catalog](catalog.md)     |
| `infra/postgres-schema.sql`, `infra/nginx.conf.template`                                         | The lab database schema; the Nginx configuration that `scripts/dev.mjs` renders                                                               |
| `scripts/dev.mjs`, `scripts/postgres.mjs`, `scripts/check-postgres.mjs`, `scripts/benchmark.mjs` | Start the lab behind Nginx; create, stop and inspect the lab database; check its integrity; time the variants in a browser                    |

The packaged engine reuses exactly two names from the lab's `src/execution/application/ports.ts`: the `Clock` and `Lease` interfaces. Several PRO test files import `systemClock` through the lab module `src/execution/infrastructure/resources.ts`, which only re-exports it from `clock.ts`.

## Language

| Term                         | Meaning                                                                                                     | Defined in                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Trusted scope                | A fixed tenant, principal, price list and currency chosen by the composition root; `labScopeA` by default   | `TrustedScope` in `src/catalog/domain/model.ts`, `lab-identities.ts` |
| Session                      | Owns one request's leases, abort signal and timers across preparation, logical finish and transport close   | `session.ts`                                                         |
| Event channel, `Encoded`     | A bounded queue of events that it frames as NDJSON itself; each entry carries the event and its bytes       | `event-channel.ts`                                                   |
| Publication                  | The sequence aggregate for one root and at most one optional group                                          | `publication.ts`                                                     |
| Budgets, gate                | Five fixed-capacity counters: `preparations`, `executions`, `catalog`, `delivery`, `quarantine`             | `Budgets` in `ports.ts`, `BoundedGate` in `resources.ts`             |
| Operation error              | An error that carries a code and an HTTP status                                                             | `OperationError` in `ports.ts`                                       |
| Scenario, profile            | The simulator's latency mode: `slow` (default), `fast`, `timeout`, `invalid`, `blocked`                     | `scenarioSchema` in `lab.ts`                                         |
| Release                      | Resolves every blocked simulator call at once                                                               | `Simulator.release` in `simulator.ts`                                |
| Test controls                | `GET /__lab/status`, `POST /__lab/scenario`, `POST /__lab/release`                                          | `createApplication` in `app.ts`                                      |
| Local fleet, generation slot | Single-host admission of up to three worker generations against the lab database                            | `src/execution/domain/fleet.ts`                                      |
| Writer intent, owner record  | Files that fence the local fleet coordinator: an immutable intent per writing process and one current owner | `writerIntentSchema`, `fleetOwnerSchema` in `fleet.ts`               |

Do not use these names in new code; the [glossary](glossary.md) has the packaged equivalents.

## Model

**Wire.** The lab speaks a catalog-specific form of protocol v1 (`src/protocol/catalog.ts`): the query is the literal `products.list.v1`, the only group is `delivery`, the page is the catalog's `pageSchema`, and cells carry a `deliverySchema` value. `ProtocolReducer` (`src/protocol/reducer.ts`) enforces sequence, one initial, at most one patch, exact identifier sets and a recomputed summary, and throws `MISSING_COMPLETE` from `end()`. Unlike the generic reducer it does not freeze accepted state, and `validateBatch` returns rows in root order.

**Server.** Every request of `createApplication` passes, in order: the Host check, `/health`, the drain check, the Origin check, the test controls, the static files, and finally the three query routes `POST /api/pqe/v1/query` (C), `/api/pqe/v1/query-json` (B and the root of D) and `/api/lab/enrich` (the second request of D). The C route writes headers with the first event; the B route collects the encoded events and `aggregate` splices their bytes into `{"initial":…,"patches":[…],"complete":…}`; the enrichment route returns one JSON object. Each handler cancels its execution handle if the response did not finish, calls `transportClosed()` and awaits `cleanupDone` before it settles.

**Client.** `runQuery` in `src/web/client.ts` runs one variant under its own client timeout, requires the `x-pqe-protocol-version: 1` and `x-pqe-proxy: nginx` headers, feeds C through `parseNdjson` and `ProtocolReducer`, and maps failures to the result states `interrupted` and `protocol_error` and the cell codes `CLIENT_TIMEOUT`, `CLIENT_INTERRUPTED` and `PROTOCOL_ERROR`. The page keeps one generation per variant panel and ignores callbacks of older runs (`src/web/main.ts`).

**Shutdown.** `installGracefulShutdown` marks the app as draining (readiness false, new non-health requests get 503 `SERVER_SHUTDOWN`), closes the listener, cancels all requests and releases the simulator at `drainMs`, closes all connections at `hardMs`, then awaits idle requests, closes the catalog and the simulator, and reports `{hardCutoff, ownedRequests, catalogDebt}`.

**Local fleet.** A journal of generation reservations (`LocalPostgresFleet` in `src/catalog/infrastructure/local-postgres-fleet.ts`) and a coordinator fence (`LocalFleetOwnership` in `local-fleet-ownership.ts`) admit whole worker generations before they connect. A reservation is `reserved`, then `running` once a live PID claims it, then `draining`, then `debt` once its process is gone; only `reconcile` removes it, and only after PostgreSQL shows no session with its application name. The design is recorded in ADRs [002](../adr/002-local-fleet-reservations.md) and [003](../adr/003-coordinator-crash-recovery.md).

## Invariants

| #   | Statement                                                                                                                                           | Enforced in                                                           | Covered by                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | --------------------------------------------------------------- |
| 1   | Both listeners bind 127.0.0.1, on distinct ports above 1024, after the catalog is verified                                                          | `src/server/main.ts` (`INVALID_PORTS`)                                | No unit test; every lab suite starts the app this way           |
| 2   | Every route, `/health` included, requires a Host of `127.0.0.1` or `localhost`; a present Origin must equal `http://<host>`                         | `createApplication` (`FORBIDDEN`, 403)                                | `tests/e2e/lab.spec.ts` (foreign Host)                          |
| 3   | Request bodies are `application/json` without content encoding, at most 16,384 bytes, without BOM, and pass bounded JSON parsing                    | `readJson` in `body.ts` (415, 413, 400)                               | `tests/e2e/lab.spec.ts` (malformed bodies, duplicate keys)      |
| 4   | Identity is the fixed trusted scope; request headers cannot change the PostgreSQL scope                                                             | `createApplication`, row-level security in `postgres-schema.sql`      | `tests/e2e/lab.spec.ts` (tenant headers)                        |
| 5   | A write that does not drain within the write-idle time, or a closed response, fails the request; a response that does not finish is destroyed       | `writeChunk`, `finishResponse` (`WRITE_FAILED`, 499)                  | `tests/resilience/slow-clients.ts`                              |
| 6   | The B body is at most 524,288 bytes and the enrichment body at most 65,536 bytes                                                                    | `aggregate`, `createApplication` (`RESPONSE_LIMIT`)                   | `tests/postgres/qualification.test.ts`, `tests/e2e/lab.spec.ts` |
| 7   | A handler settles only after its execution handle reported `cleanupDone`                                                                            | `finally` blocks in `createApplication`                               | `tests/e2e/lab.spec.ts`, `tests/resilience/`                    |
| 8   | The simulator does not stop work when its caller disconnects, so the lab can show that delivery cancellation proves only local release (`local_io`) | `createSimulator`; `deliveryCapacityScope` in `labStatusSchema`       | `tests/e2e/lab.spec.ts` (group deadline)                        |
| 9   | The fleet's conservative connection total stays within the server's 64 connections                                                                  | `connectionEnvelope` (`UNSAFE_FLEET_CONNECTION_BUDGET`)               | `tests/fleet-budget.test.ts`                                    |
| 10  | A generation leaves the journal only after OS exit of its PID and positive absence of its PostgreSQL sessions; time never releases it               | `LocalPostgresFleet.transition`, `reconcile`                          | `tests/fleet/`, `tests/coordinator-recovery/`                   |
| 11  | A previous coordinator owner or a dead writer blocks startup unless explicit recovery is requested                                                  | `LocalFleetOwnership.acquire` (`FLEET_STALE_OWNER_RECOVERY_REQUIRED`) | `tests/coordinator-recovery/recovery.test.ts`                   |
| 12  | No lab file enters the package or a browser bundle with server code                                                                                 | `scripts/build-library.mjs`, `scripts/build.mjs`                      | Every `npm run build`                                           |

Fleet fencing (ADR 003): each generation binds its UUID namespace and process id once. Explicit coordinator recovery must hold the PostgreSQL mutex, publish and scan immutable writer intents and prove the previous process gone before it replaces an owner record. A live or uncertain intent fences writes even after its session is lost. Missing, foreign or corrupt journal or owner metadata fails closed, and uncertain persistence closes the writer permanently.

## Ports and adapters

| Port                                    | Defined in                           | Implemented by                                                       |
| --------------------------------------- | ------------------------------------ | -------------------------------------------------------------------- |
| `CatalogRepository`, `DeliveryProvider` | `src/catalog/application/ports.ts`   | `FixtureCatalog`, `PostgresCatalog`; `HttpDelivery` to the simulator |
| `Budgets`, `Metrics`, `Clock`           | `src/execution/application/ports.ts` | `createBudgets`, `LocalMetrics` (`resources.ts`); `systemClock`      |
| `Observer`                              | `src/web/client.ts`                  | Inline callbacks in `src/web/main.ts`                                |

External systems: Node `http` (no TLS; loopback only), the file system for `public/` and the local database directory, process signals, a local PostgreSQL 17 server (the executor refuses other major versions with `POSTGRES_SAFETY_GUARD_FAILED`), and Nginx in front of the app for `npm run dev`.

## Dependencies

- `src/server` imports the catalog's lab slice (application, domain and infrastructure), `src/execution/application` and `infrastructure/resources.ts`, `src/protocol/catalog.ts` and `lab.ts`, and `src/shared/application/bounded-json.ts`. No file under `src/` imports `src/server`; `scripts/dev.mjs` starts it and the lab suites import it.
- `src/web` imports `src/protocol/catalog.ts`, `reducer.ts`, `lab.ts`, `byte-parser.ts`, `bounded-json.ts` and catalog types. It does not use `src/browser`, React or `ProgressiveReducer`.
- `src/protocol/catalog.ts` imports `src/catalog/domain/model.ts`, so the lab wire schema depends on a consumer domain (a [known tension](README.md#known-tensions)).
- Enforced by `scripts/build-library.mjs`: the package program fails with `LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH` if it reaches a path matching `/server/`, `/web/`, `lab-identities`, `fixture-catalog`, `local-postgres`, `local-fleet`, `http-delivery` or `protocol/{lab,catalog,reducer}.ts`. Enforced by `scripts/build.mjs`: a browser bundle fails if it includes `src/server/` or any `infrastructure` file.
- Not covered by the name guard, excluded only because no package entry imports them: `session.ts`, `event-channel.ts`, `publication.ts`, `infrastructure/resources.ts`, and the catalog's `query-service.ts`, `ports.ts` and `postgres-*` files. A new import from packaged code would pull them into `dist/` without failing the build.
- Type checking: `tsconfig.server.json` covers `src/server` and the lab suites; `tsconfig.browser.json` covers `src/web`.

## What still uses it

| User                                                                              | What it runs                                                                                                                                                                                                                                                                  |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run dev`, `npm run dev:fixture`                                              | Builds the bundles, starts `src/server/main.ts` and Nginx; proxy on `PQE_PORT` (default 9080), app and simulator on the next two ports                                                                                                                                        |
| `npm run db:up`, `db:down`, `db:status`                                           | Creates, stops or inspects the project-owned lab cluster on 127.0.0.1:55432, database `pqe_local_test`, schema from `infra/postgres-schema.sql`, seeded for both lab tenants                                                                                                  |
| `npm run db:check`                                                                | Integrity check of the lab database with `pg_amcheck`                                                                                                                                                                                                                         |
| `npm run benchmark`                                                               | Times B, C and D in a browser against a running `npm run dev`; refuses a route without the Nginx marker                                                                                                                                                                       |
| `npm test`                                                                        | `tests/core.test.ts` exercises `Publication`, `Session`, `EventChannel`, `ProtocolReducer` and `CatalogQueryService`                                                                                                                                                          |
| `npm run test:postgres`, `test:e2e`                                               | The lab executor and app against the lab database; Playwright in Chromium and WebKit through Nginx (`tests/e2e/lab.spec.ts`)                                                                                                                                                  |
| `npm run test:resilience`, `test:soak`, `test:fleet`, `test:coordinator-recovery` | Load and fault runs, the lab soak, multi-worker fleet admission, coordinator crash recovery                                                                                                                                                                                   |
| The PRO pipeline                                                                  | Stages `units` (which includes `tests/core.test.ts`), `legacy-owned-database`, `legacy-postgres` and `legacy-proxy-browser` in every profile; `legacy-resilience`, `legacy-fleet` and `legacy-coordinator-recovery` in the release profile (`scripts/qualification/plan.mjs`) |

Every command in this table except `npm test` starts services, takes the shared run lock or writes evidence. Read [the suite reference](../engineering/testing.md) before running one, and run it only inside an agreed testing stage. The lab soak (`test:soak`) is not one of the pipeline's soak stages. Removing the lab, or any of its stages, changes the qualification's definition and needs a human decision ([process](../qualification/process.md)); the stage list itself is in [the pipeline](../qualification/pipeline.md).

## Bounds and deadlines

| Bound                            | Value                                                                                             | Set by                                         |
| -------------------------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| Gates                            | preparations 32, executions 128, catalog 20, delivery 16, quarantine 4                            | `createBudgets`; `catalogCapacity` option      |
| Lab deadlines (ms)               | preparation 200, root 700, required 800, group 900, total 1,500, cleanup 1,000                    | `policy` in `ports.ts`                         |
| Write idle, terminal write grace | 250 ms; 100 ms                                                                                    | `policy.writeIdleMs`, `policy.terminalGraceMs` |
| Request body                     | 16,384 bytes; JSON depth 8, 256 keys, 50 array items                                              | `readJson`                                     |
| B body, enrichment body          | 524,288 bytes; 65,536 bytes                                                                       | `aggregate`, `createApplication`               |
| HTTP server                      | headers and request timeout 5,000 ms                                                              | `createApplication`                            |
| Shutdown                         | drain cutoff 1,500 ms, hard cutoff 5,000 ms                                                       | `shutdownPolicy`                               |
| Simulator latency                | slow 600 ms, fast 5 ms, timeout 1,200 ms, blocked 1,800 ms unless released                        | `createSimulator`                              |
| Lab client                       | timeout 1,500 ms for all requests of a run; at most 3 events; problem bodies 4,096 bytes          | `runQuery`                                     |
| Local fleet                      | 3 slots of 6 business, 6 cancel and 1 probe connections; 1 coordinator; 8 reserve; total 48 of 64 | `localFleetPlan`, `connectionEnvelope`         |

## Rules the lab does not follow

These are facts of the lab, not precedents. Do not copy them into packaged code.

1. **Framing and HTTP status live in the application layer.** `EventChannel` frames NDJSON itself, `OperationError` carries an HTTP status, and `CatalogQueryService` builds wire events with sequence numbers. In the packaged stack the encoder and `publicProblem` belong to presentation.
2. **Problem codes are not allowlisted.** The lab's `problem` serializes any `OperationError.code`; `QueryServer` uses a fixed list.
3. **Identity is not authentication.** The scope is a constant, announced at start as a "trusted lab identity". See [security](../engineering/security.md).
4. **Test controls share the query listener.** The `/__lab/*` routes are on the same server as the query routes. They are protected by the loopback bind and the Host allowlist, not by a separate private listener.
5. **Header names follow the specification, not the packaged server.** The lab sets `x-request-id` (a random v4 UUID) and `x-pqe-protocol-version`; `QueryServer` sets `x-pqe-request-id` (UUIDv7) and no version header.
6. **Accept negotiation is a substring test,** so a q-value of zero still matches; `QueryServer` parses q-values.
7. **The content-length pre-check uses `Number()`,** so a non-numeric header passes it; the streamed byte count still enforces the limit.
8. **Static files are read from disk on every request without a size bound.**
9. **Shutdown does not abort accepted work at once.** Section 16 step 1 says to cancel queues and abort active preparation when readiness drops; the lab only refuses new requests until the drain cutoff.
10. **The lab client is not built on `src/browser`,** so its generation and error handling are a separate implementation of the same ideas.
11. **Host-specific constants in source.** `src/catalog/infrastructure/local-postgres-target.ts` hard-codes the reference host's project path, one qualification set and that set's cluster identity. On that host the lab database resolves only when `PQE_PRO_QUALIFICATION_SET` names that set, and ambient `DATABASE_URL` or `PG*` variables are refused.
12. **Readability rules are not met** in several lab files (nested conditional expressions). Leave them as they are unless the file is in scope.

## How to change it

| Change                           | Read first                                                                       | Tests that cover it                                                         |
| -------------------------------- | -------------------------------------------------------------------------------- | --------------------------------------------------------------------------- |
| A lab route, header or status    | `app.ts`, `body.ts`, `writer.ts`                                                 | `tests/e2e/lab.spec.ts`, `tests/postgres/qualification.test.ts`             |
| Backpressure or shutdown         | `writer.ts`, `lifecycle.ts`, `policy` in `ports.ts`                              | `tests/resilience/`, `tests/fleet/`                                         |
| The lab wire or reducer          | `src/protocol/catalog.ts`, `reducer.ts`                                          | `tests/core.test.ts`, `tests/e2e/lab.spec.ts`                               |
| Simulator profiles or lab status | `simulator.ts`, `src/protocol/lab.ts`                                            | `tests/e2e/lab.spec.ts`, `tests/resilience/harness.ts`, `tests/soak/`       |
| The lab database                 | `infra/postgres-schema.sql`, `scripts/postgres.mjs`, [data model](data-model.md) | `tests/postgres/`; applying it is a migration and needs a human decision    |
| The local fleet                  | `fleet.ts`, the two `local-*` catalog files, ADRs 002 and 003                    | `tests/fleet-budget.test.ts`, `tests/fleet/`, `tests/coordinator-recovery/` |

`tests/soak/run.ts` and `tests/fleet/fleet.test.ts` hash some lab source files into their records; a change to those files changes the binding of later runs. Every file on this page is frozen source in the PRO qualification ([AGENTS.md](../../AGENTS.md), "PRO qualification").

## Specification sections

In [the design specification](../Progressive-Query-Engine-Production-Design.md): 6.1 to 6.4 (the lab's routes and headers match these), 14.9 (executed local PostgreSQL slice), 15 (HTTP batch adapter and `local_io`), 16 (shutdown), 24.3 (the four controls), 25.4 (browser, proxy and UI), 25.7 to 25.9 (local load, soak and multi-instance admission), 28 (repository layout, which still shows the lab's directories), Appendix C (the narrower local input schema).

## Known divergences and open questions

1. **The specification describes the lab's surface as the product's.** Its route `POST /api/pqe/v1/query`, its headers and the client states of section 17.2 are those of the lab; the packaged stack differs ([protocol and clients](protocol-and-clients.md#known-divergences)).
2. **Two catalog contracts share one query identifier.** The lab's `querySchema` (page size 18, sort `newest`, group `delivery`) and the registered contract both name `products.list.v1` ([Catalog](catalog.md)).
3. **Duplicated vocabulary.** `failureSchema`, `summarySchema` and `summarize` exist in both `src/protocol/catalog.ts` and the packaged protocol, with different bounds and signatures; other duplicate names are listed under [known tensions](README.md#known-tensions).
4. **Fleet code lives in Catalog infrastructure** although it serves engine admission (see [Catalog](catalog.md)).
5. Open question for the owner: whether to retire the lab and its pipeline stages, or to move the lab engine out of `src/execution` and `src/catalog` into a directory the name guard covers.
