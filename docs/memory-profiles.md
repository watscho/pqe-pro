# Memory and load of each mode

How much memory the requests of each mode really keep, next to what the engine reserves for them. Measured on 25 December 2026 for [roadmap items 14, 15, 42 and 43](roadmap.md#performance-and-memory), with the copy factor of 2 that follows 0.8.2. The first two tables were measured again after [items 44](adr/017-more-groups-while-the-source-is-free.md) and [45](performance-analysis.md#2-values-are-checked-many-times): up to four groups of a `page` run at once, and each value is checked once. The advice that follows from it is in the package guide under [Choosing memoryBytes](../packages/README.md#choosing-memorybytes).

## Result

- **The reservation holds.** Live memory never passed 48 % of what was reserved at that moment, in 48 measurements with 47,738 requests. With the factor 4 of 0.8.2 it was 19 %, so half of the budget was wasted.
- **Twice as many requests fit.** With 128 MiB, 17 pages or 105 cards run at once instead of 8 or 55, and 25 instead of 12 can have the user's rights checked.
- **Cleanup is complete.** After every measurement no request, reservation or quarantined place was left.
- **The processor is the next limit**, not memory. A typical page costs about 5 ms and a card 3.5 ms when the process is half idle. Under a steady load they get cheaper: on the machine below one process answered 200 pages a second with 57 % of a core, and 288 with 85 %. The [performance analysis](performance-analysis.md) shows where that time goes.

## Every mode

The largest page with all its groups. "Live" is what a forced garbage collection leaves, per running request, connections included.

| Mode           | Rows × groups | Reserved |   Live, typical / largest | Largest share of the reservation | Answer, typical | Processor time per answer |
| -------------- | ------------- | -------: | ------------------------: | -------------------------------: | --------------: | ------------------------: |
| `page`         | 18 × 4        |  7.4 MiB | 0.19 / 0.82 MiB (`dense`) |                             11 % |           26 KB |                      5 ms |
| `page` as JSON | 18 × 4        |  7.6 MiB | 0.22 / 0.98 MiB (`dense`) |                             13 % |           26 KB |                      6 ms |
| `search`       | 10 × 1        |  1.8 MiB |  0.10 / 0.22 MiB (`full`) |                              9 % |            6 KB |                    1.5 ms |
| `enrich`       | 50 × 2        | 12.4 MiB | 0.31 / 0.76 MiB (`dense`) |                              6 % |           28 KB |                    3.5 ms |
| `card`         | 1 × 4         |  1.2 MiB |  0.19 / 0.57 MiB (`full`) |                             48 % |           32 KB |                    3.5 ms |
| `patient`      | 1 × 4         |  1.2 MiB |  0.10 / 0.21 MiB (`full`) |                             17 % |           32 KB |                    4.5 ms |

As many clients as requests fit, at most 128, each asking again after its answer, with typical values:

| Mode           | Time of an answer | 128 MiB: clients, answers per second | 512 MiB: clients, answers per second | Largest process (RSS) at 128 / 512 MiB |
| -------------- | ----------------: | -----------------------------------: | -----------------------------------: | -------------------------------------: |
| `page`         |             0.4 s |                             17, 38.6 |                              69, 140 |                          436 / 486 MiB |
| `page` as JSON |             0.4 s |                             16, 36.3 |                              67, 136 |                          388 / 461 MiB |
| `search`       |             0.2 s |                              68, 268 |                             128, 525 |                          402 / 378 MiB |
| `enrich`       |             0.2 s |                             10, 43.2 |                              41, 165 |                          433 / 474 MiB |
| `card`         |             0.4 s |                             105, 168 |                             128, 228 |                          407 / 452 MiB |
| `patient`      |               5 s |                            105, 14.7 |                            128, 18.3 |                          382 / 412 MiB |

The size of the process is that of the most demanding values. Much of it is garbage that V8 has not collected yet: with a budget of 512 MiB and a heap limited to 256 MiB, `page` and `card` with `full` values kept running, and the process stayed at 397 MiB or less. The processor was at its limit then: 8 % of the cards were refused and 3 of 624 ran out of time. `dense` values need a larger heap: with 256 MiB most of the 69 pages at once were partial or late.

## Sizing with random arrivals

Twelve seconds of independent users with typical values.

| Mode      | Requests per second | Budget by the rule | Refused | With less  |
| --------- | ------------------: | -----------------: | ------: | ---------- |
| `page`    |                  20 |            128 MiB |     0 % | 96: 0.9 %  |
| `enrich`  |                  50 |            256 MiB |     0 % | 192: 3.0 % |
| `search`  |                 100 |             96 MiB |     0 % | 64: 1.4 %  |
| `card`    |                 100 |            128 MiB |     0 % | 96: 0.1 %  |
| `patient` |                  10 |            128 MiB |     0 % | 96: 0 %    |

## Before and after

The same load at 128 MiB with the factor 4 of 0.8.2 and with 2, both with two groups at once and before item 45:

| Mode           | Reserved, before and after | Clients that fit | Typical answers per second |
| -------------- | -------------------------: | ---------------: | -------------------------: |
| `page`         |              14.5, 7.4 MiB |            8, 17 |                 12.5, 25.8 |
| `page` as JSON |              15.0, 7.6 MiB |            8, 16 |                 12.6, 24.4 |
| `search`       |               3.6, 1.8 MiB |           34, 68 |                   137, 256 |
| `enrich`       |             24.5, 12.4 MiB |            5, 10 |                 21.8, 42.7 |
| `card`         |               2.2, 1.2 MiB |          55, 105 |                  94.5, 165 |
| `patient`      |               2.2, 1.2 MiB |          55, 105 |                  8.6, 14.7 |

To measure the old reservation, run `npm run profile:modes -- --copies 4`.

## The largest answers of a service

The engine counts the fields of a source answer before the schema of the loader drops any. Up to 0.8.2 it allowed 256 + 68 × rows object keys and 512 + 264 × rows values. A `card` has one row, so 33 orders with ten fields each, 4.5 KB, were refused, although the loader needed only one number. Now every page size may read 4096 keys and 16384 values in 64 KiB, slightly more than 50 rows could before.

The `trimmed` values fill these limits almost completely in every call:

- **Memory:** at most 0.5 MiB per request stayed alive, because the loader drops the rest at once.
- **Processor:** reading and checking one such answer takes 4 to 5 ms, during which the process does nothing else. 200 orders with ten fields, 29 KB, take 0.8 ms. An answer to the client that needs five of the largest ones costs 20 to 30 ms.

## How it was measured

- `npm run profile:modes`, [described with the other suites](engineering/testing.md#npm-run-profilemodes), Node 24.13.0, a MacBook with an Apple M5 Pro and 48 GiB.
- One process holds `createPqe()` with one query behind plain HTTP. The HTTPS services that it calls and the clients run in another process.
- Services take 40 ms for the page and 100 to 350 ms for a group, one group of `patient` 5 s. The check of the user's rights takes 20 ms. Every source has more places than there are requests.
- Four kinds of values. `typical`: ordinary objects that fill 30 % of the declared size. `full`: all of it, mostly text. `dense`: as many small objects and keys as a value may hold. `trimmed`: typical values in the largest answers that a source accepts.
- Heap and process size were sampled every 10 ms without forced collections; live memory every 100 ms after one, in a phase of its own.

**Limits.** One machine, one query per process, fast clients on loopback and no TLS towards them. A server core is often slower, so take the processor times as a ratio between the modes. `dense` and `trimmed` values cost up to eight times the processor time of typical ones; with many of them requests ran out of time before memory did.
