import { AuthorityError } from "./authority-error.ts";
import type {
  CallContext,
  OperationAuthority,
  SourceContext,
  SourceSettlement,
} from "./generic-contracts.ts";
import type { Clock } from "./ports.ts";
import { callContext, TaskFailure } from "./task-boundary.ts";
import { snapshot } from "../domain/query-model.ts";
import { resourceIdentitySchema } from "../domain/control-contracts.ts";
import { physicalFailureSchema, type PhysicalFailure } from "../domain/physical-failure.ts";
export type PhysicalResult<T> =
  | { readonly state: "settled"; readonly value: T }
  | { readonly state: "settled" | "debt"; readonly error: Error };
/** Owns adapter startup/cancel/probe acquisition intents separately from business-call tokens. */
export class PhysicalOperations {
  #authority: OperationAuthority;
  #clock: Clock;
  #generation: string;
  #sequence = 0;
  #active = 0;
  #debt = 0;
  #maxActive: number;
  #firstFailure: PhysicalFailure | null = null;
  constructor(authority: OperationAuthority, clock: Clock, generation: string, maxActive = 13) {
    if (!Number.isSafeInteger(maxActive) || maxActive < 1 || maxActive > 1024) {
      throw new Error("INVALID_PHYSICAL_OWNER_LIMIT");
    }
    this.#maxActive = maxActive;
    this.#authority = authority;
    this.#clock = clock;
    this.#generation = generation;
  }
  get clock(): Clock {
    return this.#clock;
  }
  get healthy() {
    return this.#debt === 0 && this.#authority.healthy();
  }
  snapshot() {
    return Object.freeze({ active: this.#active, debt: this.#debt });
  }
  get firstFailure(): PhysicalFailure | null {
    return this.#firstFailure;
  }
  #recordFailure(
    context: CallContext,
    sourceId: string,
    stage: PhysicalFailure["stage"],
    startedAt: number,
    workStarted: boolean,
    identityKnown: boolean,
    error: unknown,
  ): void {
    if (this.#firstFailure !== null) {
      return;
    }

    try {
      const failedAt = this.#clock.now();
      const authority = error instanceof AuthorityError ? error : null;
      let cause: PhysicalFailure["cause"] = "other";
      if (authority !== null) {
        cause = "authority";
      } else if (failedAt >= context.deadlineAtMs) {
        cause = "deadline";
      }

      this.#firstFailure = Object.freeze(
        physicalFailureSchema.parse({
          version: 1,
          operationId: context.operationId,
          sourceId,
          kind: context.kind,
          stage,
          elapsedMs: failedAt - startedAt,
          remainingMs: context.deadlineAtMs - failedAt,
          workStarted,
          identityKnown,
          cause,
          authorityDisposition: authority?.disposition ?? null,
          authorityCode: authority?.code ?? null,
        }),
      );
    } catch {
      // Diagnostic rejection cannot change physical ownership, settlement or the first recorded failure.
    }
  }
  async run<T>(
    source: string,
    kind: "startup" | "cancel" | "probe",
    timeoutMs: number,
    work: (context: SourceContext) => Promise<PhysicalResult<T>>,
  ): Promise<PhysicalResult<T>> {
    if (!this.healthy || !Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
      return { state: "debt", error: new TaskFailure("PHYSICAL_OWNER_NOT_READY") };
    }
    const context = callContext({
      requestId: `control-${this.#generation}`,
      operationId: `${this.#generation}:${kind}:${++this.#sequence}`,
      tenantId: "control",
      kind,
      deadlineAtMs: this.#clock.now() + timeoutMs,
      signal: new AbortController().signal,
      clock: this.#clock,
    });
    if (this.#active >= this.#maxActive) {
      return { state: "settled", error: new TaskFailure("OVERLOADED") };
    }
    this.#active++;
    const startedAt = this.#clock.now();
    const sourceId = `${source}.${kind}`;
    let phase: PhysicalFailure["stage"] = "begin";
    let workStarted = false;
    let resourceIdentity: SourceSettlement["resourceIdentity"];
    const recordFailure = (error: unknown): void => {
      this.#recordFailure(
        context,
        sourceId,
        phase,
        startedAt,
        workStarted,
        resourceIdentity !== undefined,
        error,
      );
    };

    try {
      const receipt = await this.#authority.begin(context, sourceId);
      let result: PhysicalResult<T>;
      try {
        phase = "before_work";
        context.throwIfExpired();
        workStarted = true;
        phase = "work";
        result = await work({
          ...context,
          acquired: async (identity) => {
            const acquiredIdentity = snapshot(resourceIdentitySchema, identity, 4096);
            resourceIdentity ??= acquiredIdentity;
            phase = "acquired_ack";
            try {
              await this.#authority.acquired(receipt, acquiredIdentity);
              context.throwIfExpired();
            } catch (error) {
              recordFailure(error);
              throw error;
            }

            phase = "work";
          },
        });
      } catch (error) {
        recordFailure(error);
        result = {
          state: workStarted ? "debt" : "settled",
          error: new TaskFailure("PHYSICAL_OPERATION_UNCONFIRMED"),
        };
      }
      if ("error" in result) {
        recordFailure(result.error);
      }

      const report: SourceSettlement = {
        state: result.state,
        unknownRemoteOutcomes: 0,
        ...(resourceIdentity ? { resourceIdentity } : {}),
      };
      try {
        phase = "settle";
        await this.#authority.settle(receipt, report);
      } catch (error) {
        recordFailure(error);
        result = { state: "debt", error: new TaskFailure("PHYSICAL_ACKNOWLEDGEMENT_UNCONFIRMED") };
      }
      if (result.state === "debt") {
        this.#debt++;
      }
      return result;
    } catch (error) {
      recordFailure(error);
      if (error instanceof AuthorityError && error.disposition === "not_started") {
        return { state: "settled", error };
      }
      this.#debt++;
      return { state: "debt", error: new TaskFailure("PHYSICAL_INTENT_UNCONFIRMED") };
    } finally {
      this.#active--;
    }
  }
}
