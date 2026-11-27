import type { Budgets, Counter, Gate, Lease, Metrics } from "../application/ports.ts";

export { systemClock } from "./clock.ts";

export class BoundedGate implements Gate {
  readonly capacity: number;
  #active = 0;
  constructor(capacity: number) {
    if (!Number.isSafeInteger(capacity) || capacity <= 0) {
      throw new Error("INVALID_CAPACITY");
    }
    this.capacity = capacity;
  }
  get active(): number {
    return this.#active;
  }
  tryAcquire(): Lease | undefined {
    if (this.#active >= this.capacity) {
      return undefined;
    }
    this.#active++;
    let released = false;
    return {
      release: () => {
        if (!released) {
          released = true;
          this.#active--;
        }
      },
    };
  }
}

export class LocalMetrics implements Metrics {
  #counters: Record<Counter, number> = {
    httpRequests: 0,
    preparationCalls: 0,
    rootCalls: 0,
    deliveryCalls: 0,
    unknownRemoteOutcomes: 0,
    rejectedPreparations: 0,
    rejectedExecutions: 0,
    lateResults: 0,
  };
  increment(name: Counter, amount = 1): void {
    this.#counters[name] += amount;
  }
  snapshot(): Readonly<Record<Counter, number>> {
    return { ...this.#counters };
  }
}

export function createBudgets(preparations = 32, executions = 128, catalogCapacity = 20): Budgets {
  return {
    preparations: new BoundedGate(preparations),
    executions: new BoundedGate(executions),
    catalog: new BoundedGate(catalogCapacity),
    delivery: new BoundedGate(16),
    quarantine: new BoundedGate(4),
  };
}
