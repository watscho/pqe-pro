# Current state

What is true now and what comes next. Every session reads this page, so it stays under 6,000 bytes; `tests/documentation.test.ts` checks that. Replace statements that are no longer true instead of adding below them. Results belong in the [changelog](../../CHANGELOG.md), the [roadmap](../roadmap.md), the page of the suite or module they concern, and the commit message. Owner decisions belong in [decisions.md](decisions.md).

Last rewritten: 24 December 2026 (Asia/Tbilisi).

## Now

- **Published:** 0.7.2, all 15 `@pqe-pro` packages with `latest`, from commit `483eeea`, tag `v0.7.2`. The registry contents, provenance and a clean installation were verified.
- **0.8.0 candidate:** prepared on `codex/release-0.8.0`: the version of all 15 packages and of Board, the changelog, the migration guide and the reasons of errors on the site. It publishes what is in `main` since 0.7.2: [eleven approved product changes](../../CHANGELOG.md#080), recorded in ADR 004 to 013. It is neither merged nor published.
- **Order of the release:** merge to `main`, dry run, publication, tag `v0.8.0`. The site is deployed with the merge, and its quick start clones the tag, so the tag has to follow soon.
- **After the publication:** change "not released" in the [roadmap](../roadmap.md), in the [proposal](../high-level-api.md) and in ADR 012 and 013, and the published version on this page.
- **Known unstable CI tests:** none open. The causes of the earlier failures and their fixes are in the [CI reference](../engineering/continuous-integration.md) and the [history](../archive/2026-12-23-state.md). A new failure needs its own cause; a successful rerun does not close it.

## Next

The goal is easier integration through a facade with modes: [the proposal](../high-level-api.md) holds the direction, the use cases and the order of work, and [roadmap items 26 to 36](../roadmap.md#high-level-api) track it. All of them are in `main`. No feature is left to build for the next version. The next step is the release of 0.8.0; each of its steps on `main`, npm and the tag needs the owner's word.

[Resilience, Fleet and Coordinator recovery](../roadmap.md#reliability-and-ci) (roadmap items 1 to 3) are in `main` and run on every push. The owner put the remaining tests off: Soak smoke (4), the full soak, the benchmark and the slow shutdown with unused connections (37) come after the release. No release is approved.

Open owner decisions:

- merging and publishing 0.8.0;
- the reference memory budget: [roadmap item 14](../roadmap.md#performance-and-memory).

## Branches

`main` is the base for new work. On 24 December 2026 the owner had all finished and throwaway branches deleted. `docs/pg17-cpu-integration-analysis` stays on GitHub, because it holds an analysis that `main` does not have. Deleting a branch needs the owner's word.

## Parked: PRO qualification

Parked by the owner on 5 December 2026. The rules and pages in [this directory](README.md) apply only if the owner resumes it. The values its procedures refer to:

| Item               | Value                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| Active set         | `candidate-20261112-m5-rc12` (`PQE_PRO_QUALIFICATION_SET`); PG17 59832, PG18 60832, control 61832 |
| Node base image    | `node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203`                    |
| Last frozen source | freeze v8, `766829a8…`, tag `rc12-v8-freeze`                                                      |
| Stand              | not usable without an owner decision: its 30-day certificates were issued on 12 November          |

The complete starts, open risks and remaining values are in the [history](../archive/2026-12-23-state.md#position).
