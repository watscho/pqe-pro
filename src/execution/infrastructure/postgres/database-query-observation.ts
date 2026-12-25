import { types } from "node:util";
import * as z from "zod";
import { databaseDiagnosticNow } from "../../../shared/infrastructure/database-diagnostic.ts";

const maximumBackendPid = 2147483647;
const instant = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const duration = z.number().min(0).max(Number.MAX_SAFE_INTEGER);
const contextSchema = z.strictObject({ serverId: z.uuid(), commandId: z.uuid() }).readonly();
const fields = [
  "version",
  "serverId",
  "commandId",
  "backendPid",
  "queryStartedAtUnixMs",
  "driverPromiseSettledAtUnixMs",
  "handlingFinishedAtUnixMs",
  "driverPromiseMs",
  "handlingMs",
] as const;

export const databaseQueryObservationSchema = z
  .strictObject({
    version: z.literal(1),
    serverId: z.uuid(),
    commandId: z.uuid(),
    backendPid: z.number().int().min(1).max(maximumBackendPid),
    queryStartedAtUnixMs: instant,
    driverPromiseSettledAtUnixMs: instant,
    handlingFinishedAtUnixMs: instant,
    driverPromiseMs: duration,
    handlingMs: duration,
  })
  .refine(
    (value) =>
      value.queryStartedAtUnixMs <= value.driverPromiseSettledAtUnixMs &&
      value.driverPromiseSettledAtUnixMs <= value.handlingFinishedAtUnixMs,
    "Database observation wall clock moved backwards",
  )
  .readonly();
export type DatabaseQueryObservationSnapshot = z.infer<typeof databaseQueryObservationSchema>;

interface ObservationClock {
  readonly monotonicNow: () => number | undefined;
  readonly wallNow: () => number;
}
interface Stamp {
  readonly monotonic: number;
  readonly wall: number;
}
const defaultClock: ObservationClock = Object.freeze({
  monotonicNow: databaseDiagnosticNow,
  wallNow: () => Date.now(),
});

function dataFields(raw: unknown, keys: readonly string[]): Record<string, unknown> | undefined {
  if (
    typeof raw !== "object" ||
    raw === null ||
    types.isProxy(raw) ||
    Reflect.ownKeys(raw).length !== keys.length
  ) {
    return undefined;
  }

  const prototype: unknown = Object.getPrototypeOf(raw);

  if (prototype !== Object.prototype && prototype !== null) {
    return undefined;
  }

  const value: Record<string, unknown> = {};

  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, key);

    if (!descriptor || !("value" in descriptor)) {
      return undefined;
    }

    value[key] = descriptor.value;
  }

  return value;
}

/** Descriptor-only validation; SQL, parameters and connection configuration are never inspected. */
export function parseDatabaseQueryObservation(
  raw: unknown,
): DatabaseQueryObservationSnapshot | undefined {
  try {
    const result = databaseQueryObservationSchema.safeParse(dataFields(raw, fields));

    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

function stamp(clock: ObservationClock): Stamp | undefined {
  try {
    const monotonic = duration.safeParse(clock.monotonicNow());
    const wall = instant.safeParse(clock.wallNow());

    return monotonic.success && wall.success
      ? { monotonic: monotonic.data, wall: wall.data }
      : undefined;
  } catch {
    return undefined;
  }
}

/** One checkout only. Driver-promise settlement is diagnostic and never physical SQL settlement proof. */
export class DatabaseQueryObservation {
  #clock: ObservationClock;
  #context: z.infer<typeof contextSchema> | undefined;
  #backendPid: number | undefined;
  #started: Stamp | undefined;
  #settled: Stamp | undefined;
  #finished = false;
  #result: DatabaseQueryObservationSnapshot | undefined;

  constructor(context: unknown, client: unknown, clock: ObservationClock = defaultClock) {
    this.#clock = clock;

    try {
      const parsed = contextSchema.safeParse(dataFields(context, ["serverId", "commandId"]));

      if (
        !parsed.success ||
        typeof client !== "object" ||
        client === null ||
        types.isProxy(client)
      ) {
        return;
      }

      const descriptor = Object.getOwnPropertyDescriptor(client, "processID");
      const pid = z
        .number()
        .int()
        .min(1)
        .max(maximumBackendPid)
        .safeParse(descriptor && "value" in descriptor ? descriptor.value : undefined);

      if (!pid.success) {
        return;
      }

      this.#context = parsed.data;
      this.#backendPid = pid.data;
      this.#started = stamp(clock);
    } catch {
      // An unavailable observation cannot alter the query or its checkout ownership.
    }
  }

  driverSettled(): void {
    if (!this.#started || this.#settled || this.#finished) {
      return;
    }

    const settled = stamp(this.#clock);
    if (
      !settled ||
      settled.monotonic < this.#started.monotonic ||
      settled.wall < this.#started.wall
    ) {
      this.#started = undefined;
      return;
    }

    this.#settled = settled;
  }

  finish(): DatabaseQueryObservationSnapshot | undefined {
    if (this.#finished) {
      return this.#result;
    }

    this.#finished = true;

    const finished = stamp(this.#clock);
    if (
      !this.#context ||
      this.#backendPid === undefined ||
      !this.#started ||
      !this.#settled ||
      !finished ||
      finished.monotonic < this.#settled.monotonic
    ) {
      return undefined;
    }

    this.#result = parseDatabaseQueryObservation({
      version: 1,
      ...this.#context,
      backendPid: this.#backendPid,
      queryStartedAtUnixMs: this.#started.wall,
      driverPromiseSettledAtUnixMs: this.#settled.wall,
      handlingFinishedAtUnixMs: finished.wall,
      driverPromiseMs: this.#settled.monotonic - this.#started.monotonic,
      handlingMs: finished.monotonic - this.#settled.monotonic,
    });

    return this.#result;
  }
}
