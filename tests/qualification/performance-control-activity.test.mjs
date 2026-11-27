import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as observationBarrier } from "node:timers/promises";
import { ControlActivityHistory } from "../pro/performance/control-activity-history.ts";

function activity() {
  return {
    pid: 123,
    application: "pqe.pro.control",
    role: "pqe_control_writer_1",
    state: "active",
    waitType: "Lock",
    waitEvent: "transactionid",
    queryAgeMs: 75,
    transactionAgeMs: 76,
    blockers: [124],
    operation: "begin",
  };
}

test("history never overlaps reads and close retains the original promise until settlement", async () => {
  let release;
  const original = new Promise((resolve) => {
    release = resolve;
  });
  let calls = 0;
  let now = 10;
  const history = new ControlActivityHistory(
    () => {
      calls++;

      return original;
    },
    () => now,
  );
  history.requestSample();
  for (let index = 0; index < 50; index++) {
    history.requestSample();
  }
  assert.equal(calls, 1);
  assert.deepEqual(history.snapshot(), []);

  let closed = false;
  const closing = history.close().then(() => {
    closed = true;
  });
  await observationBarrier();
  assert.equal(closed, false);
  history.requestSample();
  assert.equal(calls, 1);

  now = 35;
  release([activity()]);
  await closing;
  const frame = history.snapshot()[0];
  assert.equal(frame.sequence, 1);
  assert.equal(frame.elapsedMs, 25);
  assert.equal(frame.result.status, "captured");
  assert.deepEqual(frame.result.value[0].blockers, [124]);
  history.requestSample();
  await history.close();
  assert.equal(calls, 1);
});

test("history keeps exactly the latest 32 copied frames without scheduling background reads", async () => {
  let calls = 0;
  const raw = activity();
  const history = new ControlActivityHistory(() => {
    calls++;

    return Promise.resolve([raw]);
  });
  for (let index = 0; index < 40; index++) {
    history.requestSample();
    await observationBarrier();
  }
  await history.close();
  const frames = history.snapshot();
  assert.equal(calls, 40);
  assert.equal(frames.length, 32);
  assert.equal(frames[0].sequence, 9);
  assert.equal(frames[31].sequence, 40);
  raw.blockers.push(125);
  frames[0].result.value[0].blockers.push(126);
  assert.deepEqual(history.snapshot()[0].result.value[0].blockers, [124]);
  await observationBarrier();
  assert.equal(calls, 40);
});

test("failed and invalid samples remain finite facts without inspecting errors or making retries", async () => {
  let inspected = false;
  let calls = 0;
  const error = Object.defineProperty({}, "message", {
    get() {
      inspected = true;
      throw new Error("SECRET_ERROR");
    },
  });
  const inputs = [
    () => Promise.reject(error),
    () => Promise.resolve([{ ...activity(), query: "SECRET_SQL" }]),
    () => Promise.resolve([activity()]),
  ];
  const history = new ControlActivityHistory(() => {
    const read = inputs[calls++];

    return read();
  });
  for (let index = 0; index < inputs.length; index++) {
    history.requestSample();
    await observationBarrier();
  }
  await history.close();
  const frames = history.snapshot();
  assert.deepEqual(
    frames.map((frame) => frame.result.status),
    ["capture_failed", "validation_failed", "captured"],
  );
  assert.equal(calls, 3);
  assert.equal(inspected, false);
  assert.equal(JSON.stringify(frames).includes("SECRET"), false);
});

test("activity and blocker overflow fail validation instead of truncating unknown ownership", async () => {
  for (const rows of [
    Array.from({ length: 13 }, (_, index) => ({ ...activity(), pid: 123 + index })),
    [{ ...activity(), blockers: Array.from({ length: 13 }, (_, index) => index) }],
    [{ ...activity(), blockers: [-1] }],
  ]) {
    const history = new ControlActivityHistory(() => Promise.resolve(rows));
    history.requestSample();
    await history.close();
    assert.deepEqual(history.snapshot()[0].result, { status: "validation_failed", value: null });
  }
});

test("unexpected observation-clock failure closes evidence rather than publishing invalid frames", async () => {
  let now = 10;
  const history = new ControlActivityHistory(
    () => Promise.resolve([activity()]),
    () => now,
  );
  history.requestSample();
  now = 5;
  await assert.rejects(history.close(), { message: "CONTROL_ACTIVITY_HISTORY_FAILED" });
  assert.throws(() => history.snapshot(), { message: "CONTROL_ACTIVITY_HISTORY_FAILED" });
});

test("final history publishes after close in sequence and keeps every record within the unchanged writer cap", async () => {
  const rows = Array.from({ length: 12 }, (_, index) => ({
    ...activity(),
    pid: 123 + index,
    waitType: "W".repeat(128),
    waitEvent: "E".repeat(128),
    blockers: Array.from({ length: 12 }, (_, blocker) => 1000 + blocker),
    queryAgeMs: Number.MAX_SAFE_INTEGER,
    transactionAgeMs: Number.MAX_SAFE_INTEGER,
  }));
  const history = new ControlActivityHistory(() => Promise.resolve(rows));
  history.requestSample();
  await observationBarrier();
  history.requestSample();
  await history.close();
  const published = [];
  await history.publish("final", async (record) => {
    assert.ok(Buffer.byteLength(JSON.stringify(record) + "\n") <= 65536);
    published.push(record);
  });
  assert.deepEqual(
    published.map(({ type, stage, sequence, result }) => ({
      type,
      stage,
      sequence,
      status: result.status,
    })),
    [
      { type: "control_activity_frame", stage: "final", sequence: 1, status: "captured" },
      { type: "control_activity_frame", stage: "final", sequence: 2, status: "captured" },
    ],
  );
});

test("publication preserves sink failure without retrying or discarding retained frames", async () => {
  const history = new ControlActivityHistory(() => Promise.resolve([activity()]));
  history.requestSample();
  await history.close();
  let calls = 0;
  const failure = new Error("OWNED_WRITER_FAILURE");
  await assert.rejects(
    history.publish("final", () => {
      calls++;

      return Promise.reject(failure);
    }),
    (error) => error === failure,
  );
  assert.equal(calls, 1);
  assert.equal(history.snapshot().length, 1);
});
