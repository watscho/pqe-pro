# Independent attribution and operations integration review

Date: 27 October 2026 (Asia/Tbilisi). Scan: `7cf3e342-dbc9-4e39-ba31-16ae413355d4`. This is a bounded offline assessment of the explicit qualification/build delta, not final RC certification.

## Reviewed checkpoint

The regular-file-only immutable snapshot is `.runtime/security-attribution-operations/source`: 441 files, local input-map SHA-256 `e8fae0bdc0972978943bbfab1c5bb118d30f2128f62f01d72df5387ba9188eb7`. The plugin snapshot identity is `codex-security-snapshot/v1:sha256:992493a4e9da949a803dae67513857c91b4a3d20ac8d0f7205d0e0289eb0af4b`. Supporting source/docs are not a new whole-engine audit. Two explicit helper imports (`image-context.mjs`, `archive.mjs`) were read and copied into a separate disposable execution workspace; their hashes are retained in execution-additions.json. The scan target was not modified.

The earlier live-root scan registration failed on the owned PostgreSQL socket; no running scan was established by that failed call. This corrected scan contains no socket, symlink, generated runtime directory or dependency tree. Capability preflight was ready with the disclosed sequential fallback: additional agents were forbidden, so no independent baseline subworker is claimed.

## Result

No reportable security vulnerability was established in the reviewed delta. Exact hash/size pins, strict schemas, duplicate-before-Map checks, single-link/no-follow filesystem reads, directory-set/stat rechecks, and explicit false legal flags protect attribution admission. The content-hashed notice filenames cannot become traversal paths. No new production source or package bytes were introduced by this delta.

Offline independent audit passes for actual bundle `artifacts/images/3fb53e18-6ee1-4587-8c15-a7e59a5748df/`:

- All **4,077** recorded checksum paths match, without duplicates, missing/extra recorded inputs or nonregular files.
- Exact role contexts contain worker **1,377**, control **1,343**, provider **1,345** files. Recomputed package/base/profile/context recipe digests match all three artifact identities.
- Manifest/rebuild image identities and both recorded build config IDs agree. This verifies retained receipts, not new Docker execution.
- Each role retains **253 notice files / 1,414,257 bytes**. All payload and manifest bytes match the strict attribution loader and corresponding context hashes.
- SBOMs bind the exact image/notice manifest/inventory, 146 installed package instances, 88 OS records and 10 bundle records per role; installed manifests and resolved dependency references match the recorded inventory.
- All **97** production source modules and **194** compiled JavaScript/declaration files match the earlier integrated review. The private tarball remains SHA-256 `1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b`.
- Attribution manifest SHA-256: `145e8b7ec621b2959634be3758435587a6d5e57532381815724e0f2b30a9c565`; inventory: `4623eceec6c4ca6369f7b50b60587eb3f4385bbad8c696c45f41a47787166a90`. Legal assurance, human legal review and base-license acceptance remain false.

## Operations boundary

The local promtool runner checks ambient Docker overrides, a Unix Docker Desktop endpoint and the exact cached tool identity. Fixed execFile arguments enforce no pull, no network, read-only mounts/root, non-root user, dropped capabilities, no-new-privileges, bounded tmpfs/memory/CPU/PIDs, a 60-second command timeout and 1 MiB output cap. Container removal checks exact project/role/run labels and immutable image before acting; uncertain cleanup retains the shared lock. Lock lending is restricted to the direct verification parent, not arbitrary sibling owners.

Error summary codes are sanitized. Raw tool stdout/stderr are bounded diagnostic logs, not generally redacted logs: their safe scope depends on the reviewed fixed synthetic assets and absence of credentials in the only mounted asset directories. This is not a general-purpose arbitrary-input log sanitizer.

The supplied parent promtool outcome `docs/evidence/pro/2026-10-26T20-48-07.089Z-observability/outcome.json` passes and all nine asset hashes match current reviewed bytes: 14 reference production alerts, four qualification alerts, 27 scenarios, 89 alert checks and 24 dashboard expressions. The metric-name-preserving recording wrapper leaves the inner dashboard expressions intact. Missing roles, failed scrapes, retained unknown ownership and permanently fenced pools remain distinct. This is synthetic offline evaluation, not live scrape, Grafana rendering or notification delivery. Earlier failed/pass checkpoints remain historical.

## Executed verification

In the separate disposable execution copy:

```sh
node --test --test-concurrency=1 tests/qualification/base-attribution.test.mjs tests/qualification/operations.test.mjs tests/qualification/source-freeze.test.mjs tests/qualification/contracts.test.mjs tests/pro-image-manifest.test.ts
```

**32 passed**, zero failures/cancellations/skips; 2150.728125 ms. The independent read-only checksum/context/notice/SBOM/continuity audit also passed. All 441 captured source inputs matched again after verification. Two reviewer workspace-path setup attempts failed before substantive test/audit execution and were corrected only in the disposable workspace; no assertion or maintained source changed.

## Final binding requirements

Freeze the eventual source/configuration/package/image identities together and recheck continuity after any edit. Bind the final independent security coverage to that candidate and complete remaining image-native, CI, performance, soak and operational exercises through the parent's guarded queue. Preserve historical failed evidence, original legal limitations and every earlier sealed scan. The selected image manifest still declares native image qualification pending and rcCertified=false; this report does not override either.

No Docker/native/network/build/full-suite execution, additional agents, publication, deployment, external message, credential use, database change or shared source edit was performed by this review.

Parent formatting integration: preserve canonical report/coverage/findings/manifest/threatmodel and artifacts byte-for-byte. Add a child-glob exclusion for this exact generated directory with an explicit handoff.md re-include if needed by the maintained-source formatter. Never reformat the sealed copies.
