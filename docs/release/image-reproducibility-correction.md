# Image reproducibility correction

Date: 27 October 2026 (Asia/Tbilisi). Status: implementation and pure/static checks only. The parent owns all actual serial image builds and native qualification. No new production image, reproducibility pass or RC certification is claimed here.

## Observed failure and documented mechanism

Historical image runs `artifacts/images/3fb53e18-6ee1-4587-8c15-a7e59a5748df` and `artifacts/images/14e4d97f-c193-4882-a7c1-6900e7dc74c5` both reference private package SHA-256 `1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b`, the same context hashes and per-role artifact hashes, and BuildKit `v0.25.2`. Their first five base diff IDs agree. The WORKDIR and subsequent COPY diff IDs differ, as do full image/config IDs. Per-run immediate rebuild agreement therefore did not establish reproducibility across separate runs. Both historical runs and all their original identities remain untouched.

The reviewed command normalized host context mtimes and passed `SOURCE_DATE_EPOCH=0`, but did not enable layer timestamp rewriting. BuildKit distinguishes image config/history timestamps from timestamps inside layer archives. Its [version 0.25.2 reproducibility documentation](https://github.com/moby/buildkit/blob/v0.25.2/docs/build-repro.md) explicitly requires the image exporter option `rewrite-timestamp=true` for the latter. Docker's [image exporter reference](https://docs.docker.com/build/exporters/image-registry/) documents that option as disabled by default, along with explicit compression controls. BuildKit's [versioned exporter implementation](https://github.com/moby/buildkit/blob/v0.25.2/exporter/containerimage/writer.go) runs the layer rewrite conditionally before committing the manifest.

This establishes a concrete missing exporter setting, consistent with the changing generated directory layer. The old raw layer tar headers were not extracted in this task; the exact differing tar header bytes and the hypothesis that immediate rebuilds coincided within one second are not presented as directly observed facts. Moving the global ARG after FROM alone is not the documented fix for layer timestamps.

## Changes

`ops/containers/Runtime.Dockerfile` documents the additional exporter requirement. Its runtime instructions, nonroot ownership, pinned base and entry points are unchanged.

`scripts/qualification/build-images.mjs` now uses:

```text
type=image,push=false,rewrite-timestamp=true,compression=gzip,compression-level=6,force-compression=true,oci-mediatypes=true,unpack=false
```

The build still passes epoch zero, disables automatic provenance/SBOM, uses the cached digest with pull disabled, and runs without network. Explicit compression type/level and forced compression bind compressed layer representation as well as timestamp rewriting. Unsupported exporter behavior must fail qualification; there is no fallback to the former profile or alternate digest definition.

Before hashing the recipe, the context normalizer verifies regular files/directories, applies directory mode 0755 and file mode 0644, sets mtimes to zero, and re-observes the actual modes/mtimes. The metadata map includes directories and the context root; each value is the compact tuple `[mode, mtimeMs]`. The artifact hash now binds that map alongside the package, base, build profile and file content hashes. Finder metadata remains explicitly excluded as before.

Each role rebuild copies to a new sibling context, normalizes/re-observes it, and verifies both actual content and metadata maps against the primary context. It uses `--no-cache`. The next build starts only after the observed wall-clock second containing the primary build's completion has passed, with a bounded monotonic clock guard. This is a regression exercise, not the normalization mechanism or sole proof. It prevents the immediate same-second comparison from being the only measurement. The complete full image ID and config ID equality checks remain mandatory.

The manifest records both context paths, both actual content/metadata maps, no-cache policy and primary/rebuild time windows. `tests/pro/runtime-artifacts.ts` strictly requires the new profile and proof. It independently checks role-bound distinct paths, ordering and distinct completion seconds, equality of both maps, root/file/ancestor modes and zero mtimes, plus the new artifact hash formula. A self-consistent hash cannot excuse invalid metadata. Prior manifests lack these required fields and remain historical; they are not accepted under the corrected profile.

## Files and checks

Changed maintained inputs:

- `ops/containers/Runtime.Dockerfile`
- `scripts/qualification/build-images.mjs`
- `scripts/qualification/docker-build-diagnostic.mjs`
- `tests/pro/runtime-artifacts.ts`
- `tests/pro-image-manifest.test.ts`
- `tests/qualification/image-reproducibility.test.mjs`
- `docs/release/images.md` and this correction report

Focused pure command:

```sh
node --test --test-concurrency=1 tests/pro-image-manifest.test.ts tests/qualification/image-reproducibility.test.mjs
```

Result: seven tests passed, zero failures/cancellations/skips/todo; final reported duration 390.036916 ms. They cover strict profile compatibility, missing proof, changed timestamps/modes/content, forged equality flags, wrong contexts, same-second windows, missing ancestor metadata, full manifest/config mismatch, existing checksum binding and the actual authored exporter/recipe settings. The two source/AST checks are authoring contracts, not Docker execution proof. File-scoped zero-warning ESLint, Prettier check and script syntax check passed. Strict TypeScript API checking rooted at the two changed TS files, using the existing tsconfig options plus Node types, also passed after correcting a test fixture tuple inference diagnostic; no suppression was added.

A synthetic size preflight used the historical context file paths plus both metadata/content maps: 2,312,804 bytes and 1,500/1,454/1,459 metadata entries per role. Existing 4 MiB, depth-eight, 32,768-key and 200-array-entry parser limits accepted it. No parser bound was increased. This is size planning, not a new image manifest or native evidence.

## Parent execution and integration

1. Inspect the patch and rerun appropriate integration contracts against the stricter consumer. Other synthetic image-manifest fixtures, if any, need the same required fields and formula; do not add a historical-profile fallback.
2. Build all three roles from the same package using the existing guarded image builder. Inspect each new manifest, copied context maps, full image/config equality and actual runtime/notice/startup probes. Preserve any failed output.
3. Repeat the entire image build in a separate fresh run directory after the earlier run completes. Compare unchanged package/base/profile/context bytes/metadata and artifact hashes, then require identical full image/config IDs per role across the two runs. Per-role fresh context checks and cross-run checks serve separate purposes. Do not relabel old IDs or replace complete digest checks with layer-only comparisons.
4. If the local Docker driver cannot honor the explicit exporter options, retain that failure as evidence and resolve the actual supported reference exporter boundary before proceeding. Do not silently ignore options, load a different representation or publish an image.
5. Bind the final frozen source, new image identities and new artifact hashes in candidate manifests, fencing proofs and independent reviews before resuming the full release pipeline. Package bytes remain unchanged by this tooling correction, but recipe/profile identities intentionally change and cannot reuse old image/fencing certification.

Only the parent may execute those builds/native gates. No Docker command, database connection, browser/fault/performance/soak, full check/build, dependency installation, external publication or deployment was performed by this task. The final reproducibility claim remains pending actual fresh builds.

## Checkpoint hashes before the unpack compatibility correction

| Input                                                | SHA-256                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| `ops/containers/Runtime.Dockerfile`                  | `cefe829c8f521daddc7c62c431a09c693f5038878be3f76f7c171cc1fac046c9` |
| `scripts/qualification/build-images.mjs`             | `9c3dccd465c6a0cf6be58ce215e1fe66100d8eb18fcf77e31316fd5af9fac177` |
| `tests/pro/runtime-artifacts.ts`                     | `2b3f681d3a27656bf4848bebbb01c144863aa3e0a508220ad2d9d676e6e6611a` |
| `tests/pro-image-manifest.test.ts`                   | `d614a9696819afc806f001938934da7f878d629ac68ed69c194d6165fe20f7aa` |
| `tests/qualification/image-reproducibility.test.mjs` | `deef2c9c3cb12480ba32b3caac5310a67a3e5b9cad5cf1610bd1fa2dc2f85d01` |

## Docker driver unpack compatibility correction

The parent's first actual corrected full build failed and remains preserved at `artifacts/images/886d579e-0ed7-4c5a-b646-d93e842066ad`. The bounded parent diagnostic log `.runtime/repro-exporter-diagnostic.log` shows layer rewriting and manifest/config export followed by `exporter option "rewrite-timestamp" conflicts with "unpack"`. That failure is not qualified merely because some image objects were exported.

The error is an explicit [BuildKit v0.25.2 exporter guard](https://github.com/moby/buildkit/blob/v0.25.2/exporter/containerimage/export.go#L295-L305): rewritten layers cannot use its original-reference unpack path. The same source parses `unpack=false` explicitly. Image storage and immediate unpack are separate exporter operations. The parent's minimal diagnostic with the exact existing exporter string plus `,unpack=false` succeeded; `.runtime/repro-exporter-no-unpack.log` records manifest `sha256:dfac59af4f87533b4cb2f2d0e0844c4f6195ee6b143c324f4de4c211f6c22560` and config `sha256:0a6c3a72b427487dabfb8b1ccbbf0acc8356e006740d37a4ac29929353e3d092`. The parent separately confirmed image inspection and iid identities. This chat read the logs but ran no Docker command.

The fixed producer profile, strict consumer literal, synthetic fixtures and authoring contract now require explicit `unpack=false`. The `image` exporter and local store remain in use. No OCI archive/load conversion or alternate identity definition was introduced. The diagnostic-only tag has an old recipe label and is not accepted as a qualified production image. Full fresh-context builds, runtime probes/lazy unpack, cross-run full image/config equality and subsequent qualification remain queued to the parent.

For future fixed Docker build failures, `docker-build-diagnostic.mjs` extracts only a complete UTF-8 tail of stderr, at most 65,536 bytes and characters, into `docker-build-failure.stderr.log` in the current private run directory. The builder writes it exclusively with mode 0600. Its manifest receipt records retained/source sizes, truncation, tail selection, encoding and the exact retained-byte SHA-256; the existing run checksum inventory also includes the file. A write failure gets a fixed diagnostic-failure code and cannot convert the build to success. No arbitrary npm, inspection or runtime output is retained by this helper. This is raw private diagnostic retention for the fixed trusted build, not a general sanitizer or a claim that arbitrary stderr is safe to publish.

The unpack correction checkpoint passed eight focused pure tests (zero failures/cancellations/skips/todo, 406.226917 ms), zero-warning file-scoped ESLint, strict TypeScript checking of the two TS inputs and syntax checks of both build/diagnostic scripts. The new diagnostic test exercises oversized Unicode stderr, valid UTF-8 tail boundaries, exact retained-byte hashing, short messages and exclusion of npm/inspection/runtime/non-string output. Actual full image builds remain unexecuted by this chat. All maintained inputs in this task are now released to the parent for its serial build queue.

| Current corrected input                              | SHA-256                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| `ops/containers/Runtime.Dockerfile`                  | `29c27886322beb3dbebf9803dc35783bd3afc0e7f8c55b83a7a7791f1edcac87` |
| `scripts/qualification/build-images.mjs`             | `4e302a81adae5b990d3cc73a806d4b1420898fe75814504d2cc6567b302e6bb6` |
| `scripts/qualification/docker-build-diagnostic.mjs`  | `2b6c86b1a7704ae767e1122712d1fe65e9de4e3542998dbbb1a0ff4490c2b2bf` |
| `tests/pro/runtime-artifacts.ts`                     | `e6d6e4f5d422db8e02eb621de0dc0cb48a9c3d9c2338f4b5bf65368e2d5b0c48` |
| `tests/pro-image-manifest.test.ts`                   | `1840142c9fdfd1065cb4ad0079988ffba2a98f9d3c733134f1c01f934834ddfe` |
| `tests/qualification/image-reproducibility.test.mjs` | `81983a0e4abba2b234f74570e550411f23ecb1294c99bdf2e3e9590f08206286` |

Final warning correction: both parent diagnostics reported `InvalidDefaultArgInFrom` for the unset global base argument. Its Dockerfile default now names exactly the already approved immutable `node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203`. The explicit CLI base and identity guards remain unchanged, and the pure authoring test compares the default with the existing approved base constant. The final focused run again passed all eight tests (416.032208 ms), with zero-warning ESLint. The current table above contains the final Dockerfile/test hashes. Actual warning removal and runtime startup still require the parent's full builds. Editing is stopped at this checkpoint.
