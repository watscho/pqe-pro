import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { Client } from "pg";
import { guardProfile, connectionConfig } from "./profiles.mjs";
await guardProfile("control");
const source = await readFile("tests/pro/control-v2.sql", "utf8");
const digest = createHash("sha256").update(source).digest("hex");
const version = "pro-control-v2";
const client = new Client(await connectionConfig("control", "pqe_pro_owner"));
try {
  await client.connect();
  await client.query("BEGIN");
  await client.query(
    "CREATE TABLE IF NOT EXISTS pqe_meta.bootstrap_migrations(version text PRIMARY KEY,digest text NOT NULL CHECK(length(digest)=64),applied_at timestamptz NOT NULL DEFAULT clock_timestamp())",
  );
  const existing = (
    await client.query({
      text: "SELECT digest FROM pqe_meta.bootstrap_migrations WHERE version=$1 FOR UPDATE",
      values: [version],
    })
  ).rows[0];
  if (existing && existing.digest !== digest) {
    throw new Error("OWNED_BOOTSTRAP_HASH_CONFLICT");
  }
  if (!existing) {
    await client.query(source);
    await client.query({
      text: "INSERT INTO pqe_meta.bootstrap_migrations(version,digest) VALUES($1,$2)",
      values: [version, digest],
    });
  }
  await client.query("COMMIT");
  process.stdout.write("[pqe] exact owned control v2 bootstrap qualified\n");
} catch (error) {
  await client.query("ROLLBACK").catch(() => undefined);
  throw error;
} finally {
  await client.end();
}
