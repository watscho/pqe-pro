# PQE development workflow

This is the canonical delivery cycle for PQE's TypeScript modular monolith, explicit ports, public schemas, compiled package and reference runtimes. The normal module cycle is: agree outcome and acceptance scenarios → implement → complete mandatory static checks → select testing → author agreed tests → execute authorized checks → report and close within the verified scope.

[AGENTS.md](../AGENTS.md) owns project scope and safety. The [production specification](Progressive-Query-Engine-Production-Design.md), [approved PRO plan](PQE-PRO-Implementation-Plan.md) and [acceptance matrix](PRO-Acceptance-Matrix.md) own required behavior and release acceptance. This workflow changes cadence, not those requirements or existing authorization boundaries.

## Scope and context before work

Agree the module outcome, finite acceptance scenarios, exclusions, affected contracts, dependencies, owned paths, Definition of Done and ordered phases. For a small task, a few sentences in the working plan are enough; do not create a separate large plan. Keep one phase active. Each phase must produce a meaningful result; a file, provider or command is not a phase by itself.

Acceptance scenarios define the required behavior before implementation. Note likely coverage needs in the working plan, but normally select the concrete test scope after implementation exposes the actual changes. Scale that scope to changed behavior and the consequences of failure; do not turn a small task into a new qualification program.

Inspect the smallest owning implementation and its consumers. Reading existing tests is allowed during implementation; writing or running them belongs to later stages. Use exact headings and bounded searches rather than recursively reading documentation, archived evidence, runtime directories or linked skills. Expand only when an actual dependency or observed failure crosses another boundary.

| Concern                                                  | Start with                                                                                            |
| -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Execution lifecycle, admission, scheduling and ownership | `src/execution/domain/`, the owning application use case and its ports                                |
| Public schemas, framing and generated declarations       | The owning schema, `src/protocol/`, `src/exports/` and the relevant specification/API section         |
| Identity, PostgreSQL, HTTP, coordination and fencing     | The affected adapter, its explicit application port and the exact target/operation guards             |
| Catalog or Work Items semantics                          | The owning `src/catalog/` or `src/work-items/` boundary and its registered contract                   |
| Browser, React and SSR                                   | `src/browser/`, `src/react/`, their public contracts and the affected reference composition           |
| Tooling, distribution and qualification                  | `package.json`, the selected script, `scripts/qualification/plan.mjs` and the applicable release gate |

Inspect actual Git state when a checkout is a Git repository. For the current project without Git metadata, use scoped content comparisons; do not initialize a repository or invent commit references. Preserve unrelated and peer-owned files.

## Authorization and pause

Implementation, test authoring, test execution and final regression are distinct stages. After implementation and its static checks, propose the applicable testing mode, finite scenarios, exclusions, commands, prerequisites and exact authorized environments unless they were already agreed. Do not delay implementation solely to select tests. A general request to implement, fix or finish a feature does not by itself authorize a new testing campaign. Coverage requirements and skill checklists describe obligations; they do not independently start a stage.

A user's mode selection in response to a concrete proposal explicitly covering test authoring, execution and final module regression authorizes those consecutive stages for that scope, unless the user limits the grant to one stage. Keep the stages separate in execution; do not request permission again per file, command, necessary in-scope repair or affected rerun. If the user postpones the choice, keep testing pending and do not start it. Honor any narrower existing authorization.

A detailed user-approved plan can also explicitly authorize consecutive stages. The existing complete PRO program already authorizes its specified test authoring, execution, fault/browser/package checks, performance, two-hour soaks and final qualification. Reuse that authorization rather than asking for a mode again. New scenarios outside that scope, new targets and broader or more destructive operations retain their own authorization requirements. Consult the current allowlist, explicit supersessions and exact manifest-bound grants in [AGENTS.md](../AGENTS.md#approved-pro-implementation-program); do not duplicate candidate-specific authorization summaries here or infer a new grant from historical records. Existing targets, reservations and failed campaigns remain preserved.

An explicit pause suspends the goal, delegated review and background qualification. Preserve files, evidence, reservations and guarded clusters; stop owned active work safely without claiming uncertain cleanup. A separate instructions-only request during the pause permits that documentation work, not resumption of implementation or tests. Resume goal work only after the human explicitly continues it.

## Implementation order

Use these phases when applicable, omitting only irrelevant phases for a small task:

1. Define domain behavior, state/resource invariants, persistence and contract changes. Prepare necessary schema/bootstrap changes without applying them outside an already authorized target and stage.
2. Complete all required domain/application behavior, ports, server adapters and installation/composition.
3. Settle the canonical public schemas, protocol and package exports before dependent consumers. Generate necessary derived artifacts from their owning source; never hand-edit declarations, bundles or generated clients.
4. Complete the affected browser/React/reference behavior, including ownership, cancellation, SSR/hydration and loading/error states.
5. Complete the applicable end-of-phase static checks. Report implementation status, static results and known limitations. Say `Implementation complete; tests have not been authored or run for this change` only when factually true; do not imply verification or operational readiness.
6. Select testing if it is not already authorized. Author the complete agreed test scope, then execute its authorized stages in dependency order.
7. Establish one agreed final module regression after stabilization using the reuse rules below. Freeze and qualify the release candidate when the complete program reaches that stage.
8. Close the module only within its verified scope and reconcile its existing technical documentation once in English. Keep unmet acceptance requirements open.

Do not write or modify tests, fixtures, mocks or test infrastructure during implementation, or interleave it with test execution, browser sessions, performance, soak, ordinary builds or repeated verification. Preserve existing tests and assertions. Necessary generation is part of implementation only when it is a real dependency of the next phase. Inspect its transitive behavior first; generation permission does not silently authorize embedded tests or unrelated builds.

Keep domain rules inward and composition thin. Separate substantial schemas, mappings, types, hooks and integration responsibilities into focused owned files. Keep a runtime boundary schema with its inferred type when that protects one contract. Apply existing test discovery and file conventions; avoid new runners, speculative abstractions, mechanical wrappers and unrelated folder migrations.

## End-of-phase static checks

Static checks are mandatory implementation work for code changes regardless of the later testing mode, including Long. They do not replace behavior tests. Reuse still-valid static results when testing begins; do not repeat them solely because a mode was selected.

Write the whole code phase before running its commands. Then:

1. Format only phase-owned files with the pinned local formatter.
2. Run scoped zero-warning lint on those paths.
3. Run the canonical `npm run typecheck`, retaining all four strict programs.
4. Inspect every changed hunk for readable structure, contracts, security and unintended scope.

Use braces, descriptive names, guard clauses and one blank line between independent setup, parsing, validation, early-return branches, side effects and final return. Do not copy cramped legacy formatting or reformat unrelated code. Formatter success does not replace visual diff review.

Batch related static corrections and rerun only failed or invalidated checks. When a failure is proved unrelated, report `implementation complete; static check blocked`, its exact cause and dependency impact. Continue only already agreed implementation phases that do not depend on it. A failure in a different file alone is not proof that it is unrelated. Keep the failed check unresolved and do not repair unrelated code automatically.

Documentation-only edits require content, scoped diff and affected-link review. They do not require application typechecks, builds, tests, browsers or database operations.

## Two testing categories

Use exactly two categories for selecting module tests. Mandatory implementation static checks are tracked separately from that choice.

| Category | PQE scope                                                                                                                                                                                                                                                                                                                                                                    |
| -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fast     | Small, local, deterministic checks without real databases, external services, a full browser or long waits: domain rules, schema/serialization/protocol contracts, atomic publication, admission/resource state transitions, browser store and React ownership or controlled SSR checks supported by the existing local runner.                                              |
| Long     | Checks requiring real dependencies, managed service/application processes, a browser, an artifact/runtime matrix or sustained traffic: guarded PostgreSQL/TLS, real HTTP settlement, tenant isolation, durable coordination, concurrency/fault cleanup, proxy/browser and hydration journeys, packed consumers/declarations/browser isolation, images, performance and soak. |

Classify by the actual setup and boundary, not a filename, imported adapter, command name or elapsed time alone. A short real-database test is Long; an in-memory adapter double does not prove native behavior. Keep Fast selections small and consider known command duration; do not call an unmeasured aggregate fast merely because it uses `node:test`.

## Testing modes and selection

| Mode | Agreed module scope                                                                                                                                                                                        |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Fast | Author and run only the applicable agreed Fast tests; do not author or run Long tests.                                                                                                                     |
| Long | Author and run only the selected applicable Long tests. Do not add a new Fast suite automatically; identify mandatory prerequisites and obtain any missing authorization before starting dependent checks. |
| All  | Author the agreed Fast and Long tests, then execute Fast before Long, respecting prerequisites.                                                                                                            |

All means the entire agreed module set, not every test in the project, every supported version or every qualification campaign. Exclude irrelevant checks with a short reason. The selected mode does not waive mandatory static checks, safety guards, prerequisites or release gates. If a prerequisite is missing, disclose it before dependent execution; do not silently broaden the scope or bypass it.

After implementation, offer only relevant finite scenarios and state that the selection covers authoring, execution and final module regression. For example, a group-publication module might propose Fast checks for invalid-batch atomicity and terminal state transitions, and Long checks for initial publication before a blocked group and disconnect cleanup through the proxy. State any meaningful exclusions, then ask for Fast, Long or All only if that choice remains open. Do not ask again when a prior explicit selection or the approved PRO plan already covers the work.

A Fast-only choice cannot establish physical PostgreSQL cancellation, real tenant isolation or proxy/browser behavior. Report those requirements as pending when they belong to the module's acceptance; do not substitute fixtures, claim full module closure or start Long checks without authorization. Propose newly discovered out-of-scope needs separately.

Keep one compact record in the existing working plan, or in the handoff message when no plan mechanism exists:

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

An existing approved plan need not be rewritten into this template; record or reference its equivalent scope and grants. Do not create a permanent tracker or per-action reports solely for mode selection.

## Test design, execution order and command ownership

Author the complete agreed test scope before executing it. Prefer meaningful behavior/invariant checks, real boundaries when required, injectable clocks and ordering latches. Do not chase a coverage percentage, mirror trivial implementation details, duplicate unit combinations in the browser or add large snapshots/source-text assertions without a specific contract. Do not create large frozen copies or rerun unrelated gates merely to manufacture a pre-fix failure.

Within the selected scope, run local behavior/contracts before dependent real integrations; settle adapter/coordination and package prerequisites before dependent proxy/browser checks; leave approved performance/soak stages until their functional and artifact prerequisites pass. Skip only inapplicable or unselected stages, keeping unmet requirements explicit. Do not automatically add faults, version matrices, package/image builds, B/C/D comparisons or soaks to every module. They remain mandatory where the existing PRO release contract requires them.

Choose one orchestrator for a stage. Inspect commands and their prerequisites before execution; do not add duplicate aggregate checks after their component commands already ran or vice versa.

| Existing command                 | Actual responsibility and reuse rule                                                                                                                                              |
| -------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                  | Aggregate lint, formatting check, all strict typechecks and inward dependency validation; use as the agreed verification aggregate, not another implementation loop               |
| `npm test`                       | Runs `tests/*.test.ts`; inspect actual included cases and use the existing runner's scoped selection when the agreed module set is smaller. It is not an automatic mode selector. |
| `npm run check:spec`             | Executes specification/parser tests; it is not a Markdown-only check                                                                                                              |
| `npm run build`                  | Compiles the library/declarations and browser artifacts; run when required by generation, artifact consumption or the verification stage                                          |
| `npm run pack:private`           | Already invokes the build before packing; do not prepend a duplicate build                                                                                                        |
| `npm run test:consumers`         | Already invokes private packing and its build; use it once, or use the inspected direct consumer script when validating an existing exact frozen tarball                          |
| `npm run verify:pro`             | Owns the complete isolated qualification plan; do not reproduce its entire prerequisite chain immediately before invoking it                                                      |
| `node tests/pro/run.mjs <suite>` | Owns guarded native suite execution and evidence; preserve the runner's target, mutex and cleanup controls                                                                        |

Use pinned existing runners and cached dependencies; do not install a runner or DOM environment for a small module. Report missing support and propose a minimal alternative. Inspect setup/teardown, imports, child processes, listeners and every primary/derived database target, including transitive commands. A command name or a loopback address is not target authorization. No new runner, dependency, database profile or automatic reset follows from this workflow. Performance/soak proposals must already fix workloads, duration, run count and success criteria; DB/fault stages must identify guarded preparation and cleanup.

## Failures, diagnostics and reruns

Stop offering new load as soon as an unexpected outcome or another irreversible acceptance failure is observed. Preserve every completed attempt/window and the first failure with the exact source, artifact and environment bindings. Join already accepted work, required safety observers and cleanup under their original deadlines; stopping the generator never proves cancellation or settlement. Expected cancellation and declared stress overload are not unexpected failures.

Use the existing run outcome, window journals and one working-plan checkpoint to retain completed scenarios and the next failed/pending scenario. During stabilization, fix the concrete failure, run failed and actually affected checks, and continue the remaining scenarios through their existing scoped runners. Do not restart the complete release pipeline after each fix. Reuse only evidence whose relevant inputs remain valid; retain older successful checks with their original bindings when a change invalidates their release applicability. A development continuation does not certify a changed candidate or replay an interrupted execution.

After all agreed scenarios have passed and the implementation has stabilized, freeze the final candidate and perform the complete required qualification from the beginning once. If it fails, return to the failed/affected-scenario repair loop before another final attempt. Preserve every failed campaign. An interrupted soak is failed evidence: restart its required uninterrupted duration for the final candidate, without stitching earlier intervals or reducing any workload, threshold or resource requirement.

Run the agreed initial scenario scope. Inspect failures, batch related in-scope repairs, rerun failed and genuinely affected cases, then continue remaining scenarios. Reuse still-valid passed results and identify exactly which code, dependency, contract, environment or artifact changes invalidate earlier evidence. Do not repeat the whole phase after every fix or at every boundary.

A diagnostic must name the question, the missing observable, the finite experiment and the decision its result will enable. Use the least expensive faithful authorized reproduction. A real source/cancellation problem requires real-source evidence; a fixture cannot replace it. An artifact-specific problem requires the relevant actual artifact. Build new instrumentation or full images only when necessary to answer that question; do not create a diagnostic framework or rebuild all roles for every investigation.

Before a rerun, identify the changed input or new question and the expected new evidence. Stop identical runs that teach nothing and investigate the cause. Never relax deadlines, thresholds, source bounds, tenant checks, assertions or safety guards, or reclassify an unexpected result to clear a gate. A successful cleanup does not make the failed workload pass.

Establish one successful final regression over the complete agreed module set on the stabilized implementation. A complete successful run on the final code, dependencies, contracts, environment and artifacts counts as that regression when no relevant inputs have changed; do not repeat it solely to label it final. A failure permits in-scope repairs and narrow reruns, followed by the complete final module set after stabilization. Honor an explicit gate that requires a distinct repeat. Final regression stays within its authorization and does not authorize an unrelated project-wide audit or new scenarios. Module regression does not replace the complete release qualification required by the PRO program.

## Final candidate and shared execution

Freeze source, dependencies, compiled/package/image identities, workloads, physical-server allocations and acceptance thresholds after the planned modules are complete. The final RC must pass every required gate for that declared candidate, including the unchanged PG17 and PG18 uninterrupted two-hour soaks and independent exact review required by the approved PRO program. Fast, Long or All for a module neither removes those gates nor starts them after every fix. Preserve raw failures and their actual bindings. A correction needs a successor freeze and affected checks; unchanged earlier results remain historical or explicitly reusable component evidence, never silently relabelled final acceptance.

Parallelize only explicitly delegated independent work inside the active phase. Assign disjoint paths, one shared contract direction and one integration owner; integrate before phase closure. Do not let multiple chats launch the same verification or build prerequisites independently. One owner runs native/database/fault qualification serially under existing guards.

Before a local qualification campaign, the operator owns disk and memory housekeeping. Close any verified PQE-owned helpers left by finished runs through their normal shutdown path. Remove unused, reproducible download and build caches after checking their scope and confirming that no active process uses them. Preserve active work, database state, historical debt, frozen artifacts and qualification evidence. Measure free disk space and host memory again before starting or retrying, using the original readiness gates.

During performance/soak intervals, other tests, builds, package/image work, source changes, reviews and heavy host I/O remain stopped. Other interactive host applications stay closed and the passive host observer stays attached, as the measurement host condition in [AGENTS.md](../AGENTS.md) requires. Required safety observers and original cleanup ownership continue. Do not shorten uninterrupted runs or force GC during active traffic. Report whether offered traffic and both soaks actually started.

## Evidence, documentation and closure

Use one uniquely named operating-system temporary directory for routine scratch files. Keep only the smallest required inputs/outputs and remove owned, unreferenced scratch files after summarizing. Do not accumulate repository-local temporary directories, full source copies, per-command receipts or repeated status reports for routine work.

Persist only evidence required by an authorized release, native/fault campaign, audit, incident, meaningful handoff or recovery. Reuse its routed directory and consolidate results. Required run manifests, target ownership, durable authority journals, operation intents, fencing receipts, restore watchdogs, cancellation-debt records, failed campaigns and referenced frozen evidence are safety artifacts; preserve them. Nothing here authorizes deleting existing data, logs, profiles, volumes, snapshots or evidence to save space.

Keep intermediate progress in the active working plan and concise messages. At whole-module closure, write one concise status and reconcile the affected specification/Design Doc/runbook once in English. Use existing document locations and record the actual behavior, durable decisions, exact verification, remaining boundaries and continuation point. A small fix or instructions-only change does not need a new product Design Doc. Do not reopen a closed module for optional polish without a concrete defect, changed contract/dependency, invalidated evidence or explicit scope change.

Keep `implementation complete`, `verification pending`, `module closed`, `RC certified` and `deployed` distinct. Failed, mocked, component, native, browser, performance and production evidence have different scopes. Report the selected mode or existing approved scope, tests actually authored and executed, static results, outcomes, material exclusions, unmet acceptance requirements and concrete blockers. Do not present authored tests as executed, skipped checks as passed or implementation as verification. Report whether performance and active soak traffic actually started, rather than treating a preflight as a full run. Publishing, deployment and licensing remain outside this program.
