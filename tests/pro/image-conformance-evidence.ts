import { z } from "zod";
import { terminalRecordSchema, sourceTraceSchema } from "../../src/telemetry/bounded.ts";
import { phaseRecordSchema } from "../../src/telemetry/phase.ts";
import { preparationTelemetrySnapshotSchema } from "../../src/telemetry/preparation-diagnostic.ts";
import { intentTimingSnapshotSchema } from "../../src/execution/infrastructure/coordination/intent-timing.ts";
import { postgresPreparationDiagnosticSchema } from "../../src/execution/infrastructure/postgres/preparation-diagnostic.ts";

/** Project only bounded, public diagnostic contracts; never persist the raw metrics response. */
export const imageFailureMetricsSchema = z.object({
  telemetry: z.object({
    recentTerminals: z.array(terminalRecordSchema).max(128),
    recentSourceSpans: z.array(sourceTraceSchema).max(32),
    recentPhases: z.array(phaseRecordSchema).max(32),
    preparationDiagnostics: preparationTelemetrySnapshotSchema,
  }),
  resources: z.object({
    authorityIntentTimings: intentTimingSnapshotSchema,
    postgres: z.object({
      preparationDiagnostics: z.array(postgresPreparationDiagnosticSchema).max(6),
    }),
  }),
});

export type ImageFailureMetrics = z.infer<typeof imageFailureMetricsSchema>;
