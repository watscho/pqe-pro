# Threat Model

Private TypeScript query engine with HTTPS worker, control and provider services, PostgreSQL source/control stores, browser/React clients and host-owned configuration. Production reference construction is distinct from legacy loopback lab.

## Assets

- Tenant business data and server-only authorization context
- Physical PostgreSQL/provider budgets and durable cancellation debt
- Control authority epochs, generation bindings and fencing evidence
- TLS/OIDC/cursor/control credentials and private package integrity

## Trust Boundaries

- Browser → query HTTPS: identity and preparation admission protect domain work (src/execution/presentation/node/query-server.ts).
- Worker → authenticated control HTTPS: immutable runtime generation plus capability credential, transactional epoch validation (src/execution/presentation/node/control-server.ts; src/execution/infrastructure/coordination/client.ts).
- Owner configuration → control runtime: verification public key/artifact map and isolated control-store credentials (src/reference-control/runtime.ts).
- Operator file → runtime configuration: one no-follow bounded regular-file read rejects broad mode bits (src/shared/infrastructure/private-configuration.ts).
- Provider requests → durable idempotency/status/cancellation store; PostgreSQL transactions scope tenant visibility.
- Domain public schemas → validated reducer → text/React rendering and request-scoped hydration.

## Attacker Capabilities

- Unauthenticated network caller may send bounded malformed or slow requests; authenticated tenant may request its allowed query and cancel/disconnect.
- A worker capability holder is scoped to its admitted generation; it must not create allocations, retire another generation or clear debt.
- An upstream can return malformed/oversized responses; compromised operator, database owner or Docker daemon already owns the protected deployment and is excluded as an escalation story.

## Security Objectives

- Admission before envelope/auth I/O; structural and byte bounds; no cross-tenant disclosure.
- No physical resource release from logical timeout, heartbeat expiry or cancel acknowledgement.
- Epoch-fenced metadata and committed-outcome lookup without business replay.
- Verified TLS and pinned driver frame semantics; public data excludes private context.
- No publish/deploy or mutation of reviewed source.

## Assumptions

- This is a per-file hashed pre-freeze snapshot captured while independent peer paths can evolve; not a frozen integrated RC.
- One reviewer runs sequentially; independent baseline and architecture subworkers unavailable by assigned no-delegation scope.
- No runtime/database/browser/network qualification in this assessment. Existing test claims are examined as source, not re-executed proof.
- No Git required: plugin accepted directory_snapshot digest codex-security-snapshot/v1:sha256:07542efc6c352d47b41bd053a15ae3fc82cb2c22de4c2b3a0e1c6eda907752c0.

---

## Saved Model Context

- Source: scan
- Scan: c51760d1-9e9b-4efa-bc57-c0634a44a4d0
- Target: source
- Snapshot: codex-security-snapshot/v1:sha256:07542efc6c352d47b41bd053a15ae3fc82cb2c22de4c2b3a0e1c6eda907752c0
- Result status: completed
- Model origin: not recorded
- Model scope: not recorded
- Scan scope: .
- Scan scope description: Independent pre-freeze critical-production-path review of a 232-file directory snapshot. Coverage is partial, with no confirmed finding in reviewed surfaces; not a security certification.
