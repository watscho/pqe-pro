import { AdmissionError, FairAdmission } from "../../execution/application/admission.ts";
import type { Clock, Lease } from "../../execution/application/ports.ts";
import { ProviderStoreError } from "./store-error.ts";

/** The durable owner row already serializes mutations; queue before taking a physical connection. */
export class ProviderMetadataAdmission {
  readonly #clock: Clock;
  readonly #gate: FairAdmission;

  constructor(clock: Clock) {
    this.#clock = clock;
    this.#gate = new FairAdmission(1, 64, 0, clock);
  }

  snapshot() {
    return Object.freeze({ active: this.#gate.active, queued: this.#gate.queued });
  }

  async run<T>(
    deadline: number,
    priority: "dispatch" | "settlement",
    action: () => Promise<T>,
  ): Promise<T> {
    let lease: Lease;

    try {
      lease = await this.#gate.acquire({
        tenant: "provider-metadata",
        root: priority === "settlement",
        deadline,
        signal: new AbortController().signal,
      });
    } catch (error) {
      if (error instanceof AdmissionError) {
        throw new ProviderStoreError("not_started", { cause: error });
      }

      throw error;
    }

    try {
      if (this.#clock.now() >= deadline) {
        throw new ProviderStoreError("not_started");
      }

      return await action();
    } finally {
      // An elapsed logical deadline never releases the original store transaction.
      lease.release();
    }
  }

  drain(): void {
    this.#gate.drain();
  }
}
