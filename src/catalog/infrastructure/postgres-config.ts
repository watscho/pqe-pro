import { readFile } from "node:fs/promises";
import { z } from "zod";
import { join } from "node:path";
import { localPostgresTarget, guardLocalPostgresPath } from "./local-postgres-target.ts";

export const postgresConfigSchema = z.strictObject({
  host: z.literal("127.0.0.1"),
  port: z.literal(55432),
  database: z.literal("pqe_local_test"),
  user: z.literal("pqe_reader"),
  password: z.string().regex(/^[a-f0-9]{48}$/u),
  clusterId: z.uuid(),
});
export type PostgresConfig = z.infer<typeof postgresConfigSchema>;
export async function loadPostgresConfig(): Promise<PostgresConfig> {
  const target = localPostgresTarget();
  const path = join(target.directory, "reader.json");
  await guardLocalPostgresPath(target, path);
  const config = postgresConfigSchema.parse(JSON.parse(await readFile(path, "utf8")));
  if (target.clusterId !== undefined && config.clusterId !== target.clusterId) {
    throw new Error("M5_LEGACY_READER_IDENTITY_MISMATCH");
  }

  return config;
}
