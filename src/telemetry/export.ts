/**
 * Aggregates that `BoundedTelemetry` can mirror into a host metrics system. The names and label
 * keys are those of its Prometheus text; label values come from the same fixed, validated domains,
 * so correlation IDs never reach an exporter.
 */
export const telemetryCounterNames = Object.freeze([
  "pqe_requests_total",
  "pqe_transport_terminals_total",
  "pqe_source_phase_outcomes_total",
  "pqe_telemetry_rejected_total",
  "pqe_phase_observations_total",
  "pqe_cell_results_total",
  "pqe_phase_reasons_total",
  "pqe_source_dispatch_attempts_total",
  "pqe_publication_bytes_total",
  "pqe_output_bytes_total",
  "pqe_http_remote_outcomes_unknown_total",
] as const);
export const telemetryHistogramNames = Object.freeze([
  "pqe_http_terminal_seconds",
  "pqe_execution_initial_seconds",
  "pqe_phase_seconds",
] as const);
export const telemetryGaugeNames = Object.freeze(["pqe_writer_buffer_high_water_bytes"] as const);

export type TelemetryCounterName = (typeof telemetryCounterNames)[number];
export type TelemetryHistogramName = (typeof telemetryHistogramNames)[number];
export type TelemetryGaugeName = (typeof telemetryGaugeNames)[number];
export type TelemetryAttributes = Readonly<Record<string, string>>;

/**
 * Receives each accepted observation once, after `BoundedTelemetry` has validated and counted it.
 * A throwing exporter never changes execution or the Prometheus aggregates; `BoundedTelemetry`
 * counts the failure (`exportFailures()`).
 */
export interface TelemetryMetricsExporter {
  /** Adds a non-negative amount to a monotonic counter. */
  count(name: TelemetryCounterName, attributes: TelemetryAttributes, amount: number): void;
  /** Records a duration in seconds. */
  observe(name: TelemetryHistogramName, attributes: TelemetryAttributes, seconds: number): void;
  /** Reports the current value of a gauge. */
  gauge(name: TelemetryGaugeName, attributes: TelemetryAttributes, value: number): void;
}
