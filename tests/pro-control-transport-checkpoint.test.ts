import assert from "node:assert/strict";
import test from "node:test";
import { captureControlTransportCheckpoint } from "./pro/performance/control-transport-checkpoint.ts";
import { HttpsMilestones } from "../src/execution/infrastructure/http/https-milestones.ts";
import { ControlAdmissionDiagnostics } from "../src/execution/presentation/node/control-admission-diagnostic.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

const generations = [
  "00000000-0000-4000-8000-000000000001",
  "00000000-0000-4000-8000-000000000002",
  "00000000-0000-4000-8000-000000000003",
] as const;

function workerMetrics() {
  const clock = new ManualClock();
  const trace = new HttpsMilestones(clock, 0);
  trace.budgets(200, 450);
  trace.mark("logicalTimerArmedMs");
  const milestones = trace.snapshot();
  assert.ok(milestones);
  const observation = {
    timing: {
      requestId: "request",
      operationId: "request:authorization:1",
      requestKind: "authorization",
      command: "begin_registered",
      outcome: "uncertain",
      queueMs: 0,
      rpcMs: 0,
      lookupMs: 0,
      totalMs: 0,
      timingUnavailable: false,
    },
    milestones,
  };

  return {
    privateRawBody: "SECRET_WORKER_BODY",
    resources: {
      authorityIntentTimings: {
        records: [],
        omitted: 0,
        maximumTransport: observation,
        firstUncertainTransport: observation,
      },
    },
  };
}

function controlMetrics() {
  const diagnostic = new ControlAdmissionDiagnostics();
  diagnostic.operation({
    kind: "begin_registered",
    operationId: "request:authorization:1",
    commandId: generations[0],
    envelopeMs: 1,
    queueMs: 2,
    dispatchMs: 3,
    totalMs: 6,
    activeAtQueue: 1,
    queuedAtQueue: 0,
    dispatched: true,
  });

  return {
    rawPrivateStore: "SECRET_CONTROL_BODY",
    server: diagnostic.snapshot({
      envelopes: { active: 0, queued: 0 },
      readers: { active: 0, queued: 0 },
      operations: { active: 0, queued: 0 },
    }),
  };
}

void test("post-traffic checkpoint captures one complete sanitized three-worker and controller batch", async () => {
  let reads = 0;
  const readers = generations.map((generation) => ({
    generation,
    read: async () => {
      reads++;
      return workerMetrics();
    },
  }));
  const result = await captureControlTransportCheckpoint(readers, async () => {
    reads++;
    return controlMetrics();
  });
  assert.equal(result.status, "captured");
  assert.equal(reads, 4);
  assert.ok("workers" in result);
  assert.deepEqual(
    result.workers.map((worker) => worker.generation),
    generations,
  );
  assert.equal(result.workers.length, 3);
  assert.ok(result.workers.every((worker) => worker.transport.maximumTransport !== undefined));
  assert.doesNotMatch(JSON.stringify(result), /SECRET|rawPrivateStore|privateRawBody/u);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) < 60000);
});

void test("duplicate or incomplete generation batches perform no observation I/O", async () => {
  for (const ids of [[generations[0], generations[0], generations[2]], generations.slice(0, 2)]) {
    let reads = 0;
    const result = await captureControlTransportCheckpoint(
      ids.map((generation) => ({
        generation,
        read: async () => {
          reads++;
          return workerMetrics();
        },
      })),
      async () => {
        reads++;
        return controlMetrics();
      },
    );
    assert.equal(result.status, "validation_failed");
    assert.equal(reads, 0);
    assert.equal("workers" in result, false);
  }
});

void test("a failed observation read waits for every original reader before returning no partial payload", async () => {
  const held = deferred<unknown>();
  let reads = 0;
  let completed = false;
  const running = captureControlTransportCheckpoint(
    generations.map((generation, index) => ({
      generation,
      read: async () => {
        reads++;
        return index === 2 ? await held.promise : workerMetrics();
      },
    })),
    async () => {
      reads++;
      throw new Error("SECRET_READ_FAILURE");
    },
  ).then((value) => {
    completed = true;
    return value;
  });
  await flush();
  assert.equal(reads, 4);
  assert.equal(completed, false);
  held.resolve(workerMetrics());
  const result = await running;
  assert.equal(result.status, "capture_failed");
  assert.equal("workers" in result, false);
  assert.equal("control" in result, false);
  assert.doesNotMatch(JSON.stringify(result), /SECRET/u);
});

void test("one missing or corrupt worker snapshot rejects the whole batch without serializing raw metadata", async () => {
  for (const invalid of [
    { resources: { authorityIntentTimings: { records: [], omitted: 0 } } },
    {
      resources: {
        authorityIntentTimings: {
          ...workerMetrics().resources.authorityIntentTimings,
          maximumTransport: {
            ...workerMetrics().resources.authorityIntentTimings.maximumTransport,
            token: "SECRET_TOKEN",
          },
        },
      },
    },
  ]) {
    const result = await captureControlTransportCheckpoint(
      generations.map((generation, index) => ({
        generation,
        read: async () => (index === 1 ? invalid : workerMetrics()),
      })),
      async () => controlMetrics(),
    );
    assert.equal(result.status, "validation_failed");
    assert.equal("workers" in result, false);
    assert.doesNotMatch(JSON.stringify(result), /SECRET/u);
  }
});
