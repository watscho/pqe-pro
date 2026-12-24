import * as z from "zod";

const milliseconds = z.number().nonnegative().max(Number.MAX_SAFE_INTEGER);
const counter = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);

export const controlWritePreparationSchema = z
  .strictObject({
    commandId: z.uuid(),
    admission: z.enum(["eligible", "rejected"]),
    batchMs: milliseconds,
    microtaskMs: milliseconds,
    checkoutMs: milliseconds,
    totalMs: milliseconds,
  })
  .refine(
    (value) =>
      Math.abs(value.totalMs - value.batchMs - value.microtaskMs - value.checkoutMs) <= 0.001,
    "Preparation durations do not sum to total",
  );
export type ControlWritePreparation = Readonly<z.infer<typeof controlWritePreparationSchema>>;

export const controlWritePreparationSnapshotSchema = z
  .strictObject({
    observed: counter,
    unobserved: counter,
    firstSlow: controlWritePreparationSchema.nullable(),
    maximum: controlWritePreparationSchema.nullable(),
  })
  .refine(
    (value) =>
      (value.observed === 0) === (value.maximum === null) &&
      (value.firstSlow === null ||
        (value.firstSlow.totalMs >= 50 &&
          value.maximum !== null &&
          value.maximum.totalMs >= value.firstSlow.totalMs)),
    "Preparation retention does not match observed counters",
  );

interface PreparationTiming {
  readonly commandId: string;
  readonly queuedAtMs: number;
  flushedAtMs?: number;
  executorAtMs?: number;
}

/** Private timing facts never change admission, SQL dispatch, or ownership. */
export class ControlWritePreparationRecorder {
  readonly #now: () => number | undefined;
  readonly #timings = new WeakMap<object, PreparationTiming>();
  #observed = 0;
  #unobserved = 0;
  #firstSlow: ControlWritePreparation | null = null;
  #maximum: ControlWritePreparation | null = null;

  constructor(now: () => number | undefined) {
    this.#now = now;
  }

  queued(owner: object, commandId: string): void {
    const queuedAtMs = this.#time();

    if (queuedAtMs === undefined) {
      this.#missed();
      return;
    }

    this.#timings.set(owner, { commandId, queuedAtMs });
  }

  flushed(owners: readonly object[]): void {
    this.#stamp(owners, "flushedAtMs");
  }

  executorStarted(owners: readonly object[]): void {
    this.#stamp(owners, "executorAtMs");
  }

  observe(owner: object, admission: ControlWritePreparation["admission"]): void {
    const timing = this.#timings.get(owner);
    this.#timings.delete(owner);

    if (!timing) {
      return;
    }

    const now = this.#time();

    if (
      now === undefined ||
      timing.flushedAtMs === undefined ||
      timing.executorAtMs === undefined
    ) {
      this.#missed();
      return;
    }

    if (
      timing.queuedAtMs > timing.flushedAtMs ||
      timing.flushedAtMs > timing.executorAtMs ||
      timing.executorAtMs > now
    ) {
      this.#missed();
      return;
    }

    const totalMs = now - timing.queuedAtMs;
    const retainFirstSlow = this.#firstSlow === null && totalMs >= 50;
    const retainMaximum = this.#maximum === null || totalMs > this.#maximum.totalMs;

    if (!retainFirstSlow && !retainMaximum) {
      this.#observed = Math.min(Number.MAX_SAFE_INTEGER, this.#observed + 1);
      return;
    }

    // Validate retained records only; ordinary grants add no schema allocation to the hot path.
    const parsed = controlWritePreparationSchema.safeParse({
      commandId: timing.commandId,
      admission,
      batchMs: timing.flushedAtMs - timing.queuedAtMs,
      microtaskMs: timing.executorAtMs - timing.flushedAtMs,
      checkoutMs: now - timing.executorAtMs,
      totalMs,
    });

    if (!parsed.success) {
      this.#missed();
      return;
    }

    const record = Object.freeze(parsed.data);
    this.#observed = Math.min(Number.MAX_SAFE_INTEGER, this.#observed + 1);

    if (retainFirstSlow) {
      this.#firstSlow = record;
    }

    if (retainMaximum) {
      this.#maximum = record;
    }
  }

  discard(owners: readonly object[]): void {
    for (const owner of owners) {
      if (this.#timings.delete(owner)) {
        this.#missed();
      }
    }
  }

  snapshot() {
    return Object.freeze({
      observed: this.#observed,
      unobserved: this.#unobserved,
      firstSlow: this.#firstSlow,
      maximum: this.#maximum,
    });
  }

  #time(): number | undefined {
    try {
      const value = this.#now();

      if (
        typeof value === "number" &&
        Number.isFinite(value) &&
        value >= 0 &&
        value <= Number.MAX_SAFE_INTEGER
      ) {
        return value;
      }
    } catch {
      /* A diagnostic clock cannot replace the command's result or cleanup. */
    }

    return undefined;
  }

  #stamp(owners: readonly object[], phase: "flushedAtMs" | "executorAtMs"): void {
    const now = this.#time();

    for (const owner of owners) {
      const timing = this.#timings.get(owner);

      if (!timing) {
        continue;
      }

      if (now === undefined) {
        this.#timings.delete(owner);
        this.#missed();
        continue;
      }

      timing[phase] = now;
    }
  }

  #missed(): void {
    this.#unobserved = Math.min(Number.MAX_SAFE_INTEGER, this.#unobserved + 1);
  }
}
