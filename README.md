# Progressive Query Engine

[Website](https://watscho.github.io/pqe-pro/) · [Quick start](https://watscho.github.io/pqe-pro/docs.html) · [API reference](https://watscho.github.io/pqe-pro/docs.html#api)

Progressive Query Engine (PQE) is a TypeScript library, with a reference deployment, that executes registered queries under strict deadlines and publishes their results progressively.

A page often needs one required result quickly and several optional, slower ones (PQE calls them groups): for example a product list from PostgreSQL and delivery terms from a slow HTTP provider. Waiting for everything delays the page. Giving up on the slow part by timeout leaves SQL statements and HTTP calls running with nobody accounting for them. PQE answers both problems.

- **Progressive publication.** A response is a stream of newline-delimited JSON (NDJSON) events: one `initial` event with the required data, at most one `patch` per optional group, then one `complete`. A stream that ends without `complete` is an interruption, never a short success.
- **Deadlines with proof of settlement.** Every execution runs under a time budget. A timeout or a cancellation does not prove that the physical work stopped, so the engine keeps the capacity of an operation reserved, or counts it as visible debt, until settlement is proven.
- **Separate ownership.** The engine owns preparation, scheduling, deadlines, publication and physical resources. The domain that registers a query owns its authorization, data semantics and SQL.

The repository is a modular monolith. It holds the engine, two reference domains (Catalog and Work Items), a reference deployment with three process roles (worker, controller and delivery provider), and a browser client with React, Next.js, Vue and Angular bindings.

## Status

- [Version 0.8.1](CHANGELOG.md#081) repairs the installation of a single package with npm, shares one copy of `zod` with the application and stops servers without waiting for open connections. The public exports and protocol v1 are unchanged. The [release workflow](https://github.com/watscho/pqe-pro/actions/runs/51666597445) published all 15 packages with signed provenance for [PQE 0.8.1](https://github.com/watscho/pqe-pro/releases/tag/v0.8.1).
- [Version 0.8.0](CHANGELOG.md#080) makes integration easier: [`createPqe()`](packages/README.md#less-wiring-with-createpqe) with modes for common screens, handlers for Express, Fastify and [Next.js](packages/README.md#nextjs-app-router), and [`RestSource`](packages/README.md#a-rest-service). Protocol v1 and the raw API stay. The [migration guide](https://watscho.github.io/pqe-pro/docs.html#migration-guide) lists what behaves differently. The [release workflow](https://github.com/watscho/pqe-pro/actions/runs/51647179537) published all 15 packages with signed provenance for [PQE 0.8.0](https://github.com/watscho/pqe-pro/releases/tag/v0.8.0).
- [Version 0.7.2](CHANGELOG.md#072) reports an unexpected generation transition in `@pqe-pro/coordination` as `CONTROL_REJECTED` instead of `GENERATION_FENCED`. The public exports and protocol v1 are unchanged. The [release workflow](https://github.com/watscho/pqe-pro/actions/runs/51309592438) published all 15 packages with signed provenance for [PQE 0.7.2](https://github.com/watscho/pqe-pro/releases/tag/v0.7.2).
- [Version 0.7.1](CHANGELOG.md#071) links every package to the [documentation site](https://watscho.github.io/pqe-pro) and includes [runnable examples](https://watscho.github.io/pqe-pro/docs.html#runnable-examples).
- [Version 0.7.0](CHANGELOG.md#070) adds [memory planning](packages/README.md#planning-memory), [previous page display during refresh](packages/README.md#keeping-the-previous-page-visible) and [HTTP terminal observations](packages/README.md#http-terminal-observations). The [release workflow](https://github.com/watscho/pqe-pro/actions/runs/49505513706) published all 15 packages with signed provenance for [PQE 0.7.0](https://github.com/watscho/pqe-pro/releases/tag/v0.7.0). Keep all installed `@pqe-pro/*` packages on the same version. When upgrading from before 0.6.0, add a `"redis"` case to any exhaustive switch on `SourceAdapter.kind`. The packages use the [MIT License](LICENSE). Third-party notices are described in [NOTICE.md](NOTICE.md).
- The [changelog](CHANGELOG.md) tracks package releases. The public API may change between minor versions until 1.0.
- [Continuous integration](docs/engineering/testing.md#continuous-integration) runs static checks, fast tests, browser and SSR checks, and integration tests against PostgreSQL, MySQL, Redis and gRPC. The earlier formal PRO qualification programme is parked. Its records are in [docs/qualification/](docs/qualification/README.md).
- The [behaviour specification](docs/Progressive-Query-Engine-Production-Design.md) describes the target. A requirement there is not evidence that the feature exists.

## Using the packages

The library is split into several packages under the `@pqe-pro` scope, all built from the one `src` tree. Each is ESM only, ships type declarations and supports the Node range in its `engines` field. Install only the packages a host needs; each one brings its siblings through exact-version dependencies.

| Package                                                                              | Use it for                                                                                                                                                                                                          | Depends on                                                                                 |
| ------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| [`@pqe-pro/core`](https://www.npmjs.com/package/@pqe-pro/core)                       | The engine, query and contract definitions, the ports a host implements and direct server-side rendering (`@pqe-pro/core`); the protocol (`@pqe-pro/core/protocol`); bounded telemetry (`@pqe-pro/core/telemetry`). | `zod`                                                                                      |
| [`@pqe-pro/node`](https://www.npmjs.com/package/@pqe-pro/node)                       | The Node HTTP query server (NDJSON, JSON and enrichment routes), the NDJSON encoder and the monotonic clock.                                                                                                        | `@pqe-pro/core`                                                                            |
| [`@pqe-pro/oidc`](https://www.npmjs.com/package/@pqe-pro/oidc)                       | OIDC/JWT identity verification behind the engine's identity port.                                                                                                                                                   | `@pqe-pro/core`, `jose`                                                                    |
| [`@pqe-pro/source-postgres`](https://www.npmjs.com/package/@pqe-pro/source-postgres) | The PostgreSQL source adapter (PostgreSQL 17 or 18).                                                                                                                                                                | `@pqe-pro/core`, `pg`                                                                      |
| [`@pqe-pro/source-http`](https://www.npmjs.com/package/@pqe-pro/source-http)         | Two bounded HTTPS sources: `RestSource` for ordinary JSON services and `HttpSource` for one fixed endpoint.                                                                                                         | `@pqe-pro/core`                                                                            |
| [`@pqe-pro/source-grpc`](https://www.npmjs.com/package/@pqe-pro/source-grpc)         | [Bounded unary gRPC calls](docs/domains/execution-adapters.md#grpc) over verified TLS.                                                                                                                              | `@pqe-pro/core`, `zod`                                                                     |
| [`@pqe-pro/source-redis`](https://www.npmjs.com/package/@pqe-pro/source-redis)       | [Redis reads](docs/domains/execution-adapters.md#redis) over TLS with tenant-specific ACLs.                                                                                                                         | `@pqe-pro/core`, `zod`                                                                     |
| [`@pqe-pro/source-mysql`](https://www.npmjs.com/package/@pqe-pro/source-mysql)       | [MySQL 8.4](docs/domains/execution-adapters.md#mysql-84) with tenant-specific readers and active cancellation.                                                                                                      | `@pqe-pro/core`, `mysql2`, `zod`                                                           |
| [`@pqe-pro/coordination`](https://www.npmjs.com/package/@pqe-pro/coordination)       | The coordination service between processes, with its control client and server, PostgreSQL store, fencing journal and settlement probes.                                                                            | `@pqe-pro/core`, `@pqe-pro/node`, `@pqe-pro/source-postgres`, `@pqe-pro/source-http`, `pg` |
| [`@pqe-pro/provider-http`](https://www.npmjs.com/package/@pqe-pro/provider-http)     | [HTTPS provider SDK](docs/domains/delivery-provider.md#using-the-sdk) for runtime-owned handlers and durable PostgreSQL receipts.                                                                                   | `@pqe-pro/core`, `@pqe-pro/node`, `@pqe-pro/coordination`, `pg`, `zod`                     |
| [`@pqe-pro/browser`](https://www.npmjs.com/package/@pqe-pro/browser)                 | The browser query store and its fetch transport. It contains no Node or server code.                                                                                                                                | `@pqe-pro/core` (protocol only)                                                            |
| [`@pqe-pro/react`](https://www.npmjs.com/package/@pqe-pro/react)                     | React hooks over the browser store. React 18.3 or 19 is a peer dependency.                                                                                                                                          | `@pqe-pro/browser`, `@pqe-pro/core`                                                        |
| [`@pqe-pro/next`](https://www.npmjs.com/package/@pqe-pro/next)                       | [Next.js App Router](packages/README.md#nextjs-app-router) server rendering and request-scoped hydration.                                                                                                           | `@pqe-pro/browser`, `@pqe-pro/core`, `@pqe-pro/react`, peers `next` and `react`            |
| [`@pqe-pro/vue`](https://www.npmjs.com/package/@pqe-pro/vue)                         | Vue 3 composables for subscriptions and query ownership. Vue `>=3.5.47 <4` is a peer dependency.                                                                                                                    | `@pqe-pro/browser`, `@pqe-pro/core`                                                        |
| [`@pqe-pro/angular`](https://www.npmjs.com/package/@pqe-pro/angular)                 | Angular signals, dependency injection and SSR query ownership. Angular Core `>=22.3.2 <23` is a peer dependency.                                                                                                    | `@pqe-pro/browser`, `@pqe-pro/core`                                                        |

Typical installations:

- A Node query server: `@pqe-pro/core`, `@pqe-pro/node`, one or more sources, and `@pqe-pro/oidc` when identities come from an OIDC provider.
- For a React app, install `@pqe-pro/react`. [React example](packages/README.md#a-react-client)
- For the Next.js App Router on Node, use [the server and client entries](packages/README.md#nextjs-app-router) of `@pqe-pro/next`.
- For a Vue 3 app, install `@pqe-pro/vue`. [Vue example](packages/README.md#a-vue-client)
- For an Angular 22 app, install `@pqe-pro/angular` and use a Node version supported by Angular. CI verifies Angular 22.3.2 on Node 24.16.0. [Angular example](packages/README.md#an-angular-client)

Every module of `src` that a package needs belongs to exactly one package; a package reaches its siblings' modules by package name, never by copying them. The `./internal/*` subpath that some packages export exists only for those sibling imports and is not a public interface. The reference runtimes (`src/reference`, `src/reference-control`, `src/reference-provider`), the reference domains and the test applications are not part of any package.

Install from npm, for example `npm install @pqe-pro/core @pqe-pro/node @pqe-pro/source-postgres`. `npm run pack:private` writes one tarball per package under `artifacts/distribution/`; each contains `dist/`, the user README [packages/README.md](packages/README.md) (shown on npm, with examples a test type-checks), `LICENSE`, `NOTICE.md`, `dependency-notices.json` and `sbom.cdx.json`. Name every `@pqe-pro` package that you need: up to 0.8.0, npm does not install the siblings of a package by itself ([ADR 014](docs/adr/014-one-copy-of-zod.md)).

[examples/board](examples/board/README.md) is a complete small application on the packages: an HTTPS query server over an upstream HTTP service, a Node client and a React component. CI installs it from the packed tarballs and runs it on every supported Node line.

## OpenTelemetry

Use the [tracing adapter](packages/README.md#traces-with-opentelemetry) to follow a query from the active host span through source calls and the first cleanup report. The [metrics adapter](packages/README.md#metrics-with-opentelemetry) works independently. Both use the host SDK. See [how to interpret cancellation and cleanup](docs/operations/telemetry.md#execution-traces).

## Requirements

- **Node 24.13.0** for working on this repository, pinned in `.nvmrc`. Scripts and tests execute the TypeScript sources directly through Node's built-in type stripping, which needs Node 22.18 or later; the scripts are maintained on the `.nvmrc` Node. The published packages need Node 22.12.0 or later (`engines` is `>=22.12.0`, in `package.json` and every package), and CI runs the packed packages on 22.12.0 and on the latest 22, 24 and 26. npm does not enforce `engines` here, so check `node --version` yourself.
- **npm**, as shipped with that Node. Install the locked dependencies with `npm ci --ignore-scripts`.
- **Nginx** on `PATH` for the local delivery comparison.

## Compare delivery with a fixture catalog

The local page runs the same registered query through the PQE engine in three ways. Compare ordinary JSON, progressive NDJSON and root JSON followed by a separately authorized enrichment request. Fixture mode runs without a database.

```sh
npm ci --ignore-scripts
npm run dev:fixture
```

Then open <http://127.0.0.1:9080>. The command runs `scripts/dev.mjs`, which:

1. builds the browser bundles with esbuild;
2. writes its own Nginx configuration under `.runtime/`, without touching a system Nginx installation;
3. starts the comparison server on port 9081 with an in-memory catalog, and in the same process an HTTP delivery simulator on port 9082;
4. starts Nginx on port 9080 in front of the comparison server.

Everything binds to `127.0.0.1`. Set `PQE_PORT` to move the three-port range and `PQE_NGINX_BIN` to choose the Nginx executable. Stop with Ctrl+C.

The server uses a fixed identity and test controls. Keep it on loopback. `npm run dev` uses the same [delivery comparison](docs/domains/delivery-comparison.md) with a project-owned PostgreSQL database. The [suite reference](docs/engineering/testing.md) lists prerequisites and commands.

## Static checks

```sh
npm run check
```

This runs four checks in order, and none of them starts a service:

| Script               | Checks                                                                                                                                      |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `typecheck`          | Builds the package declarations (`build:library`), then four TypeScript programs: server, browser, end-to-end tests and qualification code. |
| `lint`               | ESLint over the whole repository, with no warnings allowed.                                                                                 |
| `format:check`       | Prettier formatting of the whole repository.                                                                                                |
| `check:architecture` | Import directions in `src`: domain and application code must not import outer layers, and the engine must not import the reference domains. |

`npm run lint:fix` and `npm run format` rewrite the whole repository even when given a path. To work on a few files, use the scoped commands in [docs/development-quality.md](docs/development-quality.md).

## Documentation

Start with [PostgreSQL to React](https://watscho.github.io/pqe-pro/docs.html#postgresql-to-react), [HTTP and NDJSON](https://watscho.github.io/pqe-pro/docs.html#http-and-ndjson) or [troubleshooting](https://watscho.github.io/pqe-pro/docs.html#troubleshooting). Search by package, export or method, for example `QueryStore.run`.

The [Documentation workflow](.github/workflows/pages.yml) builds and publishes the site to GitHub Pages on every push to `main`. To republish the latest version manually, run the workflow from `main` in GitHub Actions.

Run `npm run build:docs` after installing the repository dependencies. Open `artifacts/site/index.html` for the landing page or `artifacts/site/docs.html` for the Board quick start, guides and searchable API reference. Both work from disk with JavaScript enabled. Rebuild after editing package exports, declarations or guides. The reference describes the current checkout.

Add integration guides to [website/guides.md](website/guides.md). Begin each TypeScript fence with a unique file name comment such as `// items.ts`. The builder type-checks the guide modules together against the source entry points. Add public symbol notes and operation descriptions in [website/reference.mjs](website/reference.mjs) and type examples in [website/type-examples.mjs](website/type-examples.mjs). Short API usage fragments assume the surrounding host values. The browser check verifies that every export has an example.

With the repository Playwright browsers installed, run `PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/playwright" node website/test.mjs` after the build to check desktop and mobile layouts, navigation and API routes in Chromium and WebKit.

- [docs/README.md](docs/README.md) is the index of all documentation.
- [AGENTS.md](AGENTS.md) holds the rules for coding agents. An agent reads it before anything else: it limits which commands may run and when.
- [docs/development-workflow.md](docs/development-workflow.md) describes how a change is planned, implemented and tested.
- [docs/domains/glossary.md](docs/domains/glossary.md) explains the project's terms.

## Source layout

The code under `src` is divided by bounded context, and inside a context by layer (`domain`, `application`, `infrastructure`, `presentation`). Dependencies point inward. The [context map](docs/domains/README.md) explains the rules and walks through one request.

| Directory                                                                           | Contents                                                                            | Page                                                         |
| ----------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `src/execution/domain`, `src/execution/application`                                 | The engine: query model, publication, admission and deadlines.                      | [Query execution](docs/domains/query-execution.md)           |
| `src/execution/infrastructure`, `src/execution/presentation`                        | PostgreSQL, MySQL, Redis, HTTP and gRPC sources, identity, and the Node server.     | [Execution adapters](docs/domains/execution-adapters.md)     |
| `src/execution/infrastructure/coordination`                                         | Coordination of capacity and authority between processes.                           | [Coordination](docs/domains/coordination.md)                 |
| `src/catalog`                                                                       | The Catalog reference domain.                                                       | [Catalog](docs/domains/catalog.md)                           |
| `src/work-items`                                                                    | The Work Items reference domain.                                                    | [Work items](docs/domains/work-items.md)                     |
| `src/reference-provider`                                                            | The cooperative delivery provider.                                                  | [Delivery provider](docs/domains/delivery-provider.md)       |
| `src/reference`, `src/reference-control`                                            | The reference worker and controller runtimes.                                       | [Reference runtime](docs/domains/reference-runtime.md)       |
| `src/protocol`, `src/browser`, `src/react`, `src/vue`, `src/angular`, `src/exports` | The wire protocol, the browser client, framework bindings and package entry points. | [Protocol and clients](docs/domains/protocol-and-clients.md) |
| `src/shared`, `src/telemetry`                                                       | Shared runtime helpers and telemetry.                                               | [Shared and telemetry](docs/domains/shared-and-telemetry.md) |
| `tests/delivery`, `tests/postgres`, `tests/fleet`                                   | Loopback comparison and integration fixtures                                        | [Delivery comparison](docs/domains/delivery-comparison.md)   |

Outside `src`: `packages` holds the package manifests (their `dist/` is generated), `tests` holds the suites, `scripts` the build, check and qualification tooling, `infra` the Nginx template, a database schema and static browser assets, and `ops` the container, CI, dashboard and alert-rule assets.

## Verification

Verification has four levels. A pass at one level never certifies the next.

1. **Static checks**, described above.
2. **The fast suite.** `npm test` runs the `tests/*.test.ts` files serially with the Node test runner. Run one file with `node --test tests/<name>.test.ts`. `npm run check:spec` compiles and runs the code appendices of the specification.
3. **The long suites.** They need a real PostgreSQL server, Nginx, browsers or containers. Most of them take an exclusive run lock and some rewrite tracked files, so run one at a time. The [suite reference](docs/engineering/testing.md) says what each suite proves, what it needs and what it locks. Read it before running any of them.
4. **The PRO qualification.** One pipeline runs every stage, including two two-hour soak runs, on a dedicated reference host against a frozen copy of the source. The [qualification overview](docs/qualification/README.md) explains the pipeline, the host and the decision rules.

A fixture never stands in for a real database, browser or provider.
