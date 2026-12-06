import { durationBucketsSeconds } from "./metrics.ts";
import {
  telemetryCounterNames,
  telemetryGaugeNames,
  telemetryHistogramNames,
  type TelemetryAttributes,
  type TelemetryCounterName,
  type TelemetryGaugeName,
  type TelemetryHistogramName,
  type TelemetryMetricsExporter,
} from "./export.ts";

/**
 * The part of an OpenTelemetry `Meter` (`@opentelemetry/api` 1.7 or later) that the exporter uses.
 * The host passes its own meter, for example `metrics.getMeter("pqe")`; this package does not
 * depend on OpenTelemetry.
 */
export interface OpenTelemetryMeter {
  createCounter(
    name: string,
    options?: { description?: string; unit?: string },
  ): { add(value: number, attributes?: Record<string, string>): void };
  createHistogram(
    name: string,
    options?: {
      description?: string;
      unit?: string;
      advice?: { explicitBucketBoundaries?: number[] };
    },
  ): { record(value: number, attributes?: Record<string, string>): void };
  createObservableGauge(
    name: string,
    options?: { description?: string; unit?: string },
  ): {
    addCallback(
      callback: (result: {
        observe(value: number, attributes?: Record<string, string>): void;
      }) => void,
    ): void;
  };
}

interface Instrument {
  readonly name: string;
  readonly unit: string;
  readonly description: string;
}

/**
 * OpenTelemetry instrument names follow its conventions: no `_total` suffix, and seconds or bytes
 * in `unit` rather than in the name. Counts carry no unit.
 */
export const openTelemetryInstruments: Readonly<
  Record<TelemetryCounterName | TelemetryHistogramName | TelemetryGaugeName, Instrument>
> = Object.freeze({
  pqe_requests_total: {
    name: "pqe_requests",
    unit: "",
    description: "Logical execution outcomes, including preinitial failure.",
  },
  pqe_transport_terminals_total: {
    name: "pqe_transport_terminals",
    unit: "",
    description: "Observed transport and cleanup dispositions.",
  },
  pqe_source_phase_outcomes_total: {
    name: "pqe_source_phase_outcomes",
    unit: "",
    description: "Source phase completions; physical debt is distinct from logical failure.",
  },
  pqe_telemetry_rejected_total: {
    name: "pqe_telemetry_rejected",
    unit: "",
    description: "Telemetry observations refused by validation.",
  },
  pqe_phase_observations_total: {
    name: "pqe_phase_observations",
    unit: "",
    description: "Lifecycle phase observations by stage and outcome.",
  },
  pqe_cell_results_total: {
    name: "pqe_cell_results",
    unit: "",
    description: "Group cell results by outcome and reason.",
  },
  pqe_phase_reasons_total: {
    name: "pqe_phase_reasons",
    unit: "",
    description: "Phase observations with a reason other than none.",
  },
  pqe_source_dispatch_attempts_total: {
    name: "pqe_source_dispatch_attempts",
    unit: "",
    description: "Source business dispatch attempts by task kind.",
  },
  pqe_publication_bytes_total: {
    name: "pqe_publication",
    unit: "By",
    description: "Bytes published to response channels.",
  },
  pqe_output_bytes_total: {
    name: "pqe_output",
    unit: "By",
    description: "Bytes accepted by response writers.",
  },
  pqe_http_remote_outcomes_unknown_total: {
    name: "pqe_http_remote_outcomes_unknown",
    unit: "",
    description: "HTTP source operations whose remote outcome stayed unknown.",
  },
  pqe_http_terminal_seconds: {
    name: "pqe_http_terminal",
    unit: "s",
    description: "Time from request start to the terminal record, by route.",
  },
  pqe_execution_initial_seconds: {
    name: "pqe_execution_initial",
    unit: "s",
    description: "Root phase duration, by route.",
  },
  pqe_phase_seconds: {
    name: "pqe_phase",
    unit: "s",
    description: "Duration of each timed lifecycle phase.",
  },
  pqe_writer_buffer_high_water_bytes: {
    name: "pqe_writer_buffer_high_water",
    unit: "By",
    description: "Highest observed response writer buffer.",
  },
});

/**
 * Creates the OpenTelemetry instruments once, on the host's meter, and returns an exporter for
 * `new BoundedTelemetry(queries, { exporter })`. Instrument creation errors reach the caller;
 * recording errors are counted by `BoundedTelemetry` and never reach execution.
 */
export function openTelemetryMetrics(meter: OpenTelemetryMeter): TelemetryMetricsExporter {
  const counters = new Map<string, ReturnType<OpenTelemetryMeter["createCounter"]>>();
  for (const name of telemetryCounterNames) {
    const { name: instrument, unit, description } = openTelemetryInstruments[name];
    counters.set(
      name,
      meter.createCounter(instrument, unit === "" ? { description } : { unit, description }),
    );
  }
  const histograms = new Map<string, ReturnType<OpenTelemetryMeter["createHistogram"]>>();
  for (const name of telemetryHistogramNames) {
    const { name: instrument, unit, description } = openTelemetryInstruments[name];
    histograms.set(
      name,
      meter.createHistogram(instrument, {
        unit,
        description,
        advice: { explicitBucketBoundaries: [...durationBucketsSeconds] },
      }),
    );
  }
  // One value per gauge: the last reported one, read when the host's reader collects.
  const gauges = new Map<string, { attributes: Record<string, string>; value: number }>();
  for (const name of telemetryGaugeNames) {
    const { name: instrument, unit, description } = openTelemetryInstruments[name];
    meter.createObservableGauge(instrument, { unit, description }).addCallback((result) => {
      const current = gauges.get(name);
      if (current) {
        result.observe(current.value, { ...current.attributes });
      }
    });
  }
  return Object.freeze({
    count(name: TelemetryCounterName, attributes: TelemetryAttributes, amount: number) {
      counters.get(name)?.add(amount, { ...attributes });
    },
    observe(name: TelemetryHistogramName, attributes: TelemetryAttributes, seconds: number) {
      histograms.get(name)?.record(seconds, { ...attributes });
    },
    gauge(name: TelemetryGaugeName, attributes: TelemetryAttributes, value: number) {
      gauges.set(name, { attributes: { ...attributes }, value });
    },
  });
}
