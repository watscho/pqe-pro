import type { QueryConfig } from "pg";
import * as z from "zod";
import { AuthorityError } from "../../application/authority-error.ts";
import {
  assertControlDispatchOpen,
  type ControlDispatchBudget,
} from "../../application/control-dispatch-budget.ts";
import { controlWriteScope } from "./control-write-pair.ts";
import type { Clock } from "../../application/ports.ts";
import { systemClock } from "../clock.ts";
import { databaseDiagnosticNow } from "../../../shared/infrastructure/database-diagnostic.ts";
import {
  ControlWritePreparationRecorder,
  controlWritePreparationSnapshotSchema,
} from "./control-write-preparation.ts";

const maximumOwnedWrites = 64;
const coalescingDelayMs = 1;
const count = z.number().int().min(0).max(maximumOwnedWrites);

export const controlWriteDiagnosticsSchema = z
  .strictObject({
    queued: count,
    active: count,
    owned: count,
    paired: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    closed: z.boolean(),
    preparation: controlWritePreparationSnapshotSchema.optional(),
  })
  .refine((value) => value.owned === value.queued + value.active);

export interface PendingControlWrite {
  readonly commandId: string;
  readonly query: QueryConfig<unknown[]>;
  readonly scope: string;
  readonly budget: ControlDispatchBudget | undefined;
  prepare(payload: unknown): () => void;
  reject(error: unknown): void;
}

/** Owns a bounded queue only; its executor owns original SQL through physical settlement. */
export class ControlWriteCoalescer {
  readonly #execute: (writes: readonly PendingControlWrite[]) => Promise<void>;
  readonly #active = new Set<Promise<void>>();
  readonly #preparation: ControlWritePreparationRecorder;
  #pending: PendingControlWrite[] = [];
  readonly #clock: Pick<Clock, "schedule">;
  #timer: (() => void) | undefined;
  #owned = 0;
  #paired = 0;
  #closed = false;
  #closing: Promise<void> | undefined;

  constructor(
    execute: (writes: readonly PendingControlWrite[]) => Promise<void>,
    now: () => number | undefined = databaseDiagnosticNow,
    clock: Pick<Clock, "schedule"> = systemClock,
  ) {
    this.#execute = execute;
    this.#clock = clock;
    this.#preparation = new ControlWritePreparationRecorder(now);
  }

  diagnostics() {
    return Object.freeze({
      queued: this.#pending.length,
      active: this.#owned - this.#pending.length,
      owned: this.#owned,
      paired: this.#paired,
      closed: this.#closed,
      preparation: this.#preparation.snapshot(),
    });
  }

  recordPairedDispatch(): void {
    this.#paired = Math.min(Number.MAX_SAFE_INTEGER, this.#paired + 1);
  }

  observePreparation(write: PendingControlWrite, eligible: boolean): void {
    this.#preparation.observe(write, eligible ? "eligible" : "rejected");
  }

  submit<T>(
    commandId: string,
    query: QueryConfig<unknown[]>,
    interpret: (payload: unknown) => T,
    budget?: ControlDispatchBudget,
  ): Promise<T> {
    if (this.#closed) {
      return Promise.reject(new AuthorityError("not_started", "CONTROL_UNAVAILABLE"));
    }

    if (this.#owned >= maximumOwnedWrites) {
      return Promise.reject(new AuthorityError("not_started", "OVERLOADED"));
    }

    let scope: string;

    try {
      assertControlDispatchOpen(budget);
      scope = controlWriteScope(query);
    } catch (error) {
      return Promise.reject(
        error instanceof Error
          ? error
          : new AuthorityError("not_started", "CONTROL_REJECTED", { cause: error }),
      );
    }

    this.#owned++;

    return new Promise<T>((resolve, reject) => {
      const write: PendingControlWrite = {
        commandId,
        query,
        scope,
        budget,
        prepare(payload) {
          const result = interpret(payload);

          return () => resolve(result);
        },
        reject,
      };
      this.#preparation.queued(write, commandId);
      this.#pending.push(write);

      // A complete two-command batch gains nothing by waiting for the fallback timer.
      if (this.#pending.at(-2)?.scope === write.scope) {
        this.#flush();
        return;
      }

      this.#timer ??= this.#clock.schedule(() => this.#flush(), coalescingDelayMs);
    });
  }

  #flush(): void {
    this.#timer?.();
    this.#timer = undefined;
    const pending = this.#pending;
    this.#pending = [];

    while (pending.length) {
      const first = pending.shift();

      if (!first) {
        break;
      }

      const next = pending[0];
      const writes = [first];

      if (next?.scope === first.scope) {
        pending.shift();
        writes.push(next);
      }

      this.#preparation.flushed(writes);

      const execution = Promise.resolve()
        .then(async () => {
          this.#preparation.executorStarted(writes);
          await this.#execute(writes);
        })
        .catch((error: unknown) => {
          for (const write of writes) {
            write.reject(error);
          }
        })
        .finally(() => {
          this.#preparation.discard(writes);
          this.#owned -= writes.length;
          this.#active.delete(execution);
        });

      this.#active.add(execution);
    }
  }

  close(): Promise<void> {
    if (this.#closing) {
      return this.#closing;
    }

    this.#closed = true;
    this.#timer?.();
    this.#timer = undefined;
    const pending = this.#pending.splice(0);
    this.#preparation.discard(pending);
    this.#owned -= pending.length;

    for (const write of pending) {
      write.reject(new AuthorityError("not_started", "CONTROL_UNAVAILABLE"));
    }

    this.#closing = Promise.allSettled([...this.#active]).then(() => undefined);

    return this.#closing;
  }
}
