import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Client, Pool } from "pg";
import { z } from "zod";
import { loadPostgresConfig } from "../../src/catalog/infrastructure/postgres-config.ts";
import {
  localPostgresTarget,
  guardLocalPostgresPath,
} from "../../src/catalog/infrastructure/local-postgres-target.ts";
import {
  PostgresExecutor,
  type PostgresOptions,
} from "../../src/catalog/infrastructure/postgres-executor.ts";
import { BoundedGate, systemClock } from "../../src/execution/infrastructure/resources.ts";
import type { LabTaskContext } from "../../src/execution/application/ports.ts";

/** Statement that counts client backends of the current database outside an owned prefix. */
export const foreignClientsSql =
  "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE datname=current_database() AND backend_type='client backend' AND pid<>pg_backend_pid() AND application_name NOT LIKE $1";

/** Refuses before offered load when another session still uses the shared test database. */
export async function assertNoForeignClients(
  client: {
    query(config: { text: string; values: string[] }): Promise<{ rows: { count?: unknown }[] }>;
  },
  ownPrefix: string,
): Promise<void> {
  if (!/^pqe\.[a-z]+\.$/u.test(ownPrefix)) {
    throw new Error("INVALID_OWN_APPLICATION_PREFIX");
  }
  const result = await client.query({
    text: foreignClientsSql,
    values: [`${ownPrefix}%`],
  });
  const count = result.rows[0]?.count;
  if (count !== 0) {
    throw new Error("FOREIGN_DATABASE_CLIENTS");
  }
}

export async function observer(): Promise<Client> {
  const target = localPostgresTarget();
  const ownerFile = join(target.directory, "owner.json");
  await guardLocalPostgresPath(target, ownerFile);
  const raw: unknown = JSON.parse(await readFile(ownerFile, "utf8"));
  const config = z
    .looseObject({
      host: z.literal("127.0.0.1"),
      port: z.literal(55432),
      database: z.literal("pqe_local_test"),
      user: z.literal("pqe_cluster_owner"),
      password: z.string(),
      dataDirectory: z.literal(join(target.directory, "data")),
      clusterId: z.uuid(),
      systemIdentifier: z
        .string()
        .regex(/^[1-9][0-9]{0,19}$/u)
        .optional(),
    })
    .parse(raw);
  if (target.clusterId !== undefined && config.clusterId !== target.clusterId) {
    throw new Error("M5_LEGACY_OBSERVER_IDENTITY_MISMATCH");
  }
  const client = new Client({
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user,
    password: config.password,
    connectionTimeoutMillis: 1000,
    statement_timeout: 2000,
    query_timeout: 2500,
    application_name: "pqe.qualification.observer",
  });
  await client.connect();
  const guard = await client.query<{ directory: string; marker: string }>(
    "SELECT current_setting('data_directory') AS directory,(SELECT cluster_id::text FROM pqe.ownership WHERE singleton) AS marker",
  );
  if (
    guard.rows[0]?.directory !== config.dataDirectory ||
    guard.rows[0]?.marker !== config.clusterId
  ) {
    await client.end();
    throw new Error("REFUSING_FOREIGN_TEST_DATABASE");
  }
  if (target.clusterId !== undefined) {
    try {
      const physical = await client.query<{ id: string; version: number }>(
        "SELECT system_identifier::text AS id,current_setting('server_version_num')::integer AS version FROM pg_control_system()",
      );
      if (
        physical.rows[0]?.id !== config.systemIdentifier ||
        physical.rows[0]?.version !== 170006
      ) {
        throw new Error("M5_LEGACY_OBSERVER_PHYSICAL_IDENTITY_MISMATCH");
      }
    } catch (error) {
      await client.end();
      throw error;
    }
  }
  return client;
}
let next = 0;
export async function executor(options: PostgresOptions = {}) {
  const config = await loadPostgresConfig();
  const name = `pqe.qualify.${process.pid}.${++next}`;
  const gate = new BoundedGate(options.max ?? 2);
  const instance = new PostgresExecutor(config, gate, { ...options, applicationName: name });
  await instance.verify();
  return { instance, gate, name, config };
}
export function context(
  ms = 1000,
  signal: AbortSignal = new AbortController().signal,
): LabTaskContext<null> {
  return { signal, clock: systemClock, deadlineAtMs: systemClock.now() + ms, authorized: null };
}
export async function until<T>(
  action: () => Promise<T>,
  accepts: (value: T) => boolean,
  timeout = 1500,
): Promise<T> {
  const started = systemClock.now();
  while (true) {
    const value = await action();
    if (accepts(value)) {
      return value;
    }
    if (systemClock.now() - started >= timeout) {
      throw new Error("OBSERVER_CONDITION_TIMEOUT");
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 5));
  }
}
export async function active(admin: Client, name: string) {
  const result = await admin.query<{
    pid: number;
    state: string;
    wait_event: string | null;
    query: string;
    xact_start: Date | null;
  }>(
    "SELECT pid,state,wait_event,query,xact_start FROM pg_stat_activity WHERE application_name=$1 AND state<>'idle'",
    [name],
  );
  return result.rows;
}
export async function saturatedPool() {
  const config = await loadPostgresConfig();
  return new Pool({
    ...config,
    max: 1,
    ssl: false,
    connectionTimeoutMillis: 250,
    statement_timeout: 1500,
    query_timeout: 2000,
    options:
      "-c idle_in_transaction_session_timeout=1500 -c transaction_timeout=2500 -c timezone=UTC",
    application_name: `pqe.saturated.${process.pid}.${++next}`,
  });
}
