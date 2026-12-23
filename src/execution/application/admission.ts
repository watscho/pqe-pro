import type { Clock, Lease } from "./ports.ts";

export class AdmissionError extends Error {
  readonly code: "OVERLOADED" | "DEADLINE_EXCEEDED" | "CANCELLED" | "DRAINING";
  constructor(code: "OVERLOADED" | "DEADLINE_EXCEEDED" | "CANCELLED" | "DRAINING") {
    super(code);
    this.code = code;
  }
}
/** Ranked root, then preparation, then optional under `root_priority` (§10.3). */
export type AdmissionClass = "root" | "preparation" | "optional";
interface Waiting {
  readonly tenant: string;
  readonly taskClass: AdmissionClass;
  readonly deadline: number;
  readonly orderingDeadline: number;
  readonly grant: (lease: Lease) => void;
  readonly reject: (error: Error) => void;
  readonly dispose: () => void;
}
export interface AdmissionRequest {
  readonly tenant: string;
  readonly root: boolean;
  /**
   * Identity and authorization work: a required class below root with its own bound. It may use
   * capacity that optional work cannot, but never more than `preparationCapacity` leases.
   */
  readonly preparation?: boolean;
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

/** Default preparation bound: preparation alone can never occupy the root reserve. */
export function defaultPreparationCapacity(capacity: number, rootReserve: number): number {
  return Math.max(1, capacity - rootReserve);
}

function admissionClass(request: Pick<AdmissionRequest, "root" | "preparation">): AdmissionClass {
  if (request.root) {
    return "root";
  }

  return request.preparation === true ? "preparation" : "optional";
}

const classRank: readonly AdmissionClass[] = ["root", "preparation", "optional"];

/** Bounded reserved capacity, tenant round robin and deadline ordering. */
export class FairAdmission {
  #active = 0;
  #optional = 0;
  #preparation = 0;
  #queue: Waiting[] = [];
  #draining = false;
  #last: Record<AdmissionClass, string> = { root: "", preparation: "", optional: "" };
  #lastDeadline = "";
  readonly #priority: AdmissionPriority;
  private readonly clock: Clock;
  readonly rootReserve: number;
  readonly maxQueued: number;
  readonly capacity: number;
  readonly preparationCapacity: number;
  constructor(
    capacity: number,
    maxQueued: number,
    rootReserve: number,
    clock: Clock,
    priority: AdmissionPriority = "root_priority",
    preparationCapacity: number = defaultPreparationCapacity(capacity, rootReserve),
  ) {
    this.capacity = capacity;
    this.maxQueued = maxQueued;
    this.rootReserve = rootReserve;
    this.preparationCapacity = preparationCapacity;
    this.clock = clock;
    this.#priority = validateAdmissionPriority(priority);

    if (
      ![capacity, maxQueued, rootReserve, preparationCapacity].every(Number.isSafeInteger) ||
      capacity <= 0 ||
      maxQueued < 0 ||
      rootReserve < 0 ||
      rootReserve > capacity ||
      preparationCapacity < 1 ||
      preparationCapacity > capacity
    ) {
      throw new Error("INVALID_ADMISSION_LIMITS");
    }
  }
  get active() {
    return this.#active;
  }
  /** Leases currently held by the preparation class. */
  get preparationActive() {
    return this.#preparation;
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
      (request.waitForCapacity !== undefined && typeof request.waitForCapacity !== "boolean") ||
      (request.preparation !== undefined &&
        (typeof request.preparation !== "boolean" || (request.preparation && request.root)))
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
    const taskClass = admissionClass(request);
    // A queued optional task cannot use the root reserve. A queueing root can take
    // that free slot without joining a full queue or bypassing any eligible waiter.
    const reservedRoot =
      taskClass === "root" &&
      request.waitForCapacity !== false &&
      this.#priority === "root_priority" &&
      this.#queue.length === this.maxQueued &&
      !this.#queue.some((entry) => this.#canGrant(entry.taskClass));
    if ((!this.#queue.length || reservedRoot) && this.#canGrant(taskClass)) {
      return Promise.resolve(this.#lease(taskClass));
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
        taskClass,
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
  drain(reason: Error = new AdmissionError("DRAINING")): void {
    this.#draining = true;
    for (const entry of this.#queue.splice(0)) {
      entry.dispose();
      entry.reject(reason);
    }
  }
  #canGrant(taskClass: AdmissionClass): boolean {
    if (this.#active >= this.capacity) {
      return false;
    }
    if (taskClass === "preparation") {
      return this.#preparation < this.preparationCapacity;
    }

    return taskClass === "root" || this.#optional < this.capacity - this.rootReserve;
  }
  #lease(taskClass: AdmissionClass): Lease {
    this.#active++;
    if (taskClass === "optional") {
      this.#optional++;
    } else if (taskClass === "preparation") {
      this.#preparation++;
    }
    let released = false;
    return {
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.#active--;
        if (taskClass === "optional") {
          this.#optional--;
        } else if (taskClass === "preparation") {
          this.#preparation--;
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
      let taskClass: AdmissionClass | undefined;
      let candidates: Waiting[];

      if (this.#priority === "deadline_with_reserve") {
        candidates = this.#queue.filter((entry) => this.#canGrant(entry.taskClass));
      } else {
        // The highest waiting class that its own bound admits; a bounded class never blocks lower ones.
        taskClass = classRank.find(
          (rank) => this.#canGrant(rank) && this.#queue.some((entry) => entry.taskClass === rank),
        );
        if (taskClass === undefined) {
          return;
        }

        candidates = this.#queue.filter((entry) => entry.taskClass === taskClass);
      }

      const tenants = [...new Set(candidates.map((entry) => entry.tenant))];
      const last = taskClass === undefined ? this.#lastDeadline : this.#last[taskClass];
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

      if (taskClass === undefined) {
        this.#lastDeadline = tenant;
      } else {
        this.#last[taskClass] = tenant;
      }
      next.grant(this.#lease(next.taskClass));
    }
  }
}

export interface MemoryReservation extends Lease {
  readonly bytes: number;
  transfer(bytes: number): boolean;
}
export class MemoryBudget {
  #used = 0;
  #peak = 0;
  #reserveRejections = 0;
  #transferRejections = 0;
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
  /** Engine-lifetime logical charges and refused operations. Reading never resets counters. */
  snapshot() {
    return Object.freeze({
      capacityBytes: this.capacity,
      usedBytes: this.#used,
      peakBytes: this.#peak,
      reserveRejections: this.#reserveRejections,
      transferRejections: this.#transferRejections,
    });
  }
  reserve(bytes: number): MemoryReservation | undefined {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) {
      throw new Error("INVALID_MEMORY_RESERVATION");
    }
    if (this.#used + bytes > this.capacity) {
      this.#reserveRejections = Math.min(Number.MAX_SAFE_INTEGER, this.#reserveRejections + 1);
      return undefined;
    }
    this.#used += bytes;
    this.#peak = Math.max(this.#peak, this.#used);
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
          this.#transferRejections = Math.min(
            Number.MAX_SAFE_INTEGER,
            this.#transferRejections + 1,
          );
          return false;
        }
        this.#used += next - owned;
        this.#peak = Math.max(this.#peak, this.#used);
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
