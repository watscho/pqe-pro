import * as z from "zod";
import { postgresAcquisitionFailureSchema } from "../../execution/infrastructure/postgres/source.ts";
import { physicalFailureSchema } from "../../execution/domain/physical-failure.ts";

export const workerPostgresStartupFailureSchema = z
  .strictObject({
    event: z.literal("worker_postgres_startup_failed"),
    acquisition: postgresAcquisitionFailureSchema.nullable(),
    physical: physicalFailureSchema.nullable(),
  })
  .refine((value) => value.acquisition !== null || value.physical !== null);

export type WorkerPostgresStartupFailure = z.infer<typeof workerPostgresStartupFailureSchema>;
