import assert from "node:assert/strict";
import { once } from "node:events";
import type { Server } from "node:http";
import test, { type TestContext } from "node:test";
import { untilAborted } from "../../src/execution/application/task-boundary.ts";
import { publicProblemSchema } from "../../src/protocol/problem.ts";
import { parseNdjson } from "../../src/protocol/byte-parser.ts";
import { createApplication } from "./server.ts";
import { installGracefulShutdown } from "./shutdown.ts";
import { createSimulator } from "./simulator.ts";
import {
  deliveryInput,
  deliveryReducer,
  readSnapshot,
  readEnrichment,
  enrichmentRequest,
} from "./protocol.ts";
import { deferred } from "../helpers.ts";

const query = {
  protocolVersion: 1,
  query: "products.list.v1",
  input: deliveryInput,
  defer: ["delivery"],
};

async function listen(server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function setup(t: TestContext, onStart?: () => void) {
  const simulator = createSimulator(onStart ? { onStart } : {});
  const source = await listen(simulator.server);

  const app = createApplication(simulator, source);
  t.after(async () => {
    app.drain();
    app.cancel();
    simulator.release();
    try {
      if (app.server.listening) {
        await app.server[Symbol.asyncDispose]();
        await app.close();
      }
    } finally {
      if (simulator.server.listening) {
        await simulator.server[Symbol.asyncDispose]();
      }
    }
  });
  const base = await listen(app.server);
  const post = async (path: string, body: unknown, accept = "application/json") => {
    const response = await fetch(base + path, {
      method: "POST",
      headers: { accept, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(5000),
    });
    assert.ok(response.headers.get("x-pqe-request-id"));
    if (response.ok) {
      assert.equal(response.headers.get("x-pqe-protocol-version"), "1");
    }
    return response;
  };
  return { app, simulator, post };
}

void test("v1 JSON and enrichment bind the response ID and reauthorize the complete ID list", async (t) => {
  const { app, simulator, post } = await setup(t);
  simulator.scenario("fast");
  const root = await post("/v1/query/json", { ...query, defer: [] });
  assert.equal(root.status, 200);
  const page = readSnapshot(await root.json(), false, root.headers.get("x-pqe-request-id"));
  const ids = page.initial.page.items.map((item) => item.id).reverse();
  assert.equal(ids.length, 18);
  const second = await post("/v1/enrichment", enrichmentRequest(ids));
  assert.equal(second.status, 200);
  const id = second.headers.get("x-pqe-request-id");
  assert.notEqual(id, page.initial.requestId);
  const raw: unknown = await second.json();
  assert.throws(() => readEnrichment(raw, ids, page.initial.requestId));
  const result = readEnrichment(raw, ids, id);
  assert.deepEqual(
    result.items.map((row) => row.id),
    ids,
  );
  assert.equal(result.summary.ready, 18);
  assert.equal(JSON.stringify(raw).includes("providerDestinationToken"), false);
  const denied = await post(
    "/v1/enrichment",
    enrichmentRequest([...ids.slice(1), "00000000-0000-4000-8000-999999999999"]),
  );
  assert.equal(denied.status, 403);
  assert.match(denied.headers.get("content-type") ?? "", /^application\/problem\+json/u);
  const problem = publicProblemSchema.parse(await denied.json());
  assert.equal(problem.code, "FORBIDDEN");
  assert.equal(problem.requestId, denied.headers.get("x-pqe-request-id"));
  const counters = app.snapshot().counters;
  assert.equal(counters.rootCalls, 1);
  assert.equal(counters.deliveryCalls, 1);
  assert.equal(counters.preparationCalls, 2);
});

void test("v1 rejects malformed envelopes and unsupported media before catalog work", async (t) => {
  const { app, post } = await setup(t);
  for (const [body, accept, status] of [
    [{ ...query, extra: true }, "application/json", 400],
    [{ ...query, defer: ["delivery", "delivery"] }, "application/json", 400],
    [query, "text/plain", 406],
  ] as const) {
    const response = await post("/v1/query/json", body, accept);
    assert.equal(response.status, status);
    assert.match(response.headers.get("content-type") ?? "", /^application\/problem\+json/u);
    const problem = publicProblemSchema.parse(await response.json());
    assert.equal(problem.status, status);
    assert.equal(problem.requestId, response.headers.get("x-pqe-request-id"));
  }
  assert.equal(app.snapshot().counters.preparationCalls, 0);
  assert.equal(app.snapshot().counters.rootCalls, 0);
  assert.equal(app.snapshot().counters.deliveryCalls, 0);
});

void test("v1 streams the initial page while a real HTTP batch is blocked", async (t) => {
  const started = deferred<undefined>();
  const { simulator, post } = await setup(t, () => started.resolve(undefined));
  simulator.scenario("blocked");
  const response = await post("/v1/query/ndjson", query, "application/x-ndjson");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-accel-buffering"), "no");
  assert.ok(response.body);
  const reducer = deliveryReducer(true, response.headers.get("x-pqe-request-id"));
  const events = [];
  for await (const raw of parseNdjson(response.body, {
    maxEventBytes: 65536,
    maxResponseBytes: 524288,
    maxEvents: 3,
  })) {
    const event = reducer.accept(raw);
    events.push(event.type);
    if (event.type === "initial") {
      assert.equal(event.page.items.length, 18);
      await untilAborted(started.promise, AbortSignal.timeout(5000));
      assert.equal(simulator.snapshot().active, 1);
      simulator.release();
    }
  }
  reducer.end();
  assert.deepEqual(events, ["initial", "patch", "complete"]);
  assert.equal(reducer.snapshot.completion?.summary.ready, 18);
});

void test("sixteen HTTP calls retain delivery slots and the next request skips all cells", async (t) => {
  let active = 0;
  const full = deferred<undefined>();
  const { simulator, app, post } = await setup(t, () => {
    if (++active === 16) {
      full.resolve(undefined);
    }
  });
  simulator.scenario("blocked");
  const execute = async () => {
    const response = await post("/v1/query/json", query);
    assert.equal(response.status, 200);
    return readSnapshot(await response.json(), true, response.headers.get("x-pqe-request-id"));
  };
  const cohort = Promise.all(Array.from({ length: 16 }, execute));
  try {
    await Promise.race([full.promise, cohort]);
    assert.equal(simulator.snapshot().active, 16);
    assert.equal(app.snapshot().active.delivery, 16);
    const excess = await execute();
    assert.equal(excess.completion.status, "partial");
    assert.equal(excess.completion.summary.skipped, 18);
    assert.equal(excess.completion.summary.error, 0);
    assert.equal(simulator.snapshot().calls, 16);
  } finally {
    simulator.release();
    const results = await cohort;
    assert.ok(results.every((result) => result.completion.status === "full"));
  }
  await app.waitForIdle();
  assert.equal(app.snapshot().active.delivery, 0);
  assert.equal(app.snapshot().active.executions, 0);
  assert.equal(simulator.snapshot().peakActive, 16);
});

void test("a short drain finishes the pending v1 stream before closing the comparison", async (t) => {
  const started = deferred<undefined>();
  const { app, simulator, post } = await setup(t, () => started.resolve(undefined));
  simulator.scenario("blocked");
  const response = await post("/v1/query/ndjson", query, "application/x-ndjson");
  assert.equal(response.status, 200);
  assert.ok(response.body);
  const reducer = deliveryReducer(true, response.headers.get("x-pqe-request-id"));
  const events = parseNdjson(response.body, {
    maxEventBytes: 65536,
    maxResponseBytes: 524288,
    maxEvents: 3,
  });
  const first = await events.next();
  assert.equal(reducer.accept(first.value).type, "initial");
  await untilAborted(started.promise, AbortSignal.timeout(5000));
  let closed: unknown;
  const lifecycle = installGracefulShutdown(app, simulator, {
    drainMs: 150,
    onClosed: (report) => {
      closed = report;
    },
  });
  const shutdown = lifecycle.shutdown();
  try {
    assert.equal(lifecycle.shutdown(), shutdown);
    for await (const raw of events) {
      reducer.accept(raw);
    }
    reducer.end();
    assert.equal(reducer.snapshot.completion?.status, "partial");
    assert.equal(reducer.snapshot.completion?.reason, "server_shutdown");
    assert.equal(reducer.snapshot.completion?.summary.error, 18);
  } finally {
    await shutdown;
  }
  assert.deepEqual(closed, { hardCutoff: false, ownedRequests: 0, catalogDebt: 0 });
  assert.ok(Object.values(app.snapshot().active).every((value) => value === 0));
});
