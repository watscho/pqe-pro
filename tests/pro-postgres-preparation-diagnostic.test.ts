import assert from "node:assert/strict";
import test from "node:test";
import { callContext, deferred } from "../src/execution/application/task-boundary.ts";
import type { Clock } from "../src/execution/application/ports.ts";
import {
  PostgresPreparationDiagnostics,
  postgresPreparationDiagnosticSchema,
  postgresPreparationDiagnosticsSchema,
  postgresPreparationDiagnosticsMaxBytes,
} from "../src/execution/infrastructure/postgres/preparation-diagnostic.ts";

function fixture() {
  let now = 1000;
  let broken = false;
  let schedules = 0;
  let cpu = 1000000;
  let cpuBroken = false;
  let cpuReads = 0;
  let clockReads = 0;
  const clock: Clock = {
    now() {
      clockReads++;
      if (broken) {
        throw new Error("PRIVATE_CLOCK_FAILURE");
      }
      return now;
    },
    schedule() {
      schedules++;
      throw new Error("DIAGNOSTICS_MUST_NOT_SCHEDULE");
    },
  };
  const values = new PostgresPreparationDiagnostics(() => {
    cpuReads++;

    if (cpuBroken) {
      throw new Error("PRIVATE_CPU_FAILURE");
    }

    return cpu;
  });
  function begin(
    id = "preparation-1",
    kind: "identity" | "authorization" | "root" = "authorization",
    deadlineAtMs = 1200,
  ) {
    return values.begin(
      callContext({
        requestId: id,
        operationId: `${id}:authorize`,
        tenantId: "PRIVATE_TENANT",
        kind,
        signal: new AbortController().signal,
        deadlineAtMs,
        clock,
      }),
    );
  }
  return {
    values,
    begin,
    setNow(value: number) {
      now = value;
    },
    breakClock(value: boolean) {
      broken = value;
    },
    schedules: () => schedules,
    setCpu(value: number) {
      cpu = value;
    },
    breakCpu(value: boolean) {
      cpuBroken = value;
    },
    cpuReads: () => cpuReads,
    clockReads: () => clockReads,
  };
}

function completeSuccessfulPreparation(
  value: ReturnType<typeof fixture>,
  id: string,
  startedAt: number,
  durationMs: number,
) {
  value.setNow(startedAt);
  const witness = value.begin(id, "authorization", startedAt + 200);
  value.setNow(startedAt + durationMs);
  witness.finish("settled");

  return witness;
}

for (const durationMs of [49.999, 50, 127]) {
  void test(`successful preparation retention observes the fixed boundary at ${durationMs}ms`, () => {
    const value = fixture();
    completeSuccessfulPreparation(value, "successful-preparation", 1000, durationMs);
    const records = value.values.snapshot();

    assert.equal(records.length, durationMs < 50 ? 0 : 1);

    if (records.length > 0) {
      const record = records[0];
      assert.ok(record);
      assert.equal(record.retainedBecause, "slow_success");
      assert.equal(record.physicalState, "settled");
      assert.equal(record.stage, "finished");
      assert.equal(record.physicalFinishedMs, durationMs);
      assert.equal(record.initialRemainingMs, 200);
      assert.equal(record.logicalStopMs, null);
      assert.equal(record.failureMs, null);
      assert.equal(postgresPreparationDiagnosticsSchema.safeParse(records).success, true);
    }

    assert.equal(value.schedules(), 0);
  });
}

void test("slow successful originals preserve adapter checkpoints without claiming a later logical ACK succeeded", () => {
  const value = fixture();
  const witness = value.begin();
  witness.enter("pool_checkout");
  witness.mark("poolCheckoutStartMs");
  value.setNow(1003);
  value.setCpu(1005000);
  witness.mark("poolCheckoutEndMs");
  witness.cache(true);
  witness.enter("acquired_ack");
  value.setNow(1004);
  value.setCpu(1006000);
  witness.mark("acquiredAckEndMs");
  witness.enter("begin");
  value.setNow(1008);
  witness.mark("beginEndMs");
  witness.enter("tenant_scope");
  value.setNow(1010);
  witness.mark("tenantScopeEndMs");
  witness.enter("business");
  value.setNow(1011);
  witness.mark("businessDispatchMs");
  value.setNow(1101);
  witness.mark("businessEndMs");
  witness.enter("rollback");
  value.setNow(1127);
  witness.mark("rollbackEndMs");
  value.setCpu(1011000);
  witness.finish("settled");
  const before = value.values.snapshot();
  const record = before[0];
  assert.ok(record);
  assert.equal(record.retainedBecause, "slow_success");
  assert.equal(record.sessionCacheHit, true);
  assert.equal(record.metadataEndMs, null);
  assert.equal(record.businessDispatchMs, 11);
  assert.equal(record.businessEndMs, 101);
  assert.equal(record.rollbackEndMs, 127);
  assert.equal(record.physicalFinishedMs, 127);
  assert.equal(record.cpu?.scope, "process_all_threads");
  assert.equal(record.cpu?.physicalFinishedUs, 11000);
  assert.ok(Object.isFrozen(before) && Object.isFrozen(record) && Object.isFrozen(record.cpu));

  value.setNow(1250);
  witness.stop();
  witness.fail();
  witness.cache(false);
  witness.finish("debt");

  assert.deepEqual(value.values.snapshot(), before);
  assert.equal(record.logicalStopMs, null);
  assert.equal(record.failureStage, null);
  assert.equal(Reflect.set(record, "physicalFinishedMs", 999), false);
  assert.doesNotMatch(JSON.stringify(before), /PRIVATE_TENANT|password|secretKey|SELECT /u);
});

void test("slow successful completions rotate only inside the existing six-record and byte limits", () => {
  const value = fixture();
  let first: ReturnType<typeof value.values.snapshot> | undefined;

  for (let index = 0; index < 8; index++) {
    completeSuccessfulPreparation(value, `slow-${index}`, 1000 + index * 100, 60);
    const snapshot = value.values.snapshot();
    first ??= snapshot;
    assert.ok(snapshot.length <= 6);
    assert.ok(
      Buffer.byteLength(JSON.stringify(snapshot)) <= postgresPreparationDiagnosticsMaxBytes,
    );
  }

  assert.deepEqual(
    value.values.snapshot().map((record) => record.requestId),
    ["slow-2", "slow-3", "slow-4", "slow-5", "slow-6", "slow-7"],
  );
  assert.equal(first?.length, 1);
  assert.equal(first[0]?.requestId, "slow-0");
  completeSuccessfulPreparation(value, "fast", 1800, 5);
  assert.equal(value.values.snapshot().at(-1)?.requestId, "slow-7");
});

void test("all first six failure slots displace slow successes without being displaced themselves", () => {
  const value = fixture();

  for (let index = 0; index < 6; index++) {
    completeSuccessfulPreparation(value, `slow-${index}`, 1000 + index * 100, 60);
  }

  value.setNow(1700);
  const originals = Array.from({ length: 8 }, (_, index) =>
    value.begin(`failed-${index}`, "authorization", 1900),
  );

  for (const [index, original] of originals.entries()) {
    original.fail();
    const snapshot = value.values.snapshot();
    assert.equal(snapshot.length, 6);
    assert.deepEqual(
      snapshot
        .filter((record) => record.retainedBecause !== "slow_success")
        .map((record) => record.requestId),
      Array.from({ length: Math.min(index + 1, 6) }, (_, offset) => `failed-${offset}`),
    );
  }

  const before = value.values.snapshot();
  value.setNow(1780);

  for (const original of [...originals].reverse()) {
    original.finish("settled");
  }

  const cpuBefore = value.cpuReads();
  value.begin("ignored-slow", "authorization", 2000).finish("settled");
  assert.equal(value.cpuReads(), cpuBefore);
  assert.deepEqual(
    value.values.snapshot().map((record) => record.requestId),
    before.map((record) => record.requestId),
  );
  assert.ok(value.values.snapshot().every((record) => record.retainedBecause === "failure"));
});

void test("mixed retained failures leave only their unused slots for recent slow successes", () => {
  const value = fixture();
  value.begin("failure-first").fail();
  value.begin("cancelled-first").stop();

  for (let index = 0; index < 8; index++) {
    completeSuccessfulPreparation(value, `slow-${index}`, 1000 + index * 100, 60);
  }

  assert.deepEqual(
    value.values.snapshot().map((record) => record.requestId),
    ["failure-first", "cancelled-first", "slow-4", "slow-5", "slow-6", "slow-7"],
  );
});

void test("retaining a slow success adds no clock or CPU reads beyond the original witness", () => {
  const fast = fixture();
  completeSuccessfulPreparation(fast, "fast", 1000, 1);
  const slow = fixture();
  const witness = completeSuccessfulPreparation(slow, "slow", 1000, 80);
  const clocks = slow.clockReads();
  const cpu = slow.cpuReads();

  assert.equal(clocks, fast.clockReads());
  assert.equal(cpu, fast.cpuReads());
  slow.values.snapshot();
  witness.finish("settled");
  assert.equal(slow.clockReads(), clocks);
  assert.equal(slow.cpuReads(), cpu);
  assert.equal(slow.schedules(), 0);
});

for (const failure of ["throwing", "regressing"] as const) {
  void test(`${failure} completion clocks cannot be published as a slow success`, () => {
    const value = fixture();
    const witness = value.begin();
    value.setNow(1080);
    witness.mark("poolCheckoutStartMs");

    if (failure === "throwing") {
      value.breakClock(true);
    } else {
      value.setNow(1070);
    }

    assert.doesNotThrow(() => witness.finish("settled"));
    value.breakClock(false);
    assert.deepEqual(value.values.snapshot(), []);
  });
}

void test("slow-success annotations reject pending, stopped, failed, unavailable and below-threshold originals", () => {
  const value = fixture();
  completeSuccessfulPreparation(value, "slow", 1000, 80);
  const record = value.values.snapshot()[0];
  assert.ok(record);

  for (const change of [
    { physicalState: "pending", stage: "business", physicalFinishedMs: null },
    { physicalState: "debt" },
    { physicalFinishedMs: 49 },
    { timingUnavailable: true },
    { logicalStopMs: 10, stageAtStop: "business" },
    { failureMs: 10, failureStage: "business" },
    { retainedBecause: "accepted_logical_success" },
  ]) {
    assert.equal(
      postgresPreparationDiagnosticSchema.safeParse({ ...record, ...change }).success,
      false,
    );
  }
});

void test("pre-SQL logical deadline remains pinned while the original acquired ACK and rollback finish later", async () => {
  const value = fixture();
  const witness = value.begin();
  witness.enter("pool_checkout");
  witness.mark("poolCheckoutStartMs");
  value.setNow(1010);
  witness.mark("poolCheckoutEndMs");
  witness.cache(true);
  witness.enter("acquired_ack");
  const ack = deferred<undefined>();
  const rollback = deferred<undefined>();
  const original = (async () => {
    await ack.promise;
    witness.mark("acquiredAckEndMs");
    witness.fail();
    witness.enter("rollback");
    await rollback.promise;
    witness.mark("rollbackEndMs");
    witness.enter("cleanup");
    witness.finish("settled");
    return "ORIGINAL_PHYSICAL_SETTLEMENT";
  })();
  value.setNow(1200);
  witness.stop();
  const before = value.values.snapshot();
  assert.equal(before.length, 1);
  assert.equal(before[0]?.logicalStopMs, 200);
  assert.equal(before[0]?.stageAtStop, "acquired_ack");
  assert.equal(before[0]?.businessDispatchMs, null);
  assert.equal(before[0]?.physicalState, "pending");
  assert.equal(before[0]?.acquiredAckEndMs, null);
  value.setNow(1230);
  ack.resolve(undefined);
  await Promise.resolve();
  assert.equal(value.values.snapshot()[0]?.acquiredAckEndMs, 230);
  value.setNow(1400);
  rollback.resolve(undefined);
  assert.equal(await original, "ORIGINAL_PHYSICAL_SETTLEMENT");
  const after = value.values.snapshot();
  assert.equal(after[0]?.physicalState, "settled");
  assert.equal(after[0]?.physicalFinishedMs, 400);
  assert.equal(after[0]?.rollbackEndMs, 400);
  assert.equal(after[0]?.initialRemainingMs, 200);
  assert.equal(after[0]?.retainedBecause, "deadline");
  assert.equal(after[0]?.sessionCacheHit, true);
  assert.equal(after[0]?.metadataEndMs, null);
  assert.equal(before[0]?.physicalState, "pending");
  assert.equal(before[0]?.acquiredAckEndMs, null);
  assert.ok(Object.isFrozen(before) && Object.isFrozen(before[0]));
  assert.equal(Reflect.set(after[0] ?? {}, "physicalFinishedMs", 999), false);
  assert.doesNotMatch(
    JSON.stringify(after),
    /PRIVATE_TENANT|password|rawError|backendStart|secretKey|SELECT /u,
  );
  assert.equal(value.schedules(), 0);
});

void test("first six logical failures keep their original slots through out-of-order physical completion", () => {
  const value = fixture();
  const originals = Array.from({ length: 8 }, (_, index) => value.begin(`preparation-${index}`));
  const order = [3, 0, 6, 1, 5, 2, 4, 7];
  for (const index of order) {
    const witness = originals[index];
    assert.ok(witness);
    witness.enter("pool_checkout");
    witness.mark("poolCheckoutStartMs");
    witness.fail();
  }
  const before = value.values.snapshot();
  assert.deepEqual(
    before.map((entry) => entry.requestId),
    order.slice(0, 6).map((index) => `preparation-${index}`),
  );
  value.setNow(1100);
  for (const witness of [...originals].reverse()) {
    witness.finish("debt");
  }
  value.begin("later").stop();
  const after = value.values.snapshot();
  assert.deepEqual(
    after.map((entry) => entry.requestId),
    before.map((entry) => entry.requestId),
  );
  assert.ok(
    after.every((entry) => entry.physicalState === "debt" && entry.physicalFinishedMs === 100),
  );
  assert.ok(before.every((entry) => entry.physicalState === "pending"));
  assert.equal(postgresPreparationDiagnosticsSchema.safeParse([...after, after[0]]).success, false);
});

void test("cold stage order, finite bounds and unknown-key rejection are runtime contracts", () => {
  const value = fixture();
  const witness = value.begin("r".repeat(64), "identity");
  const stages = [
    ["pool_checkout", "poolCheckoutStartMs"],
    ["pool_checkout", "poolCheckoutEndMs"],
    ["metadata", "metadataEndMs"],
    ["acquired_ack", "acquiredAckEndMs"],
    ["begin", "beginEndMs"],
    ["tenant_scope", "tenantScopeEndMs"],
    ["business", "businessDispatchMs"],
    ["business", "businessEndMs"],
    ["rollback", "rollbackEndMs"],
  ] as const;
  witness.cache(false);
  for (const [index, [stage, checkpoint]] of stages.entries()) {
    value.setNow(1000 + index);
    witness.enter(stage);
    witness.mark(checkpoint);
  }
  witness.fail();
  witness.finish("settled");
  const record = value.values.snapshot()[0];
  assert.ok(record);
  for (const change of [
    { extra: "PRIVATE" },
    { adapterStartedAtMs: NaN },
    { initialRemainingMs: Infinity },
    { poolCheckoutEndMs: -1 },
    { acquiredAckEndMs: 0 },
    { metadataEndMs: 1, sessionCacheHit: true },
    { beginEndMs: null },
    { physicalFinishedMs: 2 },
    { requestId: "r".repeat(65) },
    { operationId: "o".repeat(257) },
    { stageAtStop: "PRIVATE" },
    { physicalState: "unknown" },
  ]) {
    assert.equal(
      postgresPreparationDiagnosticSchema.safeParse({ ...record, ...change }).success,
      false,
    );
  }
  const maximal = postgresPreparationDiagnosticSchema.parse({
    ...record,
    operationId: "o".repeat(256),
    adapterStartedAtMs: Number.MAX_SAFE_INTEGER,
    initialRemainingMs: -Number.MAX_SAFE_INTEGER,
    ...Object.fromEntries(stages.map(([, checkpoint]) => [checkpoint, Number.MAX_SAFE_INTEGER])),
    failureMs: Number.MAX_SAFE_INTEGER,
    physicalFinishedMs: Number.MAX_SAFE_INTEGER,
    cpu: {
      ...record.cpu,
      poolCheckoutStartUs: Number.MAX_SAFE_INTEGER,
      poolCheckoutEndUs: Number.MAX_SAFE_INTEGER,
      acquiredAckEndUs: Number.MAX_SAFE_INTEGER,
      failureUs: Number.MAX_SAFE_INTEGER,
      physicalFinishedUs: Number.MAX_SAFE_INTEGER,
    },
  });
  assert.ok(
    Buffer.byteLength(JSON.stringify(Array.from({ length: 6 }, () => maximal))) <=
      postgresPreparationDiagnosticsMaxBytes,
  );
});

void test("diagnostic clock and serialization faults cannot throw into the original owner", (t) => {
  const value = fixture();
  const witness = value.begin();
  witness.enter("pool_checkout");
  witness.mark("poolCheckoutStartMs");
  witness.stop();
  value.breakClock(true);
  assert.doesNotThrow(() => {
    witness.mark("poolCheckoutEndMs");
    witness.fail();
    witness.finish("settled");
  });
  value.breakClock(false);
  const record = value.values.snapshot()[0];
  assert.ok(record);
  assert.equal(record.physicalState, "settled");
  assert.equal(record.timingUnavailable, true);
  const stringify = t.mock.method(JSON, "stringify", () => {
    throw new Error("PRIVATE_SERIALIZATION");
  });
  assert.doesNotThrow(() => value.values.snapshot());
  stringify.mock.restore();
  assert.deepEqual(value.values.snapshot(), [record]);
  const regression = value.begin("clock-regression");
  regression.stop();
  value.setNow(999);
  assert.doesNotThrow(() => regression.finish("debt"));
  assert.equal(value.values.snapshot()[1]?.timingUnavailable, true);
  value.begin("not-a-preparation", "root").stop();
  assert.equal(value.values.snapshot().length, 2);
  assert.equal(value.schedules(), 0);
});

void test("preparation schema rejects impossible physical and observation marker pairs", () => {
  const value = fixture();
  value.begin().stop();
  const pending = value.values.snapshot()[0];
  assert.ok(pending);
  for (const change of [
    { physicalFinishedMs: 0 },
    { physicalFinishedMs: 0, timingUnavailable: true },
    { logicalStopMs: 0, stageAtStop: null },
    { logicalStopMs: 0, stageAtStop: null, timingUnavailable: true },
    { failureMs: 0, failureStage: null },
    { failureMs: 0, failureStage: null, timingUnavailable: true },
    { stageAtStop: "finished" },
    { failureMs: 0, failureStage: "finished" },
    { stageAtStop: "adapter", logicalStopMs: null },
    { failureStage: "adapter", failureMs: null },
  ]) {
    assert.equal(
      postgresPreparationDiagnosticSchema.safeParse({ ...pending, ...change }).success,
      false,
    );
  }
  for (const change of [
    { stageAtStop: "adapter", logicalStopMs: null, timingUnavailable: true },
    { failureStage: "adapter", failureMs: null, timingUnavailable: true },
  ]) {
    assert.equal(
      postgresPreparationDiagnosticSchema.safeParse({ ...pending, ...change }).success,
      true,
    );
  }
  const emptyInternal = {
    ...pending,
    retainedBecause: "failure",
    stageAtStop: null,
    logicalStopMs: null,
    failureStage: null,
    failureMs: null,
    physicalFinishedMs: null,
    timingUnavailable: false,
    cpu: { ...pending.cpu, logicalStopUs: null },
  };
  assert.equal(postgresPreparationDiagnosticSchema.safeParse(emptyInternal).success, true);
  const witness = value.begin("still-instrumented");
  witness.fail();
  witness.finish("settled");
  assert.equal(value.values.snapshot().length, 2);
  assert.equal(value.values.snapshot()[1]?.physicalState, "settled");
});

void test("process CPU checkpoints distinguish wall delay and remain immutable through original ACK settlement", async () => {
  const value = fixture();
  const witness = value.begin();
  const ack = deferred<undefined>();

  value.setNow(1090);
  value.setCpu(1001000);
  witness.enter("pool_checkout");
  witness.mark("poolCheckoutStartMs");
  value.setNow(1091);
  value.setCpu(1002000);
  witness.mark("poolCheckoutEndMs");
  witness.cache(true);
  witness.enter("acquired_ack");

  const original = (async () => {
    await ack.promise;
    witness.mark("acquiredAckEndMs");
    witness.fail();
    value.setNow(1300);
    value.setCpu(1008000);
    witness.finish("settled");
  })();

  value.setNow(1200);
  value.setCpu(1003000);
  witness.stop();

  const before = value.values.snapshot()[0];
  assert.ok(before?.cpu);
  assert.equal(before.poolCheckoutStartMs, 90);
  assert.equal(before.cpu.poolCheckoutStartUs, 1000);
  assert.equal(before.cpu.logicalStopUs, 3000);
  assert.equal(before.cpu.acquiredAckEndUs, null);
  assert.equal(before.physicalState, "pending");
  assert.equal(before.cpu.scope, "process_all_threads");
  assert.ok(Object.isFrozen(before.cpu));
  assert.equal(Reflect.set(before.cpu, "logicalStopUs", 999), false);

  value.setNow(1250);
  value.setCpu(1007000);
  ack.resolve(undefined);
  await original;

  const after = value.values.snapshot()[0];
  assert.equal(after?.cpu?.acquiredAckEndUs, 7000);
  assert.equal(after?.cpu?.failureUs, 7000);
  assert.equal(after?.cpu?.physicalFinishedUs, 8000);
  assert.equal(after?.physicalState, "settled");
  assert.equal(before.cpu.acquiredAckEndUs, null);
  assert.equal(before.cpu.physicalFinishedUs, null);
  assert.equal(value.schedules(), 0);
});

void test("process CPU can exceed one thread's elapsed wall time without claiming per-query CPU", () => {
  const value = fixture();
  const witness = value.begin();

  value.setNow(1001);
  value.setCpu(1200000);
  witness.enter("pool_checkout");
  witness.mark("poolCheckoutStartMs");
  witness.fail();
  witness.finish("settled");

  const record = value.values.snapshot()[0];
  assert.equal(record?.poolCheckoutStartMs, 1);
  assert.equal(record?.cpu?.poolCheckoutStartUs, 200000);
  assert.equal(record?.cpu?.unavailable, false);
  assert.equal(record?.cpu?.scope, "process_all_threads");
});

for (const counter of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
  void test(`unavailable initial process CPU ${counter} preserves the original wall witness`, () => {
    const value = fixture();
    value.setCpu(counter);
    const witness = value.begin();

    witness.fail();
    witness.finish("settled");

    const record = value.values.snapshot()[0];
    assert.equal(record?.failureMs, 0);
    assert.equal(record?.physicalState, "settled");
    assert.equal(record?.cpu?.unavailable, true);
    assert.equal(record?.cpu?.failureUs, null);
    assert.equal(value.cpuReads(), 1);
  });
}

void test("regressing or throwing CPU reads cannot alter original ownership or successful wall timing", () => {
  const value = fixture();
  const witness = value.begin();

  value.setCpu(1000010);
  witness.mark("poolCheckoutStartMs");
  value.setCpu(1000009);
  witness.mark("poolCheckoutEndMs");
  value.breakCpu(true);
  assert.doesNotThrow(() => witness.fail());
  value.breakCpu(false);
  value.setCpu(1000020);
  assert.doesNotThrow(() => witness.finish("settled"));

  const record = value.values.snapshot()[0];
  assert.equal(record?.timingUnavailable, false);
  assert.equal(record?.cpu?.unavailable, true);
  assert.equal(record?.cpu?.poolCheckoutStartUs, 10);
  assert.equal(record?.cpu?.poolCheckoutEndUs, null);
  assert.equal(record?.cpu?.failureUs, null);
  assert.equal(record?.cpu?.physicalFinishedUs, 20);
  assert.equal(record?.physicalState, "settled");
});

void test("CPU reads stay idempotent and non-preparation operations receive no witness", () => {
  const value = fixture();
  value.begin("root", "root").fail();
  assert.equal(value.cpuReads(), 0);

  const witness = value.begin();
  witness.mark("poolCheckoutStartMs");
  witness.stop();
  witness.fail();
  witness.finish("settled");
  const reads = value.cpuReads();

  witness.mark("poolCheckoutStartMs");
  witness.stop();
  witness.fail();
  witness.finish("debt");
  assert.equal(value.cpuReads(), reads);
  assert.equal(value.values.snapshot()[0]?.physicalState, "settled");
});

void test("private CPU schema preserves legacy frames and refuses invalid units, scope and marker pairs", () => {
  const value = fixture();
  const witness = value.begin();
  witness.mark("poolCheckoutStartMs");
  witness.mark("poolCheckoutEndMs");
  witness.fail();
  witness.finish("settled");

  const record = value.values.snapshot()[0];
  assert.ok(record?.cpu);
  const legacy = { ...record };
  delete legacy.cpu;
  assert.equal(postgresPreparationDiagnosticSchema.safeParse(legacy).success, true);

  for (const change of [
    { scope: "per_query" },
    { rawError: "PRIVATE" },
    { failureUs: NaN },
    { failureUs: -1 },
    { failureUs: 0.5 },
    { poolCheckoutStartUs: 2, poolCheckoutEndUs: 1 },
    { physicalFinishedUs: 0, failureUs: 1 },
    { failureUs: null },
  ]) {
    assert.equal(
      postgresPreparationDiagnosticSchema.safeParse({
        ...record,
        cpu: { ...record.cpu, ...change },
      }).success,
      false,
    );
  }
});
