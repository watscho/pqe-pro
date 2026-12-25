import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { FairAdmission, MemoryBudget } from "../src/execution/application/admission.ts";
import { BoundedEventChannel } from "../src/execution/application/bounded-event-channel.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { TaskFailure } from "../src/execution/application/task-boundary.ts";
import {
  defineContract,
  defineQuery,
  QueryRegistry,
} from "../src/execution/application/query-definition.ts";
import {
  engineLimitsSchema,
  GenericQueryEngine,
  referenceEngineLimits,
  type EngineLimits,
  type ExecutionHandle,
} from "../src/execution/application/generic-engine.ts";
import type {
  OperationAuthority,
  SourceAdapter,
  SourceSettlement,
} from "../src/execution/application/generic-contracts.ts";
import {
  exactIds,
  patchByteBudget,
  referencePolicy,
  type LoaderResult,
} from "../src/execution/domain/query-model.ts";
import {
  ProgressiveReducer,
  summarize,
  type ProgressiveEvent,
} from "../src/protocol/progressive.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { publicProblem } from "../src/execution/presentation/node/problem.ts";
import { executeSsr } from "../src/execution/application/ssr.ts";
import {
  executionMemoryAllowance,
  preparationMemoryAllowance,
} from "../src/execution/application/memory-plan.ts";

const valueSchema = z.strictObject({ count: z.number().int().nonnegative() });
const baseSchema = z.strictObject({ id: z.string(), title: z.string() });
const contract = defineContract({
  id: "work.list.v1",
  input: z.strictObject({ size: z.number().int().min(1).max(50) }),
  base: baseSchema,
  groups: { activity: valueSchema, labels: valueSchema, owners: valueSchema, audit: valueSchema },
});
const resultSchema = z.strictObject({
  items: z.array(baseSchema),
  pageInfo: z.strictObject({ endCursor: z.null(), hasNextPage: z.literal(false) }),
});
const sourceInput = z.strictObject({
  kind: z.enum(["root", "activity", "labels", "owners", "audit"]),
  ids: z.array(z.string()).optional(),
});
const batchSchema = z.array(
  z.strictObject({
    id: z.string(),
    result: z.union([
      z.strictObject({ status: z.literal("ready"), value: valueSchema }),
      z.strictObject({ status: z.literal("unavailable"), reason: z.literal("not_found") }),
    ]),
  }),
);
function query(earlyExit?: "all" | "race", registered = contract) {
  const group = (name: "activity" | "labels" | "owners" | "audit") => ({
    source: "data",
    timeoutMs: 900,
    maxBatchSize: 50,
    maxBusinessCalls: 1 as const,
    async load(
      args: { readonly ids: readonly string[] },
      context: {
        call<T>(source: string, input: unknown, schema: { parse(value: unknown): T }): Promise<T>;
      },
    ) {
      return await context.call("data", { kind: name, ids: args.ids }, batchSchema);
    },
  });
  return defineQuery({
    enrichment: true,
    contract: registered,
    policy: referencePolicy,
    identityContext: z.strictObject({ actor: z.string() }),
    authorizationOutput: z.strictObject({ board: z.string() }),
    authorizationSources: [],
    authorizationMaxBusinessCalls: 0,
    async authorize(_request, context) {
      assert.equal(context.identity.tenantId, "tenant-a");
      return { board: "board-a" };
    },
    pageSize: (input) => input.size,
    root: {
      source: "data",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(input, context) {
        const result = context.call("data", { kind: "root" }, resultSchema);
        if (earlyExit && input.size === 2) {
          if (earlyExit === "race") {
            return await Promise.race([
              result,
              Promise.resolve({
                items: [],
                pageInfo: { endCursor: null, hasNextPage: false as const },
              }),
            ]);
          }
          const [page] = await Promise.all([
            result,
            Promise.reject(new Error("VALIDATION_FAILED")),
          ]);
          return page;
        }
        return await result;
      },
    },
    groups: {
      activity: group("activity"),
      labels: group("labels"),
      owners: group("owners"),
      audit: group("audit"),
    },
  });
}
const settled: SourceSettlement = { state: "settled", unknownRemoteOutcomes: 0 };
function harness(
  options: {
    readonly earlyExit?: "all" | "race";
    readonly settlement?: Promise<SourceSettlement>;
    readonly acknowledgeSettlement?: () => Promise<void>;
    readonly group?: Promise<unknown>;
    readonly encodePatchAt?: number;
    readonly encodedSize?: (event: ProgressiveEvent) => number | undefined;
    readonly root?: Promise<unknown>;
    readonly memoryBytes?: number;
    readonly limits?: Partial<EngineLimits>;
  } = {},
) {
  const clock = new ManualClock();
  const calls: string[] = [];
  const intents: string[] = [];
  const releases: string[] = [];
  let identityCalls = 0;
  const source: SourceAdapter = {
    id: "data",
    kind: "postgres",
    capacityScope: "local_and_remote",
    capacity: options.earlyExit ? 1 : 6,
    rootReserve: options.earlyExit ? 0 : 2,
    maxQueuedTasks: 16,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    start(raw, context) {
      const input = sourceInput.parse(raw);
      calls.push(input.kind);
      const value =
        input.kind === "root"
          ? (options.root ??
            Promise.resolve({
              items: [{ id: "work:A-01", title: "A" }],
              pageInfo: { endCursor: null, hasNextPage: false },
            }))
          : (options.group ??
            Promise.resolve(
              (input.ids ?? []).map((id) => ({
                id,
                result: { status: "ready", value: { count: 2 } },
              })),
            ));
      return {
        result: value,
        settled:
          options.settlement ??
          value.then(
            () => settled,
            () => settled,
          ),
        cancel() {
          assert.equal(context.signal.aborted, true);
        },
      };
    },
  };
  const authority: OperationAuthority = {
    healthy: () => true,
    async acquired() {
      /* Native adapters bind their resource before business dispatch. */
    },
    async begin(context, sourceId) {
      intents.push(context.operationId);
      return { operationId: context.operationId, sourceId, generation: "generation-1" };
    },
    async settle(receipt) {
      if (options.acknowledgeSettlement) {
        await options.acknowledgeSettlement();
      }
      releases.push(receipt.operationId);
    },
  };
  const engine = new GenericQueryEngine({
    encoder: {
      encode(event) {
        const bytes = ndjsonEncoder().encode(event);
        if (event.type === "patch" && options.encodePatchAt !== undefined) {
          clock.value = options.encodePatchAt;
        }
        const size = options.encodedSize?.(event);
        if (size !== undefined) {
          // Leading JSON whitespace changes only the wire size, including the final LF.
          const padded = new Uint8Array(size).fill(0x20);
          padded.set(bytes, size - bytes.byteLength);
          return padded;
        }
        return bytes;
      },
    },
    registry: new QueryRegistry([query(options.earlyExit)]),
    clock,
    sources: [source],
    authority,
    identity: {
      sources: [],
      maxBusinessCalls: 0,
      async resolve() {
        identityCalls++;
        return {
          tenantId: "tenant-a",
          principalId: "actor-a",
          authScopeVersion: "v1",
          context: { actor: "actor-a" },
        };
      },
    },
    telemetry: {
      emit() {
        /* Captured ownership is asserted independently below. */
      },
    },
    limits: {
      ...referenceEngineLimits,
      preparations: 2,
      executions: 2,
      executionQueue: 2,
      memoryBytes: options.memoryBytes ?? referenceEngineLimits.memoryBytes,
      ...options.limits,
    },
  });
  const execute = (groups: readonly string[] = []) =>
    engine.execute({
      requestId: `r-${intents.length}`,
      async readRequest() {
        return { protocolVersion: 1, query: contract.id, input: { size: 1 }, defer: groups };
      },
    });
  return { engine, clock, calls, intents, releases, execute, identityCalls: () => identityCalls };
}
async function collect(handle: ExecutionHandle) {
  const events = [];
  for await (const row of handle.events) {
    events.push(row.event);
  }
  handle.transportClosed();
  return events;
}

void test("generic execution supports root only and four independently terminal groups", async () => {
  for (const count of [0, 1, 2, 3, 4]) {
    const run = harness();
    const handle = run.execute(Object.keys(contract.groups).slice(0, count));
    const events = await collect(handle);
    assert.deepEqual(
      events.map((event) => event.seq),
      Array.from({ length: count + 2 }, (_, index) => index),
    );
    assert.equal(events[0]?.type, "initial");
    assert.equal(events.at(-1)?.type, "complete");
    assert.equal((await handle.finished).status, "full");
    assert.equal((await handle.cleanupDone).disposition, "released");
    assert.equal(run.calls.length, count + 1);
    assert.equal(run.intents.length, count + 1);
    assert.equal(run.releases.length, count + 1);
    assert.equal(run.engine.memory.used, 0);
    assert.equal(run.engine.owned, 0);
  }
});
void test("an oversized root item and an oversized encoded initial fail before publication", async () => {
  const tooLarge = {
    items: [{ id: "work:A-01", title: "x".repeat(contract.limits.maxBaseItemBytes + 1) }],
    pageInfo: { endCursor: null, hasNextPage: false },
  };
  for (const [run, internal, external] of [
    [harness({ root: Promise.resolve(tooLarge) }), "INVALID_ROOT_RESULT", "INVALID_ROOT_RESULT"],
    [
      harness({ encodedSize: () => contract.limits.maxEventBytes + 1 }),
      "RESPONSE_LIMIT",
      "INTERNAL_ERROR",
    ],
  ] as const) {
    const handle = run.execute(["activity"]);
    try {
      await assert.rejects(handle.events[Symbol.asyncIterator]().next(), (error: unknown) => {
        assert.ok(error instanceof Error && "code" in error);
        assert.equal(error.code, internal);
        const problem = publicProblem(error, "r-0");
        assert.equal(problem.status, 500);
        assert.equal(problem.code, external);
        return true;
      });
    } finally {
      handle.transportClosed();
    }
    assert.equal((await handle.finished).status, "preinitial_failed");
    assert.deepEqual(run.calls, ["root"]);
    assert.equal((await handle.cleanupDone).disposition, "released");
    assert.equal(run.engine.memory.used, 0);
  }
});

void test("a refused patch reservation resolves RESPONSE_LIMIT without starting the group", async (t) => {
  // Registered patch sizes normally fit. Inject the channel refusal before optional I/O.
  t.mock.method(
    BoundedEventChannel.prototype,
    "reserve",
    () => Promise.reject(new TaskFailure("RESPONSE_LIMIT")),
    { times: 1 },
  );
  const run = harness();
  const handle = run.execute(["activity"]);
  const events = await collect(handle);
  assert.deepEqual(run.calls, ["root"]);
  assert.deepEqual(
    events.map((event) => [event.type, event.seq]),
    [
      ["initial", 0],
      ["complete", 1],
    ],
  );
  const complete = events[1];
  assert.ok(complete?.type === "complete");
  assert.equal(complete.status, "partial");
  assert.equal(complete.reason, "finished");
  assert.deepEqual(complete.pendingResolution, [
    { group: "activity", result: { status: "error", code: "RESPONSE_LIMIT" } },
  ]);
  assert.equal(complete.summary.error, 1);
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(run.engine.memory.used, 0);
});

void test("a source RESPONSE_LIMIT after reservation produces an error patch and partial completion", async () => {
  const group = deferred<unknown>();
  const run = harness({ group: group.promise });
  const handle = run.execute(["activity"]);
  const reader = collect(handle);
  await flush();
  group.reject(new SourceFailure("invalid_response", "RESPONSE_LIMIT"));
  const events = await reader;
  assert.deepEqual(run.calls, ["root", "activity"]);
  assert.deepEqual(
    events.map((event) => event.seq),
    [0, 1, 2],
  );
  const patch = events[1];
  assert.ok(patch?.type === "patch");
  assert.equal(patch.group, "activity");
  assert.deepEqual(patch.items, [
    { id: "work:A-01", result: { status: "error", code: "RESPONSE_LIMIT" } },
  ]);
  const complete = events[2];
  assert.ok(complete?.type === "complete");
  assert.equal(complete.status, "partial");
  assert.equal(complete.reason, "finished");
  assert.deepEqual(complete.pendingResolution, []);
  assert.equal(complete.summary.error, 1);
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(run.engine.memory.used, 0);
});

for (const [excess, title] of [
  [0, "a second patch exactly at its byte reservation completes the page"],
  [1, "one excess byte in the second patch fails the execution and preserves the first patch"],
] as const) {
  void test(title, async () => {
    const groups = ["activity", "labels"];
    const bytes = patchByteBudget(contract.limits, 1) + excess;
    assert.ok(bytes < contract.limits.maxEventBytes);
    const run = harness({
      encodedSize: (event) => (event.type === "patch" && event.seq === 2 ? bytes : undefined),
    });
    const handle = run.execute(groups);
    const events = await collect(handle);
    const first = events[1];
    assert.ok(first?.type === "patch");
    assert.deepEqual(first.items[0]?.result, { status: "ready", value: { count: 2 } });
    const complete = events.at(-1);
    assert.ok(complete?.type === "complete");
    assert.deepEqual(
      events.map((event) => event.seq),
      excess ? [0, 1, 2] : [0, 1, 2, 3],
    );
    assert.equal(complete.status, excess ? "failed" : "full");
    assert.equal(complete.reason, excess ? "internal_error" : "finished");
    const remaining = groups.find((group) => group !== first.group);
    assert.deepEqual(
      complete.pendingResolution,
      excess ? [{ group: remaining, result: { status: "error", code: "INTERNAL_ERROR" } }] : [],
    );
    assert.deepEqual(complete.summary, {
      entities: 1,
      requestedCells: 2,
      ready: 2 - excess,
      unavailable: 0,
      error: excess,
      skipped: 0,
    });
    assert.equal((await handle.finished).status, complete.status);
    assert.equal((await handle.cleanupDone).disposition, "released");
    assert.equal(run.releases.length, 3);
    assert.equal(run.engine.owned, 0);
    assert.equal(run.engine.memory.used, 0);
  });
}

void test("initial remains visible while optional groups are blocked", async () => {
  const gate = deferred<unknown>();
  const run = harness({ group: gate.promise });
  const handle = run.execute(["activity"]);
  const iterator = handle.events[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.event.type, "initial");
  assert.deepEqual(run.calls, ["root"]);
  await flush();
  assert.deepEqual(run.calls, ["root", "activity"]);
  gate.resolve([{ id: "work:A-01", result: { status: "ready", value: { count: 4 } } }]);
  assert.equal((await iterator.next()).value?.event.type, "patch");
  assert.equal((await iterator.next()).value?.event.type, "complete");
  await iterator.next();
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
});
void test("settlement precedes publication and a logical timeout cannot release physical capacity", async () => {
  const physical = deferred<SourceSettlement>();
  const run = harness({ settlement: physical.promise });
  const handle = run.execute();
  const reader = collect(handle);
  // The root deadline passes before the total deadline: the root's own timeout (§9.4).
  const rejected = assert.rejects(reader, /ROOT_TIMEOUT/u);
  await flush();
  run.clock.advance(700);
  await rejected;
  handle.transportClosed();
  assert.equal((await handle.finished).status, "preinitial_failed");
  assert.equal(run.engine.sources.snapshot()[0]?.active, 1);
  assert.equal(run.releases.length, 0);
  run.clock.advance(1000);
  await flush();
  assert.equal((await handle.cleanupDone).disposition, "quarantined");
  assert.equal(run.engine.executions.active, 1);
  physical.resolve(settled);
  await flush();
  assert.equal(run.engine.sources.snapshot()[0]?.active, 0);
  assert.equal(run.engine.memory.used, 0);
  assert.equal(run.engine.quarantined, 0);
});
for (const outcome of ["confirmed", "uncertain"] as const) {
  void test(`root timeout retains capacity pending settlement acknowledgement (${outcome})`, async () => {
    const acknowledgement = deferred<undefined>();
    let attempts = 0;
    const run = harness({
      acknowledgeSettlement() {
        attempts++;
        return acknowledgement.promise;
      },
    });
    const handle = run.execute();
    const rejected = assert.rejects(collect(handle), /ROOT_TIMEOUT/u);
    await flush();
    assert.equal(attempts, 1);
    run.clock.advance(700);
    await rejected;
    handle.transportClosed();
    assert.equal((await handle.finished).initialAccepted, false);
    run.clock.advance(referencePolicy.cleanupGraceMs);
    const cleanup = await handle.cleanupDone;
    assert.equal(cleanup.disposition, "quarantined");
    assert.equal(cleanup.cancellationDebt, 1);
    assert.equal(run.engine.sources.snapshot()[0]?.active, 1);
    assert.equal(run.engine.executions.active, 1);
    const retained = run.engine.memory.used;
    assert.ok(retained > 0);

    if (outcome === "confirmed") {
      acknowledgement.resolve(undefined);
    } else {
      acknowledgement.reject(new Error("SETTLEMENT_UNCONFIRMED"));
    }
    await flush();
    run.clock.advance(referencePolicy.cleanupGraceMs);
    await flush();
    assert.equal(attempts, 1);
    const debt = outcome === "confirmed" ? 0 : 1;
    const source = run.engine.sources.snapshot()[0];
    assert.equal(source?.active, debt);
    assert.equal(source?.debt, debt);
    assert.equal(run.engine.executions.active, debt);
    assert.equal(run.engine.quarantined, debt);
    assert.equal(run.engine.owned, debt);
    assert.equal(run.engine.memory.used, debt ? retained : 0);
    assert.equal(run.engine.ready, outcome === "confirmed");
  });
}
void test("missing transport acknowledgement retains bounded ownership and acknowledgement is idempotent", async () => {
  const run = harness();
  const handle = run.execute();
  for await (const row of handle.events) {
    assert.ok(row.bytes.byteLength);
  }
  await handle.finished;
  run.clock.advance(1000);
  await flush();
  assert.equal((await handle.cleanupDone).transportAcknowledged, false);
  assert.equal((await handle.cleanupDone).cancellationDebt, 0);
  assert.equal(run.engine.owned, 1);
  assert.equal(run.engine.quarantined, 1);
  handle.transportClosed();
  handle.transportClosed();
  await flush();
  assert.equal(run.engine.owned, 0);
  assert.equal(run.engine.memory.used, 0);
  assert.equal(run.engine.quarantined, 0);
});
void test("early iterator return cancels unfinished groups and observes the original promise", async () => {
  const group = deferred<unknown>();
  const run = harness({ group: group.promise });
  const handle = run.execute(["activity"]);
  const iterator = handle.events[Symbol.asyncIterator]();
  await iterator.next();
  await flush();
  await iterator.return?.();
  handle.transportClosed();
  assert.equal((await handle.finished).status, "cancelled");
  assert.equal(run.engine.sources.snapshot()[0]?.active, 1);
  group.resolve([{ id: "work:A-01", result: { status: "ready", value: { count: 9 } } }]);
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(run.engine.memory.used, 0);
});
void test("invalid batches are atomic and resolve as a terminal error without hiding duplicate IDs", async () => {
  const duplicate = [
    { id: "work:A-01", result: { status: "ready", value: { count: 1 } } },
    { id: "work:A-01", result: { status: "ready", value: { count: 2 } } },
  ];
  const run = harness({ group: Promise.resolve(duplicate) });
  const handle = run.execute(["activity"]);
  const events = await collect(handle);
  const patch = events.find((event) => event.type === "patch");
  assert.equal(patch?.items.length, 1);
  assert.deepEqual(patch?.items[0]?.result, { status: "error", code: "INVALID_RESULT" });
  assert.equal((await handle.finished).status, "partial");
  await handle.cleanupDone;
  assert.throws(() => exactIds(duplicate, ["work:A-01"]), /INVALID_BATCH_IDS/u);
});
void test("source debt is charged and readiness fails closed", async () => {
  const run = harness({ settlement: Promise.resolve({ state: "debt", unknownRemoteOutcomes: 0 }) });
  const handle = run.execute();
  await assert.rejects(collect(handle), /SOURCE_DEBT/u);
  handle.transportClosed();
  const report = await handle.cleanupDone;
  assert.equal(report.cancellationDebt, 1);
  assert.equal(run.engine.ready, false);
  assert.equal(run.engine.sources.snapshot()[0]?.active, 1);
  assert.throws(() => run.execute(), /OVERLOADED/u);
});
void test("preparation admission happens before envelope and identity I/O", async () => {
  const blocked = deferred<unknown>();
  const run = harness();
  let reads = 0;
  const input = (id: string) => ({
    requestId: id,
    async readRequest() {
      reads++;
      return await blocked.promise;
    },
  });
  const first = run.engine.execute(input("one"));
  const second = run.engine.execute(input("two"));
  const rejected = run.engine.execute(input("three"));
  await flush();
  assert.equal(reads, 2);
  assert.equal((await rejected.finished).status, "preinitial_failed");
  rejected.transportClosed();
  first.cancel("consumer_closed");
  second.cancel("consumer_closed");
  first.transportClosed();
  second.transportClosed();
  blocked.resolve(null);
  await Promise.all([first.cleanupDone, second.cleanupDone, rejected.cleanupDone]);
  assert.equal(run.engine.memory.used, 0);
});
void test("admission preserves reserved root capacity and expires queued tasks before granting", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(2, 8, 1, clock);
  const signal = new AbortController().signal;
  const optional = await gate.acquire({ tenant: "a", root: false, deadline: 100, signal });
  const blocked = gate.acquire({ tenant: "b", root: false, deadline: 5, signal });
  const rejected = assert.rejects(blocked, /DEADLINE_EXCEEDED/u);
  const root = await gate.acquire({ tenant: "a", root: true, deadline: 100, signal });
  assert.equal(gate.active, 2);
  clock.advance(5);
  await rejected;
  optional.release();
  root.release();
  assert.equal(gate.active, 0);
  assert.equal(gate.queued, 0);
});
void test("tenant round robin chooses EDF within each tenant", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(1, 8, 0, clock);
  const signal = new AbortController().signal;
  let lease = await gate.acquire({ tenant: "seed", root: true, deadline: 100, signal });
  const order: string[] = [];
  const requests = [
    ["a", 90, "a-late"],
    ["a", 20, "a-early"],
    ["b", 50, "b"],
  ] as const;
  const pending = requests.map(([tenant, deadline, label]) =>
    gate.acquire({ tenant, root: true, deadline, signal }).then((value) => {
      order.push(label);
      lease = value;
    }),
  );
  lease.release();
  await flush();
  lease.release();
  await flush();
  lease.release();
  await flush();
  lease.release();
  await Promise.all(pending);
  assert.deepEqual(order, ["a-early", "b", "a-late"]);
  assert.equal(gate.active, 0);
});
void test("memory transfer is atomic and release is idempotent", () => {
  const budget = new MemoryBudget(100);
  const first = budget.reserve(40);
  const second = budget.reserve(30);
  assert.ok(first);
  assert.ok(second);
  assert.equal(first.transfer(80), false);
  assert.equal(first.bytes, 40);
  assert.equal(budget.used, 70);
  assert.equal(first.transfer(60), true);
  assert.equal(budget.used, 90);
  assert.equal(budget.reserve(11), undefined);
  const pressure = budget.snapshot();
  assert.deepEqual(pressure, {
    capacityBytes: 100,
    usedBytes: 90,
    peakBytes: 90,
    reserveRejections: 1,
    transferRejections: 1,
  });
  assert.ok(Object.isFrozen(pressure));
  first.release();
  first.release();
  second.release();
  assert.equal(budget.used, 0);
  assert.deepEqual(budget.snapshot(), { ...pressure, usedBytes: 0 });
});

const largest = { query: contract.id, pageSize: 50, defer: Object.keys(contract.groups) };

void test("the planned ceiling matches successive reservations across all page, group, mode and copy counts", () => {
  for (let copies = 1; copies <= 8; copies++) {
    const { engine } = harness({
      limits: { ...referenceEngineLimits, materializationOverheadFactor: copies },
    });
    for (const deliveryMode of ["stream", "aggregate"] as const) {
      for (let groups = 0; groups <= largest.defer.length; groups++) {
        const defer = largest.defer.slice(0, groups);
        for (let pageSize = 1; pageSize <= largest.pageSize; pageSize++) {
          const plan = engine.memoryPlan({ query: contract.id, pageSize, deliveryMode, defer });
          const leases = [];
          while (leases.length < engine.limits.executions) {
            const lease = engine.memory.reserve(plan.envelopeBytes);
            if (!lease) {
              break;
            }
            if (!lease.transfer(plan.authorizationBytes) || !lease.transfer(plan.executionBytes)) {
              lease.release();
              break;
            }
            leases.push(lease);
          }
          for (const lease of leases) {
            lease.release();
          }
          assert.equal(engine.memory.used, 0);
          assert.equal(leases.length, plan.maxExecutions);
        }
      }
    }
  }
});

for (const phase of ["envelope", "authorization"] as const) {
  void test(`preparation stops at the planned ${phase} ceiling before further I/O`, async () => {
    const run = harness({ limits: referenceEngineLimits });
    const plan = run.engine.memoryPlan({ query: contract.id, pageSize: 1 });
    const envelope = phase === "envelope";
    const count = envelope ? plan.maxEnvelopes : plan.maxAuthorizations;
    let reads = 0;
    let identities = 0;
    const start = (requestId: string, wait: Promise<void>) =>
      run.engine.execute({
        requestId,
        async readRequest() {
          reads++;
          if (envelope) {
            await wait;
          }
          return { protocolVersion: 1, query: contract.id, input: { size: 1 } };
        },
        async readIdentity() {
          identities++;
          await wait;
          return null;
        },
      });
    const held = Array.from({ length: count }, (_, i) => {
      const gate = deferred<undefined>();
      return { gate, handle: start(`preparing-${i}`, gate.promise) };
    });
    try {
      await flush();
      const reserved = count * (envelope ? plan.envelopeBytes : plan.authorizationBytes);
      assert.equal(run.engine.memory.used, reserved);
      assert.equal(run.engine.preparations.active, count);
      const excess = start("excess", Promise.resolve());
      await assert.rejects(collect(excess), /OVERLOADED/u);
      excess.transportClosed();
      assert.equal((await excess.cleanupDone).disposition, "released");
      assert.equal(reads, envelope ? count : count + 1);
      assert.equal(identities, envelope ? 0 : count);
      assert.equal(run.identityCalls(), 0);
      assert.equal(run.engine.memory.used, reserved);
      assert.equal(run.engine.memory.snapshot().transferRejections, envelope ? 0 : 1);
    } finally {
      // Admit one at a time so simultaneous growth does not compete with the held cohort.
      for (const { gate, handle } of held) {
        gate.resolve(undefined);
        await collect(handle);
        assert.equal((await handle.cleanupDone).disposition, "released");
      }
    }
    assert.equal(run.engine.memory.used, 0);
    assert.equal(run.engine.owned, 0);
  });
}

void test("memory planning uses the registered query without taking leases or running host code", () => {
  const run = harness({ limits: referenceEngineLimits });
  const before = run.engine.memory.snapshot();
  const plan = run.engine.memoryPlan(largest);
  assert.ok(Object.isFrozen(plan));
  assert.deepEqual(plan, {
    envelopeBytes: 1_310_720,
    authorizationBytes: 5_242_880,
    executionBytes: 21_627_904,
    peakBytes: 21_627_904,
    maxEnvelopes: 32,
    maxAuthorizations: 25,
    maxExecutions: 6,
  });
  assert.deepEqual(run.engine.memoryPlan({ ...largest, deliveryMode: "aggregate" }), {
    ...plan,
    executionBytes: 22_676_480,
    peakBytes: 22_676_480,
    maxExecutions: 5,
  });
  assert.equal(run.engine.memoryPlan({ ...largest, defer: [] }).maxExecutions, 21);
  assert.equal(run.engine.memoryPlan({ ...largest, pageSize: 18 }).maxExecutions, 14);
  for (const invalid of [
    { pageSize: 0 },
    { pageSize: 1.5 },
    { pageSize: 51 },
    { defer: ["missing"] },
    { defer: ["activity", "activity"] },
    { query: "missing" },
    { extra: true },
  ]) {
    assert.throws(() => run.engine.memoryPlan({ ...largest, ...invalid }));
  }
  assert.equal(run.engine.owned, 0);
  assert.equal(run.identityCalls(), 0);
  assert.deepEqual(run.calls, []);
  assert.deepEqual(run.engine.memory.snapshot(), before);
});

void test("memory planning accounts for a larger authorization phase and configured engine limits", () => {
  const small = { query: contract.id, pageSize: 1 };
  const run = harness({ limits: referenceEngineLimits });
  const plan = run.engine.memoryPlan(small);
  assert.equal(plan.executionBytes, 2_632_192);
  assert.equal(plan.peakBytes, 5_242_880);
  assert.equal(plan.maxExecutions, 49);
  const capacity = plan.authorizationBytes + plan.executionBytes;
  for (const [bytes, expected] of [
    [plan.authorizationBytes - 1, 0],
    [plan.authorizationBytes, 1],
    [capacity - 1, 1],
    [capacity, 2],
  ] as const) {
    assert.equal(harness({ memoryBytes: bytes }).engine.memoryPlan(small).maxExecutions, expected);
  }
  const custom = harness({ limits: { materializationOverheadFactor: 1, executions: 1 } });
  assert.deepEqual(custom.engine.memoryPlan(largest), {
    envelopeBytes: 655_360,
    authorizationBytes: 2_621_440,
    executionBytes: 10_961_408,
    peakBytes: 10_961_408,
    maxEnvelopes: 2,
    maxAuthorizations: 2,
    maxExecutions: 1,
  });
});

void test("memory planning uses a query's own page and materialization limits", async () => {
  const { engine } = harness();
  const compact = defineContract({
    ...contract,
    limits: { ...contract.limits, maxPageSize: 10, maxMaterializedBytes: 131_072 },
  });
  const local = new GenericQueryEngine({
    ...engine.options,
    registry: new QueryRegistry([query(undefined, compact)]),
  });
  assert.throws(() => local.memoryPlan({ ...largest, pageSize: 11 }), /INVALID_MEMORY_PLAN/u);
  const plan = local.memoryPlan({ ...largest, pageSize: 10 });
  assert.equal(plan.executionBytes, 4_797_440);
  const handle = local.execute({
    requestId: "compact",
    async readRequest() {
      return { protocolVersion: 1, query: compact.id, input: { size: 10 }, defer: largest.defer };
    },
  });
  assert.equal((await handle.finished).status, "full");
  assert.equal(local.memory.used, plan.executionBytes);
  assert.equal(local.memory.snapshot().peakBytes, plan.authorizationBytes);
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(local.memory.used, 0);
});

/** An engine whose only query declares its own byte limits per base item and per group value. */
function declaring(maxBaseItemBytes: number, maxGroupValueBytes: number) {
  const declared = defineContract({
    ...contract,
    limits: { ...contract.limits, maxBaseItemBytes, maxGroupValueBytes },
  });
  const { engine } = harness({ limits: { ...referenceEngineLimits } });
  return new GenericQueryEngine({
    ...engine.options,
    registry: new QueryRegistry([query(undefined, declared)]),
  });
}

void test("memory planning charges each value by its declared byte limit", () => {
  for (const [base, group, pageSize, stream, streams, aggregate, aggregates] of [
    [1024, 768, 50, 21_627_904, 6, 22_676_480, 5],
    [512, 256, 50, 14_818_304, 9, 15_866_880, 8],
    [256, 128, 50, 9_173_504, 14, 10_222_080, 13],
    [1024, 768, 18, 9_421_824, 14, 10_470_400, 12],
    [256, 128, 18, 4_938_240, 27, 5_986_816, 22],
  ] as const) {
    const engine = declaring(base, group);
    const plan = engine.memoryPlan({ ...largest, pageSize });
    assert.equal(plan.executionBytes, stream);
    assert.equal(plan.maxExecutions, streams);
    const whole = engine.memoryPlan({ ...largest, pageSize, deliveryMode: "aggregate" });
    assert.equal(whole.executionBytes, aggregate);
    assert.equal(whole.maxExecutions, aggregates);
  }
});

void test("the charge grows with the declared bytes and never exceeds the full value profile", () => {
  const charge = (base: number, group: number) =>
    declaring(base, group).memoryPlan(largest).executionBytes;
  const full = charge(1024, 768);
  let previous = 0;
  for (const bytes of [1, 2, 5, 32, 64, 127, 128, 256, 509, 510, 511, 512, 640, 768]) {
    const current = charge(bytes, bytes);
    assert.ok(current >= previous && current <= full);
    assert.ok(charge(bytes, 768) <= full && charge(1024, bytes) <= full);
    previous = current;
  }
  // 511 bytes can already hold 256 nodes and 64 keys, so larger limits add nothing.
  assert.equal(charge(511, 511), full);
  assert.ok(charge(509, 509) < full);
});

void test("admission holds as many requests with small declared values as planned", async () => {
  const engine = declaring(256, 128);
  const plan = engine.memoryPlan(largest);
  const start = (requestId: string) =>
    engine.execute({
      requestId,
      async readRequest() {
        return {
          protocolVersion: 1,
          query: contract.id,
          input: { size: largest.pageSize },
          defer: largest.defer,
        };
      },
    });
  const held: ExecutionHandle[] = [];
  for (let i = 0; i < plan.maxExecutions; i++) {
    const handle = start(`declared-${i}`);
    held.push(handle);
    assert.equal((await handle.finished).status, "full");
    assert.equal(engine.memory.used, held.length * plan.executionBytes);
  }
  assert.equal(held.length, 14);
  const excess = start("declared-excess");
  await assert.rejects(collect(excess), /OVERLOADED/u);
  for (const handle of [...held, excess]) {
    handle.transportClosed();
    assert.equal((await handle.cleanupDone).disposition, "released");
  }
  assert.equal(engine.memory.used, 0);
  assert.equal(engine.owned, 0);
});

for (const [deliveryMode, size, defer, capacity] of [
  ["stream", 50, largest.defer, 6],
  ["aggregate", 50, largest.defer, 5],
  ["stream", 1, [], 49],
] as const) {
  void test(`memory admits exactly ${capacity} held ${deliveryMode} requests at size ${size}`, async () => {
    const run = harness({ limits: referenceEngineLimits });
    const plan = run.engine.memoryPlan({ query: contract.id, pageSize: size, defer, deliveryMode });
    const start = (requestId: string) =>
      run.engine.execute({
        requestId,
        deliveryMode,
        async readRequest() {
          return { protocolVersion: 1, query: contract.id, input: { size }, defer };
        },
      });
    const held: ExecutionHandle[] = [];
    try {
      // The source returns just one row. Admission must still cover the requested page.
      for (let i = 0; i < capacity; i++) {
        const handle = start(`held-${i}`);
        held.push(handle);
        assert.equal((await handle.finished).status, "full");
        assert.equal(run.engine.memory.used, held.length * plan.executionBytes);
      }
      assert.equal(run.engine.executions.active, capacity);
      assert.equal(plan.maxExecutions, capacity);
      const calls = run.calls.length;
      const extra = start("excess");
      await assert.rejects(collect(extra), /OVERLOADED/u);
      extra.transportClosed();
      assert.equal((await extra.cleanupDone).disposition, "released");
      assert.equal(run.calls.length, calls);
      // The aggregate case can still fit authorization but cannot grow to execution.
      assert.equal(run.identityCalls(), deliveryMode === "aggregate" ? capacity + 1 : capacity);
      assert.equal(run.engine.memory.used, capacity * plan.executionBytes);
      assert.equal(run.engine.memory.snapshot().transferRejections, 1);
      assert.equal(run.engine.preparations.active, 0);
      assert.equal(run.engine.executions.active, capacity);
      const first = held.shift();
      assert.ok(first);
      first.transportClosed();
      assert.equal((await first.cleanupDone).disposition, "released");
      const replacement = start("replacement");
      held.push(replacement);
      assert.equal((await replacement.finished).status, "full");
    } finally {
      for (const handle of held) {
        handle.transportClosed();
        await handle.cleanupDone;
      }
    }
    assert.equal(run.engine.memory.used, 0);
    assert.equal(run.engine.owned, 0);
    assert.equal(run.engine.quarantined, 0);
  });
}
void test("preparation memory exhaustion rejects before identity or authorization I/O", async () => {
  const capacity = preparationMemoryAllowance(2, "envelope");
  const run = harness({ memoryBytes: capacity });
  const handle = run.execute(["activity"]);
  await assert.rejects(collect(handle), /OVERLOADED/u);
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(run.identityCalls(), 0);
  assert.deepEqual(run.calls, []);
  assert.deepEqual(run.intents, []);
  assert.equal(run.engine.memory.used, 0);
});
void test("execution retains cardinality-aware plan memory until the blocked source settles", async () => {
  const group = deferred<unknown>();
  const run = harness({ group: group.promise });
  const handle = run.execute(["activity"]);
  const iterator = handle.events[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.event.type, "initial");
  await flush();
  assert.equal(run.engine.memory.used, executionMemoryAllowance(contract.limits, 1, 1, false, 2));
  group.resolve([{ id: "work:A-01", result: { status: "ready", value: { count: 2 } } }]);
  while (!(await iterator.next()).done) {
    // Drain the accepted patch and complete before acknowledging transport closure.
  }
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(run.engine.memory.used, 0);
});
function permutations<T>(values: readonly T[]): T[][] {
  return values.length
    ? values.flatMap((value, index) =>
        permutations(values.filter((_entry, position) => position !== index)).map((rest) => [
          value,
          ...rest,
        ]),
      )
    : [[]];
}
void test("protocol validates every subset/order and all ready/unavailable/error/skipped combinations for four groups", () => {
  const names = Object.keys(contract.groups);
  const outcomes: LoaderResult<unknown>[] = [
    { status: "ready", value: { count: 1 } },
    { status: "unavailable", reason: "not_found" },
    { status: "error", code: "UPSTREAM_ERROR" },
    { status: "skipped", reason: "overloaded" },
  ];
  let campaigns = 0;
  for (let mask = 0; mask < 16; mask++) {
    const selected = names.filter((_name, index) => mask & (1 << index));
    for (const order of permutations(selected)) {
      for (let combination = 0; combination < 4 ** selected.length; combination++) {
        const reducer = new ProgressiveReducer(contract, selected, "protocol-run");
        const initial = {
          protocolVersion: 1,
          requestId: "protocol-run",
          seq: 0,
          type: "initial",
          query: contract.id,
          page: {
            items: [{ id: "item-1", title: "A" }],
            pageInfo: { endCursor: null, hasNextPage: false },
          },
          pendingGroups: selected,
        };
        reducer.accept(initial);
        let seq = 1;
        const cells = [];
        for (let index = 0; index < order.length; index++) {
          const result = outcomes[Math.floor(combination / 4 ** index) % 4];
          assert.ok(result);
          cells.push(result);
          reducer.accept({
            protocolVersion: 1,
            requestId: "protocol-run",
            seq: seq++,
            type: "patch",
            group: order[index],
            items: [{ id: "item-1", result }],
          });
        }
        const summary = summarize(1, selected.length, cells);
        reducer.accept({
          protocolVersion: 1,
          requestId: "protocol-run",
          seq,
          type: "complete",
          status: summary.error + summary.skipped ? "partial" : "full",
          reason: "finished",
          pendingResolution: [],
          summary,
          elapsedMs: 1,
        });
        reducer.end();
        campaigns++;
      }
    }
  }
  assert.equal(campaigns, 7889);
});
void test("a corrupt patch leaves the previous public snapshot intact", () => {
  const reducer = new ProgressiveReducer(contract, ["activity"], "atomic");
  reducer.accept({
    protocolVersion: 1,
    requestId: "atomic",
    seq: 0,
    type: "initial",
    query: contract.id,
    page: { items: [{ id: "x", title: "A" }], pageInfo: { endCursor: null, hasNextPage: false } },
    pendingGroups: ["activity"],
  });
  const prior = reducer.snapshot;
  assert.throws(() =>
    reducer.accept({
      protocolVersion: 1,
      requestId: "atomic",
      seq: 1,
      type: "patch",
      group: "activity",
      items: [{ id: "x", result: { status: "ready", value: { count: "bad" } } }],
    }),
  );
  assert.equal(reducer.snapshot, prior);
  assert.throws(() => reducer.end(), /MISSING_COMPLETE/u);
});

void test("optional queue time belongs to the group deadline and expired groups get no source grant", async () => {
  const gate = deferred<unknown>();
  const run = harness({ group: gate.promise });
  const handle = run.execute(Object.keys(contract.groups));
  const iterator = handle.events[Symbol.asyncIterator]();
  assert.equal((await iterator.next()).value?.event.type, "initial");
  await flush();
  assert.equal(run.calls.length, 3);
  run.clock.advance(900);
  await flush();
  const tail = [];
  for (;;) {
    const next = await iterator.next();
    if (next.done) {
      break;
    }
    tail.push(next.value.event);
  }
  handle.transportClosed();
  assert.equal(
    run.calls.length,
    3,
    "Queued optional groups must not restart their timeout after 900 ms",
  );
  const complete = tail.at(-1);
  assert.equal(complete?.type, "complete");
  if (complete?.type !== "complete") {
    assert.fail("Complete required");
  }
  assert.equal(complete.status, "partial");
  assert.equal(complete.summary.error, 4);
  gate.resolve([{ id: "work:A-01", result: { status: "ready", value: { count: 1 } } }]);
  await flush();
  assert.equal((await handle.cleanupDone).disposition, "released");
});
void test("independent enrichment owns preparation and transport but performs no second root call", async () => {
  const run = harness();
  const handle = run.engine.enrich({
    requestId: "d-second",
    async readRequest() {
      return {
        protocolVersion: 1,
        query: contract.id,
        input: { size: 1 },
        defer: ["activity", "audit"],
        ids: ["work:A-01"],
      };
    },
  });
  const result = await handle.result;
  assert.equal(result.status, "full");
  assert.equal(result.summary.ready, 2);
  assert.deepEqual(run.calls, ["activity", "audit"]);
  assert.equal(
    run.engine.memory.used,
    run.engine.memoryPlan({
      query: contract.id,
      pageSize: 1,
      defer: ["activity", "audit"],
      deliveryMode: "aggregate",
    }).executionBytes,
  );
  handle.transportClosed();
  assert.equal((await handle.cleanupDone).disposition, "released");
  assert.equal(run.engine.memory.used, 0);
});

void test("direct SSR returns only a completed snapshot after all source and transport ownership releases", async () => {
  const run = harness();
  const snapshot = await executeSsr(run.engine, contract, ["activity"], {
    requestId: "ssr-complete",
    async readRequest() {
      return { protocolVersion: 1, query: contract.id, input: { size: 1 }, defer: ["activity"] };
    },
  });
  assert.equal(snapshot.phase, "complete");
  assert.equal(snapshot.completion?.summary.ready, 1);
  assert.deepEqual(run.calls, ["root", "activity"]);
  assert.equal(run.engine.owned, 0);
  assert.equal(run.engine.memory.used, 0);
});

void test("cancelled SSR observes the original source cleanup before returning its failure", async () => {
  const group = deferred<unknown>();
  const run = harness({ group: group.promise });
  const controller = new AbortController();
  const request = executeSsr(run.engine, contract, ["activity"], {
    requestId: "ssr-cancel",
    signal: controller.signal,
    async readRequest() {
      return { protocolVersion: 1, query: contract.id, input: { size: 1 }, defer: ["activity"] };
    },
  });
  let finished = false;
  void request.then(
    () => {
      finished = true;
    },
    () => {
      finished = true;
    },
  );
  await flush();
  assert.deepEqual(run.calls, ["root", "activity"]);
  controller.abort();
  await flush();
  assert.equal(finished, false);
  assert.equal(run.engine.owned, 1);
  assert.ok(run.engine.memory.used > 0);
  group.resolve([{ id: "work:A-01", result: { status: "ready", value: { count: 2 } } }]);
  await assert.rejects(request, /CANCELLED/u);
  assert.equal(run.engine.owned, 0);
  assert.equal(run.engine.memory.used, 0);
});

void test("SSR cleanup cutoff rejects without returning a partial snapshot and retains quarantine until settlement", async () => {
  const group = deferred<unknown>();
  const run = harness({ group: group.promise });
  const controller = new AbortController();
  const request = executeSsr(run.engine, contract, ["activity"], {
    requestId: "ssr-quarantine",
    signal: controller.signal,
    async readRequest() {
      return { protocolVersion: 1, query: contract.id, input: { size: 1 }, defer: ["activity"] };
    },
  });
  const failure = assert.rejects(request, /SSR_CLEANUP_UNCONFIRMED/u);
  await flush();
  assert.deepEqual(run.calls, ["root", "activity"]);
  controller.abort();
  await flush();
  run.clock.advance(referencePolicy.cleanupGraceMs);
  await failure;
  assert.equal(run.engine.quarantined, 1);
  assert.equal(run.engine.owned, 1);
  assert.ok(run.engine.memory.used > 0);
  group.resolve([{ id: "work:A-01", result: { status: "ready", value: { count: 2 } } }]);
  await flush();
  assert.equal(run.engine.quarantined, 0);
  assert.equal(run.engine.owned, 0);
  assert.equal(run.engine.memory.used, 0);
});

void test("a preparation queue requires an admission timeout and a queued wait past it is OVERLOADED", async () => {
  assert.equal(
    engineLimitsSchema.safeParse({ ...referenceEngineLimits, preparationQueue: 1 }).success,
    false,
  );
  assert.equal(
    engineLimitsSchema.safeParse({
      ...referenceEngineLimits,
      preparationQueue: 1,
      preparationAdmissionTimeoutMs: 201,
    }).success,
    false,
  );
  const blocked = deferred<unknown>();
  const run = harness({
    limits: { preparations: 1, preparationQueue: 1, preparationAdmissionTimeoutMs: 25 },
  });
  let reads = 0;
  const input = (id: string) => ({
    requestId: id,
    async readRequest() {
      reads++;
      return await blocked.promise;
    },
  });
  const first = run.engine.execute(input("one"));
  const queued = run.engine.execute(input("two"));
  await flush();
  assert.equal(reads, 1);
  run.clock.advance(25);
  await flush();
  await assert.rejects(
    (async () => {
      for await (const encoded of queued.events) {
        assert.fail(`Queued request published ${encoded.event.type}`);
      }
    })(),
    { code: "OVERLOADED" },
  );
  assert.equal((await queued.finished).status, "preinitial_failed");
  assert.equal(reads, 1);
  assert.equal(run.identityCalls(), 0);
  queued.transportClosed();
  first.cancel("consumer_closed");
  first.transportClosed();
  blocked.resolve(null);
  await Promise.all([first.cleanupDone, queued.cleanupDone]);
  assert.equal(run.engine.memory.used, 0);
});

for (const earlyExit of ["all", "race"] as const) {
  void test(`closing a root during Promise.${earlyExit} removes its queued source call before cleanup`, async () => {
    const held = deferred<unknown>();
    const run = harness({ root: held.promise, earlyExit });
    const first = run.execute();
    const firstEvents = collect(first);
    await flush();
    assert.deepEqual(run.calls, ["root"]);
    const second = run.engine.execute({
      requestId: "early",
      async readRequest() {
        return { protocolVersion: 1, query: contract.id, input: { size: 2 }, defer: [] };
      },
    });
    try {
      if (earlyExit === "all") {
        await assert.rejects(collect(second), /VALIDATION_FAILED/u);
        second.transportClosed();
      } else {
        await collect(second);
      }
      assert.equal(
        (await second.finished).status,
        earlyExit === "all" ? "preinitial_failed" : "full",
      );
      assert.equal((await second.cleanupDone).disposition, "released");
      assert.equal(run.engine.sources.snapshot()[0]?.queued, 0);
      assert.equal(run.engine.sources.snapshot()[0]?.active, 1);
    } finally {
      held.resolve({ items: [], pageInfo: { endCursor: null, hasNextPage: false } });
      await firstEvents;
      await first.cleanupDone;
    }
    await flush();
    assert.deepEqual(run.calls, ["root"]);
    assert.equal(run.intents.length, 1);
    assert.equal(run.engine.owned, 0);
    assert.equal(run.engine.memory.used, 0);
  });
}

for (const cell of [
  { status: "ready", value: { count: 2 } },
  { status: "unavailable", reason: "not_found" },
] as const) {
  for (const [encodePatchAt, code] of [
    [899, null],
    [900, "GROUP_TIMEOUT"],
    [1500, "DEADLINE_EXCEEDED"],
  ] as const) {
    void test(`the ${cell.status} patch checks both deadlines after encoding at ${encodePatchAt} ms`, async () => {
      const run = harness({
        encodePatchAt,
        group: Promise.resolve([{ id: "work:A-01", result: cell }]),
      });
      const handle = run.execute(["activity"]);
      const events = await collect(handle);
      assert.deepEqual(
        events.map((event) => event.type),
        ["initial", "patch", "complete"],
      );
      const patch = events[1];
      assert.ok(patch?.type === "patch");
      assert.deepEqual(patch.items[0]?.result, code ? { status: "error", code } : cell);
      assert.equal((await handle.finished).status, code ? "partial" : "full");
      assert.equal((await handle.cleanupDone).disposition, "released");
    });
  }
}
