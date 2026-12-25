# ADR 017: more groups at once while their source is free

Date: 25 December 2026. Status: **accepted**, implemented, part of 0.9.0. [Changes during the implementation](#changes-during-the-implementation) lists where the result differs from the approved text.

## Context

`page`, `enrich` and `search` ran two groups of a request at once. In a `page` with four groups the last one waited 203 of 617 ms for its turn ([performance analysis](../performance-analysis.md#1-groups-wait-for-their-turn)). [Roadmap item 44](../roadmap.md#performance-and-memory) proposed to run four at once, on one condition: when all groups use one busy source, the share of ready values must not fall below that of two at once.

**Four at once does not meet it.** With free places it is much better. Above the capacity of the source it loses values, and with the profile `scarce` the third and fourth group never arrive, even with one request a second.

## Evidence

One process with `createPqe()` and a `page` of 18 rows and four groups. All four groups call one REST source, the page itself another one. The groups take 100, 200, 200 and 350 ms, each call half to one and a half times that, and one call in twenty three times. Requests arrive at random moments for 15 seconds. All three columns get the same arrivals and delays. "Ready" counts values, "whole" counts requests with all four groups.

- **Two:** as before this decision.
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

## Decision

`page`, `enrich` and `search` keep two groups that may always run. **A third and fourth start only while their source has room.**

- **Room** means a free place for optional work, an empty queue, and a tenant below its share. The places kept for pages stay untouched. The event buffer must also hold the largest patch of the group without waiting.
- **Otherwise the group waits as before**, until a group of the same request ends. No request is refused because of this rule.
- **The start order stays.** Only the next group of the [order](007-server-chosen-group-order.md) is considered; none overtakes it.
- **One new optional policy value**, `extraGroups`: how many groups may start in this way beyond `maxConcurrentGroups`. It is 2 in the three modes and 0 without a mode. Both together are at most 4.
- **A host that sets `maxConcurrentGroups` itself gets exactly that number**, unless it also sets `extraGroups`.
- **`GROUPS_CANNOT_RUN_TOGETHER` counts only the groups that always run**, so every `page` that started before still starts.

`card` and `patient` stay at four. A weak source behind several of their groups should have the same problem; that was not measured.

## Consequences

- With free sources an answer takes as long as its longest group. On a full source as many values arrive as before, within one point in the measurement.
- A free place is seen, not reserved. If another call takes it first, a `scarce` source refuses the group, as it did before when it was busy.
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

## Checks

`tests/pro-extra-groups.test.ts` uses a manual clock: a third group starts with room, waits without it, and starts when an own group ends; the tenant share, the reserve for pages, the event buffer, the breaker, a cancelled request, and the same for `enrich`. In 150 random plans no group started later than without the extra ones. Thirteen deliberate faults in a copy of the code, one at a time, were all noticed.

The load test again with the finished code, two groups against the new default. No line lost more than 0.3 points:

| Mode, source and load                          | Two: ready, whole | New default: ready, whole |
| ---------------------------------------------- | ----------------: | ------------------------: |
| `page`, 8 places, 2 a second                   |        93 %, 74 % |                96 %, 85 % |
| `page`, 8 places, 5 a second                   |        85 %, 55 % |                87 %, 62 % |
| `page`, 8 places, 7 a second                   |        74 %, 33 % |                75 %, 35 % |
| `page`, 8 places, 10 a second                  |        60 %, 16 % |                60 %, 17 % |
| `page`, 8 places, 15 a second                  |         40 %, 3 % |                 40 %, 3 % |
| `page`, `scarce`, 1 a second                   |        61 %, 48 % |                61 %, 48 % |
| `page`, `scarce`, 3 a second                   |        38 %, 28 % |                38 %, 27 % |
| `page`, two groups on it, two on their own, 15 |        88 %, 57 % |                98 %, 93 % |
| `enrich`, 8 places, 5 a second                 |        83 %, 50 % |                85 %, 59 % |
| `enrich`, 8 places, 10 a second                |        58 %, 13 % |                58 %, 15 % |
| `enrich`, 8 places, 15 a second                |         40 %, 3 % |                 39 %, 3 % |
| `enrich`, `scarce`, 1 a second                 |        59 %, 44 % |                59 %, 44 % |
| `search`, 8 places, 5 a second                 |        84 %, 51 % |                86 %, 59 % |
| `search`, 8 places, 15 a second                |         39 %, 3 % |                 39 %, 3 % |

With a source of its own for each group the whole `page` took 416 instead of 617 ms, with a turn of 1.3 ms and the same processor time. With 128 MiB, 17 clients got 38 instead of 26 pages a second. A request kept at most 1.9 of its 7.4 MiB, instead of 1.5.

**Not measured:** databases as the shared source, several processes, and a network with real distances.

## Changes during the implementation

- **The groups that run are counted, not the workers.** When a third group runs and one of the first two ends, the fourth needs room as well; in the prototype it always started. No group starts later than with two at once, and a full source is spared a little more.
- **Places that are about to be taken count as taken.** A group that has started but not called its source yet keeps its place in the calculation. Otherwise a third group would take the place that the first two were about to use.
- **Waiting calls of a tenant at its own share do not close the source for the others.** The approved text said "an empty queue". Those calls could not use the free place anyway.
- **An open breaker means no room**, until a call has succeeded.
- **A slow client:** the rule looks again whenever the client has read an event, because the first event of a large page may fill the buffer.
