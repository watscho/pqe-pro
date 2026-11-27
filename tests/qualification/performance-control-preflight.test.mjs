import assert from "node:assert/strict";
import test from "node:test";
import { controlPreflight } from "../pro/performance/control-preflight.ts";

const cleanOperations = { acquiring: 0, running: 0, debt: 0, unidentified: 0 };

test("clean qualification preflight accepts an empty global operation ledger", () => {
  assert.deepEqual(controlPreflight(cleanOperations), {
    operations: cleanOperations,
    clean: true,
  });
});

for (const field of Object.keys(cleanOperations)) {
  test(`clean qualification preflight blocks preserved ${field} without reclassifying it`, () => {
    const raw = { ...cleanOperations, [field]: 1 };
    const result = controlPreflight(raw);

    assert.equal(result.clean, false);
    assert.deepEqual(result.operations, raw);
    assert.deepEqual(raw, { ...cleanOperations, [field]: 1 });
  });
}

test("control preflight rejects coercion, unknown fields and malformed counts", () => {
  for (const raw of [
    undefined,
    [],
    {},
    { ...cleanOperations, debt: "0" },
    { ...cleanOperations, debt: -1 },
    { ...cleanOperations, debt: 0.5 },
    { ...cleanOperations, debt: Number.POSITIVE_INFINITY },
    { ...cleanOperations, debt: Number.MAX_SAFE_INTEGER + 1 },
    { ...cleanOperations, retired: 0 },
  ]) {
    assert.throws(() => controlPreflight(raw));
  }
});
