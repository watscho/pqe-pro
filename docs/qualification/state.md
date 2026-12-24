# Current state

What is true now and what comes next. Every session reads this page, so it stays under 6,000 bytes; `tests/documentation.test.ts` checks that. Replace statements that are no longer true instead of adding below them. Results belong in the [changelog](../../CHANGELOG.md), the [roadmap](../roadmap.md), the page of the suite or module they concern, and the commit message. Owner decisions belong in [decisions.md](decisions.md).

Last rewritten: 25 December 2026 (Asia/Tbilisi).

## Now

- **Published:** 0.8.0, all 15 `@pqe-pro` packages with `latest`, from commit `7858517`, tag `v0.8.0`. The registry contents and provenance of all 15 were verified, and so were a clean installation of 14 of them and the quick start of the site. Angular was not installed from the registry, because it needs a newer Node than this project uses.
- **`main`:** has two unreleased product changes. Roadmap item 37: servers stop at once although clients keep connections open, and no longer wait until the hard cutoff of 5 s after the last answer. Item 38, [ADR 014](../adr/014-one-copy-of-zod.md): the packages contain no `npm-shrinkwrap.json` any more and share `zod` with the application from 4.4.0 on.
- **Known defect of the published packages:** with npm, one `@pqe-pro` package leaves its siblings out, in 0.8.0 and all earlier releases. Until 0.8.1 is published, install commands must name every package, as the guides do.
- **0.8.1:** items 37 and 38 are in `main`, and the owner approved the publication. If npm does not have it yet, the release was interrupted. The order is merge, dry run of the Release workflow on `main`, publication, verification, tag and GitHub Release ([procedure](../engineering/releasing.md#a-release)).
- **Known unstable CI tests:** one is watched. [Transport cutoff](../../tests/pro/destructive-cutoff.test.ts) failed once, in run 51648427618 on a commit that changed only documentation: the request had ended before the worker handled `SIGTERM`, so there was nothing left to cut off. The worker behaved correctly and kept the reservation. The test now signals sooner and prints both times; what delayed the signal in that run is not known. The causes of the earlier failures and their fixes are in the [CI reference](../engineering/continuous-integration.md) and the [history](../archive/2026-12-23-state.md). A new failure needs its own cause; a successful rerun does not close it. Twice on 24 December the Ubuntu package mirror was too slow for a browser job (`No result in 3 attempts of 120 s`); no test had started, and a rerun passed.

## Next

The goal is easier integration through a facade with modes: [the proposal](../high-level-api.md) holds the direction, the use cases and the order of work, and [roadmap items 26 to 40](../roadmap.md#high-level-api) track it. Items 26 to 36 and 38 are released or in `main`; 39 and 40 come from feedback on the repository and are proposed.

[Resilience, Fleet and Coordinator recovery](../roadmap.md#reliability-and-ci) (roadmap items 1 to 3) are in `main` and run on every push. The owner put the remaining tests off: Soak smoke (4), the full soak and the benchmark are open. Item 4 is not part of 0.8.1.

Open owner decisions:

- the merge and publication of 0.8.1, then the scope after it: [release options](../roadmap.md#release-options);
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
