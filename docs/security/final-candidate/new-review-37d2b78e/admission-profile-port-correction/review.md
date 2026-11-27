# Preliminary static port-correction verification

Date: 27 October 2026, Asia/Tbilisi. Input: the immutable five-file correction under `docs/evidence/pro/2026-10-27-admission-profile-delta/port-correction/source/`, described by its `delta-manifest.json`.

Q1 and Q2 from the preceding 13-file assessment are **closed for this corrected snapshot by static verification**. The previous snapshot/review remains unchanged and accurately records the defects in that earlier version. No reportable security issue was established in the correction. This remains a partial-candidate assessment: the whole final source, separately owned performance changes and exact new package/images are still required. No selected receipt was updated.

## Q1: corrected exact watchdog target

`tests/pro/profiles.mjs:54` now exports `profileTarget(name)`. It rejects names outside the own properties of the same finite private profile map, then returns a frozen object containing only name, qualification set, fixed directory, port, database and pinned image. Values come from the already selected three-name namespace and compiled tuple; no arbitrary port/path/DSN argument is accepted. The helper does not read private manifests, credentials, runtime files or database state.

`readProfile` calls that helper before opening its manifest and retains strict name/directory/image/port/database/namespace comparisons. `tests/pro/postgres-restore-watchdog.mjs:25` now compares the manifest port with `profileTarget(profile).port`, after the unchanged exact active-set and source-database guards. For the active offset 200 this resolves to PG17 `56632` and PG18 `57632`, removing the contradictory old constants. The source-only profile enum, container/run/label/loopback/database guards and restoration ownership were not loosened.

The helper's runtime return is frozen and consists of scalar metadata; the declaration is a Readonly Pick of those exact public fields. Neither password nor other private manifest fields are exposed through the new helper/type.

## Q2: corrected runner contract and drift assertion

`ops/ci/runner-contract.json:10` now lists `[56632, 57632, 58632]` for `candidate-20261027`. This agrees with all three compiled active targets.

The fourth authored namespace test at `tests/qualification/profile-sets.test.mjs:53` reads the separate runner contract, explicitly selects the active namespace in an isolated child and compares its port list against the actual `profileTarget` results used by the watchdog. It also checks the contract namespace. The test body imports metadata and reads JSON; it invokes no profile manifest/database/bootstrap/fault operation. This addresses the cross-file drift missed by the earlier name-only assertions. The parent reports all four tests passing; this reviewer read the test and did not run it.

## Identity checks, limits and disposition

Complete diffs of all five corrected files against the prior immutable 13-file subset were read. Targeted SHA-256 checks of the profile helper, watchdog and runner contract match the correction manifest:

- Profile helper: `041f44ce81b8235c5bb27b07195725f2ed15e915be179215002fa35b9f006edd`.
- Watchdog: `3f57363ccc2e362dd033e09273e91f7afbffec3426b2ac91202d66159a63ac39`.
- Runner contract: `9ba58099aa4471149b879a7c8e7c603315923379a3560c0e1183e007054ccfaf`.

No whole-source/image hash sweep, project script, test, compiler/build, scanner, Docker, PostgreSQL, browser, network, fault, migration or install was executed. Only ordinary source/diff/search/JSON/SHA-256 reads and new review-output writes were used. Maintained inputs, runtime configuration, credentials, ledgers/debt, old evidence and the selected source-1069 receipt were not modified.

The two captured port defects are resolved in the supplied correction. This does not qualify live watchdog restoration, native faults, the complete new candidate, measurement/soaks or RC readiness. Final source/artifact comparison and parent-owned qualification remain outstanding.
