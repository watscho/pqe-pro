# Private package staging metadata correction

Date: 27 October 2026 (Asia/Tbilisi). Status: implemented with focused filesystem tests; actual package generation and cross-umask archive comparison remain parent-owned and unexecuted by this task. This is not a new package receipt or RC acceptance.

## Observed defect

The preserved [header comparison](../evidence/pro/2026-10-27-fixture-corrected-candidate/package-header-difference.json) records 200 identical file names/content entries, with 196 changed headers whose only changed field is mode 0644 to 0600. Its gzip headers are equal and `contentChanged` is false. The parent's raw-tar analysis established unchanged order/uid/gid/mtime. This task read the comparison and the two package manifests; it did not repeat the raw-tar investigation or rewrite either archive.

| Historical directory                               | Recorded tarball SHA-256                                           |
| -------------------------------------------------- | ------------------------------------------------------------------ |
| `artifacts/distribution/2026-10-26T22-50-01.134Z/` | `1692ee7c0c5538a2ef1d18b7858e850b2825603d6a19d184dd3e84756d174d7b` |
| `artifacts/distribution/2026-10-26T23-21-53.595Z/` | `09eb2d49e224dedc7ea3f80c4dac2f76d9abf8ca79e692f69e922cf251cc9ee5` |

The packaging script copied existing `dist` modes and created staging JSON under the calling process's umask. Thus restrictive build/package permissions entered public tar headers even when all public file bytes matched. Neither old pointers nor archive identities have been restored or relabeled.

## Scope of the correction

`scripts/package.mjs` now calls `normalizePackageMetadata(staging)` after copying the public package files and writing `npm-shrinkwrap.json`, immediately before the existing `npm pack` invocation. Dependency pins, package allowlists, shrinkwrap construction, npm flags, publication boundary and license status are unchanged.

The small helper `scripts/qualification/package-metadata.mjs` normalizes only the caller's newly created `package` staging directory: regular files become 0644; directories, including that staging root, become 0755. It preserves bytes and mtimes. It does not modify original `dist`/source files, root documentation, profile/evidence permissions or the outer distribution directory. The existing script's generation of root SBOM/notices is unchanged; this fix does not normalize their original file permissions.

The complete staging tree is inspected before any mode changes. Symlinks, special files and multiply linked regular files reject. Shared hard links are rejected because chmod would also affect the other pathname's inode. Root paths must be canonical and named `package`; a symlink root fails. The traversal is bounded to 8,192 entries and does not descend into symlink entries.

Application uses no-follow, nonblocking file descriptors, rechecks inode/device/type/link count before chmod, verifies the resulting permission bits/size/mtime and closes every descriptor in `finally`. Directory flags are explicit. Any failure stops packaging before `npm pack`; there is no fallback, metadata coercion or permission change outside the staging tree. The caller must retain exclusive ownership while constructing/normalizing/packing that tree; this helper is not a general adversarial concurrent-filesystem sandbox.

## Executed checks

```sh
node --test --test-concurrency=1 tests/qualification/package-reproducibility.test.mjs
```

Result: 3 tests passed, zero failures/cancellations/skips/todo; reported duration 98.1395 ms. Tests use disposable project-specific temporary directories and cover:

- Restrictive/permissive initial file modes 0600/0644/0666/0755 and directory modes 0700/0755/0777, identical normalized output, preserved binary/text bytes and mtimes, repeated normalization, unchanged source/private outer modes.
- File/directory/dangling symlinks, a symlink root and a shared hard link, including an invalid entry after a valid file; rejection happens before any staging chmod and foreign target modes/content remain unchanged.
- A named FIFO created by the local `mkfifo` filesystem utility, with rejection and unchanged FIFO/regular-file/root modes. No FIFO endpoint is opened, and no service is started.

Pinned, file-scoped Prettier was applied to the maintained inputs. No npm install, package/build/image command, full quality gate, Docker/PostgreSQL/browser/native suite or other service was executed. The tests model initial permission differences explicitly rather than changing the shared test process's umask.

## Parent acceptance work

1. Integrate these exact inputs into the next frozen source manifest and run the required quality checks.
2. Build/pack the unchanged candidate under umask 022 and umask 077 using the existing private package process. Keep the outer artifact directory private where required.
3. Independently compare all 200 raw tar entry names, content bytes and header fields, then require matching full compressed tarball SHA-256. Verify no original `dist`, source, documentation, evidence or profile mode changed as a side effect of normalization.
4. Preserve both failed historical artifacts and the new real evidence. Inspect current consumers and downstream image binding against the actually produced package hash. Do not infer which historical digest will result or reuse a pointer without verifying new bytes.

Those actual builds and archive checks are necessary to close this defect; the three filesystem tests alone do not establish npm/gzip/archive reproducibility.

## Checkpoint hashes

| Input                                                  | SHA-256                                                            |
| ------------------------------------------------------ | ------------------------------------------------------------------ |
| `scripts/package.mjs`                                  | `81fe1446355c75237facbf188ffcee65e22e6f2c43e4a65cc1bef5386d58b74e` |
| `scripts/qualification/package-metadata.mjs`           | `beeedc187ab4743f0e2c3b7088850d4077673c93274731646a3ab79a2f2dbbb9` |
| `tests/qualification/package-reproducibility.test.mjs` | `e45eaf53bd39df536e6f9f27554cceb21e489c7ac2d269b7abfd75ca33406d4b` |
| Preserved header comparison                            | `61288ce150078ad806b8bf3fe97516528dd307889ff91ff0db2897f0b829376e` |

The final readability correction replaces the symlink destination nested conditional with explicit branches and the descriptive `linkDestination` variable; behavior is unchanged. The three focused tests were rerun successfully after this edit.

Only the three maintained inputs above and this new handoff document were changed. Editing stops at this checkpoint; the parent owns subsequent artifact generation and integration.
