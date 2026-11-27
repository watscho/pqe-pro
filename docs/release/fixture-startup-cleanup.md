# Fixture startup ownership cleanup

## Trigger and scope

The image-backed distributed attempt at `docs/evidence/pro/2026-10-26T23-07-20.287Z-distributed/` failed before `applicationFixture` returned. The provider failed readiness, and the caller had no returned fixture to close. Its provider owner/admin client had already been acquired outside a startup cleanup guard, leaving a host handle alive.

This change fixes that pre-return ownership leak. It does not establish the underlying provider startup cause or relabel the failed attempt. The parent independently fenced the original owned provider through its signed journal and observed no provider generation/operations/backend ownership for that binding. Those recovery observations and all existing failed evidence remain unchanged.

The previous frozen source was `2777186eeba30e59d23958371f3dfde0b1bf71f3fae318b668485124fca1f76a` with 591 inputs. These maintained fixture changes require a new parent-owned freeze before qualification. No source-bound checkpoint document or old artifact was edited.

## Changed files

- `tests/pro/fixture-startup.ts`: small fixture-only startup ownership guard and sequential attempt-all release helper.
- `tests/pro/application-fixture.ts`: immediate cleanup registration for each acquired resource; existing successful-return close/reporting uses the same idempotent release callbacks.
- `tests/pro/provider-fixture.ts`: owns admin closure before connection/startup work, owns its agent immediately, and independently attempts all local/resource cleanup even if trusted runtime fencing rejects.
- `tests/pro-fixture-startup.test.ts`: seven pure fault-injected ownership tests.
- This English handoff.

No production `src`, manifests, collectors, build/image tools, configuration, existing evidence or peer-owned file changed. No delegation or cross-chat message was sent for this task.

## Ownership model

`withFixtureStartup` registers compensation immediately after each successful acquisition and before the next await. Failure attempts every registered action in reverse acquisition order. Clean compensation rethrows the exact original startup failure. Mixed failures raise `FixtureStartupCleanupError`, preserving the original cause and each failed release/stage rather than replacing the original failure or silently dropping later errors.

Every registered release returns one cached promise, including rejection. Successful construction transfers ownership to the returned fixture without releasing resources. Normal close reuses those callbacks; concurrent/repeated calls do not run the underlying release twice or retry an uncertain action.

Application acquisition/release registration:

| Acquired resource               | Registration boundary                                                        |
| ------------------------------- | ---------------------------------------------------------------------------- |
| Provider owner                  | Immediately after `providerFixture` returns, before `providerOwner.launch()` |
| PostgreSQL settlement probe     | Immediately after construction                                               |
| Source settlement probe/agent   | Immediately after construction                                               |
| Application control/store owner | Immediately after `applicationControl` returns, before budget configuration  |
| Application HTTPS agent         | Immediately after construction                                               |
| Source owner/admin client       | Immediately after construction, before `connect()`                           |

Thus a provider launch rejection closes the already acquired provider owner even though no application fixture was returned. Later failures attempt admin, agent, coordination, source probe, PostgreSQL probe and provider releases in reverse acquisition order. Nested factories remain responsible for resources acquired before they themselves return; the provider factory now has that guard, and application control retains its existing internal startup guard.

The provider factory registers admin close before `connect()` and all later identity/Docker/fencer/TLS preparation. Its normal close is now cached and attempts agent closure, all previously tracked runtime bindings and admin closure independently. Each fencing rejection is retained, every remaining binding is attempted, and admin closure still runs. The existing graceful stop remains best-effort; only a positive existing trusted fencing receipt confirms exit. A failed fence adds no receipt. Local handle closure never clears durable provider/worker debt or reservations.

## Preserved lifecycle and safety contracts

- Application successful-return `close()` order, typed `ApplicationFixtureCleanupError`, exact cleanup stages/report validation, trusted worker fence evidence and terminal-fault expected-debt behavior remain intact.
- Provider close still rejects with `PROVIDER_FIXTURE_FENCING_UNCONFIRMED` on uncertainty; its aggregate cause preserves individual fencing/local-close failures. A repeated failed close remains failed, rather than silently retrying. Explicit infrastructure-owner recovery uses the existing guarded ports/journal.
- No admission/allocation retirement, operation settlement, ledger reset, ownership replacement, privilege change or new business request/retry is introduced by startup compensation.
- Existing runtime binding/signature/container guards, successful receipt caching, provider recovery-proof launch API, TLS behavior, store 250/500 ms bounds and readiness polling limits are unchanged.
- Registrations own only positively acquired handles and acknowledged runtime bindings. Unknown acquisition acknowledgements are not invented as absence or permission to delete a target.
- Cleanup observes each original release promise. No elapsed-time release, `Promise.race`, new deadline or forced-stop shortcut is added. Existing filesystem/Docker/adapter settlement bounds remain their own contracts; the pure tests do not prove native settlement or indefinite-hang recovery.

## Executed checks

```sh
node --test tests/pro-fixture-startup.test.ts
node_modules/.bin/prettier --check tests/pro/application-fixture.ts tests/pro/provider-fixture.ts tests/pro/fixture-startup.ts tests/pro-fixture-startup.test.ts docs/release/fixture-startup-cleanup.md
```

Seven pure tests pass, zero failures/skips/cancellations. They exercise every application acquisition boundary, admin connect rejection, no cleanup on successful transfer, pending/concurrent release idempotence, cached rejection, mixed cleanup failures, provider launch rejection with failed trusted fencing and continued host-handle closure, and synchronous/asynchronous release failure ordering. Controlled promises establish ordering without sleeps or real network resources. A rejected fence produces no successful receipt in the injected owner.

These tests execute the same shared compensation/release mechanism used by both fixtures with injected local resources. They do not execute the concrete Docker/PostgreSQL factories or independently prove database/backend/fencing behavior. Native wiring qualification remains required.

Pinned owned-file Prettier passes. No lint/type/full check, build, Docker/PostgreSQL/browser/native suite, fault, service start/stop or actual release receipt was executed. Parent owns the next full quality/native regression, original startup root-cause investigation, exact new source freeze and rerun. Editing stops at this handoff.
