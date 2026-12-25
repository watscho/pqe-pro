# Execution adapters and presentation

This page describes the outer layers of the Query Execution context: the PostgreSQL, MySQL, MongoDB, Redis, HTTP and gRPC sources, the identity adapter and the HTTPS presentation that turns engine events into NDJSON. Read it before changing anything under `src/execution/infrastructure/{postgres,mysql,mongodb,http,grpc,redis,identity}` or `src/execution/presentation`. The engine these adapters serve is described in [Query execution](query-execution.md); terms not explained here are in the [glossary](glossary.md).

## Purpose and scope

These layers own the physical side of a query. They decide how one registered call reaches a PostgreSQL, MySQL or MongoDB database, an HTTPS upstream or a gRPC service, when that physical work counts as settled and when it stays as debt, how a bearer token becomes a verified identity, and how results and rejections are written to the client socket.

They do not own: the execution state machine, admission, deadlines or event sequencing (the application layer in [Query execution](query-execution.md)); the durable record of operations and the control commands (see [Coordination](coordination.md)); SQL text, row schemas or provider wire shapes (the [Catalog](catalog.md) and [Work items](work-items.md) contexts supply them); the database schema and its row-level security policies (see [Data model](data-model.md)); or the choice of database target (composition and tooling, see [Security](../engineering/security.md)).

The [delivery tests](delivery-comparison.md) use a dedicated loopback PostgreSQL 17 reader in `tests/postgres/reader.ts` for lifecycle and reconciliation checks.

## Where the code is

| Path                                                                                                                         | Contents                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/execution/infrastructure/postgres/source.ts`                                                                            | `PostgresSource`, its configuration schema and the acquisition failure witness; it runs statements described by `SqlVariant` in `src/execution/application/sql-variant.ts` |
| `src/execution/infrastructure/postgres/bounded-client.ts`                                                                    | The driver version check, `PostgresFrameGuard` and `BoundedPostgresClient`                                                                                                 |
| `src/execution/infrastructure/postgres/tls-cancel.ts`                                                                        | `backendKey` and `sendTlsCancel`                                                                                                                                           |
| `src/execution/infrastructure/postgres/session-inventory.ts`                                                                 | `PostgresSessionInventory`: the fixed local slots of the business pool                                                                                                     |
| `src/execution/infrastructure/postgres/preparation-diagnostic.ts`, `preparation-cpu.ts`                                      | Bounded timing witnesses for identity and authorization calls; observation only                                                                                            |
| `src/execution/infrastructure/mysql/source.ts`                                                                               | `MysqlSource`, the tenant configuration schema and the `MysqlVariant` type                                                                                                 |
| `src/execution/infrastructure/mysql/connection.ts`, `packet-budget.ts`                                                       | The pinned driver, its TLS socket ownership and the incoming packet budget                                                                                                 |
| `src/execution/infrastructure/mongodb/source.ts`                                                                             | `MongodbSource`: configuration, kept connections, cancellation and the proof of settlement                                                                                 |
| `src/execution/infrastructure/mongodb/session.ts`, `connection.ts`, `scram.ts`                                               | A signed-in connection and its identity; the bounded message format over TLS; the sign-in                                                                                  |
| `src/execution/infrastructure/mongodb/query.ts`, `values.ts`, `failure.ts`                                                   | `param`, registered queries and their check; values to and from JSON; whose fault an answer is                                                                             |
| `src/execution/infrastructure/http/source.ts`                                                                                | `HttpSource` and its configuration schema                                                                                                                                  |
| `src/execution/infrastructure/http/https-service.ts`                                                                         | `HttpsService`: what the REST and GraphQL sources share                                                                                                                    |
| `src/execution/infrastructure/http/rest-source.ts`                                                                           | `RestSource`: registered `GET` and `POST` routes of one service                                                                                                            |
| `src/execution/infrastructure/http/graphql-source.ts`, `graphql-operation.ts`, `graphql-answer.ts`                           | `GraphqlSource`: registered queries of one service, and the reading of its answers                                                                                         |
| `src/execution/application/source-settings.ts`                                                                               | `SourceHost`, the profiles and `withSourceDefaults`, shared by all sources                                                                                                 |
| `src/execution/infrastructure/http/bounded-https.ts`                                                                         | `boundedHttps`: the single bounded HTTPS request used by both HTTP sources and by the coordination client                                                                  |
| `src/execution/infrastructure/grpc/source.ts`, `unary.ts`                                                                    | `GrpcSource` and the bounded TLS HTTP/2 transport for unary calls                                                                                                          |
| `src/execution/infrastructure/identity/oidc.ts`                                                                              | `OidcIdentityPort`                                                                                                                                                         |
| `src/execution/presentation/node/query-server.ts`, `problem.ts`                                                              | `QueryServer`, `QueryRequestHandler`, `publicProblem`, `accepts`                                                                                                           |
| `src/execution/presentation/node/exchange.ts`, `node-exchange.ts`, `web-exchange.ts`, `request-body.ts`                      | `QueryExchange` with the implementations `NodeExchange` and `WebExchange`; `readRequestBody`, `writeBounded`                                                               |
| `src/execution/presentation/node/create-pqe.ts`                                                                              | `createPqe`, `processAuthority`: builds and owns an engine with its sources, and the handler for an existing server                                                        |
| `src/execution/presentation/node/request-drain.ts`                                                                           | `RequestDrain`: the requests in progress and the order of a shutdown                                                                                                       |
| `src/execution/presentation/node/error-log.ts`                                                                               | `errorLog`: the default `onError` of `createPqe`                                                                                                                           |
| `src/execution/presentation/protocol/ndjson.ts`                                                                              | `ndjsonEncoder`                                                                                                                                                            |
| `src/execution/presentation/node/control-server.ts` and its two diagnostics files                                            | `ControlServer`, the private HTTPS surface of the coordinator; its commands are described in [Coordination](coordination.md)                                               |
| `postgres/fenced-pool.ts`, `http/https-milestones.ts`, `http/control-budget.ts`, `http/operation-identity.ts` (same folders) | Transport support shared with the coordination adapter and the delivery provider; `PostgresSource` does not use `FencedPostgresPool`                                       |
| `postgres/database-timing.ts`, `postgres/database-query-observation.ts`                                                      | `BoundedDatabaseTimings`: the slow statements of a fenced pool; `DatabaseQueryObservation`: which backend ran a statement of the coordination store                        |

Only `createPqe` composes anything here: an engine from the queries, sources and identity of its host ([below](#the-facade)). `createReferenceRuntime` in `src/reference/runtime.ts` builds the two sources, the identity port, the encoder and the `QueryServer`; `src/reference-control/runtime.ts` builds the `ControlServer` (see [Reference runtime](reference-runtime.md)). The package entries `src/exports/postgres.ts`, `http.ts`, `node.ts`, `oidc.ts` and `coordination.ts` re-export the public classes for `@pqe-pro/source-postgres`, `@pqe-pro/source-http`, `@pqe-pro/node`, `@pqe-pro/oidc` and `@pqe-pro/coordination`. The `src/exports/mysql.ts` and `grpc.ts` entry points serve `@pqe-pro/source-mysql` and `@pqe-pro/source-grpc`. Applications register those sources in their own composition.

Every packaged source accepts `failureScope` in its configuration and defaults to `"engine"`. An adapter with unproven work stays unhealthy; the setting decides whether that closes the engine or only the source ([contained debt](query-execution.md#debt-quarantine-and-why-a-timeout-proves-nothing)). `PostgresSource` takes its `PhysicalOperations` from the composition, so a contained one needs its own instance.

Every packaged source also accepts `tenantCapacity`, from 1 to `capacity`, which is the default. It limits [the share of one tenant](query-execution.md#two-admissions-and-the-transfer-between-them). Only the engine enforces it; the adapter passes the number on. The same holds for `optionalAdmission` and `breaker`.

## Defaults and profiles

The exported configuration schemas are strict and complete. The constructors accept less: `withSourceDefaults` fills in what is missing, and then the strict schema checks the result, so a default can never widen a limit. A given field always wins, and `undefined` counts as missing.

| Setting                             | `standard`                                  | `scarce`                   |
| ----------------------------------- | ------------------------------------------- | -------------------------- |
| `capacity`                          | 8 for HTTP, REST and GraphQL, 6 for others  | 2                          |
| `rootReserve`                       | A quarter, at least 1; 0 with a single slot | 0                          |
| `maxQueuedTasks`                    | 32                                          | 0                          |
| `maxDurationMs`                     | 1500                                        | 1500                       |
| `optionalAdmission`, `failureScope` | `queue`, `engine`                           | `reject_if_busy`, `source` |
| `breaker`                           | None                                        | 20 samples, 0.5, 5000 ms   |

`HttpSource`, `RestSource`, `GraphqlSource` and `PostgresSource` also accept a `SourceHost`, the argument that `createPqe` passes to `sources`. They take the generation from it, and `PostgresSource` creates its own `PhysicalOperations`. The marker, the major version and the row-level security relations have no default: they are proofs, and a guess would prove nothing. Decision: [ADR 011](../adr/011-simpler-sources.md).

## Reasons for wrong requests

An `UPSTREAM_ERROR` in the category `rejected` carries a `cause` when the service says that the request itself is wrong. The engine [reports it to the host](query-execution.md#rejections-and-error-codes); the client sees the bare code, and the breaker does not count it.

| Adapter                                   | With a cause                                                                                                             | Text                                                         |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| HTTP, REST                                | 3xx and 4xx except 408 and 429                                                                                           | `HTTP 400`, for REST with the registered route               |
| GraphQL                                   | A refused query; a field that failed with a code that is not the service's; the statuses above                           | `GRAPHQL_FIELD_FAILED: product product.price NOT_FOUND`      |
| HTTP, REST, GraphQL, gRPC, Redis, MongoDB | A refused certificate (`certificateFailure`)                                                                             | The error code of Node, such as `CERT_HAS_EXPIRED`           |
| gRPC                                      | `INVALID_ARGUMENT`, `PERMISSION_DENIED`, `UNIMPLEMENTED`, `UNAUTHENTICATED`                                              | Status and method path                                       |
| Redis                                     | `NOAUTH`, `WRONGPASS`, `NOPERM`, `WRONGTYPE`                                                                             | The code                                                     |
| MySQL                                     | The closed lists `accessMistakes` and `statementMistakes` in `connection.ts`; a different server                         | The code, and the message only for statements                |
| MongoDB                                   | The closed list `mistakes` in `failure.ts`; a missing collection; a user with too many privileges; an unsupported server | `MONGODB_REFUSED: prices 13 Unauthorized`, never the message |
| PostgreSQL                                | SQLSTATE class 42                                                                                                        | `SQLSTATE` with code and message                             |

MySQL needs lists because its SQLSTATE class 42 also holds "too many connections of this user", which is overload. 408, 429 and 5xx count as failures of the service and have no cause.

## Redis

The [Redis example](../../packages/README.md#redis-reads) shows the server registry. Each tenant in `redisSourceConfigSchema` needs a unique namespace and a distinct non-default ACL user. Allow only the registered reads on that namespace, for example `~blue:* +get +hmget` for blue. The trusted context selects the tenant. Authorize each ID before calling the source. Use a direct IP and a DNS name matching the server certificate.

One operation authenticates over its own TLS connection and sends a single registered read. GET takes one ID. HMGET takes up to 50 unique IDs. Both preserve empty strings, missing values and order. The adapter accepts UTF-8 bulk strings and bounds the command to 16 KiB and the RESP2 response to 64 KiB including framing. It never redirects, retries or reuses a connection.

The capacity scope is `local_io`. A close event proves local release. Missing close confirmation keeps the slot as debt. An interrupted read after dispatch without a terminal reply records one unknown remote outcome. An authentication failure dispatches no business read.

## gRPC

`@pqe-pro/source-grpc` exports `GrpcSource`, `grpcSourceConfigSchema` and `GrpcMethod`. Register one source with the engine for each trusted TLS endpoint. Each method entry declares an ID, its `/package.Service/Method` path, request and response schemas and Protobuf encode/decode functions. Invoke the registered method with `context.call(sourceId, { method, input }, outputSchema)`. The application authorizer chooses which data the caller may request.

The source opens one TLS HTTP/2 session per in-flight unary RPC and closes it at completion. Its deadline is sent in `grpc-timeout`. The request is capped at 16 KiB and the reply at one uncompressed gRPC message of at most 64 KiB. The response needs both a valid gRPC terminal status and, on success, a valid decoded message. The endpoint, CA and optional service authorization header come from server configuration.

The capacity scope is `local_io`. Cancellation closes the local stream and the slot stays charged through local session closure. An interrupted call without confirmed gRPC status records an unknown remote outcome. An unconfirmed local close records debt. CI tests against a separate TLS server built with `@grpc/grpc-js`.

## MySQL 8.4

`@pqe-pro/source-mysql` exports `MysqlSource`, `mysqlSourceConfigSchema` and the `MysqlVariant` type. Add a source instance to the engine's `sources` and pass `{ variant, parameters }` to `context.call`. Define each variant in server code as a single `SELECT` with MySQL prepared-statement placeholders, a parameter schema, a row schema, `maxRows` and `maxBytes`. The adapter selects the account and default database by the verified `context.tenantId`. A caller cannot choose tenant credentials or submit SQL.

Configure a direct MySQL 8.4 DNS endpoint matching the TLS certificate, its CA and the expected server UUID. Each tenant needs a distinct account and schema. Grant the reader only the necessary `SELECT` privileges on its own schema and `SELECT` on `performance_schema.processlist`. Keep the Performance Schema enabled and sized for all server connections. Do not grant `PROCESS`, `CONNECTION_ADMIN`, write access or access to other tenant schemas. MySQL grants are the isolation boundary. Keep credentials in the server configuration.

Each active slot can open two connections, one worker and one control, with no connection reuse. Size the database connection budget for two connections per configured source slot. Before dispatch the adapter checks the server, account, database and connection identity, and the control connection must see both sessions. The worker executes the statement in a read-only transaction and rolls it back. On failure or cancellation, the control connection sends `KILL CONNECTION` for the validated worker ID. If cancellation interrupts the wait for `acquired`, cleanup stops the worker immediately. The slot stays held until the original registration finishes and the same control connection has observed its own session present and the worker absent. The facade then requires the durable settlement acknowledgement before releasing admission. If the cleanup deadline expires or the evidence is unavailable, the source remains unhealthy and retains the slot as debt. The built-in PostgreSQL recovery probe does not reconcile MySQL debt.

The pinned mysql2 driver receives at most 64 KiB of uncompressed MySQL packet data per exchange, including headers and metadata. The adapter uses prepared-statement row events, validates rows as they arrive and enforces both variant limits before retaining them. An over-limit or invalid response fails the whole operation. Use smaller SQL projections or bounded pagination where a result would exceed the limit.

## MongoDB

`@pqe-pro/source-mongodb` exports `MongodbSource`, `mongodbSourceConfigSchema` and `param`. It uses no driver: `MongodbConnection` speaks one message type over TLS, and `bson` encodes the documents. The reasons and the measurements are in [ADR 016](../adr/016-mongodb-source.md), the use is in the [package guide](../../packages/README.md#mongodb).

**Queries.** `CompiledQuery` checks a registered `find` or `aggregate` once, at construction. The list of stages is closed, `$where`, `$function` and `$accumulator` are refused at any depth, and every collection has a fixed name, which `views` maps to the view of the tenant. A value enters only where `param` stands. Where MongoDB would evaluate an expression, the value is wrapped in `$literal`, because a text such as `$price` would otherwise name a field. Parameters that are missing, unused or of the wrong form fail the call before a slot is taken.

**Sign-in.** Each connection belongs to one tenant for its whole life. After `hello` and SCRAM-SHA-256 the source reads the privileges of the user and refuses one that can write, read another database, or read what belongs to other tenants of a shared database. The names of the collections are checked once per tenant and query, because MongoDB answers a query on a missing collection with no rows. The hosts of the configuration are asked in turn for the wanted role; a name that a server suggests is never used.

**Connections.** At most `capacity` working connections exist, for all tenants together. A clean one is kept for 10 seconds for the next call of its tenant. Every command carries `maxTimeMS` with the remaining time, and `limit` is `maxRows + 1` with a larger `batchSize`, so the server closes the cursor with its first answer. `MongodbConnection` reads the length of an answer first and closes the connection when it exceeds 64 KiB.

**Settlement.** The proof is the final answer on the working connection.

| Event                                                              | What the source does                                                                                                                     | Result                                        |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| Cancellation or deadline                                           | Opens a control connection to the same server process, finds the command by its connection ID, sends `killOp`, waits at most `cleanupMs` | Settled with the answer, otherwise debt       |
| Connection lost after the command was sent                         | The same search                                                                                                                          | Settled if it was seen and is gone, else debt |
| Another server process at the same address                         | Nothing can be asked about the old one                                                                                                   | Debt                                          |
| An answer above the limit, or one that ended early with a cursor   | Ends the cursor with `killSessions` for its own session                                                                                  | Settled if confirmed, else debt               |
| A failure while connecting or signing in, before any query is sent | Closes the socket                                                                                                                        | Settled                                       |

A missing connection proves nothing: 8.3 and 9.0 do not list idle connections. MongoDB 7.0 does not interrupt one long expression, so such a query can outlast `cleanupMs` and leave debt.

## Language

| Term                     | Meaning                                                                                                               | Defined in                                            |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| source                   | One registered physical data source with its own capacity, queue and duration bound                                   | `SourceAdapter` in `application/generic-contracts.ts` |
| capacity scope           | What a source's capacity claims to cover: `local_io` or `local_and_remote`                                            | `SourceAdapter.capacityScope`                         |
| reservation              | A local slot taken before the durable acknowledgement; taking it opens no connection and sends nothing                | `SourceReservation`                                   |
| acquired acknowledgement | `context.acquired(identity)`: the adapter reports the physical resource it holds before it starts business work       | `SourceContext`                                       |
| settled, debt            | The adapter's report on the physical work: positively finished, or still uncertain and therefore still charged        | `SourceSettlement`                                    |
| unknown remote outcome   | A dispatched HTTP request whose remote result was never learned                                                       | `SourceSettlement.unknownRemoteOutcomes`              |
| physical intent          | A durable record taken through `PhysicalOperations.run` before startup, cancel or probe work                          | `application/physical-operations.ts`                  |
| session binding          | The triple of driver connection, TLS socket and backend key that identifies one PostgreSQL session                    | `PhysicalSessionBinding` in `postgres/source.ts`      |
| backend key              | Process ID and secret from the server's BackendKeyData message; a CancelRequest must quote both                       | `backendKey` in `postgres/tls-cancel.ts`              |
| absence proof            | A query on a separate probe connection showing that a backend with a given process ID and start time no longer exists | `PostgresSource` (`#absent`)                          |
| SQL variant              | One registered, fixed SQL text with parameter and row schemas and row and byte caps                                   | `SqlVariant` in `application/sql-variant.ts`          |
| receipt                  | The provider's proof of settlement: provider ID, operation ID and revision                                            | `statusSchema` in `http/source.ts`                    |
| public problem           | The only error body a client can receive before the first event: `type`, `title`, `status`, `code`, `requestId`       | `publicProblem` in `presentation/node/problem.ts`     |
| interruption             | A response that ended without its terminal write; the client sees EOF without `complete`                              | `QueryServer` (`transport: "interrupted"`)            |

## Model

### PostgreSQL source

`PostgresSource` implements `SourceAdapter` with `kind: "postgres"` and a fixed `capacityScope` of `local_and_remote`; `SourceFacades` refuses to register a PostgreSQL adapter with any other scope.

**Pools.** The business pool has `max = min = capacity` connections, all opened over TLS with the configured CA and server name, certificate verification on and TLS 1.2 as the minimum. Each connection starts with `default_transaction_read_only=on`, an idle-in-transaction timeout, a transaction timeout and `timezone=UTC`, and carries the runtime generation in its `application_name`. A separate probe pool of one connection exists only to produce absence proofs.

**Readiness.** `verify()` checks out every business connection and the probe connection, each under its own `startup` physical intent. For each session it reads the backend process ID and start time, database, role, server version and the `pqe_meta.identity` marker, and requires that they match the configuration, that the server major equals `expectedMajor` (17 or 18), and that `pg_backend_pid()` equals the process ID in the backend key. A mismatch there means a pooler sits in between and fails with `DIRECT_POSTGRES_BACKEND_REQUIRED`. After the acquired acknowledgement it requires a read-only role without superuser, `BYPASSRLS`, `CREATEDB` or `CREATEROLE`, and that every relation in `rlsRelations` exists, has row-level security enabled and forced, is not owned by the session role, and is read only through permissive policies that reference `pqe.tenant_id` (see [data model](data-model.md)). Only when all sessions pass are the business sessions seeded into the inventory. Any failure destroys every held checkout and reports debt. `verify()` then rejects with `POSTGRES_STARTUP_UNCONFIRMED`, whose `cause` (`startupReason`) says why: a connection or TLS error code, an SQLSTATE with the message for classes 28, 3D and 42, the names of what differs, or `UNKNOWN`.

**Leases.** The verified business sessions stay checked out for the life of the source and are owned by `PostgresSessionInventory`, one per slot. `reserve()` takes a slot through a fair queue with a root reserve, opens nothing, and returns the session's identity as `registeredIdentity`; its `start` may be called once, with the same request, operation, kind, tenant, deadline and clock. A slot is returned only after the operation is physically settled. A slot whose session was destroyed is vacant: the next operation connects a replacement, validates it with the same checks, and the inventory adopts it only after a clean completion.

**One operation.** On one client the adapter runs: binding check, acquired acknowledgement, `BEGIN READ ONLY`, one `set_config` statement, the business statement, `ROLLBACK`. The deadline and the cancelled flag are rechecked before `BEGIN`, before the settings and before the business statement, and the session binding is rechecked after the acknowledgement and after the settings. Rows are validated one at a time against the variant's row schema; exceeding the row or byte cap fails the call as `INVALID_RESULT` and cancels the statement. The caller never gets a driver error: `callerFailure` replaces it with `UPSTREAM_ERROR` and a category for the breaker: no SQLSTATE is `transport`, classes 08, 53, 57, 58 and XX are `server`, all others `rejected`. A `cause` goes along for a refused row and for SQLSTATE class 42, a statement that the server rejects as wrong, so that the host learns of its own mistake.

**Transaction-local scope.** The `set_config` statement sets five values with `is_local = true`, so they end with the transaction and cannot reach the next tenant on the same session: `pqe.tenant_id` (the tenant of the call context), `statement_timeout` (the remaining budget, capped by `maxDurationMs`), `lock_timeout`, `idle_in_transaction_session_timeout` and `transaction_timeout`. `pqe.tenant_id` is the only thing the adapter hands to row-level security: policies compare a row's tenant with `current_setting('pqe.tenant_id', true)`. The adapter verifies that the policies exist and are forced; it never creates them ([Data model](data-model.md)).

**Driver pin.** `package.json` pins `pg` to 8.23.1, and `bounded-client.ts` refuses to load unless `pg` is 8.23.1, `pg-pool` is 3.14.0 and `pg-protocol` is 1.16.1. The pin exists because the adapter depends on driver internals that are not public API: it replaces `connection.attachListeners` to put `PostgresFrameGuard` in front of the parser, reads `processID` and `secretKey` for the backend key, and reads `_ending`, `_ended`, `_queryable` and `connection.stream` to judge a session. `FencedPostgresPool` also recognises the driver's exact queue-timeout error. A different driver version can change any of these silently, so a driver upgrade, a new server major, a pooler or a change of TLS path is a qualification boundary: the native suites must pass again before the result is trusted, and a dependency upgrade needs the human's decision ([AGENTS.md](../../AGENTS.md), "Ask first").

**Cancellation.** Direct cancellation or `close()` before result delivery suppresses a successful result with `CANCELLED` even if the SQL or rollback has already finished. An interrupted statement (57014) after cancellation also reports `CANCELLED`. Without a cancellation request, the statement timeout keeps its deadline classification. `cancel()` and `close()` immediately withdraw a direct start waiting in the local inventory. Once driver checkout, metadata, acknowledgement or transaction setup is in flight, `cancel()` records intent; those control statements are never cancelled. While the business statement is active it takes a `cancel` physical intent, rechecks that the statement is still active, and calls `sendTlsCancel`. That function opens a new TCP connection, sends an SSLRequest, requires the answer `S`, completes a TLS handshake verified against the configured CA and server name, sends the CancelRequest with the backend key, and succeeds only when the server ends the TLS stream. `ROLLBACK` waits until that transport has finished, so a late cancel cannot hit a later statement.

**Settlement.** The cancel transport closing proves that the request was delivered, not that the statement stopped: PostgreSQL gives no acknowledgement of a CancelRequest. So an operation that was cancelled, cut off, failed or could not roll back never returns its session to the inventory. The client is destroyed, and the adapter asks the probe connection whether a backend with that process ID and start time still exists on the server carrying the expected marker. Because PostgreSQL removes a backend from `pg_stat_activity` only once its process has exited, which can lag the client-side close, the probe repeats the question every 25 ms within its 500 ms deadline. Only a positive "absent" settles the operation. A failed cancel transport, a failed probe or an unknown backend identity leaves debt: the slot stays held, `healthy()` turns false, and nothing in this adapter clears it for the life of the process. `close()` cancels and awaits the original operations and ends the pools; it does not turn debt into settlement.

### HTTP source

`HttpSource` implements `SourceAdapter` with `kind: "http"`. It has no `reserve`; it publishes `intentIdentity` so the durable intent can name the provider operation before dispatch.

**One fixed endpoint.** The upstream allowlist is the configuration itself: a single `https:` URL without credentials, query or fragment, rejected otherwise at construction. No request input contributes to the host or path. The bearer token, CA and optional server name also come from configuration.

**Transport.** `boundedHttps` sends one request and never follows a redirect: any status other than 200 is a failure ([GraphQL](#graphql-source) reads more), classified `server` for 408, 429 and 5xx and `rejected` otherwise. It asks for `accept-encoding: identity`, accepts only `application/json` (for `RestSource` and `GraphqlSource` also `application/*+json`) with identity or gzip encoding, counts decoded bytes while reading and fails with `RESPONSE_LIMIT` at the cap, then parses with bounded depth, key count and array length. It writes the request only on an authorized TLS socket, and its promise settles only after the request and response streams have closed.

A rejected acquisition skips dispatch and decoding even if the rejection carries no reason. The source detaches the abort listener, releases the active slot and accounts for any debt before resolving `settled`.

`businessRequests` counts HTTP emission attempts, including a possible partial write. A transport failure proven to precede emission reports local settlement with zero unknown remote outcomes after request and response streams close. It neither counts a business request nor starts remote cancellation or status polling. Uncertain failures retain conservative accounting.

**Capacity scope.** The declaration is fixed at registration and decides what the source may claim:

| Declaration        | Extra configuration                                              | On failure after dispatch                                                                                                                                        | What it may claim                                                                                              |
| ------------------ | ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `local_io`         | none                                                             | Reports `settled` with `unknownRemoteOutcomes: 1`                                                                                                                | Local sockets and waiting are released. Nothing about whether the provider stopped or what it cost             |
| `local_and_remote` | `providerId`, `conformanceDigest`, `remoteDurationMs`, `guardMs` | Reports debt, posts `/cancel`, then polls the operation status until a matching settled receipt arrives or the settlement window closes; without a receipt, debt | Remote work is finished, but only on the evidence of a schema-valid receipt naming this provider and operation |

For `local_and_remote`, readiness (`verify()`) requires the provider's `/v1/capabilities` to report the same provider ID and conformance digest, protocol version 1, durable tombstones and a duration bound no larger than `remoteDurationMs`; a successful business call must itself return a matching settled receipt. Aborting the local request is never treated as remote settlement in either scope. The provider side of this contract is in [Delivery provider](delivery-provider.md).

**Codec injection.** The constructor's third argument is a codec with `encode` and `decode`. `encode` runs on the task input before the request is built and `decode` on the upstream value before it is returned. This is the point where a context adapts its own wire shape without `src/execution` importing it; the reference runtime passes `catalogDeliveryCodec`.

### Sources for one HTTPS service

`RestSource` and `GraphqlSource` extend `HttpsService`, which holds what they share: the settings with `httpsServiceShape`, the connections, `capacityScope: "local_io"`, the token, and the start, settlement and close of a call. It uses the same `boundedHttps`. Each source adds only the way from a call to a request, and `GraphqlSource` the reading of the answer.

- **Refusals before dispatch** are `INVALID_RESULT` with a `cause` that names the registered route or query, never a value. They reach the host.
- **A failure after dispatch** counts one unknown remote outcome, as for `HttpSource`. An answer that arrived leaves nothing unknown, even if its content fails the call.
- **`token`** may be a function. It runs once per call and must return at once; a promise or an invalid header value is refused.

### REST source

- **Routes are registered text**, such as `product: "GET /products/{id}"`. `parseRoute` accepts `GET` and `POST`, refuses a path that a URL parser would change, and keeps the literal parts apart from the names.
- **A call names a route and supplies values.** Every place needs exactly one value. `#pathname` encodes it and refuses one that would change the route ([security rules](../engineering/security.md#upstream-http-calls)). Query values are appended in order; a list repeats its name.
- **404 is `null`**, read to the end so that the connection survives. The loader decides with its schema whether that is allowed.

### GraphQL source

`GraphqlSource` posts registered queries to one address. Decision: [ADR 015](../adr/015-graphql-source.md).

- **Operations are registered text.** `queryName` in `graphql-operation.ts` scans each one at construction: exactly one operation, a `query`, with balanced brackets. It is no parser; the service validates the rest. A call names an operation and supplies `variables`.
- **The body decides.** `boundedHttps` hands over every 2xx, and a 4xx except 408 and 429 only with `application/graphql-response+json`, because another body can come from a proxy. `readGraphqlAnswer` in `graphql-answer.ts` turns it into `data` or a failure.
- **An error fails the call**, unless the call asks for `partial`. Then the loader gets `data` and the path and code of every error. The call still fails if `data` is missing or `null`, or if every root field is `null` and every error is the service's, so that an outage counts for the breaker.
- **The code decides the category.** `server` if every error has one of the codes in `serviceErrors`, there or in the settings, or no code after the query ran; otherwise `rejected` with a `cause`. The code comes from `extensions.code` or `type`.
- **No text of the service is passed on.** Messages can quote variables. Paths, codes and locations are kept only in the form of names and numbers.

### Identity adapter

`OidcIdentityPort` implements `IdentityPort` with no sources and `maxBusinessCalls: 0`: it verifies a JWT against a local key set and never touches the network. It accepts only a `Bearer` header with three base64url segments, a `JWT` type and a known `kid`, verifies issuer, audience, algorithm (RS256 or ES256), expiry and maximum token age, and requires the claims `sub`, `tenant_id` and `scope_version`. Each registered query names one further claim and a schema (`IdentityProjection`); that claim becomes the host context. Every failure is reported as `AUTHENTICATION_FAILED` with no detail, unless the call's deadline has already expired. The wall clock used for token times is injected.

### Presentation

**Routes.** `QueryServer` is an HTTPS server over `GenericQueryEngine` with a closed route list:

| Route                                                     | Behaviour                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `POST /v1/query/ndjson`                                   | Progressive delivery: one NDJSON line per engine event                                                     |
| `POST /v1/query/json`                                     | Aggregate delivery: collects the events, validates the complete public snapshot, returns one JSON document |
| `POST /v1/enrichment`                                     | Second request of the root-plus-enrichment variant; one JSON document                                      |
| `GET /health/live`, `GET /health/ready`                   | Liveness; readiness is 200 only when the server is not draining and the engine is ready, otherwise 503     |
| `GET /metrics`, `/metrics/summary`, `/metrics/prometheus` | Served only if the host supplies the callback, which also authenticates the caller                         |

Every response carries `x-pqe-request-id` (a server-generated UUIDv7), `cache-control: no-store` and `x-content-type-options: nosniff`. The raw `Authorization` header is passed to the engine as identity evidence; the server does not interpret it. A host may replace it with the `evidence` option, a function of the request that returns plain data.

**Terminal observation.** After acknowledging the transport and awaiting both `finished` and `cleanupDone`, the handler reports one frozen [terminal record](shared-and-telemetry.md#telemetry-model) through the engine's optional `telemetry.terminal` method. A server-specific `onTerminal` overrides this default. A failed observer cannot cause a second call. Pre-initial failures with a handle are included. Health, metrics, unknown routes and admission refusals before a handle exists have no terminal record.

**Rejections.** Before the first event, a failure becomes one `application/problem+json` body built by `publicProblem`, sent with `connection: close` (and `www-authenticate: Bearer` for 401). Only the codes below can appear; messages, causes, SQL and upstream bodies have no path to the client. The engine reports its failures to `onError` itself; the handler reports only what fails outside of it, such as a metrics callback or the final JSON answer.

| Status | Codes                                                                                              | Internal causes mapped to them                                                                           |
| -----: | -------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
|    400 | `INVALID_REQUEST`, `INVALID_CURSOR`, `UNSUPPORTED_PROTOCOL`                                        | Malformed body or groups; a `QueryRejection` with that code                                              |
|    401 | `UNAUTHENTICATED`                                                                                  | `AUTHENTICATION_FAILED`, oversized identity evidence                                                     |
|    403 | `FORBIDDEN`                                                                                        | `QueryRejection`                                                                                         |
|    404 | `QUERY_NOT_FOUND`, `NOT_FOUND`                                                                     | `QueryRejection` for an unregistered query; `NOT_FOUND` for a path or method no route serves             |
|    406 | `NOT_ACCEPTABLE`                                                                                   | `Accept` excludes the route's media type                                                                 |
|    413 | `REQUEST_TOO_LARGE`                                                                                | Body over the limit                                                                                      |
|    415 | `UNSUPPORTED_MEDIA_TYPE`                                                                           | Not `application/json`, or any `content-encoding`                                                        |
|    429 | `RATE_LIMITED`                                                                                     | The tenant or principal has as many active requests as the engine limits allow. No `Retry-After` is sent |
|    502 | `UPSTREAM_ERROR`                                                                                   | Root source failure or invalid source result                                                             |
|    503 | `OVERLOADED`                                                                                       | Admission overload, source debt, open breaker, disabled feature, engine not ready, any `AuthorityError`  |
|    504 | `PREPARATION_TIMEOUT`, `ROOT_TIMEOUT`                                                              | Preparation or admission deadline; a root, upstream or task deadline                                     |
|    500 | `INVALID_IDENTITY_RESULT`, `INVALID_AUTHORIZATION_RESULT`, `INVALID_ROOT_RESULT`, `INTERNAL_ERROR` | `QueryRejection`; anything unrecognised becomes `INTERNAL_ERROR`                                         |

After the response headers are sent the status cannot change: any later failure destroys the socket, and the client observes an interruption.

**NDJSON framing.** `ndjsonEncoder` implements the application port `EventEncoder`: one `JSON.stringify` of the event followed by a line feed. It is injected into the engine, which encodes each event once and hands the server the event together with its bytes; the server only writes them. The stream response is `application/x-ndjson` with `x-accel-buffering: no`. The wire events and the client parser are in [Protocol and clients](protocol-and-clients.md).

**One handler, two transports.** `QueryRequestHandler` talks to a `QueryExchange`: one request with its response. `NodeExchange` wraps the request and response of Node, `WebExchange` a Web `Request` and the `Response` that `Pqe.fetch` returns. Routes, admission, limits, deadlines and problem documents are the same code for both.

**Web streams.** The stream of a `WebExchange` buffers nothing. A write hands over its chunk and settles when the host asks for the next one, which is the only proof of delivery that a Web stream gives. If the host asks for nothing within the write limit, the stream fails with an `AbortError` and the write with `WRITE_FAILED`, as with a slow reader below. So `finished` means that the host took every byte, not that the operating system did. The `Response` promise always settles: an exchange that ends before its start answers 503. The body is read through its reader, because only `cancel()` of the reader ends a body that never arrives.

**Backpressure in Node.** `writeBounded` is the only writer. When `response.write()` returns false it stops and waits for exactly one of `drain`, `close`, `error` or the write-idle timeout. On anything but `drain` it destroys the response and fails with `WRITE_FAILED`; the handler then cancels the execution, and the engine's cleanup proceeds without the client. The loop asks the engine for the next event only after the previous write resolved, so a slow reader slows the stream instead of growing a buffer. The terminal `end()` is bounded the same way by the terminal write grace. `PostgresSource` resolves a result only after its `ROLLBACK`, so no transaction is open while a client reads.

**Drain and shutdown order.** `QueryServer.close()` and `Pqe.close()` share `RequestDrain`. It is idempotent and runs in this order:

1. Mark the server as draining: readiness answers 503 and new query requests are refused with 503. Close engine admission, leaving accepted executions running (`engine.drain(false)`).
2. Stop accepting connections and close idle ones.
3. At `drainMs`, cancel the accepted executions with `server_shutdown` and drain source admission (`engine.drain()`).
4. At `hardCutoffMs`, close all remaining connections and responses.
5. Wait for the listener to close and for every request handler. A handler finishes only after both the logical outcome and the cleanup report of its execution have settled.
6. If the engine still owns executions, record `quarantined` and reject with `DRAIN_OWNERSHIP_UNCONFIRMED`; otherwise record `released`.

Only after `close()` resolves does the reference runtime close the HTTP source, the PostgreSQL source and the coordination client, in that order ([Reference runtime](reference-runtime.md)). Each step emits an `onDrain` record; observers cannot change ownership.

### The facade

`createPqe` is the short way to the same parts. It adds no guarantee and removes none; the raw classes stay public.

- **Start.** It builds the registry, calls `sources` with the clock, the generation and the authority of the engine, builds the engine, and verifies all sources. If any step after the creation of the sources fails, it waits until every verification has settled, closes every source and rejects with the original error. `SOURCE_CLOSE_FAILED` carries all errors if closing fails too.
- **Identity.** A function of the request becomes the `evidence` of the request handler, and a small `IdentityPort` passes its result to the engine, which validates it. `null` is 401. Every other result that is not a verified identity fails closed with 500. An `IdentityPort` is used as it is, with the `Authorization` header.
- **Authority.** `processAuthority` admits every operation and records nothing, so all limits count per process and a restart forgets unproven work.
- **`handler`** serves the three `POST` routes through the same `QueryRequestHandler` as `QueryServer`. Every other request goes to `next()`. A body that has already been read is an error of the host (`REQUEST_BODY_ALREADY_READ`), because the bounded parser needs the original text.
- **`fetch`** serves the same routes for a Web `Request`. It counts the path from its end, because the router of the host has already chosen it, and answers 404 to everything else. A body that was read or locked is the same error of the host, reported to `onError` with a 500. The request type of `identity` decides whether `handler` or `fetch` exists in TypeScript.
- **`listen`** opens the same bounded HTTPS listener as `QueryServer`, with its two health routes and without metrics routes. It works once; a failed start can be repeated.
- **`onError`** goes to the engine. Without it, `errorLog` writes the message and stack of the error and of up to four causes to `console.error`, at most three entries per query, stage and group in ten seconds, and then says how many it left out. It holds one small counter per place and no timer.
- **`close`** drains the requests of the handler and of the listener together, and closes the sources only after the engine owns nothing. After `DRAIN_OWNERSHIP_UNCONFIRMED` the sources stay open.

**Test controls.** This layer has none. `QueryServer` exposes no fixture, fault, scenario or identity-default route, and `createReferenceRuntime` adds none. Only the [loopback test application](delivery-comparison.md) mounts scenario controls.

## Invariants

All of these are enforced in code at the named symbol. Test files directly under `tests/` run in the fast suite; files under `tests/pro/` are native tests that need a running stand ([Testing](../engineering/testing.md)).

| #   | Invariant                                                                                                                                | Enforced in                                            | Covered by                                                                                          |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| 1   | The module loads only with the pinned driver, pool and protocol packages                                                                 | Top of `postgres/bounded-client.ts`                    | `tests/consumers/driver-mismatch.mjs`                                                               |
| 2   | No backend frame over 65,536 bytes and no BackendKeyData other than the 12-byte form reaches the parser                                  | `PostgresFrameGuard`                                   | `tests/pro-wire.test.ts`                                                                            |
| 3   | A session is used only while it is the same authorized, open TLS socket with the same backend key that was verified                      | `PostgresSource` (`#sessionBinding`, `#cachedSession`) | `tests/pro-postgres-session-metadata.test.ts`                                                       |
| 4   | Readiness requires every business slot and the probe to be verified; a failure destroys every held checkout                              | `PostgresSource.verify`                                | `tests/pro-postgres-pool-readiness.test.ts`                                                         |
| 5   | Reserving a slot opens no connection and sends no SQL; a borrowed slot is not released before physical settlement                        | `PostgresSource.reserve`, `PostgresSessionInventory`   | `tests/pro-postgres-session-inventory.test.ts`                                                      |
| 6   | Tenant scope and timeouts are transaction-local and never reach the next tenant's statement                                              | `PostgresSource` (`#start`)                            | `tests/pro-postgres-session-metadata.test.ts`, `tests/pro/postgres.test.ts`                         |
| 7   | Cancellation during setup dispatches no business SQL; a CancelRequest is sent only while business SQL is active and never hits ROLLBACK  | `PostgresSource` (`#start`, `cancel`)                  | `tests/pro-postgres-cancellation.test.ts`                                                           |
| 8   | An uncertain operation is settled only by a positive absence proof for its exact backend; otherwise it is debt                           | `PostgresSource` (`#absent`)                           | `tests/pro-postgres-session-metadata.test.ts`, `tests/pro/postgres-races.test.ts`                   |
| 9   | An HTTP response is never redirected, and its decoded size and JSON structure are bounded                                                | `boundedHttps`                                         | `tests/pro/http.test.ts`                                                                            |
| 10  | A `local_and_remote` call is settled only by a matching provider receipt                                                                 | `HttpSource` (`#run`)                                  | `tests/pro/http.test.ts`, `tests/pro/provider-cancellation.test.ts`                                 |
| 11  | Identity comes only from a verified token and the trusted local key set                                                                  | `OidcIdentityPort.resolve`                             | `tests/pro-identity-cursor.test.ts`                                                                 |
| 12  | Only allowlisted problem codes are serialized; private error text is not                                                                 | `publicProblem`                                        | `tests/pro-problem.test.ts`, `tests/pro/boundary.test.ts`                                           |
| 13  | After `write()` returns false nothing more is written until drain; a timeout or close fails the write and destroys the response          | `writeBounded`                                         | `tests/pro/backpressure.test.ts`, `tests/pro-instrumentation.test.ts`                               |
| 14  | A Web response that its host does not read is interrupted at the write limit and its work cancelled; the caller always gets a `Response` | `WebExchange`, `Pqe.fetch`                             | `tests/pro-web-handler.test.ts`, `tests/consumers/next/handler.test.mjs`                            |
| 14  | Shutdown reports `released` only when the engine owns no execution                                                                       | `RequestDrain.close`                                   | `tests/pro/destructive-cutoff.test.ts`, `tests/pro/startup.test.ts`, `tests/pro-create-pqe.test.ts` |
| 15  | Sources are closed exactly once, after a failed start or after the engine owns nothing                                                   | `createPqe`                                            | `tests/pro-create-pqe.test.ts`                                                                      |
| 16  | A value of a call never changes a registered REST route, and no refusal repeats the value                                                | `RestSource` (`#pathname`)                             | `tests/rest-source.test.ts`                                                                         |
| 17  | An error in a GraphQL answer never becomes missing data unless the call asks for `partial`, and no reason repeats a text of the service  | `readGraphqlAnswer`                                    | `tests/graphql-source.test.ts`                                                                      |
| 18  | A `GraphqlSource` starts only with queries                                                                                               | `queryName`                                            | `tests/graphql-source.test.ts`                                                                      |

## Ports and adapters

| Application port                                              | Adapter                                                    | External system                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------- | ----------------------------------------------- |
| `SourceAdapter`, `SourceReservation` (`generic-contracts.ts`) | `PostgresSource`                                           | PostgreSQL 17 or 18 over TLS, through `pg`      |
| `SourceAdapter` (`generic-contracts.ts`)                      | `HttpSource`, `RestSource`, `GraphqlSource`                | One HTTPS upstream, through `node:https`        |
| `SourceAdapter` (`generic-contracts.ts`)                      | `MongodbSource`                                            | MongoDB 7.0 to 9.0 over TLS, through `node:tls` |
| `IdentityPort` (`generic-engine.ts`)                          | `OidcIdentityPort`                                         | None; local key set, through `jose`             |
| `EventEncoder` (`bounded-event-channel.ts`)                   | `ndjsonEncoder`                                            | None                                            |
| `ExecutionInput` callbacks `readRequest`, `readIdentity`      | `QueryRequestHandler`, for `QueryServer` and `Pqe.handler` | Node `https` server, or the server of the host  |
| `ControlEndpoint` (`coordination-service.ts`), as a consumer  | `ControlServer`                                            | Node `https` server                             |
| `Clock` (`ports.ts`)                                          | `systemClock` in `src/execution/infrastructure/clock.ts`   | `performance.now()` and timers                  |

The sources also consume two concrete application classes, `PhysicalOperations` and `FairAdmission`.

## Dependencies

- These layers import `src/execution/application`, `src/execution/domain`, `src/protocol`, `src/shared` and the packages `pg`, `mysql2`, `bson`, `jose` and `zod`. They import no catalog, work-items or reference code; `scripts/check-architecture.mjs` enforces that for everything under `src/execution`.
- The same script enforces that domain and application code never import these layers. Catalog and Work Items may not import them either; their SQL registries use the port `SqlVariant`. Other edges between outer layers are not checked. One exists by convention only: `control-server.ts` imports the header parser from `infrastructure/http/control-budget.ts`.
- Importers: the two runtimes, the package entries, the coordination adapter and the delivery provider store.

## Bounds, deadlines and ownership

| Bound                                                     | Value                                                                                                                                                        | Set by                                                         |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------- |
| PostgreSQL capacity, root reserve, queue                  | 1 to 6, 0 to 5, at most 128                                                                                                                                  | `postgresSourceConfigSchema`                                   |
| Connect and idle timeouts                                 | 250 ms, 10,000 ms                                                                                                                                            | Pool options in `PostgresSource`                               |
| Statement timeout                                         | Remaining budget, at most `maxDurationMs` (1 to 1,500 ms), at least 1 ms                                                                                     | `set_config` in `#start`                                       |
| Lock, idle-in-transaction, transaction                    | At most 200 ms, 1,500 ms, 2,500 ms                                                                                                                           | `set_config` in `#start`; the last two also as session options |
| Cleanup cutoff                                            | Task deadline plus `cleanupMs` (1 to 1,000 ms); destroys the socket, proves nothing                                                                          | `postgresSourceConfigSchema`                                   |
| Startup, cancel and probe intents                         | 1,500 ms per slot, 500 ms, 500 ms                                                                                                                            | `PostgresSource`                                               |
| Cancel transport                                          | 250 ms                                                                                                                                                       | `sendTlsCancel` argument                                       |
| Rows and bytes per result                                 | `maxRows` at most 50; bytes at most `maxBytes` and never over 65,536                                                                                         | `SqlVariant`, `#rows`                                          |
| Request parameters                                        | At most 64 values, 16,384 bytes                                                                                                                              | `requestSchema`, `#start`                                      |
| HTTP capacity, queue, duration                            | 1 to 32, at most 128, 1 to 20,000 ms; with `local_and_remote` 1 to 1,500 ms                                                                                  | `httpSourceConfigSchema`, `maxServiceCallMs`                   |
| REST and gRPC duration; MySQL, MongoDB and Redis duration | 1 to 20,000 ms; 1 to 1,500 ms                                                                                                                                | The configuration schemas                                      |
| HTTP request and response bodies                          | Request 16,384 bytes; response `maxBodyBytes` (128 to 65,536) after decoding                                                                                 | `boundedHttps`, `httpSourceConfigSchema`                       |
| Remote settlement window                                  | Later of start and deadline, plus `remoteDurationMs` plus `guardMs`; calls 250 ms                                                                            | `HttpSource` (`#run`)                                          |
| Bearer token, key set, host context                       | 8,192 characters; 4 keys and 16,384 bytes; 4,096 bytes                                                                                                       | `OidcIdentityPort`                                             |
| Query request body                                        | 16,384 bytes; JSON depth 8, 256 keys, 50 array items, 4,096 nodes                                                                                            | `readRequestBody`                                              |
| One write; JSON response                                  | 524,288 bytes; metrics summary 65,536; Prometheus text 262,144                                                                                               | `writeBounded`, `QueryServer`                                  |
| Write-idle timeout, terminal write grace                  | 250 ms, 100 ms until the first event, then the registered query's policy                                                                                     | `referencePolicy`, `QueryServer`                               |
| Server sockets                                            | 256 connections, 64 requests per socket, 3,000 ms idle or the longest time of the running query plus 1,000 ms, 8,192-byte headers; not for a mounted handler | `createQueryListener`                                          |
| Drain                                                     | `0 <= drainMs < hardCutoffMs <= 10,000`; `createPqe` defaults to 2,000 and 5,000                                                                             | `RequestDrain` constructor                                     |

Ownership rules that apply here are in [Resource ownership](../engineering/resource-ownership.md). In short: every operation stays registered with its source until its settlement promise resolves, abort listeners are removed on every path, and a logical timeout or cancellation never returns a slot by itself.

## How to change it

| Change                                             | Read first                                                                                                                   | Tests that cover it                                                                                                                       |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Add or change a SQL variant                        | `SqlVariant` checks in the `PostgresSource` constructor; the owning context's registry                                       | `tests/pro/postgres.test.ts`, `tests/pro/domains.test.ts`                                                                                 |
| Change scope settings or timeouts                  | `#start` in `postgres/source.ts`; [Data model](data-model.md)                                                                | `tests/pro-postgres-session-inventory.test.ts`, `tests/pro/postgres-races.test.ts`                                                        |
| Change cancellation or settlement                  | `cancel` and `#absent` in `postgres/source.ts`; `tls-cancel.ts`                                                              | `tests/pro-postgres-cancellation.test.ts`, `tests/pro/postgres.test.ts`                                                                   |
| Upgrade `pg` or support another server major       | `bounded-client.ts`, `#sessionBinding`, `backendKey`; ask the human first                                                    | `tests/pro-wire.test.ts`, `tests/consumers/driver-mismatch.mjs`, every native PostgreSQL suite                                            |
| Change HTTP bounds, encoding or redirect behaviour | `bounded-https.ts`                                                                                                           | `tests/pro/http.test.ts`, `tests/pro/control-budget-http.test.ts`                                                                         |
| Change defaults, profiles or reasons               | `source-settings.ts`, the tables above; [ADR 011](../adr/011-simpler-sources.md)                                             | `tests/source-settings.test.ts`, `tests/pro-postgres-pool-readiness.test.ts`, the component suites of gRPC, Redis and MySQL               |
| Change REST routes                                 | `rest-source.ts`; [security rules](../engineering/security.md#upstream-http-calls)                                           | `tests/rest-source.test.ts`                                                                                                               |
| Change the MongoDB client, queries or settlement   | The section above; [ADR 016](../adr/016-mongodb-source.md)                                                                   | `tests/mongodb-query.test.ts`, `tests/mongodb-source.test.ts`, `tests/mongodb/component.test.mjs` in CI                                   |
| Change the provider contract                       | `#run` and `verify` in `http/source.ts`; [Delivery provider](delivery-provider.md)                                           | `tests/pro/provider.test.ts`, `tests/pro/provider-cancellation.test.ts`                                                                   |
| Change token validation or claims                  | `oidc.ts`; the projections in `src/reference/runtime.ts`                                                                     | `tests/pro-identity-cursor.test.ts`                                                                                                       |
| Add a route, header or problem code                | `query-server.ts`, `problem.ts`                                                                                              | `tests/pro-problem.test.ts`, `tests/pro/boundary.test.ts`                                                                                 |
| Change writing, drain or shutdown                  | `NodeExchange`, `WebExchange`, `RequestDrain`; `GenericQueryEngine.drain`                                                    | `tests/pro/backpressure.test.ts`, `tests/pro/destructive-cutoff.test.ts`, `tests/pro-create-pqe.test.ts`, `tests/pro-web-handler.test.ts` |
| Change `createPqe`                                 | `create-pqe.ts`, `error-log.ts`; [ADR 009](../adr/009-create-pqe-and-modes.md), [ADR 010](../adr/010-errors-of-host-code.md) | `tests/pro-create-pqe.test.ts`, `tests/pro-error-report.test.ts`, the Board check in CI                                                   |

Every file here is frozen source for the PRO qualification; read [the current state](../qualification/state.md) before editing.

## Specification sections

In `docs/Progressive-Query-Engine-Production-Design.md`: [§6](../Progressive-Query-Engine-Production-Design.md#section-6) (public HTTP API), §7.5 (packages), §9.5 (physical capacity), [§11.1](../Progressive-Query-Engine-Production-Design.md#section-11) (framing), §12.3 and §12.4 (backpressure, emergency close), [§13](../Progressive-Query-Engine-Production-Design.md#section-13) (HTTP mapping), [§14.1 to §14.4 and §14.8](../Progressive-Query-Engine-Production-Design.md#section-14) (PostgreSQL adapter), [§15.1 and §15.2](../Progressive-Query-Engine-Production-Design.md#section-15) (HTTP adapter), [§16](../Progressive-Query-Engine-Production-Design.md#section-16) (shutdown) and [§20](../Progressive-Query-Engine-Production-Design.md#section-20) (security). §14.9 and §14.10 describe the [loopback test reader](../../tests/postgres/reader.ts) and its local reconciliation procedure.

## Refusal tests

The fast tests cover unsafe HTTP configuration, REST values that would leave their route, ambiguous public key sets, drain policies and incomplete JSON publication. The cancellation test uses a loopback peer that refuses TLS and a controlled business session to check retained debt. The [provider SDK component test](../../tests/pro/provider-sdk.test.ts) verifies provider identity, contract digest and duration mismatches over HTTPS.
