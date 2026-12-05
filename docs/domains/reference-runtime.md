# Reference runtime

This page explains what "reference" means in this repository and describes the two composition roots `src/reference` (the worker and its browser workspace) and `src/reference-control` (the control process). Read it before changing how the processes are wired, which policies they switch on, what they read from configuration, or how they are packaged into images. The third reference process, the delivery provider, has [its own page](delivery-provider.md) because it is a bounded context with a model of its own.

<a id="what-reference-means"></a>

## What "reference" means

The product is a library: the eight `@pqe-pro` packages on npm. A library cannot be qualified by itself, so the repository also contains one complete, runnable deployment built from that library. That deployment is "the reference", and the PRO programme qualifies the library by qualifying it. The word appears in several narrower senses:

| Sense                       | What it names                                                                                                                                                      | Where                                                                                    |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| Reference compositions      | Three Node processes with the roles `worker`, `control` and `provider`                                                                                             | `src/reference`, `src/reference-control`, `src/reference-provider`                       |
| Reference provider          | The delivery service that stands in for an external upstream                                                                                                       | [Delivery provider](delivery-provider.md)                                                |
| Reference domains           | Catalog and Work Items, the two consumer contexts the worker registers                                                                                             | [Catalog](catalog.md), [Work Items](work-items.md)                                       |
| Reference policy and limits | Default numeric profiles exported by the library: `referencePolicy`, `referenceLimits`, `referenceEngineLimits`, `referenceSourceBudget`, `referenceControlBudget` | `src/execution` ([query execution](query-execution.md), [coordination](coordination.md)) |
| Reference browser workspace | The React page that runs a query in three delivery variants                                                                                                        | `src/reference/browser.tsx`, `src/reference/presentation`, `infra/reference`             |
| Reference browser           | The pinned Chromium build that qualification drives                                                                                                                | `scripts/qualification/reference-browser.ts` ([pipeline](../qualification/pipeline.md))  |
| Reference host              | The machine on which measured stages run                                                                                                                           | [Host](../qualification/host.md)                                                         |

### How library, reference and lab are kept apart

There are three kinds of code under `src/`: the library, the reference deployment, and the legacy lab (`src/server`, `src/web`, simulators and fixed identities; see [the legacy lab page](legacy-lab.md)). The boundary that tooling enforces is between the lab and everything else. The reference compositions are in no published package.

- **Exports.** The eight `packages/*/package.json` declare their entries, each backed by one file in `src/exports`; `scripts/packages.mjs` assigns every compiled module to exactly one package. No entry exports `createReferenceRuntime`, `createControlRuntime`, `createProviderRuntime`, the provider classes, Catalog or Work Items; the package boundary test refuses a package that reaches a reference module.
- **Library build.** `scripts/build-library.mjs` compiles `tsconfig.package.json`, whose inputs are the entry files plus the three `main.ts` process entries. The process entries are therefore in the root `dist/`, but no package copies them. Enforced by the same script: the build fails with `LAB_OR_LEGACY_CODE_IN_PRODUCTION_GRAPH` when any compiled source is lab code.
- **Engine independence.** Nothing under `src/execution` may import Catalog, Work Items or any of the three reference directories. Enforced by `scripts/check-architecture.mjs`. No package entry imports the reference directories.
- **Browser bundle.** `scripts/build.mjs` fails when the workspace bundle contains anything from `src/server` or from an `infrastructure` directory.
- **Images.** An image holds one role and only the modules that role's entry point reaches; see [Deployment](#deployment).

## Purpose and scope

These two directories own decisions that belong to a deployment and not to the library:

- which queries, sources, identity provider and cursor keys one worker serves;
- which optional library policies are switched on, and with which values;
- what a process must verify before it reports ready, and in which order it releases things when it stops;
- what a process prints, and which diagnostics it serves to its operator;
- that the control process never claims to prove that a source operation stopped.

They own no domain rule. Admission, deadlines and the wire protocol are in [query execution](query-execution.md) and [execution adapters](execution-adapters.md); authority, grants and fencing are in [coordination](coordination.md); product and work-item semantics are in their own contexts.

## Where the code is

| Path                                                       | Contents                                                                                                  |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `src/reference/runtime.ts`                                 | `createReferenceRuntime` and `referenceRuntimeConfigSchema`: the worker composition root                  |
| `src/reference/optional-policy.ts`                         | `optionalSourcePolicy`, the wrapper that applies optional-group containment to a source adapter           |
| `src/reference/metrics-summary.ts`                         | `referenceMetricsSummary` and its strict schema: the compact metrics projection                           |
| `src/reference/startup-diagnostic.ts`                      | `workerPostgresStartupFailureSchema`: the one startup failure record the worker may print                 |
| `src/reference/browser.tsx`, `src/reference/presentation/` | The browser workspace (presentation layer)                                                                |
| `src/reference-control/runtime.ts`                         | `createControlRuntime` and `controlRuntimeConfigSchema`: the control composition root                     |
| `src/reference/main.ts`, `src/reference-control/main.ts`   | Process entries; both call `runConfiguredRuntime`                                                         |
| `src/shared/infrastructure/runtime-process.ts`             | `runConfiguredRuntime`: configuration loading, signals, the ready line and exit codes for all three roles |
| `infra/reference/`                                         | `index.html` and `styles.css`, the static shell of the browser workspace                                  |
| `ops/containers/`                                          | The image template and its helpers                                                                        |

Neither directory has `domain`, `application` or `infrastructure` folders. The files at the top of `src/reference` are composition and host policy, so the layer checks in `scripts/check-architecture.mjs`, which match on those folder names, do not apply to them.

## Language

| Term                  | Meaning                                                                                                                                          | Defined in                                                             |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| Role                  | `worker`, `control` or `provider`: one process kind and one image                                                                                | `roles` in `scripts/qualification/image-context.mjs`                   |
| Binding               | The identity a worker presents to the control process: generation, runtime ID, container ID and artifact hash. A boot ID is added at every start | `runtimeBootSchema` in `src/execution/domain/control-contracts.ts`     |
| Grant                 | The control process's answer to a worker's boot: the allocation units the worker may use on each database server                                 | `workerGrantSchema`, same file                                         |
| Source profile        | The fixed shape the worker requires of its two sources                                                                                           | `createReferenceRuntime`                                               |
| Optional group        | A group of fields a query may deliver after the required root; calls made for it have kind `group`                                               | [Glossary](glossary.md)                                                |
| Optional containment  | Turning off future optional-group calls on a running worker while required work and cleanup stay eligible                                        | `optionalSourcePolicy`                                                 |
| Optional admission    | What an optional call does when its source is busy: `queue` or `reject_if_busy`                                                                  | `SourceAdapter` in `src/execution/application/generic-contracts.ts`    |
| Metrics summary       | A strict, size-bounded projection of the worker's full metrics snapshot                                                                          | `referenceMetricsSummarySchema`                                        |
| Owner-only settlement | The control process's settlement probe, which never confirms that an operation settled                                                           | `ownerOnlySettlement` in `src/reference-control/runtime.ts`            |
| Trusted owner         | Whoever starts and stops the containers and holds the fencing key: the qualification harness here, the deployment owner elsewhere                | [Coordination](coordination.md)                                        |
| Comparison variant    | How the browser workspace asks for a result: B (one final JSON), C (progressive NDJSON) or D (root, then separately authorized enrichment)       | `ComparisonVariant` in `src/reference/presentation/query-timeline.tsx` |

## The compositions

### Worker (`src/reference`)

`createReferenceRuntime` builds, in this order: the authority client (`AuthorityClient`), the physical operation tracker, one `PostgresSource` loaded with the Catalog and Work Items SQL variants, one `HttpSource` for delivery with Catalog's delivery codec, an `OidcIdentityPort` with one identity projection per contract, signed cursors, a `QueryRegistry` holding the Catalog and Work Items queries, bounded telemetry, the `GenericQueryEngine`, and the HTTPS `QueryServer`.

Before it returns it verifies its dependencies in a fixed order: the authority (which yields the grant), the grant's budget, PostgreSQL, then the delivery provider's capabilities inside a tracked physical operation. Listening starts only after all four pass. If a step fails, every cleanup registered so far is started, in reverse order of registration and without waiting for one another, and all are awaited; a cleanup that cannot be confirmed turns the failure into `REFERENCE_STARTUP_CLEANUP_UNCONFIRMED`.

The worker serves three protected diagnostic routes through `QueryServer`: `/metrics` (full JSON snapshot), `/metrics/summary` (the compact projection) and `/metrics/prometheus`. All three check the metrics credential before building anything.

### Control (`src/reference-control`)

`createControlRuntime` builds a receipt verifier, a `PostgresCoordinationStore`, a `CoordinationService` and the HTTPS `ControlServer`, plus a separate private listener for metrics and diagnostics. At startup it verifies the store and elects itself under a fresh random owner ID; if authority is already held, startup fails with `AUTHORITY_ALREADY_OWNED`. Its ready line adds an `authority` field with the `AuthorityToken` (the owner ID and its epoch; it is not a credential) so that the trusted owner can tell which process holds authority.

The store is given `ownerOnlySettlement` as its settlement probe. The control process therefore never decides that a source operation has stopped: retiring a generation waits for proof that the trusted owner produces outside this process.

### Provider

See [the delivery provider page](delivery-provider.md#process-lifecycle).

### Common process behaviour

`runConfiguredRuntime` gives all three roles the same lifecycle. It reads one private configuration file whose path is the first argument, creates the runtime, listens, and prints a single line `{"ready":true,"role":"pqe-reference-<role>"}`, to which a role may add fields. `SIGTERM` and `SIGINT` close the runtime once. `SIGUSR2` is wired only for a runtime that offers `disableOptionalGroups`, which is the worker. A failed startup or a failed drain prints a fixed line saying that trusted-owner recovery is required and sets exit code 2. Exception text and configuration never reach the output.

## Policies the reference switches on

The library leaves each of these off or open. The reference composition is the only place in `src/` that selects them.

| Policy                     | Library default                                                           | Reference choice                                                                                                                                                                     | Selected in                                           |
| -------------------------- | ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| Metadata redispatch        | `disabled`                                                                | `once_after_not_started`: one more attempt of a control command the control process positively refused as overloaded. Details in [coordination](coordination.md#metadata-redispatch) | `AuthorityClient` options in `createReferenceRuntime` |
| Registered borrow          | Off: the authority client offers no `beginRegistered`                     | On: a source that reserved an already registered session may begin with one combined command                                                                                         | Same                                                  |
| Optional-group containment | None: the library's adapters declare no `featureEnabled`                  | Both sources are wrapped by `optionalSourcePolicy`. The flag starts from configuration and can be turned off, one way, by `SIGUSR2`                                                  | `createReferenceRuntime`, `disableOptionalGroups`     |
| Optional admission         | `queue`                                                                   | Delivery uses `reject_if_busy`; PostgreSQL keeps `queue`                                                                                                                             | `createReferenceRuntime`                              |
| Source profile             | Each adapter accepts a range of capacities                                | Both sources must have capacity 6, the same generation as the binding, and different IDs                                                                                             | `createReferenceRuntime`                              |
| Grant budget check         | `AuthorityClient.verify` checks the grant's identity, not its unit counts | 13 units on the allocation for the PostgreSQL source's `serverId` and, for a `local_and_remote` delivery source, 6 on the allocation keyed by the delivery source's `providerId`     | `createReferenceRuntime`                              |
| Identity                   | `OidcIdentityPort` takes its options from the host                        | RS256 and ES256, no clock tolerance, token age at most 300 s, keys supplied inline                                                                                                   | `createReferenceRuntime`                              |
| Metrics summary route      | Absent unless the host passes `metricsSummary`                            | Present                                                                                                                                                                              | `QueryServer` options                                 |
| Settlement probe           | The coordination store takes whichever probe the host passes              | `ownerOnlySettlement`                                                                                                                                                                | `createControlRuntime`                                |
| Authority renewal          | The host chooses the interval (at least 100 ms)                           | 1000 ms                                                                                                                                                                              | `createControlRuntime`                                |
| Node launch flags          | Not a library concern                                                     | `--single-threaded` for every role                                                                                                                                                   | `scripts/qualification/runtime-node-policy.mjs`       |

Containment changes only whether a `group` call is eligible. It does not drain anything, release capacity or acknowledge settlement, and it never overrides a refusal that the wrapped adapter makes itself. The operator procedure is in [the optional containment runbook](../operations/optional-containment.md). Every value in this table is a qualification definition: changing one needs the human decision described in [the qualification process](../qualification/process.md).

## Configuration surface

Each process reads exactly one JSON file; the composition code reads no environment variable. `readPrivateConfiguration` (`src/shared/infrastructure/private-configuration.ts`) refuses a symbolic link, a file with any permission bit for group or others, a file over 131,072 bytes, a file that changes while it is read, and a byte-order mark. Every schema is strict, so an unknown key fails startup. Field names are listed without values; the files hold credentials and never appear in output, evidence or documentation.

| Process  | Schema                         | Top-level fields                                                                                                                                      |
| -------- | ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Worker   | `referenceRuntimeConfigSchema` | `binding`, `authority`, `postgres`, `delivery`, `oidc`, `cursor`, `tls`, `listen`, `metricsCredential`, `limits`, `optionalGroupsEnabled`, `shutdown` |
| Control  | `controlRuntimeConfigSchema`   | `store`, `receiptVerification`, `tls`, `listen`, `metrics`                                                                                            |
| Provider | `providerRuntimeConfigSchema`  | `store`, `receiptVerification`, `credential`, `tls`, `listen`, `conformanceDigest`, `computationMs`, `destinations`, `recoveryProof`, `metrics`       |

Nested shapes come from the library: `postgres` is `postgresSourceConfigSchema`, `delivery` is `httpSourceConfigSchema`, `limits` is `engineLimitsSchema`, the control `store` is `coordinationConfigSchema`, the provider `store` is `providerStoreConfigSchema`, and `metrics` is `privateMetricsConfigSchema` (the control process adds `servers`). At the top level only `limits` (`referenceEngineLimits`) and `optionalGroupsEnabled` (true) have defaults, and `recoveryProof` is the only optional field. The engine default is not a reference policy: `GenericQueryEngine` falls back to the same `referenceEngineLimits` when a host passes no limits.

## Invariants

| #   | Invariant                                                                                                                                                      | Enforced in                                                    | Covered by                                                                                                                   |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1   | The worker starts only with the reference source profile (`REFERENCE_SOURCE_PROFILE_MISMATCH`) and a grant that matches it (`REFERENCE_GRANT_BUDGET_MISMATCH`) | `createReferenceRuntime`                                       | No test names either code                                                                                                    |
| 2   | The worker does not listen before authority, PostgreSQL and delivery are verified, and a failed startup leaves no local resource open                          | `createReferenceRuntime`                                       | native `tests/pro/startup.test.ts`                                                                                           |
| 3   | Containment is one-way, affects only `group` calls, keeps the adapter's own refusal and keeps its reservation capability                                       | `optionalSourcePolicy`, `disableOptionalGroups`                | `tests/pro-reference-policy.test.ts`, `tests/pro-optional-admission.test.ts`, native `tests/pro/feature-containment.test.ts` |
| 4   | Metrics authentication comes before snapshot construction, with a constant-time comparison                                                                     | `authorizeMetrics` in `createReferenceRuntime`                 | native `tests/pro/metrics.test.ts`, `tests/pro/metrics-summary-native.test.ts`                                               |
| 5   | The summary is a strict projection of at most 65,536 encoded bytes; an oversized or invalid snapshot fails and is never truncated                              | `referenceMetricsSummary`                                      | `tests/reference-metrics-summary.test.ts`                                                                                    |
| 6   | The worker prints a `worker_postgres_startup_failed` record only when it holds a real acquisition or physical witness                                          | `workerPostgresStartupFailureSchema`, `createReferenceRuntime` | `tests/pro-worker-startup-diagnostic.test.ts`                                                                                |
| 7   | A worker that closes without having listened must own nothing afterwards (`DRAIN_OWNERSHIP_UNCONFIRMED`)                                                       | `close` in `createReferenceRuntime`                            | No test names this code                                                                                                      |
| 8   | The control process cannot prove source settlement                                                                                                             | `ownerOnlySettlement`                                          | No dedicated test found                                                                                                      |
| 9   | Control shutdown closes listeners first, then the service, then the store                                                                                      | `close` in `createControlRuntime`                              | native `tests/pro/control-runtime.test.ts` exercises the compiled process                                                    |
| 10  | An image contains only its role's import closure and no owner-side fencing or lab code (`IMAGE_OWNER_OR_LAB_CODE`)                                             | `runtimeClosure` in `scripts/qualification/image-context.mjs`  | `tests/qualification/contracts.test.mjs`                                                                                     |
| 11  | The image entry point and the qualification fixtures use the same Node flags for a role                                                                        | `scripts/qualification/runtime-node-policy.mjs`                | `tests/qualification/runtime-node-policy.test.mjs`                                                                           |

## Ports and adapters

The compositions define no port of their own. They bind library ports to library adapters:

| Port (declared in `src/execution/application`) | Adapter chosen by the reference                                           | Composition |
| ---------------------------------------------- | ------------------------------------------------------------------------- | ----------- |
| `OperationAuthority`                           | `AuthorityClient`, with the options in the policy table above             | Worker      |
| `SourceAdapter`                                | `PostgresSource` and `HttpSource`, each wrapped by `optionalSourcePolicy` | Worker      |
| `IdentityPort`                                 | `OidcIdentityPort`                                                        | Worker      |
| `Telemetry`                                    | `BoundedTelemetry` (`src/telemetry/bounded.ts`)                           | Worker      |
| `Clock`                                        | `systemClock`                                                             | All three   |
| `SharedControlStore`                           | `PostgresCoordinationStore`                                               | Control     |
| `SettlementProbe`                              | `ownerOnlySettlement`                                                     | Control     |
| `RuntimeReceiptVerifier`                       | `PublicRuntimeReceiptVerifier`                                            | Control     |

## Dependencies

Composition roots may import any layer of any context; that is their job, and no tool restricts it. What is restricted is the other direction: `src/execution` cannot import them (enforced by `scripts/check-architecture.mjs`), and the lab cannot enter their compiled graph (enforced by `scripts/build-library.mjs`). The browser workspace imports only React, the sources behind the `@pqe-pro/browser` and `@pqe-pro/react` entries, the Catalog and Work Items public contracts, and types from the engine and the protocol; `tsconfig.browser.json` compiles it without Node types, and `scripts/build.mjs` rejects server code in its bundle.

## Bounds

| Bound                         | Value                                                       | Set by                                                                                                                          |
| ----------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| Source capacity               | 6 for PostgreSQL and 6 for delivery                         | `createReferenceRuntime`                                                                                                        |
| Grant                         | 13 units on the source server, 6 on the provider allocation | `createReferenceRuntime`; 13 is the per-generation worker allocation of `referenceSourceBudget` (6 business, 6 cancel, 1 probe) |
| Delivery startup verification | 1500 ms                                                     | `createReferenceRuntime`                                                                                                        |
| Token age, clock tolerance    | 300 s, 0 s                                                  | `createReferenceRuntime`                                                                                                        |
| Identity keys, cursor keys    | 1 to 4 each; cursor lifetime at most 86,400,000 ms          | `referenceRuntimeConfigSchema`                                                                                                  |
| Engine limits                 | `referenceEngineLimits` unless configured                   | `referenceEngineLimits` in `src/execution/application/generic-engine.ts`                                                        |
| Metrics summary               | 65,536 bytes; depth 12, 4,096 keys, 200 array items         | `referenceMetricsSummaryMaxBytes`, `referenceMetricsSummary`                                                                    |
| Authority renewal             | 1000 ms                                                     | `createControlRuntime`                                                                                                          |
| Receipt artifacts             | 1 to 16; metrics `servers` 1 to 8                           | `controlRuntimeConfigSchema`                                                                                                    |
| Browser workspace             | Client budget 2500 ms, page size 18                         | `QueryPanel`, `ReferenceApp`                                                                                                    |

`shutdown.drainMs` and `shutdown.hardCutoffMs` have no default; the deployment must state them.

<a id="deployment"></a>

## Deployment

**Images.** `ops/containers/Runtime.Dockerfile` is the single template for all three roles: a Node base image pinned by digest, `NODE_ENV=production`, a non-root user, `SIGTERM` as the stop signal, and the configuration path as the default argument. `ops/containers/context.dockerignore` admits only the Dockerfile and a `runtime/` directory into the build context. `ops/containers/inventory.mjs` runs inside the base image to list its packages and notices, and `ops/containers/base-attribution/` holds the base image's notice payloads.

`scripts/qualification/build-images.mjs` (`npm run images:prepare`) was written for the former single private package and has no package to read since the split into `@pqe-pro` packages; as written, it prepares one context per role from that package, never from the working tree. For each role it renders the template with that role's entry point (`runtimeDockerfile`), copies only the compiled modules reachable from the role's `main.js` (`runtimeClosure`) together with the package's notice files, writes an `entrypoint.mjs` that imports it, and installs the production dependencies from the package's shrinkwrap. The closure refuses the owner-side fencer and journal, lab identities, fixtures and simulators, and any package import other than `pg`, `zod` and `jose`. The script starts Docker work and takes a lock, so it runs only inside an agreed stage; [freeze and review](../qualification/freeze-and-review.md) describes the package and image chain.

**Containers.** No compose file or orchestrator manifest exists. The qualification fixtures create the containers: `tests/pro/application-fixture.ts` (worker), `tests/pro/control-fixture.ts` (control) and `tests/pro/provider-fixture.ts` (provider). Each writes the private configuration file, mounts its directory read-only at `/private`, overrides the image entry point and passes `/private/config.json`. It starts either the role image (`entrypoint.mjs` with the role's Node flags) or, for development runs, a Node container that mounts `dist/` and runs the role's `main.js`. The provider fixture has a third mode for fault tests that runs `tests/pro/provider-worker.ts` from mounted sources. Container limits and counts are qualification definitions owned by those fixtures; [stands](../qualification/stands.md) describes the databases and sets they attach to.

**Browser workspace.** `scripts/build.mjs` bundles `src/reference/browser.tsx` into `artifacts/reference-browser/` and copies the two files from `infra/reference/` beside it. The qualification proxy in `tests/pro/proxy-fixture.ts` serves that directory and forwards `/v1/` to the worker. The workspace is not part of the package. Its element IDs (`#variant`, `#authorization`, `#context-id`, `#run`, `#status`, `#rows` and others) are selected by `tests/pro/browser.test.ts`, so renaming one breaks that suite. Rules for browser code are in [the UI page](../engineering/ui.md).

The other files in `infra/` (`nginx.conf.template`, `postgres-schema.sql`) are not part of the reference deployment. They are read by the lab scripts `scripts/dev.mjs` and `scripts/postgres.mjs` and by the older harnesses `tests/resilience/harness.ts` and `tests/soak/owners.ts`; the qualification proxy writes its own configuration in `tests/pro/proxy-fixture.ts`.

## How to change it

| Change                                            | Read first                                                                                          | Tests that cover it                                                                                                          |
| ------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| Worker configuration, source profile, grant check | `src/reference/runtime.ts`, the two source adapters, `src/execution/domain/physical-budget.ts`      | native `tests/pro/application.test.ts`, `tests/pro/startup.test.ts`                                                          |
| Register another query or domain                  | `QueryRegistry` construction in `createReferenceRuntime`, the context's `registered-query.ts`       | native `tests/pro/domains.test.ts`                                                                                           |
| Optional containment or admission                 | `src/reference/optional-policy.ts`, `SourceFacades` in `src/execution/application/source-facade.ts` | `tests/pro-reference-policy.test.ts`, `tests/pro-optional-admission.test.ts`, native `tests/pro/feature-containment.test.ts` |
| Metrics summary fields                            | `src/reference/metrics-summary.ts`, `src/telemetry/bounded.ts`                                      | `tests/reference-metrics-summary.test.ts`, native `tests/pro/metrics-summary-native.test.ts`                                 |
| Control startup, metrics or shutdown              | `src/reference-control/runtime.ts`, [coordination](coordination.md)                                 | native `tests/pro/control-runtime.test.ts`, `tests/pro/metrics.test.ts`                                                      |
| Process lifecycle or the ready line               | `src/shared/infrastructure/runtime-process.ts`; the fixtures parse the ready line                   | the native suites that start a process through the three fixtures                                                            |
| Image contents or launch flags                    | `scripts/qualification/image-context.mjs`, `runtime-node-policy.mjs`, `ops/containers/`             | `tests/qualification/contracts.test.mjs`, `tests/qualification/runtime-node-policy.test.mjs`                                 |
| Browser workspace                                 | `src/reference/presentation/`, `infra/reference/`, [the UI page](../engineering/ui.md)              | native `tests/pro/browser.test.ts`                                                                                           |

Everything named on this page under `src`, `scripts`, `infra`, `ops` and `tests` is frozen source during a qualification. A new metrics field must be added to the summary schema as well, or the strict projection rejects the snapshot.

## Specification sections

In `docs/Progressive-Query-Engine-Production-Design.md`: section 7.5 (packages, reference worker configuration, `SIGUSR2`, diagnostics); section 3 (the single-threaded launch policy); section 8.2 (delivery is optional-only, with root reserve 0); section 9.2 and section 12.1 (reference policy and bounds); section 10.3 (optional admission); section 10.5 (metadata redispatch); section 21.2 (the qualification proxy); section 22 (the startup failure record and `/metrics/summary`); section 25.4 (browser and proxy tests).

## Known divergences and open questions

- **Delivery capacity and scope.** Sections 10.1 and 15.1 of the specification say reference delivery uses `local_io` with capacity 16. The worker requires capacity 6, sections 8.2 and 10.3 also say six, and the qualified configuration uses `local_and_remote`. The two sentences describe the lab profile and are stale for the reference deployment.
- **`local_io` delivery cannot serve the summary.** `createReferenceRuntime` accepts a `local_io` delivery source, but `referenceMetricsSummarySchema` accepts only `local_and_remote`, so `/metrics/summary` would fail for such a worker. No test covers this combination.
- **Launch policy scope.** Section 3 states the `--single-threaded` policy for the control container. `runtime-node-policy.mjs` applies it to all three roles.
- **"Production" in code comments.** The comments on `createReferenceRuntime` and `createProviderRuntime` say "production composition". They mean the non-lab graph; no production deployment exists.
- **Unbounded configuration strings.** Several worker fields (`authority.ca`, `oidc.audience`, `cursor.active`, cursor `kid`, `tls.cert`, `tls.key`, `listen.host`) have no length bound of their own, unlike their control and provider counterparts. The file size limit is their only bound.
- **Control startup diagnostics.** The provider and the worker print a categorized startup failure record. The control process prints only the fixed recovery line.
- **Unlayered files.** `metrics-summary.ts`, `startup-diagnostic.ts` and `optional-policy.ts` sit outside any layer folder, and the first two import from `src/execution/infrastructure`. No rule forbids this; it is noted so that nobody mistakes them for domain code.
- **Untested codes.** No test names `REFERENCE_SOURCE_PROFILE_MISMATCH`, `REFERENCE_GRANT_BUDGET_MISMATCH`, `DUPLICATE_CURSOR_KEY`, `AUTHORITY_ALREADY_OWNED`, `DUPLICATE_CONTROL_ARTIFACT` or `DRAIN_OWNERSHIP_UNCONFIRMED`.
