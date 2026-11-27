import { z } from "zod";
import { deliverySchema, entityIdSchema, pageSchema } from "../catalog/domain/model.ts";

export const errorCodeSchema = z.enum([
  "GROUP_TIMEOUT",
  "DEADLINE_EXCEEDED",
  "UPSTREAM_TIMEOUT",
  "UPSTREAM_ERROR",
  "INVALID_RESULT",
  "RESPONSE_LIMIT",
  "SERVER_SHUTDOWN",
  "INTERNAL_ERROR",
]);
export type GroupErrorCode = z.infer<typeof errorCodeSchema>;
export const failureSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("error"), code: errorCodeSchema }),
  z.strictObject({
    status: z.literal("skipped"),
    reason: z.enum(["overloaded", "circuit_open", "feature_disabled"]),
  }),
]);
export type Failure = z.infer<typeof failureSchema>;
export const cellSchema = z.union([
  z.strictObject({
    status: z.literal("ready"),
    value: deliverySchema,
    observedAt: z.iso.datetime().optional(),
  }),
  z.strictObject({
    status: z.literal("unavailable"),
    reason: z.enum(["not_found", "not_applicable"]),
  }),
  failureSchema,
]);
export type Cell = z.infer<typeof cellSchema>;
export const batchSchema = z
  .array(z.strictObject({ id: entityIdSchema, result: cellSchema }))
  .max(50);
export type Batch = z.infer<typeof batchSchema>;
const meta = {
  protocolVersion: z.literal(1),
  requestId: z.string().min(1).max(64),
  seq: z.number().int().nonnegative().max(5),
};
export const initialSchema = z.strictObject({
  ...meta,
  type: z.literal("initial"),
  query: z.literal("products.list.v1"),
  page: pageSchema,
  pendingGroups: z.array(z.literal("delivery")).max(1),
});
export const patchSchema = z.strictObject({
  ...meta,
  type: z.literal("patch"),
  group: z.literal("delivery"),
  items: batchSchema,
});
export const summarySchema = z.strictObject({
  entities: z.number().int().min(0).max(50),
  requestedCells: z.number().int().min(0).max(50),
  ready: z.number().int().nonnegative(),
  unavailable: z.number().int().nonnegative(),
  error: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
});
export type Summary = z.infer<typeof summarySchema>;
export const completeSchema = z
  .strictObject({
    ...meta,
    type: z.literal("complete"),
    status: z.enum(["full", "partial", "failed"]),
    reason: z.enum(["finished", "deadline", "resource_limit", "server_shutdown", "internal_error"]),
    pendingResolution: z
      .array(z.strictObject({ group: z.literal("delivery"), result: failureSchema }))
      .max(1),
    summary: summarySchema,
    elapsedMs: z.number().nonnegative(),
  })
  .superRefine((event, context) => {
    if (
      event.status === "full" &&
      (event.reason !== "finished" ||
        event.pendingResolution.length ||
        event.summary.error ||
        event.summary.skipped)
    ) {
      context.addIssue({ code: "custom", message: "Invalid full completion" });
    }
    if (
      event.status === "partial" &&
      (!(event.summary.error + event.summary.skipped) || event.reason === "internal_error")
    ) {
      context.addIssue({ code: "custom", message: "Invalid partial completion" });
    }
    if (event.status === "failed" && event.reason !== "internal_error") {
      context.addIssue({ code: "custom", message: "Invalid failed completion" });
    }
  });
export const eventSchema = z.union([initialSchema, patchSchema, completeSchema]);
export type Initial = z.infer<typeof initialSchema>;
export type Patch = z.infer<typeof patchSchema>;
export type Complete = z.infer<typeof completeSchema>;
export type QueryEvent = z.infer<typeof eventSchema>;
export const aggregatedSchema = z.strictObject({
  initial: initialSchema,
  patches: z.array(patchSchema).max(1),
  complete: completeSchema,
});
export const enrichmentSchema = z.strictObject({
  requestId: z.string().min(1).max(64),
  group: z.literal("delivery"),
  items: batchSchema,
  status: z.enum(["full", "partial"]),
});

export function validateBatch(raw: unknown, ids: readonly string[]): Batch {
  const batch = batchSchema.parse(raw);
  const expected = new Set(ids);
  const received = new Set(batch.map((item) => item.id));
  if (
    batch.length !== ids.length ||
    received.size !== batch.length ||
    received.size !== expected.size ||
    batch.some((item) => !expected.has(item.id))
  ) {
    throw new Error("INVALID_RESULT");
  }
  const byId = new Map(batch.map((item) => [item.id, item]));
  return ids.map((id) => {
    const item = byId.get(id);
    if (!item) {
      throw new Error("INVALID_RESULT");
    }
    return item;
  });
}

export function summarize(count: number, requested: boolean, cells: readonly Cell[]): Summary {
  const summary: Summary = {
    entities: count,
    requestedCells: requested ? count : 0,
    ready: 0,
    unavailable: 0,
    error: 0,
    skipped: 0,
  };
  for (const cell of cells) {
    summary[cell.status]++;
  }
  return summary;
}
