# Security Review: source

## Scope

Independent integrated PQE 97-module production-source, pinned private package and actual construction-artifact assessment; partial final artifact integrity coverage. No validated security vulnerability established in the reviewed scope.

- Scan mode: repository
- Target kind: directory_snapshot
- Target ID: target_sha256_a87a1a0779bc1fe9876481de1cd40b2a883eea47b93a9756db54a205c16a6607
- Snapshot digest: codex-security-snapshot/v1:sha256:00a3d69f7bd23dd79a93dbec050d12028d8b953a030f519e62bd687bed054174
- Inventory strategy: directory
- Included paths: .
- Excluded paths: none
- Artifacts reviewed: artifacts/integrated/image-binding-delta--manifest.json, artifacts/integrated/actual-images--independent-analysis.json, artifacts/integrated/actual-images--checksum-audit.json, artifacts/integrated/actual-images--context-check.json
- Scan context: Generated source-backed model; one sequential independent reviewer. Primary immutable snapshot is supplemented only by explicitly authorized hashed tooling/consumer overlays and actual image construction evidence. SEC-INTEGRATION-01 resolved; SEC-INTEGRATION-02 remains an artifact-integrity release blocker rather than a claimed vulnerability.

Limitations and exclusions:
- Full checksum/context metadata drift remains: SEC-INTEGRATION-02.
- Actual Docker image bytes/filesystems and native behavior not independently exercised; parent construction metadata is separately identified.
- Third-party dependency implementation/advisory scan and legal attribution review excluded.
- Changes after explicit final hash check require revalidation.
- Excluded src/\*\* outside the exact 97-module production-graph.json import inventory: Historical lab/simulators and unreachable legacy implementation excluded by actual TypeScript program reachability; no whole-repository audit claimed.
- Excluded tests/\*\* except focused pure tests and reviewed profile/bootstrap/runtime-image/control/proxy helpers: Supporting test/guard evidence, not exhaustive test-tree review or native execution.
- Excluded dist/\*\* and packed/package/dist/\*\*: Generated counterparts bound by byte-identical packed/current-dist checks, role/browser import closure and source review; not a second independently claimed code audit.
- Excluded node_modules/\*\*; base image binaries/dependency implementation; advisory feeds and legal acceptance: Inventories, locks, notice/SBOM provenance reviewed; no third-party source/advisory/legal audit.
- Excluded src/server/\*\*; src/web/\*\*; src/catalog/infrastructure/local-\*; src/catalog/infrastructure/{fixture-catalog,http-delivery,postgres-catalog,postgres-config,postgres-cancel,postgres-executor}.ts; src/execution/{application/session,application/event-channel,domain/fleet,infrastructure/resources}.ts; src/protocol/{lab,catalog,reducer,contract-legacy}.ts: Nonproduction legacy/lab paths outside the actual 97-module package program are not claimed audited. Explicit graph inventory, not names alone, defines this exclusion.
- Excluded tests/\*\* except selected pure contracts and reviewed profile/bootstrap/runtime-image/control/proxy helpers: Test implementation is supporting evidence, not an exhaustive test-tree audit; no native test execution.
- Excluded dist/\*\*; packed/package/dist/\*\*: Generated counterparts of reviewed production graph; packed/current-dist byte correspondence, literal import closure and archive bounds reviewed rather than claiming a second independent line-by-line source review.
- Excluded node_modules/\*\*; base image binary/dependency implementation; external advisory feeds: Excluded source/advisory boundary; pinned inventories/hashes are not a vulnerability scan.

### Scan Summary

| Field | Value |
| --- | --- |
| Scan outcome | completed |
| Reportable findings | 0 |
| Severity mix | none |
| Confidence mix | none |
| Coverage | partial |
| Validation mode | Offline source/AST/archive/hash review; 47 unique focused pure tests pass after a retained missing-fixture review-workspace preflight. Standalone old-schema reproducer and actual corrected-manifest consumer executed. |

Canonical artifacts: `scan-manifest.json`, `findings.json`, and `coverage.json`. This report is a deterministic projection of those files.

## Threat Model

Integrated PQE private package and reference worker/control/provider services. Static TypeScript program resolves 97 production modules from nine export facets plus three process entrypoints; 23 production paths differ from the prior prefreeze snapshot. The 200-entry private archive is SHA256 verified and its compiled files match captured dist byte-for-byte.

### Assets

- Tenant business/public data and server-only identity/authorization contexts
- Authority epochs, durable operations/idempotency, whole-generation allocations and physical cancellation debt
- Worker/provider/control credentials, TLS keys and trusted runtime fencing evidence
- Private metrics confidentiality and availability; private release source/image/artifact integrity

### Trust Boundaries

- Untrusted HTTPS input → bounded preparation → host-authenticated OIDC → separate domain authorization → allowed source facades.
- Worker capability → scoped HTTPS control → SQL epoch/row locks → generation operations; owner-only admissions/retirement remain inaccessible over worker endpoint.
- Physical SQL/provider dispatch → original settlement/positive observation → durable metadata settlement, without time-only debt release.
- Trusted process signal/configuration → optional work containment/drain; no public mutation/GC/recovery route.
- Private metrics → authenticated/admitted bounded scrape → validated aggregate telemetry; remote readers cannot choose SQL or label domains.
- Release tarball → restricted parser/hash+AST closure → allowlisted offline role image context → dedicated manual CI and guarded project-owned bootstrap.

### Attacker Capabilities

- Unauthenticated clients can send malformed/slow HTTPS requests or attempt metrics auth; authenticated users control bounded allowed query/input/groups and may cancel.
- Untrusted upstream data can be malformed/oversized; consumers may call public parser/store APIs with attacker data.
- A worker capability holder is generation-scoped; a malicious database owner/Docker daemon/operator already possesses deployment authority and is excluded as a fictitious escalation.

### Security Objectives

- Enforce tenant authorization and strict public/private DTO separation.
- Retain physical reservations through uncertain acquire/cancel/metadata outcomes and fenced-generation recovery.
- Reject corrupted archives/import escapes, hidden publication, mutable source after freeze and unreviewed base attribution.
- Bound metrics/body/parser/queue/memory ownership and contain observability failures.
- Review final source/packed artifact independently without interfering with parent native queue.

### Assumptions

- No further baseline/architecture delegation by assignment; one sequential reviewer independent from implementers.
- No native/Docker/database/browser/network tests, build/pack/full checks or source mutations authorized in this child.
- Snapshot .runtime/security-review/20261026T192333Z/source has 458 maintained/generated files plus 200 safe regular archive entries. Archive SHA256 1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b. Directory digest codex-security-snapshot/v1:sha256:00a3d69f7bd23dd79a93dbec050d12028d8b953a030f519e62bd687bed054174.
- Prior review results are historical: unchanged content can be explicitly revalidated by hash plus control tracing, not automatically certified.
- Explicit final tooling/consumer overlays and actual construction evidence were supplied after snapshot; hashes captured separately without changing the primary directory digest. All 97 current runtime module hashes and selected artifact/delta hashes still match at final validation.
- Actual immutable image metadata binds worker sha256:105108e1991f1cd570ffcbb81fe09cd99c95cfe754d82694b3c5f295fa8765fa; control sha256:711f3d9d5924ae5608baabd985c86fd4a4dcb9955c323b3c71e261960d8a3466; provider sha256:1d699b37dc530a79719ee07ae71e9dd2cfff8597a88dbdbd0f9edcb6933012fe. Selected payload/recipe/installed-lock/SBOM checks pass, but full output/context metadata integrity has retained .DS_Store drift.
- No independent Docker inspection, binary/image-filesystem extraction, live network/database/browser tests, dependency advisory scan or legal approval was executed. Parent-run construction receipts are analyzed as evidence, not silently upgraded to independent native proof.

## Findings

### No findings

No reportable findings survived the canonical discovery, validation, and reportability gates.

## Reviewed Surfaces

| Surface | Risk Area | Outcome | Notes |
| --- | --- | --- | --- |
| Actual image/context/checksum binding and SEC-INTEGRATION-02 | Release acceptance | Needs follow-up | Actual evidence artifacts/images/4678c224-e7a1-46d5-9041-c5bd69f30227 was analyzed read-only. All selected manifest/inventory/SBOM/IID bytes match unique recorded checksums; role recipes, packed compiled closures, 16 installed runtime packages, 146 embedded base-package SBOM entries and explicit nghttp3/ngtcp2 unknowns bind correctly. However, full 3320-path checksum audit fails for .DS_Store and control/.DS_Store; control context additionally has .DS_Store and runtime/.DS_Store absent from its recorded context recipe. All recorded context hashes match. This is retained artifact metadata drift, not a demonstrated attacker/vulnerability. Do not accept the complete checksum/reproducibility gate until parent establishes an explicitly revalidated immutable output/context binding. No deletion, checksum overwrite, assertion relaxation or image-content inference occurred. Exact positive/failure evidence: artifacts/integrated/actual-images--independent-analysis.json, actual-images--checksum-audit.json and actual-images--context-check.json. |
| 97-module production graph and unchanged-control revalidation | Production reachability / private code isolation | No issue found | Read-only TypeScript program from tsconfig.package.json resolves 97 owned modules; 23 changed production paths were reviewed against the prior snapshot, all remaining module hashes explicitly compared and prior controls re-traced. Public facets and three mains exclude legacy lab/fixtures. Actual packed dist is byte-identical to captured dist, with 200 allowlisted regular entries and 16 pinned runtime lock packages. This is source/packed assessment, not native image proof. |
| Bounded preparation, trusted identity, domain authorization and public data | Cross-tenant access / injection / hostile input | No issue found | Revalidated admission-before-read/auth, immutable host/domain contexts, fixed SQL variants+RLS tenant scope, D's independent authorization, cursor HMAC/binding and atomic ID/group/sequence/complete validation. No public identity header override, arbitrary SQL, private context publication or executable rendering established. Selected pure JWT/cursor/store/SSR/structure/frame tests passed after correcting test-workspace omissions; failed initial preflight remains recorded. |
| Physical leases, authority fencing, metadata outcomes and retirement | Unsafe debt release / split ownership / replay | No issue found | Prior store epoch/budget/operation mutations remain unchanged except private metric reads. Resource ownership changes are absent from telemetry deltas. Begin precedes dispatch, lookup is generation/hash scoped and does not repeat business operations; original source settlement and trusted fencing/positive source observation govern release. Source capability and required/optional deadline checks remain after queued and metadata acquisition. Driver/cancellation TLS and frame guards are unchanged by hash and revalidated at consuming paths. No heartbeat-only release established. |
| Phase/resource telemetry and private role scrapes | Secret disclosure / unbounded cardinality / scrape ownership | No issue found | Telemetry phase/terminal/source schemas reject unknown or hostile accessor/prototype input and fixed enum combinations; bounded copied rings never promote correlation IDs to labels (src/telemetry/bounded.ts, phase.ts, validation.ts). Worker metrics require hashed bearer auth. Control/provider use a separate TLS metrics listener with auth before read, one original sample in flight, eight sockets and bounded output/finish; store pools and read ownership survive disconnect (src/shared/infrastructure/private-metrics.ts:84-147). Store JSON exposes counts/budgets, not credentials or business values; invalid data fails scrape, not zero. Pure telemetry tests pass. |
| Trusted SIGUSR2 optional containment and graceful/destructive closure | Control-plane exposure / cleanup ownership | No issue found | runConfiguredRuntime registers SIGUSR2 only for managed runtimes exposing disableOptionalGroups; no public route is added. optionalSourcePolicy gates group grants only, retains required/preparation and physical cleanup. Existing started work is not claimed cancelled by disable. Source checks kind before/after queue and metadata begin. Shutdown continues awaiting handler/source ownership and reports quarantined debt; observer callbacks are exception-contained and do not acknowledge cleanup. |
| Private archive, import closure, dependency locks and role context | Path traversal / code injection / package contamination | No issue found | Restricted tar parsing rejects duplicate/traversal/link/extension/truncated/checksum inputs before writes, with decompression/file caps (scripts/qualification/archive.mjs). verifiedPackage binds archive SHA, file set and compiled hashes; runtimeClosure traverses literal static/dynamic imports and fixed externals, excludes owner Docker/signing/lab modules. Independently executed pure parser/closure checks resolve worker 57/control 23/provider 25 modules; browser/protocol/React closure is 14 modules without server infrastructure. Docker context copies runtime allowlist only; npm-ci ignores lifecycle scripts and verifies exact installed lock metadata. No publish/deploy command exists in this pipeline. |
| Bounded base inventory and explicitly announced tooling delta | Filesystem escape / fabricated attribution | No issue found | Inventory checks no-follow regular files, hardlinks/symlinks, stable inode/stat, directory/depth/package/read/output limits, duplicate/structured manifests, in-tree license references and explicit installed dependency/bundle provenance. Independent review of the separately captured three-file delta preserves empty nghttp3/ngtcp2 as unknown observed versions and omits empty CycloneDX versions without inventing them; reviewPassed remains false. A pure 12-test inventory suite passes. Base inventory construction is neither legal approval nor a dependency-advisory/security scan. |
| Dedicated manual CI, locks and fixed owned bootstrap targets | Untrusted automation / destructive target confusion | No issue found | Workflow is manual, permissions empty, dedicated self-hosted environment, no checkout/untrusted PR/actions/upload/publish. User inputs are env values quoted as arguments, validated by source hash/profile/base regex. Verifier requires candidate-20261026, local Docker Desktop, fixed Node/PG images, rejects ambient DSN/Docker/TLS overrides and serializes under locks. Bootstrap profiles permit two explicit directory/port sets only and verify container labels/image/port plus DB marker/version. Scoped v2→v3→v4→v5 schema chain retains business reader privileges and migration hash guards. No live bootstrap/fault command executed by this reviewer. |
| SEC-INTEGRATION-01 producer/consumer image-manifest contract | Fail-closed qualification correctness | No issue found | SEC-INTEGRATION-01 was a fail-closed integration issue, not a security vulnerability. Explicit parent correction in tests/pro/runtime-artifacts.ts now requires baseInventorySha256/buildProfile/buildEnvironment/config IDs, recomputes role artifact identity and verifies bounded no-symlink inventory/SBOM bytes with unique recorded checksums. Three adversarial tests and the actual supplied manifest consumer pass in an isolated copied workspace. Strict unknown-key rejection remains. Original reproducer/failure and corrected source hashes are preserved. |

## Open Questions And Follow Up

- Revalidate a corrected immutable output/context artifact binding after retaining failed SEC-INTEGRATION-02 observations.
- Final runtime/performance/soak, base legal attribution and dependency advisory acceptance remain separate parent-owned release gates.
- Selected payload binding passes, but SEC-INTEGRATION-02 full recorded-checksum and unrecorded context metadata drift remains. Preserve failed evidence and establish an explicitly revalidated immutable output/context binding before full artifact acceptance.
  - Follow-up prompt: Review deferred unit actual-image-binding and close its stated proof gap. Paths: artifacts/images/4678c224-e7a1-46d5-9041-c5bd69f30227/.
