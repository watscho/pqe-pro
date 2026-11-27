# Active PostgreSQL transaction observation handoff

Date: 27 October 2026. This is an authored contract correction, not native qualification evidence. The failed PG17 comparison warmup at `docs/evidence/pro/2026-10-27T07-46-44.967Z-performance-pg17-comparison/` remains failed. No measured comparison, threshold, outcome classification or historical evidence is reclassified.

## Contract and implementation

Changed only `tests/pro/performance/observer.ts`, `tests/pro/performance/pure.test.ts` and this handoff. No production, runner, collector, protocol or failure-capture file was edited.

The existing independent observer rejected every instantaneous `idle in transaction` state, including ordinary gaps between BEGIN, transaction-local settings, business SQL and ROLLBACK during accepted traffic. An active snapshot now distinguishes that intermediate state from cleanup proof using actual PostgreSQL-reported ages.

`sourceActivity()` retains its existing call shape: the default performs active observation; `requireAbsent=true` requires exact backend absence. Its SQL retains the current-database, `pqe_pro_reader` role and exact owned application-name filters. It adds `transaction_age_ms` and `state_age_ms`, computed as double-precision milliseconds from a single `clock_timestamp()` per materialized backend row and its `xact_start`/`state_change`. There is no negative-age clamp, rounded age, client-side timestamp subtraction or time-based resource release. Null transaction age means the server reports no live transaction timestamp; an aborted protocol transaction block can still require ROLLBACK. Invalid/missing/nonfinite/negative ages fail validation.

The exported pure `validateSourceActivity(raw, generations, mode)` supports three explicit modes:

| Mode        | Required observation                                                                                                                                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `active`    | Every live transaction timestamp must have age strictly below 2,500 ms. Both idle-in-transaction states additionally require state age strictly below 1,500 ms. An aborted block may explicitly report a null live-transaction age. |
| `quiescent` | Every remaining backend must be `idle`, without a transaction and with null transaction age. An empty row set is also quiet.                                                                                                        |
| `absent`    | The exact owned row set must be empty; even an idle pooled backend fails.                                                                                                                                                           |

The 1,500 ms idle and 2,500 ms total limits already exist in the production PostgreSQL adapter's startup/transaction settings. They are not new allowances or expanded cleanup deadlines. Exact boundary values fail conservatively. A brief `idle in transaction (aborted)` snapshot can occur between a cancelled query's error and its owned cancel/ROLLBACK cleanup. PostgreSQL clears `xact_start` during top-level abort, so this state may explicitly have `in_transaction=false` and `transaction_age_ms=null`; no original total age is fabricated. Its reported state age must still remain strictly below 1,500 ms. If a live transaction timestamp remains, it must satisfy the unchanged 2,500 ms total bound and state/transaction age ordering as well. Quiescence rejects both idle-in-transaction states regardless of age or timestamp. Unknown/disabled states, inconsistent flags, a state age exceeding an available transaction age, unowned application names, duplicate PIDs and missing backend identities also fail. The transaction-age field itself remains required; explicit null is distinct from missing evidence.

Backend identity retains PID and backend-start timestamp alongside the exact owned generation/application name. PID is positive and within the PostgreSQL signed-int range; backend-start text must be a valid bounded PostgreSQL timestamp. Each generation still permits at most six business plus one probe connection. The pure validator accepts at most four uniquely named generations, matching the reference allocation envelope, and at most 28 rows; the SQL limit of 29 exposes overflow for rejection. Three-worker sampling remains capped at 21 rows. This does not grant new connections, retire generations or clear debt.

## Mandatory parent integration before qualification

The additional fields are additive within evidence v2. The collector must validate them rather than strip or ignore them. No new evidence version or record type is introduced. Historical v2 evidence lacking these fields remains historical and is not rewritten to satisfy a new frozen candidate.

### Runner quiescent boundary

The existing `quiescent()` loop already polls active observations until metrics are quiet, every backend is idle without a transaction, and durable ownership is settled. Preserve that waiting behavior: requiring a quiet snapshot on every poll would abort legitimate in-progress cleanup.

Add `validateSourceActivity` to the runner's observer import. Inside the successful branch of that existing condition, immediately before `client.assertQuiet()` and the `quiescent` journal record, validate the same independently observed rows:

```ts
validateSourceActivity(activity, generations, "quiescent");
```

Keep active sampler calls unchanged and preserve the existing `sourceActivity(owner.admin, generations, true)` after retirement. No extra database query is required for the quiescent assertion.

### Final receipt collector

`scripts/qualification/final-receipts.mjs` currently omits `sample.activity` from `sampleSchema` and treats `quiescent` records as an allowed name without checking their contents. Before a final candidate can qualify, apply these parent-owned edits:

1. Import `sourceActivityRowSchema` and `validateSourceActivity` from the maintained observer module beside the existing observer imports.
2. Add `activity: z.array(sourceActivityRowSchema).max(28)` to `sampleSchema`. After the existing ordered-generation check in the `type === "sample"` branch, call `validateSourceActivity(value.activity, generationOrder, "active")`.
3. Handle `type === "quiescent"` explicitly before the generic allowed-record branch. Parse its existing exact envelope with `z.strictObject({ type: z.literal("quiescent"), durable: z.unknown(), activity: z.array(sourceActivityRowSchema).max(28) })`, require established `generationOrder`, and call `validateSourceActivity(value.activity, generationOrder, "quiescent")`. Retain or strengthen the separate durable-ownership validation; this observation correction does not prove control/provider settlement.
4. Keep post-retirement `source_absence.activity` constrained to an empty array. Do not accept age-based absence or retire an allocation because an observation timer expired.
5. Update only authored synthetic receipt fixtures to carry the actual additive activity fields (or an explicitly empty activity array). Add collector negatives for absent ages, an active sample at either timeout boundary, an unowned backend and a quiescent record containing a short live transaction. Preserve all old failed runs and original fixture evidence as historical.

These changes are proposed here and have **not** been applied by this task. Until the collector and runner integration passes, this handoff does not establish complete final-gate validation.

## Authored checks and execution boundaries

Six new pure tests cover ordinary inter-statement idle versus quiescence, exact idle/total timeout failures, aborted state, required identities/ownership, positive coherent ages, unchanged business/probe caps and exact teardown absence. Their bounded activity fragment remains below the existing 65,536-byte journal-line limit. That fragment test does not prove the size of a complete production-sized sample containing all other metrics.

Executed: file-scoped Prettier write/check and zero-warning ESLint on the two maintained TypeScript files; Prettier on this handoff. No tests, semantic typecheck, build, native/Docker/PostgreSQL/network operation or source-hash sweep was executed by this task. The parent owns focused tests, full integration, actual PG17/PG18 SQL/age-format preflight and the complete raw-record size guard. Verify SQL timestamp/null/age behavior against both real server profiles before freezing a candidate; authored pure snapshots are not database evidence.

Ownership of the two implementation files is released to the parent at this handoff. No workload was started and no debt or allocation was released.

## Parent native semantic correction

After the original handoff, the parent added an actual PG17.11/PG18.6 TLS statement-timeout case to `tests/pro/postgres-races.test.ts`. Both real servers report an aborted block with a null `xact_start` and live-transaction flag false before explicit ROLLBACK. The previous validator falsely rejected both snapshots; all six existing races still passed. The preserved run is `docs/evidence/pro/2026-10-27T08-33-06.517Z-postgres-races/`, including raw bounded observations and positive backend-absence cleanup. The validator and the contract above now distinguish this server-reported aborted block from a live transaction. No source deadline, lease, quarantine, debt, idle timeout or final cleanup threshold is changed. Parent execution of the corrected native case and complete frozen qualification remains separately required.
