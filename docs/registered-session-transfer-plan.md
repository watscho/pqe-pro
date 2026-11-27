# Registered PostgreSQL session transfer module

## Outcome and scope

Reduce the normal pre-business PostgreSQL ownership path from two durable commands (`begin`, then `acquired`) to one atomic registered-session command. Retain the separate settlement command, all existing deadlines, resource/connection budgets, durable fencing and fail-closed behavior. This is an additive internal ownership contract, independent of Catalog or Work Items.

The completed 56aff control-witness retained 600.003 active seconds and 18,000 attempts, but failed with 10 invalid, 12 partial and seven rejected outcomes. Its first invalid authorization spent 26.36 ms on intent ACK, 128.04 ms on acquisition ACK and 34.65 ms on settlement ACK. Physical settlement completed at 198.49 ms; preparation returned at 200.17 ms and failed the unchanged 200 ms boundary. Corresponding control history observed `WalSync`/`WALWrite` waits with no heavyweight blockers. This establishes a costly durability path; it does not identify the underlying storage cause or guarantee that this optimization will pass qualification.

Startup already durably records all six business sessions and the independent probe. A known local borrow is distinct from opening a new backend. Ordinary `Pool.connect()` can create a replacement and therefore must never move ahead of intent persistence.

## Fixed contracts

- A source may optionally provide an owned local reservation before operation intent. Reservation performs no remote connection, query or other source I/O. It owns one bounded local slot and observes the original deadline/cancellation. A returned late reservation is released without dispatch.
- PostgreSQL local queue cancellation and expiry cross the adapter boundary as typed task failures, preserving an existing typed parent cancellation reason. They must not become upstream failures; no identity, connection or business grant follows a rejected local wait.
- A reservation exposes an optional immutable registered physical identity, `start(input, context)` and idempotent `release()`. An exact known session may use the combined command. A vacant/new/replaced/uncertain slot uses the existing intent-before-connect/acquired path. A busy registered slot waits within the bounded local queue; it must not fall back to an untracked `Pool.connect()` that can deadlock behind held checkouts.
- PostgreSQL owns qualified business checkouts in a bounded session inventory. Each slot is vacant, reserved, borrowed or available with its exact cached client/connection/TLS/backend identity. No slot can be loaned twice. Creation reservations count toward the existing six business slots; the cancel/probe pools remain separate and unchanged.
- The optional authority operation `beginRegistered(context, sourceId, identity)` acknowledges both operation intent and its already registered resource binding. It permits no new physical acquisition. Production composition enables the combined command only with the matching installed controller capability; legacy/custom authority paths retain ordinary begin/acquired semantics.
- The internal control command `begin_registered` carries generation, operation ID, source ID and bounded physical identity. Its fenced/idempotent SQL verifies current authority/credentials/generation, source allocation/cap, exact resource-history membership/hash/equality, and the operation counter in the same transaction. It inserts one already-running operation and exactly one committed outcome. No identity is accepted merely because a client sent it.
- The current combined command uses additive registered-borrow V2 with authority KEY SHARE and the exact epoch-key index; operation V8 and lookup V2 are its current companion contracts. Registered-borrow V1 and operation V6/V7 remain immutable. Missing, foreign or unsupported installation fails closed. Owner bootstrap remains restricted to the existing explicitly approved rc9 control/PG18 profiles, with complete old-row/xmin/catalog/role preservation, bounded quiet installation and unchanged SQL/resource limits. See the [coordination function contract](operations/control-operation-functions.md#authority-lease-and-owner-fencing).
- Confirmed combined ACK is required before business dispatch. The adapter must present the same reserved identity at `acquired`; matching validation needs no second RPC. An identity mismatch fences ownership and prevents business work. Unknown ACK retains the reservation, physical/source capacity and bounded quarantine. `not_started` releases only positively unstarted local ownership.
- Settlement and cleanup keep independent bookkeeping ownership and observe original promises. A cancelled/destroyed session cannot return to the inventory. A replacement is created only through the existing durable intent path and becomes eligible for future registered loans only after its identity registration is confirmed. No background retry/refill loop is added.
- Shutdown drains reservation admission, cancels bounded waiters, waits for borrowers/handler cleanup, and closes every held checkout. Unconfirmed work remains charged outside a dying runtime; trusted fencing plus positive source settlement remains necessary for retirement. Historical unidentified acquisitions are untouched.

## Finite acceptance scenarios

1. Known registered session: one combined pre-business command, one settlement, one business call.
2. Combined ACK precedes business dispatch; source deadline still rejects late results.
3. New/replacement session: intent precedes physical connect and acquired ACK precedes business SQL.
4. No double loan; bounded busy/vacant slots and queue bytes/counts; expired tasks get no new resource grant.
5. Late reservation, cancellation before intent and confirmed `not_started` release exactly once without source I/O.
6. Lost combined ACK and failed compensating settlement retain the exact reservation/debt; lookup never replays work.
7. Exact replay is idempotent; mismatched hash, foreign identity/source/generation and stale epoch mutate nothing.
8. Source cap, operation counter, resource membership and one-outcome invariants remain atomic under concurrency.
9. Cached client, connection, TLS socket, backend key/PID/start and generation changes reject the fast path.
10. Tenant-local read-only scope/timeouts/rollback remain correct across repeated loans.
11. Cancellation destroys uncertain/cancelled clients; replacement returns through the old tracked path.
12. Pool/source counters and queued listeners/timers return to baseline; close leaves no held checkout or backend after positive cleanup.
13. Custom/legacy authority and non-PostgreSQL sources preserve their prior behavior and call accounting.
14. Additive owner installation/verification preserves all old data, roles, ACLs, functions, reservations and debt on control/PG18.
15. Actual PG17/PG18 TLS conformance covers native transaction, cancellation, settlement, late ACK and crash/retirement boundaries.
16. Private package/image consumers compile and preserve browser isolation; no new client/public-query schema fields.
17. A bounded artifact-bound nominal diagnostic verifies commit/call counts and unchanged limits before final candidate qualification. It is not soak or RC evidence.

## Ordered phases and ownership

1. Finalize application/authority/control contracts and this finite plan.
2. Complete all core orchestration, owned PostgreSQL inventory, additive SQL/store/controller, installation/composition and private diagnostic adapters. No tests or fixtures are authored/executed during this code phase.
3. Format owned code, run scoped zero-warning lint, canonical typecheck and hunk review; repair related static findings as a batch.
4. Author the complete meaningful test/native coverage with controlled clocks/latches; format/lint/typecheck owned tests.
5. Execute agreed unit/contract/native levels serially where guards require it. Repair causes in batches; rerun failed/affected scenarios only, followed by one final module regression.
6. Reconcile canonical specification/API/status/matrix once at module closure. Build the required private artifact set once, complete independent exact static review before measurement, then run the named bounded diagnostic.
7. Freeze the corrected candidate and complete the unchanged release pipeline, B/C/D/stress/skew and both uninterrupted two-hour soaks. Failed runs remain failed and preserved.

Parent owns application contracts, facade orchestration, authority client/internal command schema, composition integration and the final evidence decision. The PostgreSQL agent owns the source/inventory adapter. The control agent owns the additive SQL/store/server/bootstrap implementation. Paths are disjoint and contracts flow from the parent to both adapters. Native/database/fault execution remains parent-owned and serial.

No thresholds, deadlines, connection/resource budgets or durability settings may be increased. No old profile/container parking, data deletion, old debt release, arbitrary external target, publishing, deployment or licensing change is part of this module. The separately observed early-draining HTTP response gap remains a tracked finding and is not claimed as this nominal failure's cause.

## Follow-up repair: confirmed no-I/O settlement after registered acknowledgement

Status: implementation planning after the independent review of source 77b410f6; no successor code or test has run at this checkpoint.

The acknowledged registered path can enter the PostgreSQL operation and reach its queued microtask after the deadline. The adapter then positively settles without selecting a client or attempting acquisition/I/O, while the facade requires an acquired binding for every acknowledged registered operation. This converts the known unstarted operation into debt and retains local admission and the reserved slot. The review finding remains separate from executed runtime evidence.

The repair must distinguish explicit local-only no-I/O evidence from ordinary physical settlement. It must not infer that evidence from a missing identity or a logical timeout. Keep authority/protocol DTOs unchanged. An original rejected result, a settled/no-unknown report, and a valid registered PostgreSQL reservation are required; missing, contradictory or malformed evidence fails closed. A result rejected only by facade validation is not an original adapter rejection. Existing identity-mismatch protection remains authoritative.

Finite acceptance:

1. Deadline or cancellation between acknowledged registration and the first adapter microtask starts no source acquisition or SQL, settles the acknowledged durable operation, and releases local reservation/admission exactly once after its settlement ACK.
2. Logical rejection retains its original error and publishes no successful value; successful results cannot use a no-I/O claim to bypass binding validation.
3. Omitted/invalid claims, mismatched bindings, non-settled reports, unknown remote outcomes and non-PostgreSQL sources preserve conservative debt behavior.
4. Failed durable settlement or failed local release retains capacity and closes readiness as before.
5. No I/O/grant occurs after task expiry; queue listeners, timers, active counters and the registered slot return to their correct baseline after positive settlement.
6. Legacy authority/source contracts, HTTP guarantees, budgets, deadlines, SQL and existing historical debt remain unchanged.

Ordered phases: complete the application port, facade and PostgreSQL adapter together; format owned code, scoped lint, canonical typecheck and hunk review; author focused deterministic handoff and negative-boundary coverage; perform test static checks; execute affected unit/contracts and the existing guarded PG17/PG18 race qualification, followed by one module regression. Preserve current failed review/evidence. Then build one corrected private tarball/image set, reuse its tarball for offline packaged consumers, perform image conformance and independent exact delta review, and resume the explicitly requested serial two-hour campaigns. No source changes or competing qualification/review workloads are permitted during measurement.

## Follow-up repair: preserve registered reservation through host containment

The f17cb1a9 soak attempt completed warmup and failed before its measured window. Static inspection establishes a separate production composition defect: optionalSourcePolicy copies the adapter contract but drops its optional reserve method. createReferenceRuntime wraps PostgreSQL with this policy, so the facade cannot use the implemented registered reservation capability. Existing direct-adapter tests do not cover this composition. This proves the capability loss and separate acquisition RPC path; it does not prove every observed latency failure has the same cause.

Outcome: preserve the original adapter's optional reservation capability and receiver through the immutable host policy. Keep optional-group containment, required/cleanup eligibility, business behavior, all source/authority DTOs, deadlines, quotas, durable SQL and historical debt unchanged. Adapters without reservations retain the absence of that capability.

Finite acceptance scenarios:

1. A prototype reserve method using private instance state remains callable through the policy, returns its original reservation and preserves idempotent release ownership.
2. The actual policy plus SourceFacades uses one registered begin, no acquisition RPC, one business call and settlement-before-release for an established session.
3. Late reservation, cancelled/expired context, failed ACK, mismatched identity and feature disable retain the established conservative behavior through the decorated adapter.
4. Adapters without reserve and independently disabled adapters preserve their existing contract and grant eligibility.
5. Actual production images on both PG17 and PG18 prove registered-begin committed outcomes for each warmed PostgreSQL business operation, using its exact identity and canonical command hash. They preserve B/C/D behavior, four-group publication, business counts and positive retirement/cleanup. Feature containment remains qualified.

Ordered phases: implement the single host-policy forwarding correction; format, scoped lint, canonical typecheck and hunk review; author the focused policy/facade and real-image committed-outcome assertions; apply owned test static checks; execute affected contracts and one final module regression; reconcile canonical specification/status/matrix once; build one private package/image successor, reuse its tarball for consumers, execute affected image/containment conformance, obtain exact independent delta review; run one unchanged bounded nominal witness before the requested sequential full two-hour campaigns. Existing failed runs remain preserved. No extra profile, old debt release, deadline/resource increase or relaxed gate is authorized by this repair.
