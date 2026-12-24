import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import {
  GenericQueryEngine,
  referenceEngineLimits,
} from "../src/execution/application/generic-engine.ts";
import { referenceLimits, referencePolicy } from "../src/execution/domain/query-model.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import type { ProgressiveEvent } from "../src/protocol/progressive.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const names = ["price", "stock", "reviews", "advice"] as const;
type Name = (typeof names)[number];
type Timeouts = Readonly<Record<Name, number>>;
const own: Timeouts = { price: 150, stock: 300, reviews: 700, advice: 900 };
const equal: Timeouts = { price: 900, stock: 900, reviews: 900, advice: 900 };
const value = z.strictObject({ count: z.number() });
const contract = defineContract({
  id: "card.v1",
  input: z.strictObject({}),
  base: z.strictObject({ id: z.string() }),
  groups: { price: value, stock: value, reviews: value, advice: value },
});

interface Options {
  readonly timeouts?: Timeouts;
  readonly groupOrder?: readonly Name[];
  readonly atOnce?: number;
  readonly rows?: number;
}
function definition({ timeouts = own, groupOrder, atOnce = 1, rows = 1 }: Options) {
  const clock = new ManualClock();
  const started: { readonly name: Name; readonly at: number }[] = [];
  const authorized: (readonly string[])[] = [];
  const work = new Map(names.map((name) => [name, deferred<undefined>()]));
  const group = (name: Name) => ({
    source: "unused",
    timeoutMs: timeouts[name],
    maxBatchSize: 50,
    maxBusinessCalls: 1 as const,
    async load({ ids }: { readonly ids: readonly string[] }) {
      started.push({ name, at: clock.now() });
      await work.get(name)?.promise;
      return ids.map((id) => ({ id, result: { status: "ready" as const, value: { count: 1 } } }));
    },
  });
  const query = defineQuery({
    contract,
    enrichment: true,
    policy: { ...referencePolicy, maxConcurrentGroups: atOnce },
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize({ groups }) {
      authorized.push(groups);
      return null;
    },
    pageSize: () => rows,
    root: {
      source: "unused",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load() {
        return {
          items: Array.from({ length: rows }, (_, row) => ({ id: `row-${row}` })),
          pageInfo: { endCursor: null, hasNextPage: false },
        };
      },
    },
    groups: {
      price: group("price"),
      stock: group("stock"),
      reviews: group("reviews"),
      advice: group("advice"),
    },
    ...(groupOrder ? { groupOrder } : {}),
  });
  return {
    query,
    clock,
    started,
    authorized,
    order: () => started.map(({ name }) => name),
    async finish(name: Name) {
      work.get(name)?.resolve(undefined);
      await settle();
    },
  };
}
async function settle() {
  for (let turn = 0; turn < 8; turn++) {
    await flush();
  }
}
function harness(options: Options = {}) {
  const fixture = definition(options);
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([fixture.query]),
    clock: fixture.clock,
    encoder: ndjsonEncoder(),
    sources: [
      {
        id: "unused",
        kind: "http",
        capacityScope: "local_io",
        capacity: 1,
        rootReserve: 0,
        maxQueuedTasks: 0,
        maxBatchSize: 50,
        maxDurationMs: 1500,
        start() {
          throw new Error("The loaders of this suite call no source");
        },
      },
    ],
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        return { tenantId: "tenant", principalId: null, authScopeVersion: "1", context: null };
      },
    },
    authority: {
      healthy: () => true,
      async begin(context, sourceId) {
        return { operationId: context.operationId, sourceId, generation: "component" };
      },
      async acquired() {
        /* No source runs. */
      },
      async settle() {
        /* No source runs. */
      },
    },
    telemetry: {
      emit() {
        /* The events carry the outcome. */
      },
    },
    limits: referenceEngineLimits,
  });
  const input = (body: Readonly<Record<string, unknown>>) => ({
    requestId: "request",
    readRequest: () =>
      Promise.resolve({ protocolVersion: 1, query: contract.id, input: {}, ...body }),
  });
  async function stream(defer: readonly Name[]) {
    const handle = engine.execute(input({ defer }));
    const events: ProgressiveEvent[] = [];
    const closed = (async () => {
      for await (const { event } of handle.events) {
        events.push(event);
      }
      handle.transportClosed();
    })();
    await settle();
    return { events, closed, cleaned: handle.cleanupDone };
  }
  return { ...fixture, engine, input, stream };
}
const patches = (events: readonly ProgressiveEvent[]) =>
  events.flatMap((event) => (event.type === "patch" ? [event] : []));
const completion = (events: readonly ProgressiveEvent[]) => {
  const last = events.at(-1);
  assert.ok(last?.type === "complete");
  return last;
};
function permutations<T>(items: readonly T[]): T[][] {
  return items.length < 2
    ? [[...items]]
    : items.flatMap((item, at) =>
        permutations([...items.slice(0, at), ...items.slice(at + 1)]).map((rest) => [
          item,
          ...rest,
        ]),
      );
}
function random(seed: number) {
  let state = seed;
  return () => (state = (state * 48271) % 2147483647) / 2147483647;
}

void test("the group with the shortest timeout starts first in every client order", async () => {
  for (const defer of permutations(names)) {
    const page = harness();
    const { events, closed } = await page.stream(defer);
    for (const [index, name] of names.entries()) {
      assert.deepEqual(page.order(), names.slice(0, index + 1), defer.join());
      await page.finish(name);
    }
    await closed;
    const [initial] = events;
    assert.ok(initial?.type === "initial");
    assert.deepEqual(initial.pendingGroups, defer);
    assert.deepEqual(page.authorized, [defer]);
    assert.deepEqual(
      patches(events).map(({ group }) => group),
      names,
    );
    assert.deepEqual(
      events.map(({ seq }) => seq),
      events.map((_, index) => index),
    );
    assert.equal(completion(events).status, "full");
  }
});

void test("groups with equal timeouts keep the order of the client", async () => {
  for (const defer of permutations(names)) {
    const page = harness({ timeouts: equal, atOnce: 4 });
    const { closed } = await page.stream(defer);
    assert.deepEqual(page.order(), defer);
    for (const name of names) {
      await page.finish(name);
    }
    await closed;
  }
});

void test("listed groups start first and the others follow by their timeouts", async () => {
  const cases: readonly (readonly [Options, readonly Name[], readonly Name[]])[] = [
    [{ groupOrder: ["advice"] }, ["reviews", "stock", "price", "advice"], ["advice", ...names]],
    [{ groupOrder: ["reviews", "price"] }, names, ["reviews", "price", "stock", "advice"]],
    // A listed group that the client did not request is not started.
    [{ groupOrder: ["advice", "stock"] }, ["price", "stock"], ["stock", "price"]],
    [
      { timeouts: equal, groupOrder: ["price"] },
      ["advice", "stock", "price", "reviews"],
      ["price", "advice", "stock", "reviews"],
    ],
    [{ groupOrder: [] }, ["advice", "price"], ["price", "advice"]],
  ];
  for (const [options, defer, expected] of cases) {
    const page = harness({ ...options, atOnce: 4 });
    const { events, closed } = await page.stream(defer);
    assert.deepEqual(page.order(), [...new Set(expected)]);
    for (const name of names) {
      await page.finish(name);
    }
    await closed;
    assert.equal(completion(events).status, "full");
    assert.equal(patches(events).length, defer.length);
    assert.deepEqual(page.query.startOrder(defer), [...new Set(expected)]);
  }
});

void test("a short group is not lost behind long groups that hang", async () => {
  const page = harness({ atOnce: 2 });
  const { events, closed, cleaned } = await page.stream(["advice", "reviews", "price"]);
  assert.deepEqual(page.order(), ["price", "reviews"]);
  await page.finish("price");
  assert.deepEqual(page.started, [
    { name: "price", at: 0 },
    { name: "reviews", at: 0 },
    { name: "advice", at: 0 },
  ]);
  page.clock.advance(700);
  await settle();
  page.clock.advance(200);
  await closed;
  assert.deepEqual(
    patches(events).map(({ group, items }) => [group, items[0]?.result.status]),
    [
      ["price", "ready"],
      ["reviews", "error"],
      ["advice", "error"],
    ],
  );
  assert.equal(completion(events).status, "partial");
  await page.finish("reviews");
  await page.finish("advice");
  assert.equal((await cleaned).disposition, "released");
});

void test("a group starts no later than the timeouts before it allow", async () => {
  const next = random(29);
  let waited = 0;
  for (let round = 0; round < 300; round++) {
    const step = () => 50 * (1 + Math.floor(next() * 18));
    const timeouts = { price: step(), stock: step(), reviews: step(), advice: step() };
    const defer = [...names].sort(() => next() - 0.5).slice(0, 1 + Math.floor(next() * 4));
    const atOnce = 1 + Math.floor(next() * 4);
    const page = harness({ timeouts, atOnce });
    // Three of ten groups never answer.
    for (const name of defer) {
      if (next() > 0.3) {
        page.clock.schedule(() => void page.finish(name), 1 + Math.floor(next() * 900));
      }
    }
    const { closed, cleaned } = await page.stream(defer);
    for (let elapsed = 0; elapsed < 900; elapsed += 50) {
      page.clock.advance(50);
      await settle();
    }
    await closed;
    const sorted = [...defer].sort((left, right) => timeouts[left] - timeouts[right]);
    const starts = new Map(page.started.map(({ name, at }) => [name, at]));
    assert.deepEqual(
      page.order(),
      sorted.filter((name) => starts.has(name)),
    );
    for (const [position, name] of sorted.entries()) {
      const before = sorted[position - atOnce];
      const latest = before === undefined ? 0 : timeouts[before];
      const at = starts.get(name);
      if (at === undefined) {
        // Only a group with the same timeout can use up the whole budget.
        assert.equal(latest, timeouts[name]);
      } else {
        assert.ok(at <= latest, `${name} started at ${at}, allowed ${latest}`);
        waited += at > 0 ? 1 : 0;
      }
    }
    for (const name of names) {
      await page.finish(name);
    }
    await cleaned;
  }
  assert.ok(waited > 100, `only ${waited} groups waited`);
});

void test("the rule holds where the event buffer admits one group at a time", async () => {
  const rows = referenceLimits.maxPageSize;
  const page = harness({ atOnce: 4, rows });
  const { events, closed } = await page.stream(["advice", "reviews", "stock", "price"]);
  for (const [index, name] of names.entries()) {
    assert.deepEqual(page.order(), names.slice(0, index + 1));
    await page.finish(name);
  }
  await closed;
  assert.equal(completion(events).status, "full");
});

void test("enrichment starts by the same rule and answers in the client's order", async () => {
  const page = harness({ groupOrder: ["reviews"] });
  const defer = ["advice", "stock", "reviews", "price"] as const;
  const handle = page.engine.enrich(page.input({ defer, ids: ["row-0"] }));
  await settle();
  for (const name of ["reviews", "price", "stock", "advice"] as const) {
    await page.finish(name);
  }
  const answer = await handle.result;
  assert.deepEqual(page.order(), ["reviews", "price", "stock", "advice"]);
  assert.deepEqual(
    answer.groups.map(({ group }) => group),
    defer,
  );
  assert.deepEqual(page.authorized, [defer]);
  assert.equal(answer.status, "full");
  handle.transportClosed();
  await handle.cleanupDone;
});

void test("a list must name declared groups once and is copied", async () => {
  const refused = [["price", "price"], ["unknown"], ["constructor"]] as unknown as Name[][];
  for (const groupOrder of refused) {
    assert.throws(() => definition({ groupOrder }), { message: "INVALID_GROUP_ORDER" });
  }
  const groupOrder: Name[] = ["advice"];
  const page = harness({ groupOrder });
  groupOrder[0] = "price";
  const { closed } = await page.stream(["price", "advice"]);
  assert.deepEqual(page.order(), ["advice"]);
  await page.finish("advice");
  await page.finish("price");
  await closed;
});
