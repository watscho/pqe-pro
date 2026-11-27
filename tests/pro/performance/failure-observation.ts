import { intentTimingSnapshotSchema } from "../../../src/execution/infrastructure/coordination/intent-timing.ts";
import { z } from "zod";
import { phaseRecordSchema } from "../../../src/telemetry/phase.ts";
import {
  groupSourceAdmissionRejectionSchema,
  sourceTraceSchema,
} from "../../../src/telemetry/bounded.ts";
import { preparationTelemetrySnapshotSchema } from "../../../src/telemetry/preparation-diagnostic.ts";
import { preDispatchDebtSchema } from "../../../src/telemetry/pre-dispatch-debt.ts";
import { postgresPreparationDiagnosticSchema } from "../../../src/execution/infrastructure/postgres/preparation-diagnostic.ts";
import { plainFields, plainTelemetryTree } from "../../../src/telemetry/validation.ts";
import { qualificationRequestId, unexpected, type Attempt, type AttemptResult } from "./model.ts";
import { observationGateFactsSchema } from "./observer.ts";
import { captureControllerFailure } from "./controller-failure.ts";

const contextSchema = z
  .strictObject({
    window: z
      .string()
      .regex(
        /^(?:warmup|control-witness-600s|smoke-not-soak|comparison-mixed-[12]-[123]-[BCD]|stress-(?:15|30|60|120)-[123]|tenant-skew-90-percent|soak-7200s)$/u,
      ),
    index: z.number().int().min(0).max(215999),
    workerIndex: z.number().int().min(0).max(2),
    generation: z.uuid(),
    requestId: qualificationRequestId.nullable(),
    requestIds: z.array(qualificationRequestId).max(2),
  })
  .refine(
    (value) =>
      new Set(value.requestIds).size === value.requestIds.length &&
      (value.requestId === null || value.requestIds[0] === value.requestId),
  );
type Context = z.infer<typeof contextSchema>;
const sourceFactsSchema = observationGateFactsSchema.shape.resources.shape.sources.element.extend({
  id: z.enum(["data", "delivery"]),
});
const resourceFactsSchema = observationGateFactsSchema.shape.resources.extend({
  sources: z.array(sourceFactsSchema).max(16),
});
const snapshotSchema = z.strictObject({
  workerFirstPreDispatchDebt: z
    .strictObject({
      scope: z.literal("worker"),
      correlation: z.enum(["same_request", "different_request"]),
      record: preDispatchDebtSchema.refine(
        (record) => record.sourceId === "data" || record.sourceId === "delivery",
      ),
    })
    .nullable(),
  workerFirstGroupAdmissionRejection: z
    .strictObject({
      scope: z.literal("worker"),
      correlation: z.enum(["same_request", "different_request"]),
      record: groupSourceAdmissionRejectionSchema,
    })
    .nullable(),
  recentPhases: z.array(phaseRecordSchema).max(32),
  recentSourceSpans: z
    .array(
      sourceTraceSchema.refine((span) => span.sourceId === "data" || span.sourceId === "delivery"),
    )
    .max(32),
  resources: resourceFactsSchema,
  preparationDiagnostics: z.strictObject({
    authority: intentTimingSnapshotSchema,
    telemetry: preparationTelemetrySnapshotSchema,
    postgres: z
      .array(postgresPreparationDiagnosticSchema)
      .max(6)
      .refine(
        (records) =>
          new Set(records.map((value) => JSON.stringify([value.requestId, value.operationId])))
            .size === records.length,
      ),
  }),
});
type Snapshot = z.infer<typeof snapshotSchema>;
type Status =
  | "captured"
  | "no_correlated_records"
  | "capture_failed"
  | "validation_failed"
  | "request_id_unavailable"
  | "record_bound_exceeded";
const emptySnapshot = {
  workerFirstPreDispatchDebt: null,
  workerFirstGroupAdmissionRejection: null,
  recentPhases: [],
  recentSourceSpans: [],
  preparationDiagnostics: {
    authority: { records: [], omitted: 0 },
    telemetry: { records: [], pending: 0, omitted: 0 },
    postgres: [],
  },
};
type CaptureStage = "first_failure" | "after_original_attempts";

function record(context: Context, status: Status, stage: CaptureStage, snapshot?: Snapshot) {
  return {
    type: "attempt_failure_diagnostics" as const,
    ...context,
    status,
    stage,
    ...(snapshot ?? emptySnapshot),
  };
}

function fields(value: unknown, keys: readonly string[]) {
  if (!plainFields(value, 32)) {
    throw new Error("INVALID_FAILURE_OBSERVATION");
  }
  return Object.fromEntries(keys.map((key) => [key, value[key]]));
}

function resourceFacts(raw: unknown) {
  const value = fields(raw, [
    "owned",
    "preparations",
    "executions",
    "memoryBytes",
    "quarantine",
    "physical",
    "sources",
    "postgres",
    "delivery",
  ]);
  const postgres = fields(value.postgres, ["active", "cancelActive", "debt", "pool", "probe"]);
  if (
    !plainTelemetryTree(value.sources) ||
    !Array.isArray(value.sources) ||
    value.sources.length > 16
  ) {
    throw new Error("INVALID_FAILURE_OBSERVATION");
  }
  return {
    ...value,
    physical: fields(value.physical, ["active", "debt"]),
    sources: value.sources.map((source: unknown) =>
      fields(source, ["id", "active", "queued", "debt"]),
    ),
    postgres: {
      ...postgres,
      pool: fields(postgres.pool, ["total", "idle", "queued"]),
      probe: fields(postgres.probe, ["total", "idle", "queued"]),
    },
    delivery: fields(value.delivery, ["active", "debt", "verified"]),
  };
}

function validateOperationCorrelation(value: {
  readonly requestId: string;
  readonly operationId: string | null;
}) {
  if (value.operationId === null) {
    return;
  }

  const [requestId, task, sequence, extra] = value.operationId.split(":");
  if (
    requestId !== value.requestId ||
    extra !== undefined ||
    !task ||
    ![
      "identity",
      "authorization",
      "root",
      "reviews",
      "delivery",
      "activity",
      "owners",
      "labels",
      "audit",
    ].includes(task) ||
    !sequence ||
    !/^[1-9][0-9]*$/u.test(sequence)
  ) {
    throw new Error("INVALID_FAILURE_CORRELATION");
  }
}

function snapshot(raw: unknown, context: Context): Snapshot {
  if (!plainFields(raw, 32) || !plainFields(raw.telemetry, 16)) {
    throw new Error("INVALID_FAILURE_OBSERVATION");
  }
  const selected = {
    recentPhases: raw.telemetry.recentPhases,
    recentSourceSpans: raw.telemetry.recentSourceSpans,
  };
  const firstDebtRaw = raw.telemetry.firstPreDispatchDebt ?? null;
  if (!plainFields(raw.telemetry.preparationDiagnostics, 3)) {
    throw new Error("INVALID_FAILURE_OBSERVATION");
  }
  const telemetryPreparations = raw.telemetry.preparationDiagnostics;
  const resources = fields(raw.resources, ["postgres", "authorityIntentTimings"]);
  const postgresPreparations = fields(resources.postgres, ["preparationDiagnostics"]);
  // Validate each ring separately within the maintained plain-tree traversal budget.
  if (
    !plainTelemetryTree(raw.telemetry.firstGroupAdmissionRejection) ||
    !plainTelemetryTree(firstDebtRaw) ||
    !plainTelemetryTree(selected.recentPhases) ||
    !plainTelemetryTree(selected.recentSourceSpans) ||
    !plainTelemetryTree(telemetryPreparations.records) ||
    !plainTelemetryTree(postgresPreparations.preparationDiagnostics) ||
    !plainTelemetryTree(resources.authorityIntentTimings)
  ) {
    throw new Error("INVALID_FAILURE_OBSERVATION");
  }
  const firstRejection = groupSourceAdmissionRejectionSchema
    .nullable()
    .parse(raw.telemetry.firstGroupAdmissionRejection);
  const firstDebt = preDispatchDebtSchema.nullable().parse(firstDebtRaw);
  let workerFirstDebt: Snapshot["workerFirstPreDispatchDebt"] = null;

  if (firstDebt) {
    qualificationRequestId.parse(firstDebt.requestId);
    validateOperationCorrelation(firstDebt);
    workerFirstDebt = {
      scope: "worker",
      correlation: context.requestIds.includes(firstDebt.requestId)
        ? "same_request"
        : "different_request",
      record: firstDebt,
    };
  }

  let workerFirstRejection: Snapshot["workerFirstGroupAdmissionRejection"] = null;
  if (firstRejection) {
    qualificationRequestId.parse(firstRejection.requestId);
    validateOperationCorrelation(firstRejection);

    workerFirstRejection = {
      scope: "worker",
      correlation: context.requestIds.includes(firstRejection.requestId)
        ? "same_request"
        : "different_request",
      record: firstRejection,
    };
  }

  const value = snapshotSchema.parse({
    ...selected,
    workerFirstPreDispatchDebt: workerFirstDebt,
    workerFirstGroupAdmissionRejection: workerFirstRejection,
    resources: resourceFacts(raw.resources),
    preparationDiagnostics: {
      authority: resources.authorityIntentTimings,
      telemetry: telemetryPreparations,
      postgres: postgresPreparations.preparationDiagnostics,
    },
  });
  if (
    value.preparationDiagnostics.telemetry.records.some(
      (diagnostic) =>
        diagnostic.sourceId !== null &&
        diagnostic.sourceId !== "data" &&
        diagnostic.sourceId !== "delivery",
    )
  ) {
    throw new Error("INVALID_FAILURE_OBSERVATION");
  }
  const ids = new Set(context.requestIds);
  function correlated(value: { readonly requestId: string; readonly operationId: string | null }) {
    if (!ids.has(value.requestId)) {
      return false;
    }
    validateOperationCorrelation(value);
    return true;
  }
  return {
    workerFirstPreDispatchDebt: value.workerFirstPreDispatchDebt,
    workerFirstGroupAdmissionRejection: value.workerFirstGroupAdmissionRejection,
    recentPhases: value.recentPhases.filter(correlated),
    recentSourceSpans: value.recentSourceSpans.filter(correlated),
    resources: value.resources,
    preparationDiagnostics: {
      authority: {
        ...value.preparationDiagnostics.authority,
        records: value.preparationDiagnostics.authority.records.filter(correlated),
      },
      telemetry: {
        ...value.preparationDiagnostics.telemetry,
        records: value.preparationDiagnostics.telemetry.records.filter(correlated),
      },
      postgres: value.preparationDiagnostics.postgres.filter(correlated),
    },
  };
}

interface AttemptFailureInput {
  readonly window: string;
  readonly attempt: Attempt;
  readonly result: AttemptResult;
  readonly generation: string;
  readonly stress: boolean;
}

/** One first-failure read and one later original-attempt read; neither retries or grants work. */
export class FirstAttemptFailureObservation {
  #claimed = false;
  #context: Context | undefined;
  #afterAttemptsClaimed = false;

  async capture(input: AttemptFailureInput, read: () => Promise<unknown>) {
    if (
      this.#claimed ||
      !unexpected(input.result, input.attempt.cancellationIntent, input.stress)
    ) {
      return null;
    }
    this.#claimed = true;
    const context = contextSchema.parse({
      window: input.window,
      index: input.attempt.index,
      workerIndex: input.attempt.worker,
      generation: input.generation,
      requestId: input.result.rootRequestId,
      requestIds: input.result.requestIds,
    });
    this.#context = context;
    return await this.#capture(context, "first_failure", read);
  }

  /** The caller owns the attempt/cleanup barrier; pending physical facts stay explicitly pending. */
  async captureAfterAttempts(read: (workerIndex: number) => Promise<unknown>) {
    if (!this.#context || this.#afterAttemptsClaimed) {
      return null;
    }
    this.#afterAttemptsClaimed = true;
    const context = this.#context;
    return await this.#capture(context, "after_original_attempts", () => read(context.workerIndex));
  }

  async #capture(context: Context, stage: CaptureStage, read: () => Promise<unknown>) {
    if (context.requestIds.length === 0) {
      return record(context, "request_id_unavailable", stage);
    }
    let raw: unknown;
    try {
      raw = await read();
    } catch {
      return record(context, "capture_failed", stage);
    }
    let observed: Snapshot;
    try {
      observed = snapshot(raw, context);
    } catch {
      return record(context, "validation_failed", stage);
    }
    const status =
      observed.recentPhases.length ||
      observed.recentSourceSpans.length ||
      observed.preparationDiagnostics.authority.records.length ||
      observed.preparationDiagnostics.telemetry.records.length ||
      observed.preparationDiagnostics.postgres.length ||
      observed.workerFirstPreDispatchDebt?.correlation === "same_request" ||
      observed.workerFirstGroupAdmissionRejection?.correlation === "same_request"
        ? "captured"
        : "no_correlated_records";
    const result = record(context, status, stage, observed);
    if (new TextEncoder().encode(JSON.stringify(result) + "\n").byteLength > 65536) {
      return record(context, "record_bound_exceeded", stage);
    }
    return result;
  }
}

/** Retain a second outcome class only in a failed, unmeasured comparison warmup. */
export class AttemptFailureObservations {
  readonly #primary = new FirstAttemptFailureObservation();
  readonly #otherWarmupOutcome = new FirstAttemptFailureObservation();
  readonly #comparison: boolean;
  #firstWasPartial: boolean | undefined;
  #afterAttemptsClaimed = false;

  constructor(comparison: boolean) {
    this.#comparison = comparison;
  }

  async capture(input: AttemptFailureInput, read: () => Promise<unknown>) {
    if (!unexpected(input.result, input.attempt.cancellationIntent, input.stress)) {
      return null;
    }

    const partial = input.result.outcome === "partial";

    if (this.#firstWasPartial === undefined) {
      this.#firstWasPartial = partial;
      const diagnostic = await this.#primary.capture(input, read);

      return diagnostic ? { primary: true, diagnostic } : null;
    }

    if (!this.#comparison || input.window !== "warmup" || partial === this.#firstWasPartial) {
      return null;
    }

    const diagnostic = await this.#otherWarmupOutcome.capture(input, read);

    return diagnostic ? { primary: false, diagnostic } : null;
  }

  async *captureAfterAttempts(
    read: (workerIndex: number) => Promise<unknown>,
    readControl?: () => Promise<unknown>,
  ) {
    if (this.#firstWasPartial === undefined || this.#afterAttemptsClaimed) {
      return;
    }

    // One finalizer owns the complete worker-before-coordinator sequence.
    this.#afterAttemptsClaimed = true;

    let capturedFailure = false;

    for (const observer of [this.#primary, this.#otherWarmupOutcome]) {
      const diagnostic = await observer.captureAfterAttempts(read);

      if (diagnostic) {
        capturedFailure = true;
        yield diagnostic;
      }
    }

    if (!capturedFailure || !readControl) {
      return;
    }

    yield await captureControllerFailure("after_original_attempts", readControl);
  }
}
