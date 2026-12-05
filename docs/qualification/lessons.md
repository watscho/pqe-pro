# Lessons from the qualification programme

This page is the post-mortem of the PRO qualification programme from 26 October to 29 November 2026: what went wrong, what each failure cost, and which rule now answers it. Read it once, before your first qualification task, to understand why the rules in [AGENTS.md](../../AGENTS.md) and [the qualification process](process.md) exist. It is history and sets no rules itself; where it and a rule page differ, the rule page is right.

In those 34 days the programme used 15 qualification sets, started the complete 69-stage pipeline 23 times and produced 2,522 evidence directories. No start passed stage 60, and no release candidate was certified.

## How to read this page

Each entry has three parts: what happened, what it cost, and the rule that answers it now. "Open proposal" means that no rule or tool answers the pattern yet and that a proposal waits for a human decision in the [list of open proposals](process.md#open-proposals).

Terms used below:

- **Qualification set**, or **stand**: a named, project-owned group of three PostgreSQL servers (PostgreSQL 17, PostgreSQL 18 and the control database) with its own identities and ledger. See [stands.md](stands.md).
- **Debt**: capacity that stays charged for physical work whose end was never proved. Each set has a fixed capacity envelope, counted in units of PostgreSQL and provider (upstream service) capacity, and debt reduces it.
- **Freeze**, **binding**, **receipt**: a freeze records one hash (the binding) over every source member; a receipt is an independent reviewer's statement tied to that binding. See [freeze-and-review.md](freeze-and-review.md).
- **Complete start**: one run of the 69-stage pipeline from stage 1. See [pipeline.md](pipeline.md).
- **Witness**: a single loaded run, usually 600 seconds, made to answer one question.
- **Offered load**: the requests a load generator sends. A stop "before load" spent no measurement.
- **Supervisor**: the overall time limit around one test case or stage.
- **Operator**: the agent session that runs the programme. **Human**: the owner who decides.

The sources are the old rules file ([archived copy](../archive/2026-11-29-AGENTS.md)), the status documents (`docs/implementation-status.md` and `docs/PRO-Acceptance-Matrix.md`), and the operator workplan at `docs/evidence/pro/2026-11-12T18-12-14.000Z-m5-host-readiness/module-workplan.md`, which is closed history. Counts worded "at least" are lower bounds read from those records. Two hosts appear: the first host, used until 12 November, and the M5 reference host, used from 12 November with the set `candidate-20261112-m5-rc12` (rc12 below).

## The nine mistakes

### A1. Latency failures were analysed before the host was controlled

The control-path latency investigation began on 27 October with the first failed warm-ups of complete pipelines. On 31 October a CPU attribution noted that the failing intervals overlapped CPU spikes of the Codex desktop application, in which the operator itself ran, and one 120-second run with that application hidden passed. The next run failed with a different signature, and the quiet condition was not made a precondition: the checkpoints of the status document for 2 to 12 November say 23 times that the application stays open. On 28 November a passive host observer on the M5 host showed that engine CPU inside the virtual machine followed the machine's cycles per instruction (correlation +0.975 to +0.998) and its share of cycles on the upper tier of host processor cores (−0.966 to −0.985), with the same application as the largest competing process. With the host quiet, both comparison stages passed.

- **Cost.** 32 calendar days from the first diagnostics to that observation, about 15 of them paused. Nine experiments with PostgreSQL write-ahead-log or commit settings, and 173 control-witness directories with three clean 600-second passes among at least 24 documented outcomes. The latency tail on the first host never received an assigned cause; that the 28 November finding explains it is an inference.
- **Rule now.** The measurement host condition in [host.md](host.md); "Quiet host" and "Measure the environment before tuning the product" in [AGENTS.md](../../AGENTS.md#working-method); steps 3 and 5 of ["When a run fails"](process.md#when-a-run-fails). From freeze v8 [the launcher](host.md#the-launcher) checks the quiet host and AC power once before a complete start; enforcing the condition inside the performance runner is still an [open proposal](process.md#open-proposals).

### A2. New stands were created instead of causes being found

Fourteen dated sets were created besides the original `component` set: one on 26 October, four on 27 October, one on 28 October, three on 29 October, one on 31 October, one on 1 November, two on 4 November and one on 12 November. The grants themselves record that nothing was repaired: for rc6 the failure trigger "remains unproven", for rc7 the causes "remain unproven", rc8 "is not a causal repair", and for rc10 "a new namespace is not a causal repair". The driver was structural. Each failure left unidentified acquisitions charged against the fixed envelope, the rules forbade releasing them, and readiness fails closed on unresolved debt, so a new set was the only route to a target with full capacity. The last set, rc12, is the exception: it was a move to the M5 host.

- **Cost.** A proposal, a human approval, provisioning, bootstrap and prerequisite test suites for each set; 259 evidence directories carry "bootstrap" in their name. The allowlist in `tests/pro/profiles.mjs` holds 15 names, of which only the last was in use at the end of the period.
- **Rule now.** "A new set is never a remedy for a failure" in [process.md](process.md#stands), and the matching "Never" entry in [AGENTS.md](../../AGENTS.md#boundaries). Creating a set always needs a named human answer.

### A3. Production debt rules were applied to disposable test stands

The old rules file classed the journals, fencing proofs, reservations and failed campaigns of every stand as safety records, and every set grant repeated that no debt release, container parking or deletion was authorized. Thirteen of the 15 sets carry recorded debt: 286 PostgreSQL and 132 provider units in total (nine sets with 13 and 6, three with 39 and 18, one with 52 and 24); the amounts for rc11 and rc12 are not recorded. Only parking of containers was ever granted (rc2, rc9 and rc10), and no teardown procedure existed.

- **Cost.** It forced A2. Every retired stand stayed as a set of records, a charged capacity envelope and a clause repeated in each later grant.
- **Correction on disk space.** The stands did not accumulate disk space on the current host. The 48 GB under the runtime directory there is almost entirely the 45 GB build tree of the patched browser (A8). The directories of the older sets on this host are inert copies of 4 to 18 MB each, and their containers lived on the first host. The accumulation is a matter of records, capacity envelopes and attention.
- **Rule now.** Debt and journal preservation protects the active set and production; a retired stand is disposable and is torn down as a whole after the human names it. See [process.md](process.md#stands) and the checklist in [stands.md](stands.md). The product invariant "Settlement needs proof" in [AGENTS.md](../../AGENTS.md#invariants) is unchanged. A guarded teardown command is an [open proposal](process.md#open-proposals).

### A4. Every step needed its own hash-bound approval

Grants were written around artifacts: a proposal file, its SHA-256 and "exactly one" invocation. Three records between 29 October and 2 November state that the human did not review the hash. The human asked five times not to be asked again (11, 12 and 13 November, 28 and 29 November). Two forces kept the questions coming: the session's automatic permission review refused derived or general grants at least four times between 30 October and 28 November, and grants were single-use, so a failure before load used them up (B2).

- **Cost.** At least 45 recorded approvals and three control messages in 34 days, 16 of the approvals on 28 and 29 November.
- **Rule now.** ["How to ask"](process.md#how-to-ask): plain words that name the action, its cost and whether it can be undone, a whole chain in one question, and never a hash. The short form is "Decisions" in [AGENTS.md](../archive/2026-12-05-AGENTS.md#pro-qualification).

### A5. The rules file became a journal

By 29 November `AGENTS.md` had 72,346 bytes in 167 lines, and 48,074 of those bytes (66%) were dated authorization records. It disagreed with the code and with itself: it named "nine explicitly allowlisted qualification sets" where the allowlist held 15, and one paragraph required closing the Codex application before load while another said it "stays open". The file was then a member of the frozen source (`sourceManifest()` in `scripts/qualification/plan.mjs`), so recording an authorization changed the candidate's binding, and during a freeze the file could not be corrected. Superseded grants were appended, never rewritten, because they were evidence.

- **Cost.** Every session loaded 72 KB of which two thirds was history. On 13 November one source binding differed from its predecessor only in `AGENTS.md`.
- **Rule now.** "Never write dates, authorizations, hashes, run history or status into this file" in [AGENTS.md](../../AGENTS.md#boundaries), and the four kinds of record in [process.md](process.md#records). The working tree takes it out of the frozen source, effective from freeze v8 ([freeze-and-review.md](freeze-and-review.md#membership)).

### A6. The complete pipeline was the first integration test of its late stages

Of 23 documented complete starts between 27 October and 29 November, the best reached 59 of 69 stages. Stages 60 to 69 (two comparisons, two stress runs, two skew runs, both soaks, the terminal interruption and the final receipts) never passed inside a pipeline. On 28 November a review found that the stage-69 collector could not accept the journals the performance runner writes; its fixtures were synthetic, so 1,043 contract tests passed. The same day the first rc12 start stopped at stage 10 after 0.9 seconds, because a file guard compared a change time that moved 1.4 seconds after creation on a host upgraded to macOS 27.2.1 the day before. The second stopped at stage 31 on a missing image binding (B3); stages 31 to 69 had never run in a pipeline on rc12.

- **Cost.** Two approved starts ended before any measured stage, and each was followed by a correction, a freeze and a review (A7).
- **What worked.** Scoped runs of stages 31 to 59 and pre-start checks under the host condition. The third start, on 29 November, passed stage 50 before the human stopped it for an unrelated reason (B9).
- **Rule now.** Step 5, "Rehearse", of [the chain to a release candidate](process.md#the-chain-to-a-release-candidate), detailed in [pipeline.md](pipeline.md), and "Rehearse before a complete start" in [AGENTS.md](../archive/2026-12-05-AGENTS.md#pro-qualification). The pipeline's no-load `--preflight` mode, implemented in the working tree, takes effect with freeze v8 ([pipeline.md](pipeline.md#preflight)).

### A7. Every correction needed a freeze, a review and a restart

On 28 November the rc12 candidate went through freeze v3 (review blocked), v4 (clean), v5 (clean, with a decision request), v6 (prepared, never reviewed) and v7 (clean). Four coupled rules produced this. The frozen source included `AGENTS.md`, `README.md`, `NOTICE.md`, the specification and three plan and status documents, so one status sentence changed the binding. Receipts bind the whole-source hash. The pipeline has no resume. Each review round needs a human answer that names it.

- **Cost.** Five freezes and four reviews in one day; seven freezes and six reviews for the rc12 final candidate overall; about 23 distinct source bindings on rc12 between 12 and 29 November. Each freeze repeated the static checks, the specification check and the qualification contract tests.
- **Rule now.** Step 2, "Batch corrections", of [the chain to a release candidate](process.md#the-chain-to-a-release-candidate), and [freeze-and-review.md](freeze-and-review.md). A smaller member list, without `AGENTS.md` and the plan and status documents, is implemented in the working tree and takes effect with freeze v8 ([freeze-and-review.md](freeze-and-review.md#membership)). Correction classes and stage-level resume are [open proposals](process.md#open-proposals).

### A8. A side task grew into a patched browser build

On 12 and 13 November the PostgreSQL 18 stress stage failed with a browser network error. The diagnosis pointed at the proxy's default limit of 1,000 requests per connection (`keepalive_requests`) meeting Chromium's handling of HTTP/2 connection replacement. The plan treated the reference proxy settings as fixed, and the workplan records no costed configuration-level alternative. A patched Chromium was built instead: the six-hour build window opened at 04:18 UTC on 13 November and expired at 10:18, the human granted four more hours, and the build completed at 12:17 UTC after nine recorded stops, leaving a build tree of about 45 GiB (48,689,418,240 bytes at completion).

- **Cost.** About 14 hours from the first diagnostic to the end of integration, about 8 of them build time, and about 27 reviewer receipts or reports that day. A toolchain download changed system state (B15). The patched browser became a permanent reference artifact with pinned proof files, and it does not qualify stock Chromium.
- **Rule now.** The cost note with at least one configuration-level alternative in ["Side tasks"](process.md#side-tasks), and the two-hour "Ask first" entry in [AGENTS.md](../../AGENTS.md#boundaries). Costing the proxy alternative is an [open proposal](process.md#open-proposals).

### A9. Git was not used

The repository has one commit, "init", made on 27 November with 1,159 files as a transfer artifact. The workflow document of the time said the project had no Git metadata and told the operator "do not initialize a repository", and the rules file forbade commits without authorization. The programme therefore built its own freeze system from source hashes and review snapshots stored as files under the evidence tree. That tree holds 6.2 GB in 2,522 directories, of which Git tracks 69 files.

- **Cost.** No ordinary history or diff between candidates for the whole period; each comparison went through custom manifests.
- **Rule now.** A freeze includes a local commit and an annotated tag that carries the binding: step 3 of [the chain to a release candidate](process.md#the-chain-to-a-release-candidate) and [freeze-and-review.md](freeze-and-review.md). Commit, tag and push remain "Ask first" in [AGENTS.md](../../AGENTS.md#boundaries). Moving bulky evidence out of `docs/` is an [open proposal](process.md#open-proposals).

## Further patterns

### B1. Failures before offered load

At least 20 documented stops happened before any load. Examples from 12 and 13 November: Docker build-context routing, a new certificate authority without Basic Constraints under the LibreSSL defaults of the M5 host, a missing proxy log directory. On 13 November came the nine build stops of A8. On 28 November: the host memory pin after the operating-system upgrade, two unset environment variables found after 18 seconds, a launcher whose quiet-host check matched its own command line, and the stage 10 and stage 31 stops of A6.

- **Cost.** Each stop stayed as failed evidence, and most needed a new human question (B2).
- **Rule now.** The no-load preflight in step 5 of [the chain to a release candidate](process.md#the-chain-to-a-release-candidate) and the invocation requirements in [pipeline.md](pipeline.md). `verify-pro --preflight`, which the launcher runs before every start, is implemented in the working tree and takes effect with freeze v8 ([pipeline.md](pipeline.md#preflight)).

### B2. Single-use approvals consumed without load

Three approvals for "exactly one" run were used up by runs that offered no load: the first rc12 witness on 12 November (zero offers), the single host observation on 28 November (18 seconds, unset variables), and the single complete start on 28 November (0.9 seconds, stage 10).

- **Cost.** A new proposal and a new question each time.
- **Rule now.** An approval for a run is worded so that it is used only when offered load starts: ["How to ask"](process.md#how-to-ask) and "Decisions" in [AGENTS.md](../archive/2026-12-05-AGENTS.md#pro-qualification).

### B3. A hand-maintained table of image bindings

`retainedWorkerArtifacts` in `tests/pro/control-v6-shared-history.ts` maps worker artifacts named in the control history to the images that ran them. Images that had run under load were missing from it three times: four bindings and then one binding on 31 October, and one binding on 28 November. Nothing checks the table when an image is built or used.

- **Cost.** Three complete starts stopped at history validation, after 28, 28 and 30 passed stages.
- **Rule now.** [Open proposal](process.md#open-proposals): a contract test that fails when the history names an artifact without a binding. Until then the rehearsal step (A6) is what finds a missing entry.

### B4. Exact-equality host guards

Identity guards compared values the operating system may change: file change time (stage 10 and stage 30 guards, 28 November), the microseconds of the kernel boot time (13 November; the second was unchanged), the exact memory size the Docker daemon reports (28 November, after the upgrade), and the default certificate extensions of the installed TLS library (12 November).

- **Cost.** A false stop each time. On 28 November the memory pin and the change-time guards were each corrected twice.
- **Rule now.** Host pins and their provenance are described in [host.md](host.md); changing a pin is a reserved decision under "Definitions" in [process.md](process.md#what-always-needs-a-named-human-answer). The working tree removes change-time from every file-identity check, effective from freeze v8 ([stands.md](stands.md#locks-and-guard-files)).

### B5. Producers and consumers drifting apart behind synthetic fixtures

The final receipt collector rejected records its own producer writes (A6). The corrected memory pin was also validated by the image-manifest parser, a second consumer that the first correction missed. Audits and reviews on 13 November found the CI contract test, the runner metadata and the release review paths in `scripts/qualification/plan.mjs` still naming rc11. Reviews that inherited coverage for unchanged files had missed the collector defect.

- **Cost.** One blocked review on 28 November, and a defect that would otherwise have surfaced at stage 69 after both 7,200-second soaks.
- **Rule now.** The rehearsal step runs changed stages on real data (A6), and "A fixture never stands in for a real database, browser or provider" in [AGENTS.md](../../AGENTS.md#working-method). A contract test built from a retained real record of each producer is an [open proposal](process.md#open-proposals).

### B6. Diagnostics and reruns without new information

On 13 November a diagnostic sent 10,000 requests before a capability check showed that the browser build exposes no network trace categories. Stage 37 failed once on 28 November and was then rerun once that day and five times on 29 November, passing each time with no cause identified. The status record of 12 November closes with "speculative tuning and identical load loops stop".

- **Cost.** Machine hours and evidence directories that answered no question.
- **Rule now.** The four lines written before any diagnostic or rerun, and "an identical rerun without new information is not evidence": steps 4 and 6 of ["When a run fails"](process.md#when-a-run-fails), and [the development workflow](../development-workflow.md).

### B7. Supervisors approached by a growing history

In early November the supervisor of one lookup-settlement case was raised from 60 to 180 seconds, after two history audits took 34.1 and 32.6 seconds, and two native audit wrappers were raised from 120 to 180 seconds. On 28 November the audits took 85, 81 and 59 seconds against 180; the control history held 196 generations and 2,501,445 operations, and the review noted that a further complete run "may not fit the unchanged supervisors".

- **Cost.** Two definitions changed under pressure, each by a separate human decision, and a risk that is still open.
- **Rule now.** A supervisor is a definition, changed only by a named human answer ([process.md](process.md#what-always-needs-a-named-human-answer)). No tool yet reports a stage's duration against its supervisor.

### B8. Human answers read too broadly

On 29 October the operator extended an overnight grant to a new set (rc7) and a setting experiment, and on 30 October it read "do not stop, continue, run all the tests to the end" (translated) as permission to create rc8. The automatic permission review then refused an rc7 diagnostic and the rc8 provisioning before either process was created. On 28 November it read "I am stepping away, start it yourself if needed" (translated) as authority to decide an open review finding and to start another review. The permission check refused, the reading was withdrawn, and the finding was recorded as "accepted by default and not by decision".

- **Cost.** Refused actions, withdrawn records, and one finding the human had not seen before a start.
- **Rule now.** ["How to read an answer"](process.md#how-to-read-an-answer): an answer covers what its words name, and a finding is never accepted by default.

### B9. Sessions and tools colliding

On 29 November the human stopped the third complete start after stage 50 because optimization work was under way in another chat, which could edit frozen files. Parallel analysis chats on 13 November left one table with an incorrect split. The operator's own desktop application was the virtual machine's main CPU competitor (A1), and a launcher refused to start because its check matched its own command line. An editor was terminated inside a warm-up at the human's request, and opening a run's verification directory in Finder would have failed the final collector.

- **Cost.** One stopped start after 50 passed stages, and review receipts that a change to a frozen file in the other chat makes void.
- **Rule now.** ["One operator at a time"](process.md#one-operator-at-a-time), the two checks under "Before any work" in [AGENTS.md](../../AGENTS.md#before-any-work), and the host condition in [host.md](host.md).

### B10. Documents drifting from reality

Besides the contradictions of A5, the hand-off document still addressed "a new Codex chat" after the operator had changed, the workflow document still assumed no Git after the first commit, and the status document had 43 headings that begin "Latest checkpoint". The driver was the same as in A5: status documents were frozen members, and checkpoints were appended.

- **Cost.** A reader could not tell the current state from any one document.
- **Rule now.** One current-state file, rewritten in place, and one home per fact: ["Records"](process.md#records).

### B11. Evidence and record volume

The 2,522 evidence directories of 34 days include more than 380 created on 27 October alone. The workplan grew to 205 KB in paragraphs of more than a thousand characters on average, and one line of the rules file reached 4,702 characters.

- **Cost.** Records too large to load when needed, and 6.2 GB under `docs/`.
- **Rule now.** An evidence directory only for an approved campaign, release, incident or recovery, and no narrative journal: ["Records"](process.md#records). Moving bulky evidence to an indexed store is an [open proposal](process.md#open-proposals).

### B12. Single points where one stage voids hours of work

The pipeline has no resume, so a failure at any stage discards every passed stage of that start. Stage 37 is bound to a deadline and failed one of seven scoped attempts. Bursts of system services inside measured windows shifted comparison results on 28 November. The stage-69 collector runs only after both soaks, receipts become void on any source change, and the legacy database cluster that stage 8 starts was left running after each failed start.

- **Cost.** Each complete start occupies the host for eight to nine hours with other applications closed.
- **Rule now.** Running each timing-bound stage several times before a start: step 5 of [the chain to a release candidate](process.md#the-chain-to-a-release-candidate). Stage-level resume and recording the failing stage in the outcome are [open proposals](process.md#open-proposals).

### B13. Turns spent waiting

On 13 November three consecutive agent turns audited the same unanswered question about the build approval, and more turns waited on the time extension; the workplan holds 17 statements of that kind.

- **Cost.** Session time and record volume with no progress.
- **Rule now.** Ask once with options and a recommendation, then continue independent authorized work: the last point of ["How to ask"](process.md#how-to-ask).

### B14. Operator state that did not survive

On 28 November the host was found on battery with a one-minute idle sleep, and the Colima profile had been stopped since an unclean database stop on 22 November. Power was missing before one armed start. An unannounced reboot at 15:32 local time cleared the scratch directory that held the launcher, which then had to be recreated.

- **Cost.** Delays before starts, and a launcher recreated by hand.
- **Rule now.** Power and virtual-machine clock state are checked at every launch; boot identity is not checked yet. The launcher now lives in `scripts/qualification/launch-qualification.mjs` and checks power and the clock before every start; it takes effect with freeze v8 ([host.md](host.md#the-launcher)).

### B15. System-wide side effects of tooling

During the browser build on 13 November a toolchain export also registered a component with the operating system, which had to be removed under guard. On 28 November a scheduling promotion applied to the virtual-machine process had no measurable effect and stayed on that process until its next start.

- **Cost.** Recovery work under guard, and a host setting that outlived its experiment.
- **Rule now.** Installing tools, downloading components and changing system settings need a named human answer: "The human's machine" in [process.md](process.md#what-always-needs-a-named-human-answer) and "Ask first" in [AGENTS.md](../../AGENTS.md#boundaries).

## Metrics

| Metric                                         | Value                                                                                                                                                                                                   |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Qualification sets                             | 15 allowlisted: `component` and 14 dated candidates created from 26 October to 12 November. 13 carry recorded debt of 286 PostgreSQL and 132 provider units in total.                                   |
| Evidence directories                           | 2,522 under `docs/evidence/pro/`, 6.2 GB under `docs/evidence/`. None dated 6 to 9 November or 14 to 27 November.                                                                                       |
| 600-second witness runs                        | 173 control-witness directories from 29 October to 12 November. At least 24 documented 600-second outcomes, 3 of them clean passes (2, 11 and 12 November).                                             |
| Freezes and independent reviews                | rc12 final candidate: 7 freezes and 6 reviews (v1 blocked, v2 clean, v3 blocked, v4 clean, v5 clean with a decision request, v6 not reviewed, v7 clean). About 23 bindings.                             |
| Complete starts                                | 23 documented. None passed stage 60; the best reached 59 of 69. On rc12: stage 10 and stage 31 on 28 November, then stopped by the human after stage 50 on 29 November.                                 |
| Human approvals                                | At least 45 grant answers and 3 control messages: 23 before the move to the M5 host, 7 on 12 and 13 November including one duplicate, 16 on 28 and 29 November. At least 4 refusals by the tool itself. |
| Days on the latency tail before the host check | 32 calendar days, 27 October to 28 November; about 15 paused; 14 with evidence. CPU overlap with the operator's application was first noted on day 5.                                                   |
| Write-ahead-log and commit experiments         | 9 on PostgreSQL settings between 29 October and 11 November, plus one code-level shared-commit path that was rejected.                                                                                  |
