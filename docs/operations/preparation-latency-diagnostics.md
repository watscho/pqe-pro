# Bounded preparation latency diagnostics

## Reference controller CPU profile

The one-CPU reference controller uses `--single-threaded` in the exact pinned Node image. A shared fixed-role launch policy renders the control image entrypoint and its private qualification arguments; worker/provider launch policies are unchanged. CPU/memory/heap limits, queue bounds, deadlines and physical budgets remain fixed. The [controlled CPU comparison and native evidence](../evidence/pro/2026-11-01T01-53-04.055Z-performance-pg17-comparison/intent-diagnostics/control-cpu-module-closure.md) distinguish the verified scheduling repair from outstanding full qualification and retained debt. V8 runtime upgrades require requalification of this profile.

## Preparation observation scope

Preparation time includes durable intent acknowledgement, physical acquisition, source identity discovery, acquired acknowledgement, scoped business work and physical cleanup. A source-call span is not SQL duration. A ready control/provider snapshot after a client failure cannot reconstruct earlier queueing or acknowledgement latency.

The existing protected worker `/metrics` response includes two complementary records. `telemetry.preparationDiagnostics` retains compact source-phase/outcome bundles; `resources.postgres.preparationDiagnostics` retains PostgreSQL stage checkpoints. The public query response and NDJSON envelope contain neither. Existing metrics authentication, TLS, response bytes and source/connection limits still apply. Prometheus labels remain fixed and contain no correlation IDs.

## Original-call phase retention

The telemetry collector observes the existing validated identity/authorization source events. At most 128 original transient preparations are tracked; each retains at most one compact point for each of the five fixed phases: source queue, intent acknowledgement, dispatch, acquired acknowledgement and settlement acknowledgement. Logical and physical outcomes remain distinct. Finished calls and request terminals dispose transient entries.

Only the first six failed preparation bundles are pinned. Later unrelated global-ring activity cannot replace them. Late acquired/settlement acknowledgements and the original physical outcome can update a pinned bundle; a previously returned snapshot stays immutable. Missing observations remain null or absent. A rejected queue or intent does not invent physical dispatch or settlement. Saturation increments a bounded diagnostic omission count and grants no work.

## PostgreSQL stage checkpoints

Each original identity/authorization adapter operation owns its temporary witness. The first six failed, cancelled or expired preparations are retained. A snapshot records finite identifiers, task kind, an adapter-local monotonic anchor, the initial remaining budget and nullable relative checkpoints for checkout, cold metadata, acquired acknowledgement, BEGIN, tenant scope, business dispatch/completion, rollback and physical completion. `sessionCacheHit` distinguishes a verified reused session from a cold connection. A metadata timestamp is absent for a cache hit.

Logical stop, the stage observed at stop, the first failure and physical completion have separate fields. A successful acquisition after logical expiry can therefore remain visible even when cleanup positively settles and the existing unidentified-debt witness is null. `physicalState: pending` is not settlement. `timingUnavailable` explicitly records an unusable clock observation. Neither an elapsed timestamp nor a settled diagnostic releases a physical lease or durable reservation.

The array contains at most six strict records and is limited to 16,384 encoded bytes. It contains no SQL, query parameters, tenant context, backend cancellation key, credentials, arbitrary error text or provider body. Diagnostic validation/clock failures do not change the original result, deadline, cleanup or debt policy. No observer timer, listener, connection, query, RPC, retry or background task is introduced.

## Failure-only collection and interpretation

The qualification collector claims the first unexpected attempt synchronously and keeps its original request IDs and worker generation. It validates and filters global rings and retained records through strict schemas. A second separately tagged read can run once after the caller has observed the original attempts; the qualification window performs that read after its existing independent quiescent barrier. It is outside active traffic and creates no business call. Both reads, including failures, remain evidence. The second read cannot reclassify the first result or retry a business operation.

The bounded diagnostic owner must inspect physical completion before attributing the complete path. Align the retained source intent/acquired/settlement durations with the matching PostgreSQL original-operation checkpoints. A cold checkout includes driver admission, connection and TLS establishment; cold metadata includes the actual guarded identity query. Do not infer a PostgreSQL cause from a whole-call span, pool expansion, readiness or a null error witness alone.

The unchanged 65,536-byte reader/evidence record cap applies to the complete observation. Corrupt, oversized, accessor-backed, foreign or mismatched records produce a finite validation/bound status without copying their contents. No performance or release gate is passed merely because diagnosis succeeds.

## Pool readiness and replacement boundaries

The reference source now qualifies the complete configured primary pool and its single cleanup probe before readiness. Startup work owns a durable intent for each actual checkout. Distinct clients remain held until every slot and final physical binding check passes, then become reusable together. Concurrent verification joins the original work; close refuses while it remains owned. Startup identity is registered before a later privilege or FORCE RLS rejection, so an already validated identity is preserved in its debt report. Failed warmup stops further checkouts and destroys every held client once.

Each connected startup operation owns a timer for its original monotonic deadline. The timer invalidates that client's cache entry and closes the captured TLS binding if metadata, acquired acknowledgement or FORCE RLS qualification is still pending. It is disposed through the original work's finally path before pool release. Late checkouts are destroyed without SQL; late original acknowledgements remain observed. A local close never releases source debt or a generation allocation. This is a source-lifecycle deadline, separate from the observational diagnostics, which introduce no timers.

The pinned pool keeps an idle floor equal to its configured bounded capacity, including one probe. A cached probe still registers each observation and queries the original backend tuple plus the server marker; cached metadata alone never releases capacity. The existing 250 ms connection timeout, 1,500 ms startup-operation timeout, business/preparation deadlines and physical-server budgets are unchanged. There is no replenishment loop or retry. A later replacement remains a cold, separately validated acquisition and can still create conservative debt if its physical identity is unknown.

The [pool-readiness checkpoint](../evidence/pro/2026-10-28-pool-readiness/report.md) distinguishes the executed failed offering, controlled adapter tests, module checks and unexecuted updated native cases. Preparing the pool is an implementation correction; improved latency or a passing two-hour soak still requires new real-source evidence.
