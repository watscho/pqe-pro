import * as z from "zod";
import { AuthorityError, authorityErrorCodeSchema } from "../../application/authority-error.ts";
import type { Clock } from "../../application/ports.ts";
import { SourceFailure } from "../../application/source-failure.ts";
import type { HttpsMilestones } from "../http/https-milestones.ts";

/** The existing lookup window also bounds observation of the original response. */
export const controlOutcomeObservationMs = 250;

const replySchema = z.discriminatedUnion("ok", [
  z.strictObject({ commandId: z.uuid(), ok: z.literal(true), value: z.unknown() }),
  z.strictObject({
    commandId: z.uuid(),
    ok: z.literal(false),
    disposition: z.enum(["not_started", "uncertain"]),
    code: authorityErrorCodeSchema,
  }),
]);

export type ConfirmedControlReply =
  | { readonly state: "committed"; readonly value: unknown }
  | { readonly state: "not_started"; readonly code: AuthorityError["code"] };

export function confirmedControlReply(raw: unknown, commandId: string): ConfirmedControlReply {
  const reply = replySchema.parse(raw);

  if (reply.commandId !== commandId) {
    throw new Error("CONTROL_REPLY_ID_MISMATCH");
  }

  if (reply.ok) {
    return { state: "committed", value: reply.value };
  }

  if (reply.disposition === "not_started") {
    return { state: "not_started", code: reply.code };
  }

  throw new AuthorityError("uncertain", reply.code);
}

export interface OwnedControlResponse {
  readonly logical: Promise<unknown>;
  readonly completion: Promise<unknown>;
  readonly observationDeadline: number;
  close(): Promise<void>;
}

/** Logical expiry transfers response ownership; it never proves remote nonexecution. */
export function ownControlResponse(options: {
  readonly clock: Clock;
  readonly deadline: number;
  readonly milestones?: HttpsMilestones;
  readonly request: (
    signal: AbortSignal,
    dispatchDeadline: number,
    responseDeadline: number,
  ) => Promise<unknown>;
}): OwnedControlResponse {
  const controller = new AbortController();
  const observationDeadline = options.deadline + controlOutcomeObservationMs;
  options.milestones?.budgets(options.deadline, observationDeadline);
  let stopLogical: () => void = () => undefined;
  let closing: Promise<void> | undefined;

  const completion = new Promise<unknown>((resolve) => {
    resolve(options.request(controller.signal, options.deadline, observationDeadline));
  });
  const onTime = completion.then(
    (value) => {
      options.milestones?.mark("originalCompletedMs");
      if (options.clock.now() >= options.deadline) {
        throw new SourceFailure("transport", "UPSTREAM_TIMEOUT");
      }

      return value;
    },
    (error: unknown) => {
      options.milestones?.mark("originalCompletedMs");
      throw error;
    },
  );
  const expiry = new Promise<never>((_resolve, reject) => {
    options.milestones?.mark("logicalTimerArmedMs");
    stopLogical = options.clock.schedule(
      () => {
        options.milestones?.mark("logicalExpiryCallbackMs");
        reject(new SourceFailure("transport", "UPSTREAM_TIMEOUT"));
      },
      Math.max(0, options.deadline - options.clock.now()),
    );
  });
  const logical = Promise.race([onTime, expiry]).finally(() => {
    options.milestones?.mark("logicalSettledMs");
    stopLogical();
  });

  return Object.freeze({
    logical,
    completion,
    observationDeadline,
    close() {
      if (closing) {
        return closing;
      }

      closing = Promise.allSettled([completion, logical]).then(() => undefined);
      controller.abort();

      return closing;
    },
  });
}
