import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import type { Clock } from "../../src/execution/application/ports.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import {
  hostMemorySnapshotSchema,
  readMacHostMemory,
  type HostMemoryReadOptions,
  type HostMemorySnapshot,
} from "./host-memory-snapshot.ts";

export const hostMemoryPolicySchema = z
  .strictObject({
    minimumAvailableBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    maximumPagingBytesPerSecond: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sampleIntervalMs: z.number().int().min(1).max(5000),
    requiredQuietIntervals: z.number().int().min(1).max(12),
    maximumWaitMs: z.number().int().min(1).max(60000),
  })
  .refine(
    (value) => value.sampleIntervalMs * value.requiredQuietIntervals < value.maximumWaitMs,
    "HOST_MEMORY_POLICY_WINDOW_INVALID",
  )
  .readonly();

export const qualificationHostMemoryPolicy = hostMemoryPolicySchema.parse({
  minimumAvailableBytes: 4 * 1024 ** 3,
  maximumPagingBytesPerSecond: 5 * 1024 ** 2,
  sampleIntervalMs: 5000,
  requiredQuietIntervals: 3,
  maximumWaitMs: 60000,
});

const observationSchema = z
  .strictObject({
    elapsedMs: z.number().nonnegative(),
    availableBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    pagingBytes: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,25})$/u)
      .nullable(),
    intervalMs: z.number().positive().nullable(),
    quietIntervals: z.number().int().min(0).max(12),
    reason: z.enum([
      "baseline",
      "stable",
      "memory_pressure",
      "paging",
      "counter_reset",
      "unavailable",
      "late",
    ]),
  })
  .readonly();

export const hostMemoryReadinessReportSchema = z
  .strictObject({
    version: z.literal(1),
    status: z.enum(["ready", "not_ready", "aborted"]),
    reason: z.enum(["stable", "deadline", "aborted", "clock_invalid", "observer_unavailable"]),
    policy: hostMemoryPolicySchema,
    elapsedMs: z.number().nonnegative(),
    totalSamples: z.number().int().min(0).max(64),
    observations: z.array(observationSchema).max(16).readonly(),
  })
  .readonly();

export type HostMemoryReadinessReport = z.infer<typeof hostMemoryReadinessReportSchema>;
type Observation = z.infer<typeof observationSchema>;
type Policy = z.infer<typeof hostMemoryPolicySchema>;
type Baseline = Readonly<{ snapshot: HostMemorySnapshot; at: number }>;

export async function waitForHostMemoryReadiness(
  options: Readonly<{
    policy?: Policy;
    clock?: Pick<Clock, "now">;
    reader?: (options: HostMemoryReadOptions) => Promise<unknown>;
    sleep?: (milliseconds: number, signal?: AbortSignal) => Promise<void>;
    signal?: AbortSignal;
  }> = {},
): Promise<HostMemoryReadinessReport> {
  const policy = hostMemoryPolicySchema.parse(options.policy ?? qualificationHostMemoryPolicy);
  const clock = options.clock ?? systemClock;
  const reader = options.reader ?? readMacHostMemory;
  const sleep =
    options.sleep ?? ((milliseconds, signal) => delay(milliseconds, undefined, { signal }));
  const observations: Observation[] = [];
  let totalSamples = 0;
  let quietIntervals = 0;
  let baseline: Baseline | undefined;
  let elapsedMs = 0;
  let previousTime = -Infinity;

  function now(): number | undefined {
    try {
      const value = clock.now();
      if (!Number.isFinite(value) || value < previousTime) {
        return undefined;
      }

      previousTime = value;
      return value;
    } catch {
      return undefined;
    }
  }

  function report(
    status: HostMemoryReadinessReport["status"],
    reason: HostMemoryReadinessReport["reason"],
  ): HostMemoryReadinessReport {
    return hostMemoryReadinessReportSchema.parse({
      version: 1,
      status,
      reason,
      policy,
      elapsedMs,
      totalSamples,
      observations,
    });
  }

  function record(observation: Observation): void {
    observations.push(observationSchema.parse(observation));
    if (observations.length > 16) {
      observations.shift();
    }
  }

  const startedAt = now();
  if (startedAt === undefined) {
    return report("not_ready", "clock_invalid");
  }
  const deadline = startedAt + policy.maximumWaitMs;
  if (!Number.isFinite(deadline) || deadline <= startedAt) {
    return report("not_ready", "clock_invalid");
  }

  while (totalSamples < 64) {
    if (options.signal?.aborted) {
      return report("aborted", "aborted");
    }

    const beforeRead = now();
    if (beforeRead === undefined) {
      return report("not_ready", "clock_invalid");
    }
    elapsedMs = beforeRead - startedAt;
    if (beforeRead >= deadline) {
      return report("not_ready", "deadline");
    }

    let snapshot: HostMemorySnapshot | undefined;
    try {
      snapshot = hostMemorySnapshotSchema.parse(
        await reader({
          timeoutMs: Math.max(1, Math.min(1000, Math.floor(deadline - beforeRead))),
          ...(options.signal ? { signal: options.signal } : {}),
        }),
      );
    } catch {
      // An unavailable sample breaks stability; its original commands have already settled.
    }
    totalSamples += 1;

    const sampledAt = now();
    if (sampledAt === undefined) {
      return report("not_ready", "clock_invalid");
    }
    elapsedMs = sampledAt - startedAt;
    if (options.signal?.aborted) {
      return report("aborted", "aborted");
    }
    if (sampledAt >= deadline) {
      record({
        elapsedMs,
        availableBytes: null,
        pagingBytes: null,
        intervalMs: null,
        quietIntervals: 0,
        reason: "late",
      });
      return report("not_ready", "deadline");
    }

    const availableBytes = snapshot
      ? Number((BigInt(snapshot.totalMemoryBytes) * BigInt(snapshot.freePercent)) / 100n)
      : null;
    let pagingBytes: bigint | undefined;
    let intervalMs: number | null = null;
    let reason: Observation["reason"] = "baseline";
    if (!snapshot) {
      reason = "unavailable";
    } else if (availableBytes !== null && availableBytes < policy.minimumAvailableBytes) {
      reason = "memory_pressure";
    } else if (baseline) {
      intervalMs = sampledAt - baseline.at;
      const previous = baseline.snapshot;
      const countersReset =
        snapshot.pageSizeBytes !== previous.pageSizeBytes ||
        snapshot.totalMemoryBytes !== previous.totalMemoryBytes ||
        BigInt(snapshot.swapIns) < BigInt(previous.swapIns) ||
        BigInt(snapshot.swapOuts) < BigInt(previous.swapOuts);
      if (countersReset) {
        reason = "counter_reset";
      } else if (intervalMs >= policy.sampleIntervalMs) {
        pagingBytes =
          (BigInt(snapshot.swapIns) -
            BigInt(previous.swapIns) +
            BigInt(snapshot.swapOuts) -
            BigInt(previous.swapOuts)) *
          BigInt(snapshot.pageSizeBytes);
        const allowedBytes =
          (BigInt(policy.maximumPagingBytesPerSecond) * BigInt(Math.floor(intervalMs))) / 1000n;
        reason = pagingBytes <= allowedBytes ? "stable" : "paging";
      }
    }

    quietIntervals = reason === "stable" ? quietIntervals + 1 : 0;
    record({
      elapsedMs,
      availableBytes,
      pagingBytes: pagingBytes?.toString() ?? null,
      intervalMs: intervalMs !== null && intervalMs > 0 ? intervalMs : null,
      quietIntervals,
      reason,
    });
    baseline =
      snapshot && availableBytes !== null && availableBytes >= policy.minimumAvailableBytes
        ? { snapshot, at: sampledAt }
        : undefined;
    if (quietIntervals >= policy.requiredQuietIntervals) {
      return report("ready", "stable");
    }

    try {
      await sleep(Math.min(policy.sampleIntervalMs, deadline - sampledAt), options.signal);
    } catch {
      return report(
        options.signal?.aborted ? "aborted" : "not_ready",
        options.signal?.aborted ? "aborted" : "observer_unavailable",
      );
    }
    if (options.signal?.aborted) {
      return report("aborted", "aborted");
    }
    const afterSleep = now();
    if (afterSleep === undefined || afterSleep <= sampledAt) {
      return report("not_ready", "clock_invalid");
    }
    elapsedMs = afterSleep - startedAt;
  }

  return report("not_ready", "observer_unavailable");
}
