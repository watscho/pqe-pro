# Catalog

Catalog is the bounded context that decides which products a caller may see, what a price means and whether a delivery destination is authorized. This page describes the code under `src/catalog/`. Read it before you change a product, review or delivery field, the catalog authorization rule, its SQL or its pagination. The surrounding contexts are on the [context map](README.md); terms that are not explained here are in the [glossary](glossary.md).

## Purpose and scope

Catalog owns:

- the value rules of a product, a review summary and a delivery quote (money, currency, identifiers, text bounds);
- authorization of a request: the caller's membership, the delivery context and, for an enrichment request (groups for identifiers the client already holds, without a root read), the visibility of every requested product;
- the root read (one sorted page of products) and the two optional groups, `reviews` and `delivery`;
- the keyset cursor position and what a cursor is bound to;
- the translation between the delivery provider's wire names and the catalog's own delivery value.

Catalog does not own deadlines, admission, publication order, event framing, cancellation or resource leases. Those belong to [Query Execution](query-execution.md). It does not verify identity, sign cursors or run SQL in the registered path: it receives a verified identity, a `CursorCodec` and a `context.call` function from the engine.

## Where the code is

`src/catalog/` has `domain/`, `application/` and `infrastructure/` layers and no presentation layer. It holds two implementations of a query that both carry the identifier `products.list.v1`. They do not share a request schema, an engine, a composition root or a database. Know which one you are in before you edit.

| Aspect               | Registered reference query                                                           | Historical lab slice                                                                              |
| -------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| What it is           | The catalog as a consumer of the generic engine; part of the PRO reference runtime   | The first hand-written vertical slice, kept for the browser lab and the lab test suites           |
| Entry point          | `defineCatalogQuery` in `application/registered-query.ts`                            | `CatalogQueryService` in `application/query-service.ts`                                           |
| Composition root     | `createReferenceRuntime` in `src/reference/runtime.ts`                               | `createApplication` in `src/server/app.ts`, with the factories in `src/server/catalog-runtime.ts` |
| Request input        | `registeredCatalogInput`: page size 1 to 50, sort `newest` or `priceAsc`, cursor     | `querySchema`: page size fixed at 18, sort `newest` only, no cursor                               |
| Optional groups      | `reviews` and `delivery`                                                             | `delivery` only                                                                                   |
| Identity             | Verified by the engine; the `catalog` claim is projected to `catalogIdentityContext` | A fixed `TrustedScope` chosen by the composition root (`labScopeA` by default)                    |
| Database             | Schemas `catalog.*`, read through the engine's `PostgresSource`                      | Schema `pqe.*` in `infra/postgres-schema.sql`, read through `PostgresExecutor`                    |
| Delivery             | Engine `HttpSource` with `catalogDeliveryCodec`, calling the delivery provider       | `HttpDelivery`, calling the simulator in `src/server/simulator.ts` on a loopback port             |
| In the package build | Yes, through `src/reference/main.ts`                                                 | No: unreachable from the package entries; see the note below                                      |

`scripts/build-library.mjs` fails the package build with `LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH` when a file whose path matches its pattern enters the graph: in this directory `lab-identities`, `fixture-catalog`, `http-delivery` and the `local-postgres*` and `local-fleet*` files. `application/query-service.ts`, `application/ports.ts`, `postgres-executor.ts`, `postgres-catalog.ts`, `postgres-cancel.ts` and `postgres-config.ts` are not in the pattern; they stay out of the package only because no package entry imports them.

The database objects of both generations are described in the [data model](data-model.md). The lab HTTP server and browser client are described in [the legacy lab page](legacy-lab.md).

### Files of the registered reference query

| File                               | Role                                                                                    |
| ---------------------------------- | --------------------------------------------------------------------------------------- |
| `domain/public-query.ts`           | Browser-safe input schema, `reviewValue`, and the group schemas                         |
| `domain/registered-model.ts`       | Identity context, authorization output, cursor shape, and the row schemas of the SQL    |
| `application/public-contract.ts`   | `catalogContract`: identifier, input, base item and groups, built with `defineContract` |
| `application/registered-query.ts`  | `defineCatalogQuery`: authorization, root loader, `reviews` loader, `delivery` loader   |
| `infrastructure/registered-sql.ts` | `catalogSqlVariants`: the four fixed SQL statements with parameter, row and size bounds |
| `infrastructure/delivery-codec.ts` | `catalogDeliveryCodec`: provider wire names in and out; the only place they appear      |

### Files of the historical lab slice

| File                                      | Role                                                                                              |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `domain/lab-identities.ts`                | Two fixed lab tenants, `labScopeA` and `labScopeB`                                                |
| `application/ports.ts`                    | Ports `CatalogRepository` and `DeliveryProvider`                                                  |
| `application/query-service.ts`            | `CatalogQueryService`: `start` (progressive stream) and `enrich` (delivery for known identifiers) |
| `infrastructure/fixture-catalog.ts`       | `FixtureCatalog`: in-memory repository with 18 fixed chairs                                       |
| `infrastructure/postgres-catalog.ts`      | `PostgresCatalog`: repository over the lab schema                                                 |
| `infrastructure/postgres-executor.ts`     | `PostgresExecutor`: pool, read-only transaction, cancellation, debt and reconciliation            |
| `infrastructure/postgres-cancel.ts`       | Reads the backend key of a `pg` client and sends a PostgreSQL CancelRequest                       |
| `infrastructure/postgres-config.ts`       | Reader configuration schema and loader                                                            |
| `infrastructure/local-postgres-target.ts` | Chooses the local database directory and guards its path                                          |
| `infrastructure/http-delivery.ts`         | `HttpDelivery`: loopback-only client of the delivery simulator                                    |

### Files used by both

`domain/public-model.ts` defines the product, money, currency and delivery schemas. `domain/model.ts` re-exports them and adds the lab request schemas, but the registered path also imports from it: `authorizationSchema` is the base of `catalogAuthorization`, and `entityIdSchema` is used by the SQL variants and the codec. A change to either file affects both generations.

### Fleet code that lives here but serves Query Execution

`infrastructure/local-postgres-fleet.ts` (`LocalPostgresFleet`, a file journal of generation reservations) and `infrastructure/local-fleet-ownership.ts` (`LocalFleetOwnership`, single-coordinator fencing) contain no catalog rule. They implement the lab's single-host fleet admission on top of the schemas in `src/execution/domain/fleet.ts`, and only `tests/fleet/` and `tests/coordinator-recovery/` use them. They sit here because specification section 25.9 gives journal persistence and database observation to "Catalog infrastructure" while the reservation invariants stay in Query Execution's domain schemas; they are Query Execution concerns all the same. The reference runtime uses the durable control plane instead, described in [coordination](coordination.md); the lab mechanism is described in [the legacy lab page](legacy-lab.md) and in ADRs [002](../adr/002-local-fleet-reservations.md) and [003](../adr/003-coordinator-crash-recovery.md).

## Language

| Term                   | Meaning                                                                                                     | Defined in                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Product                | The root item: `id`, `name`, `priceMinor`, `currency`, `imageUrl`                                           | `productSchema`, `domain/public-model.ts`                |
| Minor units            | Money as a whole number of the smallest currency unit, carried as a decimal string                          | `moneySchema`, `domain/public-model.ts`                  |
| Review value           | `rating` and `reviewCount` of one product                                                                   | `reviewValue`, `domain/public-query.ts`                  |
| Delivery               | `estimatedDays`, `feeMinor` and the fee's `currency`                                                        | `deliverySchema`, `domain/public-model.ts`               |
| Delivery context       | A destination the caller owns: `contextId`, `contextVersion`, `providerDestinationToken`. Server-only       | `authorizationSchema`, `domain/model.ts`                 |
| Authorization snapshot | The validated, frozen result of authorization that loaders receive as `context.authorized`                  | `catalogAuthorization`, `domain/registered-model.ts`     |
| Membership             | The row that proves a principal belongs to a tenant, with its `scope_version`                               | `catalogMembershipRows`, `domain/registered-model.ts`    |
| Auth scope version     | A version string in the identity; authorization fails when it differs from the membership row               | `authorize` in `application/registered-query.ts`         |
| Trusted scope          | Lab only: tenant, principal, price list and currency supplied by the server, never by a request header      | `trustedScopeSchema`, `domain/model.ts`                  |
| Cursor                 | Keyset position `{ id, key }`; `key` is the creation time in microseconds or the price, as a decimal string | `catalogCursor`, `domain/registered-model.ts`            |
| SQL variant            | A named, fixed SQL statement with a parameter schema, a row schema and row and byte limits                  | `catalogSqlVariants`, `infrastructure/registered-sql.ts` |
| Provider wire          | The delivery provider's field names (`product_ids`, `quotes`, `fee_minor`, ...)                             | `infrastructure/delivery-codec.ts`                       |

## Model and contract rules

Catalog is a read model. It has value objects and no aggregate with a lifecycle; the only stateful objects in the directory are the lab adapters and the fleet journal.

- **Money.** `priceMinor` and `feeMinor` are strings that match a non-negative decimal integer without leading zeros and do not exceed 9223372036854775807. They are never JavaScript numbers. The SQL casts `price_minor` to text, and the cursor key stays a string, so values above 2^53 survive unchanged. Money always travels with its currency; `currencySchema` accepts only `GEL`, for products and for delivery fees, and the registered identity context and authorization output fix the currency to the literal `GEL` as well. The cross-field rules of Appendix C.2 (product currency matches the trusted scope, fee currency matches the product's) therefore hold by construction; no code compares two currencies.
- **Identifiers.** A product identifier is a lowercase canonical UUID string (`entityIdSchema`).
- **Text.** A product name is 1 to 256 UTF-8 bytes without ASCII control characters. `imageUrl` is `z.null()` in `productSchema`, so it is `null` in both generations and a non-null value from the lab table fails validation.
- **Ratings.** `rating` is a number from 0 to 5 or `null`, and `reviewCount` is a non-negative integer. `reviewCount` is 0 exactly when `rating` is `null`. The SQL returns the rating as text and the loader converts it with `Number`.
- **Duplicate identifiers.** Loaders call `exactIds` on the rows before they build a `Map`, so a duplicate fails the whole batch instead of being overwritten. The engine repeats the check on what a loader returns and requires a group batch to match the requested identifiers exactly.
- **Sorting and pagination.** Order and page membership are fixed by the root SQL before anything is published: `newest` orders by `created_us` descending then `id` descending, `priceAsc` by `price_minor` ascending then `id` ascending. The statement reads one row more than the page size to compute `has_next` and returns at most the page size. A group can never add, remove or reorder products.
- **Missing data.** Nothing missing is turned into a value. A product without a review row gets the cell outcome `unavailable` with reason `not_found`, not a zero rating. A delivery that fails, times out or is skipped becomes an `error` or `skipped` cell, never a free delivery. In the lab slice a delivery group that never produced a patch is closed by `pendingResolution` in the `complete` event.
- **Authorization snapshot.** The delivery context is non-null exactly when the `delivery` group was requested, and `authorize` refuses with `FORBIDDEN` unless the stored `contextId` equals the requested one. In the lab slice `freezeAuthorization` applies the same rule to the repository's output. The snapshot is frozen and limited to 4096 bytes. The destination token is not part of any public schema or of the cursor payload; `tests/pro/domains.test.ts` searches the serialized events for it.

## Invariants

| #   | Statement                                                                                                                                       | Enforced in                                                                   | Covered by                                                                             |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| 1   | Authorization needs exactly one membership row whose `scope_version` equals the identity's; otherwise `FORBIDDEN`                               | `authorize` in `application/registered-query.ts`; variant `catalog.authorize` | `tests/pro/domains.test.ts` (stale scope version)                                      |
| 2   | Requesting `delivery` needs a `deliveryContextId` that resolves to the caller's own context with a version and a token; otherwise `FORBIDDEN`   | `authorize` in `application/registered-query.ts`                              | `tests/pro/domains.test.ts` (accepted path only; no test asserts the refusal)          |
| 3   | An enrichment request is authorized only if every requested identifier is a visible product                                                     | variant `catalog.authorize` (count equals cardinality)                        | `tests/pro/domains.test.ts` (unknown identifier)                                       |
| 4   | A cursor opens only under the binding it was sealed with: contract, tenant, principal, auth scope version, category, sort, price list, currency | `root.load` in `application/registered-query.ts`                              | `tests/pro/catalog-pagination.ts`; codec in `tests/pro-identity-cursor.test.ts`        |
| 5   | All root rows agree on `has_next`; a cursor is sealed only when a next page exists; keys keep their exact decimal value                         | `root.load`; `pageParameters` in `infrastructure/registered-sql.ts`           | `tests/pro/catalog-pagination.ts` (ties across page boundaries, 64-bit keys)           |
| 6   | Root identifiers are unique and valid                                                                                                           | `exactIds` in `root.load`, repeated by the engine                             | `tests/pro/catalog-pagination.ts`                                                      |
| 7   | Review rows are unique and are a subset of the requested identifiers                                                                            | `reviews.load` in `application/registered-query.ts`                           | No direct test found                                                                   |
| 8   | The delivery loader uses only the frozen delivery context, never the raw `deliveryContextId`                                                    | `delivery.load` in `application/registered-query.ts`                          | `tests/pro/domains.test.ts` (accepted path only)                                       |
| 9   | Provider quotes are unique per product and are translated into catalog names before any other code sees them                                    | `catalogDeliveryCodec.decode`                                                 | `tests/pro/provider.test.ts`                                                           |
| 10  | Lab: the root page has unique identifiers, at most the requested size and items of at most 1024 bytes; otherwise no `initial` is sent           | `pageSchema`; `CatalogQueryService.start`                                     | `tests/core.test.ts` ("duplicate root IDs fail before initial or delivery I/O")        |
| 11  | Lab: the authorization result matches the request, is frozen and is at most 4096 bytes                                                          | `freezeAuthorization`; `CatalogQueryService`                                  | `tests/core.test.ts` ("invalid authorization output is rejected ...")                  |
| 12  | Lab: a delivery batch must match the page identifiers exactly, or every cell becomes `INVALID_RESULT`                                           | `validateBatch` in `src/protocol/catalog.ts`; `CatalogQueryService.loadGroup` | `tests/core.test.ts` ("invalid batch produces no patch ...")                           |
| 13  | Lab: a cancelled request is reported as cancelled, never as a partial result                                                                    | `CatalogQueryService.start` and `enrich`                                      | `tests/core.test.ts` ("early iterator return cancels the independently running group") |
| 14  | Lab: a PostgreSQL read whose connection broke keeps its lease as debt until `pg_stat_activity` shows the backend is gone                        | `PostgresExecutor.read`, `confirmSettlement`, `reconcile`                     | `tests/postgres/qualification.test.ts`; `tests/resilience/resilience.test.ts`          |

Invariants 1 to 9 are exercised only by the PRO suites, which need a running stand; no test in the fast suite imports the registered query. See the [suite reference](../engineering/testing.md) before running any of them.

## Ports and adapters

| Port                                    | Defined in                          | Implemented by                                                                  |
| --------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------- |
| `context.call(source, command, schema)` | Engine (`defineQuery` task context) | `PostgresSource` for the SQL variants; `HttpSource` with `catalogDeliveryCodec` |
| `CursorCodec<CatalogCursor>`            | `src/shared/application/cursor.ts`  | `signedCursor` in `src/shared/infrastructure/signed-cursor.ts`                  |
| HTTP source codec (`encode`, `decode`)  | `HttpSource` constructor            | `catalogDeliveryCodec`                                                          |
| `CatalogRepository` (lab)               | `application/ports.ts`              | `FixtureCatalog`, `PostgresCatalog`                                             |
| `DeliveryProvider` (lab)                | `application/ports.ts`              | `HttpDelivery`                                                                  |

The codec is an anti-corruption layer: the provider described in [the delivery provider page](delivery-provider.md) speaks `product_ids`, `destination_token`, `context_version` and `quotes`, and none of those names exists outside `infrastructure/delivery-codec.ts`.

The registered SQL contains no tenant predicate. Tenant isolation comes from row-level security: the engine's `PostgresSource` sets `pqe.tenant_id` for the transaction and the policies in the reference schema filter on it. The rules for this are in [the security page](../engineering/security.md).

## Dependencies

- `domain/` imports only `zod`. `scripts/check-architecture.mjs` rejects a Node built-in, React, application, infrastructure, presentation, server, web or protocol import from a domain file; the `no-restricted-imports` rule for `src/**/domain/**` in `eslint.config.mjs` repeats most of that. Other third-party packages are kept out by convention.
- `application/` imports the engine's application and domain modules, `src/shared/application/cursor.ts` and `src/protocol/`. It may not import infrastructure, presentation, server, web, Node built-ins or React. Enforced by `scripts/check-architecture.mjs`, and in part by the matching ESLint rule.
- `infrastructure/` imports `pg`, Node built-ins, the engine's ports and domain helpers, `src/shared/application/bounded-json.ts` and, as a type, `SqlVariant` from the engine's PostgreSQL adapter. No tool restricts this layer; it is a convention that it imports no presentation code.
- Nothing under `src/execution/` may import Catalog. Enforced by `scripts/check-architecture.mjs`.
- Catalog and [Work Items](work-items.md) do not import each other. Convention only; no tool checks it.
- Importers: `src/reference/runtime.ts` and `src/reference/presentation/reference-app.tsx` (registered); `src/server/`, `src/web/`, `src/protocol/catalog.ts` and the scripts `scripts/postgres.mjs`, `scripts/dev.mjs`, `scripts/check-postgres.mjs` (lab).

## Bounds, deadlines, cancellation and ownership

Registered query. Timing and cancellation are enforced by the engine; Catalog only declares the numbers.

| Bound                                          | Value                                                         | Set by                                              |
| ---------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------- |
| Execution policy                               | `referencePolicy` (see [Query Execution](query-execution.md)) | `policy` in `defineCatalogQuery`                    |
| Root timeout                                   | 700 ms                                                        | `root.timeoutMs`                                    |
| Group timeout, `reviews` and `delivery`        | 900 ms each                                                   | `groups.*.timeoutMs`                                |
| Business calls                                 | 1 for authorization, 1 for the root, 1 per group              | `authorizationMaxBusinessCalls`, `maxBusinessCalls` |
| Page size and group batch                      | 1 to 50, default 18; batch 50                                 | `registeredCatalogInput`; `maxBatchSize`            |
| SQL result, `catalog.authorize`                | 1 row, 4096 bytes                                             | `catalogSqlVariants`                                |
| SQL result, root and `catalog.reviews`         | 50 rows, 65,536 bytes                                         | `catalogSqlVariants`                                |
| Authorization snapshot, base item, group value | 4096, 1024 and 768 bytes                                      | `referenceLimits`, applied by `defineContract`      |
| Cursor and `deliveryContextId` input           | 2048 and 128 characters                                       | `registeredCatalogInput`                            |

Lab slice. The slice owns its resources itself.

| Bound                                     | Value                                                                              | Set by                                                         |
| ----------------------------------------- | ---------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Preparation, root, required, group, total | 200, 700, 800, 900 and 1500 ms                                                     | `policy` in `src/execution/application/ports.ts`               |
| Group start reserve                       | A group starts only if 73,728 bytes remain free in the 131,072-byte event buffer   | `CatalogQueryService.start`                                    |
| Source gates                              | Catalog 20, delivery 16                                                            | `createBudgets` in `src/execution/infrastructure/resources.ts` |
| PostgreSQL pool                           | 20 connections by default; connect 250 ms; statement 1500 ms; client query 2000 ms | `PostgresExecutor` constructor                                 |
| Business statement timeout                | The smaller of 1480 ms and the remaining budget minus 20 ms                        | `PostgresExecutor.read`                                        |
| Settlement probe                          | Separate pool of 1; 10 attempts 50 ms apart; reconciliation budget 2000 ms         | `PostgresExecutor.confirmSettlement`, `reconcileDebts`         |
| Cancel transport                          | 250 ms socket timer                                                                | `sendCancel` in `infrastructure/postgres-cancel.ts`            |
| Delivery response                         | 131,072 bytes; JSON depth 12, 4096 keys, 100 array items; redirects are an error   | `HttpDelivery.batch`                                           |

`PostgresExecutor.read` takes one lease per read and releases it in `finally`, except when the connection broke: then the lease becomes debt and is released only when a probe of `pg_stat_activity` shows the backend is gone. While any debt remains the executor is unhealthy and refuses new reads with `OVERLOADED`; the owner calls `reconcile` to probe again. An abort sends a CancelRequest and still waits for the original statement to settle. `HttpDelivery` releases its lease after the response body is fully read or its reader is cancelled, and counts a dispatched but unread call as `unknownRemoteOutcomes`. The general rules are in [resource ownership](../engineering/resource-ownership.md).

## How to change it

| Change                                    | Read first                                                                                                                                                        | Tests that cover it                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A field of a product or a delivery quote  | `domain/public-model.ts`, then both generations: `registered-sql.ts`, `delivery-codec.ts`, `postgres-catalog.ts`, `fixture-catalog.ts`, `src/protocol/catalog.ts` | `tests/core.test.ts`, `tests/pro/domains.test.ts`                             |
| A sort order or the cursor                | `domain/public-query.ts`, `domain/registered-model.ts`, `root.load`, `rootSql` in `registered-sql.ts`                                                             | `tests/pro/catalog-pagination.ts`, run by `tests/pro/domains.test.ts`         |
| A new optional group                      | `catalogGroupSchemas`, `defineCatalogQuery`, a new SQL variant or source; the contract allows at most four groups                                                 | `tests/pro/domains.test.ts`, `tests/pro/feature-containment.test.ts`          |
| The authorization rule                    | `authorize`, variant `catalog.authorize`, the reference schema in the [data model](data-model.md)                                                                 | `tests/pro/domains.test.ts`                                                   |
| The provider wire                         | `infrastructure/delivery-codec.ts` and [the delivery provider page](delivery-provider.md)                                                                         | `tests/pro/provider.test.ts`, `tests/pro/provider-cancellation.test.ts`       |
| Lab transaction, timeout or debt handling | `infrastructure/postgres-executor.ts`, [ADR 001](../adr/001-local-postgres-adapter.md)                                                                            | `tests/postgres/qualification.test.ts`, `tests/resilience/resilience.test.ts` |

Every file under `src/` is frozen source during a qualification; read [the qualification process](../qualification/process.md) before editing while a candidate is frozen. The PRO, PostgreSQL, resilience, fleet and recovery suites start services and are run only in an agreed testing stage.

## Specification sections

In `docs/Progressive-Query-Engine-Production-Design.md`: [section 4](../Progressive-Query-Engine-Production-Design.md#section-4) (root and groups, invariants, values), [section 5](../Progressive-Query-Engine-Production-Design.md#section-5) (bounded contexts), [section 6](../Progressive-Query-Engine-Production-Design.md#section-6) (request and input limits), [section 13](../Progressive-Query-Engine-Production-Design.md#section-13) (error codes), [section 14](../Progressive-Query-Engine-Production-Design.md#section-14) (PostgreSQL adapter, reference read model, reviews batch, the local slice and its debt recovery), [section 15](../Progressive-Query-Engine-Production-Design.md#section-15) (HTTP batch adapter), [section 18](../Progressive-Query-Engine-Production-Design.md#section-18) (keyset cursor), [section 20](../Progressive-Query-Engine-Production-Design.md#section-20) (security and multi-tenancy) and [Appendix C](../Progressive-Query-Engine-Production-Design.md#appendix-c) (request schema and output rules).

## Known divergences and open questions

Each item was checked in the code and in the specification. The code is what runs; none of these is decided here.

1. **Page size is not part of the cursor binding.** Section 18.1 says the page size is bound and that changing it restarts pagination. The binding built in `root.load` omits `pageSize`, and `CursorCodec` has no other binding input, so a cursor sealed for one page size opens for another.
2. **A missing review row.** Section 14.6 joins reviews to accessible products and says that, in the reference fixture, an accessible product without a statistics row is `INVALID_RESULT`; only an inaccessible product is `not_found`. The variant `catalog.reviews` reads the reviews table alone, and `reviews.load` answers `unavailable` with `not_found` for every identifier without a row, so the two cases are not distinguished.
3. **Reference read model.** Section 14.5 describes a table with price list, category, a `published` flag and a timestamp key, queried with explicit tenant, price list, category and currency predicates and with a separate statement for the first page. The registered variants read `catalog.products` keyed by `created_us`, use one statement for first and later pages, and have no such predicates: `categoryId` is validated as the literal `chairs` and never reaches the SQL, and tenant scoping relies on row-level security. The lab schema and SQL in `infrastructure/postgres-catalog.ts` follow the specification's shape more closely, with a fixed page of 18 and no cursor.
4. **Input limits.** Section 6.2 and the note under Appendix C.1 require string limits in UTF-8 bytes and rejection of control characters. In `registeredCatalogInput`, `cursor` and `deliveryContextId` are limited in characters and control characters are not rejected. The cursor is still restricted to an ASCII alphabet by `signedCursor`, and the whole input is limited to 16,384 bytes by the engine. The lab schema does count bytes and reject control characters.
5. **Delivery without a context.** Appendix C.1 makes a `delivery` request without `deliveryContextId` a schema error. The lab slice answers `INVALID_REQUEST`; the registered query answers `FORBIDDEN` from `authorize`.
6. **Lab delivery adapter.** Section 15.2 says to build destination and version from the authorized context; `HttpDelivery` sends the destination token without the context version. Section 15.1 says to declare `cancellation=local_abort`; `HttpDelivery` declares only `capacityScope`, and the string `local_abort` occurs nowhere under `src/`.
7. **Layering in the lab slice.** `CatalogQueryService` is application code that builds wire events and raises `OperationError` with HTTP status numbers. The architecture checker allows application code to import `src/protocol/`, so nothing flags it. The registered path keeps status mapping in the engine's presentation layer.
8. **Things in `domain/` that are not domain rules.** `domain/registered-model.ts` holds SQL row shapes with column names, and `domain/lab-identities.ts` holds lab fixtures. `infrastructure/local-postgres-target.ts` hard-codes one host's project path, one qualification set name and one cluster identifier.
9. **Untested error paths.** No test names `INVALID_REVIEW_BATCH`, `INVALID_PAGINATION` or `MISSING_DELIVERY_AUTHORIZATION`. All three are plain errors, not `QueryRejection`, so the engine chooses the public code: a plain error in a group loader turns every cell of that group into `error` with `INVALID_RESULT` (`failureFor` in `src/execution/application/execution-owner.ts`).
10. **Output bounds.** Appendix C.2 bounds `reviewCount` to 0..2147483647 and allows an HTTPS `imageUrl`. `reviewValue` sets no upper bound on `reviewCount` (the reference table's `integer` column bounds it in practice), and `productSchema` allows only `null` for `imageUrl`.
