import type { Clock, Lease } from "./ports.ts";

export class AdmissionError extends Error {
  readonly code: "OVERLOADED" | "DEADLINE_EXCEEDED" | "CANCELLED" | "DRAINING";
  constructor(code: "OVERLOADED" | "DEADLINE_EXCEEDED" | "CANCELLED" | "DRAINING") {
    super(code);
    this.code = code;
  }
}
interface Waiting {
  readonly tenant: string;
  readonly root: boolean;
  readonly deadline: number;
  readonly orderingDeadline: number;
  readonly grant: (lease: Lease) => void;
  readonly reject: (error: Error) => void;
  readonly dispose: () => void;
}
export interface AdmissionRequest {
  readonly tenant: string;
  readonly root: boolean;
  readonly deadline: number;
  /** Transport urgency may differ from this queue's shorter hard expiry; it never extends it. */
  readonly orderingDeadline?: number;
  /** A false value refuses saturation without entering the bounded queue or bypassing its order. */
  readonly waitForCapacity?: boolean;
  readonly signal: AbortSignal;
}

export type AdmissionPriority = "root_priority" | "deadline_with_reserve";

function validateAdmissionPriority(value: unknown): AdmissionPriority {
  if (value === "root_priority" || value === "deadline_with_reserve") {
    return value;
  }

  throw new Error("INVALID_ADMISSION_PRIORITY");
}

/** Bounded reserved capacity, tenant round robin and deadline ordering. */
export class FairAdmission {
  #active = 0;
  #optional = 0;
  #queue: Waiting[] = [];
  #draining = false;
  #lastRoot = "";
  #lastOptional = "";
  #lastDeadline = "";
  readonly #priority: AdmissionPriority;
  private readonly clock: Clock;
  readonly rootReserve: number;
  readonly maxQueued: number;
  readonly capacity: number;
  constructor(
    capacity: number,
    maxQueued: number,
    rootReserve: number,
    clock: Clock,
    priority: AdmissionPriority = "root_priority",
  ) {
    this.capacity = capacity;
    this.maxQueued = maxQueued;
    this.rootReserve = rootReserve;
    this.clock = clock;
    this.#priority = validateAdmissionPriority(priority);

    if (
      ![capacity, maxQueued, rootReserve].every(Number.isSafeInteger) ||
      capacity <= 0 ||
      maxQueued < 0 ||
      rootReserve < 0 ||
      rootReserve > capacity
    ) {
      throw new Error("INVALID_ADMISSION_LIMITS");
    }
  }
  get active() {
    return this.#active;
  }
  get queued() {
    return this.#queue.length;
  }
  get draining() {
    return this.#draining;
  }
  acquire(request: AdmissionRequest): Promise<Lease> {
    if (
      !request.tenant ||
      request.tenant.length > 128 ||
      !Number.isFinite(request.deadline) ||
      (request.orderingDeadline !== undefined && !Number.isFinite(request.orderingDeadline)) ||
      (request.waitForCapacity !== undefined && typeof request.waitForCapacity !== "boolean")
    ) {
      return Promise.reject(new Error("INVALID_ADMISSION_REQUEST"));
    }
    if (this.#draining) {
      return Promise.reject(new AdmissionError("DRAINING"));
    }
    if (request.signal.aborted) {
      return Promise.reject(new AdmissionError("CANCELLED"));
    }
    if (this.clock.now() >= request.deadline) {
      return Promise.reject(new AdmissionError("DEADLINE_EXCEEDED"));
    }
    if (!this.#queue.length && this.#canGrant(request.root)) {
      return Promise.resolve(this.#lease(request.root));
    }
    if (request.waitForCapacity === false || this.#queue.length >= this.maxQueued) {
      return Promise.reject(new AdmissionError("OVERLOADED"));
    }
    return new Promise<Lease>((resolve, reject) => {
      const remove = (code: "DEADLINE_EXCEEDED" | "CANCELLED") => {
        const index = this.#queue.indexOf(waiting);
        if (index >= 0) {
          this.#queue.splice(index, 1);
          waiting.dispose();
          reject(new AdmissionError(code));
          this.#pump();
        }
      };
      const abort = () => remove("CANCELLED");
      const stop = this.clock.schedule(
        () => remove("DEADLINE_EXCEEDED"),
        request.deadline - this.clock.now(),
      );
      const waiting: Waiting = {
        tenant: request.tenant,
        root: request.root,
        deadline: request.deadline,
        orderingDeadline: request.orderingDeadline ?? request.deadline,
        grant: resolve,
        reject,
        dispose: () => {
          stop();
          request.signal.removeEventListener("abort", abort);
        },
      };
      request.signal.addEventListener("abort", abort, { once: true });
      this.#queue.push(waiting);
      this.#pump();
    });
  }
  drain(): void {
    this.#draining = true;
    for (const entry of this.#queue.splice(0)) {
      entry.dispose();
      entry.reject(new AdmissionError("DRAINING"));
    }
  }
  #canGrant(root: boolean): boolean {
    return (
      this.#active < this.capacity && (root || this.#optional < this.capacity - this.rootReserve)
    );
  }
  #lease(root: boolean): Lease {
    this.#active++;
    if (!root) {
      this.#optional++;
    }
    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.#active--;
        if (!root) {
          this.#optional--;
        }
        this.#pump();
      },
    };
  }
  #pump(): void {
    for (const entry of [...this.#queue]) {
      if (this.clock.now() >= entry.deadline) {
        this.#queue.splice(this.#queue.indexOf(entry), 1);
        entry.dispose();
        entry.reject(new AdmissionError("DEADLINE_EXCEEDED"));
      }
    }
    while (this.#active < this.capacity) {
      let root: boolean | undefined;
      let candidates: Waiting[];

      if (this.#priority === "deadline_with_reserve") {
        candidates = this.#queue.filter((entry) => this.#canGrant(entry.root));
      } else {
        root = this.#queue.some((entry) => entry.root);
        if (!this.#canGrant(root)) {
          return;
        }

        candidates = this.#queue.filter((entry) => entry.root === root);
      }

      const tenants = [...new Set(candidates.map((entry) => entry.tenant))];
      let last = this.#lastDeadline;

      if (root === true) {
        last = this.#lastRoot;
      } else if (root === false) {
        last = this.#lastOptional;
      }

      const tenant = tenants[(tenants.indexOf(last) + 1) % tenants.length];
      if (tenant === undefined) {
        return;
      }
      const next = candidates
        .filter((entry) => entry.tenant === tenant)
        .sort((a, b) => a.orderingDeadline - b.orderingDeadline)[0];
      if (!next) {
        return;
      }
      this.#queue.splice(this.#queue.indexOf(next), 1);
      next.dispose();
      if (this.clock.now() >= next.deadline) {
        next.reject(new AdmissionError("DEADLINE_EXCEEDED"));
        continue;
      }

      if (root === undefined) {
        this.#lastDeadline = tenant;
      } else if (root) {
        this.#lastRoot = tenant;
      } else {
        this.#lastOptional = tenant;
      }
      next.grant(this.#lease(next.root));
    }
  }
}

export interface MemoryReservation extends Lease {
  readonly bytes: number;
  transfer(bytes: number): boolean;
}
export class MemoryBudget {
  #used = 0;
  readonly capacity: number;
  constructor(capacity: number) {
    this.capacity = capacity;
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new Error("INVALID_MEMORY_BUDGET");
    }
  }
  get used() {
    return this.#used;
  }
  reserve(bytes: number): MemoryReservation | undefined {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new Error("INVALID_MEMORY_RESERVATION");
    }
    if (this.#used + bytes > this.capacity) {
      return undefined;
    }
    this.#used += bytes;
    let owned = bytes;
    let released = false;
    return {
      get bytes() {
        return owned;
      },
      transfer: (next) => {
        if (released || !Number.isSafeInteger(next) || next <= 0) {
          throw new Error("INVALID_MEMORY_TRANSFER");
        }
        if (this.#used - owned + next > this.capacity) {
          return false;
        }
        this.#used += next - owned;
        owned = next;
        return true;
      },
      release: () => {
        if (!released) {
          released = true;
          this.#used -= owned;
          owned = 0;
        }
      },
    };
  }
}
