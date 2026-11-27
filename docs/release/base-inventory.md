# Embedded base inventory checkpoint

Date: 26 October 2026. Parent-owned native execution remains pending. This checkpoint changes only `ops/containers/inventory.mjs`, `tests/qualification/base-inventory.test.mjs` and this document. Editing stops after the focused checks below. No Docker, network, PostgreSQL, Nginx/browser, build, pack, migration or full-project verification was executed by this track.

## Implemented inventory

The inventory remains a self-contained module, suitable for the existing builder's `node --input-type=module -e <source>` invocation. Importing it has no subprocess or output side effect. Its CLI still emits one JSON object with the existing `node`, `architecture`, Debian `packages`, `bundledTools` and `bundledThirdPartyReview` fields. Node/npm/Yarn tool records retain `name`, exact observed `version`, `path` and existing `notice` text. The existing application dependency inventory is untouched.

The new `embeddedPackageInventory` records installed npm roots, scoped and nested node_modules, additional Node global package roots such as Corepack if actually present, and the actual Yarn installation directory. Directory and record ordering is deterministic and independent of locale. Multiple possible Yarn installations fail as ambiguous; missing tool roots have null versions/notices and explicit missing dispositions. Environment variables are never used to invent an installed Yarn version.

Every installed package record retains its exact validated name/version, location, complete original package.json text, UTF-8 byte count and SHA-256. Manifests reject malformed JSON, duplicate decoded keys, BOM, invalid UTF-8, non-finite numbers, invalid identity/dependency declarations and excessive depth/keys/nodes/arrays. Scoped, nested and repeated package instances are retained separately by location; equal names do not collapse versions or notices.

Existing LICENSE/LICENCE, UNLICENSE, COPYING, COPYRIGHT, NOTICE, third-party notice files and files inside notice/license directories retain their exact text, byte count and SHA-256. Safe `SEE LICENSE IN` references are explicitly read and hashed; escaping references fail. Declared `license`/legacy `licenses` values are preserved as declarations. Missing notices, missing references, legacy/object/multiple declarations and unattributed bundle dependencies remain explicit review dispositions. No SPDX identity or legal approval is inferred from a filename, declaration or text.

Dependency records preserve requested ranges and the exact installed package instance found through ancestor lookup within the inventoried index. Lookup performs no loading, package-manager execution, network call or new filesystem discovery. A missing optional dependency is distinct from an unresolved required/peer declaration. Range compatibility, package exports/conditional resolution and licensing are still review requirements; this is not a replacement Node resolver certification.

Node's exact `process.versions` component table is linked to its existing aggregate LICENSE with attribution-review dispositions. Yarn `lib/*.js` bundles and JavaScript bundles in additional Node global roots are hashed with lengths, without retaining their source bodies or guessing their embedded package versions. If bundling removed individual manifests, the inventory says so through explicit unresolved declarations/bundle attribution. It never manufactures a dependency list from source-string heuristics.

## Bounds and ownership

| Resource                                          | Fixed upper bound                                                          |
| ------------------------------------------------- | -------------------------------------------------------------------------- |
| Directory entries                                 | 30,000, counted during bounded opendir iteration before accumulating names |
| Installed packages                                | 2,048                                                                      |
| Directory depth                                   | 40                                                                         |
| Individual manifest                               | 256 KiB                                                                    |
| Individual notice                                 | 1 MiB                                                                      |
| Individual hashed bundle                          | 16 MiB                                                                     |
| Combined file bytes read                          | 32 MiB, shared by OS and embedded inventory                                |
| Serialized JSON output                            | 32 MiB; excess fails, never truncates                                      |
| Manifest nesting / keys / nodes / per-array items | 24 / 4,096 / 16,384 / 4,096                                                |
| Debian records / dpkg output                      | 4,096 / 1 MiB                                                              |

Synthetic callers may lower bounds, never raise/disable them. Limits are read/output accounting, not a claim of an exact V8 RSS bound. The parent must observe the actual bounded inventory process under the existing 128 MiB image-build limit.

Tool/package/manifest/notice symlinks, hardlinked readable material, special files and escaping paths fail closed. `.bin` and `.package-lock.json` in node_modules are explicit metadata exclusions, recorded and never followed. Existing Debian copyright aliases are allowed only after canonical resolution remains inside `/usr/share/doc/`; escaping aliases fail. Missing Debian notices remain null, preserving the builder's existing fail-closed notice check.

File reads use O_NOFOLLOW/O_NONBLOCK, regular-file and size checks before allocation, bounded reads, descriptor/path identity checks and finally-owned descriptor close. Enumerated directory and read-file snapshots are rechecked before returning. Directory handles close on every branch. The actual base must remain the existing immutable, read-only, network-disabled image filesystem with no host mounts. Node's path-based filesystem API is not an openat sandbox for an adversarial concurrently writable tree; the required immutable image boundary must not be weakened.

## Executed evidence

These focused commands pass:

```sh
node --test tests/qualification/base-inventory.test.mjs
node_modules/.bin/eslint ops/containers/inventory.mjs tests/qualification/base-inventory.test.mjs --max-warnings 0
node_modules/.bin/prettier --check ops/containers/inventory.mjs tests/qualification/base-inventory.test.mjs docs/release/base-inventory.md
```

Eleven tests cover deterministic scoped/nested versions and ancestor resolution; exact manifest/notice/bundle hashes; missing/ambiguous/reference dispositions; JSON/duplicate/BOM/UTF-8 corruption; invalid identity; traversal/symlink/hardlink rejection; file/total/cardinality/depth/output/parser limits; missing/ambiguous tool roots; pure import from evaluated Node; additional global tools; preservation of complete OS/bundled constructor fields; bounded Debian alias handling and duplicate/malformed/escaping OS records. The first test iteration exposed default TextDecoder BOM removal; the implementation preserves BOM for explicit rejection. No assertion or fixed bound was relaxed.

## Parent integration and remaining review

1. The existing builder can execute this source without another import or constructor change. Run it against the exact pinned base only through the parent's shared native queue. Preserve actual output/failures and verify the 128 MiB process limit, observed package/bundle counts, sizes, base identity and existing OS notice checks. No actual-base result is claimed here.
2. The parent has wired `npm run test:qualification` into verification; its glob must include the new `.test.mjs`. No root script/config or existing qualification test was edited by this track.
3. Extend parent-owned image SBOM generation to consume `embeddedPackageInventory.packages` with exact manifest hashes and location-qualified identities, preserving duplicate installed instances. Include bundle hashes, Node component/version-table provenance, notice records and explicit unresolved/missing dispositions as evidence. The old top-level bundled-tool list alone no longer represents all collected package evidence. Do not invent npm purls for Node native components or unrecovered Yarn bundle dependencies.
4. Review every missing/ambiguous declaration, unfulfilled required/peer dependency, referenced notice, bundled attribution and Node aggregate third-party notice. For stripped bundle metadata, obtain verifiable pinned upstream attribution through the authorized review process or record a reviewed aggregate disposition. Installed-tree enumeration cannot recover metadata that is absent from the artifact. Package range and legal interpretation remain explicit review work.
5. `reviewPassed` is always false throughout this output, even for a declared SPDX-looking string with a notice. Nothing sets `baseLicenseReviewPassed` or PRO-21. Only the parent’s independently recorded completed review and native production-image evidence may justify final gate acceptance. No new PQE license, external publication or deployment is introduced.

The checkpoint is ready for parent review and source freeze; all further maintained edits belong to the parent until another scoped request.
