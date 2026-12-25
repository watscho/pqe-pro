import * as z from "zod";
import { terminalRecordSchema, sourceTraceSchema } from "../../telemetry/bounded.ts";
import { phaseRecordSchema } from "../../telemetry/phase.ts";
import { preDispatchDebtSchema } from "../../telemetry/pre-dispatch-debt.ts";
import { metadataDispatchSnapshotSchema } from "../../execution/infrastructure/coordination/metadata-redispatch.ts";
import { postgresAcquisitionFailureSchema } from "../../execution/infrastructure/postgres/source.ts";
import { parseBoundedJson } from "../../shared/application/bounded-json.ts";

export const referenceMetricsSummaryMaxBytes = 65536;
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const duration = z.number().min(0).max(86400000);
const memorySchema = z.strictObject({ rss: count, heapUsed: count });
const cpuSchema = z.strictObject({ user: count, system: count });
const processSchema = z.strictObject({
  memory: memorySchema,
  cpu: cpuSchema,
  eventLoopP99Ms: z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
});
const terminalSchema = z.strictObject({
  requestId: terminalRecordSchema.shape.requestId,
  rootElapsedMs: duration.nullable(),
});
const phaseSchema = z.strictObject({
  phase: phaseRecordSchema.shape.phase,
  kind: phaseRecordSchema.shape.kind,
  outcome: phaseRecordSchema.shape.outcome,
  reason: phaseRecordSchema.shape.reason,
  elapsedMs: phaseRecordSchema.shape.elapsedMs,
  amount: phaseRecordSchema.shape.amount,
});
const telemetrySchema = z.strictObject({
  counters: z
    .record(
      z
        .string()
        .regex(/^[a-zA-Z0-9._:-]{1,128}:(?:full|partial|failed|cancelled|preinitial_failed)$/u),
      count,
    )
    .refine((values) => Object.keys(values).length <= 15),
  rejectedTelemetry: count,
  recentTerminals: z.array(terminalSchema).max(128),
  recentPhases: z.array(phaseSchema).max(32),
  recentSourceSpans: z.array(sourceTraceSchema).max(32),
  firstPreDispatchDebt: preDispatchDebtSchema.nullable(),
});
const poolSchema = z.strictObject({ total: count, idle: count, queued: count });
const sourceSchema = z.strictObject({
  id: z.string().regex(/^[a-zA-Z0-9._:-]{1,128}$/u),
  active: count,
  queued: count,
  debt: count,
  unknownRemoteOutcomes: count,
});
const physicalSchema = z.strictObject({ active: count, debt: count });
const postgresSchema = z.strictObject({
  active: count,
  cancelActive: count,
  debt: count,
  firstAcquisitionFailure: postgresAcquisitionFailureSchema.nullable(),
  businessByKind: z.record(
    z.string().regex(/^(?:identity|authorization|root|group|startup|cancel|probe)$/u),
    count,
  ),
  controlStatements: count,
  pool: poolSchema,
  probe: poolSchema,
});
const deliverySchema = z.strictObject({
  active: count,
  businessRequests: count,
  debt: count,
  verified: z.boolean(),
  capacityScope: z.literal("local_and_remote"),
});
const resourcesSchema = z.strictObject({
  owned: count,
  preparations: count,
  executions: count,
  memoryBytes: count,
  authorityMetadataDispatches: metadataDispatchSnapshotSchema,
  quarantine: count,
  physical: physicalSchema,
  sources: z.array(sourceSchema).max(16),
  postgres: postgresSchema,
  delivery: deliverySchema,
});

/** Only this strict projection is served on the compact reference endpoint. */
export const referenceMetricsSummarySchema = z
  .strictObject({
    view: z.literal("summary"),
    process: processSchema,
    telemetry: telemetrySchema,
    resources: resourcesSchema,
  })
  .readonly();
export type ReferenceMetricsSummary = z.infer<typeof referenceMetricsSummarySchema>;

// Select named fields from richer server-owned snapshots; diagnostic rings stay on /metrics.
const snapshotProjectionSchema = z.object({
  process: z.object({
    ...processSchema.shape,
    memory: z.object(memorySchema.shape),
    cpu: z.object(cpuSchema.shape),
  }),
  telemetry: z.object({
    ...telemetrySchema.shape,
    recentTerminals: z.array(terminalRecordSchema).max(128),
    recentPhases: z.array(phaseRecordSchema).max(32),
  }),
  resources: z.object({
    ...resourcesSchema.shape,
    physical: z.object(physicalSchema.shape),
    sources: z.array(z.object(sourceSchema.shape)).max(16),
    postgres: z.object({
      ...postgresSchema.shape,
      pool: z.object(poolSchema.shape),
      probe: z.object(poolSchema.shape),
    }),
    delivery: z.object(deliverySchema.shape),
  }),
});

/** Preserve every retained sample while excluding redundant debug data and terminal fields. */
export function referenceMetricsSummary(raw: unknown): ReferenceMetricsSummary {
  const snapshot = snapshotProjectionSchema.parse(raw);
  const summary = referenceMetricsSummarySchema.parse({
    view: "summary",
    process: snapshot.process,
    telemetry: {
      ...snapshot.telemetry,
      recentTerminals: snapshot.telemetry.recentTerminals.map((record) => ({
        requestId: record.requestId,
        rootElapsedMs: record.rootElapsedMs,
      })),
      recentPhases: snapshot.telemetry.recentPhases.map((record) => ({
        phase: record.phase,
        kind: record.kind,
        outcome: record.outcome,
        reason: record.reason,
        elapsedMs: record.elapsedMs,
        amount: record.amount,
      })),
    },
    resources: snapshot.resources,
  });
  const encoded = JSON.stringify(summary);

  if (new TextEncoder().encode(encoded).byteLength > referenceMetricsSummaryMaxBytes) {
    throw new Error("REFERENCE_METRICS_SUMMARY_LIMIT");
  }

  parseBoundedJson(encoded, { maxDepth: 12, maxKeys: 4096, maxArrayItems: 200 });

  return summary;
}
