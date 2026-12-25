# Current state

What is true now and what comes next. Every session reads this page, so it stays under 6,000 bytes; `tests/documentation.test.ts` checks that. Replace statements that are no longer true instead of adding below them. Results belong in the [changelog](../../CHANGELOG.md), the [roadmap](../roadmap.md), the page of the suite or module they concern, and the commit message. Owner decisions belong in [decisions.md](decisions.md).

Last rewritten: 25 December 2026 (Asia/Tbilisi).

## Now

- **Published:** 0.8.2, all 15 `@pqe-pro` packages with `latest`, from commit `47ada13`, tag `v0.8.2`, with a GitHub Release. The contents and provenance of all 15 were verified against the release workflow, and each package was installed alone from npm and loaded with `import` and `require()` on Node 24.13.0 with one copy of `zod`.
- **`main`, not released:** [roadmap items 42 and 43](../roadmap.md#performance-and-memory), half the memory charge and larger source answers, and [items 17 and 18](../roadmap.md#source-adapters), `MongodbSource` in the 16th package `@pqe-pro/source-mongodb` ([ADR 016](../adr/016-mongodb-source.md)) and `GraphqlSource` ([ADR 015](../adr/015-graphql-source.md)). Item 16, the [performance analysis](../performance-analysis.md), changes no behaviour. Items 42 and 43 change defaults, so all belong to 0.9.0. [Items 8 to 13](../roadmap.md#architecture), the architecture work, change no public export and no behaviour; `npm run check:architecture` now covers shared code and the two consumer domains. Its section of the migration guide is written when the release is prepared.
- **Also on `main`, not released:** [item 44](../adr/017-more-groups-while-the-source-is-free.md). `page`, `enrich` and `search` start a third and fourth group while their source is free. It changes a default and adds the policy value `extraGroups`, so it belongs to 0.9.0 as well.
- **`codex/check-once`, not merged:** [item 45](../performance-analysis.md#2-values-are-checked-many-times). A checked and frozen value keeps its result, so nothing walks through it again. Public exports, limits and error codes are the same.
- **Known defect of 0.8.0 and 0.8.1:** the breaker can call a hanging source longer than configured. 0.8.2 repairs it.
- **Known defect of 0.8.0 and earlier:** with npm, one `@pqe-pro` package leaves its siblings out. 0.8.1 repairs it.
- **Known unstable CI tests:** one is watched, two are repaired on `main`.
  - `a scarce source skips at once when it is busy` in [the REST tests](../../tests/rest-source.test.ts) failed once, in run 51673271020, because of the breaker defect above. With 1 to 3 ms between the two timers it failed in 7 of 20 runs before the repair and in none of 40 after it.
  - [Transport cutoff](../../tests/pro/destructive-cutoff.test.ts) failed once, in run 51648427618: the request had ended before the worker handled `SIGTERM`. The worker behaved correctly. The test now signals sooner and prints both times; what delayed the signal is not known.
  - `pg18: direct cancellation during a held rollback` in [the PostgreSQL race tests](../../tests/pro/postgres-races.test.ts) failed once, in run 51675178435. The backend was gone, with no debt, but the local socket had not emitted `close` yet. The test now waits up to 750 ms for it.
  - Earlier causes are in the [CI reference](../engineering/continuous-integration.md) and the [history](../archive/2026-12-23-state.md). A new failure needs its own cause; a successful rerun does not close it. `No result in 3 attempts of 120 s` in a browser job is the slow Ubuntu mirror, before any test; a rerun passes.

## Next

The goal is easier integration through a facade with modes: [the proposal](../high-level-api.md) holds the direction, the use cases and the order of work, and [roadmap items 26 to 40](../roadmap.md#high-level-api) track it. Items 26 to 40 are done and released.

[Resilience, Fleet, Coordinator recovery and the soak smoke](../roadmap.md#reliability-and-ci) (roadmap items 1 to 4) run on every push. The full soak (6) and the browser benchmark (7) run on request in [a workflow of their own](../engineering/continuous-integration.md#measurements); both passed on 25 December 2026.

Open owner decision: what to add next ([release options](../roadmap.md#release-options)), for example [item 46](../roadmap.md#performance-and-memory), the last bottleneck that item 16 found. The owner does not want a release for now. `@pqe-pro/source-mongodb` is not in npm yet; its entry and Trusted Publisher need the owner before 0.9.0.

## Branches

`main` is the base for new work. On 24 December 2026 the owner had all finished and throwaway branches deleted. `docs/pg17-cpu-integration-analysis` stays on GitHub, because it holds an analysis that `main` does not have. `codex/mongodb-prototype` is a throwaway: its workflow measured the facts in ADR 016. Deleting a branch needs the owner's word.

## Parked: PRO qualification

Parked by the owner on 5 December 2026. The rules and pages in [this directory](README.md) apply only if the owner resumes it. The values its procedures refer to:

| Item               | Value                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| Active set         | `candidate-20261112-m5-rc12` (`PQE_PRO_QUALIFICATION_SET`); PG17 59832, PG18 60832, control 61832 |
| Node base image    | `node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203`                    |
| Last frozen source | freeze v8, `766829a8…`, tag `rc12-v8-freeze`                                                      |
| Stand              | not usable without an owner decision: its 30-day certificates were issued on 12 November          |

The complete starts, open risks and remaining values are in the [history](../archive/2026-12-23-state.md#position).
