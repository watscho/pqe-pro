import assert from "node:assert/strict";
import test from "node:test";
import type { Clock } from "../src/execution/application/ports.ts";
import {
  IntentTimings,
  intentTimingSchema,
  intentTimingSnapshotSchema,
} from "../src/execution/infrastructure/coordination/intent-timing.ts";

class DiagnosticClock implements Clock {
  value = 100;
  broken = false;
  now(): number {
    if (this.broken) {
      throw new Error("DIAGNOSTIC_CLOCK_UNAVAILABLE");
    }
    return this.value;
  }
  schedule(): () => void {
    throw new Error("DIAGNOSTICS_MUST_NOT_CREATE_TIMERS");
  }
}
const correlation = {
  requestId: "request-root",
  operationId: "request-root:authorization:1",
  kind: "authorization" as const,
};

for (const command of ["begin", "begin_registered"] as const) {
  void test(`intent ${command} separates local queue from successful RPC without a lookup`, () => {
    const clock = new DiagnosticClock();
    const recorder = new IntentTimings(clock);
    const scope = recorder.start(command, correlation);
    assert.ok(scope);
    clock.value = 112;
    scope.admitted();
    scope.rpcStarted(113);
    clock.value = 209;
    scope.rpcStopped();
    clock.value = 210;
    scope.finish("success");
    assert.deepEqual(recorder.snapshot(), {
      records: [
        {
          requestId: correlation.requestId,
          operationId: correlation.operationId,
          requestKind: "authorization",
          command,
          outcome: "success",
          queueMs: 12,
          rpcMs: 96,
          lookupMs: null,
          totalMs: 110,
          timingUnavailable: false,
        },
      ],
      omitted: 0,
    });
    scope.finish("uncertain");
    assert.equal(recorder.snapshot().records.length, 1);
  });
}

for (const outcome of ["recovered", "uncertain"] as const) {
  void test(`intent timing preserves separate original RPC and ${outcome} lookup intervals`, () => {
    const clock = new DiagnosticClock();
    const recorder = new IntentTimings(clock);
    const scope = recorder.start("begin_registered", correlation);
    assert.ok(scope);
    clock.value = 103;
    scope.admitted();
    scope.rpcStarted(104);
    clock.value = 204;
    scope.rpcStopped();
    scope.lookupStarted(205);
    clock.value = 245;
    scope.lookupStopped();
    clock.value = 246;
    scope.finish(outcome);
    const record = recorder.snapshot().records[0];
    assert.ok(record);
    assert.equal(record.queueMs, 3);
    assert.equal(record.rpcMs, 100);
    assert.equal(record.lookupMs, 40);
    assert.equal(record.totalMs, 146);
    assert.equal(record.outcome, outcome);
    intentTimingSchema.parse(record);
  });
}

void test("expired intent admission records no RPC or recovery and owns no timer", () => {
  const clock = new DiagnosticClock();
  const recorder = new IntentTimings(clock);
  const scope = recorder.start("begin", correlation);
  assert.ok(scope);
  clock.value = 120;
  scope.rpcStopped();
  scope.lookupStopped();
  scope.finish("not_started");
  assert.deepEqual(
    recorder
      .snapshot()
      .records.map((record) => [record.queueMs, record.rpcMs, record.lookupMs, record.totalMs]),
    [[20, null, null, 20]],
  );
});

void test("intent snapshots copy only bounded correlation and remain immutable after caller mutation", () => {
  const clock = new DiagnosticClock();
  const recorder = new IntentTimings(clock);
  const input = {
    ...correlation,
    get secret() {
      throw new Error("SECRET_MUST_NOT_BE_READ");
    },
  };
  const scope = recorder.start("begin", input);
  assert.ok(scope);
  input.requestId = "changed";
  input.operationId = "changed:authorization:2";
  scope.admitted();
  scope.rpcStarted(100);
  scope.rpcStopped();
  scope.finish("success");
  const first = recorder.snapshot();
  assert.ok(
    Object.isFrozen(first) && Object.isFrozen(first.records) && Object.isFrozen(first.records[0]),
  );
  assert.equal(first.records[0]?.requestId, correlation.requestId);
  assert.equal(Reflect.set(first.records, "0", {}), false);
  assert.doesNotMatch(JSON.stringify(first), /SECRET|changed/u);
});

void test("intent history remains within 32 records and 32 KiB with explicit evictions", () => {
  const clock = new DiagnosticClock();
  const recorder = new IntentTimings(clock);
  const before = recorder.snapshot();
  for (let index = 0; index < 1000; index += 1) {
    const scope = recorder.start("begin_registered", {
      ...correlation,
      operationId: `request-root:authorization:${index + 1}`,
    });
    assert.ok(scope);
    scope.admitted();
    scope.rpcStarted(100);
    scope.rpcStopped();
    scope.finish("success");
  }
  const snapshot = intentTimingSnapshotSchema.parse(recorder.snapshot());
  assert.equal(snapshot.records.length, 32);
  assert.equal(snapshot.omitted, 968);
  assert.equal(snapshot.records[0]?.operationId, "request-root:authorization:969");
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 32768);
  assert.equal(before.records.length, 0);
});

for (const fault of ["throw", "backward", "nan", "infinite", "overflow"] as const) {
  void test(`intent ${fault} clock produces unavailable diagnostic facts without throwing`, () => {
    const clock = new DiagnosticClock();
    const recorder = new IntentTimings(clock);
    const scope = recorder.start("begin", correlation);
    assert.ok(scope);
    if (fault === "throw") {
      clock.broken = true;
    } else if (fault === "backward") {
      clock.value = 99;
    } else if (fault === "nan") {
      clock.value = Number.NaN;
    } else if (fault === "infinite") {
      clock.value = Number.POSITIVE_INFINITY;
    } else {
      clock.value += 86400001;
    }
    scope.admitted();
    scope.rpcStarted(clock.value);
    scope.rpcStopped();
    scope.finish("success");
    const record = recorder.snapshot().records[0];
    assert.ok(record);
    assert.equal(record.timingUnavailable, true);
    assert.deepEqual(
      [record.queueMs, record.rpcMs, record.lookupMs, record.totalMs],
      [null, null, null, null],
    );
  });
}

void test("invalid intent correlation is omitted without reading unrelated context or changing existing records", () => {
  const recorder = new IntentTimings(new DiagnosticClock());
  assert.equal(recorder.start("begin", { ...correlation, requestId: "not a request" }), undefined);
  assert.equal(
    recorder.start("begin", { ...correlation, operationId: "x".repeat(257) }),
    undefined,
  );
  const hostile = {
    ...correlation,
    get requestId(): string {
      throw new Error("SECRET_GETTER");
    },
  };
  assert.equal(recorder.start("begin", hostile), undefined);
  assert.deepEqual(recorder.snapshot(), { records: [], omitted: 3 });
});

void test("external intent timing schemas reject secret fields and impossible phase framing", () => {
  const valid = {
    requestId: correlation.requestId,
    operationId: correlation.operationId,
    requestKind: "authorization",
    command: "begin",
    outcome: "success",
    queueMs: 2,
    rpcMs: 8,
    lookupMs: null,
    totalMs: 10,
    timingUnavailable: false,
  };
  intentTimingSchema.parse(valid);
  for (const change of [
    { credential: "SECRET" },
    { queueMs: -1 },
    { rpcMs: null },
    { lookupMs: 1 },
    { totalMs: 1 },
    { timingUnavailable: true },
    { outcome: "recovered" },
  ]) {
    assert.equal(intentTimingSchema.safeParse({ ...valid, ...change }).success, false);
  }
  assert.equal(
    intentTimingSnapshotSchema.safeParse({ records: [valid], omitted: 0, body: "SECRET" }).success,
    false,
  );
});
