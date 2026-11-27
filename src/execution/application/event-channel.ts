import { OperationError } from "./ports.ts";
import { referenceLimits, type QueryLimits } from "../domain/query-model.ts";

export interface Encoded<T> {
  readonly event: T;
  readonly bytes: Uint8Array<ArrayBuffer>;
}

/** The producer runs independently of reads; only encoded bounded events are retained. */
export class EventChannel<T> implements AsyncIterable<Encoded<T>, undefined, unknown> {
  #queue: Encoded<T>[] = [];
  #bytes = 0;
  #accepted = 0;
  #closed = false;
  #error: unknown;
  #wake: (() => void) | undefined;
  #claimed = false;
  #cancel: () => void;
  private limits: Readonly<QueryLimits>;
  constructor(cancel: () => void, limits: Readonly<QueryLimits> = referenceLimits) {
    this.limits = limits;
    this.#cancel = cancel;
  }
  get bufferedBytes(): number {
    return this.#bytes;
  }
  configure(limits: Readonly<QueryLimits>): void {
    if (this.#accepted || this.#closed) {
      throw new Error("CHANNEL_ALREADY_STARTED");
    }
    this.limits = limits;
  }
  publish(event: T, terminal: boolean, beforeAccept?: () => void): void {
    if (this.#closed) {
      throw new OperationError("CHANNEL_CLOSED");
    }
    const bytes = new TextEncoder().encode(JSON.stringify(event) + "\n");
    const reserve = terminal ? 0 : this.limits.terminalReserveBytes;
    if (
      bytes.byteLength > this.limits.maxEventBytes ||
      this.#bytes + bytes.byteLength + reserve > this.limits.maxBufferedBytes ||
      this.#accepted + bytes.byteLength + reserve > this.limits.maxResponseBytes
    ) {
      throw new OperationError("RESPONSE_LIMIT");
    }
    beforeAccept?.();
    this.#queue.push({ event, bytes });
    this.#bytes += bytes.byteLength;
    this.#accepted += bytes.byteLength;
    this.#wake?.();
    this.#wake = undefined;
  }
  close(error?: unknown): void {
    this.#closed = true;
    this.#error = error;
    this.#wake?.();
    this.#wake = undefined;
  }
  discard(): void {
    this.#queue.length = 0;
    this.#bytes = 0;
    this.close();
  }
  [Symbol.asyncIterator](): AsyncIterator<Encoded<T>, undefined, unknown> {
    if (this.#claimed) {
      throw new Error("SINGLE_CONSUMER_ONLY");
    }
    this.#claimed = true;
    return {
      next: async () => {
        while (!this.#queue.length && !this.#closed) {
          await new Promise<void>((resolve) => {
            this.#wake = resolve;
          });
        }
        const value = this.#queue.shift();
        if (value) {
          this.#bytes -= value.bytes.byteLength;
          return { done: false, value };
        }
        if (this.#error) {
          throw this.#error instanceof Error
            ? this.#error
            : new Error("EXECUTION_FAILED", { cause: this.#error });
        }
        return { done: true, value: undefined };
      },
      return: () => {
        this.#cancel();
        this.#queue.length = 0;
        this.#bytes = 0;
        this.close();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}
