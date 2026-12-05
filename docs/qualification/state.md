# Current state

This is the only current-state document of the PRO qualification. Rewrite it in place whenever the state changes; do not append history here. Human decisions go to [decisions.md](decisions.md), run results to their own evidence directories.

Last rewritten: 4 December 2026 (Asia/Tbilisi).

## Position

- **Goal paused.** The human stopped the third complete start on 29 November to make room for this documentation overhaul. PRO goal work resumes only on the human's word.
- **No release candidate.** Stages 51 to 69 have never run in a complete rc12 pipeline. No performance stage of a complete run and neither 7,200-second soak has started on this host.
- **Review receipts do not apply.** The overhaul changed frozen source members (`AGENTS.md`, `README.md`, `docs/implementation-status.md`, `docs/PRO-Acceptance-Matrix.md`, `docs/PQE-PRO-Implementation-Plan.md`), so the live tree no longer matches freeze v7 (`51a23f1e…`). Its receipts and the results bound to it are history.
- **Uncommitted.** The repository has one commit (`init`, 27 November). Everything since, including the whole rc12 continuation and this overhaul, is uncommitted working-tree state.

## Active target

| Item               | Value                                                                                                                                                 |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Qualification set  | `candidate-20261112-m5-rc12` (select with `PQE_PRO_QUALIFICATION_SET`)                                                                                |
| Profiles           | `.runtime/candidate-20261112-m5-rc12/profiles`: PG17 on 59832, PG18 on 60832, control on 61832                                                        |
| Legacy database    | native PostgreSQL 17.6 at `.runtime/candidate-20261112-m5-rc12/legacy-postgres`, 127.0.0.1:55432, needs `PQE_PG_BIN`                                  |
| Reference host     | Colima profile `pqe-pro`, Docker context `colima-pqe-pro`; see [host.md](host.md)                                                                     |
| Reference browser  | locally patched Chromium 156.0.8078.4 under `.runtime/chromium-goaway-f842f52e`; qualifies only that artifact                                         |
| Last frozen source | freeze v7, 865 members, `51a23f1e…`; files and receipts in `docs/evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/rc12-final-review-v7/` |
| Package and images | package `145ac078…`; worker `ecc283a4…`, control `e78acb2b…`, provider `8613e9f1…` (bound to freeze v7)                                               |
| Node base image    | `node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203`                                                                        |

Observed on 4 December: the Colima profile was not running, no qualification process or lock file existed, and the retained directories of the fourteen older sets under `.runtime` are inert copies of 4 to 18 MB each; their containers lived on the previous host. The 48 GB under `.runtime` is almost entirely the 45 GB build tree of the patched browser.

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
- **Change-time guards.** Several file-identity guards still compare change-time across reads (for example `tests/pro/native-file-guard.ts`), which macOS 27 can move without a write.
- **Unmaintained launcher.** The operator launcher (quiet-host, clock and power checks, observer attachment) lived in scratch space and is not in the repository. The observer's default duration (10,800 s) is shorter than a complete run.
- **Stand certificates.** The rc12 profiles' CA and server certificates were issued on 12 November with 30-day validity, and nothing renews them. After about 12 December the stand cannot be used without a human decision; see [stands.md](stands.md#known-gaps).
- **Host disturbance.** A system-service burst can still fail a single comparison triplet; such a window is reported with the observer evidence and decided by the human.

## Next steps

Each needs the human's answer naming it (see [process.md](process.md)).

1. Resume the PRO goal.
2. Batch any pending corrections, then one successor freeze (v8) of the overhauled tree with its local commit and tag. The release review receipt paths in `scripts/qualification/plan.mjs` and the paired expectation in `tests/qualification/contracts.test.mjs` move to `rc12-final-review-v8`.
3. One independent review of freeze v8.
4. Rehearsal: the no-load preflight, scoped runs of the stages whose inputs changed, and several runs of stage 37 under the host condition.
5. One complete start from stage 1 under [the host condition](host.md), taking eight to nine hours.

Proposals that would make this chain cheaper are listed in [process.md](process.md#open-proposals).
