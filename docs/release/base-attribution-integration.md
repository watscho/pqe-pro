# Bounded base attribution integration handoff

Date: 27 October 2026. Checkpoint complete; editing stops after the focused checks below. This track changed only the new `ops/containers/base-attribution/`, `scripts/qualification/base-attribution.mjs`, `tests/qualification/base-attribution.test.mjs` and this document. Parent owns builder/runtime-artifact/SBOM/config integration and all actual image qualification. No Docker, network, build, pack, native or full-project check was executed here.

## Copied reviewed data

`ops/containers/base-attribution/` contains exactly `integration-manifest.json` and its 252 listed `payload/<sha256>.txt` files. The copied bytes are identical to the accepted technical handoff. No archive, `.runtime` directory, audit script, credentials or unrelated source was copied.

Immutable pins:

- Manifest SHA-256: `145e8b7ec621b2959634be3758435587a6d5e57532381815724e0f2b30a9c565`.
- Required actual base inventory SHA-256: `4623eceec6c4ca6369f7b50b60587eb3f4385bbad8c696c45f41a47787166a90`.
- Payload: 252 files / 1,034,769 bytes; manifest: 379,488 bytes; combined transfer: 253 files / 1,414,257 bytes.

The loader enforces at most 512 payload files, 1 MiB per payload, 8 MiB payload total, 1 MiB manifest and 8 MiB caller-supplied inventory bytes. The reviewed candidate's exact count/size is required in addition to those ceilings. It rejects coercion, oversized inputs and a foreign inventory digest before filesystem access or JSON interpretation.

## Builder API and exact output

```js
import { loadBaseAttribution } from "./qualification/base-attribution.mjs";

const attribution = await loadBaseAttribution(actualBaseInventoryBytes);
```

The production builder calls this API once after independently obtaining the actual immutable base inventory. Supply the exact inventory serialization whose bytes are being recorded as evidence. The reviewed artifact used `JSON.stringify(baseInventory, null, 2) + "\n"`; compact stdout, whitespace edits or another inventory are rejected. Do not pass a historical file as a substitute for a newly observed foreign base, overwrite a mismatch, normalize inside the loader or fall back to file inspection alone.

Output shape:

```ts
interface LoadedBaseAttribution {
  readonly manifestSha256: string;
  readonly inventorySha256: string;
  readonly payloadFileCount: 252;
  readonly payloadBytes: 1034769;
  readonly totalBytes: 1414257;
  readonly files: readonly {
    readonly path: string;
    readonly sha256: string;
    readonly byteLength: number;
    readonly contents: Buffer;
  }[];
  readonly metadata: Readonly<ReviewedAttributionManifest>;
}
```

`files` contains the original `integration-manifest.json` first, followed by every exact listed payload. Paths are relative to the reviewed data root. Parent may copy these files below an explicit runtime notice-artifact prefix; preserve the relative layout and exact bytes. Write `contents` directly, rather than regenerating the pinned manifest from parsed metadata. Metadata/entries/arrays are frozen; the caller owns writable byte buffers and must not mutate them before copying/checksumming. There is no retained cache or open file handle after return.

`baseAttributionPins` exports the fixed digests/cardinalities for evidence. Neither loader API permits a digest or bound override. `loadBaseAttributionDirectory(bytes, directory)` is an equivalent fixed-pin directory port used for controlled fixtures/relocation. The additional `readReviewedBaseAttributionFiles(directory)` checks only the immutable reviewed asset tree and deliberately returns **no inventorySha256 attestation**. `assertBaseAttributionModel(manifest, inventory)` is a pure cross-field witness. Neither helper substitutes for `loadBaseAttribution` in the builder.

## Validated invariants and ownership

The strict runtime schema validates known keys, paths, digests, limits, provenance shape and all omission/acceptance flags. Whole arrays are checked for duplicate payload IDs, instance paths, OS identities and bundle members before constructing Maps. Counts and cross-field references must agree.

Every one of 146 installed instances matches name/version/path, original manifest digest, declared licenses, inventory disposition and retained notice set. All 88 OS identities/versions/notices and all ten aggregate bundle paths/hashes/lengths match the supplied inventory. Node's complete observed component list, including empty versions, is preserved exactly. Aggregate versions match installed roots. Recovered notice references must point to listed payloads; the exact source witness matches the actual Yarn cache bundle digest.

The schema requires `humanLegalReviewPassed: false`, `baseLicenseReviewPassed: false`, aggregate individual-version/rights completeness flags false, original-bundle-retention flags true and empty publisher standalone-notice-member arrays. The technical acceptance recommendation and actual omissions remain the reviewed metadata. This loader never approves a license or clears a release gate by loading bytes.

The directory reader bounds entry accumulation, requires exact root/payload file sets before reading and rechecks sets after reading. Symlinks, symlinked ancestors, hardlinked files, directory/special-file substitutions and unexpected files fail closed. Files must be regular with nlink 1. Reads use O_NOFOLLOW/O_NONBLOCK, preallocation size checks, bounded exact-length reads and before/after descriptor/path stat identity checks (device, inode, size, mode, link count and mtime; ctime is not compared, because the reference host moves it without a write). Directory and file observations are rechecked before returning; handles close in finally paths. No retries, network or image operations are introduced.

The owned reviewed tree must remain stable during qualification. These checks reject observed changes; they do not claim to sandbox an adversarial privileged concurrent filesystem writer.

## Parent wiring requirements

1. Import `loadBaseAttribution` into the parent-owned builder after actual base inventory capture/serialization, before constructing role images. A pin/profile mismatch fails the build and preserves evidence.
2. Copy only the returned 253 files beneath the chosen explicit notice prefix in each role context. Account for the additional 1,414,257 bytes in context hashes. Do not import raw audit archives/scripts or `.runtime` into production artifacts.
3. Record both pins and the exact copied manifest digest in image manifests/SBOM provenance. Consume `metadata.installedComponents`, `osComponents`, `node`, `aggregates`, `publisherDeclarations` and `actualRemainingLimitations` without collapsing package instances or promoting unknown internal versions to fabricated package versions. Parent acceptance of technical preservation does not mutate legal flags.
4. Add this **single immutable data path** to parent-owned `.prettierignore`:

```gitignore
# Exact reviewed data bytes are enforced by the attribution loader and corruption tests.
ops/containers/base-attribution/integration-manifest.json
```

The preserved JSON.stringify output intentionally differs from Prettier's preferred wrapping. File-scoped Prettier reported that difference; the file was not rewritten because doing so would invalidate the approved SHA. Do not ignore the loader, tests or other maintained JSON/code. The payload `.txt` files need no formatter package.

5. The existing qualification test glob collects `tests/qualification/base-attribution.test.mjs`. Run parent-owned full quality/build checks and actual image/native qualification after this checkpoint and other editors stop. This track does not start that queue.

## Executed focused checks

Passed commands:

```sh
node --test tests/qualification/base-attribution.test.mjs
node_modules/.bin/eslint scripts/qualification/base-attribution.mjs tests/qualification/base-attribution.test.mjs --max-warnings 0
node_modules/.bin/prettier --check scripts/qualification/base-attribution.mjs tests/qualification/base-attribution.test.mjs docs/release/base-attribution-integration.md
```

All 12 tests pass: exact asset pins/bytes; foreign/coerced/oversized inventory rejection before I/O; duplicate IDs; traversal/size/reference/flag corruption; all instance/OS/bundle/unknown cross-field checks; modified/duplicate-key manifest rejection at the digest; payload corruption/length/cap; extra/missing files; symlink/hardlink/nonregular substitution; deterministic mutation-after-read with descriptor cleanup; late unlisted-file insertion with all descriptors closed; and bounded directory iteration. Tests require no historical `.runtime` or native service. Model witnesses explicitly do not pretend to satisfy the real inventory byte pin.

Separately, the full loader passed against the actual previously captured pinned inventory: 253 returned files, 146 installed instances, 88 OS records and ten bundle hashes; combined bytes 1,414,257. This was a local immutable-data binding check, not a fresh Docker/base observation or production-image qualification. Both legal flags remained false.

The immutable asset bytes still match their original reviewed SHA. The parent now owns integration and the source freeze.
