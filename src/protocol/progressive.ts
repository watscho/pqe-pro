import * as z from "zod";
import {
  exactIds,
  failureSchema,
  freezePlain,
  parseCell,
  plainBytes,
  rawBatchSchema,
  rawPageSchema,
  snapshot,
  type Entity,
  type LoaderResult,
  type Page,
  type Schema,
} from "../execution/domain/query-model.ts";
import type { PublicContract, Schemas } from "../execution/application/generic-contracts.ts";
import {
  publicEnvelopeStructure,
  publicValueStructure,
} from "../execution/domain/json-structure.ts";

const meta = {
  protocolVersion: z.literal(1),
  requestId: z.string().min(1).max(64),
  seq: z.number().int().min(0).max(5),
};
export const summarySchema = z.strictObject({
  entities: z.number().int().min(0).max(50),
  requestedCells: z.number().int().min(0).max(200),
  ready: z.number().int().min(0).max(200),
  unavailable: z.number().int().min(0).max(200),
  error: z.number().int().min(0).max(200),
  skipped: z.number().int().min(0).max(200),
});
export type Summary = z.infer<typeof summarySchema>;
const initialEnvelope = z.strictObject({
  ...meta,
  type: z.literal("initial"),
  query: z.string(),
  page: rawPageSchema,
  pendingGroups: z.array(z.string()).max(4),
});
const patchEnvelope = z.strictObject({
  ...meta,
  type: z.literal("patch"),
  group: z.string(),
  items: rawBatchSchema,
});
export const completeSchema = z.strictObject({
  ...meta,
  type: z.literal("complete"),
  status: z.enum(["full", "partial", "failed"]),
  reason: z.enum(["finished", "deadline", "resource_limit", "server_shutdown", "internal_error"]),
  pendingResolution: z.array(z.strictObject({ group: z.string(), result: failureSchema })).max(4),
  summary: summarySchema,
  elapsedMs: z.number().nonnegative(),
});
export type Complete = z.infer<typeof completeSchema>;
export interface Initial<B extends Entity = Entity> {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly seq: number;
  readonly type: "initial";
  readonly query: string;
  readonly page: Page<B>;
  readonly pendingGroups: readonly string[];
}
export interface BatchRow<V = unknown> {
  readonly id: string;
  readonly result: LoaderResult<V>;
}
export interface Patch {
  readonly protocolVersion: 1;
  readonly requestId: string;
  readonly seq: number;
  readonly type: "patch";
  readonly group: string;
  readonly items: readonly BatchRow[];
}
export type ProgressiveEvent<B extends Entity = Entity> = Initial<B> | Patch | Complete;
/** Client-only closure of a stream that ended without complete; never a wire failure. */
export interface Interruption {
  readonly code: "CLIENT_INTERRUPTED";
  /** Groups still pending at the interruption; every cell of these groups is a client error. */
  readonly pendingGroups: readonly string[];
}
export interface PublicSnapshot<B extends Entity = Entity> {
  readonly phase: "connecting" | "streaming" | "complete" | "interrupted";
  readonly initial: Initial<B> | null;
  readonly patches: readonly Patch[];
  readonly completion: Complete | null;
  /** Present only in the interrupted phase; base rows and accepted patches stay as received. */
  readonly interruption?: Interruption;
}
export function summarize(
  count: number,
  groups: number,
  cells: readonly LoaderResult<unknown>[],
): Summary {
  const result: Summary = {
    entities: count,
    requestedCells: count * groups,
    ready: 0,
    unavailable: 0,
    error: 0,
    skipped: 0,
  };
  for (const cell of cells) {
    result[cell.status]++;
  }
  return result;
}
export class ProgressiveReducer<I, B extends Entity, S extends Schemas> {
  #seq = 0;
  #pending: readonly string[] = [];
  #state: PublicSnapshot<B> = Object.freeze({
    phase: "connecting",
    initial: null,
    patches: Object.freeze([]),
    completion: null,
  });
  readonly requested: readonly string[];
  private readonly requestId: string;
  readonly contract: PublicContract<I, B, S>;
  constructor(contract: PublicContract<I, B, S>, groups: readonly string[], requestId: string) {
    this.contract = contract;
    this.requestId = requestId;
    if (
      new Set(groups).size !== groups.length ||
      groups.some((name) => !Object.hasOwn(contract.groups, name))
    ) {
      throw new Error("INVALID_REQUESTED_GROUPS");
    }
    this.requested = Object.freeze([...groups]);
  }
  get snapshot(): PublicSnapshot<B> {
    return this.#state;
  }
  group<V>(name: Extract<keyof S, string>, schema: Schema<V>): readonly BatchRow<V>[] {
    if (this.contract.groups[name] !== schema) {
      throw new Error("GROUP_SCHEMA_MISMATCH");
    }
    const patch = this.#state.patches.find((entry) => entry.group === name);
    if (patch) {
      return Object.freeze(
        patch.items.map((row) =>
          Object.freeze({
            id: row.id,
            result: parseCell(schema, row.result, this.contract.limits.maxGroupValueBytes),
          }),
        ),
      );
    }
    const resolution = this.#state.completion?.pendingResolution.find(
      (entry) => entry.group === name,
    );
    return Object.freeze(
      resolution
        ? (this.#state.initial?.page.items ?? []).map((item) =>
            Object.freeze({ id: item.id, result: resolution.result }),
          )
        : [],
    );
  }
  accept(raw: unknown): ProgressiveEvent<B> {
    const structure = publicEnvelopeStructure(
      this.contract.limits.maxPageSize,
      this.requested.length,
      "event",
    );
    if (plainBytes(raw, structure) + 1 > this.contract.limits.maxEventBytes) {
      throw new Error("EVENT_TOO_LARGE");
    }
    const envelope = z.union([initialEnvelope, patchEnvelope, completeSchema]).parse(raw);
    if (
      this.#state.phase === "complete" ||
      this.#state.phase === "interrupted" ||
      envelope.requestId !== this.requestId ||
      envelope.seq !== this.#seq ||
      this.#seq >= this.requested.length + 2
    ) {
      throw new Error("INVALID_SEQUENCE");
    }
    let event: ProgressiveEvent<B>;
    if (envelope.type === "initial") {
      if (
        this.#state.initial ||
        envelope.query !== this.contract.id ||
        envelope.page.items.length > this.contract.limits.maxPageSize
      ) {
        throw new Error("INVALID_INITIAL");
      }
      const items = envelope.page.items.map((item) =>
        snapshot(
          this.contract.base,
          item,
          this.contract.limits.maxBaseItemBytes,
          publicValueStructure,
        ),
      );
      exactIds(items);
      const expected = items.length ? this.requested : [];
      if (
        new Set(envelope.pendingGroups).size !== envelope.pendingGroups.length ||
        expected.length !== envelope.pendingGroups.length ||
        expected.some((name) => !envelope.pendingGroups.includes(name)) ||
        (!items.length && envelope.page.pageInfo.hasNextPage)
      ) {
        throw new Error("INVALID_INITIAL_GROUPS");
      }
      event = { ...envelope, page: { ...envelope.page, items } };
      freezePlain(event);
      this.#pending = [...expected];
      this.#state = Object.freeze({
        phase: "streaming",
        initial: event,
        patches: Object.freeze([]),
        completion: null,
      });
    } else {
      const initial = this.#state.initial;
      if (!initial) {
        throw new Error("MISSING_INITIAL");
      }
      const ids = initial.page.items.map((item) => item.id);
      if (envelope.type === "patch") {
        const schema: Schema<unknown> | undefined = this.contract.groups[envelope.group];
        if (!schema || !this.#pending.includes(envelope.group)) {
          throw new Error("DUPLICATE_OR_UNREQUESTED_PATCH");
        }
        exactIds(envelope.items, ids);
        const items = envelope.items.map((row) => ({
          id: row.id,
          result: parseCell(schema, row.result, this.contract.limits.maxGroupValueBytes),
        }));
        event = { ...envelope, items };
        freezePlain(event);
        this.#pending = this.#pending.filter((name) => name !== envelope.group);
        this.#state = Object.freeze({
          ...this.#state,
          patches: Object.freeze([...this.#state.patches, event]),
        });
      } else {
        const resolutions = envelope.pendingResolution.map((entry) => entry.group);
        if (
          new Set(resolutions).size !== resolutions.length ||
          resolutions.length !== this.#pending.length ||
          resolutions.some((name) => !this.#pending.includes(name))
        ) {
          throw new Error("INVALID_PENDING_RESOLUTION");
        }
        const cells = this.#state.patches.flatMap((patch) => patch.items.map((row) => row.result));
        for (const entry of envelope.pendingResolution) {
          cells.push(...ids.map(() => entry.result));
        }
        const expected = summarize(ids.length, initial.pendingGroups.length, cells);
        if (
          Object.entries(expected).some(
            ([key, value]) => Reflect.get(envelope.summary, key) !== value,
          )
        ) {
          throw new Error("INVALID_SUMMARY");
        }
        if (
          (envelope.status === "full" &&
            (envelope.reason !== "finished" ||
              resolutions.length ||
              expected.error + expected.skipped > 0)) ||
          (envelope.status === "partial" &&
            (expected.error + expected.skipped === 0 || envelope.reason === "internal_error")) ||
          (envelope.status === "failed" &&
            (envelope.reason !== "internal_error" ||
              envelope.pendingResolution.some(
                (entry) =>
                  entry.result.status !== "error" || entry.result.code !== "INTERNAL_ERROR",
              )))
        ) {
          throw new Error("INVALID_COMPLETION");
        }
        event = envelope;
        freezePlain(event);
        this.#pending = [];
        this.#state = Object.freeze({ ...this.#state, phase: "complete", completion: event });
      }
    }
    this.#seq++;
    return event;
  }
  end(): void {
    if (this.#state.phase !== "complete") {
      throw new Error("MISSING_COMPLETE");
    }
  }
  /** §17.3: EOF without complete keeps base and ready data and closes pending groups client-side. */
  interrupt(): void {
    if (this.#state.phase === "complete" || this.#state.phase === "interrupted") {
      throw new Error("NOT_INTERRUPTIBLE");
    }
    const interruption: Interruption = Object.freeze({
      code: "CLIENT_INTERRUPTED",
      pendingGroups: Object.freeze([...this.#pending]),
    });
    this.#pending = [];
    this.#state = Object.freeze({ ...this.#state, phase: "interrupted", interruption });
  }
}
