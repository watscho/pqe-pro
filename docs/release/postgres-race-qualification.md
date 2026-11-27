# PostgreSQL adapter race qualification authoring handoff

Date: 27 October 2026 (Asia/Tbilisi). Status: authored and statically checked; native execution is queued to the parent. This document does not close OR-02 or PRO-07/08. Only this document and `tests/pro/postgres-races.test.ts` were added by this task. No production adapter, registry, inventory, deadline or fault helper was changed.

## Tests to register

The new module declares three independent tests for each `profile` in `pg17` and `pg18`:

1. `${profile}: late cancelled pool acquisition acknowledges identity without a second business statement`
2. `${profile}: cancellation after remote rollback never reaches the following tenant connection`
3. `${profile}: broken rollback transport retains the original rejection until exact backend settlement`

Parent integration: add the file to the appropriate native suite registry and map all six actual names to PRO-07/08 node-test obligations. Adjust the inventory count invariant accordingly. Run the guarded native suite serially with its normal `PQE_EVIDENCE_DIR` and explicit candidate qualification set. Do not run this file directly or while another physical-environment suite owns the shared lock. Recheck source hashes before the frozen release.

## Deterministic ordering and assertions

The fixture uses the actual PRO `PostgresSource`, capacity one, the pinned `BoundedPostgresClient`, verified TLS, the existing project-owned PG17/18 profiles and independent owner-role observations. The reader remains SELECT-only. Startup verifies the owned server marker, exact PostgreSQL major, driver, direct protocol and forced RLS. A read-only scoped count reports its actual PID and transaction-local tenant; the four-tenant dataset remains the existing 25,000-per-tenant fixture.

Late acquisition: the first request holds its real checked-out session in its `SourceContext.acquired` acknowledgement. A second request is started only after the first identity is independently visible. The test positively observes pool waiting count one, aborts the second, then releases the first. The late client must still acknowledge the exact original PID/start and remain owned through cleanup. Only the first business statement may execute. The cancelled second operation must reject and physically settle; the shared client must be destroyed, pool total must be zero, and the original PID/start must independently disappear. A timer is not used to infer acquisition order.

Cancel/completion boundary: a test-only query wrapper forwards the real `ROLLBACK` and holds only the acknowledgement after the original promise fulfilled. The independent observer must see that exact backend idle with no transaction while the source operation remains active. Cancellation then arrives before the adapter receives rollback completion. The latch is released; the original operation must reject as cancelled and physically settle, its socket must close and PID/start must disappear. A following tenant-2 request must complete with tenant-2 scope and a new PID, with exactly one cancellation and two business calls overall.

Broken rollback: the wrapper forwards the original `ROLLBACK`, then immediately destroys only that session's verified TLS socket before the original promise settles. It records and rethrows the original rejection, rather than replacing it with a manufactured success. The adapter result must reject, retain ownership through settlement observation, destroy the unusable client and report no unexplained debt. The independent observer confirms exact PID/start absence. A following tenant-2 operation must use a different PID and physically settle.

## Fault scope and ownership

The wrapper applies only to the owned operation's first `ROLLBACK`, after `SourceContext.acquired` recorded its identity. It checks the exact generation, server UUID, database, reader role, application name, direct client PID, loopback host/port and authorized TLS socket/remote endpoint. Independent SQL observations bind backend PID/start, application name, database, reader role, cluster marker and verified TLS. Other query overloads, Query instances, sessions and statements are forwarded unchanged with the original receiver and arguments. No cancel key, credentials or raw SQL parameter values enter evidence.

The prototype's exact original descriptor is restored after all owned work settles, including assertion failures. A foreign replacement is rejected and never overwritten. Each operation retains its original result and settlement promises with immediate rejection observation. Both original and forwarded rollback promises are retained. Every latch has a bounded wait and an idempotent release registered for teardown; observer polling uses positive query/pool observations and event-loop turns, without random sleeps. Task limits remain 1,500 ms, cleanup 1,000 ms, pool acquisition 250 ms; the adapter's own 500 ms settlement observation remains unchanged. Test latch/observation waits are bounded at 750 ms and do not extend adapter deadlines.

Teardown releases all latches, aborts remaining owned operations, observes original promises, restores hooks, checks active/cancel/debt/control counts, closes the source, independently verifies zero generation business/probe backends and transactions, then closes the observer. Cleanup failures accumulate and fail the test; retained uncertainty is not cleared. Each scenario writes an exclusive, credential-free `${profile}-postgres-race-${scenario}.json` under the native runner's canonical evidence directory, including actual controls, identities, source snapshot, final backend observation and failure count. Failed proofs fail rather than relaxing timing or assertions.

## Executed static checks

- File-scoped Prettier formatting and check.
- `node_modules/.bin/eslint tests/pro/postgres-races.test.ts --max-warnings=0`.
- Strict TypeScript API check rooted only at this new file with options parsed from `tsconfig.json` and Node types enabled. Imported dependencies were checked; no runtime module was imported or executed.

All final static checks passed. Initial static diagnostics concerned the latch's void type argument and narrowed reflected-function capture; both were corrected without suppressions or compiler/lint exceptions.

No native test, Docker command, database connection, browser/fault run, full check/build or dependency installation was executed in this task. The module has not yet proved actual runtime behavior. Native results, exact server versions, observer/cancel timing and failure evidence must be inspected before closing OR-02. The authority port here records physical control intent/acquisition/settlement locally; this is adapter qualification, not distributed coordinator or final-image qualification.
