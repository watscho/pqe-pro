# Working on this repository

How to set up the repository, what it contains and how a change is checked. Users of the packages start with the [readme](../README.md).

The repository is a modular monolith. It holds the engine, two reference domains (Catalog and Work Items), a reference deployment with three process roles (worker, controller and delivery provider), and a browser client with React, Next.js, Vue and Angular bindings. The [behaviour specification](Progressive-Query-Engine-Production-Design.md) describes the target. A requirement there is not evidence that the feature exists.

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

The server uses a fixed identity and test controls. Keep it on loopback. `npm run dev` uses the same [delivery comparison](domains/delivery-comparison.md) with a project-owned PostgreSQL database. The [suite reference](engineering/testing.md) lists prerequisites and commands.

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

`npm run lint:fix` and `npm run format` rewrite the whole repository even when given a path. To work on a few files, use the scoped commands in [docs/development-quality.md](development-quality.md).

## Packages

Every module of `src` that a package needs belongs to exactly one package; a package reaches its siblings' modules by package name, never by copying them. The `./internal/*` subpath that some packages export exists only for those sibling imports and is not a public interface. The reference runtimes (`src/reference`, `src/reference-control`, `src/reference-provider`), the reference domains and the test applications are not part of any package. [The package surface](domains/package-surface.md) has the rules.

`npm run pack:private` writes one tarball per package under `artifacts/distribution/`; each contains `dist/`, the user README [packages/README.md](../packages/README.md) (shown on npm, with examples a test type-checks), `LICENSE`, `NOTICE.md`, `dependency-notices.json` and `sbom.cdx.json`. CI installs every package and [the Board example](../examples/board/README.md) from these tarballs on every supported Node line.

## Documentation site

The [Documentation workflow](../.github/workflows/pages.yml) builds and publishes the site to GitHub Pages on every push to `main`. To republish the latest version manually, run the workflow from `main` in GitHub Actions.

Run `npm run build:docs` after installing the repository dependencies. Open `artifacts/site/index.html` for the landing page or `artifacts/site/docs.html` for the Board quick start, guides and searchable API reference. Both work from disk with JavaScript enabled. Rebuild after editing package exports, declarations or guides. The reference describes the current checkout.

Add integration guides to [website/guides.md](../website/guides.md). Begin each TypeScript fence with a unique file name comment such as `// items.ts`. The builder type-checks the guide modules together against the source entry points. Add public symbol notes and operation descriptions in [website/reference.mjs](../website/reference.mjs) and type examples in [website/type-examples.mjs](../website/type-examples.mjs). Short API usage fragments assume the surrounding host values. The browser check verifies that every export has an example.

With the repository Playwright browsers installed, run `PLAYWRIGHT_BROWSERS_PATH="$PWD/.cache/playwright" node website/test.mjs` after the build to check desktop and mobile layouts, navigation and API routes in Chromium and WebKit.

## Source layout

The code under `src` is divided by bounded context, and inside a context by layer (`domain`, `application`, `infrastructure`, `presentation`). Dependencies point inward. The [context map](domains/README.md) explains the rules and walks through one request.

| Directory                                                                           | Contents                                                                                 | Page                                                    |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `src/execution/domain`, `src/execution/application`                                 | The engine: query model, publication, admission and deadlines.                           | [Query execution](domains/query-execution.md)           |
| `src/execution/infrastructure`, `src/execution/presentation`                        | PostgreSQL, MySQL, MongoDB, Redis, HTTP and gRPC sources, identity, and the Node server. | [Execution adapters](domains/execution-adapters.md)     |
| `src/execution/infrastructure/coordination`                                         | Coordination of capacity and authority between processes.                                | [Coordination](domains/coordination.md)                 |
| `src/catalog`                                                                       | The Catalog reference domain.                                                            | [Catalog](domains/catalog.md)                           |
| `src/work-items`                                                                    | The Work Items reference domain.                                                         | [Work items](domains/work-items.md)                     |
| `src/reference-provider`                                                            | The cooperative delivery provider.                                                       | [Delivery provider](domains/delivery-provider.md)       |
| `src/reference`, `src/reference-control`                                            | The reference worker and controller runtimes.                                            | [Reference runtime](domains/reference-runtime.md)       |
| `src/protocol`, `src/browser`, `src/react`, `src/vue`, `src/angular`, `src/exports` | The wire protocol, the browser client, framework bindings and package entry points.      | [Protocol and clients](domains/protocol-and-clients.md) |
| `src/shared`, `src/telemetry`                                                       | Shared runtime helpers and telemetry.                                                    | [Shared and telemetry](domains/shared-and-telemetry.md) |
| `tests/delivery`, `tests/postgres`, `tests/fleet`                                   | Loopback comparison and integration fixtures                                             | [Delivery comparison](domains/delivery-comparison.md)   |

Outside `src`: `packages` holds the package manifests (their `dist/` is generated), `tests` holds the suites, `scripts` the build, check and qualification tooling, `infra` the Nginx template, a database schema and static browser assets, and `ops` the container, CI, dashboard and alert-rule assets.

## Verification

Verification has four levels. A pass at one level never certifies the next.

1. **Static checks**, described above.
2. **The fast suite.** `npm test` runs the `tests/*.test.ts` files serially with the Node test runner. Run one file with `node --test tests/<name>.test.ts`. `npm run check:spec` compiles and runs the code appendices of the specification.
3. **The long suites.** They need a real PostgreSQL server, Nginx, browsers or containers. Most of them take an exclusive run lock and some rewrite tracked files, so run one at a time. The [suite reference](engineering/testing.md) says what each suite proves, what it needs and what it locks. Read it before running any of them.
4. **The PRO qualification.** One pipeline runs every stage, including two two-hour soak runs, on a dedicated reference host against a frozen copy of the source. The [qualification overview](qualification/README.md) explains the pipeline, the host and the decision rules.

A fixture never stands in for a real database, browser or provider.

The formal PRO qualification is parked; [continuous integration](engineering/testing.md#continuous-integration) is the verification path. It runs static checks, fast tests, browser and SSR checks, and integration tests against PostgreSQL, MySQL, MongoDB, Redis and gRPC on every push.
