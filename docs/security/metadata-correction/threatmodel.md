# Threat Model

Narrow prospective correction assessment for SEC-INTEGRATION-02: source/context hash traversal, package copy filter, Dockerignore, image runtime-content probe and strict production manifest consumer. Selected build evidence is f13e7190-c082-4a6b-9971-b81bfc7f5764, package SHA256 1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b.

## Assets

- Integrity of maintained source, role context and recorded evidence
- Binding between selected image role recipe, full manifest/config identity, runtime content receipt and private package
- Preserved historical failed evidence and truthful final release acceptance

## Trust Boundaries

- Ambient Finder .DS_Store entries → explicit single-name non-input policy: hash/copy/Dockerignore paths must agree, every other hidden or code file remains bound.
- Source/pack/context → offline no-mount image probe: runtime receipts reject .DS_Store, project src/tests/.runtime, symlink and special files.
- Actual manifest → strict runtimeArtifacts consumer: exact policy/runtimeContents literals, selected checksums and recipe/rebuild bindings.

## Attacker Capabilities

- A source/artifact reader may supply corrupted metadata; a local concurrent desktop process may add Finder metadata. Arbitrary operator/Docker compromise already owns the release host and is not an invented escalation.
- A malicious file outside the exact declared metadata name must not disappear from source/context integrity.

## Security Objectives

- Declare non-input policy prospectively for new builds; never reinterpret historical checksum failures as success.
- Preserve strict unknown-key, source/hidden-guard drift and nonregular-input rejection.
- Verify complete recorded checksums and context membership under exactly the declared new policy.
- No native/Docker/network/build/shared mutation; preserve every earlier sealed report.

## Assumptions

- One sequential independent reviewer; no further baseline/architecture delegation by assignment.
- Read-only analysis of parent-run Docker probe receipts, not independent Docker execution or image filesystem extraction.
- Future attribution supplements change final image identities; this checkpoint never automatically passes PRO25 or RC gates.
- New 28-file immutable narrow snapshot digest codex-security-snapshot/v1:sha256:6a7fefb2ba6c67bf9f218f7c3b7452ea35146e26b5b7cb744c086861ea9540b3; old sealed reports remain untouched.

---

## Saved Model Context

- Source: scan
- Scan: e43f1723-41f4-4ab7-9fc0-e8be495ff5e9
- Target: source
- Snapshot: codex-security-snapshot/v1:sha256:6a7fefb2ba6c67bf9f218f7c3b7452ea35146e26b5b7cb744c086861ea9540b3
- Result status: completed
- Model origin: not recorded
- Model scope: not recorded
- Scan scope: .
- Scan scope description: Complete narrow prospective correction review for SEC-INTEGRATION-02 at image checkpoint f13e7190-c082-4a6b-9971-b81bfc7f5764. No reportable security finding established in this correction scope.
