# ADR 001: isolated direct PostgreSQL catalog adapter

Date: 26 October 2026. Status: accepted for the local second vertical slice.

## Context and decision

Replace the runtime fixture catalog with real PostgreSQL while preserving Catalog/Execution boundaries, the fixed page contract, and comparable B/C/D loaders. Use installed PostgreSQL 17.6 and exact pg 8.23.1. Bootstrap a separate owned cluster on loopback 55432, database `pqe_local_test`, with path/marker/OID guards. Seed synthetic data for two tenants with overlapping IDs and different names, prices, and private delivery contexts. Preserve explicit fixture mode for historical experiments.

The application receives only a SELECT-capable `pqe_reader` credential, without superuser, ownership, role creation, database creation, or RLS bypass. Business tables ENABLE/FORCE RLS. Missing tenant context returns no rows. Tenant/principal/price-list/currency arrive from trusted server composition, never public headers. RLS protects tenant/price/currency visibility; delivery authorization also checks principal and every requested ID. This is isolation evidence for the composed identity, not a production authentication system or a SQL-injection sandbox.

## Ownership and budgets

`PostgresExecutor` owns the pool, source lease, transaction, SQL, cancellation and cleanup. Catalog application ports never receive a pool or arbitrary SQL. Each read acquires the source lease before pool acquisition, uses one checked-out client, executes BEGIN READ ONLY, one transaction-local settings statement, one parameterized business SELECT, and COMMIT; errors use bounded ROLLBACK. Control and business statements have separate counters. Mapping/publication happen after transaction settlement, outside browser backpressure.

The default source gate and business pool both cap at 20; acquisition is bounded at 250 ms. A separate settlement-observer pool caps at one. At most one cancel transport per admitted operation is allowed, bounded at 250 ms: a conservative envelope is 20 business connections + 20 transient cancel transports + one settlement connection per application instance. The isolated server permits 64 connections, with room for its test observer and administration. This single-instance envelope is not a fleet sizing policy.

Role defaults are positive: statement timeout 1500 ms, idle-in-transaction timeout 1500 ms, transaction timeout 2500 ms. Task SQL uses a positive remaining-budget timeout capped at 1480 ms, with a 20 ms cleanup reserve and monotonic deadline checks around control/business/cleanup boundaries. Driver read watchdogs bound local waiting and trigger conservative destruction/settlement handling; they do not prove remote cancellation. Late pool acquisitions issue no SQL and release the healthy client exactly once.

## Cancellation decision

The installed pg driver does not expose an AbortSignal contract that establishes physical cancellation for this use case. The adapter isolates and validates the pinned driver's `processID` and `secretKey` BackendKeyData fields, then sends the PostgreSQL 17 16-byte CancelRequest on a separate direct loopback connection. A driver-version guard and startup field validation fail closed when that dependency changes. Secrets never leave the adapter or enter diagnostics.

Cancel transport closure gives no success acknowledgement. The original SQL promise remains observed, and the lease stays occupied through SQL, cancel transport and rollback settlement. A cancelled client is destroyed before subsequent work can borrow it, preventing a late CancelRequest from hitting the next query on that connection. Positive server-side timeouts remain the backstop when cancel delivery fails. Native tests independently observe PgSleep before abort, verify SQLSTATE 57014/user cancellation, and run completion/cancel races followed by correct reads on another connection.

For uncertain connection/read/rollback failures, destroy the client and retain a bounded source lease as debt. The separate reader connection checks `pg_stat_activity` for that role/PID and, when known, backend start timestamp. Only confirmed disappearance releases the lease. Ten bounded attempts are allowed; failure retains debt and makes readiness/admission fail closed. Elapsed timers, local socket destruction and idle pool counts alone do not free remote capacity. This path is tested by terminating an owned active backend, not by an arbitrary network-partition matrix. Debt is process-local; restart/fleet reconciliation remains open.

### Local recovery amendment (third stage)

The first implementation safely retained unconfirmed debt but had no in-place recovery after its initial settlement attempts failed. Added an explicit `reconcile()` method owned by infrastructure/composition, with no new public HTTP endpoint and no background/business retry. It refuses recovery while source operations remain active, joins concurrent reconciliation calls, marks readiness/admission closed, and revalidates the database/role/RLS/version before checking debt. A failed verification destroys that verification client and leaves leases owned.

Recovery makes one bounded activity probe per original PID/backend-start identity within a monotonic two-second probe budget, plus at most one in-flight bounded probe and initial verification. Only proven disappearance releases that lease, once; unresolved entries remain owned and unhealthy. The [local fault suite](../evidence/resilience/report.md) now executes the unresolved-debt branch: stop the guarded cluster while four native and 16 real HTTP SQL operations run, verify 20 retained leases/readiness 503, attempt unsuccessful reconciliation during the outage, restart the same database, independently confirm old backends are gone, and explicitly recover to zero debt/readiness 200. This is a controlled fast shutdown/recovery, not arbitrary packet loss, process death or a fleet debt policy.

## Evidence and consequences

The [19 native checks](../evidence/postgres/qualification.md) cover direct PostgreSQL acquisition, server deadlines, lock waits, rollback, cancellation, uncertainty, RLS, scope reset and paired tenant HTTP compositions. Eight additional [resilience scenarios](../evidence/resilience/report.md) cover bounded saturation, mass cancellation, slow readers/writer backpressure, retained debt and explicit local recovery. Browser/proxy timing evidence lives separately. The fixed page has no cursor and no representative-scale query-plan qualification.

PostgreSQL 18, a different pg version, PgBouncer, TLS, production identity/revocation, large tenants, network partitions, abrupt process restart, failover and durable fleet debt require new evidence before claiming support. There is no hidden fixture fallback and no production migration/release authorization in this decision.

### Fifth-stage local fleet amendment

[ADR 002](002-local-fleet-reservations.md) adds a separate admitted pool-6 composition with three whole-generation reservations persisted by an external local coordinator before worker connection. A worker SIGKILL with unresolved debt and graceful coordinator process replacement are now executed; the old generation keeps all six units until OS exit and positive DB absence. This does not change the standalone pool-20 claim above or qualify coordinator crash takeover, distributed/per-operation debt durability, power loss, rolling surge or production HA. Active physical source cleanup is now awaited before pool shutdown.

## Primary references

- [node-postgres pool lifecycle](https://node-postgres.com/apis/pool), [client timeouts](https://node-postgres.com/apis/client), and [single-client transactions](https://node-postgres.com/features/transactions).
- [PostgreSQL 17 cancellation semantics](https://www.postgresql.org/docs/17/protocol-flow.html#PROTOCOL-FLOW-CANCELING-REQUESTS) and [CancelRequest format](https://www.postgresql.org/docs/17/protocol-message-formats.html).
- [PostgreSQL 17 timeout settings](https://www.postgresql.org/docs/17/runtime-config-client.html) and [row security](https://www.postgresql.org/docs/17/ddl-rowsecurity.html).
