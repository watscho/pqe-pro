# Preliminary static admission/profile delta review

Date: 27 October 2026, Asia/Tbilisi. Reviewed input: the 13-file subset captured at `2026-10-27T06:07:04.266125+00:00` under `docs/evidence/pro/2026-10-27-admission-profile-delta/source/`, described by its `delta-manifest.json`. This is not a whole-source freeze; unfinished performance producer/collector work was not inspected.

No reportable security vulnerability was established in the inspected admission/isolation changes. Two qualification correctness/configuration issues remain in this captured subset. This report is preliminary and does not authorize a replacement security receipt. The selected receipt remains bound only to source `1069c20f`.

## Issues in the captured subset

### Q1 — P2: terminal watchdog rejects the new active profile ports

`tests/pro/postgres-restore-watchdog.mjs:25` still requires PG17 port `56532` or PG18 port `57532`, while lines 17/23 now require `candidate-20261027`. The allowlisted profile table in `tests/pro/profiles.mjs:15-17,35-48` gives that set offset 200, hence actual ports `56632` and `57632`. The retained initial inventory records those same new ports.

`readProfile` already checks the manifest port against the selected tuple, so a valid new-set manifest necessarily fails the watchdog's remaining old-port assertion before the watchdog can arm. The new terminal interruption suite therefore cannot establish its guarded restoration owner on either intended profile. This is a fail-closed qualification blocker, not evidence of a fault reaching an unintended database.

Update the watchdog's strict expected PG17/PG18 ports to `56632/57632` while preserving its exact namespace/container/run/tuple checks. This finding applies to the immutable supplied watchdog hash `17aff8dc82e58021b8150024f259da7fecbc3117b50c76cd9a9ae4e3912c7325`; any later working-tree correction needs its own supplied diff.

### Q2 — P3: runner contract retains the previous set's port list

`ops/ci/runner-contract.json:9` selects `candidate-20261027`, but line 10 still lists `[56532, 57532, 58532]`. The allowlisted tuple and updated `AGENTS.md:90` require `[56632, 57632, 58632]`. The contract consequently describes the retained set's ports as the current runner allocation.

Correct the list to the three active ports. No inspected baseline script/test consumes this array as runtime authority, so this report does not claim that the metadata itself redirects a fault or blocks startup. It is an explicit runner-contract consistency defect. The new namespace unit tests assert accepted/rejected names and Docker overrides; they do not check this port consistency and would not detect Q1/Q2.

## Admission classification and ownership

The complete AuthorityClient diff moves only local admission acquisition into a guarded pre-dispatch block. Before any bounded HTTPS call is constructed, an AdmissionError except DRAINING becomes an AuthorityError with `not_started/OVERLOADED`; drain or other local rejection becomes `not_started/CONTROL_UNAVAILABLE`, retaining the original cause. No lookup, command retry, readiness uncertainty increment or remote operation is introduced in that branch. Acquired leases still reach the existing finally release path.

The unchanged post-dispatch path still checks reply IDs and dispositions, performs only the bounded original-command outcome lookup after uncertain acknowledgement, and marks readiness/ownership uncertain when confirmation is missing. The unchanged SourceFacade releases an unused source lease on a definitive pre-begin `not_started` result; once an intent or physical operation exists, the existing settlement and debt rules remain. This classification fix cannot retrospectively establish that an earlier unidentified acquisition never reached a server or permit clearing its reservation.

The two new deterministic unit cases author expired/drained admission checks, preserve specific causes, count zero created HTTPS requests, install clocks that reject timer creation and remove diagnostics subscribers in finally. They were read, not executed here. The supplied before/after regression record reports AdmissionError versus definitive AuthorityError with zero created HTTPS requests; it is parent-executed evidence of that local classification boundary, not proof of the cause of retained remote uncertainty.

## Named profiles and retained debt

The profile module now uses exactly three own-property-checked namespace entries: component at its original directory/offset 0, retained `candidate-20261026` at its original directory/offset 100, and `candidate-20261027` at a separate fixed directory/offset 200. Schema and declaration unions include the third name. Arbitrary namespace/path/DSN values and ambient Docker overrides remain rejected; prototype-property names are not accepted.

Existing profile guards still require matching name, directory, image, port, database and namespace; captured container/image/labels/loopback mapping; and database server marker/major version. The current verifier, gate-proof namespace, CI environment and terminal namespace/label gates change to the explicit new set. The watchdog port and runner contract exceptions are Q1/Q2 above. Historical names in retained-profile declarations or stable review-file paths are not themselves cross-profile authorization.

The updated contributor policy explicitly preserves both failed campaigns and their reservations. New physical profile creation is distinct from recovery or retirement of the old generation. Nothing in this delta migrates, deletes, resets or releases the old ledger. The parent's retained-debt/parked-container statements were treated as operational context; this reviewer performed no Docker/database query. The supplied new-profile inventory records distinct new source/control server IDs, verified-TLS/max-64 profiles, four 25,000-row tenants per domain on each source, zero other backends/transactions and empty new control operation/generation ledgers. Those are inspected parent-run observations, not an independent live qualification or evidence that old debt disappeared.

The three authored namespace tests cover explicit accepted names, prototype/traversal/DSN/unknown names and remote Docker override rejection through module import. Their fixed child-process source does not invoke profile bootstrap. They were read, not run; name acceptance alone does not prove port mapping or physical ownership.

## Cancellation setup and evidence scope

The changed mass-cancellation test first requires a cold grouped request for activity/owners to validate, complete fully and have 36 ready cells. It then retains all six concurrent root warmups and their full-result requirements. Before locking or dispatching the cancellation wave, it waits within a declared cleanup precondition and asserts zero owned memory/work/quarantine, active/debt/cancel resources and source queues, then independently reads active SQL/transaction counts for the exact worker generation and requires both zero.

The cancellation wave, required/source reservation assertions, original backend PID/start absence checks and existing task/fault deadlines are unchanged. Warmup state and the independent SQL precondition are recorded. This is now explicitly a cancellation test after successful declared grouped/root warmup and quiescence; it is not cold-start throughput evidence, does not pass prior failures and does not justify changing a business deadline. Idle pooled connections can remain; zero active SQL/transactions is distinct from zero backend connections.

## Method and remaining work

All 13 supplied changes were read as complete diffs against the immutable source-1069 baseline, with new test files and relevant unchanged ownership/profile guards read in context. Targeted hashes of the admission client, watchdog, runner contract and mass-cancellation file match the supplied subset manifest. No full-source/image checksum sweep was performed. Only ordinary file/diff/search/JSON/SHA-256 operations were used.

No tests, project scripts, build/compiler, formal scanner, Docker, PostgreSQL, browser, network, fault, migration or install was executed. No maintained code/configuration, private runtime credential, ledger/debt, parent evidence, historical report or selected receipt was modified. Only new review outputs in this assigned directory were written; no agent/chat was contacted.

Resolve Q1/Q2 in a newly supplied immutable delta, finish the separately owned performance/collector work, provide the complete final source and actual package/image binding, and obtain parent-owned native/quality/measurement qualification before any replacement candidate receipt or RC claim. The existing source-1069 receipt and its evidence remain unchanged and do not cover the current unfinished candidate.
