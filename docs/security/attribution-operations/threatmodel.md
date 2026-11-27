# Threat Model

Offline build/qualification delta consumes trusted operator repository inputs and fixed attribution records to construct private role images and run pinned offline promtool. No public request entry point or production runtime changes in this review.

## Assets

- Private artifact/source hash integrity; exact notice and SBOM correspondence; shared local qualification lock; local Docker daemon and unrelated containers; honest technical/legal status.

## Trust Boundaries

- scripts/qualification/observability.mjs:98-181 validates local Docker endpoint and image, then fixed execFile arguments/read-only mounts/CPU-memory-PID caps cross operator-to-container boundary.
- scripts/qualification/base-attribution.mjs:456-518 admits no-follow single-link bounded files, inode/stat verification and exact SHA bindings before distribution.
- scripts/qualification/locks.mjs:5-38 lends lock only to a direct verification parent; never grants remote users lock authority.

## Attacker Capabilities

- Untrusted container/tool output and malformed local attribution/manifest inputs are analyzed. Privileged operator/source/Docker-daemon compromise is not invented as a new privilege boundary. No remote attacker entry established.

## Security Objectives

- Reject malformed or drifted notice inventories and manifests; keep legalAssurance and human legal approval false; no downloads/network/native execution by reviewer; maintain bounded subprocess cleanup and shared run exclusion.

## Assumptions

- Explicitly bounded delta only; src/supporting docs included in snapshot for imports and hash comparison, not a fresh whole-engine audit.
- No independent baseline subworker: further agents forbidden. Sequential baseline and packet investigation fallback.
- Docker/native/image-probe receipts are supplied parent evidence; reviewer verifies file/recipe/notice/hash correspondence offline, not container execution.

---

## Saved Model Context

- Source: scan
- Scan: 7cf3e342-dbc9-4e39-ba31-16ae413355d4
- Target: source
- Snapshot: codex-security-snapshot/v1:sha256:992493a4e9da949a803dae67513857c91b4a3d20ac8d0f7205d0e0289eb0af4b
- Result status: completed
- Model origin: not recorded
- Model scope: not recorded
- Scan scope: .
- Scan scope description: Explicit qualification attribution/operations integration delta plus offline actual-image file binding. Supporting source included solely for import/context and prior reviewed hash continuity.
