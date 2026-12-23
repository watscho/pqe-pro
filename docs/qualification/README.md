# PRO qualification

The programme is parked: the goal is now a reusable package verified in CI. [state.md](state.md) and [decisions.md](decisions.md) stay current; the other pages describe the qualification as it was and apply only if the owner resumes it.

The PRO programme qualifies the engine, its packages and its reference deployment as one release candidate on a reference host. These pages say how that work is decided, run and recorded.

Read in this order:

1. [state.md](state.md): where things stand now, in one short page. The only current-state document; its earlier text is in [the archive](../archive/2026-12-23-state.md).
2. [process.md](process.md): what the operator decides alone, what needs the human's word, and the chain to a release candidate.
3. [decisions.md](decisions.md): the log of human decisions.
4. [v9-plan.md](v9-plan.md): the active plan for the next freeze, drawn from [divergences-v8.md](divergences-v8.md).

Reference:

| Page                                         | Covers                                                                   |
| -------------------------------------------- | ------------------------------------------------------------------------ |
| [pipeline.md](pipeline.md)                   | the 69 stages, invocation, records, failure semantics, rehearsal         |
| [host.md](host.md)                           | the reference host, the measurement host condition and the launcher      |
| [stands.md](stands.md)                       | qualification sets, locks, capacity envelopes, debt, lifecycle           |
| [freeze-and-review.md](freeze-and-review.md) | source binding, freezes, review receipts, package and images             |
| [lessons.md](lessons.md)                     | what went wrong between 26 October and 29 November 2026, and the answers |

The gate definitions are in [the acceptance matrix](../PRO-Acceptance-Matrix.md) and the programme scope in [the implementation plan](../PQE-PRO-Implementation-Plan.md). Procedures are skills under `.claude/skills/`, listed in [AGENTS.md](../../AGENTS.md).

## Vocabulary

| Term              | Meaning                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| Qualification set | One allowlisted group of database profiles (PG17, PG18, control) with its own ports, volumes and ledgers. |
| Stand             | The physical containers and data of a set on a host.                                                      |
| Candidate         | A frozen source tree plus the package and images built from it.                                           |
| Freeze            | Recording the source binding of a candidate so that runs and reviews refer to exact bytes.                |
| Stage             | One step of the complete pipeline in `scripts/qualification/plan.mjs`.                                    |
| Scoped run        | One stage run on its own; useful for stabilization, never release evidence.                               |
| Receipt           | A validated record (review, final gates) that the pipeline requires.                                      |
| Soak              | An uninterrupted 7,200-second active window at nominal load, once on PG17 and once on PG18.               |
