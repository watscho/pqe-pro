# Candidate PostgreSQL source interruption: design and execution blocker

Date: 27 October 2026. Disposition: **source-backed design only; native interruption is not authored or executed**. This checkpoint changes only this document. No Docker/native/database/network/build/full-check/migration command was run. No source, fixture, watchdog, script, manifest, volume, journal, reservation or existing failed campaign was modified.

`tests/pro/postgres-interruption.test.ts` is deliberately **not created** and no skipped/passing placeholder test is registered. The current ports cannot guarantee a self-contained source outage followed by normal zero-debt fixture teardown. Adding a helper that asserted successful cleanup or cleared unknown intents would contradict the approved ownership contract. The parent explicitly permitted stopping at this concrete blocker instead of adding an unsafe helper.

## Why an interrupted source can leave a permanently charged generation

The following are implementation facts, not speculation about a completed fault run:

1. [PostgresSource.start](../../src/execution/infrastructure/postgres/source.ts) obtains a real business client, records its PID/backend-start identity through `context.acquired`, and then runs the scoped read-only transaction. Failure destroys an uncertain/cancelled client and invokes `#absent` to observe the original backend independently. Logical query rejection and cancellation transport closure are not settlement proof.
2. [PostgresSource.#absent](../../src/execution/infrastructure/postgres/source.ts) first persists a separate physical `data.probe` intent through `PhysicalOperations.run`. It then connects its probe client and reads that probe's own PID/start metadata **before** calling `context.acquired`. During a source outage, connection or metadata retrieval can fail first. The callback returns `SETTLEMENT_PROBE_UNCONFIRMED` debt with no acquired probe identity.
3. [PhysicalOperations.run](../../src/execution/application/physical-operations.ts) intentionally marks a failed started callback as debt, durably settles that report and increments physical debt. `workStarted=true` means the infrastructure callback was entered; it cannot prove that an unsuccessful transport acquired no remote resource. No timer or later successful health request clears this debt.
4. The cancellation callback in `PostgresSource.start` also uses a separate physical `data.cancel` intent. Its callback attempts verified TLS cancellation but does not publish a backend identity for the cancellation transport. A failed cancel transport can therefore leave another unidentified charged intent. This is distinct from the original business backend, even if that business PID was positively known before the outage.
5. [PostgresSource.close](../../src/execution/infrastructure/postgres/source.ts) refuses closure while active/cancel/source/physical debt remains. `healthy()` requires verified state and zero source/physical debt. The adapter has no generic owner reconciliation/reset API that could make these unknown acquisitions known after restart.
6. [PostgresCoordinationStore.retire](../../src/execution/infrastructure/coordination/postgres-store.ts) verifies the trusted runtime receipt, loads every unsettled operation and rejects **any** missing resource identity with `UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED`. This occurs before source absence probes and the transactional retirement mutation. A new epoch, fenced worker, restarted database or currently empty `pg_stat_activity` does not bypass it.
7. [PostgresSettlementProbe](../../src/execution/infrastructure/coordination/postgres-settlement.ts) verifies known exact server/database/role/PID/start tuples. It is not a trusted postmaster-epoch/unknown-acquisition settlement attestation. An uncertain observer failure also permanently fences that probe allocation until its controller is fenced; automatic reconnect/release is intentionally absent.
8. [applicationFixture.close](../../tests/pro/application-fixture.ts) attempts trusted retirement, fences owned workers on failure, closes known resources independently, saves its cleanup disposition and throws `APPLICATION_FIXTURE_DEBT_REMAINS_CHARGED` if recovery is unconfirmed. It does not and must not remove the generation, allocation, operation, outcome or fencing journal to make teardown pass.

The uncertainty is **possible, not guaranteed for every timing**. A very short outage may restore the source before a probe or cancel acquisition fails; if every unsettled acquisition is positively identified, existing trusted fencing and exact source settlement may permit retirement. The campaign must classify what actually happened. It cannot assume the fortunate timing in advance, repeatedly restart until it gets it, ignore a failed acquisition, or use the original SQL PID as the identity of its independent cleanup probe/cancel transport.

## Qualified outcome policy required before authoring the fault

A future source-fault campaign must freeze one of these evidence dispositions before execution, without relaxing the existing production invariants:

| Actual state                                                                                                                                                        | Valid disposition                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Source restored and identity verified; all original operations settled/identified; trusted worker fencing and positive source proof permit transactional retirement | Record known-settlement recovery and zero released-generation allocation only after the existing ports positively prove it                                                                                    |
| Source restored but one or more probe/cancel/acquisition intents remain unidentified or source proof is unavailable                                                 | Record **expected fail-closed retained debt**; readiness/admission stay closed for the affected worker; exact generation/source/provider reservations remain charged; retirement refusal is required evidence |
| Source target/restoration identity cannot be verified, restore watchdog fails or other resources are unaccounted                                                    | Campaign failure; preserve all evidence/debt and stop the queue for explicit owner recovery                                                                                                                   |

An expected retained-debt result may pass the narrowly declared _safety assertion_ while still leaving an operationally unusable slot. It is not zero-debt cleanup, a successful normal fixture close, complete source-recovery certification or permission to continue nominal qualification on the same envelope. The complete program's gates must describe this distinction honestly.

A dead worker's reference allocation is13PostgreSQL units and6strict-provider units. Retirement is whole-generation, so even an otherwise quiet provider allocation remains charged if that generation cannot retire. The exact retained values and all source/operation IDs must be read from the control store;13/6 is the configured reference grant, not permission to fabricate a result.

## Scheduling: LAST after all nominal and capacity work

A campaign that accepts unidentified debt must run **last** on this qualification set: after normal regressions, packaging/image checks, rolling/fleet qualification, all comparisons/stress/skew and both uninterrupted PG17/PG18 soaks. An orphan occupies the shared surge/debt slot and can block replacements. Multiple retained generations reduce remaining total admission slots and can prevent the three-worker reference profile entirely.

PG17 and PG18 have different physical source servers but share the candidate control/provider environment. Finishing a fault against one source does not isolate its retained generation from the shared generation/provider budget. Plan both terminal fault outcomes together, not as two harmless independent resets. Do not run one fault between the two soaks or assume a fresh application process restores the original budget.

The existing failed historical component campaign remains charged on its stopped original physical servers. It is not a cleanup target or spare budget. No additional arbitrary qualification-set name, cloned ledger, reset volume, recreated server UUID or changed role privilege is authorized here.

## Future target and pre-fault proof contract

Before a parent-reviewed executable test is accepted, it must require all of the following:

- Explicit `PQE_PRO_QUALIFICATION_SET=candidate-20261026`, parent-owned unique evidence directory and exclusive source-frozen runner lock. The historical default `component` is not a destructive fallback.
- One exact allowlisted source profile: PG17 at candidate loopback port56532 or PG18 at57532, database `pqe_pro_source`. The candidate control port58532, provider, legacy `127.0.0.1:55432/pqe_local_test`, arbitrary DSNs and unrelated Docker resources are forbidden targets.
- Current local Docker runtime/daemon identity, immutable container ID, pinned image reference **and resolved image ID**, project/profile/server UUID/qualification-set labels, exact loopback port binding, expected PostgreSQL command/stop signal and exact existing volume/mount identities.
- Live verified-TLS database identity: server marker UUID, database, major/exact version, read-only business role and pinned driver. Persist only bounded nonsecret identity/configuration hashes; never owner/reader passwords or full container/configuration dumps.
- One required-root/optional-query witness with independently observed original SQL PID/backend-start, database/role/application-generation and real active statement state. Require the corresponding control operation to be `running` with the exact acquired identity already committed. Queue entry or a locally incremented counter is not that witness.
- An original business call held by a qualified bounded mechanism long enough to establish the witness. Any relation lock or fault-control latch must be explicitly scoped/reviewed and preserve existing deadlines. Raising timeouts, substituting an unbounded query, changing the business reader or faulting an unrelated backend is forbidden.
- A prearmed, separately owned bounded restore watchdog acknowledged before any source signal, plus the normal owner `finally` path. The watchdog must be able to restore only the exact original source target if the initiating handler/test dies. A timer inside the coroutine under test is not independent failure containment.

No command or watchdog implementation meeting all these preconditions is added in this checkpoint. A successful preflight must precede every mutation; failure means no fault.

## Source interruption and restoration requirements

The least broad proposed outage is an explicitly reviewed fast PostgreSQL stop of the exact guarded source container, followed by starting that **same** existing container. Do not silently add a forced SIGKILL fallback, network manipulation, disk changes, volume deletion, recreate/bootstrap path or control/provider stop. The parent must decide and freeze the exact signal/stop semantics, maximum downtime and restore deadline before authoring or execution.

During outage the observer must retain original promises, independent source leases, cancellation/probe intents and generation allocations. No business retry/replay is introduced. New requests must fail closed when source/physical debt makes readiness false; existing pending cells resolve through the declared failure contract when transport permits. Neither a failed cancel request nor a driver read timeout releases physical capacity.

Restore must revalidate offline immutable identity/mounts before `docker start` of the original ID, then verify the original cluster's TLS/database/server marker/version and volume identity once it accepts connections. The previous PostgreSQL process/backend identities are expected to be gone; that fact alone cannot identify or settle an unknown acquisition in the current contract.

Do **not** use `profiles.main("up", ...)` as an unqualified recovery helper. Its existing `up` path can create metadata, roles and source schema when an identity table is absent. Recovery must not bootstrap, reseed, migrate or create privileges if the expected identity is missing. Missing/corrupt identity is failure to preserve for explicit owner investigation.

The restore watchdog and owner restore path must coalesce idempotently, preserve the same target, record both attempts and stop retrying at a fixed bound. Restore observations are infrastructure readiness checks, not business retries. Watchdog acknowledgement, immutable target binding, original stop/start result, independent final source identity and every residual intent/allocation belong in append-only English evidence.

## Why convenient alternatives do not close this gate

- Fencing the application **before** stopping PostgreSQL can prevent that worker from creating new unidentified cleanup work and make known-backend retirement easier. It tests a fenced-worker/database restart sequence, not a live adapter reacting to source loss; it cannot replace the requested boundary.
- Interrupting only one known business socket or `pg_terminate_backend` exercises a narrower source/connection failure and may keep the probe service healthy. It is a different qualified scenario, not whole-source interruption.
- A rapid stop/start that happens to beat probe acquisition timeout is a valid observed known-settlement result if all proofs hold. It is not guaranteed rollback-safe cleanup for every outage.
- Adding `acquired` with an invented null PID, interpreting timer expiry as no dispatch, reusing the business PID for a probe/cancel, or calling `settle` from test code to erase unknown work would manufacture proof and is prohibited.
- A new current backend absence query or worker Docker receipt is not the missing trusted source-epoch/unknown-acquisition receipt. Any such production port/design change requires a separate domain/authority contract, review and conformance suite; it is outside these two authoring paths.

## Parent decision and integration handoff

Choose explicitly between:

1. A terminal **LAST-only expected fail-closed campaign**, reviewed with its possible permanent13/6per-generation retained cost and preserved unusable shared slot; or
2. A separately specified production ownership/settlement extension that can positively resolve the relevant acquisition identities without weakening the approved requirement that unidentified acquisitions remain charged.

Only after that decision should a parent-reviewed `tests/pro/postgres-interruption.test.ts` and independent restore watchdog be authored. The selector must remain terminal in the parent runner/CI queue, with separate PG17 and PG18 source identities and an outcome policy that never calls missing cleanup a clean teardown. Unconfirmed restore or watchdog failure must remain a hard failure, not an expected-debt pass.

This design does not mark a gate passed or request permission for a Docker action. The authoring task's explicit boundary is reached: current source contracts cannot guarantee safe self-contained zero-debt cleanup for the requested live outage. Source-backed blocker evidence is complete; no executable native fault or skipped proxy test has been introduced.
