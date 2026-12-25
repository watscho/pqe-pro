import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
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
import {
  telemetryFailure,
  type OperationAuthority,
  type SourceAdapter,
  type SourceContext,
  type SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import { TaskFailure } from "../src/execution/application/task-boundary.ts";
import { referencePolicy } from "../src/execution/domain/query-model.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import { GrpcSource } from "../src/execution/infrastructure/grpc/source.ts";
import { HttpSource } from "../src/execution/infrastructure/http/source.ts";
import { MongodbSource } from "../src/execution/infrastructure/mongodb/source.ts";
import { MysqlSource } from "../src/execution/infrastructure/mysql/source.ts";
import { PostgresSource } from "../src/execution/infrastructure/postgres/source.ts";
import { RedisSource } from "../src/execution/infrastructure/redis/source.ts";
import { optionalSourcePolicy } from "../src/reference/application/optional-policy.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const settled: SourceSettlement = { state: "settled", unknownRemoteOutcomes: 0 };
const unproven: SourceSettlement = { state: "debt", unknownRemoteOutcomes: 0 };
const closedCell = { status: "skipped", reason: "circuit_open" };
const contract = defineContract({
  id: "catalog.page.v1",
  input: z.strictObject({}),
  base: z.strictObject({ id: z.string() }),
  groups: {
    reviews: z.strictObject({ count: z.number() }),
    offers: z.strictObject({ count: z.number() }),
  },
});
const page = { items: [{ id: "a" }], pageInfo: { endCursor: null, hasNextPage: false as const } };

interface Behavior {
  readonly settled?: Promise<unknown>;
  readonly acquire?: Readonly<Record<string, string | number>>;
}
/** One engine whose root reads "catalog" and whose groups read "reviews" and "offers". */
function harness(
  options: {
    readonly scope?: "engine" | "source";
    readonly reviews?: Partial<SourceAdapter>;
    readonly authority?: Partial<OperationAuthority>;
    readonly identity?: string;
    readonly authorization?: string;
    readonly root?: string;
    readonly quarantine?: number;
  } = {},
) {
  const clock = new ManualClock();
  const starts: string[] = [];
  const intents: string[] = [];
  const reports: SourceSettlement[] = [];
  const behaviors = new Map<string, () => Behavior>();
  const adapter = (id: string): SourceAdapter => ({
    id,
    kind: "http",
    capacityScope: "local_io",
    capacity: 8,
    rootReserve: 0,
    maxQueuedTasks: 8,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    start(_input: unknown, context: SourceContext) {
      starts.push(id);
      const behavior = behaviors.get(id)?.() ?? {};
      const acquired = behavior.acquire ? context.acquired(behavior.acquire) : Promise.resolve();
      return {
        result: acquired.then(() => null),
        settled: acquired.then(() => behavior.settled ?? settled) as Promise<SourceSettlement>,
        cancel() {
          /* The fixture settles only through its explicit promises. */
        },
      };
    },
  });
  const group = (source: string) => ({
    source,
    timeoutMs: 900,
    maxBatchSize: 50,
    maxBusinessCalls: 1 as const,
    async load(
      { ids }: { readonly ids: readonly string[] },
      context: { call(source: string, input: unknown, schema: z.ZodType): Promise<unknown> },
    ) {
      await context.call(source, null, z.unknown());
      return ids.map((id) => ({ id, result: { status: "ready" as const, value: { count: 1 } } }));
    },
  });
  const query = defineQuery({
    contract,
    policy: referencePolicy,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: options.authorization ? [options.authorization] : [],
    authorizationMaxBusinessCalls: options.authorization ? 1 : 0,
    async authorize() {
      return null;
    },
    pageSize: () => 1,
    root: {
      source: options.root ?? "catalog",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        await context.call("catalog", null, z.unknown());
        return page;
      },
    },
    groups: { reviews: group("reviews"), offers: group("offers") },
  });
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    clock,
    encoder: ndjsonEncoder(),
    sources: [
      adapter("catalog"),
      { ...adapter("reviews"), failureScope: options.scope ?? "source", ...options.reviews },
      adapter("offers"),
    ],
    identity: {
      sources: options.identity ? [options.identity] : [],
      maxBusinessCalls: options.identity ? 1 : 0,
      async resolve() {
        return { tenantId: "t", principalId: "p", authScopeVersion: "1", context: null };
      },
    },
    authority: {
      healthy: () => true,
      async begin(context, sourceId) {
        intents.push(sourceId);
        return { operationId: context.operationId, sourceId, generation: "component" };
      },
      async acquired() {
        // Tests that need a durable identity check inspect the settlement report.
      },
      async settle(_receipt, report) {
        reports.push(report);
      },
      ...options.authority,
    },
    telemetry: {
      emit() {
        /* Ownership is asserted on the engine itself. */
      },
    },
    limits: { ...referenceEngineLimits, quarantine: options.quarantine ?? 4 },
  });
  let sequence = 0;
  /** Runs one request to its logical end; cleanup may still be pending. */
  async function request(...defer: ("reviews" | "offers")[]) {
    const handle = engine.execute({
      requestId: `request-${++sequence}`,
      async readRequest() {
        return { protocolVersion: 1, query: contract.id, input: {}, defer };
      },
    });
    const cells: Record<string, unknown> = {};
    try {
      for await (const { event } of handle.events) {
        if (event.type === "patch") {
          cells[event.group] = event.items[0]?.result;
        }
      }
    } finally {
      handle.transportClosed();
    }
    return { status: (await handle.finished).status, cells, cleanup: handle.cleanupDone };
  }
  return {
    engine,
    clock,
    starts,
    intents,
    reports,
    request,
    behave: (id: string, behavior: () => Behavior) => behaviors.set(id, behavior),
    source: (id: string) => engine.sources.snapshot().find((entry) => entry.id === id),
  };
}
type Harness = ReturnType<typeof harness>;

/** The page and its other group are served; the closed source sees neither an intent nor a call. */
async function assertContained(run: Harness) {
  assert.equal(run.engine.ready, true);
  const before = { starts: run.starts.length, intents: run.intents.length };
  const next = await run.request("reviews", "offers");
  assert.equal(next.status, "partial");
  assert.deepEqual(next.cells.reviews, closedCell);
  assert.deepEqual(next.cells.offers, { status: "ready", value: { count: 1 } });
  assert.deepEqual(run.starts.slice(before.starts), ["catalog", "offers"]);
  assert.deepEqual(run.intents.slice(before.intents), ["catalog", "offers"]);
  assert.equal((await next.cleanup).disposition, "released");
  assert.equal((await run.request("offers")).status, "full");
  assert.equal(run.source("reviews")?.closed, true);
  assert.equal(run.source("offers")?.closed, false);
}
async function assertEngineClosed(run: Harness) {
  assert.equal(run.engine.ready, false);
  await assert.rejects(run.request(), /OVERLOADED/u);
}

void test("an unproven settlement closes the whole engine by default", async () => {
  const run = harness({ scope: "engine" });
  run.behave("reviews", () => ({ settled: Promise.resolve(unproven) }));
  const first = await run.request("reviews");
  assert.deepEqual(first.cells.reviews, { status: "error", code: "INVALID_RESULT" });
  assert.equal((await first.cleanup).disposition, "quarantined");
  await assertEngineClosed(run);
  assert.equal(run.source("reviews")?.closed, false);
});

void test("an acknowledged debt closes only a source that contains its failures", async () => {
  const run = harness();
  run.behave("reviews", () => ({ settled: Promise.resolve(unproven) }));
  const first = await run.request("reviews");
  assert.equal(first.status, "partial");
  assert.deepEqual(first.cells.reviews, { status: "error", code: "INVALID_RESULT" });
  assert.deepEqual(await first.cleanup, {
    requestId: "request-1",
    disposition: "released",
    cancellationDebt: 1,
    unknownRemoteOutcomes: 0,
    transportAcknowledged: true,
  });
  assert.deepEqual(run.reports.at(-1), unproven);
  await assertContained(run);
  // Elapsed time proves nothing, so the lease and the debt stay.
  run.clock.advance(3_600_000);
  await assertContained(run);
  assert.equal(run.source("reviews")?.active, 1);
  assert.equal(run.source("reviews")?.debt, 1);
});

void test("an unknown remote outcome of a strict HTTP source closes only that source", async () => {
  const run = harness({
    reviews: {
      capacityScope: "local_and_remote",
      remoteSettlement: { verified: true, maxDurationMs: 1000, guardMs: 50 },
    },
  });
  run.behave("reviews", () => ({
    settled: Promise.resolve({ state: "settled", unknownRemoteOutcomes: 1 }),
  }));
  const first = await run.request("reviews");
  assert.equal((await first.cleanup).unknownRemoteOutcomes, 1);
  assert.deepEqual(run.reports.at(-1), { state: "debt", unknownRemoteOutcomes: 1 });
  await assertContained(run);
});

void test("a source is closed for as long as its adapter reports itself unhealthy", async () => {
  let healthy = false;
  const run = harness({ reviews: { healthy: () => healthy } });
  await assertContained(run);
  assert.equal(run.source("reviews")?.debt, 0);
  healthy = true;
  assert.equal(run.source("reviews")?.closed, false);
  assert.equal((await run.request("reviews")).status, "full");
});

const uncertain: readonly (readonly [string, Parameters<typeof harness>[0], () => Behavior])[] = [
  ["an invalid settlement report", {}, () => ({ settled: Promise.resolve({ state: "unknown" }) })],
  ["a rejected settlement", {}, () => ({ settled: Promise.reject(new Error("lost")) })],
  [
    "a settlement of another resource",
    {},
    () => ({
      acquire: { connection: 1 },
      settled: Promise.resolve({ ...settled, resourceIdentity: { connection: 2 } }),
    }),
  ],
  [
    "a debt of another resource",
    {},
    () => ({
      acquire: { connection: 1 },
      settled: Promise.resolve({ ...unproven, resourceIdentity: { connection: 2 } }),
    }),
  ],
  [
    "an unconfirmed intent",
    {
      authority: {
        async begin(context, sourceId) {
          if (sourceId === "reviews") {
            throw new Error("lost");
          }
          return { operationId: context.operationId, sourceId, generation: "component" };
        },
      },
    },
    () => ({}),
  ],
  [
    "an unacknowledged settlement",
    {
      authority: {
        async settle(receipt) {
          if (receipt.sourceId === "reviews") {
            throw new Error("lost");
          }
        },
      },
    },
    () => ({}),
  ],
  [
    "an unacknowledged debt",
    {
      authority: {
        async settle(receipt) {
          if (receipt.sourceId === "reviews") {
            throw new Error("lost");
          }
        },
      },
    },
    () => ({ settled: Promise.resolve(unproven) }),
  ],
  [
    "a reservation that cannot be released",
    {
      reviews: {
        async reserve() {
          return {
            start: () => ({
              result: Promise.resolve(null),
              settled: Promise.resolve(settled),
              cancel() {
                /* Nothing outstanding. */
              },
            }),
            release() {
              throw new Error("lost");
            },
          };
        },
      },
    },
    () => ({}),
  ],
];
for (const [name, options, behavior] of uncertain) {
  void test(`${name} closes the engine even for a containing source`, async () => {
    const run = harness(options);
    run.behave("reviews", behavior);
    const first = await run.request("reviews");
    assert.equal((await first.cleanup).disposition, "quarantined");
    assert.equal(run.source("reviews")?.debt, 1);
    assert.equal(run.engine.quarantined, 1);
    await assertEngineClosed(run);
  });
}

void test("an unhealthy authority closes the engine even for a containing source", async () => {
  let healthy = true;
  const run = harness({ authority: { healthy: () => healthy } });
  assert.equal((await run.request("reviews")).status, "full");
  healthy = false;
  await assertEngineClosed(run);
});

void test("a source that serves required work cannot contain its failures", () => {
  for (const use of [{ root: "reviews" }, { identity: "reviews" }, { authorization: "reviews" }]) {
    assert.throws(() => harness(use), /REQUIRED_SOURCE_CANNOT_CONTAIN_FAILURE/u);
    assert.doesNotThrow(() => harness({ ...use, scope: "engine" }));
  }
  const invalid = { failureScope: "process" } as unknown as Partial<SourceAdapter>;
  assert.throws(() => harness({ reviews: invalid }), /INVALID_SOURCE_REGISTRATION/u);
});

void test("more contained debts than the quarantine limit hold no execution resources", async () => {
  const run = harness({ quarantine: 1 });
  const settlement = deferred<SourceSettlement>();
  run.behave("reviews", () => ({ settled: settlement.promise }));
  const wave = Array.from({ length: 6 }, () => run.request("reviews"));
  await flush();
  assert.equal(run.source("reviews")?.active, 6);
  settlement.resolve(unproven);
  for (const result of await Promise.all(wave)) {
    const report = await result.cleanup;
    assert.equal(report.disposition, "released");
    assert.equal(report.cancellationDebt, 1);
  }
  assert.equal(run.engine.quarantined, 0);
  assert.equal(run.engine.owned, 0);
  assert.equal(run.engine.memory.used, 0);
  assert.equal(run.engine.executions.active, 0);
  assert.equal(run.source("reviews")?.active, 6);
  assert.equal(run.source("reviews")?.debt, 6);
  await assertContained(run);
});

void test("closing a source refuses its queued calls at once", async () => {
  const run = harness({ reviews: { capacity: 1 } });
  const settlement = deferred<SourceSettlement>();
  run.behave("reviews", () => ({ settled: settlement.promise }));
  const first = run.request("reviews");
  await flush();
  const second = run.request("reviews");
  await flush();
  assert.equal(run.source("reviews")?.queued, 1);
  settlement.resolve(unproven);
  assert.deepEqual((await second).cells.reviews, closedCell);
  assert.equal(run.clock.now(), 0);
  assert.equal(run.source("reviews")?.queued, 0);
  assert.deepEqual(
    run.intents.filter((id) => id === "reviews"),
    ["reviews"],
  );
  assert.equal((await (await first).cleanup).disposition, "released");
  assert.equal((await (await second).cleanup).cancellationDebt, 0);
});

void test("a call whose intent is pending when its source closes never starts", async () => {
  const intent = deferred<undefined>();
  let waiting = false;
  const run = harness({
    authority: {
      async begin(context, sourceId) {
        if (sourceId === "reviews" && waiting) {
          await intent.promise;
        }
        return { operationId: context.operationId, sourceId, generation: "component" };
      },
    },
  });
  const settlement = deferred<SourceSettlement>();
  run.behave("reviews", () => ({ settled: settlement.promise }));
  const first = run.request("reviews");
  await flush();
  waiting = true;
  const second = run.request("reviews");
  await flush();
  assert.equal(run.source("reviews")?.active, 2);
  settlement.resolve(unproven);
  await first;
  intent.resolve(undefined);
  assert.deepEqual((await second).cells.reviews, closedCell);
  assert.equal(run.starts.filter((id) => id === "reviews").length, 1);
  assert.equal((await (await second).cleanup).cancellationDebt, 0);
  // Only the unproven call keeps its lease.
  assert.equal(run.source("reviews")?.active, 1);
  assert.equal(run.source("reviews")?.debt, 1);
});

void test("a call in flight when its source closes still delivers a proven result", async () => {
  const run = harness();
  const gates = [deferred<SourceSettlement>(), deferred<SourceSettlement>()];
  let calls = 0;
  run.behave("reviews", () => ({ settled: gates[calls++]?.promise ?? Promise.resolve(settled) }));
  const wave = [run.request("reviews"), run.request("reviews")];
  await flush();
  gates[0]?.resolve(unproven);
  await flush();
  assert.equal(run.source("reviews")?.closed, true);
  gates[1]?.resolve(settled);
  const results = await Promise.all(wave);
  assert.deepEqual(results.map((result) => result.status).sort(), ["full", "partial"]);
  assert.equal(run.source("reviews")?.active, 1);
});

void test("an execution stays quarantined until its call settles, then hands the debt over", async () => {
  const run = harness();
  const settlement = deferred<SourceSettlement>();
  run.behave("reviews", () => ({ settled: settlement.promise }));
  const pending = run.request("reviews");
  await flush();
  run.clock.advance(900);
  const first = await pending;
  assert.deepEqual(first.cells.reviews, { status: "error", code: "GROUP_TIMEOUT" });
  await flush();
  run.clock.advance(referencePolicy.cleanupGraceMs);
  assert.equal((await first.cleanup).disposition, "quarantined");
  assert.equal(run.engine.quarantined, 1);
  assert.ok(run.engine.memory.used > 0);
  settlement.resolve(unproven);
  await flush();
  assert.equal(run.engine.quarantined, 0);
  assert.equal(run.engine.memory.used, 0);
  assert.equal(run.engine.owned, 0);
  await assertContained(run);
});

void test("a contained debt does not release an execution that also holds an engine debt", async () => {
  const run = harness();
  run.behave("reviews", () => ({ settled: Promise.resolve(unproven) }));
  run.behave("offers", () => ({ settled: Promise.resolve(unproven) }));
  const first = await run.request("reviews", "offers");
  const report = await first.cleanup;
  assert.equal(report.disposition, "quarantined");
  assert.equal(report.cancellationDebt, 2);
  assert.ok(run.engine.memory.used > 0);
  assert.equal(run.engine.quarantined, 1);
  await assertEngineClosed(run);
});

void test("a client that leaves during an unprovable optional call closes only its source", async () => {
  const run = harness();
  const settlement = deferred<SourceSettlement>();
  run.behave("reviews", () => ({ settled: settlement.promise }));
  const abandoned = run.engine.execute({
    requestId: "abandoned",
    async readRequest() {
      return { protocolVersion: 1, query: contract.id, input: {}, defer: ["reviews"] };
    },
  });
  await flush();
  assert.equal(run.source("reviews")?.active, 1);
  abandoned.cancel("client_disconnected");
  abandoned.transportClosed();
  await flush();
  assert.equal(run.engine.owned, 1);
  settlement.resolve(unproven);
  assert.equal((await abandoned.cleanupDone).disposition, "released");
  assert.equal(run.engine.owned, 0);
  assert.equal(run.engine.memory.used, 0);
  await assertContained(run);
});

void test("every packaged source and the host policy forward the failure scope", () => {
  const clock = new ManualClock();
  const authority: OperationAuthority = {
    healthy: () => true,
    begin: () => Promise.reject(new Error("unused")),
    acquired: () => Promise.reject(new Error("unused")),
    settle: () => Promise.reject(new Error("unused")),
  };
  const common = {
    id: "reviews",
    host: "localhost",
    port: 1,
    ca: "unit-certificate".repeat(8),
    capacity: 1,
    rootReserve: 0,
    maxQueuedTasks: 0,
    maxDurationMs: 1000,
  };
  const credentials = { password: randomUUID(), tenantId: "t" };
  const { host, port, ...endpoint } = common;
  interface Scope {
    readonly failureScope?: "engine" | "source";
  }
  const sources: Readonly<Record<SourceAdapter["kind"], (scope: Scope) => SourceAdapter>> = {
    postgres: (scope) =>
      new PostgresSource(
        {
          ...common,
          ...scope,
          serverId: randomUUID(),
          database: "data",
          user: "reader",
          password: randomUUID(),
          servername: "localhost",
          expectedMajor: 17,
          rlsRelations: ["data.rows"],
          generation: randomUUID(),
          cleanupMs: 1000,
        },
        [],
        new PhysicalOperations(authority, clock, "scope"),
      ),
    mysql: (scope) =>
      new MysqlSource(
        {
          ...common,
          ...scope,
          serverId: randomUUID(),
          cleanupMs: 1000,
          tenants: [{ ...credentials, user: "reader", database: "data" }],
        },
        [],
      ),
    mongodb: (scope) =>
      new MongodbSource(
        {
          ...endpoint,
          ...scope,
          hosts: ["db.example"],
          cleanupMs: 1000,
          tenants: [{ ...credentials, user: "reader", database: "data" }],
        },
        [],
      ),
    redis: (scope) =>
      new RedisSource(
        {
          ...common,
          ...scope,
          host: "127.0.0.1",
          servername: "localhost",
          tenants: [{ ...credentials, namespace: "t", username: "reader" }],
        },
        [{ id: "stock", command: "GET", key: "stock" }],
      ),
    http: (scope) =>
      new HttpSource(
        {
          ...endpoint,
          ...scope,
          generation: randomUUID(),
          endpoint: `https://${host}:${port}`,
          token: randomUUID(),
          maxBodyBytes: 65536,
          capacityScope: "local_io",
        },
        clock,
      ),
    grpc: (scope) =>
      new GrpcSource({ ...endpoint, ...scope, endpoint: `https://${host}:${port}` }, []),
  };
  for (const [kind, create] of Object.entries(sources)) {
    assert.equal(create({}).failureScope, "engine", kind);
    const contained = create({ failureScope: "source" });
    assert.equal(contained.failureScope, "source", kind);
    assert.equal(optionalSourcePolicy(contained, () => true).failureScope, "source", kind);
  }
});

void test("a refused call of a closed source is reported as physical debt", () => {
  assert.deepEqual(telemetryFailure(new TaskFailure("SOURCE_CLOSED")), {
    outcome: "rejected",
    reason: "physical_debt",
  });
});
