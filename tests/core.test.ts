import test from "node:test";
import { FixtureError } from "./delivery/fixtures.ts";
import assert from "node:assert/strict";
import {
  QueryPublication,
  referenceLimits,
  referencePolicy,
} from "../src/execution/domain/query-model.ts";
import { createDeliveryEngine } from "./delivery/engine.ts";
import type { CatalogRepository, DeliveryProvider } from "./delivery/repository.ts";
import { fixtureProducts } from "./delivery/fixture-catalog.ts";
import { createBudgets, LocalMetrics, systemClock } from "./delivery/resources.ts";
import {
  referenceEngineLimits,
  type ExecutionHandle,
} from "../src/execution/application/generic-engine.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { fixtureScopeA } from "./delivery/identities.ts";
import { BoundedEventChannel } from "../src/execution/application/bounded-event-channel.ts";
import { parseBoundedJson } from "../src/shared/application/bounded-json.ts";
import { moneySchema } from "./delivery/inputs.ts";
import { parseNdjson } from "../src/protocol/byte-parser.ts";
import { deliveryReducer } from "./delivery/protocol.ts";
import type { ProgressiveEvent } from "../src/protocol/progressive.ts";
import { deliverySchema } from "./delivery/inputs.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const input = {
  protocolVersion: 1,
  query: "products.list.v1",
  input: { categoryId: "chairs", pageSize: 18, sort: "newest", deliveryContextId: "demo-home" },
  defer: ["delivery"],
};
const identity = {
  requestId: "test-request",
  signal: new AbortController().signal,
};
const authorization = {
  deliveryContext: {
    contextId: "demo-home",
    contextVersion: "1",
    providerDestinationToken: "private",
  },
};
const batch = fixtureProducts.map((item) => ({
  id: item.id,
  result: { status: "ready", value: { estimatedDays: 2, feeMinor: "500", currency: "GEL" } },
}));

function harness(
  options: {
    root?: unknown;
    onRoot?: () => void;
    clock?: ManualClock;
    delivery?: DeliveryProvider;
    authorization?: unknown;
  } = {},
) {
  let calls = 0;
  const catalog: CatalogRepository = {
    async authorize(_input, wants) {
      return wants ? (options.authorization ?? authorization) : { deliveryContext: null };
    },
    async list() {
      options.onRoot?.();
      return (
        options.root ?? {
          items: fixtureProducts,
          pageInfo: { endCursor: null, hasNextPage: false },
        }
      );
    },
  };
  const provider: DeliveryProvider = options.delivery ?? {
    async batch() {
      calls++;
      return batch;
    },
  };
  const budgets = createBudgets(1);
  const metrics = new LocalMetrics();
  let initialBytes = 0;
  const encoder = ndjsonEncoder<ProgressiveEvent>();
  const engine = createDeliveryEngine({
    repository: catalog,
    delivery: provider,
    scope: fixtureScopeA,
    budgets,
    clock: options.clock ?? systemClock,
    metrics,
    preparations: 1,
    executions: 1,
    encoder: {
      encode(event) {
        const bytes = encoder.encode(event);
        if (event.type === "initial") {
          initialBytes = bytes.byteLength;
        }
        return bytes;
      },
    },
  });
  return {
    engine,
    initialBytes: () => initialBytes,
    start: (readRequest: () => Promise<unknown>) => engine.execute({ ...identity, readRequest }),
    metrics,
    calls: () => calls,
  };
}
async function collect(handle: ExecutionHandle): Promise<ProgressiveEvent[]> {
  try {
    const events: ProgressiveEvent[] = [];
    for await (const item of handle.events) {
      events.push(item.event);
    }
    return events;
  } finally {
    handle.transportClosed();
    await handle.cleanupDone;
  }
}

void test("publication rejects duplicate IDs, repeated groups and events after completion", () => {
  const publication = new QueryPublication();
  assert.throws(() => publication.initial(["a", "a"], ["delivery"]));
  publication.initial(["a", "b"], ["delivery"]);
  assert.throws(() => publication.patch("delivery", ["a", "a"]));
  publication.patch("delivery", ["b", "a"]);
  assert.throws(() => publication.patch("delivery", ["a", "b"]));
  publication.complete();
  assert.throws(() => publication.complete());
  assert.equal(publication.nextSeq, 3);
});

void test("initial and independent group start do not wait for the consumer or group latch", async () => {
  const entered = deferred<undefined>();
  const released = deferred<unknown>();
  const context = harness({
    delivery: {
      async batch() {
        entered.resolve(undefined);
        return released.promise;
      },
    },
  });
  const handle = context.start(async () => input);
  await entered.promise;
  assert.equal(context.initialBytes() > 0, true);
  const iterator = handle.events[Symbol.asyncIterator]();
  const first = await iterator.next();
  assert.equal(first.value?.event.type, "initial");
  let finished = false;
  void handle.finished.then(() => {
    finished = true;
  });
  await flush();
  assert.equal(finished, false);
  released.resolve(batch);
  assert.equal((await iterator.next()).value?.event.type, "patch");
  assert.equal((await iterator.next()).value?.event.type, "complete");
  assert.equal((await iterator.next()).done, true);
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(context.engine.executions.active, 0);
});

void test("invalid batch publishes one atomic error patch with no ready cells", async () => {
  const context = harness({
    delivery: {
      async batch() {
        return batch.slice(1);
      },
    },
  });
  const events = await collect(context.start(async () => input));
  assert.deepEqual(
    events.map((event) => event.type),
    ["initial", "patch", "complete"],
  );
  const last = events.at(-1);
  assert.equal(last?.type, "complete");
  if (last?.type !== "complete") {
    throw new Error("missing complete");
  }
  assert.equal(last.summary.error, 18);
  assert.equal(last.status, "partial");
  assert.deepEqual(last.pendingResolution, []);
  const patch = events[1];
  assert.ok(patch?.type === "patch");
  assert.deepEqual(
    patch.items,
    fixtureProducts.map(({ id }) => ({ id, result: { status: "error", code: "INVALID_RESULT" } })),
  );
});

void test("duplicate root IDs fail before initial or delivery I/O", async () => {
  const product = fixtureProducts[0];
  assert.ok(product);
  const context = harness({
    root: { items: [product, product], pageInfo: { endCursor: null, hasNextPage: false } },
  });
  await assert.rejects(collect(context.start(async () => input)), /INVALID_ROOT_RESULT/u);
  assert.equal(context.calls(), 0);
  assert.equal(context.engine.executions.active, 0);
});

void test("an invalid image URL in the last product prevents initial and delivery dispatch", async () => {
  const items = fixtureProducts.map((item, index) =>
    index === fixtureProducts.length - 1 ? { ...item, imageUrl: "https://other.example/18" } : item,
  );
  const context = harness({ root: { items, pageInfo: { endCursor: null, hasNextPage: false } } });
  const handle = context.start(async () => input);
  await assert.rejects(collect(handle), { code: "INVALID_ROOT_RESULT" });
  assert.equal((await handle.finished).initialAccepted, false);
  assert.equal(context.initialBytes(), 0);
  assert.equal(context.calls(), 0);
  assert.equal(context.engine.owned, 0);
  assert.equal(context.engine.memory.used, 0);
});

void test("empty and root-only queries issue no optional calls", async () => {
  const empty = harness({ root: { items: [], pageInfo: { endCursor: null, hasNextPage: false } } });
  const events = await collect(empty.start(async () => input));
  assert.deepEqual(
    events.map((event) => event.type),
    ["initial", "complete"],
  );
  assert.equal(empty.calls(), 0);
  const root = harness();
  const plain = await collect(root.start(async () => ({ ...input, defer: [] })));
  assert.equal(plain.at(-1)?.type, "complete");
  assert.equal(root.calls(), 0);
});

void test("root cardinality cannot exceed the requested page even inside the global limit", async () => {
  const first = fixtureProducts[0];
  assert.ok(first);
  const items = [...fixtureProducts, { ...first, id: "00000000-0000-4000-8000-000000000019" }];
  const context = harness({ root: { items, pageInfo: { endCursor: null, hasNextPage: false } } });
  await assert.rejects(collect(context.start(async () => input)), /INVALID_ROOT_RESULT/u);
  assert.equal(context.calls(), 0);
});

void test("invalid authorization output is rejected without root/group publication", async () => {
  const context = harness({
    authorization: { deliveryContext: { ...authorization.deliveryContext, contextId: "foreign" } },
  });
  await assert.rejects(collect(context.start(async () => input)), /INVALID_AUTHORIZATION_RESULT/u);
  assert.equal(context.calls(), 0);
});

void test("root and group share a private immutable authorization snapshot", async () => {
  const source = structuredClone(authorization);
  let rootAuthorization: unknown;
  let groupAuthorization: unknown;
  const catalog: CatalogRepository = {
    async authorize() {
      return source;
    },
    async list(_scope, context) {
      rootAuthorization = context.authorized;
      source.deliveryContext.providerDestinationToken = "changed-after-authorization";
      return { items: fixtureProducts, pageInfo: { endCursor: null, hasNextPage: false } };
    },
  };
  const provider: DeliveryProvider = {
    async batch(_ids, context) {
      groupAuthorization = context.authorized;
      assert.equal(context.authorized.deliveryContext?.providerDestinationToken, "private");
      assert.equal(Object.isFrozen(context.authorized), true);
      assert.equal(Object.isFrozen(context.authorized.deliveryContext), true);
      return batch;
    },
  };
  const engine = createDeliveryEngine({
    repository: catalog,
    delivery: provider,
    scope: fixtureScopeA,
    budgets: createBudgets(),
    clock: systemClock,
    metrics: new LocalMetrics(),
  });
  const events = await collect(engine.execute({ ...identity, readRequest: async () => input }));
  assert.deepEqual(rootAuthorization, authorization);
  assert.deepEqual(rootAuthorization, groupAuthorization);
  assert.notStrictEqual(rootAuthorization, groupAuthorization);
  assert.equal(Object.isFrozen(rootAuthorization), true);
  assert.equal(events.at(-1)?.type, "complete");
  assert.equal(JSON.stringify(events).includes("private"), false);
  assert.equal(JSON.stringify(events).includes("providerDestinationToken"), false);
});

void test("preparation saturation rejects before body parsing and authorization", async () => {
  const context = harness();
  const occupied = await context.engine.preparations.acquire({
    tenant: "test",
    root: true,
    deadline: systemClock.now() + 10000,
    signal: identity.signal,
  });
  assert.ok(occupied);
  let read = false;
  await assert.rejects(
    collect(
      context.start(async () => {
        read = true;
        return input;
      }),
    ),
    /OVERLOADED/u,
  );
  assert.equal(read, false);
  assert.equal(context.metrics.snapshot().rejectedPreparations, 1);
  occupied.release();
});

void test("early iterator return cancels the independently running group", async () => {
  const entered = deferred<undefined>();
  const cancelled = deferred<undefined>();
  const context = harness({
    delivery: {
      async batch(_ids, task) {
        entered.resolve(undefined);
        return new Promise((_resolve, reject) => {
          task.signal.addEventListener(
            "abort",
            () => {
              cancelled.resolve(undefined);
              reject(
                task.signal.reason instanceof Error ? task.signal.reason : new Error("CANCELLED"),
              );
            },
            { once: true },
          );
        });
      },
    },
  });
  const handle = context.start(async () => input);
  const iterator = handle.events[Symbol.asyncIterator]();
  await iterator.next();
  await entered.promise;
  await iterator.return?.();
  await cancelled.promise;
  handle.transportClosed();
  await handle.cleanupDone;
  assert.equal((await handle.finished).status, "cancelled");
});

void test("logical timeout preserves physical ownership and bounded quarantine until settlement", async () => {
  const clock = new ManualClock();
  const pending = deferred<unknown>();
  const entered = deferred<undefined>();
  const { engine, start } = harness({
    clock,
    delivery: {
      async batch() {
        entered.resolve(undefined);
        return pending.promise;
      },
    },
  });
  const handle = start(async () => input);
  const iterator = handle.events[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.event.type, "initial");
  await entered.promise;
  clock.advance(900);
  const patch = (await iterator.next()).value?.event;
  assert.ok(patch?.type === "patch");
  assert.deepEqual(
    patch.items,
    fixtureProducts.map(({ id }) => ({ id, result: { status: "error", code: "GROUP_TIMEOUT" } })),
  );
  const terminal = (await iterator.next()).value?.event;
  assert.ok(terminal?.type === "complete");
  assert.equal(terminal.summary.error, 18);
  assert.deepEqual(terminal.pendingResolution, []);
  assert.equal((await iterator.next()).done, true);
  const active = () => engine.sources.snapshot().find((source) => source.id === "delivery")?.active;
  assert.equal(active(), 1);
  handle.transportClosed();
  await flush();
  clock.advance(1000);
  assert.equal((await handle.cleanupDone).disposition, "quarantined");
  assert.equal(engine.quarantined, 1);
  assert.equal(active(), 1);
  pending.resolve(batch);
  await flush();
  assert.equal(active(), 0);
  assert.equal(engine.quarantined, 0);
  assert.equal(engine.owned, 0);
});

void test("results processed on the deadline are rejected even without a timer callback", async () => {
  const clock = new ManualClock();
  const context = harness({
    clock,
    onRoot() {
      clock.value = 700;
    },
  });
  await assert.rejects(collect(context.start(async () => input)), /ROOT_TIMEOUT/u);
  assert.equal(context.metrics.snapshot().lateResults, 1);
  assert.equal(context.engine.owned, 0);
});

void test("bounded JSON rejects escaped duplicate keys, depth and dangerous silent coercion", () => {
  const limits = { maxDepth: 2, maxKeys: 10, maxArrayItems: 3 };
  assert.throws(() => parseBoundedJson('{"a":1,"\\u0061":2}', limits));
  assert.throws(() => parseBoundedJson('{"a":{"b":{"c":1}}}', limits));
  assert.throws(() => parseBoundedJson("[1,2,3,4]", limits));
  assert.deepEqual(parseBoundedJson('{"a":[1,2]}', limits), { a: [1, 2] });
  for (const value of ["9223372036854775808", "abc", "", "01", "-1", "1.5", "1e4"]) {
    assert.equal(moneySchema.safeParse(value).success, false);
  }
});

void test("event channel bounds encoded bytes and early return owns cancellation", async () => {
  let cancelled = false;
  const channel = new BoundedEventChannel<unknown>(
    ndjsonEncoder(),
    systemClock,
    referenceLimits,
    () => {
      cancelled = true;
    },
  );
  await assert.rejects(
    channel.reserve(
      referenceLimits.maxEventBytes + 1,
      systemClock.now() + referencePolicy.maxDurationMs,
      new AbortController().signal,
    ),
    { code: "RESPONSE_LIMIT" },
  );
  assert.throws(() => channel.publish("x".repeat(65_536), false), /RESPONSE_LIMIT/u);
  channel.publish({ ok: true }, false);
  const iterator = channel[Symbol.asyncIterator]();
  await iterator.next();
  await iterator.return?.();
  assert.equal(cancelled, true);
});

void test("framing handles every byte boundary and rejects duplicate JSON keys", async () => {
  const encoded = new TextEncoder().encode('{"name":"Стул 🪑"}\n{"done":true}\n');
  const decode = async (chunks: Uint8Array[]) => {
    async function* source() {
      yield* chunks;
    }
    const output: unknown[] = [];
    for await (const event of parseNdjson(source(), {
      maxEventBytes: 65_536,
      maxResponseBytes: 524_288,
      maxEvents: 3,
    })) {
      output.push(event);
    }
    return output;
  };
  for (let index = 0; index <= encoded.length; index++) {
    assert.deepEqual(await decode([encoded.slice(0, index), encoded.slice(index)]), [
      { name: "Стул 🪑" },
      { done: true },
    ]);
  }
  await assert.rejects(decode([new TextEncoder().encode('{"a":1,"a":2}\n')]), /INVALID_JSON/u);
  await assert.rejects(decode([new TextEncoder().encode("{}")]), /TRUNCATED_EVENT/u);
});

void test("client rejects summary/sequence corruption atomically and requires complete", async () => {
  const context = harness();
  const events = await collect(context.start(async () => input));
  const reducer = deliveryReducer(true, identity.requestId);
  assert.ok(events[0]);
  reducer.accept(events[0]);
  assert.throws(() => reducer.accept({ ...events[1], seq: 3 }), /INVALID_SEQUENCE/u);
  assert.equal(reducer.group("delivery", deliverySchema).length, 0);
  assert.throws(() => reducer.end(), /MISSING_COMPLETE/u);
  assert.ok(events[1]);
  reducer.accept(events[1]);
  const complete = events[2];
  assert.equal(complete?.type, "complete");
  if (complete?.type !== "complete") {
    throw new Error("missing complete");
  }
  assert.throws(
    () => reducer.accept({ ...complete, summary: { ...complete.summary, ready: 17 } }),
    /INVALID_SUMMARY/u,
  );
  reducer.accept(complete);
  reducer.end();
  assert.throws(() => reducer.accept(complete));
});

void test("the comparison reserves the full local load without changing the package budget", () => {
  const budgets = createBudgets();
  const engine = createDeliveryEngine({
    scope: fixtureScopeA,
    repository: {
      async list() {
        throw new Error("UNEXPECTED_ROOT");
      },
      async authorize() {
        throw new Error("UNEXPECTED_AUTH");
      },
    },
    delivery: {
      async batch() {
        throw new Error("UNEXPECTED_GROUP");
      },
    },
    clock: systemClock,
    metrics: new LocalMetrics(),
    budgets,
  });
  const plan = engine.memoryPlan({
    query: input.query,
    pageSize: 18,
    defer: input.defer,
    deliveryMode: "aggregate",
  });
  assert.equal(engine.limits.preparations, 32);
  assert.equal(plan.maxExecutions, 128);
  assert.equal(engine.limits.executionQueue, 0);
  assert.equal(budgets.delivery.capacity, 16);
  assert.equal(
    engine.limits.memoryBytes,
    32 * Math.max(plan.envelopeBytes, plan.authorizationBytes) + 128 * plan.executionBytes,
  );
  assert.ok(engine.limits.memoryBytes <= 1.8 * 1024 ** 3);
  assert.equal(engine.limits.materializationOverheadFactor, 2);
  assert.equal(referenceEngineLimits.memoryBytes, 128 * 1024 ** 2);
  assert.equal(engine.memory.used, 0);
});

void test("a failed catalog read retains its execution and source slot until reconciliation proves absence", async () => {
  const clock = new ManualClock();
  const proof = deferred<undefined>();
  const engine = createDeliveryEngine({
    scope: fixtureScopeA,
    clock,
    budgets: createBudgets(),
    metrics: new LocalMetrics(),
    repository: {
      async authorize() {
        return { deliveryContext: null };
      },
      async list(_scope, context) {
        assert.ok(context.onDebt);
        context.onDebt(proof.promise);
        throw new FixtureError("UPSTREAM_ERROR", 502);
      },
    },
    delivery: {
      async batch() {
        throw new Error("UNEXPECTED_DELIVERY");
      },
    },
  });
  const handle = engine.execute({
    ...identity,
    readRequest: async () => ({ ...input, defer: [] }),
  });
  const rejection = assert.rejects(collect(handle), /UPSTREAM_ERROR/u);
  await handle.finished;
  await flush();
  clock.advance(1000);
  await rejection;
  assert.equal((await handle.cleanupDone).cancellationDebt, 1);
  clock.advance(60000);
  assert.equal(engine.quarantined, 1);
  assert.equal(engine.executions.active, 1);
  const catalog = () => engine.sources.snapshot().find((source) => source.id === "catalog");
  assert.equal(catalog()?.active, 1);
  assert.ok(engine.memory.used > 0);
  proof.resolve(undefined);
  await flush();
  assert.equal(engine.quarantined, 0);
  assert.equal(engine.executions.active, 0);
  assert.equal(catalog()?.active, 0);
  assert.equal(engine.memory.used, 0);
  assert.equal(engine.owned, 0);
});
