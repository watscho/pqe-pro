# Terminal cleanup classification fix

Date: 27 October 2026. Addresses qualification correctness/safety blocker TF-01 from the independent terminal-fault review. This checkpoint implements and purely tests the fix; independent re-review and complete parent-owned quality/native qualification remain pending. It does not authorize or execute the terminal interruption campaign.

## Concrete change

`tests/pro/postgres-interruption.test.ts` no longer accepts a cleanup failure by matching the generic `APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED` string. Both its expected-debt path and finally path require `isExpectedUnidentifiedWorkerDebt(error, { fixtureOwnerId, workerGeneration })`. Accepted structured reports are saved into campaign evidence. Rejected typed cleanup reports are also preserved in the campaign's failure records, so a failed cleanup evidence-file write cannot reduce an unrelated cleanup failure to the outer message alone.

The fixture exposes its exact existing owner UUID as `ownerId`; this is the same UUID used in its write-once cleanup evidence filename. Every worker retains its own generation/binding. The public `retire(worker, graceful)` call shape is unchanged. The original `closing ??= ...` promise remains the single idempotent close operation; repeated calls observe the same success/rejection and perform no second teardown or evidence overwrite.

## Typed report and error contract

`tests/pro/application-cleanup.ts` imports only the pure validation library. It does not import a fixture, fault test/helper, Docker, PostgreSQL or production runtime. It provides:

- `validateApplicationCleanupReport(raw)`: strict bounded schema, cross-field binding/generation/duplicate checks, cloned deeply frozen output.
- `validateTrustedWorkerFence(binding, receipt)`: structural/exact-binding validation of the receipt returned by the actual trusted port. It performs no cryptographic or runtime fencing itself.
- `ApplicationFixtureCleanupError`: immutable typed error with the validated complete report. Its outer message remains exactly `APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED` for existing callers. Invalid report construction throws the same generic outer message without minting a typed attestation.
- `getApplicationCleanupReport(error)`: retrieves only a validated report from an error issued by this module. Plain objects, generic errors and forged prototypes yield null.
- `isExpectedUnidentifiedWorkerDebt(error, expectation)`: strict terminal-only expected-debt classifier.

Report version 1 binds `fixtureOwnerId`, every worker's full binding/retired state/trusted fence receipt, the owned provider binding/provider ID/fencing confirmation, completed stages, the **single full failures array**, and `unconfirmedCapacityReleased: false`. Arrays are bounded and duplicate worker generations or stage/generation outcomes are rejected before any identity lookup can hide them. Unknown keys/stages, foreign receipt tuples and foreign stage generations are invalid.

There is no independent failure summary whose contents can diverge from the actual failures array. One observer records each awaited stage's success or exact sanitized failure; all remaining closes continue after failure. An unexpected worker error outside an already observed step receives its own `worker_cleanup` failure. An evidence-write error is appended to the same list before the immutable error report is created. Schema-invalid evidence never qualifies as expected debt.

## Exact acceptance condition

Only a report for the expected owner with **exactly one expected, unretired worker** can qualify. Its trusted receipt must be present, use action `fenced` and match generation/runtime/container/artifact fields exactly. Its sole failure must be:

```json
{
  "stage": "worker_retire",
  "generation": "<exact expected worker UUID>",
  "code": "UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED"
}
```

The completed stages must be present exactly once and in the actual expected order: successful authority observation; worker draining transition, stop, trusted fence and orphan transition; successful fallback trusted fence following the refusal; then coordination close, source-probe close, PostgreSQL-probe close, HTTP-agent close, admin close and provider close. Missing, duplicated, reordered, unrelated or unexpected outcomes reject. A different error code or the same code attributed to any other stage rejects. An additional worker, retired worker, missing receipt or unconfirmed provider also rejects.

Worker receipt capture occurs only after `await fencer.fence(worker.binding)` succeeds and binding validation succeeds. It is never inferred from zero counters, process absence, cached report booleans or ledger state. The fixture's prior fallback fencing attempt is preserved; failure of that fallback remains an additional failure even if a previous receipt exists.

Provider confirmation is set only after `await providerOwner.close()` resolves. The unchanged provider port's existing contract requires its actual trusted fencing of every owned binding and completion of its admin close before resolving. The classifier additionally requires the successful provider-close stage and rejects every provider-close failure, regardless of message or any misleading positive boolean. No provider fixture or trusted fencing implementation was edited.

The pure classifier validates the fixture's recorded attestation; it does not independently execute or reverify a Docker receipt. Actual receipt authenticity and physical settlement remain responsibilities of the existing trusted ports and native qualification.

## Ownership and preserved safety boundaries

Unknown operation intents, source/provider allocations, orphan generations, journals and all failed evidence remain charged/preserved. The patch adds no retirement permission, debt clearing, timeout, retry, database call, signal target or watchdog change. Actual stop/fence/retire operation order remains the original sequence. The terminal's ledger/unknown-row/13+6 allocation and independent backend-absence assertions remain in place; the new report is additional cleanup evidence.

Changed paths are limited to:

- `tests/pro/application-fixture.ts`: owner/report production and observed cleanup/fence proof recording.
- `tests/pro/application-cleanup.ts`: pure schemas, immutable report/error and strict classifier.
- `tests/pro/postgres-interruption.test.ts`: both expected-debt acceptance paths and full rejected-report retention.
- `tests/pro-application-cleanup.test.ts`: seven pure regression cases with multiple stage/corruption witnesses.
- This document.

No production `src/`, compiled modules, package, image, provider fixture, shared config/plan/status or sealed security report was edited. Production 97-module/package1692/image3fb bindings were not rebuilt or requalified by this track.

## Executed focused checks and handoff

These pass:

```sh
node --test tests/pro-application-cleanup.test.ts
node_modules/.bin/eslint tests/pro/application-cleanup.ts tests/pro/application-fixture.ts tests/pro/postgres-interruption.test.ts tests/pro-application-cleanup.test.ts --max-warnings 0
node_modules/.bin/prettier --check tests/pro/application-cleanup.ts tests/pro/application-fixture.ts tests/pro/postgres-interruption.test.ts tests/pro-application-cleanup.test.ts docs/operations/terminal-cleanup-classification.md
node_modules/.bin/tsc --ignoreConfig --noEmit --strict --noUncheckedIndexedAccess --exactOptionalPropertyTypes --useUnknownInCatchVariables --noImplicitOverride --noFallthroughCasesInSwitch --noUnusedLocals --noUnusedParameters --verbatimModuleSyntax --erasableSyntaxOnly --allowImportingTsExtensions --module NodeNext --moduleResolution NodeNext --target ES2023 --lib ES2023 --types node tests/pro/application-cleanup.ts tests/pro/application-fixture.ts tests/pro/postgres-interruption.test.ts tests/pro-application-cleanup.test.ts
```

Seven tests pass with no skips/failures. They prove expected debt alone is accepted; debt plus authority, worker-fence/fallback/stop/transition/unexpected-worker, coordination, both probe, agent, admin, provider-fencing or evidence-write errors rejects; wrong-stage/same-message errors reject; missing/reordered success evidence, missing fencing and unrelated workers reject; generic/foreign/forged errors reject; malformed/missing/duplicate/foreign records reject; every receipt binding field is checked; validated snapshots remain immutable. Initial typed-lint and fixture-order mistakes were corrected without disabling checks or weakening assertions.

The TypeScript command resolves the selected files statically with strict settings and emits nothing. The only runtime test import is the new pure cleanup module. The fault test, fixture and watchdog were never imported/executed by a Node test process; no native/Docker/PG/network/full check/build/pack command ran.

Parent next steps: review this patch, rerun complete quality/tests/build as appropriate, bind the changed qualification inputs to the candidate, and request independent validation of TF-01. Preserve old sealed review/evidence. Actual terminal fault acceptance still requires the ordered parent-owned native campaign after the nominal campaigns and both uninterrupted soaks. Editing stops at this concrete handoff.
