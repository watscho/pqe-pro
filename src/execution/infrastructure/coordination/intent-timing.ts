import * as z from "zod";
import type { CallContext } from "../../application/generic-contracts.ts";
import type { Clock } from "../../application/ports.ts";
import { httpsMilestonesSchema, type HttpsMilestonesSnapshot } from "../http/https-milestones.ts";

const elapsed = z.number().min(0).max(86400000).nullable();
const correlationSchema = z.strictObject({
  requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u),
  operationId: z.string().regex(/^[a-zA-Z0-9._:-]{1,256}$/u),
  requestKind: z.enum(["identity", "authorization", "root", "group", "startup", "cancel", "probe"]),
  command: z.enum(["begin", "begin_registered"]),
});
export const intentTimingSchema = correlationSchema
  .extend({
    outcome: z.enum(["success", "recovered", "not_started", "uncertain", "failed"]),
    queueMs: elapsed,
    rpcMs: elapsed,
    lookupMs: elapsed,
    totalMs: elapsed,
    timingUnavailable: z.boolean(),
  })
  .refine((value) => {
    if (value.timingUnavailable) {
      return [value.queueMs, value.rpcMs, value.lookupMs, value.totalMs].every(
        (part) => part === null,
      );
    }
    if (value.queueMs === null || value.totalMs === null) {
      return false;
    }
    if (
      (value.outcome === "success" ||
        value.outcome === "recovered" ||
        value.outcome === "uncertain") &&
      value.rpcMs === null
    ) {
      return false;
    }
    if (
      (value.outcome === "recovered" || value.outcome === "uncertain") &&
      value.lookupMs === null
    ) {
      return false;
    }
    if (
      (value.outcome === "success" || value.outcome === "not_started") &&
      value.lookupMs !== null
    ) {
      return false;
    }
    return value.queueMs + (value.rpcMs ?? 0) + (value.lookupMs ?? 0) <= value.totalMs + 0.000001;
  });

export type IntentTiming = Readonly<z.infer<typeof intentTimingSchema>>;
export type IntentTimingOutcome = IntentTiming["outcome"];
export const controlTransportObservationSchema = z
  .strictObject({
    timing: intentTimingSchema.readonly(),
    milestones: httpsMilestonesSchema,
  })
  .refine((value) => JSON.stringify(value).length <= 4096)
  .readonly();
export type ControlTransportObservation = z.infer<typeof controlTransportObservationSchema>;

export const intentTimingSnapshotSchema = z
  .strictObject({
    records: z.array(intentTimingSchema).max(32),
    omitted: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    maximumTransport: controlTransportObservationSchema.optional(),
    firstUncertainTransport: controlTransportObservationSchema.optional(),
  })
  .refine((value) => JSON.stringify(value).length <= 32768);
export type IntentTimingSnapshot = Readonly<{
  records: readonly IntentTiming[];
  omitted: number;
  maximumTransport?: ControlTransportObservation;
  firstUncertainTransport?: ControlTransportObservation;
}>;

type Correlation = Pick<CallContext, "requestId" | "operationId" | "kind">;
export interface IntentTimingScope {
  admitted(): void;
  rpcStarted(at: number): void;
  rpcStopped(): void;
  lookupStarted(at: number): void;
  lookupStopped(): void;
  finish(outcome: IntentTimingOutcome, milestones?: HttpsMilestonesSnapshot): void;
}

/** Bounded metadata only. A broken diagnostic cannot change a command or retain its context. */
export class IntentTimings {
  #records: IntentTiming[] = [];
  #omitted = 0;
  #maximumTransport: ControlTransportObservation | undefined;
  #firstUncertainTransport: ControlTransportObservation | undefined;
  readonly #clock: Clock;

  constructor(clock: Clock) {
    this.#clock = clock;
  }

  snapshot(): IntentTimingSnapshot {
    return Object.freeze({
      records: Object.freeze(this.#records.map((record) => Object.freeze({ ...record }))),
      omitted: this.#omitted,
      ...(this.#maximumTransport ? { maximumTransport: this.#maximumTransport } : {}),
      ...(this.#firstUncertainTransport
        ? { firstUncertainTransport: this.#firstUncertainTransport }
        : {}),
    });
  }

  #omit(): void {
    this.#omitted = Math.min(Number.MAX_SAFE_INTEGER, this.#omitted + 1);
  }

  start(
    command: "begin" | "begin_registered",
    context: Correlation,
  ): IntentTimingScope | undefined {
    let correlation: z.infer<typeof correlationSchema>;
    try {
      correlation = correlationSchema.parse({
        requestId: context.requestId,
        operationId: context.operationId,
        requestKind: context.kind,
        command,
      });
    } catch {
      this.#omit();
      return undefined;
    }

    const copied = Object.freeze(correlation);
    let unavailable = false;
    let last: number | undefined;
    let finished = false;
    const now = (observed?: number): number | undefined => {
      try {
        const value = observed ?? this.#clock.now();
        if (!Number.isFinite(value) || (last !== undefined && value < last)) {
          unavailable = true;
          return undefined;
        }
        last = value;
        return value;
      } catch {
        unavailable = true;
        return undefined;
      }
    };
    const started = now();
    let admitted: number | undefined;
    let rpcStarted: number | undefined;
    let rpcStopped: number | undefined;
    let lookupStarted: number | undefined;
    let lookupStopped: number | undefined;
    const difference = (end: number | undefined, start: number | undefined): number | null => {
      if (end === undefined || start === undefined) {
        return null;
      }
      const value = end - start;
      if (!Number.isFinite(value) || value < 0 || value > 86400000) {
        unavailable = true;
        return null;
      }
      return value;
    };

    return {
      admitted: () => {
        admitted = now();
      },
      rpcStarted: (at) => {
        rpcStarted = now(at);
      },
      rpcStopped: () => {
        if (rpcStarted !== undefined) {
          rpcStopped ??= now();
        }
      },
      lookupStarted: (at) => {
        lookupStarted = now(at);
      },
      lookupStopped: () => {
        if (lookupStarted !== undefined) {
          lookupStopped ??= now();
        }
      },
      finish: (outcome, milestones) => {
        if (finished) {
          return;
        }
        finished = true;
        try {
          const ended = now();
          const queueMs = difference(admitted ?? ended, started);
          const rpcMs = difference(rpcStopped, rpcStarted);
          const lookupMs = difference(lookupStopped, lookupStarted);
          const totalMs = difference(ended, started);
          const record = intentTimingSchema.parse({
            ...copied,
            outcome,
            queueMs: unavailable ? null : queueMs,
            rpcMs: unavailable ? null : rpcMs,
            lookupMs: unavailable ? null : lookupMs,
            totalMs: unavailable ? null : totalMs,
            timingUnavailable: unavailable,
          });
          if (this.#records.length === 32) {
            this.#records.shift();
            this.#omit();
          }
          this.#records.push(Object.freeze(record));

          if (milestones) {
            const observation = controlTransportObservationSchema.safeParse({
              timing: record,
              milestones,
            });

            if (observation.success) {
              if (
                this.#maximumTransport === undefined ||
                (record.rpcMs ?? 0) > (this.#maximumTransport.timing.rpcMs ?? 0)
              ) {
                this.#maximumTransport = observation.data;
              }
              if (outcome === "uncertain" && this.#firstUncertainTransport === undefined) {
                this.#firstUncertainTransport = observation.data;
              }
            }
          }
        } catch {
          this.#omit();
        }
      },
    };
  }
}
