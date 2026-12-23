# PQE development workflow

How a change to the PQE package is agreed, made, checked and finished. Read it before you plan a change, choose which tests to run or handle a failure. [AGENTS.md](../AGENTS.md) holds the invariants and what is free, needs the owner's word or is never done; this page holds the order of work. The previous, qualification-oriented version of this page is [archived verbatim](archive/2026-12-05-development-workflow.md).

## The cycle

1. **Agree** what the change should achieve, how it will be checked, and what is out of scope. For a small change a few sentences are enough.
2. **Implement** the change, keeping the public contracts, the domain layering and the invariants intact.
3. **Check statically**: format and lint the changed files, run `npm run typecheck`, read the diff.
4. **Test**: add or update tests for the changed behaviour, then run the fast tests that cover it, and the database or browser suites when the change touches those boundaries.
5. **Finish**: commit on the working branch, update the status documents if the state of the work changed, and report what ran.

## Agree before editing

- Start from the smallest owning code, its contract and its consumers; [the context map](domains/README.md) says where they are. Read the domain page, the use case, the schema and the existing tests before changing them.
- Name the acceptance cases: the behaviour that must hold after the change, including the failure paths that matter (deadlines, cancellation, invalid input, overload, cleanup).
- Settle public schemas, the protocol and package exports before the browser client and framework bindings that depend on them. A breaking change to the public API or the protocol needs the owner's word.
- Keep the change to what was agreed. Note other problems you find and raise them; do not fix unrelated code on the way.

## Static checks

After the code is written, in this order:

1. `node_modules/.bin/prettier --write <changed paths>`
2. `node_modules/.bin/eslint --max-warnings 0 <changed paths>`
3. `npm run typecheck` (all five TypeScript programs)
4. Read every changed hunk for structure, contracts, security and scope; a clean formatter run does not replace reading the diff.

`npm run lint` and `npm run format` act on the whole repository even when given a path; use the direct forms above for scoped work. `npm run check` runs lint, the format check, the type check and the architecture check together. Code shape and the command reference are in [development quality](development-quality.md).

**Documentation-only changes** need a content review, a diff review, a check of the affected links and `node_modules/.bin/prettier --check` on the changed files; no type check or test run. Scripts and tests pin several document paths and headings: read [the documentation index](README.md) before moving or renaming a document.

## Tests

Two kinds of test, chosen by the boundary the change touches, not by file name or speed:

| Kind | What it covers                                                                                                                                                                           | How to run                                                                       |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| Fast | Domain rules, schemas and protocol contracts, admission and resource state, the browser store and React ownership, without real databases, browsers or long waits.                       | `node --test tests/<name>.test.ts`, then `npm test`                              |
| Long | Real PostgreSQL, TLS, HTTP settlement, tenant isolation, coordination, proxy and browser journeys, packed consumers, performance and soak. A short test against a real database is Long. | the suites in [the suite reference](engineering/testing.md), or CI on every push |

- Test meaningful behaviour and failure boundaries at the real boundary when the case needs one. Use injectable clocks and ordering latches; a random sleep proves nothing about ordering.
- A fixture or an in-memory double never stands in for a real database, browser or provider when that boundary is what the change is about. If the real check cannot run, say so instead of claiming it.
- Run in dependency order: local behaviour and contracts before the integrations that depend on them.
- CI on GitHub Actions (`.github/workflows/ci.yml`) runs the static checks, the fast tests, the specification check, the packed React consumers and the PostgreSQL 17 suite on every push. A change is not finished while CI is red for a reason it caused.
- Do not chase a coverage percentage, mirror trivial implementation details or add large snapshots without a specific contract.

<a id="failures-diagnostics-and-reruns"></a>

## Failures, diagnostics and reruns

- **Find the cause first.** Read the failure, form one hypothesis and test it with the cheapest faithful reproduction. For a timing, latency or CPU failure, check the machine and the environment before changing the product; change a setting only when a measurement points at it.
- **Fix the boundary, not the check.** Do not relax a deadline, threshold, assertion, schema, tenant check or safety guard, and do not replace a real-boundary test with a weaker one. Fix the actual cause or report the limitation.
- **Rerun what failed or was affected.** An identical rerun without a new input or question teaches nothing. Before rerunning, name what changed.
- **Keep failed evidence.** Results under `docs/evidence/` are never edited, moved or relabelled.

## Finishing

- Commit on the working branch with a message that says what changed and why. Pushing working branches to `origin` is free; pushing to `main`, publishing the packages and changing the licence need the owner's word.
- When the state of the work changes (a direction, a decision, a milestone), rewrite [the current state](qualification/state.md) in place, without adding a log, and append the owner's decisions to [the decision log](qualification/decisions.md), so the work can continue on another machine after a pull.
- Report what changed, the tests actually run with counts, what did not run and why, and any open problem. Keep "implemented", "tested", "released" and "deployed" distinct; never present authored tests as run or a skipped check as passed.
- Keep scratch files in the operating system's temporary directory, not in the repository.
