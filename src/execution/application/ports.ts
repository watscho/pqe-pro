import { errorOf } from "./task-boundary.ts";

export interface Clock {
  /** Monotonic milliseconds within this clock's lifetime. */
  now(): number;
  /** Deliver once asynchronously, no earlier than now() + max(0, delayMs); cancellation is idempotent. */
  schedule(callback: () => void, delayMs: number): () => void;
}
export interface Lease {
  release(): void;
}

export async function delay(clock: Clock, ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    throw errorOf(signal);
  }
  await new Promise<void>((resolve, reject) => {
    const cancelTimer = clock.schedule(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      cancelTimer();
      signal.removeEventListener("abort", onAbort);
      reject(errorOf(signal));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
