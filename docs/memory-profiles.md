# Memory and load of each mode

How much memory the requests of each mode really keep, next to what the engine reserves for them. Measured on 25 December 2026 for [roadmap items 14 and 15](roadmap.md#performance-and-memory). The advice that follows from it is in the package guide under [Choosing memoryBytes](../packages/README.md#choosing-memorybytes).

## Result

- **The reservation is 5 to 20 times too large.** Live memory never passed 19 % of what was reserved at that moment, in 48 measurements with 32,733 requests. The copy factor of 4 could be halved with room to spare. It is unchanged; the change is [roadmap item 42](roadmap.md#performance-and-memory).
- **The check of the user's rights is the narrow place for small screens.** It reserves 10 MiB for each request while it runs. With 128 MiB, 55 cards fit at once, but only 12 can be checked at the same time, and a burst above that gets 503.
- **Cleanup is complete.** After every measurement no request, reservation or quarantined place was left.
- **With a larger budget the processor becomes the limit**, not memory. A typical page costs 10 ms and a card 4 ms, so one process ends at about 100 pages or 250 cards a second on the machine below.

## Every mode

The largest page with all its groups. "Live" is what a forced garbage collection leaves, per running request, connections included.

| Mode           | Rows × groups | Reserved |     Live, typical / largest | Largest share of the reservation | Answer, typical | Processor time per answer |
| -------------- | ------------- | -------: | --------------------------: | -------------------------------: | --------------: | ------------------------: |
| `page`         | 18 × 4        | 14.5 MiB |   0.26 / 1.74 MiB (`dense`) |                             12 % |           26 KB |                     10 ms |
| `page` as JSON | 18 × 4        | 15.0 MiB |   0.39 / 2.19 MiB (`dense`) |                             15 % |           26 KB |                     11 ms |
| `search`       | 10 × 1        |  3.6 MiB | 0.13 / 0.36 MiB (`trimmed`) |                              7 % |            6 KB |                    2.5 ms |
| `enrich`       | 50 × 2        | 24.5 MiB |    0.31 / 1.37 MiB (`full`) |                              5 % |           28 KB |                      6 ms |
| `card`         | 1 × 4         |  2.2 MiB |    0.23 / 0.41 MiB (`full`) |                             19 % |           32 KB |                      4 ms |
| `patient`      | 1 × 4         |  2.2 MiB |    0.15 / 0.34 MiB (`full`) |                             16 % |           32 KB |                      6 ms |

As many clients as requests fit, each asking again after its answer, with typical values:

| Mode           | Time of an answer | 128 MiB: clients, answers per second | 512 MiB: clients, answers per second | Largest process (RSS) at 128 / 512 MiB |
| -------------- | ----------------: | -----------------------------------: | -----------------------------------: | -------------------------------------: |
| `page`         |             0.6 s |                              8, 12.5 |                             35, 49.6 |                          332 / 348 MiB |
| `page` as JSON |             0.6 s |                              8, 12.6 |                             34, 48.2 |                          315 / 332 MiB |
| `search`       |             0.2 s |                              34, 137 |                             128, 356 |                          334 / 359 MiB |
| `enrich`       |             0.2 s |                              5, 21.8 |                             20, 82.9 |                          300 / 356 MiB |
| `card`         |             0.4 s |                             55, 94.5 |                             128, 219 |                          293 / 464 MiB |
| `patient`      |               5 s |                              55, 8.6 |                            128, 18.3 |                          213 / 256 MiB |

The size of the process is that of the most demanding values. Much of it is garbage that V8 has not collected yet: with a budget of 512 MiB and a heap limited to 256 MiB, `page` and `card` with `full` values still answered everything, and the process stayed at 420 MiB or less.

## Sizing with random arrivals

Twelve seconds of independent users with typical values. The smaller budget of the first three rows shows what happens below the rule in the guide.

| Mode      | Requests per second | Budget by the rule | Refused | With less  |
| --------- | ------------------: | -----------------: | ------: | ---------- |
| `page`    |                  20 |            384 MiB |     0 % | 256: 5.7 % |
| `enrich`  |                  50 |            512 MiB |     0 % | 384: 2.9 % |
| `search`  |                 100 |            192 MiB |     0 % | 128: 0.2 % |
| `card`    |                 100 |            256 MiB |     0 % | 192: 0 %   |
| `patient` |                  10 |            256 MiB |     0 % | 192: 0 %   |

## With half the charge

The same load at 128 MiB with `materializationOverheadFactor: 2` instead of 4. The accounting held for every mode and every kind of value.

| Mode           | Reserved | Largest share | Clients that fit, before and after | Typical answers per second, before and after |
| -------------- | -------: | ------------: | ---------------------------------: | -------------------------------------------: |
| `page`         |  7.4 MiB |          18 % |                              8, 17 |                                   12.5, 25.8 |
| `page` as JSON |  7.6 MiB |          27 % |                              8, 16 |                                   12.6, 24.4 |
| `search`       |  1.8 MiB |          26 % |                             34, 68 |                                     137, 250 |
| `enrich`       | 12.4 MiB |           8 % |                              5, 10 |                                   21.8, 42.7 |
| `card`         |  1.2 MiB |          41 % |                            55, 105 |                                    94.5, 167 |
| `patient`      |  1.2 MiB |          22 % |                            55, 105 |                                    8.6, 14.7 |

## Answers that are refused for their fields

The measurement also met a limit that the guide did not mention. The engine counts the fields of a source answer before the schema of the loader drops any: at most 256 + 68 × rows object keys and 512 + 264 × rows values. A `card` has one row, so 33 orders with ten fields each, 4.5 KB, are refused with `DTO_KEY_LIMIT`, although the loader needs only one number. Raising it is [roadmap item 43](roadmap.md#performance-and-memory).

## How it was measured

- `npm run profile:modes`, [described with the other suites](engineering/testing.md#npm-run-profilemodes), on the source of 0.8.2, Node 24.13.0, a MacBook with an Apple M5 Pro and 48 GiB.
- One process holds `createPqe()` with one query behind plain HTTP. The HTTPS services that it calls and the clients run in another process.
- Services take 40 ms for the page and 100 to 350 ms for a group, one group of `patient` 5 s. The check of the user's rights takes 20 ms. Every source has more places than there are requests.
- Four kinds of values. `typical`: ordinary objects that fill 30 % of the declared size. `full`: all of it, mostly text. `dense`: as many small objects and keys as a value may hold. `trimmed`: typical values in answers of 64 KB from which the loader drops the rest.
- Heap and process size were sampled every 10 ms without forced collections; live memory every 100 ms after one, in a phase of its own.

**Limits.** One machine, one query per process, fast clients on loopback and no TLS towards them. A server core is often slower, so take the processor times as a ratio between the modes. `dense` values cost up to ten times the processor time of typical ones; with many of them requests ran out of time before memory did.

The older [`profile:memory`](engineering/testing.md#npm-run-profilememory) reports 9 to 17 MiB of heap growth per request ([ADR 005](adr/005-memory-charge-by-declared-size.md)). That includes garbage. This measurement separates it from what a request keeps.
