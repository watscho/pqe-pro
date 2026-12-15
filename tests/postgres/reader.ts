import { deferred } from "../../src/execution/application/task-boundary.ts";
import { Pool, type PoolClient } from "pg";
import { z } from "zod";
import { performance } from "node:perf_hooks";
import { trustedScopeSchema, type TrustedScope } from "../delivery/inputs.ts";
import {
  abortReason,
  FixtureError,
  type Gate,
  type Lease,
  type FixtureContext,
} from "../delivery/fixtures.ts";
import { cancellationIdentity, sendCancel } from "./cancel.ts";
import { postgresConfigSchema, type PostgresConfig } from "./config.ts";

export interface Statement {
  readonly text: string;
  readonly values?: readonly unknown[];
}
export interface PostgresOptions {
  readonly max?: number;
  readonly applicationName?: string;
  readonly cancellation?: "active_cancel" | "server_timeout_only";
  /** Test harness may own a saturated dedicated pool; never exposed to loaders. */
  readonly pool?: Pool;
}
interface Counters {
  businessStatements: number;
  controlStatements: number;
  cancelRequests: number;
  cancelledStatements: number;
  serverTimeouts: number;
  acquisitionFailures: number;
  destroyedClients: number;
  idleErrors: number;
  uncertainOperations: number;
}

const metadataSchema = z.strictObject({
  pid: z.number().int().positive(),
  backendStart: z.string().min(1),
});
const sqlState = (error: unknown): string | undefined =>
  error instanceof Error && typeof Reflect.get(error, "code") === "string"
    ? String(Reflect.get(error, "code"))
    : undefined;

/** Dedicated direct-PG source owner; no pool or SQL reaches domain/application code. */
export class PostgresExecutor {
  readonly capacityScope = "local_and_remote" as const;
  readonly cancellation: "active_cancel" | "server_timeout_only";
  #config: PostgresConfig;
  #pool: Pool;
  #probePool: Pool;
  #gate: Gate;
  #active = 0;
  #activeCancels = 0;
  #peakCancels = 0;
  #debts = new Map<Lease, { pid: number; backendStart: string | undefined; confirm: () => void }>();
  #reconciliation: Promise<boolean> | undefined;
  #closing: Promise<void> | undefined;
  #idle: Promise<void> | undefined;
  #resolveIdle: (() => void) | undefined;
  #healthy = true;
  #serverVersion = "unverified";
  #counters: Counters = {
    businessStatements: 0,
    controlStatements: 0,
    cancelRequests: 0,
    cancelledStatements: 0,
    serverTimeouts: 0,
    acquisitionFailures: 0,
    destroyedClients: 0,
    idleErrors: 0,
    uncertainOperations: 0,
  };

  constructor(config: PostgresConfig, gate: Gate, options: PostgresOptions = {}) {
    this.#config = postgresConfigSchema.parse(config);
    this.#gate = gate;
    this.cancellation = options.cancellation ?? "active_cancel";
    const common = {
      ...config,
      ssl: false,
      application_name: options.applicationName ?? "pqe.catalog",
      connectionTimeoutMillis: 250,
      idleTimeoutMillis: 10_000,
      statement_timeout: 1500,
      query_timeout: 2000,
      options:
        "-c idle_in_transaction_session_timeout=1500 -c transaction_timeout=2500 -c timezone=UTC",
    };
    this.#pool = options.pool ?? new Pool({ ...common, max: options.max ?? 20 });
    this.#probePool = new Pool({
      ...common,
      application_name: `${common.application_name}.settlement`,
      max: 1,
      statement_timeout: 200,
      query_timeout: 300,
    });
    this.#pool.on("error", () => {
      this.#counters.idleErrors++;
    });
    this.#probePool.on("error", () => {
      this.#counters.idleErrors++;
    });
  }
  get healthy(): boolean {
    return this.#healthy && this.#debts.size === 0 && !this.#reconciliation && !this.#closing;
  }
  cancelTransports(): { active: number; peak: number } {
    return { active: this.#activeCancels, peak: this.#peakCancels };
  }
  snapshot() {
    return {
      kind: "postgres" as const,
      activeOperations: this.#active,
      capacityScope: this.capacityScope,
      cancellation: this.cancellation,
      serverVersion: this.#serverVersion,
      pool: {
        total: this.#pool.totalCount,
        idle: this.#pool.idleCount,
        waiting: this.#pool.waitingCount,
      },
      settlementPool: {
        total: this.#probePool.totalCount,
        idle: this.#probePool.idleCount,
        waiting: this.#probePool.waitingCount,
      },
      debt: this.#debts.size,
      healthy: this.healthy,
      counters: { ...this.#counters },
    };
  }

  async verify(): Promise<void> {
    const client = await this.#pool.connect();
    let valid = false;
    try {
      cancellationIdentity(client);
      this.#counters.controlStatements++;
      const result = await client.query<
        Record<string, unknown>
      >(`SELECT current_database() AS database, current_user AS role,
        current_setting('server_version_num')::integer AS version, current_setting('server_version') AS "serverVersion",
        current_setting('transaction_read_only') AS readonly, current_setting('statement_timeout') AS timeout,
        (SELECT cluster_id::text FROM pqe.ownership WHERE singleton) AS marker,
        (SELECT bool_and(relrowsecurity AND relforcerowsecurity AND relowner <> (SELECT oid FROM pg_roles WHERE rolname=current_user)) FROM pg_class WHERE oid IN ('pqe.catalog_product_cards'::regclass,'pqe.delivery_contexts'::regclass)) AS rls,
        rolsuper, rolbypassrls, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname=current_user`);
      const row = result.rows[0];
      if (
        row?.database !== this.#config.database ||
        row.role !== "pqe_reader" ||
        row.marker !== this.#config.clusterId ||
        row.readonly !== "on" ||
        row.timeout !== "1500ms" ||
        row.rls !== true ||
        row.rolsuper !== false ||
        row.rolbypassrls !== false ||
        row.rolcreaterole !== false ||
        row.rolcreatedb !== false ||
        typeof row.version !== "number" ||
        row.version < 170000 ||
        row.version >= 180000 ||
        typeof row.serverVersion !== "string"
      ) {
        throw new Error("POSTGRES_SAFETY_GUARD_FAILED");
      }
      this.#serverVersion = row.serverVersion;
      valid = true;
    } finally {
      client.release(!valid);
    }
  }

  /** Explicit owner-driven recovery; never retries business SQL or trusts elapsed time. */
  reconcile(): Promise<boolean> {
    if (this.#reconciliation) {
      return this.#reconciliation;
    }
    this.#reconciliation = this.reconcileDebts().finally(() => {
      this.#reconciliation = undefined;
    });
    return this.#reconciliation;
  }

  private async reconcileDebts(): Promise<boolean> {
    if (this.#active) {
      return false;
    }
    this.#healthy = false;
    try {
      await this.verify();
    } catch {
      return false;
    }
    const deadline = performance.now() + 2000;
    for (const [lease, identity] of this.#debts) {
      if (performance.now() >= deadline) {
        break;
      }
      if (await this.confirmSettlement(identity.pid, identity.backendStart, 1)) {
        this.#debts.delete(lease);
        lease.release();
        identity.confirm();
      }
    }
    this.#healthy = this.#debts.size === 0;
    return this.#healthy;
  }

  async read(
    scope: TrustedScope,
    context: FixtureContext<unknown>,
    kind: "root" | "preparation",
    statement: Statement,
  ): Promise<readonly Record<string, unknown>[]> {
    trustedScopeSchema.parse(scope);
    const timeoutCode = kind === "root" ? "ROOT_TIMEOUT" : "PREPARATION_TIMEOUT";
    const check = (reserve = 0) => {
      if (context.signal.aborted) {
        throw abortReason(context.signal);
      }
      if (context.clock.now() + reserve >= context.deadlineAtMs) {
        throw new FixtureError(timeoutCode, 504);
      }
    };
    check();
    if (!this.healthy) {
      throw new FixtureError("OVERLOADED", 503);
    }
    const lease = this.#gate.tryAcquire();
    if (!lease) {
      throw new FixtureError("OVERLOADED", 503);
    }
    this.#active++;
    let client: PoolClient | undefined;
    let inTransaction = false;
    let inFlight = false;
    let usedClient = false;
    let cleanup = false;
    let cancelRequested = false;
    let cancelPromise: Promise<void> | undefined;
    let broken = false;
    let metadata: { pid: number; backendStart: string } | undefined;
    let identity: { pid: number; secret: number } | undefined;
    const onClientError = () => {
      broken = true;
    };
    const onAbort = () => {
      if (
        cleanup ||
        !inFlight ||
        !identity ||
        cancelRequested ||
        this.cancellation !== "active_cancel"
      ) {
        return;
      }
      cancelRequested = true;
      this.#counters.cancelRequests++;
      this.#activeCancels++;
      this.#peakCancels = Math.max(this.#peakCancels, this.#activeCancels);
      cancelPromise = sendCancel(this.#config.host, this.#config.port, identity)
        .catch(() => {
          /* The positive server timeout remains the fallback; still await original SQL. */
        })
        .finally(() => {
          this.#activeCancels--;
        });
    };
    const query = async (command: Statement, control: boolean, timeoutMs: number) => {
      if (!client) {
        throw new Error("MISSING_PG_CLIENT");
      }
      if (control) {
        this.#counters.controlStatements++;
      } else {
        this.#counters.businessStatements++;
      }
      inFlight = true;
      usedClient = true;
      try {
        const config = {
          text: command.text,
          values: [...(command.values ?? [])],
          query_timeout: timeoutMs,
        };
        return await client.query<Record<string, unknown>>(config);
      } finally {
        inFlight = false;
      }
    };
    try {
      try {
        client = await this.#pool.connect();
      } catch {
        this.#counters.acquisitionFailures++;
        check();
        throw new FixtureError("OVERLOADED", 503);
      }
      client.on("error", onClientError);
      identity = cancellationIdentity(client);
      check(20);
      context.signal.addEventListener("abort", onAbort);
      await query({ text: "BEGIN READ ONLY" }, true, 400);
      inTransaction = true;
      check(20);
      const timeout = Math.min(1480, Math.floor(context.deadlineAtMs - context.clock.now() - 20));
      const settings = await query(
        {
          text: `SELECT set_config('statement_timeout',$1,true), set_config('lock_timeout',$1,true),
        set_config('pqe.tenant_id',$2,true), set_config('pqe.principal_id',$3,true), set_config('pqe.price_list_id',$4,true), set_config('pqe.currency',$5,true),
        pg_backend_pid() AS pid, (SELECT backend_start::text FROM pg_stat_activity WHERE pid=pg_backend_pid()) AS "backendStart"`,
          values: [
            String(timeout),
            scope.tenantId,
            scope.principalId,
            scope.priceListId,
            scope.currency,
          ],
        },
        true,
        400,
      );
      const settingsRow = settings.rows[0];
      metadata = metadataSchema.parse({
        pid: settingsRow?.pid,
        backendStart: settingsRow?.backendStart,
      });
      if (metadata.pid !== identity.pid) {
        throw new Error("POSTGRES_BACKEND_ID_MISMATCH");
      }
      check(20);
      const result = await query(statement, false, Math.max(400, timeout + 250));
      check();
      await query({ text: "COMMIT" }, true, 400);
      inTransaction = false;
      check();
      return result.rows;
    } catch (error) {
      const code = sqlState(error);
      if (code === "57014" || code === "55P03") {
        if (error instanceof Error && error.message.includes("due to user request")) {
          this.#counters.cancelledStatements++;
        } else {
          this.#counters.serverTimeouts++;
        }
        if (context.signal.aborted) {
          throw abortReason(context.signal);
        }
        throw new FixtureError(timeoutCode, 504);
      }
      if (!code && !(error instanceof FixtureError) && client) {
        broken = true;
      }
      if (code?.startsWith("08") || code === "57P01" || code === "57P02" || code === "57P03") {
        broken = true;
      }
      if (context.signal.aborted) {
        throw abortReason(context.signal);
      }
      if (error instanceof FixtureError) {
        throw error;
      }
      throw new FixtureError("UPSTREAM_ERROR", 502);
    } finally {
      cleanup = true;
      context.signal.removeEventListener("abort", onAbort);
      await cancelPromise;
      if (client && inTransaction && !broken) {
        try {
          await query({ text: "ROLLBACK" }, true, 400);
        } catch {
          broken = true;
        }
      }
      if (client) {
        client.removeListener("error", onClientError);
        const destroy = broken || cancelRequested || (context.signal.aborted && usedClient);
        if (destroy) {
          this.#counters.destroyedClients++;
        }
        client.release(destroy);
      }
      if (broken && identity) {
        this.#counters.uncertainOperations++;
        const proof = deferred<undefined>();
        this.#debts.set(lease, {
          pid: identity.pid,
          backendStart: metadata?.backendStart,
          confirm: () => proof.resolve(undefined),
        });
        const settled = await this.confirmSettlement(identity.pid, metadata?.backendStart);
        if (settled) {
          this.#debts.delete(lease);
          lease.release();
          proof.resolve(undefined);
        } else {
          context.onDebt?.(proof.promise);
          this.#healthy = false;
        }
      } else {
        lease.release();
      }
      this.#active--;
      if (this.#active === 0) {
        this.#resolveIdle?.();
        this.#resolveIdle = undefined;
        this.#idle = undefined;
      }
    }
  }

  private async confirmSettlement(
    pid: number,
    backendStart: string | undefined,
    attempts = 10,
  ): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        const result = await this.#probePool.query<{ present: boolean }>(
          "SELECT EXISTS (SELECT FROM pg_stat_activity WHERE pid=$1 AND usename=current_user AND ($2::timestamptz IS NULL OR backend_start=$2::timestamptz)) AS present",
          [pid, backendStart ?? null],
        );
        if (result.rows[0]?.present === false) {
          return true;
        }
      } catch {
        /* Preserve debt unless the server confirms disappearance. */
      }
      if (attempt + 1 < attempts) {
        await new Promise<void>((resolve) => setTimeout(resolve, 50));
      }
    }
    return false;
  }

  close(): Promise<void> {
    this.#closing ??= (async () => {
      if (this.#active > 0) {
        this.#idle ??= new Promise<void>((resolve) => {
          this.#resolveIdle = resolve;
        });
        await this.#idle;
      }
      await this.#pool.end();
      await this.#probePool.end();
    })();
    return this.#closing;
  }
}
