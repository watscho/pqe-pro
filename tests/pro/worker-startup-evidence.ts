import {
  workerPostgresStartupFailureSchema,
  type WorkerPostgresStartupFailure,
} from "../../src/reference/infrastructure/startup-diagnostic.ts";
import { z } from "zod";
import { databaseFailureSchema } from "../../src/shared/infrastructure/database-diagnostic.ts";
import { connectionTimingSchema, type ConnectionTiming } from "./connection-timing-schema.ts";
import { controlAdmissionDiagnosticSchema } from "../../src/execution/presentation/node/control-admission-diagnostic.ts";
import { databaseTimingSnapshotSchema } from "../../src/execution/infrastructure/postgres/database-timing.ts";

import { controlWriteDiagnosticsSchema } from "../../src/execution/infrastructure/coordination/control-write-coalescer.ts";

const connectionCount = z.number().int().min(0).max(64);

export const workerControllerStartupDiagnosticSchema = z.strictObject({
  role: z.literal("control"),
  ready: z.boolean(),
  server: controlAdmissionDiagnosticSchema.optional(),
  store: z.strictObject({
    ready: z.boolean(),
    ledger: z.literal("not_sampled"),
    writes: controlWriteDiagnosticsSchema.optional(),
    firstFailure: databaseFailureSchema.nullable(),
    pool: z.strictObject({
      total: connectionCount,
      idle: connectionCount,
      queued: connectionCount,
      fenced: z.boolean(),
      closed: z.boolean(),
      configuredMaximumUnits: z.literal(4),
      firstFailure: databaseFailureSchema.nullable(),
      timings: databaseTimingSnapshotSchema.optional(),
    }),
  }),
});

/** Retain validated startup witnesses only; unknown process output and errors are discarded. */
export function workerStartupLogEvidence(output: string) {
  const records: WorkerPostgresStartupFailure[] = [];
  const connectionTimings: ConnectionTiming[] = [];
  let genericStartupFailure = false;
  let ignoredLines = 0;
  const overLimit = Buffer.byteLength(output) > 16384;

  if (!overLimit) {
    for (const line of output.split("\n").slice(0, 64)) {
      if (!line) {
        continue;
      }

      if (line === "REFERENCE_WORKER_STARTUP_REQUIRES_TRUSTED_OWNER_RECOVERY") {
        genericStartupFailure = true;
        continue;
      }

      try {
        const raw: unknown = JSON.parse(line);
        const timing = connectionTimingSchema.safeParse(raw);
        if (timing.success && connectionTimings.length === 0) {
          connectionTimings.push(timing.data);
          continue;
        }

        const record = workerPostgresStartupFailureSchema.parse(raw);
        if (records.length < 1) {
          records.push(record);
        } else {
          ignoredLines++;
        }
      } catch {
        ignoredLines++;
      }
    }
  }

  return {
    records,
    genericStartupFailure,
    ignoredLines,
    overLimit,
    ...(connectionTimings.length ? { connectionTimings } : {}),
  };
}
