import assert from "node:assert/strict";
import test from "node:test";
import {
  ControlAdmissionDiagnostics,
  controlAdmissionDiagnosticSchema,
} from "../src/execution/presentation/node/control-admission-diagnostic.ts";

function queues() {
  return {
    envelopes: { active: 3, queued: 0 },
    readers: { active: 1, queued: 0 },
    operations: { active: 2, queued: 1 },
  };
}

await test("controller diagnostics preserve one immutable rejection while current queue counts advance", () => {
  const diagnostics = new ControlAdmissionDiagnostics();
  const counts = queues();
  const before = diagnostics.snapshot(counts);
  diagnostics.rejected("operation", 101, counts);
  counts.operations.active = 0;
  counts.operations.queued = 0;
  diagnostics.rejected("dispatch", 37, counts);
  const after = diagnostics.snapshot(counts);

  assert.equal(before.firstRejection, null);
  assert.equal(before.queues.operations.active, 2);
  assert.equal(after.queues.operations.active, 0);
  assert.equal(after.firstRejection?.stage, "operation");
  assert.equal(after.firstRejection?.elapsedMs, 101);
  assert.equal(after.firstRejection?.queues.operations.active, 2);
  assert.equal(after.firstRejection?.queues.operations.queued, 1);
  assert.ok(Object.isFrozen(after));
  assert.ok(Object.isFrozen(after.queues.operations));
  assert.ok(Object.isFrozen(after.firstRejection?.queues));
  assert.ok(Buffer.byteLength(JSON.stringify(after)) < 1024);
});

for (const stage of ["envelope", "reader", "operation", "dispatch"] as const) {
  await test(`controller rejection stage ${stage} remains distinct from queue ownership`, () => {
    const diagnostics = new ControlAdmissionDiagnostics();
    diagnostics.rejected(stage, 100, queues());
    const snapshot = diagnostics.snapshot(queues());

    assert.equal(snapshot.firstRejection?.stage, stage);
    assert.equal(snapshot.queues.envelopes.active, 3);
    assert.equal(controlAdmissionDiagnosticSchema.safeParse(snapshot).success, true);
  });
}

await test("control timing retains eight immutable phase spans without changing queue ownership", () => {
  const diagnostics = new ControlAdmissionDiagnostics();
  const before = diagnostics.snapshot(queues());

  for (let index = 0; index < 12; index++) {
    diagnostics.operation({
      kind: "begin_registered",
      operationId: `request:authorization:${index}`,
      envelopeMs: 1,
      queueMs: index,
      dispatchMs: 50,
      totalMs: 51 + index,
      activeAtQueue: 2,
      queuedAtQueue: 1,
      dispatched: true,
    });
  }

  const after = diagnostics.snapshot(queues());
  assert.deepEqual(before.recentSlow, []);
  assert.equal(before.maximumTiming, null);
  assert.deepEqual(
    after.recentSlow?.map((value) => value.queueMs),
    [4, 5, 6, 7, 8, 9, 10, 11],
  );
  assert.equal(after.maximumTiming?.totalMs, 62);
  assert.deepEqual(after.queues, before.queues);
  assert.equal(after.firstRejection, null);
  assert.ok(Object.isFrozen(after.recentSlow));
  assert.ok(Object.isFrozen(after.maximumTiming));
});

await test("invalid control timing and unknown private metadata cannot replace outcomes", () => {
  const diagnostics = new ControlAdmissionDiagnostics();
  const before = diagnostics.snapshot(queues());
  const base = {
    kind: "settle",
    operationId: "request:root:1",
    envelopeMs: 1,
    queueMs: 2,
    dispatchMs: 60,
    totalMs: 63,
    activeAtQueue: 2,
    queuedAtQueue: 1,
    dispatched: true,
  };

  for (const raw of [
    { ...base, body: "private" },
    { ...base, totalMs: Infinity },
    { ...base, queueMs: -1 },
    { ...base, activeAtQueue: 3 },
    { ...base, queuedAtQueue: 17 },
  ]) {
    assert.doesNotThrow(() => diagnostics.operation(raw));
  }

  assert.deepEqual(diagnostics.snapshot(queues()), before);
});

await test("controller admission DTO rejects unknown metadata and unbounded queue or timing values", () => {
  const clean = { queues: queues(), firstRejection: null };
  const invalid = [
    { ...clean, credential: "private-example-credential" },
    { ...clean, queues: { ...queues(), requestBody: "private-body" } },
    { ...clean, queues: { ...queues(), operations: { active: 19, queued: 0 } } },
    { ...clean, queues: { ...queues(), operations: { active: 3, queued: 0 } } },
    { ...clean, queues: { ...queues(), envelopes: { active: 1, queued: 1 } } },
    { ...clean, queues: { ...queues(), readers: { active: 0, queued: 17 } } },
    { ...clean, firstRejection: { stage: "unknown", elapsedMs: 1, queues: queues() } },
    { ...clean, firstRejection: { stage: "operation", elapsedMs: -1, queues: queues() } },
    { ...clean, firstRejection: { stage: "operation", elapsedMs: Infinity, queues: queues() } },
  ];

  for (const value of invalid) {
    assert.equal(controlAdmissionDiagnosticSchema.safeParse(value).success, false);
  }
});
