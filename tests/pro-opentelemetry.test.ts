import assert from "node:assert/strict";
import test from "node:test";
import {
  AggregationTemporality,
  DataPointType,
  MeterProvider,
  MetricReader,
  type CollectionResult,
} from "@opentelemetry/sdk-metrics";
import {
  BoundedTelemetry,
  openTelemetryInstruments,
  openTelemetryMetrics,
  telemetryCounterNames,
  telemetryGaugeNames,
  telemetryHistogramNames,
  type OpenTelemetryMeter,
  type TelemetryMetricsExporter,
} from "../src/exports/telemetry.ts";
import { durationBucketsSeconds } from "../src/telemetry/metrics.ts";

// The real OpenTelemetry metrics SDK is the boundary here, so no fake meter stands in for it.

class CollectingReader extends MetricReader {
  constructor() {
    super({ aggregationTemporalitySelector: () => AggregationTemporality.CUMULATIVE });
  }
  protected onShutdown(): Promise<void> {
    return Promise.resolve();
  }
  protected onForceFlush(): Promise<void> {
    return Promise.resolve();
  }
}

const terminal = {
  requestId: "request-secret-1",
  route: "stream",
  transport: "finished",
  logical: "full",
  cleanup: "released",
  elapsedMs: 120,
  rootElapsedMs: 30,
  requestedGroups: 2,
};
const span = {
  requestId: "request-secret-1",
  operationId: "operation-secret-1",
  sourceId: "postgres",
  kind: "group",
  phase: "physical",
  outcome: "settled",
  elapsedMs: 30,
};
const cell = {
  requestId: "request-secret-1",
  operationId: "operation-secret-1",
  phase: "cell_outcome",
  kind: "group",
  outcome: "ready",
  reason: "none",
  elapsedMs: 0,
  amount: 18,
};
const queueRejection = {
  requestId: "request-secret-1",
  operationId: "request-secret-1:optional:1",
  phase: "source_queue",
  kind: "group",
  outcome: "rejected",
  reason: "overloaded",
  elapsedMs: 40,
  amount: 0,
};

function feed(telemetry: BoundedTelemetry) {
  telemetry.emit({
    name: "execution_terminal",
    value: 1,
    labels: { query: "products.list.v1", status: "full" },
  });
  telemetry.emit({
    name: "execution_terminal",
    value: 1,
    labels: { query: "products.list.v1", status: "full" },
  });
  telemetry.terminal(terminal);
  telemetry.span(span);
  telemetry.phase(cell);
  telemetry.phase(queueRejection);
  // Refused by validation: counted as a rejection, never exported as data.
  telemetry.terminal({ ...terminal, route: "secret-route" });
}

function setup() {
  const reader = new CollectingReader();
  const provider = new MeterProvider({ readers: [reader] });
  // Compile-time check: the SDK's Meter satisfies the structural port this package declares.
  const meter: OpenTelemetryMeter = provider.getMeter("pqe-test");
  return { reader, provider, meter };
}

function metricsOf(result: CollectionResult) {
  assert.deepEqual(result.errors, []);
  return new Map(
    result.resourceMetrics.scopeMetrics.flatMap((scope) =>
      scope.metrics.map((metric) => [metric.descriptor.name, metric] as const),
    ),
  );
}

void test("the OpenTelemetry exporter mirrors accepted aggregates into a real SDK meter", async () => {
  const { reader, provider, meter } = setup();
  const telemetry = new BoundedTelemetry(["products.list.v1"], {
    exporter: openTelemetryMetrics(meter),
  });
  feed(telemetry);
  const metrics = metricsOf(await reader.collect());

  const counter = (name: string) => {
    const metric = metrics.get(name);
    assert.ok(metric, name);
    assert.equal(metric.dataPointType, DataPointType.SUM, name);
    return metric.dataPoints.map((point) => ({
      attributes: point.attributes,
      value: point.value,
    }));
  };
  assert.deepEqual(counter("pqe_requests"), [
    { attributes: { query: "products.list.v1", outcome: "full" }, value: 2 },
  ]);
  assert.deepEqual(counter("pqe_transport_terminals"), [
    { attributes: { operation: "stream", transport: "finished", cleanup: "released" }, value: 1 },
  ]);
  assert.deepEqual(counter("pqe_source_phase_outcomes"), [
    { attributes: { task: "group", phase: "physical", outcome: "settled" }, value: 1 },
  ]);
  assert.deepEqual(counter("pqe_cell_results"), [
    { attributes: { outcome: "ready", reason: "none" }, value: 18 },
  ]);
  assert.deepEqual(counter("pqe_phase_reasons"), [
    { attributes: { reason: "overloaded" }, value: 1 },
  ]);
  assert.deepEqual(counter("pqe_telemetry_rejected"), [{ attributes: {}, value: 1 }]);

  const histogram = (name: string) => {
    const metric = metrics.get(name);
    assert.ok(metric, name);
    assert.equal(metric.dataPointType, DataPointType.HISTOGRAM, name);
    assert.equal(metric.descriptor.unit, "s");
    return metric.dataPoints.map((point) => {
      const value = point.value as {
        count: number;
        sum?: number;
        buckets: { boundaries: number[] };
      };
      assert.deepEqual(value.buckets.boundaries, [...durationBucketsSeconds]);
      return { attributes: point.attributes, count: value.count, sum: value.sum };
    });
  };
  assert.deepEqual(histogram("pqe_http_terminal"), [
    { attributes: { operation: "stream" }, count: 1, sum: 0.12 },
  ]);
  assert.deepEqual(histogram("pqe_execution_initial"), [
    { attributes: { operation: "stream" }, count: 1, sum: 0.03 },
  ]);
  assert.deepEqual(histogram("pqe_phase"), [
    { attributes: { stage: "source_queue" }, count: 1, sum: 0.04 },
  ]);

  // Correlation identifiers and refused values never become attributes.
  const serialized = JSON.stringify([...metrics.values()].map((metric) => metric.dataPoints));
  assert.doesNotMatch(serialized, /secret/u);
  assert.equal(telemetry.exportFailures(), 0);
  await provider.shutdown();
});

void test("every exported aggregate has one OpenTelemetry instrument with its unit", async () => {
  const { reader, provider, meter } = setup();
  const exporter = openTelemetryMetrics(meter);
  assert.ok(Object.isFrozen(exporter));
  const names = [...telemetryCounterNames, ...telemetryHistogramNames, ...telemetryGaugeNames];
  assert.deepEqual(Object.keys(openTelemetryInstruments).sort(), [...names].sort());
  for (const name of names) {
    const instrument = openTelemetryInstruments[name];
    assert.doesNotMatch(instrument.name, /_total$|_seconds$|_bytes$/u, name);
    assert.equal(
      instrument.unit,
      name.endsWith("_seconds") ? "s" : name.includes("_bytes") ? "By" : "",
      name,
    );
  }
  // Instruments without data are not reported; the gauge reports once a value exists.
  assert.equal(metricsOf(await reader.collect()).size, 0);
  await provider.shutdown();
});

void test("the writer buffer gauge reports the high-water mark at collection", async () => {
  const { reader, provider, meter } = setup();
  const exporter = openTelemetryMetrics(meter);
  exporter.gauge("pqe_writer_buffer_high_water_bytes", {}, 4096);
  exporter.gauge("pqe_writer_buffer_high_water_bytes", {}, 8192);
  const gauge = metricsOf(await reader.collect()).get("pqe_writer_buffer_high_water");
  assert.ok(gauge);
  assert.equal(gauge.dataPointType, DataPointType.GAUGE);
  assert.equal(gauge.descriptor.unit, "By");
  assert.deepEqual(
    gauge.dataPoints.map((point) => point.value),
    [8192],
  );
  await provider.shutdown();
});

void test("a failing exporter changes neither execution nor the Prometheus aggregates", () => {
  const throwing: TelemetryMetricsExporter = {
    count() {
      throw new Error("exporter down");
    },
    observe() {
      throw new Error("exporter down");
    },
    gauge() {
      throw new Error("exporter down");
    },
  };
  const plain = new BoundedTelemetry(["products.list.v1"]);
  const mirrored = new BoundedTelemetry(["products.list.v1"], { exporter: throwing });
  feed(plain);
  assert.doesNotThrow(() => feed(mirrored));
  assert.equal(mirrored.prometheus(), plain.prometheus());
  assert.equal(mirrored.snapshot().rejectedTelemetry, plain.snapshot().rejectedTelemetry);
  assert.equal(plain.exportFailures(), 0);
  // Two requests; the terminal's count and two durations; the span; the cell's phase and result
  // counts; the rejection's phase count, duration and reason; the refused record. Each call failed.
  assert.equal(mirrored.exportFailures(), 12);
});
