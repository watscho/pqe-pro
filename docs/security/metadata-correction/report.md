# Security Review: source

## Scope

Complete narrow prospective correction review for SEC-INTEGRATION-02 at image checkpoint f13e7190-c082-4a6b-9971-b81bfc7f5764. No reportable security finding established in this correction scope.

- Scan mode: repository
- Target kind: directory_snapshot
- Target ID: target_sha256_fb6455cc074226eb00a3d24c0c360c97c89853c22dbe0f084bea03b58da13f27
- Snapshot digest: codex-security-snapshot/v1:sha256:6a7fefb2ba6c67bf9f218f7c3b7452ea35146e26b5b7cb744c086861ea9540b3
- Inventory strategy: directory
- Included paths: .
- Excluded paths: none
- Artifacts reviewed: artifacts/metadata-correction/audit.json, artifacts/metadata-correction/hashes.json
- Scan context: Generated source-backed model, single sequential independent reviewer. Old sealed reports and historical checksum failures remain unchanged. This checkpoint is not a final candidate or automatic PRO25 pass.

Limitations and exclusions:
- Offline image filesystem probe receipts were executed by the parent, not re-executed by this reviewer.
- Future attribution supplements and final image/source/artifact changes need explicit revalidation.
- Unchanged runtime, native/fault/performance/soak, dependency advisory and legal acceptance remain outside this narrow review.
- Excluded Unchanged runtime implementation and prior sealed assessments: Narrow correction scope; prior evidence preserved, not upgraded to a new whole-project review.
- Excluded Live Docker/image extraction/native/fault/performance/soak and legal/advisory acceptance: Only static/read-only artifact analysis and focused pure tests authorized; parent-run receipts remain separately attributed.
- Excluded Unchanged 97-module runtime implementation and prior sealed assessments: Narrow correction scope; prior results preserved rather than silently expanded.
- Excluded Live Docker/image extraction/native/fault/performance/soak and legal/advisory acceptance: Reviewer authorization is static/read-only artifact and focused pure tests only; parent-run probe receipts are distinguished from independent execution.

### Scan Summary

| Field | Value |
| --- | --- |
| Scan outcome | completed |
| Reportable findings | 0 |
| Severity mix | none |
| Confidence mix | none |
| Coverage | complete |
| Validation mode | Offline source/delta/manifest/context/checksum analysis; five focused pure tests pass (167.722959ms); independent strict-manifest actual positive, 11 mutation negatives and four hidden/near-name drift checks pass. |

Canonical artifacts: `scan-manifest.json`, `findings.json`, and `coverage.json`. This report is a deterministic projection of those files.

## Threat Model

Narrow prospective correction assessment for SEC-INTEGRATION-02: source/context hash traversal, package copy filter, Dockerignore, image runtime-content probe and strict production manifest consumer. Selected build evidence is f13e7190-c082-4a6b-9971-b81bfc7f5764, package SHA256 1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b.

### Assets

- Integrity of maintained source, role context and recorded evidence
- Binding between selected image role recipe, full manifest/config identity, runtime content receipt and private package
- Preserved historical failed evidence and truthful final release acceptance

### Trust Boundaries

- Ambient Finder .DS_Store entries → explicit single-name non-input policy: hash/copy/Dockerignore paths must agree, every other hidden or code file remains bound.
- Source/pack/context → offline no-mount image probe: runtime receipts reject .DS_Store, project src/tests/.runtime, symlink and special files.
- Actual manifest → strict runtimeArtifacts consumer: exact policy/runtimeContents literals, selected checksums and recipe/rebuild bindings.

### Attacker Capabilities

- A source/artifact reader may supply corrupted metadata; a local concurrent desktop process may add Finder metadata. Arbitrary operator/Docker compromise already owns the release host and is not an invented escalation.
- A malicious file outside the exact declared metadata name must not disappear from source/context integrity.

### Security Objectives

- Declare non-input policy prospectively for new builds; never reinterpret historical checksum failures as success.
- Preserve strict unknown-key, source/hidden-guard drift and nonregular-input rejection.
- Verify complete recorded checksums and context membership under exactly the declared new policy.
- No native/Docker/network/build/shared mutation; preserve every earlier sealed report.

### Assumptions

- One sequential independent reviewer; no further baseline/architecture delegation by assignment.
- Read-only analysis of parent-run Docker probe receipts, not independent Docker execution or image filesystem extraction.
- Future attribution supplements change final image identities; this checkpoint never automatically passes PRO25 or RC gates.
- New 28-file immutable narrow snapshot digest codex-security-snapshot/v1:sha256:6a7fefb2ba6c67bf9f218f7c3b7452ea35146e26b5b7cb744c086861ea9540b3; old sealed reports remain untouched.

## Findings

### No findings

No reportable findings survived the canonical discovery, validation, and reportability gates.

## Reviewed Surfaces

| Surface | Risk Area | Outcome | Notes |
| --- | --- | --- | --- |
| Exact prospective non-input policy | Integrity exclusion scope | No issue found | Only exact basename .DS_Store is excluded by artifactFileHashes (scripts/qualification/file-hashes.mjs:9), maintained source traversal (scripts/qualification/plan.mjs:105), package cp filter (scripts/package.mjs:111) and Dockerignore last rule (ops/containers/context.dockerignore:5). Every other input remains bound. Pure tests prove code and hidden guard drift remains visible; independent negatives prove .env/.guard.json/.DS_Store.backup/.DS_Store.js are still hashed. Strict manifest requires exactly \[.DS_Store\], rejecting broader/missing policies. This is a new build policy, not reinterpretation of prior failed checksums. |
| Offline image-content probe and strict receipt | Metadata/source leakage / nonregular content | No issue found | Captured builder probe walks /opt/pqe under bounded directory/file counts, rejects any .DS_Store/symlink/special file, checks root src/tests/.runtime absent and returns counts only (scripts/qualification/build-images.mjs:363-387). It runs no-network/read-only/cap-drop/no-new-privileges. Consumer requires literal root/zero metadata/source+test absence and bounded file/directory counters (tests/pro/runtime-artifacts.ts:27-34). Parent receipts report worker1122/control1088/provider1090 files, matching independently counted context runtime inputs. Eleven independent policy/probe mutations reject. Reviewer did not execute Docker or independently extract image filesystems. |
| Selected f13e7190 checksums, contexts and role identities | Artifact substitution / unrecorded inputs | No issue found | Independent read-only audit checks all 3317 recorded checksum paths: zero hash mismatches, duplicates, metadata-policy violations or nonregular recorded files. Worker1124/control1090/provider1092 context inputs exactly match recorded sets, with zero changed/unrecorded/nonregular inputs. Role recipe hashes recompute, full manifest+config IDs match independent rebuild receipts and selected package remains 1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b. Actual supplied manifest passes strict schema. Selected input hashes remain unchanged at final check. |
| Historical failed evidence and future release binding | False acceptance / evidence rewriting | No issue found | Earlier sealed reports and failed 4678c224 checksum/context observations are untouched and remain failed. SEC-INTEGRATION-02 is corrected only for this newly declared policy/build checkpoint f13e7190. Attribution supplements will create new final images: this review neither certifies them in advance nor passes PRO25, native/fault/performance/soak, dependency-advisory or legal gates. Final source/artifact changes require explicit hash and control revalidation. |

## Open Questions And Follow Up

- Bind and explicitly revalidate later attribution-supplemented final images; no automatic PRO25 or RC acceptance.
