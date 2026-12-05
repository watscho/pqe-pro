export interface Clock {
  /** Monotonic milliseconds within this clock's lifetime. */
  now(): number;
  /** Deliver once asynchronously, no earlier than now() + max(0, delayMs); cancellation is idempotent. */
  schedule(callback: () => void, delayMs: number): () => void;
}
export interface Lease {
  release(): void;
}
export interface Gate {
  readonly active: number;
  readonly capacity: number;
  tryAcquire(): Lease | undefined;
}
export type Counter =
  | "httpRequests"
  | "preparationCalls"
  | "rootCalls"
  | "deliveryCalls"
  | "unknownRemoteOutcomes"
  | "rejectedPreparations"
  | "rejectedExecutions"
  | "lateResults";
export interface Metrics {
  increment(name: Counter, amount?: number): void;
}
export interface Budgets {
  readonly preparations: Gate;
  readonly executions: Gate;
  readonly catalog: Gate;
  readonly delivery: Gate;
  readonly quarantine: Gate;
}
/** The lab engine's task context; the packaged one is `TaskContext` in generic-contracts.ts. */
export interface LabTaskContext<A> {
  readonly signal: AbortSignal;
  readonly clock: Clock;
  readonly deadlineAtMs: number;
  readonly authorized: A;
}
export const policy = Object.freeze({
  preparationMs: 200,
  rootMs: 700,
  requiredMs: 800,
  groupMs: 900,
  totalMs: 1500,
  writeIdleMs: 250,
  terminalGraceMs: 100,
  cleanupMs: 1000,
});

export class OperationError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 500) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new OperationError("CANCELLED", 499);
}

export async function delay(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw abortReason(signal);
  }
  await new Promise<void>((resolve, reject) => {
    const cancelTimer = clock.schedule(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      cancelTimer();
      signal.removeEventListener("abort", onAbort);
      reject(abortReason(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
