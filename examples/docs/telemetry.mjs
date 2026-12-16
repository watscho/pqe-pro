import assert from "node:assert/strict";
import { BoundedTelemetry } from "@pqe-pro/core/telemetry";
const query = "boards.items.v1";
const collector = new BoundedTelemetry([query]);
function record(id) {
  collector.emit({ name: "execution_terminal", value: 1, labels: { query: id, status: "full" } });
}
record(query);
record("unknown");
const sample = collector
  .prometheus()
  .split("\n")
  .find((line) => line.startsWith("pqe_requests_total{") && line.endsWith(" 1"));
assert.ok(sample);
assert.equal(collector.snapshot().rejectedTelemetry, 1);
console.log(sample, "rejected", collector.snapshot().rejectedTelemetry);
