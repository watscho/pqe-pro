# Current state

What is true now and what comes next. Every session reads this page, so it stays under 6,000 bytes; `tests/documentation.test.ts` checks that. Replace statements that are no longer true instead of adding below them. Results belong in the [changelog](../../CHANGELOG.md), the [roadmap](../roadmap.md), the page of the suite or module they concern, and the commit message. Owner decisions belong in [decisions.md](decisions.md).

Last rewritten: 23 December 2026 (Asia/Tbilisi).

## Now

- **Published:** 0.7.2, all 15 `@pqe-pro` packages with `latest`, from commit `483eeea`, tag `v0.7.2`. The registry contents, provenance and a clean installation were verified.
- **`main`:** contains all finished work up to that release. CI passed on it.
- **In progress:** `codex/docs-lean` reduces what a coding agent has to read. It changes documentation, search settings and one test, not the product.
- **Known unstable CI tests:** none open. The causes of the earlier failures and their fixes are in the [CI reference](../engineering/testing.md#continuous-integration) and the [history](../archive/2026-12-23-state.md). A new failure needs its own cause; a successful rerun does not close it.

## Next

No next item or release is approved. On 23 December the owner postponed the recommended one, [Resilience in CI](../roadmap.md#reliability-and-ci) (roadmap item 1). Ask before starting it.

Open owner decisions:

- the scope of the next release: [options B to F](../roadmap.md#release-options);
- the reference memory budget: [roadmap item 14](../roadmap.md#performance-and-memory).

## Branches

`main` is the base for new work. `coordination-stress`, `coordination-stress-2`, `install-stress` and `adapter-stress*` hold only repeated CI runs and are never merged. Deleting a branch needs the owner's word.

## Parked: PRO qualification

Parked by the owner on 5 December 2026. The rules and pages in [this directory](README.md) apply only if the owner resumes it. The values its procedures refer to:

| Item               | Value                                                                                             |
| ------------------ | ------------------------------------------------------------------------------------------------- |
| Active set         | `candidate-20261112-m5-rc12` (`PQE_PRO_QUALIFICATION_SET`); PG17 59832, PG18 60832, control 61832 |
| Node base image    | `node@sha256:2c87ef9bd3c6a3bd4b472b4bec2ce9d16354b0c574f736c476489d09f560a203`                    |
| Last frozen source | freeze v8, `766829a8…`, tag `rc12-v8-freeze`                                                      |
| Stand              | not usable without an owner decision: its 30-day certificates were issued on 12 November          |

The complete starts, open risks and remaining values are in the [history](../archive/2026-12-23-state.md#position).
