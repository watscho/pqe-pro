# Where the time of a request goes

A split of the time of an answer into waiting for services, scheduling, PQE itself, transport and rendering, with the bottlenecks in order. Measured on 25 December 2026 for [roadmap item 16](roadmap.md#performance-and-memory), after 0.8.2. It changes no limit, default or behaviour; [items 44 to 46](roadmap.md#performance-and-memory) are proposals that follow from it.

## Result

- **PQE adds 3.5 to 5.5 ms to an answer** at 60 requests a second, and 7 to 10 ms or more to the slowest 5 %. The rest is the time of the services and, in `page`, a wait that a setting removes.
- **A third of the time of a `page` is groups waiting for their turn.** Two groups run at once, so with four groups 203 of 617 ms pass before the last one starts. With all four at once the answer takes 415 ms, and the same memory serves 38 instead of 25 pages a second.
- **Checking values, most of them again and again, is the largest part of the processor time:** 47 to 71 % of the JavaScript in the four modes, and 90 % for values of many small objects.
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

**Measured.** `page`, `enrich` and `search` run two groups at once, `card` and `patient` four. With the setting `policy: { maxConcurrentGroups: 4 }`:

| `page`, four groups                 | Two at once | Four at once |
| ----------------------------------- | ----------: | -----------: |
| Wait for a turn                     |      203 ms |       0.9 ms |
| Whole answer                        |      617 ms |       415 ms |
| Pages a second with 128 MiB, 17 fit |          25 |           38 |

The processor time of an answer stays the same. The wait depends on the services: it is the time of the groups that run before the last one. It also counts against the timeout of the waiting group.

**Proposal, item 44.** The first idea, four at once as the default, failed its check: a full source then returns fewer values, 54 instead of 60 % at 10 requests a second, and one with the profile `scarce` never returns the third and fourth group. [ADR 017](adr/017-more-groups-while-the-source-is-free.md) proposes to start them only while their source has a free place. A prototype answered in 417 ms and lost nothing on a full source. Until then the setting is available to every host whose sources have room.

**How to verify.** `npm run profile:stages -- --workload page --slowdown none` shows a turn below 3 ms. A second load sends all groups to one source at 5, 10 and 15 requests a second, and to a `scarce` one; the share of ready values must not fall below that of two at once. A `page` with 50 rows, whose groups do not fit side by side, must still start.

### 2. Values are checked many times

**Measured.** A value from a service is walked from top to bottom about 16 times before it leaves the server: four times as the answer of the source, five as the result of the loader, seven as part of the event. A row of the page is also copied and checked again for each group. Two thirds of the JavaScript time of a `page` is spent there, most of it in `assertPlain` and `plainBytes` in [query-model.ts](../src/execution/domain/query-model.ts); `zod` itself is cheap.

Three changes in a throwaway copy removed only repetitions: the second of two equal walks at the end of `snapshot`, the copy of the frozen rows for each group, and the check of an event whose values were checked and frozen just before.

| `page`, before and after      | Checking values |  Main thread | Own time, slowest 5 % |
| ----------------------------- | --------------: | -----------: | --------------------: |
| Ordinary values, 150 a second |    2.6 → 1.7 ms | 4.2 → 3.4 ms |          7.6 → 5.7 ms |
| `dense` values, 10 a second   |      55 → 30 ms |   67 → 44 ms |           112 → 30 ms |

**Proposal, item 45.** Remove these three repetitions, and others that prove nothing new. What comes from outside is still checked, and so is the result of every schema. The browser keeps its full check.

**How to verify.** The old and the new code get the same set of values, with getters, symbols, cycles, sparse arrays, foreign prototypes, transforming schemas and every limit at its edge. Both must accept the same and refuse with the same code. Then `npm run profile:stages -- --workload page --values typical,dense --rate 10,150 --slowdown none`: checking takes at most two thirds of the time in this page.

### 3. Large answers of services block the process

**Measured.** An answer of 64 KB with many small values takes about 5 ms to read and check, and the process does nothing else in that time. With five of them in a `page`, reading JSON costs 6.3 ms and checking them 19 ms, although the loader drops most of it. The reader uses regular expressions between all tokens and for every number, and steps through strings one character at a time. A simpler loop in the throwaway copy took 2.1 instead of 6.3 ms.

**Proposal, item 46.** Read with the simpler loop, and let the count of keys, values and depth that the reader makes anyway replace the first walk of the check.

**How to verify.** The existing tests of the reader, and random texts, valid and broken, that the old and the new reader must accept, refuse and name alike. Then `--values trimmed --rate 10`: reading JSON takes less than 3 ms for each answer.

### 4. Nothing refuses work when the processor is full

**Measured.** With `dense` values at 30 requests a second the main thread was busy for 86 % of the time. The engine refused nothing, because memory was free, and 173 of 180 answers were partial: their groups ran out of time. The median answer took 1.45 s.

**Proposal.** None yet. Item 45 moves this point by a third. Ordinary values are far from it: the ceiling of 128 requests at once comes first. If it matters afterwards, admission needs a measure of the processor, with a design of its own.

**How to verify.** `--values dense --rate 30`: requests beyond the capacity get 503, and at least 95 % of the admitted ones are full.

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
