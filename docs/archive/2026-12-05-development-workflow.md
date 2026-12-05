# PQE development workflow

This page is the canonical cadence of module work in PQE: how a change is agreed, implemented, checked, tested, stabilized and closed, and what to do after a failure. Read it before you plan a module, choose a testing mode or handle a failed run. It sets the order of work; it never changes a requirement, a gate or a decision boundary.

A module is one agreed outcome with its acceptance scenarios, from a one-line fix to a feature of a bounded context. The rules below are conventions kept by review; where a tool enforces one, the tool is named.

## What this page owns

| Question                                                              | Owner                                                                                                                                                                            |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Order of phases, static checks, testing modes, reruns, closure        | this page                                                                                                                                                                        |
| Invariants, and what is free, needs the human's word or is never done | [AGENTS.md](../AGENTS.md)                                                                                                                                                        |
| Required behaviour and release gates                                  | [the specification](Progressive-Query-Engine-Production-Design.md), [the implementation plan](PQE-PRO-Implementation-Plan.md), [the acceptance matrix](PRO-Acceptance-Matrix.md) |
| Decision rules, records and the chain to a release candidate          | [the qualification process](qualification/process.md)                                                                                                                            |
| Code shape, toolchain and commands                                    | [development quality](development-quality.md)                                                                                                                                    |
| What each test suite proves, needs and locks                          | [the suite reference](engineering/testing.md)                                                                                                                                    |
| Where the code of a concern lives                                     | [the context map](domains/README.md)                                                                                                                                             |

## The cycle

1. **Agree** the outcome, acceptance scenarios, exclusions and phases.
2. **Implement** every phase, with the static checks at each phase boundary.
3. **Select** one testing mode for the module: Fast, Long or All.
4. **Author** the agreed tests, then **execute** them in dependency order.
5. **Stabilize**: repair, rerun what failed or was affected, and finish with one final regression.
6. **Close** the module within its verified scope and report.

A release candidate adds a freeze, a review, a rehearsal and one complete run on top of this cycle. Those steps are in [the chain to a release candidate](qualification/process.md#the-chain-to-a-release-candidate).

## Agree before editing

- Agree the module outcome, a finite list of acceptance scenarios, exclusions, affected contracts, dependencies, owned paths, the Definition of Done and the ordered phases.
- Scale the plan to the change. For a small task a few sentences in the working plan are enough. The working plan is the plan agreed with the human for the current task, kept wherever the session keeps its plan.
- Keep one phase active. A phase delivers a meaningful result; one file, one provider or one command is not a phase.
- Finish a runnable, reviewable vertical slice before widening the framework.
- Acceptance scenarios define the required behaviour before implementation. Note likely coverage needs in the plan, and choose the concrete test scope after implementation shows the actual change.
- Scale the test scope to the changed behaviour and to the consequences of failure. Do not turn a small task into a new qualification programme.

### Load context just in time

- Start with the smallest owning implementation, its contract and its consumers; [the context map](domains/README.md) says where they are. Expand only when a real dependency or an observed failure crosses another boundary.
- Search for exact headings and symbols instead of reading whole documents. Do not preload policy trees, evidence archives, other chats or every linked skill. Secrets and the contents of `.runtime/` are not read at all.
- Reading existing tests is allowed during implementation. Writing or running them belongs to a later stage.
- Print selected facts, not whole manifests or logs, and never print private configuration.

### Git

- The checkout is a Git repository. Inspect `git status` and `git diff` for the owned paths to review a change, and do not invent commit references.
- Commit, tag and push only on the human's word. A freeze includes its own local commit and annotated tag, as [the chain to a release candidate](qualification/process.md#the-chain-to-a-release-candidate) defines. Nothing else is implied by a freeze, and a push is always asked for separately.
- Preserve unrelated changes and files owned by others. [AGENTS.md](../AGENTS.md) names the Git commands that are never run.

## Stages and what one decision covers

Implementation, test authoring, test execution and final regression are distinct stages. Keep them separate in execution even when one decision covers several.

- A request to implement, fix or finish something covers implementation and its static checks. Alone it does not start a new test scope, a new target or a wider campaign. A coverage requirement in a specification and a checklist in a skill describe obligations; neither starts a stage.
- After implementation and its static checks, propose once: the applicable mode, the finite scenarios, the exclusions, the commands, the prerequisites and the exact environments. Do not delay implementation in order to select tests.
- The human's choice of a mode in answer to that proposal covers test authoring, execution and the final module regression for that scope, one after the other, unless the human limits it to one stage. Do not ask again per file, command, necessary in-scope repair or affected rerun.
- A detailed plan the human approved gives the same cover for the tests it names. Do not ask for a mode again for work it already covers.
- If the human postpones the choice, testing stays pending and nothing starts. Honour any narrower earlier answer.
- New scenarios outside the scope, new targets and broader or more destructive operations need their own answer. Existing targets, reservations and failed campaigns stay preserved.

Nothing on this page opens an action that needs a named human answer. The closed list of such actions is in [What always needs a named human answer](qualification/process.md#what-always-needs-a-named-human-answer), next to [what the operator decides alone](qualification/process.md#what-the-operator-decides-alone) and [how to read an answer](qualification/process.md#how-to-read-an-answer).

An explicit pause suspends the goal, delegated review and background qualification. Preserve files, evidence, reservations and guarded clusters. Stop the active work you own safely, and do not claim a cleanup you cannot prove. A separate documentation-only request during the pause permits that work only. Resume goal work when the human says so in words.

## Implementation phases

Use the phases that apply; a small task omits the rest.

1. Define domain behaviour, state and resource invariants, persistence and contract changes. Prepare schema and bootstrap changes without applying them: applying a migration needs the human's answer.
2. Complete the domain and application behaviour, ports, server adapters and installation or composition.
3. Settle the public schemas, protocol and package exports before the consumers that depend on them. Generate derived artifacts from their owning source; never hand-edit declarations, bundles or generated clients.
4. Complete the affected browser, React and reference behaviour, including ownership, cancellation, server-side rendering, hydration, and loading and error states.
5. Run the end-of-phase static checks. Report implementation status, static results and known limitations. Say "Implementation complete; tests have not been authored or run for this change" only when that is true, and do not imply verification or operational readiness.

During implementation:

- Implement every phase before writing or running tests. Do not write or modify tests, fixtures, mocks or test infrastructure. Preserve existing tests and assertions.
- Do not interleave implementation with test execution, browser sessions, performance, soak, ordinary builds, package or image work, or per-file verification loops.
- Generation is part of implementation only when the next phase really depends on it. Inspect what the generator runs first: permission to generate does not cover embedded tests or unrelated builds.
- Follow the existing test discovery and file conventions. Avoid new runners, speculative abstractions, mechanical wrappers and unrelated folder moves. Code shape is in [development quality](development-quality.md); layering is in [the context map](domains/README.md).

## End-of-phase static checks

Static checks are implementation work. They are mandatory for a code change whatever testing mode follows, including Long, and they do not replace behaviour tests.

Write the whole code phase first. Then, in this order:

1. Format only the files the phase owns: `node_modules/.bin/prettier --write <paths>`.
2. Lint those paths with zero warnings: `node_modules/.bin/eslint --max-warnings 0 <paths>`.
3. Run `npm run typecheck`. It checks all four TypeScript programs (server, browser, e2e and qualification); keep all four.
4. Review every changed hunk for readable structure, contracts, security and unintended scope. A clean formatter run does not replace reading the diff.

- Use the direct forms above. `npm run lint` and `npm run format` act on the whole repository even when given a path, and files the task does not own are never mass-formatted or mass-fixed.
- Batch related corrections and rerun only the checks that failed or were invalidated. Reuse still-valid static results when testing begins; a mode selection is no reason to repeat them.
- When a failure is proved unrelated to the change, report "implementation complete; static check blocked" with its exact cause and its effect on dependent work. Continue only the agreed phases that do not depend on it. A failure in a different file is not proof that it is unrelated. Leave the check unresolved, and do not repair unrelated code on your own.

### Documentation-only work

A documentation-only change needs a content review, a scoped diff review, a check of the affected links, and `node_modules/.bin/prettier --check` on the changed files. It needs no type check, build, test run, browser or database operation; `npm run check:spec` compiles and runs tests, so it is not a documentation check.

Two limits apply. Some documents are frozen source, so editing them creates a different candidate: [AGENTS.md](../AGENTS.md) lists them, and such edits are batched as [the chain to a release candidate](qualification/process.md#the-chain-to-a-release-candidate) describes. Scripts and tests pin several document paths and headings: read [the documentation index](README.md) before moving, renaming or restructuring a document.

## Two testing categories

Module tests fall into exactly two categories. The static checks above are tracked separately from this choice.

| Category | Scope                                                                                                                                                                                                                                                                                                                                                                                          |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fast     | Small, local, deterministic checks without real databases, external services, a full browser or long waits: domain rules; schema, serialization and protocol contracts; atomic publication; admission and resource state transitions; browser store and React ownership checks, and controlled server-side rendering checks that the existing local runner supports.                           |
| Long     | Checks that need real dependencies, managed service or application processes, a browser, an artifact or runtime matrix, or sustained traffic: guarded PostgreSQL and TLS, real HTTP settlement, tenant isolation, durable coordination, concurrency and fault cleanup, proxy, browser and hydration journeys, packed consumers, declarations and browser isolation, images, performance, soak. |

Classify by the actual setup and boundary, not by a file name, an imported adapter, a command name or elapsed time. A short test against a real database is Long. An in-memory double of an adapter does not prove native behaviour, and a fixture never stands in for a real database, browser or provider. Keep Fast selections small, and do not call an unmeasured aggregate fast only because it uses `node:test`.

## Testing modes and selection

| Mode | Agreed module scope                                                                                                                                                                        |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Fast | Author and run only the applicable agreed Fast tests. Do not author or run Long tests.                                                                                                     |
| Long | Author and run only the selected applicable Long tests. Do not add a new Fast suite automatically. Identify mandatory prerequisites and obtain any missing answer before dependent checks. |
| All  | Author the agreed Fast and Long tests, then run Fast before Long, respecting prerequisites.                                                                                                |

- All means the whole agreed module set. It does not mean every test in the project, every supported version or every qualification campaign. Exclude an irrelevant check with a short reason.
- A mode never waives the static checks, a safety guard, a prerequisite or a release gate. If a prerequisite is missing, say so before the dependent execution; do not widen the scope silently or bypass it.
- Offer only relevant, finite scenarios, and say that the selection covers authoring, execution and the final module regression. For example, a group-publication module might offer Fast checks for invalid-batch atomicity and terminal state transitions, and Long checks for initial publication before a blocked group and for disconnect cleanup through the proxy.
- A Fast-only choice cannot establish physical PostgreSQL cancellation, real tenant isolation or proxy and browser behaviour. When the module's acceptance needs them, report them as pending. Do not substitute fixtures, claim full module closure or start Long checks without an answer. Propose newly found needs outside the scope separately.

Keep one compact record in the working plan, or in the handoff message when there is no plan. An approved plan that already holds the same facts need not be rewritten into this form, and no permanent tracker or per-action report is created for a mode selection.

```text
Module: <outcome and boundaries>
Implementation: <in progress / complete / static check blocked>
Mode: <pending selection / Fast / Long / All>
Scenarios: <finite agreed list, including final regression>
Excluded or pending requirements: <material omissions>
Commands and environment: <selected commands, exact targets and prerequisites>
Test authoring: <not authorized / authorized / complete>
Execution: <not authorized / authorized / running / complete>
Result: <not run / passed / failed / blocked; evidence still valid>
```

## Test design and execution order

- Author the complete agreed test scope before executing it.
- Test meaningful behaviour, invariants and failure boundaries, at the real boundary when the scenario needs one. Use injectable clocks and ordering latches; a random sleep proves nothing about ordering.
- Do not chase a coverage percentage, mirror trivial implementation details, repeat unit combinations in the browser, or add large snapshots or source-text assertions without a specific contract. Do not create large frozen copies or rerun unrelated gates to manufacture a failure from before the fix.
- Run in dependency order: local behaviour and contracts before the real integrations that depend on them; adapter, coordination and package prerequisites before proxy and browser checks; performance and soak only after their functional and artifact prerequisites pass.
- Skip only stages that do not apply or were not selected, and keep unmet requirements explicit. Do not add faults, version matrices, package or image builds, comparisons of the delivery modes (ordinary JSON, progressive NDJSON, root plus enrichment) or soaks to every module. They stay mandatory where the release contract requires them.
- Stop widening verification once the relevant checks pass, unless a new change or an unresolved failure requires more.

Choose one orchestrator for a stage, and inspect a command and its prerequisites before running it. Do not add an aggregate after its components already ran, or the reverse. In `package.json`, `npm run check` already runs lint, the format check, the type check and the architecture check; `npm run pack:private` already runs the build; `npm run test:consumers` already runs `pack:private`. `npm test` runs every `tests/*.test.ts` file and is not a mode selector: run `node --test tests/<name>.test.ts` when the agreed set is smaller. `node tests/pro/run.mjs <suite>` owns one guarded native suite with its target, run lock and cleanup; keep those controls. `npm run verify:pro` owns the complete qualification plan, so its prerequisite chain is not reproduced before it. Build packages and images only when an agreed package-consumer, artifact-specific or release stage requires them. The commands are described in [development quality](development-quality.md) and the suites in [the suite reference](engineering/testing.md).

Before a Long stage:

- Use the pinned runners and the cached dependencies. Do not install a runner or a DOM environment for a small module; report the missing support and propose a minimal alternative. This workflow brings no new runner, dependency, database profile or automatic reset.
- Inspect setup and teardown, imports, child processes, listeners and every primary and derived database target, including those of transitive commands. A command name or a loopback address does not make a target allowed; [the security rules](engineering/security.md) say which targets are.
- A performance or soak proposal fixes its workloads, duration, run count and success criteria in advance. A database or fault stage names its guarded preparation and cleanup.

<a id="failures-diagnostics-and-reruns"></a>

## Failures, diagnostics and reruns

**Stop and preserve.** Stop offering new load as soon as an unexpected outcome or another irreversible acceptance failure is observed. Preserve every completed attempt and window, and the first failure, with their exact source, artifact and environment bindings. Join accepted work, required safety observers and cleanup under their original deadlines. Stopping the generator never proves cancellation or settlement, and a successful cleanup does not make the failed workload pass. Expected cancellation and declared stress overload are not unexpected failures.

**Repair and continue.** Inspect the failures and batch related in-scope repairs. Rerun the failed and the actually affected cases, then continue the remaining scenarios through their existing scoped runners, with one checkpoint in the working plan that names the completed scenarios and the next failed or pending one. Do not repeat the whole phase, the whole project or the complete release pipeline after each fix or at each boundary. Reuse a passed result only while its relevant inputs are unchanged, and name the change to code, dependency, contract, environment or artifact that invalidates an earlier one. Keep older successful checks with their original bindings. A development continuation does not certify a changed candidate and does not replay an interrupted execution.

**Measure the environment before tuning the product, and write the note first.** Both rules are defined in [When a run fails](qualification/process.md#when-a-run-fails) and apply to module work as well. For a timing, latency or CPU failure, check the environment before forming a product hypothesis, and change a setting only when a measurement points at it. Before any diagnostic or rerun, write the four-line note (question, new observable, instrument check, decision per outcome). In addition:

- Use the least expensive faithful reproduction that is allowed. A real source or cancellation problem needs evidence from the real source, and a problem specific to an artifact needs that artifact; a fixture replaces neither.
- Build new instrumentation or full images only when the question requires them. Do not create a diagnostic framework or rebuild every role for each investigation.
- A diagnostic that turns into long work or into building third-party software is a [side task](qualification/process.md#side-tasks).

**No identical reruns.** Before a rerun, name the changed input or the new question and the new evidence you expect. Stop identical runs that teach nothing and investigate the cause. Whether a repeat needs a new human decision is settled by [the list of actions that need a named answer](qualification/process.md#what-always-needs-a-named-human-answer), not by this page.

**Never clear a gate by weakening it.** Do not relax a deadline, threshold, source bound, tenant check, assertion, schema or safety guard, do not replace a proxy or browser test with something weaker, and do not reclassify an unexpected result. Fix the actual boundary or report the limitation.

**Final regression.** Establish one successful regression over the complete agreed module set on the stabilized implementation. A complete successful run on the final code, dependencies, contracts, environment and artifacts counts when no relevant input changed afterwards; do not repeat it only to label it final. A failure permits in-scope repairs and narrow reruns, followed by the complete module set again. Honour a gate that explicitly requires a distinct repeat. The regression stays within its agreed scope, starts no project-wide audit and no new scenarios, and does not replace the release qualification.

**Interrupted soaks.** An interrupted soak is failed evidence. Its required uninterrupted duration starts again for the final candidate; earlier intervals are never stitched together, and no workload, threshold or resource requirement is reduced.

## Final candidate

- After the planned modules are complete and every agreed scenario has passed on the stabilized implementation, one candidate is frozen: its source, dependencies, compiled, package and image identities, workloads, physical-server allocations and acceptance thresholds, all unchanged.
- The final candidate must pass every required gate of the complete qualification, run once from the beginning, including the independent review of the exact frozen bytes and both uninterrupted two-hour soaks, one on PostgreSQL 17 and one on PostgreSQL 18. `validateFinalGates` in `scripts/qualification/plan.mjs` rejects a soak gate with fewer than 7,200 active seconds, an interruption or forced garbage collection during active traffic.
- A testing mode of a module neither removes these gates nor starts them after every fix.
- A correction to frozen source needs a successor freeze and the affected checks. It invalidates the affected evidence. Earlier results keep their original bindings as history or as explicitly reusable component evidence, and are never relabelled as final acceptance.
- If the complete run fails, return to the repair loop above before another attempt. Every failed campaign is preserved with its raw failures and bindings.

The steps, the freeze with its commit and tag, the review and the rehearsal are in [the chain to a release candidate](qualification/process.md#the-chain-to-a-release-candidate); the terms are in [the qualification vocabulary](qualification/README.md#vocabulary).

## Shared execution and measurement intervals

- Parallelize only explicitly delegated, independent work inside the active phase. Give each part disjoint paths, keep one shared contract direction and one integration owner, and integrate before the phase closes. Starting another agent needs the human's answer.
- Do not let several chats launch the same verification or build the same prerequisites. One owner runs native, database and fault qualification serially under the existing guards; see [One operator at a time](qualification/process.md#one-operator-at-a-time).
- Before a local campaign, the operator frees disk and memory within [what the operator decides alone](qualification/process.md#what-the-operator-decides-alone): close verified PQE-owned helpers left by finished runs through their normal shutdown path, and remove unused, reproducible download and build caches after checking their scope and that no active process uses them. Preserve active work, database state, debt, frozen artifacts and evidence. Then measure free disk space and host memory again against the original readiness gates.
- During a performance or soak interval, other tests, builds, package and image work, source changes, reviews and heavy host I/O stay stopped, and [the host condition](qualification/host.md) holds. Required safety observers and the original cleanup ownership continue. Do not shorten an uninterrupted run or force garbage collection during active traffic.

## Evidence, documentation and closure

**Scratch.** Keep routine scratch inputs and outputs in one uniquely named temporary directory of the operating system. Keep the smallest set you need and remove your own unreferenced scratch files after summarizing. Do not create temporary directories in the repository, full source copies, new helpers, per-command receipts, evidence directories or repeated status reports for routine edits and static checks.

**Evidence.** Persist evidence only when an approved release, campaign, audit, incident, meaningful handoff or recovery requires it, in its existing routed location, consolidated. Which record holds which fact, and when a new evidence directory may be created, is in [Records](qualification/process.md#records).

**Safety records.** Run manifests, target ownership records, authority journals, operation intents, fencing proofs and receipts, restore watchdogs, cancellation-debt records, retained reservations, failed campaigns and referenced frozen evidence are safety records. Preserve all of them. Nothing in this workflow permits deleting, resetting, migrating or rewriting data, logs, profiles, volumes, snapshots, journals or evidence, whether to save space or for any other reason. A retired stand is removed only by the path in [the stand rules](qualification/process.md#stands).

- **Progress.** Keep intermediate progress in the working plan and in concise messages. For qualification work the current state has its own record, as [Records](qualification/process.md#records) defines.
- **Closure.** At the closure of a whole module, write one concise status and reconcile the affected specification, design document and runbook once, in English, in their existing locations. Record the actual behaviour, the durable decisions, the exact verification, the remaining boundaries and the continuation point. Do not reconcile after every phase, fix or command.
- **Open requirements.** Keep unmet acceptance requirements and unfinished production gates open and explicit in [the implementation status](implementation-status.md). That file and the specification are frozen source, so the limits under "Documentation-only work" apply.
- **No extra documents.** A small fix or an instructions-only change needs no new design document. Do not reopen a closed module for optional polish without a concrete defect, a changed contract or dependency, invalidated evidence or an explicit change of scope.
- **Status words.** Keep `implementation complete`, `verification pending`, `module closed`, `RC certified` and `deployed` distinct. Authored tests, executed tests, fixture and mock results, failed runs, and component, native, browser and proxy, performance and production evidence each prove different things; never report one as another.
- **Report.** Report what changed and why, the selected mode or approved scope, the tests actually authored and executed with counts, the static results, the outcomes, the material exclusions, the unmet acceptance requirements, the concrete blockers, and what did not run and why. Record commands, environment and sample counts in English.
- **No overstatement.** Do not present authored tests as executed, skipped checks as passed, implementation as verification or a preflight as a full run. Say whether offered traffic and both soaks actually started.
- **Outside closure.** Publishing, deployment and licensing are never part of closing a module; each needs the human's word.
