import type { Clock, Lease } from "../../src/execution/application/ports.ts";
export { delay, type Clock, type Lease } from "../../src/execution/application/ports.ts";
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
  readonly catalog: Gate;
  readonly delivery: Gate;
}
export interface FixtureContext<A> {
  readonly signal: AbortSignal;
  readonly clock: Clock;
  readonly deadlineAtMs: number;
  readonly authorized: A;
  readonly onDebt?: (proof: Promise<void>) => void;
  readonly onRemoteUnknown?: () => void;
}

export class FixtureError extends Error {
  readonly code: string;
  readonly status: number;
  constructor(code: string, status = 500) {
    super(code);
    this.code = code;
    this.status = status;
  }
}

export function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new FixtureError("CANCELLED", 499);
}
