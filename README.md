# Progressive Query Engine

[Website](https://watscho.github.io/pqe-pro/) · [Quick start](https://watscho.github.io/pqe-pro/docs.html) · [Package guide](packages/README.md) · [API reference](https://watscho.github.io/pqe-pro/docs.html#api) · [Changelog](CHANGELOG.md)

PQE is a TypeScript library for pages that need one result quickly and several slower ones, for example a product list from your database and delivery times from another company's service. The server sends the list first and each slower part as soon as it is ready, in one HTTP response. Every query has a time limit. Work that did not stop in time keeps its place in your limits until it has really ended.

```ts
// contract.ts: shared by server and browser
import * as z from "zod";
import { defineContract } from "@pqe-pro/core/protocol";

export const products = defineContract({
  id: "products.list.v1",
  mode: "page", // a list with slow details; sets sizes and time limits
  input: z.strictObject({ category: z.string().min(1).max(64) }),
  base: z.strictObject({ id: z.string(), title: z.string() }),
  groups: { delivery: z.strictObject({ days: z.number().int().nonnegative() }) },
});
```

```ts
// server.ts
import { createServer } from "node:http";
import * as z from "zod";
import { defineQuery } from "@pqe-pro/core";
import { createPqe } from "@pqe-pro/node";
import { RestSource } from "@pqe-pro/source-http";
import { products } from "./contract.ts";

// What the two services answer. Everything from outside is checked.
const list = z.strictObject({
  items: z.array(z.strictObject({ id: z.string(), title: z.string() })),
});
const times = z.strictObject({ days: z.record(z.string(), z.number().int().nonnegative()) });

const query = defineQuery({
  contract: products,
  identityContext: z.strictObject({}),
  authorizationOutput: z.strictObject({ category: z.string() }),
  // Decide here what this user may see.
  authorize: async (request) => ({ category: request.input.category }),
  // The page needs this part. It arrives in the first event.
  root: {
    source: "catalog",
    async load(_input, context) {
      const request = { route: "list", query: { category: context.authorized.category } };
      const { items } = await context.call("catalog", request, list);
      return { items, pageInfo: { endCursor: null, hasNextPage: false } };
    },
  },
  // This part may be slow or fail. The list does not wait for it.
  groups: {
    delivery: {
      source: "delivery",
      async load({ ids }, context) {
        const request = { route: "times", query: { id: ids } };
        const { days } = await context.call("delivery", request, times);
        return ids.map((id) => {
          const value = days[id];
          return value === undefined
            ? { id, result: { status: "unavailable" as const, reason: "not_found" as const } }
            : { id, result: { status: "ready" as const, value: { days: value } } };
        });
      },
    },
  },
});

const token = process.env.SERVICE_TOKEN ?? "";
const pqe = await createPqe({
  memoryBytes: 512 * 1024 * 1024,
  queries: [query],
  // Look up your own session here; null answers 401.
  identity: async () => ({
    tenantId: "shop",
    principalId: "guest",
    authScopeVersion: "1",
    context: {},
  }),
  sources: (host) => [
    new RestSource(
      {
        id: "catalog",
        url: "https://catalog.example.com",
        token,
        routes: { list: "GET /products" },
      },
      host,
    ),
    new RestSource(
      {
        id: "delivery",
        url: "https://delivery.example.com",
        token,
        routes: { times: "GET /times" },
      },
      host,
    ),
  ],
});
createServer((request, response) => pqe.handler(request, response)).listen(3000);
```

The browser receives one event per line:

```json
{"type":"initial","page":{"items":[{"id":"a","title":"Chair"}]}}
{"type":"patch","group":"delivery","items":[{"id":"a","result":{"value":{"days":3}}}]}
{"type":"complete","status":"full","reason":"finished"}
```

(Shortened; [the full format](https://watscho.github.io/pqe-pro/docs.html#http-and-ndjson).) A client for React, Vue, Angular or plain JavaScript checks these events against the same contract:

```tsx
// products.tsx
import { createQueryStore, fetchTransport } from "@pqe-pro/browser";
import { useOwnedQuery } from "@pqe-pro/react";
import { products } from "./contract.ts";

export function Products() {
  const { store, snapshot } = useOwnedQuery(() =>
    createQueryStore({
      contract: products,
      groups: ["delivery"],
      clientBudgetMs: 3000,
      transport: fetchTransport(products, { endpoint: "/v1/query/ndjson", format: "ndjson" }),
    }),
  );
  return (
    <section>
      <button onClick={() => store.run({ category: "chairs" })}>Load</button>
      <ul>
        {snapshot.execution.initial?.page.items.map((item) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
    </section>
  );
}
```

[The Board example](examples/board/README.md) is a complete small application that you can start with three commands. It also shows the slower part in the list.

## When you need it, and when not

PQE fits when one page combines several systems and one of them can be slow, small or down:

- **The page must not wait** for its slowest part, and a missing part must look missing, not empty or zero.
- **A timeout is not enough.** After one, the database statement or the HTTP call often keeps running. PQE counts it against your limits until its end is proven, so a slow system cannot collect more and more of your connections.
- **Tenants share a server**, and one of them must not take all of its capacity.

You do not need it when something simpler does the job:

| Your case                                          | Use                                                                  |
| -------------------------------------------------- | -------------------------------------------------------------------- |
| The page reads one fast source                     | An ordinary JSON endpoint                                            |
| Writing data                                       | Your own endpoints; PQE only reads                                   |
| Chat, live prices, live maps                       | WebSocket or server-sent events                                      |
| Exports and work longer than 20 seconds            | A background job                                                     |
| Caching, retries or polling in the browser         | A client cache such as TanStack Query; PQE does none of these        |
| Sorting or totals that depend on the slow part     | Compute that value first; PQE never changes what it has already sent |
| One exact moment across several systems            | A transaction or a combined read model                               |
| A server without Node, for example an edge runtime | Something else; the server needs Node 22.12 or later                 |

## Packages

Install what you use. Keep all `@pqe-pro` packages of an application on the same version.

```sh
# A Node server
npm install @pqe-pro/core @pqe-pro/node @pqe-pro/source-http zod
# A React client
npm install @pqe-pro/core @pqe-pro/browser @pqe-pro/react zod
```

| Package                                                                              | Use it for                                                                                                                                |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| [`@pqe-pro/core`](https://www.npmjs.com/package/@pqe-pro/core)                       | Contracts, queries and the engine                                                                                                         |
| [`@pqe-pro/node`](https://www.npmjs.com/package/@pqe-pro/node)                       | [`createPqe()`](packages/README.md#less-wiring-with-createpqe), for Node, [Express and Fastify](packages/README.md#in-an-existing-server) |
| [`@pqe-pro/source-postgres`](https://www.npmjs.com/package/@pqe-pro/source-postgres) | [PostgreSQL 17 or 18](packages/README.md#postgresql)                                                                                      |
| [`@pqe-pro/source-mysql`](https://www.npmjs.com/package/@pqe-pro/source-mysql)       | [MySQL 8.4](docs/domains/execution-adapters.md#mysql-84)                                                                                  |
| `@pqe-pro/source-mongodb`                                                            | [MongoDB 7.0 to 9.0](docs/domains/execution-adapters.md#mongodb), from 0.9.0                                                              |
| [`@pqe-pro/source-redis`](https://www.npmjs.com/package/@pqe-pro/source-redis)       | [Redis reads](packages/README.md#redis-reads)                                                                                             |
| [`@pqe-pro/source-http`](https://www.npmjs.com/package/@pqe-pro/source-http)         | [JSON services over HTTPS](packages/README.md#a-rest-service)                                                                             |
| [`@pqe-pro/source-grpc`](https://www.npmjs.com/package/@pqe-pro/source-grpc)         | [Unary gRPC calls](docs/domains/execution-adapters.md#grpc)                                                                               |
| [`@pqe-pro/oidc`](https://www.npmjs.com/package/@pqe-pro/oidc)                       | Identities from OIDC or JWT                                                                                                               |
| [`@pqe-pro/browser`](https://www.npmjs.com/package/@pqe-pro/browser)                 | The browser client without a framework                                                                                                    |
| [`@pqe-pro/react`](https://www.npmjs.com/package/@pqe-pro/react)                     | [React](packages/README.md#a-react-client) 18.3 or 19                                                                                     |
| [`@pqe-pro/next`](https://www.npmjs.com/package/@pqe-pro/next)                       | [Next.js App Router](packages/README.md#nextjs-app-router)                                                                                |
| [`@pqe-pro/vue`](https://www.npmjs.com/package/@pqe-pro/vue)                         | [Vue](packages/README.md#a-vue-client) 3.5                                                                                                |
| [`@pqe-pro/angular`](https://www.npmjs.com/package/@pqe-pro/angular)                 | [Angular](packages/README.md#an-angular-client) 22                                                                                        |
| [`@pqe-pro/coordination`](https://www.npmjs.com/package/@pqe-pro/coordination)       | [Shared limits](docs/domains/coordination.md) for several server processes                                                                |
| [`@pqe-pro/provider-http`](https://www.npmjs.com/package/@pqe-pro/provider-http)     | [Services that PQE calls](packages/README.md#an-https-provider), with proof that their work has ended                                     |

The server packages need Node 22.12 or later. They are ES modules, and [CommonJS applications can load them](packages/README.md#commonjs-and-typescript) with `require()`.

## Versions

The current version is 0.8.2. The [changelog](CHANGELOG.md) describes every release, and the [migration guide](https://watscho.github.io/pqe-pro/docs.html#migration-guide) says what to check when you upgrade. The public API may change between minor versions until 1.0. All packages are published from [this repository](https://github.com/watscho/pqe-pro/releases) with signed provenance.

## Documentation

- [Package guide](packages/README.md): every feature with a typed example, also on the [website](https://watscho.github.io/pqe-pro/docs.html).
- [Running PQE](docs/operations/README.md): telemetry, overload, recovery and shutdown.
- [Working on this repository](docs/repository.md): setup, checks, source layout and test suites.
- [All documents](docs/README.md), including the [behaviour specification](docs/Progressive-Query-Engine-Production-Design.md) and the [roadmap](docs/roadmap.md).
- [AGENTS.md](AGENTS.md): the rules for coding agents.

[MIT License](LICENSE). Third-party notices are in [NOTICE.md](NOTICE.md).
