# Distribution and verification handoff

Date: 26 October 2026. Track: Images and isolated CI, chat `01a1791a-ec29-7fd2-9604-40ebb23a1d5b`. Parent: `01a174a4-0d11-7862-9a85-933fa72cede8`.

Status: reviewable implementation checkpoint. This track has finished editing its owned files. No Docker/PostgreSQL/Nginx/browser/native/fault/stress/soak command, broad build/pack/check/format, migration, external message, commit, publication or deployment was executed. No complete-program goal was created or changed. PRO-21 remains unpassed until parent integration/native qualification and base-license review.

## Changed paths

- `ops/containers/Runtime.Dockerfile`, `context.dockerignore`, `inventory.mjs`: non-root production role images, explicit runtime-only context and bounded base notices inventory.
- `ops/ci/runner-contract.json`: exact current local runner/Node/base/PG image/lock/disk contract.
- `.github/workflows/pqe-qualification.yml`: manual dedicated-runner CI adapter, no external actions, PR trigger, credential upload, publication or deployment.
- `scripts/qualification/archive.mjs`: bounded restricted npm-pack parser; no unchecked extraction or links.
- `scripts/qualification/image-context.mjs`: private tarball/file/hash/manifest validation and AST-based reachable production import closure.
- `scripts/qualification/build-images.mjs`: context preparation, exact npm-ci tree, immutable local base guard, shared lock, offline Docker builds, deterministic timestamps/uncached rebuild comparison, non-root inspection, sanitized startup-negative exercise, image/role artifact hashes, SBOM/notices/checksums. It defaults to preparation only; `--execute` is explicit.
- `scripts/qualification/locks.mjs`: direct-verifier-parent lock borrowing and idempotent owner-only release.
- `scripts/qualification/plan.mjs`, `scripts/verify-pro.mjs`: maintained source freeze, serialized actual quality/legacy/native/bootstrap/image/consumer pipeline, fail-closed full-release requirements and numeric receipts.
- `tests/qualification/contracts.test.mjs`: six focused pure tests covering extraction corruption, graph isolation, digest drift, bootstrap order/lock ownership, foreign/replaced locks and incomplete/invalid release evidence.
- `docs/release/verification.md`, `images.md`, `acceptance-receipts.md`, this handoff: commands, evidence boundaries, integration and remaining gates.

No parent-owned source, tests/pro, root package/lock/config/export, canonical/status/matrix or existing packaging/consumer script was modified.

## Executed checks

All final focused checks pass:

```sh
node --test tests/qualification/contracts.test.mjs
node_modules/.bin/eslint ops/containers/inventory.mjs scripts/qualification scripts/verify-pro.mjs tests/qualification --max-warnings 0
node_modules/.bin/prettier --check ops/ci/runner-contract.json .github/workflows/pqe-qualification.yml ops/containers/inventory.mjs scripts/qualification/*.mjs scripts/verify-pro.mjs tests/qualification/*.mjs docs/release/*.md
```

Six tests pass with no skip/failure. Initial focused iterations exposed an unnecessary Unicode-regex escape, a control-regex lint violation, an unsafe throw in finally and missing caught-error cause; code was corrected without disabling checks. Explicit Prettier invocation on Dockerfile/dockerignore reported no parser; those plain Docker files were inspected directly, while every supported maintained file passes Prettier. No optional formatter/parser package was downloaded.

A pure CLI dry-plan check passed with `execution: "not performed"` and 31 component phases. No command in that plan was executed. The actual existing private tarball `a75bdbf47e9aef8e0e27e83885f1fa9ee038f1fa23313b2a97883ac0e2971233` passed the new parser/hash validation, and the reachable compiled closures contain worker 51, control 19 and provider 21 JavaScript modules. This does not qualify containers or sources.

## Concrete parent integration

1. Review the owned patch and finish all peer checkpoints before any source-frozen run. Then run the required full `npm run check`, `npm test`, `npm run build`, applicable PostgreSQL/proxy checks and the six new qualification tests. Root `npm test` currently selects only top-level TypeScript tests. Add a separate `test:qualification` script (`node --test tests/qualification/*.test.mjs`) and optionally `verify:pro` (`node scripts/verify-pro.mjs`) and `images:prepare` (`node scripts/qualification/build-images.mjs`) to parent-owned package.json. These are wrappers, never publication hooks.
2. During the parent's scheduled read-only Docker inspection, obtain the repository digest resolving to the already pinned Node configuration ID. Set the local command/CI `PQE_NODE_BASE` to `node:<tag>@sha256:<repository-digest>`. Do not reuse the configuration ID as a repository digest. No digest was guessed or pulled by this track.
3. Run image preparation/build only under the scheduled shared queue. The builder takes/borrows `.runtime/resilience.lock`, rejects ambient remote Docker overrides and requires local Unix-socket Docker Desktop. Preserve any failed contexts/manifests. Validate the actual builder's SOURCE_DATE_EPOCH/uncached reproducibility support, non-root UID/private-config mount behavior and startup-negative diagnostics.
4. Review Debian/Node/npm/Yarn notices. The OS/application SBOM and top-level bundled notices are authored, but a complete independently checked transitive npm/Yarn base inventory or explicit audited aggregate disposition is still required. Do not set `baseLicenseReviewPassed` from construction alone. Missing notices or a nonmatching rebuild currently fail closed.
5. Add parent-owned `tests/pro/run.mjs` target `image-conformance`, using all three production images without source/test/dependency mounts. The image manifest supplies **role-specific artifactHash-to-imageId pairs**; map those into fencer/public verifier configuration and actual generation bindings. The current single compiledArtifactHash/referenceNodeImage test fixture is a different component. Exercise native PG17/18, provider/control and HTTPS/browser on the final images, with immutable identity guards and budgets intact.
6. Add or explicitly reconcile parent-owned runner targets `distributed`, `stress`, `skew`, `soak-pg17`, `soak-pg18`. Release preflight refuses them until registered. Preserve three stress repetitions at 15/30/60/120 and two separate uninterrupted 7,200-second active soaks. The release plan also reruns existing guarded legacy resilience/fleet/coordinator suites serially. The source manifest includes this new tooling/CI/ops; changes during runs fail.
7. Build the parent-owned final collector for `docs/release/final-gates.json` after actual runs. The validator requires all 25 gate receipts, numeric B/C/D comparisons on both domains/profiles, fixed workload/memory/soak bounds, independent review, native image/fencing proof and hashed evidence bytes. The receipt is deliberately absent now. It is an evidence index; raw commands, measurements, classifications and security validation remain mandatory. See the exact field contract.
8. Provision a dedicated compatible CI runner/environment and reviewed candidate directory, set `PQE_CANDIDATE_DIRECTORY`/`PQE_NODE_BASE`, review the maintained-source hash and manually dispatch. The workflow intentionally does not checkout unreviewed PR code or upload raw private evidence. No hosted CI result is claimed. The provider-independent command can be run under another scheduler with the same host contract.
9. Reconcile parent-owned canonical API appendix, status, acceptance matrix and final evidence bundle. Keep component verification and actual RC certification distinct. Consumer deployment/publishing/licensing remain outside scope.

## Limits and operational notes

The pipeline uses a separate whole-run lease plus each existing shared mutex. Native runners/v5 already acquire the shared lock and are not nested. Other stages acquire it explicitly. The dedicated host contract remains essential during gaps between stages; unrelated preview does not recognize the pipeline lease. SIGTERM/INT requests a stop after the current child cleanup and never kills a guarded fault watchdog. Forced verifier death retains its lock for explicit owner recovery.

The workflow targets the current macOS ARM64/Docker Desktop fixture matrix. It is provider-independent, not an unqualified claim of Linux/remote-Docker compatibility. Root source/lock/config hashes, actual images, final review and final workload receipts must be frozen together. Final CI execution and both soaks remain parent-owned and unstarted by this track.

One early inventory search mistakenly included `.runtime` and matched private local-test configuration material in the tool transcript. No such values were copied into maintained files, evidence or this handoff; no credential was rotated and no running profile was changed. Further searches were restricted to maintained code/docs. The parent should account for that local-test transcript exposure separately; it does not authorize production access changes or unguarded credential resets.
