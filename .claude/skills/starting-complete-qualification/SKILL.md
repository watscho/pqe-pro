---
name: starting-complete-qualification
description: Use when the human asks to start, launch or rerun the complete PQE PRO qualification (verify-pro --profile release --execute, all 69 stages, release candidate run), or before proposing such a start.
---

# Starting the complete qualification

One complete run takes eight to nine hours, occupies the reference Mac and needs every other application closed. It counts only if all 69 stages pass from stage 1 on unchanged frozen bytes. Reference: [pipeline.md](../../../docs/qualification/pipeline.md).

## Needs the human

Each start needs the human's answer naming it. Ask in plain words: one complete start, eight to nine hours, applications closed, what you will do on a failure. Word it so that a failure before offered load does not use the approval up. After a start that failed or was stopped once offered load had begun, nothing is repeated without a new answer; a start that failed before load is repeated only if the approval said so.

## Before asking

1. The candidate is frozen and reviewed (freezing-candidate-for-review skill); the live source digest equals the freeze binding; both review receipts are accepted by `inspectReviewReceipt` against the live source, package and images.
2. Rehearsal done: the launcher's `--check-only` passed once on the frozen tree, and every stage whose code, environment or host changed since its last pass ran green as a scoped run (running-qualification-stage skill), and each timing-bound stage ran several times under the host condition. Report any unexplained failure to the human before asking.
3. Open findings of the review are fixed or decided by the human.

## Start

The launcher `scripts/qualification/launch-qualification.mjs` makes the start ([host.md](../../../docs/qualification/host.md#the-launcher)). Run it from the repository root with Node 24.13.0 first on `PATH` and the environment of the real start, because the pipeline inherits it: `PQE_PRO_QUALIFICATION_SET`, absolute `PQE_PG_BIN` and `PQE_NGINX_BIN` set; `PQE_PRO_IMAGE_MANIFEST` and all diagnostic selectors unset (the pipeline sets the manifest itself).

1. **Manual checks.** Legacy cluster stopped (`npm run db:status`). The dry run `node scripts/verify-pro.mjs --profile release --node-base <node base from state.md> --source-sha256 <binding>` prints 69 steps and "execution: not performed".
2. **Host.** Follow the preparing-measurement-host skill: the human closes the applications.
3. **Check only.** `node scripts/qualification/launch-qualification.mjs --profile release --node-base <node base> --source-sha256 <binding> --check-only`. It must print `"ready": true` and exit 0. It checks that no pipeline runs, no lock is retained, AC power, the quiet host (only `Claude` and `Finder` allowed unless the human names more for `--allow-app`), the guest clock offset and policy, and `verify-pro --preflight`. On exit 2, report the failed checks to the human; never close an application or release a lock yourself.
4. **Start once,** detached, with the same arguments and without `--check-only`:

   ```bash
   nohup node scripts/qualification/launch-qualification.mjs --profile release \
     --node-base <node base> --source-sha256 <binding> \
     > ~/Library/Logs/pqe-launcher-$(date -u +%Y%m%dT%H%M%SZ).out 2>&1 &
   ```

   It repeats every check, then starts the pipeline, a power assertion bound to the pipeline pid, the observer for 12 hours and a power log, all in `docs/evidence/pro/<timestamp>-full-qualification/`. From its output line `[pqe] pipeline pid <pid> started; records: <dir>`, record the start time, the pipeline pid, the records directory and, once it exists, the run's verification directory in [state.md](../../../docs/qualification/state.md). Never open either directory in Finder.

5. **During the run** edit no file at all and run nothing else. Stage 31 refuses any process outside the pipeline whose command line names `scripts/verify-pro`, `tests/pro/`, `scripts/dev.mjs`, `scripts/postgres.mjs` or Playwright (`CONTROL_V6_NATIVE_PEER_PRESENT`): search processes only with `grep -E "verify-pr[o]|tests/pr[o]/run"`. Stay idle until the process exits. To stop on the human's word, send SIGTERM to the pipeline pid only, never to the launcher; it stops between stages.

## After it exits

- Success means `outcome.json` has `passed: true` and `docs/release/final-gates.json` exists.
- On failure the failing stage is the last step with a nonzero `exitCode` (the outcome's `failure` field is always generic); read its `<step-id>.log` and the suite's evidence directory.
- The launcher stops the observer and the power assertion and writes `exit.json` with the pipeline's exit code. Run `npm run db:down` if stage 8 ran.
- List retained locks and leave them (releasing-retained-lock skill).
- Rewrite [state.md](../../../docs/qualification/state.md). Ask the human before any correction, lock release or new start.
