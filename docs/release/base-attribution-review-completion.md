# Base attribution technical completion

Date: 27 October 2026. This checkpoint preserves the [previous review](base-attribution-review.md) and changes only this document and `.runtime/base-attribution-completion/`. It completes a bounded technical attribution handoff. No downloaded package was installed/executed; no Docker/native/build/full-project check, shared source edit, publication, deployment or PQE licensing decision occurred.

## Integration artifact

The parent integration input is [`.runtime/base-attribution-completion/integration-manifest.json`](../../.runtime/base-attribution-completion/integration-manifest.json), SHA-256 `145e8b7ec621b2959634be3758435587a6d5e57532381815724e0f2b30a9c565`. Its source inventory remains SHA-256 `4623eceec6c4ca6369f7b50b60587eb3f4385bbad8c696c45f41a47787166a90` from the preserved construction attempt. This does not reclassify that failed attempt as a successful image build.

The manifest supplies **252 content-addressed payload files / 1,034,769 bytes** with per-file SHA-256, lengths, kinds and provenance. Bounds are 512 files, 1 MiB per file and 8 MiB total; excess fails rather than truncates. It retains distinct associations for all 146 installed JavaScript package instances and 88 Debian records while deduplicating only identical notice bytes. Node's full aggregate notice and two unknown observed component versions remain intact.

Payload kinds distinguish original distribution notices, recovered upstream/canonical supplements, original embedded comment candidates, publisher declarations/acknowledgements and acknowledged-source notices. Source-code filenames previously mistaken for notices are excluded. A comment candidate is never automatically classified as a legal grant. No generic license template is relabelled as a package-specific copyright notice.

## ATTR-01: exact publisher declaration, explicit upstream omission

Additional primary evidence now covers the complete published [Agent 4.0.0 archive](https://registry.npmjs.org/@npmcli/agent/-/agent-4.0.0.tgz), verified against the integrity in its [exact publisher metadata](https://registry.npmjs.org/@npmcli%2fagent/4.0.0). All six published `lib/*.js` files match the corresponding Git blobs at commit `0f3b22d0e199237ec5628e2337ab3db027514367`; none contains a detected copyright/license/permission marker. The archive has eight regular members: those six source files, README and package.json. There is no standalone license/notice member.

The published and [same-commit upstream manifest](https://github.com/npm/agent/blob/0f3b22d0e199237ec5628e2337ab3db027514367/package.json) are byte-identical, SHA-256 `f307a5eaf2ddc572d85b7319f19c01867165a6694359e2248d6caef9161f6abb`. They state version 4.0.0, author `GitHub Inc.` and license `ISC`. The exact original manifest and README are included as publisher-declaration payloads, with archive integrity, member hashes, commit and source URLs.

The final technical disposition is: **preserve the publisher's ISC/author declaration exactly as delivered and carry the missing standalone notice as an explicit upstream omission**. No absent copyright year, holder statement or grant text can be recovered from these sources, and none was manufactured. The [ISC publisher's own license page](https://www.isc.org/licenses/) contains ISC's own copyright attribution; that attribution must not be substituted for GitHub's package metadata.

This completes the available-source reconciliation and preservation task. It does not create a missing package-specific permission notice. If the final gate demands that text independently of the publisher's license declaration, that specific evidence remains unavailable; the parent must retain the limitation rather than describe it as recovered rights clearance.

## ATTR-02: explicit aggregate disposition

The supported inventory boundary is the exact published **Yarn 1.22.22** and **Corepack 0.35.0** aggregate artifacts. The manifest binds their registry archive URLs/SHA-512 integrity, archive SHA-256, gitHead, all ten installed bundle paths, lengths and SHA-256 values. These were rechecked against the immutable base inventory. Original bundles must remain present and byte-identical in the final image.

All 168 captured embedded comment records are retained verbatim through 94 unique payload files, with original bundle identity, line and character offset. Some concern application license functionality; the manifest preserves that classification uncertainty. These bytes supplement the publisher notices without turning every comment into a grant or inventing a complete package graph.

For individual internals whose exact version is not proved, the SBOM representation must omit the version or preserve an explicit unknown value linked to the containing aggregate. Pinned source lockfiles remain build context. The three observed literal manifest objects remain embedded metadata candidates. Neither is promoted to an independently complete list of shipped vendor packages.

The final aggregate disposition is: **retain exact publisher aggregate identity, all original shipped notice bytes, captured embedded comments and explicit recovered supplements; disclose the unsupported individual-version/rights completeness claims**. This is a concrete representation of the proved artifact, not a blanket relicensing of its contents. Unknown individual versions alone do not invalidate the proved aggregate identity.

### Additional concrete recovery

The separately shipped Yarn cache file now has a stronger source witness. Its SHA-256 `ec1d7229ff64232637f255f2f042daf9aeb59b3dd3c66db64e2c2b75cb4562d6` exactly matches `package/v8-compile-cache.js` in the integrity-verified [v8-compile-cache 2.0.0 archive](https://registry.npmjs.org/v8-compile-cache/-/v8-compile-cache-2.0.0.tgz). The [pinned Yarn lockfile](https://github.com/yarnpkg/yarn/blob/740c38c3a962c30ddb344a919bbfb7065620714b/yarn.lock) selects 2.0.0, and its [build script](https://github.com/yarnpkg/yarn/blob/740c38c3a962c30ddb344a919bbfb7065620714b/scripts/build-dist.sh) explicitly copies that unbundled file. This proves content correspondence and the selected publisher build input; it does not claim that identical source bytes uniquely identify a version across every possible release.

That package declares MIT and author Andres Suarez. Its four-member published archive and pinned upstream tree omit a standalone LICENSE file. The exact package manifest and README/acknowledgements are payloads. The [Atom source license acknowledged by that README](https://github.com/atom/atom/blob/b0d7a8a/LICENSE.md) was recovered and retained verbatim as an acknowledged-source notice; it is not substituted for Agent's ISC declaration or represented as clearing every v8-cache modification. A failed lookup for the other acknowledged source remains recorded as failed evidence.

The [is-windows 1.0.2 archive](https://registry.npmjs.org/is-windows/-/is-windows-1.0.2.tgz) additionally supplies its exact full MIT notice as a supplement. The applicability record states the evidence precisely: Corepack's pinned lock selects 1.0.2 and its shipped EOF notice identifies is-windows/Jon Schlinkert. This does not independently assign a version to every transformed bundled module.

Earlier exact Sigstore, SPDX attribution and canonical CC supplements are preserved with their original hashes and sources. No source text was silently normalized or used to select a new PQE license.

## Technical acceptance recommendation and actual limits

**Recommend acceptance of this bounded technical provenance/preservation bundle and aggregate SBOM representation for integration into the private reference candidate.** There is no missing payload, mismatched digest or unrepresented installed package preventing that integration. The complete original image distribution and the manifest's explicit limitations must remain available.

The actual unproved statements remain narrowly defined:

1. Standalone package-specific copyright/grant notices for Agent 4.0.0 and the byte-matched v8-compile-cache 2.0.0 were not supplied in the examined publisher sources. Their original license/author declarations and acknowledgements are preserved; no replacement grant is invented.
2. A complete independent package/version/rights map for every internal Yarn/Corepack bundled module is not established. The aggregate disposition intentionally makes a smaller, fully inspectable identity/preservation claim.
3. Final production images do not acquire these payloads merely because this private handoff exists. Parent integration and actual image evidence remain necessary.

`humanLegalReviewPassed` and `baseLicenseReviewPassed` remain false in the handoff. The recommendation concerns technical attribution representation and preservation, not legal assurance. Default authorization for necessary local work does not supply absent upstream text or permit fabricated acceptance evidence.

## Parent wiring and verification

Copy only `integration-manifest.json` and its explicitly listed `payload/<sha256>.txt` files into the parent-owned notice artifact. Do not copy raw source archives, audit scripts or the entire `.runtime` tree into images. Validate the manifest input identity, bounded exact file set, every length/hash and each aggregate's original bundle hashes. Record the notice-manifest digest in final image evidence. Keep the 146 installed instances separate from aggregate internals and source-version witnesses.

The private `build-manifest.mjs`, primary archive manifests, GitHub response snapshots and `upstream-sources.json` make the reconciliation reproducible without executing fetched code. The generator passed: five archive-integrity checks, all ten immutable bundle associations, six Agent source matches, the exact v8 file match and all 252 payload hash/length checks. This document passes file-scoped Prettier. No broad check or shared qualification run was started here.

The previous checkpoint remains unchanged. This checkpoint stops editing at handoff; the parent owns source freeze, notice integration, image qualification and final gate accounting.
