import assert from "node:assert/strict";
import test from "node:test";
import { readProviderAdmission } from "../src/reference-provider/infrastructure/provider-admission.ts";

const providerId = "11111111-1111-4111-8111-111111111111";
const generation = "22222222-2222-4222-8222-222222222222";
const clientGeneration = "33333333-3333-4333-8333-333333333333";
const foreignId = "44444444-4444-4444-8444-444444444444";
const operationId = "a".repeat(64);
const inputHash = "d".repeat(64);
const owner = Object.freeze({
  generation,
  runtimeId: "owned-runtime",
  containerId: "b".repeat(64),
  artifactHash: "c".repeat(64),
});
const expected = Object.freeze({
  providerId,
  operationId,
  generation: clientGeneration,
  inputHash,
  epoch: "7",
  owner,
  expired: false,
});

function admitted() {
  return {
    fence_provider_id: providerId,
    fence_epoch: "7",
    fence_generation: generation,
    fence_runtime: owner.runtimeId,
    fence_container: owner.containerId,
    stored_before: 11,
    stored_after: 12,
    maximum_operations: 100,
    active_limit: 24,
    active_count: 2,
    inserted_count: 1,
    accounted_count: 1,
    origin: "inserted",
    operation_id: operationId,
    generation: clientGeneration,
    owner_generation: generation,
    state: "running",
    outcome: null,
    value: null,
    revision: 1,
    input_hash: inputHash,
  };
}

function replayed() {
  return {
    ...admitted(),
    origin: "existing",
    stored_after: 11,
    inserted_count: 0,
    accounted_count: 0,
  };
}

function missing() {
  return {
    ...replayed(),
    origin: null,
    operation_id: null,
    generation: null,
    owner_generation: null,
    state: null,
    revision: null,
    input_hash: null,
  };
}

void test("provider admission grants only fresh running work and accounts one durable row", () => {
  const result = readProviderAdmission([admitted()], expected);
  assert.equal(result.fresh, true);
  assert.equal(result.row.generation, clientGeneration);
  assert.equal(result.row.owner_generation, generation);

  for (const expired of [false, true]) {
    const rejected = {
      ...admitted(),
      active_count: expired ? 0 : 24,
      state: "settled",
      outcome: "rejected",
    };
    assert.equal(readProviderAdmission([rejected], { ...expected, expired }).fresh, false);
  }
});

void test("provider admission replays every prior outcome without a new grant or quota increment", () => {
  for (const state of ["running", "unknown", "settled"] as const) {
    const outcomes = state === "settled" ? (["ready", "cancelled", "rejected"] as const) : [null];
    for (const outcome of outcomes) {
      const row = {
        ...replayed(),
        state,
        outcome,
        owner_generation: foreignId,
        revision: 2,
        value: outcome === "ready" ? { public: true } : null,
        maximum_operations: 11,
      };
      assert.equal(readProviderAdmission([row], { ...expected, expired: true }).fresh, false);
    }
  }

  const tombstone = { ...replayed(), state: "settled", outcome: "cancelled", input_hash: null };
  assert.equal(readProviderAdmission([tombstone], expected).row.outcome, "cancelled");
});

void test("provider admission rejects each stale or foreign ownership dimension", () => {
  for (const change of [
    { fence_provider_id: foreignId },
    { fence_epoch: "8" },
    { fence_generation: foreignId },
    { fence_generation: null },
    { fence_runtime: "foreign-runtime" },
    { fence_runtime: null },
    { fence_container: "e".repeat(64) },
    { fence_container: null },
  ]) {
    assert.throws(
      () => readProviderAdmission([{ ...admitted(), ...change }], expected),
      /PROVIDER_EPOCH_FENCED/u,
    );
  }
  assert.throws(() => readProviderAdmission([], expected), /PROVIDER_EPOCH_FENCED/u);
});

void test("provider admission never accepts an unconfirmed journal-counter effect", () => {
  for (const change of [
    { inserted_count: 0 },
    { accounted_count: 0 },
    { stored_after: 11 },
    { stored_after: 13 },
  ]) {
    assert.throws(
      () => readProviderAdmission([{ ...admitted(), ...change }], expected),
      /PROVIDER_ADMISSION_COUNTER_UNCONFIRMED/u,
    );
  }
  assert.throws(
    () => readProviderAdmission([{ ...replayed(), stored_after: 12 }], expected),
    /PROVIDER_ADMISSION_COUNTER_UNCONFIRMED/u,
  );
});

void test("provider admission rejects missing operations and refuses new work at the journal quota", () => {
  assert.throws(
    () => readProviderAdmission([missing()], expected),
    /PROVIDER_ADMISSION_RESULT_INVALID/u,
  );
  assert.throws(
    () => readProviderAdmission([{ ...missing(), maximum_operations: 11 }], expected),
    /PROVIDER_JOURNAL_QUOTA_EXHAUSTED/u,
  );
  assert.throws(
    () => readProviderAdmission([{ ...missing(), maximum_operations: 11, value: {} }], expected),
    /PROVIDER_ADMISSION_RESULT_INVALID/u,
  );
});

void test("provider admission preserves generation and input identity across replay", () => {
  for (const change of [{ generation: foreignId }, { input_hash: "e".repeat(64) }]) {
    assert.throws(
      () => readProviderAdmission([{ ...replayed(), ...change }], expected),
      /PROVIDER_IDEMPOTENCY_CONFLICT/u,
    );
  }
});

void test("provider admission validates new-row and terminal postconditions before commit", () => {
  for (const change of [
    { operation_id: "e".repeat(64) },
    { operation_id: null },
    { owner_generation: foreignId },
    { owner_generation: null },
    { input_hash: null },
    { state: "unknown" },
    { state: "settled", outcome: null },
    { state: "settled", outcome: "rejected" },
    { outcome: "ready" },
    { value: {} },
    { revision: 2 },
    { maximum_operations: 11 },
    { active_count: 24 },
  ]) {
    assert.throws(
      () => readProviderAdmission([{ ...admitted(), ...change }], expected),
      /PROVIDER_ADMISSION_RESULT_INVALID/u,
    );
  }
  assert.throws(
    () => readProviderAdmission([admitted()], { ...expected, expired: true }),
    /PROVIDER_ADMISSION_RESULT_INVALID/u,
  );
});

void test("provider admission validates the entire batch and rejects unknown or missing columns", () => {
  for (const raw of [undefined, null, {}, "batch", [null], [true], [admitted(), admitted()]]) {
    assert.throws(() => readProviderAdmission(raw, expected));
  }
  assert.throws(() => readProviderAdmission([{ ...admitted(), extra: true }], expected));
  for (const key of Object.keys(admitted())) {
    const incomplete = Object.fromEntries(
      Object.entries(admitted()).filter(([field]) => field !== key),
    );
    assert.throws(() => readProviderAdmission([incomplete], expected), key);
  }
  for (const change of [
    { stored_after: "12" },
    { stored_before: -1 },
    { active_count: 0.5 },
    { active_limit: 25 },
    { inserted_count: 2 },
    { revision: "1" },
    { fence_epoch: "07" },
    { origin: "fallback" },
  ]) {
    assert.throws(() => readProviderAdmission([{ ...admitted(), ...change }], expected));
  }
});
