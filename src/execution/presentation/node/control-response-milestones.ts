import * as z from "zod";
import type { Clock } from "../../application/ports.ts";

const elapsed = z.number().min(0).max(86400000).nullable();
const cpuObservationSchema = z
  .strictObject({
    scope: z.literal("process_all_threads"),
    sendToHandlerFinishedUs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
    unavailable: z.boolean(),
  })
  .refine((value) => !value.unavailable || value.sendToHandlerFinishedUs === null)
  .readonly();

export const controlResponseMilestonesSchema = z
  .strictObject({
    sendMs: elapsed,
    handlerFinishedMs: elapsed,
    finishMs: elapsed,
    closeMs: elapsed,
    sendState: z.enum(["pending", "attempted", "skipped"]),
    replyDisposition: z.enum(["committed", "not_started", "uncertain", "lookup", "other"]),
    sendCalls: z.number().int().min(0).max(2),
    unavailable: z.boolean(),
    cpu: cpuObservationSchema.optional(),
  })
  .refine((value) => {
    if (
      value.cpu &&
      value.cpu.sendToHandlerFinishedUs !== null &&
      (value.sendState === "pending" || value.sendCalls === 0)
    ) {
      return false;
    }

    if (value.cpu && !value.unavailable) {
      const cpuObserved = value.cpu.sendToHandlerFinishedUs !== null;
      const wallFinished = value.handlerFinishedMs !== null;

      if (
        (cpuObserved &&
          (value.handlerFinishedMs === null ||
            value.sendMs === null ||
            value.handlerFinishedMs < value.sendMs)) ||
        (wallFinished && !value.cpu.unavailable && !cpuObserved)
      ) {
        return false;
      }
    }

    if (value.unavailable) {
      return [value.sendMs, value.handlerFinishedMs, value.finishMs, value.closeMs].every(
        (part) => part === null,
      );
    }

    return (
      (value.sendMs === null || value.finishMs === null || value.sendMs <= value.finishMs) &&
      (value.finishMs === null || value.closeMs === null || value.finishMs <= value.closeMs)
    );
  })
  .readonly();
export type ControlResponseMilestonesSnapshot = z.infer<typeof controlResponseMilestonesSchema>;
type ReplyDisposition = ControlResponseMilestonesSnapshot["replyDisposition"];
type TimedPhase = "sendMs" | "handlerFinishedMs" | "finishMs" | "closeMs";

/** Local lifecycle and enclosing process CPU; neither proves peer receipt or SQL settlement. */
export class ControlResponseMilestones {
  readonly #clock: Clock;
  readonly #origin: number;
  readonly #changed: (value: ControlResponseMilestonesSnapshot) => void;
  readonly #readCpu: (() => number) | undefined;
  #cpuStartedUs: number | undefined;
  #cpuElapsedUs: number | null = null;
  #cpuFinished = false;
  #cpuUnavailable = false;
  #latest: number;
  #unavailable = false;
  readonly #phases: Record<TimedPhase, number | null> = {
    sendMs: null,
    handlerFinishedMs: null,
    finishMs: null,
    closeMs: null,
  };
  #sendState: ControlResponseMilestonesSnapshot["sendState"] = "pending";
  #replyDisposition: ReplyDisposition = "other";
  #sendCalls = 0;

  constructor(
    clock: Clock,
    origin: number,
    changed: (value: ControlResponseMilestonesSnapshot) => void,
    readCpu?: () => number,
  ) {
    this.#clock = clock;
    this.#origin = origin;
    this.#latest = origin;
    this.#unavailable = !Number.isFinite(origin);
    this.#changed = changed;
    this.#readCpu = readCpu;
  }

  send(disposition: ReplyDisposition, skipped: boolean): void {
    this.#sendCalls = Math.min(2, this.#sendCalls + 1);
    if (this.#sendState === "pending") {
      this.#observeCpu("start");
      this.#sendState = skipped ? "skipped" : "attempted";
      this.#replyDisposition = disposition;
      this.mark("sendMs");
    }
  }

  mark(phase: TimedPhase, observedAt?: number): void {
    if (phase === "handlerFinishedMs" && !this.#cpuFinished) {
      this.#cpuFinished = true;
      this.#observeCpu("finish");
    }

    try {
      if (!this.#unavailable && this.#phases[phase] === null) {
        const now = observedAt ?? this.#clock.now();
        const elapsedMs = now - this.#origin;
        if (!Number.isFinite(now) || now < this.#latest || elapsedMs > 86400000) {
          this.#unavailable = true;
        } else {
          this.#latest = now;
          this.#phases[phase] = elapsedMs;
        }
      }
      const value = this.snapshot();
      if (value) {
        this.#changed(value);
      }
    } catch {
      this.#unavailable = true;
      // Diagnostic callbacks cannot change response, admission or cleanup ownership.
    }
  }

  #observeCpu(phase: "start" | "finish"): void {
    if (!this.#readCpu || this.#cpuUnavailable) {
      return;
    }

    try {
      const current = this.#readCpu();

      if (!Number.isSafeInteger(current) || current < 0) {
        throw new Error("INVALID_RESPONSE_CPU_OBSERVATION");
      }

      if (phase === "start") {
        this.#cpuStartedUs = current;
      } else {
        if (this.#cpuStartedUs === undefined || current < this.#cpuStartedUs) {
          throw new Error("INVALID_RESPONSE_CPU_OBSERVATION");
        }

        this.#cpuElapsedUs = current - this.#cpuStartedUs;
      }
    } catch {
      this.#cpuUnavailable = true;
      this.#cpuElapsedUs = null;
      // A CPU observation cannot alter wall timing, response or cleanup ownership.
    }
  }

  snapshot(): ControlResponseMilestonesSnapshot | undefined {
    try {
      return controlResponseMilestonesSchema.parse({
        sendMs: this.#unavailable ? null : this.#phases.sendMs,
        handlerFinishedMs: this.#unavailable ? null : this.#phases.handlerFinishedMs,
        finishMs: this.#unavailable ? null : this.#phases.finishMs,
        closeMs: this.#unavailable ? null : this.#phases.closeMs,
        sendState: this.#sendState,
        replyDisposition: this.#replyDisposition,
        sendCalls: this.#sendCalls,
        unavailable: this.#unavailable,
        ...(this.#readCpu
          ? {
              cpu: {
                scope: "process_all_threads",
                sendToHandlerFinishedUs: this.#cpuElapsedUs,
                unavailable: this.#cpuUnavailable,
              },
            }
          : {}),
      });
    } catch {
      return undefined;
    }
  }
}
