import assert from "node:assert/strict";
import test from "node:test";
import { IncomingMessage, ServerResponse } from "node:http";
import { Socket } from "node:net";
import { Duplex } from "node:stream";
import { z } from "zod";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import {
  GenericQueryEngine,
  referenceEngineLimits,
  type EngineLimits,
  type ExecutionHandle,
  type ExecutionInput,
} from "../src/execution/application/generic-engine.ts";
import { TaskFailure } from "../src/execution/application/task-boundary.ts";
import type { ProgressiveEvent } from "../src/protocol/progressive.ts";
import type {
  OperationAuthority,
  SourceAdapter,
  Telemetry,
} from "../src/execution/application/generic-contracts.ts";
import { referencePolicy } from "../src/execution/domain/query-model.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import {
  QueryServer,
  publicationBounds,
  type QueryServerOptions,
} from "../src/execution/presentation/node/query-server.ts";
import { BoundedTelemetry, type TerminalRecord } from "../src/telemetry/bounded.ts";
import { ManualClock, deferred, flush } from "./helpers.ts";

/** Decodes an HTTP/1.1 chunked body that the test socket captured verbatim. */
function dechunk(body: string): string {
  let rest = body;
  let decoded = "";
  for (;;) {
    const end = rest.indexOf("\r\n");
    const size = Number.parseInt(rest.slice(0, end), 16);
    if (end < 0 || !Number.isSafeInteger(size) || size === 0) {
      return decoded;
    }
    decoded += rest.slice(end + 2, end + 2 + size);
    rest = rest.slice(end + 2 + size + 2);
  }
}

function server(
  telemetry: Telemetry = { emit: () => undefined },
  options: Pick<QueryServerOptions, "onTerminal"> = {},
  limits: Partial<EngineLimits> = {},
) {
  const contract = defineContract({
    id: "headers.v1",
    input: z.strictObject({}),
    base: z.strictObject({ id: z.string() }),
    groups: { details: z.strictObject({ title: z.string() }) },
  });
  const page = z.strictObject({
    items: z.array(z.strictObject({ id: z.string() })),
    pageInfo: z.strictObject({ hasNextPage: z.literal(false), endCursor: z.null() }),
  });
  const query = defineQuery({
    contract,
    enrichment: true,
    policy: referencePolicy,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize() {
      return null;
    },
    pageSize: () => 1,
    root: {
      source: "data",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        return await context.call("data", "root", page);
      },
    },
    groups: {
      details: {
        source: "data",
        timeoutMs: 500,
        maxBatchSize: 50,
        maxBusinessCalls: 1,
        async load() {
          return [];
        },
      },
    },
  });
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      return { operationId: context.operationId, sourceId, generation: "generation" };
    },
    async acquired() {
      /* No external resource in the pure test. */
    },
    async settle() {
      /* The original settlement promise owns capacity. */
    },
  };
  const adapter: SourceAdapter = {
    id: "data",
    kind: "postgres",
    capacityScope: "local_and_remote",
    capacity: 2,
    rootReserve: 1,
    maxQueuedTasks: 2,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    start() {
      return {
        result: Promise.resolve({
          items: [{ id: "item-1" }],
          pageInfo: { hasNextPage: false, endCursor: null },
        }),
        settled: Promise.resolve({ state: "settled", unknownRemoteOutcomes: 0 }),
        cancel() {
          /* The result is already settled. */
        },
      };
    },
  };
  const clock = new ManualClock();
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    sources: [adapter],
    clock,
    authority,
    encoder: ndjsonEncoder(),
    telemetry,
    limits: { ...referenceEngineLimits, ...limits },
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return { tenantId: "tenant", principalId: null, authScopeVersion: "v1", context: null };
      },
    },
  });
  const queryServer = new QueryServer(engine, {
    tls: { cert: "", key: "" },
    drainMs: 100,
    hardCutoffMs: 1000,
    ...options,
  });

  /** Runs one request through the real handler and returns the raw status line and headers. */
  async function exchange(method: string, url: string, headers: Record<string, string>, body = "") {
    const request = new IncomingMessage(new Socket());
    request.method = method;
    request.url = url;
    request.httpVersionMajor = 1;
    request.httpVersionMinor = 1;
    request.headers = headers;
    request.push(Buffer.from(body, "utf8"));
    request.push(null);
    // The HTTP parser marks a fully received body; without it the drained message reports an abort.
    request.complete = true;
    const response = new ServerResponse(request);
    const chunks: Buffer[] = [];
    const socket = new Duplex({
      read() {
        /* The server never reads from the response socket. */
      },
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        callback();
      },
    });
    response.assignSocket(socket as unknown as Socket);
    const finished = new Promise<void>((resolve) => response.once("finish", resolve));
    queryServer.server.emit("request", request, response);
    await finished;
    // Let the handler process the write independently of any optional observer.
    await flush();
    const raw = Buffer.concat(chunks).toString("utf8");
    const [head = "", ...rest] = raw.split("\r\n\r\n");
    const [status = "", ...lines] = head.split("\r\n");
    const parsed = new Map<string, string>();
    for (const line of lines) {
      const separator = line.indexOf(":");
      parsed.set(line.slice(0, separator).toLowerCase(), line.slice(separator + 1).trim());
    }
    return { status, headers: parsed, body: dechunk(rest.join("\r\n\r\n")) };
  }

  return { engine, exchange, clock, queryServer };
}

const envelope = JSON.stringify({ protocolVersion: 1, query: "headers.v1", input: {}, defer: [] });
const jsonHeaders = { accept: "application/json", "content-type": "application/json" };
const streamHeaders = { ...jsonHeaders, accept: "application/x-ndjson" };

void test("INVALID_DRAIN_POLICY rejects invalid drain intervals before opening a listener", () => {
  const { engine } = server();
  for (const [drainMs, hardCutoffMs] of [
    [-1, 100],
    [0.5, 100],
    [0, 1.5],
    [100, 100],
    [101, 100],
    [0, 10001],
  ] as const) {
    assert.throws(
      () => new QueryServer(engine, { tls: { cert: "", key: "" }, drainMs, hardCutoffMs }),
      {
        message: "INVALID_DRAIN_POLICY",
      },
    );
  }
});

void test("INVALID_PUBLICATION hides incomplete JSON results and releases the original handle", async (t) => {
  const { engine, exchange, queryServer } = server();
  const execute = engine.execute.bind(engine);
  const events: ProgressiveEvent[] = [];
  t.mock.method(engine, "execute", (input: ExecutionInput): ExecutionHandle => {
    const handle = execute(input);
    return {
      ...handle,
      events: {
        async *[Symbol.asyncIterator]() {
          for await (const value of handle.events) {
            events.push(value.event);
            if (value.event.type !== "complete") {
              yield value;
            }
          }
          return undefined;
        },
      },
    };
  });
  const response = await exchange("POST", "/v1/query/json", jsonHeaders, envelope);
  assert.deepEqual(
    events.map((event) => event.type),
    ["initial", "complete"],
  );
  for (const invalid of [[], events.slice(0, 1), events.slice(1), [...events].reverse()]) {
    assert.throws(
      () => publicationBounds(invalid),
      (error: unknown) => error instanceof TaskFailure && error.code === "INVALID_PUBLICATION",
    );
  }
  assert.equal(response.status, "HTTP/1.1 500 Internal Server Error");
  const problem = problemSchema.parse(JSON.parse(response.body));
  assert.equal(problem.status, 500);
  assert.equal(problem.code, "INTERNAL_ERROR");
  assert.doesNotMatch(response.body, /INVALID_PUBLICATION|item-1/u);
  assert.equal(engine.owned, 0);
  assert.equal(engine.memory.used, 0);
  assert.equal(queryServer.snapshot().handlers, 0);
});

void test("QueryServer sends one terminal per handle to the engine collector by default", async () => {
  const telemetry = new BoundedTelemetry(["headers.v1"]);
  const { exchange, engine, queryServer } = server(telemetry);
  const stream = await exchange("POST", "/v1/query/ndjson", streamHeaders, envelope);
  const json = await exchange("POST", "/v1/query/json", jsonHeaders, envelope);
  const enrichment = await exchange(
    "POST",
    "/v1/enrichment",
    jsonHeaders,
    JSON.stringify({
      protocolVersion: 1,
      query: "headers.v1",
      input: {},
      ids: ["item-1"],
      defer: ["details"],
    }),
  );
  const problem = await exchange("POST", "/v1/query/json", jsonHeaders, "{}");
  assert.equal(problem.status, "HTTP/1.1 400 Bad Request");
  const snapshot = telemetry.snapshot();
  assert.equal(snapshot.rejectedTelemetry, 0);
  assert.deepEqual(
    snapshot.recentTerminals.map((record) => record.requestId),
    [stream, json, enrichment, problem].map((response) => response.headers.get("x-pqe-request-id")),
  );
  assert.deepEqual(
    snapshot.recentTerminals.map(
      ({ route, transport, logical, cleanup, rootElapsedMs, requestedGroups }) => [
        route,
        transport,
        logical,
        cleanup,
        rootElapsedMs,
        requestedGroups,
      ],
    ),
    [
      ["stream", "finished", "full", "released", 0, 0],
      ["json", "finished", "full", "released", 0, 0],
      ["enrichment", "finished", "partial", "released", null, 1],
      ["json", "interrupted", "preinitial_failed", "released", null, 0],
    ],
  );
  assert.equal(snapshot.counters["headers.v1:full"], 2);
  assert.match(telemetry.prometheus(), /pqe_http_terminal_seconds_count\{operation="json"\} 2/u);
  assert.equal(engine.owned, 0);
  assert.equal(queryServer.snapshot().handlers, 0);
});

void test("every route answers 429 while the tenant's place is taken", async () => {
  const telemetry = new BoundedTelemetry(["headers.v1"]);
  const { exchange, engine, queryServer } = server(telemetry, {}, { tenantRequests: 1 });
  const first = engine.execute({
    requestId: "first",
    async readRequest() {
      return JSON.parse(envelope) as unknown;
    },
  });
  for await (const { event } of first.events) {
    assert.equal(event.requestId, "first");
  }
  const enrichment = JSON.stringify({
    ...JSON.parse(envelope),
    ids: ["item-1"],
    defer: ["details"],
  });
  const routes = [
    ["/v1/query/ndjson", streamHeaders, envelope],
    ["/v1/query/json", jsonHeaders, envelope],
    ["/v1/enrichment", jsonHeaders, enrichment],
  ] as const;
  // The first answer is complete, but its connection has not confirmed the last byte.
  for (const [url, headers, body] of routes) {
    const refused = await exchange("POST", url, headers, body);
    assert.equal(refused.status, "HTTP/1.1 429 Too Many Requests", url);
    assert.equal(refused.headers.get("content-type"), "application/problem+json", url);
    assert.equal(refused.headers.has("retry-after"), false, url);
    assert.deepEqual(problemSchema.parse(JSON.parse(refused.body)), {
      type: "about:blank",
      title: "Too Many Requests",
      status: 429,
      code: "RATE_LIMITED",
      requestId: refused.headers.get("x-pqe-request-id"),
    });
  }
  assert.equal(engine.scopes.snapshot().tenantRejections, 3);
  assert.equal(telemetry.snapshot().rejectedTelemetry, 0);
  first.transportClosed();
  await first.cleanupDone;
  for (const [url, headers, body] of routes) {
    assert.equal((await exchange("POST", url, headers, body)).status, "HTTP/1.1 200 OK", url);
  }
  assert.equal(engine.scopes.snapshot().activeTenants, 0);
  assert.equal(queryServer.snapshot().handlers, 0);
});

void test("terminal waits for the first cleanup report and does not repeat on late release", async () => {
  const records: TerminalRecord[] = [];
  const { engine, queryServer, exchange, clock } = server({
    emit: () => undefined,
    terminal(record) {
      records.push(record);
    },
  });
  const execute = engine.execute.bind(engine);
  let acknowledge: (() => void) | undefined;
  engine.execute = (input) => {
    const handle = execute(input);
    acknowledge = () => handle.transportClosed();
    return { ...handle, transportClosed: () => undefined };
  };
  const result = await exchange("POST", "/v1/query/ndjson", streamHeaders, envelope);
  assert.equal(result.status, "HTTP/1.1 200 OK");
  assert.equal(queryServer.snapshot().handlers, 1);
  assert.equal(records.length, 0);
  clock.advance(referencePolicy.cleanupGraceMs);
  await flush();
  assert.equal(records.length, 1);
  assert.ok(Object.isFrozen(records[0]));
  assert.equal(records[0]?.logical, "full");
  assert.equal(records[0]?.cleanup, "quarantined");
  assert.equal(engine.owned, 1);
  assert.equal(engine.quarantined, 1);
  assert.equal(queryServer.snapshot().handlers, 0);
  assert.ok(acknowledge);
  acknowledge();
  await flush();
  assert.equal(engine.owned, 0);
  assert.equal(engine.quarantined, 0);
  assert.equal(records.length, 1);
});

void test("explicit onTerminal overrides the engine observer even if forwarding throws", async () => {
  const telemetry = new BoundedTelemetry(["headers.v1"]);
  let callbacks = 0;
  const { exchange, engine } = server(telemetry, {
    onTerminal(record) {
      callbacks++;
      telemetry.terminal(record);
      throw new Error("OBSERVER_FAILED");
    },
  });
  const result = await exchange("POST", "/v1/query/json", jsonHeaders, envelope);
  assert.equal(result.status, "HTTP/1.1 200 OK");
  assert.equal(callbacks, 1);
  assert.equal(telemetry.snapshot().recentTerminals.length, 1);
  assert.equal(engine.owned, 0);
});

void test("a failed terminal observer cannot affect a response, cleanup or later requests", async () => {
  let calls = 0;
  const { exchange, engine, queryServer } = server({
    emit: () => undefined,
    terminal() {
      calls++;
      throw new Error("OBSERVER_FAILED");
    },
  });
  for (const path of ["/v1/query/ndjson", "/v1/query/json"]) {
    const result = await exchange(
      "POST",
      path,
      path.endsWith("ndjson") ? streamHeaders : jsonHeaders,
      envelope,
    );
    assert.equal(result.status, "HTTP/1.1 200 OK");
    assert.doesNotMatch(result.body, /OBSERVER_FAILED/u);
    assert.equal(engine.owned, 0);
    assert.equal(queryServer.snapshot().handlers, 0);
  }
  assert.equal(calls, 2);
});

void test("a promise returned by a terminal observer cannot hold the handler open or reject unobserved", async () => {
  const pending = deferred<never>();
  let calls = 0;
  const { exchange, engine, queryServer } = server({
    emit: () => undefined,
    terminal(): unknown {
      calls++;
      return pending.promise;
    },
  });
  await exchange("POST", "/v1/query/json", jsonHeaders, envelope);
  assert.equal(calls, 1);
  assert.equal(engine.owned, 0);
  assert.equal(queryServer.snapshot().handlers, 0);
  pending.reject(new Error("OBSERVER_FAILED"));
  await flush();
});

void test("requests without a handle and direct execution do not fabricate HTTP terminals", async () => {
  const telemetry = new BoundedTelemetry(["headers.v1"]);
  const { engine, exchange } = server(telemetry);
  const handle = engine.execute({
    requestId: "direct",
    async readRequest() {
      return { protocolVersion: 1, query: "headers.v1", input: {}, defer: [] };
    },
  });
  for await (const encoded of handle.events) {
    assert.ok(encoded.bytes.byteLength > 0);
  }
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(telemetry.snapshot().counters["headers.v1:full"], 1);
  await exchange("GET", "/health/live", {});
  await exchange("GET", "/v1/unknown", {});
  engine.drain(false);
  const refused = await exchange("POST", "/v1/query/json", jsonHeaders, envelope);
  assert.equal(refused.status, "HTTP/1.1 503 Service Unavailable");
  assert.deepEqual(telemetry.snapshot().recentTerminals, []);
});

void test("the progressive stream sends the §6.3 success headers", async () => {
  const { exchange } = server();
  const result = await exchange(
    "POST",
    "/v1/query/ndjson",
    { accept: "application/x-ndjson", "content-type": "application/json" },
    envelope,
  );
  assert.equal(result.status, "HTTP/1.1 200 OK");
  assert.equal(result.headers.get("content-type"), "application/x-ndjson; charset=utf-8");
  assert.equal(result.headers.get("cache-control"), "private, no-store, no-transform");
  assert.equal(result.headers.get("x-pqe-protocol-version"), "1");
  assert.equal(result.headers.get("x-content-type-options"), "nosniff");
  assert.equal(result.headers.get("x-accel-buffering"), "no");
  assert.match(result.headers.get("x-pqe-request-id") ?? "", /^[0-9a-f-]{36}$/u);
  assert.equal(result.headers.has("x-request-id"), false);
  assert.match(result.body, /"type":"initial"/u);
  assert.match(result.body, /"type":"complete"/u);
});

void test("the aggregated JSON route sends charset, cache and protocol version headers", async () => {
  const { exchange } = server();
  const result = await exchange(
    "POST",
    "/v1/query/json",
    { accept: "application/json", "content-type": "application/json" },
    envelope,
  );
  assert.equal(result.status, "HTTP/1.1 200 OK");
  assert.equal(result.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(result.headers.get("cache-control"), "private, no-store, no-transform");
  assert.equal(result.headers.get("x-pqe-protocol-version"), "1");
  assert.match(result.headers.get("x-pqe-request-id") ?? "", /^[0-9a-f-]{36}$/u);
  const snapshot = z
    .object({ initial: z.object({ type: z.literal("initial") }) })
    .safeParse(JSON.parse(result.body));
  assert.ok(snapshot.success);
});

void test("a problem response keeps the request id and cache policy but claims no protocol version", async () => {
  const { exchange } = server();
  const result = await exchange(
    "POST",
    "/v1/query/ndjson",
    { accept: "text/html", "content-type": "application/json" },
    envelope,
  );
  assert.equal(result.status, "HTTP/1.1 406 Not Acceptable");
  assert.equal(result.headers.get("content-type"), "application/problem+json");
  assert.equal(result.headers.get("cache-control"), "private, no-store, no-transform");
  assert.equal(result.headers.has("x-pqe-protocol-version"), false);
  const problem = z.object({ requestId: z.string() }).parse(JSON.parse(result.body));
  assert.equal(result.headers.get("x-pqe-request-id"), problem.requestId);
});

void test("health responses are JSON with charset and are never stored", async () => {
  const { exchange } = server();
  const result = await exchange("GET", "/health/live", {});
  assert.equal(result.status, "HTTP/1.1 200 OK");
  assert.equal(result.headers.get("content-type"), "application/json; charset=utf-8");
  assert.equal(result.headers.get("cache-control"), "private, no-store, no-transform");
  assert.equal(result.headers.has("x-pqe-protocol-version"), false);
});

const problemSchema = z.strictObject({
  type: z.literal("about:blank"),
  title: z.string(),
  status: z.number(),
  code: z.string(),
  requestId: z.string(),
});

void test("an unknown route answers a 404 problem document with the request id", async () => {
  const { exchange } = server();
  const result = await exchange("GET", "/v1/unknown", {});
  assert.equal(result.status, "HTTP/1.1 404 Not Found");
  assert.equal(result.headers.get("content-type"), "application/problem+json");
  const problem = problemSchema.parse(JSON.parse(result.body));
  assert.deepEqual(problem, {
    type: "about:blank",
    title: "Not Found",
    status: 404,
    code: "NOT_FOUND",
    requestId: result.headers.get("x-pqe-request-id"),
  });
});

void test("a draining server answers a 503 OVERLOADED problem document with the request id", async () => {
  const { exchange, queryServer } = server();
  const closing = queryServer.close().catch(() => undefined);
  const result = await exchange(
    "POST",
    "/v1/query/ndjson",
    { accept: "application/x-ndjson", "content-type": "application/json" },
    envelope,
  );
  await closing;
  assert.equal(result.status, "HTTP/1.1 503 Service Unavailable");
  assert.equal(result.headers.get("content-type"), "application/problem+json");
  assert.equal(result.headers.has("x-pqe-protocol-version"), false);
  const problem = problemSchema.parse(JSON.parse(result.body));
  assert.deepEqual(problem, {
    type: "about:blank",
    title: "Service Unavailable",
    status: 503,
    code: "OVERLOADED",
    requestId: result.headers.get("x-pqe-request-id"),
  });
});

void test("a request rejected before any write never reports write_failed", async () => {
  const { engine, exchange } = server();
  const reasons: string[] = [];
  const execute = engine.execute.bind(engine);
  engine.execute = (input) => {
    const handle = execute(input);
    return {
      events: handle.events,
      finished: handle.finished,
      cleanupDone: handle.cleanupDone,
      transportClosed: () => {
        handle.transportClosed();
      },
      cancel(reason: Parameters<typeof handle.cancel>[0]) {
        reasons.push(reason);
        handle.cancel(reason);
      },
    };
  };
  const result = await exchange(
    "POST",
    "/v1/query/ndjson",
    { accept: "application/x-ndjson", "content-type": "application/json" },
    JSON.stringify({ protocolVersion: 1, query: "headers.v1", input: { extra: 1 }, defer: [] }),
  );
  assert.equal(result.status, "HTTP/1.1 400 Bad Request");
  assert.deepEqual(reasons, ["internal_error"]);
});

void test("drain refuses to report release while an execution transport is unacknowledged", async () => {
  const { engine, queryServer } = server();
  const handle = engine.execute({
    requestId: "unacknowledged",
    async readRequest() {
      return { protocolVersion: 1, query: "headers.v1", input: {}, defer: [] };
    },
  });
  for await (const encoded of handle.events) {
    assert.ok(encoded.bytes.byteLength > 0);
  }
  await handle.finished;
  assert.ok(engine.owned > 0);
  await queryServer.listen("127.0.0.1", 0);
  await assert.rejects(queryServer.close(), /DRAIN_OWNERSHIP_UNCONFIRMED/u);
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(engine.owned, 0);
});
