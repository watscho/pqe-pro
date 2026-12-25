# Security rules

The rules a change must respect when it touches identity, SQL, row-level security, database targets, cancellation adapters, upstream calls, test controls, secrets or dependencies. Read this page before editing any of them. Each rule gives its reason and, where one exists, the file that implements it.

The short form is the "Identity is server-side" invariant and the "Never" list in [AGENTS.md](../../AGENTS.md); this page does not repeat those lists. The threat model is section 20 of the [specification](../Progressive-Query-Engine-Production-Design.md). Resource limits are security controls too; they are in [resource-ownership.md](resource-ownership.md).

## Trusted identity

- **Identity comes only from server-controlled authentication.** The engine obtains a verified identity from an `IdentityPort` (`src/execution/application/generic-engine.ts`) during bounded preparation, before any business call. The request body carries no tenant or principal. Reason: anything the client can type, the client can forge.
- **The reference adapter verifies a bearer token locally.** `OidcIdentityPort` in `src/execution/infrastructure/identity/oidc.ts` checks issuer, audience, algorithm, age and required claims against a local set of public keys. It performs no discovery, no network fetch and no key retry, and every failure becomes the same `AUTHENTICATION_FAILED`. By default the only identity evidence the HTTP server passes on is the `Authorization` header (`QueryServer` in `src/execution/presentation/node/query-server.ts`).
- **A host may verify a session itself.** `createPqe` accepts a function of the request and `QueryServer` an `evidence` option. Both run on the server inside the preparation deadline. A cookie is sent by the browser on its own, so the routes accept only `application/json`: another origin can send that only after a CORS preflight. The host must not allow foreign origins with credentials. Reason: otherwise a foreign page could read with the rights of the signed-in user.
- **Public tenant headers and client-supplied ID lists are not authorization.** A list of IDs in a request is a question, not a permission; authorization decides which of them the identity may see. `tests/e2e/delivery.spec.ts` asserts that a tenant header cannot override the trusted scope.
- **The second request is authorized again.** In the two-request comparison (variant D: a root request, then an enrichment request for the returned IDs), the enrichment request runs identity and authorization from the start, with the requested IDs passed to the query's authorization step (`ExecutionOwner.#prepareRequest` in `src/execution/application/execution-owner.ts`). Reason: the IDs came back through the browser and are untrusted again.
- **Use a fixed identity only on loopback.** The [comparison server](../domains/delivery-comparison.md) chooses `fixtureScopeA` by default. Never use these fixtures for public authentication.

## SQL and row-level security

Every rule here is implemented by `PostgresSource` in `src/execution/infrastructure/postgres/source.ts` unless another file is named. [execution-adapters.md](../domains/execution-adapters.md) describes the adapter; [data-model.md](../domains/data-model.md) describes the schemas, roles and policies.

- **SQL text is fixed at registration; requests carry only parameters.** A request names a registered `SqlVariant` and supplies a parameter array that is validated by the variant's schema. The variant text must start with `SELECT` or `WITH` and contain no semicolon (`INVALID_SQL_VARIANT`). The variants are written in `src/catalog/infrastructure/registered-sql.ts` and `src/work-items/infrastructure/sql.ts`. Reason: no request value ever becomes SQL text, so injection has nothing to inject into.
- **Choices such as sort order select a variant.** A different ordering is a different registered statement, never a string spliced into a query at request time.
- **The session role has the least privilege that works.** Connections start with `default_transaction_read_only=on`, and every operation runs inside `BEGIN READ ONLY`. Before a session is used, the adapter checks that its role is read-only and is not a superuser, cannot bypass row-level security, and cannot create databases or roles (`POSTGRES_IDENTITY_OR_ROLE_GUARD`).
- **Row-level security is forced, and the adapter verifies it.** Each relation listed in `rlsRelations` must exist, have row-level security both enabled and forced, and not be owned by the session role; at least one permissive `SELECT` or `ALL` policy must apply to the session role, and every such policy must read `current_setting('pqe.tenant_id', …)` and not be literally `true` (`POSTGRES_FORCE_RLS_GUARD`). Reason: a table owner bypasses policies unless they are forced, and permissive policies combine with OR, so one that ignores the tenant opens every row. Restrictive policies only narrow access and are not inspected. The policies are created by `tests/pro/source-schema.sql` for the qualification profiles and by `infra/postgres-schema.sql` for the delivery comparison.
- **Scope and timeouts are transaction-local.** The tenant scope and the statement, lock, idle-in-transaction and transaction timeouts are set with `set_config(..., true)` inside the transaction, so nothing leaks to the next user of the connection. The tenant value comes from the verified identity in the call context, not from the request.
- **Row-level security complements trusted identity; it does not replace it.** A setting or header supplied by the client is never authentication. Policies only read a value that the server set from a verified identity.
- **Connections are direct.** The adapter requires that the backend process ID reported by SQL equals the one in the connection's key data (`DIRECT_POSTGRES_BACKEND_REQUIRED`), which a connection pooler would break. Connections use verified TLS with an explicit certificate authority and server name.
- **Database behaviour is proven on a real database.** A fixture test never stands in for a PostgreSQL result. [testing.md](testing.md) says which suite proves what.

## Database targets

Work only against a project-owned PostgreSQL target on loopback, chosen by the allowlist in the code and by an explicit qualification-set name. The current target, its ports and its lifecycle are in [stands.md](../qualification/stands.md); this page states only the durable rule.

- **Project-owned and loopback only.** Never point a script, a test or a configuration at a database service that the project did not create. The local target accepts only a literal loopback host, port and database name (`postgresConfigSchema` in `tests/postgres/config.ts`), and `scripts/postgres.mjs` refuses a data directory or an ownership record it did not write (`REFUSING_UNOWNED_DATA_DIRECTORY`, `OWNERSHIP_CONFIG_MISMATCH`).
- **The set is named explicitly.** `PQE_PRO_QUALIFICATION_SET` selects one entry from the allowlists in `tests/pro/profiles.mjs` (`qualificationSets`) and `tests/pro/active-qualification.ts`. The profile module fails on an unknown name (`UNKNOWN_OWNED_PRO_QUALIFICATION_SET`), and `assertActiveQualification` fails unless the variable names exactly the selected entry (`EXPLICIT_OWNED_QUALIFICATION_REQUIRED`). On the reference host, `localPostgresTarget` in `tests/postgres/target.ts` refuses to choose a default target at all (`M5_LEGACY_EXPLICIT_TARGET_REQUIRED`). Every profile entry that does I/O also refuses to run without the variable (`requireExplicitQualificationSet`); only pure imports see a default. Always set the name yourself.
- **Ambient connection variables are rejected, not used.** `scripts/verify-pro.mjs` refuses to run when `DATABASE_URL` or one of the main `PG*` variables is set; `tests/pro/control-v6-native-guards.ts` and the reference-host branch of `localPostgresTarget` refuse a longer list. Never set one, and never substitute one to reach a different database.
- **The target proves its identity before use.** `guardProfile` in `tests/pro/profiles.mjs` compares the database name, the major version and the server identity marker with the profile manifest (`PRO_DATABASE_IDENTITY_GUARD`), and `PostgresSource` repeats the marker check on every session.
- **Never reset data or broaden privileges.** Do not delete rows from, drop, truncate or re-initialize a target, and do not grant a role more than it has. Applying a migration needs the human's answer ([process.md](../qualification/process.md)).
- **Start and stop the target only with its guarded commands**, inside an agreed testing stage ([testing.md](testing.md)).

Reason: a wrong target is the one mistake here that cannot be undone, so the selection is made by code that fails closed rather than by whatever the shell happens to export.

<a id="cancellation-adapters"></a>

## Cancellation adapters and the driver pin

PostgreSQL cancellation depends on private fields of the `pg` driver: the backend process ID and secret key of a connection, read with `Reflect.get` (`backendKey` in `tls-cancel.ts`). The generic adapter also reads private client state (`_ending`, `_ended`, `_queryable`, `connection.stream`) and replaces the driver's `attachListeners` to insert its frame guard. The project therefore pins the driver exactly and checks the pin when the module loads.

| Adapter                      | File                                                  | Used by                                        | Transport                                                                         |
| ---------------------------- | ----------------------------------------------------- | ---------------------------------------------- | --------------------------------------------------------------------------------- |
| TLS cancel (`sendTlsCancel`) | `src/execution/infrastructure/postgres/tls-cancel.ts` | `PostgresSource`, the generic engine's adapter | An SSL request, then verified TLS, then the cancel request. PostgreSQL 17 and 18. |
| Local cancel (`sendCancel`)  | `tests/postgres/cancel.ts`                            | PostgreSQL integration tests                   | A plain cancel request to a loopback PostgreSQL 17 server.                        |

- **The driver version is exact.** `package.json` pins `pg` 8.23.1. The loopback reader checks this version in `tests/postgres/cancel.ts`. The client for `PostgresSource` in `src/execution/infrastructure/postgres/bounded-client.ts` checks the same pin and also requires `pg-pool` 3.14.0 and `pg-protocol` 1.16.1 (`UNSUPPORTED_POSTGRES_DRIVER_DEPENDENCIES`). The driver speaks protocol 3.0 with a four-byte cancellation key, which both adapters assume.
- **A cancel request is sent only while the business statement is running**, never into a control statement, and its transport is observed before the transaction is rolled back.
- **A cancel that was sent proves nothing.** A closed cancel socket or a driver read timeout is not settlement of the SQL statement; a cancel transport that cannot be confirmed leaves debt. Settlement is the independent absence check described in [resource-ownership.md](resource-ownership.md#timeout-is-not-settlement).
- **These are new qualification boundaries:** a different driver version or a change in the driver internals the adapters read; a new PostgreSQL major version; a connection pooler between the engine and the server; a TLS or server configuration outside the qualified matrix. None of them is a routine upgrade. Each needs the adapters re-read against the new behaviour and the PostgreSQL suites rerun on the real target, and a dependency upgrade needs the human's answer first.

## Upstream HTTP calls

Implemented by `boundedHttps` in `src/execution/infrastructure/http/bounded-https.ts`, `HttpSource` in `source.ts`, `RestSource` in `rest-source.ts` and `GraphqlSource` in `graphql-source.ts` of the same folder.

- **Upstreams are fixed in configuration.** An HTTP source has one address, set when the process is composed. It must be `https:` with no credentials, query or fragment in the URL. A query task may call only the sources it declared at registration. Reason: this removes server-side request forgery as a class.
- **A request value fills only a registered place.** `HttpSource` has one endpoint and sends values in the body. `RestSource` has a closed list of routes with named places; host, method and route text are fixed at startup. A value is percent-encoded. One with a `.` or `..` segment, also behind a slash or backslash, or with a lone surrogate is refused, and so is a combination that would change the parsed path. Reason: servers and URL parsers resolve such segments, so an ID from the browser could otherwise reach another route. `GraphqlSource` has a closed list of query texts; values travel only as `variables`, and a mutation stops the start.
- **Redirects are never followed.** Any status other than 200 is a failure, except 404 in `RestSource`, which is the value `null`, and the answers that `GraphqlSource` reads: every 2xx, and a 4xx with the media type of GraphQL. The comparison client and the browser transports pass `redirect: "error"` to `fetch` (`tests/delivery/batch-client.ts`, `src/browser/fetch-transport.ts`, `src/browser/comparison-transport.ts`, `tests/delivery/browser/compare.ts`).
- **Bodies are capped after decoding.** The request asks for an uncompressed body; the response must be JSON with no encoding or gzip. Decoded bytes are counted against the limit, so compression cannot hide size, and the body is parsed with bounded depth, keys and array length.
- **TLS is verified.** Certificate verification is always on and has no switch. The certificate authority is explicit, or in `RestSource`, `GraphqlSource` and `MongodbSource` the public ones of Node when `ca` is left out. Redis, MySQL, PostgreSQL, gRPC and `HttpSource` always need `ca`.
- **A reason holds no value of the request.** The `cause` of a refused call names the registered route, query or method, a status, or a code of the server. For a GraphQL error it adds the path or the line and column, never the message, because servers quote variables there. Only PostgreSQL and MySQL messages about a wrong statement are passed on; they quote the registered text, because statements are sent prepared. MySQL access errors are cut to the code, because their text names the account.
- **The comparison uses a loopback simulator.** The [test batch client](../../tests/delivery/batch-client.ts) rejects any other host or scheme with `SIMULATOR_MUST_BE_LOOPBACK`.

## MongoDB

Implemented in `src/execution/infrastructure/mongodb`.

- **A value never becomes part of a query.** Queries are fixed at startup, and only texts, numbers, booleans, `null` and lists of them fill a place. An object is refused, so `{ "$ne": null }` cannot become an operator. In an expression a value is wrapped in `$literal`.
- **The database separates the tenants.** Every tenant has its own user, and a connection never changes it. The source reads the privileges before the first query and refuses a user that could write or see data of another tenant. It cannot check whether a view filters correctly.
- **No JavaScript and no writes.** Unknown stages, `$out`, `$merge`, `$where`, `$function` and `$accumulator` stop the start.
- **The server has to prove itself too.** Besides the certificate, the client checks the signature of SCRAM-SHA-256, which only a server that knows the password can create.
- **Reasons carry the number and the name of an error**, never its message, because MongoDB quotes values there.

## Errors, telemetry and logs

- **Errors are sanitized at the boundary.** Internal failures map to a closed set of public codes and statuses in `src/execution/presentation/node/problem.ts`; anything unrecognized becomes `INTERNAL_ERROR`. Adapters classify upstream failures into four categories and four codes (`SourceFailure` in `src/execution/application/source-failure.ts`). Driver messages, SQL text and upstream bodies do not reach the client.
- **Telemetry labels are bounded.** Records are strict schemas whose fields are enumerations or short identifiers matched by a fixed pattern (`src/telemetry/bounded.ts`, `src/telemetry/validation.ts`). Reason: a free-text label is both a memory leak and a data leak.
- **Logs and evidence contain no raw bodies and no secrets.** Record codes, counts and durations. Diagnostic records are strict schemas of identifiers and enumerations as well (for example `postgresAcquisitionFailureSchema` in `src/execution/infrastructure/postgres/source.ts`).
- **The host may see its own errors.** `onError` hands the raw error of host code to the host, and nothing else about the request except its ID, query, stage and group. This is the one exception to the rule on logs: without `onError`, `createPqe` writes messages and stacks to `console.error`, never other properties, because clients attach requests with credentials to their errors (`src/execution/presentation/node/error-log.ts`). An adapter's `cause` must hold no credentials, parameters, driver error or upstream body.
- **Observers cannot change behaviour.** An exception thrown by telemetry or `onError` never alters a grant, a deadline or a settlement (`emitTelemetryPhase` in `src/execution/application/generic-contracts.ts`, `reportError` in `error-report.ts`, and the guarded telemetry calls in `source-facade.ts`).

## Test controls

- **Test and demo controls are loopback-only and separate from the public query contract.** The test controls are the `/__test/*` routes in `tests/delivery/server.ts`; the query routes are separate paths. Both test servers bind to `127.0.0.1` (`tests/delivery/main.ts`), the proxy template listens on `127.0.0.1` (`infra/nginx.conf.template`), and a request with a foreign `Origin` is refused.
- **Never enable a test latch, a fault switch or scenario mutation on a production route.** `QueryServer` serves only health, metrics and the three query routes, and the delivery provider runtime is built without fault controls (`createProviderRuntime` in `src/reference-provider/runtime.ts`). A new test control belongs in the test harness, never in `src/execution/presentation` or a reference runtime.

Reason: a control that can stall or reshape responses is a denial-of-service tool in the wrong hands.

## Secrets

- **Never print or store** credentials, tokens or connection strings in output, logs, evidence, browser bundles or commits. Do not read the contents of `.runtime/`, where the project keeps its generated credentials.
- **Runtime state and key material are ignored by git** (`.runtime/`, `.env*`, key and certificate files in `.gitignore`).
- **Private configuration is read defensively.** `readPrivateConfiguration` in `src/shared/infrastructure/private-configuration.ts` refuses symbolic links, files with any permission for group or others, oversized files and files that change while being read.
- **Keep server code out of the browser.** The workspace build rejects test imports. The comparison bundle permits only its UI, public contract helpers and status schemas from the test tree. Both bundles exclude infrastructure.
- **Tokens stay server-side.** Keep bearer tokens, upstream tokens and authorization snapshots out of responses, cursors and telemetry.

## Dependencies

- **Pin direct dependencies and commit the lockfile.** `.npmrc` sets `save-exact=true` and the public npm registry, so that a private registry in the user's own configuration never reaches the lockfile; `tests/qualification/npmrc.test.mjs` checks both files. The framework bindings declare compatible peer ranges for `@angular/core`, `react` and `vue` in their respective package manifests under `packages/`.
- **What an application installs.** The published packages name exact versions of `pg`, `pg-pool`, `pg-protocol`, `mysql2`, `bson` and `jose`, and `zod` from 4.4.0 up to the next major version. Everything below them follows the application's own lockfile, so an application can replace a vulnerable transitive package without a new release of PQE.
- **Review runtime dependencies by package.** The private workspace root lists `jose`, `pg` and `zod` as runtime dependencies. The published packages also use `mysql2` in `@pqe-pro/source-mysql` and `bson` in `@pqe-pro/source-mongodb`. Adding or upgrading a dependency requires owner approval ([AGENTS.md](../../AGENTS.md), "Ask first"). Read a new package's install scripts before proposing it.
- **Install scripts do not run.** The scripts that install dependencies pass `--ignore-scripts` (`scripts/qualification/plan.mjs`, `scripts/package.mjs`, `scripts/test-consumers.mjs`). `.npmrc` sets `ignore-scripts=true` as well, so a manual install in this repository runs no lifecycle scripts either.
- **No remote runtime assets.** Pages load scripts, styles and data only from their own origin; the comparison's `content-security-policy` header allows nothing beyond its own origin except inline `data:` images (`tests/delivery/server.ts`).
- **No automatic major upgrades, and no downloads just to run an optional tool.** If a tool is not installed, say so and ask.
- **`sbom.cdx.json` and `dependency-notices.json` are generated.** `scripts/package.mjs` writes them; never edit them by hand.

The toolchain and its commands are in [development-quality.md](../development-quality.md).

## Browser output

External strings are rendered as text and never as HTML. The rule and the files are in [ui.md](ui.md#text-rendering).

## Known divergences

- **The old database-target rule is stale.** The previous rules restricted local database work to one loopback cluster under `.runtime/postgres/`. On the reference host the code refuses that default directory, and the qualification profiles are further project-owned loopback targets on other ports. The durable rule is the one above; [stands.md](../qualification/stands.md) names the current target.
- **The old cancellation rule described one adapter.** It named only direct PostgreSQL 17 cancellation. There are two adapters, and the generic one uses TLS and accepts PostgreSQL 17 and 18. Sections 14.9 and 14.10 of the specification cover the loopback test reader and its explicit reconciliation procedure. Durable debt for the packaged adapter requires owner retirement and settlement proof (section 10.7).
- **TLS is no longer outside the qualified boundary.** The old rule listed TLS as a new qualification boundary. Verified TLS is now the only transport of the generic adapter; the boundary is a TLS configuration other than the qualified one.
- **`localPostgresTarget` contains a set name.** `tests/postgres/target.ts` hard-codes one qualification set name and one cluster identifier, so the local target guard has to be edited whenever either changes. It recognises the reference checkout by the set roots under `.runtime`, not by a host path.
- **The JWT claims schema is not strict.** `OidcIdentityPort` parses claims with a non-strict object schema, because tokens legitimately carry other standard claims. This is an intended exception to "strict schemas define external DTOs".
