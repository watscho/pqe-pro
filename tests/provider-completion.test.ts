import assert from "node:assert/strict";
import test from "node:test";
import { readProviderCompletion } from "../src/reference-provider/infrastructure/provider-completion.ts";

const providerId = "11111111-1111-4111-8111-111111111111";
const generation = "22222222-2222-4222-8222-222222222222";
const clientGeneration = "33333333-3333-4333-8333-333333333333";
const foreignId = "44444444-4444-4444-8444-444444444444";
const operationId = "a".repeat(64);
const owner = Object.freeze({
  generation,
  runtimeId: "owned-runtime",
  containerId: "b".repeat(64),
  artifactHash: "c".repeat(64),
});
const expected = Object.freeze({ providerId, operationId, epoch: "7", owner });

function completed(outcome: "ready" | "cancelled" | "rejected" = "ready") {
  return {
    fence_provider_id: providerId,
    fence_epoch: "7",
    fence_generation: generation,
    fence_runtime: owner.runtimeId,
    fence_container: owner.containerId,
    operation_id: operationId,
    generation: clientGeneration,
    owner_generation: generation,
    state: "settled",
    outcome,
    value: outcome === "ready" ? { quotes: ["public-value"] } : null,
    revision: 2,
    input_hash: "d".repeat(64),
  };
}

void test("provider completion accepts terminal outcomes while keeping worker and owner generations distinct", () => {
  for (const outcome of ["ready", "cancelled", "rejected"] as const) {
    const row = completed(outcome);
    const result = readProviderCompletion([row], expected);

    assert.equal(result.operation_id, operationId);
    assert.equal(result.generation, clientGeneration);
    assert.equal(result.owner_generation, generation);
    assert.equal(result.outcome, outcome);
    assert.equal(result.revision, 2);
    assert.deepEqual(result.value, row.value);
  }
});

void test("provider completion rejects every stale or foreign owner dimension before publication", () => {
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
      () => readProviderCompletion([{ ...completed(), ...change }], expected),
      /PROVIDER_EPOCH_FENCED/u,
    );
  }

  assert.throws(() => readProviderCompletion([], expected), /PROVIDER_EPOCH_FENCED/u);
});

void test("a valid owner cannot publish a missing foreign or nonterminal operation", () => {
  for (const change of [
    { operation_id: "e".repeat(64) },
    { operation_id: null },
    { owner_generation: foreignId },
    { owner_generation: null },
    { generation: null },
    { state: "running" },
    { state: "unknown" },
    { state: null },
    { outcome: null },
    { revision: null },
  ]) {
    assert.throws(
      () => readProviderCompletion([{ ...completed(), ...change }], expected),
      /PROVIDER_COMPLETION_FENCED/u,
    );
  }
});

void test("provider completion validates the entire batch and refuses extra rows or unknown columns", () => {
  assert.throws(() => readProviderCompletion([completed(), completed()], expected));
  assert.throws(() =>
    readProviderCompletion(
      [completed(), { ...completed(), operation_id: "e".repeat(64) }],
      expected,
    ),
  );
  assert.throws(() =>
    readProviderCompletion([{ ...completed(), unexpectedOwnerContext: "server-only" }], expected),
  );

  for (const raw of [undefined, null, {}, "batch", [null], [true]]) {
    assert.throws(() => readProviderCompletion(raw, expected));
  }
});

void test("provider completion rejects missing or coerced result fields instead of inventing a receipt", () => {
  for (const change of [
    { fence_epoch: "07" },
    { fence_epoch: -1 },
    { fence_epoch: "1".repeat(20) },
    { fence_generation: "work-item-1" },
    { fence_container: "not-a-container" },
    { operation_id: 1 },
    { revision: "2" },
    { revision: 0 },
    { revision: 1.5 },
    { outcome: "unknown" },
    { input_hash: true },
  ]) {
    assert.throws(() => readProviderCompletion([{ ...completed(), ...change }], expected));
  }

  for (const key of Object.keys(completed())) {
    const incomplete = Object.fromEntries(
      Object.entries(completed()).filter(([field]) => field !== key),
    );

    assert.throws(() => readProviderCompletion([incomplete], expected), key);
  }
});
