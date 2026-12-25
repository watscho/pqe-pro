import assert from "node:assert/strict";
import { z } from "zod";
import type { Clock } from "../../src/execution/application/ports.ts";
import { systemClock } from "../../src/execution/infrastructure/clock.ts";
import {
  createDatabaseFailure,
  databaseFailureSchema,
  type DatabaseFailure,
} from "../../src/shared/infrastructure/database-diagnostic.ts";
import { databaseTimingSnapshotSchema } from "../../src/execution/infrastructure/postgres/database-timing.ts";

const renewalSnapshotSchema = z.strictObject({
  scope: z.literal("native_sql_function_conformance"),
  requestedIntervalMs: z.literal(1000),
  schedules: z.number().int().min(0).max(256),
  scheduledRenewals: z.number().int().min(0).max(256),
  pendingCallback: z.boolean(),
  originalRenewalPending: z.boolean(),
  firstFailure: databaseFailureSchema.nullable(),
  diagnosticProjectionFailed: z.boolean(),
});

/** Native SQL cases own callback dispatch; local time and the PostgreSQL lease remain real. */
export class NativeRenewalClock implements Clock {
  #source: Pick<Clock, "now">;
  #pending: { readonly callback: () => void; readonly dueAtMs: number } | undefined;
  #original: Promise<void> | undefined;
  #schedules = 0;
  #scheduledRenewals = 0;
  #firstFailure: DatabaseFailure | null = null;
  #diagnosticProjectionFailed = false;

  constructor(source: Pick<Clock, "now"> = systemClock) {
    this.#source = source;
  }
  now(): number {
    return this.#source.now();
  }
  schedule(callback: () => void, delayMs: number): () => void {
    assert.equal(delayMs, 1000, "NATIVE_RENEWAL_INTERVAL_MUST_REMAIN_1000");
    assert.equal(this.#pending, undefined, "NATIVE_RENEWAL_CALLBACK_ALREADY_OWNED");
    assert.ok(this.#schedules < 256, "NATIVE_RENEWAL_SCHEDULE_BOUND");
    const entry = { callback, dueAtMs: this.now() + delayMs };
    this.#pending = entry;
    this.#schedules++;
    return () => {
      if (this.#pending === entry) {
        this.#pending = undefined;
      }
    };
  }
  /** Return the exact adapter promise; observers neither retry nor change its disposition. */
  ownRenewal(start: () => Promise<void>): Promise<void> {
    assert.equal(this.#original, undefined, "NATIVE_RENEWAL_OVERLAP_REJECTED");
    const startedAtMs = this.now();
    const original = start();
    this.#original = original;
    void original.then(
      () => {
        if (this.#original === original) {
          this.#original = undefined;
        }
      },
      (error: unknown) => {
        if (this.#original === original) {
          this.#original = undefined;
        }
        if (this.#firstFailure === null) {
          // Existing projection reads only own data descriptors and finite allowlisted facts.
          try {
            this.#firstFailure = createDatabaseFailure(
              "work",
              error,
              this.now() - startedAtMs,
              Date.now(),
            );
          } catch {
            // Diagnostic clock/projection failure cannot change the original adapter promise.
            this.#diagnosticProjectionFailed = true;
          }
        }
      },
    );
    return original;
  }
  /** Invoke only after the owner has released intentional SQL locks and observed its original calls. */
  async runDueAtBoundary(): Promise<boolean> {
    assert.equal(this.#original, undefined, "NATIVE_RENEWAL_BOUNDARY_REQUIRES_QUIESCENCE");
    const entry = this.#pending;
    if (!entry || this.now() < entry.dueAtMs) {
      return false;
    }
    this.#pending = undefined;
    this.#scheduledRenewals++;
    entry.callback();
    const original = this.#currentOriginal();
    assert.ok(original, "NATIVE_RENEWAL_CALLBACK_MUST_START_OBSERVED_ORIGINAL");
    await original;
    return true;
  }
  #currentOriginal(): Promise<void> | undefined {
    return this.#original;
  }
  assertIdle(): void {
    assert.equal(this.#pending, undefined, "NATIVE_RENEWAL_CALLBACK_NOT_RELEASED");
    assert.equal(this.#original, undefined, "NATIVE_RENEWAL_ORIGINAL_NOT_OBSERVED");
  }
  snapshot() {
    const value = renewalSnapshotSchema.parse({
      scope: "native_sql_function_conformance",
      requestedIntervalMs: 1000,
      schedules: this.#schedules,
      scheduledRenewals: this.#scheduledRenewals,
      pendingCallback: this.#pending !== undefined,
      originalRenewalPending: this.#original !== undefined,
      firstFailure: this.#firstFailure,
      diagnosticProjectionFailed: this.#diagnosticProjectionFailed,
    });
    freezeParsedSnapshot(value);
    return value;
  }
}

/** Input is a strict schema's newly parsed DTO, never an arbitrary error or external object. */
function freezeParsedSnapshot(value: unknown): void {
  if (typeof value === "object" && value !== null) {
    for (const child of Object.values(value)) {
      freezeParsedSnapshot(child);
    }
    Object.freeze(value);
  }
}

const poolSchema = z.strictObject({
  total: z.number().int().min(0).max(2),
  idle: z.number().int().min(0).max(2),
  queued: z.number().int().min(0).max(64),
  fenced: z.boolean(),
  closed: z.boolean(),
  configuredMaximumUnits: z.literal(4),
  firstFailure: databaseFailureSchema.nullable(),
  timings: databaseTimingSnapshotSchema,
});
const storeSchema = z.strictObject({
  ready: z.boolean(),
  ledger: z.literal("not_sampled"),
  firstFailure: databaseFailureSchema.nullable(),
  pool: poolSchema,
});
const failureSnapshotSchema = z.strictObject({
  version: z.literal(1),
  scope: z.literal("native_sql_function_conformance"),
  observedAtUnixMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  primary: databaseFailureSchema,
  service: z.strictObject({
    present: z.boolean(),
    ready: z.boolean().nullable(),
    tokenPresent: z.boolean().nullable(),
    tokenMatchesOriginal: z.boolean().nullable(),
  }),
  store: storeSchema.nullable(),
  renewal: renewalSnapshotSchema.nullable(),
});

/** No I/O or token serialization; the fixture persists this bounded projection at lifecycle boundaries. */
export function nativeControlFailureSnapshot(input: {
  readonly error: unknown;
  readonly service:
    | {
        readonly ready: boolean;
        readonly token: { readonly owner: string; readonly epoch: string } | null;
      }
    | undefined;
  readonly originalToken: { readonly owner: string; readonly epoch: string } | undefined;
  readonly store: { diagnostics(): unknown } | undefined;
  readonly renewal: NativeRenewalClock | undefined;
}) {
  const observedAtUnixMs = Date.now();
  const token = input.service?.token;
  const original = input.originalToken;
  const value = failureSnapshotSchema.parse({
    version: 1,
    scope: "native_sql_function_conformance",
    observedAtUnixMs,
    primary: createDatabaseFailure("work", input.error, null, observedAtUnixMs),
    service: {
      present: input.service !== undefined,
      ready: input.service?.ready ?? null,
      tokenPresent: input.service ? token !== null && token !== undefined : null,
      tokenMatchesOriginal:
        input.service && original
          ? token?.owner === original.owner && token.epoch === original.epoch
          : null,
    },
    store: input.store?.diagnostics() ?? null,
    renewal: input.renewal?.snapshot() ?? null,
  });
  assert.ok(
    Buffer.byteLength(JSON.stringify(value)) <= 8192,
    "NATIVE_CONTROL_FAILURE_DIAGNOSTIC_BOUND",
  );
  freezeParsedSnapshot(value);
  return value;
}
