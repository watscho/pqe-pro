import assert from "node:assert/strict";
import test from "node:test";
import {
  referenceMetricsSummary,
  referenceMetricsSummarySchema,
  referenceMetricsSummaryMaxBytes,
} from "../src/reference/infrastructure/metrics-summary.ts";
import { parseBoundedJson } from "../src/shared/application/bounded-json.ts";
import { metrics } from "./pro/performance/observer.ts";

function snapshot() {
  return {
    credential: "PRIVATE_CREDENTIAL",
    features: { optionalGroupsEnabled: true },
    process: {
      memory: { rss: 64000000, heapUsed: 32000000, external: 1000, heapTotal: 40000000 },
      cpu: { user: 100, system: 20 },
      eventLoopP99Ms: 2,
      uptimeSeconds: 100,
    },
    telemetry: {
      counters: { "catalog.list:full": 100, "work.list:failed": 2 },
      rejectedTelemetry: 0,
      recentTerminals: Array.from({ length: 128 }, (_, index) => ({
        requestId: String(index).padStart(64, "r"),
        route: "stream",
        transport: "finished",
        logical: "full",
        cleanup: "released",
        elapsedMs: 10000,
        rootElapsedMs: 9999,
        requestedGroups: 4,
      })),
      recentPhases: Array.from({ length: 32 }, () => ({
        requestId: "r".repeat(64),
        operationId: "o".repeat(256),
        phase: "source_queue",
        kind: "group",
        outcome: "success",
        reason: "none",
        elapsedMs: 86400000,
        amount: 0,
      })),
      recentSourceSpans: Array.from({ length: 32 }, () => ({
        requestId: "r".repeat(64),
        operationId: "o".repeat(256),
        sourceId: "s".repeat(128),
        kind: "group",
        phase: "physical",
        outcome: "settled",
        elapsedMs: 86400000,
      })),
      firstPreDispatchDebt: null,
      preparationDiagnostics: { records: ["PRIVATE_PREPARATION".repeat(1000)] },
    },
    resources: {
      owned: 0,
      preparations: 0,
      executions: 0,
      memoryBytes: 0,
      authorityIntentTimings: { records: ["PRIVATE_TRANSPORT".repeat(1000)] },
      authorityMetadataDispatches: {
        policy: "once_after_not_started",
        controlAttempts: 100,
        lookupAttempts: 1,
        redispatchAttempts: 2,
      },
      quarantine: 0,
      physical: { active: 0, debt: 0, privateConfiguration: "PRIVATE_PHYSICAL" },
      sources: [
        { id: "data", active: 0, queued: 0, debt: 0, unknownRemoteOutcomes: 0, breaker: {} },
      ],
      postgres: {
        active: 0,
        cancelActive: 0,
        debt: 0,
        firstAcquisitionFailure: null,
        businessByKind: { authorization: 1, root: 1, group: 4 },
        controlStatements: 20,
        pool: { total: 6, idle: 6, queued: 0 },
        probe: { total: 1, idle: 1, queued: 0 },
        preparationDiagnostics: ["PRIVATE_POSTGRES"],
      },
      delivery: {
        active: 0,
        businessRequests: 1,
        debt: 0,
        verified: true,
        capacityScope: "local_and_remote",
        privateTransport: "PRIVATE_HTTP",
      },
    },
  };
}

void test("full reference rings fit the unchanged metrics client envelope without losing observations", () => {
  const input = snapshot();
  const previous = structuredClone(input);
  assert.ok(Buffer.byteLength(JSON.stringify(input)) > referenceMetricsSummaryMaxBytes);
  const summary = referenceMetricsSummary(input);
  const encoded = JSON.stringify(summary);
  assert.ok(Buffer.byteLength(encoded) <= referenceMetricsSummaryMaxBytes);
  assert.deepEqual(
    referenceMetricsSummarySchema.parse(
      parseBoundedJson(encoded, { maxDepth: 12, maxKeys: 4096, maxArrayItems: 200 }),
    ),
    summary,
  );
  assert.deepEqual(
    summary.telemetry.recentTerminals,
    input.telemetry.recentTerminals.map(({ requestId, rootElapsedMs }) => ({
      requestId,
      rootElapsedMs,
    })),
  );
  assert.equal(summary.telemetry.recentPhases.length, 32);
  assert.deepEqual(summary.telemetry.recentSourceSpans, input.telemetry.recentSourceSpans);
  assert.deepEqual(input, previous);
  assert.doesNotMatch(encoded, /PRIVATE/u);
  assert.equal(metrics(summary).telemetry.recentTerminals.length, 128);
});

void test("summary keeps actual debt, overload and memory violations available to the existing gates", () => {
  const input = snapshot();
  input.resources.quarantine = 1;
  input.resources.physical.debt = 1;
  input.resources.postgres.active = 7;
  input.resources.postgres.debt = 2;
  input.resources.sources[0] = {
    ...input.resources.sources[0],
    id: "data",
    active: 7,
    queued: 0,
    debt: 3,
    unknownRemoteOutcomes: 4,
    breaker: {},
  };
  input.resources.delivery.debt = 5;
  input.resources.delivery.verified = false;
  input.process.memory.rss = 768 * 1024 * 1024 + 1;
  input.telemetry.rejectedTelemetry = 1;
  const summary = referenceMetricsSummary(input);
  assert.equal(summary.resources.quarantine, 1);
  assert.equal(summary.resources.physical.debt, 1);
  assert.equal(summary.resources.postgres.active, 7);
  assert.equal(summary.resources.postgres.debt, 2);
  assert.equal(summary.resources.sources[0]?.debt, 3);
  assert.equal(summary.resources.sources[0]?.unknownRemoteOutcomes, 4);
  assert.equal(summary.resources.delivery.debt, 5);
  assert.equal(summary.resources.delivery.verified, false);
  assert.equal(summary.process.memory.rss, input.process.memory.rss);
  assert.equal(summary.telemetry.rejectedTelemetry, 1);
  assert.throws(() => metrics(summary));
});

void test("summary rejects overflowing rings and invalid original cross-field results atomically", () => {
  for (const field of ["recentTerminals", "recentPhases", "recentSourceSpans"] as const) {
    const input = snapshot();
    const first = input.telemetry[field][0];
    assert.ok(first);
    const invalid = {
      ...input,
      telemetry: { ...input.telemetry, [field]: [...input.telemetry[field], first] },
    };
    assert.throws(() => referenceMetricsSummary(invalid));
  }

  const input = snapshot();
  const first = input.telemetry.recentTerminals[0];
  assert.ok(first);
  input.telemetry.recentTerminals[0] = { ...first, elapsedMs: 1, rootElapsedMs: 2 };
  assert.throws(() => referenceMetricsSummary(input));
  const phase = snapshot();
  const firstPhase = phase.telemetry.recentPhases[0];
  assert.ok(firstPhase);
  phase.telemetry.recentPhases[0] = { ...firstPhase, kind: "request" };
  assert.throws(() => referenceMetricsSummary(phase));
});

void test("strict summary DTO excludes debug, credentials and extra terminal fields at every boundary", () => {
  const summary = referenceMetricsSummary(snapshot());
  for (const input of [
    { ...summary, credential: "PRIVATE" },
    { ...summary, telemetry: { ...summary.telemetry, preparationDiagnostics: {} } },
    { ...summary, resources: { ...summary.resources, authorityIntentTimings: {} } },
    {
      ...summary,
      resources: {
        ...summary.resources,
        postgres: { ...summary.resources.postgres, password: "PRIVATE" },
      },
    },
    {
      ...summary,
      telemetry: {
        ...summary.telemetry,
        recentTerminals: [{ ...summary.telemetry.recentTerminals[0], logical: "full" }],
      },
    },
  ]) {
    assert.equal(referenceMetricsSummarySchema.safeParse(input).success, false);
  }
});

void test("summary bounds reference counter cardinality and preserves all fifteen registered outcomes", () => {
  const input = snapshot();
  const counters = Object.fromEntries(
    Array.from({ length: 15 }, (_, index) => [
      String(index).padStart(128, "q") + ":preinitial_failed",
      Number.MAX_SAFE_INTEGER,
    ]),
  );
  const full = { ...input, telemetry: { ...input.telemetry, counters } };
  const summary = referenceMetricsSummary(full);
  assert.deepEqual(summary.telemetry.counters, counters);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) <= 65536);
  assert.throws(() =>
    referenceMetricsSummary({
      ...full,
      telemetry: { ...full.telemetry, counters: { ...counters, "extra:full": 1 } },
    }),
  );
  assert.throws(() =>
    referenceMetricsSummary({
      ...input,
      telemetry: { ...input.telemetry, counters: { PRIVATE_UNKNOWN_KIND: 1 } },
    }),
  );
});
