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

The reference runtime registers `products.list.v1` through `defineCatalogQuery`. The [delivery comparison](delivery-comparison.md) uses the same engine and public schemas with a restricted input, fixed test identity and local test sources. The [data model](data-model.md) describes the two database schemas.

### Files of the registered reference query

| File                               | Role                                                                                                |
| ---------------------------------- | --------------------------------------------------------------------------------------------------- |
| `domain/public-query.ts`           | Browser-safe input schema, `reviewValue`, and the group schemas                                     |
| `domain/registered-model.ts`       | Identity context, authorization output and cursor shape                                             |
| `application/public-contract.ts`   | `catalogContract`: identifier, input, base item and groups, built with `defineContract`             |
| `application/registered-query.ts`  | `defineCatalogQuery`: authorization, root loader, `reviews` loader, `delivery` loader               |
| `application/source-rows.ts`       | What the sources return: the row schemas of the SQL, with its column names, and the delivery result |
| `infrastructure/registered-sql.ts` | `catalogSqlVariants`: the four fixed SQL statements with parameter, row and size bounds             |
| `infrastructure/delivery-codec.ts` | `catalogDeliveryCodec`: provider wire names in and out; the only place they appear                  |
| `domain/authorization.ts`          | Server-only delivery authorization schema shared with the test fixtures                             |
| `domain/public-model.ts`           | Product, delivery, identifier and money schemas                                                     |

## Language

| Term                   | Meaning                                                                                                     | Defined in                                               |
| ---------------------- | ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| Product                | The root item: `id`, `name`, `priceMinor`, `currency`, `imageUrl`                                           | `productSchema`, `domain/public-model.ts`                |
| Minor units            | Money as a whole number of the smallest currency unit, carried as a decimal string                          | `moneySchema`, `domain/public-model.ts`                  |
| Review value           | `rating` and `reviewCount` of one product                                                                   | `reviewValue`, `domain/public-query.ts`                  |
| Delivery               | `estimatedDays`, `feeMinor` and the fee's `currency`                                                        | `deliverySchema`, `domain/public-model.ts`               |
| Delivery context       | A destination the caller owns: `contextId`, `contextVersion`, `providerDestinationToken`. Server-only       | `authorizationSchema`, `domain/authorization.ts`         |
| Authorization snapshot | The validated, frozen result of authorization that loaders receive as `context.authorized`                  | `catalogAuthorization`, `domain/registered-model.ts`     |
| Membership             | The row that proves a principal belongs to a tenant, with its `scope_version`                               | `catalogMembershipRows`, `application/source-rows.ts`    |
| Auth scope version     | A version string in the identity; authorization fails when it differs from the membership row               | `authorize` in `application/registered-query.ts`         |
| Cursor                 | Keyset position `{ id, key }`; `key` is the creation time in microseconds or the price, as a decimal string | `catalogCursor`, `domain/registered-model.ts`            |
| SQL variant            | A named, fixed SQL statement with a parameter schema, a row schema and row and byte limits                  | `catalogSqlVariants`, `infrastructure/registered-sql.ts` |
| Provider wire          | The delivery provider's field names (`product_ids`, `quotes`, `fee_minor`, ...)                             | `infrastructure/delivery-codec.ts`                       |

## Model and contract rules

Catalog is a read model. The registered query holds no pool, lease or journal.

- **Money.** `priceMinor` and `feeMinor` are strings that match a non-negative decimal integer without leading zeros and do not exceed 9223372036854775807. They are never JavaScript numbers. The SQL casts `price_minor` to text, and the cursor key stays a string, so values above 2^53 survive unchanged. Money always travels with its currency; `currencySchema` accepts only `GEL`, for products and for delivery fees, and the registered identity context and authorization output fix the currency to the literal `GEL` as well. The cross-field rules of Appendix C.2 (product currency matches the trusted scope, fee currency matches the product's) therefore hold by construction; no code compares two currencies.
- **Identifiers.** A product identifier is a lowercase canonical UUID string (`entityIdSchema`).
- **Text.** A product name is 1 to 256 UTF-8 bytes without ASCII control characters.
- **Image URL.** Every product carries `imageUrl`. The value is either `null` or an absolute HTTPS URL of at most 512 UTF-8 bytes. The reference catalog allows only `images.pqe.example` with the default HTTPS port. The shared schema checks the original authority and rejects user information, whitespace, controls, backslashes and unpaired surrogates. It preserves the exact validated string. Invalid data in any row prevents publication of the entire initial page.
- **Image delivery.** The reference UI and the delivery comparison treat the URL as data. Neither fetches an image. The example host is a placeholder for a public image origin. Keep private or signed URLs out of this field.
- **Ratings.** `rating` is a number from 0 to 5 or `null`, and `reviewCount` is a non-negative integer. `reviewCount` is 0 exactly when `rating` is `null`. The SQL returns the rating as text and the loader converts it with `Number`.
- **Duplicate identifiers.** Loaders call `exactIds` on the rows before they build a `Map`, so a duplicate fails the whole batch instead of being overwritten. The engine repeats the check on what a loader returns and requires a group batch to match the requested identifiers exactly.
- **Sorting and pagination.** Order and page membership are fixed by the root SQL before anything is published: `newest` orders by `created_us` descending then `id` descending, `priceAsc` by `price_minor` ascending then `id` ascending. The statement reads one row more than the page size to compute `has_next` and returns at most the page size. A group can never add, remove or reorder products.
- **Missing data.** Nothing missing is turned into a value. A product without a review row gets the cell outcome `unavailable` with reason `not_found`, not a zero rating. A delivery that fails, times out or is skipped becomes an `error` or `skipped` cell, never a free delivery.
- **Authorization snapshot.** The delivery context is non-null exactly when the `delivery` group was requested, and `authorize` refuses with `FORBIDDEN` unless the stored `contextId` equals the requested one. The snapshot is frozen and limited to 4096 bytes. The destination token is not part of any public schema or of the cursor payload; `tests/pro/domains.test.ts` searches the serialized events for it.

## Invariants

| #   | Statement                                                                                                                                | Enforced in                                                                   | Covered by                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| 1   | Authorization needs exactly one membership row whose `scope_version` equals the identity's; otherwise `FORBIDDEN`                        | `authorize` in `application/registered-query.ts`; variant `catalog.authorize` | `tests/pro/domains.test.ts` (stale scope version)                            |
| 2   | A missing delivery context ID gives `INVALID_REQUEST` when delivery is requested. A context outside the caller's scope gives `FORBIDDEN` | `authorize` in `application/registered-query.ts`                              | `tests/pro/domains.test.ts` (missing and foreign contexts)                   |
| 3   | An enrichment request is authorized only if every requested identifier is a visible product                                              | variant `catalog.authorize` (count equals cardinality)                        | `tests/pro/domains.test.ts` (unknown identifier)                             |
| 4   | A cursor binds the contract, tenant, principal, scope version, category, sort, price list, currency and page size                        | `root.load` in `application/registered-query.ts`                              | `tests/pro/catalog-pagination.ts` and `tests/pro/domains.test.ts`            |
| 5   | All root rows agree on `has_next`; a cursor is sealed only when a next page exists; keys keep their exact decimal value                  | `root.load`; `pageParameters` in `infrastructure/registered-sql.ts`           | `tests/pro/catalog-pagination.ts` (ties across page boundaries, 64-bit keys) |
| 6   | Root identifiers are unique and valid                                                                                                    | `exactIds` in `root.load`, repeated by the engine                             | `tests/pro/catalog-pagination.ts`                                            |
| 7   | Review rows are unique and are a subset of the requested identifiers                                                                     | `reviews.load` in `application/registered-query.ts`                           | No direct test found                                                         |
| 8   | The delivery loader uses only the frozen delivery context, never the raw `deliveryContextId`                                             | `delivery.load` in `application/registered-query.ts`                          | `tests/pro/domains.test.ts` (accepted path only)                             |
| 9   | Provider quotes are unique per product and are translated into catalog names before any other code sees them                             | `catalogDeliveryCodec.decode`                                                 | `tests/pro/provider.test.ts`                                                 |

The [coordination and domains CI job](../engineering/continuous-integration.md) runs `tests/pro/domains.test.ts` against disposable PostgreSQL 17 and 18 profiles. Both sort orders return the [fixture image metadata](data-model.md#the-source-database) for the authorized tenant. The fast cursor tests exercise the shared codec.

## Ports and adapters

| Port                                    | Defined in                          | Implemented by                                                                  |
| --------------------------------------- | ----------------------------------- | ------------------------------------------------------------------------------- |
| `context.call(source, command, schema)` | Engine (`defineQuery` task context) | `PostgresSource` for the SQL variants; `HttpSource` with `catalogDeliveryCodec` |
| `CursorCodec<CatalogCursor>`            | `src/shared/application/cursor.ts`  | `signedCursor` in `src/reference/infrastructure/signed-cursor.ts`               |
| HTTP source codec (`encode`, `decode`)  | `HttpSource` constructor            | `catalogDeliveryCodec`                                                          |

The codec is an anti-corruption layer: the provider described in [the delivery provider page](delivery-provider.md) speaks `product_ids`, `destination_token`, `context_version` and `quotes`, and none of those names exists outside `infrastructure/delivery-codec.ts`.

Every registered Catalog statement filters by the tenant ID from the verified identity. `PostgresSource` also sets `pqe.tenant_id` for the transaction so the reference schema can enforce row-level security. `tests/pro/domains.test.ts` checks the SQL predicates separately by varying the bound tenant while holding the transaction scope fixed. See [the security rules](../engineering/security.md).

## Dependencies

- `domain/` imports `zod` and domain text validators. `scripts/check-architecture.mjs` rejects a Node built-in, React, application, infrastructure, presentation, server, web or protocol import from a domain file; the `no-restricted-imports` rule for `src/**/domain/**` in `eslint.config.mjs` repeats most of that. Other third-party packages are kept out by convention.
- `application/` imports the engine's application and domain modules, `src/shared/application/cursor.ts` and `src/protocol/`. It may not import infrastructure, presentation, server, web, Node built-ins or React. Enforced by `scripts/check-architecture.mjs`, and in part by the matching ESLint rule.
- `infrastructure/` uses the engine's domain helpers and its port `SqlVariant`. It may not import the engine's adapters. Enforced by the same script.
- Nothing under `src/execution/` may import Catalog. Enforced by `scripts/check-architecture.mjs`.
- Catalog and [Work Items](work-items.md) do not import each other. Enforced by the same script.
- The reference runtime, its UI and the delivery tests consume Catalog contracts.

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

## How to change it

| Change                                    | Read first                                                                                                                          | Tests that cover it                                                           |
| ----------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| A field of a product or a delivery quote  | `domain/public-model.ts`, `registered-sql.ts`, `delivery-codec.ts` and the [comparison fixtures](delivery-comparison.md)            | `tests/core.test.ts`, `tests/pro/domains.test.ts`                             |
| A sort order or the cursor                | `domain/public-query.ts`, `domain/registered-model.ts`, `application/source-rows.ts`, `root.load`, `rootSql` in `registered-sql.ts` | `tests/pro/catalog-pagination.ts`, run by `tests/pro/domains.test.ts`         |
| A new optional group                      | `catalogGroupSchemas`, `defineCatalogQuery`, a new SQL variant or source; the contract allows at most four groups                   | `tests/pro/domains.test.ts`, `tests/pro/feature-containment.test.ts`          |
| The authorization rule                    | `authorize`, variant `catalog.authorize`, the reference schema in the [data model](data-model.md)                                   | `tests/pro/domains.test.ts`                                                   |
| The provider wire                         | `infrastructure/delivery-codec.ts` and [the delivery provider page](delivery-provider.md)                                           | `tests/pro/provider.test.ts`, `tests/pro/provider-cancellation.test.ts`       |
| Local transaction and settlement handling | `tests/postgres/reader.ts`, [ADR 001](../adr/001-local-postgres-adapter.md)                                                         | `tests/postgres/qualification.test.ts`, `tests/resilience/resilience.test.ts` |

Every file under `src/` is frozen source during a qualification; read [the qualification process](../qualification/process.md) before editing while a candidate is frozen. The PRO, PostgreSQL, resilience, fleet and recovery suites start services and are run only in an agreed testing stage.

The [registered query tests](../../tests/pro-registered-queries.test.ts) cover the image URL byte boundary and reject unauthorized hosts in both sort orders. They also check that a missing authorized destination fails with `MISSING_DELIVERY_AUTHORIZATION` before dispatch. The loader throws a plain error, so the engine maps it to `INVALID_RESULT` for the group.

## Specification sections

In `docs/Progressive-Query-Engine-Production-Design.md`: [section 4](../Progressive-Query-Engine-Production-Design.md#section-4) (root and groups, invariants, values), [section 5](../Progressive-Query-Engine-Production-Design.md#section-5) (bounded contexts), [section 6](../Progressive-Query-Engine-Production-Design.md#section-6) (request and input limits), [section 13](../Progressive-Query-Engine-Production-Design.md#section-13) (error codes), [section 14](../Progressive-Query-Engine-Production-Design.md#section-14) (PostgreSQL adapter, reference read model, reviews batch, the local slice and its debt recovery), [section 15](../Progressive-Query-Engine-Production-Design.md#section-15) (HTTP batch adapter), [section 18](../Progressive-Query-Engine-Production-Design.md#section-18) (keyset cursor), [section 20](../Progressive-Query-Engine-Production-Design.md#section-20) (security and multi-tenancy) and [Appendix C](../Progressive-Query-Engine-Production-Design.md#appendix-c) (request schema and output rules).
