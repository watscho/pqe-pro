import * as z from "zod";
import {
  internalDtoStructure,
  publicValueStructure,
  type JsonStructureLimits,
} from "./json-structure.ts";

export interface Schema<T> {
  parse(value: unknown): T;
}
export type InferSchema<S extends Schema<unknown>> = ReturnType<S["parse"]>;
export interface Entity {
  readonly id: string;
}
export interface Page<B extends Entity> {
  readonly items: readonly B[];
  readonly pageInfo: { readonly endCursor: string | null; readonly hasNextPage: boolean };
}
export const policySchema = z
  .strictObject({
    preparationTimeoutMs: z.number().int().positive(),
    initialTargetMs: z.number().int().positive(),
    admissionTimeoutMs: z.number().int().positive(),
    requiredDeadlineMs: z.number().int().positive(),
    maxDurationMs: z.number().int().positive(),
    maxConcurrentGroups: z.number().int().min(1).max(4),
    /** Groups beyond `maxConcurrentGroups` that may start while their source has a free place. */
    extraGroups: z.number().int().min(0).max(3).optional(),
    writeIdleTimeoutMs: z.number().int().positive(),
    terminalWriteGraceMs: z.number().int().positive(),
    cleanupGraceMs: z.number().int().positive(),
  })
  .superRefine((p, context) => {
    if (
      p.initialTargetMs > p.requiredDeadlineMs ||
      p.requiredDeadlineMs > p.maxDurationMs ||
      p.admissionTimeoutMs >= p.requiredDeadlineMs
    ) {
      context.addIssue({ code: "custom", message: "Invalid deadline ordering" });
    }
    if (p.maxConcurrentGroups + (p.extraGroups ?? 0) > 4) {
      context.addIssue({ code: "custom", message: "At most four groups may run at once" });
    }
  });
export type ExecutionPolicy = z.infer<typeof policySchema>;
export const limitsSchema = z
  .strictObject({
    maxAuthorizedContextBytes: z.number().int().positive().max(4096),
    maxPageSize: z.number().int().positive().max(50),
    maxGroups: z.number().int().min(0).max(4),
    maxEventBytes: z.number().int().positive().max(65536),
    maxResponseBytes: z.number().int().positive().max(524288),
    terminalReserveBytes: z.number().int().positive(),
    maxBufferedBytes: z.number().int().positive().max(131072),
    maxMaterializedBytes: z.number().int().positive().max(524288),
    maxBaseItemBytes: z.number().int().positive(),
    maxGroupValueBytes: z.number().int().positive(),
  })
  .superRefine((l, context) => {
    if (
      l.terminalReserveBytes >= l.maxEventBytes ||
      l.maxEventBytes + l.terminalReserveBytes > l.maxBufferedBytes ||
      l.maxBufferedBytes > l.maxResponseBytes ||
      l.maxBaseItemBytes > l.maxEventBytes ||
      l.maxGroupValueBytes > l.maxEventBytes ||
      l.maxAuthorizedContextBytes >= l.maxMaterializedBytes
    ) {
      context.addIssue({ code: "custom", message: "Insufficient event/memory reserve" });
    }
  });
export type QueryLimits = z.infer<typeof limitsSchema>;
export const referencePolicy: Readonly<ExecutionPolicy> = Object.freeze({
  preparationTimeoutMs: 200,
  initialTargetMs: 200,
  admissionTimeoutMs: 25,
  requiredDeadlineMs: 800,
  maxDurationMs: 1500,
  maxConcurrentGroups: 2,
  writeIdleTimeoutMs: 250,
  terminalWriteGraceMs: 100,
  cleanupGraceMs: 1000,
});
export const referenceLimits: Readonly<QueryLimits> = Object.freeze({
  maxAuthorizedContextBytes: 4096,
  maxPageSize: 50,
  maxGroups: 4,
  maxEventBytes: 65536,
  maxResponseBytes: 524288,
  terminalReserveBytes: 8192,
  maxBufferedBytes: 131072,
  maxMaterializedBytes: 524288,
  maxBaseItemBytes: 1024,
  maxGroupValueBytes: 768,
});
/** The largest `initial` event: a full page and fixed event metadata. */
export function initialByteBudget(
  limits: Readonly<Pick<QueryLimits, "maxPageSize" | "maxBaseItemBytes">>,
): number {
  return 4608 + limits.maxPageSize * (limits.maxBaseItemBytes + 1);
}
/** Includes escaped ID bytes, cell envelopes and fixed event metadata. */
export function patchByteBudget(
  limits: Readonly<Pick<QueryLimits, "maxGroupValueBytes">>,
  count: number,
): number {
  return 1024 + count * (limits.maxGroupValueBytes + 448);
}
/** The groups that may always run at once: each starts only after its whole patch has room. */
export function streamedTogether(
  limits: Readonly<QueryLimits>,
  policy: Readonly<ExecutionPolicy>,
  groupCount: number,
): number {
  const room = limits.maxBufferedBytes - limits.terminalReserveBytes;
  const patch = patchByteBudget(limits, limits.maxPageSize);
  return Math.min(groupCount, policy.maxConcurrentGroups, Math.floor(room / patch));
}
export function validatePublicationBudget(limits: Readonly<QueryLimits>, groupCount: number): void {
  const initial = initialByteBudget(limits);
  const patch = patchByteBudget(limits, limits.maxPageSize);
  if (
    initial > limits.maxEventBytes ||
    (groupCount && patch > limits.maxEventBytes) ||
    initial + groupCount * patch + limits.terminalReserveBytes > limits.maxResponseBytes ||
    limits.terminalReserveBytes < 4096 ||
    initial + groupCount * patch + limits.maxAuthorizedContextBytes > limits.maxMaterializedBytes
  ) {
    throw new Error("INSUFFICIENT_PUBLICATION_BUDGET");
  }
}
export const identifier = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/u);
export const groupIdentifier = z
  .string()
  .regex(/^[a-z][a-zA-Z0-9_]{0,31}$/u)
  .refine((value) => !["constructor", "prototype", "__proto__"].includes(value));

/** What a walk through a plain value found. */
interface Shape {
  /** How far the deepest node lies below the value itself. */
  readonly depth: number;
  readonly nodes: number;
  readonly keys: number;
  readonly longestArray: number;
}
/**
 * `super(value)` makes the given object the instance, so a subclass adds its private fields to it.
 * TypeScript has no type for a function used as a constructor, hence the cast.
 */
const Existing = function (value: object) {
  return value;
} as unknown as new (value: object) => object;
/**
 * The mark of a value that was walked and then frozen through and through. It cannot change any
 * more, so whoever meets the same object again uses what the first walk found instead of repeating
 * it. The mark is a private field of the object itself: no other code can see, copy or forge it, and
 * it needs no table that would outlive a request.
 */
class CheckedValue extends Existing {
  readonly #shape: Shape;
  /** Of the compact JSON text, once somebody asked for it. */
  #bytes: number | undefined;
  /** This schema has read exactly this JSON text and returned it unchanged. */
  readonly #schema: Schema<unknown> | undefined;
  private constructor(value: object, shape: Shape, bytes?: number, schema?: Schema<unknown>) {
    super(value);
    this.#shape = shape;
    this.#bytes = bytes;
    this.#schema = schema;
  }
  /** Only for a value whose children are frozen; it freezes the value itself. */
  static freeze(value: object, shape: Shape, bytes?: number, schema?: Schema<unknown>): void {
    // A value that is frozen already takes no private field. It is only walked again later.
    if (Object.isExtensible(value)) {
      new CheckedValue(value, shape, bytes, schema);
    }
    Object.freeze(value);
  }
  static shape(value: unknown): Shape | undefined {
    return isObject(value) && #shape in value ? value.#shape : undefined;
  }
  static bytes(value: unknown): number | undefined {
    return isObject(value) && #shape in value ? (value.#bytes ??= jsonBytes(value)) : undefined;
  }
  static returnedBy<T>(schema: Schema<T>, value: unknown): value is T {
    return isObject(value) && #shape in value && value.#schema === schema;
  }
}
/** The mark of a cell whose value one group schema returned unchanged, within one byte limit. */
class CheckedCell extends Existing {
  readonly #schema: Schema<unknown>;
  readonly #maximum: number;
  constructor(cell: object, schema: Schema<unknown>, maximum: number) {
    super(cell);
    this.#schema = schema;
    this.#maximum = maximum;
  }
  static is<V>(schema: Schema<V>, raw: unknown, maximum: number): raw is LoaderResult<V> {
    return isObject(raw) && #schema in raw && raw.#schema === schema && raw.#maximum === maximum;
  }
}

const fits = (shape: Shape, limits: Readonly<JsonStructureLimits>) =>
  shape.depth <= limits.maxDepth &&
  shape.nodes <= limits.maxNodes &&
  shape.keys <= limits.maxKeys &&
  shape.longestArray <= limits.maxArrayItems;
const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
const textBytes = (text: string) => new TextEncoder().encode(text).byteLength;
const jsonBytes = (value: unknown) => textBytes(JSON.stringify(value));

export function plainBytes(value: unknown, limits = internalDtoStructure): number {
  assertPlain(value, limits);
  return bytesOf(value);
}
/** Of a value that is known to be plain. */
function bytesOf(value: unknown): number {
  return CheckedValue.bytes(value) ?? jsonBytes(value);
}
export function assertPlain(value: unknown, limits = internalDtoStructure): void {
  measurePlain(value, limits);
}
function measurePlain(value: unknown, limits: Readonly<JsonStructureLimits>): Shape {
  let keys = 0;
  let nodes = 0;
  let deepest = 0;
  let longestArray = 0;
  const ancestors: object[] = [];
  const visit = (value: unknown, depth: number): void => {
    const shape = CheckedValue.shape(value);
    if (shape) {
      const total = {
        depth: Math.max(deepest, depth + shape.depth),
        nodes: nodes + shape.nodes,
        keys: keys + shape.keys,
        longestArray: Math.max(longestArray, shape.longestArray),
      };
      // One that does not fit is walked again, because that finds the limit it exceeds first.
      if (fits(total, limits)) {
        ({ depth: deepest, nodes, keys, longestArray } = total);
        return;
      }
    }
    if (depth > limits.maxDepth) {
      throw new Error("DTO_DEPTH_LIMIT");
    }
    if (++nodes > limits.maxNodes) {
      throw new Error("DTO_NODE_LIMIT");
    }
    deepest = Math.max(deepest, depth);
    if (value === null || typeof value === "string" || typeof value === "boolean") {
      return;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return;
    }
    if (typeof value !== "object" || ancestors.includes(value)) {
      throw new Error("INVALID_PLAIN_DTO");
    }
    if (Object.getOwnPropertySymbols(value).length) {
      throw new Error("INVALID_DTO_PROPERTY");
    }
    ancestors.push(value);
    if (Array.isArray(value)) {
      if (value.length > limits.maxArrayItems) {
        throw new Error("DTO_ARRAY_LIMIT");
      }
      longestArray = Math.max(longestArray, value.length);
      if (
        Object.getPrototypeOf(value) !== Array.prototype ||
        Object.getOwnPropertyNames(value).length !== value.length + 1
      ) {
        throw new Error("INVALID_DTO_ARRAY");
      }
      for (let index = 0; index < value.length; index++) {
        const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
        if (!descriptor || descriptor.get || descriptor.set || !descriptor.enumerable) {
          throw new Error("INVALID_DTO_PROPERTY");
        }
        const child: unknown = descriptor.value;
        visit(child, depth + 1);
      }
    } else {
      const prototype: unknown = Object.getPrototypeOf(value);
      if (prototype !== null && prototype !== Object.prototype) {
        throw new Error("INVALID_DTO_PROTOTYPE");
      }
      const propertyNames = Object.getOwnPropertyNames(value);
      if (propertyNames.length > 4096) {
        throw new Error("DTO_KEY_LIMIT");
      }

      // Inspect descriptors directly without allocating a map and an entry pair per property.
      for (const key of propertyNames) {
        if (++keys > limits.maxKeys) {
          throw new Error("DTO_KEY_LIMIT");
        }

        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        if (
          !descriptor ||
          key === "__proto__" ||
          key === "prototype" ||
          key === "constructor" ||
          descriptor.get ||
          descriptor.set ||
          !descriptor.enumerable
        ) {
          throw new Error("INVALID_DTO_PROPERTY");
        }
        const child: unknown = descriptor.value;
        visit(child, depth + 1);
      }
    }
    ancestors.pop();
  };
  visit(value, 0);
  return { depth: deepest, nodes, keys, longestArray };
}
function freezeDeep(value: unknown): void {
  if (isObject(value) && !CheckedValue.shape(value)) {
    Object.values(value).forEach(freezeDeep);
    Object.freeze(value);
  }
}
/** Freezes a value that `measurePlain` has just accepted, and marks it. */
function freezeMeasured(
  value: unknown,
  shape: Shape,
  bytes?: number,
  schema?: Schema<unknown>,
): void {
  if (isObject(value) && !CheckedValue.shape(value)) {
    Object.values(value).forEach(freezeDeep);
    CheckedValue.freeze(value, shape, bytes, schema);
  }
}
export function freezePlain(value: unknown): void {
  freezeMeasured(value, measurePlain(value, internalDtoStructure));
}
export function snapshot<T>(
  schema: Schema<T>,
  value: unknown,
  maximum: number,
  structure: Readonly<JsonStructureLimits> = internalDtoStructure,
): T {
  return checkedCopy(schema, value, maximum, structure).value;
}
/**
 * `unchanged` says that the schema returned the JSON text of the copy as it read it. Reading that
 * text once more, here or at a client, then gives the same value. `around` is what a walk through
 * something that contains the value has just found: where all of it fits, the value fits as well.
 */
function checkedCopy<T>(
  schema: Schema<T>,
  value: unknown,
  maximum: number,
  structure: Readonly<JsonStructureLimits>,
  around?: Shape,
): { readonly value: T; readonly unchanged: boolean } {
  const walked = around !== undefined && fits(around, structure);
  if ((walked ? bytesOf(value) : plainBytes(value, structure)) > maximum) {
    throw new Error("DTO_BYTE_LIMIT");
  }
  if (CheckedValue.returnedBy(schema, value)) {
    return { value, unchanged: true };
  }
  const measure = (result: unknown) => {
    const shape = measurePlain(result, structure);
    const text = JSON.stringify(result);
    const bytes = textBytes(text);
    if (bytes > maximum) {
      throw new Error("DTO_BYTE_LIMIT");
    }
    return { shape, text, bytes };
  };
  const parsed = measure(schema.parse(value));
  const copy: unknown = JSON.parse(parsed.text);
  const result = schema.parse(copy);
  const { shape, text, bytes } = measure(result);
  const unchanged = text === parsed.text;
  freezeMeasured(result, shape, bytes, unchanged ? schema : undefined);
  return { value: result, unchanged };
}
export const failureSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("error"),
    code: z.enum([
      "GROUP_TIMEOUT",
      "DEADLINE_EXCEEDED",
      "UPSTREAM_TIMEOUT",
      "UPSTREAM_ERROR",
      "INVALID_RESULT",
      "RESPONSE_LIMIT",
      "SERVER_SHUTDOWN",
      "INTERNAL_ERROR",
    ]),
  }),
  z.strictObject({
    status: z.literal("skipped"),
    reason: z.enum(["overloaded", "circuit_open", "feature_disabled"]),
  }),
]);
export type Failure = z.infer<typeof failureSchema>;
const resultEnvelope = z.union([
  z.strictObject({
    status: z.literal("ready"),
    value: z.unknown(),
    observedAt: z.iso.datetime().max(35).optional(),
  }),
  z.strictObject({
    status: z.literal("unavailable"),
    reason: z.enum(["not_found", "not_applicable"]),
  }),
  failureSchema,
]);
export type LoaderResult<V> =
  | { readonly status: "ready"; readonly value: V; readonly observedAt?: string }
  | { readonly status: "unavailable"; readonly reason: "not_found" | "not_applicable" }
  | Failure;
export function parseCell<V>(schema: Schema<V>, raw: unknown, maximum: number): LoaderResult<V> {
  if (CheckedCell.is(schema, raw, maximum)) {
    return raw;
  }
  const shape = measurePlain(raw, internalDtoStructure);
  const result = resultEnvelope.parse(raw);
  if (result.status === "ready") {
    const { value, unchanged } = checkedCopy(
      schema,
      result.value,
      maximum,
      publicValueStructure,
      shape,
    );
    const cell: LoaderResult<V> = {
      status: "ready",
      value,
      ...(result.observedAt === undefined ? {} : { observedAt: result.observedAt }),
    };
    if (unchanged) {
      new CheckedCell(cell, schema, maximum);
    }
    return Object.freeze(cell);
  }
  return Object.freeze(result);
}
export const pageInfoSchema = z
  .strictObject({ endCursor: z.string().min(1).max(2048).nullable(), hasNextPage: z.boolean() })
  .refine((value) => value.hasNextPage === (value.endCursor !== null));
export const rawPageSchema = z.strictObject({
  items: z.array(z.unknown()).max(50),
  pageInfo: pageInfoSchema,
});
export const rawBatchSchema = z
  .array(z.strictObject({ id: z.string().min(1).max(128), result: z.unknown() }))
  .max(50);
export function exactIds(
  rows: readonly { readonly id: string }[],
  expected?: readonly string[],
): readonly string[] {
  const ids = rows.map((row) => {
    if (!row.id || new TextEncoder().encode(row.id).byteLength > 128 || /\p{Cc}/u.test(row.id)) {
      throw new Error("INVALID_ENTITY_ID");
    }
    return row.id;
  });
  const unique = new Set(ids);
  if (
    unique.size !== ids.length ||
    (expected && (ids.length !== expected.length || expected.some((id) => !unique.has(id))))
  ) {
    throw new Error("INVALID_BATCH_IDS");
  }
  return Object.freeze(ids);
}
export class QueryPublication {
  #initial = false;
  #complete = false;
  #seq = 0;
  #ids: readonly string[] = [];
  #pending = new Set<string>();
  get nextSeq() {
    return this.#seq;
  }
  get pending() {
    return [...this.#pending];
  }
  initial(ids: readonly string[], groups: readonly string[]) {
    if (this.#initial || this.#complete || new Set(groups).size !== groups.length) {
      throw new Error("INVALID_INITIAL");
    }
    exactIds(ids.map((id) => ({ id })));
    this.#ids = [...ids];
    this.#pending = new Set(groups);
    this.#initial = true;
    this.#seq++;
  }
  patch(group: string, ids: readonly string[]) {
    if (!this.#initial || this.#complete || !this.#pending.has(group)) {
      throw new Error("INVALID_PATCH_STATE");
    }
    exactIds(
      ids.map((id) => ({ id })),
      this.#ids,
    );
    this.#pending.delete(group);
    this.#seq++;
  }
  complete() {
    if (!this.#initial || this.#complete) {
      throw new Error("INVALID_COMPLETE_STATE");
    }
    this.#complete = true;
    this.#pending.clear();
    this.#seq++;
  }
}
