import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { BoundedTelemetry, groupSourceAdmissionRejectionSchema } from "../src/telemetry/bounded.ts";
import { Histogram } from "../src/telemetry/metrics.ts";
import {
  telemetryPhases,
  telemetryOutcomes,
  telemetryReasons,
  type TelemetryPhase,
} from "../src/execution/application/generic-contracts.ts";
import { phaseRecordSchema } from "../src/telemetry/phase.ts";
import { ResourceMetrics } from "../src/telemetry/resources.ts";

const terminal = {
  requestId: "request-1",
  route: "stream",
  transport: "finished",
  logical: "full",
  cleanup: "released",
  elapsedMs: 100,
  rootElapsedMs: 10,
  requestedGroups: 4,
};
const span = {
  requestId: "request-1",
  operationId: "operation-1",
  sourceId: "postgres",
  kind: "group",
  phase: "physical",
  outcome: "settled",
  elapsedMs: 30,
};

await test("telemetry rejects unknown fields, invalid enum pairs and out-of-bound terminal fields", () => {
  const telemetry = new BoundedTelemetry(["work-items.list.v1"]);
  const invalid = [
    { ...terminal, route: "secret-route" },
    { ...terminal, transport: "secret-body" },
    { ...terminal, rootElapsedMs: -1 },
    { ...terminal, rootElapsedMs: 101 },
    { ...terminal, rootElapsedMs: Number.NaN },
    { ...terminal, requestedGroups: 5 },
    { ...terminal, requestedGroups: 0.5 },
    { ...terminal, elapsedMs: Number.POSITIVE_INFINITY },
    { ...terminal, context: { credential: "secret" } },
  ];
  for (const record of invalid) {
    telemetry.terminal(record);
  }
  telemetry.span({ ...span, phase: "logical" });
  telemetry.span({ ...span, kind: "secret-task" });
  telemetry.span({ ...span, error: "secret-error" });
  telemetry.span({ ...span, elapsedMs: 86400001 });
  assert.equal(telemetry.snapshot().rejectedTelemetry, invalid.length + 4);
  assert.equal(telemetry.snapshot().recentTerminals.length, 0);
  assert.equal(telemetry.snapshot().recentSourceSpans.length, 0);
  assert.doesNotMatch(JSON.stringify(telemetry.snapshot()), /secret/);
});

await test("telemetry never invokes accessor fields and contains exotic-object failures", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  let getterCalls = 0;
  const getter = { ...terminal };
  Object.defineProperty(getter, "route", {
    get() {
      getterCalls++;
      throw new Error("private");
    },
  });
  telemetry.terminal(getter);
  const inheritedLabels: unknown = Object.create({ query: "query", status: "full" });
  telemetry.emit({ name: "execution_terminal", value: 1, labels: inheritedLabels });
  telemetry.span(
    new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("private");
        },
      },
    ),
  );
  telemetry.terminal({ ...terminal, [Symbol("private")]: "private" });
  assert.equal(getterCalls, 0);
  assert.equal(telemetry.snapshot().rejectedTelemetry, 4);
});

await test("bounded copied rings retain correlation without identifiers entering metric labels", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  for (let index = 0; index < 1000; index++) {
    telemetry.terminal({ ...terminal, requestId: `request-${index}` });
    telemetry.span({ ...span, operationId: `operation-${index}`, sourceId: `source-${index}` });
    telemetry.emit({
      name: "execution_terminal",
      value: 1,
      labels: { query: "query", status: "full" },
    });
  }
  const snapshot = telemetry.snapshot();
  assert.equal(snapshot.recentTerminals.length, 128);
  assert.equal(snapshot.recentTerminals[0]?.requestId, "request-872");
  assert.equal(snapshot.recentSourceSpans.length, 32);
  assert.equal(snapshot.counters["query:full"], 1000);
  assert.ok(Object.isFrozen(snapshot.recentTerminals));
  assert.ok(Object.isFrozen(snapshot.recentTerminals[0]));
  const metrics = telemetry.prometheus();
  assert.doesNotMatch(metrics, /request-|operation-|source-/);
  assert.match(metrics, /pqe_requests_total\{query="query",outcome="full"\} 1000/u);
  assert.match(
    metrics,
    /pqe_source_phase_outcomes_total\{task="group",phase="physical",outcome="settled"\} 1000/u,
  );
  assert.match(metrics, /pqe_http_terminal_seconds_count\{operation="stream"\} 1000/u);
  assert.ok(metrics.length < 10000);
});

await test("telemetry registry and event cardinality are fixed and snapshots cannot mutate retained records", () => {
  for (const queries of [
    [],
    ["query", "query"],
    ["query\nsecret"],
    Array.from({ length: 65 }, (_, index) => `query-${index}`),
  ]) {
    assert.throws(() => new BoundedTelemetry(queries), /INVALID_TELEMETRY_REGISTRY/u);
  }
  const telemetry = new BoundedTelemetry(["query"]);
  telemetry.emit({
    name: "execution_terminal",
    value: 1,
    labels: { query: "foreign", status: "full" },
  });
  telemetry.emit({
    name: "execution_terminal",
    value: 1,
    labels: { query: "query", status: "full", tenant: "secret" },
  });
  telemetry.emit({
    name: "execution_terminal",
    value: 2,
    labels: { query: "query", status: "full" },
  });
  const record = { ...terminal };
  telemetry.terminal(record);
  record.requestId = "changed";
  assert.equal(telemetry.snapshot().recentTerminals[0]?.requestId, "request-1");
  assert.equal(telemetry.snapshot().rejectedTelemetry, 3);
});

await test("duration histograms use cumulative frozen buckets in seconds with exact boundary inclusion", () => {
  const histogram = new Histogram();
  histogram.observe(0.005);
  histogram.observe(0.01);
  histogram.observe(6);
  const lines = histogram.lines("duration", {});
  assert.ok(lines.includes('duration_bucket{le="0.005"} 1'));
  assert.ok(lines.includes('duration_bucket{le="0.01"} 2'));
  assert.ok(lines.includes('duration_bucket{le="5"} 2'));
  assert.ok(lines.includes('duration_bucket{le="+Inf"} 3'));
  assert.ok(lines.includes("duration_count 3"));
  for (const value of [-1, Number.NaN, Number.POSITIVE_INFINITY, 86401]) {
    assert.throws(() => histogram.observe(value), /INVALID_HISTOGRAM_OBSERVATION/u);
  }
});

await test("resource metrics fail closed on missing, duplicate or foreign sources and preserve declared scope", () => {
  const renderer = new ResourceMetrics(["postgres", "delivery"]);
  const sources = [
    { id: "postgres", capacityScope: "local_and_remote" as const, active: 2, queued: 1, debt: 1 },
    { id: "delivery", capacityScope: "local_io" as const, active: 0, queued: 0, debt: 0 },
  ];
  const sample = {
    ready: false,
    draining: false,
    owned: 1,
    preparations: 0,
    executions: 0,
    memoryBytes: 1024,
    quarantine: 1,
    rssBytes: 4096,
    heapUsedBytes: 2048,
    sources,
  };
  const text = renderer.render(sample);
  assert.match(text, /pqe_ready 0/u);
  assert.match(text, /pqe_quarantine_units 1/u);
  assert.match(
    text,
    /pqe_source_cancellation_debt\{source="postgres",capacity_scope="local_and_remote"\} 1/u,
  );
  assert.throws(
    () =>
      renderer.render({
        ...sample,
        sources: [sources[0], sources[0]].filter((source) => source !== undefined),
      }),
    /INVALID_RESOURCE_METRICS/u,
  );
  assert.throws(() => renderer.render({ ...sample, sources: [] }), /INVALID_RESOURCE_METRICS/u);
  assert.throws(
    () =>
      renderer.render({
        ...sample,
        sources: [
          {
            ...sources[0],
            id: "foreign",
            capacityScope: "local_io" as const,
            active: 0,
            queued: 0,
            debt: 0,
          },
          sources[1],
        ].filter((source) => source !== undefined),
      }),
    /INVALID_RESOURCE_METRICS/u,
  );
  assert.throws(() => renderer.render({ ...sample, owned: -1 }), /INVALID_RESOURCE_METRICS/u);
});

await test("maximum registry and adversarial correlation IDs preserve bounded aggregate output", () => {
  const telemetry = new BoundedTelemetry(
    Array.from({ length: 64 }, (_, index) => `query-${index}-${"a".repeat(100)}`),
  );
  const before = telemetry.prometheus();
  assert.ok(new TextEncoder().encode(before).length < 131072);
  for (let index = 0; index < 10000; index++) {
    telemetry.emit({
      name: "execution_terminal",
      value: 1,
      labels: { query: `foreign-${index}`, status: "full" },
    });
  }
  assert.deepEqual(telemetry.snapshot().counters, {});
  assert.equal(telemetry.snapshot().rejectedTelemetry, 10000);
  assert.ok(new TextEncoder().encode(telemetry.prometheus()).length < 131072);
});

await test("observability assets retain fixed safety limits and explicit measurement boundaries", async () => {
  const dashboardRaw: unknown = JSON.parse(
    await readFile(new URL("../ops/observability/dashboard.json", import.meta.url), "utf8"),
  );
  const rulesRaw: unknown = JSON.parse(
    await readFile(new URL("../ops/observability/alerts.rules.json", import.meta.url), "utf8"),
  );
  // These projections inspect the authored assets; they are not monitoring-server parsers.
  const dashboard = z
    .object({
      panels: z.array(
        z.object({
          title: z.string(),
          targets: z.array(z.object({ expr: z.string() })).optional(),
          options: z.object({ content: z.string() }).optional(),
        }),
      ),
    })
    .parse(dashboardRaw);
  const rules = z
    .strictObject({
      groups: z.array(
        z.strictObject({
          name: z.string(),
          interval: z.literal("15s"),
          rules: z.array(
            z.strictObject({
              alert: z.string(),
              expr: z.string(),
              for: z.string(),
              labels: z.strictObject({
                severity: z.enum(["warning", "critical"]),
                component: z.literal("pqe"),
              }),
              annotations: z.strictObject({ summary: z.string(), runbook: z.string() }),
            }),
          ),
        }),
      ),
    })
    .parse(rulesRaw);
  assert.equal(dashboard.panels.length, 19);
  assert.match(dashboard.panels[12]?.options?.content ?? "", /Empty series are missing evidence/u);
  const alerts = rules.groups.flatMap((group) => group.rules);
  assert.equal(alerts.length, 10);
  assert.equal(
    alerts.find((alert) => alert.alert === "PqeMissingMetricsRole")?.expr,
    'absent(up{job="pqe-worker"}) or absent(up{job="pqe-control"}) or absent(up{job="pqe-provider"})',
  );
  assert.equal(alerts.find((alert) => alert.alert === "PqeMissingMetricsRole")?.for, "30s");
  assert.equal(
    alerts.find((alert) => alert.alert === "PqeRssLimitExceeded")?.expr,
    "pqe_process_rss_bytes > 805306368",
  );
  assert.equal(
    alerts.find((alert) => alert.alert === "PqeHeapLimitExceeded")?.expr,
    "pqe_process_heap_used_bytes > 402653184",
  );
  assert.equal(alerts.find((alert) => alert.alert === "PqeSourceCancellationDebt")?.for, "0s");
  for (const alert of alerts) {
    const [path, anchor] = alert.annotations.runbook.split("#");
    assert.ok(path && anchor);
    const text = await readFile(new URL(`../${path}`, import.meta.url), "utf8");
    const anchors = text
      .split("\n")
      .filter((line) => /^#{1,6} /u.test(line))
      .map((line) =>
        line
          .replace(/^#{1,6} /u, "")
          .toLowerCase()
          .replace(/[^a-z0-9 -]/gu, "")
          .trim()
          .replace(/\s+/gu, "-"),
      );
    assert.ok(anchors.includes(anchor));
  }
  for (const panel of dashboard.panels) {
    for (const target of panel.targets ?? []) {
      assert.doesNotMatch(
        target.expr,
        /tenant|principal|request_id|operation_id|cursor|destination/u,
      );
    }
  }
});

await test("phase schema rejects getters, unknown keys and inconsistent cell reasons without retaining raw input", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  const phase = {
    requestId: "request-1",
    operationId: "operation-1",
    phase: "cell_outcome",
    kind: "group",
    outcome: "ready",
    reason: "none",
    elapsedMs: 0,
    amount: 18,
  };
  telemetry.phase(phase);
  telemetry.phase({ ...phase, reason: "upstream_error" });
  telemetry.phase({ ...phase, tenant: "secret" });
  telemetry.phase({ ...phase, amount: 201 });
  let getters = 0;
  const getter = { ...phase };
  Object.defineProperty(getter, "outcome", {
    get() {
      getters++;
      return "ready";
    },
  });
  telemetry.phase(getter);
  assert.equal(getters, 0);
  assert.equal(telemetry.snapshot().rejectedTelemetry, 4);
  assert.equal(telemetry.snapshot().recentPhases.length, 1);
  assert.match(
    telemetry.prometheus(),
    /pqe_cell_results_total\{outcome="ready",reason="none"\} 18/u,
  );
  assert.doesNotMatch(telemetry.prometheus(), /request-1|operation-1|secret/u);
});

for (const phase of ["source_queue", "source_intent_ack"]) {
  await test(`first group ${phase} rejection survives successful ring eviction and later rejections`, () => {
    const telemetry = new BoundedTelemetry(["query"]);
    const rejection = {
      requestId: "request.non-uuid_1",
      operationId: "request.non-uuid_1:optional:1",
      phase,
      kind: "group",
      outcome: "rejected",
      reason: "overloaded",
      elapsedMs: 106.25,
      amount: 0,
    };
    assert.equal(telemetry.snapshot().firstGroupAdmissionRejection, null);

    telemetry.phase(rejection);
    assert.equal(groupSourceAdmissionRejectionSchema.safeParse(rejection).success, true);
    assert.deepEqual(telemetry.snapshot().firstGroupAdmissionRejection, rejection);

    for (let index = 0; index < 64; index++) {
      telemetry.phase({
        ...rejection,
        requestId: `successful-${index}`,
        operationId: `successful-${index}:optional:1`,
        outcome: "success",
        reason: "none",
        elapsedMs: 1,
      });
    }

    const afterSuccesses = telemetry.snapshot();
    assert.equal(afterSuccesses.recentPhases.length, 32);
    assert.equal(
      afterSuccesses.recentPhases.some((record) => record.operationId === rejection.operationId),
      false,
    );
    assert.deepEqual(afterSuccesses.firstGroupAdmissionRejection, rejection);

    telemetry.phase({
      ...rejection,
      requestId: "later-request",
      operationId: "later-request:optional:2",
      elapsedMs: 99,
    });
    assert.deepEqual(telemetry.snapshot().firstGroupAdmissionRejection, rejection);
    assert.equal(telemetry.snapshot().rejectedTelemetry, 0);
    assert.doesNotMatch(
      telemetry.prometheus(),
      /request\.non-uuid_1|later-request|successful-|:optional:|requestId|operationId|request_id|operation_id/u,
    );
  });
}

await test("nonmatching, malformed and accessor group admission records cannot claim the first rejection", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  const rejection = {
    requestId: "request-1",
    operationId: "request-1:optional:1",
    phase: "source_intent_ack",
    kind: "group",
    outcome: "rejected",
    reason: "overloaded",
    elapsedMs: 101,
    amount: 0,
  };
  const ignored = [
    { ...rejection, operationId: null },
    { ...rejection, operationId: "foreign-request:optional:1" },
    { ...rejection, operationId: "request-10:optional:1" },
    { ...rejection, operationId: rejection.requestId },
    { ...rejection, kind: "root" },
    { ...rejection, phase: "source_settle_ack" },
    { ...rejection, outcome: "success", reason: "none" },
    { ...rejection, outcome: "failed", reason: "deadline" },
    { ...rejection, reason: "circuit_open" },
    { ...rejection, reason: "none" },
    { ...rejection, amount: 1 },
    { ...rejection, secret: "SECRET_DESTINATION" },
  ];
  for (const record of ignored) {
    assert.equal(groupSourceAdmissionRejectionSchema.safeParse(record).success, false);
    telemetry.phase(record);
    assert.equal(telemetry.snapshot().firstGroupAdmissionRejection, null);
  }

  let getterCalls = 0;
  for (const key of ["kind", "operationId"]) {
    const accessor = { ...rejection };
    Object.defineProperty(accessor, key, {
      get() {
        getterCalls++;
        throw new Error("SECRET_ACCESSOR");
      },
    });
    telemetry.phase(accessor);
    assert.equal(telemetry.snapshot().firstGroupAdmissionRejection, null);
  }
  assert.equal(getterCalls, 0);
  assert.doesNotMatch(JSON.stringify(telemetry.snapshot()), /SECRET_DESTINATION|SECRET_ACCESSOR/u);

  telemetry.phase(rejection);
  assert.deepEqual(telemetry.snapshot().firstGroupAdmissionRejection, rejection);
});

await test("retained group admission rejection copies input and remains immutable through snapshots", () => {
  const telemetry = new BoundedTelemetry(["query"]);
  const input = {
    requestId: "request-1",
    operationId: "request-1:optional:1",
    phase: "source_queue",
    kind: "group",
    outcome: "rejected",
    reason: "overloaded",
    elapsedMs: 10,
    amount: 0,
  };
  const expected = { ...input };
  telemetry.phase(input);

  input.requestId = "changed-request";
  input.operationId = "changed-request:optional:2";
  input.elapsedMs = 999;
  input.reason = "circuit_open";

  const snapshot = telemetry.snapshot();
  const retained = snapshot.firstGroupAdmissionRejection;
  assert.ok(retained);
  assert.deepEqual(retained, expected);
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(retained));
  assert.equal(Reflect.set(retained, "requestId", "changed-through-snapshot"), false);
  assert.equal(Reflect.set(retained, "elapsedMs", 999), false);
  assert.equal(Reflect.set(snapshot, "firstGroupAdmissionRejection", null), false);
  assert.deepEqual(telemetry.snapshot().firstGroupAdmissionRejection, expected);
  assert.deepEqual(snapshot.firstGroupAdmissionRejection, expected);
});

await test("resource sample validation rejects nested getters/prototypes and exports only observed optional costs", () => {
  const renderer = new ResourceMetrics(["data"]);
  const sample = {
    ready: true,
    draining: false,
    owned: 0,
    preparations: 0,
    executions: 0,
    memoryBytes: 0,
    quarantine: 0,
    rssBytes: 1024,
    heapUsedBytes: 512,
    sources: [{ id: "data", capacityScope: "local_io" as const, active: 0, queued: 0, debt: 0 }],
  };
  assert.doesNotMatch(
    renderer.render(sample),
    /event_loop|business_calls|control_statements|remote_outcomes/u,
  );
  let getters = 0;
  const getter = { ...sample };
  Object.defineProperty(getter, "rssBytes", {
    get() {
      getters++;
      return 1024;
    },
  });
  assert.throws(() => renderer.render(getter), /INVALID_RESOURCE_METRICS/u);
  const nested = { ...sample, sources: sample.sources.map((source) => ({ ...source })) };
  const source = nested.sources[0];
  assert.ok(source);
  Object.setPrototypeOf(source, { inherited: true });
  assert.throws(() => renderer.render(nested), /INVALID_RESOURCE_METRICS/u);
  assert.equal(getters, 0);
  const observed = renderer.render({
    ...sample,
    eventLoopP99Ms: 12.5,
    sources: [
      {
        ...sample.sources[0],
        id: "data",
        capacityScope: "local_io",
        active: 0,
        queued: 0,
        debt: 0,
        businessCalls: 4,
        controlStatements: 12,
        unknownRemoteOutcomes: 1,
      },
    ],
  });
  assert.match(observed, /pqe_process_event_loop_delay_seconds 0.0125/u);
  assert.match(
    observed,
    /pqe_source_business_calls_total\{source="data",capacity_scope="local_io"\} 4/u,
  );
  assert.match(
    observed,
    /pqe_source_remote_outcomes_unknown_total\{source="data",capacity_scope="local_io"\} 1/u,
  );
});

await test("all legal fixed phase combinations and a maximal query registry remain bounded in text and rings", () => {
  const telemetry = new BoundedTelemetry(
    Array.from({ length: 64 }, (_, index) => `query-${index}-${"x".repeat(100)}`),
  );
  for (const phase of telemetryPhases) {
    let amount = 0;
    if (phase === "cell_outcome") {
      amount = 200;
    } else if (phase === "writer_buffer") {
      amount = 1048576;
    } else if (phase === "publication" || phase === "writer_accepted") {
      amount = 524288;
    } else if (
      [
        "group_outcome",
        "source_dispatch",
        "remote_unknown",
        "interruption",
        "protocol_fault",
      ].includes(phase)
    ) {
      amount = 1;
    }
    let kind: TelemetryPhase["kind"] = "root";
    if (phase === "cell_outcome" || phase === "group_outcome") {
      kind = "group";
    } else if (
      [
        "preparation_admission",
        "preparation_envelope",
        "preparation_identity",
        "preparation",
        "execution_admission",
        "publication",
      ].includes(phase)
    ) {
      kind = "request";
    } else if (["cleanup", "cancellation_cleanup", "late_cleanup"].includes(phase)) {
      kind = "cleanup";
    } else if (
      [
        "initial_write",
        "writer_accepted",
        "writer_write",
        "writer_buffer",
        "interruption",
      ].includes(phase)
    ) {
      kind = "transport";
    }
    for (const outcome of telemetryOutcomes) {
      for (const reason of telemetryReasons) {
        const record = {
          requestId: "correlation-secret",
          operationId: "operation-secret",
          phase,
          kind,
          outcome,
          reason,
          elapsedMs: 100,
          amount,
        };
        if (phaseRecordSchema.safeParse(record).success) {
          telemetry.phase(record);
        }
      }
    }
  }
  const snapshot = telemetry.snapshot();
  assert.equal(snapshot.rejectedTelemetry, 0);
  assert.equal(snapshot.recentPhases.length, 32);
  assert.ok(Object.isFrozen(snapshot.recentPhases[0]));
  const text = telemetry.prometheus();
  assert.ok(new TextEncoder().encode(text).byteLength <= 196608);
  const sources = Array.from({ length: 16 }, (_, index) => ({
    id: `source-${index}-${"s".repeat(100)}`,
    capacityScope: "local_and_remote" as const,
    active: 0,
    queued: 0,
    debt: 0,
    businessCalls: Number.MAX_SAFE_INTEGER,
    controlStatements: Number.MAX_SAFE_INTEGER,
    unknownRemoteOutcomes: Number.MAX_SAFE_INTEGER,
  }));
  const resources = new ResourceMetrics(sources.map((source) => source.id)).render({
    ready: true,
    draining: false,
    owned: 0,
    preparations: 0,
    executions: 0,
    memoryBytes: 0,
    quarantine: 0,
    rssBytes: 805306368,
    heapUsedBytes: 402653184,
    eventLoopP99Ms: 60000,
    sources,
  });
  assert.ok(new TextEncoder().encode(text + resources).byteLength <= 262144);
  assert.doesNotMatch(text, /correlation-secret|operation-secret/u);
});
