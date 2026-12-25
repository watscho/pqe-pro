# Work Items

Work Items is the second bounded context that consumes the query engine. It lists the work items of one board and enriches them with four optional groups. This page describes the code under `src/work-items/`. Read it before you change that query, or when you want a compact example of what a new consumer of the engine has to provide. The surrounding contexts are on the [context map](README.md); terms that are not explained here are in the [glossary](glossary.md).

## Purpose and scope

The business capability is small: a member of a board sees its work items, newest first, page by page, and each item can be enriched with its activity count, its owner, its labels and its audit revision. The audit revision is visible to editors only.

The context exists to show that [Query Execution](query-execution.md) is generic. With [Catalog](catalog.md) as the only consumer, a catalog assumption hidden in the engine would go unnoticed. Work Items therefore differs from Catalog in the points where such an assumption could sit:

| Point                    | Catalog                                                                                                                                             | Work Items                                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| Query identifier         | `products.list.v1`                                                                                                                                  | `work-items.list.v1`                                                  |
| Item identifier          | Lowercase UUID                                                                                                                                      | `WK-` followed by six digits                                          |
| Identity claim           | `catalog`: price list and currency                                                                                                                  | `work`: workspace role, `viewer` or `editor`                          |
| Authorization output     | Price list, currency, optional delivery context                                                                                                     | Board identifier and `auditVisible`                                   |
| Optional groups          | Two: `reviews`, `delivery`                                                                                                                          | Four: `activity`, `owners`, `labels`, `audit`, the contract's maximum |
| Sources                  | PostgreSQL and an HTTP provider                                                                                                                     | PostgreSQL only                                                       |
| Sort orders              | `newest`, `priceAsc`                                                                                                                                | Newest first only                                                     |
| A group decided by role  | None                                                                                                                                                | `audit` answers `not_applicable` to a viewer without a source call    |
| A row missing in a group | An inaccessible product is `unavailable` with `not_found`; a missing reviews row of an accessible one makes the group `error` with `INVALID_RESULT` | Every cell of the group becomes `error` with `INVALID_RESULT`         |

Work Items owns its input, item and group schemas, its authorization rule, its SQL and its cursor position. It does not own deadlines, admission, publication, cancellation, identity verification or cursor signing; the engine and the composition root provide them. It has no money or external provider.

In context-map terms, Work Items is downstream of Query Execution and conforms to its model: it calls `defineQuery`, returns the engine's page and loader-result shapes and writes its SQL as the engine's `SqlVariant`. Query Execution never imports it. Work Items and Catalog have no relationship at all; they meet only in the composition root described below.

## Where the code is

| File                              | Layer          | Role                                                                            |
| --------------------------------- | -------------- | ------------------------------------------------------------------------------- |
| `domain/public-model.ts`          | Domain         | Browser-safe schemas: `workId`, `workInput`, `workBase`, `workGroups`           |
| `domain/model.ts`                 | Domain         | Server-side schemas: `workIdentity`, `workAuthorization` and `workCursor`       |
| `application/public-contract.ts`  | Application    | `workItemsContract`, built with `defineContract`                                |
| `application/registered-query.ts` | Application    | `defineWorkItemsQuery`: authorization, root loader and four group loaders       |
| `application/source-rows.ts`      | Application    | What the source returns: the row schemas of the SQL, with its column names      |
| `infrastructure/sql.ts`           | Infrastructure | `workSqlVariants`: six fixed SQL statements with parameter, row and size bounds |

There is no presentation layer. The reference browser workspace renders the query with its generic panel: `src/reference/presentation/reference-app.tsx` imports only `workItemsContract`.

The composition root is `createReferenceRuntime` in `src/reference/runtime.ts`. It registers `defineWorkItemsQuery` next to `defineCatalogQuery` in one `QueryRegistry`. The two queries share one `PostgresSource`, which receives both lists of SQL variants, and one cursor keyring, with a separate `signedCursor` codec for each cursor shape. The identity adapter projects the `work` claim through `workIdentity` for this query and the `catalog` claim for the other. Nothing else connects the two contexts.

## Language

| Term               | Meaning                                                                                       | Defined in                                       |
| ------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| Work item          | The root item: `id`, `title`, `priority` (1 to 4)                                             | `workBase`, `domain/public-model.ts`             |
| Board              | The scope of one list. A request names a `boardId`; authorization confirms it                 | `workInput`, `domain/public-model.ts`            |
| Workspace role     | `viewer` or `editor`, taken from the verified identity, never from the request                | `workIdentity`, `domain/model.ts`                |
| Membership         | The row that ties a principal to a board, with its `scope_version`                            | `workMemberships`, `application/source-rows.ts`  |
| Auth scope version | A version string in the identity; authorization fails when it differs from the membership row | `authorize` in `application/registered-query.ts` |
| `auditVisible`     | Authorization result: true only for an editor                                                 | `workAuthorization`, `domain/model.ts`           |
| Enrichment row     | One row per work item that carries the data of all four groups                                | `workEnrichment`, `application/source-rows.ts`   |
| Cursor             | Keyset position `{ id, key }`; `key` is the creation time in microseconds as a decimal string | `workCursor`, `domain/model.ts`                  |
| SQL variant        | A named, fixed SQL statement with a parameter schema, a row schema and row and byte limits    | `workSqlVariants`, `infrastructure/sql.ts`       |

## Model

Work Items is a read model made of strict schemas. It has no aggregate and no state machine.

- **Board membership.** A principal may belong to several boards in a tenant. The [source schema](data-model.md#the-source-database) allows only one membership for a given tenant, principal and board. Each request selects exactly one board. An enrichment batch that mixes boards fails as a whole, even if the caller belongs to both.
- **Input.** `boardId` (1 to 64 characters), `pageSize` (1 to 50, default 18) and an optional `cursor`.
- **Item.** `id` matches `WK-` and six digits, `title` is 1 to 256 characters, `priority` is an integer from 1 to 4.
- **Groups.** `activity` is `{ count }`, `owners` is `{ name }` (1 to 128 characters), `labels` is `{ labels }` (at most 8 labels of 1 to 32 characters) and `audit` is `{ revision }`. Counts and revisions are non-negative integers.
- **Authorization output.** `{ boardId, auditVisible }`. The engine validates and freezes it and hands it to the loaders as `context.authorized`. The root loader reads the board from this snapshot, not from the raw input.
- **Order and pagination.** The root statement orders by `created_us` descending and then `id` descending, reads one row more than the page size to compute `has_next`, and returns at most the page size. The order is fixed before anything is published.
- **Groups read one table.** All four group variants run the same statement against `work_items.enrichment` and each loader picks its own column. Each group is still a separate source call with its own deadline and outcome.
- **Role-gated group.** When `auditVisible` is false, the `audit` loader returns `unavailable` with reason `not_applicable` for every identifier and calls no source.
- **Private fields.** `workspaceRole`, the principal and the authorization output are not part of any public schema: the strict item and group schemas have no field for them.

## Invariants

| #   | Statement                                                                                                                                                              | Enforced in                                                                | Covered by                                                                                   |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| 1   | Authorization needs exactly one membership row with the identity's scope version and the requested board; otherwise `FORBIDDEN`                                        | `authorize` in `application/registered-query.ts`; variant `work.authorize` | `tests/pro/domains.test.ts` (cross-tenant denial), `tests/pro/work-boards.ts` (shared board) |
| 2   | An enrichment request (groups for identifiers the client already holds, without a root read) is authorized only if every requested identifier is an item of that board | variant `work.authorize` (count equals cardinality)                        | `tests/pro/domains.test.ts` (missing ID), `tests/pro/work-boards.ts` (mixed boards)          |
| 3   | A cursor binds the contract, tenant, principal, scope version, board and page size                                                                                     | `root.load` in `application/registered-query.ts`                           | `tests/pro/domains.test.ts` (page size), `tests/pro/work-boards.ts` (board and principal)    |
| 4   | Root identifiers are unique and valid; all rows agree on `has_next`; a cursor is sealed only when a next page exists                                                   | `root.load`; variant `work.root`                                           | `tests/pro/domains.test.ts` (two consecutive pages with distinct IDs)                        |
| 5   | A group batch contains exactly the requested identifiers, with no duplicate and no omission                                                                            | `exactIds(rows, ids)` in each group loader, repeated by the engine         | `tests/pro/domains.test.ts` (72 ready cells for 18 items and four groups)                    |
| 6   | A viewer receives `not_applicable` for `audit` without an audit source call                                                                                            | `audit.load` in `application/registered-query.ts`                          | `tests/pro/domains.test.ts` (viewer query and independent enrichment after an editor query)  |

The [coordination and domains CI job](../engineering/continuous-integration.md) runs the domain checks against disposable PostgreSQL 17 and 18 profiles. The source adapter job checks the uniqueness of each board membership and the item counts in `tests/pro/source-tenant-scope.test.ts`. Fast tests cover authorization in `tests/pro-registered-queries.test.ts` and the shared cursor codec in `tests/pro-identity-cursor.test.ts`.

## Ports and adapters

Work Items defines no port of its own. It consumes two:

| Port                                    | Defined in                          | Implemented by                                                    |
| --------------------------------------- | ----------------------------------- | ----------------------------------------------------------------- |
| `context.call(source, command, schema)` | Engine (`defineQuery` task context) | `PostgresSource`, which runs the variants of `workSqlVariants`    |
| `CursorCodec<WorkCursor>`               | `src/shared/application/cursor.ts`  | `signedCursor` in `src/reference/infrastructure/signed-cursor.ts` |

The tables are `work_items.memberships`, `work_items.items` and `work_items.enrichment`, described in the [data model](data-model.md). The authorization, root and group statements all filter by the verified tenant ID. `PostgresSource` also sets `pqe.tenant_id` for the transaction so the table policies enforce row-level security. The rules are in [the security page](../engineering/security.md).

## Dependencies

- `domain/` imports only `zod`. `scripts/check-architecture.mjs` rejects a Node built-in, React, application, infrastructure, presentation, server, web or protocol import from a domain file; the `no-restricted-imports` rule for `src/**/domain/**` in `eslint.config.mjs` repeats most of that. Other third-party packages are kept out by convention.
- `application/` imports `defineQuery`, `QueryRejection`, `exactIds` and `referencePolicy` from the engine, the `CursorCodec` type from `src/shared/`, and `defineContract` from `src/protocol/`. It may not import infrastructure, presentation, server, web, Node built-ins or React. Enforced by `scripts/check-architecture.mjs`, and in part by the matching ESLint rule.
- `infrastructure/sql.ts` imports the engine's port `SqlVariant` and not its PostgreSQL adapter. Enforced by the same script.
- Nothing under `src/execution/` may import Work Items. Enforced by `scripts/check-architecture.mjs`.
- Work Items and Catalog do not import each other. Enforced by the same script.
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

To add a third consumer, copy this shape: two domain files (public and server-side), a contract, the row schemas, one `defineQuery` call and a list of SQL variants, then register it in a composition root and add its directory to `consumers` in `scripts/check-architecture.mjs`. Do not import Catalog or Work Items from the new context.

## Specification sections

The specification, `docs/Progressive-Query-Engine-Production-Design.md`, names Work Items as a bounded context in section 5.1 and its directory in section 28, but states no Work Items rules of its own. The context is defined by the PRO implementation plan (`docs/PQE-PRO-Implementation-Plan.md`) and by row PRO-11 of the acceptance matrix (`docs/PRO-Acceptance-Matrix.md`). The generic sections that govern it are [section 4](../Progressive-Query-Engine-Production-Design.md#section-4) (invariants and values), [section 7](../Progressive-Query-Engine-Production-Design.md#section-7) (definitions and authorization output), [section 9](../Progressive-Query-Engine-Production-Design.md#section-9) (reference policy), [section 10](../Progressive-Query-Engine-Production-Design.md#section-10) (batches and call budgets), [section 11](../Progressive-Query-Engine-Production-Design.md#section-11) (cell outcomes), [section 18](../Progressive-Query-Engine-Production-Design.md#section-18) (keyset cursor) and [section 20](../Progressive-Query-Engine-Production-Design.md#section-20) (security and multi-tenancy).
