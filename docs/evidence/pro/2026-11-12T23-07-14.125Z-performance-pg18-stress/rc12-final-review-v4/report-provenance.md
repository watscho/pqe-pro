# Provenance of the v4 review files

The reviewer session cannot write files. `report.md` in this directory is the reviewer's reply to `request.md`, stored by the root operator on 28 November 2026 without any added or removed text; only the two-space indentation that the session transport adds to every line of a delegated reply was removed. Its SHA-256 at storage time is `cc6318acdb9cb3379936f8063a08a38e16d14743f7dd43639a46c826a755c15b`.

The reviewer is then asked to read and hash the stored file, confirm that it equals its report, and return the exact JSON of `security.json` and `base-review.json`, which the root stores verbatim. The receipts therefore bind the stored report bytes, and their content is the reviewer's.

The human approved this storage procedure with the answer "Да, исправляй" to the question that described it.

## Confirmations by the reviewer

- Stored `report.md`: the reviewer read all 187 lines, computed SHA-256 `cc6318acdb9cb3379936f8063a08a38e16d14743f7dd43639a46c826a755c15b` and found no difference from its report.
- Stored `security.json` (SHA-256 `d50a0f4497554fe652a4be4470378739363a5b50991facf047752cebce8d90ec`, 8,231 bytes, 35 evidence entries) and `base-review.json` (`e62371fc9c5eaf765c3bd38345979b87ac38a1ab743183d4669b4decaa81d714`, 4,661 bytes, 17 entries): the reviewer regenerated its own version in memory, re-hashed every evidence file and found both stored files byte-identical to its JSON, with every field, path and hash equal and in the same order.
- At that step all 52 listed evidence hashes matched the files on disk and the live working tree equalled the v4 manifest (864 files, aggregate `17a5a19f…`).

The root validated both receipts with the project's `inspectReviewReceipt` against the live source binding and package hash; both were accepted.
