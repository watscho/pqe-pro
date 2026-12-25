import { metricLine } from "../application/metric-line.ts";
import { performance } from "node:perf_hooks";

function eventLoopUtilization() {
  try {
    const value = performance.eventLoopUtilization();
    if (
      !Number.isFinite(value.idle) ||
      !Number.isFinite(value.active) ||
      !Number.isFinite(value.utilization) ||
      value.idle < 0 ||
      value.active < 0 ||
      value.utilization < 0 ||
      value.utilization > 1
    ) {
      return undefined;
    }

    return Object.freeze({
      idle: value.idle,
      active: value.active,
      utilization: value.utilization,
    });
  } catch {
    return undefined;
  }
}

export function processMetrics(component: "control" | "provider") {
  const memory = process.memoryUsage();
  const cpu = process.cpuUsage();
  const eventLoop = eventLoopUtilization();
  const labels = { component };
  const prometheus =
    [
      "# TYPE pqe_component_cpu_seconds_total counter",
      metricLine(
        "pqe_component_cpu_seconds_total",
        { ...labels, mode: "user" },
        cpu.user / 1000000,
      ),
      metricLine(
        "pqe_component_cpu_seconds_total",
        { ...labels, mode: "system" },
        cpu.system / 1000000,
      ),
      "# TYPE pqe_component_rss_bytes gauge",
      metricLine("pqe_component_rss_bytes", labels, memory.rss),
      "# TYPE pqe_component_heap_bytes gauge",
      metricLine("pqe_component_heap_bytes", labels, memory.heapUsed),
    ].join("\n") + "\n";
  return {
    json: {
      memory,
      cpu,
      uptimeSeconds: process.uptime(),
      ...(eventLoop ? { eventLoop } : {}),
    },
    prometheus,
  };
}

export function poolMetrics(
  component: "control" | "provider",
  pool: {
    readonly total: number;
    readonly idle: number;
    readonly queued: number;
    readonly fenced: boolean;
    readonly closed: boolean;
    readonly configuredMaximumUnits: number;
  },
) {
  const values = [
    ["connections", pool.total],
    ["idle", pool.idle],
    ["queued", pool.queued],
    ["fenced", Number(pool.fenced)],
    ["closed", Number(pool.closed)],
    ["configured_units", pool.configuredMaximumUnits],
  ] as const;
  return (
    values
      .map(
        ([suffix, value]) =>
          `# TYPE pqe_component_store_${suffix} gauge\n${metricLine(`pqe_component_store_${suffix}`, { component }, value)}`,
      )
      .join("\n") + "\n"
  );
}
