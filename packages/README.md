# Progressive Query Engine

Progressive Query Engine (PQE) runs registered queries under strict deadlines and streams their results progressively as newline-delimited JSON (NDJSON) to a browser or React client. It never loses track of the physical work it starts: a timeout or a cancellation does not count as proof that a database statement or an HTTP call stopped.

A page often needs one required result quickly and several optional, slower ones, for example a product list from PostgreSQL and delivery terms from a slow HTTP provider. PQE answers with one `initial` event carrying the required page, at most one `patch` per optional group, then one `complete`. A stream that ends without `complete` is an interruption, never a short success.

Requirements: Node 24.13 or a later 24.x release, ESM only. Every package ships TypeScript declarations.

## Packages

Install only what a host needs. Sibling packages depend on each other with exact versions, so keep all `@pqe-pro/*` packages of one application on the same version.

| Package                    | Use it for                                                                                                                    |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `@pqe-pro/core`            | The engine, query and contract definitions, the ports a host implements; `@pqe-pro/core/protocol`; `@pqe-pro/core/telemetry`. |
| `@pqe-pro/node`            | The Node HTTPS query server (NDJSON, JSON and enrichment routes), the NDJSON encoder and the monotonic clock.                 |
| `@pqe-pro/oidc`            | OIDC/JWT identity verification behind the engine's identity port.                                                             |
| `@pqe-pro/source-postgres` | The PostgreSQL source adapter (PostgreSQL 17 or 18, `pg` driver).                                                             |
| `@pqe-pro/source-http`     | The bounded HTTP source adapter.                                                                                              |
| `@pqe-pro/coordination`    | Coordination of capacity and authority between processes, with a PostgreSQL store and settlement probes.                      |
| `@pqe-pro/browser`         | The browser query store and its fetch transport. No Node or server code.                                                      |
| `@pqe-pro/react`           | React hooks over the browser store. React 18.3 or 19 is a peer dependency.                                                    |

```sh
# A Node query server
npm install @pqe-pro/core @pqe-pro/node @pqe-pro/source-postgres zod
# A React client
npm install @pqe-pro/core @pqe-pro/browser @pqe-pro/react zod
```

## A query

A query has a public contract, shared by server and client, and a server-side definition that owns authorization and data loading. Schemas are [Zod](https://zod.dev) schemas; every external value is validated before it is published.

```ts
// contract.ts: shared by server and client
import { z } from "zod";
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
import { z } from "zod";
import { defineQuery, QueryRegistry, GenericQueryEngine, referencePolicy } from "@pqe-pro/core";
import { ndjsonEncoder, systemClock, QueryServer } from "@pqe-pro/node";
import { boardContract } from "./contract.ts";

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
  // The required part: answered in the `initial` event or not at all.
  root: {
    source: "data",
    timeoutMs: 700,
    maxBusinessCalls: 1,
    async load(_input, context) {
      return {
        items: [{ id: "item-1", title: `First item of ${context.authorized.board}` }],
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    },
  },
  // An optional group: one `patch` per group, with a ready, failed or missing state per row.
  groups: {
    activity: {
      source: "data",
      timeoutMs: 900,
      maxBatchSize: 50,
      maxBusinessCalls: 1,
      async load(args) {
        return args.ids.map((id) => ({ id, result: { status: "ready" as const, value: { count: 1 } } }));
      },
    },
  },
});

const engine = new GenericQueryEngine({
  registry: new QueryRegistry([query]),
  clock: systemClock,
  encoder: ndjsonEncoder(),
  // Source adapters (PostgresSource, HttpSource) that own physical connections and settlement.
  sources: [],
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

const server = new QueryServer(engine, {
  tls: { cert: process.env.TLS_CERT ?? "", key: process.env.TLS_KEY ?? "" },
  drainMs: 2000,
  hardCutoffMs: 5000,
});
await server.listen("127.0.0.1", 8443);
// POST /v1/query/ndjson streams events; POST /v1/query/json answers once; GET /health/ready.
```

## A React client

```tsx
// board.tsx
import { createQueryStore, fetchTransport } from "@pqe-pro/browser";
import { useOwnedQuery } from "@pqe-pro/react";
import { boardContract } from "./contract.ts";

export function Board() {
  const { store, snapshot } = useOwnedQuery(() =>
    createQueryStore({
      contract: boardContract,
      groups: ["activity"],
      clientBudgetMs: 3000,
      transport: fetchTransport(boardContract, { endpoint: "/v1/query/ndjson", format: "ndjson" }),
    }),
  );
  return (
    <section>
      <button onClick={() => store.run({ board: "main", size: 20 })}>Load</button>
      <p role="status">{snapshot.status}</p>
      <ul>
        {snapshot.execution.initial?.page.items.map((item) => (
          <li key={item.id}>{item.title}</li>
        ))}
      </ul>
    </section>
  );
}
```

The store owns its network reads: `useOwnedQuery` releases them when the component unmounts. A server-rendered snapshot (`executeSsr` in `@pqe-pro/core`) can be passed as `initialSnapshot` and is never refetched automatically.

## Stability

Version 0.x: the public API may change between minor versions until 1.0. Every release lists what changed in [CHANGELOG.md](https://github.com/watscho/pqe-pro/blob/main/CHANGELOG.md). The `./internal/*` subpaths exist only so that sibling `@pqe-pro` packages can share modules; they are not a public interface and may change in any release.

## More

Source, the behaviour specification, the domain documentation and the test suites are in the [GitHub repository](https://github.com/watscho/pqe-pro). Licence: MIT. Third-party notices: `NOTICE.md`, `dependency-notices.json` and `sbom.cdx.json` in each package.
