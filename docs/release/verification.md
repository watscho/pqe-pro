# Private release verification

Invocation details for the complete qualification are maintained in [the pipeline reference](../qualification/pipeline.md). Parts of this page describe an earlier host and an earlier state of the pipeline (Docker Desktop, a bootstrap chain that ends at control v5, release suites that did not exist yet); where the two disagree, the pipeline reference is current.

Status: implementation and focused pure checks only. No Docker build, native suite, CI job, stress campaign or soak was executed by this parallel track. A successful component pipeline is not a release certificate.

## Commands and trust boundary

The provider-independent entry point is `node scripts/verify-pro.mjs`. Any CI service can invoke it; the included GitHub workflow is a manual adapter without third-party actions, publication or deployment. It runs the reviewed candidate already provisioned on a dedicated macOS ARM64 runner with local Docker Desktop. Current fixtures depend on Docker Desktop networking and `/private/tmp`; Linux and remote Docker daemons are outside this authored runner profile.

Before scheduling execution, every editing track must finish a checkpoint. Stop preview and other native suites. Provision the exact lockfile dependencies, project-cached Chromium/WebKit, Nginx, OpenSSL, the legacy project-owned PG17 binaries and the pinned Docker images. The verifier runs `npm ci --ignore-scripts` against the existing lockfile; it installs no new dependency versions. It does not download browsers or silently pull a replacement database/base image. Use the known `PQE_PG_BIN` and `PQE_NGINX_BIN` paths when binaries are not on PATH.

Obtain the immutable repository digest of the already qualified Node image during the parent's scheduled Docker inspection. The builder requires `node:<tag>@sha256:<repository-digest>` and independently verifies that it resolves to the recorded configuration ID `sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203` and Node 24.16.0. A configuration ID is not a repository digest; do not substitute one for the other.

Compute the maintained-source digest after peer checkpoints:

```sh
node --input-type=module -e 'import { sourceManifest } from "./scripts/qualification/plan.mjs"; console.log((await sourceManifest()).sha256);'
```

Print the exact plan without running commands:

```sh
node scripts/verify-pro.mjs \
  --profile component \
  --node-base 'node:<qualified-tag>@sha256:<qualified-repository-digest>' \
  --source-sha256 '<reviewed-maintained-source-sha256>'
```

Add `--execute` only when the parent schedules the shared environment. Replace `component` with `release` for the complete program. The current release preflight intentionally refuses missing parent-owned `image-conformance`, `distributed`, `stress`, `skew`, `soak-pg17` and `soak-pg18` suites. These names are integration requirements, not authored claims that those suites already exist.

## Actual pipeline

The component plan executes frozen dependency installation, quality/specification checks, qualification contracts, units, compiled build, the guarded legacy PostgreSQL/proxy regressions, private packaging, packed React consumers and private image construction. It then starts or verifies the three exact Docker profiles and applies the append-only control bootstrap in order: v2, v3, provider v4, control v5. The existing scripts retain their immutable identity, migration-hash, role, TLS and journal guards. No database URL can be supplied to this command.

The native queue executes every current PRO runner target serially. Coordination precedes provider/application tests because it establishes the owned fencing key. Each native runner and v5 bootstrap owns its existing shared lock; the parent verifier does not nest another lock around them. Other phases take `.runtime/resilience.lock` themselves. A separate `.runtime/qualification.lock` prevents duplicate pipelines. Missing, changed or foreign locks fail closed and are never removed as recovery.

The dedicated host contract remains necessary between phases: an unrelated preview does not recognize the pipeline lease. No editor, manual preview or separate suite may enter that host during qualification. Source manifests cover maintained code, tests, scripts, infrastructure, CI/operations, root configurations and canonical design/status documents, including added/deleted files. They exclude generated artifacts and evidence. Every phase and final completion recheck the digest.

Release adds the historical fault regressions and the parent-owned image, distributed, stress, skew and two uninterrupted soak campaigns. It then validates all 25 hashed gate receipts. Soaks cannot be shortened below 7,200 active seconds; no forced active GC is permitted. Fixed memory bounds, four-tenant workload, B/C and C/D numeric guardrails, independent review and native production-image/fencer proof remain mandatory. See [receipt format](acceptance-receipts.md).

## Evidence and failure behavior

Each run saves a source manifest, exact phase arguments/timestamps/exit codes, private per-phase logs and a final outcome under `docs/evidence/pro/<timestamp>-verification/`. Failed runs remain. Raw logs use mode 0600 and are not automatically uploaded; inspect/sanitize them before sharing. The workflow has no artifact-upload, registry-login, push or deployment action. Existing native suites retain their own evidence directories and ownership cleanup.

A SIGINT/SIGTERM requests a stop after the current child has finished its own cleanup; the verifier does not kill a fault runner or bypass its watchdog. This can take time. If the verifier itself is forcibly killed, its immutable lock remains for explicit guarded owner recovery. No timer or CI timeout releases source allocations, journals or cancellation debt.

Preflight requires at least 15 GiB free space. It rejects ambient PostgreSQL and remote Docker overrides. No automatic cache pruning, volume deletion, profile reset, external migration, role broadening or debt clearing is included. Hosted CI execution, image/native conformance and final release qualification are still pending.
