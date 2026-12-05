# v9 plan

The working plan for the successor freeze v9. It is rewritten in place as work progresses; the decisions behind it are in [decisions.md](decisions.md), and the issues it draws on are in [divergences-v8.md](divergences-v8.md).

## Order

1. The complete qualification of freeze v8 runs first (owner decision of 5 December 2026). v9 work never touches the v8 tree.
2. v9 work happens in a separate git worktree on branch `rc12-v9` (created from `rc12-v8` at `74c4321`; on the reference host at `/Users/Vacho_Aivazov/Documents/pqe-v9`). Work there stops during measured stages of the v8 run.
3. After the v8 run: finish v9, static checks, the agreed tests, freeze v9, one review, rehearsal and one complete start, each with the owner's word.

## Batch 1: in progress

Items where the specification is right and no owner decision is needed ([divergences-v8.md](divergences-v8.md), section 3):

| Item         | Change                                                                                     | Status      |
| ------------ | ------------------------------------------------------------------------------------------ | ----------- |
| G2-19        | Explicit tenant predicate in every packaged Catalog and Work Items statement               | in progress |
| G1-04        | Execution-admission expiry answers 503 `OVERLOADED`; preparation deadline answers 504      | in progress |
| G1-21        | Over-deep or over-large request bodies answer 400, never 500                               | in progress |
| G3-01/23/03  | Truncated stream and mid-body network failure become an interruption, not a protocol error | in progress |
| G2-01, G2-12 | `pageSize` bound in the cursor of both registered queries                                  | in progress |
| G2-02        | Missing reviews row for an accessible product is `INVALID_RESULT`                          | in progress |
| G2-05        | Delivery without `deliveryContextId` is 400 with no authorizer call                        | in progress |
| G2-09, G2-17 | Inconsistent `has_next` becomes `INVALID_ROOT_RESULT`                                      | in progress |

## Batch 2: decided by the owner on 5 December 2026

| Item                            | Decision                                                                                                                                                             | Consequence                                    |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| G1-05                           | Separate preparation class below root at the source gate, with its own bound                                                                                         | Rerun stress, skew and comparison stages       |
| G1-14                           | `statement_timeout` is the remaining budget minus the cleanup reserve; refuse to start when nothing is left                                                          | Rerun deadline and native PostgreSQL stages    |
| G1-19, G3-04, G4-30             | Add `X-PQE-Protocol-Version: 1`, `charset=utf-8`, `Cache-Control: private, no-store, no-transform`; rename `X-Request-Id` to `x-pqe-request-id` in the specification | Older servers become incompatible with the SDK |
| Lab legacy (section 4, item 21) | Fence the lab code off from the library build and remove the hard-coded host path now; delete it later                                                               | Rename clashing types and identifiers          |

## Still open

The other owner questions in [divergences-v8.md](divergences-v8.md), section 4, have recommendations but no decision yet. The specification corrections in section 5 go into the same freeze. Items in section 3 not listed above follow batch 1.

## Not yet run

Long suites the v9 changes will need: native PostgreSQL (`test:pro` native suites and `test:postgres`), the browser suites, the packed consumers, and the performance stages affected by G1-05 and G1-14. They run only in an agreed testing stage after the v8 run.
