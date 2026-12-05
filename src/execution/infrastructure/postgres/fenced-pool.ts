import {
  Pool,
  type ClientConfig,
  type PoolClient,
  type PoolConfig,
  type QueryConfig,
  type QueryResult,
} from "pg";
import { types } from "node:util";
import { BoundedPostgresClient } from "./bounded-client.ts";
import {
  FirstDatabaseFailure,
  databaseDiagnosticNow,
} from "../../../shared/infrastructure/database-diagnostic.ts";
import { BoundedDatabaseTimings } from "../../../shared/infrastructure/database-timing.ts";

/** No client or SQL operation was acquired by this rejected checkout. */
export class PostgresPoolOverloadedError extends Error {
  constructor(reason: "queue_limit" | "queue_timeout", options?: ErrorOptions) {
    super("POSTGRES_POOL_" + reason.toUpperCase(), options);
  }
}

function isNativeQueueTimeout(error: unknown): boolean {
  // Node 24 supplies the native brand check; the project's ES2023 type library does not. Node 22
  // lacks it and gets the same brand check from util.types.isNativeError, which Node deprecates only
  // in favour of Error.isError, so the classification is the same on every supported runtime.
  const isError: unknown = Reflect.get(Error, "isError") ?? Reflect.get(types, "isNativeError");

  if (
    typeof error !== "object" ||
    error === null ||
    typeof isError !== "function" ||
    Reflect.apply(isError, Error, [error]) !== true ||
    types.isProxy(error)
  ) {
    return false;
  }

  if (Object.getPrototypeOf(error) !== Error.prototype) {
    return false;
  }

  const message = Object.getOwnPropertyDescriptor(error, "message");

  return (
    message?.value === "timeout exceeded when trying to connect" &&
    !Reflect.has(error, "code") &&
    !Reflect.has(error, "cause")
  );
}

/** Control roles cannot replace uncertain sessions repeatedly within the same process allocation. */
export class FencedPostgresPool {
  #pool: Pool;
  #established = new Set<PoolClient>();
  #construction: object = {};
  #closed = false;
  #fenced = false;
  #ending: Promise<void> | undefined;
  #failure = new FirstDatabaseFailure();
  #timings = new BoundedDatabaseTimings();
  constructor(config: PoolConfig) {
    const recordConstruction = () => {
      this.#construction = {};
    };
    const ObservedClient = class extends BoundedPostgresClient {
      constructor(clientConfig?: ClientConfig) {
        recordConstruction();
        super(clientConfig);
      }
    };

    this.#pool = new Pool({ ...config, Client: ObservedClient, max: 2 });
    this.#pool.on("connect", (client) => {
      this.#established.add(client);
      client.on("error", (error: unknown) => {
        this.#failure.record("client_transport", error);
        this.fence();
      });
    });
    this.#pool.on("remove", (client) => {
      this.#established.delete(client);
    });
    this.#pool.on("error", (error: unknown) => {
      this.#failure.record("idle_transport", error);
      this.fence();
    });
  }
  diagnostics() {
    return Object.freeze({
      ...this.snapshot(),
      firstFailure: this.#failure.snapshot(),
      timings: this.#timings.snapshot(),
    });
  }
  isUsable(): boolean {
    return !this.#closed && !this.#fenced;
  }
  snapshot() {
    return Object.freeze({
      total: this.#pool.totalCount,
      idle: this.#pool.idleCount,
      queued: this.#pool.waitingCount,
      fenced: this.#fenced,
      closed: this.#closed,
      configuredMaximumUnits: 4,
    });
  }
  /** Borrowed-client operations report timing without transferring their connection ownership. */
  observeQuery(
    query: unknown,
    checkoutStartedAt: number | undefined,
    queryStartedAt: number | undefined,
    queryFinishedAt: number | undefined,
    failed: boolean,
    correlation?: unknown,
  ): void {
    if (
      checkoutStartedAt !== undefined &&
      queryStartedAt !== undefined &&
      queryFinishedAt !== undefined
    ) {
      this.#timings.record(
        query,
        queryStartedAt - checkoutStartedAt,
        queryFinishedAt - queryStartedAt,
        failed,
        correlation,
      );
    }
  }
  async connect(): Promise<PoolClient> {
    if (!this.isUsable()) {
      throw new Error("POSTGRES_POOL_FENCED");
    }
    if (this.#pool.waitingCount >= 64) {
      throw new PostgresPoolOverloadedError("queue_limit");
    }

    const construction = this.#construction;
    const previousWaiters = this.#pool.waitingCount;
    const establishedFull =
      this.#pool.totalCount === 2 && this.#pool.idleCount === 0 && this.#established.size === 2;
    let client: PoolClient;
    const startedAt = databaseDiagnosticNow();
    let queuedLocally = false;

    try {
      const checkout = this.#pool.connect();
      queuedLocally = establishedFull && this.#pool.waitingCount === previousWaiters + 1;
      client = await checkout;
    } catch (error) {
      this.#failure.record("checkout", error, startedAt);

      // The pinned driver may start a replacement after enqueueing. A matching message alone
      // cannot prove local admission failure; any intervening construction remains fail-closed.
      if (
        queuedLocally &&
        construction === this.#construction &&
        this.isUsable() &&
        this.#pool.totalCount === 2 &&
        this.#established.size === 2 &&
        isNativeQueueTimeout(error)
      ) {
        throw new PostgresPoolOverloadedError("queue_timeout", { cause: error });
      }

      this.fence();
      throw error;
    }

    if (!this.isUsable()) {
      client.release(true);
      throw new Error("POSTGRES_POOL_FENCED");
    }

    return client;
  }
  async query<T extends Record<string, unknown>>(
    query: string | QueryConfig<unknown[]>,
  ): Promise<QueryResult<T>> {
    const checkoutStartedAt = databaseDiagnosticNow();
    const client = await this.connect();
    let failed = false;
    const startedAt = databaseDiagnosticNow();
    try {
      return await client.query<T>(query);
    } catch (error) {
      failed = true;
      this.#failure.record("query", error, startedAt);
      this.fence();
      throw error;
    } finally {
      this.observeQuery(query, checkoutStartedAt, startedAt, databaseDiagnosticNow(), failed);
      client.release(failed || !this.isUsable());
    }
  }
  fence(): void {
    this.#fenced = true;
    void this.close().catch(() => {
      // The owner still awaits this same close promise; rejection never reopens admission.
    });
  }
  close(): Promise<void> {
    this.#closed = true;
    return (this.#ending ??= this.#pool.end());
  }
}
