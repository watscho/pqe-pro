import type { Clock } from "../../execution/application/ports.ts";
import type { ProviderSettlementTiming } from "../domain/model.ts";

type Milestone = Exclude<keyof ProviderSettlementTiming, "version" | "origin" | "unavailable">;
type MutableTiming = {
  -readonly [Key in keyof ProviderSettlementTiming]: ProviderSettlementTiming[Key];
};

/** Fixed monotonic offsets own no SQL, timer or promise and never change provider decisions. */
export class ProviderSettlementObservation {
  readonly #clock: Clock;
  readonly #originMs: number;
  readonly #signal: AbortSignal;
  readonly #timing: MutableTiming = {
    version: 1,
    origin: "received_at",
    beginQueueEnteredMs: null,
    beginDispatchedMs: null,
    beginSettledMs: null,
    businessStartedMs: null,
    businessSettledMs: null,
    settlementQueuedMs: null,
    settlementDispatchedMs: null,
    logicalStopObservedMs: null,
    unavailable: false,
  };
  #lastObservedOffset = 0;
  #disposed = false;
  readonly #abort = () => {
    this.mark("logicalStopObservedMs");
  };

  constructor(clock: Clock, originMs: number, signal: AbortSignal) {
    this.#clock = clock;
    this.#originMs = originMs;
    this.#signal = signal;
    if (signal.aborted) {
      // An already delivered abort has no recoverable observation time.
      this.#timing.unavailable = true;
    } else {
      signal.addEventListener("abort", this.#abort, { once: true });
    }
  }

  mark(milestone: Milestone, observedAt?: number): void {
    if (this.#disposed || this.#timing[milestone] !== null) {
      return;
    }
    try {
      const now = observedAt ?? this.#clock.now();
      const offset = now - this.#originMs;
      if (
        !Number.isFinite(offset) ||
        offset < 0 ||
        offset > Number.MAX_SAFE_INTEGER ||
        offset < this.#lastObservedOffset
      ) {
        this.#timing.unavailable = true;
        return;
      }

      this.#timing[milestone] = offset;
      this.#lastObservedOffset = offset;
    } catch {
      this.#timing.unavailable = true;
    }
  }

  snapshot(): ProviderSettlementTiming {
    return Object.freeze({ ...this.#timing });
  }

  dispose(): void {
    if (this.#disposed) {
      return;
    }
    this.#disposed = true;
    this.#signal.removeEventListener("abort", this.#abort);
  }
}
