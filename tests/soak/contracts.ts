import { z } from "zod";
import { deliveryStatusSchema } from "../delivery/status.ts";

const count = z.number().int().nonnegative();
const bytes = count;
export const memorySchema = z.strictObject({
  rss: bytes,
  heapTotal: bytes,
  heapUsed: bytes,
  external: bytes,
  arrayBuffers: bytes,
});
export const telemetrySchema = z.strictObject({
  status: deliveryStatusSchema,
  ownedRequests: count,
  applicationSockets: count,
  simulatorSockets: count,
  memory: memorySchema,
  maxRssBytes: bytes,
  cpu: z.strictObject({ user: count, system: count }),
  eventLoopP99Ms: z.number().nonnegative(),
  resources: z.record(z.string(), count),
  warnings: count,
  unhandledRejections: count,
});
export type Telemetry = z.infer<typeof telemetrySchema>;
export const commandSchema = z.strictObject({
  id: count,
  action: z.enum(["snapshot", "gc", "shutdown"]),
});
export const replySchema = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready"), pid: count, applicationName: z.string() }),
  z.strictObject({ type: z.literal("reply"), id: count, value: telemetrySchema }),
  z.strictObject({
    type: z.literal("closed"),
    id: count,
    resources: z.record(z.string(), count),
    warnings: count,
    unhandledRejections: count,
  }),
  z.strictObject({ type: z.literal("failure"), id: count, code: z.string().max(100) }),
]);
export const profile = Object.freeze({
  warmupSeconds: 120,
  cycles: 6,
  cycleSeconds: 300,
  rate: 30,
  clientCap: 64,
  cancelEvery: 10,
  cancelFirst: 3,
  cancelAfterMs: 100,
  clientBudgetMs: 1500,
  sampleEveryMs: 5000,
  quiescenceMs: 12_000,
  maximumRssBytes: 768 * 1024 * 1024,
  maximumHeapUsedBytes: 384 * 1024 * 1024,
  maximumRetainedHeapDriftBytes: 16 * 1024 * 1024,
  maximumHeapSlopeMiBPerMinute: 0.5,
  maximumScheduleLagMs: 200,
  maximumCleanupMs: 10_000,
});
export type Variant = "B" | "C" | "D";
export interface RequestResult {
  variant: Variant;
  plannedCancel: boolean;
  cancelFired: boolean;
  outcome: "full" | "partial" | "cancelled" | "rejected" | "unexpected_error" | "generator_drop";
  httpCalls: number;
  status: number;
  durationMs: number;
  startLagMs: number;
  code: string;
}
export function schedule(index: number): { variant: Variant; plannedCancel: boolean } {
  return {
    variant: (["B", "C", "D"] as const)[index % 3] ?? "B",
    plannedCancel: index % profile.cancelEvery < profile.cancelFirst,
  };
}
export function slope(points: readonly { minute: number; heapMiB: number }[]): number {
  if (points.length < 2) {
    return 0;
  }
  const x = points.reduce((sum, p) => sum + p.minute, 0) / points.length;
  const y = points.reduce((sum, p) => sum + p.heapMiB, 0) / points.length;
  const denominator = points.reduce((sum, p) => sum + (p.minute - x) ** 2, 0);
  return denominator === 0
    ? 0
    : points.reduce((sum, p) => sum + (p.minute - x) * (p.heapMiB - y), 0) / denominator;
}
