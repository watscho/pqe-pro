# Trusted optional-group containment

Date: 26 October 2026. This document accompanies the **authored, unexecuted** native test `tests/pro/feature-containment.test.ts`. The parent owns the shared native qualification queue and candidate freeze. This track executed only file-scoped lint, formatting and read-only type diagnostics. It sent no signal, launched no process/container, contacted no database, built no artifact and exercised no public/native route.

## Startup configuration

The reference worker's validated private configuration accepts `optionalGroupsEnabled`, defaulting to `true` when omitted. Set it to `false` in a new generation's approved private configuration to start contained. Record its configuration/artifact hashes and normal whole-generation admission before allowing that worker to connect. This flag belongs to trusted host composition; request bodies, tenant headers and client-selected groups cannot set it.

The configuration is read during startup. Editing a live mounted file is not an acknowledged runtime policy change. Keep credentials and authorized context private; do not print the whole configuration into incident evidence. The setting does not alter domain authorization, required root data semantics, prices/currency, tenant scope, RLS, source capacities, physical settlement or generation budgets.

## One-way runtime signal

An already running owned reference worker exposes `disableOptionalGroups()` only to its trusted process composition. The process entry point handles **SIGUSR2** by invoking it. The operation changes enabled→disabled once and writes one bounded structured transition record (`pqe_optional_groups_disabled`, the admitted generation). Repeated SIGUSR2 remains disabled and does not emit repeated transitions. There is no public administrative route, request header, toggle or signal to re-enable it.

Before signalling, positively verify all of the following against the approved admission manifest, not a supplied container name or an age/heartbeat:

1. Current trusted Docker runtime/daemon identity equals the admitted runtime ID.
2. Exact immutable container ID and selected immutable image ID match the generation's registered artifact/image binding.
3. Project=`progressive-query-engine`, role=`pro-worker`, generation and artifact labels equal their admitted values.
4. The exact container is running, not OOM-killed, has zero restarts, and its original process PID/start identity still matches the target approved for this operation.
5. Its process entry point is the expected Node reference worker, with the private verified-TLS metrics credential available only to the infrastructure owner.

Only then send SIGUSR2 to that exact immutable container through the trusted runtime API. The test's argument-vector call uses `docker kill --signal SIGUSR2 <verified-container-id>`; `kill` here names Docker's signal operation and does not authorize SIGKILL or arbitrary process targets. No source database or controller/provider process is a valid target. A successful signal command proves delivery to the runtime interface, not application acknowledgement.

Poll the private authenticated verified-TLS `/metrics` response for `features.optionalGroupsEnabled === false` within a declared bound. Poll the actual condition; a sleep, a new log line from another generation, or an HTTP200 without validating the flag is not proof. Confirm readiness and current source/debt ownership independently. Keep the immutable target tuple, observation counts/outcomes and bounded transition metadata; omit bearer tokens, JWTs, raw bodies and credentials.

## Effect on execution ownership

The policy is applied only to `CallContext.kind === "group"` on the registered source facade. Required authorization and root remain eligible, together with normal cancellation/probe/cleanup paths. Existing admission, tenant/source budgets, source health and all final deadline checks still apply. Containment never overrides an unhealthy source or clears existing quarantine/debt to make readiness green.

The facade checks the policy before group admission, after an original queued source grant and again after persisted intent acknowledgement before adapter start. A disabled future grant returns the existing terminal `skipped` result with reason `feature_disabled`. Whole group batches remain atomic and every pending cell still resolves; the logical result is partial rather than a fabricated ready/free/zero value. Selected groups remain selected in the public plan; this switch does not silently rewrite the client's contract.

An operation that already started physical I/O retains its original deadline, cancellation and settlement owner. Disabling optional groups does not cancel it, release its capacity, replay it or retract an accepted patch. A pre-existing queued/acquiring operation may already own an intent before the disable acknowledgement; it must follow the existing known-no-dispatch settlement or uncertain-debt rules. The test's **no new optional intent** assertion is deliberately scoped to fresh requests started after the private metric positively acknowledges containment. It does not erase earlier intents or claim all historical optional work never happened.

Domain authorization still runs for requests selecting disabled groups. Catalog's delivery context rules remain Catalog-owned. D's enrichment boundary is independently authorized for every ID and current scope even when every requested cell will be skipped. Client IDs or a previous successful root are not permission. A foreign tenant/board must receive authorization failure, not a successful skipped response.

## Drain and rollback

Use the existing [drain and rollback runbook](drain-and-rollback.md). For planned shutdown, stop new routing, observe actual proxy propagation/old-worker exit, drain accepted handlers, preserve original source cleanup and close pools only after positive ownership settlement. SIGUSR2 is an additional new-optional-work containment mechanism; it is not a shutdown acknowledgement or retirement proof.

Re-enabling requires a **fresh explicit approved configuration/generation** with the intended startup setting and qualified artifact. Admit it within the existing three-active-plus-shared-surge/debt envelope, bind its immutable runtime once, verify readiness/source/TLS/identity, then route new requests. An occupied orphan/debt slot blocks a further replacement. Never mutate the old latch back, restart into an uncharged generation, reuse an uncertain role slot, grow a pool or clear a journal to undo containment.

Rollback selects the previously qualified compatible artifact/configuration for subsequent requests; active executions retain their original protocol, authorized context and owner. Preserve cursor-key compatibility and exact hashes. This runbook authorizes no publication, deployment, migration, production traffic change or arbitrary Docker/DB fault.

## Authored native scenario and parent integration

`tests/pro/feature-containment.test.ts` uses `applicationFixture("pg17", { compiledControl: true })`, the existing guarded source/control profiles and compiled durable provider. It obtains the selected artifact/image binding through `runtimeArtifacts()`. With the parent's frozen production manifest selected, it uses those exact production role images; component fallback is labelled as component evidence and is not full RC certification.

The scenario:

- Positively verifies default enabled state, four Work Items groups (72ready cells) and Catalog's review/delivery path. Baseline cost must be exactly two authorizations, two roots, five PostgreSQL groups and one provider business request.
- Verifies immutable runtime/container/image/project/generation/artifact and original PID/start identity **before each** SIGUSR2. Requires a private metric acknowledgement after the first signal; repeats the signal and checks one-way/idempotent containment with one structured transition record.
- Requests Work Items and Catalog again. Requires required root pages while every selected optional cell is terminal `skipped:feature_disabled`, with no error/ready fabrication and no group/provider calls.
- Uses a root-only Work Items response as D's first fetch, then a separately authorized enrichment request under the first fetch's remaining1500ms client budget. Requires a distinct request ID and all72optional cells skipped. A second request using a valid foreign tenant identity against the original board/IDs must be403FORBIDDEN.
- Asserts exact post-containment cost: five authorization calls plus three roots, eight PostgreSQL statements total, zero optional/provider calls. The new generation's bounded durable snapshot must cover its entire operation count; no optional intent may be added after acknowledgement.
- Requires positive readiness, zero owned/preparation/execution/memory/quarantine/active/queued/debt resources at checkpoints. Retires through the existing trusted fixture, positively observes zero original generation PostgreSQL backends and zero remaining source budget, and always invokes guarded fixture teardown without clearing uncertain debt.

Parent should register this new file as an explicit serial `run.mjs` selector before a frozen candidate run. Do not add it to an unguarded generic unit glob, loosen assertions or bypass the existing run lock. The test does not modify runtime/fixture/registry/configuration files. Its30-second outer test bound,1000ms application-acknowledgement bound,1500ms post-response cleanup observation bound and normal1500ms D budget are predeclared; poll delays only limit observer frequency and never prove ordering. Requests and both TLS hops use the existing owned typed helpers and strict public protocol validators.

## Handoff and limitations

Authored files: `tests/pro/feature-containment.test.ts` and this document only. File-scoped ESLint and Prettier pass; the read-only server TypeScript program reports zero diagnostics for the new test. **No native test was executed by this track.** The parent must build/freeze the candidate, run the scenario serially and retain its exact profile/image/source hashes, output and cleanup proof before recording a pass.

This authored scenario targets the PG17 reference profile with healthy sources and verifies fresh-request containment after application acknowledgement. It does not fault/cancel already started optional work, prove arbitrary deployment signal routing, repeat the scenario on PG18, execute the startup-false configuration path or certify final fleet/performance/soak/security gates. Existing source-facade unit/native races, physical-source settlement suites, profile-specific qualification and deployment-owned operations remain separate evidence. Failed or uncertain native outcomes must remain evidence and must never be resolved by resetting metadata or retiring capacity on elapsed time alone.
