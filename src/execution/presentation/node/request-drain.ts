import type { ServerResponse } from "node:http";
import type { Server } from "node:https";
import type { GenericQueryEngine } from "../../application/generic-engine.ts";

export interface DrainRecord {
  readonly phase: "started" | "grace_expired" | "hard_cutoff" | "released" | "quarantined";
  readonly handlers: number;
  readonly owned: number;
  readonly hardCutoff: boolean;
}
export interface DrainOptions {
  /** How long running requests may finish on their own. */
  readonly drainMs: number;
  /** When the remaining responses are cut; after `drainMs`, at most 10,000. */
  readonly hardCutoffMs: number;
  readonly onDrain?: (record: DrainRecord) => void;
}

/** Owns the requests in progress: lets them finish, then cancels them, then cuts their responses. */
export class RequestDrain {
  readonly #engine: GenericQueryEngine;
  readonly #options: DrainOptions;
  readonly #handlers = new Map<Promise<void>, ServerResponse>();
  #draining = false;
  #closing: Promise<void> | undefined;
  #hardCutoff = false;
  constructor(engine: GenericQueryEngine, options: DrainOptions) {
    if (
      !Number.isSafeInteger(options.drainMs) ||
      !Number.isSafeInteger(options.hardCutoffMs) ||
      options.drainMs < 0 ||
      options.hardCutoffMs <= options.drainMs ||
      options.hardCutoffMs > 10000
    ) {
      throw new Error("INVALID_DRAIN_POLICY");
    }
    this.#engine = engine;
    this.#options = options;
  }
  get draining(): boolean {
    return this.#draining;
  }
  snapshot() {
    return Object.freeze({
      handlers: this.#handlers.size,
      draining: this.#draining,
      hardCutoff: this.#hardCutoff,
    });
  }
  own(handler: Promise<void>, response: ServerResponse): void {
    this.#handlers.set(handler, response);
    void handler.then(
      () => {
        this.#handlers.delete(handler);
      },
      () => {
        this.#handlers.delete(handler);
        response.destroy();
      },
    );
  }
  #record(phase: DrainRecord["phase"]): void {
    try {
      this.#options.onDrain?.(
        Object.freeze({
          phase,
          handlers: this.#handlers.size,
          owned: this.#engine.owned,
          hardCutoff: this.#hardCutoff,
        }),
      );
    } catch {
      /* An observer cannot acknowledge or release shutdown ownership. */
    }
  }
  /** Resolves once every request has released its ownership; also closes `listener` when given. */
  close(listener?: Server): Promise<void> {
    return (this.#closing ??= (async () => {
      this.#draining = true;
      this.#engine.drain(false);
      this.#record("started");
      const closed = listener ? closeListener(listener) : Promise.resolve();
      const clock = this.#engine.options.clock;
      const cutoff = clock.schedule(() => {
        this.#engine.drain();
        this.#record("grace_expired");
      }, this.#options.drainMs);
      const hard = clock.schedule(() => {
        this.#hardCutoff = true;
        this.#engine.drain();
        listener?.closeAllConnections();
        for (const response of this.#handlers.values()) {
          response.destroy();
        }
        this.#record("hard_cutoff");
      }, this.#options.hardCutoffMs);
      try {
        await closed;
        await Promise.all(this.#handlers.keys());
        if (this.#engine.owned) {
          this.#record("quarantined");
          throw new Error("DRAIN_OWNERSHIP_UNCONFIRMED");
        }
        this.#record("released");
      } finally {
        cutoff();
        hard();
      }
    })());
  }
}

function closeListener(listener: Server): Promise<void> {
  const closed = new Promise<void>((resolve, reject) =>
    listener.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    }),
  );
  listener.closeIdleConnections();
  return closed;
}
