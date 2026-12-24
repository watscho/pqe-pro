import * as z from "zod";
import { controlResponseMilestonesSchema } from "./control-response-milestones.ts";

const queueSchema = z
  .strictObject({
    active: z.number().int().min(0).max(2),
    queued: z.number().int().min(0).max(16),
  })
  .readonly();
const queuesSchema = z
  .strictObject({
    envelopes: z
      .strictObject({
        active: z.number().int().min(0).max(18),
        queued: z.number().int().min(0).max(0),
      })
      .readonly(),
    readers: queueSchema,
    operations: queueSchema,
  })
  .readonly();
type Queues = z.infer<typeof queuesSchema>;
const rejectionSchema = z
  .strictObject({
    stage: z.enum(["envelope", "reader", "operation", "dispatch"]),
    elapsedMs: z.number().min(0).max(86400000),
    queues: queuesSchema,
  })
  .readonly();
const duration = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const operationTimingSchema = z
  .strictObject({
    kind: z.string().regex(/^[a-z_]{1,64}$/u),
    commandId: z.uuid().optional(),
    response: controlResponseMilestonesSchema.optional(),
    operationId: z.string().min(1).max(256).nullable(),
    envelopeMs: duration,
    queueMs: duration,
    dispatchMs: duration,
    totalMs: duration,
    activeAtQueue: z.number().int().min(0).max(2),
    queuedAtQueue: z.number().int().min(0).max(16),
    dispatched: z.boolean(),
  })
  .readonly();
export const controlAdmissionDiagnosticSchema = z
  .strictObject({
    queues: queuesSchema,
    firstRejection: rejectionSchema.nullable(),
    recentSlow: z.array(operationTimingSchema).max(8).readonly().optional(),
    maximumTiming: operationTimingSchema.nullable().optional(),
  })
  .readonly();

interface StoredOperation {
  timing: z.infer<typeof operationTimingSchema>;
  readonly responseOwner?: object;
}

/** Cached fixed counters only; diagnostics create no timers, I/O or operation ownership. */
export class ControlAdmissionDiagnostics {
  #firstRejection: z.infer<typeof rejectionSchema> | null = null;
  #recentSlow: StoredOperation[] = [];
  #maximumTiming: StoredOperation | null = null;

  operation(raw: unknown, responseOwner?: object): void {
    try {
      const timing = operationTimingSchema.parse(raw);

      const stored: StoredOperation = { timing, ...(responseOwner ? { responseOwner } : {}) };
      if (this.#maximumTiming === null || timing.totalMs > this.#maximumTiming.timing.totalMs) {
        this.#maximumTiming = stored;
      }

      if (timing.totalMs >= 50) {
        this.#recentSlow.push(stored);
        if (this.#recentSlow.length > 8) {
          this.#recentSlow.shift();
        }
      }
    } catch {
      // Cached observation cannot change admission, dispatch, response or release.
    }
  }

  response(responseOwner: object, raw: unknown): void {
    try {
      const response = controlResponseMilestonesSchema.parse(raw);
      const update = (stored: StoredOperation): void => {
        if (stored.responseOwner === responseOwner) {
          stored.timing = Object.freeze({ ...stored.timing, response });
        }
      };

      if (this.#maximumTiming) {
        update(this.#maximumTiming);
      }
      for (const stored of this.#recentSlow) {
        if (stored !== this.#maximumTiming) {
          update(stored);
        }
      }
    } catch {
      // A response observer never changes command ownership or a saved decision.
    }
  }

  rejected(
    stage: z.infer<typeof rejectionSchema>["stage"],
    elapsedMs: number,
    queues: Queues,
  ): void {
    if (this.#firstRejection === null) {
      this.#firstRejection = rejectionSchema.parse({ stage, elapsedMs, queues });
    }
  }

  snapshot(queues: Queues) {
    return controlAdmissionDiagnosticSchema.parse({
      queues,
      firstRejection: this.#firstRejection,
      recentSlow: this.#recentSlow.map((stored) => stored.timing),
      maximumTiming: this.#maximumTiming?.timing ?? null,
    });
  }
}
