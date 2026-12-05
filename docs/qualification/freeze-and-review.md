# Freeze and review

Reference for how a candidate is bound to exact bytes: what the source binding covers, what an edit to a bound file does, what a freeze directory and the review receipts contain, how the package and the images are built and tied to the source, and what the final receipt collector demands. Read it before editing any file that might be frozen, before preparing a successor freeze or a review, and when a run stops with a `*_SOURCE_DRIFT` or `FINAL_*` error. The procedure is the [freezing-candidate-for-review](../../.claude/skills/freezing-candidate-for-review/SKILL.md) skill; the decision rules are in [process.md](process.md).

## What the source binding covers

One function defines the frozen source: `sourceManifest()` in `scripts/qualification/plan.mjs`. It reads the file system, not git, and returns `{ files, sha256 }`: a map from each member path to the SHA-256 of its bytes, and one aggregate hash over that map. The aggregate is "the binding". Every other check on this page compares against it.

<a id="membership"></a>

| Rule                    | Members                                                                                                                                                                                         | Notes                                                                                                                                                                                  |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Six directories, walked | Every regular file under `src`, `tests`, `scripts`, `infra`, `ops` and `.github`, hidden files included                                                                                         | Entries named `node_modules` or `.DS_Store` are skipped at any depth. A symlink throws `QUALIFICATION_SOURCE_SYMLINK`; any other non-regular entry throws `QUALIFICATION_SOURCE_KIND`. |
| Root files, by name     | `package.json`, `package-lock.json`, `tsconfig*.json`, `eslint.config.mjs`, `playwright.config.ts`, `.prettierrc` or `.prettierrc.json`, `.prettierignore`, `.editorconfig`, `.npmrc`, `.nvmrc` | Included when present. Removing one changes the binding but does not break the function.                                                                                               |
| Three named paths       | `docs/Progressive-Query-Engine-Production-Design.md`, `README.md`, `NOTICE.md`                                                                                                                  | Required. If one is missing the function throws, and nothing that needs a binding can start.                                                                                           |

Everything else is outside the binding: `AGENTS.md`, the rest of `docs/` (including `docs/PQE-PRO-Implementation-Plan.md`, `docs/PRO-Acceptance-Matrix.md`, `docs/implementation-status.md`, this page, `docs/domains/`, `docs/release/` and `docs/evidence/`), `.claude/`, `HANDOFF.md`, `.gitignore`, `.gitattributes`, the generated `sbom.cdx.json` and `dependency-notices.json`, and the ignored trees `dist/`, `artifacts/`, `.runtime/` and `.cache/`.

The aggregate covers the bytes of every member and the exact set of paths, so an addition, a deletion and a rename each change it. It does not cover file modes, timestamps or ownership. Paths are ordered with `String.prototype.localeCompare` before hashing, so an independent reimplementation must order them the same way.

To print the binding of the working tree without running anything else:

```sh
node --input-type=module -e 'import { sourceManifest } from "./scripts/qualification/plan.mjs"; console.log((await sourceManifest()).sha256);'
```

Why documents are members: `README.md` and `NOTICE.md` are copied into the package, and `NOTICE.md` into every image. The design specification is executed by `scripts/check-spec.mjs`. `AGENTS.md`, the implementation plan, the acceptance matrix and the status journal are not execution inputs, so they are not members, and editing them never makes a different candidate. Up to and including freeze v7 they were members; the change takes effect with freeze v8, and every earlier binding and receipt still covers them. `tests/qualification/source-freeze.test.mjs` covers the walk, the root names and hidden files, and asserts both sides: an edit to `README.md`, `NOTICE.md` or the specification changes the binding, and an edit to `AGENTS.md`, the plan, the matrix, the status journal or `docs/qualification/state.md` does not.

## What an edit does

| Change                                                 | Effect on the binding                                                                                                |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Any byte of a member changes                           | The aggregate changes.                                                                                               |
| A file is added to or removed from a walked directory  | The aggregate changes. This includes scratch files and a `.claude` tree placed under one.                            |
| A member inside a walked directory is moved or renamed | The aggregate changes.                                                                                               |
| One of the three named paths is moved or renamed       | `sourceManifest()` throws until `plan.mjs` and the fixture in `source-freeze.test.mjs` change, and both are members. |
| A file outside the rule is added or edited             | The aggregate does not change.                                                                                       |

A changed aggregate is a different candidate. It has these consequences, in the order they surface:

1. `scripts/verify-pro.mjs` refuses to start with the old `--source-sha256` (`QUALIFICATION_REVIEWED_SOURCE_DRIFT`).
2. A running pipeline recomputes the binding before every stage and after the last one. An edit during a run ends it at the next stage boundary (`QUALIFICATION_SOURCE_DRIFT`), and the run stays failed evidence.
3. Both review receipts name the old binding, so `inspectReviewReceipt` rejects them (`FINAL_EXPLICIT_REVIEW_RECEIPT`). The pipeline first reads the receipts just before its last stage, after every measured stage has run.
4. The final receipt collector compares the run's stored manifest with the live tree (`FINAL_SOURCE_STALE`).
5. Recovery is a successor freeze, a review the human names and a new complete start ([process.md](process.md#the-chain-to-a-release-candidate)).

Some tools compare the aggregate themselves: `tests/pro/bootstrap-control-v6.mjs` and the bootstraps built on it stop with `CONTROL_V6_SOURCE_DRIFT`, and the quiet-audit session records the binding in its custody file. Two narrower checks exist beside the binding. `tests/pro/run.mjs` records its own set for each suite (`sourceHashesFrozenBeforeRun`: `src`, `dist`, `tests/pro`, `tests/consumers`, `scripts`, the package files, five TypeScript configurations and the ESLint configuration) and fails the suite if any of them drifts while it runs. It does not see document edits. In the other direction, a file outside the binding can still fail a run: the `quality` stage runs `npm run check`, whose `prettier . --check` covers every Markdown, JSON and YAML file that `.prettierignore` and `.gitignore` do not exclude. Format new documents before any start.

## What a freeze directory contains

A freeze is a directory under `docs/evidence/pro/` that fixes one binding for a review. No script produces it: the operator writes it by hand, following the skill, and nothing validates its layout except where noted. As practised it holds:

| File                                                | Content                                                                                                          | Checked by code                                               |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `source-manifest.json`                              | The output of `sourceManifest()` at the moment of the freeze                                                     | No                                                            |
| `source/`                                           | A copy of every member, each hashed before and after copying. Ignored by git.                                    | No                                                            |
| `candidate-delta.patch`                             | The difference from the last reviewed `source/`                                                                  | No                                                            |
| `binding.json`                                      | The binding, the package hash, the image identifiers, and the human's question and answer verbatim               | No                                                            |
| `root-static-checks.log`, `root-contract-tests.log` | `npm run check` and `npm run check:spec` (static), `npm run test:qualification` (contracts), on the frozen bytes | No                                                            |
| `request.md`                                        | What the reviewer is asked: changes since the last receipts, bounded questions, static review only               | No                                                            |
| `report.md`, `report-provenance.md`                 | The reviewer's report verbatim, and how it was transcribed                                                       | No                                                            |
| `security.json`, `base-review.json`                 | The two review receipts                                                                                          | `inspectReviewReceipt`, at the paths compiled into `plan.mjs` |

Every executed `verify-pro` run also makes its own snapshot, independently of any freeze directory: `verify-pro` writes `source-manifest.json`, a `source/` copy and `source.tar.gz` into the run's verification directory before the first stage ([pipeline.md](pipeline.md)).

## Review receipts

The review is one independent, static reading of the exact frozen bytes. Its result reaches the pipeline as two JSON receipts, validated by `inspectReviewReceipt` in `scripts/qualification/final-receipts.mjs`.

| Requirement       | Both receipts                                                                                                                                                                    |
| ----------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Location and file | The compiled-in path under `docs/evidence/pro/`; a regular file with one link, no symlink in the path, at most 1 MiB, unchanged while read                                       |
| `version`, `kind` | `1`, and the expected kind                                                                                                                                                       |
| `sourceSha256`    | Equal to the binding the run recorded                                                                                                                                            |
| `packageSha256`   | Equal to the package the run built                                                                                                                                               |
| `imageIds`        | Exactly three distinct `sha256:` identifiers                                                                                                                                     |
| `reviewer`        | A short printable name                                                                                                                                                           |
| `evidence`        | 1 to 64 entries of `{ path, sha256 }` with unique paths. Each file is read again under the same path and file rules, with a 1 GiB size bound, and must hash to the stated value. |

| Kind                               | Additional fixed fields                                                                                                                                                                                                                                                                                               |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `independent-security`             | `independentReview: true`, `coverage: "complete-frozen-candidate"`, `unresolvedBlockers: 0`                                                                                                                                                                                                                           |
| `explicit-base-attribution-review` | `baseLicenseReviewPassed: true`, `reviewerKind: "owner_engineering"`, `scope: "bounded-technical-attribution"`, `legalAssurance: false`, `humanLegalReviewPassed: false`, `pqeLicensing: "undecided"`, `externalDistribution: "not_performed"`, and a `baseAttributionManifestSha256` that one evidence entry carries |

`inspectFinalEvidence` then cross-checks them: both receipts name the same three images, those are the images the run built, and the base attribution digest equals the one in the run's image manifest (`FINAL_REVIEW_IMAGE_MISMATCH`, `FINAL_REVIEW_ARTIFACT_BINDING`).

As practised, the reviewer cannot write files. The operator stores the reply as `report.md` verbatim, removing only transport indentation, and records how in `report-provenance.md`. The receipts are requested in a second turn, because their evidence lists the hash of the stored report; the operator stores them, checks their sizes and hashes against the values the reviewer states, and validates both with `inspectReviewReceipt` before relying on them.

The collector proves that the receipts are well-formed and bound. It cannot prove that the reviewer was independent; that rests on the human's recorded decision ([process.md](process.md#what-always-needs-a-named-human-answer)). The base receipt states by construction that no legal review happened and that licensing is undecided.

### What voids a receipt

- Any change to the binding (see above). From freeze v8 an edit to `AGENTS.md`, the plan, the acceptance matrix or the status journal is not one; for receipts bound up to v7 it still was.
- A package that is not byte-identical to the reviewed one. The package contains `dist`, `README.md`, `NOTICE.md` and the regenerated notices and SBOM, so a change to any input of those changes it.
- An image identifier or a base attribution manifest that differs from the reviewed one.
- Any listed evidence file that is edited, renamed, moved, replaced, hard-linked or touched during the read. Evidence that a receipt lists must stay byte-identical and single-link until the final stage of the run that uses it.
- A receipt that is not at the compiled-in path, or that breaks the schema, for example with more than 64 evidence entries.

## What is compiled in, and what changes at each successor

The receipt paths are constants, not arguments the operator supplies:

| Constant                                        | File                                     | Used by                                                                                       |
| ----------------------------------------------- | ---------------------------------------- | --------------------------------------------------------------------------------------------- |
| `releaseReviewPaths` (`security`, `baseReview`) | `scripts/qualification/plan.mjs`         | The arguments of the `final-receipts` stage, and `prepareGateCoverage` in `gate-coverage.mjs` |
| The same two paths, as an expectation           | `tests/qualification/contracts.test.mjs` | The contract test for the release receipt arguments                                           |

Both files are members. A successor review therefore starts with a source change: choose the new review directory, point both constants at it, and only then freeze. The receipts do not exist yet at that moment; the path is chosen first because it is part of the bytes under review.

Before a successor freeze, also check:

- **Retained worker bindings.** `retainedWorkerArtifacts` in `tests/pro/control-v6-shared-history.ts` lists the worker builds whose generations may appear in a stand's control history. For each retired generation the history audit expects the image listed there for its artifact hash, the current production build, or otherwise the plain base image; a generation from any other build fails the audit. When a successor changes the worker image and the active stand already holds history from the previous build, that build's binding must be added in the same freeze.
- **Pinned evidence.** `scripts/qualification/reference-browser-proofs.ts` pins browser proof files under `docs/evidence/` by path and hash. They must still be present and unchanged.
- **Every pending member edit.** One freeze per batch ([process.md](process.md#the-chain-to-a-release-candidate)).

## Package and images

The pipeline always rebuilds both; it never reuses an earlier build. The receipts name the reviewed package hash and image identifiers, so a run passes its receipt check only if its own rebuild reproduces exactly those identities.

**Package** (`node scripts/package.mjs`, stage `private-package`; `npm run pack:private` builds first). The script refuses unless `package.json` is private, has no licence field and no publish or deploy script (`PRIVATE_DISTRIBUTION_BOUNDARY`); unless every runtime dependency in the lock file matches the installed version, has an integrity value and resolves from the npm registry (`RUNTIME_LOCK_DRIFT`); and unless each one declares a licence (`DEPENDENCY_NOTICE_REVIEW_REQUIRED`). It regenerates `sbom.cdx.json` and `dependency-notices.json` in the repository root, stages `dist`, `README.md`, `NOTICE.md` and those two files with a runtime `package.json` and a shrinkwrap, normalizes file modes, and packs without running scripts. Under `artifacts/distribution/<timestamp>/` it writes the tarball, `SHA256SUMS` and a `manifest.json` that records the package hash and `compiledHashes`, one hash per file of `dist/`. It ends by writing the pointer `.runtime/latest-package.json`.

**Images** (`node scripts/qualification/build-images.mjs --distribution <dir> --base <node image by digest> --execute`, stage `reference-images`). It verifies the package against its manifest (`verifiedPackage` in `scripts/qualification/image-context.mjs`), takes the shared run lock, checks the Docker daemon and the base image identity, and builds three role images (worker, control, provider) from `ops/containers/Runtime.Dockerfile` without network access. Each image is labelled with the package hash and an `artifactHash` over the role, the package hash, the base, the build profile and the normalized build context (file hashes and metadata). Output goes to `artifacts/images/<id>/` with a `manifest.json` and `SHA256SUMS`, and on success the pointer `.runtime/latest-images.json` is written.

**Reproduced** has two meanings here.

1. Within one build, every role is built a second time with `--no-cache`, from a fresh copy of the context, after the clock has moved to a later second. The image and configuration identifiers of both builds must be equal, or the build fails with `IMAGE_REPRODUCIBILITY_UNCONFIRMED`. `verify-pro` and `validateProductionImageManifest` in `tests/pro/runtime-artifacts.ts` check the recorded equality again.
2. Across builds, the package and the three images built by a later run must equal the reviewed ones. Nothing but the receipt check enforces this, and it is reached late; compare a fresh build with the reviewed identities before a complete start.

**Binding in a run.** After the package stage `verify-pro` re-hashes the tarball named by the pointer, requires it to lie under `artifacts/distribution/`, copies it and its manifest into the verification directory and records `packageSha256`. After the image stage it requires the manifest to lie under `artifacts/images/`, to have passed, to name the same package and three roles with equal rebuild identifiers, and copies the manifest and checksums. The collector re-validates the copies, and requires every `dist/` hash a native suite recorded to equal the package's `compiledHashes`.

| Pointer or variable            | Set by                                                                                           | Read by                                                                                                                                                      |
| ------------------------------ | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--source-sha256`              | The operator, from the freeze                                                                    | `verify-pro`                                                                                                                                                 |
| `--node-base`                  | The operator: the Node base image by digest                                                      | `verify-pro`, passed to the image build                                                                                                                      |
| `.runtime/latest-package.json` | `scripts/package.mjs`                                                                            | `verify-pro`, `scripts/test-consumers.mjs`, `runtimeArtifacts`                                                                                               |
| `.runtime/latest-images.json`  | `build-images.mjs`, only after a passed executed build                                           | `verify-pro`, `latestProductionWorkerArtifact`                                                                                                               |
| `PQE_PRO_IMAGE_MANIFEST`       | `verify-pro`, for `release-*` stages only, from the image pointer; the operator, in a scoped run | `runtimeArtifacts` in `tests/pro/runtime-artifacts.ts`. Without it, suites mount compiled output into the base image instead of using the production images. |

`verify-pro` removes `PQE_PRO_IMAGE_MANIFEST` from the environment of every other stage. In a scoped run of a performance stage the operator must set it to a manifest under `artifacts/images/`: every performance mode except smoke refuses without production images (`PERFORMANCE_PRODUCTION_IMAGES_REQUIRED`). The other variables a stage needs are listed in [pipeline.md](pipeline.md).

## What the final receipt collector requires

`scripts/qualification/final-receipts.mjs` is the last stage. It reads one verification directory and the two receipts, and with `--execute` publishes `docs/release/final-gates.json`. [The collector reference](../release/final-receipt-collector.md) has the schemas; in outline it requires:

1. The run's `source-manifest.json` to equal the live manifest, file by file.
2. A release-profile outcome with no failure, whose steps equal the planned steps exactly (id, command, arguments, lock flag), each with exit code 0, ordered in time, each with its log.
3. A reference browser check before and after, and valid browser proofs.
4. The source snapshot and archive, the package copy and the image manifest copy to match their recorded hashes.
5. Both review receipts, with the cross-checks above.
6. For every native and release suite, exactly one passed evidence directory on the active qualification set, started and finished inside its stage, with no source drift and at least 50 recorded hashes that all equal live source or the package's compiled hashes.
7. All eight performance campaigns (comparison, stress, skew and soak, on PG17 and PG18).
8. Coverage of every obligation in the source-bound `ops/ci/gate-obligations.json`.
9. `validateFinalGates` in `plan.mjs` to accept the derived receipt: 25 gates, each passed and each with evidence under `docs/evidence/pro/`.

Publication checks the live binding before and after writing and links the file into place exclusively: an existing `docs/release/final-gates.json` is never replaced (`FINAL_RECEIPT_ALREADY_EXISTS`). `verify-pro` then validates the published file and every evidence hash it lists. A published receipt is an evidence index, not a decision to publish, deploy or license.

## Git policy for freezes

[process.md](process.md#the-chain-to-a-release-candidate) states the policy: a freeze is a recorded source binding plus a local commit and an annotated tag whose message carries the binding, the package hash and the image identifiers. The commit and tag are part of an approved freeze; a push is always asked for separately. The hash binding stays authoritative and the tag is a pointer to it.

No qualification script calls git, and the CI workflow runs in a prepared directory without a checkout, so the tooling neither needs nor checks a commit. A tag by itself does not reproduce a runnable checkout:

- `.gitignore` excludes `docs/evidence/` except an explicit list of files. Run directories and the `source/` snapshots of freezes are not tracked.
- The frozen code needs some of those ignored files: most of the browser proof files that `reference-browser-proofs.ts` pins, and any ignored file a receipt lists as evidence.
- `artifacts/`, `dist/`, `.runtime/` and `.cache/` are ignored, so the package, the images, the pointers, the stands and the browsers are outside git. Their identities must be in the tag message and in `binding.json`.
- `sourceManifest()` reads the file system. An untracked file under a walked directory is a member that a commit would silently miss, and so is any member matching an ignore pattern. Before tagging, make sure every member is tracked; verify a tag by computing the binding in a clean checkout of it.
- Git does not record the aggregate. Several commits can share one binding, because a commit also contains files that are not members.
- The frozen code names the reference checkout by absolute path (`scripts/qualification/docker-host.mjs`, `src/catalog/infrastructure/local-postgres-target.ts`). A checkout of the tag in any other directory cannot run the active set: the legacy-database stages refuse with `M5_LEGACY_PROJECT_ROOT_MISMATCH`.

Two settings help: `.gitattributes` disables end-of-line conversion for every file, so a checkout reproduces member bytes, and the binding refuses symlinks. One thing to expect: the package stage rewrites the tracked `sbom.cdx.json` and `dependency-notices.json`, so a run can leave the git tree modified without changing the binding.

## Known gaps

- **No freeze tool.** The freeze directory, `binding.json` and the transcription of the report and receipts are manual. Nothing validates them except `inspectReviewReceipt` on the two receipts.
- **Receipts are checked late.** The pipeline first reads them just before its last stage. Validate both with `inspectReviewReceipt` against the live binding when they are stored, as the skill says.
- **Documents void receipts.** Resolved in the working tree and effective from freeze v8: `AGENTS.md`, the plan, the acceptance matrix and the status journal are no longer members. Bindings up to v7 still include them.
- **Evidence lists grow.** A receipt may list at most 64 files. Listing every earlier review generation in each successor approaches that limit.
- **Change-time in the evidence reader.** Resolved in the working tree and effective from freeze v8. The reference host has moved change-time without a write ([lessons.md](lessons.md)), so no file-identity check compares it any more: `EvidenceReader` compares device, inode, size, modification time, mode and link count across each read. Up to v7 it compared change-time, and a read could fail with `FINAL_EVIDENCE_CHANGED`.
- **Cross-build reproduction is not checked early.** See "Reproduced" above.
- **Stale release notes.** Parts of `docs/release/` predate the current pipeline; where they disagree with this page and the code, the code is right.
