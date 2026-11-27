import { z } from "zod";

export const variants = ["B", "C", "D"] as const;
export type Variant = (typeof variants)[number];
export type Domain = "catalog" | "work";
export type Mode = "comparison" | "stress" | "skew" | "soak" | "smoke" | "control-witness";

export const controlWitnessDurationSchema = z.union([z.literal(120), z.literal(600)]);
export type ControlWitnessDuration = z.infer<typeof controlWitnessDurationSchema>;

/** Explicit diagnostic-only values; no numeric coercion or release-window override. */
export function parseControlWitnessDuration(raw: unknown): ControlWitnessDuration {
  const configured = z.enum(["120", "600"]).optional().parse(raw);

  if (configured === "600") {
    return 600;
  }

  return 120;
}

/** Timer wakeups may be early; only the observed monotonic boundary ends an active interval. */
export async function waitUntil(
  deadlineAtMs: number,
  now: () => number,
  sleep: (delayMs: number) => Promise<unknown>,
): Promise<void> {
  let remainingMs = deadlineAtMs - now();
  while (remainingMs > 0) {
    await sleep(Math.max(1, remainingMs));
    remainingMs = deadlineAtMs - now();
  }
}

export const limits = Object.freeze({
  logicalBudgetMs: 1500,
  clientCap: 128,
  maximumSchedulingLagMs: 100,
  sampleIntervalMs: 1000,
  sampleDeadlineMs: 1000,
  cleanupDeadlineMs: 10000,
  rssBytes: 768 * 1024 * 1024,
  heapBytes: 384 * 1024 * 1024,
  retainedGrowthBytes: 16 * 1024 * 1024,
  maximumJournalQueueBytes: 1024 * 1024,
  firstRatio: 1.05,
  firstAllowanceMs: 10,
  fullRatio: 1.05,
  fullAllowanceMs: 10,
  cpuRatio: 1.1,
  rssRatio: 1.2,
  rootRatio: 1.05,
  rootAllowanceMs: 5,
  failureIncrease: 0.005,
  benefitFraction: 0.2,
  benefitMs: 100,
});
export interface WindowPlan {
  readonly id: string;
  readonly durationSeconds: number;
  readonly rate: number;
  readonly mix: "balanced" | "tenant_skew";
  readonly variant: Variant | "mixed";
  readonly domain: Domain | "mixed";
  readonly cancellation: boolean;
  readonly measured: boolean;
}
export function campaign(
  mode: Mode,
  witnessDuration?: ControlWitnessDuration,
): readonly WindowPlan[] {
  if (witnessDuration !== undefined && mode !== "control-witness") {
    throw new Error("CONTROL_WITNESS_DURATION_MODE_REJECTED");
  }

  const diagnosticSeconds = controlWitnessDurationSchema.parse(witnessDuration ?? 120);

  if (mode === "smoke") {
    return [
      {
        id: "smoke-not-soak",
        durationSeconds: 12,
        rate: 6,
        mix: "balanced",
        variant: "mixed",
        domain: "mixed",
        cancellation: true,
        measured: true,
      },
    ];
  }
  const warmup: WindowPlan = {
    id: "warmup",
    durationSeconds: 120,
    rate: 30,
    mix: "balanced",
    variant: "mixed",
    domain: "mixed",
    cancellation: false,
    measured: false,
  };
  if (mode === "control-witness") {
    if (diagnosticSeconds === 120) {
      return [warmup];
    }

    return [{ ...warmup, id: "control-witness-600s", durationSeconds: diagnosticSeconds }];
  }
  if (mode === "soak") {
    return [
      warmup,
      {
        id: "soak-7200s",
        durationSeconds: 7200,
        rate: 30,
        mix: "balanced",
        variant: "mixed",
        domain: "mixed",
        cancellation: true,
        measured: true,
      },
    ];
  }
  if (mode === "skew") {
    return [
      warmup,
      {
        id: "tenant-skew-90-percent",
        durationSeconds: 120,
        rate: 30,
        mix: "tenant_skew",
        variant: "mixed",
        domain: "mixed",
        cancellation: true,
        measured: true,
      },
    ];
  }
  if (mode === "stress") {
    return [
      warmup,
      ...[15, 30, 60, 120].flatMap((rate) =>
        Array.from({ length: 3 }, (_, repeat) => ({
          id: `stress-${rate}-${repeat + 1}`,
          durationSeconds: 60,
          rate,
          mix: "balanced" as const,
          variant: "mixed" as const,
          domain: "mixed" as const,
          cancellation: true,
          measured: true,
        })),
      ),
    ];
  }
  return [
    warmup,
    ...[1, 2].flatMap((block) =>
      [0, 1, 2].flatMap((repeat) =>
        variants.map((_, position) => ({
          id: `comparison-mixed-${block}-${repeat + 1}-${variants[(position + repeat) % 3] ?? "B"}`,
          durationSeconds: 60,
          rate: 30,
          mix: "balanced" as const,
          variant: variants[(position + repeat) % 3] ?? "B",
          domain: "mixed" as const,
          cancellation: false,
          measured: true,
        })),
      ),
    ),
  ];
}
export function attemptAt(window: WindowPlan, index: number) {
  if (!Number.isSafeInteger(index) || index < 0 || index >= window.durationSeconds * window.rate) {
    throw new Error("INVALID_OFFERED_INDEX");
  }
  const skewOffset = index % 30;
  const tenant =
    window.mix === "tenant_skew"
      ? skewOffset < 27
        ? 1
        : skewOffset - 25
      : 1 + (Math.floor(index / 6) % 4);
  return Object.freeze({
    index,
    dueMs: (index * 1000) / window.rate,
    variant: window.variant === "mixed" ? (variants[index % 3] ?? "B") : window.variant,
    domain:
      window.domain === "mixed"
        ? Math.floor(index / 3) % 2 === 0
          ? "catalog"
          : "work"
        : window.domain,
    tenant,
    worker: (index + Math.floor(index / 24)) % 3,
    cancellationIntent: window.cancellation && (index * 7 + 3) % 10 < 3,
    cancellationDelayMs: 40 + ((index * 13) % 5) * 20,
  });
}
export type Attempt = ReturnType<typeof attemptAt>;
export const evidenceVersion = 2 as const;
export const qualificationRequestId = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/u);
export const attemptResultSchema = z
  .strictObject({
    evidenceVersion: z.literal(evidenceVersion),
    rootRequestId: qualificationRequestId.nullable(),
    requestIds: z.array(qualificationRequestId).max(2),
    outcome: z.enum([
      "full",
      "partial",
      "failed",
      "rejected",
      "cancelled",
      "deadline",
      "interrupted",
      "invalid",
    ]),
    firstMs: z.number().nonnegative().max(10000).nullable(),
    fullMs: z.number().nonnegative().max(10000).nullable(),
    elapsedMs: z.number().nonnegative().max(10000),
    cancellationFired: z.boolean(),
    transportClose: z.enum(["not_opened", "closed", "aborted", "failed"]),
    httpBoundaries: z.number().int().min(0).max(2),
    rows: z.number().int().min(0).max(50),
    errorCells: z.number().int().nonnegative().max(200),
    skippedCells: z.number().int().nonnegative().max(200),
    overloadSkippedCells: z.number().int().nonnegative().max(200),
  })
  .refine(
    (value) =>
      new Set(value.requestIds).size === value.requestIds.length &&
      (value.rootRequestId === null || value.requestIds[0] === value.rootRequestId),
    "Qualification request identities must be unique and initial-first",
  );
export type AttemptResult = z.infer<typeof attemptResultSchema>;
export function transportCloseFailure(error: unknown, aborted: boolean): "aborted" | "failed" {
  return aborted && error instanceof DOMException && error.name === "AbortError"
    ? "aborted"
    : "failed";
}

export function unexpected(result: AttemptResult, intent: boolean, stress: boolean): boolean {
  if (result.transportClose === "failed") {
    return true;
  }
  if (result.outcome === "full") {
    return (
      !result.rootRequestId ||
      !result.requestIds.length ||
      result.transportClose !== "closed" ||
      result.rows !== 18 ||
      result.firstMs === null ||
      result.fullMs === null ||
      result.errorCells !== 0 ||
      result.skippedCells !== 0
    );
  }
  if (result.outcome === "cancelled") {
    return !intent || !result.cancellationFired;
  }
  if (
    stress &&
    result.outcome === "partial" &&
    result.rows === 18 &&
    result.firstMs !== null &&
    result.fullMs !== null &&
    result.errorCells === 0 &&
    result.skippedCells > 0 &&
    result.skippedCells === result.overloadSkippedCells
  ) {
    return false;
  }
  return !(stress && result.outcome === "rejected");
}

/** Fixed 0.1ms bins; quantiles are conservative closed intervals, never unbounded raw samples. */
export class Quantiles {
  #bins = new Uint32Array(100001);
  #count = 0;
  add(value: number): void {
    if (!Number.isFinite(value) || value < 0 || value > 10000) {
      throw new Error("LATENCY_SAMPLE_OUT_OF_BOUNDS");
    }
    const bin = Math.ceil(value * 10);
    this.#bins[bin] = (this.#bins[bin] ?? 0) + 1;
    this.#count++;
  }
  merge(other: Quantiles): void {
    for (let index = 0; index < this.#bins.length; index++) {
      const total = (this.#bins[index] ?? 0) + (other.#bins[index] ?? 0);
      if (total > 4294967295) {
        throw new Error("QUANTILE_COUNT_OVERFLOW");
      }
      this.#bins[index] = total;
    }
    this.#count += other.#count;
  }
  p95(): { readonly lowerMs: number; readonly upperMs: number; readonly count: number } {
    if (!this.#count) {
      throw new Error("MISSING_LATENCY_SAMPLES");
    }
    const rank = Math.ceil(this.#count * 0.95);
    let total = 0;
    for (const [index, count] of this.#bins.entries()) {
      total += count;
      if (total >= rank) {
        return { lowerMs: Math.max(0, (index - 1) / 10), upperMs: index / 10, count: this.#count };
      }
    }
    throw new Error("CORRUPT_LATENCY_SUMMARY");
  }
}
export interface Comparison {
  readonly variant: Variant;
  readonly domain: Domain;
  readonly first: ReturnType<Quantiles["p95"]>;
  readonly full: ReturnType<Quantiles["p95"]>;
  readonly root: ReturnType<Quantiles["p95"]>;
  readonly failures: number;
  readonly attempts: number;
  readonly rootCalls: number;
  readonly groupCalls: number;
  readonly authorizationCalls: number;
  readonly deliveryCalls: number;
  readonly httpBoundaries: number;
}
export function compare(b: Comparison, c: Comparison, d: Comparison): readonly string[] {
  const failures: string[] = [];
  if (
    b.variant !== "B" ||
    c.variant !== "C" ||
    d.variant !== "D" ||
    b.domain !== c.domain ||
    c.domain !== d.domain ||
    !b.attempts ||
    b.attempts !== c.attempts ||
    c.attempts !== d.attempts
  ) {
    return ["COMPARISON_COHORT_MISMATCH"];
  }
  if (!(
    c.first.upperMs <= b.first.lowerMs * (1 - limits.benefitFraction) ||
    b.first.lowerMs - c.first.upperMs >= limits.benefitMs
  )) {
    failures.push("C_FIRST_BENEFIT_VS_B");
  }
  if (c.root.upperMs > b.root.lowerMs * limits.rootRatio + limits.rootAllowanceMs) {
    failures.push("C_ROOT_VS_B");
  }
  if (c.full.upperMs > b.full.lowerMs * limits.fullRatio + limits.fullAllowanceMs) {
    failures.push("C_FULL_VS_B");
  }
  if (c.failures / c.attempts - b.failures / b.attempts > limits.failureIncrease) {
    failures.push("C_FAILURE_VS_B");
  }
  if (c.first.upperMs > d.first.lowerMs * limits.firstRatio + limits.firstAllowanceMs) {
    failures.push("C_FIRST_VS_D");
  }
  if (c.full.upperMs > d.full.lowerMs * limits.fullRatio + limits.fullAllowanceMs) {
    failures.push("C_FULL_VS_D");
  }
  if (
    c.rootCalls !== c.attempts ||
    c.groupCalls !== c.attempts * (c.domain === "catalog" ? 1 : 4) ||
    c.deliveryCalls !== c.attempts * (c.domain === "catalog" ? 1 : 0) ||
    c.rootCalls !== b.rootCalls ||
    c.rootCalls !== d.rootCalls ||
    c.groupCalls !== b.groupCalls ||
    c.groupCalls !== d.groupCalls ||
    c.deliveryCalls !== b.deliveryCalls ||
    c.deliveryCalls !== d.deliveryCalls ||
    c.authorizationCalls !== c.attempts ||
    b.authorizationCalls !== b.attempts ||
    d.authorizationCalls !== d.attempts * 2 ||
    c.httpBoundaries !== c.attempts ||
    b.httpBoundaries !== b.attempts ||
    d.httpBoundaries !== d.attempts * 2
  ) {
    failures.push("BUSINESS_CALL_OR_HTTP_AUTH_BOUNDARY_MISMATCH");
  }
  return failures;
}

export interface WindowComparison {
  readonly scope: "fixed-variant-balanced-domains";
  readonly variant: Variant;
  readonly attempts: number;
  readonly cpuMicrosecondsPerAttempt: number;
  readonly rssPeakBytes: number;
  readonly domains: readonly Comparison[];
}
export function compareWindow(
  b: WindowComparison,
  c: WindowComparison,
  d: WindowComparison,
): readonly string[] {
  const failures: string[] = [];
  if (
    b.variant !== "B" ||
    c.variant !== "C" ||
    d.variant !== "D" ||
    !b.attempts ||
    b.attempts !== c.attempts ||
    b.attempts !== d.attempts
  ) {
    return ["COMPARISON_WINDOW_MISMATCH"];
  }
  for (const value of [b, c, d]) {
    if (
      value.scope !== "fixed-variant-balanced-domains" ||
      value.domains.length !== 2 ||
      new Set(value.domains.map((domain) => domain.domain)).size !== 2 ||
      value.domains.some(
        (domain) => domain.variant !== value.variant || domain.attempts * 2 !== value.attempts,
      )
    ) {
      return ["COMPARISON_WINDOW_MISMATCH"];
    }
  }
  for (const domain of ["catalog", "work"] as const) {
    const baseline = b.domains.find((value) => value.domain === domain);
    const progressive = c.domains.find((value) => value.domain === domain);
    const control = d.domains.find((value) => value.domain === domain);
    if (!baseline || !progressive || !control) {
      return ["COMPARISON_WINDOW_MISMATCH"];
    }
    failures.push(...compare(baseline, progressive, control).map((code) => `${domain}:${code}`));
  }
  if (c.cpuMicrosecondsPerAttempt > b.cpuMicrosecondsPerAttempt * limits.cpuRatio) {
    failures.push("C_CPU_VS_B");
  }
  if (c.cpuMicrosecondsPerAttempt > d.cpuMicrosecondsPerAttempt * limits.cpuRatio) {
    failures.push("C_CPU_VS_D");
  }
  if (c.rssPeakBytes > d.rssPeakBytes * limits.rssRatio) {
    failures.push("C_RSS_VS_D");
  }
  return failures;
}

/** Each completed B/C/D set has its own irreversible gate; later repeats cannot repair it. */
export function comparisonCheckpoint(completed: readonly WindowComparison[]): readonly string[] {
  if (completed.length === 0 || completed.length % 3 !== 0) {
    return [];
  }

  const cohort = completed.slice(-3);
  const baseline = cohort.find((value) => value.variant === "B");
  const progressive = cohort.find((value) => value.variant === "C");
  const control = cohort.find((value) => value.variant === "D");

  if (!baseline || !progressive || !control) {
    throw new Error("MISSING_ISOLATED_COMPARISON_WINDOWS");
  }

  return compareWindow(baseline, progressive, control).map(
    (code) => `window-set-${completed.length / 3}:${code}`,
  );
}
