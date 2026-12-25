# Runnable examples

## Read a complete and a broken stream

Use a fresh directory for each shell block and Node 24.13.0 with npm. The first program feeds bytes to the parser and reducer. It checks a ready count of zero, then removes the last event, then skips a sequence number. Expect `full interrupted INVALID_SEQUENCE`.

[Run this example](../examples/docs/stream.mjs)

## Check metrics

Record one registered and one unknown query. Expect one request with outcome `full` and one rejected measurement.

[Run this example](../examples/docs/telemetry.mjs)

## Check physical capacity

Keep all five PQE packages in this command. With npm 10, installing coordination alone can leave sibling packages missing and cause ERR_MODULE_NOT_FOUND. Compile the two reference budgets without opening connections. Expect 36 remaining control connections and one remaining source connection. Use your own server limits in production.

[Run this example](../examples/docs/budget.mjs)

## Run an HTTPS server, client and React render

Install Git and OpenSSL. This command builds the packages from a clean checkout. The smoke test starts a local service, reads three rows, checks the React markup and drains the server. Expect `example board smoke passed` and the Node version.

```sh
git clone --depth 1 https://github.com/watscho/pqe-pro.git pqe-board &&
cd pqe-board &&
npm ci --ignore-scripts &&
npm run build:library &&
node_modules/.bin/tsc -p examples/board/tsconfig.json &&
node examples/board/scripts/smoke.mjs
```

## Read from three real databases

Use Node 24.13.0, npm, Git, OpenSSL and a running local Docker Engine on Linux. The first run downloads the pinned server images. Run this in a directory where you can create a new checkout.

```sh
git clone --depth 1 https://github.com/watscho/pqe-pro.git pqe-examples &&
cd pqe-examples &&
npm ci --ignore-scripts &&
npm run build:library &&
node examples/databases/run.mjs
```

To run just one adapter from that checkout, pass `postgres`, `mysql` or `redis` as the final argument. The [runner](https://github.com/watscho/pqe-pro/blob/main/examples/databases/run.mjs) imports the TypeScript printed in the guides, starts a fresh TLS server per adapter and removes it after the checks. It uses random loopback ports. You do not need an existing database or credentials.

- PostgreSQL 17 uses forced row-level security. Editors see their own tenant's row 1. The blue viewer sees only row 2, titled `public`.
- MySQL 8.4 uses separate accounts and databases. Both editors read row 1. Its title must match their tenant.
- Redis 7.4 uses separate ACLs. Expect strings `"0"` and `"8"` for field 1 and `null` for the missing field in both tenants.

Each editor line ends in `full / released`. The runner checks stream completion and physical cleanup separately. If Docker fails, check the local Unix socket and image access. If a data assertion fails, inspect the corresponding tenant mapping before changing the expected rows. The in-memory authority illustrates one process only.

# Architecture

PQE serves registered queries. The browser asks for a query ID, input and named groups. Only the host chooses SQL, credentials, data sources and authorization. Follow the [Board query](#a-query) in another tab.

## From request to page

The HTTP server calls [GenericQueryEngine](#api/core/GenericQueryEngine). Preparation reads a bounded envelope, resolves server evidence and runs the query's authorization callback. The result is a validated scope for loaders. A rejected request has no base page.

The root loader calls a registered source via [context.call](#api/core/TaskContext). The engine validates the whole page, including unique IDs, before emitting `initial`. The client can render now. Reserve a pending slot per requested group.

Optional loaders receive batches. Each group can publish one `patch` with row results. Join by ID, never by arrival order. Only `ready` carries a value. A missing activity count stays unavailable. A failed cell can coexist with a usable page.

## Pick a delivery mode

Use POST `/v1/query/ndjson` for incremental rendering. Use POST `/v1/query/json` with format `json` for a single response. Use [executeSsr](#api/core/executeSsr) inside a trusted server when the whole snapshot must be ready before rendering. For a separate enrichment request, enable enrichment on the definition and authorize the supplied IDs again.

## Who owns cleanup

A logical timeout can arrive while a database statement still runs. Observe [finished and cleanupDone](#api/core/ExecutionHandle) separately. A direct host acknowledges actual transport closure in its cleanup path. QueryServer handles this for HTTP. A quarantined execution retains capacity. [Coordination](#coordination-and-recovery) tracks reservations across processes.

# Recipes

Start with the [Board contract](#a-query). Save its first block as `contract.ts` alongside these modules. Use Node 24, ESM and TypeScript with strict checking. The examples use the same published packages as Board.

## Install the client

```sh
npm install @pqe-pro/browser @pqe-pro/core zod
```

## Load and cancel without a framework

Call this function with an AbortSignal owned by the view. Each update reads the current snapshot. The final callback can inspect rejection and completion even when the network read fails.

```ts
// load.ts
import { createQueryStore, fetchTransport, type StoreSnapshot } from "@pqe-pro/browser";
import { boardContract } from "./contract.ts";

export async function load(signal: AbortSignal, render: (s: StoreSnapshot<{id: string, title: string}>) => void) {
  const store = createQueryStore({
    contract: boardContract, groups: ["activity"], clientBudgetMs: 3000,
    transport: fetchTransport(boardContract, {endpoint: "/v1/query/ndjson", format: "ndjson"})
  });
  const unsubscribe = store.subscribe(() => render(store.getSnapshot()));
  const stop = () => store.cancel();
  try {
    signal.throwIfAborted();
    signal.addEventListener("abort", stop, {once: true});
    await store.run({board: "main", size: 20}).settled;
    return store.getSnapshot();
  } finally {
    signal.removeEventListener("abort", stop);
    unsubscribe();
    store.dispose();
    await store.settled();
  }
}
```

## Render a patch safely

Call this selector for each visible row. Render the number zero as a real count. If the run ends while data is missing, show an unavailable or interrupted state and preserve the base row.

```ts
// count.ts
import type { PublicSnapshot } from "@pqe-pro/core/protocol";
import { boardContract } from "./contract.ts";

export function activity(page: PublicSnapshot, id: string) {
  const patch = page.patches.find(p => p.group === "activity");
  const cell = patch?.items.find(row => row.id === id)?.result;
  if (cell?.status === "ready") return boardContract.groups.activity.parse(cell.value).count;
  if (cell) return cell.status;
  if (page.phase === "interrupted") return "interrupted";
  if (page.completion) return "unavailable";
  return page.initial?.pendingGroups.includes("activity") ? "pending" : "not requested";
}
```

## Hydrate without another fetch

Run this server-side with an authenticated ExecutionInput for the same query and defer list. Place the returned text in an application/json script element. Read its textContent, parse JSON, then set the store's initialSnapshot. Never serialize the engine or the identity reader.

```ts
// hydrate.ts
import { executeSsr, type ExecutionInput, type GenericQueryEngine } from "@pqe-pro/core";
import { serializePublicSnapshot, validatePublicSnapshot } from "@pqe-pro/core/protocol";
import { boardContract } from "./contract.ts";

export async function seed(engine: GenericQueryEngine, request: ExecutionInput) {
  const groups = ["activity"];
  const page = await executeSsr(engine, boardContract, groups, request);
  return serializePublicSnapshot(boardContract, groups, page);
}
export function readSeed(text: string) {
  return validatePublicSnapshot(boardContract, ["activity"], JSON.parse(text));
}
```

## Inspect custom streams

Prefer the browser store for routine calls. When building a transport, pass the response request ID and raw byte chunks to the reducer. The caller owns the response and must close it in finally. Propagate malformed records. Preserve partial data only for a clean EOF missing completion in this example.

```ts
// stream.ts
import { parseNdjson, ProgressiveReducer } from "@pqe-pro/core/protocol";
import { boardContract } from "./contract.ts";

export async function read(chunks: AsyncIterable<Uint8Array>, requestId: string) {
  const groups = ["activity"];
  const reducer = new ProgressiveReducer(boardContract, groups, requestId);
  const { maxEventBytes, maxResponseBytes } = boardContract.limits;
  for await (const event of parseNdjson(chunks, {
    maxEventBytes, maxResponseBytes, maxEvents: groups.length + 2
  })) reducer.accept(event);
  if (reducer.snapshot.phase === "complete") reducer.end();
  else reducer.interrupt();
  return reducer.snapshot;
}
```

# PostgreSQL to React

This walkthrough replaces Board's fixture upstream with PostgreSQL for the required rows. It uses a single authorized board per tenant, selected by the verified role. Adapt that policy to the application's membership rules. This variant omits activity entirely, so the client requests no groups.

## Prerequisites

```sh
npm install @pqe-pro/core @pqe-pro/node @pqe-pro/source-postgres @pqe-pro/oidc zod
npm install @pqe-pro/core @pqe-pro/browser @pqe-pro/react react react-dom
```

Use a direct TLS connection to PostgreSQL 17 or 18. Have the database owner [prepare the database](#prepare-the-database). This example expects app.items with text id, title, board and tenant_id. Use a unique ID per tenant. Include app.items in rlsRelations and force RLS using the transaction-local pqe.tenant_id. Use a read-only non-owner role with no superuser or BYPASSRLS privileges. Verify isolation using two authorized test tenants before rollout.

## Prepare the database

Run these statements once per database as its owner. They create the marker that identifies the server, a read-only role and row-level security for one table. Replace `app.items`, its column `tenant_id` and the password.

```sql
CREATE SCHEMA pqe_meta;
CREATE TABLE pqe_meta.identity (singleton boolean PRIMARY KEY, server_id uuid NOT NULL);
INSERT INTO pqe_meta.identity VALUES (true, gen_random_uuid()) RETURNING server_id;

CREATE ROLE pqe_reader LOGIN PASSWORD 'change-me';
GRANT USAGE ON SCHEMA pqe_meta, app TO pqe_reader;
GRANT SELECT ON pqe_meta.identity, app.items TO pqe_reader;

CREATE POLICY pqe_tenant ON app.items FOR SELECT TO pqe_reader
  USING (tenant_id = current_setting('pqe.tenant_id', true));
ALTER TABLE app.items ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.items FORCE ROW LEVEL SECURITY;
```

- The returned UUID is `serverId`. It stays the same after a restart and is copied with a backup, so give a restored copy a new one.
- **Row-level security applies to every role.** After the last two statements an application that reads or writes the same table, even as its owner, sees no rows until it has a policy of its own. Create that policy first, for example `CREATE POLICY app_all ON app.items TO app_user USING (true) WITH CHECK (true)`. Superusers and roles with BYPASSRLS are exempt.
- Repeat the grant, the policy and both ALTER statements for every table that a statement reads, and list the tables in `rlsRelations`. A policy for the reader must compare the tenant.
- If `tenant_id` is a uuid, compare it with `current_setting('pqe.tenant_id', true)::uuid`.
- Connect directly over TLS, without a pooler such as PgBouncer. Seven connections per process are open all the time: six for queries and one that checks cancelled work.

## Share one contract

```ts
// items.ts
import { defineContract } from "@pqe-pro/core/protocol";
import * as z from "zod";

export const row = z.strictObject({id: z.string(), title: z.string()});
export const items = defineContract({
  id: "items.list.v1",
  input: z.strictObject({size: z.number().int().min(1).max(50)}),
  base: row, groups: {}
});
```

## Register SQL and authorization

This is a fixed top-N view without a pagination cursor. The host supplies validated private configuration and its operation authority. The SQL parameters come from the trusted role mapping and validated page size. Configure the OIDC projection for items.list.v1 to return the role object below.

```ts
// database.ts
import * as z from "zod";
import { defineQuery, PhysicalOperations, referencePolicy, type OperationAuthority } from "@pqe-pro/core";
import { systemClock } from "@pqe-pro/node";
import { PostgresSource, postgresSourceConfigSchema, type SqlVariant } from "@pqe-pro/source-postgres";
import { items, row } from "./items.ts";

const top: SqlVariant = {
  id: "top",
  text: "SELECT id, title FROM app.items WHERE board = $1 ORDER BY id LIMIT $2",
  parameters: z.tuple([z.string(), z.number().int().min(1).max(50)]),
  row, maxRows: 50, maxBytes: 32768
};

export function database(raw: unknown, authority: OperationAuthority) {
  const config = postgresSourceConfigSchema.parse(raw);
  if (config.id !== "items") throw new Error("Expected source items");
  const physical = new PhysicalOperations(authority, systemClock, config.generation);
  return new PostgresSource(config, [top], physical);
}

export const query = defineQuery({
  contract: items, policy: referencePolicy,
  identityContext: z.strictObject({role: z.enum(["editor", "viewer"])}),
  authorizationOutput: z.strictObject({board: z.string()}),
  authorizationSources: [], authorizationMaxBusinessCalls: 0,
  async authorize(_request, context) {
    return {board: context.identity.context.role === "editor" ? "main" : "public"};
  },
  pageSize: input => input.size,
  root: {
    source: "items", timeoutMs: 700, maxBusinessCalls: 1,
    async load(input, context) {
      const rows = await context.call("items", {
        variant: "top", parameters: [context.authorized.board, input.size]
      }, z.array(row));
      return {items: rows, pageInfo: {endCursor: null, hasNextPage: false}};
    }
  },
  groups: {}
});
```

## Start the HTTPS server

Supply [PostgresSourceConfig](#api/source-postgres/PostgresSourceConfig) from private configuration with id items, the verified server UUID, the current generation UUID and expectedMajor. Set the source duration to cover the root timeout. Provide an [authority](#coordination-and-recovery) and use the same instance for both the engine and physical operations. Connect only after verification. Retain the returned shutdown function for the process signal handler.

```ts
// serve.ts
import { GenericQueryEngine, QueryRegistry, type OperationAuthority } from "@pqe-pro/core";
import { QueryServer, ndjsonEncoder, systemClock, type QueryServerOptions } from "@pqe-pro/node";
import { BoundedTelemetry } from "@pqe-pro/core/telemetry";
import { OidcIdentityPort, type OidcOptions } from "@pqe-pro/oidc";
import * as z from "zod";
import { database, query } from "./database.ts";

export async function serve(raw: unknown, authority: OperationAuthority,
  oidc: Omit<OidcOptions, "projections" | "now">, options: QueryServerOptions) {
  const identity = new OidcIdentityPort({
    ...oidc, now: Date.now, projections: new Map([[query.id, {
      claim: "access", schema: z.strictObject({role: z.enum(["editor", "viewer"])})
    }]])
  });
  const source = database(raw, authority);
  try {
    await source.verify();
    const engine = new GenericQueryEngine({
      registry: new QueryRegistry([query]), sources: [source],
      clock: systemClock, encoder: ndjsonEncoder(), authority, identity,
      telemetry: new BoundedTelemetry([query.id])
    });
    if (!engine.ready) throw new Error("Engine unavailable");
    const server = new QueryServer(engine, options);
    await server.listen("127.0.0.1", 8443);
    return async () => {
      try { await server.close(); } finally { await source.close(); }
    };
  } catch (error) {
    await source.close();
    throw error;
  }
}
```

## Render from React

Use a same-origin authenticated gateway. It must remove untrusted authorization headers and supply a server-verified bearer token to QueryServer. See [production deployment](#production-deployment) for required claims. Use one view per identity and remount on access changes.

```tsx
// Items.tsx
import { createPqeClient } from "@pqe-pro/browser";
import { useOwnedQuery } from "@pqe-pro/react";
import { items } from "./items.ts";

const client = createPqeClient({endpoint: "/v1/query/ndjson", format: "ndjson"});
export function Items() {
  const { store, snapshot } = useOwnedQuery(() => client.createStore({
    contract: items, groups: [], clientBudgetMs: 3000
  }));
  const rows = snapshot.execution.initial?.page.items;
  return <section>
    <button onClick={() => store.run({size: 20})}>Load</button>
    <button disabled={snapshot.status !== "running"} onClick={() => store.cancel()}>Cancel</button>
    <p role="status">{snapshot.rejection?.code ?? snapshot.error ??
      snapshot.execution.completion?.status ?? snapshot.status}</p>
    {rows && <ul>{rows.map(item => <li key={item.id}>{item.title}</li>)}</ul>}
  </section>;
}
```

## Verify the result

Check that the browser sends items.list.v1 with an empty defer array. Expect initial and complete, with no patch. Verify a viewer gets public rows and an editor gets main rows from the same tenant. A missing identity must reject the request before SQL. To add optional counts, follow [A query](#a-query) and [Recipes](#recipes).

# MySQL and gRPC

Register adapters in EngineOptions.sources. Use each configured ID as the loader's source and first argument to context.call. Check that the source duration covers the configured loader timeout. Since 0.8.0 sizes such as capacity [have defaults](#sources).

## MySQL 8.4

Install `@pqe-pro/source-mysql` and `zod`. Use a direct DNS endpoint matching the certificate, a trusted CA and expected server UUID. Give every tenant a separate database and read-only account. The same account must see its worker and control sessions in performance_schema.processlist. Reserve two connections per slot. See [the adapter checklist](https://github.com/watscho/pqe-pro/blob/main/docs/domains/execution-adapters.md#mysql-84).

```ts
// titles.ts
import { MysqlSource, mysqlSourceConfigSchema, type MysqlVariant } from "@pqe-pro/source-mysql";
import type { TaskContext } from "@pqe-pro/core";
import * as z from "zod";

const title = z.strictObject({id: z.string(), title: z.string()});
const byBoard: MysqlVariant = {
  id: "byBoard", text: "SELECT id, title FROM items WHERE board = ? ORDER BY id LIMIT 20",
  parameters: z.tuple([z.string()]), row: title, maxRows: 20, maxBytes: 16384
};
export function titles(raw: unknown) {
  const config = mysqlSourceConfigSchema.parse(raw);
  return new MysqlSource({...config, id: "titles"}, [byBoard]);
}
export function load(context: TaskContext<{board: string}>) {
  return context.call("titles", {variant: "byBoard", parameters: [context.authorized.board]}, z.array(title));
}
```

Test the same board name under two authorized accounts. A failed cleanup leaves debt. PostgreSQL probes cannot clear MySQL debt.

## Unary gRPC

Install `@pqe-pro/source-grpc`. Supply generated Protobuf codecs for the exact method path. Pass unframed bytes. The adapter handles TLS, HTTP/2 framing and grpc-timeout. Expect one uncompressed response and a successful terminal status.

```ts
// rpc.ts
import { GrpcSource, grpcSourceConfigSchema, type GrpcMethod } from "@pqe-pro/source-grpc";
import type { TaskContext } from "@pqe-pro/core";
import * as z from "zod";

const request = z.strictObject({board: z.string()});
const response = z.strictObject({count: z.number().int().nonnegative()});
export function activitySource(raw: unknown, codec: {
  encode(value: {board: string}): Uint8Array;
  decode(message: Uint8Array): unknown;
}) {
  const method: GrpcMethod = {
    id: "count", path: "/boards.Activity/Count", request, response,
    encode: value => codec.encode(request.parse(value)),
    decode: bytes => codec.decode(bytes)
  };
  return new GrpcSource({...grpcSourceConfigSchema.parse(raw), id: "activity"}, [method]);
}
export function loadCount(context: TaskContext<{board: string}>) {
  return context.call("activity", {
    method: "count", input: {board: context.authorized.board}
  }, response);
}
```

Bound request messages to 16 KiB and responses to 64 KiB. Cancellation closes local I/O. A missing terminal status leaves the remote outcome unknown. Use this adapter for reads where local accounting is appropriate.

# MongoDB

Since 0.9.0. `@pqe-pro/source-mongodb` reads documents from MongoDB 7.0, 8.0, 8.3 and 9.0, from a replica set or a single server. Queries are registered at startup; a loader names one and supplies values.

## Read documents

Install `@pqe-pro/source-mongodb` and `zod`. Create one user per tenant, with the role `read` on the database of that tenant and nothing else.

```ts
// prices.ts
import { MongodbSource, param, type MongodbVariant } from "@pqe-pro/source-mongodb";
import type { TaskContext } from "@pqe-pro/core";
import * as z from "zod";

declare function secret(name: string): string;

const price = z.strictObject({productId: z.string(), amount: z.string(), currency: z.string()});
const prices: MongodbVariant = {
  id: "prices",
  collection: "prices",
  find: {productId: {$in: param("ids", "objectId")}},
  project: {_id: 0, productId: 1, amount: 1, currency: 1},
  parameters: z.strictObject({ids: z.array(z.string()).max(50)}),
  row: price, maxRows: 50, maxBytes: 16384
};
export const catalog = new MongodbSource({
  id: "catalog",
  hosts: ["m1.example.com:27017", "m2.example.com:27017", "m3.example.com:27017"],
  replicaSet: "rs0",
  tenants: [{tenantId: "acme", user: "pqe_acme", password: secret("acme"), database: "acme"}]
}, [prices]);

export function loadPrices(ids: readonly string[], context: TaskContext<unknown>) {
  return context.call("catalog", {variant: "prices", parameters: {ids}}, z.array(price));
}
```

- **A value is only a value.** `param("ids", "objectId")` takes one text or a list of texts and turns each into an `ObjectId`. The other types are `date`, `uuid`, `decimal` and `long`; without a type, texts, numbers and booleans stay as they are. An object such as `{ "$ne": null }` is refused.
- **Compare with the stored type.** MongoDB finds nothing when a text is compared with an `ObjectId` or a date. Without the right type an answer is empty, not wrong.
- **Documents arrive as JSON.** `ObjectId`, UUID, `Decimal128` and 64-bit integers become text and dates become ISO text, so no digit is lost. Other binary data fails the call; leave it out with `project`.
- **Use `aggregate` for more.** It takes a list of stages, for example `$match`, `$group` and `$lookup`. Stages that write, server-side JavaScript and unknown stages stop the start.
- **Create the collections yourself.** MongoDB answers a query on a misspelled collection with an empty list. The source checks every name once and reports `MONGODB_COLLECTION_MISSING`. A collection that appears only with its first document is missing until then.

## One collection for all tenants

If tenants share a collection, give each of them a view and a role that can only read this view:

```js
db.createView("prices_acme", "prices", [{ $match: { tenant: "acme" } }]);
db.createRole({
  role: "acme",
  roles: [],
  privileges: [{ resource: { db: "shop", collection: "prices_acme" }, actions: ["find"] }],
});
```

Then name the view in the settings of the tenant: `views: { prices: "prices_acme" }`. The query still says `prices`. The source reads the privileges of every user before the first query. It refuses a user that can write, read another database, or read the shared collection itself. Whether the view filters correctly is for you to test.

## Connections, cancellation and outages

- **Up to 12 connections per process.** One connection per slot stays open for 10 seconds after its last query. Cancelling opens a second one for a moment. The capacity holds for all tenants together.
- **Cancellation stops the query on the server**, and the slot is free when the server has confirmed it. MongoDB 7.0 cannot interrupt one long computation; if it takes a second longer than the deadline, the source reports SOURCE_DEBT and stops.
- **During an election** the calls fail and are not repeated. A planned restart leaves no debt, a crash during a query does. Use `failureScope: "source"` for optional groups, so that such a debt closes the source and not the engine.
- **Not supported:** sharded clusters, Atlas Free and Flex, `mongodb+srv` addresses, and databases that imitate MongoDB. Atlas from M10 fits the documented requirements but has not been tested.

# Coordination and recovery

Use a shared authority when multiple workers consume one physical connection budget. Board's in-process example cannot arbitrate across replicas. Keep the controller, ledger and runtime signing service on private infrastructure.

## Calculate capacity before admission

Install `@pqe-pro/coordination`. Count the operational reserve once per physical server, then sum each generation's business, cancellation, probe and control connections. Include the overlap during a rolling release. Inspect reference values before replacing them with your topology.

```ts
// capacity.ts
import {
  compilePhysicalBudget, referenceSourceBudget, referenceControlBudget,
  controlInstallationSteps
} from "@pqe-pro/coordination";

export const budgets = [referenceSourceBudget, referenceControlBudget].map(compilePhysicalBudget);
export const manifest = controlInstallationSteps.map(({version, digest}) => ({version, digest}));
```

For the reference source, 8 operational slots plus four workers at 13 slots each and three controller probes leave one of 64 slots free. Duplicate allocation names and overcommit reject the plan. If roles share a server, compute a combined budget for that server.

## Prepare the authority

Have the infrastructure owner compare installation versions, digests and function definitions against the ordered manifest. Keep schema installation separate from runtime roles. Verify the store before election. Use a single shared store per authority and stop serving if renewal fails.

```ts
// controller.ts
import {
  CoordinationService, PostgresCoordinationStore, coordinationConfigSchema,
  type RuntimeReceiptVerifier, type SettlementProbe
} from "@pqe-pro/coordination";
import { systemClock } from "@pqe-pro/node";

export async function controller(raw: unknown, verifier: RuntimeReceiptVerifier,
  probe: SettlementProbe, owner: string, renewEveryMs: number) {
  const store = new PostgresCoordinationStore(coordinationConfigSchema.parse(raw), verifier, probe);
  try {
    await store.verify();
    const service = new CoordinationService(store, systemClock, renewEveryMs);
    if (!await service.elect(owner)) throw new Error("No authority");
    return {service, store};
  } catch (error) {
    await store.close();
    throw error;
  }
}
```

Bind a [ControlServer](#api/coordination/ControlServer) to the elected service. Configure the budget and admit the complete generation before boot. Select renewal intervals within the configured lease. During shutdown stop the listener, close the service and then the store. Keep the settlement probe available until authority work ends.

## Connect a worker

```ts
// worker.ts
import { AuthorityClient } from "@pqe-pro/coordination";

export async function connect(options: ConstructorParameters<typeof AuthorityClient>[0]) {
  const client = new AuthorityClient(options);
  try {
    await client.verify();
    return client;
  } catch (error) {
    client.close();
    throw error;
  }
}
```

Pass the verified client as the engine authority and to PhysicalOperations. Keep the boot binding and credentials private. Close the client only after worker cleanup. For a full host composition see the [reference worker](https://github.com/watscho/pqe-pro/tree/main/src/reference) and [controller](https://github.com/watscho/pqe-pro/tree/main/src/reference-control).

## Recover a lost acknowledgement

Inspect command identity and the recorded outcome. Never repeat a business call to resolve uncertainty. A replacement authority must verify its epoch. For retirement require the exact runtime receipt and independent proof for outstanding physical resources. Process exit, lease expiry and a new generation cannot clear reservations. Follow [the recovery rules](https://github.com/watscho/pqe-pro/blob/main/docs/domains/coordination.md).

# Production deployment

## Authenticate every request

Terminate browser authentication at a trusted gateway. Route same-origin traffic to QueryServer over verified TLS. Strip caller-supplied identity headers and obtain server-controlled evidence. Keep private routes inaccessible from the public listener.

The OIDC adapter expects a Bearer JWT with typ JWT, a matching kid, configured issuer and audience and a permitted RS256 or ES256 algorithm. Provide exp, iat, sub, tenant_id, scope_version and the claim selected for the query. The [PostgreSQL example](#postgresql-to-react) uses access with a validated role. Pass Date.now for wall-clock JWT checks and systemClock for engine deadlines.

Use one to four public keys with distinct IDs. Rotate by deploying an overlapping trusted set and rebuilding the identity port before switching signing keys. No network discovery occurs. Do not copy tokens or authorization data into HTML, telemetry, cursors or exceptions.

## Preserve streaming

Forward the path and method unchanged. Disable proxy buffering and shared caching on the progressive route. Disable upstream retry. Make proxy idle deadlines consistent with the server budget. Check through the actual proxy with a deliberately slow optional group. The first line must arrive while that group is still pending.

```sh
curl -N --cacert cert.pem -H 'content-type: application/json' \
  -d '{"protocolVersion":1,"query":"boards.items.v1","input":{"board":"main","size":20},"defer":["activity"]}' \
  https://127.0.0.1:8443/v1/query/ndjson
```

## Gate readiness

Validate private configuration, verify adapters and check engine.ready. Use GET /health/live for process health and GET /health/ready for routing. Keep /metrics, /metrics/summary and /metrics/prometheus private and authenticated. Configure [HTTP observations](#http-terminal-observations), [metrics](#metrics-with-opentelemetry) and [traces](#traces-with-opentelemetry). Monitor quarantine, cancellation debt, queue depth, rejected work and memory alongside latency.

## Exercise failure and rollback

Test a rejected identity, cross-tenant access, a cancelled read, malformed optional data and a slow consumer on isolated infrastructure. Check each outcome and the corresponding cleanup disposition. Remove an unhealthy worker from routing. During rollout drain the listener, await source cleanup and preserve evidence for unresolved operations. Keep old reservations until retirement is proven. Roll back the application with its matching contracts and packages as one unit.

# Troubleshooting

## The first page never appears

Check HTTP status and the sanitized rejection code before parsing the stream. For QUERY_NOT_FOUND compare the registered contract ID. For INVALID_REQUEST check protocolVersion, query, input and defer. For authentication failures check issuer, audience, key ID, timestamps and projection without logging the JWT. FORBIDDEN requires a policy decision.

## All lines arrive together

Compare curl -N directly against Board and through the proxy. Use /v1/query/ndjson with the ndjson transport. Check buffering, compression and whether a consumer calls response.json() before rendering.

## The page is partial

Inspect completion.status and the failed group cells. Check duplicate row IDs, absent rows and value schemas. Keep unavailable distinct from failed. For RESPONSE_LIMIT check the contract's event, response and materialization budgets and reduce requested page size. Preserve earlier validated data.

## The stream stops

CLIENT_INTERRUPTED means completion is missing. Keep validated rows visible and mark pending groups interrupted. PROTOCOL_ERROR calls for checking request IDs, sequence numbers and group membership. CLIENT_DEADLINE is a local budget expiry. None proves the server released capacity. Offer a deliberate refresh once the underlying issue is understood.

## The store does not update

Check the subscription lifetime and the current generation. INVALID_STORE_OPTIONS can mean duplicate groups, unknown groups or a client budget outside 1–30000 ms (1–10000 in 0.7.2 and earlier). Do not reuse a disposed store. For MISSING_PQE_PROVIDER mount the component inside its provider or configure Angular injection.

## The worker stays unready

Inspect source health, quarantined executions, cancellation debt and transport acknowledgement. DIRECT_POSTGRES_BACKEND_REQUIRED calls for a direct session to the configured PostgreSQL backend. Check the marker, expected major, role and forced RLS. Keep uncertain capacity charged. See [recovery](#coordination-and-recovery).

## Find the reason in the log

The client only ever sees a fixed code. Pass onError to createPqe or to the engine: its error carries that code, and error.cause the reason. Without onError, createPqe writes both to console.error.

| Reason                                                                           | What to do                                                                                                                                               |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| PAGE_SIZE_EXCEEDED                                                               | The root loader returned more rows than the page asked for. Pass the requested size on to the source.                                                    |
| INVALID_PAGE_INFO_OR_BYTE_LIMIT                                                  | An empty page says that a next one exists, a cursor is longer than 2 KiB, or the page is larger than maxMaterializedBytes of the contract.               |
| JSON_ARRAY_LIMIT                                                                 | A REST or HTTP service answered with a list of more than 200 elements. Request smaller pages.                                                            |
| JSON_KEY_LIMIT, DTO_KEY_LIMIT, DTO_NODE_LIMIT                                    | An answer holds more than 4096 object keys or 16384 values, counted before the schema of the loader drops any. Ask the service for fewer fields or rows. |
| UNEXPECTED_CONTENT_TYPE_OR_ENCODING                                              | The service did not answer with JSON, or compressed it with something other than gzip. A login or error page in HTML looks like this.                    |
| REST_TOKEN_NOT_A_HEADER_VALUE, GRAPHQL_TOKEN_NOT_A_HEADER_VALUE                  | The token function of the source returned a promise, an empty text or a line break. It has to return the token itself.                                   |
| GRAPHQL_REQUEST_REFUSED                                                          | The GraphQL service refused a registered query before it ran. The reason names the query, line, column and code. Correct its text or the variables.      |
| GRAPHQL_FIELD_FAILED                                                             | A field of a GraphQL answer failed. The reason names the query, the place and the code. If the code means an outage, add it to serviceErrors.            |
| NOT_A_GRAPHQL_RESPONSE                                                           | The service answered with JSON that has neither data nor errors. Check the address.                                                                      |
| GRAPHQL_REQUEST_TOO_LARGE                                                        | The query and its variables together are larger than 16 KiB. Pass fewer IDs or a shorter query.                                                          |
| UNREGISTERED_GRAPHQL_OPERATION                                                   | A loader named a query that is not registered with its GraphqlSource.                                                                                    |
| UNREGISTERED_LOOKUP, INVALID_LOOKUP_IDS                                          | A Redis loader named a lookup that is not registered, passed no or repeated IDs, or more than one ID to a GET.                                           |
| UNREGISTERED_GRPC_METHOD                                                         | A gRPC loader named a method that is not registered with its source.                                                                                     |
| DUPLICATE_COLUMN_NAME, EXPECTED_ONE_RESULT_SET                                   | A MySQL statement returned two columns with one name, or not exactly one result. Name the columns with AS.                                               |
| MONGODB_REFUSED                                                                  | MongoDB refused the sign-in or a query. The reason names the query, the number and the name of the error, for example 13 Unauthorized.                   |
| MONGODB_COLLECTION_MISSING                                                       | A collection of the named query does not exist, or this user cannot see it. Check the spelling, the views and the role.                                  |
| MONGODB_USER_TOO_POWERFUL                                                        | The user of a tenant can write, or read more than its tenant. Give it the role read on its own database only, or find on its own views.                  |
| MONGODB_PARAMETER_MISSING, MONGODB_PARAMETER_UNUSED, MONGODB_PARAMETER_INVALID   | A loader passed too few or too many values to a MongoDB query, or a value that does not fit the type of its param.                                       |
| MONGODB_VALUE_UNSUPPORTED                                                        | A document holds a value without a JSON form, such as binary data. Leave the field out with project.                                                     |
| MONGODB_SHARDED_CLUSTER, MONGODB_SERVER_UNSUPPORTED, MONGODB_REPLICA_SET_DIFFERS | The address leads to a mongos, to a server before 7.0 or one that imitates MongoDB, or to another replica set.                                           |
| MONGODB_SERVER_UNKNOWN                                                           | The server signed the user in without knowing the password. Check the address and the certificate.                                                       |

For refused requests, such as wrong SQL or HTTP 400, see [when a source refuses your request](#sources).

## The server refuses to start

REQUIRED_SOURCE_CANNOT_CONTAIN_FAILURE means that identity, authorization or a page loader uses a source with failureScope "source", for example through the profile scarce. Give that work a source of its own, because a page cannot continue without it. SOURCE_PLAN_EXCEEDS_CAPABILITY means that a page or group may take longer, or ask for more rows, than its source accepts.

MYSQL_SERVER_ID_DIFFERS means that serverId in the configuration is not the server_id of the database that answered. Check that the address leads to the intended server. SOURCE_VERIFICATION_FAILED appears only when a verify function of your own rejects with something that is not an Error.

# Migration guide

## Before changing versions

Inventory the installed @pqe-pro packages and peer frameworks. Pin the complete set to one release. Use Node 22.12 or later while respecting stricter framework requirements. A CommonJS application needs [matching TypeScript settings](#commonjs-and-typescript). For Angular 22.3.2 on Node 24 use at least 24.15.0. Rebuild both the shared contract and the server definition.

## From 0.5 to 0.6

Add redis to exhaustive switches over SourceAdapter.kind. Test tenant-specific ACLs before enabling Redis. If adopting Next.js, separate server imports from @pqe-pro/next/client and validate a fresh seed for every request.

## From 0.6 to 0.7

```sh
npm install --save-exact @pqe-pro/core@0.7.2 @pqe-pro/node@0.7.2 @pqe-pro/source-postgres@0.7.2 @pqe-pro/browser@0.7.2 @pqe-pro/react@0.7.2
```

Check [memory estimates](#planning-memory) for both stream and aggregate delivery. Opt into [previous data](#keeping-the-previous-page-visible) only when appropriate. Review terminal metrics because an explicit onTerminal replaces automatic forwarding.

From 0.7.2, a generation transition with an unexpected update count returns CONTROL_REJECTED instead of GENERATION_FENCED. Handle both codes and read the current generation before deciding. Neither permits releasing a reservation.

## From 0.7 to 0.8

```sh
npm install --save-exact @pqe-pro/core@0.8.2 @pqe-pro/node@0.8.2 @pqe-pro/source-postgres@0.8.2 @pqe-pro/browser@0.8.2 @pqe-pro/react@0.8.2
```

Protocol v1 is unchanged, and complete query definitions and source configurations stay valid. These changes apply without an edit of yours:

| Change                                                                                           | Check                                                                                                                                       |
| ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| A timeout, HTTP 408 and HTTP 429 now count as failures for the breaker.                          | Only sources with a breaker of their own. A slow service can now open it, and its groups are skipped with circuit_open during the cooldown. |
| The optional group with the shortest timeoutMs starts first. Before, the order of defer decided. | Patches can arrive in another order. Name groups in groupOrder if they have to start before all others.                                     |
| A contract with small declared values reserves less memory.                                      | The same memoryBytes admits more requests at once. Check that the capacity of your databases and services fits.                             |
| The browser store keeps the latest input instead of throwing STORE_RUN_LIMIT for a third run.    | Remove code that catches it to try again. It now means that the store is disposed.                                                          |
| RuntimeQuery.root is optional in TypeScript.                                                     | Check for undefined where your code reads it.                                                                                               |
| Phase records have the new reason rate_limited.                                                  | Accept it if you validate the reasons yourself.                                                                                             |

Nothing has to move to the new, shorter API. To use it, start with [createPqe](#less-wiring-with-createpqe): it replaces the clock, encoder, authority and shutdown that a server wires by hand.

From 0.8.1, the packages use the zod of your application instead of their own copies. Keep yours at 4.4.0 or newer in the 4.x line; beside an older one, npm installs a second copy. In a contract that the browser loads, write `import * as z from "zod"`, so that bundlers can drop what you do not use. Your lockfile now decides the versions of the other dependencies too, so commit it.

From 0.8.1, closing a server no longer waits for connections that clients keep open without a request. Running requests keep their time.

From 0.8.2, a breaker counts every timeout. In 0.8.0 and 0.8.1 it missed some, so a source that does not answer in time can now be skipped with circuit_open earlier than before.

## From 0.8 to 0.9

```sh
npm install --save-exact @pqe-pro/core@0.9.0 @pqe-pro/node@0.9.0 @pqe-pro/source-postgres@0.9.0 @pqe-pro/browser@0.9.0 @pqe-pro/react@0.9.0
```

Protocol v1 is unchanged, and your query definitions, contracts and source configurations stay valid. These changes apply without an edit of yours:

| Change                                                                                                                              | Check                                                                                                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A request reserves about half as much memory.                                                                                       | The same memoryBytes admits about twice as many requests at once. Check that your databases and services can take them. To keep the admission of 0.8, pass limits: { materializationOverheadFactor: 4 }. |
| The modes page, enrich and search run up to four groups of a request at once while their source is free. Before, it was always two. | Check that a service can take four calls of one request at the same moment. To keep two, pass policy: { extraGroups: 0 }. Queries without a mode, and those that set maxConcurrentGroups, do not change. |
| A value that was checked and frozen is not checked again.                                                                           | Your schemas have to give the same answer for the same value. One that looks at a clock or a counter is asked less often. Put such rules into a loader.                                                  |
| ProgressiveReducer.group returns the same cell objects each time instead of new copies.                                             | Only if your code relies on a new object for every call. The cells are frozen, as before.                                                                                                                |
| A page or group may read 4096 object keys and 16384 values from a service, whatever its number of rows.                             | Before, few rows allowed less, so some answers that failed are now accepted.                                                                                                                             |
| Too many keys in an answer of a REST or HTTP service are reported as JSON_KEY_LIMIT in error.cause. Before, it was INVALID_JSON.    | Only if you search your log or raise alarms by this text.                                                                                                                                                |
| SourceAdapter.kind has the new value mongodb.                                                                                       | Add it to exhaustive switches.                                                                                                                                                                           |

New are [MongodbSource](#mongodb) in the package @pqe-pro/source-mongodb and [GraphqlSource](#a-graphql-service) in @pqe-pro/source-http. Nothing has to move to them.

Compare memory and load before and after the upgrade with pqe.explain() and with [the figures for each mode](#choosing-memorybytes).

## Verify both sides

Run the Board smoke test, then your own identity, isolation, partial response, disconnect and shutdown tests. Compare browser hydration and endpoint behavior before routing production traffic. Retain the prior lockfile and deployment artifacts for rollback. Consult the [changelog](https://github.com/watscho/pqe-pro/blob/main/CHANGELOG.md) for patch-specific changes.

# HTTP and NDJSON

Send uncompressed JSON with Content-Type application/json. Limit the body to 16384 bytes. Use the exact route without a query string. Identity comes from trusted authentication. Do not send tenant or principal fields in the request.

## POST /v1/query/ndjson

Set Accept to application/x-ndjson. The following request works with the [local Board server](#quick-start).

```json
{
  "protocolVersion": 1,
  "query": "boards.items.v1",
  "input": { "board": "main", "size": 20 },
  "defer": ["activity"]
}
```

Check X-PQE-Protocol-Version is 1 and correlate X-PQE-Request-Id with every event. Split UTF-8 by newlines across chunk boundaries. Sequence numbers start at zero. This illustrative response shows a real zero count and no unresolved cells.

```json
{"protocolVersion":1,"requestId":"demo","seq":0,"type":"initial","query":"boards.items.v1","page":{"items":[{"id":"a","title":"Review"}],"pageInfo":{"endCursor":null,"hasNextPage":false}},"pendingGroups":["activity"]}
{"protocolVersion":1,"requestId":"demo","seq":1,"type":"patch","group":"activity","items":[{"id":"a","result":{"status":"ready","value":{"count":0}}}]}
{"protocolVersion":1,"requestId":"demo","seq":2,"type":"complete","status":"full","reason":"finished","pendingResolution":[],"summary":{"entities":1,"requestedCells":1,"ready":1,"unavailable":0,"error":0,"skipped":0},"elapsedMs":12}
```

A successful HTTP status only establishes that delivery began. Check the [completion](#api/core/protocol/Complete) for full, partial or failed outcomes. Resolve remaining groups using pendingResolution. If the connection closes early, preserve validated rows and report interruption.

## POST /v1/query/json

Use the same envelope with Accept application/json. The response is a [PublicSnapshot](#api/core/protocol/PublicSnapshot) with phase, initial, patches and completion. Validate the entire object before rendering. Aggregate delivery waits for completion and reserves additional memory.

## POST /v1/enrichment

This route requires a query with enrichment enabled. Board does not enable it. Send protocolVersion, query, input, a nonempty defer list of up to four groups and an ids array of 1–50 authorized row IDs. Recheck access server-side, including membership of every requested ID. Match the response request ID to this second request.

```ts
// enrichment.ts
import { validateEnrichment } from "@pqe-pro/core/protocol";
import { boardContract } from "./contract.ts";

export function checkEnrichment(raw: unknown, ids: string[], requestId: string) {
  return validateEnrichment(boardContract, raw, ["activity"], ids, requestId);
}
```

## Handle a preinitial failure

Before publication the server can send application/problem+json. Validate the five fields type, title, status, code and requestId. Check the status and request ID against the HTTP response. Use [PublicProblemCode](#api/core/protocol/PublicProblemCode) for application decisions. After publication a transport fault can only interrupt the stream.

```ts
// problem.ts
import type { ClientRejection } from "@pqe-pro/browser";

export function message(problem: ClientRejection) {
  switch (problem.code) {
    case "UNAUTHENTICATED": return "Sign in again.";
    case "FORBIDDEN": return "This board is outside your access.";
    case "INVALID_CURSOR": return "Open the first page again.";
    case "OVERLOADED":
    case "RATE_LIMITED": return "Service is busy. Try again later.";
    default: return "Unable to load this page.";
  }
}
```
