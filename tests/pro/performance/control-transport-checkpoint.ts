import { z } from "zod";
import { controlTransportObservationSchema } from "../../../src/execution/infrastructure/coordination/intent-timing.ts";
import { controlAdmissionDiagnosticSchema } from "../../../src/execution/presentation/node/control-admission-diagnostic.ts";

export const authorityTransportSchema = z.strictObject({
  maximumTransport: controlTransportObservationSchema.optional(),
  firstUncertainTransport: controlTransportObservationSchema.optional(),
});
const workerProjectionSchema = z.object({
  resources: z.object({
    authorityIntentTimings: z.object({
      maximumTransport: controlTransportObservationSchema,
      firstUncertainTransport: controlTransportObservationSchema.optional(),
    }),
  }),
});
const controlProjectionSchema = z.object({ server: controlAdmissionDiagnosticSchema });
const generationsSchema = z
  .array(z.uuid())
  .length(3)
  .refine((ids) => new Set(ids).size === 3);
const checkpointSchema = z
  .strictObject({
    type: z.literal("control_transport_checkpoint"),
    stage: z.literal("after_traffic"),
    status: z.literal("captured"),
    workers: z
      .array(
        z.strictObject({
          generation: z.uuid(),
          transport: authorityTransportSchema,
        }),
      )
      .length(3),
    control: controlAdmissionDiagnosticSchema,
  })
  .refine((value) => new Set(value.workers.map((worker) => worker.generation)).size === 3)
  .refine((value) => Buffer.byteLength(JSON.stringify(value)) <= 60000);

interface WorkerTransportReader {
  readonly generation: string;
  readonly read: () => Promise<unknown>;
}

function unavailable(status: "capture_failed" | "validation_failed") {
  return {
    type: "control_transport_checkpoint" as const,
    stage: "after_traffic" as const,
    status,
  };
}

/** Call only after offered traffic stops; retain one whole validated bounded batch or no payload. */
export async function captureControlTransportCheckpoint(
  workers: readonly WorkerTransportReader[],
  readControl: () => Promise<unknown>,
) {
  if (!generationsSchema.safeParse(workers.map((worker) => worker.generation)).success) {
    return unavailable("validation_failed");
  }

  const results = await Promise.allSettled([
    Promise.resolve().then(readControl),
    ...workers.map(async (worker) => await worker.read()),
  ]);
  if (results.some((result) => result.status === "rejected")) {
    return unavailable("capture_failed");
  }
  const raw = results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));

  try {
    const control = controlProjectionSchema.parse(raw[0]).server;
    if (control.maximumTiming === null || control.maximumTiming === undefined) {
      return unavailable("validation_failed");
    }
    return checkpointSchema.parse({
      type: "control_transport_checkpoint",
      stage: "after_traffic",
      status: "captured",
      workers: workers.map((worker, index) => ({
        generation: worker.generation,
        transport: workerProjectionSchema.parse(raw[index + 1]).resources.authorityIntentTimings,
      })),
      control,
    });
  } catch {
    return unavailable("validation_failed");
  }
}
