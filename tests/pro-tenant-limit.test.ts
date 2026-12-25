import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { z } from "zod";
import { AdmissionError, FairAdmission } from "../src/execution/application/admission.ts";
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
  SourceContext,
  SourceSettlement,
  TelemetryPhase,
} from "../src/execution/application/generic-contracts.ts";
import { PhysicalOperations } from "../src/execution/application/physical-operations.ts";
import type { Lease } from "../src/execution/application/ports.ts";
import { referencePolicy } from "../src/execution/domain/query-model.ts";
import { GrpcSource } from "../src/execution/infrastructure/grpc/source.ts";
import { HttpSource } from "../src/execution/infrastructure/http/source.ts";
import { MongodbSource } from "../src/execution/infrastructure/mongodb/source.ts";
import { MysqlSource } from "../src/execution/infrastructure/mysql/source.ts";
import { PostgresSource } from "../src/execution/infrastructure/postgres/source.ts";
import { RedisSource } from "../src/execution/infrastructure/redis/source.ts";
import { publicProblem } from "../src/execution/presentation/node/problem.ts";
import { RequestScopes } from "../src/execution/application/request-scopes.ts";
import { ndjsonEncoder } from "../src/execution/presentation/protocol/ndjson.ts";
import { optionalSourcePolicy } from "../src/reference/application/optional-policy.ts";
import { phaseRecordSchema } from "../src/telemetry/phase.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const settled: SourceSettlement = { state: "settled", unknownRemoteOutcomes: 0 };
const contract = defineContract({
  id: "catalog.page.v1",
  input: z.strictObject({}),
  base: z.strictObject({ id: z.string() }),
  groups: { reviews: z.strictObject({ count: z.number() }) },
});
type Caller = readonly [tenant: string, principal?: string | null];
type Work = "identity" | "authorization" | "root" | "group";
const authority: OperationAuthority = {
  healthy: () => true,
  async begin(context, sourceId) {
    return { operationId: context.operationId, sourceId, generation: "component" };
  },
  async acquired() {
    // No fixture reports a durable resource.
  },
  async settle() {
    // The settlement promise of each call owns its lease.
  },
};

/** One engine whose four kinds of calls read "accounts", "catalog" and "reviews". */
function harness(
  options: {
    readonly limits?: Partial<EngineLimits>;
    readonly accounts?: Partial<SourceAdapter>;
    readonly reviews?: Partial<SourceAdapter>;
  } = {},
) {
  const clock = new ManualClock();
  const calls: string[] = [];
  const phases: TelemetryPhase[] = [];
  const held = new Map<Work, Promise<unknown>>();
  const failures = new Set<Work>();
  const adapter = (id: string, overrides: Partial<SourceAdapter> = {}): SourceAdapter => ({
    id,
    kind: "http",
    capacityScope: "local_io",
    capacity: 32,
    rootReserve: 0,
    maxQueuedTasks: 8,
    maxBatchSize: 50,
    maxDurationMs: 1500,
    start(_input: unknown, context: SourceContext) {
      calls.push(`${context.tenantId}:${context.kind}`);
      const work = context.kind as Work;
      const done = held.get(work) ?? Promise.resolve();
      const result = done.then(() => {
        if (failures.has(work)) {
          throw new Error("fixture failure");
        }
        return null;
      });
      return {
        result,
        settled: done.then(() => settled),
        cancel() {
          /* A held call ends only through its own promise. */
        },
      };
    },
    ...overrides,
  });
  const query = defineQuery({
    contract,
    enrichment: true,
    policy: referencePolicy,
    identityContext: z.null(),
    authorizationOutput: z.null(),
    authorizationSources: ["accounts"],
    authorizationMaxBusinessCalls: 1,
    async authorize(_request, context) {
      return await context.call("accounts", null, z.null());
    },
    pageSize: () => 1,
    root: {
      source: "catalog",
      timeoutMs: 700,
      maxBusinessCalls: 1,
      async load(_input, context) {
        await context.call("catalog", null, z.null());
        return { items: [{ id: "a" }], pageInfo: { endCursor: null, hasNextPage: false } };
      },
    },
    groups: {
      reviews: {
        source: "reviews",
        timeoutMs: 900,
        maxBatchSize: 50,
        maxBusinessCalls: 1,
        async load({ ids }, context) {
          await context.call("reviews", null, z.null());
          return ids.map((id) => ({ id, result: { status: "ready", value: { count: 1 } } }));
        },
      },
    },
  });
  const engine = new GenericQueryEngine({
    registry: new QueryRegistry([query]),
    clock,
    encoder: ndjsonEncoder(),
    sources: [
      adapter("accounts", options.accounts),
      adapter("catalog"),
      adapter("reviews", options.reviews),
    ],
    identity: {
      sources: ["accounts"],
      maxBusinessCalls: 1,
      async resolve(context, evidence) {
        await context.call("accounts", null, z.null());
        const [tenantId, principalId = "user"] = evidence as Caller;
        return { tenantId, principalId, authScopeVersion: "1", context: null };
      },
    },
    authority,
    telemetry: {
      emit() {
        /* The recorded phases carry the reasons. */
      },
      phase: (event) => phases.push(event),
    },
    limits: { ...referenceEngineLimits, ...options.limits },
  });
  let sequence = 0;
  const input = (caller: Caller, body: Readonly<Record<string, unknown>>) => ({
    requestId: `request-${++sequence}`,
    readRequest: () =>
      Promise.resolve({ protocolVersion: 1, query: contract.id, input: {}, ...body }),
    readIdentity: () => Promise.resolve(caller),
  });
  /** Consumes the response like a transport; `closed` ends when its last byte is delivered. */
  function send(caller: Caller, defer: readonly "reviews"[] = []) {
    const handle = engine.execute(input(caller, { defer }));
    const cells: unknown[] = [];
    const closed = (async () => {
      try {
        for await (const { event } of handle.events) {
          if (event.type === "patch") {
            cells.push(...event.items.map((item) => item.result));
          }
        }
        return null;
      } catch (error) {
        return error;
      } finally {
        handle.transportClosed();
      }
    })();
    return { handle, cells, closed };
  }
  function enrich(caller: Caller) {
    const handle = engine.enrich(input(caller, { defer: ["reviews"], ids: ["a"] }));
    const closed = handle.result
      .then(
        () => null,
        (error: unknown) => error,
      )
      .finally(() => {
        handle.transportClosed();
      });
    return { handle, closed };
  }
  /** Keeps every later call of one kind running until the returned function is called. */
  function hold(work: Work) {
    const gate = deferred<unknown>();
    held.set(work, gate.promise);
    return () => {
      held.delete(work);
      gate.resolve(undefined);
    };
  }
  return { engine, clock, calls, phases, failures, send, enrich, hold };
}
const settle = async () => {
  for (let turn = 0; turn < 8; turn++) {
    await flush();
  }
};
const statusOf = (error: unknown) => {
  const { status, code } = publicProblem(error, "request");
  return `${status} ${code}`;
};
const idle = {
  activeTenants: 0,
  activePrincipals: 0,
  tenantRejections: 0,
  principalRejections: 0,
};
async function finish(sent: {
  readonly handle: Pick<ExecutionHandle, "finished" | "cleanupDone">;
}) {
  assert.equal((await sent.handle.cleanupDone).disposition, "released");
  return (await sent.handle.finished).status;
}

void test("a request above the tenant limit is refused before authorization and other tenants continue", async () => {
  const run = harness({ limits: { tenantRequests: 2 } });
  const release = run.hold("root");
  const large = [run.send(["large"]), run.send(["large", "other"])];
  await settle();
  const before = run.calls.length;
  const refused = run.send(["large"]);
  assert.equal(statusOf(await refused.closed), "429 RATE_LIMITED");
  assert.equal(await finish(refused), "preinitial_failed");
  assert.deepEqual(run.calls.slice(before), ["preparation:identity"]);

  const small = run.send(["small"]);
  await settle();
  assert.ok(run.calls.includes("small:root"));
  assert.deepEqual(run.engine.scopes.snapshot(), {
    activeTenants: 2,
    activePrincipals: 3,
    tenantRejections: 1,
    principalRejections: 0,
  });
  release();
  for (const sent of [...large, small]) {
    assert.equal(await sent.closed, null);
    assert.equal(await finish(sent), "full");
  }
  assert.deepEqual(run.engine.scopes.snapshot(), { ...idle, tenantRejections: 1 });
  assert.equal(await run.send(["large"]).closed, null);
});

void test("tenant and principal limits apply together, and names never collide across tenants", async () => {
  const run = harness({ limits: { tenantRequests: 3, principalRequests: 1 } });
  const release = run.hold("root");
  const accepted = [
    run.send(["a", "assistant"]),
    run.send(["b", "assistant"]),
    // A tenant and principal whose joined names equal those of the first request.
    run.send(["a\u0000assistant", "x"]),
    run.send(["a", "colleague"]),
  ];
  await settle();
  assert.equal(statusOf(await run.send(["a", "assistant"]).closed), "429 RATE_LIMITED");
  accepted.push(run.send(["a", "third"]));
  await settle();
  assert.equal(statusOf(await run.send(["a", "fourth"]).closed), "429 RATE_LIMITED");
  // Both limits are full for this caller; one request adds one refusal.
  assert.equal(statusOf(await run.send(["a", "assistant"]).closed), "429 RATE_LIMITED");
  assert.deepEqual(run.engine.scopes.snapshot(), {
    activeTenants: 3,
    activePrincipals: 5,
    tenantRejections: 2,
    principalRejections: 1,
  });
  release();
  for (const sent of accepted) {
    assert.equal(await sent.closed, null);
  }
});

void test("a request without a principal counts only towards its tenant", async () => {
  const run = harness({ limits: { tenantRequests: 3, principalRequests: 1 } });
  const release = run.hold("root");
  const accepted = [1, 2, 3].map(() => run.send(["a", null]));
  await settle();
  assert.equal(run.engine.scopes.snapshot().activePrincipals, 0);
  assert.equal(statusOf(await run.send(["a", null]).closed), "429 RATE_LIMITED");
  assert.equal(run.engine.scopes.snapshot().tenantRejections, 1);
  release();
  for (const sent of accepted) {
    assert.equal(await sent.closed, null);
    assert.equal(await finish(sent), "full");
  }
  assert.equal(run.engine.scopes.snapshot().activeTenants, 0);
});

void test("a cancelled request keeps its place through cleanup and quarantine", async () => {
  const run = harness({ limits: { tenantRequests: 1 } });
  const release = run.hold("root");
  const abandoned = run.send(["large"]);
  await settle();
  abandoned.handle.cancel("client_disconnected");
  abandoned.handle.transportClosed();
  await abandoned.closed;
  assert.equal((await abandoned.handle.finished).status, "cancelled");
  const refused = run.send(["large"]);
  assert.equal(statusOf(await refused.closed), "429 RATE_LIMITED");
  assert.equal(await finish(refused), "preinitial_failed");

  run.clock.advance(referencePolicy.cleanupGraceMs);
  assert.equal((await abandoned.handle.cleanupDone).disposition, "quarantined");
  assert.equal(run.engine.quarantined, 1);
  assert.equal(statusOf(await run.send(["large"]).closed), "429 RATE_LIMITED");
  const small = run.send(["small"]);
  await settle();
  assert.ok(run.calls.includes("small:root"));

  release();
  assert.equal(await small.closed, null);
  await settle();
  assert.equal(run.engine.quarantined, 0);
  assert.equal(run.engine.scopes.snapshot().activeTenants, 0);
  const again = run.hold("root");
  const next = run.send(["large"]);
  await settle();
  // The late cleanup returned one place, not two.
  assert.equal(statusOf(await run.send(["large"]).closed), "429 RATE_LIMITED");
  again();
  assert.equal(await next.closed, null);
});

void test("every way out of a request returns its place", async () => {
  const run = harness({ limits: { tenantRequests: 1, principalRequests: 1 } });
  const free = async (what: string) => {
    await settle();
    assert.deepEqual(run.engine.scopes.snapshot(), idle, what);
    assert.equal(run.engine.owned, 0, what);
  };
  await run.send(["a"], ["reviews"]).closed;
  await free("a full answer");
  for (const work of ["identity", "authorization", "root", "group"] as const) {
    run.failures.add(work);
    await run.send(["a"], ["reviews"]).closed;
    run.failures.delete(work);
    await free(`a failed ${work} call`);
  }
  for (const work of ["authorization", "root", "group"] as const) {
    const release = run.hold(work);
    const late = run.send(["a"], ["reviews"]);
    await settle();
    run.clock.advance(1500);
    release();
    await late.closed;
    await free(`an expired ${work} call`);
  }
  const release = run.hold("group");
  const left = run.send(["a"], ["reviews"]);
  await settle();
  left.handle.transportClosed();
  release();
  await left.closed;
  await free("a closed connection");
});

void test("enrichment and streams share the limit", async () => {
  const run = harness({ limits: { tenantRequests: 1 } });
  const release = run.hold("group");
  const enrichment = run.enrich(["a"]);
  await settle();
  assert.equal(statusOf(await run.send(["a"]).closed), "429 RATE_LIMITED");
  assert.equal(statusOf(await run.enrich(["a"]).closed), "429 RATE_LIMITED");
  release();
  assert.equal(await enrichment.closed, null);
  assert.equal(await finish(enrichment), "full");
  assert.equal(await run.enrich(["a"]).closed, null);
});

void test("without the settings no tenant is refused and the counts still show the load", async () => {
  const run = harness();
  const release = run.hold("root");
  const sent = Array.from({ length: 6 }, () => run.send(["a"]));
  await settle();
  assert.deepEqual(run.engine.scopes.snapshot(), {
    ...idle,
    activeTenants: 1,
    activePrincipals: 1,
  });
  release();
  for (const one of sent) {
    assert.equal(await one.closed, null);
  }
  assert.deepEqual(run.engine.scopes.snapshot(), idle);
  assert.ok(Object.isFrozen(run.engine.scopes.snapshot()));
});

void test("a place is returned once even when it is released twice", () => {
  const scopes = new RequestScopes({ tenantRequests: 2, principalRequests: 2 });
  const caller = { tenantId: "a", principalId: "user" };
  const first = scopes.acquire(caller);
  const second = scopes.acquire(caller);
  assert.ok(first && second);
  assert.equal(scopes.acquire(caller), undefined);
  first.release();
  first.release();
  assert.ok(scopes.acquire(caller));
  assert.equal(scopes.acquire(caller), undefined);
});

void test("request limits are positive bounded integers", () => {
  for (const name of ["tenantRequests", "principalRequests"] as const) {
    assert.equal(engineLimitsSchema.parse({ ...referenceEngineLimits, [name]: 1 })[name], 1);
    assert.equal(engineLimitsSchema.parse(referenceEngineLimits)[name], undefined);
    for (const invalid of [0, -1, 1.5, 1025, "8", null]) {
      const limits = { ...referenceEngineLimits, [name]: invalid };
      assert.equal(engineLimitsSchema.safeParse(limits).success, false, `${name} ${invalid}`);
    }
  }
});

void test("a refusal is reported as rate_limited without a tenant name", async () => {
  const run = harness({ limits: { tenantRequests: 1 } });
  const release = run.hold("root");
  const first = run.send(["secret-tenant"]);
  await settle();
  await run.send(["secret-tenant"]).closed;
  const refusals = run.phases.filter((phase) => phase.reason === "rate_limited");
  assert.deepEqual(
    refusals.map(({ phase, kind, outcome }) => ({ phase, kind, outcome })),
    [{ phase: "preparation", kind: "request", outcome: "rejected" }],
  );
  for (const refusal of refusals) {
    assert.ok(phaseRecordSchema.safeParse(refusal).success);
  }
  assert.doesNotMatch(JSON.stringify([run.phases, run.engine.scopes.snapshot()]), /secret-tenant/u);
  release();
  await first.closed;
});

const forever = new AbortController().signal;
type TaskClass = "root" | "preparation" | "optional";
function gate(
  capacity: number,
  queue: number,
  reserve: number,
  tenantCapacity?: number,
  preparationCapacity = Math.max(1, capacity - reserve),
) {
  const admission = new FairAdmission(
    capacity,
    queue,
    reserve,
    new ManualClock(),
    "root_priority",
    preparationCapacity,
    tenantCapacity,
  );
  const acquire = (
    tenant: string,
    taskClass: TaskClass,
    extra: { readonly waitForCapacity?: boolean; readonly tenantShare?: boolean } = {},
  ) =>
    admission.acquire({
      tenant,
      root: taskClass === "root",
      preparation: taskClass === "preparation",
      deadline: 1000,
      signal: forever,
      ...extra,
    });
  return { admission, acquire };
}
const overloaded = new AdmissionError("OVERLOADED");

void test("a tenant's share is a smaller copy of the source", async () => {
  // Capacity 20 with 6 for roots; half of it is 10 with 3 for roots, and 4 of 8 waiting places.
  const { admission, acquire } = gate(20, 8, 6, 10);
  const optional = await Promise.all(Array.from({ length: 7 }, () => acquire("a", "optional")));
  const waiting = acquire("a", "optional");
  assert.equal(admission.active, 7);
  assert.equal(admission.queued, 1);
  const roots = await Promise.all(Array.from({ length: 3 }, () => acquire("a", "root")));
  assert.equal(admission.active, 10);
  const others = [acquire("a", "root"), acquire("a", "preparation"), acquire("a", "optional")];
  assert.equal(admission.queued, 4);
  await assert.rejects(acquire("a", "root"), overloaded);

  // Nothing of this stands in another tenant's way.
  const neighbour = await acquire("b", "optional", { waitForCapacity: false });
  assert.equal(admission.active, 11);
  neighbour.release();
  assert.equal(admission.active, 10);

  roots[0]?.release();
  const nextRoot = await others[0];
  assert.equal(admission.active, 10);
  optional[0]?.release();
  // Preparation ranks above optional work and has the same share as today.
  const preparation = await others[1];
  optional[1]?.release();
  const next = await waiting;
  assert.equal(admission.active, 10);
  for (const lease of [...optional, ...roots, nextRoot, preparation, next]) {
    lease?.release();
  }
  (await others[2])?.release();
  assert.equal(admission.active, 0);
  assert.equal(admission.queued, 0);
});

void test("one lease of a share stays usable for every class", async () => {
  const { admission, acquire } = gate(6, 0, 5, 1);
  for (const taskClass of ["optional", "preparation", "root"] as const) {
    const lease = await acquire("a", taskClass);
    await assert.rejects(acquire("a", "root"), overloaded);
    lease.release();
  }
  assert.equal(admission.active, 0);
});

void test("a configured preparation bound scales with the share", async () => {
  const { acquire } = gate(8, 0, 0, 4, 2);
  await acquire("a", "preparation");
  await assert.rejects(acquire("a", "preparation"), overloaded);
  await acquire("b", "preparation");
  await acquire("a", "optional");
});

void test("a root of a tenant with a full waiting share still takes a free reserved slot", async () => {
  const { admission, acquire } = gate(8, 4, 4, 4);
  await acquire("a", "optional");
  await acquire("a", "optional");
  const waiting = [acquire("a", "optional"), acquire("a", "optional")];
  await acquire("b", "optional");
  await acquire("c", "optional");
  // This waiter is held back by the source itself, so arrivals no longer pass the queue.
  waiting.push(acquire("d", "optional"));
  assert.equal(admission.queued, 3);
  await assert.rejects(acquire("a", "optional"), overloaded);
  await acquire("a", "root");
  assert.equal(admission.active, 5);
  admission.drain();
  for (const entry of waiting) {
    await assert.rejects(entry, new AdmissionError("DRAINING"));
  }
});

void test("calls of an unknown tenant stay outside every share", async () => {
  const { admission, acquire } = gate(6, 4, 0, 1);
  const unknown = { tenantShare: false };
  const leases = await Promise.all(
    Array.from({ length: 4 }, () => acquire("preparation", "preparation", unknown)),
  );
  // A verified tenant with the placeholder's name has its own share.
  leases.push(await acquire("preparation", "preparation"));
  await assert.rejects(
    acquire("preparation", "preparation", { waitForCapacity: false }),
    overloaded,
  );
  leases.push(await acquire("preparation", "preparation", unknown));
  assert.equal(admission.active, 6);
  // All four waiting places are theirs too: the source bound applies, not a share of it.
  const waiting = [1, 2, 3, 4].map(() => acquire("preparation", "preparation", unknown));
  assert.equal(admission.queued, 4);
  for (const lease of leases) {
    lease.release();
  }
  for (const lease of await Promise.all(waiting)) {
    lease.release();
  }
  assert.equal(admission.active, 0);
});

void test("a share equal to the capacity changes nothing", async () => {
  const { admission, acquire } = gate(4, 2, 1, 4);
  await Promise.all([1, 2, 3].map(() => acquire("a", "optional")));
  const waiting = [acquire("a", "optional"), acquire("a", "optional")];
  assert.equal(admission.queued, 2);
  await assert.rejects(acquire("b", "optional", { waitForCapacity: false }), overloaded);
  await acquire("a", "root");
  assert.equal(admission.active, 4);
  admission.drain();
  for (const entry of waiting) {
    await assert.rejects(entry);
  }
});

void test("an invalid share is refused", async () => {
  for (const invalid of [0, -1, 1.5, 5, Number.NaN]) {
    assert.throws(() => gate(4, 2, 1, invalid), /INVALID_ADMISSION_LIMITS/u, String(invalid));
  }
  const { acquire } = gate(4, 2, 1, 2);
  await assert.rejects(
    acquire("a", "root", { tenantShare: "no" as unknown as boolean }),
    /INVALID_ADMISSION_REQUEST/u,
  );
});

void test("random load keeps every bound and leaves no usable slot idle", async () => {
  // A fixed linear congruential sequence makes a failure repeatable.
  let state = 20261224;
  const random = (limit: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x80000000) * limit);
  };
  const classes = ["root", "preparation", "optional"] as const;
  interface Call {
    readonly tenant: string;
    readonly taskClass: TaskClass;
    readonly shared: boolean;
  }
  for (let round = 0; round < 150; round++) {
    const capacity = 1 + random(8);
    const queue = random(9);
    const reserve = random(capacity + 1);
    const preparationCapacity = 1 + random(capacity);
    const share = 1 + random(capacity);
    const { admission, acquire } = gate(capacity, queue, reserve, share, preparationCapacity);
    const active = new Map<Lease, Call>();
    const queued = new Set<Call>();
    const scale = (bound: number) => Math.max(1, Math.floor((bound * share) / capacity));
    const count = (calls: Iterable<Call>, match: Partial<Call>) =>
      [...calls].filter((call) =>
        Object.entries(match).every(([key, value]) => call[key as keyof Call] === value),
      ).length;
    // The rules of the source and of the share, written independently of the gate.
    const bounds = {
      root: capacity,
      preparation: preparationCapacity,
      optional: capacity - reserve,
    };
    const withinShare = ({ tenant, taskClass, shared }: Call) => {
      const own = [...active.values()].filter((held) => held.shared && held.tenant === tenant);
      const bound = taskClass === "root" ? share : scale(bounds[taskClass]);
      return (
        !shared || share === capacity || (own.length < share && count(own, { taskClass }) < bound)
      );
    };
    const usable = (call: Call) =>
      active.size < capacity &&
      count(active.values(), { taskClass: call.taskClass }) < bounds[call.taskClass] &&
      withinShare(call);
    const wronglyRefused: string[] = [];
    for (let step = 0; step < 60; step++) {
      if (random(5) < 3) {
        const taskClass = classes[random(3)] ?? "root";
        const shared = taskClass !== "preparation" || random(2) === 0;
        const call: Call = { tenant: `tenant-${random(3)}`, taskClass, shared };
        const waitForCapacity = taskClass !== "optional" || random(2) === 0;
        // Only a call that could itself run in its tenant's share stands in the way of others.
        const obstructed = taskClass !== "root" && [...queued].some(withinShare);
        const mayRefuse = obstructed || !usable(call);
        queued.add(call);
        void acquire(call.tenant, taskClass, { waitForCapacity, tenantShare: shared }).then(
          (lease) => {
            queued.delete(call);
            active.set(lease, call);
          },
          (error: unknown) => {
            queued.delete(call);
            if (!mayRefuse || !(error instanceof AdmissionError) || error.code !== "OVERLOADED") {
              wronglyRefused.push(`${taskClass} of ${call.tenant}: ${String(error)}`);
            }
          },
        );
      } else {
        const lease = [...active.keys()][random(active.size)];
        if (lease) {
          active.delete(lease);
          lease.release();
          lease.release();
        }
      }
      await flush();
      const where = `round ${round}, step ${step}`;
      const held = [...active.values()];
      assert.deepEqual(wronglyRefused, [], where);
      assert.equal(admission.active, held.length, where);
      assert.equal(admission.queued, queued.size, where);
      assert.ok(held.length <= capacity && queued.size <= queue, where);
      assert.ok(count(held, { taskClass: "optional" }) <= capacity - reserve, where);
      assert.ok(count(held, { taskClass: "preparation" }) <= preparationCapacity, where);
      for (const tenant of ["tenant-0", "tenant-1", "tenant-2"]) {
        assert.ok(count(held, { tenant, shared: true }) <= share, where);
        if (share < capacity) {
          assert.ok(count(queued, { tenant, shared: true }) <= scale(queue), where);
        }
      }
      assert.deepEqual([...queued].filter(usable), [], `an idle slot in ${where}`);
    }
  }
});

void test("one tenant cannot take a small optional source from the others", async () => {
  const reviews = {
    capacity: 4,
    tenantCapacity: 2,
    maxQueuedTasks: 0,
    optionalAdmission: "reject_if_busy" as const,
  };
  const run = harness({ reviews });
  const release = run.hold("group");
  const large = [1, 2, 3].map(() => run.send(["large"], ["reviews"]));
  await settle();
  const small = run.send(["small"], ["reviews"]);
  await settle();
  assert.equal(run.engine.sources.snapshot().find(({ id }) => id === "reviews")?.active, 3);
  release();
  await Promise.all([...large, small].map((sent) => sent.closed));
  const ready = { status: "ready", value: { count: 1 } };
  assert.deepEqual(
    large.map((sent) => sent.cells),
    [[ready], [ready], [{ status: "skipped", reason: "overloaded" }]],
  );
  assert.deepEqual(small.cells, [ready]);
});

void test("identity calls use the source beyond a tenant's share, authorization does not", async () => {
  const run = harness({ accounts: { capacity: 4, tenantCapacity: 1, maxQueuedTasks: 0 } });
  const releaseIdentity = run.hold("identity");
  const waiting = [1, 2, 3].map(() => run.send(["a"]));
  await settle();
  assert.equal(run.calls.filter((call) => call === "preparation:identity").length, 3);
  const releaseAuthorization = run.hold("authorization");
  releaseIdentity();
  await settle();
  assert.equal(run.calls.filter((call) => call === "a:authorization").length, 1);
  releaseAuthorization();
  const outcomes = await Promise.all(waiting.map((sent) => sent.closed));
  assert.equal(outcomes.filter((outcome) => outcome === null).length, 1);
  assert.deepEqual(outcomes.filter((outcome) => outcome !== null).map(statusOf), [
    "503 OVERLOADED",
    "503 OVERLOADED",
  ]);
});

void test("a source share is between one and the capacity", () => {
  for (const invalid of [0, -1, 1.5, 5, "2", null]) {
    const reviews = { capacity: 4, tenantCapacity: invalid } as unknown as Partial<SourceAdapter>;
    assert.throws(() => harness({ reviews }), /INVALID_SOURCE_REGISTRATION/u, String(invalid));
  }
  harness({ reviews: { capacity: 4, tenantCapacity: 4 } });
});

void test("every packaged source accepts a tenant share", () => {
  const clock = new ManualClock();
  const common = {
    id: "reviews",
    host: "localhost",
    port: 1,
    ca: "unit-certificate".repeat(8),
    capacity: 4,
    rootReserve: 0,
    maxQueuedTasks: 0,
    maxDurationMs: 1000,
  };
  const credentials = { password: randomUUID(), tenantId: "t" };
  const { host, port, ...endpoint } = common;
  interface Share {
    readonly tenantCapacity?: number;
  }
  const sources: Readonly<Record<SourceAdapter["kind"], (share: Share) => SourceAdapter>> = {
    postgres: (share) =>
      new PostgresSource(
        {
          ...common,
          ...share,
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
    mysql: (share) =>
      new MysqlSource(
        {
          ...common,
          ...share,
          serverId: randomUUID(),
          cleanupMs: 1000,
          tenants: [{ ...credentials, user: "reader", database: "data" }],
        },
        [],
      ),
    mongodb: (share) =>
      new MongodbSource(
        {
          ...endpoint,
          ...share,
          hosts: ["db.example"],
          cleanupMs: 1000,
          tenants: [{ ...credentials, user: "reader", database: "data" }],
        },
        [],
      ),
    redis: (share) =>
      new RedisSource(
        {
          ...common,
          ...share,
          host: "127.0.0.1",
          servername: "localhost",
          tenants: [{ ...credentials, namespace: "t", username: "reader" }],
        },
        [{ id: "stock", command: "GET", key: "stock" }],
      ),
    http: (share) =>
      new HttpSource(
        {
          ...endpoint,
          ...share,
          generation: randomUUID(),
          endpoint: `https://${host}:${port}`,
          token: randomUUID(),
          maxBodyBytes: 65536,
          capacityScope: "local_io",
        },
        clock,
      ),
    grpc: (share) =>
      new GrpcSource({ ...endpoint, ...share, endpoint: `https://${host}:${port}` }, []),
  };
  for (const [kind, create] of Object.entries(sources)) {
    assert.equal(create({}).tenantCapacity, 4, kind);
    const limited = create({ tenantCapacity: 2 });
    assert.equal(limited.tenantCapacity, 2, kind);
    assert.equal(optionalSourcePolicy(limited, () => true).tenantCapacity, 2, kind);
    for (const invalid of [0, 1.5, 5]) {
      assert.throws(() => create({ tenantCapacity: invalid }), `${kind} ${invalid}`);
    }
  }
});
