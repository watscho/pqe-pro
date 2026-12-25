import type { ExecutionPolicy } from "../domain/query-model.ts";

export interface GroupSchedule {
  /** The start order. No group overtakes the one before it. */
  readonly order: readonly string[];
  readonly policy: Readonly<Pick<ExecutionPolicy, "maxConcurrentGroups" | "extraGroups">>;
  /**
   * Whether an extra group could start now without waiting for anything. The groups in `uncalled`
   * run already and will still ask their sources for a place.
   */
  hasRoom(name: string, uncalled: ReadonlySet<string>): boolean;
  stopped(): boolean;
  /** Runs one group and reports `called` as soon as its source has been asked. */
  run(name: string, called: () => void): Promise<void>;
}

/**
 * Starts the groups of one request. `maxConcurrentGroups` of them may always run, `extraGroups` more
 * only while there is room, so no group starts later than it would without the extra ones.
 */
export class GroupScheduler {
  #next = 0;
  #failed = false;
  readonly #running = new Set<string>();
  readonly #uncalled = new Set<string>();
  #finish: () => void = () => undefined;
  #fail: (error: unknown) => void = () => undefined;
  private readonly schedule: GroupSchedule;
  constructor(schedule: GroupSchedule) {
    this.schedule = schedule;
  }
  /** Resolves when every group that has started is finished; the first failure ends the wait. */
  start(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#finish = resolve;
      this.#fail = reject;
      this.check();
    });
  }
  /** Starts what may start now. The owner calls it when there may be more room. */
  check(): void {
    for (;;) {
      const name = this.schedule.order[this.#next];
      if (name === undefined || !this.#mayStart(name)) {
        break;
      }
      this.#next++;
      this.#run(name);
    }
    if (this.#running.size === 0) {
      this.#finish();
    }
  }
  #mayStart(name: string): boolean {
    const { policy } = this.schedule;
    const extra = this.#running.size - policy.maxConcurrentGroups;
    if (this.#failed || this.schedule.stopped()) {
      return false;
    }
    return (
      extra < 0 ||
      (extra < (policy.extraGroups ?? 0) && this.schedule.hasRoom(name, this.#uncalled))
    );
  }
  #run(name: string): void {
    this.#running.add(name);
    this.#uncalled.add(name);
    const called = () => {
      this.#uncalled.delete(name);
    };
    this.schedule.run(name, called).then(
      () => {
        called();
        this.#running.delete(name);
        this.check();
      },
      (error: unknown) => {
        this.#failed = true;
        this.#fail(error);
      },
    );
  }
}
