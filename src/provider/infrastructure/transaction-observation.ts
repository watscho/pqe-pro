import * as z from "zod";

const duration = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const operationId = z.string().regex(/^[a-f0-9]{64}$/u);
const transactionKind = z.enum(["claim", "begin", "cancel", "finish", "reconcile", "close"]);
const transactionPhase = z.enum(["checkout", "begin", "work", "commit", "rollback", "release"]);
const transactionOutcome = z.enum(["committed", "not_started", "uncertain"]);
const contextSchema = z.strictObject({
  kind: transactionKind,
  operationId: operationId.optional(),
});
const phasesSchema = z.strictObject({
  checkout: duration.nullable(),
  begin: duration.nullable(),
  work: duration.nullable(),
  commit: duration.nullable(),
  rollback: duration.nullable(),
  release: duration.nullable(),
});
const observationSchema = contextSchema
  .extend({
    phase: transactionPhase,
    elapsedMs: duration,
    phaseElapsedMs: duration,
    phases: phasesSchema.readonly(),
    outcome: transactionOutcome.nullable(),
  })
  .readonly();

export const providerTransactionSnapshotSchema = z
  .strictObject({
    active: z.array(observationSchema).max(2).readonly(),
    recent: z.array(observationSchema).max(8).readonly(),
    maximum: observationSchema.nullable(),
    firstOverrun: z
      .strictObject({
        operationId,
        active: z.array(observationSchema).max(2).readonly(),
      })
      .readonly()
      .nullable(),
    unavailable: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .readonly();

export type ProviderTransactionContext = z.infer<typeof contextSchema>;
type Phase = z.infer<typeof transactionPhase>;
type Outcome = z.infer<typeof transactionOutcome>;
type Observation = z.infer<typeof observationSchema>;
interface State {
  readonly context: ProviderTransactionContext;
  readonly startedAt: number;
  phase: Phase;
  phaseStartedAt: number;
  readonly phases: z.infer<typeof phasesSchema>;
}

interface TransactionTrace {
  phase(value: Phase): void;
  finish(outcome: Outcome): void;
}

const unavailableTrace: TransactionTrace = Object.freeze({
  phase() {
    return;
  },
  finish() {
    return;
  },
});

/** Cached observations own no SQL, timer, promise, admission or physical lease. */
export class ProviderTransactionObservations {
  readonly #now: () => number | undefined;
  readonly #active = new Set<State>();
  readonly #recent: Observation[] = [];
  #maximum: Observation | null = null;
  #firstOverrun: z.infer<typeof providerTransactionSnapshotSchema>["firstOverrun"] = null;
  #unavailable = 0;

  constructor(now: () => number | undefined) {
    this.#now = now;
  }

  #miss(): void {
    this.#unavailable = Math.min(Number.MAX_SAFE_INTEGER, this.#unavailable + 1);
  }

  #time(): number {
    const now = this.#now();

    if (now === undefined || !Number.isFinite(now) || now < 0 || now > Number.MAX_SAFE_INTEGER) {
      throw new Error("PROVIDER_OBSERVATION_CLOCK_UNAVAILABLE");
    }

    return now;
  }

  #read(state: State, outcome: Outcome | null): Observation {
    const now = this.#time();

    return observationSchema.parse({
      ...state.context,
      phase: state.phase,
      elapsedMs: now - state.startedAt,
      phaseElapsedMs: now - state.phaseStartedAt,
      phases: { ...state.phases, [state.phase]: now - state.phaseStartedAt },
      outcome,
    });
  }

  start(raw: ProviderTransactionContext): TransactionTrace {
    try {
      const context = contextSchema.parse(raw);

      if (this.#active.size >= 2) {
        this.#miss();

        return unavailableTrace;
      }

      const now = this.#time();
      const state: State = {
        context,
        startedAt: now,
        phase: "checkout",
        phaseStartedAt: now,
        phases: {
          checkout: null,
          begin: null,
          work: null,
          commit: null,
          rollback: null,
          release: null,
        },
      };
      this.#active.add(state);

      return {
        phase: (phase) => {
          if (!this.#active.has(state)) {
            return;
          }

          try {
            const now = this.#time();
            const elapsed = duration.parse(now - state.phaseStartedAt);
            state.phases[state.phase] = elapsed;
            state.phase = transactionPhase.parse(phase);
            state.phaseStartedAt = now;
          } catch {
            this.#active.delete(state);
            this.#miss();
          }
        },
        finish: (outcome) => {
          if (!this.#active.delete(state)) {
            return;
          }

          try {
            const observation = this.#read(state, outcome);
            this.#recent.push(observation);

            if (this.#recent.length > 8) {
              this.#recent.shift();
            }

            if (this.#maximum === null || observation.elapsedMs > this.#maximum.elapsedMs) {
              this.#maximum = observation;
            }
          } catch {
            this.#miss();
          }
        },
      };
    } catch {
      this.#miss();

      return unavailableTrace;
    }
  }

  #current(): readonly Observation[] {
    const records: Observation[] = [];

    for (const state of this.#active) {
      try {
        records.push(this.#read(state, null));
      } catch {
        this.#miss();
      }
    }

    return Object.freeze(records);
  }

  captureOverrun(rawOperationId: string): void {
    if (this.#firstOverrun !== null) {
      return;
    }

    try {
      const id = operationId.parse(rawOperationId);
      this.#firstOverrun = Object.freeze({ operationId: id, active: this.#current() });
    } catch {
      this.#miss();
    }
  }

  snapshot(): z.infer<typeof providerTransactionSnapshotSchema> {
    return Object.freeze({
      active: this.#current(),
      recent: Object.freeze([...this.#recent]),
      maximum: this.#maximum,
      firstOverrun: this.#firstOverrun,
      unavailable: this.#unavailable,
    });
  }
}
