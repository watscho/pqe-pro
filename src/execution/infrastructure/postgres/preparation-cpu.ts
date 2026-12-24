import { cpuUsage } from "node:process";
import * as z from "zod";

const microseconds = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
export const postgresPreparationCpuMarkers = [
  ["poolCheckoutStartMs", "poolCheckoutStartUs"],
  ["poolCheckoutEndMs", "poolCheckoutEndUs"],
  ["acquiredAckEndMs", "acquiredAckEndUs"],
  ["logicalStopMs", "logicalStopUs"],
  ["failureMs", "failureUs"],
  ["physicalFinishedMs", "physicalFinishedUs"],
] as const;
type CpuMarker = (typeof postgresPreparationCpuMarkers)[number][1];

export const postgresPreparationCpuSchema = z
  .strictObject({
    scope: z.literal("process_all_threads"),
    poolCheckoutStartUs: microseconds,
    poolCheckoutEndUs: microseconds,
    acquiredAckEndUs: microseconds,
    logicalStopUs: microseconds,
    failureUs: microseconds,
    physicalFinishedUs: microseconds,
    unavailable: z.boolean(),
  })
  .superRefine((value, context) => {
    let previous = 0;

    for (const key of ["poolCheckoutStartUs", "poolCheckoutEndUs", "acquiredAckEndUs"] as const) {
      const observed = value[key];

      if (observed !== null) {
        if (observed < previous) {
          context.addIssue({ code: "custom", path: [key], message: "CPU counters cannot regress" });
        }

        previous = observed;
      }
    }

    for (const [, key] of postgresPreparationCpuMarkers) {
      const observed = value[key];

      if (
        observed !== null &&
        value.physicalFinishedUs !== null &&
        observed > value.physicalFinishedUs
      ) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "A CPU observation cannot follow physical completion",
        });
      }
    }
  });
export type PostgresPreparationCpu = z.infer<typeof postgresPreparationCpuSchema>;

export function processCpuMicroseconds(): number {
  const value = cpuUsage();

  return value.user + value.system;
}

/** Process CPU includes concurrent requests and runtime threads; it is not per-query CPU. */
export function preparationCpuWitness(read: () => number) {
  const value: PostgresPreparationCpu = {
    scope: "process_all_threads",
    poolCheckoutStartUs: null,
    poolCheckoutEndUs: null,
    acquiredAckEndUs: null,
    logicalStopUs: null,
    failureUs: null,
    physicalFinishedUs: null,
    unavailable: false,
  };
  let anchor: number | undefined;
  let previous = 0;

  try {
    anchor = read();

    if (!Number.isSafeInteger(anchor) || anchor < 0) {
      throw new Error("POSTGRES_PREPARATION_CPU_UNAVAILABLE");
    }
  } catch {
    anchor = undefined;
    value.unavailable = true;
  }

  return {
    value,
    mark(key: CpuMarker): void {
      if (anchor === undefined || value[key] !== null) {
        return;
      }

      try {
        const observed = read();
        const elapsed = observed - anchor;

        if (
          !Number.isSafeInteger(observed) ||
          !Number.isSafeInteger(elapsed) ||
          elapsed < previous
        ) {
          throw new Error("POSTGRES_PREPARATION_CPU_UNAVAILABLE");
        }

        value[key] = elapsed;
        previous = elapsed;
      } catch {
        value.unavailable = true;
      }
    },
  };
}
