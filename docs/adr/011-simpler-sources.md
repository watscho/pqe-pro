# ADR 011: sources with defaults, ordinary REST services and weak dependencies

Date: 24 December 2026. Status: **accepted** by the owner and implemented on `codex/simpler-sources`. Not released.

## Context

`createPqe` removed the wiring around the sources, not inside them. Four things still stand in the way. All numbers come from today's code, run over real TLS on loopback unless noted.

**1. A source has 7 to 17 required fields,** and most of them are sizes that a new host cannot know. PostgreSQL also needs a `PhysicalOperations` object of its own.

**2. An ordinary REST service cannot be read.** `HttpSource` sends `POST` with JSON to one fixed address. Of 14 usual cases only that one works:

| Case                                                                 | Today                                                 |
| -------------------------------------------------------------------- | ----------------------------------------------------- |
| `GET /products/42`, or a query string                                | Not possible                                          |
| An API key instead of `Bearer`, no token, or one under 32 characters | Not possible                                          |
| A public certificate                                                 | Not possible: `ca` is required                        |
| 404 for a product without a discount                                 | The group fails instead of "not found"                |
| `application/hal+json`                                               | The group fails                                       |
| 400 for a wrong parameter, 429                                       | The group fails, and the host does not learn why      |
| More than 64 KiB, or a list of more than 200 elements                | The group fails; the long list is called invalid JSON |

**3. A weak dependency cannot be protected.** The engine has a circuit breaker and can refuse optional work when a source is busy, but no packaged source has a setting for either. A page with a fast and a weak group, 40 pages per second for 6 seconds, two calls to the weak service at once, measured in the prototype with both policies off, as today, and on:

| The weak service     |                                Today |                   With both policies |
| -------------------- | -----------------------------------: | -----------------------------------: |
| Answers after 300 ms | 4 of 240 groups ready, median 718 ms | 40 of 240 groups ready, median 33 ms |
| Never answers        |        240 calls sent, median 719 ms |          18 calls sent, median 33 ms |
| Answers 503          |                       240 calls sent |                        21 calls sent |

The first row has a simple reason. A queued call starts when the one before it times out, so it has a few milliseconds left. The service gets every request and nearly all of its work is thrown away.

The breaker also has a gap. In today's code it did not open after 36 calls that all timed out, although 20 failures are enough. When the time of a group runs out, its call counts as cancelled by us.

**4. A wrong setting stays silent.**

- PostgreSQL that does not start always says `POSTGRES_STARTUP_UNCONFIRMED`: for a closed port, a server without TLS, and by the code also for a wrong password, a missing marker or a table without row-level security.
- MySQL, Redis, gRPC and an `HttpSource` with `local_io` check nothing at startup. A wrong password or certificate makes every group fail as `UPSTREAM_ERROR`, which counts as an outage and is not reported to `onError`.

## Decision

**1. Every size has a default.** What remains is the address, the credentials and the proofs that PQE cannot invent.

| Source           | Required today | Required then                                                                                      |
| ---------------- | -------------: | -------------------------------------------------------------------------------------------------- |
| `HttpSource`     |             11 | 4: `id`, `endpoint`, `ca`, `token`                                                                 |
| `GrpcSource`     |              7 | 3: `id`, `endpoint`, `ca`                                                                          |
| `RedisSource`    |             10 | 5: `id`, `host`, `servername`, `ca`, `tenants`                                                     |
| `MysqlSource`    |             11 | 5: `id`, `serverId`, `host`, `ca`, `tenants`                                                       |
| `PostgresSource` |             17 | 9: `id`, `serverId`, `host`, `database`, `user`, `password`, `ca`, `expectedMajor`, `rlsRelations` |

- Defaults: `capacity` 8 for HTTP and 6 for the others; `rootReserve` a quarter of it, at least 1; `maxQueuedTasks` 32; `maxDurationMs` 1500; `cleanupMs` 1000; `maxBodyBytes` 64 KiB; the usual port. They lie inside the present limits, which do not change. `pqe.explain()` shows the result.
- `HttpSource` and `PostgresSource` also accept the argument that `createPqe` passes to `sources`. It holds the clock, the generation and the authority. `PostgresSource` then creates its own `PhysicalOperations`.
- PostgreSQL keeps `serverId`, `expectedMajor` and `rlsRelations`. They prove which server answers and that tenants are separated; a guess would be worth nothing. The guide gets the few SQL statements that a database needs, which today are only on an internal page.
- The exported schemas and types stay strict. The constructor fills in the defaults before the check, so complete configurations behave as today.

**2. `RestSource` in `@pqe-pro/source-http`** reads JSON from one service through registered routes.

```ts
const pqe = await createPqe({
  // …
  sources: (host) => [
    new RestSource(
      {
        id: "shop",
        url: "https://shop.internal.example/api",
        token: () => currentToken(), // or a string, or headers: { "x-api-key": key }
        routes: { product: "GET /products/{id}", prices: "GET /prices", search: "POST /search" },
      },
      host,
    ),
  ],
});

// In a loader:
const prices = await context.call("shop", { route: "prices", query: { ids: args.ids } }, priceList);
```

- **A value fills a place in a route and never changes the route.** It is encoded, and a value with a `.` or `..` segment is refused, because servers and URL parsers resolve it into another path. The host, the method and the route text are fixed at startup. An unknown route, a missing value or a body on `GET` is reported to the host.
- **404 gives `null`.** A loader that expects it writes `schema.nullable()` and returns `not_found`. Without that, the group fails and the host is told, so a wrong address never looks like missing data.
- **`ca` is optional.** Without it, the public authorities of Node apply. Verification cannot be turned off.
- `GET` and `POST` only, no redirects, no retries, one call per group and 64 KiB per answer, as everywhere. `application/*+json` is accepted. A `token` function must not wait; the host renews the token in the background.

This changes two sentences of [the security rules](../engineering/security.md#upstream-http-calls): "no request value ever chooses a path" becomes "a request value fills only a registered place", and the authority is explicit or public.

**3. `profile: "scarce"`** for a dependency that is slow, small or often down. Every value can be replaced.

| Setting             | Standard  | `scarce`                                                                |
| ------------------- | --------- | ----------------------------------------------------------------------- |
| `capacity`          | 8 or 6    | 2                                                                       |
| `rootReserve`       | A quarter | 0                                                                       |
| `maxQueuedTasks`    | 32        | 0                                                                       |
| `optionalAdmission` | `queue`   | `reject_if_busy`: the group is `skipped` at once                        |
| `breaker`           | None      | 20 calls, half of them failed, 5 seconds pause, as in the specification |
| `failureScope`      | `engine`  | `source`; the start fails if a root or an authorization uses it         |

`breaker` and `optionalAdmission` become settings of all six sources. **The breaker then also counts a call whose group or root ran out of time.** A request that the client cancelled still counts as nothing.

**4. The source says why, if the host can fix it.** An `UPSTREAM_ERROR` gets a cause, and [ADR 010](010-errors-of-host-code.md) reports it, when the service answers that our request is wrong. Outages stay unreported. The public code does not change.

| Source             | Reported                                                                                                     | Text that goes to the host                            |
| ------------------ | ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------- |
| HTTP, REST         | 3xx and 4xx except 408 and 429; a refused certificate                                                        | `HTTP 400: GET /prices`, or the code of the TLS error |
| MySQL              | A closed list: unknown column or table, syntax, no access                                                    | Code and message; for access only the code            |
| gRPC               | `INVALID_ARGUMENT`, `PERMISSION_DENIED`, `UNIMPLEMENTED`, `UNAUTHENTICATED`                                  | Status and method, never the service's text           |
| Redis              | `NOAUTH`, `WRONGPASS`, `NOPERM`, `WRONGTYPE`                                                                 | The code                                              |
| PostgreSQL startup | Connection, TLS, password, database; which of user, database, marker and version differs; row-level security | Error code, SQLSTATE and message, or the names        |

- These failures stop counting as failures of the service in the breaker; 408 and 429 start to.
- MySQL needs a list of codes, not the SQLSTATE class: [class 42 also holds "too many connections of this user"](https://dev.mysql.com/doc/mysql-errors/8.4/en/server-error-reference.html), which is overload. Statements are sent prepared, so a message quotes the registered text and no parameter.
- A list of more than 200 elements is reported as a limit, not as invalid JSON.

## Evidence

A prototype outside the repository, in a copy of the sources: two new files of about 350 lines and small changes in nine others. It type-checks with all present callers unchanged, and the 1385 existing tests of the engine, the sources and the facade pass unchanged.

- **REST:** 33 cases over TLS, among them path traversal, injection into the query, wrong routes, tokens, API keys and foreign certificates. One call to a public service works without `ca`.
- **A card** with a product and a missing discount gives `not_found`; the same loader without `nullable()` gives one report.
- **`scarce`:** the table above. After 4 seconds of 503 the service recovers, the breaker closes by itself and the groups are ready again: 20 failed calls instead of 155.
- **Breaker:** with timeouts counted it opens after 23 or 24 calls in three runs; before, never in 36.
- **Reasons:** gRPC, Redis, HTTP and two failed PostgreSQL starts were tried. **Not tried:** MySQL and PostgreSQL with a real server, because both run only in CI. The implementation has to prove them there.

**The implementation** repeats these cases as tests in the repository:

- `tests/rest-source.test.ts`: the REST cases over TLS, connections that survive a 404, and a page with a hanging `scarce` service. Of nine groups four time out, two are skipped as busy and three by the breaker; the other group of the page is always ready.
- `tests/source-settings.test.ts`: complete configurations are unchanged, and the profiles.
- `tests/pro-source-breaker.test.ts`: timeouts open the breaker and reopen it after a failed probe; a cancelled call, an answer that had arrived and a refused request do not.
- `tests/pro-postgres-pool-readiness.test.ts` and the component suites of gRPC, Redis, MySQL and PostgreSQL: the reasons. The real MySQL 8.4 and PostgreSQL 17 and 18 run in CI.

Three things were found on the way. A driver timeout and a failed PostgreSQL statement had no category, so they would not have counted for the breaker. `HttpSource` reported `INVALID_JSON` when the last part of an answer broke the size limit. And the documentation site showed lists and tables as raw Markdown.

## What changes for existing users

- Complete configurations keep their sizes and behaviour.
- An own adapter with a `breaker` sees it open on timeouts too. That goes into the changelog.
- More failures reach `onError`, which is not released yet.

## Risks

- **The defaults were not measured under real load.** They are the values of the reference and the examples. A PostgreSQL source opens 7 connections per process, a MySQL source up to 12. The guide says so.
- **`scarce` skips under light bursts** as well: with two places the third simultaneous page has no such group. That is its purpose; `capacity` raises it.
- **Error texts of a database can name tables and accounts.** They go to the host only. MySQL access errors are cut to the code, because their text names the account.

## Not covered

- **One request per row.** A list of 18 rows needs a service that takes several IDs. A group has one call, and hidden fan-out is forbidden. A `card` has one row and works with `GET /products/{id}`.
- **The token of the user.** PQE drops the evidence after the identity step and hands loaders none. Services that need it need a design of their own.
- **Answers above 64 KiB.** The limit is part of the memory plan. Ask the service for fewer fields or rows.
- **A check of every source at startup.** It would send traffic to the service and stop the start when a weak one is down. The reasons of point 4 appear on the first request instead. For the same cause PostgreSQL with `scarce` still has to be up at the start.
- **Replacing `HttpSource`.** It stays for providers that prove settlement and for existing hosts.

## Alternatives

| Alternative                                        | Why not                                                                                           |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Let the loader pass a path as text                 | One forgotten encoding lets an ID from the browser choose another route                           |
| More options in `HttpSource`                       | Its input is the body itself, so a route would have no place to stand                             |
| Let the host pass its own `fetch`                  | PQE could not prove that a cancelled call has ended, nor limit the answer while reading           |
| Treat 404 as an error, as today                    | Common services answer so for "has none", and the client could not tell it from a failure         |
| Treat 404 as "not found" without asking the loader | A wrong address would look like missing data                                                      |
| `scarce` as the default                            | A healthy service would skip groups that only had to wait 20 ms                                   |
| A shorter `maxDurationMs` in `scarce`              | The engine refuses queries whose groups may take longer, so every such query would have to change |
| Count timeouts only in `scarce`                    | Two meanings of one breaker                                                                       |

## Implementation plan

1. Shared defaults and the profile, then `breaker` and `optionalAdmission` in all sources; tests that a complete configuration is unchanged.
2. `RestSource` with the cases above as tests, and connections that survive a 404.
3. The breaker and timeouts, with the three weak services as a test.
4. Reasons per source: HTTP, gRPC and Redis locally; MySQL 8.4 and PostgreSQL 17 and 18 in CI.
5. Board on `RestSource`; guide with the PostgreSQL statements, security rules, specification, domain pages, site and changelog.
6. All checks and CI on the branch. The merge into `main` and a release need the owner.
