# ADR 014: complete installation with one copy of `zod`

Date: 25 December 2026. Status: **accepted**, implemented, part of 0.8.1. The packages of 0.8.0 are as described under "Context".

## Context

Every published package contains an `npm-shrinkwrap.json`, a lock of its third-party dependencies. It was meant to give every application the versions that the project tested. npm, the most used client, treats such a package differently, and that has three effects. The numbers come from the published 0.8.0 packages.

**1. npm does not install the sibling packages.** The lock names only third-party packages, and npm takes it as the complete list. `npm install @pqe-pro/node` succeeds and the first import fails:

```
ERR_MODULE_NOT_FOUND: Cannot find package '@pqe-pro/core'
```

npm 10.8, 10.9, 11.6 and 11.20 behave the same, and so does every release tried back to 0.1.2. The guides avoid it, because their commands name every package. The README does not: for a React application it names only `@pqe-pro/react`, and the example then also imports `@pqe-pro/browser`. The consumer tests did not see it, because they install every sibling themselves. The Board test did not see it either: it installed from tarball paths, and npm learns only from a registry that a package brings its own lock.

**2. Each package gets its own copy of `zod`**, even when the application has the same version. The Board example has three copies on the server and two in the browser.

**3. The promise does not hold for other clients.** pnpm 8 and yarn 1 ignore the lock. They install all siblings and one `zod`, but also the newest `pg-pool`. `@pqe-pro/source-postgres` accepts exactly `pg-pool` 3.14.0 and `pg-protocol` 1.16.1, so the next release of either makes its import fail with `UNSUPPORTED_POSTGRES_DRIVER_DEPENDENCIES` in every new pnpm installation. Today both are the newest, so nobody is affected yet.

npm [advises libraries against this file](https://docs.npmjs.com/cli/v11/configuring-npm/npm-shrinkwrap-json), because the application loses control over transitive versions. It is meant for programs that are installed globally.

## Decision

**1. The packages contain no `npm-shrinkwrap.json`.** The application's own lockfile fixes its versions, as for every other library. `dependency-notices.json` and `sbom.cdx.json` stay and name the versions that the release was tested with.

**2. `zod` is a normal dependency with the range `^4.4.0`** instead of exactly 4.6.7. An application with `zod` 4.4.0 or newer then has one copy. The lower bound is a safety limit, see below.

**3. The drivers stay exact**: `pg` 8.23.1, `mysql2` 3.26.1, `jose` 6.2.13 and all `@pqe-pro` siblings. The three packages with `pg` also declare `pg-pool` 3.14.0 and `pg-protocol` 1.16.1 themselves. The checks at import do not change.

**4. The sources import `zod` as `import * as z from "zod"`.** Then esbuild can drop the parts that nobody uses. The documentation and the example use the same form. The change is mechanical, in 82 files under `src/`, and a lint rule keeps it.

**5. CI checks what a user gets:**

- each package is installed alone from a loopback registry that holds the packed tarballs, on Node 22.12, 22, 24 and 26 with the npm of each, and every entry is imported;
- the Board example has exactly one `zod`, and its browser bundle stays under 45 KB with gzip;
- the fast suite also runs with the lowest allowed `zod`, and once a week with the newest one.

This fits a patch release: no public name, type or default changes, and existing install commands keep working.

## Evidence

**Installation.** Repacked 0.8.0 packages from a registry on this machine, npm 11.6:

| Application                                             | Today                                  | With this decision |
| ------------------------------------------------------- | -------------------------------------- | ------------------ |
| only `@pqe-pro/node`                                    | import fails                           | works              |
| `core`, `node`, `source-http`                           | 18 MB, 2 copies of `zod`               | 10 MB, 1 copy      |
| the same with `zod` 4.6.7, 4.5.4 or 4.4.0               | one copy more per package that uses it | 1 copy             |
| the same with `zod` 3                                   | works, own copies                      | works, own copies  |
| `node` 0.8.0 with `core` 0.7.2                          | import fails                           | works, 2 `core`    |
| `source-postgres` after a new `pg-pool`, simulated, npm | import fails, `core` is missing        | works              |
| the same with pnpm 8                                    | import fails, driver check             | works              |

**Browser.** The client of the Board example without React, minified, with gzip:

| Bundler                          |  Today | One copy | One copy and `import * as z` |
| -------------------------------- | -----: | -------: | ---------------------------: |
| esbuild                          | 193 KB |   101 KB |                    **35 KB** |
| webpack, as packed in Next.js 16 |  76 KB |    43 KB |                        43 KB |

With esbuild the last column needs the new import form in the application's contract as well; one `import { z }` brings everything back. Error messages of `zod` stay the same.

**Versions of `zod`.** The library build, both type checks and the 1,611 fast tests:

| `zod`                      | Result                                                                             |
| -------------------------- | ---------------------------------------------------------------------------------- |
| 4.0.0                      | does not compile, `z.hostname` is missing                                          |
| 4.1.0, 4.1.13, 4.2.1       | does not compile                                                                   |
| 4.3.6                      | compiles, 1 test fails: a missing field described by `z.unknown()` is **accepted** |
| 4.4.0, 4.4.3, 4.5.4, 4.6.7 | everything passes                                                                  |

The failure with 4.3.6 matters. A provider result without its `value` would pass as complete, and missing data must never look like an answer. An older `zod` in the application is therefore not used; the packages then bring their own.

## What it costs

- **An application can run with a `zod` that this release was not tested with.** The change between 4.3 and 4.4 shows that a minor release can change validation. The weekly run is there to notice it. A lockfile keeps an existing installation unchanged.
- **Transitive dependencies are no longer fixed for npm users**: 10 behind `pg` and 8 behind `mysql2`. For pnpm and yarn they never were. In return, an application can replace a vulnerable one without waiting for a release of PQE.
- **yarn 1 keeps two versions of `pg-pool`** once a newer one exists, so the driver check still refuses the import, as it would today. The documentation gets the `resolutions` entry that solves it.
- **Different versions of the siblings no longer fail at once.** npm installs a second `core` instead. The upgrade guide keeps saying to raise all packages together.

## Rejected

- **Only removing the lock and keeping `zod` exact.** An application with any other 4.x would have a copy per package again.
- **`zod` as a peer dependency.** npm refuses to install next to `zod` 3 (`ERESOLVE`), and yarn 1 does not install peers.
- **A range that ends at the tested minor version** (`<4.7.0`). Safer, but `zod` had seven minor versions in 14 months, so new applications would soon have several copies again.
- **Adding the siblings to the lock.** Each package would get its own `core`, while the modules must exist once.
- **Keeping the lock for server packages.** Their siblings would still be missing.
- **`zod/mini` or a parser of our own for the protocol.** Smaller still, but it would rewrite the contracts. It can be decided later.

## Not tried

Newer pnpm, yarn 2 and later, Bun, Vite and the Angular build. The PostgreSQL and MySQL suites with other versions of `zod`; they need CI. The parked PRO image scripts read the lock from an older package format that is no longer produced, and stay as they are.
