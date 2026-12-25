import { types } from "node:util";
import * as z from "zod";
import {
  parseDatabaseQueryObservation,
  databaseQueryObservationSchema,
} from "./database-query-observation.ts";

const duration = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const statementSchema = z.enum([
  "unnamed",
  "pqe_control_operation_begin_registered_v1",
  "pqe_control_operation_begin_v7",
  "pqe_control_operation_acquired_v7",
  "pqe_control_operation_settle_v7",
  "pqe_control_outcome_lookup_v2",
  "pqe_control_operation_begin_registered_v2",
  "pqe_control_operation_begin_v8",
  "pqe_control_operation_acquired_v8",
  "pqe_control_operation_settle_v8",
]);
const timingSchema = z
  .strictObject({
    statement: statementSchema,
    checkoutMs: duration,
    queryMs: duration,
    totalMs: duration,
    failed: z.boolean(),
    correlation: databaseQueryObservationSchema.optional(),
  })
  .readonly();
export const databaseTimingSnapshotSchema = z
  .strictObject({
    recentSlow: z.array(timingSchema).max(8).readonly(),
    maximum: timingSchema.nullable(),
  })
  .readonly();

function statementName(query: unknown): string {
  if (typeof query !== "object" || query === null || types.isProxy(query)) {
    return "unnamed";
  }

  const descriptor = Object.getOwnPropertyDescriptor(query, "name");
  const name: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
  const parsed = statementSchema.safeParse(name);

  return parsed.success ? parsed.data : "unnamed";
}

/** Fixed cached durations only; SQL, parameters, errors and connection configuration are never read. */
export class BoundedDatabaseTimings {
  #recent: z.infer<typeof timingSchema>[] = [];
  #maximum: z.infer<typeof timingSchema> | null = null;

  record(
    query: unknown,
    checkoutMs: number,
    queryMs: number,
    failed: boolean,
    observation?: unknown,
  ): void {
    try {
      const correlation = parseDatabaseQueryObservation(observation);

      const timing = timingSchema.parse({
        statement: statementName(query),
        checkoutMs,
        queryMs,
        totalMs: checkoutMs + queryMs,
        failed,
        ...(correlation ? { correlation } : {}),
      });

      if (this.#maximum === null || timing.totalMs > this.#maximum.totalMs) {
        this.#maximum = timing;
      }

      if (timing.totalMs >= 50) {
        this.#recent.push(timing);
        if (this.#recent.length > 8) {
          this.#recent.shift();
        }
      }
    } catch {
      // Observation must not replace the original query outcome or change lease release.
    }
  }

  snapshot() {
    return Object.freeze({ recentSlow: Object.freeze([...this.#recent]), maximum: this.#maximum });
  }
}
