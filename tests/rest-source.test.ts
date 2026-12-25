import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { IncomingHttpHeaders, ServerResponse } from "node:http";
import { createServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { z } from "zod";
import { expectedFailure, type ErrorReport } from "../src/execution/application/error-report.ts";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { executeSsr } from "../src/execution/application/ssr.ts";
import { callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import {
  HttpSource,
  RestSource,
  type RestCall,
  type RestSourceOptions,
} from "../src/exports/http.ts";
import { createPqe, type PqeOptions } from "../src/execution/presentation/node/create-pqe.ts";
import { deferred } from "./helpers.ts";

interface Call {
  readonly method: string | undefined;
  readonly url: string | undefined;
  readonly headers: IncomingHttpHeaders;
  readonly body: string;
  readonly port: number | undefined;
}
type Answer = (call: Call, response: ServerResponse) => void;
const tls = { cert: "", key: "" };
let directory: string;

before(async () => {
  directory = await mkdtemp(join(tmpdir(), "pqe-rest-"));
  const [key, cert] = [join(directory, "server.key"), join(directory, "server.pem")];
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  const request = ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", ...subject];
  execFileSync("openssl", [...request, "-keyout", key, "-out", cert], { stdio: "ignore" });
  Object.assign(tls, { cert: await readFile(cert, "utf8"), key: await readFile(key, "utf8") });
});
after(() => rm(directory, { recursive: true, force: true }));

function json(response: ServerResponse, status: number, value: unknown, type = "application/json") {
  response.writeHead(status, { "content-type": type }).end(JSON.stringify(value));
}
/** An ordinary HTTPS service on loopback. It answers with the request unless a test says otherwise. */
async function service(t: TestContext, answer?: Answer) {
  const calls: Call[] = [];
  const server = createServer(tls, (request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const { method, url, headers, socket } = request;
      const body = Buffer.concat(chunks).toString();
      const call = { method, url, headers, body, port: socket.remotePort };
      calls.push(call);
      if (answer) {
        answer(call, response);
      } else {
        json(response, 200, { method, url });
      }
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "localhost", resolve);
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const { port } = server.address() as AddressInfo;
  return { calls, url: `https://localhost:${String(port)}/api` };
}
const host = () => ({ clock: systemClock, generation: randomUUID() });
const routes = {
  product: "GET /products/{id}",
  list: "GET /products",
  search: "POST /search",
  file: "GET /files/{first}{second}",
};
function restSource(t: TestContext, url: string, options: Partial<RestSourceOptions> = {}) {
  const source = new RestSource({ id: "shop", url, ca: tls.cert, routes, ...options }, host());
  t.after(() => source.close());
  return source;
}
function start(source: RestSource | HttpSource, input: unknown, timeoutMs = 1000) {
  const controller = new AbortController();
  const context = callContext({
    clock: systemClock,
    signal: controller.signal,
    tenantId: "acme",
    kind: "group",
    requestId: "rest",
    operationId: randomUUID(),
    deadlineAtMs: systemClock.now() + timeoutMs,
  });
  const operation = source.start(input, { ...context, acquired: () => Promise.resolve() });
  return { ...operation, controller };
}
const identity: PqeOptions["identity"] = {
  sources: [],
  maxBusinessCalls: 0,
  resolve: async () => ({
    tenantId: "acme",
    principalId: null,
    authScopeVersion: "v1",
    context: null,
  }),
};
/** What a loader needs of its context. */
interface Reader {
  call<T>(source: string, input: RestCall, output: z.ZodType<T>): Promise<T>;
}
const read = (source: RestSource, call: RestCall) => start(source, call).result;
/** The failure of a call as the host sees it: code, category, reason and whether it is reported. */
async function failure(source: RestSource | HttpSource, input: unknown) {
  try {
    const { result } = start(source, input);
    await result;
  } catch (error) {
    assert.ok(error instanceof TaskFailure);
    return {
      code: error.code,
      category: error instanceof SourceFailure ? error.category : null,
      reason: error.cause instanceof Error ? error.cause.message : null,
      reported: !expectedFailure(error),
    };
  }
  return assert.fail("The call succeeded");
}

void test("registered routes read an ordinary service with values, a query and a body", async (t) => {
  const { url, calls } = await service(t);
  const source = restSource(t, `${url}/`);
  for (const [call, method, path] of [
    [{ route: "product", path: { id: 42 } }, "GET", "/api/products/42"],
    [
      { route: "product", path: { id: "a/b?c#d é" } },
      "GET",
      "/api/products/a%2Fb%3Fc%23d%20%C3%A9",
    ],
    [{ route: "product", path: { id: "%2e%2e" } }, "GET", "/api/products/%252e%252e"],
    [{ route: "product", path: { id: "v1..2" } }, "GET", "/api/products/v1..2"],
    [
      { route: "list", query: { id: ["1", "2"], cursor: null, all: false, q: "a&b=1#x" } },
      "GET",
      "/api/products?id=1&id=2&all=false&q=a%26b%3D1%23x",
    ],
    [{ route: "search", body: { text: "lamp" } }, "POST", "/api/search"],
  ] as const satisfies readonly (readonly [RestCall, string, string])[]) {
    assert.deepEqual(await read(source, call), { method, url: path });
  }
  assert.equal(calls.at(-1)?.body, '{"text":"lamp"}');
  assert.equal(calls[0]?.headers.authorization, undefined);
  assert.equal(calls[0]?.body, "");
});

void test("a value never changes the route, and a wrong call names only the route", async (t) => {
  const { url, calls } = await service(t);
  const source = restSource(t, url);
  const changes = "REST_PATH_VALUE_CHANGES_ROUTE: GET /products/{id}";
  for (const [input, reason] of [
    [{ route: "product", path: { id: ".." } }, changes],
    [{ route: "product", path: { id: "." } }, changes],
    [{ route: "product", path: { id: "../admin" } }, changes],
    [{ route: "product", path: { id: "x\\..\\admin" } }, changes],
    [{ route: "product", path: { id: "\ud800" } }, changes],
    [
      { route: "file", path: { first: ".", second: "." } },
      "REST_PATH_VALUE_CHANGES_ROUTE: GET /files/{first}{second}",
    ],
    [{ route: "product" }, "REST_PATH_VALUES_DIFFER: GET /products/{id}"],
    [{ route: "product", path: { ID: "1" } }, "REST_PATH_VALUES_DIFFER: GET /products/{id}"],
    [{ route: "list", path: { id: "1" } }, "REST_PATH_VALUES_DIFFER: GET /products"],
    [{ route: "list", body: {} }, "REST_BODY_WITHOUT_POST: GET /products"],
    [{ route: "list", query: { q: "x".repeat(9000) } }, "REST_URL_TOO_LONG: GET /products"],
    [{ route: "prodcut" }, "UNREGISTERED_REST_ROUTE: prodcut"],
  ] as const) {
    const expected = { code: "INVALID_RESULT", category: null, reason, reported: true };
    assert.deepEqual(await failure(source, input), expected);
  }
  const foreign = await failure(source, { route: "list", url: "https://other.example" });
  assert.match(foreign.reason ?? "", /unrecognized_keys/u);
  assert.equal(calls.length, 0);
});

void test("a wrong registration stops the start", () => {
  const url = "https://shop.example/api";
  for (const [options, reason] of [
    [{ url: "http://shop.example" }, /INVALID_REST_URL/u],
    [{ url: "https://user:secret@shop.example" }, /INVALID_REST_URL/u],
    [{ url: "https://shop.example?key=1" }, /INVALID_REST_URL/u],
    [{ routes: { list: "/products" } }, /INVALID_REST_ROUTE: \/products/u],
    [{ routes: { list: "PUT /products" } }, /INVALID_REST_ROUTE/u],
    [{ routes: { list: "GET /a/../b" } }, /INVALID_REST_ROUTE/u],
    [{ routes: { list: "GET //other.example/a" } }, /INVALID_REST_ROUTE/u],
    [{ routes: { list: "GET /a/{id" } }, /INVALID_REST_ROUTE/u],
    [{ routes: { list: "GET /a/{id}/{id}" } }, /INVALID_REST_ROUTE/u],
    [{ routes: { list: "GET /a?b=1" } }, /INVALID_REST_ROUTE/u],
    [{ headers: { Host: "other.example" } }, /INVALID_REST_HEADER: Host/u],
    [{ headers: { authorization: "Basic x" }, token: "t" }, /INVALID_REST_HEADER/u],
    [{ headers: { "x-key": "a\r\nb: c" } }, /invalid_format/u],
    [{ capacity: 2, rootReserve: 2 }, /root reserve below capacity/u],
    [{ capacity: 33 }, /too_big/u],
    [{ maxDurationMs: 20_001 }, /too_big/u],
  ] as const satisfies readonly (readonly [Partial<RestSourceOptions>, RegExp])[]) {
    assert.throws(() => new RestSource({ id: "shop", url, routes, ...options }, host()), reason);
  }
});

void test("the service is told who calls: a token, a function that gives one, or a header", async (t) => {
  const { url } = await service(t, ({ headers }, response) => {
    json(response, 200, [headers.authorization ?? null, headers["x-api-key"] ?? null]);
  });
  const call = { route: "list" };
  assert.deepEqual(await read(restSource(t, url, { token: "short" }), call), [
    "Bearer short",
    null,
  ]);
  let count = 0;
  const rotating = restSource(t, url, { token: () => `t${String(++count)}` });
  assert.deepEqual(await read(rotating, call), ["Bearer t1", null]);
  assert.deepEqual(await read(rotating, call), ["Bearer t2", null]);
  const headers = restSource(t, url, { headers: { "x-api-key": "k1" } });
  assert.deepEqual(await read(headers, call), [null, "k1"]);

  const reason = "REST_TOKEN_NOT_A_HEADER_VALUE";
  const waiting = (() => Promise.resolve("t")) as unknown as () => string;
  for (const token of [() => "", () => "a\nb", waiting]) {
    const { reason: actual, reported } = await failure(restSource(t, url, { token }), call);
    assert.deepEqual([actual, reported], [reason, true]);
  }
});

void test("a status says who is at fault, and only the host's fault has a reason", async (t) => {
  let status = 0;
  const { url } = await service(t, (_call, response) => {
    json(response, status, { message: "private-detail" });
  });
  const source = restSource(t, url);
  const http = new HttpSource(
    { id: "one", endpoint: url, ca: tls.cert, token: "x".repeat(32) },
    host(),
  );
  await http.verify();
  t.after(() => http.close());
  for (const theirs of [408, 429, 500, 503]) {
    status = theirs;
    const expected = { code: "UPSTREAM_ERROR", category: "server", reason: null, reported: false };
    assert.deepEqual(await failure(source, { route: "list" }), expected);
    assert.deepEqual(await failure(http, {}), expected);
  }
  for (const ours of [302, 400, 401, 403, 410, 422]) {
    status = ours;
    const reason = `HTTP ${String(ours)}`;
    const expected = { code: "UPSTREAM_ERROR", category: "rejected", reported: true };
    const { reason: actual, ...rest } = await failure(source, { route: "list" });
    assert.deepEqual([actual, rest], [`${reason}: GET /products`, expected]);
    assert.deepEqual(await failure(http, {}), { ...expected, reason });
  }
  // A fixed endpoint has no "missing" row, so 404 stays a wrong address there.
  status = 404;
  assert.equal((await failure(http, {})).reason, "HTTP 404");
});

void test("404 is null, whatever its body, and keeps the connection", async (t) => {
  let body = "{}";
  const { url, calls } = await service(t, (_call, response) => {
    response.writeHead(404, { "content-type": "text/html" }).end(body);
  });
  const source = restSource(t, url, { capacity: 1 });
  const missing = { route: "product", path: { id: "9" } };
  for (body of ["{}", "", "<h1>Not found</h1>"]) {
    const { result, settled } = start(source, missing);
    assert.equal(await result, null);
    assert.deepEqual(await settled, { state: "settled", unknownRemoteOutcomes: 0 });
  }
  assert.equal(new Set(calls.map(({ port }) => port)).size, 1);
  body = "x".repeat(200_000);
  assert.equal(await read(source, missing), null);
});

void test("only bounded JSON is accepted, and a long list is not called invalid", async (t) => {
  let answer: Answer = () => undefined;
  const { url } = await service(t, (call, response) => answer(call, response));
  const source = restSource(t, url);
  const list = { route: "list" };
  const wide = Object.fromEntries(Array.from({ length: 21 }, (_, index) => [`k${index}`, 0]));
  for (const type of ["application/json; charset=utf-8", "application/hal+json"]) {
    answer = (_call, response) => json(response, 200, { id: 1 }, type);
    assert.deepEqual(await read(source, list), { id: 1 });
  }
  for (const [value, type, code, reason] of [
    ["<p>", "text/html", "INVALID_RESULT", "UNEXPECTED_CONTENT_TYPE_OR_ENCODING"],
    [Array(201).fill(0), "application/json", "INVALID_RESULT", "JSON_ARRAY_LIMIT"],
    [Array(200).fill(wide), "application/json", "INVALID_RESULT", "JSON_KEY_LIMIT"],
    ["x".repeat(65536), "application/json", "RESPONSE_LIMIT", null],
  ] as const) {
    answer = (_call, response) => json(response, 200, value, type);
    const expected = { code, category: "invalid_response", reason, reported: true };
    assert.deepEqual(await failure(source, list), expected);
  }
  answer = (_call, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end('{"private');
  };
  assert.equal((await failure(source, list)).reason, "INVALID_JSON");
});

void test("a refused certificate is reported before anything is sent; an unreachable service is not", async (t) => {
  const { url, calls } = await service(t);
  const options = { id: "shop", url, routes };
  const publicOnly = new RestSource(options, host());
  t.after(() => publicOnly.close());
  assert.deepEqual(await failure(publicOnly, { route: "list" }), {
    code: "UPSTREAM_ERROR",
    category: "rejected",
    reason: "DEPTH_ZERO_SELF_SIGNED_CERT",
    reported: true,
  });
  assert.equal(calls.length, 0);
  // Port 1 of loopback has no listener.
  assert.deepEqual(await failure(restSource(t, "https://localhost:1"), { route: "list" }), {
    code: "UPSTREAM_ERROR",
    category: "transport",
    reason: null,
    reported: false,
  });
});

void test("a cancelled call keeps its slot until its streams have closed", async (t) => {
  const arrived = deferred<undefined>();
  const { url } = await service(t, () => arrived.resolve(undefined));
  const source = restSource(t, url, { capacity: 1 });
  const { result, settled, controller } = start(source, { route: "list" });
  await arrived.promise;
  assert.throws(() => start(source, { route: "list" }), /OVERLOADED/u);
  assert.throws(() => source.close(), /REST_OPERATIONS_STILL_OWNED/u);
  controller.abort(new TaskFailure("CANCELLED"));
  await assert.rejects(result, /CANCELLED/u);
  assert.deepEqual(await settled, { state: "settled", unknownRemoteOutcomes: 1 });
  assert.deepEqual(source.snapshot(), { active: 0 });

  const late = start(source, { route: "list" }, 30);
  await assert.rejects(late.result, /UPSTREAM_TIMEOUT/u);
  assert.deepEqual(await late.settled, { state: "settled", unknownRemoteOutcomes: 1 });
});

void test("a card reads one row per route and tells a missing value from a wrong schema", async (t) => {
  const { url } = await service(t, (call, response) => {
    if (call.url === "/api/products/42") {
      json(response, 200, { id: "42", title: "Lamp", internal: true });
    } else {
      json(response, 404, {});
    }
  });
  const discount = z.object({ percent: z.number() });
  const group = (schema: z.ZodType<{ percent: number } | null>) => ({
    source: "shop",
    async load({ ids }: { readonly ids: readonly string[] }, context: Reader) {
      const [id = ""] = ids;
      const value = await context.call("shop", { route: "discount", path: { id } }, schema);
      const missing = { status: "unavailable", reason: "not_found" } as const;
      return [{ id, result: value ? ({ status: "ready", value } as const) : missing }];
    },
  });
  const contract = defineContract({
    id: "product.v1",
    mode: "card",
    input: z.strictObject({ id: z.string() }),
    base: z.strictObject({ id: z.string(), title: z.string() }),
    groups: { missing: discount, wrong: discount },
  });
  const reports: ErrorReport[] = [];
  const pqe = await createPqe({
    memoryBytes: 256 * 1024 * 1024,
    queries: [
      defineQuery({
        contract,
        identityContext: z.null(),
        authorizationOutput: z.null(),
        authorize: async () => null,
        root: {
          source: "shop",
          async load({ id }, context) {
            const call: RestCall = { route: "product", path: { id } };
            const { title } = await context.call("shop", call, z.object({ title: z.string() }));
            return { items: [{ id, title }], pageInfo: { endCursor: null, hasNextPage: false } };
          },
        },
        groups: { missing: group(discount.nullable()), wrong: group(discount) },
      }),
    ],
    identity,
    sources: (sourceHost) => [
      new RestSource(
        {
          id: "shop",
          url,
          ca: tls.cert,
          routes: { product: "GET /products/{id}", discount: "GET /products/{id}/discount" },
        },
        sourceHost,
      ),
    ],
    onError: (report) => {
      reports.push(report);
    },
  });
  t.after(() => pqe.close());
  const names = ["missing", "wrong"] as const;
  const { initial, patches } = await executeSsr(pqe.engine, contract, names, {
    requestId: "card-1",
    readRequest: async () => ({
      protocolVersion: 1,
      query: contract.id,
      input: { id: "42" },
      defer: names,
    }),
  });
  assert.deepEqual(initial?.page.items, [{ id: "42", title: "Lamp" }]);
  assert.deepEqual(
    Object.fromEntries(patches.map(({ group: name, items }) => [name, items[0]?.result])),
    {
      missing: { status: "unavailable", reason: "not_found" },
      wrong: { status: "error", code: "INVALID_RESULT" },
    },
  );
  assert.deepEqual(
    reports.map(({ group: name, stage }) => [name, stage]),
    [["wrong", "group"]],
  );
});

void test("a card may count a long list that the service returns with all its fields", async (t) => {
  const order = {
    ...{ id: "o-1", number: 1, date: "2026-01-01", total: 1999, currency: "EUR", status: "open" },
    ...{ carrier: "post", tracking: null, note: "", items: 3 },
  };
  const { url } = await service(t, (call, response) => {
    json(response, 200, call.url === "/api/products/42" ? { id: "42" } : Array(200).fill(order));
  });
  const contract = defineContract({
    id: "orders.v1",
    mode: "card",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { orders: z.strictObject({ open: z.number() }) },
  });
  const reports: ErrorReport[] = [];
  const pqe = await createPqe({
    memoryBytes: 64 * 1024 * 1024,
    queries: [
      defineQuery({
        contract,
        identityContext: z.null(),
        authorizationOutput: z.null(),
        authorize: async () => null,
        root: {
          source: "shop",
          async load(_input, context) {
            const call: RestCall = { route: "product", path: { id: "42" } };
            const item = await context.call("shop", call, contract.base);
            return { items: [item], pageInfo: { endCursor: null, hasNextPage: false } };
          },
        },
        groups: {
          orders: {
            source: "shop",
            async load({ ids }, context) {
              const rows = z.array(z.object({ status: z.string() }));
              const orders = await context.call("shop", { route: "list" }, rows);
              const open = orders.filter(({ status }) => status === "open").length;
              return ids.map((id) => ({
                id,
                result: { status: "ready" as const, value: { open } },
              }));
            },
          },
        },
      }),
    ],
    identity,
    sources: (sourceHost) => [
      new RestSource({ id: "shop", url, ca: tls.cert, routes }, sourceHost),
    ],
    onError: (report) => {
      reports.push(report);
    },
  });
  t.after(() => pqe.close());
  const { patches } = await executeSsr(pqe.engine, contract, ["orders"], {
    requestId: "orders-1",
    readRequest: async () => ({
      protocolVersion: 1,
      query: contract.id,
      input: {},
      defer: ["orders"],
    }),
  });
  assert.deepEqual(reports, []);
  assert.deepEqual(patches[0]?.items[0]?.result, { status: "ready", value: { open: 200 } });
});

void test("a scarce source skips at once when it is busy, and pauses when it keeps hanging", async (t) => {
  const slow = await service(t, () => undefined);
  const fast = await service(t, (_call, response) => json(response, 200, { percent: 5 }));
  const percent = z.strictObject({ percent: z.number() });
  const contract = defineContract({
    id: "weak.v1",
    mode: "card",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { weak: percent, price: percent },
  });
  const read = (source: string) => ({
    source,
    timeoutMs: 100,
    async load({ ids }: { readonly ids: readonly string[] }, context: Reader) {
      const value = await context.call(source, { route: "list" }, percent);
      return ids.map((id) => ({ id, result: { status: "ready" as const, value } }));
    },
  });
  const pqe = await createPqe({
    memoryBytes: 256 * 1024 * 1024,
    queries: [
      defineQuery({
        contract,
        identityContext: z.null(),
        authorizationOutput: z.null(),
        authorize: async () => null,
        root: {
          source: "shop",
          async load(_input, context) {
            await context.call("shop", { route: "list" } satisfies RestCall, percent);
            return { items: [{ id: "1" }], pageInfo: { endCursor: null, hasNextPage: false } };
          },
        },
        groups: { weak: read("weak"), price: read("shop") },
      }),
    ],
    identity,
    sources: (sourceHost) => [
      new RestSource({ id: "shop", url: fast.url, ca: tls.cert, routes }, sourceHost),
      new RestSource(
        {
          id: "weak",
          url: slow.url,
          ca: tls.cert,
          routes,
          profile: "scarce",
          breaker: { samples: 4, failureRatio: 0.5, cooldownMs: 60_000 },
        },
        sourceHost,
      ),
    ],
  });
  t.after(() => pqe.close());
  const names = ["weak", "price"] as const;
  const results: string[] = [];
  for (let round = 0; round < 3; round++) {
    await Promise.all(
      [0, 1, 2].map(async (index) => {
        const { patches } = await executeSsr(pqe.engine, contract, names, {
          requestId: `weak-${String(round)}-${String(index)}`,
          readRequest: async () => ({
            protocolVersion: 1,
            query: contract.id,
            input: {},
            defer: names,
          }),
        });
        for (const { group, items } of patches) {
          const result = items[0]?.result;
          const code = result && "code" in result ? result.code : "-";
          const detail = result && "reason" in result ? result.reason : code;
          results.push([group, result?.status, detail].join(" "));
        }
      }),
    );
  }
  assert.deepEqual(results.sort(), [
    ...Array<string>(9).fill("price ready -"),
    ...Array<string>(4).fill("weak error GROUP_TIMEOUT"),
    ...Array<string>(3).fill("weak skipped circuit_open"),
    ...Array<string>(2).fill("weak skipped overloaded"),
  ]);
  assert.equal(slow.calls.length, 4);
  assert.equal(pqe.ready, true);
});
