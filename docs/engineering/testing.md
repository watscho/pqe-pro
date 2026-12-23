# Test suite reference

What each test suite proves and does not prove, what it needs, which ports and locks it takes, how long it runs and what it leaves behind when it fails. Read the section of a suite before you start it, and read [the run lock](#run-lock) before any suite that starts a service. When a suite runs during module work is decided by [the development workflow](../development-workflow.md); the full command table, including the static checks, is in [development quality](../development-quality.md#command-reference).

## Overview

| Suite                                                             | Proves                                                                                  | Starts services                      | Run lock | Duration class                 |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------ | -------- | ------------------------------ |
| [`npm test`](#npm-test)                                           | Domain, contract and adapter logic with doubles                                         | No                                   | No       | Minutes (not timed)            |
| [`npm run test:qualification`](#test-qualification)               | The qualification tooling's own contracts                                               | No                                   | No       | Minutes (not timed)            |
| [`npm run check:spec`](#check-spec)                               | The specification's structure and its executable appendices                             | No                                   | No       | Seconds                        |
| [`npm run test:postgres`](#test-postgres)                         | Row-level security, pooling, deadlines and cancellation on real PostgreSQL              | No; needs the local database         | No       | Minutes (not timed)            |
| [`npm run test:resilience`](#test-resilience)                     | Bounded load and faults through Nginx, including a real database restart                | Comparison, Nginx; restarts database | Yes      | Minutes                        |
| [`npm run test:fleet`](#test-fleet)                               | Three workers under one connection envelope, with process and backend faults            | Workers, coordinator, Nginx          | Yes      | Minutes                        |
| [`npm run test:coordinator-recovery`](#test-coordinator-recovery) | Explicit recovery of a killed coordinator without losing debt                           | As fleet                             | Yes      | Minutes                        |
| [`npm run test:e2e`](#test-e2e)                                   | Browser journeys of the comparison through Nginx in Chromium and WebKit                 | Comparison, Nginx, browsers          | Yes      | Minutes                        |
| [`npm run test:consumers`](#test-consumers)                       | The packed packages install and work for Node, React 18 and React 19 consumers          | Browsers, a local HTTP server        | Yes      | Minutes                        |
| [`npm run test:accessibility`](#test-accessibility)               | Both workspaces, keyboard navigation, roles, labels and contrast in Chromium and WebKit | Browsers, local HTTP servers         | No       | Seconds                        |
| [`npm run benchmark`](#benchmark)                                 | A small B/C/D comparison in one browser against a running comparison server             | Browser; needs a running comparison  | Yes      | Minutes                        |
| [`npm run test:soak`](#local-soak)                                | Thirty minutes of mixed load on the comparison without leaks or stuck work              | Application process, Nginx           | Yes      | Over 32 minutes                |
| [`npm run test:soak:smoke`](#local-soak)                          | That the soak harness starts and stops; nothing about leaks                             | As soak                              | Yes      | A few minutes                  |
| [`npm run test:pro <suite>`](#pro-suites)                         | One component or performance suite on the active qualification stand                    | What the suite needs                 | Yes      | Minutes to more than two hours |

<a id="run-lock"></a>

## The shared run lock

`.runtime/resilience.lock` is the single lock that serializes every suite using the local database, a browser or the Docker host. Despite its name it is shared by all of them. Each owner creates it exclusively (`open` with `wx`, mode 0600) and writes a JSON line with its `pid`. A second suite that finds the file fails at once with `EEXIST`, before any load; only `tests/pro/run.mjs` has by then created its empty evidence directory.

| Takes it                                                                                                                                                                                                                                                                                                                                                                                                 | Does not take it                                                                                                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `test:resilience`, `test:fleet`, `test:coordinator-recovery`, `test:soak`, `test:soak:smoke`; `test:postgres` through its global setup (`tests/postgres/run-lock.mjs`); `test:e2e`, `test:consumers` and `benchmark` through `referenceBrowserSession` (stock E2E and consumer runs claim the lock directly); `test:pro`; `images:prepare --execute`; `verify:pro` around each stage marked `sharedLock` | `npm test`, `test:qualification`, `check:spec`, `test:accessibility`, every `db:*` command, `dev`, `dev:fixture`, `build`, `pack:private`, and the static checks |

The commands in the right column can still disturb a locked suite. `npm run dev` takes no lock, because `test:e2e` and `benchmark` drive a running comparison server and take the lock after it started, but it refuses to start while another session holds the lock (a lock handed down by an ancestor, as under `verify-pro`, is accepted). `test:postgres` under `verify-pro` borrows the stage lock the same way. `db:down` stops the database without looking at the lock. `test:resilience` and `test:soak` refuse to start while the database has a client backend outside their own `application_name` prefix; `test:fleet` and `test:coordinator-recovery` check for foreign reader connections.

Under a parent runner the browser session borrows the lock instead of creating it: `tests/pro/run.mjs` and `scripts/verify-pro.mjs` pass the lock body in `PQE_REFERENCE_BROWSER_GUARD`, and `referenceBrowserSession` in `scripts/qualification/reference-browser.ts` accepts it only from its own ancestor process. Never set that variable by hand.

When a run leaves the lock behind, it could not prove that its cleanup finished. Never delete it; follow the [releasing-retained-lock](../../.claude/skills/releasing-retained-lock/SKILL.md) skill. The other lock files and the pipeline lock `.runtime/qualification.lock` are described in [stands.md](../qualification/stands.md#locks-and-guard-files).

## Prerequisites

| Need                        | Used by                                                                                                                  | Notes                                                                                                                                                                     |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Node as pinned in `.nvmrc`  | Everything                                                                                                               | Every `.ts` file runs by type stripping; an older shell Node fails at load. See [development quality](../development-quality.md#toolchain).                               |
| `PQE_PRO_QUALIFICATION_SET` | Every suite that touches the local database or the Docker host                                                           | On the reference checkout `localPostgresTarget` refuses to run without the active set (`M5_LEGACY_EXPLICIT_TARGET_REQUIRED`).                                             |
| `PQE_PG_BIN`                | `db:up`, `db:status`, `db:down`, `db:check`, `test:resilience`                                                           | Absolute directory of the PostgreSQL binaries; `scripts/postgres.mjs` requires it on the reference checkout.                                                              |
| `PQE_NGINX_BIN`             | `dev`, `test:e2e`, `test:resilience`, `test:fleet`, `test:coordinator-recovery`, `test:soak`, proxy suites of `test:pro` | Falls back to `nginx` on `PATH`.                                                                                                                                          |
| Reference browser           | Local `test:e2e`, `test:consumers` by default, `benchmark`, browser and performance suites of `test:pro`                 | A locally patched Chromium pinned in `scripts/qualification/reference-browser-contract.ts`; its bundle is verified with `/usr/bin/python3` before and after each session. |
| Stock Chromium              | `test:accessibility`, portable `test:consumers` and hosted `test:e2e`                                                    | The Playwright build for the locked version, cached under `.cache/playwright` by `npx playwright install chromium` (a download; ask first).                               |
| WebKit                      | `test:e2e`, `test:consumers`, `test:accessibility`                                                                       | Cached under `.cache/playwright` by `npm run browsers:install`, which downloads it (ask first).                                                                           |

Current values of these variables on the reference host are in [host.md](../qualification/host.md#environment). Ambient `DATABASE_URL` and `PG*` variables are refused there.

### Ports

| Port             | Owner                                                                                         |
| ---------------- | --------------------------------------------------------------------------------------------- |
| 55432            | The local PostgreSQL cluster, database `pqe_local_test`, `max_connections = 64`               |
| 9080, 9081, 9082 | `npm run dev`: Nginx, comparison application, delivery simulator (`PQE_PORT`, then +1 and +2) |
| 9180, 9181, 9182 | `test:e2e` (it runs `npm run dev` with `PQE_PORT=9180`)                                       |
| 9480, 9481, 9482 | `test:resilience`: Nginx, application, simulator                                              |
| 9491             | `test:resilience`: the padded writer that fills TCP buffers                                   |
| 9580, 9581, 9582 | `test:soak`: Nginx, application process, simulator                                            |
| 9680             | `test:fleet` and `test:coordinator-recovery`: Nginx                                           |
| 9681, 9691, 9701 | The three fleet workers; each worker's simulator listens on the next port                     |

The stand ports used by `test:pro` are in [stands.md](../qualification/stands.md). `test:consumers` and `test:accessibility` listen on ephemeral loopback ports.

## Fast suites

<a id="npm-test"></a>

### npm test

Runs every `tests/*.test.ts` file serially (`--test-concurrency=1`). It proves domain rules, schemas, protocol reduction, admission and state transitions, and adapter logic against in-memory doubles. It does not prove anything about a real database, proxy, browser or provider. It starts no service, opens no fixed port and writes no evidence; one file (`tests/pro-performance-worker-cpu.test.ts`) spawns child Node processes. `PQE_SESSION_METADATA_EXPECTATION=original` switches one file to its original-source comparison. `npm test -- <file>` still runs every file; use `node --test tests/<name>.test.ts`.

### npm run profile:memory

Measures the generic engine with a deterministic in-memory source in two fresh Node processes. Each warms up with one request, collects garbage while idle, then starts one batch at the planned ceiling for 50 rows and four groups. The stream process consumes NDJSON events and the SSR process builds validated snapshots. Each base item fills 1,024 encoded bytes and each group value fills 768 bytes. Every request must complete with 200 ready cells. At teardown all engine owners, active leases and charged bytes must return to zero.

The JSON output separates the logical reservation peak from process measurements in bytes. Compare `sampled` with `baseline` for the largest observed heap, RSS and external memory values at identity, source, encoding and SSR checkpoints. Compare `afterGc` with `baseline` for the quiescent heap delta. Samples can miss peaks between checkpoints. RSS includes allocator and runtime memory. The command starts no service and exercises no database, socket or slow client. Use it to inspect accounting and materialization costs, never to size a production container on its own.

<a id="test-qualification"></a>

### npm run test:qualification

Runs `tests/qualification/*.test.mjs` and `tests/pro/performance/pure.test.ts` serially. It proves the contracts of the qualification tooling: final receipts and gate coverage, control bootstraps and fingerprinting, performance window handling, image and package reproducibility, lock and file guards, and the pinned host and stand settings. `tests/qualification/package-boundaries.test.mjs` also belongs here: it checks that every module reachable from a `@pqe-pro` package's entries belongs to exactly one package, that siblings are reached only through declared dependencies, that `@pqe-pro/core`, `@pqe-pro/browser` and `@pqe-pro/react` reach no Node built-in, that no package reaches the reference applications or test code, and that every third-party import is declared with its exact locked version. It does not run a qualification stage or touch the stand. It starts no service; tests that exercise guards work on copies in temporary directories. `verify:pro` runs the same files through `scripts/qualification/assertion-tests.mjs`.

<a id="check-spec"></a>

### npm run check:spec

`scripts/check-spec.mjs` checks that every code fence of `docs/Progressive-Query-Engine-Production-Design.md` is closed, that the JSON examples parse, that the document has exactly 37 unique anchors and every internal link resolves, and that the prose outside code contains no Cyrillic, then extracts the appendices into `.runtime/spec-check/`, compiles them with `tsc` and runs their parser test with `node --test`. It is a test run, not a Markdown lint, so it belongs in a testing stage. It proves nothing about the implementation.

When the specification changes, keep its prose, executable appendices, anchors and schema examples consistent with each other; `check:spec` checks only part of this.

## Local database suites

These suites use the project-owned cluster on `127.0.0.1:55432` ([stands.md](../qualification/stands.md#the-local-development-database) describes it and its target selection). Start it with `npm run db:up` and stop it with `npm run db:down` inside the agreed stage. Stop `npm run dev` and every other database suite first. Each suite below runs its files serially. The three load and fault suites give each scenario a 30-second timeout and refuse to start with less than 512 MiB free disk.

<a id="test-postgres"></a>

### npm run test:postgres

Runs `tests/postgres/*.test.ts`: a dedicated read-only role under forced row-level security, tenant isolation of pooled connections, default-deny without a scope, expired deadlines that start no SQL, bounded pool acquisition, cancellation near completion, and lock waits bounded by the statement deadline. It also runs the main HTTP handler with two trusted tenants, verifies delivery for shared IDs and refuses enrichment of an unauthorized ID before dispatch. It does not cover TLS, PgBouncer, PostgreSQL 18 or the stand. Each check opens one executor whose gate admits one or two queries, plus one observer connection. It takes the shared run lock in its global setup and fails with `EEXIST` before any test when another suite holds it; it records the observed server and driver versions in its evidence. It writes `qualification.json` to a new `docs/evidence/pro/<timestamp>-m5-legacy-postgres/` directory on the reference checkout, and overwrites `artifacts/delivery/postgres/qualification.json` elsewhere.

<a id="test-resilience"></a>

### npm run test:resilience

Runs `tests/resilience/*.test.ts` under `--expose-gc`: eight scenarios through Nginx on 9480, including native pool saturation, 120 observed SQL cancellations in ten waves, open-loop B/C/D traffic, slow optional sources, 128 HTTP stream cancellations, real TCP backpressure on 9491, and a guarded fast stop and restart of the owned cluster with debt retained across the outage. It does not prove capacity, a production service level, packet loss, TLS or failover; its own result file lists these limits. No budget function covers it: the comparison pool holds at most 20 connections, a scenario's native pool at most 12, and the observer one, so at most 33 of 64 before transient cancel connections.

Its `after` hook restarts the cluster if a scenario left it stopped, waits for its backends to disappear, writes `artifacts/delivery/resilience/<timestamp>-<uuid>/results.json`, runs `scripts/report-resilience.mjs` and then removes the lock, whatever the scenarios returned. The lock stays only if writing the evidence or the report fails, or the process is killed; the cluster stays down if the restart fails.

<a id="test-fleet"></a>

### npm run test:fleet

Runs `tests/fleet/*.test.ts`: three admitted workers behind Nginx on 9680, a canonical single-host journal, a real `SIGKILL` of a worker, a graceful coordinator restart, and `SIGSTOP` of one identity-verified owned PostgreSQL backend with an independent 15-second `SIGCONT` watchdog. Before it starts it asserts `max_connections = 64` and no other `pqe_reader` backend ("Stop the normal preview and other DB suites"). It refuses existing fleet debt rather than resetting it. It does not prove distributed availability, power loss or a surge slot.

Its envelope is `localFleetPlan` in `tests/fleet/budget.ts`, checked by `connectionEnvelope`: 3 slots × (6 business + 1 probe) + 1 coordinator + 8 operations and observers = 30 authenticated connections, plus 3 × 6 transient cancel connections = 48 of 64. The `after` hook resumes the backend, terminates the workers, reconciles every reservation, writes `artifacts/delivery/fleet/<run>/` and removes the lock; a failure inside that cleanup is recorded and the lock is still removed unless writing the result fails.

<a id="test-coordinator-recovery"></a>

Reserved, running, draining and debt generations all count against the 48-of-64 envelope. A process outside it, such as the comparison's pool of 20 or a surge slot, is not covered and must not run beside the suite. After an Nginx reload, one response under the new configuration does not prove the old proxy workers are gone: observe every previously owned worker exit before stopping the application it routed to.

### npm run test:coordinator-recovery

Runs `tests/coordinator-recovery/*.test.ts`: eleven scenarios of coordinator `SIGKILL` at deterministic persistence barriers, lost database sessions, two simultaneous recovery contenders and debt that survives coordinator and worker death until the backends are gone. It reuses the fleet processes, ports and envelope (48 of 64). It needs the canonical fleet journal that `test:fleet` creates, with no reservations, and no other reader connection. It does not prove distributed consensus or database failover. Injected metadata faults restore only their own byte-compared backups. Evidence goes to `artifacts/delivery/coordinator-recovery/<run>/`; the lock is removed after the result is written, as in the fleet suite.

## Browser and package suites

<a id="test-e2e"></a>

### npm run test:e2e

`playwright test` (`playwright.config.ts`) starts `npm run dev` with `PQE_PORT=9180` and the PostgreSQL catalog, waits up to 20 seconds for `/health`, and runs the eight journeys of `tests/e2e/delivery.spec.ts` in Chromium (the reference browser by default) and WebKit: one worker, no retries, 15 seconds per test. The journeys cover visible initial cards while JSON stays blocked, the two-request control, group deadlines, invalid-batch atomicity, cancellation and generation replacement, the mobile layout, HTTP boundary rejection and tenant headers that cannot override the trusted scope. Evidence goes to `artifacts/e2e/<timestamp>-<uuid>/`. The test pool holds at most 20 connections.

By default, the global setup takes the run lock through `referenceBrowserSession` and verifies the browser bundle, even for a WebKit-only selection. The reporter releases the lock only when Playwright reports `passed`; after any failure the lock stays, because browser cleanup is not proven. Appending arguments is safe here (`npm run test:e2e -- --project=webkit -g "<title>"`).

The PostgreSQL 17 job sets `PQE_E2E_BROWSER=playwright` for this step alone. The mode requires GitHub-hosted Linux and refuses a qualification set or inherited browser guard. The [setup](../../tests/e2e/ci-setup.ts) claims the shared lock after the server starts. The [reporter](../../tests/e2e/ci-reporter.ts) releases it only after Playwright succeeds and both stock browsers pass the same nonempty set of journeys once each. The `postgres-17` artifact includes the `stock-playwright` counts with `referenceBundleVerified: false` and the Chromium desktop and mobile screenshots. Traces stay on the disposable runner.

Each journey checks the Nginx header on the document and health response, the PostgreSQL source, page and console errors, content security policy violations and failed browser requests. Only the replacement and Stop journey expects possible aborted NDJSON streams. Inspect the rendered UI as well as the browser results.

<a id="test-consumers"></a>

### npm run test:consumers

Runs `pack:private` (which runs `build`, writes one tarball per `@pqe-pro` package and rewrites the tracked `sbom.cdx.json` and `dependency-notices.json`), then `scripts/test-consumers.mjs`. It creates one `/private/tmp/pqe-packed-consumer-*` directory per consumer and installs the consumer's locked dependencies (`tests/consumers/<consumer>/package-lock.json`, whose versions and integrities must not change) plus the packed tarballs it names, with scripts disabled and `.runtime/npm-cache` as the npm cache. Every `@pqe-pro` entry of the resulting lockfile must resolve to a local `file:` tarball, never to a registry.

- **Node consumer** (`tests/consumers/node`): `@pqe-pro/core`, `@pqe-pro/node` and `@pqe-pro/source-postgres`. It type-checks `server-types.ts.txt` (no errors) and the four expected errors of `server-negatives.ts.txt`, imports every explicit export of the three packages, checks each package's `npm-shrinkwrap.json` against the installed versions and that sibling packages resolve to one installed copy, and checks that an unsupported PostgreSQL protocol dependency is refused at import. It starts no database or server.
- **React 18 and React 19 consumers** (`tests/consumers/react18`, `tests/consumers/react19`): `@pqe-pro/core`, `@pqe-pro/browser` and `@pqe-pro/react`. Each type-checks `types.ts.txt` without `@types/node` and the three expected errors, runs the same export and shrinkwrap checks, bundles the consumer with esbuild (no Node built-in, infrastructure or engine module may enter the bundle), renders it on the server twice and hydrates it in Chromium and WebKit from a local HTTP server.

- **Vue 3.5 consumer** (`tests/consumers/vue35`): `@pqe-pro/core`, `@pqe-pro/browser` and `@pqe-pro/vue`. It type-checks against DOM libraries, renders two independent stores on the server and hydrates without fetching. In both browsers it checks that the owner and the passive subscriber render a refresh, that the passive subscriber can unmount on its own, and that unmounting the owner aborts a held run and closes its transport. The parked native SSR qualifier still runs its React cases.

The packed React and Vue consumers hold a refresh before `initial` and again before the first patch. Both browsers verify that the old request's rows remain visible and marked busy until the new page arrives, then check unmount and abort. The separate Angular component suite checks the same transitions.

The Next.js suite holds a real POST while it checks the server-rendered rows and refresh status. Playwright reads the POST and subsequent `router.refresh()` responses from the production Next.js server to EOF and forwards each unchanged. The test checks the NDJSON event sequence, request IDs, cleanup and the fresh server render against the displayed data. These checks cover hydration, refresh and isolation. The React, Vue and Angular tests above cover rendering between chunks.

A recorder in the page proves that it made exactly these two fetches, read every byte of both bodies to the end and cancelled neither. Chromium sometimes reports `net::ERR_ABORTED` for a fetch that ended this way. The test therefore ignores that one error for a Chromium fetch, but only after the recorder's check has passed. Any other failed request or browser error still fails the test.

The packed suite proves that the packages install from their tarballs, resolve their exports and render with React and Vue. Server load is outside its scope. The temporary directories are not removed. Evidence goes to `artifacts/consumers/<timestamp>/`. The browser session is finished in a `finally`, so the lock is released unless browser cleanup is unconfirmed. `PQE_CONSUMER_BROWSER=playwright` selects the portable stock-browser mode described under [continuous integration](#continuous-integration).

<a id="test-accessibility"></a>

### npm run test:accessibility

Runs four tests per browser in stock Chromium and WebKit from `.cache/playwright`. The suite bundles browser code in memory and loads the repository HTML and stylesheets over ephemeral loopback ports. It needs no run lock, reference bundle, database or external provider.

- `tests/accessibility/reference-panel.test.ts` checks the full workspace, including the changing context label, required fields, keyboard order, visible focus and scrolling the Work Items table at 320 CSS pixels. It also exercises the reference `QueryPanel` with a one-group contract. A local endpoint serves a complete stream, a 503 problem document or an open stream. The test checks button states, a polite status region, the rejection alert and focus recovery after cancellation or completion.
- `tests/accessibility/comparison.test.ts` starts the comparison application with its fixture catalog and HTTP simulator. The test server supplies the proxy response marker for the UI. Only [`test:e2e`](#test-e2e) verifies the actual Nginx route. The browser changes profiles, runs B, C and D, checks named statuses and lists of 18 products, opens the resource counters, scrolls with the keyboard and interrupts pending delivery. Reduced motion keeps the rows visible throughout colour sampling.
- A second comparison test substitutes a product image URL in the HTTP response for each transport. A disallowed host or a 513-byte value must prevent the first render and a second enrichment request. The allowed 512-byte URL must pass without an external request.
- `tests/accessibility/contrast.ts` reads computed solid sRGB colours from the rendered pages. Normal text, including placeholders, needs 4.5:1. Large text, field borders and focus outlines need 3:1. The checks exclude disabled controls and visually hidden labels. They cover the exercised states and do not simulate screen reader output.

<a id="benchmark"></a>

### npm run benchmark

`scripts/benchmark.mjs` needs a running `npm run dev` with the PostgreSQL catalog (it refuses a route without the Nginx header or a mislabelled catalog). It switches the running comparison server to the slow scenario, warms up three rounds, then measures `PQE_BENCH_SAMPLES` rounds (default 30, allowed 3 to 300) of B, C and D in rotating order in the reference Chromium. It writes `artifacts/delivery/benchmark/benchmark.{json,md}`, a screenshot, a PostgreSQL copy and `artifacts/delivery/benchmark/benchmark-reference-browser.json`, overwriting earlier ones. It is a small local comparison: it proves no capacity and no production service level. The lock is released in a `finally` once the browser has closed.

## Soaks

The two kinds of soak share a name and nothing else. Never report one as the other.

<a id="local-soak"></a>

### Local thirty-minute soak

`npm run test:soak` runs `tests/soak/run.ts` with `profile` from `tests/soak/contracts.ts`: a 120-second warmup, then six cycles of 300 seconds (1,800 active seconds) at 30 logical queries per second in B/C/D rotation, a client cap of 64 in flight and a deterministic 30% cancellation intent that aborts a request 100 ms after it starts. A checkpoint after the warmup and after every cycle waits up to 10 seconds for zero owned requests and zero database backends, pauses 12 seconds, collects garbage, records the retained heap and checks native SQL cancellation. The application runs in its own process (`--expose-gc --max-old-space-size=512`) behind Nginx on 9580; the generator, observers and writers stay outside it. Pools: application 20, checkpoint probe 4, observer 1, so 25 of 64.

The gates are fixed before the run: resident memory at most 768 MiB, heap used at most 384 MiB, retained heap drift at most 16 MiB and slope at most 0.5 MiB per minute, scheduling lag at most 200 ms, cleanup within 10 seconds, every request within one 1,500 ms end-to-end client budget (D includes its enrichment call). The manifest hashes a fixed list of source files, `package.json`, the lockfile and `tests/soak/*.ts` before load. The method is in [the soak plan](../soak-plan.md).

`npm run test:soak:smoke` uses a 15-second warmup and two 20-second cycles. Its manifest says "Preflight only, never long-soak evidence".

Both write `artifacts/delivery/soak/<timestamp>-soak|smoke/`. On any outcome the runner stops the application and Nginx, writes `result.json`, removes the lock and runs `scripts/report-soak.mjs`; the lock stays only if writing the result fails or the process is killed. This soak belongs to the delivery comparison. It is not a stage of the qualification pipeline and qualifies nothing beyond its own envelope.

### Qualification soaks

Stages 66 and 67 of the qualification pipeline (`performance-pg17-soak` and `performance-pg18-soak`) each run one uninterrupted 7,200-second window on the qualification stand, inside a complete run only, under [the host condition](../qualification/host.md#measurement-host-condition). Their gates and the rule that interrupted intervals are never joined are in [pipeline.md](../qualification/pipeline.md#performance-windows-and-soaks).

<a id="pro-suites"></a>

## PRO suites

`npm run test:pro <suite>` (`tests/pro/run.mjs`) runs one entry of `tests/pro/suite-registry.mjs`: a component suite such as `domains`, `http`, `provider` or `postgres-races`, or one of the ten performance selectors `performance-{pg17,pg18}-{smoke,comparison,stress,skew,soak}`. It needs the active stand up (`tests/pro/profiles.mjs up`), the pinned Docker host and `dist/` built. Every performance selector except smoke refuses to run without `PQE_PRO_IMAGE_MANIFEST` naming the production images (`PERFORMANCE_PRODUCTION_IMAGES_REQUIRED`), and needs 15 GiB free disk. The browser, browser-trust, image-conformance, SSR and performance suites also verify the reference browser before and after.

It checks the Docker host, creates `docs/evidence/pro/<timestamp>-<suite>/`, takes the run lock, hashes its inputs, waits for host memory, runs the files serially and writes `outcome.json`. The lock stays after a failed browser suite, a failed `quiet-audit-conformance`, remaining quiet-audit custody or a changed lock body; read the exit code, not only the printed line. Durations run from minutes to the 7,200-second soaks. The connection envelopes of the stand are in [stands.md](../qualification/stands.md#capacity-envelopes). The invocation, the environment per stage and why a scoped run is never release evidence are in [pipeline.md](../qualification/pipeline.md#running-one-stage-on-its-own); follow the [running-qualification-stage](../../.claude/skills/running-qualification-stage/SKILL.md) skill. `postgres-interruption-terminal` runs only as stage 68, the last stage that uses the stand, inside a complete run ([AGENTS.md](../archive/2026-12-05-AGENTS.md#pro-qualification)).

<a id="continuous-integration"></a>

## Continuous integration

`.github/workflows/ci.yml` runs on every push and pull request on GitHub-hosted `ubuntu-latest`, with Node from `.nvmrc`, `npm ci`, read-only repository permissions and no secrets. A newer run on the same ref cancels the older one. It uses none of the reference host's stands, Docker host or patched browser, so a green run is package verification, not qualification evidence. The manual self-hosted `pqe-qualification.yml` is separate and unchanged.

| Job                                                    | Steps                                                                                                                                                                                                                                                                                                                                                                                        | Reproduce locally                                                                                                                                                                                              |
| ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checks`                                               | `npm run check`, `npm test`, loopback delivery HTTP tests, `npm run check:spec`, `npm run test:qualification`, `npm run build`                                                                                                                                                                                                                                                               | The same commands in a clean clone (`git clone <checkout> <dir>`), so that git-ignored evidence and `.runtime` are absent as in CI                                                                             |
| `consumers`                                            | Installs stock Chromium and WebKit for the locked Playwright version into `.cache/playwright` with their system packages, then `npm run test:consumers` (portable) and `npm run test:accessibility`                                                                                                                                                                                          | `PLAYWRIGHT_BROWSERS_PATH=.cache/playwright npx playwright install chromium webkit` (a download; ask first), then `PQE_CONSUMER_BROWSER=playwright npm run test:consumers` and `npm run test:accessibility`    |
| `postgres (PostgreSQL 17)`                             | Installs the PGDG server binaries without a default cluster, `npm run db:up`, `npm run test:postgres`, checks the observed major, runs [delivery E2E](#test-e2e) through Nginx in stock Chromium and WebKit, then `npm run db:down`                                                                                                                                                          | For the database suite in a clean clone, set `PQE_PG_BIN` to the PostgreSQL 17 binary directory. Run `npm run db:up`, `npm run test:postgres` and `npm run db:down`. Local E2E requires the reference browser. |
| `runtime (Node 22.12.0, 22, 24, 26)`                   | Packs on the `.nvmrc` Node, switches to the matrix Node, runs `node scripts/test-example.mjs` (installs `examples/board` from the packed tarballs, builds it and runs its smoke test); on Node 22 and 26 also `npm test`. 22.12.0 is the `engines` floor and stays exact                                                                                                                     | `npm run pack:private`, then `node scripts/test-example.mjs --node <other node binary>` for each further Node (an `nvm` install, for example)                                                                  |
| `source adapter (PostgreSQL 17 and 18, TLS)`           | Starts the TLS `pg17` and `pg18` component profiles of `tests/pro/profiles.mjs` on the runner's Docker Engine (`PQE_PRO_QUALIFICATION_SET=component`, `PQE_PRO_DOCKER_HOST=github-actions`), runs `tests/pro/postgres.test.ts`, `source-tenant-scope.test.ts`, `source-clock.test.ts` and `postgres-races.test.ts` with `node --test`, then stops the profiles                               | Not on the reference checkout: the CI host mode is refused off GitHub Actions and Linux, and the reference checkout uses the qualification stands                                                              |
| `coordination and domains (PostgreSQL 17 and 18, TLS)` | `npm run build`; pulls the digest-pinned `node:24.16.0` image and passes its ID as `PQE_PRO_CI_NODE_IMAGE`; starts the `pg17`, `pg18` and `control` component profiles; runs `migrate-control`, `bootstrap-control-v3`, `bootstrap-provider-v4`, `bootstrap-control-v5` and `bootstrap-control-ci.mjs`; serial `node --test` for coordination, domains, control ledger and delivery provider | Not on the reference checkout, for the same reason                                                                                                                                                             |

On both disposable source profiles, `tests/pro/source-tenant-scope.test.ts` checks that all seven business tables reject an empty tenant ID with the named check constraint. Each attempted insert is rolled back. A separate reader session checks the [tenant policy](../domains/data-model.md#setting-contract) without application filters, first with no scope, then with two different tenants and an empty setting. No rows remain visible after commit or rollback.

The source adapter job also runs `tests/pro/http.test.ts` and `tests/pro/control-budget-http.test.ts` in a separate HTTPS step before stopping the PostgreSQL 17 and 18 profiles. The tests use real loopback TLS connections, including a separate CA for the wrong-trust case. They cover connection reuse, framing and body limits, transport deadlines, cancellation and ownership in the source and control adapters. The `adapters` artifact retains their TAP report as `https.tap`.

The `Metrics summary over HTTPS` step runs `tests/pro/metrics-summary-native.test.ts` with the disposable PostgreSQL 17 profile's certificates. It checks the real loopback `/metrics/summary` route for authentication before snapshot construction, the exact route and method, and rejection of responses larger than 64 KiB before publication. The `adapters` artifact retains `metrics-summary.tap`.

The coordination job runs `tests/pro/provider-sdk.test.ts` through the public packages against a disposable PostgreSQL ledger and real loopback HTTPS. It checks duplicate dispatch, schema rejection, cancellation, settlement and shutdown.

The coordination job runs all three native delivery provider files from the `provider` suite (`provider.test.ts`, `provider-completion.test.ts` and `provider-cancellation.test.ts`). The provider container uses the disposable TLS control database, with its HTTPS port published only on the runner's loopback interface. The tests cover durable cancellation tombstones, replay and recovery after a trusted Docker fence, admission and completion under real PostgreSQL locks, and independent settlement after the HTTP cancellation cutoff. The job summary and `coordination` artifact include the test outcomes.

A separate step in the same job runs `tests/pro/control-pool.test.ts` against the disposable PostgreSQL 17 control and PostgreSQL 18 profiles. It verifies TLS session reuse after a local checkout refusal and permanent pool fencing for the control and provider stores after a loopback transport cut. An independent database connection verifies that the original sessions are gone. The `coordination` artifact retains `control-pool.tap` and the backend observations.

The `application-core` step runs `tests/pro/application.test.ts` and `tests/pro/optional-admission-native.test.ts` serially against disposable PostgreSQL 17 and the control profile. On GitHub-hosted Linux the workers reach their verified coordinator and provider containers over the owned Docker bridge with TLS. The tests cover admission and retirement of three workers and refusal before dispatch while six delivery operations remain held. The `coordination` artifact retains `application-core.tap` and the fixture cleanup reports.

Differences from the reference host, each selected explicitly and never a fallback:

- **Reference-host evidence.** Eight contracts bind git-ignored evidence: the rc5 to rc11 target tests in `tests/qualification/profile-sets.test.mjs` and the witness-manifest part of RSC1 in `tests/qualification/registered-session.test.mjs` (its V7 hash checks still run). Without the files they are reported as skipped with the missing path (`tests/qualification/reference-evidence.mjs`). On the reference checkout, recognised by qualification sets under `.runtime`, a missing file still fails.
- **Platform.** No test is skipped for the platform: the tests that pin the macOS arm64 Colima host already branch on it and assert the refusal on any other platform (`tests/qualification/m5-reference-host.test.mjs`), and the CA contract uses the `openssl` on `PATH` off macOS.
- **Browser.** `PQE_CONSUMER_BROWSER=playwright` makes `scripts/test-consumers.mjs` launch stock Playwright Chromium and WebKit, take the shared run lock without verifying the reference bundle, use the system temporary directory, and label `results.json` and `stock-browser.json` as `stock-playwright`. It is refused under a qualification parent and with `--native-ssr`. Unset keeps the reference browser.
- **Database.** A checkout without qualification sets selects `.runtime/postgres` on 127.0.0.1:55432 with any PostgreSQL 17 binaries in `PQE_PG_BIN`; the 17.6 pin, cluster identity and explicit set apply only on the reference checkout. PostgreSQL 18 is not in the `postgres` job's matrix because the loopback test reader accepts only major 17 (the source adapter job covers 18), and PostgreSQL 16 is unsupported because every adapter sets `transaction_timeout`.
- **Installations.** [`scripts/ci-install.sh`](../../scripts/ci-install.sh) installs PostgreSQL, the browsers' system packages and the browsers. Updating the package lists, downloading the packages and downloading the browsers each have three attempts of two minutes. Only an attempt that ran out of time is repeated, and completed files are kept. An annotation names the slow phase.
- **Database storage.** The coordination job keeps the volumes of its disposable PostgreSQL servers in memory. On some hosted runners a durable commit took 150 to 350 ms, longer than the 200 ms preparation deadline, and requests correctly ended with HTTP 504. The servers keep `fsync` and `synchronous_commit` on, but this job says nothing about the latency of a real disk or about recovery after a host failure.
- **Container network.** Docker adds a host network link for each started container, and the link receives its IPv6 address one to two seconds later. Chrome then aborts its open requests with `ERR_NETWORK_CHANGED`. The [browser fixture](../../tests/pro/host-network.ts) waits up to ten seconds for all pending addresses before it starts the hosted Chrome.
- **Docker host.** `PQE_PRO_DOCKER_HOST=github-actions` selects the CI host mode of `scripts/qualification/docker-host.mjs`: it admits only the runner's own Docker Engine at `unix:///var/run/docker.sock` on an Ubuntu Linux runner with `GITHUB_ACTIONS=true`, and only for the disposable `component` profiles; any other combination fails with `CI_DOCKER_HOST_MISMATCH`, and unset keeps the Docker Desktop and reference-host rules. The same explicit mode (`isCiComponentMode`) is the only place where `PQE_PRO_CI_NODE_IMAGE` replaces the recorded reference Node image ID for worker and provider containers, and the only place where `tests/pro/bootstrap-control-ci.mjs` runs: it installs the v6 to v8 operation, outcome lookup and registered-session functions on the fresh control profile with the qualification installers' own installation guards, writer attestations and seals, and leaves out what binds the reference host (qualification-set identities, operator locks, quiet-audit custody, peer scans, restore storage, evidence). The qualification installers are unchanged and still refuse the component set. The PRO suites run with `node --test`, not through `tests/pro/run.mjs`, which is the qualification wrapper (run lock, evidence manifest, host memory on macOS) and refuses component profiles.

The consumers job runs `PLAYWRIGHT_BROWSERS_PATH=.cache/playwright node --test tests/consumers/next/component.test.mjs` after building the library. The test builds an isolated Next.js App Router application with Webpack and starts it on loopback. Stock Chromium and WebKit verify independent SSR requests, hydration without an extra fetch, explicit NDJSON refresh and disposal after router refresh. A failure becomes an annotation, and the `consumers` artifact retains `next.tap`.

The **Angular 22 browser and SSR** job uses Node 24.16.0, builds the public workspace packages and runs `node --test tests/consumers/angular22/component.test.mjs` with stock Chromium and WebKit. It renders two independent server-side applications and verifies hydration reuses the server DOM with zero requests. It also checks signal updates, passive unsubscribe and cancellation with complete transport cleanup when the owner is destroyed.

The **source adapter (gRPC, TLS)** job builds the workspace package and runs `node --test tests/grpc/component.test.mjs`. A real grpc-js server binds to loopback with a temporary certificate. The tests cover verified TLS with HTTP/2 negotiation, registered method selection, request and response limits, cancellation and the propagated deadline.

The **source adapter (Redis, TLS)** job starts the digest-pinned Redis 7.4 image on the hosted runner, bound to loopback. The component suite checks authenticated GET and HMGET, ACL isolation, missing values and the response bound. A separate `node --test tests/redis/wire.test.mjs` uses a TLS peer to cut the connection, interrupt dispatch and check local settlement. Both use the built workspace package.

The **source adapter (MySQL 8.4, TLS)** job builds the workspace package and runs `tests/mysql/component.test.mjs` on the pinned official image bound to loopback. It requires an explicit hosted CI opt-in. The fixture verifies TLS, separate reader accounts and isolation between tenant schemas. The package tests exercise parameter binding, successful physical settlement, cancellation through the source facade on abort and deadline, row and byte limits, and debt when the control connection is lost or its server identity cannot be verified. An independent SQL connection observes the worker before cancellation and verifies its absence after settlement.

The `checks` job runs `node --test tests/delivery/http.test.ts` over ephemeral loopback ports. It checks JSON, NDJSON, independent enrichment authorization, invalid requests, graceful shutdown during streaming and overload at sixteen delivery calls with a fixture catalog and HTTP simulator. It also runs `node --test tests/pro/performance-runtime-resources.test.ts`. These tests check counter parsing, container identity checks before access and reporting of unavailable samples with an injected reader. They start no containers and measure no performance.

Five more steps share the coordination job's disposable profiles. They run serially after the application core suites. The `coordination` artifact retains each TAP report, and the job annotates failed tests and reports the counts for each step. A test file that hangs ends after four minutes.

The containment, mass cancellation and browser delivery tests write a [failure diagnostic](../../tests/pro/failure-diagnostic.ts) when they fail, and the annotation includes it. It names the test phase and every response other than 200 with the worker's own phases of that request, or the asset loading, browser errors and Nginx messages of each view. Browser messages are recorded only until the view has rendered, before the test enters a token.

After a failure, look at the first failed test. A commit with an unknown outcome keeps its reservation charged, so later tests on the same control database can fail their exact budget checks.

- `control-recovery.tap` covers cursor batches and confirmed rollback on the control and PostgreSQL 18 profiles (`native-fingerprint-window.test.ts`). In `control-runtime.test.ts` the coordinator dies with an open intent. Its successor rejects the old epoch and the client settles the original receipt. The worker allocation stays charged until retirement.
- `worker-safety.tap` covers three failed startup paths (`startup.test.ts`), invalid HTTPS requests and 32 incomplete request bodies (`boundary.test.ts`), and disabling future optional work while preserving required queries and independent enrichment authorization (`feature-containment.test.ts`). These workers use the same verified Docker bridge as the application core suites.
- `mass-cancellation.tap` covers `mass-cancellation.test.ts` on both PostgreSQL majors. On each major three workers take turns. A separate connection observes six blocked statements per worker and checks that all six original sessions disappear before the locks are released. The test then checks resource counters, readiness and a new query. The artifact includes `mass-cancellation-pg17.json` and `mass-cancellation-pg18.json`.
- `control-faults.tap` covers three failures with compiled workers and a compiled controller on the PostgreSQL 17 and control profiles. [Fleet takeover](../../tests/pro/fleet-control.test.ts) checks that the original workers keep their endpoint across controller replacement and that election alone releases no capacity. [Lost acknowledgements](../../tests/pro/control-acknowledgement.test.ts) checks committed command lookup without replaying business calls and retained debt after a partition. [Transport cutoff](../../tests/pro/destructive-cutoff.test.ts) checks that the short test shutdown policy keeps the reservation charged until trusted retirement and verifies the original database sessions are gone. This step retains only TAP. The reference reports contain authority and fencing data.
- `nginx.tap` covers [Nginx integration](#nginx-integration). The job retains only the TAP report for this step.

On the hosted Linux component runner, the [private HTTPS relay](../../tests/pro/control-fault-relay.ts) checks the default Docker bridge gateway against the local `docker0` interface before binding to that private IPv4 address. A mismatch fails setup. Only workers in these tests receive the corresponding `host.docker.internal` mapping. The relay forwards the remaining task budget over verified TLS to the controller's loopback port. A successor takes over the same port. Fault controls stay in the test process. Workers reach the provider directly through its verified container address.

### Nginx integration

The coordination job uses the runner's installed Nginx and Chrome. Each [proxy](../../tests/pro/proxy-fixture.ts) starts as a separate foreground process on a new loopback port with private temporary paths. It serves the compiled workspace and forwards `/v1/` over verified TLS with buffering, caching and upstream retries disabled. The fixture checks its master PID and waits for exit before tearing down the worker. The system service stays untouched.

- [Browser trust and HTTP/2](../../tests/pro/browser-trust.test.ts) check the exact proxy certificate in a fresh Chrome profile, rejection of a different leaf, and a 502 with no HTTP dispatch when the upstream CA is wrong. A seventh HTTP/2 response completes while six are held. The upstream and the verified fallback use HTTP/1.1. A separate stream reset checks diagnostic reporting.
- [Browser delivery](../../tests/pro/browser.test.ts) holds the provider behind a private barrier. Chrome must render 18 rows through progressive NDJSON and the two-request variant while final JSON is still waiting. The test checks matching IDs, call counts, cancellation, tenant isolation and resource cleanup.
- [Backpressure](../../tests/pro/backpressure.test.ts) checks a paused NDJSON response through Nginx, client disconnect and independent settlement at the worker, provider and database. A separate direct TLS writer probe exercises TCP backpressure and the idle timeout.
- [Private metrics](../../tests/pro/metrics.test.ts) checks authenticated worker and component scrapes, ownership of disconnected scrapes and public 404 responses for `/metrics`, `/metrics/prometheus` and `/metrics/summary` even with a valid worker credential.

The [isolated browser profile](../../tests/pro/trusted-browser.ts) uses the hosted Chrome channel only in Linux component CI. It verifies TLS without changing system trust. The reference browser checks and performance runs retain their own binary and verification requirements. Suites tied to reference images, stand identities or qualification stages, the comparison's load and fault suites and soaks remain outside CI.

## Designing tests

These rules are conventions enforced by review.

- **Test behaviour at the boundary that matters.** Cover the failure boundaries: a blocked group beside a visible initial page, deadlines, invalid-batch atomicity, early iterator return, disconnect cleanup, admission overload, generation races, source counters returning to baseline.
- **Control ordering explicitly.** Use controllable latches and injectable clocks. A sleep, random or fixed, proves nothing about streaming or ordering.
- **Observe physical work independently.** Count backends, sockets and processes through a separate observer, as the local suites do with their own PostgreSQL connection, instead of trusting the counters under test.
- **Know what a fixture proves.** An in-memory double proves the logic around a port. It never stands in for a real database, proxy, browser or provider, and a fast-only selection leaves those requirements pending.
- **Compare the variants fairly.** Ordinary JSON (B), progressive NDJSON (C) and root plus enrichment (D) use the same loaders and data, the same server profile and the same end-to-end client budget. Rotate the order of sequential runs, and count both HTTP and authorization boundaries of D.
- **Keep measurements apart.** Record cancellation intent separately from what happened; keep default drain, an explicit short test cutoff and an untested destructive cutoff distinct; keep retained heap after a quiescent collection, sampled heap, resident memory, provider-local unknown outcomes and PostgreSQL debt as separate figures; separate small paused responses through the proxy from the padded writer that really fills TCP buffers.
- **Report scope honestly.** A short synthetic success is not capacity, a finite local envelope is not unlimited runtime, and a small benchmark is not a production service level.
- **Never weaken a test to pass.** Do not relax an assertion, extend a deadline, loosen a schema, disable a check or replace an Nginx or browser test. Fix the boundary or report the limitation.
- **Keep discovery intact.** Suites find files by glob; a test moved out of its pattern silently stops running.
- **Language.** Test names and fixtures are in English; non-English business fixtures are allowed when they test Unicode handling.

- Record the observed PostgreSQL server version, driver version and binary source of every database run, separately from what an HTTP provider guarantees; a literal in a test is not an observed version.
- Every load run records offered load, scheduling lag, the client in-flight cap with any drops, and partial and rejected results beside successes.
- Judge a soak on its whole time series, not its first and last samples, and verify zero database backends and transactions independently at every checkpoint and at teardown.

## Known divergences

- `docs/soak-plan.md` calls the 1,500 ms budget a "first-fetch budget"; `tests/soak/client.ts` applies it end to end, after the enrichment call for D.
