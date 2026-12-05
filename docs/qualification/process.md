# Qualification process

How work in the PRO qualification is decided, prepared, run and recorded. [AGENTS.md](../../AGENTS.md) carries the short form of these rules; this page is the detail and the reasons. The cadence of ordinary module work is in [the development workflow](../development-workflow.md). Each rule here answers a recorded failure; [lessons.md](lessons.md) has the history.

## Records

There are four kinds of record, and each fact has exactly one home.

| Record           | File                                             | How it changes                                                                  |
| ---------------- | ------------------------------------------------ | ------------------------------------------------------------------------------- |
| Current state    | [state.md](state.md)                             | Rewritten in place whenever the state changes. Never appended.                  |
| Human decisions  | [decisions.md](decisions.md)                     | One short entry appended per decision, question and answer verbatim.            |
| Results of a run | its own directory under `docs/evidence/pro/`     | Written once by the run. Never edited, moved or deleted afterwards.             |
| Durable rules    | `AGENTS.md`, this directory, the rest of `docs/` | Changed only when a rule changes. They never hold dates, hashes or run history. |

Everything needed to continue the work lives as text in this repository, so that another machine can continue after a pull. Nothing lives only in a chat, an agent memory or a scratch directory. After every change of state, rewrite `state.md`, append to `decisions.md`, update the active plan (for example [v9-plan.md](v9-plan.md)) and commit those documents. Pushing needs the human's word.

There is no narrative journal. The operator workplan used until 29 November 2026 (`docs/evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/module-workplan.md`) is closed history: read it by searching, never append to it.

Create an evidence directory only for an approved campaign, release, incident or recovery. Routine diagnostics go to a scratch directory and leave one summary per question.

## One operator at a time

One session owns the reference host and the frozen files at any moment. Every session, before it edits a file or starts a command that loads the machine, runs the two checks in `AGENTS.md` under "Before any work". If a run is in progress, the session stays read-only, tells the human what it found and waits. A session never stops a run it did not start.

During a run nobody edits a frozen source member or a file listed in a review receipt, and nobody opens the run's verification directory in Finder (a stray `.DS_Store` fails the final collector).

## What the operator decides alone

Inside a plan the human has agreed, the operator does not ask again for:

1. Implementing, formatting, linting and type-checking owned files, and authoring and running the scoped tests of the agreed mode.
2. Running existing scoped runners one at a time on the active set, including a rerun whose input changed in a way the operator can name.
3. Starting, checking and stopping the existing profiles and the existing local cluster of the active set with their guarded commands (`tests/pro/profiles.mjs up|status|down`, `npm run db:up|db:status|db:down`). If a command would create a profile or cluster, stop and ask.
4. Repairing in-scope defects in harness, guard, collector and operator tooling. Acceptance definitions are never "in scope" for a repair.
5. Read-only diagnostics and analysis.
6. Reclaiming disk space from caches that are reproducible or losslessly archived and verified. Evidence, images, packages and stands are not caches, and neither is `.runtime/chromium-goaway-f842f52e`: the pinned reference browser lives inside that build tree.
7. Updating `state.md`, `decisions.md` and other documents outside the frozen source.
8. Stopping load at the first unexpected failure and refusing to start a measured stage on a host that is not quiet.

## What always needs a named human answer

The list is closed. If an action is not on it and is inside the agreed plan, do it.

1. **Git and the outside world.** Commit, tag, push; publication, deployment, licensing; any external message. An approved freeze includes its own local commit and annotated tag (see "The chain to a release candidate"); nothing else is implied, and a push is always asked for separately.
2. **Delegation.** Any other agent or chat, and each independent review round with its reviewer.
3. **Long or repeated runs.** Each start of the complete qualification; each successor freeze offered for review; any repeat of a complete start, or identical rerun of a stage, after a failure or stop; any witness or diagnostic campaign the plan does not list.
4. **Stands.** Creating a qualification set, profile, database or volume; any action on a set other than the active one (start, stop, parking, teardown, recovery); releasing debt, retiring a generation or a source incarnation outside the documented recovery path; releasing a lock left by a failed run.
5. **Definitions.** Any threshold, gate, deadline, supervisor timeout, budget, resource limit, workload, duration, durability or database setting, reference-host pin or outcome classification. This includes classifying a measurement window that coincided with a host disturbance.
6. **Residual risk.** Accepting a known open finding instead of fixing it.
7. **Frozen source after a freeze.** Any edit to a source-manifest member once a candidate is frozen.
8. **Scope.** A side task expected to take more than two hours, building or patching third-party software, adopting a non-stock artifact, or anything beyond the agreed plan.
9. **The human's machine.** Closing or killing applications, installing tools, downloading components, changing power, security, indexing or other system settings.
10. **Data and dependencies.** Applying database migrations, adding or upgrading dependencies.

Resetting data or broadening a role's privileges is never done; see "Never" in `AGENTS.md`.

## How to ask

- Use plain words that name the action, where it happens, how many times, what it costs (time, and whether it occupies the machine) and whether it can be undone.
- Never ask the human to approve a hash, and never make a hash part of the question. If a binding is useful, compute and record it yourself after the answer.
- Ask for a whole chain in one question when the steps follow from each other. Example: "One successor freeze with its local commit and tag, one review by the same reviewer, the rehearsal, and one complete start that takes eight to nine hours with all other applications closed?"
- Word an approval for a run so that it is used only when offered load starts. A failure in preflight, before any load, leaves the approval intact.
- State what happens on failure. "On a failure before offered load I repair in-scope harness defects and start again from stage 1 once under this approval; on a later failure I stop and report" lets the human pre-approve the repair-and-continue part, including release of the run's own locks after the recorded proof.
- When blocked, ask once with the options and your recommendation, then continue with independent authorized work. Do not spend turns restating that you are waiting.

## How to read an answer

- An answer covers what its words name. "Continue", "do not stop" and "do not wait for me" keep an agreed plan moving; they open no item on the list above.
- An answer to a question the human did not see covers nothing. A finding is never "accepted by default".
- A stop from the human ends earlier "repair and continue" permissions. Resuming needs a new word.
- If a permission check or a reviewer refuses an action, the action stays refused. Do not reach the same end through another target or tool.
- Record the question and the answer verbatim in [decisions.md](decisions.md) before acting on it.

## The chain to a release candidate

Every step keeps its unchanged gate. The steps exist so that the expensive last one fails as rarely as possible.

1. **Stabilize.** Finish planned modules. Continue from failed and affected scenarios with scoped runners. Do not restart the complete pipeline after each fix.
2. **Batch corrections.** Collect every pending change to frozen source members, including `README.md`, `NOTICE.md` and the specification, into one successor. Each freeze costs a review and a complete start.
3. **Freeze.** Follow the [freezing-candidate-for-review](../../.claude/skills/freezing-candidate-for-review/SKILL.md) skill. A freeze is a recorded source binding plus a local git commit and an annotated tag that carries the binding, the package hash and the image identifiers. The hash binding stays authoritative; the tag is a pointer, and by itself it does not reproduce a runnable checkout, because most evidence is ignored by git.
4. **Review.** One independent review of the exact frozen bytes. Store the reviewer's report verbatim with a note on how it was transcribed. Findings are fixed or put to the human; they are not waved through.
5. **Rehearse.** Before a complete start, run the no-load preflight (`verify-pro --preflight`, inside the launcher's `--check-only`, plus the manual rows of the checklist), then a scoped run of every stage whose code, environment or host changed since it last passed, and run each timing-bound stage several times under the host condition. An unexplained failure blocks the start until the human decides. See [pipeline.md](pipeline.md).
6. **Start once.** Follow the [starting-complete-qualification](../../.claude/skills/starting-complete-qualification/SKILL.md) skill under [the host condition](host.md). The run is complete only when all 69 stages pass from stage 1 on unchanged frozen bytes, including both uninterrupted 7,200-second soaks.
7. **Close.** Rewrite `state.md`, reconcile the status documents once, and report implemented, verified, release-certified and deployed as separate facts.

## When a run fails

1. Stop new offered load at the first unexpected failure. Let accepted work finish and cleanup complete. Keep every completed window and its binding.
2. Leave retained locks in place. Releasing one is a recorded custody step: see the [releasing-retained-lock](../../.claude/skills/releasing-retained-lock/SKILL.md) skill.
3. Check the environment first. For a timing, latency or CPU failure on the reference host, read the host observer output for the failing interval before forming a product hypothesis ([host.md](host.md)).
4. Before any diagnostic or rerun, write four lines: the question; the new observable that answers it; a check that the instrument can produce that observable; the decision each outcome leads to. If you cannot write them, do not run it.
5. Change a product or database setting only when a measurement points at it, and change one thing at a time. An approved setting experiment rolls back only after the owned runtimes using it have positively shut down; its uncertain outcomes and any debt are preserved, never cleared by the rollback.
6. Rerun the failed and actually affected cases. An identical rerun without new information is not evidence.
7. After a complete start that failed or was stopped once offered load had begun, nothing is repeated without a new human decision. A start that failed before offered load may be repeated under the same approval only if that approval said so.
8. The failed run stays failed evidence. Explain it in `state.md`; never edit, move or relabel it.

## Stands

- All work happens on the active set named in `state.md`. The code allowlist and an explicit `PQE_PRO_QUALIFICATION_SET` select it; no path, URL or ambient variable does.
- A new set is never a remedy for a failure. Propose one only when the current set is proven unusable, and say in the proposal which cause hypothesis the new set does not test.
- Debt and journal preservation protects the active set and production. A retired stand is disposable: it is torn down as a whole, by the checklist in [stands.md](stands.md), after its summary is archived and the human has named that set. Until then it stays untouched.
- The terminal fault suite ends the usable life of the active stand's ledger. It runs once, last, inside a complete run.

## Side tasks

Before any work expected to take more than two hours, or any build or patch of third-party software, write a short cost note: the problem, the expected time, what the result will and will not qualify, and at least one configuration-level alternative with its cost. Start only after the human answers.

## Open proposals

Four earlier proposals are implemented in the working tree and take effect with freeze v8: `AGENTS.md`, the plan, the acceptance matrix and the status journal are out of `sourceManifest()`; `verify-pro --preflight` checks the no-load prerequisites; the launcher lives in `scripts/qualification/launch-qualification.mjs`; and no file-identity check compares change-time.

The proposals below would remove known causes of waste. None is adopted; each needs a human decision, and those that change code need a freeze.

| Proposal                                                                                                   | Removes                                                       |
| ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Allow stage-level resume on unchanged inputs during stabilization                                          | One flaky stage voiding hours of passed stages                |
| Define correction classes (documentation only; harness outside the measured path; product)                 | A full freeze, review and restart for every small correction  |
| Move bulky evidence out of `docs/` into an indexed store                                                   | 6 GB of mostly untracked evidence under `docs/`               |
| Cost a proxy-configuration alternative (`keepalive_requests`) to the patched browser                       | Maintaining a locally patched Chromium                        |
| Add a guarded teardown command for retired stands                                                          | Manual, error-prone teardown                                  |
| Add a contract test that fails when the control history names a worker artifact without a retained binding | The stage-31 class of failure, which has occurred three times |
| Record the failing stage and code in the pipeline outcome                                                  | Outcomes that always say `QUALIFICATION_FAILED_OR_INCOMPLETE` |
| Enforce the host condition and the observer in the performance runner                                      | A measurement rule that only prose enforces                   |
| Give every collector or validator of runtime records a contract test built from a retained real record     | Producer and consumer drift hidden by synthetic fixtures      |
| Record stage and audit durations per run and flag any above half of its supervisor                         | Supervisors discovered too late as history grows              |
