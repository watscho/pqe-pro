import { AuthorityError } from "../../application/authority-error.ts";
import {
  assertControlDispatchOpen,
  type ControlDispatchBudget,
} from "../../application/control-dispatch-budget.ts";
import { ControlWriteCoalescer, type PendingControlWrite } from "./control-write-coalescer.ts";
import { pairControlWrites, controlWritePairPayloads } from "./control-write-pair.ts";
import {
  FirstDatabaseFailure,
  databaseDiagnosticNow,
  type DatabaseFailureStage,
} from "../../../shared/infrastructure/database-diagnostic.ts";
import { DatabaseError, type PoolClient, type QueryConfig, type QueryResult } from "pg";
import { types } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import * as z from "zod";
import {
  durablePostgresConnectionOption,
  postgresDurabilityColumns,
  postgresDurabilityIsValid,
} from "../../../shared/infrastructure/postgres-durability.ts";
import {
  runtimeBootSchema,
  operationIntentSchema,
  registeredOperationIntentSchema,
  workerGrantSchema,
  controlCommandSchema,
  outcomeLookupSchema,
  type OutcomeLookup,
  settlementSchema,
  resourceIdentitySchema,
  type WorkerGrant,
} from "../../domain/control-contracts.ts";
import { DatabaseQueryObservation } from "../../../shared/infrastructure/database-query-observation.ts";
import { FencedPostgresPool, PostgresPoolOverloadedError } from "../postgres/fenced-pool.ts";
import { BoundedPostgresClient } from "../postgres/bounded-client.ts";
import { controlCommandLockQuery } from "./command-lock.ts";
import {
  controlOperationV8AttestationSql,
  controlOperationV8Definitions,
  controlOperationV8Digest,
  controlOperationV8Queries,
  controlOperationV8Version,
} from "./operation-functions.ts";
import {
  controlOutcomeLookupV2AttestationSql,
  controlOutcomeLookupV2Definitions,
  controlOutcomeLookupV2Digest,
  controlOutcomeLookupV2Query,
  controlOutcomeLookupV2Version,
} from "./outcome-lookup-function.ts";
import {
  registeredSessionBorrowV2AttestationSql,
  registeredSessionBorrowV2Definitions,
  registeredSessionBorrowV2Digest,
  registeredSessionBorrowV2Query,
  registeredSessionBorrowV2Version,
} from "./registered-session-function.ts";
import type {
  AuthorityToken,
  RuntimeReceiptVerifier,
  RuntimeReceipt,
  SettlementProbe,
} from "../../application/distributed-ports.ts";
import { snapshot, plainBytes } from "../../domain/query-model.ts";
import type { AuthenticatedOperationCommand } from "../../application/coordination-service.ts";
export const coordinationConfigSchema = z.strictObject({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1).max(63),
  user: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/u),
  password: z.string().min(1).max(512),
  ca: z.string().min(64).max(32768),
  servername: z.string().min(1).max(253),
  serverId: z.uuid(),
  leaseMs: z.number().int().min(500).max(5000),
  maxGenerations: z.literal(4),
  maxActiveGenerations: z.literal(3),
  maxOperationsPerSource: z.number().int().min(1).max(6),
});
export type CoordinationConfig = z.infer<typeof coordinationConfigSchema>;
interface PreparedControlSql {
  readonly commandId: string;
  readonly query: QueryConfig<unknown[]>;
  readonly expectedRows: 1 | 2;
}
const epoch = z.string().regex(/^(0|[1-9][0-9]*)$/u);
const authoritySchema = z.strictObject({ owner: z.uuid(), epoch });
const generationSchema = z.strictObject({
  id: z.uuid(),
  tokenHash: z.string().regex(/^[a-f0-9]{64}$/u),
  artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
  runtimeId: z.string().min(1).max(128),
  containerId: z.string().regex(/^[a-f0-9]{64}$/u),
  allocations: z
    .array(z.strictObject({ serverId: z.uuid(), units: z.number().int().min(1).max(64) }))
    .min(1)
    .max(8),
});
export type GenerationAdmission = z.infer<typeof generationSchema>;
const resourceSchema = resourceIdentitySchema;
const okay = z.strictObject({ committed: z.literal(true) });
const operationReceipt = z.strictObject({
  generation: z.uuid(),
  operationId: z.string().min(1).max(256),
  sourceId: z.string().min(1).max(128),
});
const lookupResultSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.enum([
      "forbidden",
      "missing",
      "conflict",
      "argument_rejected",
      "isolation_unsupported",
    ]),
    value: z.null(),
  }),
  z.strictObject({
    state: z.literal("found"),
    value: z.unknown().refine((value) => value !== undefined),
  }),
]);
const uuidSchema = z.uuid();
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
// Scope extraction intentionally strips unrelated outer fields; the receipt remains strict.
const directScopeSchema = z.object({ generation: uuidSchema });
const nestedScopeSchema = z.object({ receipt: operationReceipt });
const commandLockResultSchema = z.strictObject({ locked: z.literal(true) });
const operationBatchResultSchema = z.strictObject({
  error: z.string().max(128).nullable(),
  replayed: z.boolean(),
  outcome: z.unknown(),
  changed_count: z.number().int().min(0).max(1),
  outcome_count: z.number().int().min(0).max(1),
});
const budgetConfigurationSchema = z.strictObject({
  serverId: z.uuid(),
  maxUnits: z.number().int().min(1).max(262144),
  operationsReserve: z.number().int().min(0).max(64),
  controllerUnits: z.number().int().min(0).max(64),
  generationUnits: z.number().int().min(1).max(64),
});
const generationTransitionSchema = z.strictObject({
  generation: z.uuid(),
  state: z.enum(["draining", "orphan"]),
});
const metricsRegistrySchema = z.array(z.uuid()).min(1).max(8);
const metricsBudgetsSchema = z
  .array(
    z.strictObject({
      serverId: z.uuid(),
      maximum: z.number().int().min(1).max(64),
      operational: z.number().int().min(0).max(64),
      controllers: z.number().int().min(0).max(64),
      reserved: z.number().int().min(0).max(64),
    }),
  )
  .max(8);
const metricsAuthoritySchema = z.strictObject({
  owner: z.uuid().nullable(),
  epoch,
  valid: z.boolean(),
});
const metricsGenerationsSchema = z.strictObject({
  active: z.number().int().min(0).max(4),
  draining: z.number().int().min(0).max(4),
  orphan: z.number().int().min(0).max(4),
  fenced: z.number().int().min(0).max(4),
});
const metricsOperationsSchema = z.strictObject({
  acquiring: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  debt: z.number().int().nonnegative(),
  unidentified: z.number().int().nonnegative(),
});
export { commandHash } from "./command-hash.ts";
import { commandHash } from "./command-hash.ts";

const operationRejectionSchema = z.enum([
  "CONTROL_ARGUMENT_REJECTED",
  "CONTROL_OPERATION_ISOLATION_UNSUPPORTED",
  "GENERATION_FENCED",
  "STALE_AUTHORITY_EPOCH",
  "IDEMPOTENCY_BODY_CONFLICT",
  "WORKER_BOOT_NOT_BOUND",
  "OPERATION_STORAGE_BUDGET_EXHAUSTED",
  "OPERATION_INTENT_BUDGET_EXHAUSTED",
  "FOREIGN_RESOURCE_GENERATION",
  "RESOURCE_OUTSIDE_GENERATION_BUDGET",
  "RESOURCE_IDENTITY_CONFLICT",
  "OPERATION_INTENT_COUNTER_REJECTED",
  "OPERATION_ACQUISITION_FENCED",
  "OPERATION_SETTLEMENT_REJECTED",
  "REGISTERED_RESOURCE_UNSUPPORTED",
  "REGISTERED_RESOURCE_NOT_REGISTERED",
]);
const operationRejectionCodes: Readonly<
  Record<z.infer<typeof operationRejectionSchema>, AuthorityError["code"]>
> = Object.freeze({
  CONTROL_ARGUMENT_REJECTED: "CONTROL_REJECTED",
  CONTROL_OPERATION_ISOLATION_UNSUPPORTED: "CONTROL_REJECTED",
  GENERATION_FENCED: "GENERATION_FENCED",
  STALE_AUTHORITY_EPOCH: "STALE_AUTHORITY_EPOCH",
  IDEMPOTENCY_BODY_CONFLICT: "CONTROL_REJECTED",
  WORKER_BOOT_NOT_BOUND: "CONTROL_REJECTED",
  OPERATION_STORAGE_BUDGET_EXHAUSTED: "OVERLOADED",
  OPERATION_INTENT_BUDGET_EXHAUSTED: "OVERLOADED",
  FOREIGN_RESOURCE_GENERATION: "GENERATION_FENCED",
  RESOURCE_OUTSIDE_GENERATION_BUDGET: "GENERATION_FENCED",
  RESOURCE_IDENTITY_CONFLICT: "CONTROL_REJECTED",
  OPERATION_INTENT_COUNTER_REJECTED: "CONTROL_REJECTED",
  OPERATION_ACQUISITION_FENCED: "CONTROL_REJECTED",
  OPERATION_SETTLEMENT_REJECTED: "CONTROL_REJECTED",
  REGISTERED_RESOURCE_UNSUPPORTED: "CONTROL_REJECTED",
  REGISTERED_RESOURCE_NOT_REGISTERED: "CONTROL_REJECTED",
});
/** Owner-command failures by exact message. Unknown failures default to CONTROL_REJECTED. */
const ownerRejectionCodes: Readonly<Record<string, AuthorityError["code"]>> = Object.freeze({
  STALE_AUTHORITY_EPOCH: "STALE_AUTHORITY_EPOCH",
  FENCER_ADMISSION_EXHAUSTED: "OVERLOADED",
  GENERATION_SLOTS_EXHAUSTED: "OVERLOADED",
  OPERATION_INTENT_BUDGET_EXHAUSTED: "OVERLOADED",
  OPERATION_STORAGE_BUDGET_EXHAUSTED: "OVERLOADED",
  PHYSICAL_SERVER_BUDGET_EXHAUSTED: "OVERLOADED",
  PROVIDER_JOURNAL_QUOTA_EXHAUSTED: "OVERLOADED",
  SETTLEMENT_PROOF_BUDGET_EXHAUSTED: "OVERLOADED",
  SOURCE_BUDGET_EXHAUSTED: "OVERLOADED",
  FLEET_GENERATION_ALREADY_CLAIMED: "GENERATION_FENCED",
  FLEET_GENERATION_NOT_CLAIMED: "GENERATION_FENCED",
  FLEET_GENERATION_NOT_EXITED: "GENERATION_FENCED",
  FLEET_GENERATION_NOT_RUNNING: "GENERATION_FENCED",
  FLEET_GENERATION_UNKNOWN: "GENERATION_FENCED",
  FOREIGN_PROVIDER_GENERATION: "GENERATION_FENCED",
  FOREIGN_RESOURCE_GENERATION: "GENERATION_FENCED",
  GENERATION_FENCED: "GENERATION_FENCED",
  // The generation already passed the locked state check. An unexpected row count cannot prove fencing.
  GENERATION_TRANSITION_REJECTED: "CONTROL_REJECTED",
  RESOURCE_OUTSIDE_GENERATION_BUDGET: "GENERATION_FENCED",
  WORKER_BOOT_BINDING_CONFLICT: "GENERATION_FENCED",
});
export function ownerRejectionCode(error: unknown): AuthorityError["code"] {
  const message = error instanceof Error ? error.message : "";
  return Object.hasOwn(ownerRejectionCodes, message)
    ? (ownerRejectionCodes[message] ?? "CONTROL_REJECTED")
    : "CONTROL_REJECTED";
}
const rollbackAbortStates = new Set(["57014", "55P03", "40P01", "40001"]);
function rollbackEligibleServerAbort(error: unknown, client: PoolClient): boolean {
  if (
    types.isProxy(error) ||
    !(error instanceof DatabaseError) ||
    !(client instanceof BoundedPostgresClient) ||
    client.transportFailed
  ) {
    return false;
  }
  const code = Object.getOwnPropertyDescriptor(error, "code");
  const name = Object.getOwnPropertyDescriptor(error, "name");
  const state: unknown = code && "value" in code ? code.value : undefined;
  const messageKind: unknown = name && "value" in name ? name.value : undefined;
  return messageKind === "error" && typeof state === "string" && rollbackAbortStates.has(state);
}

/** Shared durable authority; no PID, local clock, heartbeat or lease expiry releases generation allocations. */
export class PostgresCoordinationStore {
  #config: CoordinationConfig;
  #pool: FencedPostgresPool;
  readonly #writes = new ControlWriteCoalescer(async (writes) => await this.#executeWrites(writes));
  #verified = false;
  #failure = new FirstDatabaseFailure();
  #fencer: RuntimeReceiptVerifier;
  #probe: SettlementProbe;
  constructor(raw: CoordinationConfig, fencer: RuntimeReceiptVerifier, probe: SettlementProbe) {
    const config = coordinationConfigSchema.parse(raw);
    this.#config = Object.freeze(config);
    this.#fencer = fencer;
    this.#probe = probe;
    this.#pool = new FencedPostgresPool({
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
      max: 2,
      connectionTimeoutMillis: 250,
      statement_timeout: 250,
      query_timeout: 500,
      idleTimeoutMillis: 10000,
      application_name: "pqe.pro.control",
      options: `${durablePostgresConnectionOption} -c idle_in_transaction_session_timeout=500 -c transaction_timeout=1000 -c timezone=UTC`,
    });
  }
  diagnostics() {
    return Object.freeze({
      ready: this.healthy,
      ledger: "not_sampled" as const,
      firstFailure: this.#failure.snapshot(),
      pool: this.#pool.diagnostics(),
      writes: this.#writes.diagnostics(),
    });
  }
  get healthy() {
    return this.#verified && this.#pool.isUsable() && (this.#probe.healthy ?? true);
  }
  async metrics(serverIds: readonly string[], token: AuthorityToken | null) {
    const registry = metricsRegistrySchema.parse(serverIds);
    if (new Set(registry).size !== registry.length || !this.healthy) {
      throw new Error("CONTROL_METRICS_UNAVAILABLE");
    }
    const budgets = metricsBudgetsSchema.parse(
      (
        await this.#pool.query<Record<string, unknown>>({
          text: "SELECT b.server_id::text AS \"serverId\",b.max_units AS maximum,b.operations_reserve AS operational,b.controller_units AS controllers,coalesce((SELECT sum(a.units) FROM pqe_control.allocations a JOIN pqe_control.generations g ON g.id=a.generation WHERE a.server_id=b.server_id AND g.state<>'retired'),0)::integer AS reserved FROM pqe_control.budgets b WHERE b.server_id=ANY($1::uuid[]) ORDER BY b.server_id",
          values: [registry],
        })
      ).rows,
    );
    if (
      budgets.length !== registry.length ||
      budgets.some(
        (budget) =>
          !registry.includes(budget.serverId) ||
          budget.reserved + budget.operational + budget.controllers > budget.maximum,
      )
    ) {
      throw new Error("CONTROL_METRICS_BUDGET_INVARIANT");
    }
    const authority = metricsAuthoritySchema.parse(
      (
        await this.#pool.query<Record<string, unknown>>(
          "SELECT owner::text,epoch::text,lease_until>clock_timestamp() AS valid FROM pqe_control.authority WHERE singleton",
        )
      ).rows[0],
    );
    const generations = metricsGenerationsSchema.parse(
      (
        await this.#pool.query<Record<string, unknown>>(
          "SELECT count(*) FILTER(WHERE state='active')::integer AS active,count(*) FILTER(WHERE state='draining')::integer AS draining,count(*) FILTER(WHERE state='orphan')::integer AS orphan,count(*) FILTER(WHERE state='fenced')::integer AS fenced FROM pqe_control.generations WHERE state<>'retired'",
        )
      ).rows[0],
    );
    const operations = metricsOperationsSchema.parse(
      (
        await this.#pool.query<Record<string, unknown>>(
          "SELECT count(*) FILTER(WHERE phase='acquiring')::integer AS acquiring,count(*) FILTER(WHERE phase='running')::integer AS running,count(*) FILTER(WHERE phase='debt')::integer AS debt,count(*) FILTER(WHERE resource_identity IS NULL)::integer AS unidentified FROM pqe_control.operations WHERE phase<>'settled'",
        )
      ).rows[0],
    );
    return Object.freeze({
      pool: this.#pool.snapshot(),
      currentAuthority:
        token !== null &&
        authority.owner === token.owner &&
        authority.epoch === token.epoch &&
        authority.valid,
      budgets,
      generations,
      operations,
    });
  }
  async verify(): Promise<void> {
    if (!this.#pool.isUsable()) {
      throw new Error("CONTROL_STORE_PERMANENTLY_FENCED");
    }
    const row = (
      await this.#pool.query<Record<string, unknown>>(
        `SELECT current_database() AS database,current_user AS role,current_setting('server_version_num')::integer AS version,current_setting('transaction_isolation') AS isolation,(SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,rolconnlimit,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,${postgresDurabilityColumns} FROM pg_roles WHERE rolname=current_user`,
      )
    ).rows[0];
    if (
      row?.database !== this.#config.database ||
      row.isolation !== "read committed" ||
      row.role !== this.#config.user ||
      row.marker !== this.#config.serverId ||
      typeof row.version !== "number" ||
      row.version < 170000 ||
      row.version >= 190000 ||
      row.rolconnlimit !== 2 ||
      row.rolsuper !== false ||
      row.rolbypassrls !== false ||
      row.rolcreatedb !== false ||
      row.rolcreaterole !== false
    ) {
      this.#pool.fence();
      throw new Error("CONTROL_STORE_IDENTITY_GUARD");
    }

    if (!postgresDurabilityIsValid(row)) {
      this.#pool.fence();
      throw new Error("CONTROL_STORE_DURABILITY_GUARD");
    }

    const functions = z.strictObject({ qualified: z.literal(true) }).safeParse(
      (
        await this.#pool.query<Record<string, unknown>>({
          name: "pqe_control_operations_v8_attestation",
          text: controlOperationV8AttestationSql,
          values: [
            controlOperationV8Version,
            controlOperationV8Digest,
            JSON.stringify(controlOperationV8Definitions),
          ],
        })
      ).rows[0],
    );
    if (!functions.success) {
      this.#pool.fence();
      throw new Error("CONTROL_OPERATION_FUNCTION_CONTRACT_UNVERIFIED");
    }
    const lookup = z.strictObject({ qualified: z.literal(true) }).safeParse(
      (
        await this.#pool.query<Record<string, unknown>>({
          name: "pqe_control_outcome_lookup_v2_attestation",
          text: controlOutcomeLookupV2AttestationSql,
          values: [
            controlOutcomeLookupV2Version,
            controlOutcomeLookupV2Digest,
            JSON.stringify(controlOutcomeLookupV2Definitions),
          ],
        })
      ).rows[0],
    );
    if (!lookup.success) {
      this.#pool.fence();
      throw new Error("CONTROL_OUTCOME_LOOKUP_CONTRACT_UNVERIFIED");
    }

    const registered = z.strictObject({ qualified: z.literal(true) }).safeParse(
      (
        await this.#pool.query<Record<string, unknown>>({
          name: "pqe_control_registered_session_borrow_v2_attestation",
          text: registeredSessionBorrowV2AttestationSql,
          values: [
            registeredSessionBorrowV2Version,
            registeredSessionBorrowV2Digest,
            JSON.stringify(registeredSessionBorrowV2Definitions),
          ],
        })
      ).rows[0],
    );
    if (!registered.success) {
      this.#pool.fence();
      throw new Error("CONTROL_REGISTERED_SESSION_CONTRACT_UNVERIFIED");
    }

    this.#verified = true;
  }
  async elect(candidate: string): Promise<AuthorityToken | null> {
    uuidSchema.parse(candidate);
    return await this.#transaction(async (client) => {
      await client.query("SELECT singleton FROM pqe_control.authority WHERE singleton FOR UPDATE");

      const row = (
        await client.query<Record<string, unknown>>(
          "SELECT epoch::text,owner::text,lease_until<=clock_timestamp() AS expired FROM pqe_control.authority WHERE singleton",
        )
      ).rows[0];
      if (row?.expired !== true) {
        return null;
      }
      return authoritySchema.parse(
        (
          await client.query<Record<string, unknown>>({
            text: "UPDATE pqe_control.authority SET epoch=epoch+1,owner=$1,lease_until=clock_timestamp()+$2*interval '1 millisecond' WHERE singleton RETURNING owner::text,epoch::text",
            values: [candidate, this.#config.leaseMs],
          })
        ).rows[0],
      );
    });
  }
  async renew(token: AuthorityToken): Promise<void> {
    await this.#transaction(async (client) => {
      await this.#fence(client, token, "NO KEY UPDATE");
      const renewed = await client.query<Record<string, unknown>>({
        text: "UPDATE pqe_control.authority SET lease_until=clock_timestamp()+$3*interval '1 millisecond' WHERE singleton AND owner=$1 AND epoch=$2::bigint AND lease_until>clock_timestamp() RETURNING true AS committed",
        values: [token.owner, token.epoch, this.#config.leaseMs],
      });
      if (
        renewed.rowCount !== 1 ||
        renewed.rows.length !== 1 ||
        !okay.safeParse(renewed.rows[0]).success
      ) {
        throw new Error("STALE_AUTHORITY_EPOCH");
      }
    });
  }
  /** Relinquish authority after draining handlers; generation reservations are untouched. */
  async resign(token: AuthorityToken): Promise<void> {
    await this.#transaction(async (client) => {
      await this.#fence(client, token, "UPDATE");
      await client.query(
        "UPDATE pqe_control.authority SET lease_until=clock_timestamp() WHERE singleton",
      );
    });
  }
  async authenticate(generation: string, credential: string): Promise<boolean> {
    uuidSchema.parse(generation);
    digestSchema.parse(credential);
    if (!this.healthy) {
      return false;
    }
    const hash = createHash("sha256").update(credential).digest("hex");
    const row = (
      await this.#pool.query<Record<string, unknown>>({
        text: "SELECT state FROM pqe_control.generations WHERE id=$1 AND token_hash=$2",
        values: [generation, hash],
      })
    ).rows[0];
    return row !== undefined && row.state !== "retired" && row.state !== "fenced";
  }
  async bindBoot(
    token: AuthorityToken,
    commandId: string,
    raw: z.infer<typeof runtimeBootSchema>,
  ): Promise<WorkerGrant> {
    const body = runtimeBootSchema.parse(raw);
    return await this.#command(
      token,
      commandId,
      "boot",
      body,
      workerGrantSchema,
      async (client) => {
        const generation = await this.#generation(client, body.generation, true);
        if (
          generation.runtime_id !== body.runtimeId ||
          generation.container_id !== body.containerId ||
          generation.artifact_hash !== body.artifactHash ||
          (generation.boot_id !== null && generation.boot_id !== body.bootId)
        ) {
          throw new Error("WORKER_BOOT_BINDING_CONFLICT");
        }
        await client.query({
          text: "UPDATE pqe_control.generations SET boot_id=$2 WHERE id=$1 AND boot_id IS NULL",
          values: [body.generation, body.bootId],
        });
        const allocations = (
          await client.query<Record<string, unknown>>({
            text: 'SELECT server_id::text AS "serverId",units FROM pqe_control.allocations WHERE generation=$1 ORDER BY server_id',
            values: [body.generation],
          })
        ).rows;
        return workerGrantSchema.parse({ ...body, allocations });
      },
    );
  }
  async scopedAuthenticatedOutcome(raw: OutcomeLookup, credential: string): Promise<unknown> {
    const body = outcomeLookupSchema.parse(raw);
    const presented = digestSchema.safeParse(credential);
    if (!presented.success) {
      throw new AuthorityError("not_started", "GENERATION_FENCED");
    }
    const credentialHash = createHash("sha256").update(presented.data).digest("hex");

    return await this.#scopedOutcome(body, credentialHash);
  }
  async scopedOutcome(
    commandId: string,
    expectedHash: string,
    generation: string,
    requiresActive: boolean,
  ): Promise<unknown> {
    const body = outcomeLookupSchema.parse({
      commandId,
      hash: expectedHash,
      generation,
      requiresActive,
    });

    return await this.#scopedOutcome(body, null);
  }
  async #scopedOutcome(body: OutcomeLookup, credentialHash: string | null): Promise<unknown> {
    const result = await this.#autocommitQuery(
      body.commandId,
      {
        ...controlOutcomeLookupV2Query,
        values: [body.generation, body.commandId, body.hash, body.requiresActive, credentialHash],
      },
      (response) => {
        const parsed = lookupResultSchema.parse(response.rows[0]);
        if (parsed.state === "found") {
          return { state: parsed.state, value: snapshot(z.unknown(), parsed.value, 16384) };
        }

        return parsed;
      },
    );

    if (result.state === "forbidden") {
      throw new AuthorityError("not_started", "GENERATION_FENCED");
    }
    if (result.state === "conflict") {
      throw new Error("IDEMPOTENCY_BODY_CONFLICT");
    }
    if (result.state === "missing") {
      return null;
    }
    if (result.state !== "found") {
      throw new AuthorityError("not_started", "CONTROL_REJECTED");
    }

    return result.value;
  }
  async configureBudget(
    token: AuthorityToken,
    commandId: string,
    budget: {
      readonly serverId: string;
      readonly maxUnits: number;
      readonly operationsReserve: number;
      readonly controllerUnits: number;
      readonly generationUnits: number;
    },
  ): Promise<void> {
    const body = budgetConfigurationSchema.parse(budget);
    await this.#command(token, commandId, "configure_budget", body, okay, async (client) => {
      const existing = (
        await client.query<Record<string, unknown>>({
          text: "SELECT max_units,operations_reserve,controller_units,generation_units FROM pqe_control.budgets WHERE server_id=$1 FOR UPDATE",
          values: [body.serverId],
        })
      ).rows[0];
      if (
        existing &&
        (existing.max_units !== body.maxUnits ||
          existing.operations_reserve !== body.operationsReserve ||
          existing.controller_units !== body.controllerUnits ||
          existing.generation_units !== body.generationUnits)
      ) {
        throw new Error("BUDGET_PROFILE_IMMUTABLE");
      }
      await client.query({
        text: "INSERT INTO pqe_control.budgets(server_id,max_units,operations_reserve,controller_units,generation_units) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        values: [
          body.serverId,
          body.maxUnits,
          body.operationsReserve,
          body.controllerUnits,
          body.generationUnits,
        ],
      });
      return { committed: true };
    });
  }
  async admit(
    token: AuthorityToken,
    commandId: string,
    raw: GenerationAdmission,
  ): Promise<GenerationAdmission> {
    const admission = generationSchema.parse(raw);
    if (
      new Set(admission.allocations.map((item) => item.serverId)).size !==
      admission.allocations.length
    ) {
      throw new Error("DUPLICATE_SERVER_ALLOCATION");
    }
    return await this.#command(
      token,
      commandId,
      "admit",
      admission,
      generationSchema,
      async (client) => {
        const totals = (
          await client.query<Record<string, unknown>>(
            "SELECT count(*)::integer AS total,count(*) FILTER(WHERE state='active')::integer AS active FROM pqe_control.generations WHERE state<>'retired'",
          )
        ).rows[0];
        if (
          !totals ||
          typeof totals.total !== "number" ||
          typeof totals.active !== "number" ||
          totals.total >= this.#config.maxGenerations ||
          totals.active >= this.#config.maxActiveGenerations
        ) {
          throw new Error("GENERATION_SLOTS_EXHAUSTED");
        }
        for (const allocation of [...admission.allocations].sort((a, b) =>
          a.serverId.localeCompare(b.serverId),
        )) {
          const budget = (
            await client.query<Record<string, unknown>>({
              text: "SELECT b.max_units,b.operations_reserve,b.controller_units,b.generation_units,(SELECT coalesce(sum(a.units),0)::integer FROM pqe_control.allocations a JOIN pqe_control.generations g ON g.id=a.generation WHERE a.server_id=b.server_id AND g.state<>'retired') AS reserved FROM pqe_control.budgets b WHERE server_id=$1 FOR UPDATE",
              values: [allocation.serverId],
            })
          ).rows[0];
          if (
            allocation.units !== budget?.generation_units ||
            typeof budget.max_units !== "number" ||
            typeof budget.operations_reserve !== "number" ||
            typeof budget.controller_units !== "number" ||
            typeof budget.reserved !== "number" ||
            budget.reserved +
              allocation.units +
              budget.operations_reserve +
              budget.controller_units >
              budget.max_units
          ) {
            throw new Error("SOURCE_BUDGET_EXHAUSTED");
          }
        }
        await client.query({
          text: "INSERT INTO pqe_control.generations(id,token_hash,artifact_hash,runtime_id,container_id,state,created_epoch) VALUES($1,$2,$3,$4,$5,'active',$6)",
          values: [
            admission.id,
            admission.tokenHash,
            admission.artifactHash,
            admission.runtimeId,
            admission.containerId,
            token.epoch,
          ],
        });
        for (const allocation of admission.allocations) {
          await client.query({
            text: "INSERT INTO pqe_control.allocations(generation,server_id,units) VALUES($1,$2,$3)",
            values: [admission.id, allocation.serverId, allocation.units],
          });
        }
        return admission;
      },
    );
  }
  async transition(
    token: AuthorityToken,
    commandId: string,
    generation: string,
    state: "draining" | "orphan",
  ): Promise<void> {
    const body = generationTransitionSchema.parse({ generation, state });
    await this.#command(token, commandId, "transition", body, okay, async (client) => {
      await this.#generation(client, generation, false);
      const result = await client.query({
        text: "UPDATE pqe_control.generations SET state=$2 WHERE id=$1 AND state IN('active','draining','orphan')",
        values: [generation, state],
      });
      if (result.rowCount !== 1) {
        throw new Error("GENERATION_TRANSITION_REJECTED");
      }
      return { committed: true };
    });
  }
  async begin(
    token: AuthorityToken,
    commandId: string,
    raw: z.infer<typeof operationIntentSchema>,
  ): Promise<z.infer<typeof operationReceipt>> {
    return await this.#begin(token, commandId, raw, null);
  }
  async beginRegistered(
    token: AuthorityToken,
    commandId: string,
    raw: z.infer<typeof registeredOperationIntentSchema>,
  ): Promise<z.infer<typeof operationReceipt>> {
    return await this.#beginRegistered(token, commandId, raw, null);
  }
  async dispatchAuthenticatedOperation(
    token: AuthorityToken,
    command: AuthenticatedOperationCommand,
    credential: string,
    budget?: ControlDispatchBudget,
  ): Promise<unknown> {
    assertControlDispatchOpen(budget);
    const presented = digestSchema.safeParse(credential);
    if (!presented.success) {
      throw new AuthorityError("not_started", "GENERATION_FENCED");
    }
    const parsed = controlCommandSchema.safeParse(command);
    if (!parsed.success || parsed.data.kind === "boot") {
      throw new AuthorityError("not_started", "CONTROL_REJECTED");
    }
    const expectedCredentialHash = createHash("sha256").update(presented.data).digest("hex");
    const operation = parsed.data;
    switch (operation.kind) {
      case "begin":
        return await this.#begin(
          token,
          operation.commandId,
          operation.body,
          expectedCredentialHash,
          budget,
        );
      case "begin_registered":
        return await this.#beginRegistered(
          token,
          operation.commandId,
          operation.body,
          expectedCredentialHash,
          budget,
        );
      case "acquired":
        await this.#acquired(
          token,
          operation.commandId,
          operation.body.receipt,
          operation.body.identity,
          expectedCredentialHash,
          budget,
        );
        return { committed: true };
      case "settle":
        await this.#settle(
          token,
          operation.commandId,
          operation.body.receipt,
          operation.body.report,
          expectedCredentialHash,
          budget,
        );
        return { committed: true };
    }
  }
  async #begin(
    token: AuthorityToken,
    commandId: string,
    raw: z.infer<typeof operationIntentSchema>,
    expectedCredentialHash: string | null,
    budget?: ControlDispatchBudget,
  ): Promise<z.infer<typeof operationReceipt>> {
    const body = operationIntentSchema.parse(raw);
    const value = {
      generation: body.generation,
      operationId: body.operationId,
      sourceId: body.sourceId,
    };
    return await this.#operationCommand(
      token,
      commandId,
      "begin",
      body,
      operationReceipt,
      value,
      [
        body.operationId,
        body.sourceId,
        body.intent ? JSON.stringify(body.intent) : null,
        this.#config.maxOperationsPerSource,
      ],
      expectedCredentialHash,
      budget,
    );
  }
  async #beginRegistered(
    token: AuthorityToken,
    commandId: string,
    raw: z.infer<typeof registeredOperationIntentSchema>,
    expectedCredentialHash: string | null,
    budget?: ControlDispatchBudget,
  ): Promise<z.infer<typeof operationReceipt>> {
    authoritySchema.parse(token);
    uuidSchema.parse(commandId);
    const body = registeredOperationIntentSchema.parse(raw);

    if (plainBytes(body.identity) > 4096) {
      throw new AuthorityError("not_started", "CONTROL_REJECTED");
    }

    const expected = snapshot(
      operationReceipt,
      {
        generation: body.generation,
        operationId: body.operationId,
        sourceId: body.sourceId,
      },
      16384,
    );
    return await this.#autocommitOperation(
      commandId,
      {
        ...registeredSessionBorrowV2Query,
        values: [
          token.owner,
          token.epoch,
          body.generation,
          commandId,
          commandHash("begin_registered", body),
          expectedCredentialHash,
          body.operationId,
          body.sourceId,
          JSON.stringify(expected),
          JSON.stringify(body.identity),
          commandHash("resource", body.identity),
          this.#config.maxOperationsPerSource,
        ],
      },
      operationReceipt,
      (receipt) => {
        if (
          receipt.generation !== expected.generation ||
          receipt.operationId !== expected.operationId ||
          receipt.sourceId !== expected.sourceId
        ) {
          throw new Error("REGISTERED_OPERATION_REPLY_MISMATCH");
        }
      },
      budget,
    );
  }
  async acquired(
    token: AuthorityToken,
    commandId: string,
    receipt: z.infer<typeof operationReceipt>,
    raw: Readonly<Record<string, string | number>>,
  ): Promise<void> {
    await this.#acquired(token, commandId, receipt, raw, null);
  }
  async #acquired(
    token: AuthorityToken,
    commandId: string,
    receipt: z.infer<typeof operationReceipt>,
    raw: Readonly<Record<string, string | number>>,
    expectedCredentialHash: string | null,
    budget?: ControlDispatchBudget,
  ): Promise<void> {
    const identity = resourceSchema.parse(raw);
    const body = { receipt: operationReceipt.parse(receipt), identity };
    if (plainBytes(identity) > 4096) {
      throw new Error("RESOURCE_IDENTITY_LIMIT");
    }
    await this.#operationCommand(
      token,
      commandId,
      "acquired",
      body,
      okay,
      { committed: true },
      [
        receipt.operationId,
        receipt.sourceId,
        JSON.stringify(identity),
        commandHash("resource", identity),
      ],
      expectedCredentialHash,
      budget,
    );
  }
  async settle(
    token: AuthorityToken,
    commandId: string,
    receipt: z.infer<typeof operationReceipt>,
    settlement: z.infer<typeof settlementSchema>,
  ): Promise<void> {
    await this.#settle(token, commandId, receipt, settlement, null);
  }
  async #settle(
    token: AuthorityToken,
    commandId: string,
    receipt: z.infer<typeof operationReceipt>,
    settlement: z.infer<typeof settlementSchema>,
    expectedCredentialHash: string | null,
    budget?: ControlDispatchBudget,
  ): Promise<void> {
    const report = settlementSchema.parse(settlement);
    const identity = report.resourceIdentity;
    const body = { receipt: operationReceipt.parse(receipt), report };
    if (identity && plainBytes(identity) > 4096) {
      throw new Error("RESOURCE_IDENTITY_LIMIT");
    }
    await this.#operationCommand(
      token,
      commandId,
      "settle",
      body,
      okay,
      { committed: true },
      [
        receipt.operationId,
        receipt.sourceId,
        report.state,
        report.unknownRemoteOutcomes,
        identity ? JSON.stringify(identity) : null,
        identity ? commandHash("resource", identity) : null,
      ],
      expectedCredentialHash,
      budget,
    );
  }
  async retire(token: AuthorityToken, commandId: string, receipt: RuntimeReceipt): Promise<void> {
    if (!(await this.#fencer.verify(receipt))) {
      throw new Error("UNTRUSTED_RUNTIME_RECEIPT");
    }
    const operations = (
      await this.#pool.query<Record<string, unknown>>({
        text: "SELECT operation_id,resource_identity FROM pqe_control.operations WHERE generation=$1 AND phase<>'settled' LIMIT 129",
        values: [receipt.generation],
      })
    ).rows;
    if (operations.length > 128) {
      throw new Error("SETTLEMENT_PROOF_BUDGET_EXHAUSTED");
    }
    for (const operation of operations) {
      if (!operation.resource_identity) {
        throw new Error("UNIDENTIFIED_ACQUISITION_REMAINS_CHARGED");
      }
    }
    const known = (
      await this.#pool.query<Record<string, unknown>>({
        text: "SELECT resource_hash,identity FROM pqe_control.resources WHERE generation=$1 AND identity ? 'serverId' ORDER BY resource_hash LIMIT 65537",
        values: [receipt.generation],
      })
    ).rows;
    if (known.length > 65536) {
      throw new Error("SETTLEMENT_PROOF_BUDGET_EXHAUSTED");
    }
    const identities = [
      ...known.map((row) => resourceSchema.parse(row.identity)),
      ...operations.map((row) => resourceSchema.parse(row.resource_identity)),
    ];
    if (!(await this.#probe.verifyAll(identities))) {
      throw new Error("SOURCE_SETTLEMENT_UNCONFIRMED");
    }
    await this.#command(token, commandId, "retire", receipt, okay, async (client) => {
      // A fenced generation can only leave that state here, with the verified runtime receipt and
      // the settlement probe above; otherwise its reservation would be held forever.
      const generation = await this.#generation(client, receipt.generation, false, true, true);
      await client.query({
        text: "SELECT b.server_id FROM pqe_control.budgets b JOIN pqe_control.allocations a ON a.server_id=b.server_id WHERE a.generation=$1 ORDER BY b.server_id FOR UPDATE OF b",
        values: [receipt.generation],
      });
      if (
        generation.runtime_id !== receipt.runtimeId ||
        generation.container_id !== receipt.containerId ||
        generation.artifact_hash !== receipt.artifactHash
      ) {
        throw new Error("FOREIGN_RUNTIME_RECEIPT");
      }
      const current = (
        await client.query<Record<string, unknown>>({
          text: "SELECT operation_id,resource_identity FROM pqe_control.operations WHERE generation=$1 AND phase<>'settled' ORDER BY operation_id FOR UPDATE",
          values: [receipt.generation],
        })
      ).rows;
      const resources = (
        await client.query<Record<string, unknown>>({
          text: "SELECT resource_hash FROM pqe_control.resources WHERE generation=$1 AND identity ? 'serverId' ORDER BY resource_hash LIMIT 65537",
          values: [receipt.generation],
        })
      ).rows;
      if (
        resources.length !== known.length ||
        resources.some((row, index) => row.resource_hash !== known[index]?.resource_hash)
      ) {
        throw new Error("RETIREMENT_RACED_RESOURCE_ACQUISITION");
      }
      const frozen = new Map(
        operations.map((operation) => [
          operation.operation_id,
          JSON.stringify(operation.resource_identity),
        ]),
      );
      if (
        current.length !== operations.length ||
        current.some(
          (operation) =>
            frozen.get(operation.operation_id) !== JSON.stringify(operation.resource_identity),
        )
      ) {
        throw new Error("RETIREMENT_RACED_NEW_OPERATION");
      }
      await client.query({
        text: "UPDATE pqe_control.operations SET phase='settled' WHERE generation=$1 AND phase<>'settled'",
        values: [receipt.generation],
      });
      await client.query({
        text: "UPDATE pqe_control.generations SET state='retired',fencing_evidence=$2::jsonb WHERE id=$1",
        values: [receipt.generation, JSON.stringify(receipt)],
      });
      return { committed: true };
    });
  }
  async outcome(commandId: string, expectedHash: string): Promise<unknown> {
    if (!this.healthy) {
      throw new Error("CONTROL_STORE_NOT_READY");
    }
    uuidSchema.parse(commandId);
    digestSchema.parse(expectedHash);
    const row = (
      await this.#pool.query<Record<string, unknown>>({
        text: "SELECT command_hash,outcome FROM pqe_control.outcomes WHERE command_id=$1",
        values: [commandId],
      })
    ).rows[0];
    if (!row) {
      return null;
    }
    if (row.command_hash !== expectedHash) {
      throw new Error("IDEMPOTENCY_BODY_CONFLICT");
    }
    return row.outcome;
  }
  async snapshot(): Promise<unknown> {
    if (!this.healthy) {
      throw new Error("CONTROL_STORE_NOT_READY");
    }
    const generations = (
      await this.#pool.query<Record<string, unknown>>(
        "SELECT id::text,state,runtime_id,container_id,artifact_hash,created_epoch::text FROM pqe_control.generations g ORDER BY g.created_at DESC,g.id LIMIT 64",
      )
    ).rows;
    const operations = (
      await this.#pool.query<Record<string, unknown>>(
        "SELECT generation::text,operation_id,source_id,phase,resource_identity,unknown_remote_outcomes FROM pqe_control.operations o ORDER BY o.created_at DESC,o.generation,o.operation_id LIMIT 1024",
      )
    ).rows;
    const budgets = (
      await this.#pool.query<Record<string, unknown>>(
        "SELECT b.server_id::text,b.max_units,b.operations_reserve,b.controller_units,coalesce(sum(a.units) FILTER(WHERE g.state<>'retired'),0)::integer AS reserved FROM pqe_control.budgets b LEFT JOIN pqe_control.allocations a ON a.server_id=b.server_id LEFT JOIN pqe_control.generations g ON g.id=a.generation GROUP BY b.server_id",
      )
    ).rows;
    return { generations, operations, budgets };
  }
  async #generation(
    client: PoolClient,
    id: string,
    active: boolean,
    exclusiveBudget = false,
    allowFenced = false,
  ): Promise<Record<string, unknown>> {
    const row = (
      await client.query<Record<string, unknown>>({
        text: "SELECT state,runtime_id,container_id,artifact_hash,operation_count,boot_id FROM pqe_control.generations WHERE id=$1 FOR UPDATE",
        values: [id],
      })
    ).rows[0];
    if (
      !row ||
      row.state === "retired" ||
      (row.state === "fenced" && !allowFenced) ||
      (active && row.state !== "active")
    ) {
      throw new Error("GENERATION_FENCED");
    }
    await client.query({
      text: `SELECT b.server_id FROM pqe_control.budgets b JOIN pqe_control.allocations a ON a.server_id=b.server_id WHERE a.generation=$1 ORDER BY b.server_id FOR ${exclusiveBudget ? "UPDATE" : "SHARE"} OF b`,
      values: [id],
    });
    return row;
  }
  async #fence(
    client: PoolClient,
    token: AuthorityToken,
    lock: "KEY SHARE" | "NO KEY UPDATE" | "UPDATE",
  ): Promise<void> {
    authoritySchema.parse(token);
    await client.query({
      text: `SELECT singleton FROM pqe_control.authority WHERE singleton FOR ${lock}`,
      values: [],
    });

    // Recheck after the lock wait; its statement snapshot must not validate an expired lease.
    const row = (
      await client.query<Record<string, unknown>>(
        "SELECT owner::text,epoch::text,lease_until>clock_timestamp() AS valid FROM pqe_control.authority WHERE singleton",
      )
    ).rows[0];
    if (row?.owner !== token.owner || row.epoch !== token.epoch || row.valid !== true) {
      throw new Error("STALE_AUTHORITY_EPOCH");
    }
  }
  async #operationCommand<T>(
    token: AuthorityToken,
    id: string,
    kind: "begin" | "acquired" | "settle",
    body: unknown,
    schema: { parse(value: unknown): T },
    value: T,
    parameters: readonly [string, string, ...unknown[]],
    expectedCredentialHash: string | null,
    budget?: ControlDispatchBudget,
  ): Promise<T> {
    authoritySchema.parse(token);
    uuidSchema.parse(id);
    const generation =
      kind === "begin"
        ? operationIntentSchema.parse(body).generation
        : nestedScopeSchema.parse(body).receipt.generation;
    const expected = snapshot(schema, value, 16384);
    const [operationId, sourceId, ...specific] = parameters;
    return await this.#autocommitOperation(
      id,
      {
        ...controlOperationV8Queries[kind],
        values: [
          token.owner,
          token.epoch,
          generation,
          id,
          commandHash(kind, body),
          expectedCredentialHash,
          operationId,
          sourceId,
          JSON.stringify(expected),
          ...specific,
        ],
      },
      schema,
      (outcome) => {
        if (kind !== "begin") {
          return;
        }

        const receipt = operationReceipt.parse(outcome);

        if (
          receipt.generation !== generation ||
          receipt.operationId !== operationId ||
          receipt.sourceId !== sourceId
        ) {
          throw new Error("CONTROL_OPERATION_REPLY_MISMATCH");
        }
      },
      budget,
    );
  }
  async #autocommitOperation<T>(
    commandId: string,
    query: QueryConfig<unknown[]>,
    schema: { parse(value: unknown): T },
    validateOutcome?: (value: T) => void,
    budget?: ControlDispatchBudget,
  ): Promise<T> {
    if (!this.healthy) {
      throw new AuthorityError("not_started", "CONTROL_UNAVAILABLE");
    }

    const interpret = (payload: unknown): T => {
      const row = operationBatchResultSchema.parse(payload);
      if (row.error !== null) {
        const reason = operationRejectionSchema.parse(row.error);
        if (
          row.replayed ||
          row.outcome !== null ||
          row.changed_count !== 0 ||
          row.outcome_count !== 0
        ) {
          throw new Error("CONTROL_OPERATION_REJECTION_MUTATED");
        }
        throw new AuthorityError("not_started", operationRejectionCodes[reason], {
          cause: new Error(reason),
        });
      }
      if (row.replayed) {
        if (row.changed_count !== 0 || row.outcome_count !== 0) {
          throw new Error("IDEMPOTENCY_REPLAY_MUTATED");
        }
      } else if (row.changed_count !== 1 || row.outcome_count !== 1) {
        throw new Error("CONTROL_OPERATION_POSTCONDITION_UNCONFIRMED");
      }
      const value = snapshot(schema, row.outcome, 16384);
      // Validate a command-bound receipt before an untrusted reply can return this checkout.
      validateOutcome?.(value);

      return value;
    };

    // Direct owner ports retain their original independent physical command path.
    if (!budget) {
      return await this.#autocommitQuery(commandId, query, (result) => interpret(result.rows[0]));
    }

    return await this.#writes.submit(commandId, query, interpret, budget);
  }
  async #executeWrites(writes: readonly PendingControlWrite[]): Promise<void> {
    const first = writes[0];

    if (!first || writes.length > 2) {
      throw new Error("CONTROL_WRITE_GROUP_INVALID");
    }

    let granted: readonly PendingControlWrite[] = [];

    await this.#autocommitQuery(
      first.commandId,
      () => {
        // A pool waiter can outlive its task. Reject it before creating any SQL dispatch.
        granted = writes.filter((write) => {
          try {
            assertControlDispatchOpen(write.budget);
            this.#writes.observePreparation(write, true);

            return true;
          } catch (error) {
            this.#writes.observePreparation(write, false);
            write.reject(error);

            return false;
          }
        });

        const primary = granted[0];

        if (!primary) {
          throw new AuthorityError("not_started", "OVERLOADED");
        }

        const secondary = granted[1];
        const query = secondary ? pairControlWrites(primary.query, secondary.query) : primary.query;

        if (secondary) {
          this.#writes.recordPairedDispatch();
        }

        return {
          commandId: primary.commandId,
          query,
          expectedRows: secondary ? 2 : 1,
        };
      },
      (result) => {
        const payloads =
          granted.length === 2 ? controlWritePairPayloads(result.rows) : [result.rows[0]];
        const publications = granted.map((write, index) => {
          try {
            return write.prepare(payloads[index]);
          } catch (error) {
            if (error instanceof AuthorityError && error.disposition === "not_started") {
              // A valid SQL rejection is independent of the other command's committed outcome.
              return () => write.reject(error);
            }

            throw error;
          }
        });

        // No command can publish until the entire pair and every postcondition are validated.
        for (const publish of publications) {
          publish();
        }
      },
    );
  }

  async #autocommitQuery<T>(
    commandId: string,
    input: QueryConfig<unknown[]> | (() => PreparedControlSql),
    interpret: (result: QueryResult<Record<string, unknown>>) => T,
  ): Promise<T> {
    if (!this.healthy) {
      throw new AuthorityError("not_started", "CONTROL_UNAVAILABLE");
    }
    let client: PoolClient;
    const checkoutStartedAt = databaseDiagnosticNow();
    try {
      client = await this.#pool.connect();
    } catch (error) {
      this.#failure.record("checkout", error, checkoutStartedAt);
      if (error instanceof PostgresPoolOverloadedError) {
        throw new AuthorityError("not_started", "OVERLOADED", { cause: error });
      }

      throw new AuthorityError("not_started", "CONTROL_UNAVAILABLE", { cause: error });
    }
    let uncertain = false;
    let query = typeof input === "function" ? undefined : input;
    let actualCommandId = commandId;
    let expectedRows = 1;
    let startedAt = databaseDiagnosticNow();
    let queryFinishedAt: number | undefined;
    let queryFailed = false;
    let observation: DatabaseQueryObservation | undefined;

    try {
      if (!this.#pool.isUsable() || !(this.#probe.healthy ?? true)) {
        throw new AuthorityError("not_started", "CONTROL_UNAVAILABLE");
      }

      if (typeof input === "function") {
        const prepared = input();
        query = prepared.query;
        actualCommandId = prepared.commandId;
        expectedRows = prepared.expectedRows;
      }

      if (!query) {
        throw new AuthorityError("not_started", "CONTROL_REJECTED");
      }

      startedAt = databaseDiagnosticNow();
      observation = new DatabaseQueryObservation(
        { serverId: this.#config.serverId, commandId: actualCommandId },
        client,
      );

      let result: QueryResult<Record<string, unknown>>;

      try {
        // Successful completion includes the implicit transaction acknowledgement.
        result = await client.query<Record<string, unknown>>(query);
        queryFinishedAt = databaseDiagnosticNow();
        observation.driverSettled();
      } catch (error) {
        queryFailed = true;
        queryFinishedAt = databaseDiagnosticNow();
        observation.driverSettled();
        this.#failure.record("work", error, startedAt);
        if (this.#pool.isUsable() && rollbackEligibleServerAbort(error, client)) {
          const rollbackStartedAt = databaseDiagnosticNow();
          try {
            // A finite server abort needs a completed SAME-client cleanup barrier.
            const rollback = await client.query("ROLLBACK");
            if (
              rollback.command !== "ROLLBACK" ||
              !(client instanceof BoundedPostgresClient) ||
              client.transportFailed ||
              !this.#pool.isUsable()
            ) {
              throw new Error("CONTROL_ABORT_BARRIER_UNCONFIRMED", { cause: error });
            }
          } catch (rollbackError) {
            this.#failure.record("rollback", rollbackError, rollbackStartedAt);
            throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", { cause: rollbackError });
          }
          throw new AuthorityError("not_started", "CONTROL_REJECTED", { cause: error });
        }
        // A read timeout/network error may follow commit; no later rollback can erase that risk.
        throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", { cause: error });
      }
      if (
        result.command !== "SELECT" ||
        result.rowCount !== expectedRows ||
        result.rows.length !== expectedRows
      ) {
        throw new Error("CONTROL_OPERATION_RESULT_INVALID");
      }
      return interpret(result);
    } catch (error) {
      if (error instanceof AuthorityError && error.disposition === "not_started") {
        throw error;
      }
      uncertain = true;
      this.#verified = false;
      this.#failure.record("work", error, startedAt);
      this.#pool.fence();
      if (error instanceof AuthorityError) {
        throw error;
      }
      throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", { cause: error });
    } finally {
      this.#pool.observeQuery(
        query,
        checkoutStartedAt,
        startedAt,
        queryFinishedAt,
        queryFailed,
        observation?.finish(),
      );
      client.release(uncertain || !this.#pool.isUsable());
    }
  }
  async #command<T>(
    token: AuthorityToken,
    id: string,
    kind: string,
    body: unknown,
    schema: { parse(value: unknown): T },
    apply: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    uuidSchema.parse(id);
    const hash = commandHash(kind, body);
    const directScope = directScopeSchema.safeParse(body);
    const nestedScope = nestedScopeSchema.safeParse(body);
    const scope = directScope.success
      ? directScope.data.generation
      : nestedScope.success
        ? nestedScope.data.receipt.generation
        : null;
    return await this.#transaction(async (client) => {
      const commandLock = await client.query<Record<string, unknown>>({
        ...controlCommandLockQuery,
        values: [id],
      });
      if (
        commandLock.rows.length !== 1 ||
        !commandLockResultSchema.safeParse(commandLock.rows[0]).success
      ) {
        throw new Error("CONTROL_COMMAND_LOCK_UNCONFIRMED");
      }

      const authorityLock =
        kind === "admit" || kind === "configure_budget" ? "UPDATE" : "KEY SHARE";
      await this.#fence(client, token, authorityLock);
      const previous = (
        await client.query<Record<string, unknown>>({
          text: "SELECT command_hash,outcome FROM pqe_control.outcomes WHERE command_id=$1",
          values: [id],
        })
      ).rows[0];
      if (previous) {
        if (previous.command_hash !== hash) {
          throw new Error("IDEMPOTENCY_BODY_CONFLICT");
        }
        return snapshot(schema, previous.outcome, 16384);
      }
      const value = snapshot(schema, await apply(client), 16384);
      await client.query({
        text: "INSERT INTO pqe_control.outcomes(command_id,command_hash,outcome,epoch,scope_generation) VALUES($1,$2,$3::jsonb,$4,$5)",
        values: [id, hash, JSON.stringify(value), token.epoch, scope],
      });
      return value;
    });
  }
  async #transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T> {
    if (!this.healthy) {
      throw new Error("CONTROL_STORE_NOT_READY");
    }
    let client: PoolClient;
    const checkoutStartedAt = databaseDiagnosticNow();
    try {
      client = await this.#pool.connect();
    } catch (error) {
      this.#failure.record("checkout", error, checkoutStartedAt);
      if (error instanceof PostgresPoolOverloadedError) {
        throw new AuthorityError("not_started", "OVERLOADED", { cause: error });
      }

      throw new AuthorityError("not_started", "CONTROL_UNAVAILABLE", { cause: error });
    }
    let uncertain = false;
    let committing = false;
    let stage: DatabaseFailureStage = "begin";
    let stageStartedAt = databaseDiagnosticNow();
    try {
      if (!this.#pool.isUsable() || !(this.#probe.healthy ?? true)) {
        throw new AuthorityError("not_started", "CONTROL_UNAVAILABLE");
      }
      await client.query("BEGIN");
      stage = "work";
      stageStartedAt = databaseDiagnosticNow();
      const result = await callback(client);
      committing = true;
      stage = "commit";
      stageStartedAt = databaseDiagnosticNow();
      await client.query("COMMIT");
      return result;
    } catch (error) {
      this.#failure.record(stage, error, stageStartedAt);
      uncertain = committing;
      const rollbackStartedAt = databaseDiagnosticNow();
      try {
        await client.query("ROLLBACK");
      } catch (rollbackError) {
        this.#failure.record("rollback", rollbackError, rollbackStartedAt);
        uncertain = true;
      }
      if (uncertain) {
        this.#verified = false;
        this.#pool.fence();
      }
      const code = ownerRejectionCode(error);
      if (uncertain || committing) {
        throw new AuthorityError("uncertain", "CONTROL_UNAVAILABLE", { cause: error });
      }
      throw new AuthorityError("not_started", code, { cause: error });
    } finally {
      client.release(uncertain || !this.#pool.isUsable());
    }
  }

  async close(): Promise<void> {
    this.#verified = false;
    await this.#writes.close();
    await this.#pool.close();
  }
}
export const nextCommandId = () => randomUUID();
