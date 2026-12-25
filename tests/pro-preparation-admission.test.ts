import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import {
  AdmissionError,
  defaultPreparationCapacity,
  FairAdmission,
  type AdmissionRequest,
} from "../src/execution/application/admission.ts";
import type {
  CallContext,
  OperationAuthority,
  SourceAdapter,
} from "../src/execution/application/generic-contracts.ts";
import { SourceFacades } from "../src/execution/application/source-facade.ts";
import { callContext } from "../src/execution/application/task-boundary.ts";
import type { SourceOperationSettlement } from "../src/execution/application/source-operation-settlement.ts";
import { httpSourceConfigSchema } from "../src/execution/infrastructure/http/source.ts";
import { optionalSourcePolicy } from "../src/reference/application/optional-policy.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

function request(
  kind: "root" | "preparation" | "optional",
  deadline: number,
  tenant = "tenant-a",
): AdmissionRequest {
  return {
    tenant,
    root: kind === "root",
    ...(kind === "preparation" ? { preparation: true } : {}),
    deadline,
    signal: new AbortController().signal,
  };
}

/** Records the order in which queued acquisitions are granted. */
function recorder() {
  const order: string[] = [];
  return {
    order,
    track(name: string, lease: Promise<{ release(): void }>) {
      return lease.then((granted) => {
        order.push(name);
        return granted;
      });
    },
  };
}

void test("a queued root is granted before a queued preparation call with an earlier deadline", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(1, 8, 0, clock);
  const held = await gate.acquire(request("root", 900));
  const grants = recorder();
  const preparation = grants.track("preparation", gate.acquire(request("preparation", 50)));
  const root = grants.track("root", gate.acquire(request("root", 700)));
  await flush();
  assert.deepEqual(grants.order, []);
  held.release();
  (await root).release();
  (await preparation).release();
  assert.deepEqual(grants.order, ["root", "preparation"]);
  assert.equal(gate.active, 0);
  assert.equal(gate.preparationActive, 0);
});

void test("root priority over preparation holds across tenants", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(1, 8, 0, clock);
  const held = await gate.acquire(request("optional", 900));
  const grants = recorder();
  const preparation = grants.track(
    "preparation",
    gate.acquire(request("preparation", 10, "tenant-b")),
  );
  const root = grants.track("root", gate.acquire(request("root", 700, "tenant-c")));
  held.release();
  (await root).release();
  (await preparation).release();
  assert.deepEqual(grants.order, ["root", "preparation"]);
});

void test("a queued preparation call is granted before queued optional work", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(1, 8, 0, clock);
  const held = await gate.acquire(request("root", 900));
  const grants = recorder();
  const optional = grants.track("optional", gate.acquire(request("optional", 20)));
  const preparation = grants.track("preparation", gate.acquire(request("preparation", 200)));
  held.release();
  (await preparation).release();
  (await optional).release();
  assert.deepEqual(grants.order, ["preparation", "optional"]);
});

void test("preparation never exceeds its bound, and the bound does not block other classes", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(3, 8, 0, clock, "root_priority", 1);
  assert.equal(gate.preparationCapacity, 1);
  const first = await gate.acquire(request("preparation", 200));
  const grants = recorder();
  const second = grants.track("preparation", gate.acquire(request("preparation", 200)));
  await flush();
  assert.equal(gate.active, 1);
  assert.equal(gate.preparationActive, 1);
  assert.equal(gate.queued, 1);
  const optional = await gate.acquire(request("optional", 900));
  const root = await gate.acquire(request("root", 700));
  assert.equal(gate.active, 3);
  assert.equal(gate.preparationActive, 1);
  root.release();
  optional.release();
  await flush();
  assert.deepEqual(grants.order, [], "free capacity alone never lifts the preparation bound");
  first.release();
  const granted = await second;
  assert.equal(gate.preparationActive, 1);
  granted.release();
  assert.equal(gate.active, 0);
  assert.equal(gate.preparationActive, 0);
});

void test("preparation may use required capacity that optional work cannot", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(2, 8, 1, clock, "root_priority", 2);
  const optional = await gate.acquire(request("optional", 900));
  await assert.rejects(
    gate.acquire({ ...request("optional", 900), waitForCapacity: false }),
    new AdmissionError("OVERLOADED"),
  );
  const preparation = await gate.acquire(request("preparation", 200));
  assert.equal(gate.active, 2);
  assert.equal(gate.preparationActive, 1);
  preparation.release();
  optional.release();
});

void test("expired preparation waiters are removed before any grant", async () => {
  const clock = new ManualClock();
  const gate = new FairAdmission(1, 8, 0, clock);
  const held = await gate.acquire(request("root", 900));
  const expired = gate.acquire(request("preparation", 50));
  clock.advance(50);
  await assert.rejects(expired, new AdmissionError("DEADLINE_EXCEEDED"));
  assert.equal(gate.queued, 0);
  held.release();
  assert.equal(gate.active, 0);
});

void test("the preparation bound and class are validated", async () => {
  const clock = new ManualClock();
  assert.equal(defaultPreparationCapacity(6, 2), 4);
  assert.equal(defaultPreparationCapacity(2, 2), 1);
  assert.equal(new FairAdmission(6, 32, 2, clock).preparationCapacity, 4);
  assert.equal(new FairAdmission(2, 2, 2, clock).preparationCapacity, 1);
  for (const bound of [0, 3, 1.5, Number.NaN]) {
    assert.throws(
      () => new FairAdmission(2, 2, 0, clock, "root_priority", bound),
      /INVALID_ADMISSION_LIMITS/u,
    );
  }
  const gate = new FairAdmission(2, 2, 0, clock);
  await assert.rejects(
    gate.acquire({ ...request("root", 100), preparation: true }),
    /INVALID_ADMISSION_REQUEST/u,
  );
  const invalid = { ...request("optional", 100) };
  Object.defineProperty(invalid, "preparation", { value: "yes" });
  await assert.rejects(gate.acquire(invalid), /INVALID_ADMISSION_REQUEST/u);
  assert.equal(gate.active, 0);
});

function sourceFixture(preparationCapacity?: number) {
  const clock = new ManualClock();
  const settlements: Promise<unknown>[] = [];
  const running: {
    kind: string;
    settlement: ReturnType<typeof deferred<SourceOperationSettlement>>;
  }[] = [];
  let sequence = 0;
  const adapter: SourceAdapter = {
    id: "data",
    kind: "http",
    capacity: 2,
    rootReserve: 0,
    ...(preparationCapacity === undefined ? {} : { preparationCapacity }),
    maxQueuedTasks: 8,
    maxBatchSize: 18,
    maxDurationMs: 1500,
    capacityScope: "local_io",
    start(_input, context) {
      const settlement = deferred<SourceOperationSettlement>();
      running.push({ kind: context.kind, settlement });
      return {
        result: Promise.resolve({ ok: true }),
        settled: settlement.promise,
        cancel() {
          // Cancellation cannot prove settlement of the held operation.
        },
      };
    },
  };
  const authority: OperationAuthority = {
    healthy: () => true,
    async begin(context, sourceId) {
      return { generation: "component", sourceId, operationId: context.operationId };
    },
    async acquired() {
      // This pure adapter opens no socket or backend.
    },
    async settle() {
      // The original adapter settlement owns the only release path.
    },
  };
  const sources = new SourceFacades([optionalSourcePolicy(adapter, () => true)], clock, authority);

  function call(kind: CallContext["kind"]) {
    sequence += 1;
    const id = `preparation-${sequence}`;
    const context = sources.context(
      callContext({
        requestId: id,
        operationId: id,
        tenantId: "tenant-a",
        kind,
        signal: new AbortController().signal,
        clock,
        deadlineAtMs: clock.now() + (kind === "root" ? 700 : 200),
      }),
      { tenantId: "tenant-a", principalId: "actor", authScopeVersion: "v1", context: null },
      null,
      [adapter.id],
      1,
      (observation) => settlements.push(observation.settlement),
    );
    const result = context.call(adapter.id, {}, z.strictObject({ ok: z.literal(true) }));
    void result.then(
      () => sources.close(context),
      () => sources.close(context),
    );
    return result;
  }

  return {
    adapter,
    authority,
    clock,
    sources,
    call,
    running,
    async settle(index: number) {
      const operation = running[index];
      assert.ok(operation);
      operation.settlement.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
      await flush();
    },
    async close() {
      sources.drain();
      for (const operation of running) {
        operation.settlement.resolve({ state: "settled", unknownRemoteOutcomes: 0 });
      }
      await Promise.all(settlements);
    },
  };
}

void test("source facades bound identity and authorization calls and rank them below root", async () => {
  const run = sourceFixture(1);
  try {
    const authorization = run.call("authorization");
    await flush();
    const identity = run.call("identity");
    await flush();
    assert.deepEqual(
      run.running.map((operation) => operation.kind),
      ["authorization"],
      "the second preparation call waits for the preparation bound, not for capacity",
    );
    const root = run.call("root");
    await flush();
    assert.deepEqual(
      run.running.map((operation) => operation.kind),
      ["authorization", "root"],
    );
    await run.settle(0);
    assert.deepEqual(await authorization, { ok: true });
    assert.deepEqual(
      run.running.map((operation) => operation.kind),
      ["authorization", "root", "identity"],
    );
    await run.settle(1);
    assert.deepEqual(await root, { ok: true });
    await run.settle(2);
    assert.deepEqual(await identity, { ok: true });
    assert.equal(run.sources.snapshot()[0]?.active, 0);
  } finally {
    await run.close();
  }
});

void test("source registration and source configuration refuse an invalid preparation bound", async () => {
  const run = sourceFixture();
  try {
    for (const preparationCapacity of [0, 3, 1.5, "1", null]) {
      assert.throws(
        () =>
          Reflect.construct(SourceFacades, [
            [{ ...run.adapter, preparationCapacity }],
            run.clock,
            run.authority,
          ]),
        /INVALID_SOURCE_REGISTRATION/u,
      );
    }
  } finally {
    await run.close();
  }
  const http = {
    id: "delivery",
    generation: "11111111-1111-4111-8111-111111111111",
    endpoint: "https://127.0.0.1:9443/",
    ca: "unused".repeat(16),
    token: "t".repeat(32),
    capacity: 6,
    rootReserve: 0,
    maxQueuedTasks: 0,
    maxDurationMs: 900,
    maxBodyBytes: 4096,
    capacityScope: "local_io",
  };
  assert.ok(httpSourceConfigSchema.safeParse(http).success);
  assert.ok(httpSourceConfigSchema.safeParse({ ...http, preparationCapacity: 6 }).success);
  assert.equal(
    httpSourceConfigSchema.safeParse({ ...http, preparationCapacity: 7 }).success,
    false,
  );
  assert.equal(
    httpSourceConfigSchema.safeParse({ ...http, preparationCapacity: 0 }).success,
    false,
  );
});

void test("the reference optional policy forwards an explicit preparation bound only", () => {
  assert.equal(optionalSourcePolicy(sourceFixture(1).adapter, () => true).preparationCapacity, 1);
  assert.equal(
    Object.hasOwn(
      optionalSourcePolicy(sourceFixture().adapter, () => true),
      "preparationCapacity",
    ),
    false,
  );
});

void test("a full queue of ineligible optional waiters cannot strand a reserved root slot", async () => {
  const gate = new FairAdmission(2, 1, 1, new ManualClock());
  const first = await gate.acquire(request("optional", 100));
  const waiting = gate.acquire(request("optional", 100));
  assert.equal(gate.queued, 1);
  await assert.rejects(gate.acquire(request("optional", 100)), new AdmissionError("OVERLOADED"));
  const root = await gate.acquire(request("root", 100));
  assert.equal(gate.active, 2);
  assert.equal(gate.queued, 1);
  await assert.rejects(gate.acquire(request("root", 100)), new AdmissionError("OVERLOADED"));
  root.release();
  assert.equal(gate.queued, 1);
  first.release();
  (await waiting).release();
  assert.equal(gate.active, 0);
});
