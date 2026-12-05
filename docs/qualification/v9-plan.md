# v9 plan

The working plan for the successor freeze v9. It is rewritten in place as work progresses; the decisions behind it are in [decisions.md](decisions.md), and the issues it draws on are in [divergences-v8.md](divergences-v8.md).

## Order

1. The complete qualification of freeze v8 runs first (owner decision of 5 December 2026). v9 work never touches the v8 tree.
2. v9 work happens in a separate git worktree on branch `rc12-v9` (created from `rc12-v8` at `74c4321`; on the reference host at `/Users/Vacho_Aivazov/Documents/pqe-v9`). Work there stops during measured stages of the v8 run.
3. After the v8 run: finish v9, static checks, the agreed tests, freeze v9, one review, rehearsal and one complete start, each with the owner's word.

## Batch 1: implemented, Long suites pending

Items where the specification is right and no owner decision is needed ([divergences-v8.md](divergences-v8.md), section 3):

| Item         | Change                                                                                     | Status |
| ------------ | ------------------------------------------------------------------------------------------ | ------ |
| G2-19        | Explicit tenant predicate in every packaged Catalog and Work Items statement               | done   |
| G1-04        | Execution-admission expiry answers 503 `OVERLOADED`; preparation deadline answers 504      | done   |
| G1-21        | Over-deep or over-large request bodies answer 400, never 500                               | done   |
| G3-01/23/03  | Truncated stream and mid-body network failure become an interruption, not a protocol error | done   |
| G2-01, G2-12 | `pageSize` bound in the cursor of both registered queries                                  | done   |
| G2-02        | Missing reviews row for an accessible product is `INVALID_RESULT`                          | done   |
| G2-05        | Delivery without `deliveryContextId` is 400 with no authorizer call                        | done   |
| G2-09, G2-17 | Inconsistent `has_next` becomes `INVALID_ROOT_RESULT`                                      | done   |

Commit `11de493` on `rc12-v9`, pushed. Static checks pass (Prettier, ESLint, all four type programs, architecture check) and 110 of 110 fast tests in the changed and affected files. `test:qualification` in the worktree: 1,046 pass, 8 fail only because git-ignored evidence files exist in the main checkout and not in the worktree. New tests: `tests/pro-registered-queries.test.ts`, `tests/pro-request-body.test.ts`, three cases in `tests/pro-preparation-deadline-code.test.ts`, the rewritten interruption cases in `tests/pro-browser-store.test.ts`; database cases added to `tests/pro/domains.test.ts` and `tests/pro/catalog-pagination.ts` are written but not run.

Notes from the implementation:

- The interruption is signalled by a new exported `TransportInterruption`; a custom transport must throw it for a failed read. `fetchTransport` now marks an errored stream as ended so `close()` does not cancel it.
- The tenant-predicate database test does not loosen row-level security (the suggested `USING (true)` fixture would broaden privileges); it runs read-only inside `BEGIN READ ONLY … ROLLBACK`.
- Any failure of the plain-JSON structure check now answers 400 `INVALID_REQUEST`, including forbidden keys and non-plain values from a host reader.
- The comparison transport still reports `PROTOCOL_ERROR` for end of stream during the root phase; it belongs with G3-05.
- The divergence lists on `docs/domains/catalog.md`, `work-items.md` and the protocol and client pages describe the v8 behaviour; update them when v9 is frozen.

## Batch 2: decided by the owner on 5 December 2026, implemented, Long suites pending

| Item                            | Decision                                                                                                                                                             | Consequence                                                                       |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| G1-05                           | Separate preparation class below root at the source gate, with its own bound                                                                                         | Rerun stress, skew and comparison stages                                          |
| G1-14                           | `statement_timeout` is the remaining budget minus the cleanup reserve; refuse to start when nothing is left                                                          | Rerun deadline and native PostgreSQL stages                                       |
| G1-19, G3-04, G4-30             | Add `X-PQE-Protocol-Version: 1`, `charset=utf-8`, `Cache-Control: private, no-store, no-transform`; rename `X-Request-Id` to `x-pqe-request-id` in the specification | SDK unchanged: `fetchTransport` does not require the version header (not decided) |
| Lab legacy (section 4, item 21) | Fence the lab code off from the library build and remove the hard-coded host path now; delete it later                                                               | Rename clashing types and identifiers                                             |

Commit `514c7f5` on `rc12-v9`, pushed. Static checks, `check:spec` and all 1,208 fast tests pass; `test:qualification` in the worktree has only the 8 known evidence-file failures. Choices made in the implementation:

- G1-05: `preparationCapacity` defaults to capacity minus root reserve (4 of 6 on the reference PostgreSQL source); no pool, capacity, queue or deadline changed.
- G1-14: a separate `cleanupReserveMs` (default 50 ms, 1 to 200) instead of `cleanupMs`, which at 1,000 ms would refuse every query against the 700 ms root budget.
- Lab fence: guard moved to `scripts/library-graph.mjs`; the lab `TaskContext` renamed `LabTaskContext`; the reference checkout is recognised by a `candidate-*` set root under `.runtime` instead of a hard-coded path.

Decided by the owner on 5 December ("Да, дедлайн"): a business statement that ends with SQLSTATE 57014 without a CancelRequest from the adapter is now reported with the task's deadline outcome instead of `UPSTREAM_ERROR`, so that the new reserve does not turn timeouts into upstream errors. This is an outcome-classification change, now approved.

Hard-coded host paths remain outside this batch: `scripts/qualification/m5-profile-seal.mjs`, `scripts/qualification/docker-host.mjs`, `ops/ci/runner-contract.json`, `tests/qualification/m5-reference-host.test.mjs`.

## Batch 3: implemented, Long suites pending

Commit `7fccbb7` on `rc12-v9`, pushed. Of the 37 section 3 items left after batches 1 and 2, 29 are done, 2 partly and 6 skipped; the section 5 specification corrections are done except G1-09 and G4-04, which hang on open owner decisions. `npm run check`, `check:spec` and all 1,251 fast tests pass; `test:qualification` has only the 8 known worktree evidence failures.

Choices to confirm or revisit:

- Unknown route answers 404 `QUERY_NOT_FOUND` (closest existing code); drain answers 503 `OVERLOADED`. A dedicated `NOT_FOUND` code is still an open decision.
- `scripts/dev.mjs` refuses while another session holds the run lock but does not take it, because `test:e2e` and `benchmark` start the dev server before taking the lock themselves.
- `GENERATION_TRANSITION_REJECTED` keeps its classification as `GENERATION_FENCED`; changing it is an outcome-classification decision.

Skipped: G2-20 (changes the stand's fixture schema, needs re-provisioning), G1-07 (changes a telemetry reason, belongs with owner decision 13), G1-22/G1-29 (timers that measured stages depend on), and the native-only refusal-code tests (`SOURCE_SETTLEMENT_UNCONFIRMED`, `UNTRUSTED_PROVIDER_FENCE`, `PROVIDER_OPERATIONS_REMAIN_CHARGED`).

Long suites this batch needs later: `test:pro http`, `domains`, provider and coordination native suites, `test:postgres`, `test:resilience`, `test:soak:smoke`, `test:fleet`, `benchmark`, `test:e2e`, packed consumers, an image rebuild, and the provider stress and skew stages.

## Still open

The other owner questions in [divergences-v8.md](divergences-v8.md), section 4, have recommendations but no decision yet. The specification corrections in section 5 go into the same freeze. Items in section 3 not listed above follow batch 1.

## Not yet run

Long suites the v9 changes will need: native PostgreSQL (`test:pro` native suites and `test:postgres`), the browser suites, the packed consumers, and the performance stages affected by G1-05 and G1-14. They run only in an agreed testing stage after the v8 run.
