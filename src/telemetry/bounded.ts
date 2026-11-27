import { z } from "zod";
import type { Telemetry } from "../execution/application/generic-contracts.ts";
import { Histogram, increment, metricLine } from "./metrics.ts";
import { phaseRecordSchema, timedPhases, type PhaseRecord } from "./phase.ts";
import { plainFields, plainTelemetryTree } from "./validation.ts";
import { PreparationDiagnostics } from "./preparation-diagnostic.ts";
import { preDispatchDebtSchema, type PreDispatchDebt } from "./pre-dispatch-debt.ts";

const identifier = z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u);
const elapsed = z.number().min(0).max(86400000);
const status = z.enum(["full", "partial", "failed", "cancelled", "preinitial_failed"]);
const route = z.enum(["stream", "json", "enrichment"]);
const kind = z.enum(["identity", "authorization", "root", "group", "startup", "cancel", "probe"]);

export const terminalRecordSchema = z
  .strictObject({
    requestId: identifier,
    route,
    transport: z.enum(["finished", "interrupted"]),
    logical: status,
    cleanup: z.enum(["released", "quarantined"]),
    elapsedMs: elapsed,
    rootElapsedMs: elapsed.nullable(),
    requestedGroups: z.number().int().min(0).max(4),
  })
  .refine((record) => record.rootElapsedMs === null || record.rootElapsedMs <= record.elapsedMs);
export type TerminalRecord = Readonly<z.infer<typeof terminalRecordSchema>>;

const eventSchema = z.strictObject({
  name: z.literal("execution_terminal"),
  value: z.literal(1),
  labels: z.strictObject({
    query: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u),
    status,
  }),
});
export const sourceTraceSchema = z
  .strictObject({
    requestId: identifier,
    operationId: z.string().regex(/^[a-zA-Z0-9._:-]{1,256}$/u),
    sourceId: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u),
    kind,
    phase: z.enum(["logical", "physical"]),
    outcome: z.enum(["success", "failed", "settled", "debt"]),
    elapsedMs: elapsed,
  })
  .refine((record) =>
    record.phase === "logical"
      ? record.outcome === "success" || record.outcome === "failed"
      : record.outcome === "settled" || record.outcome === "debt",
  );
export type SanitizedSourceTrace = Readonly<z.infer<typeof sourceTraceSchema>>;

export const groupSourceAdmissionRejectionSchema = phaseRecordSchema
  .safeExtend({
    kind: z.literal("group"),
    phase: z.enum(["source_queue", "source_intent_ack"]),
    outcome: z.literal("rejected"),
    reason: z.literal("overloaded"),
    operationId: phaseRecordSchema.shape.operationId.unwrap(),
  })
  .refine((record) => record.operationId.startsWith(`${record.requestId}:`));
export type GroupSourceAdmissionRejection = Readonly<
  z.infer<typeof groupSourceAdmissionRejectionSchema>
>;

/** Fixed label domains and bounded copied records; correlation IDs never become metric labels. */
export class BoundedTelemetry implements Telemetry {
  #queries: Set<string>;
  #counts = new Map<string, number>();
  #records: TerminalRecord[] = [];
  #spans: SanitizedSourceTrace[] = [];
  #sourceCounts = new Map<string, number>();
  #terminalCounts = new Map<string, number>();
  #durations = new Map<string, Histogram>();
  #rootDurations = new Map<string, Histogram>();
  #dropped = 0;
  #phases: PhaseRecord[] = [];
  #firstGroupAdmissionRejection: GroupSourceAdmissionRejection | null = null;
  #firstPreDispatchDebt: PreDispatchDebt | null = null;
  #phaseCounts = new Map<string, number>();
  #phaseDurations = new Map<string, Histogram>();
  #cells = new Map<string, number>();
  #reasons = new Map<string, number>();
  #dispatch = new Map<string, number>();
  #byteCounts = new Map<string, number>();
  #writerHighWater: number | undefined;
  #remoteUnknown = 0;
  #preparation = new PreparationDiagnostics();

  constructor(queries: readonly string[]) {
    if (!plainTelemetryTree(queries)) {
      throw new Error("INVALID_TELEMETRY_REGISTRY");
    }
    const parsed = z
      .array(z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u))
      .min(1)
      .max(64)
      .safeParse(queries);
    if (!parsed.success || new Set(parsed.data).size !== parsed.data.length) {
      throw new Error("INVALID_TELEMETRY_REGISTRY");
    }
    this.#queries = new Set([...parsed.data, "unregistered"]);
  }

  emit(raw: unknown): void {
    try {
      if (!plainFields(raw, 3) || !plainFields(raw.labels, 2)) {
        this.#reject();
        return;
      }
      const parsed = eventSchema.safeParse(raw);
      if (!parsed.success || !this.#queries.has(parsed.data.labels.query)) {
        this.#reject();
        return;
      }
      increment(this.#counts, `${parsed.data.labels.query}:${parsed.data.labels.status}`);
    } catch {
      this.#reject();
    }
  }

  terminal(raw: unknown): void {
    try {
      if (!plainFields(raw, 9)) {
        this.#reject();
        return;
      }
      const parsed = terminalRecordSchema.safeParse(raw);
      if (!parsed.success) {
        this.#reject();
        return;
      }
      const record = Object.freeze(parsed.data);
      if (this.#records.length === 128) {
        this.#records.shift();
      }
      this.#records.push(record);
      increment(this.#terminalCounts, `${record.route}:${record.transport}:${record.cleanup}`);
      this.#histogram(this.#durations, record.route).observe(record.elapsedMs / 1000);
      if (record.rootElapsedMs !== null) {
        this.#histogram(this.#rootDurations, record.route).observe(record.rootElapsedMs / 1000);
      }
      this.#preparation.terminal(record);
    } catch {
      this.#reject();
    }
  }

  span(raw: unknown): void {
    try {
      if (!plainFields(raw, 7)) {
        this.#reject();
        return;
      }
      const parsed = sourceTraceSchema.safeParse(raw);
      if (!parsed.success) {
        this.#reject();
        return;
      }
      const record = Object.freeze(parsed.data);
      if (this.#spans.length === 32) {
        this.#spans.shift();
      }
      this.#spans.push(record);
      increment(this.#sourceCounts, `${record.kind}:${record.phase}:${record.outcome}`);
      this.#preparation.span(record);
    } catch {
      this.#reject();
    }
  }

  phase(raw: unknown): void {
    try {
      if (!plainFields(raw, 8)) {
        this.#reject();
        return;
      }
      const parsed = phaseRecordSchema.safeParse(raw);
      if (!parsed.success) {
        this.#reject();
        return;
      }
      const record = Object.freeze(parsed.data);

      if (
        this.#firstGroupAdmissionRejection === null &&
        record.kind === "group" &&
        (record.phase === "source_queue" || record.phase === "source_intent_ack") &&
        record.outcome === "rejected" &&
        record.reason === "overloaded" &&
        record.operationId !== null
      ) {
        const rejection = groupSourceAdmissionRejectionSchema.safeParse(record);
        if (rejection.success) {
          this.#firstGroupAdmissionRejection = Object.freeze(rejection.data);
        }
      }

      if (this.#phases.length === 32) {
        this.#phases.shift();
      }
      this.#phases.push(record);
      increment(this.#phaseCounts, `${record.phase}:${record.outcome}`);
      if (timedPhases.includes(record.phase)) {
        this.#histogram(this.#phaseDurations, record.phase).observe(record.elapsedMs / 1000);
      }
      if (record.reason !== "none") {
        increment(this.#reasons, record.reason);
      }
      if (record.phase === "cell_outcome") {
        this.#add(this.#cells, `${record.outcome}:${record.reason}`, record.amount);
      }
      if (record.phase === "source_dispatch") {
        increment(this.#dispatch, record.kind);
      }
      if (record.phase === "publication" || record.phase === "writer_accepted") {
        this.#add(this.#byteCounts, record.phase, record.amount);
      }
      if (record.phase === "writer_buffer") {
        this.#writerHighWater = Math.max(this.#writerHighWater ?? 0, record.amount);
      }
      if (record.phase === "remote_unknown") {
        this.#remoteUnknown = Math.min(
          Number.MAX_SAFE_INTEGER,
          this.#remoteUnknown + record.amount,
        );
      }
      this.#preparation.phase(record);
    } catch {
      this.#reject();
    }
  }
  #add(target: Map<string, number>, key: string, amount: number): void {
    target.set(key, Math.min(Number.MAX_SAFE_INTEGER, (target.get(key) ?? 0) + amount));
  }
  preDispatchDebt(raw: unknown): void {
    try {
      if (!plainTelemetryTree(raw)) {
        this.#dropped++;
        return;
      }

      const parsed = preDispatchDebtSchema.safeParse(raw);

      if (!parsed.success) {
        this.#dropped++;
        return;
      }

      this.#firstPreDispatchDebt ??= parsed.data;
    } catch {
      this.#dropped++;
    }
  }

  snapshot() {
    return Object.freeze({
      counters: Object.freeze(Object.fromEntries(this.#counts)),
      recentTerminals: Object.freeze([...this.#records]),
      recentSourceSpans: Object.freeze([...this.#spans]),
      rejectedTelemetry: this.#dropped,
      recentPhases: Object.freeze([...this.#phases]),
      firstGroupAdmissionRejection: this.#firstGroupAdmissionRejection,
      firstPreDispatchDebt: this.#firstPreDispatchDebt,
      preparationDiagnostics: this.#preparation.snapshot(),
    });
  }

  /** Aggregate-only output for the host's existing protected metrics boundary. */
  prometheus(): string {
    const lines = [
      "# HELP pqe_requests_total Logical execution outcomes, including preinitial failure.",
      "# TYPE pqe_requests_total counter",
    ];
    for (const query of this.#queries) {
      for (const outcome of status.options) {
        lines.push(
          metricLine(
            "pqe_requests_total",
            { query, outcome },
            this.#counts.get(`${query}:${outcome}`) ?? 0,
          ),
        );
      }
    }
    lines.push(
      "# HELP pqe_transport_terminals_total Observed transport and cleanup dispositions.",
      "# TYPE pqe_transport_terminals_total counter",
    );
    for (const [key, value] of this.#terminalCounts) {
      const [operation = "", transport = "", cleanup = ""] = key.split(":");
      lines.push(
        metricLine("pqe_transport_terminals_total", { operation, transport, cleanup }, value),
      );
    }
    lines.push(
      "# HELP pqe_source_phase_outcomes_total Source phase completions; physical debt is distinct from logical failure.",
      "# TYPE pqe_source_phase_outcomes_total counter",
    );
    for (const [key, value] of this.#sourceCounts) {
      const [task = "", phase = "", outcome = ""] = key.split(":");
      lines.push(metricLine("pqe_source_phase_outcomes_total", { task, phase, outcome }, value));
    }
    for (const [name, histograms] of [
      ["pqe_http_terminal_seconds", this.#durations],
      ["pqe_execution_initial_seconds", this.#rootDurations],
    ] as const) {
      lines.push(`# TYPE ${name} histogram`);
      for (const [operation, histogram] of histograms) {
        lines.push(...histogram.lines(name, { operation }));
      }
    }
    lines.push(
      "# TYPE pqe_telemetry_rejected_total counter",
      metricLine("pqe_telemetry_rejected_total", {}, this.#dropped),
    );
    lines.push("# TYPE pqe_phase_observations_total counter");
    for (const [key, value] of this.#phaseCounts) {
      const [stage = "", outcome = ""] = key.split(":");
      lines.push(metricLine("pqe_phase_observations_total", { stage, outcome }, value));
    }
    lines.push("# TYPE pqe_phase_seconds histogram");
    for (const [stage, histogram] of this.#phaseDurations) {
      lines.push(...histogram.lines("pqe_phase_seconds", { stage }));
    }
    lines.push("# TYPE pqe_cell_results_total counter");
    for (const [key, value] of this.#cells) {
      const [outcome = "", reason = ""] = key.split(":");
      lines.push(metricLine("pqe_cell_results_total", { outcome, reason }, value));
    }
    lines.push("# TYPE pqe_phase_reasons_total counter");
    for (const [reason, value] of this.#reasons) {
      lines.push(metricLine("pqe_phase_reasons_total", { reason }, value));
    }
    lines.push("# TYPE pqe_source_dispatch_attempts_total counter");
    for (const [task, value] of this.#dispatch) {
      lines.push(metricLine("pqe_source_dispatch_attempts_total", { task }, value));
    }
    for (const [stage, value] of this.#byteCounts) {
      const name =
        stage === "publication" ? "pqe_publication_bytes_total" : "pqe_output_bytes_total";
      lines.push(`# TYPE ${name} counter`, metricLine(name, {}, value));
    }
    if (this.#writerHighWater !== undefined) {
      lines.push(
        "# TYPE pqe_writer_buffer_high_water_bytes gauge",
        metricLine("pqe_writer_buffer_high_water_bytes", {}, this.#writerHighWater),
      );
    }
    if (this.#phaseCounts.has("remote_unknown:observed")) {
      lines.push(
        "# TYPE pqe_http_remote_outcomes_unknown_total counter",
        metricLine("pqe_http_remote_outcomes_unknown_total", {}, this.#remoteUnknown),
      );
    }
    const text = lines.join("\n") + "\n";
    if (new TextEncoder().encode(text).byteLength > 196608) {
      throw new Error("BOUNDED_TELEMETRY_TEXT_LIMIT");
    }
    return text;
  }

  #histogram(target: Map<string, Histogram>, operation: string): Histogram {
    let histogram = target.get(operation);
    if (!histogram) {
      histogram = new Histogram();
      target.set(operation, histogram);
    }
    return histogram;
  }

  #reject(): void {
    this.#dropped = Math.min(Number.MAX_SAFE_INTEGER, this.#dropped + 1);
  }
}
