import { Pool } from "pg";
import * as z from "zod";
import type { SettlementProbe } from "../../application/distributed-ports.ts";
import type { PostgresSourceConfig } from "../postgres/source.ts";
import { BoundedPostgresClient } from "../postgres/bounded-client.ts";
import { FairAdmission } from "../../application/admission.ts";
import { systemClock } from "../clock.ts";
const identitySchema = z.strictObject({
  serverId: z.uuid(),
  database: z.string(),
  role: z.string(),
  pid: z.number().int().positive(),
  backendStart: z.string().min(1).max(64),
  generation: z.uuid(),
});
/** One separately budgeted probe per configured physical source; identity selects a trusted config, never a client DSN. */
export class PostgresSettlementProbe implements SettlementProbe {
  get healthy(): boolean {
    return [...this.#sources.values()].every((source) => !source.failed);
  }
  #sources = new Map<
    string,
    { config: PostgresSourceConfig; pool: Pool; failed: boolean; gate: FairAdmission }
  >();
  constructor(configs: readonly PostgresSourceConfig[]) {
    for (const config of configs) {
      if (this.#sources.has(config.serverId)) {
        throw new Error("DUPLICATE_PROBE_SERVER");
      }
      const pool = new Pool({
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
        max: 1,
        connectionTimeoutMillis: 250,
        statement_timeout: 200,
        query_timeout: 300,
        application_name: "pqe.pro.controller-probe",
        options: "-c default_transaction_read_only=on",
      });
      const source = {
        config: Object.freeze({ ...config }),
        pool,
        failed: false,
        gate: new FairAdmission(1, 16, 0, systemClock),
      };
      pool.on("error", () => {
        source.failed = true;
      });
      this.#sources.set(config.serverId, source);
    }
  }
  async verify(raw: Readonly<Record<string, string | number>>): Promise<boolean> {
    return await this.verifyAll([raw]);
  }
  async verifyAll(raw: readonly Readonly<Record<string, string | number>>[]): Promise<boolean> {
    if (raw.length > 65536) {
      return false;
    }
    const groups = new Map<string, z.infer<typeof identitySchema>[]>();
    for (const value of raw) {
      const parsed = identitySchema.safeParse(value);
      if (!parsed.success) {
        return false;
      }
      const identity = parsed.data;
      const source = this.#sources.get(identity.serverId);
      if (
        !source ||
        source.failed ||
        source.config.database !== identity.database ||
        source.config.user !== identity.role
      ) {
        return false;
      }
      const group = groups.get(identity.serverId) ?? [];
      group.push(identity);
      groups.set(identity.serverId, group);
    }
    for (const [serverId, identities] of groups) {
      const source = this.#sources.get(serverId);
      if (!source) {
        return false;
      }
      let lease;
      try {
        lease = await source.gate.acquire({
          tenant: "controller",
          root: true,
          signal: new AbortController().signal,
          deadline: systemClock.now() + 500,
        });
        if (source.failed) {
          return false;
        }
        for (let offset = 0; offset < identities.length; offset += 512) {
          const batch = identities.slice(offset, offset + 512);
          const row = (
            await source.pool.query<Record<string, unknown>>({
              text: "WITH identities AS (SELECT unnest($1::integer[]) AS pid,unnest($2::text[])::timestamptz AS started) SELECT (SELECT server_id::text FROM pqe_meta.identity WHERE singleton) AS marker,current_database() AS database,current_user AS role,current_setting('server_version_num')::integer AS version,NOT EXISTS(SELECT 1 FROM pg_stat_activity a JOIN identities i ON a.pid=i.pid AND a.backend_start=i.started) AS absent",
              values: [batch.map((value) => value.pid), batch.map((value) => value.backendStart)],
            })
          ).rows[0];
          if (
            row?.marker !== serverId ||
            row.database !== source.config.database ||
            row.role !== source.config.user ||
            typeof row.version !== "number" ||
            Math.floor(row.version / 10000) !== source.config.expectedMajor ||
            row.absent !== true
          ) {
            return false;
          }
        }
      } catch {
        source.failed = true;
        source.gate.drain();
        return false;
      } finally {
        // An uncertain probe keeps its physical-server slot charged until this controller is fenced.
        if (!source.failed) {
          lease?.release();
        }
      }
    }
    return true;
  }
  async close(): Promise<void> {
    await Promise.all([...this.#sources.values()].map((source) => source.pool.end()));
  }
}
