# Preliminary static PostgreSQL cancellation correction review

Date: 27 October 2026, Asia/Tbilisi. Before: source `3aba74cff9ee1c2811391fabf9ed7257eb7cdef0f8cf78f760b45dd8186976d5`. Supplied after manifest: `5b3ea2f823ab672fe189e0357b7b00f0539f3fd73096219cd224fbce6ae37e2c`, 603 inputs.

L1's source-ordering defect is **closed in this supplied correction by static inspection**, supported by the parent's five-case before/after controlled regression. No new source blocker was established in the two-file delta. This does not establish the cause of the retained PG18 smoke failure, qualify native CancelRequest delivery or clear any old debt. The overall candidate review remains preliminary and no selected receipt was updated.

## Exact reviewed delta

The ordered after-manifest file map recomputes to the supplied digest. Manifest comparison with source 3aba shows 601 unchanged inputs, one modified source and one added test, with no removal. Complete source diff and complete new test were read from `docs/evidence/pro/2026-10-27-postgres-control-cancel-correction/review-delta/source/`. Both supplied file hashes match the after manifest:

- `src/execution/infrastructure/postgres/source.ts`: `8973807574e6c5b2743a67b7dc17929abaf1cb558dd8b17b07e9693cf5f328e9`.
- `tests/pro-postgres-cancellation.test.ts`: `7219f3b69693218b486337f3a8ea20b6deb8a9fd207568c102cd48b5d7aa92ff`.

No broad source/image checksum sweep was performed. Other source-3aba code, including AuthorityClient acquired deadlines, is unchanged in this supplied manifest. Later live changes and the forthcoming native held-rollback assertion revision were not inspected or included.

## L1: identity and setup cancellation

At corrected `source.ts:307`, CancelRequest creation now requires `businessActive` in addition to the client, BackendKeyData and absence of an existing cancel owner. The flag is false through pool acquisition, identity discovery, acquired bookkeeping, BEGIN and settings. Cancellation intent still sets `cancelled`; it is not discarded. Full identity can therefore be captured without this path cancelling its own identity SELECT.

The original expiry/stop check after acquired bookkeeping remains. A further stop check at lines 396–398 follows settings, covering explicit operation cancellation even if a signal check alone would not observe that flag. No business statement is dispatched through that stopped setup path. Business counters and `businessActive = true` follow the stop checks, and the flag is cleared in a finally around the original row-query promise, covering both normal and rejected SQL completion.

## Late cancel and rollback ordering

The cancel callback rechecks `businessActive` at lines 312–315 after physical cancel-intent admission. If the original SQL has ended during that wait, the owned control operation settles without dispatching a new CancelRequest. This prevents a newly admitted late cancel from being directed at a subsequent control statement.

On the successful-row path, lines 408–411 await the original cancel promise before sending ROLLBACK. The error/cleanup path retains its existing equivalent wait at line 418. Because the business flag has already been cleared, later cancel callbacks cannot create a new owner after this wait is selected. The same original promise remains observed; no race winner substitutes for physical cleanup.

Waiting for transport/control settlement is program-order protection, not proof that PostgreSQL has physically settled SQL or consumed a signal. Cancelled, forced, failed and uncertain clients are still destroyed. The exact metadata-based independent absence probe remains at line 431, and cancel debt still forces retained debt at lines 433–434. Original timers/listeners/active counters remain owned through finally. No timeout, source capacity, role, SQL variant, authority lock, business retry, pool reuse policy, cutoff or elapsed-time debt release was introduced.

## What the regression establishes

The supplied regression receipt binds the identical test hash to the old immutable source and corrected source with no drift. Its old run exits one; the log has one pass, three failures and one timeout/cancellation. The corrected run exits zero with all five cases passing. These are inspected parent-run records; no test was executed by this reviewer.

The tests execute the real PostgresSource class, but use owned controlled pg clients/Pool.connect/query doubles, fake authenticated TLS objects, injectable latches/clocks, and a matching mocked positive-absence result. They exercise cancellation during connect, metadata and settings, explicit cancellation during settings, and delayed cancel-intent admission after the original query has ended. They meaningfully check no business query in cancelled setup, captured identity, destroyed-client/probe path, zero pending timers and no late CancelRequest/early ROLLBACK under that ordering.

They are not native database/RLS/driver-wire or positive remote-settlement qualification. All corrected cases assert zero actual cancel sends, so an already-sent CancelRequest's EOF/error and backend interrupt delivery are not exercised by these cases. The TLS cancel sender itself is not stubbed in the supplied test; the failed old-adapter cleanup releases the deferred cancel admission. Without separate socket instrumentation, this review does not adopt a blanket independently verified zero-socket trace for every failed old cleanup path. This limitation does not negate the demonstrated source-ordering regression.

The parent subsequently reports full quality/unit/qualification/spec/build success and real native PG17/PG18 conformance/race passes. The held-ROLLBACK native assertion was also changed from the obsolete expected one cancel to strict zero; that third-file change is not in the reviewed two-file manifest and needs its separately supplied exact delta before whole-candidate binding. No native pass or original PG18 cause is independently established here.

## Separate forthcoming ownership change

The proposed acquired-registration bookkeeping window is not present in this correction and is not declared fixed. Its future review must distinguish beginning a new grant from registering identity for an existing owned receipt; retain the original task deadline/signal checks before every business dispatch; keep the bookkeeping, original cleanup cutoff and all control work bounded; preserve epoch/generation/budget/identity checks; and retain failed/uncertain acknowledgement ownership. HTTP, PostgreSQL and physical-control acquired wrappers must retain their post-bookkeeping expiry checks. A logical expiry must not silently discard positive identity, and extending bookkeeping must not extend business permission.

## Disposition and method

L1 remains accurately open in the historical source-3aba report and is closed for the corrected source-ordering path here. Native fault/real transport qualification, the separately changed native assertion, the forthcoming acquired bookkeeping implementation, final whole source and actual rebuilt package/images remain separate outstanding work. All old unidentified reservations, including the failed PG18 orphan, remain charged; no retrospective release follows from this correction or a backend-absence observation.

Only ordinary local file/diff/JSON/SHA-256 reads and new English review-output writes were used. No project code, tests, scripts, compiler/build, scanner, Docker, PostgreSQL, browser, network, workload, fault, migration or install was run. No maintained input, private runtime credential, ledger/debt, parent evidence, historical review or selected receipt was modified.
