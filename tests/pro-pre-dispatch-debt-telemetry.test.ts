import assert from "node:assert/strict";
import test from "node:test";
import { BoundedTelemetry } from "../src/telemetry/bounded.ts";
import { preDispatchDebtSchema } from "../src/telemetry/pre-dispatch-debt.ts";

function candidate() {
  return {
    requestId: "request-1",
    operationId: "request-1:authorization:1",
    sourceId: "data",
    kind: "authorization",
    branch: "begin_unconfirmed",
    receiptKnown: false,
    authority: {
      disposition: "uncertain",
      code: "CONTROL_UNAVAILABLE",
      diagnostic: {
        rpcOutcome: "timeout",
        rpcElapsedMs: 200,
        lookupOutcome: "missing",
        lookupElapsedMs: 30,
      },
    },
  };
}

void test("first pre-dispatch debt is copied and deeply immutable after source input changes", () => {
  const telemetry = new BoundedTelemetry(["work-items.list.v1"]);
  const original = candidate();
  telemetry.preDispatchDebt(original);
  const record = telemetry.snapshot().firstPreDispatchDebt;
  assert.ok(record);
  assert.ok(Object.isFrozen(record));
  assert.ok(Object.isFrozen(record.authority));
  assert.ok(Object.isFrozen(record.authority?.diagnostic));
  assert.notEqual(record, original);
  assert.notEqual(record.authority, original.authority);
  original.authority.diagnostic.rpcOutcome = "PRIVATE_BODY";
  original.sourceId = "private-source";
  assert.equal(record.sourceId, "data");
  assert.equal(record.authority?.diagnostic?.rpcOutcome, "timeout");
  assert.doesNotMatch(JSON.stringify(record), /PRIVATE|private/u);
});

void test("one first debt survives ordinary ring eviction and later debt candidates without new labels", () => {
  const telemetry = new BoundedTelemetry(["work-items.list.v1"]);
  const prometheus = telemetry.prometheus();
  telemetry.preDispatchDebt(candidate());

  for (let index = 2; index < 100; index++) {
    telemetry.preDispatchDebt({
      ...candidate(),
      requestId: `request-${index}`,
      operationId: `request-${index}:authorization:${index}`,
    });
  }

  assert.equal(telemetry.prometheus(), prometheus);

  for (let index = 0; index < 40; index++) {
    telemetry.phase({
      requestId: "later-request",
      operationId: null,
      phase: "publication",
      kind: "request",
      outcome: "accepted",
      reason: "none",
      elapsedMs: 1,
      amount: 1,
    });
  }

  const snapshot = telemetry.snapshot();
  assert.equal(snapshot.recentPhases.length, 32);
  assert.equal(snapshot.firstPreDispatchDebt?.operationId, "request-1:authorization:1");
});

void test("malformed or secret-bearing debt candidates do not poison first valid retention", () => {
  const telemetry = new BoundedTelemetry(["work-items.list.v1"]);
  const original = candidate();
  const invalid = [
    { ...original, credential: "PRIVATE" },
    { ...original, authority: { ...original.authority, message: "PRIVATE" } },
    {
      ...original,
      authority: {
        ...original.authority,
        diagnostic: { ...original.authority.diagnostic, requestBody: "PRIVATE" },
      },
    },
    { ...original, operationId: "different-request:authorization:1" },
    { ...original, receiptKnown: true },
    { ...original, branch: "arbitrary" },
    { ...original, sourceId: "x".repeat(129) },
    { ...original, authority: { ...original.authority, disposition: "not_started" } },
    {
      ...original,
      authority: {
        ...original.authority,
        diagnostic: { ...original.authority.diagnostic, rpcElapsedMs: Number.NaN },
      },
    },
  ];

  for (const value of invalid) {
    telemetry.preDispatchDebt(value);
  }

  let getterCalls = 0;
  telemetry.preDispatchDebt({
    ...original,
    get authority() {
      getterCalls++;
      return original.authority;
    },
  });

  assert.equal(getterCalls, 0);
  assert.equal(telemetry.snapshot().firstPreDispatchDebt, null);
  assert.equal(telemetry.snapshot().rejectedTelemetry, invalid.length + 1);
  telemetry.preDispatchDebt(original);
  assert.equal(telemetry.snapshot().firstPreDispatchDebt?.operationId, original.operationId);
});

void test("known late receipt permits a failed not-started compensating settlement as debt", () => {
  const original = candidate();
  const late = {
    ...original,
    branch: "late_begin_settlement_unconfirmed",
    receiptKnown: true,
    authority: { disposition: "not_started", code: "OVERLOADED", diagnostic: null },
  };
  assert.equal(preDispatchDebtSchema.safeParse(late).success, true);
  assert.equal(preDispatchDebtSchema.safeParse({ ...late, receiptKnown: false }).success, false);
  assert.equal(preDispatchDebtSchema.safeParse({ ...original, authority: null }).success, true);
});
