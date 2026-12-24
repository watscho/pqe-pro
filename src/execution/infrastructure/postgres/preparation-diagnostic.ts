import * as z from "zod";
import type { CallContext } from "../../application/generic-contracts.ts";
import {
  postgresPreparationCpuMarkers,
  postgresPreparationCpuSchema,
  preparationCpuWitness,
  processCpuMicroseconds,
} from "./preparation-cpu.ts";

export const postgresPreparationDiagnosticCapacity = 6;
export const postgresPreparationDiagnosticsMaxBytes = 16384;
const slowSuccessfulPreparationMs = 50;
const elapsed = z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable();
const stageSchema = z.enum([
  "adapter",
  "pool_checkout",
  "metadata",
  "acquired_ack",
  "begin",
  "tenant_scope",
  "business",
  "rollback",
  "cleanup",
  "finished",
]);
const observedStageSchema = stageSchema.exclude(["finished"]);
const checkpoints = [
  "poolCheckoutStartMs",
  "poolCheckoutEndMs",
  "metadataEndMs",
  "acquiredAckEndMs",
  "beginEndMs",
  "tenantScopeEndMs",
  "businessDispatchMs",
  "businessEndMs",
  "rollbackEndMs",
] as const;
export const postgresPreparationDiagnosticSchema = z
  .strictObject({
    version: z.literal(1),
    requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u),
    operationId: z.string().regex(/^[a-zA-Z0-9._:-]{1,256}$/u),
    kind: z.enum(["identity", "authorization"]),
    adapterStartedAtMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
    initialRemainingMs: z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
    sessionCacheHit: z.boolean().nullable(),
    poolCheckoutStartMs: elapsed,
    poolCheckoutEndMs: elapsed,
    metadataEndMs: elapsed,
    acquiredAckEndMs: elapsed,
    beginEndMs: elapsed,
    tenantScopeEndMs: elapsed,
    businessDispatchMs: elapsed,
    businessEndMs: elapsed,
    rollbackEndMs: elapsed,
    logicalStopMs: elapsed,
    failureMs: elapsed,
    physicalFinishedMs: elapsed,
    retainedBecause: z.enum(["failure", "cancelled", "deadline", "slow_success"]),
    stage: stageSchema,
    stageAtStop: observedStageSchema.nullable(),
    failureStage: observedStageSchema.nullable(),
    physicalState: z.enum(["pending", "settled", "debt"]),
    timingUnavailable: z.boolean(),
    cpu: postgresPreparationCpuSchema.readonly().optional(),
  })
  .superRefine((value, context) => {
    if (value.cpu && !value.cpu.unavailable && !value.timingUnavailable) {
      for (const [wall, cpu] of postgresPreparationCpuMarkers) {
        if ((value[wall] === null) !== (value.cpu[cpu] === null)) {
          context.addIssue({
            code: "custom",
            path: ["cpu", cpu],
            message: "An available CPU observation must match its original wall checkpoint",
          });
        }
      }
    }

    let previous = 0;
    for (const key of checkpoints) {
      const at = value[key];
      if (at !== null) {
        if (at < previous || (value.physicalFinishedMs !== null && at > value.physicalFinishedMs)) {
          context.addIssue({
            code: "custom",
            path: [key],
            message: "Preparation checkpoints must preserve original operation order",
          });
        }
        previous = at;
      }
    }
    const prerequisites = [
      ["acquiredAckEndMs", "poolCheckoutEndMs"],
      ["beginEndMs", "acquiredAckEndMs"],
      ["tenantScopeEndMs", "beginEndMs"],
      ["businessDispatchMs", "tenantScopeEndMs"],
      ["businessEndMs", "businessDispatchMs"],
    ] as const;
    for (const [current, preceding] of prerequisites) {
      if (value[current] !== null && value[preceding] === null && !value.timingUnavailable) {
        context.addIssue({
          code: "custom",
          path: [current],
          message: "A completed preparation stage needs its preceding original completion",
        });
      }
    }
    for (const [marker, timing] of [
      ["stageAtStop", "logicalStopMs"],
      ["failureStage", "failureMs"],
    ] as const) {
      if (value[marker] !== null && value[timing] === null && !value.timingUnavailable) {
        context.addIssue({
          code: "custom",
          path: [timing],
          message: "An observed marker needs finite timing or explicit timing unavailability",
        });
      }
    }
    if (value.physicalState === "pending" && value.physicalFinishedMs !== null) {
      context.addIssue({
        code: "custom",
        path: ["physicalFinishedMs"],
        message: "A pending original has not physically finished",
      });
    }
    if (value.logicalStopMs !== null && value.stageAtStop === null) {
      context.addIssue({ code: "custom", message: "A logical stop needs its observed stage" });
    }
    if (value.failureMs !== null && value.failureStage === null) {
      context.addIssue({ code: "custom", message: "A failure needs its observed stage" });
    }
    if (value.sessionCacheHit === true && value.metadataEndMs !== null) {
      context.addIssue({
        code: "custom",
        path: ["metadataEndMs"],
        message: "A cache hit does not execute metadata SQL",
      });
    }
    for (const key of ["logicalStopMs", "failureMs"] as const) {
      if (
        value[key] !== null &&
        value.physicalFinishedMs !== null &&
        value[key] > value.physicalFinishedMs
      ) {
        context.addIssue({
          code: "custom",
          path: [key],
          message: "An observation cannot follow physical completion",
        });
      }
    }
    if ((value.physicalState === "pending") !== (value.stage !== "finished")) {
      context.addIssue({
        code: "custom",
        message: "Physical completion and final stage must agree",
      });
    }
    if (
      value.physicalState !== "pending" &&
      value.physicalFinishedMs === null &&
      !value.timingUnavailable
    ) {
      context.addIssue({
        code: "custom",
        message: "Physical completion needs a finite time or explicit timing unavailability",
      });
    }

    if (
      value.retainedBecause === "slow_success" &&
      (value.physicalState !== "settled" ||
        value.timingUnavailable ||
        value.physicalFinishedMs === null ||
        value.physicalFinishedMs < slowSuccessfulPreparationMs ||
        value.logicalStopMs !== null ||
        value.failureMs !== null ||
        value.stageAtStop !== null ||
        value.failureStage !== null)
    ) {
      context.addIssue({
        code: "custom",
        message:
          "A slow success is a timed original completion without an observed stop or failure",
      });
    }
  });
export type PostgresPreparationDiagnostic = Readonly<
  z.infer<typeof postgresPreparationDiagnosticSchema>
>;
export const postgresPreparationDiagnosticsSchema = z
  .array(postgresPreparationDiagnosticSchema)
  .max(postgresPreparationDiagnosticCapacity);
type Stage = z.infer<typeof stageSchema>;
type Checkpoint = (typeof checkpoints)[number];
export interface PostgresPreparationWitness {
  enter(stage: Exclude<Stage, "finished">): void;
  mark(checkpoint: Checkpoint): void;
  cache(hit: boolean): void;
  stop(): void;
  fail(): void;
  finish(state: "settled" | "debt"): void;
}
function ignoreObservation(): void {
  // Non-preparation operations and a full pinned journal need no additional observer state.
}
const noWitness: PostgresPreparationWitness = Object.freeze({
  enter: ignoreObservation,
  mark: ignoreObservation,
  cache: ignoreObservation,
  stop: ignoreObservation,
  fail: ignoreObservation,
  finish: ignoreObservation,
});
const empty: readonly PostgresPreparationDiagnostic[] = Object.freeze([]);

/** No timers, listeners or I/O: each original owns its temporary witness through physical finally. */
export class PostgresPreparationDiagnostics {
  #pinned: z.infer<typeof postgresPreparationDiagnosticSchema>[] = [];
  #slowSuccesses: z.infer<typeof postgresPreparationDiagnosticSchema>[] = [];
  readonly #readCpu: () => number;

  constructor(readCpu: () => number = processCpuMicroseconds) {
    this.#readCpu = readCpu;
  }

  begin(context: CallContext): PostgresPreparationWitness {
    try {
      if (
        this.#pinned.length >= postgresPreparationDiagnosticCapacity ||
        (context.kind !== "identity" && context.kind !== "authorization")
      ) {
        return noWitness;
      }
      const anchor = context.clock.now();
      const cpu = preparationCpuWitness(this.#readCpu);
      const state = postgresPreparationDiagnosticSchema.parse({
        version: 1,
        requestId: context.requestId,
        operationId: context.operationId,
        kind: context.kind,
        adapterStartedAtMs: anchor,
        initialRemainingMs: context.deadlineAtMs - anchor,
        sessionCacheHit: null,
        poolCheckoutStartMs: null,
        poolCheckoutEndMs: null,
        metadataEndMs: null,
        acquiredAckEndMs: null,
        beginEndMs: null,
        tenantScopeEndMs: null,
        businessDispatchMs: null,
        businessEndMs: null,
        rollbackEndMs: null,
        logicalStopMs: null,
        failureMs: null,
        physicalFinishedMs: null,
        retainedBecause: "failure",
        stage: "adapter",
        stageAtStop: null,
        failureStage: null,
        physicalState: "pending",
        timingUnavailable: false,
        cpu: cpu.value,
      });
      // The original owns this mutable CPU state; snapshot parsing clones and freezes it.
      state.cpu = cpu.value;

      const observeCpu = (wall: string) => {
        const marker = postgresPreparationCpuMarkers.find(([checkpoint]) => checkpoint === wall);

        if (marker) {
          cpu.mark(marker[1]);
        }
      };
      let pinned = false;
      let lastElapsed = 0;
      const observe = (operation: () => void) => {
        try {
          operation();
        } catch {
          state.timingUnavailable = true;
        }
      };
      const at = (): number => {
        const value = context.clock.now() - anchor;
        if (!Number.isFinite(value) || value < lastElapsed || value > Number.MAX_SAFE_INTEGER) {
          throw new Error("POSTGRES_PREPARATION_DIAGNOSTIC_CLOCK");
        }
        lastElapsed = value;
        return value;
      };
      const pin = (reason: PostgresPreparationDiagnostic["retainedBecause"]) => {
        if (!pinned && this.#pinned.length < postgresPreparationDiagnosticCapacity) {
          state.retainedBecause = reason;
          this.#trimSlowSuccesses(postgresPreparationDiagnosticCapacity - this.#pinned.length - 1);
          this.#pinned.push(state);
          pinned = true;
        }
      };
      const stop = () =>
        observe(() => {
          if (
            state.physicalState !== "pending" ||
            state.stage === "finished" ||
            state.stageAtStop !== null
          ) {
            return;
          }
          state.stageAtStop = state.stage;
          const previouslyPinned = pinned;
          // Pin even if the diagnostic clock is broken; no observation can release physical ownership.
          pin("cancelled");
          let observed: number;

          try {
            observed = at();
            state.logicalStopMs = observed;
          } finally {
            observeCpu("logicalStopMs");
          }

          if (!previouslyPinned && anchor + observed >= context.deadlineAtMs) {
            state.retainedBecause = "deadline";
          }
        });
      const fail = () =>
        observe(() => {
          if (
            state.physicalState !== "pending" ||
            state.stage === "finished" ||
            state.failureStage !== null
          ) {
            return;
          }
          const previouslyPinned = pinned;
          state.failureStage = state.stage;
          pin("failure");
          let observed: number;

          try {
            observed = at();
            state.failureMs = observed;
          } finally {
            observeCpu("failureMs");
          }

          if (
            state.stageAtStop === null &&
            (context.signal.aborted || anchor + observed >= context.deadlineAtMs)
          ) {
            if (!previouslyPinned) {
              state.retainedBecause =
                anchor + observed >= context.deadlineAtMs ? "deadline" : "cancelled";
            }
            stop();
          }
        });
      return Object.freeze({
        enter: (stage: Exclude<Stage, "finished">) =>
          observe(() => {
            if (state.physicalState === "pending") {
              state.stage = stage;
            }
          }),
        mark: (checkpoint: Checkpoint) =>
          observe(() => {
            if (state.physicalState === "pending" && state[checkpoint] === null) {
              try {
                state[checkpoint] = at();
              } finally {
                observeCpu(checkpoint);
              }
            }
          }),
        cache: (hit: boolean) =>
          observe(() => {
            if (state.physicalState === "pending") {
              state.sessionCacheHit = hit;
            }
          }),
        stop,
        fail,
        finish: (physicalState: "settled" | "debt") =>
          observe(() => {
            if (state.physicalState !== "pending") {
              return;
            }
            if (physicalState === "debt") {
              fail();
            }
            try {
              state.physicalFinishedMs = at();
            } catch {
              state.timingUnavailable = true;
            }

            observeCpu("physicalFinishedMs");
            state.physicalState = physicalState;
            state.stage = "finished";

            if (
              !pinned &&
              physicalState === "settled" &&
              !state.timingUnavailable &&
              state.physicalFinishedMs !== null &&
              state.physicalFinishedMs >= slowSuccessfulPreparationMs &&
              state.stageAtStop === null &&
              state.failureStage === null &&
              this.#pinned.length < postgresPreparationDiagnosticCapacity
            ) {
              // This records the original adapter, not acceptance of a later settlement ACK.
              state.retainedBecause = "slow_success";
              this.#trimSlowSuccesses(
                postgresPreparationDiagnosticCapacity - this.#pinned.length - 1,
              );
              this.#slowSuccesses.push(state);
            }
          }),
      });
    } catch {
      return noWitness;
    }
  }

  #trimSlowSuccesses(maximum: number): void {
    while (this.#slowSuccesses.length > maximum) {
      this.#slowSuccesses.shift();
    }
  }

  snapshot(): readonly PostgresPreparationDiagnostic[] {
    try {
      const values = postgresPreparationDiagnosticsSchema
        .parse([...this.#pinned, ...this.#slowSuccesses])
        .map((state) => Object.freeze(state));
      if (Buffer.byteLength(JSON.stringify(values)) > postgresPreparationDiagnosticsMaxBytes) {
        return empty;
      }
      return Object.freeze(values);
    } catch {
      // A malformed observer/clock sample never changes the original promise or settlement.
      return empty;
    }
  }
}
