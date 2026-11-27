import assert from "node:assert/strict";
import test from "node:test";
import { imageFailureMetricsSchema } from "../pro/image-conformance-evidence.ts";

function metrics() {
  return {
    telemetry: {
      recentTerminals: [],
      recentSourceSpans: [],
      recentPhases: [],
      preparationDiagnostics: { records: [], pending: 0, omitted: 0 },
    },
    resources: {
      authorityIntentTimings: { records: [], omitted: 0 },
      postgres: { preparationDiagnostics: [] },
    },
  };
}

test("image failure evidence projects bounded metrics without private extra fields", () => {
  const input = metrics();
  const secret = "private-fixture-context";
  input.authorization = secret;
  input.telemetry.authorizedContext = secret;
  input.resources.credentials = secret;
  input.resources.postgres.password = secret;

  assert.deepEqual(imageFailureMetricsSchema.parse(input), metrics());
  assert.equal(JSON.stringify(imageFailureMetricsSchema.parse(input)).includes(secret), false);
});

test("image failure evidence retains the original terminal outcome", () => {
  const input = metrics();
  const terminal = {
    requestId: "image-request",
    route: "json",
    transport: "finished",
    logical: "preinitial_failed",
    cleanup: "released",
    elapsedMs: 500,
    rootElapsedMs: null,
    requestedGroups: 1,
  };
  input.telemetry.recentTerminals.push(terminal);

  assert.deepEqual(imageFailureMetricsSchema.parse(input).telemetry.recentTerminals, [terminal]);
  input.telemetry.recentTerminals = Array.from({ length: 129 }, () => terminal);
  assert.equal(imageFailureMetricsSchema.safeParse(input).success, false);
});

for (const field of ["recentSourceSpans", "recentPhases"]) {
  test(`image failure evidence rejects malformed ${field}`, () => {
    const input = metrics();
    input.telemetry[field].push({ credentials: "not-a-diagnostic-record" });

    assert.equal(imageFailureMetricsSchema.safeParse(input).success, false);
  });
}
