import assert from "node:assert/strict";
import test from "node:test";
import type { Clock } from "../src/execution/application/ports.ts";
import { SourceFailure } from "../src/execution/application/source-failure.ts";
import { HttpsMilestones } from "../src/execution/infrastructure/http/https-milestones.ts";
import {
  ownControlResponse,
  type OwnedControlResponse,
} from "../src/execution/infrastructure/coordination/control-response.ts";
import { deferred, flush, ManualClock } from "./helpers.ts";

function recordingClock() {
  const manual = new ManualClock();
  const timers = new Set<() => void>();
  const clock: Clock = {
    now: () => manual.now(),
    schedule(callback, delay) {
      const scheduled = () => {
        timers.delete(scheduled);
        callback();
      };
      timers.add(scheduled);
      const stop = manual.schedule(scheduled, delay);

      return () => {
        timers.delete(scheduled);
        stop();
      };
    },
  };

  return { manual, clock, timers };
}

void test("logical control expiry retains the original promise until positively observed closure", async () => {
  const time = recordingClock();
  const source = deferred<unknown>();
  let signal: AbortSignal | undefined;
  let requests = 0;
  const owner = ownControlResponse({
    clock: time.clock,
    deadline: 100,
    request(requestSignal, dispatchDeadline, responseDeadline) {
      requests++;
      signal = requestSignal;
      assert.equal(dispatchDeadline, 100);
      assert.equal(responseDeadline, 350);

      return source.promise;
    },
  });
  const expired = assert.rejects(
    owner.logical,
    (error: unknown) => error instanceof SourceFailure && error.code === "UPSTREAM_TIMEOUT",
  );
  time.manual.advance(100);
  await expired;

  assert.ok(signal);
  assert.equal(signal.aborted, false);
  assert.equal(time.timers.size, 0);

  let closed = false;
  const closing = owner.close();
  const observedClose = closing.then(() => {
    closed = true;
  });
  await flush();

  assert.equal(signal.aborted, true);
  assert.equal(owner.close(), closing);
  assert.equal(closed, false);

  source.resolve({ committed: true });
  await observedClose;

  assert.deepEqual(await owner.completion, { committed: true });
  assert.equal(requests, 1);
  assert.equal(time.timers.size, 0);
});

void test("a delayed timer cannot turn an already expired response into an on-time result", async () => {
  const time = recordingClock();
  const owner = ownControlResponse({
    clock: time.clock,
    deadline: 100,
    request: () => Promise.resolve({ committed: true }),
  });
  time.manual.value = 100;

  await assert.rejects(
    owner.logical,
    (error: unknown) => error instanceof SourceFailure && error.code === "UPSTREAM_TIMEOUT",
  );
  assert.deepEqual(await owner.completion, { committed: true });
  await owner.close();

  assert.equal(time.timers.size, 0);
});

void test("control response close is idempotent even when abort reenters the owner", async () => {
  const time = recordingClock();
  const source = deferred<unknown>();
  const cancellation = new Error("REQUEST_STREAM_CLOSED");
  let reentered: Promise<void> | undefined;
  const owner: OwnedControlResponse = ownControlResponse({
    clock: time.clock,
    deadline: 100,
    request(signal) {
      signal.addEventListener(
        "abort",
        () => {
          reentered = owner.close();
          source.reject(cancellation);
        },
        { once: true },
      );

      return source.promise;
    },
  });
  const logicalRejected = assert.rejects(owner.logical, (error: unknown) => error === cancellation);
  const completionRejected = assert.rejects(
    owner.completion,
    (error: unknown) => error === cancellation,
  );
  const closing = owner.close();

  assert.equal(reentered, closing);
  assert.equal(owner.close(), closing);
  await Promise.all([closing, logicalRejected, completionRejected]);

  assert.equal(time.timers.size, 0);
});

void test("a synchronous request failure remains the original owned error without leaking a deadline timer", async () => {
  const time = recordingClock();
  const original = new Error("REQUEST_CONSTRUCTION_REJECTED");
  const owner = ownControlResponse({
    clock: time.clock,
    deadline: 100,
    request() {
      throw original;
    },
  });
  await Promise.all([
    assert.rejects(owner.logical, (error: unknown) => error === original),
    assert.rejects(owner.completion, (error: unknown) => error === original),
  ]);
  await owner.close();

  assert.equal(time.timers.size, 0);
});

void test("overdue expiry and original completion keep distinct milestones without extending acceptance", async () => {
  const time = { value: 0 };
  let expire: (() => void) | undefined;
  const clock: Clock = {
    now: () => time.value,
    schedule(callback) {
      expire = callback;
      return () => {
        expire = undefined;
      };
    },
  };
  const original = deferred<unknown>();
  const milestones = new HttpsMilestones(clock, 0);
  const owner = ownControlResponse({
    clock,
    deadline: 200,
    milestones,
    request: () => original.promise,
  });
  const rejected = assert.rejects(
    owner.logical,
    (error: unknown) => error instanceof SourceFailure && error.code === "UPSTREAM_TIMEOUT",
  );
  assert.ok(expire);
  time.value = 500;
  expire();
  await rejected;
  const expired = milestones.snapshot();
  assert.ok(expired);
  assert.equal(expired.logicalDeadlineMs, 200);
  assert.equal(expired.observationDeadlineMs, 450);
  assert.equal(expired.logicalExpiryCallbackMs, 500);
  assert.equal(expired.logicalSettledMs, 500);
  assert.equal(expired.originalCompletedMs, null);
  assert.equal(expire, undefined);

  let closed = false;
  const closing = owner.close().then(() => {
    closed = true;
  });
  await flush();
  assert.equal(closed, false);
  time.value = 501;
  original.resolve({ committed: true });
  await closing;
  const completed = milestones.snapshot();
  assert.ok(completed);
  assert.equal(completed.originalCompletedMs, 501);
  assert.equal(expired.originalCompletedMs, null);
  assert.equal(owner.observationDeadline, 450);
});
