# ADR 005: charge memory by the declared value sizes

Date: 24 December 2026. Status: **proposed**. Nothing is implemented; the owner's approval is needed because the change alters how a resource limit is accounted.

## Context

Admission reserves memory before a query runs. A stream of 50 rows and four groups reserves 41 MiB, so the reference budget of 128 MiB admits three at a time and refuses the rest with 503. About 90 % of that is a fixed allowance for JSON structure: 256 nodes and 64 keys for every cell, whatever the contract declares. A contract that limits a group value to 128 bytes pays the same as one that allows 768.

Compact JSON cannot hold that much structure in few bytes. A node needs at least two bytes and a distinct object key at least five, and the engine already rejects values above the declared byte limits. The declared limits therefore bound the structure too.

## Decision

**1. Bound the structure by the declared bytes.** For every cell, `execution/application/memory-plan.ts` charges

- nodes: `min(256, ceil((bytes + 1) / 2))`,
- keys: `min(64, ceil(bytes / 5))`,

where `bytes` is `maxBaseItemBytes` for the root item and `maxGroupValueBytes` for a group value. The envelope allowances, the byte charge, the copy factor of 4 and the limits themselves stay as they are. Planning and admission keep sharing one function.

| Rows × groups | Declared base / group bytes | Reserved today | Reserved then | At once in 128 MiB | At once in 1 GiB |
| ------------- | --------------------------- | -------------: | ------------: | -----------------: | ---------------: |
| 50 × 4        | 1024 / 768 (reference)      |       41.0 MiB |      41.0 MiB |                  3 |               24 |
| 50 × 4        | 512 / 256                   |       41.0 MiB |      28.0 MiB |              3 → 4 |               36 |
| 50 × 4        | 256 / 128                   |       41.0 MiB |      17.2 MiB |              3 → 7 |               59 |
| 18 × 4        | 1024 / 768 (reference)      |       17.7 MiB |      17.7 MiB |                  7 |               57 |
| 18 × 4        | 256 / 128                   |       17.7 MiB |       9.1 MiB |             7 → 13 |              111 |

Contracts with the reference sizes keep their exact numbers, including those pinned in tests.

**2. Do not raise the default budget.** The engine cannot know how much memory the host has. The planned high-level API should require `memoryBytes` and report at startup how many requests of each query fit; `engine.memoryPlan` already computes that.

**3. Leave the copy factor to measurement.** It is [roadmap item 14](../roadmap.md#performance-and-memory). The numbers below suggest that 4 is generous, but come from one machine and a synthetic load.

## Is the lower charge still safe?

The risk is a source that returns large rows from which the loader keeps little. `scripts/profile-memory.mjs`, adapted so that every source call returns about 60 KB of dense arrays and the public values stay within 256 / 128 bytes:

| Load, 50 rows × 4 groups           | Reserved per request | Heap growth per request | RSS growth per request |
| ---------------------------------- | -------------------: | ----------------------: | ---------------------: |
| Stream, reference sizes (today)    |             41.0 MiB |                12.1 MiB |               12.8 MiB |
| Stream, dense source, small values |             17.2 MiB |                 6.1 MiB |                8.6 MiB |
| SSR, dense source, small values    |             19.2 MiB |                 6.9 MiB |                9.8 MiB |

The reservation stays at about twice the observed use. The samples are taken at checkpoints and can miss peaks.

## Rejected: wait for memory instead of refusing

The first idea was a queue for memory within the 25 ms that §10.2 allows. A prototype did not justify it:

- Ten requests that reach the memory gate in the same event-loop turn are all refused today. This happens only with synchronous stubs. Over real local HTTP exactly three of 10 and three of 30 succeed in every round, which is the planned ceiling.
- With the queue, bursts over HTTP gave two or three instead of three, and random load of 10 requests per second gave 65 % instead of 62 %.
- Declared sizes gave 100 % at that load, and 99 % instead of 90 % at 25 requests per second with 18 rows.

The queue also added states between preparation and execution. It can be reconsidered if a real workload shows refusals below the planned ceiling.

## Implementation plan

One commit.

1. **Tests first** in `tests/pro-engine.test.ts`: the table above, monotonic growth with the declared bytes, never more than today's charge, unchanged reference numbers, admission equal to the plan for small sizes; a generated-value test of the two bounds.
2. **Code**: one function in `memory-plan.ts`.
3. **Profile**: a dense-source mode in `scripts/profile-memory.mjs` that fails when heap growth exceeds the reservation.
4. **Documents**: [memory planning](../domains/query-execution.md#memory-planning), specification §12, the sizing table in the package readme, the changelog.

Checks: `npm run check`, `npm test`, `npm run check:spec`, `npm run profile:memory`.

## Evidence so far

A prototype outside the repository, on commit `4b6ebaa`, with the change of [ADR 004](004-optional-source-containment.md) applied as well: the 243 existing engine and source tests pass unchanged. 400,000 generated JSON values gave no violation of the two bounds.
