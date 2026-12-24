// The facade over real HTTP on loopback: a plain Node server with a chain of middleware in front.
// Only the source is held in memory, so that each test decides when its work ends.
import assert from "node:assert/strict";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import type { ErrorReport } from "../src/execution/application/error-report.ts";
import type { IdentityPort } from "../src/execution/application/generic-engine.ts";
import { defineContract, defineQuery } from "../src/execution/application/query-definition.ts";
import type { SourceHost } from "../src/execution/application/source-settings.ts";
import { executeSsr } from "../src/execution/application/ssr.ts";
import {
  createPqe,
  processAuthority,
  type OwnedSource,
  type Pqe,
  type PqeOptions,
} from "../src/execution/presentation/node/create-pqe.ts";
import { deferred } from "./helpers.ts";

const names = ["a", "b", "c", "d"] as const;
const widget = z.strictObject({ text: z.string() });
const cardContract = defineContract({
  id: "card.v1",
  mode: "card",
  input: z.strictObject({ id: z.string(), size: z.number().int() }),
  base: z.strictObject({ id: z.string(), owner: z.string() }),
  groups: { a: widget, b: widget, c: widget, d: widget },
});
const identityContext = z.strictObject({ role: z.string() });
const widgetGroup = (name: string) => ({
  source: "data",
  async load(
    args: { readonly input: { readonly size: number }; readonly ids: readonly string[] },
    context: { call(source: string, input: unknown, output: z.ZodNull): Promise<null> },
  ) {
    await context.call("data", name, z.null());
    const text = "x".repeat(args.input.size);
    return args.ids.map((id) => ({ id, result: { status: "ready" as const, value: { text } } }));
  },
});
const card = defineQuery({
  contract: cardContract,
  identityContext,
  authorizationOutput: identityContext,
  authorize: async (_request, context) => context.identity.context,
  root: {
    source: "data",
    async load(input, context) {
      await context.call("data", "root", z.null());
      const owner = `${context.identity.tenantId}/${context.authorized.role}`;
      return {
        items: [{ id: input.id, owner }],
        pageInfo: { endCursor: null, hasNextPage: false },
      };
    },
  },
  groups: { a: widgetGroup("a"), b: widgetGroup("b"), c: widgetGroup("c"), d: widgetGroup("d") },
});
const details = defineQuery({
  contract: defineContract({
    id: "details.v1",
    mode: "enrich",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { price: z.strictObject({ value: z.number() }) },
  }),
  enrichment: true,
  identityContext,
  authorizationOutput: z.null(),
  authorize: async () => null,
  groups: {
    price: {
      source: "data",
      async load(args, context) {
        await context.call("data", "price", z.null());
        return args.ids.map((id) => ({
          id,
          result: { status: "ready" as const, value: { value: 1 } },
        }));
      },
    },
  },
});

/** Counts its lifecycle. `hold` keeps a call running; `stubborn` ignores the cancellation of one. */
function memorySource(id = "data", changes: Partial<OwnedSource> = {}) {
  const seen = { calls: [] as unknown[], verified: 0, closed: 0, active: 0, peak: 0 };
  const held = new Map<unknown, Promise<void>>();
  const stubborn = new Set<unknown>();
  const source: OwnedSource = {
    id,
    kind: "http",
    capacityScope: "local_io",
    capacity: 16,
    rootReserve: 2,
    maxQueuedTasks: 32,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    async verify() {
      seen.verified++;
    },
    close() {
      seen.closed++;
    },
    start(input) {
      seen.calls.push(input);
      seen.active++;
      seen.peak = Math.max(seen.peak, seen.active);
      const done = deferred<undefined>();
      void (held.get(input) ?? Promise.resolve()).then(() => {
        done.resolve(undefined);
      });
      const ended = done.promise.then(() => {
        seen.active--;
      });
      return {
        result: ended.then(() => null),
        settled: ended.then(() => ({ state: "settled" as const, unknownRemoteOutcomes: 0 })),
        cancel() {
          if (!stubborn.has(input)) {
            done.resolve(undefined);
          }
        },
      };
    },
    ...changes,
  };
  return { source, seen, held, stubborn };
}
const sessions: Readonly<Record<string, string>> = { s1: "editor" };
/** What an application does with its session cookie. */
function cookieIdentity(request: IncomingMessage) {
  const role = sessions[/sid=(\w+)/u.exec(request.headers.cookie ?? "")?.[1] ?? ""];
  return role === undefined
    ? null
    : { tenantId: "acme", principalId: "u1", authScopeVersion: "1", context: { role } };
}
function start(changes: Partial<PqeOptions> = {}, memory = memorySource()) {
  return createPqe({
    queries: [card, details],
    sources: () => [memory.source],
    identity: cookieIdentity,
    memoryBytes: 64 * 1024 * 1024,
    shutdown: { drainMs: 100, hardCutoffMs: 600 },
    onError: () => undefined,
    ...changes,
  });
}

type Middleware = (
  request: IncomingMessage,
  response: ServerResponse,
  next: (error?: unknown) => void,
) => void;
/** The contract of Express and Connect middleware, with the errors that a framework would log. */
async function host(context: TestContext, ...chain: readonly Middleware[]) {
  const errors: unknown[] = [];
  const server = createServer((request, response) => {
    let index = 0;
    const next = (error?: unknown) => {
      if (error) {
        errors.push(error);
        response.writeHead(500).end("host error");
        return;
      }
      const middleware = chain[index++];
      if (middleware) {
        middleware(request, response, next);
      } else {
        response.writeHead(404).end("host 404");
      }
    };
    next();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  context.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return { errors, port: (server.address() as AddressInfo).port };
}
interface Answer {
  readonly status: number;
  readonly headers: IncomingHttpHeaders;
  readonly text: string;
}
interface Send {
  readonly path?: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}
const question = (size = 8) => ({
  protocolVersion: 1,
  query: "card.v1",
  input: { id: "42", size },
  defer: names,
});
function send(port: number, options: Send = {}): Promise<Answer> {
  const { path = "/v1/query/ndjson", method = "POST", headers, body = question() } = options;
  return new Promise((resolve, reject) => {
    const outgoing = httpRequest(
      {
        host: "127.0.0.1",
        port,
        path,
        method,
        agent: false,
        headers: {
          "content-type": "application/json",
          accept: path.endsWith("ndjson") ? "application/x-ndjson" : "application/json",
          cookie: "sid=s1",
          ...headers,
        },
      },
      (response) => {
        let text = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => (text += chunk));
        response.on("error", () => undefined);
        response.on("close", () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            text,
          });
        });
      },
    );
    outgoing.on("error", reject);
    outgoing.end(method === "GET" ? undefined : JSON.stringify(body));
  });
}
const eventSchema = z.looseObject({
  type: z.string(),
  group: z.string().optional(),
  status: z.string().optional(),
});
const eventsOf = (answer: Answer) =>
  answer.text
    .trim()
    .split("\n")
    .map((line) => eventSchema.parse(JSON.parse(line)));
const statusOf = (answer: Answer) => eventsOf(answer).at(-1)?.status;
const codeOf = (answer: Answer) =>
  z.looseObject({ code: z.string() }).parse(JSON.parse(answer.text)).code;

void test("a mounted handler answers a session and leaves other routes to the host", async (t) => {
  const memory = memorySource();
  const pqe = await start({}, memory);
  const { port, errors } = await host(t, pqe.handler);

  const stream = await send(port);
  assert.equal(stream.status, 200);
  assert.deepEqual(
    eventsOf(stream).map((event) => event.group ?? event.type),
    ["initial", ...names, "complete"],
  );
  assert.equal(statusOf(stream), "full");
  assert.match(stream.text, /"owner":"acme\/editor"/u);
  assert.equal((await send(port, { path: "/v1/query/json" })).status, 200);

  const enriched = await send(port, {
    path: "/v1/enrichment",
    body: { protocolVersion: 1, query: "details.v1", input: {}, defer: ["price"], ids: ["1", "2"] },
  });
  assert.equal(enriched.status, 200);

  // Express and Connect remove the prefix of a mounted handler from the path.
  const unmount: Middleware = (request, _response, next) => {
    request.url = request.url?.replace(/^\/api/u, "");
    next();
  };
  const mounted = await host(t, unmount, pqe.handler);
  assert.equal(statusOf(await send(mounted.port, { path: "/api/v1/query/ndjson" })), "full");

  for (const request of [
    { path: "/orders" },
    { path: "/v1/query/ndjson?x=1" },
    { path: "/v1/query/ndjson", method: "GET" },
    { path: "/metrics", method: "GET" },
    { path: "/health/ready", method: "GET" },
  ]) {
    const answer = await send(port, request);
    assert.deepEqual([answer.status, answer.text], [404, "host 404"], JSON.stringify(request));
    // The host's response carries nothing of ours.
    assert.equal(answer.headers["x-pqe-request-id"], undefined);
  }
  assert.deepEqual(errors, []);
  await pqe.close();
});

void test("the largest card arrives complete with four groups at once", async (t) => {
  const memory = memorySource();
  const gate = deferred<undefined>();
  for (const name of names) {
    memory.held.set(
      name,
      gate.promise.then(() => undefined),
    );
  }
  const pqe = await start({}, memory);
  const { port } = await host(t, pqe.handler);

  // 24,576 bytes hold the JSON of the value, which adds the key and the quotes.
  const answer = send(port, { body: question(24576 - '{"text":""}'.length) });
  while (memory.seen.active < 4) {
    await sleep(1);
  }
  gate.resolve(undefined);

  assert.equal(statusOf(await answer), "full");
  assert.equal(memory.seen.peak, 4);
  await pqe.close();
});

void test("requests without a session or in a form encoding do not reach a loader", async (t) => {
  const memory = memorySource();
  const pqe = await start({}, memory);
  const { port } = await host(t, pqe.handler);

  const anonymous = await send(port, { headers: { cookie: "" } });
  assert.deepEqual([anonymous.status, codeOf(anonymous)], [401, "UNAUTHENTICATED"]);
  // A foreign page can send these types with the user's cookie and without a CORS preflight.
  for (const type of ["text/plain", "application/x-www-form-urlencoded", "multipart/form-data"]) {
    assert.equal((await send(port, { headers: { "content-type": type } })).status, 415, type);
  }
  assert.deepEqual(memory.seen.calls, []);
  await pqe.close();
});

void test("a query without a root is unknown to the page routes", async (t) => {
  const memory = memorySource();
  const pqe = await start({}, memory);
  const { port } = await host(t, pqe.handler);
  const body = { protocolVersion: 1, query: "details.v1", input: {}, defer: ["price"] };

  for (const path of ["/v1/query/ndjson", "/v1/query/json"]) {
    // Refused before the identity, exactly like a query that does not exist.
    for (const headers of [{}, { cookie: "" }]) {
      const answer = await send(port, { path, body, headers });
      assert.deepEqual([answer.status, codeOf(answer)], [404, "QUERY_NOT_FOUND"]);
    }
  }
  assert.deepEqual(memory.seen.calls, []);
  await pqe.close();
});

void test("a body that another parser has read is the host's error, not the client's", async (t) => {
  const reports: ErrorReport[] = [];
  const pqe = await start({
    onError: (report) => {
      reports.push(report);
    },
  });
  const parser: Middleware = (request, _response, next) => {
    request.on("data", () => undefined);
    request.on("end", () => {
      next();
    });
  };
  const { port, errors } = await host(t, parser, pqe.handler);
  assert.equal((await send(port)).text, "host error");
  assert.deepEqual(errors.map(String), ["Error: REQUEST_BODY_ALREADY_READ"]);
  assert.deepEqual(reports, []);

  const bare = await host(t, parser, (request, response) => {
    pqe.handler(request, response);
  });
  const answer = await send(bare.port);
  assert.deepEqual([answer.status, codeOf(answer)], [500, "INTERNAL_ERROR"]);
  // Without `next` there is no other place where the host would learn of it.
  assert.deepEqual(reports, [
    {
      error: errors[0],
      requestId: z.looseObject({ requestId: z.string() }).parse(JSON.parse(answer.text)).requestId,
      query: null,
      stage: "request",
      group: null,
    },
  ]);
  const unknown = await send(bare.port, { path: "/orders" });
  assert.deepEqual([unknown.status, codeOf(unknown)], [404, "NOT_FOUND"]);
  await pqe.close();
});

void test("the identity function fails closed and is bounded by the preparation time", async (t) => {
  const failures: readonly [PqeOptions["identity"], number, string][] = [
    [() => Promise.reject(new Error("the password is hunter2")), 500, "INTERNAL_ERROR"],
    [
      () => {
        throw new Error("the password is hunter2");
      },
      500,
      "INTERNAL_ERROR",
    ],
    [() => undefined as never, 500, "INTERNAL_ERROR"],
    [() => ({ user: "u1" }) as never, 500, "INVALID_IDENTITY_RESULT"],
  ];
  for (const [identity, status, code] of failures) {
    const memory = memorySource();
    const pqe = await start({ identity }, memory);
    const { port } = await host(t, pqe.handler);
    const answer = await send(port);
    assert.deepEqual([answer.status, codeOf(answer)], [status, code]);
    assert.doesNotMatch(answer.text, /hunter2/u);
    assert.deepEqual(memory.seen.calls, []);
    await pqe.close();
  }

  const late = deferred<undefined>();
  let aborted = false;
  const pqe = await start({
    async identity(_request, context) {
      context.signal.addEventListener("abort", () => {
        aborted = true;
      });
      await late.promise;
      return null;
    },
  });
  const { port } = await host(t, pqe.handler);
  const answer = await send(port);
  assert.deepEqual([answer.status, codeOf(answer)], [504, "PREPARATION_TIMEOUT"]);
  assert.equal(aborted, true);
  // The place is held until the host's function settles, not until its time is over.
  assert.equal(pqe.engine.owned, 1);
  late.resolve(undefined);
  while (pqe.engine.owned) {
    await sleep(1);
  }
  await pqe.close();
});

void test("an identity port keeps receiving the Authorization header", async (t) => {
  const evidence: unknown[] = [];
  const identity: IdentityPort = {
    sources: [],
    maxBusinessCalls: 0,
    async resolve(_context, value) {
      evidence.push(value);
      return {
        tenantId: "acme",
        principalId: null,
        authScopeVersion: "1",
        context: { role: "service" },
      };
    },
  };
  const pqe = await start({ identity });
  const { port } = await host(t, pqe.handler);
  assert.equal((await send(port, { headers: { authorization: "Bearer t" } })).status, 200);
  assert.deepEqual(evidence, ["Bearer t"]);
  await pqe.close();
});

void test("server rendering uses the same engine and identity", async () => {
  const pqe = await start();
  const render = (identity: unknown) =>
    executeSsr(pqe.engine, cardContract, ["a"], {
      requestId: "ssr-1",
      deliveryMode: "aggregate",
      readRequest: async () => ({ ...question(), defer: ["a"] }),
      readIdentity: async () => identity,
    });
  const verified = {
    tenantId: "acme",
    principalId: "u1",
    authScopeVersion: "1",
    context: { role: "editor" },
  };
  assert.equal((await render(verified)).phase, "complete");
  await assert.rejects(render(null), { code: "AUTHENTICATION_FAILED" });
  await pqe.close();
});

void test("sources receive one clock, generation and authority, and are closed once", async () => {
  const first = memorySource("data");
  const second = memorySource("other");
  let received: SourceHost | undefined;
  const pqe = await start({
    sources: (value) => {
      received = value;
      return [first.source, second.source];
    },
  });
  assert.ok(received);
  assert.equal(received.authority, pqe.engine.options.authority);
  assert.equal(received.clock, pqe.engine.options.clock);
  assert.match(received.generation, /^[0-9a-f-]{36}$/u);
  assert.deepEqual([first.seen.verified, second.seen.verified], [1, 1]);
  assert.equal(pqe.ready, true);

  const closing = pqe.close();
  assert.equal(pqe.ready, false);
  assert.equal(pqe.close(), closing);
  await closing;
  assert.deepEqual([first.seen.closed, second.seen.closed], [1, 1]);

  const authority = processAuthority("custom");
  const own = await start({ authority });
  assert.equal(own.engine.options.authority, authority);
  await own.close();
});

void test("a failed start closes every source after all verifications have settled", async () => {
  const slow = deferred<undefined>();
  const order: string[] = [];
  const failing = memorySource("data", {
    verify: () => Promise.reject(new Error("CONNECT_FAILED")),
    close: () => {
      order.push("failing closed");
    },
  });
  const other = memorySource("other", {
    async verify() {
      await slow.promise;
      order.push("other verified");
    },
    close: () => {
      order.push("other closed");
    },
  });
  const starting = start({ sources: () => [failing.source, other.source] });
  setImmediate(() => {
    slow.resolve(undefined);
  });
  await assert.rejects(starting, /CONNECT_FAILED/u);
  assert.deepEqual(order, ["other verified", "failing closed", "other closed"]);

  // A plan that the source cannot run fails before anything connects.
  const weak = memorySource("data", { maxDurationMs: 500 });
  await assert.rejects(start({}, weak), /SOURCE_PLAN_EXCEEDS_CAPABILITY/u);
  assert.deepEqual([weak.seen.verified, weak.seen.closed], [0, 1]);
  const drain = memorySource();
  await assert.rejects(
    start({ shutdown: { drainMs: 2, hardCutoffMs: 1 } }, drain),
    /INVALID_DRAIN_POLICY/u,
  );
  assert.deepEqual([drain.seen.verified, drain.seen.closed], [0, 1]);

  const broken = memorySource("data", {
    verify: () => Promise.reject(new Error("CONNECT_FAILED")),
    close: () => Promise.reject(new Error("CLOSE_FAILED")),
  });
  await assert.rejects(start({}, broken), (error) => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.message, "SOURCE_CLOSE_FAILED");
    assert.deepEqual(error.errors.map(String), ["Error: CONNECT_FAILED", "Error: CLOSE_FAILED"]);
    return true;
  });
});

/** Two requests that have started their groups, and the way to let those groups finish. */
async function running(t: TestContext, memory: ReturnType<typeof memorySource>, pqe: Pqe) {
  const { port } = await host(t, pqe.handler);
  const answers = [send(port), send(port)];
  while (memory.seen.calls.filter((call) => call !== "root").length < 8) {
    await sleep(1);
  }
  return { port, answers };
}

void test("close lets running requests finish and refuses new ones", async (t) => {
  const memory = memorySource();
  const gate = deferred<undefined>();
  memory.held.set(
    "a",
    gate.promise.then(() => undefined),
  );
  const pqe = await start({ shutdown: { drainMs: 4000, hardCutoffMs: 5000 } }, memory);
  const { port, answers } = await running(t, memory, pqe);

  const closing = pqe.close();
  const refused = await send(port);
  assert.deepEqual([refused.status, codeOf(refused)], [503, "OVERLOADED"]);
  assert.equal(memory.seen.closed, 0);
  gate.resolve(undefined);
  await closing;

  assert.deepEqual((await Promise.all(answers)).map(statusOf), ["full", "full"]);
  assert.equal(memory.seen.closed, 1);
});

void test("close cancels what outlives the drain time", async (t) => {
  const memory = memorySource();
  memory.held.set("a", new Promise(() => undefined));
  const phases: string[] = [];
  const shutdown = {
    drainMs: 30,
    hardCutoffMs: 5000,
    onDrain: (record: { readonly phase: string }) => phases.push(record.phase),
  };
  const pqe = await start({ shutdown }, memory);
  const { answers } = await running(t, memory, pqe);

  await pqe.close();
  assert.deepEqual((await Promise.all(answers)).map(statusOf), ["partial", "partial"]);
  assert.deepEqual(phases, ["started", "grace_expired", "released"]);
  assert.equal(memory.seen.closed, 1);
});

void test("close leaves the sources open while work is unproven", async (t) => {
  const memory = memorySource();
  const gate = deferred<undefined>();
  memory.held.set(
    "a",
    gate.promise.then(() => undefined),
  );
  memory.stubborn.add("a");
  const phases: string[] = [];
  const shutdown = {
    drainMs: 10,
    hardCutoffMs: 60,
    onDrain: (record: { readonly phase: string }) => phases.push(record.phase),
  };
  const pqe = await start({ shutdown }, memory);
  const { answers } = await running(t, memory, pqe);

  await assert.rejects(pqe.close(), /DRAIN_OWNERSHIP_UNCONFIRMED/u);
  assert.deepEqual(phases, ["started", "grace_expired", "hard_cutoff", "quarantined"]);
  assert.equal(memory.seen.closed, 0);
  assert.equal(pqe.engine.quarantined, 2);
  gate.resolve(undefined);
  await Promise.all(answers);
});

void test("an own server starts once, can retry a failed start, and closes with the handler", async (t) => {
  // No handshake happens here; the Board check covers TLS from end to end.
  const tls = { cert: "", key: "" };
  const memory = memorySource();
  const gate = deferred<undefined>();
  memory.held.set(
    "a",
    gate.promise.then(() => undefined),
  );
  const pqe = await start({ shutdown: { drainMs: 4000, hardCutoffMs: 5000 } }, memory);
  const { answers, port: taken } = await running(t, memory, pqe);

  await assert.rejects(pqe.listen({ host: "127.0.0.1", port: taken, tls }), { code: "EADDRINUSE" });
  const { port } = await pqe.listen({ host: "127.0.0.1", port: 0, tls });
  assert.ok(port > 0);
  await assert.rejects(pqe.listen({ host: "127.0.0.1", port: 0, tls }), /LISTEN_NOT_AVAILABLE/u);

  // The mounted requests share the drain, so the server's end does not report them as unproven.
  const closing = pqe.close();
  await sleep(20);
  assert.equal(memory.seen.closed, 0);
  gate.resolve(undefined);
  await closing;
  assert.deepEqual((await Promise.all(answers)).map(statusOf), ["full", "full"]);
  await assert.rejects(pqe.listen({ host: "127.0.0.1", port: 0, tls }), /LISTEN_NOT_AVAILABLE/u);

  const early = await start();
  const listening = early.listen({ host: "127.0.0.1", port: 0, tls });
  const closed = early.close();
  await Promise.allSettled([listening]);
  await closed;

  const failed = await start();
  await assert.rejects(failed.listen({ host: "127.0.0.1", port: taken, tls }));
  await failed.close();
});

void test("explain reports the settings and the number of requests that memory admits", async (t) => {
  const memory = memorySource("data", { capacity: 64, maxQueuedTasks: 128 });
  const gate = deferred<undefined>();
  memory.held.set(
    "a",
    gate.promise.then(() => undefined),
  );
  const memoryBytes = 32 * 1024 * 1024;
  const pqe = await start({ memoryBytes }, memory);
  const { queries, sources, memoryBytes: reported } = pqe.explain();

  assert.equal(reported, memoryBytes);
  assert.deepEqual(
    queries.map((query) => [query.query, query.mode, query.streamedTogether]),
    [
      ["card.v1", "card", 4],
      ["details.v1", "enrich", null],
    ],
  );
  assert.deepEqual(queries[0]?.root, { source: "data", timeoutMs: 800 });
  assert.equal(queries[1]?.root, null);
  assert.deepEqual(
    sources.map(({ id, kind, capacity }) => [id, kind, capacity]),
    [["data", "http", 64]],
  );
  assert.doesNotThrow(() => JSON.stringify(pqe.explain()));

  const { port } = await host(t, pqe.handler);
  const expected = queries[0]?.requestsInMemory ?? 0;
  assert.ok(expected > 1 && expected < 30);
  const answers: Promise<Answer>[] = [];
  // One after another: the plan counts requests whose predecessors are already admitted.
  while (answers.length < expected) {
    answers.push(send(port));
    while (pqe.engine.executions.active < answers.length) {
      await sleep(1);
    }
  }
  const refused = await send(port);
  assert.deepEqual([refused.status, codeOf(refused)], [503, "OVERLOADED"]);
  gate.resolve(undefined);
  assert.deepEqual(
    (await Promise.all(answers)).map((answer) => answer.status),
    Array.from({ length: expected }, () => 200),
  );
  await pqe.close();
});

void test("limits and telemetry of the host reach the engine", async () => {
  const events: string[] = [];
  const telemetry = { emit: (event: { readonly name: string }) => events.push(event.name) };
  const pqe = await start({ limits: { executions: 3, tenantRequests: 2 }, telemetry });
  assert.equal(pqe.engine.limits.executions, 3);
  assert.equal(pqe.engine.limits.tenantRequests, 2);
  assert.equal(pqe.engine.limits.memoryBytes, 64 * 1024 * 1024);
  assert.equal(pqe.engine.options.telemetry, telemetry);
  await pqe.close();
  await assert.rejects(start({ memoryBytes: 0 }), /memoryBytes/u);
});
