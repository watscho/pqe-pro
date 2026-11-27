# Balanced-domain comparison correction handoff

Date: 27 October 2026. This is an implementation handoff, not executed performance evidence. The parent retains all tests, builds, source freezing, packaging, image construction, infrastructure execution and final acceptance.

## Measurement contract

Every isolated B, C or D measured window now offers 30 fleet-wide logical queries/s with an equal Catalog/Work Items mix inside that window. The comparison preserves two rotation blocks, three repetitions per block, three variants per repetition and 60 seconds per measured window: 18 windows, 32,400 measured attempts, 10,800 attempts per variant and 5,400 attempts per domain/variant. The unchanged 120-second warmup plus measured windows totals 1,200 scheduled active seconds, excluding existing checkpoint pauses.

Stress remains 15/30/60/120 queries/s with three repetitions. Tenant skew, both uninterrupted 7,200-second soaks, cancellation intent, admission budgets, root reserves, cleanup deadlines, memory thresholds and latency/cost guardrails remain unchanged. The corrected mix addresses an analytical workload mismatch; it does not claim that any unstarted campaign passed or failed.

Per-domain first/full/root latency, failures, HTTP boundaries, authorization and business-call attribution are checked separately. Worker plus controller CPU per logical attempt is compared across fixed-variant, balanced-domain windows. Provider CPU stays separate. RSS is a window-level cost. No per-domain process CPU attribution is claimed. Individual rotation triples and pooled variant histograms both receive the existing gates; pooled quantiles merge fixed histogram counts rather than average window p95 values.

## Changed maintained files

- `tests/pro/performance/model.ts`: balanced comparison schedule, internal evidence version 2, validated request identity fields, histogram merging and separate domain/window comparison contracts.
- `tests/pro/performance/cohorts.ts`: bounded attempt/request joins, settled-intent attribution, per-domain root/call/boundary statistics and verified histogram pooling.
- `tests/pro/performance/browser-entry.tsx`: capture bounded HTTP response request IDs and correlate the validated public initial request ID.
- `tests/pro/performance/observer.ts`: minimal actual terminal records, bounded root identity joins and read-only post-quiescence intent lookup through the existing control observer.
- `tests/pro/performance/run.ts`: versioned raw records, two-cohort comparison windows, source-counter corroboration, pooled domain statistics and whole-engine window costs.
- `scripts/qualification/final-receipts.mjs`: independently reconstruct statistics from raw attempts, terminal samples, settled intents and adapter counters; enforce the corrected schedule and exact native qualification set `candidate-20261027`.
- `tests/pro/performance/pure.test.ts`, `tests/qualification/final-receipts.test.mjs` and new `tests/qualification/performance-mix.test.mjs`: authored schedule, identity, batch, raw-journal and corruption cases.

Existing review receipt pathnames under `candidate-20261026-final-review` remain unchanged. Changing the expected native qualification set does not release reservations from previous physical profiles.

## Evidence version 2 and correlation

This is a breaking change to internal qualification evidence, not the public query protocol. Freeze/result objects, worker bindings and attempt records carry evidence version 2. Historical version 1 campaigns are preserved as historical and cannot satisfy this collector.

Actual private terminal observations enter each raw sample as only `requestId` and nullable `rootElapsedMs`, associated with the observed worker generation. The client captures response IDs and requires its validated public initial request ID to equal the first response ID. B/C require one boundary; D requires two unique boundary IDs. The root boundary must join a non-null root timing on the correct worker. D's enrichment boundary must join a null root timing. Missing, duplicate, foreign or mismatched IDs fail closed. Identical overlapping terminal-ring samples are allowed; a changed timing for an already observed ID is rejected.

The qualification-only request-ID grammar is `[a-zA-Z0-9._-]{1,64}`. This excludes colon because the reference ledger operation identity uses `requestId:task:sequence`; the reference server supplies UUID IDs. This restriction does not redefine the generic public protocol's identifier contract.

Each comparison join retains at most 1,800 attempts and 3,600 boundary IDs, with per-worker terminal rings bounded at 128 records. Mixed stress/skew/soak windows retain six aggregate cohorts and no duration-growing request-ID join. Fixed-variant mixed-domain comparison windows require exactly two equally populated cohorts; mixed-variant mixed-domain windows require six.

## Intent attribution and executed-call evidence

The control ledger records operation intents. Even a settled intent with an acquired identity alone does not prove adapter dispatch or executed business SQL. Qualification must not present these rows as an independent SQL trace.

For all-full, no-cancellation, no-error, no-skip comparison windows only, the reducer validates the exact generation, request identity, task set, source and unique task/sequence structure of settled acquired intents with zero unknown outcomes. B/C use one authorization/root/groups boundary. D uses authorization/root on its first boundary and independently authorized groups on its second. These rows attribute request/domain ownership under the reviewed no-retry reference implementation.

The actual adapter `businessByKind` and delivery `businessRequests` deltas remain the executed-call witnesses. Both producer and collector require the sum of attributed per-domain counts to equal the independently sampled adapter deltas for root, groups, authorization and delivery. Expected per-domain counts and boundary totals also receive the existing comparison gates. This is aggregate-counter-corroborated attribution, not a per-domain SQL event trace. Stress/cancellation windows make no equivalent per-domain executed-call claim. Adding actual per-domain SQL instrumentation requires a separate scope decision.

Intent lookup reuses the existing read-only observer connection after comparison quiescence, with at most 32 logical attempts per query, at most 64 request IDs, a SQL limit of 257 and a validated maximum of 256 rows. Only identity/source/settlement fields are journaled; no SQL parameters, resource identity payload, credentials or bodies are emitted. It does not create a new connection allocation or change a deadline. The `split_part` lookup may scan a large generation ledger; the parent must exercise its actual cost within the unchanged observer timeout before freezing long traffic. No equivalent ledger queries are added to an active soak interval.

## Verification and parent execution queue

Executed in this authoring task: file-scoped Prettier write/check and zero-warning ESLint on the nine maintained code/test files listed above. No tests, semantic typecheck, build, package, source-hash sweep, Docker/PostgreSQL/Nginx/browser execution or workload was run by this task. Authored tests are not passing-test evidence.

The parent should run the focused pure tests and complete quality/type checks first, then a bounded browser/native preflight before freezing a candidate. In particular, validate actual public-ID/root/enrichment correlation, exact operation task names, ledger lookup time, terminal-ring coverage and the unchanged 65,536-byte raw-record cap with production-sized terminal IDs. The pure collector fixtures are deliberately small and cannot establish those native bounds.

Suggested focused test input for the parent-owned queue:

```sh
node --test --test-concurrency=1 tests/pro/performance/pure.test.ts tests/qualification/performance-mix.test.mjs tests/qualification/final-receipts.test.mjs
```

After those checks pass, freeze source/artifact hashes, run the required candidate profile comparison/stress/skew and PG17/PG18 soaks serially through the guarded parent runner, and retain every failure. Do not rewrite old evidence, relax thresholds, clear debt or infer RC certification from this authoring checkpoint.

Ownership of the listed implementation files is released to the parent at this handoff. No long workload has been started by this task.
