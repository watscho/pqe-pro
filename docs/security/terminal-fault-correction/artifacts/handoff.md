# TF-01 cleanup classification correction review

Date: 27 October 2026 (Asia/Tbilisi). Scan `0fd3a596-0afe-46c9-987b-0c979a8dc264`.

## Decision

**TF-01 is corrected for this exact five-file checkpoint under static source review and seven passing pure cleanup tests.** No new reportable security vulnerability or unresolved correction-scope blocker was established. This does not turn the earlier sealed terminal-fault review into a pass: that report remains historical and unchanged. This is not final-candidate security certification or RC readiness.

## Exact snapshot and scope

Regular-file-only immutable snapshot: `.runtime/security-terminal-fault-correction/source`.

Plugin snapshot: `codex-security-snapshot/v1:sha256:327ab1ebcdc5c29c48f369c8ea8a3920d036fe4fa945cce98f047aab58651369`.

Local input-map SHA-256: `ba44172df97e199f5c535f299dc8650f8aea0c28997de8e9bf5f8a4517f2fdee`.

Reviewed all five requested files: `tests/pro/application-cleanup.ts`, `tests/pro/application-fixture.ts`, `tests/pro/postgres-interruption.test.ts`, `tests/pro-application-cleanup.test.ts`, and `docs/operations/terminal-cleanup-classification.md`. Supporting source-probe/provider-port contracts were read statically only. Fixture integration was also compared with the prior immutable terminal snapshot to check that operation ordering and ownership stayed intact. No native module was imported into a test process.

## Why the original false pass is closed

The classifier now accepts only a validated error issued by the pure module, for the exact fixture owner and worker generation. A plain generic error, lookalike object or forged prototype cannot provide that attestation. Strict schemas bound arrays/strings, reject unknown fields/stages, duplicate worker generations and duplicate stage/generation outcomes, reject foreign stage generations and worker fence tuples, clone the input and deeply freeze the full report/error.

There is one authoritative failure array. The expected case requires exactly one failure: `worker_retire`, exact worker generation, `UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED`. It also requires one unretired worker, positive exact-binding trusted fence, confirmed provider fencing and the complete ordered success sequence: authority; worker draining/stop/fence/orphan/fallback fence; coordination/source probe/PostgreSQL probe/agent/admin/provider closes. Missing, extra, duplicated, reordered or foreign evidence rejects. Thus a positive fence or outer message cannot hide an additional provider/authority/probe/admin/coordination/evidence-write failure.

Fixture observation awaits each operation, records its success or sanitized failure and continues remaining closes. Unexpected worker errors outside an observed step receive worker_cleanup. Worker fence proof is recorded only after the actual trusted fencer resolves and exact-binding validation succeeds. Provider confirmation is set only after providerOwner.close() resolves. A cached prior worker receipt cannot excuse a failed fallback because that failure remains an additional array item and required success is missing.

Evidence-write failures are appended before creating the immutable error. Invalid report construction returns an untyped generic failure, which the predicate rejects. Both the terminal expected-debt branch and its finally branch call the same strict predicate with fixture.ownerId and the actual worker generation. Rejected typed reports remain available in failure evidence rather than being flattened into the outer string.

## Ownership and preserved behavior

The original `closing ??= (async () => { ... })()` remains the sole close promise; close() returns it directly. Repeated calls reuse the same settlement and do not start another teardown or write-once report. The public retire(worker, graceful) shape remains unchanged. Observed retire retains draining -> optional stop -> trusted fence -> orphan -> store retirement order; the existing fallback fence remains and its failure stays visible.

No source-signal/watchdog deadline, business replay, debt-clear permission, source/provider allocation, journal reset or production module change is introduced by the reviewed correction. Exact worker ledger/unknown-row/13+6 allocation assertions remain additional to the stronger cleanup proof.

## Executed verification

Only a separate disposable execution copy ran:

```sh
node --test --test-concurrency=1 tests/pro-application-cleanup.test.ts
node --check tests/pro/application-cleanup.ts
```

Seven pure tests passed; zero failures/cancellations/skips;130.963375ms. Syntax check passed. The runtime test import is only application-cleanup.ts and its pure validation dependency. Tests cover expected debt alone, every mixed cleanup stage, wrong-stage/same-code errors, missing/reordered success, unconfirmed fencing, unrelated workers, generic/foreign/forged errors, malformed/duplicate/foreign reports, all fence binding fields and immutable snapshots.

All five captured input hashes were checked before snapshot creation and again after verification. Additional agents were forbidden, so sequential review fallback was used without claiming an independent baseline subworker.

## Residual limits and parent handoff

The classifier consumes a trusted fixture-produced attestation. Its structural receipt validation does not cryptographically verify a Docker proof or independently establish physical settlement; those remain the existing trusted-port/native responsibilities. Provider confirmation relies on the existing provider close contract, not this pure module discovering runtime state.

The seven tests do not execute real fixture close, concurrent native close calls, provider fencing, PostgreSQL cleanup, source interruption or watchdog process-loss timing. Those parent-owned gates remain unexecuted by this review. Bind the final source/config/qualification/package/image identities after integrating this correction and rerun the appropriate parent quality and ordered native qualification. Do not infer final performance/soak/security/RC completion.

Earlier sealed reports are preserved. Keep generated canonical files and artifacts in this correction directory byte-identical; maintained root handoff remains independently editable. No Docker/PG/browser/network/fault/build/full-check command, external message, publication/deployment or shared maintained-source edit occurred.
