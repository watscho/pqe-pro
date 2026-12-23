# ADR 004: contain the failure of an optional source

Date: 24 December 2026. Status: **proposed**. Nothing is implemented; the owner's approval is needed because the change alters documented failure behaviour.

## Context

When the end of a source call is not proven, the call becomes debt and keeps its lease. Today any debt on any source also makes the whole engine unready: every new request is refused, including requests that never use that source, until the process is replaced. An ordinary error or timeout does not do this, only an unproven settlement.

That contradicts the purpose of optional groups and [specification §21.3](../Progressive-Query-Engine-Production-Design.md), "Optional outage must not remove every replica". The behaviour is nevertheless intentional and documented (§14.10, [query execution](../domains/query-execution.md)), so it is a decision and not a bug fix.

Measured on the current engine with in-memory sources, six concurrent requests whose optional source reports `debt`:

| After the failure                  | Today               | Prototype with containment    |
| ---------------------------------- | ------------------- | ----------------------------- |
| Next request without that source   | refused, OVERLOADED | full                          |
| Next request with that source      | refused, OVERLOADED | page delivered, group skipped |
| `engine.ready`                     | false for good      | true                          |
| Executions and memory still held   | 6 and 29 MiB        | 0 and 0                       |
| Leases and debt held by the source | 6 and 6             | 6 and 6                       |

The last row is the point: containment releases nothing that is unproven.

## Decision

**1. An opt-in on the source registration.** `SourceAdapter.failureScope?: "engine" | "source"`. The default, `"engine"`, is today's behaviour, so existing hosts see no change.

**2. Only optional sources may use it.** Engine construction throws `REQUIRED_SOURCE_CANNOT_CONTAIN_FAILURE` when a source with scope `"source"` serves a root, identity or authorization call. A page whose reviews and root share one pool is therefore not protected; the reviews need their own registered source with its own capacity.

**3. Only proven, attributed debt is contained.**

| Cause of the debt                                                                  | Scope `"source"`  |
| ---------------------------------------------------------------------------------- | ----------------- |
| A valid settlement report says `debt`, and the authority acknowledged it           | Closes the source |
| Strict HTTP reports an unknown remote outcome, and the authority acknowledged it   | Closes the source |
| The adapter reports itself unhealthy                                               | Closes the source |
| The settlement report is missing, invalid or names a different resource            | Closes the engine |
| The authority did not acknowledge `begin` or `settle`, or reports itself unhealthy | Closes the engine |
| A local reservation could not be released                                          | Closes the engine |

In the last three rows nobody knows who owns the work, so nothing can be attributed to one source.

**4. Closing a source** happens at its first contained debt and lasts for the life of the process:

- its leases stay held and its debt stays counted; nothing decrements either;
- its admission queue is drained and it dispatches nothing new, so total debt is bounded by its registered `capacity`;
- later group calls start no intent and no I/O, and their cells are `skipped / circuit_open`, an outcome protocol v1 already has;
- the request in which the debt arose keeps today's outcome.

**5. The execution hands the debt over.** An execution is released when every local promise has settled, the transport is acknowledged and the only unsettled items are contained debts. At that moment the source is their sole owner. This is the "bounded ownership transfer" that §10.6 allows for an execution slot. `CleanupReport` then says `released` with a non-zero `cancellationDebt`. Without this step four such failures would still exhaust `quarantine` and close the engine.

**6. Recovery stays the same.** Only replacing the process, or generation retirement in a coordinated fleet, clears the debt. It can now be done as a planned rolling restart. `/health/ready` stays 200, so operators must alert on the existing gauge `pqe_source_cancellation_debt`.

## Why the invariants hold

- _Settlement needs proof._ No lease, debt or reservation is released by time, by a timeout or by containment.
- _Everything is owned and bounded._ Each unproven operation has exactly one owner at each moment, and the source capacity bounds their number.
- _Protocol v1 is fixed._ No new event, status or reason.
- The coordination ledger does not change: the generation stays charged until `retire`.

## Not covered

- **A call that never settles.** It is neither settled nor debt, so its execution stays quarantined, and four of them still close the engine until they return. This matters for sources built from a host function and for long-running calls. It needs its own decision.
- **Debt on a required source.** PostgreSQL behind the root still closes the engine, also after an unconfirmed cancellation. Search screens with frequent cancellations on the root keep this risk.
- **Shared `PhysicalOperations`.** Two PostgreSQL sources that share one instance also share its health. A contained source needs its own instance.

## Alternatives

| Alternative                                     | Why not                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| A separate engine per source                    | Possible today, but one request cannot span two engines, so a page is not protected from its own group |
| Lose one unit of capacity instead of the source | Every packaged adapter refuses work once it has debt; this needs changes in all five                   |
| Make `"source"` the default                     | Changes behaviour for existing hosts. The planned high-level API can choose it for optional sources    |
| Clear debt after some time                      | Forbidden: elapsed time proves nothing                                                                 |

## Implementation plan

Each step ends with its tests green. Steps 1 to 3 are one commit.

1. **Tests first**, `tests/pro-source-containment.test.ts`: the six rows of the cause table, registration refusal, more concurrent debts than `quarantine`, queued callers refused at once, a later wave that starts no intent, unchanged default scope.
2. **Core**: the field in `generic-contracts.ts`; attribution and closing in `source-facade.ts`; the handover in `execution-owner.ts`; the registration rule in `generic-engine.ts`.
3. **Observers**: `telemetryFailure` maps the new internal code to `physical_debt`; `optionalSourcePolicy` in `src/reference/optional-policy.ts` copies fields one by one and must forward the new one, or it is lost silently.
4. **Adapters**: an optional `failureScope` in the configuration of all five packaged sources.
5. **Real boundary**: a PostgreSQL case with two sources in one engine, where the optional one loses its cancellation transport and the root keeps serving.
6. **Documents**: specification §10.3, §10.6, §14.10, §16, §21.3 and the reference contract in Appendix A; [query execution](../domains/query-execution.md); [execution adapters](../domains/execution-adapters.md); the package readme; the changelog.

Checks: `npm run check`, `npm test`, `npm run check:spec`, then the PostgreSQL suite. The change touches frozen qualification sources, which is acceptable while that programme is parked.

## Evidence so far

A prototype outside the repository, on commit `4b6ebaa`: the server program type-checks, and all 243 existing engine, source, settlement, physical and registration tests pass unchanged. Seven scenarios gave the results above. The sources were in-memory stubs, so step 5 is still needed.
