import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { performance } from "node:perf_hooks";
import test, { type TestContext } from "node:test";
import { boundary, callContext, TaskFailure } from "../src/execution/application/task-boundary.ts";
import { systemClock } from "../src/execution/infrastructure/clock.ts";
import { systemClock as legacyClock } from "../src/execution/infrastructure/resources.ts";
import { systemClock as publicClock } from "../src/exports/node.ts";

function fixture(t: TestContext) {
  let monotonicMs = 100;

  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => monotonicMs);

  return {
    setMonotonic(value: number) {
      monotonicMs = value;
    },
    wakeAt(value: number, nativeElapsedMs: number) {
      monotonicMs = value;
      t.mock.timers.tick(nativeElapsedMs);
    },
  };
}

void test("Production Node export and legacy resources share the immutable runtime clock", () => {
  assert.equal(publicClock, systemClock);
  assert.equal(legacyClock, systemClock);
  assert.equal(Object.isFrozen(systemClock), true);
});

void test("Node clock withholds a fractional timer callback until its monotonic target", (t) => {
  const clock = fixture(t);
  const deliveredAt: number[] = [];

  systemClock.schedule(() => deliveredAt.push(systemClock.now()), 5.9);
  clock.wakeAt(105.5, 6);
  assert.deepEqual(deliveredAt, []);

  clock.wakeAt(105.9, 1);
  assert.deepEqual(deliveredAt, [105.9]);

  clock.wakeAt(200, 100);
  assert.deepEqual(deliveredAt, [105.9]);
});

void test("Node clock preserves one absolute target across repeated early wakeups", (t) => {
  const clock = fixture(t);
  const deliveredAt: number[] = [];

  systemClock.schedule(() => deliveredAt.push(systemClock.now()), 5.9);
  clock.wakeAt(102, 6);
  clock.wakeAt(104, 4);
  assert.deepEqual(deliveredAt, []);

  clock.wakeAt(105.9, 2);
  assert.deepEqual(deliveredAt, [105.9]);
});

void test("Node clock cancellation clears the latest rearmed native timer exactly once", (t) => {
  const clock = fixture(t);
  const armed = t.mock.method(globalThis, "setTimeout");
  const cleared = t.mock.method(globalThis, "clearTimeout");
  let delivered = 0;

  const cancel = systemClock.schedule(() => delivered++, 5.9);
  clock.wakeAt(105.5, 6);
  assert.equal(armed.mock.callCount(), 2);

  const latestTimer = armed.mock.calls.at(-1);
  assert.ok(latestTimer);

  cancel();
  cancel();
  assert.equal(cleared.mock.callCount(), 1);
  assert.equal(cleared.mock.calls[0]?.arguments[0], latestTimer.result);

  clock.wakeAt(200, 100);
  assert.equal(delivered, 0);
  assert.equal(cleared.mock.callCount(), 1);
});

void test("Node clock cancellation before the first wakeup prevents delivery", (t) => {
  const clock = fixture(t);
  let delivered = 0;

  const cancel = systemClock.schedule(() => delivered++, 5.9);
  cancel();
  cancel();
  clock.wakeAt(200, 100);

  assert.equal(delivered, 0);
});

void test("Node clock delivers a late callback once and cancellation remains harmless", (t) => {
  const clock = fixture(t);
  const cleared = t.mock.method(globalThis, "clearTimeout");
  const deliveredAt: number[] = [];

  const cancel = systemClock.schedule(() => deliveredAt.push(systemClock.now()), 5.9);
  clock.wakeAt(120, 20);
  cancel();
  cancel();
  clock.wakeAt(200, 100);

  assert.deepEqual(deliveredAt, [120]);
  assert.equal(cleared.mock.callCount(), 0);
});

for (const delayMs of [0, -5]) {
  void test(`Node clock keeps delay ${delayMs} asynchronous`, (t) => {
    const clock = fixture(t);
    let delivered = 0;

    systemClock.schedule(() => delivered++, delayMs);
    assert.equal(delivered, 0);

    clock.wakeAt(100, 1);
    assert.equal(delivered, 1);
  });
}

void test("Node clock chunks a long interval without native overflow or an early callback", (t) => {
  const clock = fixture(t);
  const nativeMaximum = 2_147_483_647;
  const delayMs = nativeMaximum + 5.9;
  const dueAtMs = 100 + delayMs;
  const deliveredAt: number[] = [];

  systemClock.schedule(() => deliveredAt.push(systemClock.now()), delayMs);
  clock.wakeAt(100 + nativeMaximum, nativeMaximum);
  assert.deepEqual(deliveredAt, []);

  clock.wakeAt(dueAtMs, 6);
  assert.deepEqual(deliveredAt, [dueAtMs]);
});

void test("Node clock rejects nonfinite or overflowing intervals before arming a timer", (t) => {
  const clock = fixture(t);
  const armed = t.mock.method(globalThis, "setTimeout");

  for (const delayMs of [NaN, Infinity, -Infinity]) {
    assert.throws(() => systemClock.schedule(() => undefined, delayMs), {
      name: "RangeError",
      message: "INVALID_TIMER_DELAY",
    });
  }

  clock.setMonotonic(Number.MAX_VALUE);
  assert.throws(() => systemClock.schedule(() => undefined, Number.MAX_VALUE), {
    name: "RangeError",
    message: "INVALID_TIMER_DELAY",
  });
  assert.equal(armed.mock.callCount(), 0);
});

void test("Node deadline boundary ignores early wakeup and still rejects work at the original deadline", (t) => {
  const clock = fixture(t);
  const parent = new AbortController();
  const task = boundary(systemClock, 105.9, parent.signal, "ROOT_DEADLINE");
  const context = callContext({
    requestId: "clock-request",
    operationId: "clock-operation",
    tenantId: "clock-tenant",
    kind: "root",
    signal: task.signal,
    clock: systemClock,
    deadlineAtMs: 105.9,
  });

  clock.wakeAt(105.5, 6);
  assert.equal(task.signal.aborted, false);
  assert.doesNotThrow(() => context.throwIfExpired());

  clock.setMonotonic(105.9);
  assert.equal(task.signal.aborted, false);
  assert.throws(
    () => context.throwIfExpired(),
    (error: unknown) => error instanceof TaskFailure && error.code === "DEADLINE_EXCEEDED",
  );

  clock.wakeAt(105.9, 1);
  assert.equal(task.signal.aborted, true);
  assert.deepEqual(task.signal.reason, new TaskFailure("ROOT_DEADLINE"));
  task.dispose();
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
});

void test("Node deadline disposal after an early wakeup removes its timer and parent listener", (t) => {
  const clock = fixture(t);
  const parent = new AbortController();
  const task = boundary(systemClock, 105.9, parent.signal, "ROOT_DEADLINE");

  assert.equal(getEventListeners(parent.signal, "abort").length, 1);
  clock.wakeAt(105.5, 6);
  task.dispose();
  task.dispose();
  clock.wakeAt(200, 100);
  parent.abort(new Error("PARENT_CANCELLED"));

  assert.equal(task.signal.aborted, false);
  assert.equal(getEventListeners(parent.signal, "abort").length, 0);
});
