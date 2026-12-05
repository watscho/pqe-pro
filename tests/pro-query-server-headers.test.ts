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
import { GenericQueryEngine } from "../src/execution/application/generic-engine.ts";
import type {
  OperationAuthority,
  SourceAdapter,
} from "../src/execution/application/generic-contracts.ts";
import { referencePolicy } from "../src/execution/domain/query-model.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { QueryServer } from "../src/execution/presentation/node/query-server.ts";
import { ManualClock } from "./helpers.ts";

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

function server() {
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
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    sources: [adapter],
    clock: new ManualClock(),
    authority,
    encoder: ndjsonEncoder(),
    telemetry: {
      emit() {
        /* Headers, not telemetry, are under test. */
      },
    },
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return { tenantId: "tenant", principalId: null, authScopeVersion: "v1", context: null };
      },
    },
  });
  const terminals: string[] = [];
  let terminal: (() => void) | undefined;
  const queryServer = new QueryServer(engine, {
    tls: { cert: "", key: "" },
    drainMs: 100,
    hardCutoffMs: 1000,
    onTerminal(record) {
      terminals.push(record.logical);
      terminal?.();
    },
  });

  /** Runs one request through the real handler and returns the raw status line and headers. */
  async function exchange(
    method: string,
    url: string,
    headers: Record<string, string>,
    body = "",
    query = true,
  ) {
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
    const finished = new Promise<void>((resolve) => {
      if (query) {
        terminal = resolve;
      } else {
        response.once("finish", () => resolve());
      }
    });
    queryServer.server.emit("request", request, response);
    await finished;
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

  return { engine, exchange, terminals, contract, queryServer };
}

const envelope = JSON.stringify({ protocolVersion: 1, query: "headers.v1", input: {}, defer: [] });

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
  const result = await exchange("GET", "/health/live", {}, "", false);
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
  const result = await exchange("GET", "/v1/unknown", {}, "", false);
  assert.equal(result.status, "HTTP/1.1 404 Not Found");
  assert.equal(result.headers.get("content-type"), "application/problem+json");
  const problem = problemSchema.parse(JSON.parse(result.body));
  assert.deepEqual(problem, {
    type: "about:blank",
    title: "Not Found",
    status: 404,
    code: "QUERY_NOT_FOUND",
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
    false,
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
