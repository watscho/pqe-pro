---
name: freezing-candidate-for-review
description: Use when preparing a PQE successor freeze or an independent review of a candidate, after a correction to frozen source, or when review receipts (security.json, base-review.json) no longer match the live source digest.
---

# Freezing a candidate for review

A freeze records the exact source bytes that runs and the review refer to. Any later edit to a frozen member voids the freeze and its receipts. Reference: [freeze-and-review.md](../../../docs/qualification/freeze-and-review.md).

## Needs the human

One answer naming the successor freeze, its local commit and tag, and exactly one review with its reviewer. A general "continue" covers neither. Each finding the reviewer raises is fixed or decided by the human; nothing is accepted by default.

## Steps

1. **Nothing running,** no `.lock` file under `.runtime`.
2. **Batch.** Make every pending change to frozen members now, documents included: one freeze per batch.
3. **Point the receipts at the new directory.** Change the release review paths in `scripts/qualification/plan.mjs` and the paired expectation in `tests/qualification/contracts.test.mjs` to the next `rc12-final-review-vN` directory. The path is frozen code, so choose it before freezing.
4. **Root checks on the final bytes:** `npm run check`, `npm run check:spec`, `npm run test:qualification`. Save the output of the first two as `root-static-checks.log` and of the third as `root-contract-tests.log` in the review directory.
5. **Freeze.** In the review directory write `source-manifest.json` from `sourceManifest()` (`{ files, sha256 }`) and copy every member into `source/`, checking each hash before and after. No script does this yet.
6. **Commit and tag** locally, as part of the approved freeze: an annotated tag whose message carries the binding, the package hash and the image identifiers. Do not push.
7. **Delta.** Write `candidate-delta.patch` against the last reviewed `source/` and count identical, changed, added and removed files.
8. **Binding and request.** Write `binding.json` (binding, package, images, the human's question and answer verbatim) and `request.md` (what changed since the last receipts, bounded questions, report first and receipts later, static review only).
9. **Review.** Send the request to the one authorised reviewer. Change no member while the review runs.
10. **Store** the report verbatim as `report.md` and how it was transcribed in `report-provenance.md`.
11. **Outcome.** A blocker ends this freeze: a correction needs a new freeze and a new named review.
12. **Receipts.** Ask for them in a second turn; store both JSON files; check sizes and hashes against the reviewer's statement; validate both with `inspectReviewReceipt` against the live binding and package.
13. **Record** the decision in [decisions.md](../../../docs/qualification/decisions.md) and the new candidate in [state.md](../../../docs/qualification/state.md).
