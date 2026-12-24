import { Pool, Query, type PoolClient, type PoolConfig } from "pg";
import { TLSSocket } from "node:tls";
import * as z from "zod";
import { plainBytes, snapshot, type Schema } from "../../domain/query-model.ts";
import type {
  CallContext,
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceReservation,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { PhysicalOperations, type PhysicalResult } from "../../application/physical-operations.ts";
import { SourceFailure } from "../../application/source-failure.ts";
import type { SourceOperationSettlement } from "../../application/source-operation-settlement.ts";
import { defaultPreparationCapacity, FairAdmission } from "../../application/admission.ts";
import {
  sourcePolicyShape,
  withSourceDefaults,
  type SourceHost,
  type WithDefaults,
} from "../../application/source-settings.ts";
import { deferred, TaskFailure } from "../../application/task-boundary.ts";
import { PostgresPreparationDiagnostics } from "./preparation-diagnostic.ts";
import { BoundedPostgresClient } from "./bounded-client.ts";
import { backendKey, sendTlsCancel } from "./tls-cancel.ts";
import { PostgresSessionInventory, type OwnedSessionSlot } from "./session-inventory.ts";

/** Default time kept free after the business statement for ROLLBACK, release and settlement. */
export const defaultPostgresCleanupReserveMs = 50;

export const postgresSourceConfigSchema = z
  .strictObject({
    id: z.string().min(1).max(128),
    serverId: z.uuid(),
    host: z.string().min(1).max(253),
    port: z.number().int().min(1).max(65535),
    database: z.string().min(1).max(63),
    user: z.string().min(1).max(63),
    password: z.string().min(1).max(512),
    servername: z.string().min(1).max(253),
    ca: z.string().min(64).max(32768),
    expectedMajor: z.union([z.literal(17), z.literal(18)]),
    rlsRelations: z
      .array(z.string().regex(/^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/u))
      .min(1)
      .max(16),
    generation: z.uuid(),
    capacity: z.number().int().min(1).max(6),
    rootReserve: z.number().int().min(0).max(5),
    /**
     * "source" keeps an unproven settlement from closing the engine; optional groups only. Such a
     * source needs its own `PhysicalOperations`, whose debt would otherwise close its other users.
     */
    failureScope: z.enum(["engine", "source"]).optional(),
    /** Concurrent identity/authorization leases; defaults to `max(1, capacity - rootReserve)`. */
    preparationCapacity: z.number().int().min(1).max(6).optional(),
    /** Leases one tenant may hold; defaults to `capacity`. The reserve and queue scale with it. */
    tenantCapacity: z.number().int().min(1).max(6).optional(),
    maxQueuedTasks: z.number().int().nonnegative().max(128),
    maxDurationMs: z.number().int().min(1).max(1500),
    cleanupMs: z.number().int().min(1).max(1000),
    /** Subtracted from the remaining task budget to form `statement_timeout` (§14.2). */
    cleanupReserveMs: z.number().int().min(1).max(200).optional(),
    ...sourcePolicyShape,
  })
  .superRefine((config, issue) => {
    for (const field of ["preparationCapacity", "tenantCapacity"] as const) {
      if ((config[field] ?? 0) > config.capacity) {
        issue.addIssue({ code: "custom", path: [field], message: "exceeds capacity" });
      }
    }
  });
export type PostgresSourceConfig = z.infer<typeof postgresSourceConfigSchema>;
/** `generation` comes from the host of `createPqe`; next to a `PhysicalOperations` it is required. */
export type PostgresSourceOptions = WithDefaults<
  PostgresSourceConfig,
  "generation" | "port" | "servername" | "cleanupMs"
>;
export interface SqlVariant {
  readonly id: string;
  readonly text: string;
  readonly parameters: Schema<readonly unknown[]>;
  readonly row: Schema<unknown>;
  readonly maxRows: number;
  readonly maxBytes: number;
}
const requestSchema = z.strictObject({
  variant: z.string().min(1).max(128),
  parameters: z.array(z.unknown()).max(64),
});
const metadataSchema = z.strictObject({
  pid: z.number().int().positive(),
  start: z.string().min(1).max(64),
});
interface PhysicalSessionBinding {
  readonly connection: PoolClient["connection"];
  readonly socket: TLSSocket;
  readonly key: Readonly<ReturnType<typeof backendKey>>;
}
interface VerifiedPhysicalSession extends PhysicalSessionBinding {
  readonly metadata: Readonly<z.infer<typeof metadataSchema>>;
  readonly identity: NonNullable<SourceSettlement["resourceIdentity"]>;
}
interface OwnedBusinessSession {
  readonly client: PoolClient;
  readonly session: VerifiedPhysicalSession;
  dispose(): void;
}
interface OwnedPostgresOperation {
  readonly settled: Promise<SourceSettlement>;
  cancel(): void;
}
interface PostgresVerification {
  readonly serverVersion: string;
  readonly driverVersion: "8.23.1";
  readonly protocol: "3.0";
}
/**
 * True when every relation in $1 exists, has row-level security enabled and forced, is not owned by
 * the session role, and is read only through tenant-scoped permissive policies: at least one
 * permissive SELECT or ALL policy applies to the session role, and every such policy has a USING
 * expression that reads `current_setting('pqe.tenant_id'...)` and is not literally `true`. A
 * permissive policy that ignores the tenant would open every row, because permissive policies are
 * combined with OR. Restrictive policies can only narrow access and are not inspected.
 */
const rlsQualifiedSql = `(SELECT count(c.oid)=cardinality($1::text[]) AND bool_and(
  c.relrowsecurity AND c.relforcerowsecurity AND c.relowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)
  AND EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive AND p.polcmd IN ('r','*')
    AND EXISTS (SELECT 1 FROM unnest(p.polroles) r(oid) WHERE r.oid=0 OR pg_has_role(current_user,r.oid,'MEMBER')))
  AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid=c.oid AND p.polpermissive AND p.polcmd IN ('r','*')
    AND EXISTS (SELECT 1 FROM unnest(p.polroles) r(oid) WHERE r.oid=0 OR pg_has_role(current_user,r.oid,'MEMBER'))
    AND (p.polqual IS NULL
      OR btrim(pg_get_expr(p.polqual,p.polrelid),' ()')='true'
      OR strpos(pg_get_expr(p.polqual,p.polrelid),'current_setting(''pqe.tenant_id''')=0)))
  FROM unnest($1::text[]) names(name) LEFT JOIN pg_class c ON c.oid=to_regclass(names.name))`;

function samePhysicalSession(left: PhysicalSessionBinding, right: PhysicalSessionBinding): boolean {
  return (
    left.connection === right.connection &&
    left.socket === right.socket &&
    left.key.pid === right.key.pid &&
    left.key.secret === right.key.secret
  );
}
const proofSchema = z.strictObject({ absent: z.boolean() });
/**
 * A backend leaves `pg_stat_activity` only when its process has finished exiting, which can lag the
 * client-side close. The absence proof repeats its query at this interval inside its own deadline;
 * only an observed absence settles.
 */
const absenceRecheckMs = 25;
const acquisitionSqlStateSchema = z.enum([
  "08000",
  "08001",
  "08003",
  "08004",
  "08006",
  "08007",
  "08P01",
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
export const postgresAcquisitionFailureMaxBytes = 4096;
export const postgresAcquisitionFailureSchema = z
  .strictObject({
    version: z.literal(1),
    requestId: z.string().regex(/^[a-zA-Z0-9._:-]{1,64}$/u),
    operationId: z.string().regex(/^[a-zA-Z0-9._:-]{1,256}$/u),
    stage: z.enum([
      "pool_checkout",
      "backend_key",
      "metadata",
      "pid_validation",
      "acquired_ack",
      "startup_policy",
    ]),
    category: z.enum([
      "pool_timeout",
      "transport",
      "postgres",
      "protocol",
      "validation",
      "authority",
      "deadline",
      "cancelled",
      "unknown",
    ]),
    sqlState: acquisitionSqlStateSchema.nullable(),
    // Monotonic timing at the original failure, before awaited physical cleanup.
    elapsedMs: z.number().min(0).max(Number.MAX_SAFE_INTEGER),
    remainingMs: z.number().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER),
    clientKnown: z.boolean(),
    identityKnown: z.boolean(),
    cancelled: z.boolean(),
    cleanupForced: z.boolean(),
  })
  .refine((record) => !record.identityKnown || record.clientKnown, {
    message: "A complete PostgreSQL identity requires a known client",
  });
export type PostgresAcquisitionFailure = Readonly<z.infer<typeof postgresAcquisitionFailureSchema>>;
interface AcquisitionFailureInput {
  readonly requestId: string;
  readonly operationId: string;
  readonly stage: PostgresAcquisitionFailure["stage"];
  readonly error: unknown;
  readonly elapsedMs: number;
  readonly remainingMs: number;
  readonly clientKnown: boolean;
  readonly identityKnown: boolean;
  readonly cancelled: boolean;
  readonly cleanupForced: boolean;
}
/**
 * §14.2: the business statement gets the remaining task budget minus the cleanup reserve, capped
 * by the adapter's maximum duration. `null` means no positive remainder: do not execute.
 */
export function businessStatementTimeoutMs(
  remainingMs: number,
  maxDurationMs: number,
  cleanupReserveMs: number,
): number | null {
  const timeout = Math.floor(Math.min(maxDurationMs, remainingMs)) - cleanupReserveMs;

  return Number.isSafeInteger(timeout) && timeout > 0 ? timeout : null;
}

/** The failure the engine's boundary reports when this kind of task reaches its own deadline. */
export function deadlineFailure(kind: CallContext["kind"]): TaskFailure {
  if (kind === "identity" || kind === "authorization") {
    return new TaskFailure("PREPARATION_TIMEOUT");
  }

  return new TaskFailure(kind === "group" ? "GROUP_TIMEOUT" : "DEADLINE_EXCEEDED");
}
function ownErrorString(error: unknown, key: "code" | "message" | "name"): string | undefined {
  try {
    const descriptor =
      typeof error === "object" && error !== null
        ? Object.getOwnPropertyDescriptor(error, key)
        : undefined;
    const value: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
    return typeof value === "string" && value.length <= 128 ? value : undefined;
  } catch {
    return undefined;
  }
}
/** Every SQLSTATE has a digit, which tells it from a Node code such as `EPIPE`. */
const sqlStatePattern = /^(?=.*[0-9])[0-9A-Z]{5}$/u;
/**
 * The caller gets a code, and the breaker a category. A `cause` goes along only when the host's own
 * code is at fault: a refused row, or a statement that the server rejects as wrong (SQLSTATE class
 * 42, such as an unknown column). Such a message names parts of the registered text and never a
 * parameter.
 */
export function callerFailure(failure: unknown): TaskFailure {
  if (failure instanceof TaskFailure) {
    const options = failure.cause === undefined ? undefined : { cause: failure.cause };
    return failure.code === "INVALID_RESULT" || failure.code === "RESPONSE_LIMIT"
      ? new SourceFailure("invalid_response", failure.code, options)
      : new TaskFailure(failure.code, options);
  }
  const sqlState = ownErrorString(failure, "code");
  if (sqlState === undefined || !sqlStatePattern.test(sqlState)) {
    return new SourceFailure("transport", "UPSTREAM_ERROR");
  }
  if (sqlState.startsWith("42") && failure instanceof Error) {
    const cause = new Error(`SQLSTATE ${sqlState}: ${failure.message.slice(0, 512)}`);
    return new SourceFailure("rejected", "UPSTREAM_ERROR", { cause });
  }
  // Connections, resources, operator intervention, system and internal errors speak about the
  // server; the other classes, such as invalid data, about one statement.
  const unhealthy = /^(?:08|53|57|58|XX)/u.test(sqlState);
  return new SourceFailure(unhealthy ? "server" : "rejected", "UPSTREAM_ERROR");
}
const startupMessages: ReadonlySet<string> = new Set([
  "Connection terminated due to connection timeout",
  "The server does not support SSL connections",
  "timeout exceeded when trying to connect",
]);
/**
 * Why a session was refused at startup, for the person who starts the process. No request sees it.
 * It holds an error code, the server's message about the account, database or schema, or the names
 * of the settings that differ. The server never repeats a password.
 */
function startupReason(failure: unknown): Error {
  const code = ownErrorString(failure, "code");
  const message = failure instanceof Error ? failure.message.slice(0, 512) : "";
  if (code !== undefined && sqlStatePattern.test(code)) {
    return new Error(`SQLSTATE ${code}${/^(?:28|3D|42)/u.test(code) ? `: ${message}` : ""}`);
  }
  if (code !== undefined && /^[0-9A-Z_]{5,64}$/u.test(code)) {
    return new Error(code);
  }
  if (/^(?:DIRECT_)?POSTGRES_[A-Z_]{1,64}$/u.test(message)) {
    const details = failure instanceof Error && failure.cause instanceof Error;
    return new Error(details ? `${message}: ${(failure.cause as Error).message}` : message);
  }
  return new Error(startupMessages.has(message) ? message : "UNKNOWN");
}
/** Names every expectation that a session does not meet. */
function sessionGuard(expected: Readonly<Record<string, boolean>>): void {
  const names = Object.entries(expected).flatMap(([name, met]) => (met ? [] : [name]));
  if (names.length) {
    throw new Error("POSTGRES_IDENTITY_OR_ROLE_GUARD", { cause: new Error(names.join(", ")) });
  }
}
/** Copies only finite server-side facts; arbitrary error properties, messages and causes are never serialized. */
export function createPostgresAcquisitionFailure(
  input: AcquisitionFailureInput,
): PostgresAcquisitionFailure {
  const code = ownErrorString(input.error, "code");
  const sqlState = acquisitionSqlStateSchema.safeParse(code);
  const message = ownErrorString(input.error, "message");
  const name = ownErrorString(input.error, "name");
  let category: PostgresAcquisitionFailure["category"] = "unknown";
  if (sqlState.success) {
    category = "postgres";
  } else if (code === "CANCELLED") {
    category = "cancelled";
  } else if (
    ["DEADLINE_EXCEEDED", "GROUP_TIMEOUT", "PREPARATION_TIMEOUT", "UPSTREAM_TIMEOUT"].includes(
      code ?? "",
    )
  ) {
    category = "deadline";
  } else if (
    [
      "OVERLOADED",
      "GENERATION_FENCED",
      "STALE_AUTHORITY_EPOCH",
      "CONTROL_REJECTED",
      "CONTROL_UNAVAILABLE",
    ].includes(code ?? "")
  ) {
    category = "authority";
  } else if (
    [
      "ECONNRESET",
      "ECONNREFUSED",
      "EPIPE",
      "ENETUNREACH",
      "EHOSTUNREACH",
      "ENOTFOUND",
      "ETIMEDOUT",
      "ERR_TLS_CERT_ALTNAME_INVALID",
      "CERT_HAS_EXPIRED",
    ].includes(code ?? "")
  ) {
    category = "transport";
  } else if (
    message === "timeout exceeded when trying to connect" ||
    message === "Connection terminated due to connection timeout"
  ) {
    category = "pool_timeout";
  } else if (
    [
      "DIRECT_POSTGRES_BACKEND_REQUIRED",
      "POSTGRES_SESSION_CHANGED",
      "POSTGRES_SESSION_UNVERIFIED",
      "POSTGRES_IDENTITY_OR_ROLE_GUARD",
      "POSTGRES_FORCE_RLS_GUARD",
    ].includes(message ?? "")
  ) {
    category = "protocol";
  } else if (name === "ZodError" || name === "$ZodError") {
    category = "validation";
  }
  return snapshot(
    postgresAcquisitionFailureSchema,
    {
      version: 1,
      requestId: input.requestId,
      operationId: input.operationId,
      stage: input.stage,
      category,
      sqlState: sqlState.success ? sqlState.data : null,
      elapsedMs: input.elapsedMs,
      remainingMs: input.remainingMs,
      clientKnown: input.clientKnown,
      identityKnown: input.identityKnown,
      cancelled: input.cancelled,
      cleanupForced: input.cleanupForced,
    },
    postgresAcquisitionFailureMaxBytes,
  );
}
export class PostgresSource implements SourceAdapter {
  readonly kind = "postgres";
  readonly cancellation = "active_cancel";
  readonly capacityScope = "local_and_remote";
  readonly maxBatchSize = 50;
  readonly id: string;
  readonly capacity: number;
  readonly rootReserve: number;
  readonly failureScope: "engine" | "source";
  readonly preparationCapacity: number;
  readonly tenantCapacity: number;
  readonly maxQueuedTasks: number;
  readonly maxDurationMs: number;
  readonly cleanupReserveMs: number;
  readonly optionalAdmission: NonNullable<SourceAdapter["optionalAdmission"]>;
  readonly breaker?: NonNullable<SourceAdapter["breaker"]>;
  #config: PostgresSourceConfig;
  #pool: Pool;
  #probe: Pool;
  #inventory: PostgresSessionInventory<OwnedBusinessSession>;
  #operations = new Set<OwnedPostgresOperation>();
  #businessClients = new Set<PoolClient>();
  #borrowedBusinessClients = new Set<PoolClient>();
  #sessions = new WeakMap<PoolClient, VerifiedPhysicalSession>();
  #variants = new Map<string, SqlVariant>();
  #physical: PhysicalOperations;
  #probeGate: FairAdmission;
  #cancelRequests = 0;
  #verified = false;
  #verificationPromise: Promise<PostgresVerification> | undefined;
  #verificationResult: PostgresVerification | undefined;
  #closing = false;
  #closePromise: Promise<void> | undefined;
  #active = 0;
  #cancelActive = 0;
  #debt = 0;
  #firstAcquisitionFailure: PostgresAcquisitionFailure | null = null;
  #preparationDiagnostics = new PostgresPreparationDiagnostics();
  #business = 0;
  #businessByKind = {
    identity: 0,
    authorization: 0,
    root: 0,
    group: 0,
    startup: 0,
    cancel: 0,
    probe: 0,
  };
  #controls = 0;
  constructor(
    raw: PostgresSourceOptions,
    variants: readonly SqlVariant[],
    host: PhysicalOperations | SourceHost,
  ) {
    const physical =
      host instanceof PhysicalOperations
        ? host
        : new PhysicalOperations(host.authority, host.clock, host.generation);
    this.#physical = physical;
    this.#probeGate = new FairAdmission(1, 6, 0, physical.clock);
    const config = postgresSourceConfigSchema.parse(
      withSourceDefaults(raw, {
        capacity: 6,
        port: 5432,
        servername: raw.host,
        cleanupMs: 1000,
        ...("generation" in host ? { generation: host.generation } : {}),
      }),
    );
    this.#config = Object.freeze(config);
    this.id = config.id;
    this.capacity = config.capacity;
    this.rootReserve = config.rootReserve;
    this.failureScope = config.failureScope ?? "engine";
    this.preparationCapacity =
      config.preparationCapacity ?? defaultPreparationCapacity(config.capacity, config.rootReserve);
    this.tenantCapacity = config.tenantCapacity ?? config.capacity;
    this.maxQueuedTasks = config.maxQueuedTasks;
    this.maxDurationMs = config.maxDurationMs;
    this.cleanupReserveMs = config.cleanupReserveMs ?? defaultPostgresCleanupReserveMs;
    this.optionalAdmission = config.optionalAdmission ?? "queue";
    if (config.breaker) {
      this.breaker = config.breaker;
    }
    this.#inventory = new PostgresSessionInventory(
      config.capacity,
      config.maxQueuedTasks,
      config.rootReserve,
      physical.clock,
      this.preparationCapacity,
    );
    for (const variant of variants) {
      if (
        this.#variants.has(variant.id) ||
        !/^[a-zA-Z0-9._:-]{1,128}$/u.test(variant.id) ||
        !Number.isSafeInteger(variant.maxRows) ||
        variant.maxRows <= 0 ||
        variant.maxRows > 50 ||
        !Number.isSafeInteger(variant.maxBytes) ||
        variant.maxBytes <= 0 ||
        variant.maxBytes > 65536 ||
        variant.text.length > 16384 ||
        !/^\s*(SELECT|WITH)\s/iu.test(variant.text) ||
        variant.text.includes(";")
      ) {
        throw new Error("INVALID_SQL_VARIANT");
      }
      this.#variants.set(variant.id, Object.freeze({ ...variant }));
    }
    const options: PoolConfig = {
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.user,
      password: config.password,
      ssl: {
        ca: config.ca,
        servername: config.servername,
        rejectUnauthorized: true,
        minVersion: "TLSv1.2",
      },
      Client: BoundedPostgresClient,
      application_name: `pqe.pro.${config.generation}`,
      max: config.capacity,
      min: config.capacity,
      connectionTimeoutMillis: 250,
      idleTimeoutMillis: 10000,
      statement_timeout: config.maxDurationMs,
      options:
        "-c default_transaction_read_only=on -c idle_in_transaction_session_timeout=1500 -c transaction_timeout=2500 -c timezone=UTC",
    };
    this.#pool = new Pool(options);
    this.#probe = new Pool({
      ...options,
      max: 1,
      min: 1,
      application_name: `pqe.probe.${config.generation}`,
      statement_timeout: 200,
      query_timeout: 300,
    });
    this.#pool.on("error", () => {
      this.#verified = false;
    });
    this.#probe.on("error", () => {
      this.#verified = false;
    });
  }
  snapshot() {
    const pool = this.#inventory.snapshot();

    return Object.freeze({
      verified: this.#verified,
      active: this.#active,
      cancelActive: this.#cancelActive,
      cancelRequests: this.#cancelRequests,
      physicalControls: this.#physical.snapshot(),
      debt: this.#debt,
      firstAcquisitionFailure: this.#firstAcquisitionFailure,
      preparationDiagnostics: this.#preparationDiagnostics.snapshot(),
      businessStatements: this.#business,
      businessByKind: Object.freeze({ ...this.#businessByKind }),
      controlStatements: this.#controls,
      pool: Object.freeze({
        ...pool,
        total: Math.max(pool.total, this.#pool.totalCount, this.#businessClients.size),
      }),
      probe: {
        total: this.#probe.totalCount,
        idle: this.#probe.idleCount,
        queued: this.#probe.waitingCount,
      },
    });
  }
  async verify(): Promise<PostgresVerification> {
    if (this.#closing || this.#active || this.#inventory.active || !this.#physical.healthy) {
      throw new Error("POSTGRES_VERIFICATION_OWNERSHIP_REQUIRED");
    }
    if (this.#verificationPromise) {
      return await this.#verificationPromise;
    }
    if (this.#verificationResult) {
      if (!this.healthy() || this.#inventory.values().length !== this.capacity) {
        throw new Error("POSTGRES_NOT_READY");
      }

      for (const owned of this.#inventory.values()) {
        this.#assertOwnedSession(owned);
      }

      return this.#verificationResult;
    }
    if (this.#inventory.values().length !== 0) {
      throw new Error("POSTGRES_STARTUP_UNCONFIRMED");
    }

    this.#verified = false;
    const original = this.#verifyPools();
    this.#verificationPromise = original;
    try {
      const verified = await original;
      this.#verificationResult = verified;
      this.#verified = true;
      return verified;
    } finally {
      this.#verificationPromise = undefined;
    }
  }

  async #verifyPools(): Promise<PostgresVerification> {
    const held: PoolClient[] = [];
    const business: PoolClient[] = [];
    const ownedBusiness: OwnedBusinessSession[] = [];
    let verified: PostgresVerification | undefined;
    let complete = false;
    try {
      for (const target of [
        { pool: this.#pool, capacity: this.capacity },
        { pool: this.#probe, capacity: 1 },
      ]) {
        for (let index = 0; index < target.capacity; index++) {
          if (this.#closing) {
            throw new TaskFailure("CANCELLED");
          }

          const result = await this.#physical.run(
            this.id,
            "startup",
            1500,
            async (context) => await this.#verifyControl(target.pool, context, held),
          );
          if ("error" in result) {
            throw result.error;
          }
          if (target.pool === this.#pool) {
            const client = held.at(-1);
            if (!client || business.includes(client)) {
              throw new Error("POSTGRES_READINESS_DUPLICATE_SESSION");
            }

            business.push(client);
          }

          if (verified && result.value.serverVersion !== verified.serverVersion) {
            throw new Error("POSTGRES_SESSION_VERSION_CHANGED");
          }

          verified = result.value;
        }
      }

      if (!verified) {
        throw new Error("POSTGRES_STARTUP_UNCONFIRMED");
      }

      for (const client of held) {
        const binding = this.#sessionBinding(client);
        if (!this.#cachedSession(client, binding)) {
          throw new Error("POSTGRES_READINESS_SESSION_CHANGED");
        }
      }

      for (const client of business) {
        ownedBusiness.push(this.#ownBusinessSession(client));
      }

      this.#inventory.seed(ownedBusiness);

      complete = true;
      return verified;
    } finally {
      if (!complete) {
        for (const owned of ownedBusiness) {
          owned.dispose();
        }
      }

      // Business checkouts stay owned by the inventory; the probe returns to its separate pool.
      for (const client of held) {
        if (complete && business.includes(client)) {
          continue;
        }

        if (!complete) {
          this.#sessions.delete(client);
        }
        client.release(!complete);
        if (!complete) {
          this.#businessClients.delete(client);
        }
      }
    }
  }

  async #verifyControl(
    pool: Pool,
    context: SourceContext,
    held: PoolClient[],
  ): Promise<PhysicalResult<PostgresVerification>> {
    const startedAt = context.clock.now();
    let client: PoolClient | undefined;
    let acquisitionStage: PostgresAcquisitionFailure["stage"] = "pool_checkout";
    let safe = false;
    let cleanupForced = false;
    let stop: (() => void) | undefined;
    let identity: z.infer<typeof metadataSchema> | undefined;
    try {
      const checkedOut = await pool.connect();
      client = checkedOut;
      if (pool === this.#pool) {
        this.#businessClients.add(client);
      }
      acquisitionStage = "backend_key";
      const binding = this.#sessionBinding(client);
      stop = context.clock.schedule(
        () => {
          cleanupForced = true;
          this.#sessions.delete(checkedOut);
          binding.socket.destroy(new Error("POSTGRES_STARTUP_DEADLINE"));
        },
        Math.max(1, context.remainingMs()),
      );
      context.throwIfExpired();

      this.#controls++;
      acquisitionStage = "metadata";
      const result = await client.query<Record<string, unknown>>(
        `SELECT pg_backend_pid() AS pid,(SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid()) AS "backendStart",current_database() AS database, current_user AS role, current_setting('server_version_num')::integer AS version, current_setting('server_version') AS "serverVersion", current_setting('transaction_read_only') AS readonly, (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker, rolsuper, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname=current_user`,
      );
      const row = result.rows[0];
      const config = this.#config;
      acquisitionStage = "pid_validation";
      const observed = this.#validatedPhysicalMetadata(client, binding, row);
      identity = observed.metadata;
      acquisitionStage = "acquired_ack";
      await context.acquired(this.#resourceIdentity(identity));
      acquisitionStage = "startup_policy";
      context.throwIfExpired();
      this.#assertSessionRole(row);
      this.#controls++;
      const relations = (
        await client.query<Record<string, unknown>>({
          text: `SELECT ${rlsQualifiedSql} AS qualified`,
          values: [config.rlsRelations],
        })
      ).rows[0];
      if (relations?.qualified !== true) {
        throw new Error("POSTGRES_FORCE_RLS_GUARD", {
          cause: new Error(`one of ${config.rlsRelations.join(", ")}`),
        });
      }
      context.throwIfExpired();
      this.#rememberSession(client, binding, identity);
      held.push(client);
      safe = true;
      return {
        state: "settled",
        value: { serverVersion: observed.serverVersion, driverVersion: "8.23.1", protocol: "3.0" },
      };
    } catch (error) {
      const failedAt = context.clock.now();
      this.#recordAcquisitionFailure(
        context,
        { elapsedMs: failedAt - startedAt, remainingMs: context.deadlineAtMs - failedAt },
        acquisitionStage,
        error,
        {
          clientKnown: client !== undefined,
          identityKnown: identity !== undefined,
          cancelled: context.signal.aborted,
          cleanupForced,
        },
      );

      if (client) {
        this.#sessions.delete(client);
      }

      return {
        state: "debt",
        error: new TaskFailure("POSTGRES_STARTUP_UNCONFIRMED", { cause: startupReason(error) }),
      };
    } finally {
      stop?.();
      if (client && !safe) {
        client.release(true);
        this.#businessClients.delete(client);
      }
    }
  }
  healthy(): boolean {
    return this.#verified && !this.#closing && this.#debt === 0 && this.#physical.healthy;
  }
  #sessionBinding(client: PoolClient): PhysicalSessionBinding {
    try {
      const socket: unknown = Reflect.get(client.connection, "stream");
      if (
        !(client instanceof BoundedPostgresClient) ||
        client.transportFailed ||
        Reflect.get(client, "_ending") !== false ||
        Reflect.get(client, "_ended") !== false ||
        Reflect.get(client, "_queryable") !== true ||
        !(socket instanceof TLSSocket) ||
        !socket.authorized ||
        socket.destroyed ||
        socket.closed ||
        socket.readableEnded ||
        socket.writableEnded
      ) {
        throw new Error("POSTGRES_SESSION_UNVERIFIED");
      }
      return Object.freeze({
        connection: client.connection,
        socket,
        key: Object.freeze(backendKey(client)),
      });
    } catch (error) {
      this.#sessions.delete(client);
      throw error;
    }
  }
  #cachedSession(
    client: PoolClient,
    binding: PhysicalSessionBinding,
  ): VerifiedPhysicalSession | undefined {
    const session = this.#sessions.get(client);
    if (session && !samePhysicalSession(session, binding)) {
      this.#sessions.delete(client);
      throw new Error("POSTGRES_SESSION_CHANGED");
    }
    return session;
  }
  #validatedPhysicalMetadata(
    client: PoolClient,
    binding: PhysicalSessionBinding,
    row: Record<string, unknown> | undefined,
  ): {
    readonly metadata: z.infer<typeof metadataSchema>;
    readonly serverVersion: string;
  } {
    const config = this.#config;
    sessionGuard({
      database: row?.database === config.database,
      user: row?.role === config.user,
      serverId: row?.marker === config.serverId,
      expectedMajor:
        typeof row?.version === "number" &&
        Math.floor(row.version / 10000) === config.expectedMajor,
    });
    if (typeof row?.serverVersion !== "string") {
      throw new Error("POSTGRES_IDENTITY_OR_ROLE_GUARD");
    }
    const metadata = metadataSchema.parse({ pid: row.pid, start: row.backendStart });
    if (!samePhysicalSession(binding, this.#sessionBinding(client))) {
      throw new Error("POSTGRES_SESSION_CHANGED");
    }
    if (metadata.pid !== binding.key.pid) {
      throw new Error("DIRECT_POSTGRES_BACKEND_REQUIRED");
    }
    return { metadata, serverVersion: row.serverVersion };
  }
  #assertSessionRole(row: Record<string, unknown> | undefined): void {
    sessionGuard({
      "read-only transactions": row?.readonly === "on",
      NOSUPERUSER: row?.rolsuper === false,
      NOBYPASSRLS: row?.rolbypassrls === false,
      NOCREATEDB: row?.rolcreatedb === false,
      NOCREATEROLE: row?.rolcreaterole === false,
    });
  }
  #resourceIdentity(
    metadata: z.infer<typeof metadataSchema>,
  ): NonNullable<SourceSettlement["resourceIdentity"]> {
    return Object.freeze({
      serverId: this.#config.serverId,
      database: this.#config.database,
      role: this.#config.user,
      pid: metadata.pid,
      backendStart: metadata.start,
      generation: this.#config.generation,
    });
  }
  #rememberSession(
    client: PoolClient,
    binding: PhysicalSessionBinding,
    metadata: z.infer<typeof metadataSchema>,
  ): VerifiedPhysicalSession {
    if (!samePhysicalSession(binding, this.#sessionBinding(client))) {
      this.#sessions.delete(client);
      throw new Error("POSTGRES_SESSION_CHANGED");
    }
    const previous = this.#cachedSession(client, binding);
    if (
      metadata.pid !== binding.key.pid ||
      (previous &&
        (previous.metadata.pid !== metadata.pid || previous.metadata.start !== metadata.start))
    ) {
      this.#sessions.delete(client);
      throw new Error("DIRECT_POSTGRES_BACKEND_REQUIRED");
    }
    const session = Object.freeze({
      ...binding,
      metadata: Object.freeze({ ...metadata }),
      identity: this.#resourceIdentity(metadata),
    });
    this.#sessions.set(client, session);
    return session;
  }
  #assertOwnedSession(owned: OwnedBusinessSession): VerifiedPhysicalSession {
    try {
      const binding = this.#sessionBinding(owned.client);
      const session = this.#cachedSession(owned.client, binding);
      if (
        !session ||
        session !== owned.session ||
        session.identity.generation !== this.#config.generation ||
        session.identity.serverId !== this.#config.serverId ||
        session.identity.database !== this.#config.database ||
        session.identity.role !== this.#config.user ||
        session.identity.pid !== session.metadata.pid ||
        session.identity.backendStart !== session.metadata.start
      ) {
        throw new Error("POSTGRES_SESSION_CHANGED");
      }

      return session;
    } catch (error) {
      this.#verified = false;
      throw error;
    }
  }
  #ownBusinessSession(client: PoolClient): OwnedBusinessSession {
    const binding = this.#sessionBinding(client);
    const session = this.#cachedSession(client, binding);
    if (!session) {
      throw new Error("POSTGRES_SESSION_UNVERIFIED");
    }

    const failed = () => {
      // Borrowed transport failures remain owned by original cleanup and exact absence proof.
      if (!this.#borrowedBusinessClients.has(client)) {
        this.#verified = false;
      }
    };
    client.on("error", failed);
    client.on("end", failed);
    let disposed = false;

    return Object.freeze({
      client,
      session,
      dispose() {
        if (disposed) {
          return;
        }

        disposed = true;
        client.removeListener("error", failed);
        client.removeListener("end", failed);
      },
    });
  }
  #retainBusinessSession(
    slot: OwnedSessionSlot<OwnedBusinessSession> | undefined,
    client: PoolClient,
  ): void {
    if (!slot) {
      throw new Error("POSTGRES_INVENTORY_SLOT_MISSING");
    }
    if (slot.value) {
      this.#assertOwnedSession(slot.value);
      return;
    }

    const owned = this.#ownBusinessSession(client);
    try {
      slot.adopt(owned);
    } catch (error) {
      owned.dispose();
      throw error;
    }
  }
  async reserve(context: CallContext): Promise<SourceReservation> {
    context.throwIfExpired();
    if (!this.healthy()) {
      throw new Error("POSTGRES_NOT_READY");
    }

    const slot = await this.#inventory.reserve(context);
    try {
      context.throwIfExpired();
      if (!this.healthy()) {
        throw new Error("POSTGRES_NOT_READY");
      }

      const session = slot.value ? this.#assertOwnedSession(slot.value) : undefined;
      let started = false;

      return Object.freeze({
        ...(session ? { registeredIdentity: session.identity } : {}),
        start: (input: unknown, operationContext: SourceContext) => {
          if (
            started ||
            operationContext.requestId !== context.requestId ||
            operationContext.operationId !== context.operationId ||
            operationContext.kind !== context.kind ||
            operationContext.tenantId !== context.tenantId ||
            operationContext.deadlineAtMs !== context.deadlineAtMs ||
            operationContext.clock !== context.clock
          ) {
            throw new Error("POSTGRES_RESERVATION_CONTEXT_REJECTED");
          }

          started = true;
          return this.#start(input, operationContext, slot, session?.identity);
        },
        release: () => slot.release(),
      });
    } catch (error) {
      slot.release();
      throw error;
    }
  }
  #recordAcquisitionFailure(
    context: SourceContext,
    timing: Pick<PostgresAcquisitionFailure, "elapsedMs" | "remainingMs"> | undefined,
    stage: PostgresAcquisitionFailure["stage"],
    error: unknown,
    state: Pick<
      PostgresAcquisitionFailure,
      "clientKnown" | "identityKnown" | "cancelled" | "cleanupForced"
    >,
  ): void {
    if (
      this.#firstAcquisitionFailure !== null ||
      (state.identityKnown && context.kind !== "startup") ||
      timing === undefined
    ) {
      return;
    }
    try {
      this.#firstAcquisitionFailure = createPostgresAcquisitionFailure({
        requestId: context.requestId,
        operationId: context.operationId,
        stage,
        error,
        ...timing,
        ...state,
      });
    } catch {
      /* Diagnostic rejection cannot alter acquisition ownership or cleanup. */
    }
  }
  start(raw: unknown, context: SourceContext): SourceOperation {
    return this.#start(raw, context);
  }
  #start(
    raw: unknown,
    context: SourceContext,
    reservedSlot?: OwnedSessionSlot<OwnedBusinessSession>,
    registeredIdentity?: Readonly<Record<string, string | number>>,
  ): SourceOperation {
    const preparation = this.#preparationDiagnostics.begin(context);
    let variant: SqlVariant;
    let parameters: readonly unknown[];
    try {
      context.throwIfExpired();
      if (!this.healthy()) {
        throw new Error("POSTGRES_NOT_READY");
      }
      const request = requestSchema.parse(raw);
      const selected = this.#variants.get(request.variant);
      if (!selected) {
        throw new Error("UNKNOWN_SQL_VARIANT");
      }
      variant = selected;
      parameters = snapshot(variant.parameters, request.parameters, 16384);
      reservedSlot?.borrow();
    } catch (error) {
      preparation.fail();
      preparation.finish("settled");
      throw error;
    }
    const result = deferred<unknown>();
    const settlement = deferred<SourceOperationSettlement>();
    let rejectResult: (error: unknown) => void = () => {
      throw new Error("UNINITIALIZED_OPERATION");
    };
    const resultPromise = new Promise<unknown>((resolve, reject) => {
      rejectResult = reject;
      void result.promise.then(resolve);
    });
    let client: PoolClient | undefined;
    // Direct starts own their inventory wait. Cancellation of this local wait
    // must not imply that any subsequently acquired backend has stopped.
    const checkout = reservedSlot ? undefined : new AbortController();
    let slot = reservedSlot;
    let slotBorrowed = reservedSlot !== undefined;
    let acquisitionAttempted = false;
    let key: ReturnType<typeof backendKey> | undefined;
    let metadata: z.infer<typeof metadataSchema> | undefined;
    let resourceIdentity: SourceSettlement["resourceIdentity"];
    let acquisitionStartedAt: number | undefined;
    try {
      acquisitionStartedAt = context.clock.now();
    } catch {
      /* A diagnostic clock read cannot reject an owned acquisition. */
    }
    let acquisitionFailureTiming:
      Pick<PostgresAcquisitionFailure, "elapsedMs" | "remainingMs"> | undefined;
    let acquisitionStage: PostgresAcquisitionFailure["stage"] = "pool_checkout";
    let businessActive = false;
    let cancelled = false;
    let cancelPromise: Promise<void> | undefined;
    let forced = false;
    let cancelDebt = false;
    let debtRecorded = false;
    const retainDebt = () => {
      if (!debtRecorded) {
        debtRecorded = true;
        this.#debt++;
      }

      this.#verified = false;
    };
    const stopped = () => cancelled || forced;
    const cancel = () => {
      preparation.stop();
      cancelled = true;
      checkout?.abort(
        context.signal.aborted ? context.signal.reason : new TaskFailure("CANCELLED"),
      );
      if (businessActive && client && key && !cancelPromise) {
        this.#cancelActive++;
        const cancelKey = key;
        cancelPromise = this.#physical
          .run(this.id, "cancel", 500, async () => {
            // Intent admission may outlive the query; never cancel a later control statement.
            if (!businessActive) {
              return { state: "settled", value: undefined };
            }
            this.#cancelRequests++;
            try {
              await sendTlsCancel(this.#config, cancelKey, 250, this.#physical.clock);
              return { state: "settled", value: undefined };
            } catch {
              return { state: "debt", error: new TaskFailure("CANCEL_TRANSPORT_UNCONFIRMED") };
            }
          })
          .then((outcome) => {
            cancelDebt = outcome.state === "debt";
            if ("error" in outcome) {
              throw outcome.error;
            }
          })
          .finally(() => {
            this.#cancelActive--;
          });
        void cancelPromise.catch(() => {
          /* Independent observation, not cancel transport, proves settlement. */
        });
      }
    };
    const abort = () => cancel();
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) {
      cancel();
    }
    const owner: OwnedPostgresOperation = { settled: settlement.promise, cancel };
    this.#operations.add(owner);
    void settlement.promise.then(() => {
      this.#operations.delete(owner);
    });

    this.#active++;
    let workFinished = false;
    let stopCleanup: (() => void) | undefined;
    const finishOwnedWork = () => {
      if (workFinished) {
        return;
      }

      workFinished = true;
      try {
        stopCleanup?.();
      } finally {
        if (client) {
          this.#borrowedBusinessClients.delete(client);
        }

        context.signal.removeEventListener("abort", abort);
        this.#active--;
      }
    };

    queueMicrotask(() => {
      void (async () => {
        let value: unknown;
        let failure: unknown;
        let remoteSettled = false;
        stopCleanup = context.clock.schedule(
          () => {
            preparation.stop();
            forced = true;
            if (client) {
              this.#sessions.delete(client);
              slot?.value?.dispose();
            }
            const socket: unknown = client && Reflect.get(client.connection, "stream");
            if (socket instanceof TLSSocket) {
              socket.destroy(new Error("POSTGRES_CLEANUP_CUTOFF"));
            }
          },
          Math.max(1, context.deadlineAtMs - context.clock.now() + this.#config.cleanupMs),
        );
        try {
          preparation.enter("pool_checkout");
          preparation.mark("poolCheckoutStartMs");
          try {
            if (!slot) {
              slot = await this.#inventory.reserve({
                ...context,
                signal: checkout?.signal ?? context.signal,
              });
              slot.borrow();
              slotBorrowed = true;
            }

            context.throwIfExpired();
            if (!this.healthy() || stopped()) {
              throw new TaskFailure("CANCELLED");
            }

            const owned = slot.value;
            if (owned) {
              client = owned.client;
              this.#borrowedBusinessClients.add(client);
              this.#assertOwnedSession(owned);
            } else {
              slot.beginCreation();
              acquisitionAttempted = true;
              client = await this.#pool.connect();
              this.#businessClients.add(client);
              this.#borrowedBusinessClients.add(client);
              if (forced) {
                const socket: unknown = Reflect.get(client.connection, "stream");
                if (socket instanceof TLSSocket) {
                  socket.destroy(new Error("POSTGRES_CLEANUP_CUTOFF"));
                }

                throw new TaskFailure("CANCELLED");
              }
            }
          } finally {
            preparation.mark("poolCheckoutEndMs");
          }
          acquisitionStage = "backend_key";
          const binding = this.#sessionBinding(client);
          key = binding.key;
          let session = this.#cachedSession(client, binding);
          preparation.cache(session !== undefined);
          if (!session) {
            this.#controls++;
            acquisitionStage = "metadata";
            preparation.enter("metadata");
            try {
              let row: Record<string, unknown> | undefined;
              try {
                row = (
                  await client.query<Record<string, unknown>>({
                    text: `SELECT pg_backend_pid() AS pid,(SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid()) AS "backendStart",
                  current_database() AS database,current_user AS role,current_setting('server_version_num')::integer AS version,
                  current_setting('server_version') AS "serverVersion",current_setting('transaction_read_only') AS readonly,
                  (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,
                  rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,
                  ${rlsQualifiedSql} AS qualified
                  FROM pg_roles WHERE rolname=current_user`,
                    values: [this.#config.rlsRelations],
                  })
                ).rows[0];
              } finally {
                preparation.mark("metadataEndMs");
              }
              acquisitionStage = "pid_validation";
              const observed = this.#validatedPhysicalMetadata(client, binding, row);
              // Physical identity remains known if a subsequent role/RLS policy check fails.
              metadata = observed.metadata;
              resourceIdentity = this.#resourceIdentity(observed.metadata);
              this.#assertSessionRole(row);
              if (row?.qualified !== true) {
                throw new Error("POSTGRES_FORCE_RLS_GUARD");
              }
            } catch (error) {
              this.#verified = false;
              throw error;
            }
          }
          if (session) {
            metadata = session.metadata;
            resourceIdentity = session.identity;
          }
          if (!metadata || !resourceIdentity) {
            throw new Error("POSTGRES_SESSION_UNVERIFIED");
          }
          acquisitionStage = "acquired_ack";
          preparation.enter("acquired_ack");
          try {
            await context.acquired(resourceIdentity);
          } finally {
            preparation.mark("acquiredAckEndMs");
          }
          session ??= this.#rememberSession(client, binding, metadata);
          if (
            !samePhysicalSession(session, this.#sessionBinding(client)) ||
            this.#cachedSession(client, binding) !== session
          ) {
            throw new Error("POSTGRES_SESSION_CHANGED");
          }

          context.throwIfExpired();
          if (stopped()) {
            throw new TaskFailure("CANCELLED");
          }
          this.#controls++;
          preparation.enter("begin");
          try {
            await client.query("BEGIN READ ONLY");
          } finally {
            preparation.mark("beginEndMs");
          }
          context.throwIfExpired();
          if (stopped()) {
            throw new TaskFailure("CANCELLED");
          }
          const statementTimeoutMs = businessStatementTimeoutMs(
            context.remainingMs(),
            this.maxDurationMs,
            this.cleanupReserveMs,
          );
          if (statementTimeoutMs === null) {
            throw deadlineFailure(context.kind);
          }

          this.#controls++;
          preparation.enter("tenant_scope");
          try {
            await client.query({
              text: `SELECT set_config('pqe.tenant_id',$1,true),set_config('statement_timeout',$2,true),set_config('lock_timeout',$3,true),set_config('idle_in_transaction_session_timeout','1500',true),set_config('transaction_timeout','2500',true)`,
              values: [
                context.tenantId,
                String(statementTimeoutMs),
                String(Math.min(statementTimeoutMs, 200)),
              ],
            });
          } finally {
            preparation.mark("tenantScopeEndMs");
          }
          context.throwIfExpired();
          if (stopped()) {
            throw new TaskFailure("CANCELLED");
          }
          // The settings round trip consumed budget: never start SQL inside the cleanup reserve.
          if (
            businessStatementTimeoutMs(
              context.remainingMs(),
              this.maxDurationMs,
              this.cleanupReserveMs,
            ) === null
          ) {
            throw deadlineFailure(context.kind);
          }
          if (
            !samePhysicalSession(session, this.#sessionBinding(client)) ||
            this.#cachedSession(client, binding) !== session
          ) {
            throw new Error("POSTGRES_SESSION_CHANGED");
          }

          this.#business++;
          this.#businessByKind[context.kind]++;
          businessActive = true;
          preparation.enter("business");
          preparation.mark("businessDispatchMs");
          try {
            value = await this.#rows(client, variant, parameters, cancel);
          } catch (error) {
            // Without our CancelRequest, 57014 is the statement_timeout derived from this deadline.
            if (ownErrorString(error, "code") === "57014") {
              throw cancelled ? new TaskFailure("CANCELLED") : deadlineFailure(context.kind);
            }
            throw error;
          } finally {
            preparation.mark("businessEndMs");
            businessActive = false;
          }
          // A sent cancel may arrive after SQL ends. Settle its transport before sending ROLLBACK.
          await Promise.allSettled(cancelPromise ? [cancelPromise] : []);
          this.#controls++;
          preparation.enter("rollback");
          await client.query("ROLLBACK");
          preparation.mark("rollbackEndMs");
          remoteSettled = true;
          context.throwIfExpired();
        } catch (error) {
          preparation.fail();
          failure = error;
          try {
            if (acquisitionStartedAt !== undefined) {
              const failedAt = context.clock.now();
              acquisitionFailureTiming = {
                elapsedMs: failedAt - acquisitionStartedAt,
                remainingMs: context.deadlineAtMs - failedAt,
              };
            }
          } catch {
            /* Never substitute cleanup-completion time for unavailable failure-time facts. */
          }
        } finally {
          try {
            if (client) {
              await Promise.allSettled(cancelPromise ? [cancelPromise] : []);
              if (!remoteSettled && !forced) {
                try {
                  this.#controls++;
                  preparation.enter("rollback");
                  await client.query("ROLLBACK");
                  preparation.mark("rollbackEndMs");
                  remoteSettled = !cancelled;
                } catch {
                  /* Destroy and independently observe below. */
                }
              }

              preparation.enter("cleanup");
              let destroy = cancelled || forced || failure !== undefined || !remoteSettled;
              if (!destroy) {
                try {
                  this.#retainBusinessSession(slot, client);
                } catch (error) {
                  failure ??= error;
                  destroy = true;
                }
              }
              if (destroy) {
                const owned = slot?.discard();
                owned?.dispose();
                this.#sessions.delete(client);
                client.release(true);
                this.#businessClients.delete(client);
                remoteSettled = metadata !== undefined && (await this.#absent(metadata));
              }
              if (cancelDebt) {
                remoteSettled = false;
              }
            } else if (!acquisitionAttempted) {
              // A rejected local reservation has not opened or used a remote connection.
              remoteSettled = true;
            }
          } finally {
            finishOwnedWork();
          }
          let localDispatch: SourceOperationSettlement["localDispatch"];

          if (remoteSettled && !client && !acquisitionAttempted && registeredIdentity) {
            localDispatch = Object.freeze({
              state: "not_started",
              resourceIdentity: registeredIdentity,
            });
          }

          const report: SourceOperationSettlement = {
            state: remoteSettled ? "settled" : "debt",
            unknownRemoteOutcomes: 0,
            ...(resourceIdentity ? { resourceIdentity } : {}),
            ...(localDispatch ? { localDispatch } : {}),
          };
          if (!remoteSettled) {
            this.#recordAcquisitionFailure(
              context,
              acquisitionFailureTiming,
              acquisitionStage,
              failure,
              {
                clientKnown: client !== undefined,
                identityKnown: resourceIdentity !== undefined,
                cancelled,
                cleanupForced: forced,
              },
            );
            retainDebt();
          } else if (slot) {
            if (slotBorrowed) {
              slot.settled();
            }
            if (!reservedSlot || !slotBorrowed) {
              slot.release();
            }
          }
          // Direct cancel and close do not abort the caller's signal. SQL may have won
          // the race with the cancel transport, but its value is no longer eligible.
          if (cancelled && failure === undefined) {
            failure = new TaskFailure("CANCELLED");
            preparation.fail();
          }
          preparation.finish(report.state);
          settlement.resolve(report);
          if (failure !== undefined || !remoteSettled) {
            rejectResult(callerFailure(failure));
          } else {
            result.resolve(value);
          }
        }
      })().catch((error: unknown) => {
        finishOwnedWork();
        preparation.fail();
        preparation.finish("debt");
        retainDebt();
        this.#recordAcquisitionFailure(context, acquisitionFailureTiming, acquisitionStage, error, {
          clientKnown: client !== undefined,
          identityKnown: resourceIdentity !== undefined,
          cancelled,
          cleanupForced: forced,
        });
        rejectResult(error);
        settlement.resolve({
          state: "debt",
          unknownRemoteOutcomes: 0,
          ...(resourceIdentity ? { resourceIdentity } : {}),
        });
      });
    });
    return { result: resultPromise, settled: settlement.promise, cancel };
  }
  async #rows(
    client: PoolClient,
    variant: SqlVariant,
    parameters: readonly unknown[],
    cancel: () => void,
  ): Promise<readonly unknown[]> {
    return await new Promise<readonly unknown[]>((resolve, reject) => {
      const query = new Query<Record<string, unknown>, unknown[]>({
        text: variant.text,
        values: [...parameters],
      });
      const rows: unknown[] = [];
      let bytes = 0;
      let failure: Error | undefined;
      query.on("row", (raw: unknown) => {
        if (failure) {
          return;
        }
        try {
          const row = variant.row.parse(raw);
          bytes += plainBytes(row);
          if (rows.length >= variant.maxRows || bytes > Math.min(variant.maxBytes, 65536)) {
            throw new Error("POSTGRES_RESULT_LIMIT");
          }
          rows.push(row);
        } catch (cause) {
          failure = new TaskFailure("INVALID_RESULT", { cause });
          cancel();
        }
      });
      query.once("error", (error: unknown) =>
        reject(failure ?? (error instanceof Error ? error : new Error("POSTGRES_QUERY_FAILED"))),
      );
      query.once("end", () => {
        if (failure) {
          reject(failure);
        } else {
          resolve(Object.freeze(rows));
        }
      });
      client.query(query);
    });
  }
  async #absent(identity: z.infer<typeof metadataSchema>): Promise<boolean> {
    if (!this.#physical.healthy) {
      return false;
    }
    const clock = this.#physical.clock;
    const deadline = clock.now() + 500;
    let lease;
    try {
      lease = await this.#probeGate.acquire({
        tenant: "cleanup",
        root: true,
        signal: new AbortController().signal,
        deadline,
      });
      if (clock.now() >= deadline) {
        return false;
      }
      const outcome = await this.#physical.run(
        this.id,
        "probe",
        Math.max(1, Math.floor(deadline - clock.now())),
        async (context) => {
          let client: PoolClient | undefined;
          let healthy = false;
          try {
            client = await this.#probe.connect();
            const binding = this.#sessionBinding(client);
            const session = this.#cachedSession(client, binding);
            let metadata = session?.metadata;
            if (!metadata) {
              this.#controls++;
              metadata = metadataSchema.parse(
                (
                  await client.query<Record<string, unknown>>(
                    "SELECT pg_backend_pid() AS pid,backend_start::text AS start FROM pg_stat_activity WHERE pid=pg_backend_pid()",
                  )
                ).rows[0],
              );
            }
            await context.acquired(this.#resourceIdentity(metadata));
            let absent = false;
            for (;;) {
              this.#controls++;
              const row = (
                await client.query<Record<string, unknown>>({
                  text: "SELECT (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid=$1 AND backend_start=$2::timestamptz) AS absent",
                  values: [identity.pid, identity.start],
                })
              ).rows[0];
              if (row?.marker !== this.#config.serverId) {
                throw new Error("PROBE_SERVER_IDENTITY_MISMATCH");
              }
              absent = proofSchema.parse({ absent: row.absent }).absent;
              if (absent || clock.now() + absenceRecheckMs >= deadline) {
                break;
              }
              let cancelRecheck: (() => void) | undefined;
              try {
                await new Promise<void>((resolve) => {
                  cancelRecheck = clock.schedule(resolve, absenceRecheckMs);
                });
              } finally {
                cancelRecheck?.();
              }
            }
            healthy = true;
            return { state: "settled", value: absent };
          } catch {
            return { state: "debt", error: new TaskFailure("SETTLEMENT_PROBE_UNCONFIRMED") };
          } finally {
            if (client && !healthy) {
              this.#sessions.delete(client);
            }
            client?.release(!healthy);
          }
        },
      );
      return outcome.state === "settled" && "value" in outcome && outcome.value;
    } catch {
      return false;
    } finally {
      lease?.release();
    }
  }
  close(): Promise<void> {
    if (this.#closePromise) {
      return this.#closePromise;
    }
    this.#closing = true;
    this.#verified = false;
    const operations = [...this.#operations];
    for (const operation of operations) {
      operation.cancel();
    }
    this.#inventory.drain();

    const verification = this.#verificationPromise;
    this.#closePromise = (async () => {
      // Shutdown observes originals; it does not convert any retained debt into settlement.
      await Promise.allSettled([
        ...operations.map((operation) => operation.settled),
        ...(verification ? [verification] : []),
      ]);
      const held = this.#inventory.takeAll();
      for (const owned of held) {
        owned.dispose();
      }

      const releases = await Promise.allSettled(
        [...this.#businessClients].map((client) =>
          Promise.resolve().then(() => {
            this.#sessions.delete(client);
            client.release(true);
            this.#businessClients.delete(client);
          }),
        ),
      );
      const pools = await Promise.allSettled([this.#pool.end(), this.#probe.end()]);
      const failures: unknown[] = [];
      for (const result of [...releases, ...pools]) {
        if (result.status === "rejected") {
          failures.push(result.reason);
        }
      }

      if (failures.length > 0) {
        throw new AggregateError(failures, "POSTGRES_CLOSE_UNCONFIRMED");
      }

      this.#sessions = new WeakMap();
    })();

    return this.#closePromise;
  }
}
