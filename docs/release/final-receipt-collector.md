# Final receipt collector

## Completed authoring scope

`scripts/qualification/final-receipts.mjs` implements read-only inspection, strict obligation validation, quantitative receipt assembly and exclusive atomic local receipt publication. Current missing/unexecuted evidence never becomes a passing placeholder. No actual release receipt was created in this authoring task, and no native qualification or RC certification is claimed.

Owned changes are limited to the collector, `tests/qualification/final-receipts.test.mjs` and this document. The authoritative `validateFinalGates`, runtime, numerical thresholds, root plan/status and historical evidence were not modified.

## CLI and parent integration

Default inspection:

```sh
node scripts/qualification/final-receipts.mjs \
  --verification docs/evidence/pro/EXACT-VERIFICATION-DIRECTORY \
  --security docs/evidence/pro/candidate-20261026-final-review/security.json \
  --base-review docs/evidence/pro/candidate-20261026-final-review/base-review.json
```

Only explicitly adding `--execute` permits publication to `docs/release/final-gates.json`, after all proofs pass. Default inspection writes nothing. Missing obligations or observations produce `ready:false` with fixed blockers; malformed, failed, stale or foreign evidence causes a sanitized fixed error and exit 1. Exit 0 from inspection alone is not release acceptance.

The parent release plan runs `final-receipts` **last**, after both uninterrupted soaks, every nominal/stress/skew/comparison campaign and the terminal infrastructure fault. `<verification-evidence-directory>` arguments are resolved to the exact project-relative verification directory before plan validation. The current collector step need not already appear in the incrementally written outcome; every preceding prerequisite must match the exact planned command, arguments, lock flag, timestamp order and exit 0. Recorded pipeline failures always reject. `outcome.passed` is intentionally false while its own final validation is pending.

Native step directories are obtained only from their exact unique success line, never a latest pointer or a directory scan. Each native manifest/outcome must identify the same run/suite, candidate profile, frozen source hashes, timestamp bounds and zero source drift. Every prerequisite log is hashed. Each native `manifest.command` must equal the frozen suite registry selection, `process.execPath`, serial Node test flags, spec/stdout reporter and the custom reporter at the exact absolute owned `assertions.jsonl` destination. Every selected producer, registry and reporter must exist with the same hash in the native/current frozen input maps; omitted/foreign files or changed reporter flags/destinations reject acceptance. Units and packed consumers use the parent's actual Node reporter wrappers and their `units-assertions.jsonl` / `packed-consumers-assertions.jsonl` files. Each native suite owns `assertions.jsonl` in its exact evidence directory.

A complete inspection prints its source/package/image bindings, verified raw evidence hashes, observed measurements and ready receipt. The parent-created `final-receipts.log` preserves this output. No publication/deployment command or licensing decision is hidden in the collector.

## Input and resource boundaries

All evidence references must resolve to regular, non-hardlinked files below project `docs/evidence/pro/`, without traversal or symlinks. Device, inode, size, modification time, mode, link count and bytes are checked across reads (change time is not compared); changed bytes and conflicting hashes fail. Duplicate JSON keys, malformed UTF8, truncation and framing errors reject input before acceptance. Errors never print raw exceptions, input bodies, credentials or foreign paths.

Performance JSONL is streamed with a 1 GiB file, 65536-byte complete-frame and 2000000-record bound. Node assertion reports are additionally limited to 64 MiB and 32768 records. Small JSON is capped at 1 MiB, image JSON/logs at 4 MiB, package compressed and decompressed contents through the existing archive validator at 64 MiB. Attempt coverage uses bounded per-window bitsets and fixed histograms; samples/attempt streams are never retained as unbounded arrays.

## Immutable artifact indexes

The collector reads the parent's exact indexed copies, not original mutable latest pointers:

- `sourceArtifact:{snapshotPath,archivePath,archiveSha256,sourceSha256,files}` identifies this verification's `source/` and `source.tar.gz`. The archive hash and every snapshot file/hash are verified against the current frozen source manifest. Extra files, links, sockets, missing entries and changed bytes fail; traversal is bounded at 32768 entries. The source archive is hashed, never extracted or executed.
- `packageArtifact:{path,manifestPath,manifestSha256,sha256,evidencePath}` binds project-owned distribution provenance to exact `package-manifest.json` and `package.tgz` copies. The package digest must match the candidate. Existing `verifiedPackage` validates the restricted archive, file set, private runtime manifest and compiled hashes. Native `dist/` hashes must equal those compiled package hashes.
- `imageArtifact:{manifestPath,manifestSha256,checksumPath,checksumSha256,packageSha256,baseAttributionManifestSha256,images:[{role,imageId,configId,artifactHash}]}` binds exact `image-manifest.json` and `image-SHA256SUMS` copies and the original image-build UUID. Existing `validateProductionImageManifest` checks role identities, independent rebuild/config equality, package/base/profile/context and retained-notice binding. The checksum file must name the manifest once with its actual digest.

Raw SBOM/notice/audit and domain-specific proof remains required in gate/review evidence. A checksum list alone is not review or the referenced bytes. No original false legal metadata flag is changed.

## Performance observations and derivation

All eight PG17/PG18 comparison/stress/skew/soak campaigns must exist. Smoke cannot substitute. Frozen plans/limits must match the source-owned campaign/model and the exact run's input hashes. Production package, three role image IDs, worker count, page size, dataset and provider delay must match the reviewed candidate.

Raw attempts must match deterministic indices, variants, domains, tenants, worker selection and cancellation intent. Missing/duplicate/late attempts, dropped work, unexpected outcomes, transport-close failure and inconsistent aggregates fail. Actual sampled RSS/heap maxima and matched baseline/final retained-heap growth are derived without fallback zeros. The eight unique dataset rows independently establish 100000 records per domain across four tenants of 25000 records each. Stress rates/repetitions, balanced domain/variant counts and the separate 90 percent tenant-skew distribution are derived from observed windows/attempt counts.

Exact parent event contracts:

- `active_window_start`: `window`, `monotonicMs`, `durationSeconds`, `rate`, `measured`, `cancellation`. `active_window_end`: `window`, `monotonicMs`, `actualActiveSeconds`, `offered`, `attempted`, `dropped`. Duration and observed rate are recomputed from actual timestamps/counts. Every sample is assigned by timestamp to its interval; start/end/maximal-gap coverage must fit unchanged `sampleIntervalMs + sampleDeadlineMs`. No overlapping or unmatched interval is accepted.
- `gc_invocation`: `phase`, `generation`, `monotonicMs`, `requestedCollections:2`. `gc_completed`: `phase`, `generation`, `monotonicMs`, `heapUsedBytes`, `garbageCollections:2`. Exactly six pairs cover the same three generations at baseline/final and match retained-heap batch values. No action may occur in, or span, any active interval. The source-frozen callsite review establishes complete authorized invocation instrumentation; the collector requests no GC.
- `retired_source_absence`: `sourceServerId`, `database`, `generations`, actual `activity:[]`, `monotonicMs`, for the exact original source and worker/probe namespaces.
- `final_source_absence`: `monotonicMs`, producer scope `all other client backends in the exact owned source database after fixture close`, and actual `proof:{source_server_id,database,backends:0,transactions:0}`. It must follow the matching source/retirement proof. Parent queries this through a fresh bounded verified-TLS read-only observer after fixture close, excluding only its own PID. Nonzero counts, source mismatch or failure records reject acceptance.

Missing legacy observations remain unknown/blocking. A partial/corrupt new inventory rejects rather than masquerading as a legacy run. No existing evidence is retroactively repaired.

First/full comparison histograms are rederived from attempts. Recorded root counts, CPU arithmetic, physical calls and HTTP/auth boundaries are checked; all three repetitions for both domains/profiles must pass unchanged source `compare()` rules. The four final summaries select **deterministic repetition 1**, declared before measurement, preserving every repetition as raw evidence. C uses conservative upper quantile bounds and B/D lower bounds. CPU converts microseconds to milliseconds. No pooled-p95 fabrication or best-repetition selection occurs. Root latency distributions and isolated CPU deltas remain harness-derived observed aggregates, not an independently recomputed raw-root stream.

Final numeric fields come from these observations. The unchanged authoritative validator again enforces B/C benefit/latency/error/CPU guardrails, C/D latency/CPU/RSS/call parity and the 7200-second/memory/retained-growth bounds. Coverage booleans never supply numeric measurements.

## Explicit review receipts

Both selected version 1 receipts bind exact `sourceSha256`, `packageSha256`, three unique full `sha256:` `imageIds`, explicitly named `reviewer`, and 1–64 unique raw `{path,sha256}` references. Every referenced byte is hashed. Review image IDs must equal the immutable image index and all performance frozen artifacts.

Security requires `kind:"independent-security"`, `independentReview:true`, `coverage:"complete-frozen-candidate"`, `unresolvedBlockers:0`. A partial prefreeze handoff or no-established-finding statement cannot substitute. The explicit independent review input remains host/owner supplied; the collector does not infer human independence from a name.

Base acceptance requires the common fields, the actual `baseAttributionManifestSha256` and this field fragment:

```json
{
  "kind": "explicit-base-attribution-review",
  "baseLicenseReviewPassed": true,
  "reviewerKind": "owner_engineering",
  "scope": "bounded-technical-attribution",
  "legalAssurance": false,
  "humanLegalReviewPassed": false,
  "pqeLicensing": "undecided",
  "externalDistribution": "not_performed"
}
```

This is a schema fragment, not an approval. Parent supplies the real explicit engineering decision after final freeze, reviewing retained declarations/aggregate omissions and independent 4,077-path/253-notice evidence. Its references must include the raw attribution manifest matching that digest, audit, notice payload/index and omissions provenance. Loading a bundle never creates acceptance. The unchanged validator's historical `baseLicenseReviewPassed` field represents bounded engineering acceptance here, not a new license, legal warranty, mandatory human legal-clearance gate or complete rights map. Historical child `legalAssurance:false` / `humanLegalReviewPassed:false` flags stay false.

## Exact obligation inventory and coverage schema

Parent owns the real reviewed `ops/ci/gate-obligations.json`, included in the premeasurement source freeze:

```text
{version:1,gates:[{id:"PRO-01",obligations:[
  {id:"PRO-01/registry-type-negatives",stepId:"units",
   producer:"tests/ACTUAL-FROZEN-TEST.test.ts",
   assertionId:"ACTUAL-EXACT-ASSERTION-NAME",proofKind:"node-test"}
]},...exactly PRO-01 through PRO-25]}
```

Require 25 unique gates, 1–256 obligations per gate, at most 2048 total; obligation IDs are globally unique ASCII `PRO-NN/[a-z0-9-]+` (at most 128 characters). `stepId` must identify a completed prerequisite, `producer` a frozen source file, `assertionId` an exact 1–512 character identity. `proofKind` is only `node-test` or `typed-result`. No command, import, predicate, expression or automatic success instruction is evaluated. The maintained inventory omits its own source digest to avoid a self-hash cycle.

The outcome supplies:

```text
obligationIndex:{inventoryPath:"ops/ci/gate-obligations.json",
 inventoryEvidencePath:"docs/evidence/pro/EXACT-VERIFICATION/gate-obligations.json",
 inventorySha256:"EXACT-FROZEN-INVENTORY-HASH",
 coveragePath:"docs/evidence/pro/EXACT-VERIFICATION/gate-coverage.json",
 coverageSha256:"EXACT-COVERAGE-BYTES-HASH"}
```

The inventory copy must be byte-identical to its frozen source hash. Coverage is:

```text
{version:1,verificationRunId:"EXACT-PIPELINE-UUID",sourceSha256:"...",
 packageSha256:"...",imageManifestSha256:"EXACT-COPIED-IMAGE-MANIFEST-HASH",
 gates:[{id:"PRO-01",obligations:[
   {id:"PRO-01/registry-type-negatives",stepId:"units",
    producer:"tests/ACTUAL-FROZEN-TEST.test.ts",
    assertionId:"ACTUAL-EXACT-ASSERTION-NAME",proofKind:"node-test",
    status:"passed",evidence:[{path:"docs/evidence/pro/...",sha256:"..."}]}
 ]},...exactly PRO-01 through PRO-25]}
```

Every tuple must match the reviewed inventory exactly once. Missing, extra, duplicate, skipped, todo, failed, foreign or unexecuted obligations reject acceptance. Each has 1–64 unique raw references, all verified. Raw files may substantiate multiple distinct obligations; duplicate references within one obligation reject. The owner must review semantic completeness against the canonical specification, not merely produce 25 gate labels.

## Actual Node proof contract

The actual reporter emits complete JSONL records:

```text
{version:1,event:"test:pass"|"test:fail",file:"FROZEN-RELATIVE-PRODUCER",
 name:"EXACT-ASSERTION-NAME",status:"passed"|"failed"|"skipped"|"todo",
 nesting:NONNEGATIVE-INTEGER-AT-MOST-64}
```

Only actual `test:pass` / `status:"passed"` records count. Every reporter record's file must be in the frozen manifest; any failed/skipped/todo/foreign report rejects. Each producer/name pair in the entire report must occur exactly once, including records outside selected obligations; nesting does not permit duplicate identities. Each selected pair must be present. An ambiguous repeated name, missing assertion or successful command without the actual assertion cannot pass. Inventory should choose unambiguous assertions; one reviewed integration assertion may substantiate more than one distinct obligation when its body actually tests them.

Native evidence must include that suite's exact `assertions.jsonl`. Non-native evidence must include `<stepId>-assertions.jsonl` or `<stepId>.assertions.jsonl` directly under the verification directory; actual wrappers use the first form. The reporter file's exact digest must be included in every obligation it proves.

## Fixed typed-result API

All ten following typed IDs are mandatory in the reviewed inventory and coverage. Their gate/step/producer tuples must match exactly; there is no generic evaluator.

| assertionId                        | Gate   | stepId                                 | producer                                 |
| ---------------------------------- | ------ | -------------------------------------- | ---------------------------------------- |
| `artifact/private-package`         | PRO-20 | private-package                        | scripts/package.mjs                      |
| `artifact/production-images`       | PRO-21 | reference-images                       | scripts/qualification/build-images.mjs   |
| `artifact/reference-fencing`       | PRO-21 | release-image-conformance              | tests/pro/image-conformance.test.ts      |
| `review/bounded-attribution`       | PRO-21 | reference-images                       | scripts/qualification/build-images.mjs   |
| `operations/offline-observability` | PRO-19 | offline-observability                  | scripts/qualification/observability.mjs  |
| `performance/comparison-pg17`      | PRO-22 | release-performance-pg17-comparison    | tests/pro/performance/run.ts             |
| `performance/comparison-pg18`      | PRO-22 | release-performance-pg18-comparison    | tests/pro/performance/run.ts             |
| `performance/soak-pg17`            | PRO-23 | release-performance-pg17-soak          | tests/pro/performance/run.ts             |
| `performance/soak-pg18`            | PRO-24 | release-performance-pg18-soak          | tests/pro/performance/run.ts             |
| `review/independent-security`      | PRO-25 | release-postgres-interruption-terminal | scripts/qualification/final-receipts.mjs |

Review step IDs express prerequisite dependency; the collector consumes separately supplied explicit review receipts and does not pretend those infrastructure commands performed a human review. Performance comparison proof includes that profile's actual comparison, stress and skew; soak proof consumes its actual lifecycle/GC/absence observations. Image fencing proof requires both profiles' actual conformance records, five distinct runtime receipts (three workers, control, provider), correct three role hashes and zero final source/control backends. Existing source-frozen conformance code verifies the trusted receipt signatures; this collector does not read signing credentials. Offline observability requires the actual pinned tool identity, all four successful tool phases, cleanup confirmation and matching source hashes.

The pure shared helper is:

```text
typedProofRequiredPaths(assertionId,{
 directory,nativeRuns:Map<stepId,{directory}>,reviewPaths:{security,base},
 reviews:{security:{evidence},base:{evidence}},observabilityDirectory?
}) -> string[]
```

`observabilityDirectory` is needed only for its typed proof, obtained from the exact offline-observability step log. The helper performs no I/O and grants no acceptance. Parent's coverage producer can use it to collect exact raw paths/digests. The validator independently checks the actual contents and requires all returned paths/hashes in the obligation evidence. Every gate also references the exact inventory and coverage bytes; more than 64 deduplicated gate references fails without truncation.

## Quantitative receipt and atomic publication

After exact coverage and all fixed typed proofs pass, the collector derives image/workload/soak/security fields, creates exactly 25 passed gate objects and calls unchanged `validateFinalGates`. No inventory or receipt can override thresholds or substitute numbers/approval booleans.

Explicit `--execute` revalidates that receipt, rehashes all referenced raw evidence and rechecks the current source digest before/after preparing the file. It creates a private 0600 random temporary file under the real `docs/release/`, writes/fsyncs it, then atomically links to `final-gates.json` exclusively. `EEXIST` fails and preserves the existing file. Concurrent publishers have one winner. Only the exact owned temporary inode is removed; the directory is fsynced before success. A post-link durability error remains failure with the target preserved for explicit owner inspection, never silently replaced or called successful.

The existing verifier independently validates and hashes the final receipt again. Actual publication/deployment/licensing decisions remain outside this program. Source/observation changes must precede measurement freeze; missing old measurements require a new affected run, never rewritten evidence.

## Executed authoring checks

```sh
node --test tests/qualification/final-receipts.test.mjs
node_modules/.bin/eslint scripts/qualification/final-receipts.mjs tests/qualification/final-receipts.test.mjs --max-warnings 0
node_modules/.bin/prettier --check scripts/qualification/final-receipts.mjs tests/qualification/final-receipts.test.mjs docs/release/final-receipt-collector.md
```

Eighteen pure tests pass without skips/failures, including all 25 tuple acceptance in a deliberately prevalidated synthetic context; missing/duplicate/skip/todo/foreign actual assertion negatives; artifact/source/frame corruption; exact parent observations; changed source/evidence refusal; concurrent publication and immutable existing-target preservation. Publication tests use isolated temporary fixture projects only. They create no actual project receipt and certify no native workload or release.

Scoped zero-warning ESLint and Prettier pass. No actual final receipt, incomplete current-run inspection, native/Docker/PostgreSQL/browser/network/build/full check, publication or deployment was executed by this track. Editing stops at this runnable handoff; parent owns actual reviewed inventory/coverage production, final review inputs, native execution and RC qualification.

## Independent tooling review corrections

OR-03 now revalidates the exact native inner command and all suite producer/source bindings. Pure negatives cover an omitted or foreign test file, changed spec/custom reporter, foreign destination, concurrency flag and missing/stale producer hash. OR-04 now rejects duplicate producer/name pairs across every assertion record, including non-target records and cross-nesting duplicates. Only the existing three owned files changed. No current receipt, native suite or full check was executed for these corrections.
