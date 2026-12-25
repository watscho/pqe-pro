# Progressive Query Engine

[Homepage](https://watscho.github.io/pqe-pro) · [Quick start](https://watscho.github.io/pqe-pro/docs.html) · [Runnable examples](https://watscho.github.io/pqe-pro/docs.html#runnable-examples) · [API reference](https://watscho.github.io/pqe-pro/docs.html#api)

Progressive Query Engine (PQE) runs registered queries under strict deadlines and streams their results progressively as newline-delimited JSON (NDJSON) to browsers, including React, Next.js, Vue and Angular clients. It never loses track of the physical work it starts: a timeout or a cancellation does not count as proof that a database statement or an HTTP call stopped.

A page often needs one required result quickly and several optional, slower ones, for example a product list from PostgreSQL and delivery terms from a slow HTTP provider. PQE answers with one `initial` event carrying the required page, at most one `patch` per optional group, then one `complete`. A stream that ends without `complete` is an interruption, never a short success.

PQE requires Node 22.12 or later. The packages are ES modules with TypeScript declarations; [CommonJS applications can load them too](#commonjs-and-typescript). Framework bindings also require a Node version supported by the host framework. For example, Angular 22.3.2 requires Node `^22.22.3 || ^24.15.0 || >=26.0.0`.

Version 0.8.0 adds [`createPqe()`](#less-wiring-with-createpqe) with ready-made modes, handlers for Express, Fastify and [Next.js](#nextjs-app-router), [`RestSource`](#a-rest-service) and [limits per tenant](#keeping-one-busy-tenant-from-crowding-out-the-others). Read [what changes for existing code](https://watscho.github.io/pqe-pro/docs.html#migration-guide) before upgrading from 0.7. When upgrading from before 0.6.0, add a `"redis"` case to any exhaustive switch on `SourceAdapter.kind`.

Version 0.8.1 repairs the installation of a single package with npm, shares one copy of `zod` with your application and stops servers without waiting for open connections.

Version 0.8.2 repairs the breaker of the sources, which missed some timeouts in 0.8.0 and 0.8.1.

Version 0.9.0 adds [`MongodbSource`](#mongodb) and [`GraphqlSource`](#a-graphql-service), runs up to four groups of a request at once while their sources are free, and reserves about half as much memory per request. Read [what to check](https://watscho.github.io/pqe-pro/docs.html#migration-guide) before upgrading from 0.8.

## Packages

Install only what a host needs. Sibling packages depend on each other with exact versions, so keep all `@pqe-pro/*` packages of one application on the same version.

| Package                                                                              | Use it for                                                                                                                                                                 |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@pqe-pro/core`](https://www.npmjs.com/package/@pqe-pro/core)                       | The engine, query and contract definitions, the ports a host implements; `@pqe-pro/core/protocol`; `@pqe-pro/core/telemetry`.                                              |
| [`@pqe-pro/node`](https://www.npmjs.com/package/@pqe-pro/node)                       | [`createPqe()`](#less-wiring-with-createpqe), the Node HTTPS query server (NDJSON, JSON and enrichment routes), the NDJSON encoder and the monotonic clock.                |
| [`@pqe-pro/oidc`](https://www.npmjs.com/package/@pqe-pro/oidc)                       | OIDC/JWT identity verification behind the engine's identity port.                                                                                                          |
| [`@pqe-pro/source-postgres`](https://www.npmjs.com/package/@pqe-pro/source-postgres) | The PostgreSQL source adapter (PostgreSQL 17 or 18, `pg` driver).                                                                                                          |
| [`@pqe-pro/source-http`](https://www.npmjs.com/package/@pqe-pro/source-http)         | Bounded HTTPS sources: [`RestSource`](#a-rest-service) for ordinary JSON services, [`GraphqlSource`](#a-graphql-service) for GraphQL, `HttpSource` for one fixed endpoint. |
| [`@pqe-pro/source-grpc`](https://www.npmjs.com/package/@pqe-pro/source-grpc)         | Bounded unary gRPC calls to Protobuf services over verified TLS.                                                                                                           |
| [`@pqe-pro/source-redis`](https://www.npmjs.com/package/@pqe-pro/source-redis)       | [Redis GET and HMGET](#redis-reads) over verified TLS.                                                                                                                     |
| [`@pqe-pro/source-mysql`](https://www.npmjs.com/package/@pqe-pro/source-mysql)       | MySQL 8.4 source with tenant-specific readers, bounded results and active cancellation.                                                                                    |
| [`@pqe-pro/source-mongodb`](https://www.npmjs.com/package/@pqe-pro/source-mongodb)   | [MongoDB](#mongodb) 7.0, 8.0, 8.3 and 9.0 with one reader per tenant and active cancellation. From 0.9.0.                                                                  |
| [`@pqe-pro/coordination`](https://www.npmjs.com/package/@pqe-pro/coordination)       | Coordination of capacity and authority between processes, with a PostgreSQL store, its ledger DDL and settlement probes.                                                   |
| [`@pqe-pro/provider-http`](https://www.npmjs.com/package/@pqe-pro/provider-http)     | [HTTPS provider](#an-https-provider) with a durable PostgreSQL ledger.                                                                                                     |
| [`@pqe-pro/browser`](https://www.npmjs.com/package/@pqe-pro/browser)                 | The browser query store and its fetch transport. No Node or server code.                                                                                                   |
| [`@pqe-pro/react`](https://www.npmjs.com/package/@pqe-pro/react)                     | React hooks over the browser store. React 18.3 or 19 is a peer dependency.                                                                                                 |
| [`@pqe-pro/next`](https://www.npmjs.com/package/@pqe-pro/next)                       | [Next.js App Router](#nextjs-app-router) with Next.js 16.5.1 or later in the 16 line and React 19 as peers.                                                                |
| [`@pqe-pro/vue`](https://www.npmjs.com/package/@pqe-pro/vue)                         | Vue 3 composables over the browser store. Vue 3.5.47 or later in the Vue 3 line is a peer dependency.                                                                      |
| [`@pqe-pro/angular`](https://www.npmjs.com/package/@pqe-pro/angular)                 | Angular 22 signals and dependency injection over the browser query store.                                                                                                  |

```sh
# A Node query server
npm install @pqe-pro/core @pqe-pro/node @pqe-pro/source-postgres zod
# A React client
npm install @pqe-pro/core @pqe-pro/browser @pqe-pro/react zod
```

Name every `@pqe-pro` package, as above. Up to 0.8.0, npm does not install the packages that another one needs, and the first import fails with `ERR_MODULE_NOT_FOUND`.

**One copy of zod.** The packages work with `zod` 4.4.0 or newer in the 4.x line and then share the copy of your application. With an older version they install their own beside it. Write `import * as z from "zod"`, as the examples here do: with `import { z }`, esbuild keeps all of `zod`, and the browser code of the Board example grows from 35 to 101 KB with gzip.

**Yarn 1 and PostgreSQL.** If the import of `@pqe-pro/source-postgres` fails with `UNSUPPORTED_POSTGRES_DRIVER_DEPENDENCIES`, Yarn 1 installed a newer part of the driver than the tested one. Add `"resolutions": { "pg-pool": "3.14.0", "pg-protocol": "1.16.1" }` to your `package.json`.

## A query

A query has a public contract, shared by server and client, and a server-side definition that owns authorization and data loading. Schemas are [Zod](https://zod.dev) schemas; every external value is validated before it is published. A schema has to give the same answer for the same value, because PQE does not ask it again about a value that it has already checked and frozen. Put rules that depend on the time or on other data into a loader.

This section wires every part by hand and works with every version. [`createPqe()`](#less-wiring-with-createpqe) does the wiring for you.

```ts
// contract.ts: shared by server and client
import * as z from "zod";
import { defineContract } from "@pqe-pro/core/protocol";

export const boardContract = defineContract({
  id: "boards.items.v1",
  input: z.strictObject({ board: z.string().min(1).max(64), size: z.number().int().min(1).max(50) }),
  base: z.strictObject({ id: z.string(), title: z.string() }),
  groups: { activity: z.strictObject({ count: z.number().int().nonnegative() }) },
});
```

```ts
// server.ts
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as z from "zod";
import { defineQuery, QueryRegistry, GenericQueryEngine, referencePolicy } from "@pqe-pro/core";
import { ndjsonEncoder, systemClock, QueryServer } from "@pqe-pro/node";
import { HttpSource } from "@pqe-pro/source-http";
import { boardContract } from "./contract.ts";

// What the upstream service answers; every external value is validated.
const items = z.strictObject({ items: z.array(z.strictObject({ id: z.string(), title: z.string() })) });
const counts = z.strictObject({ counts: z.record(z.string(), z.number().int().nonnegative()) });

const query = defineQuery({
  contract: boardContract,
  policy: referencePolicy,
  // What the trusted identity carries, and what authorization hands to the loaders.
  identityContext: z.strictObject({ role: z.enum(["viewer", "editor"]) }),
  authorizationOutput: z.strictObject({ board: z.string() }),
  authorizationSources: [],
  authorizationMaxBusinessCalls: 0,
  async authorize(request, context) {
    return { board: context.identity.context.role === "editor" ? request.input.board : "public" };
  },
  pageSize: (input) => input.size,
  // The required part: answered in the `initial` event or not at all. Loaders reach data only
  // through `context.call` on a registered source, which owns the physical request.
  root: {
    source: "catalog",
    timeoutMs: 700,
    maxBusinessCalls: 1,
    async load(input, context) {
      const page = await context.call("catalog", { kind: "items", board: context.authorized.board, size: input.size }, items);
      return { items: page.items, pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  // An optional group: one `patch` per group, with a ready, unavailable or failed state per row.
  groups: {
    activity: {
      source: "catalog",
      timeoutMs: 900,
      maxBatchSize: 50,
      maxBusinessCalls: 1,
      async load(args, context) {
        const answer = await context.call("catalog", { kind: "activity", board: context.authorized.board, ids: args.ids }, counts);
        return args.ids.map((id) => {
          const count = answer.counts[id];
          return count === undefined
            ? { id, result: { status: "unavailable" as const, reason: "not_found" as const } }
            : { id, result: { status: "ready" as const, value: { count } } };
        });
      },
    },
  },
});

// An upstream HTTPS JSON service; PostgresSource from @pqe-pro/source-postgres is the other adapter.
const catalog = new HttpSource(
  {
    id: "catalog",
    generation: randomUUID(),
    endpoint: "https://catalog.internal.example/catalog",
    ca: readFileSync("catalog-ca.pem", "utf8"),
    token: process.env.CATALOG_TOKEN ?? "",
    capacityScope: "local_io",
    capacity: 8,
    rootReserve: 2,
    maxQueuedTasks: 32,
    maxDurationMs: 1000,
    maxBodyBytes: 16384,
  },
  systemClock,
);

const engine = new GenericQueryEngine({
  registry: new QueryRegistry([query]),
  clock: systemClock,
  encoder: ndjsonEncoder(),
  sources: [catalog],
  // Trusted identity comes only from server-side authentication, for example OidcIdentityPort.
  identity: {
    sources: [],
    maxBusinessCalls: 0,
    async resolve() {
      return { tenantId: "tenant", principalId: "user", authScopeVersion: "1", context: { role: "editor" } };
    },
  },
  // Admission of physical operations; @pqe-pro/coordination provides one shared between processes.
  authority: {
    healthy: () => true,
    async begin(context, sourceId) {
      return { operationId: context.operationId, sourceId, generation: "local" };
    },
    async acquired() {},
    async settle() {},
  },
  telemetry: { emit() {} },
});

await catalog.verify();
const server = new QueryServer(engine, {
  tls: { cert: readFileSync("server.pem", "utf8"), key: readFileSync("server-key.pem", "utf8") },
  drainMs: 2000,
  hardCutoffMs: 5000,
});
await server.listen("127.0.0.1", 8443);
// POST /v1/query/ndjson streams events; POST /v1/query/json answers once; GET /health/ready.
```

A complete runnable version, with a small upstream service, a Node client and server-side rendering, is [examples/board](https://github.com/watscho/pqe-pro/tree/main/examples/board) in the repository.

## Less wiring with createPqe

`createPqe` in `@pqe-pro/node` builds the engine of the previous section. It verifies the sources, refuses to start when one fails, and closes them at the end. You supply the queries, the sources, the identity of a request and a memory budget. It needs 0.8.0 or later.

```ts
// items-contract.ts: shared by server and client
import * as z from "zod";
import { defineContract } from "@pqe-pro/core/protocol";

export const itemsContract = defineContract({
  id: "items.list.v1",
  mode: "page",
  limits: { maxPageSize: 24 }, // optional: replaces single values of the mode
  input: z.strictObject({ board: z.string().min(1).max(64) }),
  base: z.strictObject({ id: z.string(), title: z.string() }),
  groups: { activity: z.strictObject({ count: z.number().int().nonnegative() }) },
});
```

```ts
// mounted-server.ts
import { createServer, type IncomingMessage } from "node:http";
import * as z from "zod";
import { defineQuery } from "@pqe-pro/core";
import { createPqe } from "@pqe-pro/node";
import { RestSource } from "@pqe-pro/source-http";
import { itemsContract } from "./items-contract.ts";

// Your own session lookup. It must settle, so use a client with a timeout.
declare function findSession(
  cookie: string | undefined,
  signal: AbortSignal,
): Promise<{ tenant: string; user: string; role: string } | null>;

async function currentUser(request: IncomingMessage, context: { readonly signal: AbortSignal }) {
  const session = await findSession(request.headers.cookie, context.signal);
  return session
    ? { tenantId: session.tenant, principalId: session.user, authScopeVersion: "1", context: { role: session.role } }
    : null; // answers 401
}

const items = z.strictObject({ items: z.array(z.strictObject({ id: z.string(), title: z.string() })) });
const counts = z.strictObject({ counts: z.record(z.string(), z.number().int().nonnegative()) });

const itemsQuery = defineQuery({
  contract: itemsContract,
  identityContext: z.strictObject({ role: z.string() }),
  authorizationOutput: z.strictObject({ board: z.string() }),
  async authorize(request, context) {
    return { board: context.identity.context.role === "editor" ? request.input.board : "public" };
  },
  root: {
    source: "catalog",
    async load(_input, context) {
      const page = await context.call("catalog", { route: "items", path: { board: context.authorized.board } }, items);
      return { items: page.items, pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  groups: {
    activity: {
      source: "catalog",
      async load(args, context) {
        const answer = await context.call("catalog", { route: "activity", query: { id: args.ids } }, counts);
        return args.ids.map((id) => {
          const count = answer.counts[id];
          return count === undefined
            ? { id, result: { status: "unavailable" as const, reason: "not_found" as const } }
            : { id, result: { status: "ready" as const, value: { count } } };
        });
      },
    },
  },
});

const pqe = await createPqe({
  memoryBytes: 1024 * 1024 * 1024,
  queries: [itemsQuery],
  identity: currentUser,
  sources: (host) => [
    new RestSource(
      {
        id: "catalog",
        url: "https://catalog.example.com/api",
        token: process.env.CATALOG_TOKEN ?? "",
        routes: { items: "GET /boards/{board}/items", activity: "GET /activity" },
      },
      host,
    ),
  ],
});

// Your existing server. Express and Fastify: see "In an existing server" below.
const server = createServer((request, response) => {
  pqe.handler(request, response, (error) => {
    response.writeHead(error ? 500 : 404).end();
  });
});
server.listen(3000);

process.once("SIGTERM", () => {
  server.close();
  pqe.close().catch((error: unknown) => {
    console.error("shutdown", error);
    process.exitCode = 1;
  });
});
```

### Errors in your code

An exception in `currentUser`, `authorize` or a loader never reaches the client: it gets a fixed code, and a failed group does not even change the status 200. `createPqe` therefore writes these errors to `console.error`, at most three per query, stage and group in ten seconds. To send them to your own logger, pass `onError`:

```ts
// on-error.ts
import type { ErrorReport } from "@pqe-pro/core";

export function onError({ error, requestId, query, stage, group }: ErrorReport) {
  console.error(JSON.stringify({ requestId, query, stage, group, error: String(error) }));
}
```

- **`requestId`** is the one that the client sees in `x-pqe-request-id`, in the problem document and in every event.
- **Reported** are exceptions, results that do not match your schemas, and [requests that a source rejects as wrong](#when-a-source-refuses-your-request). `error.cause` often holds the reason.
- **Not reported** are 401, 403, overload, timeouts and upstreams that are down; [telemetry](#http-terminal-observations) counts them. An error after a timeout or after the client has left is dropped.
- **Do not log all properties of an error.** HTTP clients attach the request with its credentials. The default log writes only messages and stacks, which can still contain data.
- `onError` runs inside the request, so it must be quick. Its own errors are ignored. An engine that you build yourself takes the same option and logs nothing without it.

### Choosing a mode

A mode describes a screen. It sets the number of rows, the size of the values and the policy. The byte budgets for events, response and buffer are calculated from them. The browser reads the same contract, so both sides agree on the sizes.

| Mode      | For                                                                    | Rows | One row / one group value | Groups at once | Page / whole answer |
| --------- | ---------------------------------------------------------------------- | ---: | ------------------------: | -------------: | ------------------: |
| `page`    | A list with slow details                                               |   18 |             1 KiB / 768 B |         2 to 4 |    800 ms / 1500 ms |
| `card`    | One entity with widgets from several systems                           |    1 |            8 KiB / 24 KiB |              4 |    800 ms / 1500 ms |
| `enrich`  | Details for IDs that the caller already has, authorized again per call |   50 |             1 KiB / 768 B |         2 to 4 |    800 ms / 1500 ms |
| `search`  | Suggestions or a filter that follows typing                            |   10 |             1 KiB / 768 B |         2 to 4 |    800 ms / 1500 ms |
| `patient` | A card with one part that takes seconds                                |    1 |            8 KiB / 24 KiB |              4 |       800 ms / 20 s |

- **2 to 4 groups at once:** two always run, two more [while their source is free](#which-group-starts-first).
- **`patient`** gives one slow part up to 20 seconds without delaying the rest. [Read what it needs](#a-part-that-takes-seconds) before you use it.
- **Change single values** with `limits` in the contract and `policy` in `defineQuery`. They pass the same checks as the raw values.
- **Fields you may leave out** of `defineQuery`: `policy`; the `timeoutMs` of the root (the time for the page) and of a group (the rest of the whole answer, 700 ms); `maxBatchSize` and `pageSize` (the rows of the contract); `maxBusinessCalls`; and the two authorization fields if authorization calls no source. `authorize` always has to be written.
- **`GROUPS_CANNOT_RUN_TOGETHER`** refuses a query whose groups do not fit in the buffer side by side, for example two groups of a `page` with 50 rows. Allow fewer rows or smaller values, or set `policy: { maxConcurrentGroups: 1 }`.
- **An `enrich` query** needs `enrichment: true` and may leave out `root`. The two page routes then answer 404 for it.
- **`search`** also changes the browser: the store sends an input only after it has [rested for 300 ms](#searching-while-the-user-types).
- **Without a mode** a contract keeps the reference limits, as before.

The sizes come from the budgets, and the rest of `search` from a model of typing users. Neither was measured in a real application.

### Knowing what you get

`pqe.explain()` returns plain data that is safe to log: the limits, policy and timeouts of every query, how many groups can always run at once (`streamedTogether`), how many of its largest requests fit in memory (`requestsInMemory`), and the sources. With 128 MiB, 17 full `page` requests with four groups run at the same time; the next one gets 503. A request whose rights are being checked needs more for that moment: [choosing `memoryBytes`](#choosing-memorybytes).

### In an existing server

`pqe.handler(request, response, next)` answers `POST` on `/v1/query/ndjson`, `/v1/query/json` and `/v1/enrichment`. Everything else goes to `next()`, or gets 404 without one. It serves no health or metrics route; read `pqe.ready` in your own.

- **Mount it before any body parser.** Otherwise it passes `REQUEST_BODY_ALREADY_READ` to `next`. Its own parser needs the original text to bound its size and find duplicate keys.
- **Mounted under a prefix**, it needs the request path without that prefix. Express removes it; Fastify does not.
- **`identity`** receives the request and returns a verified user, or `null` for 401. An `IdentityPort`, such as `OidcIdentityPort`, also fits and receives the `Authorization` header. If the function never settles, the request ends after 200 ms, but its place stays taken. Four such places make the engine unready.
- **Cookies.** Only `application/json` is accepted, which a browser sends to another origin only after a CORS preflight. Do not allow foreign origins with credentials.
- **Your server keeps its own duties**: TLS, connection limits and timeouts. To have them set, call `pqe.listen({ host, port, tls })` instead. It starts an own HTTPS server, which also answers `/health/live` and `/health/ready`.
- The handler uses the request and response of Node. For Next.js route handlers, which use the Web `Request` and `Response`, there is [`pqe.fetch`](#nextjs-app-router). The request type of your `identity` function decides which of the two you get; with an `IdentityPort` write `createPqe<Request>`.

**Express 5** takes the handler as middleware. `identity` gets the same request object, so it can read what your session middleware added:

```js
const app = express();
app.use(session); // sets request.user
app.use("/api", pqe.handler); // the browser then uses /api/v1/query/ndjson
app.use(express.json()); // after the handler
```

**Fastify 5** needs a hook, because it reads the body before a route runs:

```ts
// fastify-server.ts
import Fastify from "fastify";
import type { Pqe } from "@pqe-pro/node";

export function createApp(pqe: Pqe) {
  const app = Fastify({ logger: true });
  app.addHook("onRequest", (request, reply, done) => {
    pqe.handler(request.raw, reply.raw, (error) => {
      done(error as Error | undefined);
    });
  });
  app.addHook("preClose", () => pqe.close());
  return app;
}
```

- **Add the hook to the root instance.** Inside a plugin it does not see these paths, which are not routes of Fastify.
- **`identity` gets the raw request**, without what plugins add to Fastify's own. Read the session from its cookie.
- **Headers from `reply.header()` are not sent** with these answers. Use `reply.raw.setHeader()`.
- **`preClose`, not `onClose`**, which waits for the running requests first.

### Stopping

`pqe.close()` refuses new requests, lets the running ones finish for 2 seconds, then cancels them, cuts the rest after 5, and closes the sources last. Connections that clients keep open without a running request do not delay it. Change the times with `shutdown`. If a source cannot prove that its work has ended, `close()` rejects with `DRAIN_OWNERSHIP_UNCONFIRMED` and leaves the sources open. Report it before the process exits.

### What stays by hand

- **Limits count per process.** `authority` defaults to `processAuthority`, which keeps no record outside the process. Pass one from `@pqe-pro/coordination` to share capacity between processes.
- **`limits`** changes the limits of the engine, for example [`tenantRequests`](#keeping-one-busy-tenant-from-crowding-out-the-others), and **`telemetry`** takes a [collector](#metrics-with-opentelemetry).
- **`pqe.engine`** is the raw engine, for example for `executeSsr` or `executeNextQuery`.

## Sources

A source needs its address, its credentials and what proves that the right server answers. Everything else has a default. This section needs 0.8.0 or later; earlier versions require every field of the configuration.

| Source           | Required fields                                                                                             | Capacity |
| ---------------- | ----------------------------------------------------------------------------------------------------------- | -------: |
| `RestSource`     | `id`, `url`, `routes`                                                                                       |        8 |
| `GraphqlSource`  | `id`, `url`, `operations`                                                                                   |        8 |
| `HttpSource`     | `id`, `endpoint`, `ca`, `token`                                                                             |        8 |
| `GrpcSource`     | `id`, `endpoint`, `ca`, and the methods                                                                     |        6 |
| `RedisSource`    | `id`, `host`, `servername`, `ca`, `tenants`, and the lookups                                                |        6 |
| `MysqlSource`    | `id`, `serverId`, `host`, `ca`, `tenants`, and the statements                                               |        6 |
| `MongodbSource`  | `id`, `hosts`, `tenants`, and the queries; `ca` for a private authority                                     |        6 |
| `PostgresSource` | `id`, `serverId`, `host`, `database`, `user`, `password`, `ca`, `expectedMajor`, `rlsRelations`, statements |        6 |

- **Other defaults:** a quarter of the capacity, at least one slot, is kept for the page; 32 calls may wait; a call may take 1500 ms, and up to 20,000 ms in the four service sources if you set it. `pqe.explain()` shows the result, and every field you set wins.
- **Capacity costs connections.** A full `PostgresSource` holds 7 connections per process and a `MysqlSource` or `MongodbSource` opens up to 12. Multiply by the number of processes before you raise it.
- The defaults are the values of the reference deployment. They were not measured in your application.

### A REST service

`RestSource` reads JSON through routes that you register at startup. A loader names the route and supplies the values:

```ts
// shop.ts
import type { SourceHost, TaskContext } from "@pqe-pro/core";
import { RestSource, type RestCall } from "@pqe-pro/source-http";
import * as z from "zod";

declare function currentToken(): string;

export const shop = (host: SourceHost) =>
  new RestSource(
    {
      id: "shop",
      url: "https://shop.example.com/api",
      token: () => currentToken(), // or a string, or headers: { "x-api-key": key }
      routes: { discount: "GET /products/{id}/discount", prices: "GET /prices" },
    },
    host,
  );

const discount = z.strictObject({ percent: z.number() });

export async function loadDiscount({ ids }: { readonly ids: readonly string[] }, context: TaskContext<unknown>) {
  const id = ids[0] ?? "";
  const call: RestCall = { route: "discount", path: { id } };
  const value = await context.call("shop", call, discount.nullable()); // null is a 404
  return value === null
    ? [{ id, result: { status: "unavailable" as const, reason: "not_found" as const } }]
    : [{ id, result: { status: "ready" as const, value } }];
}
```

- **Values never change a route.** They are encoded, and a value such as `..` is refused. A list in `query` repeats its name: `{ id: ["1", "2"] }` becomes `?id=1&id=2`; `null` leaves the name out.
- **404 gives `null`.** Accept it with `nullable()` only where missing data is normal. Otherwise the group fails and the error is reported, so a wrong address does not look like missing data.
- **`GET` and `POST` only**, `POST` with a `body` for searches. There are no redirects and no retries, and an answer has at most 64 KiB and 200 elements per list. Use it for reading.
- **Ask the service for few fields.** An answer may hold at most 4096 object keys and 16384 values, counted before your schema drops anything. A list of 200 orders with 20 fields each fits. Above that the page or group fails, and `onError` receives `JSON_KEY_LIMIT` or `DTO_NODE_LIMIT`. Up to 0.8.2 the limits were lower for few rows: a `card` could not read 33 orders with ten fields.
- **`ca`** is needed only for a private certificate authority.
- **A `token` function must not wait.** Renew the token in the background and return the current one.
- **One call per group.** For a list, the service must accept several IDs in one request. A `card` has one row and works with `/products/{id}`.
- **The token of the user is not available** in a loader. Send the verified user or tenant ID if the service trusts your server.

### A GraphQL service

`GraphqlSource` reads through queries that you register at startup. A loader names the query and supplies the variables. It needs 0.9.0 or later.

```ts
// catalog.ts
import type { SourceHost, TaskContext } from "@pqe-pro/core";
import { graphqlErrorAt, graphqlPartial, GraphqlSource } from "@pqe-pro/source-http";
import * as z from "zod";

declare function currentToken(): string;

export const catalog = (host: SourceHost) =>
  new GraphqlSource(
    {
      id: "catalog",
      url: "https://shop.example.com/graphql",
      token: () => currentToken(), // or a string, or headers: { "x-api-key": key }
      operations: {
        discount: `query Discount($id: ID!) { product(id: $id) { percent } }`,
        prices: `query Prices($ids: [ID!]!) { nodes(ids: $ids) { ... on Product { amount } } }`,
      },
    },
    host,
  );

type Rows = { readonly ids: readonly string[] };
const missing = { status: "unavailable", reason: "not_found" } as const;
const discount = z.object({ product: z.object({ percent: z.number() }).nullable() });

export async function loadDiscount({ ids }: Rows, context: TaskContext<unknown>) {
  const id = ids[0] ?? "";
  const call = { operation: "discount", variables: { id } };
  const { product } = await context.call("catalog", call, discount);
  return [{ id, result: product ? { status: "ready" as const, value: product } : missing }];
}

const price = z.object({ amount: z.number() });
const prices = graphqlPartial(z.object({ nodes: z.array(price.nullable()) }));

export async function loadPrices({ ids }: Rows, context: TaskContext<unknown>) {
  const call = { operation: "prices", variables: { ids }, partial: true };
  const { data, errors } = await context.call("catalog", call, prices);
  return ids.map((id, index) => {
    if (graphqlErrorAt(errors, "nodes", index)) {
      return { id, result: { status: "error" as const, code: "UPSTREAM_ERROR" as const } };
    }
    const value = data.nodes[index];
    return { id, result: value ? { status: "ready" as const, value } : missing };
  });
}
```

- **An error fails the call.** GraphQL answers with status 200 even if a field could not be loaded, and puts `null` in its place. By default the loader gets `data` only without any error, so a failed price never looks like a product without one. The schema describes `data`, without the envelope.
- **`partial: true` keeps the other rows.** The loader then gets `data` and the `path` and `code` of every error, and has to decide for each row, as `loadPrices` does. `graphqlErrorAt` finds an error at a place, inside it or around it. The call still fails if the service had an outage and nothing arrived.
- **Queries only.** Each text holds one `query`; a mutation, a subscription or a second operation stops the start. Values travel as variables and never change the text. The service checks the query itself, so a wrong field name shows on the first call.
- **The code of an error decides whose fault it is.** `INTERNAL_SERVER_ERROR`, `SERVICE_UNAVAILABLE`, `THROTTLED`, `RATE_LIMIT`, `RATE_LIMITED` and a failed field without a code count for the `breaker`, like HTTP 500. Every other code is [reported to you](#when-a-source-refuses-your-request) and does not count. GraphQL standardises no codes, so add those of your service: `serviceErrors: ["DOWNSTREAM_SERVICE_ERROR"]`.
- **One call per group**, so a list needs a field that accepts several IDs, such as `nodes(ids:)`.
- **Limits:** 16 KiB for a request, of which the query takes at most 12; answers as for [a REST service](#a-rest-service). Ask for few fields.
- `ca`, `token`, `headers`, sizes and [`profile: "scarce"`](#a-slow-or-weak-service) work as for `RestSource`.

### MongoDB

`MongodbSource` reads documents through queries that you register at startup. It needs 0.9.0 or later, MongoDB 7.0, 8.0, 8.3 or 9.0, and one database user per tenant with the role `read` on its own database.

```ts
// documents.ts
import { MongodbSource, param } from "@pqe-pro/source-mongodb";
import * as z from "zod";

declare function secret(name: string): string;

export const catalog = new MongodbSource(
  {
    id: "catalog",
    hosts: ["m1.example.com:27017", "m2.example.com:27017", "m3.example.com:27017"],
    replicaSet: "rs0",
    tenants: [{ tenantId: "acme", user: "pqe_acme", password: secret("acme"), database: "acme" }],
  },
  [
    {
      id: "prices",
      collection: "prices",
      find: { productId: { $in: param("ids", "objectId") } },
      project: { _id: 0, productId: 1, amount: 1, currency: 1 },
      parameters: z.strictObject({ ids: z.array(z.string()).max(50) }),
      row: z.strictObject({ productId: z.string(), amount: z.string(), currency: z.string() }),
      maxRows: 50,
      maxBytes: 16384,
    },
  ],
);
```

A loader calls `context.call("catalog", { variant: "prices", parameters: { ids } }, schema)`.

- **`param` marks the place of a value.** The value is one text, number or boolean, or a list of them, and stays data: `{ "$ne": null }` from a browser is refused. The types `objectId`, `date`, `uuid`, `decimal` and `long` turn a text into the stored type. Without the right type MongoDB finds nothing.
- **Documents arrive as JSON.** `ObjectId`, UUID, `Decimal128` and 64-bit integers become text, and dates become ISO text. Other binary data fails the call; leave it out with `project`.
- **`aggregate` instead of `find`** takes a list of stages, for example `$match`, `$group` and `$lookup`. Stages that write, JavaScript on the server and unknown stages stop the start.
- **A misspelled collection is an error.** MongoDB would answer with an empty list. The source checks every name once and reports `MONGODB_COLLECTION_MISSING`, so create your collections before their first document.
- **Tenants can share a collection** through one view per tenant and `views: { prices: "prices_acme" }`. The [guide](https://watscho.github.io/pqe-pro/) shows the role that this needs.
- **Cancelling stops the query on the server.** During an election calls fail and are not repeated. A server that dies during a query leaves debt; with `failureScope: "source"` this closes only the source.
- **Not supported:** sharded clusters, Atlas Free and Flex, `mongodb+srv` addresses and databases that imitate MongoDB. Atlas from M10 has not been tested.

### A slow or weak service

Give a service that is slow, small or often down the profile `scarce`:

```ts
// recommendations.ts
import type { SourceHost } from "@pqe-pro/core";
import { RestSource } from "@pqe-pro/source-http";

export const recommendations = (host: SourceHost) =>
  new RestSource(
    {
      id: "recommendations",
      url: "https://recommendations.example.com",
      routes: { list: "GET /for/{user}" },
      profile: "scarce",
      capacity: 4, // any value can be replaced
    },
    host,
  );
```

| Setting             | Default | `scarce`         | Effect of `scarce`                                                                                                                           |
| ------------------- | ------- | ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `capacity`          | 8 or 6  | 2                | At most two calls at once                                                                                                                    |
| `optionalAdmission` | `queue` | `reject_if_busy` | A group is `skipped / overloaded` at once instead of waiting until its time is nearly over                                                   |
| `breaker`           | None    | 20, 0.5, 5000 ms | When half of the last 20 calls failed or ran out of time, groups are `skipped / circuit_open` for 5 seconds, then one call tests the service |
| `failureScope`      | Engine  | `source`         | [Unproven work](#keeping-an-optional-source-from-closing-the-page) closes this source, not the engine                                        |

- Only optional groups may use such a source. The start fails if a page, an identity or an authorization does.
- With two places the third simultaneous page has no such group. That is the purpose; raise `capacity` if the service can take more.
- `breaker` and `optionalAdmission` also work alone, on every source and on your own `SourceAdapter`.
- `PostgresSource` checks its connections at the start, so the database must be up then, even with `scarce`.

### A part that takes seconds

Some answers need 10 to 20 seconds, for example a summary from an AI service. The mode `patient` is a `card` in which one group may take that long, while the page and the other groups arrive as usual:

```ts
// customer-summary.ts
import { defineContract, defineQuery, type SourceHost, type TaskContext } from "@pqe-pro/core";
import { RestSource } from "@pqe-pro/source-http";
import * as z from "zod";

const text = z.strictObject({ text: z.string() });
const row = z.strictObject({ id: z.string(), name: z.string() });
const contract = defineContract({
  id: "customer.v1",
  mode: "patient",
  input: z.strictObject({ id: z.string() }),
  base: row,
  groups: { orders: text, summary: text },
});

const load =
  (source: string, route: string) =>
  async ({ ids }: { readonly ids: readonly string[] }, context: TaskContext<unknown>) => {
    const id = ids[0] ?? "";
    const value = await context.call(source, { route, path: { id } }, text);
    return [{ id, result: { status: "ready" as const, value } }];
  };

export const customer = defineQuery({
  contract,
  identityContext: z.null(),
  authorizationOutput: z.null(),
  authorize: async () => null, // your check of the user's rights
  root: {
    source: "shop",
    async load({ id }, context) {
      const customer = await context.call("shop", { route: "customer", path: { id } }, row);
      return { items: [customer], pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  groups: {
    orders: { source: "shop", timeoutMs: 700, load: load("shop", "orders") },
    summary: { source: "ai", load: load("ai", "summary") }, // up to 19.2 seconds
  },
});

export const ai = (host: SourceHost) =>
  new RestSource(
    {
      id: "ai",
      url: "https://ai.example.com",
      routes: { summary: "GET /customers/{id}/summary" },
      profile: "scarce",
      capacity: 8,
      maxDurationMs: 20_000,
    },
    host,
  );
```

- **Give every fast group its `timeoutMs`.** A group without one gets the whole rest, 19.2 seconds, and a source with the usual 1500 ms then stops the start with `SOURCE_PLAN_EXCEEDS_CAPABILITY`.
- **Only `RestSource`, `GraphqlSource`, `HttpSource` and `GrpcSource`** accept up to 20,000 ms. Databases and Redis stay at 1500, because a longer call holds a connection. So does an `HttpSource` for a [provider](#an-https-provider) with proven settlement.
- **Use `scarce`.** Its places limit how many requests wait and hold memory at once. The others are told `overloaded` immediately and still show the rest of the card.
- **In the browser**, set `clientBudgetMs` to about 22,000. The maximum is 30,000.
- **Serve it over HTTP/2.** Over HTTP/1.1 a browser opens six connections to one server for all its tabs, so six waiting cards block every other request. `pqe.listen()` speaks only HTTP/1.1; put a proxy with HTTP/2 in front. WebKit on Linux keeps the limit of six even then; Chromium and WebKit on macOS do not.
- **A proxy needs a longer read timeout** than the silence before the slow group, for Nginx `proxy_read_timeout 25s`. The server of `pqe.listen()` waits as long as the query needs; for a mounted handler, your server decides.
- **Leave the slow group out of server rendering**, or the page waits for it. Request it from the browser.
- **Leaving the page cancels the call**, and `pqe.close()` cancels it after the drain time. Neither proves that the service stopped working or charging.

A result that several people read, or that must survive a closed tab, belongs in a background job. Store it there and read it with a normal query. The mode `patient` needs 0.8.0 or later.

### PostgreSQL

Pass the argument of `sources` to the constructor. [Prepare the database](https://watscho.github.io/pqe-pro/docs.html#prepare-the-database) first: a marker, a read-only role and row-level security.

```ts
// items-database.ts
import { readFileSync } from "node:fs";
import type { SourceHost } from "@pqe-pro/core";
import { PostgresSource, type SqlVariant } from "@pqe-pro/source-postgres";
import * as z from "zod";

const newest: SqlVariant = {
  id: "newest",
  text: "SELECT id, title FROM app.items WHERE board = $1 ORDER BY id LIMIT 18",
  parameters: z.tuple([z.string()]),
  row: z.strictObject({ id: z.string(), title: z.string() }),
  maxRows: 18,
  maxBytes: 32768,
};

export const database = (host: SourceHost) =>
  new PostgresSource(
    {
      id: "items",
      serverId: process.env.PQE_SERVER_ID ?? "", // the marker of the database
      expectedMajor: 17,
      host: "db.internal.example",
      database: "app",
      user: "pqe_reader",
      password: process.env.PQE_DB_PASSWORD ?? "",
      ca: readFileSync("db-ca.pem", "utf8"),
      rlsRelations: ["app.items"], // every table that a statement reads
    },
    [newest],
    host,
  );
```

If the start fails with `POSTGRES_STARTUP_UNCONFIRMED`, read `error.cause`: it holds the code of the connection error, the SQLSTATE and message of a wrong password or database, or the names of what differs, for example `POSTGRES_IDENTITY_OR_ROLE_GUARD: serverId`.

### When a source refuses your request

The client sees `UPSTREAM_ERROR` in every case. [`onError`](#errors-in-your-code) tells you the reason if you can fix it:

| Source     | Reported with a reason                                                                             | Example of `error.cause`                                         |
| ---------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| REST, HTTP | Status 3xx and 4xx except 408 and 429; a refused certificate                                       | `HTTP 400: GET /prices`                                          |
| GraphQL    | A refused query, a field that failed with a code of the application, and the same as for REST      | `GRAPHQL_REQUEST_REFUSED: prices 1:47 GRAPHQL_VALIDATION_FAILED` |
| MySQL      | An unknown column or table, wrong syntax, no access                                                | `ER_BAD_FIELD_ERROR: Unknown column …`                           |
| MongoDB    | A wrong query, no access, a missing collection, a user that may do too much; a refused certificate | `MONGODB_REFUSED: prices 13 Unauthorized`                        |
| PostgreSQL | SQLSTATE class 42: an unknown column or table, wrong syntax, no access                             | `SQLSTATE 42703: column …`                                       |
| gRPC       | `INVALID_ARGUMENT`, `PERMISSION_DENIED`, `UNIMPLEMENTED`, `UNAUTHENTICATED`; a refused certificate | `gRPC PERMISSION_DENIED: /shop.Prices/List`                      |
| Redis      | `NOAUTH`, `WRONGPASS`, `NOPERM`, `WRONGTYPE`; a refused certificate                                | `Redis WRONGPASS`                                                |

These failures do not count for the breaker, because the service works. A service that is down or overloaded counts and is not reported. Only `PostgresSource` checks its settings at the start; the others show a wrong password on the first request.

## Which group starts first

Two groups of a request always run at once, four in `card` and `patient`. In `page`, `enrich` and `search` a third and fourth start early **while their source is free**: it has a place left, nobody waits for it, and the tenant is below its share. The others wait, and waiting counts against their own `timeoutMs`. The server chooses the order: the group with the shortest timeout starts first, whatever order the client sends. Groups with equal timeouts keep the client's order.

- Give a fast group a shorter `timeoutMs` than a slow one. It then never loses its time to a longer group.
- If a usually fast group needs a long timeout for slow moments, add `groupOrder: ["price"]` next to `groups` in `defineQuery`. Listed groups start before all others, in the order of the list. Do the same for a long group that needs nearly its whole budget.
- **Two policy values** change this: `maxConcurrentGroups` groups always run, and `extraGroups` more while their source is free, together at most four. The three modes use 2 and 2. Set `policy: { extraGroups: 0 }` if one request must never hold more than two places of a service. If you set `maxConcurrentGroups` yourself, you get exactly that number.
- **Do not set `maxConcurrentGroups: 4`** when several groups share a source that is often full or uses the profile `scarce`: [fewer values arrive then](https://github.com/watscho/pqe-pro/blob/main/docs/adr/017-more-groups-while-the-source-is-free.md#evidence). The default had no such loss in our measurement, and a `page` with four free sources took 416 instead of 617 ms.
- Declare small values. Every running group reserves buffer space for its largest possible patch. With the default sizes at 50 rows only one group runs at a time; with `maxGroupValueBytes` of 128 all four fit.

## Planning memory

Use the server engine to estimate a request before sending traffic. Supply the page size the query will request and select only registered groups. The default delivery mode is `stream`. Use `aggregate` for JSON, enrichment and SSR.

```ts
// memory.ts
import type { GenericQueryEngine } from "@pqe-pro/core";
import { boardContract } from "./contract.ts";

export function boardMemory(engine: GenericQueryEngine) {
  const plan = engine.memoryPlan({
    query: boardContract.id,
    pageSize: 20,
    defer: ["activity"],
    deliveryMode: "stream",
  });
  return { plan, current: engine.memory.snapshot() };
}
```

`plan.peakBytes` is the largest of one request's envelope, authorization and execution charges. `maxEnvelopes`, `maxAuthorizations` and `maxExecutions` are separate ceilings for an otherwise idle engine. The execution estimate allows the last request to pass through preparation while earlier executions are still held. Planning takes no leases and calls no loaders.

The charge follows the page size, the groups and the value sizes that the contract declares. Lower `maxBaseItemBytes` and `maxGroupValueBytes` to what your values need, then set `memoryBytes` to what the process can spare. The table shows how many identical streams with four groups fit at once.

| Rows | Base / group bytes       | One stream | In 128 MiB | In 512 MiB | In 1 GiB |
| ---: | ------------------------ | ---------: | ---------: | ---------: | -------: |
|   50 | 1024 / 768 (the default) |   20.6 MiB |          6 |         24 |       49 |
|   50 | 512 / 256                |   14.1 MiB |          9 |         36 |       72 |
|   50 | 256 / 128                |    8.7 MiB |         14 |         58 |      117 |
|   18 | 1024 / 768 (the default) |    9.0 MiB |         14 |         56 |      113 |
|   18 | 256 / 128                |    4.7 MiB |         27 |        108 |      128 |

A value above its declared limit is rejected, so leave room for growth. The ceiling of 128 is `limits.executions`, not memory.

**From 0.9.0 every reservation is about half as large.** The same `memoryBytes` admits about twice as many requests, so check that your databases and services can take them. To keep the admission of 0.8, pass `limits: { materializationOverheadFactor: 4 }`.

The snapshot reports `usedBytes`, `capacityBytes` and the engine's lifetime `peakBytes`. `reserveRejections` counts refused initial reservations and `transferRejections` counts failed resizes. Reading the counters leaves them intact. A quarantined request keeps its charge until cleanup is proven. These diagnostics describe logical reservations. Measure process memory separately.

### Choosing memoryBytes

Take twice the average need, so that random peaks fit:

`memoryBytes = 2 × requests per second × (seconds of the rights check × 5 MiB + seconds of the answer × reservation)`

| Mode      | Reservation | Example load                  | `memoryBytes` | Processor time per answer |
| --------- | ----------: | ----------------------------- | ------------: | ------------------------: |
| `page`    |     7.4 MiB | 20 a second, 0.4 s per answer |       128 MiB |                      5 ms |
| `card`    |     1.2 MiB | 100 a second, 0.4 s           |       128 MiB |                    3.5 ms |
| `enrich`  |    12.4 MiB | 50 a second, 0.2 s            |       256 MiB |                    3.5 ms |
| `search`  |     1.8 MiB | 100 a second, 0.14 s          |        96 MiB |                    1.5 ms |
| `patient` |     1.2 MiB | 10 a second, 5 s              |       128 MiB |                    4.5 ms |

The table holds for the largest page with all groups (four, two for `enrich`, one for `search`) and a rights check of 20 ms. With random arrivals none of these loads was refused. Add up the queries of one process, and take `executionBytes` from the plan above for your own sizes.

- **`memoryBytes` limits reservations and allocates nothing.** Requests really kept less than half of it. With 512 MiB the whole process stayed below 490 MiB, so a container with 1 GiB is a good start.
- **Keep the rights check short.** `identity` and `authorize` reserve 5 MiB per request while they run. With 128 MiB, 25 requests can be checked at the same time, and never more than 32. A burst above that gets 503.
- **More memory does not help a busy processor.** A typical page costs 3 to 6 ms, so one process answers 150 to 280 pages a second. Start more processes then. Values made of many small objects can cost six times as much, and every service answer of 64 KB full of small values 4 to 5 ms.

These are results of [one machine and synthetic data](https://github.com/watscho/pqe-pro/blob/main/docs/memory-profiles.md). Watch `transferRejections` and the 503 answers in your own service.

## Keeping one busy tenant from crowding out the others

By default a tenant only affects the order of waiting work, so one busy customer can use up the memory and the source slots of a process. Limit its active requests in the engine:

```ts
// limits.ts
import { referenceEngineLimits } from "@pqe-pro/core";

export const limits = {
  ...referenceEngineLimits,
  memoryBytes: 512 * 1024 * 1024,
  tenantRequests: 8,
  principalRequests: 3,
};
```

- `tenantRequests` counts the active requests of one tenant, `principalRequests` those of one user inside it. Both come from your identity port, never from the request. Without a principal ID only the tenant is counted.
- A request above a limit gets 429 `RATE_LIMITED` at once, before authorization. The clients do not retry it. A cancelled request counts until its cleanup is proven.
- As a starting point take at most `maxExecutions / (tenants busy at the same time + 1)`, with `maxExecutions` from the memory plan above. A low limit leaves capacity unused when only one tenant is active.
- `engine.scopes.snapshot()` returns the active tenants and principals and the refusals by each limit, without names.

A source with fewer slots than the limit needs its own share. `tenantCapacity`, from 1 to `capacity`, works for every packaged source and for your own `SourceAdapter`:

```ts
// delivery.ts
import { HttpSource, type HttpSourceConfig } from "@pqe-pro/source-http";
import { systemClock } from "@pqe-pro/node";

export function delivery(config: HttpSourceConfig) {
  return new HttpSource({ ...config, id: "delivery", capacity: 6, tenantCapacity: 3 }, systemClock);
}
```

One tenant then holds at most three of the six slots; its part of the root reserve and of the queue shrinks alike. Calls above the share wait or are refused like calls to a busy source: a group is `skipped` with the reason `overloaded`.

Each process counts for itself. Requests are counted only after their identity is known, so keep a rate limit in your gateway against floods.

## Keeping an optional source from closing the page

Sometimes PQE cannot prove that a cancelled or failed call has ended, for example when a database cannot be reached to confirm it. The capacity of that call then stays occupied, and by default the engine refuses all new requests until the process is replaced. For a source that only optional groups use, close just the source instead:

```ts
// reviews.ts
import { HttpSource, type HttpSourceConfig } from "@pqe-pro/source-http";
import { systemClock } from "@pqe-pro/node";

export function reviews(config: HttpSourceConfig) {
  return new HttpSource({ ...config, id: "reviews", failureScope: "source" }, systemClock);
}
```

After such a failure the groups of `reviews` are `skipped` with the reason `circuit_open`, and pages and other groups continue. The setting works for every packaged source and for your own `SourceAdapter`. The profile [`scarce`](#a-slow-or-weak-service) includes it.

- Give the optional source its own registration and capacity. The engine refuses to start when identity, authorization or the page loader uses a source with this setting.
- Give a contained `PostgresSource` its own `PhysicalOperations`. Sources that share one instance also close together. A source that takes the argument of `createPqe` creates its own.
- `/health/ready` stays 200. Watch `closed` and `debt` in `engine.sources.snapshot()`, and replace the process at a convenient time to reopen the source.
- Lost proof of ownership still closes the engine: an invalid settlement report, or an authority that does not acknowledge an operation.
- A call that never settles still holds its request in quarantine. Bound the duration of the work behind your own adapter.

## Redis reads

Register lookups on the server. Supply a direct Redis IP address, certificate hostname, CA and a distinct read-only ACL account and namespace per tenant. Use `context.call("inventory", { lookup: "stock", ids }, rows)` after authorizing the IDs. Missing fields retain `null`. Cancellation covers local I/O only.

```ts
// inventory.ts
import { RedisSource, type RedisSourceConfig } from "@pqe-pro/source-redis";
import * as z from "zod";

export const rows = z.array(z.strictObject({ id: z.string(), value: z.string().nullable() }));

export function inventory(config: RedisSourceConfig) {
  return new RedisSource({ ...config, id: "inventory" }, [
    { id: "stock", command: "HMGET", key: "stock" },
    { id: "name", command: "GET", key: "name" },
  ]);
}
```

For namespace `blue`, the first lookup reads fields from `blue:stock`. The second takes a single ID and reads `blue:name:<id>`. The source returns one row per ID in request order. It has no cache or write path.

## An HTTPS provider

Use the provider for bounded computation owned entirely by its runtime. The handler must join all work before it resolves or rejects, even after cancellation. A separate database query, external request or detached job could survive the runtime. Those operations fall outside this contract.

```ts
// provider.ts
import { startHttpProvider, type HttpProviderConfig } from "@pqe-pro/provider-http";
import * as z from "zod";

export function startPricing(config: HttpProviderConfig) {
  return startHttpProvider(config, {
    scope: "runtime_owned",
    input: z.strictObject({ count: z.number().int().min(1).max(50) }),
    output: z.strictObject({ eligible: z.boolean() }),
    async execute({ count }, { signal }) {
      signal.throwIfAborted();
      return { eligible: count >= 5 };
    },
  });
}
```

Pass the private configuration from the server. Await startup before routing traffic. Check `ready` and `snapshot()` on the returned handle and await `close()` at shutdown. See [ledger installation, recovery and HttpSource settings](https://github.com/watscho/pqe-pro/blob/main/docs/domains/delivery-provider.md#using-the-sdk).

## HTTP terminal observations

Pass a `Telemetry` implementation to `GenericQueryEngine`. Its optional `terminal(record)` method receives one frozen record per HTTP execution or enrichment handle after `QueryServer` has both the logical outcome and the first cleanup report. For example, this observer counts requests that still hold resources at that point.

```ts
// terminal.ts
import type { Telemetry, TerminalRecord } from "@pqe-pro/core";

export function observeCleanup(count: (route: TerminalRecord["route"]) => void): Telemetry {
  return {
    emit() {},
    terminal(record) {
      if (record.cleanup === "quarantined") count(record.route);
    },
  };
}
```

Read `logical`, `transport` and `cleanup` independently. A full result can have quarantined cleanup. A later release produces no second observation. Use `requestId` for correlation only and keep observers synchronous. Direct engine calls, SSR, health checks and requests rejected before a handle exists produce no HTTP terminal record.

An explicit `QueryServerOptions.onTerminal` replaces this observer for that server. If your callback only forwards records to the engine's collector, you can remove it. Implementations with only `emit` continue to work.

## Metrics with OpenTelemetry

`BoundedTelemetry` from `@pqe-pro/core/telemetry` validates the engine's observations and keeps bounded aggregates for a Prometheus text endpoint. With an exporter it mirrors the same aggregates into your OpenTelemetry meter. The packages do not depend on OpenTelemetry: pass your own meter from `@opentelemetry/api` 1.7 or later.

```ts
// telemetry.ts
import { metrics } from "@opentelemetry/api";
import { BoundedTelemetry, openTelemetryMetrics } from "@pqe-pro/core/telemetry";

// Your OpenTelemetry SDK setup registers the global meter provider and its exporter.
export const telemetry = new BoundedTelemetry(["boards.items.v1"], {
  exporter: openTelemetryMetrics(metrics.getMeter("pqe")),
});
// Pass this collector as the engine's telemetry option. QueryServer uses it automatically.
```

Instruments are named like the Prometheus families without the suffix (`pqe_requests`, `pqe_phase` in seconds, `pqe_output` in bytes), and carry the same bounded attributes. Request, operation, tenant and principal identifiers never become attributes. An exporter that throws is counted by `telemetry.exportFailures()` and never affects a query.

## Traces with OpenTelemetry

To enable tracing, register a tracer provider in your application before creating the engine. Save the adapter below as `tracing.ts`, import `{ tracing }` from `"./tracing.js"` in the server example and add `tracing,` alongside `clock` in the `GenericQueryEngine` options. Your OpenTelemetry SDK owns sampling, export and shutdown. Metrics and traces can be enabled independently.

```ts
// tracing.ts
import { context, trace } from "@opentelemetry/api";
import { openTelemetryTracing } from "@pqe-pro/core/telemetry";

export const tracing = openTelemetryTracing({ tracer: trace.getTracer("pqe"), context, trace });
```

`pqe.execution` joins the active host trace, if present, and covers the engine owner through its first cleanup report. Its child `pqe.source.call` spans cover the logical source calls, including any wait for source admission. On cancellation a child can end while the source still owns capacity. Read `pqe.execution.outcome` and `pqe.cleanup.disposition` together to distinguish query outcome from quarantine. PQE exports registered query and source names and fixed outcome categories. OpenTelemetry assigns the trace and span identifiers. The adapter covers in-process engine work and uses the host's active parent at engine entry.

## Keeping the previous page visible

By default, a refresh clears the page. To keep rows visible during a filter, sort or page change, set `previousData: true` in `createQueryStore` or `client.createStore`. In Next.js, set the `previousData` prop on `NextQueryBoundary`. Read `snapshot.previousData ?? snapshot.execution` for display. Vue exposes the snapshot through `snapshot.value` and Angular through `snapshot()`.

While `previousData` is present, label the page as refreshing. Use only `snapshot.execution` for current actions, cursors and totals. The store keeps one completed result (`full` or `partial`), including a validated server render. It drops that result when the first valid page arrives, even if empty, or when the request fails, ends early or is cancelled.

Use one store per access scope. Dispose it and mount a fresh one before switching accounts, tenants, permissions or endpoints. The browser cannot detect a change to server-side permissions from a new query input.

## Searching while the user types

Without a delay, every key sends a request that the next key cancels. There are two ways to send an input only after it has rested:

- **`mode: "search"` in the contract** lets every input rest for 300 ms. Pass `{ delayMs: 0 }` where nobody types: for Enter, the first page and the next page.
- **`delayMs` in the call** does the same for any other contract, or replaces the 300 ms.

This list has the mode `page`, so it states the delay itself:

```tsx
// board-search.tsx
import { useState } from "react";
import { useOwnedQuery, usePqeClient } from "@pqe-pro/react";
import { boardContract } from "./contract.ts";

export function BoardSearch() {
  const client = usePqeClient();
  const [board, setBoard] = useState("");
  const { store, snapshot } = useOwnedQuery(() =>
    client.createStore({
      contract: boardContract,
      groups: ["activity"],
      clientBudgetMs: 3000,
      previousData: true,
    }),
  );
  const search = (name: string, delayMs: number) => {
    // An empty name does not match the contract.
    if (name) {
      store.run({ board: name, size: 20 }, { delayMs });
    } else {
      store.cancel();
    }
  };
  const visible = snapshot.previousData ?? snapshot.execution;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        search(board, 0);
      }}
    >
      <input
        aria-label="Board"
        maxLength={64}
        value={board}
        onChange={(event) => {
          setBoard(event.target.value);
          search(event.target.value, 300);
        }}
      />
      <p role="status">{snapshot.status}</p>
      <ul>{visible.initial?.page.items.map((item) => <li key={item.id}>{item.title}</li>)}</ul>
    </form>
  );
}
```

The old request is cancelled at the first new key, not after the delay. While an input waits, `status` is `running` and `previousData` stays visible. The delay counts towards `clientBudgetMs` and must be shorter. The page for the final input arrives later by the delay. A value below the pause between two keys saves little. The average pause is about 240 ms, so 300 ms is a reasonable start.

A store opens at most two transports. When both are still closing, it keeps only the latest input and sends it as soon as one is free, so several `run` calls in a row always end with the last one. The server counts a cancelled request until its cleanup is proven. If you set `principalRequests`, leave room for a few of them.

The mode `search`, `delayMs` and the waiting input need 0.8.0 or later. Before, a third `run` throws `STORE_RUN_LIMIT` while two earlier ones are closing.

## Next.js App Router

One PQE serves the whole application: pages render the first result on the server, and a route handler streams every refresh to the browser. `sharedPqe`, `pqe.fetch` and `serverPackages` need 0.8.0 or later.

### Setup

Create the instance in one module:

```ts
// next-pqe.ts
import type { RuntimeQuery } from "@pqe-pro/core";
import { sharedPqe } from "@pqe-pro/next";
import { createPqe } from "@pqe-pro/node";
import { RestSource } from "@pqe-pro/source-http";

// Your registered queries, and your own session lookup: cookies() from Next.js or a sign-in library.
declare const boardQuery: RuntimeQuery;
declare function findSession(): Promise<{ tenant: string; user: string } | null>;

export async function currentUser() {
  const session = await findSession();
  return session
    ? { tenantId: session.tenant, principalId: session.user, authScopeVersion: "1", context: null }
    : null; // answers 401
}

export const pqe = sharedPqe(() =>
  createPqe({
    queries: [boardQuery],
    sources: (host) => [
      new RestSource({ id: "board", url: "https://board.example.com", routes: { items: "GET /items" } }, host),
    ],
    identity: (_request: Request) => currentUser(),
    memoryBytes: 256 * 1024 * 1024,
  }),
);
```

Pass the request on in `app/api/pqe/v1/[...route]/route.ts`. The path counts from `/v1`, so any folder in front of it works:

```ts
// route.ts
import { pqe } from "./next-pqe.ts";

export const POST = async (request: Request) => (await pqe()).fetch(request);
```

Keep the server packages out of the bundle in `next.config.mjs`. Without this, Turbopack cannot load the PostgreSQL driver, and PQE exists twice and does not recognize its own errors:

```js
import { serverPackages } from "@pqe-pro/next/config";

export default { serverExternalPackages: [...serverPackages] };
```

Close it with the server in `instrumentation.ts`:

```ts
// instrumentation.ts
export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const { pqe } = await import("./next-pqe.ts");
    process.once("SIGTERM", () => void pqe.close().catch(console.error));
  }
}
```

### A page with its first result

`executeNextQuery` waits for the complete result and for its cleanup. The browser then starts with this result and sends no request until you call `run`.

```tsx
// next-board.tsx
import { randomUUID } from "node:crypto";
import { executeNextQuery } from "@pqe-pro/next";
import { NextQueryBoundary } from "@pqe-pro/next/client";
import { boardContract } from "./contract.ts";
import { BoardItems } from "./board-items.tsx";
import { currentUser, pqe } from "./next-pqe.ts";

export default async function BoardPage() {
  const { engine } = await pqe();
  const seed = await executeNextQuery(engine, boardContract, ["activity"], () => ({
    requestId: randomUUID(),
    readIdentity: currentUser,
    readRequest: async () => ({
      protocolVersion: 1,
      query: boardContract.id,
      input: { board: "main", size: 20 },
      defer: ["activity"],
    }),
  }));
  return (
    <NextQueryBoundary seed={seed} endpoint="/api/pqe/v1/query/ndjson" clientBudgetMs={3000} previousData>
      <BoardItems />
    </NextQueryBoundary>
  );
}
```

```tsx
// board-items.tsx
"use client";

import { useNextQuery } from "@pqe-pro/next/client";
import { boardContract } from "./contract.ts";

export function BoardItems() {
  const { snapshot, store } = useNextQuery(boardContract);
  const visible = snapshot.previousData ?? snapshot.execution;
  return (
    <>
      <button onClick={() => store.run({ board: "main", size: 20 })}>Refresh</button>
      <p role="status">{snapshot.previousData ? "Refreshing" : snapshot.status}</p>
      {visible.initial?.page.items.map(item => <p key={item.id}>{item.title}</p>)}
    </>
  );
}
```

Every execution needs its own request ID, and the `defer` list has to match the selected groups. A new request of the page remounts the boundary and ends the queries of the one before. Keep the engine and the identity out of client props.

### What to know

- **Return the response at once.** PQE counts an event as delivered when Next.js asks for the next one. If that takes more than 250 ms, for example because your code still waits for something else, the response is interrupted and its work cancelled.
- **`identity` and cookies** follow the rules of [an existing server](#in-an-existing-server).
- **Do not read the body** before `pqe.fetch`. It would answer 500 and report `REQUEST_BODY_ALREADY_READ` to `onError`.
- **`sharedPqe` starts at the first request**, never during `next build`; a page that uses it is rendered per request. A failed start is repeated by the next request. Do not wait for `pqe()` in `register()`: when that fails, Next.js answers every route with 500 until it is restarted.
- **In development the newest code wins.** After an edit, and when Next.js compiles another route, the next request gets a new instance and the old one closes.
- **Several instances** need a name each: `sharedPqe(create, "admin")`.
- **Limits and database connections count per process.** Use `next start` or a container. A platform that starts many small processes multiplies both.
- **Shutdown:** Next.js finishes its running requests and exits. It does not wait for `close()`, so the operating system may close the last idle connections.
- **A client that stops reading** loses its work after 250 ms, but Next.js keeps the connection open until the client reads on or leaves. `pqe.handler` in your own server closes it at once.
- **The Edge runtime does not work**; PQE needs Node.js. `pqe.fetch` uses only standard types, but only Next.js is tested.

## A React client

```tsx
// board.tsx
import { createPqeClient, type PqeClient } from "@pqe-pro/browser";
import { PqeProvider, useOwnedQuery, usePqeClient } from "@pqe-pro/react";
import { boardContract } from "./contract.ts";

export function createBoardClient() {
  return createPqeClient({ endpoint: "/v1/query/ndjson", format: "ndjson" });
}

export function BoardApp({ client }: { client: PqeClient }) {
  return <PqeProvider client={client}><Board /></PqeProvider>;
}

export function Board() {
  const client = usePqeClient();
  const { store, snapshot } = useOwnedQuery(() =>
    client.createStore({
      contract: boardContract,
      groups: ["activity"],
      clientBudgetMs: 3000,
      previousData: true,
    }),
  );
  const visible = snapshot.previousData ?? snapshot.execution;
  return (
    <section>
      <button onClick={() => store.run({ board: "main", size: 20 })}>Load</button>
      <p role="status">{snapshot.previousData ? "Refreshing" : snapshot.status}</p>
      <ul aria-busy={snapshot.status === "running"}>
        {visible.initial?.page.items.map((item) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
    </section>
  );
}
```

Create one client for each mounted application or SSR request. The nearest `PqeProvider` supplies its transport configuration, and `client.createStore` creates a separate store for each query owner. `useOwnedQuery` releases the store's reads on unmount. Pass a server-rendered snapshot from `executeSsr` as `initialSnapshot` when creating the store in both renders to hydrate without a repeat request.

## A Vue client

Call `useOwnedQuery` in `setup()` to tie the store to the component. Its `snapshot` is a read-only shallow ref. For a store owned elsewhere, call `useQueryStore(store)` to subscribe without taking ownership.

```ts
// board-vue.ts
import type { PqeClient } from "@pqe-pro/browser";
import { PqeProvider, useOwnedQuery, usePqeClient } from "@pqe-pro/vue";
import { createSSRApp, defineComponent, h } from "vue";
import { boardContract } from "./contract.ts";

export const Board = defineComponent({
  setup() {
    const client = usePqeClient();
    const { store, snapshot } = useOwnedQuery(() =>
      client.createStore({
        contract: boardContract,
        groups: ["activity"],
        clientBudgetMs: 3000,
      }),
    );
    return () =>
      h("button", {
        onClick: () => {
          void store.run({ board: "main", size: 20 }).settled;
        },
      }, snapshot.value.status);
  },
});

export function createBoardApp(client: PqeClient) {
  return createSSRApp({
    render: () => h(PqeProvider, { client }, { default: () => h(Board) }),
  });
}
```

For SSR, seed `client.createStore` with the same `initialSnapshot` in both renders and hydrate with Vue's `createSSRApp`. A request starts when the caller invokes `run`. Mount a fresh provider subtree when changing account or endpoint scope to dispose the previous stores.

## An Angular client

Use Angular 22.3.2 or later in the Angular 22 line and its supported Node and TypeScript versions. Call `providePqeClient` at app or component scope. In a component field initializer, use `injectOwnedQuery` to create a store or `injectQuerySignal` to subscribe to an existing one.

```ts
// board-angular.ts
import type { ApplicationConfig } from "@angular/core";
import { createPqeClient } from "@pqe-pro/browser";
import { injectOwnedQuery, injectPqeClient, providePqeClient } from "@pqe-pro/angular";
import { boardContract } from "./contract.ts";

export function createBoardConfig(): ApplicationConfig {
  const client = createPqeClient({ endpoint: "/v1/query/ndjson", format: "ndjson" });
  return { providers: [providePqeClient(client)] };
}

export function injectBoard(initialSnapshot?: unknown) {
  const client = injectPqeClient();
  return injectOwnedQuery(() =>
    client.createStore({ contract: boardContract, groups: ["activity"], clientBudgetMs: 3000, initialSnapshot }),
  );
}
```

Read `snapshot()` from the component template. Pass the same `initialSnapshot` when rendering and hydrating. The first browser render reads it immediately. Subscriptions and store ownership begin after the first browser render, and destruction releases both.

## CommonJS and TypeScript

The packages are ES modules. A CommonJS application loads them with `require()` as well, on every supported Node version; Node 22.12 prints an `ExperimentalWarning` when it does. `require()` and `import` give the same instance.

```js
const { createPqe } = require("@pqe-pro/node");
```

TypeScript 5.7 or later finds the types. What `module` has to be depends on what your application compiles to:

| Your application                  | `module` in `tsconfig.json`                                          |
| --------------------------------- | -------------------------------------------------------------------- |
| ES modules, run by Node           | `node16`, `node18`, `node20` or `nodenext`                           |
| Built by a bundler or a framework | `esnext` or `preserve` with `"moduleResolution": "bundler"`          |
| CommonJS                          | `nodenext` from TypeScript 5.8, `node20` from 5.9                    |
| CommonJS, keeping `commonjs`      | `commonjs` with `"moduleResolution": "bundler"`, from TypeScript 6.0 |

- **TS1479** ("the referenced file is an ECMAScript module and cannot be imported with 'require'"): a CommonJS application with `node16` or `node18`, or with TypeScript 5.7. Change `module`, or load the package inside an async function with `await import("@pqe-pro/node")`.
- **TS2307** ("cannot find module"): `"moduleResolution": "node"`, also called `node10`, does not read the entries of a package. Use one of the settings above.
- **TS1295**: a CommonJS application cannot use `verbatimModuleSyntax` with `import` statements. Turn it off.
- **Jest 30** loads ES modules with `require()` only on Node 24.9 or later, and only when started with `NODE_OPTIONS=--experimental-vm-modules`. Otherwise it reports "Must use import to load ES Module".
- **`zod`** has a CommonJS build of its own, which your `require("zod")` gets. Schemas from it work in PQE, but the process loads both builds.

## Stability

Version 0.x: the public API may change between minor versions until 1.0. Every release lists what changed in [CHANGELOG.md](https://github.com/watscho/pqe-pro/blob/main/CHANGELOG.md). The `./internal/*` subpaths exist only so that sibling `@pqe-pro` packages can share modules; they are not a public interface and may change in any release.

## More

Source, the behaviour specification, the domain documentation and the test suites are in the [GitHub repository](https://github.com/watscho/pqe-pro). Licence: MIT. Third-party notices: `NOTICE.md`, `dependency-notices.json` and `sbom.cdx.json` in each package.
