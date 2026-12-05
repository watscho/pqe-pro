# Current state

This is the only current-state document of the PRO qualification. Rewrite it in place whenever the state changes; do not append history here. Human decisions go to [decisions.md](decisions.md), run results to their own evidence directories.

Last rewritten: 5 December 2026 (Asia/Tbilisi).

## Position

- **Programme parked (5 December 2026).** The owner's goal is a reusable package for large projects, not a formal release certification. The PRO qualification stops here: the v8 rehearsal and complete start will not run. Everything below is kept as history; nothing is deleted.
- **Where work continues.** Branch `rc12-v9` (three batches of fixes from the [divergence review](divergences-v8.md)) is the base. Verification moves to CI on GitHub Actions; see [v9-plan.md](v9-plan.md).
- **Last state of the qualification.** Freeze v8 (`766829a8…`, tag `rc12-v8-freeze`) was reviewed clean with receipts; the preflight passed 20 of 20; stages 10 and 30 passed in the rehearsal. Stages 51 to 69 never ran in a complete rc12 pipeline and neither soak started on this host.
- **Stand.** The rc12 stand is stopped with its data kept. Its TLS certificates were issued for 30 days around 12 November and nothing renews them.

## Active target

| Item               | Value                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Qualification set  | `candidate-20261112-m5-rc12` (select with `PQE_PRO_QUALIFICATION_SET`)                                                                                |
| Profiles           | `.runtime/candidate-20261112-m5-rc12/profiles`: PG17 on 59832, PG18 on 60832, control on 61832                                                        |
| Legacy database    | native PostgreSQL 17.6 at `.runtime/candidate-20261112-m5-rc12/legacy-postgres`, 127.0.0.1:55432, needs `PQE_PG_BIN`                                  |
| Reference host     | Colima profile `pqe-pro`, Docker context `colima-pqe-pro`; see [host.md](host.md)                                                                     |
| Reference browser  | locally patched Chromium 156.0.8078.4 under `.runtime/chromium-goaway-f842f52e`; qualifies only that artifact                                         |
| Last frozen source | freeze v8, 862 members, `766829a8…`; files and receipts in `docs/evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/rc12-final-review-v8/` |
| Package and images | package `3a9a16b9…`; worker `ccc69ad6…`, control `9f82e996…`, provider `beae2f0c…` (bound to freeze v8)                                               |
| Node base image    | `node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203`                                                                        |

Observed on 4 December: no qualification process or lock file existed; since 5 December the Colima profile runs again with the three rc12 profiles up and the clock policy intact. Earlier observation: the Colima profile was not running, no qualification process or lock file existed, and the retained directories of the fourteen older sets under `.runtime` are inert copies of 4 to 18 MB each; their containers lived on the previous host. The 48 GB under `.runtime` is almost entirely the 45 GB build tree of the patched browser.

## Complete starts on rc12

| Start                  | Source    | Result                                                                                                       |
| ---------------------- | --------- | ------------------------------------------------------------------------------------------------------------ |
| 28 Nov, run `f95b3949` | freeze v4 | Stopped at stage 10: the browser session-lock guard compared change-time, which macOS moved without a write. |
| 28 Nov, run `4a3a6311` | freeze v5 | Stopped at stage 31: no retained binding for the first rc12 worker image.                                    |
| 29 Nov, run `ee5befeb` | freeze v7 | Stages 1 to 50 passed; stopped by the human before stage 51. Incomplete evidence, not a pass.                |

Evidence: `docs/evidence/pro/2026-11-28T08-19-46.903Z-verification`, `…2026-11-28T09-42-18.281Z-verification`, `…2026-11-29T03-52-01.049Z-verification`.

## Open risks

- **Stage 37 timing.** The deadline-bound test in `tests/pro/optional-admission-native.test.ts` failed once in eight attempts on freeze v7 (3,201 ms against its budget; passes took 2,152 to 2,441 ms). The cause is not identified and the complete run has no retry.
- **History audits near their supervisors.** Stages 31 and 32 audited the control history in 85, 81 and 59 seconds against 180-second supervisors. A run after performance stages and soaks add history may not fit; that is a decision for the human if it happens.
- **Stand certificates.** The rc12 profiles' CA and server certificates were issued on 12 November with 30-day validity, and nothing renews them. After about 12 December the stand cannot be used without a human decision; see [stands.md](stands.md#known-gaps).
- **Host disturbance.** A system-service burst can still fail a single comparison triplet; such a window is reported with the observer evidence and decided by the human.

## Next steps

1. **Packages.** Eight packages are built from `src/`: `@pqe-pro/core`, `@pqe-pro/node`, `@pqe-pro/oidc`, `@pqe-pro/source-postgres`, `@pqe-pro/source-http`, `@pqe-pro/coordination`, `@pqe-pro/browser`, `@pqe-pro/react` (`packages/*/package.json`, `scripts/packages.mjs`, boundary test `tests/qualification/package-boundaries.test.mjs`). The old single-package qualification tooling (`verify-pro`, `images:prepare`, `tests/pro/runtime-artifacts.ts`) no longer has a package to read.
2. **Version 0.1.0 published (5 December 2026).** All eight packages are public on npm under MIT; every published tarball matches the local pack; tag `v0.1.0` on `7d36429`. Published locally with the owner's npm login; the `NPM_TOKEN` secret for the release workflow is not set up. The registry lists a `0.0.0-stage` stub per package that this project did not publish.
3. **CI green for the first time (5 December 2026).** The `checks` job had failed on every push since CI was added: lint and type check resolved the packages' declarations under `packages/*/dist`, which CI never built before the static checks. `typecheck` now runs `build:library` first. Run `47511185452` on branch `package-polish` passed `checks`, `consumers` and `postgres (PostgreSQL 17)`.
4. **Version 0.1.1 published (5 December 2026).** The npm README (`packages/README.md`, examples type-checked by `tests/qualification/package-readme.test.mjs`), `keywords`, `homepage`, `repository` and `bugs` in every manifest, and `CHANGELOG.md`; the compiled code is identical to 0.1.0. All eight packages are `latest` at 0.1.1 and match the local pack; tag `v0.1.1` on `30d9ade` (`main`). The specification §7.5 and the domain and operations pages describe the eight packages.
5. **PostgreSQL 18 in CI (in `main`).** A new `source adapter (PostgreSQL 17 and 18, TLS)` job starts the TLS component profiles of `tests/pro/profiles.mjs` on the runner's Docker Engine through an explicitly selected CI host mode (`PQE_PRO_DOCKER_HOST=github-actions`) and runs `tests/pro/postgres.test.ts`, `source-clock.test.ts` and `postgres-races.test.ts`; run `47513377458` passed all four jobs. Still without CI: the coordination adapter and its control bootstrap chain, `tests/pro/domains.test.ts` (it needs the delivery provider runtime), the provider and the other PRO suites.
6. **Minimum Node 22.12.0, a runnable example and the coordination suites in CI; 0.1.2 published.** `engines` is `>=22.12.0` in the root and every package. Measured locally: the fast suite passes on Node 22.23.4, 24.13.0 and 26.13.0 (1251 of 1251), and `examples/board` installs, builds and runs on 18.15, 20.11, 20.20, 22.12, 24.13 and 26.13; Node 18 and 20 are past end of life and not claimed. `fenced-pool.ts` falls back to `util.types.isNativeError` where `Error.isError` is missing. The 0.1.1 README server example did not run (`UNREGISTERED_SOURCE`) and is fixed. CI gained `runtime (Node 22.12.0, 22, 24, 26)` and `coordination and domains (PostgreSQL 17 and 18, TLS)`: the latter runs v2 to v5 of the control chain as they are and `tests/pro/bootstrap-control-ci.mjs` for v6 to v8, in the explicit CI component mode only, with the pinned `node:24.16.0` image passed as `PQE_PRO_CI_NODE_IMAGE`; run `47517048308` passed all nine jobs. Versions are raised to 0.1.2 with the changelog. On the owner's word the branch was merged into `main` (`cf05b81`, CI run `47517606368` passed all nine jobs) and the owner published 0.1.2: all eight registry tarballs match the local pack by integrity, `latest` is 0.1.2, and tag `v0.1.2` points at `cf05b81`. `examples/board` installed from the public registry builds and passes its smoke test on Node 22.12.0. Still without CI: the provider suite and the other PRO suites.
7. **CI upload steps on Node 24 (in `main`).** The four artifact uploads use `actions/upload-artifact@v7` instead of v4, which ran on the retired Node 20; CI run `47545290317` passed all nine jobs and uploaded all four artifacts.
8. **0.2.0 published.** On the owner's word ("Да, весь список"), the remaining package-facing v9 questions are implemented: cursor MAC before parsing (G3-14), the RLS guard checks policy content (G2-21, breaking), `fetchTransport` requires `X-PQE-Protocol-Version: 1` (breaking), cancel reasons and `ROOT_TIMEOUT` reach telemetry and results (G1-12, G1-25, G1-07), the remaining timers use the injected Clock (G1-22, G1-29), and `retire` accepts a `fenced` generation (G4-03). The specification gains 10.7 and amends 14.5, 14.10, 15.2, 17.1, 17.2, 17.4 and 18.1; the domain pages drop the divergences this closes. Locally: `npm run check`, `check:spec`, the fast suite (1259 of 1259) and `examples/board` on the packed 0.2.0 tarballs (Node 24.13.0 and 22.12.0) pass. The native RLS and fenced-retirement cases run only in CI; run `47550910947` passed all nine jobs. On the owner's word the branch was merged into `main` (`7f67000`) and the owner published 0.2.0: all eight registry tarballs match the local pack by integrity, `latest` is 0.2.0, and tag `v0.2.0` points at `7f67000`. `examples/board` installed from the public registry builds and passes its smoke test on Node 22.12.0.
9. Owner decisions still open: section 4 items 8 (exported ledger DDL), 14 (reference memory budget), 15 (cursor TTL and keyring bounds), 17, 19, 20 (accessibility checks) and 22 (`NOT_FOUND` code) of [divergences-v8.md](divergences-v8.md), left as they are for 0.2.0. The divergence lists on the domain pages still partly describe freeze v8.
