import {
  eventSchema,
  summarize,
  validateBatch,
  type Cell,
  type Complete,
  type Initial,
  type QueryEvent,
} from "./catalog.ts";

export class ProtocolError extends Error {
  override readonly name = "ProtocolError";
}
export interface QuerySnapshot {
  readonly phase: "connecting" | "streaming" | "complete";
  readonly initial: Initial | null;
  readonly cells: ReadonlyMap<string, Cell>;
  readonly completion: Complete | null;
}

/** Validates the complete event before changing any previously accepted state. */
export class ProtocolReducer {
  #expectedDelivery: boolean;
  #headerId: string;
  #nextSeq = 0;
  #patched = false;
  #state: QuerySnapshot = {
    phase: "connecting",
    initial: null,
    cells: new Map(),
    completion: null,
  };
  constructor(expectedDelivery: boolean, headerId: string) {
    this.#expectedDelivery = expectedDelivery;
    this.#headerId = headerId;
  }
  get snapshot(): QuerySnapshot {
    return this.#state;
  }

  accept(raw: unknown): QueryEvent {
    const parsed = eventSchema.safeParse(raw);
    if (!parsed.success) {
      throw new ProtocolError("INVALID_EVENT");
    }
    const event = parsed.data;
    if (
      this.#state.phase === "complete" ||
      event.requestId !== this.#headerId ||
      event.seq !== this.#nextSeq
    ) {
      throw new ProtocolError("INVALID_SEQUENCE");
    }
    if (event.type === "initial") {
      if (this.#state.phase !== "connecting" || event.seq !== 0) {
        throw new ProtocolError("DUPLICATE_INITIAL");
      }
      const expected = this.#expectedDelivery && event.page.items.length > 0;
      if (event.pendingGroups.length !== (expected ? 1 : 0)) {
        throw new ProtocolError("UNEXPECTED_GROUPS");
      }
      this.#state = { phase: "streaming", initial: event, cells: new Map(), completion: null };
    } else {
      const initial = this.#state.initial;
      if (!initial) {
        throw new ProtocolError("MISSING_INITIAL");
      }
      const ids = initial.page.items.map((item) => item.id);
      const requested = initial.pendingGroups.length > 0;
      if (event.type === "patch") {
        if (!requested || this.#patched) {
          throw new ProtocolError("DUPLICATE_OR_UNREQUESTED_PATCH");
        }
        let batch;
        try {
          batch = validateBatch(event.items, ids);
        } catch {
          throw new ProtocolError("INVALID_ID_SET");
        }
        this.#state = {
          ...this.#state,
          cells: new Map(batch.map((item) => [item.id, item.result])),
        };
        this.#patched = true;
      } else {
        const needsResolution = requested && !this.#patched;
        if (event.pendingResolution.length !== (needsResolution ? 1 : 0)) {
          throw new ProtocolError("INVALID_PENDING_RESOLUTION");
        }
        const cells = new Map(this.#state.cells);
        const resolution = event.pendingResolution[0];
        if (resolution) {
          for (const id of ids) {
            cells.set(id, resolution.result);
          }
        }
        const expected = summarize(ids.length, requested, [...cells.values()]);
        if (
          Object.keys(expected).some(
            (key) =>
              expected[key as keyof typeof expected] !==
              event.summary[key as keyof typeof expected],
          )
        ) {
          throw new ProtocolError("INVALID_SUMMARY");
        }
        if (
          event.status === "failed" &&
          resolution &&
          (resolution.result.status !== "error" || resolution.result.code !== "INTERNAL_ERROR")
        ) {
          throw new ProtocolError("INVALID_FAILURE");
        }
        this.#state = { ...this.#state, phase: "complete", cells, completion: event };
      }
    }
    this.#nextSeq++;
    return event;
  }

  end(): void {
    if (this.#state.phase !== "complete") {
      throw new ProtocolError("MISSING_COMPLETE");
    }
  }
}
