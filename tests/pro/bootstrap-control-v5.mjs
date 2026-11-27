import { open, readFile, mkdir, writeFile, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { Client } from "pg";
import { guardProfile, connectionConfig } from "./profiles.mjs";

const version = "pro-control-v5";
const runId = randomUUID();
const lockPath = ".runtime/resilience.lock";
const lockBody = JSON.stringify({ pid: process.pid, runId, target: version }) + "\n";
const lock = await open(lockPath, "wx", 0o600);
const directory = join(
  "docs/evidence/pro",
  `${new Date().toISOString().replaceAll(":", "-")}-${version}`,
);
let client;
try {
  await lock.writeFile(lockBody);
  await lock.sync();
  await mkdir(directory, { recursive: true });
  const profile = await guardProfile("control");
  const source = await readFile("tests/pro/control-v5.sql", "utf8");
  const digest = createHash("sha256").update(source).digest("hex");
  const prerequisites = new Map([
    ["pro-control-v2", "tests/pro/control-v2.sql"],
    ["pro-control-v3", "tests/pro/control-v3.sql"],
    ["pro-provider-v4", "tests/pro/provider-v4.sql"],
  ]);
  await writeFile(
    join(directory, "manifest.json"),
    JSON.stringify(
      {
        runId,
        version,
        digest,
        profile: profile.id,
        container: profile.containerId,
        source: "tests/pro/control-v5.sql",
        scope: "Owned control indexes only; no business schema, role or journal changes",
      },
      null,
      2,
    ) + "\n",
  );
  client = new Client({
    ...(await connectionConfig("control", "pqe_pro_owner")),
    connectionTimeoutMillis: 1000,
    statement_timeout: 2000,
    query_timeout: 3000,
    application_name: "pqe.pro.bootstrap.v5",
    options:
      "-c lock_timeout=500 -c idle_in_transaction_session_timeout=2000 -c transaction_timeout=10000",
  });
  await client.connect();
  await client.query("BEGIN");
  for (const [name, path] of prerequisites) {
    const expected = createHash("sha256")
      .update(await readFile(path))
      .digest("hex");
    const actual = (
      await client.query({
        text: "SELECT digest FROM pqe_meta.bootstrap_migrations WHERE version=$1",
        values: [name],
      })
    ).rows[0]?.digest;
    if (actual !== expected) {
      throw new Error("OWNED_BOOTSTRAP_PREREQUISITE_CONFLICT");
    }
  }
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
  const indexes = (
    await client.query(
      "SELECT i.indexrelid::regclass::text AS name,i.indisvalid AS valid,pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i WHERE i.indexrelid IN('pqe_control.operations_recent'::regclass,'pqe_control.generations_recent'::regclass) ORDER BY name",
    )
  ).rows;
  if (indexes.length !== 2 || indexes.some((index) => index.valid !== true)) {
    throw new Error("OWNED_BOOTSTRAP_INDEX_GUARD");
  }
  await client.query("COMMIT");
  await writeFile(
    join(directory, "outcome.json"),
    JSON.stringify({ runId, passed: true, alreadyApplied: Boolean(existing), indexes }, null, 2) +
      "\n",
  );
  process.stdout.write(`[pqe] owned control v5 indexes qualified; evidence: ${directory}\n`);
} catch (error) {
  await client?.query("ROLLBACK").catch(() => undefined);
  await writeFile(
    join(directory, "outcome.json"),
    JSON.stringify({ runId, passed: false, code: "OWNED_BOOTSTRAP_FAILED" }) + "\n",
  );
  throw error;
} finally {
  try {
    await client?.end();
  } finally {
    await lock.close();
    if ((await readFile(lockPath, "utf8")) !== lockBody) {
      process.exitCode = 1;
      process.stderr.write("PRO_RUN_LOCK_OWNERSHIP_CHANGED; lock preserved\n");
    } else {
      await unlink(lockPath);
    }
  }
}
