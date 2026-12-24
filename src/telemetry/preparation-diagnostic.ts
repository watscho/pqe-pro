import * as z from "zod";
import { assertPlain } from "../execution/domain/query-model.ts";
import { telemetryReasons } from "../execution/application/generic-contracts.ts";
import type { SanitizedSourceTrace, TerminalRecord } from "./bounded.ts";
import { phaseRecordSchema, type PhaseRecord } from "./phase.ts";

const kinds = z.enum(["identity", "authorization"]);
const identifier = z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u);
const operationId = z.string().regex(/^[a-zA-Z0-9._:-]{1,256}$/u);
const sourceId = z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u);
const elapsed = z.number().min(0).max(86400000);
const preparationPhases = [
  "source_queue",
  "source_reservation",
  "source_intent_ack",
  "source_dispatch",
  "source_acquired_ack",
  "source_settle_ack",
] as const;
const pointSchema = z
  .strictObject({
    phase: z.enum(preparationPhases),
    outcome: z.enum(["success", "failed", "rejected", "cancelled", "observed"]),
    reason: z.enum(telemetryReasons),
    elapsedMs: elapsed,
    amount: z.number().int().min(0).max(1048576),
  })
  .refine(
    (point) =>
      phaseRecordSchema.safeParse({
        ...point,
        requestId: "preparation-schema",
        operationId: "preparation-schema:authorization:1",
        kind: "authorization",
      }).success,
  )
  .readonly();
const logicalSchema = z
  .strictObject({
    outcome: z.enum(["success", "failed"]),
    elapsedMs: elapsed,
  })
  .readonly();
const physicalSchema = z
  .strictObject({
    outcome: z.enum(["settled", "debt"]),
    elapsedMs: elapsed,
  })
  .readonly();
const recordObjectSchema = z.strictObject({
  requestId: identifier,
  operationId,
  kind: kinds,
  sourceId: sourceId.nullable(),
  phases: z.array(pointSchema).max(6).readonly(),
  logical: logicalSchema.nullable(),
  physical: physicalSchema.nullable(),
});
type RecordData = z.infer<typeof recordObjectSchema>;
type Point = z.infer<typeof pointSchema>;

function failedPoint(point: Point): boolean {
  return (
    point.outcome === "failed" || point.outcome === "rejected" || point.outcome === "cancelled"
  );
}

function consistent(record: RecordData): boolean {
  if (new Set(record.phases.map((point) => point.phase)).size !== record.phases.length) {
    return false;
  }
  if ((record.logical !== null || record.physical !== null) && record.sourceId === null) {
    return false;
  }
  if (
    record.logical?.outcome === "success" &&
    record.phases.some((point) => point.phase !== "source_settle_ack" && failedPoint(point))
  ) {
    return false;
  }
  const queueRejected = record.phases.some(
    (point) => point.phase === "source_queue" && failedPoint(point),
  );
  if (
    queueRejected &&
    (record.phases.length > 1 || record.logical !== null || record.physical !== null)
  ) {
    return false;
  }
  const intentRejected = record.phases.some(
    (point) => point.phase === "source_intent_ack" && failedPoint(point),
  );
  if (
    intentRejected &&
    record.phases.some(
      (point) => point.phase === "source_dispatch" || point.phase === "source_acquired_ack",
    )
  ) {
    return false;
  }
  return true;
}

export const preparationTelemetryRecordSchema = recordObjectSchema.refine(consistent).readonly();
export type PreparationTelemetryRecord = z.infer<typeof preparationTelemetryRecordSchema>;
export const preparationTelemetrySnapshotMaxBytes = 12288;
const snapshotObjectSchema = z
  .strictObject({
    records: z.array(preparationTelemetryRecordSchema).max(6).readonly(),
    pending: z.number().int().min(0).max(128),
    omitted: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .refine(
    (value) =>
      new Set(value.records.map((record) => record.operationId)).size === value.records.length,
  )
  .refine(
    (value) =>
      new TextEncoder().encode(JSON.stringify(value)).byteLength <=
      preparationTelemetrySnapshotMaxBytes,
  )
  .readonly();

/** Validate plain data before schema traversal; raw errors, credentials and accessor objects are excluded. */
export const preparationTelemetrySnapshotSchema = z
  .custom<unknown>((value) => {
    try {
      assertPlain(value, { maxDepth: 6, maxNodes: 512, maxKeys: 512, maxArrayItems: 6 });
      return true;
    } catch {
      return false;
    }
  })
  .pipe(snapshotObjectSchema);
export type PreparationTelemetrySnapshot = z.infer<typeof preparationTelemetrySnapshotSchema>;

interface Operation {
  readonly requestId: string;
  readonly operationId: string;
  readonly kind: z.infer<typeof kinds>;
  sourceId: string | null;
  phases: Map<Point["phase"], Point>;
  logical: z.infer<typeof logicalSchema> | null;
  physical: z.infer<typeof physicalSchema> | null;
  retentionOmitted: boolean;
}

function data(operation: Operation): PreparationTelemetryRecord {
  return Object.freeze({
    requestId: operation.requestId,
    operationId: operation.operationId,
    kind: operation.kind,
    sourceId: operation.sourceId,
    phases: Object.freeze(
      preparationPhases.flatMap((phase) => {
        const point = operation.phases.get(phase);
        return point ? [point] : [];
      }),
    ),
    logical: operation.logical,
    physical: operation.physical,
  });
}

/** Original-operation retention only: no timers, additional observations, retry or execution ownership. */
export class PreparationDiagnostics {
  #pending = new Map<string, Operation>();
  #retained = new Map<string, Operation>();
  #omitted = 0;

  #omit(): void {
    this.#omitted = Math.min(Number.MAX_SAFE_INTEGER, this.#omitted + 1);
  }

  #retain(operation: Operation): void {
    if (this.#retained.has(operation.operationId) || operation.retentionOmitted) {
      return;
    }
    if (this.#retained.size === 6) {
      operation.retentionOmitted = true;
      this.#omit();
      return;
    }
    this.#retained.set(operation.operationId, operation);
  }

  #operation(
    requestId: string,
    operationId: string,
    kind: Operation["kind"],
  ): Operation | undefined {
    const operation = this.#retained.get(operationId) ?? this.#pending.get(operationId);
    if (operation && (operation.requestId !== requestId || operation.kind !== kind)) {
      this.#omit();
      return undefined;
    }
    return operation;
  }

  #new(requestId: string, operationId: string, kind: Operation["kind"]): Operation {
    return {
      requestId,
      operationId,
      kind,
      sourceId: null,
      phases: new Map(),
      logical: null,
      physical: null,
      retentionOmitted: false,
    };
  }

  #finished(operation: Operation): void {
    if (operation.logical !== null && operation.physical !== null) {
      this.#pending.delete(operation.operationId);
    }
  }

  phase(record: PhaseRecord): void {
    try {
      if (
        record.phase === "preparation" &&
        record.kind === "request" &&
        record.outcome !== "success"
      ) {
        for (const operation of this.#pending.values()) {
          if (operation.requestId === record.requestId) {
            this.#retain(operation);
          }
        }
        return;
      }
      if (
        (record.kind !== "identity" && record.kind !== "authorization") ||
        record.operationId === null ||
        !preparationPhases.some((phase) => phase === record.phase)
      ) {
        return;
      }
      const phase = preparationPhases.find((value) => value === record.phase);
      if (!phase) {
        return;
      }
      const known = this.#retained.get(record.operationId) ?? this.#pending.get(record.operationId);
      let operation = this.#operation(record.requestId, record.operationId, record.kind);
      if (known && !operation) {
        return;
      }
      if (
        record.outcome !== "success" &&
        record.outcome !== "failed" &&
        record.outcome !== "rejected" &&
        record.outcome !== "cancelled" &&
        record.outcome !== "observed"
      ) {
        this.#omit();
        return;
      }
      const point: Point = Object.freeze({
        phase,
        outcome: record.outcome,
        reason: record.reason,
        elapsedMs: record.elapsedMs,
        amount: record.amount,
      });
      if (!operation) {
        if (phase !== "source_queue" && !failedPoint(point)) {
          this.#omit();
          return;
        }
        operation = this.#new(record.requestId, record.operationId, record.kind);
        if (phase === "source_queue" && this.#pending.size < 128) {
          this.#pending.set(record.operationId, operation);
        } else if (!failedPoint(point)) {
          this.#omit();
          return;
        }
      }
      const previous = operation.phases.get(phase);
      if (previous) {
        if (
          previous.outcome !== point.outcome ||
          previous.reason !== point.reason ||
          previous.elapsedMs !== point.elapsedMs ||
          previous.amount !== point.amount
        ) {
          this.#omit();
        }
        return;
      }
      const candidate = { ...operation, phases: new Map(operation.phases) };
      candidate.phases.set(phase, point);
      if (!consistent(data(candidate))) {
        this.#omit();
        return;
      }
      operation.phases = candidate.phases;
      if (failedPoint(point)) {
        this.#retain(operation);
        if (
          phase === "source_queue" ||
          (phase === "source_intent_ack" && !operation.phases.has("source_dispatch"))
        ) {
          this.#pending.delete(operation.operationId);
        }
      }
    } catch {
      this.#omit();
    }
  }

  span(record: SanitizedSourceTrace): void {
    try {
      if (record.kind !== "identity" && record.kind !== "authorization") {
        return;
      }
      const known = this.#retained.get(record.operationId) ?? this.#pending.get(record.operationId);
      let operation = this.#operation(record.requestId, record.operationId, record.kind);
      if (known && !operation) {
        return;
      }
      const failed = record.outcome === "failed" || record.outcome === "debt";
      if (!operation) {
        if (!failed) {
          return;
        }
        operation = this.#new(record.requestId, record.operationId, record.kind);
      }
      if (operation.sourceId !== null && operation.sourceId !== record.sourceId) {
        this.#omit();
        return;
      }
      const candidate = { ...operation, sourceId: record.sourceId };
      if (
        record.phase === "logical" &&
        (record.outcome === "success" || record.outcome === "failed")
      ) {
        if (operation.logical) {
          if (
            operation.logical.outcome !== record.outcome ||
            operation.logical.elapsedMs !== record.elapsedMs
          ) {
            this.#omit();
          }
          return;
        }
        candidate.logical = Object.freeze({ outcome: record.outcome, elapsedMs: record.elapsedMs });
      } else if (
        record.phase === "physical" &&
        (record.outcome === "settled" || record.outcome === "debt")
      ) {
        if (operation.physical) {
          if (
            operation.physical.outcome !== record.outcome ||
            operation.physical.elapsedMs !== record.elapsedMs
          ) {
            this.#omit();
          }
          return;
        }
        candidate.physical = Object.freeze({
          outcome: record.outcome,
          elapsedMs: record.elapsedMs,
        });
      } else {
        this.#omit();
        return;
      }
      if (!consistent(data(candidate))) {
        this.#omit();
        return;
      }
      operation.sourceId = candidate.sourceId;
      operation.logical = candidate.logical;
      operation.physical = candidate.physical;
      if (failed) {
        this.#retain(operation);
      }
      this.#finished(operation);
    } catch {
      this.#omit();
    }
  }

  terminal(record: TerminalRecord): void {
    try {
      for (const operation of this.#pending.values()) {
        if (operation.requestId === record.requestId) {
          if (record.logical === "preinitial_failed") {
            this.#retain(operation);
          }
          this.#pending.delete(operation.operationId);
        }
      }
    } catch {
      this.#omit();
    }
  }

  snapshot(): PreparationTelemetrySnapshot {
    return Object.freeze({
      records: Object.freeze([...this.#retained.values()].map(data)),
      pending: this.#pending.size,
      omitted: this.#omitted,
    });
  }
}
