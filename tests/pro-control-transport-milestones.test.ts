import assert from "node:assert/strict";
import test from "node:test";
import type { Clock } from "../src/execution/application/ports.ts";
import {
  HttpsMilestones,
  httpsMilestonesSchema,
} from "../src/execution/infrastructure/http/https-milestones.ts";
import {
  ControlResponseMilestones,
  controlResponseMilestonesSchema,
} from "../src/execution/presentation/node/control-response-milestones.ts";
import { ControlAdmissionDiagnostics } from "../src/execution/presentation/node/control-admission-diagnostic.ts";
import {
  IntentTimings,
  intentTimingSnapshotSchema,
} from "../src/execution/infrastructure/coordination/intent-timing.ts";
import { ManualClock } from "./helpers.ts";

function completedTransport(clock: ManualClock, duration: number, reused = false) {
  const origin = clock.now();
  const trace = new HttpsMilestones(clock, origin);
  trace.budgets(origin + 200, origin + 450);
  trace.mark("requestCreatedMs");
  trace.mark("logicalTimerArmedMs");
  trace.socket(reused);
  trace.mark("tlsReadyMs");
  trace.mark("dispatchAttemptedMs");
  trace.mark("requestFinishedMs");
  clock.value = origin + duration - 2;
  trace.mark("responseHeadersMs");
  clock.value++;
  trace.mark("decodedBodyEndedMs");
  clock.value++;
  trace.mark("requestClosedMs");
  trace.mark("originalCompletedMs");
  trace.mark("logicalSettledMs");

  return trace;
}

void test("transport offsets separate emission, response decoding and request closure without peer claims", () => {
  const clock = new ManualClock();
  const trace = completedTransport(clock, 40, true);
  const value = trace.snapshot();
  assert.ok(value);
  assert.equal(value.reusedSocket, true);
  assert.equal(value.responseHeadersMs, 38);
  assert.equal(value.decodedBodyEndedMs, 39);
  assert.equal(value.requestClosedMs, 40);
  assert.equal(value.logicalExpiryCallbackMs, null);
  assert.equal(value.logicalDeadlineMs, 200);
  assert.equal(value.observationDeadlineMs, 450);
  assert.ok(Object.isFrozen(value));
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 2048);
});

void test("absent emission remains absent and a detached snapshot never changes afterward", () => {
  const clock = new ManualClock();
  const trace = new HttpsMilestones(clock, 0);
  trace.mark("requestCreatedMs");
  const before = trace.snapshot();
  assert.ok(before);
  clock.value = 5;
  trace.mark("requestClosedMs");
  const after = trace.snapshot();
  assert.ok(after);
  assert.equal(before.requestClosedMs, null);
  assert.equal(after.requestClosedMs, 5);
  assert.equal(after.dispatchAttemptedMs, null);
  assert.equal(after.responseHeadersMs, null);
});

void test("transport schema rejects impossible ordering, unbounded values and raw metadata", () => {
  const value = completedTransport(new ManualClock(), 40).snapshot();
  assert.ok(value);
  for (const raw of [
    { ...value, token: "SECRET" },
    { ...value, responseHeadersMs: -1 },
    { ...value, requestClosedMs: Infinity },
    { ...value, decodedBodyEndedMs: 37 },
    { ...value, tlsReadyMs: null },
    { ...value, logicalDeadlineMs: 451 },
    { ...value, observationDeadlineMs: null },
    { ...value, unavailable: true },
  ]) {
    assert.equal(httpsMilestonesSchema.safeParse(raw).success, false);
  }
});

for (const failure of ["throw", "reverse", "nan", "overflow", "budget"] as const) {
  void test(`transport observation ${failure} becomes unavailable without creating timers or replacing work`, () => {
    const clock = new ManualClock();
    let now = 10;
    const diagnosticClock: Clock = {
      now() {
        if (failure === "throw") {
          throw new Error("SECRET_CLOCK_DETAIL");
        }
        return now;
      },
      schedule() {
        throw new Error("RECORDER_MUST_NOT_SCHEDULE");
      },
    };
    const trace = new HttpsMilestones(diagnosticClock, 10);
    if (failure === "reverse") {
      now = 9;
    } else if (failure === "nan") {
      now = NaN;
    } else if (failure === "overflow") {
      now = 86400011;
    } else if (failure === "budget") {
      trace.budgets(20, 19);
    }
    assert.doesNotThrow(() => trace.mark("requestCreatedMs"));
    const value = trace.snapshot();
    assert.ok(value);
    assert.equal(value.unavailable, true);
    assert.equal(value.requestCreatedMs, null);
    assert.doesNotMatch(JSON.stringify(value), /SECRET/u);
    assert.equal(clock.now(), 0);
  });
}

void test("intent rings retain one first uncertain transport and an independent maximum after eviction", () => {
  const clock = new ManualClock();
  const recorder = new IntentTimings(clock);
  for (let index = 0; index < 40; index++) {
    const scope = recorder.start("begin_registered", {
      requestId: "request",
      operationId: `request:authorization:${index}`,
      kind: "authorization",
    });
    assert.ok(scope);
    scope.admitted();
    scope.rpcStarted(clock.now());
    let duration = 20 + index;
    if (index === 0) {
      duration = 150;
    } else if (index === 39) {
      duration = 250;
    }
    const trace = completedTransport(clock, duration);
    scope.rpcStopped();
    if (index === 0 || index === 39) {
      scope.lookupStarted(clock.now());
      scope.lookupStopped();
      scope.finish("uncertain", trace.snapshot());
    } else {
      scope.finish("success", trace.snapshot());
    }
  }
  const value = recorder.snapshot();
  intentTimingSnapshotSchema.parse(value);
  assert.equal(value.records.length, 32);
  assert.equal(value.omitted, 8);
  assert.equal(value.maximumTransport?.timing.operationId, "request:authorization:39");
  assert.equal(value.firstUncertainTransport?.timing.operationId, "request:authorization:0");
  assert.ok(Object.isFrozen(value.firstUncertainTransport?.timing));
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 32768);
});

void test("server response lifecycle distinguishes attempted send from finish and close", () => {
  const clock = new ManualClock();
  const observations: unknown[] = [];
  const trace = new ControlResponseMilestones(clock, 0, (value) => observations.push(value));
  clock.value = 10;
  trace.send("committed", false);
  clock.value = 20;
  trace.mark("handlerFinishedMs");
  const pending = trace.snapshot();
  assert.ok(pending);
  assert.equal(pending.finishMs, null);
  clock.value = 70;
  trace.mark("finishMs");
  clock.value = 75;
  trace.mark("closeMs");
  const complete = trace.snapshot();
  assert.ok(complete);
  assert.equal(complete.sendMs, 10);
  assert.equal(complete.finishMs, 70);
  assert.equal(complete.closeMs, 75);
  assert.equal(complete.replyDisposition, "committed");
  assert.equal(pending.finishMs, null);
  assert.equal(observations.length, 4);
  assert.equal(
    controlResponseMilestonesSchema.safeParse({ ...complete, finishMs: 76 }).success,
    false,
  );
});

void test("server response observation failure preserves the original owner and skipped-send facts", () => {
  const clock = new ManualClock();
  const trace = new ControlResponseMilestones(clock, 0, () => {
    throw new Error("SECRET_OBSERVER_FAILURE");
  });
  assert.doesNotThrow(() => trace.send("uncertain", true));
  assert.doesNotThrow(() => trace.mark("closeMs"));
  const value = trace.snapshot();
  assert.ok(value);
  assert.equal(value.sendState, "skipped");
  assert.equal(value.replyDisposition, "uncertain");
  assert.equal(value.unavailable, true);
  assert.doesNotMatch(JSON.stringify(value), /SECRET/u);
});

void test("legacy response observations omit CPU without an injected port", () => {
  const clock = new ManualClock();
  const trace = new ControlResponseMilestones(clock, 0, () => undefined);

  trace.send("committed", false);
  clock.value = 10;
  trace.mark("handlerFinishedMs");

  const value = trace.snapshot();

  assert.ok(value);
  assert.equal(Object.hasOwn(value, "cpu"), false);
  assert.equal(controlResponseMilestonesSchema.safeParse(value).success, true);
});

void test("response CPU uses only the first send and handler markers without rewriting snapshots", () => {
  const clock = new ManualClock();
  let cpu = 10000;
  let reads = 0;
  const trace = new ControlResponseMilestones(
    clock,
    0,
    () => undefined,
    () => {
      reads++;

      return cpu;
    },
  );

  assert.equal(reads, 0);
  clock.value = 10;
  trace.send("committed", false);

  const pending = trace.snapshot();

  assert.ok(pending);
  assert.deepEqual(pending.cpu, {
    scope: "process_all_threads",
    sendToHandlerFinishedUs: null,
    unavailable: false,
  });
  assert.equal(reads, 1);

  cpu = 10600;
  clock.value = 223;
  trace.mark("handlerFinishedMs", 223);

  const completed = trace.snapshot();

  assert.ok(completed);
  assert.ok(completed.handlerFinishedMs !== null);
  assert.ok(completed.sendMs !== null);
  assert.equal(completed.handlerFinishedMs - completed.sendMs, 213);
  assert.deepEqual(completed.cpu, {
    scope: "process_all_threads",
    sendToHandlerFinishedUs: 600,
    unavailable: false,
  });
  assert.ok(Object.isFrozen(completed.cpu));
  assert.equal(pending.cpu?.sendToHandlerFinishedUs, null);

  cpu = 999999;
  trace.send("uncertain", true);
  trace.mark("handlerFinishedMs");
  clock.value = 224;
  trace.mark("finishMs");
  clock.value = 225;
  trace.mark("closeMs");

  const final = trace.snapshot();

  assert.ok(final);
  assert.equal(final.cpu?.sendToHandlerFinishedUs, 600);
  assert.equal(final.replyDisposition, "committed");
  assert.equal(reads, 2);
});

void test("process response CPU permits zero and multiple-thread totals without claiming request CPU", () => {
  for (const delta of [0, 500000]) {
    const clock = new ManualClock();
    let cpu = 0;
    const trace = new ControlResponseMilestones(
      clock,
      0,
      () => undefined,
      () => cpu,
    );

    trace.send("committed", false);
    cpu = delta;
    clock.value = 1;
    trace.mark("handlerFinishedMs");

    const value = trace.snapshot();

    assert.ok(value);
    assert.ok(value.cpu);
    assert.equal(value.cpu?.sendToHandlerFinishedUs, delta);
    assert.equal(value.cpu.scope, "process_all_threads");
    assert.equal(value.cpu.unavailable, false);
  }
});

void test("invalid initial CPU observations remain unavailable without changing wall or skipped-send facts", () => {
  for (const read of [
    ...[NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER + 1].map((value) => () => value),
    () => {
      throw new Error("SECRET_CPU_FAILURE");
    },
  ]) {
    const clock = new ManualClock();
    let reads = 0;
    const trace = new ControlResponseMilestones(
      clock,
      0,
      () => undefined,
      () => {
        reads++;

        return read();
      },
    );

    assert.doesNotThrow(() => trace.send("uncertain", true));
    clock.value = 213;
    assert.doesNotThrow(() => trace.mark("handlerFinishedMs"));

    const value = trace.snapshot();

    assert.ok(value);
    assert.equal(value.unavailable, false);
    assert.equal(value.handlerFinishedMs, 213);
    assert.equal(value.sendState, "skipped");
    assert.deepEqual(value.cpu, {
      scope: "process_all_threads",
      sendToHandlerFinishedUs: null,
      unavailable: true,
    });
    assert.equal(reads, 1);
    assert.doesNotMatch(JSON.stringify(value), /SECRET/u);
  }
});

void test("invalid final CPU observations cannot change valid wall timing or retry the observer", () => {
  for (const read of [
    ...[99, NaN, Infinity, -1, 100.5, Number.MAX_SAFE_INTEGER + 1].map((value) => () => value),
    () => {
      throw new Error("SECRET_CPU_FAILURE");
    },
  ]) {
    const clock = new ManualClock();
    let reads = 0;
    const trace = new ControlResponseMilestones(
      clock,
      0,
      () => undefined,
      () => {
        reads++;

        return reads === 1 ? 100 : read();
      },
    );

    trace.send("committed", false);
    clock.value = 213;
    assert.doesNotThrow(() => trace.mark("handlerFinishedMs"));
    assert.doesNotThrow(() => trace.mark("handlerFinishedMs"));

    const value = trace.snapshot();

    assert.ok(value);
    assert.equal(value.unavailable, false);
    assert.equal(value.handlerFinishedMs, 213);
    assert.ok(value.cpu);
    assert.equal(value.cpu?.unavailable, true);
    assert.equal(value.cpu.sendToHandlerFinishedUs, null);
    assert.equal(reads, 2);
    assert.doesNotMatch(JSON.stringify(value), /SECRET/u);
  }
});

void test("CPU response annotations reject unknown data and impossible completion marker combinations", () => {
  const base = {
    sendMs: 1,
    handlerFinishedMs: 2,
    finishMs: 3,
    closeMs: 4,
    sendState: "attempted",
    replyDisposition: "committed",
    sendCalls: 1,
    unavailable: false,
    cpu: { scope: "process_all_threads", sendToHandlerFinishedUs: 100, unavailable: false },
  };

  assert.equal(controlResponseMilestonesSchema.safeParse(base).success, true);

  for (const raw of [
    { ...base, cpu: { ...base.cpu, credential: "SECRET" } },
    { ...base, cpu: { ...base.cpu, scope: "request" } },
    { ...base, cpu: { ...base.cpu, sendToHandlerFinishedUs: -1 } },
    { ...base, cpu: { ...base.cpu, sendToHandlerFinishedUs: 0.5 } },
    { ...base, cpu: { ...base.cpu, sendToHandlerFinishedUs: null } },
    { ...base, cpu: { ...base.cpu, unavailable: true } },
    { ...base, handlerFinishedMs: null },
    { ...base, handlerFinishedMs: 0 },
    { ...base, sendMs: null },
    { ...base, sendCalls: 0 },
    {
      ...base,
      unavailable: true,
      sendMs: null,
      handlerFinishedMs: null,
      finishMs: null,
      closeMs: null,
      sendState: "pending",
      sendCalls: 0,
    },
  ]) {
    assert.equal(controlResponseMilestonesSchema.safeParse(raw).success, false);
  }
});

void test("wall observer failure does not disguise independent valid process CPU", () => {
  const clock = new ManualClock();
  let cpu = 10;
  const trace = new ControlResponseMilestones(
    clock,
    0,
    () => {
      throw new Error("SECRET_CALLBACK_FAILURE");
    },
    () => cpu,
  );

  assert.doesNotThrow(() => trace.send("committed", false));
  cpu = 1010;
  clock.value = 20;
  assert.doesNotThrow(() => trace.mark("handlerFinishedMs"));

  const value = trace.snapshot();

  assert.ok(value);
  assert.equal(value.unavailable, true);
  assert.equal(value.sendMs, null);
  assert.equal(value.handlerFinishedMs, null);
  assert.ok(value.cpu);
  assert.equal(value.cpu?.unavailable, false);
  assert.equal(value.cpu.sendToHandlerFinishedUs, 1000);
  assert.doesNotMatch(JSON.stringify(value), /SECRET/u);
});

void test("response CPU stays immutable inside the existing eight-record controller journal", () => {
  const diagnostics = new ControlAdmissionDiagnostics();
  const response = {
    sendMs: 10,
    handlerFinishedMs: 60,
    finishMs: null,
    closeMs: null,
    sendState: "attempted",
    replyDisposition: "committed",
    sendCalls: 1,
    unavailable: false,
    cpu: { scope: "process_all_threads", sendToHandlerFinishedUs: 1000, unavailable: false },
  };

  for (let index = 0; index < 12; index++) {
    diagnostics.operation({
      kind: "begin",
      operationId: `request:delivery:${index}`,
      response,
      envelopeMs: 1,
      queueMs: index,
      dispatchMs: 60,
      totalMs: 61 + index,
      activeAtQueue: 1,
      queuedAtQueue: 0,
      dispatched: true,
    });
  }

  response.cpu.sendToHandlerFinishedUs = 999999;

  const value = diagnostics.snapshot({
    envelopes: { active: 0, queued: 0 },
    readers: { active: 0, queued: 0 },
    operations: { active: 0, queued: 0 },
  });

  assert.equal(value.recentSlow?.length, 8);
  assert.equal(value.maximumTiming?.response?.cpu?.sendToHandlerFinishedUs, 1000);
  assert.ok(Object.isFrozen(value.maximumTiming?.response?.cpu));
  assert.ok(Buffer.byteLength(JSON.stringify(value)) < 16384);
});

void test("mutation and lookup sharing a command UUID keep separate HTTP response owners", () => {
  const diagnostics = new ControlAdmissionDiagnostics();
  const firstOwner = {};
  const lookupOwner = {};
  const commandId = "00000000-0000-4000-8000-000000000001";
  const base = {
    commandId,
    operationId: "request:authorization:1",
    envelopeMs: 1,
    queueMs: 2,
    dispatchMs: 60,
    totalMs: 63,
    activeAtQueue: 1,
    queuedAtQueue: 0,
    dispatched: true,
  };
  diagnostics.operation({ ...base, kind: "begin_registered" }, firstOwner);
  diagnostics.operation({ ...base, kind: "lookup", totalMs: 64 }, lookupOwner);
  const clock = new ManualClock();
  const trace = new ControlResponseMilestones(clock, 0, () => undefined);
  trace.send("committed", false);
  clock.value = 100;
  trace.mark("finishMs");
  trace.mark("closeMs");
  diagnostics.response(firstOwner, trace.snapshot());
  const value = diagnostics.snapshot({
    envelopes: { active: 0, queued: 0 },
    readers: { active: 0, queued: 0 },
    operations: { active: 0, queued: 0 },
  });
  const mutation = value.recentSlow?.find((record) => record.kind === "begin_registered");
  const lookup = value.recentSlow?.find((record) => record.kind === "lookup");
  assert.ok(mutation);
  assert.ok(lookup);
  assert.equal(mutation.response?.finishMs, 100);
  assert.equal(lookup.response, undefined);
  assert.equal(value.maximumTiming?.response, undefined);
  assert.doesNotMatch(JSON.stringify(value), /responseOwner/u);
});

void test("maximum metadata and both transport records fit the unchanged intent snapshot byte cap", () => {
  const clock = new ManualClock();
  const recorder = new IntentTimings(clock);
  for (let index = 0; index < 32; index++) {
    const requestId = "r".repeat(64);
    const operationId = `${requestId}:${"o".repeat(188)}${String(index).padStart(3, "0")}`;
    assert.equal(operationId.length, 256);
    const scope = recorder.start("begin_registered", {
      requestId,
      operationId,
      kind: "authorization",
    });
    assert.ok(scope);
    scope.admitted();
    scope.rpcStarted(clock.now());
    const trace = completedTransport(clock, index + 10);
    scope.rpcStopped();
    scope.lookupStarted(clock.now());
    scope.lookupStopped();
    scope.finish("uncertain", trace.snapshot());
  }
  const snapshot = recorder.snapshot();
  intentTimingSnapshotSchema.parse(snapshot);
  assert.equal(snapshot.records.length, 32);
  assert.ok(snapshot.maximumTransport);
  assert.ok(snapshot.firstUncertainTransport);
  assert.ok(Buffer.byteLength(JSON.stringify(snapshot)) <= 32768);
});
