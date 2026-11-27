# Integrated security review checkpoint

Review is ongoing against `.runtime/security-review/20261026T192333Z/source` and private package SHA256 `1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b`. This is not a completed review or RC acceptance.

## Integration issue SEC-INTEGRATION-01

The captured `scripts/qualification/build-images.mjs:178` always adds `evidence.baseInventorySha256` after the actual base inventory is saved. The strict top-level `manifestSchema` in captured `tests/pro/runtime-artifacts.ts:26` has no `baseInventorySha256` field. Consequently every successful generated production-image manifest is rejected as an unknown field by `runtimeArtifacts()` before native image qualification can start.

This is a fail-closed integration/correctness issue, not a demonstrated security vulnerability. The parent owns the fix: explicitly validate the required digest in the schema and bind it to the actual bounded base inventory bytes; retain the independently pending attribution/advisory review status. Do not remove strict unknown-key rejection or treat construction as legal/security acceptance. Add a meaningful producer-to-consumer manifest contract check and revalidate the exact changed source hashes.

Confirmed with the safe synthetic metadata reproducer `.runtime/security-review/20261026T192333Z/reproduce-image-schema.mjs`, exit 0. The sample is deliberately not an actual image or image-conformance result.

## Completed source checkpoint

The actual TypeScript production program contains 97 modules; all were covered through explicit unchanged-hash/control revalidation and direct review of 23 changed paths plus their callers. At this checkpoint, zero current production hashes differ from the reviewed snapshot. The prior sealed prefreeze artifacts were not edited. The 200-entry private archive matches the supplied SHA256, and every packed compiled file equals the captured `dist` counterpart. Its 16 runtime lock packages remain pinned. Independently inspected compiled role closures contain worker 57, control 23 and provider 25 modules; browser/protocol/React closure contains 14 modules without server infrastructure. See [graph](2026-10-26-integrated/production-graph.json), [packed analysis](2026-10-26-integrated/packed-analysis.json) and [hashes](2026-10-26-integrated/source-and-archive-hashes.json).

After repairing missing test-only capture inputs in a separate disposable copy, 44 unique focused pure tests pass across JWT/cursors, frame guards, public structure, browser/SSR, telemetry, restricted archive/import closure, locks and base inventory. The initial review-workspace preflight failed and is retained explicitly; assertions/source were not relaxed. See [execution checkpoint](2026-10-26-integrated/execution-checkpoint.json).

The parent-announced three-file image-tooling delta was captured separately and reviewed without mutating the scan target. Empty observed Node component versions remain explicit unknowns; CycloneDX versions are not fabricated. Inventory/bundle/manifest provenance and legal/advisory review remain separate. See [delta hashes](2026-10-26-integrated/release-tooling-delta-hashes.json).

## Image binding follow-up

The parent supplied actual construction evidence `artifacts/images/4678c224-e7a1-46d5-9041-c5bd69f30227/` and explicit tooling/consumer deltas. SEC-INTEGRATION-01 is now resolved for those captured deltas: strict required inventory/build fields, recomputed role recipes, manifest/config rebuild IDs, bounded inventory/SBOM reads and unique recorded checksums are validated. Three adversarial tests pass, and the real generated manifest is accepted by the consumer in the isolated pure workspace without Docker work. Unknown keys remain rejected.

Selected code/metadata payload binding passes independently: all role compiled closures match the private package, all 16 installed lock entries match, recipes recompute, config IIDs/rebuild manifest IDs match, and 146 embedded base-package entries map to each 292-component role SBOM. The inventory contains 88 OS packages and 10 embedded bundles. Empty nghttp3/ngtcp2 versions remain explicit unknowns. Legal/advisory acceptance is not inferred.

### SEC-INTEGRATION-02: preserved output/context metadata drift

The independent full checksum audit does **not** pass. Among 3,320 unique recorded checksum paths, `.DS_Store` and `control/.DS_Store` no longer match their recorded hashes. The control context also contains two files absent from its recorded context recipe: `.DS_Store` and `runtime/.DS_Store`. All recorded context file hashes and selected code/SBOM/inventory payloads match. These observations establish artifact metadata drift, not an attacker or a vulnerability, and do not prove what the already built immutable image contains.

No file was deleted, checksum overwritten, assertion relaxed or failed evidence discarded. The parent must preserve this failed audit and establish a new explicit clean immutable artifact/context binding before passing the complete checksum/reproducibility gate. Do not claim the full artifact set is unchanged merely because executable files match. The reviewer cannot perform a Docker image extraction/rebuild under this track's scope.

Exact failure/positive metadata is retained in `.runtime/security-review/20261026T192333Z/actual-images/{checksum-audit,context-check,independent-analysis}.json`; the accepted security scan also retains supplemental copies. Actual role image IDs are recorded in `independent-analysis.json`.

## Pending final acceptance

Standard scan `d8446bec-620d-4aae-a6a3-053ae9ef10bb` is complete and sealed with explicit partial coverage for SEC-INTEGRATION-02. Read the generated [final report](2026-10-26-integrated/final/report.md). No PRO-25 pass is claimed. Dependency advisories, final native/fault/performance/soak qualification and legal attribution acceptance remain separate gates. Any source/artifact correction requires explicit hash revalidation.

This reviewer made no runtime/config/test source changes and executed no shared/native/Docker/database/browser/network/build/pack/full-check command. All changed artifacts stay inside `docs/security/` and `.runtime/security-review/`. Editing has stopped at this checkpoint.
