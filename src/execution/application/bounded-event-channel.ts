import type { QueryLimits } from "../domain/query-model.ts";
import type { Clock, Lease } from "./ports.ts";
import { TaskFailure, errorOf } from "./task-boundary.ts";
export interface Encoded<T> {
  readonly event: T;
  readonly bytes: Uint8Array<ArrayBuffer>;
}
export interface EventEncoder<T> {
  encode(event: T): Uint8Array<ArrayBuffer>;
}
export interface EventReservation extends Lease {
  readonly bytes: number;
}
interface Waiting {
  readonly bytes: number;
  readonly deadline: number;
  readonly signal: AbortSignal;
  grant(value: EventReservation): void;
  reject(error: Error): void;
  dispose(): void;
}
/** Event memory is granted before optional I/O. Framing is supplied by a presentation adapter. */
export class BoundedEventChannel<T> implements AsyncIterable<Encoded<T>, undefined, unknown> {
  #queue: Encoded<T>[] = [];
  #bytes = 0;
  #accepted = 0;
  #reserved = 0;
  #reservations = new Set<EventReservation>();
  #waiting: Waiting[] = [];
  #closed = false;
  #error: unknown;
  #wake: (() => void) | undefined;
  #taken: (() => void) | undefined;
  #claimed = false;
  #limits: Readonly<QueryLimits>;
  #encoder: EventEncoder<T>;
  #clock: Clock;
  #cancel: () => void;
  constructor(
    encoder: EventEncoder<T>,
    clock: Clock,
    limits: Readonly<QueryLimits>,
    cancel: () => void,
  ) {
    this.#encoder = encoder;
    this.#clock = clock;
    this.#limits = limits;
    this.#cancel = cancel;
  }
  configure(limits: Readonly<QueryLimits>): void {
    if (this.#accepted || this.#reserved || this.#closed) {
      throw new Error("CHANNEL_ALREADY_STARTED");
    }
    this.#limits = limits;
  }
  #fits(bytes: number) {
    return (
      this.#bytes + this.#reserved + bytes + this.#limits.terminalReserveBytes <=
        this.#limits.maxBufferedBytes &&
      this.#accepted + this.#reserved + bytes + this.#limits.terminalReserveBytes <=
        this.#limits.maxResponseBytes
    );
  }
  #lease(bytes: number): EventReservation {
    let released = false;
    const lease = Object.freeze({
      bytes,
      release: () => {
        if (!released) {
          released = true;
          this.#reserved -= bytes;
          this.#reservations.delete(lease);
          this.#pump();
        }
      },
    });
    this.#reserved += bytes;
    this.#reservations.add(lease);
    return lease;
  }
  /** Whether `reserve` would grant these bytes at once. */
  hasRoom(bytes: number): boolean {
    return !this.#closed && !this.#waiting.length && this.#fits(bytes);
  }
  /** Calls the owner back whenever the consumer has taken an event, because more may fit then. */
  onTaken(listener: () => void): void {
    this.#taken = listener;
  }
  reserve(bytes: number, deadline: number, signal: AbortSignal): Promise<EventReservation> {
    if (this.#closed) {
      return Promise.reject(new TaskFailure("CHANNEL_CLOSED"));
    }
    if (!Number.isSafeInteger(bytes) || bytes <= 0 || bytes > this.#limits.maxEventBytes) {
      return Promise.reject(new TaskFailure("RESPONSE_LIMIT"));
    }
    if (signal.aborted) {
      return Promise.reject(errorOf(signal));
    }
    if (this.#clock.now() >= deadline) {
      return Promise.reject(new TaskFailure("GROUP_TIMEOUT"));
    }
    if (this.hasRoom(bytes)) {
      return Promise.resolve(this.#lease(bytes));
    }
    if (this.#waiting.length >= 4) {
      return Promise.reject(new TaskFailure("RESPONSE_LIMIT"));
    }
    return new Promise((grant, reject) => {
      const expire = () => {
        const index = this.#waiting.indexOf(waiting);
        if (index >= 0) {
          this.#waiting.splice(index, 1);
          waiting.dispose();
          reject(signal.aborted ? errorOf(signal) : new TaskFailure("GROUP_TIMEOUT"));
          this.#pump();
        }
      };
      const stop = this.#clock.schedule(expire, Math.max(0, deadline - this.#clock.now()));
      const waiting: Waiting = {
        bytes,
        deadline,
        signal,
        grant,
        reject,
        dispose: () => {
          stop();
          signal.removeEventListener("abort", expire);
        },
      };
      this.#waiting.push(waiting);
      signal.addEventListener("abort", expire, { once: true });
      if (signal.aborted) {
        expire();
      }
    });
  }
  #pump(): void {
    while (this.#waiting.length) {
      const first = this.#waiting[0];
      if (!first) {
        return;
      }
      if (this.#closed || first.signal.aborted || this.#clock.now() >= first.deadline) {
        this.#waiting.shift();
        first.dispose();
        first.reject(new TaskFailure(this.#closed ? "CHANNEL_CLOSED" : "GROUP_TIMEOUT"));
      } else if (this.#fits(first.bytes)) {
        this.#waiting.shift();
        first.dispose();
        first.grant(this.#lease(first.bytes));
      } else {
        return;
      }
    }
  }
  publish(
    event: T,
    terminal: boolean,
    beforeAccept?: () => void,
    reservation?: EventReservation,
  ): void {
    if (this.#closed) {
      throw new TaskFailure("CHANNEL_CLOSED");
    }
    const bytes = this.#encoder.encode(event);
    const claimed = reservation?.bytes ?? 0;
    if (reservation && (!this.#reservations.has(reservation) || bytes.byteLength > claimed)) {
      throw new TaskFailure("RESPONSE_LIMIT");
    }
    const reserve = terminal ? 0 : this.#limits.terminalReserveBytes;
    if (
      bytes.byteLength > this.#limits.maxEventBytes ||
      this.#bytes + this.#reserved - claimed + bytes.byteLength + reserve >
        this.#limits.maxBufferedBytes ||
      this.#accepted + this.#reserved - claimed + bytes.byteLength + reserve >
        this.#limits.maxResponseBytes
    ) {
      throw new TaskFailure("RESPONSE_LIMIT");
    }
    beforeAccept?.();
    // Commit the queue transfer before waking another reservation waiter.
    this.#queue.push({ event, bytes });
    this.#bytes += bytes.byteLength;
    this.#accepted += bytes.byteLength;
    reservation?.release();
    this.#wake?.();
    this.#wake = undefined;
  }
  close(error?: unknown): void {
    this.#closed = true;
    this.#error = error;
    this.#pump();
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
          this.#pump();
          this.#taken?.();
          return { done: false, value };
        }
        if (this.#error) {
          throw this.#error instanceof Error ? this.#error : new Error("EXECUTION_FAILED");
        }
        return { done: true, value: undefined };
      },
      return: () => {
        this.#cancel();
        this.discard();
        return Promise.resolve({ done: true, value: undefined });
      },
    };
  }
}
