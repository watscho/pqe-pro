# Security Review: source

## Scope

Independent pre-freeze critical-production-path review of a 232-file directory snapshot. Coverage is partial, with no confirmed finding in reviewed surfaces; not a security certification.

- Scan mode: repository
- Target kind: directory_snapshot
- Target ID: target_sha256_e1c121a8246e97a46f31eb8dcc957d169eed8456a2ad6cf230f36a5bd5620c45
- Snapshot digest: codex-security-snapshot/v1:sha256:07542efc6c352d47b41bd053a15ae3fc82cb2c22de4c2b3a0e1c6eda907752c0
- Inventory strategy: directory
- Included paths: .
- Excluded paths: none
- Scan context: Generated source-backed threat model. Sequential single reviewer; an independent baseline/architecture subworker was unavailable by assigned scope.

Limitations and exclusions:
- The original snapshot is not the final integrated candidate.
- Not all 232 files received a full security audit; legacy lab, most bootstrap/test files and dependency sources remain outside completed review coverage.
- Operations/images/CI are being authored concurrently and require final independent review.

### Scan Summary

| Field | Value |
| --- | --- |
| Scan outcome | completed |
| Reportable findings | 0 |
| Severity mix | none |
| Confidence mix | none |
| Coverage | partial |
| Validation mode | Offline static review and 15 focused pure tests on Node v24.13.0; all passed. |

Canonical artifacts: `scan-manifest.json`, `findings.json`, and `coverage.json`. This report is a deterministic projection of those files.

## Threat Model

Private TypeScript query engine with HTTPS worker, control and provider services, PostgreSQL source/control stores, browser/React clients and host-owned configuration. Production reference construction is distinct from legacy loopback lab.

### Assets

- Tenant business data and server-only authorization context
- Physical PostgreSQL/provider budgets and durable cancellation debt
- Control authority epochs, generation bindings and fencing evidence
- TLS/OIDC/cursor/control credentials and private package integrity

### Trust Boundaries

- Browser → query HTTPS: identity and preparation admission protect domain work (src/execution/presentation/node/query-server.ts).
- Worker → authenticated control HTTPS: immutable runtime generation plus capability credential, transactional epoch validation (src/execution/presentation/node/control-server.ts; src/execution/infrastructure/coordination/client.ts).
- Owner configuration → control runtime: verification public key/artifact map and isolated control-store credentials (src/reference-control/runtime.ts).
- Operator file → runtime configuration: one no-follow bounded regular-file read rejects broad mode bits (src/shared/infrastructure/private-configuration.ts).
- Provider requests → durable idempotency/status/cancellation store; PostgreSQL transactions scope tenant visibility.
- Domain public schemas → validated reducer → text/React rendering and request-scoped hydration.

### Attacker Capabilities

- Unauthenticated network caller may send bounded malformed or slow requests; authenticated tenant may request its allowed query and cancel/disconnect.
- A worker capability holder is scoped to its admitted generation; it must not create allocations, retire another generation or clear debt.
- An upstream can return malformed/oversized responses; compromised operator, database owner or Docker daemon already owns the protected deployment and is excluded as an escalation story.

### Security Objectives

- Admission before envelope/auth I/O; structural and byte bounds; no cross-tenant disclosure.
- No physical resource release from logical timeout, heartbeat expiry or cancel acknowledgement.
- Epoch-fenced metadata and committed-outcome lookup without business replay.
- Verified TLS and pinned driver frame semantics; public data excludes private context.
- No publish/deploy or mutation of reviewed source.

### Assumptions

- This is a per-file hashed pre-freeze snapshot captured while independent peer paths can evolve; not a frozen integrated RC.
- One reviewer runs sequentially; independent baseline and architecture subworkers unavailable by assigned no-delegation scope.
- No runtime/database/browser/network qualification in this assessment. Existing test claims are examined as source, not re-executed proof.
- No Git required: plugin accepted directory_snapshot digest codex-security-snapshot/v1:sha256:07542efc6c352d47b41bd053a15ae3fc82cb2c22de4c2b3a0e1c6eda907752c0.

## Findings

### No findings

No reportable findings survived the canonical discovery, validation, and reportability gates.

## Reviewed Surfaces

| Surface | Risk Area | Outcome | Notes |
| --- | --- | --- | --- |
| Public query/preparation and response privacy | Authentication, authorization and resource exhaustion | No issue found | ExecutionOwner acquires preparation and memory before readRequest (src/execution/application/execution-owner.ts:310-332), bounds request/evidence before identity, then validates per-query host and authorization contexts. Public problem mapper emits fixed codes only (src/execution/presentation/node/problem.ts:91-103). QueryServer has bounded header/socket/body/write paths and no recovery route. No unauthenticated arbitrary loader/SQL dispatch established. |
| OIDC, domain authorization, keyset cursors and RLS | Cross-tenant disclosure / injection | No issue found | jwtVerify fixes issuer/audience/algorithms/required exp+iat with a bounded local public keyring (src/execution/infrastructure/identity/oidc.ts:104-113). Catalog and Work authorization recheck scope and requested enrichment IDs; SQL variants are fixed/parameterized. FORCE RLS uses trusted transaction-local tenant scope (tests/pro/source-schema.sql:12-21; src/execution/infrastructure/postgres/source.ts:383). Fifteen selected pure tests passed, including JWT/key rotation/cursor binding; no real DB proof executed in this audit. Category/price-list single choices are explicit literal schemas, so SQL's fixed selection is not a filter bypass. |
| Control authority, generation credentials, idempotency and retirement | Split ownership / unsafe resource release | No issue found | Worker HTTPS endpoint exposes only boot/begin/acquired/settle and scoped lookup; generation bearer authentication precedes store mutations (src/execution/application/coordination-service.ts:123-159). Owner-only admit/budget/retire are not network commands. Store fences epoch in the transaction and locks budget rows (src/execution/infrastructure/coordination/postgres-store.ts:691-740); retirement checks trusted runtime receipt, positive source proof and rechecks resource/operation sets under locks (531-624). Lookup is generation+command-hash scoped. This is static reasoning, not distributed fault qualification. |
| PostgreSQL cancellation, bounded materialization and physical debt | Premature capacity release / transport secrecy | No issue found | Pinned driver/parser guard rejects incompatible cancellation key shape before allocation (src/execution/infrastructure/postgres/bounded-client.ts:58-66). Cancel requires SSLRequest plus verified TLS without plaintext fallback. Source holds through original SQL/rollback/cancel and independent PID/start absence; uncertain cancel remains debt (src/execution/infrastructure/postgres/source.ts:403-442). Fenced control pools reject queued/future acquisition after uncertainty. Selected wire split/oversize tests passed offline; no TLS/database race campaign executed here. |
| Trusted Docker receipt, journal and source-settlement probes | Forged or foreign fencing evidence | No issue found | Docker fencer checks immutable runtime/container/image/labels, no restart policy, persists intent/exited/complete and signs binding (src/execution/infrastructure/coordination/docker-fencer.ts:106-221). Public verifier accepts signed binding/artifact/image only; phase records are MAC protected. Unknown acquiring identity remains charged (postgres-store.ts:547-551). Source probes use configured trusted destinations and original PID/start; empty current counters alone do not retire. |
| HTTP local versus strict remote ownership and durable provider | Remote cancellation debt / replay | No issue found | HTTP source uses fixed HTTPS endpoint, verified TLS and no redirects; decoded response bytes capped. local_io unknown outcomes remain explicit. Strict mode verifies provider identity/conformance and releases only settled status, not cancel ACK (src/execution/infrastructure/http/source.ts:225-325). Durable provider begin precedes business, cancel tombstones block dispatch replay, finish follows original promise; unknown restart state requires signed fenced-owner reconciliation. Shared provider capability credential is server-side trusted deployment authority; no public caller control of that credential established. |
| Browser generations, hydration and executable-data boundary | XSS / stale tenant data / resource ownership | No issue found | Generic reducer rejects duplicate/extraneous IDs/groups/sequence and resolves every pending cell. Store checks generation+abort for callbacks (src/browser/store.ts:163-164,207-244); actual UI changes key on identity/context/domain/variant. Public snapshot serializer validates then escapes HTML/script delimiters (src/protocol/snapshot.ts:34-51). React renders external values as text. Completed request-scoped SSR snapshots do not fetch automatically. Selected store/SSR/structure tests pass; no browser engine executed in this review. |
| Private configuration, startup logging and private packaging | Secrets / filesystem / supply chain | No issue found | Private config opens no-follow/nonblocking once, verifies regular bounded file/private mode, checks mutation and parses bounded JSON (src/shared/infrastructure/private-configuration.ts:8-49). Process wrapper emits fixed sanitized errors. Production compile rejects lab graph; package checks private/no publish scripts, explicit packed paths, runtime lock/version/integrity and compiled hashes (scripts/build-library.mjs:26-39; scripts/package.mjs:7-15,138-173). No source-backed live credential exposure found in inspected paths; generated keys in test helpers are not embedded deployment secrets. |
| Final integrated artifact, CI/images and unreviewed snapshot files | Release completeness | Needs follow-up | Snapshot predates peers' final operations/images/CI integration and parent's distributed-fault changes. Whole-directory coverage is partial: legacy lab and all remaining scripts/tests were not exhaustively audited. Dependencies/generated images/tarball contents were not independently analyzed. Final integrated snapshot and packed image source graphs need independent re-review before PRO-25 can pass. |

## Open Questions And Follow Up

- Review the final frozen candidate's image copy/mount graphs, CI credential permissions, scoped bootstrap chain, distribution hashes and new distributed recovery paths; rerun focused security tests after fixes.
- Inspect remaining legacy and test/bootstrap files in the exact final inventory or explicitly exclude nonproduction assets with source graph evidence.
- Final integrated artifact changes and unreviewed snapshot paths require a complete independent frozen-candidate review; this component assessment cannot pass PRO-25.
  - Follow-up prompt: Review deferred unit final-frozen-security and close its stated proof gap. Paths: ops/containers/, ops/ci/, .github/workflows/, src/telemetry/, tests/pro/, scripts/.
