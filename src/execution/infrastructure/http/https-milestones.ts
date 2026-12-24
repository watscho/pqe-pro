import * as z from "zod";
import type { Clock } from "../../application/ports.ts";

const elapsed = z.number().min(0).max(86400000).nullable();
const milestonesSchema = z.strictObject({
  requestCreatedMs: elapsed,
  socketAssignedMs: elapsed,
  tlsReadyMs: elapsed,
  dispatchAttemptedMs: elapsed,
  requestFinishedMs: elapsed,
  responseHeadersMs: elapsed,
  decodedBodyEndedMs: elapsed,
  requestClosedMs: elapsed,
  rpcCatchEntryMs: elapsed,
  failureObservedMs: elapsed,
  responseExpiryCallbackMs: elapsed,
  dispatchExpiryCallbackMs: elapsed,
  logicalTimerArmedMs: elapsed,
  originalCompletedMs: elapsed,
  logicalExpiryCallbackMs: elapsed,
  logicalSettledMs: elapsed,
});

const milestoneNames = Object.freeze(milestonesSchema.keyof().options);

export const httpsMilestonesSchema = milestonesSchema
  .extend({
    logicalDeadlineMs: elapsed,
    observationDeadlineMs: elapsed,
    reusedSocket: z.boolean().nullable(),
    unavailable: z.boolean(),
  })
  .strict()
  .refine((value) => {
    if (!value.unavailable) {
      const follows = (earlier: number | null, later: number | null): boolean =>
        later === null || (earlier !== null && earlier <= later);
      const budgetsTogether =
        (value.logicalDeadlineMs === null) === (value.observationDeadlineMs === null);

      return (
        budgetsTogether &&
        follows(value.logicalDeadlineMs, value.observationDeadlineMs) &&
        follows(value.requestCreatedMs, value.socketAssignedMs) &&
        follows(value.socketAssignedMs, value.tlsReadyMs) &&
        follows(value.tlsReadyMs, value.dispatchAttemptedMs) &&
        follows(value.dispatchAttemptedMs, value.requestFinishedMs) &&
        follows(value.dispatchAttemptedMs, value.responseHeadersMs) &&
        follows(value.responseHeadersMs, value.decodedBodyEndedMs) &&
        follows(value.requestCreatedMs, value.requestClosedMs) &&
        follows(value.rpcCatchEntryMs, value.failureObservedMs) &&
        follows(value.logicalTimerArmedMs, value.logicalSettledMs) &&
        (value.logicalSettledMs === null ||
          follows(value.logicalSettledMs, value.rpcCatchEntryMs)) &&
        (value.requestClosedMs === null ||
          follows(value.requestClosedMs, value.originalCompletedMs)) &&
        (value.decodedBodyEndedMs === null ||
          follows(value.decodedBodyEndedMs, value.originalCompletedMs)) &&
        (value.logicalExpiryCallbackMs === null ||
          follows(value.logicalExpiryCallbackMs, value.logicalSettledMs))
      );
    }

    return (
      value.logicalDeadlineMs === null &&
      value.observationDeadlineMs === null &&
      value.reusedSocket === null &&
      milestoneNames.every((phase) => value[phase] === null)
    );
  })
  .readonly();
export type HttpsMilestonesSnapshot = z.infer<typeof httpsMilestonesSchema>;
type Milestone = keyof z.infer<typeof milestonesSchema>;

/** Fixed client-local elapsed times only; this recorder owns no I/O, timers or listeners. */
export class HttpsMilestones {
  readonly #clock: Clock;
  readonly #origin: number;
  #latest: number;
  #unavailable = false;
  #logicalDeadlineMs: number | null = null;
  #observationDeadlineMs: number | null = null;
  #reusedSocket: boolean | null = null;
  readonly #marks: Record<Milestone, number | null> = {
    requestCreatedMs: null,
    socketAssignedMs: null,
    tlsReadyMs: null,
    dispatchAttemptedMs: null,
    requestFinishedMs: null,
    responseHeadersMs: null,
    decodedBodyEndedMs: null,
    requestClosedMs: null,
    rpcCatchEntryMs: null,
    failureObservedMs: null,
    responseExpiryCallbackMs: null,
    dispatchExpiryCallbackMs: null,
    logicalTimerArmedMs: null,
    originalCompletedMs: null,
    logicalExpiryCallbackMs: null,
    logicalSettledMs: null,
  };

  constructor(clock: Clock, origin: number) {
    this.#clock = clock;
    this.#origin = origin;
    this.#latest = origin;
    this.#unavailable = !Number.isFinite(origin);
  }

  mark(phase: Milestone): void {
    if (this.#unavailable || this.#marks[phase] !== null) {
      return;
    }

    try {
      const now = this.#clock.now();
      const elapsedMs = now - this.#origin;

      if (!Number.isFinite(now) || now < this.#latest || elapsedMs > 86400000) {
        this.#unavailable = true;

        return;
      }

      this.#latest = now;
      this.#marks[phase] = elapsedMs;
    } catch {
      this.#unavailable = true;
    }
  }

  budgets(logicalDeadline: number, observationDeadline: number): void {
    const logical = logicalDeadline - this.#origin;
    const observation = observationDeadline - this.#origin;

    if (
      !Number.isFinite(logical) ||
      !Number.isFinite(observation) ||
      logical < 0 ||
      observation < logical ||
      observation > 86400000
    ) {
      this.#unavailable = true;

      return;
    }

    this.#logicalDeadlineMs = logical;
    this.#observationDeadlineMs = observation;
  }

  socket(reused: boolean): void {
    this.#reusedSocket = reused;
    this.mark("socketAssignedMs");
  }

  snapshot(): HttpsMilestonesSnapshot | undefined {
    try {
      if (this.#unavailable) {
        return httpsMilestonesSchema.parse({
          requestCreatedMs: null,
          socketAssignedMs: null,
          tlsReadyMs: null,
          dispatchAttemptedMs: null,
          requestFinishedMs: null,
          responseHeadersMs: null,
          decodedBodyEndedMs: null,
          requestClosedMs: null,
          rpcCatchEntryMs: null,
          failureObservedMs: null,
          responseExpiryCallbackMs: null,
          dispatchExpiryCallbackMs: null,
          logicalTimerArmedMs: null,
          originalCompletedMs: null,
          logicalExpiryCallbackMs: null,
          logicalSettledMs: null,
          logicalDeadlineMs: null,
          observationDeadlineMs: null,
          reusedSocket: null,
          unavailable: true,
        });
      }

      return httpsMilestonesSchema.parse({
        ...this.#marks,
        logicalDeadlineMs: this.#logicalDeadlineMs,
        observationDeadlineMs: this.#observationDeadlineMs,
        reusedSocket: this.#reusedSocket,
        unavailable: false,
      });
    } catch {
      return undefined;
    }
  }
}
