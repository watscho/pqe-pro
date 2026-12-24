# Current state

What is true now and what comes next. Every session reads this page, so it stays under 6,000 bytes; `tests/documentation.test.ts` checks that. Replace statements that are no longer true instead of adding below them. Results belong in the [changelog](../../CHANGELOG.md), the [roadmap](../roadmap.md), the page of the suite or module they concern, and the commit message. Owner decisions belong in [decisions.md](decisions.md).

Last rewritten: 25 December 2026 (Asia/Tbilisi).

## Now

- **Published:** 0.8.1, all 15 `@pqe-pro` packages with `latest`, from commit `aeadae8`, tag `v0.8.1`, with a GitHub Release. The contents and provenance of all 15 were verified against the release workflow, and each package was installed alone from npm and imported on Node 24.13.0 with one copy of `zod`.
- **`main`:** has no unreleased product change.
- **`codex/readme-commonjs`:** roadmap items 39 and 40: a short [README](../../README.md), [the repository guide](../repository.md) with what moved out of it, and [CommonJS and TypeScript settings](../../packages/README.md#commonjs-and-typescript) with checks in CI. Not merged. The packages did not change, but their page on npm shows the new section only after the next release.
- **Known defect of 0.8.0 and earlier:** with npm, one `@pqe-pro` package leaves its siblings out. 0.8.1 repairs it.
- **Known unstable CI tests:** one is watched. [Transport cutoff](../../tests/pro/destructive-cutoff.test.ts) failed once, in run 51648427618 on a commit that changed only documentation: the request had ended before the worker handled `SIGTERM`, so there was nothing left to cut off. The worker behaved correctly and kept the reservation. The test now signals sooner and prints both times; what delayed the signal in that run is not known. The causes of the earlier failures and their fixes are in the [CI reference](../engineering/continuous-integration.md) and the [history](../archive/2026-12-23-state.md). A new failure needs its own cause; a successful rerun does not close it. Twice on 24 December the Ubuntu package mirror was too slow for a browser job (`No result in 3 attempts of 120 s`); no test had started, and a rerun passed.

## Next

The goal is easier integration through a facade with modes: [the proposal](../high-level-api.md) holds the direction, the use cases and the order of work, and [roadmap items 26 to 40](../roadmap.md#high-level-api) track it. Items 26 to 38 are done and released, 39 and 40 are done.

[Resilience, Fleet and Coordinator recovery](../roadmap.md#reliability-and-ci) (roadmap items 1 to 3) are in `main` and run on every push. The owner put the remaining tests off: Soak smoke (4), the full soak and the benchmark are open.

Open owner decisions:

- the scope after 0.8.1: [release options](../roadmap.md#release-options);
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
