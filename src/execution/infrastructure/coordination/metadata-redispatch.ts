import * as z from "zod";
import { controlCommandSchema, type ControlCommand } from "../../domain/control-contracts.ts";
import { snapshot } from "../../domain/query-model.ts";
import type { ConfirmedControlReply } from "./control-response.ts";

export const metadataRedispatchPolicySchema = z.enum(["disabled", "once_after_not_started"]);
export type MetadataRedispatchPolicy = z.infer<typeof metadataRedispatchPolicySchema>;

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const metadataDispatchSnapshotSchema = z
  .strictObject({
    policy: metadataRedispatchPolicySchema,
    controlAttempts: count,
    lookupAttempts: count,
    redispatchAttempts: count,
  })
  .readonly();
export type MetadataDispatchSnapshot = z.infer<typeof metadataDispatchSnapshotSchema>;

function eligible(command: ControlCommand): boolean {
  return (
    command.kind === "begin" ||
    command.kind === "begin_registered" ||
    command.kind === "acquired" ||
    command.kind === "settle"
  );
}

/** A definite metadata rejection permits one serial attempt, never uncertainty replay. */
export class MetadataRedispatch {
  readonly #policy: MetadataRedispatchPolicy;
  #controlAttempts = 0;
  #lookupAttempts = 0;
  #redispatchAttempts = 0;

  constructor(policy: MetadataRedispatchPolicy = "disabled") {
    this.#policy = metadataRedispatchPolicySchema.parse(policy);
  }

  own(command: ControlCommand): ControlCommand {
    if (this.#policy === "disabled" || !eligible(command)) {
      return command;
    }

    return snapshot(controlCommandSchema, command, 16384);
  }

  permits(command: ControlCommand, reply: ConfirmedControlReply): boolean {
    return (
      this.#policy === "once_after_not_started" &&
      eligible(command) &&
      reply.state === "not_started" &&
      reply.code === "OVERLOADED"
    );
  }

  attempt(kind: "control" | "lookup"): void {
    if (kind === "control") {
      this.#controlAttempts = Math.min(Number.MAX_SAFE_INTEGER, this.#controlAttempts + 1);
    } else {
      this.#lookupAttempts = Math.min(Number.MAX_SAFE_INTEGER, this.#lookupAttempts + 1);
    }
  }

  redispatch(): void {
    this.#redispatchAttempts = Math.min(Number.MAX_SAFE_INTEGER, this.#redispatchAttempts + 1);
  }

  snapshot(): MetadataDispatchSnapshot {
    return Object.freeze({
      policy: this.#policy,
      controlAttempts: this.#controlAttempts,
      lookupAttempts: this.#lookupAttempts,
      redispatchAttempts: this.#redispatchAttempts,
    });
  }
}
