# Data model

This page describes the PostgreSQL databases the code uses: where their DDL lives, which context owns each table, the roles and privileges, row-level security, the setting contract between the generic PostgreSQL source and the consumer schemas, and the connection budgets. Read it before changing SQL, a schema, a role, a policy or a budget. Which stand runs these databases, on which ports, is in [stands.md](../qualification/stands.md); the security rules that apply to them are in [security.md](../engineering/security.md).

## Databases

| Database          | Runs on                                                                  | Schemas                             | DDL                                                                                                             | Stack                                                      |
| ----------------- | ------------------------------------------------------------------------ | ----------------------------------- | --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| `pqe_local_test`  | A native cluster on `127.0.0.1:55432`, managed by `scripts/postgres.mjs` | `pqe`                               | `infra/postgres-schema.sql`; roles in `scripts/postgres.mjs`                                                    | Local delivery, PostgreSQL and fleet tests                 |
| `pqe_pro_source`  | The `pg17` and `pg18` profiles of a qualification set                    | `pqe_meta`, `catalog`, `work_items` | `tests/pro/source-schema.sql`; `pqe_meta` and roles in `tests/pro/profiles.mjs`                                 | Packaged stack: Catalog and Work Items data                |
| `pqe_pro_control` | The `control` profile of a qualification set (PostgreSQL 17)             | `pqe_meta`, `pqe_control`           | `tests/pro/control-schema.sql` and its migrations; function DDL in `src/execution/infrastructure/coordination/` | Packaged stack: Coordination and Delivery Provider ledgers |

Every server is started with `max_connections` 64 (`tests/pro/profiles.mjs` for the profiles, `scripts/postgres.mjs` for the test cluster).

No runtime process runs DDL. The stands' tables are created by the bootstrap tools named above, which connect as the server's bootstrap or owner role. The only table DDL in `src/` is the control ledger (`controlLedgerInstallSql` in `src/execution/infrastructure/coordination/control-ledger.ts`, exported by `@pqe-pro/coordination`); it and the control functions are TypeScript string constants that an owner installs once, in the order of `controlInstallationSteps`. Applying a migration needs the human's answer ([AGENTS.md](../../AGENTS.md)).

## The local test database

`infra/postgres-schema.sql` creates schema `pqe`, owned by `pqe_schema_owner`, and revokes all rights on `public` from `PUBLIC`. `scripts/postgres.mjs` applies it inside one transaction under an advisory lock, writes the ownership marker and seeds fixture products and delivery contexts for the two test scopes of `tests/delivery/identities.ts`. See the [delivery comparison](delivery-comparison.md).

| Table                       | Key                                                    | Contents                                                                                                             | Row-level security                                                                                                                         |
| --------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `pqe.ownership`             | singleton                                              | `cluster_id`, `schema_version` (always 1): the identity of the owned cluster                                         | none                                                                                                                                       |
| `pqe.catalog_product_cards` | `(tenant_id, price_list_id, id)`                       | Category, name, `price_minor` (`bigint`, not negative), three-letter currency, image URL, creation time, `published` | Enabled and forced. Policy `scoped_cards`, `FOR SELECT TO pqe_reader`: tenant, price list and currency equal the settings, and `published` |
| `pqe.delivery_contexts`     | `(tenant_id, principal_id, price_list_id, context_id)` | `currency`, `context_version`, `destination_token`                                                                   | Enabled and forced. Policy `scoped_contexts`, `FOR SELECT TO pqe_reader`: tenant, principal, price list and currency equal the settings    |

The partial index `catalog_cards_newest_idx` serves the newest-first page over published cards. `PostgresExecutor` in `tests/postgres/reader.ts` and the local fleet in `tests/fleet/ownership.ts` read `pqe.ownership` to prove they reached the owned cluster.

## The source database

`tests/pro/profiles.mjs` creates `pqe_meta.identity` (a singleton `server_id` UUID, the server's marker) and the roles when a source profile is first created, then applies `tests/pro/source-schema.sql` in the same transaction. Tenant IDs are text in this schema.

| Table                       | Owner           | Key                                     | Contents                                                                                                                                                     |
| --------------------------- | --------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `catalog.memberships`       | Catalog         | `(tenant_id, principal_id)`             | `scope_version`, compared with the identity's auth scope version                                                                                             |
| `catalog.products`          | Catalog         | `(tenant_id, id)`                       | `name` (≤256 bytes), `price_minor` (≥0), `currency` (`GEL`), `created_us`, nullable `image_url`. Indexes `catalog_products_newest`, `catalog_products_price` |
| `catalog.reviews`           | Catalog         | `(tenant_id, id)`                       | `rating numeric(3,2)` and `review_count`; a count of 0 requires a null rating, a positive count a rating from 0 to 5                                         |
| `catalog.delivery_contexts` | Catalog         | `(tenant_id, principal_id, context_id)` | `context_version`, `destination_token` (server-only)                                                                                                         |
| `work_items.memberships`    | Work Items      | `(tenant_id, principal_id, board_id)`   | `scope_version`                                                                                                                                              |
| `work_items.items`          | Work Items      | `(tenant_id, id)`                       | `id` matching `WK-` plus six digits, `board_id`, `title` (at most 256 bytes), `priority` 1 to 4, `created_us`. Index `work_items_page`                       |
| `work_items.enrichment`     | Work Items      | `(tenant_id, id)`                       | `activity`, `owner_name`, `labels text[]`, `audit_revision`                                                                                                  |
| `pqe_meta.identity`         | Stand bootstrap | singleton                               | `server_id`; read by every adapter as its marker                                                                                                             |

The seed creates four tenants (`tenant-1` to `tenant-4`), each with one Catalog membership, one delivery context, 25,000 products and 25,000 work items. A deterministic subset of products has no reviews. The SQL that reads these tables is registered in `src/catalog/infrastructure/registered-sql.ts` and `src/work-items/infrastructure/sql.ts` ([catalog.md](catalog.md), [work-items.md](work-items.md)).

New source fixtures give products 500 and 25,000 a distinct public image URL for each tenant. The database limits the URL to 512 bytes. Other products have `NULL`. Both registered sort orders read the optional `image_url` key from the bounded page using `to_jsonb`, so an older row without that column still yields `null`. The [product schema](catalog.md#model-and-contract-rules) validates the URL before publication.

For tenant number `N`, `principal-N` belongs to `board-N` and `board-N-review`. The latter is shared with `reviewer-N`, who has no membership on the main board. The review board holds 19 items (`WK-000101` through `WK-000119`), leaving 24,981 on the main board. Item IDs remain unique within each tenant. The new key and seed apply to newly created fixtures only.

## The control database

`tests/pro/profiles.mjs` creates the roles `pqe_control_writer` and `pqe_provider_writer` and applies `tests/pro/control-schema.sql`. Later changes are migrations, each recorded with its digest in `pqe_meta.bootstrap_migrations` (created by `tests/pro/migrate-control.mjs`); a bootstrap refuses a version whose recorded digest differs (`OWNED_BOOTSTRAP_HASH_CONFLICT`).

| Migration                   | Applied by                            | Change                                                                                                                                                             |
| --------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tests/pro/control-v2.sql`  | `tests/pro/migrate-control.mjs`       | `generations.operation_count`, `budgets.generation_units` (default 13), table `resources`                                                                          |
| `tests/pro/control-v3.sql`  | `tests/pro/bootstrap-control-v3.mjs`  | `generations.boot_id`, `outcomes.scope_generation`, provider owner columns and `active_limit`; the two writer groups become `NOLOGIN` and gain their login members |
| `tests/pro/provider-v4.sql` | `tests/pro/bootstrap-provider-v4.mjs` | Table `provider_generations`                                                                                                                                       |
| `tests/pro/control-v5.sql`  | `tests/pro/bootstrap-control-v5.mjs`  | Indexes `operations_recent`, `generations_recent`                                                                                                                  |

`tests/pro/control-v6-bootstrap-pg18.sql` is a control-only copy of the ledger (no provider tables) that `tests/pro/bootstrap-control-v6.mjs` can provision in the PG18 source server when asked explicitly; the same script installs the control functions ([coordination.md](coordination.md)).

The exported `controlLedgerInstallSql` (`pro-control-ledger-v1`) is the end state of `control-schema.sql`, v2, v3 and v5 without the provider objects and without role changes, with the same statements as the PG18 control-only copy. `tests/pro/control-ledger.test.ts` builds the control schema both ways on PostgreSQL 17 and 18, in transactions it rolls back, and requires the same tables, columns, constraints, indexes, functions and grants. Its prerequisites are the `pqe_meta.identity` table with its one row and the `NOLOGIN` role `pqe_control_writer`.

All tables are in schema `pqe_control`.

| Table                                                              | Owner             | Contents                                                                                                                                                                                                        | Writer group          |
| ------------------------------------------------------------------ | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------- |
| `authority`                                                        | Coordination      | Singleton `epoch`, `owner`, `lease_until`; unique index `authority_epoch_fence_v1` on `(singleton, owner, epoch)`, installed with the V8 operation functions                                                    | `pqe_control_writer`  |
| `budgets`                                                          | Coordination      | Per physical server: `max_units`, `operations_reserve`, `controller_units`, `generation_units` (see [budgets](#budgets))                                                                                        | `pqe_control_writer`  |
| `generations`                                                      | Coordination      | Worker generations: credential and artifact hashes, runtime and container IDs, `state` (`active`, `draining`, `orphan`, `fenced`, `retired`), `created_epoch`, `fencing_evidence`, `boot_id`, `operation_count` | `pqe_control_writer`  |
| `allocations`                                                      | Coordination      | `(generation, server_id)` → `units`                                                                                                                                                                             | `pqe_control_writer`  |
| `operations`                                                       | Coordination      | `(generation, operation_id)`: `source_id`, `phase` (`acquiring`, `running`, `debt`, `settled`), `resource_identity`, `unknown_remote_outcomes`; partial index `operations_unsettled`                            | `pqe_control_writer`  |
| `outcomes`                                                         | Coordination      | Committed command outcomes by `command_id`: `command_hash`, `outcome`, `epoch`, `scope_generation`                                                                                                              | `pqe_control_writer`  |
| `resources`                                                        | Coordination      | `(generation, resource_hash)` → registered resource identity; insert-only                                                                                                                                       | `pqe_control_writer`  |
| `operation_function_installations`, `outcome_lookup_installations` | Coordination      | Installation ledgers: `version`, `digest`, `installed_by`, `installed_at`                                                                                                                                       | read-only for writers |
| `provider_identity`                                                | Delivery Provider | Singleton: `provider_id`, `maximum_operations`, `stored_operations`, owner epoch, generation, runtime and container, `active_limit` (1 to 24)                                                                   | `pqe_provider_writer` |
| `provider_operations`                                              | Delivery Provider | `(provider_id, operation_id)`: `generation`, owner, `state` (`running`, `unknown`, `settled`), `outcome`, `value`, `revision`, `input_hash`                                                                     | `pqe_provider_writer` |
| `provider_generations`                                             | Delivery Provider | Provider process incarnations: runtime and container IDs, artifact hash, `state` (`active`, `retired`)                                                                                                          | `pqe_provider_writer` |

The meaning of these rows (authority, generations, operations, debt, retirement) is in [coordination.md](coordination.md) and [delivery-provider.md](delivery-provider.md).

<a id="control-functions"></a>

### Control functions

Workers never connect to this database: they send commands to the control server, whose store calls PL/pgSQL functions in `pqe_control`.

| Function                                                                              | Store version in use | Defined in                                                |
| ------------------------------------------------------------------------------------- | -------------------- | --------------------------------------------------------- |
| `operation_begin`, `operation_acquired`, `operation_settle` (and `operation_context`) | `_v8`                | `operation-functions.ts` (`controlOperationV8InstallSql`) |
| `operation_begin_registered`                                                          | `_v2`                | `registered-session-function.ts`                          |
| `outcome_lookup`                                                                      | `_v2`                | `outcome-lookup-function.ts`                              |
| `command_lock_v1`                                                                     | called by the others | `command-lock.ts`, installed with the V7 operation set    |

All files are in `src/execution/infrastructure/coordination/`. Older versions (`_v6`, `_v7`, `begin_registered_v1`, `outcome_lookup_v1`) stay installed and exported from `@pqe-pro/coordination`. Each version is created with `CREATE FUNCTION`, never replaced, and recorded with its digest in an installation ledger. Every function is `plpgsql`, `VOLATILE`, `SECURITY INVOKER`, `PARALLEL UNSAFE`, with `search_path` fixed to `pg_catalog, pqe_control, pg_temp`; `EXECUTE` is revoked from `PUBLIC` and granted to `pqe_control_writer`. At startup the store runs `controlFunctionAttestationSql` (`function-attestation.ts`) and refuses to serve unless every expected function matches its text and these properties, is owned by the recorded installer, is not executable by `pqe_pro_reader` or `pqe_provider_writer`, and the current role cannot modify the ledger.

## Roles and privileges

| Role                               | Database          | Attributes                                                                                                                                                                                       | Privileges                                                                                                                                                                 | Used by                                         |
| ---------------------------------- | ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `pqe_schema_owner`                 | `pqe_local_test`  | `NOLOGIN NOSUPERUSER NOBYPASSRLS`                                                                                                                                                                | Owns schema `pqe` and its tables                                                                                                                                           | `scripts/postgres.mjs` (`SET ROLE` during DDL)  |
| `pqe_reader`                       | `pqe_local_test`  | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS`; defaults read-only, `statement_timeout` 1500 ms, `idle_in_transaction_session_timeout` 1500 ms, `transaction_timeout` 2500 ms | `CONNECT` (revoked from `PUBLIC`), `USAGE` on `pqe`, `SELECT` on its three tables                                                                                          | `PostgresExecutor` (comparison)                 |
| `pqe_pro_owner`                    | every profile     | The container's bootstrap user (`POSTGRES_USER`)                                                                                                                                                 | Owns the schemas and tables                                                                                                                                                | Bootstrap tools under `tests/pro/` only         |
| `pqe_pro_reader`                   | every profile     | `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`; default read-only                                                                                                         | `SELECT` on `pqe_meta.identity`; on source servers `USAGE` on `catalog` and `work_items` and `SELECT` on all their tables                                                  | `PostgresSource`, `PostgresSettlementProbe`     |
| `pqe_control_writer`               | `pqe_pro_control` | `NOLOGIN` group                                                                                                                                                                                  | `SELECT, INSERT, UPDATE` on the six core tables; `SELECT, INSERT` on `resources`; `SELECT` on the installation ledgers and `pqe_meta.identity`; `EXECUTE` on the functions | Through its members                             |
| `pqe_control_writer_1`, `_2`, `_3` | `pqe_pro_control` | `LOGIN INHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS CONNECTION LIMIT 2`                                                                                                 | Member of `pqe_control_writer`                                                                                                                                             | `PostgresCoordinationStore`, one per controller |
| `pqe_provider_writer`              | `pqe_pro_control` | `NOLOGIN` group                                                                                                                                                                                  | `SELECT, INSERT, UPDATE` on the three provider tables; `SELECT` on `pqe_meta.identity`                                                                                     | Through its members                             |
| `pqe_provider_writer_1`, `_2`      | `pqe_pro_control` | As the control writer members                                                                                                                                                                    | Member of `pqe_provider_writer`                                                                                                                                            | `PostgresProviderStore`, one per provider       |

Rules that follow from this table:

- No runtime role is a superuser, bypasses row-level security, or can create databases or roles, and the adapters check it on connect: `POSTGRES_IDENTITY_OR_ROLE_GUARD` in `src/execution/infrastructure/postgres/source.ts`, `CONTROL_STORE_IDENTITY_GUARD` in `src/execution/infrastructure/coordination/postgres-store.ts`, `PROVIDER_STORE_IDENTITY_GUARD` in `src/provider/infrastructure/postgres-store.ts`. The two stores also require `rolconnlimit` 2, the server marker, and `fsync`, `full_page_writes` and `synchronous_commit` on (`postgresDurabilityIsValid` in `src/shared/infrastructure/postgres-durability.ts`); the control store also requires PostgreSQL 17 or 18 and `read committed`.
- No writer role is granted `DELETE` on a ledger table. A ledger row changes by update; it is never removed by a runtime.
- The writer login limit of two connections matches `FencedPostgresPool` (`src/execution/infrastructure/postgres/fenced-pool.ts`), which holds exactly two.
- Coordination and the Delivery Provider share one database and one schema but no table: each writer group can touch only its own tables.
- For the qualification sets it lists, `scripts/qualification/control-writer-wal.mjs` installs and verifies database-level defaults `wal_init_zero=on` and `wal_recycle=on` for the five writer login roles ([stands.md](../qualification/stands.md)).

## Row-level security

The control database has no row-level security; its isolation is grants, function ACLs and the owner, epoch and credential checks inside the functions. Both business schemas use row-level security, enabled and forced on every table, so that even the table owner is subject to the policies.

`PostgresSource` checks, whenever it opens a session, that each relation in its `rlsRelations` configuration exists, has row-level security enabled and forced, is not owned by the session role, and is read only through tenant-scoped permissive policies: at least one permissive `SELECT` or `ALL` policy applies to the session role, and every such policy reads `current_setting('pqe.tenant_id', …)` and is not literally `true` (`POSTGRES_FORCE_RLS_GUARD`). The reference configuration in `tests/pro/config.ts` lists all seven tables of the source schema.

<a id="setting-contract"></a>

### The setting contract

The generic adapter and the consumer schemas agree on a transaction-local setting that no type expresses.

| Side             | Packaged stack                                                                                                                                                                                                                                                      | Local PostgreSQL tests                                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who sets         | `PostgresSource` (`src/execution/infrastructure/postgres/source.ts`), after `BEGIN READ ONLY`                                                                                                                                                                       | `PostgresExecutor` (`tests/postgres/reader.ts`), after `BEGIN READ ONLY`                                                                                |
| Settings         | `pqe.tenant_id` from the verified identity of the call context; also `statement_timeout` (remaining task time, at most the source's `maxDurationMs`), `lock_timeout` (at most 200 ms), `idle_in_transaction_session_timeout` 1500 ms, `transaction_timeout` 2500 ms | `pqe.tenant_id`, `pqe.principal_id`, `pqe.price_list_id`, `pqe.currency` from the trusted scope; also statement and lock timeouts                       |
| How              | One `set_config(name, value, true)` statement, so every value ends with the transaction                                                                                                                                                                             | The same                                                                                                                                                |
| Who reads        | Policy `tenant_scope` on every table: `tenant_id = NULLIF(current_setting('pqe.tenant_id', true), '')`, for role `pqe_pro_reader`                                                                                                                                   | Policies `scoped_cards` (tenant, price list, currency) and `scoped_contexts` (the same plus principal); the tenant is cast with `nullif(..., '')::uuid` |
| What else scopes | Registered SQL: `catalog.authorize` requires the principal's membership with the current scope version; `work.authorize` also requires the board and, when given, that every requested ID is on it                                                                  | The comparison SQL repeats the tenant and scope predicates                                                                                              |

Only the tenant is in a packaged policy. Principal, scope version, board and delivery context are enforced by the registered SQL and by the consumer's `authorize` step ([catalog.md](catalog.md), [work-items.md](work-items.md)). A value that a client sends is never written into a setting; [security.md](../engineering/security.md) states the rule.

All seven Catalog and Work Items tables in new source fixtures require a non-null `tenant_id` and reject the empty string with the `tenant_id_nonempty` check. On a reused connection PostgreSQL can report a reset transaction-local setting as an empty string. The `tenant_scope` policy converts that value to SQL null, so a missing, empty or reset setting exposes no rows. The [component tests](../engineering/testing.md#continuous-integration) check both defences on PostgreSQL 17 and 18. Existing databases retain their original definitions until separately migrated.

<a id="budgets"></a>

## Connection budgets

A physical server's connections are budgeted per generation (one admitted runtime instance), so that every connection a process may open, including cancel requests and settlement probes, is charged before the process starts.

`compilePhysicalBudget` in `src/execution/domain/physical-budget.ts` computes `reserved = operationalReserve + Σ generations × (business + cancel + probe + control)` over the allocations, and throws `PHYSICAL_SERVER_BUDGET_EXHAUSTED` when `reserved` exceeds `maxConnections` (or `DUPLICATE_PHYSICAL_ALLOCATION` for a repeated allocation name).

| Envelope                 | Allocations                                                                                                     | Arithmetic         | Reserved | Remaining |
| ------------------------ | --------------------------------------------------------------------------------------------------------------- | ------------------ | -------- | --------- |
| `referenceSourceBudget`  | Reserve 8; `workers`: 4 generations × (6 business + 6 cancel + 1 probe); `controllers`: 3 generations × 1 probe | 8 + 4 × 13 + 3 × 1 | 63 of 64 | 1         |
| `referenceControlBudget` | Reserve 8; `controllers`: 3 generations × 4 control; `providers`: 2 generations × 4 control                     | 8 + 3 × 4 + 2 × 4  | 28 of 64 | 36        |

The four control connections per writer are its two active connections plus replacement after an uncertain outcome (the comment on `referenceControlBudget`). `tests/pro/coordination.test.ts` asserts the source total of 63. The control and provider composition roots compile `referenceControlBudget` and report it (`pqe_control_physical_envelope_units` in `src/reference-control/runtime.ts`); no composition root compiles `referenceSourceBudget`.

The enforced form is the ledger. `PostgresCoordinationStore.configureBudget` writes one `pqe_control.budgets` row per server, which can never change afterwards (`BUDGET_PROFILE_IMMUTABLE`). `admit` requires each allocation to equal `generation_units` and rejects it with `SOURCE_BUDGET_EXHAUSTED` when the units of all non-retired generations on that server, plus the new allocation, `operations_reserve` and `controller_units`, would exceed `max_units`. It also caps generations at 4 not retired and 3 active (`maxGenerations`, `maxActiveGenerations` in `coordinationConfigSchema`; `GENERATION_SLOTS_EXHAUSTED`). The harness configures the source server as 64 units, reserve 8, controllers 3 and 13 per generation (`tests/pro/application-fixture.ts`): 8 + 3 + 4 × 13 = 63, so a fifth generation cannot be admitted, matching the compiled envelope. Orphaned, draining and fenced generations keep their units until retirement.

The historical local fleet has its own envelope, `connectionEnvelope(localFleetPlan)` in `tests/fleet/budget.ts`, used by `tests/fleet/journal.ts`:

| Figure                                    | Arithmetic                                             | Value    |
| ----------------------------------------- | ------------------------------------------------------ | -------- |
| Working (business) units                  | 3 slots × 6                                            | 18       |
| Authenticated, including reserve          | 3 × (6 business + 1 probe) + 1 coordinator + 8 reserve | 30       |
| Conservative, including cancel transports | 30 + 3 × 6 cancel                                      | 48 of 64 |

It throws `UNSAFE_FLEET_CONNECTION_BUDGET` if the conservative figure exceeds the server limit, and the fleet refuses a reservation once reserved capacity reaches the working figure. The figures agree with section 24.2 of the specification.

## State outside the databases

- Runtime fencing receipts are signed files written by `FileFencingJournal` (`src/execution/infrastructure/coordination/fencing-journal.ts`) ([coordination.md](coordination.md)).
- The historical local fleet keeps its reservation journal and owner records in files, with schemas in `tests/fleet/budget.ts` and persistence in `tests/fleet/ownership.ts` and `local-postgres-fleet.ts`.

## Known divergences and open questions

- The business tables of Catalog and Work Items are defined only by the fixtures under `tests/pro/`. The provider ledger is exported by `@pqe-pro/provider-http` as `providerLedgerInstallSql`. The control ledger is exported by `@pqe-pro/coordination` as `controlLedgerInstallSql`, with the function installations in `controlInstallationSteps`.
