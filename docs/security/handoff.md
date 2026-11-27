# Independent security assessment handoff

Date: 26 October 2026. This is a pre-freeze component assessment, not final RC certification. Runtime code, root configuration and peer-owned paths were not changed.

Current result: the [integrated source/packed/image report](2026-10-26-integrated/final/report.md) is sealed under scan `d8446bec-620d-4aae-a6a3-053ae9ef10bb`. It covers the 97-module candidate, private archive `1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b` and actual image construction evidence. No validated security vulnerability was established. Coverage remains partial because full artifact/context integrity has preserved metadata drift (SEC-INTEGRATION-02). SEC-INTEGRATION-01 is fixed and independently revalidated. **Do not pass PRO-25 or the complete checksum gate from this result.** The earlier sealed report below remains historical and byte-identical.

## Integrated assessment final binding

See the [integrated checkpoint](integrated-checkpoint.md), [execution summary](2026-10-26-integrated/final/execution-summary.json), [independent image analysis](2026-10-26-integrated/final/independent-analysis.json), [checksum failure](2026-10-26-integrated/final/checksum-audit.json), [context audit](2026-10-26-integrated/final/context-check.json) and [exact correction/artifact hashes](2026-10-26-integrated/final/correction-and-image-hashes.json). All 97 current runtime module hashes, immutable source snapshot hashes and explicitly captured selected correction/artifact hashes matched at the final check.

The actual metadata selects these distinct immutable role images:

- Worker: `sha256:105108e1991f1cd570ffcbb81fe09cd99c95cfe754d82694b3c5f295fa8765fa`.
- Control: `sha256:711f3d9d5924ae5608baabd985c86fd4a4dcb9955c323b3c71e261960d8a3466`.
- Provider: `sha256:1d699b37dc530a79719ee07ae71e9dd2cfff8597a88dbdbd0f9edcb6933012fe`.

The isolated actual-manifest consumer passes; three additional adversarial tests pass, bringing integrated focused coverage to 47 unique passing pure tests. Required strict inventory/build fields, independently recomputed role recipes, exact installed dependency metadata and manifest/config rebuild identities are bound. No native/Docker/database/browser/network/build/pack/full-check command was executed by the reviewer. No independent image filesystem extraction, third-party implementation/advisory scan or legal approval is claimed. Another track owns actual base attribution. Token measurement remains unavailable.

The full 3,320-path checksum audit fails for recorded `.DS_Store` and `control/.DS_Store`. The control context also has unrecorded `.DS_Store` and `runtime/.DS_Store`. All recorded context bytes and selected code/inventory/SBOM bindings match. These failures were not ignored, deleted or overwritten; they are artifact metadata drift, not a demonstrated attacker or vulnerability. The parent must preserve them and establish an explicitly revalidated immutable output/context binding before accepting full artifact integrity. A changed source or artifact is never automatically covered by this sealed result.

Only `docs/security/` and `.runtime/security-review/` were edited. Generated sealed copies must remain byte-identical and outside bulk formatting. Editing has stopped at this handoff.

## Result and evidence

The Codex Security Standard workflow accepted the non-Git directory snapshot and sealed its generated [report](2026-10-26-prefreeze/report.md), [coverage](2026-10-26-prefreeze/coverage.json), [findings](2026-10-26-prefreeze/findings.json), [threat model](2026-10-26-prefreeze/threatmodel.md) and [scan manifest](2026-10-26-prefreeze/scan-manifest.json). Scan ID: `c51760d1-9e9b-4efa-bc57-c0634a44a4d0`.

No reportable vulnerability was established in the reviewed production paths. Coverage is explicitly **partial**. Eight critical surfaces have source-backed control dispositions; a ninth records final-candidate and remaining-file follow-up. This does not establish that the entire project has no vulnerabilities, and **PRO-25 must remain open**.

The [source hash manifest](2026-10-26-prefreeze/source-hashes.json) records all 232 captured files. The snapshot is `.runtime/security-review/20261026T165120Z/source`; all recorded hashes were rechecked before sealing with zero mismatches. Plugin snapshot digest: `codex-security-snapshot/v1:sha256:07542efc6c352d47b41bd053a15ae3fc82cb2c22de4c2b3a0e1c6eda907752c0`. Capture was sequential while peers could edit their exclusive paths, so it is not an integrated release freeze.

Review covered public preparation/admission, private contexts, OIDC, both domain authorization paths, parameterized SQL/RLS composition, cursor binding, epoch-fenced coordination/idempotency/retirement, Docker receipts/journal, physical PostgreSQL cancellation, both HTTP scopes/durable provider, browser generations/reducers, SSR escaping/hydration, private configuration and current packaging boundaries. The generated report names controls and source anchors. Legacy lab and the complete test/bootstrap/dependency trees did not receive exhaustive source coverage. Newly authored operations, images and CI are outside this captured assessment.

## Executed checks

On Node `v24.13.0`, from the snapshot:

```sh
node --test --test-concurrency=1 tests/pro-identity-cursor.test.ts tests/pro-wire.test.ts tests/pro-public-structure.test.ts tests/pro-browser-store.test.ts
```

All 15 tests passed, zero failed/skipped/cancelled, duration 5,677.855 ms. These are executed pure component tests, not native TLS/database/browser/fault proof. See [execution summary](2026-10-26-prefreeze/execution-summary.json). No shared lock, Docker/container, PostgreSQL, Nginx/browser, migration, broad build, pack, publication or deployment command was executed.

Capability preflight returned `ready` with warnings: further delegation was prohibited by the assignment, so this independent reviewer used the documented sequential fallback without claiming a separate baseline or architecture subworker. Daybreak advisory returned `not_granted`; the scan still completed and its local artifacts were readable. The plugin could not measure token usage (`scan_thread_unavailable`); zero usage is not claimed. No persistent Codex configuration was changed.

## Parent integration and final review

No runtime fix is proposed from this assessment. Preserve these dated results as historical component evidence. Do not convert the partial review into a passed final security gate.

After all tracks integrate, freeze one candidate and provide a new immutable snapshot, exact production source graph, private tarball and image hashes. Independently review every new control/debt/role-slot/fault-recovery path, image copy and secret-mount graph, CI permissions and bootstrap chain, telemetry fields, public exports and packed contents. Reconcile the remaining file inventory explicitly: audit production-reachable code completely and identify excluded lab/test-only assets using build graph evidence. Review dependency advisories/source risks separately without presenting this offline assessment as a dependency vulnerability scan.

Re-run the focused security tests against that frozen candidate. Map any newly validated findings to source-to-sink evidence, implement parent-owned fixes and verify them before accepting PRO-25. Native fault, performance and both two-hour soak evidence remain parent-owned and independently required.

Changed paths are limited to `docs/security/` and `.runtime/security-review/`. Generated canonical files were copied byte-for-byte from the sealed plugin output; do not reformat or edit their sealed copies.
