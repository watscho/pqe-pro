# PQE PRO — Complete Production Release Candidate

Approved implementation program, 26 October 2026 (Asia/Tbilisi). This is the complete PRO scope; ordering expresses implementation dependencies, not separate MVP releases. A design requirement or authored test is never executed qualification evidence.

Current M5 checkpoint, 13 November 2026 (Asia/Tbilisi): the exact locally patched Chromium 156.0.8078.4 artifact now passes construction, 78 native regressions and the single 10,000-request HTTP/2 causal experiment. Its [verification report](evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/chromium-candidate-verification-report.md) also records maintained fixed-artifact integration, independent static review, 41 affected contract passes, real TLS/browser and production-image conformance on PG17/PG18, 12 packed React18/19 consumer outcomes and 16 legacy Chromium/WebKit E2E passes. Complete bundle scans before and after each browser stage agree; strict TLS scopes, WebKit and all workload/resource/deadline gates remain unchanged. This explicitly declared local artifact does not repair or qualify stock Chromium 156.

The earlier [PG17 stress pass](evidence/pro/2026-11-12T22-30-30.908Z-performance-pg17-stress/performance-result.json), [PG18 transport failures](evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/transport-diagnosis.md) and [independent prerequisite results](evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/legacy-routing-module-report.md) retain their original bindings. Next require the exact successor source/artifact review before the remaining PG18 stress, both skew campaigns and affected comparisons; then the stabilized full 69-stage pipeline, terminal fault acceptance and both sequential uninterrupted two-hour soaks. Neither soak has started. Both witness allowances and the single causal allowance are consumed. Full PRO certification, publication and deployment remain unclaimed.

## Target and fixed decisions

Deliver the domain-independent TypeScript engine, browser/React SDK, production adapters and reference application as one private locally qualified release candidate: compiled ESM, declarations, package tarball, reference container images, executable CI pipeline, conformance suites and English evidence.

- Node 24; direct PostgreSQL 17/18 with verified TLS and pinned pg driver compatibility. PgBouncer is not certified.
- Multiple application hosts, durable shared coordination and safety-first admission.
- Host-owned authentication through a bounded identity port, with an OIDC/JWT reference integration.
- Browser SDK and React 18/19, including explicit SSR/hydration semantics.
- HTTP local_io and verified local_and_remote profiles.
- Trusted runtime fencing port and Docker reference adapter.
- Licensing is undecided. Retain private status; add no open-source license or external publication/deployment.

## Architecture and public contracts

Query Execution owns lifecycle, scheduling and resource ownership. Business domains own authorization, semantics, SQL and grouping. Infrastructure implements ports. Supply one package with server, protocol, node, postgres, http, coordination, browser, react and telemetry exports.

Generic registration consists of defineQuery, an immutable registry, public descriptors and fixed execution plans. There are no Catalog, monetary or UUID assumptions in the engine. Verified identity has stable tenant/principal/scope-version keys and separately validated bounded host context; domain authorization returns a separate immutable server-only context.

Preparation admission precedes envelope reading/dispatch, identity resolution and all authorization I/O, including direct SSR execution. Source facades enforce allowlists, deadlines, physical ownership and business-call tokens. Batch arrays are validated for duplicates/exact membership before constructing Maps. Public schemas contain no loaders, authorization snapshots, credentials or infrastructure configuration.

Execution exposes events, logical outcome, cleanup report, cancellation and idempotent transportClosed acknowledgement. Early closure cancels unfinished work. Missing acknowledgement retains bounded ownership/quarantine and eventually closes admission; it never silently frees capacity. Keep the wire envelope and existing Catalog delivery-only behavior compatible.

## Implementation sequence

### A. Generic engine and resource model

Implement immutable registration/startup validation, fixed planning, root-only execution and one to four independent terminal groups. Initial is accepted before optional work, patches are atomic, sequence numbers contiguous and completion resolves every pending cell.

Make policies configurable. Implement bounded preparation/execution/source queues, tenant round-robin with earliest deadline inside each tenant, reserved root capacity, and atomic admission/memory transfer. Account for context, queue bytes, materialization, encoded events, writer buffers and quarantine. Expired tasks receive no new grant. Add configured circuit-breaker/feature-disable behavior without business retries.

### B. Adapters, identity and reference domains

Separate production composition from the lab; no simulator controls, fixed identity or test credentials in production artifacts.

Implement read-only scoped PostgreSQL operations, bounds during row/byte materialization, positive timeouts, verified TLS cancellation and independent settlement. Qualify PG18 with the pinned driver's negotiated protocol and reject unexpected cancellation-key formats. No plaintext TLS fallback.

HTTP supports both declared scopes. Strict mode requires operation identity and a qualified remote cancel/status/settlement contract; cancel acknowledgement is not settlement. Supply a durable cooperative reference provider and conformance kit.

Catalog becomes an engine consumer with reviews, delivery, signed keyset cursors, precise ties and key rotation. Work Items is an independent consumer with non-UUID identifiers, different authorization/base schemas and four groups.

### C. Distributed authority, budgets and debt

A separate PostgreSQL control schema/role persists authority epochs, physical-server budgets, generation allocations, operation intents, fencing evidence and idempotency outcomes. Verify epoch and lock budget rows in the mutation transaction. Coordinator expiry elects an owner; it never releases workers.

Persist intents before acquisition/dispatch. Resolve lost acknowledgement by lookup without replaying business work. Retire only after irreversible quiescence or trusted runtime fencing and positive source settlement. Unknown acquisition and incomplete fencing remain charged. Docker evidence binds immutable runtime/container identity; timeouts, object deletion and current absence alone are insufficient.

Reference: three active workers and one shared surge/debt slot. An orphan consumes that slot. Source DB allocation is 4 × (6 business + 6 cancel + 1 probe) + 3 controller probes + 8 operations = 63/64. Control/provider pools have their own physical-server budget; 48/64 remains historical evidence.

### D. Browser, React and SSR

Implement per-contract validation/reduction and stable stores with explicit run/cancel/dispose ownership, generation replacement and bounded notification. React uses useSyncExternalStore with owned and subscription-only hooks; qualify StrictMode/unmount/stale callback cleanup.

SSR calls core directly, serializes only validated public data, hydrates a request-scoped store and does not refetch a complete snapshot automatically. Refresh starts a new generation. No implicit continuation, replay or global request store.

### E. Operations and distribution

Add bounded metrics/traces, sanitized terminal records, readiness/liveness, drain/kill switches, dashboards, alerts and recovery/rollback runbooks. Produce compiled ESM, declarations, exports, checksums, SBOM and dependency notices. Test packed consumers and browser/server isolation. Provide an executable provider-independent CI pipeline without hidden publication.

## Qualification gates

Preserve historical evidence. Rerun applicable suites against the generic engine and add registration/type negatives, unrelated schemas, all group combinations, corruption/framing properties, overload-before-I/O, tenant skew, root reserve, queue expiry, memory transfer, late acquisition and closure races.

Qualify OIDC/JWT issuer/audience/algorithm/expiry/rotation, revocation and D's independent authorization; PG17/18 TLS cancel/rollback/oversized results; distributed contenders/stale epochs/partitions/acknowledgement loss/worker resume/foreign receipts/orphan exhaustion/rolling surge; both HTTP scopes and provider restart; HTTPS/browser slow readers/hard shutdown; SSR and packaged consumers. Require independent security review.

Freeze before measurement:

- 100,000 records per domain total, evenly across four tenants.
- Fleet-wide nominal 30 logical queries/s; stress 15/30/60/120, three repeats each.
- Balanced B/C/D and domain mix, plus a separate skew campaign.
- Two uninterrupted active hours on each PG17/TLS and PG18/TLS profile; controlled cancellation intent, no forced GC during active traffic.
- Per-worker RSS <=768 MiB, sampled heap <=384 MiB, final retained-heap growth <=16 MiB; independently confirmed cleanup and source/debt ownership.
- Specification B/C latency/error/CPU guardrails. C versus D: first/full p95 <= D × 1.05 + 10 ms, CPU/logical attempt <= D × 1.10, RSS <= D × 1.20; no extra business calls and one HTTP/auth boundary instead of two.

Freeze artifact hashes, resource limits and outcome classification. Preserve failed runs and thresholds. Intentional unconfirmed debt is a fail-closed outcome, never cleared for a passing result.

## Execution boundaries and completion

Reconcile the canonical specification/API appendix and maintain the acceptance matrix before implementation. Preserve the guarded existing cluster and suites. New PG17/18/control/provider profiles have separate project-owned identities, guarded targets and scoped bootstrap. Do not generalize old fault helpers or migrate external systems.

Complete only after quality, contracts, native, browser, distributed faults, packaging, performance, both soaks and independent security review pass for one frozen candidate. Consumer deployments/provider integrations require their own certification. Publishing, deployment, commits/pushes and licensing are outside this authorization.
