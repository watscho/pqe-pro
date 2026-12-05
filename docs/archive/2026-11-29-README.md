# Progressive Query Engine

A private, DDD-oriented TypeScript query-execution engine with independent Catalog and Work Items reference domains. Execution owns preparation, scheduling, deadlines, publication and physical resource ownership; each registered domain owns authorization, data semantics and SQL. Browser/React clients and direct SSR consume validated public contracts.

## PRO qualification

The [approved program](docs/PQE-PRO-Implementation-Plan.md), [acceptance matrix](docs/PRO-Acceptance-Matrix.md) and [implementation checkpoints](docs/implementation-status.md) distinguish implemented components from completed release gates. Complete RC qualification is pending. A specification, authored suite or passing smoke test is not a release certificate.

The private package has explicit `server`, `protocol`, `node`, `postgres`, `http`, `coordination`, `browser`, `react` and `telemetry` ESM/declaration exports. Production worker, controller and cooperative-provider images are separate from the controlled lab. The declared reference matrix is Node 24, direct PostgreSQL 17/18 with verified TLS, and React 18/19. Consumer-specific infrastructure still requires its own validation.

Current qualification uses the explicit project-owned Docker set `candidate-20261027-rc1`: PostgreSQL 17/18/control on loopback ports 56732/57732/58732. Its independent volumes, cluster UUIDs, certificates, credentials and ledgers are under `.runtime/candidate-20261027-rc1/profiles/`. Retained `component`, `candidate-20261026` and `candidate-20261027` campaigns preserve their failed evidence and unidentified reservations; stopping their containers does not release debt. Never reset their journals or volumes to obtain admission.

On the dedicated reference runner, set `PQE_REVIEWED_SOURCE_SHA256` to the independently reviewed aggregate source hash, then execute:

```sh
PQE_PRO_QUALIFICATION_SET=candidate-20261027-rc1 npm run verify:pro -- \
  --profile release \
  --node-base node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203 \
  --source-sha256 "$PQE_REVIEWED_SOURCE_SHA256" \
  --execute
```

Verification owns the exclusive test queue, freezes exact source/package/image inputs, and preserves failures. It includes both uninterrupted 7,200-second active soaks, plus separate comparison, stress, skew, browser, packaging and guarded fault stages. Source budgets, thresholds and active intervals are fixed before traffic; no active-window forced GC or time-based debt release is allowed. Build and verification perform no external publication or deployment. PQE licensing remains undecided and the package remains private.

## Run locally

The following commands run the historical six-stage Catalog lab: required catalog page → one slow HTTP delivery group → NDJSON → browser through Nginx. It compares ordinary JSON (B), progressive NDJSON (C), and root JSON followed by independently authorized enrichment (D), using its separate Homebrew PostgreSQL profile.

Requirements: the pinned Node 24 runtime family, npm, Nginx, and PostgreSQL 17 binaries (`initdb`, `pg_ctl`, `pg_isready`, `pg_amcheck`) on PATH. The verified environment uses Node 24.13.0, Nginx 1.29.8, PostgreSQL 17.6 (Homebrew), and pg 8.23.1. Set `PQE_PG_BIN` to the PostgreSQL binary directory if needed. Everything binds to loopback. This lab has a fixed trusted identity and test controls; do not expose it publicly.

```sh
npm ci --ignore-scripts
npm run db:up
npm run dev
```

Open [http://127.0.0.1:9080](http://127.0.0.1:9080). The owned dev supervisor builds the browser bundle, starts Node on 9081 and the HTTP simulator on 9082, and starts Nginx on 9080. It writes isolated Nginx configuration/temp files under `.runtime/` and does not edit a system Nginx installation. Set `PQE_PORT` to change the three-port range or `PQE_NGINX_BIN` to select an executable. Stop with Ctrl+C.

`db:up` creates or starts only the project-owned cluster in `.runtime/postgres/data`, on `127.0.0.1:55432`, database `pqe_local_test`. It checks ownership markers and the database OID, creates the test schema, and inserts missing synthetic seed rows without resetting existing rows. It does not use an existing PostgreSQL service on 5432. Bootstrap/observer credentials and the separate SELECT-only application credentials stay in private ignored files under `.runtime/postgres/`; do not copy them into documentation. `npm run db:status` checks this cluster and `npm run db:down` stops it without deleting data. Stopping the web supervisor leaves this database running.

PostgreSQL is the default catalog source. Startup refuses a missing/unverified database, an unsafe role, or an unsupported server version; it never silently falls back to fixtures. `npm run dev:fixture` retains the historical in-memory experiment explicitly.

Use **Compare all** for a live side-by-side view. The source profile can be fast, slow, timeout, invalid, or held on a latch. **Release hold** opens the latch. **Stop** cancels current requests. These loopback lab controls are separate from query input; clients cannot set source URLs or timeouts in the public query contract.

## Verify

```sh
npm run check
npm test
npm run check:spec
npm run build
npm run test:postgres
npm run db:check
npm run browsers:install
npm run test:e2e
```

The server, browser, and cross-platform E2E harness have separate TypeScript configurations. Import checks enforce inward domain/application dependencies. The build inspects browser inputs for accidental server/infrastructure imports. E2E owns a separate Nginx/Node range, 9180–9182, and runs Chromium and WebKit serially with no retries. Browser downloads stay in `.cache/playwright/`.

The 19 native PostgreSQL checks use only this owned test database. They independently observe SQL and transaction state, saturate pools, cancel executing SQL, terminate owned test backends, verify rollback/scope reset, and compare two trusted tenant compositions with overlapping IDs. `db:check` checkpoints this database and runs `pg_amcheck`, recording its log. See the [native qualification evidence](docs/evidence/postgres/qualification.md) and [adapter decision](docs/adr/001-local-postgres-adapter.md).

For the separate load/fault stage, stop the preview and other database/browser suites, then run:

```sh
npm run test:resilience
npm run db:check
npm run dev
```

The resilience suite owns ports 9480–9482 and 9491 and a private run lock. It performs pool saturation, open-loop B/C/D load, SQL/HTTP cancellation storms, paused readers, actual TCP backpressure, and a **real fast stop/restart of only the owned test PostgreSQL cluster**. Teardown restores the cluster without resetting data. Raw results and an English [load/fault report](docs/evidence/resilience/report.md) are generated together. The normal preview is restarted separately by `npm run dev`.

Unresolved PostgreSQL debt blocks readiness/admission. The source/composition owner can explicitly call `reconcile()` after recovery; concurrent calls join, guards are rechecked, and only confirmed absent backends release leases. No public recovery route or automatic business retry exists. Restarting the standalone pool-20 entry point alone does not establish fleet debt safety; the admitted fleet profile below has a separate persistent generation owner.

## Local soak

Read the [predeclared soak plan](docs/soak-plan.md). With the owned PostgreSQL database running, stop the preview and other suites, then run:

```sh
npm run test:soak:smoke
npm run test:soak
```

The full profile has two minutes warmup, then six five-minute active cycles at 30 logical queries/s with equal B/C/D and 30% planned cancellation at 100 ms. Twelve-second idle checkpoints and teardown add to the 30 minutes of main traffic. On macOS, `/usr/bin/caffeinate -i npm run test:soak` keeps this command from idle sleep while it runs. This does not change system power preferences.

Application/simulator run in a separate Node process from the generator, PostgreSQL observer and artifact writers. Nginx/application/simulator own 9580–9582. The harness measures child RSS/heap/CPU/event-loop behavior, source/connection counters, independently observed PostgreSQL activity, repeated cleanup and retained-heap checkpoints. GC runs only outside active traffic. It does not stop PostgreSQL or change seed data.

Each run gets its own folder under `docs/evidence/soak/` with a source/criteria manifest, raw request and telemetry JSONL, CSV, checkpoints, result/analysis JSON, English report and SVG charts. Smoke and failed runs are preserved separately; smoke never qualifies as a long soak. The shared resilience lock prevents overlapping runs. Restart the normal preview with `npm run dev` when finished.

The completed [English soak report](docs/evidence/soak/report.md) records 54,000 main attempts, the retained-heap trend, repeated zero-debt cleanup and the exact finite qualification scope.

## Local multi-instance qualification

With the owned test database running, stop the preview and other database suites, then run:

```sh
npm run test:fleet
npm run dev
```

The fleet suite owns Nginx 9680, applications 9681/9691/9701 and their adjacent simulator ports, plus the shared exclusive resilience lock. It starts two, then three separate application processes with six business/source units each. The conservative allocation is 18 business + 3 settlement + 1 coordinator + 8 operational reserve + 18 transient cancel transports = 48 against PostgreSQL max_connections 64. The standalone 20-connection profile is separate; do not multiply it by three and assume the same budget.

A separate local coordinator persists whole-generation reservations in one canonical cluster-bound journal under `.runtime/fleet/`. Running, draining and orphan generations count together; there is no surge slot. Do not delete/reset this journal or its owner directory to bypass unresolved debt. Retirement requires confirmed process exit and positive PostgreSQL absence. Normal startup refuses a stale owner; the explicit local recovery profile below validates process intents and preserves the journal.

Six scenarios cover 2/3-worker B/C/D routing, saturated pool cancellation waves, HTTP cancellation, default and short-cutoff graceful shutdown, and real worker SIGKILL with a stopped owned PostgreSQL backend. Only a PID/start-time/application-name verified backend in the owned database receives SIGSTOP; a separate watchdog attempts SIGCONT after 15 seconds or parent disconnect. The coordinator is gracefully restarted in another process while the journal retains the old generation's full reservation. New admission waits for confirmed backend disappearance. No database reset, cluster shutdown or public fault endpoint is used.

Raw results, samples, journals, logs and source/history audits stay in per-run folders, including failed attempts. The [English report](docs/evidence/fleet/report.md) records the passing run and limitations; [ADR 002](docs/adr/002-local-fleet-reservations.md) explains conservative ownership and the Nginx retirement barrier. This fifth-stage evidence covers single-host generation durability; coordinator SIGKILL is qualified separately below. Distributed HA, rolling surge and production capacity remain open. The prior soak remains evidence for its own source manifest.

## Coordinator crash recovery

With the normal preview and other DB suites stopped:

```sh
npm run test:coordinator-recovery
npm run dev
```

Prerequisite: an empty canonical journal initialized by npm run test:fleet. The recovery suite deliberately refuses to invent a missing ledger or discard existing reservations.

The dedicated suite executes 11 local scenarios, including real coordinator SIGKILL, two simultaneous recovery contenders, lost PostgreSQL sessions while a writer still lives, deterministic journal publication/acknowledgement failures, missing/corrupt metadata refusal and legacy owner migration. It reuses the canonical journal and existing 18-business/48-conservative/64-server allocation. A new owner token never releases worker debt. Recovery is an explicit trusted recoverStaleOwner option; live/uncertain process intents prevent takeover even after their DB session is gone. No age-based cleanup or journal reset is permitted.

The [English recovery report](docs/evidence/coordinator-recovery/report.md) and [ADR 003](docs/adr/003-coordinator-crash-recovery.md) record the exact local scope. Metadata fixtures restore only exact owned backups. The cluster stays running; no schema or privilege change is needed. Distributed HA, host reboot/power loss and production allocation remain open.

## Lint and formatting

ESLint and Prettier are pinned development dependencies. Run npm run check for zero-warning strict typed lint, Prettier verification, strict platform types and inward DDD import checks. Use npm run lint:fix and npm run format to update maintained source. Generated bundles, caches and historical evidence are excluded; reference Markdown code examples are preserved. [Development quality](docs/development-quality.md) documents the commands, coverage and justified exceptions. The initial adoption also validates JSON in browser tests and removes unsafe iterator/DOM assumptions; it does not requalify historical soak hashes.

## Compare

With the lab running:

```sh
npm run benchmark
```

The default is three warmups per variant followed by 30 measured sequential rounds. Order rotates each round. All variants use the same PostgreSQL catalog, HTTP simulator profile, rendering path, and shared 1500 ms client budget. There is no artificial root delay; the delivery simulator delays 600 ms. The script refuses a non-PostgreSQL catalog by default. `PQE_BENCH_SAMPLES` selects 3–300 rounds; `PQE_BENCH_URL` selects a running Nginx route. The script writes [measured results](docs/evidence/benchmark.md) and [raw observations](docs/evidence/benchmark.json), with a PostgreSQL snapshot under `docs/evidence/postgres/`. The live **Compare all** action is concurrent and is not the sequential benchmark. The [historical fixture comparison](docs/evidence/fixture/benchmark.md) includes a 25 ms artificial root delay, so changes between stages cannot be attributed solely to PostgreSQL.

## Structure

- `src/catalog/domain`: product/scope/authorization rules and schemas.
- `src/catalog/application`: catalog query/enrichment use cases and source ports.
- `src/catalog/infrastructure`: PostgreSQL repository/pool/cancellation owner, optional fixture repository, and one-call HTTP delivery adapter.
- `src/execution/domain`: transport-independent publication aggregate.
- `src/execution/application`: sessions, task ownership, clock/lease ports, bounded event channel.
- `src/execution/infrastructure`: concrete clock, admission/source gates, local metrics.
- `src/protocol`: shared runtime event schemas, framing, and atomic client protocol reducer.
- `src/server`: Node HTTP presentation/composition and controlled simulator.
- `src/web`: browser client, generation ownership, and comparison workspace.

The catalog uses real parameterized SELECTs, a dedicated bounded pool, read-only transactions, a non-owner/non-bypass reader role, and FORCE RLS. Tenant/principal/price/currency settings are transaction-local. SQL cancellation uses the pinned driver's guarded BackendKeyData fields and a PostgreSQL 17 CancelRequest. Physical leases remain owned until SQL/cleanup settles; uncertain transport failures retain debt until the server independently confirms backend disappearance. No transaction waits for a browser write.

The simulator is a distinct HTTP endpoint in the same Node process. It deliberately continues remote work after local fetch cancellation, making the delivery adapter's `local_io` guarantee observable. The PostgreSQL adapter's `local_and_remote` scope was tested against a direct local connection; it does not qualify PgBouncer, TLS, PostgreSQL 18, arbitrary network partitions, or durable debt across restarts.

The slice supports one fixed 18-item chairs page, `newest`, GEL, and only the optional `delivery` group. Data remains synthetic, identity is server-controlled lab composition, and delivery remains simulated. The canonical specification describes a larger production target; pagination, reviews, fair queued scheduling, real authentication/provider integration, React/SSR, production telemetry, load/soak and release gates remain outside this slice.

Read the [English specification](docs/Progressive-Query-Engine-Production-Design.md), [implementation/evidence status](docs/implementation-status.md), and [AI/contributor instructions](AGENTS.md).
