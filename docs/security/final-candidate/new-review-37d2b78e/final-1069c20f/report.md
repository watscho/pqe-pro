# Independent frozen-candidate static security review — 1069c20f

Date: 27 October 2026, Asia/Tbilisi. Reviewer: Independent PQE static security reviewer - Codex - new-review-37d2b78e.

## Decision

The independent manual static security assessment is complete for source `1069c20f7ca168fcd9b947b9cabaaf600440b3610f1a86a336e9408d14717e1b`, private package `2683b4da098998fa614d9dd678e5d6f89643f021ea166284275863e15bd4d884` and the three exact role images below. No reportable security vulnerability or unresolved security blocker was established.

| Role | Image ID |
| --- | --- |
| Worker | `sha256:5aad91aa612558b48fbbc145631803e3fdba473bd5111ae4bc746f1b0742f941` |
| Control | `sha256:4c412c30598936f5684426e64598387674811971bf515ca97fc0b2894526b3ad` |
| Provider | `sha256:b7b5f7a23608e71ee3bbcadcdd9acaf6983aa9343ac28799aa2477a9fc1c4270` |

`complete-frozen-candidate` means this reviewer's completed assessment of the maintained trust boundaries and supporting privileged mechanisms, using the full independently assessed source-78 baseline plus the exact reviewed six-file delta and current artifact binding. It is not a claim that every ordinary assertion or license notice was proved line by line, an absence-of-vulnerabilities guarantee, or a formal scanner result.

The source-stage pending artifact requirement in `source-review.md` is now closed by the checks below. The two preliminary delta reports remain unchanged historical records of the live-file phase; their observed hashes match this immutable snapshot. The source-78 review/evidence and exact prior selected receipt also remain unchanged. No unrelated reviewer's completed assessment or scanner receipt is inherited.

This security receipt does not pass native qualification, the full release pipeline, measured load/soaks, production/RC readiness, deployment, licensing or legal assurance. Both earlier failed campaigns remain failed and their original causes remain unconfirmed.

## Scope, threat model and baseline continuity

The current immutable root is `docs/evidence/pro/2026-10-27T05-20-28.328Z-verification/source/`. Source anchors in the delta reports refer to files whose exact hashes match that root. All 598 snapshot files match the current manifest; its ordered file map independently recomputes to the selected source digest. The manifest and archive were independently hashed.

Manifest comparison against source `78daa51f93a9b683cf7ba0380da9c155d35a5eb965f213521bce45eb5b1e51d5` establishes three additions, three modifications and no removal. The other 592 inputs are identical. Each changed/new input matches the separately read source or complete diff recorded in the startup and mass-cancellation assessments. Hashing establishes continuity; the six changed inputs received source analysis rather than being classified from hashes alone.

Public request envelopes, bearer evidence, requested groups/IDs, source bodies, event chunks and snapshots are untrusted. Tenant data and private authorization/destination context, bounded memory and physical operations, durable generation reservations/cancellation debt, terminal protocol integrity and artifact/evidence identity are protected assets. Configured issuer/JWKS, registered adapters/SQL variants, private configuration, database writers, Docker/fencing owner and the local qualification operator are trusted infrastructure. Failure and uncertain acknowledgement at those boundaries are assessed; compromise of the administrator controlling code, credentials and evidence together is outside scope.

The unchanged baseline was independently traced through preparation admission/memory transfer; identity/current authorization and D reauthorization; signed cursor bindings; authority epochs/idempotency and physical budgets; trusted fencing and positive settlement; fixed read-only SQL/FORCE RLS/TLS/driver cancellation; strict HTTP/provider ownership; atomic framing/publication/backpressure; browser generations/React/SSR; private configuration/logging/distribution; legacy loopback lab/local fleet recovery; owned bootstrap/fault/watchdog/cleanup; measurement/reporting ownership; and artifact/CI/final-evidence integrity. Detailed source anchors and dispositions are retained in `baseline-78/report.md` and `baseline-78/coverage.json`.

No unchanged domain rule, registered query, authorization, protocol contract, source adapter, cancellation/debt store, fencing mechanism, database grant, build script, dependency pin or workload/deadline/assertion requirement was modified by this delta.

## Changed boundary dispositions

Provider startup diagnostics read own Error data descriptors without invoking property getters, follow at most six non-repeated errors and emit fixed stage/cause strings plus a nullable fixed transaction disposition. Observed uncertainty dominates nested not-started classifications. No raw message, stack, SQL, provider/destination data, credential or configuration value is copied. Runtime stages cover store verification/claim/reconcile/construction and application/metrics listen. Original startup and cleanup errors remain separate aggregate entries; the process wrapper retains generic private startup handling. The diagnostics do not determine settlement, readiness eligibility, ownership or capacity release.

The provider test fixture captures only after readiness fails. Read-only inspect/log operations target the captured owned container, have independent output/time caps and retain only a bounded state projection and strict whitelisted diagnostic records. Evidence uses an owned generation-derived name, exclusive creation and mode `0600`. Failed capture yields a fixed unavailable flag; failed evidence publication is retained with the original readiness error. Existing trusted startup cleanup/fencing remains responsible for release. Seven authored pure tests cover privacy, categories, uncertainty preservation, cyclic/deep causes, getter avoidance and whitelist bounds; they were read, not executed here.

The mass-cancellation subscriber accepts Node request/response instances, filters to at most three owned worker hosts and retains at most 16 numeric non-200 statuses with fixed routes and test-owned phase/wave/generation. Host is read only for filtering; no headers, authorization values, arbitrary query strings or response bodies are persisted. It performs no new business call. Subscription is removed in finally. Warmup waits for all six original bounded requests without retry and still requires every snapshot to validate and complete fully; rejected work remains failure.

Known-failure observation aborts clients, attempts unlock and awaits original pending work before collecting at most three bounded sanitized metrics projections, then runs unchanged trusted cleanup. Snapshot schemas retain numeric resource/process data and bounded sanitized telemetry, discarding unknown fields; unavailable metrics are a fixed flag. Artifact/cleanup failures are aggregated without replacing earlier failures. Late cleanup-only errors can have no earlier metrics snapshot; no universal observation guarantee is inferred. Exact physical cancellation, original backend identity/absence, saturation, debt/resource, deadline and resumed-root assertions remain unchanged.

`source-review.md`, `startup-delta-unfrozen/review.md` and `mass-cancellation-delta-unfrozen/review.md` record the exact six identities, source anchors, limits and supporting paths. No reportable issue was established in the changed paths.

## Current package and image binding

The verifier-owned `package.tgz` hashes to the selected package digest; its manifest hashes to `c57cf7c4f78ca43f07be0e09978780d046389de0d599233996f8ba5f7002b1a2`. Its 202 tar entries are regular files and their path set equals the package manifest. Actual package metadata remains private, with empty scripts/dev dependencies and exact runtime pins `jose 6.2.13`, `pg 8.23.1`, `zod 4.6.7`, Node `>=24.13.0 <25` and the existing React peer range. Runtime dependency records match the previous package.

The declared compiled delta is exactly the added startup helper JavaScript/declaration and modified provider runtime JavaScript, with no removal or other compiled hash change. Each of those three actual tar members was hashed and matches its current compiled record. The helper/declaration and complete compiled provider-runtime diff were read; they implement the reviewed source change without an additional production behavior delta.

The actual image manifest hashes to `f98c772551d77e12138f8abc37585136e44f0edd7da5d04422413436a2513af4`; its package binding and all supplied role image/config/artifact IDs agree. All three artifact recipe hashes independently recompute from role, actual package digest, base, build profile and declared context hashes/metadata. Each current primary/rebuild hash/metadata map agrees, and recorded image/config IDs agree across the rebuilds.

Worker and control context hash/metadata maps are unchanged at 1,377 and 1,343 files. Provider context is 1,346 files: 1,344 unchanged hashes, one modified runtime JavaScript and one added helper JavaScript; metadata adds only the new helper. Both changed provider files in both primary and rebuild contexts match the inspected package member hashes. No symlink or multiply linked file was observed among these four targeted paths.

The base digest, build profile, dependency records and base attribution/inventory digests remain unchanged. The earlier independent 8,142-entry/4,065-primary-context inspection is retained in `baseline-78/initial-artifact-checks.json`; the full image audit was not repeated. The current SHA256SUMS file itself matches digest `04f26ea7fd97d0b51b3daad55695ca84cd51932615961658c0357fba6e600e6d`; its entire entry set was not swept. Current artifact checks are a targeted retained-file/manifest/recipe/delta binding, not independent compilation, rebuilding, live Docker inspection or a claim that every current image file was independently rehashed. Exact values and check counts are in `bindings.json`.

## Coverage, qualification and method limits

The 598-input inventory has 132 source inputs, 142 test inputs, 29 scripts, 268 operations inputs, four infrastructure inputs, four specification/status documents, one CI workflow and 18 root/configuration inputs. The operations count includes 252 non-executable notice payloads. Their integrity and bounded loader treatment were inspected; exhaustive legal reading is not claimed. Ordinary assertions were triaged for authority/side effects; all identified material implementation, privileged fixture and evidence mechanisms were resolved through source analysis. No in-scope security coverage item remains open.

The parent reports a subsequent instrumented PG17/PG18 mass-cancellation pass. This reviewer did not execute it. It does not establish the original failures' causes or retroactively pass either failed campaign. Current full-pipeline/native/performance/soak acceptance remains parent-owned and pending; this assessment makes no timing, readiness, remote shutdown, sustainable capacity or RC claim.

Only ordinary local file/diff/search/JSON/archive/SHA-256 and authorized report/copy/receipt operations were used. No application/project code, test, compiler/build, formal scanner/preflight/finalizer, Docker, database, browser, network, fault, migration or install was executed. No private runtime configuration/credential was read; maintained inputs, runtime state, ledgers/debt and historical evidence were not changed. No extra agent/chat was contacted. The prior source-78 receipt was exclusively preserved and verified before any selected replacement.

Explicit exclusions remain fresh advisory/CVE intelligence, exhaustive third-party/base-OS implementation audit, arbitrary downstream deployments/adapters/poolers, independent native/browser/provider qualification, measured performance/soaks and legal/license approval. Licensing remains undecided and legal assurance is false. These exclusions are not reported as passed checks. After receipt publication this reviewer performs no measurement-window activity unless the parent explicitly supplies a further required change.
