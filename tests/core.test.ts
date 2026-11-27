import test from "node:test";
import assert from "node:assert/strict";
import { Publication } from "../src/execution/domain/publication.ts";
import { CatalogQueryService, type QueryHandle } from "../src/catalog/application/query-service.ts";
import type { CatalogRepository, DeliveryProvider } from "../src/catalog/application/ports.ts";
import { fixtureProducts } from "../src/catalog/infrastructure/fixture-catalog.ts";
import {
  createBudgets,
  LocalMetrics,
  systemClock,
} from "../src/execution/infrastructure/resources.ts";
import { Session } from "../src/execution/application/session.ts";
import { EventChannel } from "../src/execution/application/event-channel.ts";
import { parseBoundedJson } from "../src/shared/application/bounded-json.ts";
import { moneySchema } from "../src/catalog/domain/model.ts";
import { parseNdjson } from "../src/protocol/byte-parser.ts";
import { ProtocolReducer } from "../src/protocol/reducer.ts";
import type { QueryEvent } from "../src/protocol/catalog.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const input = {
  protocolVersion: 1,
  query: "products.list.v1",
  input: { categoryId: "chairs", pageSize: 18, sort: "newest", deliveryContextId: "demo-home" },
  defer: ["delivery"],
};
const identity = {
  requestId: "test-request",
  scope: {
    tenantId: "demo-tenant",
    principalId: "demo-reader",
    priceListId: "retail",
    currency: "GEL" as const,
  },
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
  options: { root?: unknown; delivery?: DeliveryProvider; authorization?: unknown } = {},
) {
  let calls = 0;
  const catalog: CatalogRepository = {
    async authorize(_input, wants) {
      return wants ? (options.authorization ?? authorization) : { deliveryContext: null };
    },
    async list() {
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
  const budgets = createBudgets(1, 1);
  const metrics = new LocalMetrics();
  return {
    service: new CatalogQueryService(catalog, provider, budgets, systemClock, metrics),
    budgets,
    metrics,
    calls: () => calls,
  };
}
async function collect(handle: QueryHandle): Promise<QueryEvent[]> {
  try {
    const events: QueryEvent[] = [];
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
  const publication = new Publication();
  assert.throws(() => publication.initial(["a", "a"], true));
  publication.initial(["a", "b"], true);
  assert.throws(() => publication.patch(["a", "a"]));
  publication.patch(["b", "a"]);
  assert.throws(() => publication.patch(["a", "b"]));
  publication.finish();
  assert.throws(() => publication.finish());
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
  const handle = context.service.start(async () => input, identity);
  await entered.promise;
  assert.equal(handle.events.bufferedBytes > 0, true);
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
  assert.equal(context.budgets.executions.active, 0);
});

void test("invalid batch produces no patch and resolves every cell as INVALID_RESULT", async () => {
  const context = harness({
    delivery: {
      async batch() {
        return batch.slice(1);
      },
    },
  });
  const events = await collect(context.service.start(async () => input, identity));
  assert.deepEqual(
    events.map((event) => event.type),
    ["initial", "complete"],
  );
  const last = events.at(-1);
  assert.equal(last?.type, "complete");
  if (last?.type !== "complete") {
    throw new Error("missing complete");
  }
  assert.equal(last.summary.error, 18);
  assert.equal(last.status, "partial");
  assert.deepEqual(last.pendingResolution[0]?.result, { status: "error", code: "INVALID_RESULT" });
});

void test("duplicate root IDs fail before initial or delivery I/O", async () => {
  const product = fixtureProducts[0];
  assert.ok(product);
  const context = harness({
    root: { items: [product, product], pageInfo: { endCursor: null, hasNextPage: false } },
  });
  await assert.rejects(
    collect(context.service.start(async () => input, identity)),
    /INVALID_ROOT_RESULT/u,
  );
  assert.equal(context.calls(), 0);
  assert.equal(context.budgets.executions.active, 0);
});

void test("empty and root-only queries issue no optional calls", async () => {
  const empty = harness({ root: { items: [], pageInfo: { endCursor: null, hasNextPage: false } } });
  const events = await collect(empty.service.start(async () => input, identity));
  assert.deepEqual(
    events.map((event) => event.type),
    ["initial", "complete"],
  );
  assert.equal(empty.calls(), 0);
  const root = harness();
  const plain = await collect(root.service.start(async () => ({ ...input, defer: [] }), identity));
  assert.equal(plain.at(-1)?.type, "complete");
  assert.equal(root.calls(), 0);
});

void test("root cardinality cannot exceed the requested page even inside the global limit", async () => {
  const first = fixtureProducts[0];
  assert.ok(first);
  const items = [...fixtureProducts, { ...first, id: "00000000-0000-4000-8000-000000000019" }];
  const context = harness({ root: { items, pageInfo: { endCursor: null, hasNextPage: false } } });
  await assert.rejects(
    collect(context.service.start(async () => input, identity)),
    /INVALID_ROOT_RESULT/u,
  );
  assert.equal(context.calls(), 0);
});

void test("invalid authorization output is rejected without root/group publication", async () => {
  const context = harness({
    authorization: { deliveryContext: { ...authorization.deliveryContext, contextId: "foreign" } },
  });
  await assert.rejects(
    collect(context.service.start(async () => input, identity)),
    /INVALID_AUTHORIZATION_RESULT/u,
  );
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
  const service = new CatalogQueryService(
    catalog,
    provider,
    createBudgets(),
    systemClock,
    new LocalMetrics(),
  );
  const events = await collect(service.start(async () => input, identity));
  assert.strictEqual(rootAuthorization, groupAuthorization);
  assert.equal(JSON.stringify(events).includes("private"), false);
  assert.equal(JSON.stringify(events).includes("providerDestinationToken"), false);
});

void test("preparation saturation rejects before body parsing and authorization", async () => {
  const context = harness();
  const occupied = context.budgets.preparations.tryAcquire();
  assert.ok(occupied);
  let read = false;
  await assert.rejects(
    collect(
      context.service.start(async () => {
        read = true;
        return input;
      }, identity),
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
  const handle = context.service.start(async () => input, identity);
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
  const budgets = createBudgets(1, 1);
  const metrics = new LocalMetrics();
  const session = new Session(budgets, clock, metrics, new AbortController().signal);
  await session.prepare(async () => null);
  session.admit();
  const source = budgets.delivery.tryAcquire();
  assert.ok(source);
  const pending = deferred<undefined>();
  const task = session.task(10, "GROUP_TIMEOUT", async () => {
    try {
      await pending.promise;
    } finally {
      source.release();
    }
  });
  const rejection = assert.rejects(task, /GROUP_TIMEOUT/u);
  await flush();
  clock.advance(10);
  await rejection;
  assert.equal(budgets.delivery.active, 1);
  session.transportClosed();
  const cleanup = session.cleanup();
  await flush();
  clock.advance(1000);
  assert.equal((await cleanup).disposition, "quarantined");
  assert.equal(budgets.quarantine.active, 1);
  assert.equal(budgets.delivery.active, 1);
  pending.resolve(undefined);
  await flush();
  assert.equal(budgets.delivery.active, 0);
  assert.equal(budgets.quarantine.active, 0);
});

void test("results processed on the deadline are rejected even without a timer callback", async () => {
  const clock = new ManualClock();
  const metrics = new LocalMetrics();
  const session = new Session(createBudgets(), clock, metrics, new AbortController().signal);
  const task = session.task(10, "ROOT_TIMEOUT", async () => {
    clock.value = 10;
    return 1;
  });
  await assert.rejects(task, /ROOT_TIMEOUT/u);
  assert.equal(metrics.snapshot().lateResults, 1);
  session.transportClosed();
  await session.cleanup();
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
  const channel = new EventChannel<unknown>(() => {
    cancelled = true;
  });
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
  const events = await collect(context.service.start(async () => input, identity));
  const reducer = new ProtocolReducer(true, identity.requestId);
  assert.ok(events[0]);
  reducer.accept(events[0]);
  assert.throws(() => reducer.accept({ ...events[1], seq: 3 }), /INVALID_SEQUENCE/u);
  assert.equal(reducer.snapshot.cells.size, 0);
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
