import { mkdir, readFile, writeFile } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { observer } from "../tests/postgres/helpers.ts";
import {
  localPostgresTarget,
  guardLocalPostgresPath,
} from "../src/catalog/infrastructure/local-postgres-target.ts";
const target = localPostgresTarget();
const ownerFile = join(target.directory, "owner.json");
await guardLocalPostgresPath(target, ownerFile);
const owner = JSON.parse(await readFile(ownerFile, "utf8"));
const binary = process.env.PQE_PG_BIN ? `${process.env.PQE_PG_BIN}/pg_amcheck` : "pg_amcheck";
if (
  target.clusterId !== undefined &&
  (owner.clusterId !== target.clusterId ||
    createHash("sha256")
      .update(await readFile(binary))
      .digest("hex") !== owner.nativeBinaries?.pg_amcheck?.sha256)
) {
  throw new Error("M5_LEGACY_INTEGRITY_BINARY_OR_TARGET_MISMATCH");
}
const client = await observer();
await client.query("CHECKPOINT");
await client.end();
const result = spawnSync(
  binary,
  [
    "--host",
    "127.0.0.1",
    "--port",
    "55432",
    "--username",
    "pqe_cluster_owner",
    "--database",
    "pqe_local_test",
    "--install-missing",
    "--heapallindexed",
    "--verbose",
  ],
  { env: { ...process.env, PGPASSWORD: owner.password }, encoding: "utf8" },
);
const evidence =
  target.clusterId === undefined
    ? "docs/evidence/postgres"
    : `docs/evidence/pro/${new Date().toISOString().replaceAll(":", "-")}-m5-legacy-integrity`;
await mkdir(evidence, { recursive: true });
await writeFile(join(evidence, "integrity.log"), (result.stdout ?? "") + (result.stderr ?? ""));
await writeFile(
  join(evidence, "integrity.json"),
  JSON.stringify(
    {
      generatedAt: new Date().toISOString(),
      database: "127.0.0.1:55432/pqe_local_test",
      checkpoint: "passed",
      amcheckExitCode: result.status,
      checkedRelations: (result.stderr?.match(/checking (?:heap table|btree index)/gu) ?? [])
        .length,
    },
    null,
    2,
  ) + "\n",
);
process.stdout.write(
  `[pqe] project-only CHECKPOINT passed; pg_amcheck exit=${result.status}; full log in ${evidence}/integrity.log\n`,
);
process.exitCode = result.status ?? 1;
