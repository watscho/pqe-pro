# Current state

What is true now and what comes next. Every session reads this page, so it stays under 6,000 bytes; `tests/documentation.test.ts` checks that. Replace statements that are no longer true instead of adding below them. Results belong in the [changelog](../../CHANGELOG.md), the [roadmap](../roadmap.md), the page of the suite or module they concern, and the commit message. Owner decisions belong in [decisions.md](decisions.md).

Last rewritten: 24 December 2026 (Asia/Tbilisi).

## Now

- **Published:** 0.7.2, all 15 `@pqe-pro` packages with `latest`, from commit `483eeea`, tag `v0.7.2`. The registry contents, provenance and a clean installation were verified.
- **`main`:** contains all finished work. Not released yet: the leaner documentation, which changes no product code, and eight approved changes: [memory charge by declared size](../adr/005-memory-charge-by-declared-size.md), [containment of an optional source](../adr/004-optional-source-containment.md), the [limit of active requests per tenant](../adr/006-active-request-limit-per-tenant.md) with the share of a source per tenant, the [start order of groups chosen by the server](../adr/007-server-chosen-group-order.md), [only the latest input from the browser store](../adr/008-latest-input-in-the-browser-store.md), [`createPqe()` with a mountable handler and the modes `page`, `card`, `enrich`](../adr/009-create-pqe-and-modes.md), [errors of host code through `onError`](../adr/010-errors-of-host-code.md), and [simpler sources with `RestSource`, defaults and the profile `scarce`](../adr/011-simpler-sources.md). The [changelog](../../CHANGELOG.md) lists them under "Unreleased". All 13 CI jobs passed on the branch before the merge.
- **Board needs unreleased packages.** The example in `main` uses `createPqe()` and `RestSource`, which 0.7.2 does not have. The quick start of the site therefore takes it from the tag of the published version.
- **Known unstable CI tests:** none open. The causes of the earlier failures and their fixes are in the [CI reference](../engineering/continuous-integration.md) and the [history](../archive/2026-12-23-state.md). A new failure needs its own cause; a successful rerun does not close it.

## Next

The goal is easier integration through a facade with modes: [the proposal](../high-level-api.md) holds the direction, the use cases and the order of work, and [roadmap items 26 to 36](../roadmap.md#high-level-api) track it. Items 26 to 33 are in `main`. The owner also asked for items 34 and 35: Web `Request` and `Response` for Next.js, the modes `search` and `patient`. Each needs its own design and approval. Item 34 comes first. Its design, [ADR 012](../adr/012-web-request-handler.md), waits for the owner on `codex/web-handler`; no product code has changed there. After approval, follow its implementation plan. `patient` in item 35 raises documented deadlines and needs an explicit decision.

No release is approved. On 23 December the owner postponed the recommended one, [Resilience in CI](../roadmap.md#reliability-and-ci) (roadmap item 1). Ask before starting it.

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
