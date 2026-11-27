import assert from "node:assert/strict";
import test from "node:test";
import {
  ProviderTransactionObservations,
  providerTransactionSnapshotSchema,
} from "../src/reference-provider/infrastructure/transaction-observation.ts";

const operationId = "a".repeat(64);

void test("provider transaction phases identify a pending COMMIT without releasing its ownership", () => {
  let now = 0;
  const observations = new ProviderTransactionObservations(() => now);
  const trace = observations.start({ kind: "finish", operationId });
  now = 2;
  trace.phase("begin");
  now = 5;
  trace.phase("work");
  now = 12;
  trace.phase("commit");
  now = 112;
  observations.captureOverrun(operationId);
  const frozen = observations.snapshot().firstOverrun;
  const pending = frozen?.active[0];
  assert.ok(pending);
  assert.equal(pending.operationId, operationId);
  assert.equal(pending.phase, "commit");
  assert.equal(pending.outcome, null);
  assert.equal(pending.phaseElapsedMs, 100);
  assert.deepEqual(pending.phases, {
    checkout: 2,
    begin: 3,
    work: 7,
    commit: 100,
    rollback: null,
    release: null,
  });
  assert.equal(observations.snapshot().active.length, 1);

  now = 118;
  trace.phase("release");
  now = 120;
  trace.finish("committed");
  const complete = providerTransactionSnapshotSchema.parse(observations.snapshot());
  assert.equal(complete.active.length, 0);
  assert.equal(complete.recent[0]?.outcome, "committed");
  assert.equal(complete.recent[0]?.phases.commit, 106);
  assert.equal(complete.recent[0]?.phases.release, 2);
  assert.equal(complete.recent[0]?.elapsedMs, 120);
  observations.captureOverrun("b".repeat(64));
  assert.equal(observations.snapshot().firstOverrun, frozen);
  assert.equal(pending.phases.commit, 100);
  assert.equal(complete.unavailable, 0);
  assert.ok(Object.isFrozen(frozen));
  assert.ok(Object.isFrozen(frozen?.active));
  assert.ok(Object.isFrozen(pending));
  assert.ok(Object.isFrozen(pending.phases));
});

void test("provider observation overflow creates no third active trace and does not change existing traces", () => {
  let now = 0;
  const observations = new ProviderTransactionObservations(() => now);
  const first = observations.start({ kind: "begin", operationId });
  const second = observations.start({ kind: "finish", operationId: "b".repeat(64) });
  const omitted = observations.start({ kind: "cancel", operationId: "c".repeat(64) });
  now = 10;
  omitted.phase("work");
  omitted.finish("committed");
  assert.equal(observations.snapshot().active.length, 2);
  assert.equal(observations.snapshot().unavailable, 1);
  assert.equal(observations.snapshot().recent.length, 0);

  first.finish("not_started");
  second.finish("committed");
  first.finish("uncertain");
  first.phase("rollback");
  assert.equal(observations.snapshot().active.length, 0);
  assert.equal(observations.snapshot().recent.length, 2);
  assert.equal(observations.snapshot().recent[0]?.outcome, "not_started");
});

void test("provider recent history is bounded while maximum and detached snapshots remain stable", () => {
  let now = 0;
  const observations = new ProviderTransactionObservations(() => now);
  const longest = observations.start({ kind: "claim" });
  now = 100;
  longest.finish("committed");
  const previous = observations.snapshot();

  for (let index = 0; index < 20; index++) {
    const trace = observations.start({ kind: "close" });
    now++;
    trace.finish("committed");
  }

  const current = providerTransactionSnapshotSchema.parse(observations.snapshot());
  assert.equal(current.recent.length, 8);
  assert.equal(current.maximum?.kind, "claim");
  assert.equal(current.maximum?.elapsedMs, 100);
  assert.equal(previous.recent.length, 1);
  assert.ok(Object.isFrozen(previous.recent));
  assert.ok(Buffer.byteLength(JSON.stringify(current)) < 16384);
});

void test("provider rollback observations preserve the distinction between unstarted and uncertain commit", () => {
  let now = 0;
  const observations = new ProviderTransactionObservations(() => now);

  for (const outcome of ["not_started", "uncertain"] as const) {
    const trace = observations.start({ kind: "finish", operationId });
    now++;
    trace.phase("begin");
    now++;
    trace.phase("work");

    if (outcome === "uncertain") {
      now++;
      trace.phase("commit");
    }

    now += 10;
    trace.phase("rollback");
    now += 2;
    trace.phase("release");
    trace.finish(outcome);
  }

  const recent = observations.snapshot().recent;
  assert.equal(recent[0]?.outcome, "not_started");
  assert.equal(recent[0]?.phases.commit, null);
  assert.equal(recent[0]?.phases.rollback, 2);
  assert.equal(recent[1]?.outcome, "uncertain");
  assert.equal(recent[1]?.phases.commit, 10);
  assert.equal(recent[1]?.phases.rollback, 2);
});

void test("unavailable and regressing observation clocks cannot escape into transaction control", () => {
  for (const invalid of [undefined, Number.NaN, Number.POSITIVE_INFINITY, -1]) {
    const observations = new ProviderTransactionObservations(() => invalid);
    const trace = observations.start({ kind: "claim" });
    assert.doesNotThrow(() => trace.phase("begin"));
    assert.doesNotThrow(() => trace.finish("committed"));
    assert.equal(observations.snapshot().active.length, 0);
    assert.equal(observations.snapshot().recent.length, 0);
    assert.equal(observations.snapshot().unavailable, 1);
  }

  const throwing = new ProviderTransactionObservations(() => {
    throw new Error("PRIVATE_CLOCK_FAILURE");
  });
  assert.doesNotThrow(() => throwing.start({ kind: "close" }).finish("not_started"));
  assert.doesNotMatch(JSON.stringify(throwing.snapshot()), /PRIVATE/u);

  let now = 10;
  const observations = new ProviderTransactionObservations(() => now);
  const trace = observations.start({ kind: "finish", operationId });
  now = 9;
  assert.doesNotThrow(() => trace.phase("commit"));
  trace.finish("committed");
  assert.equal(observations.snapshot().active.length, 0);
  assert.equal(observations.snapshot().recent.length, 0);
  assert.equal(observations.snapshot().unavailable, 1);
});

void test("a clock failure while finishing still removes the diagnostic trace", () => {
  let now: number | undefined = 10;
  const observations = new ProviderTransactionObservations(() => now);
  const trace = observations.start({ kind: "finish", operationId });
  now = undefined;
  assert.doesNotThrow(() => trace.finish("uncertain"));
  now = 20;
  assert.equal(observations.snapshot().active.length, 0);
  assert.equal(observations.snapshot().unavailable, 1);
});

void test("overrun capture keeps a queued operation distinct from the transaction occupying its slot", () => {
  const observations = new ProviderTransactionObservations(() => 100);
  const trace = observations.start({ kind: "begin", operationId });
  observations.captureOverrun("PRIVATE_INVALID_OPERATION");
  assert.equal(observations.snapshot().firstOverrun, null);
  observations.captureOverrun("b".repeat(64));
  const capture = observations.snapshot().firstOverrun;
  assert.equal(capture?.operationId, "b".repeat(64));
  assert.equal(capture?.active[0]?.operationId, operationId);
  assert.doesNotMatch(JSON.stringify(observations.snapshot()), /PRIVATE/u);
  trace.finish("committed");
  assert.equal(capture?.active.length, 1);
});

void test("private transaction snapshots reject unknown fields and oversized observation batches", () => {
  const observations = new ProviderTransactionObservations(() => 0);
  const trace = observations.start({ kind: "finish", operationId });
  const snapshot = observations.snapshot();
  const active = snapshot.active[0];
  assert.ok(active);

  for (const invalid of [
    { ...snapshot, credential: "PRIVATE_CREDENTIAL" },
    { ...snapshot, active: [active, active, active] },
    { ...snapshot, recent: Array.from({ length: 9 }, () => active) },
    { ...snapshot, active: [{ ...active, operationId: "private" }] },
    { ...snapshot, active: [{ ...active, sql: "PRIVATE_SQL" }] },
    { ...snapshot, active: [{ ...active, elapsedMs: -1 }] },
  ]) {
    assert.equal(providerTransactionSnapshotSchema.safeParse(invalid).success, false);
  }

  trace.finish("committed");
});
