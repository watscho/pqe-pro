# Current state

This is the only current-state document of the PRO qualification. Rewrite it in place whenever the state changes; do not append history here. Human decisions go to [decisions.md](decisions.md), run results to their own evidence directories.

Last rewritten: 5 December 2026 (Asia/Tbilisi).

## Position

- **Goal paused.** The human stopped the third complete start on 29 November to make room for this documentation overhaul. PRO goal work resumes only on the human's word.
- **No release candidate.** Stages 51 to 69 have never run in a complete rc12 pipeline. No performance stage of a complete run and neither 7,200-second soak has started on this host.
- **Review receipts do not apply.** The overhaul changed frozen source members (`AGENTS.md`, `README.md`, `docs/implementation-status.md`, `docs/PRO-Acceptance-Matrix.md`, `docs/PQE-PRO-Implementation-Plan.md`), so the live tree no longer matches freeze v7 (`51a23f1e…`). Its receipts and the results bound to it are history.
- **v8 code changes made, nothing frozen.** On 5 December the four changes the human approved for v8 were implemented in the working tree: `AGENTS.md`, the plan, the acceptance matrix and the status journal are out of `sourceManifest()`; `verify-pro --preflight` checks the no-load prerequisites; the launcher is `scripts/qualification/launch-qualification.mjs`; and no file-identity check compares change-time. The release review receipt paths point at `rc12-final-review-v8`. Static checks and the 1,054 qualification contract tests pass.
- **Committed only as documentation.** The repository has two commits on branch `rc12-v8`: `init` (27 November) and the documentation commit `54bba44` (5 December). The documentation commit holds documents only. Every source change since `init`, the rc12 continuation and the v8 code changes included, and this documentation update are uncommitted working-tree state; nothing is frozen or reviewed.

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
- **Stand certificates.** The rc12 profiles' CA and server certificates were issued on 12 November with 30-day validity, and nothing renews them. After about 12 December the stand cannot be used without a human decision; see [stands.md](stands.md#known-gaps).
- **Host disturbance.** A system-service burst can still fail a single comparison triplet; such a window is reported with the observer evidence and decided by the human.

## Next steps

Each needs the human's answer naming it (see [process.md](process.md)).

1. Resume the PRO goal.
2. Batch any pending corrections, then one successor freeze (v8) of the working tree, including the four v8 changes and the receipt paths already moved to `rc12-final-review-v8`, with its local commit and tag.
3. One independent review of freeze v8.
4. Rehearsal: the launcher's `--check-only` (which runs `verify-pro --preflight`) and the manual rows of [the checklist](pipeline.md#rehearsal-checklist), scoped runs of the stages whose inputs changed (the change-time edits reach many stages, from the browser guard of stage 10 to the collector of stage 69), and several runs of stage 37 under the host condition.
5. One complete start from stage 1 through the launcher under [the host condition](host.md), taking eight to nine hours.

Proposals that would make this chain cheaper are listed in [process.md](process.md#open-proposals).
