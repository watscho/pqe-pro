# Qualification stands

Reference for the database stands that PRO qualification runs against: which sets exist in code, how the active one is selected, what the profile tool does, which lock files exist and why some are kept after a failure, the connection envelopes, and how debt is held and released. Read it before starting, stopping or inspecting a stand, before touching a lock file, and before proposing anything about an older set. The decision rules are in [process.md](process.md#stands); the set in use is named in [state.md](state.md).

## What a qualification set is

A qualification set is one named entry of the frozen `qualificationSets` object in `tests/pro/profiles.mjs`. It gives three PostgreSQL profiles their own directory under `.runtime/`, port block, containers, volumes, credentials, TLS authority and ledgers. A stand is the physical containers and data of a set on one host.

| Profile   | Server                                   | Database          | Port          |
| --------- | ---------------------------------------- | ----------------- | ------------- |
| `pg17`    | PostgreSQL 17 source                     | `pqe_pro_source`  | 56432 + block |
| `pg18`    | PostgreSQL 18 source                     | `pqe_pro_source`  | 57432 + block |
| `control` | PostgreSQL 17 coordination and providers | `pqe_pro_control` | 58432 + block |

The control database holds the ledger for the whole set: generations, operations, budgets and allocations (see [Debt](#debt)). The image digests are constants in the `profiles` object of the same file.

Each profile is one container named `pqe-pro-<profile>-<server id>` with two volumes, `<name>-data` and `<name>-tls`. All three carry the labels `org.pqe.project`, `org.pqe.profile`, `org.pqe.identity` and `org.pqe.qualification_set`. The container publishes PostgreSQL on `127.0.0.1` only. The profile directory holds the manifest, the owner and role secrets and the TLS files, all private to the user; never print them.

## Registry

Fifteen sets are allowlisted. The server ids of the ten most recent sets are pinned in code (`ids`); the five oldest generated a random id at creation.

| Set                          | Ports pg17 / pg18 / control | Status           | Debt recorded on the previous host                                                         |
| ---------------------------- | --------------------------- | ---------------- | ------------------------------------------------------------------------------------------ |
| `component`                  | 56432 / 57432 / 58432       | retained history | 13 source and 6 provider units                                                             |
| `candidate-20261026`         | 56532 / 57532 / 58532       | retained history | 13 source and 6 provider units                                                             |
| `candidate-20261027`         | 56632 / 57632 / 58632       | retained history | 13 source and 6 provider units                                                             |
| `candidate-20261027-rc1`     | 56732 / 57732 / 58732       | retained history | 3 orphans; 14 unsettled operations, 5 of them unidentified; 39 source and 18 provider      |
| `candidate-20261027-rc2`     | 56832 / 57832 / 58832       | retained history | 1 orphan; 1 operation without physical identity; 13 source and 6 provider; parked          |
| `candidate-20261027-rc3`     | 56932 / 57932 / 58932       | retained history | 4 orphans; 12 unsettled operations, 8 of them unidentified; 52 source and 24 provider      |
| `candidate-20261028-rc4`     | 57032 / 58032 / 59032       | retained history | 1 orphan; 1 acquiring operation without physical identity; 13 source and 6 provider        |
| `candidate-20261029-rc5`     | 57132 / 58132 / 59132       | retained history | 1 orphan; 1 acquiring operation without physical identity; 13 source and 6 provider        |
| `candidate-20261029-rc6`     | 57232 / 58232 / 59232       | retained history | 1 orphan; 1 unidentified operation; 13 source and 6 provider                               |
| `candidate-20261029-rc7`     | 57332 / 58332 / 59332       | retained history | 1 orphan; 1 unidentified startup operation; 13 source and 6 provider                       |
| `candidate-20261031-rc8`     | 59432 / 60432 / 61432       | retained history | reservations of 3 fenced runtimes; 6 identified running and 2 unidentified; 39 and 18      |
| `candidate-20261101-rc9`     | 59532 / 60532 / 61532       | retained history | 1 orphan and 2 unidentified acquisitions; 13 source and 6 provider; parking was authorized |
| `candidate-20261104-rc10`    | 59632 / 60632 / 61632       | retained history | 1 unidentified operation; 39 source and 18 provider; parking was authorized                |
| `candidate-20261104-rc11`    | 59732 / 60732 / 61732       | retained history | not recorded in the archived rules                                                         |
| `candidate-20261112-m5-rc12` | 59832 / 60832 / 61832       | active           | not recorded in the archived rules; see [state.md](state.md)                               |

"Retained history" means the entry stays in the allowlist and its evidence stays under `docs/evidence/`, but the set is not operable from this checkout (see the next section). The debt column repeats what [the archived rules](../archive/2026-11-29-AGENTS.md) recorded while those stands ran on the previous host. Nothing on the current host can confirm or change it, and the code holds no copy of it.

Observed on the reference host on 4 December 2026: the Colima profile of the active set was not running (its Docker socket was absent). `.runtime/` held directories for the fourteen dated sets; the older ones were 4 to 18 MB each and are inert copies, because their containers and volumes lived on the previous host. The 48 GB under `.runtime/` was almost entirely the 45 GB build tree of the patched browser.

## Selecting the active set

The only selector is the environment variable `PQE_PRO_QUALIFICATION_SET`. No command takes a path, a URL or a database name, and the host is always `127.0.0.1`. Three layers read the variable.

1. `tests/pro/profiles.mjs` resolves it against the allowlist. Unset means `component`.
2. `tests/pro/active-qualification.ts` resolves it to `activeQualification`, one of the six most recent sets, and falls back to the oldest of those six for imports that do no I/O. `assertActiveQualification()` (`EXPLICIT_OWNED_QUALIFICATION_REQUIRED`) and `scripts/verify-pro.mjs` (`QUALIFICATION_EXPLICIT_OWNED_SET_REQUIRED`) require the variable to equal the resolved set exactly.
3. `scripts/qualification/docker-host.mjs` pins one set (`m5QualificationSet`) to one Docker daemon (`m5DockerTarget`). On the reference checkout, recognised by its absolute path, every Docker call for any other set throws. For the pinned set each Docker call is rewritten to name the daemon explicitly, and the daemon must match the reference host fields listed in [host.md](host.md). Any other set, which only another checkout can select, follows the older rule: the daemon must report Docker Desktop.

Consequence: on the reference checkout only the active set can reach Docker through repository code. The CI contract pins the same set and its ports in `ops/ci/runner-contract.json`, and `.github/workflows/pqe-qualification.yml` sets the variable to it; `tests/qualification/profile-sets.test.mjs` asserts that every set has distinct roots and ports.

| Refused                                                                        | Error                                                         | Raised in                                      |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------- | ---------------------------------------------- |
| A set name outside the allowlist                                               | `UNKNOWN_OWNED_PRO_QUALIFICATION_SET`                         | `profiles.mjs`, at import                      |
| A profile other than `pg17`, `pg18`, `control`                                 | `UNKNOWN_PRO_PROFILE`                                         | `profileTarget`                                |
| `DOCKER_HOST`, `DOCKER_CONTEXT`, `DOCKER_TLS_VERIFY` or `DOCKER_CERT_PATH` set | `PRO_PROFILE_AMBIENT_DOCKER_OVERRIDE`                         | `profiles.mjs`, at import                      |
| Any of twelve `DOCKER_*`, `BUILDX_*`, `BUILDKIT_HOST` variables, even if empty | `QUALIFICATION_AMBIENT_DOCKER_OVERRIDE`                       | `assertDockerEnvironment`                      |
| A Docker call for another set on the reference checkout                        | `M5_DOCKER_EXPLICIT_TARGET_REQUIRED`                          | `qualificationDockerArguments`                 |
| A Docker call that already carries a different global flag                     | `M5_DOCKER_EXPLICIT_TARGET_CONFLICT`                          | `qualificationDockerArguments`                 |
| A daemon that is not the pinned reference daemon                               | `M5_DOCKER_REFERENCE_HOST_MISMATCH`                           | `parseReferenceDockerHost`                     |
| Any other set: a daemon that does not report Docker Desktop                    | `QUALIFICATION_DOCKER_HOST_MATRIX`                            | `parseReferenceDockerHost`                     |
| A manifest whose name, directory, image, port, database, set or id differs     | `PRO_PROFILE_MANIFEST_GUARD`                                  | `parseProfileManifest`                         |
| A container with another id, image, label set or port binding                  | `PRO_PROFILE_OWNERSHIP_GUARD`                                 | `inspect`                                      |
| Container limits or database settings that differ from the pins                | `PRO_PROFILE_RESOURCE_GUARD`, `PRO_PROFILE_DURABILITY_GUARD`  | `scripts/qualification/postgres-resources.mjs` |
| A database whose name, major version or stored server id differs               | `PRO_DATABASE_IDENTITY_GUARD`                                 | `guardProfile`                                 |
| A profile directory without a manifest                                         | `REFUSING_PARTIAL_OR_UNOWNED_PRO_PROFILE`                     | `create`                                       |
| Active set: a symlink, foreign owner or hard link on the profile path          | `M5_PROFILE_PATH_OUTSIDE_TARGET`, `M5_PROFILE_UNTRUSTED_PATH` | `guardM5ProfilePath`                           |
| Active set: observed physical identity differs from the stored seal            | `M5_PROFILE_PHYSICAL_IDENTITY_CHANGED`                        | `verifyM5ProfileSeal`                          |
| `DATABASE_URL`, `PGHOST`, `PGPORT`, `PGDATABASE`, `PGUSER` or `PGPASSWORD` set | `QUALIFICATION_REFERENCE_HOST_OR_AMBIENT_DATABASE`            | `scripts/verify-pro.mjs`                       |

The seal is `physical-seal.json` in each profile directory of the active set, written once by `scripts/qualification/m5-profile-seal.mjs`. It records the daemon, container, image, port, PostgreSQL version, the cluster's system identifier, the hashes of the server and authority certificates, and the name, driver, mount point, creation time and labels of both volumes. Every later `up`, `status`, `down` and guard call observes the same values again and requires them to be equal.

## The profile tool

`node tests/pro/profiles.mjs <up|status|down> <pg17|pg18|control>` is the only stand command; there is no npm script for it. The pipeline runs `up` for the three profiles as its `owned-*` stages. The tool takes no lock itself: exclusion comes from the caller. Every subcommand first checks the Docker daemon and ends with `[pqe] owned <set>/<profile> <command> completed`.

| Command  | On an existing profile                                                                                                                                         | Changes              |
| -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| `status` | Reads the manifest, inspects the container, connects as owner over verified TLS and runs every guard above.                                                    | Nothing              |
| `up`     | The same checks, and starts the container if it is stopped. Waits for a connection in at most 100 short attempts, then fails with `PRO_PROFILE_START_TIMEOUT`. | Container state only |
| `down`   | The same checks, then `docker stop` with a 10-second grace period.                                                                                             | Container state only |

`down` removes nothing, changes no ledger and releases no debt. A stopped stand still owes everything its ledger records.

`up` on a profile whose directory does not exist creates a new physical server. It requires 20 GiB of free disk (the four most recent sets), and for the active set refuses if a container or volume with the pinned name already exists (`M5_PROFILE_PREEXISTING_PHYSICAL_TARGET`) or the port is taken. It then generates secrets and a private certificate authority, creates the volumes and the container with the pinned limits and settings, writes the manifest and, for the active set, the seal. On first connection it creates the identity table, the read-only role and the schema from `tests/pro/source-schema.sql` or `tests/pro/control-schema.sql` in one transaction. Creating a stand is a human decision ([process.md](process.md#what-always-needs-a-named-human-answer)). If a guard fails on an existing profile, stop and report; never delete a directory to make `up` create it again.

## Locks and guard files

All locks are files under `.runtime/`, created exclusively with mode 0600. The body is one JSON line with the owner's `pid`, a `runId` and a `target`; the control bootstraps and the native-conformance guards add the `qualificationSet` to every lock they write. The quiet-audit lock holds its own record instead (owner and watchdog process ids and start times, the source binding and the session directory). A lock that outlives its run is deliberate: the tool could not prove that cleanup finished. No script releases such a lock; follow the [releasing-retained-lock](../../.claude/skills/releasing-retained-lock/SKILL.md) skill.

| File                                           | Taken by                                                                                                                                                                                                                                                                                | Protects                                              | Kept after a failure when                                                                                                                                                                             |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qualification.lock`                           | `scripts/verify-pro.mjs` after its preflight. Bootstrap and native-conformance tools create it when run alone and borrow it from a `verify-pro` parent or ancestor.                                                                                                                     | One pipeline run at a time                            | Its bytes changed during the run (`QUALIFICATION_PIPELINE_LOCK_CHANGED`), or a tool that created it itself failed. A failed pipeline otherwise removes it.                                            |
| `resilience.lock`                              | `tests/pro/run.mjs` per suite; `verify-pro` around each stage marked `sharedLock`; the v5 and v6-based control bootstraps; the native-conformance guards and the reference browser check when run alone; the local-database suites and the soak runner; image and observability builds. | Serial use of databases, browsers and the Docker host | A browser suite, or the `legacy-proxy-browser` or `packed-consumers` stage, started and failed; the quiet-audit lock exists or is unreadable; `quiet-audit-conformance` failed; or its bytes changed. |
| `control-operation-v6-bootstrap.operator.lock` | `tests/pro/bootstrap-control-v6.mjs` and the later bootstraps that call its `main`                                                                                                                                                                                                      | One control bootstrap at a time                       | Any bootstrap failure. `failure.json` lists the kept files under `retainedGuards` and states `automaticRetryOrDown: false`.                                                                           |
| `control-v6-native.operator.lock`              | `tests/pro/control-v6-native-guards.ts`. It is never borrowed.                                                                                                                                                                                                                          | One native-conformance operator                       | The fixture fails after acquiring its guards (release runs only on success), or cleanup of a failed acquisition could not be confirmed (`CONTROL_V6_NATIVE_PREACTOR_GUARD_CLEANUP_UNCERTAIN`).        |
| `quiet-audit.operator.lock`                    | The quiet-audit session (`tests/pro/quiet-audit-session.ts`; path constant in `quiet-audit-state.ts`), which turns autovacuum off on the `control` and `pg18` profiles for a bounded audit. On success it is moved into the session's directory, not deleted.                           | Restoring the original database configuration         | Restoration or ownership could not be confirmed. While it exists, `tests/pro/run.mjs` starts no suite and keeps `resilience.lock`.                                                                    |

Borrowing is narrow. `sharedBuildLock` in `scripts/qualification/locks.mjs` accepts an existing `resilience.lock` only when its `pid` is the direct parent and its target is a `verify-pro` run. The bootstraps accept an existing `qualification.lock` only when its `pid` is the parent and that process is `scripts/verify-pro.mjs`. The native guards accept an existing lock only from a process in their own ancestor chain.

Each tool decides that a lock is still its own in a slightly different way:

| Checker                                                         | Compares                                                                                                    | Change-time                                                                                                  |
| --------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `scripts/verify-pro.mjs`                                        | Exact bytes                                                                                                 | Not compared                                                                                                 |
| `checkRunGuard` in `tests/pro/run.mjs`                          | Regular file, one link, owner, mode 0600, device, inode, exact bytes                                        | Not compared                                                                                                 |
| `verifyGuard` in `tests/pro/bootstrap-control-v6.mjs`           | Real path, device, inode, owner, mode, link count, exact bytes                                              | Not compared by `verifyGuard`; the first read of a borrowed `qualification.lock` compares it across the read |
| `sameGuardFile` in `scripts/qualification/reference-browser.ts` | Device, inode, size, modification time, mode, owner, link count, exact bytes                                | Deliberately excluded                                                                                        |
| `boundedFile` in `tests/pro/control-v6-native-guards.ts`        | Real path, regular file, one link, owner; device, inode, size, modification time before and after each read | Compared across each read                                                                                    |
| `assertNativeFileGuard` in `tests/pro/native-file-guard.ts`     | Real path, device, inode, owner, mode, one link, exact bytes; size and modification time across the read    | Compared across each read                                                                                    |
| `tests/pro/quiet-audit-conformance-worker.ts`                   | Stored identity without change-time; exact bytes                                                            | Compared across each read                                                                                    |

The reference host has moved the change-time of a freshly created file without any write by this project, which is why the browser session lock no longer compares it. The checkers that still do can stop a run for the same reason; see [lessons.md](lessons.md).

## Capacity envelopes

Every stand server runs with `max_connections=64`. A budget charges every generation for all the connections it may open, so a stand admits only as many generations as fit beside the operational reserve: 63 of 64 on each source server and 28 of 64 on the control server. The arithmetic and the functions that compute it are in [the data model](../domains/data-model.md#budgets). Retained debt keeps its charge, which is why an old stand with unreleased debt has less room for new generations.

Container limits are pinned in `scripts/qualification/postgres-resources.mjs` and checked on every guard: 512 MiB memory, 1 GiB memory plus swap, 64 MiB shared memory, and one CPU, or two for the control profile of the nine most recent sets. The same file pins the durability settings (`fsync`, `full_page_writes` and `synchronous_commit` on) and the WAL settings per set. Disk floors are 20 GiB free before a profile or the local database is created and 15 GiB before a pipeline run (`QUALIFICATION_DISK_HEADROOM`).

## Debt

<a id="debt"></a>

Debt is capacity that stays charged because nobody has proved that the physical work behind it stopped. It lives in the control database of the set that incurred it. [The coordination page](../domains/coordination.md) describes the model; this is the part that matters for stands.

- **Generations** (`pqe_control.generations.state`): `active`, `draining`, `orphan`, `fenced`, `retired`. An orphan is a generation whose owner is gone. Its allocation counts against the budget until it is retired.
- **Operations** (`pqe_control.operations.phase`): `acquiring`, `running`, `debt`, `settled`. An operation whose `resource_identity` is null is an unidentified acquisition: the ledger knows a connection may exist but not which one.
- **Units** are rows of `pqe_control.allocations`, charged per generation and server.

The only code path that releases a generation's capacity is `PostgresCoordinationStore.retire` in `src/execution/infrastructure/coordination/postgres-store.ts`. It requires, in order: a runtime receipt the fencer trusts, bound to the exact Docker daemon (`UNTRUSTED_RUNTIME_RECEIPT`); at most 128 unsettled operations (`SETTLEMENT_PROOF_BUDGET_EXHAUSTED`), none of them unidentified (`UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED`); positive proof from the settlement probe that every known resource is absent (`SOURCE_SETTLEMENT_UNCONFIRMED`); and, inside one authority-token command, a recheck that the receipt matches the generation and that nothing was acquired meanwhile. Only then does it mark the operations settled and the generation retired, storing the receipt as fencing evidence. Providers have the equivalent in `PostgresProviderStore.reconcile` and `close`.

It follows that an unidentified acquisition can never be retired by code, and that nothing else releases debt: not `down`, not parking a container, not a new set, not elapsed time or a heartbeat. `tests/pro/bootstrap-control-v6.mjs`, and the later bootstraps that call its `main`, record `debtReleased: false` in every outcome. Never edit a ledger row by hand.

The local development database keeps a separate reservation journal under `.runtime/fleet/<cluster id>/journal.json` (`src/catalog/infrastructure/local-postgres-fleet.ts`), whose reservations can also be in a `debt` state. It is not part of any stand's ledger.

## Lifecycle

[process.md](process.md#stands) is the policy; in terms of the mechanisms above it means:

- Work happens on the active set only. On the reference checkout the code enforces this for Docker and for the local database.
- A new set is created only by a human decision, and never as a remedy for a failure: a fresh server does not release the debt of another one and does not test the cause that failed.
- Debt and ledgers of the active set are preserved exactly. A retired set is disposable, but only as a whole and only by the checklist below; until the human names it for teardown it stays untouched.
- The `postgres-interruption-terminal` suite may leave the active stand's ledger unusable, so it runs once, as stage 68, the last stage that uses the stand, inside a complete run ([pipeline.md](pipeline.md)).

## Teardown checklist for one retired set

<a id="teardown"></a>

No command implements teardown. The profile tool can only stop a container, and no script removes a profile container, a volume or a set directory. This is a manual checklist, and it needs a human answer that names the set.

Verify first:

1. The human's answer naming the set is recorded in [decisions.md](decisions.md).
2. The set is not the active one: it is not named in [state.md](state.md), is not `m5QualificationSet`, and does not appear in `ops/ci/runner-contract.json` or the workflow.
3. Nothing is running: both checks under "Before any work" in [AGENTS.md](../../AGENTS.md) print nothing, and no process has the set in its environment.
4. Where the stand physically is. On the reference checkout repository code cannot reach Docker for this set, so its containers and volumes can be neither inspected nor removed with the tooling. If they exist on some daemon, the manual Docker commands are part of what the human approves; identify the objects by the label `org.pqe.qualification_set` and by the names above, and confirm no client is connected. Containers of `component` may lack that label: the code treats a missing label as `component`.
5. A summary of the set is archived outside `.runtime/`, before anything is removed: its name, ports, server ids and its last recorded generations, unsettled operations and units, with the source of each figure. The control database is the only live ledger, so removing it removes the record. For a set whose databases are not on this host, the archived rules are the only summary there is; say so.
6. Everything under `docs/evidence/` for the set stays. Tests read the authorization and parking records there.

If any check fails or cannot be confirmed, stop and report: uncertain teardown is refused and nothing is removed.

Then remove the set as a whole, and nothing else: the three containers, their six volumes if they exist, and the set's directory under `.runtime/` (for `component`, `.runtime/profiles`).

Do not touch: lock files, `.runtime/fleet`, any other set, the active set's root, evidence, and the allowlist entry. Removing an entry from `tests/pro/profiles.mjs` is a change to frozen source and breaks the tests that enumerate all sets.

Afterwards rewrite [state.md](state.md) and append the outcome to [decisions.md](decisions.md).

## The local development database

The `legacy-*` pipeline stages and the npm suites they run (`test:postgres`, `test:e2e`, `test:resilience`, `test:fleet`, `test:coordinator-recovery`) use a native PostgreSQL cluster on `127.0.0.1:55432`, database `pqe_local_test`, managed by `scripts/postgres.mjs`. Its schema and roles are described in [the data model](../domains/data-model.md) and its suites in [the suite reference](../engineering/testing.md).

`localPostgresTarget` in `src/catalog/infrastructure/local-postgres-target.ts` chooses the directory:

| Checkout               | `PQE_PRO_QUALIFICATION_SET` | Target                                                                                       |
| ---------------------- | --------------------------- | -------------------------------------------------------------------------------------------- |
| The reference checkout | the active set              | `.runtime/<active set>/legacy-postgres`, with a pinned cluster id and native PostgreSQL 17.6 |
| The reference checkout | anything else, or unset     | refused: `M5_LEGACY_EXPLICIT_TARGET_REQUIRED`                                                |
| Any other checkout     | the active set              | refused: `M5_LEGACY_PROJECT_ROOT_MISMATCH`                                                   |
| Any other checkout     | anything else, or unset     | `.runtime/postgres`                                                                          |

On the reference host every `db:*` command therefore needs the active set in the environment and `PQE_PG_BIN` set to the absolute directory of the 17.6 binaries; the version and hash of each binary are recorded at creation and compared afterwards. The presence of `DATABASE_URL`, any `PG*` connection variable, `PGSERVICE`, `PGSERVICEFILE` or `PGOPTIONS` is refused.

| Command             | Does                                                                                                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run db:up`     | Verifies ownership of an existing cluster and starts it. Creates one only when nothing exists (20 GiB free, `max_connections = 64`), then creates the roles and seeds the schema. |
| `npm run db:status` | Runs the same ownership checks and reports running or stopped.                                                                                                                    |
| `npm run db:down`   | Runs the same checks and stops the cluster. It does not look at `resilience.lock`, so check that no suite is running first.                                                       |
| `npm run db:check`  | Runs `pg_amcheck` and writes its log and result under `docs/evidence/` (on the reference host, a new directory per run). Use it only in an agreed stage.                          |

On the reference host this cluster lives inside the active set's root, so it shares that set's fate: removing the root removes the development database too.

## Known gaps

- **Stand certificates expire.** `create` in `tests/pro/profiles.mjs` issues the certificate authority and the server certificate for 30 days. Clients verify them, the tool has no renewal path, and the active set's seal pins both certificate hashes. A stand older than 30 days needs a human decision before it can be used.
- **No teardown command.** See [the open proposals](process.md#open-proposals).
- **`db:down` ignores the run lock.** It can stop the local cluster under a running suite.
- **Change-time comparisons remain** in several of the lock checkers above, across a single read.
- **The debt of older sets is prose only.** No file in the repository other than the archived rules and the evidence records it, and the ledgers themselves are not on this host.
- **The allowlist only grows.** Old entries, their per-set branches (`qualifiedControlSet`, WAL settings) and the tests over them cannot be removed without a successor freeze.
