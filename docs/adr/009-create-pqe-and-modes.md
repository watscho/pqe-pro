# ADR 009: `createPqe()`, a mountable handler and the first modes

Date: 24 December 2026. Status: **accepted** by the owner and implemented.

## Context

The owner agreed on [the direction](../high-level-api.md): a facade with modes over the unchanged raw API. This page fixes the details. "Today" below means the state before this change. What stands in the way:

- **Wiring.** The Board example fills seven engine ports by hand, writes its own process-local authority, and orders verification, draining and closing itself. A query repeats fields that have one legal or one obvious value, such as `maxBusinessCalls: 1`.
- **No mounting.** `QueryServer` must own an HTTPS listener. The handler behind it is internal, answers every unknown route with 404, and passes only the `Authorization` header to the identity port, so a cookie session cannot be used.
- **Hidden consequences of the numbers.** With the reference limits and 50 rows only one group runs at a time, although the policy says two. The default memory budget of 128 MiB admits 3 such requests at once. `engine.memoryPlan()` reports the second if the host asks; nothing reports the first.
- **Sizes live in the shared contract.** The browser checks answers against `contract.limits`. A mode that only the server knows would send large `card` values that the browser refuses with `PROTOCOL_ERROR`.

## Decision

**1. The contract names the mode.** The browser and the server then agree on the sizes.

```ts
export const boardContract = defineContract({
  id: "boards.items.v1",
  mode: "page",
  limits: { maxPageSize: 24 }, // optional; overrides single fields
  input,
  base,
  groups: { activity },
});
```

| Mode     | Rows | Item / group value | Groups at once | Required / total | For                                                   |
| -------- | ---: | -----------------: | -------------: | ---------------: | ----------------------------------------------------- |
| `page`   |   18 |      1 KiB / 768 B |              2 |    800 / 1500 ms | A list with slow details                              |
| `card`   |    1 |     8 KiB / 24 KiB |              4 |    800 / 1500 ms | One entity with widgets from several systems          |
| `enrich` |   50 |      1 KiB / 768 B |              2 |    800 / 1500 ms | Details for IDs that the caller has, authorized again |

Every mode allows four groups. A mode sets the shape; the byte budgets for events, response, buffer and materialization are calculated from it, so changing `maxPageSize` needs no second change. All values pass the same schemas as today. A contract without a mode behaves as today.

**2. `defineQuery` fills in what follows from the rest.** Existing full definitions stay valid.

| Field                                                   | Default                                                              |
| ------------------------------------------------------- | -------------------------------------------------------------------- |
| `policy`                                                | The policy of the mode, or `referencePolicy`; single fields override |
| `root.timeoutMs`                                        | `requiredDeadlineMs`                                                 |
| `groups.*.timeoutMs`                                    | `maxDurationMs - requiredDeadlineMs`: what remains after a slow root |
| `maxBusinessCalls`, `maxBatchSize`, `pageSize`          | 1, `maxPageSize`, `maxPageSize`                                      |
| `authorizationSources`, `authorizationMaxBusinessCalls` | None; 0 without sources, 1 with them                                 |

`authorize`, `identityContext` and `authorizationOutput` stay required.

- A query with `enrichment: true` may leave out `root`. Its stream and JSON routes answer 404 `QUERY_NOT_FOUND`, as for an unknown query. Today it has to define a root as well.
- A query with a mode whose groups cannot run together as its policy says is refused with `GROUPS_CANNOT_RUN_TOGETHER`. The host then allows fewer rows or smaller values, or sets `maxConcurrentGroups` to the real number.

**3. `createPqe()` in `@pqe-pro/node` builds and owns the rest.**

```ts
const pqe = await createPqe({
  memoryBytes: 1024 * 1024 * 1024,
  queries: [boardQuery],
  identity: (request) => currentUser(request), // a verified identity, or null for 401
  sources: ({ clock, generation }) => [new HttpSource({ id: "catalog", generation, ...catalog }, clock)],
});
app.use(pqe.handler); // or: await pqe.listen({ host, port, tls })
await pqe.close();
```

- **`identity` and `memoryBytes` are required.** Only the host knows them. `identity` is a function of the request or an `IdentityPort` such as `OidcIdentityPort`, which receives the `Authorization` header as today.
- **`sources` is a function**, because sources need the clock, the generation and the authority of the engine. All five adapters fit. `createPqe` verifies the sources and closes them. If the plan is invalid or one source fails to verify, it closes all of them and rejects.
- **The authority** defaults to `processAuthority`, exported by name: it records nothing beyond the process, so every limit counts per process. `authority` accepts the coordinated one.
- **`limits`, `telemetry` and `shutdown`** (2 s of draining, 5 s until the hard cutoff) can be overridden. `pqe.engine` gives access to the raw level, for example for `executeNextQuery`.
- **`close()`** refuses new requests, lets running ones finish, cancels them after the drain time, and closes the sources last. If a source has not proven that its work stopped, `close()` rejects with `DRAIN_OWNERSHIP_UNCONFIRMED` and leaves the sources open, as `QueryServer` does.

**4. The handler takes part in the host's server.** `pqe.handler(request, response, next?)` answers `POST` on the three `/v1` routes. Everything else goes to `next()`, or gets 404 without one. It never serves health or metrics; `pqe.ready` is there for the host's own health route. If a parser has already read the body, it reports `REQUEST_BODY_ALREADY_READ` to `next` and does not run the query, because the bounded parser needs the original text. `listen()` opens a server with all the connection limits of `QueryServer`.

**5. `pqe.explain()`** returns plain data: mode, limits, policy and timeouts of every query, how many groups really run at once, how many requests of the largest size fit in memory, and the sources.

## Evidence

A prototype outside the repository, in a copy of the sources. The existing server and browser code compiles with it, and all 1,459 fast tests pass unchanged.

**The Board example** passes the same end-to-end check with the same client; the React render, which does not touch the server, was left out. `engine.ts` and `server.ts` shrink from 176 to 144 lines and the engine options from seven to four. The rest is loaders and the eleven fields of the HTTP source.

**Modes.** Real HTTP requests, four groups of 200 ms each, 128 MiB. "Admitted" counts how many of 200 simultaneous requests got an answer; the others got 503.

| Query                        | Groups at once |    Answer after | Expected by `explain()` | Admitted |
| ---------------------------- | -------------: | --------------: | ----------------------: | -------: |
| `card`, values of 24 KiB     |              4 |          223 ms |                      55 |       55 |
| `page`, 18 rows              |              2 |          417 ms |                       8 |        8 |
| `page`, 24 rows              |              2 |          417 ms |                       6 |        6 |
| `page`, 50 rows              |              1 | 712 ms, partial |                       3 |        3 |
| No mode, 1 row, small values |              2 |          413 ms |                       – |       23 |

The 50-row page lost its fourth group to the group timeout. That is why a mode refuses such a combination; 49 rows, or 50 rows with values of 700 bytes, are accepted. With 1 GiB the figures are 128 cards (the limit of executions) and 70 pages of 18 rows.

**Mounting**, in a plain Node server with a chain of middleware:

| Case                                                       | Result                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| Cookie session; no cookie; form content type               | 200 with the user's tenant; 401; 415                                     |
| Under the prefix `/api`, which the host strips             | 200                                                                      |
| Other routes, `/metrics`, `/health/ready`                  | Go to the host                                                           |
| JSON parser in front                                       | Error in the host's log. Without the check: 400, blaming the client      |
| `compression` in front (the real package, bundled by Next) | Not compressed, first event after 11 ms of 322 ms                        |
| Browser store with the shared contract; without its mode   | Complete; `PROTOCOL_ERROR`                                               |
| `close()` with running requests                            | Full answers after 113 ms; partial ones after 307 ms with a 300 ms drain |
| `close()` with a source that ignores cancellation          | Rejects, sources stay open                                               |
| Server rendering with `executeSsr`                         | Complete with a session, `AUTHENTICATION_FAILED` without                 |

**Cookies and cross-site requests.** The handler accepts only `application/json`, which a browser sends to another origin only after a CORS preflight. The host must not allow foreign origins with credentials.

**A stuck identity function.** One that never answers gives 504 after 200 ms and keeps its place until it answers. Four such requests make the engine unready. An answer after 1.8 s released the place. This is the existing rule for unproven work, but a session store makes it easier to meet: the function gets `context.signal` and must use a client with a timeout.

## What changes for existing users

Nothing at run time. In types, `RuntimeQuery.root` becomes optional, which matters only to code that reads it.

## Not covered

- **Next.js route handlers, Hono and other hosts with Web `Request` and `Response`.** The handler needs Node's request and response. Streaming with proven delivery over Web streams is a design of its own.
- **Express and Fastify themselves** were not installed for this decision. `tests/host-frameworks.test.ts` now runs the handler in Express 5 and Fastify 5: the three routes, streaming, refusals, a client that leaves and shutdown. Fastify needs no change of its parser, only an `onRequest` hook, which runs before it. Express 4 is not tested.
- **Defaults for sources**, including the `scarce` profile, and an HTTP source for ordinary REST services. Together these are the largest remaining part of the wiring.
- **The modes `search` and `patient`, and a ready-made `fleet`.**
- **Errors thrown by host code.** An exception in a loader or in `identity` gives a generic error and no log entry, as today. An error hook needs a change in the engine.
- **Starting while an optional source is down.** `createPqe` rejects.
- **Load.** The mode numbers come from the budgets above, not from measurements of a real application.

## Alternatives

| Alternative                                                         | Why not                                                                                                                                                           |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `queries: { products: { mode, definition, override } }`, as drafted | The browser would not know the sizes, and there would be a second way to define a query next to `defineQuery`                                                     |
| `deployment: "single"`, as drafted                                  | A word that changes nothing. The named authority and `explain()` say the same                                                                                     |
| Fixed byte budgets per mode                                         | Tight ones refuse a larger page until three more numbers are changed. The reference ones charge a page 17.7 MiB instead of 14.5 and a card 5.3 MiB instead of 2.2 |
| Only report groups that cannot run together                         | The 50-row page above loses a group without any error. The raw API still allows it                                                                                |
| A default for `memoryBytes`                                         | The current 128 MiB admits 8 pages at once; the ninth user gets 503                                                                                               |
| Use the body that a framework has parsed                            | Duplicate keys and the size of the original text can no longer be checked                                                                                         |
| Pass the whole request to `IdentityPort`                            | The engine accepts only plain data of up to 8 KiB as evidence, which keeps request objects out of it                                                              |
| A separate package                                                  | The facade needs only what `@pqe-pro/node` already contains                                                                                                       |

## Verification

- `tests/pro-query-modes.test.ts`: the numbers of every mode, calculated budgets that are exactly large enough, replaced single values, refusals, the defaults of `defineQuery` and their replacement, queries without a root, unchanged results for full definitions.
- `tests/pro-create-pqe.test.ts`, over real HTTP on loopback with a source held in memory: the cases of the mounting table except compression, which only the prototype covered; four groups of a card at once with the largest values; failures at startup and shutdown; `handler` and `listen()` together; the number of admitted requests equals `explain()`.
- The Board example runs on `createPqe()`. CI installs it from the packed tarballs and runs its end-to-end check over HTTPS on four Node versions. Its client is the browser store with the shared contract. `engine.ts` and `server.ts` now have 154 lines instead of 176; the prototype had 144 without comments and explicit timeouts.
- The examples of the package guide compile against the built packages. The `createPqe` example also ran once against a local HTTPS service: 200 with a session, 401 without, clean exit on `SIGTERM`.
- The change touches frozen qualification sources, which is acceptable while that programme is parked.

Two details differ from the first text of this decision. The handler and `listen()` share one drain: two separate ones would each report the requests of the other as unproven. A second start is refused with `LISTEN_NOT_AVAILABLE`.
