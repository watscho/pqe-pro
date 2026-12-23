# ADR 004: contain the failure of an optional source

Date: 24 December 2026. Status: **accepted** by the owner and implemented.

## Context

When the end of a source call is not proven, the call becomes debt and keeps its lease. Before this change any debt on any source also made the whole engine unready: every new request was refused, including requests that never use that source, until the process was replaced. An ordinary error or timeout did not do this, only an unproven settlement.

That contradicted the purpose of optional groups and [specification §21.3](../Progressive-Query-Engine-Production-Design.md), "Optional outage must not remove every replica". The behaviour was nevertheless intentional and documented, so changing it is a decision and not a bug fix.

Measured with in-memory sources, six concurrent requests whose optional source reports `debt`:

| After the failure                  | Scope `"engine"`    | Scope `"source"`              |
| ---------------------------------- | ------------------- | ----------------------------- |
| Next request without that source   | refused, OVERLOADED | full                          |
| Next request with that source      | refused, OVERLOADED | page delivered, group skipped |
| `engine.ready`                     | false for good      | true                          |
| Executions and memory still held   | 6 and 29 MiB        | 0 and 0                       |
| Leases and debt held by the source | 6 and 6             | 6 and 6                       |

The last row is the point: containment releases nothing that is unproven.

## Decision

**1. An opt-in on the source registration.** `SourceAdapter.failureScope?: "engine" | "source"`. The default, `"engine"`, keeps the earlier behaviour, so existing hosts see no change.

**2. Only optional sources may use it.** Engine construction throws `REQUIRED_SOURCE_CANNOT_CONTAIN_FAILURE` when a source with scope `"source"` serves a root, identity or authorization call. A page whose reviews and root share one pool is therefore not protected; the reviews need their own registered source with its own capacity.

**3. Only proven, attributed debt is contained.**

| Cause of the debt                                                                  | Scope `"source"`                   |
| ---------------------------------------------------------------------------------- | ---------------------------------- |
| A valid settlement report says `debt`, and the authority acknowledged it           | Closes the source                  |
| Strict HTTP reports an unknown remote outcome, and the authority acknowledged it   | Closes the source                  |
| The adapter reports itself unhealthy                                               | Closes the source while it says so |
| The settlement report is missing, invalid or names a different resource            | Closes the engine                  |
| The authority did not acknowledge `begin` or `settle`, or reports itself unhealthy | Closes the engine                  |
| A local reservation could not be released                                          | Closes the engine                  |

In the last three rows nobody knows who owns the work, so nothing can be attributed to one source. That includes an acknowledged `debt` report that names a resource other than the one acquired.

**4. Closing a source** happens at its first contained debt and lasts for the life of the process. A closure caused only by adapter health ends when the adapter is healthy again. While a source is closed:

- its leases stay held and its debt stays counted; nothing decrements either;
- its admission queue is drained and it dispatches nothing new, so total debt is bounded by its registered `capacity`; the queued calls get the same outcome as later ones;
- later group calls start no intent and no I/O, and their cells are `skipped / circuit_open`, an outcome protocol v1 already has;
- the call in which the debt arose keeps the outcome it had before;
- `SourceFacades.snapshot()` reports `closed: true`. This is needed because the debt of cancellation and probe work inside `PhysicalOperations` shows only as adapter health.

**5. The execution hands the debt over.** An execution is released when every local promise has settled, the transport is acknowledged and the only unsettled items are contained debts. At that moment the source is their sole owner. The same rule applies when the last proof arrives after the execution was quarantined. This is the "bounded ownership transfer" that §10.6 allows for an execution slot. `CleanupReport` then says `released` with a non-zero `cancellationDebt`. Without this step four such failures would exhaust `quarantine` and close the engine.

**6. Recovery stays the same.** Only replacing the process, or generation retirement in a coordinated fleet, clears the debt. It can now be done as a planned rolling restart. `/health/ready` stays 200, so operators must alert on the existing gauge `pqe_source_cancellation_debt` and watch `closed` in the snapshot.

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

## Verification

- `tests/pro-source-containment.test.ts`: every row of the cause table, refused registrations, more concurrent debts than `quarantine`, queued and later callers, a client that leaves during the call, late handover, unchanged default scope, and forwarding by all five adapters and `optionalSourcePolicy`.
- `tests/pro/postgres-containment.test.ts`, PostgreSQL 17 and 18 over TLS in CI: a proxy refuses the cancel connection of the optional source while its query runs. With scope `"source"` later pages are full and the group is skipped; with `"engine"` the engine closes. In both the lease and the debt remain.
- The change touches frozen qualification sources, which is acceptable while that programme is parked.
