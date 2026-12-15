import type { Clock } from "../../execution/application/ports.ts";
import { boundary, untilAborted } from "../../execution/application/task-boundary.ts";
import {
  dispatchSchema,
  providerCancellationSchema,
  providerStatusSchema,
  providerSettlementViolationSchema,
  type ProviderSettlementViolation,
  type ProviderStatus,
} from "../domain/model.ts";
import type { CooperativeBusiness, ProviderStore } from "./ports.ts";
import { plainBytes } from "../../execution/domain/query-model.ts";
import { ProviderStoreError } from "./store-error.ts";
import { ProviderMetadataAdmission } from "./metadata-admission.ts";
import { ProviderSettlementObservation } from "./settlement-observation.ts";
export interface ProviderOptions {
  readonly store: ProviderStore;
  readonly business: CooperativeBusiness;
  readonly clock: Clock;
  readonly now: () => number;
  readonly hash: (input: unknown) => string;
  readonly maxDurationMs: number;
  readonly guardMs: number;
  readonly conformanceDigest: string;
}
interface Job {
  readonly hash: string;
  readonly generation: string;
  readonly done: Promise<ProviderStatus>;
  cancellation?: Promise<{ readonly accepted: true }>;
  cancel(): void;
}
/** Terminal ledger publication follows the original business promise; cancellation ACK is never settlement. */
export class CooperativeProvider {
  #options: ProviderOptions;
  #jobs = new Map<string, Job>();
  #draining = false;
  #debt = 0;
  #businessCalls = 0;
  #contractViolations = 0;
  #firstContractViolation: Readonly<ProviderSettlementViolation> | undefined;
  #overdue = 0;
  #mutations: ProviderMetadataAdmission;
  constructor(options: ProviderOptions) {
    if (
      !Number.isSafeInteger(options.maxDurationMs) ||
      options.maxDurationMs <= 0 ||
      options.maxDurationMs > 1500 ||
      !Number.isSafeInteger(options.guardMs) ||
      options.guardMs <= 0 ||
      options.guardMs > 500 ||
      !/^[a-f0-9]{64}$/u.test(options.conformanceDigest)
    ) {
      throw new Error("INVALID_PROVIDER_PROFILE");
    }
    this.#options = Object.freeze({ ...options });
    this.#mutations = new ProviderMetadataAdmission(options.clock);
  }
  get ready() {
    return !this.#draining && !this.#debt && !this.#contractViolations && this.#options.store.ready;
  }
  capabilities() {
    return Object.freeze({
      providerId: this.#options.store.providerId,
      protocolVersion: 1,
      conformanceDigest: this.#options.conformanceDigest,
      maxDurationMs: this.#options.maxDurationMs,
      durableTombstones: true,
    });
  }
  snapshot() {
    return Object.freeze({
      active: this.#jobs.size,
      debt: this.#debt,
      overdue: this.#overdue,
      contractViolations: this.#contractViolations,
      firstContractViolation: this.#firstContractViolation ?? null,
      businessCalls: this.#businessCalls,
      mutations: this.#mutations.snapshot(),
    });
  }
  dispatch(raw: unknown, receivedAt: number): Promise<ProviderStatus> {
    const request = dispatchSchema.parse(raw);
    if (plainBytes(request.input) > 15360) {
      return Promise.reject(new Error("PROVIDER_INPUT_LIMIT"));
    }
    const hash = this.#options.hash(request.input);
    const prior = this.#jobs.get(request.operationId);
    if (prior) {
      return prior.hash === hash && prior.generation === request.generation
        ? prior.done
        : Promise.reject(new Error("PROVIDER_IDEMPOTENCY_CONFLICT"));
    }
    if (!this.ready || this.#jobs.size >= 24) {
      return Promise.reject(new Error("PROVIDER_ADMISSION_CLOSED"));
    }
    const uninitialized = () => {
      throw new Error("DEFERRED_NOT_INITIALIZED");
    };
    let resolve: (value: ProviderStatus) => void = uninitialized;
    let reject: (error: Error) => void = uninitialized;
    const done = new Promise<ProviderStatus>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    const controller = new AbortController();
    const completion = { resolve, reject, promise: done };
    const job: Job = {
      hash,
      generation: request.generation,
      done: completion.promise,
      cancel: () => controller.abort(new Error("PROVIDER_CANCELLED")),
    };
    this.#jobs.set(request.operationId, job);
    void (async () => {
      const deadline = Math.min(
        receivedAt + this.#options.maxDurationMs,
        this.#options.clock.now() + Math.max(0, request.expiresAt - this.#options.now()),
      );
      const task = boundary(this.#options.clock, deadline, controller.signal, "PROVIDER_DEADLINE");
      const observation = new ProviderSettlementObservation(
        this.#options.clock,
        receivedAt,
        task.signal,
      );
      const expired = () => task.signal.aborted || this.#options.clock.now() >= deadline;
      const settlementDeadline = deadline + this.#options.guardMs;
      let storeCommandStarted = false;
      let overdue = false;
      let phase: ProviderSettlementViolation["phase"] = "begin_queue";
      let phaseStartedAt = this.#options.clock.now();
      observation.mark("beginQueueEnteredMs", phaseStartedAt);
      const didOverrun = () => overdue;
      const stopGuard = this.#options.clock.schedule(
        () => {
          if (!storeCommandStarted) {
            return;
          }

          overdue = true;
          this.#overdue++;
          this.#contractViolations++;

          if (!this.#firstContractViolation) {
            const now = this.#options.clock.now();
            const metadata = this.#mutations.snapshot();
            const record = providerSettlementViolationSchema.safeParse({
              operationId: request.operationId,
              generation: request.generation,
              phase,
              elapsedMs: Math.max(0, now - receivedAt),
              phaseElapsedMs: Math.max(0, now - phaseStartedAt),
              logicalBudgetMs: Math.max(0, deadline - receivedAt),
              guardMs: this.#options.guardMs,
              overdueMs: Math.max(0, now - settlementDeadline),
              metadataActive: metadata.active,
              metadataQueued: metadata.queued,
              timing: observation.snapshot(),
            });

            if (record.success) {
              this.#firstContractViolation = Object.freeze(record.data);

              try {
                this.#options.store.observeSettlementOverrun?.(request.operationId);
              } catch {
                // Optional observation cannot change the existing bound or settlement ownership.
              }
            }
          }
        },
        Math.max(0, settlementDeadline - this.#options.clock.now()),
      );
      let fresh = false;
      try {
        const start = await this.#mutations.run(settlementDeadline, "dispatch", () => {
          storeCommandStarted = true;
          phase = "begin";
          phaseStartedAt = this.#options.clock.now();
          observation.mark("beginDispatchedMs", phaseStartedAt);

          return this.#options.store.begin(
            request.operationId,
            request.generation,
            hash,
            this.#options.clock.now() >= deadline,
          );
        });
        observation.mark("beginSettledMs");
        if (!start.fresh) {
          completion.resolve(start.status);
          return;
        }
        fresh = true;
        let value: unknown = null;
        let outcome: "ready" | "cancelled" | "rejected" = "cancelled";
        if (!task.signal.aborted && this.#options.clock.now() < deadline) {
          try {
            phase = "business";
            phaseStartedAt = this.#options.clock.now();
            observation.mark("businessStartedMs", phaseStartedAt);
            this.#businessCalls++;
            value = await this.#options.business.execute(request.input, {
              signal: task.signal,
              deadlineAtMs: deadline,
            });
            if (!expired()) {
              outcome = "ready";
            }
          } catch {
            outcome = expired() ? "cancelled" : "rejected";
          } finally {
            observation.mark("businessSettledMs");
          }
        }
        try {
          if (plainBytes(value) > 65536) {
            throw new Error("PROVIDER_VALUE_LIMIT");
          }
        } catch {
          value = null;
          outcome = "rejected";
        }
        phase = "settlement_queue";
        phaseStartedAt = this.#options.clock.now();
        observation.mark("settlementQueuedMs", phaseStartedAt);
        const settled = await this.#mutations.run(settlementDeadline, "settlement", () => {
          phase = "settlement";
          phaseStartedAt = this.#options.clock.now();
          observation.mark("settlementDispatchedMs", phaseStartedAt);

          return this.#options.store.finish(
            request.operationId,
            outcome,
            outcome === "ready" ? value : null,
          );
        });
        completion.resolve(settled);
      } catch (error) {
        if (!fresh && error instanceof ProviderStoreError && error.disposition === "not_started") {
          completion.reject(error);
        } else {
          this.#debt++;
          completion.resolve({ state: "unknown", operationId: request.operationId });
        }
      } finally {
        stopGuard();
        if (didOverrun()) {
          this.#overdue--;
        }
        observation.dispose();
        task.dispose();
        this.#jobs.delete(request.operationId);
      }
    })();
    return completion.promise;
  }
  cancel(operationId: string, generation: string): Promise<{ readonly accepted: true }> {
    const parsed = providerCancellationSchema.safeParse({ operationId, generation });
    if (!parsed.success) {
      return Promise.reject(parsed.error);
    }

    const request = parsed.data;
    const deadline = this.#options.clock.now() + this.#options.maxDurationMs;
    const job = this.#jobs.get(request.operationId);
    if (job?.generation !== request.generation) {
      return this.#persistCancellation(request.operationId, request.generation, deadline);
    }

    if (job.cancellation) {
      return job.cancellation;
    }

    job.cancel();
    const cancellation = this.#cancelLocalJob(
      request.operationId,
      request.generation,
      job,
      deadline,
    );
    job.cancellation = cancellation;
    const releaseObserver = () => {
      if (job.cancellation === cancellation) {
        delete job.cancellation;
      }
    };
    void cancellation.then(releaseObserver, releaseObserver);

    return cancellation;
  }
  async #cancelLocalJob(
    operationId: string,
    generation: string,
    job: Job,
    deadline: number,
  ): Promise<{ readonly accepted: true }> {
    const observer = boundary(
      this.#options.clock,
      deadline,
      new AbortController().signal,
      "PROVIDER_CANCEL_DEADLINE",
    );
    try {
      // The original finish needs the metadata gate; its observer must never hold that gate.
      const status = providerStatusSchema.parse(await untilAborted(job.done, observer.signal));
      if (observer.signal.aborted || this.#options.clock.now() >= deadline) {
        throw new Error("PROVIDER_CANCEL_DEADLINE");
      }
      if (status.state === "settled") {
        if (
          status.receipt.providerId !== this.#options.store.providerId ||
          status.receipt.operationId !== operationId
        ) {
          throw new Error("PROVIDER_CANCEL_COMPLETION_IDENTITY");
        }

        return { accepted: true };
      }
      if (status.operationId !== operationId) {
        throw new Error("PROVIDER_CANCEL_COMPLETION_IDENTITY");
      }
    } catch (error) {
      if (
        !(error instanceof ProviderStoreError) ||
        error.disposition !== "not_started" ||
        observer.signal.aborted ||
        this.#options.clock.now() >= deadline
      ) {
        throw error;
      }
    } finally {
      observer.dispose();
    }

    return await this.#persistCancellation(operationId, generation, deadline);
  }
  async #persistCancellation(
    operationId: string,
    generation: string,
    deadline: number,
  ): Promise<{ readonly accepted: true }> {
    await this.#mutations.run(deadline, "settlement", () =>
      this.#options.store.cancel(operationId, generation),
    );

    const job = this.#jobs.get(operationId);
    if (job?.generation === generation) {
      job.cancel();
    }

    return { accepted: true };
  }
  async status(operationId: string): Promise<ProviderStatus> {
    return await this.#options.store.status(operationId);
  }
  async drain(): Promise<void> {
    this.#draining = true;
    for (const job of this.#jobs.values()) {
      job.cancel();
    }
    await Promise.allSettled([...this.#jobs.values()].map((job) => job.done));
    this.#mutations.drain();
    if (this.#debt) {
      throw new Error("PROVIDER_DEBT_REMAINS_CHARGED");
    }
  }
}
