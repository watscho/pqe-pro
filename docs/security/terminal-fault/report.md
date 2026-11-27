# Security Review: source

## Scope

Static safety review of terminal source-interruption test/watchdog, explicit relevant fixture/profile/retirement integration and release registry/ordering. No fault/helper import or execution.

- Scan mode: repository
- Target kind: directory_snapshot
- Target ID: target_sha256_7179bd5b0f997df08fb0ccce0e15111848871df531715ad2d6196ec2369d3597
- Snapshot digest: codex-security-snapshot/v1:sha256:f8e469bd60aa946bad05603722501a3b4708883870e292cfd879ace7a5a083a4
- Inventory strategy: directory
- Included paths: .
- Excluded paths: none
- Artifacts reviewed: artifacts/handoff.md, artifacts/plan-tests.log, artifacts/syntax.log, artifacts/input-hashes.json

Limitations and exclusions:
- 60-file snapshot contains supporting imports, not a new whole-runtime security audit.
- No independent baseline subworker under explicit no-additional-agent scope.
- No Docker/PG/network/native/fault/build/fullchecks; completeRC not certified.
- Excluded src/\*\*: Supporting fencing/settlement integration only; no fresh whole-runtime audit.
- Excluded src/\*\*: Supporting retirement/fencing imports only; no new whole-runtime assessment.

### Scan Summary

| Field | Value |
| --- | --- |
| Scan outcome | completed |
| Reportable findings | 0 |
| Severity mix | none |
| Confidence mix | none |
| Coverage | partial |
| Validation mode | Static source tracing; node --check; six pure plan contracts in separate disposable copy |

Canonical artifacts: `scan-manifest.json`, `findings.json`, and `coverage.json`. This report is a deterministic projection of those files.

## Threat Model

Operator-only LAST qualification deliberately sends SIGINT to exactly owned candidate PG17/18 source container PID1, observes original SQL promises and retained allocation, and restores the same source via detached watchdog. Static-only review; no faults executed.

### Assets

- Only owned candidate source availability; preserved data/volumes; controller/provider/unrelated DBs excluded; exact generation allocation and unidentified-intent debt; honest failed/pass evidence.

### Trust Boundaries

- tests/pro/postgres-restore-watchdog.mjs:16-33 gates candidate qualification/evidence/lock/profile and pinned pg; :73-150 binds exact container/image/labels/mounts/port/daemon before signal/start.
- tests/pro/postgres-restore-watchdog.mjs:153-222 verified-TLS least-privilege diagnostics and exact PID/backend-start wait witnesses; :250-420 owns restore timers, IPC and strict message command processing.
- tests/pro/postgres-interruption.test.ts:222-243 restore fallback records original failure before replacement; unknown-intent retirement/fixture-close assertions retain13source6provider allocation.
- scripts/qualification/plan.mjs:18-20 appends terminal after bothsoaks; tests/pro/suite-registry.mjs binds only explicit terminal selector.

### Attacker Capabilities

- Malformed IPC/profile/evidence and stale/mismatched source observations considered. Caller already requires private project/Docker operator authority; no public remote fault endpoint introduced. Same-authority operator changing files/daemon is not invented privilege escalation.

### Security Objectives

- Never target another container/DB or bootstrap/reset; owned SIGINT only; detached8s safety restore and12s cutoff; preserve primary failure and physical/debt uncertainty; no business replay; terminal executed after all nominalwork.

### Assumptions

- Static-only no-import/no-execution fault boundary. No native timing/process-loss guarantee from source review.
- Existing fixture/fencer/store/probe imported code reviewed only for relevant retirement/settlement integration, not complete runtime reassessment.
- No independent baseline worker because further agents forbidden. Sequential audit fallback.
- Docker unavailable/original storage unavailable can make restoration unconfirmed and remains hard failure. Clock/timer scheduling is not proof of source settlement.

## Findings

### No findings

No reportable findings survived the canonical discovery, validation, and reportability gates.

## Reviewed Surfaces

| Surface | Risk Area | Outcome | Notes |
| --- | --- | --- | --- |
| Owned source target and pre-signal guards | not recorded | No issue found | Candidate-only pg17/18 fixed loopbackprofiles and database; project/run/evidence/lock binding; immutable container/image/labels/volumes/SIGINT/PID1; verifiedTLS source marker/role/version/read-only; exact originalSQL PID/start and durableintent witnesses required before signal. |
| Detached restoration, strict IPC and fallback failure taint | not recorded | No issue found | Owned8s/12s timers and boundedDocker calls; no SIGKILL/bootstrap/reset/alternate source; original failure recorded before restore-onlyfallback; original business promise allSettled no replay; static-only assurance, native timing unproven. |
| TF-01: expected debt masks unrelated fixture cleanup failures | not recorded | Needs follow-up | Qualification correctness/safety blocker, no production exploit established. postgres-interruption.test.ts:367-375 accepts generic APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED then checks only workerledger; finally460-467 accepts samecode. application-fixture.ts:464-539 aggregates all close/fencing errors under samecode, including providerOwner.close() failure PROVIDER_FIXTURE_FENCING_UNCONFIRMED at provider-fixture.ts:308-332. Unknownworker13/6charge can remain correct while unrelatedteardown fails and campaign passes. Require structured exact-generation cleanup proof and pure negative classifier cases; see artifacts/handoff.md. Evidence: artifacts/handoff.md |
| Unknown intent retention and independent settlement boundary | not recorded | No issue found | Exact unknownrows preserved, orphanworker source13/provider6charged, retirement failsclosed; knownretirement uses trustedfence and positivesourceprobe; independent originalbackend absence doesnotrelease unknownintent. |
| LAST-only registry and release ordering | not recorded | No issue found | Only terminalselector registered, helper excluded; releaseplan finalPG17soak/PG18soak/terminal; component doesnotrunterminal. Sixpurecontracts pass, zero skips/failures; helper syntaxpass without import/execution. Evidence: artifacts/plan-tests.log, artifacts/syntax.log |

## Open Questions And Follow Up

- TF-01 must be fixed before actual native campaign acceptance.
- Actual watchdog parent/IPC loss and3s/8s/12s source restoration timing are unexecuted native gates.
- No complete candidate freeze or final RC security certification from this bounded delta.
- Qualification safety blocker TF-01: generic expected-debt error also wraps unrelated fixture teardown failures; parent must distinguish exact expected worker retirement refusal from fencing/provider/authority/probe/admin/coordination-close failures.
  - Follow-up prompt: Review deferred unit tf-01-cleanup-classification and close its stated proof gap. Paths: tests/pro/postgres-interruption.test.ts, tests/pro/application-fixture.ts.
