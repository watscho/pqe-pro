import { z } from "zod";
import {
  Quantiles,
  qualificationRequestId,
  type Attempt,
  type AttemptResult,
  type Comparison,
  type Variant,
} from "./model.ts";

export const settledIntentSchema = z.strictObject({
  generation: z.uuid(),
  operationId: z.string().min(1).max(256),
  sourceId: z.enum(["data", "delivery"]),
  phase: z.literal("settled"),
  acquired: z.literal(true),
  unknownRemoteOutcomes: z.literal(0),
});
export type SettledIntent = z.infer<typeof settledIntentSchema>;
export interface RootRecord {
  readonly worker: number;
  readonly rootElapsedMs: number | null;
}
interface Cohort {
  attempts: number;
  outcomes: Record<string, number>;
  first: Quantiles;
  full: Quantiles;
  root: Quantiles;
  initialSamples: number;
  completeSamples: number;
  failures: number;
  rootCalls: number;
  groupCalls: number;
  deliveryCalls: number;
  authorizationCalls: number;
  httpBoundaries: number;
}

/**
 * All-full comparison attribution only. Ledger intents require actual adapter-counter
 * corroboration by the caller. Joins are bounded by the frozen 1,800-attempt window.
 */
export class Cohorts {
  #values = new Map<string, Cohort>();
  #attempts = new Map<number, { readonly attempt: Attempt; readonly result: AttemptResult }>();
  #requestIds = new Set<string>();
  #proofs = new Set<number>();
  #maximumAttempts: number;
  #finished = false;
  constructor(maximumAttempts = 0) {
    if (!Number.isSafeInteger(maximumAttempts) || maximumAttempts < 0 || maximumAttempts > 1800) {
      throw new Error("COMPARISON_JOIN_BOUND");
    }
    this.#maximumAttempts = maximumAttempts;
  }
  add(attempt: Attempt, result: AttemptResult): void {
    const key = `${attempt.variant}:${attempt.domain}`;
    let value = this.#values.get(key);
    if (!value) {
      if (this.#values.size >= 6) {
        throw new Error("COMPARISON_COHORT_BOUND");
      }
      value = {
        attempts: 0,
        outcomes: {},
        first: new Quantiles(),
        full: new Quantiles(),
        root: new Quantiles(),
        initialSamples: 0,
        completeSamples: 0,
        failures: 0,
        rootCalls: 0,
        groupCalls: 0,
        deliveryCalls: 0,
        authorizationCalls: 0,
        httpBoundaries: 0,
      };
      this.#values.set(key, value);
    }
    value.attempts++;
    value.outcomes[result.outcome] = (value.outcomes[result.outcome] ?? 0) + 1;
    value.httpBoundaries += result.httpBoundaries;
    if (result.firstMs !== null) {
      value.first.add(result.firstMs);
      value.initialSamples++;
    }
    if (result.fullMs !== null && ["full", "partial", "failed"].includes(result.outcome)) {
      value.full.add(result.fullMs);
      value.completeSamples++;
    }
    value.failures += Number(
      result.outcome !== "full" || result.errorCells !== 0 || result.skippedCells !== 0,
    );
    if (!this.#maximumAttempts) {
      return;
    }
    if (
      this.#attempts.size >= this.#maximumAttempts ||
      this.#attempts.has(attempt.index) ||
      !result.rootRequestId ||
      result.rootRequestId !== result.requestIds[0] ||
      result.requestIds.length !== (attempt.variant === "D" ? 2 : 1) ||
      result.httpBoundaries !== result.requestIds.length ||
      result.outcome !== "full" ||
      attempt.cancellationIntent ||
      result.cancellationFired ||
      result.errorCells !== 0 ||
      result.skippedCells !== 0
    ) {
      throw new Error("COMPARISON_REQUEST_ID_COVERAGE");
    }
    for (const id of result.requestIds) {
      qualificationRequestId.parse(id);
      if (this.#requestIds.has(id)) {
        throw new Error("COMPARISON_DUPLICATE_REQUEST_ID");
      }
      this.#requestIds.add(id);
    }
    this.#attempts.set(attempt.index, { attempt, result });
  }
  requests() {
    return [...this.#attempts.values()];
  }
  attributeIntents(index: number, raw: unknown, generations: readonly string[]): void {
    const owned = this.#attempts.get(index);
    if (!owned || this.#proofs.has(index)) {
      throw new Error("COMPARISON_INTENT_WITNESS_ID");
    }
    const rows = z.array(settledIntentSchema).max(8).parse(raw);
    const { attempt, result } = owned;
    const rootId = result.rootRequestId;
    const groupId = result.requestIds.at(-1);
    if (!rootId || !groupId) {
      throw new Error("COMPARISON_REQUEST_ID_COVERAGE");
    }
    const expected = new Map<string, "data" | "delivery">();
    expected.set(`${rootId}:authorization`, "data");
    expected.set(`${rootId}:root`, "data");
    if (attempt.variant === "D") {
      expected.set(`${groupId}:authorization`, "data");
    }
    const groups =
      attempt.domain === "catalog"
        ? ["reviews", "delivery"]
        : ["activity", "owners", "labels", "audit"];
    for (const group of groups) {
      expected.set(`${groupId}:${group}`, group === "delivery" ? "delivery" : "data");
    }
    const value = this.#values.get(`${attempt.variant}:${attempt.domain}`);
    if (!value) {
      throw new Error("COMPARISON_COHORT_MISSING");
    }
    const seen = new Set<string>();
    const counts = { rootCalls: 0, groupCalls: 0, authorizationCalls: 0, deliveryCalls: 0 };
    for (const row of rows) {
      const parts = row.operationId.split(":");
      const requestId = parts[0];
      const task = parts[1];
      const sequence = parts[2];
      const key = `${requestId}:${task}`;
      if (
        row.generation !== generations[attempt.worker] ||
        parts.length !== 3 ||
        !sequence ||
        !/^[1-9][0-9]*$/u.test(sequence) ||
        expected.get(key) !== row.sourceId ||
        seen.has(key)
      ) {
        throw new Error("COMPARISON_INTENT_WITNESS_MISMATCH");
      }
      seen.add(key);
      if (task === "root") {
        counts.rootCalls++;
      } else if (task === "authorization") {
        counts.authorizationCalls++;
      } else if (row.sourceId === "delivery") {
        counts.deliveryCalls++;
      } else {
        counts.groupCalls++;
      }
    }
    if (seen.size !== expected.size) {
      throw new Error("COMPARISON_INTENT_WITNESS_MISSING");
    }
    for (const field of [
      "rootCalls",
      "groupCalls",
      "authorizationCalls",
      "deliveryCalls",
    ] as const) {
      value[field] += counts[field];
    }
    this.#proofs.add(index);
  }
  finish(roots: ReadonlyMap<string, RootRecord>): void {
    if (
      this.#finished ||
      this.#attempts.size !== this.#maximumAttempts ||
      this.#proofs.size !== this.#attempts.size ||
      roots.size !== this.#requestIds.size
    ) {
      throw new Error("COMPARISON_JOIN_INCOMPLETE");
    }
    for (const { attempt, result } of this.#attempts.values()) {
      for (const id of result.requestIds) {
        const observed = roots.get(id);
        if (
          observed?.worker !== attempt.worker ||
          (id === result.rootRequestId
            ? observed.rootElapsedMs === null
            : observed.rootElapsedMs !== null)
        ) {
          throw new Error("COMPARISON_ROOT_ID_MISMATCH");
        }
      }
      const root = roots.get(result.rootRequestId ?? "");
      const value = this.#values.get(`${attempt.variant}:${attempt.domain}`);
      const elapsed = root?.rootElapsedMs;
      if (elapsed === undefined || elapsed === null || !value) {
        throw new Error("COMPARISON_ROOT_ID_MISSING");
      }
      value.root.add(elapsed);
    }
    this.#finished = true;
  }
  merge(other: Cohorts): void {
    if (other.#maximumAttempts && !other.#finished) {
      throw new Error("COMPARISON_UNVERIFIED_MERGE");
    }
    for (const [key, source] of other.#values) {
      let target = this.#values.get(key);
      if (!target) {
        target = {
          ...source,
          outcomes: {},
          first: new Quantiles(),
          full: new Quantiles(),
          root: new Quantiles(),
          attempts: 0,
          initialSamples: 0,
          completeSamples: 0,
          failures: 0,
          rootCalls: 0,
          groupCalls: 0,
          deliveryCalls: 0,
          authorizationCalls: 0,
          httpBoundaries: 0,
        };
        this.#values.set(key, target);
      }
      for (const field of [
        "attempts",
        "initialSamples",
        "completeSamples",
        "failures",
        "rootCalls",
        "groupCalls",
        "deliveryCalls",
        "authorizationCalls",
        "httpBoundaries",
      ] as const) {
        target[field] += source[field];
      }
      for (const [outcome, count] of Object.entries(source.outcomes)) {
        target.outcomes[outcome] = (target.outcomes[outcome] ?? 0) + count;
      }
      target.first.merge(source.first);
      target.full.merge(source.full);
      target.root.merge(source.root);
    }
  }
  summaries() {
    return [...this.#values]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => ({
        key,
        attempts: value.attempts,
        outcomes: value.outcomes,
        initialSamples: value.initialSamples,
        completeSamples: value.completeSamples,
        firstP95: value.initialSamples ? value.first.p95() : null,
        fullP95: value.completeSamples ? value.full.p95() : null,
      }));
  }
  comparisons(variant: Variant): readonly Comparison[] {
    return (["catalog", "work"] as const).map((domain) => {
      const value = this.#values.get(`${variant}:${domain}`);
      if (!value?.attempts) {
        throw new Error("COMPARISON_DOMAIN_MISSING");
      }
      return {
        variant,
        domain,
        first: value.first.p95(),
        full: value.full.p95(),
        root: value.root.p95(),
        failures: value.failures,
        attempts: value.attempts,
        rootCalls: value.rootCalls,
        groupCalls: value.groupCalls,
        authorizationCalls: value.authorizationCalls,
        deliveryCalls: value.deliveryCalls,
        httpBoundaries: value.httpBoundaries,
      };
    });
  }
}
