# ADR 008: send only the latest input from the browser store

Date: 24 December 2026. Status: **proposed**. Nothing is implemented; the owner's approval is needed because `run()` stops throwing in a case that two tests pin today.

## Context

`QueryStore.run(input)` aborts the previous run and opens a request at once. A store owns at most two unsettled runs; one more `run()` throws `STORE_RUN_LIMIT`. The roadmap assumed that quick typing hits this limit. Measured over real HTTPS with the real engine in Node, Chromium and WebKit, it does not, but two other things go wrong.

**Several inputs in one turn of the event loop lose the last one.** An aborted run frees its place within about 1 ms (at most 4 ms in WebKit), but not within the same turn. In Node:

| Time between three inputs | `run()` throws | Final page belongs to an older input |
| ------------------------- | -------------: | -----------------------------------: |
| Same turn                 |       20 of 20 |                             20 of 20 |
| 1, 4, 16 or 50 ms         |        0 of 20 |                              0 of 20 |

Chromium and WebKit gave the same result, 10 of 10 in the same turn and none with 1 or 16 ms. This concerns code, not fingers: a reset of several filters, an effect that runs per changed field, a restored form. The second input wins, so the page contradicts the form. A transport whose `close` is slow causes the same for typing.

**Typing sends one request per key.** Nothing is lost in the browser, but the server starts work that nobody will see. A cancelled request also keeps its place under the [limit per user](006-active-request-limit-per-tenant.md) until its cleanup is proven, so a user can be refused because of their own earlier keys.

## Decision

**1. A busy store keeps the latest input instead of throwing.** At most two transports are open, as today. If both are taken, the new input waits, and a still newer one replaces it. It is sent as soon as a place is free. `STORE_RUN_LIMIT` remains for a disposed store.

**2. `run(input, { delayMs })` waits for the input to rest.** The request is sent only if no newer `run()` arrives within `delayMs`. The default is 0: sent at once, as today. The option belongs to the call, so a field can pass `{ delayMs: 200 }` while Enter, a button or paging in the same store sends immediately. It must be a whole number from 0 up to, but not including, `clientBudgetMs`; anything else throws `INVALID_RUN_OPTIONS`.

**3. The rest of a run keeps its meaning.**

- Every `run()` starts a new generation, aborts the previous run at once and shows `running`, also while it waits. `previousData` stays visible under the same rules.
- The client budget starts with `run()`, so waiting is included. A transport that never closes ends the waiting run with `CLIENT_DEADLINE`.
- `cancel()`, `dispose()` and a newer input end a waiting run without a request. Its `settled` resolves, its timer is cleared, and `store.settled()` waits for it.
- An input is sent at most once. There are no retries, and equal inputs are not merged.
- `diagnostics()` also reports `waitingRuns` (0 or 1).

React, Vue, Angular and Next.js hand out the same store, so they need no change.

## Evidence

A prototype outside the repository, against the real server and engine over HTTPS with an in-memory source. Ten keys per burst, eight bursts, in Node. The gap between keys varies by ±40 %. The first two columns use a fast source that stops when cancelled; the last two use a slow one that cannot stop, with three active requests per user.

| Strategy                    | Requests per burst (130 ms per key, root 80 ms) | Page after the last key | Refused with 429 (85 ms per key, root 600 ms) | Page after the last key |
| --------------------------- | ----------------------------------------------: | ----------------------: | --------------------------------------------: | ----------------------: |
| Today                       |                                            10.0 |                   85 ms |              38 of 80 keys, once the last one |                  611 ms |
| `delayMs: 150`              |                                             4.3 |                  240 ms |                                             0 |                  759 ms |
| `delayMs: 250` (right: 200) |                                             1.0 |                  338 ms |                                             0 |                  808 ms |

- **The cost** is exactly the delay: the page for the final input arrives that much later. A delay shorter than the pauses between keys saves little.
- **Bursts in one turn.** With the prototype 3, 20 and 100 runs each open three transports, one request reaches the engine, and the page belongs to the last input.
- **Random sequences.** 6,000 sequences of runs, delays, cancellations and slow closes: never more than two open transports, no input sent twice, and the last input always shown unless it was cancelled.
- **Existing tests.** 22 of the 24 tests in `tests/pro-browser-store.test.ts` pass on the prototype. The other two assert the old exception; see below.

- **Real browsers.** Four bursts with 60 to 110 ms between keys and the slow source, sent today and with `delayMs: 200`:

  | Browser  | Refused with 429 today | Refused with the delay | Requests admitted, today and with the delay | Complete after the last key, today and with the delay |
  | -------- | ---------------------: | ---------------------: | ------------------------------------------: | ----------------------------------------------------: |
  | Chromium |               17 of 40 |                      0 |                                    23 and 4 |                                  about 765 and 965 ms |
  | WebKit   |               16 of 40 |                      0 |                                    24 and 4 |                                  about 775 and 967 ms |

- **Waiting runs.** Cancel, disposal, a replacement and the end of the budget each end a waiting run without a request and leave no timer.

The bursts are synthetic, not recorded from people. Firefox was not measured.

## Not covered

- **The server's cleanup is invisible to the client.** With a small `principalRequests` a user can still be refused after quick changes without a delay. Use `delayMs` for typing and leave room for a few cancelled requests in the limit.
- **Several stores on one page** do not know of each other.

## Alternatives

| Alternative                                            | Why not                                                                                                                                                                                                                              |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Leave the delay to the host                            | Possible today with a timer. But the old request runs on until the timer fires, the snapshot does not say `running`, and every host must clear the timer on cancel, unmount and disposal                                             |
| Finish the current request, then send the latest input | Never more than one request at a time, but 6.6 requests per burst instead of 1.0 to 4.3, seven pages for outdated inputs, and with a root of 400 ms the final page came after 855 ms, not 412 ms today or 561 ms with `delayMs: 150` |
| `delayMs` as an option of the store                    | One store often serves both typing and buttons. A mode of the planned facade can still set a default                                                                                                                                 |
| Raise the limit of two runs                            | Moves the exception and allows more open requests                                                                                                                                                                                    |
| Keep the exception and add a switch                    | The exception loses the user's last input; no host was found that needs it                                                                                                                                                           |
| Do not count cancelled requests on the server          | Their work still runs; [ADR 006](006-active-request-limit-per-tenant.md) decided that capacity needs proof                                                                                                                           |

## Implementation plan

1. **Tests first**, in `tests/pro-browser-store.test.ts`: bursts, replacement while waiting, delay and rest, cancel, disposal and budget while waiting, synchronous callbacks that call `run()` again, random sequences, no timer or listener left. Two existing assertions change because they pin the exception: the third `run()` in "browser store rejects stale generations and bounds unsettled replacement ownership" and in "rapid replacements keep one page until the current initial, without merging patches". Both tests keep checking that a third transport never opens while two are closing.
2. **Code**: `src/browser/store.ts` only.
3. **Real boundary**: typing in a real browser in the existing CI browser job, counting the requests that reach the server.
4. **Documents**: specification §17.2 and §17.4, [protocol and clients](../domains/protocol-and-clients.md), the package readme with a search field, the site reference and error guide, the changelog.

Checks: `npm run check`, `npm test`, `npm run check:spec`, `npm run build:docs`, then CI.
