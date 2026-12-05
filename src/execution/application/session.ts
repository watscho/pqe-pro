import {
  abortReason,
  OperationError,
  policy,
  type Budgets,
  type Clock,
  type Lease,
  type Metrics,
  type LabTaskContext,
} from "./ports.ts";

export interface CleanupReport {
  readonly disposition: "released" | "quarantined";
  readonly pendingOperations: number;
}

/** Owns request resources across preparation, logical finish, and transport close. */
export class Session {
  readonly signal: AbortSignal;
  readonly clock: Clock;
  #controller = new AbortController();
  #budgets: Budgets;
  #metrics: Metrics;
  #preparation: Lease | undefined;
  #execution: Lease | undefined;
  #owned = new Set<Promise<unknown>>();
  #external: AbortSignal;
  #onExternal: () => void;
  #stopTotal: (() => void) | undefined;
  #transportClosed: Promise<void>;
  #resolveTransport: () => void = () => {
    /* Explicit no-op: this callback has no owned work. */
  };
  #startedAt: number | undefined;

  constructor(budgets: Budgets, clock: Clock, metrics: Metrics, external: AbortSignal) {
    this.#budgets = budgets;
    this.clock = clock;
    this.#metrics = metrics;
    this.signal = this.#controller.signal;
    this.#external = external;
    this.#onExternal = () => this.cancel(abortReason(external));
    external.addEventListener("abort", this.#onExternal, { once: true });
    if (external.aborted) {
      this.#onExternal();
    }
    this.#transportClosed = new Promise((resolve) => {
      this.#resolveTransport = resolve;
    });
  }

  get startedAt(): number {
    return this.#startedAt ?? this.clock.now();
  }
  get totalDeadline(): number {
    return this.startedAt + policy.totalMs;
  }
  cancel(reason: Error = new OperationError("CANCELLED", 499)): void {
    this.#controller.abort(reason);
  }
  transportClosed(): void {
    this.#resolveTransport();
  }
  assertBefore(deadline: number, code: string): void {
    if (this.signal.aborted) {
      throw abortReason(this.signal);
    }
    if (this.clock.now() >= deadline) {
      throw new OperationError(
        this.clock.now() >= this.totalDeadline ? "DEADLINE_EXCEEDED" : code,
        504,
      );
    }
  }

  async prepare<T>(action: (signal: AbortSignal, deadline: number) => Promise<T>): Promise<T> {
    this.#preparation = this.#budgets.preparations.tryAcquire();
    if (!this.#preparation) {
      this.#metrics.increment("rejectedPreparations");
      throw new OperationError("OVERLOADED", 503);
    }
    const deadline = this.clock.now() + policy.preparationMs;
    return this.task(deadline, "PREPARATION_TIMEOUT", (signal) => action(signal, deadline));
  }

  admit(): void {
    if (this.signal.aborted) {
      throw abortReason(this.signal);
    }
    this.#startedAt = this.clock.now();
    this.#execution = this.#budgets.executions.tryAcquire();
    if (!this.#execution) {
      this.#metrics.increment("rejectedExecutions");
      throw new OperationError("OVERLOADED", 503);
    }
    // Transfer retained DTO ownership before releasing the preparation reservation.
    this.#preparation?.release();
    this.#preparation = undefined;
    this.#stopTotal = this.clock.schedule(
      () => this.cancel(new OperationError("DEADLINE_EXCEEDED", 504)),
      policy.totalMs,
    );
  }

  async task<T>(
    deadline: number,
    timeoutCode: string,
    action: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.signal.aborted) {
      throw abortReason(this.signal);
    }
    if (this.clock.now() >= deadline) {
      throw new OperationError(timeoutCode, 504);
    }
    const controller = new AbortController();
    const parentAbort = () => controller.abort(abortReason(this.signal));
    this.signal.addEventListener("abort", parentAbort, { once: true });
    const stop = this.clock.schedule(
      () =>
        controller.abort(
          new OperationError(
            this.clock.now() >= this.totalDeadline ? "DEADLINE_EXCEEDED" : timeoutCode,
            504,
          ),
        ),
      deadline - this.clock.now(),
    );
    let rejectAbort: (reason: Error) => void = () => {
      /* Explicit no-op: this callback has no owned work. */
    };
    const interrupted = new Promise<never>((_resolve, reject) => {
      rejectAbort = reject;
    });
    const onAbort = () => rejectAbort(abortReason(controller.signal));
    controller.signal.addEventListener("abort", onAbort, { once: true });
    const original = Promise.resolve().then(() => {
      if (controller.signal.aborted || this.clock.now() >= deadline) {
        throw new OperationError(timeoutCode, 504);
      }
      return action(controller.signal);
    });
    this.#owned.add(original);
    void original.then(
      () => this.#owned.delete(original),
      () => this.#owned.delete(original),
    );
    try {
      const value = await Promise.race([original, interrupted]);
      if (controller.signal.aborted) {
        throw abortReason(controller.signal);
      }
      if (this.clock.now() >= deadline) {
        this.#metrics.increment("lateResults");
        throw new OperationError(timeoutCode, 504);
      }
      return value;
    } finally {
      stop();
      controller.signal.removeEventListener("abort", onAbort);
      this.signal.removeEventListener("abort", parentAbort);
    }
  }

  context<A>(authorized: A, signal: AbortSignal, deadlineAtMs: number): LabTaskContext<A> {
    return { authorized, signal, clock: this.clock, deadlineAtMs };
  }

  async cleanup(): Promise<CleanupReport> {
    this.#stopTotal?.();
    await this.#transportClosed;
    const settled = Promise.allSettled([...this.#owned]);
    let stop = () => {
      /* Explicit no-op: this callback has no owned work. */
    };
    const grace = new Promise<false>((resolve) => {
      stop = this.clock.schedule(() => resolve(false), policy.cleanupMs);
    });
    const released = await Promise.race([settled.then(() => true), grace]);
    stop();
    this.#external.removeEventListener("abort", this.#onExternal);
    const release = () => {
      this.#preparation?.release();
      this.#execution?.release();
      this.#preparation = undefined;
      this.#execution = undefined;
    };
    if (released) {
      release();
      return { disposition: "released", pendingOperations: 0 };
    }
    const quarantine = this.#budgets.quarantine.tryAcquire();
    if (quarantine) {
      release();
    }
    void settled.then(() => {
      release();
      quarantine?.release();
    });
    return { disposition: "quarantined", pendingOperations: this.#owned.size };
  }
}
