import * as z from "zod";
import { types } from "node:util";

const sqlState = z.enum([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "08P01",
  "25P04",
  "28000",
  "28P01",
  "40001",
  "40P01",
  "42501",
  "53300",
  "53400",
  "55P03",
  "57014",
  "57P01",
  "57P02",
  "57P03",
]);
const category = z.enum([
  "postgres",
  "connection",
  "timeout",
  "tls",
  "validation",
  "expected_rejection",
  "unknown",
]);
const errorFacts = z.strictObject({ category, sqlState: sqlState.nullable() });
export const databaseFailureMaxBytes = 1536;
export const databaseFailureSchema = z.strictObject({
  version: z.literal(1),
  stage: z.enum([
    "checkout",
    "query",
    "client_transport",
    "idle_transport",
    "begin",
    "work",
    "commit",
    "rollback",
  ]),
  observedAtUnixMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  elapsedMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER).nullable(),
  category,
  sqlState: sqlState.nullable(),
  causes: z.array(errorFacts).max(2),
});
export type DatabaseFailure = Readonly<Omit<z.infer<typeof databaseFailureSchema>, "causes">> & {
  readonly causes: readonly Readonly<z.infer<typeof errorFacts>>[];
};
export type DatabaseFailureStage = DatabaseFailure["stage"];

function own(error: unknown, key: "code" | "message" | "name" | "cause"): unknown {
  try {
    if (typeof error !== "object" || error === null || types.isProxy(error)) {
      return undefined;
    }
    const descriptor = Object.getOwnPropertyDescriptor(error, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  } catch {
    return undefined;
  }
}
function boundedString(value: unknown): string | undefined {
  return typeof value === "string" && value.length <= 128 ? value : undefined;
}
const expectedMessages = new Set([
  "GENERATION_FENCED",
  "STALE_AUTHORITY_EPOCH",
  "IDEMPOTENCY_BODY_CONFLICT",
  "WORKER_BOOT_BINDING_CONFLICT",
  "GENERATION_SLOTS_EXHAUSTED",
  "SOURCE_BUDGET_EXHAUSTED",
  "OPERATION_INTENT_BUDGET_EXHAUSTED",
  "OPERATION_STORAGE_BUDGET_EXHAUSTED",
  "RESOURCE_IDENTITY_CONFLICT",
  "RESOURCE_OUTSIDE_GENERATION_BUDGET",
  "FOREIGN_RESOURCE_GENERATION",
  "PROVIDER_IDEMPOTENCY_CONFLICT",
  "PROVIDER_JOURNAL_QUOTA_EXHAUSTED",
  "FOREIGN_PROVIDER_GENERATION",
  "PROVIDER_VALUE_LIMIT",
]);
/** The single transport and SQLSTATE table; startup diagnostics derive their causes from it. */
export function classifyDatabaseError(error: unknown): z.infer<typeof errorFacts> {
  const code = boundedString(own(error, "code"));
  const state = sqlState.safeParse(code);
  if (state.success) {
    return { category: "postgres", sqlState: state.data };
  }
  const message = boundedString(own(error, "message"));
  if (
    code === "ETIMEDOUT" ||
    [
      "Query read timeout",
      "timeout expired",
      "timeout exceeded when trying to connect",
      "Connection terminated due to connection timeout",
    ].includes(message ?? "")
  ) {
    return { category: "timeout", sqlState: null };
  }
  if (
    ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ENETUNREACH", "EHOSTUNREACH", "ENOTFOUND"].includes(
      code ?? "",
    ) ||
    message === "Connection terminated unexpectedly"
  ) {
    return { category: "connection", sqlState: null };
  }
  if (
    [
      "CERT_HAS_EXPIRED",
      "CERT_NOT_YET_VALID",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
      "SELF_SIGNED_CERT_IN_CHAIN",
      "DEPTH_ZERO_SELF_SIGNED_CERT",
    ].includes(code ?? "")
  ) {
    return { category: "tls", sqlState: null };
  }
  if (boundedString(own(error, "name")) === "ZodError") {
    return { category: "validation", sqlState: null };
  }
  return {
    category: expectedMessages.has(message ?? "") ? "expected_rejection" : "unknown",
    sqlState: null,
  };
}

/** Pure descriptor-only projection: at most two cause links; no messages, IDs, SQL or arbitrary fields survive. */
export function createDatabaseFailure(
  stage: DatabaseFailureStage,
  error: unknown,
  elapsedMs: number | null,
  observedAtUnixMs: number,
): DatabaseFailure {
  const seen = new Set<unknown>();
  const facts: z.infer<typeof errorFacts>[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 3; depth++) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);
    facts.push(classifyDatabaseError(current));
    const cause = own(current, "cause");
    if (cause === undefined) {
      break;
    }
    current = cause;
  }
  const primary = facts[0] ?? { category: "unknown", sqlState: null };
  const parsed = databaseFailureSchema.parse({
    version: 1,
    stage,
    observedAtUnixMs,
    elapsedMs,
    ...primary,
    causes: facts.slice(1),
  });
  if (Buffer.byteLength(JSON.stringify(parsed)) > databaseFailureMaxBytes) {
    throw new Error("DATABASE_DIAGNOSTIC_BOUND");
  }
  for (const cause of parsed.causes) {
    Object.freeze(cause);
  }
  Object.freeze(parsed.causes);
  return Object.freeze(parsed);
}
export function databaseDiagnosticNow(): number | undefined {
  try {
    const now = performance.now();
    return Number.isFinite(now) && now >= 0 && now <= Number.MAX_SAFE_INTEGER ? now : undefined;
  } catch {
    return undefined;
  }
}
/** First actionable fault only; observation failure never changes transaction or pool ownership. */
export class FirstDatabaseFailure {
  #first: DatabaseFailure | null = null;
  snapshot(): DatabaseFailure | null {
    return this.#first;
  }
  record(stage: DatabaseFailureStage, error: unknown, startedAt?: number): void {
    if (this.#first !== null) {
      return;
    }
    try {
      // Exact expected work rejections without a cause are not infrastructure failures.
      if (
        stage === "work" &&
        own(error, "cause") === undefined &&
        classifyDatabaseError(error).category === "expected_rejection"
      ) {
        return;
      }
      const now = databaseDiagnosticNow();
      this.#first = createDatabaseFailure(
        stage,
        error,
        startedAt === undefined || now === undefined ? null : now - startedAt,
        Date.now(),
      );
    } catch {
      /* Invalid clocks or hostile descriptors cannot throw into cleanup. */
    }
  }
}
