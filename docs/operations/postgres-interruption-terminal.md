# Terminal PostgreSQL interruption qualification

## Decision and authoring scope

The parent explicitly selected the LAST-only expected-fail-closed campaign described in `postgres-interruption.md`. This checkpoint completes the previously partial watchdog draft with `tests/pro/postgres-interruption.test.ts` and this handoff. The older design remains historical and is not execution evidence. Only those two files and `tests/pro/postgres-restore-watchdog.mjs` were edited in this task. No fault was executed.

The test runs PG17 followed by PG18, serially and fail-fast, against the existing `candidate-20261026` physical source containers. It intends a 3000 ms outage using **SIGINT to the exact PostgreSQL PID1**, followed by starting that same container. No source SIGKILL fallback, Docker stop timeout escalation, bootstrap, schema migration, reset, reseed, arbitrary DSN, network fault or volume mutation is present. Control/provider/legacy/historical/foreign containers are never source-fault targets.

## Preconditions and immutable target

The entry point requires explicit `PQE_PRO_QUALIFICATION_SET=candidate-20261026`, the project realpath, a parent-created evidence directory below `docs/evidence/pro/`, a matching UUID manifest with suite `postgres-interruption-terminal`, and the shared lock target `pro-postgres-interruption-terminal`. The normal runner freezes source bytes and holds that lock. Do not invoke this file directly or fabricate a lock/manifest to bypass scheduling.

The independent watchdog rejects ambient remote Docker overrides through the existing guarded profile reader. Its binding covers the local Unix-socket Docker context, daemon ID, immutable container ID, pinned image reference and resolved image ID, project/profile/server UUID/qualification-set labels, exact two named volume mounts and read/write flags, exact loopback port/database, restart policy `no`, PostgreSQL command and `SIGINT` stop signal. Candidate PG17 is 56532, PG18 is 57532; source database is `pqe_pro_source`. Profile and identity guards run before mutation and again before restoration. No profile `up` helper is called.

The pinned driver is pg 8.23.1. Verified TLS diagnostics positively inspect source marker, database, actual server version, encryption, transaction read-only mode, reader identity and non-superuser/non-bypass attributes. Initial public binding/postmaster evidence is written once with `wx`; no credentials or complete inspect/configuration dumps are persisted. The recovery path requires those same binding bytes and never invents another cluster identity.

## SQL and committed-intent witness

One compiled worker receives a real Work Items root-plus-four-groups request through its normal HTTPS boundary. The source owner holds only `work_items.enrichment` in the existing bounded lock-witness pattern. The test independently observes two actual reader SQL statements, exact PID/backend-start tuples and the generation application name. A separate read-only control observer verifies each matching acquired operation is durably `running` with the exact source identity before the fault request.

After final Docker identity/PID1 checks, the watchdog independently opens verified TLS as the reader and rechecks those same two active lock-waiting SQL tuples immediately before sending SIGINT. Vanished/mismatched witnesses abort without signalling. The original 200 ms lock timeout, request/source deadlines, concurrency, schemas and assertions are not expanded. This short witness window can make native preflight fail on a slow host; such a result remains failed evidence and is not replaced by a sleep or relaxed deadline.

The independent helper acknowledges its binding before arming. The parent obtains an armed acknowledgement before creating the lock/request witness. The original HTTP promise is immediately observed with `Promise.allSettled`; neither branch retries/replays business work. A completed aggregate must validate and must not report full success. Transport rejection/interruption is recorded separately.

## Independent restoration ownership

The detached helper owns IPC, diagnostics, command bounds, bounded JSONL records and its own timers. Its safety restore starts 8000 ms after arm and must positively confirm restoration by the 12000 ms cutoff. Those timers survive test-process/IPC loss. Normal owner restoration begins after the nominal 3000 ms scheduling interval; measured scheduling delay is evidence, not physical-settlement proof.

Every Docker command has at most 1000 ms bounded execution, capped by the remaining restore deadline. Restore coalesces parent/watchdog requests, revalidates the original offline binding before starting, and handles a container that finishes shutting down after an initial running observation. It starts only the same existing container. Positive verified-TLS source identity and a changed postmaster timestamp are required after an acknowledged signal. Heartbeat expiry, elapsed time or backend absence alone releases nothing.

On an assertion or RPC failure, the owner's `finally` still attempts restoration. If the original helper is unavailable, a fresh **restore-only** helper validates the write-once original binding and can start that same container. It has no interruption capability. It may positively observe an untouched original postmaster when the primary failed before signal; this is preservation, not a successful fault. Any primary watchdog/restoration failure remains a hard campaign failure even if fallback later restores the source. A second unconfirmed restoration is also a hard failure requiring owner investigation; no safe system can guarantee restart while its Docker daemon or original storage is unavailable.

Helper completion requires a restoration acknowledgement, completed file-log writes, finished acknowledgement and observed successful exit. A failed helper is never counted as clean teardown. Restoration completes before worker fencing/fixture teardown, so a later filesystem-fsync or fencing-journal stall cannot strand the intentionally stopped source. The existing journal's filesystem durability operations have no newly invented deadline; the overall test timeout is not a physical-release proof.

## Outcome classification and retained debt

The restored source is inspected without issuing new business requests. Worker private resource metrics and the actual readiness HTTP status are recorded. Unknown intents, source debt or quarantine require readiness 503. Known-settlement cases may independently remain unready for another reason; the test records their actual status rather than fabricating readiness recovery.

| Outcome                                                            | Required assertions                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Any unsettled operation lacks a resource identity                  | Trusted application fencing/retirement must refuse with `UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED`; normal fixture close must refuse with `APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED`. The independent control observer stays open through close and proves exact unknown operation rows unchanged, orphan state and whole-generation 13 source / 6 provider charged allocation. |
| All source/operation identities can positively settle              | Existing trusted Docker receipt and source-settlement ports must retire the generation; all own operations are settled, own charged allocations are zero and normal fixture close succeeds. No test-side settle/reset operation is used.                                                                                                                                        |
| Restore, guard, observer, receipt or other cleanup assertion fails | Hard failure. Preserve all evidence and reservations, stop the serial queue and investigate through the existing guarded ownership procedure.                                                                                                                                                                                                                                   |

After worker teardown, a fresh separately owned read-only source observer verifies the original marker/database and exact original PID/backend-start absence. Absence does not clear an unidentified intent. Unknown outcomes remain charged even if every currently visible backend is gone. The provider's six-unit generation grant remains charged with an unretirable worker, including when this Work Items call made no provider business request.

Diagnostics use existing operational reserves: one original source owner/admin plus at most one helper diagnostic at a time; the final source observer runs after fixture admin close. The extra control ledger observer is a single separately bounded read-only operational connection and stays owned until all post-close assertions finish. The test does not expand worker or controller pools.

## Parent integration and strict LAST scheduling

Parent must review these three files and register only `tests/pro/postgres-interruption.test.ts` under the exact `postgres-interruption-terminal` selector in the parent-owned suite registry. Do not register the helper as a test. The helper is started only by the guarded test.

This selector must run **after both uninterrupted two-hour PG17/PG18 soaks and every nominal, stress, skew, B/C/D comparison, image and distributed regression campaign**. PG17 and PG18 share control/provider admission, so retained orphans from either case consume the same reference envelope. A successful narrow safety assertion may intentionally leave unusable capacity. Never schedule another nominal fleet run afterward on the same ledger, reset it, clone away debt or call this result clean recovery.

Only after parent registration, freeze and approval of the remaining queue is the planned invocation:

```sh
PQE_PRO_QUALIFICATION_SET=candidate-20261026 node tests/pro/run.mjs postgres-interruption-terminal
```

The parent should preserve the runner manifest/outcome/test log plus per-profile write-once `*-restore-binding.json`, bounded append-only `*-restore-watchdog.jsonl`, `*-terminal-interruption.json` and existing fixture `cleanup-*.json`. Results distinguish original promise outcome, intended/observed outage, source restoration, independent absence, retirement proof and expected retained debt. A passing safety campaign is not zero-debt recovery, sustainable capacity, complete RC certification or production deployment.

## Executed authoring checks

Scoped commands only:

```sh
node --check tests/pro/postgres-restore-watchdog.mjs
node_modules/.bin/eslint tests/pro/postgres-interruption.test.ts tests/pro/postgres-restore-watchdog.mjs --max-warnings 0
node_modules/.bin/prettier --check tests/pro/postgres-interruption.test.ts tests/pro/postgres-restore-watchdog.mjs docs/operations/postgres-interruption-terminal.md
```

The helper syntax check, zero-warning owned-file lint and scoped Prettier pass. A read-only TypeScript `createProgram` using `tsconfig.server.json`, `noEmit:true` and diagnostics filtered to the new test reports zero owned-path diagnostics. It does not execute the test or claim the entire repository type gate passed.

No Docker, PostgreSQL, network, fault, native test, build or full quality suite was executed. Runner registration, final queue enforcement, process-loss/watchdog timing and actual known/unknown branches remain parent-run native qualification gates. Failed results must be preserved without widening deadlines, changing targets or deleting debt. Edits stop at this authoring handoff.

## Parent registration checkpoint

The selector is now registered in the native suite inventory and only appended as the final release-verification step, after both two-hour soaks. The pure plan contract asserts that exact final ordering; component verification does not execute this source fault. Parent review also made independent read-only Docker/SQL identity checks concurrent before the signal, preserving every guard and the existing 200 ms SQL lock timeout. The signal is still dispatched only after all checks succeed; no deadline or fault assertion was expanded. This remains authored/structurally checked evidence until the actual LAST-only run.
