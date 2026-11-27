# Terminal PostgreSQL fault safety review

Date: 27 October 2026 (Asia/Tbilisi). Scan `5491e117-9d1c-4849-972e-14b82b9c27c2`. Static-only independent review of the LAST-only terminal interruption test/watchdog and relevant fixture/profile/retirement/registry/plan integration. No actual fault, helper import, Docker, PostgreSQL, network, build or full-suite command was executed.

## Acceptance blocker: TF-01 — generic cleanup failure can be accepted as expected debt

The expected-retained branch at `tests/pro/postgres-interruption.test.ts:367-375` accepts `APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED` from fixture.close(), sets closed=true, then verifies only worker ledger state and allocations. The finally path at lines460-467 accepts the same generic code again when expectedRetained is true.

But `tests/pro/application-fixture.ts:464-539` aggregates every cleanup failure under that code: failed authority observation, worker fencing, coordination.close(), source probe close, admin connection close, and providerOwner.close(). Provider fixture close can specifically fail with `PROVIDER_FIXTURE_FENCING_UNCONFIRMED` (`tests/pro/provider-fixture.ts:308-332`). Those failures are saved in cleanup JSON, then collapsed into the same outer error.

Therefore an unknown worker intent can coexist with an unconfirmed provider fence or another cleanup failure while this new terminal campaign still reaches passed=true. The worker orphan/unchanged unknown rows/13+6 allocations can all remain exactly as asserted; they do not prove that unrelated teardown succeeded. This contradicts the terminal operations handoff's requirement that any other cleanup failure is a hard campaign failure.

This is a **qualification correctness/safety blocker**, not an established production exploit: no lower-privilege attacker path is claimed. Do not treat the authored terminal test as ready for a successful native acceptance result until the classification is fixed.

Concrete parent fix: expose or read a structured cleanup result tied to the exact fixture and worker generation. Permit only the exact expected unidentified-acquisition retirement refusal for the identified worker; require successful trusted worker/provider fencing and all infrastructure closes. Reject every unrelated or missing/uncertain cleanup result. If consuming cleanup JSON, validate the exact owned file identity/run/worker binding and full failure array; do not pick an arbitrary newest record or accept a generic error string. Add a **pure** classifier regression proving that expected unknown debt alone is accepted but unknown debt plus provider-fencing, authority, probe/admin/coordination-close failures or malformed/missing evidence is rejected. Preserve all failure evidence and charged capacity.

## Controls established from source

- Candidate-only profile guard, project/evidence realpaths, matching run UUID/suite/shared-lock target and pg8.23.1 pin precede fault work.
- Only pg17/pg18 candidate profiles are admitted, with fixed loopback56532/57532 and pqe_pro_source. Ambient Docker overrides are rejected by the profile import. Immutable container/image, project/profile/server/set labels, exact two volume mounts/flags, restart policy no, SIGINT stop signal and local Unix Docker endpoint are rechecked.
- Source diagnostics use verified TLS, fixed reader identity, read-only mode, server marker/database/version, encryption and non-superuser/non-bypass facts. Initial postmaster binding is written once. Two actual SQL PID/backend-start lock-wait tuples and committed operation identities are checked before the source signal; Docker identity/PID1/SQL guard reads are concurrent but all mandatory.
- The signal is only SIGINT to the selected container; there is no source SIGKILL escalation, bootstrap/up/reset/reseed, arbitrary DSN or alternate database target. Restoration starts the exact existing container after revalidation.
- A detached helper owns8s safety restoration and12s cutoff. Docker subprocess calls have1000ms/remaining-deadline limits. Parent restoration normally follows the intended3s interval. Source restoration precedes fixture teardown.
- Strict IPC messages distinguish arm/interrupt/restore/finish. Restore coalesces concurrent owner/watchdog attempts. Primary restoration failure is explicitly retained in failures before restore-only fallback, so fallback cannot turn that primary failure into a campaign pass.
- The original business promise is observed immediately with allSettled and is never replayed. Unknown ownership requires readiness503; retirement refusal plus unchanged unknown rows, orphan state and13source/6provider allocation is explicitly checked. Positive source-backend absence does not clear unknown intent.
- Registered selector is exactly postgres-interruption-terminal; helper is not a test. Pure release-plan assertion requires final three steps PG17soak,PG18soak,terminal. Component verification does not schedule this fault.

## Verification and exact scope

Regular-file-only immutable snapshot: `.runtime/security-terminal-fault/source`,60files including explicit supporting imports. Plugin digest `codex-security-snapshot/v1:sha256:f8e469bd60aa946bad05603722501a3b4708883870e292cfd879ace7a5a083a4`. Local input-map digest `e0b864fad8a7335e3ea3f98c365e8b195b3800886ddf8fb71c46e8000a2bbf01`. An initial snapshot collector matched a quoted negative-fixture import string; it stopped before registration, then was narrowed to real static imports. No socket or generated runtime data entered the registered snapshot.

In a separate disposable execution copy, only these allowed checks ran:

```sh
node --check tests/pro/postgres-restore-watchdog.mjs
node --test --test-concurrency=1 tests/qualification/contracts.test.mjs
```

Syntax check passed. Six pure plan/archive/lock/gate contracts passed, zero failures/cancellations/skips,297.714208ms. These checks neither import nor execute the fault test/helper. No independent baseline subworker was started because additional agents were forbidden; sequential review fallback is disclosed.

## Remaining native proof and final bindings

TF-01 must be corrected and reviewed before native acceptance. Actual two-profile fault timing, detached survival after parent/IPC loss, cutoff behavior, restored postmaster/TLS identity, positive original-backend absence, real known-settlement retirement and expected unknown-debt branches remain unexecuted.8s/12s timers are source policy, not demonstrated restoration guarantees; Docker or storage loss must remain unconfirmed and charged. Keep the200ms SQL lock timeout and existing deadlines; a slow-host preflight failure must remain evidence.

The final candidate must bind reviewed source/fixtures/plan/configuration and package/image identities after any fix. Keep all earlier sealed reports immutable. The current review is partial outside this bounded terminal delta, provides no complete RC/security certification and does not approve running this terminal fault before nominal campaigns and both uninterrupted soaks.

Generated canonical files and artifacts must remain byte-identical. Parent formatting integration should exclude this exact generated child subtree while keeping the maintained root handoff checked.
