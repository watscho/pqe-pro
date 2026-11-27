import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { assertionRecord } from "../../scripts/qualification/assertion-reporter.mjs";

const file = resolve("tests/pro-engine.test.ts");
const event = (type, extra = {}) => ({
  type,
  data: { file, name: "physical ownership", nesting: 0, ...extra },
});

await test("assertion reporter records actual outcomes and preserves skipped/todo without exception bodies", () => {
  assert.deepEqual(
    assertionRecord(event("test:pass", { details: { error: new Error("private") } })),
    {
      version: 1,
      event: "test:pass",
      file: "tests/pro-engine.test.ts",
      name: "physical ownership",
      status: "passed",
      nesting: 0,
    },
  );
  assert.equal(assertionRecord(event("test:fail")).status, "failed");
  assert.equal(assertionRecord(event("test:pass", { skip: "" })).status, "skipped");
  assert.equal(assertionRecord(event("test:pass", { todo: true })).status, "todo");
  assert.equal(
    assertionRecord({ type: "test:diagnostic", data: { message: "private" } }),
    undefined,
  );
});

await test("assertion reporter rejects missing metadata and sources outside the frozen project", () => {
  for (const extra of [
    { file: undefined },
    { name: "" },
    { name: "x".repeat(513) },
    { nesting: -1 },
    { nesting: 0.5 },
    { file: resolve("../foreign.test.ts") },
  ]) {
    assert.throws(() => assertionRecord(event("test:pass", extra)), /ASSERTION_REPORT_/u);
  }
  assert.equal(
    assertionRecord(event("test:pass", { file: pathToFileURL(file).href })).file,
    "tests/pro-engine.test.ts",
  );
});
