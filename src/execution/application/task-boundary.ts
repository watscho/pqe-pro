import type { Clock } from "./ports.ts";
import type { CallContext } from "./generic-contracts.ts";

export class TaskFailure extends Error {
  readonly code: string;
  constructor(code: string, options?: ErrorOptions) {
    super(code, options);
    this.code = code;
  }
}
/**
 * A cancellation keeps the CANCELLED code that every owner and adapter already handles, and carries
 * the host's reason so telemetry can tell a failed write or an internal fault from a client close.
 */
export class CancellationFailure extends TaskFailure {
  readonly cancelReason: "client_closed" | "write_failed" | "internal_error";
  constructor(cancelReason: "client_closed" | "write_failed" | "internal_error") {
    super("CANCELLED");
    this.cancelReason = cancelReason;
  }
}
export function errorOf(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new TaskFailure("CANCELLED");
}
export interface TaskBoundary {
  readonly signal: AbortSignal;
  cancel(reason: Error): void;
  dispose(): void;
}
export function boundary(
  clock: Clock,
  deadline: number,
  parent: AbortSignal,
  timeoutCode: string,
): TaskBoundary {
  const controller = new AbortController();
  const abort = () => controller.abort(errorOf(parent));
  const stop = clock.schedule(
    () => controller.abort(new TaskFailure(timeoutCode)),
    Math.max(0, deadline - clock.now()),
  );
  if (parent.aborted) {
    abort();
  } else {
    parent.addEventListener("abort", abort, { once: true });
  }
  let disposed = false;
  return {
    signal: controller.signal,
    cancel(reason: Error) {
      controller.abort(reason);
    },
    dispose() {
      if (!disposed) {
        disposed = true;
        stop();
        parent.removeEventListener("abort", abort);
      }
    },
  };
}
/** The original promise remains owned by the caller; this only bounds logical waiting. */
export function untilAborted<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => {
      signal.removeEventListener("abort", abort);
      reject(errorOf(signal));
    };
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener("abort", abort, { once: true });
    }
    void promise.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        if (signal.aborted) {
          reject(errorOf(signal));
        } else {
          resolve(value);
        }
      },
      (error: unknown) => {
        signal.removeEventListener("abort", abort);
        reject(
          error instanceof Error ? error : new TaskFailure("INTERNAL_ERROR", { cause: error }),
        );
      },
    );
  });
}
export function callContext(
  options: Omit<CallContext, "remainingMs" | "throwIfExpired">,
): CallContext {
  return Object.freeze({
    ...options,
    remainingMs: () => Math.max(0, options.deadlineAtMs - options.clock.now()),
    throwIfExpired: () => {
      if (options.signal.aborted) {
        throw errorOf(options.signal);
      }
      if (options.clock.now() >= options.deadlineAtMs) {
        throw new TaskFailure("DEADLINE_EXCEEDED");
      }
    },
  });
}
export function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("DEFERRED_NOT_INITIALIZED");
  };
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}
