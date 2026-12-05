import type { CallContext } from "../../application/generic-contracts.ts";
import type { Clock, Lease } from "../../application/ports.ts";
import {
  AdmissionError,
  defaultPreparationCapacity,
  FairAdmission,
} from "../../application/admission.ts";
import { TaskFailure } from "../../application/task-boundary.ts";

interface SessionSlot<T> {
  value: T | undefined;
  reserved: boolean;
  creating: boolean;
}

export interface OwnedSessionSlot<T> {
  readonly value: T | undefined;
  borrow(): void;
  beginCreation(): void;
  adopt(value: T): void;
  discard(): T | undefined;
  settled(): void;
  release(): void;
}

/** Owns fixed local slots only; connection creation belongs to the intent-protected caller. */
export class PostgresSessionInventory<T> {
  #slots: SessionSlot<T>[];
  #admission: FairAdmission;
  #closed = false;

  constructor(
    capacity: number,
    maxQueued: number,
    rootReserve: number,
    clock: Clock,
    preparationCapacity: number = defaultPreparationCapacity(capacity, rootReserve),
  ) {
    this.#admission = new FairAdmission(
      capacity,
      maxQueued,
      rootReserve,
      clock,
      "root_priority",
      preparationCapacity,
    );
    this.#slots = Array.from({ length: capacity }, () => ({
      value: undefined,
      reserved: false,
      creating: false,
    }));
  }

  get active(): number {
    return this.#admission.active;
  }

  values(): readonly T[] {
    return this.#slots.flatMap((slot) => (slot.value === undefined ? [] : [slot.value]));
  }

  snapshot(): { readonly total: number; readonly idle: number; readonly queued: number } {
    return Object.freeze({
      total: this.#slots.filter((slot) => slot.value !== undefined || slot.creating).length,
      idle: this.#slots.filter((slot) => slot.value !== undefined && !slot.reserved).length,
      queued: this.#admission.queued,
    });
  }

  seed(values: readonly T[]): void {
    if (
      this.active !== 0 ||
      this.#closed ||
      this.#admission.draining ||
      values.length !== this.#slots.length ||
      new Set(values).size !== values.length ||
      this.#slots.some((slot) => slot.value !== undefined)
    ) {
      throw new Error("POSTGRES_INVENTORY_SEED_REJECTED");
    }

    for (const [index, value] of values.entries()) {
      const slot = this.#slots[index];
      if (!slot) {
        throw new Error("POSTGRES_INVENTORY_SLOT_MISSING");
      }

      slot.value = value;
    }
  }

  async reserve(context: CallContext): Promise<OwnedSessionSlot<T>> {
    let lease: Lease;
    const preparation = context.kind === "identity" || context.kind === "authorization";

    try {
      lease = await this.#admission.acquire({
        tenant: context.tenantId,
        root: context.kind !== "group" && !preparation,
        preparation,
        deadline: context.deadlineAtMs,
        signal: context.signal,
      });
    } catch (error) {
      if (
        !(error instanceof AdmissionError) ||
        (error.code !== "CANCELLED" && error.code !== "DEADLINE_EXCEEDED")
      ) {
        throw error;
      }

      const reason: unknown = context.signal.reason;
      if (error.code === "CANCELLED" && reason instanceof TaskFailure) {
        throw reason;
      }

      throw new TaskFailure(error.code);
    }

    let slot: SessionSlot<T>;
    try {
      context.throwIfExpired();
      if (this.#closed) {
        throw new Error("POSTGRES_INVENTORY_CLOSED");
      }

      const available =
        this.#slots.find((candidate) => !candidate.reserved && candidate.value !== undefined) ??
        this.#slots.find((candidate) => !candidate.reserved);
      if (!available) {
        throw new Error("POSTGRES_INVENTORY_CAPACITY_MISMATCH");
      }

      slot = available;
      slot.reserved = true;
    } catch (error) {
      lease.release();
      throw error;
    }

    let borrowed = false;
    let physicallySettled = false;
    let released = false;
    const assertBorrowed = (): void => {
      if (this.#closed || released || !borrowed || physicallySettled) {
        throw new Error("POSTGRES_INVENTORY_OWNERSHIP_REJECTED");
      }
    };

    const isClosed = () => this.#closed;
    const isDraining = () => this.#admission.draining;

    return Object.freeze({
      get value() {
        return slot.value;
      },
      borrow() {
        if (isClosed() || isDraining() || released || borrowed) {
          throw new Error("POSTGRES_RESERVATION_ALREADY_USED");
        }

        context.throwIfExpired();
        borrowed = true;
      },
      beginCreation() {
        assertBorrowed();
        if (slot.value !== undefined || slot.creating) {
          throw new Error("POSTGRES_INVENTORY_CREATION_REJECTED");
        }

        slot.creating = true;
      },
      adopt(value: T) {
        assertBorrowed();
        if (slot.value !== undefined || !slot.creating) {
          throw new Error("POSTGRES_INVENTORY_ADOPTION_REJECTED");
        }

        slot.value = value;
        slot.creating = false;
      },
      discard() {
        assertBorrowed();
        const value = slot.value;
        slot.value = undefined;
        slot.creating = false;
        return value;
      },
      settled() {
        assertBorrowed();
        physicallySettled = true;
        slot.creating = false;
      },
      release() {
        if (released || (borrowed && !physicallySettled)) {
          return;
        }

        released = true;
        slot.reserved = false;
        slot.creating = false;
        lease.release();
      },
    });
  }

  drain(): void {
    this.#admission.drain();
  }

  takeAll(): readonly T[] {
    // The source has observed its physical originals; retained tickets may still own durable debt.
    this.#closed = true;
    this.drain();
    const values = this.values();
    for (const slot of this.#slots) {
      slot.value = undefined;
      slot.creating = false;
    }

    return values;
  }
}
