# High-level API

Status: **the first version is implemented and not released**: `createPqe()`, the handler and the modes `page`, `card`, `enrich`, `search` and `patient`. [ADR 009](adr/009-create-pqe-and-modes.md) has the decision, [the package guide](../packages/README.md#less-wiring-with-createpqe) the usage. Where this page differs, they are right: it keeps the first draft. On 24 December 2026 the owner agreed that integration should become easier through a facade with configurable modes, and excluded redesigning the core. This page keeps the analysis so that the work can continue from the repository.

## Problem

The public API is the raw level. A host wires seven engine ports, about ten fields per query and 11 to 18 per source, runs a separate HTTPS server, writes its own process-local authority and orders startup and shutdown by hand. An Express, Fastify or Next.js application cannot mount the engine, and the HTTP source only sends `POST` with JSON to one address.

## Direction

- **`createPqe()`** supplies the clock, encoder, telemetry default, generation, a named process-local authority, verification at startup and one `close()`. Identity is always explicit; there is no silent default.
- **A request handler** that an existing Node server can mount.
- **Modes** describe the shape of the screen, not a level of quality. Every mode keeps all guarantees.
- **`override`** changes single fields through the same validation as the raw API. It cannot disable identity checks, bounds or proof of settlement.
- **`explain()`** shows the effective settings, where each came from, the real group parallelism and how many requests fit in memory.
- **The raw API stays** as the Pro level.

```ts
const pqe = createPqe({
  memoryBytes: 1024 * 1024 * 1024,
  deployment: "single",
  identity: (request) => currentUser(request),
  sources: { catalog, legacy: { adapter: legacySource, profile: "scarce" } },
  queries: { products: { mode: "page", definition: products, override: { maxPageSize: 24 } } },
});
app.use("/v1", pqe.handler);
```

## Modes

The numbers of the first three modes follow from the budgets and were not measured under load. Those of `search` come from [a model of typing users](adr/013-search-and-patient-modes.md#evidence-for-search).

| Mode      | Screen                                                   | Rows | Groups / parallel | Required / total | Order                  |
| --------- | -------------------------------------------------------- | ---: | ----------------: | ---------------: | ---------------------- |
| `page`    | A list with slow independent details                     |   18 |             4 / 2 |    800 / 1500 ms | Implemented            |
| `card`    | One entity with widgets from several systems             |    1 |             4 / 4 |    800 / 1500 ms | Implemented            |
| `enrich`  | Details for IDs the caller already has, authorized again |   50 |             4 / 2 |    800 / 1500 ms | Implemented            |
| `search`  | A field that follows typing; each input rests for 300 ms |   10 |             4 / 2 |    800 / 1500 ms | Implemented            |
| `patient` | A card with one part that takes seconds                  |    1 |             4 / 4 |    800 ms / 20 s | Implemented, in review |

A `card` value may use up to 24 KiB. At 32 KiB the event buffer lets only three groups run at once, and at 50 rows of the reference size only one. The facade must reject or report such settings.

These are options, not modes:

- **`scarce` source profile** for a weak dependency: two slots, no queue, circuit breaker, optional work skipped when busy. Implemented in [ADR 011](adr/011-simpler-sources.md).
- **`single` or `fleet` deployment.** `fleet` needs a configured coordination service.

`patient` raises limits of three adapters, the own server and the browser store. [ADR 013](adr/013-search-and-patient-modes.md#what-patient-would-change) has the numbers, and the guide says what it needs from the browser and the proxy.

## Use cases

Collected in two rounds with GPT-6.3 Astra and checked against the code where marked. "Works" means the engine supports it, not that it was tested in such an application.

| Case                                                         | What makes it hard                                     | Today                                                                |
| ------------------------------------------------------------ | ------------------------------------------------------ | -------------------------------------------------------------------- |
| Marketplace page, customer 360 card                          | One slow system holds the whole screen                 | Works                                                                |
| Field service on a bad mobile network                        | A cut stream must not look complete                    | Works                                                                |
| Machine telemetry                                            | Missing, zero and failed are different facts           | Works                                                                |
| Documents selected in another system                         | Rights must be checked again                           | Engine works, no public browser API                                  |
| Home screen without a main entity                            | An empty root drops every group                        | Works with the user as the single root row                           |
| Microsoft Graph or GitHub batches                            | A successful response contains failed rows             | Needs a mapping in the loader                                        |
| AI assistant sending 20 reads and dropping half              | One user takes the whole capacity                      | Set [a limit per user](adr/006-active-request-limit-per-tenant.md)   |
| Salary visible to HR only                                    | The group must not exist for others                    | Needs a separate contract                                            |
| Large customer crowding out small ones                       | Fairness orders the queue, not running work (measured) | Set [a limit per tenant](adr/006-active-request-limit-per-tenant.md) |
| One PostgreSQL database per customer                         | A query names one static source                        | Not possible; MySQL maps up to 128 databases on one host             |
| Search index returns IDs, the database authorizes            | Rows vanish after pagination                           | Not possible; authorize inside the search                            |
| Stock minus reservations                                     | A group has one source call                            | Not possible; prepare a combined read model                          |
| Sorting by a price whose fees arrive later                   | The order changes after publication                    | Not possible; compute the price first                                |
| Live maps, large exports, one consistent cross-system moment | A stream, a job or a transaction                       | Out of scope                                                         |

## Order of work

1. [ADR 005](adr/005-memory-charge-by-declared-size.md): charge memory by the declared value sizes. Done.
2. [ADR 004](adr/004-optional-source-containment.md): contain the failure of an optional source. Done.
3. [ADR 006](adr/006-active-request-limit-per-tenant.md): limit the active requests of one tenant and of one user. Done.
4. [ADR 007](adr/007-server-chosen-group-order.md): the server chooses the start order of groups. Done.
5. [ADR 008](adr/008-latest-input-in-the-browser-store.md): the browser store sends only the latest input, after an optional delay per call. Done.
6. [ADR 009](adr/009-create-pqe-and-modes.md): `createPqe()`, the handler and the first modes. Done.
7. [ADR 010](adr/010-errors-of-host-code.md): errors of host code reach the host. Done.
8. [ADR 011](adr/011-simpler-sources.md): sources with defaults, REST services and weak dependencies. Done.
9. [ADR 012](adr/012-web-request-handler.md): a handler for Web `Request` and `Response`, first for Next.js. Done.
10. [ADR 013](adr/013-search-and-patient-modes.md): the modes `search`, done, and `patient`, implemented and in review.
11. Tests of the handler in Express and Fastify: [roadmap item 36](roadmap.md#high-level-api), which needs two development dependencies.
