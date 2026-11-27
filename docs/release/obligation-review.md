# Independent qualification obligation review

Date: 27 October 2026 (Asia/Tbilisi). This is a bounded authoring review, not a release receipt, security certification or RC acceptance. Only this document was edited. The production runtime, package and images were not rebuilt or changed.

## Decision

The original 25-gate, 169-entry inventory binds real named assertions and fixed typed proofs. The follow-up checkpoint has 179 entries and corrects OR-01 as recorded below. The reporter observes Node test events rather than inferring success from test source text. The final collector adds substantial independent validation beyond provisional coverage generation. However, the following gaps should be resolved before relying on this machinery for final acceptance.

### OR-01: Four image-backed release suites have no mandatory assertion coverage

Status: corrected after review at the follow-up checkpoint below. Original priority: release qualification blocker. `verificationPlan()` schedules `release-distributed`, `release-metrics`, `release-feature-containment` and `release-backpressure`, but none has a `node-test` obligation in the reviewed inventory. The corresponding obligations point to the earlier `native-*` component executions instead.

`prepareGateCoverage()` reads a report only when a node obligation requests its step (`scripts/qualification/gate-coverage.mjs:284`). `inspectObligationCoverage()` likewise iterates only its obligation-derived `nodeGroups` (`scripts/qualification/final-receipts.mjs:1541`). The broader native loop validates manifests, exit status, timestamps and hashes, but does not independently scan all assertion reports. Node skipped/todo tests can exit successfully. Thus a skipped final image-backed distributed/metrics/containment/backpressure assertion is not rejected by the reviewed assertion coverage mechanism, even though the source/component counterpart passed. This is a concrete missing validation path; no native skip injection was executed in this review.

Fix: bind the actual required assertions to those four release step IDs, especially the distributed suite's constituent worker/fault assertions. Independently require every scheduled Node report to be nonempty and free of failed/skipped/todo/duplicate/foreign records, including reports without a gate-specific tuple. Add a pure negative case that preserves successful component evidence and exit codes while skipping/removing each required release assertion. Do not replace the final image-backed evidence with component evidence.

### OR-02: PG17/18 adapter race requirements are not individually represented

Priority: acceptance coverage gap. PRO-07/08 currently require the two frame-guard unit tests and the broad per-profile assertion in `tests/pro/postgres.test.ts`. That native body verifies four-tenant reads, one observed slow-query cancellation, oversized rows/counts, counters and final backend absence. It does not explicitly drive late pool acquisition after cancellation, a cancel-versus-completion race followed by a different request, or a deliberately broken rollback transport. These are required by the approved plan's connection-race/rollback qualification and canonical specification section 25.3 (`docs/Progressive-Query-Engine-Production-Design.md:1354`).

The legacy `test:postgres` step does contain late-acquisition and race checks, but imports `PostgresExecutor` from the Catalog adapter, rather than the PRO `PostgresSource`. Those assertions do not establish the new adapter's behavior on both PG17/TLS and PG18/TLS. Mass cancellation and terminal source interruption add useful fault evidence; they do not explicitly establish each missing ordering boundary for this adapter.

Fix: add deterministic PG17/18 tests against `PostgresSource` for these boundaries and map their distinct actual assertion identities to PRO-07/08. Observe original backend identities and lease retention independently. If another existing test already proves a boundary, identify that exact assertion/body and map it instead. This finding concerns the evidence contract; it does not assert a demonstrated runtime defect.

### OR-03: Native manifest command identity is recorded but not revalidated

Priority: evidence provenance correction. `tests/pro/run.mjs:77` records the complete Node test command, including reporter destinations and selected suite files. The final native validation (`scripts/qualification/final-receipts.mjs:1863`) checks suite/run/profile/time/source hashes, but never compares `manifest.command` with the expected runner command. Outer pipeline command validation proves that `tests/pro/run.mjs <suite>` was scheduled; it does not independently validate the linked manifest's recorded inner command.

Fix: derive the exact inner argument list from the frozen suite registry, selected evidence directory and executable, and compare the complete recorded command. Require the expected producer files in that run's frozen input map. Add negative tests for omitted suite files, foreign test files, changed reporter destinations and altered command flags. The trusted current runner constructs the correct command; this is an independent evidence-validation gap, not a demonstrated arbitrary-code execution issue.

### OR-04: Duplicate rejection differs between provisional and final validation

Priority: low; parity hardening. `matchAssertionRecords()` rejects duplicate `[file, name]` identities across the entire report. The final collector only rejects a duplicate when its identity belongs to the current obligation targets (`scripts/qualification/final-receipts.mjs:1575`). A duplicate passing non-target assertion is ignored there.

Fix: use a separate seen-identity set for every report before matching targets, and add a negative case with a duplicate non-target passing record. Normal `verify-pro` coverage generation already rejects this corruption, so this is not claimed as a bypass of that complete normal path.

## Verified positive controls and boundaries

- The inventory is strict data: 25 unique gate IDs, bounded obligation arrays, unique obligation IDs, frozen producer paths and scheduled prerequisite IDs. Its source-name test is an authoring check; runtime success comes from actual reporter records.
- The reporter records only test identity/outcome metadata, retains skip/todo status, bounds metadata/count and rejects paths outside the project. Exception bodies are excluded. Both unit and native runners install the actual reporter and reserve separate evidence files. Packed consumers legitimately use a file-level Node assertion: their script performs explicit assertions before successful exit; this is coarser coverage, not fabricated per-React assertions.
- Provisional matching rejects missing, duplicated, skipped, todo, failed and foreign observations for the reports it reads. Typed proof names are allowlisted and independently revalidated by the final collector; a path helper alone grants no proof.
- The final collector validates exact outer pipeline order/arguments/exit codes/timestamps, source snapshot binding, package/compiled hashes, image identities, native run windows, raw performance records and final review candidate bindings. Provisional coverage's weaker checks are not themselves reported as release acceptance bypasses where the final collector closes them.
- Release order places comparison/stress/skew before both complete soaks, and the terminal PostgreSQL interruption campaign after them. Final receipt collection follows that terminal campaign. No terminal retained debt is silently retired by this ordering.
- The package/image, fencing, observability, comparison/soak and independent-review typed paths point to concrete artifacts. The final collector checks underlying outcomes rather than trusting a generic command-success field. Review receipts remain required; this document cannot substitute for either review receipt.

## Executed verification

```sh
node --test tests/qualification/gate-coverage.test.mjs tests/qualification/assertion-reporter.test.mjs
```

Result: 5 tests passed, 0 failures/cancellations/skips/todo; reported duration 643.54625 ms. A read-only inventory/plan comparison confirmed exactly the four uncovered release step IDs listed in OR-01. These tests verify pure authoring/report matching; they do not execute the entire collector or prove native behavior.

No Docker, PostgreSQL, browser, fault, performance, soak, full check/build, dependency installation, publication or deployment command was run. No agents were spawned. Supporting native/legacy test bodies and final collector code were read statically. The review did not execute an end-to-end forged-evidence reproducer. Full semantic completeness of every canonical requirement is not certified by five pure tests or by assertion names.

## Exact reviewed inputs

These SHA-256 values were checked at the review checkpoint. The seven assigned tooling/inventory hashes also match the earlier captured checkpoint; parallel edits outside these inputs are not covered. Final collector and supporting tests were included to avoid treating provisional validation as final acceptance.

| Input                                                | SHA-256                                                            |
| ---------------------------------------------------- | ------------------------------------------------------------------ |
| `ops/ci/gate-obligations.json`                       | `199e5d03ab06d53fb4c106f46763a5ef257872167f1393ce07ac7ebf68a71c18` |
| `scripts/qualification/assertion-reporter.mjs`       | `c77c170d31904b9f4536a9200da3df097e78649a852bef8e8d721272af9ee5da` |
| `scripts/qualification/assertion-tests.mjs`          | `78c3a71d53b2cd226a5079a6e1ee12c56d6f1920eadd7dfc2ee8a39966605e98` |
| `scripts/qualification/gate-coverage.mjs`            | `cb8dd7c03331247eacec8f0aecfa73b545fb9f1a74c0b970905834285539ce9d` |
| `scripts/qualification/plan.mjs`                     | `564809c5afc69ee7b35bf7cf0bf256bc043eb56cde6cee6dc0746e2f024754af` |
| `tests/pro/run.mjs`                                  | `2d06af5ac5fe9c104fd9f369ce9a3f22f88d957520207e88a69f4adba34f8b19` |
| `scripts/verify-pro.mjs`                             | `d7cb31297c8eb377b6cf8350b6857c94e1402224050992b1c536a2104b76c2e4` |
| `scripts/qualification/final-receipts.mjs`           | `c9aaecbe8f56dc705085b5882619ca431ab531a9c866c5f02df94625d371ec4c` |
| `tests/qualification/gate-coverage.test.mjs`         | `06ce0d8fc07bc4ddd3368e46b84bad8e428c939f7c3fa409e90277bbe3a78669` |
| `tests/qualification/assertion-reporter.test.mjs`    | `c33a466a9a35eba59b293ad4d1ed5d14934df96ba0d2091ef8d60ad9327d5ad6` |
| `docs/PQE-PRO-Implementation-Plan.md`                | `5db12cfe098103ab8b5559dc0ef23156344e116bca66628dec5b75339b7caba5` |
| `docs/Progressive-Query-Engine-Production-Design.md` | `87ccf2660fad9abf68f8d4c21d324fb3643f1c7821a1351e039bdb255ce7d7be` |

Parent action: retain the verified OR-01 correction, resolve OR-02, tighten OR-03, and align OR-04 before freezing final qualification inputs. Preserve this checkpoint review as historical evidence if the reviewed files change. No gate is marked passed by this review.

## Follow-up: OR-01 correction independently verified

The parent added ten actual node-test obligations: five for `release-distributed` (two PG mass-cancellation assertions, lost-acknowledgement/partition, destructive cutoff and coordinator/worker recovery), two for `release-metrics`, one for `release-feature-containment` and two for `release-backpressure`. The inventory now contains 25 gates and 179 entries. A read-only comparison with the release plan found zero native-/release-/units/packed-consumer steps lacking node-test obligations.

The source assertion-name check now also requires every planned native-/release- step and units/packed-consumers to have node-test coverage. All ten added names are checked against actual source declarations by the existing AST check; the five distributed assertions match the frozen suite registry's constituent files. The existing matcher rejects absent, duplicate, skipped, todo, failed and foreign reports. Because all four previously uncovered step IDs now participate in obligation-derived report validation, OR-01's concrete four-suite omission is corrected at this checkpoint. Future new unbound steps fail the new authoring invariant. This does not claim exhaustive semantic completeness of future tests within an already-covered step.

Repeated exactly:

```sh
node --test tests/qualification/gate-coverage.test.mjs tests/qualification/assertion-reporter.test.mjs
```

Result: 5 passed, 0 failures/cancellations/skips/todo; reported duration 588.916458 ms. The corrected hashes below were unchanged after the focused tests. No native or full collector execution was performed. Parent-reported PG17 image smoke evidence was not independently inspected here and is not used to close this finding.

| Corrected input                              | SHA-256                                                            |
| -------------------------------------------- | ------------------------------------------------------------------ |
| `ops/ci/gate-obligations.json`               | `daa7c8e1e64ef72a3216976a0f4d86cbfd9e1e09dd252c9fbb7fcb667e662061` |
| `tests/qualification/gate-coverage.test.mjs` | `27e1ee5e9a4a5504c642411540169125a5b8557c81ced8408b1c04d17a15c856` |

The final collector and provisional coverage generator retain their original hashes in the table above. OR-02, OR-03 and OR-04 remain open in this bounded review; no parent correction for those findings was supplied for verification. The original OR-01 discovery and its original input hashes remain preserved above as historical evidence. This follow-up still changes only this review document and grants no RC acceptance.
