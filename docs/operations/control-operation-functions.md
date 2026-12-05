# Versioned coordination operation functions

The reference coordination store uses owner-installed operation functions **v8**, registered-session borrow **v2** and committed-outcome lookup **v2**. It preserves immutable v6/v7, registered-borrow v1 and lookup v1 definitions for compatibility. This server-only optimization changes control locking and driver exchanges; it adds no business calls, retry, source grant or release by elapsed time.

The `@pqe-pro/coordination` package supplies the current `controlOperationV8Version`, `controlOperationV8Digest`, `controlOperationV8InstallSql`, `controlOperationV8Definitions`, corresponding `registeredSessionBorrowV2*` and `controlOutcomeLookupV2*` values. Legacy `controlOperationV6*`, `controlOperationV7*`, `registeredSessionBorrowV1*` and unsuffixed `controlOutcomeLookup*` exports retain their original bytes. Compiled declarations expose string types rather than embedding SQL bodies. Browser/protocol entry points remain isolated from this export.

## Installation ownership

Runtime startup attests the exact current functions and never executes DDL. An infrastructure owner installs additive definitions using verified TLS and a separately privileged control account. Business readers receive no control write/function privileges. Functions are VOLATILE, SECURITY INVOKER and PARALLEL UNSAFE with a fixed `pg_catalog, pqe_control, pg_temp` search path and explicitly qualified relations. PUBLIC execution is revoked; the existing control-writer role receives EXECUTE.

V6 supplies the original four functions and operation installation ledger. Lookup v1 supplies its separate function and ledger. V7 appends its version row and five functions, including the canonical command-lock helper, to the existing installation contract. Lookup v2 appends one version row/function to its existing ledger. Registered-borrow v1 supplies the combined known-session contract; v8 and registered-borrow v2 append their immutable successors and the exact authority epoch-key index without replacing old definitions. No old version row, function body, role or historical operation is replaced. Missing prerequisites, conflicting/partial objects, unknown versions or attestation drift fail closed.

Qualification bootstrap is restricted to the existing approved rc9 control/PG18 targets and the manifest-bound permission linked from [AGENTS.md](../../AGENTS.md). It validates source/SQL hashes, immutable container/cluster/database/role/version/TLS/storage identity, quiet clients and exact guard ownership. Complete old-row/catalog/ACL fingerprints run before/after installation and independently at final inventory. Inside the short locked write transaction, bounded checks plus an exact new-row/function seal combine with those complete comparisons. The existing statement/query/lock/idle/transaction limits remain 2,000/3,000/500/2,000/10,000 ms. No limit is raised to accommodate full scans. Existing exact installations are verified without rewriting data.

Large preservation audits explicitly use quiescent read-only windows of at most 32 heap blocks, while continuously retaining the exact file/session mutex ownership. Each window fetches at most 512 rows at a time and confirms rollback before its next ownership check. Global forward tuple order, complete row/xmin digest, unchanged counts and heap identity/extent remain mandatory; a failed window stops the audit without publishing a partial digest or retrying. The 20-million-row cap and all timeouts remain unchanged. Default helper/caller snapshot modes retain their previous contracts. The pinned PG18 profile's three asynchronous I/O helpers are recognized only with the expected version/method/count and no database, principal, client or transaction identity. Autovacuum and unknown workers still block these quiescent audits. See the [bounded audit report](../evidence/pro/2026-10-30T07-13-05.034Z-control-outcome-lookup-bootstrap-73ed47f3-8903-4882-a848-6a1a5599bd79/bounded-preservation-audit-report.md) for actual full-store verification and preserved failures.

The PG18 control-only fixture remains on the existing owned PG18 server, separate from provider objects. Its one generation retains eight conservative operator units: four Store, one owner, one observer, one metadata client and one settlement probe. Installation/ACL-check clients close before native actors. This does not establish fleet or performance acceptance.

## Installing on your own database

`@pqe-pro/coordination` exports everything the store needs as DDL strings. `controlInstallationSteps` lists them in order: the control ledger (`controlLedgerInstallSql`, version `pro-control-ledger-v1`), then operations v6, lookup v1, operations v7, lookup v2, registered-borrow v1, operations v8 and registered-borrow v2. Each step has a `version`, the SHA-256 `digest` of its DDL and its `installSql`.

Create these first, as the database owner:

- the schema `pqe_meta` with `pqe_meta.identity(singleton boolean PRIMARY KEY DEFAULT true CHECK(singleton), server_id uuid NOT NULL)` and one row whose `server_id` is the store's configured `serverId`;
- the `NOLOGIN` group role `pqe_control_writer`;
- one login role per store process that is a member of `pqe_control_writer`, with `CONNECTION LIMIT 2`, `NOSUPERUSER`, `NOCREATEDB`, `NOCREATEROLE` and `NOBYPASSRLS`. `verify()` refuses any other role shape (`CONTROL_STORE_IDENTITY_GUARD`).

Then run each step once, as the owner, over verified TLS, each in its own transaction:

```ts
import { controlInstallationSteps } from "@pqe-pro/coordination";

for (const step of controlInstallationSteps) {
  await owner.query("BEGIN");
  try {
    await owner.query(step.installSql);
    await owner.query("COMMIT");
  } catch (error) {
    await owner.query("ROLLBACK");
    throw error;
  }
}
```

No step uses `IF NOT EXISTS` or `OR REPLACE`, so a repeated or overlapping step fails instead of passing silently. Record the applied versions and digests in your migration tool and run only the missing steps on an existing database. The function steps also record their own version and digest in the installation ledgers that the store attests at startup; the ledger step records nothing in the database. After installation the owner configures one budget row per server with `configureBudget` and admits generations as described in section 10.7 of the specification.

The qualification stands build the same tables from `tests/pro/control-schema.sql` and its migrations. `tests/pro/control-ledger.test.ts` runs both chains on PostgreSQL 17 and 18 in transactions it rolls back and requires the same tables, columns, constraints, indexes, functions, grants and installation rows.

## Maintained qualification composition

The fixed local prerequisite order after control v2/v3, provider v4 and control v5 is:

```sh
PQE_PRO_QUALIFICATION_SET=candidate-20261101-rc9 node tests/pro/bootstrap-control-v6.mjs --install --provision-pg18-control-only
PQE_PRO_QUALIFICATION_SET=candidate-20261101-rc9 node tests/pro/bootstrap-control-lookup.mjs --install
PQE_PRO_QUALIFICATION_SET=candidate-20261101-rc9 node tests/pro/bootstrap-control-v7.mjs --install
PQE_PRO_QUALIFICATION_SET=candidate-20261101-rc9 node tests/pro/bootstrap-control-lookup-v2.mjs --install
PQE_PRO_QUALIFICATION_SET=candidate-20261101-rc9 node tests/pro/bootstrap-registered-session-v1.mjs --install
PQE_PRO_QUALIFICATION_SET=candidate-20261101-rc9 node tests/pro/bootstrap-control-v8.mjs --install
PQE_PRO_QUALIFICATION_SET=candidate-20261101-rc9 node tests/pro/bootstrap-registered-session-v2.mjs --install
```

Only the original v6 mode may provision its enumerated control-only objects/private writer credential when absent on the already bootstrapped owned PG18 target. All successor modes require their fixed existing prerequisites; they provision no database, role, volume or profile. Default invocation without `--install` verifies rather than installs. The executable component/release plans serialize all seven prerequisites before native consumers and preserve operator-owned guards.

Run native suites through `tests/pro/run.mjs`: `control-v6-native` (historical suite name; current v8/registered-v2/lookup-v2 behavior on PG17/PG18), then `control-lookup-settlement`, then `coordination`. Each owns source-bound evidence and exact guards. Retained receipts require verified runtime/image/owner binding, source-only native allocations and settled zero-unknown operations; exact `v6.native.*`/`v7.native.*` sources are accepted only for verified owned metadata fixtures. Foreign sources, forged receipts and non-retired/unsettled history fail closed. Old profiles and their unidentified debt remain outside this action.

Before actors and after every client closes, the fixture compares complete old-row/xmin fingerprints and independently checks physical identities/absence. Intermediate checkpoints verify exact file guards and budget rows/xmin, without claiming a global historical SQL sample. Per-case owners still observe original promises, release locks and settle their own metadata intents. Primary/cleanup errors propagate and stop progression. The paired PG17/PG18 native parents and the separate complete lookup/history case use their explicitly approved 180-second overall audit supervisors. SQL, lock, production, provider and control-ACK deadlines remain unchanged.

Both native producers retain finite manually advanced renewal ownership at explicit boundaries with no intentional SQL lock or pending original. They do not impersonate production timer scheduling or the separate renewal-contention qualification. A failed native assertion remains failed. Only the current known generation may retire during teardown after zero unsettled/unknowns and actual runtime/source settlement proof; otherwise reservations and guards remain charged.

## Authority lease and owner fencing

Ordinary commands take authority `FOR KEY SHARE`; a lease-only renewal takes `FOR NO KEY UPDATE`. The fixed unique btree index `authority_epoch_fence_v1(singleton, owner, epoch)` makes owner/epoch replacement a key update, which must wait for existing command fences. Its exact definition, key count/order, owner/schema, validity/readiness/liveness and other required catalog flags are startup-attested. Additional live simple unique keys containing `lease_until` are rejected even when deferred or not ready/valid; INCLUDE-only lease columns, expressions and partial indexes are outside that key bitmap. A partially installed successor fails closed.

After acquiring the authority row lock, the adapter rereads owner/epoch/live lease in a separate fresh READ COMMITTED statement. Renewal updates only the same still-live owner/epoch and accepts exactly one validated returned row. Election, resignation, generation admission and budget configuration retain authority `FOR UPDATE`. Lease expiry permits election only; it never retires generations or clears reservations. Runtime executes no installation DDL.

Cold successor installation uses the existing quiet-audit owner. Only v8 and registered-borrow v2 may enter before their selected successor is installed; all legacy prerequisites remain mandatory, and registered-borrow v2 additionally requires v8. The complete schema digest excludes only that selected successor's fixed objects. State/operator/watchdog records cross-check the bootstrap contract. A fixed one-XID/zero-MultiXact bound fits the unchanged quiet reserve; actual pre-ON counters are independently checked against the saved OFF-startup checkpoint. Excess, drift or incomplete installation fails closed with restoration ownership retained. This boundary does not permit business traffic while maintenance is suspended.

## Transaction and replay invariants

The canonical transaction-scoped command mutex precedes authority, generation, sorted generation budgets and the exact operation row. Its key uses the canonical UUID with a fixed namespace. TypeScript administrative commands use the same mutex before their transactional authority checks. A hash collision only serializes unrelated commands; exact saved command hash/scope still decides replay or conflict.

Begin takes generation `FOR NO KEY UPDATE`, retaining atomic source-cap and operation-counter enforcement. Acquired/settle take generation `FOR KEY SHARE`, followed by `FOR UPDATE` on the exact `(generation, operation_id)` primary key. Unrelated operations can progress while lifecycle changes/retirement retain generation `FOR UPDATE` exclusion. Separate VOLATILE READ COMMITTED statements reread authority, credentials and lifecycle after command/generation/budget/operation waits before replay or mutation. Fresh begin/acquired require active ownership; settlement remains possible while draining/orphaned. Authority lease expiry permits election and never releases worker reservations.

Every mutation validates affected rows and exact saved command ID/hash/scope/epoch/value inside SQL before implicit commit. Matching replay makes no mutation and rechecks authentication. Legacy NULL scope requires the same trusted body hash and expected outcome; non-NULL foreign scope fails. New outcomes save their generation scope. No historical backfill occurs. Authenticated retired/fenced replay remains rejected; the existing privileged direct-store compatibility exception remains explicit.

## Failure ownership and rollback

The adapter binds ordinary and registered begin receipts to the expected generation, operation ID and source ID before releasing the original checkout. This also applies to replayed outcomes. A well-formed foreign receipt is an unconfirmed result after possible commit, so it fences capacity rather than becoming a known rejection. Budgetless direct owner commands preserve independent transactions, lock waits and acknowledgement.

Transport dispatch may supply the server-only `ControlDispatchBudget` through `ControlEndpoint.dispatch` and `SharedControlStore.dispatchAuthenticatedOperation`. The existing clock/deadline/signal is never serialized or included in a command hash. A private queue owns at most 64 original writes, pending plus active, and pairs at most two adjacent eligible commands within one millisecond. Both members must share owner, epoch and generation; no queue wait extends their deadlines. Recheck each member after physical checkout; an eligible sibling may proceed alone when the other expires. Close rejects undispatched work and drains original active promises before closing the pool.

The fixed pair statement covers only begin, registered begin, acquired and settle templates. Values remain parameters, and each member authenticates independently. Materialized barriers acquire all eligible command mutexes in signed hash/UUID order, authority `FOR KEY SHARE`, then generation `FOR UPDATE` before either function can lock an operation row. Existing functions retain fresh internal READ COMMITTED authorization and state checks. Each result keeps its own command hash, saved outcome and replay decision, while success waits for one shared implicit commit. Strict indexed-frame and whole-member validation precedes publication; one malformed member fences the entire uncertain result. Valid independent rejections remain independent. No retry, new SQL installation, privilege, connection, source call or physical-budget increase is introduced.

The [coalescing component report](../evidence/pro/2026-11-04T02-23-19.918Z-control-v6-native/module-report.md) records real PG17/PG18 shared-xmin, opposite-row lock ordering, lost-ACK, settlement and preservation proof. These results qualify component correctness; the original loaded prerequisite, successor private artifacts, exact review, complete release pipeline and both unchanged two-hour soaks remain required.

A complete successful SELECT includes its implicit transaction acknowledgement. A finite pre-mutation rejection maps to the bounded error contract. No business operation or mutation is retried. A genuine pinned-driver SQL abort (`57014`, `55P03`, `40P01`, `40001`) becomes known only after a completed same-client ROLLBACK barrier with healthy transport. Failed/malformed cleanup, unknown SQL error or malformed result retains uncertainty and fences the pool.

Read timeout/network failure may follow commit; later rollback never converts it to `not_started`. The original query remains observed and the uncertain client is destroyed. Lost acknowledgements use committed lookup without mutation/business replay.

The worker's private `firstPreDispatchDebt` record distinguishes unconfirmed begin from failed compensation after a late known receipt. It retains only the first validated operation correlation, receipt status, authority disposition/code and normalized RPC/lookup outcomes/durations. Missing evidence remains unknown. Bodies, URLs, SQL, error messages and credentials are excluded; no metric labels or command calls are added. Worker scope and same/different-request correlation remain explicit in qualification capture. This [bounded observation](../evidence/pro/2026-10-30T07-35-51.440Z-performance-pg17-comparison/pre-dispatch-debt-observability-report.md) never proves physical settlement or authorizes debt release or replay.

Lookup issues one parameterized autocommit SELECT to `pqe_control.outcome_lookup_v2(uuid,uuid,text,boolean,text)`. It takes the same command mutex before generation `FOR SHARE`, then rereads credentials/lifecycle/hash/scoped outcome through separate internal READ COMMITTED queries. It waits for acquired/settle commit as well as begin. No application await separates its lock and dependent reads. PostgreSQL's [VOLATILE snapshot contract](https://www.postgresql.org/docs/17/xfunc-volatility.html) supplies fresh internal snapshots. Unsupported isolation, malformed/oversized results or unconfirmed cleanup fail closed. Found snapshots are validated/copied inside the physical lease and remain bounded to 16 KiB. Lookup grants no source capacity.

## Bounded control transport observation

Private authority metrics retain two fixed transport observations: maximum RPC duration and first uncertain command. Each contains only existing bounded correlation, numeric client-local offsets and socket-reuse/availability flags. The 32 intent records and 32 KiB snapshot limit remain unchanged. Server operation timings add command UUID and attempted/skipped send, intended reply disposition, handler/finish/close offsets. Updates bind an opaque HTTP-request owner, so a lookup sharing its command UUID cannot overwrite the mutation's response record. Existing eight slow records and the maximum timing remain bounded.

These diagnostics use no new timer, SQL, endpoint, remote header, retry or capacity grant. Existing request/response closure removes owned listeners; native Node listeners remain outside PQE ownership. Optional diagnostics cannot replace the original failure or change logical/physical cleanup. A local finish or close is not peer receipt or remote settlement. Separate local clock origins are never treated as a common timeline. The [module report](../evidence/pro/2026-11-03T11-20-44.238Z-http/module-report.md) records actual Fast/TLS checks and the unresolved loaded-ACK failure.

## Qualification and rollback

The [3 November lease-lock module report](../evidence/pro/2026-11-03T10-20-55.723Z-control-v6-native/module-report.md) records the current scope: 338 affected Fast cases, 203 quiet-bootstrap cases, successful additive installations on both existing targets, 16 paired PG17/PG18 native cases and three lookup/transport cases. Native checks prove renewal overlap with ordinary operations, exclusion of owner/epoch/election/resignation changes, fresh lease checks after waits, exact cap/receipt/lifecycle behavior and positive physical cleanup/history preservation. An earlier stale v7 waiter predicate failed; the corrected observer derives the exact active v8 query. The original failed campaign and the explicitly approved current-only recovery remain preserved. Loaded latency, complete candidate qualification and both sequential two-hour soaks remain pending.

The [receipt/diagnostic closure](../evidence/pro/2026-11-01T13-31-27.901Z-control-v6-native/control-receipt-diagnostic-closure.md) records the current 147-test focused regression and unchanged 16-test real PG17/PG18 native pass, with exact original quiet settings restored and guards released. These focused results do not replace successor artifacts, exact review, release performance or either two-hour soak.

The [current module report](../evidence/pro/2026-10-30T06-08-07.932Z-control-v6-native/scoped-control-locks-module-report.md) records 364 affected unit/contracts, successful additive installation, paired PG17/PG18 native locks/ACL/atomicity/lost-ACK proofs, separate lookup/settlement and two-valid-generation command conflict. It preserves failed installation/native campaigns and their exact recovery boundaries. Full old-row/xmin equality, actual fencing/settlement and guard ownership remain required. A component pass is not latency, sustainable capacity, soak or RC proof.

A successor frozen source/package/image candidate, independent exact review, complete native/browser/distributed-fault/packaging pipeline, unchanged B/C/D/stress/skew gates and both uninterrupted two-hour soaks remain required. Neither two-hour soak has started at this module closure.

Rollback drains current work and routes new traffic to a previously qualified compatible artifact. Additive functions/ledgers remain installed. Never drop objects, rewrite history, erase debt or repair v5 records to roll back an application. Older evidence remains historical; rollback never makes an uncertain operation settled.
