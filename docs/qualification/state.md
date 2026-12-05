# Current state

This is the only current-state document of the PRO qualification. Rewrite it in place whenever the state changes; do not append history here. Human decisions go to [decisions.md](decisions.md), run results to their own evidence directories.

Last rewritten: 5 December 2026 (Asia/Tbilisi).

## Position

- **v8 chain in progress.** On 5 December the human approved the chain "freeze v8, one review, rehearsal, one complete start" ("Да, всю цепочку").
- **Freeze v8 done.** Source `766829a84cd14e9ef494afc420390c68b264fedd44d44399c76f6da05170835f` (862 members), commit `31026ae` with annotated tag `rc12-v8-freeze` on branch `rc12-v8`, not pushed. Records in `docs/evidence/pro/2026-11-12T23-07-14.125Z-performance-pg18-stress/rc12-final-review-v8/`.
- **Review v8 done, clean.** No unresolved blocker; six P3 notes (RC12V8-1 to RC12V8-6); RC12V7-1 (stage 37 timing) stays open as a run risk. Report and both receipts stored and committed (`74c4321`). `verify-pro --preflight` passes 20 of 20.
- **Rehearsal partly done.** Stage 10 passed (16 of 16). Stage 30 passed (9 of 9) but took 618 s instead of 233 s while the host was loaded by other work. Stages 31 and 37 and the launcher's `--check-only` wait for a quiet host; the human keeps other work running for now.
- **v9 started in a separate worktree.** Branch `rc12-v9` (at `/Users/Vacho_Aivazov/Documents/pqe-v9` on the reference host) carries the first fixes from the [divergence review](divergences-v8.md); plan and status in [v9-plan.md](v9-plan.md). It never touches the v8 tree and pauses during measured stages.
- **No release candidate yet.** Stages 51 to 69 have never run in a complete rc12 pipeline, and neither 7,200-second soak has started on this host.
- **Do not edit frozen members** until the complete run ends: any change under `src`, `tests`, `scripts`, `infra`, `ops`, `.github`, the root configuration files, `README.md`, `NOTICE.md` or the specification voids the v8 receipts.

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

Covered by the 5 December answer, in order, once the host is quiet:

1. Rehearsal remainder: stage 31, five runs of stage 37 under the host condition, and the launcher's `--check-only`. An unexplained failure stops the chain until the human decides.
2. One complete start from stage 1 through the launcher under [the host condition](host.md), taking eight to nine hours.

Proposals that would make later chains cheaper are listed in [process.md](process.md#open-proposals).
