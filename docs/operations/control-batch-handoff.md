# Control-store batching: snapshot safety review

Date: 2026-10-27. Status: the safer two-statement implementation and native assertions are authored; parent execution and qualification are pending. No tests, builds, native commands, database operations or network operations were executed by this contributor.

## Rejected single-statement design

The previous `begin` operation locked the generation row in one statement and then counted unsettled operations in a later statement. Under the reference PostgreSQL READ COMMITTED transaction model, the later statement has a new snapshot after the generation lock was obtained. Every operation mutation takes that generation lock.

Putting the generation lock, active-operation count and insert in one CTE statement loses that snapshot boundary. A materialized CTE orders dependencies but does not refresh the statement snapshot after a lock wait. EvalPlanQual can provide the current version of the locked generation row; it does not make an ordinary aggregate over newly inserted operation rows use a fresh statement snapshot.

Concrete six-operation budget race:

1. Five unsettled operations exist for one generation/source.
2. Transaction A locks that generation, observes five operations and inserts the sixth.
3. Transaction B starts its single-statement batch before A commits. Its statement snapshot excludes A's new operation, and B waits for A's generation lock.
4. A commits. B obtains the current generation row but its operation-count aggregate still sees five unsettled operations.
5. B admits another intent. Seven operations are now charged against a limit of six.

The cumulative generation `operation_count` is not an active-operation counter and cannot substitute for this aggregate. No migration adding such a counter is authorized by this slice. A missing committed outcome can suffer a related old-snapshot problem after the same lock wait; replay/conflict handling must not assume that a materialized CTE refreshed visibility.

For this reason, the proposed one-body-statement/12-round-trip implementation was not applied. No assertion, lock, capacity, deadline or fail-closed rule was weakened.

## Implemented two-statement transaction body

Keep the existing credential SELECT, BEGIN, COMMIT and uncertainty handler. For begin/acquired/settle only:

1. A first parameterized statement locks authority in SHARE mode and the target generation in UPDATE mode, in that dependency order. Validate current authority owner/epoch/lease. Retain both locks through COMMIT. Return the generation facts needed by the next phase.
2. A second parameterized CTE statement starts after those locks are held. It obtains a fresh READ COMMITTED snapshot, reads the previous command outcome, locks affected budget rows in the existing server-ID order, validates generation/allocation/operation guards, performs the command mutation and resource/counter writes through RETURNING dependencies, and inserts the command outcome in the same transaction. Node validates the bounded returned result before the unchanged COMMIT.

The budget CTE is gated on a fresh command and a permitted generation state. Ordered budget locks are consumed by a materialized aggregate before mutation guards; `budget_barrier.count<0` is an unreachable rejection used to make the guard expression depend on that aggregate. It is an evaluation dependency, not a new requirement for a positive number of budget rows. The old path did not enforce such a requirement, and neither does this change. Fresh mutations are gated on all applicable guards and communicate their effects through RETURNING. The second statement reads operations and outcomes itself; no earlier ordinary count/outcome read is reused as authoritative evidence.

Replay ordering is preserved: authority is validated before a prior outcome is returned, but fresh-command generation-state rejection is conditional on the absence of a previous matching outcome. The first statement may lock a drained/retired generation; that does not reject a matching committed replay. A mismatched command hash produces no mutation or new outcome.

Node strictly validates the returned replay/error/result fields and bounded counts before COMMIT. In acquired, the UPDATE's returned count must equal one independently of the resource INSERT count. Reusing an existing resource may legitimately insert zero resource rows. A rejected batch rolls back counter/resource/outcome changes. The first statement explicitly rejects a transaction isolation other than READ COMMITTED; it does not silently change the session's isolation.

Static cost for a successful PostgreSQL business operation becomes five SQL calls per control command: credential SELECT + BEGIN + lock statement + mutation/outcome statement + COMMIT. Three commands therefore require 15 round trips instead of the previous 29. This is static accounting, not measured performance evidence. The two control connections, three durable RPC acknowledgements, source allocations, business deadlines and physical cleanup rules remain unchanged. The old generic command path for admission, boot, transition, retirement and configuration is unchanged, as is transaction rollback/uncertainty handling.

## Authored native coverage

The existing guarded coordination test now adds independently witnessed generation-lock races using its two separately identified control roles and existing owner observer. Each poll explicitly clears only that observer transaction's cached statistics snapshot using `pg_stat_clear_snapshot()` before reading activity, including the second role. It does not reset any counters. A bounded 150 ms observation window releases the owner lock before the unchanged 250 ms control statement timeout; it does not extend a production timeout.

- Five metadata-only intents exist before two contenders are independently observed waiting on locks. After release, exactly one contender succeeds, the seventh rejects overloaded, exactly six unsettled intents exist, no rejected outcome is stored, counters advance six times, and physical budgets do not change.
- Concurrent matching command bodies commit one operation/outcome and return the same receipt twice. Concurrent conflicting bodies commit one operation/outcome and reject the other body. Both stores are observed waiting before lock release.
- Sequential duplicate intents, changed begin/acquired/settle bodies, foreign generation/server identities, zero-row acquired and repeated settlement reject without partial outcomes/resources/counters.
- Matching committed begin/acquired/settle replay works after draining and retirement; stale authority still rejects even a matching replay. Existing resource-reuse and independent source-retirement assertions remain.

The added capacity/replay intents never dispatch source I/O. Their positively known test owner settles only returned successful receipts, deduplicating a matching replay's receipt. Unconfirmed commands are not silently settled or reset. Earlier real source-client tests keep their existing bounded read-only connection ownership and independent retirement proof.

These assertions are authored, not executed evidence. No test threshold was relaxed.

## Required qualification before implementation can be accepted

- Deterministically hold generation lock A, start a competing begin from store B before A commits, then release A. Exactly six intents may succeed; the seventh must reject with no extra cumulative-counter increment or outcome. This test must exercise the lock-wait snapshot boundary rather than only sequential calls.
- Exercise concurrent identical and conflicting command IDs around the same boundary; no duplicate mutation or partial outcome may survive.
- Preserve stale-epoch rejection and committed-outcome replay semantics after generation state transitions.
- Preserve generation/physical-server allocations, capacity counts, duplicate-operation rollback, zero-row acquired rejection, resource reuse, settlement rejection and source retirement proofs.
- Validate the declared transaction isolation for the guarded control profile. The two-statement visibility argument requires READ COMMITTED; changing isolation is a separate contract decision, not an implicit assumption to hide in a batch.
- Execute parent-owned quality/type/build and isolated native/fault qualification against the final source. Preserve prior failed evidence and distinguish I/O cost reduction from proof of the earlier latency failures' cause.

Changed files are `src/execution/infrastructure/coordination/postgres-store.ts`, `tests/pro/coordination.test.ts` and this handoff. File-scoped pinned Prettier and ESLint are the only contributor-side executable checks. Parent review of the exact SQL, required type/build checks, isolated native qualification and the final security/source binding remain mandatory. Ownership returns to the parent at handoff.

Primary reference anchors supplied for parent review: [data-changing CTEs and RETURNING](https://www.postgresql.org/docs/17/queries-with.html), [explicit locking](https://www.postgresql.org/docs/17/explicit-locking.html), and [transaction isolation](https://www.postgresql.org/docs/17/transaction-iso.html). No network access was performed in this delegated slice.
