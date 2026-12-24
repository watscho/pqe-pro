import * as z from "zod";
export const dispatchSchema = z.strictObject({
  operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  generation: z.uuid(),
  expiresAt: z.number().int().positive(),
  input: z.unknown(),
});
export const providerStatusSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("settled"),
    receipt: z.strictObject({
      providerId: z.uuid(),
      operationId: z.string().regex(/^[a-f0-9]{64}$/u),
      revision: z.number().int().positive(),
    }),
    outcome: z.enum(["ready", "cancelled", "rejected"]),
    value: z.unknown(),
  }),
  z.strictObject({
    state: z.enum(["running", "unknown"]),
    operationId: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
]);
export type ProviderStatus = z.infer<typeof providerStatusSchema>;

export const providerCancellationSchema = z
  .strictObject({
    operationId: z.string().regex(/^[a-f0-9]{64}$/u),
    generation: z.uuid(),
  })
  .readonly();
export type ProviderCancellation = z.infer<typeof providerCancellationSchema>;

const observedOffset = z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
export const providerSettlementTimingSchema = z
  .strictObject({
    version: z.literal(1),
    origin: z.literal("received_at"),
    beginQueueEnteredMs: observedOffset,
    beginDispatchedMs: observedOffset,
    beginSettledMs: observedOffset,
    businessStartedMs: observedOffset,
    businessSettledMs: observedOffset,
    settlementQueuedMs: observedOffset,
    settlementDispatchedMs: observedOffset,
    logicalStopObservedMs: observedOffset,
    unavailable: z.boolean(),
  })
  .superRefine((value, context) => {
    let previous = 0;
    for (const key of [
      "beginQueueEnteredMs",
      "beginDispatchedMs",
      "beginSettledMs",
      "businessStartedMs",
      "businessSettledMs",
      "settlementQueuedMs",
      "settlementDispatchedMs",
    ] as const) {
      const observed = value[key];
      if (observed !== null && observed < previous) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "Provider settlement milestones must preserve observed execution order",
        });
      }
      if (observed !== null) {
        previous = observed;
      }
    }

    if (!value.unavailable) {
      for (const [current, preceding] of [
        ["beginDispatchedMs", "beginQueueEnteredMs"],
        ["beginSettledMs", "beginDispatchedMs"],
        ["businessStartedMs", "beginSettledMs"],
        ["businessSettledMs", "businessStartedMs"],
        ["settlementQueuedMs", "beginSettledMs"],
        ["settlementDispatchedMs", "settlementQueuedMs"],
      ] as const) {
        if (value[current] !== null && value[preceding] === null) {
          context.addIssue({
            code: "custom",
            path: [current],
            message: "An available provider milestone requires its preceding observation",
          });
        }
      }
      if (
        value.settlementQueuedMs !== null &&
        value.businessStartedMs !== null &&
        value.businessSettledMs === null
      ) {
        context.addIssue({
          code: "custom",
          path: ["settlementQueuedMs"],
          message: "Started business work must settle before metadata settlement is queued",
        });
      }
    }
  })
  .readonly();
export type ProviderSettlementTiming = z.infer<typeof providerSettlementTimingSchema>;

export const providerSettlementViolationSchema = z
  .strictObject({
    operationId: z.string().regex(/^[a-f0-9]{64}$/u),
    generation: z.uuid(),
    phase: z.enum(["begin_queue", "begin", "business", "settlement_queue", "settlement"]),
    elapsedMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
    phaseElapsedMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
    logicalBudgetMs: z.number().min(0).max(1500),
    guardMs: z.number().int().min(1).max(500),
    overdueMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
    metadataActive: z.number().int().min(0).max(1),
    metadataQueued: z.number().int().min(0).max(64),
    timing: providerSettlementTimingSchema.optional(),
  })
  .superRefine((value, context) => {
    if (!value.timing) {
      return;
    }
    for (const [key, observed] of Object.entries(value.timing)) {
      if (typeof observed === "number" && key !== "version" && observed > value.elapsedMs) {
        context.addIssue({
          code: "custom",
          path: ["timing", key],
          message: "A provider milestone cannot follow its captured violation",
        });
      }
    }
  });
export type ProviderSettlementViolation = z.infer<typeof providerSettlementViolationSchema>;

export interface ProviderOwner {
  readonly generation: string;
  readonly runtimeId: string;
  readonly containerId: string;
  readonly artifactHash: string;
}
