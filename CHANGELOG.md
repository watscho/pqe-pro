# Changelog

All `@pqe-pro/*` packages are released together at one version. Versions follow [semantic versioning](https://semver.org); before 1.0 a minor version may change the public API.

## 0.1.2

- Node 22.12.0 or later is supported (`engines` is `>=22.12.0`, was `>=24.13.0 <25`). CI runs the packed packages on Node 22.12.0 and on the latest 22, 24 and 26; the fast suite passes on 22, 24 and 26.
- `@pqe-pro/source-postgres`: a local pool queue timeout is classified as overload on Node 22 as on Node 24. It used `Error.isError`, which Node 22 lacks, and fell back to fencing the pool; it now uses the equivalent `util.types.isNativeError` brand check where `Error.isError` is missing.
- The server example of the npm README registers a real source (`HttpSource`); the 0.1.1 example failed at engine construction with `UNREGISTERED_SOURCE`.
- CI runs the PRO coordination and domains suites against TLS PostgreSQL 17, 18 and a control database, besides the source adapter suites.
- `examples/board` in the repository: a runnable application with an HTTPS query server over an upstream HTTP service, a Node client and a React component, installed from the packed tarballs and run in CI.

## 0.1.1

- The npm page of every package shows a user README with installation, a query contract, a Node server and a React client example; a test type-checks the examples against the published declarations.
- Package manifests declare `keywords`, `homepage`, `repository` and `bugs`.
- No change to the compiled code or the public API.

## 0.1.0

- First publication: `@pqe-pro/core`, `@pqe-pro/node`, `@pqe-pro/oidc`, `@pqe-pro/source-postgres`, `@pqe-pro/source-http`, `@pqe-pro/coordination`, `@pqe-pro/browser` and `@pqe-pro/react`, under the MIT licence.
