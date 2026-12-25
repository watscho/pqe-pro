# ADR 005: charge memory by the declared value sizes

Date: 24 December 2026. Status: **accepted** by the owner and implemented.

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

The risk is a source that returns large rows from which the loader keeps little. The `dense` mode of `npm run profile:memory` measures it: every source call returns about 60 KB full of small numbers, all admitted requests hold those responses at the same time, and the public values stay within 256 / 128 bytes.

| Load, 50 rows × 4 groups           | Reserved per request | Heap growth per request | RSS growth per request |
| ---------------------------------- | -------------------: | ----------------------: | ---------------------: |
| Stream, reference sizes            |             41.0 MiB |                12.7 MiB |               12.8 MiB |
| SSR, reference sizes               |             43.0 MiB |                16.9 MiB |                7.9 MiB |
| Stream, dense source, small values |             17.2 MiB |                 8.9 MiB |               11.9 MiB |
| SSR, dense source, small values    |             19.2 MiB |                10.1 MiB |               13.9 MiB |

The reservation stays at about 1.9 times the observed heap growth. A one-off run with 64 / 32 bytes kept a factor of 2.3. The samples come from one Mac, are taken at checkpoints and can miss peaks; the command fails when heap growth exceeds the reservation.

## Rejected: wait for memory instead of refusing

The first idea was a queue for memory within the 25 ms that §10.2 allows. A prototype did not justify it:

- Ten requests that reach the memory gate in the same event-loop turn are all refused today. This happens only with synchronous stubs. Over real local HTTP exactly three of 10 and three of 30 succeed in every round, which is the planned ceiling.
- With the queue, bursts over HTTP gave two or three instead of three, and random load of 10 requests per second gave 65 % instead of 62 %.
- Declared sizes gave 100 % at that load, and 99 % instead of 90 % at 25 requests per second with 18 rows.

The queue also added states between preparation and execution. It can be reconsidered if a real workload shows refusals below the planned ceiling.

## Verification

- `tests/pro-engine.test.ts`: exact charges and ceilings for the sizes above, unchanged reference numbers, a charge that only grows with the declared bytes and never exceeds the full profile, and admission that holds exactly the planned number of requests.
- `tests/pro-public-structure.test.ts`: 20,000 generated values and the densest hand-written ones stay within the two bounds.
- `npm run profile:memory`: the table above.

## Follow-up of 25 December 2026: factor 2

[The profiles of the modes](../memory-profiles.md) measured the open question of decision 3 over real HTTP. The heap growth in the table above is mostly garbage: after a forced collection a request kept at most 19 % of its reservation. The owner therefore approved a default `materializationOverheadFactor` of 2, planned for 0.9.0. All charges and ceilings above are those of factor 4.

- With factor 2 a request keeps at most 44 % of its reservation, for every mode and kind of value.
- `npm run profile:memory` still passes. The reservation is 2.1 to 2.5 times the sampled heap growth, garbage included. The growth per request is smaller than in the table above, because more requests share one collection.
- The bounds of source answers no longer follow the rows: 4096 keys and 16384 nodes for every page size, slightly more than 50 rows had. The charge does not contain them separately. The largest accepted answers are the `trimmed` values of the profiles; they stay within the reservation.
- `limits: { materializationOverheadFactor: 4 }` restores the earlier admission.
