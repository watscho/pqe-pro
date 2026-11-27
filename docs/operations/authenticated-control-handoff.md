# Authenticated control-operation batching handoff

Date: 2026-10-27. Status: implementation and pure regression passed; native qualification, full integration and measurement remain parent-owned.

## Change and fixed boundaries

`SharedControlStore` has an optional explicit `dispatchAuthenticatedOperation` port for begin/acquired/settle. `CoordinationService` invokes it once when available. It never retries through fallback after that invocation, including rejection or unknown failure. Stores without the port retain their previous authenticate-then-operation path. Boot and lookup always retain the existing separate authentication path.

`PostgresCoordinationStore` validates the credential and command at its boundary and hashes the credential once. The expected digest is passed only to private helpers. Public owner-side begin/acquired/settle signatures remain unchanged and select the owner path internally. Missing, null or malformed credentials supplied to the authenticated method cannot select that path. No DTO/result/authentication cache or public bypass flag was added.

The first operation statement now checks generation credential/state through a materialized CTE before the authority-row locking CTE can produce rows. Invalid, foreign, retired or fenced credentials therefore reject as `AuthorityError(not_started, GENERATION_FENCED)` before epoch/replay handling. A valid operation retains authority SHARE and generation UPDATE locks in the existing order.

The separately awaited second statement still obtains a fresh READ COMMITTED snapshot after any generation-lock wait. It now rechecks credential and generation revocation/state before the previous-outcome/hash-conflict cases. This prevents an old pre-wait credential snapshot from authorizing a cached replay after revocation. Owner replay after retirement remains valid; authenticated retired workers are rejected. Ordered budget locks, active-operation counts, mutation/resource/counter RETURNING dependencies and atomic outcome insertion remain in place.

Credential and digest are not included in `commandHash`, wire body, outcome or public diagnostics. They appear only in trusted parameter bindings and bounded private local variables. The result contains only the existing receipt or committed acknowledgement.

Both owner and authenticated paths use the same four fixed prepared names/texts with a v2 suffix: `pqe_control_operation_lock_v2` and `pqe_control_operation_{begin,acquired,settle}_v2`. The owner path supplies a private SQL NULL parameter; the authenticated path supplies the validated server-computed digest. Alternating those calls cannot replace a prepared name's SQL text. There is no request-derived statement name or unbounded prepared-statement namespace.

## Parameter layout for review

The lock statement binds generation, authority owner, authority epoch and expected credential digest (NULL only for the internal owner path).

The mutation statements share this prefix: generation, command ID, unchanged command hash, epoch, public outcome JSON, expected credential digest. Their remaining parameters are:

| Operation | Remaining parameters                                                                                  |
| --------- | ----------------------------------------------------------------------------------------------------- |
| begin     | operation ID, source ID, intent JSON, unchanged per-source maximum                                    |
| acquired  | operation ID, source ID, identity JSON, target server/provider ID, identity generation, resource hash |
| settle    | operation ID, source ID, settlement state, unknown-remote-outcome count                               |

No SQL interpolation contains a credential or other request value. Existing private fixed SQL fragments select the operation variant.

## Static I/O accounting

Successful optimized operations use one pool checkout and four SQL calls: BEGIN, credential/authority/generation lock statement, fresh mutation/outcome statement, COMMIT. Three durable RPCs therefore require 12 rather than 15 SQL round trips per PostgreSQL business operation. Fallback stores keep the old accounting. Two physical control connections, all deadlines/limits, COMMIT/rollback uncertainty handling, source ownership and fail-closed debt remain unchanged.

This is static cost reduction. It is not a measured throughput result or proof that this extra checkout/query uniquely caused the failed nominal-load campaign. The parent-owned quiet-route baseline remains separate evidence.

## Regression scope

`tests/pro-authenticated-control.test.ts` passes 11 pure tests. Application-port tests prove single optimized dispatch, fallback behavior, boot/lookup authentication and no fallback replay after an unknown failure. Tests of the actual store with mocked pool/query transport prove four-statement/one-checkout structure, equal prepared text across alternating paths, no credential material in results, malformed/missing/wrong-credential rejection, credential-versus-stale-epoch ordering, retired/fenced rejection versus owner replay, fresh post-lock lifecycle rejection and preserved uncertain-COMMIT readiness fencing. These tests execute the actual application/store code but do not execute PostgreSQL SQL or establish native lock semantics.

The existing guarded `tests/pro/coordination.test.ts` has additional authored native assertions, not executed by this contributor:

- Test generation credentials now have real matching SHA-256 token hashes. Invalid and foreign credentials reject all three commands, leave no command outcome and win over a stale epoch; valid stale-epoch calls still reject stale.
- One valid authenticated begin/acquired/settle cycle reuses the positively known idle source client after earlier operations settle. It adds exactly one counter/operation and no duplicate resource, then settles before source-client closure.
- Invalid credentials are tested while the exact owned authority row is locked; they must not wait for that row and return a different timeout/epoch error.
- A matching replay is started while an owned generation credential change is uncommitted and holding its row lock. Activity is independently witnessed; after commit, the second snapshot must reject the revoked credential. The fixture restores only that exact generation's original hash using the exact expected revoked value, with no reset or reservation release.
- Matching authenticated replay remains valid while draining. Authenticated retired-worker replay rejects before stale epoch while owner replay still succeeds. Existing concurrent capacity, duplicate-body, resource and independent retirement assertions remain.

No historical ledger or debt is modified by this contribution. The revocation fixture changes exist only as authored native test code awaiting parent review/execution.

## Executed checks and next owner

- Pinned file-scoped Prettier passed on the changed implementation and test files.
- `node node_modules/eslint/bin/eslint.js src/execution/application/coordination-service.ts src/execution/infrastructure/coordination/postgres-store.ts tests/pro-authenticated-control.test.ts tests/pro/coordination.test.ts --max-warnings 0` passed without warnings.
- `node --test --test-concurrency=1 tests/pro-authenticated-control.test.ts`: 11/11 passed.

No full typecheck/quality run, build, native suite, Docker/DB/profile workload or network request was performed. Parent qualification must review the exact v2 SQL/parameter positions, run the authored native cases and existing lost-ack/COMMIT/capacity/fault suites, then complete quality/build/package/security/source binding before measurement. Any existing diagnostic that asserts v1 prepared names must be reviewed for this explicit v2 version change rather than silently broadening its cache bounds.

Changed files: `src/execution/application/coordination-service.ts`, `src/execution/infrastructure/coordination/postgres-store.ts`, `tests/pro-authenticated-control.test.ts`, `tests/pro/coordination.test.ts` and this handoff. Ownership returns to the parent at handoff.
