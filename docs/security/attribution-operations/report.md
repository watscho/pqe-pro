# Security Review: source

## Scope

Explicit qualification attribution/operations integration delta plus offline actual-image file binding. Supporting source included solely for import/context and prior reviewed hash continuity.

- Scan mode: repository
- Target kind: directory_snapshot
- Target ID: target_sha256_849fbf8338aee2f731752ba5554d31af7dd9eb6f953bfa95d56b3a347e522be8
- Snapshot digest: codex-security-snapshot/v1:sha256:992493a4e9da949a803dae67513857c91b4a3d20ac8d0f7205d0e0289eb0af4b
- Inventory strategy: directory
- Included paths: .
- Excluded paths: none
- Artifacts reviewed: artifacts/independent-audit.json, artifacts/pure-tests.log, artifacts/input-hashes.json, artifacts/execution-additions.json, artifacts/handoff.md

Limitations and exclusions:
- Partial whole-snapshot coverage; completed bounded delta review. No independent baseline subworker under explicit no-delegation boundary.
- No Docker/network/native/live monitoring/legal approval/full RC certification.
- Excluded src/\*\*: Supporting context and97-module exact continuity only; no fresh complete runtime security audit.
- Excluded docs/operations/\*\*: Runbook anchors and synthetic/live claims supporting review only; no live operational exercise.
- Excluded package\*.json: Dependency/import context only; no advisory/database lookup or full dependency audit.
- Excluded src/\*\*: Supporting source hash continuity only, not new whole-runtime audit

### Scan Summary

| Field | Value |
| --- | --- |
| Scan outcome | completed |
| Reportable findings | 0 |
| Severity mix | none |
| Confidence mix | none |
| Coverage | partial |
| Validation mode | offline source review and focused pure tests; independent full recorded-file hash audit |

Canonical artifacts: `scan-manifest.json`, `findings.json`, and `coverage.json`. This report is a deterministic projection of those files.

## Threat Model

Offline build/qualification delta consumes trusted operator repository inputs and fixed attribution records to construct private role images and run pinned offline promtool. No public request entry point or production runtime changes in this review.

### Assets

- Private artifact/source hash integrity; exact notice and SBOM correspondence; shared local qualification lock; local Docker daemon and unrelated containers; honest technical/legal status.

### Trust Boundaries

- scripts/qualification/observability.mjs:98-181 validates local Docker endpoint and image, then fixed execFile arguments/read-only mounts/CPU-memory-PID caps cross operator-to-container boundary.
- scripts/qualification/base-attribution.mjs:456-518 admits no-follow single-link bounded files, inode/stat verification and exact SHA bindings before distribution.
- scripts/qualification/locks.mjs:5-38 lends lock only to a direct verification parent; never grants remote users lock authority.

### Attacker Capabilities

- Untrusted container/tool output and malformed local attribution/manifest inputs are analyzed. Privileged operator/source/Docker-daemon compromise is not invented as a new privilege boundary. No remote attacker entry established.

### Security Objectives

- Reject malformed or drifted notice inventories and manifests; keep legalAssurance and human legal approval false; no downloads/network/native execution by reviewer; maintain bounded subprocess cleanup and shared run exclusion.

### Assumptions

- Explicitly bounded delta only; src/supporting docs included in snapshot for imports and hash comparison, not a fresh whole-engine audit.
- No independent baseline subworker: further agents forbidden. Sequential baseline and packet investigation fallback.
- Docker/native/image-probe receipts are supplied parent evidence; reviewer verifies file/recipe/notice/hash correspondence offline, not container execution.

## Findings

### No findings

No reportable findings survived the canonical discovery, validation, and reportability gates.

## Reviewed Surfaces

| Surface | Risk Area | Outcome | Notes |
| --- | --- | --- | --- |
| Bounded attribution filesystem and model admission | not recorded | No issue found | base-attribution.mjs strict pins/sets/unique-before-Map/no-follow single-link bounded reads and stat rechecks reject malformed bytes, traversal, duplicates and mutation; 12 focused attribution tests included in 32 passing tests. Evidence: artifacts/pure-tests.log, artifacts/independent-audit.json |
| Actual image recipe, notices, SBOM and full checksum correspondence | not recorded | No issue found | 4,077 exact checksum paths; three context and recomputed recipe digests; 253 notices/1,414,257 bytes each; manifest/rebuild/config receipts; 146 base installed instances,88 OS,10 bundles and dependency-reference checks per role. No Docker executed independently. Evidence: artifacts/independent-audit.json, artifacts/independent-audit.mjs |
| Operator-local offline tool execution and owned cleanup | not recorded | No issue found | observability.mjs fixed local Desktop endpoint and cached immutable image; no pull/network; read-only non-root constrained container; bounded exec output/timeouts; removal guards project/role/run/image, lock retained if cleanup unconfirmed. locks.mjs lends only direct verification parent. No remote arbitrary invocation boundary established. |
| Synthetic alert/dashboard qualification and telemetry privacy | not recorded | No issue found | 14 reference plus4 synthetic alerts,27 scenarios89asserts24 exact dashboard expressions; parent outcome asset hashes independently match. No scrape/remote-write/notification targets; no credential-bearing mounts. Bounded raw tool logs are not a general redactor; fixed trusted fixture scope is essential. No Grafana/live delivery claim. Evidence: artifacts/pure-tests.log, artifacts/handoff.md |
| Prospective source freeze and maintained formatting configuration | not recorded | No issue found | plan.mjs binds added root configuration, tool/assets and dependencies; only exact .DS_Store metadata non-input exclusion. Parent metadata-correction child glob permits maintained handoffs while preserving old sealed records. Focused pure freeze/lock/archive tests pass. |
| Integrated production hash continuity and remaining release boundaries | not recorded | No issue found | 97 source modules and194 JS/declarations unchanged vs prior review; private package1692ee7c... unchanged. All441 snapshot inputs unchanged. No human legal approval/baseLicenseReviewPassed inferred; RC/image-native/performance/soak/final candidate remain parent-owned and unqualified here. Evidence: artifacts/independent-audit.json, artifacts/input-hashes.json |

## Open Questions And Follow Up

- Final source/artifact/threshold freeze and complete RC gates are not part of this delta review.
- Legal rights clearance and owner acceptance remain explicitly false; no legal assurance is issued.
- No Docker/native pipeline/live scrape/render/delivery was independently executed. Supplied image/probe/promtool receipts were checked offline.
- Source has no new public entry point in the reviewed delta. Source/daemon/operator compromise already carrying the same authority is not invented as an exploit.
