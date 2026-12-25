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

export function plainBytes(value: unknown, limits = internalDtoStructure): number {
  assertPlain(value, limits);
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
export function assertPlain(value: unknown, limits = internalDtoStructure): void {
  let keys = 0;
  let nodes = 0;
  const seen = new Set<object>();
  const visit = (value: unknown, depth: number): void => {
    if (depth > limits.maxDepth) {
      throw new Error("DTO_DEPTH_LIMIT");
    }
    if (++nodes > limits.maxNodes) {
      throw new Error("DTO_NODE_LIMIT");
    }
    if (value === null || typeof value === "string" || typeof value === "boolean") {
      return;
    }
    if (typeof value === "number" && Number.isFinite(value)) {
      return;
    }
    if (typeof value !== "object" || seen.has(value)) {
      throw new Error("INVALID_PLAIN_DTO");
    }
    if (Object.getOwnPropertySymbols(value).length) {
      throw new Error("INVALID_DTO_PROPERTY");
    }
    seen.add(value);
    try {
      if (Array.isArray(value)) {
        if (value.length > limits.maxArrayItems) {
          throw new Error("DTO_ARRAY_LIMIT");
        }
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
    } finally {
      seen.delete(value);
    }
  };
  visit(value, 0);
}
export function freezePlain(value: unknown): void {
  assertPlain(value);
  const freeze = (value: unknown): void => {
    if (value !== null && typeof value === "object") {
      for (const child of Object.values(value)) {
        freeze(child);
      }
      Object.freeze(value);
    }
  };
  freeze(value);
}
export function snapshot<T>(
  schema: Schema<T>,
  value: unknown,
  maximum: number,
  structure: Readonly<JsonStructureLimits> = internalDtoStructure,
): T {
  if (plainBytes(value, structure) > maximum) {
    throw new Error("DTO_BYTE_LIMIT");
  }
  const parsed = schema.parse(value);
  if (plainBytes(parsed, structure) > maximum) {
    throw new Error("DTO_BYTE_LIMIT");
  }
  const copy: unknown = JSON.parse(JSON.stringify(parsed));
  const result = schema.parse(copy);
  if (plainBytes(result, structure) > maximum) {
    throw new Error("DTO_BYTE_LIMIT");
  }
  freezePlain(result);
  return result;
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
  assertPlain(raw);
  const result = resultEnvelope.parse(raw);
  if (result.status === "ready") {
    return Object.freeze({
      status: "ready",
      value: snapshot(schema, result.value, maximum, publicValueStructure),
      ...(result.observedAt === undefined ? {} : { observedAt: result.observedAt }),
    });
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
