# Documentation

Where each kind of knowledge lives. Coding agents start with [AGENTS.md](../AGENTS.md); people who use the packages with the [readme](../README.md), and people who change them with [the repository guide](repository.md).

## Specification and programme

| Document                                                                                       | Role                                                                                         |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| [Progressive-Query-Engine-Production-Design.md](Progressive-Query-Engine-Production-Design.md) | Canonical behaviour specification. `npm run check:spec` executes its appendices.             |
| [PQE-PRO-Implementation-Plan.md](PQE-PRO-Implementation-Plan.md)                               | Approved scope of the PRO programme.                                                         |
| [PRO-Acceptance-Matrix.md](PRO-Acceptance-Matrix.md)                                           | The 25 release gates, then a dated checkpoint journal.                                       |
| [PRO-Quality-Target.md](PRO-Quality-Target.md)                                                 | What "10/10" means for this programme.                                                       |
| [roadmap.md](roadmap.md)                                                                       | Release options, numbered tasks, estimates, dependencies and owner decisions.                |
| [implementation-status.md](implementation-status.md)                                           | Journal of dated implementation checkpoints. Search it; do not read it whole.                |
| [high-level-api.md](high-level-api.md)                                                         | Proposal for easier integration: the facade, its modes, the use cases and the order of work. |
| [adr/](adr/)                                                                                   | Architecture decision records.                                                               |

## Working on the code

| Document                                                                       | Role                                                                                   |
| ------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- |
| [repository.md](repository.md)                                                 | Setup, contents, static checks and the documentation site: the start for contributors. |
| [domains/](domains/README.md)                                                  | Bounded contexts, their language, model, invariants and ports.                         |
| [development-workflow.md](development-workflow.md)                             | How a change is agreed, made, checked and finished.                                    |
| [development-quality.md](development-quality.md)                               | Toolchain and code-quality rules.                                                      |
| [engineering/resource-ownership.md](engineering/resource-ownership.md)         | Ownership, bounds, cancellation and backpressure rules.                                |
| [engineering/security.md](engineering/security.md)                             | Identity, SQL, database targets, upstreams, secrets.                                   |
| [engineering/releasing.md](engineering/releasing.md)                           | Publishing the packages to npm.                                                        |
| [engineering/testing.md](engineering/testing.md)                               | What each test suite proves, needs and locks.                                          |
| [engineering/continuous-integration.md](engineering/continuous-integration.md) | The CI jobs, how to reproduce them, how to read a failure.                             |
| [engineering/commands.md](engineering/commands.md)                             | What every npm script runs, needs, locks and writes.                                   |
| [engineering/ui.md](engineering/ui.md)                                         | Browser comparison rules.                                                              |
| [memory-profiles.md](memory-profiles.md)                                       | Memory and processor time of each mode, measured.                                      |
| [performance-analysis.md](performance-analysis.md)                             | Where the time of a request goes, and the bottlenecks in order.                        |
| [soak-plan.md](soak-plan.md)                                                   | Predeclared gates of the local thirty-minute soak.                                     |

## Qualification and operations

| Document                                  | Role                                                                                                                   |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| [qualification/](qualification/README.md) | Current state and owner decisions; the parked PRO qualification (process, pipeline, host, stands, lessons) as history. |
| [operations/](operations/README.md)       | Runbooks and mechanism references.                                                                                     |
| [release/](release/)                      | Release mechanics: receipts, images, verification.                                                                     |
| [security/](security/)                    | Records of security reviews.                                                                                           |
| [performance/](performance/)              | Workload and acceptance definitions of the performance campaigns.                                                      |

## Records

| Location             | Content                                                                                                                                       |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `evidence/`          | Results of runs and reviews. Permanent: never edit, move or delete. Mostly ignored by git.                                                    |
| [archive/](archive/) | Superseded documents kept verbatim: the former `AGENTS.md`, completed plans and the [state history](archive/2026-12-23-state.md) up to 0.7.2. |
| `handoff/`           | The 27 November 2026 transfer bundle and its verifier. A fixed snapshot; do not regenerate.                                                   |

`.rgignore` keeps the records, the security reviews and the evidence logs under `operations/` and `performance/` out of `rg` searches. Name a directory to search it.

## Paths that must not change

Scripts and tests depend on these. Moving or renaming one breaks the pipeline, a test or a generated report.

- `README.md`, `NOTICE.md`, `Progressive-Query-Engine-Production-Design.md`: hashed by `sourceManifest()` in `scripts/qualification/plan.mjs`, which throws if one is missing. The specification's anchors are also checked by `scripts/check-spec.mjs`.
- `PQE-PRO-Implementation-Plan.md`, `PRO-Acceptance-Matrix.md`, `implementation-status.md`: no longer hashed, but many documents, generated reports and `AGENTS.md` link to them. `scripts/report-resilience.mjs` and `scripts/report-soak.mjs` write links to `implementation-status.md`.
- `development-quality.md`, `development-workflow.md`, `soak-plan.md`, `PRO-Quality-Target.md`, everything under `adr/`: linked from generated reports and from the specification. Keep the heading "Failures, diagnostics and reruns" in the workflow document.
- `engineering/testing.md#continuous-integration` and `development-quality.md#command-reference`: short sections kept because the CI workflow, the readme and older documents link to them.
- `operations/recovery.md`, `telemetry.md`, `drain-and-rollback.md`, `observability-qualification.md`, `reference-alert-adoption.md`: alert rules under `ops/observability*` link to ten of their headings, and tests check that those headings exist. See the [operations index](operations/README.md).
- `release/` must stay a real directory; `evidence/` and `handoff/` must stay where they are.

New Markdown is checked by `prettier --check` in `npm run check` unless `.prettierignore` or `.gitignore` excludes it; see [development-quality.md](development-quality.md).
