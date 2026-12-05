# Progressive Query Engine

Progressive Query Engine (PQE) is a TypeScript library, with a reference deployment, that executes registered queries under strict deadlines and publishes their results progressively.

A page often needs one required result quickly and several optional, slower ones (PQE calls them groups): for example a product list from PostgreSQL and delivery terms from a slow HTTP provider. Waiting for everything delays the page. Giving up on the slow part by timeout leaves SQL statements and HTTP calls running with nobody accounting for them. PQE answers both problems.

- **Progressive publication.** A response is a stream of newline-delimited JSON (NDJSON) events: one `initial` event with the required data, at most one `patch` per optional group, then one `complete`. A stream that ends without `complete` is an interruption, never a short success.
- **Deadlines with proof of settlement.** Every execution runs under a time budget. A timeout or a cancellation does not prove that the physical work stopped, so the engine keeps the capacity of an operation reserved, or counts it as visible debt, until settlement is proven.
- **Separate ownership.** The engine owns preparation, scheduling, deadlines, publication and physical resources. The domain that registers a query owns its authorization, data semantics and SQL.

The repository is a modular monolith. It holds the engine, two reference domains (Catalog and Work Items), a reference deployment with three process roles (worker, controller and delivery provider), and browser and React clients.

## Status

- The package is private (`"private": true` in `package.json`). Licensing is undecided and no open-source licence is granted: read the [distribution notice](NOTICE.md). Publication and deployment need separate decisions.
- A qualification programme called PRO tests a reference deployment before any release. Its current state is recorded in [docs/qualification/state.md](docs/qualification/state.md). A specification section, an authored test or a passing smoke run is not a release certificate, and the programme covers the reference deployment only: a consumer's own infrastructure needs its own validation.
- The [behaviour specification](docs/Progressive-Query-Engine-Production-Design.md) describes the target. A requirement there is not evidence that the feature exists.

## Using the package

The package name is `progressive-query-engine`. It is ESM only and ships type declarations. Each entry point is a subpath of the package, for example `progressive-query-engine/server`.

| Entry point    | Contents                                                                                                   |
| -------------- | ---------------------------------------------------------------------------------------------------------- |
| `server`       | The engine, query and contract definitions, the ports a host implements, and direct server-side rendering. |
| `protocol`     | Contract definition, the NDJSON parser, the progressive reducer, and snapshot and enrichment validation.   |
| `node`         | The Node HTTP query server, the NDJSON encoder, the OIDC identity port and the reference worker runtime.   |
| `postgres`     | The PostgreSQL source adapter (PostgreSQL 17 or 18).                                                       |
| `http`         | The HTTP source adapter and the cooperative delivery provider.                                             |
| `coordination` | The coordination service between processes, with its control client, PostgreSQL store and fencing journal. |
| `browser`      | The browser query store and its fetch transport.                                                           |
| `react`        | React hooks over the browser store.                                                                        |
| `telemetry`    | The bounded telemetry collector with its phase and resource metrics.                                       |

The supported Node range is the `engines` field of `package.json`. React is an optional peer dependency that only the `react` entry point needs. The tarball contains `dist/`, this file, `NOTICE.md`, `dependency-notices.json` and `sbom.cdx.json`, so the links in this file resolve only in the source repository.

## Requirements

- **Node 24.13.0**, pinned in `.nvmrc`. The `engines` field of `package.json` accepts `>=24.13.0 <25`, and npm does not enforce it here, so check `node --version` yourself. Scripts and tests execute the TypeScript sources directly through Node's built-in type stripping; an older Node cannot run them.
- **npm**, as shipped with that Node. Install the locked dependencies with `npm ci --ignore-scripts`.
- **Nginx** on `PATH`, only for the lab below.

## Run the fixture lab

The lab is a small browser page that shows the same catalog page delivered in three ways: ordinary JSON, progressive NDJSON, and root JSON followed by a separately authorized enrichment request. In fixture mode it needs no database.

```sh
npm ci --ignore-scripts
npm run dev:fixture
```

Then open <http://127.0.0.1:9080>. The command runs `scripts/dev.mjs`, which:

1. builds the browser bundles with esbuild;
2. writes its own Nginx configuration under `.runtime/`, without touching a system Nginx installation;
3. starts the lab server on port 9081 with an in-memory catalog, and in the same process an HTTP delivery simulator on port 9082;
4. starts Nginx on port 9080 in front of the lab server.

Everything binds to `127.0.0.1`. Set `PQE_PORT` to move the three-port range and `PQE_NGINX_BIN` to choose the Nginx executable. Stop with Ctrl+C.

The lab runs with a fixed trusted identity and has test controls, so never expose it beyond loopback. `npm run dev` starts the same lab on a project-owned PostgreSQL database; that command and every other one that starts a service are described in the [suite reference](docs/engineering/testing.md). The lab code is described in [docs/domains/legacy-lab.md](docs/domains/legacy-lab.md).

## Static checks

```sh
npm run check
```

This runs four checks in order, and none of them starts a service:

| Script               | Checks                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `lint`               | ESLint over the whole repository, with no warnings allowed.                                                                                 |
| `format:check`       | Prettier formatting of the whole repository.                                                                                                |
| `typecheck`          | Four TypeScript programs: server, browser, end-to-end tests and qualification code.                                                         |
| `check:architecture` | Import directions in `src`: domain and application code must not import outer layers, and the engine must not import the reference domains. |

`npm run lint:fix` and `npm run format` rewrite the whole repository even when given a path. To work on a few files, use the scoped commands in [docs/development-quality.md](docs/development-quality.md).

## Documentation

- [docs/README.md](docs/README.md) is the index of all documentation.
- [AGENTS.md](AGENTS.md) holds the rules for coding agents. An agent reads it before anything else: it limits which commands may run and when.
- [docs/development-workflow.md](docs/development-workflow.md) describes how a change is planned, implemented and tested.
- [docs/domains/glossary.md](docs/domains/glossary.md) explains the project's terms.

## Source layout

The code under `src` is divided by bounded context, and inside a context by layer (`domain`, `application`, `infrastructure`, `presentation`). Dependencies point inward. The [context map](docs/domains/README.md) explains the rules and walks through one request.

| Directory                                                    | Contents                                                       | Page                                                         |
| ------------------------------------------------------------ | -------------------------------------------------------------- | ------------------------------------------------------------ |
| `src/execution/domain`, `src/execution/application`          | The engine: query model, publication, admission and deadlines. | [Query execution](docs/domains/query-execution.md)           |
| `src/execution/infrastructure`, `src/execution/presentation` | PostgreSQL and HTTP sources, identity, the Node server.        | [Execution adapters](docs/domains/execution-adapters.md)     |
| `src/execution/infrastructure/coordination`                  | Coordination of capacity and authority between processes.      | [Coordination](docs/domains/coordination.md)                 |
| `src/catalog`                                                | The Catalog reference domain.                                  | [Catalog](docs/domains/catalog.md)                           |
| `src/work-items`                                             | The Work Items reference domain.                               | [Work items](docs/domains/work-items.md)                     |
| `src/reference-provider`                                     | The cooperative delivery provider.                             | [Delivery provider](docs/domains/delivery-provider.md)       |
| `src/reference`, `src/reference-control`                     | The reference worker and controller runtimes.                  | [Reference runtime](docs/domains/reference-runtime.md)       |
| `src/protocol`, `src/browser`, `src/react`, `src/exports`    | The wire protocol, the clients and the package entry points.   | [Protocol and clients](docs/domains/protocol-and-clients.md) |
| `src/shared`, `src/telemetry`                                | Shared runtime helpers and telemetry.                          | [Shared and telemetry](docs/domains/shared-and-telemetry.md) |
| `src/server`, `src/web`                                      | The lab shown above.                                           | [Legacy lab](docs/domains/legacy-lab.md)                     |

Outside `src`: `tests` holds the suites, `scripts` the build, check and qualification tooling, `infra` the Nginx template, a database schema and static browser assets, and `ops` the container, CI, dashboard and alert-rule assets.

## Verification

Verification has four levels. A pass at one level never certifies the next.

1. **Static checks**, described above.
2. **The fast suite.** `npm test` runs the `tests/*.test.ts` files serially with the Node test runner. Run one file with `node --test tests/<name>.test.ts`. `npm run check:spec` compiles and runs the code appendices of the specification.
3. **The long suites.** They need a real PostgreSQL server, Nginx, browsers or containers. Most of them take an exclusive run lock and some rewrite tracked files, so run one at a time. The [suite reference](docs/engineering/testing.md) says what each suite proves, what it needs and what it locks. Read it before running any of them.
4. **The PRO qualification.** One pipeline runs every stage, including two two-hour soak runs, on a dedicated reference host against a frozen copy of the source. The [qualification overview](docs/qualification/README.md) explains the pipeline, the host and the decision rules.

A fixture never stands in for a real database, browser or provider.
