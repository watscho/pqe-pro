# Qualification pipeline

Reference for the complete PRO qualification: the stages of `scripts/verify-pro.mjs`, how it is invoked, what it checks and writes, how it fails, and what to rehearse before a start. Read it before proposing or preparing a complete start, before running a stage on its own, and when reading the records of a failed run. The step-by-step procedures are the [starting-complete-qualification](../../.claude/skills/starting-complete-qualification/SKILL.md) and [running-qualification-stage](../../.claude/skills/running-qualification-stage/SKILL.md) skills; who may decide what is in [process.md](process.md).

## Stages

`verificationPlan()` in `scripts/qualification/plan.mjs` builds the plan. The `release` profile has 69 stages and is the only profile that can produce a release receipt. The `component` profile is its first 51 stages. Stages run strictly in this order, one at a time.

Columns:

- **Stand.** `host`: the Docker reference host must be reachable and match its pins ([host.md](host.md)). `legacy`: the native PostgreSQL cluster of the legacy lab, started by stage 8. `profiles`: the three owned Docker database profiles (`pg17`, `pg18`, `control`) are up; see [stands.md](stands.md).
- **Browser.** `ref`: the stage drives the reference browser, a locally patched Chromium pinned in `scripts/qualification/reference-browser-contract.ts`, whose whole bundle is verified before the suite and again after a pass. `ref + WebKit`: the same Chromium plus the WebKit build cached under `.cache/playwright`.
- **Proxy.** The stage starts Nginx from `PQE_NGINX_BIN`.
- **Images.** `builds`: the stage builds the three production images. `yes`: the stage runs on those images, selected through `PQE_PRO_IMAGE_MANIFEST`; other stages run on mounted component builds.
- **Quiet.** The stage is a measured interval and needs the [measurement host condition](host.md#measurement-host-condition).

| #   | Stage id                                 | Category            | Stand    | Browser      | Proxy | Images | Quiet |
| --- | ---------------------------------------- | ------------------- | -------- | ------------ | ----- | ------ | ----- |
| 1   | `frozen-dependencies`                    | static              |          |              |       |        |       |
| 2   | `quality`                                | static              |          |              |       |        |       |
| 3   | `specification`                          | static              |          |              |       |        |       |
| 4   | `qualification-contracts`                | fast tests          |          |              |       |        |       |
| 5   | `units`                                  | fast tests          |          |              |       |        |       |
| 6   | `build`                                  | build               |          |              |       |        |       |
| 7   | `offline-observability`                  | observability rules | host     |              |       |        |       |
| 8   | `legacy-owned-database`                  | legacy lab          | legacy   |              |       |        |       |
| 9   | `legacy-postgres`                        | legacy lab          | legacy   |              |       |        |       |
| 10  | `legacy-proxy-browser`                   | legacy lab          | legacy   | ref + WebKit | yes   |        |       |
| 11  | `private-package`                        | package             |          |              |       |        |       |
| 12  | `packed-consumers`                       | package             |          | ref + WebKit |       |        |       |
| 13  | `reference-images`                       | images              | host     |              |       | builds |       |
| 14  | `owned-pg17`                             | stand               | host     |              |       |        |       |
| 15  | `owned-pg18`                             | stand               | host     |              |       |        |       |
| 16  | `owned-control`                          | stand               | host     |              |       |        |       |
| 17  | `control-v2`                             | bootstrap           | profiles |              |       |        |       |
| 18  | `control-v3`                             | bootstrap           | profiles |              |       |        |       |
| 19  | `provider-v4`                            | bootstrap           | profiles |              |       |        |       |
| 20  | `control-v5`                             | bootstrap           | profiles |              |       |        |       |
| 21  | `control-v6`                             | bootstrap           | profiles |              |       |        |       |
| 22  | `control-outcome-lookup`                 | bootstrap           | profiles |              |       |        |       |
| 23  | `control-v7`                             | bootstrap           | profiles |              |       |        |       |
| 24  | `control-outcome-lookup-v2`              | bootstrap           | profiles |              |       |        |       |
| 25  | `registered-session-v1`                  | bootstrap           | profiles |              |       |        |       |
| 26  | `control-v8`                             | bootstrap           | profiles |              |       |        |       |
| 27  | `registered-session-v2`                  | bootstrap           | profiles |              |       |        |       |
| 28  | `native-native`                          | native              | profiles |              |       |        |       |
| 29  | `native-postgres-races`                  | native              | profiles |              |       |        |       |
| 30  | `native-quiet-audit-conformance`         | native              | profiles |              |       |        |       |
| 31  | `native-control-v6-native`               | native              | profiles |              |       |        |       |
| 32  | `native-control-lookup-settlement`       | native              | profiles |              |       |        |       |
| 33  | `native-coordination`                    | native              | profiles |              |       |        |       |
| 34  | `native-domains`                         | native              | profiles |              |       |        |       |
| 35  | `native-http`                            | native              | profiles |              |       |        |       |
| 36  | `native-provider`                        | native              | profiles |              |       |        |       |
| 37  | `native-application`                     | native              | profiles |              |       |        |       |
| 38  | `native-browser`                         | native              | profiles | ref + WebKit | yes   |        |       |
| 39  | `native-boundary`                        | native              | profiles |              |       |        |       |
| 40  | `native-control`                         | native              | profiles |              |       |        |       |
| 41  | `native-control-pool`                    | native              | profiles |              |       |        |       |
| 42  | `native-ssr`                             | native              | profiles | ref + WebKit | yes   |        |       |
| 43  | `native-startup`                         | native              | profiles |              |       |        |       |
| 44  | `native-fleet-control`                   | native              | profiles |              |       |        |       |
| 45  | `native-control-acknowledgement`         | native              | profiles |              |       |        |       |
| 46  | `native-destructive-cutoff`              | native              | profiles |              |       |        |       |
| 47  | `native-metrics`                         | native              | profiles |              | yes   |        |       |
| 48  | `native-feature-containment`             | native              | profiles |              |       |        |       |
| 49  | `native-mass-cancellation`               | native              | profiles |              |       |        |       |
| 50  | `native-backpressure`                    | native              | profiles |              | yes   |        |       |
| 51  | `native-browser-trust`                   | native              | profiles | ref          | yes   |        |       |
| 52  | `legacy-resilience`                      | legacy fault        | legacy   |              | yes   |        |       |
| 53  | `legacy-fleet`                           | legacy fault        | legacy   |              | yes   |        |       |
| 54  | `legacy-coordinator-recovery`            | legacy fault        | legacy   |              |       |        |       |
| 55  | `release-image-conformance`              | release             | profiles | ref + WebKit | yes   | yes    |       |
| 56  | `release-distributed`                    | release             | profiles |              |       | yes    |       |
| 57  | `release-metrics`                        | release             | profiles |              | yes   | yes    |       |
| 58  | `release-feature-containment`            | release             | profiles |              |       | yes    |       |
| 59  | `release-backpressure`                   | release             | profiles |              | yes   | yes    |       |
| 60  | `release-performance-pg17-comparison`    | performance         | profiles | ref          | yes   | yes    | yes   |
| 61  | `release-performance-pg18-comparison`    | performance         | profiles | ref          | yes   | yes    | yes   |
| 62  | `release-performance-pg17-stress`        | performance         | profiles | ref          | yes   | yes    | yes   |
| 63  | `release-performance-pg18-stress`        | performance         | profiles | ref          | yes   | yes    | yes   |
| 64  | `release-performance-pg17-skew`          | performance         | profiles | ref          | yes   | yes    | yes   |
| 65  | `release-performance-pg18-skew`          | performance         | profiles | ref          | yes   | yes    | yes   |
| 66  | `release-performance-pg17-soak`          | soak                | profiles | ref          | yes   | yes    | yes   |
| 67  | `release-performance-pg18-soak`          | soak                | profiles | ref          | yes   | yes    | yes   |
| 68  | `release-postgres-interruption-terminal` | terminal fault      | profiles |              |       | yes    |       |
| 69  | `final-receipts`                         | receipts            |          |              |       |        |       |

What each group runs:

- **1 to 6** are `npm ci --ignore-scripts --audit=false --fund=false` in the live working tree, `npm run check`, `npm run check:spec`, the contract tests (`tests/qualification/*.test.mjs` and `tests/pro/performance/pure.test.ts`), the fast suite (`tests/*.test.ts`) and `npm run build`. Stage 2 includes `prettier . --check`, so one unformatted file anywhere outside `.prettierignore`, documentation included, fails the run.
- **7** validates the alert rules in a pinned Prometheus container (`scripts/qualification/observability.mjs`).
- **8 to 10** start the legacy cluster (`npm run db:up`, needs `PQE_PG_BIN`) and run `npm run test:postgres` and `npm run test:e2e`. No stage stops that cluster.
- **11 to 13** build the private package (`scripts/package.mjs`), test it in packed React consumers, and build the images from it (`scripts/qualification/build-images.mjs`). The pipeline checks that the images were built from this run's package and that each in-run rebuild produced the same image.
- **14 to 27** start or verify the three profiles (`tests/pro/profiles.mjs up <name>`) and apply the control and provider bootstraps in order. They rerun against an installed stand on every run.
- **28 to 51 and 55 to 68** are `node tests/pro/run.mjs <suite>`, where the suite is the stage id without its prefix. `tests/pro/suite-registry.mjs` maps each suite to its test files. `release-distributed` reruns the fleet-control, control-acknowledgement, destructive-cutoff and mass-cancellation files on the production images.
- **52 to 54** are `npm run test:resilience`, `test:fleet` and `test:coordinator-recovery` against the legacy cluster.
- **68** may leave the active stand's ledger unusable, which is why it runs last among the stages that use the stand and never on its own.
- **69** first verifies the reference browser again and builds the gate coverage index (`scripts/qualification/gate-coverage.mjs`), then runs the collector `scripts/qualification/final-receipts.mjs --execute`, which publishes `docs/release/final-gates.json`.

What each suite proves is in [the suite reference](../engineering/testing.md). The gates the receipts stand for are in [the acceptance matrix](../PRO-Acceptance-Matrix.md).

## Invocation

```sh
node scripts/verify-pro.mjs \
  --profile release \
  --node-base 'node@sha256:<64 hex>' \
  --source-sha256 '<64 hex>' \
  [--execute | --preflight]
```

`npm run verify:pro` is the same script. The three options must appear in exactly this order; `--execute` or `--preflight` may stand anywhere, but not both. Start it from the repository root: the stages are spawned in the invoking directory and use relative paths.

Stages 1 to 19 and stage 69 run while the pipeline itself holds `.runtime/resilience.lock` (the `sharedLock` flag of each step in `plan.mjs`); every later stage takes the locks it needs itself. Locks are described in [stands.md](stands.md#locks-and-guard-files).

| Option            | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--profile`       | `release` (69 stages) or `component` (51 stages).                                                                                                                                                                                                                                                                                                                                                                            |
| `--node-base`     | The Node base image of stage 13, as `node@sha256:<digest>` or `node:<tag>@sha256:<digest>`. The value in use is in [state.md](state.md). Stage 13 requires the local image's id to equal `referenceNodeImageId` in `scripts/qualification/image-context.mjs` and its repository digests to contain the value with any tag removed. The collector rebuilds the expected plan from it, so it is part of the identity of a run. |
| `--source-sha256` | The digest of the frozen source, as computed by `sourceManifest()` in `plan.mjs`. It must equal the digest of the live tree, or the script stops with `QUALIFICATION_REVIEWED_SOURCE_DRIFT`. [freeze-and-review.md](freeze-and-review.md) says what the digest covers.                                                                                                                                                       |
| `--execute`       | Run the plan. Without it the script prints the digest, the profile and the plan as JSON with `"execution": "not performed"` and exits. That dry run checks only the option shape, the profile name and the source digest; it takes no lock, writes nothing and checks no prerequisite.                                                                                                                                       |
| `--preflight`     | Check every no-load prerequisite and report all results as JSON, then exit 1 if any failed and 0 otherwise. It takes no lock, writes no evidence and starts nothing. See [Preflight](#preflight).                                                                                                                                                                                                                            |

Environment:

| Variable                                                                                                                                                      | Rule                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PQE_PRO_QUALIFICATION_SET`                                                                                                                                   | Required. It must name one of the sets known to `tests/pro/active-qualification.ts`, and only the set in `m5QualificationSet` passes the reference host check, so in practice it is the active set named in [state.md](state.md). |
| `PQE_PG_BIN`                                                                                                                                                  | Absolute directory of the PostgreSQL binaries of the legacy cluster. First used by stage 8; not checked before stage 1.                                                                                                           |
| `PQE_NGINX_BIN`                                                                                                                                               | The Nginx binary. If unset, `nginx` from `PATH` is used without any version check; `--preflight` refuses an unset value.                                                                                                          |
| `PQE_PRO_IMAGE_MANIFEST`                                                                                                                                      | Do not set. The pipeline removes an inherited value and sets it itself, for `release-*` stages only, from the manifest stage 13 recorded.                                                                                         |
| `PQE_PRO_COMPARISON_CPU_PROFILE`, `PQE_PRO_V8_PROFILE`, `PQE_PRO_WORKER_CPU_INDEX`, `PQE_PRO_PROVIDER_TRANSPORT`                                              | Must be absent, even empty. See [Diagnostic selectors](#diagnostic-selectors).                                                                                                                                                    |
| `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_CONFIG` and the other Docker and BuildKit variables of `ambientOverrides` in `scripts/qualification/docker-host.mjs` | Must be absent, even empty.                                                                                                                                                                                                       |
| `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD`, `PGSERVICE`, `PGSERVICEFILE`, `PGOPTIONS`                                           | Must be absent, even empty. The preflight accepts an empty value of the first six, but stage 8 (`localPostgresTarget()` in `src/catalog/infrastructure/local-postgres-target.ts`) and stage 21 refuse each of them by presence.   |
| `NODE_OPTIONS`                                                                                                                                                | Must be absent. Stage 21 (`tests/pro/bootstrap-control-v6.mjs`) refuses it by presence.                                                                                                                                           |
| `NODE_TLS_REJECT_UNAUTHORIZED`                                                                                                                                | Must not be `0`.                                                                                                                                                                                                                  |
| `PQE_REFERENCE_BROWSER_GUARD`, `PQE_EVIDENCE_DIR`, `PLAYWRIGHT_BROWSERS_PATH`                                                                                 | Set by the pipeline and the runner for their children. Never set them by hand.                                                                                                                                                    |

The values of the first three variables on the current host are in [host.md](host.md#environment).

With `--execute`, the function `qualify()` checks the following before stage 1, in this order. Any failure up to step 7 ends the process with the named error and leaves no record.

1. The set variable names a set known to `tests/pro/active-qualification.ts` (`QUALIFICATION_EXPLICIT_OWNED_SET_REQUIRED`). The module selects its active set from that same variable, so this step only rejects an unset or unknown name; step 6 rejects every set but the reference host's.
2. No diagnostic selector is present (`QUALIFICATION_DIAGNOSTIC_ENVIRONMENT`).
3. The platform is macOS on ARM64, Node is 24.13 or a later 24.x, the four `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_TLS_VERIFY` and `DOCKER_CERT_PATH` variables and the database variables are empty, and TLS verification is not disabled (`QUALIFICATION_REFERENCE_HOST_OR_AMBIENT_DATABASE`).
4. For `release`, every release suite exists in the suite registry (`RELEASE_SUITE_NOT_IMPLEMENTED`).
5. The working file system has at least 15 GiB free (`QUALIFICATION_DISK_HEADROOM`).
6. No Docker override of `ambientOverrides` is present (`QUALIFICATION_AMBIENT_DOCKER_OVERRIDE`) and the Docker daemon matches the reference host pins (`inspectReferenceDockerHost()`, `M5_DOCKER_REFERENCE_HOST_MISMATCH`).
7. `nginx -v` and `openssl version` run, and the Node base image and the two PostgreSQL images pinned by digest in `verify-pro.mjs` are present on the daemon.
8. It creates the verification directory, then creates `.runtime/qualification.lock` exclusively. If that lock already exists the process dies here and leaves an empty verification directory.
9. Under the lock it verifies the reference browser bundle, writes the source manifest, copies every frozen source member into the verification directory with a hash check, and archives the copy.

It does not check, before stage 1: the Prometheus image (stage 7), `PQE_PG_BIN` and empty database variables (8), `NODE_OPTIONS` (21), the Playwright browser cache (10), the base image licence inputs (13), the profile containers (14 to 16), host memory (every runner stage), the review receipts and the absence of `docs/release/final-gates.json` (69), or anything about the quiet host. [`--preflight`](#preflight) checks the Prometheus image, `PQE_PG_BIN`, the profiles, the receipts and the published receipt without load, and the [launcher](host.md#the-launcher) checks the host condition. The [rehearsal checklist](#rehearsal-checklist) covers the rest except host memory, which the runner checks itself before each suite, and the licence inputs, which only the optional rebuild exercises.

### Preflight

`--preflight` runs `preflight()` at the end of `verify-pro.mjs`. Like every invocation it first requires the live source digest to equal `--source-sha256`, and throws `QUALIFICATION_REVIEWED_SOURCE_DRIFT` otherwise. It then runs every check below, records each as `{ id, passed, detail }` instead of stopping at the first failure, and prints `{ sourceSha256, profile, preflight: { passed, checks } }`.

| Check id                          | Passes when                                                                                                                                                                                                                     |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qualification-set`               | `PQE_PRO_QUALIFICATION_SET` names a set known to `tests/pro/active-qualification.ts` and equals the set that module selected                                                                                                    |
| `diagnostic-selectors`            | No diagnostic selector is present                                                                                                                                                                                               |
| `platform-and-node`               | macOS on ARM64, and Node 24.13 or a later 24.x                                                                                                                                                                                  |
| `ambient-variables`               | `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_TLS_VERIFY`, `DOCKER_CERT_PATH`, `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER`, `PGPASSWORD` and `PQE_PRO_IMAGE_MANIFEST` are empty, and TLS verification is not disabled |
| `release-suites`                  | For `release` only: every release suite exists in the suite registry                                                                                                                                                            |
| `disk-headroom`                   | At least 15 GiB are free                                                                                                                                                                                                        |
| `no-retained-locks`               | No `*.lock` file exists under `.runtime`                                                                                                                                                                                        |
| `no-published-final-gates`        | `docs/release/final-gates.json` does not exist                                                                                                                                                                                  |
| `reference-docker-host`           | No Docker override of `ambientOverrides` is present and the daemon matches the reference host pins                                                                                                                              |
| `nginx`                           | `PQE_NGINX_BIN` is set and answers `-v`                                                                                                                                                                                         |
| `openssl`                         | `openssl version` runs                                                                                                                                                                                                          |
| `postgres-binaries`               | `PQE_PG_BIN` is absolute and its `postgres --version` reports 17.6                                                                                                                                                              |
| `image …` (four checks)           | The Node base image, the two PostgreSQL images pinned by digest and the Prometheus image of stage 7 are present on the daemon                                                                                                   |
| `profile pg17`, `pg18`, `control` | `node tests/pro/profiles.mjs status <name>` passes                                                                                                                                                                              |
| `review-receipts`                 | For `release` only: both receipts at the compiled-in paths pass `inspectReviewReceipt` against the live binding and the package hash in `.runtime/latest-images.json`                                                           |

As in `qualify()`, an empty value passes `ambient-variables`, and `NODE_OPTIONS` and the other database variables are not checked. The preflight does not run the static or fast stages, check the browser cache or the legacy cluster, rebuild the package or images, or look at the host condition.

## Running one stage on its own

`verify-pro.mjs` has no option to select, skip or resume stages. A scoped run means invoking the command of one stage directly, with the environment the pipeline would have given it:

| Stages                         | Command                          | Environment beyond the set variable                                                                                                                                      |
| ------------------------------ | -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `native-*`                     | `node tests/pro/run.mjs <suite>` | `PQE_PRO_IMAGE_MANIFEST` unset, otherwise the suite runs on production images instead of component builds. `PQE_NGINX_BIN` where the table above says Proxy.             |
| `release-*`                    | `node tests/pro/run.mjs <suite>` | `PQE_PRO_IMAGE_MANIFEST` set to the manifest path recorded in `.runtime/latest-images.json`, and `PQE_NGINX_BIN`. Performance suites refuse to run without the manifest. |
| `legacy-*` (52 to 54)          | the stage's `npm run` script     | `npm run db:up` with `PQE_PG_BIN` before and `npm run db:down` after; `PQE_NGINX_BIN` for 52 and 53.                                                                     |
| Bootstraps and everything else | the command in `plan.mjs`        | `control-v6` also refuses `PQE_PRO_IMAGE_MANIFEST`, `PQE_EVIDENCE_DIR` and `NODE_OPTIONS`.                                                                               |

`tests/pro/run.mjs` checks the Docker reference host, creates `docs/evidence/pro/<timestamp>-<suite>/`, takes `.runtime/resilience.lock` exclusively, hashes its inputs, verifies the reference browser where the suite needs it, and waits for host memory to be ready (`qualificationHostMemoryPolicy` in `tests/pro/host-memory-readiness.ts`: at least 4 GiB available and paging at most 5 MiB/s over three consecutive 5-second samples, within 60 seconds). If memory is not ready it starts no test and fails. It then runs the test files serially, compares the input hashes again, writes `outcome.json` and prints `[pqe] <suite> passed|failed; evidence: <dir>`. Its lock checks run after that line, and a retained lock turns the exit code to 1 even after a printed pass, so read the exit code as well.

The registry also holds suites that no plan runs (smoke runs, witnesses and subsets such as `application-core`). They are diagnostics.

A scoped run is never release evidence, for reasons the code enforces:

- The gate coverage step accepts the evidence of a native or release stage only through the `[pqe] <suite> passed; evidence: <dir>` line in that stage's log inside the same verification directory.
- The collector rebuilds the expected plan and requires every stage of one run, in order, with identical arguments and exit code 0 (`validatePipeline()` in `final-receipts.mjs`).
- The runner hashes its own inputs, not the frozen source manifest, does not refuse diagnostic selectors, and does not record the image manifest or proxy binary it ran with. Its manifest states its scope as local component conformance.

A scoped run is stabilization and rehearsal evidence. That is its whole use, and it is a large one: see [Rehearsal](#rehearsal-checklist).

## Diagnostic selectors

`diagnosticEnvironmentSelectors` in `plan.mjs` lists four variables that instrument or redirect a performance stage: `PQE_PRO_COMPARISON_CPU_PROFILE` and `PQE_PRO_V8_PROFILE` (CPU profilers), `PQE_PRO_WORKER_CPU_INDEX` (per-worker CPU capture) and `PQE_PRO_PROVIDER_TRANSPORT` (a different provider transport). A run that carries one of them does not measure the declared workload. The pipeline refuses them by presence before any stage, and the collector rejects a diagnostic performance record independently (`FINAL_PERFORMANCE_DIAGNOSTIC_EXCLUDED`). `tests/pro/run.mjs` accepts them, because that is how diagnostics are run; check the environment of a scoped run yourself.

## Records

A run writes `docs/evidence/pro/<timestamp>-verification/` (mode 0700):

| File                                                                      | Content                                                                                                                                                                            |
| ------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `outcome.json`                                                            | Run id, profile, source digest, one entry per finished stage (id, command, arguments, start, end, exit code), `passed`, artifact identities. Rewritten after every stage.          |
| `<stage id>.log`                                                          | Standard output and error of the stage (mode 0600).                                                                                                                                |
| `source-manifest.json`, `source/`, `source.tar.gz`                        | The frozen source the run started from.                                                                                                                                            |
| `qualification-contracts-`, `units-`, `packed-consumers-assertions.jsonl` | Assertion records of stages 4, 5 and 12.                                                                                                                                           |
| `package-manifest.json`, `package.tgz`                                    | The package of stage 11.                                                                                                                                                           |
| `image-manifest.json`, `image-SHA256SUMS`                                 | The images of stage 13.                                                                                                                                                            |
| `gate-obligations.json`, `gate-coverage.json`                             | Written just before the collector of stage 69 starts.                                                                                                                              |
| `final-gates.json`                                                        | A copy of the published receipt `docs/release/final-gates.json`, taken after stage 69 and validated by `validateFinalGates()`. The collector never overwrites an existing receipt. |

Every runner stage also creates its own `docs/evidence/pro/<timestamp>-<suite>/` with `manifest.json`, `host-memory-readiness.json`, `assertions.jsonl`, `test.log` and `outcome.json`; performance stages add `performance-frozen.json`, `performance.jsonl` and `performance-result.json`. Stages 11 and 13 write under `artifacts/distribution/` and `artifacts/images/` and repoint `.runtime/latest-package.json` and `.runtime/latest-images.json`. The last line on standard output is `[pqe] <profile> verification passed|failed; evidence: <dir>; publication not performed`.

Operator records belong in a separate directory beside the run, never inside the verification directory, and nobody opens the verification directory in Finder during a run. The launcher writes them to `docs/evidence/pro/<timestamp>-full-qualification/` ([host.md](host.md#the-launcher)).

A failed or stopped run leaves:

- the verification directory with every log up to the failure, and the evidence directory of the failing suite;
- the pipeline lock, only if the process was killed or the lock's content changed; otherwise the pipeline removes it;
- `.runtime/resilience.lock`, if stage 10 or 12 failed, if a suite that uses the reference browser failed after its test process started, if `quiet-audit-conformance` failed, if quiet-audit custody remains, or if the lock's content changed;
- possibly an operator lock of the failing stage;
- the legacy cluster running, if stage 8 was reached: stop it with `npm run db:down`;
- the Docker profiles up, which is their normal state;
- a reinstalled `node_modules`, and the package and images built so far.

Nothing in that list is deleted. A retained lock is released only by the [releasing-retained-lock](../../.claude/skills/releasing-retained-lock/SKILL.md) skill; lock ownership is described in [stands.md](stands.md). The evidence stays as failed evidence ([process.md](process.md)).

## Failure semantics

- **No retries.** Neither the pipeline, the runner nor the assertion runner repeats anything. The only wait is the 60-second host memory check, which ends in failure, not in a retry.
- **Stop at the first failure.** The first stage with a nonzero exit code ends the run. So does any check the pipeline makes itself: source drift, a changed lock, a package or image identity mismatch, missing current images for a `release-*` stage.
- **Source drift.** The source digest is recomputed before every stage and after the last. Editing any frozen source member during a run ends it at the next stage boundary.
- **Signals act between stages.** SIGINT and SIGTERM only set a flag that is read before the next stage starts. The pipeline never signals its child. To stop a run, send SIGTERM to the pipeline process alone and wait for the current stage to finish. Ctrl-C in the terminal that started the run signals the whole process group, the running stage included, so a run is started detached. A killed pipeline leaves its lock behind.
- **Wall time must not step back.** The collector requires the recorded start and end times of the stages to be non-decreasing (`FINAL_PIPELINE_TIME` in `validatePipeline()`), so a backward step of the host's wall clock during a run fails stage 69.
- **No resume.** `outcome.json` is a record, not a checkpoint. A new run starts at stage 1.
- **Finding the failing stage.** The `failure` field of `outcome.json` reads `QUALIFICATION_FAILED_OR_INCOMPLETE` for every failure except a changed pipeline lock (`QUALIFICATION_PIPELINE_LOCK_CHANGED`); the specific error is not recorded. Look at the last entry of `steps`. If its exit code is nonzero, that stage failed: read its log, then the evidence directory named in the log. If its exit code is 0, the pipeline's own check after that stage or before the next one failed; a log file of the next stage without a matching entry points to a check made while that stage was being started (shared lock, current images). Compare the source digest, the locks and `.runtime/latest-images.json` against the list above.
- **Stage order carries state.** Stage 13 needs the package of stage 11; `release-*` stages need the images of stage 13 of the same run; native stages need stages 14 to 27; stage 33 creates the stand's fencing key if it does not exist yet, and later suites use it; stage 31 audits the whole control history of the stand, so it sees every worker generation any earlier run created.

## Performance windows and soaks

`campaign()` in `tests/pro/performance/model.ts` defines the windows. Every stage starts with an unmeasured 120-second warmup at 30 logical queries per second. The workload is fixed: three workers, 100,000 records per domain, four tenants, page size 18.

| Stages    | Mode       | Measured windows                                                                                                    | Measured seconds |
| --------- | ---------- | ------------------------------------------------------------------------------------------------------------------- | ---------------- |
| 60 and 61 | comparison | Six sets of three 60-second windows, one per variant B, C and D in rotating order, at 30 queries/s, no cancellation | 1,080            |
| 62 and 63 | stress     | Rates 15, 30, 60 and 120 queries/s, three 60-second windows each, with the same 30% cancellation intent as the soak | 720              |
| 64 and 65 | skew       | One 120-second window at 30 queries/s with 90% of requests for one tenant and the same cancellation intent          | 120              |
| 66 and 67 | soak       | One continuous 7,200-second window at 30 queries/s with a deterministic 30% cancellation intent                     | 7,200            |

Together the eight stages offer load for five hours and twenty minutes, before setup and teardown. Plan a complete run as eight to nine hours.

In a comparison, C is the progressive variant under test, B the baseline and D the control with two HTTP and authorization boundaries. Each completed set of three windows is its own gate (`comparisonCheckpoint()`); a later set cannot repair a failed one. That is why one disturbed window can fail a stage.

The release receipt must satisfy `validateFinalGates()` in `plan.mjs`: exactly the 25 gates `PRO-01` to `PRO-25`, each passed with between 1 and 64 hashed evidence files under `docs/evidence/pro/`, and the performance requirements below. The comparison ratios are the same constants as `limits` in `model.ts`, which the performance runner already applies to each window set, conservatively: p95 values are kept in 0.1 ms bins, and the upper bin edge of C is compared with the lower bin edge of B or D. Changing any of them is a human decision.

| Receipt     | Requirement                                                                                                                                                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Workload    | 100,000 records per domain (25,000 per tenant), four tenants, nominal 30 queries/s, stress steps 15/30/60/120, three repetitions, balanced domain and variant mix, skew campaign passed, four comparisons (PG17 and PG18, each for catalog and work items).                                                                                                               |
| C against B | First p95 at most 80% of B's, or at least 100 ms lower; root p95 at most 1.05 × B + 5 ms; full p95 at most 1.05 × B + 10 ms; CPU per attempt at most 1.1 × B; failure and skip rate at most 0.005 higher; equal business calls.                                                                                                                                           |
| C against D | First p95 and full p95 at most 1.05 × D + 10 ms; CPU per attempt at most 1.1 × D; resident memory at most 1.2 × D; equal business calls; one HTTP and one authorization boundary for C, two each for D.                                                                                                                                                                   |
| Each soak   | One for PG17 (`PRO-23`) and one for PG18 (`PRO-24`). At least 7,200 active seconds; uninterrupted; no forced garbage collection during the active window; source settlement verified; 30 queries/s; cancellation intent and outcomes recorded; outcome classification frozen; resident memory at most 768 MiB; heap at most 384 MiB; retained heap growth at most 16 MiB. |

A soak is one unbroken window. An interrupted soak is failed evidence, intervals are never joined, and a repeat runs the full duration again. Retained heap is measured with forced collections only at the quiescent points before and after the window. The 30-minute soak of `npm run test:soak` ([soak plan](../soak-plan.md)) belongs to the legacy lab and is not part of this pipeline.

## Rehearsal checklist

The "no-load preflight" of [process.md](process.md) is this list. `verify-pro --preflight` automates the rows whose source is "preflight", and the launcher's `--check-only` ([host.md](host.md#the-launcher)) runs that preflight together with the rows whose source is "launcher"; the other rows stay manual. Each row answers a way a start has already failed, or can fail, before any offered load. Run it with the environment of the real start.

| Check                                                    | Command or source of truth                                                                                                                                                                                                                                                                                                                      | Protects                            |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Nothing is running, no lock is left                      | Launcher (`no-other-pipeline`, `no-retained-locks`), or the two commands under "Before any work" in [AGENTS.md](../../AGENTS.md)                                                                                                                                                                                                                | start, every stage                  |
| Node 24.13 is the `node` the start will use              | Preflight (`platform-and-node`), run with that `node`                                                                                                                                                                                                                                                                                           | start                               |
| Environment is as the table under Invocation says        | Preflight (`diagnostic-selectors`, `ambient-variables`, `reference-docker-host`) refuses non-empty values of most names. Also run `env \| grep -E '^(PQE_\|DOCKER_\|BUILDX_\|BUILDKIT_\|PG\|DATABASE_URL\|NODE_)'` and read the names, because empty values, `NODE_OPTIONS` and `PGSERVICE` pass the preflight; do not print it into any record | start, 8, 21                        |
| Live source equals the frozen binding; the plan is whole | Preflight refuses drift. The dry run (the command above without `--execute`) must print 69 stages                                                                                                                                                                                                                                               | start                               |
| Static stages pass                                       | `npm run check`, `npm run check:spec`                                                                                                                                                                                                                                                                                                           | 2, 3                                |
| Fast stages pass                                         | `npm run test:qualification`, `npm test`                                                                                                                                                                                                                                                                                                        | 4, 5                                |
| Dependencies install offline                             | `npm ci --dry-run --offline`                                                                                                                                                                                                                                                                                                                    | 1                                   |
| Tools answer                                             | Preflight (`nginx`, `openssl`, `postgres-binaries`)                                                                                                                                                                                                                                                                                             | start, 8, 10, 52 to 54              |
| Images are on the daemon                                 | Preflight (`image …`): the Node base, the two PostgreSQL digests in `verify-pro.mjs` and the Prometheus image whose id is pinned in `scripts/qualification/observability.mjs`                                                                                                                                                                   | start, 7, 13                        |
| Browsers are cached                                      | `ls .cache/playwright` lists the Chromium and WebKit builds; the reference Chromium is verified by the runner and by the pipeline itself                                                                                                                                                                                                        | 10, 12                              |
| Free space                                               | Preflight (`disk-headroom`): at least 15 GiB                                                                                                                                                                                                                                                                                                    | start, performance stages           |
| Reference host pins and the three profiles               | Preflight (`reference-docker-host`, `profile pg17`, `pg18`, `control`)                                                                                                                                                                                                                                                                          | start, 7, 13 to 68                  |
| Legacy cluster is stopped                                | `npm run db:status` (needs `PQE_PG_BIN`) prints `Project-owned PostgreSQL is stopped`                                                                                                                                                                                                                                                           | 8                                   |
| Receipts apply and no receipt is published               | Preflight (`review-receipts`, `no-published-final-gates`), for `release`                                                                                                                                                                                                                                                                        | 69                                  |
| Package and images still rebuild identically             | Optional, and package and image work needs the human's approval: `node scripts/package.mjs`, then `scripts/qualification/build-images.mjs` with `--distribution`, `--base` and `--execute`, compared with the bound identities ([freeze-and-review.md](freeze-and-review.md#package-and-images))                                                | 11, 13                              |
| Virtual machine clock                                    | Launcher (`guest-clock-offset`, `guest-clock-policy`); [host.md](host.md#virtual-machine-clock)                                                                                                                                                                                                                                                 | performance stages, 69              |
| Changed stages pass on their own                         | A scoped run of every stage whose code, environment or host changed since it last passed, and of every stage that has never passed on this candidate                                                                                                                                                                                            | that stage                          |
| Control history is acceptable                            | A scoped run of `control-v6-native`: no cheaper check exists for the history audit of stage 31                                                                                                                                                                                                                                                  | 31, 32                              |
| Timing-bound stages hold                                 | Several scoped runs of each stage with a deadline-bound test, under the host condition. [state.md](state.md) names the stages currently at risk                                                                                                                                                                                                 | that stage                          |
| Images are selected for measured stages                  | Only for scoped runs: `PQE_PRO_IMAGE_MANIFEST` set as described above. The pipeline does this itself                                                                                                                                                                                                                                            | 55 to 68                            |
| Host is quiet and observed                               | Launcher (`ac-power`, `quiet-host`; it starts the observer itself), after the [preparing-measurement-host](../../.claude/skills/preparing-measurement-host/SKILL.md) skill                                                                                                                                                                      | 60 to 67, in practice the whole run |
| Nobody will edit a frozen source member                  | Convention. The pipeline cannot pause between stage 59 and 60, so the quiet host and the no-edit rule hold from the start                                                                                                                                                                                                                       | every stage boundary                |

`npm run check`, `npm run check:spec`, `npm run test:qualification` and `npm test` load the host lightly and start no service; the scoped runs take the run lock and belong to an agreed testing stage. A rehearsal failure that cannot be explained blocks the start until the human decides.

## Known gaps

- **No resume, generic failure code.** Both are open proposals in [process.md](process.md#open-proposals). The preflight mode exists in the working tree and takes effect with freeze v8.
- **The host condition is checked only at the start.** The launcher refuses a host that is not quiet, not on AC power or whose guest clock is off, and starts the observer, but nothing watches the host condition during the run, and `verify-pro --execute` started without the launcher checks none of it ([host.md](host.md#preconditions-no-code-enforces)).
- **Nginx is not pinned.** The checks only run `-v`; any binary that answers is accepted, and with `--execute` an unset `PQE_NGINX_BIN` falls back to `PATH`.
- **The runner's manifest is incomplete.** `tests/pro/run.mjs` records the set, Node version and platform, but not the image manifest or the proxy binary of a scoped run.
- **The plan starts the legacy cluster and never stops it.**
- **`docs/release/verification.md` describes an earlier host.** It names Docker Desktop, a bootstrap chain that ends at control v5 and release suites that did not exist yet. Its guidance on the form of `--node-base` also differs from the value recorded in `state.md`. This page is the maintained reference.
