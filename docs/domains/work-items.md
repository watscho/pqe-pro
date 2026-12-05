# Work Items

Work Items is the second bounded context that consumes the query engine. It lists the work items of one board and enriches them with four optional groups. This page describes the code under `src/work-items/`. Read it before you change that query, or when you want a compact example of what a new consumer of the engine has to provide. The surrounding contexts are on the [context map](README.md); terms that are not explained here are in the [glossary](glossary.md).

## Purpose and scope

The business capability is small: a member of a board sees its work items, newest first, page by page, and each item can be enriched with its activity count, its owner, its labels and its audit revision. The audit revision is visible to editors only.

The context exists to show that [Query Execution](query-execution.md) is generic. With [Catalog](catalog.md) as the only consumer, a catalog assumption hidden in the engine would go unnoticed. Work Items therefore differs from Catalog in the points where such an assumption could sit:

| Point                    | Catalog                                         | Work Items                                                            |
| ------------------------ | ----------------------------------------------- | --------------------------------------------------------------------- |
| Query identifier         | `products.list.v1`                              | `work-items.list.v1`                                                  |
| Item identifier          | Lowercase UUID                                  | `WK-` followed by six digits                                          |
| Identity claim           | `catalog`: price list and currency              | `work`: workspace role, `viewer` or `editor`                          |
| Authorization output     | Price list, currency, optional delivery context | Board identifier and `auditVisible`                                   |
| Optional groups          | Two: `reviews`, `delivery`                      | Four: `activity`, `owners`, `labels`, `audit`, the contract's maximum |
| Sources                  | PostgreSQL and an HTTP provider                 | PostgreSQL only                                                       |
| Sort orders              | `newest`, `priceAsc`                            | Newest first only                                                     |
| A group decided by role  | None                                            | `audit` answers `not_applicable` to a viewer without a source call    |
| A row missing in a group | The cell becomes `unavailable` with `not_found` | Every cell of the group becomes `error` with `INVALID_RESULT`         |

Work Items owns its input, item and group schemas, its authorization rule, its SQL and its cursor position. It does not own deadlines, admission, publication, cancellation, identity verification or cursor signing; the engine and the composition root provide them. It has no money, no external provider and no historical lab generation.

In context-map terms, Work Items is downstream of Query Execution and conforms to its model: it calls `defineQuery`, returns the engine's page and loader-result shapes and writes its SQL as the engine's `SqlVariant`. Query Execution never imports it. Work Items and Catalog have no relationship at all; they meet only in the composition root described below.

## Where the code is

| File                              | Layer          | Role                                                                                          |
| --------------------------------- | -------------- | --------------------------------------------------------------------------------------------- |
| `domain/public-model.ts`          | Domain         | Browser-safe schemas: `workId`, `workInput`, `workBase`, `workGroups`                         |
| `domain/model.ts`                 | Domain         | Server-side schemas: `workIdentity`, `workAuthorization`, `workCursor` and the SQL row shapes |
| `application/public-contract.ts`  | Application    | `workItemsContract`, built with `defineContract`                                              |
| `application/registered-query.ts` | Application    | `defineWorkItemsQuery`: authorization, root loader and four group loaders                     |
| `infrastructure/sql.ts`           | Infrastructure | `workSqlVariants`: six fixed SQL statements with parameter, row and size bounds               |

There is no presentation layer. The reference browser workspace renders the query with its generic panel: `src/reference/presentation/reference-app.tsx` imports only `workItemsContract`.

The composition root is `createReferenceRuntime` in `src/reference/runtime.ts`. It registers `defineWorkItemsQuery` next to `defineCatalogQuery` in one `QueryRegistry`. The two queries share one `PostgresSource`, which receives both lists of SQL variants, and one cursor keyring, with a separate `signedCursor` codec for each cursor shape. The identity adapter projects the `work` claim through `workIdentity` for this query and the `catalog` claim for the other. Nothing else connects the two contexts.

## Language

| Term               | Meaning                                                                                       | Defined in                                       |
| ------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Work item          | The root item: `id`, `title`, `priority` (1 to 4)                                             | `workBase`, `domain/public-model.ts`             |
| Board              | The scope of one list. A request names a `boardId`; authorization confirms it                 | `workInput`, `domain/public-model.ts`            |
| Workspace role     | `viewer` or `editor`, taken from the verified identity, never from the request                | `workIdentity`, `domain/model.ts`                |
| Membership         | The row that ties a principal to a board, with its `scope_version`                            | `workMemberships`, `domain/model.ts`             |
| Auth scope version | A version string in the identity; authorization fails when it differs from the membership row | `authorize` in `application/registered-query.ts` |
| `auditVisible`     | Authorization result: true only for an editor                                                 | `workAuthorization`, `domain/model.ts`           |
| Enrichment row     | One row per work item that carries the data of all four groups                                | `workEnrichment`, `domain/model.ts`              |
| Cursor             | Keyset position `{ id, key }`; `key` is the creation time in microseconds as a decimal string | `workCursor`, `domain/model.ts`                  |
| SQL variant        | A named, fixed SQL statement with a parameter schema, a row schema and row and byte limits    | `workSqlVariants`, `infrastructure/sql.ts`       |

## Model

Work Items is a read model made of strict schemas. It has no aggregate and no state machine.

- **Input.** `boardId` (1 to 64 characters), `pageSize` (1 to 50, default 18) and an optional `cursor`.
- **Item.** `id` matches `WK-` and six digits, `title` is 1 to 256 characters, `priority` is an integer from 1 to 4.
- **Groups.** `activity` is `{ count }`, `owners` is `{ name }` (1 to 128 characters), `labels` is `{ labels }` (at most 8 labels of 1 to 32 characters) and `audit` is `{ revision }`. Counts and revisions are non-negative integers.
- **Authorization output.** `{ boardId, auditVisible }`. The engine validates and freezes it and hands it to the loaders as `context.authorized`. The root loader reads the board from this snapshot, not from the raw input.
- **Order and pagination.** The root statement orders by `created_us` descending and then `id` descending, reads one row more than the page size to compute `has_next`, and returns at most the page size. The order is fixed before anything is published.
- **Groups read one table.** All four group variants run the same statement against `work_items.enrichment` and each loader picks its own column. Each group is still a separate source call with its own deadline and outcome.
- **Role-gated group.** When `auditVisible` is false, the `audit` loader returns `unavailable` with reason `not_applicable` for every identifier and calls no source.
- **Private fields.** `workspaceRole`, the principal and the authorization output are not part of any public schema: the strict item and group schemas have no field for them.

## Invariants

| #   | Statement                                                                                                                                                              | Enforced in                                                                | Covered by                                                                                  |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| 1   | Authorization needs exactly one membership row with the identity's scope version and the requested board; otherwise `FORBIDDEN`                                        | `authorize` in `application/registered-query.ts`; variant `work.authorize` | `tests/pro/domains.test.ts` (another tenant's identity asks for the board)                  |
| 2   | An enrichment request (groups for identifiers the client already holds, without a root read) is authorized only if every requested identifier is an item of that board | variant `work.authorize` (count equals cardinality)                        | `tests/pro/feature-containment.test.ts` (accepted path; no test sends a foreign identifier) |
| 3   | A cursor opens only under the binding it was sealed with: contract, tenant, principal, auth scope version, board                                                       | `root.load` in `application/registered-query.ts`                           | Codec in `tests/pro-identity-cursor.test.ts`; no test of this binding                       |
| 4   | Root identifiers are unique and valid; all rows agree on `has_next`; a cursor is sealed only when a next page exists                                                   | `root.load`; variant `work.root`                                           | `tests/pro/domains.test.ts` (first page only; no test opens a Work Items cursor)            |
| 5   | A group batch contains exactly the requested identifiers, with no duplicate and no omission                                                                            | `exactIds(rows, ids)` in each group loader, repeated by the engine         | `tests/pro/domains.test.ts` (72 ready cells for 18 items and four groups)                   |
| 6   | A viewer receives `not_applicable` for `audit` and no source call is made                                                                                              | `audit.load` in `application/registered-query.ts`                          | No test found: every test identity is an editor                                             |

All of these tests are PRO suites under `tests/pro/`, which need a running stand; no test in the fast suite imports `src/work-items/`. See the [suite reference](../engineering/testing.md) before running any of them.

## Ports and adapters

Work Items defines no port of its own. It consumes two:

| Port                                    | Defined in                          | Implemented by                                                 |
| --------------------------------------- | ----------------------------------- | -------------------------------------------------------------- |
| `context.call(source, command, schema)` | Engine (`defineQuery` task context) | `PostgresSource`, which runs the variants of `workSqlVariants` |
| `CursorCodec<WorkCursor>`               | `src/shared/application/cursor.ts`  | `signedCursor` in `src/shared/infrastructure/signed-cursor.ts` |

The tables are `work_items.memberships`, `work_items.items` and `work_items.enrichment`, described in the [data model](data-model.md). The SQL contains no tenant predicate. Tenant isolation comes from row-level security: `PostgresSource` sets `pqe.tenant_id` for the transaction and the table policies filter on it. The rules are in [the security page](../engineering/security.md).

## Dependencies

- `domain/` imports only `zod`. `scripts/check-architecture.mjs` rejects a Node built-in, React, application, infrastructure, presentation, server, web or protocol import from a domain file; the `no-restricted-imports` rule for `src/**/domain/**` in `eslint.config.mjs` repeats most of that. Other third-party packages are kept out by convention.
- `application/` imports `defineQuery`, `QueryRejection`, `exactIds` and `referencePolicy` from the engine, the `CursorCodec` type from `src/shared/`, and `defineContract` from `src/protocol/`. It may not import infrastructure, presentation, server, web, Node built-ins or React. Enforced by `scripts/check-architecture.mjs`, and in part by the matching ESLint rule.
- `infrastructure/sql.ts` imports the `SqlVariant` type from the engine's PostgreSQL adapter. Convention only.
- Nothing under `src/execution/` may import Work Items. Enforced by `scripts/check-architecture.mjs`.
- Work Items and Catalog do not import each other. Convention only; no tool checks it.
- Importers: `src/reference/runtime.ts`, `src/reference/presentation/reference-app.tsx` and the PRO test suites.

## Bounds, deadlines, cancellation and ownership

Work Items opens no connection, starts no timer and holds no lease. It declares numbers and the engine enforces them; see [Query Execution](query-execution.md) for how.

| Bound                                          | Value                                                         | Set by                                              |
| ---------------------------------------------- | ------------------------------------------------------------- | --------------------------------------------------- |
| Execution policy                               | `referencePolicy` (see [Query Execution](query-execution.md)) | `policy` in `defineWorkItemsQuery`                  |
| Root timeout                                   | 700 ms                                                        | `root.timeoutMs`                                    |
| Group timeout                                  | 900 ms for each of the four groups                            | `groups.*.timeoutMs`                                |
| Business calls                                 | 1 for authorization, 1 for the root, 1 per group              | `authorizationMaxBusinessCalls`, `maxBusinessCalls` |
| Page size and group batch                      | 1 to 50, default 18; batch 50                                 | `workInput`; `maxBatchSize`                         |
| SQL result, `work.authorize`                   | 1 row, 4096 bytes                                             | `workSqlVariants`                                   |
| SQL result, `work.root` and the group variants | 50 rows, 65,536 bytes                                         | `workSqlVariants`                                   |
| Authorization snapshot, item, group value      | 4096, 1024 and 768 bytes                                      | `referenceLimits`, applied by `defineContract`      |
| Number of groups                               | 4, which equals `maxGroups` of `referenceLimits`              | `workGroups`; `defineContract` rejects more         |

## How to change it

| Change                 | Read first                                                                                                                                                       | Tests that cover it                                                  |
| ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| A field of an item     | `workBase`, `workRootRow`, variant `work.root`, `root.load`                                                                                                      | `tests/pro/domains.test.ts`                                          |
| A group's value        | `workGroups`, `workEnrichment`, the group loader                                                                                                                 | `tests/pro/domains.test.ts`, `tests/pro/feature-containment.test.ts` |
| A fifth group          | Not possible: `limitsSchema` in `src/execution/domain/query-model.ts` caps `maxGroups` at 4. This is an engine change, see [Query Execution](query-execution.md) | None                                                                 |
| The authorization rule | `authorize`, variant `work.authorize`, the reference schema in the [data model](data-model.md)                                                                   | `tests/pro/domains.test.ts`                                          |
| Sorting or the cursor  | Variant `work.root`, `workCursor`, the binding in `root.load`                                                                                                    | `tests/pro/domains.test.ts`, `tests/pro-identity-cursor.test.ts`     |
| The identity claim     | `workIdentity` and the projection in `src/reference/runtime.ts`                                                                                                  | `tests/pro/domains.test.ts` (registers the same `work` projection)   |

Several PRO suites register this query only as a workload (`tests/pro/application.test.ts`, `fleet-control.test.ts`, `mass-cancellation.test.ts`, `metrics.test.ts`, `postgres-interruption.test.ts`, `control-acknowledgement.test.ts`, `image-conformance.test.ts`, and the browser bundle `tests/pro/performance/browser-entry.tsx`), so a change to its input or groups can break them. Every file under `src/` is frozen source during a qualification; read [the qualification process](../qualification/process.md) before editing while a candidate is frozen.

To add a third consumer, copy this shape: two domain files (public and server-side), a contract, one `defineQuery` call and a list of SQL variants, then register it in a composition root. Do not import Catalog or Work Items from the new context.

## Specification sections

The specification, `docs/Progressive-Query-Engine-Production-Design.md`, does not mention Work Items. The context is defined by the PRO implementation plan (`docs/PQE-PRO-Implementation-Plan.md`) and by row PRO-11 of the acceptance matrix (`docs/PRO-Acceptance-Matrix.md`). The generic sections that govern it are [section 4](../Progressive-Query-Engine-Production-Design.md#section-4) (invariants and values), [section 7](../Progressive-Query-Engine-Production-Design.md#section-7) (definitions and authorization output), [section 9](../Progressive-Query-Engine-Production-Design.md#section-9) (reference policy), [section 10](../Progressive-Query-Engine-Production-Design.md#section-10) (batches and call budgets), [section 11](../Progressive-Query-Engine-Production-Design.md#section-11) (cell outcomes), [section 18](../Progressive-Query-Engine-Production-Design.md#section-18) (keyset cursor) and [section 20](../Progressive-Query-Engine-Production-Design.md#section-20) (security and multi-tenancy).

## Known divergences and open questions

1. **Absent from the specification.** Section 5.1 names two bounded contexts, Catalog and Query Execution, and the repository layout in section 28 has no `work-items` directory.
2. **Page size is not part of the cursor binding.** Section 18.1 says the page size is bound and that changing it restarts pagination. The binding in `root.load` omits `pageSize`. Catalog has the same divergence.
3. **Input limits.** Section 6.2 requires string limits in UTF-8 bytes and rejection of control characters. `workInput` limits `boardId` and `cursor` in characters and does not reject control characters. The cursor is still restricted to an ASCII alphabet by `signedCursor`, and the whole input is limited to 16,384 bytes by the engine.
4. **A missing enrichment row.** A work item without an enrichment row makes `exactIds(rows, ids)` throw a plain error, and the engine's `failureFor` turns every cell of that group into `error` with `INVALID_RESULT`. That matches the rule section 14.6 states for Catalog's reference fixture ("absence is INVALID_RESULT"), while Catalog's own `reviews` loader answers `not_found` for the single cell (see [Catalog](catalog.md#known-divergences-and-open-questions)). No document states the rule for Work Items.
5. **Untested paths.** No test uses a viewer identity, so the `not_applicable` branch of `audit` has never run in a suite. The only Work Items enrichment requests are in `tests/pro/feature-containment.test.ts`, with the groups contained, and none names an identifier outside the board. No test opens a Work Items cursor or provokes `INVALID_PAGINATION`. The search for private fields in `tests/pro/domains.test.ts` runs on Catalog events only.
6. **Loose row schemas.** The membership row fields are unbounded strings, limited only by the 4096-byte bound of the variant. `owner_name` in `workEnrichment` allows an empty string that the public `owners` schema rejects. `workPage` is exported and never used.
7. **`INVALID_PAGINATION` is a plain error**, not a `QueryRejection`, so the engine chooses the public code.
8. **One board per principal.** The reference schema in `tests/pro/source-schema.sql` keys `work_items.memberships` by tenant and principal, so a principal belongs to at most one board per tenant. The code does not depend on this, but the business capability "a member of a board" is narrower than the input suggests.
