import { isIP } from "node:net";
import * as z from "zod";
import { AdmissionError } from "../../application/admission.ts";
import type {
  SourceAdapter,
  SourceContext,
  SourceOperation,
  SourceSettlement,
} from "../../application/generic-contracts.ts";
import { delay } from "../../application/ports.ts";
import { SourceFailure } from "../../application/source-failure.ts";
import {
  sourcePolicyShape,
  withSourceDefaults,
  type WithDefaults,
} from "../../application/source-settings.ts";
import { boundary, deferred, TaskFailure, untilAborted } from "../../application/task-boundary.ts";
import { identifier, plainBytes, snapshot, type Schema } from "../../domain/query-model.ts";
import { MysqlConnection, MysqlServerFailure } from "./connection.ts";

const maximumResultBytes = 65536;
const tenantSchema = z.strictObject({
  tenantId: identifier,
  user: z.string().regex(/^[a-zA-Z0-9_]{1,32}$/u),
  database: z.string().regex(/^[a-zA-Z0-9_]{1,64}$/u),
  password: z.string().min(1).max(512),
});
export const mysqlSourceConfigSchema = z
  .strictObject({
    id: identifier,
    serverId: z.uuid(),
    host: z.hostname().refine((host) => !isIP(host)),
    port: z.number().int().min(1).max(65535),
    ca: z.string().min(64).max(32768),
    capacity: z.number().int().min(1).max(6),
    rootReserve: z.number().int().min(0).max(5),
    /** "source" keeps an unproven settlement from closing the engine; optional groups only. */
    failureScope: z.enum(["engine", "source"]).optional(),
    /** Leases one tenant may hold; defaults to `capacity`. The reserve and queue scale with it. */
    tenantCapacity: z.number().int().min(1).max(6).optional(),
    maxQueuedTasks: z.number().int().nonnegative().max(128),
    maxDurationMs: z.number().int().min(1).max(1500),
    ...sourcePolicyShape,
    cleanupMs: z.number().int().min(1).max(1000),
    tenants: z.array(tenantSchema).min(1).max(128),
  })
  .refine(
    ({ tenants, capacity, rootReserve, tenantCapacity = capacity }) =>
      rootReserve < capacity &&
      tenantCapacity <= capacity &&
      new Set(tenants.map(({ tenantId }) => tenantId)).size === tenants.length &&
      new Set(tenants.map(({ user }) => user)).size === tenants.length &&
      new Set(tenants.map(({ database }) => database.toLowerCase())).size === tenants.length,
    "Expected distinct tenant IDs, readers and schemas, with a root reserve below capacity and a tenant share within it",
  );
export type MysqlSourceConfig = z.infer<typeof mysqlSourceConfigSchema>;
type MysqlTenant = z.infer<typeof tenantSchema>;

export interface MysqlVariant {
  readonly id: string;
  readonly text: string;
  readonly parameters: Schema<readonly unknown[]>;
  readonly row: Schema<unknown>;
  readonly maxRows: number;
  readonly maxBytes: number;
}

const requestSchema = z.strictObject({
  variant: identifier,
  parameters: z.array(z.unknown()).max(64),
});
const parametersSchema = z
  .array(z.union([z.string().max(16384), z.number(), z.boolean(), z.null()]))
  .max(64);
const connectionIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/u);
const sessionSchema = z.tuple([
  z.strictObject({
    id: connectionIdSchema,
    serverId: z.uuid(),
    account: z.string(),
    databaseName: z.string(),
    version: z.string().regex(/^8\.4\.\d+(?:[-+].*)?$/u),
  }),
]);
const processListSchema = z.array(z.strictObject({ id: connectionIdSchema })).max(2);
const sessionSql =
  "SELECT CAST(CONNECTION_ID() AS CHAR) AS id, @@server_uuid AS serverId, CURRENT_USER() AS account, DATABASE() AS databaseName, VERSION() AS version";
const plainValue: Schema<unknown> = { parse: (value) => value };
const confirmed: SourceSettlement = Object.freeze({ state: "settled", unknownRemoteOutcomes: 0 });
const unconfirmed: SourceSettlement = Object.freeze({ state: "debt", unknownRemoteOutcomes: 0 });

interface VerifiedPair {
  readonly serverId: string;
  readonly connectionId: string;
  readonly observerId: string;
}

export class MysqlSource implements SourceAdapter {
  readonly kind = "mysql";
  readonly capacityScope = "local_and_remote";
  readonly cancellation = "active_cancel";
  readonly maxBatchSize = 50;
  readonly id: string;
  readonly capacity: number;
  readonly rootReserve: number;
  readonly failureScope: "engine" | "source";
  readonly tenantCapacity: number;
  readonly maxQueuedTasks: number;
  readonly maxDurationMs: number;
  readonly optionalAdmission: NonNullable<SourceAdapter["optionalAdmission"]>;
  readonly breaker?: NonNullable<SourceAdapter["breaker"]>;
  readonly #config: MysqlSourceConfig;
  readonly #variants = new Map<string, MysqlVariant>();
  readonly #tenants: ReadonlyMap<string, MysqlTenant>;
  #active = 0;
  #debt = 0;

  constructor(
    config: WithDefaults<MysqlSourceConfig, "port" | "cleanupMs">,
    variants: readonly MysqlVariant[],
  ) {
    this.#config = mysqlSourceConfigSchema.parse(
      withSourceDefaults(config, { capacity: 6, port: 3306, cleanupMs: 1000 }),
    );
    this.#tenants = new Map(this.#config.tenants.map((tenant) => [tenant.tenantId, tenant]));
    this.id = this.#config.id;
    this.capacity = this.#config.capacity;
    this.rootReserve = this.#config.rootReserve;
    this.failureScope = this.#config.failureScope ?? "engine";
    this.tenantCapacity = this.#config.tenantCapacity ?? this.#config.capacity;
    this.maxQueuedTasks = this.#config.maxQueuedTasks;
    this.maxDurationMs = this.#config.maxDurationMs;
    this.optionalAdmission = this.#config.optionalAdmission ?? "queue";
    if (this.#config.breaker) {
      this.breaker = this.#config.breaker;
    }
    for (const variant of variants) {
      identifier.parse(variant.id);
      if (
        this.#variants.has(variant.id) ||
        !/^\s*SELECT\b/iu.test(variant.text) ||
        Buffer.byteLength(variant.text) > 16384 ||
        !Number.isSafeInteger(variant.maxRows) ||
        variant.maxRows < 1 ||
        variant.maxRows > this.maxBatchSize ||
        !Number.isSafeInteger(variant.maxBytes) ||
        variant.maxBytes < 2 ||
        variant.maxBytes > maximumResultBytes
      ) {
        throw new Error("INVALID_MYSQL_VARIANT");
      }
      this.#variants.set(variant.id, Object.freeze({ ...variant }));
    }
  }

  healthy(): boolean {
    return this.#debt === 0;
  }

  snapshot(): Readonly<{ active: number; debt: number }> {
    return Object.freeze({ active: this.#active, debt: this.#debt });
  }

  intentIdentity(): Readonly<{ serverId: string }> {
    return { serverId: this.#config.serverId };
  }

  start(input: unknown, context: SourceContext): SourceOperation {
    context.throwIfExpired();
    if (!this.healthy()) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    if (this.#active >= this.capacity) {
      throw new AdmissionError("OVERLOADED");
    }

    const tenant = this.#tenants.get(context.tenantId);
    const parsed = requestSchema.safeParse(input);
    const variant = parsed.success ? this.#variants.get(parsed.data.variant) : undefined;
    let parameters: z.infer<typeof parametersSchema>;
    try {
      if (!tenant || !parsed.success || !variant) {
        throw new Error("UNREGISTERED_MYSQL_TENANT_OR_VARIANT");
      }
      parameters = snapshot(
        parametersSchema,
        variant.parameters.parse(parsed.data.parameters),
        16384,
      );
    } catch (cause) {
      throw new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
    }

    const deadline = Math.min(context.deadlineAtMs, context.clock.now() + this.maxDurationMs);
    const task = boundary(context.clock, deadline, context.signal, "UPSTREAM_TIMEOUT");
    const settlement = deferred<SourceSettlement>();
    this.#active++;
    const result = Promise.resolve()
      .then(() =>
        this.#run(tenant, variant, parameters, context, task.signal, deadline, settlement.resolve),
      )
      .finally(() => task.dispose());
    return {
      result: untilAborted(result, task.signal),
      settled: settlement.promise,
      cancel: (reason) => task.cancel(reason),
    };
  }

  async #run(
    tenant: MysqlTenant,
    variant: MysqlVariant,
    parameters: z.infer<typeof parametersSchema>,
    context: SourceContext,
    signal: AbortSignal,
    deadline: number,
    settle: (report: SourceSettlement) => void,
  ): Promise<readonly unknown[]> {
    const checkDeadline = () => {
      signal.throwIfAborted();
      if (context.clock.now() >= deadline) {
        throw new TaskFailure("UPSTREAM_TIMEOUT");
      }
    };
    let control: MysqlConnection | undefined;
    let observerId: string | undefined;
    let worker: MysqlConnection | undefined;
    let pair: VerifiedPair | undefined;
    let registration: Promise<void> | undefined;
    let rolledBack = false;
    let proven: boolean;
    const rows: unknown[] = [];
    try {
      checkDeadline();
      const { host, port, ca, serverId } = this.#config;
      const options = {
        host,
        port,
        ca,
        user: tenant.user,
        password: tenant.password,
        database: tenant.database,
        connectTimeout: this.maxDurationMs,
      };
      control = new MysqlConnection(options);
      await untilAborted(control.ready, signal);
      observerId = await this.#session(control, tenant, signal);
      checkDeadline();
      worker = new MysqlConnection(options);
      await untilAborted(worker.ready, signal);
      const connectionId = await this.#session(worker, tenant, signal);
      if (
        connectionId === observerId ||
        !(await this.#visible(control, observerId, connectionId, signal))
      ) {
        throw new SourceFailure("transport", "UPSTREAM_ERROR");
      }

      pair = { serverId, connectionId, observerId };
      registration = context.acquired({ serverId, connectionId });
      await untilAborted(registration, signal);
      registration = undefined;
      checkDeadline();
      await untilAborted(
        worker.query(`SET SESSION max_execution_time = ${this.maxDurationMs}`),
        signal,
      );
      checkDeadline();
      await untilAborted(worker.query("START TRANSACTION READ ONLY"), signal);
      checkDeadline();
      let bytes = 2;
      await untilAborted(
        worker.select(variant.text, parameters, (raw) => {
          if (rows.length >= variant.maxRows) {
            throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
          }
          let row: unknown;
          try {
            row = variant.row.parse(raw);
            bytes += plainBytes(row) + (rows.length === 0 ? 0 : 1);
          } catch (cause) {
            throw new SourceFailure("invalid_response", "INVALID_RESULT", { cause });
          }
          if (bytes > variant.maxBytes) {
            throw new SourceFailure("invalid_response", "RESPONSE_LIMIT");
          }
          rows.push(snapshot(plainValue, row, variant.maxBytes));
        }),
        signal,
      );
      checkDeadline();
      await untilAborted(worker.query("ROLLBACK"), signal);
      rolledBack = true;
    } catch (error) {
      if (error instanceof MysqlServerFailure && error.serverCode === "ER_QUERY_TIMEOUT") {
        throw new SourceFailure("server", "UPSTREAM_TIMEOUT");
      }
      if (signal.aborted || error instanceof TaskFailure) {
        throw error;
      }
      throw new SourceFailure("transport", "UPSTREAM_ERROR");
    } finally {
      proven = await this.#cleanup(context, worker, control, pair, rolledBack, observerId);
      // Cancellation can interrupt the logical wait above. Stop the worker promptly,
      // then join the original registration before returning the slot or sending settle.
      if (registration) {
        await Promise.allSettled([registration]);
      }
      const report = proven ? confirmed : unconfirmed;
      if (proven) {
        this.#active--;
      } else {
        this.#debt++;
      }
      settle(
        pair
          ? {
              ...report,
              resourceIdentity: { serverId: pair.serverId, connectionId: pair.connectionId },
            }
          : report,
      );
    }
    if (!proven) {
      throw new TaskFailure("SOURCE_DEBT");
    }
    checkDeadline();
    return Object.freeze(rows);
  }

  async #session(
    connection: MysqlConnection,
    tenant: MysqlTenant,
    signal: AbortSignal,
  ): Promise<string> {
    signal.throwIfAborted();
    const [session] = sessionSchema.parse(await untilAborted(connection.query(sessionSql), signal));
    if (session.serverId !== this.#config.serverId) {
      const cause = new Error("MYSQL_SERVER_ID_DIFFERS");
      throw new SourceFailure("rejected", "UPSTREAM_ERROR", { cause });
    }
    if (
      session.id !== String(connection.threadId) ||
      !session.account.startsWith(`${tenant.user}@`) ||
      session.databaseName !== tenant.database
    ) {
      throw new SourceFailure("transport", "UPSTREAM_ERROR");
    }
    return session.id;
  }

  async #visible(
    control: MysqlConnection,
    observerId: string,
    connectionId: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    signal.throwIfAborted();
    const rows = processListSchema.parse(
      await untilAborted(
        control.query(
          `SELECT CAST(ID AS CHAR) AS id FROM performance_schema.processlist WHERE ID IN (${observerId}, ${connectionId})`,
        ),
        signal,
      ),
    );
    if (!rows.some(({ id }) => id === observerId)) {
      throw new SourceFailure("transport", "UPSTREAM_ERROR");
    }
    return rows.some(({ id }) => id === connectionId);
  }

  async #cleanup(
    context: SourceContext,
    worker: MysqlConnection | undefined,
    control: MysqlConnection | undefined,
    pair: VerifiedPair | undefined,
    rolledBack: boolean,
    observerId: string | undefined,
  ): Promise<boolean> {
    const cleanup = boundary(
      context.clock,
      context.clock.now() + this.#config.cleanupMs,
      new AbortController().signal,
      "UPSTREAM_TIMEOUT",
    );
    const { signal } = cleanup;
    // Before a worker is opened, the control session can only be released after its startup
    // exchange has completed. A lost control connection does not acknowledge that exchange.
    let proven = !worker && (!control || observerId !== undefined);
    try {
      if (worker && control && pair) {
        if (!rolledBack) {
          // A KILL reply (including "no such thread") still requires independent evidence.
          try {
            await untilAborted(control.query(`KILL CONNECTION ${pair.connectionId}`), signal);
          } catch (error) {
            if (!(
              error instanceof MysqlServerFailure && error.serverCode === "ER_NO_SUCH_THREAD"
            )) {
              throw error;
            }
          }
        }
        await untilAborted(worker.close(), signal);
        while (await this.#visible(control, pair.observerId, pair.connectionId, signal)) {
          await delay(context.clock, 25, signal);
        }
        proven = true;
      }
    } catch {
      proven = false;
    } finally {
      try {
        await untilAborted(Promise.all([worker?.close(), control?.close()]), signal);
      } catch {
        proven = false;
      } finally {
        cleanup.dispose();
      }
    }
    return proven;
  }
}
