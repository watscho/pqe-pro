# Threat Model

Integrated PQE private package and reference worker/control/provider services. Static TypeScript program resolves 97 production modules from nine export facets plus three process entrypoints; 23 production paths differ from the prior prefreeze snapshot. The 200-entry private archive is SHA256 verified and its compiled files match captured dist byte-for-byte.

## Assets

- Tenant business/public data and server-only identity/authorization contexts
- Authority epochs, durable operations/idempotency, whole-generation allocations and physical cancellation debt
- Worker/provider/control credentials, TLS keys and trusted runtime fencing evidence
- Private metrics confidentiality and availability; private release source/image/artifact integrity

## Trust Boundaries

- Untrusted HTTPS input → bounded preparation → host-authenticated OIDC → separate domain authorization → allowed source facades.
- Worker capability → scoped HTTPS control → SQL epoch/row locks → generation operations; owner-only admissions/retirement remain inaccessible over worker endpoint.
- Physical SQL/provider dispatch → original settlement/positive observation → durable metadata settlement, without time-only debt release.
- Trusted process signal/configuration → optional work containment/drain; no public mutation/GC/recovery route.
- Private metrics → authenticated/admitted bounded scrape → validated aggregate telemetry; remote readers cannot choose SQL or label domains.
- Release tarball → restricted parser/hash+AST closure → allowlisted offline role image context → dedicated manual CI and guarded project-owned bootstrap.

## Attacker Capabilities

- Unauthenticated clients can send malformed/slow HTTPS requests or attempt metrics auth; authenticated users control bounded allowed query/input/groups and may cancel.
- Untrusted upstream data can be malformed/oversized; consumers may call public parser/store APIs with attacker data.
- A worker capability holder is generation-scoped; a malicious database owner/Docker daemon/operator already possesses deployment authority and is excluded as a fictitious escalation.

## Security Objectives

- Enforce tenant authorization and strict public/private DTO separation.
- Retain physical reservations through uncertain acquire/cancel/metadata outcomes and fenced-generation recovery.
- Reject corrupted archives/import escapes, hidden publication, mutable source after freeze and unreviewed base attribution.
- Bound metrics/body/parser/queue/memory ownership and contain observability failures.
- Review final source/packed artifact independently without interfering with parent native queue.

## Assumptions

- No further baseline/architecture delegation by assignment; one sequential reviewer independent from implementers.
- No native/Docker/database/browser/network tests, build/pack/full checks or source mutations authorized in this child.
- Snapshot .runtime/security-review/20261026T192333Z/source has 458 maintained/generated files plus 200 safe regular archive entries. Archive SHA256 1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b. Directory digest codex-security-snapshot/v1:sha256:00a3d69f7bd23dd79a93dbec050d12028d8b953a030f519e62bd687bed054174.
- Prior review results are historical: unchanged content can be explicitly revalidated by hash plus control tracing, not automatically certified.
- Explicit final tooling/consumer overlays and actual construction evidence were supplied after snapshot; hashes captured separately without changing the primary directory digest. All 97 current runtime module hashes and selected artifact/delta hashes still match at final validation.
- Actual immutable image metadata binds worker sha256:105108e1991f1cd570ffcbb81fe09cd99c95cfe754d82694b3c5f295fa8765fa; control sha256:711f3d9d5924ae5608baabd985c86fd4a4dcb9955c323b3c71e261960d8a3466; provider sha256:1d699b37dc530a79719ee07ae71e9dd2cfff8597a88dbdbd0f9edcb6933012fe. Selected payload/recipe/installed-lock/SBOM checks pass, but full output/context metadata integrity has retained .DS_Store drift.
- No independent Docker inspection, binary/image-filesystem extraction, live network/database/browser tests, dependency advisory scan or legal approval was executed. Parent-run construction receipts are analyzed as evidence, not silently upgraded to independent native proof.

---

## Saved Model Context

- Source: scan
- Scan: d8446bec-620d-4aae-a6a3-053ae9ef10bb
- Target: source
- Snapshot: codex-security-snapshot/v1:sha256:00a3d69f7bd23dd79a93dbec050d12028d8b953a030f519e62bd687bed054174
- Result status: completed
- Model origin: not recorded
- Model scope: not recorded
- Scan scope: .
- Scan scope description: Independent integrated PQE 97-module production-source, pinned private package and actual construction-artifact assessment; partial final artifact integrity coverage. No validated security vulnerability established in the reviewed scope.
