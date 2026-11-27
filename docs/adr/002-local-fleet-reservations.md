# ADR 002: conservative local fleet generation reservations

Date: 26 October 2026. Status: accepted for the local fifth stage.

## Context

The standalone PostgreSQL source has a business pool of 20, one settlement probe and up to 20 transient CancelRequest transports. Multiplying that configuration by three would exceed the owned server's conservative connection envelope. A process-local debt Map also disappears with the worker. Restart must not turn uncertain remote work into newly available capacity.

## Decision

Use three admitted generation slots, each with business/source capacity 6, at most 6 cancel transports and one settlement probe. Reserve one coordinator connection and eight operational/observer connections: authenticated subtotal 30; conservative total including cancellation transports 48, below server max_connections 64. Running, draining and orphan generations all occupy slots. There is no surge generation in this profile. These settings belong to the explicit fleet composition; the standalone pool-20 configuration remains separate.

Query Execution owns the pure generation/journal schemas and connection-envelope rule. Catalog infrastructure owns PostgreSQL observation and the local journal adapter; server composition owns OS process and HTTP lifecycle. Dependencies continue to point inward. No generic scheduler, domain event bus or public lease service is introduced.

One local coordinator process owns a canonical cluster-specific journal, guarded by exclusive owner-directory creation and a PostgreSQL session advisory lock. Validate database marker, role, version and read-only defaults. Persist each revision using a private temporary file, fsync, atomic rename and directory fsync before returning admission. Bind the reserved generation once to the waiting child PID; the child receives its trusted IPC admission only afterward. Full generation UUIDs form unique application_name namespaces that fit PostgreSQL's identifier bound including the .settlement suffix.

Hold the whole six-unit reservation throughout a generation's lifetime, including cancellation debt and process death. This avoids relying on a last heartbeat or an asynchronous per-operation write that could lose the final in-flight operation. localDebt is diagnostic; a missing/zero value does not reduce the reserved generation capacity. Reload the same journal when restarting the coordinator. Reject occupied/fourth slots, invalid/foreign/corrupt journal state and live duplicate ownership. Never use an evidence-run directory or timer to initialize a replacement ledger.

Retirement requires a recorded generation, confirmed OS PID absence, explicit transition to debt and positive PostgreSQL absence of its business and settlement application_name namespaces. An unavailable/ambiguous check retains the reservation. Worker death alone is insufficient. A reserved but never claimed generation can be explicitly abandoned only while still unclaimed and after positive DB absence. There is no business retry or background debt-clearing loop.

The local coordinator uses trusted IPC and a protected local file, not adversarial distributed credentials. PID reuse is conservative: an apparently live PID prevents release. Stale owner directories after coordinator crash fail closed. Automated stale-owner recovery and distributed fencing need a different design and qualification.

## Shutdown and routing

Server lifecycle first fails readiness/admission and stops accepting new connections. Accepted work may finish during a 1500 ms drain. At the cutoff, abort owned operations; at 5000 ms destroy remaining transports. Wait for request handlers and their physical source cleanup before ending pools. Ending a pool while its active operation still needs rollback/settlement is unsafe. Closing the same lifecycle joins the original promise.

A routing owner removes a target before signaling it. With this Nginx test topology, a fresh-config response on one connection does not acknowledge retirement of all old proxy workers. Observe their exit before signaling the application; then use an explicitly accepted request through the current direct route to test application draining. Production orchestrator deregistration/keepalive races are a separate gate.

Nginx documents that old workers continue servicing existing clients during reload. Waiting for their observed retirement is this harness's additional local handoff rule. [Nginx control and reload lifecycle](https://nginx.org/en/docs/control.html).

A 150 ms test-only drain exercises partial/server_shutdown terminal resolution before the normal optional-group deadline. The default successful drain and short cancellation branch exit naturally with zero owned requests/debt. The destructive hard cutoff for arbitrary nonsettling adapters remains open; it does not prove remote settlement or guarantee natural process exit for every future adapter.

## Evidence and consequences

The [English report](../evidence/fleet/report.md) records two/three application processes, saturated 18-connection SQL cancellation waves, HTTP cancellations, two graceful branches and real worker SIGKILL. A verified stopped PostgreSQL backend keeps local debt=1 and the full six-unit generation reservation across a graceful coordinator process restart. An independent watchdog guarantees a guarded resume attempt even if the parent disconnects. No fault targets another database or service.

This deliberately sacrifices availability: one orphan generation blocks that slot until physical absence is proven. It establishes a finite local envelope, not a production global connection allocator, per-operation durable debt store, HA coordinator, power-loss guarantee or rolling-surge policy. Historical soak evidence is tied to its old source manifest. No database schema/privilege change or production deployment is part of this decision.

## Sixth-stage amendment

[ADR 003](003-coordinator-crash-recovery.md) adds explicit local stale-owner recovery with immutable process intents, same-session advisory-lock checks, conservative journal reload and permanent fencing after uncertain persistence. Coordinator SIGKILL and two-contender recovery are now executed separately. This supersedes the earlier local stale-owner limitation above; distributed fencing, host reboot/power loss and per-operation debt durability remain open.

## Primary references

- [PostgreSQL 17 advisory locks](https://www.postgresql.org/docs/17/explicit-locking.html#ADVISORY-LOCKS) and [activity statistics](https://www.postgresql.org/docs/17/monitoring-stats.html).
- [PostgreSQL 17 cancellation semantics](https://www.postgresql.org/docs/17/protocol-flow.html#PROTOCOL-FLOW-CANCELING-REQUESTS).
- [Node.js 24.13 HTTP server lifecycle](https://nodejs.org/download/release/v24.13.0/docs/api/http.html) and [node-postgres pool shutdown](https://node-postgres.com/apis/pool).
