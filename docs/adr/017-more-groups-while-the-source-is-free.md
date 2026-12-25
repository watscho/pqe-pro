# ADR 017: more groups at once while their source is free

Date: 25 December 2026. Status: **proposed**. Nothing is implemented; the defaults are unchanged.

## Context

`page`, `enrich` and `search` run two groups of a request at once. In a `page` with four groups the last one waits 203 of 617 ms for its turn ([performance analysis](../performance-analysis.md#1-groups-wait-for-their-turn)). [Roadmap item 44](../roadmap.md#performance-and-memory) proposed to run four at once, on one condition: when all groups use one busy source, the share of ready values must not fall below that of two at once.

**Four at once does not meet it.** With free places it is much better. Above the capacity of the source it loses values, and with the profile `scarce` the third and fourth group never arrive, even with one request a second.

## Evidence

One process with `createPqe()` and a `page` of 18 rows and four groups. All four groups call one REST source, the page itself another one. The groups take 100, 200, 200 and 350 ms, each call half to one and a half times that, and one call in twenty three times. Requests arrive at random moments for 15 seconds. All three columns get the same arrivals and delays. "Ready" counts values, "whole" counts requests with all four groups.

- **Two:** today.
- **Four:** `policy: { maxConcurrentGroups: 4 }`.
- **Two and two:** two always, a third and fourth only while the source has a free place. A prototype outside the repository.

| Source and load                        | Two: ready, whole | Four: ready, whole | Two and two: ready, whole |
| -------------------------------------- | ----------------: | -----------------: | ------------------------: |
| 8 places, 2 a second                   |        93 %, 74 % |         97 %, 90 % |                96 %, 85 % |
| 8 places, 5 a second                   |        85 %, 54 % |         89 %, 73 % |                88 %, 64 % |
| 8 places, 7 a second, about full       |        74 %, 33 % |         73 %, 42 % |                75 %, 35 % |
| 8 places, 10 a second, overloaded      |        60 %, 16 % |     **54 %**, 23 % |                60 %, 17 % |
| 8 places, 15 a second, overloaded      |         40 %, 3 % |      **34 %**, 7 % |                 40 %, 4 % |
| `scarce`, 2 places, 1 a second         |        60 %, 44 % |  **40 %**, **0 %** |                60 %, 44 % |
| `scarce`, 2 places, 3 a second         |        36 %, 23 % |  **32 %**, **0 %** |                36 %, 23 % |
| Two groups on it, two on their own, 15 |        88 %, 57 % |         98 %, 93 % |                98 %, 93 % |

155 to 1,125 requests per line with five series for the first five lines, 50 to 695 with three series for the others. Differences of one point mean nothing.

With a source of its own for each group, at 60 requests a second (`npm run profile:stages`):

| `page`, four groups          |    Two |   Four | Two and two |
| ---------------------------- | -----: | -----: | ----------: |
| Whole answer, median         | 617 ms | 416 ms |      417 ms |
| Wait for a turn              | 203 ms | 0.9 ms |      2.4 ms |
| Processor time of the answer | 7.8 ms | 7.3 ms |      7.3 ms |

**Why four at once loses.** A full source finishes the same number of calls either way. With four at once the calls of more requests stand in its queue together, so more of them run out of time there. `scarce` has two places and no queue: the first two groups take them, and the other two are refused at once.

## Proposed decision

`page`, `enrich` and `search` keep two groups that may always run. **A third and fourth start only while their source has room.**

- **Room** means a free place for optional work, an empty queue, and a tenant below its share. The places kept for pages stay untouched. The event buffer must also hold the largest patch of the group without waiting.
- **Otherwise the group waits as today**, until a group of the same request ends. No request is refused because of this rule.
- **The start order stays.** Only the next group of the [order](007-server-chosen-group-order.md) is considered; none overtakes it.
- **One new optional policy value**, `extraGroups`: how many groups may start in this way beyond `maxConcurrentGroups`. It is 2 in the three modes and 0 without a mode. Both together are at most 4.
- **A host that sets `maxConcurrentGroups` itself gets exactly that number**, unless it also sets `extraGroups`.
- **`GROUPS_CANNOT_RUN_TOGETHER` counts only the groups that always run**, so a `page` that starts today still starts.

`card` and `patient` stay at four. A weak source behind several of their groups should have the same problem; that was not measured.

## Consequences

- With free sources an answer takes as long as its longest group. On a full source as many values arrive as today, within one point in the measurement.
- A free place is seen, not reserved. If another call takes it first, a `scarce` source refuses the group, as it does today when it is busy.
- One request can hold four places of a source instead of two. New requests may find it full for up to the time of one group. The table includes this effect.
- The room is known for this process alone. Other processes that use the same service are invisible, as they are for `capacity`.
- The change belongs to a minor version, because it changes a default.

## Alternatives

| Alternative                             | Why not                                                                          |
| --------------------------------------- | -------------------------------------------------------------------------------- |
| Four at once as the default             | Loses values on a full source and whole groups on a `scarce` one, see above      |
| Leave the default, recommend four       | Needs no code. Most hosts will not find it, and it is wrong for a weak source    |
| Four only if every group has its source | A source that two groups share has room most of the time, and would gain nothing |
| A larger queue                          | The calls run out of time in the queue; a longer one only holds more of them     |

## How it would be checked

- Tests with a manual clock: a third group starts with room, waits without it, and starts when an own group ends; the tenant share, the reserve for pages, a full buffer, a cancelled request, and the same for `enrich`.
- The two tables again with the finished code. "Two and two" must not be more than one point below "Two" in any line.
- `npm run profile:stages -- --workload page --slowdown none`: a turn below 3 ms.

Estimate: 3 to 5 hours.

**Not measured:** `enrich` with the prototype, `search` on a busy source, the tenant share and the event buffer as conditions, which the prototype left out, databases as the shared source, several processes, and a network with real distances.
