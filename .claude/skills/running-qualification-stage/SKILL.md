---
name: running-qualification-stage
description: Use when running one stage or a short range of the PQE PRO pipeline on its own, for stabilization or rehearsal, for example "rerun stage 31", "run native-application", tests/pro/run.mjs, release-* or performance-* suites.
---

# Running one qualification stage

A scoped run executes one stage of `scripts/qualification/plan.mjs` outside the complete pipeline. It is stabilization evidence only: release acceptance needs the same stage inside one complete run on the frozen candidate. Reference: [pipeline.md](../../../docs/qualification/pipeline.md).

## Needs the human

The run must be part of an agreed plan or named by the human. Never run `postgres-interruption-terminal` on its own: it can leave the stand's ledger unusable. An identical rerun after a failure needs a new named question first.

## Steps

1. **Preconditions.** No other run; no `.lock` file under `.runtime`. Search for processes with `grep -E "verify-pr[o]|tests/pr[o]/run"` so the search never names those paths itself. Node 24.13.0 first on `PATH`. `PQE_PRO_QUALIFICATION_SET` set to the active set from [state.md](../../../docs/qualification/state.md). No `DOCKER_*`, `DATABASE_URL`, `PG*` or diagnostic selector variables.
2. **Stand up.** `node tests/pro/profiles.mjs status pg17` (and `pg18`, `control`). If a container is stopped, `up` restarts it and verifies its seal. Any `M5_*`, `PRO_PROFILE_*` or identity-guard error: stop and report, never recreate.
3. **Find the stage** in the `verificationPlan()` table of `plan.mjs`: its id, command and arguments.
4. **Set the stage environment.**
   - `native-*`: `PQE_PRO_IMAGE_MANIFEST` unset; `PQE_NGINX_BIN` set.
   - `release-*` and `performance-*`: also `PQE_PRO_IMAGE_MANIFEST` pointing at the manifest named by `.runtime/latest-images.json`, whose package hash equals the frozen package. Without it, performance suites fail with `PERFORMANCE_PRODUCTION_IMAGES_REQUIRED` after taking the lock, and the other release suites silently run on component builds, so check the variable yourself.
   - Legacy suites (resilience, fleet, coordinator recovery): `npm run db:up` with an absolute `PQE_PG_BIN` before, `npm run db:down` after.
   - Measured stages: follow the preparing-measurement-host skill first.
5. **Run** from the repository root: `node tests/pro/run.mjs <suite>` (the stage id without its `native-` or `release-` prefix), or the stage's own command for other stages. For a range, run in plan order and stop at the first failure.
6. **Read the result.** The exit code of the command (must be 0; a nonzero exit after a printed pass means a lock was retained), the `[pqe] <suite> passed|failed; evidence: <dir>` line, then `<dir>/outcome.json` (`passed`, empty `sourceDrift`) and `test.log` (no skipped tests).
7. **On failure.** Leave the evidence and any retained lock untouched; see the releasing-retained-lock skill. Write the four-line diagnostic note from [process.md](../../../docs/qualification/process.md) before any rerun.
8. **Record** the result in [state.md](../../../docs/qualification/state.md) if it changes the position.
