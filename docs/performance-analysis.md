# Where the time of a request goes

A split of the time of an answer into waiting for services, scheduling, PQE itself, transport and rendering, with the bottlenecks in order. Measured on 25 December 2026 for [roadmap item 16](roadmap.md#performance-and-memory), after 0.8.2. It changed nothing itself. [Item 44](#1-groups-wait-for-their-turn) has removed the first bottleneck since, and [item 45](#2-values-are-checked-many-times) most of the second; item 46 is a proposal. The tables show the state before.

## Result

- **PQE adds 3.5 to 5.5 ms to an answer** at 60 requests a second, and 7 to 10 ms or more to the slowest 5 %. The rest is the time of the services and, in `page`, a wait that is gone now.
- **A third of the time of a `page` is groups waiting for their turn.** Two groups ran at once, so with four groups 203 of 617 ms passed before the last one started. Now up to four run while their sources are free: the answer takes 416 ms, and the same memory serves 38 instead of 26 pages a second.
- **Checking values, most of them again and again, was the largest part of the processor time:** 47 to 71 % of the JavaScript in the four modes, and 90 % for values of many small objects. Without the repetitions a `page` takes 2.7 instead of 4.0 ms of the main thread, and 29 instead of 68 ms with many small objects.
- **Transport and rendering are not a bottleneck.** On a device four times slower, a group is on the screen 8 ms after the server has published it.

## Elapsed time

The largest page of each mode with ordinary values, 60 requests a second at random moments. Medians in milliseconds.

| Mode     | First data | Whole answer | Services | Turn | Calls | Engine | To the client | Own time, slowest 5 % |
| -------- | ---------: | -----------: | -------: | ---: | ----: | -----: | ------------: | --------------------: |
| `page`   |         63 |          617 |      410 |  203 |   2.2 |    1.1 |           0.4 |                   7.3 |
| `card`   |         63 |          414 |      410 |  0.4 |   2.2 |    0.8 |           0.4 |                   7.3 |
| `enrich` |          – |          226 |      220 |  0.1 |   1.9 |    2.6 |           0.4 |                  10.1 |
| `search` |         64 |          165 |      160 |  0.7 |   2.8 |    1.2 |           0.4 |                   7.9 |

- **Services:** what the services themselves take on the chain that ends last: 20 ms for the user's rights, 40 ms for the page, up to 350 ms for the group.
- **Turn:** from the end of the page, or of the rights in `enrich`, to the start of the last group.
- **Calls:** what a call costs beyond the service: connection, reading and checking the answer.
- **Engine:** everything else in the process: request, admission, checks, encoding.
- **Own time:** the whole without services and turn.

`page` as JSON takes the same 618 ms, but its first data arrive with the last. The [browser benchmark](engineering/testing.md#benchmark) confirms both with real parts: with PostgreSQL over TLS, Nginx and Chromium, the first cards appear after 7 to 10 ms, and the whole answer takes 9 to 20 ms more than the service with its 600 ms.

## Processor time of the server

Milliseconds per answer in the same runs. The first two columns are the whole process and its main thread; the others split the JavaScript of the main thread.

| Mode     | Process | Main thread | Checking values | Calling services | Scheduling | Reading JSON | Answering | Garbage | Other |
| -------- | ------: | ----------: | --------------: | ---------------: | ---------: | -----------: | --------: | ------: | ----: |
| `page`   |     7.2 |         6.1 |             3.0 |              0.4 |        0.3 |          0.3 |       0.1 |     0.2 |   0.3 |
| `card`   |     3.6 |         3.1 |             1.3 |              0.5 |        0.3 |          0.2 |       0.2 |     0.1 |   0.2 |
| `enrich` |     5.4 |         4.5 |             2.6 |              0.2 |        0.1 |          0.3 |       0.2 |     0.1 |   0.2 |
| `search` |     3.8 |         3.3 |             1.2 |              0.2 |        0.2 |          0.1 |       0.1 |     0.1 |   0.1 |

**An answer gets cheaper under load.** The main thread needed 7.6 ms for a `page` at 10 requests a second, 6 ms at 60 and 4.2 ms at 150. At 200 a second it was busy for 59 % of the time, and every admitted answer was complete. The engine refused 8 of 756 requests, because it runs at most 128 at once.

**Large values cost far more.** A `page` at 10 requests a second:

| Values                                               | Main thread | Checking values | Reading JSON |
| ---------------------------------------------------- | ----------: | --------------: | -----------: |
| `dense`: as many small objects as the limits allow   |          67 |              55 |          1.6 |
| `trimmed`: five answers of 64 KB, most of it dropped |          44 |              21 |          6.3 |

## The browser

From the publication of an event in the server to the frame that shows it, in milliseconds. The page is a plain React table. "Slower" is a processor slowed down four times, like that of a cheap phone.

| Mode, device     | To the page | Read and check | React | Next frame |
| ---------------- | ----------: | -------------: | ----: | ---------: |
| `page`           |         1.3 |            0.9 |   0.5 |        2.5 |
| `page`, slower   |         0.9 |            1.7 |   0.8 |        4.5 |
| `card`, slower   |         0.6 |            0.8 |   0.2 |        2.1 |
| `search`, slower |         1.4 |            1.1 |   0.6 |        2.6 |

On the slower device all six events of a `page` together occupy the main thread for 41 ms: 9 ms in PQE, 7 ms in React, 10 ms for style and layout, the rest in painting, streams and the browser itself. That is 7 ms for an event on average; a page feels stuck from 50 ms.

## Bottlenecks in order

### 1. Groups wait for their turn

**Measured.** `page`, `enrich` and `search` ran two groups at once, `card` and `patient` four. With the setting `policy: { maxConcurrentGroups: 4 }`:

| `page`, four groups                 | Two at once | Four at once |
| ----------------------------------- | ----------: | -----------: |
| Wait for a turn                     |      203 ms |       0.9 ms |
| Whole answer                        |      617 ms |       415 ms |
| Pages a second with 128 MiB, 17 fit |          25 |           38 |

The processor time of an answer stays the same. The wait depends on the services: it is the time of the groups that run before the last one. It also counts against the timeout of the waiting group.

**Done, item 44.** Four at once as the default failed its check: a full source then returned fewer values, 54 instead of 60 % at 10 requests a second, and one with the profile `scarce` never returned the third and fourth group. Now a third and fourth group start only while their source has a free place ([ADR 017](adr/017-more-groups-while-the-source-is-free.md)). The turn is 1.3 ms with free sources, and nothing is lost on a full one.

**How to verify.** `npm run profile:stages -- --workload page --slowdown none` shows a turn below 3 ms. The ADR describes the load test with one busy source.

### 2. Values are checked many times

**Measured.** A value from a service was walked from top to bottom about 16 times before it left the server: four times as the answer of the source, five as the result of the loader, seven as part of the event. A row of the page was also copied and checked again for each group. Two thirds of the JavaScript time of a `page` was spent there, most of it in `assertPlain` and `plainBytes` in [query-model.ts](../src/execution/domain/query-model.ts); `zod` itself is cheap.

**Done, item 45.** Six walks are left: three for the answer of the source and three for the result of the loader. A checked value is frozen, so it carries what the first walk found, in a private field that no other code can see or copy. Whoever meets the same object again uses that: the event, the loaders of the other groups, server rendering and `ProgressiveReducer.group`. Three walks stay for everything that comes from outside: over the value as it came, over what the schema made of it, and over what the schema reads from the JSON text that a client will get.

| Old and new code in turn              | Runs | Checking values |  Main thread | Own time, slowest 5 % |
| ------------------------------------- | ---: | --------------: | -----------: | --------------------: |
| `page`, ordinary values, 150 a second |    7 |    2.9 → 1.4 ms | 4.0 → 2.7 ms |          9.9 → 5.5 ms |
| `page`, `dense` values, 10 a second   |    4 |      58 → 23 ms |   68 → 29 ms |           236 → 32 ms |
| `page`, `trimmed` values, 10 a second |    3 |      21 → 16 ms |   32 → 25 ms |            35 → 20 ms |
| `enrich`, 60 a second                 |    3 |    2.4 → 1.3 ms | 4.5 → 3.4 ms |          8.5 → 6.6 ms |
| `search`, 60 a second                 |    3 |    1.0 → 0.6 ms | 3.4 → 2.2 ms |          8.0 → 6.1 ms |

Each number is the median of the runs. A `card` has one row, and in six runs the difference was smaller than the noise. In the browser, reading and checking an event took 1.4 instead of 1.9 ms on the slower device, in one run each. [Memory](memory-profiles.md) falls as well, because loaders and events share the same objects.

**What does not change.** 153,417 outcomes of the old and the new code were compared: 72 kinds of hostile and extreme values and thousands of random ones, 31 schemas, every limit at its edge, and whole answers through loaders, events, enrichment and snapshots. Both accepted the same values and refused the others with the same error. The [tests](../tests/pro-checked-values.test.ts) compare a checked value with an equal new one at every limit; 26 faults planted in the new code were all noticed.

**One condition.** A schema has to answer the same for the same value. One that also looks at a clock or a counter is asked less often than before. A schema that changes its own result when it reads it again, such as one that adds 1, is noticed, and its values are checked in full each time.

**A table did not work.** The first version kept what it knew in a `WeakMap`. V8 cleans such a table only in a full collection, so the values of finished requests stayed: 242 instead of 38 MB of heap, and the slowest answer took 27 instead of 6 ms to check. A field of the value itself disappears with it.

**How to verify.** `npm run profile:stages -- --workload page --values typical,dense --rate 10,150 --slowdown none`: on the machine below, checking takes less than 2 ms at 150 a second and less than 30 ms for `dense` values at 10 a second.

### 3. Large answers of services block the process

**Measured.** An answer of 64 KB with many small values takes about 5 ms to read and check, and the process does nothing else in that time. With five of them in a `page`, reading JSON costs 6.3 ms and checking them 19 ms, 16 after item 45, although the loader drops most of it. The reader uses regular expressions between all tokens and for every number, and steps through strings one character at a time. A simpler loop in the throwaway copy took 2.1 instead of 6.3 ms.

**Proposal, item 46.** Read with the simpler loop, and let the count of keys, values and depth that the reader makes anyway replace the first walk of the check.

**How to verify.** The existing tests of the reader, and random texts, valid and broken, that the old and the new reader must accept, refuse and name alike. Then `--values trimmed --rate 10`: reading JSON takes less than 3 ms for each answer.

### 4. Nothing refuses work when the processor is full

**Measured.** With `dense` values at 30 requests a second the main thread was busy for 86 % of the time. The engine refused nothing, because memory was free, and 173 of 180 answers were partial: their groups ran out of time. The median answer took 1.45 s.

**Moved by item 45.** The same load now takes 72 % of the main thread, and 176 of 177 answers were full; with the old code it was 56 of 203 on the same day. The point itself remains at a higher rate, and some answers then end with 502, before and after: the process is too late for its own connections, and they time out or are reset. Ordinary values are far from it: the ceiling of 128 requests at once comes first.

**Proposal.** None yet. If it matters, admission needs a measure of the processor, with a design of its own.

**How to verify.** `--values dense --rate 60`: requests beyond the capacity get 503, and at least 95 % of the admitted ones are full.

### 5. A new connection after a pause

**Measured.** After 6.5 s without requests the services had closed their connections, and the next `card` opened five new ones. Beyond the services it took 19.0 instead of 13.4 ms on loopback. Over a network every new connection adds two round trips, and the page and its groups follow one another. This part is arithmetic, not measured.

**Proposal.** None. PQE keeps its connections open until the service closes them. A service that is called rarely can keep them longer.

**How to verify.** One `card` after a pause of 6.5 s and one right after it, seven times; the difference of the medians.

### Not a bottleneck

- **Transport:** 0.4 ms on loopback in both directions together.
- **Rendering:** see [above](#the-browser). To check a change of the browser packages: `npm run profile:stages -- --rate none`; reading and checking an event stays below 3 ms on the slower device.
- **Scheduling code:** 0.1 to 0.3 ms of processor time for each answer.
- **Garbage and memory:** 0.1 to 0.2 ms for each answer. [Memory](memory-profiles.md) limits how many requests fit, not how fast they are, and the [soak](soak-plan.md) with 57,600 requests kept it stable.

## How it was measured

`npm run profile:stages`, [described with the other suites](engineering/testing.md#npm-run-profilestages), Node 24.13.0 and Chromium 156 from Playwright 1.64.1, on a MacBook with an Apple M5 Pro and 48 GiB. Every table comes from one measurement at a time.

- **The process** is the one of the [memory profiles](memory-profiles.md#how-it-was-measured): `createPqe()` with one query behind plain HTTP. HTTPS services with a fixed delay and the clients run in another process.
- **Elapsed time** comes from the telemetry of the engine, `span` and `phase`, and from the clocks of both processes. It follows the chain that ends last.
- **Processor time** of the process and the main thread comes from Node, without a profiler. The split comes from V8 profiles in runs of their own, so its sum differs from the main thread.
- **The browser** talks to the same server. A slower device is the processor slowdown of the Chrome DevTools Protocol.
- **The throwaway copies** were builds of `dist/` with the changes above, outside the repository. They show what a change is worth, not that it is correct.

**Limits.** One machine with other programs open, loopback instead of a network, synthetic data. The sources were HTTPS services; the time of a PostgreSQL source is part of the browser benchmark only. One of more than 1,400 runs in the browser ended with an error. The script did not print the reason then; now it does. The 1,100 runs after it all succeeded, so the cause is not known.
