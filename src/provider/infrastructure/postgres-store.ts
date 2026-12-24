import type { PoolClient } from "pg";
import {
  FirstDatabaseFailure,
  databaseDiagnosticNow,
  type DatabaseFailureStage,
} from "../../shared/infrastructure/database-diagnostic.ts";
import * as z from "zod";
import {
  durablePostgresConnectionOption,
  postgresDurabilityColumns,
  postgresDurabilityIsValid,
} from "../../shared/infrastructure/postgres-durability.ts";
import { FencedPostgresPool } from "../../execution/infrastructure/postgres/fenced-pool.ts";
import type {
  RuntimeReceipt,
  RuntimeReceiptVerifier,
} from "../../execution/application/distributed-ports.ts";
import type { ProviderStore } from "../application/ports.ts";
import { providerStatusSchema, type ProviderOwner, type ProviderStatus } from "../domain/model.ts";
import { plainBytes } from "../../execution/domain/query-model.ts";
import { ProviderStoreError } from "../application/store-error.ts";
import { providerCompletionQuery, readProviderCompletion } from "./provider-completion.ts";
import { providerAdmissionQuery, readProviderAdmission } from "./provider-admission.ts";
import {
  ProviderTransactionObservations,
  type ProviderTransactionContext,
} from "./transaction-observation.ts";
export const providerStoreConfigSchema = z.strictObject({
  host: z.string().min(1).max(253),
  port: z.number().int().min(1).max(65535),
  database: z.string().min(1).max(63),
  user: z.string().regex(/^[a-z_][a-z0-9_]{0,62}$/u),
  password: z.string().min(1).max(512),
  ca: z.string().min(64).max(32768),
  servername: z.string().min(1).max(253),
  serverId: z.uuid(),
  providerId: z.uuid(),
  owner: z.strictObject({
    generation: z.uuid(),
    runtimeId: z.string().min(1).max(128),
    containerId: z.string().regex(/^[a-f0-9]{64}$/u),
    artifactHash: z.string().regex(/^[a-f0-9]{64}$/u),
  }),
});
export type ProviderStoreConfig = z.infer<typeof providerStoreConfigSchema>;
const rowColumns =
  "operation_id,generation::text,owner_generation::text,state,outcome,value,revision::integer,input_hash";
export class PostgresProviderStore implements ProviderStore {
  readonly providerId: string;
  readonly owner: ProviderOwner;
  #config: ProviderStoreConfig;
  #pool: FencedPostgresPool;
  #epoch: string | undefined;
  #verified = false;
  #failure = new FirstDatabaseFailure();
  readonly #transactions = new ProviderTransactionObservations(databaseDiagnosticNow);
  #closed = false;
  #failed = false;
  #verifier: RuntimeReceiptVerifier;
  constructor(raw: ProviderStoreConfig, verifier: RuntimeReceiptVerifier) {
    const config = providerStoreConfigSchema.parse(raw);
    this.#config = Object.freeze(config);
    this.providerId = config.providerId;
    this.owner = Object.freeze(config.owner);
    this.#verifier = verifier;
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
      application_name: `pqe.provider.${config.owner.generation}`,
      options: `${durablePostgresConnectionOption} -c idle_in_transaction_session_timeout=500 -c transaction_timeout=1000 -c timezone=UTC`,
    });
  }
  diagnostics() {
    return Object.freeze({
      ready: this.ready,
      ledger: "not_sampled" as const,
      firstFailure: this.#failure.snapshot(),
      pool: this.#pool.diagnostics(),
      transactions: this.#transactions.snapshot(),
    });
  }
  observeSettlementOverrun(operationId: string): void {
    this.#transactions.captureOverrun(operationId);
  }
  get ready() {
    return this.#verified && !this.#failed && this.#pool.isUsable() && this.#epoch !== undefined;
  }
  async metrics() {
    if (!this.ready) {
      throw new Error("PROVIDER_METRICS_UNAVAILABLE");
    }
    const identity = z
      .strictObject({
        stored: z.number().int().min(0).max(1000000),
        maximum: z.number().int().min(1).max(1000000),
        activeLimit: z.number().int().min(1).max(24),
      })
      .parse(
        (
          await this.#pool.query<Record<string, unknown>>(
            'SELECT stored_operations AS stored,maximum_operations AS maximum,active_limit AS "activeLimit" FROM pqe_control.provider_identity WHERE singleton',
          )
        ).rows[0],
      );
    const operations = z
      .strictObject({
        running: z.number().int().nonnegative(),
        unknown: z.number().int().nonnegative(),
      })
      .parse(
        (
          await this.#pool.query<Record<string, unknown>>({
            text: "SELECT count(*) FILTER(WHERE state='running')::integer AS running,count(*) FILTER(WHERE state='unknown')::integer AS unknown FROM pqe_control.provider_operations WHERE provider_id=$1 AND state<>'settled'",
            values: [this.providerId],
          })
        ).rows[0],
      );
    if (
      identity.stored > identity.maximum ||
      operations.running + operations.unknown > identity.activeLimit
    ) {
      throw new Error("PROVIDER_METRICS_LEDGER_INVARIANT");
    }
    return Object.freeze({
      pool: this.#pool.snapshot(),
      ...identity,
      ...operations,
      transactions: this.#transactions.snapshot(),
    });
  }
  async verify(): Promise<void> {
    if (this.#failed || this.#closed || !this.#pool.isUsable()) {
      throw new Error("PROVIDER_STORE_PERMANENTLY_FENCED");
    }
    const row = (
      await this.#pool.query<Record<string, unknown>>(
        `SELECT current_database() AS database,current_user AS role,(SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,rolconnlimit,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,${postgresDurabilityColumns} FROM pg_roles WHERE rolname=current_user`,
      )
    ).rows[0];
    if (
      row?.database !== this.#config.database ||
      row.role !== this.#config.user ||
      row.marker !== this.#config.serverId ||
      row.rolconnlimit !== 2 ||
      row.rolsuper !== false ||
      row.rolbypassrls !== false ||
      row.rolcreatedb !== false ||
      row.rolcreaterole !== false
    ) {
      this.#pool.fence();
      throw new Error("PROVIDER_STORE_IDENTITY_GUARD");
    }

    if (!postgresDurabilityIsValid(row)) {
      this.#pool.fence();
      throw new Error("PROVIDER_STORE_DURABILITY_GUARD");
    }

    this.#verified = true;
  }
  async claim(previousReceipt?: RuntimeReceipt): Promise<void> {
    if (this.#epoch) {
      return;
    }
    if (previousReceipt && !(await this.#verifier.verify(previousReceipt))) {
      throw new Error("UNTRUSTED_PROVIDER_FENCE");
    }
    this.#epoch = await this.#transaction({ kind: "claim" }, async (client) => {
      const row = (
        await client.query<Record<string, unknown>>(
          "SELECT provider_id::text,owner_epoch::text,owner_generation::text,owner_runtime,owner_container FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
        )
      ).rows[0];
      if (row?.provider_id !== this.providerId) {
        throw new Error("FOREIGN_PROVIDER_IDENTITY");
      }
      if (
        row.owner_generation !== null &&
        (previousReceipt?.generation !== row.owner_generation ||
          previousReceipt?.runtimeId !== row.owner_runtime ||
          previousReceipt?.containerId !== row.owner_container)
      ) {
        throw new Error("STALE_PROVIDER_OWNER");
      }
      await client.query({
        text: "INSERT INTO pqe_control.provider_generations(id,runtime_id,container_id,artifact_hash,state) VALUES($1,$2,$3,$4,'active')",
        values: [
          this.owner.generation,
          this.owner.runtimeId,
          this.owner.containerId,
          this.owner.artifactHash,
        ],
      });
      const next = (
        await client.query<Record<string, unknown>>({
          text: "UPDATE pqe_control.provider_identity SET owner_epoch=owner_epoch+1,owner_generation=$1,owner_runtime=$2,owner_container=$3 WHERE singleton RETURNING owner_epoch::text",
          values: [this.owner.generation, this.owner.runtimeId, this.owner.containerId],
        })
      ).rows[0]?.owner_epoch;
      await client.query({
        text: "UPDATE pqe_control.provider_operations SET state='unknown' WHERE provider_id=$1 AND state='running' AND owner_generation<>$2",
        values: [this.providerId, this.owner.generation],
      });
      return z
        .string()
        .regex(/^[1-9][0-9]*$/u)
        .parse(next);
    });
  }
  #status(row: Record<string, unknown> | undefined, operationId: string): ProviderStatus {
    if (row?.state !== "settled") {
      return providerStatusSchema.parse({
        state: row?.state === "running" ? "running" : "unknown",
        operationId,
      });
    }
    return providerStatusSchema.parse({
      state: "settled",
      receipt: { providerId: this.providerId, operationId, revision: row.revision },
      outcome: row.outcome,
      value: row.value,
    });
  }
  async status(operationId: string): Promise<ProviderStatus> {
    z.string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(operationId);
    if (!this.ready) {
      throw new Error("PROVIDER_NOT_READY");
    }
    return this.#status(
      (
        await this.#pool.query<Record<string, unknown>>({
          text: `SELECT ${rowColumns.replace(",value,", ",NULL::jsonb AS value,")} FROM pqe_control.provider_operations WHERE provider_id=$1 AND operation_id=$2`,
          values: [this.providerId, operationId],
        })
      ).rows[0],
      operationId,
    );
  }
  async begin(
    operationId: string,
    generation: string,
    inputHash: string,
    expired: boolean,
  ): Promise<{ readonly fresh: boolean; readonly status: ProviderStatus }> {
    z.string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(operationId);
    z.uuid().parse(generation);
    z.string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(inputHash);

    return await this.#transaction({ kind: "begin", operationId }, async (client) => {
      // Keep a fresh statement snapshot after any owner-lock wait, including cancellation inserts.
      await this.#fence(client);
      const epoch = this.#epoch;

      if (!this.ready || epoch === undefined) {
        throw new Error("PROVIDER_NOT_READY");
      }

      const result = await client.query<Record<string, unknown>>({
        ...providerAdmissionQuery,
        values: [
          this.providerId,
          operationId,
          generation,
          this.owner.generation,
          epoch,
          this.owner.runtimeId,
          this.owner.containerId,
          inputHash,
          expired,
        ],
      });
      const admission = readProviderAdmission(result.rows, {
        providerId: this.providerId,
        operationId,
        generation,
        inputHash,
        epoch,
        owner: this.owner,
        expired,
      });

      return { fresh: admission.fresh, status: this.#status(admission.row, operationId) };
    });
  }
  async cancel(operationId: string, generation: string): Promise<void> {
    z.string()
      .regex(/^[a-f0-9]{64}$/u)
      .parse(operationId);
    z.uuid().parse(generation);
    await this.#transaction({ kind: "cancel", operationId }, async (client) => {
      const identity = await this.#fence(client);
      const existing = (
        await client.query<Record<string, unknown>>({
          text: `SELECT ${rowColumns} FROM pqe_control.provider_operations WHERE provider_id=$1 AND operation_id=$2 FOR UPDATE`,
          values: [this.providerId, operationId],
        })
      ).rows[0];
      if (existing) {
        if (existing.generation !== generation) {
          throw new Error("FOREIGN_PROVIDER_GENERATION");
        }
        if (existing.state !== "settled") {
          await client.query({
            text: "UPDATE pqe_control.provider_operations SET outcome='cancelled' WHERE provider_id=$1 AND operation_id=$2",
            values: [this.providerId, operationId],
          });
        }
        return;
      }
      if (
        typeof identity.stored_operations !== "number" ||
        typeof identity.maximum_operations !== "number" ||
        identity.stored_operations >= identity.maximum_operations
      ) {
        throw new Error("PROVIDER_JOURNAL_QUOTA_EXHAUSTED");
      }
      await client.query({
        text: "INSERT INTO pqe_control.provider_operations(provider_id,operation_id,generation,owner_generation,owner_runtime,owner_container,state,outcome,value) VALUES($1,$2,$3,$4,$5,$6,'settled','cancelled','null'::jsonb)",
        values: [
          this.providerId,
          operationId,
          generation,
          this.owner.generation,
          this.owner.runtimeId,
          this.owner.containerId,
        ],
      });
      await client.query(
        "UPDATE pqe_control.provider_identity SET stored_operations=stored_operations+1 WHERE singleton",
      );
    });
  }
  async finish(
    operationId: string,
    outcome: "ready" | "cancelled" | "rejected",
    value: unknown,
  ): Promise<ProviderStatus> {
    if (plainBytes(value) > 65536) {
      throw new Error("PROVIDER_VALUE_LIMIT");
    }

    return await this.#transaction({ kind: "finish", operationId }, async (client) => {
      const epoch = this.#epoch;

      if (!this.ready || epoch === undefined) {
        throw new Error("PROVIDER_NOT_READY");
      }

      const result = await client.query<Record<string, unknown>>({
        ...providerCompletionQuery,
        values: [
          this.providerId,
          operationId,
          outcome,
          JSON.stringify(value),
          this.owner.generation,
          epoch,
          this.owner.runtimeId,
          this.owner.containerId,
        ],
      });

      const row = readProviderCompletion(result.rows, {
        providerId: this.providerId,
        operationId,
        epoch,
        owner: this.owner,
      });

      return this.#status(row, operationId);
    });
  }
  async reconcile(receipt: RuntimeReceipt): Promise<number> {
    if (!(await this.#verifier.verify(receipt))) {
      throw new Error("UNTRUSTED_PROVIDER_FENCE");
    }
    return await this.#transaction({ kind: "reconcile" }, async (client) => {
      await this.#fence(client);
      const result = await client.query({
        text: "UPDATE pqe_control.provider_operations SET state='settled',outcome='cancelled',value='null'::jsonb,revision=revision+1 WHERE provider_id=$1 AND owner_generation=$2 AND owner_runtime=$3 AND owner_container=$4 AND state='unknown'",
        values: [this.providerId, receipt.generation, receipt.runtimeId, receipt.containerId],
      });
      await client.query({
        text: "UPDATE pqe_control.provider_generations SET state='retired' WHERE id=$1 AND runtime_id=$2 AND container_id=$3 AND NOT EXISTS(SELECT 1 FROM pqe_control.provider_operations WHERE owner_generation=$1 AND state<>'settled')",
        values: [receipt.generation, receipt.runtimeId, receipt.containerId],
      });
      return result.rowCount ?? 0;
    });
  }
  async #fence(client: PoolClient): Promise<Record<string, unknown>> {
    if (!this.ready) {
      throw new Error("PROVIDER_NOT_READY");
    }
    const row = (
      await client.query<Record<string, unknown>>(
        "SELECT provider_id::text,owner_epoch::text,owner_generation::text,owner_runtime,owner_container,stored_operations,maximum_operations,active_limit FROM pqe_control.provider_identity WHERE singleton FOR UPDATE",
      )
    ).rows[0];
    if (
      row?.provider_id !== this.providerId ||
      row.owner_epoch !== this.#epoch ||
      row.owner_generation !== this.owner.generation ||
      row.owner_runtime !== this.owner.runtimeId ||
      row.owner_container !== this.owner.containerId
    ) {
      throw new Error("PROVIDER_EPOCH_FENCED");
    }
    return row;
  }
  async #transaction<T>(
    context: ProviderTransactionContext,
    work: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    if (!this.#verified || this.#failed || this.#closed || !this.#pool.isUsable()) {
      throw new ProviderStoreError("not_started");
    }
    let client: PoolClient;
    const observation = this.#transactions.start(context);
    const checkoutStartedAt = databaseDiagnosticNow();
    try {
      client = await this.#pool.connect();
    } catch (error) {
      observation.finish("not_started");
      this.#failure.record("checkout", error, checkoutStartedAt);
      throw new ProviderStoreError("not_started", { cause: error });
    }
    let uncertain = false;
    let committing = false;
    let committed = false;
    let stage: DatabaseFailureStage = "begin";
    let stageStartedAt = databaseDiagnosticNow();
    try {
      if (!this.#pool.isUsable()) {
        throw new ProviderStoreError("not_started");
      }
      observation.phase("begin");
      await client.query("BEGIN");
      stage = "work";
      stageStartedAt = databaseDiagnosticNow();
      observation.phase("work");
      const value = await work(client);
      committing = true;
      stage = "commit";
      stageStartedAt = databaseDiagnosticNow();
      observation.phase("commit");
      await client.query("COMMIT");
      committed = true;
      observation.phase("release");
      return value;
    } catch (error) {
      this.#failure.record(stage, error, stageStartedAt);
      uncertain = committing;
      const rollbackStartedAt = databaseDiagnosticNow();
      try {
        observation.phase("rollback");
        await client.query("ROLLBACK");
        observation.phase("release");
      } catch (rollbackError) {
        this.#failure.record("rollback", rollbackError, rollbackStartedAt);
        uncertain = true;
      }
      if (uncertain) {
        this.#failed = true;
        this.#pool.fence();
      }
      throw new ProviderStoreError(uncertain ? "uncertain" : "not_started", { cause: error });
    } finally {
      try {
        client.release(uncertain || !this.#pool.isUsable());
      } finally {
        let outcome: "committed" | "not_started" | "uncertain" = "not_started";

        if (committed) {
          outcome = "committed";
        } else if (uncertain) {
          outcome = "uncertain";
        }

        observation.finish(outcome);
      }
    }
  }
  async close(): Promise<void> {
    try {
      if (this.ready) {
        await this.#transaction({ kind: "close" }, async (client) => {
          await this.#fence(client);
          const remaining = (
            await client.query<Record<string, unknown>>({
              text: "SELECT count(*)::integer AS count FROM pqe_control.provider_operations WHERE provider_id=$1 AND owner_generation=$2 AND state<>'settled'",
              values: [this.providerId, this.owner.generation],
            })
          ).rows[0]?.count;
          if (remaining !== 0) {
            throw new Error("PROVIDER_OPERATIONS_REMAIN_CHARGED");
          }
          await client.query({
            text: "UPDATE pqe_control.provider_generations SET state='retired' WHERE id=$1",
            values: [this.owner.generation],
          });
          await client.query(
            "UPDATE pqe_control.provider_identity SET owner_epoch=owner_epoch+1,owner_generation=NULL,owner_runtime=NULL,owner_container=NULL WHERE singleton",
          );
        });
      }
    } finally {
      await this.disconnect();
    }
  }
  async disconnect(): Promise<void> {
    this.#closed = true;
    this.#verified = false;
    await this.#pool.close();
  }
}
