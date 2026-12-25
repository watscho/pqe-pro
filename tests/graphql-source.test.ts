// GraphqlSource against the reference server of the GraphQL Foundation over HTTPS. Written answers
// stand in only for what that server never sends: throttling, status 294 and answers of a proxy.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { buildSchema, GraphQLError } from "graphql";
import { createHandler } from "graphql-http/lib/use/http";
import { z } from "zod";
import { expectedFailure } from "../src/execution/application/error-report.ts";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { executeSsr } from "../src/execution/application/ssr.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import {
  graphqlErrorAt,
  graphqlPartial,
  GraphqlSource,
  type GraphqlCall,
  type GraphqlSourceOptions,
} from "../src/exports/http.ts";
import { createPqe } from "../src/execution/presentation/node/create-pqe.ts";
import { deferred } from "./helpers.ts";

const tls = { cert: "", key: "" };
let directory: string;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "pqe-graphql-"));
  const [key, cert] = [join(directory, "server.key"), join(directory, "server.pem")];
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  execFileSync("openssl", [...request, "-keyout", key, "-out", cert], { stdio: "ignore" });
  Object.assign(tls, { cert: await readFile(cert, "utf8"), key: await readFile(key, "utf8") });
});
after(() => rm(directory, { recursive: true, force: true }));

const schema = buildSchema(`
  type Product { id: ID!, title: String!, price: Int, owner: String!, discount(percent: Int): Int }
  type Query { product(id: ID!): Product, nodes(ids: [ID!]!): [Product], shop: Product!, slow: Int }
  type Mutation { remove(id: ID!): Boolean }
`);
const failed = (code?: string) =>
  new GraphQLError("secret of the service", code ? { extensions: { code } } : {});
function product({ id }: { id: string }) {
  if (id === "missing") {
    throw failed("NOT_FOUND");
  }
  return {
    id,
    title: `Product ${id}`,
    price: () => {
      if (id === "broken") {
        throw failed();
      }
      return id.length;
    },
    owner: () => {
      throw failed("FORBIDDEN");
    },
  };
}
const slow = { started: deferred<undefined>(), closed: deferred<undefined>() };
const rootValue = {
  product,
  nodes: ({ ids }: { ids: string[] }) =>
    ids.map((id) => {
      try {
        return product({ id });
      } catch (error) {
        return error;
      }
    }),
  shop: () => {
    throw failed("INTERNAL_SERVER_ERROR");
  },
  slow: () => {
    slow.started.resolve(undefined);
    return new Promise(() => undefined);
  },
};
const operations = {
  product: "query Product($id: ID!) { product(id: $id) { title price } }",
  owner: "query Owner($id: ID!) { product(id: $id) { owner } }",
  prices: "query Prices($ids: [ID!]!) { nodes(ids: $ids) { price } }",
  shop: "{ shop { title } }",
  gone: "query Gone($id: ID!) {\n  product(id: $id) { title weight }\n}",
  typed: "query Typed($percent: Int) { product(id: 1) { discount(percent: $percent) } }",
  slow: "{ slow }",
};

type Handler = (request: IncomingMessage, response: ServerResponse) => unknown;
async function service(t: TestContext, handler: Handler): Promise<string> {
  const server = createServer(tls, (request, response) => {
    void handler(request, response);
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "localhost", resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `https://localhost:${String((server.address() as AddressInfo).port)}/graphql`;
}
const reference = (t: TestContext) => service(t, createHandler({ schema, rootValue }));
/** Answers every request the same way. */
const written = (t: TestContext, status: number, body: unknown, type = "application/json") =>
  service(t, (request, response) => {
    request.resume();
    response.writeHead(status, { "content-type": type }).end(JSON.stringify(body));
  });
const host = () => ({ clock: systemClock, generation: randomUUID() });
function graphql(t: TestContext, url: string, options: Partial<GraphqlSourceOptions> = {}) {
  const source = new GraphqlSource(
    { id: "shop", url, ca: tls.cert, operations, ...options },
    host(),
  );
  t.after(() => source.close());
  return source;
}
function start(source: GraphqlSource, input: unknown) {
  const controller = new AbortController();
  const context = callContext({
    clock: systemClock,
    signal: controller.signal,
    tenantId: "acme",
    kind: "group",
    requestId: "graphql",
    operationId: randomUUID(),
    deadlineAtMs: systemClock.now() + 1000,
  });
  const operation = source.start(input, { ...context, acquired: () => Promise.resolve() });
  return { ...operation, controller };
}
const read = (source: GraphqlSource, call: GraphqlCall) => start(source, call).result;
const counted = new Set(["transport", "server"]);
/** A failed call: its code, whether it counts for the breaker, and what `onError` receives. */
async function failure(source: GraphqlSource, input: unknown) {
  try {
    await start(source, input).result;
  } catch (error) {
    assert.ok(error instanceof TaskFailure);
    const counts = error instanceof SourceFailure && counted.has(error.category);
    const reason = error.cause instanceof Error ? error.cause.message : null;
    assert.equal(expectedFailure(error), reason === null);
    return [error.code, counts ? "counts" : "-", reason];
  }
  return assert.fail("The call succeeded");
}

void test("a registered query returns its data, and variables travel apart from its text", async (t) => {
  const requests: { headers: IncomingMessage["headers"]; port: unknown; body: string }[] = [];
  const answer = createHandler({ schema, rootValue });
  const url = await service(t, (request, response) => {
    const seen = { headers: request.headers, port: request.socket.remotePort, body: "" };
    requests.push(seen);
    request.on("data", (chunk: Buffer) => (seen.body += chunk.toString()));
    return answer(request, response);
  });
  const source = graphql(t, url, { token: () => "current-token" });
  const id = '1") { id } remove(id: "1';
  const call = { operation: "product", variables: { id } };
  assert.deepEqual(await read(source, call), {
    product: { title: `Product ${id}`, price: id.length },
  });
  assert.deepEqual(await read(source, { ...call, partial: true }), {
    data: { product: { title: `Product ${id}`, price: id.length } },
    errors: [],
  });
  const [first, second] = requests;
  assert.deepEqual(JSON.parse(first?.body ?? ""), {
    query: operations.product,
    operationName: "Product",
    variables: { id },
  });
  assert.equal(first?.headers.authorization, "Bearer current-token");
  assert.equal(first.headers.accept, "application/graphql-response+json, application/json;q=0.9");
  assert.equal(first.port, second?.port);
});

void test("a failure of the reference server fails the call and says where", async (t) => {
  const source = graphql(t, await reference(t));
  const product = (operation: string, id: string) => ({ operation, variables: { id } });
  for (const [call, expected] of [
    // An error without a code is an unexpected one of the service.
    [product("product", "broken"), ["UPSTREAM_ERROR", "counts", null]],
    [{ operation: "shop" }, ["UPSTREAM_ERROR", "counts", null]],
    [
      product("product", "missing"),
      ["UPSTREAM_ERROR", "-", "GRAPHQL_FIELD_FAILED: product product NOT_FOUND"],
    ],
    [
      product("owner", "1"),
      ["UPSTREAM_ERROR", "-", "GRAPHQL_FIELD_FAILED: owner product.owner FORBIDDEN"],
    ],
    [product("gone", "1"), ["UPSTREAM_ERROR", "-", "GRAPHQL_REQUEST_REFUSED: gone 2:28"]],
    // The server says: Variable "$percent" got invalid value "secret".
    [
      { operation: "typed", variables: { percent: "secret" } },
      ["UPSTREAM_ERROR", "-", "GRAPHQL_REQUEST_REFUSED: typed 1:13"],
    ],
  ] as const) {
    assert.deepEqual(await failure(source, call), expected);
  }
});

void test("the body of an answer decides, whatever the status says", async (t) => {
  const own = "application/graphql-response+json";
  const data = { product: { title: "Lamp", price: null } };
  const at = (code: string | null, more = {}) => ({
    message: "secret 42",
    path: ["product", "price"],
    locations: [{ line: 3, column: 7 }],
    ...(code === null ? {} : { extensions: { code, stacktrace: ["secret"] } }),
    ...more,
  });
  const refused = (reason: string) => ["UPSTREAM_ERROR", "-", reason];
  const outage = ["UPSTREAM_ERROR", "counts", null];
  for (const [status, body, type, expected] of [
    [294, { data, errors: [at(null)] }, own, outage],
    [200, { data, errors: [at("SERVICE_UNAVAILABLE")] }, own, outage],
    [200, { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] }, own, outage],
    // GitHub, whose limit has both spellings.
    [200, { errors: [{ message: "x", type: "RATE_LIMIT" }] }, "application/json", outage],
    [200, { errors: [{ message: "x", type: "RATE_LIMITED" }] }, "application/json", outage],
    [200, { data: null, errors: [at("db-down")] }, own, outage],
    [503, { errors: [at("FORBIDDEN")] }, own, outage],
    [429, { errors: [at("FORBIDDEN")] }, own, outage],
    // One reason of the host among outages is worth a report.
    [
      200,
      { data, errors: [at("THROTTLED"), at("FORBIDDEN")] },
      own,
      refused("GRAPHQL_FIELD_FAILED: product product.price FORBIDDEN"),
    ],
    [
      200,
      { data: { product: null }, errors: [{ type: "NOT_FOUND", path: ["product"] }] },
      "application/json",
      refused("GRAPHQL_FIELD_FAILED: product product NOT_FOUND"),
    ],
    [422, { errors: [at(null)] }, own, refused("GRAPHQL_REQUEST_REFUSED: product 3:7")],
    [
      401,
      { errors: [{ message: "x", extensions: { code: "UNAUTHENTICATED" } }] },
      own,
      refused("GRAPHQL_REQUEST_REFUSED: product UNAUTHENTICATED"),
    ],
    // What a service puts into the wrong place never reaches the log.
    [
      400,
      { errors: [{ path: ["secret 42"], locations: "secret", extensions: { code: "secret 42" } }] },
      own,
      refused("GRAPHQL_REQUEST_REFUSED: product"),
    ],
    [400, { errors: [at("X")] }, "application/json", refused("HTTP 400: product")],
    [404, { data }, "application/json", refused("HTTP 404: product")],
    [
      200,
      { hello: 1 },
      "application/json",
      ["INVALID_RESULT", "-", "NOT_A_GRAPHQL_RESPONSE: product"],
    ],
    [200, { data: null }, own, ["INVALID_RESULT", "-", "NOT_A_GRAPHQL_RESPONSE: product"]],
    [200, {}, "text/html", ["INVALID_RESULT", "-", "UNEXPECTED_CONTENT_TYPE_OR_ENCODING"]],
  ] as const) {
    const url = await written(t, status, body, type);
    const source = graphql(t, url, { serviceErrors: ["db-down"] });
    const call = { operation: "product", variables: { id: "1" } };
    assert.deepEqual(await failure(source, call), expected, JSON.stringify([status, body]));
  }
  // `errors: null` is not allowed, but some servers send it with a complete answer.
  const source = graphql(t, await written(t, 200, { data, errors: null }));
  assert.deepEqual(await read(source, { operation: "product" }), data);
});

void test("a partial call fails only if nothing arrived", async (t) => {
  const source = graphql(t, await reference(t));
  const partial = { operation: "product", partial: true };
  assert.deepEqual(await read(source, { ...partial, variables: { id: "broken" } }), {
    data: { product: { title: "Product broken", price: null } },
    errors: [{ path: ["product", "price"], code: null }],
  });
  assert.deepEqual(await read(source, { ...partial, variables: { id: "missing" } }), {
    data: { product: null },
    errors: [{ path: ["product"], code: "NOT_FOUND" }],
  });
  const gone = { ...partial, operation: "gone", variables: { id: "1" } };
  assert.deepEqual(await failure(source, gone), [
    "UPSTREAM_ERROR",
    "-",
    "GRAPHQL_REQUEST_REFUSED: gone 2:28",
  ]);
  const outage = ["UPSTREAM_ERROR", "counts", null];
  assert.deepEqual(await failure(source, { ...partial, operation: "shop" }), outage);
  const lost = { data: { nodes: null }, errors: [{ path: ["nodes"] }] };
  const empty = graphql(t, await written(t, 200, lost));
  assert.deepEqual(await failure(empty, { ...partial, operation: "prices" }), outage);
});

void test("an error is found at its value, inside it and around it", () => {
  const inside = { path: ["nodes", 1, "price"], code: "A" };
  const around = { path: ["others"], code: "B" };
  assert.equal(graphqlErrorAt([inside, around], "nodes", 1), inside);
  assert.equal(graphqlErrorAt([inside, around], "nodes"), inside);
  assert.equal(graphqlErrorAt([inside, around], "others", 7, "price"), around);
  assert.equal(graphqlErrorAt([inside, around], "nodes", 2), undefined);
  assert.equal(graphqlErrorAt([inside, around], "nodes", 1, "title"), undefined);
  // Without a place, any value could be the one that failed.
  const nowhere = { path: [], code: null };
  assert.equal(graphqlErrorAt([nowhere], "nodes", 2), nowhere);
});

void test("a source starts only with one readable query per name", async (t) => {
  const create = (query: string) => () =>
    graphql(t, "https://shop.example", { operations: { query } });
  for (const query of [
    "{ product }",
    "query { product }",
    "query ($id: ID!) { product(id: $id) { id } }",
    'query Q($f: F = {a: "}", b: [1]}) @live(x: {y: 1}) { product(note: """ { \\""" { """) { id } }',
    "# mutation {\nfragment F on Product { id } query Q { product { ...F } }",
    "query Q { product { ...F } }\nfragment F on Product { id }",
    "\uFEFFquery Q { mutation, subscription }",
  ]) {
    assert.doesNotThrow(create(query), query);
  }
  for (const [query, cause] of [
    ["mutation Q { remove(id: 1) }", "EXPECTED_ONE_QUERY"],
    ["subscription Q { product }", "EXPECTED_ONE_QUERY"],
    ["query A { product } mutation B { remove(id: 1) }", "EXPECTED_ONE_QUERY"],
    ["query A { product } query B { product }", "EXPECTED_ONE_QUERY"],
    ["# query {\nmutation { remove(id: 1) }", "EXPECTED_ONE_QUERY"],
    ["fragment F on Product { id }", "EXPECTED_ONE_QUERY"],
    ["type Query { product: Int }", "EXPECTED_ONE_QUERY"],
    ["", "EXPECTED_ONE_QUERY"],
    ["query Q { product", "UNBALANCED_BRACKETS"],
    ["query Q { product(id: [1) }", "UNBALANCED_BRACKETS"],
    ["query Q", "UNBALANCED_BRACKETS"],
  ] as const) {
    assert.throws(
      create(query),
      (error: Error) =>
        error.message === "INVALID_GRAPHQL_OPERATION: query" &&
        (error.cause as Error).message === cause,
      query,
    );
  }
  assert.throws(create(`{ ${"product ".repeat(1600)}}`), /GRAPHQL_OPERATION_TOO_LARGE: query/u);
  for (const [options, reason] of [
    [{ url: "http://shop.example" }, /INVALID_GRAPHQL_URL/u],
    [{ url: "https://shop.example/?key=1" }, /INVALID_GRAPHQL_URL/u],
    [{ headers: { accept: "text/html" } }, /INVALID_GRAPHQL_HEADER: accept/u],
    [{ serviceErrors: ["not a code"] }, /serviceErrors/u],
    [{ capacity: 2, rootReserve: 2 }, /root reserve below capacity/u],
    [{ routes: {} }, /unrecognized_keys/u],
  ] as const) {
    assert.throws(() => graphql(t, "https://shop.example", options as never), reason);
  }
});

void test("a wrong call is refused before anything is sent and tells the host why", async (t) => {
  let requests = 0;
  const url = await service(t, (_request, response) => {
    requests++;
    response.end();
  });
  const source = graphql(t, url);
  const ids = Array.from({ length: 50 }, () => "x".repeat(400));
  for (const [input, reason] of [
    [{ operation: "remove" }, "UNREGISTERED_GRAPHQL_OPERATION: remove"],
    [{ operation: "prices", variables: { ids } }, "GRAPHQL_REQUEST_TOO_LARGE: prices"],
    [{ operation: "prices", variables: { secret: 1n } }, "GRAPHQL_VARIABLES_NOT_JSON: prices"],
  ] as const) {
    assert.throws(
      () => start(source, input),
      (error: Error) =>
        !expectedFailure(error) &&
        error.message === "INVALID_RESULT" &&
        (error.cause as Error).message === reason,
    );
  }
  assert.throws(() => start(source, { operation: "shop", query: "{ shop }" }), /INVALID_RESULT/u);
  assert.equal(requests, 0);
  assert.deepEqual(source.snapshot(), { active: 0 });
});

void test("a refusal leaves nothing unknown; a cancelled call may have run", async (t) => {
  const url = await service(t, (request, response) => {
    response.once("close", () => slow.closed.resolve(undefined));
    return createHandler({ schema, rootValue })(request, response);
  });
  const source = graphql(t, url, { capacity: 1 });
  const refused = start(source, { operation: "gone", variables: { id: "1" } });
  await assert.rejects(refused.result, /UPSTREAM_ERROR/u);
  assert.deepEqual(await refused.settled, { state: "settled", unknownRemoteOutcomes: 0 });

  const held = start(source, { operation: "slow" });
  await slow.started.promise;
  assert.throws(() => start(source, { operation: "shop" }), /OVERLOADED/u);
  assert.throws(() => source.close(), /GRAPHQL_OPERATIONS_STILL_OWNED/u);
  held.controller.abort(new TaskFailure("CANCELLED"));
  await assert.rejects(held.result, /CANCELLED/u);
  assert.deepEqual(await held.settled, { state: "settled", unknownRemoteOutcomes: 1 });
  await slow.closed.promise;
  assert.deepEqual(source.snapshot(), { active: 0 });
});

const amount = z.strictObject({ amount: z.number() });
const page = defineContract({
  id: "page.v1",
  mode: "page",
  input: z.strictObject({}),
  base: z.strictObject({ id: z.string() }),
  groups: { price: amount },
});
/** A page of these products, whose prices come from the service in one call. */
async function prices(t: TestContext, url: string, ids: readonly string[], partial: boolean) {
  const reports: string[] = [];
  const pqe = await createPqe({
    memoryBytes: 64 * 1024 * 1024,
    // Without an HTTP request there is no evidence for a function to read.
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      resolve: async () => ({
        tenantId: "acme",
        principalId: null,
        authScopeVersion: "1",
        context: null,
      }),
    },
    onError: ({ error }) => {
      const { cause } = error as Error;
      reports.push(cause instanceof Error ? cause.message : String(error));
    },
    sources: (sourceHost) => [
      new GraphqlSource(
        {
          ...{ id: "shop", url, ca: tls.cert, operations },
          breaker: { samples: 3, failureRatio: 1, cooldownMs: 60_000 },
        },
        sourceHost,
      ),
    ],
    queries: [
      defineQuery({
        contract: page,
        identityContext: z.null(),
        authorizationOutput: z.null(),
        authorize: async () => null,
        root: {
          source: "shop",
          load: async () => ({
            items: ids.map((id) => ({ id })),
            pageInfo: { endCursor: null, hasNextPage: false },
          }),
        },
        groups: {
          price: {
            source: "shop",
            async load({ ids: rows }, context) {
              const call: GraphqlCall = { operation: "prices", variables: { ids: rows } };
              const nodes = z.object({
                nodes: z.array(z.object({ price: z.number().nullable() }).nullable()),
              });
              const { data, errors } = partial
                ? await context.call("shop", { ...call, partial }, graphqlPartial(nodes))
                : { data: await context.call("shop", call, nodes), errors: [] };
              return rows.map((id, index) => {
                const error = graphqlErrorAt(errors, "nodes", index);
                const price = data.nodes[index]?.price;
                if (error && error.code !== "NOT_FOUND") {
                  return { id, result: { status: "error", code: "UPSTREAM_ERROR" } as const };
                }
                return {
                  id,
                  result:
                    typeof price === "number"
                      ? ({ status: "ready", value: { amount: price } } as const)
                      : ({ status: "unavailable", reason: "not_found" } as const),
                };
              });
            },
          },
        },
      }),
    ],
  });
  t.after(() => pqe.close());
  let request = 0;
  async function results(): Promise<Record<string, number>> {
    const { patches } = await executeSsr(pqe.engine, page, ["price"], {
      requestId: `prices-${String(++request)}`,
      readRequest: async () => ({
        protocolVersion: 1,
        query: page.id,
        input: {},
        defer: ["price"],
      }),
    });
    const counts: Record<string, number> = {};
    for (const { result } of patches.flatMap(({ items }) => items)) {
      const detail = "code" in result ? result.code : "reason" in result ? result.reason : "";
      const name = `${result.status} ${detail}`.trim();
      counts[name] = (counts[name] ?? 0) + 1;
    }
    return counts;
  }
  return { results, reports, ready: () => pqe.ready };
}

void test("one failed row costs the page one row with a partial call, and all without", async (t) => {
  const url = await reference(t);
  const ids = Array.from({ length: 18 }, (_, index) => `p${String(index)}`);
  ids[3] = "broken";
  ids[7] = "missing";
  const kept = await prices(t, url, ids, true);
  const expected = { ready: 16, "error UPSTREAM_ERROR": 1, "unavailable not_found": 1 };
  assert.deepEqual(await kept.results(), expected);
  assert.deepEqual(kept.reports, []);
  const lost = await prices(t, url, ids, false);
  assert.deepEqual(await lost.results(), { "error UPSTREAM_ERROR": 18 });
  assert.deepEqual(lost.reports, ["GRAPHQL_FIELD_FAILED: prices nodes.7 NOT_FOUND"]);
});

void test("throttling with status 200 opens the breaker; a wrong query never does", async (t) => {
  const throttled = { errors: [{ message: "Throttled", extensions: { code: "THROTTLED" } }] };
  const busy = await prices(t, await written(t, 200, throttled), ["p1"], false);
  const wrong = await prices(t, await reference(t), ["missing"], false);
  for (let round = 0; round < 3; round++) {
    assert.deepEqual(await busy.results(), { "error UPSTREAM_ERROR": 1 });
    assert.deepEqual(await wrong.results(), { "error UPSTREAM_ERROR": 1 });
  }
  assert.deepEqual(await busy.results(), { "skipped circuit_open": 1 });
  assert.deepEqual(await wrong.results(), { "error UPSTREAM_ERROR": 1 });
  assert.deepEqual(busy.reports, []);
  assert.equal(wrong.reports.length, 4);
  assert.ok(busy.ready() && wrong.ready());
});
