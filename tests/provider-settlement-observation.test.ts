import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import test from "node:test";
import { ProviderSettlementObservation } from "../src/reference-provider/application/settlement-observation.ts";
import {
  providerSettlementTimingSchema,
  providerSettlementViolationSchema,
} from "../src/reference-provider/domain/model.ts";
import { ManualClock } from "./helpers.ts";

class ObservedClock extends ManualClock {
  reads = 0;
  timers = 0;
  fail = false;

  override now(): number {
    this.reads++;
    if (this.fail) {
      throw new Error("PRIVATE_CLOCK_FAILURE");
    }
    return super.now();
  }

  override schedule(callback: () => void, milliseconds: number): () => void {
    this.timers++;
    return super.schedule(callback, milliseconds);
  }
}

void test("provider milestones distinguish abort, business settlement and metadata queue without timers", () => {
  const clock = new ObservedClock();
  clock.value = 100;
  const controller = new AbortController();
  const observation = new ProviderSettlementObservation(clock, 100, controller.signal);
  try {
    observation.mark("beginQueueEnteredMs");
    clock.advance(1);
    observation.mark("beginDispatchedMs");
    clock.advance(1);
    observation.mark("beginSettledMs");
    observation.mark("businessStartedMs");
    clock.advance(8);
    controller.abort();
    clock.advance(2);
    observation.mark("businessSettledMs");
    observation.mark("settlementQueuedMs");
    clock.advance(3);
    observation.mark("settlementDispatchedMs");
    const timing = observation.snapshot();

    assert.deepEqual(providerSettlementTimingSchema.parse(timing), {
      version: 1,
      origin: "received_at",
      beginQueueEnteredMs: 0,
      beginDispatchedMs: 1,
      beginSettledMs: 2,
      businessStartedMs: 2,
      businessSettledMs: 12,
      settlementQueuedMs: 12,
      settlementDispatchedMs: 15,
      logicalStopObservedMs: 10,
      unavailable: false,
    });
    assert.equal(clock.timers, 0);
    assert.equal(Object.isFrozen(timing), true);
    assert.throws(() => Object.assign(timing, { businessSettledMs: 99 }), TypeError);
    clock.advance(20);
    observation.mark("settlementDispatchedMs");
    assert.equal(timing.settlementDispatchedMs, 15);
  } finally {
    observation.dispose();
  }
});

void test("provider observation releases its abort listener and ignores stale marks", () => {
  const clock = new ObservedClock();
  const controller = new AbortController();
  const observation = new ProviderSettlementObservation(clock, 0, controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  observation.mark("beginQueueEnteredMs");
  observation.dispose();
  observation.dispose();
  const reads = clock.reads;

  controller.abort();
  observation.mark("beginDispatchedMs");
  assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  assert.equal(clock.reads, reads);
  assert.equal(observation.snapshot().logicalStopObservedMs, null);
});

void test("an already delivered provider abort has no invented observation timestamp", () => {
  const clock = new ManualClock();
  const controller = new AbortController();
  controller.abort();
  clock.advance(20);
  const observation = new ProviderSettlementObservation(clock, 0, controller.signal);
  try {
    assert.equal(observation.snapshot().logicalStopObservedMs, null);
    assert.equal(observation.snapshot().unavailable, true);
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  } finally {
    observation.dispose();
  }
});

void test("clock failure and regressing provider observations remain explicit and nonthrowing", () => {
  const clock = new ObservedClock();
  const controller = new AbortController();
  const observation = new ProviderSettlementObservation(clock, 0, controller.signal);
  try {
    clock.value = 10;
    observation.mark("beginQueueEnteredMs");
    clock.fail = true;
    assert.doesNotThrow(() => observation.mark("beginDispatchedMs"));
    clock.fail = false;
    clock.value = 9;
    controller.abort();
    const timing = observation.snapshot();

    assert.equal(timing.beginQueueEnteredMs, 10);
    assert.equal(timing.beginDispatchedMs, null);
    assert.equal(timing.logicalStopObservedMs, null);
    assert.equal(timing.unavailable, true);
    assert.equal(providerSettlementTimingSchema.safeParse(timing).success, true);
    assert.doesNotMatch(JSON.stringify(timing), /PRIVATE/u);
  } finally {
    observation.dispose();
  }
});

void test("provider diagnostic schemas preserve legacy records and reject impossible new milestones", () => {
  const legacy = {
    operationId: "a".repeat(64),
    generation: "22222222-2222-4222-8222-222222222222",
    phase: "begin",
    elapsedMs: 10,
    phaseElapsedMs: 10,
    logicalBudgetMs: 5,
    guardMs: 5,
    overdueMs: 0,
    metadataActive: 1,
    metadataQueued: 0,
  };
  assert.equal(providerSettlementViolationSchema.safeParse(legacy).success, true);
  const observation = new ProviderSettlementObservation(
    new ManualClock(),
    0,
    new AbortController().signal,
  );
  try {
    const timing = observation.snapshot();
    assert.equal(
      providerSettlementTimingSchema.safeParse({ ...timing, beginDispatchedMs: 1 }).success,
      false,
    );
    assert.equal(
      providerSettlementTimingSchema.safeParse({
        ...timing,
        beginQueueEnteredMs: 2,
        beginDispatchedMs: 1,
      }).success,
      false,
    );
    assert.equal(
      providerSettlementTimingSchema.safeParse({ ...timing, privateContext: "PRIVATE" }).success,
      false,
    );
    assert.equal(
      providerSettlementViolationSchema.safeParse({
        ...legacy,
        timing: { ...timing, beginQueueEnteredMs: 11 },
      }).success,
      false,
    );
  } finally {
    observation.dispose();
  }
});
