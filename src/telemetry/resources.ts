import * as z from "zod";
import { metricLine } from "../shared/application/metric-line.ts";
import { plainTelemetryTree } from "./validation.ts";

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const sourceSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u),
  capacityScope: z.enum(["local_io", "local_and_remote"]),
  active: count,
  queued: count,
  debt: count,
  businessCalls: count.optional(),
  controlStatements: count.optional(),
  unknownRemoteOutcomes: count.optional(),
});
export const workerMetricsSchema = z.strictObject({
  ready: z.boolean(),
  draining: z.boolean(),
  owned: count,
  preparations: count,
  executions: count,
  memoryBytes: count,
  quarantine: count,
  rssBytes: count,
  heapUsedBytes: count,
  eventLoopP99Ms: z.number().min(0).max(60000).nullable().optional(),
  sources: z.array(sourceSchema).max(16),
});
export type WorkerMetrics = Readonly<z.infer<typeof workerMetricsSchema>>;

/** A host-owned registry prevents resource IDs from creating unbounded scrape labels. */
export class ResourceMetrics {
  #sources: ReadonlySet<string>;

  constructor(sources: readonly string[]) {
    if (!plainTelemetryTree(sources)) {
      throw new Error("INVALID_METRIC_SOURCE_REGISTRY");
    }
    const parsed = z.array(sourceSchema.shape.id).min(1).max(16).safeParse(sources);
    if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) {
      throw new Error("INVALID_METRIC_SOURCE_REGISTRY");
    }
    this.#sources = new Set(parsed.data);
  }

  render(sample: WorkerMetrics): string {
    if (!plainTelemetryTree(sample)) {
      throw new Error("INVALID_RESOURCE_METRICS");
    }
    const parsed = workerMetricsSchema.safeParse(sample);
    if (
      !parsed.success ||
      parsed.data.sources.length !== this.#sources.size ||
      new Set(parsed.data.sources.map((source) => source.id)).size !== this.#sources.size ||
      parsed.data.sources.some((source) => !this.#sources.has(source.id))
    ) {
      throw new Error("INVALID_RESOURCE_METRICS");
    }
    const value = parsed.data;
    const gauges: Readonly<Record<string, number>> = {
      pqe_ready: Number(value.ready),
      pqe_draining: Number(value.draining),
      pqe_ownership_units: value.owned,
      pqe_preparations_active: value.preparations,
      pqe_executions_active: value.executions,
      pqe_reserved_memory_bytes: value.memoryBytes,
      pqe_quarantine_units: value.quarantine,
      pqe_process_rss_bytes: value.rssBytes,
      pqe_process_heap_used_bytes: value.heapUsedBytes,
    };
    const lines = Object.entries(gauges).flatMap(([name, amount]) => [
      `# TYPE ${name} gauge`,
      metricLine(name, {}, amount),
    ]);
    for (const [name, field] of [
      ["pqe_source_operations_active", "active"],
      ["pqe_source_operations_queued", "queued"],
      ["pqe_source_cancellation_debt", "debt"],
    ] as const) {
      lines.push(`# TYPE ${name} gauge`);
      for (const source of value.sources) {
        lines.push(
          metricLine(
            name,
            { source: source.id, capacity_scope: source.capacityScope },
            source[field],
          ),
        );
      }
    }
    if (value.eventLoopP99Ms !== undefined && value.eventLoopP99Ms !== null) {
      lines.push(
        "# TYPE pqe_process_event_loop_delay_seconds gauge",
        metricLine("pqe_process_event_loop_delay_seconds", {}, value.eventLoopP99Ms / 1000),
      );
    }
    for (const [name, field] of [
      ["pqe_source_business_calls_total", "businessCalls"],
      ["pqe_db_control_statements_total", "controlStatements"],
      ["pqe_source_remote_outcomes_unknown_total", "unknownRemoteOutcomes"],
    ] as const) {
      const observed = value.sources.filter((source) => source[field] !== undefined);
      if (observed.length) {
        lines.push(`# TYPE ${name} counter`);
      }
      for (const source of observed) {
        const amount = source[field];
        if (amount !== undefined) {
          lines.push(
            metricLine(name, { source: source.id, capacity_scope: source.capacityScope }, amount),
          );
        }
      }
    }
    return lines.join("\n") + "\n";
  }
}
