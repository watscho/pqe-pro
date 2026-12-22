import { z } from "zod";
export const scenarioSchema = z.enum(["slow", "fast", "timeout", "invalid", "blocked"]);
export type Scenario = z.infer<typeof scenarioSchema>;
const count = z.number().int().nonnegative();
const pool = z.strictObject({ total: count, idle: count, waiting: count });
export const catalogStatusSchema = z.union([
  z.strictObject({ kind: z.literal("fixture"), activeOperations: count }),
  z.strictObject({
    kind: z.literal("postgres"),
    activeOperations: count,
    capacityScope: z.literal("local_and_remote"),
    cancellation: z.enum(["active_cancel", "server_timeout_only"]),
    serverVersion: z.string(),
    pool,
    settlementPool: pool,
    debt: count,
    healthy: z.boolean(),
    counters: z.strictObject({
      businessStatements: count,
      controlStatements: count,
      cancelRequests: count,
      cancelledStatements: count,
      serverTimeouts: count,
      acquisitionFailures: count,
      destroyedClients: count,
      idleErrors: count,
      uncertainOperations: count,
    }),
  }),
]);
export type CatalogStatus = z.infer<typeof catalogStatusSchema>;
export const deliveryStatusSchema = z.strictObject({
  counters: z.strictObject({
    httpRequests: count,
    preparationCalls: count,
    rootCalls: count,
    deliveryCalls: count,
    unknownRemoteOutcomes: count,
    rejectedPreparations: count,
    rejectedExecutions: count,
    lateResults: count,
  }),
  active: z.strictObject({
    preparations: count,
    executions: count,
    catalog: count,
    delivery: count,
    quarantine: count,
    catalogOperations: count,
  }),
  simulator: z.strictObject({
    profile: scenarioSchema,
    active: count,
    calls: count,
    peakActive: count,
  }),
  deliveryCapacityScope: z.literal("local_io"),
  catalog: catalogStatusSchema,
});
