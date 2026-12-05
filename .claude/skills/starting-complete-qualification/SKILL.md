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
2. Rehearsal done: every stage whose code, environment or host changed since its last pass ran green as a scoped run (running-qualification-stage skill), and each timing-bound stage ran several times under the host condition. Report any unexplained failure to the human before asking.
3. Open findings of the review are fixed or decided by the human.

## Start

1. **Preflight.** Nothing running and no `.lock` file under `.runtime`. Node 24.13.0 first on `PATH`. `PQE_PRO_QUALIFICATION_SET`, absolute `PQE_PG_BIN` and `PQE_NGINX_BIN` set; `PQE_PRO_IMAGE_MANIFEST` and all diagnostic selectors unset (the pipeline sets the manifest itself). At least 15 GiB free. Legacy cluster stopped (`npm run db:status`). Three profiles pass `status`.
2. **Dry run.** `node scripts/verify-pro.mjs --profile release --node-base <node base from state.md> --source-sha256 <binding>` prints 69 steps and "execution: not performed".
3. **Host.** Follow the preparing-measurement-host skill. Keep launcher, observer and power logs in a `full-qualification-<UTC>` records directory, never inside the run's verification directory, and never open that directory in Finder.
4. **Start once,** detached from your session: the dry-run command with `--execute`. Record the start time, launcher pid and run id in [state.md](../../../docs/qualification/state.md).
5. **During the run** edit no file at all and run nothing else. Stage 31 refuses any process outside the pipeline whose command line names `scripts/verify-pro`, `tests/pro/`, `scripts/dev.mjs`, `scripts/postgres.mjs` or Playwright (`CONTROL_V6_NATIVE_PEER_PRESENT`): start the pipeline directly, bind the power assertion with `-w <pid>`, and search processes only with `grep -E "verify-pr[o]|tests/pr[o]/run"`. Stay idle until the process exits. To stop on the human's word, send SIGTERM to the pipeline process only; it stops between stages.

## After it exits

- Success means `outcome.json` has `passed: true` and `docs/release/final-gates.json` exists.
- On failure the failing stage is the last step with a nonzero `exitCode` (the outcome's `failure` field is always generic); read its `<step-id>.log` and the suite's evidence directory.
- Stop the observer and power assertion; run `npm run db:down` if stage 8 ran.
- List retained locks and leave them (releasing-retained-lock skill).
- Rewrite [state.md](../../../docs/qualification/state.md). Ask the human before any correction, lock release or new start.
