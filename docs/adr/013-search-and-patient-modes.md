# ADR 013: the modes `search` and `patient`

Date: 24 December 2026. Status: **`search` accepted**, implemented on `codex/search-patient`, not released. **`patient` proposed**: it raises documented limits and waits for the owner's decision on [the numbers](#what-patient-would-change).

## Context

Two kinds of screens do not fit the modes `page`, `card` and `enrich`:

- **Typing.** A search field sends a request for every key, and the next key cancels it. `run(input, { delayMs })` prevents that, but only where the developer thinks of it.
- **A slow part.** One widget of a card needs 10 to 20 seconds, for example an AI summary. Today every packaged source ends a call after 1.5 seconds, the own HTTPS server closes a silent connection after 3, and the browser store gives up after 10 at most.

The draft gave `search` shorter deadlines, 300 ms for the page and 600 ms for the whole answer. Nobody had measured whether that helps.

## Decision: `search`

`mode: "search"` sets 10 rows, the value sizes of `page`, and two groups at once. **The browser store lets each input rest for 300 ms** before it sends it.

- **No option is needed.** The store reads the mode from the shared contract. React, Vue, Angular and Next.js use the same store.
- **`run(input, { delayMs: 0 })` sends at once**: for Enter, the first page and the next page. Any other value replaces the 300 ms for that run.
- **The deadlines stay at 800 and 1500 ms.** The shorter ones lost answers, see below.
- **A client budget of 300 ms or less is refused** with `INVALID_STORE_OPTIONS`, because it would end before anything is sent.
- **`previousData` stays off.** It keeps rows of the last search on the screen, which is wrong after a change of account, so the application has to choose it.

## Evidence for `search`

A model with the real browser store, `pqe.fetch` and the engine. Every simulated user types eight keys, waits for the answer and starts again. One source has eight places; a call takes 60 ms at the median and sometimes over a second. One run of 15 to 20 seconds per line, so small differences mean nothing.

**Deadlines**, all with a rest of 200 ms and 130 ms between two keys. "Complete" counts final inputs whose rows and both groups arrived:

| Users | Load of the source | 800 / 1500 ms: page, complete | 500 / 1000 ms | 300 / 600 ms |
| ----: | -----------------: | ----------------------------: | ------------: | -----------: |
|    40 |               41 % |                   100 %, 99 % |    99 %, 96 % |   95 %, 84 % |
|   100 |               92 % |                    99 %, 97 % |    99 %, 90 % |   96 %, 74 % |
|   180 |         overloaded |                    73 %, 38 % |    79 %, 29 % |   90 %, 21 % |

Shorter deadlines show more pages only when the source is already overloaded, and fewer complete answers always. They do not make a fast answer faster: the median page took 259 to 274 ms in every line.

**Rest**, with 60 users who need 240 ms between two keys:

|   Rest | Requests per final input | Complete | Page after the last key, median |
| -----: | -----------------------: | -------: | ------------------------------: |
|   0 ms |                      8.0 |     30 % |                          125 ms |
| 200 ms |                      5.6 |     92 % |                          279 ms |
| 250 ms |                      4.2 |     98 % |                          322 ms |
| 300 ms |                      3.0 |    100 % |                          369 ms |
| 400 ms |                      1.5 |    100 % |                          465 ms |

240 ms is the average of [168,000 volunteers](https://www.pokristensson.com/pubs/DhakalEtAlCHI2018.pdf) (238.7 ms, standard deviation 111.6). A rest of 200 ms is shorter than their usual pause, so it saves little. With 130 ms between two keys, 300 ms leaves exactly one request.

**Memory.** With 128 MiB, 24 `search` requests with two groups run at once, against 14 of `page`.

**Real browsers.** In Chromium and WebKit, 50 inputs within one turn of the event loop send one request over HTTPS, and the last input is shown.

**Not tried:** real users, a phone keyboard, and a source other than the model.

## Proposal: `patient`

`mode: "patient"` is a `card` whose page stays fast while one group may take up to 20 seconds. The rest of the screen does not wait for it.

```ts
const customer = defineContract({ id: "customer.v1", mode: "patient", input, base, groups });

defineQuery({
  contract: customer,
  root: { source: "shop", load: loadCustomer }, // 800 ms, as in every mode
  groups: {
    orders: { source: "shop", timeoutMs: 700, load: loadOrders },
    summary: { source: "ai", load: loadSummary }, // the rest: 19,200 ms
  },
  // …
});

new RestSource({ id: "ai", url, routes, profile: "scarce", maxDurationMs: 20_000 }, host);
```

### What `patient` would change

| Limit                                     | Today |                          Proposed | Applies to                        |
| ----------------------------------------- | ----: | --------------------------------: | --------------------------------- |
| Whole answer of the new mode              |     – |       20 s; the page keeps 800 ms | Only `mode: "patient"`            |
| Longest `maxDurationMs` of a source       | 1.5 s |      20 s for HTTP, REST and gRPC | Only if configured; default 1.5 s |
| PostgreSQL, MySQL and Redis               | 1.5 s |                         unchanged | –                                 |
| Silent connection of the own HTTPS server |   3 s | the query's whole answer plus 1 s | Only while such a query runs      |
| Longest `clientBudgetMs`                  |  10 s |                              30 s | Only if configured                |
| Time to finish at shutdown                |   2 s |                         unchanged | A longer group is cancelled       |

Databases keep 1.5 seconds: a long query holds a connection and an open transaction, and both are scarce.

### Evidence for `patient`

A copy of the repository with these limits, a REST source over TLS and a group that takes 12 seconds:

- **Stream:** the page after 55 ms, two fast groups after 80 ms, the slow one after 12.1 s. The JSON route also works, but shows nothing before the end.
- **With today's socket limit** the same stream breaks off after 3.1 s. The limit must therefore change together with the mode.
- **Chromium, WebKit and `pqe.fetch`** show the same order.
- **Leaving after 2 s** cancels the call to the slow service at once, and nothing stays owned.
- **Shutdown** takes 2 s. The client gets a valid end with `SERVER_SHUTDOWN` for the slow group.
- **Fast requests beside 30 patient ones** stay at 45 ms (median) and 47 ms (95th percentile), the same as alone. The slow source has eight places and the profile `scarce`: eight requests wait for a summary, 22 are told `overloaded` at once.

### Risks of `patient`

- **Six open streams block a browser.** Over HTTP/1.1 a browser opens six connections to one server, for all its tabs. With six patient streams the next fast request waited 3.6 s, until one of them ended; with five it took 53 ms. The own HTTPS server speaks only HTTP/1.1. A proxy with HTTP/2 in front should solve this; that was not tried.
- **A cancelled call may still cost money.** Closing the connection does not prove that an AI provider stopped. PQE reports such outcomes as unknown, as it does today.
- **Memory is held longer.** A request keeps its reservation, about 2.3 MiB, for up to 20 s instead of 1.5. The places of the slow source limit how many do so, if it uses `scarce`.
- **Proxies need a longer read timeout.** Nginx has 60 s by default, but [our template](../../infra/nginx.conf.template) sets 5 s.
- **Server rendering must leave the group out**, or the page waits for it.

**Not tried:** gRPC, coordination between several servers, a proxy, and a real AI provider.

### When not to use it

A result that several people read, or that must survive a closed tab, belongs in a background job. The job stores its result, and PQE reads it in milliseconds. `patient` fits a result that only this screen needs.

## What changes for existing users

Nothing. `search` is a new name, and contracts without it send at once, as before. `QueryModeDefinition` gets the field `restMs`. With `patient`, configurations that are refused today would become valid; valid ones would behave the same.

## Implementation plan

1. `search`: mode, default rest, tests in the store and in two browsers, guide, site and changelog. Done.
2. After the decision, `patient`: the three source limits, the socket limit per query, the budget of the store, the mode, and tests over HTTPS, `pqe.fetch` and in two browsers, including shutdown and cancellation.
3. The guide for `patient`: the proxy, HTTP/2, server rendering and the background job.

## Alternatives

- **A rest of 200 ms**, the earlier recommendation of the guide. 90 ms faster after the last key, but almost twice the requests.
- **Send the first key at once and let only the later ones rest.** The first letter is rarely what the user looks for, so this adds a request that is nearly always cancelled.
- **Raise the limits of all five sources.** Simpler to explain, but a 20-second database transaction harms every other request.
- **10 instead of 20 seconds for `patient`.** Fits into today's client budget. Long AI answers would often miss it.
- **Do not build `patient`** and recommend a background job always. No limit changes, but a private result for one screen then needs a queue and a table.
